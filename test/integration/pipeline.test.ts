// End to end without Discord: the real runJob + real Bunkr client + real WebDAV client, against the local fake
// Bunkr (page/sign/media) and the in-memory fake Nextcloud. No live network; synthetic data only.

import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";

import { download } from "../../src/bunkr/download.js";
import { detectContainer, finalName } from "../../src/bunkr/names.js";
import { fetchAndParse } from "../../src/bunkr/page.js";
import { runJob, type JobDeps } from "../../src/job.js";
import type { Logger } from "../../src/log.js";
import { Nextcloud } from "../../src/nextcloud/webdav.js";
import { StateStore } from "../../src/queue.js";
import { FIXTURE_TITLE, SLUG, fakeMp4, noSleep, startFake, tempDir, testRules, type FakeBunkr } from "../helpers/fake-bunkr.js";
import { FakeNextcloud } from "../helpers/fake-nextcloud.js";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const CHUNK = 64 * 1024;

let bunkr: FakeBunkr;
let nc: FakeNextcloud;
let tmp: { root: string; cleanup(): Promise<void> };

async function deps(): Promise<{ deps: JobDeps; state: StateStore; stagingDir: string }> {
  const stagingDir = path.join(tmp.root, "staging");
  await mkdir(stagingDir, { recursive: true });
  const state = new StateStore(tmp.root, { log: quiet });
  await state.load();
  const nextcloud = new Nextcloud({ baseUrl: nc.url, user: nc.login, appPassword: nc.password, chunkBytes: CHUNK, attempts: 2, backoffMs: [0], sleep: noSleep });
  return {
    state,
    stagingDir,
    deps: {
      fetchAndParse,
      download,
      detectContainer,
      finalName,
      nextcloud,
      state,
      stagingDir,
      log: quiet,
      sleep: noSleep,
      cfg: {
        hostRules: testRules(),
        folder: "Media/Bunkr",
        maxBytes: 50 * 1024 * 1024,
        minFreeBytes: 0,
        attempts: 2,
        backoffMs: [0],
        stallMs: 5_000,
        totalTimeoutMs: 60_000,
      },
    },
  };
}

describe("pipeline: Bunkr page → download → Nextcloud chunked upload", () => {
  beforeEach(async () => {
    tmp = await tempDir();
    nc = await new FakeNextcloud({ login: "alice@example.com", userId: "u-0001" }).start();
  });
  afterEach(async () => {
    await bunkr?.close();
    await nc.stop();
    await tmp.cleanup();
  });

  test("multi-chunk upload lands under the sanitised og:title; second run is a duplicate; staging is empty", async () => {
    const media = fakeMp4(5 * CHUNK + 123);
    bunkr = await startFake({ media });
    const { deps: d, state, stagingDir } = await deps();
    const job = { id: "100000000000000001-1", url: bunkr.pageUrl, slug: SLUG };

    const r = await runJob(job, d);
    assert.equal(r.status, "ok", JSON.stringify(r));
    assert.equal(r.file, FIXTURE_TITLE);
    assert.equal(r.bytes, media.length);
    const stored = nc.file(`Media/Bunkr/${FIXTURE_TITLE}`);
    assert.ok(stored && stored.equals(media), "uploaded bytes match");
    assert.equal(nc.count("PUT", "/remote.php/dav/uploads/u-0001/"), 6, "6 chunk PUTs");
    assert.equal(state.getSlug(SLUG), `Media/Bunkr/${FIXTURE_TITLE}`);
    assert.deepEqual(await readdir(stagingDir), []);
    // never HEAD towards Bunkr; the media GET carried the page host as Referer
    assert.ok(bunkr.requests.every((q) => q.method !== "HEAD"));
    const mediaReq = bunkr.requests.find((q) => q.path.startsWith("/storage/media/"));
    assert.equal(mediaReq?.headers.referer, `http://${bunkr.host}/`);

    const again = await runJob({ ...job, id: "100000000000000002-1" }, d);
    assert.deepEqual(again, { status: "duplicate", file: FIXTURE_TITLE });
    assert.equal(bunkr.mediaHits, 1, "no second download");
  });

  test("name taken in Nextcloud → ' (2)'; nothing overwritten", async () => {
    const media = fakeMp4(1000);
    bunkr = await startFake({ media });
    nc.seedFile(`Media/Bunkr/${FIXTURE_TITLE}`, "older file");
    const { deps: d } = await deps();
    const r = await runJob({ id: "100000000000000003-1", url: bunkr.pageUrl, slug: SLUG }, d);
    assert.equal(r.status, "ok");
    assert.equal(r.file, "Sample Clip & Test [1080p] (2).mp4");
    assert.equal(nc.file(`Media/Bunkr/${FIXTURE_TITLE}`)?.toString(), "older file");
  });

  test("not a video → BK_TYPE, nothing uploaded, staging empty", async () => {
    bunkr = await startFake({ media: Buffer.from("<html>definitely not a video</html>".padEnd(2000, " ")) });
    const { deps: d, stagingDir } = await deps();
    const r = await runJob({ id: "100000000000000004-1", url: bunkr.pageUrl, slug: SLUG }, d);
    assert.equal(r.status, "error");
    assert.equal(r.code, "BK_TYPE");
    assert.equal(nc.count("PUT"), 0);
    assert.deepEqual(await readdir(stagingDir), []);
  });

  test("wrong app password → BK_NCAUTH after the download, message has no secret", async () => {
    bunkr = await startFake({ media: fakeMp4(1000) });
    const { deps: d } = await deps();
    d.nextcloud = new Nextcloud({ baseUrl: nc.url, user: nc.login, appPassword: "wrong-password-xyz", chunkBytes: CHUNK, attempts: 1, backoffMs: [0], sleep: noSleep });
    const r = await runJob({ id: "100000000000000005-1", url: bunkr.pageUrl, slug: SLUG }, d);
    assert.equal(r.code, "BK_NCAUTH");
    assert.ok(!JSON.stringify(r).includes("wrong-password-xyz"));
  });
});
