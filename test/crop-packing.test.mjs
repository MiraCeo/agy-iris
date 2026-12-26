import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { PNG } from "pngjs";
import { cacheDigest, cropRgba, generateCrops, planCropArtifacts } from "../src/imaging.mjs";
import { sourceFileIdentity } from "../src/shared.mjs";
import { InvalidParamsError, IrisVault } from "../src/vault.mjs";

function fixture(t, width, height, maxCrops = 10) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-crop-pack-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  const vault = new IrisVault(path.resolve(tmp, "vault"), { maxCrops });
  const src = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      src.data[i] = x & 255;
      src.data[i + 1] = y & 255;
      src.data[i + 2] = (x >> 8) + 16 * (y >> 8);
      src.data[i + 3] = (x + 3 * y) & 255; // Include hidden RGB under zero alpha.
    }
  }
  const file = path.resolve(tmp, "source.png");
  fs.writeFileSync(file, PNG.sync.write(src));
  return { vault, src, item: vault.resolveRef(file) };
}

function assertPixels(src, crop) {
  const image = PNG.sync.read(fs.readFileSync(crop.outputPath));
  assert.equal(crop.size, `${image.width}x${image.height}`);
  assert.ok(Math.max(image.width, image.height) <= 2000);
  assert.equal(crop.fitsReadFileSize, true);
  assert.equal(crop.fitsLosslessReadFile, true);
  const regions = crop.packedRegions ?? [{ region: crop.region, dst: { x: 0, y: 0, w: image.width, h: image.height } }];
  for (const { region, dst } of regions) {
    assert.deepEqual([dst.w, dst.h], [region.w, region.h]);
    const expected = cropRgba(src, region.x, region.y, region.w, region.h);
    const actual = cropRgba(image, dst.x, dst.y, dst.w, dst.h);
    assert.deepEqual(actual.data, expected.data);
  }
}

test("default packing preserves duplicate boxes, hashes pixel layout only and refreshes labels on hits", t => {
  const { vault, item, src } = fixture(t, 160, 90);
  const box = { x: 11, y: 7, w: 85, h: 38 };
  const boxes = [{ ...box, label: "first" }, { x: -2, y: 5, w: 14, h: 20 }, { ...box, label: "again" }];
  const plan = planCropArtifacts(item, { boxes });
  assert.deepEqual(plan, planCropArtifacts(item, { boxes, pack: true }));
  assert.deepEqual(structuredClone(plan), plan);
  assert.equal(plan.length, 1);
  const [{ kind, name, width, height, placements }] = plan;
  assert.equal(kind, "packed-crop");
  const hash = createHash("sha256").update(JSON.stringify({
    v: "pk1", w: width, h: height,
    p: placements.map(({ slot, region, dst }) => [slot, region.x, region.y, region.w, region.h, dst.x, dst.y]),
  })).digest("hex").slice(0, 16);
  assert.equal(name, `${item.sha256}_pk_v4_${hash}.png`);
  assert.deepEqual(placements.map(p => p.slot), ["#1", "#2", "#3"]);
  assert.deepEqual(placements.map(p => p.label), ["first", "again", null]);
  assert.deepEqual(placements.map(p => p.region), [box, box, { x: 0, y: 5, w: 12, h: 20 }]);
  for (const p of placements) assert.equal(p.slotY + 20, p.dst.y);

  const result = generateCrops(vault, item, { boxes });
  const outputPath = path.join(vault.cropsDir, name);
  assert.deepEqual(result, {
    sha256: item.sha256, shortId: item.sha256.slice(0, 12), originalSize: "160x90",
    count: 1, regionCount: 3, packed: true,
    crops: [{
      packed: true, pixelExact: true, size: `${width}x${height}`, fitsReadFileSize: true,
      fitsLosslessReadFile: true, outputPath, cached: false,
      packedRegions: placements.map(({ slot, region, dst, label }) => ({ slot, region, dst, ...(label && { label }) })),
    }],
  });
  assertPixels(src, result.crops[0]);
  const renamed = boxes.map((b, i) => ({ ...b, label: "new-" + i }));
  const hit = generateCrops(vault, item, { boxes: renamed }).crops[0];
  assert.equal(hit.cached, true);
  assert.equal(hit.outputPath, outputPath);
  assert.deepEqual(hit.packedRegions.map(p => p.label), ["new-0", "new-2", "new-1"]);
});

test("grid packing checks quota by unique output files without relaxing tile limits or pack validation", t => {
  const { vault, item, src } = fixture(t, 120, 60, 2);
  const grid = { cols: 3, rows: 2, overlap: 1 };
  const { count, regionCount, crops } = generateCrops(vault, item, { grid });
  assert.deepEqual([count, regionCount], [1, 6]);
  assert.deepEqual(crops[0].packedRegions.map(p => p.label).sort(),
    ["grid_r1c1", "grid_r1c2", "grid_r1c3", "grid_r2c1", "grid_r2c2", "grid_r2c3"]);
  assertPixels(src, crops[0]);
  const boxes = crops[0].packedRegions.map(p => p.region);
  assert.equal(planCropArtifacts(item, { boxes }, 2).length, 1);
  assert.throws(() => generateCrops(vault, item, { grid, pack: false }), /6 unique files, exceeding vault maxCrops=2/);
  assert.throws(() => planCropArtifacts(item, { grid: { cols: 8, rows: 5 } }), /32 tiles/);
  for (const pack of [null, 0, "true", {}]) {
    assert.throws(() => planCropArtifacts(item, { grid, pack }), err =>
      err instanceof InvalidParamsError && err.message === "pack must be a boolean");
  }
});

test("repeated packed pages count once against quota, but distinct source coordinates break reuse", () => {
  const item = { sha256: "a".repeat(64), format: "png", width: 1000, height: 1000, bitDepth: 8, interlace: 0, bytes: 512 };
  const boxes = Array.from({ length: 4 }, (_, i) => ({ x: 0, y: 0, w: 998, h: 1000, label: String(i) }));
  const pages = planCropArtifacts(item, { boxes }, 1);
  assert.equal(pages.length, 2);
  assert.equal(pages[0].name, pages[1].name);
  assert.deepEqual(pages.flatMap(page => page.placements.map(p => p.label)), ["0", "1", "2", "3"]);
  boxes[3].x = 1;
  assert.throws(() => planCropArtifacts(item, { boxes }, 1), /2 unique files, exceeding vault maxCrops=1/);
});

test("auto-tiling a 500x3600 strip packs overlapping native rows into one lossless PNG", t => {
  const { vault, item, src } = fixture(t, 500, 3600, 1);
  const boxes = [{ x: 0, y: 0, w: 500, h: 3600, label: "strip" }];
  const result = generateCrops(vault, item, { boxes });
  assert.deepEqual([result.count, result.regionCount], [1, 3]);
  const [crop] = result.crops;
  assert.equal(crop.size, "1508x1260");
  assert.deepEqual(crop.packedRegions.map(p => p.region.y), [0, 1180, 2360]);
  assert.deepEqual(crop.packedRegions.map(p => p.label), ["strip_r1c1", "strip_r2c1", "strip_r3c1"]);
  assertPixels(src, crop);
});

test("pack:false and single boxes preserve native crop files, legacy receipts and unique-path quota", t => {
  const { vault, item, src } = fixture(t, 80, 40, 2);
  const a = { x: 0, y: 4, w: 20, h: 12 }, b = { x: 7, y: 2, w: 50, h: 32 };
  const single = generateCrops(vault, item, { boxes: [a] });
  assert.equal(single.regionCount, 1);
  assert.equal("packed" in single, false);
  assert.deepEqual(single.crops, [{
    label: null, region: a, size: "20x12", fitsReadFileSize: true, fitsLosslessReadFile: true,
    cached: false, outputPath: path.join(vault.cropsDir, `${item.sha256}_c_v4_0_4_20x12.png`),
  }]);
  const boxes = [b, { ...a, label: "reuse" }, a, { ...b, label: "repeat" }];
  const result = generateCrops(vault, item, { boxes, pack: false });
  assert.deepEqual([result.count, result.regionCount], [4, 4]);
  assert.equal("packed" in result, false);
  assert.deepEqual(result.crops.map(c => c.cached), [false, true, true, true]);
  assert.deepEqual(result.crops.map(c => c.region), [b, a, a, b]);
  assert.deepEqual(result.crops.map(c => c.label), [null, "reuse", null, "repeat"]);
  for (const crop of result.crops) {
    assert.match(crop.outputPath, /_c_v4_/);
    assertPixels(src, crop);
  }
});

test("oversized headers bypass packing, lone page loses its header, and worker prewarms mixed artifacts", async t => {
  const { vault, item, src } = fixture(t, 100, 2000);
  const tiny = { x: 8, y: 20, w: 64, h: 12 };
  const tall = { x: 0, y: 0, w: 100, h: 2000 };
  const pair = planCropArtifacts(item, { boxes: [tiny, tall], autoTile: false });
  assert.deepEqual(pair.map(p => p.kind), ["crop", "crop"]);
  assert.equal(pair[0].name, `${item.sha256}_c_v4_8_20_64x12.png`);
  assert.equal(pair[0].height, 12);

  const opts = { boxes: [tiny, tall, { ...tiny, x: 20 }], autoTile: false };
  const artifacts = planCropArtifacts(item, opts);
  assert.deepEqual(artifacts.map(a => a.kind), ["packed-crop", "crop"]);
  const result = generateCrops(vault, item, opts);
  assert.deepEqual([result.count, result.regionCount, result.packed], [2, 3, true]);
  assert.deepEqual(result.crops[1].region, tall);
  const worker = new Worker(new URL("../src/image-worker.mjs", import.meta.url));
  t.after(() => worker.terminate());
  const file = vault.absPath(item.blobRelPath);
  const job = { jobType: "prewarm", jobId: 1, workerGeneration: 1 };
  for (const [index, artifact] of artifacts.entries()) {
    const reply = once(worker, "message", { signal: AbortSignal.timeout(10_000) });
    worker.postMessage(index ? { ...job, next: index } : {
      ...job, root: vault.root, file, expected: item, source: sourceFileIdentity(file, item.bytes), artifacts,
    });
    const [message] = await reply;
    assert.equal(message.error, undefined);
    assert.equal(message.index, index);
    const bytes = fs.readFileSync(result.crops[index].outputPath);
    assert.deepEqual(Buffer.from(message.chunk), bytes);
    assert.equal(message.digest, cacheDigest(artifact.name, bytes));
    assertPixels(src, result.crops[index]);
  }
});
