// Test helpers: a local fake Bunkr (page + sign + media) on 127.0.0.1. No live network.
// Everything here is synthetic (see test/fixtures/sample-page.html).
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import type { HostRules } from "../../src/bunkr/page.js";

const here = dirname(fileURLToPath(import.meta.url));
export const FIXTURE = join(here, "..", "fixtures", "sample-page.html");
// The fixture's og:title is HTML-encoded ("&amp;"); FIXTURE_TITLE is the decoded file name.
export const FIXTURE_TITLE_RAW = "Sample Clip &amp; Test [1080p].mp4";
export const FIXTURE_TITLE = "Sample Clip & Test [1080p].mp4";
export const MEDIA_UUID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
export const SLUG = "AbCdEf123456";
export const TOKEN = "0123456789abcdef0123456789abcdef01234567";

export function fixtureHtml(): Promise<string> {
  return readFile(FIXTURE, "utf8");
}

/** A fake MP4: ftyp box header + random payload. */
export function fakeMp4(size: number): Buffer {
  const b = randomBytes(size);
  Buffer.from("000000186674797069736f6d", "hex").copy(b, 0); // ....ftypisom
  return b;
}

/** Rewrite the fixture so jsCDN/signUrl point at the fake server. */
export function pageFor(
  html: string,
  base: string,
  o: { cdnPath?: string; signPath?: string; cdnUrl?: string; signUrl?: string } = {},
): string {
  const cdn = (o.cdnUrl ?? base + (o.cdnPath ?? `/storage/media/${MEDIA_UUID}.mp4`)).replace(/\//g, "\\/");
  return html
    .replace(/var jsCDN\s*=\s*"[^"]*";/, `var jsCDN = "${cdn}";`)
    .replace(/var signUrl\s*=\s*"[^"]*";/, `var signUrl = "${o.signUrl ?? base + (o.signPath ?? "/sign")}";`);
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: string;
  headers: http.IncomingHttpHeaders;
}

export interface FakeBunkr {
  requests: RecordedRequest[];
  media: Buffer;
  mediaHits: number;
  signHits: number;
  pageHits: number;
  port: number;
  base: string;
  /** host:port, i.e. what download() wants as pageHost */
  host: string;
  pageUrl: string;
  close(): Promise<void>;
}

export type FakeHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: FakeBunkr,
  u: URL,
) => boolean | Promise<boolean>;

/**
 * Start a fake server. `handler(req, res, ctx, u)` may handle the request and return true; otherwise the defaults
 * serve the page, the sign endpoint and the media body (ctx.media, full or Range). HEAD on media -> 403 (like Bunkr).
 */
export async function startFake(o: { media?: Buffer; handler?: FakeHandler; pageHtml?: string } = {}): Promise<FakeBunkr> {
  const html = await fixtureHtml();
  const ctx = {
    requests: [],
    media: o.media ?? fakeMp4(1000),
    mediaHits: 0,
    signHits: 0,
    pageHits: 0,
  } as unknown as FakeBunkr;
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    ctx.requests.push({ method: req.method ?? "", path: u.pathname, query: u.search, headers: req.headers });
    if (o.handler && (await o.handler(req, res, ctx, u))) return;
    if (u.pathname.startsWith("/f/")) {
      ctx.pageHits++;
      res.writeHead(200, { "content-type": "text/html" });
      res.end(o.pageHtml ?? pageFor(html, ctx.base));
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
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  ctx.port = (server.address() as AddressInfo).port;
  ctx.host = `127.0.0.1:${ctx.port}`;
  ctx.base = `http://${ctx.host}`;
  ctx.pageUrl = `${ctx.base}/f/${SLUG}`;
  ctx.close = () =>
    new Promise<void>((r) => {
      server.closeAllConnections?.();
      server.close(() => r());
    });
  return ctx;
}

/** Serve `buf` honouring a `Range: bytes=N-` header. */
export function serveMedia(req: http.IncomingMessage, res: http.ServerResponse, buf: Buffer): void {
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

/**
 * Send the first `n` bytes of a full 200 response, then close the connection. Closed with FIN (socket.end), not
 * destroy(): a RST can make the client's kernel discard bytes it hasn't read yet, which made resume tests flaky.
 */
export function serveHalfThenDrop(res: http.ServerResponse, buf: Buffer, n: number): void {
  res.writeHead(200, { "content-type": "video/mp4", "content-length": String(buf.length) });
  res.write(buf.subarray(0, n), () => setTimeout(() => res.socket?.end(), 20));
}

/** Host rules for the fake server: everything on 127.0.0.1 over http (test-only allowInsecure). */
export function testRules(): HostRules {
  return { page: /^127\.0\.0\.1$/, sign: /^127\.0\.0\.1$/, media: /^127\.0\.0\.1$/, allowInsecure: true };
}

export async function tempDir(): Promise<{ root: string; cleanup(): Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "bunkr-to-nextcloud-test-"));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

export const noSleep = async (): Promise<void> => {};
