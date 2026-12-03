// End-to-end job tests against a local fake Bunkr (page + sign + media). No live network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { processJob } from "../src/index.mjs";
import { BunkrError } from "../src/bunkr.mjs";
import { parseContentRange } from "../src/download.mjs";
import {
  startFake,
  serveMedia,
  serveHalfThenDrop,
  fakeMp4,
  fixtureHtml,
  pageFor,
  tempDirs,
  testCfg,
  noSleep,
  SLUG,
  TOKEN,
  FIXTURE_TITLE,
  MEDIA_UUID,
} from "./helpers.mjs";

const ID = "100000000000000001-1";
const job = (fake) => ({ v: 1, id: ID, url: fake.pageUrl, slug: SLUG });

async function withFake(opts, fn) {
  const fake = await startFake(opts);
  const dirs = await tempDirs();
  const logs = [];
  try {
    await fn({ fake, dirs, logs, deps: { sleep: noSleep, log: (m) => logs.push(m) } });
  } finally {
    await fake.close();
    await dirs.cleanup();
  }
  return logs;
}

const noHead = (fake) => assert.ok(fake.requests.every((r) => r.method !== "HEAD"), "HEAD was sent");
const mediaReqs = (fake) => fake.requests.filter((r) => r.path.startsWith("/storage/media/"));
const destFiles = (dirs) => readdir(dirs.dest);
const rejectsCode = async (p, code) => {
  await assert.rejects(p, (e) => {
    assert.ok(e instanceof BunkrError, `not a BunkrError: ${e}`);
    assert.equal(e.code, code, e.message);
    return true;
  });
};
const noSecretsLogged = (logs) => {
  const all = logs.join("\n");
  assert.ok(!all.includes(TOKEN), "token logged");
  assert.ok(!/[?&](token|ex)=\d/.test(all) && !all.includes("token="), "signed url logged");
};

test("happy path: page -> sign -> GET, original name, size, no HEAD, referer, signed query", async () => {
  const media = fakeMp4(200_000);
  const logs = await withFake({ media }, async ({ fake, dirs, deps, logs }) => {
    const r = await processJob(job(fake), testCfg(dirs), deps);
    assert.equal(r.file, FIXTURE_TITLE);
    assert.equal(r.bytes, media.length);
    assert.deepEqual(await readFile(join(dirs.dest, r.file)), media);
    assert.deepEqual(await destFiles(dirs), [FIXTURE_TITLE]); // no .part left
    noHead(fake);
    const [m] = mediaReqs(fake);
    assert.equal(m.headers.referer, `${fake.base}/`);
    assert.equal(m.headers.range, undefined);
    const q = new URLSearchParams(m.query);
    assert.equal(q.get("token"), TOKEN);
    assert.ok(/^\d+$/.test(q.get("ex")));
    const s = fake.requests.find((x) => x.path === "/sign");
    assert.equal(new URLSearchParams(s.query).get("path"), `/storage/media/${MEDIA_UUID}.mp4`);
    assert.equal(fake.signHits, 1);
    noSecretsLogged(logs);
  });
  assert.ok(logs.length > 0);
});

test("drop mid-stream -> re-sign and resume with Range", async () => {
  const media = fakeMp4(300_000);
  let first = true;
  const handler = (req, res, ctx, u) => {
    if (u.pathname.startsWith("/storage/media/") && first) {
      first = false;
      ctx.mediaHits++;
      serveHalfThenDrop(res, media, 120_000);
      return true;
    }
    return false;
  };
  await withFake({ media, handler }, async ({ fake, dirs, deps, logs }) => {
    const r = await processJob(job(fake), testCfg(dirs), deps);
    assert.equal(r.bytes, media.length);
    assert.deepEqual(await readFile(join(dirs.dest, r.file)), media);
    const reqs = mediaReqs(fake);
    assert.equal(reqs.length, 2);
    assert.equal(reqs[0].headers.range, undefined);
    assert.match(reqs[1].headers.range, /^bytes=\d+-$/);
    assert.ok(Number(/=(\d+)-/.exec(reqs[1].headers.range)[1]) > 0);
    assert.equal(fake.signHits, 2, "must sign again for every attempt");
    noHead(fake);
    assert.ok(logs.some((l) => l.includes("resuming")));
    noSecretsLogged(logs);
  });
});

test("server ignores Range -> restart from zero, file still exact", async () => {
  const media = fakeMp4(250_000);
  let n = 0;
  const handler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    n++;
    if (n === 1) serveHalfThenDrop(res, media, 100_000);
    else {
      res.writeHead(200, { "content-length": String(media.length) }); // ignores Range
      res.end(media);
    }
    return true;
  };
  await withFake({ media, handler }, async ({ fake, dirs, deps, logs }) => {
    const r = await processJob(job(fake), testCfg(dirs), deps);
    assert.deepEqual(await readFile(join(dirs.dest, r.file)), media);
    assert.ok(mediaReqs(fake)[1].headers.range);
    assert.ok(logs.some((l) => l.includes("restarting from zero")));
  });
});

test("206 with a mismatched Content-Range -> restart from zero", async () => {
  const media = fakeMp4(250_000);
  let n = 0;
  const handler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    n++;
    if (n === 1) serveHalfThenDrop(res, media, 100_000);
    else if (req.headers.range) {
      res.writeHead(206, { "content-range": `bytes 0-${media.length - 1}/${media.length}` });
      res.end(media);
    } else serveMedia(req, res, media);
    return true;
  };
  await withFake({ media, handler }, async ({ fake, dirs, deps }) => {
    const r = await processJob(job(fake), testCfg(dirs), deps);
    assert.deepEqual(await readFile(join(dirs.dest, r.file)), media);
    assert.equal(mediaReqs(fake).length, 3);
    assert.equal(mediaReqs(fake)[2].headers.range, undefined);
  });
});

test("oversize Content-Length -> BK_TOOBIG before writing anything", async () => {
  const media = fakeMp4(50_000);
  await withFake({ media }, async ({ fake, dirs, deps }) => {
    await rejectsCode(processJob(job(fake), testCfg(dirs, { maxFileBytes: 10_000 }), deps), "BK_TOOBIG");
    assert.deepEqual(await destFiles(dirs), []);
    assert.equal(mediaReqs(fake).length, 1, "TOOBIG is final, no retries");
  });
});

test("200 without Content-Length (cleanly ended short body) -> retried, BK_HTTP, nothing kept", async () => {
  const media = fakeMp4(80_000);
  const handler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    ctx.mediaHits++;
    res.writeHead(200, { "content-type": "video/mp4" }); // chunked, no length
    res.write(media.subarray(0, 40_000));
    res.end(); // ends cleanly after half: valid ftyp head, truncated file
    return true;
  };
  await withFake({ media, handler }, async ({ fake, dirs, deps, logs }) => {
    const cfg = testCfg(dirs);
    await rejectsCode(processJob(job(fake), cfg, deps), "BK_HTTP");
    assert.equal(mediaReqs(fake).length, cfg.attempts, "retriable: every attempt re-signs and asks again");
    assert.ok(logs.some((l) => l.includes("did not announce a size")));
    assert.deepEqual(await destFiles(dirs), []);
    noHead(fake);
  });
});

test("200 without Content-Length once, then a proper answer -> ok", async () => {
  const media = fakeMp4(60_000);
  let n = 0;
  const handler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    if (n++ > 0) return false; // default server from the 2nd request on
    res.writeHead(200, { "content-type": "video/mp4" });
    res.end(media.subarray(0, 10_000));
    return true;
  };
  await withFake({ media, handler }, async ({ fake, dirs, deps }) => {
    const r = await processJob(job(fake), testCfg(dirs), deps);
    assert.equal(r.bytes, media.length);
    assert.deepEqual(await readFile(join(dirs.dest, r.file)), media);
  });
});

test("stream longer than declared -> aborted, part deleted, BK_HTTP after retries", async () => {
  const media = fakeMp4(100_000);
  const handler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    if (!req.headers.range) {
      serveHalfThenDrop(res, media, 40_000);
      return true;
    }
    const start = Number(/=(\d+)-/.exec(req.headers.range)[1]);
    // declares the rest of the file but sends 5 KB more (chunked, so the client can't trim it)
    res.writeHead(206, { "content-range": `bytes ${start}-${media.length - 1}/${media.length}` });
    res.write(media.subarray(start));
    res.end(Buffer.alloc(5000, 7));
    return true;
  };
  await withFake({ media, handler }, async ({ fake, dirs, deps, logs }) => {
    await rejectsCode(processJob(job(fake), testCfg(dirs), deps), "BK_HTTP");
    assert.deepEqual(await destFiles(dirs), []);
    assert.ok(logs.some((l) => l.includes("more data than it announced")));
    noHead(fake);
  });
});

test("short body (connection closes early every time) -> BK_HTTP, part removed", async () => {
  const media = fakeMp4(100_000);
  const handler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    res.writeHead(403, { "content-type": "application/json" });
    res.end('{"error":"forbidden"}');
    return true;
  };
  await withFake({ media, handler }, async ({ fake, dirs, deps }) => {
    const cfg = testCfg(dirs);
    await rejectsCode(processJob(job(fake), cfg, deps), "BK_HTTP");
    assert.equal(mediaReqs(fake).length, cfg.attempts);
    assert.equal(fake.signHits, cfg.attempts);
    assert.deepEqual(await destFiles(dirs), []);
  });
});

test("page redirect off the allowlist -> BK_PARSE, the other host is never contacted", async () => {
  const handler = (req, res, ctx, u) => {
    if (u.pathname.startsWith("/f/") && req.headers.host.startsWith("127.0.0.1")) {
      res.writeHead(302, { location: `http://localhost:${ctx.port}/f/${SLUG}` });
      res.end();
      return true;
    }
    return false;
  };
  await withFake({ media: fakeMp4(1000), handler }, async ({ fake, dirs, deps }) => {
    await rejectsCode(processJob(job(fake), testCfg(dirs), deps), "BK_PARSE");
    assert.equal(fake.requests.length, 1);
    assert.ok(fake.requests.every((r) => !r.headers.host.startsWith("localhost")));
  });
});

test("page redirect that stays on the allowlist is followed (<= 3 hops)", async () => {
  const media = fakeMp4(20_000);
  const handler = (req, res, ctx, u) => {
    if (u.pathname === `/f/${SLUG}`) {
      res.writeHead(301, { location: `/f/${SLUG}x` }); // relative, same host
      res.end();
      return true;
    }
    if (u.pathname === `/f/${SLUG}x`) {
      res.writeHead(200, { "content-type": "text/html" });
      fixtureHtml().then((h) => res.end(pageFor(h, ctx.base)));
      return true;
    }
    return false;
  };
  await withFake({ media, handler }, async ({ fake, dirs, deps }) => {
    const r = await processJob(job(fake), testCfg(dirs), deps);
    assert.equal(r.bytes, media.length);
  });
});

test("media redirect off the allowlist -> final BK_HTTP, not followed", async () => {
  const handler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    res.writeHead(302, { location: `http://localhost:${ctx.port}/storage/media/x.mp4` });
    res.end();
    return true;
  };
  await withFake({ media: fakeMp4(1000), handler }, async ({ fake, dirs, deps }) => {
    await rejectsCode(processJob(job(fake), testCfg(dirs), deps), "BK_HTTP");
    assert.equal(mediaReqs(fake).length, 1);
    assert.ok(fake.requests.every((r) => !r.headers.host.startsWith("localhost")));
  });
});

test("non-video body -> BK_TYPE, nothing kept", async () => {
  const body = Buffer.from("<!DOCTYPE html><html><body>" + "x".repeat(5000) + "</body></html>");
  await withFake({ media: body }, async ({ fake, dirs, deps }) => {
    await rejectsCode(processJob(job(fake), testCfg(dirs), deps), "BK_TYPE");
    assert.deepEqual(await destFiles(dirs), []);
    assert.equal(mediaReqs(fake).length, 1, "BK_TYPE is final");
  });
});

test("changed page layout -> BK_PARSE, no sign or media request", async () => {
  const html = (await fixtureHtml()).replace(/var jsCDN[^\n]*\n/, "");
  await withFake({ media: fakeMp4(1000), pageHtml: html }, async ({ fake, dirs, deps }) => {
    await rejectsCode(processJob(job(fake), testCfg(dirs), deps), "BK_PARSE");
    assert.equal(fake.signHits + fake.mediaHits, 0);
  });
});

test("page 404 -> BK_PARSE without retries", async () => {
  const handler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/f/")) return false;
    ctx.pageHits++;
    res.writeHead(404);
    res.end("File not found");
    return true;
  };
  await withFake({ media: fakeMp4(1000), handler }, async ({ fake, dirs, deps }) => {
    await rejectsCode(processJob(job(fake), testCfg(dirs), deps), "BK_PARSE");
    assert.equal(fake.pageHits, 1);
  });
});

test("page 503 -> retried, then succeeds", async () => {
  const media = fakeMp4(10_000);
  let n = 0;
  const handler = (req, res, ctx, u) => {
    if (u.pathname.startsWith("/f/") && n++ < 2) {
      res.writeHead(503);
      res.end("busy");
      return true;
    }
    return false;
  };
  await withFake({ media, handler }, async ({ fake, dirs, deps }) => {
    const r = await processJob(job(fake), testCfg(dirs), deps);
    assert.equal(r.bytes, media.length);
  });
});

test("sign/media host not on the allowlist -> BK_PARSE, never contacted", async () => {
  const base = "http://127.0.0.1:1"; // placeholder, replaced below
  for (const which of ["sign", "media"]) {
    const html = await fixtureHtml();
    await withFake({ media: fakeMp4(1000) }, async ({ fake, dirs, deps }) => {
      const page =
        which === "sign"
          ? pageFor(html, fake.base, { signUrl: "https://evil.cdn.cr.attacker.com/sign" })
          : pageFor(html, fake.base, { cdnUrl: "https://media-1.scdn.st.evil.com/storage/media/a.mp4" });
      const handler = (req, res, ctx, u) => {
        if (!u.pathname.startsWith("/f/")) return false;
        res.writeHead(200);
        res.end(page);
        return true;
      };
      const f2 = await startFake({ media: fakeMp4(1000), handler });
      try {
        await rejectsCode(processJob({ v: 1, id: ID, url: f2.pageUrl, slug: SLUG }, testCfg(dirs), deps), "BK_PARSE");
        assert.equal(f2.requests.length, 1);
      } finally {
        await f2.close();
      }
    });
    void base;
  }
});

test("sign failures -> BK_SIGN after all attempts", async () => {
  const handler = (req, res, ctx, u) => {
    if (u.pathname !== "/sign") return false;
    ctx.signHits++;
    res.writeHead(500);
    res.end("err");
    return true;
  };
  await withFake({ media: fakeMp4(1000), handler }, async ({ fake, dirs, deps }) => {
    const cfg = testCfg(dirs);
    await rejectsCode(processJob(job(fake), cfg, deps), "BK_SIGN");
    assert.equal(fake.signHits, cfg.attempts);
    assert.equal(fake.mediaHits, 0);
  });
});

test("sign answer without a valid token -> BK_SIGN", async () => {
  const handler = (req, res, ctx, u) => {
    if (u.pathname !== "/sign") return false;
    res.writeHead(200);
    res.end('{"token":"bad token!","ex":"soon"}');
    return true;
  };
  await withFake({ media: fakeMp4(1000), handler }, async ({ fake, dirs, deps }) => {
    await rejectsCode(processJob(job(fake), testCfg(dirs), deps), "BK_SIGN");
  });
});

test("slug on the page differs from the job -> BK_PARSE", async () => {
  const html = (await fixtureHtml()).replace(`var jsSlug        = "${SLUG}"`, 'var jsSlug = "otherSlug123"');
  await withFake({ media: fakeMp4(1000) }, async ({ fake, dirs, deps }) => {
    const handler = (req, res, ctx, u) => {
      if (!u.pathname.startsWith("/f/")) return false;
      res.writeHead(200);
      res.end(pageFor(html, ctx.base));
      return true;
    };
    const f2 = await startFake({ media: fakeMp4(1000), handler });
    try {
      await rejectsCode(processJob({ v: 1, id: ID, url: f2.pageUrl, slug: SLUG }, testCfg(dirs), deps), "BK_PARSE");
    } finally {
      await f2.close();
    }
    void fake;
  });
});

test("stall (no bytes) -> aborted and resumed", async () => {
  const media = fakeMp4(100_000);
  let n = 0;
  const handler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/storage/media/")) return false;
    if (n++ === 0) {
      res.writeHead(200, { "content-length": String(media.length) });
      res.write(media.subarray(0, 30_000)); // then hang
      return true;
    }
    serveMedia(req, res, media);
    return true;
  };
  await withFake({ media, handler }, async ({ fake, dirs, deps, logs }) => {
    const r = await processJob(job(fake), testCfg(dirs, { stallMs: 300 }), deps);
    assert.deepEqual(await readFile(join(dirs.dest, r.file)), media);
    assert.ok(logs.some((l) => l.includes("stalled")));
    assert.match(mediaReqs(fake)[1].headers.range, /^bytes=30000-$/);
  });
});

test("total timeout -> BK_TIMEOUT, part removed", async () => {
  const media = fakeMp4(100_000);
  const handler = (req, res, ctx, u) => {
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
  await withFake({ media, handler }, async ({ fake, dirs, deps }) => {
    await rejectsCode(processJob(job(fake), testCfg(dirs, { totalTimeoutMs: 600, stallMs: 5000 }), deps), "BK_TIMEOUT");
    assert.deepEqual(await destFiles(dirs), []);
  });
});

test("parseContentRange", () => {
  assert.deepEqual(parseContentRange("bytes 0-1023/1234765580"), { start: 0, end: 1023, total: 1234765580 });
  assert.equal(parseContentRange("bytes 0-1023/*"), null);
  assert.equal(parseContentRange("bytes 10-5/100"), null);
  assert.equal(parseContentRange("bytes 0-100/100"), null);
  assert.equal(parseContentRange(null), null);
});
