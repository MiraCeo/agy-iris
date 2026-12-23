/**
 * Pure-JS image processing engine (pngjs + jpeg-js, zero native binaries).
 * - Decodes 8-bit PNG / JPEG into raw RGBA buffers with pre-decode pixel/size budgets
 * - Rejects 16-bit PNGs explicitly rather than silently downsampling bit depth
 * - Premultiplied integer BOX, small-denominator rational area and continuous area-fit
 * - Outer-margin crisp 5x7 bitmap pixel coordinate ruler (never covers original image pixels)
 * - 1:1 native pixel lossless PNG cropping with strict non-empty intersection & overlap tiling
 */

import fs from "node:fs";
import path from "node:path";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { MAX_DECODE_FILE_BYTES, MAX_DECODE_PIXELS, parseImageHeader, pixelOpsSupported } from "./headers.mjs";
import { ANTIGRAVITY_LOSSLESS_MAX_SIDE, InvalidParamsError, atomicWriteFile } from "./shared.mjs";

export { MAX_DECODE_FILE_BYTES, MAX_DECODE_PIXELS };
export const ALGO_VERSION = "v3";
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
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
};

function requirePixelOps(item) {
  if (!pixelOpsSupported(item)) {
    throw new Error(
      `${item.bitDepth}-bit ${item.format.toUpperCase()} is not supported for these pixel operations; ` +
      "requires 8-bit PNG/JPEG within the 64 MP / 100 MiB decode budget.",
    );
  }
}

/** Check both the budget and the actual blob header before allocating RGBA pixels. */
export function decodeImageFile(filePath, format, expected = null) {
  const stat = fs.statSync(filePath);
  if (stat.size > MAX_DECODE_FILE_BYTES) {
    throw new Error(
      `Image file size (${stat.size} bytes) exceeds pure-JS decode limit (${MAX_DECODE_FILE_BYTES} bytes).`,
    );
  }
  const buf = fs.readFileSync(filePath);
  const hdr = parseImageHeader(buf);
  requirePixelOps({ ...hdr, bytes: buf.length });
  if (format !== hdr.format || (expected && (hdr.width !== expected.width || hdr.height !== expected.height))) {
    throw new Error("Image header does not match vault metadata. Run verify.");
  }
  if (format === "png") {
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
  const png = new PNG({ width: rgba.width, height: rgba.height });
  png.data = Buffer.from(rgba.data.buffer, rgba.data.byteOffset, rgba.data.byteLength);
  return PNG.sync.write(png, { colorType: 6, filterType: -1 });
}

/**
 * Exact integer k×k BOX area averaging downscale:
 * - Output size uses Math.ceil so trailing rows/columns are NEVER dropped (handles 3312x2985 and 4000x1 cleanly)
 * - Premultiplied-alpha weighting prevents transparent pixels from bleeding color into opaque neighbors
 */
export function downscaleIntegerBox(src, k) {
  if (!Number.isInteger(k) || k < 1) throw new Error(`Invalid integer divisor k=${k}`);
  if (k === 1) {
    return { width: src.width, height: src.height, data: new Uint8Array(src.data) };
  }
  const dstW = Math.max(1, Math.ceil(src.width / k));
  const dstH = Math.max(1, Math.ceil(src.height / k));
  const out = new Uint8Array(dstW * dstH * 4);
  const srcData = src.data;
  const srcW = src.width;
  const srcH = src.height;

  for (let dy = 0; dy < dstH; dy++) {
    const sy0 = dy * k;
    const syEnd = Math.min(srcH, sy0 + k);
    for (let dx = 0; dx < dstW; dx++) {
      const sx0 = dx * k;
      const sxEnd = Math.min(srcW, sx0 + k);
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;
      let count = 0;

      for (let sy = sy0; sy < syEnd; sy++) {
        let rowOff = (sy * srcW + sx0) * 4;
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
  const out = new Uint8Array(dstW * dstH * 4);
  const srcData = src.data;
  const srcW = src.width;
  const srcH = src.height;
  const qx = ratio?.q ?? srcW;
  const qy = ratio?.q ?? srcH;
  const px = ratio?.p ?? dstW;
  const py = ratio?.p ?? dstH;

  for (let dy = 0; dy < dstH; dy++) {
    const syStart = (dy * qy) / py;
    const syEnd = Math.min(srcH, ((dy + 1) * qy) / py);
    const iyStart = Math.floor(syStart);
    const iyEnd = Math.min(srcH - 1, Math.ceil(syEnd) - 1);

    for (let dx = 0; dx < dstW; dx++) {
      const sxStart = (dx * qx) / px;
      const sxEnd = Math.min(srcW, ((dx + 1) * qx) / px);
      const ixStart = Math.floor(sxStart);
      const ixEnd = Math.min(srcW - 1, Math.ceil(sxEnd) - 1);

      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aWeightSum = 0;
      let wSum = 0;

      for (let iy = iyStart; iy <= iyEnd; iy++) {
        const wy = Math.min(syEnd, iy + 1) - Math.max(syStart, iy);
        if (wy <= 0) continue;
        const rowBase = iy * srcW;
        for (let ix = ixStart; ix <= ixEnd; ix++) {
          const wx = Math.min(sxEnd, ix + 1) - Math.max(sxStart, ix);
          if (wx <= 0) continue;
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

function fillRect(data, width, height, rx, ry, rw, rh, r, g, b, a = 255) {
  const x0 = Math.max(0, rx);
  const y0 = Math.max(0, ry);
  const x1 = Math.min(width, rx + rw);
  const y1 = Math.min(height, ry + rh);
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

function drawText5x7(data, width, height, x, y, text, r, g, b) {
  let cursor = x;
  for (const ch of String(text)) {
    const glyph = FONT_5X7[ch];
    if (glyph) {
      for (let gy = 0; gy < 7; gy++) {
        const row = glyph[gy];
        for (let gx = 0; gx < 5; gx++) {
          if (row[gx] === "1") {
            setPixel(data, width, height, cursor + gx, y + gy, r, g, b, 255);
          }
        }
      }
    }
    cursor += 6;
  }
}

function chooseTickStep(origSpan, renderedSpan) {
  const candidates = [50, 100, 200, 250, 500, 1000, 2000, 5000];
  const minPxSpacing = 76;
  for (const step of candidates) {
    const px = (step / origSpan) * renderedSpan;
    if (px >= minPxSpacing) return step;
  }
  return 5000;
}

/**
 * Wrap a rendered overview image with an outer-margin pixel coordinate ruler
 * labeled in ORIGINAL 0-based pixel coordinates (ticks strictly < origW / origH).
 */
export function addOuterPixelRuler(img, origW, origH, ratio = null) {
  const outW = img.width + RULER_LEFT;
  const outH = img.height + RULER_TOP;
  const out = new Uint8Array(outW * outH * 4);

  fillRect(out, outW, outH, 0, 0, outW, outH, 243, 244, 246, 255);
  fillRect(out, outW, outH, 0, 0, RULER_LEFT, RULER_TOP, 229, 231, 235, 255);
  drawText5x7(out, outW, outH, 16, 10, "PX", 55, 65, 81);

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

  // Strictly < origW so endpoint pixel origW-1 is never mislabeled as origW
  const stepX = chooseTickStep(origW, img.width);
  for (let ox = 0; ox < origW; ox += stepX) {
    const rx = RULER_LEFT + mapTick(ox, origW, img.width);
    fillRect(out, outW, outH, rx, RULER_TOP - 7, 1, 7, 55, 65, 81, 255);
    const label = String(ox);
    const labelW = label.length * 6 - 1;
    const tx = Math.min(outW - labelW - 2, Math.max(RULER_LEFT + 1, rx + 2));
    drawText5x7(out, outW, outH, tx, 8, label, 17, 24, 39);
  }

  const stepY = chooseTickStep(origH, img.height);
  for (let oy = 0; oy < origH; oy += stepY) {
    const ry = RULER_TOP + mapTick(oy, origH, img.height);
    fillRect(out, outW, outH, RULER_LEFT - 7, ry, 7, 1, 55, 65, 81, 255);
    const label = String(oy);
    const labelW = label.length * 6 - 1;
    const tx = Math.max(2, RULER_LEFT - 10 - labelW);
    const ty = Math.min(outH - 8, Math.max(RULER_TOP + 2, ry - 3));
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

/** Plan a single rectangle, including the optional ruler in the output budget. */
export function planOverviewScale(origW, origH, opts = {}) {
  const targetMaxSide = clampMaxSide(opts.maxSide);
  const ruler = opts.ruler !== false;
  const mode = opts.mode || "auto";
  const availW = ruler ? targetMaxSide - RULER_LEFT : targetMaxSide;
  const availH = ruler ? targetMaxSide - RULER_TOP : targetMaxSide;

  if (origW <= availW && origH <= availH) {
    return {
      strategy: "native-1:1",
      divisor: 1,
      renderedWidth: origW,
      renderedHeight: origH,
      finalWidth: ruler ? origW + RULER_LEFT : origW,
      finalHeight: ruler ? origH + RULER_TOP : origH,
      ruler,
    };
  }

  // Keep fit = min(availW/origW, availH/origH) as an exact fraction.
  const [available, original] = availW * origH <= availH * origW ? [availW, origW] : [availH, origH];
  const ratio = mode === "integer"
    ? { p: 1, q: Math.ceil(original / available) }
    : autoRatio(available, original);
  const scaled = n => ratio
    ? Math.ceil((n * ratio.p) / ratio.q)
    : Math.max(1, Math.floor((n * available) / original));
  const rw = scaled(origW);
  const rh = scaled(origH);
  let strategy = "area-fit";
  if (ratio) {
    strategy = ratio.p === 1 ? `integer-box-1/${ratio.q}` : `rational-area-${ratio.p}_${ratio.q}`;
  }
  return {
    strategy,
    divisor: ratio ? ratio.q / ratio.p : Number((original / available).toFixed(4)),
    ...(ratio && { ratio }),
    renderedWidth: rw,
    renderedHeight: rh,
    finalWidth: ruler ? rw + RULER_LEFT : rw,
    finalHeight: ruler ? rh + RULER_TOP : rh,
    ruler,
  };
}

// Reserve the entire batch under the vault lock. The closing pass renews its
// short-lived protection even if the first file took a long time to render.
function withCacheBatch(vault, paths, render) {
  return vault.withLock(() => {
    vault.pruneCrops(paths);
    const result = render();
    vault.pruneCrops(paths);
    return result;
  });
}

/** Generate (or reuse cached) overview PNG in vault.cropsDir. */
export function generateOverview(vault, item, opts = {}) {
  const ruler = opts.ruler !== false;
  const targetMaxSide = clampMaxSide(opts.maxSide);
  const mode = opts.mode || "auto";
  const blobPath = vault.absPath(item.blobRelPath);
  const orientation = { exifOrientation: item.exifOrientation ?? 1 };
  if (orientation.exifOrientation !== 1) {
    orientation.orientationNote = `JPEG has EXIF Orientation=${item.exifOrientation}; coordinates refer to raw decoded pixel matrix.`;
  }

  // Clamp BEFORE checking direct-blob return (P1-17)
  if (Math.max(item.width, item.height) <= targetMaxSide && !ruler) {
    return {
      sha256: item.sha256,
      shortId: item.sha256.slice(0, 12),
      originalSize: `${item.width}x${item.height}`,
      outputSize: `${item.width}x${item.height}`,
      strategy: "direct-blob",
      divisor: 1,
      ruler: false,
      cached: true,
      outputPath: blobPath,
      ...orientation,
    };
  }

  requirePixelOps(item);
  const plan = planOverviewScale(item.width, item.height, { maxSide: targetMaxSide, ruler, mode });
  const cacheName = `${item.sha256}_ov_${ALGO_VERSION}_${plan.strategy.replace(/[^a-z0-9]/gi, "_")}_m${targetMaxSide}_r${ruler ? 1 : 0}.png`;
  const outPath = path.join(vault.cropsDir, cacheName);

  // A failed reservation/render must not consume a slot in the caller's batch.
  const reserved = new Set(opts.protectedPaths);
  reserved.add(outPath);
  const cached = withCacheBatch(vault, reserved, () => {
    if (fs.existsSync(outPath)) return true;
    const src = decodeImageFile(blobPath, item.format, item);
    let rendered;
    if (plan.strategy === "native-1:1") {
      rendered = src;
    } else if (plan.ratio?.p === 1) {
      rendered = downscaleIntegerBox(src, plan.ratio.q);
    } else {
      rendered = downscaleArea(src, plan.renderedWidth, plan.renderedHeight, plan.ratio);
    }
    const finalImg = ruler ? addOuterPixelRuler(rendered, item.width, item.height, plan.ratio) : rendered;
    vault.ensureLayout();
    atomicWriteFile(outPath, encodePng(finalImg));
    return false;
  });

  return {
    sha256: item.sha256,
    shortId: item.sha256.slice(0, 12),
    originalSize: `${item.width}x${item.height}`,
    outputSize: `${plan.finalWidth}x${plan.finalHeight}`,
    renderedImageSize: `${plan.renderedWidth}x${plan.renderedHeight}`,
    strategy: plan.strategy,
    divisor: plan.divisor,
    ...(plan.ratio && { ratio: plan.ratio }),
    ruler,
    rulerNote: ruler
      ? "Ticks are original 0-based pixels. Crop only for illegible text or details."
      : null,
    cached,
    outputPath: outPath,
    ...orientation,
  };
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
  const srcData = src.data;

  for (let row = 0; row < rect.h; row++) {
    const srcOff = ((rect.y + row) * src.width + rect.x) * 4;
    const dstOff = row * rect.w * 4;
    out.set(srcData.subarray(srcOff, srcOff + rect.w * 4), dstOff);
  }
  return { x: rect.x, y: rect.y, width: rect.w, height: rect.h, data: out };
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

function planCrops(item, opts, maxCrops) {
  const { overlap = DEFAULT_TILE_OVERLAP, autoTile = true } = opts;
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

  let requestedBoxes = [];
  if (opts.grid && typeof opts.grid === "object") {
    const { cols, rows, overlap: ovInt = overlap } = opts.grid;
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
  for (const b of requestedBoxes) {
    if (autoTile) {
      const remaining = MAX_TILES_PER_CALL - finalBoxes.length;
      const tiles = subdivideBox(b, item.width, item.height, maxTileSide, overlap, remaining);
      for (const tile of tiles) finalBoxes.push(tile);
    } else {
      finalBoxes.push(intersectBox(b, item.width, item.height));
    }
  }

  const unique = new Set(finalBoxes.map(cropKey));
  if (unique.size > maxCrops) {
    throw new InvalidParamsError(
      `Crop batch produces ${unique.size} unique files, exceeding vault maxCrops=${maxCrops}. Raise AGY_IRIS_MAX_CROPS or request fewer boxes.`,
    );
  }
  requirePixelOps(item);
  return finalBoxes;
}

function cropKey({ x, y, w, h }) {
  return `${x}_${y}_${w}x${h}`;
}

/** For local paths, validate the crop against the actual snapshot before publishing it. */
export function cropRef(vault, ref, opts = {}, meta = {}) {
  let boxes;
  const item = vault.resolveRef(ref, {
    ...meta,
    autoIngest: true,
    beforeIngest(snapshot) {
      boxes = planCrops(snapshot, opts, vault.maxCrops);
    },
  });
  return renderCrops(vault, item, boxes ?? planCrops(item, opts, vault.maxCrops));
}

export function generateCrops(vault, item, opts = {}) {
  return renderCrops(vault, item, planCrops(item, opts, vault.maxCrops));
}

function renderCrops(vault, item, boxes) {
  const paths = boxes.map((box) =>
    path.join(vault.cropsDir, `${item.sha256}_c_${ALGO_VERSION}_${cropKey(box)}.png`),
  );
  const outputs = withCacheBatch(vault, new Set(paths), () => {
    let src;
    return boxes.map(({ x, y, w, h, label }, i) => {
      const outputPath = paths[i];
      const cached = fs.existsSync(outputPath);
      if (!cached) {
        src ??= decodeImageFile(vault.absPath(item.blobRelPath), item.format, item);
        atomicWriteFile(outputPath, encodePng(cropRgba(src, x, y, w, h)));
      }
      return {
        label,
        region: { x, y, w, h },
        size: `${w}x${h}`,
        fitsLosslessReadFile: Math.max(w, h) <= ANTIGRAVITY_LOSSLESS_MAX_SIDE,
        cached,
        outputPath,
      };
    });
  });

  return {
    sha256: item.sha256,
    shortId: item.sha256.slice(0, 12),
    originalSize: `${item.width}x${item.height}`,
    count: outputs.length,
    crops: outputs,
  };
}
