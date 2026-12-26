import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { tryThumbLock } from "../src/cache-maintenance.mjs";
import { previewVault, resolveConfig } from "../src/config.mjs";
import { consumption, conversationField } from "../src/consumption.mjs";
import {
  HISTORY_FILE, MAX_CLEARED_CONVERSATIONS, MAX_HISTORY_BYTES, MAX_HISTORY_CONVERSATIONS, MAX_HISTORY_PER_CONVERSATION,
  appendConversationHistoryLocked, clearConversationHistoryLocked, effectiveClearEpoch, historyIdentity,
  purgeShaFromHistoryLocked, readClearEpoch, readConversationHistory,
} from "../src/conversation-history.mjs";
import { createMcpHandler } from "../src/mcp-server.mjs";
import { IrisVault } from "../src/vault.mjs";
import { runNode } from "./run-node.mjs";

const sha = i => i.toString(16).padStart(64, "0");
const roi = { x: 0, y: 1, w: 3, h: 4 };
const item = (i, consumedAt = i, region = null) => ({ sha256: sha(i), consumedAt, region });
const batch = (conversationId, items, capturedClearEpoch = 0) => ({ conversationId, items, capturedClearEpoch });
const doc = (fields = {}) => JSON.stringify({
  schemaVersion: 1, revision: 1, clearAllEpoch: 0, clearedConversations: [], conversations: [], ...fields,
});
const empty = { revision: 0, clearAllEpoch: 0, clearedConversations: new Map(), conversations: new Map() };
const io = () => Object.assign(new Error("private storage failure"), { code: "EIO" });

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-history-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(home, ".agy-iris-vault"), file = path.join(root, HISTORY_FILE);
  const vault = new IrisVault(root);
  const append = (batches, opts) => vault.withLock(() => appendConversationHistoryLocked(root, batches, opts));
  const clear = (scope, conversationId) => vault.withLock(() => clearConversationHistoryLocked(root, { scope, conversationId }));
  const purge = id => vault.withLock(() => purgeShaFromHistoryLocked(root, id));
  const read = () => readConversationHistory(root);
  const ingest = () => {
    const input = path.join(home, "private.png");
    fs.writeFileSync(input, PNG.sync.write(new PNG({ width: 5, height: 5 })));
    return vault.ingestFile(input).sha256;
  };
  return { home, root, vault, file, read, append, clear, purge, ingest };
}

// Keep a reviewed model reply in this process while a real independent
// stdio server reads or clears the same vault (no shared tracker or fence).
function session(t) {
  const store = fixture(t);
  const { home, root, vault } = store;
  const sha256 = store.ingest();
  const configPath = path.join(home, "configuration", "config.json");
  const server = createMcpHandler({ configOptions: { configPath, vaultDir: root } });
  t.after(() => server.close());
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2025-11-25", clientInfo: { name: "history", version: "1" },
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
  } };
  const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
  const run = server.handlePayload;
  run(init);
  run(ready);
  let id = 1;
  const request = (name, args, conversationId) => ({ jsonrpc: "2.0", id: ++id, method: "tools/call",
    params: { name, arguments: args, _meta: { [conversationField]: conversationId } } });
  const poll = conversationId => request("iris_app_consumption", {
    items: [null, roi].map(region => ({ sha256, region })), includeHistory: true,
  }, conversationId);
  const clear = (scope, conversationId) => request("iris_app_manage", { action: "clearHistory", vaultEpoch: 1, scope }, conversationId);
  const local = conversationId => consumption.history(vault.physicalKey, conversationId);
  const staged = async (conversationId, name = "iris_inspect", args = { paths: [sha256], overview: false }) => {
    const pending = await run(request(name, args, conversationId), { deferBatch: true });
    assert.equal(pending.finish().result.isError, false);
    return pending;
  };
  const content = response => {
    assert.equal(response.error, undefined);
    return response.result.structuredContent;
  };
  const app = async message => content(await run(message));
  const peer = async message => {
    const input = [init, ready, message].map(row => JSON.stringify(row)).join("\n") + "\n";
    const entry = fileURLToPath(new URL("../src/mcp-entry.mjs", import.meta.url));
    const output = await runNode(home, [entry], input, { ...process.env, AGY_IRIS_VAULT: root, AGY_IRIS_CONFIG: configPath });
    const result = content(JSON.parse(output.trim().split("\n").at(-1)));
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.data;
  };
  return { ...store, sha256, poll, clear, staged, app, peer, local };
}

test("only confirmed pointers survive a stdio restart; epoch and pending queue credits remain process-local", async t => {
  const { staged, sha256, read, poll, app, peer, local, file } = session(t);
  const pending = await staged("A");
  assert.equal(read().exists, false);
  await pending.confirmDelivery();
  await pending.confirmDelivery();
  assert.equal(read().revision, 1);
  await (await staged("A", "iris_overview", { ref: sha256 })).confirmDelivery();
  await (await staged("A", "iris_crop", { ref: sha256, boxes: [{ ...roi, label: "private" }] })).confirmDelivery();
  const disk = read();
  assert.equal(disk.revision, 3);
  assert.equal(disk.conversations.get("A").entries.length, 2);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /private|\.png|blobPath|label|startedSeq|persisted/);
  assert.ok(local("A").every(entry => entry.persisted));
  const here = (await app(poll("A"))).data;
  assert.ok(here.consumed.every(n => n > 0));
  const fresh = await peer(poll("A"));
  assert.notEqual(fresh.epoch, here.epoch);
  assert.deepEqual(fresh.consumed, [null, null]);
  assert.deepEqual(fresh.history, here.history);
  assert.deepEqual(fresh.history.map(({ sha256, region, consumedAt }) => ({ sha256, region, consumedAt })),
    disk.conversations.get("A").entries);
});

test("peer clears fence in-flight confirms, including empty history, but never cancel pending queue credits", async t => {
  const { staged, poll, clear, app, peer, local, read } = session(t);
  const lateA = await staged("A"), untouchedB = await staged("B");
  assert.deepEqual(await peer(clear("current", " A ")), {
    ok: true, action: "clearHistory", scope: "current", changed: true, clearedEntries: 0, clearedConversations: 0, revision: 1,
  });
  await lateA.confirmDelivery();
  assert.equal(read().revision, 1);
  assert.equal(local("A")[0].persisted, false);
  const credit = (await app(poll("A"))).data;
  assert.ok(credit.consumed[0] > 0);
  assert.deepEqual(credit.history, []);
  await untouchedB.confirmDelivery();
  await (await staged("A")).confirmDelivery();
  assert.equal(local("A")[0].clearEpoch, 1);
  assert.equal((await app(poll("A"))).data.history.length, 1);
  assert.equal(read().conversations.size, 2);
  const lateB = await staged("B");
  const cleared = await peer(clear("all"));
  assert.equal(cleared.clearedConversations, 2);
  assert.equal(cleared.clearedEntries, 2);
  await lateB.confirmDelivery();
  assert.equal(read().revision, cleared.revision);
  assert.equal(read().conversations.size, 0);
  assert.equal(local("A")[0].persisted, true); // Never merge a peer-cleared persisted pointer.
  for (const id of ["A", "B"]) {
    const data = (await app(poll(id))).data;
    assert.deepEqual(data.history, []);
    assert.ok(data.consumed[0] > 0);
  }
});

test("current clear hides only its host; corrupt storage falls back locally and requires explicit clear-all", async t => {
  const { staged, poll, clear, app, local, file, read } = session(t);
  for (const id of ["A", "B"]) await (await staged(id)).confirmDelivery();
  const before = (await app(poll("A"))).data;
  assert.equal((await app(clear("current"))).error.code, "CONVERSATION_REQUIRED");
  assert.deepEqual((await app(clear("current", "A"))).data, {
    ok: true, action: "clearHistory", scope: "current", changed: true, clearedEntries: 1, clearedConversations: 1, revision: 3,
  });
  assert.deepEqual((await app(poll("A"))).data, { ...before, history: [] });
  assert.deepEqual(local("A"), []);
  assert.deepEqual([...read().conversations.keys()], ["B"]);
  fs.writeFileSync(file, "{");
  assert.equal((await app(poll("B"))).data.history.length, 1);
  assert.deepEqual((await app(poll("A"))).data.history, []);
  assert.equal((await app(clear("current", "B"))).error.code, "HISTORY_INVALID");
  await (await staged("B")).confirmDelivery();
  const fallback = (await app(poll("B"))).data;
  assert.equal(fallback.history.length, 1);
  assert.equal(local("B")[0].persisted, false);
  assert.equal(fs.readFileSync(file, "utf8"), "{");
  assert.equal((await app(clear("all"))).data.revision, 1);
  assert.deepEqual(local("B"), []);
  assert.deepEqual((await app(poll("B"))).data, { ...fallback, history: [] });
});

test("only a committed history write failure hides local history, even when the directory sync fails", async t => {
  const { staged, poll, clear, app, local, file } = session(t);
  await (await staged("A")).confirmDelivery();
  const before = (await app(poll("A"))).data;
  const rename = fs.renameSync;
  let committed = false;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to !== file) return rename(from, to);
    if (committed) rename(from, to);
    throw Object.assign(io(), { directorySyncFailed: committed });
  });
  assert.deepEqual((await app(clear("all"))).error, { code: "HISTORY_WRITE_FAILED" });
  assert.equal(local("A").length, 1);
  committed = true;
  assert.deepEqual((await app(clear("all"))).error, {
    code: "HISTORY_WRITE_FAILED", committed: true, retryable: false, dirSyncFailed: true,
  });
  assert.deepEqual(local("A"), []);
  assert.deepEqual((await app(poll("A"))).data, { ...before, history: [] });
});

test("in-flight delivery started before corrupt-file reset cannot bypass the in-process clear fence", async t => {
  const { staged, poll, clear, app, read, file } = session(t);
  await app(clear("all"));
  await app(clear("all"));
  assert.equal(read().clearAllEpoch, 2);
  const pending = await staged("A");
  fs.writeFileSync(file, "{");
  assert.equal((await app(clear("all"))).data.ok, true);
  assert.equal(read().clearAllEpoch, 1);
  await pending.confirmDelivery();
  assert.equal(read().conversations.size, 0);
  assert.deepEqual((await app(poll("A"))).data.history, []);
});

test("a delivery rechecks the delete fence and pinned source inside the history lock, and only marks a clean unlock", async t => {
  const { staged, local, vault, read, home, sha256 } = session(t);
  const blob = vault.absPath(vault.loadIndexRaw().items[sha256].blobRelPath);
  const original = IrisVault.prototype.withLock;
  let step;
  t.mock.method(IrisVault.prototype, "withLock", function (fn, options) {
    if (options?.lockTimeoutMs !== 50) return original.call(this, fn, options);
    const written = original.call(this, () => { step(); return fn(); }, options);
    if (written) written.lockReleased = false;
    return written;
  });
  step = () => consumption.invalidateForSha(vault.physicalKey, sha256);
  await (await staged("A")).confirmDelivery();
  assert.equal(read().exists, false);
  step = () => {
    const replacement = path.join(home, "replacement.png");
    fs.copyFileSync(blob, replacement);
    fs.renameSync(replacement, blob);
  };
  await (await staged("A")).confirmDelivery();
  assert.equal(read().exists, false);
  step = () => {};
  await (await staged("A")).confirmDelivery();
  assert.equal(read().revision, 1);
  assert.equal(local("A")[0].persisted, false);
});

test("App history merges only fresh unpersisted reads and never treats linked or unreadable storage as empty", async t => {
  const { staged, vault, file, home, app, poll, clear, sha256, append } = session(t);
  await (await staged("A")).confirmDelivery();
  const newer = Number.MAX_SAFE_INTEGER;
  append([batch("A", [{ sha256, consumedAt: newer }])]);
  consumption.record(vault.physicalKey, "A", consumption.start(), [{ sha256 }, { sha256, region: roi }]);
  const visible = (await app(poll("A"))).data;
  assert.deepEqual(visible.history.map(row => row.region), [null, roi]);
  assert.equal(visible.history[0].consumedAt, newer);
  const open = fs.openSync;
  const failure = t.mock.method(fs, "openSync", (p, ...args) => {
    if (p === file) throw io();
    return open(p, ...args);
  });
  assert.equal((await app(poll("A"))).error.code, "HISTORY_UNREADABLE");
  assert.equal((await app(clear("all"))).error.code, "HISTORY_UNREADABLE");
  failure.mock.restore();
  fs.linkSync(file, path.join(home, "linked.json"));
  assert.equal((await app(poll("A"))).error.code, "UNSAFE_VAULT_ENTRY");
  assert.equal((await app(clear("all"))).error.code, "UNSAFE_VAULT_ENTRY");
  const basic = poll("A");
  delete basic.params.arguments.includeHistory;
  assert.deepEqual((await app(basic)).data.consumed, visible.consumed);
});

test("missing history is read-only, all writers require the vault lock, and purge misses are zero-write", t => {
  const { root, file, read, append, purge } = fixture(t);
  assert.equal(HISTORY_FILE, "conversation-history.json");
  assert.deepEqual([MAX_HISTORY_CONVERSATIONS, MAX_HISTORY_PER_CONVERSATION, MAX_CLEARED_CONVERSATIONS, MAX_HISTORY_BYTES],
    [256, 64, 512, 4 * 1024 * 1024]);
  assert.deepEqual(read(), { ok: true, exists: false, identity: null, ...empty });
  assert.equal(readClearEpoch(root, "a"), 0);
  for (const fn of [
    () => appendConversationHistoryLocked(root, [batch("a", [item(1)])]),
    () => clearConversationHistoryLocked(root, { scope: "all" }),
    () => purgeShaFromHistoryLocked(root, sha(1)),
  ]) assert.throws(fn, { code: "VAULT_LOCK_REQUIRED" });
  assert.equal(fs.existsSync(root), false);
  assert.deepEqual(purge(sha(1)), { changed: false });
  assert.equal(fs.existsSync(file), false);
  append([batch("a", [item(2)])]);
  const before = historyIdentity(root);
  assert.deepEqual(purge(sha(1)), { changed: false });
  assert.equal(historyIdentity(root), before);
});

test("a history lock timeout is per acquisition, including busy and exceptional paths", t => {
  const { root, vault } = fixture(t);
  const contender = new IrisVault(root, { lockTimeoutMs: 500 });
  const wait = t.mock.method(Atomics, "wait", () => assert.fail("nonblocking acquisition must not wait"));
  vault.withLock(() => {
    assert.throws(() => contender.withLock(assert.fail, { lockTimeoutMs: 0 }), { code: "VAULT_BUSY" });
    assert.equal(contender.lockTimeoutMs, 500);
  });
  wait.mock.restore();
  assert.throws(() => contender.withLock(() => {
    assert.equal(contender.lockTimeoutMs, 500);
    throw io();
  }, { lockTimeoutMs: 50 }), { code: "EIO" });
  assert.equal(contender.lockTimeoutMs, 500);
  assert.equal(fs.existsSync(vault.lockPath), false);
});

test("closed schema rejects duplicate fields at every level, bad keys, non-integers, invalid UTF-8 and oversize maps", t => {
  const { root, file, read } = fixture(t);
  fs.mkdirSync(root);
  const row = { conversationId: "a", updatedAt: 4, entries: [item(4, 4, roi)] };
  const cleared = { conversationId: "a", clearEpoch: 2 };
  const good = doc({ conversations: [row], clearedConversations: [cleared] });
  const rows = (...conversations) => doc({ conversations });
  const entries = (...entries) => rows({ ...row, entries });
  const ids = Array.from({ length: 513 }, (_, i) => String(i));
  fs.writeFileSync(file, good.padEnd(MAX_HISTORY_BYTES, " "));
  assert.equal(read().ok, true);
  fs.appendFileSync(file, " ");
  assert.equal(read().code, "HISTORY_INVALID");
  for (const raw of ["", "{", "[]", "null", "{}", Buffer.from([255, 254]), "\ufeff" + good,
    ...["revision", "clearEpoch", "updatedAt", "consumedAt", "x"].map(k =>
      good.replace('"' + k + '":', '"' + k + '":1,"' + k + '":')),
    doc({ schemaVersion: 2 }), doc({ extra: 1 }), doc({ conversations: {} }), doc({ clearedConversations: null }),
    rows(null), rows(row, row), rows({ ...row, title: "private" }), rows({ ...row, entries: null }),
    entries(null), entries(row.entries[0], row.entries[0]), entries({ ...item(1), path: "private" }),
    entries({ sha256: sha(1), consumedAt: 1 }), entries({ ...item(1), sha256: "A".repeat(64) }),
    entries({ ...item(1), sha256: "f".repeat(63) }), entries({ ...item(1), sha256: "g".repeat(64) }),
    ...[false, {}, { ...roi, x: -1 }, { ...roi, y: -1 }, { ...roi, w: 0 }, { ...roi, h: 0 },
      { ...roi, y: 0.5 }, { ...roi, h: 2 ** 53 }, { ...roi, note: "private" }].map(r => entries(item(1, 1, r))),
    doc({ clearedConversations: [cleared, cleared] }), doc({ clearedConversations: [{ ...cleared, extra: 1 }] }),
    ...[null, "", " ", 2, "a\0b", "x".repeat(4097), "\ud800"].flatMap(conversationId => [
      rows({ ...row, conversationId }), doc({ clearedConversations: [{ ...cleared, conversationId }] }),
    ]),
    ...[-1, 0.5, 2 ** 53, null, "1"].flatMap(n => [
      doc({ revision: n }), doc({ clearAllEpoch: n }), doc({ clearedConversations: [{ ...cleared, clearEpoch: n }] }),
      rows({ ...row, updatedAt: n }), entries(item(1, n)),
    ]),
    rows(...ids.slice(0, 257).map(conversationId => ({ ...row, conversationId }))),
    entries(...ids.slice(0, 65).map((_, i) => item(i))),
    doc({ clearedConversations: ids.map(conversationId => ({ ...cleared, conversationId })) }),
  ]) {
    fs.writeFileSync(file, raw);
    assert.deepEqual(read(), { ok: false, invalid: true, code: "HISTORY_INVALID", identity: historyIdentity(root), ...empty },
      String(raw).slice(0, 200));
  }
});

test("corruption warns without poisoning the CAS; only explicit clear-all may reset the evidence", t => {
  const { root, file, vault, append, purge, clear, read, ingest } = fixture(t);
  const id = ingest();
  fs.writeFileSync(file, "{");
  const before = historyIdentity(root);
  assert.equal(readClearEpoch(root, "a"), 0);
  assert.deepEqual(append([batch("a", [item(1)])]), { ok: false, invalid: true, code: "HISTORY_INVALID", persisted: [] });
  assert.deepEqual(purge(id), { changed: false });
  assert.throws(() => clear("current", "a"), { code: "HISTORY_INVALID" });
  const report = vault.verifyReadOnly();
  assert.equal(report.ok, true);
  assert.ok(report.warnings.includes("HISTORY_INVALID"));
  assert.equal(vault.rebuildIndex().ok, true);
  assert.ok(vault.loadIndex().items[id]);
  assert.equal(historyIdentity(root), before);
  assert.deepEqual(clear("all"), {
    ok: true, action: "clearHistory", scope: "all", changed: true, clearedEntries: 0, clearedConversations: 0, revision: 1,
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), JSON.parse(doc({ clearAllEpoch: 1 })));
  assert.equal(read().ok, true);
});

test("selection and verification reject links and directories, while an active vault can still read CAS data", t => {
  const { home, root, file, vault, read, append, clear, ingest } = fixture(t);
  const id = ingest(), opts = { home, env: {}, adopt: false, legacyDir: path.join(home, "legacy") };
  const outside = path.join(home, "outside");
  fs.mkdirSync(outside);
  const target = path.join(outside, "external.json");
  fs.writeFileSync(target, doc());
  const denied = () => {
    const unsafe = { code: "UNSAFE_VAULT_ENTRY" };
    assert.throws(() => historyIdentity(root), unsafe);
    assert.throws(read, unsafe);
    assert.equal(readClearEpoch(root, "a"), 0);
    assert.throws(() => append([batch("a", [item(1)])]), unsafe);
    assert.throws(() => clear("all"), unsafe);
    assert.equal(vault.verifyReadOnly().code, unsafe.code);
    assert.throws(() => previewVault(root, opts), { code: "VAULT_INVALID" });
    assert.equal(resolveConfig(opts).root, root);
    assert.ok(vault.loadIndex().items[id]);
  };
  fs.linkSync(target, file);
  denied();
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  denied();
  fs.rmdirSync(file);
  fs.symlinkSync(outside, file, "junction");
  denied();
  assert.throws(() => readConversationHistory(path.join(file, "child")), { code: "UNSAFE_VAULT_ENTRY" });
  assert.equal(fs.readFileSync(target, "utf8"), doc());
  assert.deepEqual(fs.readdirSync(outside), ["external.json"]);
});

test("read errors propagate instead of becoming absence or permitting destructive clear-all", t => {
  const { root, vault, file, read, clear } = fixture(t);
  clear("all");
  const before = historyIdentity(root), open = fs.openSync;
  t.mock.method(fs, "openSync", (p, ...args) => {
    if (p === file) throw io();
    return open(p, ...args);
  });
  assert.throws(read, { code: "EIO" });
  assert.equal(readClearEpoch(root, "a"), 0);
  assert.throws(() => clear("all"), { code: "HISTORY_UNREADABLE" });
  assert.equal(vault.verifyReadOnly().code, "HISTORY_UNREADABLE");
  assert.equal(historyIdentity(root), before);
});

test("out-of-band replacement between read and publication never gets clobbered", t => {
  const { root, file, append, read } = fixture(t);
  fs.mkdirSync(root);
  fs.writeFileSync(file, doc());
  const replacement = path.join(root, "new.json");
  fs.writeFileSync(replacement, doc({ revision: 42 }));
  const now = () => { fs.renameSync(replacement, file); return 123; };
  assert.throws(() => append([batch("a", [{ sha256: sha(1) }])], { now }), { code: "HISTORY_WRITE_FAILED" });
  assert.equal(read().revision, 42);
});

test("a swapped descriptor is unsafe; growth during a read is bounded to one probe byte", t => {
  const { root, file, read } = fixture(t);
  fs.mkdirSync(root);
  const other = path.join(root, "other.json"), open = fs.openSync;
  fs.writeFileSync(file, doc());
  fs.writeFileSync(other, doc({ revision: 2 }));
  const swap = t.mock.method(fs, "openSync", (p, ...args) => open(p === file ? other : p, ...args));
  assert.throws(read, { code: "UNSAFE_VAULT_ENTRY" });
  swap.mock.restore();
  const originalRead = fs.readSync;
  let total = 0;
  t.mock.method(fs, "readSync", (fd, ...args) => {
    if (!total) fs.appendFileSync(file, " ".repeat(10000));
    const bytes = originalRead(fd, ...args);
    total += bytes;
    return bytes;
  });
  assert.equal(read().code, "HISTORY_INVALID");
  assert.equal(total, Buffer.byteLength(doc()) + 1);
});

test("clear maps failed publication separately from a committed directory-sync failure", t => {
  const { file, clear, read } = fixture(t);
  clear("all");
  const rename = fs.renameSync;
  let committed = false;
  t.mock.method(fs, "renameSync", (a, b) => {
    if (b !== file) return rename(a, b);
    if (committed) rename(a, b);
    throw Object.assign(io(), { directorySyncFailed: committed });
  });
  assert.throws(() => clear("all"), { code: "HISTORY_WRITE_FAILED" });
  assert.equal(read().revision, 1);
  committed = true;
  assert.throws(() => clear("all"), err => err.code === "HISTORY_WRITE_FAILED" &&
    err.details.committed && err.details.dirSyncFailed && err.details.retryable === false);
  assert.equal(read().revision, 2);
});

test("one durable write merges batches by SHA and ROI with stable ties, pure pointers and exact Map keys", t => {
  const { file, root, append, read, purge, vault } = fixture(t);
  const id = 'quoted:"\\:猫';
  const privateItem = { sha256: sha(2), region: { ...roi, title: "private" }, note: "private", filename: "private" };
  const flush = t.mock.method(fs, "fsyncSync"), rename = fs.renameSync;
  const publish = t.mock.method(fs, "renameSync", (from, to) => {
    assert.equal(to, file);
    assert.equal(path.dirname(from), root);
    assert.ok(fs.existsSync(vault.lockPath));
    assert.ok(flush.mock.callCount() > 0);
    rename(from, to);
  });
  const result = append([
    batch("__proto__", [item(2, 8)]), batch(id, [privateItem, item(2, 3)]), batch(id, [item(2, 9), item(1, 9)]),
  ], { now: () => 9 });
  assert.equal(publish.mock.callCount(), 1);
  const entries = [item(1, 9), item(2, 9), item(2, 9, roi)];
  assert.deepEqual(result, { ok: true, changed: true, revision: 1, persisted: [
    { conversationId: id, items: entries }, { conversationId: "__proto__", items: [item(2, 8)] },
  ] });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), JSON.parse(doc({ conversations: [
    { conversationId: id, updatedAt: 9, entries }, { conversationId: "__proto__", updatedAt: 8, entries: [item(2, 8)] },
  ] })));
  append([batch(id, [item(1, 4), item(2, 10)])]);
  assert.deepEqual(read().conversations.get(id).entries, [item(2, 10), item(1, 9), item(2, 9, roi)]);
  assert.deepEqual(purge(sha(2)), { changed: true, removedEntries: 3, removedConversations: 1, revision: 3 });
  assert.deepEqual([...read().conversations.values()], [{ conversationId: id, updatedAt: 9, entries: [item(1, 9)] }]);
});

test("64-pointer limit keeps newest distinct entries; the 256-conversation LRU uses updatedAt then ID", t => {
  const { append, read } = fixture(t);
  const entries = Array.from({ length: 66 }, (_, i) => item(i)).reverse();
  const { persisted } = append([batch("old", [...entries, item(65, 1)])]);
  assert.deepEqual(persisted, [{ conversationId: "old", items: entries.slice(0, 64) }]);
  assert.deepEqual(read().conversations.get("old").entries, entries.slice(0, 64));
  const batches = Array.from({ length: 255 }, (_, i) => batch(String(i).padStart(3, "0"), [item(1, 100)]));
  append(batches.reverse());
  assert.equal(read().conversations.size, 256);
  append([batch("old", [item(1, 200)]), batch("new", [item(2, 150)])]);
  const keys = [...read().conversations.keys()];
  assert.equal(keys.length, 256);
  assert.deepEqual(keys.slice(0, 4), ["old", "new", "000", "001"]);
  assert.equal(keys.at(-1), "253");
});

test("4 MiB publication cap evicts whole oldest rows and never reports them persisted", t => {
  const { file, append, read } = fixture(t);
  const n = 10 ** 13;
  const batches = Array.from({ length: 256 }, (_, i) => batch(String(i).padStart(4096, "0"),
    Array.from({ length: 64 }, (_, j) => item(j, n + i, { x: n, y: n, w: n, h: n }))));
  const { persisted } = append(batches);
  const bytes = fs.statSync(file).size;
  assert.ok(bytes <= MAX_HISTORY_BYTES && bytes > MAX_HISTORY_BYTES - 20000);
  const kept = [...read().conversations.keys()];
  assert.ok(kept.length > 0 && kept.length < batches.length);
  assert.deepEqual(kept, batches.reverse().slice(0, kept.length).map(b => b.conversationId));
  assert.deepEqual(persisted.map(b => b.conversationId), kept);
});

test("every clear rotates the epoch, including on a missing file, without disturbing other conversations", t => {
  const { root, read, append, clear } = fixture(t);
  assert.throws(() => clear("bogus"));
  assert.throws(() => clear("current", "  "), { code: "CONVERSATION_REQUIRED" });
  assert.deepEqual(clear("current", "a"), {
    ok: true, action: "clearHistory", scope: "current", changed: true, clearedEntries: 0, clearedConversations: 0, revision: 1,
  });
  assert.equal(readClearEpoch(root, "a"), 1);
  assert.equal(readClearEpoch(root, "b"), 0);
  const first = append([batch("a", [item(1)]), batch("b", [item(2)]), batch("a", [item(3), item(4)], 1)]);
  assert.equal(first.revision, 2);
  assert.deepEqual(read().conversations.get("a").entries, [item(4), item(3)]);
  assert.deepEqual(clear("current", "a"), {
    ok: true, action: "clearHistory", scope: "current", changed: true, clearedEntries: 2, clearedConversations: 1, revision: 3,
  });
  assert.equal(readClearEpoch(root, "a"), 2);
  const before = historyIdentity(root);
  assert.deepEqual(append([batch("a", [item(1)], 1)]), { ok: true, changed: false, revision: 3, persisted: [] });
  assert.equal(historyIdentity(root), before);
  assert.deepEqual([...read().conversations.keys()], ["b"]);
  append([batch("a", [item(1), item(3)], 2)]);
  assert.deepEqual(clear("all"), {
    ok: true, action: "clearHistory", scope: "all", changed: true, clearedEntries: 3, clearedConversations: 2, revision: 5,
  });
  assert.equal(read().clearedConversations.size, 0);
  assert.equal(readClearEpoch(root, "b"), 3);
  assert.equal(clear("all").changed, true);
  assert.equal(read().clearAllEpoch, 4);
  assert.equal(append([batch("b", [item(2)], 3)]).changed, false);
  assert.equal(read().conversations.size, 0);
});

test("evicting the oldest of 513 clear markers raises the global floor and cannot resurrect a forgotten key", t => {
  const { root, file, read, append, clear } = fixture(t);
  fs.mkdirSync(root);
  const clearedConversations = Array.from({ length: 512 }, (_, i) => ({ conversationId: String(i), clearEpoch: i + 1 }));
  fs.writeFileSync(file, doc({ clearedConversations }));
  clear("current", "extra");
  const disk = read();
  assert.equal(disk.clearedConversations.size, 512);
  assert.equal(disk.clearedConversations.has("0"), false);
  assert.equal(disk.clearAllEpoch, 1);
  assert.equal(effectiveClearEpoch(disk, "extra"), 513);
  assert.equal(effectiveClearEpoch(disk, "1"), 2);
  assert.equal(append([batch("0", [item(1)])]).changed, false);
  assert.equal(append([batch("0", [item(2)], 1)]).changed, true);
  assert.deepEqual(read().conversations.get("0").entries, [item(2)]);
});

test("escaped conversation IDs can exhaust the byte budget before the marker count cap; the floor still advances", t => {
  const { root, file, read, clear } = fixture(t);
  fs.mkdirSync(root);
  const id = i => String(i).padStart(4096, '"');
  const clearedConversations = Array.from({ length: 509 }, (_, i) => ({ conversationId: id(i), clearEpoch: i + 1 }));
  fs.writeFileSync(file, doc({ clearedConversations }));
  assert.equal(clear("current", id(509)).revision, 2);
  const disk = read();
  assert.ok(fs.statSync(file).size <= MAX_HISTORY_BYTES);
  assert.equal(disk.clearedConversations.has(id(0)), false);
  assert.equal(effectiveClearEpoch(disk, id(0)), 1);
  assert.equal(effectiveClearEpoch(disk, id(509)), 510);
});

for (const [step, committed] of [
  ["afterIntent", false], ["afterIndex", false], ["afterBlob", true], ["afterNote", true], ["afterCleanup", true],
]) {
  test("delete interrupted " + step + ": before losing the intent, purge only a committed SHA across conversations", t => {
    const { vault, ingest, append, read } = fixture(t);
    const sha256 = ingest(), { noteRev, blobIdentity } = vault.readDeleteTarget(sha256);
    const pointer = { sha256, consumedAt: 2 };
    append([batch("a", [pointer, item(1)]), batch("b", [{ ...pointer, region: roi }])]);
    const remove = vault.removeIntent.bind(vault);
    let atCleanup;
    const hook = t.mock.method(vault, "removeIntent", (...args) => {
      atCleanup = read();
      return remove(...args);
    });
    const run = () => vault.withLock(() => tryThumbLock(vault, () =>
      vault.deleteLocked({ sha256, expectedRev: noteRev, blobIdentity }, {
        onStep: s => { if (s === step) throw io(); },
      })));
    if (committed) assert.equal(run().deleteCommitted, true);
    else assert.throws(run, err => err.details?.deleteCommitted === false);
    if (step !== "afterCleanup") {
      assert.equal(vault.pendingFiles().length, 1);
      assert.equal(read().conversations.size, 2);
    }
    assert.equal(vault.rebuildIndex().ok, true);
    hook.mock.restore();
    assert.equal(atCleanup.conversations.size, committed ? 1 : 2);
    assert.equal(vault.pendingFiles().length, 0);
    assert.equal(ingest(), sha256);
    const current = read();
    assert.equal(current.revision, committed ? 2 : 1);
    assert.equal(current.conversations.has("b"), !committed);
    assert.deepEqual(current.conversations.get("a").entries, committed ? [item(1)] : [{ ...pointer, region: null }, item(1)]);
  });
}
