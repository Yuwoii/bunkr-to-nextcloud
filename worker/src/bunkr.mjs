// bunkr.mjs: config, host allowlists, page parser, page fetch and URL signing.
//
// Security contract (see README.md, "Security properties"):
//   - The page is parsed as TEXT only. It is never executed, and no URL found on it is fetched except jsCDN
//     (media allowlist) and signUrl (sign allowlist). No fallbacks: unknown layout -> BK_PARSE.
//   - Every request uses redirect:"manual"; redirects are followed only while they stay on the same allowlist.
//   - https only, no userinfo, no explicit port (tests may opt into http via cfg.allowInsecure, never from env).
//   - The sign token, `ex` and the signed media URL are never logged or returned in a message.

export const UA = "Mozilla/5.0";

export const DEFAULTS = {
  BUNKR_PAGE_HOST_RE: "^(www\\.)?bunkrr?\\.[a-z]{2,6}$",
  BUNKR_SIGN_HOST_RE: "^[a-z0-9-]+\\.cdn\\.cr$",
  BUNKR_MEDIA_HOST_RE: "^[a-z0-9-]+\\.(scdn\\.st|cdn\\.cr)$",
  BUNKR_MAX_FILE_GB: "5",
  BUNKR_MIN_FREE_GB: "20",
  BUNKR_ATTEMPTS: "4",
  BUNKR_STALL_SECONDS: "120",
  BUNKR_TOTAL_TIMEOUT_MIN: "120",
  BUNKR_DEST: "/dest",
  BUNKR_POLL_MS: "5000",
  BUNKR_INBOX_DIR: "/inbox",
  BUNKR_RESULTS_DIR: "/results",
  BUNKR_RESCAN_DIR: "/rescan",
  BUNKR_STATE_DIR: "/state",
};

const GIB = 1024 ** 3;

export class BunkrError extends Error {
  /**
   * @param {string} code     BK_* reason code (see README.md)
   * @param {string} message  short human-readable text, no URLs/tokens
   * @param {{final?:boolean}} [opts]  final = don't retry
   */
  constructor(code, message, opts = {}) {
    super(message);
    this.name = "BunkrError";
    this.code = code;
    this.final = Boolean(opts.final);
  }
}

/** Remove anything that could carry a secret from a string that is about to be logged. */
export function redact(s) {
  return String(s)
    .replace(/(https?:\/\/[^\s?#"']+)[?#][^\s"']*/gi, "$1?<redacted>")
    .replace(/\b(token|ex)=[^\s&"']+/gi, "$1=<redacted>")
    .replace(/\b[0-9a-f]{32,}\b/gi, "<hex>");
}

function anchoredRe(name, src) {
  if (!src.startsWith("^") || !src.endsWith("$")) throw new Error(`${name} must be anchored with ^$`);
  return new RegExp(src);
}

function num(name, raw, { min, max, int = true }) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) {
    throw new Error(`${name} must be a number in [${min}, ${max}], got ${JSON.stringify(raw)}`);
  }
  return n;
}

/** Build the worker config from env (defaults above). Throws on invalid values. */
export function loadConfig(env = process.env) {
  const g = (k) => (env[k] === undefined || env[k] === "" ? DEFAULTS[k] : env[k]);
  return {
    pageHostRe: anchoredRe("BUNKR_PAGE_HOST_RE", g("BUNKR_PAGE_HOST_RE")),
    signHostRe: anchoredRe("BUNKR_SIGN_HOST_RE", g("BUNKR_SIGN_HOST_RE")),
    mediaHostRe: anchoredRe("BUNKR_MEDIA_HOST_RE", g("BUNKR_MEDIA_HOST_RE")),
    maxFileBytes: num("BUNKR_MAX_FILE_GB", g("BUNKR_MAX_FILE_GB"), { min: 0.001, max: 1000, int: false }) * GIB,
    minFreeBytes: num("BUNKR_MIN_FREE_GB", g("BUNKR_MIN_FREE_GB"), { min: 0, max: 10000, int: false }) * GIB,
    attempts: num("BUNKR_ATTEMPTS", g("BUNKR_ATTEMPTS"), { min: 1, max: 10 }),
    backoffMs: [10_000, 60_000, 300_000],
    stallMs: num("BUNKR_STALL_SECONDS", g("BUNKR_STALL_SECONDS"), { min: 5, max: 3600 }) * 1000,
    totalTimeoutMs: num("BUNKR_TOTAL_TIMEOUT_MIN", g("BUNKR_TOTAL_TIMEOUT_MIN"), { min: 1, max: 1440 }) * 60_000,
    pollMs: num("BUNKR_POLL_MS", g("BUNKR_POLL_MS"), { min: 500, max: 600_000 }),
    dest: g("BUNKR_DEST"),
    inboxDir: g("BUNKR_INBOX_DIR"),
    resultsDir: g("BUNKR_RESULTS_DIR"),
    // "off" disables the rescan trigger files (e.g. when nothing watches the directory)
    rescanDir: g("BUNKR_RESCAN_DIR") === "off" ? null : g("BUNKR_RESCAN_DIR"),
    stateDir: g("BUNKR_STATE_DIR"),
    pageTimeoutMs: 30_000,
    pageMaxBytes: 5 * 1024 * 1024,
    signTimeoutMs: 30_000,
    maxRedirects: 3,
    allowInsecure: false, // tests only; never set from env
  };
}

/** Is `href` an allowed URL for host regex `re`? https, no userinfo, no explicit port. */
export function checkUrl(href, re, cfg = {}) {
  let u;
  try {
    u = new URL(href);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (cfg.allowInsecure) {
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  } else if (u.protocol !== "https:" || u.port !== "") {
    return false;
  }
  return re.test(u.hostname);
}

/** Read a fetch Response body as UTF-8 text with a byte cap. Returns null when the cap is exceeded. */
export async function readCapped(res, cap) {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function discard(res) {
  try {
    await res.body?.cancel();
  } catch {
    /* ignore */
  }
}

function parseAttrs(tag) {
  const attrs = {};
  const re = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(tag))) attrs[m[1].toLowerCase()] = m[2] ?? m[3];
  return attrs;
}

function jsStringVar(html, name) {
  const re = new RegExp(`\\bvar\\s+${name}\\s*=\\s*"((?:[^"\\\\\\n]|\\\\.)*)"\\s*;`, "g");
  const values = new Set();
  let m;
  while ((m = re.exec(html))) {
    try {
      const v = JSON.parse(`"${m[1]}"`);
      if (typeof v === "string") values.add(v);
    } catch {
      return { error: true };
    }
  }
  if (values.size > 1) return { error: true };
  return { value: values.size ? [...values][0] : null };
}

/**
 * Parse a Bunkr /f/ page (text only).
 * @returns {{title:string|null, cdnUrl:string, signUrl:string, slug:string|null, type:string|null}}
 * @throws {BunkrError} BK_PARSE when the layout isn't recognised
 */
export function parsePage(html) {
  if (typeof html !== "string") throw new BunkrError("BK_PARSE", "page layout not recognised", { final: true });
  let title = null;
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const a = parseAttrs(tag);
    if ((a.property ?? a.name) === "og:title" && typeof a.content === "string") {
      title = a.content;
      break;
    }
  }
  const cdn = jsStringVar(html, "jsCDN");
  const sign = jsStringVar(html, "signUrl");
  const slug = jsStringVar(html, "jsSlug");
  const type = jsStringVar(html, "jsType");
  if (cdn.error || sign.error || slug.error || type.error || !cdn.value || !sign.value) {
    throw new BunkrError("BK_PARSE", "page layout not recognised (Bunkr may have changed it)", { final: true });
  }
  return { title, cdnUrl: cdn.value, signUrl: sign.value, slug: slug.value, type: type.value };
}

/**
 * GET the Bunkr page, following <= maxRedirects redirects that stay on the page allowlist.
 * @returns {Promise<{html:string, finalUrl:string}>}
 */
export async function fetchPage(pageUrl, cfg, fetchImpl = fetch) {
  const signal = AbortSignal.timeout(cfg.pageTimeoutMs);
  let cur = pageUrl;
  for (let hop = 0; ; hop++) {
    if (!checkUrl(cur, cfg.pageHostRe, cfg)) {
      throw new BunkrError("BK_PARSE", "the page redirected off the Bunkr allowlist", { final: true });
    }
    let res;
    try {
      res = await fetchImpl(cur, {
        method: "GET",
        headers: { "User-Agent": UA, Accept: "text/html" },
        redirect: "manual",
        signal,
      });
    } catch (e) {
      throw new BunkrError("BK_HTTP", `could not load the Bunkr page (${e?.name === "TimeoutError" ? "timeout" : "network error"})`);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await discard(res);
      if (!loc || hop >= cfg.maxRedirects) {
        throw new BunkrError("BK_PARSE", "the Bunkr page redirected too often", { final: true });
      }
      cur = new URL(loc, cur).href;
      continue;
    }
    if (res.status === 404 || res.status === 410) {
      await discard(res);
      throw new BunkrError("BK_PARSE", `file not found on Bunkr (HTTP ${res.status})`, { final: true });
    }
    if (!res.ok) {
      await discard(res);
      throw new BunkrError("BK_HTTP", `the Bunkr page returned HTTP ${res.status}`);
    }
    let html;
    try {
      html = await readCapped(res, cfg.pageMaxBytes);
    } catch (e) {
      throw new BunkrError("BK_HTTP", `could not load the Bunkr page (${e?.name === "TimeoutError" ? "timeout" : "network error"})`);
    }
    if (html === null) throw new BunkrError("BK_PARSE", "the Bunkr page is unexpectedly large", { final: true });
    return { html, finalUrl: cur };
  }
}

/**
 * Ask the sign service for a token, the way the page's own getSignedUrl() does.
 * @returns {Promise<string>} the signed media URL (a secret: never log it)
 */
export async function signMediaUrl(signUrl, cdnUrl, referer, cfg, fetchImpl = fetch) {
  let path;
  try {
    path = decodeURIComponent(new URL(cdnUrl).pathname);
  } catch {
    throw new BunkrError("BK_PARSE", "page layout not recognised (bad media path)", { final: true });
  }
  const u = new URL(signUrl);
  u.hash = "";
  u.search = "?path=" + encodeURIComponent(path);
  let res;
  try {
    res = await fetchImpl(u.href, {
      method: "GET",
      headers: { "User-Agent": UA, Accept: "application/json", Referer: referer },
      redirect: "manual",
      signal: AbortSignal.timeout(cfg.signTimeoutMs),
    });
  } catch (e) {
    throw new BunkrError("BK_SIGN", `the signing service was unreachable (${e?.name === "TimeoutError" ? "timeout" : "network error"})`);
  }
  if (res.status !== 200) {
    await discard(res);
    throw new BunkrError("BK_SIGN", `the signing service returned HTTP ${res.status}`);
  }
  let body;
  try {
    const text = await readCapped(res, 64 * 1024);
    body = text === null ? null : JSON.parse(text);
  } catch {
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
  const media = new URL(cdnUrl);
  media.searchParams.set("token", token);
  media.searchParams.set("ex", String(ex));
  return media.href;
}
