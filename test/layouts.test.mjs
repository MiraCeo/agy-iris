import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import {
  addOuterPixelRuler, cropRgba, downscaleIntegerBox, encodePng, generateCrops, generateOverview, overviewRef,
  cacheDigest, planCropArtifacts, planIntervals, planOverviewArtifact, planOverviewLayout,
  prepareCropRef, prepareOverviewRef, renderAreaWindow, renderCropPixels, renderOverviewPixels,
} from "../src/imaging.mjs";
import { InvalidParamsError, IrisVault } from "../src/vault.mjs";

function pattern(width, height) {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const x = i % width;
    const y = Math.floor(i / width);
    data[i * 4] = x;
    data[i * 4 + 1] = y;
    data[i * 4 + 2] = 37 * x + 83 * y;
    data[i * 4 + 3] = (x + 3 * y) % 17 * 15;
  }
  return { width, height, data };
}

function fixture(t, width, height, maxCrops = 120) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-layout-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, "input.png");
  const src = pattern(width, height);
  fs.writeFileSync(file, encodePng(src));
  const vault = new IrisVault(path.join(tmp, "vault"), { maxCrops });
  return { vault, file, src };
}

const pageFile = (result, page) => path.join(result.cropsDir, result.filePrefix + page.suffix);

test("transferable v4 plans reproduce foreground filenames, pixels and name-bound checksums", t => {
  const { vault, file, src } = fixture(t, 2051, 79);
  const options = { layout: "auto", maxSide: 512, ruler: true };
  const prepared = prepareOverviewRef(vault, file, options);
  const { item } = prepared;
  const roi = { boxes: [{ x: 7, y: 3, w: 1900, h: 64 }] };
  const packed = prepareCropRef(vault, item.sha256, roi);
  const crops = prepareCropRef(vault, item.sha256, { ...roi, pack: false });
  fs.unlinkSync(file); // No re-resolution or replay of the ingest after a join.
  const fold = planOverviewArtifact(item, options);
  const sheets = planCropArtifacts(item, roi);
  const tiles = planCropArtifacts(item, { ...roi, pack: false });
  assert.deepEqual(prepared.artifacts, [fold]);
  assert.deepEqual(packed.artifacts, sheets);
  assert.deepEqual(crops.artifacts, tiles);
  assert.match(fold.name, /_ov_v4_f1_m512_o120_a_k4\.png$/);
  assert.equal(sheets.length, 1);
  assert.match(sheets[0].name, /_pk_v4_[0-9a-f]{16}\.png$/);
  assert.deepEqual(tiles.map(a => a.name), [
    `${item.sha256}_c_v4_7_3_980x64.png`,
    `${item.sha256}_c_v4_927_3_980x64.png`,
  ]);
  const singleOptions = { layout: "single", maxSide: 512 };
  const single = planOverviewArtifact(item, singleOptions);
  const outputs = [prepared.render(), generateOverview(vault, item, singleOptions),
    ...packed.render().crops, ...crops.render().crops];
  assert.equal(vault.resolveRef(item.sha256).seenCount, 1);
  for (const [i, a] of structuredClone([fold, single, ...sheets, ...tiles]).entries()) {
    const pixels = a.kind === "overview" ? renderOverviewPixels(src, a) : renderCropPixels(src, a);
    assert.deepEqual([pixels.width, pixels.height], [a.width, a.height]);
    const png = encodePng(pixels);
    const digest = createHash("sha256").update(a.name + "\0", "utf8").update(png).digest("hex");
    assert.equal(cacheDigest(a.name, png), digest);
    const { outputPath, cached } = outputs[i];
    assert.equal(cached, false);
    assert.equal(outputPath, path.join(vault.cropsDir, a.name));
    assert.deepEqual(fs.readFileSync(outputPath), png);
    assert.equal(fs.readFileSync(outputPath + ".sha256", "utf8"), digest);
  }
});

test("direct and paginated overviews expose no joinable single-PNG artifacts", t => {
  const { vault, file } = fixture(t, 100, 300);
  const direct = prepareOverviewRef(vault, file, { ruler: false, maxSide: 400 });
  const pages = prepareOverviewRef(vault, direct.item.sha256, { layout: "pages", maxSide: 256 });
  assert.deepEqual(direct.artifacts, []);
  assert.deepEqual(pages.artifacts, []);
  assert.equal(direct.render().strategy, "direct-blob");
  assert.equal(pages.render().pages.length, 2);
});

function evidence(result, exact) {
  assert.equal(result.pixelExact, exact);
  assert.equal(result.maxNoteLevel, exact ? "verified-1:1" : "overview");
}

test("Paeth PNG preserves RGBA bytes, including hidden RGB, noise and one-pixel axes", (t) => {
  const encode = t.mock.method(PNG.sync, "write");
  const noise = pattern(193, 83);
  let seed = 1234;
  for (let i = 0; i < noise.data.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    noise.data[i] = seed >>> 24;
  }
  for (const src of [pattern(256, 33), noise, pattern(100, 1), pattern(1, 100)]) {
    const png = PNG.sync.read(encodePng(src));
    assert.deepEqual([png.width, png.height], [src.width, src.height]);
    assert.deepEqual(png.data, src.data);
  }
  assert.equal(encode.mock.callCount(), 4);
  for (const call of encode.mock.calls) {
    const { colorType, filterType, deflateStrategy } = call.arguments[1]; // pngjs adds its other defaults in place
    assert.deepEqual([colorType, filterType, deflateStrategy], [6, 4, 3]);
  }
});

test("shared intervals and automatic layout honor exact 1.25× gain, ruler and tie-breaking", () => {
  assert.deepEqual(planIntervals(5, 1, 120), [[0, 5]]);
  assert.deepEqual(planIntervals(13, 3, 2), [[0, 5], [3, 9], [7, 13]]);
  const plan = (width, height, opts = {}) => planOverviewLayout({ width, height }, { maxSide: 400, ...opts });
  assert.equal(plan(74, 420).layout, "single"); // 7/8 -> native: < 1.25×
  assert.equal(plan(74, 465).layout, "fold");   // 4/5 -> native: exactly 1.25×
  assert.equal(plan(74, 465).foldCount, 2);    // k=2 and k=3 both fit natively
  assert.equal(plan(74, 465, { ruler: false }).layout, "single");
  assert.equal(plan(74, 465, { layout: "single" }).layout, "single");
  assert.equal(plan(1440, 2880, { maxSide: 2000 }).layout, "single"); // R=2, not enough gain
  assert.equal(plan(300, 300, { layout: "fold" }).layout, "fold");
  assert.equal(plan(40, 400).layout, "single"); // long axis must strictly exceed T
});

test("overviewRef rejects invalid combinations, over-budget images and page counts before ingest", (t) => {
  const { file, vault } = fixture(t, 12, 4473);
  for (const bad of [
    { layout: "other" }, { layout: "fold", ruler: false }, { layout: "pages", ruler: true },
    { layout: "auto", overlap: 0 }, { layout: "single", overlap: 120 }, { overlap: 0 },
    { layout: "pages", overlap: -1 }, { layout: "fold", overlap: 129 },
    { layout: "pages", overlap: 1.5 }, { layout: "fold", overlap: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    assert.throws(() => overviewRef(vault, file, { maxSide: 256, ...bad }), InvalidParamsError);
  }
  assert.throws(() => planOverviewLayout({ width: 120, height: 12 }, { layout: "fold" }), InvalidParamsError);
  const opts = { layout: "pages", maxSide: 256 };
  assert.throws(() => overviewRef(vault, file, opts), err =>
    err instanceof InvalidParamsError && err.details?.error === "PAGE_LIMIT_EXCEEDED" &&
    err.details.requiredPages === 33 && err.details.limit === 32 && !!err.details.recommendation);
  const bad = fs.readFileSync(file);
  bad.writeUInt32BE(64_000_001, 20);
  fs.writeFileSync(file, bad);
  assert.throws(() => overviewRef(vault, file, opts), err =>
    err.details?.error !== "PAGE_LIMIT_EXCEEDED" && /budget|64 MP|limit/i.test(err.message));
  assert.equal(fs.existsSync(vault.blobsDir), false);
  assert.equal(fs.existsSync(vault.indexPath), false);
  assert.equal(fs.existsSync(vault.root), false);
});

test("pages derive exact short-side scale, source coverage and midpoint ownership on both axes", () => {
  for (const [width, height, p, q, overlap, mode] of [
    [1440, 12438, 1, 1, 120, "auto"], [7001, 2101, 2000, 2101, 121, "auto"],
    [2880, 9001, 2, 3, 0, "auto"], [7101, 2999, 1, 2, 1000, "integer"],
    [2000, 2000, 1, 1, 120, "auto"],
  ]) {
    const r = planOverviewLayout({ width, height }, { layout: "pages", maxSide: 2000, overlap, mode });
    const y = height >= width, S = Math.min(width, height), L = Math.max(width, height);
    const U = Math.ceil(S * p / q), V = Math.ceil(L * p / q);
    const n = V <= 2000 ? 1 : Math.ceil((V - overlap) / (2000 - overlap));
    assert.equal(r.axis, y ? "y" : "x");
    assert.deepEqual(r.scale, { p, q });
    assert.deepEqual(r.virtualSize, y ? [U, V] : [V, U]);
    assert.equal(r.pages.length, n);
    evidence(r, p === q);
    const rect = (a, b) => y ? { x: 0, y: a, w: S, h: b - a } : { x: a, y: 0, w: b - a, h: S };
    const t = i => Math.floor(i * (V - overlap) / n);
    const start = i => Math.floor(t(i) * q / p);
    const end = i => Math.min(L, Math.ceil((t(i + 1) + overlap) * q / p));
    let k = 0;
    for (const [i, page] of r.pages.entries()) {
      const next = i === n - 1 ? L : Math.floor((end(i) + start(i + 1)) / 2);
      assert.equal(page.u, t(i));
      assert.deepEqual(page.readRegion, rect(start(i), end(i)));
      assert.deepEqual(page.coreRegion, rect(k, next));
      assert.ok(start(i) <= k && k < next && next <= end(i));
      k = next;
    }
    assert.equal(k, L);
  }
});

test("global area windows use exact numerator weights, premultiplied alpha and clipped tails", () => {
  const src = pattern(5, 3);
  for (let i = 0; i < 15; i++) {
    const x = i % 5, y = Math.floor(i / 5);
    src.data.set(x === 1 ? [0, 0, 255, 0] : [x * 40, y * 40, 0, 255], i * 4);
  }
  const result = renderAreaWindow(src, { p: 2, q: 3, dstX: 1, dstY: 1, dstW: 3, dstH: 1 });
  assert.deepEqual([...result.data], [80, 67, 0, 170, 133, 67, 0, 255, 160, 67, 0, 255]);
});

test("decoded page PNGs overlap byte-for-byte on a single virtual grid (native, rational, fit, BOX)", (t) => {
  const overlap = 37;
  for (const [w, h, p, q, mode] of [
    [17, 655, 1, 1, "auto"], [373, 950, 2, 3, "auto"],
    [805, 263, 256, 263, "auto"], [1201, 333, 1, 2, "integer"],
  ]) {
    const { vault, file, src } = fixture(t, w, h);
    const r = overviewRef(vault, file, { layout: "pages", mode, maxSide: 256, overlap });
    assert.equal(r.layout, "pages");
    assert.deepEqual(r.scale, { p, q });
    assert.equal(r.exifOrientation, 1);
    assert.equal(r.orientationNote, undefined);
    assert.equal(r.overlap, overlap);
    evidence(r, p === q);
    const y = r.axis === "y";
    const [dstW, dstH] = r.virtualSize;
    const reference = p === 1 ? downscaleIntegerBox(src, q)
      : renderAreaWindow(src, { p, q, dstX: 0, dstY: 0, dstW, dstH });
    let previous;
    for (const [i, page] of r.pages.entries()) {
      assert.equal(page.page, i + 1);
      assert.equal(page.suffix, String(i + 1).padStart(2, "0") + ".png");
      const png = PNG.sync.read(fs.readFileSync(pageFile(r, page)));
      assert.deepEqual(page.size, [png.width, png.height]);
      assert.ok(Math.max(...page.size) <= 256);
      const full = cropRgba(reference, y ? 0 : page.u, y ? page.u : 0, ...page.size);
      assert.ok(png.data.equals(full.data), "page must use the same global origin and scale");
      const strip = (image, tail) => {
        const a = tail ? (y ? image.height : image.width) - overlap : 0;
        return cropRgba(image, y ? 0 : a, y ? a : 0, y ? image.width : overlap, y ? overlap : image.height).data;
      };
      if (previous) assert.ok(Buffer.from(previous).equals(strip(png, false)), "overlap must be identical");
      previous = strip(png, true);
    }
  }
});

test("EXIF changes neither page pixels nor persisted original-matrix core regions", t => {
  const { file, vault } = fixture(t, 61, 521);
  const exifBuffer = Buffer.from("45786966000049492a0008000000010012010300010000000600000000000000", "hex");
  const bytes = jpeg.encode({ ...pattern(61, 521), exifBuffer }).data;
  fs.writeFileSync(file, bytes);
  const src = jpeg.decode(bytes, { useTArray: true });
  const result = overviewRef(vault, file, { layout: "pages", maxSide: 256 });
  assert.deepEqual(result.originalSize, [61, 521]);
  assert.equal(result.axis, "y");
  assert.equal(result.exifOrientation, 6);
  assert.match(result.orientationNote, /raw decoded pixel matrix/);
  evidence(result, true);
  for (const page of result.pages) {
    const { x, y, w, h } = page.readRegion;
    const image = PNG.sync.read(fs.readFileSync(pageFile(result, page)));
    assert.ok(image.data.equals(cropRgba(src, x, y, w, h).data));
  }
  const observations = result.pages.map(p => ({
    level: result.maxNoteLevel, region: p.coreRegion, content: "page " + p.page,
  }));
  vault.appendNote(result.sha256, { observations });
  const saved = vault.readNote(result.sha256).note;
  assert.deepEqual(saved.observations.map(o => o.region), result.pages.map(p => p.coreRegion));
  assert.equal(vault.verify().ok, true);
});

test("32-page cap is inclusive; the vault quota also gates pages but not fold navigation", (t) => {
  const { vault, file } = fixture(t, 7, 4472, 32);
  const opts = { layout: "pages", maxSide: 256 };
  const r = overviewRef(vault, file, opts);
  assert.equal(r.count, 32);
  assert.equal(r.pages.length, 32);
  assert.ok(r.pages.every(page => fs.existsSync(pageFile(r, page))));
  const small = fixture(t, 7, 4472, 2);
  assert.throws(() => overviewRef(small.vault, small.file, opts), err =>
    err instanceof InvalidParamsError && err.details.requiredPages === 32 && err.details.limit === 2);
  assert.equal(fs.existsSync(small.vault.indexPath), false);
  const fold = overviewRef(small.vault, small.file, { layout: "fold", maxSide: 256, overlap: 128 });
  assert.equal(fold.pageCount, 32); // projected pages always use their own 120px default
  assert.equal(fold.pagesPixelExact, true);
  assert.equal(fold.bandsOmitted, true);
  assert.ok(fold.bandsOmittedReason);
  assert.equal(fold.readingBands, undefined);
  assert.ok(fs.existsSync(fold.outputPath));
  const png = PNG.sync.read(fs.readFileSync(fold.outputPath));
  assert.ok(Math.max(png.width, png.height) <= 256);
  const over = planOverviewLayout({ width: 7, height: 4473 }, { layout: "fold", maxSide: 256 });
  assert.equal(over.pageCount, 33);
  assert.equal(over.bandsOmitted, true);
  assert.equal(over.readingBands, undefined);
});

test("folds preserve axis and RGBA, expose only original reading bands and mark absolute ticks", (t) => {
  for (const axis of ["y", "x"]) {
    const y = axis === "y";
    const [width, height] = y ? [74, 541] : [541, 74];
    const { vault, file, src } = fixture(t, width, height);
    const r = overviewRef(vault, file, { maxSide: 400, layout: "fold", overlap: 40 });
    assert.equal(r.layout, "fold");
    assert.equal(r.axis, axis);
    assert.equal(r.foldCount, 2);
    assert.deepEqual(r.strips.map(s => s.id), [1, 2]);
    assert.match(r.rulerNote, /original|absolute/i);
    evidence(r, false); // a fold is not a verified image, even with 1:1 content
    const png = PNG.sync.read(fs.readFileSync(r.outputPath));
    assert.ok(Math.max(png.width, png.height) <= 400);
    const expected = planOverviewLayout({ width, height }, { layout: "pages", maxSide: 400 });
    assert.equal(r.pagesPixelExact, true);
    assert.deepEqual(r.readingBands,
      expected.pages.map(page => ({ id: page.page, region: page.readRegion, fitsSingleCrop: true })));
    for (const [i, s] of r.strips.entries()) {
      const a = i === 0 ? 0 : 250;
      const length = i === 0 ? 290 : 291;
      assert.deepEqual(s.src, y ? [0, a, width, length] : [a, 0, length, height]);
      assert.deepEqual(s.dst, y ? [52 + i * (52 + width + 4), 28, width, length]
        : [52, 28 + i * (28 + height + 4), length, height]);
      const actual = Buffer.from(cropRgba(png, ...s.dst).data);
      assert.ok(actual.equals(cropRgba(src, ...s.src).data), "no rotation or compositing onto the gutter");
    }
    const [x0, y0] = r.strips[1].dst;
    const corner = (x, y) => png.data[4 * ((y0 - 28 + 10 + y) * png.width + x0 - 52 + 16 + x)];
    assert.equal(corner(0, 0), y ? 229 : 55); // C vs R at the left of the 5×7 top row
    assert.equal(corner(4, 0), y ? 55 : 229);
    assert.equal(corner(7, 0), 55); // label "2", not PX or the previous strip's "1"
    const tick = u => png.data[4 * ((y ? y0 + u : y0 - 4) * png.width + (y ? x0 - 4 : x0 + u))];
    assert.equal(tick(0), 243);  // origin 250 is not a multiple of 100
    assert.equal(tick(50), 55);  // first tick is 300 in original coordinates
    assert.equal(tick(150), 55); // then 400
  }
  const large = planOverviewLayout({ width: 2101, height: 7001 }, { layout: "fold", maxSide: 2000 });
  assert.equal(large.pagesPixelExact, false);
  assert.ok(large.readingBands.length > 1);
  assert.ok(large.readingBands.every(b => b.region.w === 2101 && b.fitsSingleCrop === false));
});

test("million-pixel fold rulers space absolute ticks across all four strips at 256px", () => {
  for (const vertical of [true, false]) {
    const size = vertical ? [16, 1_000_000] : [1_000_000, 16];
    const plan = planOverviewLayout(size, { layout: "fold", maxSide: 256 });
    assert.equal(plan.foldCount, 4);
    for (const { src: [x, y, w, h], dst: [, , width, height], id } of plan.strips) {
      const label = (vertical ? "C" : "R") + id;
      const frame = addOuterPixelRuler(pattern(width, height), w, h, plan.scale, { x, y, label });
      const ticks = [];
      for (let i = 0; i < (vertical ? height : width); i++) {
        const px = vertical ? 48 : 52 + i;
        const py = vertical ? 28 + i : 24;
        if (frame.data[(py * frame.width + px) * 4] === 55) ticks.push(i);
      }
      const start = vertical ? y : x;
      const end = start + (vertical ? h : w);
      const expected = [];
      for (let v = Math.ceil(start / 100_000) * 100_000; v < end; v += 100_000) {
        expected.push(Math.floor((v - start) * plan.scale.p / plan.scale.q));
      }
      assert.deepEqual(ticks, expected);
      assert.ok(ticks.every((p, i) => !i || p - ticks[i - 1] >= 76));
    }
  }
});

test("reading bands over 1800px need autoTile:false for one contiguous lossless region", t => {
  const { vault, file } = fixture(t, 8, 12438);
  const fold = overviewRef(vault, file, { layout: "fold", maxSide: 2000 });
  const band = fold.readingBands[0];
  assert.equal(band.region.h, 1879);
  assert.equal(band.fitsSingleCrop, true);
  assert.match(fold.rulerNote, /autoTile:\s*false/);
  const item = vault.resolveRef(fold.sha256);
  const boxes = [band.region];
  const tiled = generateCrops(vault, item, { boxes, pack: false });
  assert.equal(tiled.count, 2);
  const packed = generateCrops(vault, item, { boxes });
  assert.deepEqual([packed.count, packed.regionCount, packed.packed], [1, 2, true]);
  assert.deepEqual(packed.crops[0].packedRegions.map(p => p.region).sort((a, b) => a.y - b.y),
    tiled.crops.map(c => c.region));
  const single = generateCrops(vault, item, { boxes, autoTile: false });
  assert.equal(single.count, 1);
  assert.deepEqual(single.crops[0].region, band.region);
  assert.equal(single.crops[0].fitsLosslessReadFile, true);
});

test("scaled fold picks the best actual ratio once for all strips, including the longer tail", (t) => {
  for (const [w, h, p, q] of [[100, 901, 3, 4], [901, 100, 7, 8]]) {
    const { vault, file, src } = fixture(t, w, h);
    const r = overviewRef(vault, file, { layout: "fold", maxSide: 400 });
    assert.equal(r.foldCount, 3);
    const out = PNG.sync.read(fs.readFileSync(r.outputPath));
    for (const s of r.strips) {
      const region = cropRgba(src, ...s.src);
      const dstW = Math.ceil(region.width * p / q), dstH = Math.ceil(region.height * p / q);
      assert.deepEqual(s.dst.slice(2), [dstW, dstH]);
      const expected = renderAreaWindow(region, { p, q, dstX: 0, dstY: 0, dstW, dstH });
      assert.ok(Buffer.from(cropRgba(out, ...s.dst).data).equals(expected.data));
    }
  }
});

test("single evidence, pages cache reuse, partial rerender and managed LRU keys", (t) => {
  const { vault, file } = fixture(t, 21, 300);
  const item = vault.resolveRef(file);
  const direct = generateOverview(vault, item, { layout: "single", ruler: false, maxSide: 400 });
  assert.equal(direct.layout, "single");
  assert.equal(direct.strategy, "direct-blob");
  evidence(direct, true);
  evidence(generateOverview(vault, item, { layout: "single", maxSide: 400 }), false);
  const fold = generateOverview(vault, item, { layout: "fold", maxSide: 256 });
  assert.match(path.basename(fold.outputPath), /_ov_v4_f1_m256_o120_a_k[234]\.png$/);
  const decode = t.mock.method(PNG.sync, "read");
  const encode = t.mock.method(PNG.sync, "write");
  const render = () => generateOverview(vault, item, { layout: "pages", maxSide: 256, mode: "integer" });
  const first = render();
  assert.equal(first.filePrefix, item.sha256 + "_ov_v4_pg1_m256_o120_i_");
  assert.deepEqual(first.pages.map(p => p.cached), [false, false]);
  assert.equal(decode.mock.callCount(), 1);
  assert.deepEqual(render().pages.map(p => p.cached), [true, true]);
  assert.equal(decode.mock.callCount(), 1);
  const paths = first.pages.map(p => pageFile(first, p));
  fs.unlinkSync(paths[1]);
  assert.deepEqual(render().pages.map(p => p.cached), [true, false]);
  assert.equal(decode.mock.callCount(), 2);
  assert.equal(encode.mock.callCount(), 3);
  for (const old of [fold.outputPath, paths[0]]) fs.utimesSync(old, new Date(0), new Date(0));
  vault.maxCrops = 2;
  assert.equal(vault.pruneCrops(), 2);
  assert.equal(fs.existsSync(fold.outputPath), false);
  assert.equal(fs.existsSync(paths[0]), false);
  assert.equal(fs.existsSync(paths[1]), true);
  assert.equal(fs.existsSync(fold.outputPath + ".sha256"), false);
  assert.equal(fs.existsSync(paths[0] + ".sha256"), false);
  assert.equal(fs.existsSync(paths[1] + ".sha256"), true);
});
