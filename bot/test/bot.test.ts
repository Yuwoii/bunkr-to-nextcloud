// Bot wiring (src/bot.ts): routing (owner-only, configured channel only, top level only), inbox writes + 📥 / ❌
// replies, threads ignored, feature disabled when the inbox isn't writable, and ✅/❌ replies from results/ incl.
// restart replay and permission hints. Stubbed discord.js objects only: no network, no login.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChannelType } from "discord.js";

import { BunkrBot } from "../src/bot.js";
import { loadConfig, type Config } from "../src/config.js";

const OWNER = "100000000000000001";
const STRANGER = "100000000000000002";
const BOT = "100000000000000003";
const CHANNEL = "100000000000000042";
const OTHER = "100000000000000043";
const GUILD = "100000000000000044";
// Message ids must be recent snowflakes: results whose origin message is older than 30 days are ignored.
const snow = (ms: number, inc = 0) => String(((BigInt(ms) - 1420070400000n) << 22n) + BigInt(inc));
const MSG = snow(Date.now() - 60_000, 1);
const MSG2 = snow(Date.now() - 30_000, 2);

let root: string;
let k = 0;
before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "bunkr-bot-"));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

interface Calls {
  replies: { id: string; content: string; allowedMentions: Any }[];
  reacts: { id: string; emoji: string }[];
  sends: string[];
}

async function makeBot(over: Partial<Config> = {}) {
  const dir = path.join(root, `b-${++k}`);
  const inbox = path.join(dir, "inbox");
  const results = path.join(dir, "results");
  const stateDir = path.join(dir, "state");
  for (const d of [inbox, results, stateDir]) await mkdir(d, { recursive: true });
  const cfg: Config = {
    ...loadConfig({ DISCORD_BOT_TOKEN: "test-token", DISCORD_OWNER_ID: OWNER, DISCORD_CHANNEL_ID: CHANNEL }),
    inboxDir: inbox,
    resultsDir: results,
    stateDir,
    ...over,
  };
  const bot = new BunkrBot(cfg);
  const b = bot as Any;
  b.client.user = { id: BOT };
  const calls: Calls = { replies: [], reacts: [], sends: [] };
  return { bot, b, calls, cfg, inbox, results, stateDir };
}

function msg(
  o: { author?: string; channel?: string; parent?: string; thread?: boolean; content?: string; id?: string; bot?: boolean; system?: boolean; webhook?: boolean },
  calls: Calls,
): Any {
  const id = o.id ?? MSG;
  return {
    id,
    author: { id: o.author ?? OWNER, bot: !!o.bot },
    webhookId: o.webhook ? "100000000000000777" : null,
    system: !!o.system,
    channelId: o.channel ?? CHANNEL,
    guildId: GUILD,
    createdAt: new Date("2026-01-02T03:04:05.000Z"),
    channel: {
      isThread: () => !!o.thread,
      parentId: o.thread ? (o.parent ?? CHANNEL) : null,
      type: o.thread ? ChannelType.PublicThread : ChannelType.GuildText,
    },
    content: o.content ?? "",
    reply: async (r: Any) => {
      calls.replies.push({ id, content: typeof r === "string" ? r : r.content, allowedMentions: r?.allowedMentions });
      return {};
    },
    react: async (e: string) => {
      calls.reacts.push({ id, emoji: e });
      return {};
    },
  };
}

const silent = (c: Calls) => {
  assert.deepEqual(c.replies, []);
  assert.deepEqual(c.reacts, []);
  assert.deepEqual(c.sends, []);
};

// ------------------------------------------------------------------ routing + inbox

describe("routing", () => {
  test("single link → inbox file (contract shape) + 📥, no reply", async () => {
    const { b, calls, inbox } = await makeBot();
    await b.startBunkr();
    await b.onMessage(msg({ content: "https://bunkr.cr/f/AbCdEf123456" }, calls));
    assert.deepEqual(await readdir(inbox), [`${MSG}-1.json`]);
    const job = JSON.parse(await readFile(path.join(inbox, `${MSG}-1.json`), "utf8"));
    assert.deepEqual(job, {
      v: 1,
      id: `${MSG}-1`,
      url: "https://bunkr.cr/f/AbCdEf123456",
      slug: "AbCdEf123456",
      channelId: CHANNEL,
      messageId: MSG,
      createdAt: "2026-01-02T03:04:05.000Z",
    });
    assert.deepEqual(calls.reacts, [{ id: MSG, emoji: "📥" }]);
    assert.deepEqual(calls.replies, []);
    await b.watcher.stop();
  });

  test("album → ❌ BK_ALBUM, nothing written, no 📥", async () => {
    const { b, calls, inbox } = await makeBot();
    await b.startBunkr();
    await b.onMessage(msg({ content: "https://bunkr.cr/a/SomeAlbum" }, calls));
    assert.deepEqual(await readdir(inbox), []);
    assert.deepEqual(calls.reacts, []);
    assert.equal(calls.replies.length, 1);
    assert.match(calls.replies[0]!.content, /^❌ BK_ALBUM: albums aren't supported, paste the single-file links$/);
    assert.deepEqual(calls.replies[0]!.allowedMentions, { parse: [], repliedUser: false });
    await b.watcher.stop();
  });

  test("bad URL / plain text → ❌ BK_BADURL with usage hint", async () => {
    const { b, calls, inbox } = await makeBot();
    await b.startBunkr();
    await b.onMessage(msg({ content: "https://example.com/x" }, calls));
    await b.onMessage(msg({ id: MSG2, content: "https://bunkr.cr/v/abcdef12" }, calls));
    assert.deepEqual(await readdir(inbox), []);
    assert.equal(calls.replies.length, 2);
    for (const r of calls.replies) assert.match(r.content, /^❌ BK_BADURL: .*bunkr\.cr\/f\/<id>/);
    assert.deepEqual(calls.reacts, []);
    await b.watcher.stop();
  });

  test("mixed message: valid links queued (📥) and one ❌ reply for the rest", async () => {
    const { b, calls, inbox } = await makeBot();
    await b.startBunkr();
    await b.onMessage(msg({ content: "https://bunkr.cr/f/aaaaaa1 https://bunkr.cr/a/alb <https://bunkr.si/f/bbbbbb2> https://bunkr.cr/x" }, calls));
    assert.deepEqual((await readdir(inbox)).sort(), [`${MSG}-1.json`, `${MSG}-2.json`]);
    const j2 = JSON.parse(await readFile(path.join(inbox, `${MSG}-2.json`), "utf8"));
    assert.equal(j2.url, "https://bunkr.si/f/bbbbbb2");
    assert.deepEqual(calls.reacts, [{ id: MSG, emoji: "📥" }]);
    assert.equal(calls.replies.length, 1);
    assert.deepEqual(
      calls.replies[0]!.content.split("\n").map((l) => l.split(":")[0]),
      ["❌ BK_ALBUM", "❌ BK_BADURL"],
    );
    await b.watcher.stop();
  });

  test("a bot @mention is stripped and otherwise treated like any message", async () => {
    const { b, calls, inbox } = await makeBot();
    await b.startBunkr();
    await b.onMessage(msg({ content: `<@${BOT}> https://bunkr.cr/f/abcdef12` }, calls));
    await b.onMessage(msg({ id: MSG2, content: `<@!${BOT}> hello?` }, calls));
    assert.deepEqual(await readdir(inbox), [`${MSG}-1.json`]);
    assert.deepEqual(calls.reacts, [{ id: MSG, emoji: "📥" }]);
    assert.equal(calls.replies.length, 1);
    assert.match(calls.replies[0]!.content, /BK_BADURL/);
    assert.doesNotMatch(calls.replies[0]!.content, new RegExp(BOT));
    await b.watcher.stop();
  });

  test("BUNKR_HOST_RE override is honoured", async () => {
    const { b, calls, inbox } = await makeBot({ hostRe: /^bunkr\.example$/ });
    await b.startBunkr();
    await b.onMessage(msg({ content: "https://bunkr.cr/f/abcdef12" }, calls));
    await b.onMessage(msg({ id: MSG2, content: "https://bunkr.example/f/abcdef12" }, calls));
    assert.deepEqual(await readdir(inbox), [`${MSG2}-1.json`]);
    await b.watcher.stop();
  });

  test("inbox missing at start → disabled with a log (no throw), every request answered 'disabled'", async () => {
    const { b, calls } = await makeBot({ inboxDir: path.join(root, "missing-inbox") });
    await b.startBunkr();
    assert.equal(b.ready, false);
    assert.equal(b.watcher, undefined);
    await b.onMessage(msg({ content: "https://bunkr.cr/f/abcdef12" }, calls));
    assert.equal(calls.replies.length, 1);
    assert.match(calls.replies[0]!.content, /disabled/);
    assert.deepEqual(calls.reacts, []);
  });

  test("state dir not writable at start → disabled with a log (no throw)", async () => {
    if (process.getuid?.() === 0) return; // root can write anywhere
    const blocker = path.join(root, `blocker-${++k}`);
    await writeFile(blocker, "x"); // a file where the state dir's parent should be
    const { b } = await makeBot({ stateDir: path.join(blocker, "state") });
    await b.startBunkr();
    assert.equal(b.ready, false);
    assert.equal(b.watcher, undefined);
  });

  test("non-owner in the channel is silently ignored", async () => {
    const { b, calls, inbox } = await makeBot();
    await b.startBunkr();
    await b.onMessage(msg({ author: STRANGER, content: `<@${BOT}> https://bunkr.cr/f/abcdef12` }, calls));
    assert.deepEqual(await readdir(inbox), []);
    silent(calls);
    await b.watcher.stop();
  });

  test("bot / system / webhook / own messages in the channel are ignored", async () => {
    const { b, calls, inbox } = await makeBot();
    await b.startBunkr();
    await b.onMessage(msg({ author: OWNER, bot: true, content: "https://bunkr.cr/f/abcdef12" }, calls));
    await b.onMessage(msg({ system: true, content: "https://bunkr.cr/f/abcdef12" }, calls));
    await b.onMessage(msg({ webhook: true, content: "https://bunkr.cr/f/abcdef12" }, calls));
    await b.onMessage(msg({ author: BOT, content: "https://bunkr.cr/f/abcdef12" }, calls));
    assert.deepEqual(await readdir(inbox), []);
    silent(calls);
    await b.watcher.stop();
  });

  test("owner messages in a thread under the channel are ignored entirely", async () => {
    const { b, calls, inbox } = await makeBot();
    await b.startBunkr();
    const threadId = "100000000000000555";
    await b.onMessage(msg({ thread: true, channel: threadId, content: "https://bunkr.cr/f/abcdef12" }, calls));
    await b.onMessage(msg({ thread: true, channel: threadId, content: `<@${BOT}> hi` }, calls));
    assert.deepEqual(await readdir(inbox), []);
    silent(calls);
    await b.watcher.stop();
  });

  test("other channels and their threads are ignored", async () => {
    const { b, calls, inbox } = await makeBot();
    await b.startBunkr();
    await b.onMessage(msg({ channel: OTHER, content: "https://bunkr.cr/f/abcdef12" }, calls));
    await b.onMessage(msg({ thread: true, parent: OTHER, channel: "100000000000000556", content: "https://bunkr.cr/f/abcdef12" }, calls));
    assert.deepEqual(await readdir(inbox), []);
    silent(calls);
    await b.watcher.stop();
  });

  test("no client user yet (not logged in) → nothing happens", async () => {
    const { b, calls, inbox } = await makeBot();
    await b.startBunkr();
    b.client.user = null;
    await b.onMessage(msg({ content: "https://bunkr.cr/f/abcdef12" }, calls));
    assert.deepEqual(await readdir(inbox), []);
    silent(calls);
    await b.watcher.stop();
  });

  test("an inbox write failure → ❌ BK_INTERNAL, no 📥", async () => {
    const { b, calls, inbox } = await makeBot();
    await b.startBunkr();
    await rm(inbox, { recursive: true, force: true });
    await b.onMessage(msg({ content: "https://bunkr.cr/f/abcdef12" }, calls));
    assert.deepEqual(calls.reacts, []);
    assert.equal(calls.replies.length, 1);
    assert.match(calls.replies[0]!.content, /^❌ BK_INTERNAL: /);
    await b.watcher.stop();
  });
});

// ------------------------------------------------------------------ results → replies

function fakeChannel(messages: Map<string, Any>, calls: Calls, opts: { fetchError?: number } = {}): Any {
  return {
    isTextBased: () => true,
    isThread: () => false,
    isDMBased: () => false,
    messages: {
      fetch: async ({ message }: { message: string }) => {
        if (opts.fetchError) throw Object.assign(new Error("discord"), { code: opts.fetchError });
        const m = messages.get(message);
        if (!m) throw Object.assign(new Error("Unknown Message"), { code: 10008 });
        return m;
      },
    },
    send: async (r: Any) => {
      calls.sends.push(r.content);
      return {};
    },
  };
}

async function writeResult(dir: string, r: Any) {
  await writeFile(path.join(dir, `${r.id}.json`), JSON.stringify(r));
}

/** Captures console.error lines while `fn` runs. */
async function captureErrors(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  try {
    await fn();
  } finally {
    console.error = orig;
  }
  return lines;
}

describe("results → replies", () => {
  test("restart replay: unreplied results get one reply each on start; already-replied ones none", async () => {
    const { b, calls, results, stateDir, inbox } = await makeBot();
    const ok = `${MSG}-1`;
    const err = `${MSG}-2`;
    const dup = `${MSG2}-1`;
    await writeResult(results, { v: 1, id: ok, status: "ok", file: "clip.mp4", bytes: 1234765580, seconds: 312 });
    await writeResult(results, { v: 1, id: err, status: "error", code: "BK_HTTP", message: "Bunkr's CDN kept refusing the download (403). Try again later." });
    await writeResult(results, { v: 1, id: dup, status: "duplicate", file: "old.mp4" });
    await writeFile(path.join(inbox, `${MSG}-2.json`), "{}"); // sibling → labels
    await writeFile(path.join(stateDir, "replied.json"), JSON.stringify({ v: 1, replied: { [dup]: { at: new Date().toISOString(), outcome: "sent" } } }));
    const origin = msg({}, calls);
    b.client.channels = { fetch: async (id: string) => (id === CHANNEL ? fakeChannel(new Map([[MSG, origin]]), calls) : null) };
    await b.startBunkr();
    await b.watcher.stop();
    assert.deepEqual(
      calls.replies.map((r) => r.content),
      ["✅ **clip.mp4**: 1.15 GiB in 5m12s → Videos/ (link 1)", "❌ BK_HTTP: Bunkr's CDN kept refusing the download (403). Try again later. (link 2)"],
    );
    for (const r of calls.replies) assert.deepEqual(r.allowedMentions, { parse: [], repliedUser: false });
    // second restart: nothing new
    const again = await makeBot({ inboxDir: inbox, resultsDir: results, stateDir });
    const origin2 = msg({}, again.calls);
    again.b.client.channels = { fetch: async () => fakeChannel(new Map([[MSG, origin2]]), again.calls) };
    await again.b.startBunkr();
    await again.b.watcher.stop();
    assert.deepEqual(again.calls.replies, []);
  });

  test("BUNKR_DEST_LABEL is used in ✅ replies", async () => {
    const { b, calls, results } = await makeBot({ destLabel: "Movies" });
    await writeResult(results, { v: 1, id: `${MSG}-1`, status: "duplicate", file: "x.mp4" });
    const origin = msg({}, calls);
    b.client.channels = { fetch: async () => fakeChannel(new Map([[MSG, origin]]), calls) };
    await b.startBunkr();
    await b.watcher.stop();
    assert.deepEqual(calls.replies.map((r) => r.content), ["✅ already in Movies/ as **x.mp4**"]);
  });

  test("origin message deleted → posted in the channel instead; recorded", async () => {
    const { b, calls, results } = await makeBot();
    const id = `${MSG}-1`;
    await writeResult(results, { v: 1, id, status: "duplicate", file: "x.mp4" });
    b.client.channels = { fetch: async () => fakeChannel(new Map(), calls) };
    await b.startBunkr();
    await b.watcher.stop();
    assert.equal(calls.sends.length, 1);
    assert.match(calls.sends[0]!, /^✅ already in Videos\/ as \*\*x\.mp4\*\* · \(original message was deleted\)$/);
    assert.equal(b.watcher.has(id), true);
  });

  test("origin not the owner's → not replied, recorded as gone", async () => {
    const { b, calls, results } = await makeBot();
    const id = `${MSG}-1`;
    await writeResult(results, { v: 1, id, status: "ok", file: "x.mp4" });
    const stranger = msg({ author: STRANGER }, calls);
    b.client.channels = { fetch: async () => fakeChannel(new Map([[MSG, stranger]]), calls) };
    await b.startBunkr();
    await b.watcher.stop();
    silent(calls);
    assert.equal(b.watcher.has(id), true);
  });

  test("channel gone (10003) → recorded as gone, nothing sent", async () => {
    const { b, calls, results } = await makeBot();
    const id = `${MSG}-1`;
    await writeResult(results, { v: 1, id, status: "ok", file: "x.mp4" });
    b.client.channels = {
      fetch: async () => {
        throw Object.assign(new Error("Unknown Channel"), { code: 10003 });
      },
    };
    await b.startBunkr();
    await b.watcher.stop();
    silent(calls);
    assert.equal(b.watcher.has(id), true);
  });

  for (const code of [50001, 50013]) {
    test(`missing permission (${code}) → permission hint logged, retried on the next scan`, async () => {
      const { b, calls, results } = await makeBot();
      const id = `${MSG}-1`;
      await writeResult(results, { v: 1, id, status: "ok", file: "x.mp4" });
      const origin = msg({}, calls);
      b.client.channels = { fetch: async () => fakeChannel(new Map([[MSG, origin]]), calls, { fetchError: code }) };
      const errs = await captureErrors(() => b.startBunkr());
      assert.ok(errs.some((l) => l.includes(`(${code})`) && /View Channel, Read Message History, Send Messages, Add Reactions/.test(l)), errs.join("\n"));
      assert.equal(b.watcher.has(id), false);
      b.client.channels = { fetch: async () => fakeChannel(new Map([[MSG, origin]]), calls) };
      await b.watcher.scan();
      await b.watcher.stop();
      assert.equal(calls.replies.length, 1);
      assert.equal(b.watcher.has(id), true);
    });
  }

  test("stop() stops the watcher and destroys the client", async () => {
    const { b } = await makeBot();
    b.client.channels = { fetch: async () => null };
    let destroyed = false;
    b.client.destroy = async () => {
      destroyed = true;
    };
    await b.startBunkr();
    await b.stop();
    assert.equal(b.ready, false);
    assert.equal(destroyed, true);
  });
});
