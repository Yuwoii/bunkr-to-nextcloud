// Test helpers: a local fake Bunkr (page + sign + media) on 127.0.0.1. No live network.
import http from "node:http";
import { mkdtemp, readFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { loadConfig } from "../src/bunkr.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const FIXTURE = join(here, "fixtures", "sample-page.html");
// The fixture is synthetic: og:title is HTML-encoded ("&amp;"), FIXTURE_TITLE is the decoded file name.
export const FIXTURE_TITLE_RAW = "Sample Clip &amp; Test [1080p].mp4";
export const FIXTURE_TITLE = "Sample Clip & Test [1080p].mp4";
export const MEDIA_UUID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
export const SLUG = "AbCdEf123456";
export const TOKEN = "0123456789abcdef0123456789abcdef01234567";

export async function fixtureHtml() {
  return readFile(FIXTURE, "utf8");
}

/** A fake MP4: ftyp box header + random payload. */
export function fakeMp4(size) {
  const b = randomBytes(size);
  Buffer.from("000000186674797069736f6d", "hex").copy(b, 0); // ....ftypisom
  return b;
}

/** Rewrite the fixture so jsCDN/signUrl point at the fake server. */
export function pageFor(html, base, { cdnPath = `/storage/media/${MEDIA_UUID}.mp4`, signPath = "/sign", cdnUrl, signUrl } = {}) {
  const cdn = (cdnUrl ?? base + cdnPath).replace(/\//g, "\\/");
  return html
    .replace(/var jsCDN\s*=\s*"[^"]*";/, `var jsCDN = "${cdn}";`)
    .replace(/var signUrl\s*=\s*"[^"]*";/, `var signUrl = "${signUrl ?? base + signPath}";`);
}

/**
 * Start a fake server. `handler(req, res, ctx)` may handle the request and return true; otherwise the defaults
 * serve the page (ctx.page), the sign endpoint and the media body (ctx.media, full or Range).
 */
export async function startFake({ media, handler, pageHtml } = {}) {
  const html = await fixtureHtml();
  const ctx = { requests: [], media, mediaHits: 0, signHits: 0, pageHits: 0 };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    ctx.requests.push({ method: req.method, path: u.pathname, query: u.search, headers: req.headers });
    if (handler && (await handler(req, res, ctx, u))) return;
    if (u.pathname.startsWith("/f/")) {
      ctx.pageHits++;
      res.writeHead(200, { "content-type": "text/html" });
      res.end(pageHtml ?? pageFor(html, ctx.base));
      return;
    }
    if (u.pathname === "/sign") {
      ctx.signHits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ex: Math.floor(Date.now() / 1000) + 10800, token: TOKEN }));
      return;
    }
    if (u.pathname.startsWith("/storage/media/")) {
      ctx.mediaHits++;
      if (req.method === "HEAD") {
        res.writeHead(403);
        res.end('{"error":"forbidden"}');
        return;
      }
      serveMedia(req, res, ctx.media);
      return;
    }
    res.writeHead(404);
    res.end("nope");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  ctx.port = server.address().port;
  ctx.base = `http://127.0.0.1:${ctx.port}`;
  ctx.pageUrl = `${ctx.base}/f/${SLUG}`;
  ctx.close = () =>
    new Promise((r) => {
      server.closeAllConnections?.();
      server.close(() => r());
    });
  return ctx;
}

/** Serve `buf` honouring a `Range: bytes=N-` header. */
export function serveMedia(req, res, buf) {
  const m = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
  if (m) {
    const start = Number(m[1]);
    if (start >= buf.length) {
      res.writeHead(416, { "content-range": `bytes */${buf.length}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      "content-type": "video/mp4",
      "content-length": String(buf.length - start),
      "content-range": `bytes ${start}-${buf.length - 1}/${buf.length}`,
    });
    res.end(buf.subarray(start));
    return;
  }
  res.writeHead(200, { "content-type": "video/mp4", "content-length": String(buf.length) });
  res.end(buf);
}

/** Send the first `n` bytes of a full 200 response, then kill the socket. */
export function serveHalfThenDrop(res, buf, n) {
  res.writeHead(200, { "content-type": "video/mp4", "content-length": String(buf.length) });
  res.write(buf.subarray(0, n), () => setTimeout(() => res.socket?.destroy(), 20));
}

export async function tempDirs() {
  const root = await mkdtemp(join(tmpdir(), "bunkr-to-nextcloud-test-"));
  const d = {
    root,
    dest: join(root, "dest"),
    inbox: join(root, "inbox"),
    results: join(root, "results"),
    rescan: join(root, "rescan"),
    state: join(root, "state"),
  };
  for (const k of ["dest", "inbox", "results", "rescan", "state"]) await mkdir(d[k], { recursive: true });
  d.cleanup = () => rm(root, { recursive: true, force: true });
  return d;
}

/** Config for the fake server: everything on 127.0.0.1 over http, no backoff waits. */
export function testCfg(dirs, over = {}) {
  const cfg = loadConfig({
    BUNKR_PAGE_HOST_RE: "^127\\.0\\.0\\.1$",
    BUNKR_SIGN_HOST_RE: "^127\\.0\\.0\\.1$",
    BUNKR_MEDIA_HOST_RE: "^127\\.0\\.0\\.1$",
    BUNKR_MIN_FREE_GB: "0",
    BUNKR_DEST: dirs.dest,
    BUNKR_INBOX_DIR: dirs.inbox,
    BUNKR_RESULTS_DIR: dirs.results,
    BUNKR_RESCAN_DIR: dirs.rescan,
    BUNKR_STATE_DIR: dirs.state,
  });
  cfg.allowInsecure = true;
  cfg.backoffMs = [0, 0, 0];
  return Object.assign(cfg, over);
}

export const noSleep = async () => {};
