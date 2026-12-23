import assert from "node:assert/strict";
import test from "node:test";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { parseImageHeader } from "../src/headers.mjs";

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
    exifOrientation: 1,
  });

  const png16 = parseImageHeader(make16BitPngHeader(120, 80));
  assert.equal(png16.bitDepth, 16);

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
  const vp8l = Buffer.alloc(25);
  vp8l.write("RIFF", 0, "ascii");
  vp8l.writeUInt32LE(17, 4);
  vp8l.write("WEBP", 8, "ascii");
  vp8l.write("VP8L", 12, "ascii");
  vp8l.writeUInt32LE(5, 16);
  vp8l[20] = 0x2f;
  const bits = ((512 - 1) & 0x3fff) | (((256 - 1) & 0x3fff) << 14);
  vp8l.writeUInt32LE(bits >>> 0, 21);
  assert.equal(parseImageHeader(vp8l).width, 512);
});

test("parseImageHeader strictly validates GIF (13B) and BMP (DIB size, positive width, signed height)", () => {
  const gif13 = Buffer.alloc(13);
  gif13.write("GIF89a", 0, "ascii");
  gif13.writeUInt16LE(128, 6);
  gif13.writeUInt16LE(64, 8);
  assert.equal(parseImageHeader(gif13).width, 128);
  // 10-byte truncated GIF rejected
  assert.throws(() => parseImageHeader(gif13.subarray(0, 10)));

  const bmp = Buffer.alloc(54);
  bmp[0] = 0x42;
  bmp[1] = 0x4d;
  bmp.writeUInt32LE(54, 2);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(300, 18);
  bmp.writeInt32LE(-150, 22); // negative top-down height is valid
  bmp.writeUInt16LE(24, 28);
  assert.equal(parseImageHeader(bmp).width, 300);
  assert.equal(parseImageHeader(bmp).height, 150);

  // Negative width must be rejected
  const negWidthBmp = Buffer.from(bmp);
  negWidthBmp.writeInt32LE(-300, 18);
  assert.throws(() => parseImageHeader(negWidthBmp));

  // Unknown DIB size must be rejected
  const badDib = Buffer.from(bmp);
  badDib.writeUInt32LE(77, 14);
  assert.throws(() => parseImageHeader(badDib));
});
