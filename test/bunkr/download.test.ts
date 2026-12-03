// Download tests against a local fake Bunkr (page + sign + media). No live network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fetchAndParse, type ParsedPage } from "../../src/bunkr/page.js";
import { download, parseContentRange, readHead, signMediaUrl, type DownloadOpts } from "../../src/bunkr/download.js";
import { detectContainer, finalName } from "../../src/bunkr/names.js";
import { BunkrError } from "../../src/errors.js";
import {
  startFake,
  serveMedia,
  serveHalfThenDrop,
  fakeMp4,
  tempDir,
  testRules,
  noSleep,
  SLUG,
  TOKEN,
  FIXTURE_TITLE,
  MEDIA_UUID,
  type FakeBunkr,
  type FakeHandler,
} from "../helpers/fake-bunkr.js";

const GIB = 1024 ** 3;

interface Env {
  fake: FakeBunkr;
  dir: string;
  dest: string;
  logs: string[];
  page: ParsedPage;
  opts(over?: Partial<DownloadOpts>): DownloadOpts;
}

async function withFake(o: Parameters<typeof startFake>[0], fn: (env: Env) => Promise<void>): Promise<string[]> {
  const fake = await startFake(o);
  const tmp = await tempDir();
  const logs: string[] = [];
  try {
    const page = await fetchAndParse(fake.pageUrl, testRules(), {});
    const dest = join(tmp.root, "job-1.part");
    const opts = (over: Partial<DownloadOpts> = {}): DownloadOpts => ({
      rules: testRules(),
      pageHost: new URL(page.finalUrl ?? fake.pageUrl).host,
      dest,
      maxBytes: 5 * GIB,
      minFreeBytes: 0,
      attempts: 4,
      backoffMs: [0, 0, 0],
      stallMs: 120_000,
      deadline: Date.now() + 120 * 60_000,
      sleep: noSleep,
      log: (m) => logs.push(m),
      ...over,
    });
    await fn({ fake, dir: tmp.root, dest, logs, page, opts });
  } finally {
    await fake.close();
    await tmp.cleanup();
  }
  return logs;
}

const noHead = (fake: FakeBunkr) => assert.ok(fake.requests.every((r) => r.method !== "HEAD"), "HEAD was sent");
const mediaReqs = (fake: FakeBunkr) => fake.requests.filter((r) => r.path.startsWith("/storage/media/"));
const rejectsCode = async (p: Promise<unknown>, code: string) => {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof BunkrError, `not a BunkrError: ${String(e)}`);
    assert.equal(e.code, code, e.message);
    assert.ok(!e.message.includes(TOKEN) && !e.message.includes("127.0.0.1"), "message leaks url/token");
    return true;
  });
};
const noSecretsLogged = (logs: string[]) => {
  const all = logs.join("\n");
  assert.ok(!all.includes(TOKEN), "token logged");
  assert.ok(!all.includes("token=") && !/[?&]ex=\d/.test(all), "signed url logged");
};

test("happy path: sign -> GET, exact bytes, no HEAD, referer, signed query, sign path", async () => {
  const media = fakeMp4(200_000);
  const logs = await withFake({ media }, async ({ fake, dir, dest, page, opts, logs }) => {
    const r = await download(page, opts());
    assert.equal(r.bytes, media.length);
    assert.deepEqual(await readFile(dest), media);
    assert.deepEqual(await readdir(dir), ["job-1.part"]);
    const det = detectContainer(await readHead(dest));
    assert.equal(det?.ext, "mp4");
    assert.equal(finalName(page.title, page.slug ?? SLUG, det!.ext), FIXTURE_TITLE);
    noHead(fake);
    const [m] = mediaReqs(fake);
    assert.equal(m!.headers.referer, `${fake.base}/`);
    assert.equal(m!.headers.range, undefined);
    assert.equal(m!.headers["accept-encoding"], "identity");
    const q = new URLSearchParams(m!.query);
    assert.equal(q.get("token"), TOKEN);
    assert.ok(/^\d+$/.test(q.get("ex") ?? ""));
    const s = fake.requests.find((x) => x.path === "/sign")!;
    assert.equal(new URLSearchParams(s.query).get("path"), `/storage/media/${MEDIA_UUID}.mp4`);
    assert.equal(s.headers.referer, `${fake.base}/`);
    assert.equal(fake.signHits, 1);
    noSecretsLogged(logs);
  });
  void logs;
});

test("drop mid-stream -> re-sign and resume with Range", async () => {
  const media = fakeMp4(300_000);
  let first = true;
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (u.pathname.startsWith("/storage/media/") && first) {
      first = false;
      ctx.mediaHits++;
      serveHalfThenDrop(res, media, 120_000);
      return true;
    }
    return false;
  };
  await withFake({ media, handler }, async ({ fake, dest, page, opts, logs }) => {
    const r = await download(page, opts());
    assert.equal(r.bytes, media.length);
    assert.deepEqual(await readFile(dest), media);
    const reqs = mediaReqs(fake);
    assert.equal(reqs.length, 2);
    assert.equal(reqs[0]!.headers.range, undefined);
    assert.match(String(reqs[1]!.headers.range), /^bytes=\d+-$/);
    assert.ok(Number(/=(\d+)-/.exec(String(reqs[1]!.headers.range))![1]) > 0);
    assert.equal(fake.signHits, 2, "must sign again for every attempt");
    noHead(fake);
    assert.ok(logs.some((l) => l.includes("resuming")));
    noSecretsLogged(logs);
  });
});

test("server ignores Range -> restart from zero, file still exact", async () => {
  const media = fakeMp4(250_000);
  let n = 0;
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    n++;
    if (n === 1) serveHalfThenDrop(res, media, 100_000);
    else {
      res.writeHead(200, { "content-length": String(media.length) }); // ignores Range
      res.end(media);
    }
    return true;
  };
  await withFake({ media, handler }, async ({ fake, dest, page, opts, logs }) => {
    await download(page, opts());
    assert.deepEqual(await readFile(dest), media);
    assert.ok(mediaReqs(fake)[1]!.headers.range);
    assert.ok(logs.some((l) => l.includes("restarting from zero")));
  });
});

test("206 with a mismatched Content-Range -> restart from zero", async () => {
  const media = fakeMp4(250_000);
  let n = 0;
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    n++;
    if (n === 1) {
      // Truncated first answer, closed gracefully (FIN, not RST) so the 100 000 bytes reliably reach the client
      // and the second request carries a Range header. The pause lets the reader drain the bytes first: an errored
      // ReadableStream discards chunks still queued, which made this test flaky at 20 ms.
      res.writeHead(200, { "content-type": "video/mp4", "content-length": String(media.length) });
      res.write(media.subarray(0, 100_000), () => setTimeout(() => res.socket?.end(), 250));
    } else if (req.headers.range) {
      res.writeHead(206, { "content-range": `bytes 0-${media.length - 1}/${media.length}` });
      res.end(media);
    } else serveMedia(req, res, media);
    return true;
  };
  await withFake({ media, handler }, async ({ fake, dest, page, opts }) => {
    await download(page, opts());
    assert.deepEqual(await readFile(dest), media);
    assert.equal(mediaReqs(fake).length, 3);
    assert.equal(mediaReqs(fake)[2]!.headers.range, undefined);
  });
});

test("stale staging file from an earlier run: resumed only with a matching 206, else rewritten", async () => {
  const media = fakeMp4(50_000);
  await withFake({ media }, async ({ fake, dest, page, opts }) => {
    await writeFile(dest, media.subarray(0, 20_000));
    const r = await download(page, opts());
    assert.equal(r.bytes, media.length);
    assert.deepEqual(await readFile(dest), media);
    assert.equal(mediaReqs(fake)[0]!.headers.range, "bytes=20000-");
  });
});

test("oversize Content-Length -> BK_TOOBIG before writing anything, no retries", async () => {
  const media = fakeMp4(50_000);
  await withFake({ media }, async ({ fake, dir, page, opts }) => {
    await rejectsCode(download(page, opts({ maxBytes: 10_000 })), "BK_TOOBIG");
    assert.deepEqual(await readdir(dir), []);
    assert.equal(mediaReqs(fake).length, 1, "TOOBIG is final, no retries");
  });
});

test("body over the cap while streaming -> final BK_TOOBIG, file removed", async () => {
  const media = fakeMp4(60_000);
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    // resume answer that claims a total under the cap, then streams (chunked) far past it
    res.writeHead(206, { "content-range": "bytes 1000-9999/10000" });
    res.end(media.subarray(1000));
    return true;
  };
  await withFake({ media, handler }, async ({ fake, dir, dest, page, opts }) => {
    await writeFile(dest, media.subarray(0, 1000));
    await rejectsCode(download(page, opts({ maxBytes: 10_000 })), "BK_TOOBIG");
    assert.deepEqual(await readdir(dir), []);
    assert.equal(mediaReqs(fake).length, 1);
  });
});

test("not enough free space (statfs) -> final BK_DISK, nothing kept", async () => {
  const media = fakeMp4(10_000);
  await withFake({ media }, async ({ fake, dir, page, opts }) => {
    await rejectsCode(download(page, opts({ minFreeBytes: Number.MAX_SAFE_INTEGER - 20_000 })), "BK_DISK");
    assert.deepEqual(await readdir(dir), []);
    assert.equal(mediaReqs(fake).length, 1);
  });
});

test("200 without Content-Length (cleanly ended short body) -> retried, BK_HTTP, nothing kept", async () => {
  const media = fakeMp4(80_000);
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    ctx.mediaHits++;
    res.writeHead(200, { "content-type": "video/mp4" }); // chunked, no length
    res.write(media.subarray(0, 40_000));
    res.end(); // ends cleanly after half: valid ftyp head, truncated file
    return true;
  };
  await withFake({ media, handler }, async ({ fake, dir, page, opts, logs }) => {
    const o = opts();
    await rejectsCode(download(page, o), "BK_HTTP");
    assert.equal(mediaReqs(fake).length, o.attempts, "retriable: every attempt re-signs and asks again");
    assert.equal(fake.signHits, o.attempts);
    assert.ok(logs.some((l) => l.includes("did not announce a size")));
    assert.deepEqual(await readdir(dir), []);
    noHead(fake);
  });
});

test("200 without Content-Length once, then a proper answer -> ok", async () => {
  const media = fakeMp4(60_000);
  let n = 0;
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    if (n++ > 0) return false; // default server from the 2nd request on
    res.writeHead(200, { "content-type": "video/mp4" });
    res.end(media.subarray(0, 10_000));
    return true;
  };
  await withFake({ media, handler }, async ({ dest, page, opts }) => {
    const r = await download(page, opts());
    assert.equal(r.bytes, media.length);
    assert.deepEqual(await readFile(dest), media);
  });
});

test("stream longer than declared -> aborted, part deleted, BK_HTTP after retries", async () => {
  const media = fakeMp4(100_000);
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    if (!req.headers.range) {
      serveHalfThenDrop(res, media, 40_000);
      return true;
    }
    const start = Number(/=(\d+)-/.exec(req.headers.range)![1]);
    // declares the rest of the file but sends 5 KB more (chunked, so the client can't trim it)
    res.writeHead(206, { "content-range": `bytes ${start}-${media.length - 1}/${media.length}` });
    res.write(media.subarray(start));
    res.end(Buffer.alloc(5000, 7));
    return true;
  };
  await withFake({ media, handler }, async ({ fake, dir, page, opts, logs }) => {
    await rejectsCode(download(page, opts()), "BK_HTTP");
    assert.deepEqual(await readdir(dir), []);
    assert.ok(logs.some((l) => l.includes("more data than it announced")));
    noHead(fake);
  });
});

test("CDN keeps refusing (403) -> BK_HTTP after all attempts, each one re-signed", async () => {
  const media = fakeMp4(100_000);
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    res.writeHead(403, { "content-type": "application/json" });
    res.end('{"error":"forbidden"}');
    return true;
  };
  await withFake({ media, handler }, async ({ fake, dir, page, opts }) => {
    const o = opts();
    await rejectsCode(download(page, o), "BK_HTTP");
    assert.equal(mediaReqs(fake).length, o.attempts);
    assert.equal(fake.signHits, o.attempts);
    assert.deepEqual(await readdir(dir), []);
  });
});

test("backoff: waits come from backoffMs, last value repeats", async () => {
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    res.writeHead(500);
    res.end();
    return true;
  };
  await withFake({ handler }, async ({ page, opts }) => {
    const waits: number[] = [];
    await rejectsCode(
      download(page, opts({ attempts: 4, backoffMs: [10, 20], sleep: async (ms) => void waits.push(ms) })),
      "BK_HTTP",
    );
    assert.deepEqual(waits, [10, 20, 20]);
  });
});

test("media redirect off the allowlist -> final BK_HTTP, not followed", async () => {
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    res.writeHead(302, { location: `http://localhost:${ctx.port}/storage/media/x.mp4` });
    res.end();
    return true;
  };
  await withFake({ handler }, async ({ fake, page, opts }) => {
    await rejectsCode(download(page, opts()), "BK_HTTP");
    assert.equal(mediaReqs(fake).length, 1);
    assert.ok(fake.requests.every((r) => !r.headers.host?.startsWith("localhost")));
  });
});

test("media redirect on the allowlist is followed", async () => {
  const media = fakeMp4(30_000);
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (u.pathname !== `/storage/media/${MEDIA_UUID}.mp4`) return false;
    res.writeHead(302, { location: `/storage/media/moved.mp4${u.search}` });
    res.end();
    return true;
  };
  await withFake({ media, handler }, async ({ fake, dest, page, opts }) => {
    await download(page, opts());
    assert.deepEqual(await readFile(dest), media);
    assert.equal(mediaReqs(fake).length, 2);
  });
});

test("non-video body -> BK_TYPE, nothing kept, no retries", async () => {
  const body = Buffer.from("<!DOCTYPE html><html><body>" + "x".repeat(5000) + "</body></html>");
  await withFake({ media: body }, async ({ fake, dir, page, opts }) => {
    await rejectsCode(download(page, opts()), "BK_TYPE");
    assert.deepEqual(await readdir(dir), []);
    assert.equal(mediaReqs(fake).length, 1, "BK_TYPE is final");
  });
});

test("encoded body (Content-Encoding: gzip) -> retriable BK_HTTP", async () => {
  const media = fakeMp4(10_000);
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    res.writeHead(200, { "content-length": String(media.length), "content-encoding": "br" });
    res.end(media);
    return true;
  };
  await withFake({ media, handler }, async ({ fake, page, opts }) => {
    const o = opts({ attempts: 2 });
    await rejectsCode(download(page, o), "BK_HTTP");
    assert.equal(mediaReqs(fake).length, 2);
  });
});

test("sign failures -> BK_SIGN after all attempts, no media request", async () => {
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (u.pathname !== "/sign") return false;
    ctx.signHits++;
    res.writeHead(500);
    res.end("err");
    return true;
  };
  await withFake({ handler }, async ({ fake, page, opts }) => {
    const o = opts();
    await rejectsCode(download(page, o), "BK_SIGN");
    assert.equal(fake.signHits, o.attempts);
    assert.equal(fake.mediaHits, 0);
  });
});

test("sign answer without a valid token -> BK_SIGN", async () => {
  for (const body of ['{"token":"bad token!","ex":"soon"}', "not json", '{"token":"abcdefgh12"}', "[]"]) {
    const handler: FakeHandler = (req, res, ctx, u) => {
      if (u.pathname !== "/sign") return false;
      res.writeHead(200);
      res.end(body);
      return true;
    };
    await withFake({ handler }, async ({ fake, page, opts }) => {
      await rejectsCode(download(page, opts({ attempts: 1 })), "BK_SIGN");
      assert.equal(fake.mediaHits, 0);
    });
  }
});

test("sign redirect is not followed -> BK_SIGN", async () => {
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (u.pathname !== "/sign") return false;
    res.writeHead(302, { location: `http://localhost:${ctx.port}/sign` });
    res.end();
    return true;
  };
  await withFake({ handler }, async ({ fake, page, opts }) => {
    await rejectsCode(download(page, opts({ attempts: 1 })), "BK_SIGN");
    assert.ok(fake.requests.every((r) => !r.headers.host?.startsWith("localhost")));
  });
});

test("signMediaUrl and download re-check the allowlists (defense in depth)", async () => {
  await withFake({}, async ({ fake, page, opts }) => {
    const bad1: ParsedPage = { ...page, signUrl: "https://evil.example.invalid/sign" };
    const bad2: ParsedPage = { ...page, cdnUrl: "https://evil.example.invalid/storage/media/a.mp4" };
    await rejectsCode(signMediaUrl(bad1, `${fake.base}/`, testRules()), "BK_PARSE");
    await rejectsCode(download(bad2, opts()), "BK_PARSE");
    await rejectsCode(download(page, opts({ pageHost: "evil.example.invalid" })), "BK_PARSE");
    await rejectsCode(download(page, opts({ pageHost: `${fake.host}/x` })), "BK_PARSE");
    await rejectsCode(download(page, opts({ rules: { ...testRules(), allowInsecure: false } })), "BK_PARSE");
    assert.equal(fake.signHits + fake.mediaHits, 0);
  });
});

test("stall (no bytes) -> aborted and resumed", async () => {
  const media = fakeMp4(100_000);
  let n = 0;
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    if (n++ === 0) {
      res.writeHead(200, { "content-length": String(media.length) });
      res.write(media.subarray(0, 30_000)); // then hang
      return true;
    }
    serveMedia(req, res, media);
    return true;
  };
  await withFake({ media, handler }, async ({ fake, dest, page, opts, logs }) => {
    await download(page, opts({ stallMs: 300 }));
    assert.deepEqual(await readFile(dest), media);
    assert.ok(logs.some((l) => l.includes("stalled")));
    assert.match(String(mediaReqs(fake)[1]!.headers.range), /^bytes=30000-$/);
  });
});

test("total timeout -> BK_TIMEOUT, part removed", async () => {
  const media = fakeMp4(100_000);
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    res.writeHead(200, { "content-length": String(media.length) });
    let i = 0;
    const t = setInterval(() => {
      if (res.destroyed || i * 100 >= media.length) return clearInterval(t);
      res.write(media.subarray(i * 100, ++i * 100)); // trickle: never stalls, never finishes in time
    }, 20);
    res.on("close", () => clearInterval(t));
    return true;
  };
  await withFake({ media, handler }, async ({ dir, page, opts }) => {
    await rejectsCode(download(page, opts({ deadline: Date.now() + 600, stallMs: 5000 })), "BK_TIMEOUT");
    assert.deepEqual(await readdir(dir), []);
  });
});

test("deadline already passed -> BK_TIMEOUT without any request", async () => {
  await withFake({}, async ({ fake, page, opts }) => {
    await rejectsCode(download(page, opts({ deadline: Date.now() - 1 })), "BK_TIMEOUT");
    assert.equal(fake.signHits + fake.mediaHits, 0);
  });
});

test("caller abort mid-download -> abort reason rethrown, no retries, staging removed", async () => {
  const media = fakeMp4(100_000);
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    res.writeHead(200, { "content-length": String(media.length) });
    res.write(media.subarray(0, 10_000)); // then hang
    return true;
  };
  await withFake({ media, handler }, async ({ fake, dir, page, opts }) => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(download(page, opts({ signal: ac.signal })), (e: unknown) => {
      assert.ok(!(e instanceof BunkrError));
      assert.equal((e as Error).name, "AbortError");
      return true;
    });
    assert.equal(mediaReqs(fake).length, 1);
    assert.deepEqual(await readdir(dir), []);
  });
});

test("parseContentRange", () => {
  assert.deepEqual(parseContentRange("bytes 0-1023/1234765580"), { start: 0, end: 1023, total: 1234765580 });
  assert.equal(parseContentRange("bytes 0-1023/*"), null);
  assert.equal(parseContentRange("bytes 10-5/100"), null);
  assert.equal(parseContentRange("bytes 0-100/100"), null);
  assert.equal(parseContentRange(null), null);
});
