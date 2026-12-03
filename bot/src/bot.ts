// The Discord side: one route only. The owner's top-level message in the configured channel → one inbox file per
// Bunkr single-file link (📥), and later a ✅/❌ reply per result file written by the worker. Plain code, no LLM,
// no network access to Bunkr from here.
//
// Every message in the configured channel stops at this route (non-owner, bots, system notices, webhooks are dropped
// silently); threads under the channel are ignored entirely; everything outside the channel is ignored.

import { access, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Client, Events, GatewayIntentBits, type Message } from "discord.js";

import type { Config } from "./config.js";
import { formatLinkErrors, messageIdOfJob, parseBunkrLinks, type LinkError } from "./bunkr/links.js";
import { ResultWatcher, assertInboxWritable, formatResult, isBunkrMessage, makeInboxJob, writeInboxJob, type BunkrResult, type DeliverOutcome } from "./bunkr/requests.js";

/** How long stop() waits for the result watcher to finish an in-flight scan/write before destroying the client. */
export const SHUTDOWN_GRACE_MS = 4_000;
const REQUIRED_PERMS = "View Channel, Read Message History, Send Messages, Add Reactions";

const errText = (e: unknown) => String((e as Error)?.message ?? e);

/** Creates `dir` if needed and proves it is writable (probe file, removed again). */
export async function assertWritableDir(dir: string): Promise<void> {
  const probe = path.join(dir, `.write-probe.${process.pid}`);
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(probe, "ok", { mode: 0o600 });
    await rm(probe, { force: true });
  } catch (e) {
    throw new Error(`state dir ${dir} is not writable by uid ${process.getuid?.() ?? "?"} (${errText(e)})`);
  }
}

export class BunkrBot {
  readonly client: Client;
  /** Inbox writable → links are queued. False until start() succeeded, and again after stop(). */
  private ready = false;
  /** results/ poller (✅/❌ replies). Undefined while the feature is disabled. */
  private watcher?: ResultWatcher;

  constructor(private cfg: Config) {
    this.client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    });
  }

  /** Strips the bot token from anything that is about to be logged. */
  private redact(s: string): string {
    return this.cfg.discordToken ? s.split(this.cfg.discordToken).join("<token>") : s;
  }

  async start(): Promise<void> {
    this.client.once(Events.ClientReady, (c) => {
      console.log(`[bot] logged in as ${c.user.tag}; channel ${this.cfg.channelId}`);
    });
    this.client.on(Events.MessageCreate, (m) => {
      this.onMessage(m).catch((e) => console.error("[bot] message handler:", this.redact(String(e?.stack ?? e))));
    });
    this.client.on(Events.Error, (e) => console.error("[bot] client error:", this.redact(String(e))));
    await this.client.login(this.cfg.discordToken);
    await this.startBunkr();
  }

  async stop(): Promise<void> {
    this.ready = false;
    const pending: Promise<unknown>[] = [];
    if (this.watcher) pending.push(this.watcher.stop().catch(() => {}));
    let grace: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise((res) => {
        grace = setTimeout(res, SHUTDOWN_GRACE_MS);
      }),
    ]);
    clearTimeout(grace);
    await this.client.destroy();
  }

  /**
   * Checks the state dir and the inbox, then starts the result watcher. A missing/unwritable dir disables the feature
   * with a log line instead of crashing (the bot stays online and answers "disabled" in the channel).
   */
  private async startBunkr(): Promise<void> {
    try {
      await assertWritableDir(this.cfg.stateDir);
      await assertInboxWritable(this.cfg.inboxDir);
    } catch (e) {
      console.error("[bot] downloads disabled:", this.redact(errText(e)));
      return;
    }
    this.ready = true;
    try {
      const w = new ResultWatcher({
        resultsDir: this.cfg.resultsDir,
        stateDir: this.cfg.stateDir,
        inboxDir: this.cfg.inboxDir,
        deliver: (r) => this.deliverResult(r),
        log: (s) => console.log(this.redact(s)),
      });
      await w.start();
      this.watcher = w;
    } catch (e) {
      console.error("[bot] result watcher disabled:", this.redact(errText(e)));
    }
    console.log(`[bunkr] channel ${this.cfg.channelId} → ${this.cfg.inboxDir}; results ${this.cfg.resultsDir}`);
  }

  async onMessage(m: Message): Promise<void> {
    const me = this.client.user;
    if (!me || m.author.id === me.id) return;
    // Threads under the channel: ignored entirely.
    if (m.channel.isThread() && m.channel.parentId === this.cfg.channelId) return;
    // Anything outside the channel: not ours.
    if (m.channelId !== this.cfg.channelId) return;
    // Every message in the channel stops here; only the owner's top-level human messages are acted on.
    const info = { authorId: m.author.id, channelId: m.channelId, isThread: m.channel.isThread(), bot: m.author.bot, system: m.system, webhookId: m.webhookId };
    if (!isBunkrMessage(info, this.cfg)) return;
    await this.onBunkrMessage(m, me.id);
  }

  /** The owner's top-level message → one inbox file per single-file link; 📥 when queued, ❌ reply for errors. */
  private async onBunkrMessage(m: Message, botId: string): Promise<void> {
    const reply = (content: string) =>
      m.reply({ content: content.slice(0, 1900), allowedMentions: { parse: [], repliedUser: false } }).catch(() => m.react("⚠️").catch(() => {}));
    if (!this.ready) {
      await reply("⚠️ downloads are disabled right now (the inbox isn't writable; see the bot log).");
      return;
    }
    const text = m.content.replace(new RegExp(`<@!?${botId}>`, "g"), " ");
    const parsed = parseBunkrLinks(text, this.cfg.hostRe);
    const errors: LinkError[] = [...parsed.errors];
    let queued = 0;
    let failed = 0;
    for (const j of parsed.jobs) {
      try {
        const job = makeInboxJob({ messageId: m.id, channelId: m.channelId, n: j.n, url: j.url, slug: j.slug, createdAt: m.createdAt });
        const r = await writeInboxJob(this.cfg.inboxDir, job);
        queued++;
        console.log(`[bunkr] ${job.id} ${r === "written" ? "queued" : "already queued"} (slug ${j.slug})`);
      } catch (e) {
        failed++;
        console.error(`[bunkr] ${m.id}-${j.n}: inbox write failed: ${this.redact(errText(e)).slice(0, 200)}`);
      }
    }
    if (failed) errors.push({ code: "BK_INTERNAL", message: "couldn't queue the link (inbox not writable); post it again later", count: failed });
    if (queued) await m.react("📥").catch(() => {});
    if (errors.length) await reply(formatLinkErrors(errors));
  }

  /** "link n" when the origin message queued more than one link, so each ✅/❌ reply says which one it is about. */
  private async resultLabel(id: string): Promise<string | undefined> {
    const mid = messageIdOfJob(id);
    const n = Number(id.slice(id.lastIndexOf("-") + 1));
    if (!mid) return undefined;
    if (n > 1) return `link ${n}`;
    const sibling = await access(path.join(this.cfg.inboxDir, `${mid}-2.json`)).then(
      () => true,
      () => false,
    );
    return sibling ? "link 1" : undefined;
  }

  /** Reply ✅/❌ to the owner's origin message (falls back to a channel message if it was deleted). */
  private async deliverResult(r: BunkrResult): Promise<DeliverOutcome> {
    const mid = messageIdOfJob(r.id);
    if (!mid) return "gone";
    const code = (e: unknown) => (e as { code?: unknown })?.code;
    let ch;
    try {
      ch = await this.client.channels.fetch(this.cfg.channelId);
    } catch (e) {
      const c = code(e);
      if (c === 50001 || c === 50013) console.error(`[bunkr] ${r.id}: missing Discord permission for the channel (${c}); needs ${REQUIRED_PERMS}`);
      return c === 10003 ? "gone" : "retry"; // 10003 Unknown Channel
    }
    if (!ch || !ch.isTextBased() || ch.isThread() || ch.isDMBased()) return "gone";
    const content = formatResult(r, await this.resultLabel(r.id), this.cfg.destLabel);
    let origin: Message | null = null;
    try {
      origin = await ch.messages.fetch({ message: mid });
    } catch (e) {
      const c = code(e);
      if (c === 50001 || c === 50013) console.error(`[bunkr] ${r.id}: missing Discord permission in the channel (${c}); needs ${REQUIRED_PERMS}`);
      if (c !== 10008) return "retry"; // anything but Unknown Message is transient (or a permission to fix)
    }
    if (origin) {
      if (origin.author.id !== this.cfg.ownerId) return "gone";
      await origin.reply({ content, allowedMentions: { parse: [], repliedUser: false } });
      return "sent";
    }
    await ch.send({ content: `${content} · (original message was deleted)`, allowedMentions: { parse: [] } });
    return "sent";
  }
}
