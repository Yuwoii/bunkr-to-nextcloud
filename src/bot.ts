// The Discord side: one route only. The owner's top-level message in the configured channel → one queued job per
// Bunkr single-file link (📥), and after each job a ✅/❌ reply to that message. Plain code, no LLM, no command
// interpreter: message text is only ever matched against the link parser.
//
// Every message in the configured channel stops at this route (non-owner, bots, system notices, webhooks are dropped
// silently); threads under the channel are ignored entirely; everything outside the channel is ignored.

import { Client, Events, GatewayIntentBits, type Message } from "discord.js";

import type { Config } from "./config.js";
import type { ReasonCode } from "./errors.js";
import { REASON_TEXT, type Result } from "./job.js";
import { formatLinkErrors, jobId, messageIdOfJob, parseBunkrLinks, type LinkError } from "./links.js";
import { errText, log as defaultLog, type Logger } from "./log.js";
import { JobAbortedError, type JobQueue, type QueueJob, type StateStore } from "./queue.js";

export const REQUIRED_PERMS = "View Channel, Read Message History, Send Messages, Add Reactions";
/** Waits between reply attempts (1 try + 3 retries). */
export const REPLY_BACKOFF_MS: readonly number[] = [2_000, 10_000, 30_000];
/** A job that was started this many times (each restart mid-job counts) is answered with an error instead. */
export const MAX_JOB_RUNS = 5;
export const SHUTDOWN_GRACE_MS = 6_000;

// ------------------------------------------------------------------ routing guard

export interface MessageInfo {
  authorId: string;
  channelId: string;
  isThread: boolean;
  bot: boolean;
  system: boolean;
  webhookId: string | null;
}

/** True when a message is a request: the owner, top level in the channel, a human, not a system/webhook message. */
export function isRequestMessage(m: MessageInfo, cfg: { ownerId: string; channelId: string }): boolean {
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

// ------------------------------------------------------------------ reply formatting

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

/** The ✅/❌ reply for one result. `label` (e.g. "link 2") is appended when a message had several links. */
export function formatResult(r: Result, label: string | undefined, folder: string): string {
  const suffix = label ? ` (${label})` : "";
  const dest = cleanText(folder, 100);
  if (r.status === "ok") {
    const file = escapeMd(cleanText(r.file ?? "?", 200));
    const size = r.bytes !== undefined ? formatBytes(r.bytes) : "?";
    const dur = r.seconds !== undefined ? ` in ${formatDuration(r.seconds)}` : "";
    return `✅ **${file}**: ${size}${dur} → ${dest}/${suffix}`;
  }
  if (r.status === "duplicate") return `✅ already in ${dest}/ as **${escapeMd(cleanText(r.file ?? "?", 200))}**${suffix}`;
  const code = (r.code && CODE_RE.test(r.code) ? r.code : "BK_INTERNAL") as ReasonCode;
  const msg = r.message ? cleanText(r.message, 300) : "";
  return `❌ ${code}: ${msg || REASON_TEXT[code] || REASON_TEXT.BK_INTERNAL}${suffix}`;
}

// ------------------------------------------------------------------ bot

export interface BotDeps {
  queue: JobQueue;
  state: Pick<StateStore, "isReplied" | "markReplied" | "flush">;
  /** runJob bound to its deps. Throws JobAbortedError on shutdown. */
  runJob: (job: QueueJob, signal: AbortSignal) => Promise<Result>;
  log?: Logger;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  client?: Client;
}

const discordCode = (e: unknown): unknown => (e as { code?: unknown })?.code;

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((res, rej) => {
    if (signal?.aborted) return rej(new JobAbortedError());
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      res();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      rej(new JobAbortedError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class BunkrBot {
  readonly client: Client;
  private log: Logger;
  private sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private started = false;

  constructor(
    private cfg: Pick<Config, "discordToken" | "ownerId" | "channelId" | "folder" | "hostRules">,
    private deps: BotDeps,
  ) {
    this.log = deps.log ?? defaultLog;
    this.sleep = deps.sleep ?? abortableSleep;
    this.client =
      deps.client ??
      new Client({
        intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
      });
  }

  async start(): Promise<void> {
    this.client.once(Events.ClientReady, (c) => {
      this.log.info(`logged in as ${c.user.tag}; listening in channel ${this.cfg.channelId}; ${this.deps.queue.size} job(s) queued`);
      this.startRunner();
    });
    this.client.on(Events.MessageCreate, (m) => {
      this.onMessage(m).catch((e) => this.log.error("message handler:", e));
    });
    this.client.on(Events.Error, (e) => this.log.error("discord client error:", errText(e)));
    await this.client.login(this.cfg.discordToken);
  }

  /** Starts the queue runner (once). Called when Discord is ready, so replies can be sent. */
  startRunner(): void {
    if (this.started) return;
    this.started = true;
    this.deps.queue.start((job, signal) => this.processJob(job, signal));
  }

  /** Stops the runner (aborting the current job, which stays queued), flushes state, destroys the client. */
  async stop(graceMs = SHUTDOWN_GRACE_MS): Promise<void> {
    await this.deps.queue.stop(graceMs);
    await this.deps.state.flush();
    await this.client.destroy();
  }

  async onMessage(m: Message): Promise<void> {
    const me = this.client.user;
    if (!me || m.author.id === me.id) return;
    // Threads under the channel: ignored entirely.
    if (m.channel.isThread() && m.channel.parentId === this.cfg.channelId) return;
    // Anything outside the channel: not ours.
    if (m.channelId !== this.cfg.channelId) return;
    // Every message in the channel stops here; only the owner's top-level human messages are acted on.
    const info: MessageInfo = {
      authorId: m.author.id,
      channelId: m.channelId,
      isThread: m.channel.isThread(),
      bot: m.author.bot,
      system: m.system,
      webhookId: m.webhookId,
    };
    if (!isRequestMessage(info, this.cfg)) return;
    await this.onRequest(m, me.id);
  }

  /** The owner's top-level message → one queued job per single-file link; 📥 when queued, ❌ reply for errors. */
  private async onRequest(m: Message, botId: string): Promise<void> {
    const text = m.content.replace(new RegExp(`<@!?${botId}>`, "g"), " ");
    const parsed = parseBunkrLinks(text, this.cfg.hostRules.page);
    const errors: LinkError[] = [...parsed.errors];
    let queued = 0;
    let failed = 0;
    for (const l of parsed.jobs) {
      try {
        const id = jobId(m.id, l.n);
        const r = await this.deps.queue.add({
          id,
          url: l.url,
          slug: l.slug,
          channelId: m.channelId,
          messageId: m.id,
          createdAt: new Date(m.createdAt.getTime()).toISOString(),
        });
        queued++;
        this.log.info(`job ${id} ${r === "added" ? "queued" : "already queued"} (slug ${l.slug})`);
      } catch (e) {
        failed++;
        this.log.error(`${m.id}-${l.n}: could not queue: ${errText(e)}`);
      }
    }
    if (failed) errors.push({ code: "BK_INTERNAL", message: "couldn't queue the link (data dir not writable?); post it again later", count: failed });
    if (queued) await m.react("📥").catch((e) => this.permHint(e, "react"));
    if (errors.length) {
      await m
        .reply({ content: formatLinkErrors(errors).slice(0, 1900), allowedMentions: { parse: [], repliedUser: false } })
        .catch((e) => {
          this.permHint(e, "reply");
          return m.react("⚠️").catch(() => {});
        });
    }
  }

  private permHint(e: unknown, what: string): void {
    const c = discordCode(e);
    if (c === 50001 || c === 50013) this.log.error(`Discord: missing permission to ${what} in the channel (${String(c)}); the bot needs ${REQUIRED_PERMS}`);
    else this.log.warn(`Discord: ${what} failed: ${errText(e)}`);
  }

  /** Queue processor: run, reply, mark replied. The queue removes the job afterwards. */
  async processJob(job: QueueJob, signal: AbortSignal): Promise<void> {
    if (this.deps.state.isReplied(job.id)) {
      this.log.info(`job ${job.id}: already answered before a restart; dropped`);
      return;
    }
    let result: Result;
    if (job.attempts > MAX_JOB_RUNS) {
      this.log.error(`job ${job.id}: started ${job.attempts} times (restarts mid-job); giving up`);
      result = { status: "error", code: "BK_INTERNAL", message: "the job was interrupted by restarts too often; post the link again" };
    } else {
      result = await this.deps.runJob(job, signal); // JobAbortedError → stays queued
    }
    await this.deliver(job, result, signal);
    await this.deps.state.markReplied(job.id);
  }

  /** "link n" when the origin message queued more than one link, so each reply says which one it is about. */
  private labelFor(id: string): string | undefined {
    const mid = messageIdOfJob(id);
    if (!mid) return undefined;
    const n = Number(id.slice(id.lastIndexOf("-") + 1));
    if (n > 1) return `link ${n}`;
    const sibling = `${mid}-2`;
    return this.deps.queue.has(sibling) || this.deps.state.isReplied(sibling) ? "link 1" : undefined;
  }

  /**
   * Replies to the origin message (posts in the channel when it was deleted). Discord errors: 1 try + 3 retries with
   * backoff, then gives up (logged). Returns true when the reply went out.
   */
  async deliver(job: QueueJob, result: Result, signal?: AbortSignal): Promise<boolean> {
    const content = formatResult(result, this.labelFor(job.id), this.cfg.folder);
    for (let attempt = 0; ; attempt++) {
      try {
        const outcome = await this.sendOnce(job, content);
        if (outcome === "gone") this.log.warn(`job ${job.id}: channel gone, result not delivered (${result.status})`);
        else this.log.info(`job ${job.id}: replied (${result.status}${result.code ? ` ${result.code}` : ""})`);
        return outcome === "sent";
      } catch (e) {
        const c = discordCode(e);
        if (c === 50001 || c === 50013) this.log.error(`job ${job.id}: missing Discord permission in the channel (${String(c)}); the bot needs ${REQUIRED_PERMS}`);
        else this.log.warn(`job ${job.id}: reply failed: ${errText(e)}`);
        if (attempt >= REPLY_BACKOFF_MS.length) {
          this.log.error(`job ${job.id}: giving up on the reply after ${attempt + 1} attempts (${result.status}${result.code ? ` ${result.code}` : ""})`);
          return false;
        }
        await this.sleep(REPLY_BACKOFF_MS[attempt]!, signal);
      }
    }
  }

  private async sendOnce(job: QueueJob, content: string): Promise<"sent" | "gone"> {
    let ch;
    try {
      ch = await this.client.channels.fetch(job.channelId);
    } catch (e) {
      if (discordCode(e) === 10003) return "gone"; // Unknown Channel
      throw e;
    }
    if (!ch || !ch.isTextBased() || ch.isDMBased() || !("send" in ch)) return "gone";
    let origin: Message | null = null;
    try {
      origin = await ch.messages.fetch({ message: job.messageId });
    } catch (e) {
      if (discordCode(e) !== 10008) throw e; // anything but Unknown Message is transient (or a permission to fix)
    }
    if (origin) {
      await origin.reply({ content, allowedMentions: { parse: [], repliedUser: false } });
      return "sent";
    }
    await ch.send({ content: `${content} · (original message was deleted)`, allowedMentions: { parse: [] } });
    return "sent";
  }
}
