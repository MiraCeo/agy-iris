/**
 * Zero-dependency strict binary header parser for common raster image formats.
 * Bounded input snapshots, container checks, decode budgets and
 * EXIF Orientation tag 0x0112 (JPEG, without reading GPS/device metadata).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MIME_BY_FORMAT = {
  png: { mimeType: "image/png", ext: "png" },
  jpeg: { mimeType: "image/jpeg", ext: "jpg" },
  webp: { mimeType: "image/webp", ext: "webp" },
  gif: { mimeType: "image/gif", ext: "gif" },
  bmp: { mimeType: "image/bmp", ext: "bmp" },
};

export const MAX_DECODE_PIXELS = 64_000_000;
export const MAX_DECODE_FILE_BYTES = 100 * 1024 * 1024;

const MAX_JPEG_DECODER_BYTES = 1024 ** 3;
const MAX_PNG_ROWS = 1_000_000;
const MAX_PNG_CHUNKS = 100_000;
const MAX_WEBP_CHUNKS = 100_000;

// Old schema-v1 projections do not carry these fields. Never infer decoder
// eligibility from the extension, or treat an unknown interlace flag as zero.
export function needsImageProbe(item) {
  return item.bitDepth === undefined || item.exifOrientation === undefined ||
    (item.format === "png" && item.interlace === undefined) ||
    (item.format === "jpeg" && (item.supportedJPEG === undefined || item.estimatedDecoderBytes === undefined));
}

export function pixelOpsReason(item) {
  const { format, bitDepth, width, height, bytes } = item;
  if (format !== "png" && format !== "jpeg") return "UNSUPPORTED_FORMAT";
  if (format === "png" && item.interlace !== 0) return "PNG_INTERLACED";
  if (bitDepth !== 8) return "UNSUPPORTED_BIT_DEPTH";
  if (!(width > 0 && height > 0 && width * height <= MAX_DECODE_PIXELS)) return "PIXEL_LIMIT";
  if (!(bytes > 0 && bytes <= MAX_DECODE_FILE_BYTES)) return "FILE_SIZE_LIMIT";
  if (format === "png" && height > MAX_PNG_ROWS) return "PNG_ROW_LIMIT";
  if (format === "jpeg") {
    if (item.supportedJPEG !== true) return "UNSUPPORTED_JPEG";
    if (!(item.estimatedDecoderBytes > 0 && item.estimatedDecoderBytes <= MAX_JPEG_DECODER_BYTES)) {
      return "JPEG_DECODER_MEMORY_LIMIT";
    }
  }
}

export function pixelOpsSupported(item) {
  return pixelOpsReason(item) === undefined;
}

function withInputFile(filePath, decode, fn) {
  const absInput = path.resolve(filePath);
  const fd = fs.openSync(absInput, "r");
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw new Error(`Path is not a regular file: ${absInput}`);
    const bytes = Number(stat.size);
    if (!Number.isSafeInteger(bytes)) throw new Error("File size is not representable");
    if (bytes > MAX_DECODE_FILE_BYTES && typeof decode === "function") {
      const readAt = (pos, n) => readExact(fd, pos, n);
      decode = decode({ ...parseImageHeader(readAt(0, 64 * 1024), bytes, readAt), bytes });
    }
    if (decode && bytes > MAX_DECODE_FILE_BYTES) {
      throw new Error(
        `Image file size (${bytes} bytes) exceeds pure-JS decode limit (${MAX_DECODE_FILE_BYTES} bytes, 100 MiB).`,
      );
    }
    const result = fn(fd, { absInput, stat, bytes });
    const extra = fs.readSync(fd, Buffer.alloc(1), 0, 1, bytes);
    // A writer can change only the already-read part, without changing EOF.
    // Compare full precision times on this open file, never the path's new target.
    const after = fs.fstatSync(fd, { bigint: true });
    if (extra || after.size !== stat.size) throw new Error("File size changed during read");
    if (after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs) {
      throw new Error("Source file changed during read (mtime or ctime)");
    }
    return result;
  } finally {
    fs.closeSync(fd);
  }
}

export function readExact(fd, offset, length, buffer = Buffer.allocUnsafe(length)) {
  for (let pos = 0; pos < length;) {
    const n = fs.readSync(fd, buffer, pos, length - pos, offset + pos);
    if (!n) throw new Error("File truncated during read");
    pos += n;
  }
  return buffer.subarray(0, length);
}

export function readDecodeBuffer(filePath) {
  return withInputFile(filePath, true, (fd, { bytes }) => readExact(fd, 0, bytes));
}

// Small files have a single, immutable in-memory snapshot. Large inputs are
// hashed while being spooled; a read-only SHA lookup needs no temporary file.
// On success, ownership of stagedPath (if present) passes to the caller.
export function probeImageFile(filePath, { decode = false, stagePath, forceStream = false, onStreamChunk } = {}) {
  let stagedPath;
  try {
    return withInputFile(filePath, decode, (fd, info) => {
      const { bytes } = info;
      const hash = crypto.createHash("sha256");
      if (!forceStream && bytes <= MAX_DECODE_FILE_BYTES) {
        const buf = readExact(fd, 0, bytes);
        return { ...info, buf, header: parseImageHeader(buf), sha256: hash.update(buf).digest("hex") };
      }
      let stagedFd;
      if (stagePath) {
        const tmp = stagePath();
        stagedFd = fs.openSync(tmp, "wx+");
        stagedPath = tmp;
      }
      try {
        const scratch = Buffer.allocUnsafe(256 * 1024);
        for (let offset = 0; offset < bytes; offset += scratch.length) {
          const chunk = readExact(fd, offset, Math.min(scratch.length, bytes - offset), scratch);
          onStreamChunk?.(chunk);
          hash.update(chunk);
          if (stagedFd === undefined) continue;
          for (let pos = 0; pos < chunk.length;) {
            const n = fs.writeSync(stagedFd, chunk, pos, chunk.length - pos);
            if (!n) throw new Error("Incomplete staging write");
            pos += n;
          }
        }
        if (stagedFd !== undefined) fs.fsyncSync(stagedFd);
        const readAt = (pos, n) => readExact(stagedFd ?? fd, pos, n);
        const header = parseImageHeader(readAt(0, Math.min(bytes, 64 * 1024)), bytes, readAt);
        return { ...info, stagedPath, header, sha256: hash.digest("hex") };
      } finally {
        if (stagedFd !== undefined) fs.closeSync(stagedFd);
      }
    });
  } catch (err) {
    if (stagedPath) {
      try { fs.unlinkSync(stagedPath); } catch { /* preserve the original error */ }
    }
    throw err;
  }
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
  return { format: "png", ...MIME_BY_FORMAT.png, width, height, bitDepth, interlace, exifOrientation: 1 };
}

// Admission to pngjs, not the archive. Check the exact buffer passed to the
// decoder; CRC and deflate validation remain the decoder's responsibility.
export function assertPngStructure(buf) {
  const header = parsePng(buf);
  if (!header) throw new Error("Invalid PNG IHDR");
  const reason = pixelOpsReason({ ...header, bytes: buf.length });
  if (reason) throw new Error(`PNG decode rejected: ${reason}`);
  const color = buf[25];
  let palette = 0, transparency = false, idat = false, ended = false, dataBytes = 0;
  for (let pos = 8, count = 0; pos + 12 <= buf.length;) {
    if (++count > MAX_PNG_CHUNKS) throw new Error("PNG chunk limit exceeded");
    const size = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    const next = pos + 12 + size;
    if (next > buf.length) throw new Error("Truncated PNG chunk");
    if (type === "IHDR") {
      if (pos !== 8) throw new Error("Duplicate PNG IHDR");
    } else if (type === "PLTE") {
      if (palette || transparency || idat || !size || size % 3 || size > 768 || color === 0 || color === 4) {
        throw new Error("Invalid PNG palette");
      }
      palette = size / 3;
    } else if (type === "tRNS") {
      const valid = (color === 0 && size === 2) || (color === 2 && size === 6) ||
        (color === 3 && size > 0 && size <= palette);
      if (transparency || idat || !valid) throw new Error("Invalid PNG transparency");
      transparency = true;
    } else if (type === "IDAT") {
      if (ended || (color === 3 && !palette)) throw new Error("Invalid PNG IDAT sequence or palette");
      idat = true;
      dataBytes += size;
    } else if (type === "IEND") {
      if (!dataBytes || size || next !== buf.length) throw new Error("Invalid PNG IDAT or IEND");
      return;
    } else if (!/^[a-z][A-Za-z][A-Z][A-Za-z]$/.test(type)) {
      throw new Error("Unknown critical or invalid PNG chunk");
    }
    if (idat && type !== "IDAT") ended = true;
    pos = next;
  }
  throw new Error("Missing or truncated PNG IEND");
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
  // Refill at the next needed header or pad byte, not once per tiny chunk.
  let start = 0, window = buf;
  function range(pos, n) {
    if (pos + n > start + window.length) {
      const length = Math.min(riffEnd - pos, 64 * 1024);
      window = readAt?.(pos, length);
      if (window?.length !== length) return null;
      start = pos;
    }
    return window.subarray(pos - start, pos - start + n);
  }
  for (let pos = 12, count = 0; pos < riffEnd;) {
    if (++count > MAX_WEBP_CHUNKS || pos + 8 > riffEnd) return null;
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

// jpeg-js@0.4.4 charges MCU-padded coefficient blocks and the (differently
// rounded) component sample planes, plus interleaved data and final RGBA.
function jpegDecoderBytes({ width, height, components }, tableBytes) {
  const maxH = Math.max(...components.map(c => c.h));
  const maxV = Math.max(...components.map(c => c.v));
  const mcusX = Math.ceil(width / (8 * maxH));
  const mcusY = Math.ceil(height / (8 * maxV));
  let bytes = width * height * (components.length + 4) + tableBytes;
  for (const { h, v } of components) {
    const blocksMCU = mcusX * mcusY * h * v;
    const blocksX = Math.ceil(Math.ceil(width / 8) * h / maxH);
    const blocksY = Math.ceil(Math.ceil(height / 8) * v / maxV);
    bytes += 256 * blocksMCU + 64 * blocksX * blocksY;
  }
  return bytes;
}

// Count allocations, not table IDs. A table redefinition in a later scan
// still consumes budget. Accumulate as we walk rather than storing all tables.
function jpegTableBytes(marker, data) {
  let bytes = 0;
  for (let pos = 0; pos < data.length;) {
    const spec = data[pos++];
    if ((spec & 15) > 3 || (spec >> 4) > 1) return null;
    if (marker === 0xdb) {
      pos += (spec >> 4) ? 128 : 64;
      bytes += 256;
    } else {
      if (pos + 16 > data.length) return null;
      let symbols = 0;
      for (let i = 0; i < 16; i++) symbols += data[pos++];
      if (symbols > 256) return null;
      pos += symbols;
      bytes += 16 + symbols;
    }
    if (pos > data.length) return null;
  }
  return bytes || null;
}

function jpegFrame(marker, data) {
  if (data.length < 6) return null;
  const bitDepth = data[0];
  const lossless = (marker & 3) === 3;
  if (lossless ? bitDepth < 2 || bitDepth > 16 : bitDepth !== 8 && bitDepth !== 12) return null;
  if (marker === 0xc0 && bitDepth !== 8) return null;
  const height = data.readUInt16BE(1);
  const width = data.readUInt16BE(3);
  const count = data[5];
  if (!width || !height || !count || data.length !== 6 + count * 3) return null;
  const ids = new Set();
  const components = [];
  for (let i = 6; i < data.length; i += 3) {
    const h = data[i + 1] >> 4, v = data[i + 1] & 15;
    if (ids.has(data[i]) || h < 1 || h > 4 || v < 1 || v > 4 || data[i + 2] > 3) return null;
    ids.add(data[i]);
    components.push({ h, v });
  }
  return { marker, width, height, bitDepth, components, ids };
}

function validScan(frame, data) {
  const count = data[0];
  if (!frame || !count || count > 4 || data.length !== 4 + count * 2) return false;
  const ids = new Set();
  for (let pos = 1; pos < 1 + count * 2; pos += 2) {
    const id = data[pos], tables = data[pos + 1];
    if (!frame.ids.has(id) || ids.has(id) || (tables >> 4) > 3 || (tables & 15) > 3) return false;
    ids.add(id);
  }
  const start = data.at(-3), end = data.at(-2);
  const high = data.at(-1) >> 4, low = data.at(-1) & 15;
  switch (frame.marker & 3) {
    case 3: // Lossless: predictor selection and point transform
      return start >= 1 && start <= 7 && end === 0 && !high && low < frame.bitDepth;
    case 2: // Progressive: DC or one component's AC band, optionally refined
      return (start === 0 ? end === 0 : count === 1 && start <= end && end <= 63) &&
        high <= 13 && low <= 13 && (!high || high === low + 1);
    default:
      return start === 0 && end === 63 && !high && !low;
  }
}

function parseJpeg(buf, fileBytes, readAt) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  // A refill covers the longest possible segment payload. Entropy walks use
  // indexOf within each window instead of issuing one readAt per byte.
  let start = 0, window = buf;
  function ensure(pos, n) {
    if (pos + n > fileBytes) return false;
    if (pos + n <= start + window.length) return true;
    const length = Math.min(fileBytes - pos, 64 * 1024);
    const next = readAt?.(pos, length);
    if (next?.length !== length) return false;
    start = pos;
    window = next;
    return true;
  }

  let offset = 2, frame, exifOrientation, adobe = false, tableBytes = 0;
  let inScan = false, scanData = false, scanned = false;
  while (offset < fileBytes) {
    if (!ensure(offset, 1)) return null;
    if (inScan) {
      const next = window.indexOf(0xff, offset - start);
      const end = start + (next < 0 ? window.length : next);
      if (end > offset) scanData = true;
      offset = end;
      if (next < 0) continue;
    }
    if (window[offset++ - start] !== 0xff) return null;
    let marker;
    do {
      if (!ensure(offset, 1)) return null;
      marker = window[offset++ - start];
    } while (marker === 0xff); // marker fill bytes

    if (inScan) {
      if (marker === 0x00) { scanData = true; continue; } // stuffed 0xff
      if (marker >= 0xd0 && marker <= 0xd7) continue; // RST0..RST7
      if (!scanData) return null;
      inScan = false;
      scanned = true;
    }
    if (marker === 0xd9) {
      if (!frame || !scanned) return null;
      const { width, height, bitDepth, components } = frame;
      const count = components.length;
      const supportedJPEG = frame.marker <= 0xc2 && bitDepth === 8 &&
        (count === 1 || count === 3 || (count === 4 && adobe));
      return {
        format: "jpeg", ...MIME_BY_FORMAT.jpeg, width, height, bitDepth, exifOrientation: exifOrientation ?? 1,
        supportedJPEG, estimatedDecoderBytes: jpegDecoderBytes(frame, tableBytes),
      };
    }
    if (marker === 0x01) continue; // standalone TEM
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8) || !ensure(offset, 2)) return null;
    const length = window.readUInt16BE(offset - start);
    if (length < 2 || offset + length > fileBytes) return null;
    // APP/COM contents (including thumbnails and their own EOIs) are data,
    // never markers. Only request payloads we actually need to inspect.
    if (marker === 0xe1 || marker === 0xee || marker === 0xdb || marker === 0xc4 ||
        JPEG_SOF_MARKERS.has(marker) || marker === 0xda) {
      if (!ensure(offset, length)) return null;
      const data = window.subarray(offset + 2 - start, offset + length - start);
      if (marker === 0xe1) {
        exifOrientation ??= parseExifOrientation(data);
      } else if (marker === 0xee) {
        if (data.length >= 12 && data.toString("latin1", 0, 6) === "Adobe\0") adobe = true;
      } else if (marker === 0xdb || marker === 0xc4) {
        const bytes = jpegTableBytes(marker, data);
        if (!bytes) return null;
        tableBytes += bytes;
      } else if (marker === 0xda) {
        if (!validScan(frame, data)) return null;
        inScan = true;
        scanData = false;
      } else {
        if (frame) return null;
        frame = jpegFrame(marker, data);
        if (!frame) return null;
      }
    } else if ((marker === 0xdd || marker === 0xdc) && length !== 4) {
      return null;
    }
    offset += length;
  }
  return null; // no complete, outer EOI
}

/**
 * Parse format, pixel dimensions, bit depth, and EXIF orientation from a Buffer.
 * @param {Buffer} buf
 * @param {number} [fileBytes] Actual file length when buf contains only a header prefix.
 * @param {(offset: number, length: number) => Buffer} [readAt] Positional reads for later JPEG/RIFF segments.
 * @returns {{ format: string, mimeType: string, ext: string, width: number, height: number,
 *   bitDepth: number, exifOrientation: number, interlace?: number,
 *   supportedJPEG?: boolean, estimatedDecoderBytes?: number }}
 */
export function parseImageHeader(buf, fileBytes = buf?.length, readAt) {
  if (!Buffer.isBuffer(buf) || buf.length < 13 || !Number.isSafeInteger(fileBytes) || fileBytes < buf.length) {
    throw Object.assign(new Error("Input buffer is too small to be a valid image"), { code: "INVALID_IMAGE" });
  }
  const parsed =
    parsePng(buf) ||
    parseJpeg(buf, fileBytes, readAt) ||
    parseWebp(buf, fileBytes, readAt) ||
    parseGif(buf) ||
    parseBmp(buf, fileBytes);
  if (!parsed) {
    throw Object.assign(
      new Error("Unsupported, corrupt, or truncated image header (supported: PNG, JPEG, WebP, GIF, BMP)"),
      { code: "INVALID_IMAGE" },
    );
  }
  return parsed;
}

export function nativePreviewEligible({ bytes, width, height, format, interlace }) {
  return bytes > 0 && bytes <= 4 * 1024 * 1024 && width > 0 && height > 0 && width * height <= 8_000_000 &&
    (["webp", "bmp", "gif"].includes(format) || (format === "png" && interlace === 1));
}
