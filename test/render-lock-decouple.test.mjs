import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { bumpGenerationLocked } from "../src/governance.mjs";
import {
  generateCrops, generateOverview, planCropArtifacts, prepareCropRef, saveCacheBytes, validCache,
} from "../src/imaging.mjs";
import { IrisVault } from "../src/vault.mjs";

const a = { x: 0, y: 0, w: 19, h: 8 };
const b = { x: 4, y: 7, w: 23, h: 11 };
const c = { x: 6, y: 8, w: 24, h: 15 };

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-render-lock-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  const vault = new IrisVault(path.resolve(tmp, "vault"), { maxCrops: 10 });
  const peer = new IrisVault(vault.root, { lockTimeoutMs: 0 });
  const file = path.resolve(tmp, "source.png");
  const png = new PNG({ width: 36, height: 500 });
  for (let i = 0; i < png.data.length; i++) png.data[i] = i % 251;
  fs.writeFileSync(file, PNG.sync.write(png));
  const { sha256 } = vault.ingestFile(file);
  const item = vault.resolveRef(sha256, { autoIngest: false });
  const protectedPaths = new Set();
  const crop = boxes => generateCrops(vault, item, { pack: false, boxes, protectedPaths });
  return { vault, peer, item, protectedPaths, crop };
}

// Interleave a second vault instance at actual codec boundaries, without timers
// or a reentrant acquisition of the foreground instance's lock.
function watchCodec(t, vault, { onDecode, onEncode } = {}) {
  const { read, write } = PNG.sync;
  const decode = t.mock.method(PNG.sync, "read", (...args) => {
    assert.equal(fs.existsSync(vault.lockPath), false, "decode under vault lock");
    onDecode?.();
    return read(...args);
  });
  const encode = t.mock.method(PNG.sync, "write", (...args) => {
    assert.equal(fs.existsSync(vault.lockPath), false, "encode under vault lock");
    const bytes = write(...args);
    onEncode?.(bytes, args[0]);
    return bytes;
  });
  return { decode: decode.mock, encode: encode.mock };
}

for (const layout of ["single", "fold", "pages", "crops", "packed"]) {
  test(`${layout}: cold codecs run unlocked, warm batch takes one lock and no codecs`, t => {
    const { vault, item } = fixture(t);
    const { decode, encode } = watchCodec(t, vault);
    const mkdir = t.mock.method(fs, "mkdirSync");
    const locks = () => mkdir.mock.calls.filter(call => call.arguments[0] === vault.lockPath).length;
    const run = () => {
      if (layout === "crops" || layout === "packed") {
        return generateCrops(vault, item, { boxes: [a, b], pack: layout === "packed" }).crops;
      }
      const result = generateOverview(vault, item, { layout, maxSide: 256, ...(layout !== "single" && { overlap: 0 }) });
      assert.equal(result.layout, layout);
      return result.pages ?? [result];
    };
    const count = layout === "pages" || layout === "crops" ? 2 : 1;
    assert.deepEqual(run().map(r => r.cached), Array(count).fill(false));
    assert.equal(locks(), 2);
    assert.deepEqual(run().map(r => r.cached), Array(count).fill(true));
    assert.equal(locks(), 3);
    assert.equal(decode.callCount(), 1);
    assert.equal(encode.callCount(), count);
  });
}

test("direct blob overviews bypass cache reservations and pixel work", t => {
  const { vault, item } = fixture(t);
  const { decode, encode } = watchCodec(t, vault);
  const prune = t.mock.method(vault, "pruneCrops");
  const result = generateOverview(vault, item, { layout: "single", ruler: false, maxSide: 512 });
  assert.equal(result.strategy, "direct-blob");
  assert.equal(result.outputPath, vault.absPath(item.blobRelPath));
  assert.equal(prune.mock.callCount(), 0);
  assert.equal(decode.callCount(), 0);
  assert.equal(encode.callCount(), 0);
});

test("failed preflight unlock stops before decode and reports lock recovery", t => {
  const { vault, crop, protectedPaths } = fixture(t);
  const { decode } = watchCodec(t, vault);
  const remove = fs.rmdirSync;
  const fault = t.mock.method(fs, "rmdirSync", dir => {
    if (dir === vault.lockPath) throw new Error("unlock failed");
    return remove(dir);
  });
  try {
    assert.throws(() => crop([a]), err =>
      err.details?.code === "LOCK_RECOVERY_REQUIRED" && err.details.lockReleased === false);
  } finally {
    fault.mock.restore();
  }
  assert.equal(decode.callCount(), 0);
  assert.equal(protectedPaths.size, 0);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
});

test("a later encode failure does not publish or protect an earlier PNG", t => {
  const { vault, crop, protectedPaths } = fixture(t);
  const failure = new Error("second encoder failed");
  const { encode } = watchCodec(t, vault, {
    onEncode(bytes, image) {
      if (image.width === b.w) throw failure;
    },
  });
  assert.throws(() => crop([a, b]), err => err === failure);
  assert.equal(encode.callCount(), 2);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  assert.equal(protectedPaths.size, 0);
});

for (const [field, code] of [["cropGen", "CACHE_BUSY"], ["deleteGen", "IMAGE_NOT_FOUND"]]) {
  test(`${field} bump during unlocked encoding fences publication and keeps render status`, t => {
    const { vault, peer, item, protectedPaths } = fixture(t);
    const { render } = prepareCropRef(vault, item.sha256, { boxes: [a], protectedPaths });
    const { encode } = watchCodec(t, vault, {
      onEncode: () => peer.withLock(() => bumpGenerationLocked(peer.root, field)),
    });
    assert.throws(render, err => {
      assert.equal(err.details.code, code);
      assert.equal(err.details.sha256, item.sha256);
      assert.equal(err.details.renderCompleted, false);
      assert.equal(err.details.retryBy, "sha256");
      return true;
    });
    assert.equal(encode.callCount(), 1);
    assert.equal(protectedPaths.size, 0);
    assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  });
}

for (const change of ["unchanged", "deleteGen", "missing blob"]) {
  test(`decode failure rechecks source before selecting error: ${change}`, t => {
    const { vault, peer, item, crop } = fixture(t);
    const failure = new Error("codec failed");
    watchCodec(t, vault, {
      onDecode() {
        if (change === "deleteGen") peer.withLock(() => bumpGenerationLocked(peer.root, "deleteGen"));
        if (change === "missing blob") peer.withLock(() => fs.unlinkSync(peer.absPath(item.blobRelPath)));
        throw failure;
      },
    });
    assert.throws(() => crop([a]), err => change === "unchanged" ? err === failure : err.details?.code === "IMAGE_NOT_FOUND");
    assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  });
}

for (const repeat of [false, true]) {
  test(repeat ? "a second eviction aborts before any writes" : "an evicted hit is rendered on one unlocked retry", t => {
    const { vault, peer, crop, protectedPaths } = fixture(t);
    const hits = crop(repeat ? [a, b] : [a]).crops;
    protectedPaths.clear();
    let round = 0;
    const { encode } = watchCodec(t, vault, {
      onEncode() {
        const hit = hits[round++];
        if (round === 2) assert.deepEqual(fs.readdirSync(vault.cropsDir).sort(), repeat
          ? [path.basename(hits[1].outputPath), path.basename(hits[1].outputPath) + ".sha256"] : []);
        if (hit) peer.withLock(() => {
          fs.unlinkSync(hit.outputPath);
          fs.unlinkSync(hit.outputPath + ".sha256");
        });
      },
    });
    if (repeat) {
      assert.throws(() => crop([a, b, c]), err => err.details?.code === "CACHE_BUSY" && err.details.retryable === true);
      assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
      assert.equal(protectedPaths.size, 0);
    } else {
      const { crops } = crop([a, c]);
      assert.deepEqual(crops.map(r => r.cached), [false, false]);
      assert.deepEqual(protectedPaths, new Set(crops.map(r => r.outputPath)));
      for (const { outputPath, region } of crops) assert.ok(validCache(vault, outputPath, region.w, region.h));
    }
    assert.equal(encode.callCount(), 2);
  });
}

test("a peer-populated miss is reused without overwriting or charging it again", t => {
  const { vault, peer, item, crop } = fixture(t);
  const [first] = planCropArtifacts(item, { boxes: [a] });
  const file = path.join(vault.cropsDir, first.name);
  const rename = t.mock.method(fs, "renameSync");
  const prune = t.mock.method(vault, "pruneCrops");
  let pending;
  const { encode } = watchCodec(t, vault, {
    onEncode(bytes, image) {
      if (image.width === a.w) peer.withLock(() => assert.ok(saveCacheBytes(peer, file, bytes)));
      else pending = bytes.length + 64;
    },
  });
  const { crops } = crop([a, a, b]);
  assert.equal(encode.callCount(), 2);
  assert.deepEqual(crops.map(r => r.cached), [true, true, false]);
  assert.equal(rename.mock.calls.filter(call => call.arguments[1] === file).length, 1);
  assert.ok(validCache(vault, file, a.w, a.h));
  const admissions = prune.mock.calls.map(call => call.arguments[1]).filter(o => o.pendingBytes !== undefined);
  assert.deepEqual(admissions, [{ touch: false, pendingBytes: pending, replacingPaths: [crops[2].outputPath] }]);
});

test("byte admission charges each unique PNG and digest before publishing anything", t => {
  const { vault, crop, protectedPaths } = fixture(t);
  const { decode, encode } = watchCodec(t, vault);
  const prune = vault.pruneCrops.bind(vault);
  const denied = new Error("byte quota");
  t.mock.method(vault, "pruneCrops", (reserved, opts) => {
    if (opts.pendingBytes === undefined) return prune(reserved, opts);
    assert.ok(fs.existsSync(vault.lockPath));
    assert.equal(reserved.size, 2);
    assert.equal(opts.touch, false);
    assert.equal(opts.pendingBytes, encode.calls.reduce((sum, call) => sum + call.result.length + 64, 0));
    assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
    throw denied;
  });
  assert.throws(() => crop([a, b, a]), err => err === denied);
  assert.equal(decode.callCount(), 1);
  assert.equal(encode.callCount(), 2);
  assert.equal(protectedPaths.size, 0);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
});
