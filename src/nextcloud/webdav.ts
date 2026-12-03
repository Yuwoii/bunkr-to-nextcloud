// Nextcloud WebDAV client: user id lookup, folder creation, existence/size checks, collision-free names and
// chunked upload v2 (https://docs.nextcloud.com/server/latest/developer_manual/client_apis/WebDAV/chunking.html).
//
// Safety rules:
// - Basic auth (login + app password) on every request; redirects are NEVER followed (redirect: "manual",
//   any 3xx is an error), so credentials never leave the configured origin.
// - Credentials, the Authorization header and server response bodies never appear in logs or error messages.
// - 401/403 -> BK_NCAUTH (final), 507 -> BK_NCQUOTA (final), anything else -> BK_UPLOAD.
// - 5xx and network errors are retried per request with backoff; 4xx are not.

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { withSuffix } from "../bunkr/names.js";
import { BunkrError } from "../errors.js";

export interface NcConfig {
  baseUrl: string;
  user: string;
  appPassword: string;
  chunkBytes: number;
  attempts: number;
  backoffMs: number[];
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (m: string) => void;
}

/** Nextcloud chunked upload v2 allows at most 10000 chunks per upload. */
const MAX_CHUNKS = 10000;
/** PROPFIND / OCS responses are tiny; refuse to buffer more than this. */
const MAX_META_BYTES = 1024 * 1024;
/** Timeout of the size check after an upload (runs without the job signal). */
const VERIFY_TIMEOUT_MS = 30_000;
/** After an abort during the final MOVE: how long to wait for Nextcloud to finish assembling (< shutdown grace 5 s). */
const ABORT_POLL_MS = 3_500;

const PROPFIND_BODY =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<d:propfind xmlns:d="DAV:"><d:prop><d:getcontentlength/><d:resourcetype/></d:prop></d:propfind>';

type ReqBody = NonNullable<RequestInit["body"]>;
type BodyFactory = () => { body: ReqBody; length: number } | null;

interface ReqOpts {
  headers?: Record<string, string>;
  body?: BodyFactory;
  signal?: AbortSignal;
  /** short description for logs, never contains credentials */
  what: string;
  /** statuses treated as success (anything else is mapped to an error) */
  ok: number[];
  /** retry 5xx/network (default true) */
  retry?: boolean;
}

/** Split a user-relative path into clean segments; rejects "." / ".." / NUL / empty input when required. */
export function pathSegments(path: string): string[] {
  const segs = path.split("/").filter((s) => s.length > 0);
  for (const s of segs) {
    if (s === "." || s === ".." || s.includes("\0") || s.includes("\\")) {
      throw new BunkrError("BK_UPLOAD", "invalid remote path", { final: true });
    }
  }
  return segs;
}

/** URL-encode a user-relative path segment by segment ("a b/c#d" -> "a%20b/c%23d"). */
export function encodePath(path: string): string {
  return pathSegments(path).map((s) => encodeURIComponent(s)).join("/");
}

/** Extract `getcontentlength` from a Depth-0 multistatus body (namespace prefix agnostic, digits only). */
export function parseContentLength(xml: string): number | null {
  const m = /<(?:[A-Za-z_][\w.-]*:)?getcontentlength(?:\s[^>]*)?>\s*(\d{1,16})\s*<\//.exec(xml);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

/** True when the multistatus body says the resource is a collection. */
export function parseIsCollection(xml: string): boolean {
  return /<(?:[A-Za-z_][\w.-]*:)?collection\s*\/?>/.test(xml);
}

function isAbort(e: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError");
}

async function drain(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    /* ignore */
  }
}

async function readCapped(res: Response): Promise<string> {
  const len = Number(res.headers.get("content-length") ?? "0");
  if (len > MAX_META_BYTES) {
    await drain(res);
    throw new BunkrError("BK_UPLOAD", "Nextcloud response too large");
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_META_BYTES) {
      await reader.cancel().catch(() => {});
      throw new BunkrError("BK_UPLOAD", "Nextcloud response too large");
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString("utf8");
}

export class Nextcloud {
  private readonly base: string;
  private readonly auth: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (m: string) => void;
  private readonly chunkBytes: number;
  private readonly attempts: number;
  private readonly backoffMs: number[];
  private uidPromise: Promise<string> | null = null;

  constructor(private readonly cfg: NcConfig) {
    let u: URL;
    try {
      u = new URL(cfg.baseUrl);
    } catch {
      throw new Error("NEXTCLOUD_URL is not a valid URL");
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("NEXTCLOUD_URL must be http(s)");
    if (u.username || u.password) throw new Error("NEXTCLOUD_URL must not contain credentials");
    if (u.search || u.hash) throw new Error("NEXTCLOUD_URL must not contain a query or fragment");
    this.base = (u.origin + u.pathname).replace(/\/+$/, "");
    if (!cfg.user || cfg.user.includes(":")) throw new Error("NEXTCLOUD_USER is invalid");
    if (!cfg.appPassword) throw new Error("NEXTCLOUD_APP_PASSWORD is empty");
    if (!Number.isSafeInteger(cfg.chunkBytes) || cfg.chunkBytes < 1) throw new Error("chunkBytes must be > 0");
    this.auth = "Basic " + Buffer.from(`${cfg.user}:${cfg.appPassword}`, "utf8").toString("base64");
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.sleep = cfg.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = cfg.log ?? (() => {});
    this.chunkBytes = cfg.chunkBytes;
    this.attempts = Math.max(1, Math.floor(cfg.attempts || 1));
    this.backoffMs = cfg.backoffMs.length > 0 ? cfg.backoffMs : [0];
  }

  // --------------------------------------------------------------------------------------------- urls

  private filesUrl(uid: string, path: string): string {
    const enc = encodePath(path);
    return `${this.base}/remote.php/dav/files/${encodeURIComponent(uid)}${enc ? "/" + enc : ""}`;
  }

  private uploadsUrl(uid: string, uploadId: string, chunk?: string): string {
    return (
      `${this.base}/remote.php/dav/uploads/${encodeURIComponent(uid)}/${encodeURIComponent(uploadId)}` +
      (chunk ? "/" + encodeURIComponent(chunk) : "")
    );
  }

  // ------------------------------------------------------------------------------------------ request

  /**
   * One logical request with retries on 5xx (except 507) and network errors. Returns the response for an `ok`
   * status (caller must consume/drain the body); throws BunkrError otherwise. Aborts are rethrown as-is.
   */
  private async request(method: string, url: string, o: ReqOpts): Promise<Response> {
    const retry = o.retry !== false;
    let lastStatus = 0;
    for (let attempt = 1; attempt <= this.attempts; attempt++) {
      if (o.signal?.aborted) throw o.signal.reason ?? new Error("aborted");
      const headers: Record<string, string> = { ...(o.headers ?? {}), Authorization: this.auth };
      const init: RequestInit & { duplex?: "half" } = { method, headers, redirect: "manual", signal: o.signal };
      const b = o.body?.();
      if (b) {
        init.body = b.body;
        headers["Content-Length"] = String(b.length);
        if (b.body instanceof ReadableStream) init.duplex = "half";
      }
      let res: Response;
      try {
        res = await this.fetchImpl(url, init);
      } catch (e) {
        if (isAbort(e, o.signal)) throw o.signal?.reason ?? e;
        lastStatus = 0;
        if (!retry || attempt === this.attempts) break;
        this.log(`nextcloud: ${o.what} network error, retry ${attempt}/${this.attempts - 1}`);
        await this.backoff(attempt, o.signal);
        continue;
      }
      if (o.ok.includes(res.status)) return res;
      await drain(res);
      lastStatus = res.status;
      if (res.status === 401 || res.status === 403) {
        throw new BunkrError("BK_NCAUTH", "Nextcloud rejected the login; check NEXTCLOUD_USER / NEXTCLOUD_APP_PASSWORD", {
          final: true,
        });
      }
      if (res.status === 507) throw new BunkrError("BK_NCQUOTA", "Nextcloud storage quota exceeded", { final: true });
      if (res.status >= 300 && res.status < 400) {
        throw new BunkrError("BK_UPLOAD", `Nextcloud answered with a redirect (HTTP ${res.status}); check NEXTCLOUD_URL`, {
          final: true,
        });
      }
      if (res.status < 500) {
        throw new BunkrError("BK_UPLOAD", `Nextcloud ${o.what} failed (HTTP ${res.status})`, { final: true });
      }
      if (!retry || attempt === this.attempts) break;
      this.log(`nextcloud: ${o.what} HTTP ${res.status}, retry ${attempt}/${this.attempts - 1}`);
      await this.backoff(attempt, o.signal);
    }
    throw new BunkrError(
      "BK_UPLOAD",
      lastStatus ? `Nextcloud ${o.what} failed (HTTP ${lastStatus})` : `Nextcloud ${o.what} failed (network error)`,
    );
  }

  /** Waits the backoff for `attempt`, but rejects as soon as `signal` fires (shutdown must not wait minutes). */
  private async backoff(attempt: number, signal?: AbortSignal): Promise<void> {
    const ms = this.backoffMs[Math.min(attempt - 1, this.backoffMs.length - 1)] ?? 0;
    const reason = () => signal?.reason ?? new Error("aborted");
    if (signal?.aborted) throw reason();
    if (!signal) return this.sleep(ms);
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(reason());
      signal.addEventListener("abort", onAbort, { once: true });
      this.sleep(ms).then(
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

  // ------------------------------------------------------------------------------------------ public

  /** The Nextcloud user id (may differ from the login name). Cached after the first success. */
  userId(): Promise<string> {
    if (!this.uidPromise) {
      this.uidPromise = this.fetchUserId().catch((e: unknown) => {
        this.uidPromise = null;
        throw e;
      });
    }
    return this.uidPromise;
  }

  private async fetchUserId(): Promise<string> {
    const res = await this.request("GET", `${this.base}/ocs/v2.php/cloud/user?format=json`, {
      headers: { "OCS-APIRequest": "true", Accept: "application/json" },
      what: "user lookup",
      ok: [200],
    });
    const text = await readCapped(res);
    let id: unknown;
    try {
      id = (JSON.parse(text) as { ocs?: { data?: { id?: unknown } } })?.ocs?.data?.id;
    } catch {
      id = undefined;
    }
    if (typeof id !== "string" || id.length === 0 || id.includes("/")) {
      throw new BunkrError("BK_UPLOAD", "Nextcloud user lookup returned no user id");
    }
    return id;
  }

  /** Create `folder` (relative to the user's files root) and all parents; existing segments are fine. */
  async ensureFolder(folder: string): Promise<void> {
    const segs = pathSegments(folder);
    if (segs.length === 0) return;
    const uid = await this.userId();
    for (let i = 1; i <= segs.length; i++) {
      const sub = segs.slice(0, i).join("/");
      const res = await this.request("MKCOL", this.filesUrl(uid, sub), { what: "create folder", ok: [201, 405] });
      await drain(res);
      if (res.status === 405) {
        // 405 = something already exists there; make sure it is a folder, not a file.
        const info = await this.propfind(uid, sub);
        if (!info || !info.collection) {
          throw new BunkrError("BK_UPLOAD", "Nextcloud folder path is taken by a file", { final: true });
        }
      }
    }
  }

  private async propfind(
    uid: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<{ size: number | null; collection: boolean } | null> {
    const body = Buffer.from(PROPFIND_BODY, "utf8");
    const res = await this.request("PROPFIND", this.filesUrl(uid, path), {
      headers: { Depth: "0", "Content-Type": "application/xml; charset=utf-8" },
      body: () => ({ body: body, length: body.length }),
      what: "file lookup",
      ok: [207, 404],
      signal,
    });
    if (res.status === 404) {
      await drain(res);
      return null;
    }
    const xml = await readCapped(res);
    const collection = parseIsCollection(xml);
    return { size: collection ? null : parseContentLength(xml), collection };
  }

  /** Does `path` (relative to the user's files root) exist (file or folder)? */
  async exists(path: string): Promise<boolean> {
    const uid = await this.userId();
    return (await this.propfind(uid, path)) !== null;
  }

  /** Size in bytes of the file at `path`, or null when missing or a folder. */
  async size(path: string): Promise<number | null> {
    const uid = await this.userId();
    return (await this.propfind(uid, path))?.size ?? null;
  }

  /**
   * First free name among `name`, `name (2)`, `name (3)`, … in `folder`. Returns the path relative to the
   * user's files root (`<folder>/<free name>`), ready for `upload()`.
   */
  async freeName(folder: string, name: string, max = 100): Promise<string> {
    pathSegments(name);
    if (name.includes("/") || name.length === 0) throw new BunkrError("BK_UPLOAD", "invalid file name", { final: true });
    const prefix = pathSegments(folder).join("/");
    for (let n = 1; n <= max; n++) {
      const candidate = (prefix ? prefix + "/" : "") + withSuffix(name, n);
      if (!(await this.exists(candidate))) return candidate;
    }
    throw new BunkrError("BK_UPLOAD", "no free file name in the Nextcloud folder", { final: true });
  }

  /**
   * Upload `localFile` to `remotePath` (relative to the user's files root; the parent folder must exist).
   * Files that fit in one chunk go up as one plain PUT; bigger ones use chunked upload v2. The final size is
   * verified with PROPFIND. On failure the temporary upload folder is deleted.
   */
  async upload(localFile: string, remotePath: string, opts: { signal?: AbortSignal } = {}): Promise<void> {
    const signal = opts.signal;
    if (signal?.aborted) throw signal.reason ?? new Error("aborted");
    const segs = pathSegments(remotePath);
    if (segs.length === 0) throw new BunkrError("BK_UPLOAD", "invalid remote path", { final: true });
    const total = (await stat(localFile)).size;
    const uid = await this.userId();
    const dest = this.filesUrl(uid, remotePath);

    if (total <= this.chunkBytes) {
      try {
        const res = await this.request("PUT", dest, {
          headers: { "Content-Type": "application/octet-stream", "OC-Total-Length": String(total) },
          body: () => this.fileBody(localFile, 0, total),
          what: "upload",
          ok: [200, 201, 204],
          signal,
        });
        await drain(res);
      } catch (e) {
        // Aborted (shutdown / job timeout) after the body was sent: Nextcloud may have stored it anyway. Nextcloud
        // writes a PUT to a part file and renames it, so the right size means the whole file is there.
        if (!isAbort(e, signal) || !(await this.hasSize(uid, remotePath, total, 5_000))) throw e;
        this.log("nextcloud: upload was interrupted but the file is complete");
      }
    } else {
      await this.chunked(uid, localFile, total, remotePath, signal);
    }

    // Not the job signal: once the data is in, a shutdown or job timeout must not turn a finished upload into a
    // failure (the caller records it as done). A short timeout of its own instead.
    const got = await this.propfind(uid, remotePath, AbortSignal.timeout(VERIFY_TIMEOUT_MS));
    if (!got || got.size !== total) {
      this.log("nextcloud: size mismatch after upload, removing the remote file");
      await this.bestEffortDelete(dest);
      throw new BunkrError("BK_UPLOAD", "uploaded file size does not match");
    }
  }

  /** True when `path` is a file of exactly `size` bytes. Own timeout, never the job signal; errors → false. */
  private async hasSize(uid: string, path: string, size: number, timeoutMs: number): Promise<boolean> {
    const info = await this.propfind(uid, path, AbortSignal.timeout(timeoutMs)).catch(() => null);
    return info !== null && info.size === size;
  }

  /** Polls hasSize() until it is true or `budgetMs` is used up (real timers: this runs during shutdown). */
  private async waitForSize(uid: string, path: string, size: number, budgetMs: number): Promise<boolean> {
    const end = Date.now() + budgetMs;
    for (;;) {
      const left = end - Date.now();
      if (left <= 0) return false;
      if (await this.hasSize(uid, path, size, Math.max(250, left))) return true;
      if (end - Date.now() <= 0) return false;
      await new Promise((r) => setTimeout(r, Math.min(500, Math.max(0, end - Date.now()))));
    }
  }

  private fileBody(file: string, start: number, length: number): { body: ReqBody; length: number } {
    if (length === 0) return { body: new Uint8Array(0), length: 0 };
    const stream = createReadStream(file, { start, end: start + length - 1 });
    return { body: Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>, length };
  }

  private async chunked(
    uid: string,
    file: string,
    total: number,
    remotePath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const dest = this.filesUrl(uid, remotePath);
    const count = Math.ceil(total / this.chunkBytes);
    if (count > MAX_CHUNKS) {
      throw new BunkrError("BK_UPLOAD", "file needs too many chunks; raise CHUNK_MB", { final: true });
    }
    const uploadId = `bunkr-${Date.now()}-${randomBytes(8).toString("hex")}`;
    const dir = this.uploadsUrl(uid, uploadId);
    const common = { Destination: dest, "OC-Total-Length": String(total) };
    const width = String(count).length < 5 ? 5 : String(count).length;

    // 405 = the dir already exists. uploadId is random per upload, so that can only be our own MKCOL that succeeded
    // while its answer was lost (proxy 502/504, then the retry).
    const mk = await this.request("MKCOL", dir, { headers: { Destination: dest }, what: "start upload", ok: [201, 405], signal });
    await drain(mk);
    try {
      for (let i = 0; i < count; i++) {
        const start = i * this.chunkBytes;
        const len = Math.min(this.chunkBytes, total - start);
        const name = String(i + 1).padStart(width, "0");
        const res = await this.request("PUT", this.uploadsUrl(uid, uploadId, name), {
          headers: { ...common, "Content-Type": "application/octet-stream" },
          body: () => this.fileBody(file, start, len),
          what: `chunk ${i + 1}/${count}`,
          ok: [200, 201, 204],
          signal,
        });
        await drain(res);
      }
      try {
        const res = await this.request("MOVE", this.uploadsUrl(uid, uploadId, ".file"), {
          headers: common,
          what: "assemble upload",
          ok: [200, 201, 204],
          signal,
        });
        await drain(res);
      } catch (e) {
        // A proxy can time out on a big assembly, or our own request is aborted (shutdown / job timeout) while
        // Nextcloud keeps assembling: accept the result if the destination now has the right size. This lookup
        // never uses the job signal, so an abort can't hide a finished upload.
        // After an abort Nextcloud may still be assembling (seconds for GBs): poll briefly, within the shutdown
        // grace, before the cleanup below deletes the upload folder (which ends an unfinished assembly, so the
        // outcome stays consistent: either the whole file is there and counts as uploaded, or nothing is).
        const aborted = isAbort(e, signal);
        if (
          ((e instanceof BunkrError && e.code === "BK_UPLOAD") || aborted) &&
          (aborted ? await this.waitForSize(uid, remotePath, total, ABORT_POLL_MS) : await this.hasSize(uid, remotePath, total, VERIFY_TIMEOUT_MS))
        ) {
          this.log("nextcloud: assemble reported an error but the file is complete");
          return;
        }
        throw e;
      }
    } catch (e) {
      await this.bestEffortDelete(dir);
      throw e;
    }
  }

  /** Single DELETE attempt, no signal (also runs after an abort); errors are logged, never thrown. */
  private async bestEffortDelete(url: string): Promise<void> {
    try {
      const res = await this.fetchImpl(url, {
        method: "DELETE",
        headers: { Authorization: this.auth },
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
      await drain(res);
      if (res.status >= 300 && res.status !== 404) this.log(`nextcloud: cleanup DELETE HTTP ${res.status}`);
    } catch {
      this.log("nextcloud: cleanup DELETE failed (network error)");
    }
  }
}
