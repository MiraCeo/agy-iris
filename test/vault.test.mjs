import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { runNode } from "./run-node.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { InvalidParamsError, IrisVault, sha256Buffer } from "../src/vault.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.mjs");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-vault-"));
}

function writeTestPng(filePath, w, h, seed = 42) {
  const png = new PNG({ width: w, height: h });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = seed & 0xff;
    png.data[i + 1] = (seed + 50) & 0xff;
    png.data[i + 2] = (seed + 100) & 0xff;
    png.data[i + 3] = 255;
  }
  fs.writeFileSync(filePath, PNG.sync.write(png));
}

function sample(t) {
  const tmp = makeTempDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const img = path.join(tmp, "sample.png");
  writeTestPng(img, 3, 2);
  return { vault: new IrisVault(path.join(tmp, "vault")), img };
}

test("a failed hardlink must never publish by rename; cleanup failure is not a failed publication", (t) => {
  const { vault, img } = sample(t);
  let destination;
  const link = t.mock.method(fs, "linkSync", (_, to) => {
    destination = to;
    throw Object.assign(new Error("hardlink denied"), { code: "EPERM" });
  });
  assert.throws(() => vault.ingestFile(img));
  assert.ok(destination);
  assert.equal(fs.existsSync(destination), false);
  link.mock.restore();

  const unlink = fs.unlinkSync;
  const cleanup = t.mock.method(fs, "unlinkSync", (p) => {
    if (typeof p === "string" && path.dirname(p) === path.dirname(destination)) {
      throw Object.assign(new Error("temporary file busy"), { code: "EBUSY" });
    }
    return unlink(p);
  });
  const published = vault.ingestFile(img);
  cleanup.mock.restore(); // Node 20's recursive fixture cleanup calls unlinkSync with Buffer paths.
  assert.equal(published.deduplicated, false);
  assert.deepEqual(fs.readFileSync(published.blobPath), fs.readFileSync(img));
  const report = vault.verify();
  assert.equal(report.ok, false);
  assert.equal(report.code, "HARDLINK_REPAIR_REQUIRED");
  assert.equal(report.repairableBlobLinks, 1);
  assert.throws(() => vault.rebuildIndex(), { code: report.code, message: /--repair-links/ });
  assert.equal(vault.rebuildIndex({ repairLinks: true }).repairedBlobLinks, 1);
  assert.equal(fs.lstatSync(published.blobPath).nlink, 1);
  assert.equal(vault.verify().ok, true);
});

test("first verified write rejects a damaged staging file before publishing to a fresh vault", (t) => {
  const { vault, img } = sample(t);
  const entry = { level: "verified-1:1", content: "checked" };
  const link = t.mock.method(fs, "linkSync");
  const write = fs.writeFileSync;
  let staged, stagedFd;
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (file, ...args) => {
    const fd = open(file, ...args);
    if (typeof file === "string" && file.startsWith(vault.blobsDir + path.sep) && file.endsWith(".tmp")) {
      staged = file;
      stagedFd = fd;
    }
    return fd;
  });
  const fault = t.mock.method(fs, "writeFileSync", (file, data, options) => {
    if (file === stagedFd) {
      data = Buffer.from(data);
      data[data.length - 1] ^= 1; // header and byte count still match, digest does not
    }
    return write(file, data, options);
  });
  assert.throws(() => vault.appendNote(img, entry), /SHA-256 mismatch/);
  fault.mock.restore();
  assert.ok(staged);
  assert.equal(link.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(path.dirname(staged)), []);
  assert.equal(fs.existsSync(vault.indexPath), false);
  assert.deepEqual(vault.loadIndex().items, {});
  assert.equal(vault.rebuildIndex().rebuiltItems, 0);
  assert.equal(vault.appendNote(img, entry).firstId, "obs_1");
  assert.equal(vault.verify().ok, true);
});

test("vault ingests, detects equal-length blob tamper on re-ingest, and verifies full mirror integrity", () => {
  const tmp = makeTempDir();
  try {
    const vault = new IrisVault(path.join(tmp, "vault"));
    const src1 = path.join(tmp, "a.png");
    const src2 = path.join(tmp, "b-copy.png");
    writeTestPng(src1, 64, 48, 17);
    fs.copyFileSync(src1, src2);

    const r1 = vault.ingestFile(src1, {
      client: "agy",
      via: "local-path",
      conversationId: "conv-111",
      project: "alpha",
      tags: ["ui"],
      userTitle: "My Custom Title",
      allowOverwriteUserTitle: true,
    });
    assert.equal(r1.deduplicated, false);
    assert.equal(r1.userTitle, "My Custom Title");

    const r2 = vault.ingestFile(src2, {
      client: "cli",
      via: "import",
      conversationId: "conv-222",
      project: "beta",
      tags: ["copy"],
    });
    assert.equal(r2.deduplicated, true);
    assert.equal(r2.seenCount, 2);
    assert.deepEqual(r2.clients, ["agy", "cli"]);

    // Verify catches index/note title drift (mirror consistency)
    const idxObj = JSON.parse(fs.readFileSync(vault.indexPath, "utf8"));
    idxObj.items[r1.sha256].userTitle = "Drifted";
    fs.writeFileSync(vault.indexPath, JSON.stringify(idxObj, null, 2));
    const vDrift = vault.verify();
    assert.equal(vDrift.ok, false);
    assert.match(vDrift.errors.join("\n"), /Title\/summary drift/);

    // Repair via rebuildIndex() without losing authoritative note metadata
    const rebuilt = vault.rebuildIndex();
    assert.equal(rebuilt.ok, true);
    assert.equal(rebuilt.rebuiltItems, 1);
    assert.equal(vault.verify().ok, true);
    assert.equal(vault.loadIndex().items[r1.sha256].userTitle, "My Custom Title");

    // Equal-length blob tamper MUST be caught on re-ingest (not blindly deduplicated)
    const blobBytes = fs.readFileSync(r1.blobPath);
    blobBytes[blobBytes.length - 1] ^= 0xff;
    fs.writeFileSync(r1.blobPath, blobBytes);
    assert.throws(() => vault.ingestFile(src1, { client: "agy" }), /Immutable blob corruption/);
    assert.equal(vault.verify().ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("missing index.json does NOT wipe notes metadata and rebuildIndex recovers cleanly (P0-02)", () => {
  const tmp = makeTempDir();
  try {
    const vault = new IrisVault(path.join(tmp, "vault"));
    const img = path.join(tmp, "orig.png");
    writeTestPng(img, 100, 80, 55);

    const r = vault.ingestFile(img, {
      client: "agy",
      userTitle: "Human Title",
      allowOverwriteUserTitle: true,
    });
    vault.ingestFile(img, { client: "agy" }); // Same source: seenCount must not be inferred from sources.length.
    vault.appendNote(r.sha256, {
      level: "verified-1:1",
      region: "full",
      aiTitle: "AI Semantic Title",
      summary: "Important summary",
      tags: ["gold"],
      content: "Verbatim text",
    });

    const before = vault.loadIndex().items[r.sha256];
    const note = vault.readNote(r.sha256).note;
    assert.equal(note.seenCount, 2);
    assert.equal(note.firstSeenAt, before.firstSeenAt);
    assert.equal(note.lastSeenAt, before.lastSeenAt);

    // Simulate index.json deletion
    fs.unlinkSync(vault.indexPath);

    // Re-ingesting while index.json is missing must REFUSE to treat vault as empty
    assert.throws(() => vault.ingestFile(img, { client: "agy" }), /index\.json is missing/);

    // rebuildIndex restores all authoritative note fields
    const rec = vault.rebuildIndex();
    assert.equal(rec.ok, true);
    assert.equal(rec.rebuiltItems, 1);
    const idx = vault.loadIndex().items[r.sha256];
    assert.equal(idx.userTitle, "Human Title");
    assert.equal(idx.aiTitle, "AI Semantic Title");
    assert.equal(idx.summary, "Important summary");
    assert.deepEqual(idx.tags, ["gold"]);
    assert.equal(idx.noteStatus, "verified-1:1");
    assert.deepEqual(idx, before);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("missing note for indexed SHA errors on readNote and re-ingest (P1-08); array items rejected (P1-07)", () => {
  const tmp = makeTempDir();
  try {
    const vault = new IrisVault(path.join(tmp, "vault"));
    const img = path.join(tmp, "x.png");
    writeTestPng(img, 50, 50, 12);
    const r = vault.ingestFile(img, { userTitle: "Last surviving title", allowOverwriteUserTitle: true });
    const oldIndex = fs.readFileSync(vault.indexPath);

    fs.unlinkSync(r.notePath);
    assert.throws(() => vault.readNote(r.sha256), /Missing authoritative note document/);
    assert.throws(() => vault.ingestFile(img), /Note file missing on disk/);
    // Losing a note must not let rebuild erase the only remaining copy of the title.
    assert.throws(() => vault.rebuildIndex());
    assert.deepEqual(fs.readFileSync(vault.indexPath), oldIndex);
    assert.equal(vault.verify().ok, false);
    fs.unlinkSync(r.blobPath); // Old index alone still proves the pair is missing.
    assert.throws(() => vault.rebuildIndex());
    assert.deepEqual(fs.readFileSync(vault.indexPath), oldIndex);

    // Corrupt index.json with items: []
    fs.writeFileSync(vault.indexPath, JSON.stringify({ schemaVersion: 1, updatedAt: "", items: [] }));
    assert.throws(() => vault.loadIndex(), /expected object items map/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("verify and rebuild reject contradictions with the actual blob before replacing the index", (t) => {
  const { vault, img } = sample(t);
  const r = vault.ingestFile(img);
  const before = fs.readFileSync(vault.indexPath);
  const good = vault.readNote(r.sha256).note;
  for (const change of [
    { width: 3000 }, { height: 10 }, { bytes: 1 }, { bitDepth: 16 },
    { exifOrientation: 6 }, { format: "jpeg" }, { mimeType: "image/jpeg" },
  ]) {
    const bad = { ...good, image: { ...good.image, ...change } };
    fs.writeFileSync(r.notePath, JSON.stringify(bad));
    // Both JSON files agree on the wrong value: the blob itself must be checked.
    const mirrored = JSON.parse(before.toString("utf8"));
    Object.assign(mirrored.items[r.sha256], change);
    const damaged = JSON.stringify(mirrored);
    fs.writeFileSync(vault.indexPath, damaged);
    assert.equal(vault.verify().ok, false, JSON.stringify(change));
    assert.throws(() => vault.rebuildIndex());
    assert.equal(fs.readFileSync(vault.indexPath, "utf8"), damaged);
  }
  fs.writeFileSync(vault.indexPath, before);
  const wrongPath = good.blobRelPath.replace(/\.png$/, ".jpg");
  fs.writeFileSync(r.notePath, JSON.stringify({ ...good, blobRelPath: wrongPath }));
  assert.equal(vault.verify().ok, false);
  assert.throws(() => vault.rebuildIndex());
  assert.deepEqual(fs.readFileSync(vault.indexPath), before);

  // No previous index to consult: an orphan blob alone must also block rebuild.
  fs.unlinkSync(vault.indexPath);
  fs.unlinkSync(r.notePath);
  assert.throws(() => vault.rebuildIndex());
  assert.equal(fs.existsSync(vault.indexPath), false);
});

test("legacy notes recover missing bit depth and EXIF orientation from the actual image", (t) => {
  const { vault, img } = sample(t);
  const png = { width: 1, height: 1, data: Buffer.alloc(8, 255) };
  fs.writeFileSync(img, PNG.sync.write(png, { bitDepth: 16, colorType: 6, inputColorType: 6 }));
  const p = vault.ingestFile(img);
  // Exif + TIFF little-endian IFD0 with a single SHORT Orientation=6.
  const exifBuffer = Buffer.from("45786966000049492a0008000000010012010300010000000600000000000000", "hex");
  fs.writeFileSync(img, jpeg.encode({ width: 1, height: 1, data: Buffer.alloc(4), exifBuffer }).data);
  const j = vault.ingestFile(img);
  for (const r of [p, j]) {
    const note = vault.readNote(r.sha256).note;
    delete note.image.bitDepth;
    delete note.image.exifOrientation;
    delete note.seenCount;
    delete note.firstSeenAt;
    delete note.lastSeenAt;
    fs.writeFileSync(r.notePath, JSON.stringify(note));
  }
  fs.unlinkSync(vault.indexPath);
  assert.equal(vault.rebuildIndex().rebuiltItems, 2);
  const { items } = vault.loadIndex();
  assert.equal(items[p.sha256].bitDepth, 16);
  assert.equal(items[j.sha256].exifOrientation, 6);
  assert.equal(vault.readNote(p.sha256).note.image.bitDepth, 16);
  assert.equal(vault.readNote(j.sha256).note.image.exifOrientation, 6);
  assert.equal(vault.verify().ok, true);
});

test("a corrupt index cannot redirect ordinary reads or appends to another image", (t) => {
  const { vault, img } = sample(t);
  const a = vault.ingestFile(img);
  writeTestPng(img, 4, 5);
  const b = vault.ingestFile(img);
  const saved = fs.readFileSync(b.notePath);
  const index = vault.loadIndex();
  const original = index.items[a.sha256];
  const other = index.items[b.sha256];
  for (const patch of [other, { noteRelPath: other.noteRelPath }, { blobRelPath: other.blobRelPath }]) {
    index.items[a.sha256] = { ...original, ...patch };
    fs.writeFileSync(vault.indexPath, JSON.stringify(index));
    assert.throws(() => vault.resolveRef(a.sha256));
    assert.throws(() => vault.appendNote(a.sha256, { level: "overview", content: "For A only" }));
    assert.deepEqual(fs.readFileSync(b.notePath), saved);
  }
});

test("inspect, ingest and note stage local inputs once outside the lock; SHA edits stay index-first", t => {
  const { vault, img } = sample(t);
  const probe = vault.probeLocalFile.bind(vault);
  const staged = [];
  t.mock.method(vault, "probeLocalFile", (file, options) => {
    assert.equal(fs.existsSync(vault.lockPath), false);
    assert.equal(options.stage, true);
    const snapshot = probe(file, { ...options, forceStream: true });
    staged.push(snapshot.stagedPath);
    return snapshot;
  });
  const [item] = vault.inspect([img]);
  assert.equal(item.archiveCommitted, true);
  assert.equal(vault.ingestFile(img).sha256, item.sha256);
  assert.equal(vault.appendNote(img, { level: "overview", content: "local" }).sha256, item.sha256);
  assert.equal(vault.updateMeta(" " + item.shortId.toUpperCase() + " ", { summary: "updated" }).summary, "updated");
  assert.equal(staged.length, 3);
  for (const file of staged) assert.equal(fs.existsSync(file), false);
  assert.equal(vault.verify().ok, true);
});

test("verified scope follows the whole note through receipts, path ingest and read-only SHA inspect", t => {
  const { vault, img } = sample(t);
  const reads = t.mock.method(vault, "loadNoteDoc").mock;
  const first = vault.appendNote(img, {
    level: "verified-1:1", content: "left", region: { x: 0, y: 0, w: 1, h: 2 },
  });
  const { sha256 } = first;
  const meta = vault.updateMeta(sha256, { summary: "changed" });
  const doc = vault.readNote(sha256);
  const [byPath] = vault.inspect([img]);
  const [bySha] = vault.inspect([sha256]);
  assert.equal(reads.callCount(), 5); // One per operation, no re-read after a locked edit.
  assert.equal(byPath.archiveCommitted, true);
  assert.equal(bySha.archiveCommitted, undefined);
  for (const row of [first, meta, doc, byPath, bySha]) {
    assert.equal(row.verifiedScope, "partial");
    assert.equal(row.verifiedAreaRatio, 0.3333);
    assert.ok(!("verifiedScopeSource" in row));
  }
  assert.equal(byPath.recommendation, "Partial verified-1:1 notes (~33.3% covered; uncovered regions remain). Read notePath first; for other regions call iris_overview or iris_inspect with overview=true.");
  assert.equal(bySha.recommendation, byPath.recommendation);
  assert.ok(!("verifiedScope" in doc.note));
  assert.ok(!("verifiedScope" in vault.loadIndex().items[sha256]));

  const rest = vault.appendNote(sha256, {
    level: "verified-1:1", content: "right", region: { x: 1, y: 0, w: 2, h: 2 },
  });
  const [full] = vault.inspect([sha256]);
  for (const row of [rest, vault.readNote(sha256), full]) {
    assert.equal(row.verifiedScope, "full");
    assert.equal(row.verifiedScopeSource, "union");
    assert.equal(row.verifiedAreaRatio, 1);
    assert.ok(!("cropEvidence" in row));
  }
  assert.equal(full.recommendation, "Read notePath first. Load pixels only for uncovered details.");
});

test("scope hints distinguish tiny, sub-percent and near-full notes without changing auto-overview eligibility", t => {
  const { vault, img } = sample(t);
  writeTestPng(img, 4000, 4);
  const add = (w, h) => vault.appendNote(img, {
    level: "verified-1:1", content: "detail", region: { x: 0, y: 0, w, h },
  });
  const { sha256 } = add(1, 1);
  const [tiny] = vault.inspect([sha256]);
  assert.equal(tiny.fitsReadFileSize, false);
  assert.equal(tiny.pixelOpsSupported, true);
  assert.equal(tiny.verifiedScope, "partial");
  assert.equal(tiny.verifiedAreaRatio, 0);
  assert.equal(tiny.recommendation, "Partial verified-1:1 notes (<0.01% covered; uncovered regions remain). Read notePath first; for other regions call iris_overview or iris_inspect with overview=true.");
  assert.ok(!("overviewPath" in tiny || "overviewError" in tiny));
  add(20, 4);
  const [small] = vault.inspect([sha256], { overview: true });
  assert.ok(small.overviewPath);
  assert.equal(small.recommendation, "Partial verified-1:1 notes (~0.50% covered; uncovered regions remain). Read notePath first; for other regions call iris_overview or iris_inspect with overview=true.");
  add(3980, 4);
  const [near] = vault.inspect([sha256]);
  assert.equal(near.verifiedAreaRatio, 0.995);
  assert.equal(near.recommendation, "Partial verified-1:1 notes (near-full, gaps remain). Read notePath first; for uncovered regions call iris_overview or iris_inspect with overview=true.");
  const explicit = vault.appendNote(sha256, { level: "verified-1:1", full: true, content: "entire image" });
  assert.equal(explicit.verifiedScope, "full");
  assert.equal(explicit.verifiedScopeSource, "explicit");
  assert.equal(explicit.cropEvidence, "unverified");
});

test("batch inspect omits verified scope even for path edits; non-verified SHA lookups need no notes", t => {
  const { vault, img } = sample(t);
  const overview = vault.appendNote(img, { level: "overview", content: "layout" });
  assert.equal(overview.verifiedScope, "none");
  writeTestPng(img, 4, 2);
  const { sha256 } = vault.appendNote(img, { level: "verified-1:1", content: "exact" });
  const reads = t.mock.method(vault, "loadNoteDoc").mock;
  assert.equal(vault.inspect([overview.sha256])[0].verifiedScope, "none");
  const [verified, coarse] = vault.inspect([sha256, overview.sha256]);
  assert.equal(coarse.verifiedScope, "none");
  assert.equal(reads.callCount(), 0);
  const [pathEdit] = vault.inspect([img, overview.sha256]);
  assert.equal(pathEdit.archiveCommitted, true);
  assert.equal(reads.callCount(), 1); // Only the path edit itself.
  for (const row of [verified, pathEdit]) {
    assert.ok(!("verifiedScope" in row || "verifiedAreaRatio" in row || "verifiedScopeSource" in row));
    assert.equal(row.recommendation, "Read notePath first. Load pixels only for uncovered details.");
  }
});

test("single verified SHA fails closed on index drift, unreadable notes and offline recovery", t => {
  const { vault, img } = sample(t);
  const { sha256, notePath } = vault.appendNote(img, { level: "verified-1:1", content: "all" });
  const note = vault.loadNoteDoc(sha256);
  function checkUnknown() {
    const [row] = vault.inspect([sha256]);
    assert.equal(row.noteStatus, "verified-1:1");
    assert.equal(row.verifiedScope, "unknown");
    assert.ok(!("verifiedAreaRatio" in row || "verifiedScopeSource" in row));
    if (row.notePath) {
      assert.equal(row.recommendation, "Verified-1:1 note scope is unknown. Read notePath first; do not assume full-image verification—call iris_overview or iris_inspect with overview=true for other areas.");
    }
    return row;
  }
  for (const patch of [
    { image: { ...note.image, width: 4 } },
    { image: { ...note.image, height: 3 } },
    { observations: [] },
  ]) {
    fs.writeFileSync(notePath, JSON.stringify({ ...note, ...patch }));
    checkUnknown();
  }
  fs.writeFileSync(notePath, "{");
  checkUnknown();
  fs.unlinkSync(notePath);
  assert.equal(checkUnknown().notePath, null);

  fs.writeFileSync(notePath, JSON.stringify(note));
  const index = vault.loadIndex();
  t.mock.method(vault, "loadIndexRaw", () => ({ ...index, lockReleased: false, lockError: "offline" }));
  const reads = t.mock.method(vault, "loadNoteDoc").mock;
  assert.equal(checkUnknown().lockReleased, false);
  assert.equal(reads.callCount(), 0);
});

test("invalid local paths create no vault; a busy writer leaves no staged file", t => {
  const { vault, img } = sample(t);
  const missing = img + ".missing";
  assert.equal(vault.inspect([missing])[0].code, "ENOENT");
  assert.throws(() => vault.ingestFile(missing), { code: "ENOENT" });
  assert.throws(() => vault.appendNote(missing, { level: "overview", content: "x" }), { code: "ENOENT" });
  assert.equal(fs.existsSync(vault.root), false);
  vault.lockTimeoutMs = 0;
  vault.directory(vault.lockPath, true);
  const probe = vault.probeLocalFile.bind(vault);
  let staged;
  t.mock.method(vault, "probeLocalFile", (file, options) => {
    const snapshot = probe(file, { ...options, forceStream: true });
    staged = snapshot.stagedPath;
    return snapshot;
  });
  assert.throws(() => vault.ingestFile(img), { code: "VAULT_BUSY" });
  assert.ok(staged);
  assert.equal(fs.existsSync(staged), false);
  assert.equal(fs.existsSync(vault.lockPath), true);
});

test("blob header probing completes short reads but rejects premature EOF", t => {
  const { vault, img } = sample(t);
  const { sha256 } = vault.ingestFile(img);
  const item = vault.loadIndex().items[sha256];
  const read = fs.readSync;
  let truncated = false;
  t.mock.method(fs, "readSync", (fd, buf, offset, length, position) => {
    if (truncated && offset > 0) return 0;
    return read(fd, buf, offset, Math.min(length, 7), position);
  });
  assert.equal(vault.verifyBlob(item).width, 3);
  truncated = true;
  assert.throws(() => vault.verifyBlob(item), /truncated/i);
});

test("path replacement after probing cannot transfer inferred full verification to a large image", (t) => {
  const { vault, img } = sample(t);
  const original = fs.readFileSync(img);
  const probe = vault.probeLocalFile.bind(vault);
  const calls = t.mock.method(vault, "probeLocalFile", (p) => {
    const snapshot = probe(p);
    writeTestPng(p, 3000, 2);
    return snapshot;
  });
  const result = vault.appendNote(img, { level: "verified-1:1", content: "Observed 3x2" });
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(result.region, "full");
  const item = vault.resolveRef(result.sha256);
  assert.deepEqual(fs.readFileSync(vault.absPath(item.blobRelPath)), original);
  assert.equal(vault.verify().ok, true);
});

test("appendNote validates bounds/userTitle BEFORE mutating vault (P1-09, P1-10, P1-11)", () => {
  const tmp = makeTempDir();
  try {
    const vault = new IrisVault(path.join(tmp, "vault"));
    const big = path.join(tmp, "big.png");
    writeTestPng(big, 2500, 100, 88);

    // Failed verified-1:1 append via file path must NOT auto-ingest the file
    assert.throws(
      () => vault.appendNote(big, { level: "verified-1:1", content: "no region" }),
      /require an explicit pixel region/,
    );
    assert.equal(fs.existsSync(vault.indexPath), false);

    // Out-of-bounds region rejected BEFORE ingesting
    assert.throws(
      () =>
        vault.appendNote(big, {
          level: "verified-1:1",
          region: { x: 2400, y: 0, w: 200, h: 50 },
          content: "oob",
        }),
      /Invalid or out-of-bounds region/,
    );
    assert.equal(fs.existsSync(vault.indexPath), false);

    // Negative coordinate rejected
    assert.throws(
      () =>
        vault.appendNote(big, {
          level: "verified-1:1",
          region: { x: -1, y: 0, w: 10, h: 10 },
          content: "neg",
        }),
      /Invalid or out-of-bounds region/,
    );

    // Programmatic userTitle protection
    const ing = vault.ingestFile(big, { userTitle: "Locked", allowOverwriteUserTitle: true });
    assert.throws(
      () => vault.updateMeta(ing.sha256, { userTitle: "Hijacked", allowOverwriteUserTitle: false }),
      /restricted to explicit user/,
    );
    assert.throws(
      () =>
        vault.appendNote(ing.sha256, {
          level: "overview",
          userTitle: "",
          content: "trying to clear userTitle",
          allowOverwriteUserTitle: false,
        }),
      /restricted to explicit user/,
    );
    assert.equal(vault.loadIndex().items[ing.sha256].userTitle, "Locked");
    const userTitle = "x".repeat(159) + "🌍";
    const summary = "y".repeat(239) + "🌍";
    vault.updateMeta(ing.sha256, { userTitle: userTitle + "!", summary: summary + "!", allowOverwriteUserTitle: true });
    const note = vault.readNote(ing.sha256).note;
    assert.equal(note.userTitle, userTitle);
    assert.equal(note.summary, summary);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("one batch lock, one blob verification, one note/index write and consecutive IDs after a gap", (t) => {
  const { vault, img } = sample(t);
  const { sha256, blobPath, notePath } = vault.ingestFile(img, { userTitle: "Pinned" });
  const first = vault.appendNote(sha256, { observations: [{ level: "overview", content: "layout" }] });
  assert.equal(first.appended, 1);
  assert.equal(first.firstId, "obs_1");
  assert.equal(first.lastId, first.firstId);
  const note = vault.readNote(sha256).note;
  note.observations[0].id = "obs_17";
  vault.saveNoteDoc(note);

  const methods = ["withLock", "loadIndex", "loadNoteDoc", "saveNoteDoc", "saveIndex"];
  const counts = methods.map(name => t.mock.method(vault, name));
  const opens = t.mock.method(fs, "openSync");
  const observations = Array.from({ length: 32 }, (_, i) => ({
    level: i % 2 ? "verified-1:1" : "overview",
    content: `  line ${i}\r\nread  `,
    ...(i % 2 ? { region: { x: 0, y: 0, w: 3, h: 2 } } : {}),
  }));
  const receipt = vault.appendNote(sha256.slice(0, 12), {
    observations, aiTitle: "AI", summary: "summary", tags: ["a"], project: "sample",
    client: "AGY", model: "reader", conversationId: "cid-batch",
  });
  counts.forEach((fn, i) => assert.equal(fn.mock.callCount(), 1, methods[i]));
  assert.equal(opens.mock.calls.filter(c => c.arguments[0] === blobPath).length, 1);
  assert.deepEqual(receipt, {
    shortId: sha256.slice(0, 12), sha256, appended: 32, firstId: "obs_18", lastId: "obs_49",
    noteStatus: "verified-1:1", noteCommitted: true, indexUpdated: true, userTitle: "Pinned",
    verifiedScope: "full", verifiedScopeSource: "union", verifiedAreaRatio: 1,
    aiTitle: "AI", summary: "summary", tags: ["a"], clients: ["agy"], notePath,
  });
  const saved = vault.readNote(sha256).note;
  assert.deepEqual(saved.projects, ["sample"]);
  assert.equal(saved.observations.length, 33);
  saved.observations.slice(1).forEach((o, i) => {
    assert.equal(o.id, `obs_${18 + i}`);
    assert.equal(o.text, `line ${i}\nread`);
    assert.deepEqual(o.region, observations[i].region ?? "full");
    assert.equal(o.level, observations[i].level);
    assert.equal(o.client, "agy");
    assert.equal(o.model, "reader");
    assert.equal(o.conversationId, "cid-batch");
  });
  assert.equal(vault.verify().ok, true);
});

test("invalid observations cannot partially ingest, alter metadata or append a valid prefix", (t) => {
  const { vault, img } = sample(t);
  writeTestPng(img, 2100, 2);
  const valid = { level: "overview", content: "layout" };
  const verified = { level: "verified-1:1", content: "exact" };
  const region = { x: 0, y: 0, w: 1, h: 1 };
  assert.throws(() => vault.appendNote(img, { observations: [valid, verified] }), InvalidParamsError);
  assert.equal(fs.existsSync(vault.indexPath), false);
  assert.equal(fs.existsSync(vault.blobsDir), false);
  const { sha256, notePath } = vault.ingestFile(img);
  const before = [vault.indexPath, notePath].map(p => fs.readFileSync(p));
  for (const observations of [
    null, [], Array(33).fill(valid), [valid, null], [valid, { ...verified, full: true, region }],
    [valid, { ...verified, region: { ...region, y: 2 } }], [valid, { ...valid, content: " " }],
    [valid, { ...verified, full: "true" }], [valid, { ...valid, userTitle: "bad" }],
  ]) {
    assert.throws(() => vault.appendNote(sha256, { observations, aiTitle: "no", project: "no" }), InvalidParamsError);
  }
  for (const extra of [{ level: "overview" }, { content: "bad" }, { region }, { full: false }, { userTitle: "bad" }]) {
    assert.throws(() => vault.appendNote(sha256, { observations: [valid], ...extra }), InvalidParamsError);
  }
  assert.deepEqual([vault.indexPath, notePath].map(p => fs.readFileSync(p)), before);
});

test("verified rows after an overview still reject a corrupt blob, for both path and SHA", (t) => {
  const { vault, img } = sample(t);
  const { sha256, blobPath, notePath } = vault.ingestFile(img);
  const before = fs.readFileSync(notePath);
  const bad = fs.readFileSync(blobPath);
  bad[bad.length - 1] ^= 1;
  fs.writeFileSync(blobPath, bad);
  const observations = [
    { level: "overview", content: "coarse" },
    { level: "verified-1:1", content: "exact", full: true },
  ];
  for (const ref of [sha256, img]) {
    assert.throws(() => vault.appendNote(ref, { observations }), /Immutable blob corruption/);
    assert.deepEqual(fs.readFileSync(notePath), before);
  }
});

test("verifyReadOnly and CLI verify audit the same raw state without writing .vault.lock", t => {
  const { vault, img } = sample(t);
  assert.equal(vault.verifyReadOnly().code, "VAULT_NOT_FOUND");
  assert.equal(fs.existsSync(vault.root), false);
  const { sha256 } = vault.ingestFile(img);
  const locks = t.mock.method(vault, "withLock");
  const held = [];
  const audit = vault.audit.bind(vault);
  t.mock.method(vault, "audit", (...args) => {
    held.push(fs.existsSync(vault.lockPath));
    return audit(...args);
  });
  const result = vault.verifyReadOnly();
  assert.equal(result.ok, true);
  assert.equal(locks.mock.callCount(), 0);
  assert.deepEqual(vault.verify(), result);
  assert.equal(locks.mock.callCount(), 0);
  assert.deepEqual(held, [false, false]);
  assert.equal(fs.existsSync(vault.lockPath), false);

  const intent = path.join(vault.pendingDir, sha256 + ".json");
  fs.writeFileSync(intent, "{}");
  const failed = vault.verifyReadOnly();
  assert.equal(failed.ok, false);
  assert.match(failed.errors[0], /Pending error/);
  assert.equal(fs.readFileSync(intent, "utf8"), "{}");
  assert.equal(locks.mock.callCount(), 0);
});

test("read-only index never initializes, locks or recovers; its default query mode is not a corruption fallback", t => {
  const { vault, img } = sample(t);
  const writer = new IrisVault(vault.root);
  const locks = t.mock.method(vault, "withLock");
  const recoveries = t.mock.method(vault, "recoverPendingLocked");
  const mkdir = t.mock.method(fs, "mkdirSync");
  assert.deepEqual(vault.loadIndexReadOnly().items, {});
  assert.equal(mkdir.mock.callCount(), 0);
  assert.equal(fs.existsSync(vault.root), false);
  mkdir.mock.restore();
  const { sha256 } = writer.ingestFile(img);
  const index = writer.loadIndex();
  delete index.items[sha256].lastSeenAt;
  fs.writeFileSync(vault.indexPath, JSON.stringify(index));
  writer.withLock(() => assert.deepEqual(vault.loadIndexReadOnly(), index));
  assert.throws(() => vault.loadIndexReadOnly({ forQuery: false }), { code: "VAULT_INVALID" });
  fs.writeFileSync(vault.indexPath, "{");
  assert.throws(() => vault.loadIndexReadOnly(), { code: "VAULT_INVALID", message: /JSON/ });
  fs.unlinkSync(vault.indexPath);
  assert.throws(() => vault.loadIndexReadOnly(), { code: "VAULT_INVALID", message: /missing/ });
  assert.equal(locks.mock.callCount(), 0);
  assert.equal(recoveries.mock.callCount(), 0);
});

test("read-only index validates every draft before reporting pending recovery and gives deletes precedence", t => {
  const { vault, img } = sample(t);
  const { sha256 } = vault.ingestFile(img);
  const { note, noteRev, blobIdentity, item } = vault.readDeleteTarget(sha256);
  const file = path.join(vault.pendingDir, sha256 + ".json");
  const other = path.join(vault.pendingDir, "f".repeat(64) + ".json");
  const intent = { schemaVersion: 1, operationId: randomUUID(), sha256 };
  const index = fs.readFileSync(vault.indexPath);
  const locks = t.mock.method(vault, "withLock");
  const raw = t.mock.method(vault, "loadIndexRaw");
  const pending = {
    code: "PENDING_RECOVERY",
    details: { code: "PENDING_RECOVERY", pendingRecovery: true, recovery: "rebuild-index", retryable: false },
  };
  for (const draft of [
    { ...intent, kind: "create", note, noteDigest: sha256Buffer(JSON.stringify(note)) },
    { ...intent, kind: "reindex" },
  ]) {
    fs.writeFileSync(file, JSON.stringify(draft));
    assert.throws(() => vault.assertIndexReadable(), pending);
    assert.throws(() => vault.loadIndexReadOnly(), pending);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), draft);
  }
  fs.writeFileSync(other, "{");
  assert.throws(() => vault.loadIndexReadOnly(), SyntaxError);
  fs.writeFileSync(other, "{}");
  assert.throws(() => vault.assertIndexReadable(), /Invalid pending intent/);
  fs.writeFileSync(file, JSON.stringify({ ...intent, kind: "delete" }));
  assert.throws(() => vault.assertIndexReadable(), { code: "DELETE_RECOVERY_REQUIRED" });
  fs.writeFileSync(file, JSON.stringify({ ...intent, kind: "delete", ext: item.ext, noteDigest: noteRev, blobIdentity }));
  assert.throws(() => vault.loadIndexReadOnly(), { code: "DELETE_PENDING" });
  fs.linkSync(file, img + ".alias");
  assert.throws(() => vault.loadIndexReadOnly(), { code: "UNSAFE_VAULT_ENTRY" });
  assert.equal(raw.mock.callCount(), 0);
  assert.equal(locks.mock.callCount(), 0);
  assert.deepEqual(fs.readFileSync(vault.indexPath), index);
  assert.equal(fs.existsSync(vault.lockPath), false);
});

test("read-only pending races re-enumerate once on disappearance, never hiding I/O errors", t => {
  const { vault, img } = sample(t);
  const { sha256 } = vault.ingestFile(img);
  const file = path.join(vault.pendingDir, sha256 + ".json");
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, operationId: randomUUID(), kind: "reindex", sha256 }));
  const read = vault.readIntent.bind(vault);
  for (const code of ["EACCES", "EIO", "ENOENT"]) {
    const fault = t.mock.method(vault, "readIntent", (file, options) => {
      if (options?.deleteOnly) return read(file, options);
      throw Object.assign(new Error(code), { code });
    });
    assert.throws(() => vault.loadIndexReadOnly(), { code });
    assert.equal(fault.mock.callCount(), code === "ENOENT" ? 4 : 2);
    fault.mock.restore();
  }
  const enumerate = vault.pendingFiles.bind(vault);
  const race = t.mock.method(vault, "pendingFiles", () => {
    const files = enumerate();
    if (files.length) fs.unlinkSync(file);
    return files;
  });
  assert.equal(vault.loadIndexReadOnly().items[sha256].seenCount, 1);
  assert.equal(race.mock.callCount(), 2);
});

test("a live writer keeps its lock beyond 30s; a timed-out writer can retry after release", (t) => {
  const { vault, img } = sample(t);
  const { sha256 } = vault.ingestFile(img);
  const other = new IrisVault(vault.root, { lockTimeoutMs: 40 });
  const appendB = () => other.appendNote(sha256, { level: "overview", content: "B" });
  vault.withLock(() => {
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(vault.lockPath, old, old);
    assert.throws(appendB, {
      code: "VAULT_BUSY", message: /Timed out/, details: { code: "VAULT_BUSY", retryable: true },
    });
    vault.appendNote(sha256, { level: "overview", content: "A" });
  });
  appendB();
  assert.deepEqual(vault.readNote(sha256).note.observations.map((o) => o.text), ["A", "B"]);
  assert.equal(vault.verify().ok, true);
});

test("release never removes a replacement owner's lock", (t) => {
  const { vault } = sample(t);
  const replacement = path.join(vault.lockPath, "new-owner");
  assert.throws(() => vault.withLock(() => {
    const [token] = fs.readdirSync(vault.lockPath);
    fs.rmdirSync(path.join(vault.lockPath, token));
    fs.mkdirSync(replacement);
  }), { code: "ENOENT" });
  assert.ok(fs.existsSync(replacement));
});

test("transient rename failures retry; an interrupted projection recovers the committed note exactly once", (t) => {
  const { vault, img } = sample(t);
  const { sha256 } = vault.ingestFile(img);
  const before = fs.readFileSync(vault.indexPath);
  const rename = fs.renameSync;
  let transient = 0;
  const fault = t.mock.method(fs, "renameSync", (source, dest) => {
    if (dest === vault.indexPath) throw Object.assign(new Error("interrupted"), { code: "EIO" });
    if (++transient <= 2) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return rename(source, dest);
  });
  const receipt = vault.appendNote(sha256, {
    observations: [{ level: "overview", content: "only once" }, { level: "verified-1:1", content: "second" }],
    aiTitle: "saved",
  });
  fault.mock.restore();
  assert.equal(transient, 4); // two retries plus pending and note publication
  assert.equal(receipt.noteCommitted, true);
  assert.equal(receipt.indexUpdated, false);
  assert.equal(receipt.recovery, "rebuild-index");
  assert.equal(receipt.appended, 2);
  assert.equal(receipt.lastId, "obs_2");
  assert.deepEqual(fs.readFileSync(vault.indexPath), before);
  assert.equal(vault.verify().ok, false);
  vault.rebuildIndex();
  assert.equal(vault.loadIndex().items[sha256].aiTitle, "saved");
  assert.deepEqual(vault.readNote(sha256).note.observations.map(o => o.text), ["only once", "second"]);
  assert.equal(vault.verify().ok, true);
});

test("cross-process concurrent writes preserve all observations under vault lock (P0-01)", async () => {
  const tmp = makeTempDir();
  try {
    const vaultDir = path.join(tmp, "vault");
    const img = path.join(tmp, "shared.png");
    writeTestPng(img, 80, 60, 33);
    const vault = new IrisVault(vaultDir);
    const r = vault.ingestFile(img);

    const runCli = async args => JSON.parse(await runNode(tmp, [CLI_PATH, ...args]));

    // Launch 4 concurrent note appends across separate OS processes
    const results = await Promise.all([
      runCli(["note", r.sha256, "--level", "verified-1:1", "--full", "--text", "worker-1", "--vault", vaultDir]),
      runCli(["note", r.sha256, "--level", "verified-1:1", "--full", "--text", "worker-2", "--vault", vaultDir]),
      runCli(["note", r.sha256, "--level", "verified-1:1", "--full", "--text", "worker-3", "--vault", vaultDir]),
      runCli(["note", r.sha256, "--level", "verified-1:1", "--full", "--text", "worker-4", "--vault", vaultDir]),
    ]);

    const obsIds = new Set(results.map((x) => x.observationId));
    assert.equal(obsIds.size, 4);

    const finalNote = vault.readNote(r.sha256).note;
    assert.equal(finalNote.observations.length, 4);
    const texts = finalNote.observations.map((o) => o.text).sort();
    assert.deepEqual(texts, ["worker-1", "worker-2", "worker-3", "worker-4"]);
    assert.equal(vault.verify().ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("readCropUsage counts top-level bytes and managed slots in one pass with a strict 5s grace", t => {
  const { vault } = sample(t);
  const empty = { used: 0, limit: vault.maxCrops, protected: 0, graceMs: 5000 };
  assert.deepEqual(vault.readCropUsage(), { cropsBytes: 0, cropSlots: empty });
  assert.equal(fs.existsSync(vault.root), false);
  vault.ensureLayout();
  const sha = "a".repeat(64);
  const dir = vault.cropsDir;
  const now = 1_700_000_005_000;
  let bytes = 0;
  const add = (name, age) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, name);
    bytes += name.length;
    const ts = new Date(now - age);
    fs.utimesSync(file, ts, ts);
  };
  const nested = path.join(dir, sha + "_c_v4_folder.png");
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, sha + "_ov_v4_nested.png"), "ignored");
  for (const name of ["manual.png", sha + "_ov_v4_X.png.sha256", ".temp.tmp",
    sha + "_c_v4_.png", sha + "_c_v4_bad-name.png", sha.toUpperCase() + "_ov_v3_X.png"]) add(name, 1);
  assert.deepEqual(vault.readCropUsage(now), { cropsBytes: bytes, cropSlots: empty });

  for (const [name, age, used, protectedCount] of [
    ["_c_v3_1_2_3x4.png", 4999, 1, 1], // corrupt, no companion
    ["_ov_v4_X.png", 5000, 2, 1],
    ["_ov_v4_cold.png", 60_000, 3, 1],
    ["_c_v4_future.png", -1000, 4, 2],
  ]) {
    add(sha + name, age);
    const scan = t.mock.method(fs, "readdirSync");
    const result = vault.readCropUsage(now);
    scan.mock.restore();
    assert.equal(scan.mock.callCount(), 1);
    assert.deepEqual(result, { cropsBytes: bytes, cropSlots: { ...empty, used, protected: protectedCount } });
  }
});

test("pruneCrops never unlinks shared sidecars, whether paired or orphaned", t => {
  const { vault } = sample(t);
  vault.maxCrops = 1;
  vault.ensureLayout();
  const prefix = path.join(vault.cropsDir, "a".repeat(64) + "_c_v4_");
  const old = prefix + "old.png", orphan = prefix + "missing.png.sha256";
  fs.writeFileSync(old, "old");
  fs.utimesSync(old, 1, 1);
  fs.writeFileSync(orphan, "shared");
  fs.linkSync(orphan, old + ".sha256");
  assert.equal(vault.pruneCrops(new Set([prefix + "new.png"])), 1);
  assert.equal(fs.existsSync(old), false);
  for (const digest of [orphan, old + ".sha256"]) assert.equal(fs.lstatSync(digest).nlink, 2);
});

test("pruneCrops protects planned Windows aliases and retries transient PNG and sidecar unlinks", t => {
  const { vault } = sample(t);
  vault.maxCrops = 1;
  vault.ensureLayout();
  const prefix = path.join(vault.cropsDir, "a".repeat(64) + "_c_v4_");
  const keep = prefix + "keep.png", old = prefix + "old.png", orphan = prefix + "missing.png.sha256";
  const alias = process.platform === "win32" ? keep.toUpperCase() : keep;
  const pending = new Set([old, old + ".sha256", orphan]);
  for (const file of [keep, ...pending]) {
    fs.writeFileSync(file, "cache");
    fs.utimesSync(file, 1, 1);
  }
  const unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", file => {
    if (pending.delete(file)) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    unlink(file);
  });
  assert.equal(vault.pruneCrops(new Set([alias])), 1);
  assert.equal(vault.pruneCrops(new Set([keep, alias])), 0);
  assert.equal(pending.size, 0);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), [path.basename(keep)]);
});

test("pruneCrops tolerates concurrent removal and protects the active batch and unmanaged files", (t) => {
  const tmp = makeTempDir();
  try {
    const vault = new IrisVault(path.join(tmp, "vault"), { maxCrops: 2 });
    vault.ensureLayout();
    const sha = "a".repeat(64);
    const foreign = path.join(vault.cropsDir, "my-manual-file.png");
    fs.writeFileSync(foreign, "do-not-delete");

    const managed = [];
    for (let i = 0; i < 4; i++) {
      const p = path.join(vault.cropsDir, `${sha}_c_v1_${i}_0_10x10.png`);
      fs.writeFileSync(p, `crop-${i}`);
      const ts = new Date(1700000000000 + i * 1000);
      fs.utimesSync(p, ts, ts);
      managed.push(p);
    }

    // A second client cleaned one file after readdir but before stat.
    const vanished = path.join(vault.cropsDir, `${sha}_c_v1_4_0_10x10.png`);
    fs.writeFileSync(vanished, "stale");
    const stat = fs.lstatSync;
    t.mock.method(fs, "lstatSync", (p, ...args) => {
      if (p === vanished && fs.existsSync(p)) fs.unlinkSync(p);
      return stat(p, ...args);
    });

    // Protect oldest file managed[0]; expect managed[1] and managed[2] to be evicted
    const removed = vault.pruneCrops(new Set([managed[0]]));
    assert.equal(removed, 2);
    assert.equal(fs.existsSync(vanished), false);
    assert.equal(fs.existsSync(foreign), true);
    assert.equal(fs.existsSync(managed[0]), true);
    assert.equal(fs.existsSync(managed[3]), true);
    assert.equal(fs.existsSync(managed[1]), false);
    assert.equal(fs.existsSync(managed[2]), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("P2-03 & P2-04: crops/ symlink fails canPrewarm consistently, and corrupt crops/ does not break checkCrops:false index read", () => {
  const tmp = makeTempDir();
  try {
    const vault = new IrisVault(path.join(tmp, "vault"));
    vault.ensureLayout();
    const target = path.join(tmp, "outside.txt");
    fs.writeFileSync(target, "x");
    const link = path.join(vault.cropsDir, "other.tmp");
    let linked = true;
    try { fs.symlinkSync(target, link, "file"); }
    catch { linked = false; }
    if (linked) {
      assert.equal(vault.readCropUsage().cropSlots, null);
      assert.throws(() => vault.canPrewarm(), /Unsafe vault node/);
      fs.unlinkSync(link);
    }
    fs.rmSync(vault.cropsDir, { recursive: true, force: true });
    fs.writeFileSync(vault.cropsDir, "not a directory");
    assert.deepEqual(vault.loadIndexRaw({ checkCrops: false }).items, {});
    assert.equal(vault.readCropUsage().cropSlots, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
