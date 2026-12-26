import assert from "node:assert/strict";
import test from "node:test";
import { computeVerifiedScope, MAX_SCOPE_RECTS } from "../src/verified-scope.mjs";

const image = { width: 100, height: 100 };
const verified = region => ({ level: "verified-1:1", region });
const box = (x, y, w, h) => verified({ x, y, w, h });
const unknown = { verifiedScope: "unknown" };
const partial = verifiedAreaRatio => ({ verifiedScope: "partial", verifiedAreaRatio });
const union = { verifiedScope: "full", verifiedScopeSource: "union", verifiedAreaRatio: 1 };
const explicit = { verifiedScope: "full", verifiedScopeSource: "explicit", verifiedAreaRatio: 1 };

test("none precedes image validation when there are no verified observations", () => {
  for (const rows of [undefined, null, {}, [], [null, {}, { level: "overview", region: "full" }]]) {
    assert.deepEqual(computeVerifiedScope(rows, image), { verifiedScope: "none" });
    assert.deepEqual(computeVerifiedScope(rows, null), { verifiedScope: "none" });
  }
});

test("even an explicit full claim requires a plain image with positive safe integer dimensions", () => {
  const invalid = [null, undefined, {}, Object.assign([], image), Object.create(image)];
  for (const n of [0, -1, 1.5, "100", Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    invalid.push({ ...image, width: n }, { ...image, height: n });
  }
  for (const dimensions of invalid) {
    assert.deepEqual(computeVerifiedScope([verified("full")], dimensions), unknown);
  }
});

test("a single box and duplicate boxes count the same area; non-verified claims add nothing", () => {
  const row = box(10, 20, 50, 30);
  assert.deepEqual(computeVerifiedScope([row], image), partial(0.15));
  assert.deepEqual(computeVerifiedScope([row, box(10, 20, 50, 30), null,
    { level: "overview", region: "full" }], image), partial(0.15));
});

test("overlapping strips surrounding an interior hole are partial despite excess summed area", () => {
  const rows = [box(0, 0, 40, 100), box(60, 0, 40, 100), box(0, 0, 100, 35), box(0, 65, 100, 35)];
  assert.deepEqual(computeVerifiedScope(rows, image), partial(0.94));
  assert.deepEqual(computeVerifiedScope([...rows, box(40, 35, 20, 30)], image), union);
});

test("one missing pixel stays partial even when total area far exceeds safe integer precision", () => {
  const n = Number.MAX_SAFE_INTEGER;
  const huge = { width: n, height: n };
  const rows = [box(0, 0, n - 1, n), box(n - 1, 0, 1, n - 1)];
  assert.deepEqual(computeVerifiedScope(rows, huge), partial(0.9999));
  assert.deepEqual(computeVerifiedScope([...rows, box(n - 1, n - 1, 1, 1)], huge), union);
});

test("partial area ratios truncate to four decimals, including zero for a tiny verified region", () => {
  assert.deepEqual(computeVerifiedScope([box(0, 0, 2, 1)], { width: 3, height: 1 }), partial(0.6666));
  assert.deepEqual(computeVerifiedScope([box(0, 0, 1, 1)], { width: 4000, height: 4000 }), partial(0));
});

test("a full rectangle, adjacent boxes and overlapping covers all prove full union despite corrupt rows", () => {
  for (const rows of [
    [box(0, 0, 100, 100)],
    [box(0, 0, 45, 100), box(45, 50, 55, 50), box(45, 0, 55, 50)],
    [box(0, 0, 100, 55), box(0, 45, 100, 55)],
  ]) {
    assert.deepEqual(computeVerifiedScope(rows, image), union);
    assert.deepEqual(computeVerifiedScope([verified(null), ...rows], image), union);
  }
});

test("explicit full outranks union and corrupt regions without requiring or changing cropEvidence", () => {
  for (const row of [verified("full"), { ...verified("full"), cropEvidence: "unverified" }]) {
    const before = { ...row };
    Object.freeze(row);
    assert.deepEqual(computeVerifiedScope([row], image), explicit);
    assert.deepEqual(computeVerifiedScope([box(0, 0, 100, 100), row, verified(null)], image), explicit);
    assert.deepEqual(row, before);
  }
});

test("missing, malformed, unsafe and out-of-bounds regions make incomplete coverage unknown", () => {
  const valid = { x: 1, y: 1, w: 1, h: 1 };
  const invalid = [undefined, null, "partial", {}, Object.assign([], valid), Object.create(valid),
    { ...valid, x: -1 }, { ...valid, y: -1 }, { ...valid, w: 0 }, { ...valid, h: -1 },
    { ...valid, w: 100 }, { ...valid, h: 100 }];
  for (const key of Object.keys(valid)) {
    for (const n of [1.5, "1", NaN, Number.MAX_SAFE_INTEGER + 1]) invalid.push({ ...valid, [key]: n });
  }
  for (const region of invalid) {
    assert.deepEqual(computeVerifiedScope([verified(region), box(0, 0, 50, 50)], image), unknown);
  }
  const n = Number.MAX_SAFE_INTEGER;
  for (const row of [box(n, 0, 1, 1), box(0, n, 1, 1)]) {
    assert.deepEqual(computeVerifiedScope([row], { width: n, height: n }), unknown);
  }
});

test("only distinct rectangles consume the limit; overflow disables multi-rectangle union", () => {
  assert.equal(MAX_SCOPE_RECTS, 1024);
  const rows = Array.from({ length: MAX_SCOPE_RECTS }, (_, x) => box(x, 0, 1, 1));
  const wide = { width: 2048, height: 1 };
  assert.deepEqual(computeVerifiedScope([...rows, ...rows], wide), partial(0.5));
  assert.deepEqual(computeVerifiedScope([...rows, box(1024, 0, 1, 1)], wide), unknown);
  assert.deepEqual(computeVerifiedScope([...rows, box(1024, 0, 1024, 1)], wide), unknown);
});

test("scan beyond the limit and corrupt rows for a full-canvas rectangle or explicit full", () => {
  const rows = Array.from({ length: MAX_SCOPE_RECTS + 1 }, (_, x) => box(x, 0, 1, 1));
  const wide = { width: 2048, height: 1 };
  rows.push(verified(null));
  assert.deepEqual(computeVerifiedScope([...rows, verified("full")], wide), explicit);
  rows.push(box(0, 0, 2048, 1));
  assert.deepEqual(computeVerifiedScope(rows, wide), union);
  assert.deepEqual(computeVerifiedScope([...rows, verified("full")], wide), explicit);
});

test("sweep agrees with an independent pixel mask for deterministic small rectangles", () => {
  const width = 12, height = 8;
  let seed = 42;
  const rand = n => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) % n;
  for (let i = 0; i < 80; i++) {
    const pixels = new Set();
    const rows = Array.from({ length: 1 + rand(25) }, () => {
      const x = rand(width), y = rand(height), w = 1 + rand(width - x), h = 1 + rand(height - y);
      for (let j = y; j < y + h; j++) {
        for (let k = x; k < x + w; k++) pixels.add(j * width + k);
      }
      return box(x, y, w, h);
    });
    const expected = pixels.size === width * height ? union : partial(Math.floor(pixels.size * 10000 / (width * height)) / 10000);
    assert.deepEqual(computeVerifiedScope(rows, { width, height }), expected);
  }
});
