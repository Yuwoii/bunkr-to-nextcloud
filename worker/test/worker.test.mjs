// Worker loop tests: inbox -> result/rescan/state contract (s5), dedupe, invalid inbox files, startup cleanup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "../src/index.mjs";
import { startFake, fakeMp4, tempDirs, testCfg, noSleep, SLUG, FIXTURE_TITLE } from "./helpers.mjs";

const MSG = "100000000000000001";

async function setup(media = fakeMp4(50_000)) {
  const fake = await startFake({ media });
  const dirs = await tempDirs();
  const logs = [];
  const w = new Worker(testCfg(dirs), { sleep: noSleep, log: (m) => logs.push(m) });
  const writeJob = (n, extra = {}, slug = SLUG) =>
    writeFile(
      join(dirs.inbox, `${MSG}-${n}.json`),
      JSON.stringify({
        v: 1,
        id: `${MSG}-${n}`,
        url: `${fake.base}/f/${slug}`,
        slug,
        source: "test",
        messageId: MSG,
        createdAt: new Date(Date.UTC(2026, 11, 2, 22, 40, n)).toISOString(),
        ...extra,
      }),
    );
  const result = async (n) => JSON.parse(await readFile(join(dirs.results, `${MSG}-${n}.json`), "utf8"));
  const close = async () => {
    await fake.close();
    await dirs.cleanup();
  };
  return { fake, dirs, logs, w, writeJob, result, media, close };
}

test("worker: ok result, rescan trigger, state, then duplicate without network", async () => {
  const s = await setup();
  try {
    await s.w.init();
    await s.writeJob(1);
    assert.equal(await s.w.runOnce(), true);
    const r1 = await s.result(1);
    assert.equal(r1.v, 1);
    assert.equal(r1.id, `${MSG}-1`);
    assert.equal(r1.status, "ok");
    assert.equal(r1.file, FIXTURE_TITLE);
    assert.equal(r1.bytes, s.media.length);
    assert.equal(typeof r1.seconds, "number");
    assert.ok(!("code" in r1));
    assert.equal((await stat(join(s.dirs.results, `${MSG}-1.json`))).mode & 0o777, 0o644, "the job producer (another uid) reads results as other");
    assert.deepEqual(await readdir(s.dirs.rescan), [`${MSG}-1`]);
    const st = JSON.parse(await readFile(join(s.dirs.state, "state.json"), "utf8"));
    assert.equal(st.slugs[SLUG], FIXTURE_TITLE);
    assert.equal(st.done[`${MSG}-1`].status, "ok");
    assert.equal((await stat(join(s.dirs.dest, FIXTURE_TITLE))).mode & 0o777, 0o644);

    // Same slug again -> duplicate, no network
    const before = s.fake.requests.length;
    await s.writeJob(2);
    assert.equal(await s.w.runOnce(), true);
    const r2 = await s.result(2);
    assert.equal(r2.status, "duplicate");
    assert.equal(r2.file, FIXTURE_TITLE);
    assert.equal(r2.bytes, s.media.length);
    assert.equal(s.fake.requests.length, before);

    // Nothing left to do; results are written exactly once
    assert.equal(await s.w.runOnce(), false);
    assert.deepEqual((await readdir(s.dirs.results)).sort(), [`${MSG}-1.json`, `${MSG}-2.json`]);
  } finally {
    await s.close();
  }
});

test("worker: dedupe entry whose file was deleted -> download again", async () => {
  const s = await setup();
  try {
    await s.w.init();
    s.w.state.slugs[SLUG] = "gone.mp4";
    await s.writeJob(1);
    await s.w.runOnce();
    assert.equal((await s.result(1)).status, "ok");
  } finally {
    await s.close();
  }
});

test("worker: collision with an existing file -> ' (2)', original untouched", async () => {
  const s = await setup();
  try {
    await writeFile(join(s.dirs.dest, FIXTURE_TITLE), "existing");
    await s.w.init();
    await s.writeJob(1);
    await s.w.runOnce();
    const r = await s.result(1);
    assert.equal(r.file, FIXTURE_TITLE.replace(/\.mp4$/, " (2).mp4"));
    assert.equal(await readFile(join(s.dirs.dest, FIXTURE_TITLE), "utf8"), "existing");
  } finally {
    await s.close();
  }
});

test("worker: error result carries code + message, no rescan trigger", async () => {
  const s = await setup(Buffer.from("<html>not a video at all, sorry</html>"));
  try {
    await s.w.init();
    await s.writeJob(1);
    await s.w.runOnce();
    const r = await s.result(1);
    assert.equal(r.status, "error");
    assert.equal(r.code, "BK_TYPE");
    assert.ok(r.message && !/https?:/.test(r.message));
    assert.deepEqual(await readdir(s.dirs.rescan), []);
    assert.deepEqual(await readdir(s.dirs.dest), []);
  } finally {
    await s.close();
  }
});

test("worker: invalid inbox files", async () => {
  const s = await setup();
  try {
    await s.w.init();
    await writeFile(join(s.dirs.inbox, "junk.json"), "{}"); // bad id -> ignored
    await writeFile(join(s.dirs.inbox, `.${MSG}-1.json.tmp`), "{}"); // temp file -> ignored
    await writeFile(join(s.dirs.inbox, `${MSG}-1.json`), "{not json"); // valid id, bad JSON
    await s.writeJob(2, { v: 2 }); // wrong version
    await s.writeJob(3, { url: "https://evil.example/f/" + SLUG }); // host not allowed
    await s.writeJob(4, { padding: "x".repeat(5000) }); // > 4 KB
    await s.writeJob(5, { id: `${MSG}-4` }); // id mismatch
    for (let i = 0; i < 5; i++) assert.equal(await s.w.runOnce(), true);
    assert.equal(await s.w.runOnce(), false);
    for (const n of [1, 2, 3, 4, 5]) {
      const r = await s.result(n);
      assert.equal(r.status, "error");
      assert.equal(r.code, "BK_INTERNAL");
    }
    assert.equal(s.fake.requests.length, 0);
    assert.ok(!(await readdir(s.dirs.results)).includes("junk.json"));
  } finally {
    await s.close();
  }
});

test("worker: jobs run in createdAt order; existing results are skipped", async () => {
  const s = await setup();
  try {
    await s.w.init();
    await s.writeJob(2, { createdAt: "2026-12-02T22:40:00.000Z" }, "slugBBBBBB");
    await s.writeJob(1, { createdAt: "2026-12-02T22:41:00.000Z" }, "slugAAAAAA");
    await s.writeJob(3, { createdAt: "2026-12-02T22:39:00.000Z" }, "slugCCCCCC");
    await writeFile(join(s.dirs.results, `${MSG}-3.json`), JSON.stringify({ v: 1, id: `${MSG}-3`, status: "ok" }));
    // Fake page always reports jsSlug = SLUG, so these fail BK_PARSE (slug mismatch), fine for ordering.
    await s.w.runOnce();
    assert.deepEqual((await readdir(s.dirs.results)).sort(), [`${MSG}-2.json`, `${MSG}-3.json`]);
    await s.w.runOnce();
    assert.equal(await s.w.runOnce(), false);
    assert.equal(JSON.parse(await readFile(join(s.dirs.results, `${MSG}-3.json`), "utf8")).status, "ok"); // untouched
  } finally {
    await s.close();
  }
});

test("worker: rescan trigger failure still reports ok (the file is in place)", async () => {
  const s = await setup();
  try {
    s.w.cfg.rescanDir = join(s.dirs.root, "missing-rescan");
    await s.w.init();
    await s.writeJob(1);
    await s.w.runOnce();
    const r = await s.result(1);
    assert.equal(r.status, "ok");
    assert.equal(r.file, FIXTURE_TITLE);
    assert.ok(s.logs.some((l) => l.includes("rescan trigger failed")));
    assert.equal(s.w.state.slugs[SLUG], FIXTURE_TITLE);
  } finally {
    await s.close();
  }
});

test("worker: slug is in state.json before the .part link is dropped", async () => {
  const s = await setup();
  try {
    await s.w.init();
    const orig = s.w.saveState.bind(s.w);
    const snaps = [];
    s.w.saveState = async () => {
      snaps.push({ slug: s.w.state.slugs[SLUG], dest: (await readdir(s.dirs.dest)).sort() });
      return orig();
    };
    await s.writeJob(1);
    await s.w.runOnce();
    assert.ok(
      snaps.some((x) => x.slug === FIXTURE_TITLE && x.dest.includes(`.bunkr-${MSG}-1.part`) && x.dest.includes(FIXTURE_TITLE)),
      "slug recorded while part + final name both existed",
    );
  } finally {
    await s.close();
  }
});

test("worker: crash after link (part + final file, slug recorded) -> duplicate, one file, rescan triggered", async () => {
  const s = await setup();
  try {
    const { link } = await import("node:fs/promises");
    await writeFile(join(s.dirs.dest, FIXTURE_TITLE), s.media);
    await link(join(s.dirs.dest, FIXTURE_TITLE), join(s.dirs.dest, `.bunkr-${MSG}-1.part`));
    await writeFile(join(s.dirs.state, "state.json"), JSON.stringify({ v: 1, done: {}, slugs: { [SLUG]: FIXTURE_TITLE } }));
    await s.w.init();
    await s.writeJob(1);
    const before = s.fake.requests.length;
    await s.w.runOnce();
    const r = await s.result(1);
    assert.equal(r.status, "duplicate");
    assert.equal(s.fake.requests.length, before, "no network");
    assert.deepEqual(await readdir(s.dirs.dest), [FIXTURE_TITLE]);
    assert.deepEqual(await readdir(s.dirs.rescan), [`${MSG}-1`]);
  } finally {
    await s.close();
  }
});

test("worker: startup removes only its own leftover .part files and keeps state", async () => {
  const s = await setup();
  try {
    await writeFile(join(s.dirs.dest, `.bunkr-${MSG}-1.part`), "half");
    await writeFile(join(s.dirs.dest, "keep.mp4"), "x");
    await writeFile(join(s.dirs.dest, ".other.part"), "x");
    await writeFile(join(s.dirs.state, "state.json"), JSON.stringify({ v: 1, done: { [`${MSG}-9`]: { at: new Date().toISOString(), status: "ok" } }, slugs: { abcdef: "keep.mp4" } }));
    await s.w.init();
    assert.deepEqual((await readdir(s.dirs.dest)).sort(), [".other.part", "keep.mp4"]);
    assert.equal(s.w.state.slugs.abcdef, "keep.mp4");
    assert.ok(s.w.state.done[`${MSG}-9`]);
  } finally {
    await s.close();
  }
});

test("worker: done entries older than 90 days are pruned", async () => {
  const s = await setup();
  try {
    await writeFile(
      join(s.dirs.state, "state.json"),
      JSON.stringify({ v: 1, done: { old: { at: "2020-01-01T00:00:00.000Z", status: "ok" }, now: { at: new Date().toISOString(), status: "ok" } }, slugs: {} }),
    );
    await s.w.init();
    assert.deepEqual(Object.keys(s.w.state.done), ["now"]);
  } finally {
    await s.close();
  }
});

test("worker: BUNKR_RESCAN_DIR=off -> ok result, no trigger file, nothing logged about rescans", async () => {
  const s = await setup();
  try {
    s.w.cfg.rescanDir = null;
    await s.w.init();
    await s.writeJob(1);
    await s.w.runOnce();
    assert.equal((await s.result(1)).status, "ok");
    assert.deepEqual(await readdir(s.dirs.rescan), []);
    assert.ok(!s.logs.some((l) => l.includes("rescan")));
  } finally {
    await s.close();
  }
});
