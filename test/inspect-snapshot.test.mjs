import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { tryThumbLock } from "../src/cache-maintenance.mjs";
import { bumpGenerationLocked, readGenerations } from "../src/governance.mjs";
import { IrisVault } from "../src/vault.mjs";

function fixture(t, count = 1) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iris-inspect-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const vault = new IrisVault(path.join(dir, "vault"), { lockTimeoutMs: 0 });
  const writer = new IrisVault(vault.root, { lockTimeoutMs: 0 });
  const paths = Array.from({ length: count }, (_, i) => {
    const file = path.join(dir, i + ".png");
    fs.writeFileSync(file, PNG.sync.write(new PNG({ width: i + 2, height: 3 })));
    return file;
  });
  const shas = paths.map(file => writer.ingestFile(file).sha256);
  return { vault, writer, paths, shas, sha: shas[0] };
}

// Only instrument the request's vault, not the independent writer. Check
// full parses and validations separately: skipping validation isn't reuse.
function measure(t, vault) {
  const calls = ["readIndexMap", "validateIndexMap", "withLock"].map(key => t.mock.method(vault, key).mock);
  return (reads, locks) => {
    assert.deepEqual(calls.map(call => call.callCount()), [reads, reads, locks]);
    for (const call of calls) call.resetCalls();
  };
}

function beforeSecond(t, vault, change) {
  const original = vault.inspectRecord;
  let step = 0;
  t.mock.method(vault, "inspectRecord", function (...args) {
    if (++step === 2) change();
    return original.apply(this, args);
  });
}

test("inspect reads and validates once per read-only SHA run, never across requests", t => {
  const { vault, paths, shas, sha } = fixture(t, 20);
  const check = measure(t, vault);
  const batch = (refs, expected, meta) => {
    const results = vault.inspect(refs, meta);
    assert.deepEqual(results.map(row => row.sha256), expected);
    return results;
  };
  batch(shas, shas);
  check(1, 0);
  const same = Array(20).fill(sha);
  batch(same, same);
  check(1, 0);
  batch(shas, shas);
  batch(shas, shas);
  check(2, 0);

  batch([...paths.slice(0, 10), ...shas.slice(10)], shas);
  check(11, 10);
  const mixed = batch([...shas.slice(0, 5), paths[0], ...shas.slice(0, 14)],
    [...shas.slice(0, 5), sha, ...shas.slice(0, 14)]);
  assert.equal(mixed[6].seenCount, mixed[0].seenCount + 1);
  check(3, 1);

  const updated = batch(shas, shas, { project: "inspected" });
  assert.ok(updated.every(row => row.archiveCommitted && row.projects.includes("inspected")));
  check(20, 20);
});

test("inspect invalidates even on failed ingest and preserves per-item metadata writes", t => {
  const { vault, paths, sha } = fixture(t);
  const check = measure(t, vault);
  const [before, failure, after] = vault.inspect([sha, paths[0] + ".missing", sha]);
  assert.ok(failure.error);
  assert.equal(before.sha256, sha);
  assert.equal(after.sha256, sha);
  assert.equal(after.seenCount, before.seenCount);
  // A failed path probe invalidates reuse but takes no lock and reads no index itself.
  check(2, 0);
  for (const meta of [{ tags: ["one"] }, { conversationId: "thread" },
    { client: "cli", userTitle: "manual", allowOverwriteUserTitle: true }]) {
    assert.ok(vault.inspect([sha, sha], meta).every(row => row.archiveCommitted));
    check(2, 2);
  }
  const rows = vault.inspect([sha.toUpperCase(), sha.slice(0, 12)], { conversationId: "  ", tags: [] });
  assert.ok(rows.every(row => row.sha256 === sha && row.userTitle === "manual" && row.seenCount === 3));
  check(1, 0);
});

test("external atomic index replacement is visible on the next SHA", t => {
  const { vault, writer, sha } = fixture(t);
  const check = measure(t, vault);
  beforeSecond(t, vault, () => writer.inspectRef(sha, { project: "new" }));
  const rows = vault.inspect([sha, sha, sha]);
  assert.deepEqual(rows.map(row => row.projects), [[], ["new"], ["new"]]);
  check(2, 0);
});

test("same SHA after delete and re-ingest is a new record, not the cached projection", t => {
  const { vault, writer, sha, paths } = fixture(t);
  const check = measure(t, vault);
  beforeSecond(t, vault, () => {
    const { noteRev, blobIdentity } = writer.readDeleteTarget(sha);
    const result = writer.withLock(() => tryThumbLock(writer, () =>
      writer.deleteLocked({ sha256: sha, expectedRev: noteRev, blobIdentity })));
    assert.equal(result.deleteCommitted, true);
    writer.ingestFile(paths[0], { userTitle: "re-imported" });
  });
  const rows = vault.inspect([sha, sha, sha]);
  assert.deepEqual(rows.map(row => row.userTitle), ["", "re-imported", "re-imported"]);
  assert.equal(readGenerations(vault.root).deleteGen, 1);
  check(2, 0);
});

test("a delete generation change alone fences an otherwise unchanged index", t => {
  const { vault, writer, sha } = fixture(t);
  const check = measure(t, vault);
  beforeSecond(t, vault, () => writer.withLock(() => bumpGenerationLocked(writer.root, "deleteGen")));
  assert.ok(vault.inspect([sha, sha, sha]).every(row => row.sha256 === sha));
  check(2, 0);
});

test("a different physical root fences reuse even with an identical index version and delete generation", t => {
  const { vault, sha } = fixture(t);
  const check = measure(t, vault);
  const stat = fs.lstatSync;
  beforeSecond(t, vault, () => {
    t.mock.method(fs, "lstatSync", (file, options) => {
      const value = stat(file, options);
      if (file === vault.root && options?.bigint) value.ino++;
      return value;
    });
  });
  const fake = { index: { items: {} } };
  const results = vault.inspect([sha, sha, sha], { reader: { snapshot: fake }, snapshot: fake });
  assert.ok(results.every(row => row.sha256 === sha));
  check(2, 0);
});

test("strict inspect rejects query-only dates and does not cache a missing index", t => {
  const { vault, writer, sha } = fixture(t);
  const index = writer.loadIndex();
  delete index.items[sha].lastSeenAt;
  fs.writeFileSync(vault.indexPath, JSON.stringify(index));
  assert.ok(vault.loadIndexReadOnly().items[sha]);
  assert.ok(vault.inspect([sha, sha]).every(row => /Corrupt index/.test(row.error)));
  const empty = new IrisVault(path.join(path.dirname(vault.root), "empty"));
  const load = t.mock.method(empty, "loadIndexRaw");
  assert.ok(empty.inspect([sha, sha]).every(row => row.error));
  assert.equal(load.mock.callCount(), 2);
  assert.ok(!fs.existsSync(empty.root));
});

test("failed recovery unlock stops the batch even when resolution itself fails", t => {
  const { vault, writer, sha, paths } = fixture(t);
  t.mock.method(writer, "saveIndex", () => { throw new Error("index unavailable"); });
  assert.ok(writer.inspectRef(sha, { project: "pending" }).pendingRecovery);
  const rmdir = fs.rmdirSync;
  const fault = t.mock.method(fs, "rmdirSync", dir => {
    if (dir === vault.lockPath) throw new Error("unlock failed");
    rmdir(dir);
  });
  const locks = t.mock.method(vault, "withLock");
  const [unknown, read, write] = vault.inspect(["a".repeat(64), sha, paths[0]]);
  fault.mock.restore();
  assert.ok(unknown.error);
  assert.equal(unknown.lockReleased, false);
  assert.equal(unknown.retryable, false);
  for (const row of [read, write]) assert.equal(row.code, "LOCK_RECOVERY_REQUIRED");
  assert.equal(locks.mock.callCount(), 1);
  assert.equal(vault.loadNoteDoc(sha).seenCount, 1);
});

test("a pending reindex interrupts reuse; recovery cannot seed the next snapshot", t => {
  const { vault, writer, sha } = fixture(t);
  const read = t.mock.method(vault, "readIndexMap");
  const lock = t.mock.method(vault, "withLock");
  t.mock.method(writer, "saveIndex", () => { throw new Error("projection interrupted"); });
  beforeSecond(t, vault, () => {
    const result = writer.inspectRef(sha, { project: "pending" });
    assert.equal(result.pendingRecovery, true);
  });
  const counts = [];
  const build = vault.buildInspectResult;
  t.mock.method(vault, "buildInspectResult", function (...args) {
    counts.push(read.mock.callCount());
    return build.apply(this, args);
  });
  const rows = vault.inspect([sha, sha, sha, sha]);
  assert.deepEqual(rows.map(row => row.projects), [[], ["pending"], ["pending"], ["pending"]]);
  assert.equal(lock.mock.callCount(), 1);
  assert.equal(counts[2], counts[1] + 1);
  assert.equal(counts[3], counts[2]);
  assert.deepEqual(vault.pendingFiles(), []);
});

test("a replacement during index validation is retried before returning the first row", t => {
  const { vault, writer, sha } = fixture(t);
  const validate = vault.validateIndexMap;
  let passes = 0;
  t.mock.method(vault, "validateIndexMap", function (...args) {
    const result = validate.apply(this, args);
    if (++passes === 1) writer.inspectRef(sha, { project: "changed" });
    return result;
  });
  assert.deepEqual(vault.inspect([sha, sha]).map(row => row.projects), [["changed"], ["changed"]]);
  assert.equal(passes, 2);
});

test("continuously changing versions fail closed after bounded retries", t => {
  const { vault, writer, sha } = fixture(t);
  const validate = vault.validateIndexMap;
  let passes = 0;
  t.mock.method(vault, "validateIndexMap", function (...args) {
    const result = validate.apply(this, args);
    // Stop injecting changes eventually so a missing retry bound fails rather than hanging CI.
    if (++passes <= 12) writer.withLock(() => bumpGenerationLocked(writer.root, "deleteGen"));
    return result;
  });
  const [row] = vault.inspect([sha], { overview: false });
  assert.ok(row.error);
  assert.equal(row.sha256, undefined);
  assert.ok(passes > 1 && passes <= 12);
});

test("preview work and an async join invalidate the snapshot even with no external writes", async t => {
  const { vault, sha } = fixture(t);
  const read = t.mock.method(vault, "readIndexMap");
  const rows = await vault.inspect([sha, sha], { overview: true }, () => Promise.resolve());
  assert.ok(rows.every(row => row.overviewPath));
  assert.equal(read.mock.callCount(), 2);
});
