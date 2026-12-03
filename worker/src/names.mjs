// names.mjs: pure helpers for file names and container detection (no I/O except placeFile).
//
// Contract (see README.md, "Flow" steps 6-7):
//   og:title -> HTML entities decoded -> NFC -> strip / \ NUL + control chars (+ bidi overrides) -> collapse
//   whitespace -> strip leading dots/spaces and trailing dots/spaces -> extension must match the detected
//   container (else replaced/appended) -> <= 200 bytes UTF-8 keeping the extension -> empty = bunkr-<slug>.<ext>.
//   Collisions get " (2)", " (3)", ... and an existing file is NEVER overwritten.
import { link, unlink, rename, lstat } from "node:fs/promises";
import { join } from "node:path";

export const MAX_NAME_BYTES = 200;

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", ndash: "\u2013", mdash: "\u2014",
  lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d", hellip: "\u2026", copy: "\u00a9",
  reg: "\u00ae", trade: "\u2122", laquo: "\u00ab", raquo: "\u00bb", middot: "\u00b7", bull: "\u2022",
};

/** Decode HTML entities exactly once (numeric dec/hex + a small named table; unknown names stay as-is). */
export function decodeEntities(s) {
  return String(s).replace(/&(#[xX][0-9a-fA-F]{1,8}|#[0-9]{1,10}|[A-Za-z][A-Za-z0-9]{1,31});/g, (m, body) => {
    if (body[0] === "#") {
      const cp = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "\ufffd";
      return String.fromCodePoint(cp);
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : m;
  });
}

// Containers: the family decides which extensions are acceptable; `ext` is the default for that file.
const FAMILIES = {
  isobmff: ["mp4", "m4v", "mov"],
  matroska: ["mkv", "webm"],
};

/**
 * Detect the container from the first bytes of the file.
 * @param {Buffer} head  at least 12 bytes; up to 4 KB helps tell webm from mkv
 * @returns {{family:"isobmff"|"matroska", ext:string} | null}
 */
export function detectContainer(head) {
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
export function looksLikeVideo(head) {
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

function utf8Len(s) {
  return Buffer.byteLength(s, "utf8");
}

/** Cut `s` to at most `maxBytes` UTF-8 bytes on a code-point boundary. */
function cutUtf8(s, maxBytes) {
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

function trimEdges(s) {
  return s.replace(/^[.\s]+/u, "").replace(/[.\s]+$/u, "");
}

function cleanRaw(raw) {
  let s = decodeEntities(String(raw ?? "")).normalize("NFC");
  // path separators, NUL, C0/C1 controls, DEL, bidi embedding/override/isolate controls
  s = s.replace(/[/\\\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ");
  return s.replace(/\s+/gu, " ").trim();
}

/** Clean an arbitrary string into a safe single path component (no extension handling). */
export function cleanComponent(raw) {
  return trimEdges(cleanRaw(raw));
}

/**
 * Build the final file name from the page title.
 * @param {string} title   raw og:title (still HTML-encoded)
 * @param {string} slug    Bunkr slug ([A-Za-z0-9]{6,32})
 * @param {{family:string, ext:string}} detected  from detectContainer
 */
export function buildFileName(title, slug, detected) {
  const allowed = FAMILIES[detected.family] ?? [detected.ext];
  let stem = cleanRaw(title).replace(/[.\s]+$/u, ""); // leading dots are trimmed after the extension split
  let ext = detected.ext;
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(stem);
  if (m) {
    const cur = m[1].toLowerCase();
    if (allowed.includes(cur)) {
      ext = m[1]; // keep the original spelling (e.g. ".MP4")
      stem = stem.slice(0, -m[0].length);
    } else if (KNOWN_EXT.has(cur)) {
      stem = stem.slice(0, -m[0].length); // wrong/foreign extension -> replaced
    }
  }
  stem = trimEdges(stem);
  if (!stem) stem = `bunkr-${slug}`;
  const suffix = `.${ext}`;
  stem = trimEdges(cutUtf8(stem, MAX_NAME_BYTES - utf8Len(suffix)));
  if (!stem) stem = `bunkr-${slug}`;
  return stem + suffix;
}

/** "name.mp4" + n -> "name (n).mp4" (still <= MAX_NAME_BYTES). */
export function numberedName(name, n) {
  if (n <= 1) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  const tag = ` (${n})`;
  const cut = trimEdges(cutUtf8(stem, MAX_NAME_BYTES - utf8Len(tag) - utf8Len(ext)));
  return cut + tag + ext;
}

async function exists(p) {
  try {
    await lstat(p);
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}

/**
 * Move `partPath` to `dir/<name>` without ever overwriting: hard-link (fails with EEXIST if taken) then unlink
 * the part. Same directory, so it's atomic and never crosses a mount. Falls back to exists-check + rename on
 * filesystems without hard links.
 * @returns {Promise<string>} the final name used
 */
export async function placeFile(partPath, dir, name, maxTries = 999, onPlaced = async () => {}) {
  for (let n = 1; n <= maxTries; n++) {
    const candidate = numberedName(name, n);
    const target = join(dir, candidate);
    try {
      await link(partPath, target);
    } catch (e) {
      if (e.code === "EEXIST") continue;
      if (e.code === "EPERM" || e.code === "ENOTSUP" || e.code === "EOPNOTSUPP" || e.code === "EXDEV") {
        if (await exists(target)) continue;
        await rename(partPath, target);
        await onPlaced(candidate);
        return candidate;
      }
      throw e;
    }
    // The file is visible under its final name: let the caller record it BEFORE the part link goes away, so a
    // crash in between leaves state that turns the re-run into a duplicate instead of a " (2)" copy.
    await onPlaced(candidate);
    await unlink(partPath);
    return candidate;
  }
  throw new Error("no free file name");
}
