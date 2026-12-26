import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { inflateSync } from "node:zlib";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { getAppImage, modelViewFor, nativePreviewEligible, probeAppImage } from "../src/app-images.mjs";
import { encodePng, generateOverview, planOverviewArtifact, renderOverviewPixels } from "../src/imaging.mjs";
import { IrisVault } from "../src/vault.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iris-app-images-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const vault = new IrisVault(path.join(dir, "vault"));
  const source = path.join(dir, "input");
  function ingest(bytes) {
    fs.writeFileSync(source, bytes);
    return vault.ingestFile(source);
  }
  const get = (item, tier = "thumb", options = {}) => getAppImage(vault, { sha256: item.sha256, tier, ...options });
  const thumb = item => path.join(vault.thumbsDir, item.sha256 + "_th_t1_m320.png");
  return { dir, vault, ingest, get, thumb };
}

function png(width, height, fill = 255) {
  const image = new PNG({ width, height });
  image.data.fill(fill);
  return PNG.sync.write(image);
}

const decode = result => Buffer.from(result.base64, "base64");

test("one on-demand worker coalesces cold thumbnails, serves other jobs serially and exits on the 30 s idle timer", async t => {
  const { vault, ingest, get } = fixture(t);
  const a = ingest(png(1280, 41)), b = ingest(png(32, 20));
  const workers = [];
  let messages = 0, expire;
  const observe = worker => {
    workers.push(worker);
    worker.on("message", () => messages++);
  };
  process.on("worker", observe);
  t.after(() => process.off("worker", observe));
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    if (ms === 30_000) expire = callback;
    return schedule(callback, ms, ...args);
  });
  assert.equal(workers.length, 0);
  const pending = Promise.all([get(a), get(a), get(a, "thumb", { maxBytes: 11 }), get(b, "preview")]);
  assert.equal(fs.existsSync(vault.lockPath), false);
  const [first, second, partial] = await pending;
  assert.deepEqual(second, first);
  assert.deepEqual(decode(partial), decode(first).subarray(0, 11));
  assert.equal(workers.length, 1);
  assert.equal(messages, 2);
  const exit = once(workers[0], "exit");
  expire();
  await exit;
  assert.equal(workers[0].threadId, -1);
  assert.deepEqual(await get(a), first);
  assert.equal(workers.length, 1, "cache hit after idle shutdown must not start a worker");

  // A job arriving between terminate() and exit belongs to the next worker.
  const preview = await get(b, "preview");
  const retiring = once(workers[1], "exit");
  expire();
  const queued = get(b, "preview");
  await retiring;
  assert.deepEqual(await queued, preview);
  assert.equal(workers.length, 3);
  const finalExit = once(workers[2], "exit");
  expire();
  await finalExit;
});

test("legacy v1 header verification and cold decoding share one worker; no main-thread blob reads or projection rewrites", async t => {
  const { vault, ingest, get } = fixture(t);
  const source = ingest(png(641, 15));
  const index = vault.loadIndexRaw();
  const legacy = index.items[source.sha256];
  for (const key of ["exifOrientation", "bitDepth", "interlace"]) delete legacy[key];
  const snapshot = JSON.stringify(index);
  fs.writeFileSync(vault.indexPath, snapshot);

  const jobs = [], post = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, "postMessage", function(job) {
    jobs.push({ thread: this.threadId, probe: !!job.probe });
    return post.call(this, job);
  });
  t.mock.method(IrisVault.prototype, "verifyBlob", () => assert.fail("synchronous verifyBlob on main thread"));
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (file, ...rest) => {
    assert.notEqual(file, source.blobPath, "synchronous CAS open on main thread");
    return open(file, ...rest);
  });
  const [header, first, second] = await Promise.all([probeAppImage(vault, legacy), get(source), get(source)]);
  assert.equal(header.interlace, 0);
  assert.equal(header.bitDepth, 8);
  assert.equal(first.exifOrientation, 1);
  assert.deepEqual(first, second);
  assert.deepEqual(jobs.map(job => job.probe), [true, false]);
  assert.equal(new Set(jobs.map(job => job.thread)).size, 1);
  assert.equal(fs.readFileSync(vault.indexPath, "utf8"), snapshot);
  assert.equal(fs.existsSync(vault.lockPath), false);
  await assert.rejects(probeAppImage(vault, { ...legacy, width: 642 }), { code: "IMAGE_CORRUPT" });
});

test("continuation chunks are bound to the canonical vault and the current original's file identity", async t => {
  const a = fixture(t), b = fixture(t);
  for (const [tier, bytes] of [["preview", png(12, 32)], ["model", png(2040, 20)]]) {
    const first = a.ingest(bytes), second = b.ingest(bytes);
    const { nextOffset } = await a.get(first, tier, { maxBytes: 9 });
    const corrupted = Buffer.from(bytes);
    corrupted[corrupted.length - 1] ^= 1;
    for (const [fixture, source] of [[b, second], [a, first]]) {
      fs.writeFileSync(source.blobPath, corrupted);
      fs.utimesSync(source.blobPath, 1, 1);
      await assert.rejects(fixture.get(source, tier, { offset: nextOffset }), { code: "IMAGE_CORRUPT" });
      fs.writeFileSync(source.blobPath, bytes);
    }
  }
});

test("thumb PNG is ruler-free Paeth with a filename-bound digest; swapped cache pairs are regenerated", async t => {
  const { vault, ingest, get, thumb } = fixture(t);
  const a = ingest(png(641, 3, 80)), b = ingest(png(641, 3, 210));
  const result = await get(a);
  assert.deepEqual(result.renderedSize, { width: 320, height: 2 });
  assert.deepEqual(result.scale, { p: 320, q: 641 });
  assert.equal(result.mimeType, "image/png");
  const bytes = decode(result);
  assert.deepEqual(bytes, fs.readFileSync(thumb(a)));
  const digest = createHash("sha256").update(path.basename(thumb(a))).update("\0").update(bytes).digest("hex");
  assert.equal(fs.readFileSync(thumb(a) + ".sha256", "utf8"), digest);
  const idat = bytes.indexOf("IDAT");
  assert.equal(inflateSync(bytes.subarray(idat + 4, idat + 4 + bytes.readUInt32BE(idat - 4)))[0], 4);
  await get(b);
  for (const suffix of ["", ".sha256"]) fs.copyFileSync(thumb(b) + suffix, thumb(a) + suffix);
  assert.deepEqual(await get(a), result);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
});

test("independent thumbnail LRU accounts for both file count and bytes, without evicting model crops", async t => {
  const { vault, ingest, get, thumb } = fixture(t);
  for (const key of ["AGY_IRIS_MAX_THUMBS", "AGY_IRIS_MAX_THUMB_BYTES"]) {
    const old = process.env[key];
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  process.env.AGY_IRIS_MAX_THUMBS = "2";
  process.env.AGY_IRIS_MAX_THUMB_BYTES = "134217728";
  const [a, b, c] = [1, 2, 3].map(n => ingest(png(11, 15, n)));
  const crop = path.join(vault.cropsDir, a.sha256 + "_c_v4_x0_y0_w1_h1.png");
  fs.writeFileSync(crop, "untouched");
  await get(a);
  await get(b);
  const bBytes = fs.statSync(thumb(b)).size + 64;
  fs.utimesSync(thumb(a), 1, 1);
  fs.utimesSync(thumb(b), 2, 2);
  await get(a); // refresh A so B is evicted
  assert.ok(fs.statSync(thumb(a)).mtimeMs > fs.statSync(thumb(b)).mtimeMs);
  const cold = await get(c);
  assert.ok(fs.existsSync(thumb(a)) && fs.existsSync(thumb(c)));
  assert.ok(!fs.existsSync(thumb(b)) && !fs.existsSync(thumb(b) + ".sha256"));
  // A hot hit may refresh its own mtime but never scans or prunes the directory.
  process.env.AGY_IRIS_MAX_THUMB_BYTES = String(bBytes);
  const lock = path.join(vault.thumbsDir, ".cache.lock");
  const mkdir = t.mock.method(fs, "mkdirSync");
  const scan = t.mock.method(fs, "readdirSync");
  assert.deepEqual(await get(c), cold);
  assert.ok(!mkdir.mock.calls.some(call => call.arguments[0] === lock));
  assert.ok(!scan.mock.calls.some(call => call.arguments[0] === vault.thumbsDir));
  for (const item of [a, c]) {
    assert.ok(fs.existsSync(thumb(item)) && fs.existsSync(thumb(item) + ".sha256"));
  }
  await get(b); // Only a cold publication enforces the new one-pair byte budget.
  assert.ok(mkdir.mock.calls.some(call => call.arguments[0] === lock));
  assert.ok(scan.mock.calls.some(call => call.arguments[0] === vault.thumbsDir));
  assert.deepEqual(fs.readdirSync(vault.thumbsDir).sort(), [path.basename(thumb(b)), path.basename(thumb(b)) + ".sha256"]);
  process.env.AGY_IRIS_MAX_THUMB_BYTES = "1";
  assert.equal((await get(a)).eof, true);
  assert.deepEqual(fs.readdirSync(vault.thumbsDir), []);
  assert.equal(fs.readFileSync(crop, "utf8"), "untouched");
});

test("preview preserves raw EXIF coordinates and exact scale; region is strict 1:1, bounded and memory-only", async t => {
  const { vault, ingest, get } = fixture(t);
  const bytes = jpeg.encode({ width: 2100, height: 9, data: Buffer.alloc(2100 * 9 * 4, 255) }).data;
  const app1 = Buffer.from("ffe1002245786966000049492a0008000000010012010300010000000600000000000000", "hex");
  const item = ingest(Buffer.concat([bytes.subarray(0, 2), app1, bytes.subarray(2)]));
  const preview = await get(item, "preview");
  assert.equal(preview.exifOrientation, 6);
  assert.deepEqual(preview.scale, { p: 20, q: 21 });
  assert.deepEqual(preview.renderedSize, { width: 2000, height: 9 });
  assert.equal(PNG.sync.read(decode(preview)).width, 2000);
  const source = new PNG({ width: 7, height: 9 });
  source.data.set([10, 20, 30, 255], source.data.length - 4);
  const pixel = ingest(PNG.sync.write(source));
  const region = { x: 6, y: 8, w: 1, h: 1 };
  const crop = await get(pixel, "region", { region });
  assert.deepEqual(crop.region, region);
  assert.deepEqual(crop.scale, { p: 1, q: 1 });
  assert.deepEqual([...PNG.sync.read(decode(crop)).data], [10, 20, 30, 255]);
  for (const bad of [undefined, { ...region, x: -1 }, { ...region, y: 9 }, { ...region, w: 1801 }]) {
    await assert.rejects(get(item, "region", { region: bad }), { code: "INVALID_PARAMS" });
  }
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  assert.equal(fs.existsSync(vault.thumbsDir), false);
});

test("large transformed PNG and CAS originals reassemble from bounded chunks without duplicate Base64", async t => {
  const { ingest, get } = fixture(t);
  const noisy = new PNG({ width: 400, height: 400 });
  noisy.data = randomBytes(noisy.data.length);
  const bytes = PNG.sync.write(noisy);
  const item = ingest(bytes);
  for (const tier of ["original", "preview"]) {
    const first = await get(item, tier);
    assert.equal(first.bytes, 512 * 1024);
    assert.equal(first.eof, false);
    assert.ok(Buffer.byteLength(JSON.stringify(first)) < 768 * 1024);
    const last = await get(item, tier, { offset: first.nextOffset });
    assert.ok(last.eof);
    assert.equal(last.nextOffset, first.totalBytes);
    const combined = Buffer.concat([decode(first), decode(last)]);
    if (tier === "original") assert.deepEqual(combined, bytes);
    else assert.deepEqual(PNG.sync.read(combined).data, noisy.data);
    for (const bad of [{ offset: -1 }, { offset: first.totalBytes + 1 }, { maxBytes: 0 }, { maxBytes: 524289 }]) {
      await assert.rejects(get(item, tier, bad), { code: "INVALID_PARAMS" });
    }
  }
});

test("model direct plans describe a 1:1 original without an overview artifact", async t => {
  const { vault, ingest, get } = fixture(t);
  const item = ingest(png(13, 7));
  const mid = ingest(png(1000, 800));
  const row = vault.loadIndexRaw().items[item.sha256];
  const direct = planOverviewArtifact(row, { ruler: false });
  assert.equal(direct.plan.directBlob, true);
  const expectedModelView = {
    strategy: "direct", layout: "single", ruler: false, strips: 1,
    renderedSize: { width: 13, height: 7 }, scale: { p: 1, q: 1 },
    maxNoteLevel: "verified-1:1", pixelExact: true, cached: false, pixelOpsSupported: true,
  };
  assert.deepEqual(modelViewFor(row, direct), expectedModelView);
  t.mock.method(vault, "withLock", () => assert.fail("direct model view took the vault lock"));
  const post = t.mock.method(Worker.prototype, "postMessage");
  assert.deepEqual(await get(item, "model"), {
    sha256: item.sha256, tier: "model", mimeType: "image/png",
    renderedSize: { width: 13, height: 7 }, scale: { p: 1, q: 1 }, exifOrientation: 1,
    totalBytes: 0, bytes: 0, offset: 0, nextOffset: 0, eof: true, base64: "",
    modelView: expectedModelView,
  });
  await assert.rejects(get(item, "model", { offset: 1 }), { code: "INVALID_PARAMS" });
  assert.equal(post.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  // Lowering AGY_IRIS_OVERVIEW_MAX_SIDE must not override fitsDirect(<=2000) direct routing.
  const previous = process.env.AGY_IRIS_OVERVIEW_MAX_SIDE;
  process.env.AGY_IRIS_OVERVIEW_MAX_SIDE = "512";
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_IRIS_OVERVIEW_MAX_SIDE;
    else process.env.AGY_IRIS_OVERVIEW_MAX_SIDE = previous;
  });
  const midRes = await get(mid, "model");
  assert.equal(midRes.modelView.strategy, "direct");
  assert.equal(midRes.modelView.pixelExact, true);
  assert.equal(midRes.totalBytes, 0);
  assert.equal(post.mock.callCount(), 0);
});

test("model single and fold chunks match the ruled overview byte-for-byte without publishing it", async t => {
  const { vault, ingest, get } = fixture(t);
  const previous = process.env.AGY_IRIS_OVERVIEW_MAX_SIDE;
  process.env.AGY_IRIS_OVERVIEW_MAX_SIDE = "512";
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_IRIS_OVERVIEW_MAX_SIDE;
    else process.env.AGY_IRIS_OVERVIEW_MAX_SIDE = previous;
  });
  const cases = [
    { width: 2040, height: 1020, layout: "single", scale: { p: 1, q: 1 } },
    { width: 41, height: 2051, layout: "fold", scale: { p: 1, q: 1 } },
  ].map(({ width, height, ...expected }) => {
    const src = new PNG({ width, height });
    src.data = randomBytes(src.data.length);
    const { sha256 } = ingest(PNG.sync.write(src));
    return { src, sha256, ...expected };
  });
  const index = fs.readFileSync(vault.indexPath, "utf8");
  const items = JSON.parse(index).items;
  t.mock.method(vault, "withLock", () => assert.fail("model took the vault lock"));
  const post = t.mock.method(Worker.prototype, "postMessage");
  for (const { src, sha256, layout, scale } of cases) {
    const item = items[sha256];
    const artifact = planOverviewArtifact(item);
    const expected = encodePng(renderOverviewPixels(src, artifact));
    const renderedSize = { width: artifact.width, height: artifact.height };
    const first = await get(item, "model", { maxBytes: 23 });
    const job = post.mock.calls.at(-1).arguments[0];
    assert.equal(job.tier, "model");
    assert.deepEqual(job.artifact, artifact);
    assert.deepEqual(first, {
      sha256, tier: "model", mimeType: "image/png", renderedSize, scale, exifOrientation: 1,
      totalBytes: expected.length, bytes: 23, offset: 0, nextOffset: 23, eof: false,
      base64: expected.subarray(0, 23).toString("base64"),
      modelView: {
        strategy: layout, layout, scaleStrategy: artifact.plan.strategy, ruler: true,
        strips: layout === "fold" ? artifact.plan.strips.length : 1, renderedSize, scale,
        maxNoteLevel: "overview", pixelExact: false, cached: false, pixelOpsSupported: true,
      },
    });
    const last = await get(item, "model", { offset: first.nextOffset });
    assert.deepEqual(last.modelView, first.modelView);
    assert.equal(last.eof, true);
    assert.equal(last.nextOffset, expected.length);
    assert.deepEqual(Buffer.concat([decode(first), decode(last)]), expected);
    await assert.rejects(get(item, "model", { offset: expected.length + 1 }), { code: "INVALID_PARAMS" });
    await assert.rejects(get(item, "model", { region: { x: 0, y: 0, w: 1, h: 1 } }), { code: "INVALID_PARAMS" });
  }
  assert.equal(fs.readFileSync(vault.indexPath, "utf8"), index);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  assert.equal(fs.existsSync(vault.thumbsDir), false);
});

test("model cache reads are bounded, recheck the original and never repair or refresh crops", async t => {
  const { vault, ingest, get } = fixture(t);
  const item = ingest(png(2040, 1200));
  const { outputPath } = generateOverview(vault, vault.resolveRef(item.sha256));
  const pngBytes = fs.readFileSync(outputPath);
  const sidecar = outputPath + ".sha256";
  const validSidecar = fs.readFileSync(sidecar, "utf8");
  fs.utimesSync(outputPath, 1, 1);
  const mtime = fs.statSync(outputPath).mtimeMs;
  const index = fs.readFileSync(vault.indexPath, "utf8");
  t.mock.method(vault, "withLock", () => assert.fail("model took the vault lock"));
  const post = t.mock.method(Worker.prototype, "postMessage");
  const head = await get(item, "model", { maxBytes: 11 });
  assert.equal(head.modelView.strategy, "single");
  assert.equal(head.modelView.ruler, true);
  assert.equal(head.modelView.cached, true);
  assert.equal(head.totalBytes, pngBytes.length);
  const tail = await get(item, "model", { offset: head.nextOffset });
  assert.deepEqual(tail.modelView, head.modelView);
  assert.deepEqual(Buffer.concat([decode(head), decode(tail)]), pngBytes);
  assert.equal(tail.eof, true);
  const end = await get(item, "model", { offset: pngBytes.length });
  assert.deepEqual([end.bytes, end.eof, end.base64], [0, true, ""]);
  await assert.rejects(get(item, "model", { offset: pngBytes.length + 1 }), { code: "INVALID_PARAMS" });
  const read = fs.readFileSync;
  const race = t.mock.method(fs, "readFileSync", (file, ...args) => {
    const result = read(file, ...args);
    if (file === sidecar) fs.utimesSync(item.blobPath, 1, 1);
    return result;
  });
  await assert.rejects(get(item, "model"), { code: "IMAGE_NOT_FOUND" });
  race.mock.restore();
  assert.equal(post.mock.callCount(), 0, "a cache hit must not dispatch a render");

  fs.writeFileSync(sidecar, "0".repeat(64));
  const cold = await get(item, "model");
  assert.deepEqual(cold.modelView, { ...head.modelView, cached: false });
  assert.deepEqual(decode(cold), pngBytes);
  assert.equal(post.mock.callCount(), 1);
  assert.equal(fs.readFileSync(sidecar, "utf8"), "0".repeat(64));
  assert.equal(fs.statSync(outputPath).mtimeMs, mtime);
  assert.equal(fs.readFileSync(vault.indexPath, "utf8"), index);

  // Restore valid sidecar, then verify transient FS contention falls back to worker
  // and bit-flipped CAS originals are still rejected on a valid cache hit.
  fs.writeFileSync(sidecar, validSidecar);
  const openSync = fs.openSync;
  let injected = false;
  const busyOpen = t.mock.method(fs, "openSync", (p, ...args) => {
    if (!injected && p === outputPath) {
      injected = true;
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    return openSync(p, ...args);
  });
  const fallback = await get(item, "model");
  busyOpen.mock.restore();
  assert.equal(fallback.modelView.cached, false);
  assert.deepEqual(decode(fallback), pngBytes);

  const blob = fs.readFileSync(item.blobPath);
  const flipped = Buffer.from(blob);
  flipped[flipped.length - 1] ^= 1;
  fs.writeFileSync(item.blobPath, flipped);
  await assert.rejects(get(item, "model"), { code: "IMAGE_CORRUPT" });
});

test("fallback eligibility is limited to small WebP / GIF / BMP / Adam7 and never implies pixel operations", async t => {
  const { vault, ingest, get } = fixture(t);
  const webp = Buffer.from("5249464612000000574542505650384c050000002f0000000000", "hex");
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  const adam7 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAFoEvQfAAAACklEQVR4AWMAAQAABQABNtCI3QAAAABJRU5ErkJggg==", "base64");
  const png16 = PNG.sync.write({ width: 1, height: 1, data: Buffer.alloc(8) }, { bitDepth: 16 });
  for (const bytes of [webp, gif, adam7, png16]) {
    const item = ingest(bytes);
    const index = vault.loadIndexRaw();
    const info = index.items[item.sha256];
    assert.equal(nativePreviewEligible(info), bytes !== png16);
    assert.equal(nativePreviewEligible({ ...info, bytes: 4194305 }), false);
    assert.equal(nativePreviewEligible({ ...info, width: 4001, height: 2000 }), false);
    assert.deepEqual(decode(await get(item, "original")), bytes);
    await assert.rejects(get(item, "preview"), { code: "IMAGE_UNSUPPORTED" });
    if (bytes === adam7) {
      delete info.interlace; // An older v1 row requires a probe to establish browser eligibility.
      fs.writeFileSync(vault.indexPath, JSON.stringify(index));
    }
    const renderedSize = { width: 1, height: 1 };
    assert.deepEqual(await get(item, "model"), {
      sha256: item.sha256, tier: "model", mimeType: info.mimeType, renderedSize,
      scale: { p: 1, q: 1 }, exifOrientation: 1,
      totalBytes: 0, bytes: 0, offset: 0, nextOffset: 0, eof: true, base64: "",
      modelView: {
        strategy: "unsupported", layout: "unsupported", ruler: false, strips: 0, renderedSize,
        maxNoteLevel: "overview", pixelExact: false, cached: false,
        pixelOpsSupported: false, browserPreviewEligible: bytes !== png16,
      },
    });
    if (bytes === adam7) assert.equal(fs.readFileSync(vault.indexPath, "utf8"), JSON.stringify(index));
  }
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  const limit = { bytes: 4194304, width: 4000, height: 2000 };
  assert.equal(nativePreviewEligible({ ...limit, format: "bmp" }), true);
  assert.equal(nativePreviewEligible({ ...limit, format: "png", interlace: 0 }), false);
});

test("image requests reject path/prefix fallback, linked cache directories and same-size CAS corruption", async t => {
  const { vault, dir, ingest, get } = fixture(t);
  const bytes = png(11, 12);
  const item = ingest(bytes);
  for (const sha256 of [item.blobPath, item.sha256.slice(0, 12)]) {
    await assert.rejects(get({ sha256 }), { code: "INVALID_PARAMS" });
  }
  const outside = path.join(dir, "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, vault.thumbsDir, "junction");
  await assert.rejects(get(item), /Unsafe vault node/);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(vault.thumbsDir);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(item.blobPath, bytes);
  for (const tier of ["thumb", "preview", "original"]) {
    await assert.rejects(get(item, tier), { code: "IMAGE_CORRUPT" });
  }
});

test("P2-R05: cancel a full cold queue before dispatch; a late running reply cannot consume the next request", async t => {
  const { vault, ingest } = fixture(t);
  const { sha256 } = ingest(png(43, 27));
  const jobs = [], post = Worker.prototype.postMessage;
  let thread, expire;
  t.mock.method(Worker.prototype, "postMessage", function(job) {
    thread = this;
    jobs.push([this.threadId, job.tier]);
    return post.call(this, job);
  });
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    if (ms === 30_000) expire = callback;
    return schedule(callback, ms, ...args);
  });
  const preview = signal => getAppImage(vault, { sha256, tier: "preview" }, signal);
  const controllers = Array.from({ length: 100 }, () => new AbortController());
  const aborted = controllers.map(c => assert.rejects(preview(c.signal), { name: "AbortError" }));
  const overflow = assert.rejects(preview(), { code: "IMAGE_BUSY" });
  // First post is already running. No worker messages can arrive on this
  // event-loop turn, so 99 queued jobs must be removed synchronously.
  const id = thread.threadId;
  for (const c of controllers) c.abort();
  const region = { x: 1, y: 2, w: 3, h: 4 };
  const survivor = getAppImage(vault, { sha256, tier: "region", region });
  await Promise.all([overflow, ...aborted]);
  const result = PNG.sync.read(decode(await survivor));
  assert.deepEqual([result.width, result.height], [3, 4]);
  assert.deepEqual(jobs, [[id, "preview"], [id, "region"]]);
  const exit = once(thread, "exit");
  expire();
  await exit;
  assert.equal(thread.threadId, -1);
});

test("P2-R05: coalesced jobs survive one cancellation but not the last, including a legacy probe", async t => {
  const { vault, ingest, get, thumb } = fixture(t);
  const a = ingest(png(170, 110)), b = ingest(png(220, 120));
  const jobs = [], post = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, "postMessage", function(job) {
    jobs.push([job.expected.sha256, job.probe ? "probe" : job.tier]);
    return post.call(this, job);
  });
  const busy = get(a, "preview");
  const thumbnail = (item, signal) => getAppImage(vault, { sha256: item.sha256, tier: "thumb" }, signal);
  const [one, two, three, four] = Array.from({ length: 4 }, () => new AbortController());
  const cancelled = [
    thumbnail(a, one.signal), thumbnail(b, two.signal), thumbnail(b, three.signal),
    probeAppImage(vault, vault.loadIndexRaw().items[b.sha256], four.signal),
  ].map(job => assert.rejects(job, { name: "AbortError" }));
  const survivor = thumbnail(a, new AbortController().signal);
  await Promise.resolve(); // let the thumbnail cache misses enter the queue
  for (const c of [one, two, three, four]) c.abort();
  await Promise.all([busy, survivor, ...cancelled]);
  assert.deepEqual(jobs, [[a.sha256, "preview"], [a.sha256, "thumb"]]);
  assert.ok(fs.existsSync(thumb(a)));
  assert.ok(!fs.existsSync(thumb(b)));
  // An already cancelled client neither opens the index nor poisons a retry.
  const reads = t.mock.method(vault, "loadIndexRaw");
  await assert.rejects(thumbnail(b, three.signal), { name: "AbortError" });
  assert.equal(reads.mock.callCount(), 0);
  await get(b);
  assert.ok(fs.existsSync(thumb(b)));
});
