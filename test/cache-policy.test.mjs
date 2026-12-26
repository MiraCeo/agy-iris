import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { PNG } from "pngjs";
import { cachePolicyBlock } from "../app/governance.mjs";
import { setLocale } from "../app/i18n.mjs";
import { getAppImage } from "../src/app-images.mjs";
import {
  CROP_GRACE_MS, DEFAULT_MAX_CROP_BYTES, MANAGED_CROP_RE, resolveCachePolicy, SHEET_CROP_RE, tryThumbLock,
} from "../src/cache-maintenance.mjs";
import { parseArgs } from "../src/cli.mjs";
import { bumpGenerationLocked } from "../src/governance.mjs";
import { cacheDigest, generateCrops } from "../src/imaging.mjs";
import { InvalidVaultEntryError } from "../src/shared.mjs";
import { IrisVault } from "../src/vault.mjs";
import { dom } from "./app-fixture.mjs";

const sha = "a".repeat(64);

function fixture(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iris-policy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const vault = new IrisVault(path.join(dir, "vault"), { maxCrops: 10, maxCropBytes: 160, ...opts });
  vault.ensureLayout();
  function pair(suffix, time) {
    const file = path.join(vault.cropsDir, sha + suffix);
    fs.writeFileSync(file, Buffer.alloc(16));
    fs.writeFileSync(file + ".sha256", "0".repeat(64));
    fs.utimesSync(file, time, time);
    return file;
  }
  return { dir, vault, pair };
}

test("crop bytes: positive safe limits, independent precedence and request forwarding", t => {
  const defaults = { limit: 268_435_456, source: "default" };
  assert.equal(DEFAULT_MAX_CROP_BYTES, defaults.limit);
  assert.deepEqual(resolveCachePolicy({}, {}).cropBytes, defaults);
  const env = { AGY_IRIS_MAX_CROP_BYTES: " 4096 " };
  assert.deepEqual(resolveCachePolicy({}, env).cropBytes, { limit: 4096, source: "env" });
  assert.deepEqual(resolveCachePolicy({ maxCropBytes: 1 }, env).cropBytes, { limit: 1, source: "explicit" });
  for (const invalid of [0, -1, "3.5", "", true, "bad", Infinity, 2 ** 53]) {
    assert.deepEqual(resolveCachePolicy({ maxCropBytes: invalid }, env).cropBytes, { limit: 4096, source: "env" });
    assert.deepEqual(resolveCachePolicy({}, { AGY_IRIS_MAX_CROP_BYTES: invalid }).cropBytes, defaults);
  }
  const { vault } = fixture(t);
  assert.equal(IrisVault.forRequest(vault.root, { maxCropBytes: 17 }).maxCropBytes, 17);
});

test("only canonical packed, crop, overview and sheet PNG names are managed", () => {
  for (const suffix of ["_pk_v4_Ab_12.png", "_ov_v3_a.png", "_c_v4_x0_y0.png"]) {
    assert.match(sha + suffix, MANAGED_CROP_RE);
    assert.doesNotMatch(sha + suffix, SHEET_CROP_RE);
  }
  for (const suffix of ["_pk_v4_.png", "_pk_vX_x.png", "_pk_v4_bad-name.png", "_pk_v4_x.png.sha256", "_p_v4_x.png"]) {
    assert.doesNotMatch(sha + suffix, MANAGED_CROP_RE);
  }
  assert.doesNotMatch(sha.toUpperCase() + "_pk_v4_x.png", MANAGED_CROP_RE);
  for (const pattern of [SHEET_CROP_RE, MANAGED_CROP_RE]) {
    assert.match("sheet_sh1_0123456789abcdef.png", pattern);
    assert.match("sheet_sh12_abcdef0123456789.png", pattern);
    for (const name of ["sheet_sh_0123456789abcdef.png", "sheet_sh1_0123456789abcde.png",
      "sheet_sh1_0123456789abcdef0.png", "sheet_sh1_0123456789abcdeF.png", "SHEET_SH1_0123456789abcdef.png",
      "sheet_sh1_0123456789abcdeg.png", "sheet_sh1_0123456789abcdef.png.sha256"]) {
      assert.doesNotMatch(name, pattern);
    }
  }
});

test("delete preflights sheet links and case aliases, then clears all sheet versions only in crops", t => {
  const { vault, dir, pair } = fixture(t);
  const source = path.join(dir, "input.png");
  fs.writeFileSync(source, PNG.sync.write(new PNG({ width: 8, height: 8 })));
  const { sha256, blobPath } = vault.ingestFile(source);
  const { noteRev, blobIdentity } = vault.readDeleteTarget(sha256);
  const remove = () => vault.withLock(() => tryThumbLock(vault, () =>
    vault.deleteLocked({ sha256, expectedRev: noteRev, blobIdentity })));
  const name = "sheet_sh1_0123456789abcdef.png";
  const png = path.join(vault.cropsDir, name);
  const orphan = path.join(vault.cropsDir, "sheet_sh2_abcdef0123456789.png.sha256");
  const untouched = [pair("_pk_v4_other.png", 1), png + ".bak", path.join(vault.directory(vault.thumbsDir, true), name)];
  for (const file of [png, png + ".sha256", orphan, ...untouched.slice(1)]) fs.writeFileSync(file, "fixture");
  const link = path.join(dir, "shared");
  fs.linkSync(orphan, link);
  assert.throws(remove, { code: "UNSAFE_VAULT_ENTRY" });
  assert.ok(fs.existsSync(png) && fs.existsSync(blobPath));
  fs.unlinkSync(link);

  for (const suffix of ["", ".SHA256"]) {
    const variant = path.join(vault.cropsDir, "SHEET_SH1_fedcba9876543210.png" + suffix);
    fs.writeFileSync(variant, "alias");
    if (fs.existsSync(path.join(vault.cropsDir, path.basename(variant).toLowerCase()))) {
      assert.throws(remove, { code: "UNSAFE_VAULT_ENTRY" });
      assert.ok(fs.existsSync(variant) && fs.existsSync(png) && fs.existsSync(blobPath));
      fs.unlinkSync(variant);
    } else untouched.push(variant);
  }
  assert.equal(remove().deleteCommitted, true);
  for (const file of [png, png + ".sha256", orphan]) assert.equal(fs.existsSync(file), false);
  for (const file of untouched) assert.ok(fs.existsSync(file));
});

test("crop CLI preserves omitted pack and accepts mutually exclusive boolean flags", () => {
  const crop = (...args) => parseArgs(["crop", sha, "--grid", "2x2", ...args]).flags;
  assert.equal(Object.hasOwn(crop(), "pack"), false);
  assert.equal(crop("--pack").pack, true);
  assert.equal(crop("--no-pack").pack, false);
  assert.throws(() => crop("--pack", "--no-pack"), /conflicting option/);
});

test("crop byte LRU charges sidecars and pending bytes, removing only the oldest pairs", t => {
  const { vault, pair } = fixture(t);
  const newest = pair("_c_v4_new.png", 3);
  const oldest = pair("_pk_v4_old.png", 1);
  const middle = pair("_ov_v4_mid.png", 2);
  // Three 16 B PNGs fit; three 80 B pairs do not. Two pairs fit exactly.
  assert.equal(vault.pruneCrops(), 1);
  for (const suffix of ["", ".sha256"]) {
    assert.ok(!fs.existsSync(oldest + suffix));
    assert.ok(fs.existsSync(middle + suffix));
  }
  for (const pendingBytes of [-1, NaN, Infinity, "invalid"]) {
    assert.equal(vault.pruneCrops(new Set(), { pendingBytes }), 0);
  }
  assert.equal(vault.pruneCrops(new Set(), { pendingBytes: 1 }), 1);
  assert.deepEqual(fs.readdirSync(vault.cropsDir).sort(), [path.basename(newest), path.basename(newest) + ".sha256"]);
});

test("grace-protected bytes block the whole reservation before even an orphan can be unlinked", t => {
  const { vault, pair } = fixture(t);
  const planned = pair("_ov_v4_keep.png", 1);
  pair("_c_v4_old.png", 2);
  pair("_pk_v4_recent.png", new Date());
  fs.writeFileSync(path.join(vault.cropsDir, sha + "_c_v4_missing.png.sha256"), "orphan");
  const before = fs.readdirSync(vault.cropsDir).sort();
  assert.throws(() => vault.pruneCrops(new Set([planned]), { pendingBytes: 1, touch: false }), {
    details: { code: "CACHE_BUSY", retryAfterMs: CROP_GRACE_MS },
  });
  assert.deepEqual(fs.readdirSync(vault.cropsDir).sort(), before);
  assert.equal(fs.statSync(planned).mtimeMs, 1000);
});

test("a foreground batch alone can exceed a tiny byte cap after all eligible evictions", t => {
  const { vault, pair } = fixture(t, { maxCropBytes: 1 });
  const keep = pair("_pk_v4_keep.png", 1);
  pair("_ov_v4_old.png", 2);
  pair("_c_v4_other.png", 3);
  assert.equal(vault.pruneCrops(new Set([keep]), { pendingBytes: 100 }), 2);
  assert.ok(fs.statSync(keep).mtimeMs > 1000);
  assert.equal(vault.pruneCrops(new Set([keep])), 0);
  assert.equal(vault.canPrewarm(), false);
});

test("prewarm reserves both halves without eviction; shared sidecars do not consume the budget", t => {
  const { vault, pair, dir } = fixture(t, { lockTimeoutMs: 0 });
  assert.equal(vault.canPrewarm({ bytes: 161 }), false);
  const file = pair("_pk_v4_old.png", 1);
  assert.equal(vault.canPrewarm({ bytes: 80 }), true);
  assert.equal(vault.canPrewarm({ bytes: 81 }), false);
  assert.equal(vault.canPrewarm({ requireSlot: false, bytes: 81 }), true);
  const artifact = { name: sha + "_c_v4_cold.png", width: 1, height: 1 };
  assert.deepEqual(vault.publishCold(artifact, Buffer.alloc(17), undefined, () => true),
    { published: false, reason: "CACHE_BUSY" });
  assert.ok(fs.existsSync(file));
  fs.linkSync(file + ".sha256", path.join(dir, "shared"));
  assert.equal(vault.canPrewarm({ bytes: 144 }), true);
  assert.equal(vault.canPrewarm({ bytes: 145 }), false);
});

async function thumbnail(t) {
  const { vault, dir } = fixture(t, { maxThumbs: 1, maxThumbBytes: 524288 });
  const source = path.join(dir, "input.png");
  fs.writeFileSync(source, PNG.sync.write(new PNG({ width: 16, height: 12 })));
  const { sha256, blobPath } = vault.ingestFile(source);
  const get = () => getAppImage(vault, { sha256, tier: "thumb" });
  const file = path.join(vault.thumbsDir, sha256 + "_th_t1_m320.png");
  const cold = await get();
  assert.deepEqual(Buffer.from(cold.base64, "base64"), fs.readFileSync(file));
  return { vault, get, file, cold, blobPath };
}

test("hot thumb uses one PNG fd, never tries the existing lock or scans thumbs, and touches only stale hits", async t => {
  const { vault, get, file, cold } = await thumbnail(t);
  const lock = path.join(vault.thumbsDir, ".cache.lock");
  fs.mkdirSync(lock);
  const mkdir = t.mock.method(fs, "mkdirSync");
  const scan = t.mock.method(fs, "readdirSync");
  const open = t.mock.method(fs, "openSync");
  const setTimes = fs.utimesSync;
  const touch = t.mock.method(fs, "utimesSync");
  const post = t.mock.method(Worker.prototype, "postMessage");
  const recent = new Date(Date.now() - 10_000);
  setTimes(file, recent, recent);
  const originalTime = fs.statSync(file, { bigint: true }).mtimeNs;
  assert.deepEqual(await get(), cold);
  assert.equal(touch.mock.callCount(), 0);
  assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, originalTime);
  setTimes(file, 1, 1);
  const start = Date.now();
  assert.deepEqual(await get(), cold);
  assert.equal(touch.mock.callCount(), 1);
  const opens = open.mock.calls.filter(call => call.arguments[0] === file);
  assert.equal(opens.length, 2);
  const [update] = touch.mock.calls;
  const [target, atime, mtime] = update.arguments;
  assert.equal(target, file);
  assert.ok(atime === mtime && mtime instanceof Date && mtime.getTime() >= start && mtime.getTime() <= Date.now());
  assert.ifError(update.error);
  assert.ok(Math.abs(fs.statSync(file).mtimeMs - mtime.getTime()) < 1);
  assert.ok(!mkdir.mock.calls.some(call => call.arguments[0] === lock));
  assert.ok(!scan.mock.calls.some(call => call.arguments[0] === vault.thumbsDir));
  assert.equal(post.mock.callCount(), 0);
  assert.ok(fs.statSync(lock).isDirectory());
});

test("a replacement between thumb validation and the recency check is not touched", async t => {
  const { file, get, cold } = await thumbnail(t);
  fs.utimesSync(file, 1, 1);
  const lstat = fs.lstatSync, read = fs.readFileSync;
  let verifiedDigest = false, replaced = false;
  t.mock.method(fs, "readFileSync", (name, ...args) => {
    const bytes = read(name, ...args);
    if (name === file + ".sha256") verifiedDigest = true;
    return bytes;
  });
  t.mock.method(fs, "lstatSync", (name, options) => {
    if (verifiedDigest && name === file && !replaced) {
      replaced = true;
      fs.renameSync(file, file + ".old");
      fs.writeFileSync(file, "replacement");
    }
    return lstat(name, options);
  });
  const touch = t.mock.method(fs, "utimesSync");
  assert.deepEqual(await get(), cold);
  assert.ok(replaced);
  assert.equal(touch.mock.callCount(), 0);
});

test("a change during digest verification prevents a stale thumb from being touched or served", async t => {
  const { vault, file, get, cold } = await thumbnail(t);
  const post = t.mock.method(Worker.prototype, "postMessage");
  const setTimes = fs.utimesSync;
  const touch = t.mock.method(fs, "utimesSync");
  const read = fs.readFileSync;
  function afterDigest(change) {
    setTimes(file, 1, 1);
    const hook = t.mock.method(fs, "readFileSync", (name, ...args) => {
      const result = read(name, ...args);
      if (name === file + ".sha256") {
        hook.mock.restore();
        change();
      }
      return result;
    });
  }
  afterDigest(() => setTimes(file, 2, 2));
  assert.deepEqual(await get(), cold);
  assert.equal(post.mock.callCount(), 1);
  afterDigest(() => vault.withLock(() => bumpGenerationLocked(vault.root, "thumbGen")));
  assert.deepEqual(await get(), cold);
  assert.equal(post.mock.callCount(), 2);
  assert.equal(fs.statSync(file).mtimeMs, 1000, "a cleared generation must not be republished");
  afterDigest(() => vault.withLock(() => bumpGenerationLocked(vault.root, "deleteGen")));
  await assert.rejects(get(), { code: "IMAGE_NOT_FOUND" });
  assert.equal(post.mock.callCount(), 2);
  assert.equal(touch.mock.callCount(), 0);
});

test("hot thumb rejects hardlinks and unsafe entries, and still checks the original SHA-256", async t => {
  const { file, get, blobPath } = await thumbnail(t);
  const post = t.mock.method(Worker.prototype, "postMessage");
  fs.linkSync(file, file + ".link");
  await assert.rejects(get(), { code: "UNSAFE_CACHE" });
  fs.unlinkSync(file + ".link");
  fs.renameSync(file, file + ".saved");
  fs.mkdirSync(file);
  await assert.rejects(get(), InvalidVaultEntryError);
  fs.rmdirSync(file);
  fs.renameSync(file + ".saved", file);
  fs.renameSync(file + ".sha256", file + ".sha256.saved");
  fs.mkdirSync(file + ".sha256");
  await assert.rejects(get(), InvalidVaultEntryError);
  fs.rmdirSync(file + ".sha256");
  fs.renameSync(file + ".sha256.saved", file + ".sha256");
  const original = fs.readFileSync(blobPath);
  original[original.length - 1] ^= 1;
  fs.writeFileSync(blobPath, original);
  await assert.rejects(get(), { code: "IMAGE_CORRUPT" });
  assert.equal(post.mock.callCount(), 0);
});

test("overwriting a corrupt crop does not double-count old disk bytes against maxCropBytes", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iris-policy-replace-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const vault = new IrisVault(path.join(dir, "vault"), { maxCrops: 10 });
  const input = path.join(dir, "sample.png");
  fs.writeFileSync(input, PNG.sync.write(new PNG({ width: 16, height: 16 })));
  const { sha256 } = vault.ingestFile(input);
  const item = vault.resolveRef(sha256, { autoIngest: false });
  const a = generateCrops(vault, item, { boxes: [{ x: 0, y: 0, w: 8, h: 8 }] }).crops[0].outputPath;
  const b = generateCrops(vault, item, { boxes: [{ x: 8, y: 0, w: 8, h: 8 }] }).crops[0].outputPath;
  const bytesOf = file => fs.statSync(file).size + fs.statSync(file + ".sha256").size;
  const steadyBytes = bytesOf(a) + bytesOf(b);
  fs.writeFileSync(a + ".sha256", "0".repeat(64)); // Corrupt sidecar while B is grace-protected.
  const tight = new IrisVault(vault.root, { maxCrops: 10, maxCropBytes: steadyBytes + 32 });
  const regenerated = generateCrops(tight, item, { boxes: [{ x: 0, y: 0, w: 8, h: 8 }] });
  assert.equal(regenerated.crops[0].cached, false);
  assert.equal(fs.existsSync(a), true);
  assert.equal(fs.existsSync(b), true);
});

test("wrong thumb dimensions, a bad digest and a zero budget take the cold path", async t => {
  const { vault, file, get, cold } = await thumbnail(t);
  const post = t.mock.method(Worker.prototype, "postMessage");
  const wrong = PNG.sync.write(new PNG({ width: 1, height: 1 }));
  fs.writeFileSync(file, wrong);
  fs.writeFileSync(file + ".sha256", cacheDigest(file, wrong));
  assert.deepEqual(await get(), cold);
  fs.writeFileSync(file + ".sha256", "0".repeat(64));
  assert.deepEqual(await get(), cold);
  vault.cacheOptions.maxThumbBytes = 0;
  assert.deepEqual(await get(), cold);
  assert.equal(post.mock.callCount(), 3);
  assert.deepEqual(fs.readdirSync(vault.thumbsDir), []);
});

test("cache policy renders translated crop space and exact bytes, but skips an absent budget", t => {
  dom(t);
  t.after(() => setLocale("zh"));
  const policy = resolveCachePolicy({}, {});
  const rows = () => cachePolicyBlock(policy).querySelectorAll("div");
  setLocale("zh");
  assert.deepEqual(rows().map(row => row.firstChild.textContent), ["切片数量", "裁切空间", "缩略图数量", "缩略图空间"]);
  const amount = rows()[1].querySelector("bdi");
  assert.equal(amount.textContent, "256 MiB");
  assert.equal(amount.querySelector("small").textContent, "268435456 B");
  setLocale("en");
  assert.equal(rows()[1].firstChild.textContent, "Crop cache space");
  delete policy.cropBytes;
  assert.deepEqual(rows().map(row => row.firstChild.textContent), ["Crop count", "Thumbnail count", "Thumbnail space"]);
});
