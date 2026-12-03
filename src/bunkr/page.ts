// page.ts: host allowlists, Bunkr page fetch and page parser.
//
// Security contract:
//   - The page is parsed as TEXT only. It is never executed, and no URL found on it is fetched here. The only URLs
//     used later are jsCDN (media allowlist) and signUrl (sign allowlist), both checked before they are returned.
//     No fallbacks: unknown layout -> BK_PARSE.
//   - redirect:"manual"; redirects are followed (<= 3 hops) only while they stay on the page allowlist.
//   - https only, no userinfo, no explicit port (tests may opt into http via HostRules.allowInsecure, never env).
//   - 5 MB body cap, 30 s timeout. Error messages are fixed strings: no URLs, tokens or response bodies.
import { BunkrError } from "../errors.js";
import { decodeEntities } from "./names.js";

export interface HostRules {
  page: RegExp;
  sign: RegExp;
  media: RegExp;
  /** tests only: allow http and explicit ports. Never set from env. */
  allowInsecure?: boolean;
}

export interface ParsedPage {
  /** og:title, HTML-decoded once ("" when the page has none) */
  title: string;
  /** jsCDN: the unsigned media URL (on the media allowlist) */
  cdnUrl: string;
  /** signUrl: the signing endpoint (on the sign allowlist) */
  signUrl: string;
  /** jsSlug from the page, or null when the page doesn't declare one */
  slug: string | null;
  /** extra (optional): the page URL after redirects; its host is the right `pageHost` for download() */
  finalUrl?: string;
  /** extra (optional): jsType from the page, e.g. "video/mp4" */
  type?: string | null;
}

export const UA = "Mozilla/5.0";
export const DEFAULT_PAGE_HOST_RE = "^(www\\.)?bunkrr?\\.[a-z]{2,6}$";
export const DEFAULT_SIGN_HOST_RE = "^[a-z0-9-]+\\.cdn\\.cr$";
export const DEFAULT_MEDIA_HOST_RE = "^[a-z0-9-]+\\.(scdn\\.st|cdn\\.cr)$";
export const PAGE_TIMEOUT_MS = 30_000;
export const PAGE_MAX_BYTES = 5 * 1024 * 1024;
export const MAX_REDIRECTS = 3;
const SLUG_PATH_RE = /^\/f\/([A-Za-z0-9]{6,32})$/;

/** Compile a host regex that must be anchored `^…$`. Throws a plain Error naming `name` otherwise. */
export function anchoredRe(name: string, src: string): RegExp {
  if (typeof src !== "string" || !src.startsWith("^") || !src.endsWith("$")) {
    throw new Error(`${name} must be anchored with ^$`);
  }
  try {
    return new RegExp(src);
  } catch {
    throw new Error(`${name} is not a valid regular expression`);
  }
}

/** The built-in allowlists (what config.ts uses when the env doesn't override them). */
export function defaultHostRules(): HostRules {
  return {
    page: new RegExp(DEFAULT_PAGE_HOST_RE),
    sign: new RegExp(DEFAULT_SIGN_HOST_RE),
    media: new RegExp(DEFAULT_MEDIA_HOST_RE),
  };
}

/** Is `href` an allowed URL for host regex `re`? https, no userinfo, no explicit port. */
export function checkUrl(href: string, re: RegExp, opts: { allowInsecure?: boolean } = {}): boolean {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (opts.allowInsecure) {
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  } else if (u.protocol !== "https:" || u.port !== "") {
    return false;
  }
  return re.test(u.hostname);
}

/** Read a fetch Response body as UTF-8 text with a byte cap. Returns null when the cap is exceeded. */
export async function readCapped(res: Response, cap: number): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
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

/** Drop a response body without reading it. */
export async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    /* ignore */
  }
}

/** Combine an optional caller signal with a timeout. */
export function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const t = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, t]) : t;
}

/** Throw the caller's abort reason (shutdown) unchanged so it is not mistaken for a Bunkr failure. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException("aborted", "AbortError");
}

const netReason = (e: unknown): string =>
  (e as { name?: string } | null)?.name === "TimeoutError" ? "timeout" : "network error";

function parseAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag))) attrs[m[1]!.toLowerCase()] = (m[2] ?? m[3])!;
  return attrs;
}

function jsStringVar(html: string, name: string): { error: true } | { error?: false; value: string | null } {
  const re = new RegExp(`\\bvar\\s+${name}\\s*=\\s*"((?:[^"\\\\\\n]|\\\\.)*)"\\s*;`, "g");
  const values = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    try {
      const v: unknown = JSON.parse(`"${m[1]}"`);
      if (typeof v === "string") values.add(v);
    } catch {
      return { error: true };
    }
  }
  if (values.size > 1) return { error: true };
  return { value: values.size ? [...values][0]! : null };
}

const layoutError = () => new BunkrError("BK_PARSE", "page layout not recognised (Bunkr may have changed it)", { final: true });

/**
 * Parse a Bunkr /f/ page (text only). Does NOT check the host allowlists (fetchAndParse does).
 * @throws BunkrError BK_PARSE (final) when the layout isn't recognised
 */
export function parsePage(html: string): Required<Omit<ParsedPage, "finalUrl">> {
  if (typeof html !== "string") throw layoutError();
  let title = "";
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const a = parseAttrs(tag);
    if ((a.property ?? a.name) === "og:title" && typeof a.content === "string") {
      title = decodeEntities(a.content);
      break;
    }
  }
  const cdn = jsStringVar(html, "jsCDN");
  const sign = jsStringVar(html, "signUrl");
  const slug = jsStringVar(html, "jsSlug");
  const type = jsStringVar(html, "jsType");
  if (cdn.error || sign.error || slug.error || type.error || !cdn.value || !sign.value) throw layoutError();
  return { title, cdnUrl: cdn.value, signUrl: sign.value, slug: slug.value, type: type.value };
}

/**
 * GET the page (<= 3 allowlisted redirects, 5 MB cap, 30 s). Returns the HTML and the final URL.
 * Errors: BK_PARSE final (off-allowlist, too many redirects, 404/410, too large), BK_HTTP retriable (network,
 * timeout, other non-2xx). A caller abort rethrows the signal's reason.
 */
export async function fetchPage(
  pageUrl: string,
  rules: HostRules,
  opts: { signal?: AbortSignal; fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number } = {},
): Promise<{ html: string; finalUrl: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const signal = withTimeout(opts.signal, opts.timeoutMs ?? PAGE_TIMEOUT_MS);
  const ins = { allowInsecure: rules.allowInsecure === true };
  let cur = pageUrl;
  for (let hop = 0; ; hop++) {
    if (!checkUrl(cur, rules.page, ins)) {
      throw new BunkrError(
        "BK_PARSE",
        hop === 0 ? "the link is not on the Bunkr allowlist" : "the page redirected off the Bunkr allowlist",
        { final: true },
      );
    }
    let res: Response;
    try {
      res = await fetchImpl(cur, {
        method: "GET",
        headers: { "User-Agent": UA, Accept: "text/html" },
        redirect: "manual",
        signal,
      });
    } catch (e) {
      throwIfAborted(opts.signal);
      throw new BunkrError("BK_HTTP", `could not load the Bunkr page (${netReason(e)})`);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await discard(res);
      if (!loc || hop >= MAX_REDIRECTS) {
        throw new BunkrError("BK_PARSE", "the Bunkr page redirected too often", { final: true });
      }
      try {
        cur = new URL(loc, cur).href;
      } catch {
        throw new BunkrError("BK_PARSE", "the Bunkr page sent a bad redirect", { final: true });
      }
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
    let html: string | null;
    try {
      html = await readCapped(res, opts.maxBytes ?? PAGE_MAX_BYTES);
    } catch (e) {
      throwIfAborted(opts.signal);
      throw new BunkrError("BK_HTTP", `could not load the Bunkr page (${netReason(e)})`);
    }
    if (html === null) throw new BunkrError("BK_PARSE", "the Bunkr page is unexpectedly large", { final: true });
    return { html, finalUrl: cur };
  }
}

/**
 * Fetch + parse a Bunkr /f/ page and check everything found on it against the allowlists.
 * - single attempt: retriable failures throw a non-final BunkrError (BK_HTTP); the caller decides on retries.
 * - when the link is `/f/<slug>` (or opts.expectedSlug is given) and the page declares a different jsSlug -> BK_PARSE.
 * - signUrl must match rules.sign and cdnUrl rules.media, else BK_PARSE (final); neither is contacted here.
 * `opts.expectedSlug` is an optional extra beyond the spec'd opts.
 */
export async function fetchAndParse(
  pageUrl: string,
  rules: HostRules,
  opts: { signal?: AbortSignal; fetchImpl?: typeof fetch; expectedSlug?: string } = {},
): Promise<ParsedPage> {
  const { html, finalUrl } = await fetchPage(pageUrl, rules, opts);
  const p = parsePage(html);
  let expected = opts.expectedSlug ?? null;
  if (expected === null) {
    try {
      expected = SLUG_PATH_RE.exec(new URL(pageUrl).pathname)?.[1] ?? null;
    } catch {
      expected = null;
    }
  }
  if (p.slug !== null && expected !== null && p.slug !== expected) {
    throw new BunkrError("BK_PARSE", "the page belongs to a different file", { final: true });
  }
  const ins = { allowInsecure: rules.allowInsecure === true };
  if (!checkUrl(p.signUrl, rules.sign, ins)) {
    throw new BunkrError("BK_PARSE", "the signing host isn't on the allowlist (Bunkr may have changed it)", { final: true });
  }
  if (!checkUrl(p.cdnUrl, rules.media, ins)) {
    throw new BunkrError("BK_PARSE", "the media host isn't on the allowlist (Bunkr may have changed it)", { final: true });
  }
  return { ...p, finalUrl };
}
