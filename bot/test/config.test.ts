// Environment parsing (src/config.ts): fail fast on missing / malformed values, neutral defaults.

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../src/config.js";
import { DEFAULT_BUNKR_HOST_RE } from "../src/bunkr/links.js";

const base = { DISCORD_BOT_TOKEN: "test-token", DISCORD_OWNER_ID: "100000000000000001", DISCORD_CHANNEL_ID: "100000000000000042" };

describe("loadConfig", () => {
  test("defaults", () => {
    const c = loadConfig(base);
    assert.equal(c.discordToken, "test-token");
    assert.equal(c.ownerId, "100000000000000001");
    assert.equal(c.channelId, "100000000000000042");
    assert.equal(c.inboxDir, "/data/inbox");
    assert.equal(c.resultsDir, "/data/results");
    assert.equal(c.stateDir, "/app/state");
    assert.equal(c.hostRe, DEFAULT_BUNKR_HOST_RE);
    assert.equal(c.destLabel, "Videos");
  });
  test("overrides", () => {
    const c = loadConfig({
      ...base,
      BUNKR_INBOX_DIR: "/srv/q/inbox",
      BUNKR_RESULTS_DIR: "/srv/q/results",
      BOT_STATE_DIR: "/srv/q/state",
      BUNKR_HOST_RE: "^bunkr\\.example$",
      BUNKR_DEST_LABEL: "Media/Clips/",
    });
    assert.equal(c.inboxDir, "/srv/q/inbox");
    assert.equal(c.resultsDir, "/srv/q/results");
    assert.equal(c.stateDir, "/srv/q/state");
    assert.ok(c.hostRe.test("bunkr.example"));
    assert.ok(!c.hostRe.test("bunkr.cr"));
    assert.equal(c.destLabel, "Media/Clips");
  });
  test("unanchored or invalid BUNKR_HOST_RE → throws (same rules as the worker)", () => {
    assert.throws(() => loadConfig({ ...base, BUNKR_HOST_RE: "bunkr\\.example" }), /BUNKR_HOST_RE must be anchored with \^\$/);
    assert.throws(() => loadConfig({ ...base, BUNKR_HOST_RE: "^bunkr\\.(example$" }), /BUNKR_HOST_RE is not a valid/);
  });
  test("missing token / owner / channel → throws", () => {
    for (const k of ["DISCORD_BOT_TOKEN", "DISCORD_OWNER_ID", "DISCORD_CHANNEL_ID"] as const) {
      assert.throws(() => loadConfig({ ...base, [k]: "" }), new RegExp(k));
      assert.throws(() => loadConfig({ ...base, [k]: undefined }), new RegExp(k));
    }
  });
  test("malformed snowflakes → throws", () => {
    for (const v of ["abc", "123", "1".repeat(23), "<@100000000000000001>", "100000000000000001 "] as const) {
      if (v.trim() === "100000000000000001") continue; // surrounding whitespace is trimmed
      assert.throws(() => loadConfig({ ...base, DISCORD_OWNER_ID: v }), /DISCORD_OWNER_ID/, v);
      assert.throws(() => loadConfig({ ...base, DISCORD_CHANNEL_ID: v }), /DISCORD_CHANNEL_ID/, v);
    }
  });
  test("relative dirs and odd labels → throws", () => {
    assert.throws(() => loadConfig({ ...base, BUNKR_INBOX_DIR: "inbox" }), /BUNKR_INBOX_DIR/);
    assert.throws(() => loadConfig({ ...base, BUNKR_DEST_LABEL: "**bold** <@1>" }), /BUNKR_DEST_LABEL/);
  });
});
