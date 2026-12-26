import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { executeAppTool } from "../src/app-router.mjs";
import { beginUpload } from "../src/app-upload.mjs";
import { createMcpHandler, MAX_INLINE_BYTES } from "../src/mcp-server.mjs";
import {
  droppedEvents, inspectTotalBytes, MAX_LOG_BYTES, readOperations, recordOperation, recordResult, resultDiagnostics,
} from "../src/operation-log.mjs";
import { sha256Buffer } from "../src/shared.mjs";
import { IrisVault } from "../src/vault.mjs";
import { runNode } from "./run-node.mjs";

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-log-"));
  const old = process.env.AGY_IRIS_VAULT;
  process.env.AGY_IRIS_VAULT = path.join(tmp, "vault");
  t.after(() => {
    if (old === undefined) delete process.env.AGY_IRIS_VAULT;
    else process.env.AGY_IRIS_VAULT = old;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const vault = new IrisVault();
  const current = path.join(vault.logsDir, "iris.jsonl");
  const previous = path.join(vault.logsDir, "iris.1.jsonl");
  const lock = path.join(vault.logsDir, ".writer.lock");
  const file = path.join(tmp, "secret-name.png");
  fs.writeFileSync(file, PNG.sync.write(new PNG({ width: 100, height: 100 })));
  const run = createMcpHandler().handlePayload;
  run({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2025-03-26", clientInfo: { name: "log", version: "1" }, capabilities: {},
  } });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  const model = (name, args) => {
    const response = run({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "iris_" + name, arguments: args } });
    assert.equal(response.result.isError, false);
    return JSON.parse(response.result.content[0].text);
  };
  return { vault, tmp, file, current, previous, lock, model, run };
}

const app = (name, args) => executeAppTool("iris_app_" + name, args);
const read = file => fs.readFileSync(file, "utf8");

test("mixed generations project each optional field independently on write and read", t => {
  const { vault, current, previous, file } = fixture(t);
  vault.ensureLayout();
  const ref = "a83f21cd", sha256 = ref.repeat(8);
  const valid = { ref, source: "mcp", cached: false, strategy: "fold" };
  const bad = { ref: sha256, source: file, cached: "false", strategy: "native-1:1" };
  const base = { event: "overview", recordedAt: new Date().toISOString(), ok: true, durationMs: 0 };
  const expected = [];
  for (const key of Object.keys(bad)) {
    const fields = { ...valid, [key]: bad[key] };
    recordOperation(vault, "overview", fields);
    const kept = { ...valid };
    delete kept[key];
    expected.push(kept);
  }
  for (const invalid of [file, "DEADBEEF", "cafe12345", "deadbee", ["deadbeef"], 12345678]) {
    recordOperation(vault, "overview", { ref: invalid, source: "cli", cached: 0 });
    expected.push({ source: "cli" });
  }
  recordOperation(vault, "prewarm", valid);
  const strip = ({ id, recordedAt, event, ok, durationMs, ...fields }) => fields;
  const lines = read(current).trimEnd().split("\n");
  assert.deepEqual(lines.map(line => strip(JSON.parse(line))), expected);
  assert.ok(lines.every(line => Buffer.byteLength(line) + 1 <= 1024));
  assert.ok(!read(current).includes(sha256));

  fs.writeFileSync(previous, [base, { ...base, ...bad, cached: false, title: file },
    { ...base, ...valid, cached: 1, input: file }, { ...base, ...valid, ref: sha256 },
    { ...base, title: "x".repeat(1024) }].map(row => JSON.stringify(row) + "\n").join(""));
  const { items, invalid } = readOperations(vault);
  assert.equal(invalid, 1); // oversized line only
  assert.equal(new Set(items.map(row => row.id)).size, items.length);
  assert.deepEqual(items.reverse().map(strip), [{}, { cached: false }, { ref, source: "mcp", strategy: "fold" },
    { source: "mcp", cached: false, strategy: "fold" }, ...expected]);
});

test("diagnostics use resolved identities and cache-backed layouts, never raw refs or resize strategies", () => {
  const ref = "deadcafe", shortId = ref + "0001";
  const identity = { sha256: shortId.padEnd(64, "0"), shortId };
  const inspect = { shortId, overviewLayout: "fold", overviewCached: false, overviewStrategy: "rational-area-1:2" };
  assert.deepEqual(resultDiagnostics("inspect", [inspect]), { ref, strategy: "fold", cached: false });
  assert.deepEqual(resultDiagnostics("inspect", { items: [inspect, inspect] }), {});
  assert.deepEqual(resultDiagnostics("inspect", [{ ...inspect, overviewStrategy: "direct-blob" }]), { ref });
  assert.deepEqual(resultDiagnostics("inspect", [{ input: "deadbeef.png", error: "deadbeef", ...identity }]), {});
  assert.deepEqual(resultDiagnostics("note", { ref, input: ref, shortId: "deadbeef.png" }), {});
  assert.deepEqual(resultDiagnostics("overview", { ...identity, layout: "single", strategy: "direct-blob", cached: true }), { ref });
  assert.deepEqual(resultDiagnostics("overview", { ...identity, layout: "single", strategy: "native-1:1", cached: false }),
    { ref, strategy: "single", cached: false });
  for (const [event, strategy, field] of [["overview", "pages", "pages"], ["crop", "crop", "crops"]]) {
    const project = parts => resultDiagnostics(event, { ...identity, layout: strategy, [field]: parts, cached: true });
    assert.deepEqual(project([{ cached: true }, { cached: true }]), { ref, strategy, cached: true });
    assert.deepEqual(project([{ cached: true }, { cached: false }]), { ref, strategy, cached: false });
    for (const parts of [[], undefined, [{ cached: false }, {}], [{ cached: 1 }], [null]]) {
      assert.deepEqual(project(parts), { ref, strategy });
    }
  }
});

test("H3: inspect bytes count resolved originals, not failed slots or preview bytes; invalid totals stay absent", t => {
  const { vault, current } = fixture(t);
  vault.ensureLayout();
  const row = { sha256: "a".repeat(64), bytes: 13 };
  assert.equal(inspectTotalBytes([row, row, { ...row, archiveCommitted: true, overviewError: "no preview" },
    { error: "missing", bytes: 101 }, { ...row, noteCommitted: false }]), 39);
  assert.equal(inspectTotalBytes([{ error: "missing" }]), 0);
  assert.equal(inspectTotalBytes([{ ...row, bytes: Number.MAX_SAFE_INTEGER }]), Number.MAX_SAFE_INTEGER);
  for (const bytes of [undefined, -1, 0.5, "1", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER]) {
    assert.equal(inspectTotalBytes([row, { ...row, bytes }]), undefined);
  }
  // An explicitly unknown pre-truncation total must not fall back to a
  // plausible but incomplete sum of the remaining receipt fields.
  const compact = { truncated: true, items: [{ bytes: 13 }] };
  for (const totalBytes of [undefined, 0, 26]) {
    recordResult(vault, "inspect", performance.now(), compact, null, { source: "mcp", totalBytes });
  }
  recordResult(vault, "inspect", performance.now(), { items: [row, row] }, null, { source: "cli" });
  const logs = read(current).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(logs.map(entry => entry.bytes), [undefined, 0, 26, 26]);
  assert.ok(logs.every(entry => !("totalBytes" in entry) && !("items" in entry)));
});

test("H3: a failed overview keeps archived bytes; completely unresolved input logs zero", t => {
  const { vault, file, tmp, model, run } = fixture(t);
  fs.writeFileSync(file, fs.readFileSync(file).subarray(0, 33)); // Valid IHDR without pixels.
  const report = model("inspect", { paths: [file], overview: true });
  assert.ok(report.items[0].archiveCommitted && report.items[0].overviewError);
  const missing = run({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {
    name: "iris_inspect", arguments: { paths: [path.join(tmp, "missing.png")] },
  } });
  assert.equal(missing.result.isError, true);
  const [unresolved, preview] = readOperations(vault).items;
  assert.equal(unresolved.bytes, 0);
  assert.equal(preview.bytes, fs.statSync(file).size);
  assert.equal(preview.ok, false);
  assert.ok(!("cached" in preview));
});

test("H3: overflow cannot become a partial sum when inspect drops per-row bytes", t => {
  const { vault, file, run } = fixture(t);
  const image = vault.ingestFile(file);
  const rows = Array.from({ length: 20 }, () => ({ ...image }));
  rows.at(-1).bytes = Number.MAX_SAFE_INTEGER;
  t.mock.method(IrisVault.prototype, "inspect", () => rows);
  const reply = run({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {
    name: "iris_inspect", arguments: { paths: rows.map(row => row.sha256) },
  } });
  const report = JSON.parse(reply.result.content[0].text);
  assert.ok(report.truncated && report.items.some(row => row.bytes === undefined));
  const [log] = readOperations(vault).items;
  assert.equal(log.ok, true);
  assert.ok(!("bytes" in log));
});

test("H3: 15/19/20-slot inspect receipts log pre-truncation bytes once per input, including repeated SHA", t => {
  const { vault, tmp, file, current, run } = fixture(t);
  const other = path.join(tmp, "other.png");
  fs.writeFileSync(other, PNG.sync.write(new PNG({ width: 17, height: 29 })));
  const { sha256 } = vault.ingestFile(file, { userTitle: "私密\u0001".repeat(40) });
  const second = vault.ingestFile(other);
  const bytes = fs.statSync(file).size, otherBytes = fs.statSync(other).size;
  const missing = path.join(tmp, "缺失".repeat(30) + ".png");
  let omittedBytes = false;
  for (const count of [15, 19, 20]) {
    const failed = count === 19 ? 1 : 0;
    const paths = Array(count - 1 - failed).fill(count === 20 ? file : sha256);
    if (failed) paths.unshift(missing);
    paths.push(second.shortId);
    const expected = (count - 1 - failed) * bytes + otherBytes;
    const delivery = run({ jsonrpc: "2.0", id: count, method: "tools/call", params: {
      name: "iris_inspect", arguments: { paths },
    } }, { deferBatch: true });
    const [event] = delivery.events;
    assert.equal(event.totalBytes, expected);
    assert.deepEqual(event.diagnostics, { source: "mcp" });
    assert.ok(!("data" in event) && !("items" in event));
    const text = delivery.finish().result.content[0].text;
    assert.ok(Buffer.byteLength(text) <= MAX_INLINE_BYTES);
    const report = JSON.parse(text);
    assert.ok(report.truncated && !("totalBytes" in report));
    assert.deepEqual([report.count, report.failed, report.partial], [count, failed, !!failed]);
    omittedBytes ||= report.items.some(item => item.ok && !("bytes" in item));
    delivery.log();
    const [log] = readOperations(vault).items;
    assert.deepEqual([log.event, log.ok, log.bytes], ["inspect", !failed, expected]);
  }
  assert.ok(omittedBytes, "fixture must exercise a lossy bytes projection");
  const raw = read(current);
  assert.equal(raw.trim().split("\n").length, 3);
  for (const token of [sha256, second.sha256, file, "私密", "缺失", "totalBytes"]) assert.ok(!raw.includes(token));
});

test("32 deferred audits survive a prewarm overflow and both queues flush only to their own vault", t => {
  const { vault, tmp, current } = fixture(t);
  vault.ensureLayout();
  const other = new IrisVault(path.join(tmp, "other"));
  other.ensureLayout();
  const before = droppedEvents;
  const warm = bytes => recordOperation(vault, "crop", { defer: true, source: "prewarm", bytes, cached: false, strategy: "crop" });
  warm(999);
  for (let i = 0; i < 32; i++) {
    recordResult(vault, "verify", performance.now(), { bytes: i }, null, i ? { source: "app", defer: true } : true);
    warm(i);
  }
  assert.equal(droppedEvents, before + 1);
  recordOperation(other, "inspect");
  assert.deepEqual(readOperations(other).items.map(r => r.event), ["inspect"]);
  assert.equal(fs.existsSync(vault.logsDir), false);
  recordOperation(new IrisVault(vault.root), "note");
  recordOperation(vault, "inspect");
  const rows = read(current).trimEnd().split("\n").map(line => JSON.parse(line));
  assert.equal(rows.length, 66);
  for (let i = 0; i < 32; i++) {
    const [audit, crop] = rows.slice(i * 2, i * 2 + 2);
    assert.deepEqual([audit.event, audit.bytes, audit.source], ["verify", i, i ? "app" : undefined]);
    assert.deepEqual([crop.event, crop.bytes, crop.source, crop.cached], ["crop", i, "prewarm", false]);
  }
  assert.deepEqual(rows.slice(-2).map(row => row.event), ["note", "inspect"]);
});

test("P2-05: CLI verify neither creates logs nor repairs or rotates a full torn generation", async t => {
  const { vault, tmp, file, current, previous } = fixture(t);
  vault.ingestFile(file);
  const verify = async () => JSON.parse(await runNode(tmp, [
    fileURLToPath(new URL("../src/cli.mjs", import.meta.url)), "verify", "--vault", vault.root,
  ]));
  assert.equal((await verify()).ok, true);
  assert.equal(fs.existsSync(vault.logsDir), false);
  vault.directory(vault.logsDir, true);
  fs.writeFileSync(current, "x".repeat(MAX_LOG_BYTES - 8) + "\npartial");
  fs.writeFileSync(previous, "old\n");
  const state = () => [current, previous].map(f => [fs.statSync(f).mtimeMs, fs.readFileSync(f)]);
  const before = state();
  const report = await verify();
  assert.equal(report.ok, true);
  assert.ok(report.warnings.some(w => w.startsWith("logs:")));
  assert.deepEqual(state(), before);
});

test("P2-06: both undefined lstat and ENOENT after enumeration are benign for staging temporaries only", t => {
  const { vault, file } = fixture(t);
  const { blobPath, notePath } = vault.ingestFile(file);
  const dirs = [path.dirname(blobPath), path.dirname(notePath), vault.pendingDir];
  const gone = new Set(), errors = new Set();
  for (const dir of dirs) {
    gone.add(path.join(dir, ".gone.tmp"));
    errors.add(path.join(dir, ".throw.tmp"));
  }
  for (const f of [...gone, ...errors]) fs.writeFileSync(f, "x");
  const stat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (name, ...args) => {
    if (gone.delete(name)) fs.unlinkSync(name);
    if (errors.delete(name)) {
      fs.unlinkSync(name);
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    }
    return stat(name, ...args);
  });
  const report = vault.verify();
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.deepEqual(report.temporaryFiles, []);
  assert.equal(gone.size + errors.size, 0);
  fs.unlinkSync(notePath);
  assert.equal(vault.verify().ok, false);
});

test("P2-07: a later failure under the same lock cannot turn completed recovery into a failed event", t => {
  const { vault, file } = fixture(t);
  const interrupt = t.mock.method(vault, "saveIndex", () => { throw new Error("interrupted"); });
  vault.ingestFile(file);
  interrupt.mock.restore();
  assert.throws(() => vault.withLock(() => {
    vault.loadIndex();
    assert.equal(vault.pendingFiles().length, 0);
    throw Object.assign(new Error("following business failed"), { code: "ENOSPC" });
  }), /following business/);
  const [event] = readOperations(vault).items;
  assert.equal(event.event, "recover");
  assert.equal(event.source, undefined);
  assert.equal(event.ok, true);
  assert.equal(event.code, undefined);
  assert.equal(vault.verify().ok, true);
});

test("P2-08: stable anchors survive insertion, two real rotations, retries, and reject cross-vault use", async t => {
  const { vault, current, tmp } = fixture(t);
  vault.ensureLayout();
  const add = bytes => recordOperation(vault, "crop", { bytes });
  for (let i = 1; i <= 8; i++) add(i);
  const page = async cursor => (await app("logs", { cursor, limit: 2 })).structuredContent.data;
  const first = (await app("logs", { limit: 2 })).structuredContent.data;
  assert.ok(first.nextCursor.endsWith(":" + first.items[1].id));
  add(9);
  const second = await page(first.nextCursor);
  assert.deepEqual(second.items.map(r => r.bytes), [6, 5]);
  for (const n of [10, 11]) {
    fs.appendFileSync(current, "x".repeat(MAX_LOG_BYTES - fs.statSync(current).size - 1) + "\n");
    add(n);
  }
  const third = await page(second.nextCursor);
  const last = await page(third.nextCursor);
  assert.deepEqual(await page(first.nextCursor), second);
  assert.equal(last.nextCursor, null);
  const rows = [first, second, third, last].flatMap(p => p.items);
  assert.deepEqual(rows.map(r => r.bytes), [8, 7, 6, 5, 4, 3, 2, 1]);
  assert.equal(new Set(rows.map(r => r.id)).size, 8);
  assert.deepEqual(readOperations(vault).items.map(r => r.bytes), [11, 10]);
  const other = new IrisVault(path.join(tmp, "other"));
  assert.throws(() => readOperations(other, { cursor: first.nextCursor }), { code: "LOG_CURSOR_EXPIRED" });
  await assert.rejects(app("logs", { cursor: first.nextCursor, offset: 1 }), /cursor or offset/);
});

test("P2-08: identical legacy lines have independent anchors and stale snapshots never silently restart", async t => {
  const { vault, current } = fixture(t);
  vault.directory(vault.logsDir, true);
  const old = { event: "note", recordedAt: new Date().toISOString(), durationMs: 0, ok: true };
  fs.writeFileSync(current, (JSON.stringify(old) + "\n").repeat(4));
  const { items, nextCursor } = readOperations(vault, { limit: 2 });
  const more = readOperations(vault, { cursor: nextCursor });
  assert.equal(new Set([...items, ...more.items].map(r => r.id)).size, 4);
  for (let i = 0; i < 5; i++) readOperations(vault, { limit: 1 });
  assert.equal((await app("logs", { cursor: nextCursor })).structuredContent.error.code, "LOG_CURSOR_EXPIRED");
});

test("log rotation and lock release retry transient errors without losing the event", t => {
  const { vault, lock, current, previous } = fixture(t);
  vault.ensureLayout();
  vault.directory(vault.logsDir, true);
  fs.writeFileSync(current, "x".repeat(MAX_LOG_BYTES - 1) + "\n");
  const before = droppedEvents, { renameSync, rmdirSync } = fs;
  let rotations = 0, releases = 0;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (from === current && !rotations++) throw Object.assign(new Error("busy"), { code: "EACCES" });
    return renameSync(from, to);
  });
  t.mock.method(fs, "rmdirSync", (dir, ...args) => {
    if (dir === lock && !releases++) throw Object.assign(new Error("busy"), { code: "EPERM" });
    return rmdirSync(dir, ...args);
  });
  recordOperation(vault, "crop");
  assert.deepEqual([rotations, releases, droppedEvents], [2, 2, before]);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.statSync(previous).size, MAX_LOG_BYTES);
  assert.equal(JSON.parse(read(current)).event, "crop");
});

test("log writer rechecks ownership on every release retry and leaves a replacement lock intact", t => {
  const { vault, lock } = fixture(t);
  vault.ensureLayout();
  const rmdir = fs.rmdirSync;
  let attempts = 0;
  t.mock.method(fs, "rmdirSync", (dir, ...args) => {
    if (dir === lock && !attempts++) {
      fs.renameSync(lock, lock + ".old");
      fs.mkdirSync(lock);
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    return rmdir(dir, ...args);
  });
  recordOperation(vault, "crop");
  assert.equal(attempts, 1);
  assert.ok(fs.existsSync(lock));
});

test("log readers detect rotation across adjacent 64-bit inode numbers", t => {
  const { vault, current } = fixture(t);
  vault.ensureLayout();
  recordOperation(vault, "crop");
  const lstat = fs.lstatSync;
  let ino = 2n ** 55n;
  t.mock.method(fs, "lstatSync", (file, options) => {
    const stat = lstat(file, options);
    if (file === current) stat.ino = options?.bigint ? ino++ : Number(ino);
    return stat;
  });
  assert.throws(() => readOperations(vault), { code: "LOG_BUSY" });
});

test("direct log page limits are clamped to 1..200 for both initial reads and cursor continuation", t => {
  const { vault, current } = fixture(t);
  vault.ensureLayout();
  recordOperation(vault, "crop");
  fs.writeFileSync(current, read(current).repeat(202));
  const first = readOperations(vault, { limit: 0 });
  const second = readOperations(vault, { limit: -1, cursor: first.nextCursor });
  assert.equal(first.items.length, 1);
  assert.equal(second.items.length, 1);
  assert.notEqual(first.items[0].id, second.items[0].id);
  assert.equal(readOperations(vault, { limit: 999 }).items.length, 200);
});

test("bounded JSONL rotates both 1 MiB generations and recovers a partial UTF-8 tail before appending", async t => {
  const { vault, current, previous } = fixture(t);
  vault.ensureLayout();
  recordOperation(vault, "inspect", { bytes: 1 });
  const line = read(current);
  const n = Math.floor(MAX_LOG_BYTES / Buffer.byteLength(line));
  fs.writeFileSync(current, line.repeat(n));
  fs.writeFileSync(previous, line);
  recordOperation(vault, "overview", { bytes: 2, source: "cli", ref: "aaaa1234", cached: false, strategy: "single" });
  assert.equal(read(previous), line.repeat(n));
  assert.equal(JSON.parse(read(current)).event, "overview");
  fs.appendFileSync(current, Buffer.from([123, 34, 228, 184]));
  recordOperation(vault, "crop", { bytes: 3 });
  const page = (await app("logs", { limit: 2 })).structuredContent.data;
  assert.deepEqual(page.items.map(r => r.bytes), [3, 2]);
  assert.equal(page.items[1].cached, false);
  assert.equal(page.nextOffset, 2);
  assert.equal(page.invalid, 0);
  assert.equal(page.total, n + 2);
  const next = await app("logs", { offset: 2, limit: 200 });
  assert.ok(Buffer.byteLength(JSON.stringify(next)) < 256 * 1024);
  assert.equal(next.structuredContent.data.items.length, 200);
  assert.equal(next.structuredContent.data.items[0].bytes, 1);
  assert.equal(readOperations(vault).items.length, 100);
  for (const file of [current, previous]) assert.ok(fs.statSync(file).size <= 1048576);
});

test("model and upload events use an allowlist; browsing, thumbnails and caller text are never logged", async t => {
  const { vault, current, model, file } = fixture(t);
  const secret = "secret-私人";
  const { sha256 } = model("inspect", { paths: [file], conversationId: secret }).items[0];
  model("overview", { ref: sha256 });
  model("crop", { ref: sha256, boxes: [{ x: 0, y: 0, w: 5, h: 5 }] });
  model("note", { ref: sha256, aiTitle: secret, summary: secret, content: secret, level: "overview" });
  model("note", { ref: sha256 });
  const { uploadId } = (await app("ingest_begin", { originalName: "private.png", bytes: 10, via: "app-picker" })).structuredContent.data;
  await app("ingest_cancel", { uploadId });
  recordOperation(vault, "reveal", { code: "SECRET", ok: false, sha256, base64: "SECRET", stack: "SECRET",
    uploadId, originalName: "private.png", conversationId: secret, path: file, title: secret.repeat(1000) });
  const log = read(current);
  for (const token of ["secret", "SECRET", "private.png", sha256, uploadId, vault.root, "iVBORw0"]) {
    assert.ok(!log.includes(token));
  }
  const lines = log.trim().split("\n");
  assert.ok(lines.every(row => Buffer.byteLength(row) + 1 <= 1024));
  const rows = lines.map(row => JSON.parse(row));
  const ref = sha256.slice(0, 8);
  assert.deepEqual(rows.map(r => [r.event, r.source, r.ref, r.strategy, r.cached]), [
    ["inspect", "mcp", ref, undefined, undefined],
    ["overview", "mcp", ref, "single", false],
    ["crop", "mcp", ref, "crop", false],
    ["note", "mcp", ref, undefined, undefined],
    ["note", "mcp", ref, undefined, undefined],
    ["ingest.cancel", "app", undefined, undefined, undefined],
    ["reveal", undefined, undefined, undefined, undefined],
  ]);
  assert.equal(rows[0].bytes, fs.statSync(file).size);
  assert.equal(rows.at(-1).code, "FAILED");
  assert.ok(rows.every(r => Number.isInteger(r.durationMs) && r.durationMs >= 0));
  await app("list", { scope: "all" });
  await app("detail", { sha256 });
  await app("consumption", { items: [{ sha256, region: null }] });
  await app("health", { mode: "summary" });
  model("index", {});
  for (let i = 0; i < 2; i++) await app("image", { sha256, tier: "thumb" });
  assert.equal(read(current), log);
  fs.appendFileSync(current, JSON.stringify({ ...rows[0], title: secret, stack: secret }) + "\n");
  assert.ok(!JSON.stringify(await app("logs", {})).includes(secret));
});

test("App commit and reveal take the short ref from successful receipts, not failed caller digests", async t => {
  const { vault, file, current } = fixture(t);
  const bytes = fs.readFileSync(file), sha256 = sha256Buffer(bytes), ref = sha256.slice(0, 8);
  const { uploadId } = (await app("ingest_begin", {
    originalName: "private.png", bytes: bytes.length, via: "app-picker",
  })).structuredContent.data;
  await app("ingest_chunk", { uploadId, offset: 0, chunkSha256: sha256, base64: bytes.toString("base64") });
  const unknown = "deadbeef".repeat(8);
  assert.equal((await app("ingest_commit", { uploadId, expectedSha256: unknown })).isError, true);
  assert.equal((await app("ingest_commit", { uploadId })).structuredContent.data.sha256, sha256);
  const reveal = sha256 => executeAppTool("iris_app_reveal", { sha256 }, { launcher: {
    spawn() {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("exit", 0));
      return child;
    },
  } });
  assert.equal((await reveal(sha256)).structuredContent.data.revealed, true);
  assert.equal((await reveal(unknown)).isError, true);
  const rows = readOperations(vault).items.reverse();
  assert.deepEqual(rows.map(r => [r.event, r.source, r.ok, r.ref]), [
    ["ingest.commit", "app", false, undefined], ["ingest.commit", "app", true, ref],
    ["reveal", "app", true, ref], ["reveal", "app", false, undefined],
  ]);
  assert.ok(rows.every(r => !("strategy" in r) && !("cached" in r)));
  for (const value of [sha256, "deadbeef", uploadId, "private.png", vault.root]) assert.ok(!read(current).includes(value));
});

test("writer contention, disk failures and hard links cannot replace or block an archive receipt", async t => {
  const { vault, file, current, lock, model, tmp } = fixture(t);
  const { sha256 } = model("inspect", { paths: [file] }).items[0];
  const before = droppedEvents;
  fs.mkdirSync(lock);
  const note = () => model("note", { ref: sha256, content: "safe", level: "overview" });
  assert.equal(note().appended, 1);
  assert.equal(droppedEvents, before + 1);
  assert.ok(fs.existsSync(lock));
  fs.rmdirSync(lock);
  const write = t.mock.method(fs, "appendFileSync", () => { throw new Error("disk failed"); });
  assert.equal(note().appended, 1);
  write.mock.restore();
  assert.equal(droppedEvents, before + 2);
  assert.ok(!fs.existsSync(lock));
  const other = path.join(tmp, "outside");
  fs.linkSync(current, other);
  const body = read(other);
  assert.equal(note().appended, 1);
  assert.equal(read(other), body);
  assert.equal(droppedEvents, before + 3);
  assert.equal(vault.loadNoteDoc(sha256).observations.length, 3);
  assert.equal((await app("health", { mode: "summary" })).structuredContent.data.droppedEvents, droppedEvents);
  assert.ok(vault.verify().ok);
});

test("summary is non-mutating, pending and lock diagnostics stay separate; recovery logs only after vault release", async t => {
  const { vault, file, lock, current } = fixture(t);
  const inspect = t.mock.method(vault, "saveIndex", () => { throw new Error("interrupt"); });
  const item = vault.ingestFile(file);
  inspect.mock.restore();
  const intent = vault.pendingFiles()[0];
  const before = read(intent);
  fs.mkdirSync(lock, { recursive: true });
  const summary = (await app("health", { mode: "summary" })).structuredContent.data;
  assert.equal(summary.pending, 1);
  for (const key of ["PENDING", "LOG_LOCK", "INDEX_UNAVAILABLE"]) assert.ok(summary.warnings.includes(key));
  assert.ok(!fs.existsSync(vault.indexPath));
  assert.equal(read(intent), before);
  fs.rmdirSync(lock);
  const mkdir = fs.mkdirSync;
  const states = [];
  t.mock.method(fs, "mkdirSync", (dir, ...args) => {
    if (dir === lock) states.push(fs.existsSync(vault.lockPath));
    return mkdir(dir, ...args);
  });
  assert.equal(vault.loadIndex().items[item.sha256].seenCount, 1);
  assert.deepEqual(states, [false]);
  assert.equal(JSON.parse(read(current)).event, "recover");
  const health = (await app("health", { mode: "summary" })).structuredContent.data;
  assert.equal(health.totalItems, 1);
  assert.equal(health.totalBlobBytes, fs.statSync(file).size);
  assert.deepEqual(health.byNoteStatus, { none: 1, overview: 0, "verified-1:1": 0 });
  assert.equal(health.pending, 0);
});

test("verify is exclusive and read-only: malformed logs, expired uploads and corrupt thumbs warn, not CAS failures", async t => {
  const { vault, file, current } = fixture(t);
  const { sha256, blobPath } = vault.ingestFile(file);
  const { uploadId } = beginUpload(vault, { bytes: 25, originalName: "x", via: "app-paste" });
  const session = path.join(vault.uploadsDir, uploadId, "session.json");
  fs.writeFileSync(session, JSON.stringify({ ...JSON.parse(read(session)), updatedAt: 0 }));
  const thumb = path.join(vault.directory(vault.thumbsDir, true), sha256 + "_th_t1_m320.png");
  fs.writeFileSync(thumb, "invalid");
  vault.directory(vault.logsDir, true);
  fs.writeFileSync(current, "bad\nhalf");
  const files = [current, session, thumb, blobPath, vault.indexPath, vault.absPath(vault.noteRelPath(sha256))];
  const snapshot = () => files.map(f => [fs.statSync(f).mtimeMs, fs.readFileSync(f)]);
  const before = snapshot();
  const first = app("health", { mode: "verify" });
  const second = await app("health", { mode: "verify" });
  assert.equal(second.structuredContent.error.code, "VERIFY_BUSY");
  const report = (await first).structuredContent.data;
  assert.equal(report.ok, true);
  assert.equal(report.checkedBlobs, 1);
  assert.equal(report.checkedNotes, 1);
  assert.deepEqual(report.errors, []);
  for (const key of ["logs", "thumbs", ".uploads"]) assert.ok(report.warnings.some(w => w.startsWith(key)));
  assert.deepEqual(snapshot(), before);
  recordOperation(vault, "inspect");
  assert.deepEqual(readOperations(vault).items.map(i => [i.event, i.source]),
    [["inspect", undefined], ["verify", "app"], ["verify", "app"]]);
  fs.writeFileSync(blobPath, "corrupt");
  assert.equal(vault.verify().ok, false);
});

test("linked optional directories are not followed, and cannot turn a good CAS into a bad one", async t => {
  const { vault, file, tmp, model } = fixture(t);
  const { sha256 } = vault.ingestFile(file);
  const outside = path.join(tmp, "untouched");
  fs.mkdirSync(outside);
  for (const dir of [vault.logsDir, vault.thumbsDir, vault.uploadsDir]) fs.symlinkSync(outside, dir, "junction");
  assert.equal(model("note", { ref: sha256, level: "overview", content: "still available" }).appended, 1);
  const result = vault.verify();
  assert.equal(result.ok, true);
  assert.equal(result.warnings.length, 3);
  assert.equal((await app("logs", {})).isError, true);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("H1: operation log allowlist preserves HARDLINK_REPAIR_REQUIRED without downgrading to FAILED", t => {
  const { vault } = fixture(t);
  vault.ensureLayout();
  recordOperation(vault, "verify", { ok: false, code: "HARDLINK_REPAIR_REQUIRED", source: "app" });
  recordOperation(vault, "rebuild-index", { ok: false, code: "HARDLINK_REPAIR_REQUIRED", source: "cli" });
  const rows = readOperations(vault).items;
  assert.deepEqual(rows.map(r => [r.event, r.ok, r.code, r.source]), [
    ["rebuild-index", false, "HARDLINK_REPAIR_REQUIRED", "cli"],
    ["verify", false, "HARDLINK_REPAIR_REQUIRED", "app"],
  ]);
});
