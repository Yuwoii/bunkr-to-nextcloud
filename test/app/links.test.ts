// Bunkr link parser (src/links.ts): pure, no I/O.

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  BUNKR_JOB_ID_RE,
  DEFAULT_BUNKR_HOST_RE,
  anchoredRe,
  bunkrHostRe,
  extractUrls,
  formatLinkErrors,
  jobId,
  messageIdOfJob,
  parseBunkrLinks,
} from "../../src/links.js";

const codes = (t: string) => parseBunkrLinks(t).errors.map((e) => e.code);

describe("extractUrls", () => {
  test("unwraps <…>, strips trailing punctuation, keeps order", () => {
    assert.deepEqual(extractUrls("a <https://bunkr.cr/f/abcdef1> b https://x.y/z. (https://bunkr.si/f/QWERTY12)"), [
      "https://bunkr.cr/f/abcdef1",
      "https://x.y/z",
      "https://bunkr.si/f/QWERTY12",
    ]);
  });
  test("markdown link [t](url) and bold", () => {
    assert.deepEqual(extractUrls("[vid](https://bunkr.cr/f/abcdef1) **https://bunkr.cr/f/zzzzzz9**"), ["https://bunkr.cr/f/abcdef1", "https://bunkr.cr/f/zzzzzz9"]);
  });
  test("no urls", () => {
    assert.deepEqual(extractUrls("hello bunkr.cr/f/abcdef1"), []);
  });
});

describe("parseBunkrLinks: accepted single-file links", () => {
  test("the fixture link", () => {
    const r = parseBunkrLinks("https://bunkr.cr/f/AbCdEf123456");
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.jobs, [{ n: 1, url: "https://bunkr.cr/f/AbCdEf123456", host: "bunkr.cr", slug: "AbCdEf123456" }]);
  });
  test("normalises http → https, drops query/fragment, lower-cases host, keeps www", () => {
    const r = parseBunkrLinks("http://WWW.Bunkr.SI/f/AbCdEf123456?x=1#frag");
    assert.deepEqual(r.errors, []);
    assert.equal(r.jobs[0]!.url, "https://www.bunkr.si/f/AbCdEf123456");
  });
  test("rotating TLDs and bunkrr", () => {
    for (const h of ["bunkr.cr", "bunkr.si", "bunkr.fi", "bunkr.ru", "bunkr.ph", "bunkr.site", "bunkr.black", "bunkrr.su"]) {
      const r = parseBunkrLinks(`https://${h}/f/abcdef12`);
      assert.equal(r.jobs.length, 1, h);
      assert.deepEqual(r.errors, [], h);
    }
  });
  test("link suppression <…> and surrounding text + bot mention", () => {
    const r = parseBunkrLinks("<@1222222222222222222> please grab <https://bunkr.cr/f/abcdef12> thanks!");
    assert.deepEqual(r.errors, []);
    assert.equal(r.jobs.length, 1);
  });
  test("non-Bunkr URLs next to a Bunkr link are ignored", () => {
    const r = parseBunkrLinks("https://example.com/x https://bunkr.cr/f/abcdef12 https://youtube.com/watch?v=1");
    assert.deepEqual(r.errors, []);
    assert.equal(r.jobs.length, 1);
  });
  test("same slug twice → one job", () => {
    const r = parseBunkrLinks("https://bunkr.cr/f/abcdef12 https://bunkr.si/f/abcdef12");
    assert.equal(r.jobs.length, 1);
    assert.deepEqual(r.errors, []);
  });
  test("jobs numbered 1..n in message order", () => {
    const r = parseBunkrLinks("https://bunkr.cr/f/aaaaaa1 https://bunkr.cr/a/album1 https://bunkr.cr/f/bbbbbb2");
    assert.deepEqual(
      r.jobs.map((j) => [j.n, j.slug]),
      [
        [1, "aaaaaa1"],
        [2, "bbbbbb2"],
      ],
    );
  });
});

describe("parseBunkrLinks: errors", () => {
  test("album → BK_ALBUM, nothing queued", () => {
    const r = parseBunkrLinks("https://bunkr.cr/a/SomeAlbum");
    assert.deepEqual(r.jobs, []);
    assert.deepEqual(codes("https://bunkr.cr/a/SomeAlbum"), ["BK_ALBUM"]);
    assert.match(formatLinkErrors(r.errors), /^❌ BK_ALBUM: albums aren't supported, paste the single-file links$/);
  });
  test("two albums → one line with a count", () => {
    const r = parseBunkrLinks("https://bunkr.cr/a/one https://bunkr.si/a/two");
    assert.equal(r.errors.length, 1);
    assert.match(formatLinkErrors(r.errors), /\(2 links\)$/);
  });
  test("no URL at all / non-Bunkr only → BK_BADURL with usage hint", () => {
    for (const t of ["", "hello", "https://example.com/x", "bunkr.cr/f/abcdef12 (no scheme)", "ftp://bunkr.cr/f/abcdef12"]) {
      const r = parseBunkrLinks(t);
      assert.deepEqual(r.jobs, [], t);
      assert.deepEqual(r.errors.map((e) => e.code), ["BK_BADURL"], t);
      assert.match(r.errors[0]!.message, /single-file link like/);
    }
  });
  test("Bunkr host with another path → BK_BADURL", () => {
    for (const p of ["/", "/v/abcdef12", "/f/", "/f/abc", "/f/abcdef12/extra", "/f/abc-def12", "/f/" + "a".repeat(33), "/i/abcdef12"]) {
      assert.deepEqual(codes(`https://bunkr.cr${p}`), ["BK_BADURL"], p);
    }
  });
  test("userinfo or a port on a Bunkr host → BK_BADURL", () => {
    assert.deepEqual(codes("https://user:pw@bunkr.cr/f/abcdef12"), ["BK_BADURL"]);
    assert.deepEqual(codes("https://bunkr.cr:8443/f/abcdef12"), ["BK_BADURL"]);
  });
  test("look-alike hosts are not Bunkr (→ only 'no Bunkr link')", () => {
    for (const h of ["bunkr.cr.evil.com", "evilbunkr.cr", "bunkr.toolongtld", "bunkrrr.cr", "sub.bunkr.cr"]) {
      const r = parseBunkrLinks(`https://${h}/f/abcdef12`);
      assert.deepEqual(r.jobs, [], h);
      assert.match(r.errors[0]!.message, /no Bunkr link/, h);
    }
  });
  test("userinfo trick: the real host decides", () => {
    const r = parseBunkrLinks("https://bunkr.cr@evil.com/f/abcdef12");
    assert.deepEqual(r.jobs, []);
    assert.match(r.errors[0]!.message, /no Bunkr link/);
  });
  test("mixed: valid + album + bad → jobs for the valid ones, one error line per kind", () => {
    const r = parseBunkrLinks("https://bunkr.cr/f/aaaaaa1 https://bunkr.cr/a/alb https://bunkr.cr/v/xyz https://bunkr.cr/f/bbbbbb2");
    assert.equal(r.jobs.length, 2);
    assert.deepEqual(r.errors.map((e) => e.code), ["BK_ALBUM", "BK_BADURL"]);
    const out = formatLinkErrors(r.errors);
    assert.equal(out.split("\n").length, 2);
    assert.doesNotMatch(out, /bunkr\.cr\/v/); // never echoes the user's URL
  });
  test("more than 5 links → first 5 queued, the rest reported", () => {
    const links = Array.from({ length: 7 }, (_, i) => `https://bunkr.cr/f/slug00${i}x`).join(" ");
    const r = parseBunkrLinks(links);
    assert.deepEqual(r.jobs.map((j) => j.n), [1, 2, 3, 4, 5]);
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0]!.code, "BK_BADURL");
    assert.equal(r.errors[0]!.count, 2);
    assert.match(r.errors[0]!.message, /max 5 links/);
  });
});

describe("ids and host regex", () => {
  test("jobId / messageIdOfJob", () => {
    assert.equal(jobId("100000000000000042", 3), "100000000000000042-3");
    assert.throws(() => jobId("100000000000000042", 6));
    assert.throws(() => jobId("abc", 1));
    assert.equal(messageIdOfJob("100000000000000042-2"), "100000000000000042");
    assert.equal(messageIdOfJob("../x-1"), undefined);
    assert.ok(BUNKR_JOB_ID_RE.test("100000000000000042-5"));
    assert.ok(!BUNKR_JOB_ID_RE.test("100000000000000042-0"));
  });
  test("bunkrHostRe: env override, unset → default, invalid/unanchored → throws", () => {
    assert.equal(bunkrHostRe(undefined), DEFAULT_BUNKR_HOST_RE);
    assert.equal(bunkrHostRe(""), DEFAULT_BUNKR_HOST_RE);
    assert.throws(() => bunkrHostRe("^(($"), /not a valid regular expression/);
    assert.throws(() => bunkrHostRe("(("), /anchored/);
    assert.throws(() => bunkrHostRe("bunkr\\.example"), /anchored/);
    assert.throws(() => bunkrHostRe("^bunkr\\.example"), /anchored/);
    const re = bunkrHostRe("^bunkr\\.example$");
    assert.equal(parseBunkrLinks("https://bunkr.example/f/abcdef12", re).jobs.length, 1);
    assert.equal(parseBunkrLinks("https://bunkr.cr/f/abcdef12", re).jobs.length, 0);
  });
});

describe("anchoredRe", () => {
  test("names the variable in errors; unset → fallback", () => {
    const fb = /^x$/;
    assert.equal(anchoredRe("BUNKR_SIGN_HOST_RE", undefined, fb), fb);
    assert.equal(anchoredRe("BUNKR_SIGN_HOST_RE", "  ", fb), fb);
    assert.throws(() => anchoredRe("BUNKR_SIGN_HOST_RE", "a\\.b", fb), /BUNKR_SIGN_HOST_RE must be anchored/);
    assert.throws(() => anchoredRe("BUNKR_MEDIA_HOST_RE", "^[$", fb), /BUNKR_MEDIA_HOST_RE is not a valid/);
    assert.ok(anchoredRe("X", "^a\\.b$", fb).test("a.b"));
  });
});
