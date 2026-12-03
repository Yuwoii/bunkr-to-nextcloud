# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/).

## [2.0.0] - 2026-12-03

A rewrite: one container that uploads to Nextcloud over WebDAV, instead of two containers, a file spool and host
units that write into Nextcloud's data directory.

### Breaking

- New image name, new `docker-compose.yml`, new and renamed environment variables, no host setup. A v1 `.env` does
  not work unchanged. Follow
  **[docs/migrating-from-v1.md](https://github.com/Yuwoii/bunkr-to-nextcloud/blob/main/docs/migrating-from-v1.md)**.
  v1 stays available on the `release/1.x` branch (tag `v1.0.0`, images `bunkr-to-nextcloud-bot` / `-worker`, which
  v2 never overwrites). Staying on v1? Run `git fetch && git switch release/1.x` in your checkout before your next
  `git pull`, because `main` now carries v2's `docker-compose.yml`.

### Changed

- **One container, one process** (`ghcr.io/yuwoii/bunkr-to-nextcloud`, linux/amd64 + linux/arm64): Discord bot,
  persistent job queue and download runner in a single TypeScript package (Node 22, discord.js is the only
  runtime dependency).
- **Files reach Nextcloud over WebDAV** with a dedicated app password and Nextcloud's chunked upload v2
  (`CHUNK_MB`, default 64 MiB; single `PUT` for small files; per-chunk retries; size verified after assembly).
  Nextcloud indexes uploads itself, so `occ files:scan` and the host units are gone, and Nextcloud can run on
  another machine or at a provider. The target folder (`NEXTCLOUD_FOLDER`) is relative to your files root and
  created if missing.
- **No uid matching:** the container always runs as 1000:1000 and never touches Nextcloud's data directory.
- All runtime data lives in one volume (`/data`: `queue.json`, `state.json`, `staging/`, `heartbeat`, `.lock`),
  written atomically. Queued jobs survive restarts; the job that was running starts again.
- Variables renamed: `BUNKR_MAX_FILE_GB` → `MAX_FILE_GB`, `BUNKR_MIN_FREE_GB` → `MIN_FREE_GB` (now about the data
  volume, default 2), `BUNKR_ATTEMPTS` → `ATTEMPTS`, `BUNKR_STALL_SECONDS` → `STALL_SECONDS`,
  `BUNKR_TOTAL_TIMEOUT_MIN` → `TOTAL_TIMEOUT_MIN` (now covers download and upload).
- ✅ replies show `NEXTCLOUD_FOLDER` (was `BUNKR_DEST_LABEL`).
- A download whose body arrives with a `Content-Encoding` other than identity is retried instead of accepted,
  because transparent decoding would break the size checks.

### Added

- `NEXTCLOUD_URL`, `NEXTCLOUD_USER`, `NEXTCLOUD_APP_PASSWORD`, `CHUNK_MB`, `LOG_LEVEL`.
- Reason codes `BK_UPLOAD`, `BK_NCAUTH` (wrong login or app password) and `BK_NCQUOTA` (quota full).
- Each job checks the Nextcloud login (by ensuring the target folder) before it downloads, so a wrong app
  password fails in seconds instead of after a multi-gigabyte download.
- **CLI mode:** `docker compose run --rm bunkr-to-nextcloud fetch <url>` downloads one link without Discord and
  prints one JSON line (exit 0 ok/duplicate, 1 error, 2 usage). An exclusive lock keeps the CLI and the bot from
  using the same data volume at once.
- One-time import of v1's dedupe list: put v1's `state.json` into the data volume as `import-v1-state.json`.
- Every log line is redacted (app password incl. its Basic-auth form, Discord token, sign tokens, signed URLs).
- Startup validation of every variable (anchored host regexes, Discord ids, URL, folder), with clear messages.
- Healthcheck on the heartbeat file in `docker-compose.yml`; optional example for joining Nextcloud's Docker
  network.

### Removed

- `bot/`, `worker/` and their two images (they stay on `release/1.x`).
- `host/` (systemd rescan units) and `scripts/setup-dirs.sh`.
- `DATA_DIR` in `.env` (fixed to `/data` in the container), `WORKER_UID`/`WORKER_GID`, `BOT_UID`/`BOT_GID`,
  `RESCAN_GID`, `BUNKR_RESCAN_DIR`, `BUNKR_POLL_MS`, `BUNKR_DEST_LABEL`, `BUNKR_PAGE_HOST_RE`.

## [1.0.0] - 2026-12-03

First public release.

### Added

- **Discord bot** (`bot/`, TypeScript, discord.js 14): owner-only, one channel, top-level messages only. Turns up
  to 5 Bunkr single-file links (`/f/<slug>`) per message into job files, reacts 📥, and replies ✅/❌ to the
  original message when the worker is done. Album links → `BK_ALBUM`, anything else → `BK_BADURL`. Plain code,
  no LLM. Replies survive restarts (`replied.json`); permission problems are logged with the missing permission.
- **Download worker** (`worker/`, Node 22, zero runtime dependencies): one job at a time, runs as the Nextcloud
  uid. Page → signed CDN URL → streaming GET with resume via `Range`, re-signed per attempt, stall and total
  timeouts, size cap and free-space check. Downloads to a hidden `.bunkr-<id>.part` and renames it in place, so
  Nextcloud and media servers never see half-written files. Magic-byte check (MP4/MOV/M4V, MKV/WebM),
  sanitised original file names, ` (2)` on collisions, dedupe by slug.
- **Security**: anchored host allowlists for page, signing and media hosts (https only, no userinfo/ports,
  redirects only within the allowlist), no headless browser, never executes or follows anything else on the
  page, never sends `HEAD`, signed URLs and tokens never logged. Both containers: read-only rootfs,
  `cap_drop: ALL`, `no-new-privileges`, no published ports, no Docker socket.
- **Host units** (`host/`): optional systemd `.path` + `.service` that run `occ files:scan` on the target folder
  after each download; `install.sh` with `--uninstall`.
- `scripts/setup-dirs.sh` for the spool directories and their ownership, `docker-compose.yml`, `.env.example`.
- Prebuilt images on ghcr.io for linux/amd64 and linux/arm64.

[2.0.0]: https://github.com/Yuwoii/bunkr-to-nextcloud/releases/tag/v2.0.0
[1.0.0]: https://github.com/Yuwoii/bunkr-to-nextcloud/releases/tag/v1.0.0
