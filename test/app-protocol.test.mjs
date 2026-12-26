import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { PNG } from "pngjs";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/core";
import { createCaller, readImage } from "../app/bridge.mjs";
import { createThumbnails, imageTitle, previewTier } from "../app/gallery.mjs";
import { makePill } from "../app/pills.mjs";
import { APP_TOOLS } from "../src/app-router.mjs";
import { consumption } from "../src/consumption.mjs";
import { HISTORY_FILE, appendConversationHistoryLocked, readConversationHistory } from "../src/conversation-history.mjs";
import { IndexQueries } from "../src/index-query.mjs";
import { MODEL_TOOLS, createMcpHandler, executeTool, startStdioServer } from "../src/mcp-server.mjs";
import { IrisVault, sha256Buffer } from "../src/vault.mjs";
import { runNode } from "./run-node.mjs";

const ui = "io.modelcontextprotocol/ui", agy = "com.google.antigravity/ui";
const cid = "antigravity.google/conversation_id";
const mimeType = "text/html;profile=mcp-app", uri = "ui://iris/app.html";
const standard = { [ui]: { mimeTypes: ["text/plain", mimeType] } };
const both = { ...standard, [agy]: { entrypoints: ["aux_pane", "global"] } };
const rpc = (id, method, params) => ({ jsonrpc: "2.0", ...(id !== undefined && { id }), method, params });
const tool = (id, name, args, conversationId) => rpc(id, "tools/call", {
  name, arguments: args, _meta: { [cid]: conversationId },
});
const init = (extensions = both, protocolVersion = "2025-11-25") => rpc(1, "initialize", {
  protocolVersion, clientInfo: { name: "test", version: "1" }, capabilities: { extensions },
});
const ready = rpc(undefined, "notifications/initialized");
const app = (name, args, conversationId) => tool("app:" + name, "iris_app_" + name, args, conversationId);
const size = obj => Buffer.byteLength(JSON.stringify(obj));

function mockExplorer(t) {
  return t.mock.method(childProcess, "spawn", () => {
    const child = new EventEmitter();
    queueMicrotask(() => { child.emit("spawn"); child.emit("exit", 0, null); });
    return child;
  });
}

function session(...args) {
  const run = createMcpHandler({ launcher: { platform: "win32" } }).handlePayload;
  const handshake = run(init(...args)).result;
  assert.equal(run(ready), null);
  const call = async (...a) => {
    const result = await run(app(...a));
    assert.equal(result.id, "app:" + a[0]);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.result.content, []);
    assert.equal(result.result.structuredContent.ok, true, JSON.stringify(result.result.structuredContent.error));
    const max = a[0] === "open" ? 512 : a[0] === "image" ? 768 * 1024 : 256 * 1024;
    assert.ok(size(result) <= max);
    return result.result.structuredContent.data;
  };
  return { run, handshake, call, tools: run(rpc(2, "tools/list")).result.tools };
}

function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-protocol-"));
  const old = { AGY_IRIS_VAULT: process.env.AGY_IRIS_VAULT, AGY_IRIS_CONFIG: process.env.AGY_IRIS_CONFIG,
    IRIS_APP_HTML: process.env.IRIS_APP_HTML };
  t.after(() => {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  process.env.AGY_IRIS_VAULT = path.join(tmp, "vault");
  process.env.AGY_IRIS_CONFIG = path.join(tmp, "config.json");
  delete process.env.IRIS_APP_HTML;
  const vault = new IrisVault();
  const ingest = (n, opts = {}) => {
    const file = path.join(tmp, "sample-" + n + ".png");
    const png = new PNG({ width: 25 + n, height: 9 });
    png.data.fill(n);
    fs.writeFileSync(file, PNG.sync.write(png));
    return vault.ingestFile(file, opts);
  };
  return { ...session(), tmp, vault, ingest };
}

test("three versions: MIME opt-in only on 2025-11-25, six model tools, legacy-only batches", async t => {
  setup(t);
  assert.deepEqual(MODEL_TOOLS.map(t => t.name), ["iris_inspect", "iris_overview", "iris_crop", "iris_note", "iris_index", "iris_sheet"]);
  assert.throws(() => executeTool("iris_app_list"), /Unknown tool/);
  assert.throws(() => executeTool("iris_app_consumption", { items: [] }), /Unknown tool/);
  assert.throws(() => executeTool("iris_app_manage", { action: "clearCache" }), /Unknown tool/);
  for (const version of ["2024-11-05", "2025-03-26", "2025-11-25"]) {
    for (const extensions of [{}, { [agy]: {} }, { [ui]: { mimeTypes: mimeType } },
      { [ui]: { mimeTypes: ["text/html"] } }, standard, both]) {
      const modern = version === "2025-11-25";
      const enabled = modern && [standard, both].includes(extensions);
      const { run, handshake, tools } = session(extensions, version);
      assert.equal(handshake.protocolVersion, version);
      assert.equal(!!handshake.capabilities.resources, enabled);
      assert.deepEqual(tools.filter(tool => !tool._meta?.ui), MODEL_TOOLS);
      assert.equal(tools.length, enabled ? 21 : 6);
      const batch = run([rpc("a", "ping"), tool("b", "iris_index", {})]);
      if (modern) assert.equal(batch.error.code, -32600);
      else {
        assert.deepEqual(batch.map(b => b.id), ["a", "b"]);
        assert.ok(Buffer.byteLength(batch[1].result.content[0].text) <= 8000);
      }
      if (!enabled) {
        for (const { name } of APP_TOOLS) assert.equal(run(tool(10, name, {})).error.code, -32602);
        for (const method of ["resources/list", "resources/read"]) assert.equal(run(rpc(3, method, { uri })).error.code, -32601);
      }
    }
  }
});

test("P0-01: locked MCP core schema accepts the complete 21-tool wire result and rejects a bare open schema", () => {
  for (const extensions of [standard, both]) {
    const { run } = session(extensions);
    const raw = JSON.parse(JSON.stringify(run(rpc("sdk", "tools/list")).result));
    assert.equal(ListToolsResultSchema.parse(raw).tools.length, 21);
    raw.tools.find(t => t.name === "iris_app_open").inputSchema = {};
    assert.equal(ListToolsResultSchema.safeParse(raw).success, false);
  }
});

test("the App list schema keeps groupBy and the epoch guard optional, without changing model tools", async t => {
  const { run, tools, ingest, call } = setup(t);
  const grouped = tools.filter(tool => Object.hasOwn(tool.inputSchema.properties, "groupBy"));
  assert.deepEqual(grouped.map(tool => tool.name), ["iris_app_list"]);
  const { properties, required, additionalProperties } = grouped[0].inputSchema;
  assert.deepEqual(Object.keys(properties).sort(), [
    "scope", "project", "client", "tag", "noteStatus", "query", "view", "nodeId", "order",
    "searchIn", "snapshotId", "refresh", "sortBy", "offset", "limit", "groupBy", "vaultEpoch",
  ].sort());
  assert.deepEqual(required, []);
  assert.equal(additionalProperties, false);
  assert.deepEqual([...properties.groupBy.enum].sort(), ["date", "none", "project", "size"]);
  assert.ok(properties.sortBy.enum.includes("project"));
  const album = { scope: "all", view: "images", groupBy: "date" };
  for (const patch of [{ groupBy: "day" }, { groupBy: null }, { scope: "conversation" },
    { nodeId: "root" }, { view: "folders" }, { sortBy: "bytes" }]) {
    assert.equal((await run(app("list", { ...album, ...patch }, "A"))).error.code, -32602);
  }
  const { sha256 } = ingest(1, { project: "2026" });
  for (const groupBy of properties.groupBy.enum) {
    const { items } = await call("list", { ...album, groupBy });
    assert.deepEqual(items.map(row => row.sha256), [sha256]);
    assert.ok(!("projects" in items[0]) && !("summary" in items[0]));
  }
  assert.deepEqual((await call("list", { scope: "all", view: "images" })).items[0].projects, ["2026"]);
});

test("entrypoints do not leak between clients, resource is exact bundled text or explicit hot override", async t => {
  const { run, call, tmp, tools } = setup(t);
  const apps = tools.filter(tool => tool._meta);
  assert.equal(apps.length, 15);
  assert.equal(new Set(apps.map(tool => tool.name)).size, 15);
  assert.equal(apps[0].name, "iris_app_open");
  assert.ok(apps.some(t => t.name === "iris_app_settings"));
  assert.deepEqual(apps.find(t => t.name === "iris_app_manage").annotations,
    { readOnlyHint: false, destructiveHint: true });
  assert.ok(apps.every(t => t.name.startsWith("iris_app_") && !/delete|edit|clear/.test(t.name)));
  for (const t of apps) assert.deepEqual(t._meta.ui.visibility, ["app"]);
  const open = apps.find(t => t.name === "iris_app_open");
  assert.deepEqual(open.inputSchema, { type: "object", properties: {}, required: [], additionalProperties: false });
  assert.deepEqual(open.annotations, { readOnlyHint: true });
  assert.equal(open._meta.ui.resourceUri, uri);
  assert.deepEqual(open._meta[agy].entrypoints, [
    { type: "aux_pane", title: "IRIS Vault", hideFloatingComposer: true }, { type: "global", title: "IRIS Vault" },
  ]);
  assert.ok(!session(standard).tools.some(t => t._meta?.[agy]));
  assert.deepEqual(await call("open", {}, "  CaseX  "), {
    version: "0.5.5", appProtocol: 1, surfaceHints: ["aux_pane", "global"], conversationId: "CaseX",
    vaultEpoch: 1, settingsRevision: 0, capabilities: { settings: true },
  });
  const [descriptor] = run(rpc(3, "resources/list")).result.resources;
  assert.equal(descriptor.uri, uri);
  assert.equal(descriptor.mimeType, mimeType);
  assert.deepEqual(descriptor._meta, { ui: { prefersBorder: false } });
  const read = uri => run(rpc(4, "resources/read", { uri }));
  const resource = read(uri).result.contents[0];
  assert.equal(resource.mimeType, mimeType);
  assert.equal(resource.text, fs.readFileSync(new URL("../assets/app.html", import.meta.url), "utf8"));
  process.env.IRIS_APP_HTML = path.join(tmp, "override.html");
  fs.writeFileSync(process.env.IRIS_APP_HTML, "<p>热更新</p>");
  assert.equal(read(uri).result.contents[0].text, "<p>热更新</p>");
  fs.writeFileSync(process.env.IRIS_APP_HTML, "changed");
  assert.equal(read(uri).result.contents[0].text, "changed");
  assert.equal(read(process.env.IRIS_APP_HTML).error.code, -32602);
  assert.equal(read(uri + "?file=other").error.code, -32602);
});

test("P2-01: open budgets only structuredContent, independent of the escaped RPC id", async t => {
  const { run } = setup(t);
  const id = '超"\\'.repeat(3000);
  const call = value => run(tool(id, "iris_app_open", {}, value));
  const available = 512 - size((await call("x")).result.structuredContent) + 1;
  const response = await call("a".repeat(available));
  assert.equal(response.id, id);
  assert.equal(size(response.result.structuredContent), 512);
  assert.equal(response.result.structuredContent.ok, true);
  const tooBig = await call("a".repeat(available + 1));
  assert.equal(tooBig.id, id);
  assert.equal(tooBig.result.structuredContent.error.code, "RESULT_TOO_LARGE");
});

test("P2-05: strict App schemas reject forged arguments and never fall back to CLI or model search", async t => {
  const { run, vault, call, ingest } = setup(t);
  const cliSearch = t.mock.method(IrisVault.prototype, "queryIndex");
  const modelSearch = t.mock.method(IndexQueries.prototype, "prepare");
  const sha256 = "a".repeat(64);
  const region = { x: 0, y: 0, w: 10, h: 10 };
  for (const { name } of APP_TOOLS) {
    for (const key of ["vaultDir", "command", "path", "conversationId"]) {
      assert.equal((await run(tool(3, name, { [key]: "forged" }))).error.code, -32602);
    }
  }
  for (const [name, args] of [
    ["open", null], ["edit", {}], ["delete", {}], ["detail", { sha256: sha256.slice(0, 12) }],
    ["reveal", { sha256: "../image.png" }], ["image", { sha256, tier: "preview", region }],
    ["image", { sha256, tier: "model", region }], ["image", { sha256, tier: "model", ruler: false }],
    ["image", { sha256, tier: "region", region: { ...region, command: "cmd" } }],
    ["image", { sha256, tier: "original", maxBytes: 524289 }], ["list", { limit: 101 }],
    ["health", { mode: "recover" }], ["logs", { limit: 201 }], ["ingest_cancel", { uploadId: ".." }],
    ["ingest_begin", { originalName: "D:\\x.png", via: "app-picker", bytes: 1 }],
  ]) assert.equal((await run(app(name, args))).error.code, -32602);
  assert.deepEqual((await call("list", { scope: "all" })).items, []);
  assert.ok(!fs.existsSync(vault.root));
  ingest(1, { conversationId: "here" });
  assert.equal((await call("list", { scope: "conversation", query: "sample" }, "here")).total, 1);
  assert.equal(cliSearch.mock.callCount(), 0);
  assert.equal(modelSearch.mock.callCount(), 0);
  // Positive control: the same session's model route must trip this spy.
  assert.equal(run(tool(4, "iris_index", { query: "sample" })).result.isError, false);
  assert.equal(modelSearch.mock.callCount(), 1);
});

test("dedicated prewarm control is gated, strict, bounded and never takes a queued read slot", async t => {
  const { vault, tools } = setup(t);
  const { handlePayload: run, closePrewarm } = createMcpHandler({ queueRead: () => assert.fail("read slot") });
  t.after(closePrewarm);
  run(init()); run(ready);
  const open = (await run(app("open", {}))).result;
  assert.deepEqual(open._meta, { "agy-iris/prewarm": 1, "agy-iris/prewarm-result": 1,
    "agy-iris/delete-gen": 0,
    "agy-iris/governance": { aliases: 1, metadata: 1, delete: 1, cacheClear: 1, historyClear: 1 } });
  assert.ok(size(open.structuredContent) <= 512 && !("vaultDir" in open.structuredContent.data));
  const spec = tools.find(t => t.name === "iris_app_prewarm");
  assert.equal(spec.name, "iris_app_prewarm");
  assert.deepEqual(spec._meta.ui.visibility, ["app"]);
  assert.equal(spec.annotations.readOnlyHint, false);
  assert.deepEqual(spec.inputSchema.required, ["vaultEpoch", "paneId", "revision", "items"]);
  assert.deepEqual(spec.inputSchema.properties.waitForResult, { type: "boolean", enum: [true] });
  assert.deepEqual(spec.inputSchema.properties.items.items.required, ["sha256", "region"]);
  assert.equal(spec.inputSchema.properties.items.items.properties.attempt.minimum, 1);
  const whole = { sha256: "a".repeat(64), region: null };
  const region = { x: 2, y: 3, w: 1900, h: 900 };
  const args = { vaultEpoch: 1, paneId: "3dcca113-0cd0-42ca-868a-2025a395187a", revision: 1,
    items: Array(4).fill([whole, { ...whole, region }]).flat() };
  for (const bad of [
    ...Object.keys(args).map(key => Object.fromEntries(Object.entries(args).filter(([k]) => k !== key))),
    ...[{ paneId: "../x" }, { vaultEpoch: 0 }, { revision: 1.5 }, { revision: 2 ** 53 },
      { items: Array(9).fill(whole) }, { vaultDir: vault.root }, { filename: "out.png" }, { conversationId: "A" },
      { maxSide: 10 }, { layout: "auto" }, { waitForResult: 1 }, { waitForResult: false },
      { waitForResult: "true" }, { attempt: 1 }].map(patch => ({ ...args, ...patch })),
    ...[0, -1, 1.5, 2 ** 53, "1", null].map(attempt => ({ ...args, items: [{ ...whole, attempt }] })),
    ...[{ sha256: whole.sha256 }, { ...whole, sha256: whole.sha256.toUpperCase() }, { ...whole, path: "x" },
      { ...whole, region: { ...region, x: -1 } }, { ...whole, region: { ...region, label: "x" } }]
      .map(item => ({ ...args, items: [item] })),
  ]) assert.equal((await run(app("prewarm", bad))).error.code, -32602);
  assert.equal((await run(tool("x".repeat(4096), spec.name, args))).error.code, -32602);
  const stale = await run(app("prewarm", { ...args, vaultEpoch: 2 }));
  assert.equal(stale.result.structuredContent.error.code, "VAULT_CHANGED");
  for (const snapshot of [args, { ...args, items: [], revision: 2 }, { ...args, items: [], revision: 3, waitForResult: true }]) {
    const { result } = await run(app("prewarm", snapshot));
    assert.deepEqual(result, { content: [], structuredContent: { ok: true, data: { accepted: true } } });
    assert.ok(size(result.structuredContent) <= 256);
  }
  assert.equal(fs.existsSync(vault.root), false);
});

test("prewarm reports positional terminal states for singles and packed images, including duplicate entries", async t => {
  const { vault, ingest } = setup(t);
  const old = process.env.AGY_IRIS_PREWARM;
  process.env.AGY_IRIS_PREWARM = "1";
  t.after(() => { if (old === undefined) delete process.env.AGY_IRIS_PREWARM; else process.env.AGY_IRIS_PREWARM = old; });
  const { handlePayload: run, closePrewarm } = createMcpHandler({ queueRead: () => assert.fail("read slot") });
  t.after(closePrewarm);
  run(init()); run(ready);
  const small = { sha256: ingest(1).sha256, region: null };
  const verified = { sha256: ingest(2).sha256, region: null };
  vault.appendNote(verified.sha256, { level: "verified-1:1", content: "private", full: true });
  const missing = { sha256: "a".repeat(64), region: null };
  const crop = { ...small, region: { x: 1, y: 1, w: 4, h: 4 }, attempt: Number.MAX_SAFE_INTEGER };
  for (const [revision, items, states] of [
    [1, [small, small], ["direct", "direct"]],
    [2, [verified, verified], ["skip", "skip"]],
    // Both whole images now share a 1:1 sheet, even with a verified note.
    [Number.MAX_SAFE_INTEGER, [small, crop, missing, verified, missing, crop, verified, small],
      ["ready", "ready", "cold", "ready", "cold", "ready", "ready", "ready"]],
  ]) {
    const request = app("prewarm", {
      vaultEpoch: 1, paneId: "3dcca113-0cd0-42ca-868a-2025a395187a", revision, waitForResult: true, items,
    });
    const { result } = await run(request);
    assert.deepEqual(result, { content: [], structuredContent: { ok: true, data: { accepted: true, revision, states } } });
    assert.ok(size(request) <= 4096);
    assert.ok(size(result.structuredContent) <= 256);
    assert.equal(CallToolResultSchema.safeParse(result).success, true);
  }
});

test("prewarm stdio request budget includes the original UTF-8 envelope and whitespace", async t => {
  const { vault } = setup(t);
  const request = JSON.stringify(app("prewarm", {
    vaultEpoch: 1, paneId: "3dcca113-0cd0-42ca-868a-2025a395187a", revision: 1, waitForResult: true,
    items: [{ sha256: "a".repeat(64), region: null, attempt: 1 }],
  }, "中文"));
  const exact = request + " ".repeat(4096 - Buffer.byteLength(request));
  const input = Readable.from([[JSON.stringify(init()), JSON.stringify(ready), exact, exact + " "].join("\n") + "\n"]);
  const output = new Writable({ write(chunk, _, done) { replies.push(JSON.parse(chunk.toString())); done(); } });
  const replies = [];
  await startStdioServer({ input, output, vaultDir: vault.root });
  assert.ok(replies.some(reply => reply.result?.structuredContent?.data.accepted));
  assert.ok(replies.some(reply => reply.error?.code === -32602));
  assert.equal(fs.existsSync(vault.root), false);
});

test("consumption validates an exact 0..8 item projection and binds the host without touching the archive", async t => {
  const { run, call, tools, vault, tmp } = setup(t);
  const schema = tools.find(t => t.name === "iris_app_consumption");
  assert.deepEqual(schema._meta, { ui: { visibility: ["app"] } });
  assert.equal(schema.annotations.readOnlyHint, true);
  assert.equal(schema.inputSchema.properties.items.maxItems, 8);
  assert.deepEqual(schema.inputSchema.properties.includeHistory, { type: "boolean" });
  assert.deepEqual(schema.inputSchema.required, ["items"]);
  const sha256 = "a".repeat(64);
  const region = { x: 0, y: 1, w: 9999, h: 4 };
  const full = { sha256, region: null };
  const roi = { sha256, region };
  for (const args of [
    {}, { items: null }, { items: {} }, { items: Array(9).fill(full) },
    ...[null, 1, "true"].map(includeHistory => ({ items: [], includeHistory })),
    { items: [], conversationId: "here" }, { items: [], vaultDir: " " }, { items: [], vaultDir: false },
    ...[null, { sha256 }, { region }, { ...full, sha256: "f".repeat(63) },
      { ...full, sha256: "q".repeat(64) }, { ...full, path: "file" },
      ...[true, "full", [], {}, { ...region, x: -1 }, { ...region, y: 1.1 }, { ...region, w: 0 },
        { ...region, h: 2 ** 53 }, { ...region, label: "forged" }].map(region => ({ sha256, region })),
    ].map(value => ({ items: [full, value] })),
  ]) assert.equal((await run(app("consumption", args, "here"))).error.code, -32602, JSON.stringify(args));
  const items = Array(4).fill([full, roi]).flat();
  for (const id of [undefined, null, "", " ", 42, "a\0b", "x".repeat(4097)]) {
    const { result } = await run(app("consumption", { items }, id));
    assert.deepEqual(result._meta, { [cid]: null });
    assert.deepEqual(result.structuredContent.data, { epoch: null, seq: 0, consumed: Array(8).fill(null) });
  }
  const baseline = await call("consumption", { items: [] }, "here");
  assert.match(baseline.epoch, /^[a-f0-9-]{36}$/);
  assert.ok(Number.isSafeInteger(baseline.seq));
  assert.deepEqual(baseline.consumed, []);
  const { result } = await run(app("consumption", { items, vaultDir: vault.root }, "  here  "));
  assert.deepEqual(result._meta, { [cid]: "here", "agy-iris/vault": sha256Buffer(vault.physicalKey) });
  assert.deepEqual(result.structuredContent.data, { ...baseline, consumed: Array(8).fill(null) });
  const bridge = createCaller({ async callServerTool({ name, arguments: args }) {
    const reply = await run(tool("wire", name, args, "here"));
    return CallToolResultSchema.parse(JSON.parse(JSON.stringify(reply.result)));
  } });
  assert.deepEqual(await bridge("consumption", { items }), {
    ...result.structuredContent.data, conversationId: "here", vaultKey: sha256Buffer(vault.physicalKey),
  });
  const other = await run(app("consumption", { items, vaultDir: path.join(tmp, "other") }, "here"));
  assert.notEqual(result._meta["agy-iris/vault"], other.result._meta["agy-iris/vault"]);
  assert.deepEqual((await call("consumption", { items: [], includeHistory: true }, "here")).history, []);
  assert.deepEqual(await call("consumption", { items: [], includeHistory: true }), { epoch: null, seq: 0, consumed: [] });
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test("history is opt-in, scoped and projected from the current read-only index without paths or missing rows", async t => {
  const { call, vault, ingest, tmp } = setup(t);
  const { sha256 } = ingest(1);
  const region = { x: 1, y: 2, w: 3, h: 4 };
  const full = { sha256, region: null }, roi = { sha256, region };
  const record = item => consumption.record(vault.physicalKey, "A", consumption.start(), [item]);
  record(full);
  record(roi);
  record({ sha256: "f".repeat(64), region: null }); // no longer in the projection

  const index = vault.loadIndexRaw(), item = index.items[sha256];
  Object.assign(item, {
    userTitle: "Renamed", aiTitle: "Caption", summary: "not for history",
    originalNames: ["first.png", "C:\\private\\second.png", "/private/third.png", "fourth.png"],
    pillNameHint: { nameKind: "name", title: "first.png", filenameTitle: true, path: vault.root },
  });
  const snapshot = JSON.stringify(index);
  fs.writeFileSync(vault.indexPath, snapshot);
  t.mock.method(IrisVault.prototype, "withLock", () => assert.fail("history must not take a writer lock"));
  t.mock.method(IrisVault.prototype, "loadNoteDoc", () => assert.fail("history must not read notes"));
  const items = [full, roi];
  const basic = await call("consumption", { items }, "A");
  assert.deepEqual(Object.keys(basic).sort(), ["consumed", "epoch", "seq"]);
  assert.deepEqual(await call("consumption", { items, includeHistory: false }, "A"), basic);
  const args = { items, includeHistory: true };
  const { history, ...poll } = await call("consumption", args, " A ");
  assert.deepEqual(poll, basic);
  assert.equal(history.length, 2);
  const expected = {
    sha256, userTitle: "Renamed", aiTitle: "Caption", originalNames: ["first.png", "second.png", "third.png"],
    pillNameHint: { nameKind: "name", title: "first.png", filenameTitle: true },
    width: 26, height: 9, format: "png", bytes: item.bytes, firstSeenAt: item.firstSeenAt, fileMtime: item.fileMtime,
    pixelOpsSupported: true, browserPreviewEligible: false,
  };
  assert.ok(history.every(row => Number.isSafeInteger(row.consumedAt)));
  assert.deepEqual(history, [
    { ...expected, region, consumedAt: history[0].consumedAt },
    { ...expected, region: null, consumedAt: history[1].consumedAt },
  ]);
  const checked = await call("consumption", { ...args, checkRecords: true }, "A");
  assert.deepEqual(checked.history, history);
  assert.equal(checked.deleteGen, 0);
  // Legacy v1 index rows without interlace must project pixelOpsSupported as null so thumbnails can probe on demand.
  delete item.interlace;
  fs.writeFileSync(vault.indexPath, JSON.stringify(index));
  const legacy = await call("consumption", { items: [], includeHistory: true }, "A");
  assert.equal(legacy.history[0].pixelOpsSupported, null);
  fs.writeFileSync(vault.indexPath, snapshot);
  assert.match(checked.recordIds[0], /^[a-f0-9]{64}$/);
  assert.equal(checked.recordIds[0], checked.recordIds[1]);
  assert.deepEqual((await call("consumption", args, "a")).history, []);
  assert.deepEqual((await call("consumption", { ...args, vaultDir: path.join(tmp, "other") }, "A")).history, []);
  assert.equal(fs.readFileSync(vault.indexPath, "utf8"), snapshot);
});

test("App history returns the latest 64 raw reads before per-image grouping", async t => {
  const { call, vault, ingest } = setup(t);
  const earlier = ingest(1).sha256, sha256 = ingest(40).sha256;
  const record = item => consumption.record(vault.physicalKey, "A", consumption.start(), [item]);
  record({ sha256 }); // just outside the window
  record({ sha256: earlier });
  for (let x = 0; x < 63; x++) record({ sha256, region: { x, y: 0, w: 1, h: 1 } });

  const { history } = await call("consumption", { items: [], includeHistory: true }, "A");
  assert.equal(history.length, 64);
  assert.deepEqual(history.slice(0, 63).map(row => row.region.x), Array.from({ length: 63 }, (_, i) => 62 - i));
  assert.equal(history.at(-1).sha256, earlier);
  assert.equal(history.at(-1).region, null);
});

test("consumption fits whole newest history rows into 256 KiB including escaped titles, id, meta and record checks", async t => {
  const { vault, run, ingest } = setup(t);
  const { sha256 } = ingest(64);
  const conversationId = '"'.repeat(4096);
  const items = Array.from({ length: 64 }, (_, x) => ({ sha256, region: { x, y: 0, w: 1, h: 1 } }));
  vault.withLock(() => appendConversationHistoryLocked(vault.root, [{
    conversationId, items: items.map((row, i) => ({ ...row, consumedAt: i })), capturedClearEpoch: 0,
  }]));
  const index = vault.loadIndexRaw();
  const poll = async title => {
    index.items[sha256].userTitle = title;
    fs.writeFileSync(vault.indexPath, JSON.stringify(index));
    const reply = await run(tool('猫"'.repeat(2000), "iris_app_consumption", {
      items: items.slice(0, 8), checkRecords: true, includeHistory: true,
    }, conversationId));
    const { ok, data, error } = reply.result.structuredContent;
    assert.equal(ok, true, JSON.stringify(error));
    assert.ok(size(reply) <= 256 * 1024 - 512);
    assert.equal(data.deleteGen, 0);
    assert.equal(data.recordIds.length, 8);
    assert.ok(data.recordIds.every(id => /^[a-f0-9]{64}$/.test(id)));
    assert.deepEqual(data.consumed, Array(8).fill(null));
    assert.ok(data.history.every((row, i) => row.userTitle === title && row.region.x === 63 - i));
    return data.history;
  };
  const rows = await poll('标题"🙂'.repeat(1000));
  assert.ok(rows.length > 0 && rows.length < 64);
  assert.deepEqual(await poll("猫".repeat(100000)), []);
  assert.equal(readConversationHistory(vault.root).conversations.get(conversationId).entries.length, 64);
});

test("App history reflects delivered reads, not a deleted record or a fresh import of identical bytes", async t => {
  const { call, vault, tmp } = setup(t);
  const file = path.join(tmp, "native.gif");
  fs.writeFileSync(file, Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"));
  const { sha256 } = vault.ingestFile(file);
  const history = async () => (await call("consumption", { items: [], includeHistory: true }, "A")).history;
  const read = tool(2, "iris_inspect", { paths: [sha256], overview: false }, "A");
  const input = Readable.from([[init(), ready, read].map(msg => JSON.stringify(msg)).join("\n") + "\n"]);
  const output = new Writable({ write(chunk, encoding, done) { done(); } });
  await startStdioServer({ input, output, vaultDir: vault.root });
  const rows = await history();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sha256, sha256);
  assert.equal(rows[0].region, null);
  assert.equal(rows[0].pillNameHint, null);
  assert.equal(rows[0].pixelOpsSupported, false);
  assert.equal(rows[0].browserPreviewEligible, true);
  assert.equal(readConversationHistory(vault.root).conversations.get("A").entries[0].sha256, sha256);
  const target = { sha256, vaultEpoch: 1, paneId: "3dcca113-0cd0-42ca-868a-2025a395187a" };
  const { confirmToken, noteRev } = await call("manage", { ...target, action: "previewDelete" });
  // A transient failure during intent cleanup gets another chance after
  // releasing the thumbnail lock, but never outside the vault lock.
  const rename = fs.renameSync, publications = [];
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === path.join(vault.root, HISTORY_FILE)) {
      const thumbs = fs.existsSync(path.join(vault.thumbsDir, ".cache.lock"));
      if (thumbs) throw Object.assign(new Error(), { code: "EIO" });
      publications.push(fs.existsSync(vault.lockPath));
    }
    return rename(from, to);
  });
  const deleted = await call("manage", { ...target, action: "confirmDelete", confirmToken, expectedRev: noteRev });
  assert.equal(deleted.deleteCommitted, true);
  assert.deepEqual(publications, [true]);
  assert.equal(readConversationHistory(vault.root).conversations.size, 0);
  assert.deepEqual(await history(), []);
  assert.equal(vault.ingestFile(file).sha256, sha256);
  assert.deepEqual(await history(), []);
});

test("conversation filtering is exact, missing scope cannot become all; detail separates sources and verification records", async t => {
  const { call, vault, ingest } = setup(t);
  const { sha256, blobPath } = ingest(1, { client: "agy", project: "Project One", tags: ["scan"], conversationId: "A" });
  ingest(2, { conversationId: "a" });
  vault.appendNote(sha256, { conversationId: "B", client: "agy", observations: [
    { level: "overview", content: "overview" },
    { level: "verified-1:1", content: "read", region: { x: 1, y: 2, w: 4, h: 5 } },
  ] });
  for (const id of [undefined, " ", 123]) {
    const result = await call("list", { scope: "conversation" }, id);
    assert.deepEqual(result.items, []);
    assert.equal(result.conversationScoped, false);
  }
  for (const id of ["  A", "B "]) {
    const page = await call("list", { scope: "conversation" }, id);
    assert.deepEqual(page.items.map(i => i.sha256), [sha256]);
    assert.equal(page.conversationScoped, true);
  }
  assert.equal((await call("list", { scope: "all", project: "one" })).total, 0);
  const filtered = await call("list", { scope: "all", project: "Project One", client: "AGY", tag: "SCAN",
    noteStatus: "verified-1:1", query: "sample-1", sortBy: "fileMtime" });
  assert.equal(filtered.total, 1);
  const first = await call("list", { scope: "all", limit: 1 });
  const second = await call("list", { scope: "all", limit: 1, offset: first.nextOffset });
  assert.equal(first.total, 2);
  assert.equal(second.nextOffset, null);
  assert.notEqual(first.items[0].sha256, second.items[0].sha256);
  const detail = await call("detail", { sha256, obsOffset: 1, obsLimit: 1 });
  assert.equal(detail.blobPath, blobPath);
  assert.equal(detail.blobUri, pathToFileURL(blobPath).href);
  assert.equal(detail.image.width, 26);
  assert.equal(detail.nativePreviewEligible, false);
  assert.deepEqual(detail.sources.map(s => s.conversationId), ["A"]);
  assert.deepEqual(detail.verificationConversationIds, ["B"]);
  assert.equal(detail.obsTotal, 2);
  const [{ nodeId, ...observation }] = detail.observations;
  assert.match(nodeId, /^[A-Za-z0-9_-]{24}$/);
  assert.deepEqual([observation], vault.loadNoteDoc(sha256).observations.slice(1));
});

test("cold detail issues trusted whole-conversation nodes without enumerating the catalog", async t => {
  const { call, vault, ingest } = setup(t);
  const { sha256 } = ingest(1, { project: "East", conversationId: "thread" });
  const other = ingest(2, { project: "West", conversationId: "thread" });
  const separate = ingest(3, { conversationId: "review" });
  vault.appendNote(sha256, { conversationId: "thread", level: "overview", content: "normal" });
  vault.appendNote(sha256, { conversationId: "review", level: "overview", content: "长".repeat(100000) });
  const note = vault.loadNoteDoc(sha256), forged = "x".repeat(24);
  note.unlinkedNodeId = forged;
  for (const row of [...note.sources, ...note.observations]) Object.assign(row, { alias: "forged", nodeId: forged });
  vault.saveNoteDoc(note);
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  const first = await call("detail", { sha256 });
  assert.deepEqual(reads.mock.calls.map(c => c.arguments[0]), [sha256]);
  reads.mock.restore();
  assert.ok(!("unlinkedNodeId" in first));
  assert.equal(first.nextObsOffset, 1);
  const tail = await call("detail", { sha256, obsOffset: first.nextObsOffset });
  const [source] = first.sources, [normal] = first.observations, [compact] = tail.observations;
  for (const row of [source, normal, compact]) {
    assert.ok(!("alias" in row));
    assert.match(row.nodeId, /^[A-Za-z0-9_-]{24}$/);
    assert.notEqual(row.nodeId, forged);
  }
  assert.equal(source.nodeId, normal.nodeId);
  assert.equal(compact.truncated, true);
  assert.equal(compact.conversationId, "review");
  const members = async nodeId => (await call("list", { scope: "all", nodeId })).items.map(row => row.sha256).sort();
  assert.deepEqual(await members(source.nodeId), [sha256, other.sha256].sort());
  assert.deepEqual(await members(compact.nodeId), [sha256, separate.sha256].sort());
  assert.deepEqual(vault.loadNoteDoc(sha256), note);
});

test("detail unlinked nodes select root or the first project only when the full record has no links", async t => {
  const { call, vault, ingest } = setup(t);
  const root = ingest(1), project = ingest(2, { project: "Z" });
  vault.updateMeta(project.sha256, { project: "A" });
  ingest(3, { project: "A" });
  const note = vault.loadNoteDoc(root.sha256);
  Object.assign(note.sources[0], { conversationId: "   ", alias: "forged", nodeId: "x".repeat(24) });
  vault.saveNoteDoc(note);
  for (const [item, kinds] of [[root, ["root", "unlinked"]], [project, ["root", "project", "unlinked"]]]) {
    const detail = await call("detail", { sha256: item.sha256 });
    assert.ok(!("nodeId" in detail.sources[0]) && !("alias" in detail.sources[0]));
    assert.match(detail.unlinkedNodeId, /^[A-Za-z0-9_-]{24}$/);
    const page = await call("list", { scope: "all", nodeId: detail.unlinkedNodeId });
    assert.deepEqual(page.items.map(row => row.sha256), [item.sha256]);
    assert.deepEqual(page.breadcrumbs.map(node => node.kind), kinds);
    if (item === project) assert.equal(page.breadcrumbs[1].name, "Z");
  }
  note.sources.push({ ...note.sources[0], path: "x".repeat(100000), conversationId: "hidden" });
  vault.saveNoteDoc(note);
  const hidden = await call("detail", { sha256: root.sha256 });
  assert.equal(hidden.omitted.sources, 1);
  assert.ok(!("unlinkedNodeId" in hidden));
  vault.appendNote(project.sha256, { level: "overview", content: "first" });
  vault.appendNote(project.sha256, { level: "overview", content: "next", conversationId: "x".repeat(300000) });
  const page = await call("detail", { sha256: project.sha256, obsLimit: 1 });
  assert.ok(!("unlinkedNodeId" in page));
  assert.ok(!("nodeId" in page.observations[0]));
  const tail = await call("detail", { sha256: project.sha256, obsOffset: page.nextObsOffset });
  const [compact] = tail.observations;
  assert.equal(compact.truncated, true);
  assert.ok(!("conversationId" in compact));
  assert.match(compact.nodeId, /^[A-Za-z0-9_-]{24}$/);
  assert.equal((await call("list", { scope: "all", nodeId: compact.nodeId })).items[0].sha256, project.sha256);
});

test("detail budgets navigation IDs before fitting the 96 KiB source array and 256 KiB wire page", async t => {
  const { call, vault, ingest } = setup(t);
  const { sha256 } = ingest(1, { conversationId: "first" });
  const note = vault.loadNoteDoc(sha256);
  const source = { ...note.sources[0], path: "" };
  source.path = "x".repeat(96 * 1024 - size([{ ...source, nodeId: "x".repeat(24) }]));
  note.sources = [source, { ...source, path: "", conversationId: "omitted" }];
  note.observations = Array.from({ length: 100 }, (_, i) => ({
    id: String(i), conversationId: "thread-" + i, recordedAt: source.recordedAt, client: "agy",
    level: "overview", text: "字".repeat(500),
  }));
  vault.saveNoteDoc(note);
  const first = await call("detail", { sha256, obsLimit: 100 });
  assert.equal(size(first.sources), 96 * 1024);
  assert.equal(first.omitted.sources, 1);
  assert.ok(first.nextObsOffset > 0 && first.nextObsOffset < 100);
  const tail = await call("detail", { sha256, obsOffset: first.nextObsOffset });
  const rows = [...first.observations, ...tail.observations];
  assert.deepEqual(rows.map(row => row.id), note.observations.map(row => row.id));
  for (const row of rows) assert.match(row.nodeId, /^[A-Za-z0-9_-]{24}$/);
});

test("stdio cancels running and queued App lists without aborting another subscriber or dropping ping", async t => {
  const { ingest } = setup(t);
  ingest(2, { conversationId: "here" });
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  const list = id => tool(id, "iris_app_list", { scope: "all", view: "folders" }, "here");
  const cancel = requestId => rpc(undefined, "notifications/cancelled", { requestId });
  const batch = [init(), ready, ...[7, "7", 8, 9, 10].map(list), ...[10, 9, 8, 7].map(cancel), rpc("live", "ping")];
  const replies = [];
  await startStdioServer({
    input: Readable.from([batch.map(m => JSON.stringify(m)).join("\n") + "\n"]),
    output: new Writable({ write(chunk, _, done) { replies.push(JSON.parse(chunk)); done(); } }),
  });
  assert.deepEqual(replies.map(row => row.id), [1, "live", "7"]);
  assert.equal(replies.at(-1).result.structuredContent.data.items[0].current, true);
  assert.equal(reads.mock.callCount(), 1);
});

test("P2-02: bad sort dates never block App reads, always sort last, and stay invalid for ordinary vault validation", async t => {
  const { call, ingest, vault } = setup(t);
  const launch = mockExplorer(t);
  const healthy = ingest(7, { conversationId: "A", project: "good" });
  const damaged = ingest(8, { conversationId: "A", project: "bad" });
  const index = vault.loadIndexRaw();
  const bad = index.items[damaged.sha256];
  const target = { sha256: healthy.sha256 };
  for (const value of ["bad", 42, { date: "2026-01-01" }]) {
    Object.assign(bad, { firstSeenAt: value, lastSeenAt: value, fileMtime: value });
    const raw = JSON.stringify(index);
    fs.writeFileSync(vault.indexPath, raw);
    assert.throws(() => vault.loadIndexRaw(), /Corrupt index/);
    assert.throws(() => vault.loadIndexRaw({ forQuery: true }), /Corrupt index/);
    for (const order of ["asc", "desc"]) {
      for (const sortBy of ["firstSeenAt", "lastSeenAt", "fileMtime"]) {
        const { items } = await call("list", { scope: "all", sortBy, order });
        assert.deepEqual(items.map(i => i.sha256), [healthy.sha256, damaged.sha256]);
        assert.equal(items[1][sortBy], null);
      }
      const folders = await call("list", { scope: "all", view: "folders", sortBy: "activity", order });
      assert.deepEqual(folders.items.map(i => i.name), ["good", "bad"]);
      assert.equal(folders.items[1].activity, null);
    }
    assert.equal((await call("detail", target)).blobPath, healthy.blobPath);
    const original = await call("image", { ...target, tier: "original" });
    assert.deepEqual(Buffer.from(original.base64, "base64"), fs.readFileSync(healthy.blobPath));
    assert.equal((await call("reveal", target)).revealed, true);
    assert.deepEqual(launch.mock.calls.at(-1).arguments[1], ["/select," + healthy.blobPath]);
    assert.equal(fs.readFileSync(vault.indexPath, "utf8"), raw);
  }

  const note = vault.loadNoteDoc(damaged.sha256);
  note.firstSeenAt = 42;
  note.lastSeenAt = "bad";
  note.image.fileMtime = false;
  const noteFile = vault.absPath(bad.noteRelPath);
  fs.writeFileSync(noteFile, JSON.stringify(note));
  assert.throws(() => vault.loadNoteDoc(damaged.sha256), /timestamps/);
  const detail = await call("detail", { sha256: damaged.sha256 });
  assert.deepEqual([detail.firstSeenAt, detail.lastSeenAt, detail.image.fileMtime], [null, null, null]);
  const page = await call("list", { refresh: true }, "A");
  assert.equal(page.total, 2);
  assert.equal(page.unresolvedCount, 0);
  assert.equal(fs.readFileSync(noteFile, "utf8"), JSON.stringify(note));
});

test("P2-02: App date tolerance cannot hide invalid digests, paths, headers or counters", async t => {
  const { run, ingest, vault } = setup(t);
  const launch = mockExplorer(t);
  const { sha256 } = ingest(2);
  const index = vault.loadIndexRaw(), original = index.items[sha256];
  for (const corruption of [{ sha256: "f".repeat(64) }, { blobRelPath: "../outside" }, { noteRelPath: "other.json" },
    { exifOrientation: 9 }, { interlace: 3 }, { width: 0 }, { seenCount: null }]) {
    index.items[sha256] = { ...original, firstSeenAt: 42, ...corruption };
    fs.writeFileSync(vault.indexPath, JSON.stringify(index));
    for (const [name, args] of [["list", { scope: "all" }], ["detail", { sha256 }], ["reveal", { sha256 }],
      ["image", { sha256, tier: "original" }]]) {
      assert.equal((await run(app(name, args))).result.isError, true, name + JSON.stringify(corruption));
    }
  }
  assert.equal(launch.mock.callCount(), 0);
});

test("P1-02 / P2-02: detail rejects contradictory note headers and invalid provenance even with malformed sort dates", async t => {
  const { run, call, ingest, vault } = setup(t);
  const { sha256 } = ingest(3);
  const file = vault.absPath(vault.noteRelPath(sha256));
  const note = vault.loadNoteDoc(sha256);
  note.firstSeenAt = 42;
  const corrupt = async () => {
    fs.writeFileSync(file, JSON.stringify(note));
    assert.equal((await run(app("detail", { sha256 }))).result.isError, true);
  };
  note.image.interlace = 1;
  await corrupt();
  delete note.image.interlace;
  fs.writeFileSync(file, JSON.stringify(note));
  assert.equal((await call("detail", { sha256 })).image.interlace, 0);
  note.sources[0].recordedAt = 42;
  await corrupt();
});

test("App list and detail agree on thumbnail decoding and browser preview eligibility", async t => {
  const { call, vault, tmp, ingest } = setup(t);
  ingest(3);
  const gif = path.join(tmp, "fallback.gif");
  fs.writeFileSync(gif, Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"));
  vault.ingestFile(gif);
  const page = await call("list", { scope: "all", limit: 48 });
  assert.equal(page.total, 2);
  for (const item of page.items) {
    const detail = await call("detail", { sha256: item.sha256 });
    assert.equal(item.pixelOpsSupported, item.format === "png");
    assert.equal(item.browserPreviewEligible, item.format === "gif");
    assert.equal(detail.browserPreviewEligible, item.browserPreviewEligible);
    assert.equal(detail.nativePreviewEligible, item.browserPreviewEligible);
    assert.equal(detail.pixelOpsSupported, item.pixelOpsSupported);
  }
});

test("the App model tier reuses exactly iris_overview's default PNG, not the model's path or write route", async t => {
  const { tools, call, run, tmp, vault } = setup(t);
  const spec = tools.find(t => t.name === "iris_app_image");
  assert.deepEqual(spec.inputSchema.properties.tier.enum, ["thumb", "preview", "original", "region", "model"]);
  assert.equal(spec.annotations.readOnlyHint, true);
  // Exceed the 2000 px direct limit but stay below the 2:1 auto-fold threshold.
  const file = path.join(tmp, "single.png");
  const png = new PNG({ width: 2048, height: 1080 });
  png.data.fill(128);
  fs.writeFileSync(file, PNG.sync.write(png));
  const { sha256 } = vault.ingestFile(file);
  const args = { sha256, tier: "model" };
  const first = await call("image", args, "A");
  assert.equal(first.modelView.strategy, "single");
  assert.equal(first.modelView.ruler, true);
  assert.equal(first.modelView.cached, false);
  assert.equal(first.eof, true);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  assert.deepEqual((await call("consumption", { items: [], includeHistory: true }, "A")).history, []);
  const model = await run(tool("overview", "iris_overview", { ref: sha256 }));
  const { outputPath } = JSON.parse(model.result.content[0].text);
  assert.deepEqual(Buffer.from(first.base64, "base64"), fs.readFileSync(path.resolve(vault.root, outputPath)));
  const cached = await call("image", args, "A");
  assert.deepEqual(cached, { ...first, modelView: { ...first.modelView, cached: true } });
  assert.doesNotMatch(JSON.stringify(cached), /outputPath|blobPath|cropsDir|artifact|_ov_/);
});

test("P2-10: actual legacy Adam7 worker probe → router → gallery → native bytes, with no index rewrite", async t => {
  const { call, run, vault, tmp } = setup(t);
  const file = path.join(tmp, "adam7.png");
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAFoEvQfAAAACklEQVR4AWMAAQAABQABNtCI3QAAAABJRU5ErkJggg==", "base64");
  fs.writeFileSync(file, bytes);
  const { sha256 } = vault.ingestFile(file);
  const old = vault.loadIndexRaw();
  delete old.items[sha256].interlace;
  const original = JSON.stringify(old);
  fs.writeFileSync(vault.indexPath, original);
  const [item] = (await call("list", { scope: "all" })).items;
  assert.equal(item.pixelOpsSupported, null);
  assert.equal(item.browserPreviewEligible, false);
  const requests = [];
  const client = createCaller({ async callServerTool(params) {
    requests.push(params.arguments.tier);
    const { result } = await run(rpc(12, "tools/call", params));
    if (requests.length === 1) {
      const error = result.structuredContent.error;
      assert.equal(error.code, "IMAGE_UNSUPPORTED");
      assert.equal(error.browserPreviewEligible, true);
      assert.equal(error.sha256, sha256);
      assert.equal(error.mimeType, "image/png");
      assert.equal(error.bytes, bytes.length);
    }
    return result;
  } });
  const thumbs = createThumbnails((args, signal) => readImage(client, args, signal));
  t.after(() => thumbs.clear());
  const data = await new Promise((resolve, reject) => thumbs.observe({
    item, tier: previewTier(item), show: resolve, failed: () => reject(new Error("Fallback failed")),
  }, true));
  assert.deepEqual(Buffer.from(await data.blob.arrayBuffer()), bytes);
  assert.deepEqual(requests, ["thumb", "original"]);
  assert.equal(fs.readFileSync(vault.indexPath, "utf8"), original);
});

test("bounded App pages preserve progress through oversized metadata and observation rows", async t => {
  const { call, vault, ingest } = setup(t);
  const { sha256 } = ingest(3);
  vault.appendNote(sha256, { level: "overview", content: "长文本🙂".repeat(50000) });
  vault.appendNote(sha256, { level: "overview", content: "tail" });
  const first = await call("detail", { sha256 });
  assert.ok(first.observations[0].truncated);
  const second = await call("detail", { sha256, obsOffset: 1 });
  assert.equal(second.observations[0].text, "tail");
  vault.updateMeta(sha256, { tags: ["标".repeat(120000)] });
  const list = await call("list", { scope: "all" });
  assert.equal(list.items[0].sha256, sha256);
  assert.ok(list.items[0].truncated);
  const detail = await call("detail", { sha256, obsOffset: 1 });
  assert.equal(detail.omitted.tags, 1);
  assert.equal(detail.observations[0].text, "tail");
});

test("MCP chunk wire format, cross-conversation commit, retained receipt and Base64 response budget", async t => {
  const { call, vault } = setup(t);
  const body = PNG.sync.write({ width: 450, height: 320, data: randomBytes(450 * 320 * 4) });
  const expectedSha256 = sha256Buffer(body);
  const begin = await call("ingest_begin", { originalName: "photo.png", bytes: body.length, via: "app-drop" }, " start ");
  const { uploadId, chunkBytes } = begin;
  assert.equal(chunkBytes, 524288);
  assert.equal((await call("health", {})).activeUploads, 1);
  for (let offset = 0; offset < body.length; offset += chunkBytes) {
    const chunk = body.subarray(offset, offset + chunkBytes);
    const args = { uploadId, offset, chunkSha256: sha256Buffer(chunk), base64: chunk.toString("base64") };
    assert.deepEqual(await call("ingest_chunk", args), await call("ingest_chunk", args));
  }
  const commit = await call("ingest_commit", { uploadId, expectedSha256 }, "end");
  assert.equal(commit.attachAllowed, false);
  assert.equal(commit.reason, "CONVERSATION_CHANGED");
  assert.equal(commit.beginConversationId, "start");
  const { sha256, attachAllowed } = await call("ingest_commit", { uploadId }, "start");
  assert.equal(sha256, expectedSha256);
  assert.ok(attachAllowed);
  const detail = await call("detail", { sha256 });
  assert.equal(detail.seenCount, 1);
  assert.equal(detail.sources[0].conversationId, "start");
  assert.equal(detail.sources[0].path, null);
  assert.equal(detail.uploadCommits, undefined);
  assert.equal(vault.readNote(sha256).note.uploadCommits, undefined);
  assert.doesNotMatch(JSON.stringify(vault.loadNoteDoc(sha256)), /\.uploads|payload\.part/);
  const first = await call("image", { sha256, tier: "original" });
  const second = await call("image", { sha256, tier: "original", offset: first.nextOffset });
  assert.equal(first.bytes, 524288);
  assert.equal(second.eof, true);
  assert.deepEqual(Buffer.concat([first, second].map(r => Buffer.from(r.base64, "base64"))), body);
  const logs = await call("logs", {});
  assert.ok(logs.items.some(l => l.event === "ingest.commit"));
  assert.ok(!JSON.stringify(logs).includes(uploadId));
});

async function staged(call, lastModified = 0, originalName = "original.png") {
  const bytes = PNG.sync.write(new PNG({ width: 45, height: 32 }));
  const sha256 = sha256Buffer(bytes);
  const { uploadId } = await call("ingest_begin", {
    bytes: bytes.length, originalName, via: "app-drop", lastModified,
  }, " host-bound ");
  await call("ingest_chunk", { uploadId, offset: 0, chunkSha256: sha256, base64: bytes.toString("base64") });
  return { uploadId, sha256 };
}

test("App-only hints unify duplicate uploads and compact selections without changing v1, iris_index or logs", async t => {
  const { call, run, vault } = setup(t);
  const names = ["Screenshot 2026-12-25 183015.png", "image.png"];
  async function upload(name) {
    const { uploadId } = await staged(call, 0, name);
    return call("ingest_commit", { uploadId }, "host-bound");
  }
  const { sha256 } = await upload(names[0]);
  const first = await call("detail", { sha256 });
  assert.equal((await upload(names[1])).sha256, sha256);
  const notePath = vault.absPath(vault.noteRelPath(sha256));
  const note = fs.readFileSync(notePath), index = fs.readFileSync(vault.indexPath);
  const detail = await call("detail", { sha256 });
  assert.deepEqual(detail.originalNames, names);
  assert.equal(first.firstSeenAt, detail.firstSeenAt);
  const row = (await call("list", { scope: "all", groupBy: "none" })).items[0];
  assert.deepEqual(row.pillNameHint, { nameKind: "screenshot", title: names[0] });
  assert.ok(!("originalNames" in row));
  assert.equal(row.seenCount, 2);
  assert.match(imageTitle(row), /^截图 \d\d-\d\d \d\d:\d\d:\d\d$/);
  for (const item of [first, detail, { ...detail, originalName: names[1] }, row]) {
    assert.equal(imageTitle(item), imageTitle(row));
    assert.equal(makePill(item).label, "🖼 " + imageTitle(row) + " · 45×32");
  }
  const model = run(tool("model", "iris_index", { fields: ["title", "originalNames"] })).result.content[0].text;
  const [raw] = JSON.parse(model).items;
  assert.equal(raw.title, names[0]);
  assert.deepEqual(raw.originalNames, names);
  assert.doesNotMatch(model, /pillNameHint|filenameTitle|labelTimeMs|截图/);
  assert.deepEqual(fs.readFileSync(notePath), note);
  assert.deepEqual(fs.readFileSync(vault.indexPath), index);
  assert.doesNotMatch(JSON.stringify(await call("logs", {})), /Screenshot|image\.png|pillNameHint|filenameTitle|labelTimeMs|截图/);

  vault.updateMeta(sha256, { userTitle: "image.png", allowOverwriteUserTitle: true, tags: ["x".repeat(270000)] });
  const manual = (await call("list", { scope: "all" })).items[0];
  assert.equal(manual.truncated, true);
  assert.equal(manual.seenCount, 2);
  assert.deepEqual(manual.pillNameHint, { title: "image.png", nameKind: "name" });
  assert.equal(imageTitle(manual), "image.png");
  assert.equal(makePill(manual).label, "🖼 image.png");
});

test("a bounded detail keeps the meaningful name beyond an omitted originalNames tail", async t => {
  const { ingest, call, vault } = setup(t);
  const { sha256 } = ingest(2);
  const file = vault.absPath(vault.noteRelPath(sha256)), note = vault.loadNoteDoc(sha256);
  note.originalNames = ["image.png", ...Array.from({ length: 18000 }, (_, i) => "image_" + i + ".png"), "receipt.png"];
  fs.writeFileSync(file, JSON.stringify(note));
  const detail = await call("detail", { sha256 });
  assert.ok(detail.omitted.originalNames > 0);
  assert.equal(detail.originalNames[0], "image.png");
  assert.equal(detail.originalNames.includes("receipt.png"), false);
  assert.deepEqual(detail.pillNameHint, { nameKind: "name", title: "receipt.png", filenameTitle: true });
  assert.equal(imageTitle(detail), "receipt");
  assert.equal(makePill(detail).label, "🖼 receipt.png");
  for (const field of ["userTitle", "aiTitle"]) {
    note[field] = "receipt.png";
    fs.writeFileSync(file, JSON.stringify(note));
    const literal = await call("detail", { sha256 });
    assert.deepEqual(literal.pillNameHint, { nameKind: "name", title: "receipt.png" });
    assert.equal(imageTitle(literal), "receipt.png");
    note[field] = "";
  }
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /filenameTitle|pillNameHint/);
});

test("G02 / P1-F01: consecutive session replacements fail at completion and reclaim, preserving CAS facts on the wire", async t => {
  const { call, run, vault } = setup(t);
  const { uploadId, sha256 } = await staged(call);
  const session = path.join(vault.uploadsDir, uploadId, "session.json");
  const rename = fs.renameSync;
  const failures = [];
  const edit = t.mock.method(IrisVault.prototype, "edit");
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === session && failures.length < 2) {
      const state = JSON.parse(fs.readFileSync(from, "utf8")).state;
      // Arm at the first completed write, then fail *any* next replacement.
      if (failures.length || state === "completed") {
        failures.push(state);
        throw Object.assign(new Error("private IO error"), { code: "EIO" });
      }
    }
    rename(from, to);
  });
  const args = { uploadId, expectedSha256: sha256 };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const { result } = await run(app("ingest_commit", args, "host-bound"));
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent.error, {
      code: "UPLOAD_RECEIPT_FAILED", sha256, blobPublished: true, archiveCommitted: true,
      noteCommitted: true, indexUpdated: true, retryable: true,
    });
    assert.equal(failures.length, attempt);
    assert.equal(vault.loadNoteDoc(sha256).seenCount, 1);
  }
  assert.deepEqual(failures, ["completed", "committing"]);
  const receipt = await call("ingest_commit", args, "host-bound");
  assert.equal(edit.mock.callCount(), 1);
  assert.equal(receipt.seenCount, 1);
  assert.equal(receipt.attachAllowed, true);
  assert.equal(vault.loadNoteDoc(sha256).seenCount, 1);
  assert.equal((await call("health", {})).reservedBytes, 0);
});

test("P1-F02: committed note plus failed vault unlock and receipt write forbids retry on the App wire", async t => {
  const { call, run, vault } = setup(t);
  const { uploadId, sha256 } = await staged(call);
  const session = path.join(vault.uploadsDir, uploadId, "session.json");
  const { rmdirSync, renameSync } = fs;
  t.mock.method(fs, "rmdirSync", (dir, ...args) => {
    if (dir === vault.lockPath) throw Object.assign(new Error("unlock failed"), { code: "EIO" });
    return rmdirSync(dir, ...args);
  });
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === session && JSON.parse(fs.readFileSync(from, "utf8")).state === "completed") {
      throw Object.assign(new Error("receipt failed"), { code: "EIO" });
    }
    return renameSync(from, to);
  });
  const { result } = await run(app("ingest_commit", { uploadId }, "host-bound"));
  assert.equal(result.isError, true);
  const error = result.structuredContent.error;
  assert.deepEqual(error, {
    code: "UPLOAD_RECEIPT_FAILED", sha256, blobPublished: true, archiveCommitted: true,
    noteCommitted: true, indexUpdated: true, lockReleased: false,
    lockRecovery: "offline-lock-recovery", retryable: false, receiptCheckable: false,
  });
  assert.ok(fs.existsSync(vault.lockPath));
  assert.equal(vault.loadNoteDoc(sha256).seenCount, 1);
  assert.equal(JSON.parse(fs.readFileSync(session, "utf8")).state, "committing");
});

test("P2-R01: twelve pre-governance tools without a request cap round-trip long ids without masking receipts", async t => {
  const { run } = setup(t);
  const seen = new Set();
  const idPrefix = '长"\\'.repeat(1600);
  const invoke = async (name, args, large = false) => {
    const id = idPrefix.repeat(large ? 40 : 1) + name + seen.size;
    const reply = await run(tool(id, "iris_app_" + name, args, "A"));
    assert.equal(reply.id, id);
    assert.equal(reply.result.structuredContent.ok, true, name);
    seen.add(name);
    return reply.result.structuredContent.data;
  };
  const body = PNG.sync.write(new PNG({ width: 7, height: 9 }));
  const sha256 = sha256Buffer(body);
  const meta = { originalName: "wire.png", bytes: body.length, via: "app-drop" };
  const { uploadId } = await invoke("ingest_begin", meta, true);
  await invoke("ingest_chunk", { uploadId, offset: 0, chunkSha256: sha256, base64: body.toString("base64") });
  assert.equal((await invoke("ingest_commit", { uploadId }, true)).sha256, sha256);
  const other = await invoke("ingest_begin", meta);
  await invoke("ingest_cancel", { uploadId: other.uploadId });
  await invoke("list", { scope: "all" });
  await invoke("detail", { sha256 });
  await invoke("image", { sha256, tier: "original" });
  await invoke("consumption", { items: [{ sha256, region: null }] });
  mockExplorer(t);
  await invoke("reveal", { sha256 });
  await invoke("health", {});
  await invoke("logs", {});
  await invoke("settings", { action: "get" });
  assert.equal(seen.size, 12);
});

test("P2-R05: 100 image requests do not block ping/open or cancellation; queued jobs never reach the worker", async t => {
  const { ingest } = setup(t);
  const { sha256 } = ingest(7);
  const jobs = [], replies = [];
  let release;
  const post = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, "postMessage", function(job) {
    jobs.push(job.tier);
    if (jobs.length === 1) release = () => post.call(this, job);
    else post.call(this, job);
  });
  // Hold the first real cold request, leaving one survivor inside the
  // decoder queue and the majority of the requests in the outer queue.
  const ids = [0, "0", ...Array.from({ length: 98 }, (_, i) => i + 10)];
  const image = id => tool(id, "iris_app_image", id === "0"
    ? { sha256, tier: "region", region: { x: 1, y: 2, w: 3, h: 4 } } : { sha256, tier: "preview" });
  const cancel = requestId => rpc(undefined, "notifications/cancelled", { requestId });
  const messages = [init(), ready, ...ids.map(image), rpc("live", "ping"), app("open", {}),
    ...ids.filter(id => id !== "0").map(cancel), cancel("not-in-flight")];
  const input = Readable.from([messages.map(m => JSON.stringify(m)).join("\n") + "\n"]);
  const output = new Writable({
    write(chunk, encoding, done) { replies.push(JSON.parse(chunk)); done(); },
  });
  const done = startStdioServer({ input, output });
  try {
    await yieldTurn();
    assert.deepEqual(jobs, ["preview"]);
    assert.deepEqual(replies.map(r => r.id), [1, "live", "app:open"]);
    assert.equal(replies.at(-1).result.structuredContent.ok, true);
  } finally {
    release?.();
    await done;
  }
  assert.deepEqual(jobs, ["preview", "region"]);
  assert.deepEqual(replies.map(r => r.id), [1, "live", "app:open", "0"]);
  assert.deepEqual(replies.at(-1).result.structuredContent.data.renderedSize, { width: 3, height: 4 });
});

test("P2-R05: cancellation is session-local and never consumes a later reuse of the same RPC id", async t => {
  const { ingest, run } = setup(t);
  const { sha256 } = ingest(4);
  const peer = session();
  const request = tool("image", "iris_app_image", { sha256, tier: "thumb" });
  const first = run(request);
  const other = peer.run(request);
  assert.equal(run(rpc(undefined, "notifications/cancelled", { requestId: "image" })), null);
  const reused = run(request);
  assert.equal(await first, null);
  for (const r of await Promise.all([other, reused])) {
    assert.equal(r.id, "image");
    assert.equal(r.result.structuredContent.ok, true);
  }
});

test("P1-04: a published CAS blob and failed note plus failed lock release survive App error projection", async t => {
  const { run, call, vault } = setup(t);
  const { uploadId, sha256 } = await staged(call);
  t.mock.method(IrisVault.prototype, "saveNoteDoc", () => { throw new Error("private note error"); });
  const rmdir = fs.rmdirSync;
  t.mock.method(fs, "rmdirSync", (file, ...args) => {
    if (file === vault.lockPath) throw new Error("private lock error");
    return rmdir(file, ...args);
  });
  const { result } = await run(app("ingest_commit", { uploadId }, "host-bound"));
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent.error, {
    code: "NOTE_COMMIT_FAILED", sha256, blobPublished: true, noteCommitted: false, pendingRecovery: true,
    lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false,
  });
  assert.doesNotMatch(JSON.stringify(result), /private|stack|uploadId/);
  assert.equal(vault.pendingFiles().length, 1);
});

test("P1-04: committed App receipt and replay preserve both projection and lock recovery instructions", async t => {
  const { call, vault } = setup(t);
  const { uploadId, sha256 } = await staged(call);
  t.mock.method(IrisVault.prototype, "saveIndex", () => { throw new Error("private index error"); });
  const rmdir = fs.rmdirSync;
  t.mock.method(fs, "rmdirSync", (file, ...args) => {
    if (file === vault.lockPath) throw new Error("private lock error");
    return rmdir(file, ...args);
  });
  const data = await call("ingest_commit", { uploadId }, "host-bound");
  for (const [key, expected] of Object.entries({
    sha256, beginConversationId: "host-bound", noteCommitted: true, archiveCommitted: true, blobPublished: true,
    indexUpdated: false, recovery: "rebuild-index", pendingRecovery: true, lockReleased: false,
    lockRecovery: "offline-lock-recovery", retryable: false,
  })) assert.equal(data[key], expected, key);
  const { blobPath, ...sanitized } = data;
  assert.ok(blobPath.startsWith(vault.blobsDir + path.sep));
  assert.doesNotMatch(JSON.stringify(sanitized), /private|indexError|lockError|uploadId/);
  assert.deepEqual(await call("ingest_commit", { uploadId }, "host-bound"), data);
  assert.equal(vault.loadNoteDoc(sha256).seenCount, 1);
});

test("Health wire summary uses one crop scan for bytes and slots, and never reports an unsafe cache as empty", async t => {
  const { vault, call, tmp } = setup(t);
  const empty = { used: 0, limit: vault.maxCrops, protected: 0, graceMs: 5000 };
  assert.deepEqual((await call("health", {})).cropSlots, empty);
  vault.ensureLayout();
  const base = path.join(vault.cropsDir, "b".repeat(64));
  const cold = base + "_ov_v3_1.png", hot = base + "_c_v4_0_0_2x2.png";
  fs.writeFileSync(cold, "old");
  fs.utimesSync(cold, 0, 0);
  fs.writeFileSync(cold + ".sha256", "bad");
  fs.writeFileSync(hot, "hot");
  fs.writeFileSync(hot + ".tmp", "tmp");
  fs.mkdirSync(base + "_ov_v4_dir.png");
  const scan = t.mock.method(fs, "readdirSync");
  const summary = await call("health", { mode: "summary" });
  scan.mock.restore();
  assert.equal(scan.mock.calls.filter(c => c.arguments[0] === vault.cropsDir).length, 1);
  assert.equal(summary.cropsBytes, 12);
  assert.deepEqual(summary.cropSlots, { ...empty, used: 2, protected: 1 });
  assert.ok(!summary.warnings.includes("CROPS_UNAVAILABLE"));
  fs.renameSync(vault.cropsDir, path.join(tmp, "saved"));
  fs.writeFileSync(vault.cropsDir, "not a directory");
  const unknown = await call("health", {});
  assert.equal(unknown.cropSlots, null);
  assert.equal(unknown.cropsBytes, null);
  assert.ok(unknown.warnings.includes("CROPS_UNAVAILABLE"));
});

test("App verify rejects locks and mutations across the yield and after the raw audit", async t => {
  const { vault, run, call, ingest } = setup(t);
  const { sha256, blobPath } = ingest(3);
  const note = vault.absPath(vault.noteRelPath(sha256));
  const intent = path.join(vault.pendingDir, sha256 + ".json");
  const verify = () => run(app("health", { mode: "verify" }));
  const busy = async frame => assert.equal((await frame).result.structuredContent.error?.code, "VERIFY_BUSY");
  fs.mkdirSync(vault.lockPath);
  await busy(verify());
  fs.rmdirSync(vault.lockPath);
  const inFlight = verify();
  fs.mkdirSync(vault.lockPath);
  await busy(inFlight);
  fs.rmdirSync(vault.lockPath);

  const audit = IrisVault.prototype.verifyReadOnly;
  let mutate;
  t.mock.method(IrisVault.prototype, "verifyReadOnly", function() {
    const result = audit.call(this);
    mutate?.();
    return result;
  });
  mutate = () => fs.mkdirSync(vault.lockPath);
  await busy(verify());
  fs.rmdirSync(vault.lockPath);
  const history = path.join(vault.root, HISTORY_FILE);
  vault.withLock(() => appendConversationHistoryLocked(vault.root, [
    { conversationId: "verify", items: [{ sha256 }], capturedClearEpoch: 0 },
  ]));
  for (const file of [vault.indexPath, blobPath, note, history]) {
    // In-place edits don't change the parent directory or start a writer lock.
    mutate = () => fs.utimesSync(file, 2, 2);
    await busy(verify());
    // Identical size, bytes and mtime; only a physical file snapshot sees replacement.
    fs.utimesSync(file, 1, 1);
    mutate = () => {
      fs.copyFileSync(file, file + ".new");
      fs.utimesSync(file + ".new", 1, 1);
      fs.renameSync(file + ".new", file);
    };
    await busy(verify());
  }
  mutate = () => fs.writeFileSync(intent, "{}");
  await busy(verify());
  mutate = () => fs.appendFileSync(intent, " ");
  await busy(verify());
  mutate = undefined;
  assert.match((await call("health", { mode: "verify" })).errors[0], /Pending error/);
  fs.unlinkSync(intent);
  assert.equal((await call("health", { mode: "verify" })).ok, true);
});

test("P2-02 / P2-04 / P2-09: wire timestamps, replay digest mismatch and truncated upload summary", async t => {
  const { run, call, vault } = setup(t);
  const { uploadId, sha256 } = await staged(call);
  await call("ingest_commit", { uploadId }, "host-bound");
  const detail = await call("detail", { sha256 });
  assert.equal(detail.image.fileMtime, "1970-01-01T00:00:00.000Z");
  assert.equal((await run(app("ingest_commit", { uploadId, expectedSha256: "f".repeat(64) })))
    .result.structuredContent.error.code, "SHA256_MISMATCH");
  const other = await staged(call);
  fs.truncateSync(path.join(vault.uploadsDir, other.uploadId, "payload.part"), 1);
  const summary = await call("health", { mode: "summary" });
  assert.equal(summary.invalidUploads, 1);
  assert.ok(summary.warnings.includes("UPLOADS_NEED_ATTENTION"));
  for (const lastModified of [1.1, -1, 4102444800000]) {
    assert.equal((await run(app("ingest_begin", {
      bytes: 1, originalName: "sample.png", via: "app-picker", lastModified,
    }))).error.code, -32602);
  }
});

test("reveal invokes Explorer without a shell only for existing canonical CAS files", async t => {
  const { run, call, ingest, tmp } = setup(t);
  const { sha256, blobPath } = ingest(4);
  const launch = mockExplorer(t);
  assert.ok((await call("reveal", { sha256 })).revealed);
  const [file, args, opts] = launch.mock.calls[0].arguments;
  assert.equal(file, "explorer.exe");
  assert.deepEqual(args, ["/select," + blobPath]);
  assert.equal(opts.shell, false);
  fs.linkSync(blobPath, path.join(tmp, "linked.png"));
  assert.ok((await run(app("reveal", { sha256 }))).result.isError);
  fs.unlinkSync(blobPath);
  assert.ok((await run(app("reveal", { sha256 }))).result.isError);
  const parent = path.dirname(blobPath);
  fs.rmdirSync(parent);
  fs.symlinkSync(path.dirname(parent), parent, "junction");
  assert.ok((await run(app("reveal", { sha256 }))).result.isError);
  assert.equal(launch.mock.callCount(), 1);
});

test("real stdio responds to model requests ahead of a page of cold images, preserving string/number ids through EOF", async t => {
  const { tmp, ingest } = setup(t);
  const { sha256 } = ingest(5);
  const images = Array.from({ length: 48 }, (_, i) => tool("image" + i, "iris_app_image", { sha256, tier: "thumb" }));
  const requests = [init(), ready, ...images, tool(7, "iris_index", {}), rpc("7", "ping")];
  const entry = fileURLToPath(new URL("../src/mcp-entry.mjs", import.meta.url));
  const stdout = await runNode(tmp, [entry], requests.map(r => JSON.stringify(r)).join("\r\n"));
  const replies = stdout.trim().split("\n").map(s => JSON.parse(s));
  assert.deepEqual(replies.slice(0, 3).map(r => r.id), [1, 7, "7"]);
  assert.deepEqual(replies.slice(3).map(r => r.id).sort(), images.map(r => r.id).sort());
  assert.equal(JSON.parse(replies[1].result.content[0].text).matched, 1);
  assert.equal(replies[3].result.structuredContent.data.renderedSize.width, 30);
});

test("a closed pipe releases the pending drain and stops accepting work", async t => {
  setup(t);
  const output = new EventEmitter();
  output.write = () => {
    queueMicrotask(() => output.emit("close"));
    return false;
  };
  const input = Readable.from([JSON.stringify(rpc(1, "ping")) + "\n"]);
  await assert.rejects(startStdioServer({ input, output }), /output closed/);
  assert.equal(output.listenerCount("drain"), 0);
});

test("stdio pauses consumption at the bounded delivery window and waits for each drain, including parse errors", async t => {
  setup(t);
  const output = new EventEmitter();
  const replies = [];
  let blocked = false, overlapping = false, produced = 0;
  output.write = (line, complete) => {
    if (blocked) overlapping = true;
    replies.push(JSON.parse(line));
    blocked = true;
    queueMicrotask(complete);
    return false;
  };
  const input = Readable.from((async function* () {
    for (let i = 0; i < 40; i++) {
      produced++;
      yield (i === 12 ? "{" : JSON.stringify(rpc(i, "ping"))) + "\n";
    }
  })(), { highWaterMark: 1, objectMode: false });
  const done = startStdioServer({ input, output });
  await yieldTurn();
  assert.equal(replies.length, 1);
  assert.ok(produced < 15);
  for (let i = 1; i <= 40; i++) {
    assert.equal(replies.length, i);
    blocked = false;
    output.emit("drain");
    await yieldTurn();
  }
  await done;
  assert.equal(overlapping, false);
  assert.equal(replies[12].error.code, -32700);
  assert.equal(replies.at(-1).id, 39);
});

test("MCP startup expires abandoned uploads, never a committing session", async t => {
  const { call, vault } = setup(t);
  const dirs = [];
  for (const state of ["active", "committing"]) {
    const { uploadId } = await call("ingest_begin", { bytes: 100, via: "app-paste", originalName: "tmp.png" });
    const dir = path.join(vault.uploadsDir, uploadId);
    const file = path.join(dir, "session.json");
    const session = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...session, state, updatedAt: Date.now() - 700000 }));
    dirs.push(dir);
  }
  await startStdioServer({ input: Readable.from([]), output: new Writable() });
  assert.equal(fs.existsSync(dirs[0]), false);
  assert.equal(fs.existsSync(dirs[1]), true);
});
