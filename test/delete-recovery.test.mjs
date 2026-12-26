import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { executeAppTool } from "../src/app-router.mjs";
import { DeleteTokenStore, GENERATIONS_FILE, readGenerations } from "../src/governance.mjs";
import { startStdioServer } from "../src/mcp-server.mjs";
import { readOperations } from "../src/operation-log.mjs";
import { sourceFileIdentity } from "../src/shared.mjs";
import { IrisVault, sha256Buffer } from "../src/vault.mjs";

const read = file => fs.readFileSync(file);
const json = file => JSON.parse(read(file));
const save = (file, doc) => fs.writeFileSync(file, JSON.stringify(doc));
const io = () => Object.assign(new Error("private IO sentinel"), { code: "EIO" });
const pendingError = { code: "DELETE_PENDING" };
const stop = { code: "DELETE_RECOVERY_REQUIRED" };
const steps = ["Intent", "Thumbs", "Crops", "Index", "Generation", "Blob", "Note", "Sync", "Cleanup"]
  .flatMap(name => ["before" + name, "after" + name]);

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-delete-")));
  const vaultDir = path.join(home, "vault"), configPath = path.join(home, "prefs", "config.json");
  const configOptions = { home, env: {}, legacyDir: path.join(home, "legacy"), vaultDir, configPath };
  const env = { HOME: home, USERPROFILE: home, AGY_IRIS_CONFIG: configPath, AGY_IRIS_VAULT: vaultDir, IRIS_APP_HTML: "" };
  const old = Object.entries(env).map(([key]) => [key, process.env[key]]);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of old) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const vault = new IrisVault(vaultDir, { lockTimeoutMs: 0 });
  vault.directory(vault.thumbsDir, true);
  function ingest(width) {
    const file = path.join(home, "private-" + width + ".png");
    const bytes = PNG.sync.write(new PNG({ width, height: 8 }));
    fs.writeFileSync(file, bytes);
    const { sha256, blobPath: blob, notePath: note } = vault.ingestFile(file, { userTitle: "Private title" });
    const thumb = path.join(vault.thumbsDir, sha256 + "_th_t1_m320.png");
    const crop = path.join(vault.cropsDir, sha256 + "_c_v4_x0_y0_" + width + "x8.png");
    for (const png of [thumb, crop]) {
      fs.writeFileSync(png, bytes);
      fs.writeFileSync(png + ".sha256", sha256);
    }
    return { sha256, blob, note, thumb, crop, file, raw: read(note), identity: sourceFileIdentity(blob) };
  }
  const other = ingest(3), target = ingest(7);
  const index = json(vault.indexPath);
  const preview = { action: "previewDelete", vaultEpoch: 1, paneId: randomUUID(), sha256: target.sha256 };
  const intent = path.join(vault.pendingDir, target.sha256 + ".json");
  const locks = [configPath + ".lock", vault.lockPath, path.join(vault.thumbsDir, ".cache.lock")];
  const deleteTokens = new DeleteTokenStore();
  const call = async (args, onDeleteStep) => (await executeAppTool("iris_app_manage", args,
    { configOptions, deleteTokens, onDeleteStep })).structuredContent;
  async function remove(onDeleteStep) {
    const result = await call(preview);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return call(confirmation(preview, result.data), onDeleteStep);
  }
  return { ...target, home, vault, other, index, preview, intent, locks, configOptions, remove };
}

function confirmation(preview, { confirmToken, noteRev }) {
  return { ...preview, action: "confirmDelete", confirmToken, expectedRev: noteRev, forceProtectedCrops: true };
}

function assertPair({ blob, note, raw, identity }) {
  assert.equal(sourceFileIdentity(blob), identity);
  assert.deepEqual(read(note), raw);
}

function assertCache(png, present) {
  for (const file of [png, png + ".sha256"]) assert.equal(fs.existsSync(file), present, file);
}

// Capture bytes AND identities: even rewriting identical data is not a read.
function scene(vault) {
  return fs.readdirSync(vault.root, { recursive: true }).sort().flatMap(name => {
    const file = path.join(vault.root, name);
    if (name.split(path.sep)[0] === "logs" || fs.lstatSync(file).isDirectory()) return [];
    return [[name, sourceFileIdentity(file), sha256Buffer(read(file))]];
  });
}

function assertDiagnostic(t, { vault, sha256, other }) {
  const before = scene(vault);
  const spies = ["mkdirSync", "rmdirSync", "unlinkSync", "renameSync", "linkSync", "writeFileSync", "appendFileSync"]
    .map(key => t.mock.method(fs, key));
  const report = vault.verify();
  for (const spy of spies) {
    assert.equal(spy.mock.callCount(), 0, spy.name);
    spy.mock.restore();
  }
  assert.equal(report.ok, false);
  assert.match(report.errors.join(" "), /pending.*delete/i);
  for (const read of [() => vault.loadIndex(), () => vault.queryIndex(), () => vault.readNote(sha256),
    () => vault.readNote(other.sha256)]) assert.throws(read, pendingError);
  assert.deepEqual(scene(vault), before);
}

function rebuildTwice(state, committed) {
  const { vault, sha256, blob, note, file, other, index, intent } = state;
  const expected = structuredClone(index.items);
  if (committed) delete expected[sha256];
  for (let i = 0; i < 2; i++) {
    assert.equal(vault.rebuildIndex().rebuiltItems, committed ? 1 : 2);
    assert.equal(fs.existsSync(intent), false);
    assert.deepEqual(vault.loadIndex().items, expected);
    assert.equal(fs.existsSync(blob), !committed);
    assert.equal(fs.existsSync(note), !committed);
    if (!committed) assertPair(state);
    assert.equal(sha256Buffer(read(file)), sha256); // never the import source
    assertPair(other);
    assertCache(other.thumb, true);
    assertCache(other.crop, true);
    assert.equal(vault.verify().ok, true);
  }
}

async function interrupt(state, at) {
  const seen = [];
  let locked;
  const result = await state.remove(step => {
    seen.push(step);
    if (step === at) {
      locked = state.locks.map(file => fs.existsSync(file));
      throw io();
    }
  });
  const pos = steps.indexOf(at);
  assert.deepEqual(seen.slice(0, pos + 1), steps.slice(0, pos + 1), JSON.stringify(result));
  assert.deepEqual(locked, [true, true, true]);
  assert.ok(state.locks.every(file => !fs.existsSync(file)));
  assert.ok(!JSON.stringify(result).includes("private IO sentinel"));
  return result;
}

for (const [pos, at] of steps.entries()) {
  test("delete fault " + at + ": only unlink(blob) decides recovery", async t => {
    const state = fixture(t);
    const { vault, intent, blob, note, sha256, raw, identity, thumb, crop } = state;
    const reached = name => pos >= steps.indexOf("after" + name);
    const pending = reached("Intent") && !reached("Cleanup");
    const committed = reached("Blob");
    const result = await interrupt(state, at);
    assert.equal(result.ok, committed);
    const receipt = result.data ?? result.error;
    assert.equal(receipt.deleteCommitted, committed);
    assert.equal(receipt.pendingRecovery, pending);
    if (committed || pending) assert.equal(receipt.retryable, false);
    if (committed) {
      assert.equal(receipt.noteRemoved, reached("Note"));
      assert.equal(receipt.indexUpdated, true);
      assert.equal(receipt.cacheCleared, true);
    }
    assert.equal(fs.existsSync(intent), pending);
    assertCache(thumb, !reached("Thumbs"));
    assertCache(crop, !reached("Crops"));
    assert.equal(Object.hasOwn(json(vault.indexPath).items, sha256), !reached("Index"));
    assert.equal(readGenerations(vault.root).deleteGen, Number(reached("Generation")));
    assert.equal(fs.existsSync(blob), !committed);
    assert.equal(fs.existsSync(note), !reached("Note"));
    if (pending) {
      const doc = json(intent);
      assert.match(doc.operationId, /^[0-9a-f-]{36}$/);
      assert.deepEqual(doc, { schemaVersion: 1, kind: "delete", sha256, operationId: doc.operationId,
        ext: "png", noteDigest: sha256Buffer(raw), blobIdentity: identity });
      assertDiagnostic(t, state);
    }
    rebuildTwice(state, committed);
    assert.equal(readGenerations(vault.root).deleteGen, Number(reached("Generation")));
  });
}

for (const bni of ["011", "100", "101", "001"]) {
  test("delete recovery refuses contradictory B/N/I " + bni + " without altering the scene", async t => {
    const state = fixture(t);
    const { vault, sha256, note, blob, index } = state;
    await interrupt(state, "afterIntent");
    if (bni[0] === "0") fs.unlinkSync(blob);
    if (bni[1] === "0") fs.unlinkSync(note);
    if (bni[2] === "0") {
      delete index.items[sha256];
      save(vault.indexPath, index);
    }
    assertDiagnostic(t, state);
    const before = scene(vault);
    for (let i = 0; i < 2; i++) assert.throws(() => vault.rebuildIndex(), stop);
    assert.deepEqual(scene(vault), before);
  });
}

for (const at of ["afterIntent", "afterIndex", "afterBlob", "afterNote"]) {
  test("delete " + at + ": missing whole index is not proof of a removed row", async t => {
    const state = fixture(t);
    const { vault } = state;
    await interrupt(state, at);
    const prior = read(vault.indexPath);
    fs.unlinkSync(vault.indexPath);
    const before = scene(vault);
    assert.throws(() => vault.loadIndex(), pendingError);
    assert.throws(() => vault.rebuildIndex(), stop);
    assert.deepEqual(scene(vault), before);
    fs.writeFileSync(vault.indexPath, prior);
    rebuildTwice(state, !fs.existsSync(state.blob));
  });
}

for (const at of ["afterIntent", "afterIndex", "afterBlob"]) {
  test("delete " + at + ": authoritative note digest binds exact raw bytes", async t => {
    const state = fixture(t);
    await interrupt(state, at);
    fs.appendFileSync(state.note, " ");
    const before = scene(state.vault);
    assert.throws(() => state.vault.rebuildIndex(), stop);
    assert.deepEqual(scene(state.vault), before);
  });
}

test("010 only removes a residual note with a strict, path-free matching intent", async t => {
  const state = fixture(t);
  const { vault, intent, other } = state;
  await interrupt(state, "afterBlob");
  const valid = json(intent);
  const wrongSize = valid.blobIdentity.split(":");
  wrongSize[2] = "9999";
  for (const patch of [{ schemaVersion: 2 }, { sha256: other.sha256 }, { ext: "jpg" }, { ext: "../png" },
    { operationId: "" }, { blobIdentity: {} }, { blobIdentity: "path/to/a/file" },
    { blobIdentity: wrongSize.join(":") },
    { noteDigest: "0".repeat(64) }, { noteDigest: undefined }, { title: "private" }, { forceProtectedCrops: true }]) {
    save(intent, { ...valid, ...patch });
    const before = scene(vault);
    assert.throws(() => vault.rebuildIndex(), stop, JSON.stringify(patch));
    assert.deepEqual(scene(vault), before);
  }
  save(intent, valid);
  rebuildTwice(state, true);
});

test("111 must verify index projection, actual blob content and identity before canceling an intent", async t => {
  const state = fixture(t);
  const { vault, blob, sha256, intent } = state;
  await interrupt(state, "afterIntent");
  const original = read(vault.indexPath), index = json(vault.indexPath);
  index.items[sha256].userTitle = "drift";
  save(vault.indexPath, index);
  assert.throws(() => vault.rebuildIndex(), stop);
  assert.deepEqual(json(vault.indexPath), index);
  fs.writeFileSync(vault.indexPath, original);
  const bytes = read(blob);
  fs.unlinkSync(blob);
  fs.writeFileSync(blob, bytes);
  fs.utimesSync(blob, 1, 1);
  assert.throws(() => vault.rebuildIndex(), stop);
  // A syntactically matching identity cannot replace a SHA and header check.
  fs.writeFileSync(blob, Buffer.alloc(bytes.length));
  save(intent, { ...json(intent), blobIdentity: sourceFileIdentity(blob) });
  const before = scene(vault);
  assert.throws(() => vault.rebuildIndex(), stop);
  assert.deepEqual(scene(vault), before);
});

test("010: unrelated orphan blocks residual cleanup; no intent means no automatic orphan exemption", async t => {
  const state = fixture(t);
  const { vault, other, intent } = state;
  await interrupt(state, "afterBlob");
  fs.unlinkSync(other.note);
  const before = scene(vault);
  assert.throws(() => vault.rebuildIndex());
  assert.deepEqual(scene(vault), before);
  fs.writeFileSync(other.note, other.raw);
  const doc = read(intent);
  fs.unlinkSync(intent);
  const orphan = scene(vault);
  assert.throws(() => vault.rebuildIndex(), /missing blob|orphan/i);
  assert.deepEqual(scene(vault), orphan);
  fs.writeFileSync(intent, doc);
  rebuildTwice(state, true);
});

// Exercise actual failing syscalls too: an exception at a named boundary is
// not proof that partially published groups or post-rename errors are safe.
for (const target of ["thumb", "crop", "index", "generation", "blob", "note", "intent"]) {
  test("EIO at delete " + target + " publication or unlink never crosses the commit point twice", async t => {
    const state = fixture(t);
    const { vault, intent, thumb, crop } = state;
    const file = { thumb: thumb + ".sha256", crop: crop + ".sha256", index: vault.indexPath,
      generation: path.join(vault.root, GENERATIONS_FILE) }[target] ?? state[target];
    const op = ["index", "generation"].includes(target) ? "renameSync" : "unlinkSync";
    const original = fs[op];
    let injected = false;
    const mock = t.mock.method(fs, op, (...args) => {
      if (args.at(-1) === file) {
        injected = true;
        throw io();
      }
      return original(...args);
    });
    const result = await state.remove();
    mock.mock.restore();
    const committed = ["note", "intent"].includes(target);
    assert.ok(injected);
    assert.equal(result.ok, committed);
    assert.equal((result.data ?? result.error).deleteCommitted, committed);
    assert.equal((result.data ?? result.error).pendingRecovery, true);
    assert.equal(fs.existsSync(intent), true);
    if (["thumb", "crop"].includes(target)) {
      assert.equal(fs.existsSync(state[target]), false); // PNG before sidecar
      assert.equal(fs.existsSync(file), true);
    }
    if (target === "note") assert.equal(result.data.noteRemoved, false);
    if (target === "intent") assert.equal(result.data.noteRemoved, true);
    assert.throws(() => vault.loadIndex(), pendingError);
    rebuildTwice(state, committed);
  });
}

for (const key of ["blob", "note"]) {
  test("directory sync fails for " + key + " shard: commit stands, rebuild must retry barrier before cleanup", async t => {
    const state = fixture(t);
    const { vault, intent } = state;
    const dir = path.dirname(state[key]);
    const sync = IrisVault.prototype.syncDir;
    let failed = 0;
    const fault = t.mock.method(IrisVault.prototype, "syncDir", function (path) {
      if (path === dir && !fs.existsSync(state.blob)) {
        failed++;
        throw io();
      }
      return sync.call(this, path);
    });
    const result = await state.remove();
    assert.ok(failed > 0);
    assert.equal(result.ok, true);
    assert.equal(result.data.deleteCommitted, true);
    assert.equal(result.data.retryable, false);
    assert.equal(result.data.pendingRecovery, true);
    assert.equal(result.data.dirSyncFailed, true);
    const before = read(intent);
    for (let i = 0; i < 2; i++) {
      const count = failed;
      assert.throws(() => vault.rebuildIndex());
      assert.ok(failed > count);
      assert.deepEqual(read(intent), before);
      assert.ok(!fs.existsSync(state.blob));
    }
    fault.mock.restore();
    rebuildTwice(state, true);
  });
}

for (const [i, name] of ["config", "vault", "thumb"].entries()) {
  test(name + " unlock failure preserves the receipt and never steals a stranded lock", async t => {
    const state = fixture(t);
    const { vault, locks } = state;
    const original = fs.rmdirSync;
    const fault = t.mock.method(fs, "rmdirSync", (file, options) => {
      if (file === locks[i]) throw io();
      return original(file, options);
    });
    const { ok, data } = await state.remove();
    fault.mock.restore();
    assert.equal(ok, true);
    assert.equal(data.deleteCommitted, true);
    assert.equal(data.lockReleased, false);
    assert.equal(data.lockRecovery, "offline-lock-recovery");
    assert.equal(data.retryable, false);
    assert.equal(fs.existsSync(locks[i]), true);
    if (name === "vault") assert.throws(() => vault.rebuildIndex(), /timed out/i);
    assert.equal(fs.existsSync(state.blob), false);
    assert.equal(fs.existsSync(state.note), false);
    assert.equal(fs.existsSync(state.intent), false);
    assert.equal(fs.existsSync(locks[i]), true);
  });
}

test("beforeUnlock hook: a failed release cannot recast a committed delete as a safe retry", async t => {
  const state = fixture(t);
  const result = await state.remove(step => { if (step === "beforeUnlock") throw io(); });
  assert.equal(result.ok, true);
  assert.equal(result.data.deleteCommitted, true);
  assert.equal(result.data.retryable, false);
  assert.equal(result.data.lockReleased, false);
  assert.ok(fs.existsSync(state.vault.lockPath));
  assert.throws(() => state.vault.rebuildIndex(), /timed out/i);
});

for (const at of ["beforeBlob", "afterBlob"]) {
  test("abrupt process exit " + at + " leaves locks and a deterministic recovery decision", t => {
    const state = fixture(t);
    const { vault, locks, preview, configOptions } = state;
    const script = [
      'import { executeAppTool } from "' + new URL("../src/app-router.mjs", import.meta.url).href + '";',
      'import { DeleteTokenStore } from "' + new URL("../src/governance.mjs", import.meta.url).href + '";',
      "const { preview, configOptions, at } = JSON.parse(process.argv[1]);",
      "const options = { configOptions, deleteTokens: new DeleteTokenStore(),",
      "  onDeleteStep(step) { if (step === at) process.exit(86); } };",
      'const call = args => executeAppTool("iris_app_manage", args, options);',
      "const { confirmToken, noteRev } = (await call(preview)).structuredContent.data;",
      'await call({ ...preview, action: "confirmDelete", confirmToken, expectedRev: noteRev, forceProtectedCrops: true });',
    ].join("\n");
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script,
      JSON.stringify({ preview, configOptions, at })], { timeout: 15000, windowsHide: true, encoding: "utf8" });
    assert.ifError(child.error);
    assert.equal(child.status, 86, child.stderr);
    assert.ok(locks.every(file => fs.existsSync(file)));
    assert.throws(() => vault.rebuildIndex(), /timed out/i);
    // Offline only: the isolated child is dead. No lock takeover in production.
    for (const lock of locks.slice().reverse()) {
      for (const owner of fs.readdirSync(lock)) {
        assert.match(owner, /^[0-9]+-[a-f0-9-]{36}$/);
        fs.rmdirSync(path.join(lock, owner));
      }
      fs.rmdirSync(lock);
    }
    assertDiagnostic(t, state);
    rebuildTwice(state, at === "afterBlob");
  });
}

test("intent unlink EIO after effective removal still finishes the pending-directory barrier", async t => {
  const state = fixture(t);
  const { vault, intent } = state;
  const unlink = fs.unlinkSync;
  const sync = t.mock.method(IrisVault.prototype, "syncDir");
  let removed = false;
  t.mock.method(fs, "unlinkSync", file => {
    unlink(file);
    if (file === intent) {
      removed = true;
      sync.mock.resetCalls();
      throw io();
    }
  });
  const { data } = await state.remove();
  assert.ok(removed && data.deleteCommitted && data.noteRemoved);
  assert.equal(data.pendingRecovery, false);
  assert.ok(sync.mock.calls.some(c => c.arguments[0] === vault.pendingDir));
  rebuildTwice(state, true);
});

test("last directory sync failure remains non-retryable and explicit rebuild retries the empty barrier", async t => {
  const state = fixture(t);
  const { vault, intent } = state;
  let attempts = 0;
  const sync = IrisVault.prototype.syncDir;
  t.mock.method(IrisVault.prototype, "syncDir", function(dir) {
    if (dir === vault.pendingDir && !fs.existsSync(intent) && ++attempts === 1) throw io();
    return sync.call(this, dir);
  });
  const { data } = await state.remove();
  assert.equal(fs.existsSync(intent), false);
  assert.ok(data.deleteCommitted && data.noteRemoved && data.dirSyncFailed);
  assert.equal(data.retryable, false);
  assert.equal(data.pendingRecovery, true); // removal not confirmed durable yet
  assert.equal(data.recovery, "rebuild-index");
  rebuildTwice(state, true);
  assert.ok(attempts >= 2);
});

for (const group of ["thumbsDir", "cropsDir"]) {
  test("cache directory sync failure stops before index replacement: " + group, async t => {
    const state = fixture(t);
    const sync = IrisVault.prototype.syncDir;
    t.mock.method(IrisVault.prototype, "syncDir", function(dir) {
      if (dir === state.vault[group]) throw io();
      return sync.call(this, dir);
    });
    const { error } = await state.remove();
    assert.ok(error.dirSyncFailed && error.pendingRecovery);
    assert.equal(error.indexUpdated, false);
    assert.equal(error.deleteCommitted, false);
    assertPair(state);
    rebuildTwice(state, false);
  });
}

test("stdout failure after a long escaped id: exact bounded receipt, one committed deletion, no replay", async t => {
  const state = fixture(t);
  const { vault, preview, sha256, locks } = state;
  const input = new PassThrough();
  const id = '"\\'.repeat(70000);
  const rpc = (method, params, id) => JSON.stringify({ jsonrpc: "2.0", method, id, params }) + "\n";
  const manage = (args, id) => rpc("tools/call", { name: "iris_app_manage", arguments: args }, id);
  const capabilities = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } };
  let received, stillLocked;
  const output = new Writable({ write(chunk, _, done) {
    const reply = JSON.parse(chunk.toString());
    if (reply.id === 2) {
      const data = reply.result?.structuredContent?.data;
      input.end(data ? manage(confirmation(preview, data), id) : "");
    } else if (reply.id === id) {
      received = reply.result;
      stillLocked = locks.some(file => fs.existsSync(file));
      return done(new Error("broken pipe"));
    }
    done();
  } });
  const server = startStdioServer({ input, output, vaultDir: vault.root });
  input.write(rpc("initialize", { capabilities, protocolVersion: "2025-11-25", clientInfo: { name: "delete", version: "1" } }, 1)
    + rpc("notifications/initialized") + manage(preview, 2));
  await assert.rejects(server, /broken pipe/);
  assert.equal(stillLocked, false);
  assert.deepEqual(received, { content: [], structuredContent: { ok: true, data: {
    ok: true, action: "confirmDelete", sha256, deleteCommitted: true, deleteGen: 1, indexUpdated: true,
    noteRemoved: true, cacheCleared: true, pendingRecovery: false, retryable: false,
  } } });
  assert.equal(readGenerations(vault.root).deleteGen, 1);
  assert.equal(readOperations(vault).items.filter(row => row.event === "record.delete").length, 1);
  rebuildTwice(state, true);
});

for (const target of ["intent", "index"]) {
  test("post-rename directory failure retains published " + target + " and never commits", async t => {
    const state = fixture(t);
    const { vault, intent, sha256 } = state;
    const sync = IrisVault.prototype.syncDir;
    let injected = false;
    const fault = t.mock.method(IrisVault.prototype, "syncDir", function (dir) {
      if (dir === (target === "intent" ? vault.pendingDir : vault.root) && fs.existsSync(intent)) {
        injected = true;
        throw io();
      }
      return sync.call(this, dir);
    });
    const result = await state.remove();
    fault.mock.restore();
    assert.ok(injected);
    assert.equal(result.ok, false);
    assert.equal(result.error.deleteCommitted, false);
    assert.equal(result.error.indexUpdated, target === "index");
    assert.equal(result.error.dirSyncFailed, true);
    assert.equal(result.error.pendingRecovery, true);
    assert.equal(fs.existsSync(intent), true);
    assert.equal(Object.hasOwn(json(vault.indexPath).items, sha256), target === "intent");
    assert.equal(readGenerations(vault.root).deleteGen, 0);
    rebuildTwice(state, false);
  });
}

test("post-rename generation syncDir failure retains persisted deleteGen on the error receipt", async t => {
  const state = fixture(t);
  const { vault, intent, sha256 } = state;
  const sync = IrisVault.prototype.syncDir;
  let injected = false;
  const fault = t.mock.method(IrisVault.prototype, "syncDir", function (dir) {
    if (dir === vault.root && fs.existsSync(path.join(vault.root, ".iris-generations.json"))) {
      injected = true;
      throw io();
    }
    return sync.call(this, dir);
  });
  const result = await state.remove();
  fault.mock.restore();
  assert.ok(injected);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "GENERATION_WRITE_FAILED");
  assert.equal(result.error.deleteCommitted, false);
  assert.equal(result.error.indexUpdated, true);
  assert.equal(result.error.dirSyncFailed, true);
  assert.equal(result.error.pendingRecovery, true);
  assert.equal(result.error.deleteGen, 1);
  assert.equal(fs.existsSync(intent), true);
  assert.equal(Object.hasOwn(json(vault.indexPath).items, sha256), false);
  assert.equal(readGenerations(vault.root).deleteGen, 1);
  rebuildTwice(state, false);
});

test("blob unlink reports EIO after it has taken effect: return the commit fact, recover 010", async t => {
  const state = fixture(t);
  const unlink = fs.unlinkSync;
  const fault = t.mock.method(fs, "unlinkSync", file => {
    unlink(file);
    if (file === state.blob) throw io();
  });
  const result = await state.remove();
  fault.mock.restore();
  assert.equal(result.ok, true);
  assert.equal(result.data.deleteCommitted, true);
  assert.equal(result.data.noteRemoved, false);
  assert.equal(result.data.pendingRecovery, true);
  assert.equal(result.data.retryable, false);
  assertDiagnostic(t, state);
  rebuildTwice(state, true);
});

test("CLI verify leaves a 010 scene and logs untouched; only explicit rebuild-index clears it", async t => {
  const state = fixture(t);
  const { vault, intent } = state;
  await interrupt(state, "afterBlob");
  const run = (command, expectedStatus) => {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("../src/cli.mjs", import.meta.url)),
      command, "--vault", vault.root], { timeout: 15000, windowsHide: true, encoding: "utf8" });
    assert.ifError(child.error);
    assert.equal(child.status, expectedStatus, child.stderr);
    return JSON.parse(child.stdout);
  };
  const before = scene(vault), log = readOperations(vault);
  const report = run("verify", 1);
  assert.equal(report.code, "DELETE_PENDING");
  assert.match(report.errors.join(" "), /delete 010/i);
  assert.equal(report.checkedBlobs, 1); // still audits sibling
  assert.deepEqual(scene(vault), before);
  assert.deepEqual(readOperations(vault), log);
  assert.equal(run("rebuild-index", 0).rebuiltItems, 1);
  assert.equal(fs.existsSync(intent), false);
  assert.equal(run("verify", 0).ok, true);
});

test("110: a backfill must not invalidate a legacy note digest if rebuild intent cleanup fails", async t => {
  const state = fixture(t);
  const { vault, sha256, intent, note } = state;
  const legacy = json(note);
  delete legacy.image.bitDepth;
  delete legacy.image.exifOrientation;
  delete legacy.seenCount;
  save(note, legacy);
  const before = read(note);
  await interrupt(state, "afterIndex");
  const fault = t.mock.method(vault, "removeIntent", () => { throw io(); });
  const failed = vault.rebuildIndex();
  fault.mock.restore();
  assert.equal(failed.pendingRecovery, true);
  assert.deepEqual(read(note), before);
  assert.equal(json(intent).noteDigest, sha256Buffer(before));
  assert.ok(json(vault.indexPath).items[sha256]);
  assert.equal(vault.rebuildIndex().rebuiltItems, 2);
  assert.equal(fs.existsSync(intent), false);
  assert.equal(json(note).image.bitDepth, 8);
  assert.equal(json(note).seenCount, 1);
  assert.equal(vault.verify().ok, true);
});
