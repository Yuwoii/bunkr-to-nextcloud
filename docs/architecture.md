# Architecture

This document describes how the pieces fit together, the file contracts between them, and what is known about
how Bunkr serves single-file pages. Component details live in [`worker/README.md`](../worker/README.md),
[`bot/README.md`](../bot/README.md) and [`host/README.md`](../host/README.md).

## Design decisions

| # | Decision | Why |
|---|---|---|
| D1 | **Single-file links only** (`/f/<slug>`). Album links (`/a/<slug>`) get an immediate ❌ `BK_ALBUM`; nothing is downloaded. | Albums mean an unbounded number of files and a second page layout to parse. Paste the single-file links instead. |
| D2 | **Owner-only.** Exactly one Discord user id is obeyed; everyone else is ignored silently. | The inbox decides what lands in your Nextcloud. |
| D3 | **Plain code, no LLM.** The bot parses links with fixed rules and never hands a message to a model or a command interpreter. | Predictable, cheap, nothing to prompt-inject. |
| D4 | **Downloading happens in a separate container** that runs as the Nextcloud uid. The bot never contacts Bunkr and never gets write access to Nextcloud data. | Least privilege: the internet-facing part holds no Discord token, the Discord part holds no Nextcloud access. |
| D5 | **Nextcloud indexing is done on the host** (`occ files:scan`, triggered by a systemd `.path` unit). The worker has **no Docker socket**. | A Docker socket is root on the host. |
| D6 | **Videos only** (mp4 / m4v / mov / mkv / webm), checked by **magic bytes**, not by file name or `Content-Type`. Anything else → ❌ `BK_TYPE`, nothing is kept. | The server's claims about the file are not trusted. |
| D7 | The file keeps its **original Bunkr file name** (page `og:title`), sanitised. A taken name gets ` (2)`, ` (3)`, …; nothing is ever overwritten. | Readable library, no data loss. |

## Data flow

```
Discord channel ──(owner, top-level message)──► bot
                                                 │ parse links; ❌ album / bad URL at once; react 📥
                                                 ▼ atomic write (.tmp + rename)
                       DATA_DIR/inbox/<id>.json             bot-owned 2755, files 0644, worker mounts :ro
                                                 │
                         worker (Nextcloud uid, polls every 5 s, ONE job at a time)
                         page → sign → GET (resume, retries) → <folder>/.bunkr-<id>.part
                         → size + magic-byte check → same-dir rename → <folder>/<name>
                                                 │ atomic writes
                       DATA_DIR/results/<id>.json           worker-owned 0755, bot mounts :ro
                       DATA_DIR/rescan/<id>                 worker:host-group 2775, host unit deletes
                       DATA_DIR/state/state.json            worker private
                                                 │
   bot polls results/ ──► one ✅/❌ reply per job to the original message; answered ids in bot-state/replied.json
   host bunkr-rescan.path (DirectoryNotEmpty=rescan/) ──► occ files:scan --path=<user>/files/<folder> ──► rm triggers
```

Each side writes **only its own directory**. The only directory shared for writing is `rescan/` (the worker
creates triggers, the host service deletes them). Every JSON file is written as `.<name>.tmp` + `rename`, so a
reader never sees a half-written file.

## Contracts

### Job id

`<messageId>-<n>`: the Discord message id plus the 1-based index of the link within that message (at most 5
links per message). Regex `^\d{15,22}-[1-5]$`. Any other producer can use any 15–22 digit number.

### `inbox/<id>.json` (written by the bot, or any trusted producer)

```json
{"v":1,"id":"100000000000000001-1","url":"https://bunkr.cr/f/AbCdEf123456","slug":"AbCdEf123456",
 "channelId":"100000000000000002","messageId":"100000000000000001","createdAt":"2026-01-01T12:00:00.000Z"}
```

`channelId` / `messageId` are for the bot's own use; the worker ignores extra fields. Max 4 KB.

### `results/<id>.json` (written by the worker, exactly once per id; `status` is final)

```json
{"v":1,"id":"100000000000000001-1","status":"ok"|"duplicate"|"error",
 "file":"<final name in the folder>","bytes":52428800,"seconds":42,
 "code":"BK_…","message":"<short, no URLs or tokens>"}
```

### `rescan/<id>`

An empty file per `ok` or `duplicate` job, created after the final rename. The worker never creates
subdirectories there. Disabled with `BUNKR_RESCAN_DIR=off`.

### Reason codes

| Code | Written by | Meaning |
|---|---|---|
| `BK_BADURL` | bot | a Bunkr host with an unsupported path, or no Bunkr link at all (no job is written) |
| `BK_ALBUM` | bot | album link `/a/…` (no job is written) |
| `BK_INTERNAL` | bot / worker | the inbox couldn't be written; or an invalid job file, local file error or bug |
| `BK_PARSE` | worker | page layout not recognised, 404/410, redirect off the allowlist, sign/media host not allowed, slug mismatch |
| `BK_SIGN` | worker | signing service failed or answered unexpectedly (after retries) |
| `BK_HTTP` | worker | non-2xx, stall, short/overlong body, missing `Content-Length` (after retries) |
| `BK_TYPE` | worker | not an mp4/m4v/mov/mkv/webm file |
| `BK_TOOBIG` | worker | larger than `BUNKR_MAX_FILE_GB` |
| `BK_DISK` | worker | free space would drop below `BUNKR_MIN_FREE_GB`, or the disk filled up |
| `BK_TIMEOUT` | worker | the job took longer than `BUNKR_TOTAL_TIMEOUT_MIN` |
| `BK_RESTART` | reserved for producers | a job lost to a restart; the reference bot does not emit it |

### Link parsing (bot)

Extract `https?://` URLs from the message text (unwrapping `<…>` link suppression). A host matching
`BUNKR_HOST_RE` (default `^(www\.)?bunkrr?\.[a-z]{2,6}$`) with path `^/f/[A-Za-z0-9]{6,32}$` is normalised to
`https://<host>/f/<slug>`. `/a/…` on a Bunkr host → `BK_ALBUM`. A Bunkr host with any other path, or no Bunkr URL
at all → `BK_BADURL` with a one-line usage hint. Other text is ignored.

## How Bunkr serves a single file (observed end to end in late 2026)

1. `GET https://bunkr.<tld>/f/<slug>` with a plain browser `User-Agent` returns HTML containing:
   - `<meta property="og:title" content="<original file name incl. extension>">`, HTML-entity encoded;
   - an inline script with JSON-escaped strings:
     ```
     var jsCDN   = "https:\/\/media-1.scdn.st\/storage\/media\/<uuid>.mp4";
     var jsType  = "video\/mp4";
     var jsSlug  = "<slug>";
     var signUrl = "https://glb-apisign.cdn.cr/sign";
     ```
     They are unescaped with `JSON.parse('"…"')`;
   - **third-party ad and tracker scripts.** The page is therefore only ever parsed **as text**: it is never
     executed, no headless browser is used, and no other URL found on the page is fetched.
2. Signing mirrors the page's own player code:
   `GET <signUrl>?path=<encodeURIComponent(decodeURIComponent(new URL(jsCDN).pathname))>`
   → `{"ex":<unix time>,"token":"<40 hex>"}`. `ex` is roughly 3 hours ahead, so the worker **signs again for every
   attempt** and never logs the token or the signed URL.
3. Download: `GET <jsCDN>?token=<token>&ex=<ex>` with `Referer: https://<page host>/` → `200` or `206`
   `video/mp4`. `Range` requests work, which is how interrupted attempts resume.
   **`HEAD` returns `403`.** Never use `HEAD`: the size comes from the `GET`'s `Content-Length` /
   `Content-Range`.
4. Bunkr rotates page domains (`.cr`, `.si`, `.fi`, `.ru`, `.ph`, `.site`, `.black`, …) and CDN hosts. Every host
   allowlist is therefore an environment variable with a sensible default. If parsing fails the job ends with
   `BK_PARSE`; there is deliberately **no fallback** that guesses or fetches other URLs.

This is the behaviour of a third-party service and can change at any time.

## Why half-finished downloads stay invisible

The worker streams into `<folder>/.bunkr-<id>.part`. Nextcloud's scanner skips `*.part` files, and media servers
that read the same folder (Jellyfin, Plex, …) ignore dot-files. The final rename happens in the **same
directory**, so it is atomic and can't fail with `EXDEV`. Only then is the rescan trigger created. On start the
worker removes its own leftover `.part` files; an interrupted job starts again from zero.

## Non-goals

Albums, non-video files, other file hosts, progress messages during a download, cancellation commands,
notifications to anyone but the owner, multiple parallel downloads, and a network-level egress firewall for the
worker (it only fetches allowlisted hosts in code; add one at the Docker or host level if you want defence in
depth).
