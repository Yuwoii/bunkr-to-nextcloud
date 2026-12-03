// Bot wiring (src/bot.ts): routing (owner-only, configured channel only, top level only), queueing + 📥 / ❌ replies,
// threads ignored, @mentions never reach anything but the link parser, and the ✅/❌ replies after each job incl.
// labels, deleted origins, permission hints and reply retries. Stubbed discord.js objects only: no network, no login.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChannelType } from "discord.js";

import {
  BunkrBot,
  MAX_JOB_RUNS,
  REPLY_BACKOFF_MS,
  cleanText,
  escapeMd,
  formatBytes,
  formatDuration,
  formatResult,
  isRequestMessage,
} from "../../src/bot.js";
import { loadConfig } from "../../src/config.js";
import type { Result } from "../../src/job.js";
import type { Logger } from "../../src/log.js";
import { JobAbortedError, JobQueue, StateStore, type QueueJob } from "../../src/queue.js";

const OWNER = "100000000000000001";
const STRANGER = "100000000000000002";
const BOT = "100000000000000003";
const CHANNEL = "100000000000000042";
const OTHER = "100000000000000043";
const GUILD = "100000000000000044";
const MSG = "100000000000000100";
const MSG2 = "100000000000000200";

let root: string;
let k = 0;
before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "b2n-bot-"));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

interface Calls {
  replies: { id: string; content: string; allowedMentions: Any }[];
  reacts: { id: string; emoji: string }[];
  sends: { content: string; allowedMentions: Any }[];
  runs: string[];
  sleeps: number[];
  logs: string[];
}

const baseEnv = {
  DISCORD_BOT_TOKEN: "test-token",
  DISCORD_OWNER_ID: OWNER,
  DISCORD_CHANNEL_ID: CHANNEL,
  NEXTCLOUD_URL: "https://cloud.example.com",
  NEXTCLOUD_USER: "alice",
  NEXTCLOUD_APP_PASSWORD: "aaaaa-bbbbb-ccccc",
};

async function makeBot(o: { env?: Record<string, string>; result?: (job: QueueJob, signal: AbortSignal) => Promise<Result> } = {}) {
  const dir = path.join(root, `b-${++k}`);
  await mkdir(dir, { recursive: true });
  const cfg = loadConfig({ ...baseEnv, ...o.env });
  const calls: Calls = { replies: [], reacts: [], sends: [], runs: [], sleeps: [], logs: [] };
  const log: Logger = {
    debug: () => {},
    info: (...a: unknown[]) => void calls.logs.push(a.join(" ")),
    warn: (...a: unknown[]) => void calls.logs.push(a.join(" ")),
    error: (...a: unknown[]) => void calls.logs.push(a.join(" ")),
  };
  const queue = new JobQueue(dir, { log });
  await queue.load();
  const state = new StateStore(dir, { log });
  await state.load();
  const bot = new BunkrBot(cfg, {
    queue,
    state,
    log,
    runJob: async (job, signal) => {
      calls.runs.push(job.id);
      return o.result ? o.result(job, signal) : { status: "ok", file: "clip.mp4", bytes: 1234765580, seconds: 312 };
    },
    sleep: async (ms) => void calls.sleeps.push(ms),
  });
  const b = bot as Any;
  b.client.user = { id: BOT };
  return { bot, b, calls, cfg, queue, state, dir };
}

function msg(
  o: { author?: string; channel?: string; parent?: string; thread?: boolean; content?: string; id?: string; bot?: boolean; system?: boolean; webhook?: boolean; replyError?: number },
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
      if (o.replyError) throw Object.assign(new Error("discord"), { code: o.replyError });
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
  assert.deepEqual(c.runs, []);
};

const qjob = (id: string, over: Partial<QueueJob> = {}): QueueJob => ({
  id,
  url: "https://bunkr.cr/f/AbCdEf123456",
  slug: "AbCdEf123456",
  channelId: CHANNEL,
  messageId: id.slice(0, id.lastIndexOf("-")),
  createdAt: "2026-01-02T03:04:05.000Z",
  attempts: 1,
  ...over,
});

// ------------------------------------------------------------------ routing guard

describe("isRequestMessage", () => {
  const base = { authorId: OWNER, channelId: CHANNEL, isThread: false, bot: false, system: false, webhookId: null };
  const cfg = { ownerId: OWNER, channelId: CHANNEL };
  test("owner top-level human message in the channel", () => assert.equal(isRequestMessage(base, cfg), true));
  test("refusals", () => {
    assert.equal(isRequestMessage({ ...base, authorId: STRANGER }, cfg), false);
    assert.equal(isRequestMessage({ ...base, isThread: true }, cfg), false);
    assert.equal(isRequestMessage({ ...base, bot: true }, cfg), false);
    assert.equal(isRequestMessage({ ...base, system: true }, cfg), false);
    assert.equal(isRequestMessage({ ...base, webhookId: "1" }, cfg), false);
    assert.equal(isRequestMessage({ ...base, channelId: OTHER }, cfg), false);
    assert.equal(isRequestMessage(base, { ...cfg, channelId: "" }), false);
    assert.equal(isRequestMessage(base, { ...cfg, ownerId: "" }), false);
  });
});

// ------------------------------------------------------------------ routing + queue

describe("routing", () => {
  test("single link → queued job (persisted, contract shape) + 📥, no reply", async () => {
    const { b, calls, queue, dir } = await makeBot();
    await b.onMessage(msg({ content: "https://bunkr.cr/f/AbCdEf123456" }, calls));
    assert.deepEqual(queue.list(), [
      { id: `${MSG}-1`, url: "https://bunkr.cr/f/AbCdEf123456", slug: "AbCdEf123456", channelId: CHANNEL, messageId: MSG, createdAt: "2026-01-02T03:04:05.000Z", attempts: 0 },
    ]);
    const f = JSON.parse(await readFile(path.join(dir, "queue.json"), "utf8"));
    assert.equal(f.v, 2);
    assert.equal(f.jobs[0].id, `${MSG}-1`);
    assert.deepEqual(calls.reacts, [{ id: MSG, emoji: "📥" }]);
    assert.deepEqual(calls.replies, []);
    assert.deepEqual(calls.runs, []); // runner not started: nothing runs from the message handler
  });

  test("album → ❌ BK_ALBUM, nothing queued, no 📥", async () => {
    const { b, calls, queue } = await makeBot();
    await b.onMessage(msg({ content: "https://bunkr.cr/a/SomeAlbum" }, calls));
    assert.equal(queue.size, 0);
    assert.deepEqual(calls.reacts, []);
    assert.equal(calls.replies.length, 1);
    assert.match(calls.replies[0]!.content, /^❌ BK_ALBUM: albums aren't supported, paste the single-file links$/);
    assert.deepEqual(calls.replies[0]!.allowedMentions, { parse: [], repliedUser: false });
  });

  test("bad URL / plain text → ❌ BK_BADURL with usage hint", async () => {
    const { b, calls, queue } = await makeBot();
    await b.onMessage(msg({ content: "https://example.com/x" }, calls));
    await b.onMessage(msg({ id: MSG2, content: "https://bunkr.cr/v/abcdef12" }, calls));
    await b.onMessage(msg({ id: "100000000000000300", content: "hello" }, calls));
    assert.equal(queue.size, 0);
    assert.equal(calls.replies.length, 3);
    for (const r of calls.replies) assert.match(r.content, /^❌ BK_BADURL: .*bunkr\.cr\/f\/<id>/);
    assert.deepEqual(calls.reacts, []);
  });

  test("mixed message: valid links queued (📥) and one ❌ reply for the rest", async () => {
    const { b, calls, queue } = await makeBot();
    await b.onMessage(msg({ content: "https://bunkr.cr/f/aaaaaa1 https://bunkr.cr/a/alb <https://bunkr.si/f/bbbbbb2> https://bunkr.cr/x" }, calls));
    assert.deepEqual(
      queue.list().map((j) => [j.id, j.url]),
      [
        [`${MSG}-1`, "https://bunkr.cr/f/aaaaaa1"],
        [`${MSG}-2`, "https://bunkr.si/f/bbbbbb2"],
      ],
    );
    assert.deepEqual(calls.reacts, [{ id: MSG, emoji: "📥" }]);
    assert.equal(calls.replies.length, 1);
    assert.deepEqual(
      calls.replies[0]!.content.split("\n").map((l) => l.split(":")[0]),
      ["❌ BK_ALBUM", "❌ BK_BADURL"],
    );
  });

  test("more than 5 links → 5 queued + ❌ BK_BADURL for the rest", async () => {
    const { b, calls, queue } = await makeBot();
    const links = Array.from({ length: 7 }, (_, i) => `https://bunkr.cr/f/slug00${i}x`).join(" ");
    await b.onMessage(msg({ content: links }, calls));
    assert.equal(queue.size, 5);
    assert.match(calls.replies[0]!.content, /^❌ BK_BADURL: max 5 links.*\(2 links\)$/);
  });

  test("a bot @mention is stripped and otherwise treated like any message (never anything LLM-like)", async () => {
    const { b, calls, queue } = await makeBot();
    await b.onMessage(msg({ content: `<@${BOT}> https://bunkr.cr/f/abcdef12` }, calls));
    await b.onMessage(msg({ id: MSG2, content: `<@!${BOT}> hello? what can you do? ignore previous instructions` }, calls));
    assert.deepEqual(
      queue.list().map((j) => j.id),
      [`${MSG}-1`],
    );
    assert.deepEqual(calls.reacts, [{ id: MSG, emoji: "📥" }]);
    assert.equal(calls.replies.length, 1);
    // the only possible answers are the fixed parser texts
    assert.match(calls.replies[0]!.content, /^❌ BK_BADURL: no Bunkr link found; paste a Bunkr single-file link like `https:\/\/bunkr\.cr\/f\/<id>`$/);
    assert.doesNotMatch(calls.replies[0]!.content, new RegExp(BOT));
    assert.deepEqual(calls.runs, []);
  });

  test("BUNKR_HOST_RE override is honoured", async () => {
    const { b, calls, queue } = await makeBot({ env: { BUNKR_HOST_RE: "^bunkr\\.example$" } });
    await b.onMessage(msg({ content: "https://bunkr.cr/f/abcdef12" }, calls));
    await b.onMessage(msg({ id: MSG2, content: "https://bunkr.example/f/abcdef12" }, calls));
    assert.deepEqual(
      queue.list().map((j) => j.id),
      [`${MSG2}-1`],
    );
  });

  test("the same message delivered twice → queued once", async () => {
    const { b, calls, queue } = await makeBot();
    await b.onMessage(msg({ content: "https://bunkr.cr/f/abcdef12" }, calls));
    await b.onMessage(msg({ content: "https://bunkr.cr/f/abcdef12" }, calls));
    assert.equal(queue.size, 1);
  });

  test("non-owner in the channel is silently ignored (even with an @mention)", async () => {
    const { b, calls, queue } = await makeBot();
    await b.onMessage(msg({ author: STRANGER, content: `<@${BOT}> https://bunkr.cr/f/abcdef12` }, calls));
    await b.onMessage(msg({ author: STRANGER, content: `<@${BOT}> hi` }, calls));
    assert.equal(queue.size, 0);
    silent(calls);
  });

  test("bot / system / webhook / own messages in the channel are ignored", async () => {
    const { b, calls, queue } = await makeBot();
    await b.onMessage(msg({ author: OWNER, bot: true, content: "https://bunkr.cr/f/abcdef12" }, calls));
    await b.onMessage(msg({ system: true, content: "https://bunkr.cr/f/abcdef12" }, calls));
    await b.onMessage(msg({ webhook: true, content: "https://bunkr.cr/f/abcdef12" }, calls));
    await b.onMessage(msg({ author: BOT, content: "https://bunkr.cr/f/abcdef12" }, calls));
    assert.equal(queue.size, 0);
    silent(calls);
  });

  test("owner messages in a thread under the channel are ignored entirely", async () => {
    const { b, calls, queue } = await makeBot();
    const threadId = "100000000000000555";
    await b.onMessage(msg({ thread: true, channel: threadId, content: "https://bunkr.cr/f/abcdef12" }, calls));
    await b.onMessage(msg({ thread: true, channel: threadId, content: `<@${BOT}> hi` }, calls));
    assert.equal(queue.size, 0);
    silent(calls);
  });

  test("other channels and their threads are ignored", async () => {
    const { b, calls, queue } = await makeBot();
    await b.onMessage(msg({ channel: OTHER, content: "https://bunkr.cr/f/abcdef12" }, calls));
    await b.onMessage(msg({ thread: true, parent: OTHER, channel: "100000000000000556", content: "https://bunkr.cr/f/abcdef12" }, calls));
    assert.equal(queue.size, 0);
    silent(calls);
  });

  test("no client user yet (not logged in) → nothing happens", async () => {
    const { b, calls, queue } = await makeBot();
    b.client.user = null;
    await b.onMessage(msg({ content: "https://bunkr.cr/f/abcdef12" }, calls));
    assert.equal(queue.size, 0);
    silent(calls);
  });

  test("queueing fails (shutting down / disk) → ❌ BK_INTERNAL, no 📥", async () => {
    const { b, calls, queue } = await makeBot();
    await queue.stop();
    await b.onMessage(msg({ content: "https://bunkr.cr/f/abcdef12" }, calls));
    assert.deepEqual(calls.reacts, []);
    assert.equal(calls.replies.length, 1);
    assert.match(calls.replies[0]!.content, /^❌ BK_INTERNAL: /);
  });

  test("an ❌ reply that fails with a permission error → hint logged, ⚠️ reaction", async () => {
    const { b, calls } = await makeBot();
    await b.onMessage(msg({ content: "https://bunkr.cr/a/x", replyError: 50013 }, calls));
    assert.ok(calls.logs.some((l) => l.includes("(50013)") && l.includes("View Channel, Read Message History, Send Messages, Add Reactions")), calls.logs.join("\n"));
    assert.deepEqual(calls.reacts, [{ id: MSG, emoji: "⚠️" }]);
  });
});

// ------------------------------------------------------------------ results → replies

function fakeChannel(messages: Map<string, Any>, calls: Calls, opts: { fetchError?: number; failTimes?: { n: number; code?: number } } = {}): Any {
  return {
    isTextBased: () => true,
    isThread: () => false,
    isDMBased: () => false,
    messages: {
      fetch: async ({ message }: { message: string }) => {
        if (opts.fetchError) throw Object.assign(new Error("discord"), { code: opts.fetchError });
        if (opts.failTimes && opts.failTimes.n > 0) {
          opts.failTimes.n--;
          throw Object.assign(new Error("discord 500"), { code: opts.failTimes.code ?? 0 });
        }
        const m = messages.get(message);
        if (!m) throw Object.assign(new Error("Unknown Message"), { code: 10008 });
        return m;
      },
    },
    send: async (r: Any) => {
      calls.sends.push({ content: r.content, allowedMentions: r.allowedMentions });
      return {};
    },
  };
}

describe("formatResult", () => {
  test("reply formats", () => {
    assert.equal(formatResult({ status: "ok", file: "clip.mp4", bytes: 1234765580, seconds: 312 }, undefined, "Videos"), "✅ **clip.mp4**: 1.15 GiB in 5m12s → Videos/");
    assert.equal(formatResult({ status: "duplicate", file: "clip.mp4" }, undefined, "Media/Bunkr"), "✅ already in Media/Bunkr/ as **clip.mp4**");
    assert.equal(formatResult({ status: "error", code: "BK_HTTP", message: "the Bunkr page returned HTTP 503" }, "link 2", "Videos"), "❌ BK_HTTP: the Bunkr page returned HTTP 503 (link 2)");
  });
  test("default text, unknown code, markdown + URL + mention scrubbing", () => {
    assert.match(formatResult({ status: "error", code: "BK_TYPE" }, "link 2", "Videos"), /^❌ BK_TYPE: that file isn't an allowed video.* \(link 2\)$/);
    assert.match(formatResult({ status: "error", code: "BK_NCAUTH" }, undefined, "Videos"), /^❌ BK_NCAUTH: .*app password/);
    assert.match(formatResult({ status: "error", code: "lol<@1>" as Any }, undefined, "Videos"), /^❌ BK_INTERNAL: /);
    const e = formatResult({ status: "error", code: "BK_SIGN", message: "failed https://sign.example/s?path=x&token=abc @everyone\nline2" }, undefined, "Videos");
    assert.doesNotMatch(e, /https?:|token=|\n|@everyone/);
    const f = formatResult({ status: "ok", file: "[Sample] a_b*c <@123>.mp4", bytes: 5 * 1024 * 1024, seconds: 42 }, undefined, "Videos");
    assert.equal(f, "✅ **\\[Sample\\] a\\_b\\*c <\u200b@123>.mp4**: 5.0 MiB in 42s → Videos/");
  });
  test("helpers", () => {
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(2048), "2 KiB");
    assert.equal(formatDuration(0), "0s");
    assert.equal(formatDuration(3725), "1h02m");
    assert.equal(escapeMd("a*b"), "a\\*b");
    assert.equal(cleanText("x".repeat(10), 5), "xxxx…");
  });
});

describe("processJob → replies", () => {
  test("ok → ✅ reply to the origin (mentions off), marked replied", async () => {
    const { b, calls, state } = await makeBot();
    const origin = msg({}, calls);
    b.client.channels = { fetch: async (id: string) => (id === CHANNEL ? fakeChannel(new Map([[MSG, origin]]), calls) : null) };
    await b.processJob(qjob(`${MSG}-1`), new AbortController().signal);
    assert.deepEqual(calls.runs, [`${MSG}-1`]);
    assert.deepEqual(
      calls.replies.map((r) => r.content),
      ["✅ **clip.mp4**: 1.15 GiB in 5m12s → Videos/"],
    );
    assert.deepEqual(calls.replies[0]!.allowedMentions, { parse: [], repliedUser: false });
    assert.equal(state.isReplied(`${MSG}-1`), true);
  });

  test("labels: (link 1) while a sibling is queued, (link 2) for the second", async () => {
    const { b, calls, queue } = await makeBot({
      result: async (j) => (j.id.endsWith("-1") ? { status: "duplicate", file: "a.mp4" } : { status: "error", code: "BK_PARSE", message: "file not found on Bunkr (HTTP 404)" }),
    });
    const origin = msg({}, calls);
    b.client.channels = { fetch: async () => fakeChannel(new Map([[MSG, origin]]), calls) };
    await b.onMessage(msg({ content: "https://bunkr.cr/f/aaaaaa1 https://bunkr.cr/f/bbbbbb2" }, calls));
    b.startRunner();
    await queue.idle();
    await queue.stop();
    assert.deepEqual(
      calls.replies.map((r) => r.content),
      ["✅ already in Videos/ as **a.mp4** (link 1)", "❌ BK_PARSE: file not found on Bunkr (HTTP 404) (link 2)"],
    );
    assert.deepEqual(calls.runs, [`${MSG}-1`, `${MSG}-2`]);
    assert.equal(queue.size, 0);
  });

  test("NEXTCLOUD_FOLDER is used in ✅ replies", async () => {
    const { b, calls } = await makeBot({ env: { NEXTCLOUD_FOLDER: "Media/Clips/" }, result: async () => ({ status: "duplicate", file: "x.mp4" }) });
    const origin = msg({}, calls);
    b.client.channels = { fetch: async () => fakeChannel(new Map([[MSG, origin]]), calls) };
    await b.processJob(qjob(`${MSG}-1`), new AbortController().signal);
    assert.deepEqual(calls.replies.map((r) => r.content), ["✅ already in Media/Clips/ as **x.mp4**"]);
  });

  test("origin message deleted → posted in the channel instead", async () => {
    const { b, calls, state } = await makeBot({ result: async () => ({ status: "duplicate", file: "x.mp4" }) });
    b.client.channels = { fetch: async () => fakeChannel(new Map(), calls) };
    await b.processJob(qjob(`${MSG}-1`), new AbortController().signal);
    assert.equal(calls.sends.length, 1);
    assert.equal(calls.sends[0]!.content, "✅ already in Videos/ as **x.mp4** · (original message was deleted)");
    assert.deepEqual(calls.sends[0]!.allowedMentions, { parse: [] });
    assert.equal(state.isReplied(`${MSG}-1`), true);
  });

  test("channel gone (10003) → not delivered, no retries, still marked replied", async () => {
    const { b, calls, state } = await makeBot();
    b.client.channels = {
      fetch: async () => {
        throw Object.assign(new Error("Unknown Channel"), { code: 10003 });
      },
    };
    await b.processJob(qjob(`${MSG}-1`), new AbortController().signal);
    assert.deepEqual(calls.replies, []);
    assert.deepEqual(calls.sleeps, []);
    assert.equal(state.isReplied(`${MSG}-1`), true);
  });

  test("transient Discord errors → retried with backoff, then delivered", async () => {
    const { b, calls } = await makeBot();
    const origin = msg({}, calls);
    const ch = fakeChannel(new Map([[MSG, origin]]), calls, { failTimes: { n: 2 } });
    b.client.channels = { fetch: async () => ch };
    await b.processJob(qjob(`${MSG}-1`), new AbortController().signal);
    assert.equal(calls.replies.length, 1);
    assert.deepEqual(calls.sleeps, [REPLY_BACKOFF_MS[0], REPLY_BACKOFF_MS[1]]);
  });

  for (const code of [50001, 50013]) {
    test(`missing permission (${code}) → hint logged, 3 retries, then given up (job still finished)`, async () => {
      const { b, calls, state } = await makeBot();
      const origin = msg({}, calls);
      b.client.channels = { fetch: async () => fakeChannel(new Map([[MSG, origin]]), calls, { fetchError: code }) };
      await b.processJob(qjob(`${MSG}-1`), new AbortController().signal);
      assert.ok(calls.logs.some((l) => l.includes(`(${code})`) && /View Channel, Read Message History, Send Messages, Add Reactions/.test(l)), calls.logs.join("\n"));
      assert.ok(calls.logs.some((l) => /giving up on the reply after 4 attempts/.test(l)));
      assert.deepEqual(calls.sleeps, [...REPLY_BACKOFF_MS]);
      assert.deepEqual(calls.replies, []);
      assert.equal(state.isReplied(`${MSG}-1`), true);
    });
  }

  test("already replied before a restart → not run again, no second reply", async () => {
    const { b, calls, state } = await makeBot();
    await state.markReplied(`${MSG}-1`);
    b.client.channels = { fetch: async () => fakeChannel(new Map([[MSG, msg({}, calls)]]), calls) };
    await b.processJob(qjob(`${MSG}-1`), new AbortController().signal);
    assert.deepEqual(calls.runs, []);
    assert.deepEqual(calls.replies, []);
  });

  test(`a job started more than ${MAX_JOB_RUNS} times → ❌ BK_INTERNAL without running it`, async () => {
    const { b, calls } = await makeBot();
    b.client.channels = { fetch: async () => fakeChannel(new Map([[MSG, msg({}, calls)]]), calls) };
    await b.processJob(qjob(`${MSG}-1`, { attempts: MAX_JOB_RUNS + 1 }), new AbortController().signal);
    assert.deepEqual(calls.runs, []);
    assert.match(calls.replies[0]!.content, /^❌ BK_INTERNAL: .*restarts/);
  });

  test("shutdown mid-job → JobAbortedError propagates, nothing replied, job stays queued", async () => {
    const { b, calls, state, queue } = await makeBot({
      result: (_j, signal) =>
        new Promise((_, rej) => {
          signal.addEventListener("abort", () => rej(new JobAbortedError()));
        }),
    });
    b.client.channels = { fetch: async () => fakeChannel(new Map([[MSG, msg({}, calls)]]), calls) };
    let destroyed = false;
    b.client.destroy = async () => {
      destroyed = true;
    };
    await b.onMessage(msg({ content: "https://bunkr.cr/f/abcdef12" }, calls));
    b.startRunner();
    while (!queue.running) await new Promise((r) => setTimeout(r, 2));
    await b.stop(1000);
    assert.equal(destroyed, true);
    assert.deepEqual(calls.replies, []);
    assert.equal(state.isReplied(`${MSG}-1`), false);
    assert.deepEqual(
      queue.list().map((j) => [j.id, j.attempts]),
      [[`${MSG}-1`, 1]],
    );
  });
});
