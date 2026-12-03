// Bunkr link parser (pure; no I/O, no network).
//
// Contract (shared with the downloader worker; see the repository's docs, change both sides together):
//   - extract http(s) URLs from the message text (Discord link suppression `<…>` is unwrapped)
//   - host must match BUNKR_HOST_RE (default ^(www\.)?bunkrr?\.[a-z]{2,6}$) and the path ^/f/[A-Za-z0-9]{6,32}$
//     → job, normalised to https://<host>/f/<slug> (query, fragment, port-less; userinfo/ports are refused)
//   - /a/<…> on a Bunkr host → BK_ALBUM (albums are not supported, nothing is downloaded)
//   - a Bunkr host with any other path, or no Bunkr URL at all → BK_BADURL (with a one-line usage hint)
//   - other (non-Bunkr) URLs and any other text are ignored
//   - at most 5 jobs per message; job n = 1-based index among the ACCEPTED links (so ids stay ^\d{15,22}-[1-5]$);
//     the same slug twice in one message is one job
//
// Error messages never echo the user's URLs back (they go into a Discord reply).

export const BUNKR_MAX_LINKS = 5;
export const BUNKR_JOB_ID_RE = /^\d{15,22}-[1-5]$/;
export const BUNKR_SLUG_RE = /^[A-Za-z0-9]{6,32}$/;
export const DEFAULT_BUNKR_HOST_RE = /^(www\.)?bunkrr?\.[a-z]{2,6}$/;

const FILE_PATH_RE = /^\/f\/([A-Za-z0-9]{6,32})$/;
const ALBUM_PATH_RE = /^\/a\//;
/** http(s) URL, optionally wrapped in <…> (Discord embed suppression). Stops at whitespace and angle brackets. */
const URL_IN_TEXT_RE = /<?(https?:\/\/[^\s<>]+)>?/gi;
/** Trailing characters that are almost always sentence punctuation / markdown, not part of the link. */
const TRAILING_PUNCT_RE = /[.,;:!?)\]}'"*_~|`]+$/;

export const USAGE_HINT = "paste a Bunkr single-file link like `https://bunkr.cr/f/<id>`";

export type LinkErrorCode = "BK_BADURL" | "BK_ALBUM";

export interface BunkrJobLink {
  n: number; // 1-based, ≤ BUNKR_MAX_LINKS
  url: string; // normalised https://<host>/f/<slug>
  host: string;
  slug: string;
}

export interface LinkError {
  code: LinkErrorCode | "BK_INTERNAL"; // BK_INTERNAL: added by the bot when an inbox write fails
  message: string; // short, user-facing, no URLs from the message
  count: number; // how many links in the message hit this error
}

export interface ParsedLinks {
  jobs: BunkrJobLink[];
  errors: LinkError[];
}

/**
 * Bunkr host allowlist from BUNKR_HOST_RE (same name, default and rules as the worker's page allowlist).
 * Unset/empty → the default. Like the worker, a value that is not anchored with ^…$ or is not a valid
 * regex THROWS, so a typo stops the bot at start instead of letting bot and worker disagree.
 * Exposed so a domain rotation is an env change on both sides, not a rebuild.
 */
export function bunkrHostRe(raw: string | undefined = process.env.BUNKR_HOST_RE): RegExp {
  const v = raw?.trim();
  if (!v) return DEFAULT_BUNKR_HOST_RE;
  if (!v.startsWith("^") || !v.endsWith("$")) throw new Error("BUNKR_HOST_RE must be anchored with ^$");
  try {
    return new RegExp(v);
  } catch {
    throw new Error("BUNKR_HOST_RE is not a valid regular expression");
  }
}

/** URL candidates in message order (unwrapped, trailing punctuation stripped). */
export function extractUrls(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URL_IN_TEXT_RE)) {
    const u = m[1]!.replace(TRAILING_PUNCT_RE, "");
    if (u) out.push(u);
  }
  return out;
}

type Classified = { kind: "job"; host: string; slug: string } | { kind: "album" } | { kind: "bad" } | { kind: "other" };

function classify(raw: string, hostRe: RegExp): Classified {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { kind: "other" };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { kind: "other" };
  const host = u.hostname.toLowerCase();
  // Non-Bunkr hosts are just ignored text. Test the regex on the bare hostname only.
  if (!hostRe.test(host)) return { kind: "other" };
  // A Bunkr-looking host with credentials or an explicit port is not a link we normalise; refuse it.
  if (u.username || u.password || u.port) return { kind: "bad" };
  if (ALBUM_PATH_RE.test(u.pathname)) return { kind: "album" };
  const fm = FILE_PATH_RE.exec(u.pathname);
  if (!fm) return { kind: "bad" };
  return { kind: "job", host, slug: fm[1]! };
}

/** Parse a request message (bot mention already removed or not; it is just ignored text). */
export function parseBunkrLinks(text: string, hostRe: RegExp = DEFAULT_BUNKR_HOST_RE): ParsedLinks {
  const jobs: BunkrJobLink[] = [];
  const seen = new Set<string>();
  let albums = 0;
  let bad = 0;
  let overflow = 0;
  let bunkrSeen = 0;
  for (const raw of extractUrls(text ?? "")) {
    const c = classify(raw, hostRe);
    if (c.kind === "other") continue;
    bunkrSeen++;
    if (c.kind === "album") albums++;
    else if (c.kind === "bad") bad++;
    else {
      if (seen.has(c.slug)) continue; // same file twice in one message → one job
      if (jobs.length >= BUNKR_MAX_LINKS) {
        overflow++;
        continue;
      }
      seen.add(c.slug);
      jobs.push({ n: jobs.length + 1, url: `https://${c.host}/f/${c.slug}`, host: c.host, slug: c.slug });
    }
  }
  const errors: LinkError[] = [];
  if (albums) errors.push({ code: "BK_ALBUM", message: "albums aren't supported, paste the single-file links", count: albums });
  if (bad) errors.push({ code: "BK_BADURL", message: `not a Bunkr single-file link; ${USAGE_HINT}`, count: bad });
  if (overflow)
    errors.push({ code: "BK_BADURL", message: `max ${BUNKR_MAX_LINKS} links per message, the rest were skipped; post them again separately`, count: overflow });
  if (!bunkrSeen) errors.push({ code: "BK_BADURL", message: `no Bunkr link found; ${USAGE_HINT}`, count: 1 });
  return { jobs, errors };
}

/** One ❌ line per error group (shown as a reply). */
export function formatLinkErrors(errors: LinkError[]): string {
  return errors.map((e) => `❌ ${e.code}: ${e.message}${e.count > 1 ? ` (${e.count} links)` : ""}`).join("\n");
}

export function jobId(messageId: string, n: number): string {
  const id = `${messageId}-${n}`;
  if (!BUNKR_JOB_ID_RE.test(id)) throw new Error("invalid bunkr job id");
  return id;
}

/** Message id part of a job id (undefined if the id is malformed). */
export function messageIdOfJob(id: string): string | undefined {
  return BUNKR_JOB_ID_RE.test(id) ? id.slice(0, id.lastIndexOf("-")) : undefined;
}
