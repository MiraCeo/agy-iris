import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { APP_TOOLS } from "../src/app-router.mjs";
import { beginUpload, cleanupUploads } from "../src/app-upload.mjs";
import { previewVault } from "../src/config.mjs";
import {
  DeleteTokenStore, GENERATIONS_FILE, GOVERNANCE_CAPABILITIES, bumpGenerationLocked, computeNoteRevision,
  governanceError, governanceReceiptFields, readGenerations, validateGovernanceArgs,
} from "../src/governance.mjs";
import { createMcpHandler, MODEL_TOOLS, startStdioServer } from "../src/mcp-server.mjs";
import { MAX_LOG_BYTES, readOperations, recordOperation, resultDiagnostics } from "../src/operation-log.mjs";
import { InvalidParamsError, IrisVault } from "../src/vault.mjs";

const sha256 = "ab01".repeat(16), expectedRev = "fc02".repeat(16), paneId = randomUUID();
const alias = { action: "setAlias", vaultEpoch: 1, nodeId: "A_-a".repeat(6), expectedAliasRevision: 0, label: "相册" };
const metadata = { action: "patchMetadata", vaultEpoch: 1, sha256, expectedRev,
  patch: { userTitle: "title", summary: "", tags: ["test"], projects: [] } };
const preview = { action: "previewDelete", vaultEpoch: 1, paneId, sha256 };
const confirm = { ...preview, action: "confirmDelete", expectedRev, confirmToken: "07ca".repeat(16) };
const cache = { action: "clearCache", vaultEpoch: 1, target: "both" };
const history = { action: "clearHistory", vaultEpoch: 1, scope: "current" };
const actions = [alias, metadata, preview, confirm, cache, history];
const zero = { aliases: 0, metadata: 0, delete: 0, cacheClear: 0, historyClear: 0 };
const binding = { physicalVaultKey: "vault-a", vaultEpoch: 1, paneId, sha256, noteRev: expectedRev, blobIdentity: "1:2:3:4:5" };
const size = value => Buffer.byteLength(JSON.stringify(value));
const read = file => fs.readFileSync(file, "utf8");
const extension = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } };
const init = { capabilities: extension, protocolVersion: "2025-11-25", clientInfo: { name: "governance", version: "1" } };

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-governance-")));
  const vaultDir = path.join(home, "vault");
  const configOptions = { home, env: {}, legacyDir: path.join(home, "legacy"), vaultDir,
    configPath: path.join(home, "prefs", "config.json") };
  const previous = process.env.IRIS_APP_HTML;
  delete process.env.IRIS_APP_HTML;
  t.after(() => {
    if (previous === undefined) delete process.env.IRIS_APP_HTML;
    else process.env.IRIS_APP_HTML = previous;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  function session(governanceHandlers, ui = true) {
    const { handlePayload: run, close } = createMcpHandler({ configOptions, governanceHandlers });
    t.after(close);
    let seq = 0;
    const rpc = (method, params, id = ++seq) => run({ jsonrpc: "2.0", id, method, params });
    rpc("initialize", ui ? init : { ...init, capabilities: {} });
    run({ jsonrpc: "2.0", method: "notifications/initialized" });
    const app = (tool, args, id) => rpc("tools/call", { name: "iris_app_" + tool, arguments: args }, id);
    const manage = (args, id) => app("manage", args, id);
    return { tools: rpc("tools/list").result.tools, app, manage, close };
  }
  return { home, vault: new IrisVault(vaultDir), configOptions, session };
}

test("ingest_begin preserves the upload and offline recovery fields, never config unlock diagnostics", async t => {
  const { configOptions, session } = fixture(t);
  const { app } = session();
  const rmdir = fs.rmdirSync;
  t.mock.method(fs, "rmdirSync", (dir, ...rest) => {
    if (dir === configOptions.configPath + ".lock") throw Object.assign(new Error("private lock failure"), { code: "EIO" });
    return rmdir(dir, ...rest);
  });
  const { result } = await app("ingest_begin", { originalName: "one.png", via: "app-drop", bytes: 10 });
  const { uploadId } = result.structuredContent.data;
  assert.match(uploadId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(result.structuredContent.data, {
    uploadId, offset: 0, chunkBytes: 524288, maxChunkBytes: 1048576, minChunkBytes: 65536,
    lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false,
  });
  assert.ok(!JSON.stringify(result).includes("private lock failure"));
});

test("upload marker creation failure rolls back its empty candidate without publishing a quota lock", t => {
  const { vault } = fixture(t);
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, "mkdirSync", (dir, ...rest) => {
    if (path.basename(path.dirname(dir)).startsWith(".upload-")) throw Object.assign(new Error(), { code: "EACCES" });
    return mkdir(dir, ...rest);
  });
  assert.throws(() => beginUpload(vault, { originalName: "one.png", via: "app-drop", bytes: 10 }), { code: "EACCES" });
  assert.deepEqual(fs.readdirSync(vault.uploadsDir), []);
});

test("upload scans reclaim only inactive same-process candidates, including interrupted marker creation", t => {
  const { vault } = fixture(t);
  vault.directory(vault.uploadsDir, true);
  for (const marked of [false, true]) {
    const marker = process.pid + "-" + randomUUID();
    const dir = path.join(vault.uploadsDir, ".upload-" + marker + ".tmp");
    fs.mkdirSync(dir);
    if (marked) fs.mkdirSync(path.join(dir, marker));
  }
  const rename = fs.renameSync;
  let nested = false;
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (!nested && path.basename(dest) === ".upload.lock") {
      nested = true;
      cleanupUploads(vault);
      assert.deepEqual(fs.readdirSync(vault.uploadsDir), [path.basename(src)]);
    }
    return rename(src, dest);
  });
  cleanupUploads(vault);
  assert.equal(nested, true);
  assert.deepEqual(fs.readdirSync(vault.uploadsDir), []);
});

function checkError({ result }, code, details = {}) {
  assert.deepEqual(result, { content: [], isError: true, structuredContent: { ok: false, error: { ...details, code } } });
}

test("manage is visible only to negotiated Apps, never part of the six model tools", async t => {
  const { session, home } = fixture(t);
  const models = ["iris_inspect", "iris_overview", "iris_crop", "iris_note", "iris_index", "iris_sheet"];
  const ordinary = session(undefined, false);
  assert.deepEqual(ordinary.tools, MODEL_TOOLS);
  assert.deepEqual(ordinary.tools.map(t => t.name), models);
  assert.equal((await ordinary.manage(cache)).error.code, -32602);
  const { app, tools, manage } = session();
  assert.equal(tools.length, 21);
  assert.deepEqual(tools.filter(t => !t._meta?.ui).map(t => t.name), models);
  assert.equal(APP_TOOLS.length, 15);
  assert.equal(APP_TOOLS[0].name, "iris_app_open");
  for (const tool of APP_TOOLS) assert.deepEqual(tool._meta.ui.visibility, ["app"]);
  const spec = tools.find(t => t.name === "iris_app_manage");
  assert.deepEqual(spec._meta, { ui: { visibility: ["app"] } });
  assert.deepEqual(spec.annotations, { readOnlyHint: false, destructiveHint: true });
  assert.deepEqual(spec.inputSchema.required, ["action", "vaultEpoch"]);
  assert.deepEqual(spec.inputSchema.properties.action.enum, actions.map(a => a.action));
  assert.deepEqual(spec.inputSchema.properties.scope.enum, ["current", "all"]);
  assert.equal(spec.inputSchema.properties.forceProtectedCrops.default, false);
  assert.ok(spec.inputSchema.oneOf.every(branch => !branch.additionalProperties && branch.required.includes("vaultEpoch")));
  const { result } = await app("open", {});
  assert.ok(size(result.structuredContent) <= 512);
  assert.ok(!JSON.stringify(result).includes("vaultDir"));
  assert.deepEqual(result._meta["agy-iris/governance"], { aliases: 1, metadata: 1, delete: 1, cacheClear: 1, historyClear: 1 });
  for (const args of actions) {
    const missing = { setAlias: "INVALID_ALIAS_NODE", patchMetadata: "IMAGE_NOT_FOUND", clearCache: "VAULT_NOT_FOUND",
      previewDelete: "IMAGE_NOT_FOUND", confirmDelete: "DELETE_TOKEN_INVALID", clearHistory: "CONVERSATION_REQUIRED" };
    checkError(await manage(args), missing[args.action]);
    checkError(await manage({ ...args, vaultEpoch: 2 }), "VAULT_CHANGED");
  }
  checkError(await manage({ ...history, scope: "all" }), "VAULT_NOT_FOUND");
  assert.deepEqual(fs.readdirSync(home), []);
});

test("capabilities track actual handler functions, both delete phases, and the live HTML write guard", async t => {
  const { session, home } = fixture(t);
  const handler = t.mock.fn(() => ({ committed: true }));
  const partial = Object.assign(Object.create({ clearCache: handler }), { previewDelete: handler, setAlias: handler, patchMetadata: true });
  assert.deepEqual(GOVERNANCE_CAPABILITIES(partial), { ...zero, aliases: 1 });
  const { app, manage } = session(Object.fromEntries(actions.map(a => [a.action, handler])));
  const caps = async () => (await app("open", {})).result._meta["agy-iris/governance"];
  assert.deepEqual(await caps(), { aliases: 1, metadata: 1, delete: 1, cacheClear: 1, historyClear: 1 });
  for (const args of actions) checkError(await manage({ ...args, vaultEpoch: 9 }), "VAULT_CHANGED");
  process.env.IRIS_APP_HTML = path.join(home, "external.html");
  assert.deepEqual(await caps(), zero);
  for (const args of actions) checkError(await manage(args), "GOVERNANCE_DISABLED");
  checkError(await session().manage(cache), "GOVERNANCE_DISABLED");
  assert.equal(handler.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(home), []);
  delete process.env.IRIS_APP_HTML;
  assert.equal((await manage(alias)).result.structuredContent.data.committed, true);
  assert.equal(handler.mock.callCount(), 1);
});

test("each action is closed, epoch-bound and rejects all cross-action fields before dispatch", async t => {
  const { session, home } = fixture(t);
  const handler = t.mock.fn();
  const { manage } = session(Object.fromEntries(actions.map(a => [a.action, handler])));
  const invalid = async args => {
    assert.throws(() => validateGovernanceArgs(args), InvalidParamsError);
    assert.equal((await manage(args)).error.code, -32602, JSON.stringify(args));
  };
  for (const args of [null, [], {}, { action: "delete" }, { ...cache, action: "__proto__" }]) await invalid(args);
  await invalid({ ...preview, action: "confirmDelete", expectedRev, forceProtectedCrops: true });
  const all = Object.assign({}, ...actions, { forceProtectedCrops: true, vaultDir: home, path: "/tmp/x", file: "*",
    wildcard: "*", conversationId: "forged", handler: "setAlias", unknown: true, ["__proto__"]: {} });
  for (const args of actions) {
    for (const key of Object.keys(args)) {
      const missing = { ...args };
      delete missing[key];
      await invalid(missing);
    }
    for (const [key, value] of Object.entries(all)) {
      if (!Object.hasOwn(args, key) && !(args === confirm && key === "forceProtectedCrops")) await invalid({ ...args, [key]: value });
    }
    for (const vaultEpoch of [null, -1, 0, 0.1, 2 ** 53, "1", true]) await invalid({ ...args, vaultEpoch });
  }
  for (const [args, fields] of [
    [alias, { nodeId: ["root", "*", "../alias", "A".repeat(23)], expectedAliasRevision: [-1, 0.1, "0", null],
      label: [42, null, "../name", "C:\\file", "*", "\0"] }],
    [metadata, { patch: [{}, null, [], { path: home }, { summaryOwner: "user" }, { observations: [] },
      { summary: 2 }, { aiTitle: "" }, { userTitle: "*" }, { tags: "tag" }, { projects: [{}] }, { tags: ["../path"] }] }],
    [preview, { paneId: ["pane", "*", 1, null] }],
    [confirm, { forceProtectedCrops: [0, 1, null, "true", "false", [], {}] }],
    [cache, { target: ["all", "*", "crops/*", "../thumbs", ["both"], null] }],
    [history, { scope: ["both", "CURRENT", "current ", "*", ["all"], 1, null] }],
  ]) {
    for (const [key, values] of Object.entries(fields)) for (const value of values) await invalid({ ...args, [key]: value });
  }
  for (const args of [metadata, preview, confirm]) {
    for (const key of ["sha256", "expectedRev", "confirmToken"].filter(key => key in args)) {
      for (const value of [sha256.slice(1), sha256.toUpperCase(), "x".repeat(64), "*", home, null]) {
        await invalid({ ...args, [key]: value });
      }
    }
  }
  assert.equal(handler.mock.callCount(), 0);
  assert.deepEqual(fs.readdirSync(home), []);
  assert.deepEqual(validateGovernanceArgs(confirm), { ...confirm, forceProtectedCrops: false });
  assert.equal(Object.hasOwn(confirm, "forceProtectedCrops"), false);
  for (const target of ["crops", "thumbs", "both"]) assert.equal(validateGovernanceArgs({ ...cache, target }).target, target);
  for (const scope of ["current", "all"]) assert.equal(validateGovernanceArgs({ ...history, scope }).scope, scope);
  assert.equal(validateGovernanceArgs({ ...alias, label: "" }).label, "");
});

test("delete token stores are MCP-session local; only explicit booleans reach confirmation handlers", async t => {
  const { session, vault } = fixture(t);
  const seen = [];
  const current = { ...binding, physicalVaultKey: vault.physicalKey };
  const handlers = {
    previewDelete(v, args, { deleteTokens }) {
      assert.equal(v.physicalKey, current.physicalVaultKey);
      assert.equal(v.vaultEpoch, args.vaultEpoch);
      return { confirmToken: deleteTokens.issue(current), noteRev: current.noteRev };
    },
    confirmDelete(v, args, { deleteTokens }) {
      deleteTokens.consume(args.confirmToken, current);
      seen.push(args.forceProtectedCrops);
      return { deleteCommitted: true, confirmToken: args.confirmToken };
    },
  };
  const a = session(handlers), b = session(handlers);
  for (const options of [{}, { forceProtectedCrops: false }, { forceProtectedCrops: true }]) {
    const { confirmToken } = (await a.manage(preview)).result.structuredContent.data;
    const args = { ...confirm, ...options, confirmToken };
    checkError(await b.manage(args), "DELETE_TOKEN_INVALID");
    assert.deepEqual((await a.manage(args)).result.structuredContent.data, { deleteCommitted: true });
    checkError(await a.manage(args), "DELETE_TOKEN_INVALID");
  }
  assert.deepEqual(seen, [false, false, true]);
  assert.equal(fs.existsSync(vault.root), false);
});

test("256-bit confirmations burn on every matched attempt, snapshot all bindings and expire at exactly 120 s", () => {
  let now = 10;
  const store = new DeleteTokenStore({ now: () => now });
  const invalid = { code: "DELETE_TOKEN_INVALID" };
  assert.throws(() => store.issue({}), invalid);
  assert.throws(() => store.issue({ ...binding, noteRev: false }), invalid);
  assert.throws(() => store.issue({ ...binding, blobIdentity: null }), invalid);
  const token = store.issue(binding);
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(Buffer.from(token, "hex").length, 32);
  for (const bad of [null, [], token + "0", token.slice(1), "A".repeat(64), (token[0] === "a" ? "b" : "a") + token.slice(1)]) {
    assert.throws(() => store.consume(bad, binding), invalid);
  }
  now += 119999;
  assert.equal(store.consume(token, { ...binding }), true);
  assert.throws(() => store.consume(token, binding), invalid);
  const expired = store.issue(binding);
  now += 120000;
  assert.throws(() => store.consume(expired, binding), { code: "DELETE_TOKEN_EXPIRED" });
  assert.throws(() => store.consume(expired, binding), invalid);
  for (const [key, value] of Object.entries({ physicalVaultKey: "vault-b", vaultEpoch: 2, paneId: randomUUID(),
    sha256: expectedRev, noteRev: sha256, blobIdentity: "different" })) {
    const id = store.issue(binding);
    const failure = ["noteRev", "blobIdentity"].includes(key) ? { code: "DELETE_CONFLICT" } : invalid;
    assert.throws(() => store.consume(id, { ...binding, [key]: value }), failure);
    assert.throws(() => store.consume(id, binding), invalid);
  }
  const mutable = { ...binding, blobIdentity: { inode: 1n, size: 4 } };
  const id = store.issue(mutable);
  mutable.blobIdentity.size++;
  assert.throws(() => store.consume(id, mutable), { code: "DELETE_CONFLICT" });
});

test("confirmation capacity is 64, oldest first after expiry; invalidation is scoped to physical vault and digest", () => {
  let now = 0;
  const store = new DeleteTokenStore({ now: () => now });
  const tokens = Array.from({ length: 65 }, () => store.issue(binding));
  assert.equal(new Set(tokens).size, 65);
  const invalid = { code: "DELETE_TOKEN_INVALID" };
  assert.throws(() => store.consume(tokens.shift(), binding), invalid);
  for (const id of tokens) assert.equal(store.consume(id, binding), true);
  const old = store.issue(binding);
  now++;
  const live = Array.from({ length: 63 }, () => store.issue(binding));
  now = 120000;
  live.push(store.issue(binding));
  assert.throws(() => store.consume(old, binding), invalid);
  for (const id of live) assert.equal(store.consume(id, binding), true);
  const other = { ...binding, physicalVaultKey: "vault-b" }, second = { ...binding, sha256: expectedRev };
  const ids = [binding, { ...binding, paneId: randomUUID() }, other, second].map(row => store.issue(row));
  store.invalidateForSha(binding.physicalVaultKey, binding.sha256);
  for (const id of ids.slice(0, 2)) assert.throws(() => store.consume(id, binding), invalid);
  assert.equal(store.consume(ids[2], other), true);
  assert.equal(store.consume(ids[3], second), true);
  const id = store.issue(binding);
  store.clear();
  assert.throws(() => store.consume(id, binding), invalid);
});

test("note revisions cover exact authoritative bytes, not reserialized JSON", () => {
  const raw = Buffer.from('{"title": "中文"}\r\n');
  assert.equal(computeNoteRevision(raw), createHash("sha256").update(raw).digest("hex"));
  assert.notEqual(computeNoteRevision(raw), computeNoteRevision(Buffer.from(JSON.stringify(JSON.parse(raw)))));
});

const initial = { schemaVersion: 1, deleteGen: 0, cropGen: 0, thumbGen: 0 };
test("generation reads do not initialize anything; locked increments fsync before atomic publication, preserving other counters", t => {
  const { vault, home } = fixture(t);
  const file = path.join(vault.root, GENERATIONS_FILE);
  assert.equal(GENERATIONS_FILE, ".iris-generations.json");
  assert.deepEqual(readGenerations(vault.root), initial);
  readGenerations(vault.root).cropGen++;
  assert.throws(() => bumpGenerationLocked(vault.root, "cropGen"), { code: "VAULT_LOCK_REQUIRED" });
  assert.deepEqual(fs.readdirSync(home), []);
  fs.mkdirSync(vault.root);
  assert.deepEqual(readGenerations(vault.root), initial);
  assert.deepEqual(fs.readdirSync(vault.root), []);
  const expected = { ...initial };
  const flush = t.mock.method(fs, "fsyncSync");
  const rename = fs.renameSync;
  let fail = false;
  t.mock.method(fs, "renameSync", (from, to) => {
    assert.equal(to, file);
    assert.equal(path.dirname(from), vault.root);
    assert.notEqual(from, file);
    assert.ok(flush.mock.callCount() > 0);
    flush.mock.resetCalls();
    if (fail) throw Object.assign(new Error("failure"), { code: "EIO" });
    rename(from, to);
  });
  for (const key of ["deleteGen", "cropGen", "thumbGen", "cropGen"]) {
    expected[key]++;
    const doc = vault.withLock(() => bumpGenerationLocked(vault.root, key));
    assert.deepEqual(doc, expected);
    assert.deepEqual(JSON.parse(read(file)), expected);
    assert.deepEqual(readGenerations(vault.root), expected);
  }
  assert.throws(() => vault.withLock(() => bumpGenerationLocked(vault.root, "schemaVersion")), InvalidParamsError);
  fail = true;
  assert.throws(() => vault.withLock(() => bumpGenerationLocked(vault.root, "cropGen")), { code: "GENERATION_WRITE_FAILED" });
  assert.deepEqual(readGenerations(vault.root), expected);
  assert.deepEqual(fs.readdirSync(vault.root), [GENERATIONS_FILE]);
});

test("bad journals, duplicate keys and counter overflow cannot be treated as a fresh generation", t => {
  const { vault } = fixture(t);
  fs.mkdirSync(vault.root);
  const file = path.join(vault.root, GENERATIONS_FILE);
  const invalid = { code: "GENERATIONS_INVALID" };
  const bump = () => vault.withLock(() => bumpGenerationLocked(vault.root, "thumbGen"));
  for (const data of ["", "{", "null", "[]", '{"schemaVersion":1}', " ".repeat(4096) + JSON.stringify(initial),
    '{"deleteGen":2,' + JSON.stringify(initial).slice(1), JSON.stringify({ ...initial, schemaVersion: 2 }),
    JSON.stringify({ ...initial, unexpected: true }), ...[-1, 0.1, 2 ** 53, "1", null].map(cropGen => JSON.stringify({ ...initial, cropGen }))]) {
    fs.writeFileSync(file, data);
    assert.throws(() => readGenerations(vault.root), invalid);
    assert.throws(bump, invalid);
    assert.equal(read(file), data);
  }
  fs.writeFileSync(file, JSON.stringify({ ...initial, thumbGen: Number.MAX_SAFE_INTEGER }));
  assert.throws(bump, invalid);
  assert.equal(readGenerations(vault.root).thumbGen, Number.MAX_SAFE_INTEGER);
});

test("managed journal accepts an otherwise valid indexless vault and rejects links and changed physical roots", t => {
  const { vault, home, configOptions } = fixture(t);
  vault.ensureLayout();
  recordOperation(vault, "alias.set");
  const file = path.join(vault.root, GENERATIONS_FILE);
  fs.writeFileSync(file, JSON.stringify(initial));
  const options = { ...configOptions, vaultDir: path.join(home, "other") };
  assert.equal(previewVault(vault.root, options).kind, "existing");
  const hardLink = path.join(home, "outside.json");
  fs.linkSync(file, hardLink);
  const unsafe = { code: "UNSAFE_VAULT_ENTRY" };
  const denied = () => {
    assert.throws(() => readGenerations(vault.root), unsafe);
    assert.throws(() => vault.withLock(() => bumpGenerationLocked(vault.root, "cropGen")), unsafe);
    assert.throws(() => previewVault(vault.root, options), { code: "VAULT_INVALID" });
  };
  denied();
  fs.unlinkSync(file);
  const outside = path.join(home, "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, file, "junction");
  denied();
  const linked = path.join(home, "linked");
  fs.symlinkSync(outside, linked, "junction");
  assert.throws(() => readGenerations(path.join(linked, "subdir")), unsafe);
  assert.equal(read(hardLink), JSON.stringify(initial));
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("oversized RPC ids preserve small write and post-commit recovery receipts, not read/preview payloads", async t => {
  const { session, home } = fixture(t);
  const id = '长"\\'.repeat(50000);
  assert.ok(size(id) > 256 * 1024);
  const diagnostics = { path: home, confirmToken: confirm.confirmToken, error: id, stack: id, lockError: id, items: "PRIVATE_SENTINEL" };
  const receipts = {
    setAlias: { aliasRevision: 1, committed: true },
    patchMetadata: { noteCommitted: true, noteRev: expectedRev, indexUpdated: false, recovery: "rebuild-index" },
    confirmDelete: { deleteCommitted: true, blobDeleted: true, deleted: true, deleteGen: 5, bytes: 200 },
    clearCache: { cacheCleared: true, target: "both", removedFiles: 12, freedBytes: 1500, cropGen: 2, thumbGen: 4 },
    clearHistory: { ok: true, action: "clearHistory", scope: "current", changed: true, clearedEntries: 4,
      clearedConversations: 1, revision: 5 },
  };
  const handlers = Object.fromEntries(Object.entries(receipts).map(([action, receipt]) =>
    [action, () => ({ ...receipt, ...diagnostics })]));
  handlers.previewDelete = () => ({ committed: true, confirmToken: confirm.confirmToken });
  const { app, manage } = session(handlers);
  for (const args of [alias, metadata, confirm, cache, history]) {
    const frame = await manage(args, id);
    assert.equal(frame.id, id);
    assert.deepEqual(frame.result.structuredContent, { ok: true, data: receipts[args.action] });
    assert.ok(size(frame.result) < 512);
  }
  checkError(await manage(preview, id), "DELETE_PREVIEW_TOO_LARGE");
  checkError(await app("settings", { action: "get" }, id), "RESULT_TOO_LARGE");
  checkError(await app("settings", { action: "preview", vaultDir: path.join(home, "next") }, id), "RESULT_TOO_LARGE");
  const update = await app("settings", { action: "update", expectedRevision: 0, locale: "zh" }, id);
  assert.equal(update.result.structuredContent.data.revision, 1);
  const recovery = { deleteCommitted: true, pendingRecovery: true, lockReleased: false, retryable: false,
    lockRecovery: "offline-lock-recovery", dirSyncFailed: true };
  const historyCommit = { committed: true, dirSyncFailed: true, retryable: false };
  const failures = session({
    confirmDelete() { throw Object.assign(new Error(id), { code: "PENDING_RECOVERY", details: { ...diagnostics, ...recovery } }); },
    clearCache() { throw Object.assign(new Error(id), { code: "PRIVATE_SENTINEL", details: diagnostics }); },
    clearHistory() { throw governanceError("HISTORY_WRITE_FAILED", { ...diagnostics, ...historyCommit }); },
    previewDelete() { return { payload: id }; },
  });
  checkError(await failures.manage(confirm, id), "PENDING_RECOVERY", recovery);
  checkError(await failures.manage(cache, id), "APP_OPERATION_FAILED");
  checkError(await failures.manage(history, id), "HISTORY_WRITE_FAILED", historyCommit);
  checkError(await failures.manage(preview), "DELETE_PREVIEW_TOO_LARGE");
  assert.deepEqual(governanceReceiptFields({ ...diagnostics, retryAfterMs: -1, target: "*", deleted: "1" }), {});
  assert.deepEqual(governanceReceiptFields({ ...diagnostics, action: "clearHistory", ok: true, scope: "*",
    clearedEntries: -1, clearedConversations: 0.5 }, "clearHistory"), {});
  const busy = governanceError("DELETE_BUSY", { ...diagnostics, retryAfterMs: 4999 });
  assert.deepEqual(busy.details, { code: "DELETE_BUSY", retryAfterMs: 4999 });
});

test("stdio preserves a long escaped id and commit even with malformed, unrelated batch diagnostics", async t => {
  const { vault, configOptions } = fixture(t);
  vault.ensureLayout();
  const old = process.env.AGY_IRIS_CONFIG;
  process.env.AGY_IRIS_CONFIG = configOptions.configPath;
  t.after(() => { if (old === undefined) delete process.env.AGY_IRIS_CONFIG; else process.env.AGY_IRIS_CONFIG = old; });
  const id = '"\\'.repeat(70000);
  const input = Readable.from([
    { jsonrpc: "2.0", method: "initialize", id: 1, params: init },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", method: "tools/call", id, params: { name: "iris_app_manage", arguments: cache } },
  ].map(msg => JSON.stringify(msg) + "\n"));
  const replies = [];
  const output = new Writable({ write(chunk, _, done) { replies.push(JSON.parse(chunk.toString())); done(); } });
  await startStdioServer({ input, output, vaultDir: vault.root, governanceHandlers: {
    clearCache: () => ({ cacheClearCommitted: true, items: [null], totalBytes: 42, stack: "PRIVATE_SENTINEL" }),
  } });
  assert.deepEqual(replies.find(row => row.id === id)?.result, {
    content: [], structuredContent: { ok: true, data: { cacheClearCommitted: true } },
  });
  const { items } = readOperations(vault);
  assert.equal(items.length, 1);
  assert.equal(items[0].event, "cache.clear");
  assert.equal(items[0].bytes, undefined);
});

test("governance operation log: only trusted refs and event-specific counters survive success, failure and rotation", async t => {
  const { vault, session } = fixture(t);
  vault.ensureLayout();
  const sentinel = "PRIVATE_SENTINEL";
  const privateFields = { path: sentinel, filename: sentinel, conversationId: sentinel, label: sentinel, alias: sentinel,
    title: sentinel, tags: [sentinel], projects: [sentinel], summary: sentinel, observations: [sentinel],
    confirmToken: confirm.confirmToken, message: sentinel, stack: sentinel, cached: true, strategy: "crop" };
  const success = { ...privateFields, sha256, bytes: 42, committed: true };
  const events = ["alias.set", "metadata.patch", "record.delete", "cache.clear", "history.clear"];
  const writes = [{ ...alias, label: sentinel }, { ...metadata, patch: { summary: sentinel } }, confirm, cache, history];
  let failed = false;
  const handlers = Object.fromEntries(actions.map(({ action }) => [action, () => {
    if (failed) throw Object.assign(new Error(sentinel), { code: action === "confirmDelete" ? "DELETE_BUSY" : sentinel,
      details: { ...privateFields, sha256, ref: "deadbeef", error: sentinel } });
    return success;
  }]));
  const { manage } = session(handlers);
  const current = path.join(vault.logsDir, "iris.jsonl"), previous = path.join(vault.logsDir, "iris.1.jsonl");
  await manage(preview);
  const noop = await session({ clearHistory: () => ({ changed: false }) }).manage(history);
  assert.deepEqual(noop.result.structuredContent.data, { changed: false });
  assert.equal(fs.existsSync(current), false);
  for (const args of writes) assert.equal((await manage(args)).result.structuredContent.ok, true);
  const ref = sha256.slice(0, 8);
  const strip = ({ id, durationMs, recordedAt, ...rest }) => {
    assert.match(id, /^[a-f0-9-]{36}$/);
    assert.ok(Number.isInteger(durationMs) && durationMs >= 0);
    assert.equal(new Date(recordedAt).toISOString(), recordedAt);
    assert.equal(rest.source, "app");
    return rest;
  };
  const expected = events.map((event, i) => ({ event, ok: true, source: "app",
    ...[{}, { ref }, { ref, bytes: 42 }, { bytes: 42 }, {}][i] }));
  const lines = read(current);
  assert.deepEqual(lines.trim().split("\n").map(line => strip(JSON.parse(line))), expected);
  // Pad with valid records, leaving exactly zero room for another append.
  const filler = lines.split("\n")[0] + "\n", available = MAX_LOG_BYTES - Buffer.byteLength(lines);
  const padding = filler.repeat(Math.floor(available / filler.length)).trimEnd() + " ".repeat(available % filler.length) + "\n";
  fs.writeFileSync(current, padding + lines);
  failed = true;
  for (const args of writes) assert.equal((await manage(args)).result.isError, true);
  const errors = events.map(event => ({ event, ok: false, source: "app", code: event === "record.delete" ? "DELETE_BUSY" : "FAILED" }));
  assert.equal(read(previous), padding + lines);
  assert.deepEqual(read(current).trim().split("\n").map(line => strip(JSON.parse(line))), errors);
  for (const event of events) {
    assert.deepEqual(resultDiagnostics(event, { shortId: ref, ref, ...privateFields }), {});
    recordOperation(vault, event, { ...privateFields, source: "cli", ref, bytes: 42 });
  }
  const page = readOperations(vault, { limit: 3 * events.length });
  assert.equal(page.invalid, 0);
  assert.deepEqual(page.items.reverse().map(strip), [...expected, ...errors, ...expected]);
  for (const file of [current, previous]) {
    const raw = read(file);
    for (const secret of [sentinel, vault.root, sha256, confirm.confirmToken, "deadbeef"]) assert.ok(!raw.includes(secret));
  }
  // Re-project even rows from an older writer that stored arbitrary extras.
  fs.appendFileSync(current, JSON.stringify({ ...page.items[0], ...privateFields, ref, bytes: 42, source: "mcp" }) + "\n");
  assert.deepEqual(strip(readOperations(vault, { limit: 1 }).items[0]), expected[0]);
});
