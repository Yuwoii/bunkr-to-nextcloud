// DATA_DIR handling (src/queue.ts): persistent FIFO queue + single runner, state.json, lock, staging, heartbeat.
// Temp dirs only.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  JobAbortedError,
  JobQueue,
  HEARTBEAT_MS,
  LOCK_STALE_MS,
  LockedError,
  STATE_REPLIED_RETENTION_MS,
  StateStore,
  acquireLock,
  importV1State,
  startHeartbeat,
  wipeStaging,
  writeJsonAtomic,
  type QueueJob,
} from "../../src/queue.js";
import type { Logger } from "../../src/log.js";

let root: string;
let k = 0;
before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "b2n-queue-"));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});
const fresh = async () => {
  const d = path.join(root, `d-${++k}`);
  await mkdir(d, { recursive: true });
  return d;
};
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

const job = (i: number, over: Partial<QueueJob> = {}) => ({
  id: `10000000000000000${i}-1`,
  url: `https://bunkr.cr/f/slug${i}abcd`,
  slug: `slug${i}abcd`,
  channelId: "100000000000000042",
  messageId: `10000000000000000${i}`,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const readQueue = async (dir: string) => JSON.parse(await readFile(path.join(dir, "queue.json"), "utf8"));

describe("writeJsonAtomic", () => {
  test("writes via .<name>.tmp + rename; no tmp left", async () => {
    const d = await fresh();
    await writeJsonAtomic(path.join(d, "x.json"), { a: 1 });
    assert.deepEqual(await readdir(d), ["x.json"]);
    assert.deepEqual(JSON.parse(await readFile(path.join(d, "x.json"), "utf8")), { a: 1 });
  });
});

describe("JobQueue", () => {
  test("add persists {v:2, jobs:[…]} with attempts 0; duplicate ids are not added twice", async () => {
    const d = await fresh();
    const q = new JobQueue(d, { log: quiet });
    await q.load();
    assert.equal(await q.add(job(1)), "added");
    assert.equal(await q.add(job(1)), "exists");
    assert.equal(await q.add(job(2)), "added");
    const f = await readQueue(d);
    assert.equal(f.v, 2);
    assert.deepEqual(
      f.jobs.map((j: QueueJob) => [j.id, j.attempts]),
      [
        [job(1).id, 0],
        [job(2).id, 0],
      ],
    );
    assert.deepEqual(Object.keys(f.jobs[0]).sort(), ["attempts", "channelId", "createdAt", "id", "messageId", "slug", "url"]);
  });

  test("invalid jobs are refused", async () => {
    const q = new JobQueue(await fresh(), { log: quiet });
    await assert.rejects(q.add(job(1, { slug: "../x" })));
    assert.equal(q.size, 0);
  });

  test("runs FIFO, one at a time, removes finished jobs, increments attempts before running", async () => {
    const d = await fresh();
    const q = new JobQueue(d, { log: quiet });
    await q.load();
    const seen: string[] = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    q.start(async (j) => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      assert.equal(j.attempts, 1);
      const persisted = await readQueue(d);
      assert.equal(persisted.jobs[0].attempts, 1);
      await new Promise((r) => setTimeout(r, 5));
      seen.push(j.id);
      concurrent--;
    });
    await q.add(job(1));
    await q.add(job(2));
    await q.add(job(3));
    await q.idle();
    await q.stop();
    assert.deepEqual(seen, [job(1).id, job(2).id, job(3).id]);
    assert.equal(maxConcurrent, 1);
    assert.deepEqual((await readQueue(d)).jobs, []);
  });

  test("a processor error is logged and the job removed (no hot loop)", async () => {
    const d = await fresh();
    const errors: string[] = [];
    const q = new JobQueue(d, { log: { ...quiet, error: (...a: unknown[]) => void errors.push(a.join(" ")) } });
    q.start(async () => {
      throw new Error("bug");
    });
    await q.add(job(1));
    await q.idle();
    await q.stop();
    assert.equal(q.size, 0);
    assert.match(errors.join("\n"), /processor failed: bug/);
  });

  test("stop() aborts the running job, which stays queued; restart re-runs it first (pending order kept)", async () => {
    const d = await fresh();
    const q = new JobQueue(d, { log: quiet });
    await q.add(job(1));
    await q.add(job(2));
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    q.start(
      (j, signal) =>
        new Promise<void>((_, rej) => {
          started();
          signal.addEventListener("abort", () => rej(new JobAbortedError()));
        }),
    );
    await running;
    assert.equal(q.running?.id, job(1).id);
    await q.stop();
    await assert.rejects(q.add(job(3)), /shutting down/);
    const f = await readQueue(d);
    assert.deepEqual(
      f.jobs.map((j: QueueJob) => [j.id, j.attempts]),
      [
        [job(1).id, 1],
        [job(2).id, 0],
      ],
    );
    // "restart"
    const q2 = new JobQueue(d, { log: quiet });
    await q2.load();
    const seen: [string, number][] = [];
    q2.start(async (j) => void seen.push([j.id, j.attempts]));
    await q2.idle();
    await q2.stop();
    assert.deepEqual(seen, [
      [job(1).id, 2],
      [job(2).id, 1],
    ]);
  });

  test("an abort that surfaces as another error still keeps the job", async () => {
    const d = await fresh();
    const q = new JobQueue(d, { log: quiet });
    await q.add(job(1));
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    q.start(
      (_j, signal) =>
        new Promise<void>((_, rej) => {
          started();
          signal.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
        }),
    );
    await running;
    await q.stop();
    assert.equal((await readQueue(d)).jobs.length, 1);
  });

  test("stop() gives up waiting after the grace period when a processor ignores the abort", async () => {
    const d = await fresh();
    const q = new JobQueue(d, { log: quiet });
    await q.add(job(1));
    q.start(() => new Promise<void>(() => {}));
    await new Promise((r) => setTimeout(r, 10));
    const t0 = Date.now();
    await q.stop(50);
    assert.ok(Date.now() - t0 < 1000);
    assert.equal((await readQueue(d)).jobs.length, 1);
  });

  test("corrupt queue.json is moved aside; invalid entries dropped", async () => {
    const d = await fresh();
    await writeFile(path.join(d, "queue.json"), "{nope");
    const q = new JobQueue(d, { log: quiet });
    await q.load();
    assert.equal(q.size, 0);
    assert.ok((await readdir(d)).some((n) => n.startsWith("queue.json.corrupt-")));
    await writeFile(path.join(d, "queue.json"), JSON.stringify({ v: 2, jobs: [{ ...job(1), attempts: 0 }, { id: "x" }, { ...job(1), attempts: 3 }, { ...job(2), attempts: 1 }] }));
    await q.load();
    assert.deepEqual(
      q.list().map((j) => j.id),
      [job(1).id, job(2).id],
    );
  });
});

describe("StateStore", () => {
  const NOW = Date.parse("2026-06-01T00:00:00.000Z");

  test("slugs + replied persisted as {v:2, slugs, replied}", async () => {
    const d = await fresh();
    const s = new StateStore(d, { now: () => NOW, log: quiet });
    await s.load();
    assert.equal(s.getSlug("abcdef12"), undefined);
    await s.setSlug("abcdef12", "Videos/a.mp4");
    await s.markReplied("100000000000000001-1");
    const f = JSON.parse(await readFile(path.join(d, "state.json"), "utf8"));
    assert.deepEqual(f, { v: 2, slugs: { abcdef12: "Videos/a.mp4" }, replied: { "100000000000000001-1": new Date(NOW).toISOString() } });
    const s2 = new StateStore(d, { now: () => NOW, log: quiet });
    await s2.load();
    assert.equal(s2.getSlug("abcdef12"), "Videos/a.mp4");
    assert.equal(s2.isReplied("100000000000000001-1"), true);
    await s2.deleteSlug("abcdef12");
    assert.equal(s2.getSlug("abcdef12"), undefined);
    assert.deepEqual(await readdir(d), ["state.json"]);
  });

  test("replied entries older than 90 days are pruned on load", async () => {
    const d = await fresh();
    const old = new Date(NOW - STATE_REPLIED_RETENTION_MS - 1000).toISOString();
    const recent = new Date(NOW - 1000).toISOString();
    await writeFile(path.join(d, "state.json"), JSON.stringify({ v: 2, slugs: { abcdef12: "V/a.mp4", "../bad": "x" }, replied: { a: old, b: recent, c: "nope" } }));
    const s = new StateStore(d, { now: () => NOW, log: quiet });
    await s.load();
    assert.equal(s.isReplied("a"), false);
    assert.equal(s.isReplied("b"), true);
    assert.equal(s.isReplied("c"), false);
    assert.deepEqual(s.snapshot().slugs, { abcdef12: "V/a.mp4" });
    assert.deepEqual(Object.keys(JSON.parse(await readFile(path.join(d, "state.json"), "utf8")).replied), ["b"]);
  });

  test("corrupt state.json → moved aside, starts empty", async () => {
    const d = await fresh();
    await writeFile(path.join(d, "state.json"), "]]");
    const s = new StateStore(d, { log: quiet });
    await s.load();
    assert.deepEqual(s.snapshot(), { v: 2, slugs: {}, replied: {} });
    assert.ok((await readdir(d)).some((n) => n.startsWith("state.json.corrupt-")));
  });
});

describe("importV1State", () => {
  test("no import file → null, nothing written", async () => {
    const d = await fresh();
    const s = new StateStore(d, { log: quiet });
    await s.load();
    assert.equal(await importV1State(d, "Videos", s, quiet), null);
    assert.deepEqual(await readdir(d), []);
  });

  test("merges v1 slugs with the folder prefix once, keeps known ones, skips invalid, renames to .imported", async () => {
    const d = await fresh();
    const s = new StateStore(d, { log: quiet });
    await s.load();
    await s.setSlug("known1234", "Other/kept.mp4");
    const v1 = {
      v: 1,
      done: { "100000000000000001-1": { at: "2026-01-01T00:00:00.000Z", status: "ok" } },
      slugs: {
        abcdef12: "Sample clip.mp4",
        known1234: "would-overwrite.mp4",
        "../bad": "x.mp4",
        badname01: "sub/dir.mp4",
        badname02: "..",
        badname03: 42,
        ghijkl34: "Second (2).mkv",
      },
    };
    await writeFile(path.join(d, "import-v1-state.json"), JSON.stringify(v1));
    assert.equal(await importV1State(d, "Media/Bunkr", s, quiet), 2);
    assert.equal(s.getSlug("abcdef12"), "Media/Bunkr/Sample clip.mp4");
    assert.equal(s.getSlug("ghijkl34"), "Media/Bunkr/Second (2).mkv");
    assert.equal(s.getSlug("known1234"), "Other/kept.mp4");
    for (const bad of ["badname01", "badname02", "badname03"]) assert.equal(s.getSlug(bad), undefined);
    const files = (await readdir(d)).sort();
    assert.deepEqual(files, ["import-v1-state.json.imported", "state.json"]);
    const saved = JSON.parse(await readFile(path.join(d, "state.json"), "utf8"));
    assert.equal(saved.slugs.abcdef12, "Media/Bunkr/Sample clip.mp4");
    // second start: nothing to do
    assert.equal(await importV1State(d, "Media/Bunkr", s, quiet), null);
  });

  test("invalid JSON or no slugs object → left in place, nothing imported", async () => {
    const d = await fresh();
    const s = new StateStore(d, { log: quiet });
    await s.load();
    await writeFile(path.join(d, "import-v1-state.json"), "{nope");
    assert.equal(await importV1State(d, "Videos", s, quiet), null);
    await writeFile(path.join(d, "import-v1-state.json"), JSON.stringify({ slugs: ["a"] }));
    assert.equal(await importV1State(d, "Videos", s, quiet), null);
    assert.deepEqual(await readdir(d), ["import-v1-state.json"]);
    assert.deepEqual(s.snapshot().slugs, {});
  });

  test("unreadable import file → logged, not fatal", { skip: process.getuid?.() === 0 ? "root can read anything" : false }, async () => {
    const d = await fresh();
    const s = new StateStore(d, { log: quiet });
    await s.load();
    const f = path.join(d, "import-v1-state.json");
    await writeFile(f, JSON.stringify({ slugs: { abcdef12: "a.mp4" } }), { mode: 0o000 });
    const errors: string[] = [];
    assert.equal(await importV1State(d, "Videos", s, { ...quiet, error: (m: string) => errors.push(m) }), null);
    assert.equal(errors.length, 1);
    assert.deepEqual(s.snapshot().slugs, {});
  });
});

describe("lock", () => {
  test("second instance is refused while the first holds a fresh lock; release frees it", async () => {
    const d = await fresh();
    const a = await acquireLock(d, { host: "host-a", pid: 1 });
    await assert.rejects(acquireLock(d, { host: "host-b", pid: 1 }), LockedError);
    await a.release();
    const b = await acquireLock(d, { host: "host-b", pid: 1 });
    await b.release();
    assert.deepEqual(await readdir(d), []);
  });

  test("a lock not refreshed for LOCK_STALE_MS is taken over", async () => {
    const d = await fresh();
    await acquireLock(d, { host: "host-a", pid: 1 });
    const old = new Date(Date.now() - LOCK_STALE_MS - 5_000);
    await utimes(path.join(d, ".lock"), old, old);
    const b = await acquireLock(d, { host: "host-b", pid: 1 });
    assert.match(await readFile(path.join(d, ".lock"), "utf8"), /host-b/);
    await b.release();
  });

  test("same host + same pid with a fresh mtime (two containers sharing a hostname) → refused", async () => {
    const d = await fresh();
    const a = await acquireLock(d, { host: "host-a", pid: 1 });
    await assert.rejects(acquireLock(d, { host: "host-a", pid: 1 }), LockedError);
    assert.equal(await a.isOurs(), true);
    await a.release();
  });

  test("same host + same pid that missed a heartbeat = our own lock from a previous run → taken over", async () => {
    const d = await fresh();
    await acquireLock(d, { host: "host-a", pid: 1 });
    const old = new Date(Date.now() - HEARTBEAT_MS * 2);
    await utimes(path.join(d, ".lock"), old, old);
    const again = await acquireLock(d, { host: "host-a", pid: 1 });
    assert.equal(await again.isOurs(), true);
    await again.release();
    assert.deepEqual(await readdir(d), []);
  });

  test("three contenders for one stale lock: exactly one wins, no stray files", async () => {
    for (let round = 0; round < 20; round++) {
      const d = await fresh();
      await writeFile(path.join(d, ".lock"), JSON.stringify({ pid: 1, host: "gone", startedAt: "x" }));
      const old = new Date(Date.now() - LOCK_STALE_MS - 5_000);
      await utimes(path.join(d, ".lock"), old, old);
      const res = await Promise.allSettled([
        acquireLock(d, { host: "host-a", pid: 1 }),
        acquireLock(d, { host: "host-b", pid: 1 }),
        acquireLock(d, { host: "host-c", pid: 1 }),
      ]);
      const won = res.filter((r) => r.status === "fulfilled");
      assert.equal(won.length, 1, `round ${round}`);
      for (const r of res) if (r.status === "rejected") assert.ok(r.reason instanceof LockedError);
      const lock = (won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof acquireLock>>>).value;
      assert.equal(await lock.isOurs(), true);
      await lock.release();
      assert.deepEqual(await readdir(d), []);
    }
  });

  test("touch() refuses (and reports) a lock that was taken by someone else", async () => {
    const d = await fresh();
    const a = await acquireLock(d, { host: "host-a", pid: 1 });
    assert.equal(await a.touch(), true);
    await writeFile(path.join(d, ".lock"), "other");
    assert.equal(await a.touch(), false);
    const errors: string[] = [];
    const stop = startHeartbeat(d, a, 1000, { ...quiet, error: (...m: unknown[]) => errors.push(m.join(" ")) });
    await new Promise((r) => setTimeout(r, 30));
    stop();
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /another instance/);
  });

  test("same host, dead pid → taken over; same host, live pid → refused", async () => {
    const d = await fresh();
    await writeFile(path.join(d, ".lock"), JSON.stringify({ pid: 2 ** 22 + 12345, host: "host-a", startedAt: "x" }));
    const l = await acquireLock(d, { host: "host-a", pid: 7 });
    await l.release();
    await writeFile(path.join(d, ".lock"), JSON.stringify({ pid: process.pid, host: "host-a", startedAt: "x" }));
    await assert.rejects(acquireLock(d, { host: "host-a", pid: 7 }), LockedError);
  });

  test("release does not remove someone else's lock", async () => {
    const d = await fresh();
    const a = await acquireLock(d, { host: "host-a", pid: 1 });
    await writeFile(path.join(d, ".lock"), "other");
    await a.release();
    assert.equal(await readFile(path.join(d, ".lock"), "utf8"), "other");
  });
});

describe("staging + heartbeat", () => {
  test("wipeStaging removes leftovers and recreates the dir", async () => {
    const d = await fresh();
    await mkdir(path.join(d, "staging", "sub"), { recursive: true });
    await writeFile(path.join(d, "staging", "1-1.part"), "x");
    const s = await wipeStaging(d);
    assert.equal(s, path.join(d, "staging"));
    assert.deepEqual(await readdir(s), []);
  });

  test("heartbeat file is created and refreshed; the lock is refreshed too", async () => {
    const d = await fresh();
    const lock = await acquireLock(d, { host: "h", pid: 1 });
    const old = new Date(Date.now() - 600_000);
    await utimes(lock.file, old, old);
    const stop = startHeartbeat(d, lock, 20, quiet);
    await new Promise((r) => setTimeout(r, 30));
    const hb1 = (await stat(path.join(d, "heartbeat"))).mtimeMs;
    await utimes(path.join(d, "heartbeat"), old, old);
    await new Promise((r) => setTimeout(r, 60));
    stop();
    const hb2 = (await stat(path.join(d, "heartbeat"))).mtimeMs;
    assert.ok(Date.now() - hb1 < 5_000);
    assert.ok(hb2 > old.getTime() + 1000);
    assert.ok((await stat(lock.file)).mtimeMs > old.getTime() + 1000);
    await lock.release();
  });
});
