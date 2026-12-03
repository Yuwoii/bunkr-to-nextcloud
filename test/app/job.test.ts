// runJob (src/job.ts) with injected fakes for the Bunkr side and Nextcloud: no network, temp dirs only.

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { DownloadOpts } from "../../src/bunkr/download.js";
import type { HostRules, ParsedPage } from "../../src/bunkr/page.js";
import { BunkrError } from "../../src/errors.js";
import { REASON_TEXT, runJob, type JobDeps } from "../../src/job.js";
import type { Logger } from "../../src/log.js";
import { JobAbortedError, StateStore } from "../../src/queue.js";

let root: string;
let k = 0;
before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "b2n-job-"));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const rules: HostRules = { page: /^bunkr\.cr$/, sign: /^sign\.cdn\.cr$/, media: /^m1\.cdn\.cr$/ };
const JOB = { id: "100000000000000001-1", url: "https://bunkr.cr/f/AbCdEf123456", slug: "AbCdEf123456" };
const PAGE: ParsedPage = { title: "Sample Clip", cdnUrl: "https://m1.cdn.cr/files/sample.mp4", signUrl: "https://sign.cdn.cr/sign", slug: "AbCdEf123456" };

/** 8-byte ISO-BMFF header ("....ftyp") followed by filler. */
const mp4 = (n: number) => {
  const b = Buffer.alloc(n, 0x61);
  b.writeUInt32BE(24, 0);
  b.write("ftyp", 4, "latin1");
  return b;
};

class FakeNc {
  files = new Map<string, number>();
  folders: string[] = [];
  uploads: { local: string; remote: string; size: number }[] = [];
  existsCalls: string[] = [];
  uploadError?: Error;
  bareNames = false;
  async exists(p: string) {
    this.existsCalls.push(p);
    return this.files.has(p);
  }
  async ensureFolder(f: string) {
    this.folders.push(f);
  }
  async freeName(folder: string, name: string) {
    let cand = name;
    for (let n = 2; this.files.has(`${folder}/${cand}`); n++) cand = name.replace(/(\.[^.]+)$/, ` (${n})$1`);
    return this.bareNames ? cand : `${folder}/${cand}`;
  }
  async upload(local: string, remote: string) {
    if (this.uploadError) throw this.uploadError;
    const size = (await stat(local)).size;
    this.uploads.push({ local, remote, size });
    this.files.set(remote, size);
  }
}

interface Setup {
  deps: JobDeps;
  nc: FakeNc;
  state: StateStore;
  staging: string;
  calls: { page: number; download: DownloadOpts[]; sleeps: number[] };
}

async function setup(o: {
  body?: Buffer;
  page?: (n: number, opts: { signal?: AbortSignal }) => Promise<ParsedPage>;
  download?: (page: ParsedPage, opts: DownloadOpts) => Promise<{ bytes: number }>;
  totalTimeoutMs?: number;
  now?: () => number;
} = {}): Promise<Setup> {
  const dir = path.join(root, `j-${++k}`);
  const staging = path.join(dir, "staging");
  await mkdir(staging, { recursive: true });
  const state = new StateStore(dir, { log: quiet });
  await state.load();
  const nc = new FakeNc();
  const calls = { page: 0, download: [] as DownloadOpts[], sleeps: [] as number[] };
  const body = o.body ?? mp4(1000);
  const deps: JobDeps = {
    fetchAndParse: async (_url, _rules, opts) => {
      calls.page++;
      return o.page ? o.page(calls.page, opts ?? {}) : PAGE;
    },
    download: async (page, opts) => {
      calls.download.push(opts);
      if (o.download) return o.download(page, opts);
      await writeFile(opts.dest, body);
      return { bytes: body.length };
    },
    detectContainer: (head) => (head.subarray(4, 8).toString("latin1") === "ftyp" ? { ext: "mp4", family: "isobmff" } : null),
    finalName: (title, slug, ext) => `${title || `bunkr-${slug}`}.${ext}`,
    nextcloud: nc,
    state,
    cfg: {
      hostRules: rules,
      folder: "Videos",
      maxBytes: 5 * 1024 ** 3,
      minFreeBytes: 1024,
      attempts: 3,
      backoffMs: [10_000, 60_000, 300_000],
      stallMs: 120_000,
      totalTimeoutMs: o.totalTimeoutMs ?? 60_000,
    },
    stagingDir: staging,
    log: quiet,
    now: o.now,
    sleep: async (ms) => void calls.sleeps.push(ms),
  };
  return { deps, nc, state, staging, calls };
}

describe("runJob", () => {
  test("happy path: page → staging → validate → name → upload → state; staging deleted", async () => {
    let t = 1_000_000;
    const s = await setup({ now: () => (t += 156_000) });
    const r = await runJob(JOB, s.deps);
    assert.deepEqual(r, { status: "ok", file: "Sample Clip.mp4", bytes: 1000, seconds: 156 });
    assert.deepEqual(s.nc.uploads.map((u) => [u.remote, u.size, path.basename(u.local)]), [["Videos/Sample Clip.mp4", 1000, `${JOB.id}.part`]]);
    assert.deepEqual(s.nc.folders, ["Videos", "Videos"]); // preflight + before the upload
    assert.equal(s.state.getSlug(JOB.slug), "Videos/Sample Clip.mp4");
    assert.deepEqual(await readdir(s.staging), []);
    const d = s.calls.download[0]!;
    assert.equal(d.pageHost, "bunkr.cr");
    assert.equal(d.dest, path.join(s.staging, `${JOB.id}.part`));
    assert.equal(d.rules, rules);
    assert.equal(d.maxBytes, 5 * 1024 ** 3);
    assert.equal(d.minFreeBytes, 1024);
    assert.equal(d.attempts, 3);
    assert.deepEqual(d.backoffMs, [10_000, 60_000, 300_000]);
    assert.equal(d.stallMs, 120_000);
    assert.ok(d.signal instanceof AbortSignal);
    assert.equal(d.deadline, 1_000_000 + 156_000 + 60_000);
  });

  test("the final page URL's host is used for the Referer host", async () => {
    const s = await setup({ page: async () => ({ ...PAGE, finalUrl: "https://www.bunkr.cr/f/AbCdEf123456" }) });
    await runJob(JOB, s.deps);
    assert.equal(s.calls.download[0]!.pageHost, "www.bunkr.cr");
  });

  test("dedupe: slug known and the remote file exists → duplicate, nothing fetched", async () => {
    const s = await setup();
    await s.state.setSlug(JOB.slug, "Videos/old name.mp4");
    s.nc.files.set("Videos/old name.mp4", 5);
    const r = await runJob(JOB, s.deps);
    assert.deepEqual(r, { status: "duplicate", file: "old name.mp4" });
    assert.equal(s.calls.page, 0);
    assert.deepEqual(s.nc.existsCalls, ["Videos/old name.mp4"]);
  });

  test("dedupe: slug known but the file was deleted in Nextcloud → downloaded again", async () => {
    const s = await setup();
    await s.state.setSlug(JOB.slug, "Videos/gone.mp4");
    const r = await runJob(JOB, s.deps);
    assert.equal(r.status, "ok");
    assert.equal(s.state.getSlug(JOB.slug), "Videos/Sample Clip.mp4");
  });

  test("name collision → (2); state records the real path", async () => {
    const s = await setup();
    s.nc.files.set("Videos/Sample Clip.mp4", 1);
    const r = await runJob(JOB, s.deps);
    assert.equal(r.file, "Sample Clip (2).mp4");
    assert.equal(s.state.getSlug(JOB.slug), "Videos/Sample Clip (2).mp4");
  });

  test("freeName returning a bare name is joined with the folder", async () => {
    const s = await setup();
    s.nc.bareNames = true;
    await runJob(JOB, s.deps);
    assert.equal(s.nc.uploads[0]!.remote, "Videos/Sample Clip.mp4");
  });

  test("not a video → BK_TYPE, nothing uploaded, staging deleted", async () => {
    const s = await setup({ body: Buffer.from("<html>not a video</html>") });
    const r = await runJob(JOB, s.deps);
    assert.equal(r.status, "error");
    assert.equal(r.code, "BK_TYPE");
    assert.equal(r.message, REASON_TEXT.BK_TYPE);
    assert.deepEqual(s.nc.uploads, []);
    assert.deepEqual(await readdir(s.staging), []);
    assert.equal(s.state.getSlug(JOB.slug), undefined);
  });

  test("download error keeps its code + message; partial staging file deleted", async () => {
    const s = await setup({
      download: async (_p, o) => {
        await writeFile(o.dest, "partial");
        throw new BunkrError("BK_TOOBIG", "the file is 9.00 GiB, over the 5.00 GiB limit", { final: true });
      },
    });
    const r = await runJob(JOB, s.deps);
    assert.deepEqual(r, { status: "error", code: "BK_TOOBIG", message: "the file is 9.00 GiB, over the 5.00 GiB limit" });
    assert.deepEqual(await readdir(s.staging), []);
  });

  test("Nextcloud errors (BK_NCAUTH / BK_NCQUOTA / BK_UPLOAD) → error result, no state, staging deleted", async () => {
    for (const code of ["BK_NCAUTH", "BK_NCQUOTA", "BK_UPLOAD"] as const) {
      const s = await setup();
      s.nc.uploadError = new BunkrError(code, "", { final: true });
      const r = await runJob(JOB, s.deps);
      assert.deepEqual(r, { status: "error", code, message: REASON_TEXT[code] }, code);
      assert.equal(s.state.getSlug(JOB.slug), undefined);
      assert.deepEqual(await readdir(s.staging), []);
    }
  });

  test("dedupe check failing (e.g. bad app password) → its code", async () => {
    const s = await setup();
    await s.state.setSlug(JOB.slug, "Videos/x.mp4");
    s.nc.exists = async () => {
      throw new BunkrError("BK_NCAUTH", "Nextcloud refused the login; check the app password", { final: true });
    };
    const r = await runJob(JOB, s.deps);
    assert.equal(r.code, "BK_NCAUTH");
  });

  test("preflight: a bad app password fails before any Bunkr request or download", async () => {
    const s = await setup();
    s.nc.ensureFolder = async () => {
      throw new BunkrError("BK_NCAUTH", "Nextcloud refused the login; check the app password", { final: true });
    };
    const r = await runJob(JOB, s.deps);
    assert.equal(r.code, "BK_NCAUTH");
    assert.equal(s.calls.page, 0);
    assert.equal(s.calls.download.length, 0);
    assert.deepEqual(await readdir(s.staging), []);
  });

  test("unexpected errors → BK_INTERNAL with a fixed message (no internals leaked)", async () => {
    const s = await setup({
      download: async () => {
        throw new Error("EACCES: /secret/path?token=abc");
      },
    });
    const r = await runJob(JOB, s.deps);
    assert.deepEqual(r, { status: "error", code: "BK_INTERNAL", message: REASON_TEXT.BK_INTERNAL });
  });

  test("size on disk ≠ downloaded bytes → BK_HTTP", async () => {
    const s = await setup({
      download: async (_p, o) => {
        await writeFile(o.dest, mp4(10));
        return { bytes: 11 };
      },
    });
    const r = await runJob(JOB, s.deps);
    assert.equal(r.code, "BK_HTTP");
    assert.deepEqual(s.nc.uploads, []);
  });

  test("page: retriable errors are retried with the backoff, final ones are not", async () => {
    const s = await setup({
      page: async (n) => {
        if (n < 3) throw new BunkrError("BK_HTTP", "the Bunkr page returned HTTP 503");
        return PAGE;
      },
    });
    assert.equal((await runJob(JOB, s.deps)).status, "ok");
    assert.equal(s.calls.page, 3);
    assert.deepEqual(s.calls.sleeps, [10_000, 60_000]);

    const f = await setup({
      page: async () => {
        throw new BunkrError("BK_PARSE", "file not found on Bunkr (HTTP 404)", { final: true });
      },
    });
    assert.deepEqual(await runJob(JOB, f.deps), { status: "error", code: "BK_PARSE", message: "file not found on Bunkr (HTTP 404)" });
    assert.equal(f.calls.page, 1);

    const x = await setup({
      page: async () => {
        throw new BunkrError("BK_HTTP", "the Bunkr page returned HTTP 503");
      },
    });
    assert.equal((await runJob(JOB, x.deps)).code, "BK_HTTP");
    assert.equal(x.calls.page, 3); // ATTEMPTS
  });

  test("shutdown abort → JobAbortedError (job stays queued), staging deleted, no state", async () => {
    const ac = new AbortController();
    const s = await setup({
      download: (_p, o) =>
        new Promise((_, rej) => {
          void writeFile(o.dest, "partial").then(() => ac.abort());
          o.signal!.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
        }),
    });
    await assert.rejects(runJob(JOB, s.deps, ac.signal), JobAbortedError);
    assert.deepEqual(await readdir(s.staging), []);
    assert.equal(s.state.getSlug(JOB.slug), undefined);
  });

  test("already-aborted signal → JobAbortedError before any download", async () => {
    const s = await setup();
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(runJob(JOB, s.deps, ac.signal), JobAbortedError);
    assert.equal(s.calls.download.length, 0);
  });

  test("total timeout → BK_TIMEOUT", async () => {
    const s = await setup({
      totalTimeoutMs: 30,
      download: (_p, o) =>
        new Promise((_, rej) => {
          o.signal!.addEventListener("abort", () => rej(o.signal!.reason));
        }),
    });
    const r = await runJob(JOB, s.deps, new AbortController().signal);
    assert.deepEqual(r, { status: "error", code: "BK_TIMEOUT", message: REASON_TEXT.BK_TIMEOUT });
  });

  test("shutdown while the upload completes → slug recorded, JobAbortedError; the rerun answers duplicate", async () => {
    const s = await setup();
    const ac = new AbortController();
    const realUpload = s.nc.upload.bind(s.nc);
    s.nc.upload = async (local, remote) => {
      await realUpload(local, remote);
      ac.abort(); // e.g. SIGTERM during the final MOVE / size check; the file is in Nextcloud anyway
    };
    await assert.rejects(runJob(JOB, s.deps, ac.signal), JobAbortedError);
    assert.equal(s.state.getSlug(JOB.slug), "Videos/Sample Clip.mp4");
    assert.deepEqual(await readdir(s.staging), []);
    s.nc.upload = realUpload;
    const again = await runJob(JOB, s.deps);
    assert.deepEqual(again, { status: "duplicate", file: "Sample Clip.mp4" });
    assert.equal(s.nc.uploads.length, 1);
  });

  test("total timeout firing while the upload completes → ok (the file is there), not BK_TIMEOUT", async () => {
    const s = await setup({ totalTimeoutMs: 20 });
    const realUpload = s.nc.upload.bind(s.nc);
    s.nc.upload = async (local, remote) => {
      await realUpload(local, remote);
      await new Promise((r) => setTimeout(r, 40));
    };
    const r = await runJob(JOB, s.deps, new AbortController().signal);
    assert.equal(r.status, "ok");
    assert.equal(s.state.getSlug(JOB.slug), "Videos/Sample Clip.mp4");
  });

  test("state.json written with the remote path", async () => {
    const s = await setup();
    await runJob(JOB, s.deps);
    await s.state.flush();
    const f = JSON.parse(await readFile(s.state.file, "utf8"));
    assert.deepEqual(f.slugs, { [JOB.slug]: "Videos/Sample Clip.mp4" });
  });
});
