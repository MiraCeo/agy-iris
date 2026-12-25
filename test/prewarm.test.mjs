import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import jpeg from "jpeg-js";
import { beginUpload, commitUpload, writeChunk } from "../src/app-upload.mjs";
import { resolveConfig } from "../src/config.mjs";
import { consumption } from "../src/consumption.mjs";
import { MAX_DECODE_FILE_BYTES, pixelOpsReason } from "../src/headers.mjs";
import { encodePng, generateCrops, generateOverview, validCache } from "../src/imaging.mjs";
import { PrewarmSession } from "../src/prewarm.mjs";
import { IrisVault } from "../src/vault.mjs";

const selection = ({ sha256 }, region = null) => ({ sha256, region });
const pixel = { x: 0, y: 0, w: 1, h: 1 };
const roi = { x: 8, y: 4, w: 1900, h: 900 };

function image(width, height, format = "png") {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const y = Math.floor(i / width), x = i % width;
    data[i * 4] = x;
    data[i * 4 + 1] = y;
    data[i * 4 + 2] = x + y;
    data[i * 4 + 3] = x % 13 ? 255 : 0;
  }
  const src = { width, height, data };
  return format === "png" ? encodePng(src) : jpeg.encode(src, 85).data;
}

// Include the exact files, bytes, inodes and timestamps, not just the
// public projection: a rewrite of an unchanged note is a mutation too.
function snapshot(root, exclude) {
  return Object.fromEntries(fs.readdirSync(root).flatMap(name => {
    const file = path.join(root, name);
    if (file === exclude) return [];
    const s = fs.lstatSync(file, { bigint: true });
    return [[name, s.isDirectory() ? snapshot(file, exclude)
      : [s.ino, s.mtimeNs, s.ctimeNs, createHash("sha256").update(fs.readFileSync(file)).digest("hex")]]];
  }));
}

function fixture(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-prewarm-")));
  const options = {
    home: dir, env: {}, vaultDir: path.join(dir, "vault"), legacyDir: path.join(dir, "legacy"),
    configPath: path.join(dir, "prefs", "config.json"), pluginDir: path.join(dir, "plugin"),
  };
  for (const [key, value] of Object.entries({
    AGY_IRIS_PREWARM: "1", AGY_IRIS_OVERVIEW_MAX_SIDE: "512", AGY_IRIS_MAX_CROPS: "120",
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const config = resolveConfig(options);
  const vault = new IrisVault(config.root);
  const session = new PrewarmSession(), paneId = randomUUID();
  t.after(() => {
    session.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  let revision = 0;
  function replace(...items) {
    session.replace({ config, options, state: { retired: false } }, { paneId, revision: ++revision, items });
    return session.whenIdle();
  }
  const jobs = [], post = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, "postMessage", function(job, ...rest) {
    if (job.jobType === "prewarm") jobs.push({
      thread: this.threadId, id: job.jobId, next: job.next, names: job.artifacts?.map(a => a.name),
      locked: fs.existsSync(vault.lockPath) || fs.existsSync(config.configPath + ".lock"),
      published: fs.readdirSync(vault.cropsDir).filter(name => name.endsWith(".png")),
    });
    return post.call(this, job, ...rest);
  });
  function ingest(bytes) {
    const input = path.join(dir, "input");
    fs.writeFileSync(input, bytes);
    return vault.ingestFile(input, { conversationId: "A", project: "fixture" });
  }
  return { dir, vault, jobs, replace, ingest, config };
}

for (const format of ["png", "jpeg"]) {
  test(`pre-warm ${format}: auto single, fold and 1900×900 ROI match cold foreground output byte-for-byte`, async t => {
    const { dir, vault, jobs, replace, ingest } = fixture(t);
    const control = new IrisVault(path.join(dir, "foreground"));
    function pair(w, h) {
      const item = ingest(image(w, h, format));
      return [item, control.resolveRef(item.blobPath)];
    }
    const [large, single] = pair(2010, 1024), [strip, fold] = pair(41, 2533);
    vault.appendNote(large.sha256, { level: "overview", content: "retained observation" });
    const items = [selection(large), selection(strip), selection(large, roi)];
    const before = snapshot(vault.root, vault.cropsDir);
    const watermark = () => consumption.query(vault.physicalKey, "A", items);
    const initial = watermark();
    await replace(...items);
    assert.deepEqual(snapshot(vault.root, vault.cropsDir), before);
    assert.deepEqual(watermark(), initial);
    assert.equal(jobs.length, 4);
    assert.equal(jobs.some(job => job.locked), false);
    assert.equal(new Set(jobs.map(job => job.thread)).size, 1);
    const tiles = jobs.find(job => job.names?.length === 2);
    const steps = jobs.filter(job => job.id === tiles.id);
    assert.deepEqual(steps.map(job => job.next), [undefined, 1]); // one decode, one continuation
    assert.ok(steps[1].published.includes(tiles.names[0]));
    assert.ok(!steps[1].published.includes(tiles.names[1]));

    const expected = [generateOverview(control, single), generateOverview(control, fold),
      ...generateCrops(control, single, { boxes: [roi] }).crops];
    assert.deepEqual(expected.slice(0, 2).map(a => a.layout), ["single", "fold"]);
    assert.match(expected[0].outputPath, /_m512_r1\.png$/);
    assert.match(expected[1].outputPath, /_m512_o120_a_k\d\.png$/);
    assert.deepEqual(expected.slice(2).map(a => a.region), [
      { ...roi, w: 980 }, { ...roi, x: 928, w: 980 },
    ]);
    assert.deepEqual(fs.readdirSync(vault.cropsDir).sort(), fs.readdirSync(control.cropsDir).sort());
    for (const { outputPath, cached } of expected) {
      assert.equal(cached, false);
      const file = path.join(vault.cropsDir, path.basename(outputPath));
      assert.ok(fs.statSync(file).mtimeMs <= Date.now() - 5000);
      for (const suffix of ["", ".sha256"]) {
        assert.deepEqual(fs.readFileSync(file + suffix), fs.readFileSync(outputPath + suffix));
      }
    }
    const row = vault.resolveRef(large.sha256);
    assert.ok(generateOverview(vault, row).cached);
    assert.ok(generateOverview(vault, vault.resolveRef(strip.sha256)).cached);
    assert.ok(generateCrops(vault, row, { boxes: [roi] }).crops.every(c => c.cached));
  });
}

test("direct-read size and verified notes skip whole images but not explicit 1:1 selections", async t => {
  const { vault, jobs, replace, ingest } = fixture(t);
  const small = ingest(image(2000, 9)), large = ingest(image(2001, 9));
  vault.appendNote(large.sha256, { level: "verified-1:1", content: "confirmed", region: pixel });
  await replace(selection(small), selection(large));
  assert.equal(jobs.length, 0);
  await replace(selection(small, pixel), selection(large, pixel));
  assert.equal(jobs.length, 2);
  for (const { sha256 } of [small, large]) {
    assert.ok(validCache(vault, path.join(vault.cropsDir, sha256 + "_c_v4_0_0_1x1.png"), 1, 1));
  }
});

test("valid hits never refresh timestamps; missing or corrupt sidecars regenerate only the bad tile", async t => {
  const { vault, jobs, replace, ingest } = fixture(t);
  const item = ingest(image(1910, 8));
  const region = { ...roi, h: 3 };
  const { crops } = generateCrops(vault, vault.resolveRef(item.sha256), { boxes: [region] });
  for (const { outputPath } of crops) fs.utimesSync(outputPath, 100, 100);
  const files = snapshot(vault.cropsDir);
  await replace(selection(item, region));
  assert.deepEqual(snapshot(vault.cropsDir), files);
  assert.equal(jobs.length, 0);
  const [{ outputPath: safe }, { outputPath: damaged }] = crops;
  const original = fs.readFileSync(damaged);
  for (const corrupt of [false, true]) {
    await replace();
    if (corrupt) fs.writeFileSync(damaged + ".sha256", "0".repeat(64));
    else fs.unlinkSync(damaged + ".sha256");
    await replace(selection(item, region));
    assert.deepEqual(jobs.at(-1).names, [path.basename(damaged)]);
    assert.ok(validCache(vault, damaged, 980, 3));
    assert.deepEqual(fs.readFileSync(damaged), original);
    const now = snapshot(vault.cropsDir);
    for (const key of [path.basename(safe), path.basename(safe) + ".sha256"]) assert.deepEqual(now[key], files[key]);
  }
  assert.equal(jobs.length, 2);
});

test("WebP, GIF, BMP, Adam7, non-8-bit and over-budget metadata never enter the worker", async t => {
  const { vault, jobs, replace, ingest } = fixture(t);
  const webp = Buffer.from("5249464612000000574542505650384c050000002f0000000000", "hex");
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  const bmp = Buffer.from("424d3a000000000000003600000028000000010000000100000001001800".padEnd(116, "0"), "hex");
  const adam7 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAFoEvQfAAAACklEQVR4AWMAAQAABQABNtCI3QAAAABJRU5ErkJggg==", "base64");
  // Header-only eligibility fixtures: none of these payloads should be decoded.
  const sixteen = image(1, 1);
  sixteen[24] = 16;
  const huge = image(1, 1);
  huge.writeUInt32BE(64_000_001, 16);
  const photo = image(2, 2, "jpeg");
  const sof = photo.indexOf(Buffer.from([0xff, 0xc0]));
  photo.writeUInt16BE(8000, sof + 5);
  photo.writeUInt16BE(8000, sof + 7);
  const items = [webp, gif, bmp, adam7, sixteen, huge, photo].map(ingest);
  assert.deepEqual(items.map(i => i.pixelOpsReason), [
    "UNSUPPORTED_FORMAT", "UNSUPPORTED_FORMAT", "UNSUPPORTED_FORMAT", "PNG_INTERLACED",
    "UNSUPPORTED_BIT_DEPTH", "PIXEL_LIMIT", "JPEG_DECODER_MEMORY_LIMIT",
  ]);
  // Model a >100 MiB v1 projection without allocating a 100 MiB test blob.
  const big = ingest(image(2001, 1));
  const index = vault.loadIndexRaw(), note = JSON.parse(fs.readFileSync(big.notePath));
  index.items[big.sha256].bytes = note.image.bytes = MAX_DECODE_FILE_BYTES + 1;
  fs.writeFileSync(vault.indexPath, JSON.stringify(index));
  fs.writeFileSync(big.notePath, JSON.stringify(note));
  assert.equal(pixelOpsReason(vault.loadIndexRaw().items[big.sha256]), "FILE_SIZE_LIMIT");
  items.push(big);
  await replace(...items.map(item => selection(item)));
  await replace(...items.map(item => selection(item, pixel)));
  assert.deepEqual(jobs, []);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
});

test("pending recovery, vault locks, malformed notes and active uploads are never repaired or touched", async t => {
  const { vault, jobs, replace, ingest } = fixture(t);
  const item = ingest(image(2001, 9));
  async function skip() {
    const before = snapshot(vault.root);
    await replace(selection(item), selection(item, pixel));
    await replace();
    assert.deepEqual(snapshot(vault.root), before);
    assert.deepEqual(jobs, []);
  }
  const pending = path.join(vault.pendingDir, item.sha256 + ".json");
  fs.writeFileSync(pending, "{");
  await skip();
  fs.unlinkSync(pending);
  fs.mkdirSync(vault.lockPath);
  await skip();
  fs.rmdirSync(vault.lockPath);
  const note = fs.readFileSync(item.notePath);
  fs.writeFileSync(item.notePath, "{");
  await skip();
  fs.writeFileSync(item.notePath, note);
  beginUpload(vault, { bytes: 123, originalName: "next.png", via: "app-drop" }, "A");
  await skip();
});

test("pre-warming a just-committed upload leaves its retained receipt and source history intact", async t => {
  const { vault, jobs, replace } = fixture(t);
  const bytes = image(2010, 11);
  const { uploadId } = beginUpload(vault, { bytes: bytes.length, originalName: "new.png", via: "app-paste" }, "A");
  writeChunk(vault, { uploadId, offset: 0, base64: bytes.toString("base64"),
    chunkSha256: createHash("sha256").update(bytes).digest("hex") });
  const receipt = commitUpload(vault, { uploadId }, "A");
  const before = snapshot(vault.root, vault.cropsDir);
  const open = t.mock.method(fs, "openSync");
  await replace(selection(receipt));
  assert.ok(!open.mock.calls.some(({ arguments: [file] }) => file === receipt.blobPath), "CAS bytes read on main thread");
  open.mock.restore();
  assert.equal(jobs.length, 1);
  assert.deepEqual(snapshot(vault.root, vault.cropsDir), before);
  assert.deepEqual(commitUpload(vault, { uploadId }, "A"), receipt);
  assert.ok(generateOverview(vault, vault.resolveRef(receipt.sha256)).cached);
});

test("a full cache skips pre-warm even when the foreground output is old enough for eviction", async t => {
  const { vault, jobs, replace, ingest } = fixture(t);
  const item = ingest(image(2001, 9));
  const { outputPath } = generateOverview(vault, vault.resolveRef(item.sha256));
  fs.utimesSync(outputPath, 100, 100);
  const before = snapshot(vault.cropsDir);
  process.env.AGY_IRIS_MAX_CROPS = "1";
  await replace(selection(item, pixel));
  assert.deepEqual(jobs, []);
  assert.deepEqual(snapshot(vault.cropsDir), before);
});

test("the worker verifies same-size CAS corruption and does not retry a failed subscription", async t => {
  const { vault, jobs, replace, ingest } = fixture(t);
  const bytes = image(2001, 9), item = ingest(bytes);
  const broken = Buffer.from(bytes);
  broken[broken.length - 1] ^= 1;
  fs.writeFileSync(item.blobPath, broken);
  await replace(selection(item));
  assert.equal(jobs.length, 1);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  fs.writeFileSync(item.blobPath, bytes);
  await replace(selection(item));
  assert.equal(jobs.length, 1);
  await replace();
  await replace(selection(item));
  assert.equal(jobs.length, 2);
  assert.ok(generateOverview(vault, vault.resolveRef(item.sha256)).cached);
});

test("AGY_IRIS_PREWARM=0 is a no-op even with eligible items; foreground rendering still works", async t => {
  const { vault, jobs, replace, ingest, config } = fixture(t);
  const item = ingest(image(2001, 9));
  const before = snapshot(vault.root);
  process.env.AGY_IRIS_PREWARM = "0";
  await replace(selection(item), selection(item, pixel));
  assert.deepEqual(snapshot(vault.root), before);
  assert.deepEqual(jobs, []);
  assert.equal(fs.existsSync(path.dirname(config.configPath)), false);
  assert.equal(generateOverview(vault, vault.resolveRef(item.sha256)).cached, false);
});
