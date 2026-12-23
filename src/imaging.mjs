/**
 * Pure-JS image processing engine (pngjs + jpeg-js, zero native binaries).
 * - Decodes 8-bit PNG / JPEG into raw RGBA buffers with pre-decode pixel/size budgets
 * - Rejects 16-bit PNGs explicitly rather than silently downsampling bit depth
 * - Integer k×k BOX area averaging with Math.ceil + exact edge-block averaging + premultiplied alpha
 * - Outer-margin crisp 5x7 bitmap pixel coordinate ruler (never covers original image pixels)
 * - 1:1 native pixel lossless PNG cropping with strict non-empty intersection & overlap tiling
 */

import fs from "node:fs";
import path from "node:path";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { parseImageHeader } from "./headers.mjs";
import { ANTIGRAVITY_LOSSLESS_MAX_SIDE, atomicWriteFile } from "./vault.mjs";

export const ALGO_VERSION = 1;
export const RULER_TOP = 28;
export const RULER_LEFT = 52;
export const DEFAULT_TILE_MAX_SIDE = 1800;
export const DEFAULT_TILE_OVERLAP = 60;
export const MAX_DECODE_PIXELS = 64_000_000;
export const MAX_DECODE_FILE_BYTES = 100 * 1024 * 1024;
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

/**
 * Decode 8-bit PNG or JPEG file into { width, height, data: Uint8Array (RGBA) }.
 * Enforces file-size and pixel-count budgets and rejects 16-bit PNGs before decoding.
 */
export function decodeImageFile(filePath, format) {
  const stat = fs.statSync(filePath);
  if (stat.size > MAX_DECODE_FILE_BYTES) {
    throw new Error(
      `Image file size (${stat.size} bytes) exceeds pure-JS decode limit (${MAX_DECODE_FILE_BYTES} bytes).`,
    );
  }
  const buf = fs.readFileSync(filePath);
  const hdr = parseImageHeader(buf);
  const pixels = hdr.width * hdr.height;
  if (pixels > MAX_DECODE_PIXELS) {
    throw new Error(
      `Image dimensions ${hdr.width}x${hdr.height} (${pixels} pixels) exceed pure-JS decode budget (${MAX_DECODE_PIXELS} pixels).`,
    );
  }
  if (format === "png") {
    if (hdr.bitDepth === 16) {
      throw new Error(
        "16-bit PNG is not supported for pure-JS pixel operations in v0.1 (pngjs downsamples to 8-bit; refusing silent precision loss).",
      );
    }
    const png = PNG.sync.read(buf);
    return { width: png.width, height: png.height, data: png.data };
  }
  if (format === "jpeg") {
    const decoded = jpeg.decode(buf, {
      useTArray: true,
      formatAsRGBA: true,
      maxMemoryUsageInMB: 512,
      maxResolutionInMP: Math.ceil(MAX_DECODE_PIXELS / 1_000_000),
    });
    return { width: decoded.width, height: decoded.height, data: decoded.data };
  }
  throw new Error(
    `Pure-JS pixel decoding does not support format "${format}" in v0.1 (supported: 8-bit png, jpeg).`,
  );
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
 * General premultiplied-alpha Area resampling downscale for 2001..2400px edge band.
 */
export function downscaleArea(src, dstW, dstH) {
  const out = new Uint8Array(dstW * dstH * 4);
  const srcData = src.data;
  const srcW = src.width;
  const srcH = src.height;
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;

  for (let dy = 0; dy < dstH; dy++) {
    const syStart = dy * scaleY;
    const syEnd = Math.min(srcH, (dy + 1) * scaleY);
    const iyStart = Math.floor(syStart);
    const iyEnd = Math.min(srcH - 1, Math.ceil(syEnd) - 1);

    for (let dx = 0; dx < dstW; dx++) {
      const sxStart = dx * scaleX;
      const sxEnd = Math.min(srcW, (dx + 1) * scaleX);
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
export function addOuterPixelRuler(img, origW, origH, divisor = null) {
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

  const mapX = (ox) =>
    Number.isInteger(divisor) && divisor > 1
      ? Math.min(img.width - 1, Math.floor(ox / divisor))
      : Math.min(img.width - 1, Math.floor((ox / origW) * img.width));
  const mapY = (oy) =>
    Number.isInteger(divisor) && divisor > 1
      ? Math.min(img.height - 1, Math.floor(oy / divisor))
      : Math.min(img.height - 1, Math.floor((oy / origH) * img.height));

  // Strictly < origW so endpoint pixel origW-1 is never mislabeled as origW
  const stepX = chooseTickStep(origW, img.width);
  for (let ox = 0; ox < origW; ox += stepX) {
    const rx = RULER_LEFT + mapX(ox);
    fillRect(out, outW, outH, rx, RULER_TOP - 7, 1, 7, 55, 65, 81, 255);
    const label = String(ox);
    const labelW = label.length * 6 - 1;
    const tx = Math.min(outW - labelW - 2, Math.max(RULER_LEFT + 1, rx + 2));
    drawText5x7(out, outW, outH, tx, 8, label, 17, 24, 39);
  }

  const stepY = chooseTickStep(origH, img.height);
  for (let oy = 0; oy < origH; oy += stepY) {
    const ry = RULER_TOP + mapY(oy);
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
export function clampMaxSide(maxSide) {
  return Math.min(
    Math.max(Math.floor(Number(maxSide) || ANTIGRAVITY_LOSSLESS_MAX_SIDE), 256),
    ANTIGRAVITY_LOSSLESS_MAX_SIDE,
  );
}

/**
 * Decide scaling strategy for overview image so final output (including optional ruler)
 * stays strictly <= clamped targetMaxSide.
 * SPEC contract: when mode="auto", origMaxSide in [2001..2400] uses area-fit; >2400 uses integer BOX.
 */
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

  const origMaxSide = Math.max(origW, origH);
  // Find smallest integer k such that ceil(origW/k) <= availW and ceil(origH/k) <= availH
  let k = Math.max(2, Math.ceil(origW / availW), Math.ceil(origH / availH));
  while (Math.ceil(origW / k) > availW || Math.ceil(origH / k) > availH) {
    k += 1;
  }

  // SPEC edge band: 2001..2400px (original long side) under mode=auto uses area-fit
  if (mode === "auto" && origMaxSide <= 2400) {
    const scale = Math.min(availW / origW, availH / origH);
    const rw = Math.max(1, Math.floor(origW * scale));
    const rh = Math.max(1, Math.floor(origH * scale));
    return {
      strategy: "area-fit",
      divisor: Number((1 / scale).toFixed(4)),
      renderedWidth: rw,
      renderedHeight: rh,
      finalWidth: ruler ? rw + RULER_LEFT : rw,
      finalHeight: ruler ? rh + RULER_TOP : rh,
      ruler,
    };
  }

  const rw = Math.max(1, Math.ceil(origW / k));
  const rh = Math.max(1, Math.ceil(origH / k));
  return {
    strategy: `integer-box-1/${k}`,
    divisor: k,
    renderedWidth: rw,
    renderedHeight: rh,
    finalWidth: ruler ? rw + RULER_LEFT : rw,
    finalHeight: ruler ? rh + RULER_TOP : rh,
    ruler,
  };
}

/**
 * Generate (or reuse cached) overview PNG in vault.cropsDir.
 */
export function generateOverview(vault, item, opts = {}) {
  const ruler = opts.ruler !== false;
  const targetMaxSide = clampMaxSide(opts.maxSide);
  const mode = opts.mode || "auto";
  const blobPath = vault.absPath(item.blobRelPath);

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
    };
  }

  const plan = planOverviewScale(item.width, item.height, { maxSide: targetMaxSide, ruler, mode });
  const cacheName = `${item.sha256}_ov_v${ALGO_VERSION}_${plan.strategy.replace(/[^a-z0-9]/gi, "_")}_m${targetMaxSide}_r${ruler ? 1 : 0}.png`;
  const outPath = path.join(vault.cropsDir, cacheName);

  let cached = false;
  if (fs.existsSync(outPath)) {
    cached = true;
    const now = new Date();
    try {
      fs.utimesSync(outPath, now, now);
    } catch {
      /* ignore */
    }
  } else {
    const src = decodeImageFile(blobPath, item.format);
    let rendered;
    if (plan.strategy === "native-1:1") {
      rendered = src;
    } else if (plan.strategy.startsWith("integer-box-")) {
      rendered = downscaleIntegerBox(src, plan.divisor);
    } else {
      rendered = downscaleArea(src, plan.renderedWidth, plan.renderedHeight);
    }
    const finalImg = ruler
      ? addOuterPixelRuler(
          rendered,
          item.width,
          item.height,
          plan.strategy.startsWith("integer-box-") ? plan.divisor : null,
        )
      : rendered;
    vault.ensureLayout();
    atomicWriteFile(outPath, encodePng(finalImg));
    vault.pruneCrops(new Set([outPath]));
  }

  const res = {
    sha256: item.sha256,
    shortId: item.sha256.slice(0, 12),
    originalSize: `${item.width}x${item.height}`,
    outputSize: `${plan.finalWidth}x${plan.finalHeight}`,
    renderedImageSize: `${plan.renderedWidth}x${plan.renderedHeight}`,
    strategy: plan.strategy,
    divisor: plan.divisor,
    ruler,
    rulerNote: ruler
      ? "Top/left outer margin ticks show ORIGINAL 0-based pixel coordinates. Pass those coordinates directly to iris_crop."
      : null,
    cached,
    outputPath: outPath,
  };
  if ((item.exifOrientation ?? 1) !== 1) {
    res.exifOrientation = item.exifOrientation;
    res.orientationNote = `JPEG has EXIF Orientation=${item.exifOrientation}; coordinates refer to raw decoded pixel matrix.`;
  }
  return res;
}

/**
 * Compute strict half-open intersection of a requested box with [0, imgW) x [0, imgH).
 * Throws if intersection is empty (never fabricates a 1x1 edge pixel).
 */
export function intersectBox(box, imgW, imgH) {
  const x0 = Math.max(0, Math.floor(box.x));
  const y0 = Math.max(0, Math.floor(box.y));
  const x1 = Math.min(imgW, Math.ceil(box.x + box.w));
  const y1 = Math.min(imgH, Math.ceil(box.y + box.h));
  if (x0 >= x1 || y0 >= y1) {
    throw new Error(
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
export function subdivideBox(box, imgW, imgH, maxTileSide = DEFAULT_TILE_MAX_SIDE, overlap = DEFAULT_TILE_OVERLAP) {
  if (!Number.isFinite(overlap) || overlap < 0) {
    throw new Error(`Invalid overlap=${overlap}; must be a non-negative number`);
  }
  const rect = intersectBox(box, imgW, imgH);
  const { x: x0, y: y0, w: bw, h: bh } = rect;
  const x1 = x0 + bw;
  const y1 = y0 + bh;

  if (bw <= maxTileSide && bh <= maxTileSide) {
    return [{ x: x0, y: y0, w: bw, h: bh, label: box.label || null }];
  }

  const ov = Math.min(Math.floor(overlap), Math.floor(maxTileSide / 4));
  const cols = bw <= maxTileSide ? 1 : Math.ceil((bw - ov) / (maxTileSide - ov));
  const rows = bh <= maxTileSide ? 1 : Math.ceil((bh - ov) / (maxTileSide - ov));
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

/**
 * Generate one or more 1:1 native-pixel lossless PNG crops from an immutable vault blob.
 */
export function generateCrops(vault, item, opts = {}) {
  const overlap = opts.overlap !== undefined ? Number(opts.overlap) : DEFAULT_TILE_OVERLAP;
  if (!Number.isFinite(overlap) || overlap < 0) {
    throw new Error(`Invalid overlap=${opts.overlap}; must be a non-negative integer`);
  }
  const maxTileSide = Math.min(
    Math.max(Math.floor(Number(opts.maxTileSide) || DEFAULT_TILE_MAX_SIDE), 256),
    ANTIGRAVITY_LOSSLESS_MAX_SIDE,
  );
  const autoTile = opts.autoTile !== false;

  let requestedBoxes = [];
  if (opts.grid && typeof opts.grid === "object") {
    const cols = Number(opts.grid.cols);
    const rows = Number(opts.grid.rows);
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols > 8 || rows > 8) {
      throw new Error("grid.cols and grid.rows must be integers in 1..8");
    }
    if (cols > item.width || rows > item.height) {
      throw new Error(`Grid ${cols}x${rows} exceeds image pixel dimensions ${item.width}x${item.height}`);
    }
    const gridOv = opts.grid.overlap !== undefined ? Number(opts.grid.overlap) : overlap;
    if (!Number.isFinite(gridOv) || gridOv < 0) {
      throw new Error(`Invalid grid.overlap=${opts.grid.overlap}; must be non-negative`);
    }
    const ovInt = Math.floor(gridOv);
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
  } else if (Array.isArray(opts.boxes) && opts.boxes.length > 0) {
    requestedBoxes = opts.boxes;
  } else {
    throw new Error('Provide either non-empty "boxes" array or "grid" { cols, rows }');
  }

  const finalBoxes = [];
  for (const b of requestedBoxes) {
    if (
      !b ||
      !Number.isFinite(Number(b.x)) ||
      !Number.isFinite(Number(b.y)) ||
      !Number.isFinite(Number(b.w)) ||
      !Number.isFinite(Number(b.h)) ||
      Number(b.w) <= 0 ||
      Number(b.h) <= 0
    ) {
      throw new Error(`Invalid crop box: ${JSON.stringify(b)}`);
    }
    const norm = { x: Number(b.x), y: Number(b.y), w: Number(b.w), h: Number(b.h), label: b.label || null };
    if (autoTile) {
      finalBoxes.push(...subdivideBox(norm, item.width, item.height, maxTileSide, overlap));
    } else {
      finalBoxes.push(intersectBox(norm, item.width, item.height));
    }
  }

  if (finalBoxes.length > MAX_TILES_PER_CALL) {
    throw new Error(`Requested crop expands to ${finalBoxes.length} tiles (limit: ${MAX_TILES_PER_CALL} per call).`);
  }

  // Pre-check batch output count against vault maxCrops so we never evict a file we're about to return
  const plannedPaths = new Set(
    finalBoxes.map((box) =>
      path.resolve(vault.cropsDir, `${item.sha256}_c_v${ALGO_VERSION}_${box.x}_${box.y}_${box.w}x${box.h}.png`),
    ),
  );
  if (plannedPaths.size > vault.maxCrops) {
    throw new Error(
      `Crop batch produces ${plannedPaths.size} unique files, exceeding vault maxCrops=${vault.maxCrops}. Raise AGY_IRIS_MAX_CROPS or request fewer boxes.`,
    );
  }

  const blobPath = vault.absPath(item.blobRelPath);
  let src = null;
  const outputs = [];

  for (const box of finalBoxes) {
    const cacheName = `${item.sha256}_c_v${ALGO_VERSION}_${box.x}_${box.y}_${box.w}x${box.h}.png`;
    const outPath = path.resolve(vault.cropsDir, cacheName);
    let cached = false;

    if (fs.existsSync(outPath)) {
      cached = true;
      const now = new Date();
      try {
        fs.utimesSync(outPath, now, now);
      } catch {
        /* ignore */
      }
    } else {
      if (!src) src = decodeImageFile(blobPath, item.format);
      const cropped = cropRgba(src, box.x, box.y, box.w, box.h);
      vault.ensureLayout();
      atomicWriteFile(outPath, encodePng(cropped));
    }

    outputs.push({
      label: box.label,
      region: { x: box.x, y: box.y, w: box.w, h: box.h },
      size: `${box.w}x${box.h}`,
      fitsLosslessReadFile: Math.max(box.w, box.h) <= ANTIGRAVITY_LOSSLESS_MAX_SIDE,
      cached,
      outputPath: outPath,
    });
  }

  // Evict only older LRU crops, strictly protecting every output file in this batch
  vault.pruneCrops(plannedPaths);

  return {
    sha256: item.sha256,
    shortId: item.sha256.slice(0, 12),
    originalSize: `${item.width}x${item.height}`,
    count: outputs.length,
    crops: outputs,
  };
}
