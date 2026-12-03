# bunkr-to-nextcloud worker

A small download worker that takes Bunkr **single-file** links (`https://bunkr.<tld>/f/<slug>`) from a job
inbox and saves the video into a **Nextcloud** folder, so it shows up in Nextcloud (and in any media server that
reads the same folder) without manual copying.

- Plain ESM Node 22, **no npm dependencies** (built-in `fetch`, `node:fs`). Nothing to `npm install`.
- Plain code, no LLM, no browser engine: the Bunkr page is read as text and never executed.
- One job at a time. Jobs arrive as small JSON files in `inbox/`; the outcome is written to `results/<id>.json`.
  Anything that can write a file can queue a job (a chat bot, a shell script, a cron job).
- Runs as uid/gid **33** (`www-data` in the official Nextcloud image), so files belong to Nextcloud natively.
  No Docker socket, no published ports, works with a read-only root filesystem.

## Flow

1. Poll `inbox/*.json` every `BUNKR_POLL_MS`. Accept only valid ids (`^\d{15,22}-[1-5]$`), `v: 1`, files
   ≤ 4 KB, and a URL on the page allowlist whose path is exactly `/f/<slug>`. Skip ids that are already done or
   already have a result. Sort by `createdAt` and run **one job at a time**. A broken job file whose name is a
   valid id gets an `error` result with `BK_INTERNAL`; files with other names are ignored.
2. **Dedupe**: if `state.json` maps the slug to a file that still exists in the dest folder → `duplicate`,
   without any network request.
3. Fetch the page (https only, page allowlist, `redirect: "manual"`, ≤ 3 hops that stay on the allowlist,
   5 MB cap, 30 s timeout). It is parsed **as text only**: `og:title`, `jsCDN`, `signUrl`, `jsSlug`. No other URL
   from the page is ever fetched. Unknown layout → `BK_PARSE` (there is deliberately no fallback).
4. Check the sign and media hosts against their allowlists, then sign the media path
   (`GET <signUrl>?path=<media path>` → `{token, ex}`), exactly like the page's own player does.
   The worker **signs again for every attempt**.
5. `GET` the media (**never `HEAD`**: Bunkr's CDN answers 403) with `Referer: https://<page host>/` into
   `<dest>/.bunkr-<id>.part` (mode 0644). A fresh `200` must carry a valid `Content-Length` (otherwise a retriable
   `BK_HTTP`, so a cleanly cut-off body can never pass as complete). The size cap is checked before writing and
   while streaming, free space is checked with `statfs`, and a stall timer and a total deadline run. A failed
   attempt re-signs and resumes with `Range: bytes=<size>-`; anything other than a `206` with a matching
   `Content-Range` restarts from zero.
6. Validate the exact size and the magic bytes (`ftyp` at offset 4 = mp4/m4v/mov, `1A45DFA3` = mkv/webm).
   Anything else → `BK_TYPE`, and the part file is deleted.
7. Build the file name from `og:title`: HTML entities decoded once, NFC, path separators / control characters /
   bidi overrides stripped, leading dots removed, ≤ 200 bytes UTF-8, and an extension that matches the detected
   container. An empty title becomes `bunkr-<slug>.<ext>`. Existing files are **never overwritten**: a taken name
   gets ` (2)`, ` (3)`, … (hard link + unlink in the same directory). The slug → name mapping is saved before the
   part link is dropped, so a crash in that window turns the re-run into a `duplicate` instead of a ` (2)` copy.
8. Touch `rescan/<id>` (optional, see below), write the `ok` result and update the state.

### Why half-finished downloads stay invisible

The part file is named `.bunkr-<id>.part`: the **Nextcloud** file scanner skips `*.part` files, and optional
media servers that read the same folder (for example Jellyfin) ignore dot-files. The final rename happens in the
**same directory**, so it is atomic and can never fail with `EXDEV`. On startup the worker deletes its own
leftover `.bunkr-*.part` files; an interrupted job then starts again from zero because it has no result yet.

### Making Nextcloud see the new file

Nextcloud only lists files that are in its database. Files written directly to the data directory appear after
`occ files:scan`. For every finished (or duplicate) job the worker touches an empty file `rescan/<id>`; a host
watcher (for example a systemd `.path` unit) can run
`occ files:scan --path=<user>/files/<folder>` whenever that directory is non-empty and then delete the triggers.
Set `BUNKR_RESCAN_DIR=off` if you scan some other way (Nextcloud cron, `filesystem_check_changes`, …).
A failed trigger is only logged; the `ok` result still stands.

## Security properties

- **Host allowlists** for page, sign service and media CDN (anchored regexes; the worker refuses to start on an
  unanchored one). https only, no userinfo, no explicit port.
- **`redirect: "manual"`** everywhere; a redirect is followed only while it stays on the same allowlist.
- **GET only**, never `HEAD`.
- The sign **token, `ex` and the signed media URL are never logged** or written to a result. Every log line and
  every result message also passes through `redact()` (query strings, `token=`/`ex=`, long hex strings).
- **Size cap, free-space check, stall timer, total deadline**; the body is counted while streaming.
- **Magic-byte check**: only mp4/m4v/mov/mkv/webm are kept.
- **Name sanitiser + no-overwrite placement**: a hostile title can't escape the dest folder or replace a file.
- Jobs only come from the inbox directory: whoever can write there decides what gets downloaded, so keep it
  writable by your trusted producer only (mount it read-only into the worker).

## Directories

All paths are configurable; the defaults are container paths meant to be bind-mounted.

| Dir (default) | Who writes | Notes |
|---|---|---|
| `/inbox` | your job producer | mounted read-only into the worker |
| `/results` | this worker, exactly once per id | files 0644, so a producer running as another uid can read them |
| `/rescan` | this worker (touch); a host watcher deletes | optional, `BUNKR_RESCAN_DIR=off` |
| `/state` | this worker only | `state.json` `{v, done, slugs}` + `heartbeat` |
| `/dest` | this worker | the Nextcloud folder, e.g. host `/srv/nextcloud/data/<user>/files/Videos` |

Every JSON file is written as `.<name>.tmp` → fsync → `rename`. `state.done` entries are pruned after 90 days.
To download a slug again, delete its entry from `state.slugs` (with the worker stopped, it is read only at start)
or just delete the file from the dest folder.

## Inbox contract: `inbox/<id>.json`

Written by your producer, atomically (write `.<id>.json.tmp`, then rename; dot-files are ignored).

```json
{
  "v": 1,
  "id": "100000000000000001-1",
  "url": "https://bunkr.cr/f/AbCdEf123456",
  "slug": "AbCdEf123456",
  "createdAt": "2026-01-01T12:00:00.000Z"
}
```

| Field | Rule |
|---|---|
| `v` | must be `1` |
| `id` | `^\d{15,22}-[1-5]$`, equal to the file name without `.json`. Designed as `<numeric message id>-<n>` (n = 1-based index of the link within one chat message, max 5); any 15–22 digit number works |
| `url` | `https://<page host>/f/<slug>`, host on `BUNKR_PAGE_HOST_RE`, no query or fragment |
| `slug` | `^[A-Za-z0-9]{6,32}$`, must match the URL path |
| `createdAt` | optional ISO time, used for ordering (falls back to the file mtime) |

Extra fields (for example a chat channel or message id the producer wants back) are ignored. Max file size 4 KB.

## Result contract: `results/<id>.json`

Written exactly once per id; `status` is final.

```json
{"v": 1, "id": "100000000000000001-1", "status": "ok", "file": "Sample Clip & Test [1080p].mp4", "bytes": 52428800, "seconds": 42}
{"v": 1, "id": "100000000000000001-2", "status": "duplicate", "file": "Sample Clip & Test [1080p].mp4", "bytes": 52428800, "seconds": 0}
{"v": 1, "id": "100000000000000001-3", "status": "error", "code": "BK_TYPE", "message": "not a supported video (mp4/m4v/mov/mkv/webm)", "seconds": 3}
```

| Field | Present for | Meaning |
|---|---|---|
| `status` | all | `ok` \| `duplicate` \| `error` |
| `file` | ok, duplicate | final file name inside the dest folder (no path) |
| `bytes` | ok, duplicate | file size |
| `seconds` | ok, duplicate, most errors | wall time of the job |
| `code` | error | reason code, see below |
| `message` | error | short text, ≤ 300 chars, never contains URLs or tokens |

## Reason codes

| Code | Meaning | Retried inside the job? |
|---|---|---|
| `BK_PARSE` | page layout not recognised, file not found (404/410), page redirected off the allowlist, sign/media host not on the allowlist, or page slug ≠ job slug | no |
| `BK_SIGN` | the signing service failed or answered unexpectedly | yes, then final |
| `BK_HTTP` | non-2xx, stall, short/overlong body or missing `Content-Length` after all attempts; media redirect off the allowlist | yes (off-allowlist redirect: no) |
| `BK_TYPE` | not an mp4/m4v/mov/mkv/webm file | no |
| `BK_TOOBIG` | larger than `BUNKR_MAX_FILE_GB` | no |
| `BK_DISK` | free space would drop below `BUNKR_MIN_FREE_GB`, or the disk filled up | no |
| `BK_TIMEOUT` | the job took longer than `BUNKR_TOTAL_TIMEOUT_MIN` | no |
| `BK_INTERNAL` | invalid job file, local file error or a bug | no |

Producers may define their own codes for things they reject before writing a job (for example `BK_BADURL` for a
non-Bunkr link, `BK_ALBUM` for `/a/` album links, `BK_RESTART` for a job lost to a restart); the worker never
writes those.

## Environment

| Var | Default | Notes |
|---|---|---|
| `BUNKR_PAGE_HOST_RE` | `^(www\.)?bunkrr?\.[a-z]{2,6}$` | page host allowlist (anchored regex) |
| `BUNKR_SIGN_HOST_RE` | `^[a-z0-9-]+\.cdn\.cr$` | signing service host allowlist |
| `BUNKR_MEDIA_HOST_RE` | `^[a-z0-9-]+\.(scdn\.st\|cdn\.cr)$` | media CDN host allowlist |
| `BUNKR_MAX_FILE_GB` | `5` | per-file size cap (GiB, decimals allowed) |
| `BUNKR_MIN_FREE_GB` | `20` | free space that must remain on the dest filesystem after the download |
| `BUNKR_ATTEMPTS` | `4` | attempts for page and media (backoff 10 s / 60 s / 5 min, re-signed every attempt) |
| `BUNKR_STALL_SECONDS` | `120` | abort an attempt when no bytes arrive for this long |
| `BUNKR_TOTAL_TIMEOUT_MIN` | `120` | hard deadline per job |
| `BUNKR_POLL_MS` | `5000` | inbox poll interval |
| `BUNKR_DEST` | `/dest` | the Nextcloud folder to save into |
| `BUNKR_INBOX_DIR` | `/inbox` | job files |
| `BUNKR_RESULTS_DIR` | `/results` | result files |
| `BUNKR_RESCAN_DIR` | `/rescan` | rescan trigger files; `off` disables them |
| `BUNKR_STATE_DIR` | `/state` | `state.json` + `heartbeat` |

Empty values fall back to the default. Invalid values (unanchored regex, out-of-range numbers) make the worker
exit with code 2 at startup. In `docker-compose.yml`, write a regex `$` as `$$`.

When Bunkr rotates domains, widen the matching regex (never loosen it to `.*`) and restart. If a job fails with
`BK_PARSE` on a page that loads fine in a browser, Bunkr changed the page layout and the parser in
`src/bunkr.mjs` needs an update.

## Running it

```bash
node --test test/*.test.mjs          # local fake server only, no live network
docker build -t bunkr-to-nextcloud-worker .
```

Minimal compose service (adjust the host paths and uid to your Nextcloud install):

```yaml
services:
  worker:
    image: bunkr-to-nextcloud-worker
    build: .
    restart: unless-stopped
    user: "33:33"
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    tmpfs: ["/tmp:size=16m,mode=1777"]
    volumes:
      - /srv/nextcloud/data/alice/files/Videos:/dest    # rw; .part + rename happen in the SAME dir
      - /srv/bunkr-to-nextcloud/inbox:/inbox:ro
      - /srv/bunkr-to-nextcloud/results:/results
      - /srv/bunkr-to-nextcloud/rescan:/rescan
      - /srv/bunkr-to-nextcloud/state:/state
    healthcheck:
      test: ["CMD", "node", "-e", "process.exit(Date.now()-require('fs').statSync('/state/heartbeat').mtimeMs<180000?0:1)"]
      interval: 60s
      timeout: 10s
      start_period: 30s
      retries: 3
    mem_limit: 256m
```

Queue a job by hand. `inbox/` belongs to the bot (`BOT_UID:BOT_GID`, default 1000:1000, mode 2755), so write as
that uid, and the job file must be readable by the worker uid (mode 0644; a restrictive umask would otherwise
make it 0600 and the job ends in `BK_INTERNAL`):

```bash
inbox=/srv/bunkr-to-nextcloud/inbox
id="$(date +%s%N | cut -c1-18)-1"
printf '{"v":1,"id":"%s","url":"https://bunkr.cr/f/AbCdEf123456","slug":"AbCdEf123456"}\n' "$id" \
  | sudo -u '#1000' tee "$inbox/.$id.json.tmp" >/dev/null
sudo -u '#1000' chmod 0644 "$inbox/.$id.json.tmp"
sudo -u '#1000' mv "$inbox/.$id.json.tmp" "$inbox/$id.json"
cat /srv/bunkr-to-nextcloud/results/$id.json   # once it is done
```

Healthcheck: a timer rewrites `state/heartbeat` every 30 s, also during a long download.

## Logging

One line per stage (page, parsed hosts, sign #n, progress every 30 s, retries, saved, result). Never the sign
token, `ex` or the signed media URL.

## Files

| File | Role |
|---|---|
| `src/index.mjs` | poll loop, dedupe, results and state |
| `src/bunkr.mjs` | config, allowlists, page fetch + parse, signing, `redact()` |
| `src/download.mjs` | resumable, bounded GET into the part file |
| `src/names.mjs` | title sanitiser, magic bytes, no-overwrite placement |
| `src/fsutil.mjs` | atomic JSON, inbox listing, `statfs` |
| `test/` | `node:test` suites against a local fake Bunkr; `fixtures/sample-page.html` is a synthetic page with the structure the parser expects |
