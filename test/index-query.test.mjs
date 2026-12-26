import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { bumpGenerationLocked } from "../src/governance.mjs";
import { IrisVault, InvalidParamsError } from "../src/vault.mjs";
import { classifyMetadata, matchesMetadata, queryTokens, snippet } from "../src/index-query.mjs";
import { MAX_INLINE_BYTES, createMcpHandler, executeTool, serializeIndexPage, truncateUtf8Safe } from "../src/mcp-server.mjs";
import { fixture, ref, seen } from "./index-fixture.mjs";

const deep = { includeObservations: true, query: "Needle" };
const rows = n => Array.from({ length: n }, () => ({}));
const noTimeout = { scan: { now: () => 0 } };
const expired = { code: "CURSOR_EXPIRED" };

function rpc(indexQueries) {
  const { handlePayload: handle } = createMcpHandler({ indexQueries });
  handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" },
  } });
  handle({ jsonrpc: "2.0", method: "notifications/initialized" });
  return handle;
}

const request = (id, args) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "iris_index", arguments: args } });

function ingest({ dir, vault }, n, meta) {
  const file = path.join(dir, "image-" + n + ".png");
  fs.writeFileSync(file, PNG.sync.write(new PNG({ width: n, height: 4 })));
  return vault.ingestFile(file, meta);
}

// Write v1 documents directly so count/byte budgets can be exercised with
// exact file sizes without 129 rounds of CAS publishing and fsync.
function note({ vault, items }, n, texts = ["miss"], conversationId = "C") {
  const sha256 = ref(n).padEnd(64, "a");
  const { blobRelPath, width, height, format, mimeType, bytes, summary } = items[sha256];
  const src = { client: "agy", recordedAt: seen, conversationId };
  const doc = {
    schemaVersion: 1, sha256, blobRelPath, image: { width, height, format, mimeType, bytes },
    firstSeenAt: seen, lastSeenAt: seen, seenCount: 1, userTitle: "", aiTitle: "", summary,
    tags: [], projects: [], originalNames: [], clients: ["agy"], sources: [{ ...src, via: "test" }],
    observations: texts.map((text, i) => ({ ...src, conversationId: "obs", level: "overview", id: "obs_" + i, text })),
  };
  const file = vault.absPath(vault.noteRelPath(sha256));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(doc));
  return file;
}

test("cursor-only pages retain order and metadata across real ingestion and a lastSeenAt edit", t => {
  const ctx = fixture(t, []);
  for (let i = 1; i <= 6; i++) ingest(ctx, i, { aiTitle: "original " + i });
  const filters = { fields: ["title", "sha256", "lastSeenAt"], query: "original" };
  const expected = ctx.query(filters).items;
  const first = ctx.query({ ...filters, limit: 1 });
  const other = new IrisVault(ctx.vault.root);
  ingest({ ...ctx, vault: other }, 7, { aiTitle: "original 7" });
  other.updateMeta(expected[5].sha256, { aiTitle: "moved to the front" });
  assert.notEqual(ctx.query().items[0].ref, first.items[0].ref);
  const reads = t.mock.method(IrisVault.prototype, "loadIndexRaw");
  const second = ctx.query({ cursor: first.nextCursor, toolSummary: "next", limit: 2 });
  const third = ctx.query({ cursor: second.nextCursor });
  const last = ctx.query({ cursor: third.nextCursor, vaultDir: ctx.vault.root });
  assert.equal(reads.mock.callCount(), 0);
  assert.deepEqual([first, second, third, last].map(p => p.items.length), [1, 2, 2, 1]);
  assert.deepEqual([...first.items, ...second.items, ...third.items, ...last.items], expected);
  assert.equal(last.matched, 6);
  assert.equal(last.nextCursor, null);
  assert.throws(() => ctx.query({ cursor: first.nextCursor }), expired);
});

test("H6: read-only vault contract brackets serialization and only commits a successful cursor once", t => {
  const { vault, query, queries } = fixture(t, rows(4));
  const raw = t.mock.method(vault, "loadIndexRaw");
  // Deliberately no loadIndex, lock, or recovery methods on the request vault.
  const check = t.mock.fn();
  const reader = {
    root: vault.root, physicalKey: vault.physicalKey, assertIndexReadable: check,
    loadIndexReadOnly(options) {
      assert.deepEqual(options, { forQuery: true });
      this.assertIndexReadable();
      return vault.loadIndexRaw(options);
    },
    indexStats: vault.indexStats.bind(vault),
    absPath: vault.absPath.bind(vault),
  };
  t.mock.method(IrisVault, "forRequest", () => reader);
  assert.equal(query({ stats: true }).totalItems, 4);
  const { nextCursor: cursor } = query({ fields: ["blobPath"], limit: 1 });
  assert.equal(raw.mock.callCount(), 2);
  const commit = t.mock.method(queries, "commit");
  const resume = () => query({ cursor });

  // Preserve the reader's error; an intent can also appear after the scan.
  for (const [code, offset] of [
    ["DELETE_PENDING", 0], ["DELETE_RECOVERY_REQUIRED", 0], ["UNSAFE_VAULT_ENTRY", 0],
    ["PENDING_RECOVERY", 0], ["PENDING_RECOVERY", 1],
  ]) {
    check.mock.mockImplementationOnce(() => {
      throw Object.assign(new Error(code), { code });
    }, check.mock.callCount() + offset);
    assert.throws(resume, { code });
  }
  t.mock.method(reader, "absPath").mock.mockImplementationOnce(() => {
    throw Object.assign(new Error("read failed"), { code: "EIO" });
  });
  assert.throws(resume, { code: "EIO" });
  const prepare = queries.prepare.bind(queries);
  t.mock.method(queries, "prepare").mock.mockImplementationOnce(args => ({
    ...prepare(args), recovery: undefined, nextCursor: "z".repeat(MAX_INLINE_BYTES),
  }));
  assert.throws(resume, { code: "INDEX_PAGE_TOO_LARGE" });
  assert.equal(commit.mock.callCount(), 0);
  const second = resume();
  assert.equal(second.items[0].ref, ref(2));
  assert.throws(resume, expired);
  vault.withLock(() => bumpGenerationLocked(vault.root, "deleteGen"));
  assert.throws(() => query({ cursor: second.nextCursor }), expired);
  assert.equal(commit.mock.callCount(), 1);
  assert.equal(raw.mock.callCount(), 2);
});

test("cursor enforces its vault and exclusive options; RPC reports lost state without a restart from zero", t => {
  const { dir, query } = fixture(t, rows(3));
  const { nextCursor: cursor } = query({ fields: [], limit: 1 });
  for (const extra of [{ query: "x" }, { sortBy: "fileMtime" }, { fields: [] }, { limit: 0 },
    { stats: false }, { includeObservations: false }, { vaultDir: path.join(dir, "other") }]) {
    assert.throws(() => query({ cursor, ...extra }), InvalidParamsError);
  }
  const { result } = rpc()(request(2, { cursor }));
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).code, "CURSOR_EXPIRED");
  assert.deepEqual(query({ cursor }).items, [{ ref: ref(2) }]);
});

test("idle expiry resets on use; the sixth snapshot evicts the least recently used, not most recently resumed", t => {
  let now = 0;
  const { query } = fixture(t, rows(5), { now: () => now });
  const cursors = Array.from({ length: 5 }, () => query({ limit: 1 }).nextCursor);
  now = 599_999;
  const next = query({ cursor: cursors[0] }).nextCursor;
  query({ limit: 1 });
  assert.throws(() => query({ cursor: cursors[1] }), expired);
  assert.equal(query({ cursor: cursors[2] }).items[0].ref, ref(2));
  now += 599_999;
  const refreshed = query({ cursor: next });
  assert.equal(refreshed.items[0].ref, ref(3));
  now += 600_000;
  assert.throws(() => query({ cursor: refreshed.nextCursor }), expired);
});

test("snapshot byte budget evicts older pages and fails explicitly for an oversized snapshot", t => {
  const { query } = fixture(t, Array.from({ length: 3 }, () => ({ summary: "s".repeat(1600) })), { maxBytes: 10_000 });
  const start = () => query({ limit: 1, fields: ["summary"] }).nextCursor;
  const older = start(), newer = start();
  assert.throws(() => query({ cursor: older }), expired);
  assert.equal(query({ cursor: newer }).items[0].ref, ref(2));
  const tiny = fixture(t, rows(3), { maxBytes: 32 });
  assert.throws(() => tiny.query({ limit: 1 }), { code: "SNAPSHOT_TOO_LARGE" });
});

test("observation hits include newest UTF-8 context, never backfill summary, and reuse conversation reads", t => {
  const ctx = fixture(t, [], noTimeout);
  const { sha256, shortId } = ingest(ctx, 1, { conversationId: "Source" });
  const content = "İ".repeat(100) + "前🙂NeEDLe后🧭" + "文".repeat(150);
  executeTool("iris_note", { vaultDir: ctx.vault.root, ref: sha256, conversationId: "Obs", observations: [
    { level: "overview", content: "old needle" }, { level: "overview", content },
  ] });
  assert.equal(ctx.vault.loadNoteDoc(sha256).summary, "");
  assert.equal(ctx.query({ query: "needle" }).matched, 0);
  const read = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  const page = ctx.query({ ...deep, conversationId: "source" });
  assert.equal(read.mock.callCount(), 1);
  assert.equal(page.matched, 1);
  assert.equal(page.items[0].preview, undefined);
  const { hit } = page.items[0];
  assert.equal(hit.id, "obs_2");
  assert.match(hit.text, /前🙂NeEDLe后🧭/);
  assert.ok(hit.text.isWellFormed() && Buffer.byteLength(hit.text) <= 120);
  assert.deepEqual(ctx.query({ ...deep, conversationId: "OBS", fields: ["hit"] }).items, [{ ref: shortId, hit }]);
  assert.deepEqual(ctx.query({ ...deep, fields: [] }).items, [{ ref: shortId }]);
  assert.equal(ctx.query({ ...deep, conversationId: "unrelated" }).matched, 0);
  assert.equal(read.mock.callCount(), 4);
});

test("CLI and MCP trim and fold facets while preserving project substring and exact tag matching", t => {
  const row = { projects: ["Die Straße"], tags: ["Σς"], clients: ["straße"] };
  const { vault, query } = fixture(t, [row, { ...row, tags: ["Σςx"] }, { ...row, projects: ["other"] }]);
  const filters = { project: "  STRASSE ", tag: " σσ\t", client: " STRASSE " };
  assert.deepEqual(query({ ...filters, fields: [] }).items, [{ ref: ref(1) }]);
  assert.deepEqual(vault.queryIndex(filters).items.map(it => it.shortId), [ref(1)]);
});

test("cheap filters and metadata coverage precede note I/O; both sources and observations qualify", t => {
  const good = { projects: ["Project1"], tags: ["ok"], noteStatus: "overview", summary: "NEEDLE" };
  const ctx = fixture(t, [
    good, { ...good, summary: "other" }, { ...good, tags: [] }, { ...good, clients: [] }, { ...good, projects: [] },
    { ...good, noteStatus: "none" }, { ...good, lastSeenAt: "2026-12-22" }, { ...good, lastSeenAt: "2026-12-24" },
  ], noTimeout);
  note(ctx, 1);
  note(ctx, 2, ["needle"]);
  const filters = { since: "2026-12-23", until: "2026-12-24", client: "AGY", tag: "OK", project: "ject1", noteStatus: "overview" };
  const read = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  const locks = t.mock.method(IrisVault.prototype, "withLock");
  assert.deepEqual(ctx.query({ ...filters, query: "needle", conversationId: "C", fields: [] }).items, [{ ref: ref(1) }]);
  assert.equal(read.mock.callCount(), 1);
  const both = ctx.query({ ...filters, ...deep, fields: [] });
  assert.deepEqual(both.items, [{ ref: ref(1) }, { ref: ref(2) }]);
  assert.equal(read.mock.callCount(), 2); // no hit requested, metadata match skipped I/O
  const full = ctx.query({ ...filters, ...deep, conversationId: "obs" });
  assert.equal(full.items[0].hit, undefined);
  assert.equal(full.items[1].hit.text, "needle");
  assert.equal(read.mock.callCount(), 4);
  assert.equal(locks.mock.callCount(), 0);
});

test("128-note cutoff returns a resumable empty page; time and limit also stop before the next read", t => {
  const ctx = fixture(t, rows(129), noTimeout);
  for (let n = 1; n <= 129; n++) note(ctx, n, [n === 129 ? "needle" : "miss"]);
  const read = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  const first = ctx.query(deep);
  assert.ok(first.nextCursor);
  assert.deepEqual(first, { items: [], scanned: 128, nextCursor: first.nextCursor });
  assert.equal(read.mock.callCount(), 128);
  const last = ctx.query({ cursor: first.nextCursor });
  assert.equal(last.matched, 1);
  assert.equal(last.scanned, 129);
  assert.equal(last.items[0].ref, ref(129));
  assert.equal(last.nextCursor, null);
  let clock = 0;
  ctx.queries.scan.now = () => clock++ * 50;
  const timed = ctx.query({ conversationId: "absent" });
  assert.deepEqual(timed, { items: [], scanned: 2, nextCursor: timed.nextCursor });
  assert.ok(timed.nextCursor);
  assert.equal(read.mock.callCount(), 131);
  const one = ctx.query({ conversationId: "c", limit: 1 });
  assert.equal(one.scanned, 1);
  assert.equal(one.matched, undefined);
  assert.equal(one.items.length, 1);
  assert.equal(read.mock.callCount(), 132);
});

test("4 MiB budget charges actual reads, defers a valid non-fitting note, and reports oversize/missing/broken notes", t => {
  const ctx = fixture(t, rows(6), noTimeout);
  const cap = 4 * 1024 * 1024;
  const first = note(ctx, 1);
  const pad = (file, length) => fs.appendFileSync(file, " ".repeat(length - fs.statSync(file).size));
  pad(first, cap - 10);
  note(ctx, 2, ["needle"]);
  const oversized = note(ctx, 3);
  fs.truncateSync(oversized, cap + 1);
  fs.writeFileSync(note(ctx, 4), "{");
  // 5 is missing altogether.
  note(ctx, 6, ["needle"]);
  const initial = ctx.query(deep);
  assert.ok(initial.nextCursor);
  assert.deepEqual(initial, { scanned: 1, items: [], nextCursor: initial.nextCursor });
  const last = ctx.query({ cursor: initial.nextCursor });
  assert.deepEqual(last.items.map(item => item.ref), [ref(2), ref(6)]);
  assert.equal(last.skipped, 3);
  assert.equal(last.scanned, 6);
  assert.equal(last.matched, 2);
  assert.equal(last.nextCursor, null);
  pad(first, cap);
  const read = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  const exact = ctx.query({ conversationId: "C" });
  assert.equal(exact.scanned, 1);
  assert.equal(read.mock.callCount(), 1);
  assert.ok(exact.nextCursor);
});

test("a deep hit rejected by the byte frame is retained exactly once and not re-read", t => {
  const ctx = fixture(t, [{ summary: "a".repeat(5000) }, { summary: "b".repeat(5000) }, {}], noTimeout);
  note(ctx, 1, ["needle 1"]);
  note(ctx, 2, ["needle 2"]);
  const read = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  const first = ctx.query({ ...deep, fields: ["hit", "summary"] });
  assert.equal(first.scanned, 1);
  assert.equal(first.items[0].hit.text, "needle 1");
  assert.equal(read.mock.callCount(), 2);
  note(ctx, 2, ["data changed after the first scan"]);
  const last = ctx.query({ cursor: first.nextCursor });
  assert.equal(last.items[0].hit.text, "needle 2");
  assert.equal(read.mock.callCount(), 3);
  assert.equal(last.matched, 2);
  assert.equal(last.skipped, 1);
  assert.equal(last.nextCursor, null);
});

test("a bad note path does not discard a metadata hit or leak an unusable path", t => {
  const ctx = fixture(t, [{ summary: "needle" }, {}], noTimeout);
  fs.mkdirSync(path.join(ctx.vault.root, Object.values(ctx.items)[0].noteRelPath), { recursive: true });
  note(ctx, 2, ["needle"]);
  const page = ctx.query({ ...deep, fields: ["hit", "notePath"] });
  assert.equal(page.skipped, 1);
  assert.equal(page.matched, 2);
  assert.deepEqual(page.items[0], { ref: ref(1) });
  assert.equal(page.items[1].hit.text, "needle");
  assert.equal(ctx.query({ ...deep, conversationId: "C" }).matched, 1);
});

test("H6: real pending intent blocks new and frozen pages without writes, locks or cursor consumption", t => {
  const ctx = fixture(t, Array.from({ length: 31 }, () => ({ aiTitle: "题".repeat(16), summary: "摘".repeat(48) })));
  const { vault, query } = ctx;
  const { sha256 } = ingest(ctx, 1, { aiTitle: "题".repeat(16), summary: "摘".repeat(48) });
  const first = query();
  assert.equal(first.items.length, 30);
  const pending = path.join(vault.pendingDir, sha256 + ".json");
  const intent = JSON.stringify({ schemaVersion: 1, operationId: "recovery", kind: "reindex", sha256 });
  fs.writeFileSync(pending, intent);
  const before = fs.readFileSync(vault.indexPath);
  const locks = t.mock.method(IrisVault.prototype, "withLock");
  const reads = t.mock.method(IrisVault.prototype, "loadIndexRaw");
  const writes = ["mkdirSync", "rmdirSync", "writeFileSync", "renameSync", "unlinkSync"]
    .map(name => t.mock.method(fs, name));
  const details = { code: "PENDING_RECOVERY", pendingRecovery: true, recovery: "rebuild-index", retryable: false };
  for (const args of [{}, { cursor: first.nextCursor }]) {
    assert.throws(() => query(args), { code: details.code, details });
  }
  assert.equal(locks.mock.callCount(), 0);
  assert.equal(reads.mock.callCount(), 0);
  for (const fn of writes) {
    assert.equal(fn.mock.callCount(), 0, fn.name);
    fn.mock.restore();
  }
  assert.deepEqual(fs.readFileSync(vault.indexPath), before);
  assert.equal(fs.readFileSync(pending, "utf8"), intent);
  assert.ok(!fs.existsSync(vault.lockPath));
  fs.unlinkSync(pending); // an external writer finished its work
  const last = query({ cursor: first.nextCursor });
  assert.equal(last.nextCursor, null);
  assert.equal(new Set([...first.items, ...last.items].map(i => i.ref)).size, 32);
  assert.throws(() => query({ cursor: first.nextCursor }), expired);
});

test("an invalid cross-vault continuation never marks the other vault offline or creates it", t => {
  const ctx = fixture(t, rows(2));
  const first = ctx.query({ limit: 1 });
  const other = path.join(ctx.dir, "other");
  const [invalid, ok] = rpc(ctx.queries)([
    request(2, { vaultDir: other, cursor: first.nextCursor }), request(3, { vaultDir: other }),
  ]);
  assert.equal(invalid.error.code, -32602);
  assert.equal(invalid.error.data, undefined);
  assert.equal(ok.result.isError, false);
  assert.equal(JSON.parse(ok.result.content[0].text).matched, 0);
  assert.equal(fs.existsSync(other), false);
  assert.equal(ctx.query({ cursor: first.nextCursor }).items[0].ref, ref(2));
});

test("P1-05: an explicit blank filter is never a request for the whole vault", t => {
  const { vault, query, queries } = fixture(t, rows(1));
  const handle = rpc(queries);
  for (const field of ["client", "conversationId", "project", "tag", "query"]) {
    for (const value of ["", " ", "\t\n\u3000"]) {
      const filter = { [field]: value };
      assert.throws(() => query(filter), InvalidParamsError);
      assert.throws(() => vault.queryIndex(filter), InvalidParamsError);
      const { error } = handle(request(2, { vaultDir: vault.root, ...filter }));
      assert.equal(error.code, -32602, field);
      assert.match(error.message, new RegExp(field));
    }
  }
  assert.equal(query().matched, 1);
});

test("P1-01: explicit fields, array elements, hit IDs, stats keys and oversized rows are Unicode-clean", t => {
  const dirty = "a\ud800b😃\udfff\ufffdc", good = "ab😃c";
  const ctx = fixture(t, [
    { summary: dirty, userTitle: "\ud800\ufffd", aiTitle: "fallback", tags: [dirty],
      clients: [dirty], projects: [dirty], originalNames: [dirty] },
    { summary: dirty.repeat(2500), clients: [good] },
  ], noTimeout);
  const file = note(ctx, 1, ["needle " + dirty]);
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  doc.observations[0].id = dirty;
  fs.writeFileSync(file, JSON.stringify(doc));
  const fields = ["summary", "tags", "clients", "projects", "originalNames", "hit"];
  assert.deepEqual(ctx.query({ ...deep, fields }).items, [{
    ref: ref(1), summary: good, tags: [good], clients: [good], projects: [good], originalNames: [good],
    hit: { id: good, text: "needle " + good },
  }]);
  assert.deepEqual(ctx.query({ stats: true }).byClient, { [good]: 2 });
  assert.equal(ctx.query().items[0].title, "fallback");
  const first = ctx.query({ fields: ["summary"], limit: 1 });
  assert.equal(first.items[0].summary, good);
  const [large] = ctx.query({ cursor: first.nextCursor }).items;
  assert.equal(large.truncated, true);
  assert.ok(large.summary.startsWith(good.repeat(2)) && large.summary.endsWith("…") && large.summary.isWellFormed());
});

test("P1-01: safe truncation strips stray halves, preserves pairs and never changes literal escapes", t => {
  assert.equal(truncateUtf8Safe("a\ud800b", 2), "ab");
  assert.equal(truncateUtf8Safe("🙂🙂🌍", 7, "\udc00…"), "🙂…");
  assert.equal(truncateUtf8Safe("🙂🙂", 7), "🙂...");
  assert.equal(truncateUtf8Safe("🌍", 2), "");
  assert.equal(truncateUtf8Safe("\\ud800", 6), "\\ud800");
  const ctx = fixture(t, []);
  const { sha256 } = ingest(ctx, 1);
  const args = { ref: sha256, vaultDir: ctx.vault.root };
  const { text } = executeTool("iris_note", {
    ...args, aiTitle: "新\ud800图", summary: "这\udc00是\ufffd摘要", tags: ["标\ud800签"],
    level: "overview", content: "观\udc00察",
  });
  assert.deepEqual(JSON.parse(text).tags, ["标签"]);
  const stored = ctx.vault.loadNoteDoc(sha256);
  assert.equal(stored.aiTitle, "新图");
  assert.equal(stored.summary, "这是摘要");
  stored["summary\ufffd"] = "dirty extra key";
  ctx.vault.saveNoteDoc(stored);
  const { note: read } = JSON.parse(executeTool("iris_note", args).text);
  assert.equal(read.observations[0].text, "观察");
  assert.equal(read.summary, stored.summary);
  assert.ok(!Object.hasOwn(read, "summary\ufffd"));
});

test("P1-01: do not invent a different absolute path by deleting a replacement character", t => {
  const { dir, items, query } = fixture(t, [{}]);
  const target = new IrisVault(path.join(dir, "bad\ufffdname"));
  target.saveIndex({ items });
  const vaultDir = target.root;
  const [row] = query({ vaultDir, fields: ["notePath", "blobPath"] }).items;
  assert.deepEqual(row, { ref: ref(1), notePath: null, blobPath: null });
  const stats = query({ vaultDir, stats: true });
  assert.equal(stats.totalItems, 1);
  assert.equal(stats.vaultDir, null);
  assert.equal(stats.indexPath, null);
  assert.ok(!fs.existsSync(path.join(dir, "badname")));
});

test("P1-04: transient note read failures abort a partially scanned page without consuming its cursor", t => {
  const ctx = fixture(t, rows(4), noTimeout);
  const files = [1, 2, 3, 4].map(n => note(ctx, n, ["needle " + n]));
  const first = ctx.query({ ...deep, limit: 1 });
  const handle = rpc(ctx.queries);
  const next = () => handle(request(2, { cursor: first.nextCursor, limit: 3 })).result;
  const open = fs.openSync;
  let code, readSecond = 0;
  const fail = t.mock.method(fs, "openSync", (file, ...args) => {
    if (file === files[1]) readSecond++;
    if (file === files[2]) throw Object.assign(new Error("injected fault"), { code });
    return open(file, ...args);
  });
  const faults = ["EMFILE", "ENFILE", "EIO", "EBUSY", "EAGAIN", "EACCES", "EPERM"];
  for (code of faults) {
    const result = next();
    assert.equal(result.isError, true, code);
    assert.equal(JSON.parse(result.content[0].text).code, code);
  }
  fail.mock.restore();
  assert.equal(readSecond, faults.length);
  const last = JSON.parse(next().content[0].text);
  assert.deepEqual([...first.items, ...last.items].map(i => i.ref), [1, 2, 3, 4].map(ref));
  assert.equal(last.matched, 4);
  assert.equal(last.scanned, 4);
  assert.equal(last.skipped, undefined);
  assert.equal(last.nextCursor, null);
  assert.equal(JSON.parse(next().content[0].text).code, "CURSOR_EXPIRED");
});

test("P1-04: notePath resolution cannot swallow I/O errors; invalid v1 documents are still skipped", t => {
  const ctx = fixture(t, rows(3), noTimeout);
  note(ctx, 1, ["needle"]);
  fs.writeFileSync(note(ctx, 2), "{}");
  note(ctx, 3, ["needle"]);
  const first = ctx.query({ ...deep, fields: ["notePath"], limit: 1 });
  const abs = IrisVault.prototype.absPath;
  let resolves = 0;
  const fail = t.mock.method(IrisVault.prototype, "absPath", function (rel) {
    if (rel.includes(ref(3)) && ++resolves === 2) throw Object.assign(new Error("stat failed"), { code: "EIO" });
    return abs.call(this, rel);
  });
  assert.throws(() => ctx.query({ cursor: first.nextCursor }), { code: "EIO" });
  fail.mock.restore();
  const last = ctx.query({ cursor: first.nextCursor });
  assert.equal(last.skipped, 1);
  assert.equal(last.items[0].ref, ref(3));
  assert.equal(last.matched, 2);
});

test("P2-02: a UTF-8 BOM is invalid JSON for both the authoritative reader and bounded search", t => {
  const ctx = fixture(t, [], noTimeout);
  const [bad, valid] = [1, 2].map(n => {
    const { sha256 } = ingest(ctx, n, { conversationId: "C" });
    return ctx.vault.appendNote(sha256, { level: "overview", content: "needle" });
  });
  const file = bad.notePath;
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), fs.readFileSync(file)]));
  assert.throws(() => executeTool("iris_note", { vaultDir: ctx.vault.root, action: "read", ref: bad.sha256 }), SyntaxError);
  for (const filter of [deep, { conversationId: "C" }]) {
    const page = ctx.query(filter);
    assert.deepEqual(page.items.map(i => i.ref), [valid.shortId]);
    assert.equal(page.skipped, 1);
    assert.equal(page.matched, 1);
  }
});

test("P1-04: malformed UTF-8 and non-scalar document fields are local to the damaged note", t => {
  const ctx = fixture(t, rows(4), noTimeout);
  fs.writeFileSync(note(ctx, 1), Buffer.from([0x7b, 0xff, 0x7d]));
  for (const [n, field] of [[2, "schemaVersion"], [3, "sha256"]]) {
    const file = note(ctx, n, ["needle"]);
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    doc[field] = { toString: null };
    fs.writeFileSync(file, JSON.stringify(doc));
  }
  note(ctx, 4, ["needle"]);
  const page = ctx.query(deep);
  assert.equal(page.skipped, 3);
  assert.equal(page.matched, 1);
  assert.equal(page.items[0].ref, ref(4));
});

// Exercise the serializer's recovery envelope in isolation. Read-only queries
// never acquire a lock and therefore cannot produce an unlock warning.
function diagnosticPage(t, records, args, recovery) {
  const { vault, items, queries } = fixture(t, records);
  const state = { ...queries.prepare(args), recovery };
  queries.freeze(state, vault, { items }, item => Buffer.from(JSON.stringify(item)), MAX_INLINE_BYTES);
  return { state, vault, queries };
}

test("P2-04: direct page serialization bounds escaped lock errors on empty and nonempty frames", t => {
  const recovery = { lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false,
    lockError: "error:\udc00\ufffd" + "\0\n🙂".repeat(9000) };
  const { state, vault } = diagnosticPage(t, [{ summary: "中".repeat(2700) }, {}],
    { fields: ["summary"], limit: 1 }, recovery);
  for (const rows of [[], state.rows]) {
    const page = { ...state, rows };
    const text = serializeIndexPage(page, vault);
    assert.ok(Buffer.byteLength(text) <= MAX_INLINE_BYTES);
    const result = JSON.parse(text);
    assert.equal(result.lockReleased, false);
    assert.equal(result.lockRecovery, recovery.lockRecovery);
    assert.equal(result.retryable, false);
    assert.ok(result.lockError.startsWith("error:") && result.lockError.isWellFormed());
    assert.ok(!text.includes("\ufffd"));
    assert.equal(result.nextCursor, rows.length ? page.nextCursor : null);
    if (rows.length) {
      assert.equal(result.items[0].ref, ref(1));
      assert.equal(result.items[0].truncated, true);
      assert.ok(result.items[0].summary.endsWith("…"));
    }
  }
  const invalid = { ...state, nextCursor: "z".repeat(MAX_INLINE_BYTES) };
  assert.throws(() => serializeIndexPage(invalid, vault), { code: "INDEX_PAGE_TOO_LARGE" });
});

test("P2-04: direct diagnostic frames reserve lock warnings before packing full Chinese rows", t => {
  const records = Array.from({ length: 32 }, () => ({ aiTitle: "题".repeat(16), summary: "摘".repeat(48) }));
  const recovery = { lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false,
    lockError: "解锁失败\n".repeat(40).trimEnd() };
  const { state, vault, queries } = diagnosticPage(t, records, {}, recovery);
  const serialize = page => {
    const text = serializeIndexPage(page, vault);
    assert.ok(Buffer.byteLength(text) <= MAX_INLINE_BYTES);
    const { items, matched, nextCursor, ...status } = JSON.parse(text);
    assert.deepEqual(status, recovery);
    assert.equal(matched, records.length);
    queries.commit(page);
    return { items, nextCursor };
  };
  const first = serialize(state);
  assert.ok(first.items.length > 0 && first.items.length < 30);
  const last = serialize(queries.prepare({ cursor: first.nextCursor }));
  assert.equal(last.nextCursor, null);
  assert.deepEqual([...first.items, ...last.items], records.map(({ aiTitle, summary }, i) =>
    ({ ref: ref(i + 1), date: seen.slice(0, 10), title: aiTitle, preview: summary })));
});

test("query whitespace separates terms, not literal spaces; excerpts retain source whitespace", t => {
  const ctx = fixture(t, rows(2), noTimeout);
  note(ctx, 1, ["first needle last"]);
  note(ctx, 2, ["firstneedlelast"]);
  const result = ctx.query({ ...deep, query: " needle \t first\nNEEDLE ", fields: ["hit"] });
  assert.deepEqual(result.items, [
    { ref: ref(1), hit: { id: "obs_0", text: "first needle last" } },
    { ref: ref(2), hit: { id: "obs_0", text: "firstneedlelast" } },
  ]);
});

test("metadata matches literal folded terms within fields and ranks by the weakest required tier", t => {
  const { items } = fixture(t, [{
    userTitle: "Straße", aiTitle: "RED", tags: ["ink", "black"], summary: "red lines",
    originalNames: ["page.png"], projects: ["atlas"],
  }]);
  const [item] = Object.values(items);
  assert.deepEqual(queryTokens(), []);
  assert.deepEqual(queryTokens("  Straße\u3000STRASSE\tΣ ς \n red "), ["STRASSE", "Σ", "RED"]);
  for (const [query, tier] of [
    ["", 0], ["ink STRASSE red", 1], ["lines red", 2], ["page red lines", 3],
    ["black atlas " + ref(1), 3], ["inkblack", 4], ["redlines", 4], ["red.*", 4],
    ['"red lines"', 4], ["red OR ink", 4],
  ]) {
    const tokens = queryTokens(query);
    assert.equal(classifyMetadata(item, tokens).tier, tier, query);
    for (const input of [query, tokens]) assert.equal(matchesMetadata(item, input), tier > 0 && tier < 4, query);
  }
  const result = classifyMetadata(item, queryTokens("red blue lines violet atlas"));
  assert.equal(result.tier, 4);
  assert.deepEqual([...result.missing], [1, 3]);
});

test("deep cursors freeze metadata rank and uncovered terms; compact complete rows need no note reads", t => {
  const ctx = fixture(t, [
    { aiTitle: "amber", projects: ["blue"], fileMtime: "2026-01-06" },
    { tags: ["blue"], fileMtime: "2026-01-07" },
    { userTitle: "amber", summary: "blue", fileMtime: "2026-01-05" },
    { aiTitle: "blue", tags: ["amber"] },
    { aiTitle: "amber blue", fileMtime: "2026-01-02" },
    { aiTitle: "blue amber", fileMtime: "2026-01-02" },
    { aiTitle: "blue amber", fileMtime: "2026-01-03" },
  ], noTimeout);
  const args = { query: "blue amber", fields: [], sortBy: "fileMtime" };
  const expected = [7, 5, 6, 4, 3, 1].map(n => ({ ref: ref(n) }));
  note(ctx, 2, ["only AMBER lives here"]);
  const read = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  assert.deepEqual(ctx.query(args), { items: expected, matched: 6, nextCursor: null });
  const first = ctx.query({ ...args, includeObservations: true, limit: 6 });
  assert.deepEqual(first.items, expected);
  assert.equal(read.mock.callCount(), 0);
  const changed = Object.values(ctx.items)[1];
  changed.tags = ["amber"];
  ctx.vault.saveIndex({ items: ctx.items });
  const last = ctx.query({ cursor: first.nextCursor });
  assert.deepEqual(last, { scanned: 7, matched: 7, nextCursor: null, items: [{ ref: ref(2) }] });
  assert.equal(read.mock.callCount(), 1);
});

test("record AND combines observations but only quotes the newest contributor, not a newer metadata echo", t => {
  const ctx = fixture(t, [{ userTitle: "red" }, { tags: ["red", "blue", "violet"] }, {}], noTimeout);
  note(ctx, 1, ["old blue", "red " + ".".repeat(150) + "violet crop", "latest red"]);
  note(ctx, 2, ["blue", "latest red", "unrelated"]);
  note(ctx, 3, ["red", "blue"]);
  const args = { includeObservations: true, query: "red blue violet", conversationId: "c" };
  const { items, scanned, matched } = ctx.query({ ...args, fields: ["hit"] });
  assert.deepEqual([scanned, matched], [3, 2]);
  assert.deepEqual(items[0], { ref: ref(2), hit: { id: "obs_1", text: "latest red" } });
  assert.equal(items[1].ref, ref(1));
  assert.equal(items[1].hit.id, "obs_1");
  assert.match(items[1].hit.text, /violet crop$/);
  assert.doesNotMatch(items[1].hit.text, /red|blue/);
  assert.deepEqual(ctx.query({ ...args, fields: [] }).items, [{ ref: ref(2) }, { ref: ref(1) }]);
  assert.deepEqual(ctx.vault.queryIndex(args).items.map(i => i.shortId), [ref(2), ref(1)]);
});

test("a failed deep page cannot combine evidence from two versions of a note on retry", t => {
  const ctx = fixture(t, [{ userTitle: "blue red" }, {}, {}], noTimeout);
  note(ctx, 2, ["red"]);
  note(ctx, 3, ["blue", "red"]);
  const { nextCursor: cursor } = ctx.query({ ...deep, query: "red blue", fields: [], limit: 1 });
  const load = IrisVault.prototype.loadNoteDoc;
  const fault = t.mock.method(IrisVault.prototype, "loadNoteDoc", function (sha, opts) {
    if (sha.startsWith(ref(3))) throw Object.assign(new Error("transient"), { code: "EIO" });
    return load.call(this, sha, opts);
  });
  assert.throws(() => ctx.query({ cursor }), { code: "EIO" });
  fault.mock.restore();
  note(ctx, 2, ["blue"]);
  assert.deepEqual(ctx.query({ cursor }), { items: [{ ref: ref(3) }], matched: 2, scanned: 3, nextCursor: null });
});

test("missing term indices survive 32 and 256 terms and cannot alias earlier matches", t => {
  const terms = Array.from({ length: 260 }, (_, i) => "k" + String(i).padStart(3, "0"));
  const metadata = { summary: terms.slice(0, 32).join(" ") };
  const ctx = fixture(t, [metadata, metadata], noTimeout);
  note(ctx, 1, [terms.slice(32, 256).join(" "), terms.slice(256).join(" ")]);
  note(ctx, 2, [terms.slice(32, 256).join(" "), terms.slice(257).join(" ")]);
  const page = ctx.query({ ...deep, query: terms.join(" "), fields: ["hit"] });
  assert.deepEqual(page.items, [{ ref: ref(1), hit: { id: "obs_1", text: "k256 k257 k258 k259" } }]);
});

test("snippets map folded offsets to one UTF-8 window, cover nearby terms and center distant anchors", () => {
  const head = "İß".repeat(100) + "\udc00";
  const near = "ΟΣ🙂" + "字".repeat(34) + "Straße";
  const source = head + near + "\ud800" + "尾".repeat(90);
  const hit = snippet(source, "STRASSE σ🙂");
  assert.ok(hit.includes(near.slice(1)) && hit.isWellFormed());
  assert.ok(Buffer.byteLength(hit) <= 120);
  assert.equal(snippet(source, "missing"), null);
  assert.equal(snippet("İß\ud800🙂", ["\u0307S", "S🙂"]), "İß🙂");
  for (const half of ["\ud83d", "\ude42"]) assert.equal(snippet("A🙂B", half), "A🙂B");
  const far = "p".repeat(200) + "ALPHA" + "-".repeat(240) + "BETA" + "s".repeat(200);
  const centered = snippet(far, "beta alpha");
  assert.equal(centered, snippet(far, "alpha"));
  assert.ok(centered.includes("ALPHA") && !centered.includes("BETA"));
  assert.equal(snippet(far, ["ALPHA", "BETA"], ["BETA"]), snippet(far, "beta"));
  const long = "q".repeat(150);
  assert.equal(snippet("p".repeat(200) + long, ["q", long]), "q".repeat(117) + "…");
});

test("P2-03: sigma folds identically inside words and in isolation, with or without a hit", t => {
  const ctx = fixture(t, [{ aiTitle: "ΟΣ" }, {}], noTimeout);
  note(ctx, 1);
  note(ctx, 2, ["İß".repeat(90) + " 🙂ΟΣ " + "尾".repeat(100)]);
  for (const query of ["Σ", "σ", "ς"]) {
    assert.deepEqual(ctx.query({ query, fields: [] }).items, [{ ref: ref(1) }]);
    const opts = { ...deep, query };
    assert.deepEqual(ctx.query({ ...opts, fields: [] }).items, [{ ref: ref(1) }, { ref: ref(2) }]);
    const { items } = ctx.query(opts);
    assert.equal(items[0].hit, undefined);
    assert.match(items[1].hit.text, /🙂ΟΣ /);
    assert.ok(Buffer.byteLength(items[1].hit.text) <= 120);
  }
});
