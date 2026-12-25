import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { IrisVault } from "../src/vault.mjs";
import { cropRef, overviewRef } from "../src/imaging.mjs";

function setup(t, maxCrops = 20) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-integrity-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, "src.png");
  const png = new PNG({ width: 30, height: 390 });
  png.data.fill(181);
  fs.writeFileSync(file, PNG.sync.write(png));
  const vault = new IrisVault(path.join(tmp, "vault"), { maxCrops, lockTimeoutMs: 40 });
  return { tmp, file, vault, ...vault.ingestFile(file) };
}

const boxes = [{ x: 1, y: 1, w: 5, h: 7 }];
const sidecar = file => file + ".sha256";
const checksum = file => createHash("sha256").update(path.basename(file)).update("\0").update(fs.readFileSync(file)).digest("hex");

test("publication repair rejects unrelated names, external and multiple links before removing even a valid alias", t => {
  const { vault, tmp, sha256, blobPath, notePath } = setup(t);
  const shard = path.dirname(blobPath);
  const alias = path.join(shard, "." + sha256 + "." + randomUUID() + ".tmp");
  const orphan = path.join(vault.blobsDir, "." + randomUUID() + ".tmp");
  fs.copyFileSync(blobPath, orphan);
  const warning = vault.verify();
  assert.equal(warning.ok, true);
  assert.ok(warning.warnings.some(w => w.includes(orphan)));
  assert.equal(vault.rebuildIndex({ repairLinks: true }).repairedBlobLinks, 0);
  assert.ok(fs.existsSync(orphan));
  const before = fs.readFileSync(vault.indexPath);
  for (const [target, name] of [
    [blobPath, path.join(tmp, "outside")],
    [blobPath, path.join(shard, ".leftover.tmp")],
    [blobPath, path.join(shard, "." + "0".repeat(64) + "." + randomUUID() + ".tmp")],
    [blobPath, path.join(shard, "." + sha256 + ".00000000-0000-1000-8000-000000000000.tmp")],
    [blobPath, path.join(shard, "." + randomUUID() + ".tmp")],
    [blobPath, path.join(vault.blobsDir, "." + sha256 + "." + randomUUID() + ".tmp")],
    [notePath, path.join(vault.blobsDir, "." + randomUUID() + ".tmp")],
    [notePath, path.join(path.dirname(notePath), "." + sha256 + ".json.0.abcdef123456.tmp")],
    [notePath, path.join(path.dirname(notePath), "." + sha256 + ".json.12.abcdef12345g.tmp")],
  ]) {
    fs.linkSync(target, name);
    assert.equal(vault.verifyReadOnly().code, "UNSAFE_VAULT_ENTRY", name);
    fs.linkSync(blobPath, alias); // nlink=3, or an unrelated but otherwise repairable blob
    const unsafe = vault.verify();
    assert.equal(unsafe.ok, false);
    assert.equal(unsafe.code, "UNSAFE_VAULT_ENTRY");
    assert.throws(() => vault.rebuildIndex({ repairLinks: true }), { code: "UNSAFE_VAULT_ENTRY" });
    assert.deepEqual(fs.readFileSync(vault.indexPath), before);
    for (const file of [name, alias, orphan]) assert.ok(fs.existsSync(file));
    fs.unlinkSync(name);
    fs.unlinkSync(alias);
  }
});

test("a stream alias requires reliable file IDs, the entire digest and an agreeing authoritative note", t => {
  const { vault, blobPath, notePath } = setup(t);
  const temp = path.join(vault.blobsDir, "." + randomUUID() + ".tmp");
  fs.linkSync(blobPath, temp);
  const index = fs.readFileSync(vault.indexPath);
  const bad = () => {
    assert.equal(vault.verify().code, "UNSAFE_VAULT_ENTRY");
    assert.throws(() => vault.rebuildIndex({ repairLinks: true }), { code: "UNSAFE_VAULT_ENTRY" });
    assert.equal(fs.statSync(temp).nlink, 2);
    assert.deepEqual(fs.readFileSync(vault.indexPath), index);
  };
  const lstat = fs.lstatSync;
  const zero = t.mock.method(fs, "lstatSync", (file, options) => {
    const stat = lstat(file, options);
    if (options?.bigint && (file === temp || file === blobPath)) stat.ino = 0n;
    return stat;
  });
  bad();
  zero.mock.restore();
  const bytes = fs.readFileSync(blobPath);
  const damaged = Buffer.from(bytes);
  damaged[damaged.length - 1] ^= 1;
  fs.writeFileSync(temp, damaged);
  bad();
  fs.writeFileSync(blobPath, bytes);
  const raw = fs.readFileSync(notePath);
  const note = JSON.parse(raw);
  note.image.width++;
  fs.writeFileSync(notePath, JSON.stringify(note));
  bad();
  fs.writeFileSync(notePath, raw);
  assert.equal(vault.verify().code, "HARDLINK_REPAIR_REQUIRED");
});

test("a changed temp, swapped shard or lost lock after audit prevents unlink", t => {
  for (const change of ["temp", "shard", "lock"]) {
    const { vault, sha256, blobPath } = setup(t);
    const dir = path.dirname(blobPath);
    const temp = path.join(dir, "." + sha256 + "." + randomUUID() + ".tmp");
    fs.linkSync(blobPath, temp);
    const before = fs.readFileSync(vault.indexPath);
    const audit = vault.audit.bind(vault);
    t.mock.method(vault, "audit", (...args) => {
      const plan = audit(...args);
      if (change === "temp") {
        fs.unlinkSync(temp);
        fs.writeFileSync(temp, "not the alias");
      } else if (change === "shard") {
        fs.renameSync(dir, dir + ".saved");
        fs.mkdirSync(dir);
        for (const file of [blobPath, temp]) fs.renameSync(path.join(dir + ".saved", path.basename(file)), file);
      } else {
        fs.mkdirSync(path.join(vault.lockPath, "contender"));
      }
      return plan;
    });
    assert.throws(() => vault.rebuildIndex({ repairLinks: true }));
    assert.ok(fs.existsSync(temp));
    if (change === "temp") assert.equal(fs.readFileSync(temp, "utf8"), "not the alias");
    assert.deepEqual(fs.readFileSync(vault.indexPath), before);
  }
});

test("verify diagnoses links without an index, rejects junctions and never writes the scene", t => {
  const { vault, blobPath, tmp } = setup(t);
  const staged = path.join(vault.blobsDir, "." + randomUUID() + ".tmp");
  fs.linkSync(blobPath, staged);
  fs.unlinkSync(vault.indexPath);
  const writes = ["mkdirSync", "writeFileSync", "unlinkSync", "renameSync", "rmdirSync"].map(key => t.mock.method(fs, key));
  const report = vault.verify();
  assert.deepEqual(report, vault.verifyReadOnly());
  assert.equal(report.code, "HARDLINK_REPAIR_REQUIRED");
  assert.match(report.errors.join(" "), /missing/);
  for (const write of writes) {
    assert.equal(write.mock.callCount(), 0);
    write.mock.restore();
  }
  const outside = path.join(tmp, "outside");
  fs.mkdirSync(outside);
  const junction = path.join(vault.blobsDir, "." + randomUUID() + ".tmp");
  fs.symlinkSync(outside, junction, "junction");
  assert.equal(vault.verify().code, "UNSAFE_VAULT_ENTRY");
  assert.throws(() => vault.rebuildIndex({ repairLinks: true }), { code: "UNSAFE_VAULT_ENTRY" });
  assert.ok(fs.lstatSync(junction).isSymbolicLink());
  assert.equal(fs.statSync(staged).nlink, 2);
  assert.equal(fs.existsSync(vault.indexPath), false);
});

test("repair verifies the surviving inode and link count after the temp directory barrier", t => {
  const { vault, tmp, blobPath } = setup(t);
  const staged = path.join(vault.blobsDir, "." + randomUUID() + ".tmp");
  fs.linkSync(blobPath, staged);
  const before = fs.readFileSync(vault.indexPath);
  const sync = vault.syncDir.bind(vault);
  const extra = path.join(tmp, "new-alias");
  t.mock.method(vault, "syncDir", dir => {
    sync(dir);
    if (dir === vault.blobsDir && !fs.existsSync(staged)) fs.linkSync(blobPath, extra);
  });
  assert.throws(() => vault.rebuildIndex({ repairLinks: true }), { code: "UNSAFE_VAULT_ENTRY" });
  assert.equal(fs.statSync(extra).nlink, 2);
  assert.deepEqual(fs.readFileSync(vault.indexPath), before);
});

test("VAULT_BUSY preserves render diagnostics; committed paths are only retried by SHA", t => {
  const { vault, file, sha256 } = setup(t);
  const peer = new IrisVault(vault.root);
  vault.lockTimeoutMs = 0;
  peer.withLock(() => {
    assert.throws(() => cropRef(vault, sha256, { boxes }), err =>
      err.code === "VAULT_BUSY" && err.details.code === "VAULT_BUSY" && err.details.retryable === true &&
      err.details.archiveCommitted === false && /Timed out/.test(err.message));
    const [row] = vault.inspect([file]);
    assert.equal(row.code, "VAULT_BUSY");
    assert.equal(row.retryable, true);
  });
  const lock = vault.withLock.bind(vault);
  let committed = false;
  const race = t.mock.method(vault, "withLock", (...args) => {
    if (committed) {
      committed = false;
      return peer.withLock(() => lock(...args));
    }
    const result = lock(...args);
    committed = result.archiveCommitted;
    return result;
  });
  assert.throws(() => overviewRef(vault, file, { ruler: true }), err =>
    err.details.code === "VAULT_BUSY" && err.details.archiveCommitted && err.details.retryable === false &&
    err.details.retryBy === "sha256" && err.details.sha256 === sha256);
  const [ingested, archived] = vault.inspect([file, sha256], { overview: true });
  race.mock.restore();
  assert.equal(ingested.archiveCommitted, true);
  assert.equal(ingested.retryable, false);
  assert.equal(archived.retryable, true);
  for (const row of [ingested, archived]) {
    assert.equal(row.code, "VAULT_BUSY");
    assert.equal(row.retryBy, "sha256");
  }
  assert.equal(overviewRef(vault, sha256, { ruler: true }).ruler, true);
  assert.equal(vault.readNote(sha256).note.seenCount, 3);
});

test("all v4 channels validate companion, identity, dimensions and content without inflating a hit", t => {
  const { vault, sha256 } = setup(t);
  const render = (layout) => {
    if (layout === "crop") return cropRef(vault, sha256, { boxes }).crops[0];
    const result = overviewRef(vault, sha256, { layout, maxSide: 256 });
    if (result.pages) {
      const [first] = result.pages;
      return { cached: first.cached, outputPath: path.join(result.cropsDir, result.filePrefix + first.suffix) };
    }
    return result;
  };
  const read = t.mock.method(PNG.sync, "read");
  for (const layout of ["single", "fold", "pages", "crop"]) {
    const first = render(layout);
    assert.equal(first.cached, false);
    const file = first.outputPath;
    const digest = sidecar(file);
    const saved = fs.readFileSync(file);
    assert.equal(fs.readFileSync(digest, "utf8"), checksum(file));
    const before = read.mock.callCount();
    assert.equal(render(layout).cached, true);
    assert.equal(read.mock.callCount(), before);
    for (const sabotage of [
      () => fs.unlinkSync(digest),
      () => fs.writeFileSync(digest, createHash("sha256").update(saved).digest("hex")),
      () => { const bad = Buffer.from(saved); bad[bad.length - 1] ^= 1; fs.writeFileSync(file, bad); },
      () => {
        fs.writeFileSync(file, PNG.sync.write(new PNG({ width: 2, height: 2 })));
        fs.writeFileSync(digest, checksum(file)); // consistent bytes but impossible planned size
      },
      () => fs.unlinkSync(file),
    ]) {
      sabotage();
      assert.equal(render(layout).cached, false, layout);
      assert.deepEqual(fs.readFileSync(file), saved);
      assert.equal(fs.readFileSync(digest, "utf8"), checksum(file));
    }
  }
});

test("decode checks the very buffer passed to pngjs; a matching header alone cannot authorize pixels", t => {
  const { vault, sha256, blobPath } = setup(t);
  const buf = fs.readFileSync(blobPath);
  buf[buf.length - 2] ^= 1;
  fs.writeFileSync(blobPath, buf);
  const decode = t.mock.method(PNG.sync, "read");
  for (const render of [() => overviewRef(vault, sha256), () => cropRef(vault, sha256, { boxes })]) {
    assert.throws(render, err => /SHA-256 mismatch/.test(err.message) && err.details.archiveCommitted === false);
  }
  assert.equal(decode.mock.callCount(), 0);
});

test("prewarm, LRU and telemetry agree on managed regular files, excluding disguised directories and links", t => {
  const { vault, tmp, sha256 } = setup(t, 1);
  const file = suffix => path.join(vault.cropsDir, sha256 + suffix);
  const disguised = file("_ov_v4_dir.png");
  const linked = file("_c_v4_link.png");
  const source = path.join(tmp, "outside.png");
  fs.mkdirSync(disguised);
  fs.writeFileSync(sidecar(disguised), "leftover");
  fs.writeFileSync(source, "not a slot");
  fs.linkSync(source, linked);
  fs.utimesSync(linked, 0, 0);
  assert.equal(vault.canPrewarm(), true);
  assert.equal(vault.readCropUsage().cropSlots.used, 0);

  const cold = file("_c_v3_a.png");
  fs.writeFileSync(cold, "broken");
  fs.utimesSync(cold, 1, 1);
  assert.equal(vault.canPrewarm(), false);
  assert.deepEqual(vault.readCropUsage().cropSlots, { used: 1, limit: 1, protected: 0, graceMs: 5000 });
  assert.equal(vault.pruneCrops(new Set([file("_ov_v4_next.png")])), 1);
  assert.equal(fs.existsSync(cold), false);
  assert.equal(fs.statSync(disguised).isDirectory(), true);
  assert.equal(fs.readFileSync(sidecar(disguised), "utf8"), "leftover");
  assert.equal(fs.statSync(linked).nlink, 2);
  assert.equal(vault.canPrewarm(), true);
  assert.equal(vault.readCropUsage().cropSlots.used, 0);
});

test("readCropUsage treats missing crops as empty but refuses unsafe or unreadable directories", t => {
  const { vault, tmp } = setup(t);
  const unknown = { cropsBytes: null, cropSlots: null };
  const read = fs.readdirSync;
  const denied = t.mock.method(fs, "readdirSync", (dir, ...args) => {
    if (dir === vault.cropsDir) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return read(dir, ...args);
  });
  assert.deepEqual(vault.readCropUsage(), unknown);
  denied.mock.restore();
  fs.rmdirSync(vault.cropsDir);
  assert.equal(vault.readCropUsage().cropSlots.used, 0);
  assert.equal(fs.existsSync(vault.cropsDir), false);
  fs.writeFileSync(vault.cropsDir, "not a directory");
  assert.deepEqual(vault.readCropUsage(), unknown);
  fs.unlinkSync(vault.cropsDir);
  const outside = path.join(tmp, "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, vault.cropsDir, "junction");
  assert.deepEqual(vault.readCropUsage(), unknown);
});

test("logical LRU handles legacy v3 PNGs, stale companions, quota failures and grace separately", t => {
  const { vault, file, sha256 } = setup(t, 1);
  const legacy = path.join(vault.cropsDir, sha256 + "_c_v3_2_2_3x3.png");
  fs.copyFileSync(file, legacy);
  fs.utimesSync(legacy, 0, 0);
  const protectedPaths = new Set();
  const first = cropRef(vault, sha256, { boxes, protectedPaths }).crops[0].outputPath;
  assert.equal(fs.existsSync(legacy), false);
  assert.deepEqual([...protectedPaths], [first]);
  assert.throws(() => overviewRef(vault, file, { protectedPaths }), err =>
    err.details.code === "CACHE_BUSY" && err.details.deduplicated === true &&
    err.details.archiveCommitted && !("retryAfterMs" in err.details));
  assert.throws(() => overviewRef(vault, file), err =>
    err.details.code === "CACHE_BUSY" && err.details.retryAfterMs === 5000 && err.details.sha256 === sha256 &&
    err.details.archiveCommitted && err.details.renderCompleted === false && err.details.retryBy === "sha256");
  assert.equal(vault.readNote(sha256).note.seenCount, 3);
  fs.unlinkSync(first);
  assert.equal(vault.pruneCrops(), 0);
  assert.ok(!fs.existsSync(sidecar(first)));
  overviewRef(vault, sha256);
  assert.equal(vault.readNote(sha256).note.seenCount, 3);
});

test("render failures preserve new-vs-updated archive status and a failed digest write is repairable", t => {
  const { vault, file } = setup(t);
  fs.writeFileSync(file, PNG.sync.write(new PNG({ width: 10, height: 10 })));
  const rename = fs.renameSync;
  let sha;
  const fault = t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst.endsWith(".sha256")) throw new Error("digest interrupted");
    rename(src, dst);
  });
  for (const deduplicated of [false, true]) {
    assert.throws(() => cropRef(vault, file, { boxes }), err => {
      sha = err.details.sha256;
      return err.details.archiveCommitted && err.details.noteCommitted && err.details.indexUpdated &&
        err.details.deduplicated === deduplicated && err.details.retryBy === "sha256" &&
        err.details.code === "RENDER_FAILED" && !("retryAfterMs" in err.details);
    });
  }
  fault.mock.restore();
  assert.equal(cropRef(vault, sha, { boxes }).crops[0].cached, false);
  assert.equal(vault.readNote(sha).note.seenCount, 2);
});

test("managed directories, both shards, lock and all managed leaves reject junctions before traversal", t => {
  const { vault, tmp, file, sha256, notePath, blobPath } = setup(t);
  const external = path.join(tmp, "external");
  fs.mkdirSync(external);
  const crop = cropRef(vault, sha256, { boxes }).crops[0].outputPath;
  const sentinel = path.join(external, "untouched");
  fs.writeFileSync(sentinel, "outside");
  const paths = [
    vault.notesDir, vault.blobsDir, vault.cropsDir, vault.pendingDir, vault.lockPath, vault.indexPath,
    path.dirname(blobPath), path.dirname(notePath), blobPath, notePath, crop, sidecar(crop),
  ];
  for (const location of paths) {
    const saved = location + ".orig";
    const existed = fs.existsSync(location);
    if (existed) fs.renameSync(location, saved);
    fs.symlinkSync(external, location, "junction");
    try {
      const cacheLeaf = location === crop || location === sidecar(crop);
      assert.throws(() => cacheLeaf ? cropRef(vault, sha256, { boxes }) : vault.ingestFile(file), /Unsafe vault node/, location);
      assert.equal(fs.readFileSync(sentinel, "utf8"), "outside");
      assert.deepEqual(fs.readdirSync(external), ["untouched"]);
    } finally {
      fs.unlinkSync(location);
      if (existed) fs.renameSync(saved, location);
    }
  }
  assert.equal(vault.verify().ok, true);
});

test("physical aliases share a lock and key before a missing descendant exists; reads never lock without intent", t => {
  const { tmp, vault, sha256 } = setup(t);
  const link = path.join(tmp, "via-link");
  fs.symlinkSync(vault.root, link, "junction");
  assert.equal(new IrisVault(path.join(link, "a", "b")).physicalKey,
    new IrisVault(path.join(vault.root, "a", "b")).physicalKey);
  const alias = new IrisVault(link, { lockTimeoutMs: 40 });
  const locks = t.mock.method(alias, "withLock");
  vault.withLock(() => {
    assert.equal(alias.readNote(sha256).sha256, sha256);
    assert.equal(locks.mock.callCount(), 0);
    assert.throws(() => alias.updateMeta(sha256, { summary: "other" }), /Timed out/);
  });
  assert.throws(() => alias.recoverPendingLocked(), /lock/);
});

test("only archive commits fsync their temporary files; SHA lookup trims but a physical path remains exact", t => {
  const { vault, file, sha256, tmp } = setup(t);
  const physical = path.join(tmp, "second.png");
  fs.writeFileSync(physical, PNG.sync.write(new PNG({ width: 19, height: 8 })));
  const original = vault.probeLocalFile.bind(vault);
  const literal = "  image with significant spaces  ";
  const probe = t.mock.method(vault, "probeLocalFile", (ref, options) => original(ref === literal ? physical : ref, options));
  const flushed = [];
  const sync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", fd => {
    if (fs.fstatSync(fd).isFile()) flushed.push(fd);
    sync(fd);
  });
  assert.equal(vault.resolveRef(" " + sha256 + " ").sha256, sha256);
  const next = vault.resolveRef(literal);
  assert.equal(probe.mock.calls[0].arguments[0], literal);
  assert.equal(flushed.length, 4); // staged blob, pending, note, index
  vault.appendNote(literal, { level: "overview", content: "new" });
  assert.equal(probe.mock.calls[1].arguments[0], literal);
  assert.equal(flushed.length, 7);
  cropRef(vault, next.sha256, { boxes });
  assert.equal(flushed.length, 7); // PNG and companion are rebuildable
  assert.ok(fs.existsSync(file));
});
