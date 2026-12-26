import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { atomicWriteFile } from "../src/shared.mjs";
import { IrisVault } from "../src/vault.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iris-atomic-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return path.join(dir, "note.json");
}

test("exclusive publication retries transient temp unlink failures until only one link remains", t => {
  const file = fixture(t);
  const unlink = fs.unlinkSync;
  const errors = ["EBUSY", "EACCES", "EPERM"];
  t.mock.method(fs, "unlinkSync", tmp => {
    if (errors.length) throw Object.assign(new Error("busy"), { code: errors.shift() });
    return unlink(tmp);
  });
  atomicWriteFile(file, "published", { exclusive: true });
  assert.equal(fs.statSync(file).nlink, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["note.json"]);
  assert.equal(fs.readFileSync(file, "utf8"), "published");
});

test("a stranded exclusive link is reported without masking a primary directory sync failure", t => {
  const file = fixture(t);
  let attempts = 0;
  const fault = t.mock.method(fs, "unlinkSync", () => {
    attempts++;
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  });
  assert.throws(() => atomicWriteFile(file, "published", { exclusive: true }),
    err => err.code === "HARDLINK_REPAIR_REQUIRED" && err.cause.code === "EBUSY");
  assert.ok(attempts > 1);
  assert.equal(fs.statSync(file).nlink, 2);
  const syncFailure = new Error("sync failed");
  assert.throws(() => atomicWriteFile(file + ".next", "published", {
    exclusive: true, durable: true, syncDir: () => { throw syncFailure; },
  }), err => err === syncFailure && err.directorySyncFailed && err.details.tempCleanupFailed);
  fault.mock.restore();
});

for (const withSyncFailure of [false, true]) {
  test(`commitLocked surfaces HARDLINK_REPAIR_REQUIRED when exclusive note temp unlink fails (syncFail=${withSyncFailure})`, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "iris-commit-link-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const src = path.join(root, "sample.png");
    const png = new PNG({ width: 2, height: 2 });
    png.data[0] = withSyncFailure ? 200 : 100;
    png.data[3] = 255;
    fs.writeFileSync(src, PNG.sync.write(png));
    const vault = new IrisVault(path.join(root, "vault"));
    const realUnlink = fs.unlinkSync;
    const realSync = IrisVault.prototype.syncDir;
    const unlinkSpy = t.mock.method(fs, "unlinkSync", target => {
      if (String(target).includes(path.join("notes", "")) && String(target).endsWith(".tmp")) {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      return realUnlink(target);
    });
    const syncSpy = withSyncFailure
      ? t.mock.method(IrisVault.prototype, "syncDir", function (dir) {
        if (String(dir).includes(path.join("notes", ""))) throw new Error("note dir sync failed");
        return realSync.call(this, dir);
      })
      : null;
    const res = vault.ingestFile(src);
    unlinkSpy.mock.restore();
    syncSpy?.mock.restore();
    assert.equal(res.archiveCommitted, true);
    assert.equal(res.noteCommitted, true);
    assert.equal(res.indexUpdated, false);
    assert.equal(res.pendingRecovery, true);
    assert.equal(res.recovery, "rebuild-index");
    assert.equal(res.retryable, false);
    assert.equal(res.code, "HARDLINK_REPAIR_REQUIRED");
    const absNote = vault.absPath(res.notePath);
    assert.equal(fs.statSync(absNote).nlink, 2);
    assert.equal(fs.existsSync(path.join(vault.pendingDir, res.sha256 + ".json")), true);
    assert.equal(fs.existsSync(vault.indexPath), false);
  });
}
