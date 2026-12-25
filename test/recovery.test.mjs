import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { cropRef, overviewRef } from "../src/imaging.mjs";
import { IrisVault, sha256Buffer } from "../src/vault.mjs";

const writer = fileURLToPath(new URL("./fixtures/crash-writer.mjs", import.meta.url));
const entry = { level: "overview", content: "once" };
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value));

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-recovery-"));
  t.after(() => fs.rmSync(tmp, { force: true, recursive: true }));
  const vault = new IrisVault(path.join(tmp, "vault"), { lockTimeoutMs: 50 });
  const file = path.join(tmp, "sample.png");
  const bytes = PNG.sync.write(new PNG({ width: 7, height: 3 }));
  fs.writeFileSync(file, bytes);
  const sha = sha256Buffer(bytes);
  const note = vault.absPath(vault.noteRelPath(sha));
  const blob = vault.absPath(vault.blobRelPath(sha, "png"));
  const intent = path.join(vault.pendingDir, sha + ".json");
  return { tmp, vault, file, sha, note, blob, intent };
}

function offline(vault) {
  // Only after the fixture writer has exited. No production lock takeover API.
  for (const owner of fs.readdirSync(vault.lockPath)) {
    assert.match(owner, /^\d+-[0-9a-f-]{36}$/);
    fs.rmdirSync(path.join(vault.lockPath, owner));
  }
  fs.rmdirSync(vault.lockPath);
}

function crash({ vault, file }, at, { keepLock = false } = {}) {
  const child = spawnSync(process.execPath, [writer, vault.root, file, at], {
    stdio: "inherit", windowsHide: true, timeout: 15_000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 86, at);
  if (at === "unlock") assert.ok(!fs.existsSync(vault.lockPath));
  else if (!keepLock) offline(vault);
}

for (const at of ["staged", "pending", "blob", "note", "index", "cleanup", "owner", "unlock"]) {
  test(`abrupt exit after ${at}: verify is diagnostic; two recoveries never replay the edit`, t => {
    const state = fixture(t);
    const { vault, sha, intent, note, blob } = state;
    crash(state, at);
    const committed = !["staged", "pending"].includes(at);
    assert.equal(fs.existsSync(blob), committed);
    assert.equal(fs.existsSync(note), committed && at !== "blob");
    assert.equal(fs.existsSync(vault.indexPath), committed && !["blob", "note"].includes(at));
    let raw = fs.existsSync(note) ? fs.readFileSync(note) : null;
    const pending = ["pending", "blob", "note", "index"].includes(at);
    assert.equal(fs.existsSync(intent), pending);
    if (pending) {
      const doc = json(intent);
      assert.deepEqual(Object.keys(doc).sort(), ["kind", "note", "noteDigest", "operationId", "schemaVersion", "sha256"]);
      assert.equal(doc.noteDigest, sha256Buffer(JSON.stringify(doc.note)));
      assert.equal(doc.kind, "create");
      assert.equal(doc.sha256, sha);
      assert.equal(doc.note.observations[0].id, "obs_1");
      const diagnostic = vault.verify();
      assert.match(diagnostic.errors.join(" "), /pending/i);
      assert.notEqual(diagnostic.code, "HARDLINK_REPAIR_REQUIRED");
      assert.deepEqual(json(intent), doc);
      assert.equal(fs.existsSync(note), committed && at !== "blob");
    }
    for (let i = 0; i < 2; i++) {
      const index = vault.loadIndex();
      assert.equal(fs.existsSync(intent), false);
      assert.deepEqual(Object.keys(index.items), committed ? [sha] : []);
      if (committed) {
        raw ??= fs.readFileSync(note);
        assert.deepEqual(fs.readFileSync(note), raw);
        const saved = vault.readNote(sha).note;
        assert.equal(saved.seenCount, 1);
        assert.equal(saved.userTitle, "Pinned");
        assert.deepEqual(saved.observations.map(o => [o.id, o.text]), [["obs_1", "once"]]);
      }
    }
    // The blob staging link lives through the entire commit, including
    // the first note link and index publication, until finally runs.
    if (!["blob", "note", "index", "cleanup"].includes(at)) {
      assert.equal(vault.verify().ok, true);
      assert.equal(vault.rebuildIndex().ok, true);
      return;
    }
    const noteLinks = Number(at === "note");
    const diagnostic = vault.verify();
    assert.equal(diagnostic.ok, false);
    assert.equal(diagnostic.code, "HARDLINK_REPAIR_REQUIRED");
    assert.equal(diagnostic.repairRequired, true);
    assert.equal(diagnostic.repairableBlobLinks, 1);
    assert.equal(diagnostic.repairableNoteLinks, noteLinks);
    assert.match(diagnostic.errors.join(" "), /rebuild-index --repair-links/);
    assert.deepEqual(vault.verifyReadOnly(), diagnostic);
    const index = fs.readFileSync(vault.indexPath);
    assert.throws(() => vault.rebuildIndex(), /--repair-links/);
    assert.deepEqual(fs.readFileSync(vault.indexPath), index);
    assert.equal(fs.lstatSync(blob).nlink, 2);
    assert.equal(fs.lstatSync(note).nlink, 1 + noteLinks);
    const repaired = vault.rebuildIndex({ repairLinks: true });
    assert.equal(repaired.repairedBlobLinks, 1);
    assert.equal(repaired.repairedNoteLinks, noteLinks);
    assert.equal(fs.lstatSync(blob).nlink, 1);
    assert.equal(fs.lstatSync(note).nlink, 1);
    assert.equal(vault.verify().ok, true);
    assert.equal(overviewRef(vault, sha, { ruler: true }).ruler, true);
    const crop = cropRef(vault, sha, { boxes: [{ x: 1, y: 0, w: 2, h: 3 }] });
    assert.equal(crop.crops[0].size, "2x3");
    const target = vault.readDeleteTarget(sha);
    assert.equal(target.state, "111");
    assert.equal(target.noteRev, sha256Buffer(raw));
    const again = vault.rebuildIndex({ repairLinks: true });
    assert.equal(again.repairedBlobLinks, 0);
    assert.equal(again.repairedNoteLinks, 0);
    assert.equal(sha256Buffer(fs.readFileSync(blob)), sha);
    assert.deepEqual(fs.readFileSync(note), raw);
    const saved = vault.loadNoteWithRevision(sha);
    assert.equal(saved.noteRev, target.noteRev);
    assert.equal(saved.note.seenCount, 1);
    assert.deepEqual(saved.note.observations.map(o => o.id), ["obs_1"]);
  });
}

test("direct repair never takes over the crashed writer's lock or clears the intent on refusal", t => {
  const state = fixture(t);
  const { vault, intent, blob, note, sha } = state;
  crash(state, "note", { keepLock: true });
  const owner = fs.readdirSync(vault.lockPath);
  const pending = fs.readFileSync(intent);
  const raw = fs.readFileSync(note);
  assert.throws(() => vault.rebuildIndex({ repairLinks: true }), {
    code: "VAULT_BUSY", message: /Timed out/, details: { code: "VAULT_BUSY", retryable: true },
  });
  assert.deepEqual(fs.readdirSync(vault.lockPath), owner);
  offline(vault);
  assert.throws(() => vault.rebuildIndex(), /--repair-links/);
  assert.deepEqual(fs.readFileSync(intent), pending);
  assert.equal(fs.existsSync(vault.indexPath), false);
  assert.equal(fs.lstatSync(blob).nlink, 2);
  assert.equal(fs.lstatSync(note).nlink, 2);
  const repaired = vault.rebuildIndex({ repairLinks: true });
  assert.equal(repaired.repairedBlobLinks, 1);
  assert.equal(repaired.repairedNoteLinks, 1);
  assert.equal(fs.existsSync(intent), false);
  assert.deepEqual(fs.readFileSync(note), raw);
  assert.equal(vault.loadIndex().items[sha].seenCount, 1);
  assert.equal(vault.verify().ok, true);
});

test("reindex recovers only the authoritative state on either side of note rename", t => {
  for (const at of ["pending", "note", "index"]) {
    const state = fixture(t);
    const { vault, file, sha, intent, note } = state;
    vault.ingestFile(file, { userTitle: "Original" });
    crash(state, at);
    const doc = json(intent);
    assert.deepEqual(Object.keys(doc).sort(), ["kind", "operationId", "schemaVersion", "sha256"]);
    assert.equal(doc.kind, "reindex");
    const original = fs.readFileSync(note);
    const expected = at === "pending" ? 0 : 1;
    for (let i = 0; i < 2; i++) {
      const saved = vault.readNote(sha).note;
      assert.equal(saved.userTitle, "Original");
      assert.equal(saved.seenCount, 1 + expected);
      assert.equal(saved.observations.length, expected);
      assert.equal(vault.loadIndex().items[sha].seenCount, 1 + expected);
      assert.deepEqual(fs.readFileSync(note), original);
      assert.equal(fs.existsSync(intent), false);
    }
  }
});

test("create completion respects an existing authoritative note and rebuilds every pair if index is gone", t => {
  const state = fixture(t);
  const { vault, file, note, sha } = state;
  const other = path.join(state.tmp, "other.png");
  fs.writeFileSync(other, PNG.sync.write(new PNG({ width: 3, height: 2 })));
  const prior = vault.ingestFile(other, { userTitle: "Prior" });
  crash(state, "note");
  fs.unlinkSync(vault.indexPath);
  save(note, { ...json(note), userTitle: "Authoritative" });
  const before = fs.readFileSync(note);
  const { items } = vault.loadIndex();
  assert.equal(items[prior.sha256].userTitle, "Prior");
  assert.equal(items[sha].userTitle, "Authoritative");
  assert.deepEqual(fs.readFileSync(note), before);
  assert.ok(fs.existsSync(file));
  assert.equal(vault.verify().code, "HARDLINK_REPAIR_REQUIRED");
  vault.rebuildIndex({ repairLinks: true });
  assert.deepEqual(fs.readFileSync(note), before);
  assert.equal(vault.verify().ok, true);
});

test("invalid pending names, SHA, schema, draft, impossible BNI states and orphans stop recovery", t => {
  const state = fixture(t);
  const { vault, intent, file, note, sha, blob } = state;
  crash(state, "index");
  const draft = json(intent);
  const origNote = fs.readFileSync(note);
  const index = json(vault.indexPath);
  const invalid = { ...draft.note, blobRelPath: "../escape" };
  for (const bad of [
    { ...draft, schemaVersion: 2 }, { ...draft, phase: 1 }, { ...draft, sha256: "0".repeat(64) },
    { ...draft, noteDigest: "0".repeat(64) }, { ...draft, note: invalid, noteDigest: sha256Buffer(JSON.stringify(invalid)) },
  ]) {
    save(intent, bad);
    assert.throws(() => vault.loadIndex(), /pending/i);
    assert.throws(() => vault.rebuildIndex(), /pending/i);
    assert.deepEqual(json(vault.indexPath), index);
    assert.deepEqual(fs.readFileSync(note), origNote);
  }
  save(intent, draft);
  const wrong = path.join(vault.pendingDir, "wrong.json");
  fs.renameSync(intent, wrong);
  assert.throws(() => vault.loadIndex(), /pending/i);
  fs.renameSync(wrong, intent);
  save(vault.indexPath, { ...index, items: { [sha]: { ...index.items[sha], userTitle: "drift" } } });
  assert.throws(() => vault.loadIndex(), /projection/);
  save(vault.indexPath, index);
  fs.writeFileSync(blob, Buffer.alloc(100));
  assert.throws(() => vault.loadIndex(), /SHA-256/);
  for (const [b, n, i] of [[0,0,1], [0,1,0], [0,1,1], [1,0,1]]) {
    if (b) fs.copyFileSync(file, blob); else fs.rmSync(blob, { force: true });
    if (n) fs.writeFileSync(note, origNote); else fs.rmSync(note, { force: true });
    save(vault.indexPath, i ? index : { ...index, items: {} });
    assert.throws(() => vault.loadIndex(), /Inconsistent pending/);
    assert.ok(fs.existsSync(intent));
  }
  save(vault.indexPath, { ...index, items: {} });
  fs.unlinkSync(intent);
  assert.throws(() => vault.ingestFile(file), /orphan/);
  assert.throws(() => vault.rebuildIndex(), /orphan/);
  assert.equal(fs.existsSync(note), false);
});

test("a failed note commit discloses publication and recovery; a failed pending unlink preserves the receipt", t => {
  const { vault, file, sha, note, intent } = fixture(t);
  const link = fs.linkSync;
  const fault = t.mock.method(fs, "linkSync", (src, dst) => {
    if (dst === note) throw new Error("note IO");
    return link(src, dst);
  });
  assert.throws(() => vault.appendNote(file, entry), err =>
    err.message === "note IO" && err.details.blobPublished === true && err.details.noteCommitted === false &&
    err.details.retryable === false && err.details.pendingRecovery === true && err.details.sha256 === sha);
  fault.mock.restore();
  assert.equal(vault.readNote(sha).note.observations.length, 1);
  const unlink = fs.unlinkSync;
  const cleanup = t.mock.method(fs, "unlinkSync", path => {
    if (path === intent) throw new Error("cleanup IO");
    unlink(path);
  });
  const receipt = vault.appendNote(sha, entry);
  cleanup.mock.restore();
  assert.equal(receipt.noteCommitted, true);
  assert.equal(receipt.indexUpdated, true);
  assert.equal(receipt.pendingRecovery, true);
  assert.equal(receipt.retryable, false);
  assert.equal(receipt.lastId, "obs_2");
  for (let i = 0; i < 2; i++) assert.equal(vault.readNote(sha).note.observations.length, 2);
});

test("owner and lock deletion faults preserve committed receipts, projection recovery and the primary error", t => {
  for (const owner of [true, false]) {
    const { vault, file, sha } = fixture(t);
    vault.ingestFile(file, { userTitle: "Pinned" });
    const rmdir = fs.rmdirSync;
    const fail = () => t.mock.method(fs, "rmdirSync", p => {
      if ((owner ? path.dirname(p) : p) === vault.lockPath) throw new Error("unlock IO");
      rmdir(p);
    });
    for (const indexFail of [false, true]) {
      const lock = fail();
      const index = indexFail && t.mock.method(vault, "saveIndex", () => { throw new Error("index IO"); });
      const r = vault.appendNote(sha, entry);
      lock.mock.restore();
      if (index) index.mock.restore();
      assert.equal(r.lockReleased, false);
      assert.equal(r.lockRecovery, "offline-lock-recovery");
      assert.equal(r.retryable, false);
      assert.equal(r.indexUpdated, !indexFail);
      assert.equal(r.recovery, indexFail ? "rebuild-index" : undefined);
      assert.equal(r.noteCommitted, true);
      assert.equal(r.userTitle, "Pinned");
      assert.equal(r.lastId, indexFail ? "obs_2" : "obs_1");
      assert.throws(() => vault.withLock(() => {}), /Timed out/);
      offline(vault);
      assert.equal(vault.readNote(sha).note.observations.length, indexFail ? 2 : 1);
    }
    const lock = fail();
    assert.throws(() => vault.appendNote(sha, { ...entry, content: "" }), err =>
      /must not be empty/.test(err.message) && err.details.lockReleased === false && err.details.lockError === "unlock IO");
    lock.mock.restore();
    offline(vault);
  }
});

test("reindex ignores only its stale projection; no valid authoritative pair means no replay", t => {
  const state = fixture(t);
  const { vault, sha, file, note, intent } = state;
  vault.ingestFile(file, { userTitle: "Pinned" });
  crash(state, "note");
  const old = json(vault.indexPath);
  old.items[sha].noteStatus = "broken projection";
  save(vault.indexPath, old);
  const saved = fs.readFileSync(note);
  fs.unlinkSync(note);
  assert.throws(() => vault.rebuildIndex(), /Missing authoritative/);
  assert.deepEqual(json(vault.indexPath), old);
  assert.equal(fs.existsSync(intent), true);
  fs.writeFileSync(note, saved);
  assert.equal(vault.loadIndex().items[sha].noteStatus, "overview");
  assert.deepEqual(fs.readFileSync(note), saved);
  assert.equal(vault.verify().ok, true);
});

test("a note appearing at first publication is never replaced, even in the last syscall", t => {
  const { vault, sha, file, note, intent } = fixture(t);
  const link = fs.linkSync;
  const race = t.mock.method(fs, "linkSync", (src, dest) => {
    if (dest === note) save(note, { ...json(intent).note, userTitle: "Already here" });
    link(src, dest);
  });
  assert.throws(() => vault.ingestFile(file), err => err.details?.blobPublished && !err.details.noteCommitted);
  race.mock.restore();
  const before = fs.readFileSync(note);
  assert.equal(vault.readNote(sha).note.userTitle, "Already here");
  assert.deepEqual(fs.readFileSync(note), before);
});

test("a recovery unlock fault propagates to readers; a path edit cannot wait on its own stranded lock", t => {
  for (const command of ["read", "index", "edit"]) {
    const state = fixture(t);
    const { vault, sha, file } = state;
    crash(state, "blob");
    const rmdir = fs.rmdirSync;
    const fault = t.mock.method(fs, "rmdirSync", dir => {
      if (dir === vault.lockPath) throw new Error("unlock IO");
      rmdir(dir);
    });
    if (command === "edit") {
      assert.throws(() => vault.resolveRef(file), err => err.details?.code === "LOCK_RECOVERY_REQUIRED");
    } else {
      const result = command === "index" ? vault.queryIndex() : vault.readNote(sha);
      assert.equal(result.lockReleased, false);
      assert.equal(result.lockRecovery, "offline-lock-recovery");
    }
    fault.mock.restore();
    offline(vault);
    assert.equal(vault.readNote(sha).note.seenCount, 1);
  }
});

test("inspect stops further writes but retains each slot after lock release fails", t => {
  const { vault, file, sha } = fixture(t);
  const rmdir = fs.rmdirSync;
  const fault = t.mock.method(fs, "rmdirSync", dir => {
    if (dir === vault.lockPath) throw new Error("unlock IO");
    rmdir(dir);
  });
  const attempts = t.mock.method(vault, "withLock");
  const [first, ...rest] = vault.inspect(Array(20).fill(file));
  fault.mock.restore();
  assert.equal(attempts.mock.callCount(), 1);
  assert.equal(first.noteCommitted, true);
  assert.equal(first.indexUpdated, true);
  assert.equal(first.lockReleased, false);
  assert.equal(first.retryable, false);
  assert.equal(rest.length, 19);
  assert.ok(rest.every(item => item.error && item.code === "LOCK_RECOVERY_REQUIRED"));
  offline(vault);
  assert.equal(vault.readNote(sha).note.seenCount, 1);
});

for (const target of ["blob", "note", "index"]) {
  test(`recovery retries ${target} directory sync before clearing even an already visible 111 intent`, t => {
    const { vault, file, sha, intent, note, blob } = fixture(t);
    const dirs = [path.dirname(blob), path.dirname(note), vault.root];
    const failedDir = dirs[["blob", "note", "index"].indexOf(target)];
    const flush = vault.syncDir.bind(vault);
    const calls = [];
    let fail = true;
    // Inject at the directory-fsync boundary even on Windows, where Node
    // cannot open a native directory fd. Normal file fsync remains real.
    t.mock.method(vault, "syncDir", dir => {
      calls.push(dir);
      if (dir === failedDir && fail) throw Object.assign(new Error("directory fsync failed"), { code: "EIO" });
      flush(dir);
    });
    if (target === "blob") {
      assert.throws(() => vault.appendNote(file, entry), err => err.details?.blobPublished && err.details.pendingRecovery);
    } else {
      const receipt = vault.appendNote(file, entry);
      assert.equal(receipt.pendingRecovery, true);
      assert.equal(receipt.noteCommitted, true);
      assert.equal(receipt.indexUpdated, target === "index");
    }
    const before = fs.readFileSync(intent);
    for (const recover of [() => vault.loadIndex(), () => vault.loadIndex(), () => vault.rebuildIndex()]) {
      calls.length = 0;
      assert.throws(recover, /directory fsync failed/);
      assert.ok(calls.includes(failedDir));
      assert.deepEqual(fs.readFileSync(intent), before);
      assert.equal(vault.verify().ok, false);
      assert.equal(json(note).observations.length, 1);
    }
    fail = false;
    calls.length = 0;
    const remove = vault.removeIntent.bind(vault);
    t.mock.method(vault, "removeIntent", path => {
      assert.deepEqual(calls.slice(-3), dirs);
      remove(path);
    });
    assert.equal(vault.loadIndex().items[sha].seenCount, 1);
    assert.equal(fs.existsSync(intent), false);
    assert.equal(vault.readNote(sha).note.observations.length, 1);
    assert.equal(vault.verify().ok, true);
  });
}

test("a multi-intent reindex syncs every shard before removing any intent", t => {
  const { vault, file, tmp } = fixture(t);
  const second = path.join(tmp, "second.png");
  fs.writeFileSync(second, PNG.sync.write(new PNG({ width: 13, height: 9 })));
  const pairs = [vault.ingestFile(file), vault.ingestFile(second)].sort((a, b) => a.sha256.localeCompare(b.sha256));
  assert.notEqual(path.dirname(pairs[0].notePath), path.dirname(pairs[1].notePath));
  for (const { sha256 } of pairs) save(path.join(vault.pendingDir, sha256 + ".json"), {
    schemaVersion: 1, kind: "reindex", operationId: sha256, sha256,
  });
  const flush = vault.syncDir.bind(vault);
  const fault = t.mock.method(vault, "syncDir", dir => {
    if (dir === path.dirname(pairs[1].notePath)) throw new Error("last directory fsync failed");
    flush(dir);
  });
  assert.throws(() => vault.rebuildIndex(), /last directory/);
  assert.equal(vault.pendingFiles().length, 2);
  fault.mock.restore();
  assert.equal(vault.rebuildIndex().rebuiltItems, 2);
  assert.equal(vault.pendingFiles().length, 0);
});

test("verify reports a nonexistent root without creating it or its ancestors", t => {
  const { tmp } = fixture(t);
  const absent = path.join(tmp, "not-initialized");
  const vault = new IrisVault(path.join(absent, "vault"));
  const locks = t.mock.method(vault, "withLock");
  const result = vault.verify();
  assert.equal(result.ok, false);
  assert.equal(result.code, "VAULT_NOT_FOUND");
  assert.match(result.errors[0], /does not exist/);
  assert.equal(locks.mock.callCount(), 0);
  assert.equal(fs.existsSync(absent), false);
});

test("verify lists interrupted temporary files alongside pending diagnostics without altering any of them", t => {
  const state = fixture(t);
  const { vault, intent, blob, note } = state;
  crash(state, "index");
  const paths = [path.dirname(blob), path.dirname(note), vault.pendingDir].map((dir, i) => {
    const file = path.join(dir, ".leftover.tmp");
    fs.writeFileSync(file, Buffer.alloc(100 + i, 97));
    return file;
  });
  const before = fs.readFileSync(intent);
  const result = vault.verify();
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /Pending/);
  assert.deepEqual(fs.readFileSync(intent), before);
  for (const [i, file] of paths.entries()) {
    assert.ok(result.temporaryFiles.some(item => item.path === file && item.bytes === 100 + i));
    assert.ok(result.warnings.some(w => w.includes(file) && w.includes(String(100 + i))));
    assert.deepEqual(fs.readFileSync(file), Buffer.alloc(100 + i, 97));
  }
  vault.loadIndex();
  const after = vault.verify();
  assert.equal(after.code, "HARDLINK_REPAIR_REQUIRED");
  assert.deepEqual(after.temporaryFiles, result.temporaryFiles);
  vault.rebuildIndex({ repairLinks: true });
  const repaired = vault.verify();
  assert.equal(repaired.ok, true);
  assert.deepEqual(repaired.temporaryFiles.map(file => file.path).sort(), paths.sort());
});

test("verify reports the primary audit error without acquiring or releasing a filesystem lock", t => {
  const { vault, file } = fixture(t);
  vault.ingestFile(file);
  fs.writeFileSync(vault.indexPath, "{");
  const lock = t.mock.method(vault, "withLock");
  const mkdir = t.mock.method(fs, "mkdirSync");
  const rmdir = t.mock.method(fs, "rmdirSync");
  const result = vault.verify();
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /JSON/);
  for (const spy of [lock, mkdir, rmdir]) assert.equal(spy.mock.callCount(), 0);
  assert.equal(fs.existsSync(vault.lockPath), false);
});
