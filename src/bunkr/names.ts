// names.ts: pure helpers for file names and container detection (no I/O).
//
// Contract (README "Flow", steps 3-4):
//   title (already HTML-decoded by page.ts) -> NFC -> strip / \ NUL + control chars (+ bidi overrides) -> collapse
//   whitespace -> strip leading dots/spaces and trailing dots/spaces -> extension must match the detected
//   container (else replaced/appended) -> <= 200 bytes UTF-8 keeping the extension -> empty = bunkr-<slug>.<ext>.
//   Collisions get " (2)", " (3)", ... (withSuffix); the uploader never overwrites an existing file.

export const MAX_NAME_BYTES = 200;

export type ContainerExt = "mp4" | "mov" | "m4v" | "mkv" | "webm";
export type ContainerFamily = "isobmff" | "matroska";

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…", copy: "©",
  reg: "®", trade: "™", laquo: "«", raquo: "»", middot: "·", bull: "•",
};

/** Decode HTML entities exactly once (numeric dec/hex + a small named table; unknown names stay as-is). */
export function decodeEntities(s: string): string {
  return String(s).replace(/&(#[xX][0-9a-fA-F]{1,8}|#[0-9]{1,10}|[A-Za-z][A-Za-z0-9]{1,31});/g, (m, body: string) => {
    if (body[0] === "#") {
      const cp = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "�";
      return String.fromCodePoint(cp);
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body]! : m;
  });
}

// The family decides which extensions are acceptable for a file.
const FAMILY_OF: Record<ContainerExt, ContainerFamily> = {
  mp4: "isobmff", m4v: "isobmff", mov: "isobmff", mkv: "matroska", webm: "matroska",
};
const FAMILIES: Record<ContainerFamily, readonly ContainerExt[]> = {
  isobmff: ["mp4", "m4v", "mov"],
  matroska: ["mkv", "webm"],
};

/**
 * Detect the container from the first bytes of the file (at least 12 bytes; up to 4 KB helps tell webm from mkv).
 * `ftyp` at offset 4 -> mp4/m4v/mov; EBML magic 1A45DFA3 -> mkv/webm; anything else -> null.
 * (`family` is an extra field beyond the spec'd `{ext}`.)
 */
export function detectContainer(head: Buffer): { ext: ContainerExt; family: ContainerFamily } | null {
  if (!head || head.length < 12) return null;
  if (head.toString("latin1", 4, 8) === "ftyp") {
    const brand = head.toString("latin1", 8, 12);
    if (brand === "qt  ") return { family: "isobmff", ext: "mov" };
    if (brand.startsWith("M4V")) return { family: "isobmff", ext: "m4v" };
    return { family: "isobmff", ext: "mp4" };
  }
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    const doc = head.toString("latin1", 0, Math.min(head.length, 4096));
    return { family: "matroska", ext: doc.includes("webm") && !doc.includes("matroska") ? "webm" : "mkv" };
  }
  return null;
}

/** Cheap early check on the first bytes of a download: could this become a supported video at all? */
export function looksLikeVideo(head: Buffer): boolean {
  if (head.length < 8) return true; // not enough data yet
  if (head.toString("latin1", 4, 8) === "ftyp") return true;
  return head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
}

// Suffixes that are treated as an extension (and therefore replaced) when they don't fit the container.
// Anything else after the last dot ("Episode 1.5", "v2.final") is part of the name and the extension is appended.
const KNOWN_EXT = new Set([
  "mp4", "m4v", "mov", "mkv", "webm", "avi", "wmv", "flv", "f4v", "ts", "m2ts", "mts", "mpg", "mpeg", "3gp",
  "ogv", "ogg", "vob", "rm", "rmvb", "asf", "divx", "gif", "jpg", "jpeg", "png", "webp", "heic", "mp3", "m4a",
  "aac", "wav", "flac", "zip", "rar", "7z", "txt", "html", "htm", "exe", "bin", "part", "tmp",
]);

const utf8Len = (s: string): number => Buffer.byteLength(s, "utf8");

/** Cut `s` to at most `maxBytes` UTF-8 bytes on a code-point boundary. */
function cutUtf8(s: string, maxBytes: number): string {
  if (utf8Len(s) <= maxBytes) return s;
  let out = "";
  let n = 0;
  for (const ch of s) {
    const b = utf8Len(ch);
    if (n + b > maxBytes) break;
    out += ch;
    n += b;
  }
  return out;
}

function trimEdges(s: string): string {
  return s.replace(/^[.\s]+/u, "").replace(/[.\s]+$/u, "");
}

function cleanRaw(raw: string): string {
  let s = String(raw ?? "").normalize("NFC");
  // path separators, NUL, C0/C1 controls, DEL, bidi embedding/override/isolate controls
  s = s.replace(/[/\\\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, " ");
  return s.replace(/\s+/gu, " ").trim();
}

/** Clean an arbitrary (already decoded) string into a safe single path component (no extension handling). */
export function cleanComponent(raw: string): string {
  return trimEdges(cleanRaw(raw));
}

/**
 * Build the final file name.
 * @param title  the page title, ALREADY HTML-decoded (ParsedPage.title); it is not decoded again
 * @param slug   Bunkr slug, used for the fallback name `bunkr-<slug>.<ext>`
 * @param ext    detected container extension (detectContainer(...).ext)
 */
export function finalName(title: string, slug: string, ext: string): string {
  const fam = FAMILY_OF[ext.toLowerCase() as ContainerExt];
  const allowed: readonly string[] = fam ? FAMILIES[fam] : [ext.toLowerCase()];
  let stem = cleanRaw(title).replace(/[.\s]+$/u, ""); // leading dots are trimmed after the extension split
  let outExt = ext;
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(stem);
  if (m) {
    const cur = m[1]!.toLowerCase();
    if (allowed.includes(cur)) {
      outExt = m[1]!; // keep the original spelling (e.g. ".MP4")
      stem = stem.slice(0, -m[0].length);
    } else if (KNOWN_EXT.has(cur)) {
      stem = stem.slice(0, -m[0].length); // wrong/foreign extension -> replaced
    }
  }
  const fallback = `bunkr-${cleanComponent(slug) || "file"}`;
  stem = trimEdges(stem);
  if (!stem) stem = fallback;
  const suffix = `.${outExt}`;
  stem = trimEdges(cutUtf8(stem, MAX_NAME_BYTES - utf8Len(suffix)));
  if (!stem) stem = fallback;
  return stem + suffix;
}

/** "a.mp4", 2 -> "a (2).mp4" (still <= MAX_NAME_BYTES). n <= 1 returns the name unchanged. */
export function withSuffix(name: string, n: number): string {
  if (n <= 1) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  const tag = ` (${n})`;
  const cut = trimEdges(cutUtf8(stem, MAX_NAME_BYTES - utf8Len(tag) - utf8Len(ext)));
  return cut + tag + ext;
}
