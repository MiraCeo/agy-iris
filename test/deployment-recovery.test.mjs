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
    const config = path.join(target, "mcp_config.json");
    const legacyConfig = json(config);
    delete legacyConfig.mcpServers.iris.tools.iris_sheet;
    save(config, legacyConfig);
    for (const mod of ["app-router", "app-catalog", "app-upload", "app-images", "image-worker", "prewarm",
      "operation-log", "index-query", "consumption", "config", "governance", "conversation-aliases", "crop-evidence", "cache-maintenance",
      "canvas-pack", "conversation-history", "verified-scope", "sheet", "pack-grouping"]) {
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
  // In the double-rename gap there is no target. Compare the whole plugin
  // parent to catch accidental fresh installs, journal changes and lost staging.
  const parent = path.dirname(target);
  const current = snapshot(parent);
  const stamp = () => {
    const { ino, mtimeNs } = fs.lstatSync(tx, { bigint: true });
    return [ino, mtimeNs];
  };
  const original = stamp();
  let details;
  assert.throws(() => deployRuntime(root, target), err => {
    if (Array.isArray(phase)) assert.ok(phase.includes(err.phase), err.message);
    else assert.equal(err.phase, phase, err.message);
    assert.equal(err.transactionPath, tx);
    assert.equal(err.recovery, "offline-deployment-recovery");
    assert.equal(err.retryable, false);
    const record = json(tx);
    if (record.mode !== "atomic" && err.phase !== "invalid") assert.equal(err.backupPath, record.backupPath);
    details = err.details;
    return true;
  });
  assert.deepEqual(snapshot(parent), current);
  assert.deepEqual(stamp(), original);
  return details;
}

function verifyStaleLock({ lock, tx, target }) {
  const marker = path.join(lock, "owner");
  const owner = fs.readFileSync(marker);
  assert.throws(() => deployRuntime(root, target), err => err.details?.transactionPath === tx && /locked/i.test(err.message));
  assert.deepEqual(fs.readFileSync(marker), owner);
  // Simulate explicit offline removal only after the fixture child exited.
  fs.unlinkSync(marker);
  fs.rmdirSync(lock);
}

function identity(dir) {
  const { dev, ino } = fs.lstatSync(dir, { bigint: true });
  return `${dev}:${ino}`;
}

function atomicPaths({ target, tx, canonical }) {
  const record = json(tx);
  const parent = path.dirname(target);
  assert.equal(record.mode, "atomic");
  assert.equal(record.canonicalTarget, canonical);
  assert.match(record.transactionId, /^[a-zA-Z0-9]{6}$/);
  assert.equal(Object.hasOwn(record, "backupPath"), false);
  const staging = path.join(parent, ".agy-iris-staging-" + record.transactionId);
  assert.equal(record.parentIdentity, identity(parent));
  assert.equal(record.stagingIdentity, identity(staging));
  assert.match(record.oldTreeDigest, /^[a-f0-9]{64}$/);
  assert.match(record.newTreeDigest, /^[a-f0-9]{64}$/);
  const plan = path.join(staging, manifest);
  assert.equal(record.newManifestDigest, sha(fs.readFileSync(plan)));
  return { record, staging, plan, next: path.join(staging, "next"), previous: path.join(staging, "previous") };
}

for (const [stop, persisted, phase] of [
  ["atomic-prepared", "prepared", "unchanged"],
  ["atomic-after-move", "prepared", "partial"],
  ["atomic-after-publish", "previous-moved", "committed"],
]) {
  test(`atomic hard stop: ${stop} diagnoses ${phase} from the physical directories, not just ${persisted}`, t => {
    const state = setup(t);
    const { target, before, tmp, tx } = state;
    const oldIdentity = identity(target);
    run(state, stop);
    const { record, previous, next, plan, staging } = atomicPaths(state);
    assert.equal(record.phase, persisted);
    assert.equal(record.oldManifestDigest, before[manifest]);
    assert.notEqual(record.oldManifestDigest, record.newManifestDigest);
    assert.equal(record.oldDirectoryIdentity, oldIdentity);
    assert.equal(identity(phase === "unchanged" ? target : previous), oldIdentity);
    assert.deepEqual(snapshot(phase === "unchanged" ? target : previous), before);
    const published = phase === "committed";
    const installed = published ? target : next;
    assert.equal(record.newDirectoryIdentity, identity(installed));
    assert.equal(sha(fs.readFileSync(path.join(installed, manifest))), record.newManifestDigest);
    assert.equal(fs.existsSync(target), phase !== "partial");
    assert.equal(fs.existsSync(previous), phase !== "unchanged");
    assert.equal(fs.existsSync(next), !published);
    verifyStaleLock(state);
    const details = diagnose(state, phase);
    assert.equal(details.published, published);
    if (phase === "partial") assert.equal(details.backupPath, previous);
    assert.deepEqual(diagnose(state, phase), details);

    const reject = () => diagnose(state, ["invalid", "conflict"]);
    save(tx, { ...record, transactionId: "../not-a-staging-id" });
    diagnose(state, "invalid");
    save(tx, { ...record, phase: published ? "prepared" : "published" });
    reject(); // no phase may lead reality or lag by two renames
    save(tx, record);
    if (phase === "unchanged") {
      fs.appendFileSync(plan, " ");
      reject();
      fs.copyFileSync(path.join(next, manifest), plan);
      const other = path.join(tmp, "original-staging");
      fs.renameSync(staging, other);
      fs.mkdirSync(staging);
      for (const name of fs.readdirSync(other)) fs.renameSync(path.join(other, name), path.join(staging, name));
      reject(); // N, T and the plan are unchanged; only staging's inode differs.
    } else if (phase === "partial") {
      const outside = path.join(tmp, "outside");
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, target, "junction");
      assert.throws(() => deployRuntime(root, target), { phase: "conflict", transactionPath: tx });
      assert.deepEqual(fs.readdirSync(outside), []);
      fs.unlinkSync(target);
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, "user.txt"), "third party");
      reject();
      fs.renameSync(target, path.join(tmp, "occupant"));
      fs.appendFileSync(path.join(previous, "src", "cli.mjs"), "// damaged");
      assert.equal(reject().backupPath, undefined);
    } else {
      fs.renameSync(previous, path.join(tmp, "unexpectedly-missing"));
      assert.equal(reject().backupPath, undefined); // not yet cleanup
    }
  });
}

test("atomic same-version reinstall: identical digests do not substitute for the new directory identity", t => {
  const state = layout(t);
  const { target, tmp } = state;
  deployRuntime(root, target);
  run(state, "atomic-after-publish");
  const { record, previous } = atomicPaths(state);
  assert.equal(record.oldManifestDigest, record.newManifestDigest);
  assert.equal(record.oldTreeDigest, record.newTreeDigest);
  assert.notEqual(record.oldDirectoryIdentity, record.newDirectoryIdentity);
  verifyStaleLock(state);
  diagnose(state, "committed");
  fs.renameSync(target, path.join(tmp, "published"));
  fs.cpSync(previous, target, { recursive: true });
  diagnose(state, ["conflict", "invalid"]);
});

test("an existing empty directory is a real old tree, not a first install", t => {
  const state = layout(t);
  fs.mkdirSync(state.target, { recursive: true });
  const before = identity(state.target);
  run(state, "atomic-after-move");
  const { record, previous } = atomicPaths(state);
  assert.equal(record.oldDirectoryIdentity, before);
  assert.equal(identity(previous), before);
  assert.equal(record.oldManifestDigest, null);
  assert.equal(record.oldTreeDigest, sha("[[],[]]"));
  verifyStaleLock(state);
  assert.equal(diagnose(state, "partial").backupPath, previous);
});

test("atomic v0.1.2 migration: permanent backup is retained and only its validated id is recorded", t => {
  const state = setup(t, true);
  run(state, "atomic-after-move");
  const { record, previous } = atomicPaths(state);
  assert.equal(record.oldManifestDigest, null);
  const backupRoot = path.join(state.tmp, ".agy-iris-backups");
  const names = fs.readdirSync(backupRoot);
  assert.equal(names.length, 1);
  assert.match(record.migrationBackupId, /^(?:v0\.1\.2-)?[a-zA-Z0-9]{6}$/);
  assert.ok(names[0].endsWith(record.migrationBackupId));
  assert.deepEqual(snapshot(path.join(backupRoot, names[0])), state.before);
  assert.deepEqual(snapshot(previous), state.before);
  verifyStaleLock(state);
  diagnose(state, "partial");
  save(state.tx, { ...record, migrationBackupId: "../outside" });
  diagnose(state, "invalid");
});

for (const fault of ["occupied target", "damaged previous", "lost lock", "changed tx bytes"]) {
  test(`atomic move: ${fault} prevents publishing or blindly restoring the previous directory`, t => {
    const state = setup(t);
    const { target, lock, tx, before } = state;
    const marker = path.join(lock, "owner");
    const { renameSync } = fs;
    const mock = t.mock.method(fs, "renameSync", (from, to) => {
      renameSync(from, to);
      if (from !== target) return;
      if (fault === "occupied target") {
        fs.mkdirSync(target);
        fs.writeFileSync(path.join(target, "user.txt"), "personal");
      } else if (fault === "damaged previous") fs.unlinkSync(path.join(to, "plugin.json"));
      else if (fault === "lost lock") fs.writeFileSync(marker, "third party");
      else fs.appendFileSync(tx, "\n");
    });
    assert.throws(() => deployRuntime(root, target), err => {
      if (fault === "damaged previous") assert.equal(err.backupPath, undefined);
      return true;
    });
    mock.mock.restore();
    const { previous, next, record } = atomicPaths(state);
    assert.equal(identity(previous), record.oldDirectoryIdentity);
    assert.equal(identity(next), record.newDirectoryIdentity);
    if (fault !== "damaged previous") assert.deepEqual(snapshot(previous), before);
    if (fault === "occupied target") assert.deepEqual(snapshot(target), { "user.txt": sha("personal") });
    else assert.equal(fs.existsSync(target), false);
    if (fault === "lost lock") assert.equal(fs.readFileSync(marker, "utf8"), "third party");
    if (fault === "changed tx bytes") assert.ok(fs.readFileSync(tx, "utf8").endsWith("\n"));
  });
}

for (const phase of ["unchanged", "partial", "committed"]) {
  test(`in-place hard stop: identify ${phase} from physical evidence, never steal the lock or rewrite the target`, t => {
    const state = setup(t);
    const { target, tx, canonical, before } = state;
    run(state, phase);
    const record = json(tx);
    assert.equal(record.canonicalTarget, canonical);
    assert.ok(record.transactionId);
    assert.equal(record.phase, "applying");
    assert.equal(record.oldManifestDigest, before[manifest]);
    assert.notEqual(record.oldManifestDigest, record.newManifestDigest);
    assert.deepEqual(snapshot(record.backupPath), before);
    verifyStaleLock(state);
    diagnose(state, phase);
    diagnose(state, phase);
    // Transactions left by pre-0.4.4 installers have no explicit mode.
    const legacy = { ...record };
    delete legacy.mode;
    save(tx, legacy);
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
  test(`${rev.slice(0, 7)} v${version} → v0.5.5: interrupted in-place upgrades retain exact historical evidence on either side of manifest publication`,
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
    assert.equal(Boolean(before.src["conversation-history.mjs"]), ["0.5.2", "0.5.3", "0.5.4"].includes(version));
    assert.equal(Boolean(before.src["verified-scope.mjs"]), ["0.5.3", "0.5.4"].includes(version));
    assert.equal(Boolean(before.src["sheet.mjs"]), version === "0.5.4");
    assert.equal(before.src["pack-grouping.mjs"], undefined);
    run(state, phase);
    const record = json(tx);
    assert.equal(record.oldManifestDigest, before[manifest]);
    assert.deepEqual(snapshot(record.backupPath), before);
    const live = snapshot(target);
    assert.equal(live[manifest], phase === "committed" ? record.newManifestDigest : record.oldManifestDigest);
    assert.equal(json(path.join(target, manifest)).version, phase === "committed" ? "0.5.5" : version);
    if (phase === "committed") {
      assert.equal(live.src["governance.mjs"], sha(fs.readFileSync(path.join(root, "src/governance.mjs"))));
      assert.equal(live.src["conversation-history.mjs"], sha(fs.readFileSync(path.join(root, "src/conversation-history.mjs"))));
      assert.equal(live.src["verified-scope.mjs"], sha(fs.readFileSync(path.join(root, "src/verified-scope.mjs"))));
      assert.equal(live.src["sheet.mjs"], sha(fs.readFileSync(path.join(root, "src/sheet.mjs"))));
      assert.equal(live.src["pack-grouping.mjs"], sha(fs.readFileSync(path.join(root, "src/pack-grouping.mjs"))));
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
    if (file === tx && json(tx).mode !== "atomic") throw new Error("tx unlink fault");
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
  assert.equal(receipt.version, "0.5.5");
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
    if (!to.endsWith(".tx.json") || json(to).mode === "atomic") return;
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

for (const fault of ["rename returned late error", "published journal write", "final tx unlink"]) {
  test(`atomic post-publication fault: ${fault} never rolls back or recommends a retry`, t => {
    const state = setup(t);
    const { target, tx, before } = state;
    const { renameSync, unlinkSync } = fs;
    const fail = () => { throw new Error(fault); };
    const renames = t.mock.method(fs, "renameSync", (from, to) => {
      if (fault === "published journal write" && to === tx && json(from).phase === "published") fail();
      renameSync(from, to);
      if (fault === "rename returned late error" && to === target && path.basename(from) === "next") fail();
    });
    const unlinks = t.mock.method(fs, "unlinkSync", file => {
      if (fault === "final tx unlink" && file === tx) fail();
      unlinkSync(file);
    });
    const result = deployRuntime(root, target);
    renames.mock.restore();
    unlinks.mock.restore();
    assert.equal(result.published, true);
    assert.equal(result.mode, "atomic");
    assert.equal(result.cleanupCompleted, false);
    assert.equal(result.retryable, false);
    assert.equal(result.lockReleased, true);
    assert.equal(result.recovery, "offline-deployment-recovery");
    assert.equal(result.transactionPath, tx);
    assert.ok(result.cleanupError.includes(fault));
    assert.notEqual(snapshot(target)[manifest], before[manifest]);
    const record = json(tx);
    assert.equal(identity(target), record.newDirectoryIdentity);
    assert.equal(snapshot(target)[manifest], record.newManifestDigest);
    const details = diagnose(state, "committed");
    if (fault === "final tx unlink") {
      assert.equal(record.phase, "cleanup");
      assert.equal(fs.existsSync(path.join(path.dirname(tx), ".agy-iris-staging-" + record.transactionId)), false);
      assert.equal(details.backupPath, undefined);
    } else {
      assert.deepEqual(snapshot(atomicPaths(state).previous), before);
    }
  });
}

for (const phase of ["prepared", "cleanup"]) {
  test(`atomic ${phase}: changing previous while recording the phase blocks restore or removal`, t => {
    const state = setup(t);
    const { target, tx } = state;
    const { renameSync } = fs;
    const mock = t.mock.method(fs, "renameSync", (from, to) => {
      if (phase === "prepared" && to === target && path.basename(from) === "next") throw new Error("publish fault");
      renameSync(from, to);
      if (to === tx && json(tx).phase === phase) {
        fs.writeFileSync(path.join(atomicPaths(state).previous, "user.txt"), "concurrent edit");
      }
    });
    if (phase === "prepared") {
      assert.throws(() => deployRuntime(root, target), /rollback failed/);
      assert.equal(fs.existsSync(target), false);
    } else {
      const receipt = deployRuntime(root, target);
      assert.equal(receipt.published, true);
      assert.equal(receipt.cleanupCompleted, false);
      assert.equal(receipt.backupPath, undefined);
    }
    mock.mock.restore();
    const { previous } = atomicPaths(state);
    assert.equal(fs.readFileSync(path.join(previous, "user.txt"), "utf8"), "concurrent edit");
    assert.equal(diagnose(state, ["conflict", "invalid"]).backupPath, undefined);
  });
}

test("partial staging cleanup never advertises a damaged temporary backup as restorable", t => {
  const state = setup(t);
  const { target } = state;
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
  assert.equal(json(state.tx).phase, "cleanup");
  assert.equal(diagnose(state, "committed").backupPath, undefined);
  const { plan, previous } = atomicPaths(state);
  fs.unlinkSync(plan);
  fs.unlinkSync(path.join(previous, manifest));
  assert.equal(diagnose(state, "committed").backupPath, undefined);
  fs.writeFileSync(path.join(previous, "user.txt"), "not part of any runtime");
  assert.equal(diagnose(state, ["invalid", "conflict"]).backupPath, undefined);
});
