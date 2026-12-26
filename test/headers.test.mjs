import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import {
  MAX_DECODE_FILE_BYTES, assertPngStructure, needsImageProbe,
  parseImageHeader, pixelOpsReason, pixelOpsSupported, probeImageFile, readDecodeBuffer,
} from "../src/headers.mjs";

function makePng(w, h) {
  const png = new PNG({ width: w, height: h });
  png.data.fill(128);
  return PNG.sync.write(png);
}

function make16BitPngHeader(w, h) {
  // Minimal valid 33-byte PNG signature + IHDR with bitDepth=16, colorType=6
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(w, 16);
  buf.writeUInt32BE(h, 20);
  buf[24] = 16; // bitDepth
  buf[25] = 6; // RGBA
  buf[26] = 0;
  buf[27] = 0;
  buf[28] = 0;
  return buf;
}

function makeJpeg(w, h) {
  const data = Buffer.alloc(w * h * 4, 200);
  return Buffer.from(jpeg.encode({ width: w, height: h, data }, 85).data);
}

function makeJpegWithExifOrientation(w, h, orientation) {
  const base = makeJpeg(w, h);
  // Build minimal APP1 Exif segment with TIFF IFD0 Orientation tag 0x0112 (little-endian)
  const tiff = Buffer.alloc(26);
  tiff.write("II", 0, "ascii");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4); // IFD0 offset
  tiff.writeUInt16LE(1, 8); // 1 entry
  tiff.writeUInt16LE(0x0112, 10); // Orientation tag
  tiff.writeUInt16LE(3, 12); // SHORT
  tiff.writeUInt32LE(1, 14); // count=1
  tiff.writeUInt16LE(orientation, 18);
  const exifPayload = Buffer.concat([Buffer.from("Exif\0\0", "ascii"), tiff]);
  const app1 = Buffer.alloc(4 + exifPayload.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(exifPayload.length + 2, 2);
  exifPayload.copy(app1, 4);
  return Buffer.concat([base.subarray(0, 2), app1, base.subarray(2)]);
}

test("parseImageHeader parses valid PNG and 16-bit PNG, rejects truncated PNG without IHDR", () => {
  const res = parseImageHeader(makePng(321, 197));
  assert.deepEqual(res, {
    format: "png",
    mimeType: "image/png",
    ext: "png",
    width: 321,
    height: 197,
    bitDepth: 8,
    interlace: 0,
    exifOrientation: 1,
  });

  const png16 = parseImageHeader(make16BitPngHeader(120, 80));
  assert.equal(png16.bitDepth, 16);
  const png = make16BitPngHeader(120, 80);
  for (const [color, depth] of [[6, 1], [2, 4], [3, 16], [4, 2]]) {
    png[25] = color;
    png[24] = depth;
    assert.throws(() => parseImageHeader(png));
  }
  png[25] = 3;
  png[24] = 4;
  assert.equal(parseImageHeader(png).bitDepth, 4);

  // 24-byte fake PNG with signature & dimensions but missing IHDR must be rejected
  const fake24 = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(fake24, 0);
  fake24.writeUInt32BE(100, 16);
  fake24.writeUInt32BE(100, 20);
  assert.throws(() => parseImageHeader(fake24));
});

test("parseImageHeader parses JPEG dimensions, extracts EXIF Orientation, and rejects corrupt SOF / post-EOI", () => {
  const res = parseImageHeader(makeJpeg(416, 208));
  assert.equal(res.width, 416);
  assert.equal(res.height, 208);
  assert.equal(res.exifOrientation, 1);

  const rotated = parseImageHeader(makeJpegWithExifOrientation(400, 200, 6));
  assert.equal(rotated.width, 400);
  assert.equal(rotated.height, 200);
  assert.equal(rotated.exifOrientation, 6);

  // A prefix ending after SOF is insufficient: APP1 may immediately precede SOS.
  const jpeg = makeJpeg(4, 2);
  const app1 = makeJpegWithExifOrientation(4, 2, 6).subarray(2, 38);
  const sos = jpeg.indexOf(Buffer.from([0xff, 0xda]));
  const late = Buffer.concat([jpeg.subarray(0, sos), app1, jpeg.subarray(sos)]);
  assert.throws(() => parseImageHeader(late.subarray(0, sos), late.length));
  assert.equal(parseImageHeader(late).exifOrientation, 6);
  const streamed = parseImageHeader(late.subarray(0, 16), late.length, (pos, n) => late.subarray(pos, pos + n));
  assert.deepEqual(streamed, parseImageHeader(late));
  const sof = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
  jpeg[sof + 1] = 0xc1;
  jpeg[sof + 4] = 12;
  const hdr = parseImageHeader(jpeg);
  assert.equal(hdr.bitDepth, 12);
  assert.equal(pixelOpsSupported({ ...hdr, bytes: jpeg.length }), false);

  // SOF with invalid segLen=2 followed by bytes must be rejected
  const badSof = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x02, 0x08, 0x00, 0x10, 0x00, 0x20, 0x03, 0xff, 0xd9]);
  assert.throws(() => parseImageHeader(badSof));

  // SOF appearing AFTER EOI must be rejected
  const postEoi = Buffer.from([
    0xff, 0xd8, 0xff, 0xd9, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x20, 0x01, 0x01, 0x11, 0x00,
  ]);
  assert.throws(() => parseImageHeader(postEoi));
});

test("parseImageHeader strictly validates WebP VP8X, VP8, and VP8L container lengths", () => {
  // Valid VP8X
  const vp8x = Buffer.alloc(30);
  vp8x.write("RIFF", 0, "ascii");
  vp8x.writeUInt32LE(22, 4);
  vp8x.write("WEBP", 8, "ascii");
  vp8x.write("VP8X", 12, "ascii");
  vp8x.writeUInt32LE(10, 16);
  const wMinus1 = 2399;
  const hMinus1 = 1599;
  vp8x[24] = wMinus1 & 0xff;
  vp8x[25] = (wMinus1 >> 8) & 0xff;
  vp8x[26] = (wMinus1 >> 16) & 0xff;
  vp8x[27] = hMinus1 & 0xff;
  vp8x[28] = (hMinus1 >> 8) & 0xff;
  vp8x[29] = (hMinus1 >> 16) & 0xff;
  const r1 = parseImageHeader(vp8x);
  assert.equal(r1.width, 2400);
  assert.equal(r1.height, 1600);

  // Zero-length WebP chunk must be rejected
  const badWebp = Buffer.from(vp8x);
  badWebp.writeUInt32LE(0, 4);
  badWebp.writeUInt32LE(0, 16);
  assert.throws(() => parseImageHeader(badWebp));
  const outside = Buffer.from(vp8x);
  outside.writeUInt32LE(12, 4); // bytes exist in the file, but outside RIFF
  assert.throws(() => parseImageHeader(outside));

  // Valid VP8 lossy keyframe
  const vp8 = Buffer.alloc(30);
  vp8.write("RIFF", 0, "ascii");
  vp8.writeUInt32LE(22, 4);
  vp8.write("WEBP", 8, "ascii");
  vp8.write("VP8 ", 12, "ascii");
  vp8.writeUInt32LE(10, 16);
  vp8[20] = 0x00; // keyframe bit=0
  vp8[23] = 0x9d;
  vp8[24] = 0x01;
  vp8[25] = 0x2a;
  vp8.writeUInt16LE(800, 26);
  vp8.writeUInt16LE(600, 28);
  assert.equal(parseImageHeader(vp8).width, 800);

  // Valid VP8L lossless
  const vp8l = Buffer.alloc(26); // odd-sized payload needs a padding byte
  vp8l.write("RIFF", 0, "ascii");
  vp8l.writeUInt32LE(18, 4);
  vp8l.write("WEBP", 8, "ascii");
  vp8l.write("VP8L", 12, "ascii");
  vp8l.writeUInt32LE(5, 16);
  vp8l[20] = 0x2f;
  const bits = ((512 - 1) & 0x3fff) | (((256 - 1) & 0x3fff) << 14);
  vp8l.writeUInt32LE(bits >>> 0, 21);
  assert.equal(parseImageHeader(vp8l).width, 512);
  assert.throws(() => parseImageHeader(vp8l.subarray(0, 25)));
  const multi = Buffer.concat([vp8x, vp8l.subarray(12)]);
  multi.writeUInt32LE(multi.length - 8, 4);
  const streamed = () => parseImageHeader(multi.subarray(0, 30), multi.length, (o, n) => multi.subarray(o, o + n));
  assert.deepEqual(streamed(), parseImageHeader(multi));
  multi[multi.length - 1] = 1; // invalid odd-length padding
  assert.throws(streamed);
  multi[multi.length - 1] = 0;
  multi.writeUInt32LE(7, 34); // second chunk extends beyond RIFF
  assert.throws(streamed);
  assert.throws(() => parseImageHeader(multi));
});

test("WebP bounds chunk count and buffers streamed headers and odd-byte padding", () => {
  const webp = Buffer.alloc(30 + 100_000 * 10);
  webp.write("RIFF");
  webp.write("WEBPVP8X", 8);
  webp.writeUInt32LE(10, 16);
  webp.fill(Buffer.from("JUNK\x01\0\0\0x\0"), 30);
  const end = webp.length - 10; // VP8X + 99,999 unknown chunks
  webp.writeUInt32LE(end - 8, 4);
  let reads = 0;
  const stream = () => parseImageHeader(webp.subarray(0, 34), webp.length, (pos, n) => {
    reads++;
    assert.ok(n <= 65536 && pos + n <= end);
    return webp.subarray(pos, pos + n);
  });
  assert.equal(stream().format, "webp");
  assert.ok(reads > 0 && reads <= 16);
  webp[end - 1] = 1;
  assert.throws(stream, { code: "INVALID_IMAGE" });
  webp[end - 1] = 0;
  webp.writeUInt32LE(webp.length - 8, 4);
  assert.throws(() => parseImageHeader(webp), { code: "INVALID_IMAGE" });
});

test("parseImageHeader strictly validates GIF (13B) and BMP (DIB size, positive width, signed height)", () => {
  const gif13 = Buffer.alloc(13);
  gif13.write("GIF89a", 0, "ascii");
  gif13.writeUInt16LE(128, 6);
  gif13.writeUInt16LE(64, 8);
  assert.equal(parseImageHeader(gif13).width, 128);
  // 10-byte truncated GIF rejected
  assert.throws(() => parseImageHeader(gif13.subarray(0, 10)));

  const bmp = Buffer.alloc(54 + 300 * 150 * 3);
  bmp[0] = 0x42;
  bmp[1] = 0x4d;
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(300, 18);
  bmp.writeInt32LE(-150, 22); // negative top-down height is valid
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  assert.equal(parseImageHeader(bmp).width, 300);
  assert.equal(parseImageHeader(bmp).height, 150);
  assert.equal(parseImageHeader(bmp.subarray(0, 54), bmp.length).height, 150);
  for (const [pos, value] of [[2, bmp.length + 1], [2, 0], [10, 53], [10, bmp.length], [26, 2], [28, 0]]) {
    const bad = Buffer.from(bmp);
    if (pos < 26) bad.writeUInt32LE(value, pos);
    else bad.writeUInt16LE(value, pos);
    assert.throws(() => parseImageHeader(bad), `BMP field ${pos}=${value}`);
  }

  // Negative width must be rejected
  const negWidthBmp = Buffer.from(bmp);
  negWidthBmp.writeInt32LE(-300, 18);
  assert.throws(() => parseImageHeader(negWidthBmp));

  // Unknown DIB size must be rejected
  const badDib = Buffer.from(bmp);
  badDib.writeUInt32LE(77, 14);
  assert.throws(() => parseImageHeader(badDib));
});

test("pixel operations require supported format, precision and both decode budgets", () => {
  const atLimit = { format: "png", bitDepth: 8, interlace: 0, bytes: MAX_DECODE_FILE_BYTES, width: 8000, height: 8000 };
  assert.equal(pixelOpsSupported(atLimit), true);
  for (const change of [{ width: 8001 }, { bytes: atLimit.bytes + 1 }, { format: "webp" }, { bitDepth: 16 }]) {
    assert.equal(pixelOpsSupported({ ...atLimit, ...change }), false);
  }
});

test("interlaced PNG and unprobed legacy headers are never eligible by default", () => {
  const buf = makePng(12, 9);
  assertPngStructure(buf);
  buf[28] = 1;
  const header = { ...parseImageHeader(buf), bytes: buf.length };
  assert.equal(header.interlace, 1);
  assert.equal(pixelOpsSupported(header), false);
  assert.equal(pixelOpsReason(header), "PNG_INTERLACED");
  assert.throws(() => assertPngStructure(buf), /PNG_INTERLACED/);
  delete header.interlace;
  assert.equal(needsImageProbe(header), true);
  assert.equal(pixelOpsSupported(header), false);
  buf[28] = 2;
  assert.throws(() => parseImageHeader(buf));
  assert.throws(() => assertPngStructure(make16BitPngHeader(4, 4)), /BIT_DEPTH/);
});

test("PNG preflight bounds row and chunk counts, requires ordered chunks, palette and complete IEND", () => {
  // Only container structure is checked here; pngjs checks CRC/deflate.
  const chunk = (name, size) => {
    const data = Buffer.alloc(12 + size);
    data.writeUInt32BE(size);
    data.write(name, 4);
    return data;
  };
  const header = makePng(3, 2).subarray(0, 33);
  const indexed = Buffer.from(header);
  indexed[25] = 3;
  const palette = chunk("PLTE", 6);
  const pixels = chunk("IDAT", 1);
  const end = chunk("IEND", 0);
  const check = (...parts) => assertPngStructure(Buffer.concat(parts));
  check(indexed, palette, chunk("tRNS", 2), pixels, end);
  for (const middle of [
    [], [pixels, header.subarray(8)], [pixels, palette], [pixels, chunk("tEXt", 0), pixels],
    [palette, palette, pixels], [chunk("PLTE", 2), pixels], [chunk("PLTE", 771), pixels],
    [pixels, end], [chunk("IDAT", 0)], [chunk("tRNS", 1), pixels],
  ]) assert.throws(() => check(header, ...middle, end));
  assert.throws(() => check(indexed, pixels, end), /palette/);
  assert.throws(() => check(indexed, palette, chunk("tRNS", 3), pixels, end), /transparency/);
  assert.throws(() => check(header, pixels, end.subarray(0, 11)), /IEND/);
  const oversized = Buffer.from(pixels);
  oversized.writeUInt32BE(0xffffffff);
  assert.throws(() => check(header, oversized, end), /Truncated/);
  const many = Buffer.alloc(100_000 * 12);
  many.fill(chunk("tEXt", 0));
  assert.throws(() => check(header, many, pixels, end), /chunk limit/);
  header.writeUInt32BE(1_000_001, 20);
  assert.throws(() => check(header, pixels, end), /ROW_LIMIT/);
});

function segment(marker, data) {
  const b = Buffer.alloc(4 + data.length);
  b[0] = 0xff;
  b[1] = marker;
  b.writeUInt16BE(data.length + 2, 2);
  b.set(data, 4);
  return b;
}
const soi = Buffer.from([255, 216]);
const eoi = Buffer.from([255, 217]);
const entropy = Buffer.from([1, 2, 255, 0, 217, 3, 255, 208, 4, 255, 215, 5]);
function sof(factors, marker = 0xc0, w = 17, h = 19) {
  return segment(marker, [8, h >> 8, h & 255, w >> 8, w & 255, factors.length,
    ...factors.flatMap((f, i) => [i + 1, f, 0])]);
}
function sos(ids, start = 0, end = 63) {
  return segment(0xda, [ids.length, ...ids.flatMap(id => [id, 0]), start, end, 0]);
}

test("JPEG marker walker ignores embedded EOIs, survives scan escapes/restarts, fill and progressive scans", () => {
  const nested = Buffer.concat([soi, sof([17]), sos([1]), entropy, eoi]);
  const dc = sos([1], 0, 0);
  const ac = sos([1], 1, 63);
  const before = Buffer.concat([soi, segment(0xe0, nested), segment(0xfe, nested), sof([17], 0xc2), dc]);
  const main = Buffer.concat([
    before, entropy, Buffer.alloc(170000, 17), Buffer.from([255, 255]),
    segment(0xe3, nested), ac, entropy, Buffer.from([255]), eoi,
  ]);
  const parsed = parseImageHeader(main);
  assert.equal(parsed.supportedJPEG, true);
  let calls = 0;
  const streamed = parseImageHeader(main.subarray(0, 13), main.length, (p, n) => {
    calls++;
    assert.ok(n <= 65536);
    return main.subarray(p, p + n);
  });
  assert.deepEqual(streamed, parsed);
  assert.ok(calls < 10, "scan reads must be chunked, not byte-at-a-time");
  for (const invalid of [
    before, main.subarray(0, -1), main.subarray(0, -3), Buffer.concat([before, entropy, segment(0xfe, nested)]),
    Buffer.concat([soi, sof([17]), eoi]), Buffer.concat([soi, dc, entropy, eoi]),
    Buffer.concat([before, eoi]), Buffer.concat([before, entropy, sos([2]), entropy, eoi]),
  ]) assert.throws(() => parseImageHeader(invalid));
  assert.throws(() => parseImageHeader(main.subarray(0, 14), main.length, () => Buffer.alloc(0)));
});

test("JPEG SOF and SOS shape, component IDs, sampling factors and Adobe APP14 gate", () => {
  const header = (factors, marker, extra = [], scan = sos(factors.map((_, i) => i + 1))) =>
    parseImageHeader(Buffer.concat([soi, ...extra, sof(factors, marker), scan, entropy, eoi]));
  const adobe = segment(0xee, Buffer.from("Adobe\0d\0\0\0\0\0"));
  const four = [17, 17, 17, 17];
  assert.equal(header(four, 0xc0, [adobe]).supportedJPEG, true);
  assert.equal(header(four, 0xc0).supportedJPEG, false);
  adobe[9] = 1;
  assert.equal(header(four, 0xc0, [adobe]).supportedJPEG, false);
  assert.equal(header([17, 17], 0xc1).supportedJPEG, false);
  assert.equal(header([17], 0xc1).supportedJPEG, true);
  const lossless = header([17], 0xc3, [], sos([1], 1, 0));
  assert.equal(lossless.supportedJPEG, false);
  assert.equal(pixelOpsSupported({ ...lossless, bytes: 50 }), false);
  for (const factor of [0, 1, 16, 0x51, 0x15]) assert.throws(() => header([factor]));
  const duplicate = sof([17, 17, 17]);
  duplicate[13] = duplicate[10];
  assert.throws(() => parseImageHeader(Buffer.concat([soi, duplicate, sos([1]), entropy, eoi])));
  for (const scan of [sos([]), sos([1, 1]), sos([4]), segment(0xda, [1, 1, 0])]) {
    assert.throws(() => header([17, 17, 17], 0xc0, [], scan));
  }
  assert.throws(() => header([17], 0xc0, [], sos([1], 0, 64)));
  assert.throws(() => header([17], 0xc2, [], sos([1], 21, 20)));
  assert.throws(() => header([17, 17, 17], 0xc2, [], sos([1, 2, 3], 1, 63)));
  assert.throws(() => header([17], 0xc3, [], sos([1], 8, 0)));
});

test("JPEG permits an unused zero-symbol DHT but still charges the table and caps symbols", () => {
  const real = makeJpeg(17, 19);
  const withTable = data => parseImageHeader(Buffer.concat([soi, segment(0xc4, data), real.subarray(2)]));
  const empty = withTable(Buffer.alloc(17));
  assert.equal(empty.estimatedDecoderBytes, parseImageHeader(real).estimatedDecoderBytes + 16);
  assert.throws(() => withTable([0, 255, 2, ...Buffer.alloc(14 + 257)]), { code: "INVALID_IMAGE" });
});

test("JPEG memory model matches jpeg-js byte boundary and includes every DQT/DHT definition", () => {
  const real = makeJpeg(17, 19);
  const { estimatedDecoderBytes } = parseImageHeader(real);
  const decode = bytes => jpeg.decode(real, { maxMemoryUsageInMB: bytes / 1024 ** 2 });
  assert.equal(decode(estimatedDecoderBytes).height, 19);
  assert.throws(() => decode(estimatedDecoderBytes - 1), /maxMemoryUsageInMB/);
  const qt = segment(0xdb, [0, ...Buffer.alloc(64, 1), 0x11, ...Buffer.alloc(128, 1)]);
  const ht = segment(0xc4, [0, 1, ...Buffer.alloc(15), 0, 16, 0, 2, ...Buffer.alloc(14), 1, 2]);
  const fixture = (factors, w, h) => Buffer.concat([
    soi, qt, ht, sof(factors, 0xc0, w, h), sos([1, 2, 3]), entropy, ht, eoi,
  ]);
  const small = parseImageHeader(fixture([34, 17, 17], 17, 19));
  assert.equal(small.estimatedDecoderBytes, 17 * 19 * 7 + 256 * 24 + 64 * 17 + 256 * 2 + 2 * (17 + 18));
  const large = { ...parseImageHeader(fixture([17, 17, 17], 8000, 8000)), bytes: 512 };
  assert.equal(pixelOpsReason(large), "JPEG_DECODER_MEMORY_LIMIT");
  assert.equal(pixelOpsSupported({ ...large, estimatedDecoderBytes: 1024 ** 3 }), true);
  assert.equal(pixelOpsSupported({ ...large, estimatedDecoderBytes: 1024 ** 3 + 1 }), false);
  assert.equal(pixelOpsSupported({ ...large, estimatedDecoderBytes: 512, bytes: MAX_DECODE_FILE_BYTES + 1 }), false);
  assert.equal(pixelOpsSupported({ ...large, estimatedDecoderBytes: 512, width: 8001 }), false);
  assert.equal(pixelOpsSupported({ ...parseImageHeader(fixture([34, 17, 17], 8000, 8000)), bytes: 512 }), true);
  delete large.supportedJPEG;
  assert.equal(needsImageProbe(large), true);
  assert.equal(pixelOpsSupported(large), false);
  for (const bad of [segment(0xdb, [0, 1]), segment(0xc4, [0, 1, ...Buffer.alloc(15)])]) {
    assert.throws(() => parseImageHeader(Buffer.concat([soi, bad, real.subarray(2)])));
  }
});

function tmpInput(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-headers-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, "input.png");
  fs.writeFileSync(input, makePng(1, 1));
  return input;
}

test("bounded file reads use the opened fd and reject shrink/growth, even when fstat stays stale", t => {
  const input = tmpInput(t);
  const valid = fs.readFileSync(input);
  const stat = fs.fstatSync;
  let delta = 0;
  t.mock.method(fs, "fstatSync", (fd, options) => {
    const info = stat(fd, options);
    info.size += BigInt(delta);
    return info;
  });
  const read = fs.readSync;
  t.mock.method(fs, "readSync", (fd, buf, pos, n, off) => read(fd, buf, pos, Math.min(n, 7), off));
  assert.deepEqual(readDecodeBuffer(input), valid);
  assert.deepEqual(probeImageFile(input).buf, valid);
  for (const fn of [readDecodeBuffer, probeImageFile]) {
    delta = 1;
    assert.throws(() => fn(input), /truncated/);
    delta = -1;
    assert.throws(() => fn(input), /size changed/);
  }
});

test("equal sizes cannot hide one-nanosecond mtime or ctime changes on the input fd", t => {
  const input = tmpInput(t);
  const stat = fs.fstatSync;
  for (const key of ["mtimeNs", "ctimeNs"]) {
    const fds = [];
    const fault = t.mock.method(fs, "fstatSync", (fd, options) => {
      assert.equal(options?.bigint, true);
      const info = stat(fd, options);
      fds.push(fd);
      if (fds.length === 2) info[key] += 1n;
      return info;
    });
    assert.throws(() => probeImageFile(input), /changed during read/);
    fault.mock.restore();
    assert.equal(fds.length, 2);
    assert.equal(fds[0], fds[1]);
  }
});

test("large input: reject decode before reading, spool or hash in bounded chunks, flush and clean failures", t => {
  const input = tmpInput(t);
  const staged = input + ".tmp";
  const size = MAX_DECODE_FILE_BYTES + 1;
  fs.truncateSync(input, size);
  const read = fs.readSync;
  let reads = 0;
  t.mock.method(fs, "readSync", (fd, buf, pos, n, off) => {
    reads++;
    assert.ok(buf.length <= 256 * 1024);
    return read(fd, buf, pos, n, off);
  });
  const readFile = t.mock.method(fs, "readFileSync", () => { throw new Error("unbounded read"); });
  const stagePath = () => staged;
  assert.throws(() => probeImageFile(input, { decode: true, stagePath }), /100 MiB/);
  assert.throws(() => readDecodeBuffer(input), /100 MiB/);
  assert.equal(reads, 0);
  assert.throws(() => probeImageFile(input, { decode: h => h.width === 1, stagePath }), /100 MiB/);
  assert.equal(reads, 1);
  assert.equal(fs.existsSync(staged), false);
  const sync = t.mock.method(fs, "fsyncSync");
  const snapshot = probeImageFile(input, { decode: () => false, stagePath });
  assert.equal(snapshot.buf, undefined);
  assert.equal(snapshot.stagedPath, staged);
  assert.equal(snapshot.bytes, size);
  assert.equal(sync.mock.callCount(), 1);
  assert.equal(fs.statSync(staged).size, size);
  const readOnly = probeImageFile(staged);
  assert.equal(readOnly.sha256, snapshot.sha256);
  assert.equal(readOnly.stagedPath, undefined);
  const hash = crypto.createHash("sha256");
  const png = makePng(1, 1);
  hash.update(png);
  const zeros = Buffer.alloc(256 * 1024);
  for (let left = size - png.length; left > 0; left -= zeros.length) hash.update(zeros.subarray(0, left));
  assert.equal(snapshot.sha256, hash.digest("hex"));
  assert.throws(() => probeImageFile(input, { stagePath }), /EEXIST/);
  assert.equal(fs.statSync(staged).size, size, "open failure must not remove an existing file");
  fs.unlinkSync(staged);
  sync.mock.mockImplementation(() => { throw new Error("injected fsync failure"); });
  assert.throws(() => probeImageFile(input, { stagePath }), /injected fsync/);
  assert.equal(fs.existsSync(staged), false);
  assert.equal(readFile.mock.callCount(), 0);
});
