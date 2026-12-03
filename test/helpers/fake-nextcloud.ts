// In-memory fake Nextcloud for tests: OCS user lookup, WebDAV PROPFIND / MKCOL / PUT / MOVE / DELETE under
// /remote.php/dav/files/<uid>/…, chunked upload v2 under /remote.php/dav/uploads/<uid>/<id>/…, Basic auth, an
// optional path prefix (Nextcloud in a sub-directory) and fault injection. Synthetic data only.

import http from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  method: string;
  /** raw (still URL-encoded) path without the prefix */
  rawPath: string;
  /** decoded path segments without the prefix */
  path: string;
  headers: http.IncomingHttpHeaders;
  bodyBytes: number;
}

/** What a fault hook may do with a request. */
export type FaultAction =
  | { status: number; headers?: Record<string, string>; body?: string }
  | "reset"
  | undefined;

export interface FakeNextcloudOptions {
  login?: string;
  password?: string;
  /** user id returned by OCS; may differ from the login */
  userId?: string;
  /** path prefix, e.g. "/nextcloud" */
  prefix?: string;
}

interface Upload {
  destination: string;
  chunks: Map<string, Buffer>;
}

const DIR = Symbol("dir");
type Node = Buffer | typeof DIR;

export class FakeNextcloud {
  readonly login: string;
  readonly password: string;
  readonly userId: string;
  readonly prefix: string;
  readonly requests: RecordedRequest[] = [];
  /** user files, key = decoded path relative to the user's root ("" = root) */
  readonly files = new Map<string, Node>([["", DIR]]);
  readonly uploads = new Map<string, Upload>();
  /** fault hooks, run in order for every request after it was recorded; first non-undefined wins */
  faults: Array<(r: RecordedRequest) => FaultAction> = [];
  /** called on the assembled bytes before they are stored (to simulate corruption) */
  mutateAssembly: ((b: Buffer) => Buffer) | null = null;
  /** respond with this status AFTER a successful MOVE assembly (e.g. 504 from a proxy) */
  moveResponseStatus: number | null = null;
  /** awaited AFTER a successful MOVE assembly, before the response is sent (e.g. to abort the client meanwhile) */
  beforeMoveResponse: (() => Promise<void> | void) | null = null;
  /** statuses to answer (one per request, in order) AFTER an uploads-dir MKCOL that did create the dir */
  mkcolUploadResponses: number[] = [];

  private server: http.Server;
  url = "";

  constructor(opts: FakeNextcloudOptions = {}) {
    this.login = opts.login ?? "alice";
    this.password = opts.password ?? "app-pass-ABCDE-12345";
    this.userId = opts.userId ?? this.login;
    this.prefix = (opts.prefix ?? "").replace(/\/+$/, "");
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((e: unknown) => {
        res.statusCode = 500;
        res.end(String(e));
      });
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    const port = (this.server.address() as AddressInfo).port;
    this.url = `http://127.0.0.1:${port}${this.prefix}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** Put a file/folder directly into the fake (parents are created). */
  seedFile(path: string, content: Buffer | string): void {
    this.mkdirs(parentOf(path));
    this.files.set(path, Buffer.isBuffer(content) ? content : Buffer.from(content));
  }

  seedDir(path: string): void {
    this.mkdirs(path);
  }

  file(path: string): Buffer | undefined {
    const n = this.files.get(path);
    return Buffer.isBuffer(n) ? n : undefined;
  }

  isDir(path: string): boolean {
    return this.files.get(path) === DIR;
  }

  count(method: string, pathStart = ""): number {
    return this.requests.filter((r) => r.method === method && r.path.startsWith(pathStart)).length;
  }

  private mkdirs(path: string): void {
    const segs = path.split("/").filter(Boolean);
    for (let i = 1; i <= segs.length; i++) this.files.set(segs.slice(0, i).join("/"), DIR);
  }

  // ------------------------------------------------------------------------------------------ handler

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const u = new URL(req.url ?? "/", "http://x");
    let raw = u.pathname;
    if (this.prefix) {
      if (!raw.startsWith(this.prefix + "/")) return this.send(res, 404);
      raw = raw.slice(this.prefix.length);
    }
    const body = await readBody(req);
    let decoded: string;
    try {
      decoded = raw
        .split("/")
        .map((s) => decodeURIComponent(s))
        .join("/");
    } catch {
      return this.send(res, 400);
    }
    const rec: RecordedRequest = {
      method: req.method ?? "",
      rawPath: raw + u.search,
      path: decoded,
      headers: req.headers,
      bodyBytes: body.length,
    };
    this.requests.push(rec);

    if (req.headers["authorization"] !== basic(this.login, this.password)) return this.send(res, 401);

    for (const f of this.faults) {
      const a = f(rec);
      if (a === "reset") {
        req.socket.destroy();
        return;
      }
      if (a) {
        res.writeHead(a.status, a.headers ?? {});
        res.end(a.body ?? "");
        return;
      }
    }

    if (raw === "/ocs/v2.php/cloud/user" && req.method === "GET") {
      if (req.headers["ocs-apirequest"] !== "true") return this.send(res, 400);
      if (u.searchParams.get("format") !== "json") return this.send(res, 400);
      return this.json(res, { ocs: { meta: { status: "ok", statuscode: 200 }, data: { id: this.userId } } });
    }

    const filesRoot = `/remote.php/dav/files/${this.userId}`;
    // Segments of the raw path decoded one by one (so "%2F" can never sneak in as a separator).
    const segs = raw.split("/").slice(1);
    const dec = segs.map((s) => decodeURIComponent(s));

    if (dec.slice(0, 3).join("/") === "remote.php/dav/files") {
      if (dec[3] !== this.userId) return this.send(res, 404);
      return this.handleFiles(req, res, dec.slice(4).join("/"), body);
    }
    if (dec.slice(0, 3).join("/") === "remote.php/dav/uploads") {
      if (dec[3] !== this.userId) return this.send(res, 404);
      return this.handleUploads(req, res, dec.slice(4), body, filesRoot);
    }
    return this.send(res, 404);
  }

  private handleFiles(req: http.IncomingMessage, res: http.ServerResponse, path: string, body: Buffer): void {
    const node = this.files.get(path);
    switch (req.method) {
      case "PROPFIND": {
        if (req.headers["depth"] !== "0") return this.send(res, 400);
        if (node === undefined) return this.send(res, 404);
        const href = req.url ?? "/";
        const xml = node === DIR ? dirXml(href) : fileXml(href, node.length);
        res.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" });
        res.end(xml);
        return;
      }
      case "MKCOL": {
        if (node !== undefined) return this.send(res, 405);
        if (this.files.get(parentOf(path)) !== DIR) return this.send(res, 409);
        this.files.set(path, DIR);
        return this.send(res, 201);
      }
      case "PUT": {
        if (node === DIR) return this.send(res, 405);
        if (this.files.get(parentOf(path)) !== DIR) return this.send(res, 409);
        const existed = node !== undefined;
        this.files.set(path, body);
        return this.send(res, existed ? 204 : 201);
      }
      case "DELETE": {
        if (node === undefined) return this.send(res, 404);
        for (const k of [...this.files.keys()]) if (k === path || k.startsWith(path + "/")) this.files.delete(k);
        return this.send(res, 204);
      }
      default:
        return this.send(res, 405);
    }
  }

  private handleUploads(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    segs: string[],
    body: Buffer,
    filesRoot: string,
  ): void {
    const id = segs[0] ?? "";
    const chunk = segs[1];
    if (!id || segs.length > 2) return this.send(res, 404);
    const up = this.uploads.get(id);
    const destHeader = header(req, "destination");

    if (req.method === "MKCOL" && chunk === undefined) {
      if (up) return this.send(res, 405);
      if (!destHeader) return this.send(res, 400);
      this.uploads.set(id, { destination: destHeader, chunks: new Map() });
      const forced = this.mkcolUploadResponses.shift();
      return this.send(res, forced ?? 201);
    }
    if (req.method === "DELETE" && chunk === undefined) {
      if (!up) return this.send(res, 404);
      this.uploads.delete(id);
      return this.send(res, 204);
    }
    if (!up) return this.send(res, 404);

    if (req.method === "PUT" && chunk !== undefined && chunk !== ".file") {
      if (!/^\d+$/.test(chunk)) return this.send(res, 400);
      const n = Number(chunk);
      if (n < 1 || n > 10000) return this.send(res, 400);
      if (destHeader !== up.destination) return this.send(res, 400);
      if (!header(req, "oc-total-length")) return this.send(res, 400);
      up.chunks.set(chunk, body);
      return this.send(res, 201);
    }
    if (req.method === "MOVE" && chunk === ".file") {
      if (destHeader !== up.destination) return this.send(res, 400);
      const totalHeader = Number(header(req, "oc-total-length"));
      const ordered = [...up.chunks.entries()].sort((a, b) => Number(a[0]) - Number(b[0])).map((e) => e[1]);
      let assembled: Buffer = Buffer.concat(ordered);
      if (assembled.length !== totalHeader) return this.send(res, 400);
      // Destination must point into this user's files root (absolute URL on this server).
      let destPath: string;
      try {
        const d = new URL(up.destination);
        let p = d.pathname;
        if (this.prefix) {
          if (!p.startsWith(this.prefix + "/")) return this.send(res, 400);
          p = p.slice(this.prefix.length);
        }
        if (!p.startsWith(filesRoot + "/")) return this.send(res, 400);
        destPath = p
          .slice(filesRoot.length + 1)
          .split("/")
          .map((s) => decodeURIComponent(s))
          .join("/");
      } catch {
        return this.send(res, 400);
      }
      if (this.files.get(parentOf(destPath)) !== DIR) return this.send(res, 409);
      if (this.mutateAssembly) assembled = this.mutateAssembly(assembled);
      const existed = this.files.has(destPath);
      this.files.set(destPath, assembled);
      this.uploads.delete(id);
      const status = this.moveResponseStatus ?? (existed ? 204 : 201);
      if (this.beforeMoveResponse) {
        void Promise.resolve(this.beforeMoveResponse()).then(() => {
          if (!res.destroyed) this.send(res, status);
        });
        return;
      }
      return this.send(res, status);
    }
    return this.send(res, 405);
  }

  private send(res: http.ServerResponse, status: number): void {
    res.writeHead(status, { "Content-Type": "text/plain" });
    res.end(status >= 400 ? `error ${status}` : "");
  }

  private json(res: http.ServerResponse, v: unknown): void {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(v));
  }
}

export function basic(user: string, pass: string): string {
  return "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");
}

function header(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

function fileXml(href: string, size: number): string {
  return (
    `<?xml version="1.0"?>\n<d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:oc="http://owncloud.org/ns">` +
    `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getcontentlength>${size}</d:getcontentlength>` +
    `<d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
  );
}

function dirXml(href: string): string {
  return (
    `<?xml version="1.0"?>\n<d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:oc="http://owncloud.org/ns">` +
    `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>` +
    `<d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop><d:getcontentlength/></d:prop>` +
    `<d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response></d:multistatus>`
  );
}

/** A second tiny server that records every hit (redirect target in tests). */
export async function startRecorder(): Promise<{ url: string; hits: RecordedRequest[]; stop: () => Promise<void> }> {
  const hits: RecordedRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    hits.push({ method: req.method ?? "", rawPath: req.url ?? "", path: req.url ?? "", headers: req.headers, bodyBytes: body.length });
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    stop: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
