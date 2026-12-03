// download.ts: sign + resumable, bounded media download into a staging file.
//
// Contract (README "Flow", step 2):
//   - GET only (HEAD returns 403 on Bunkr's CDN and is never sent).
//   - Every attempt signs again (`GET <signUrl>?path=<encoded path>` -> {ex, token}) and, when part of the file is
//     already on disk, resumes with `Range: bytes=<partSize>-`. Anything but a 206 with a matching Content-Range
//     restarts from zero.
//   - A fresh 200 must carry a valid Content-Length (else retriable BK_HTTP), so the final size is always known.
//   - The size is checked against maxBytes BEFORE writing, and bytes are counted while streaming (abort over the cap
//     or past the declared length).
//   - Free space (statfs on the staging dir) >= remaining bytes + minFreeBytes.
//   - Stall timer (no bytes for stallMs) and an absolute deadline.
//   - Redirects (redirect:"manual") are followed only while they stay on the media allowlist; the sign request
//     follows none.
//   - The token, `ex` and the signed URL are never logged or put in an error message.
//   - On any failure the staging file is removed before the error is thrown.
import { open, stat, statfs, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { BunkrError } from "../errors.js";
import { UA, checkUrl, discard, readCapped, throwIfAborted, withTimeout, type HostRules, type ParsedPage } from "./page.js";
import { looksLikeVideo } from "./names.js";

export interface DownloadOpts {
  rules: HostRules;
  /** host of the (final) page URL, used for `Referer: https://<pageHost>/` (ParsedPage.finalUrl's host) */
  pageHost: string;
  /** staging file */
  dest: string;
  maxBytes: number;
  minFreeBytes: number;
  attempts: number;
  backoffMs: number[];
  stallMs: number;
  /** epoch ms */
  deadline: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (m: string) => void;
}

const GIB = 1024 ** 3;
const SIGN_TIMEOUT_MS = 30_000;
const SIGN_MAX_BYTES = 64 * 1024;
const MAX_REDIRECTS = 3;
const PROGRESS_EVERY_MS = 30_000;

const fmtGiB = (n: number): string => `${(n / GIB).toFixed(2)} GiB`;
const errCode = (e: unknown): string | undefined => (e as { code?: string } | null)?.code;

async function sizeOf(p: string): Promise<number> {
  try {
    return (await stat(p)).size;
  } catch (e) {
    if (errCode(e) === "ENOENT") return 0;
    throw e;
  }
}

async function removeFile(p: string): Promise<void> {
  try {
    await unlink(p);
  } catch (e) {
    if (errCode(e) !== "ENOENT") throw e;
  }
}

/** Free bytes available to an unprivileged writer on the filesystem holding `dir`. */
export async function freeBytes(dir: string): Promise<number> {
  const s = await statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}

/** Read the first `n` bytes of a file (for detectContainer). */
export async function readHead(p: string, n = 4096): Promise<Buffer> {
  const fh = await open(p, "r");
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** Parse `bytes a-b/total`. Returns null when malformed or the total is unknown ("*"). */
export function parseContentRange(h: string | null | undefined): { start: number; end: number; total: number } | null {
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(h ?? "").trim());
  if (!m) return null;
  const [start, end, total] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (!Number.isSafeInteger(total) || start > end || end >= total) return null;
  return { start, end, total };
}

function parseLength(h: string | null): number | null {
  if (h === null || !/^\d+$/.test(h)) return null;
  const n = Number(h);
  return Number.isSafeInteger(n) ? n : null;
}

/** Build the Referer for `pageHost` and make sure it is on the page allowlist. */
function refererFor(pageHost: string, rules: HostRules): string {
  const ref = `${rules.allowInsecure ? "http" : "https"}://${pageHost}/`;
  let ok = false;
  try {
    ok = new URL(ref).pathname === "/" && checkUrl(ref, rules.page, { allowInsecure: rules.allowInsecure === true });
  } catch {
    ok = false;
  }
  if (!ok) throw new BunkrError("BK_PARSE", "the page host isn't on the allowlist", { final: true });
  return ref;
}

/**
 * Ask the sign service for a token, the way the page's own player does.
 * @returns the signed media URL (a secret: never log it)
 */
export async function signMediaUrl(
  page: Pick<ParsedPage, "signUrl" | "cdnUrl">,
  referer: string,
  rules: HostRules,
  opts: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<string> {
  const ins = { allowInsecure: rules.allowInsecure === true };
  if (!checkUrl(page.signUrl, rules.sign, ins)) {
    throw new BunkrError("BK_PARSE", "the signing host isn't on the allowlist (Bunkr may have changed it)", { final: true });
  }
  if (!checkUrl(page.cdnUrl, rules.media, ins)) {
    throw new BunkrError("BK_PARSE", "the media host isn't on the allowlist (Bunkr may have changed it)", { final: true });
  }
  let path: string;
  try {
    path = decodeURIComponent(new URL(page.cdnUrl).pathname);
  } catch {
    throw new BunkrError("BK_PARSE", "page layout not recognised (bad media path)", { final: true });
  }
  const u = new URL(page.signUrl);
  u.hash = "";
  u.search = "?path=" + encodeURIComponent(path);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const signal = withTimeout(opts.signal, SIGN_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetchImpl(u.href, {
      method: "GET",
      headers: { "User-Agent": UA, Accept: "application/json", Referer: referer },
      redirect: "manual",
      signal,
    });
  } catch (e) {
    throwIfAborted(opts.signal);
    const why = (e as { name?: string } | null)?.name === "TimeoutError" ? "timeout" : "network error";
    throw new BunkrError("BK_SIGN", `the signing service was unreachable (${why})`);
  }
  if (res.status !== 200) {
    await discard(res);
    throw new BunkrError("BK_SIGN", `the signing service returned HTTP ${res.status}`);
  }
  let body: { token?: unknown; ex?: unknown } | null;
  try {
    const text = await readCapped(res, SIGN_MAX_BYTES);
    const parsed: unknown = text === null ? null : JSON.parse(text);
    body = parsed && typeof parsed === "object" ? (parsed as { token?: unknown; ex?: unknown }) : null;
  } catch {
    throwIfAborted(opts.signal);
    body = null;
  }
  const token = body?.token;
  const ex = body?.ex;
  if (
    typeof token !== "string" ||
    !/^[A-Za-z0-9_-]{8,512}$/.test(token) ||
    !((typeof ex === "number" && Number.isInteger(ex) && ex > 0) || (typeof ex === "string" && /^\d{1,12}$/.test(ex)))
  ) {
    throw new BunkrError("BK_SIGN", "the signing service sent an unexpected answer");
  }
  const media = new URL(page.cdnUrl);
  media.searchParams.set("token", token);
  media.searchParams.set("ex", String(ex));
  return media.href;
}

interface Guard {
  signal: AbortSignal;
  stalled: boolean;
  timedOut: boolean;
  kick(): void;
  done(): void;
}

/** One timer pair per attempt: stall (reset on every chunk) + absolute deadline, plus the caller's signal. */
function makeGuard(stallMs: number, deadline: number, outer?: AbortSignal): Guard {
  const ac = new AbortController();
  let stallTimer: NodeJS.Timeout | undefined;
  const onOuter = () => ac.abort();
  outer?.addEventListener("abort", onOuter, { once: true });
  const deadlineTimer = setTimeout(() => {
    g.timedOut = true;
    ac.abort();
  }, Math.max(0, deadline - Date.now()));
  const g: Guard = {
    signal: ac.signal,
    stalled: false,
    timedOut: false,
    kick() {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        g.stalled = true;
        ac.abort();
      }, stallMs);
    },
    done() {
      clearTimeout(stallTimer);
      clearTimeout(deadlineTimer);
      outer?.removeEventListener("abort", onOuter);
    },
  };
  g.kick();
  return g;
}

function abortableSleep(sleep: (ms: number) => Promise<void>, ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return sleep(ms);
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    sleep(ms).then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

const timeoutError = () => new BunkrError("BK_TIMEOUT", "the download took longer than the time limit", { final: true });

/**
 * Download the media of `page` into `o.dest` (sign + GET, up to `o.attempts` attempts with `o.backoffMs`).
 * Verifies that the file on disk has exactly the announced size. Container detection is the caller's job
 * (readHead + detectContainer); an obviously non-video start (HTML etc.) already fails here with BK_TYPE.
 * @throws BunkrError (staging file removed) or the caller signal's reason when aborted.
 */
export async function download(page: ParsedPage, o: DownloadOpts): Promise<{ bytes: number }> {
  try {
    return await downloadInner(page, o);
  } catch (e) {
    await removeFile(o.dest).catch(() => {});
    throw e;
  }
}

async function downloadInner(page: ParsedPage, o: DownloadOpts): Promise<{ bytes: number }> {
  const log = o.log ?? (() => {});
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const fetchImpl = o.fetchImpl ?? fetch;
  const referer = refererFor(o.pageHost, o.rules);
  const attempts = Math.max(1, Math.floor(o.attempts));
  const state: { expected: number | null } = { expected: null };
  let lastErr: BunkrError | null = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    throwIfAborted(o.signal);
    if (attempt > 1) {
      const wait = o.backoffMs.length ? o.backoffMs[Math.min(attempt - 2, o.backoffMs.length - 1)]! : 0;
      if (Date.now() + wait >= o.deadline) break;
      log(`retry in ${Math.round(wait / 1000)}s (attempt ${attempt}/${attempts})`);
      await abortableSleep(sleep, wait, o.signal);
    }
    if (Date.now() >= o.deadline) break;
    try {
      const url = await signMediaUrl(page, referer, o.rules, { signal: o.signal, fetchImpl });
      const r = await attemptOnce(url, referer, o, state, log, fetchImpl);
      const onDisk = await sizeOf(o.dest);
      if (onDisk !== r.bytes || (state.expected !== null && onDisk !== state.expected)) {
        throw new BunkrError("BK_HTTP", "the downloaded size doesn't match what the CDN announced", { final: true });
      }
      return { bytes: onDisk };
    } catch (e) {
      throwIfAborted(o.signal);
      if (e instanceof BunkrError && e.final) throw e;
      lastErr = e instanceof BunkrError ? e : new BunkrError("BK_HTTP", "the download failed (network error)");
      log(`attempt ${attempt} failed: ${lastErr.code} ${lastErr.message}`);
    }
  }
  if (Date.now() >= o.deadline) throw timeoutError();
  throw lastErr ?? new BunkrError("BK_HTTP", "the download failed");
}

/** Send one GET (following <= 3 media-allowlisted redirects). */
async function request(
  url: string,
  start: number,
  referer: string,
  rules: HostRules,
  guard: Guard,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const headers: Record<string, string> = { "User-Agent": UA, Referer: referer, "Accept-Encoding": "identity", Accept: "*/*" };
  if (start > 0) headers.Range = `bytes=${start}-`;
  const ins = { allowInsecure: rules.allowInsecure === true };
  let cur = url;
  for (let hop = 0; ; hop++) {
    if (!checkUrl(cur, rules.media, ins)) {
      throw new BunkrError("BK_HTTP", "the CDN redirected off the allowlist", { final: true });
    }
    const res = await fetchImpl(cur, { method: "GET", headers, redirect: "manual", signal: guard.signal });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await discard(res);
      if (!loc || hop >= MAX_REDIRECTS) throw new BunkrError("BK_HTTP", "the CDN redirected too often");
      try {
        cur = new URL(loc, cur).href;
      } catch {
        throw new BunkrError("BK_HTTP", "the CDN sent a bad redirect", { final: true });
      }
      continue;
    }
    return res;
  }
}

async function attemptOnce(
  url: string,
  referer: string,
  o: DownloadOpts,
  state: { expected: number | null },
  log: (m: string) => void,
  fetchImpl: typeof fetch,
): Promise<{ bytes: number }> {
  const guard = makeGuard(o.stallMs, o.deadline, o.signal);
  const dest = o.dest;
  let fh: import("node:fs/promises").FileHandle | null = null;
  try {
    let start = await sizeOf(dest);
    let res = await request(url, start, referer, o.rules, guard, fetchImpl);
    let total: number | null = null;
    let append = false;

    if (start > 0) {
      const cr = res.status === 206 ? parseContentRange(res.headers.get("content-range")) : null;
      if (cr && cr.start === start && cr.end === cr.total - 1 && (state.expected === null || cr.total === state.expected)) {
        total = cr.total;
        append = true;
        log(`resuming at ${fmtGiB(start)}`);
      } else if (res.status === 416 && state.expected !== null && start === state.expected) {
        await discard(res);
        return { bytes: start };
      } else if (res.status === 200) {
        log("server ignored Range, restarting from zero");
        start = 0;
      } else if (res.status === 206 || res.status === 416) {
        log("unexpected range answer, restarting from zero");
        await discard(res);
        await removeFile(dest);
        start = 0;
        res = await request(url, 0, referer, o.rules, guard, fetchImpl);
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
    const enc = (res.headers.get("content-encoding") ?? "identity").trim().toLowerCase();
    if (enc !== "" && enc !== "identity") {
      // fetch would transparently decode it and the byte counts would no longer match the announced size.
      await discard(res);
      throw new BunkrError("BK_HTTP", "the CDN sent an encoded body");
    }

    if (total !== null && total > o.maxBytes) {
      await discard(res);
      await removeFile(dest);
      throw new BunkrError("BK_TOOBIG", `the file is ${fmtGiB(total)}, the limit is ${fmtGiB(o.maxBytes)}`, { final: true });
    }
    if (total !== null) state.expected = total;
    const free = await freeBytes(dirname(dest));
    const need = (total !== null ? total - start : 0) + o.minFreeBytes;
    if (free < need) {
      await discard(res);
      await removeFile(dest);
      throw new BunkrError("BK_DISK", "not enough free disk space", { final: true });
    }
    if (!res.body) throw new BunkrError("BK_HTTP", "the CDN sent an empty answer");

    fh = await open(dest, append ? "a" : "w", 0o600);
    let size = start;
    let head: Buffer | null = start === 0 ? Buffer.alloc(0) : null;
    let nextLog = Date.now() + PROGRESS_EVERY_MS;
    const reader = res.body.getReader();
    const failStream = async (err: BunkrError, resetExpected = false): Promise<never> => {
      await reader.cancel().catch(() => {});
      await fh?.close();
      fh = null;
      await removeFile(dest);
      if (resetExpected) state.expected = null;
      throw err;
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      guard.kick();
      size += value.byteLength;
      if (size > o.maxBytes) {
        await failStream(new BunkrError("BK_TOOBIG", `the file is over the ${fmtGiB(o.maxBytes)} limit`, { final: true }));
      }
      if (total !== null && size > total) {
        await failStream(new BunkrError("BK_HTTP", "the CDN sent more data than it announced"), true);
      }
      if (head !== null) {
        head = Buffer.concat([head, value]);
        if (head.length >= 8) {
          if (!looksLikeVideo(head)) {
            await failStream(new BunkrError("BK_TYPE", "not a supported video (mp4/m4v/mov/mkv/webm)", { final: true }));
          }
          head = null;
        }
      }
      await fh.write(value);
      if (Date.now() >= nextLog) {
        nextLog = Date.now() + PROGRESS_EVERY_MS;
        log(`progress ${fmtGiB(size)}${total !== null ? ` / ${fmtGiB(total)}` : ""}`);
      }
    }
    await fh.close();
    fh = null;
    if (total !== null && size !== total) {
      throw new BunkrError("BK_HTTP", `the download ended early (${fmtGiB(size)} of ${fmtGiB(total)})`);
    }
    return { bytes: size };
  } catch (e) {
    throwIfAborted(o.signal);
    if (guard.timedOut) throw timeoutError();
    if (guard.stalled) throw new BunkrError("BK_HTTP", `the download stalled (no data for ${Math.round(o.stallMs / 1000)}s)`);
    if (e instanceof BunkrError) throw e;
    if (errCode(e) === "ENOSPC") throw new BunkrError("BK_DISK", "the disk filled up during the download", { final: true });
    if ((e as { syscall?: string } | null)?.syscall) {
      throw new BunkrError("BK_INTERNAL", `local file error (${errCode(e) ?? "error"})`, { final: true });
    }
    throw new BunkrError("BK_HTTP", "the download failed (network error)");
  } finally {
    guard.done();
    if (fh) await (fh as import("node:fs/promises").FileHandle).close().catch(() => {});
  }
}
