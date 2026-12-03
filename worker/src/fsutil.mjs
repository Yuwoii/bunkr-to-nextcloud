// fsutil.mjs: small file-system helpers (atomic JSON writes, inbox listing, free space, cleanup).
import { open, readdir, rename, unlink, statfs, stat, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";

export const JOB_ID_RE = /^\d{15,22}-[1-5]$/;
export const SLUG_RE = /^[A-Za-z0-9]{6,32}$/;
export const MAX_INBOX_BYTES = 4096;

/** Write JSON atomically: `.<name>.tmp` in the same dir, fsync, rename. Mode 0644. */
export async function writeJsonAtomic(dir, name, obj) {
  const tmp = join(dir, `.${name}.tmp`);
  const fh = await open(tmp, "w", 0o644);
  try {
    await fh.chmod(0o644); // independent of umask: the job producer usually runs as another uid and reads results as "other"
    await fh.writeFile(JSON.stringify(obj) + "\n");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, join(dir, name));
}

export async function fileExists(p) {
  try {
    await stat(p);
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}

/** Create (or refresh) an empty trigger file. */
export async function touch(p) {
  const fh = await open(p, "a", 0o644);
  await fh.close();
}

/** Free bytes available to an unprivileged writer on the filesystem holding `dir`. */
export async function freeBytes(dir) {
  const s = await statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}

/** Delete this worker's leftover `.bunkr-*.part` files in `dir`. Returns the names removed. */
export async function removeLeftoverParts(dir) {
  const removed = [];
  for (const name of await readdir(dir)) {
    if (/^\.bunkr-.*\.part$/.test(name)) {
      try {
        await unlink(join(dir, name));
        removed.push(name);
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
    }
  }
  return removed;
}

/**
 * Validate one parsed inbox job against the inbox contract (README.md). Returns an error string or null.
 * `pageHostOk(url)` is the page-host allowlist check (bunkr.mjs checkUrl).
 */
export function validateJob(job, id, pageHostOk) {
  if (!job || typeof job !== "object" || Array.isArray(job)) return "not an object";
  if (job.v !== 1) return "unsupported version";
  if (job.id !== id) return "id mismatch";
  if (typeof job.slug !== "string" || !SLUG_RE.test(job.slug)) return "bad slug";
  if (typeof job.url !== "string") return "bad url";
  let u;
  try {
    u = new URL(job.url);
  } catch {
    return "bad url";
  }
  if (!pageHostOk(u.href)) return "url host not allowed";
  if (u.pathname !== `/f/${job.slug}` || u.search || u.hash) return "url/slug mismatch";
  return null;
}

/**
 * List candidate jobs in `inboxDir`: `<id>.json`, id regex, <= 4 KB, parsed. Invalid files are returned with
 * `error` set (only when the id itself is valid, so a result can be written); junk names are skipped.
 * @returns {Promise<Array<{id:string, job?:object, error?:string, createdAt:number}>>} sorted by createdAt, id
 */
export async function listInbox(inboxDir, pageHostOk, skip = () => false) {
  const out = [];
  let names;
  try {
    names = await readdir(inboxDir);
  } catch (e) {
    if (e.code === "ENOENT") return out;
    throw e;
  }
  for (const name of names) {
    if (name.startsWith(".") || !name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (!JOB_ID_RE.test(id) || skip(id)) continue;
    const p = join(inboxDir, name);
    let entry;
    try {
      const st = await stat(p);
      if (!st.isFile()) continue;
      if (st.size > MAX_INBOX_BYTES) {
        entry = { id, error: "job file too large", createdAt: st.mtimeMs };
      } else {
        const job = JSON.parse(await readFile(p, "utf8"));
        const err = validateJob(job, id, pageHostOk);
        const created = Date.parse(job?.createdAt);
        entry = err
          ? { id, error: err, createdAt: Number.isFinite(created) ? created : st.mtimeMs }
          : { id, job, createdAt: Number.isFinite(created) ? created : st.mtimeMs };
      }
    } catch (e) {
      if (e.code === "ENOENT") continue; // vanished between readdir and read
      entry = { id, error: e instanceof SyntaxError ? "invalid JSON" : `unreadable (${e.code ?? "error"})`, createdAt: 0 };
    }
    out.push(entry);
  }
  out.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}

export async function readJson(p, fallback) {
  try {
    return JSON.parse(await readFile(p, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw e;
  }
}

export async function writeHeartbeat(stateDir, now = new Date()) {
  await writeFile(join(stateDir, "heartbeat"), now.toISOString() + "\n", { mode: 0o644 });
}
