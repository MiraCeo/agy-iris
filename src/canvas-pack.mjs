import { ANTIGRAVITY_LOSSLESS_MAX_SIDE } from "./shared.mjs";

export const PACK_VERSION = "pk2";
export const PACK_HEADER_HEIGHT = 20;
export const PACK_GUTTER = 4;
export const PACK_MAX_SIDE = ANTIGRAVITY_LOSSLESS_MAX_SIDE;
export const PACK_SPACING_TIERS = [
  { name: "loose", m: 16, gx: 24, gy: 32 },
  { name: "regular", m: 12, gx: 16, gy: 24 },
  { name: "light", m: 4, gx: 8, gy: 12 },
  { name: "tight", m: 0, gx: 4, gy: 4 },
];

const w2 = s => s.length * 12 - 2;
const w1 = s => s.length * 6 - 1;
const HEADER_GAP = 6;

/** Keep the cache key and the rendered, clipped header on the same ladder. */
export function computeHeaderPlan(readId, region, dstW, headerHeight = PACK_HEADER_HEIGHT, { showOrigin = true } = {}) {
  if (headerHeight <= 0 || dstW <= 8) return { mode: "none" };
  const availW = dstW - 8, id = String(readId);
  if (headerHeight >= 18 && w2(id) <= availW) {
    const remaining = availW - w2(id) - HEADER_GAP;
    const dims = `${region.w}x${region.h}`;
    if (showOrigin === false) {
      return w1(dims) <= remaining ? { mode: "2x+size", id, suffix: dims } : { mode: "2x", id };
    }
    const coords = `${region.x},${region.y}`;
    const full = `${coords} ${dims}`;
    if (w1(full) <= remaining) return { mode: "2x+full", id, suffix: full };
    if (w1(coords) <= remaining) return { mode: "2x+coords", id, suffix: coords };
    return { mode: "2x", id };
  }
  return w1(id) <= availW ? { mode: "1x", id } : { mode: "none" };
}

function pruneContained(rects) {
  const unique = new Map();
  for (const r of rects) unique.set(`${r.x},${r.y},${r.w},${r.h}`, r);
  const candidates = [...unique.values()];
  return candidates.filter(r => !candidates.some(other =>
    other !== r && other.x <= r.x && other.y <= r.y &&
    r.x + r.w <= other.x + other.w && r.y + r.h <= other.y + other.h
  ));
}

// Maximal free rectangles can overlap, so every intersecting one must be split.
function splitFreeRects(rects, x, y, w, h) {
  const right = x + w, bottom = y + h;
  const next = [];
  for (const r of rects) {
    const x1 = r.x + r.w, y1 = r.y + r.h;
    if (x1 <= x || y1 <= y || right <= r.x || bottom <= r.y) {
      next.push(r);
      continue;
    }
    if (r.x < x) next.push({ ...r, w: x - r.x });
    if (right < x1) next.push({ ...r, x: right, w: x1 - right });
    if (r.y < y) next.push({ ...r, h: y - r.y });
    if (bottom < y1) next.push({ ...r, y: bottom, h: y1 - bottom });
  }
  return pruneContained(next);
}

function compareFits(a, b) {
  return a.shortSide - b.shortSide || a.longSide - b.longSide ||
    a.pageIndex - b.pageIndex || a.y - b.y || a.x - b.x;
}

function bestFit(pages, w, h) {
  let best = null;
  for (const [pageIndex, page] of pages.entries()) {
    for (const r of page.freeRects) {
      const dw = r.w - w, dh = r.h - h;
      if (dw < 0 || dh < 0) continue;
      const fit = {
        shortSide: Math.min(dw, dh), longSide: Math.max(dw, dh), pageIndex, x: r.x, y: r.y,
      };
      if (!best || compareFits(fit, best) < 0) best = fit;
    }
  }
  return best;
}

function standalone(item) {
  return { standalone: true, minIndex: item.index, item };
}

function packedPage(entries, headerHeight, margin = 0) {
  let minIndex = Infinity, width = 0, height = 0;
  const placements = entries.map(({ item, x, y }, i) => {
    const dst = { x, y: y + headerHeight, w: item.w, h: item.h };
    width = Math.max(width, dst.x + dst.w + margin);
    height = Math.max(height, dst.y + dst.h + margin);
    minIndex = Math.min(minIndex, item.index);
    return { item, slot: "#" + (i + 1), readId: item.readId, slotY: y, dst };
  });
  return { minIndex, width, height, placements };
}

/** B0: MaxRects-BSSF. The virtual bin absorbs the last right/bottom gutter. */
function baselinePacking(items, { maxWidth, maxHeight, headerHeight, gutter, forced }) {
  const outputs = [], packable = [], pages = [];
  for (const item of items) {
    if (forced.has(item)) outputs.push(standalone(item));
    else packable.push(item);
  }
  packable.sort((a, b) =>
    Math.max(b.w, b.h + headerHeight) - Math.max(a.w, a.h + headerHeight) ||
    b.w * (b.h + headerHeight) - a.w * (a.h + headerHeight) || a.index - b.index
  );

  for (const item of packable) {
    const w = item.w + gutter, h = item.h + headerHeight + gutter;
    let fit = bestFit(pages, w, h);
    if (!fit) {
      fit = { pageIndex: pages.length, x: 0, y: 0 };
      pages.push({
        freeRects: [{ x: 0, y: 0, w: maxWidth + gutter, h: maxHeight + gutter }],
        entries: [],
      });
    }
    const { pageIndex, x, y } = fit;
    const page = pages[pageIndex];
    page.entries.push({ item, x, y });
    page.freeRects = splitFreeRects(page.freeRects, x, y, w, h);
  }

  for (const { entries } of pages) {
    if (entries.length === 1) {
      outputs.push(standalone(entries[0].item));
      continue;
    }
    entries.sort((a, b) => a.y - b.y || a.x - b.x || a.item.index - b.item.index);
    outputs.push(packedPage(entries, headerHeight));
  }
  return outputs.sort((a, b) => a.minIndex - b.minIndex);
}

function countUniqueOutputs(outputs, standaloneKey) {
  if (!standaloneKey) return outputs.length;
  return new Set(outputs.map(out => out.standalone ? standaloneKey(out.item) : Symbol())).size;
}

// All ranges below are half-open. lines[s][end] is the best *sheet* for
// [s, end); a singleton may still be delivered natively even if it has no row.
function planLines(items, tier, { maxWidth, maxHeight, headerHeight, forced }) {
  const { m, gx, gy } = tier;
  const availW = maxWidth - 2 * m, availH = maxHeight - 2 * m;
  const rows = items.map((_, i) => {
    const choices = [];
    let w = 0, minH = Infinity, maxH = 0;
    for (let k = i; k < items.length; k++) {
      const item = items[k];
      w += item.w + (k > i ? gx : 0);
      maxH = Math.max(maxH, item.h);
      minH = Math.min(minH, item.h);
      if (forced.has(item) || w > availW || headerHeight + maxH > availH) break;
      choices.push({ end: k + 1, w, h: headerHeight + maxH, delta: maxH - minH });
    }
    return choices;
  });

  const lines = items.map((_, s) => {
    const dp = [];
    dp[s] = { totalH: 0, deltaSum: 0, maxRowW: 0 };
    // Visit last-row starts in increasing order, retaining the earlier i on ties.
    for (let i = s; i < items.length && dp[i]; i++) {
      const prev = dp[i];
      for (const row of rows[i]) {
        const totalH = prev.totalH + (i > s ? gy : 0) + row.h;
        if (totalH > availH) break;
        const deltaSum = prev.deltaSum + row.delta;
        const maxRowW = Math.max(prev.maxRowW, row.w);
        const best = dp[row.end];
        if (!best || totalH < best.totalH ||
            (totalH === best.totalH && (deltaSum < best.deltaSum ||
              (deltaSum === best.deltaSum && maxRowW < best.maxRowW)))) {
          dp[row.end] = { totalH, deltaSum, maxRowW, lastRow: i };
        }
      }
    }
    return dp;
  });
  return { tier, lines };
}

function minimumPages({ lines }, packedOnly = false) {
  if (lines[0][lines.length]) return 1;
  const pages = [0];
  for (let end = 1; end <= lines.length; end++) {
    pages[end] = packedOnly ? Infinity : pages[end - 1] + 1;
    for (let s = 0; s < end - 1; s++) {
      if (lines[s][end]) pages[end] = Math.min(pages[end], pages[s] + 1);
    }
  }
  return pages[lines.length];
}

function balancedRanges(items, { lines }, pageCount, forced) {
  const n = items.length, areas = [0];
  for (const { w, h } of items) areas.push(areas.at(-1) + w * h);
  const split = items.map((item, s) => Number(s > 0 && item.groupId === items[s - 1].groupId));

  // A later page can eclipse an earlier peak. Lock each optimum as a hard
  // bound before optimizing the next criterion, rather than discarding prefixes.
  function pass(metric, areaLimit = Infinity, countLimit = Infinity) {
    let prev = [{ splits: 0, solos: 0, peak: 0 }];
    for (let p = 1; p <= pageCount; p++) {
      const next = [];
      for (let end = p; end <= n - (pageCount - p); end++) {
        // Largest s first: equal scores leave the extra items on earlier pages.
        for (let s = end - 1; s >= p - 1; s--) {
          const count = end - s, area = areas[end] - areas[s];
          if (count > countLimit || area > areaLimit) break;
          if (!prev[s] || (count > 1 && !lines[s][end])) continue;
          const splits = prev[s].splits + split[s];
          const solos = prev[s].solos + Number(count === 1 && !forced.has(items[s]));
          const peak = Math.max(prev[s].peak, metric === "area" ? area : metric === "count" ? count : 0);
          const best = next[end];
          if (!best || splits < best.splits ||
              (splits === best.splits && (solos < best.solos ||
                (solos === best.solos && peak < best.peak)))) {
            next[end] = { splits, solos, peak, start: s, prev: prev[s] };
          }
        }
      }
      prev = next;
    }
    return prev[n];
  }

  const maxArea = pass("area").peak;
  const maxCount = pass("count", maxArea).peak;
  let best = pass("cuts", maxArea, maxCount), end = n;
  const ranges = [];
  while (end > 0) {
    ranges.push([best.start, end]);
    end = best.start;
    best = best.prev;
  }
  return ranges.reverse();
}

function orderedPage(items, s, end, { tier, lines }, headerHeight) {
  const { m, gx, gy } = tier;
  const dp = lines[s], entries = new Array(end - s);
  // Backtrack rows bottom-up. The preceding prefix already gives each y offset.
  while (end > s) {
    const i = dp[end].lastRow;
    const y = m + dp[i].totalH + (i > s ? gy : 0);
    let x = m;
    for (let k = i; k < end; k++) {
      entries[k - s] = { item: items[k], x, y };
      x += items[k].w + gx;
    }
    end = i;
  }
  return packedPage(entries, headerHeight, m);
}

function orderedPacking(items, options, deliveryLimit, strictOrder = false) {
  const { headerHeight, gutter, forced } = options;
  const tight = planLines(items, { name: "tight", m: 0, gx: gutter, gy: gutter }, options);
  const k = minimumPages(tight);
  if (k > deliveryLimit) return null;
  if (items.length === 1) return [standalone(items[0])];

  // A wider tier can match k only by introducing a standalone (1+3
  // instead of 2+2). Preserve zero-solo feasibility for ordered sheets.
  // Each sheet item has its own group, so balancedRanges then picks zero solos.
  const packedOnly = strictOrder && minimumPages(tight, true) === k;
  // Every wider tier is at least as restrictive as tight: if its minimum
  // is k, an exact k-page partition exists. Reuse these tables for upgrades.
  const plans = [];
  for (const tier of PACK_SPACING_TIERS) {
    if (tier.name !== "tight" && (tier.gx < gutter || tier.gy < gutter)) continue;
    const plan = tier.name === "tight" ? tight : planLines(items, tier, options);
    plans.push(plan);
    if (plan === tight || minimumPages(plan, packedOnly) === k) break;
  }
  const ranges = k === 1 ? [[0, items.length]] : balancedRanges(items, plans.at(-1), k, forced);
  return ranges.map(([s, end]) => {
    if (end === s + 1) return standalone(items[s]);
    const widest = plans.find(plan => plan.lines[s][end]);
    return orderedPage(items, s, end, widest, headerHeight);
  });
}

function assertValidPacking(items, outputs, limit, { maxWidth, maxHeight, headerHeight }) {
  if (outputs.length > limit) throw new Error("Packing exceeded the baseline page count");
  const unseen = new Set(items.map(item => item.index));
  function checkItem(item) {
    if (!unseen.delete(item.index)) throw new Error("Duplicate or unknown packing index");
  }
  for (const page of outputs) {
    if (page.standalone) {
      checkItem(page.item);
      continue;
    }
    const { width, height, placements } = page;
    if (!(width >= 1 && width <= maxWidth && height >= 1 && height <= maxHeight && placements.length >= 2)) {
      throw new Error("Invalid packed canvas");
    }
    for (const [i, { item, dst, slotY }] of placements.entries()) {
      checkItem(item);
      if (dst.w !== item.w || dst.h !== item.h || dst.y !== slotY + headerHeight ||
          dst.x < 0 || slotY < 0 || dst.x + dst.w > width || dst.y + dst.h > height) {
        throw new Error("Invalid packed placement");
      }
      for (let j = 0; j < i; j++) {
        const other = placements[j];
        if (dst.x < other.dst.x + other.dst.w && other.dst.x < dst.x + dst.w &&
            slotY < other.dst.y + other.dst.h && other.slotY < dst.y + dst.h) {
          throw new Error("Overlapping packed placements");
        }
      }
    }
  }
  if (unseen.size) throw new Error("Missing packing index");
}

/** Translate, never rotate or scale. Crop prefers order within B0 budgets; sheets require it. */
export function packRects2D(items, {
  maxWidth = PACK_MAX_SIDE, maxHeight = PACK_MAX_SIDE,
  headerHeight = PACK_HEADER_HEIGHT, gutter = PACK_GUTTER, standaloneKey = null, strictOrder = false,
} = {}) {
  if (!items.length) return [];
  const sorted = items.map((item, pos) => {
    const index = item.index ?? pos;
    return { ...item, index, readId: item.readId ?? "#" + (index + 1), groupId: item.groupId ?? index + 1 };
  }).sort((a, b) => a.index - b.index);
  const forced = new Set(sorted.filter(item =>
    item.forcedStandalone || item.w > maxWidth || item.h + headerHeight > maxHeight
  ));
  const options = { maxWidth, maxHeight, headerHeight, gutter, forced };
  // MaxRects may place #3 beside #1 across a standalone #2. For sheets and
  // explicit barriers, request order takes priority over the B0 page budget.
  if (strictOrder || sorted.some(item => item.forcedStandalone)) {
    const outputs = orderedPacking(sorted, options, sorted.length, strictOrder);
    assertValidPacking(sorted, outputs, sorted.length, options);
    return outputs;
  }
  const baseline = baselinePacking(sorted, options);
  const uniqueLimit = countUniqueOutputs(baseline, standaloneKey);
  const ordered = orderedPacking(sorted, options, baseline.length);
  const outputs = ordered && ordered.length <= baseline.length && countUniqueOutputs(ordered, standaloneKey) <= uniqueLimit
    ? ordered : baseline;
  assertValidPacking(sorted, outputs, baseline.length, options);
  return outputs;
}

/** The injected painters and source-row copier keep packing independent of image codecs. */
export function renderPackedCanvas(width, height, placements, copyPixels, {
  headerHeight = PACK_HEADER_HEIGHT, fillRect, drawText, showOrigin = true,
} = {}) {
  const data = new Uint8Array(width * height * 4);
  fillRect(data, width, height, 0, 0, width, height, 209, 213, 219);
  for (const placement of placements) {
    const { slot, readId, region, dst, slotY } = placement;
    if (headerHeight > 0) {
      const separator = slotY + headerHeight - 1;
      fillRect(data, width, height, dst.x, slotY, dst.w, headerHeight, 31, 41, 55);
      fillRect(data, width, height, dst.x, separator, dst.w, 1, 107, 114, 128);
      const plan = computeHeaderPlan(readId ?? slot, region, dst.w, headerHeight, { showOrigin });
      const x = dst.x + 4, maxX = dst.x + dst.w - 4;
      if (plan.mode === "1x") {
        const y = slotY + Math.max(0, Math.floor((headerHeight - 1 - 7) / 2));
        drawText(data, width, height, x, y, plan.id, 255, 255, 255, maxX, separator, 1);
      } else if (plan.mode !== "none") {
        drawText(data, width, height, x, slotY + 3, plan.id, 255, 255, 255, maxX, separator, 2);
        if (plan.suffix) {
          drawText(data, width, height, x + w2(plan.id) + HEADER_GAP, slotY + 6, plan.suffix,
            255, 255, 255, maxX, separator, 1);
        }
      }
    }
    copyPixels(placement, data, width, dst.x, dst.y);
  }
  return { width, height, data };
}
