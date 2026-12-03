// Discord → downloader worker: routing guard, inbox writer, result watcher (plain code, no LLM, no network).
//
// The owner pastes Bunkr single-file links as a TOP-LEVEL message in the configured channel. The bot writes one inbox
// file per link; the separate downloader container (running as the Nextcloud uid, usually 33) downloads into the
// configured Nextcloud folder and writes one result file per job. This bot never fetches anything from Bunkr and never
// writes to Nextcloud.
//
// Shared contract with the worker (do not change one side only):
//   job id          <messageId>-<n>, n = 1..5                                  BUNKR_JOB_ID_RE
//   inbox/<id>.json {"v":1,id,url,slug,channelId,messageId,createdAt}          written here: .<id>.json.tmp → rename,
//                                                                               mode 0644 (worker reads as "other")
//   results/<id>.json {"v":1,id,status:"ok"|"duplicate"|"error",file?,bytes?,seconds?,code?,message?}
//                                                                               written by the worker exactly once; read-only here
//   Each side writes only its own directory. Replied ids live in BOT_STATE_DIR/replied.json (atomic writes).
//
// Safety: worker-provided strings (file name, message) are treated as untrusted: single line, length-capped,
// URL-scrubbed, markdown-escaped, and every reply has mentions disabled.

import { promises as fs } from "node:fs";
import path from "node:path";
import { BUNKR_JOB_ID_RE, BUNKR_SLUG_RE, messageIdOfJob } from "./links.js";

export const BUNKR_POLL_MS = 5_000;
export const BUNKR_REPLIED_RETENTION_MS = 30 * 24 * 3600 * 1000;
/** Results are tiny; anything bigger is not from the worker. */
const RESULT_MAX_BYTES = 8 * 1024;
/** A result whose delivery keeps failing (Discord down / no permission) is given up after this many polls. */
const MAX_DELIVERY_ATTEMPTS = 60;
const INBOX_SWEEP_MS = 3600 * 1000;
const SNOWFLAKE_RE = /^\d{15,22}$/;
const DISCORD_EPOCH = 1420070400000n;

const errText = (e: unknown) => String((e as Error)?.message ?? e);

// ------------------------------------------------------------------ routing guard

export interface BunkrMessageInfo {
  authorId: string;
  channelId: string;
  isThread: boolean;
  bot: boolean;
  system: boolean;
  webhookId: string | null;
}

/** True when a message is a request: the owner, top level in the channel, a human, not a system/webhook message. */
export function isBunkrMessage(m: BunkrMessageInfo, cfg: { ownerId: string; channelId: string }): boolean {
  return (
    !!cfg.ownerId &&
    !!cfg.channelId &&
    m.channelId === cfg.channelId &&
    m.authorId === cfg.ownerId &&
    !m.isThread &&
    !m.bot &&
    !m.system &&
    !m.webhookId
  );
}

// ------------------------------------------------------------------ inbox

export interface InboxJob {
  v: 1;
  id: string;
  url: string;
  slug: string;
  channelId: string;
  messageId: string;
  createdAt: string;
}

export function makeInboxJob(o: { messageId: string; channelId: string; n: number; url: string; slug: string; createdAt: Date }): InboxJob {
  const id = `${o.messageId}-${o.n}`;
  if (!BUNKR_JOB_ID_RE.test(id)) throw new Error("invalid job id");
  if (!SNOWFLAKE_RE.test(o.channelId)) throw new Error("invalid channel id");
  if (!BUNKR_SLUG_RE.test(o.slug)) throw new Error("invalid slug");
  if (!/^https:\/\/[a-z0-9.-]+\/f\/[A-Za-z0-9]{6,32}$/.test(o.url)) throw new Error("invalid url");
  const t = o.createdAt.getTime();
  if (!Number.isFinite(t)) throw new Error("invalid date");
  return { v: 1, id, url: o.url, slug: o.slug, channelId: o.channelId, messageId: o.messageId, createdAt: new Date(t).toISOString() };
}

/**
 * Atomically writes inbox/<id>.json (tmp + rename in the same dir, mode 0644). Never overwrites: an existing file
 * means the job is already queued → "exists".
 */
export async function writeInboxJob(inboxDir: string, job: InboxJob): Promise<"written" | "exists"> {
  if (!BUNKR_JOB_ID_RE.test(job.id)) throw new Error("invalid job id");
  const final = path.join(inboxDir, `${job.id}.json`);
  const tmp = path.join(inboxDir, `.${job.id}.json.tmp`);
  try {
    await fs.access(final);
    return "exists";
  } catch {
    /* not there yet */
  }
  await fs.rm(tmp, { force: true });
  try {
    await fs.writeFile(tmp, JSON.stringify(job) + "\n", { flag: "wx", mode: 0o644 });
    await fs.chmod(tmp, 0o644); // umask-proof: the worker (a different uid) reads it as "other"
    await fs.rename(tmp, final);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  return "written";
}

/** Throws unless `dir` exists and is writable by us (probe file, removed again). Never creates the dir. */
export async function assertInboxWritable(dir: string): Promise<void> {
  const probe = path.join(dir, `.write-probe.${process.pid}`);
  await fs.writeFile(probe, "", { mode: 0o600 });
  await fs.rm(probe, { force: true });
}

// ------------------------------------------------------------------ results

export type ResultStatus = "ok" | "duplicate" | "error";

export interface BunkrResult {
  v: 1;
  id: string;
  status: ResultStatus;
  file?: string;
  bytes?: number;
  seconds?: number;
  code?: string;
  message?: string;
}

const isNonNegNum = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x >= 0;

/** Validates a worker result. `expectedId` = the id from the file name (must match). */
export function parseResult(raw: string, expectedId: string): BunkrResult {
  const o = JSON.parse(raw) as Record<string, unknown>;
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error("not an object");
  if (o.v !== 1) throw new Error("unsupported version");
  if (o.id !== expectedId || !BUNKR_JOB_ID_RE.test(expectedId)) throw new Error("id mismatch");
  if (o.status !== "ok" && o.status !== "duplicate" && o.status !== "error") throw new Error("bad status");
  const r: BunkrResult = { v: 1, id: expectedId, status: o.status };
  if (typeof o.file === "string" && o.file.length) r.file = o.file;
  if (isNonNegNum(o.bytes)) r.bytes = o.bytes as number;
  if (isNonNegNum(o.seconds)) r.seconds = o.seconds as number;
  if (typeof o.code === "string") r.code = o.code;
  if (typeof o.message === "string") r.message = o.message;
  if (r.status !== "error" && !r.file) throw new Error("ok/duplicate without file");
  return r;
}

// ------------------------------------------------------------------ reply formatting

/** Default user-facing text per reason code (used when the worker gives no usable message). */
export const REASON_TEXT: Record<string, string> = {
  BK_BADURL: "not a Bunkr single-file link",
  BK_ALBUM: "albums aren't supported, paste the single-file links",
  BK_PARSE: "couldn't read the Bunkr page (file gone, or Bunkr changed its layout)",
  BK_SIGN: "Bunkr's signing service didn't give a download link. Try again later.",
  BK_HTTP: "Bunkr's CDN kept refusing the download. Try again later.",
  BK_TYPE: "that file isn't an allowed video (mp4/m4v/mov/mkv/webm); nothing was kept",
  BK_TOOBIG: "the file is bigger than the size limit",
  BK_DISK: "not enough free disk space for this file",
  BK_TIMEOUT: "the download stalled or took too long",
  BK_RESTART: "the download was interrupted by a restart and can't be resumed; post the link again",
  BK_INTERNAL: "internal error in the downloader",
};

const CODE_RE = /^BK_[A-Z]{2,12}$/;

/** Untrusted single-line text: no URLs, no control chars, no mentions, capped. */
export function cleanText(s: string, max: number): string {
  let t = s
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, " ")
    .replace(/@(everyone|here)/gi, "@\u200b$1")
    .replace(/<([@#&!:a]|t:)/g, "<\u200b$1")
    .replace(/\s+/g, " ")
    .trim();
  if (t.length > max) t = t.slice(0, max - 1) + "…";
  return t;
}

/** Escape Discord markdown in a file name shown in **bold**. */
export function escapeMd(s: string): string {
  return s.replace(/([\\*_~`|[\]()])/g, "\\$1");
}

export function formatBytes(n: number): string {
  const KiB = 1024;
  const MiB = KiB * 1024;
  const GiB = MiB * 1024;
  if (n >= GiB) return `${(n / GiB).toFixed(2)} GiB`;
  if (n >= MiB) return `${(n / MiB).toFixed(1)} MiB`;
  if (n >= KiB) return `${(n / KiB).toFixed(0)} KiB`;
  return `${n} B`;
}

export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h) return `${h}h${String(m).padStart(2, "0")}m`;
  if (m) return `${m}m${String(sec).padStart(2, "0")}s`;
  return `${sec}s`;
}

export const DEFAULT_DEST_LABEL = "Videos";

/**
 * The ✅/❌ reply for one result. `label` (e.g. "link 2") is appended when a message had several links.
 * `dest` is the display name of the destination folder (display only; the worker decides where files go).
 */
export function formatResult(r: BunkrResult, label?: string, dest: string = DEFAULT_DEST_LABEL): string {
  const suffix = label ? ` (${label})` : "";
  if (r.status === "ok") {
    const file = escapeMd(cleanText(r.file ?? "?", 200));
    const size = r.bytes !== undefined ? formatBytes(r.bytes) : "?";
    const dur = r.seconds !== undefined ? ` in ${formatDuration(r.seconds)}` : "";
    return `✅ **${file}**: ${size}${dur} → ${dest}/${suffix}`;
  }
  if (r.status === "duplicate") return `✅ already in ${dest}/ as **${escapeMd(cleanText(r.file ?? "?", 200))}**${suffix}`;
  const code = r.code && CODE_RE.test(r.code) ? r.code : "BK_INTERNAL";
  const msg = r.message ? cleanText(r.message, 300) : "";
  return `❌ ${code}: ${msg || REASON_TEXT[code] || REASON_TEXT.BK_INTERNAL}${suffix}`;
}

// ------------------------------------------------------------------ result watcher

/**
 * "sent" = replied (or posted in the channel when the origin message is gone) → recorded.
 * "gone" = can never be delivered (channel gone / origin not the owner's) → recorded, not retried.
 * "retry" = transient failure → tried again next poll (bounded).
 */
export type DeliverOutcome = "sent" | "gone" | "retry";

export interface ResultWatcherOptions {
  resultsDir: string;
  /** Where replied.json lives (BOT_STATE_DIR). */
  stateDir: string;
  /** The bot's own inbox/. When set, inbox files whose result exists and whose origin is past the retention are deleted. */
  inboxDir?: string;
  deliver: (r: BunkrResult) => Promise<DeliverOutcome>;
  pollMs?: number;
  now?: () => number;
  log?: (s: string) => void;
}

interface RepliedState {
  v: 1;
  replied: Record<string, { at: string; outcome: "sent" | "gone" | "failed" }>;
}

/** Discord snowflake → creation time (ms). */
export function snowflakeTime(id: string): number {
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}

async function atomicWrite(file: string, data: string): Promise<void> {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  await fs.writeFile(tmp, data, { mode: 0o600 });
  await fs.rename(tmp, file);
}

/**
 * Polls results/ and replies once per result id. Replied ids are persisted, so a restart replies to every result that
 * arrived while the bot was down (and to none twice). Entries and results whose origin message is older than 30 days
 * are pruned/ignored together (keyed on the message snowflake, not the reply time), so pruning can't cause a
 * second reply to a result file that is still on disk.
 */
export class ResultWatcher {
  private replied = new Map<string, RepliedState["replied"][string]>();
  private attempts = new Map<string, number>();
  private invalidLogged = new Set<string>();
  private timer?: NodeJS.Timeout;
  private scanning?: Promise<void>;
  private writing: Promise<void> = Promise.resolve();
  private stopped = false;
  private lastInboxSweep = -Infinity;
  private now: () => number;
  private log: (s: string) => void;

  constructor(private o: ResultWatcherOptions) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? ((s) => console.log(s));
  }

  get file(): string {
    return path.join(this.o.stateDir, "replied.json");
  }

  has(id: string): boolean {
    return this.replied.has(id);
  }

  private expired(id: string): boolean {
    const mid = messageIdOfJob(id);
    if (!mid) return true;
    return this.now() - snowflakeTime(mid) > BUNKR_REPLIED_RETENTION_MS;
  }

  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await fs.readFile(this.file, "utf8");
    } catch {
      return;
    }
    try {
      const s = JSON.parse(raw) as RepliedState;
      if (s?.v !== 1 || typeof s.replied !== "object" || !s.replied) throw new Error("bad shape");
      for (const [id, e] of Object.entries(s.replied)) {
        // "failed" (gave up, e.g. a missing permission) is retried once per restart: never delivered, so no double reply.
        if (BUNKR_JOB_ID_RE.test(id) && e && typeof e.at === "string" && e.outcome !== "failed") this.replied.set(id, e);
      }
    } catch (e) {
      const aside = `${this.file}.corrupt-${this.now()}`;
      await fs.rename(this.file, aside).catch(() => {});
      console.error(`[bunkr] ${this.file} unreadable (${errText(e).slice(0, 200)}); moved aside, unreplied results will be answered`);
    }
  }

  private persist(): Promise<void> {
    const snapshot = JSON.stringify({ v: 1, replied: Object.fromEntries(this.replied) } satisfies RepliedState, null, 2);
    this.writing = this.writing.then(() => atomicWrite(this.file, snapshot)).catch((e) => console.error("[bunkr] replied-state write failed:", errText(e)));
    return this.writing;
  }

  /** Drops entries whose origin message is older than the retention. Returns how many were removed. */
  prune(): number {
    let n = 0;
    for (const id of [...this.replied.keys()]) {
      if (this.expired(id)) {
        this.replied.delete(id);
        n++;
      }
    }
    return n;
  }

  /**
   * Deletes inbox/<id>.json (the bot's own files) once results/<id>.json exists and the origin message is past the
   * retention: the worker skips ids with a result, and such results are never replied to any more. Returns the count.
   */
  async sweepInbox(): Promise<number> {
    const dir = this.o.inboxDir;
    if (!dir) return 0;
    this.lastInboxSweep = this.now();
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      return 0;
    }
    let n = 0;
    for (const name of names) {
      if (!name.endsWith(".json") || name.startsWith(".")) continue;
      const id = name.slice(0, -5);
      if (!BUNKR_JOB_ID_RE.test(id) || !this.expired(id)) continue;
      const hasResult = await fs.lstat(path.join(this.o.resultsDir, name)).then((st) => st.isFile(), () => false);
      if (!hasResult) continue;
      try {
        await fs.unlink(path.join(dir, name));
        n++;
      } catch (e) {
        console.error(`[bunkr] ${id}: inbox cleanup failed: ${errText(e).slice(0, 200)}`);
      }
    }
    if (n) this.log(`[bunkr] removed ${n} expired inbox file(s)`);
    return n;
  }

  async start(): Promise<void> {
    await this.load();
    if (this.prune()) await this.persist();
    await this.sweepInbox();
    await this.scan(); // restart replay: answer everything that is still unreplied
    this.timer = setInterval(() => void this.scan().catch((e) => console.error("[bunkr] scan:", errText(e))), this.o.pollMs ?? BUNKR_POLL_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.scanning?.catch(() => {});
    await this.writing;
  }

  /** One pass over results/ (never concurrent with itself). */
  scan(): Promise<void> {
    if (this.scanning) return this.scanning;
    this.scanning = this.doScan().finally(() => {
      this.scanning = undefined;
    });
    return this.scanning;
  }

  private async doScan(): Promise<void> {
    if (this.stopped) return;
    let names: string[];
    try {
      names = await fs.readdir(this.o.resultsDir);
    } catch (e) {
      if (!this.invalidLogged.has("<dir>")) {
        this.invalidLogged.add("<dir>");
        console.error(`[bunkr] results dir ${this.o.resultsDir} unreadable: ${errText(e)}`);
      }
      return;
    }
    this.invalidLogged.delete("<dir>");
    const ids = names
      .filter((n) => n.endsWith(".json") && !n.startsWith("."))
      .map((n) => n.slice(0, -5))
      .filter((id) => BUNKR_JOB_ID_RE.test(id) && !this.replied.has(id) && !this.expired(id))
      .sort((a, b) => (snowflakeTime(messageIdOfJob(a)!) - snowflakeTime(messageIdOfJob(b)!)) || a.localeCompare(b));
    let pruned = false;
    if (this.prune()) pruned = true;
    for (const id of ids) {
      if (this.stopped) break;
      const r = await this.readResult(id);
      if (!r) continue;
      let outcome: DeliverOutcome;
      try {
        outcome = await this.o.deliver(r);
      } catch (e) {
        console.error(`[bunkr] ${id}: reply failed: ${errText(e).slice(0, 200)}`);
        outcome = "retry";
      }
      if (outcome === "retry") {
        const a = (this.attempts.get(id) ?? 0) + 1;
        this.attempts.set(id, a);
        if (a < MAX_DELIVERY_ATTEMPTS) continue;
        this.log(`[bunkr] ${id}: giving up on the reply after ${a} attempts`);
        await this.record(id, "failed");
        continue;
      }
      this.log(`[bunkr] ${id}: ${r.status}${r.code ? ` ${r.code}` : ""} → ${outcome === "sent" ? "replied" : "origin gone, not replied"}`);
      await this.record(id, outcome);
      pruned = false;
    }
    if (pruned) await this.persist();
    if (!this.stopped && this.now() - this.lastInboxSweep >= INBOX_SWEEP_MS) await this.sweepInbox();
  }

  private async record(id: string, outcome: "sent" | "gone" | "failed"): Promise<void> {
    this.attempts.delete(id);
    this.replied.set(id, { at: new Date(this.now()).toISOString(), outcome });
    await this.persist();
  }

  private async readResult(id: string): Promise<BunkrResult | undefined> {
    const file = path.join(this.o.resultsDir, `${id}.json`);
    try {
      const st = await fs.lstat(file);
      if (!st.isFile()) throw new Error("not a regular file");
      if (st.size > RESULT_MAX_BYTES) throw new Error(`too big (${st.size} bytes)`);
      const r = parseResult(await fs.readFile(file, "utf8"), id);
      this.invalidLogged.delete(id);
      return r;
    } catch (e) {
      if (!this.invalidLogged.has(id)) {
        this.invalidLogged.add(id);
        console.error(`[bunkr] ${id}: invalid result file (${errText(e).slice(0, 200)}); skipped`);
      }
      return undefined;
    }
  }
}
