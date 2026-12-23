/**
 * Zero-dependency strict binary header parser for common raster image formats.
 * Validates minimum container/chunk structure, extracts bitDepth (PNG) and
 * EXIF Orientation tag 0x0112 (JPEG, without reading GPS/device metadata).
 */

const MIME_BY_FORMAT = {
  png: { mimeType: "image/png", ext: "png" },
  jpeg: { mimeType: "image/jpeg", ext: "jpg" },
  webp: { mimeType: "image/webp", ext: "webp" },
  gif: { mimeType: "image/gif", ext: "gif" },
  bmp: { mimeType: "image/bmp", ext: "bmp" },
};

const VALID_PNG_BIT_DEPTHS = new Set([1, 2, 4, 8, 16]);
const VALID_PNG_COLOR_TYPES = new Set([0, 2, 3, 4, 6]);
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
  const ihdrType = buf.subarray(12, 16).toString("ascii");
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
    !VALID_PNG_BIT_DEPTHS.has(bitDepth) ||
    !VALID_PNG_COLOR_TYPES.has(colorType) ||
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
  const sig = buf.subarray(0, 6).toString("ascii");
  if (sig !== "GIF87a" && sig !== "GIF89a") return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (!width || !height) return null;
  return { format: "gif", ...MIME_BY_FORMAT.gif, width, height, bitDepth: 8, exifOrientation: 1 };
}

function parseBmp(buf) {
  if (buf.length < 26) return null;
  if (buf[0] !== 0x42 || buf[1] !== 0x4d) return null;
  const fileSize = buf.readUInt32LE(2);
  const dibSize = buf.readUInt32LE(14);
  if (!VALID_BMP_DIB_SIZES.has(dibSize)) return null;
  if (buf.length < 14 + dibSize) return null;
  if (fileSize > 0 && fileSize < 14 + dibSize) return null;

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
  if (!width || !height) return null;
  return { format: "bmp", ...MIME_BY_FORMAT.bmp, width, height, bitDepth, exifOrientation: 1 };
}

function parseWebp(buf) {
  if (buf.length < 25) return null;
  if (
    buf.subarray(0, 4).toString("ascii") !== "RIFF" ||
    buf.subarray(8, 12).toString("ascii") !== "WEBP"
  ) {
    return null;
  }
  const riffSize = buf.readUInt32LE(4);
  const chunk = buf.subarray(12, 16).toString("ascii");
  const chunkSize = buf.readUInt32LE(16);
  if (riffSize < 12 || chunkSize === 0) return null;
  if (8 + riffSize > buf.length) return null;
  if (20 + chunkSize > buf.length) return null;

  if (chunk === "VP8X") {
    if (chunkSize < 10 || buf.length < 30) return null;
    // Reserved bits (bits 6..7 of byte 20 and bytes 21..23 must be 0 per RIFF WebP spec)
    if ((buf[20] & 0xc0) !== 0 || buf[21] !== 0 || buf[22] !== 0 || buf[23] !== 0) return null;
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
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
  if (seg.subarray(0, 6).toString("ascii") !== "Exif\0\0") return null;
  const tiff = seg.subarray(6);
  if (tiff.length < 8) return null;
  const byteOrder = tiff.subarray(0, 2).toString("ascii");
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

function parseJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  let exifOrientation = 1;

  while (offset + 1 < buf.length) {
    if (buf[offset] !== 0xff) return null;
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;

    // EOI or SOS terminates header scan immediately
    if (marker === 0xd9 || marker === 0xda) break;
    // Standalone markers without length
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }

    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) return null;
    const segEnd = offset + segLen;

    if (marker === 0xe1 && exifOrientation === 1) {
      const orient = parseExifOrientation(buf.subarray(offset + 2, segEnd));
      if (orient !== null) exifOrientation = orient;
    }

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segLen < 8 || offset + 8 > segEnd) return null;
      const precision = buf[offset + 2];
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      const components = buf[offset + 7];
      if (!width || !height || components < 1 || segLen !== 8 + components * 3) {
        return null;
      }
      return {
        format: "jpeg",
        ...MIME_BY_FORMAT.jpeg,
        width,
        height,
        bitDepth: precision,
        exifOrientation,
      };
    }

    offset = segEnd;
  }
  return null;
}

/**
 * Parse format, pixel dimensions, bit depth, and EXIF orientation from a Buffer.
 * @param {Buffer} buf
 * @returns {{ format: string, mimeType: string, ext: string, width: number, height: number, bitDepth: number, exifOrientation: number }}
 */
export function parseImageHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 13) {
    throw new Error("Input buffer is too small to be a valid image");
  }
  const parsed =
    parsePng(buf) ||
    parseJpeg(buf) ||
    parseWebp(buf) ||
    parseGif(buf) ||
    parseBmp(buf);
  if (!parsed) {
    throw new Error("Unsupported, corrupt, or truncated image header (supported: PNG, JPEG, WebP, GIF, BMP)");
  }
  return parsed;
}
