# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/).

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

[1.0.0]: https://github.com/Yuwoii/bunkr-to-nextcloud/releases/tag/v1.0.0
