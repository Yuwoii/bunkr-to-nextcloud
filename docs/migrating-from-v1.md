# Migrating from v1 to v2

v2 is a rewrite. Instead of a bot container, a worker container that writes into Nextcloud's data directory, a
file spool and host systemd units that run `occ files:scan`, there is **one container** that uploads to Nextcloud
over **WebDAV** with an app password. Plan about 15 minutes.

Not ready to switch? v1 keeps working: it lives on the
[`release/1.x`](https://github.com/Yuwoii/bunkr-to-nextcloud/tree/release/1.x) branch (tag `v1.0.0`), and its
images `ghcr.io/yuwoii/bunkr-to-nextcloud-bot` / `-worker` stay published (v2 never overwrites them). The one
thing to watch is `git pull`: on `main` it now brings in v2's `docker-compose.yml`. Move your v1 checkout to the
v1 branch **before** you next pull:

```sh
git fetch && git switch release/1.x
```

## What changed

| | v1 | v2 |
|---|---|---|
| Containers | `bot` + `worker` | one: `bunkr-to-nextcloud` |
| Image | `ghcr.io/yuwoii/bunkr-to-nextcloud-{bot,worker}` | `ghcr.io/yuwoii/bunkr-to-nextcloud` |
| How files reach Nextcloud | written into the data directory as the Nextcloud uid, then `occ files:scan` from a host unit | uploaded over WebDAV (chunked upload v2); Nextcloud indexes them itself |
| Nextcloud location | same host, local data directory | anywhere reachable over HTTP(S) |
| Credentials for Nextcloud | none (file system access) | login name + dedicated app password |
| Host setup | `scripts/setup-dirs.sh` + `host/install.sh` (root) | none |
| Runtime data | `DATA_DIR` on the host with `inbox/`, `results/`, `state/`, `rescan/`, `bot-state/` | one volume `/data` (`queue.json`, `state.json`, `staging/`) |
| Target folder | host path inside the Nextcloud data dir | folder relative to your Nextcloud files root (`Videos`), created if missing |
| Free-space check | on the Nextcloud filesystem | on the data volume (staging); Nextcloud's own quota → `BK_NCQUOTA` |
| New reason codes | | `BK_UPLOAD`, `BK_NCAUTH`, `BK_NCQUOTA` |
| CLI | | `docker compose run --rm bunkr-to-nextcloud fetch <url>` |

Behaviour in Discord is the same: owner-only, one channel, up to 5 single-file links per message, 📥 then ✅/❌.

## Environment variables

| v1 | v2 |
|---|---|
| `BUNKR_VERSION` | `BUNKR_VERSION` (now the tag of the single image) |
| `DISCORD_BOT_TOKEN`, `DISCORD_OWNER_ID`, `DISCORD_CHANNEL_ID` | unchanged |
| `NEXTCLOUD_FOLDER` (host path, e.g. `/srv/nextcloud/data/admin/files/Videos`) | `NEXTCLOUD_FOLDER` **relative to the files root**, e.g. `Videos` |
| `BUNKR_DEST_LABEL` | removed: replies show `NEXTCLOUD_FOLDER` |
| `DATA_DIR` (host spool path) | removed from `.env`: fixed to `/data` in the container (named volume or bind mount in `docker-compose.yml`) |
| `WORKER_UID`, `WORKER_GID`, `BOT_UID`, `BOT_GID`, `RESCAN_GID` | removed: the container always runs as 1000:1000 and needs no access to Nextcloud's files |
| `BUNKR_RESCAN_DIR`, `BUNKR_POLL_MS` | removed: no spool, no rescan triggers |
| `BUNKR_HOST_RE`, `BUNKR_SIGN_HOST_RE`, `BUNKR_MEDIA_HOST_RE` | unchanged (`BUNKR_PAGE_HOST_RE` no longer exists; `BUNKR_HOST_RE` is the only page allowlist) |
| `BUNKR_MAX_FILE_GB` | `MAX_FILE_GB` |
| `BUNKR_MIN_FREE_GB` | `MIN_FREE_GB` (now about the data volume; default 2) |
| `BUNKR_ATTEMPTS` | `ATTEMPTS` |
| `BUNKR_STALL_SECONDS` | `STALL_SECONDS` |
| `BUNKR_TOTAL_TIMEOUT_MIN` | `TOTAL_TIMEOUT_MIN` (now covers download **and** upload) |
| | new: `NEXTCLOUD_URL`, `NEXTCLOUD_USER`, `NEXTCLOUD_APP_PASSWORD`, `CHUNK_MB`, `LOG_LEVEL` |

v2 refuses to start on missing or malformed values, so a forgotten rename shows up at once in `docker compose logs`.

## Step by step

1. **Let v1 finish.** Wait until no job is running and `inbox/` is empty (or accept that pending links have to be
   posted again).
2. **Stop v1** in its checkout: `docker compose down`.
3. **Remove the host units** (if you installed them), from the v1 checkout:

   ```sh
   sudo host/install.sh --uninstall
   ```

   This stops and removes `bunkr-rescan.path` / `bunkr-rescan.service`. Nextcloud no longer needs them: WebDAV
   uploads are indexed immediately.
4. **Keep v1's dedupe list** (optional), see below. Copy `DATA_DIR/state/state.json` somewhere before you delete
   the spool.
5. **Get v2:**

   ```sh
   git fetch && git switch main && git pull     # or a fresh clone
   ```

   Create a Nextcloud app password (Nextcloud → Settings → Security → *Devices & sessions*), then write a new
   `.env` from `.env.example` using the table above. Pick `NEXTCLOUD_FOLDER` as the path **inside your Nextcloud
   files**: if v1 wrote to `<datadirectory>/alice/files/Videos`, use `Videos`.
6. **Start v2:** `docker compose pull && docker compose up -d && docker compose logs -f`.
7. **Clean up** once v2 works, see below.

## Carry over v1's dedupe list

v1 remembered every downloaded slug in `DATA_DIR/state/state.json` as `{"slugs": {"<slug>": "<file name>"}}`. v2
can import that once, so links you already downloaded with v1 are answered "already in …" instead of being
downloaded again as ` (2)` copies.

1. Copy the v1 file into v2's data volume as `import-v1-state.json`. Piping it through the running container
   writes it as the container user (uid 1000), whatever owner the v1 file had:

   ```sh
   docker compose up -d     # if v2 isn't running yet
   sudo cat /path/to/v1/state/state.json \
     | docker compose exec -T bunkr-to-nextcloud sh -c 'cat > /data/import-v1-state.json'
   docker compose restart
   ```

   With a bind mount, copy it to `./data/import-v1-state.json` and `chown 1000:1000` it.
2. At the next start v2 adds every slug it does not know yet as `<NEXTCLOUD_FOLDER>/<file name>`, logs how many it
   imported, and renames the file to `import-v1-state.json.imported` so it never runs twice. Invalid entries are
   skipped; a file that is not valid JSON is left in place and an error is logged.

Dedupe always checks that the file still exists in Nextcloud before answering "already in …". If
`NEXTCLOUD_FOLDER` does not match the folder v1 wrote to, nothing breaks: those links are simply downloaded again.

## Clean up v1 leftovers

After v2 has handled a few links:

- Delete v1's spool directory (the old `DATA_DIR`, e.g. `/srv/bunkr-to-nextcloud` with `inbox/`, `results/`,
  `state/`, `rescan/`, `bot-state/`). It needs root because the directories belong to different uids:
  `sudo rm -rf /srv/bunkr-to-nextcloud`.
- v1 could leave a hidden `.bunkr-<id>.part` file in the target folder if it was killed mid-download. Look for
  them in the Nextcloud data directory (`<datadirectory>/<user>/files/<folder>/.bunkr-*.part`) and delete them.
  Nextcloud never indexed them.
- Remove the old images: `docker image rm ghcr.io/yuwoii/bunkr-to-nextcloud-bot ghcr.io/yuwoii/bunkr-to-nextcloud-worker`.
- Remove the v1-only variables from your `.env` (v2 ignores them, but they are confusing).

## Rolling back

Stop v2 (`docker compose down`), check out `release/1.x`, restore your v1 `.env`, re-run `sudo scripts/setup-dirs.sh`
and `sudo host/install.sh …` as in the v1 README, and `docker compose up -d`. Files uploaded by v2 stay in
Nextcloud; v1 does not know their slugs.
