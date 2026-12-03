import { test } from "node:test";
import assert from "node:assert/strict";
import {
  anchoredRe,
  checkUrl,
  defaultHostRules,
  fetchAndParse,
  parsePage,
  DEFAULT_PAGE_HOST_RE,
  DEFAULT_SIGN_HOST_RE,
  DEFAULT_MEDIA_HOST_RE,
} from "../../src/bunkr/page.js";
import { BunkrError } from "../../src/errors.js";
import {
  fixtureHtml,
  pageFor,
  startFake,
  testRules,
  FIXTURE_TITLE,
  SLUG,
  MEDIA_UUID,
  type FakeHandler,
} from "../helpers/fake-bunkr.js";

const isCode = (code: string, final?: boolean) => (e: unknown) => {
  assert.ok(e instanceof BunkrError, `not a BunkrError: ${String(e)}`);
  assert.equal(e.code, code, e.message);
  if (final !== undefined) assert.equal(e.final, final, `final should be ${final}`);
  return true;
};

async function withFake(o: Parameters<typeof startFake>[0], fn: (f: Awaited<ReturnType<typeof startFake>>) => Promise<void>) {
  const fake = await startFake(o);
  try {
    await fn(fake);
  } finally {
    await fake.close();
  }
}

// ---- parser -------------------------------------------------------------------------------------------------

test("parser: fixture gives decoded title, jsCDN, signUrl, slug, type", async () => {
  const p = parsePage(await fixtureHtml());
  assert.equal(p.title, FIXTURE_TITLE, "title is HTML-decoded once");
  assert.equal(p.cdnUrl, `https://media-1.scdn.st/storage/media/${MEDIA_UUID}.mp4`, "JSON-escaped slashes decoded");
  assert.equal(p.signUrl, "https://glb-apisign.cdn.cr/sign");
  assert.equal(p.slug, SLUG);
  assert.equal(p.type, "video/mp4");
});

test("parser: changed layout -> BK_PARSE (final)", async () => {
  const html = await fixtureHtml();
  const cases = [
    html.replace(/var jsCDN[^\n]*\n/, ""), // jsCDN removed
    html.replace(/var signUrl[^\n]*\n/, ""), // signUrl removed
    html.replace(/var jsCDN/, "let jsCDN"), // declared differently
    html.replace(/var jsCDN\s*=\s*"[^"]*";/, 'var jsCDN = "https:\\/\\/a.scdn.st\\/x.mp4"; var jsCDN = "https:\\/\\/b.scdn.st\\/y.mp4";'), // ambiguous
    html.replace(/var jsCDN\s*=\s*"[^"]*";/, 'var jsCDN = "https:\\x2f\\x2fa.scdn.st";'), // non-JSON escape
    "<html><head><title>File not found</title></head><body>404</body></html>",
    "",
  ];
  for (const h of cases) assert.throws(() => parsePage(h), isCode("BK_PARSE", true));
});

test("parser: og:title optional (-> \"\"), attribute order and quotes don't matter", () => {
  const vars = 'var jsCDN = "https:\\/\\/media-1.scdn.st\\/a.mp4"; var signUrl = "https://x.cdn.cr/sign";';
  assert.equal(parsePage(`<script>${vars}</script>`).title, "");
  assert.equal(parsePage(`<script>${vars}</script>`).slug, null);
  const p = parsePage(`<meta content='A &amp; B.mp4' property='og:title'><script>${vars}</script>`);
  assert.equal(p.title, "A & B.mp4");
});

// ---- allowlists ---------------------------------------------------------------------------------------------

test("allowlists: defaults accept the real hosts", () => {
  const r = defaultHostRules();
  assert.ok(checkUrl("https://bunkr.cr/f/AbCdEf123456", r.page));
  assert.ok(checkUrl("https://www.bunkr.si/f/abc123", r.page));
  assert.ok(checkUrl("https://bunkrr.su/f/abc123", r.page));
  assert.ok(checkUrl("https://bunkr.black/f/abc123", r.page));
  assert.ok(checkUrl("https://glb-apisign.cdn.cr/sign", r.sign));
  assert.ok(checkUrl("https://media-1.scdn.st/storage/media/x.mp4", r.media));
  assert.ok(checkUrl("https://i-burger.cdn.cr/x.mp4", r.media));
});

test("allowlists: reject lookalikes, http, userinfo, ports, junk", () => {
  const r = defaultHostRules();
  const bad: Array<[string, RegExp]> = [
    ["https://evil.cdn.cr.attacker.com/sign", r.sign],
    ["https://evil.cdn.cr.attacker.com/x.mp4", r.media],
    ["https://media-1.scdn.st.evil.com/x.mp4", r.media],
    ["https://cdn.cr/x.mp4", r.media],
    ["https://a.b.cdn.cr/sign", r.sign],
    ["http://media-1.scdn.st/x.mp4", r.media],
    ["http://bunkr.cr/f/abc123", r.page],
    ["https://user@media-1.scdn.st/x.mp4", r.media],
    ["https://user:pw@bunkr.cr/f/abc123", r.page],
    ["https://media-1.scdn.st@evil.com/x.mp4", r.media],
    ["https://bunkr.cr:8443/f/abc123", r.page],
    ["https://bunkr.cr.evil.com/f/abc123", r.page],
    ["https://xbunkr.cr/f/abc123", r.page],
    ["https://bunkr.toolongtld/f/abc123", r.page],
    ["ftp://bunkr.cr/f/abc123", r.page],
    ["javascript:alert(1)", r.page],
    ["not a url", r.page],
  ];
  for (const [u, re] of bad) assert.equal(checkUrl(u, re), false, u);
});

test("allowlists: http/ports only with the test-only allowInsecure flag", () => {
  assert.equal(checkUrl("http://127.0.0.1:8080/x", /^127\.0\.0\.1$/), false);
  assert.equal(checkUrl("https://127.0.0.1:8080/x", /^127\.0\.0\.1$/), false);
  assert.equal(checkUrl("http://127.0.0.1:8080/x", /^127\.0\.0\.1$/, { allowInsecure: true }), true);
  assert.equal(checkUrl("ftp://127.0.0.1/x", /^127\.0\.0\.1$/, { allowInsecure: true }), false);
  assert.equal(checkUrl("http://u:p@127.0.0.1/x", /^127\.0\.0\.1$/, { allowInsecure: true }), false);
  assert.equal(defaultHostRules().allowInsecure, undefined);
});

test("anchoredRe: defaults are anchored; unanchored or invalid rejected", () => {
  for (const [n, s] of [["P", DEFAULT_PAGE_HOST_RE], ["S", DEFAULT_SIGN_HOST_RE], ["M", DEFAULT_MEDIA_HOST_RE]] as const) {
    assert.ok(anchoredRe(n, s) instanceof RegExp);
  }
  assert.equal(DEFAULT_PAGE_HOST_RE, "^(www\\.)?bunkrr?\\.[a-z]{2,6}$");
  assert.throws(() => anchoredRe("BUNKR_MEDIA_HOST_RE", "scdn\\.st"), /BUNKR_MEDIA_HOST_RE must be anchored/);
  assert.throws(() => anchoredRe("X", "^scdn\\.st"), /anchored/);
  assert.throws(() => anchoredRe("X", "^(unclosed$"), /not a valid/);
});

// ---- fetchAndParse against a fake server --------------------------------------------------------------------

test("fetchAndParse: happy path returns the parsed page + finalUrl, GET only, no redirects followed blindly", async () => {
  await withFake({}, async (fake) => {
    const p = await fetchAndParse(fake.pageUrl, testRules(), {});
    assert.equal(p.title, FIXTURE_TITLE);
    assert.equal(p.slug, SLUG);
    assert.equal(p.cdnUrl, `${fake.base}/storage/media/${MEDIA_UUID}.mp4`);
    assert.equal(p.signUrl, `${fake.base}/sign`);
    assert.equal(p.finalUrl, fake.pageUrl);
    assert.equal(fake.requests.length, 1, "only the page is fetched");
    assert.equal(fake.requests[0]!.method, "GET");
  });
});

test("fetchAndParse: http / ports rejected without allowInsecure, nothing contacted", async () => {
  await withFake({}, async (fake) => {
    const { allowInsecure: _drop, ...strict } = testRules();
    await assert.rejects(fetchAndParse(fake.pageUrl, strict, {}), isCode("BK_PARSE", true));
    assert.equal(fake.requests.length, 0);
  });
});

test("page redirect off the allowlist -> BK_PARSE, the other host is never contacted", async () => {
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (u.pathname.startsWith("/f/") && req.headers.host?.startsWith("127.0.0.1")) {
      res.writeHead(302, { location: `http://localhost:${ctx.port}/f/${SLUG}` });
      res.end();
      return true;
    }
    return false;
  };
  await withFake({ handler }, async (fake) => {
    await assert.rejects(fetchAndParse(fake.pageUrl, testRules(), {}), isCode("BK_PARSE", true));
    assert.equal(fake.requests.length, 1);
    assert.ok(fake.requests.every((r) => !r.headers.host?.startsWith("localhost")));
  });
});

test("page redirect that stays on the allowlist is followed (<= 3 hops), finalUrl updated", async () => {
  const handler: FakeHandler = async (req, res, ctx, u) => {
    if (u.pathname === `/f/${SLUG}`) {
      res.writeHead(301, { location: `/f/${SLUG}x` }); // relative, same host
      res.end();
      return true;
    }
    if (u.pathname === `/f/${SLUG}x`) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(pageFor(await fixtureHtml(), ctx.base));
      return true;
    }
    return false;
  };
  await withFake({ handler }, async (fake) => {
    const p = await fetchAndParse(fake.pageUrl, testRules(), {});
    assert.equal(p.finalUrl, `${fake.pageUrl}x`);
    assert.equal(p.slug, SLUG, "slug compared with the ORIGINAL link");
  });
});

test("page redirect loop -> BK_PARSE after 3 hops", async () => {
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/f/")) return false;
    res.writeHead(302, { location: `/f/${SLUG}${ctx.requests.length}` });
    res.end();
    return true;
  };
  await withFake({ handler }, async (fake) => {
    await assert.rejects(fetchAndParse(fake.pageUrl, testRules(), {}), isCode("BK_PARSE", true));
    assert.equal(fake.requests.length, 4); // original + 3 hops
  });
});

test("changed page layout -> BK_PARSE, no sign or media request", async () => {
  const html = (await fixtureHtml()).replace(/var jsCDN[^\n]*\n/, "");
  await withFake({ pageHtml: html }, async (fake) => {
    await assert.rejects(fetchAndParse(fake.pageUrl, testRules(), {}), isCode("BK_PARSE", true));
    assert.equal(fake.signHits + fake.mediaHits, 0);
  });
});

test("page 404/410 -> final BK_PARSE", async () => {
  for (const status of [404, 410]) {
    const handler: FakeHandler = (req, res, ctx, u) => {
      if (!u.pathname.startsWith("/f/")) return false;
      ctx.pageHits++;
      res.writeHead(status);
      res.end("File not found");
      return true;
    };
    await withFake({ handler }, async (fake) => {
      await assert.rejects(fetchAndParse(fake.pageUrl, testRules(), {}), isCode("BK_PARSE", true));
      assert.equal(fake.pageHits, 1);
    });
  }
});

test("page 503 -> retriable BK_HTTP (not final); a retry then succeeds", async () => {
  let n = 0;
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (u.pathname.startsWith("/f/") && n++ < 1) {
      res.writeHead(503);
      res.end("busy <secret body>");
      return true;
    }
    return false;
  };
  await withFake({ handler }, async (fake) => {
    await assert.rejects(fetchAndParse(fake.pageUrl, testRules(), {}), (e: unknown) => {
      isCode("BK_HTTP", false)(e);
      assert.ok(!(e as Error).message.includes("secret") && !(e as Error).message.includes("127.0.0.1"));
      return true;
    });
    const p = await fetchAndParse(fake.pageUrl, testRules(), {});
    assert.equal(p.slug, SLUG);
  });
});

test("page network error -> retriable BK_HTTP", async () => {
  const fetchImpl = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  await assert.rejects(
    fetchAndParse("http://127.0.0.1:9/f/AbCdEf123456", testRules(), { fetchImpl }),
    isCode("BK_HTTP", false),
  );
});

test("page over the 5 MB cap -> final BK_PARSE", async () => {
  const big = (await fixtureHtml()) + "<!--" + "x".repeat(5 * 1024 * 1024) + "-->";
  await withFake({ pageHtml: big }, async (fake) => {
    await assert.rejects(fetchAndParse(fake.pageUrl, testRules(), {}), isCode("BK_PARSE", true));
  });
});

test("sign/media host not on the allowlist -> BK_PARSE, never contacted", async () => {
  const html = await fixtureHtml();
  for (const which of ["sign", "media"] as const) {
    let page = "";
    const handler: FakeHandler = (req, res, ctx, u) => {
      if (!u.pathname.startsWith("/f/")) return false;
      res.writeHead(200);
      res.end(page);
      return true;
    };
    await withFake({ handler }, async (fake) => {
      page =
        which === "sign"
          ? pageFor(html, fake.base, { signUrl: "https://evil.cdn.cr.attacker.com/sign" })
          : pageFor(html, fake.base, { cdnUrl: "https://media-1.scdn.st.evil.com/storage/media/a.mp4" });
      await assert.rejects(fetchAndParse(fake.pageUrl, testRules(), {}), isCode("BK_PARSE", true));
      assert.equal(fake.requests.length, 1);
    });
  }
});

test("slug on the page differs from the link (or expectedSlug) -> BK_PARSE", async () => {
  const html = (await fixtureHtml()).replace(`var jsSlug        = "${SLUG}"`, 'var jsSlug = "otherSlug123"');
  const handler: FakeHandler = (req, res, ctx, u) => {
    if (!u.pathname.startsWith("/f/")) return false;
    res.writeHead(200);
    res.end(pageFor(html, ctx.base));
    return true;
  };
  await withFake({ handler }, async (fake) => {
    await assert.rejects(fetchAndParse(fake.pageUrl, testRules(), {}), isCode("BK_PARSE", true));
    const p = await fetchAndParse(fake.pageUrl, testRules(), { expectedSlug: "otherSlug123" });
    assert.equal(p.slug, "otherSlug123");
  });
});

test("caller abort -> rethrows the abort reason (not a BunkrError)", async () => {
  const handler: FakeHandler = (req, res, ctx, u) => u.pathname.startsWith("/f/"); // never answers
  await withFake({ handler }, async (fake) => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(fetchAndParse(fake.pageUrl, testRules(), { signal: ac.signal }), (e: unknown) => {
      assert.ok(!(e instanceof BunkrError));
      assert.equal((e as Error).name, "AbortError");
      return true;
    });
  });
});
