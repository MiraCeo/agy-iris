import assert from "node:assert/strict";
import { File } from "node:buffer";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { uploadFile } from "../app/upload.mjs";
import {
  beginUpload, cancelUpload, cleanupUploads, commitUpload, uploadStats, writeChunk,
} from "../src/app-upload.mjs";
import { cropRef, overviewRef } from "../src/imaging.mjs";
import { IrisVault, sha256Buffer } from "../src/vault.mjs";
import { runNode } from "./run-node.mjs";

const MiB = 1024 * 1024;
const source = { originalName: "样本.png", via: "app-picker" };
const image = PNG.sync.write(new PNG({ width: 5, height: 3 }));
const begin = (vault, data = image, id = "A", options = {}) =>
  beginUpload(vault, { ...source, bytes: data.length, ...options }, id).uploadId;
const chunk = (uploadId, data = image, offset = 0) =>
  ({ uploadId, offset, chunkSha256: sha256Buffer(data), base64: data.toString("base64") });
const dir = (vault, id) => path.join(vault.uploadsDir, id);
const part = (vault, id) => path.join(dir(vault, id), "payload.part");
const session = (vault, id) => path.join(dir(vault, id), "session.json");

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-app-upload-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return new IrisVault(path.join(tmp, "vault"));
}

function age(vault, id, key, minutes) {
  const file = session(vault, id);
  const state = JSON.parse(fs.readFileSync(file));
  state[key] -= minutes * 60_000;
  fs.writeFileSync(file, JSON.stringify(state));
}

test("512 KiB chunks: durable ordered ACKs, immutable snapshot, model-independent logical source, retained receipt", t => {
  const vault = fixture(t);
  const other = new IrisVault(vault.root);
  const data = PNG.sync.write({ width: 400, height: 400, data: randomBytes(400 * 400 * 4) });
  const sha256 = sha256Buffer(data);
  const { uploadId, chunkBytes, maxChunkBytes } = beginUpload(vault, {
    ...source, bytes: data.length, expectedSha256: sha256,
  }, "  A  ");
  assert.equal(chunkBytes, MiB / 2);
  assert.equal(maxChunkBytes, MiB);
  const first = chunk(uploadId, data.subarray(0, chunkBytes));
  const last = chunk(uploadId, data.subarray(chunkBytes), chunkBytes);
  assert.throws(() => writeChunk(vault, last), { code: "UPLOAD_OFFSET" });
  const ack = writeChunk(vault, first);
  assert.equal(ack.nextOffset, chunkBytes);
  assert.throws(() => commitUpload(vault, { uploadId }, "A"), { code: "UPLOAD_INCOMPLETE" });
  assert.equal(writeChunk(other, last).nextOffset, data.length);
  assert.deepEqual(writeChunk(other, first), ack);
  assert.throws(() => writeChunk(vault, chunk(uploadId)), { code: "UPLOAD_CHUNK_CONFLICT" });
  assert.deepEqual(fs.readFileSync(part(vault, uploadId)), data);
  assert.throws(() => vault.ingestFile(part(vault, uploadId)), /staging files/);
  const probe = vault.probeLocalFile.bind(vault);
  const stream = t.mock.method(vault, "probeLocalFile", (file, opts) => {
    assert.equal(fs.existsSync(vault.lockPath), false);
    assert.equal(fs.existsSync(path.join(vault.uploadsDir, ".upload.lock")), false);
    const snapshot = probe(file, opts);
    assert.equal(snapshot.buf, undefined);
    assert.equal(path.dirname(snapshot.stagedPath), vault.blobsDir);
    return snapshot;
  });
  const links = t.mock.method(fs, "linkSync");
  const receipt = commitUpload(vault, { uploadId, expectedSha256: sha256 }, "A");
  assert.equal(stream.mock.callCount(), 1);
  assert.equal(receipt.sha256, sha256);
  assert.equal(receipt.attachAllowed, true);
  assert.equal(receipt.seenCount, 1);
  assert.equal(receipt.deduplicated, false);
  assert.ok(links.mock.calls.some(({ arguments: [from, to] }) =>
    to === receipt.blobPath && path.dirname(from) === vault.blobsDir));
  assert.deepEqual(fs.readFileSync(receipt.blobPath), data);
  assert.equal(fs.existsSync(part(vault, uploadId)), false);
  assert.deepEqual(commitUpload(other, { uploadId }, "A"), receipt);
  const retry = commitUpload(other, { uploadId }, "B");
  assert.equal(retry.reason, "CONVERSATION_CHANGED");
  assert.equal(retry.attachAllowed, false);
  assert.equal(commitUpload(other, { uploadId }, null).reason, "NO_CONVERSATION");
  assert.throws(() => writeChunk(vault, first), { code: "UPLOAD_COMPLETED" });
  assert.throws(() => cancelUpload(vault, { uploadId }), { code: "UPLOAD_COMPLETED" });
  const note = vault.loadNoteDoc(sha256);
  assert.equal(note.seenCount, 1);
  assert.deepEqual(note.originalNames, [source.originalName]);
  assert.deepEqual(note.sources, [{
    ...source, client: "agy", conversationId: "A", path: null, recordedAt: note.firstSeenAt,
  }]);
  assert.doesNotMatch(JSON.stringify(note), /\.uploads|payload\.part/);
  assert.equal(vault.verify().ok, true);
  assert.equal(uploadStats(vault).reservedBytes, 0);
});

test("small streamed images retain the begin conversation, handle absent IDs and distinguish logical names", t => {
  const vault = fixture(t);
  const sha = sha256Buffer(image);
  for (const [start, end, reason, name] of [
    ["A", "B", "CONVERSATION_CHANGED", "one.png"], ["A", " ", "NO_CONVERSATION", "two.png"],
    ["", "C", "NO_CONVERSATION", "one.png"], [null, null, "NO_CONVERSATION", "one.png"],
  ]) {
    const uploadId = begin(vault, image, start, { originalName: name, via: "app-paste" });
    writeChunk(vault, chunk(uploadId));
    const receipt = commitUpload(vault, { uploadId }, end);
    assert.equal(receipt.attachAllowed, false);
    assert.equal(receipt.reason, reason);
    assert.equal(receipt.sha256, sha);
    assert.equal("conversationId" in receipt, false);
    assert.deepEqual(commitUpload(vault, { uploadId }, end), receipt);
  }
  const note = vault.loadNoteDoc(sha);
  assert.equal(note.seenCount, 4);
  assert.deepEqual(note.sources.map(s => [s.originalName, s.conversationId]), [
    ["one.png", "A"], ["two.png", "A"], ["one.png", null],
  ]);
  assert.deepEqual(note.originalNames, ["one.png", "two.png"]);
  assert.equal(vault.verify().ok, true);
});

test("P2-R4-03: an unsafe payload still reserves the live commit, not an unowned or unleased session", t => {
  const vault = fixture(t), uploadId = begin(vault);
  writeChunk(vault, chunk(uploadId));
  const probe = vault.probeLocalFile.bind(vault);
  const lease = path.join(dir(vault, uploadId), ".commit.lock");
  const link = path.join(vault.root, "extra-link");
  t.mock.method(vault, "probeLocalFile", (file, options) => {
    fs.linkSync(file, link);
    const stats = {
      activeUploads: 1, reservedBytes: image.length, expiredUploads: 0, completedUploads: 0,
      committingUploads: 1, invalidUploads: 1, unreadableUploads: 0,
    };
    assert.deepEqual(uploadStats(vault), stats);
    assert.deepEqual(cleanupUploads(vault), stats);
    fs.rmdirSync(lease);
    assert.deepEqual(uploadStats(vault), { ...stats, activeUploads: 0, committingUploads: 0, reservedBytes: 0 });
    fs.mkdirSync(lease);
    const record = session(vault, uploadId), original = fs.readFileSync(record);
    fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(original), operationId: randomUUID() }));
    assert.deepEqual(uploadStats(vault), { ...stats, activeUploads: 0, committingUploads: 0, reservedBytes: 0 });
    fs.writeFileSync(record, original);
    fs.unlinkSync(link);
    return probe(file, options);
  });
  assert.equal(commitUpload(vault, { uploadId }).seenCount, 1);
  assert.equal(uploadStats(vault).reservedBytes, 0);
});

test("bad metadata, malformed chunks and failed whole-file checks do not publish or advance offsets", t => {
  const vault = fixture(t);
  assert.equal(uploadStats(vault).activeUploads, 0);
  cleanupUploads(vault);
  for (const originalName of ["../escape", "C:\\path", "/path", "name:stream", "..", ""]) {
    assert.throws(() => begin(vault, image, "A", { originalName }), { code: "INVALID_UPLOAD_SOURCE" });
  }
  for (const bytes of [0, 1.2, 100 * MiB + 1]) {
    assert.throws(() => begin(vault, image, "A", { bytes }), { code: "UPLOAD_SIZE" });
  }
  assert.equal(fs.existsSync(vault.root), false);
  const uploadId = begin(vault, image, "A", { via: "app-drop" });
  const args = chunk(uploadId);
  assert.throws(() => writeChunk(vault, { ...args, chunkSha256: "0".repeat(64) }), { code: "CHUNK_SHA256_MISMATCH" });
  assert.throws(() => writeChunk(vault, { ...args, base64: args.base64 + "!" }), { code: "INVALID_UPLOAD_CHUNK" });
  assert.throws(() => writeChunk(vault, chunk(uploadId, Buffer.alloc(MiB + 1))));
  assert.throws(() => writeChunk(vault, chunk(uploadId, Buffer.concat([image, image]))), { code: "UPLOAD_OFFSET" });
  assert.equal(fs.statSync(part(vault, uploadId)).size, 0);
  assert.throws(() => cancelUpload(vault, { uploadId: "../" }), { code: "INVALID_UPLOAD_ID" });
  fs.writeFileSync(part(vault, uploadId), Buffer.alloc(1000)); // interrupted chunk, no ACK
  writeChunk(vault, args);
  assert.throws(() => commitUpload(vault, { uploadId, expectedSha256: "0".repeat(64) }), { code: "SHA256_MISMATCH" });
  assert.deepEqual(fs.readdirSync(vault.blobsDir), []);
  assert.equal(fs.existsSync(vault.indexPath), false);
  assert.equal(commitUpload(vault, { uploadId, expectedSha256: sha256Buffer(image) }, "A").attachAllowed, true);
  const invalid = Buffer.from("not an image");
  const bad = begin(vault, invalid);
  writeChunk(vault, chunk(bad, invalid));
  assert.throws(() => commitUpload(vault, { uploadId: bad }, "A"));
  assert.equal(cancelUpload(vault, { uploadId: bad }).cancelled, true);
  assert.equal(uploadStats(vault).activeUploads, 0);
});

test("reservations survive process boundaries; count and declared bytes are both bounded", async t => {
  const vault = fixture(t);
  const reserve = bytes => begin(vault, image, "A", { bytes });
  const id = reserve(100 * MiB);
  reserve(100 * MiB);
  reserve(56 * MiB);
  const child = [
    'import { IrisVault } from "' + new URL("../src/vault.mjs", import.meta.url).href + '";',
    'import { beginUpload } from "' + new URL("../src/app-upload.mjs", import.meta.url).href + '";',
    'try { beginUpload(new IrisVault(process.argv[1]), {originalName:"x",via:"app-drop",bytes:1}); }',
    'catch(e) { console.log(e.code); }',
  ].join("\n");
  const output = await runNode(path.dirname(vault.root), ["--input-type=module", "-e", child, vault.root]);
  assert.equal(output.trim(), "UPLOAD_QUOTA");
  assert.equal(uploadStats(vault).reservedBytes, 256 * MiB);
  cancelUpload(vault, { uploadId: id });
  reserve(1);
  reserve(1);
  assert.equal(uploadStats(vault).activeUploads, 4);
  assert.throws(() => reserve(1), { code: "UPLOAD_QUOTA" });
});

test("idle, absolute and receipt expiry are independent; cleanup and cancellation never race committing", t => {
  const vault = fixture(t);
  const idle = begin(vault);
  const old = begin(vault);
  age(vault, idle, "updatedAt", 10);
  age(vault, old, "createdAt", 60);
  assert.equal(uploadStats(vault).expiredUploads, 2);
  assert.ok(fs.existsSync(dir(vault, idle)));
  const uploadId = begin(vault);
  assert.ok(!fs.existsSync(dir(vault, idle)) && !fs.existsSync(dir(vault, old)));
  writeChunk(vault, chunk(uploadId));
  const other = new IrisVault(vault.root);
  const probe = vault.probeLocalFile.bind(vault);
  t.mock.method(vault, "probeLocalFile", (...args) => {
    age(other, uploadId, "createdAt", 70);
    cleanupUploads(other);
    assert.equal(uploadStats(other).committingUploads, 1);
    assert.throws(() => cancelUpload(other, { uploadId }), { code: "UPLOAD_COMMITTING" });
    assert.throws(() => writeChunk(other, chunk(uploadId)), { code: "UPLOAD_COMMITTING" });
    assert.throws(() => commitUpload(other, { uploadId }), { code: "UPLOAD_COMMITTING" });
    return probe(...args);
  });
  const stale = begin(vault);
  age(vault, stale, "createdAt", 70);
  commitUpload(vault, { uploadId }, "A");
  assert.equal(fs.existsSync(dir(vault, stale)), false);
  age(vault, uploadId, "completedAt", 10);
  cleanupUploads(other);
  assert.equal(fs.existsSync(dir(vault, uploadId)), false);
  assert.throws(() => commitUpload(other, { uploadId }), { code: "UPLOAD_NOT_FOUND" });
});

test("upload receipt prevents replay even when the committed note still requires index recovery", t => {
  const vault = fixture(t);
  const uploadId = begin(vault);
  writeChunk(vault, chunk(uploadId));
  const fault = t.mock.method(vault, "saveIndex", () => { throw new Error("interrupted index"); });
  const receipt = commitUpload(vault, { uploadId }, "A");
  fault.mock.restore();
  assert.equal(receipt.indexUpdated, false);
  assert.equal(receipt.pendingRecovery, true);
  assert.equal(vault.readIntent(vault.pendingFiles()[0]).kind, "create");
  assert.deepEqual(commitUpload(vault, { uploadId }, "A"), receipt);
  assert.equal(vault.loadIndex().items[receipt.sha256].seenCount, 1);
  assert.deepEqual(vault.pendingFiles(), []);
  assert.equal(vault.verify().ok, true);
});

test("a transient payload cleanup failure cannot mask a committed receipt or bypass reservation cleanup", t => {
  const vault = fixture(t);
  const uploadId = begin(vault);
  writeChunk(vault, chunk(uploadId));
  const unlink = fs.unlinkSync;
  const busy = t.mock.method(fs, "unlinkSync", file => {
    if (file === part(vault, uploadId)) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return unlink(file);
  });
  const receipt = commitUpload(vault, { uploadId }, "A");
  assert.equal(receipt.seenCount, 1);
  assert.ok(fs.existsSync(part(vault, uploadId)));
  assert.equal(uploadStats(vault).invalidUploads, 1);
  assert.throws(() => begin(vault), { code: "INVALID_UPLOAD_SESSION" });
  busy.mock.restore();
  cleanupUploads(vault);
  assert.equal(fs.existsSync(part(vault, uploadId)), false);
  assert.deepEqual(commitUpload(vault, { uploadId }, "A"), receipt);
  assert.equal(vault.loadNoteDoc(receipt.sha256).seenCount, 1);
});

test("upload cleanup refuses junctions and writable hard links, including stale sessions", t => {
  const vault = fixture(t);
  const outside = fs.mkdtempSync(path.join(path.dirname(vault.root), "outside-"));
  const witness = path.join(outside, "payload.part");
  fs.writeFileSync(witness, "untouched");
  fs.mkdirSync(vault.root);
  fs.symlinkSync(outside, vault.uploadsDir, "junction");
  assert.throws(() => begin(vault), /Unsafe/);
  assert.throws(() => cleanupUploads(vault), /Unsafe/);
  fs.unlinkSync(vault.uploadsDir);
  const uploadId = begin(vault);
  fs.unlinkSync(part(vault, uploadId));
  fs.linkSync(witness, part(vault, uploadId));
  assert.throws(() => writeChunk(vault, chunk(uploadId)), { code: "UNSAFE_UPLOAD_FILE" });
  age(vault, uploadId, "updatedAt", 12);
  fs.symlinkSync(outside, dir(vault, randomUUID()), "junction");
  assert.equal(cleanupUploads(vault).invalidUploads, 2);
  assert.equal(fs.readFileSync(witness, "utf8"), "untouched");
  assert.ok(fs.existsSync(session(vault, uploadId)));
});

test("G01: digest failure, one failed commit lease removal and UI auto-cancel leave begin usable", async t => {
  const vault = fixture(t);
  let uploadId, failures = 0;
  const calls = [], rmdir = fs.rmdirSync;
  t.mock.method(fs, "rmdirSync", file => {
    if (uploadId && file === path.join(dir(vault, uploadId), ".commit.lock") && !failures) {
      failures++;
      throw Object.assign(new Error("lease busy"), { code: "EPERM" });
    }
    rmdir(file);
  });
  const call = async (name, args) => {
    calls.push(name);
    if (name === "ingest_begin") {
      const started = beginUpload(vault, args, "A");
      uploadId = started.uploadId;
      return started;
    }
    if (name === "ingest_chunk") return writeChunk(vault, args);
    if (name === "ingest_commit") return commitUpload(vault, { ...args, expectedSha256: "0".repeat(64) }, "A");
    return cancelUpload(vault, args);
  };
  const file = new File([image], source.originalName, { type: "image/png" });
  await assert.rejects(uploadFile(file, source.via, { call, signal: new AbortController().signal }),
    { code: "SHA256_MISMATCH" });
  assert.equal(failures, 1);
  assert.deepEqual(calls, ["ingest_begin", "ingest_chunk", "ingest_commit", "ingest_cancel"]);
  assert.ok(!fs.existsSync(dir(vault, uploadId)));
  // Also recover the exact orphan left by an older interrupted discard.
  fs.mkdirSync(path.join(dir(vault, uploadId), ".commit.lock"), { recursive: true });
  assert.equal(uploadStats(vault).invalidUploads, 0);
  assert.ok(fs.existsSync(dir(vault, uploadId)), "health must not mutate the orphan");
  const next = begin(vault);
  assert.ok(!fs.existsSync(dir(vault, uploadId)));
  assert.equal(uploadStats(vault).reservedBytes, image.length);
  cancelUpload(vault, { uploadId: next });
  assert.equal(uploadStats(vault).reservedBytes, 0);
});

test("G01: nonempty, live or linked leases preserve the session, payload and unrelated contents", t => {
  const vault = fixture(t), uploadId = begin(vault);
  writeChunk(vault, chunk(uploadId));
  const lease = path.join(dir(vault, uploadId), ".commit.lock");
  fs.mkdirSync(lease);
  const marker = path.join(lease, "not-ours");
  fs.writeFileSync(marker, "outside");
  assert.throws(() => cancelUpload(vault, { uploadId }), { code: "INVALID_UPLOAD_SESSION" });
  assert.equal(fs.readFileSync(marker, "utf8"), "outside");
  assert.deepEqual(fs.readFileSync(part(vault, uploadId)), image);
  const meta = JSON.parse(fs.readFileSync(session(vault, uploadId)));
  fs.unlinkSync(marker);
  fs.writeFileSync(session(vault, uploadId), JSON.stringify({ ...meta, ownerPid: process.ppid }));
  assert.throws(() => cancelUpload(vault, { uploadId }), { code: "UPLOAD_COMMITTING" });
  assert.ok(fs.existsSync(session(vault, uploadId)));
  fs.rmdirSync(lease);
  const outside = fs.mkdtempSync(path.join(path.dirname(vault.root), "outside-"));
  fs.symlinkSync(outside, lease, "junction");
  assert.throws(() => cancelUpload(vault, { uploadId }), /Unsafe vault node/);
  assert.ok(fs.existsSync(session(vault, uploadId)));
  assert.ok(fs.existsSync(outside));
  const abandoned = dir(vault, randomUUID());
  fs.mkdirSync(abandoned);
  fs.symlinkSync(outside, path.join(abandoned, ".commit.lock"), "junction");
  assert.equal(cleanupUploads(vault).invalidUploads, 2);
  assert.ok(fs.existsSync(abandoned) && fs.existsSync(outside));
});

function failReceipts(t, vault, uploadId, count) {
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (count && to === session(vault, uploadId) && JSON.parse(fs.readFileSync(from)).state === "completed") {
      count--;
      throw Object.assign(new Error("receipt write failed"), { code: "EIO" });
    }
    rename(from, to);
  });
}

test("G02: repeated completed-receipt failures retain the same CAS facts, then settle without replay", t => {
  const vault = fixture(t), uploadId = begin(vault);
  writeChunk(vault, chunk(uploadId));
  failReceipts(t, vault, uploadId, 2);
  const edit = t.mock.method(vault, "edit");
  const sha256 = sha256Buffer(image);
  for (let i = 0; i < 2; i++) {
    assert.throws(() => commitUpload(vault, { uploadId }, "A"), err => {
      assert.deepEqual(err.details, {
        code: "UPLOAD_RECEIPT_FAILED", sha256, archiveCommitted: true, noteCommitted: true,
        blobPublished: true, indexUpdated: true, retryable: true,
      });
      return true;
    });
    assert.equal(JSON.parse(fs.readFileSync(session(vault, uploadId))).state, "committing");
    assert.equal(vault.loadNoteDoc(sha256).seenCount, 1);
  }
  assert.equal(commitUpload(vault, { uploadId }, "A").seenCount, 1);
  assert.equal(edit.mock.callCount(), 1);
  assert.equal(vault.loadNoteDoc(sha256).seenCount, 1);
  assert.equal(uploadStats(vault).reservedBytes, 0);
});

test("P1-F01: failed reclaim never borrows another operation's witness for the same SHA or applies its pending edit", t => {
  const vault = fixture(t);
  const first = begin(vault);
  writeChunk(vault, chunk(first));
  const { sha256 } = commitUpload(vault, { uploadId: first }, "A");
  const uploadId = begin(vault);
  writeChunk(vault, chunk(uploadId));
  const failNote = t.mock.method(vault, "saveNoteDoc", () => { throw new Error("before note replacement"); });
  assert.throws(() => commitUpload(vault, { uploadId }, "A"), e => e.details.noteCommitted === false);
  failNote.mock.restore();
  const [intent] = vault.pendingFiles();
  const before = fs.readFileSync(intent);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === session(vault, uploadId)) throw Object.assign(new Error("claim failed"), { code: "EIO" });
    return rename(from, to);
  });
  const lock = t.mock.method(vault, "withLock");
  assert.throws(() => commitUpload(vault, { uploadId }, "A"), e =>
    e.code === "EIO" && !e.details?.noteCommitted && !e.details?.archiveCommitted);
  assert.equal(lock.mock.callCount(), 0);
  assert.deepEqual(fs.readFileSync(intent), before);
  assert.equal(vault.loadNoteDoc(sha256).seenCount, 1);
});

test("G03: recovery in another process defers behind a normal live vault owner and retries cleanly", t => {
  const vault = fixture(t), uploadId = begin(vault);
  writeChunk(vault, chunk(uploadId));
  failReceipts(t, vault, uploadId, 1);
  assert.throws(() => commitUpload(vault, { uploadId }, "A"), err => err.details.code === "UPLOAD_RECEIPT_FAILED");
  const peer = [
    'import assert from "node:assert/strict";',
    'import { IrisVault } from "' + new URL("../src/vault.mjs", import.meta.url).href + '";',
    'import { commitUpload } from "' + new URL("../src/app-upload.mjs", import.meta.url).href + '";',
    'const vault = new IrisVault(process.argv[1], { lockTimeoutMs: 100 });',
    'assert.throws(() => commitUpload(vault, {uploadId: process.argv[2]}, "A"),',
    '  e => e.code === "VAULT_BUSY" && e.details.retryable && e.details.lockReleased === undefined);',
  ].join("\n");
  vault.withLock(() => {
    const owner = fs.readdirSync(vault.lockPath);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", peer, vault.root, uploadId], {
      env: { ...process.env, AGY_IRIS_VAULT: vault.root }, windowsHide: true, stdio: "inherit", timeout: 10_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0);
    assert.deepEqual(fs.readdirSync(vault.lockPath), owner);
    const state = JSON.parse(fs.readFileSync(session(vault, uploadId)));
    assert.equal(state.state, "committing");
    assert.equal(state.receipt, undefined);
  });
  const recovered = commitUpload(vault, { uploadId }, "A");
  assert.equal(recovered.seenCount, 1);
  assert.equal(recovered.lockReleased, undefined);
  assert.equal(recovered.lockRecovery, undefined);
  assert.equal(recovered.pendingRecovery, undefined);
  assert.deepEqual(commitUpload(vault, { uploadId }, "A"), recovered);
  assert.equal(vault.verify().ok, true);
});

test("G03: a peer winning the acquisition race is also transient, not an offline-lock receipt", t => {
  const vault = fixture(t), uploadId = begin(vault);
  writeChunk(vault, chunk(uploadId));
  failReceipts(t, vault, uploadId, 1);
  assert.throws(() => commitUpload(vault, { uploadId }, "A"), e => e.details.code === "UPLOAD_RECEIPT_FAILED");
  vault.lockTimeoutMs = 0;
  const mkdir = fs.mkdirSync;
  const race = t.mock.method(fs, "mkdirSync", (file, opts) => {
    if (file === vault.lockPath) mkdir(file);
    return mkdir(file, opts);
  });
  assert.throws(() => commitUpload(vault, { uploadId }, "A"), e =>
    e.code === "VAULT_BUSY" && e.details.retryable && e.details.lockReleased === undefined);
  race.mock.restore();
  fs.rmdirSync(vault.lockPath);
  const receipt = commitUpload(vault, { uploadId }, "A");
  assert.equal(receipt.lockRecovery, undefined);
  assert.equal(receipt.seenCount, 1);
});

test("G02 / P1-F02: a lost receipt can be checked without making a failed projection retryable", t => {
  const vault = fixture(t), uploadId = begin(vault);
  writeChunk(vault, chunk(uploadId));
  failReceipts(t, vault, uploadId, 1);
  const failIndex = t.mock.method(vault, "saveIndex", () => { throw new Error("index unavailable"); });
  assert.throws(() => commitUpload(vault, { uploadId }, "A"), ({ details }) =>
    details.code === "UPLOAD_RECEIPT_FAILED" && details.retryable === false && details.receiptCheckable === true &&
    details.noteCommitted === true && details.indexUpdated === false &&
    details.pendingRecovery === true && details.recovery === "rebuild-index");
  failIndex.mock.restore();
  const result = commitUpload(vault, { uploadId }, "A");
  assert.equal(result.indexUpdated, true);
  assert.equal(vault.loadNoteDoc(result.sha256).seenCount, 1);
});

test("P2-R07: duplicate ACK requires the complete requested physical byte range", t => {
  const vault = fixture(t), uploadId = begin(vault, image, "A", { bytes: 65539 });
  const first = chunk(uploadId, Buffer.alloc(65536));
  const last = chunk(uploadId, Buffer.alloc(3), 65536);
  writeChunk(vault, first);
  writeChunk(vault, last);
  fs.truncateSync(part(vault, uploadId), 65538);
  assert.equal(writeChunk(vault, first).nextOffset, 65536);
  const before = fs.readFileSync(session(vault, uploadId));
  assert.throws(() => writeChunk(vault, last), { code: "UPLOAD_TRUNCATED" });
  assert.deepEqual(fs.readFileSync(session(vault, uploadId)), before);
  fs.unlinkSync(part(vault, uploadId));
  assert.throws(() => writeChunk(vault, first), { code: "UPLOAD_TRUNCATED" });
});

test("P1-01 / P1-04 / P1-07: receipt failure is recoverable even after a later, identical upload", t => {
  const vault = fixture(t);
  const uploadId = begin(vault), otherId = begin(vault);
  writeChunk(vault, chunk(uploadId));
  writeChunk(vault, chunk(otherId));
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === session(vault, uploadId) && JSON.parse(fs.readFileSync(from)).state === "completed") {
      throw Object.assign(new Error("receipt failed"), { code: "EIO" });
    }
    rename(from, to);
  });
  assert.throws(() => commitUpload(vault, { uploadId }, "A"), err => {
    assert.deepEqual(err.details, {
      code: "UPLOAD_RECEIPT_FAILED", sha256: sha256Buffer(image), archiveCommitted: true,
      blobPublished: true, noteCommitted: true, indexUpdated: true, retryable: true,
    });
    return true;
  });
  fault.mock.restore();
  const interrupted = JSON.parse(fs.readFileSync(session(vault, uploadId)));
  assert.equal(interrupted.state, "committing");
  assert.notEqual(interrupted.operationId, uploadId);
  const second = commitUpload(vault, { uploadId: otherId }, "A");
  assert.equal(second.seenCount, 2);
  const restart = new IrisVault(vault.root);
  const edit = t.mock.method(restart, "edit", () => assert.fail("must not replay an acknowledged operation"));
  const retry = commitUpload(restart, { uploadId }, "B");
  assert.equal(retry.attachAllowed, false);
  assert.equal(retry.beginConversationId, "A");
  assert.equal(retry.seenCount, 1);
  assert.equal(retry.deduplicated, false);
  assert.equal(edit.mock.callCount(), 0);
  const note = vault.loadNoteDoc(second.sha256);
  assert.equal(note.seenCount, 2);
  assert.equal(note.uploadCommits[interrupted.operationId], 1);
  assert.ok(!JSON.stringify(note).includes(uploadId));
  assert.equal(vault.loadIndexRaw().items[second.sha256].uploadCommits, undefined);
  assert.equal(uploadStats(vault).reservedBytes, 0);
  assert.equal(vault.verify().ok, true);
});

test("P1-01: process death during receipt rename leaves a reclaimable upload lock and no permanent quota", async t => {
  const vault = fixture(t);
  const uploadId = begin(vault);
  writeChunk(vault, chunk(uploadId));
  const script = [
    'import fs from "node:fs";',
    'import { IrisVault } from "' + new URL("../src/vault.mjs", import.meta.url).href + '";',
    'import { commitUpload } from "' + new URL("../src/app-upload.mjs", import.meta.url).href + '";',
    'const [root, uploadId, target] = process.argv.slice(1);',
    'const rename = fs.renameSync;',
    'fs.renameSync = (from, to) => {',
    '  if (to === target && JSON.parse(fs.readFileSync(from)).state === "completed") process.exit(0);',
    '  rename(from, to);',
    '};',
    'commitUpload(new IrisVault(root), { uploadId }, "A");',
    'throw new Error("fault was not reached");',
  ].join("\n");
  await runNode(path.dirname(vault.root), ["--input-type=module", "-e", script, vault.root, uploadId, session(vault, uploadId)]);
  assert.equal(vault.loadNoteDoc(sha256Buffer(image)).seenCount, 1);
  assert.ok(fs.existsSync(path.join(vault.uploadsDir, ".upload.lock")));
  const result = cleanupUploads(vault);
  assert.equal(result.invalidUploads, 0);
  assert.equal(result.committingUploads, 0);
  assert.equal(result.reservedBytes, 0);
  assert.deepEqual(fs.readdirSync(dir(vault, uploadId)), ["session.json"]);
  assert.equal(commitUpload(vault, { uploadId }, "A").seenCount, 1);
  assert.equal(vault.loadNoteDoc(sha256Buffer(image)).seenCount, 1);
  age(vault, uploadId, "completedAt", 11);
  assert.equal(cleanupUploads(vault).invalidUploads, 0);
  assert.deepEqual(fs.readdirSync(vault.uploadsDir), []);
});

test("P1-01: a committed create awaiting note recovery is completed once; a pre-write reindex never counts as committed", t => {
  const vault = fixture(t);
  const uploadId = begin(vault);
  writeChunk(vault, chunk(uploadId));
  const fault = t.mock.method(vault, "saveNoteDoc", () => { throw new Error("interrupted note"); });
  assert.throws(() => commitUpload(vault, { uploadId }, "A"), err => err.details.blobPublished === true);
  const session1 = JSON.parse(fs.readFileSync(session(vault, uploadId)));
  assert.equal(vault.readIntent(vault.pendingFiles()[0]).operationId, session1.operationId);
  fault.mock.restore();
  const retry = commitUpload(vault, { uploadId }, "A");
  assert.equal(retry.seenCount, 1);
  assert.equal(retry.indexUpdated, true);
  assert.equal(vault.pendingFiles().length, 0);
  const second = begin(vault);
  writeChunk(vault, chunk(second));
  const pre = t.mock.method(vault, "saveNoteDoc", () => { throw new Error("before note rename"); });
  assert.throws(() => commitUpload(vault, { uploadId: second }, "A"), err => err.details.noteCommitted === false);
  pre.mock.restore();
  cleanupUploads(vault);
  assert.equal(vault.loadNoteDoc(retry.sha256).seenCount, 1);
  assert.equal(JSON.parse(fs.readFileSync(session(vault, second))).state, "active");
  const retried = commitUpload(vault, { uploadId: second }, "A");
  assert.equal(retried.seenCount, 2);
  assert.equal(retried.deduplicated, true);
  assert.deepEqual(commitUpload(vault, { uploadId: second }, "A"), retried);
});

test("P1-02: an empty UUID directory left by failed rmdir can never block new reservations", t => {
  const vault = fixture(t);
  const uploadId = begin(vault);
  const rmdir = fs.rmdirSync;
  const fault = t.mock.method(fs, "rmdirSync", target => {
    if (target === dir(vault, uploadId)) throw Object.assign(new Error("dir busy"), { code: "EPERM" });
    rmdir(target);
  });
  cancelUpload(vault, { uploadId });
  assert.deepEqual(fs.readdirSync(dir(vault, uploadId)), []);
  assert.equal(uploadStats(vault).invalidUploads, 0);
  const second = begin(vault);
  assert.ok(second);
  fault.mock.restore();
  cleanupUploads(vault);
  assert.equal(fs.existsSync(dir(vault, uploadId)), false);
});

test("P1-03: unchanged file length without a whole-file digest still requires every durable chunk ACK", t => {
  const vault = fixture(t);
  const data = PNG.sync.write({ width: 450, height: 430, data: randomBytes(450 * 430 * 4) });
  const uploadId = begin(vault, data);
  const bounds = [0, 70001, 600123, data.length];
  for (let i = 0; i < bounds.length - 1; i++) {
    const offset = bounds[i];
    writeChunk(vault, chunk(uploadId, data.subarray(offset, bounds[i + 1]), offset));
  }
  const { chunks } = JSON.parse(fs.readFileSync(session(vault, uploadId)));
  assert.equal(chunks[70001].length, 530122);
  for (const pos of [0, 65536, 70001, 256 * 1024, 600123, data.length - 1]) {
    const altered = Buffer.from(data);
    altered[pos] ^= 1;
    fs.writeFileSync(part(vault, uploadId), altered);
    assert.throws(() => commitUpload(vault, { uploadId }, "A"), { code: "CHUNK_SHA256_MISMATCH" });
    assert.equal(fs.existsSync(vault.indexPath), false);
  }
  fs.writeFileSync(part(vault, uploadId), data);
  assert.equal(commitUpload(vault, { uploadId }, "A").sha256, sha256Buffer(data));
});

test("P2-02 / P2-04: completed receipt rejects a new digest; logical lastModified survives rebuild", t => {
  const vault = fixture(t);
  for (const lastModified of [-1, 1.5, "1", null, 4102444800000]) {
    assert.throws(() => begin(vault, image, "A", { lastModified }), { code: "INVALID_LAST_MODIFIED" });
  }
  const lastModified = Date.UTC(2018, 8, 20, 22, 11, 3, 7);
  const uploadId = begin(vault, image, "A", { lastModified });
  writeChunk(vault, chunk(uploadId));
  const receipt = commitUpload(vault, { uploadId }, "A");
  assert.throws(() => commitUpload(vault, { uploadId, expectedSha256: "f".repeat(64) }, "A"), { code: "SHA256_MISMATCH" });
  assert.deepEqual(commitUpload(vault, { uploadId, expectedSha256: receipt.sha256 }, "A"), receipt);
  const mtime = new Date(lastModified).toISOString();
  assert.equal(vault.loadNoteDoc(receipt.sha256).image.fileMtime, mtime);
  vault.rebuildIndex();
  assert.equal(vault.loadIndexRaw().items[receipt.sha256].fileMtime, mtime);
  assert.equal(vault.loadNoteDoc(receipt.sha256).seenCount, 1);
});

test("P2-03 / P2-09: reject tiny non-final chunks before writing; health flags truncated ACK payload", t => {
  const vault = fixture(t);
  const uploadId = begin(vault, image, "A", { bytes: 65537 });
  assert.throws(() => writeChunk(vault, chunk(uploadId, Buffer.alloc(65535))), { code: "UPLOAD_CHUNK_SIZE" });
  assert.equal(fs.statSync(part(vault, uploadId)).size, 0);
  assert.equal(writeChunk(vault, chunk(uploadId, Buffer.alloc(65536))).nextOffset, 65536);
  assert.equal(writeChunk(vault, chunk(uploadId, Buffer.alloc(1), 65536)).nextOffset, 65537);
  fs.truncateSync(part(vault, uploadId), 65536);
  assert.equal(uploadStats(vault).invalidUploads, 1);
  const verify = vault.verify();
  assert.equal(verify.ok, true);
  assert.ok(verify.warnings.some(w => w.includes(".uploads")));
  assert.equal(fs.statSync(part(vault, uploadId)).size, 65536);
  cancelUpload(vault, { uploadId });
  assert.equal(uploadStats(vault).invalidUploads, 0);
});

test("P1-01: a failed commit lease release cannot replace the original fault or be mistaken for a live writer", t => {
  const vault = fixture(t);
  const uploadId = begin(vault);
  writeChunk(vault, chunk(uploadId));
  const rmdir = fs.rmdirSync;
  const failRelease = t.mock.method(fs, "rmdirSync", file => {
    if (file === path.join(dir(vault, uploadId), ".commit.lock")) throw new Error("release failed");
    rmdir(file);
  });
  const publication = t.mock.method(vault, "saveNoteDoc", () => { throw new Error("primary failure"); });
  assert.throws(() => commitUpload(vault, { uploadId }, "A"), err =>
    err.message === "primary failure" && err.details.blobPublished);
  failRelease.mock.restore();
  publication.mock.restore();
  assert.equal(commitUpload(vault, { uploadId }, "A").seenCount, 1);
  assert.equal(uploadStats(vault).reservedBytes, 0);
  assert.equal(vault.verify().ok, true);
});

for (const phase of ["blob", "note"]) {
  test("P1-01: abrupt exit after " + phase + " link retires the upload and permits explicit offline repair", t => {
    const vault = fixture(t);
    const uploadId = begin(vault);
    writeChunk(vault, chunk(uploadId));
    const writer = fileURLToPath(new URL("./fixtures/crash-writer.mjs", import.meta.url));
    const child = spawnSync(process.execPath, [writer, vault.root, uploadId, phase, "upload"], {
      stdio: "inherit", windowsHide: true, timeout: 15_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 86);
    const owner = fs.readdirSync(vault.lockPath);
    const pending = vault.pendingFiles();
    assert.equal(owner.length, 1);
    assert.equal(pending.length, 1);
    const draft = JSON.parse(fs.readFileSync(pending[0]));
    const sha = sha256Buffer(image);
    assert.equal(draft.sha256, sha);
    assert.deepEqual(draft.note.uploadCommits, { [draft.operationId]: 1 });
    const note = vault.absPath(vault.noteRelPath(sha));
    let raw = phase === "note" ? fs.readFileSync(note) : null;
    const temps = fs.readdirSync(vault.blobsDir).filter(name => name.endsWith(".tmp"));
    assert.equal(temps.length, 1);
    assert.match(temps[0], /^\.[a-f0-9-]{36}\.tmp$/);
    const staged = path.join(vault.blobsDir, temps[0]);
    assert.equal(fs.lstatSync(staged).nlink, 2);
    const stats = cleanupUploads(vault);
    assert.equal(stats.activeUploads, 0);
    assert.equal(stats.reservedBytes, 0);
    const receipt = commitUpload(vault, { uploadId }, "A");
    assert.equal(receipt.blobPublished, true);
    assert.equal(receipt.noteCommitted, phase === "note");
    assert.equal(receipt.archiveCommitted, phase === "note");
    assert.equal(receipt.pendingRecovery, true);
    assert.equal(receipt.indexUpdated, false);
    assert.equal(receipt.lockReleased, false);
    assert.equal(receipt.lockRecovery, "offline-lock-recovery");
    assert.equal(receipt.retryable, false);
    assert.deepEqual(fs.readdirSync(vault.lockPath), owner);
    assert.deepEqual(vault.pendingFiles(), pending);
    assert.ok(!fs.existsSync(part(vault, uploadId)));
    // Simulate operator recovery only after the real child has exited.
    fs.rmdirSync(path.join(vault.lockPath, owner[0]));
    fs.rmdirSync(vault.lockPath);
    for (let i = 0; i < 2; i++) {
      assert.equal(vault.loadIndex().items[sha].seenCount, 1);
      raw ??= fs.readFileSync(note);
      assert.deepEqual(fs.readFileSync(note), raw);
      assert.deepEqual(vault.loadNoteDoc(sha), draft.note);
    }
    const diagnostic = vault.verify();
    assert.equal(diagnostic.ok, false);
    assert.equal(diagnostic.code, "HARDLINK_REPAIR_REQUIRED");
    assert.equal(diagnostic.repairableBlobLinks, 1);
    assert.equal(diagnostic.repairableNoteLinks, Number(phase === "note"));
    assert.throws(() => vault.rebuildIndex(), /--repair-links/);
    assert.equal(fs.lstatSync(staged).nlink, 2);
    const sync = t.mock.method(vault, "syncDir");
    const repaired = vault.rebuildIndex({ repairLinks: true });
    assert.ok(sync.mock.calls.some(call => call.arguments[0] === vault.blobsDir));
    assert.equal(repaired.repairedBlobLinks, 1);
    assert.equal(repaired.repairedNoteLinks, Number(phase === "note"));
    assert.equal(fs.existsSync(staged), false);
    assert.equal(vault.verify().ok, true);
    assert.equal(overviewRef(vault, sha, { ruler: true }).ruler, true);
    const crop = cropRef(vault, sha, { boxes: [{ x: 0, y: 0, w: 2, h: 2 }] });
    assert.equal(crop.crops[0].size, "2x2");
    const target = vault.readDeleteTarget(sha);
    assert.equal(target.state, "111");
    assert.equal(target.noteRev, sha256Buffer(raw));
    const again = vault.rebuildIndex({ repairLinks: true });
    assert.equal(again.repairedBlobLinks, 0);
    assert.equal(again.repairedNoteLinks, 0);
    assert.equal(commitUpload(vault, { uploadId }, "A").seenCount, 1);
    assert.equal(sha256Buffer(fs.readFileSync(receipt.blobPath)), sha);
    assert.deepEqual(fs.readFileSync(note), raw);
    assert.deepEqual(vault.loadNoteWithRevision(sha), { note: draft.note, noteRev: target.noteRev });
  });
}
