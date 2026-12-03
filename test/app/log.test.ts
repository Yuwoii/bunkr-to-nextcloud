// Logger (src/log.ts): every line is redacted, whatever is passed in.

import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import { log, redact, setLevel, setSecrets, setWriters } from "../../src/log.js";

function capture(fn: () => void): string[] {
  const lines: string[] = [];
  const restore = setWriters((l) => lines.push(l));
  try {
    fn();
  } finally {
    restore();
  }
  return lines;
}

afterEach(() => {
  setSecrets([]);
  setLevel("info");
});

describe("redact", () => {
  test("signed URL query strings", () => {
    const s = redact("GET https://media-1.cdn.example/files/a.mp4?token=abcdef&ex=1700000000 → 403");
    assert.equal(s, "GET https://media-1.cdn.example/files/a.mp4?<redacted> → 403");
  });
  test("token= / ex= outside a URL", () => {
    assert.equal(redact("sign answered token=xyz123 ex=99"), "sign answered token=<redacted> ex=<redacted>");
    assert.equal(redact('{"token":"abc","ex":1}'), '{"token":"<redacted>","ex":1}');
  });
  test("32+ hex characters", () => {
    assert.equal(redact(`sig ${"a1".repeat(16)} end`), "sig <hex> end");
    assert.equal(redact("snowflake 100000000000000001 stays"), "snowflake 100000000000000001 stays");
    assert.equal(redact("short deadbeef stays"), "short deadbeef stays");
  });
  test("Authorization headers, Basic / Bearer", () => {
    assert.equal(redact("Authorization: Basic YWxpY2U6c2VjcmV0"), "Authorization: <redacted>");
    assert.equal(redact('{"authorization":"Bearer abc.def"}'), '{"authorization":"<redacted>"}');
    assert.equal(redact("sent Bearer abcdefghijkl"), "sent Bearer <redacted>");
  });
  test("credentials in URLs", () => {
    assert.equal(redact("https://alice:pw@cloud.example.com/x"), "https://<redacted>@cloud.example.com/x");
  });
  test("configured secrets + their Basic form", () => {
    setSecrets(["aaaaa-bbbbb-ccccc", "discord.token.value"], { user: "alice", password: "aaaaa-bbbbb-ccccc" });
    const b64 = Buffer.from("alice:aaaaa-bbbbb-ccccc").toString("base64");
    const s = redact(`pw aaaaa-bbbbb-ccccc tok discord.token.value hdr ${b64}`);
    assert.doesNotMatch(s, /aaaaa-bbbbb-ccccc|discord\.token\.value/);
    assert.ok(!s.includes(b64));
  });
  test("very short secrets are not substituted", () => {
    setSecrets(["ab"]);
    assert.equal(redact("about"), "about");
  });
});

describe("log", () => {
  test("levels and streams; debug hidden unless LOG_LEVEL=debug", () => {
    const out: string[] = [];
    const err: string[] = [];
    const restore = setWriters(
      (l) => out.push(l),
      (l) => err.push(l),
    );
    try {
      log.info("hello", 1);
      log.debug("hidden");
      log.warn("careful");
      log.error("boom");
      setLevel("debug");
      log.debug("shown");
    } finally {
      restore();
    }
    assert.deepEqual(out, ["[info] hello 1", "[debug] shown"]);
    assert.deepEqual(err, ["[warn] careful", "[error] boom"]);
  });
  test("errors (incl. stacks) are redacted too", () => {
    setSecrets(["s3cr3t-app-pass"]);
    const e = new Error("failed https://x.example/p?token=abc with s3cr3t-app-pass");
    const lines = capture(() => log.error("job:", e, { url: "https://y.example/a?ex=1" }));
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0]!, /token=abc|s3cr3t-app-pass|ex=1/);
    assert.match(lines[0]!, /failed https:\/\/x\.example\/p\?<redacted>/);
  });
});
