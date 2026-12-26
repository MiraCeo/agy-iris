import assert from "node:assert/strict";
import test from "node:test";
import { PACK_GUTTER, PACK_HEADER_HEIGHT, PACK_MAX_SIDE, PACK_SPACING_TIERS } from "../src/canvas-pack.mjs";
import { DEFAULT_TILE_MAX_SIDE, DEFAULT_TILE_OVERLAP, MAX_TILES_PER_CALL, subdivideBox } from "../src/imaging.mjs";
import {
  QUEUE_CROP_MAX_TILE, QUEUE_CROP_MAX_TILES, QUEUE_CROP_OVERLAP,
  QUEUE_PACK_GUTTER, QUEUE_PACK_HEADER_HEIGHT, QUEUE_PACK_MAX_SIDE,
  canFitSinglePack, estimateCropTiles, packSignature, planQueuePacking, tightMultiPageCount, tightPageFits,
} from "../src/pack-grouping.mjs";
import { SHEET_HEADER_HEIGHT, SHEET_MAX_SIDE, planSheetPack } from "../src/sheet.mjs";

const images = sizes => sizes.map(([width, height], i) => ({
  width, height, sha256: (10 + i).toString(16).padStart(64, "0"), region: null,
  pixelOpsSupported: true, format: "png", bytes: 100, bitDepth: 8, interlace: 0, exifOrientation: 1,
}));

function check(items) {
  const { groups, byIndex } = planQueuePacking(items);
  assert.equal(packSignature(items), JSON.stringify(groups.map(g => g.key)));
  const members = items.map(() => null);
  for (const [groupIndex, group] of groups.entries()) {
    const { indices, kind } = group;
    for (const [memberIndex, i] of indices.entries()) {
      assert.equal(members[i], null);
      members[i] = { kind, group, groupIndex, memberIndex, groupSize: indices.length };
      assert.equal(byIndex[i].group, group);
    }
    if (kind !== "sheet") continue;
    const rows = indices.map(i => items[i]);
    const pages = planSheetPack(rows);
    assert.equal(group.key, JSON.stringify(["sheet", rows.map(r => r.sha256.toLowerCase())]));
    assert.equal(pages.length, tightMultiPageCount(rows));
    assert.ok(pages.every(p => !p.standalone && p.placements.length >= 2));
    assert.deepEqual(pages.flatMap(p => p.placements.map(r => r.item.sha256)), rows.map(r => r.sha256));
  }
  assert.deepEqual(byIndex, members);
  return groups.map(g => g.indices);
}

test("queue geometry and tile budgets are locked to the renderer constants", () => {
  const pack = [QUEUE_PACK_MAX_SIDE, QUEUE_PACK_HEADER_HEIGHT, QUEUE_PACK_GUTTER];
  assert.deepEqual(pack, [2000, 20, 4]);
  assert.deepEqual(pack, [PACK_MAX_SIDE, PACK_HEADER_HEIGHT, PACK_GUTTER]);
  assert.deepEqual(pack.slice(0, 2), [SHEET_MAX_SIDE, SHEET_HEADER_HEIGHT]);
  assert.deepEqual(PACK_SPACING_TIERS.at(-1), { name: "tight", m: 0, gx: PACK_GUTTER, gy: PACK_GUTTER });
  const crop = [QUEUE_CROP_MAX_TILE, QUEUE_CROP_OVERLAP, QUEUE_CROP_MAX_TILES];
  assert.deepEqual(crop, [1800, 60, 32]);
  assert.deepEqual(crop, [DEFAULT_TILE_MAX_SIDE, DEFAULT_TILE_OVERLAP, MAX_TILES_PER_CALL]);
});

test("tight ordered rows keep non-greedy breaks and fit both exact gutter boundaries", () => {
  assert.ok(canFitSinglePack(2000, 1980));
  for (const n of [0, -1, NaN, 1.5, "5", 2001]) {
    assert.equal(canFitSinglePack(n, 1), false);
    assert.equal(canFitSinglePack(1, n), false);
  }
  assert.equal(canFitSinglePack(1, 1981), false);
  for (const [w, h] of [[998, 1980], [2000, 978]]) {
    const rects = [{ w, h }, { w, h }];
    assert.ok(tightPageFits(rects));
    assert.equal(tightMultiPageCount(rects), 1);
    assert.deepEqual(check(images([[w, h], [w, h]])), [[0, 1]]);
  }
  assert.equal(tightPageFits(images([[998, 1980], [999, 1980]])), false);
  const rows = images([[1000, 200], [900, 1600], [1000, 1600]]);
  assert.ok(tightPageFits(rows)); // A | BC fits; AB | C would overflow.
  assert.deepEqual(check(rows), [[0, 1, 2]]);
  assert.equal(tightPageFits(images([[1180, 1150], [800, 920], [800, 920]])), false); // no MaxRects
});

test("alternating A1 B1 A2 B2 needs two interleaved sheet calls", () => {
  const a = [900, 1500], b = [1300, 550];
  const rows = images([a, b, a, b]);
  assert.equal(tightMultiPageCount(rows), Infinity);
  assert.deepEqual(check(rows), [[0, 2], [1, 3]]);
  assert.deepEqual(check(images([a, b, a, b, a, b, a, b])), [[0, 2, 4, 6], [1, 3, 5, 7]]);
});

test("subset DP rejects 2+1, breaking page ties by calls, coverage, then queue order", () => {
  const rows = images([[1100, 1000], [890, 1000], [1100, 1000]]);
  assert.equal(tightMultiPageCount(rows.slice(0, 1)), Infinity);
  assert.equal(tightMultiPageCount(rows), Infinity);
  assert.deepEqual(check(rows), [[0, 1]]);
  const a = [800, 1100], b = [350, 1100], c = [1500, 1100];
  assert.deepEqual(check(images([a, b, c, a])), [[0, 1, 3]]); // 3+single over two pair calls
  assert.deepEqual(check(images([a, a, b, c, [2000, 1980]])), [[0, 1, 2, 3]]); // 2+2 over 3+single
  assert.deepEqual(check(images(Array(3).fill([950, 1200]))), [[0, 1]]);
});

test("the fast path is one balanced call; spacing upgrades must not introduce solos", () => {
  const rows = images(Array(6).fill([800, 800]));
  assert.deepEqual(check(rows), [[0, 1, 2, 3, 4, 5]]);
  assert.deepEqual(planSheetPack(rows).map(p => p.placements.length), [3, 3]);
  const tight = images([[1990, 920], [1900, 920], [500, 950], [500, 950]]);
  assert.deepEqual(check(tight), [[0, 1, 2, 3]]); // Loose 1+3 also takes two pages.
  assert.deepEqual(planSheetPack(tight).map(p => p.placements.length), [2, 2]);
  const small = images(Array(8).fill([100, 100]));
  assert.deepEqual(check(small), [[0, 1, 2, 3, 4, 5, 6, 7]]);
  assert.equal(tightMultiPageCount(small), 1);
});

test("first canonical SHA wins; a full image and distinct ROIs can join independent groups", () => {
  const [a, b] = images([[320, 320], [200, 200]]);
  const alias = { ...a, sha256: a.sha256.toUpperCase() };
  const first = { ...alias, region: { x: 0, y: 1, w: 10, h: 20 } };
  const second = { ...a, region: { x: 2, y: 1, w: 10, h: 20 } };
  assert.deepEqual(check([alias, a]), []);
  assert.deepEqual(check([first, { ...first, region: { ...first.region } }]), []);
  const queue = [first, alias, a, second, b, first];
  assert.deepEqual(check(queue), [[0, 3], [1, 4]]);
  const [crop] = planQueuePacking(queue).groups;
  assert.equal(crop.sha256, a.sha256);
  assert.equal(crop.key, JSON.stringify(["crop", a.sha256, [[0, 1, 10, 20], [2, 1, 10, 20]]]));
  assert.notEqual(packSignature(queue), packSignature([second, first, a, b]));
  assert.deepEqual(check([a, { ...b, pixelOpsSupported: 1 }, first, { ...second, pixelOpsSupported: false }]), []);
  const invalid = [{ x: -1 }, { y: 0.5 }, { w: 0 }, { h: 2 ** 53 }].map(p => ({ ...second.region, ...p }));
  for (const region of [undefined, {}, [], ...invalid]) {
    assert.deepEqual(check([first, { ...a, region }]), []);
  }
});

test("tile estimates match autoTile and the 32-tile cap applies atomically after box deduplication", () => {
  const [image] = images([[54000, 1000]]);
  const box = (w, h = 1) => ({ x: 0, y: 0, w, h });
  for (const region of [box(1), box(1800), box(1801), box(3540, 3541), box(54000)]) {
    assert.equal(estimateCropTiles(region), subdivideBox(region, region.w, region.h).length);
  }
  const large = { ...image, region: box(54000) }; // 31 tiles
  assert.deepEqual(check([large, large, { ...image, region: box(1800) }]), [[0, 2]]);
  assert.deepEqual(check([large, { ...image, region: box(1801) }]), []);
});
