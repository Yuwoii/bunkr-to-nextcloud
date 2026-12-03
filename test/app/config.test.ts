// Environment parsing (src/config.ts): fail fast on missing / malformed values, neutral defaults, CLI mode.

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { BACKOFF_MS, DEFAULT_MEDIA_HOST_RE, DEFAULT_SIGN_HOST_RE, isPrivateHost, loadConfig, normaliseFolder, parseArgs } from "../../src/config.js";
import { DEFAULT_BUNKR_HOST_RE } from "../../src/links.js";

const nc = { NEXTCLOUD_URL: "https://cloud.example.com", NEXTCLOUD_USER: "alice", NEXTCLOUD_APP_PASSWORD: "aaaaa-bbbbb-ccccc-ddddd-eeeee" };
const base = { DISCORD_BOT_TOKEN: "test-token", DISCORD_OWNER_ID: "100000000000000001", DISCORD_CHANNEL_ID: "100000000000000042", ...nc };
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

describe("loadConfig", () => {
  test("defaults", () => {
    const c = loadConfig(base);
    assert.equal(c.mode, "bot");
    assert.equal(c.discordToken, "test-token");
    assert.equal(c.ownerId, "100000000000000001");
    assert.equal(c.channelId, "100000000000000042");
    assert.deepEqual(c.nextcloud, { url: "https://cloud.example.com", user: "alice", appPassword: nc.NEXTCLOUD_APP_PASSWORD });
    assert.equal(c.folder, "Videos");
    assert.equal(c.hostRules.page, DEFAULT_BUNKR_HOST_RE);
    assert.equal(c.hostRules.sign, DEFAULT_SIGN_HOST_RE);
    assert.equal(c.hostRules.media, DEFAULT_MEDIA_HOST_RE);
    assert.equal(c.hostRules.allowInsecure, undefined);
    assert.equal(c.maxBytes, 5 * GiB);
    assert.equal(c.minFreeBytes, 2 * GiB);
    assert.equal(c.dataDir, "/data");
    assert.equal(c.chunkBytes, 64 * MiB);
    assert.equal(c.attempts, 4);
    assert.deepEqual(c.backoffMs, [...BACKOFF_MS]);
    assert.deepEqual(c.backoffMs, [10_000, 60_000, 300_000]);
    assert.equal(c.stallMs, 120_000);
    assert.equal(c.totalTimeoutMs, 120 * 60_000);
    assert.equal(c.logLevel, "info");
    assert.deepEqual(c.warnings, []);
  });

  test("overrides", () => {
    const c = loadConfig({
      ...base,
      NEXTCLOUD_URL: "https://cloud.example.com/nextcloud/",
      NEXTCLOUD_FOLDER: "/Media//Bunkr/",
      BUNKR_HOST_RE: "^bunkr\\.example$",
      BUNKR_SIGN_HOST_RE: "^sign\\.example$",
      BUNKR_MEDIA_HOST_RE: "^media\\.example$",
      MAX_FILE_GB: "0.5",
      MIN_FREE_GB: "0",
      DATA_DIR: "/srv/b2n/",
      CHUNK_MB: "10",
      ATTEMPTS: "2",
      STALL_SECONDS: "30",
      TOTAL_TIMEOUT_MIN: "5",
      LOG_LEVEL: "DEBUG",
    });
    assert.equal(c.nextcloud.url, "https://cloud.example.com/nextcloud");
    assert.equal(c.folder, "Media/Bunkr");
    assert.ok(c.hostRules.page.test("bunkr.example") && !c.hostRules.page.test("bunkr.cr"));
    assert.ok(c.hostRules.sign.test("sign.example"));
    assert.ok(c.hostRules.media.test("media.example"));
    assert.equal(c.maxBytes, Math.floor(0.5 * GiB));
    assert.equal(c.minFreeBytes, 0);
    assert.equal(c.dataDir, "/srv/b2n");
    assert.equal(c.chunkBytes, 10 * MiB);
    assert.equal(c.attempts, 2);
    assert.equal(c.stallMs, 30_000);
    assert.equal(c.totalTimeoutMs, 5 * 60_000);
    assert.equal(c.logLevel, "debug");
  });

  test("CHUNK_MB is clamped to 5..1024", () => {
    assert.equal(loadConfig({ ...base, CHUNK_MB: "1" }).chunkBytes, 5 * MiB);
    assert.equal(loadConfig({ ...base, CHUNK_MB: "4096" }).chunkBytes, 1024 * MiB);
    assert.throws(() => loadConfig({ ...base, CHUNK_MB: "lots" }), /CHUNK_MB/);
  });

  test("CLI mode: DISCORD_* not required (and ignored)", () => {
    const c = loadConfig(nc, "cli");
    assert.equal(c.mode, "cli");
    assert.equal(c.discordToken, "");
    assert.equal(c.ownerId, "");
    assert.equal(c.channelId, "");
    assert.throws(() => loadConfig(nc, "bot"), /DISCORD_BOT_TOKEN/);
  });

  test("missing required values → throws naming the variable", () => {
    for (const k of ["DISCORD_BOT_TOKEN", "DISCORD_OWNER_ID", "DISCORD_CHANNEL_ID", "NEXTCLOUD_URL", "NEXTCLOUD_USER", "NEXTCLOUD_APP_PASSWORD"] as const) {
      assert.throws(() => loadConfig({ ...base, [k]: "" }), new RegExp(k));
      assert.throws(() => loadConfig({ ...base, [k]: undefined }), new RegExp(k));
    }
    for (const k of ["NEXTCLOUD_URL", "NEXTCLOUD_USER", "NEXTCLOUD_APP_PASSWORD"] as const) {
      assert.throws(() => loadConfig({ ...nc, [k]: undefined }, "cli"), new RegExp(k));
    }
  });

  test("malformed snowflakes → throws", () => {
    for (const v of ["abc", "123", "1".repeat(23), "<@100000000000000001>"]) {
      assert.throws(() => loadConfig({ ...base, DISCORD_OWNER_ID: v }), /DISCORD_OWNER_ID/, v);
      assert.throws(() => loadConfig({ ...base, DISCORD_CHANNEL_ID: v }), /DISCORD_CHANNEL_ID/, v);
    }
    assert.equal(loadConfig({ ...base, DISCORD_OWNER_ID: " 100000000000000001 " }).ownerId, "100000000000000001");
  });

  test("host regexes must be anchored and valid", () => {
    for (const k of ["BUNKR_HOST_RE", "BUNKR_SIGN_HOST_RE", "BUNKR_MEDIA_HOST_RE"]) {
      assert.throws(() => loadConfig({ ...base, [k]: "x\\.example" }), new RegExp(`${k} must be anchored`));
      assert.throws(() => loadConfig({ ...base, [k]: "^x\\.(example$" }), new RegExp(`${k} is not a valid`));
    }
  });

  test("NEXTCLOUD_URL validation", () => {
    for (const u of ["cloud.example.com", "ftp://cloud.example.com", "https://u:p@cloud.example.com", "https://cloud.example.com/?x=1", "https://cloud.example.com/#f"]) {
      assert.throws(() => loadConfig({ ...base, NEXTCLOUD_URL: u }), /NEXTCLOUD_URL/, u);
    }
  });

  test("plain http: allowed; warning only for public names", () => {
    assert.deepEqual(loadConfig({ ...base, NEXTCLOUD_URL: "http://nextcloud" }).warnings, []);
    assert.deepEqual(loadConfig({ ...base, NEXTCLOUD_URL: "http://192.168.0.5:8080" }).warnings, []);
    assert.equal(loadConfig({ ...base, NEXTCLOUD_URL: "http://nextcloud:80/" }).nextcloud.url, "http://nextcloud");
    const w = loadConfig({ ...base, NEXTCLOUD_URL: "http://cloud.example.com" }).warnings;
    assert.equal(w.length, 1);
    assert.match(w[0]!, /plain http/);
    assert.doesNotMatch(w[0]!, /example\.com/);
  });

  test("numbers out of range → throws", () => {
    assert.throws(() => loadConfig({ ...base, MAX_FILE_GB: "0" }), /MAX_FILE_GB/);
    assert.throws(() => loadConfig({ ...base, MAX_FILE_GB: "-1" }), /MAX_FILE_GB/);
    assert.throws(() => loadConfig({ ...base, ATTEMPTS: "0" }), /ATTEMPTS/);
    assert.throws(() => loadConfig({ ...base, ATTEMPTS: "2.5" }), /ATTEMPTS/);
    assert.throws(() => loadConfig({ ...base, STALL_SECONDS: "1" }), /STALL_SECONDS/);
    assert.throws(() => loadConfig({ ...base, TOTAL_TIMEOUT_MIN: "0" }), /TOTAL_TIMEOUT_MIN/);
    assert.throws(() => loadConfig({ ...base, MIN_FREE_GB: "x" }), /MIN_FREE_GB/);
  });

  test("DATA_DIR must be absolute; LOG_LEVEL info|debug", () => {
    assert.throws(() => loadConfig({ ...base, DATA_DIR: "data" }), /DATA_DIR/);
    assert.throws(() => loadConfig({ ...base, LOG_LEVEL: "trace" }), /LOG_LEVEL/);
  });

  test("app password that is obviously wrong → throws", () => {
    assert.throws(() => loadConfig({ ...base, NEXTCLOUD_APP_PASSWORD: "abc" }), /NEXTCLOUD_APP_PASSWORD/);
  });
});

describe("normaliseFolder", () => {
  test("default and normalisation", () => {
    assert.equal(normaliseFolder(undefined), "Videos");
    assert.equal(normaliseFolder("  "), "Videos");
    assert.equal(normaliseFolder("/a/b/"), "a/b");
    assert.equal(normaliseFolder("Media Library/Clips"), "Media Library/Clips");
  });
  test("refusals", () => {
    for (const v of ["..", "a/../b", "./a", "a\\b", "a\u0000b", "/", "a/ b"]) assert.throws(() => normaliseFolder(v), /NEXTCLOUD_FOLDER/, JSON.stringify(v));
  });  test("a v1 host path is refused with a hint; look-alike relative folders are fine", () => {
    for (const v of ["/srv/nextcloud/data/alice/files/Videos", "/mnt/disk/nc/alice/files/Clips", "/var/www/data/alice/files/V", "/x/alice/files/Videos"]) {
      assert.throws(() => normaliseFolder(v), /relative to your Nextcloud files root/, v);
    }
    assert.equal(normaliseFolder("/Videos"), "Videos");
    assert.equal(normaliseFolder("srv/files/Videos"), "srv/files/Videos");
    assert.equal(normaliseFolder("/Projects/files"), "Projects/files");
    assert.equal(normaliseFolder("/Media/Bunkr"), "Media/Bunkr");
  });
});

describe("isPrivateHost", () => {
  test("private / single-label vs public", () => {
    for (const h of ["nextcloud", "localhost", "10.0.0.2", "172.20.1.1", "192.168.0.9", "127.0.0.1", "nc.lan", "nc.local", "nc.internal", "[::1]", "fd00::1"]) assert.equal(isPrivateHost(h), true, h);
    for (const h of ["cloud.example.com", "8.8.8.8", "172.32.0.1", "2001:db8::1"]) assert.equal(isPrivateHost(h), false, h);
  });
});

describe("parseArgs", () => {
  test("modes", () => {
    assert.deepEqual(parseArgs([]), { mode: "bot" });
    assert.deepEqual(parseArgs(["fetch", "https://bunkr.cr/f/abcdef12"]), { mode: "cli", url: "https://bunkr.cr/f/abcdef12" });
    assert.equal(parseArgs(["fetch"]).mode, "usage");
    assert.equal(parseArgs(["fetch", "a", "b"]).mode, "usage");
    assert.deepEqual(parseArgs(["--help"]), { mode: "usage" });
    const u = parseArgs(["rm", "-rf"]);
    assert.equal(u.mode, "usage");
    assert.match((u as { error?: string }).error ?? "", /unknown command/);
  });
});
