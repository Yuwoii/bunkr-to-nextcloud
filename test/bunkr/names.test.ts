import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cleanComponent,
  decodeEntities,
  detectContainer,
  finalName,
  looksLikeVideo,
  withSuffix,
  MAX_NAME_BYTES,
} from "../../src/bunkr/names.js";
import { FIXTURE_TITLE, FIXTURE_TITLE_RAW, SLUG } from "../helpers/fake-bunkr.js";

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

test("entities: decoded once, numeric + named, unknown kept, invalid -> U+FFFD", () => {
  assert.equal(decodeEntities("A &amp; B &lt;3&gt; &#39;x&#x27; &quot;q&quot;"), `A & B <3> 'x' "q"`);
  assert.equal(decodeEntities("&amp;amp;"), "&amp;");
  assert.equal(decodeEntities("&bogus; &#0; &#xD800; &#x1F600;"), "&bogus; � � \u{1F600}");
});

test("names: decoded title kept as is; finalName does not decode a second time", () => {
  assert.equal(finalName(decodeEntities(FIXTURE_TITLE_RAW), SLUG, "mp4"), FIXTURE_TITLE);
  assert.equal(finalName(FIXTURE_TITLE, SLUG, "mp4"), FIXTURE_TITLE);
  assert.equal(finalName("A &amp; B.mp4", SLUG, "mp4"), "A &amp; B.mp4");
});

test("names: traversal and separators can't escape the folder", () => {
  for (const t of ["../../etc/passwd.mp4", "..\\..\\win.mp4", "/abs/path.mp4", "a/../../b.mp4", "....mp4", "./.hidden.mp4"]) {
    const n = finalName(t, "abcdef", "mp4");
    assert.ok(!n.includes("/") && !n.includes("\\"), n);
    assert.ok(!n.startsWith("."), n);
    assert.notEqual(n, "..");
    assert.ok(n.endsWith(".mp4"), n);
  }
  assert.equal(finalName("../../etc/passwd.mp4", "abcdef", "mp4"), "etc passwd.mp4");
  assert.equal(finalName("....mp4", "abcdef", "mp4"), "bunkr-abcdef.mp4");
});

test("names: control chars, NUL, bidi overrides removed; whitespace collapsed; edges trimmed", () => {
  assert.equal(finalName("  a\u0000b\tc\n\r d‮gnp.mp4 ..", "abcdef", "mp4"), "a b c d gnp.mp4");
  assert.equal(cleanComponent(" .. x  y .. "), "x y");
});

test("names: unicode normalised to NFC", () => {
  const n = finalName("Café été.mp4", "abcdef", "mp4");
  assert.equal(n, "Café été.mp4");
  assert.equal(n, n.normalize("NFC"));
});

test("names: long names cut to <= 200 bytes on a code-point boundary, extension kept", () => {
  for (const unit of ["a", "é", "日", "\u{1F600}"]) {
    const n = finalName(unit.repeat(400) + ".mp4", "abcdef", "mp4");
    assert.ok(bytes(n) <= MAX_NAME_BYTES, `${unit}: ${bytes(n)}`);
    assert.ok(n.endsWith(".mp4"));
    assert.ok(!n.includes("�"));
  }
});

test("names: extension must match the container", () => {
  assert.equal(finalName("clip.avi", "abcdef", "mp4"), "clip.mp4");
  assert.equal(finalName("clip.MOV", "abcdef", "mov"), "clip.MOV");
  assert.equal(finalName("clip.mov", "abcdef", "mp4"), "clip.mov"); // same ISO-BMFF family
  assert.equal(finalName("clip.m4v", "abcdef", "mp4"), "clip.m4v");
  assert.equal(finalName("clip.mp4", "abcdef", "mkv"), "clip.mkv");
  assert.equal(finalName("clip.webm", "abcdef", "mkv"), "clip.webm");
  assert.equal(finalName("clip.mkv", "abcdef", "webm"), "clip.mkv"); // same Matroska family
  assert.equal(finalName("clip", "abcdef", "mp4"), "clip.mp4");
  assert.equal(finalName("Episode 1.5", "abcdef", "mp4"), "Episode 1.5.mp4");
  assert.equal(finalName("clip.mp4.part", "abcdef", "mp4"), "clip.mp4.mp4"); // never ends in .part
});

test("names: empty title -> bunkr-<slug>.<ext>", () => {
  assert.equal(finalName("", "abcdef", "mp4"), "bunkr-abcdef.mp4");
  assert.equal(finalName("   ", "abcdef", "mkv"), "bunkr-abcdef.mkv");
  assert.equal(finalName(".mp4", "abcdef", "mp4"), "bunkr-abcdef.mp4");
});

test("withSuffix: numbered collisions stay <= 200 bytes", () => {
  assert.equal(withSuffix("a.mp4", 1), "a.mp4");
  assert.equal(withSuffix("a.mp4", 2), "a (2).mp4");
  assert.equal(withSuffix("noext", 3), "noext (3)");
  const long = "x".repeat(196) + ".mp4";
  const n = withSuffix(long, 12);
  assert.ok(n.endsWith(" (12).mp4"));
  assert.ok(bytes(n) <= MAX_NAME_BYTES);
  const multi = "日".repeat(65) + ".mp4"; // 195 + 4 bytes
  const m = withSuffix(multi, 7);
  assert.ok(bytes(m) <= MAX_NAME_BYTES && m.endsWith(" (7).mp4") && !m.includes("�"));
});

test("magic: ftyp brands, EBML doctypes, junk", () => {
  const ftyp = (brand: string) =>
    Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftyp" + brand, "latin1"), Buffer.alloc(16)]);
  assert.equal(detectContainer(ftyp("isom"))?.ext, "mp4");
  assert.equal(detectContainer(ftyp("qt  "))?.ext, "mov");
  assert.equal(detectContainer(ftyp("M4V "))?.ext, "m4v");
  assert.deepEqual(detectContainer(ftyp("isom")), { family: "isobmff", ext: "mp4" });
  const ebml = (doc: string) =>
    Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88]), Buffer.from(doc), Buffer.alloc(8)]);
  assert.deepEqual(detectContainer(ebml("matroska")), { family: "matroska", ext: "mkv" });
  assert.deepEqual(detectContainer(ebml("webm")), { family: "matroska", ext: "webm" });
  for (const junk of [
    Buffer.from("<!DOCTYPE html><html>"),
    Buffer.from("PK\u0003\u0004 zip file here"),
    Buffer.alloc(3),
    Buffer.from("\x89PNG\r\n\x1a\n0000", "latin1"),
  ]) {
    assert.equal(detectContainer(junk), null);
  }
  assert.equal(looksLikeVideo(Buffer.from("<html><body>")), false);
  assert.equal(looksLikeVideo(ftyp("isom")), true);
  assert.equal(looksLikeVideo(Buffer.from("abc")), true); // undecided yet
});
