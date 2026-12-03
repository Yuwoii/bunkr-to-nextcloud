# bunkr-to-nextcloud

[![CI](https://github.com/Yuwoii/bunkr-to-nextcloud/actions/workflows/ci.yml/badge.svg)](https://github.com/Yuwoii/bunkr-to-nextcloud/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Yuwoii/bunkr-to-nextcloud)](https://github.com/Yuwoii/bunkr-to-nextcloud/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Paste a Bunkr link in a private Discord channel, get the video in your Nextcloud.

You post a Bunkr **single-file** link (`https://bunkr.<tld>/f/<slug>`) as a message in one Discord channel. A small
bot accepts it (📥), a separate worker downloads the video straight into a folder of your Nextcloud, and the bot
replies ✅ with the file name and size, or ❌ with a reason code. The file then shows up in Nextcloud, and in any
media server (Jellyfin, Plex, …) that reads the same folder.

It is plain code: no LLM, no headless browser, no Docker socket, no published ports.

## How it works

```mermaid
flowchart LR
    you([You, in Discord]) -- "https://bunkr.cr/f/…" --> bot
    subgraph docker [docker compose]
        bot["bot<br/>(uid 1000, Discord token)"]
        worker["worker<br/>(Nextcloud uid, no token)"]
    end
    bot -- "inbox/&lt;id&gt;.json" --> worker
    worker -- "page → sign → GET<br/>(allowlisted hosts only)" --> bunkr[(Bunkr)]
    worker -- ".bunkr-&lt;id&gt;.part → rename" --> folder[("Nextcloud folder")]
    worker -- "results/&lt;id&gt;.json" --> bot
    bot -- "✅ / ❌ reply" --> you
    worker -- "rescan/&lt;id&gt;" --> host["host systemd unit<br/>occ files:scan"]
    host --> folder
```

| Part | What it does | Docs |
|---|---|---|
| [`bot/`](bot/) | Discord bot (discord.js, TypeScript). Owner-only, one channel. Turns links into job files and results into replies. Never contacts Bunkr, never touches Nextcloud data. | [bot/README.md](bot/README.md) |
| [`worker/`](worker/) | Download worker (Node 22, zero dependencies). One job at a time, runs as the Nextcloud uid. | [worker/README.md](worker/README.md) |
| [`host/`](host/) | Optional systemd `.path` + `.service` that runs `occ files:scan` when a download finished, so Nextcloud lists the file right away. | [host/README.md](host/README.md) |
| [`docs/architecture.md`](docs/architecture.md) | Design decisions, file contracts, observed Bunkr behaviour. | |

## Security model

- **Owner-only.** The bot acts only on top-level messages from one Discord user id in one channel. Everything
  else (other users, other channels, threads, DMs, bots, webhooks) is ignored silently.
- **No LLM, no commands.** Links are recognised with fixed rules; message text is never interpreted.
- **Split privileges.** The bot holds the Discord token but has no Nextcloud access and never contacts Bunkr (it
  has network access only because Discord needs it; there is no egress firewall, see
  [docs/architecture.md](docs/architecture.md)). The worker downloads but holds no token. Neither gets the Docker socket. Both run with a read-only root
  filesystem, all capabilities dropped, `no-new-privileges`, memory/CPU/PID limits.
- **Host allowlists.** The worker fetches only the Bunkr page host, the signing service and the media CDN, each
  checked against an anchored regex. https only, `redirect: "manual"` (a redirect is followed only if it stays on
  the allowlist). No other URL found on a page is ever fetched.
- **No headless browser.** The Bunkr page carries third-party ad scripts; it is parsed as text and never executed.
- **No `HEAD` requests** (Bunkr's CDN answers 403); sizes come from the `GET` itself.
- **Tokens never logged.** The Discord token, the Bunkr sign token and the signed media URL never appear in a log
  line or a result file; log and result text is redacted on the way out.
- **Only videos are kept.** The file type is decided by magic bytes (mp4/m4v/mov/mkv/webm), plus a size cap, a
  free-space floor, a stall timer and a per-job deadline.
- **Half-downloads are invisible to Nextcloud.** Data streams into `.bunkr-<id>.part` (Nextcloud skips `*.part`,
  media servers skip dot-files) and is renamed in the same directory only after the checks pass. Existing files
  are never overwritten.
- **Untrusted text stays untrusted.** File names are sanitised (no path separators, control or bidi characters);
  worker text in Discord replies is length-capped, single-line, markdown-escaped, with mentions disabled.

Found a hole? See [SECURITY.md](SECURITY.md).

## Quick start

Requirements: Linux with Docker Compose v2, a Nextcloud whose data directory is on the same host (the official
`nextcloud` Docker image is assumed below), and a Discord server you control.

**1. Create the Discord bot.** Developer Portal → New Application → Bot → Reset Token; enable the **Message
Content** intent; invite it with the `bot` scope and permissions View Channel, Read Message History, Send Messages,
Add Reactions (`68672`). Copy your user id and the channel id (Developer Mode → Copy ID). Step by step:
[bot/README.md](bot/README.md#discord-application-setup).

**2. Pick the target folder.** Create it in Nextcloud (web UI or sync client), e.g. `Videos`, so it exists in
Nextcloud's database and on disk at `<datadirectory>/<user>/files/Videos`:

```sh
# data dir as seen INSIDE the Nextcloud container; NEXTCLOUD_FOLDER is the matching HOST path
docker exec -u 33 nextcloud php occ config:system:get datadirectory
# the owner of the folder is the uid:gid the worker must run as
sudo stat -c '%u:%g' /srv/nextcloud/data/admin/files/Videos
```

**3. Configure.**

```sh
git clone https://github.com/Yuwoii/bunkr-to-nextcloud.git && cd bunkr-to-nextcloud
cp .env.example .env && chmod 600 .env
$EDITOR .env      # DATA_DIR, NEXTCLOUD_FOLDER, WORKER_UID/GID, DISCORD_*
```

**4. Create the spool directories** (needs root; idempotent, prints every change; `--dry-run` to preview):

```sh
sudo scripts/setup-dirs.sh
```

| Dir under `DATA_DIR` | Owner | Mode | Purpose |
|---|---|---|---|
| `inbox/` | bot | 2755 (files 0644) | job files; mounted read-only into the worker |
| `results/` | worker | 0755 | result files; mounted read-only into the bot |
| `state/` | worker | 0755 | `state.json` (dedupe) + `heartbeat` |
| `rescan/` | worker : rescan group | 2775 | trigger files for `host/` |
| `bot-state/` | bot | 0700 | `replied.json` |

**5. Start.**

```sh
docker compose pull          # prebuilt images from ghcr.io (amd64 + arm64), tag = BUNKR_VERSION
docker compose up -d
docker compose logs -f
```

Prefer building yourself? `docker compose up -d --build` builds both images from `./worker` and `./bot` instead.

Post `https://bunkr.<tld>/f/<slug>` in the channel: 📥 right away, ✅ or ❌ when the download is done.

**6. Let Nextcloud index new files** (recommended). The worker drops a trigger file per finished download;
install the host units once:

```sh
sudo host/install.sh --rescan-dir /srv/bunkr-to-nextcloud/rescan --user <a user in the docker group> \
  --nc-path admin/files/Videos --container nextcloud
```

`--nc-path` is `<nextcloud user>/files/<folder>` and must match `NEXTCLOUD_FOLDER`. The service must be able to
delete the triggers, so its group must own `rescan/`: either set `RESCAN_GID` in `.env` to the `--user` account's
primary group and re-run `sudo scripts/setup-dirs.sh`, or pass `--group <group with gid RESCAN_GID>` to
`install.sh`. `install.sh` checks this and refuses to install otherwise. No systemd, or you
index another way? See [host/README.md](host/README.md#without-systemd), or set `BUNKR_RESCAN_DIR=off`.

### Other Nextcloud images

The worker must run as the uid/gid that owns the Nextcloud data directory, so downloads belong to Nextcloud.

| Image | `WORKER_UID:WORKER_GID` |
|---|---|
| `nextcloud` (official, Debian/Apache or FPM) | `33:33` (default) |
| `nextcloud:*-fpm-alpine` | `82:82` |
| linuxserver.io `nextcloud`, AIO, others | whatever `stat -c '%u:%g' <data dir>` shows |

Set them in `.env`, re-run `sudo scripts/setup-dirs.sh`, `docker compose up -d`. If `occ` must run as another
user, pass `--occ-user` to `host/install.sh`.

## Configuration

Everything is set in `.env` (see [`.env.example`](.env.example), every variable is commented).

| Variable | Default | Used by | Meaning |
|---|---|---|---|
| `DATA_DIR` | (required) | compose, setup-dirs | host spool directory |
| `NEXTCLOUD_FOLDER` | (required) | compose | host path of the target folder inside the Nextcloud data dir |
| `WORKER_UID` / `WORKER_GID` | `33` / `33` | compose, setup-dirs | worker user = Nextcloud data owner |
| `BOT_UID` / `BOT_GID` | `1000` / `1000` | compose, setup-dirs | bot user |
| `RESCAN_GID` | `BOT_GID` | setup-dirs | group of `rescan/` = primary group of the host rescan user |
| `DISCORD_BOT_TOKEN`, `DISCORD_OWNER_ID`, `DISCORD_CHANNEL_ID` | (required) | bot | see [bot/README.md](bot/README.md#configuration) |
| `BUNKR_DEST_LABEL` | `Videos` | bot | folder name shown in ✅ replies |
| `BUNKR_HOST_RE` | `^(www\.)?bunkrr?\.[a-z]{2,6}$` | bot + worker | Bunkr page hosts (bot link filter **and** worker page allowlist) |
| `BUNKR_SIGN_HOST_RE` | `^[a-z0-9-]+\.cdn\.cr$` | worker | signing service host |
| `BUNKR_MEDIA_HOST_RE` | `^[a-z0-9-]+\.(scdn\.st\|cdn\.cr)$` | worker | media CDN hosts |
| `BUNKR_MAX_FILE_GB` | `5` | worker | per-file size cap |
| `BUNKR_MIN_FREE_GB` | `20` | worker | free space that must remain after a download |
| `BUNKR_ATTEMPTS` | `4` | worker | attempts per job (backoff 10 s / 60 s / 5 min, re-signed each time) |
| `BUNKR_STALL_SECONDS` | `120` | worker | abort an attempt when no bytes arrive |
| `BUNKR_TOTAL_TIMEOUT_MIN` | `120` | worker | hard deadline per job |
| `BUNKR_POLL_MS` | `5000` | worker | inbox poll interval |
| `BUNKR_RESCAN_DIR` | `/rescan` | worker | trigger files for `host/`; `off` disables them |

Full reference: [worker/README.md](worker/README.md#environment), [bot/README.md](bot/README.md#configuration),
[host/README.md](host/README.md). Regexes in `.env` go in single quotes; a regex hard-coded in
`docker-compose.yml` must write `$` as `$$`.

## Reason codes

| Code | Meaning |
|---|---|
| `BK_BADURL` | not a Bunkr single-file link (bot; nothing queued) |
| `BK_ALBUM` | album links (`/a/…`) aren't supported; paste the single-file links (bot; nothing queued) |
| `BK_PARSE` | page not found or its layout changed, or a host isn't on the allowlist |
| `BK_SIGN` | Bunkr's signing service failed |
| `BK_HTTP` | download failed after all attempts (HTTP error, stall, truncated body) |
| `BK_TYPE` | not an mp4/m4v/mov/mkv/webm video; nothing kept |
| `BK_TOOBIG` | larger than `BUNKR_MAX_FILE_GB` |
| `BK_DISK` | not enough free space |
| `BK_TIMEOUT` | took longer than `BUNKR_TOTAL_TIMEOUT_MIN` |
| `BK_INTERNAL` | inbox not writable, invalid job file, local error or bug: check the logs |

A ✅ "already in …" reply means the same slug was downloaded before and the file still exists. To fetch it again,
delete the file in Nextcloud.

## When Bunkr changes something

- **New domain** (Bunkr rotates TLDs regularly): if links on a new domain are rejected with `BK_BADURL`, widen
  `BUNKR_HOST_RE` in `.env`. It feeds **both** the bot's link filter and the worker's page allowlist
  (`BUNKR_PAGE_HOST_RE`), so they stay in sync; if you run the containers some other way, update both variables
  together. Then `docker compose up -d`. Widen the regex, never replace it with `.*`.
- **New CDN or signing host:** jobs fail with `BK_PARSE` ("… host isn't on the allowlist"); widen `BUNKR_MEDIA_HOST_RE` /
  `BUNKR_SIGN_HOST_RE`.
- **New page layout:** jobs fail with `BK_PARSE` on pages that open fine in a browser. The parser in
  `worker/src/bunkr.mjs` needs an update (pull requests welcome; please add a synthetic fixture, never a saved real
  page).

## Limitations and non-goals

- Single-file links only (`/f/<slug>`); **no albums**.
- **Videos only** (mp4, m4v, mov, mkv, webm).
- **One download at a time**, up to 5 links per message, queued in order.
- No progress messages, no cancel command, no multi-user support, no other file hosts.
- Nextcloud must store its data on a local filesystem the worker can bind-mount (no S3 primary storage).
- It depends on how a third-party site works today, and will break when that changes.

## Development

```sh
(cd worker && node --test test/*.test.mjs)                    # no network, local fake server
(cd bot && npm ci && npm run typecheck && npm test)
shellcheck -x host/*.sh scripts/*.sh
cp .env.example .env && docker compose config --quiet; rm .env
```

CI runs the same checks plus a Docker build of both images: [.github/workflows/ci.yml](.github/workflows/ci.yml).

## Responsible use

Only download content you have the right to download and store. You are responsible for complying with copyright
law and with Bunkr's terms of service. This project is not affiliated with, endorsed by or connected to Bunkr,
Discord or Nextcloud.

## Upgrading

Read the [CHANGELOG](CHANGELOG.md), then `git pull`, set `BUNKR_VERSION` (or keep `latest`) and
`docker compose pull && docker compose up -d`. A restart mid-download drops that download's `.part` file and
the job starts again from zero; pending jobs in `inbox/` are kept.

## License

[MIT](LICENSE) © 2026 Yuwoii
