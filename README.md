# bunkr-to-nextcloud

[![CI](https://github.com/Yuwoii/bunkr-to-nextcloud/actions/workflows/ci.yml/badge.svg)](https://github.com/Yuwoii/bunkr-to-nextcloud/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Yuwoii/bunkr-to-nextcloud)](https://github.com/Yuwoii/bunkr-to-nextcloud/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Paste a Bunkr link in a private Discord channel, get the video in your Nextcloud.

You post a Bunkr **single-file** link (`https://bunkr.<tld>/f/<slug>`) in one Discord channel. The bot accepts it
(📥), downloads the video, uploads it to a folder in your Nextcloud over WebDAV, and replies ✅ with the file name,
size and time, or ❌ with a reason code. Nextcloud indexes the file as it arrives, so it shows up in the web UI, the
sync clients and any media server that reads that folder.

One container, one process. It talks to Nextcloud only through its normal WebDAV API with an app password, so
Nextcloud can run on the same host, on another machine or at a hosting provider. No host setup, no file
permissions to line up, no Docker socket, no published ports, no LLM, no headless browser.

> **Coming from v1?** v2 is a rewrite with a different setup. Read [docs/migrating-from-v1.md](docs/migrating-from-v1.md).
> v1 stays available on the [`release/1.x`](https://github.com/Yuwoii/bunkr-to-nextcloud/tree/release/1.x) branch
> (tag `v1.0.0`, images `bunkr-to-nextcloud-bot` / `bunkr-to-nextcloud-worker`). To stay on v1, run
> `git fetch && git switch release/1.x` in your checkout before your next `git pull`.

## How it works

```mermaid
flowchart LR
    you([You, in Discord]) -- "https://bunkr.cr/f/…" --> bot
    subgraph container [bunkr-to-nextcloud container]
        bot["Discord bot<br/>(owner + channel filter)"] -- "queue.json" --> runner["job runner<br/>(one job at a time)"]
        runner -- "staging/&lt;id&gt;.part" --> data[("/data volume")]
    end
    runner -- "page → sign → GET<br/>(allowlisted hosts only)" --> bunkr[(Bunkr)]
    runner -- "WebDAV chunked upload<br/>(app password)" --> nc[(Nextcloud)]
    runner -- "✅ / ❌ reply" --> you
```

1. The bot reads top-level messages from **you** in **one channel**, extracts up to 5 single-file links and adds
   one job per link to a persistent queue (`/data/queue.json`). It reacts 📥.
2. The runner takes one job at a time: it fetches the Bunkr page (as text), asks Bunkr's signing service for a
   download token, and streams the video into `/data/staging/<id>.part`, resuming with `Range` after a failed
   attempt.
3. It checks the size and the file's magic bytes (mp4/m4v/mov/mkv/webm only), picks a sanitised file name from the
   page title (` (2)`, ` (3)`, … if the name is taken; nothing is ever overwritten), and uploads it with Nextcloud's
   [chunked upload v2](https://docs.nextcloud.com/server/latest/developer_manual/client_apis/WebDAV/chunking.html).
   Nextcloud assembles the chunks and indexes the file at once.
4. The staging file is deleted, the slug is remembered (posting the same link again answers "already in …"), and
   the bot replies to your message.

Details: [docs/architecture.md](docs/architecture.md).

## Security model

- **Owner-only.** Only top-level messages from one Discord user id in one channel are acted on. Everything else
  (other users, other channels, threads, DMs, bots, webhooks, system messages) is ignored silently.
- **No LLM, no commands.** Links are recognised with fixed rules; message text is never interpreted.
- **Dedicated Nextcloud app password.** Create one just for this bot (see below) so you can revoke it on its own
  without touching your real password. Be aware of what it can do: a Nextcloud app password acts **as your user**
  with access to **all of your files** over WebDAV (Nextcloud has no folder-scoped app passwords). The bot itself
  only ever creates folders and files inside `NEXTCLOUD_FOLDER`, checks whether a name there is taken, and
  deletes only what it created itself (its temporary upload folder, or a file it just uploaded whose size came out
  wrong); it never lists, reads or changes anything else. If you want a hard
  limit, run the bot with a separate Nextcloud user that owns only the target folder, and share that folder with
  your main account.
- **Credentials stay on their origin.** Every request to Nextcloud carries Basic auth, so redirects are never
  followed (a 3xx is an error). Plain `http://` is allowed for a Nextcloud on the same Docker network or LAN and
  logs a warning when the host is a public name.
- **Host allowlists for Bunkr.** Only the Bunkr page host, the signing service and the media CDN are contacted,
  each checked against an anchored regex. https only, `redirect: "manual"` (a redirect is followed only if it stays
  on the allowlist, at most 3 hops). No other URL found on a page is ever fetched.
- **No headless browser.** The Bunkr page carries third-party ad scripts; it is parsed as text and never executed.
- **No `HEAD` requests** (Bunkr's CDN answers 403); sizes come from the `GET` itself.
- **Secrets never logged.** Every log line goes through a redactor: the Discord token, the app password (also in
  its Basic-auth form), Bunkr sign tokens and signed URLs never appear in the log or in a Discord reply. Error
  replies are short fixed texts, never server bodies.
- **Only videos are kept.** The type is decided by magic bytes, plus a size cap, a free-space floor, a stall timer
  and a per-job deadline. A rejected download is deleted before anything is uploaded.
- **Half-uploads are invisible.** Chunks go to Nextcloud's private upload area and appear in your folder only when
  Nextcloud assembles the finished file; the size is verified afterwards.
- **Container hardening.** Runs as uid 1000, read-only root filesystem, all capabilities dropped,
  `no-new-privileges`, memory/CPU/PID limits, no published ports. It needs outbound access to Discord, Bunkr and
  your Nextcloud only.

Found a hole? See [SECURITY.md](SECURITY.md).

## Quick start

Requirements: Docker with Compose v2, a Nextcloud you can log in to (a currently supported release; the upload
uses Nextcloud's chunked upload v2 API), and a Discord server where you can add a bot.

**1. Create the Discord bot.**

1. [Discord Developer Portal](https://discord.com/developers/applications) → **New Application**.
2. **Bot** → **Reset Token** → copy it (`DISCORD_BOT_TOKEN`). Turn on **Message Content Intent** under
   *Privileged Gateway Intents*. You can turn *Public Bot* off.
3. **OAuth2 → URL Generator**: scope `bot`; permissions **View Channel**, **Read Message History**, **Send
   Messages**, **Add Reactions** (permission integer `68672`). Open the generated URL and add the bot to your
   server. Make sure it can see the channel you want to use.
4. In Discord, **Settings → Advanced → Developer Mode** on. Right-click yourself → **Copy User ID**
   (`DISCORD_OWNER_ID`), right-click the channel → **Copy Channel ID** (`DISCORD_CHANNEL_ID`).

**2. Create a Nextcloud app password.** In Nextcloud: your avatar → **Settings** → **Security** → *Devices &
sessions* → enter a name such as `bunkr-to-nextcloud` → **Create new app password**. Copy the password
(`NEXTCLOUD_APP_PASSWORD`) and the login name shown with it (`NEXTCLOUD_USER`).

**3. Configure.**

```sh
git clone https://github.com/Yuwoii/bunkr-to-nextcloud.git && cd bunkr-to-nextcloud
cp .env.example .env && chmod 600 .env
$EDITOR .env      # DISCORD_*, NEXTCLOUD_URL, NEXTCLOUD_USER, NEXTCLOUD_APP_PASSWORD, NEXTCLOUD_FOLDER
```

You only need `docker-compose.yml` and `.env`; cloning is just the easiest way to get both.

**4. Start.**

```sh
docker compose pull          # prebuilt image from ghcr.io (amd64 + arm64), tag = BUNKR_VERSION
docker compose up -d
docker compose logs -f
```

Prefer building yourself? `docker compose up -d --build`.

Post `https://bunkr.<tld>/f/<slug>` in the channel: 📥 right away, then ✅ or ❌ when the job is done.

### Nextcloud on the same host

If Nextcloud runs in Docker on the same machine, let the bot join its network and use the service name, so uploads
never leave the host: uncomment the `networks:` blocks at the end of `docker-compose.yml`, set the network name
(`docker network ls`), and set `NEXTCLOUD_URL=http://nextcloud` (your Nextcloud service name). If Nextcloud
rejects the request with "Access through untrusted domain", add that name to `trusted_domains` in its
`config.php`, or use the public URL instead.

### Behind a reverse proxy or Cloudflare

Each chunk is one request of `CHUNK_MB` (default 64 MiB). Proxies that cap request bodies (Cloudflare: 100 MB on
the free plans, nginx: `client_max_body_size`) must allow that, or lower `CHUNK_MB`.

## CLI mode

Download one link without Discord, for scripts or testing. It uses the same data volume (so dedupe is shared) and
the same lock, so stop the bot first:

```sh
docker compose stop bunkr-to-nextcloud
docker compose run --rm bunkr-to-nextcloud fetch https://bunkr.cr/f/<slug>
docker compose start bunkr-to-nextcloud
```

It prints exactly one JSON line on stdout (logs go to stderr) and exits `0` for `ok`/`duplicate`, `1` for an
error, `2` for a usage error:

```json
{"status":"ok","file":"Sample Clip.mp4","bytes":52428800,"seconds":42}
```

The `DISCORD_*` variables are not needed in CLI mode.

## Configuration

Everything is set in `.env` (see [`.env.example`](.env.example), every variable is commented). Invalid values stop
the container at start with a clear message.

| Variable | Default | Meaning |
|---|---|---|
| `DISCORD_BOT_TOKEN` | (required for the bot) | bot token |
| `DISCORD_OWNER_ID` | (required for the bot) | the only Discord user whose messages are acted on |
| `DISCORD_CHANNEL_ID` | (required for the bot) | the channel the bot listens in |
| `NEXTCLOUD_URL` | (required) | base URL, e.g. `https://cloud.example.com`, `https://example.com/nextcloud` or `http://nextcloud` |
| `NEXTCLOUD_USER` | (required) | Nextcloud login name |
| `NEXTCLOUD_APP_PASSWORD` | (required) | dedicated app password (never logged) |
| `NEXTCLOUD_FOLDER` | `Videos` | target folder relative to your files root; created if missing; sub-folders allowed, no `..` |
| `BUNKR_HOST_RE` | `^(www\.)?bunkrr?\.[a-z]{2,6}$` | Bunkr page hosts (link filter **and** page allowlist) |
| `BUNKR_SIGN_HOST_RE` | `^[a-z0-9-]+\.cdn\.cr$` | signing service host |
| `BUNKR_MEDIA_HOST_RE` | `^[a-z0-9-]+\.(scdn\.st\|cdn\.cr)$` | media CDN hosts |
| `MAX_FILE_GB` | `5` | per-file size cap (GiB) |
| `MIN_FREE_GB` | `2` | free space that must remain on the data volume beyond the staged file (GiB) |
| `CHUNK_MB` | `64` | upload chunk size (MiB), clamped to 5..1024 |
| `ATTEMPTS` | `4` | attempts per Bunkr page fetch, per download (re-signed every attempt) and per Nextcloud request, incl. every chunk (backoff 10 s, 60 s, then 5 min) |
| `STALL_SECONDS` | `120` | abort a download attempt when no bytes arrive for this long |
| `TOTAL_TIMEOUT_MIN` | `120` | hard deadline per job (download + upload) |
| `LOG_LEVEL` | `info` | `info` or `debug` |
| `BUNKR_VERSION` | `latest` | image tag used by `docker-compose.yml` |

The host regexes must be anchored (`^…$`) and valid, or the container refuses to start. `DATA_DIR` is fixed to
`/data` by `docker-compose.yml`.

### Data volume

`/data` holds `queue.json` (pending jobs), `state.json` (downloaded slugs and answered jobs), `staging/` (the
download in progress; emptied at every start), `heartbeat` (for the healthcheck) and `.lock`. The default is a named
Docker volume; `docker-compose.yml` shows the bind-mount alternative (the directory must be owned by uid 1000). The
volume needs room for the largest file you download plus `MIN_FREE_GB`.

## Reason codes

| Code | Meaning |
|---|---|
| `BK_BADURL` | not a Bunkr single-file link (nothing queued) |
| `BK_ALBUM` | album links (`/a/…`) aren't supported; paste the single-file links (nothing queued) |
| `BK_PARSE` | page not found or its layout changed, or a host isn't on the allowlist |
| `BK_SIGN` | Bunkr's signing service failed |
| `BK_HTTP` | download failed after all attempts (HTTP error, stall, truncated body) |
| `BK_TYPE` | not an mp4/m4v/mov/mkv/webm video; nothing kept |
| `BK_TOOBIG` | larger than `MAX_FILE_GB` |
| `BK_DISK` | not enough free space on the data volume |
| `BK_TIMEOUT` | the job took longer than `TOTAL_TIMEOUT_MIN` |
| `BK_UPLOAD` | the upload to Nextcloud failed after all attempts (or Nextcloud answered unexpectedly) |
| `BK_NCAUTH` | Nextcloud refused the login (401/403): check `NEXTCLOUD_USER` and the app password |
| `BK_NCQUOTA` | your Nextcloud quota is full (507) |
| `BK_INTERNAL` | local error or bug: check `docker compose logs` |

A ✅ "already in …" reply means the same slug was uploaded before and the file is still there. To fetch it again,
delete or rename the file in Nextcloud.

## When Bunkr changes something

- **New domain** (Bunkr rotates TLDs regularly): links on a new domain are answered with `BK_BADURL`. Widen
  `BUNKR_HOST_RE` in `.env` (it is both the link filter and the page allowlist), then `docker compose up -d`.
  Widen the regex, never replace it with `.*`.
- **New CDN or signing host:** jobs fail with `BK_PARSE` ("… host isn't on the allowlist"); widen
  `BUNKR_MEDIA_HOST_RE` / `BUNKR_SIGN_HOST_RE`.
- **New page layout:** jobs fail with `BK_PARSE` on pages that open fine in a browser. The parser in
  `src/bunkr/page.ts` needs an update (pull requests welcome; please add a synthetic fixture, never a saved real
  page).

## Limitations and non-goals

- Single-file links only (`/f/<slug>`); **no albums**.
- **Videos only** (mp4, m4v, mov, mkv, webm).
- **One job at a time**, up to 5 links per message, queued in order.
- No progress messages, no cancel command, no multi-user support, no other file hosts.
- A restart drops the download in progress; that job starts again from zero after the restart.
- It depends on how a third-party site works today, and will break when that changes.

## Development

```sh
npm ci
npm run typecheck
npm test            # no network: local fake Bunkr + fake Nextcloud
npm run build
docker build -t bunkr-to-nextcloud:dev .
```

CI runs the same checks plus a Docker build: [.github/workflows/ci.yml](.github/workflows/ci.yml).

## Responsible use

Only download content you have the right to download and store. You are responsible for complying with copyright
law and with Bunkr's terms of service. This project is not affiliated with, endorsed by or connected to Bunkr,
Discord or Nextcloud.

## Upgrading

Read the [CHANGELOG](CHANGELOG.md), set `BUNKR_VERSION` (or keep `latest`), then
`docker compose pull && docker compose up -d`. Pending jobs survive the restart; the one that was running starts
again.

**Upgrading from v1:** v2 replaces both v1 containers, the spool directories and the host units. Follow
[docs/migrating-from-v1.md](docs/migrating-from-v1.md); it also shows how to carry over v1's dedupe list.

## License

[MIT](LICENSE) © 2026 Yuwoii
