import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { MAX_DECODE_FILE_BYTES, parseImageHeader } from "../src/headers.mjs";
import { cropRef, decodeImageFile, overviewRef, planOverviewLayout } from "../src/imaging.mjs";
import { IrisVault } from "../src/vault.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-admission-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const vault = new IrisVault(path.join(dir, "vault"));
  function input(name, data) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, data);
    return file;
  }
  return { vault, input };
}

// Valid Adam7 1x1 transparent RGBA PNG, including the interlaced IHDR CRC.
const adam7 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAFoEvQfAAAACklEQVR4AWMAAQAABQABNtCI3QAAAABJRU5ErkJggg==", "base64");
const box = { boxes: [{ x: 0, y: 0, w: 1, h: 1 }] };
const photo = jpeg.encode({ width: 2, height: 1, data: Buffer.alloc(8) }).data;
const png = PNG.sync.write(new PNG({ width: 2, height: 1 }));

test("Adam7 archives and legacy PNG/JPEG notes re-probe real blobs lazily without rewriting on read", t => {
  const { vault, input } = fixture(t);
  const decode = t.mock.method(PNG.sync, "read");
  for (const [name, bytes, supported] of [["adam7.png", adam7, false], ["plain.png", png, true], ["tiny.jpg", photo, true]]) {
    const file = input(name, bytes);
    const [item] = vault.inspect([file], { overview: !supported });
    assert.equal(item.pixelOpsSupported, supported);
    assert.equal(item.overviewPath, undefined);
    if (!supported) {
      assert.equal(item.pixelOpsReason, "PNG_INTERLACED");
      assert.throws(() => overviewRef(vault, item.sha256));
      assert.throws(() => cropRef(vault, item.sha256, box));
    }
    const note = JSON.parse(fs.readFileSync(item.notePath));
    const index = vault.loadIndex();
    for (const field of ["interlace", "estimatedDecoderBytes", "supportedJPEG"]) {
      delete note.image[field];
      delete index.items[item.sha256][field];
    }
    fs.writeFileSync(item.notePath, JSON.stringify(note));
    fs.writeFileSync(vault.indexPath, JSON.stringify(index));
    assert.equal(vault.verify().ok, true);
    assert.equal(vault.inspectRef(item.shortId).pixelOpsSupported, supported);
    const resolution = vault.resolveRef(item.sha256);
    for (const [key, value] of Object.entries(parseImageHeader(bytes))) assert.equal(resolution[key], value, key);
    assert.equal(fs.readFileSync(item.notePath, "utf8"), JSON.stringify(note));
    assert.equal(fs.readFileSync(vault.indexPath, "utf8"), JSON.stringify(index));
    vault.appendNote(item.sha256, { level: "overview", content: "legacy" });
    assert.equal(vault.readNote(item.sha256).note.image.format, item.format);
    assert.equal(vault.inspectRef(item.sha256).pixelOpsSupported, supported);
  }
  assert.equal(decode.mock.callCount(), 0);
});

test("new JPEG input missing primary EOI is never archived; PNG preflight runs before pngjs", t => {
  const { vault, input } = fixture(t);
  const truncated = input("truncated.jpg", photo.subarray(0, -2));
  assert.throws(() => vault.ingestFile(truncated), /truncated/);
  assert.throws(() => overviewRef(vault, truncated), /truncated/);
  assert.deepEqual(vault.loadIndex().items, {});
  const incomplete = input("incomplete.png", png.subarray(0, -1));
  const decoder = t.mock.method(PNG.sync, "read");
  assert.throws(() => decodeImageFile(incomplete, "png"), /IEND/);
  assert.equal(decoder.mock.callCount(), 0);
});

function largeJpeg(input) {
  // Valid, sparse JPEG: large APP payloads are skipped by length, never decoded.
  const file = input("large.jpg", photo.subarray(0, 2));
  const fd = fs.openSync(file, "r+");
  let pos = 2;
  try {
    const app = Buffer.from([255, 236, 255, 255]);
    while (pos <= MAX_DECODE_FILE_BYTES) {
      fs.writeSync(fd, app, 0, app.length, pos);
      pos += 65537;
    }
    fs.writeSync(fd, photo, 2, photo.length - 2, pos);
  } finally {
    fs.closeSync(fd);
  }
  return { file, size: pos + photo.length - 2 };
}

test("oversize decode requests reject on fstat; direct single streams a verified CAS blob", t => {
  const { vault, input } = fixture(t);
  const { file, size } = largeJpeg(input);
  const reads = t.mock.method(fs, "readSync");
  const readFiles = t.mock.method(fs, "readFileSync");
  const decoder = t.mock.method(jpeg, "decode");
  for (const request of [
    () => cropRef(vault, file, box), () => overviewRef(vault, file),
    () => overviewRef(vault, file, { layout: "pages" }), () => decodeImageFile(file, "jpeg"),
  ]) assert.throws(request, /100 MiB/);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(readFiles.mock.callCount(), 0);
  assert.equal(fs.existsSync(vault.blobsDir), false);
  reads.mock.restore();
  const direct = overviewRef(vault, file, { layout: "single", ruler: false });
  assert.equal(direct.strategy, "direct-blob");
  assert.equal(fs.statSync(direct.outputPath).size, size);
  assert.equal(vault.inspectRef(direct.sha256).pixelOpsSupported, false);
  assert.equal(vault.verify().ok, true);
  assert.equal(decoder.mock.callCount(), 0);
  assert.ok(readFiles.mock.calls.every(({ arguments: [p] }) => p !== file && p !== direct.outputPath));
  assert.ok(!fs.readdirSync(vault.blobsDir).some(name => name.endsWith(".tmp")));
});

test("equal-length source rewrite during streaming aborts before publication and removes the staged copy", t => {
  const { vault, input } = fixture(t);
  const { file, size } = largeJpeg(input);
  const read = fs.readSync;
  let changed = false;
  const fault = t.mock.method(fs, "readSync", (fd, buf, pos, length, offset) => {
    const n = read(fd, buf, pos, length, offset);
    if (!changed && offset === 0 && n === 256 * 1024) {
      changed = true;
      const writer = fs.openSync(file, "r+");
      try {
        // Change the first APP payload, which has already entered the snapshot.
        // Preserve EOF, dimensions, JPEG structure and all unread bytes.
        fs.writeSync(writer, Buffer.from([0xab]), 0, 1, 10);
        fs.futimesSync(writer, 1_000_000_000, 1_000_000_000);
      } finally {
        fs.closeSync(writer);
      }
    }
    return n;
  });
  assert.throws(() => vault.ingestFile(file), /changed during read/);
  fault.mock.restore();
  assert.equal(changed, true);
  assert.equal(fs.statSync(file).size, size);
  assert.deepEqual(fs.readdirSync(vault.blobsDir), []);
  assert.equal(fs.existsSync(vault.pendingDir), false);
  assert.equal(fs.existsSync(vault.indexPath), false);
  assert.equal(fs.existsSync(vault.notesDir), false);
  assert.equal(fs.existsSync(vault.lockPath), false);
});

test("direct single checks original SHA, dimensions and presence without decoding or re-ingesting", t => {
  const { vault, input } = fixture(t);
  const make = red => PNG.sync.write({ width: 2, height: 1, data: Buffer.from([red, 22, 33, 255, 44, 55, 66, 255]) });
  const original = make(11), replacement = make(12);
  assert.equal(original.length, replacement.length);
  assert.notDeepEqual(original, replacement);
  const { sha256, blobPath, notePath } = vault.ingestFile(input("small.png", original));
  const saved = fs.readFileSync(notePath);
  const decoder = t.mock.method(PNG.sync, "read");
  const opts = { layout: "single", ruler: false };
  const direct = () => overviewRef(vault, sha256, opts);
  assert.equal(planOverviewLayout([2, 1], opts).pixelExact, true); // pure geometry remains supported
  assert.equal(planOverviewLayout(vault.resolveRef(sha256), opts).pixelExact, true);
  assert.equal(direct().outputPath, blobPath);
  assert.equal(direct().maxNoteLevel, "verified-1:1");
  const index = vault.loadIndex();
  index.items[sha256].width++;
  vault.saveIndex(index);
  assert.throws(direct, /mismatch|metadata|dimensions/i);
  index.items[sha256].width--;
  vault.saveIndex(index);
  fs.writeFileSync(blobPath, replacement);
  assert.throws(direct, /SHA-256/);
  fs.unlinkSync(blobPath);
  assert.throws(direct, /ENOENT|missing/i);
  const outside = fs.mkdtempSync(path.join(path.dirname(vault.root), "outside-"));
  fs.symlinkSync(outside, blobPath, "junction");
  try {
    assert.throws(direct, /Unsafe vault node/);
    assert.deepEqual(fs.readdirSync(outside), []);
  } finally {
    fs.unlinkSync(blobPath);
  }
  assert.equal(decoder.mock.callCount(), 0);
  assert.deepEqual(fs.readFileSync(notePath), saved);
});

test("small BMP/GIF fit the size gate only; verified notes need explicit evidence and auto overview stays off", t => {
  const { vault, input } = fixture(t);
  const bmp = Buffer.alloc(54 + 4);
  bmp.write("BM");
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeUInt32LE(1, 18);
  bmp.writeUInt32LE(1, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  for (const file of [input("pixel.bmp", bmp), input("pixel.gif", gif)]) {
    const [item] = vault.inspect([file]);
    assert.equal(item.fitsReadFileSize, true);
    assert.equal(item.fitsLosslessReadFile, false);
    assert.equal(item.isLongStrip, false);
    assert.equal(item.overviewPath, undefined);
    assert.equal(item.overviewError, undefined);
    assert.match(item.recommendation, /uncalibrated/i);
    for (const layout of ["auto", "single"]) {
      const opts = { layout, ruler: false };
      const plan = planOverviewLayout(item, opts);
      assert.equal(plan.directBlob, true);
      assert.equal(plan.pixelExact, false);
      assert.equal(plan.maxNoteLevel, "overview");
      const out = overviewRef(vault, item.sha256, opts);
      assert.equal(out.strategy, "direct-blob");
      assert.equal(out.outputPath, item.blobPath);
      assert.equal(out.pixelExact, plan.pixelExact);
      assert.equal(out.maxNoteLevel, plan.maxNoteLevel);
    }
    assert.throws(() => vault.appendNote(item.sha256, { level: "verified-1:1", content: "unchecked" }), /region/);
    assert.equal(vault.readNote(item.sha256).note.observations.length, 0);
  }
  const [control] = vault.inspect([input("tiny.png", png)]);
  assert.equal(control.fitsReadFileSize, true);
  assert.equal(control.fitsLosslessReadFile, true);
  assert.equal(vault.appendNote(control.sha256, { level: "verified-1:1", content: "confirmed" }).firstId, "obs_1");
});
