/**
 * Zero-dependency strict binary header parser for common raster image formats.
 * Validates minimum container/chunk structure, extracts bitDepth (PNG) and
 * EXIF Orientation tag 0x0112 (JPEG, without reading GPS/device metadata).
 */

export const MIME_BY_FORMAT = {
  png: { mimeType: "image/png", ext: "png" },
  jpeg: { mimeType: "image/jpeg", ext: "jpg" },
  webp: { mimeType: "image/webp", ext: "webp" },
  gif: { mimeType: "image/gif", ext: "gif" },
  bmp: { mimeType: "image/bmp", ext: "bmp" },
};

export const MAX_DECODE_PIXELS = 64_000_000;
export const MAX_DECODE_FILE_BYTES = 100 * 1024 * 1024;

export function pixelOpsSupported({ format, bitDepth, width, height, bytes }) {
  return (format === "png" || format === "jpeg") && bitDepth === 8 &&
    width * height <= MAX_DECODE_PIXELS && bytes <= MAX_DECODE_FILE_BYTES;
}

const PNG_DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const VALID_BMP_DIB_SIZES = new Set([12, 40, 52, 56, 108, 124]);

function parsePng(buf) {
  // 8-byte signature + 4-byte len + 4-byte "IHDR" + 13-byte IHDR data + 4-byte CRC = 33 bytes
  if (buf.length < 33) return null;
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return null;
  }
  const ihdrLen = buf.readUInt32BE(8);
  const ihdrType = buf.toString("latin1", 12, 16);
  if (ihdrLen !== 13 || ihdrType !== "IHDR") return null;

  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  const compression = buf[26];
  const filter = buf[27];
  const interlace = buf[28];

  if (
    !width ||
    !height ||
    width > 0x7fffffff ||
    height > 0x7fffffff ||
    !PNG_DEPTHS[colorType]?.includes(bitDepth) ||
    compression !== 0 ||
    filter !== 0 ||
    (interlace !== 0 && interlace !== 1)
  ) {
    return null;
  }
  return { format: "png", ...MIME_BY_FORMAT.png, width, height, bitDepth, exifOrientation: 1 };
}

function parseGif(buf) {
  // 6-byte signature + 7-byte Logical Screen Descriptor = 13 bytes minimum
  if (buf.length < 13) return null;
  const sig = buf.toString("latin1", 0, 6);
  if (sig !== "GIF87a" && sig !== "GIF89a") return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (!width || !height) return null;
  return { format: "gif", ...MIME_BY_FORMAT.gif, width, height, bitDepth: 8, exifOrientation: 1 };
}

function parseBmp(buf, fileBytes) {
  if (buf.length < 26) return null;
  if (buf[0] !== 0x42 || buf[1] !== 0x4d) return null;
  const fileSize = buf.readUInt32LE(2);
  const pixelOffset = buf.readUInt32LE(10);
  const dibSize = buf.readUInt32LE(14);
  if (!VALID_BMP_DIB_SIZES.has(dibSize)) return null;
  if (buf.length < 14 + dibSize) return null;
  if (fileSize !== fileBytes || pixelOffset < 14 + dibSize || pixelOffset >= fileSize) return null;
  if (buf.readUInt16LE(dibSize === 12 ? 22 : 26) !== 1) return null;

  let width = 0;
  let height = 0;
  let bitDepth = 8;
  if (dibSize === 12) {
    width = buf.readUInt16LE(18);
    height = buf.readUInt16LE(20);
    bitDepth = buf.readUInt16LE(24);
  } else {
    const rawWidth = buf.readInt32LE(18);
    const rawHeight = buf.readInt32LE(22);
    // BMP width must be positive; height may be negative (top-down DIB)
    if (rawWidth <= 0 || rawHeight === 0 || rawHeight === -2147483648) return null;
    width = rawWidth;
    height = Math.abs(rawHeight);
    bitDepth = buf.readUInt16LE(28);
  }
  const depths = dibSize === 12 ? [1, 4, 8, 24] : [1, 4, 8, 16, 24, 32];
  if (!width || !height || !depths.includes(bitDepth)) return null;
  const compression = dibSize === 12 ? 0 : buf.readUInt32LE(30);
  if (compression === 0 && Math.ceil(width * bitDepth / 32) * 4 * height > fileSize - pixelOffset) return null;
  return { format: "bmp", ...MIME_BY_FORMAT.bmp, width, height, bitDepth, exifOrientation: 1 };
}

function parseWebp(buf, fileBytes, readAt) {
  if (buf.length < 25) return null;
  if (
    buf.toString("latin1", 0, 4) !== "RIFF" ||
    buf.toString("latin1", 8, 12) !== "WEBP"
  ) {
    return null;
  }
  const riffSize = buf.readUInt32LE(4);
  const chunk = buf.toString("latin1", 12, 16);
  const chunkSize = buf.readUInt32LE(16);
  if (riffSize < 12 || chunkSize === 0) return null;
  const riffEnd = 8 + riffSize;
  if (riffEnd > fileBytes || (riffSize & 1) !== 0) return null;
  // Skip each payload, checking the chunk length and odd-byte padding even
  // when the verifier supplied only the beginning of a large WebP.
  const range = (pos, n) => pos + n <= buf.length ? buf.subarray(pos, pos + n) : readAt?.(pos, n);
  for (let pos = 12; pos < riffEnd;) {
    if (pos + 8 > riffEnd) return null;
    const header = range(pos, 8);
    if (header?.length !== 8) return null;
    const size = header.readUInt32LE(4);
    pos += 8 + size;
    if (pos + (size & 1) > riffEnd) return null;
    if (size & 1) {
      if (range(pos, 1)?.[0] !== 0) return null;
      pos++;
    }
  }

  if (chunk === "VP8X") {
    if (chunkSize !== 10 || buf.length < 30) return null;
    if ((buf[20] & 0xc1) !== 0 || buf[21] !== 0 || buf[22] !== 0 || buf[23] !== 0) return null;
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    if (width * height > 0xffffffff) return null;
    return { format: "webp", ...MIME_BY_FORMAT.webp, width, height, bitDepth: 8, exifOrientation: 1 };
  }
  if (chunk === "VP8 ") {
    if (chunkSize < 10 || buf.length < 30) return null;
    // Bit 0 of 3-byte frame tag must be 0 (keyframe)
    if ((buf[20] & 0x01) !== 0) return null;
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    if (!width || !height) return null;
    return { format: "webp", ...MIME_BY_FORMAT.webp, width, height, bitDepth: 8, exifOrientation: 1 };
  }
  if (chunk === "VP8L") {
    if (chunkSize < 5 || buf.length < 25 || buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    if (bits >>> 29) return null; // VP8L version must be zero
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { format: "webp", ...MIME_BY_FORMAT.webp, width, height, bitDepth: 8, exifOrientation: 1 };
  }
  return null;
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

/**
 * Extract ONLY EXIF Orientation tag (0x0112, values 1..8) from an APP1 Exif segment.
 * Deliberately ignores all GPS, camera, and personal EXIF tags.
 */
function parseExifOrientation(seg) {
  if (seg.length < 14) return null;
  if (seg.toString("latin1", 0, 6) !== "Exif\0\0") return null;
  const tiff = seg.subarray(6);
  if (tiff.length < 8) return null;
  const byteOrder = tiff.toString("latin1", 0, 2);
  const le = byteOrder === "II";
  if (!le && byteOrder !== "MM") return null;
  const readU16 = (off) => (le ? tiff.readUInt16LE(off) : tiff.readUInt16BE(off));
  const readU32 = (off) => (le ? tiff.readUInt32LE(off) : tiff.readUInt32BE(off));
  if (readU16(2) !== 42) return null;
  const ifd0Offset = readU32(4);
  if (ifd0Offset < 8 || ifd0Offset + 2 > tiff.length) return null;
  const entryCount = readU16(ifd0Offset);
  for (let i = 0; i < entryCount; i++) {
    const pos = ifd0Offset + 2 + i * 12;
    if (pos + 12 > tiff.length) break;
    const tag = readU16(pos);
    if (tag === 0x0112) {
      const type = readU16(pos + 2);
      const count = readU32(pos + 4);
      if (type === 3 && count === 1) {
        const val = readU16(pos + 8);
        if (val >= 1 && val <= 8) return val;
      }
      break;
    }
  }
  return null;
}

function parseJpeg(buf, fileBytes, readAt) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  const range = (pos, n) => pos + n <= buf.length ? buf.subarray(pos, pos + n) : readAt?.(pos, n);
  const byte = pos => pos < buf.length ? buf[pos] : readAt?.(pos, 1)?.[0];
  let offset = 2;
  let frame = null;
  let exifOrientation = null;

  while (offset + 1 < fileBytes) {
    if (byte(offset++) !== 0xff) return null;
    let marker;
    do {
      if (offset >= fileBytes) return null;
      marker = byte(offset++);
    } while (marker === 0xff);
    if (marker === undefined) return null;

    // APP1 may come after SOF. Do not accept a short prefix as a complete header.
    if (marker === 0xd9 || marker === 0xda) {
      return frame && { ...frame, exifOrientation: exifOrientation ?? 1 };
    }
    // Standalone markers without length
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }

    if (offset + 2 > fileBytes) break;
    const segLen = range(offset, 2)?.readUInt16BE(0);
    if (!segLen || segLen < 2 || offset + segLen > fileBytes) return null;
    const segEnd = offset + segLen;

    if (marker === 0xe1 && exifOrientation === null) {
      const app1 = range(offset + 2, segLen - 2);
      if (!app1) return null;
      exifOrientation = parseExifOrientation(app1);
    }

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (frame || segLen < 8) return null;
      const sof = range(offset + 2, 6);
      if (!sof) return null;
      const precision = sof[0];
      const lossless = (marker & 3) === 3;
      if (lossless ? precision < 2 || precision > 16 : precision !== 8 && precision !== 12) return null;
      const height = sof.readUInt16BE(1);
      const width = sof.readUInt16BE(3);
      const components = sof[5];
      if (!width || !height || components < 1 || segLen !== 8 + components * 3) {
        return null;
      }
      frame = {
        format: "jpeg",
        ...MIME_BY_FORMAT.jpeg,
        width,
        height,
        bitDepth: precision,
      };
    }

    offset = segEnd;
  }
  return null;
}

/**
 * Parse format, pixel dimensions, bit depth, and EXIF orientation from a Buffer.
 * @param {Buffer} buf
 * @param {number} [fileBytes] Actual file length when buf contains only a header prefix.
 * @param {(offset: number, length: number) => Buffer} [readAt] Positional reads for later JPEG/RIFF segments.
 * @returns {{ format: string, mimeType: string, ext: string, width: number, height: number, bitDepth: number, exifOrientation: number }}
 */
export function parseImageHeader(buf, fileBytes = buf?.length, readAt) {
  if (!Buffer.isBuffer(buf) || buf.length < 13 || !Number.isSafeInteger(fileBytes) || fileBytes < buf.length) {
    throw new Error("Input buffer is too small to be a valid image");
  }
  const parsed =
    parsePng(buf) ||
    parseJpeg(buf, fileBytes, readAt) ||
    parseWebp(buf, fileBytes, readAt) ||
    parseGif(buf) ||
    parseBmp(buf, fileBytes);
  if (!parsed) {
    throw new Error("Unsupported, corrupt, or truncated image header (supported: PNG, JPEG, WebP, GIF, BMP)");
  }
  return parsed;
}
