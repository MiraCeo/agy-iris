import assert from "node:assert/strict";
import test from "node:test";
import {
  PACK_GUTTER, PACK_HEADER_HEIGHT, PACK_MAX_SIDE, PACK_VERSION, packRects2D, renderPackedCanvas,
} from "../src/canvas-pack.mjs";
import { drawText5x7, fillRect } from "../src/imaging.mjs";

function verifyPacking(items) {
  const outputs = packRects2D(items);
  assert.deepEqual(packRects2D([...items].reverse()), outputs);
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
    assert.ok(width <= 2000 && height <= 2000);
    assert.equal(width, Math.max(...placements.map(p => p.dst.x + p.dst.w)));
    assert.equal(height, Math.max(...placements.map(p => p.dst.y + p.dst.h)));
    assert.equal(page.minIndex, Math.min(...placements.map(p => p.item.index)));
    for (const [i, p] of placements.entries()) {
      seen.push(p.item);
      const { dst, slotY } = p;
      assert.equal(p.slot, "#" + (i + 1));
      assert.ok(dst.x >= 0 && slotY >= 0);
      assert.equal(dst.y, slotY + 20);
      assert.deepEqual([dst.w, dst.h], [p.item.w, p.item.h]);
      if (i) {
        const prev = placements[i - 1];
        assert.ok(prev.slotY < slotY || (prev.slotY === slotY && prev.dst.x < dst.x));
      }
      for (const q of placements.slice(0, i)) {
        assert.ok(
          q.dst.x + q.dst.w + 4 <= dst.x || dst.x + dst.w + 4 <= q.dst.x ||
          q.dst.y + q.dst.h + 4 <= slotY || dst.y + dst.h + 4 <= q.slotY,
          `gutter violated: ${JSON.stringify({ p, q })}`,
        );
      }
    }
  }
  assert.deepEqual(seen.sort((a, b) => a.index - b.index), items);
  return outputs;
}

test("MaxRects splits all overlapping free rectangles, including around a flush edge", () => {
  assert.deepEqual([PACK_VERSION, PACK_MAX_SIDE, PACK_HEADER_HEIGHT, PACK_GUTTER], ["pk1", 2000, 20, 4]);
  const items = [[1200, 100], [796, 1100], [600, 900], [600, 900]].map(([w, h], index) => ({ index, w, h }));
  const pages = verifyPacking(items);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].width, 2000);
  assert.equal(pages[0].placements.length, 4);
});

test("virtual padding allows exact fits on both axes; oversize and singleton outputs are native", () => {
  for (const [w, h] of [[998, 1980], [2000, 978]]) {
    const pages = verifyPacking([{ index: 0, w, h }, { index: 1, w, h }]);
    assert.equal(pages.length, 1);
    assert.deepEqual([pages[0].width, pages[0].height], [2000, 2000]);
  }
  const items = [[2001, 1], [1, 1981], [2000, 1980], [1, 1], [1, 1]]
    .map(([w, h], index) => ({ index, w, h }));
  const pages = verifyPacking(items);
  assert.deepEqual(pages.slice(0, 3), items.slice(0, 3).map(item => ({ standalone: true, minIndex: item.index, item })));
  assert.equal(pages[3].placements.length, 2);
});

test("BSSF considers later pages, breaking ties by page, then y, then x", () => {
  const pack = sizes => packRects2D(sizes.map(([w, h], index) => ({ index, w, h })), {
    maxWidth: 100, maxHeight: 100, headerHeight: 0, gutter: 0,
  });
  // First page has 30px left below, second has exactly 25px.
  const pages = pack([[90, 70], [80, 75], [75, 25]]);
  assert.equal(pages[0].standalone, true);
  assert.deepEqual(pages[1].placements.map(p => p.item.index), [1, 2]);
  assert.deepEqual(pages[1].placements[1].dst, { x: 0, y: 75, w: 75, h: 25 });
  const tied = pack([[70, 70], [70, 70], [30, 30]]);
  assert.deepEqual(tied[0].placements[1].dst, { x: 70, y: 0, w: 30, h: 30 });
  assert.equal(tied[1].standalone, true);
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

test("narrow slots choose fitting text or no text; headers never draw on a neighbor, gutter or body", () => {
  let width = 0;
  const placements = [12, 25, 80, 400].map((w, i) => {
    const dst = { x: width, y: 20, w, h: 3 };
    width += w + 4;
    return { slot: "#" + (i + 1), region: { x: 1234, y: 5678, w, h: 3 }, dst, slotY: 0 };
  });
  const labels = [];
  const copy = ({ dst }, data, stride, x, y) => {
    assert.deepEqual([stride, x, y], [width, dst.x, dst.y]);
    fillRect(data, width, 23, x, y, dst.w, dst.h, 4, 3, 2, 1);
  };
  const { data } = renderPackedCanvas(width, 23, placements, copy, {
    fillRect,
    drawText(...args) {
      labels.push(args[5]);
      drawText5x7(...args);
    },
  });
  assert.deepEqual(labels, ["#2", "#3 1234,5678", "#4 1234,5678 400x3"]);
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
          assert.ok(dx >= 4 && dx < dst.w - 4 && y >= 6 && y < 13);
          ink++;
        } else assert.equal(pixel, 0x1f2937ff);
      }
    }
    assert.equal(ink > 0, dst.w !== 12);
  }
});

test("custom short headers clip ink before the separator, even before the copy runs", () => {
  const dst = { x: 0, y: 10, w: 25, h: 8 };
  const placement = { slot: "#1", slotY: 0, dst, region: { ...dst } };
  const { data } = renderPackedCanvas(25, 18, [placement], () => {}, {
    fillRect, drawText: drawText5x7, headerHeight: 10,
  });
  const pixels = new DataView(data.buffer);
  for (let i = 9 * 25; i < 18 * 25; i++) {
    assert.equal(pixels.getUint32(i * 4), i < 10 * 25 ? 0x6b7280ff : 0xd1d5dbff);
  }
});
