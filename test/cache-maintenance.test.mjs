import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { PNG } from "pngjs";
import { tryThumbLock } from "../src/app-images.mjs";
import { acceptAppRead, executeAppTool } from "../src/app-router.mjs";
import { cacheEvents, clearCache, resolveCachePolicy } from "../src/cache-maintenance.mjs";
import { consumption, conversationField } from "../src/consumption.mjs";
import { bumpGenerationLocked, GENERATIONS_FILE, readGenerations } from "../src/governance.mjs";
import { generateCrops } from "../src/imaging.mjs";
import { createMcpHandler } from "../src/mcp-server.mjs";
import { readOperations } from "../src/operation-log.mjs";
import { PrewarmSession } from "../src/prewarm.mjs";
import { InvalidParamsError, IrisVault } from "../src/vault.mjs";

const nowMs = 1_700_000_005_000;
const crop = n => "a".repeat(64) + "_c_v4_x0_y0_" + n + "x1.png";
const overview = "b".repeat(64) + "_ov_v17_f1_m2000_o120_a_k2.png";
const thumb = n => n.toString(16).padStart(64, "0") + "_th_t1_m320.png";
const empty = { cleared: 0, bytesCleared: 0, skippedProtected: 0, skippedActive: 0, skippedUnsafe: 0, failed: 0 };
const generations = (cropGen, thumbGen) => ({ schemaVersion: 1, deleteGen: 0, cropGen, thumbGen });

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-cache-clear-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const vault = new IrisVault(path.join(home, "vault"));
  vault.ensureLayout();
  vault.directory(vault.thumbsDir, true);
  const clear = target => clearCache(vault, { target }, { nowMs });
  function put(dir, name, age = 5000, content = "abc") {
    const file = path.join(dir, name);
    const time = new Date(nowMs - age);
    fs.writeFileSync(file, content);
    fs.utimesSync(file, time, time);
    return file;
  }
  function pair(dir, name, age, hashAge = age) {
    const png = put(dir, name, age);
    put(dir, name + ".sha256", hashAge, "hash");
    return png;
  }
  return { home, vault, clear, put, pair, crops: vault.cropsDir, thumbs: vault.thumbsDir };
}

test("cache policy: explicit and env precedence is per limit, zero disables thumbnails but not crops", () => {
  const defaults = {
    crops: { limit: 120, source: "default" }, cropBytes: { limit: 268435456, source: "default" },
    thumbs: { limit: 500, source: "default" },
    thumbBytes: { limit: 134217728, source: "default" },
  };
  assert.deepEqual(resolveCachePolicy({}, {}), defaults);
  for (const value of [null, true, false, "", " ", "-1", "3.5", "never", Infinity, 2 ** 53]) {
    assert.deepEqual(resolveCachePolicy({ maxCrops: value, maxCropBytes: value, maxThumbs: value, maxThumbBytes: value }, {
      AGY_IRIS_MAX_CROPS: value, AGY_IRIS_MAX_CROP_BYTES: value, AGY_IRIS_MAX_THUMBS: value, AGY_IRIS_MAX_THUMB_BYTES: value,
    }), defaults);
  }
  const env = { AGY_IRIS_MAX_CROPS: " 1 ", AGY_IRIS_MAX_THUMBS: "3", AGY_IRIS_MAX_THUMB_BYTES: "0" };
  assert.deepEqual(resolveCachePolicy({}, env), {
    cropBytes: defaults.cropBytes,
    crops: { limit: 1, source: "env" }, thumbs: { limit: 3, source: "env" }, thumbBytes: { limit: 0, source: "env" },
  });
  assert.deepEqual(resolveCachePolicy({ maxCrops: 0, maxThumbs: 0, maxThumbBytes: 27 }, env), {
    cropBytes: defaults.cropBytes,
    crops: { limit: 1, source: "env" }, thumbs: { limit: 0, source: "explicit" }, thumbBytes: { limit: 27, source: "explicit" },
  });
  assert.deepEqual(resolveCachePolicy({ maxCrops: 23 }, env).crops, { limit: 23, source: "explicit" });
  assert.deepEqual(resolveCachePolicy({}, { AGY_IRIS_MAX_CROPS: "0" }), defaults);
});

test("clear counts logical pairs and orphan digests, deleting PNG first under vault and target locks", t => {
  const { vault, crops, thumbs, clear, put, pair } = fixture(t);
  const png = pair(crops, crop(1)), orphan = put(crops, overview + ".sha256");
  const single = put(crops, crop(2)), thumbPng = pair(thumbs, thumb(1)), thumbOrphan = put(thumbs, thumb(2) + ".sha256");
  const order = [];
  const unlink = fs.unlinkSync;
  const mockUnlink = t.mock.method(fs, "unlinkSync", file => {
    const target = String(file);
    const dir = path.dirname(target);
    if (dir === crops || dir === thumbs) {
      assert.equal(vault._lockDepth, 1);
      assert.ok(fs.existsSync(vault.lockPath));
      if (dir === thumbs) assert.ok(fs.existsSync(path.join(thumbs, ".cache.lock")));
      assert.deepEqual(readGenerations(vault.root), generations(1, dir === thumbs ? 1 : 0));
      order.push(target);
    }
    return unlink(file);
  });
  try {
    assert.deepEqual(clear("crops"), {
      ok: true, action: "clearCache", target: "crops", partial: false,
      crops: { ...empty, cleared: 3, bytesCleared: 13 }, thumbs: empty,
    });
    assert.deepEqual(new Set(order), new Set([png, png + ".sha256", single, orphan]));
    assert.ok(order.indexOf(png) < order.indexOf(png + ".sha256"));
    assert.ok(fs.existsSync(thumbPng));
    const revoke = t.mock.fn();
    cacheEvents.on("beforeCropClear", revoke);
    t.after(() => cacheEvents.off("beforeCropClear", revoke));
    assert.deepEqual(clear("thumbs"), {
      ok: true, action: "clearCache", target: "thumbs", partial: false,
      crops: empty, thumbs: { ...empty, cleared: 2, bytesCleared: 10 },
    });
    assert.equal(revoke.mock.callCount(), 0);
    assert.equal(order.length, 7);
    assert.ok(order.indexOf(thumbPng) < order.indexOf(thumbPng + ".sha256"));
    assert.ok(order.includes(thumbOrphan));
    assert.deepEqual(fs.readdirSync(crops), []);
    assert.deepEqual(fs.readdirSync(thumbs), []);
    assert.equal(clear("both").partial, false);
    assert.deepEqual(readGenerations(vault.root), generations(2, 2)); // fence even a still-empty cache
  } finally {
    mockUnlink.mock.restore();
  }
});

test("4999 ms, future mtimes and a recently updated half protect the whole entry; 5000 ms is clearable", t => {
  const { clear, pair, put, crops, thumbs, vault } = fixture(t);
  const keep = [], remove = [];
  for (const [dir, name] of [[crops, crop], [thumbs, thumb]]) {
    keep.push(pair(dir, name(1), 4999, 5000), pair(dir, name(2), -2000), pair(dir, name(3), 9000, 4999));
    keep.push(put(dir, name(4) + ".sha256", 4999));
    remove.push(pair(dir, name(5), 5000));
  }
  const result = clear("both");
  assert.equal(result.partial, true);
  assert.equal(result.code, "CACHE_CLEAR_PARTIAL");
  for (const stats of [result.crops, result.thumbs]) {
    assert.deepEqual(stats, { ...empty, skippedProtected: 4, cleared: 1, bytesCleared: 7 });
  }
  for (const file of keep) {
    assert.ok(fs.existsSync(file));
    if (file.endsWith(".png")) assert.ok(fs.existsSync(file + ".sha256"));
  }
  for (const file of remove) assert.ok(!fs.existsSync(file) && !fs.existsSync(file + ".sha256"));
  assert.throws(() => clearCache(vault, { target: "both", force: true }), InvalidParamsError);
  assert.throws(() => clear("*"), InvalidParamsError);
});

test("managed names only: preserve links, nested folders, temp files, locks, uploads, intents and logs", t => {
  const { home, vault, crops, thumbs, put, pair, clear } = fixture(t);
  const unrelated = [put(vault.pendingDir, "e".repeat(64) + ".json"), put(vault.directory(vault.logsDir, true), "iris.jsonl"),
    put(vault.directory(vault.uploadsDir, true), "upload.tmp"), put(vault.notesDir, crop(10)), put(vault.blobsDir, thumb(10))];
  const outside = path.join(home, "outside");
  fs.mkdirSync(outside);
  const sentry = put(outside, crop(3));
  const invalid = [thumb(2), crop(1).toUpperCase(), crop(2).slice(1), crop(1) + ".sha256.sha256",
    crop(1).replace("_v4_", "_v_"), crop(1).replace("_c_", "_cc_"), crop(1).replace("x0", "x-0"),
    "." + crop(1) + ".tmp", ".vault.lock", "foreign.png"];
  for (const name of invalid) unrelated.push(put(crops, name));
  for (const name of [crop(9), thumb(1).replace("_m320", "_m321"), ".pending"]) unrelated.push(put(thumbs, name));
  const nested = path.join(crops, crop(4));
  fs.mkdirSync(nested);
  unrelated.push(put(nested, crop(1)));
  fs.symlinkSync(outside, path.join(crops, crop(5)), "junction");
  unrelated.push(put(crops, crop(5) + ".sha256"));
  fs.linkSync(sentry, path.join(crops, crop(6)));
  unrelated.push(put(crops, crop(6) + ".sha256"));
  fs.linkSync(sentry, path.join(thumbs, thumb(3) + ".sha256"));
  unrelated.push(put(thumbs, thumb(3)));
  const good = pair(thumbs, thumb(4));
  const result = clear("both");
  assert.equal(result.partial, true);
  assert.deepEqual(result.crops, { ...empty, skippedUnsafe: invalid.length + 3 });
  assert.deepEqual(result.thumbs, { ...empty, skippedUnsafe: 4, cleared: 1, bytesCleared: 7 });
  assert.ok(!fs.existsSync(good));
  assert.ok(fs.lstatSync(path.join(crops, crop(5))).isSymbolicLink());
  assert.equal(fs.statSync(sentry).nlink, 3);
  for (const file of unrelated) assert.equal(fs.readFileSync(file, "utf8"), "abc");
});

test("active P0 basenames count once even before publication; a busy thumbnail lock only blocks that bucket", t => {
  const { vault, clear, pair, crops, thumbs } = fixture(t);
  const held = pair(crops, crop(1)), cold = pair(crops, crop(2)), png = pair(thumbs, thumb(1));
  const lock = path.join(thumbs, ".cache.lock");
  fs.mkdirSync(lock);
  assert.throws(() => clear("thumbs"), { code: "CACHE_BUSY" });
  assert.deepEqual(readGenerations(vault.root), generations(0, 0));
  cacheEvents.once("beforeCropClear", (key, active) => {
    assert.equal(key, vault.physicalKey);
    assert.ok(fs.existsSync(cold));
    active.add(crop(1)).add(overview);
  });
  const result = clear("both");
  assert.equal(result.partial, true);
  assert.deepEqual(result.crops, { ...empty, skippedActive: 2, cleared: 1, bytesCleared: 7 });
  assert.deepEqual(result.thumbs, { ...empty, failed: 1 });
  assert.ok(fs.existsSync(held) && fs.existsSync(held + ".sha256") && !fs.existsSync(cold));
  assert.ok(fs.existsSync(lock) && fs.existsSync(png));
  assert.deepEqual(readGenerations(vault.root), generations(1, 0));
  fs.mkdirSync(vault.lockPath);
  assert.throws(() => clear("both"), { code: "CACHE_BUSY" });
  assert.ok(fs.existsSync(vault.lockPath));
});

test("a failed PNG unlink preserves its sidecar; a replaced sidecar is not unlinked after a successful PNG removal", t => {
  const { home, clear, pair, put, crops } = fixture(t);
  const blocked = pair(crops, crop(1)), replaced = pair(crops, crop(2));
  const outside = put(home, "outside");
  const unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", file => {
    if (file === blocked) throw Object.assign(new Error("PRIVATE-ERROR"), { code: "EIO" });
    unlink(file);
    if (file === replaced) {
      unlink(file + ".sha256");
      fs.linkSync(outside, file + ".sha256");
    }
  });
  const result = clear("crops");
  assert.equal(result.partial, true);
  assert.deepEqual(result.crops, { ...empty, bytesCleared: 3, skippedUnsafe: 1, failed: 1 });
  assert.ok(fs.existsSync(blocked) && fs.existsSync(blocked + ".sha256"));
  assert.ok(!fs.existsSync(replaced) && fs.existsSync(replaced + ".sha256"));
  assert.equal(fs.statSync(outside).nlink, 2);
  assert.equal(JSON.stringify(result).includes("PRIVATE"), false);
});

test("unsafe cache roots and corrupt generation journals fail closed, without repairing or following them", t => {
  const { home, vault, clear, put, thumbs, crops } = fixture(t);
  const outside = path.join(home, "outside");
  fs.mkdirSync(outside);
  const external = put(outside, crop(1)), png = put(thumbs, thumb(1));
  fs.rmdirSync(crops);
  fs.symlinkSync(outside, crops, "junction");
  assert.throws(() => clear("crops"), { code: "CACHE_UNSAFE" });
  assert.ok(fs.existsSync(external));
  const file = put(vault.root, GENERATIONS_FILE, 5000, "corrupt");
  assert.throws(() => clear("thumbs"), { code: "GENERATIONS_INVALID" });
  assert.equal(fs.readFileSync(file, "utf8"), "corrupt");
  assert.ok(fs.existsSync(png));
  assert.ok(!fs.existsSync(vault.lockPath) && !fs.existsSync(path.join(thumbs, ".cache.lock")));
});

test("maintenance never initializes a missing vault or follows an unsafe thumbnail lock", t => {
  const { home, vault, thumbs, clear, pair } = fixture(t);
  const missing = new IrisVault(path.join(home, "missing"));
  assert.throws(() => missing.clearCache({ target: "thumbs" }), { code: "VAULT_NOT_FOUND" });
  assert.equal(fs.existsSync(missing.root), false);
  const file = pair(thumbs, thumb(1));
  const lock = path.join(thumbs, ".cache.lock");
  fs.symlinkSync(vault.notesDir, lock, "junction");
  assert.throws(() => clear("thumbs"), { code: "CACHE_UNSAFE" });
  assert.ok(fs.lstatSync(lock).isSymbolicLink());
  assert.ok(fs.existsSync(file) && fs.existsSync(file + ".sha256"));
  assert.deepEqual(readGenerations(vault.root), generations(0, 0));
});

test("synchronous thumbnail lock refuses contention and never removes a replacement directory", t => {
  const { vault, thumbs } = fixture(t);
  const lock = path.join(thumbs, ".cache.lock");
  assert.throws(() => tryThumbLock(vault, dir => {
    assert.equal(dir, thumbs);
    assert.throws(() => tryThumbLock(vault, () => assert.fail("concurrent writer")), { code: "CACHE_BUSY" });
    fs.renameSync(lock, lock + ".previous");
    fs.mkdirSync(lock);
  }), { code: "CACHE_UNSAFE" });
  assert.ok(fs.existsSync(lock));
});

test("thumbnail lock mkdir treats Windows sharing violations as contention and release retries them", t => {
  const { vault, thumbs } = fixture(t);
  const lock = path.join(thumbs, ".cache.lock");
  const { mkdirSync, rmdirSync } = fs;
  const codes = ["EBUSY", "EPERM", "EACCES"];
  const busy = t.mock.method(fs, "mkdirSync", (dir, ...args) => {
    if (dir === lock) throw Object.assign(new Error("busy"), { code: codes.shift() });
    return mkdirSync(dir, ...args);
  });
  for (let i = 0; i < 3; i++) assert.throws(() => tryThumbLock(vault, () => {}), { code: "CACHE_BUSY" });
  busy.mock.restore();
  let attempts = 0;
  t.mock.method(fs, "rmdirSync", (dir, ...args) => {
    if (dir === lock && !attempts++) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return rmdirSync(dir, ...args);
  });
  assert.equal(tryThumbLock(vault, () => "done"), "done");
  assert.equal(attempts, 2);
  assert.ok(!fs.existsSync(lock));
});

test("clearCache distinguishes replaced cache inodes even when their Number representations collide", t => {
  const { clear, put, crops } = fixture(t);
  const file = put(crops, crop(1)), lstat = fs.lstatSync;
  let ino = 2n ** 55n;
  t.mock.method(fs, "lstatSync", (name, options) => {
    const stat = lstat(name, options);
    if (name === file) stat.ino = options?.bigint ? ino++ : Number(ino++);
    return stat;
  });
  assert.deepEqual(clear("crops").crops, { ...empty, skippedUnsafe: 1 });
  assert.ok(fs.existsSync(file));
});

const secret = "PRIVATE-CACHE-SENTINEL";
const region = { x: 1, y: 1, w: 40, h: 8 };

function session(t, limits = {}) {
  const ctx = fixture(t);
  const { home, vault, crops, thumbs } = ctx;
  for (const [key, value] of Object.entries({ AGY_IRIS_PREWARM: "1", IRIS_APP_HTML: undefined,
    AGY_IRIS_MAX_CROPS: undefined, AGY_IRIS_MAX_CROP_BYTES: undefined,
    AGY_IRIS_MAX_THUMBS: undefined, AGY_IRIS_MAX_THUMB_BYTES: undefined })) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const configPath = path.join(home, "prefs", "config.json");
  const configOptions = { home, vaultDir: vault.root, configPath, env: {}, legacyDir: path.join(home, "legacy"), ...limits };
  const input = path.join(home, secret + ".png");
  fs.writeFileSync(input, PNG.sync.write(new PNG({ width: 2101, height: 20 })));
  const { sha256 } = vault.ingestFile(input, { tags: [secret], conversationId: secret });
  const prewarm = new PrewarmSession(), paneId = randomUUID();
  const { handlePayload: run, close } = createMcpHandler({ configOptions, prewarm });
  t.after(close);
  let id = 1;
  run({ jsonrpc: "2.0", method: "initialize", id, params: {
    protocolVersion: "2025-11-25", clientInfo: { name: "cache", version: "1" },
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
  } });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  const rpc = (name, args, options) => run({ jsonrpc: "2.0", id: ++id, method: "tools/call",
    params: { name: "iris_" + name, arguments: args, _meta: { [conversationField]: secret } } }, options);
  const app = async (name, args) => {
    const { result, error } = await rpc("app_" + name, args);
    assert.equal(error, undefined);
    assert.equal(result.structuredContent.ok, true, JSON.stringify(result.structuredContent));
    return result.structuredContent.data;
  };
  const request = target => ({ action: "clearCache", target, vaultEpoch: 1 });
  const clear = target => app("manage", request(target));
  const watch = (revision, pane = paneId, attempt = 1) => app("prewarm", {
    vaultEpoch: 1, paneId: pane, revision, waitForResult: true, items: [{ sha256, region, attempt }],
  });
  const thumbRead = () => app("image", { sha256, tier: "thumb" });
  const pngs = (dir = crops) => fs.readdirSync(dir).filter(name => name.endsWith(".png"));
  return { ...ctx, sha256, configPath, configOptions, app, rpc, clear, request, watch, thumbRead, pngs,
    thumbFile: path.join(thumbs, sha256 + "_th_t1_m320.png"), idle: () => prewarm.whenIdle() };
}

// Pause a real dispatched job without sleeping, holding no writer locks.
function holdWorker(t, type) {
  const send = Worker.prototype.postMessage;
  return new Promise(resolve => {
    const gate = t.mock.method(Worker.prototype, "postMessage", function(job, ...rest) {
      if (job.jobType !== type) return send.call(this, job, ...rest);
      gate.mock.restore();
      resolve(() => send.call(this, job, ...rest));
    });
  });
}

test("Health, Settings, vault and thumbnail eviction share one effective policy without persisting it", async t => {
  const { vault, app, configPath, thumbRead, thumbFile } = session(t, { maxThumbs: 0 });
  process.env.AGY_IRIS_MAX_CROPS = "7";
  process.env.AGY_IRIS_MAX_THUMBS = "42";
  const policy = { crops: { limit: 7, source: "env" }, thumbs: { limit: 0, source: "explicit" },
    cropBytes: { limit: 268435456, source: "default" },
    thumbBytes: { limit: 134217728, source: "default" } };
  const summary = await app("health", { mode: "summary" });
  assert.deepEqual(summary.cachePolicy, policy);
  assert.equal(summary.cropSlots.limit, 7);
  assert.deepEqual(new IrisVault(vault.root, { maxThumbs: 0 }).cachePolicy, policy);
  assert.equal(vault.cachePolicy.thumbs.limit, 42);
  assert.deepEqual((await app("settings", { action: "get" })).cachePolicy, policy);
  assert.ok((await thumbRead()).eof);
  assert.equal(fs.existsSync(thumbFile), false);
  assert.equal(fs.existsSync(thumbFile + ".sha256"), false);
  assert.equal(fs.existsSync(configPath), false);
  const updated = await app("settings", { action: "update", expectedRevision: 0, locale: "en" });
  assert.deepEqual(updated.cachePolicy, policy);
  assert.doesNotMatch(fs.readFileSync(configPath, "utf8"), /cachePolicy|maxCrop|maxThumb/i);
});

test("summary, logs and verify are zero-write even with an existing cache generation journal", async t => {
  const { clear, app, crops, put } = session(t);
  await clear("both");
  put(crops, crop(3));
  const writes = ["writeFileSync", "appendFileSync", "mkdirSync", "rmdirSync", "unlinkSync", "utimesSync", "renameSync", "rmSync"]
    .map(name => [name, t.mock.method(fs, name)]);
  assert.equal((await app("health", {})).cropSlots.used, 1);
  assert.equal((await app("logs", {})).items[0].event, "cache.clear");
  assert.equal((await app("health", { mode: "verify" })).checkedBlobs, 1);
  for (const [name, method] of writes) {
    assert.equal(method.mock.callCount(), 0, name);
    method.mock.restore();
  }
});

test("clear receipts and cache.clear logs project counters only; override, epoch and busy fences precede mutation", async t => {
  const { rpc, clear, request, crops, thumbs, vault, pair, put } = session(t);
  const file = pair(crops, crop(1));
  pair(thumbs, thumb(3));
  const cap = async () => (await rpc("app_open", {})).result._meta["agy-iris/governance"].cacheClear;
  const error = async args => (await rpc("app_manage", args)).result.structuredContent.error.code;
  assert.equal(await cap(), 1);
  process.env.IRIS_APP_HTML = path.join(vault.root, "external.html");
  assert.equal(await cap(), 0);
  assert.equal(await error(request("both")), "GOVERNANCE_DISABLED");
  delete process.env.IRIS_APP_HTML;
  assert.equal(await error({ ...request("both"), vaultEpoch: 2 }), "VAULT_CHANGED");
  assert.equal((await rpc("app_manage", { ...request("both"), force: true })).error.code, -32602);
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(readGenerations(vault.root), generations(0, 0));
  const verify = t.mock.method(IrisVault.prototype, "verifyReadOnly");
  const stats = { ...empty, cleared: 1, bytesCleared: 7 };
  assert.deepEqual(await clear("both"), { ok: true, action: "clearCache", target: "both", crops: stats, thumbs: stats, partial: false });
  const open = (await rpc("app_open", {})).result;
  assert.equal(open._meta["agy-iris/crop-gen"], 1);
  assert.ok(Buffer.byteLength(JSON.stringify(open.structuredContent)) <= 512 && !JSON.stringify(open).includes("vaultDir"));
  put(crops, secret);
  pair(crops, crop(4));
  const partial = await clear("crops");
  assert.deepEqual(partial, { ok: true, action: "clearCache", target: "crops", partial: true, code: "CACHE_CLEAR_PARTIAL",
    crops: { ...stats, skippedUnsafe: 1 }, thumbs: empty });
  const lock = path.join(thumbs, ".cache.lock");
  fs.mkdirSync(lock);
  assert.equal(await error(request("thumbs")), "CACHE_BUSY");
  assert.equal(verify.mock.callCount(), 0);
  assert.deepEqual(readGenerations(vault.root), generations(2, 1));
  const rows = readOperations(vault).items.map(({ id, durationMs, recordedAt, ...row }) => row);
  assert.deepEqual(rows, [
    { event: "cache.clear", ok: false, source: "app", code: "CACHE_BUSY" },
    { event: "cache.clear", ok: false, source: "app", code: "CACHE_CLEAR_PARTIAL", bytes: 7 },
    { event: "cache.clear", ok: true, source: "app", bytes: 14 },
  ]);
  const log = fs.readFileSync(path.join(vault.logsDir, "iris.jsonl"), "utf8");
  for (const value of [secret, ".png", ".sha256", vault.root, "target", "ref", "stack"]) assert.ok(!log.includes(value));
});

test("App clearCache keeps completed counts, flags a stranded thumbnail lock and skips logging", async t => {
  const { clear, thumbs, pair, vault } = session(t);
  const png = pair(thumbs, thumb(1));
  const lock = path.join(thumbs, ".cache.lock"), rmdir = fs.rmdirSync;
  let attempts = 0;
  const fault = t.mock.method(fs, "rmdirSync", (dir, ...args) => {
    if (dir === lock) {
      attempts++;
      throw Object.assign(new Error(secret), { code: "EPERM" });
    }
    return rmdir(dir, ...args);
  });
  const result = await clear("thumbs");
  fault.mock.restore();
  assert.ok(attempts > 1 && fs.existsSync(lock));
  assert.ok(!fs.existsSync(png) && !fs.existsSync(vault.lockPath));
  assert.deepEqual(result, {
    ok: true, action: "clearCache", target: "thumbs", partial: true, code: "CACHE_CLEAR_PARTIAL",
    crops: empty, thumbs: { ...empty, cleared: 1, bytesCleared: 7, failed: 1 },
    lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false,
  });
  assert.deepEqual(readOperations(vault).items, []);
});

test("clearing crops cancels unjoined speculation; a retained attempt remains cold without retry", async t => {
  const { watch, clear, idle, pngs } = session(t);
  const held = holdWorker(t, "prewarm");
  const pending = watch(1);
  await held;
  assert.equal((await clear("crops")).partial, false);
  assert.deepEqual((await pending).states, ["cold"]);
  await idle();
  assert.deepEqual((await watch(2)).states, ["cold"]);
  assert.deepEqual(pngs(), []);
  assert.deepEqual((await watch(3, undefined, 2)).states, ["ready"]);
});

test("joined P0 survives clear and renders fresh without letting the stale speculative PNG publish", async t => {
  const { clear, watch, rpc, sha256, vault, pngs, idle } = session(t);
  const held = holdWorker(t, "prewarm");
  const pending = watch(1);
  const resume = await held;
  const model = rpc("crop", { ref: sha256, boxes: [region] });
  assert.ok(model instanceof Promise);
  const receipt = await clear("crops");
  assert.equal(receipt.partial, true);
  assert.deepEqual(receipt.crops, { ...empty, skippedActive: 1 });
  assert.equal(fs.existsSync(vault.lockPath), false);
  assert.deepEqual((await pending).states, ["cold"]);
  const publish = t.mock.method(IrisVault.prototype, "publishCold");
  resume();
  const { result } = await model;
  assert.equal(result.isError, false);
  assert.equal(JSON.parse(result.content[0].text).crops[0].cached, false);
  await idle();
  assert.equal(publish.mock.callCount(), 0);
  assert.equal(pngs().length, 1);
  assert.deepEqual((await watch(2)).states, ["cold"]);
});

test("cross-process cropGen change fences late prewarm and downgrades ready peers even if a protected pair survived", async t => {
  const { vault, watch, idle, pngs, clear } = session(t);
  const held = holdWorker(t, "prewarm"), pending = watch(1);
  const resume = await held;
  vault.withLock(() => bumpGenerationLocked(vault.root, "cropGen"));
  resume();
  assert.deepEqual((await pending).states, ["cold"]);
  await idle();
  assert.deepEqual(pngs(), []);
  const peer = randomUUID();
  assert.deepEqual((await watch(1, peer)).states, ["ready"]);
  const file = path.join(vault.cropsDir, pngs()[0]);
  const future = new Date(Date.now() + 60000);
  fs.utimesSync(file, future, future);
  assert.deepEqual((await watch(2, peer)).states, ["ready"]);
  assert.equal((await clear("thumbs")).partial, false);
  assert.deepEqual((await watch(3, peer)).states, ["ready"]);
  assert.equal((await clear("crops")).crops.skippedProtected, 1);
  assert.deepEqual((await watch(4, peer)).states, ["cold"]);
  assert.ok(fs.existsSync(file));
});

test("late thumbnail bytes can finish the read but cannot repopulate the cleared generation", async t => {
  const { thumbRead, clear, thumbFile, vault } = session(t);
  const held = holdWorker(t, "thumb");
  const pending = thumbRead();
  const resume = await held;
  assert.ok(!fs.existsSync(path.join(vault.thumbsDir, ".cache.lock")));
  assert.equal((await clear("thumbs")).partial, false);
  assert.deepEqual(readGenerations(vault.root), generations(0, 1));
  resume();
  const result = await pending;
  assert.ok(result.eof && result.base64);
  assert.equal(fs.existsSync(thumbFile), false);
  assert.equal(fs.existsSync(thumbFile + ".sha256"), false);
  assert.deepEqual(await thumbRead(), result);
  assert.ok(fs.existsSync(thumbFile) && fs.existsSync(thumbFile + ".sha256"));
});

test("thumbnail requests still waiting in the stdio queue keep their pre-clear generation", async t => {
  const { configOptions, sha256, clear, thumbFile } = session(t);
  const args = { sha256, tier: "thumb", vaultEpoch: 1 };
  const binding = acceptAppRead("iris_app_image", args, configOptions);
  assert.equal(binding.thumbGen, 0);
  await clear("both");
  const frame = await executeAppTool("iris_app_image", args, { configOptions, binding });
  assert.equal(frame.structuredContent.data.eof, true);
  assert.equal(fs.existsSync(thumbFile), false);
  assert.equal(fs.existsSync(thumbFile + ".sha256"), false);
});

test("foreground generation is rechecked between encoding and publishing either half of a crop", t => {
  const { vault, sha256 } = session(t);
  const item = vault.loadIndexRaw().items[sha256];
  const encode = PNG.sync.write;
  t.mock.method(PNG.sync, "write", (...args) => {
    const png = encode(...args);
    vault.withLock(() => bumpGenerationLocked(vault.root, "cropGen"));
    return png;
  });
  assert.throws(() => generateCrops(vault, item, { boxes: [region] }), e => e.details?.code === "CACHE_BUSY");
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
});

test("explicit clear never revokes consumption watermarks or delivered soft crop evidence", async t => {
  const { clear, rpc, vault, sha256 } = session(t);
  const batch = await rpc("crop", { ref: sha256, boxes: [region] }, { deferBatch: true });
  const frame = batch.finish();
  batch.confirmDelivery();
  batch.log();
  const file = JSON.parse(frame.result.content[0].text).crops[0].outputPath;
  for (const name of [file, file + ".sha256"]) fs.utimesSync(name, 10, 10);
  const read = () => consumption.query(vault.physicalKey, secret, [{ sha256, region }]);
  const before = read();
  assert.ok(before.consumed[0] > 0);
  assert.equal((await clear("both")).crops.cleared, 1);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(read(), before);
  const { result } = await rpc("note", { ref: sha256, level: "verified-1:1", region, content: "covered" });
  assert.equal(JSON.parse(result.content[0].text).cropEvidence, "covered");
});
