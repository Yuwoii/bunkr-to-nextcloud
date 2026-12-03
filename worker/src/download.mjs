// download.mjs: resumable, bounded media download into a .part file.
//
// Contract (see README.md, "Flow" step 5):
//   - GET only (HEAD returns 403 on Bunkr's CDN and is never sent).
//   - A fresh 200 must carry a valid Content-Length (else retriable BK_HTTP), so the final size is always known.
//   - Content-Length / Content-Range total is checked against maxFileBytes BEFORE writing, and bytes are counted
//     while streaming (abort over the cap or past the declared length).
//   - Free space (statfs on the dest dir) >= remaining bytes + minFreeBytes.
//   - Stall timer (no bytes for stallMs) and a total deadline.
//   - A failed attempt re-signs and resumes with `Range: bytes=<partSize>-`; anything but a 206 with a matching
//     Content-Range restarts from zero.
//   - The signed URL comes from getUrl() and is never logged.
import { open, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { BunkrError, UA, checkUrl, discard, redact } from "./bunkr.mjs";
import { freeBytes } from "./fsutil.mjs";
import { looksLikeVideo } from "./names.mjs";

const GIB = 1024 ** 3;

async function sizeOf(p) {
  try {
    return (await stat(p)).size;
  } catch (e) {
    if (e.code === "ENOENT") return 0;
    throw e;
  }
}

async function removePart(p) {
  try {
    await unlink(p);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}

/** Parse `bytes a-b/total`. Returns null when malformed or the total is unknown ("*"). */
export function parseContentRange(h) {
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(h ?? "").trim());
  if (!m) return null;
  const [start, end, total] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (!Number.isSafeInteger(total) || start > end || end >= total) return null;
  return { start, end, total };
}

function parseLength(h) {
  if (h === null || h === undefined || !/^\d+$/.test(h)) return null;
  const n = Number(h);
  return Number.isSafeInteger(n) ? n : null;
}

const fmtGiB = (n) => `${(n / GIB).toFixed(2)} GiB`;

/**
 * One timer pair per request: stall (reset on every chunk) + absolute deadline. Both abort the request.
 */
function makeGuard(stallMs, deadline) {
  const ac = new AbortController();
  const g = { signal: ac.signal, stalled: false, timedOut: false };
  let stallTimer = null;
  g.kick = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      g.stalled = true;
      ac.abort();
    }, stallMs);
  };
  const deadlineTimer = setTimeout(() => {
    g.timedOut = true;
    ac.abort();
  }, Math.max(0, deadline - Date.now()));
  g.done = () => {
    clearTimeout(stallTimer);
    clearTimeout(deadlineTimer);
  };
  g.kick();
  return g;
}

/**
 * Download into `partPath`.
 * @param {object} o
 * @param {() => Promise<string>} o.getUrl  signs and returns the media URL (throws BunkrError BK_SIGN)
 * @param {string} o.partPath
 * @param {string} o.referer
 * @param {object} o.cfg       loadConfig() result
 * @param {number} o.deadline  epoch ms
 * @param {(msg:string)=>void} [o.log]
 * @param {(ms:number)=>Promise<void>} [o.sleep]
 * @param {typeof fetch} [o.fetchImpl]
 * @returns {Promise<{bytes:number, expected:number|null}>}
 */
export async function downloadFile(o) {
  const { getUrl, partPath, referer, cfg, deadline } = o;
  const log = o.log ?? (() => {});
  const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const fetchImpl = o.fetchImpl ?? fetch;
  const state = { expected: null };
  let lastErr = null;

  for (let attempt = 1; attempt <= cfg.attempts; attempt++) {
    if (attempt > 1) {
      const wait = cfg.backoffMs[Math.min(attempt - 2, cfg.backoffMs.length - 1)];
      if (Date.now() + wait >= deadline) break;
      log(`retry in ${Math.round(wait / 1000)}s (attempt ${attempt}/${cfg.attempts})`);
      await sleep(wait);
    }
    if (Date.now() >= deadline) break;
    try {
      const url = await getUrl();
      const r = await attemptOnce({ url, partPath, referer, cfg, deadline, log, fetchImpl, state });
      return r;
    } catch (e) {
      if (e instanceof BunkrError && e.final) throw e;
      lastErr = e instanceof BunkrError ? e : new BunkrError("BK_HTTP", "the download failed (network error)");
      log(`attempt ${attempt} failed: ${lastErr.code} ${redact(lastErr.message)}`);
    }
  }
  if (Date.now() >= deadline) {
    throw new BunkrError("BK_TIMEOUT", `the download took longer than ${Math.round(cfg.totalTimeoutMs / 60000)} min`, { final: true });
  }
  throw lastErr ?? new BunkrError("BK_HTTP", "the download failed");
}

/** Send one GET (following <= maxRedirects media-allowlisted redirects). */
async function request({ url, start, referer, cfg, guard, fetchImpl }) {
  const headers = { "User-Agent": UA, Referer: referer, "Accept-Encoding": "identity", Accept: "*/*" };
  if (start > 0) headers.Range = `bytes=${start}-`;
  let cur = url;
  for (let hop = 0; ; hop++) {
    if (!checkUrl(cur, cfg.mediaHostRe, cfg)) {
      throw new BunkrError("BK_HTTP", "the CDN redirected off the allowlist", { final: true });
    }
    const res = await fetchImpl(cur, { method: "GET", headers, redirect: "manual", signal: guard.signal });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await discard(res);
      if (!loc || hop >= cfg.maxRedirects) throw new BunkrError("BK_HTTP", "the CDN redirected too often");
      cur = new URL(loc, cur).href;
      continue;
    }
    return res;
  }
}

async function attemptOnce({ url, partPath, referer, cfg, deadline, log, fetchImpl, state }) {
  const guard = makeGuard(cfg.stallMs, deadline);
  let fh = null;
  try {
    let start = await sizeOf(partPath);
    let res = await request({ url, start, referer, cfg, guard, fetchImpl });
    let total = null;
    let append = false;

    if (start > 0) {
      const cr = res.status === 206 ? parseContentRange(res.headers.get("content-range")) : null;
      if (cr && cr.start === start && cr.end === cr.total - 1 && (state.expected === null || cr.total === state.expected)) {
        total = cr.total;
        append = true;
        log(`resuming at ${fmtGiB(start)}`);
      } else if (res.status === 416 && state.expected !== null && start === state.expected) {
        await discard(res);
        return { bytes: start, expected: state.expected };
      } else if (res.status === 200) {
        log("server ignored Range, restarting from zero");
        start = 0;
      } else if (res.status === 206 || res.status === 416) {
        log("unexpected range answer, restarting from zero");
        await discard(res);
        await removePart(partPath);
        start = 0;
        res = await request({ url, start: 0, referer, cfg, guard, fetchImpl });
      } else {
        await discard(res);
        throw new BunkrError("BK_HTTP", `Bunkr's CDN kept refusing the download (HTTP ${res.status})`);
      }
    }
    if (start === 0) {
      if (res.status !== 200) {
        await discard(res);
        throw new BunkrError("BK_HTTP", `Bunkr's CDN kept refusing the download (HTTP ${res.status})`);
      }
      total = parseLength(res.headers.get("content-length"));
      if (total === null) {
        // Without an announced size a cleanly-ended short body would pass every later check (Bunkr's CDN
        // always sends it). Retriable: the next attempt re-signs and asks again.
        await discard(res);
        throw new BunkrError("BK_HTTP", "the CDN did not announce a size");
      }
    }

    if (total !== null && total > cfg.maxFileBytes) {
      await discard(res);
      await removePart(partPath);
      throw new BunkrError("BK_TOOBIG", `the file is ${fmtGiB(total)}, the limit is ${fmtGiB(cfg.maxFileBytes)}`, { final: true });
    }
    if (total !== null) state.expected = total;
    const free = await freeBytes(dirname(partPath));
    const need = (total !== null ? total - start : 0) + cfg.minFreeBytes;
    if (free < need) {
      await discard(res);
      await removePart(partPath);
      throw new BunkrError("BK_DISK", "not enough free disk space", { final: true });
    }

    fh = await open(partPath, append ? "a" : "w", 0o644);
    let size = start;
    let head = start === 0 ? Buffer.alloc(0) : null;
    let nextLog = Date.now() + 30_000;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      guard.kick();
      size += value.byteLength;
      if (size > cfg.maxFileBytes) {
        await reader.cancel().catch(() => {});
        await fh.close();
        fh = null;
        await removePart(partPath);
        throw new BunkrError("BK_TOOBIG", `the file is over the ${fmtGiB(cfg.maxFileBytes)} limit`, { final: true });
      }
      if (total !== null && size > total) {
        await reader.cancel().catch(() => {});
        await fh.close();
        fh = null;
        await removePart(partPath);
        state.expected = null;
        throw new BunkrError("BK_HTTP", "the CDN sent more data than it announced");
      }
      if (head !== null) {
        head = Buffer.concat([head, value]);
        if (head.length >= 8) {
          if (!looksLikeVideo(head)) {
            await reader.cancel().catch(() => {});
            await fh.close();
            fh = null;
            await removePart(partPath);
            throw new BunkrError("BK_TYPE", "not a supported video (mp4/m4v/mov/mkv/webm)", { final: true });
          }
          head = null;
        }
      }
      await fh.write(value);
      if (Date.now() >= nextLog) {
        nextLog = Date.now() + 30_000;
        log(`progress ${fmtGiB(size)}${total !== null ? ` / ${fmtGiB(total)}` : ""}`);
      }
    }
    await fh.close();
    fh = null;
    if (total !== null && size !== total) {
      throw new BunkrError("BK_HTTP", `the download ended early (${fmtGiB(size)} of ${fmtGiB(total)})`);
    }
    return { bytes: size, expected: total };
  } catch (e) {
    if (guard.timedOut) {
      throw new BunkrError("BK_TIMEOUT", `the download took longer than ${Math.round(cfg.totalTimeoutMs / 60000)} min`, { final: true });
    }
    if (guard.stalled) throw new BunkrError("BK_HTTP", `the download stalled (no data for ${Math.round(cfg.stallMs / 1000)}s)`);
    if (e instanceof BunkrError) throw e;
    if (e?.code === "ENOSPC") throw new BunkrError("BK_DISK", "the disk filled up during the download", { final: true });
    if (e?.syscall) throw new BunkrError("BK_INTERNAL", `local file error (${e.code ?? "error"})`, { final: true });
    throw new BunkrError("BK_HTTP", "the download failed (network error)");
  } finally {
    guard.done();
    if (fh) await fh.close().catch(() => {});
  }
}
