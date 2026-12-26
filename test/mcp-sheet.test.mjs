import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { PNG } from "pngjs";
import { resolveConfig } from "../src/config.mjs";
import { consumption, conversationField } from "../src/consumption.mjs";
import { clearConversationHistoryLocked, readConversationHistory } from "../src/conversation-history.mjs";
import { CropEvidenceTracker } from "../src/crop-evidence.mjs";
import { bumpGenerationLocked } from "../src/governance.mjs";
import { createMcpHandler, executeTool, serializeSheet } from "../src/mcp-server.mjs";
import { PrewarmSession } from "../src/prewarm.mjs";
import { SHEET_GRIDS, SheetQueries } from "../src/sheet.mjs";
import { IrisVault } from "../src/vault.mjs";

const host = "private-host", filter = "private-filter";
function bounded(text) {
  assert.ok(Buffer.byteLength(text) <= 8000);
  return JSON.parse(text);
}

function body(frame, error = false) {
  assert.equal(frame.error, undefined);
  const text = frame.result.content[0].text;
  assert.equal(frame.result.isError, error, text);
  return bounded(text);
}

function fixture(t, scan = {}, tracker = new CropEvidenceTracker()) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-mcp-sheet-")));
  const vault = new IrisVault(path.join(dir, "vault"));
  const configOptions = { home: dir, vaultDir: vault.root, configPath: path.join(dir, "prefs", "config.json"),
    legacyDir: path.join(dir, "legacy"), env: {} };
  const records = tracker && t.mock.method(tracker, "record");
  const sheetQueries = new SheetQueries({ scan: { now: () => 0, ...scan } });
  const { handlePayload: run, close } = createMcpHandler({ configOptions, sheetQueries, evidenceTracker: tracker });
  t.after(() => {
    close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  let id = 0, n = 0;
  run({ jsonrpc: "2.0", id: ++id, method: "initialize", params: {
    protocolVersion: "2025-11-25", clientInfo: { name: "sheet", version: "1" }, capabilities: {},
  } });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  function call(args, conversation, options, name = "iris_sheet") {
    return run({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args,
      ...(conversation !== undefined && { _meta: { [conversationField]: conversation } }) } }, options);
  }
  const stage = (args, conversation) => call(args, conversation, { deferBatch: true });
  async function deliver(args, conversation) {
    const batch = await stage(args, conversation);
    const result = body(batch.finish());
    await batch.confirmDelivery();
    batch.log();
    return result;
  }
  function image(width = 60, height = 30) {
    const file = path.join(dir, "private-file-" + ++n + ".png");
    fs.writeFileSync(file, PNG.sync.write({ width, height, data: Buffer.alloc(4 * width * height, n) }));
    return vault.ingestFile(file, { conversationId: filter, project: "private-project", tags: ["private-tag"],
      aiTitle: "private-title-" + n });
  }
  return { dir, vault, configOptions, run, call, stage, deliver, image, records, tracker };
}

test("sheet browse: auto starts at 3x4, cursor stays vault-bound and a grid override resets the limit", t => {
  const { dir, vault, call, image } = fixture(t);
  const items = Array.from({ length: 17 }, () => image());
  const first = body(call({ tag: "private-tag", query: "private-title", project: "private-project" }));
  assert.deepEqual([first.mode, first.grid, first.count, first.matched], ["browse", "3x4", 12, 17]);
  assert.equal(first.sheets[0].pixelExact, false);
  const cursor = first.nextCursor;
  assert.ok(cursor);
  const index = args => call(args, undefined, undefined, "iris_index");
  assert.equal(body(index({ cursor }), true).code, "CURSOR_EXPIRED");
  assert.equal(body(call({ cursor: body(index({ limit: 1 })).nextCursor }), true).code, "CURSOR_EXPIRED");
  assert.equal(call({ cursor, tag: "private-tag" }).error.code, -32602);
  assert.equal(call({ cursor, vaultDir: path.join(dir, "wrong") }).error.code, -32602);
  const second = body(call({ cursor, grid: "2x2", vaultDir: vault.root }));
  assert.deepEqual([second.grid, second.count], ["2x2", 4]);
  assert.ok(second.nextCursor && second.nextCursor !== cursor);
  assert.equal(body(call({ cursor }), true).code, "CURSOR_EXPIRED");
  const last = body(call({ cursor: second.nextCursor }));
  assert.deepEqual([last.grid, last.count, last.nextCursor], ["2x2", 1, null]);
  const returned = [first, second, last].flatMap(page => page.sheets[0].slots.map(r => r.sha256));
  assert.deepEqual(returned.sort(), items.map(it => it.sha256).sort());
});

test("sheet deep scans continue through empty pages without rendering or locking", t => {
  const { image, vault, call } = fixture(t, { maxNotes: 1 });
  image(); image();
  const lock = t.mock.method(IrisVault.prototype, "withLock");
  const first = body(call({ includeObservations: true, query: "no-such-observation" }));
  assert.deepEqual([first.mode, first.grid, first.count, first.scanned, first.sheets], ["browse", "auto", 0, 1, []]);
  assert.equal(Object.hasOwn(first, "matched"), false);
  assert.ok(first.nextCursor);
  const last = body(call({ cursor: first.nextCursor }));
  assert.deepEqual([last.scanned, last.matched, last.nextCursor, last.sheets], [2, 0, null, []]);
  assert.equal(lock.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(vault.cropsDir).filter(file => file.endsWith(".png")), []);
});

test("sheet cursor is leased across a real prewarm unlock wait, and is reusable after a render failure", async t => {
  const { configOptions: options, image, call } = fixture(t);
  const item = image();
  image(); image();
  const first = body(call({ grid: "pack", limit: 1 }));
  const cursor = first.nextCursor;
  assert.ok(cursor);
  const prewarm = new PrewarmSession();
  let release, entered;
  const pendingUnlock = new Promise(resolve => { release = resolve; });
  const publishing = new Promise(resolve => { entered = resolve; });
  t.mock.method(IrisVault.prototype, "publishCold", () => {
    entered(true);
    return { published: false, pendingUnlock };
  });
  const binding = { config: resolveConfig(options), options, state: { retired: false } };
  try {
    prewarm.replace(binding, { paneId: randomUUID(), revision: 1,
      items: [{ sha256: item.sha256, region: { x: 0, y: 0, w: 10, h: 10 } }] });
    assert.ok(await Promise.race([publishing, prewarm.whenIdle()]), "prewarm never reached the unlock barrier");
    const accepted = call({ cursor });
    assert.ok(accepted instanceof Promise);
    assert.equal(body(call({ cursor }), true).code, "CURSOR_EXPIRED");
    release();
    const next = body(await accepted);
    assert.equal(next.count, 1);
    const continuation = { cursor: next.nextCursor };
    const lock = t.mock.method(IrisVault.prototype, "withLock", () => { throw Object.assign(new Error(), { code: "EIO" }); });
    assert.equal(body(call(continuation), true).code, "EIO");
    lock.mock.restore();
    assert.equal(body(call(continuation)).nextCursor, null);
  } finally {
    release();
    await prewarm.whenIdle();
    prewarm.close();
  }
});

test("sheet schema and lookup reject unknown options, conflicts and even existing local paths without ingesting", t => {
  const { dir, run, vault, call, image } = fixture(t);
  const { tools } = run({ jsonrpc: "2.0", id: 100, method: "tools/list" }).result;
  const { inputSchema } = tools.find(tool => tool.name === "iris_sheet");
  assert.equal(inputSchema.additionalProperties, false);
  assert.deepEqual(inputSchema.properties.grid.enum, SHEET_GRIDS);
  const { sha256 } = image();
  const file = path.join(dir, "new.png");
  fs.writeFileSync(file, PNG.sync.write({ width: 1, height: 1, data: Buffer.alloc(4) }));
  const before = fs.readFileSync(vault.indexPath);
  const resolve = t.mock.method(IrisVault.prototype, "resolveRef");
  for (const args of [
    { refs: [] }, { refs: [file] }, { refs: [sha256, file] }, { refs: ["1234abc"] }, { refs: [sha256], limit: 1 },
    { refs: [sha256], conversationId: filter }, { query: "x", fields: [] }, { stats: true }, { grid: "2x2", limit: 5 },
    { refs: Array(26).fill(sha256) }, { refs: [sha256], cursor: "invalid" }, { unexpected: true },
  ]) assert.equal(call(args).error.code, -32602);
  assert.equal(body(call({ refs: ["0".repeat(64)] }), true).code, "IMAGE_NOT_FOUND");
  const args = { vaultDir: vault.root, refs: [sha256.slice(0, 8).toUpperCase(), sha256], grid: "pack" };
  const result = bounded(executeTool("iris_sheet", args).text);
  assert.deepEqual(result.sheets[0].packedRegions.map(r => r.sha256), [sha256, sha256]);
  assert.equal(resolve.mock.callCount(), 0);
  assert.deepEqual(fs.readFileSync(vault.indexPath), before);
});

test("browse, contact grids, missing hosts and oversize originals never consume or persist history", async t => {
  const { image, vault, records, stage, deliver } = fixture(t);
  const a = image(), b = image(), refs = [a.sha256, b.sha256];
  const markers = (...extra) => [host, filter].map(id => consumption.query(vault.physicalKey, id, [a, b, ...extra]));
  const before = markers();
  await deliver({ refs }, host);
  await deliver({ grid: "2x2", refs }, host);
  await deliver({ grid: "pack", conversationId: filter }); // membership cannot stand in for host identity
  await deliver({ grid: "pack", conversationId: filter }, "  ");
  assert.equal(records.mock.callCount(), 0);
  await deliver({ grid: "pack", conversationId: filter }, host);
  assert.deepEqual(records.mock.calls.map(c => c.arguments[0].conversationId), [host, host]);
  assert.deepEqual(markers(), before, "browse and contact grids never start a consumption sequence");
  await deliver({ grid: "pack", refs });
  await deliver({ grid: "pack", refs }, "  ");
  assert.equal(records.mock.callCount(), 2);
  const large = image(2001, 4);
  const oversize = await deliver({ grid: "pack", refs: [large.sha256] }, host);
  assert.equal(oversize.sheets[0].reason, "OVERSIZE");
  const failed = stage({ grid: "pack", refs: [a.sha256, "0".repeat(64)] }, host);
  assert.equal(body(failed.finish(), true).code, "IMAGE_NOT_FOUND");
  await failed.confirmDelivery();
  for (const marker of markers(large)) assert.deepEqual(marker.consumed, [null, null, null]);
  assert.equal(readConversationHistory(vault.root).exists, false);
});

test("only confirmed refs + pack credit each distinct full image once for the host", async t => {
  const { image, vault, records, tracker, stage } = fixture(t);
  const a = image(), b = image(34, 50), refs = [a.sha256, b.sha256, a.sha256];
  const credits = t.mock.method(consumption, "record");
  const markers = id => consumption.query(vault.physicalKey, id, [a, b]).consumed;
  const batch = stage({ grid: "pack", refs }, " " + host + " ");
  await batch.confirmDelivery(); // No review yet.
  const pack = body(batch.finish());
  assert.deepEqual(pack.sheets[0].packedRegions.map(r => r.readId), ["#1", "#2", "#3"]);
  assert.equal(records.mock.callCount(), 0);
  assert.deepEqual(markers(host), [null, null]);
  assert.equal(readConversationHistory(vault.root).exists, false);
  await batch.confirmDelivery();
  await batch.confirmDelivery();
  assert.equal(records.mock.callCount(), 2);
  assert.equal(credits.mock.callCount(), 1);
  const expected = [a, b].map(({ sha256 }) => ({ sha256, region: null }));
  assert.deepEqual(credits.mock.calls[0].arguments[3], expected);
  const [seq, other] = markers(host);
  assert.ok(seq > 0 && seq === other);
  assert.deepEqual(markers(filter), [null, null]);
  const disk = readConversationHistory(vault.root);
  assert.equal(disk.revision, 1);
  assert.deepEqual([...disk.conversations.keys()], [host]);
  const entries = disk.conversations.get(host).entries;
  assert.deepEqual(entries.map(({ sha256, region }) => ({ sha256, region })),
    expected.sort((x, y) => x.sha256.localeCompare(y.sha256)));
  for (const [i, item] of [a, b].entries()) {
    const [binding, regions] = records.mock.calls[i].arguments;
    assert.equal(binding.conversationId, host);
    assert.equal(binding.sha256, item.sha256);
    const full = { x: 0, y: 0, w: item.width, h: item.height };
    assert.deepEqual(regions, [full]);
    assert.equal(tracker.coverage(binding, full), "covered");
    assert.equal(tracker.coverage({ ...binding, conversationId: filter }, full), "unverified");
  }
});

test("refs + pack pins consumption independently of optional crop evidence", async t => {
  const { vault, image, stage } = fixture(t, {}, null);
  const a = image(), b = image();
  const batch = stage({ grid: "pack", refs: [a.sha256, b.sha256] }, host);
  body(batch.finish());
  fs.utimesSync(b.blobPath, 1, 1);
  await batch.confirmDelivery();
  const [first, second] = consumption.query(vault.physicalKey, host, [a, b]).consumed;
  assert.ok(first > 0);
  assert.equal(second, null);
  assert.deepEqual(readConversationHistory(vault.root).conversations.get(host).entries.map(e => e.sha256), [a.sha256]);
});

test("a clear during a pack join or after review fences history but preserves queue consumption", async t => {
  const { configOptions: options, image, vault, stage, deliver } = fixture(t);
  const items = [image(), image()], args = { grid: "pack", refs: items.map(it => it.sha256) };
  const clear = () => vault.withLock(() => clearConversationHistoryLocked(vault.root, { scope: "current", conversationId: host }));
  const read = () => readConversationHistory(vault.root);
  const prewarm = new PrewarmSession();
  try {
    prewarm.replace({ config: resolveConfig(options), options, state: { retired: false } }, {
      paneId: randomUUID(), revision: 1, items: items.map(({ sha256 }) => ({ sha256, region: null })),
    });
    await tick(); // After deferred dispatch, before the worker response.
    const pending = stage(args, host);
    assert.ok(pending instanceof Promise);
    const peer = clear(); // No in-process sequence fence: the disk epoch alone must prevent resurrection.
    const late = await pending;
    assert.equal(body(late.finish()).sheets[0].cached, true);
    await late.confirmDelivery();
    assert.equal(read().revision, peer.revision);
  } finally {
    await prewarm.whenIdle();
    prewarm.close();
  }
  assert.equal(read().conversations.size, 0);
  assert.ok(consumption.query(vault.physicalKey, host, items).consumed.every(seq => seq > 0));
  await deliver(args, host);
  assert.equal(read().conversations.get(host).entries.length, 2);
  const earlier = stage(args, host);
  body(earlier.finish());
  const local = clear();
  consumption.clearHistory(vault.physicalKey, host);
  await earlier.confirmDelivery();
  assert.equal(read().revision, local.revision);
  assert.deepEqual(consumption.history(vault.physicalKey, host), []);
});

test("pack checks each pinned source identity, recovery and deletion generation at confirmation", async t => {
  const { image, stage, records, vault } = fixture(t);
  const a = image(), b = image(), args = { grid: "pack", refs: [a.sha256, b.sha256] };
  const replaced = stage(args, host);
  body(replaced.finish());
  fs.utimesSync(a.blobPath, 1, 1);
  await replaced.confirmDelivery();
  assert.deepEqual(records.mock.calls.map(call => call.arguments[0].sha256), [b.sha256]);
  const markers = () => consumption.query(vault.physicalKey, host, [a, b]).consumed;
  const before = markers();
  assert.equal(before[0], null);
  assert.ok(before[1] > 0);
  assert.deepEqual(readConversationHistory(vault.root).conversations.get(host).entries.map(it => it.sha256), [b.sha256]);

  const recovering = stage(args, host);
  const refresh = IrisVault.refreshOutputGroups;
  const mock = t.mock.method(IrisVault, "refreshOutputGroups", groups => {
    refresh(groups);
    Object.assign(groups.get(vault.physicalKey).review, { lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false });
  });
  assert.equal(body(recovering.finish()).lockReleased, false);
  mock.mock.restore();
  await recovering.confirmDelivery();
  const stale = stage(args, host);
  body(stale.finish());
  vault.withLock(() => bumpGenerationLocked(vault.root, "deleteGen"));
  await stale.confirmDelivery();
  assert.equal(records.mock.callCount(), 1);
  assert.deepEqual(markers(), before);
  assert.equal(readConversationHistory(vault.root).revision, 1);
});

test("direct-only pack is credited without managed paths and only with a current delete generation", async t => {
  const { vault, image, stage, records } = fixture(t);
  const a = image(), b = image();
  const solo = stage({ grid: "pack", refs: [a.sha256] }, host);
  assert.equal(solo.pending.size, 0);
  assert.equal(body(solo.finish()).sheets[0].blobPath, a.blobPath);
  await solo.confirmDelivery();
  const stale = stage({ grid: "pack", refs: [b.sha256] }, host);
  body(stale.finish());
  vault.withLock(() => bumpGenerationLocked(vault.root, "deleteGen"));
  await stale.confirmDelivery();
  const [first, second] = consumption.query(vault.physicalKey, host, [a, b]).consumed;
  assert.ok(first > 0);
  assert.equal(second, null);
  assert.deepEqual(readConversationHistory(vault.root).conversations.get(host).entries.map(it => it.sha256), [a.sha256]);
  assert.equal(records.mock.callCount(), 0);
});

test("only managed sheet PNGs participate in output review; expiry has no single-SHA retry", async t => {
  const { vault, image, stage, records } = fixture(t);
  const a = image(), b = image(), large = image(2001, 4);
  const markers = () => consumption.query(vault.physicalKey, host, [a, b, large]).consumed;
  const args = { grid: "pack", refs: [a.sha256, b.sha256, large.sha256] };
  const batch = stage(args, host);
  const [request] = batch.pending.get(vault.physicalKey);
  const [packed, standalone] = request.data.sheets;
  assert.equal(standalone.blobPath, large.blobPath);
  assert.match(path.basename(packed.outputPath), /^sheet_sh1_[a-f0-9]{16}\.png$/);
  assert.deepEqual(request.paths, [packed.outputPath]);
  fs.unlinkSync(packed.outputPath);
  const failure = body(batch.finish(), true);
  assert.equal(failure.code, "OUTPUT_EXPIRED");
  assert.equal(failure.renderCompleted, false);
  assert.ok(!Object.hasOwn(failure, "retryBy"));
  await batch.confirmDelivery();
  batch.log();
  assert.equal(records.mock.callCount(), 0);
  assert.deepEqual(markers(), [null, null, null]);
  assert.equal(readConversationHistory(vault.root).exists, false);
  const retry = stage(args, host);
  assert.equal(body(retry.finish()).sheets[1].blobPath, large.blobPath);
  await retry.confirmDelivery();
  assert.deepEqual(records.mock.calls.map(c => c.arguments[0].sha256), [a.sha256, b.sha256]);
  const [first, second, third] = markers();
  assert.ok(first > 0 && second === first);
  assert.equal(third, null);
  assert.equal(readConversationHistory(vault.root).conversations.get(host).entries.length, 2);
});

test("sheet logs report only reviewed cache diagnostics, never refs, paths, titles or conversation filters", async t => {
  const { vault, image, deliver } = fixture(t);
  const a = image(), b = image();
  const args = { grid: "pack", refs: [a.sha256, b.sha256] };
  await deliver(args, host);
  await deliver({ ...args, toolSummary: "private-summary" }, host);
  await deliver({ grid: "pack", conversationId: filter, limit: 1 }, host);
  const raw = fs.readFileSync(path.join(vault.logsDir, "iris.jsonl"), "utf8");
  assert.doesNotMatch(raw, /private-|blobPath|outputPath|sha256|"ref"|title|sheet_sh1/);
  const rows = raw.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(r => r.cached), [false, true, undefined]);
  for (const row of rows) {
    assert.deepEqual([row.event, row.strategy, row.source, row.ok], ["sheet", "sheet", "mcp", true]);
    for (const key of Object.keys(row)) {
      assert.ok(["id", "recordedAt", "event", "ok", "durationMs", "source", "strategy", "cached"].includes(key));
    }
  }
});

const root = path.resolve("资料".repeat(1600)), cropsDir = path.join(root, "crops");
const file = "sheet_sh1_1234567890abcdef.png";
const guaranteed = {
  mode: "browse", count: 25, matched: 123456, scanned: 234567, skipped: 123,
  nextCursor: "x".repeat(22), lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false,
};
const managed = { standalone: false, cached: false, outputPath: path.join(cropsDir, file),
  fitsLosslessReadFile: true, size: "1998x1998" };
const images = Array.from({ length: 25 }, (_, i) => {
  const ref = i.toString(16).padStart(64, "a");
  return { ref, sha256: ref, title: "图".repeat(16), size: "2000x2000", date: "2026-12-27", noteStatus: "verified-1:1" };
});
function checkCompact(manifest) {
  const before = structuredClone(manifest);
  const result = bounded(serializeSheet(manifest, root, cropsDir));
  assert.deepEqual(manifest, before, "compaction must not change the delivery pins or original rows");
  for (const [key, value] of Object.entries(guaranteed)) assert.equal(result[key], value);
  assert.equal(result.grid, manifest.grid);
  assert.deepEqual([result.relativeToVault, result.cropsDir, result.titlesOmitted], [true, "crops", true]);
  return result;
}

test("sheet byte budget: 25 grid slots retain all 64-digit refs, routing, paging and recovery flags", () => {
  const slots = images.map((item, i) => ({ ...item, slot: "#" + String(i + 1).padStart(2, "0"),
    renderKind: "placeholder", reason: "UNSUPPORTED", rendered: false }));
  const grid = { ...managed, packed: false, pixelExact: false, maxNoteLevel: "none", slots };
  const manifest = { ...guaranteed, grid: "5x5", sheets: [grid] };
  const relative = checkCompact(manifest);
  assert.equal(relative.sheets[0].slots[0].reason, "UNSUPPORTED");
  const { sheets: [sheet], detailsOmitted } = checkCompact({ ...manifest, lockError: "\u0001".repeat(240) });
  assert.equal(detailsOmitted, true);
  assert.equal(sheet.file, file);
  assert.equal(sheet.outputPath, undefined);
  assert.equal(sheet.pixelExact, false);
  assert.deepEqual(sheet.slots.map(s => [s.slot, s.ref, s.rendered]), slots.map(s => [s.slot, s.ref, false]));
  assert.ok(sheet.slots.every(s => !("title" in s) && !("reason" in s)));
});

test("sheet byte budget: 25 direct blobs keep complete vault-relative paths, read IDs and accuracy flags", () => {
  const sheets = images.map((item, i) => ({ ...item, readId: "#" + (i + 1), standalone: true,
    cached: true, packed: false, blobPath: path.join(root, "blobs", item.sha256.slice(0, 2), item.sha256 + ".webp"),
    fitsLosslessReadFile: true, pixelExact: true, maxNoteLevel: "verified-1:1", reason: "WEBP" }));
  const manifest = { ...guaranteed, grid: "pack", idMode: "request-v1", sheets,
    lockError: "\u0001".repeat(240), pendingRecovery: true, recovery: "offline-lock-recovery" };
  const result = checkCompact(manifest);
  assert.deepEqual([result.idMode, result.detailsOmitted, result.truncated, result.pendingRecovery, result.recovery],
    ["request-v1", true, true, true, "offline-lock-recovery"]);
  assert.equal(result.sheets.length, 25);
  for (const [i, row] of result.sheets.entries()) {
    assert.deepEqual([row.readId, row.ref, row.pixelExact, row.maxNoteLevel, row.standalone, row.fitsLosslessReadFile],
      [sheets[i].readId, images[i].ref, true, "verified-1:1", true, true]);
    assert.equal(path.resolve(root, row.blobPath), sheets[i].blobPath);
    assert.ok(!path.isAbsolute(row.blobPath));
  }
  const relative = sheets.map((sheet, i) => ({ ...sheet, blobPath: result.sheets[i].blobPath }));
  assert.deepEqual(checkCompact({ ...manifest, sheets: relative, relativeToVault: true }), result);
});

test("sheet byte budget: packed rows keep dst for headerless IDs but not visible ones", () => {
  const packedRegions = images.map((item, i) => {
    const w = i === 0 ? 18 : 40, h = 20;
    return { ...item, slot: "#" + (i + 1), readId: "#" + (i + 1), region: { x: 0, y: 0, w, h },
      dst: { x: 16 + i * 64, y: 36, w, h } };
  });
  const sheet = { ...managed, packed: true, pixelExact: true, maxNoteLevel: "verified-1:1", idMode: "request-v1", packedRegions };
  const result = checkCompact({ ...guaranteed, grid: "pack", idMode: "request-v1", sheets: [sheet] });
  assert.equal(result.detailsOmitted, true);
  const rows = result.sheets[0].packedRegions;
  assert.deepEqual(rows.map(r => r.ref), images.map(r => r.ref));
  assert.deepEqual(rows[0].dst, packedRegions[0].dst);
  assert.ok(rows.slice(1).every(row => !Object.hasOwn(row, "dst")));
});
