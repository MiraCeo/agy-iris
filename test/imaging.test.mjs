import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { getAppImage } from "../src/app-images.mjs";
import {
  ALGO_VERSION,
  DEFAULT_OVERVIEW_MAX_SIDE,
  RULER_LEFT,
  RULER_TOP,
  addOuterPixelRuler,
  clampMaxSide,
  cropRef,
  cropRgba,
  decodeImageFile,
  downscaleArea,
  downscaleIntegerBox,
  encodePng,
  generateCrops,
  generateOverview,
  planCropArtifacts,
  planOverviewScale,
  saveCacheBytes,
  subdivideBox,
  validCache,
} from "../src/imaging.mjs";
import { InvalidParamsError, IrisVault } from "../src/vault.mjs";

test("encodePng preserves PNG bytes and RGBA pixels for offset views", () => {
  const width = 2, height = 2;
  const legacy = new PNG({ width, height });
  legacy.data.set([255, 0, 0, 255, 0, 255, 0, 127, 0, 0, 255, 0, 1, 2, 3, 4]);
  const expected = PNG.sync.write(legacy, { colorType: 6, filterType: 4, deflateStrategy: 3 });
  for (const storage of [new Uint8Array(24), Buffer.alloc(24)]) {
    const data = storage.fill(0xaa).subarray(3, 3 + legacy.data.length);
    data.set(legacy.data);
    const encoded = encodePng({ width, height, data });
    assert.deepEqual(encoded, expected);
    const decoded = PNG.sync.read(encoded);
    assert.deepEqual([decoded.width, decoded.height], [width, height]);
    assert.deepEqual(decoded.data, legacy.data);
  }
});

test("downscaleIntegerBox uses Math.ceil, preserves trailing row, handles 4000x1, and uses premultiplied alpha (P1-14, P2-25)", () => {
  // 3x3 image with distinctive sentinel in trailing row y=2
  const data3 = new Uint8Array(3 * 3 * 4);
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 3; x++) {
      const off = (y * 3 + x) * 4;
      data3[off] = y === 2 ? 250 : 10;
      data3[off + 1] = x === 2 ? 240 : 20;
      data3[off + 2] = 30;
      data3[off + 3] = 255;
    }
  }
  const s3 = downscaleIntegerBox({ width: 3, height: 3, data: data3 }, 2);
  assert.equal(s3.width, 2);
  assert.equal(s3.height, 2);
  // Bottom-right single pixel (2,2) must survive intact without zero-padding dilution
  const brOff = (1 * 2 + 1) * 4;
  assert.deepEqual([...s3.data.subarray(brOff, brOff + 4)], [250, 240, 30, 255]);

  // 4000x1 solid opaque white ÷ 3 must stay opaque white (NOT transparent!)
  const whiteRow = new Uint8Array(4000 * 1 * 4);
  whiteRow.fill(255);
  const sWhite = downscaleIntegerBox({ width: 4000, height: 1, data: whiteRow }, 3);
  assert.equal(sWhite.width, 1334);
  assert.equal(sWhite.height, 1);
  assert.deepEqual([...sWhite.data.subarray(0, 4)], [255, 255, 255, 255]);
  const lastOff = (1333) * 4;
  assert.deepEqual([...sWhite.data.subarray(lastOff, lastOff + 4)], [255, 255, 255, 255]);

  // Premultiplied alpha: opaque red (255,0,0,255) + transparent blue (0,0,255,0) -> semi-transparent RED, not purple
  const alphaImg = new Uint8Array(2 * 2 * 4);
  // (0,0) opaque red
  alphaImg.set([255, 0, 0, 255], 0);
  // (1,0), (0,1), (1,1) transparent blue
  alphaImg.set([0, 0, 255, 0], 4);
  alphaImg.set([0, 0, 255, 0], 8);
  alphaImg.set([0, 0, 255, 0], 12);
  const sAlpha = downscaleIntegerBox({ width: 2, height: 2, data: alphaImg }, 2);
  assert.equal(sAlpha.data[0], 255);
  assert.equal(sAlpha.data[1], 0);
  assert.equal(sAlpha.data[2], 0); // zero blue bleed!
  assert.equal(sAlpha.data[3], 64);

  const sArea = downscaleArea({ width: 2, height: 2, data: alphaImg }, 1, 1);
  assert.equal(sArea.data[0], 255);
  assert.equal(sArea.data[2], 0);
  assert.equal(sArea.data[3], 64);
});

test("auto overview uses the largest fitting reduced fraction within 95% or fills the available rectangle", () => {
  for (const [width, strategy, w, h, p, q] of [
    [2100, "area-fit", 1948, 1001],
    [2560, "rational-area-3_4", 1920, 810, 3, 4],
    [2880, "rational-area-2_3", 1920, 720, 2, 3],
    [3456, "area-fit", 1948, 608],
    [3833, "integer-box-1/2", 1917, 540, 1, 2],
    [3840, "integer-box-1/2", 1920, 540, 1, 2],
    [4797, "rational-area-2_5", 1919, 432, 2, 5],
    [4807, "rational-area-2_5", 1923, 432, 2, 5],
    [4873, "area-fit", 1948, 431],
    [5120, "rational-area-3_8", 1920, 405, 3, 8],
    [7500, "integer-box-1/4", 1875, 270, 1, 4],
  ]) {
    const plan = planOverviewScale(width, 1080, { maxSide: 2000 });
    assert.equal(plan.strategy, strategy, String(width));
    assert.deepEqual(plan.ratio, p ? { p, q } : undefined);
    assert.deepEqual([plan.renderedWidth, plan.renderedHeight], [w, h]);
    assert.deepEqual([plan.finalWidth, plan.finalHeight], [w + RULER_LEFT, h + RULER_TOP]);
  }
  const bare = { ruler: false, maxSide: 3200 };
  assert.equal(planOverviewScale(3799, 10, bare).strategy, "area-fit");
  assert.equal(planOverviewScale(3800, 10, bare).strategy, "integer-box-1/2"); // exactly 95%
  assert.equal(planOverviewScale(18000, 1, bare).strategy, "area-fit"); // 1/9 not eligible
  assert.equal(planOverviewScale(1948, 1972, { maxSide: 2000 }).strategy, "native-1:1");
  assert.equal(planOverviewScale(1000, 2629, { maxSide: 2000 }).strategy, "rational-area-3_4");
  assert.notEqual(planOverviewScale(1000, 2630, { maxSide: 2000 }).strategy, "rational-area-3_4");
});

test("integer mode keeps strict BOX even outside the auto denominator and utilization windows", () => {
  const integer = { mode: "integer", maxSide: 2000 };
  for (const [w, h, k] of [[2100, 1200, 2], [2880, 1080, 2], [3312, 2985, 2], [1, 18000, 10]]) {
    const plan = planOverviewScale(w, h, integer);
    assert.equal(plan.strategy, `integer-box-1/${k}`);
    assert.equal(plan.divisor, k);
    assert.deepEqual(plan.ratio, { p: 1, q: k });
    assert.equal(plan.renderedWidth, Math.ceil(w / k));
    assert.equal(plan.renderedHeight, Math.ceil(h / k));
  }
});

test("overview defaults follow the environment and explicit maxSide wins", () => {
  const saved = process.env.AGY_IRIS_OVERVIEW_MAX_SIDE;
  try {
    delete process.env.AGY_IRIS_OVERVIEW_MAX_SIDE;
    assert.equal(DEFAULT_OVERVIEW_MAX_SIDE, 2000);
    assert.equal(clampMaxSide(), 2000);
    for (const [configured, expected] of [["0", 256], ["bad", 2000], ["9000", 2000], ["1536", 1536]]) {
      process.env.AGY_IRIS_OVERVIEW_MAX_SIDE = configured;
      assert.equal(clampMaxSide(), expected);
    }
    assert.ok(planOverviewScale(1800, 1).finalWidth <= 1536);
    assert.equal(planOverviewScale(1800, 1, { maxSide: 2000 }).strategy, "native-1:1");
  } finally {
    if (saved === undefined) delete process.env.AGY_IRIS_OVERVIEW_MAX_SIDE;
    else process.env.AGY_IRIS_OVERVIEW_MAX_SIDE = saved;
  }
});

test("rational-area steps by q/p in both axes and averages partial tails without padding", () => {
  const data = new Uint8Array(4 * 4 * 4);
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) data.set([30 * x, 30 * y, 0, 255], 4 * (4 * y + x));
  }
  data.set([90, 90, 70, 121], 60);
  const scaled = downscaleArea({ width: 4, height: 4, data }, 3, 3, { p: 2, q: 3 });
  for (const [i, expected] of [[0, [10, 10, 0, 255]], [4, [50, 50, 0, 255]], [8, [90, 90, 70, 121]]]) {
    assert.deepEqual([...scaled.data.subarray(4 * i, 4 * i + 4)], expected);
  }
});

test("v4 single rounds exact half values up at fractional and area-fit boundaries", () => {
  for (const [width, x, expectedRed] of [[2560, 16, 22], [3456, 1217, 112]]) {
    const data = Buffer.alloc(width * 4, 255);
    for (let i = 0; i < width; i++) data[i * 4] = i % 256;
    const plan = planOverviewScale(width, 1, { maxSide: 2000 });
    const out = downscaleArea({ width, height: 1, data }, plan.renderedWidth, 1, plan.ratio);
    assert.equal(out.data[4 * x], expectedRed);
  }
});

test("v4 overview renders and reuses exact-ratio samples and ruler ticks on odd dimensions", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-ratio-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const src = path.join(tmp, "odd.png");
  const vault = new IrisVault(path.join(tmp, "vault"));
  const png = new PNG({ width: 2879, height: 4 });
  png.data.fill(255);
  png.data.fill(80, 2879 * 3 * 4);
  fs.writeFileSync(src, PNG.sync.write(png));
  const item = vault.resolveRef(src);
  const opts = { layout: "single", maxSide: 2000 };
  const first = generateOverview(vault, item, opts);
  assert.equal(ALGO_VERSION, "v4");
  assert.match(path.basename(first.outputPath), /_ov_v4_rational_area_2_3_/);
  assert.equal(first.cached, false);
  assert.deepEqual(first.ratio, { p: 2, q: 3 });
  assert.equal(generateOverview(vault, item, opts).cached, true);
  const out = PNG.sync.read(fs.readFileSync(first.outputPath));
  const at = (x, y) => out.data[(y * out.width + x) * 4];
  assert.equal(at(RULER_LEFT, RULER_TOP + 2), 80); // last scanline only
  assert.equal(at(RULER_LEFT + 1066, RULER_TOP - 4), 55); // floor(1600 * 2 / 3)
  assert.equal(at(RULER_LEFT + 1067, RULER_TOP - 4), 243); // proportional mapping would drift
});

test("v4 single rulers increase the step beyond 5000px to keep labels legible", () => {
  for (const horizontal of [true, false]) {
    const width = horizontal ? 1000 : 1;
    const height = horizontal ? 1 : 1000;
    const image = { width, height, data: new Uint8Array(width * height * 4) };
    const ruler = addOuterPixelRuler(image, width * 100, height * 100, { p: 1, q: 100 });
    for (let i = 0; i < 1000; i++) {
      const x = RULER_LEFT + (horizontal ? i : -4);
      const y = RULER_TOP + (horizontal ? -4 : i);
      assert.equal(ruler.data[(y * ruler.width + x) * 4], i % 100 === 0 ? 55 : 243);
    }
  }
});

test("ruler uses strict rational/BOX coordinates, proportional area-fit and excludes the endpoint", () => {
  const column = (orig, rendered, ratio) => {
    const img = { width: 1, height: rendered, data: new Uint8Array(rendered * 4) };
    const out = addOuterPixelRuler(img, 1, orig, ratio);
    return y => out.data[((y + RULER_TOP) * out.width + RULER_LEFT - 4) * 4];
  };
  const rational = column(2879, 1920, { p: 2, q: 3 });
  const fit = column(2879, 1920, null);
  assert.equal(rational(1066), 55);
  assert.equal(fit(1067), 55);
  const box = column(4000, 1334, { p: 1, q: 3 });
  assert.equal(box(1166), 55); // floor(3500 / 3)
  assert.equal(box(1167), 243);
  assert.equal(box(1333), 243); // no tick at 4000
});

test("cropRgba rejects empty intersection; generateCrops validates grid/negative overlap/quota and matches pixels (P1-15, P1-16, P1-20)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-img-"));
  try {
    const vault = new IrisVault(path.join(tmp, "vault"), { maxCrops: 2 });
    const png = new PNG({ width: 100, height: 80 });
    for (let y = 0; y < 80; y++) {
      for (let x = 0; x < 100; x++) {
        const off = (y * 100 + x) * 4;
        png.data[off] = x;
        png.data[off + 1] = y;
        png.data[off + 2] = (x + y) & 0xff;
        png.data[off + 3] = 255;
      }
    }
    const srcPath = path.join(tmp, "grad.png");
    fs.writeFileSync(srcPath, PNG.sync.write(png));
    const info = vault.ingestFile(srcPath);
    const item = vault.resolveRef(info.sha256, { autoIngest: false });

    // Empty intersection MUST throw (never fabricate 1x1 edge pixel)
    assert.throws(
      () => cropRgba({ width: 100, height: 80, data: png.data }, 250, 300, 20, 50),
      /empty intersection/,
    );
    assert.throws(
      () => generateCrops(vault, item, { boxes: [{ x: 250, y: 300, w: 20, h: 50 }] }),
      /empty intersection/,
    );

    // Negative overlap rejected
    assert.throws(
      () => generateCrops(vault, item, { grid: { cols: 2, rows: 1 }, overlap: -5 }),
      /non-negative/,
    );

    // Four standalone files exceed the quota; the same four regions fit on one packed sheet.
    const grid = { cols: 2, rows: 2, overlap: 0 };
    assert.throws(
      () => generateCrops(vault, item, { grid, pack: false }),
      /4 unique files, exceeding vault maxCrops=2/,
    );
    const sheets = planCropArtifacts(item, { grid }, vault.maxCrops);
    assert.equal(sheets.length, 1);
    assert.equal(sheets[0].placements.length, 4);

    // Valid 2x1 crop succeeds and decoded PNG pixels match source 1:1
    const res = generateCrops(vault, item, { grid: { cols: 2, rows: 1, overlap: 0 }, pack: false });
    assert.equal(res.count, 2);
    for (const c of res.crops) {
      assert.ok(fs.existsSync(c.outputPath));
      const dec = PNG.sync.read(fs.readFileSync(c.outputPath));
      assert.equal(dec.width, c.region.w);
      assert.equal(dec.height, c.region.h);
      // Verify top-left pixel matches exact (region.x, region.y)
      assert.deepEqual([...dec.data.subarray(0, 4)], [c.region.x, c.region.y, (c.region.x + c.region.y) & 0xff, 255]);
    }

    // Narrow 5x1 image split into 4 cols, overlap 0 produces valid positive widths covering 0..5
    const narrowVault = new IrisVault(path.join(tmp, "vault2"), { maxCrops: 10 });
    const narrow = new PNG({ width: 5, height: 1 });
    narrow.data.fill(200);
    const narrowPath = path.join(tmp, "narrow.png");
    fs.writeFileSync(narrowPath, PNG.sync.write(narrow));
    const nItem = narrowVault.resolveRef(narrowPath, { autoIngest: true });
    const nCrops = generateCrops(narrowVault, nItem, { grid: { cols: 4, rows: 1, overlap: 0 }, pack: false });
    assert.equal(nCrops.count, 4);
    assert.equal(nCrops.crops.reduce((s, c) => s + c.region.w, 0), 5);
    assert.ok(nCrops.crops.every((c) => c.region.w >= 1));

    // Grid cols > width rejected
    assert.throws(
      () => generateCrops(narrowVault, nItem, { grid: { cols: 6, rows: 1, overlap: 0 } }),
      /exceeds image pixel dimensions/,
    );

    // generateOverview with maxSide=3200 on 2200x100 still clamps to <=2000
    const wide = new PNG({ width: 2200, height: 100 });
    wide.data.fill(100);
    const widePath = path.join(tmp, "wide.png");
    fs.writeFileSync(widePath, PNG.sync.write(wide));
    const wItem = narrowVault.resolveRef(widePath, { autoIngest: true });
    const ov = generateOverview(narrowVault, wItem, { ruler: false, maxSide: 3200 });
    assert.notEqual(ov.strategy, "direct-blob");
    const decOv = PNG.sync.read(fs.readFileSync(ov.outputPath));
    assert.ok(decOv.width <= 2000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("decodeImageFile explicitly rejects 16-bit PNGs (P1-18)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-16b-"));
  try {
    const p16 = path.join(tmp, "sixteen.png");
    const buf = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
    buf.writeUInt32BE(13, 8);
    buf.write("IHDR", 12, "ascii");
    buf.writeUInt32BE(10, 16);
    buf.writeUInt32BE(10, 20);
    buf[24] = 16;
    buf[25] = 6;
    fs.writeFileSync(p16, buf);
    assert.throws(() => decodeImageFile(p16, "png"), /16-bit PNG is not supported/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("addOuterPixelRuler preserves pixels untouched and subdivideBox covers full span", () => {
  const data = new Uint8Array(40 * 30 * 4);
  data.fill(50);
  data.set([250, 10, 20, 255], 0);
  const wrapped = addOuterPixelRuler({ width: 40, height: 30, data }, 80, 60, 2);
  assert.equal(wrapped.width, 40 + RULER_LEFT);
  assert.equal(wrapped.height, 30 + RULER_TOP);
  const tl = (RULER_TOP * wrapped.width + RULER_LEFT) * 4;
  assert.deepEqual([...wrapped.data.subarray(tl, tl + 4)], [250, 10, 20, 255]);

  const native = addOuterPixelRuler({ width: 161, height: 161, data: new Uint8Array(161 * 161 * 4) }, 161, 161);
  const tick = (x, y) => native.data[4 * (y * native.width + x)];
  assert.equal(tick(RULER_LEFT + 100, RULER_TOP - 4), 55);
  assert.equal(tick(RULER_LEFT + 99, RULER_TOP - 4), 243);
  assert.equal(tick(RULER_LEFT - 4, RULER_TOP + 100), 55);

  const tiles = subdivideBox({ x: 0, y: 0, w: 3312, h: 2985 }, 3312, 2985, 1800, 60);
  assert.equal(tiles.length, 4);
  assert.ok(tiles.every((t) => t.w <= 1800 && t.h <= 1800));
  // Budget is enforced before constructing a tile array, even for direct callers.
  assert.throws(
    () => subdivideBox({ x: 0, y: 0, w: 1_000_000, h: 1 }, 1_000_000, 1),
    /32 tiles/,
  );
});

test("grid overlap also controls automatic subdivisions, including an explicit zero", () => {
  const item = { format: "png", bitDepth: 8, interlace: 0, width: 800, height: 12, bytes: 512 };
  for (const overlap of [0, 15, undefined]) {
    const grid = { cols: 2, rows: 1, overlap };
    const tiles = planCropArtifacts(item, { grid, maxTileSide: 256, overlap: 30, autoTile: true, pack: false });
    const [a, b, c] = tiles.map(tile => tile.box);
    assert.equal(a.x + a.w - b.x, overlap ?? 30);
    assert.equal(b.x + b.w - c.x, 2 * (overlap ?? 30));
  }
});

test("validCache resolves relative names under the vault and refuses either hardlinked companion", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-cache-links-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const vault = new IrisVault(path.join(tmp, "vault"));
  vault.ensureLayout();
  const file = path.join(vault.cropsDir, "sample.png");
  const relative = path.relative(vault.root, file);
  const bytes = PNG.sync.write(new PNG({ width: 2, height: 3 }));
  saveCacheBytes(vault, file, bytes);
  const copy = Buffer.alloc(bytes.length);
  assert.equal(validCache(vault, relative, 2, 3, copy), true);
  assert.deepEqual(copy, bytes);
  const link = path.join(tmp, "alias");
  for (const target of [file, file + ".sha256"]) {
    fs.linkSync(target, link);
    assert.equal(validCache(vault, file, 2, 3), false);
    fs.unlinkSync(link);
    assert.equal(validCache(vault, relative, 2, 3), true);
  }
});

test("thumbnail hits touch mtime with wall-clock Dates", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-thumb-clock-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const vault = new IrisVault(path.join(tmp, "vault"));
  const input = path.join(tmp, "tiny.png");
  const bytes = PNG.sync.write(new PNG({ width: 2, height: 3 }));
  fs.writeFileSync(input, bytes);
  const { sha256 } = vault.ingestFile(input);
  const file = path.join(vault.thumbsDir, sha256 + "_th_t1_m320.png");
  saveCacheBytes(vault, file, bytes, { mtime: new Date(0) });
  const touches = t.mock.method(fs, "utimesSync");
  const result = await getAppImage(vault, { sha256, tier: "thumb" });
  assert.deepEqual(Buffer.from(result.base64, "base64"), bytes);
  const [target, atime, mtime] = touches.mock.calls[0].arguments;
  assert.equal(target, file);
  assert.ok(mtime instanceof Date && atime === mtime);
  assert.ok(Math.abs(fs.statSync(file).mtimeMs - mtime.getTime()) < 1);
  fs.linkSync(file, path.join(tmp, "alias"));
  await assert.rejects(getAppImage(vault, { sha256, tier: "thumb" }), { code: "UNSAFE_CACHE" });
  assert.equal(touches.mock.callCount(), 1);
});

test("direct JPEG overview keeps the raw matrix orientation warning", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-direct-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const vault = new IrisVault(path.join(tmp, "vault"));
  const input = path.join(tmp, "small.jpg");
  const exifBuffer = Buffer.from("45786966000049492a0008000000010012010300010000000600000000000000", "hex");
  fs.writeFileSync(input, jpeg.encode({ width: 4, height: 2, data: Buffer.alloc(32), exifBuffer }).data);
  const item = vault.resolveRef(input);
  const ov = generateOverview(vault, item, { ruler: false });
  assert.equal(ov.strategy, "direct-blob");
  assert.equal(ov.pixelExact, true);
  assert.equal(ov.maxNoteLevel, "verified-1:1");
  assert.equal(ov.exifOrientation, 6);
  assert.match(ov.orientationNote, /raw decoded pixel matrix/);
});

test("cropRef validates before ingest and protects recently returned tiles across vault instances", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-cache-"));
  try {
    const dir = path.join(tmp, "vault");
    const first = new IrisVault(dir, { maxCrops: 1 });
    const second = new IrisVault(dir, { maxCrops: 1 });
    const src = path.join(tmp, "input.png");
    fs.writeFileSync(src, PNG.sync.write(new PNG({ width: 2000, height: 4 })));
    const box = { x: 0, y: 0, w: 4, h: 4 };
    const wide = { ...box, w: 2000 };
    for (const opts of [
      { boxes: [] },
      { boxes: [box], grid: { cols: 1, rows: 1 } },
      { boxes: [{ ...box, x: 2000 }] },
      { boxes: [{ ...box, x: null }] },
      { boxes: [wide], pack: false },
      { boxes: Array(17).fill(wide) },
      { grid: { cols: 1, rows: 5 } },
    ]) {
      assert.throws(() => cropRef(first, src, opts), InvalidParamsError);
      assert.equal(fs.existsSync(first.indexPath), false);
      assert.equal(fs.existsSync(first.blobsDir), false);
    }
    const a = cropRef(first, src, { boxes: [box] });
    const file = a.crops[0].outputPath;
    assert.throws(() => cropRef(second, a.sha256, { boxes: [{ ...box, x: 4 }] }), /recent results protected/);
    assert.ok(fs.existsSync(file));
    const old = new Date(0);
    fs.utimesSync(file, old, old);
    const b = cropRef(second, a.sha256, { boxes: [{ ...box, x: 4 }] });
    assert.ok(fs.existsSync(b.crops[0].outputPath));
    assert.equal(fs.existsSync(file), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("rebuild validates WebP chunk headers beyond the streamed 64 KiB prefix", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-riff-"));
  try {
    const vault = new IrisVault(path.join(tmp, "vault"));
    const src = path.join(tmp, "wide-chunks.webp");
    const webp = Buffer.alloc(12 + 18 + 8 + 65536 + 14);
    webp.write("RIFF");
    webp.writeUInt32LE(webp.length - 8, 4);
    webp.write("WEBPVP8X", 8);
    webp.writeUInt32LE(10, 16);
    webp.write("JUNK", 30);
    webp.writeUInt32LE(65536, 34);
    webp.write("VP8L", webp.length - 14);
    webp.writeUInt32LE(5, webp.length - 10);
    webp[webp.length - 6] = 0x2f;
    fs.writeFileSync(src, webp);
    vault.ingestFile(src);
    assert.equal(vault.rebuildIndex().rebuiltItems, 1);
    assert.equal(vault.verify().ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
