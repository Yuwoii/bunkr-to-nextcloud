// Inbox writer, routing guard, result parsing/formatting and ResultWatcher (src/bunkr/requests.ts).
// Temp dirs only; no Discord, no network.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  ResultWatcher,
  assertInboxWritable,
  formatBytes,
  formatDuration,
  formatResult,
  isBunkrMessage,
  makeInboxJob,
  parseResult,
  snowflakeTime,
  writeInboxJob,
  type BunkrResult,
  type DeliverOutcome,
} from "../src/bunkr/requests.js";

const OWNER = "100000000000000001";
const CH = "100000000000000042";
let root: string;
let k = 0;
before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "bunkr-req-"));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});
const fresh = async (name: string) => {
  const d = path.join(root, `${name}-${++k}`);
  await mkdir(d, { recursive: true });
  return d;
};

/** A snowflake for a given time (ms). */
const snow = (ms: number, inc = 0) => String(((BigInt(ms) - 1420070400000n) << 22n) + BigInt(inc));
const NOW = Date.parse("2026-12-02T22:40:00.000Z");

describe("isBunkrMessage", () => {
  const base = { authorId: OWNER, channelId: CH, isThread: false, bot: false, system: false, webhookId: null };
  const cfg = { ownerId: OWNER, channelId: CH };
  test("owner top-level human message in the channel", () => assert.equal(isBunkrMessage(base, cfg), true));
  test("refusals", () => {
    assert.equal(isBunkrMessage({ ...base, authorId: "1111111111111111111" }, cfg), false);
    assert.equal(isBunkrMessage({ ...base, isThread: true }, cfg), false);
    assert.equal(isBunkrMessage({ ...base, bot: true }, cfg), false);
    assert.equal(isBunkrMessage({ ...base, system: true }, cfg), false);
    assert.equal(isBunkrMessage({ ...base, webhookId: "1" }, cfg), false);
    assert.equal(isBunkrMessage({ ...base, channelId: "1280000000000000009" }, cfg), false);
    assert.equal(isBunkrMessage(base, { ...cfg, channelId: "" }), false);
    assert.equal(isBunkrMessage(base, { ...cfg, ownerId: "" }), false);
  });
});

describe("inbox writer", () => {
  const mk = (n = 1) => makeInboxJob({ messageId: snow(NOW), channelId: CH, n, url: "https://bunkr.cr/f/AbCdEf123456", slug: "AbCdEf123456", createdAt: new Date(NOW) });

  test("contract shape", () => {
    const j = mk(2);
    assert.deepEqual(Object.keys(j), ["v", "id", "url", "slug", "channelId", "messageId", "createdAt"]);
    assert.equal(j.v, 1);
    assert.equal(j.id, `${snow(NOW)}-2`);
    assert.equal(j.createdAt, "2026-12-02T22:40:00.000Z");
  });
  test("makeInboxJob refuses bad input", () => {
    const o = { messageId: snow(NOW), channelId: CH, n: 1, url: "https://bunkr.cr/f/AbCdEf123456", slug: "AbCdEf123456", createdAt: new Date(NOW) };
    assert.throws(() => makeInboxJob({ ...o, n: 6 }));
    assert.throws(() => makeInboxJob({ ...o, messageId: "../../x" }));
    assert.throws(() => makeInboxJob({ ...o, slug: "../x" }));
    assert.throws(() => makeInboxJob({ ...o, url: "https://bunkr.cr/a/x" }));
    assert.throws(() => makeInboxJob({ ...o, url: "http://bunkr.cr/f/AbCdEf123456" }));
    assert.throws(() => makeInboxJob({ ...o, channelId: "x" }));
    assert.throws(() => makeInboxJob({ ...o, createdAt: new Date("nope") }));
  });
  test("atomic write, 0644, no tmp left, never overwrites", async () => {
    const dir = await fresh("inbox");
    const j = mk();
    assert.equal(await writeInboxJob(dir, j), "written");
    assert.deepEqual(await readdir(dir), [`${j.id}.json`]);
    const st = await stat(path.join(dir, `${j.id}.json`));
    assert.equal(st.mode & 0o777, 0o644);
    assert.deepEqual(JSON.parse(await readFile(path.join(dir, `${j.id}.json`), "utf8")), j);
    await writeFile(path.join(dir, `${j.id}.json`), "keep");
    assert.equal(await writeInboxJob(dir, j), "exists");
    assert.equal(await readFile(path.join(dir, `${j.id}.json`), "utf8"), "keep");
  });
  test("stale tmp from a crash is replaced", async () => {
    const dir = await fresh("inbox");
    const j = mk();
    await writeFile(path.join(dir, `.${j.id}.json.tmp`), "half");
    assert.equal(await writeInboxJob(dir, j), "written");
    assert.deepEqual(await readdir(dir), [`${j.id}.json`]);
  });
  test("missing / read-only inbox → throws (assertInboxWritable never creates it)", async () => {
    const missing = path.join(root, "nope", "inbox");
    await assert.rejects(assertInboxWritable(missing));
    await assert.rejects(stat(missing));
    if (process.getuid?.() !== 0) {
      const ro = await fresh("ro");
      await chmod(ro, 0o555);
      await assert.rejects(assertInboxWritable(ro));
      await assert.rejects(writeInboxJob(ro, mk()));
      await chmod(ro, 0o755);
    }
    const ok = await fresh("ok");
    await assertInboxWritable(ok);
    assert.deepEqual(await readdir(ok), []);
  });
});

describe("parseResult", () => {
  const id = `${snow(NOW)}-1`;
  test("ok / duplicate / error", () => {
    assert.equal(parseResult(JSON.stringify({ v: 1, id, status: "ok", file: "a.mp4", bytes: 10, seconds: 2 }), id).status, "ok");
    assert.equal(parseResult(JSON.stringify({ v: 1, id, status: "duplicate", file: "a.mp4" }), id).file, "a.mp4");
    assert.equal(parseResult(JSON.stringify({ v: 1, id, status: "error", code: "BK_HTTP", message: "x" }), id).code, "BK_HTTP");
  });
  test("refusals", () => {
    assert.throws(() => parseResult("{", id));
    assert.throws(() => parseResult(JSON.stringify({ v: 2, id, status: "ok", file: "a" }), id));
    assert.throws(() => parseResult(JSON.stringify({ v: 1, id: `${snow(NOW)}-2`, status: "ok", file: "a" }), id));
    assert.throws(() => parseResult(JSON.stringify({ v: 1, id, status: "weird" }), id));
    assert.throws(() => parseResult(JSON.stringify({ v: 1, id, status: "ok" }), id));
    assert.throws(() => parseResult("[]", id));
  });
});

describe("formatResult", () => {
  const id = `${snow(NOW)}-1`;
  test("handoff formats", () => {
    assert.equal(formatResult({ v: 1, id, status: "ok", file: "clip.mp4", bytes: 1234765580, seconds: 312 }), "✅ **clip.mp4**: 1.15 GiB in 5m12s → Videos/");
    assert.equal(formatResult({ v: 1, id, status: "duplicate", file: "clip.mp4" }), "✅ already in Videos/ as **clip.mp4**");
    assert.equal(
      formatResult({ v: 1, id, status: "error", code: "BK_HTTP", message: "Bunkr's CDN kept refusing the download (403). Try again later." }),
      "❌ BK_HTTP: Bunkr's CDN kept refusing the download (403). Try again later.",
    );
  });
  test("label, default text, unknown code, markdown + URL + mention scrubbing", () => {
    assert.match(formatResult({ v: 1, id, status: "error", code: "BK_TYPE" }, "link 2"), /^❌ BK_TYPE: that file isn't an allowed video.* \(link 2\)$/);
    assert.match(formatResult({ v: 1, id, status: "error", code: "lol<@1>" }), /^❌ BK_INTERNAL: /);
    const e = formatResult({ v: 1, id, status: "error", code: "BK_SIGN", message: "failed https://glb-apisign.cdn.cr/sign?path=x&token=abc @everyone\nline2" });
    assert.doesNotMatch(e, /https?:|token=|\n|@everyone/);
    const f = formatResult({ v: 1, id, status: "ok", file: "[Sample] a_b*c <@123>.mp4", bytes: 5 * 1024 * 1024, seconds: 42 });
    assert.equal(f, "✅ **\\[Sample\\] a\\_b\\*c <​@123>.mp4**: 5.0 MiB in 42s → Videos/");
  });
  test("bytes / duration helpers", () => {
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(2048), "2 KiB");
    assert.equal(formatDuration(0), "0s");
    assert.equal(formatDuration(3725), "1h02m");
  });
});

// ------------------------------------------------------------------ ResultWatcher

async function writeResult(dir: string, r: BunkrResult) {
  await writeFile(path.join(dir, `${r.id}.json`), JSON.stringify(r));
}

function watcher(resultsDir: string, dataDir: string, deliver: (r: BunkrResult) => Promise<DeliverOutcome>, now = () => NOW) {
  return new ResultWatcher({ resultsDir, stateDir: dataDir, deliver, now, pollMs: 60_000, log: () => {} });
}

describe("ResultWatcher", () => {
  test("restart replay: replies to unreplied results only, oldest first, persisted once each", async () => {
    const results = await fresh("results");
    const data = await fresh("data");
    const a = `${snow(NOW - 60_000)}-1`;
    const b = `${snow(NOW - 30_000)}-1`;
    const c = `${snow(NOW - 10_000)}-2`;
    for (const id of [c, a, b]) await writeResult(results, { v: 1, id, status: "ok", file: `${id}.mp4`, bytes: 1, seconds: 1 });
    // a was replied before the "restart"
    await writeFile(path.join(data, "replied.json"), JSON.stringify({ v: 1, replied: { [a]: { at: new Date(NOW).toISOString(), outcome: "sent" } } }));
    const got: string[] = [];
    const w = watcher(results, data, async (r) => (got.push(r.id), "sent"));
    await w.start();
    await w.stop();
    assert.deepEqual(got, [b, c]);
    const st = JSON.parse(await readFile(path.join(data, "replied.json"), "utf8"));
    assert.deepEqual(Object.keys(st.replied).sort(), [a, b, c].sort());
    // a second "restart" replies to nothing
    const again: string[] = [];
    const w2 = watcher(results, data, async (r) => (again.push(r.id), "sent"));
    await w2.start();
    await w2.stop();
    assert.deepEqual(again, []);
  });

  test("new results are picked up on the next scan; temp/dot/invalid names ignored", async () => {
    const results = await fresh("results");
    const data = await fresh("data");
    const got: string[] = [];
    const w = watcher(results, data, async (r) => (got.push(r.id), "sent"));
    await w.start();
    const id = `${snow(NOW)}-1`;
    await writeFile(path.join(results, `.${id}.json.tmp`), "{");
    await writeFile(path.join(results, "junk.json"), "{}");
    await writeResult(results, { v: 1, id, status: "error", code: "BK_PARSE" });
    await w.scan();
    await w.stop();
    assert.deepEqual(got, [id]);
  });

  test("retry is retried, gone is recorded, invalid file is skipped (not recorded)", async () => {
    const results = await fresh("results");
    const data = await fresh("data");
    const r1 = `${snow(NOW - 3000)}-1`;
    const r2 = `${snow(NOW - 2000)}-1`;
    const bad = `${snow(NOW - 1000)}-1`;
    await writeResult(results, { v: 1, id: r1, status: "ok", file: "x.mp4" });
    await writeResult(results, { v: 1, id: r2, status: "ok", file: "y.mp4" });
    await writeFile(path.join(results, `${bad}.json`), "not json");
    let calls = 0;
    const w = watcher(results, data, async (r) => {
      calls++;
      if (r.id === r1) return calls < 3 ? "retry" : "sent";
      return "gone";
    });
    await w.start();
    assert.equal(w.has(r1), false);
    assert.equal(w.has(r2), true);
    await w.scan();
    await w.scan();
    assert.equal(w.has(r1), true);
    assert.equal(w.has(bad), false);
    await w.stop();
  });

  test("deliver throwing counts as retry", async () => {
    const results = await fresh("results");
    const data = await fresh("data");
    const id = `${snow(NOW)}-1`;
    await writeResult(results, { v: 1, id, status: "ok", file: "x.mp4" });
    let n = 0;
    const w = watcher(results, data, async () => {
      if (++n === 1) throw new Error("discord 500");
      return "sent";
    });
    await w.start();
    assert.equal(w.has(id), false);
    await w.scan();
    assert.equal(w.has(id), true);
    await w.stop();
  });

  test("30-day retention: old entries pruned and old results ignored (no second reply)", async () => {
    const results = await fresh("results");
    const data = await fresh("data");
    const old = `${snow(NOW - 31 * 86400_000)}-1`;
    const recent = `${snow(NOW - 86400_000)}-1`;
    await writeResult(results, { v: 1, id: old, status: "ok", file: "o.mp4" });
    await writeResult(results, { v: 1, id: recent, status: "ok", file: "r.mp4" });
    await writeFile(
      path.join(data, "replied.json"),
      JSON.stringify({ v: 1, replied: { [old]: { at: "2026-10-01T00:00:00.000Z", outcome: "sent" }, [recent]: { at: "2026-12-01T00:00:00.000Z", outcome: "sent" } } }),
    );
    const got: string[] = [];
    const w = watcher(results, data, async (r) => (got.push(r.id), "sent"));
    await w.start();
    await w.stop();
    assert.deepEqual(got, []);
    const st = JSON.parse(await readFile(path.join(data, "replied.json"), "utf8"));
    assert.deepEqual(Object.keys(st.replied), [recent]);
  });

  test("corrupt replied file is moved aside and unreplied results are answered", async () => {
    const results = await fresh("results");
    const data = await fresh("data");
    const id = `${snow(NOW)}-1`;
    await writeResult(results, { v: 1, id, status: "ok", file: "x.mp4" });
    await writeFile(path.join(data, "replied.json"), "{{{");
    const got: string[] = [];
    const w = watcher(results, data, async (r) => (got.push(r.id), "sent"));
    await w.start();
    await w.stop();
    assert.deepEqual(got, [id]);
    assert.ok((await readdir(data)).some((n) => n.startsWith("replied.json.corrupt-")));
  });

  test("missing results dir: no crash, nothing delivered", async () => {
    const data = await fresh("data");
    const w = watcher(path.join(root, "no-results"), data, async () => "sent");
    await w.start();
    await w.stop();
  });

  test("a 'failed' entry is retried once after a restart; sent/gone are not", async () => {
    const results = await fresh("results");
    const data = await fresh("data");
    const f = `${snow(NOW - 3000)}-1`;
    const s = `${snow(NOW - 2000)}-1`;
    for (const id of [f, s]) await writeResult(results, { v: 1, id, status: "ok", file: `${id}.mp4` });
    const at = new Date(NOW).toISOString();
    await writeFile(path.join(data, "replied.json"), JSON.stringify({ v: 1, replied: { [f]: { at, outcome: "failed" }, [s]: { at, outcome: "sent" } } }));
    const got: string[] = [];
    const w = watcher(results, data, async (r) => (got.push(r.id), "sent"));
    await w.start();
    await w.stop();
    assert.deepEqual(got, [f]);
    const st = JSON.parse(await readFile(path.join(data, "replied.json"), "utf8"));
    assert.equal(st.replied[f].outcome, "sent");
  });

  test("inbox sweep: deletes only expired inbox files that have a result", async () => {
    const results = await fresh("results");
    const data = await fresh("data");
    const inbox = await fresh("inbox");
    const oldDone = `${snow(NOW - 31 * 86400_000)}-1`;
    const oldPending = `${snow(NOW - 31 * 86400_000)}-2`;
    const recentDone = `${snow(NOW - 86400_000)}-1`;
    for (const id of [oldDone, oldPending, recentDone]) await writeFile(path.join(inbox, `${id}.json`), "{}");
    await writeFile(path.join(inbox, "notes.json"), "{}");
    await writeResult(results, { v: 1, id: oldDone, status: "ok", file: "o.mp4" });
    await writeResult(results, { v: 1, id: recentDone, status: "ok", file: "r.mp4" });
    const w = new ResultWatcher({ resultsDir: results, stateDir: data, inboxDir: inbox, deliver: async () => "sent", now: () => NOW, pollMs: 60_000, log: () => {} });
    await w.start();
    await w.stop();
    assert.deepEqual((await readdir(inbox)).sort(), [`${oldPending}.json`, `${recentDone}.json`, "notes.json"].sort());
  });

  test("snowflakeTime round-trips", () => {
    assert.equal(snowflakeTime(snow(NOW)), NOW);
  });
});

describe("formatResult destination label", () => {
  const id = `${snow(NOW)}-1`;
  test("custom label", () => {
    assert.equal(formatResult({ v: 1, id, status: "ok", file: "a.mp4", bytes: 2048, seconds: 1 }, undefined, "Media/Clips"), "✅ **a.mp4**: 2 KiB in 1s → Media/Clips/");
    assert.equal(formatResult({ v: 1, id, status: "duplicate", file: "a.mp4" }, "link 2", "Movies"), "✅ already in Movies/ as **a.mp4** (link 2)");
  });
});
