import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  buildFileName,
  cleanComponent,
  decodeEntities,
  detectContainer,
  looksLikeVideo,
  numberedName,
  placeFile,
  MAX_NAME_BYTES,
} from "../src/names.mjs";
import { tempDirs, FIXTURE_TITLE, FIXTURE_TITLE_RAW, SLUG } from "./helpers.mjs";

const MP4 = { family: "isobmff", ext: "mp4" };
const MOV = { family: "isobmff", ext: "mov" };
const MKV = { family: "matroska", ext: "mkv" };
const bytes = (s) => Buffer.byteLength(s, "utf8");

test("entities: decoded once, numeric + named, unknown kept, invalid -> U+FFFD", () => {
  assert.equal(decodeEntities("A &amp; B &lt;3&gt; &#39;x&#x27; &quot;q&quot;"), `A & B <3> 'x' "q"`);
  assert.equal(decodeEntities("&amp;amp;"), "&amp;");
  assert.equal(decodeEntities("&bogus; &#0; &#xD800; &#x1F600;"), "&bogus; \ufffd \ufffd \u{1F600}");
});

test("names: fixture title decoded and otherwise kept as is", () => {
  assert.equal(buildFileName(FIXTURE_TITLE_RAW, SLUG, MP4), FIXTURE_TITLE);
  assert.equal(buildFileName(FIXTURE_TITLE, SLUG, MP4), FIXTURE_TITLE);
});

test("names: traversal and separators can't escape the folder", () => {
  for (const t of ["../../etc/passwd.mp4", "..\\..\\win.mp4", "/abs/path.mp4", "a/../../b.mp4", "....mp4", "./.hidden.mp4"]) {
    const n = buildFileName(t, "abcdef", MP4);
    assert.ok(!n.includes("/") && !n.includes("\\"), n);
    assert.ok(!n.startsWith("."), n);
    assert.notEqual(n, "..");
    assert.ok(n.endsWith(".mp4"), n);
  }
  assert.equal(buildFileName("../../etc/passwd.mp4", "abcdef", MP4), "etc passwd.mp4");
  assert.equal(buildFileName("....mp4", "abcdef", MP4), "bunkr-abcdef.mp4");
});

test("names: control chars, NUL, bidi overrides removed; whitespace collapsed; edges trimmed", () => {
  assert.equal(buildFileName("  a\u0000b\tc\n\r d\u202egnp.mp4 ..", "abcdef", MP4), "a b c d gnp.mp4");
  assert.equal(cleanComponent(" .. x  y .. "), "x y");
});

test("names: unicode normalised to NFC", () => {
  const n = buildFileName("Cafe\u0301 \u00e9t\u00e9.mp4", "abcdef", MP4);
  assert.equal(n, "Caf\u00e9 \u00e9t\u00e9.mp4");
  assert.equal(n, n.normalize("NFC"));
});

test("names: long names cut to <= 200 bytes on a code-point boundary, extension kept", () => {
  for (const unit of ["a", "\u00e9", "\u65e5", "\u{1F600}"]) {
    const n = buildFileName(unit.repeat(400) + ".mp4", "abcdef", MP4);
    assert.ok(bytes(n) <= MAX_NAME_BYTES, `${unit}: ${bytes(n)}`);
    assert.ok(n.endsWith(".mp4"));
    assert.ok(!n.includes("\ufffd"));
  }
});

test("names: extension must match the container", () => {
  assert.equal(buildFileName("clip.avi", "abcdef", MP4), "clip.mp4");
  assert.equal(buildFileName("clip.MOV", "abcdef", MOV), "clip.MOV");
  assert.equal(buildFileName("clip.mov", "abcdef", MP4), "clip.mov"); // same ISO-BMFF family
  assert.equal(buildFileName("clip.mp4", "abcdef", MKV), "clip.mkv");
  assert.equal(buildFileName("clip.webm", "abcdef", MKV), "clip.webm");
  assert.equal(buildFileName("clip", "abcdef", MP4), "clip.mp4");
  assert.equal(buildFileName("Episode 1.5", "abcdef", MP4), "Episode 1.5.mp4");
  assert.equal(buildFileName("clip.mp4.part", "abcdef", MP4), "clip.mp4.mp4"); // never ends in .part
});

test("names: empty title -> bunkr-<slug>.<ext>", () => {
  assert.equal(buildFileName("", "abcdef", MP4), "bunkr-abcdef.mp4");
  assert.equal(buildFileName("   ", "abcdef", MKV), "bunkr-abcdef.mkv");
  assert.equal(buildFileName(".mp4", "abcdef", MP4), "bunkr-abcdef.mp4");
});

test("names: numbered collisions stay <= 200 bytes", () => {
  assert.equal(numberedName("a.mp4", 1), "a.mp4");
  assert.equal(numberedName("a.mp4", 2), "a (2).mp4");
  const long = "x".repeat(196) + ".mp4";
  const n = numberedName(long, 12);
  assert.ok(n.endsWith(" (12).mp4"));
  assert.ok(bytes(n) <= MAX_NAME_BYTES);
});

test("placeFile: never overwrites, picks (2), (3)", async () => {
  const d = await tempDirs();
  try {
    await writeFile(join(d.dest, "v.mp4"), "old1");
    await writeFile(join(d.dest, "v (2).mp4"), "old2");
    await writeFile(join(d.dest, ".bunkr-1.part"), "new");
    const name = await placeFile(join(d.dest, ".bunkr-1.part"), d.dest, "v.mp4");
    assert.equal(name, "v (3).mp4");
    assert.equal(await readFile(join(d.dest, "v.mp4"), "utf8"), "old1");
    assert.equal(await readFile(join(d.dest, "v (2).mp4"), "utf8"), "old2");
    assert.equal(await readFile(join(d.dest, "v (3).mp4"), "utf8"), "new");
    assert.deepEqual((await readdir(d.dest)).sort(), ["v (2).mp4", "v (3).mp4", "v.mp4"]);
  } finally {
    await d.cleanup();
  }
});

test("placeFile: onPlaced runs while the .part link still exists (crash window is recorded first)", async () => {
  const d = await tempDirs();
  try {
    const part = join(d.dest, ".bunkr-1.part");
    await writeFile(part, "new");
    const seen = [];
    const name = await placeFile(part, d.dest, "v.mp4", undefined, async (f) => {
      seen.push([f, (await readdir(d.dest)).sort()]);
    });
    assert.equal(name, "v.mp4");
    assert.deepEqual(seen, [["v.mp4", [".bunkr-1.part", "v.mp4"]]]);
    assert.deepEqual(await readdir(d.dest), ["v.mp4"]);
  } finally {
    await d.cleanup();
  }
});

test("magic: ftyp brands, EBML doctypes, junk", () => {
  const ftyp = (brand) => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftyp" + brand, "latin1"), Buffer.alloc(16)]);
  assert.deepEqual(detectContainer(ftyp("isom")), { family: "isobmff", ext: "mp4" });
  assert.deepEqual(detectContainer(ftyp("qt  ")), { family: "isobmff", ext: "mov" });
  assert.deepEqual(detectContainer(ftyp("M4V ")), { family: "isobmff", ext: "m4v" });
  const ebml = (doc) => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88]), Buffer.from(doc), Buffer.alloc(8)]);
  assert.deepEqual(detectContainer(ebml("matroska")), { family: "matroska", ext: "mkv" });
  assert.deepEqual(detectContainer(ebml("webm")), { family: "matroska", ext: "webm" });
  for (const junk of [Buffer.from("<!DOCTYPE html><html>"), Buffer.from("PK\u0003\u0004 zip file here"), Buffer.alloc(3), Buffer.from("\x89PNG\r\n\x1a\n0000")]) {
    assert.equal(detectContainer(junk), null);
  }
  assert.equal(looksLikeVideo(Buffer.from("<html><body>")), false);
  assert.equal(looksLikeVideo(ftyp("isom")), true);
  assert.equal(looksLikeVideo(Buffer.from("abc")), true); // undecided yet
});
