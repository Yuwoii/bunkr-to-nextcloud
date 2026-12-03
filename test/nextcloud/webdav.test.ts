import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Nextcloud, encodePath, parseContentLength, parseIsCollection, type NcConfig } from "../../src/nextcloud/webdav.js";
import { BunkrError } from "../../src/errors.js";
import { FakeNextcloud, startRecorder } from "../helpers/fake-nextcloud.js";

let fake: FakeNextcloud;
let dir: string;
let sleeps: number[];
let logs: string[];

function client(over: Partial<NcConfig> = {}): Nextcloud {
  return new Nextcloud({
    baseUrl: fake.url,
    user: fake.login,
    appPassword: fake.password,
    chunkBytes: 1024,
    attempts: 3,
    backoffMs: [10, 20],
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (m) => logs.push(m),
    ...over,
  });
}

async function localFile(bytes: number, name = "in.bin"): Promise<{ path: string; data: Buffer }> {
  const data = randomBytes(bytes);
  const path = join(dir, name);
  await writeFile(path, data);
  return { path, data };
}

async function rejectsCode(p: Promise<unknown>, code: string, final?: boolean): Promise<BunkrError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof BunkrError, `expected BunkrError, got ${String(e)}`);
    assert.equal(e.code, code);
    if (final !== undefined) assert.equal(e.final, final);
    return e;
  }
  assert.fail(`expected rejection with ${code}`);
}

function assertNoSecrets(text: string): void {
  assert.ok(!text.includes(fake.password), "password leaked");
  assert.ok(!text.includes(Buffer.from(`${fake.login}:${fake.password}`).toString("base64")), "auth header leaked");
  assert.ok(!/Basic /.test(text), "Authorization leaked");
}

beforeEach(async () => {
  fake = await new FakeNextcloud().start();
  dir = await mkdtemp(join(tmpdir(), "nc-test-"));
  sleeps = [];
  logs = [];
});

afterEach(async () => {
  await fake.stop();
  await rm(dir, { recursive: true, force: true });
});

describe("helpers", () => {
  test("encodePath encodes every segment", () => {
    assert.equal(encodePath("Videos/a b [1] #2 ?x 100%.mp4"), "Videos/a%20b%20%5B1%5D%20%232%20%3Fx%20100%25.mp4");
    assert.equal(encodePath("/a//b/"), "a/b");
    assert.equal(encodePath("Vidéos/日本"), "Vid%C3%A9os/%E6%97%A5%E6%9C%AC");
  });

  test("encodePath rejects traversal and odd segments", () => {
    for (const p of ["a/../b", "..", "./a", "a/\0b", "a\\b"]) {
      assert.throws(() => encodePath(p), (e: unknown) => e instanceof BunkrError && e.code === "BK_UPLOAD");
    }
  });

  test("parseContentLength handles prefixes and empty props", () => {
    assert.equal(parseContentLength("<d:getcontentlength>123</d:getcontentlength>"), 123);
    assert.equal(parseContentLength("<getcontentlength xmlns='DAV:'> 7 </getcontentlength>"), 7);
    assert.equal(parseContentLength("<D:getcontentlength>0</D:getcontentlength>"), 0);
    assert.equal(parseContentLength("<d:getcontentlength/>"), null);
    assert.equal(parseContentLength("<d:getcontentlength>-1</d:getcontentlength>"), null);
    assert.equal(parseContentLength("<d:getcontentlengthx>5</d:getcontentlengthx>"), null);
    assert.equal(parseContentLength(""), null);
  });

  test("parseIsCollection", () => {
    assert.equal(parseIsCollection("<d:resourcetype><d:collection/></d:resourcetype>"), true);
    assert.equal(parseIsCollection("<d:resourcetype/>"), false);
  });

  test("constructor validates the base URL and credentials", () => {
    const base = { user: "u", appPassword: "p", chunkBytes: 10, attempts: 1, backoffMs: [] };
    assert.throws(() => new Nextcloud({ ...base, baseUrl: "not a url" }));
    assert.throws(() => new Nextcloud({ ...base, baseUrl: "ftp://cloud.example.com" }));
    assert.throws(() => new Nextcloud({ ...base, baseUrl: "https://u:p@cloud.example.com" }));
    assert.throws(() => new Nextcloud({ ...base, baseUrl: "https://cloud.example.com/?x=1" }));
    assert.throws(() => new Nextcloud({ ...base, baseUrl: "https://cloud.example.com", user: "" }));
    assert.throws(() => new Nextcloud({ ...base, baseUrl: "https://cloud.example.com", appPassword: "" }));
    assert.throws(() => new Nextcloud({ ...base, baseUrl: "https://cloud.example.com", chunkBytes: 0 }));
    assert.doesNotThrow(() => new Nextcloud({ ...base, baseUrl: "https://cloud.example.com/" }));
  });
});

describe("userId", () => {
  test("uses OCS, may differ from the login, and is cached", async () => {
    await fake.stop();
    fake = await new FakeNextcloud({ login: "alice@example.com", userId: "a1b2c3" }).start();
    const nc = client();
    assert.equal(await nc.userId(), "a1b2c3");
    assert.equal(await nc.userId(), "a1b2c3");
    const ocs = fake.requests.filter((r) => r.path.startsWith("/ocs/"));
    assert.equal(ocs.length, 1);
    assert.equal(ocs[0]!.headers["ocs-apirequest"], "true");
  });

  test("uploads go to the user id path, not the login", async () => {
    await fake.stop();
    fake = await new FakeNextcloud({ login: "alice@example.com", userId: "a1b2c3" }).start();
    const nc = client();
    const { path, data } = await localFile(3000);
    await nc.ensureFolder("Videos");
    await nc.upload(path, "Videos/x.mp4");
    assert.deepEqual(fake.file("Videos/x.mp4"), data);
    assert.ok(fake.requests.some((r) => r.path.startsWith("/remote.php/dav/uploads/a1b2c3/")));
    assert.ok(!fake.requests.some((r) => r.path.includes("alice@example.com")));
  });

  test("a failed lookup is not cached", async () => {
    let fail = true;
    fake.faults.push((r) => (fail && r.path.startsWith("/ocs/") ? { status: 404 } : undefined));
    const nc = client();
    await rejectsCode(nc.userId(), "BK_UPLOAD");
    fail = false;
    assert.equal(await nc.userId(), "alice");
  });

  test("garbage OCS body -> BK_UPLOAD", async () => {
    fake.faults.push((r) => (r.path.startsWith("/ocs/") ? { status: 200, body: "<html>login</html>" } : undefined));
    await rejectsCode(client().userId(), "BK_UPLOAD");
  });
});

describe("ensureFolder / exists / size", () => {
  test("creates nested folders segment by segment", async () => {
    const nc = client();
    await nc.ensureFolder("Media/Videos/New [x]");
    assert.ok(fake.isDir("Media"));
    assert.ok(fake.isDir("Media/Videos"));
    assert.ok(fake.isDir("Media/Videos/New [x]"));
    assert.equal(fake.count("MKCOL"), 3);
  });

  test("MKCOL 405 on existing folders is fine", async () => {
    fake.seedDir("Videos/Sub");
    const nc = client();
    await nc.ensureFolder("Videos/Sub");
    await nc.ensureFolder("/Videos/Sub/");
    assert.ok(fake.isDir("Videos/Sub"));
  });

  test("a file in the way of a folder -> BK_UPLOAD final", async () => {
    fake.seedFile("Videos", "not a folder");
    await rejectsCode(client().ensureFolder("Videos"), "BK_UPLOAD", true);
  });

  test("empty folder is a no-op, traversal is refused", async () => {
    const nc = client();
    await nc.ensureFolder("");
    assert.equal(fake.count("MKCOL"), 0);
    await rejectsCode(nc.ensureFolder("a/../b"), "BK_UPLOAD", true);
  });

  test("exists and size", async () => {
    fake.seedFile("Videos/a.mp4", Buffer.alloc(1234));
    fake.seedDir("Videos/empty");
    const nc = client();
    assert.equal(await nc.exists("Videos/a.mp4"), true);
    assert.equal(await nc.exists("Videos/empty"), true);
    assert.equal(await nc.exists("Videos/none.mp4"), false);
    assert.equal(await nc.size("Videos/a.mp4"), 1234);
    assert.equal(await nc.size("Videos/empty"), null);
    assert.equal(await nc.size("Videos/none.mp4"), null);
    const pf = fake.requests.filter((r) => r.method === "PROPFIND");
    assert.ok(pf.every((r) => r.headers["depth"] === "0"));
  });

  test("PROPFIND 5xx is retried", async () => {
    fake.seedFile("Videos/a.mp4", "abc");
    let n = 0;
    fake.faults.push((r) => (r.method === "PROPFIND" && n++ < 2 ? { status: 503 } : undefined));
    assert.equal(await client().size("Videos/a.mp4"), 3);
    assert.deepEqual(sleeps, [10, 20]);
  });
});

describe("freeName", () => {
  test("free name is returned as-is with the folder", async () => {
    fake.seedDir("Videos");
    assert.equal(await client().freeName("Videos", "a.mp4"), "Videos/a.mp4");
  });

  test("collisions get (2), (3)", async () => {
    fake.seedFile("Videos/a.mp4", "1");
    fake.seedFile("Videos/a (2).mp4", "2");
    assert.equal(await client().freeName("Videos", "a.mp4"), "Videos/a (3).mp4");
  });

  test("name without extension and root folder", async () => {
    fake.seedFile("clip", "1");
    assert.equal(await client().freeName("", "clip"), "clip (2)");
  });

  test("exhausted -> BK_UPLOAD final", async () => {
    fake.seedFile("V/a.mp4", "1");
    fake.seedFile("V/a (2).mp4", "1");
    await rejectsCode(client().freeName("V", "a.mp4", 2), "BK_UPLOAD", true);
  });

  test("rejects names with slashes or traversal", async () => {
    await rejectsCode(client().freeName("V", "x/y.mp4"), "BK_UPLOAD", true);
    await rejectsCode(client().freeName("V", ".."), "BK_UPLOAD", true);
  });
});

describe("upload", () => {
  test("small file -> single PUT, verified", async () => {
    fake.seedDir("Videos");
    const { path, data } = await localFile(1000);
    await client().upload(path, "Videos/small.mp4");
    assert.deepEqual(fake.file("Videos/small.mp4"), data);
    assert.equal(fake.count("MKCOL"), 0);
    assert.equal(fake.count("MOVE"), 0);
    assert.equal(fake.count("PUT"), 1);
    assert.equal(fake.count("PROPFIND"), 1);
  });

  test("exactly one chunk still uses a single PUT; empty file works", async () => {
    fake.seedDir("V");
    const { path, data } = await localFile(1024);
    await client().upload(path, "V/one.mp4");
    assert.deepEqual(fake.file("V/one.mp4"), data);
    const empty = await localFile(0, "empty.bin");
    await client().upload(empty.path, "V/empty.mp4");
    assert.equal(fake.file("V/empty.mp4")?.length, 0);
    assert.equal(fake.count("MOVE"), 0);
  });

  test("multi-chunk: ordering, sizes and headers", async () => {
    fake.seedDir("Videos");
    const { path, data } = await localFile(1024 * 3 + 100);
    await client().upload(path, "Videos/big.mp4");
    assert.deepEqual(fake.file("Videos/big.mp4"), data);
    assert.equal(fake.uploads.size, 0, "upload dir consumed");

    const ups = fake.requests.filter((r) => r.path.startsWith("/remote.php/dav/uploads/"));
    const methods = ups.map((r) => r.method);
    assert.deepEqual(methods, ["MKCOL", "PUT", "PUT", "PUT", "PUT", "MOVE"]);
    const dest = `${fake.url}/remote.php/dav/files/alice/Videos/big.mp4`;
    const id = ups[0]!.path.split("/")[5]!;
    assert.match(id, /^[A-Za-z0-9-]+$/);
    for (const r of ups) {
      assert.equal(r.headers["destination"], dest);
      assert.equal(r.path.split("/")[5], id);
    }
    const puts = ups.filter((r) => r.method === "PUT");
    assert.deepEqual(
      puts.map((r) => Number(r.path.split("/")[6])),
      [1, 2, 3, 4],
    );
    assert.deepEqual(
      puts.map((r) => r.bodyBytes),
      [1024, 1024, 1024, 100],
    );
    for (const r of [...puts, ups[5]!]) assert.equal(r.headers["oc-total-length"], String(data.length));
    assert.equal(ups[5]!.path.split("/")[6], ".file");
    // verified afterwards
    assert.equal(fake.requests.at(-1)!.method, "PROPFIND");
  });

  test("special characters in folder and file names", async () => {
    const folder = "Vidéos/[2026] #1 ?";
    const name = "50% off — 日本 (a) & b's #tag?.mp4";
    const nc = client();
    await nc.ensureFolder(folder);
    const remote = await nc.freeName(folder, name);
    assert.equal(remote, `${folder}/${name}`);
    const { path, data } = await localFile(2500);
    await nc.upload(path, remote);
    assert.deepEqual(fake.file(`${folder}/${name}`), data);
    for (const r of fake.requests) assert.ok(!/[ #?\[\]]/.test(r.rawPath.split("?")[0]!.replace(/\?format=json$/, "")));
    // a second file with the same name collides
    assert.equal(await nc.freeName(folder, name), `${folder}/50% off — 日本 (a) & b's #tag? (2).mp4`);
  });

  test("Nextcloud in a sub-directory (path prefix)", async () => {
    await fake.stop();
    fake = await new FakeNextcloud({ prefix: "/nextcloud" }).start();
    const nc = client({ baseUrl: fake.url + "/" });
    await nc.ensureFolder("V");
    const { path, data } = await localFile(3000);
    await nc.upload(path, "V/x.mp4");
    assert.deepEqual(fake.file("V/x.mp4"), data);
  });

  test("Authorization on every request; nothing secret in logs", async () => {
    fake.seedDir("V");
    let n = 0;
    fake.faults.push((r) => (r.method === "PUT" && n++ === 0 ? { status: 502 } : undefined));
    const { path } = await localFile(3000);
    await client().upload(path, "V/x.mp4");
    assert.ok(fake.requests.length > 5);
    for (const r of fake.requests) assert.equal(r.headers["authorization"], `Basic ${Buffer.from("alice:" + fake.password).toString("base64")}`);
    assert.ok(logs.length > 0);
    assertNoSecrets(logs.join("\n"));
  });

  test("chunk PUT 5xx is retried and succeeds", async () => {
    fake.seedDir("V");
    let failed = 0;
    fake.faults.push((r) => {
      if (r.method === "PUT" && r.path.endsWith("/00002") && failed < 2) {
        failed++;
        return { status: 502 };
      }
      return undefined;
    });
    const { path, data } = await localFile(3000);
    await client().upload(path, "V/x.mp4");
    assert.deepEqual(fake.file("V/x.mp4"), data);
    assert.equal(failed, 2);
    assert.deepEqual(sleeps, [10, 20]);
    assert.equal(fake.count("PUT"), 5);
  });

  test("network error (connection reset) is retried", async () => {
    fake.seedDir("V");
    let reset = false;
    fake.faults.push((r) => {
      if (r.method === "PUT" && !reset) {
        reset = true;
        return "reset";
      }
      return undefined;
    });
    const { path, data } = await localFile(3000);
    await client().upload(path, "V/x.mp4");
    assert.deepEqual(fake.file("V/x.mp4"), data);
    assert.ok(logs.some((l) => l.includes("network error")));
  });

  test("chunk keeps failing -> BK_UPLOAD (not final), upload dir DELETEd", async () => {
    fake.seedDir("V");
    fake.faults.push((r) => (r.method === "PUT" && r.path.endsWith("/00002") ? { status: 500 } : undefined));
    const { path } = await localFile(3000);
    const e = await rejectsCode(client().upload(path, "V/x.mp4"), "BK_UPLOAD", false);
    assertNoSecrets(e.message);
    assert.ok(!e.message.includes("127.0.0.1"));
    assert.equal(fake.count("PUT", "/remote.php/dav/uploads/alice/") - 1, 3, "chunk 2 tried 3 times");
    assert.equal(fake.count("DELETE", "/remote.php/dav/uploads/alice/"), 1);
    assert.equal(fake.uploads.size, 0);
    assert.equal(fake.file("V/x.mp4"), undefined);
  });

  test("4xx on a chunk is final and not retried", async () => {
    fake.seedDir("V");
    fake.faults.push((r) => (r.method === "PUT" ? { status: 400 } : undefined));
    const { path } = await localFile(3000);
    await rejectsCode(client().upload(path, "V/x.mp4"), "BK_UPLOAD", true);
    assert.equal(fake.count("PUT"), 1);
    assert.equal(fake.count("DELETE"), 1);
  });

  test("401 -> BK_NCAUTH final, no retries", async () => {
    const nc = client({ appPassword: "wrong-password" });
    const e = await rejectsCode(nc.userId(), "BK_NCAUTH", true);
    assert.match(e.message, /app password|APP_PASSWORD/i);
    assert.ok(!e.message.includes("wrong-password"));
    assert.equal(fake.requests.length, 1);
    assert.deepEqual(sleeps, []);
  });

  test("403 mid-upload -> BK_NCAUTH final, cleanup", async () => {
    fake.seedDir("V");
    fake.faults.push((r) => (r.method === "PUT" && r.path.endsWith("/00003") ? { status: 403 } : undefined));
    const { path } = await localFile(3000);
    await rejectsCode(client().upload(path, "V/x.mp4"), "BK_NCAUTH", true);
    assert.equal(fake.count("DELETE"), 1);
    assert.equal(fake.uploads.size, 0);
  });

  test("507 -> BK_NCQUOTA final, cleanup", async () => {
    fake.seedDir("V");
    fake.faults.push((r) => (r.method === "PUT" && r.path.endsWith("/00002") ? { status: 507 } : undefined));
    const { path } = await localFile(3000);
    await rejectsCode(client().upload(path, "V/x.mp4"), "BK_NCQUOTA", true);
    assert.equal(fake.count("PUT"), 2);
    assert.equal(fake.count("DELETE"), 1);
    assert.equal(fake.uploads.size, 0);
  });

  test("507 on a single PUT -> BK_NCQUOTA", async () => {
    fake.seedDir("V");
    fake.faults.push((r) => (r.method === "PUT" ? { status: 507 } : undefined));
    const { path } = await localFile(10);
    await rejectsCode(client().upload(path, "V/x.mp4"), "BK_NCQUOTA", true);
  });

  test("redirects are never followed and credentials never leave the origin", async () => {
    const other = await startRecorder();
    try {
      fake.faults.push(() => ({ status: 302, headers: { Location: `${other.url}/steal` } }));
      const e = await rejectsCode(client().userId(), "BK_UPLOAD", true);
      assert.match(e.message, /redirect/);
      assert.ok(!e.message.includes(other.url));
      assert.equal(other.hits.length, 0);
      assert.equal(fake.requests.length, 1);

      fake.faults = [(r) => (r.method === "PUT" ? { status: 307, headers: { Location: `${other.url}/x` } } : undefined)];
      fake.seedDir("V");
      const { path } = await localFile(10);
      await rejectsCode(client().upload(path, "V/x.mp4"), "BK_UPLOAD", true);
      assert.equal(other.hits.length, 0);
    } finally {
      await other.stop();
    }
  });

  test("size mismatch after MOVE -> BK_UPLOAD, remote file removed", async () => {
    fake.seedDir("V");
    fake.mutateAssembly = (b) => b.subarray(0, b.length - 1);
    const { path } = await localFile(3000);
    const e = await rejectsCode(client().upload(path, "V/x.mp4"), "BK_UPLOAD");
    assert.match(e.message, /size/);
    assert.equal(fake.file("V/x.mp4"), undefined);
    assert.equal(fake.count("DELETE", "/remote.php/dav/files/alice/V/x.mp4"), 1);
  });

  test("MOVE answers 504 but the file was assembled -> success", async () => {
    fake.seedDir("V");
    fake.moveResponseStatus = 504;
    const { path, data } = await localFile(3000);
    await client().upload(path, "V/x.mp4");
    assert.deepEqual(fake.file("V/x.mp4"), data);
    assert.equal(fake.count("DELETE"), 0);
  });

  test("MOVE fails for real -> BK_UPLOAD, cleanup", async () => {
    fake.seedDir("V");
    fake.faults.push((r) => (r.method === "MOVE" ? { status: 500 } : undefined));
    const { path } = await localFile(3000);
    await rejectsCode(client().upload(path, "V/x.mp4"), "BK_UPLOAD", false);
    assert.equal(fake.count("MOVE"), 3);
    assert.equal(fake.count("DELETE", "/remote.php/dav/uploads/"), 1);
    assert.equal(fake.uploads.size, 0);
  });

  test("abort signal stops the upload and cleans up", async () => {
    fake.seedDir("V");
    const ac = new AbortController();
    fake.faults.push((r) => {
      if (r.method === "PUT" && r.path.endsWith("/00002")) ac.abort(new Error("shutdown"));
      return undefined;
    });
    const { path } = await localFile(5000);
    await assert.rejects(client().upload(path, "V/x.mp4", { signal: ac.signal }), /shutdown/);
    assert.ok(fake.count("PUT") <= 2);
    assert.equal(fake.count("DELETE"), 1);
    assert.equal(fake.uploads.size, 0);
  });

  test("abort while Nextcloud assembles (MOVE in flight) but the file completes -> success, no cleanup", async () => {
    fake.seedDir("V");
    const ac = new AbortController();
    fake.beforeMoveResponse = async () => {
      ac.abort(new Error("shutdown"));
      await new Promise((r) => setTimeout(r, 50));
    };
    const { path, data } = await localFile(3000);
    await client().upload(path, "V/x.mp4", { signal: ac.signal });
    assert.ok(ac.signal.aborted);
    assert.deepEqual(fake.file("V/x.mp4"), data);
    assert.equal(fake.count("DELETE"), 0);
  });

  test("abort during MOVE when the file is NOT complete -> rejects with the abort, upload dir cleaned up", async () => {
    fake.seedDir("V");
    const ac = new AbortController();
    fake.faults.push((r) => {
      if (r.method === "MOVE") {
        ac.abort(new Error("shutdown"));
        return { status: 500 };
      }
      return undefined;
    });
    const { path } = await localFile(3000);
    await assert.rejects(client().upload(path, "V/x.mp4", { signal: ac.signal }), /shutdown/);
    assert.equal(fake.file("V/x.mp4"), undefined);
    assert.equal(fake.count("DELETE", "/remote.php/dav/uploads/"), 1);
  });

  test("final size check is not cut off by the job signal once the data is in", async () => {
    fake.seedDir("V");
    const ac = new AbortController();
    fake.faults.push((r) => {
      if (r.method === "PUT") ac.abort(new Error("timeout"));
      return undefined;
    });
    const { path, data } = await localFile(100); // single PUT; the signal fires while it is answered
    await client().upload(path, "V/x.mp4", { signal: ac.signal });
    assert.deepEqual(fake.file("V/x.mp4"), data);
  });

  test("uploads-dir MKCOL: created but the answer was lost (502), retry gets 405 -> continues", async () => {
    fake.seedDir("V");
    fake.mkcolUploadResponses = [502];
    const { path, data } = await localFile(3000);
    await client().upload(path, "V/x.mp4");
    assert.deepEqual(fake.file("V/x.mp4"), data);
    assert.equal(fake.count("MKCOL", "/remote.php/dav/uploads/"), 2);
  });

  test("abort during a retry backoff rejects at once and cleans up the upload dir", async () => {
    fake.seedDir("V");
    fake.faults.push((r) => (r.method === "PUT" && r.path.endsWith("/00002") ? { status: 503 } : undefined));
    const ac = new AbortController();
    const nc = client({
      sleep: (ms) => {
        sleeps.push(ms);
        setTimeout(() => ac.abort(new Error("shutdown")), 5);
        return new Promise(() => {}); // a 5 min backoff that never ends on its own
      },
    });
    const { path } = await localFile(5000);
    const t0 = Date.now();
    await assert.rejects(nc.upload(path, "V/x.mp4", { signal: ac.signal }), /shutdown/);
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(sleeps.length, 1);
    assert.equal(fake.count("DELETE", "/remote.php/dav/uploads/"), 1);
    assert.equal(fake.uploads.size, 0);
  });

  test("pre-aborted signal does nothing remote", async () => {
    fake.seedDir("V");
    const nc = client();
    await nc.userId();
    const before = fake.requests.length;
    const ac = new AbortController();
    ac.abort(new Error("stop"));
    const { path } = await localFile(10);
    await assert.rejects(nc.upload(path, "V/x.mp4", { signal: ac.signal }), /stop/);
    assert.equal(fake.requests.length, before);
  });

  test("too many chunks -> BK_UPLOAD final before any request", async () => {
    fake.seedDir("V");
    const nc = client({ chunkBytes: 1 });
    await nc.userId();
    const before = fake.requests.length;
    const { path } = await localFile(10001);
    await rejectsCode(nc.upload(path, "V/x.mp4"), "BK_UPLOAD", true);
    assert.equal(fake.requests.length, before);
  });

  test("missing parent folder -> BK_UPLOAD final", async () => {
    const { path } = await localFile(10);
    await rejectsCode(client().upload(path, "nope/x.mp4"), "BK_UPLOAD", true);
  });
});
