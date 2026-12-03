# Architecture (v2)

How bunkr-to-nextcloud v2 works inside, why it is built that way, and what is known about how Bunkr serves
single-file pages. v1 (two containers, a file spool and host systemd units) is described on the
[`release/1.x`](https://github.com/Yuwoii/bunkr-to-nextcloud/tree/release/1.x) branch.

## Design decisions

| # | Decision | Why |
|---|---|---|
| D1 | **Single-file links only** (`/f/<slug>`). Album links (`/a/<slug>`) get an immediate ❌ `BK_ALBUM`. | Albums mean an unbounded number of files and a second page layout to parse. |
| D2 | **Owner-only.** Exactly one Discord user id in one channel is obeyed; everything else is ignored silently. | The channel decides what lands in your Nextcloud. |
| D3 | **Plain code, no LLM.** Links are parsed with fixed rules; message text is never handed to a model or a command interpreter. | Predictable, cheap, nothing to prompt-inject. |
| D4 | **Upload over WebDAV with an app password**, not by writing into Nextcloud's data directory. | No uid matching, no host units, no `occ files:scan`; works with a remote or managed Nextcloud and with any storage backend; Nextcloud indexes the file itself. |
| D5 | **One container, one process.** Bot, queue and runner share one Node process and one data volume. | v1 split them to keep the Discord token away from Nextcloud's files; with WebDAV the process holds an app password anyway, so the split no longer bought much and cost a lot of setup. |
| D6 | **Videos only** (mp4 / m4v / mov / mkv / webm), decided by **magic bytes**, not by file name or `Content-Type`. | The server's claims about the file are not trusted. |
| D7 | The file keeps its **original Bunkr file name** (page `og:title`), sanitised. A taken name gets ` (2)`, ` (3)`, …; nothing is ever overwritten. | Readable library, no data loss. |

## Modules

| File | Role |
|---|---|
| `src/index.ts` | entry point: bot mode (no arguments) or `fetch <url>` CLI; startup order, signals, exit codes |
| `src/config.ts` | environment parsing and validation (fails fast) |
| `src/log.ts` | logger; every line is redacted before it is written |
| `src/bot.ts` | discord.js client: message routing, 📥 reactions, ✅/❌ replies |
| `src/links.ts` | Bunkr link extraction and normalisation |
| `src/queue.ts` | `queue.json` (persistent FIFO + single runner), `state.json`, lock, staging, heartbeat, v1 import |
| `src/job.ts` | `runJob`: one link → one file in Nextcloud |
| `src/bunkr/page.ts` | host allowlists, page fetch, page parser |
| `src/bunkr/download.ts` | signing + streaming download with resume |
| `src/bunkr/names.ts` | file name sanitiser, ` (n)` suffixes, magic-byte detection |
| `src/nextcloud/webdav.ts` | Nextcloud client: user id, folders, free names, chunked upload |
| `src/errors.ts` | `BunkrError` + reason codes |

## Flow

```
Discord message (owner, channel, top level)
   │ links.ts: ≤ 5 single-file links; album → ❌ BK_ALBUM; nothing usable → ❌ BK_BADURL + usage hint
   ▼
queue.json  {v:2, jobs:[{id:"<messageId>-<n>", url, slug, channelId, messageId, createdAt, attempts}]}   + 📥
   │ single runner, one job at a time (attempts++ is persisted before each run)
   ▼
runJob
   1. dedupe: state.slugs[slug] exists AND the remote file still exists (PROPFIND) → duplicate;
      then a preflight "ensure folder", so a wrong app password fails (BK_NCAUTH) before any download
   2. page: fetch + parse (retried with backoff on retriable errors) → sign → GET → staging/<id>.part
   3. validate: size on disk == announced size; magic bytes → container, else BK_TYPE
   4. name: sanitised og:title, extension from the container
   5. Nextcloud: ensure folder (MKCOL per segment) → free name (PROPFIND) → chunked upload → verify size
   6. state.slugs[slug] = "<folder>/<file>"; staging file deleted (always, also on failure)
   ▼
reply to the original message (✅ / ❌, "(link n)" when the message had several) → state.replied[id] → job removed
```

The total job deadline (`TOTAL_TIMEOUT_MIN`) and shutdown share one abort signal: a deadline becomes
`BK_TIMEOUT`, a shutdown leaves the job queued.

## Nextcloud upload (chunked upload v2)

Every request uses Basic auth (`NEXTCLOUD_USER` + app password) and `redirect: "manual"`; any 3xx is an error, so
credentials are never sent to another origin.

1. **User id.** `GET /ocs/v2.php/cloud/user?format=json` with `OCS-APIRequest: true`. The DAV paths use this id,
   which can differ from the login name (LDAP, e-mail logins). Cached after the first success.
2. **Folder.** `MKCOL /remote.php/dav/files/<uid>/<segment>` for each segment of `NEXTCLOUD_FOLDER`; `405` means
   it exists. A file where a folder should be is an error.
3. **Free name.** `PROPFIND` Depth 0 on `<folder>/<name>`, then `<name> (2)`, `(3)`, … until one answers `404`.
4. **Upload.**
   - Files up to one chunk: a single `PUT` to the destination.
   - Larger files: `MKCOL /remote.php/dav/uploads/<uid>/<uploadId>` with a `Destination` header
     (`<base>/remote.php/dav/files/<uid>/<path>`), then one `PUT …/<uploadId>/<n>` per `CHUNK_MB` slice
     (`n` = `00001`, `00002`, …), each with `Destination` and `OC-Total-Length`, streamed from the staging file;
     finally `MOVE …/<uploadId>/.file` with `Destination` and `OC-Total-Length`. Nextcloud assembles the file
     and adds it to its file cache. Upload ids look like `bunkr-<ms>-<16 hex>`; at most 10 000 chunks.
   - Each request is retried up to `ATTEMPTS` times on 5xx or network errors. If a chunk fails for good, the
     upload folder is deleted and the job fails with `BK_UPLOAD`.
   - If `MOVE` (or the single `PUT`) returns an error or is aborted by a shutdown or the job timeout while
     Nextcloud finishes anyway, a `PROPFIND` that does not use the job's abort signal (own short timeout) decides:
     the right size means the upload counts as done. A retried uploads-dir `MKCOL` that answers `405` means our
     first one succeeded and its answer was lost. Retry backoffs end at once on shutdown, so the upload folder is
     still deleted within the shutdown grace.
5. **Verify.** `PROPFIND` the destination (own 30 s timeout, not the job signal): `getcontentlength` must equal
   the local size. On a mismatch the uploaded file is deleted once and the job fails with `BK_UPLOAD`.
6. **Record.** Once the upload is done the slug is always written to `state.json`, even if the job timeout or a
   shutdown fired meanwhile, so a rerun answers `duplicate` instead of storing `name (2)`.

Status mapping: `401`/`403` → `BK_NCAUTH` (final), `507` → `BK_NCQUOTA` (final), other 4xx → `BK_UPLOAD` (final),
5xx/network after all attempts → `BK_UPLOAD`.

Nextcloud cleans up abandoned upload folders itself, so a crash mid-upload leaves nothing in your files.

## Data directory

One volume at `/data` (`DATA_DIR`), owned by uid 1000:

| Path | Content |
|---|---|
| `queue.json` | pending jobs, including the one running |
| `state.json` | `{v:2, slugs:{<slug>: "<folder>/<file>"}, replied:{<jobId>: <iso time>}}`; replied entries older than 90 days are pruned |
| `staging/<jobId>.part` | the download in progress; the directory is emptied at every start |
| `heartbeat` | touched every 30 s (healthcheck: modified less than 3 minutes ago) |
| `.lock` | exclusive lock (bot and CLI never run at the same time on one volume) |
| `import-v1-state.json` | optional, see [migrating-from-v1.md](migrating-from-v1.md); renamed to `.imported` after use |

All JSON files are written as `.<name>.tmp` + `rename`, so a crash never leaves a half-written file. An unparsable
file is moved aside as `<name>.corrupt-<time>` and the process starts empty.

## Restart semantics

- **Startup order:** configuration (fails fast), data dir writable check, lock, staging wiped, state loaded,
  optional v1 import, heartbeat, then Discord login. The runner starts when Discord reports ready.
- **SIGTERM / SIGINT:** stop accepting work, abort the running job (it stays queued), flush state, close the Discord
  connection, release the lock. A hard exit fires after 9.5 s; compose waits 15 s.
- **After a restart** every queued job runs again in order, including the one that was interrupted (from zero:
  staging was wiped). A job that had finished uploading but was not yet answered comes back as `duplicate`, which
  is the correct answer. A job already marked as replied is skipped. A job started more than 5 times is answered
  with `BK_INTERNAL` instead of looping forever.
- **Lock:** each container has its own pid namespace (node runs under tini with the same small pid every time), so
  pids can't tell instances apart across containers. The lock counts as stale when it was not refreshed for 90 s,
  when it carries this hostname and a pid that no longer exists, or when it carries this hostname and our own pid
  (the same container restarting) and has missed a heartbeat (45 s). A fresh lock is always respected, so two
  containers that share a hostname can't steal each other's lock. Taking over a stale lock is atomic: only the
  holder of a short-lived `.lock.takeover` mutex (an exclusive `mkdir`) may remove a lock, it re-checks the lock
  while holding it, and every new lock is created with O_EXCL. The heartbeat logs an error if the lock stops being
  ours.
  A second instance on the same volume is refused with a clear message.
- **Replies:** each reply is retried 3 times (2 s, 10 s, 30 s). Missing permissions (Discord 50001/50013) are logged
  with the permissions the bot needs. If the original message was deleted, the reply is posted in the channel with
  "(original message was deleted)". If a reply still fails, the job is marked replied anyway and the reason is
  logged, so a broken channel can't block the queue.

## Security decisions

- **Inputs from Discord** are reduced to normalised `https://<host>/f/<slug>` URLs; nothing else from the message is
  used.
- **Bunkr hosts** are checked against three anchored regexes (page, sign, media); https only; no userinfo or ports;
  `redirect: "manual"` with at most 3 hops that must stay on the page/media allowlist (the sign request follows
  none). The page body is capped at 5 MB and 30 s.
- **The page is text.** It is never executed and no other URL in it is fetched; unknown layouts fail with
  `BK_PARSE` and there is deliberately no fallback that guesses.
- **Downloads** are size-capped before and while streaming, checked against free space (`statfs`), protected by a
  stall timer and the job deadline, and rejected early if the first bytes are clearly not a video. A body with a
  `Content-Encoding` other than identity is rejected, because transparent decoding would break the size checks.
- **Names** come from untrusted page text: NFC, no path separators, control or bidi characters, no leading dots,
  at most 200 UTF-8 bytes, extension forced to match the detected container.
- **Secrets** (Discord token, app password and its Basic-auth form, sign tokens, signed URL queries, long hex runs)
  are redacted from every log line. Discord replies use fixed texts per reason code, mentions disabled.
- **Container:** uid 1000, read-only root filesystem, `cap_drop: ALL`, `no-new-privileges`, memory/CPU/PID limits,
  no published ports, no Docker socket. There is no egress firewall; add one at the Docker or host level if you
  want defence in depth.

## Reason codes

| Code | Raised by | Meaning |
|---|---|---|
| `BK_BADURL` | bot | a Bunkr host with an unsupported path, or no Bunkr link at all (nothing queued) |
| `BK_ALBUM` | bot | album link `/a/…` (nothing queued) |
| `BK_PARSE` | page | layout not recognised, 404/410, redirect off the allowlist, sign/media host not allowed, slug mismatch |
| `BK_SIGN` | download | signing service failed or answered unexpectedly (after retries) |
| `BK_HTTP` | download | non-2xx, stall, short/overlong body, missing `Content-Length` (after retries) |
| `BK_TYPE` | download / job | not an mp4/m4v/mov/mkv/webm file |
| `BK_TOOBIG` | download | larger than `MAX_FILE_GB` |
| `BK_DISK` | download | free space on the data volume would drop below `MIN_FREE_GB` |
| `BK_TIMEOUT` | job | the job took longer than `TOTAL_TIMEOUT_MIN` |
| `BK_UPLOAD` | webdav | upload failed after retries, unexpected status, size mismatch after upload |
| `BK_NCAUTH` | webdav | 401/403 from Nextcloud |
| `BK_NCQUOTA` | webdav | 507 from Nextcloud |
| `BK_INTERNAL` | job / bot | unexpected local error or bug; details only in the log |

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
   - **third-party ad and tracker scripts**, which is why the page is only ever parsed as text.
2. Signing mirrors the page's own player code:
   `GET <signUrl>?path=<encodeURIComponent(decodeURIComponent(new URL(jsCDN).pathname))>`
   → `{"ex":<unix time>,"token":"<40 hex>"}`. `ex` is roughly 3 hours ahead, so the download is **signed again
   for every attempt**; the token and the signed URL are never logged.
3. Download: `GET <jsCDN>?token=<token>&ex=<ex>` with `Referer: https://<page host>/` → `200` or `206`
   `video/mp4`. `Range` requests work, which is how interrupted attempts resume. **`HEAD` returns `403`**, so it is
   never used: the size comes from the `GET`'s `Content-Length` / `Content-Range`.
4. Bunkr rotates page domains (`.cr`, `.si`, `.fi`, `.ru`, `.ph`, `.site`, `.black`, …) and CDN hosts. Every host
   allowlist is therefore an environment variable with a sensible default.

This is the behaviour of a third-party service and can change at any time.

## Non-goals

Albums, non-video files, other file hosts, progress messages, cancel commands, notifications to anyone but the
owner, parallel downloads.
