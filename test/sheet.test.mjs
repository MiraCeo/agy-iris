import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { SHEET_CROP_RE, tryThumbLock } from "../src/cache-maintenance.mjs";
import { bumpGenerationLocked } from "../src/governance.mjs";
import {
  drawText5x7, encodePng, planAppScale, renderAreaWindow, saveCacheBytes, validCache,
} from "../src/imaging.mjs";
import { IndexQueries } from "../src/index-query.mjs";
import { readOperations, recordOperation, resultDiagnostics } from "../src/operation-log.mjs";
import {
  SHEET_GRIDS, SheetQueries, generateSheet, gridDefaultLimit, gridMaxLimit, prepareSheet,
} from "../src/sheet.mjs";
import { InvalidParamsError, sourceFileIdentity } from "../src/shared.mjs";
import { IrisVault } from "../src/vault.mjs";

const webp = Buffer.from("5249464612000000574542505650384c050000002f0000000000", "hex");
const png16 = PNG.sync.write({ width: 1, height: 1, data: Buffer.alloc(8) }, { bitDepth: 16 });
const decode = sheet => PNG.sync.read(fs.readFileSync(sheet.outputPath));
const gray = [209, 213, 219, 255];

function pixel(img, x, y) {
  const offset = (y * img.width + x) * 4;
  return [...img.data.subarray(offset, offset + 4)];
}

function fixture(t, options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-sheet-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  const vault = new IrisVault(path.join(tmp, "vault"), {
    maxCrops: 40, maxThumbs: 10, maxThumbBytes: 2 ** 20, maxCropBytes: 2 ** 26, ...options,
  });
  let n = 0;
  function ingest(bytes) {
    const file = path.join(tmp, "src" + ++n + ".png");
    fs.writeFileSync(file, bytes);
    return vault.ingestFile(file);
  }
  function image(width = 120, height = 43, paint) {
    const src = new PNG({ width, height });
    for (let i = 0; i < src.data.length; i += 4) {
      const x = (i / 4) % width, y = Math.floor(i / 4 / width);
      src.data[i] = x + n + 1;
      src.data[i + 1] = y + n;
      src.data[i + 2] = x + y;
      src.data[i + 3] = x + 9 * y; // includes hidden RGB under transparent pixels
    }
    paint?.(src);
    return { ...ingest(PNG.sync.write(src)), src };
  }
  const run = (grid, refs, opts) => generateSheet(vault, { grid, refs }, opts);
  return { tmp, vault, ingest, image, run };
}

function compareRows(image, { x, y, w, h }, src) {
  assert.deepEqual([w, h], [src.width, src.height]);
  for (let row = 0; row < h; row++) {
    const start = ((y + row) * image.width + x) * 4;
    assert.ok(image.data.subarray(start, start + 4 * w).equals(src.data.subarray(row * w * 4, (row + 1) * w * 4)),
      "RGBA mismatch in row " + row);
  }
}

function makeThumb(vault, { sha256, src }) {
  const file = path.join(vault.thumbsDir, sha256 + "_th_t1_m320.png");
  const { scale, renderedSize: { width, height } } = planAppScale(src, 320);
  const thumb = renderAreaWindow(src, { ...scale, dstW: width, dstH: height });
  const bytes = encodePng(thumb);
  const publish = () => saveCacheBytes(vault, file, bytes, { mtime: 1 });
  return { thumb, file, publish };
}

test("grid capacities, auto breakpoints, tight rows/columns and native centered RGBA", t => {
  assert.deepEqual(SHEET_GRIDS.map(gridDefaultLimit), [12, 4, 12, 16, 25, 12]);
  assert.deepEqual(SHEET_GRIDS.map(gridMaxLimit), [25, 4, 12, 16, 25, 25]);
  const { image, run } = fixture(t);
  const { sha256, src } = image(11, 7);
  for (const [n, grid, size] of [
    [1, "2x2", "1004x1004"], [2, "2x2", "2000x1004"], [4, "2x2", "2000x2000"],
    [5, "3x4", "2000x1004"], [12, "3x4", "2000x2000"], [13, "4x4", "2000x2000"],
    [16, "4x4", "2000x2000"], [17, "5x5", "1998x1600"], [25, "5x5", "1998x1998"],
  ]) {
    const refs = Array(n).fill(sha256);
    const result = run("auto", refs);
    const [sheet] = result.sheets;
    assert.deepEqual([result.mode, result.grid, result.count, sheet.size], ["refs", grid, n, size]);
    assert.deepEqual([sheet.packed, sheet.standalone, sheet.pixelExact, sheet.maxNoteLevel, sheet.fitsLosslessReadFile],
      [false, false, false, "none", true]);
    assert.equal(sheet.slots.at(-1).slot, "#" + String(n).padStart(2, "0"));
    assert.ok(sheet.slots.every(s => s.rendered && s.renderKind === "fit"));
    assert.match(path.basename(sheet.outputPath), SHEET_CROP_RE);
    const pixels = decode(sheet);
    assert.equal(pixels.width + "x" + pixels.height, size);
    if (n === 2) {
      assert.deepEqual(pixel(pixels, 8, 8), [31, 41, 55, 255]);
      assert.deepEqual(pixel(pixels, 995, 27), [107, 114, 128, 255]);
      assert.deepEqual(pixel(pixels, 996, 27), gray);
      compareRows(pixels, { x: 8 + 488, y: 28 + 480, w: 11, h: 7 }, src);
    }
    const [hit] = run(grid, refs).sheets;
    assert.equal(hit.outputPath, sheet.outputPath);
    assert.equal(hit.cached, true);
  }
});

test("non-square fit remains inside 656x470 even next to a native slot", t => {
  const { image, run } = fixture(t);
  const solid = src => src.data.fill(255);
  const [sheet] = run("3x4", [image(657, 471, solid).sha256, image(1, 1).sha256]).sheets;
  const pixels = decode(sheet);
  assert.deepEqual([pixels.width, pixels.height], [1336, 506]);
  assert.deepEqual(pixel(pixels, 330, 497), [255, 255, 255, 255]);
  assert.deepEqual(pixel(pixels, 330, 498), gray);
  assert.deepEqual(pixel(pixels, 664, 100), gray);
});

test("2A: each warm thumb read is single-fd; no thumb creation/touch, no decoding under lock", t => {
  const { vault, image, run } = fixture(t);
  const item = image(563, 315), refs = [item.sha256];
  const { file, publish, thumb } = makeThumb(vault, item);
  const cold = prepareSheet(vault, { grid: "4x4", refs });
  assert.equal(fs.existsSync(vault.thumbsDir), false);
  publish(); // App fill between phases must not change a fit to a thumb.
  const [fit] = cold.render().sheets;
  assert.equal(fit.slots[0].renderKind, "fit");
  const before = sourceFileIdentity(file);
  const { read, write } = PNG.sync;
  const reads = t.mock.method(PNG.sync, "read", buf => {
    assert.equal(fs.existsSync(vault.lockPath), false);
    return read(buf);
  });
  const writes = t.mock.method(PNG.sync, "write", (...args) => {
    assert.equal(fs.existsSync(vault.lockPath), false);
    return write(...args);
  });
  const open = t.mock.method(fs, "openSync");
  const [warm] = run("4x4", refs).sheets;
  assert.notEqual(warm.outputPath, fit.outputPath);
  assert.equal(warm.slots[0].renderKind, "thumb320");
  assert.equal(open.mock.calls.filter(c => c.arguments[0] === file).length, 2);
  assert.equal(open.mock.calls.filter(c => c.arguments[0] === item.blobPath).length, 0);
  assert.equal(sourceFileIdentity(file), before);
  assert.deepEqual(fs.readdirSync(vault.thumbsDir).sort(), [path.basename(file), path.basename(file) + ".sha256"]);
  assert.equal(run("4x4", refs).sheets[0].cached, true);
  assert.deepEqual([reads.mock.callCount(), writes.mock.callCount()], [1, 1]);
  compareRows(decode(warm), { x: 93, y: 28 + Math.floor((470 - thumb.height) / 2), w: 320, h: thumb.height }, thumb);
  assert.equal(run("3x4", refs).sheets[0].slots[0].renderKind, "fit");
  fs.writeFileSync(file + ".sha256", "0".repeat(64));
  assert.equal(run("4x4", refs).sheets[0].outputPath, fit.outputPath);
});

test("2A: disappeared or generation-invalidated thumb reproduces the frozen App sampling grid", t => {
  const { vault, image, run } = fixture(t);
  const item = image(587, 335), refs = [item.sha256];
  const { file, publish } = makeThumb(vault, item);
  publish();
  const [warm] = run("5x5", refs).sheets;
  const expected = fs.readFileSync(warm.outputPath);
  for (const change of ["generation", "missing"]) {
    fs.unlinkSync(warm.outputPath);
    const plan = prepareSheet(vault, { grid: "5x5", refs });
    if (change === "missing") {
      fs.unlinkSync(file);
      fs.unlinkSync(file + ".sha256");
    } else vault.withLock(() => bumpGenerationLocked(vault.root, "thumbGen"));
    const [fallback] = plan.render().sheets;
    assert.equal(fallback.outputPath, warm.outputPath);
    assert.equal(fallback.slots[0].renderKind, "thumb320");
    assert.ok(fs.readFileSync(fallback.outputPath).equals(expected));
  }
  assert.deepEqual(fs.readdirSync(vault.thumbsDir), []);
  const [miss] = run("5x5", refs).sheets;
  assert.equal(miss.slots[0].renderKind, "fit");
  assert.deepEqual(fs.readdirSync(vault.thumbsDir), []);
  publish();
  vault.cacheOptions.maxThumbBytes = 0;
  assert.equal(run("5x5", refs).sheets[0].outputPath, miss.outputPath);
});

test("2A: mismatched dimensions, over-budget PNGs and hardlinks are read-only misses", t => {
  const { vault, tmp, image, run } = fixture(t);
  const item = image(379, 191);
  const { file, publish } = makeThumb(vault, item);
  const check = () => {
    const before = fs.statSync(file, { bigint: true });
    const [sheet] = run("5x5", [item.sha256]).sheets;
    assert.equal(sheet.slots[0].renderKind, "fit");
    assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, before.mtimeNs);
  };
  saveCacheBytes(vault, file, encodePng(item.src));
  check();
  saveCacheBytes(vault, file, Buffer.alloc(524_289));
  check();
  publish();
  const link = path.join(tmp, "shared");
  for (const target of [file, file + ".sha256"]) {
    fs.linkSync(target, link);
    check();
    fs.unlinkSync(link);
  }
  assert.equal(run("5x5", [item.sha256]).sheets[0].slots[0].renderKind, "thumb320");
});

test("horizontal and vertical 1px strips fold into four ordered segments with 2px gaps", t => {
  const { image, run } = fixture(t);
  const a = image(1, 1200), b = image(1200, 1);
  const [sheet] = run("5x5", [a.sha256, b.sha256]).sheets;
  assert.deepEqual(sheet.slots.map(s => s.renderKind), ["fold", "fold"]);
  const canvas = decode(sheet);
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(pixel(canvas, 198 + i * 3, 63), pixel(a.src, 0, i * 300));
    assert.deepEqual(pixel(canvas, 451 + 10, 208 + i * 3), pixel(b.src, i * 300 + 10, 0));
    assert.deepEqual(pixel(canvas, 199 + i * 3, 63), gray);
    assert.deepEqual(pixel(canvas, 200 + i * 3, 63), gray);
  }
});

test("WebP, 16-bit and corrupt originals get labeled placeholders, not poisoned fit hits", t => {
  const { image, ingest, run } = fixture(t);
  const bad = image(), good = image();
  const refs = [ingest(webp).sha256, ingest(png16).sha256, bad.sha256, good.sha256];
  const original = fs.readFileSync(bad.blobPath);
  fs.writeFileSync(bad.blobPath, Buffer.alloc(original.length));
  const [sheet] = run("5x5", refs).sheets;
  assert.deepEqual(sheet.slots.map(s => s.reason), ["WEBP", "16-BIT", "CORRUPT", undefined]);
  assert.deepEqual(sheet.slots.map(s => s.rendered), [false, false, false, true]);
  const canvas = decode(sheet);
  for (const [i, label] of ["WEBP", "16-BIT", "CORRUPT"].entries()) {
    const x = 8 + i * 398 + Math.floor((390 - (label.length * 12 - 2)) / 2);
    for (let j = 0; j < label.length; j++) {
      const start = x + j * 12;
      assert.ok(Array.from({ length: 140 }, (_, k) => pixel(canvas, start + k % 10, 206 + Math.floor(k / 10))[0])
        .includes(75), "missing glyph " + label[j]);
    }
  }
  fs.writeFileSync(bad.blobPath, original);
  const [repaired] = run("5x5", refs).sheets;
  assert.notEqual(repaired.outputPath, sheet.outputPath);
  assert.equal(repaired.slots[2].rendered, true);
});

test("v1 legacy image probes are read-only and fail per slot except in exact packs", t => {
  const { vault, image, run } = fixture(t);
  const a = image(), b = image();
  const index = vault.loadIndexRaw();
  delete index.items[a.sha256].interlace;
  const bytes = JSON.stringify(index);
  fs.writeFileSync(vault.indexPath, bytes);
  const probe = t.mock.method(vault, "verifyBlob");
  assert.equal(run("5x5", [a.sha256]).sheets[0].slots[0].rendered, true);
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(run("pack", [a.sha256, b.sha256]).sheets[0].packed, true);
  assert.equal(fs.readFileSync(vault.indexPath, "utf8"), bytes);
  fs.writeFileSync(a.blobPath, "bad");
  assert.equal(run("5x5", [a.sha256]).sheets[0].slots[0].reason, "CORRUPT");
  assert.throws(() => run("pack", [a.sha256]), { code: "RENDER_FAILED" });
});

test("pack: cross-image 1:1 RGBA, request IDs, size-only headers, duplicate refs and pinned provenance", t => {
  const { vault, image, run } = fixture(t);
  const a = image(), b = image(102, 50);
  const refs = [a.sha256.slice(0, 8).toUpperCase(), b.sha256, a.sha256];
  const protectedPaths = new Set();
  const plan = prepareSheet(vault, { grid: "pack", refs }, { protectedPaths });
  assert.equal(plan.evidenceSources.size, 2);
  for (const item of [a, b]) {
    const pin = plan.evidenceSources.get(item.sha256);
    assert.deepEqual(pin, {
      blobRelPath: vault.blobRelPath(item.sha256, "png"), bytes: fs.statSync(item.blobPath).size,
      sourceIdentity: sourceFileIdentity(item.blobPath),
    });
  }
  const result = plan.render();
  assert.ok(!("evidenceSources" in result));
  const [sheet] = result.sheets;
  assert.deepEqual([result.count, result.sheets.length, result.idMode], [3, 1, "request-v1"]);
  assert.deepEqual([sheet.packed, sheet.standalone, sheet.pixelExact, sheet.fitsLosslessReadFile, sheet.maxNoteLevel],
    [true, false, true, true, "verified-1:1"]);
  assert.deepEqual(protectedPaths, new Set([sheet.outputPath]));
  const canvas = decode(sheet);
  assert.ok(validCache(vault, sheet.outputPath, canvas.width, canvas.height));
  for (const [i, p] of sheet.packedRegions.entries()) {
    const { sha256, src } = [a, b, a][i];
    assert.equal(p.readId, "#" + (i + 1));
    assert.deepEqual([p.sha256, p.ref, p.size, p.noteStatus], [sha256, sha256.slice(0, 12), src.width + "x" + src.height, "none"]);
    assert.equal(p.region.x + p.region.y, 0);
    compareRows(canvas, p.dst, src);
  }
  const { dst } = sheet.packedRegions[0];
  const bar = new PNG({ width: dst.w, height: 19 });
  bar.data.fill(Buffer.from([31, 41, 55, 255]));
  drawText5x7(bar.data, dst.w, 19, 4, 3, "#1", 255, 255, 255, dst.w, 19, 2);
  drawText5x7(bar.data, dst.w, 19, 32, 6, "120x43", 255, 255, 255);
  compareRows(canvas, { ...dst, y: dst.y - 20, h: 19 }, bar);
  assert.equal(run("pack", refs).sheets[0].cached, true);
});

test("pack: WebP is a reading-order barrier, oversized and singleton outputs never use crops", t => {
  const { vault, image, ingest, run } = fixture(t, { maxCrops: 1 });
  const a = image(), b = ingest(webp), c = image(), large = image(2001, 5);
  fs.rmdirSync(vault.cropsDir);
  const protectedPaths = new Set(), prune = t.mock.method(vault, "pruneCrops");
  const result = run("pack", [a.sha256, b.sha256, c.sha256], { protectedPaths });
  assert.deepEqual(result.sheets.map(s => s.readId), ["#1", "#2", "#3"]);
  assert.deepEqual(result.sheets.map(s => s.blobPath), [a.blobPath, b.blobPath, c.blobPath]);
  for (const sheet of result.sheets) {
    assert.ok(sheet.standalone && sheet.cached && sheet.fitsLosslessReadFile && sheet.pixelExact);
    assert.equal(sheet.maxNoteLevel, "verified-1:1");
    assert.equal(sheet.outputPath, undefined);
  }
  const [big] = run("pack", [large.sha256], { protectedPaths }).sheets;
  assert.deepEqual([big.blobPath, big.standalone, big.fitsLosslessReadFile, big.pixelExact, big.maxNoteLevel],
    [large.blobPath, true, false, false, "overview"]);
  assert.equal(prune.mock.callCount(), 0);
  assert.equal(protectedPaths.size, 0);
  assert.equal(fs.existsSync(vault.cropsDir), false);
  assert.deepEqual(resultDiagnostics("sheet", result), { strategy: "sheet" });
});

test("pack: corruption fails closed on cold and previously cached exact sheets, including direct blobs", t => {
  const { vault, image, run } = fixture(t);
  const a = image(), b = image();
  const [prior] = run("pack", [a.sha256, b.sha256]).sheets;
  const bad = fs.readFileSync(b.blobPath);
  bad[bad.length - 1] ^= 1;
  fs.writeFileSync(b.blobPath, bad);
  for (const refs of [[b.sha256, a.sha256], [a.sha256, b.sha256], [b.sha256]]) {
    assert.throws(() => run("pack", refs), { code: "RENDER_FAILED" });
  }
  const name = path.basename(prior.outputPath);
  assert.deepEqual(fs.readdirSync(vault.cropsDir).sort(), [name, name + ".sha256"]);
});

test("pack: maxCrops fails before decoding; one admission charges all new PNGs and digests before publication", t => {
  const { vault, image, ingest, run } = fixture(t, { maxCrops: 1 });
  const a = image().sha256, b = image().sha256, barrier = ingest(webp).sha256;
  const refs = [a, b, barrier, a, b], protectedPaths = new Set();
  const { read, write } = PNG.sync;
  const decoder = t.mock.method(PNG.sync, "read", (...args) => {
    assert.equal(vault._lockDepth, 0);
    return read(...args);
  });
  const encoder = t.mock.method(PNG.sync, "write", (...args) => {
    assert.equal(vault._lockDepth, 0);
    return write(...args);
  });
  const render = () => run("pack", refs, { protectedPaths });
  assert.throws(render, err => err instanceof InvalidParamsError && /maxCrops=1/.test(err.message));
  assert.equal(decoder.mock.callCount(), 0);
  vault.maxCrops = 2;
  const denied = new Error("quota denied");
  const prune = t.mock.method(vault, "pruneCrops", (reserved, opts) => {
    assert.ok(vault._lockDepth);
    assert.equal(opts.touch, false);
    assert.equal(reserved.size, 2);
    assert.deepEqual(reserved, new Set(opts.replacingPaths));
    assert.equal(opts.pendingBytes, encoder.mock.calls.reduce((n, call) => n + call.result.length + 64, 0));
    assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
    throw denied;
  });
  assert.throws(render, err => err === denied);
  assert.equal(prune.mock.callCount(), 1);
  assert.equal(encoder.mock.callCount(), 2);
  assert.equal(protectedPaths.size, 0);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  prune.mock.restore();
  const cold = render();
  assert.deepEqual(cold.sheets.map(s => s.cached), [false, true, false]);
  assert.deepEqual(cold.sheets[2].packedRegions.map(r => r.readId), ["#4", "#5"]);
  assert.equal(protectedPaths.size, 2);
  assert.deepEqual(resultDiagnostics("sheet", { ...cold, sha256: a }), { strategy: "sheet", cached: false });
  assert.deepEqual(resultDiagnostics("sheet", render()), { strategy: "sheet", cached: true });
  assert.equal(encoder.mock.callCount(), 4);
});

test("peer fills win during unlocked rendering without charging or rewriting them", t => {
  const { vault, image } = fixture(t);
  const a = image(), b = image();
  const args = { grid: "pack", refs: [a.sha256, b.sha256] };
  const plan = prepareSheet(vault, args);
  const [peer] = generateSheet(new IrisVault(vault.root), args).sheets;
  const rename = t.mock.method(fs, "renameSync");
  const prune = t.mock.method(vault, "pruneCrops");
  const [result] = plan.render().sheets;
  assert.equal(result.outputPath, peer.outputPath);
  assert.equal(result.cached, true);
  assert.ok(!rename.mock.calls.some(call => call.arguments[1] === peer.outputPath));
  assert.ok(!prune.mock.calls.some(call => call.arguments[1].pendingBytes > 0));
});

test("sheet log projection ignores even explicit refs and counts only managed cache hits", t => {
  const { vault } = fixture(t);
  vault.ensureLayout();
  const ref = "deadcafe";
  const diagnostics = resultDiagnostics("sheet", {
    shortId: ref, sha256: ref.repeat(8),
    sheets: [{ standalone: true, cached: false }, { standalone: false, cached: true }],
  });
  assert.deepEqual(diagnostics, { strategy: "sheet", cached: true });
  recordOperation(vault, "sheet", { ...diagnostics, ref, source: "cli" });
  const { items } = readOperations(vault);
  assert.equal(items.length, 1);
  const [row] = items;
  assert.deepEqual([row.event, row.strategy, row.cached], ["sheet", "sheet", true]);
  assert.ok(!("ref" in row));
  assert.ok(!fs.readFileSync(path.join(vault.logsDir, "iris.jsonl"), "utf8").includes(ref));
});

for (const [change, code] of [["cropGen", "CACHE_BUSY"], ["deleteGen", "IMAGE_NOT_FOUND"], ["source", "IMAGE_NOT_FOUND"]]) {
  test("phase 3 fences publication on unlocked change: " + change, t => {
    const { vault, image, run } = fixture(t);
    const a = image(), b = image(), protectedPaths = new Set();
    const peer = new IrisVault(vault.root, { lockTimeoutMs: 0 });
    const { write } = PNG.sync;
    t.mock.method(PNG.sync, "write", (...args) => {
      const png = write(...args);
      peer.withLock(() => {
        if (change === "source") fs.utimesSync(b.blobPath, 1, 1);
        else bumpGenerationLocked(peer.root, change);
      });
      return png;
    });
    assert.throws(() => run("pack", [a.sha256, b.sha256], { protectedPaths }), { code });
    assert.equal(protectedPaths.size, 0);
    assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  });
}

test("deleteLocked cascades even unrelated generated sheets and orphans, fences warm and standalone plans", t => {
  const { vault, image, run } = fixture(t);
  const a = image(), b = image(), victim = image();
  run("pack", [a.sha256, b.sha256]);
  run("5x5", [a.sha256]);
  const warm = prepareSheet(vault, { refs: [a.sha256], grid: "5x5" });
  const direct = prepareSheet(vault, { refs: [b.sha256], grid: "pack" });
  fs.writeFileSync(path.join(vault.cropsDir, "sheet_sh1_ffffffffffffffff.png.sha256"), "orphan");
  const { noteRev, blobIdentity } = vault.readDeleteTarget(victim.sha256);
  const remove = () => vault.withLock(() => tryThumbLock(vault, () =>
    vault.deleteLocked({ sha256: victim.sha256, expectedRev: noteRev, blobIdentity })));
  if (process.platform === "win32") {
    const alias = path.join(vault.cropsDir, "SHEET_SH1_abcdef0123456789.png");
    fs.writeFileSync(alias, "alias");
    if (fs.existsSync(path.join(vault.cropsDir, "sheet_sh1_abcdef0123456789.png"))) {
      assert.throws(remove, { code: "UNSAFE_VAULT_ENTRY" });
    }
    fs.unlinkSync(alias);
  }
  assert.equal(remove().deleteCommitted, true);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  for (const plan of [warm, direct]) assert.throws(plan.render, { code: "IMAGE_NOT_FOUND" });
});

test("refs accept only hex vault keys, never auto-ingest, and reject ambiguous prefixes", t => {
  const { vault, image, tmp } = fixture(t);
  const a = image().sha256;
  const resolve = t.mock.method(vault, "resolveRef"), probe = t.mock.method(vault, "probeLocalFile");
  for (const refs of [[], [path.join(tmp, "src1.png")], ["./" + a], [" " + a], ["not-hex!"], [a.slice(0, 7)],
    [a + "f"], [false], Array(1), [null], Array(26).fill(a)]) {
    assert.throws(() => generateSheet(vault, { refs }), InvalidParamsError);
  }
  const queries = new SheetQueries();
  for (const key of ["limit", "cursor", "query", "project", "tag", "client", "conversationId",
    "noteStatus", "since", "until", "sortBy", "includeObservations"]) {
    assert.throws(() => queries.prepare({ refs: [a], [key]: false }), InvalidParamsError);
  }
  for (const args of [{ grid: "bad" }, { grid: null }, { grid: "2x2", refs: Array(5).fill(a) },
    { grid: "3x4", limit: 13 }, { limit: 26 }, { limit: 0 }, { limit: 1.2 }, { limit: "1" }, { limit: null },
    { sortBy: "sha256" }, { includeObservations: true }, { cursor: "" }, { cursor: "token", project: "x" }]) {
    assert.throws(() => queries.prepare(args), InvalidParamsError);
  }
  assert.throws(() => generateSheet(vault, { refs: ["f".repeat(64)] }), { code: "IMAGE_NOT_FOUND" });
  const index = vault.loadIndexReadOnly();
  const other = a.slice(0, -1) + (a.endsWith("0") ? "1" : "0");
  index.items[other] = {
    ...index.items[a], sha256: other, blobRelPath: vault.blobRelPath(other, "png"), noteRelPath: vault.noteRelPath(other),
  };
  vault.saveIndex(index);
  assert.throws(() => generateSheet(vault, { refs: [a.slice(0, 12)] }), InvalidParamsError);
  assert.equal(generateSheet(vault, { refs: [a] }).sheets[0].slots[0].ref, a);
  assert.deepEqual([resolve.mock.callCount(), probe.mock.callCount()], [0, 0]);
});

test("browse freezes metadata, uses 12 by default, and explicit cursor grids reset capacity", t => {
  const { vault, image } = fixture(t);
  const queries = new SheetQueries();
  for (let i = 0; i < 17; i++) image(8, 8);
  const run = args => generateSheet(vault, args, { queries });
  const first = run({ grid: "3x4" });
  assert.deepEqual([first.mode, first.count, first.matched, first.sheets[0].size], ["browse", 12, 17, "2000x2000"]);
  assert.ok(first.nextCursor);
  const auto = run({});
  assert.deepEqual([auto.grid, auto.count, auto.sheets[0].outputPath], ["3x4", 12, first.sheets[0].outputPath]);
  const index = vault.loadIndexReadOnly();
  for (const item of Object.values(index.items)) item.userTitle = "changed";
  vault.saveIndex(index);
  const second = run({ cursor: first.nextCursor, grid: "2x2" });
  assert.equal(second.count, 4);
  assert.equal(second.grid, "2x2");
  assert.ok(second.sheets[0].slots.every(s => s.title !== "changed"));
  assert.throws(() => run({ cursor: first.nextCursor }), { code: "CURSOR_EXPIRED" });
  const last = run({ cursor: second.nextCursor });
  assert.deepEqual([last.grid, last.count, last.matched, last.nextCursor], ["2x2", 1, 17, null]);
  assert.equal(new Set([first, second, last].flatMap(r => r.sheets[0].slots.map(s => s.sha256))).size, 17);
  const fresh = run({ query: "changed", limit: 2, grid: "5x5" });
  assert.equal(fresh.sheets[0].slots[0].title, "changed");
  assert.equal(run({ cursor: fresh.nextCursor }).count, 2);
});

test("bounded deep zero-hit slices and EOF advance counters without locks, writes or empty PNGs", t => {
  const { vault, image } = fixture(t);
  image(); image(); image();
  const queries = new SheetQueries({ scan: { maxNotes: 1, maxMs: Infinity } });
  const run = args => generateSheet(vault, args, { queries });
  const lock = t.mock.method(vault, "withLock");
  const png = t.mock.method(PNG.sync, "write");
  const first = run({ query: "absent-token", includeObservations: true });
  assert.ok(first.nextCursor);
  assert.deepEqual(first, { mode: "browse", grid: "auto", count: 0, scanned: 1, sheets: [], nextCursor: first.nextCursor });
  const second = run({ cursor: first.nextCursor, grid: "pack" });
  assert.ok(second.nextCursor);
  assert.deepEqual(second, { mode: "browse", grid: "pack", count: 0, scanned: 2, sheets: [], nextCursor: second.nextCursor });
  const last = run({ cursor: second.nextCursor });
  assert.deepEqual(last, { mode: "browse", grid: "pack", count: 0, matched: 0, scanned: 3, sheets: [], nextCursor: null });
  assert.deepEqual(run({ tag: "absent" }),
    { mode: "browse", grid: "auto", count: 0, matched: 0, sheets: [], nextCursor: null });
  assert.deepEqual([lock.mock.callCount(), png.mock.callCount()], [0, 0]);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
});

test("continuations are exclusive across unlock waits, retryable on failure and private to this vault/query class", t => {
  const { vault, tmp, image } = fixture(t);
  image(); image(); image();
  const queries = new SheetQueries();
  const { nextCursor: cursor } = generateSheet(vault, { grid: "5x5", limit: 1 }, { queries });
  assert.throws(() => new IndexQueries().prepare({ cursor }), { code: "CURSOR_EXPIRED" });
  assert.throws(() => generateSheet(new IrisVault(path.join(tmp, "other")), { cursor }, { queries }), InvalidParamsError);
  const reserved = queries.prepare({ cursor });
  assert.throws(() => queries.prepare({ cursor }), { code: "CURSOR_EXPIRED" });
  queries.release(reserved);
  const page = queries.prepare({ cursor });
  queries.release(reserved); // a late cleanup cannot undo the new lease
  assert.throws(() => queries.prepare({ cursor }), { code: "CURSOR_EXPIRED" });
  assert.deepEqual(page.filters.fields, []);
  const plan = prepareSheet(vault, { cursor }, { queries, page });
  vault.withLock(() => bumpGenerationLocked(vault.root, "cropGen"));
  assert.throws(plan.render, { code: "CACHE_BUSY" });
  const second = generateSheet(vault, { cursor }, { queries });
  assert.equal(second.count, 1);
  assert.ok(second.nextCursor);
  vault.withLock(() => bumpGenerationLocked(vault.root, "deleteGen"));
  assert.throws(() => generateSheet(vault, { cursor: second.nextCursor }, { queries }), { code: "CURSOR_EXPIRED" });
  assert.throws(() => queries.prepare({ cursor: second.nextCursor }), { code: "CURSOR_EXPIRED" });
});

test("sheet cursors expire on TTL, LRU, and bounded snapshot storage", t => {
  const { vault, image } = fixture(t);
  image(); image();
  let now = 0;
  const queries = new SheetQueries({ now: () => now, scan: { maxNotes: 1 } });
  const args = { query: "missing", includeObservations: true };
  const start = () => generateSheet(vault, args, { queries }).nextCursor;
  const oldest = start();
  const newest = Array.from({ length: 5 }, start).at(-1);
  assert.throws(() => queries.prepare({ cursor: oldest }), { code: "CURSOR_EXPIRED" });
  queries.release(queries.prepare({ cursor: newest }));
  now += 600_001;
  assert.throws(() => queries.prepare({ cursor: newest }), { code: "CURSOR_EXPIRED" });
  assert.throws(() => generateSheet(vault, args, { queries: new SheetQueries({ maxBytes: 512 }) }),
    { code: "SNAPSHOT_TOO_LARGE" });
});
