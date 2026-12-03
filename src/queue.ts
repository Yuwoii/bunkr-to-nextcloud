// Everything that lives in DATA_DIR: the persistent FIFO job queue (queue.json), the state (state.json: downloaded
// slugs + replied jobs), the staging dir, the heartbeat file and the exclusive lock.
//
// All JSON writes are `.<name>.tmp` + rename (atomic on the same filesystem), serialised per file, so a crash never
// leaves a half-written file. Exactly one runner processes jobs, one at a time; the current job can be aborted
// (shutdown), and an aborted job stays queued so it runs again after a restart.

import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { BUNKR_JOB_ID_RE, BUNKR_SLUG_RE } from "./links.js";
import { errText, log as defaultLog, type Logger } from "./log.js";

export const STATE_REPLIED_RETENTION_MS = 90 * 24 * 3600 * 1000;
/** A lock whose file was not refreshed for this long belongs to a dead instance (the heartbeat refreshes it every 30 s). */
export const LOCK_STALE_MS = 90_000;
export const HEARTBEAT_MS = 30_000;

// ------------------------------------------------------------------ atomic JSON

/** Writes `file` atomically: `.<name>.tmp` in the same dir, then rename. */
export async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  await fs.rename(tmp, file);
}

/** Reads a JSON file. Missing → undefined. Unparsable → moved aside to `<file>.corrupt-<ts>` and undefined. */
async function readJson(file: string, log: Logger): Promise<unknown> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    return JSON.parse(raw);
  } catch {
    const aside = `${file}.corrupt-${Date.now()}`;
    await fs.rename(file, aside).catch(() => {});
    log.error(`${path.basename(file)} is not valid JSON; moved aside to ${path.basename(aside)} and starting empty`);
    return undefined;
  }
}

/** Serialises writes of one file; the last snapshot always wins. */
class Writer {
  private chain: Promise<void> = Promise.resolve();
  constructor(
    private file: string,
    private log: Logger,
  ) {}
  write(snapshot: () => unknown): Promise<void> {
    const p = this.chain.then(() => writeJsonAtomic(this.file, snapshot()));
    this.chain = p.catch((e) => this.log.error(`${path.basename(this.file)} write failed: ${errText(e)}`));
    return p;
  }
  flush(): Promise<void> {
    return this.chain;
  }
}

// ------------------------------------------------------------------ state.json

export interface StateFile {
  v: 2;
  /** slug → remote path relative to the user's files root. */
  slugs: Record<string, string>;
  /** job id → ISO time of the reply. */
  replied: Record<string, string>;
}

export class StateStore {
  private slugs = new Map<string, string>();
  private replied = new Map<string, string>();
  private writer: Writer;
  readonly file: string;

  constructor(
    dataDir: string,
    private o: { now?: () => number; log?: Logger } = {},
  ) {
    this.file = path.join(dataDir, "state.json");
    this.writer = new Writer(this.file, o.log ?? defaultLog);
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  async load(): Promise<void> {
    const raw = (await readJson(this.file, this.o.log ?? defaultLog)) as Partial<StateFile> | undefined;
    this.slugs.clear();
    this.replied.clear();
    if (!raw || typeof raw !== "object") return;
    if (raw.slugs && typeof raw.slugs === "object") {
      for (const [k, v] of Object.entries(raw.slugs)) if (BUNKR_SLUG_RE.test(k) && typeof v === "string" && v) this.slugs.set(k, v);
    }
    if (raw.replied && typeof raw.replied === "object") {
      for (const [k, v] of Object.entries(raw.replied)) if (typeof v === "string" && Number.isFinite(Date.parse(v))) this.replied.set(k, v);
    }
    if (this.prune()) await this.flushNow();
  }

  getSlug(slug: string): string | undefined {
    return this.slugs.get(slug);
  }

  async setSlug(slug: string, remotePath: string): Promise<void> {
    this.slugs.set(slug, remotePath);
    await this.flushNow();
  }

  /** Adds slugs that aren't known yet (one write). Returns how many were added. */
  async mergeSlugs(entries: Iterable<[string, string]>): Promise<number> {
    let n = 0;
    for (const [slug, remotePath] of entries) {
      if (!BUNKR_SLUG_RE.test(slug) || !remotePath || this.slugs.has(slug)) continue;
      this.slugs.set(slug, remotePath);
      n++;
    }
    if (n) await this.flushNow();
    return n;
  }

  async deleteSlug(slug: string): Promise<void> {
    if (this.slugs.delete(slug)) await this.flushNow();
  }

  isReplied(jobId: string): boolean {
    return this.replied.has(jobId);
  }

  async markReplied(jobId: string): Promise<void> {
    this.replied.set(jobId, new Date(this.now()).toISOString());
    this.prune();
    await this.flushNow();
  }

  /** Drops replied entries older than 90 days. Returns how many were removed. */
  prune(): number {
    let n = 0;
    const cutoff = this.now() - STATE_REPLIED_RETENTION_MS;
    for (const [k, v] of this.replied) {
      if (Date.parse(v) < cutoff) {
        this.replied.delete(k);
        n++;
      }
    }
    return n;
  }

  snapshot(): StateFile {
    return { v: 2, slugs: Object.fromEntries(this.slugs), replied: Object.fromEntries(this.replied) };
  }

  private flushNow(): Promise<void> {
    return this.writer.write(() => this.snapshot());
  }

  /** Waits for pending writes (errors are logged, not thrown). */
  flush(): Promise<void> {
    return this.writer.flush();
  }
}

// ------------------------------------------------------------------ one-time v1 state import

export const V1_IMPORT_FILE = "import-v1-state.json";

/** A v1 file name as stored in v1's state.json: a bare name, no path separators or control characters. */
function isBareName(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v.length > 0 &&
    Buffer.byteLength(v) <= 255 &&
    v !== "." &&
    v !== ".." &&
    !/[\/\\\u0000-\u001f\u007f]/.test(v)
  );
}

/**
 * One-time import of v1's dedupe map. If DATA_DIR/import-v1-state.json exists (a copy of v1's state/state.json,
 * `{"slugs": {"<slug>": "<file name>"}}`), every slug not known yet is recorded as `<folder>/<file name>`, then the
 * file is renamed to `import-v1-state.json.imported` so it runs only once. Dedupe still checks that the file exists
 * in Nextcloud, so a wrong folder only means a slug gets downloaded again. Returns how many slugs were added, or
 * null when there was nothing to import. An unreadable or invalid file is left in place (logged, never fatal) so it
 * can be fixed.
 */
export async function importV1State(dataDir: string, folder: string, state: StateStore, log: Logger = defaultLog): Promise<number | null> {
  const file = path.join(dataDir, V1_IMPORT_FILE);
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    log.error(`${V1_IMPORT_FILE} could not be read (${errText(e)}); not imported (it must be readable by uid 1000)`);
    return null;
  }
  let slugs: unknown;
  try {
    slugs = (JSON.parse(raw) as { slugs?: unknown })?.slugs;
  } catch {
    log.error(`${V1_IMPORT_FILE} is not valid JSON; not imported (fix or delete it)`);
    return null;
  }
  if (!slugs || typeof slugs !== "object" || Array.isArray(slugs)) {
    log.error(`${V1_IMPORT_FILE} has no "slugs" object; not imported (fix or delete it)`);
    return null;
  }
  const entries: [string, string][] = [];
  let skipped = 0;
  for (const [slug, name] of Object.entries(slugs as Record<string, unknown>)) {
    if (BUNKR_SLUG_RE.test(slug) && isBareName(name)) entries.push([slug, `${folder}/${name}`]);
    else skipped++;
  }
  const added = await state.mergeSlugs(entries);
  await state.flush();
  await fs.rename(file, `${file}.imported`);
  log.info(`imported ${added} slug(s) from ${V1_IMPORT_FILE} into ${folder}/ (${entries.length - added} already known, ${skipped} invalid); renamed it to ${V1_IMPORT_FILE}.imported`);
  return added;
}

// ------------------------------------------------------------------ queue.json + runner

export interface QueueJob {
  id: string;
  url: string;
  slug: string;
  channelId: string;
  messageId: string;
  createdAt: string;
  /** How many times the job was started (incl. runs interrupted by a restart). */
  attempts: number;
}

interface QueueFile {
  v: 2;
  jobs: QueueJob[];
}

/** Thrown (or rethrown) by a processor when the job was aborted for shutdown: the job stays queued. */
export class JobAbortedError extends Error {
  constructor() {
    super("job aborted");
    this.name = "JobAbortedError";
  }
}

export type Processor = (job: QueueJob, signal: AbortSignal) => Promise<void>;

function validJob(j: unknown): j is QueueJob {
  const o = j as QueueJob;
  return (
    !!o &&
    typeof o === "object" &&
    typeof o.id === "string" &&
    o.id.length > 0 &&
    o.id.length <= 64 &&
    typeof o.url === "string" &&
    typeof o.slug === "string" &&
    BUNKR_SLUG_RE.test(o.slug) &&
    typeof o.channelId === "string" &&
    typeof o.messageId === "string" &&
    typeof o.createdAt === "string" &&
    Number.isInteger(o.attempts) &&
    o.attempts >= 0
  );
}

export class JobQueue {
  private jobs: QueueJob[] = [];
  private writer: Writer;
  private log: Logger;
  private processor?: Processor;
  private loop?: Promise<void>;
  private wake?: () => void;
  private stopped = false;
  private current?: { job: QueueJob; ac: AbortController };
  readonly file: string;

  constructor(dataDir: string, o: { log?: Logger } = {}) {
    this.file = path.join(dataDir, "queue.json");
    this.log = o.log ?? defaultLog;
    this.writer = new Writer(this.file, this.log);
  }

  async load(): Promise<void> {
    const raw = (await readJson(this.file, this.log)) as Partial<QueueFile> | undefined;
    this.jobs = [];
    if (!raw || !Array.isArray(raw.jobs)) return;
    const seen = new Set<string>();
    for (const j of raw.jobs) {
      if (!validJob(j) || seen.has(j.id)) {
        this.log.warn("queue.json: dropped an invalid job entry");
        continue;
      }
      seen.add(j.id);
      this.jobs.push({ id: j.id, url: j.url, slug: j.slug, channelId: j.channelId, messageId: j.messageId, createdAt: j.createdAt, attempts: j.attempts });
    }
  }

  list(): QueueJob[] {
    return this.jobs.map((j) => ({ ...j }));
  }

  get size(): number {
    return this.jobs.length;
  }

  has(id: string): boolean {
    return this.jobs.some((j) => j.id === id);
  }

  /** The job currently running, if any. */
  get running(): QueueJob | undefined {
    return this.current ? { ...this.current.job } : undefined;
  }

  /** Appends a job (persisted before returning). An id that is already queued is not added again. */
  async add(job: Omit<QueueJob, "attempts"> & { attempts?: number }): Promise<"added" | "exists"> {
    if (this.stopped) throw new Error("queue is shutting down");
    if (this.has(job.id)) return "exists";
    const j: QueueJob = { ...job, attempts: job.attempts ?? 0 };
    if (!validJob(j)) throw new Error("invalid job");
    this.jobs.push(j);
    try {
      await this.persist();
    } catch (e) {
      this.jobs = this.jobs.filter((x) => x !== j);
      throw e;
    }
    this.wake?.();
    return "added";
  }

  async remove(id: string): Promise<void> {
    const before = this.jobs.length;
    this.jobs = this.jobs.filter((j) => j.id !== id);
    if (this.jobs.length !== before) await this.persist().catch(() => {});
  }

  private persist(): Promise<void> {
    return this.writer.write(() => ({ v: 2, jobs: this.jobs } satisfies QueueFile));
  }

  /** Starts the single runner loop. Jobs already in the queue (from before a restart) run first, in order. */
  start(processor: Processor): void {
    if (this.loop) throw new Error("queue already started");
    this.processor = processor;
    this.loop = this.run();
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      const job = this.jobs[0];
      if (!job) {
        await new Promise<void>((res) => {
          this.wake = res;
        });
        this.wake = undefined;
        continue;
      }
      job.attempts++;
      await this.persist().catch(() => {});
      const ac = new AbortController();
      this.current = { job, ac };
      let keep = false;
      try {
        await this.processor!(job, ac.signal);
      } catch (e) {
        if (e instanceof JobAbortedError || ac.signal.aborted) keep = true;
        else this.log.error(`job ${job.id}: processor failed: ${errText(e)}`);
      } finally {
        this.current = undefined;
      }
      if (keep) break; // shutdown: the job stays queued and runs again after the restart
      await this.remove(job.id);
    }
  }

  /**
   * Stops accepting/starting jobs, aborts the running one (it stays queued) and waits for the loop to end, at most
   * `graceMs`. Pending queue writes are flushed.
   */
  async stop(graceMs = 5_000): Promise<void> {
    this.stopped = true;
    this.current?.ac.abort();
    this.wake?.();
    if (this.loop) {
      let t: NodeJS.Timeout | undefined;
      await Promise.race([this.loop, new Promise<void>((res) => (t = setTimeout(res, graceMs)))]);
      clearTimeout(t);
    }
    await this.writer.flush();
  }

  /** Resolves when the queue is empty and nothing runs (tests). */
  async idle(pollMs = 5): Promise<void> {
    while (this.jobs.length || this.current) await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** True for a Discord-style job id `<messageId>-<n>`. CLI jobs use other ids. */
export const isMessageJobId = (id: string): boolean => BUNKR_JOB_ID_RE.test(id);

// ------------------------------------------------------------------ data dir: lock, staging, heartbeat

export class LockedError extends Error {
  constructor() {
    super("another instance is already using DATA_DIR (bot running? stop it before `fetch`, or wait for the other run to finish)");
    this.name = "LockedError";
  }
}

interface LockInfo {
  pid: number;
  host: string;
  startedAt: string;
  /** random per acquire, so two instances with the same host+pid never write the same body */
  nonce?: string;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A takeover mutex older than this was left by a crash in the middle of a takeover (it is held for milliseconds). */
const TAKEOVER_STALE_MS = 10_000;

/**
 * Takes the exclusive DATA_DIR/.lock. A lock that belongs to another live instance (fresh mtime, refreshed by its
 * heartbeat) → LockedError. A stale one is taken over: not refreshed for LOCK_STALE_MS; or written on this host by a
 * pid that is gone; or written on this host by our own pid (a container restart reuses the pid) AND it has already
 * missed a heartbeat. Two containers that share a hostname also share pids, so a same-host/same-pid lock with a
 * fresh mtime is treated as live.
 *
 * The takeover is atomic: only the holder of the DATA_DIR/.lock.takeover mutex (an exclusive mkdir) may remove a
 * lock, and it judges the lock again from a fresh read while holding it. A new lock is only ever created with
 * O_EXCL, so of several contenders exactly one wins.
 */
export async function acquireLock(dataDir: string, o: { now?: () => number; host?: string; pid?: number } = {}): Promise<DataLock> {
  const file = path.join(dataDir, ".lock");
  const host = o.host ?? os.hostname();
  const pid = o.pid ?? process.pid;
  const now = o.now ?? Date.now;
  const mine: LockInfo = { pid, host, startedAt: new Date(now()).toISOString(), nonce: randomBytes(8).toString("hex") };
  const body = JSON.stringify(mine) + "\n";
  const create = async (): Promise<boolean> => {
    try {
      await fs.writeFile(file, body, { flag: "wx", mode: 0o600 });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      return false;
    }
  };

  for (let i = 0; i < 200; i++) {
    if (await create()) return new DataLock(file, body);
    const judged = await judgeLock(file, { host, pid, now });
    if (judged === "gone") continue;
    if (judged === "live") throw new LockedError();
    // Stale: take it over under the mutex.
    const mutex = `${file}.takeover`;
    try {
      await fs.mkdir(mutex, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const age = await fs.stat(mutex).then((st) => now() - st.mtimeMs, () => 0);
      if (age > TAKEOVER_STALE_MS) await fs.rmdir(mutex).catch(() => {});
      else await new Promise((r) => setTimeout(r, 10)); // someone else is taking over right now
      continue;
    }
    try {
      const again = await judgeLock(file, { host, pid, now });
      if (again === "live") throw new LockedError();
      if (again === "stale") await fs.rm(file, { force: true });
      if (await create()) return new DataLock(file, body);
      throw new LockedError(); // somebody created a fresh lock in between
    } finally {
      await fs.rmdir(mutex).catch(() => {});
    }
  }
  throw new LockedError();
}

/** Reads DATA_DIR/.lock and says whether its owner is live, it is stale, or it vanished meanwhile. */
async function judgeLock(file: string, me: { host: string; pid: number; now: () => number }): Promise<"live" | "stale" | "gone"> {
  let other: Partial<LockInfo> = {};
  try {
    other = JSON.parse(await fs.readFile(file, "utf8")) as LockInfo;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "gone";
    /* unreadable → judged by mtime alone */
  }
  let mtime: number;
  try {
    mtime = (await fs.stat(file)).mtimeMs;
  } catch {
    return "gone";
  }
  const age = me.now() - mtime;
  const sameHost = other.host === me.host;
  const stale =
    // our own pid on this host: a previous run of this container, but only once it has missed a heartbeat
    (sameHost && other.pid === me.pid && age > HEARTBEAT_MS * 1.5) ||
    // another pid on this host that no longer exists
    (sameHost && typeof other.pid === "number" && other.pid !== me.pid && !pidAlive(other.pid)) ||
    age > LOCK_STALE_MS;
  return stale ? "stale" : "live";
}

export class DataLock {
  private warned = false;

  constructor(
    readonly file: string,
    private body: string,
  ) {}

  /** True while DATA_DIR/.lock still holds our body. */
  async isOurs(): Promise<boolean> {
    try {
      return (await fs.readFile(this.file, "utf8")) === this.body;
    } catch {
      return false;
    }
  }

  /**
   * Refreshes the lock's mtime (called by the heartbeat). Returns false (and touches nothing) when the file no
   * longer holds our body, i.e. another instance took it.
   */
  async touch(): Promise<boolean> {
    if (!(await this.isOurs())) return false;
    const t = new Date();
    await fs.utimes(this.file, t, t).catch(() => {});
    return true;
  }

  /** Removes the lock if it is still ours. */
  async release(): Promise<void> {
    if (await this.isOurs()) await fs.rm(this.file, { force: true }).catch(() => {});
  }

  /** @internal heartbeat bookkeeping: log a lost lock once */
  shouldWarnLost(): boolean {
    if (this.warned) return false;
    this.warned = true;
    return true;
  }
}

/** Empties DATA_DIR/staging (leftover partial downloads from a previous run) and returns its path. */
export async function wipeStaging(dataDir: string): Promise<string> {
  const dir = path.join(dataDir, "staging");
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Proves DATA_DIR is writable (clear error message instead of an EACCES on the first job). */
export async function assertWritableDir(dir: string): Promise<void> {
  const probe = path.join(dir, `.write-probe.${process.pid}`);
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(probe, "ok", { mode: 0o600 });
    await fs.rm(probe, { force: true });
  } catch (e) {
    throw new Error(`DATA_DIR ${dir} is not writable by uid ${process.getuid?.() ?? "?"} (${errText(e)})`);
  }
}

/** Touches DATA_DIR/heartbeat (and refreshes the lock) now and every `everyMs`. Returns a stop function. */
export function startHeartbeat(dataDir: string, lock?: DataLock, everyMs = HEARTBEAT_MS, log: Logger = defaultLog): () => void {
  const file = path.join(dataDir, "heartbeat");
  let failed = false;
  const beat = async () => {
    try {
      const t = new Date();
      await fs.utimes(file, t, t).catch(async (e) => {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        await fs.writeFile(file, "", { mode: 0o600 });
      });
      if (lock && !(await lock.touch()) && lock.shouldWarnLost()) {
        log.error(`DATA_DIR/.lock no longer belongs to this process: another instance is using ${dataDir}; stop one of them`);
      }
      failed = false;
    } catch (e) {
      if (!failed) log.error(`heartbeat write failed: ${errText(e)}`);
      failed = true;
    }
  };
  void beat();
  const t = setInterval(() => void beat(), everyMs);
  t.unref();
  return () => clearInterval(t);
}
