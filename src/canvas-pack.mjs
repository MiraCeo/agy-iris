import { ANTIGRAVITY_LOSSLESS_MAX_SIDE } from "./shared.mjs";

export const PACK_VERSION = "pk1";
export const PACK_HEADER_HEIGHT = 20;
export const PACK_GUTTER = 4;
export const PACK_MAX_SIDE = ANTIGRAVITY_LOSSLESS_MAX_SIDE;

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

/** Translate, never rotate or scale. The virtual bin absorbs the last right/bottom gutter. */
export function packRects2D(items, {
  maxWidth = PACK_MAX_SIDE, maxHeight = PACK_MAX_SIDE,
  headerHeight = PACK_HEADER_HEIGHT, gutter = PACK_GUTTER,
} = {}) {
  const outputs = [], packable = [], pages = [];
  for (const item of items) {
    if (item.w > maxWidth || item.h + headerHeight > maxHeight) outputs.push(standalone(item));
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
    let minIndex = Infinity, width = 0, height = 0;
    const placements = entries.map(({ item, x, y }, i) => {
      const dst = { x, y: y + headerHeight, w: item.w, h: item.h };
      width = Math.max(width, dst.x + dst.w);
      height = Math.max(height, dst.y + dst.h);
      minIndex = Math.min(minIndex, item.index);
      return { item, slot: "#" + (i + 1), slotY: y, dst };
    });
    outputs.push({ minIndex, width, height, placements });
  }
  return outputs.sort((a, b) => a.minIndex - b.minIndex);
}

/** The injected painters and source-row copier keep packing independent of image codecs. */
export function renderPackedCanvas(width, height, placements, copyPixels, {
  headerHeight = PACK_HEADER_HEIGHT, fillRect, drawText,
} = {}) {
  const data = new Uint8Array(width * height * 4);
  fillRect(data, width, height, 0, 0, width, height, 209, 213, 219);
  for (const placement of placements) {
    const { slot, region, dst, slotY } = placement;
    if (headerHeight > 0) {
      const separator = slotY + headerHeight - 1;
      fillRect(data, width, height, dst.x, slotY, dst.w, headerHeight, 31, 41, 55);
      fillRect(data, width, height, dst.x, separator, dst.w, 1, 107, 114, 128);
      const coords = `${slot} ${region.x},${region.y}`;
      const text = [`${coords} ${region.w}x${region.h}`, coords, slot]
        .find(label => label.length * 6 - 1 <= dst.w - 8);
      if (text) {
        drawText(data, width, height, dst.x + 4, slotY + 6, text, 255, 255, 255, dst.x + dst.w, separator);
      }
    }
    copyPixels(placement, data, width, dst.x, dst.y);
  }
  return { width, height, data };
}
