// Shared by the browser queue and the prewarm scheduler. No vault or codec dependencies.
export const QUEUE_PACK_MAX_SIDE = 2000, QUEUE_PACK_HEADER_HEIGHT = 20, QUEUE_PACK_GUTTER = 4;
export const QUEUE_CROP_MAX_TILE = 1800, QUEUE_CROP_OVERLAP = 60, QUEUE_CROP_MAX_TILES = 32;

const integer = Number.isSafeInteger, json = JSON.stringify;

export const canFitSinglePack = (w, h) => integer(w) && integer(h) && w > 0 && h > 0 &&
  w <= QUEUE_PACK_MAX_SIDE && h + QUEUE_PACK_HEADER_HEIGHT <= QUEUE_PACK_MAX_SIDE;

// planLines(tight): only the minimum prefix height matters for feasibility.
// Charge a gutter for every row/column and cancel the first one.
function pageEnd(rects, start) {
  const heights = [];
  heights[start] = -QUEUE_PACK_GUTTER;
  for (let i = start; i < heights.length; i++) {
    let width = -QUEUE_PACK_GUTTER, height = 0;
    for (let j = i; j < rects.length; j++) {
      const r = rects[j], w = r.w ?? r.width, h = r.h ?? r.height;
      if (!canFitSinglePack(w, h)) break;
      width += w + QUEUE_PACK_GUTTER;
      height = Math.max(height, h);
      const total = heights[i] + QUEUE_PACK_GUTTER + QUEUE_PACK_HEADER_HEIGHT + height;
      if (width > QUEUE_PACK_MAX_SIDE || total > QUEUE_PACK_MAX_SIDE) break;
      heights[j + 1] = Math.min(heights[j + 1] ?? Infinity, total);
    }
  }
  return heights.length - 1;
}

export const tightPageFits = rects => pageEnd(rects, 0) === rects.length;

export function tightMultiPageCount(rects) {
  const pages = [0];
  for (let s = 0; s < rects.length - 1; s++) {
    if (pages[s] == null) continue;
    const last = pageEnd(rects, s);
    if (!s && last === rects.length) return 1;
    for (let end = s + 2; end <= last; end++) pages[end] = Math.min(pages[end] ?? Infinity, pages[s] + 1);
  }
  return pages[rects.length] ?? Infinity;
}

const tiles = n => n <= QUEUE_CROP_MAX_TILE ? 1 :
  Math.ceil((n - QUEUE_CROP_OVERLAP) / (QUEUE_CROP_MAX_TILE - QUEUE_CROP_OVERLAP));
export const estimateCropTiles = box => tiles(box.w) * tiles(box.h);

function sheetGroups(items, candidates) {
  const count = ids => tightMultiPageCount(ids.map(i => items[i]));
  if (candidates.length < 2) return [];
  if (count(candidates) < Infinity) return [candidates];
  if (candidates.length > 8) return [];

  // dp[mask] covers the first remaining bit with a group or a single.
  // At most eight items: one decimal digit each for pages, groups and
  // uncovered items. Original indices are also single digits for lex ties.
  const dp = [[0, "", []]], sets = [], costs = []; // [cost, lexicographic rank, groups]
  for (let mask = 1; mask < 1 << candidates.length; mask++) {
    const first = mask & -mask, rest = mask ^ first;
    sets[mask] = candidates.filter((_, i) => mask & (1 << i));
    costs[mask] = count(sets[mask]) * 100 + 10;
    let best = dp[rest].slice();
    best[0] += 101; // Deliver the first image separately.
    for (let sub = rest; sub; sub = (sub - 1) & rest) {
      const head = sub | first, tail = dp[rest ^ sub];
      const cost = costs[head] + tail[0];
      if (cost > best[0]) continue;
      const lex = sets[head].join("") + tail[1];
      if (cost < best[0] || lex < best[1]) best = [cost, lex, [sets[head], ...tail[2]]];
    }
    dp.push(best);
  }
  return dp.at(-1)[2];
}

export function planQueuePacking(items) {
  const crops = Object.create(null), candidates = [], groups = [], seen = new Set();
  const sha = i => items[i].sha256.toLowerCase();
  const boxes = [];
  items.forEach((item, i) => {
    if (item.pixelOpsSupported !== true) return;
    const r = item.region, id = sha(i);
    if (r === null) {
      if (!canFitSinglePack(item.width, item.height)) return;
    } else {
      if (!r || typeof r !== "object" || Array.isArray(r)) return;
      boxes[i] = [r.x, r.y, r.w, r.h];
      if (!boxes[i].every(integer) || r.x < 0 || r.y < 0 || r.w <= 0 || r.h <= 0) return;
    }
    const key = json([id, boxes[i]]);
    if (seen.has(key)) return;
    seen.add(key);
    const indices = r ? crops[id] ??= [] : candidates;
    indices.push(i);
  });
  for (const [sha256, indices] of Object.entries(crops)) {
    const total = indices.reduce((n, i) => n + estimateCropTiles(items[i].region), 0);
    if (indices.length >= 2 && total <= QUEUE_CROP_MAX_TILES) {
      groups.push({ kind: "crop", sha256, indices, key: json(["crop", sha256, indices.map(i => boxes[i])]) });
    }
  }
  for (const indices of sheetGroups(items, candidates)) {
    groups.push({ kind: "sheet", indices, key: json(["sheet", indices.map(sha)]) });
  }
  groups.sort((a, b) => a.indices[0] - b.indices[0]);
  const byIndex = Array(items.length).fill(null);
  groups.forEach((group, groupIndex) => group.indices.forEach((i, memberIndex) => {
    byIndex[i] = { kind: group.kind, group, groupIndex, memberIndex, groupSize: group.indices.length };
  }));
  return { groups, byIndex };
}

export const packSignature = items => json(planQueuePacking(items).groups.map(g => g.key));
