import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePage, checkUrl, loadConfig, redact, BunkrError, DEFAULTS } from "../src/bunkr.mjs";
import { fixtureHtml, FIXTURE_TITLE, FIXTURE_TITLE_RAW, SLUG, MEDIA_UUID } from "./helpers.mjs";
import { decodeEntities } from "../src/names.mjs";

test("parser: fixture gives title, jsCDN, signUrl, slug, type", async () => {
  const p = parsePage(await fixtureHtml());
  assert.equal(p.title, FIXTURE_TITLE_RAW, "title is returned still HTML-encoded");
  assert.equal(decodeEntities(p.title), FIXTURE_TITLE);
  assert.equal(p.cdnUrl, `https://media-1.scdn.st/storage/media/${MEDIA_UUID}.mp4`, "JSON-escaped slashes decoded");
  assert.equal(p.signUrl, "https://glb-apisign.cdn.cr/sign");
  assert.equal(p.slug, SLUG);
  assert.equal(p.type, "video/mp4");
});

test("parser: changed layout -> BK_PARSE", async () => {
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
  for (const h of cases) {
    assert.throws(() => parsePage(h), (e) => e instanceof BunkrError && e.code === "BK_PARSE" && e.final);
  }
});

test("parser: og:title optional, attribute order and quotes don't matter", () => {
  const vars = 'var jsCDN = "https:\\/\\/media-1.scdn.st\\/a.mp4"; var signUrl = "https://x.cdn.cr/sign";';
  assert.equal(parsePage(`<script>${vars}</script>`).title, null);
  const p = parsePage(`<meta content='A &amp; B.mp4' property='og:title'><script>${vars}</script>`);
  assert.equal(decodeEntities(p.title), "A & B.mp4");
});

test("allowlists: defaults accept the real hosts", () => {
  const cfg = loadConfig({});
  assert.ok(checkUrl("https://bunkr.cr/f/AbCdEf123456", cfg.pageHostRe, cfg));
  assert.ok(checkUrl("https://www.bunkr.si/f/abc123", cfg.pageHostRe, cfg));
  assert.ok(checkUrl("https://bunkrr.su/f/abc123", cfg.pageHostRe, cfg));
  assert.ok(checkUrl("https://bunkr.black/f/abc123", cfg.pageHostRe, cfg));
  assert.ok(checkUrl("https://glb-apisign.cdn.cr/sign", cfg.signHostRe, cfg));
  assert.ok(checkUrl("https://media-1.scdn.st/storage/media/x.mp4", cfg.mediaHostRe, cfg));
  assert.ok(checkUrl("https://i-burger.cdn.cr/x.mp4", cfg.mediaHostRe, cfg));
});

test("allowlists: reject lookalikes, http, userinfo, ports, junk", () => {
  const cfg = loadConfig({});
  const bad = [
    ["https://evil.cdn.cr.attacker.com/sign", cfg.signHostRe],
    ["https://evil.cdn.cr.attacker.com/x.mp4", cfg.mediaHostRe],
    ["https://media-1.scdn.st.evil.com/x.mp4", cfg.mediaHostRe],
    ["https://cdn.cr/x.mp4", cfg.mediaHostRe],
    ["https://a.b.cdn.cr/sign", cfg.signHostRe],
    ["http://media-1.scdn.st/x.mp4", cfg.mediaHostRe],
    ["http://bunkr.cr/f/abc123", cfg.pageHostRe],
    ["https://user@media-1.scdn.st/x.mp4", cfg.mediaHostRe],
    ["https://user:pw@bunkr.cr/f/abc123", cfg.pageHostRe],
    ["https://media-1.scdn.st@evil.com/x.mp4", cfg.mediaHostRe],
    ["https://bunkr.cr:8443/f/abc123", cfg.pageHostRe],
    ["https://bunkr.cr.evil.com/f/abc123", cfg.pageHostRe],
    ["https://xbunkr.cr/f/abc123", cfg.pageHostRe],
    ["https://bunkr.toolongtld/f/abc123", cfg.pageHostRe],
    ["ftp://bunkr.cr/f/abc123", cfg.pageHostRe],
    ["javascript:alert(1)", cfg.pageHostRe],
    ["not a url", cfg.pageHostRe],
  ];
  for (const [u, re] of bad) assert.equal(checkUrl(u, re, cfg), false, u);
});

test("allowlists: http only with the test-only flag, which env can't set", () => {
  const cfg = loadConfig({ BUNKR_ALLOW_INSECURE: "1", allowInsecure: "true" });
  assert.equal(cfg.allowInsecure, false);
  assert.equal(checkUrl("http://127.0.0.1:8080/x", /^127\.0\.0\.1$/, cfg), false);
  assert.equal(checkUrl("http://127.0.0.1:8080/x", /^127\.0\.0\.1$/, { allowInsecure: true }), true);
});

test("config: defaults, overrides, unanchored regex and bad numbers rejected", () => {
  const cfg = loadConfig({});
  assert.equal(cfg.attempts, 4);
  assert.deepEqual(cfg.backoffMs, [10_000, 60_000, 300_000]);
  assert.equal(cfg.stallMs, 120_000);
  assert.equal(cfg.totalTimeoutMs, 120 * 60_000);
  assert.equal(cfg.maxFileBytes, 5 * 1024 ** 3);
  assert.equal(cfg.minFreeBytes, 20 * 1024 ** 3);
  assert.equal(cfg.dest, "/dest");
  assert.equal(cfg.rescanDir, "/rescan");
  assert.equal(loadConfig({ BUNKR_RESCAN_DIR: "off" }).rescanDir, null);
  assert.equal(cfg.pollMs, 5000);
  assert.equal(DEFAULTS.BUNKR_PAGE_HOST_RE, "^(www\\.)?bunkrr?\\.[a-z]{2,6}$");
  assert.equal(loadConfig({ BUNKR_ATTEMPTS: "2" }).attempts, 2);
  assert.throws(() => loadConfig({ BUNKR_MEDIA_HOST_RE: "scdn\\.st" }), /anchored/);
  assert.throws(() => loadConfig({ BUNKR_ATTEMPTS: "zero" }));
  assert.throws(() => loadConfig({ BUNKR_POLL_MS: "-1" }));
});

test("redact: strips query strings, token/ex params and long hex", () => {
  const s = redact("GET https://media-1.scdn.st/storage/media/a.mp4?token=0123456789abcdef0123456789abcdef01234567&ex=1796258800 failed");
  assert.ok(!s.includes("0123456789abcdef"));
  assert.ok(!s.includes("1796258800"));
  assert.ok(s.includes("https://media-1.scdn.st/storage/media/a.mp4"));
  assert.ok(!redact("token=abc ex=123").includes("abc"));
});
