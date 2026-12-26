/**
 * Pure-JS image processing engine (pngjs + jpeg-js, zero native binaries).
 * - Decodes 8-bit PNG / JPEG into raw RGBA buffers with pre-decode pixel/size budgets
 * - Rejects 16-bit PNGs explicitly rather than silently downsampling bit depth
 * - Premultiplied integer BOX, small-denominator rational area and continuous area-fit
 * - Folded navigation in original coordinates and sequential pages on one global pixel grid
 * - Outer-margin crisp 5x7 bitmap pixel coordinate ruler (never covers original image pixels)
 * - 1:1 native pixel lossless PNG cropping with strict non-empty intersection & overlap tiling
 */

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import {
  PACK_HEADER_HEIGHT, PACK_VERSION, computeHeaderPlan, packRects2D, renderPackedCanvas,
} from "./canvas-pack.mjs";
import { readGenerations } from "./governance.mjs";
import {
  MAX_DECODE_FILE_BYTES, MAX_DECODE_PIXELS, parseImageHeader, pixelOpsReason, pixelOpsSupported,
  readDecodeBuffer, assertPngStructure,
} from "./headers.mjs";
import {
  ANTIGRAVITY_LOSSLESS_MAX_SIDE, InvalidParamsError, checkNode, retryTransient,
  sha256Buffer, sourceFileIdentity, writeTemp,
} from "./shared.mjs";

export { MAX_DECODE_FILE_BYTES, MAX_DECODE_PIXELS };
export const ALGO_VERSION = "v4";
export const FOLD_VERSION = "f1";
export const PAGES_VERSION = "pg1";
export const GUTTER = 4;
export const DEFAULT_STRIP_OVERLAP = 120;
export const DEFAULT_OVERVIEW_MAX_SIDE = 2000;
export const RULER_TOP = 28;
export const RULER_LEFT = 52;
export const DEFAULT_TILE_MAX_SIDE = 1800;
export const DEFAULT_TILE_OVERLAP = 60;
export const MAX_TILES_PER_CALL = 32;

const FONT_5X7 = {
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
  D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["11111", "00100", "00100", "00100", "00100", "00100", "11111"],
  J: ["00111", "00010", "00010", "00010", "00010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "11001", "10101", "10011", "10011", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "10101", "01010"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "#": ["01010", "01010", "11111", "01010", "11111", "01010", "01010"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  ",": ["00000", "00000", "00000", "00000", "00110", "00100", "01000"],
  x: ["00000", "00000", "10001", "01010", "00100", "01010", "10001"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};

function requirePixelOps(item) {
  if (!pixelOpsSupported(item)) {
    throw new Error(
      `${item.bitDepth}-bit ${item.format.toUpperCase()} is not supported for these pixel operations; ` +
      `requires supported 8-bit PNG/JPEG within the 64 MP / 100 MiB decode budget (${pixelOpsReason(item)}).`,
    );
  }
}

/** Check both the budget and the actual blob header before allocating RGBA pixels. */
export function decodeImageFile(filePath, format, expected = null) {
  checkNode(filePath);
  const buf = readDecodeBuffer(filePath);
  if (expected?.sha256 && sha256Buffer(buf) !== expected.sha256) {
    throw new Error("Immutable blob corruption: SHA-256 mismatch before decoding. Run verify.");
  }
  const hdr = parseImageHeader(buf);
  requirePixelOps({ ...hdr, bytes: buf.length });
  if (format !== hdr.format || (expected && (hdr.width !== expected.width || hdr.height !== expected.height))) {
    throw new Error("Image header does not match vault metadata. Run verify.");
  }
  if (format === "png") {
    assertPngStructure(buf);
    const png = PNG.sync.read(buf);
    return { width: png.width, height: png.height, data: png.data };
  }
  const decoded = jpeg.decode(buf, {
    useTArray: true,
    formatAsRGBA: true,
    maxMemoryUsageInMB: 1024,
    maxResolutionInMP: Math.ceil(MAX_DECODE_PIXELS / 1_000_000),
  });
  return { width: decoded.width, height: decoded.height, data: decoded.data };
}

/**
 * Encode { width, height, data (RGBA) } as a lossless 8-bit PNG Buffer.
 */
export function encodePng(rgba) {
  return PNG.sync.write({
    width: rgba.width,
    height: rgba.height,
    data: Buffer.from(rgba.data.buffer, rgba.data.byteOffset, rgba.data.byteLength),
  }, { colorType: 6, filterType: 4, deflateStrategy: 3 });
}

/**
 * Exact integer k×k BOX area averaging downscale:
 * - Output size uses Math.ceil so trailing rows/columns are NEVER dropped (handles 3312x2985 and 4000x1 cleanly)
 * - Premultiplied-alpha weighting prevents transparent pixels from bleeding color into opaque neighbors
 */
export function downscaleIntegerBox(src, k) {
  if (!Number.isInteger(k) || k < 1) throw new Error(`Invalid integer divisor k=${k}`);
  return renderAreaWindow(src, {
    p: 1, q: k, dstX: 0, dstY: 0, dstW: Math.ceil(src.width / k), dstH: Math.ceil(src.height / k),
  });
}

// A page is a window on a shared virtual output grid, never a locally fitted crop.
export function renderAreaWindow(src, { p, q, dstX = 0, dstY = 0, dstW, dstH }) {
  if (![p, q, dstX, dstY, dstW, dstH].every(Number.isSafeInteger) || p < 1 || q < p ||
      dstX < 0 || dstY < 0 || dstW < 1 || dstH < 1 ||
      dstX + dstW > Math.ceil(src.width * p / q) || dstY + dstH > Math.ceil(src.height * p / q)) {
    throw new InvalidParamsError("Invalid area window or scale");
  }
  if (p === q) {
    const { width, height, data } = cropRgba(src, dstX, dstY, dstW, dstH);
    return { width, height, data };
  }
  if (p === 1) return integerWindow(src, q, dstX, dstY, dstW, dstH);
  return areaWindow(src, { dstX, dstY, dstW, dstH, unitX: p, unitY: p, stepX: q, stepY: q });
}

function integerWindow(src, k, dstX, dstY, dstW, dstH) {
  const out = new Uint8Array(dstW * dstH * 4);
  const srcData = src.data;
  const srcW = src.width;
  const srcH = src.height;
  const stride = src.stride ?? srcW;

  for (let dy = 0; dy < dstH; dy++) {
    const sy0 = (dstY + dy) * k;
    const syEnd = Math.min(srcH, sy0 + k);
    for (let dx = 0; dx < dstW; dx++) {
      const sx0 = (dstX + dx) * k;
      const sxEnd = Math.min(srcW, sx0 + k);
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;
      let count = 0;

      for (let sy = sy0; sy < syEnd; sy++) {
        let rowOff = (sy * stride + sx0) * 4;
        for (let sx = sx0; sx < sxEnd; sx++) {
          const a = srcData[rowOff + 3];
          rSum += srcData[rowOff] * a;
          gSum += srcData[rowOff + 1] * a;
          bSum += srcData[rowOff + 2] * a;
          aSum += a;
          count += 1;
          rowOff += 4;
        }
      }

      const dstOff = (dy * dstW + dx) * 4;
      if (aSum > 0) {
        out[dstOff] = Math.round(rSum / aSum);
        out[dstOff + 1] = Math.round(gSum / aSum);
        out[dstOff + 2] = Math.round(bSum / aSum);
        out[dstOff + 3] = Math.round(aSum / count);
      }
    }
  }
  return { width: dstW, height: dstH, data: out };
}

/**
 * With a ratio, step by exactly q/p on both axes and clip only the last sample.
 * Without one, fit the full source extent to each destination dimension.
 */
export function downscaleArea(src, dstW, dstH, ratio = null) {
  // Area-fit uses independent exact fractions for the two fitted axes.
  return areaWindow(src, {
    dstW, dstH, stepX: ratio?.q ?? src.width, stepY: ratio?.q ?? src.height,
    unitX: ratio?.p ?? dstW, unitY: ratio?.p ?? dstH,
  });
}

// For global windows a source pixel spans p units and an output pixel spans q.
// All weights are integer numerators; the denominator cancels on normalization.
function areaWindow(src, {
  dstX = 0, dstY = 0, dstW, dstH, unitX, unitY, stepX, stepY,
}) {
  const out = new Uint8Array(dstW * dstH * 4);
  const srcData = src.data;
  const srcW = src.width;
  const srcH = src.height;
  const stride = src.stride ?? srcW;

  for (let dy = 0; dy < dstH; dy++) {
    const syStart = (dstY + dy) * stepY;
    const syEnd = Math.min(srcH * unitY, syStart + stepY);
    const iyStart = Math.floor(syStart / unitY);
    const iyEnd = Math.ceil(syEnd / unitY);

    for (let dx = 0; dx < dstW; dx++) {
      const sxStart = (dstX + dx) * stepX;
      const sxEnd = Math.min(srcW * unitX, sxStart + stepX);
      const ixStart = Math.floor(sxStart / unitX);
      const ixEnd = Math.ceil(sxEnd / unitX);

      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aWeightSum = 0;
      let wSum = 0;

      for (let iy = iyStart; iy < iyEnd; iy++) {
        const wy = Math.min(syEnd, (iy + 1) * unitY) - Math.max(syStart, iy * unitY);
        const rowBase = iy * stride;
        for (let ix = ixStart; ix < ixEnd; ix++) {
          const wx = Math.min(sxEnd, (ix + 1) * unitX) - Math.max(sxStart, ix * unitX);
          const w = wx * wy;
          const off = (rowBase + ix) * 4;
          const a = srcData[off + 3];
          const aw = a * w;
          rSum += srcData[off] * aw;
          gSum += srcData[off + 1] * aw;
          bSum += srcData[off + 2] * aw;
          aWeightSum += aw;
          wSum += w;
        }
      }

      const dstOff = (dy * dstW + dx) * 4;
      if (aWeightSum > 0 && wSum > 0) {
        out[dstOff] = Math.round(rSum / aWeightSum);
        out[dstOff + 1] = Math.round(gSum / aWeightSum);
        out[dstOff + 2] = Math.round(bSum / aWeightSum);
        out[dstOff + 3] = Math.round(aWeightSum / wSum);
      }
    }
  }
  return { width: dstW, height: dstH, data: out };
}

function setPixel(data, width, height, x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= width || y >= height) return;
  const off = (y * width + x) * 4;
  data[off] = r;
  data[off + 1] = g;
  data[off + 2] = b;
  data[off + 3] = a;
}

export function fillRect(data, width, height, rx, ry, rw, rh, r, g, b, a = 255, maxX = width, maxY = height) {
  const x0 = Math.max(0, rx);
  const y0 = Math.max(0, ry);
  const x1 = Math.min(width, maxX, rx + rw);
  const y1 = Math.min(height, maxY, ry + rh);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const off = (y * width + x) * 4;
      data[off] = r;
      data[off + 1] = g;
      data[off + 2] = b;
      data[off + 3] = a;
    }
  }
}

export function drawText5x7(data, width, height, x, y, text, r, g, b, maxX = width, maxY = height, scale = 1) {
  let cursor = x;
  for (const ch of String(text)) {
    if (cursor >= maxX) break;
    const glyph = FONT_5X7[ch];
    if (glyph) {
      for (let gy = 0; gy < 7 && y + gy * scale < maxY; gy++) {
        const row = glyph[gy];
        for (let gx = 0; gx < 5 && cursor + gx * scale < maxX; gx++) {
          if (row[gx] !== "1") continue;
          if (scale === 1) {
            setPixel(data, width, height, cursor + gx, y + gy, r, g, b, 255);
          } else {
            fillRect(data, width, height, cursor + gx * scale, y + gy * scale, scale, scale, r, g, b, 255, maxX, maxY);
          }
        }
      }
    }
    cursor += 6 * scale;
  }
}

/**
 * Wrap a rendered overview image with an outer-margin pixel coordinate ruler
 * labeled in ORIGINAL 0-based pixel coordinates (ticks strictly < origW / origH).
 */
export function addOuterPixelRuler(img, origW, origH, ratio = null, { x = 0, y = 0, label = "PX" } = {}) {
  const outW = img.width + RULER_LEFT;
  const outH = img.height + RULER_TOP;
  const out = new Uint8Array(outW * outH * 4);

  fillRect(out, outW, outH, 0, 0, outW, outH, 243, 244, 246, 255);
  fillRect(out, outW, outH, 0, 0, RULER_LEFT, RULER_TOP, 229, 231, 235, 255);
  drawText5x7(out, outW, outH, 16, 10, label, 55, 65, 81);

  const srcData = img.data;
  for (let y = 0; y < img.height; y++) {
    const srcOff = y * img.width * 4;
    const dstOff = ((y + RULER_TOP) * outW + RULER_LEFT) * 4;
    out.set(srcData.subarray(srcOff, srcOff + img.width * 4), dstOff);
  }

  fillRect(out, outW, outH, 0, RULER_TOP - 1, outW, 1, 156, 163, 175, 255);
  fillRect(out, outW, outH, RULER_LEFT - 1, 0, 1, outH, 156, 163, 175, 255);

  // Also accept the pre-v3 integer divisor for callers of this exported helper.
  if (typeof ratio === "number") ratio = Number.isInteger(ratio) && ratio > 0 ? { p: 1, q: ratio } : null;
  const mapTick = (pixel, original, rendered) => ratio
    ? Math.floor((pixel * ratio.p) / ratio.q)
    : Math.floor((pixel * rendered) / original);
  const tickStep = (start, span, rendered) => {
    // Reserve two label widths: the last tick's label may be shifted left at the edge.
    const spacing = Math.max(76, String(start + span - 1).length * 12 + 4);
    const minimum = ratio ? spacing * ratio.q / ratio.p : spacing * span / rendered;
    const decade = 10 ** Math.floor(Math.log10(minimum));
    return [1, 2, 2.5, 5, 10].map(n => n * decade).find(step => step >= minimum);
  };

  // Strictly < origW so endpoint pixel origW-1 is never mislabeled as origW
  const stepX = tickStep(x, origW, img.width);
  for (let ox = Math.ceil(x / stepX) * stepX; ox < x + origW; ox += stepX) {
    const rx = RULER_LEFT + mapTick(ox - x, origW, img.width);
    fillRect(out, outW, outH, rx, RULER_TOP - 7, 1, 7, 55, 65, 81, 255);
    const label = String(ox);
    const labelW = label.length * 6 - 1;
    const tx = Math.min(outW - labelW - 2, Math.max(RULER_LEFT + 1, rx + 2));
    drawText5x7(out, outW, outH, tx, 8, label, 17, 24, 39);
  }

  const stepY = tickStep(y, origH, img.height);
  for (let oy = Math.ceil(y / stepY) * stepY; oy < y + origH; oy += stepY) {
    const ry = RULER_TOP + mapTick(oy - y, origH, img.height);
    const label = String(oy);
    const labelW = label.length * 6 - 1;
    const tx = Math.max(2, RULER_LEFT - 10 - labelW);
    const ty = Math.min(outH - 8, Math.max(RULER_TOP + 2, ry - 3));
    const tickW = Math.max(1, Math.min(7, RULER_LEFT - tx - labelW - 1));
    fillRect(out, outW, outH, RULER_LEFT - tickW, ry, tickW, 1, 55, 65, 81, 255);
    drawText5x7(out, outW, outH, tx, ty, label, 17, 24, 39);
  }

  return { width: outW, height: outH, data: out };
}

/**
 * Clamp requested maxSide into [256, 2000] (Antigravity lossless read_file ceiling).
 */
export function clampMaxSide(maxSide = process.env.AGY_IRIS_OVERVIEW_MAX_SIDE) {
  const value = Math.floor(Number(maxSide));
  if (!Number.isFinite(value) || !String(maxSide ?? "").trim()) return DEFAULT_OVERVIEW_MAX_SIDE;
  return Math.min(Math.max(value, 256), ANTIGRAVITY_LOSSLESS_MAX_SIDE);
}

function gcd(a, b) {
  return b === 0 ? a : gcd(b, a % b);
}

function autoRatio(available, original) {
  let best = null;
  for (let q = 2; q <= 8; q++) {
    for (let p = 1; p < q; p++) {
      if (gcd(p, q) !== 1 || original * p > available * q) continue;
      if (!best || p * best.q > best.p * q) best = { p, q };
    }
  }
  // Compare p/q >= 0.95 * fit without rounding at an exact threshold.
  return best && 20 * best.p * original >= 19 * available * best.q ? best : null;
}

// The ruler and gutter have already been charged. Internal bounds may be much smaller than 256.
export function planScaleToBounds(w, h, availW, availH, mode = "auto") {
  if (![w, h, availW, availH].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new InvalidParamsError("Expected positive integer image dimensions and bounds");
  }
  if (w <= availW && h <= availH) {
    return { strategy: "native-1:1", divisor: 1, ratio: { p: 1, q: 1 }, renderedWidth: w, renderedHeight: h };
  }
  const [available, original] = availW * h <= availH * w ? [availW, w] : [availH, h];
  const ratio = mode === "integer"
    ? { p: 1, q: Math.ceil(original / available) }
    : autoRatio(available, original);
  const scaled = n => ratio
    ? Math.ceil(n * ratio.p / ratio.q)
    : Math.max(1, Math.floor(n * available / original));
  return {
    strategy: scaleStrategy(ratio),
    divisor: ratio ? ratio.q / ratio.p : Number((original / available).toFixed(4)),
    ...(ratio && { ratio }),
    renderedWidth: scaled(w),
    renderedHeight: scaled(h),
  };
}

function scaleStrategy(ratio) {
  if (!ratio) return "area-fit";
  const { p, q } = ratio;
  if (p === q) return "native-1:1";
  return p === 1 ? `integer-box-1/${q}` : `rational-area-${p}_${q}`;
}

function reduced(p, q) {
  const d = gcd(p, q);
  return { p: p / d, q: q / d };
}

// App previews have a single exact sampling grid, no ruler/fold/page margins.
// Clip the last sample on the short axis, rather than fitting the axes separately.
export function planAppScale({ width, height }, maxSide) {
  const longest = Math.max(width, height);
  const scale = reduced(Math.min(longest, maxSide), longest);
  const scaled = n => Math.ceil(n * scale.p / scale.q);
  return { scale, renderedSize: { width: scaled(width), height: scaled(height) } };
}

/** Keep the single planner independent of layout selection and cache limits. */
export function planOverviewScale(origW, origH, opts = {}) {
  const target = clampMaxSide(opts.maxSide);
  const ruler = opts.ruler !== false;
  const left = ruler ? RULER_LEFT : 0;
  const top = ruler ? RULER_TOP : 0;
  const plan = planScaleToBounds(origW, origH, target - left, target - top, opts.mode);
  if (plan.strategy === "native-1:1") delete plan.ratio; // v3 public shape
  return { ...plan, finalWidth: left + plan.renderedWidth, finalHeight: top + plan.renderedHeight, ruler };
}

export function planIntervals(total, count, overlap = 0) {
  if (![total, count, overlap].every(Number.isSafeInteger) || total < 1 || count < 1 || overlap < 0 ||
      (count > 1 && (overlap >= total || (!overlap && count > total)))) {
    throw new InvalidParamsError("Invalid interval length, count or overlap");
  }
  if (count === 1) return [[0, total]];
  const t = i => Math.floor(i * (total - overlap) / count);
  return Array.from({ length: count }, (_, i) => [t(i), t(i + 1) + overlap]);
}

export function layoutOptions(opts) {
  const { layout = "auto", mode = "auto", ruler = layout !== "pages", overlap = DEFAULT_STRIP_OVERLAP } = opts;
  if (!["auto", "single", "fold", "pages"].includes(layout)) throw new InvalidParamsError("Invalid overview layout");
  if (!["auto", "integer"].includes(mode)) throw new InvalidParamsError("Invalid overview mode");
  if (typeof ruler !== "boolean") throw new InvalidParamsError("ruler must be boolean");
  if (layout === "fold" && !ruler) throw new InvalidParamsError("fold requires ruler:true");
  if (layout === "pages" && ruler) throw new InvalidParamsError("pages requires ruler:false");
  if ((layout === "auto" || layout === "single") && opts.overlap !== undefined) {
    throw new InvalidParamsError("overlap is only valid for fold or pages");
  }
  if (opts.maxSide !== undefined && !Number.isSafeInteger(opts.maxSide)) {
    throw new InvalidParamsError("maxSide must be an integer");
  }
  const maxSide = clampMaxSide(opts.maxSide);
  if (!Number.isSafeInteger(overlap) || overlap < 0 || overlap > Math.floor(maxSide / 2)) {
    throw new InvalidParamsError(`overlap must be an integer in 0..${Math.floor(maxSide / 2)}`);
  }
  return { layout, mode, ruler, maxSide, overlap };
}

function evidence(pixelExact) {
  return { pixelExact, maxNoteLevel: pixelExact ? "verified-1:1" : "overview" };
}

// Passing through the original is a transport choice, not a precision claim.
export function fitsDirect({ width, height, format }) {
  return Math.max(width, height) <= ANTIGRAVITY_LOSSLESS_MAX_SIDE && ["png", "jpeg", "webp"].includes(format);
}

// First calculate the virtual extent and page count only. Fold navigation
// remains available even when allocating the corresponding page list is forbidden.
function pageGrid({ short, long, axis, mode, maxSide, overlap }) {
  const ratio = short <= maxSide ? { p: 1, q: 1 }
    : mode === "integer" ? { p: 1, q: Math.ceil(short / maxSide) }
    : autoRatio(maxSide, short);
  const scale = ratio ?? reduced(maxSide, short);
  const { p, q } = scale;
  const u = Math.ceil(short * p / q);
  const v = Math.ceil(long * p / q);
  return {
    layout: "pages", axis, strategy: scaleStrategy(ratio), scale, ...evidence(p === q),
    overlap, count: v <= maxSide ? 1 : Math.ceil((v - overlap) / (maxSide - overlap)),
    virtualSize: axis === "y" ? [u, v] : [v, u],
  };
}

function pageRegions(grid, short, long) {
  const { axis, count, overlap, virtualSize, scale: { p, q } } = grid;
  const vertical = axis === "y";
  const [u, v] = vertical ? virtualSize : [virtualSize[1], virtualSize[0]];
  const intervals = planIntervals(v, count, overlap);
  const reads = intervals.map(([a, b]) => [Math.floor(a * q / p), Math.min(long, Math.ceil(b * q / p))]);
  const boundary = i => i === 0 ? 0 : i === count ? long : Math.floor((reads[i - 1][1] + reads[i][0]) / 2);
  const region = (a, b) => vertical
    ? { x: 0, y: a, w: short, h: b - a }
    : { x: a, y: 0, w: b - a, h: short };
  return intervals.map(([a, b], i) => ({
    page: i + 1, suffix: String(i + 1).padStart(2, "0") + ".png",
    size: vertical ? [u, b - a] : [b - a, u], u: a,
    readRegion: region(...reads[i]),
    coreRegion: region(boundary(i), boundary(i + 1)),
  }));
}

function bestFold({ short, long, axis, mode, maxSide, overlap }) {
  if (overlap >= long) return null;
  const vertical = axis === "y";
  const availLong = maxSide - (vertical ? RULER_TOP : RULER_LEFT);
  let best = null;
  for (let k = 2; k <= 4; k++) {
    const slot = Math.floor((maxSide - (k - 1) * GUTTER) / k);
    const availShort = slot - (vertical ? RULER_LEFT : RULER_TOP);
    if (availShort < 1 || availLong < 1 || (!overlap && k > long)) continue;
    const longest = Math.ceil((long - overlap) / k) + overlap;
    const plan = planScaleToBounds(short, longest, availShort, availLong, mode);
    const scale = plan.ratio ?? reduced(plan.renderedHeight, longest);
    if (!best || scale.p * best.scale.q > best.scale.p * scale.q) {
      best = { foldCount: k, strategy: plan.strategy, scale };
    }
  }
  return best;
}

function foldLayout(options, best, limit) {
  const { short, long, axis, overlap } = options;
  const { foldCount, scale: { p, q } } = best;
  const vertical = axis === "y";
  const scaled = n => Math.ceil(n * p / q);
  const pitch = scaled(short) + (vertical ? RULER_LEFT : RULER_TOP) + GUTTER;
  const strips = planIntervals(long, foldCount, overlap).map(([a, b], i) => {
    const src = vertical ? [0, a, short, b - a] : [a, 0, b - a, short];
    const x = RULER_LEFT + (vertical ? i * pitch : 0);
    const y = RULER_TOP + (vertical ? 0 : i * pitch);
    return { id: i + 1, src, dst: [x, y, scaled(src[2]), scaled(src[3])] };
  });
  const grid = pageGrid({ ...options, overlap: DEFAULT_STRIP_OVERLAP });
  const plan = {
    layout: "fold", axis, ...best, ...evidence(false), overlap, strips, ruler: true,
    finalWidth: Math.max(...strips.map(({ dst }) => dst[0] + dst[2])),
    finalHeight: Math.max(...strips.map(({ dst }) => dst[1] + dst[3])),
    pageCount: grid.count, pagesPixelExact: grid.pixelExact,
  };
  if (grid.count > limit) {
    return { ...plan, bandsOmitted: true, bandsOmittedReason: "PAGE_LIMIT_EXCEEDED" };
  }
  plan.readingBands = pageRegions(grid, short, long).map(({ page, readRegion }) => ({
    id: page, region: readRegion,
    fitsSingleCrop: Math.max(readRegion.w, readRegion.h) <= ANTIGRAVITY_LOSSLESS_MAX_SIDE,
  }));
  return plan;
}

function selectLayout(item, options, maxCrops) {
  const { layout, maxSide, ruler } = options;
  const { width, height } = item;
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new InvalidParamsError("Expected positive integer image dimensions");
  }
  const axis = height >= width ? "y" : "x";
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  const bounds = { ...options, axis, short, long };
  const limit = Math.min(maxCrops, MAX_TILES_PER_CALL);
  const directBlob = layout !== "pages" && !ruler && long <= maxSide;
  if (!directBlob) {
    if (item.format !== undefined) requirePixelOps(item);
    else if (width * height > MAX_DECODE_PIXELS || item.bytes > MAX_DECODE_FILE_BYTES) {
      // Even size-only planning must not suggest an impossible crop or fold.
      throw new Error("Image exceeds the 64 MP / 100 MiB decode budget");
    }
  }
  if (layout === "pages") {
    const grid = pageGrid(bounds);
    if (grid.count > limit) {
      const error = new InvalidParamsError(`PAGE_LIMIT_EXCEEDED: required ${grid.count} pages; limit ${limit}`);
      error.details = {
        error: "PAGE_LIMIT_EXCEEDED", requiredPages: grid.count, limit,
        recommendation: "Use fold for navigation and crop selected original regions.",
      };
      throw error;
    }
    return { ...grid, originalSize: [width, height], pages: pageRegions(grid, short, long) };
  }
  const single = planOverviewScale(width, height, options);
  if (layout === "fold" || (layout === "auto" && ruler && long > maxSide && long >= 2 * short)) {
    const fold = bestFold(bounds);
    if (!fold && layout === "fold") throw new InvalidParamsError("No feasible fold for this size and overlap");
    const one = single.ratio ?? reduced(axis === "y" ? single.renderedHeight : single.renderedWidth, long);
    if (fold && (layout === "fold" || 4 * fold.scale.p * one.q >= 5 * one.p * fold.scale.q)) {
      return foldLayout(bounds, fold, limit);
    }
  }
  // Size-only planning describes geometry. Real images must pass the format gate too.
  const pixelExact = directBlob && (item.format === undefined || fitsDirect(item));
  return { ...single, layout: "single", directBlob, ...evidence(pixelExact) };
}

export function planOverviewLayout(itemOrSize, opts = {}, maxCrops = MAX_TILES_PER_CALL) {
  const item = Array.isArray(itemOrSize) ? { width: itemOrSize[0], height: itemOrSize[1] } : itemOrSize;
  return selectLayout(item, layoutOptions(opts), maxCrops);
}

function cacheHash(file) {
  return createHash("sha256").update(path.basename(file)).update("\0");
}

// Validate the exact cache identity and bytes, without inflating the PNG.
// Chunked hashing also bounds the scratch space for large autoTile:false crops.
export function validCache(vault, file, width, height, destination = null) {
  const absFile = vault.absPath(file);
  const sidecar = vault.absPath(file + ".sha256");
  const png = fs.lstatSync(absFile, { bigint: true, throwIfNoEntry: false });
  if (!png?.isFile() || png.nlink !== 1n || png.size < 33n) return false;
  const size = Number(png.size);
  if (!Number.isSafeInteger(size) || (destination && destination.length !== size)) return false;
  const sha = fs.lstatSync(sidecar, { bigint: true, throwIfNoEntry: false });
  if (!sha?.isFile() || sha.nlink !== 1n || sha.size !== 64n) return false;
  const digest = fs.readFileSync(sidecar, "utf8");
  const fd = fs.openSync(absFile, "r");
  try {
    const buf = Buffer.allocUnsafe(Math.min(size, 256 * 1024));
    const hash = cacheHash(absFile);
    for (let pos = 0; pos < size;) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      if (!n) return false;
      if (!pos) {
        if (n < 33) return false;
        let header;
        try { header = parseImageHeader(buf.subarray(0, 33)); } catch { return false; }
        if (header.format !== "png" || header.bitDepth !== 8 || header.interlace !== 0 ||
            (width && (header.width !== width || header.height !== height))) return false;
      }
      hash.update(buf.subarray(0, n));
      // A small thumbnail may be returned inline. Use the verified bytes
      // rather than reopening the path after validation.
      if (destination) buf.copy(destination, pos, 0, n);
      pos += n;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    return after.size === png.size && after.nlink === 1n && hash.digest("hex") === digest;
  } finally {
    fs.closeSync(fd);
  }
}

function cacheGenerationChanged() {
  return Object.assign(new Error("Cache generation changed"), { details: { code: "CACHE_BUSY" } });
}

export function cacheDigest(name, png) {
  return cacheHash(name).update(png).digest("hex");
}

export function saveCacheBytes(vault, file, png, { mtime, digest = cacheDigest(file, png), cropGen, thumbGen, deleteGen } = {}) {
  // The caller holds the appropriate writer lock through both renames.
  // Never recapture a worker's generation from inside its completion hook.
  if (cropGen !== undefined || thumbGen !== undefined || deleteGen !== undefined) {
    const current = readGenerations(vault.root);
    if ((cropGen !== undefined && current.cropGen !== cropGen) ||
        (thumbGen !== undefined && current.thumbGen !== thumbGen) ||
        (deleteGen !== undefined && current.deleteGen !== deleteGen)) return false;
  }
  const target = vault.absPath(file);
  const sidecar = vault.absPath(file + ".sha256");
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const token = `${process.pid}.${randomBytes(6).toString("hex")}`;
  const pngTmp = path.join(dir, `.${path.basename(target)}.${token}.tmp`);
  const shaTmp = path.join(dir, `.${path.basename(sidecar)}.${token}.tmp`);
  const rename = (from, to) => mtime !== undefined ? fs.renameSync(from, to) : retryTransient(() => fs.renameSync(from, to));
  const hadTarget = Boolean(checkNode(target));
  let shaKey = null, sidecarPublished = false;
  try {
    writeTemp(pngTmp, png, false);
    writeTemp(shaTmp, digest, false);
    if (mtime !== undefined) {
      fs.utimesSync(pngTmp, mtime, mtime);
      fs.utimesSync(shaTmp, mtime, mtime);
    }
    // Capture stable pre-rename identity from shaTmp (immune to post-rename
    // replacement races and ctime updates) before publishing the sidecar.
    if (!hadTarget) {
      try {
        const st = fs.lstatSync(shaTmp, { bigint: true });
        if (!st.isSymbolicLink() && st.isFile()) shaKey = `${st.dev}:${st.ino}:${st.size}`;
      } catch { /* ignore */ }
    }
    // Publish the sidecar before the slot-counting PNG so a sidecar rename
    // failure never leaves an orphan PNG occupying cache capacity.
    rename(shaTmp, sidecar);
    sidecarPublished = true;
    rename(pngTmp, target);
    sidecarPublished = false;
    return true;
  } catch (err) {
    if (sidecarPublished && shaKey) {
      try {
        const cur = fs.lstatSync(sidecar, { bigint: true });
        if (!cur.isSymbolicLink() && cur.isFile() && `${cur.dev}:${cur.ino}:${cur.size}` === shaKey &&
            fs.readFileSync(sidecar, "utf8") === digest) {
          fs.unlinkSync(sidecar);
        }
      } catch { /* best-effort rollback */ }
    }
    throw err;
  } finally {
    for (const tmp of [pngTmp, shaTmp]) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    }
  }
}

// Bind before a possible async worker join. A cache hit is not proof that
// the original is still the same record after deletion and re-import.
function pinRender(vault, item) {
  const { deleteGen } = readGenerations(vault.root);
  const file = vault.absPath(item.blobRelPath);
  return { deleteGen, file, source: sourceFileIdentity(file, item.bytes) };
}

function checkRender(vault, pin) {
  vault.assertNoDeletePending();
  const { cropGen, deleteGen } = readGenerations(vault.root);
  try {
    if (deleteGen === pin.deleteGen && sourceFileIdentity(vault.absPath(pin.file)) === pin.source) {
      return { cropGen, deleteGen };
    }
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  throw Object.assign(new Error("Image changed before rendering"), { details: { code: "IMAGE_NOT_FOUND" } });
}

function renderPngEntry(entry, src) {
  const png = encodePng(entry.render(src));
  return { png, digest: cacheDigest(entry.path, png) };
}

function renderCacheBatch(vault, item, pin, entries, protectedPaths, renderEntry = renderPngEntry) {
  const paths = entries.map(entry => entry.path);
  const reserved = new Set([...(protectedPaths ?? []), ...paths]);
  const isHit = entry => validCache(vault, entry.path, entry.width, entry.height);

  // 1. Bind the generation and check capacity. A fully warm batch needs only this lock.
  const { generation, ...initial } = vault.withLock(() => {
    const generation = checkRender(vault, pin);
    vault.directory(vault.cropsDir, true);
    vault.pruneCrops(reserved, { touch: false });
    const missing = entries.filter(entry => !isHit(entry));
    if (missing.length) return { generation, retryMissing: missing };
    vault.pruneCrops(reserved, { touch: true });
    return { flags: entries.map(() => ({ cached: true })) };
  });

  const rendered = new Map();
  let result = initial;
  for (let attempt = 0; result.retryMissing; attempt++) {
    const { retryMissing, ...status } = result;
    // withLock attaches release diagnostics to its return value. Do not start
    // unlocked work (or try to reacquire) if the previous release failed.
    if (status.lockReleased === false) {
      throw Object.assign(new Error("Vault lock release failed"), {
        details: { code: "LOCK_RECOVERY_REQUIRED", ...status },
      });
    }

    // 2. No vault lock during source verification, decoding, rendering, encoding or hashing.
    let src;
    try {
      src = decodeImageFile(vault.absPath(item.blobRelPath), item.format, item);
    } catch (err) {
      checkRender(vault, pin);
      throw err;
    }
    for (const entry of retryMissing) {
      if (!rendered.has(entry.path)) rendered.set(entry.path, renderEntry(entry, src));
    }
    src = null;

    // 3. A peer may have filled a miss or evicted a hit while we rendered.
    result = vault.withLock(() => {
      const current = checkRender(vault, pin);
      if (current.cropGen !== generation.cropGen) throw cacheGenerationChanged();
      const evictedHits = [];
      const toWrite = new Map();
      const flags = entries.map(entry => {
        // Preserve sequential semantics: later occurrences reuse the first write.
        if (isHit(entry) || toWrite.has(entry.path)) return { cached: true };
        const bytes = rendered.get(entry.path);
        if (bytes) toWrite.set(entry.path, bytes);
        else evictedHits.push(entry);
        return { cached: false };
      });
      if (evictedHits.length) {
        if (attempt < 1) return { retryMissing: evictedHits };
        throw Object.assign(new Error("Cache entries evicted during rendering"), {
          details: { code: "CACHE_BUSY", retryable: true },
        });
      }

      // Reserve all unique PNGs and their 64-byte sidecars before the first rename.
      let pendingBytes = 0;
      for (const { png } of toWrite.values()) pendingBytes += png.length + 64;
      vault.pruneCrops(reserved, { touch: false, pendingBytes, replacingPaths: [...toWrite.keys()] });
      for (const [file, { png, digest }] of toWrite) {
        if (!saveCacheBytes(vault, file, png, { ...generation, digest })) throw cacheGenerationChanged();
      }
      vault.pruneCrops(reserved, { touch: true });
      return { flags };
    });
  }
  // Only successful reservations become promises to later requests in a batch.
  for (const file of paths) protectedPaths?.add(file);
  return result;
}

// Planning is side-effect free. A late cache failure, unlike a planning
// failure, can follow a completed archive write and must not invite replay.
function prepareRef(vault, item, prepare, render) {
  const status = {};
  for (const key of ["archiveCommitted", "deduplicated", "noteCommitted", "indexUpdated", "pendingRecovery",
    "pendingError", "indexError", "recovery", "lockReleased", "lockRecovery", "lockError", "retryable"]) {
    if (item[key] !== undefined) status[key] = item[key];
  }
  // SHA planning follows resolution (and possibly recovery). Keep the
  // original parameter error and its details, not a render/retry error.
  let artifacts;
  try {
    artifacts = prepare();
  } catch (err) {
    if (item.lockReleased === false) err.details = { ...err.details, ...status };
    throw err;
  }
  // Return a synchronous continuation, not a promise under the vault lock.
  // Only healthy, cache-backed outputs can join an existing computation.
  const healthy = item.indexUpdated !== false && item.lockReleased !== false;
  const pin = healthy && withRenderStatus(item, status, () => pinRender(vault, item));
  return {
    item, artifacts: healthy ? artifacts.filter(a => a.name) : [],
    render: () => withRenderStatus(item, status, () => ({ ...status, ...render(artifacts, pin) })),
  };
}

function withRenderStatus(item, status, render) {
  try {
    if (item.indexUpdated === false || item.lockReleased === false) {
      const code = item.indexUpdated === false ? "INDEX_RECOVERY_REQUIRED" : "LOCK_RECOVERY_REQUIRED";
      throw Object.assign(new Error(code), { details: { code } });
    }
    return render();
  } catch (err) {
    err.details = {
      code: err.code === "VAULT_BUSY" ? err.code : "RENDER_FAILED",
      sha256: item.sha256, archiveCommitted: false, renderCompleted: false,
      ...(item.indexUpdated !== false && item.lockReleased !== false && { retryBy: "sha256" }),
      ...status, ...err.details,
    };
    // The render may be retried by SHA, never by repeating a committed ingest.
    if (err.details.code === "VAULT_BUSY" && err.details.archiveCommitted) err.details.retryable = false;
    throw err;
  }
}

// Use a strided view of the original matrix. Only the rendered strip and its
// ruler need scratch space; copying rows (not alpha compositing) preserves RGBA.
function renderFold(src, plan) {
  const { finalWidth: width, finalHeight: height, axis, scale } = plan;
  const data = new Uint8Array(width * height * 4);
  fillRect(data, width, height, 0, 0, width, height, 209, 213, 219);
  for (const strip of plan.strips) {
    const [x, y, w, h] = strip.src;
    const [dx, dy, dstW, dstH] = strip.dst;
    const view = { width: w, height: h, stride: src.width, data: src.data.subarray((y * src.width + x) * 4) };
    const content = renderAreaWindow(view, { ...scale, dstW, dstH });
    const label = (axis === "y" ? "C" : "R") + strip.id;
    const framed = addOuterPixelRuler(content, w, h, scale, { x, y, label });
    const rowBytes = framed.width * 4;
    for (let row = 0; row < framed.height; row++) {
      const offset = ((dy - RULER_TOP + row) * width + dx - RULER_LEFT) * 4;
      data.set(framed.data.subarray(row * rowBytes, (row + 1) * rowBytes), offset);
    }
  }
  return { width, height, data };
}

function renderSingle(src, plan) {
  let rendered = src;
  if (plan.ratio?.p === 1) {
    rendered = downscaleIntegerBox(src, plan.ratio.q);
  } else if (plan.strategy !== "native-1:1") {
    rendered = downscaleArea(src, plan.renderedWidth, plan.renderedHeight, plan.ratio);
  }
  return plan.ruler ? addOuterPixelRuler(rendered, src.width, src.height, plan.ratio) : rendered;
}

function renderPages(vault, item, plan, filePrefix, protectedPaths, pin) {
  const entries = plan.pages.map(page => ({
    path: path.join(vault.cropsDir, filePrefix + page.suffix),
    width: page.size[0], height: page.size[1],
    render: src => renderAreaWindow(src, {
      ...plan.scale,
      dstX: plan.axis === "x" ? page.u : 0,
      dstY: plan.axis === "y" ? page.u : 0,
      dstW: page.size[0], dstH: page.size[1],
    }),
  }));
  const { flags, ...status } = renderCacheBatch(vault, item, pin, entries, protectedPaths);
  const pages = plan.pages.map((page, i) => ({ ...page, ...flags[i] }));
  return { ...plan, pages, cropsDir: vault.cropsDir, filePrefix, ...status };
}

// Transferable plans contain only source geometry and canonical basenames.
// Direct reads and pages have no single PNG to share with pre-warm.
function overviewArtifact(item, options, maxCrops) {
  const plan = selectLayout(item, options, maxCrops);
  const { maxSide, overlap, mode } = options;
  const tag = `m${maxSide}_o${overlap}_${mode === "integer" ? "i" : "a"}`;
  const prefix = `${item.sha256}_ov_${ALGO_VERSION}_`;
  if (plan.layout === "pages") {
    return { kind: "overview", plan, name: null, filePrefix: `${prefix}${PAGES_VERSION}_${tag}_` };
  }
  const key = plan.layout === "fold" ? `${FOLD_VERSION}_${tag}_k${plan.foldCount}`
    : `${plan.strategy.replace(/[^a-z0-9]/gi, "_")}_m${maxSide}_r${plan.ruler ? 1 : 0}`;
  return {
    kind: "overview", plan, name: plan.directBlob ? null : prefix + key + ".png",
    width: plan.finalWidth, height: plan.finalHeight,
  };
}

export function planOverviewArtifact(item, opts = {}, maxCrops = MAX_TILES_PER_CALL) {
  return overviewArtifact(item, layoutOptions(opts), maxCrops);
}

export function renderOverviewPixels(src, { plan }) {
  if (plan.directBlob || plan.layout === "pages") throw new InvalidParamsError("Expected a single or folded PNG");
  return plan.layout === "fold" ? renderFold(src, plan) : renderSingle(src, plan);
}

function renderOverview(vault, item, artifact, protectedPaths, pin) {
  const { plan } = artifact;
  const { sha256, width, height, exifOrientation = 1 } = item;
  const identity = { sha256, shortId: sha256.slice(0, 12), exifOrientation };
  if (exifOrientation !== 1) {
    identity.orientationNote = `JPEG has EXIF Orientation=${exifOrientation}; coordinates refer to raw decoded pixel matrix.`;
  }

  if (plan.layout === "pages") {
    return { ...identity, ...renderPages(vault, item, plan, artifact.filePrefix, protectedPaths, pin) };
  }

  const originalSize = `${width}x${height}`;
  if (plan.directBlob) {
    const blobPath = vault.absPath(item.blobRelPath);
    return vault.withLock(() => {
      checkRender(vault, pin);
      const actual = vault.verifyBlob(item);
      return {
        ...identity, layout: "single", originalSize, outputSize: originalSize, strategy: "direct-blob",
        divisor: 1, ruler: false, cached: true, outputPath: blobPath,
        ...evidence(fitsDirect(actual)),
      };
    }, { createRoot: false });
  }

  const outputPath = path.join(vault.cropsDir, artifact.name);
  const { flags, ...status } = renderCacheBatch(vault, item, pin, [{
    path: outputPath, width: artifact.width, height: artifact.height,
    render: src => renderOverviewPixels(src, artifact),
  }], protectedPaths);
  const result = {
    ...identity, originalSize, outputSize: `${plan.finalWidth}x${plan.finalHeight}`,
    outputPath, ...flags[0], ...status, layout: plan.layout, strategy: plan.strategy, ruler: plan.ruler, ...evidence(false),
  };
  if (plan.layout === "fold") {
    return {
      ...result, ...plan,
      rulerNote: "Ticks are absolute original 0-based pixels. Crop strips.src or readingBands, never mosaic coordinates. For one crop of a reading band with fitsSingleCrop:true and long edge 1801–2000 px, set autoTile: false.",
    };
  }
  return {
    ...result, renderedImageSize: `${plan.renderedWidth}x${plan.renderedHeight}`,
    divisor: plan.divisor, ...(plan.ratio && { ratio: plan.ratio }),
    rulerNote: plan.ruler ? "Ticks are original 0-based pixels. Crop only for illegible text or details." : null,
  };
}

export function prepareOverview(vault, item, opts = {}) {
  const artifact = planOverviewArtifact(item, opts, vault.maxCrops);
  const pin = pinRender(vault, item);
  return { artifacts: [artifact], render: () => renderOverview(vault, item, artifact, opts.protectedPaths, pin) };
}

export function generateOverview(vault, item, opts = {}) {
  return prepareOverview(vault, item, opts).render();
}

/** Preflight the same snapshot that resolveRef will archive, including the page quota. */
export function prepareOverviewRef(vault, ref, opts = {}, meta = {}) {
  const options = layoutOptions(opts);
  let artifact;
  const item = vault.resolveRef(ref, {
    ...meta, autoIngest: true,
    decode: options.ruler || options.layout === "pages" ||
      (header => Math.max(header.width, header.height) > options.maxSide),
    beforeIngest(snapshot) {
      artifact = overviewArtifact(snapshot, options, vault.maxCrops);
    },
  });
  return prepareRef(vault, item, () => [artifact ?? overviewArtifact(item, options, vault.maxCrops)],
    ([selected], pin) => renderOverview(vault, item, selected, opts.protectedPaths, pin));
}

export function overviewRef(vault, ref, opts = {}, meta = {}) {
  return prepareOverviewRef(vault, ref, opts, meta).render();
}

/**
 * Compute strict half-open intersection of a requested box with [0, imgW) x [0, imgH).
 * Throws if intersection is empty (never fabricates a 1x1 edge pixel).
 */
export function intersectBox(box, imgW, imgH) {
  if (
    !box || ![box.x, box.y, box.w, box.h].every(Number.isFinite) ||
    box.w <= 0 || box.h <= 0 || (box.label != null && typeof box.label !== "string")
  ) {
    throw new InvalidParamsError("Invalid crop box; expected finite x,y,w,h with positive w,h and optional string label");
  }
  const x0 = Math.max(0, Math.floor(box.x));
  const y0 = Math.max(0, Math.floor(box.y));
  const x1 = Math.min(imgW, Math.ceil(box.x + box.w));
  const y1 = Math.min(imgH, Math.ceil(box.y + box.h));
  if (x0 >= x1 || y0 >= y1) {
    throw new InvalidParamsError(
      `Crop box {x:${box.x}, y:${box.y}, w:${box.w}, h:${box.h}} has empty intersection with ${imgW}x${imgH} image`,
    );
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, label: box.label || null };
}

/**
 * Extract a 1:1 native pixel RGBA crop from src using strict half-open intersection.
 */
export function cropRgba(src, x, y, w, h) {
  const rect = intersectBox({ x, y, w, h }, src.width, src.height);
  const out = new Uint8Array(rect.w * rect.h * 4);
  copyRgbaRows(src, rect, out, rect.w, 0, 0);
  return { x: rect.x, y: rect.y, width: rect.w, height: rect.h, data: out };
}

// Both single and packed crops copy the validated source rectangle verbatim,
// including the RGB channels of fully transparent pixels.
export function copyRgbaRows(src, { x, y, w, h }, dst, dstWidth, dstX, dstY) {
  const stride = src.stride ?? src.width;
  for (let row = 0; row < h; row++) {
    const srcOff = ((y + row) * stride + x) * 4;
    const dstOff = ((dstY + row) * dstWidth + dstX) * 4;
    dst.set(src.data.subarray(srcOff, srcOff + w * 4), dstOff);
  }
}

/**
 * Subdivide a box into overlapping 1:1 tiles each <= maxTileSide.
 */
export function subdivideBox(
  box, imgW, imgH,
  maxTileSide = DEFAULT_TILE_MAX_SIDE,
  overlap = DEFAULT_TILE_OVERLAP,
  remaining = MAX_TILES_PER_CALL,
) {
  if (!Number.isSafeInteger(overlap) || overlap < 0 || !Number.isSafeInteger(maxTileSide) || maxTileSide < 1) {
    throw new InvalidParamsError("Expected non-negative integer overlap and positive integer maxTileSide");
  }
  const rect = intersectBox(box, imgW, imgH);
  const { x: x0, y: y0, w: bw, h: bh } = rect;
  const x1 = x0 + bw;
  const y1 = y0 + bh;

  const ov = Math.min(overlap, Math.floor(maxTileSide / 4));
  const cols = bw <= maxTileSide ? 1 : Math.ceil((bw - ov) / (maxTileSide - ov));
  const rows = bh <= maxTileSide ? 1 : Math.ceil((bh - ov) / (maxTileSide - ov));
  if (cols * rows > MAX_TILES_PER_CALL || cols * rows > remaining) {
    throw new InvalidParamsError(`Crop exceeds the limit of ${MAX_TILES_PER_CALL} tiles per call`);
  }
  if (cols * rows === 1) return [rect];
  const stepX = cols === 1 ? bw : Math.ceil((bw + ov * (cols - 1)) / cols);
  const stepY = rows === 1 ? bh : Math.ceil((bh + ov * (rows - 1)) / rows);

  const tiles = [];
  for (let r = 0; r < rows; r++) {
    const ty0 = r === 0 ? y0 : Math.max(y0, y0 + r * (stepY - ov));
    const ty1 = r === rows - 1 ? y1 : Math.min(y1, ty0 + stepY);
    for (let c = 0; c < cols; c++) {
      const tx0 = c === 0 ? x0 : Math.max(x0, x0 + c * (stepX - ov));
      const tx1 = c === cols - 1 ? x1 : Math.min(x1, tx0 + stepX);
      const base = box.label ? `${box.label}_` : "";
      tiles.push({
        x: tx0,
        y: ty0,
        w: tx1 - tx0,
        h: ty1 - ty0,
        label: `${base}r${r + 1}c${c + 1}`,
      });
    }
  }
  return tiles;
}

function planCrops(item, opts) {
  const { overlap = DEFAULT_TILE_OVERLAP, autoTile = true } = opts;
  if (opts.pack !== undefined && typeof opts.pack !== "boolean") {
    throw new InvalidParamsError("pack must be a boolean");
  }
  if (!Number.isSafeInteger(overlap) || overlap < 0) {
    throw new InvalidParamsError("overlap must be a non-negative integer");
  }
  if (typeof autoTile !== "boolean" || (opts.boxes !== undefined && opts.grid !== undefined)) {
    throw new InvalidParamsError("Expected boolean autoTile and exactly one of boxes or grid");
  }
  const maxTileSide = Math.min(
    Math.max(Math.floor(Number(opts.maxTileSide) || DEFAULT_TILE_MAX_SIDE), 256),
    ANTIGRAVITY_LOSSLESS_MAX_SIDE,
  );

  const ovInt = opts.grid?.overlap ?? overlap;
  let requestedBoxes = [];
  if (opts.grid && typeof opts.grid === "object") {
    const { cols, rows } = opts.grid;
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols > 8 || rows > 8) {
      throw new InvalidParamsError("grid.cols and grid.rows must be integers in 1..8");
    }
    if (cols > item.width || rows > item.height) {
      throw new InvalidParamsError(`Grid ${cols}x${rows} exceeds image pixel dimensions ${item.width}x${item.height}`);
    }
    if (cols * rows > MAX_TILES_PER_CALL) {
      throw new InvalidParamsError(`Grid exceeds the limit of ${MAX_TILES_PER_CALL} tiles per call`);
    }
    if (!Number.isSafeInteger(ovInt) || ovInt < 0) {
      throw new InvalidParamsError("grid.overlap must be a non-negative integer");
    }
    for (let r = 0; r < rows; r++) {
      const baseY0 = Math.floor((r * item.height) / rows);
      const baseY1 = Math.floor(((r + 1) * item.height) / rows);
      const y0 = Math.max(0, baseY0 - (r > 0 ? ovInt : 0));
      const y1 = Math.min(item.height, baseY1 + (r < rows - 1 ? ovInt : 0));
      for (let c = 0; c < cols; c++) {
        const baseX0 = Math.floor((c * item.width) / cols);
        const baseX1 = Math.floor(((c + 1) * item.width) / cols);
        const x0 = Math.max(0, baseX0 - (c > 0 ? ovInt : 0));
        const x1 = Math.min(item.width, baseX1 + (c < cols - 1 ? ovInt : 0));
        requestedBoxes.push({
          x: x0,
          y: y0,
          w: x1 - x0,
          h: y1 - y0,
          label: `grid_r${r + 1}c${c + 1}`,
        });
      }
    }
  } else if (Array.isArray(opts.boxes) && opts.boxes.length > 0 && opts.boxes.length <= MAX_TILES_PER_CALL) {
    requestedBoxes = opts.boxes;
  } else {
    throw new InvalidParamsError(`Provide a non-empty boxes array (max ${MAX_TILES_PER_CALL}) or grid {cols, rows}`);
  }

  const finalBoxes = [];
  for (const [idx, box] of requestedBoxes.entries()) {
    const groupId = idx + 1;
    const tiles = autoTile
      ? subdivideBox(box, item.width, item.height, maxTileSide, ovInt, MAX_TILES_PER_CALL - finalBoxes.length)
      : [intersectBox(box, item.width, item.height)];
    for (const [k, tile] of tiles.entries()) {
      const readId = tiles.length > 1 ? `#${groupId}.${k + 1}` : `#${groupId}`;
      finalBoxes.push({ ...tile, groupId, readId });
    }
  }

  requirePixelOps(item);
  return finalBoxes;
}

function cropKey({ x, y, w, h }) {
  return `${x}_${y}_${w}x${h}`;
}

function singleCropArtifact(item, { readId, groupId, ...box }) {
  // Native boxes can be reused as crop inputs. Keep request identity accessible
  // to the foreground receipt, but out of serialized boxes and worker payloads.
  Object.defineProperties(box, {
    readId: { value: readId },
    groupId: { value: groupId },
  });
  return {
    kind: "crop", name: `${item.sha256}_c_${ALGO_VERSION}_${cropKey(box)}.png`,
    width: box.w, height: box.h, box,
  };
}

function packedCropArtifact(item, page) {
  const { width, height } = page;
  const placements = page.placements.map(({ slot, readId, item: { box }, dst, slotY }) => {
    const { x, y, w, h, label } = box;
    return { slot, readId, label: label || null, region: { x, y, w, h }, dst, slotY };
  });
  // Labels belong to the receipt, never to the pixels or their cache identity.
  const hash16 = createHash("sha256").update(JSON.stringify({
    v: PACK_VERSION, w: width, h: height, hh: PACK_HEADER_HEIGHT,
    p: placements.map(({ readId, region, dst }) => [
      readId, computeHeaderPlan(readId, region, dst.w, PACK_HEADER_HEIGHT).mode,
      region.x, region.y, region.w, region.h, dst.x, dst.y,
    ]),
  })).digest("hex").slice(0, 16);
  return {
    kind: "packed-crop", name: `${item.sha256}_pk_${ALGO_VERSION}_${hash16}.png`,
    width, height, placements,
  };
}

export function planCropArtifacts(item, opts = {}, maxCrops = MAX_TILES_PER_CALL) {
  const boxes = planCrops(item, opts);
  const artifacts = opts.pack !== false && boxes.length >= 2
    ? packRects2D(boxes.map((box, index) => ({
      index, w: box.w, h: box.h, readId: box.readId, groupId: box.groupId, box,
    })), { standaloneKey: it => cropKey(it.box) })
      .map(page => page.standalone ? singleCropArtifact(item, page.item.box) : packedCropArtifact(item, page))
    : boxes.map(box => singleCropArtifact(item, box));
  const unique = new Set(artifacts.map(a => a.name));
  if (unique.size > maxCrops) {
    throw new InvalidParamsError(
      `Crop batch produces ${unique.size} unique files, exceeding vault maxCrops=${maxCrops}. Raise AGY_IRIS_MAX_CROPS or request fewer boxes.`,
    );
  }
  return artifacts;
}

export function renderCropPixels(src, artifact) {
  if (artifact.kind === "packed-crop") {
    const copyPixels = ({ region }, data, width, x, y) => copyRgbaRows(src, region, data, width, x, y);
    return renderPackedCanvas(artifact.width, artifact.height, artifact.placements, copyPixels,
      { fillRect, drawText: drawText5x7 });
  }
  const { x, y, w, h } = artifact.box;
  return cropRgba(src, x, y, w, h);
}

/** For local paths, validate the crop against the actual snapshot before publishing it. */
export function prepareCropRef(vault, ref, opts = {}, meta = {}) {
  let artifacts;
  const item = vault.resolveRef(ref, {
    ...meta,
    autoIngest: true, decode: true,
    beforeIngest(snapshot) {
      artifacts = planCropArtifacts(snapshot, opts, vault.maxCrops);
    },
  });
  return prepareRef(vault, item, () => artifacts ?? planCropArtifacts(item, opts, vault.maxCrops),
    (selected, pin) => renderCrops(vault, item, selected, opts.protectedPaths, pin));
}

export function cropRef(vault, ref, opts = {}, meta = {}) {
  return prepareCropRef(vault, ref, opts, meta).render();
}

export function generateCrops(vault, item, opts = {}) {
  return renderCrops(vault, item, planCropArtifacts(item, opts, vault.maxCrops), opts.protectedPaths, pinRender(vault, item));
}

function renderCrops(vault, item, artifacts, protectedPaths, pin) {
  const entries = artifacts.map(artifact => ({
    path: path.join(vault.cropsDir, artifact.name), width: artifact.width, height: artifact.height,
    render: src => renderCropPixels(src, artifact),
  }));
  const { flags, ...status } = renderCacheBatch(vault, item, pin, entries, protectedPaths);
  let regionCount = 0, hasPacked = false;
  const crops = artifacts.map((artifact, i) => {
    const { width, height } = artifact;
    const fits = Math.max(width, height) <= ANTIGRAVITY_LOSSLESS_MAX_SIDE;
    const output = {
      size: `${width}x${height}`, fitsReadFileSize: fits, fitsLosslessReadFile: fits,
      ...flags[i], outputPath: entries[i].path,
    };
    if (artifact.kind === "packed-crop") {
      hasPacked = true;
      regionCount += artifact.placements.length;
      return {
        packed: true, pixelExact: true, ...output,
        packedRegions: artifact.placements.map(({ slot, readId, label, region, dst }) => ({
          slot, readId, ...(label ? { label } : {}), region, dst,
        })),
      };
    }
    regionCount++;
    const { x, y, w, h, readId, label } = artifact.box;
    return { readId, label, region: { x, y, w, h }, ...output };
  });

  return {
    sha256: item.sha256,
    shortId: item.sha256.slice(0, 12),
    originalSize: `${item.width}x${item.height}`,
    idMode: "request-v1",
    crops, count: crops.length, regionCount, ...(hasPacked && { packed: true }), ...status,
  };
}
