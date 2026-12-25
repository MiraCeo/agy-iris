import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deployRuntime } from "../scripts/deployment.mjs";
import { upgradeCases } from "./upgrade-vault.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const worker = fileURLToPath(new URL("fixtures/interrupted-install.mjs", import.meta.url));
const manifest = ".agy-iris-manifest.json";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const save = (file, data) => fs.writeFileSync(file, JSON.stringify(data));

function snapshot(dir) {
  return Object.fromEntries(fs.readdirSync(dir, { withFileTypes: true }).map(ent => {
    const file = path.join(dir, ent.name);
    return [ent.name, ent.isDirectory() ? snapshot(file) : sha(fs.readFileSync(file))];
  }));
}

function layout(t) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-deploy-tx-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const parent = path.join(tmp, "plugins");
  const target = path.join(parent, "agy-iris");
  const canonical = process.platform === "win32" ? target.toLowerCase() : target;
  const prefix = path.join(parent, ".agy-iris-deploy-" + sha(canonical));
  return { target, canonical, tmp, lock: prefix + ".lock", tx: prefix + ".tx.json" };
}

function setup(t, legacy = false) {
  const state = layout(t);
  const { target } = state;
  const control = path.join(target, manifest);
  deployRuntime(root, target);
  if (legacy) {
    fs.unlinkSync(control);
    fs.unlinkSync(path.join(target, "assets", "app.html"));
    for (const mod of ["app-router", "app-catalog", "app-upload", "app-images", "image-worker", "prewarm",
      "operation-log", "index-query", "consumption", "config", "governance", "conversation-aliases", "crop-evidence", "cache-maintenance"]) {
      fs.unlinkSync(path.join(target, "src", mod + ".mjs"));
    }
    for (const name of ["plugin.json", "package.json"]) {
      const file = path.join(target, name);
      const pkg = json(file);
      pkg.version = "0.1.2";
      if (pkg.dependencies) pkg.dependencies["jpeg-js"] = "^0.4.4";
      save(file, pkg);
    }
  } else {
    const prior = json(control);
    for (const rel of ["src/cli.mjs", "src/shared.mjs"]) {
      const file = path.join(target, rel);
      fs.appendFileSync(file, "\n// previous release\n");
      prior.files[rel] = sha(fs.readFileSync(file));
    }
    save(control, prior);
  }
  return { ...state, before: snapshot(target) };
}

function run({ tmp, target }, at) {
  const log = path.join(tmp, "result");
  const fd = fs.openSync(log, "w");
  try {
    const proc = spawnSync(process.execPath, [worker, target, at], {
      stdio: ["ignore", fd, fd], cwd: tmp, windowsHide: true, timeout: 30_000,
      env: { ...process.env, HOME: tmp, USERPROFILE: tmp, AGY_IRIS_VAULT: path.join(tmp, "vault"),
        AGY_IRIS_CONFIG: path.join(tmp, "config", "config.json") },
    });
    assert.ifError(proc.error);
    assert.equal(proc.status, at === "finalization" ? 1 : 86, fs.readFileSync(log, "utf8"));
  } finally {
    fs.closeSync(fd);
  }
  return fs.readFileSync(log, "utf8");
}

function diagnose({ target, tx }, phase) {
  const current = snapshot(target);
  const saved = fs.readFileSync(tx);
  assert.throws(() => deployRuntime(root, target), err => {
    assert.equal(err.phase, phase, err.message);
    assert.equal(err.transactionPath, tx);
    assert.equal(err.recovery, "offline-deployment-recovery");
    if (phase !== "invalid") assert.equal(err.backupPath, json(tx).backupPath);
    return true;
  });
  assert.deepEqual(fs.readFileSync(tx), saved);
  assert.deepEqual(snapshot(target), current);
}

for (const phase of ["unchanged", "partial", "committed"]) {
  test(`in-place hard stop: identify ${phase} from physical evidence, never steal the lock or rewrite the target`, t => {
    const state = setup(t);
    const { target, tx, canonical, lock, before } = state;
    run(state, phase);
    const record = json(tx);
    assert.equal(record.canonicalTarget, canonical);
    assert.ok(record.transactionId);
    assert.equal(record.phase, "applying");
    assert.equal(record.oldManifestDigest, before[manifest]);
    assert.notEqual(record.oldManifestDigest, record.newManifestDigest);
    assert.deepEqual(snapshot(record.backupPath), before);
    const marker = path.join(lock, "owner");
    const owner = fs.readFileSync(marker);
    assert.throws(() => deployRuntime(root, target), err => err.details?.transactionPath === tx && /locked/i.test(err.message));
    assert.deepEqual(fs.readFileSync(marker), owner);
    // Simulate explicit offline recovery only after the child is known dead.
    fs.unlinkSync(marker);
    fs.rmdirSync(lock);
    diagnose(state, phase);
    diagnose(state, phase);
    if (phase === "partial") {
      const live = snapshot(target);
      assert.notEqual(live.src["cli.mjs"], before.src["cli.mjs"]);
      assert.equal(live.src["shared.mjs"], before.src["shared.mjs"]);
      fs.appendFileSync(path.join(target, "src", "cli.mjs"), "\n// third party");
      diagnose(state, "conflict");
      save(tx, { ...record, backupPath: path.join(state.tmp, "untrusted") });
      diagnose(state, "invalid");
      save(tx, record);
      fs.appendFileSync(path.join(record.backupPath, "src", "shared.mjs"), "\n// damaged copy");
      diagnose(state, "invalid");
    }
  });
}

for (const { rev, version, load } of upgradeCases) {
  test(`${rev.slice(0, 7)} v${version} → v0.4.3: interrupted in-place upgrades retain exact historical evidence on either side of manifest publication`,
    t => interruptedUpgrade(t, version, load));
}

async function interruptedUpgrade(t, version, load) {
  const first = layout(t);
  const history = await load(t, first.tmp, path.join(first.tmp, "vault"));
  if (!history) return;
  for (const [phase, state] of [["partial", first], ["committed", layout(t)]]) {
    const { tmp, target, lock, tx } = state;
    history.old.deployRuntime(history.source, target, path.join(tmp, "vault"));
    const before = snapshot(target);
    assert.equal(json(path.join(target, manifest)).version, version);
    assert.equal(Boolean(before.src["governance.mjs"]), version !== "0.3.2");
    run(state, phase);
    const record = json(tx);
    assert.equal(record.oldManifestDigest, before[manifest]);
    assert.deepEqual(snapshot(record.backupPath), before);
    const live = snapshot(target);
    assert.equal(live[manifest], phase === "committed" ? record.newManifestDigest : record.oldManifestDigest);
    assert.equal(json(path.join(target, manifest)).version, phase === "committed" ? "0.4.3" : version);
    if (phase === "committed") {
      assert.equal(live.src["governance.mjs"], sha(fs.readFileSync(path.join(root, "src/governance.mjs"))));
      assert.notEqual(live.assets["app.html"], before.assets["app.html"]);
      assert.equal(live.assets["app.html"], sha(fs.readFileSync(path.join(root, "assets/app.html"))));
    }
    // The fixture process has exited; simulate offline removal of its own lock only.
    fs.unlinkSync(path.join(lock, "owner"));
    fs.rmdirSync(lock);
    diagnose(state, phase);
    assert.deepEqual(snapshot(record.backupPath), before);
    assert.equal(fs.existsSync(path.join(tmp, "vault")), false);
  }
}

test("completed in-place deployment keeps its receipt, transaction and backup when tx unlink fails", t => {
  const state = setup(t);
  const { target, tx, before } = state;
  const { renameSync, unlinkSync } = fs;
  const busy = t.mock.method(fs, "renameSync", (src, dest) => {
    if (src === target) throw Object.assign(new Error("busy"), { code: "EPERM" });
    renameSync(src, dest);
  });
  const fault = t.mock.method(fs, "unlinkSync", file => {
    if (file === tx) throw new Error("tx unlink fault");
    unlinkSync(file);
  });
  const result = deployRuntime(root, target);
  busy.mock.restore();
  fault.mock.restore();
  assert.equal(result.published, true);
  assert.equal(result.cleanupCompleted, false);
  assert.equal(result.lockReleased, true);
  assert.equal(result.recovery, "offline-deployment-recovery");
  assert.match(result.cleanupError, /tx unlink fault/);
  assert.deepEqual(snapshot(result.backupPath), before);
  assert.equal(json(tx).phase, "committed");
  diagnose(state, "committed");
});

test("CLI: migration success survives simultaneous staging cleanup and deploy unlock failures", t => {
  const state = setup(t, true);
  const receipt = JSON.parse(run(state, "finalization"));
  assert.equal(receipt.published, true);
  assert.equal(receipt.mode, "in-place");
  assert.equal(receipt.targetDir, state.target);
  assert.equal(receipt.version, "0.4.3");
  assert.equal(receipt.cleanupCompleted, false);
  assert.equal(receipt.lockReleased, false);
  assert.equal(receipt.retryable, false);
  assert.equal(receipt.recovery, "offline-deployment-recovery");
  assert.match(receipt.cleanupError, /cleanup fault/);
  assert.match(receipt.lockError, /release fault/);
  assert.ok(fs.existsSync(receipt.stagingPath));
  assert.ok(fs.existsSync(state.lock));
  assert.ok(!fs.existsSync(state.tx));
  assert.deepEqual(snapshot(receipt.backupPath), state.before);
  assert.equal(json(path.join(state.target, manifest)).version, receipt.version);
});

test("hard stop immediately after exclusive tx publication recognizes only the matching temp inode", t => {
  const state = setup(t);
  const { target, lock, tx, before } = state;
  run(state, "tx-link");
  assert.deepEqual(snapshot(target), before);
  assert.equal(fs.lstatSync(tx).nlink, 2);
  fs.unlinkSync(path.join(lock, "owner"));
  fs.rmdirSync(lock);
  diagnose(state, "unchanged");
  const parent = path.dirname(tx);
  const name = fs.readdirSync(parent).find(n => n.startsWith("." + path.basename(tx) + "."));
  fs.renameSync(path.join(parent, name), path.join(parent, "unrelated-hardlink"));
  diagnose(state, "invalid");
});

test("a junction substituted after backup cannot redirect the first in-place write", t => {
  const { tmp, target, before } = setup(t);
  const elsewhere = path.join(tmp, "elsewhere");
  const original = path.join(tmp, "original");
  fs.cpSync(target, elsewhere, { recursive: true });
  const { renameSync, linkSync } = fs;
  const busy = t.mock.method(fs, "renameSync", (from, to) => {
    if (from === target) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    renameSync(from, to);
  });
  const redirect = t.mock.method(fs, "linkSync", (from, to) => {
    linkSync(from, to);
    if (!to.endsWith(".tx.json")) return;
    renameSync(target, original);
    fs.symlinkSync(elsewhere, target, "junction");
  });
  assert.throws(() => deployRuntime(root, target), /root changed/);
  redirect.mock.restore();
  busy.mock.restore();
  assert.ok(fs.lstatSync(target).isSymbolicLink());
  assert.deepEqual(snapshot(elsewhere), before);
  assert.deepEqual(snapshot(original), before);
});

test("partial staging cleanup never advertises a damaged temporary backup as restorable", t => {
  const { target } = setup(t);
  const remove = fs.rmSync;
  const fault = t.mock.method(fs, "rmSync", (dir, opts) => {
    if (!path.basename(String(dir)).startsWith(".agy-iris-staging-")) return remove(dir, opts);
    fs.unlinkSync(path.join(dir, "previous", "plugin.json"));
    throw new Error("interrupted while cleaning previous");
  });
  const result = deployRuntime(root, target);
  fault.mock.restore();
  assert.equal(result.published, true);
  assert.equal(result.cleanupCompleted, false);
  assert.equal(result.lockReleased, true);
  assert.equal(result.backupPath, undefined);
  assert.match(result.backupError, /Incomplete/);
  assert.match(result.cleanupError, /cleaning previous/);
  assert.ok(fs.existsSync(result.stagingPath));
});
