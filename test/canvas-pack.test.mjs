import assert from "node:assert/strict";
import test from "node:test";
import {
  PACK_GUTTER, PACK_HEADER_HEIGHT, PACK_MAX_SIDE, PACK_SPACING_TIERS, PACK_VERSION,
  computeHeaderPlan, packRects2D, renderPackedCanvas,
} from "../src/canvas-pack.mjs";
import { drawText5x7, fillRect } from "../src/imaging.mjs";

const rects = sizes => sizes.map(([w, h], index) => ({ index, w, h }));
const tiles = n => rects(Array(n).fill([600, 400]));
const pageSizes = pages => pages.map(page => page.placements?.length ?? 1);
const readIds = pages => pages.flatMap(page =>
  page.standalone ? page.item.readId : page.placements.map(p => p.readId)
);

function verifyPacking(items, options = {}) {
  const { maxWidth = 2000, maxHeight = 2000, headerHeight = 20, gutter = 4 } = options;
  const outputs = packRects2D(items, options);
  assert.deepEqual(packRects2D([...items].reverse(), options), outputs);
  const seen = [];
  let previous = -1;
  for (const page of outputs) {
    assert.ok(page.minIndex > previous);
    previous = page.minIndex;
    if (page.standalone) {
      assert.equal(page.minIndex, page.item.index);
      seen.push(page.item);
      continue;
    }
    const { placements, width, height } = page;
    assert.ok(placements.length >= 2);
    assert.ok(width <= maxWidth && height <= maxHeight);
    const margin = placements[0].slotY;
    assert.equal(placements[0].dst.x, margin);
    assert.equal(width, Math.max(...placements.map(p => p.dst.x + p.dst.w)) + margin);
    assert.equal(height, Math.max(...placements.map(p => p.dst.y + p.dst.h)) + margin);
    assert.equal(page.minIndex, Math.min(...placements.map(p => p.item.index)));
    for (const [i, p] of placements.entries()) {
      seen.push(p.item);
      const { dst, slotY } = p;
      assert.equal(p.slot, "#" + (i + 1));
      assert.equal(p.readId, p.item.readId);
      assert.ok(dst.x >= margin && slotY >= margin);
      assert.equal(dst.y, slotY + headerHeight);
      assert.deepEqual([dst.w, dst.h], [p.item.w, p.item.h]);
      if (i) {
        const prev = placements[i - 1];
        assert.ok(prev.slotY < slotY || (prev.slotY === slotY && prev.dst.x < dst.x));
      }
      for (const q of placements.slice(0, i)) {
        assert.ok(
          q.dst.x + q.dst.w + gutter <= dst.x || dst.x + dst.w + gutter <= q.dst.x ||
          q.dst.y + q.dst.h + gutter <= slotY || dst.y + dst.h + gutter <= q.slotY,
          `gutter violated: ${JSON.stringify({ p, q })}`,
        );
      }
    }
  }
  assert.deepEqual(seen.sort((a, b) => a.index - b.index), items.map(item => ({
    ...item, readId: item.readId ?? "#" + (item.index + 1), groupId: item.groupId ?? item.index + 1,
  })));
  return outputs;
}

test("pk2 preserves request order and distinct identities for 0..32 equal tiles across pages", () => {
  assert.deepEqual([PACK_VERSION, PACK_MAX_SIDE, PACK_HEADER_HEIGHT, PACK_GUTTER], ["pk2", 2000, 20, 4]);
  assert.deepEqual(PACK_SPACING_TIERS, [
    { name: "loose", m: 16, gx: 24, gy: 32 }, { name: "regular", m: 12, gx: 16, gy: 24 },
    { name: "light", m: 4, gx: 8, gy: 12 }, { name: "tight", m: 0, gx: 4, gy: 4 },
  ]);
  for (const n of [0, 1, 2, 4, 6, 8, 16, 32]) {
    const items = tiles(n);
    const pages = verifyPacking(items);
    assert.equal(pages.length, Math.ceil(n / 12));
    assert.deepEqual(readIds(pages), items.map(({ index }) => "#" + (index + 1)));
    assert.deepEqual(packRects2D(items.map(({ w, h }) => ({ w, h }))), pages);
  }
});

test("six 600x400 tiles use two loose rows cropped to 1880x904", () => {
  const [page] = verifyPacking(tiles(6));
  assert.deepEqual([page.width, page.height], [1880, 904]);
  assert.deepEqual(page.placements.map(p => [p.dst.x, p.slotY]), [
    [16, 16], [640, 16], [1264, 16], [16, 468], [640, 468], [1264, 468],
  ]);
});

test("one-page packing chooses the widest feasible tier at each width boundary", () => {
  for (const [w, margin, gap] of [[972, 16, 24], [980, 12, 16], [992, 4, 8], [998, 0, 4]]) {
    const [page] = verifyPacking(rects([[w, 1200], [w, 1200]]));
    assert.deepEqual([page.width, page.height], [2000, 1220 + 2 * margin]);
    assert.deepEqual(page.placements.map(p => p.dst.x), [margin, margin + w + gap]);
  }
});

test("MaxRects fallback splits all overlapping free rectangles, including around a flush edge", () => {
  const items = rects([[1200, 100], [796, 1100], [600, 900], [600, 900]]);
  const pages = verifyPacking(items);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].width, 2000);
  assert.equal(pages[0].placements.length, 4);
});

test("one-page MaxRects fallback keeps readIds when a tall tile must span two rows", () => {
  const big = [1180, 1150], small = [800, 920];
  for (const sizes of [[big, small, small], [small, big, small]]) {
    const items = rects(sizes);
    const pages = verifyPacking(items);
    assert.deepEqual(pageSizes(pages), [3]);
    assert.deepEqual([pages[0].width, pages[0].height], [1984, 1884]);
    assert.deepEqual(readIds(pages), sizes[0] === big ? ["#1", "#2", "#3"] : ["#2", "#1", "#3"]);
    assert.deepEqual(packRects2D([items[1], items[2], items[0]]), pages);
  }
});

test("virtual padding allows exact fits on both axes; oversize and singleton outputs are native", () => {
  for (const [w, h] of [[998, 1980], [2000, 978]]) {
    const pages = verifyPacking([{ index: 0, w, h }, { index: 1, w, h }]);
    assert.equal(pages.length, 1);
    assert.deepEqual([pages[0].width, pages[0].height], [2000, 2000]);
  }
  // 2000x1980 fits with a header but fills a page; 2000x1981 must bypass packing.
  const items = rects([[2001, 1], [2000, 1981], [2000, 1980], [1, 1], [1, 1]]);
  const pages = verifyPacking(items);
  assert.ok(pages.slice(0, 3).every(page => page.standalone));
  assert.equal(pages[3].placements.length, 2);
});

test("custom gutters allow exact fits and exclude narrower spacing tiers", () => {
  for (const [gutter, w] of [[0, 1000], [10, 990]]) {
    const pages = verifyPacking(rects([[w, 1200], [w, 1200]]), { gutter });
    assert.deepEqual(pageSizes(pages), [2]);
    assert.deepEqual([pages[0].width, pages[0].placements[1].dst.x], [2 * w + gutter, w + gutter]);
  }
  assert.deepEqual(pageSizes(verifyPacking(rects([[996, 1200], [996, 1200]]), { gutter: 10 })), [1, 1]);
});

test("line breaks prefer height, then row height spread, then width, then the earlier last row", () => {
  const rows = sizes => verifyPacking(rects(sizes), {
    maxWidth: 100, maxHeight: 100, headerHeight: 0, gutter: 0,
  })[0].placements.map(p => p.slotY);
  assert.deepEqual(rows([[50, 45], [50, 30], [50, 20]]), [0, 0, 45]);
  assert.deepEqual(rows([[50, 40], [50, 30], [50, 50]]), [0, 0, 40]);
  assert.deepEqual(rows([[45, 30], [50, 30], [50, 30]]), [0, 0, 30]);
  assert.deepEqual(rows([[50, 30], [50, 30], [50, 30]]), [0, 30, 30]);
});

test("BSSF fallback considers later pages, breaking ties by page, then y, then x", () => {
  // A forced standalone blocks contiguous packing with the last tile.
  const pack = sizes => verifyPacking(rects(sizes), {
    maxWidth: 100, maxHeight: 100, headerHeight: 0, gutter: 0,
  });
  const pages = pack([[90, 70], [80, 75], [101, 1], [75, 25]]);
  assert.equal(pages[0].standalone, true);
  assert.deepEqual(pages[1].placements.map(p => p.item.index), [1, 3]);
  assert.deepEqual(pages[1].placements[1].dst, { x: 0, y: 75, w: 75, h: 25 });
  const tied = pack([[70, 70], [70, 70], [101, 1], [30, 30]]);
  assert.deepEqual(tied[0].placements[1].dst, { x: 70, y: 0, w: 30, h: 30 });
  assert.equal(tied[1].standalone, true);
});

test("forced standalone separates ordered pages unless doing so would exceed the delivery budget", () => {
  const tall = [1, 1981], tiny = [16, 16], big = [800, 1400];
  const fallback = verifyPacking(rects([tiny, tall, tiny]));
  assert.deepEqual(pageSizes(fallback), [2, 1]);
  assert.deepEqual(readIds(fallback), ["#1", "#3", "#2"]);
  const ordered = verifyPacking(rects([big, big, tall, big, big]));
  assert.deepEqual(pageSizes(ordered), [2, 1, 2]);
  assert.deepEqual(readIds(ordered), ["#1", "#2", "#3", "#4", "#5"]);
  assert.ok(ordered[1].standalone);
});

test("explicit forcedStandalone is a hard reading-order barrier even between duplicate tiles", () => {
  for (const n of [3, 5]) {
    const items = tiles(n);
    const middle = Math.floor(n / 2);
    items[middle].forcedStandalone = true;
    const pages = verifyPacking(items, { standaloneKey: () => "same" });
    assert.deepEqual(pageSizes(pages), [middle, 1, middle]);
    assert.equal(pages[1].standalone, true);
    assert.equal(pages[1].item.index, middle);
    assert.deepEqual(readIds(pages), items.map(item => "#" + (item.index + 1)));
  }
});

test("strictOrder keeps oversize barriers and mixed-size sheet tiles in request order", () => {
  for (const [sizes, expected] of [
    [[[16, 16], [1, 1981], [16, 16]], [1, 1, 1]],
    [[[800, 920], [1180, 1150], [800, 920]], [2, 1]],
  ]) {
    const pages = verifyPacking(rects(sizes), { strictOrder: true });
    assert.deepEqual(readIds(pages), ["#1", "#2", "#3"]);
    assert.deepEqual(pageSizes(pages), expected);
  }
});

test("duplicate standalone keys protect the unique file budget without entering cloned items", () => {
  const options = { maxWidth: 100, maxHeight: 100, headerHeight: 0, gutter: 0 };
  const items = rects([[80, 80], [20, 10], [90, 90], [20, 10], [80, 80]]);
  assert.deepEqual(pageSizes(verifyPacking(items, options)), [2, 1, 2]);
  // B0 places both strips below the 90x90, letting the two solos share a file.
  const pages = verifyPacking(items, { ...options, standaloneKey: it => it.w + "x" + it.h });
  assert.deepEqual(pageSizes(pages), [1, 3, 1]);
  assert.deepEqual(readIds(pages), ["#1", "#3", "#2", "#4", "#5"]);
  assert.deepEqual(structuredClone(pages), pages);
});

test("min-max pagination balances 12+1 and 12+12+2 with front-loaded ties", () => {
  assert.deepEqual(pageSizes(verifyPacking(tiles(13))), [7, 6]);
  assert.deepEqual(pageSizes(verifyPacking(tiles(26))), [9, 9, 8]);
});

test("widest common tier precedes solo penalties, then content area, then front-loading", () => {
  // A 2+3 cut would improve peak area but the last three only fit at regular.
  const pages = verifyPacking(rects([[1800, 680], [1800, 680], [1250, 450], [1000, 700], [1000, 700]]));
  assert.deepEqual(pageSizes(pages), [3, 2]);
  assert.deepEqual(pages.map(p => p.placements[0].slotY), [16, 16]);
  const split = heights => pageSizes(verifyPacking(rects(heights.map(h => [1200, h]))));
  assert.deepEqual(split([1000, 600, 200, 200, 200]), [2, 3]); // 1+4 would lower peak area.
  assert.deepEqual(split([650, 650, 300, 400, 400]), [2, 3]); // 3+2 would front-load more.
});

test("keeping request groups whole takes priority over avoiding solos and balancing area", () => {
  for (const cut of [1, 9]) {
    const items = tiles(13).map((item, i) => ({
      ...item, groupId: i < cut ? 1 : 2, readId: i < cut ? "#1." + (i + 1) : "#2." + (i - cut + 1),
    }));
    const pages = verifyPacking(items);
    assert.deepEqual(pageSizes(pages), [cut, 13 - cut]);
    assert.deepEqual(readIds(pages), items.map(item => item.readId));
  }
});

test("three-pass Bellman counterexample balances counts after the last page fixes the area cap", () => {
  const z = [700, 700, 350, 350, 350, 350, 1050, 400, 400];
  const pages = verifyPacking(rects(z.map(h => [1200, h])));
  // Locally 2+4 minimizes the largest prefix area (1400 vs 1750 units).
  // The required 1850-unit final page masks that advantage, so 3+3+3 wins.
  assert.deepEqual(pageSizes(pages), [3, 3, 3]);
  assert.deepEqual(readIds(pages), z.map((_, i) => "#" + (i + 1)));
  assert.deepEqual(pages.map(p => p.placements[0].slotY), [16, 16, 12]);
});

test("50 deterministic seeds preserve 2..32 tall, wide, tiny, and duplicate occurrences", () => {
  for (let seed = 1; seed <= 50; seed++) {
    let state = seed;
    const rand = n => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return Math.floor(state / 2 ** 32 * n);
    };
    const items = [];
    const count = 2 + (seed * 13) % 31;
    for (let index = 0; index < count; index++) {
      const type = rand(4);
      const w = 1 + rand(type === 0 || type === 2 ? 24 : 2050);
      const h = 1 + rand(type === 1 || type === 2 ? 24 : 2050);
      const source = index === 1 ? items[0] : { w, h, x: rand(50), y: rand(50) };
      items.push(Object.freeze({ ...source, index }));
    }
    verifyPacking(Object.freeze(items));
  }
});

test("header planner degrades at the exact 2x+full, 2x+coords, 2x and 1x ink widths", () => {
  const id = "#3.1", region = { x: 1234, y: 5678, w: 400, h: 3 };
  const plan = (w, h) => computeHeaderPlan(id, region, w, h);
  assert.deepEqual(plan(149, 18), { mode: "2x+full", id, suffix: "1234,5678 400x3" });
  for (const w of [148, 113]) assert.deepEqual(plan(w), { mode: "2x+coords", id, suffix: "1234,5678" });
  for (const w of [112, 54]) assert.deepEqual(plan(w), { mode: "2x", id });
  for (const w of [53, 31]) assert.deepEqual(plan(w), { mode: "1x", id });
  for (const w of [30, 8]) assert.deepEqual(plan(w), { mode: "none" });
  assert.deepEqual(plan(400, 17), { mode: "1x", id });
  assert.deepEqual(plan(400, 0), { mode: "none" });
});

test("showOrigin false draws only size after the sheet readId and degrades at exact ink boundaries", () => {
  const id = "#1", region = { x: 0, y: 0, w: 600, h: 400 };
  const plan = (w, h) => computeHeaderPlan(id, region, w, h, { showOrigin: false });
  assert.deepEqual(plan(77, 18), { mode: "2x+size", id, suffix: "600x400" });
  for (const w of [76, 30]) assert.deepEqual(plan(w), { mode: "2x", id });
  for (const w of [29, 19]) assert.deepEqual(plan(w), { mode: "1x", id });
  assert.deepEqual(plan(18), { mode: "none" });
  assert.deepEqual(plan(600, 17), { mode: "1x", id });
  assert.deepEqual(plan(600, 0), { mode: "none" });

  const placement = { readId: id, region, slotY: 0, dst: { ...region, y: 20 } };
  const labels = [];
  renderPackedCanvas(600, 420, [placement], () => {}, {
    showOrigin: false, fillRect,
    drawText(...args) { labels.push([args[5], args.at(-1)]); },
  });
  assert.deepEqual(labels, [["#1", 2], ["600x400", 1]]);
});

test("narrow slots choose fitting text or no text; headers never draw on a neighbor, gutter or body", () => {
  let width = 0;
  const placements = [12, 25, 80, 100, 400].map((w, i) => {
    const dst = { x: width, y: 20, w, h: 3 };
    width += w + 4;
    return {
      slot: "#" + (i + 1), readId: i === 2 ? "#3.1" : undefined,
      region: { x: 1234, y: 5678, w, h: 3 }, dst, slotY: 0,
    };
  });
  const labels = [];
  const copy = ({ dst }, data, stride, x, y) => {
    assert.deepEqual([stride, x, y], [width, dst.x, dst.y]);
    fillRect(data, width, 23, x, y, dst.w, dst.h, 4, 3, 2, 1);
  };
  const { data } = renderPackedCanvas(width, 23, placements, copy, {
    fillRect,
    drawText(...args) {
      labels.push(args.slice(3));
      drawText5x7(...args);
    },
  });
  const inkCall = (i, dx, y, text, scale) => {
    const { x, w } = placements[i].dst;
    return [x + dx, y, text, 255, 255, 255, x + w - 4, 19, scale];
  };
  assert.deepEqual(labels, [
    inkCall(1, 4, 6, "#2", 1), inkCall(2, 4, 3, "#3.1", 2),
    inkCall(3, 4, 3, "#4", 2), inkCall(3, 32, 6, "1234,5678", 1),
    inkCall(4, 4, 3, "#5", 2), inkCall(4, 32, 6, "1234,5678 400x3", 1),
  ]);
  const pixels = new DataView(data.buffer);
  for (const { dst } of placements) {
    let ink = 0;
    for (let y = 0; y < 23; y++) {
      for (let dx = 0; dx < dst.w + 4; dx++) {
        const pixel = pixels.getUint32(4 * (width * y + dst.x + dx));
        if (dx >= dst.w) assert.equal(pixel, 0xd1d5dbff);
        else if (y >= 20) assert.equal(pixel, 0x04030201);
        else if (y === 19) assert.equal(pixel, 0x6b7280ff);
        else if (pixel === 0xffffffff) {
          assert.ok(dx >= 4 && dx < dst.w - 4 && y >= 3 && y < 17);
          ink++;
        } else assert.equal(pixel, 0x1f2937ff);
      }
    }
    assert.equal(ink > 0, dst.w !== 12);
  }
});

test("custom short headers clip ink before the separator, even before the copy runs", () => {
  const dst = { x: 0, y: 10, w: 200, h: 8 };
  const placement = { slot: "#1", slotY: 0, dst, region: { ...dst } };
  const calls = [];
  const { data } = renderPackedCanvas(dst.w, 18, [placement], () => {}, {
    fillRect, headerHeight: 10,
    drawText(...args) {
      calls.push(args.slice(3));
      drawText5x7(...args);
    },
  });
  assert.deepEqual(calls, [[4, 1, "#1", 255, 255, 255, 196, 9, 1]]);
  const pixels = new DataView(data.buffer);
  for (let i = 9 * dst.w; i < 18 * dst.w; i++) {
    assert.equal(pixels.getUint32(i * 4), i < 10 * dst.w ? 0x6b7280ff : 0xd1d5dbff);
  }
});

test("scaled dot clips each doubled bit at exclusive maxX and maxY", () => {
  const data = new Uint8Array(10 * 14 * 4);
  drawText5x7(data, 10, 14, 0, 0, ".", 1, 2, 3, 5, 13, 2);
  const pixels = new DataView(data.buffer);
  for (let y = 0; y < 14; y++) {
    for (let x = 0; x < 10; x++) {
      const ink = x >= 2 && x < 5 && y >= 10 && y < 13;
      assert.equal(pixels.getUint32((y * 10 + x) * 4), ink ? 0x010203ff : 0);
    }
  }
});
