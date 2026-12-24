import assert from "node:assert/strict";
import { runNode } from "./run-node.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IrisVault, sha256Buffer } from "../src/vault.mjs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { InvalidParamsError, MAX_INLINE_BYTES, TOOLS, createMcpHandler, executeTool, resolveNoteAction, serializeBoundedJson, serializePages } from "../src/mcp-server.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY_PATH = path.join(REPO_ROOT, "src", "mcp-entry.mjs");

function boundedJson(text) {
  assert.ok(Buffer.byteLength(text) <= MAX_INLINE_BYTES);
  assert.ok(!text.includes("\uFFFD"));
  return JSON.parse(text);
}

const initParams = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } };

function fixture(t, maxCrops = 120) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-mcp-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  for (const [key, value] of [["AGY_IRIS_OVERVIEW_MAX_SIDE", 2000], ["AGY_IRIS_MAX_CROPS", maxCrops]]) {
    const saved = process.env[key];
    process.env[key] = String(value);
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
  }
  const vaultDir = path.join(tmp, "vault");
  const png = (name, width, height) => {
    const file = path.join(tmp, name + ".png");
    fs.writeFileSync(file, PNG.sync.write(new PNG({ width, height })));
    return file;
  };
  const call = (name, args) => boundedJson(executeTool(name, { vaultDir, ...args }).text);
  const inspect = (paths, overview) => call("iris_inspect", { paths, ...(overview !== undefined && { overview }) }).items;
  return { tmp, vaultDir, png, call, inspect };
}

test("inspect: 3-state preview policy, verified reuse, SHA deduplication and no second ingest", (t) => {
  const { png, vaultDir, inspect, call } = fixture(t);
  const large = png("large", 2560, 1280); // 2:1, folding does not improve scale enough
  const copy = path.join(path.dirname(large), "copy.png");
  fs.copyFileSync(large, copy);
  const small = png("small", 120, 60);
  const probe = t.mock.method(IrisVault.prototype, "probeLocalFile");
  const decode = t.mock.method(PNG.sync, "read");
  assert.throws(() => inspect([large, large, small, copy], true), InvalidParamsError);
  assert.equal(probe.mock.callCount(), 0);
  assert.equal(fs.existsSync(vaultDir), false);
  const batch = inspect([small, large]);
  assert.ok(batch.every(i => !i.overviewPath));
  assert.equal(inspect([batch[0].sha256])[0].overviewPath, undefined);
  assert.equal(inspect([large], false)[0].overviewPath, undefined);
  assert.equal(decode.mock.callCount(), 0);
  const [first] = inspect([large]);
  assert.equal(probe.mock.callCount(), 4);
  assert.equal(first.seenCount, 3);
  assert.equal(first.isLongStrip, false);
  assert.equal(first.overviewCached, false);
  assert.equal(first.overviewLayout, "single");
  assert.equal(first.pixelExact, false);
  assert.equal(first.maxNoteLevel, "overview");
  assert.equal(first.overviewStrategy, "rational-area-3_4");
  assert.equal(first.overviewSize, "1972x988");
  assert.ok(fs.existsSync(first.overviewPath));
  assert.match(first.recommendation, /overviewPath/);
  assert.equal(inspect([first.shortId])[0].overviewCached, true);
  assert.equal(decode.mock.callCount(), 1);
  call("iris_note", { ref: first.sha256, level: "verified-1:1", content: "text", full: true });
  assert.equal(inspect([first.shortId])[0].overviewPath, undefined);
  const cacheVisits = t.mock.method(IrisVault.prototype, "pruneCrops");
  const forced = inspect([first.sha256, copy, small], true);
  assert.equal(forced.length, 3);
  assert.equal(forced[0].overviewPath, first.overviewPath);
  assert.equal(forced[1].overviewPath, first.overviewPath);
  assert.equal(forced[2].overviewStrategy, "native-1:1");
  assert.equal(cacheVisits.mock.callCount(), 4); // reserve + touch for two unique SHAs
  assert.equal(decode.mock.callCount(), 2);
  const { note } = call("iris_note", { ref: first.sha256 });
  assert.deepEqual(note.originalNames, ["large.png", "copy.png"]);
  const compact = call("iris_inspect", {
    paths: [first.sha256, first.shortId, small], overview: true, tags: ["长".repeat(9000)],
  });
  assert.equal(compact.truncated, true);
  assert.equal(compact.items.length, 3);
  assert.ok(compact.items.every(item => fs.existsSync(item.overviewPath)));
});

test("forced inspect protects cached and new previews beyond the grace window, then refreshes both", (t) => {
  const { png, inspect } = fixture(t, 2);
  const files = [3100, 3200, 3300].map(w => png(String(w), w, 16));
  const [warm] = inspect([files[0]], true);
  const original = IrisVault.prototype.inspectRecord;
  const old = new Date(Date.now() - 60_000);
  const lockStates = [];
  t.mock.method(IrisVault.prototype, "inspectRecord", function (...args) {
    lockStates.push(this._lockDepth);
    const result = original.apply(this, args);
    // Model an inter-item delay longer than the ordinary 5s protection without sleeping.
    for (const name of fs.readdirSync(this.cropsDir)) fs.utimesSync(path.join(this.cropsDir, name), old, old);
    return result;
  });
  const [first, second, third] = inspect(files, true);
  assert.deepEqual(lockStates, [0, 0, 0]);
  assert.equal(first.overviewPath, warm.overviewPath);
  assert.equal(first.overviewCached, true);
  assert.equal(second.overviewCached, false);
  assert.equal(third.overviewPath, undefined);
  assert.match(third.overviewError, /maxCrops|quota|capacity/i);
  assert.ok(fs.existsSync(third.blobPath) && fs.existsSync(third.notePath));
  for (const item of [first, second]) {
    assert.equal(item.overviewLayout, "fold");
    assert.equal(item.foldAxis, "x");
    assert.equal(item.maxNoteLevel, "overview");
    assert.ok(Date.now() - fs.statSync(item.overviewPath).mtimeMs < 5000);
  }
  assert.equal(fs.readdirSync(path.dirname(first.overviewPath)).length, 2);
});

test("inspect: a long strip kept as single reuses overviewPath and reserves pages for reading", t => {
  const { png, inspect, call } = fixture(t);
  const [metadata] = inspect([png("narrow", 30, 2100)], false);
  assert.equal(metadata.isLongStrip, true);
  assert.equal(metadata.overviewPath, undefined);
  assert.match(metadata.recommendation, /iris_overview for navigation/);
  const [item] = inspect([metadata.shortId]);
  assert.equal(item.isLongStrip, true);
  assert.equal(item.overviewLayout, "single");
  assert.ok(fs.existsSync(item.overviewPath));
  assert.match(item.recommendation, /^Read overviewPath/);
  assert.doesNotMatch(item.recommendation, /iris_overview for navigation/);
  assert.match(item.recommendation, /iris_overview\(layout:"pages"\)/);
  const pages = call("iris_overview", { ref: item.shortId, layout: "pages" });
  assert.equal(pages.pixelExact, true);
  assert.equal(pages.count, 2);
});

test("inspect: strip threshold excludes ruler margins; forced decode failures keep the archive", (t) => {
  const { tmp, png, inspect, call } = fixture(t);
  const strip = png("strip", 160, 3200);
  const horizontal = png("wide", 4000, 90);
  for (const [file, axis] of [[strip, "y"], [horizontal, "x"]]) {
    assert.equal(inspect([file], false)[0].overviewPath, undefined);
    const [item] = inspect([file]);
    assert.equal(item.isLongStrip, true);
    assert.equal(item.overviewLayout, "fold");
    assert.equal(item.foldAxis, axis);
    assert.equal(item.strips.length, item.foldCount);
    assert.equal(item.readingBands.length, item.pageCount);
    assert.equal(item.pagesPixelExact, true);
    assert.equal(item.pixelExact, false);
    assert.equal(item.maxNoteLevel, "overview");
    assert.match(item.recommendation, /pages/);
    assert.ok(fs.existsSync(item.overviewPath));
    assert.ok(!fs.readdirSync(path.dirname(item.overviewPath)).some(name => name.includes("_pg1_")));
    const fold = call("iris_overview", { ref: item.shortId, layout: "fold" });
    assert.equal(fold.outputPath, item.overviewPath);
    assert.deepEqual(fold.strips, item.strips);
    assert.deepEqual(fold.readingBands, item.readingBands);
  }
  // 1/2 BOX yields a short content side of exactly 499 and 500.
  const border = inspect([png("under", 3840, 998), png("at", 3840, 1000), png("direct", 2000, 1)]);
  assert.deepEqual(border.map(i => i.isLongStrip), [true, false, false]);
  const bad = path.join(tmp, "damaged.png");
  fs.writeFileSync(bad, fs.readFileSync(strip).subarray(0, 33)); // valid IHDR, no pixels
  const gif = path.join(tmp, "header.gif");
  fs.writeFileSync(gif, Buffer.from("47494638396100104000000000", "hex"));
  const [broken, unsupported, forced] = inspect([bad, gif, strip], true);
  assert.ok(broken.overviewError);
  assert.ok(fs.existsSync(broken.blobPath));
  assert.equal(call("iris_note", { ref: broken.sha256 }).note.sha256, broken.sha256);
  assert.equal(unsupported.pixelOpsSupported, false);
  assert.doesNotMatch(unsupported.recommendation, /iris_overview|iris_crop/);
  assert.equal(unsupported.overviewPath, undefined);
  assert.equal(unsupported.overviewError, undefined);
  assert.ok(fs.existsSync(forced.overviewPath));
  process.env.AGY_IRIS_OVERVIEW_MAX_SIDE = "1024";
  const [threshold, below] = inspect([png("three", 2100, 700), png("below", 2100, 701)]);
  assert.equal(threshold.isLongStrip, true);
  assert.equal(below.isLongStrip, false);
});

test("forced inspect preserves all three fold summaries despite metadata pressure", t => {
  const { png, call } = fixture(t);
  const paths = [13, 14, 15].map(width => png(String(width), width, 60280));
  const batch = call("iris_inspect", { paths, overview: true, tags: ["长".repeat(9000)] });
  assert.equal(batch.truncated, true);
  assert.equal(batch.items.length, 3);
  for (const item of batch.items) {
    assert.equal(item.overviewLayout, "fold");
    assert.ok(fs.existsSync(item.overviewPath));
    assert.equal(item.foldAxis, "y");
    assert.ok(item.foldCount >= 2);
    assert.equal(item.pageCount, 32);
    assert.equal(item.pagesPixelExact, true);
    assert.equal(item.pixelExact, false);
    assert.equal(item.maxNoteLevel, "overview");
  }
  const single = call("iris_inspect", { paths: [batch.items[0].shortId] }).items[0];
  assert.equal(single.readingBands.length, 32);
  assert.equal(single.strips.length, single.foldCount);
});

test("pages manifests never lose coordinates or precision when the vault path must be relative", t => {
  const { png, call } = fixture(t);
  const args = { ref: png("pages", 257, 4489), layout: "pages", maxSide: 256 };
  const pages = call("iris_overview", args);
  assert.equal(pages.layout, "pages");
  assert.deepEqual(pages.scale, { p: 256, q: 257 });
  assert.equal(pages.pixelExact, false);
  assert.equal(pages.maxNoteLevel, "overview");
  assert.equal(pages.count, 32);
  assert.equal(pages.pages.length, 32);
  assert.ok(path.isAbsolute(pages.cropsDir));
  for (const page of pages.pages) {
    assert.ok(fs.existsSync(path.join(pages.cropsDir, pages.filePrefix + page.suffix)));
    assert.ok(page.readRegion && page.coreRegion);
  }
  const longRoot = path.join(path.parse(pages.cropsDir).root, "数".repeat(4000));
  const alternate = boundedJson(serializePages({ ...pages, cropsDir: path.join(longRoot, "crops") }, longRoot));
  assert.deepEqual(alternate, { ...pages, cropsDir: "crops", relativeToVault: true });
});

test("overview schema, incompatible options and PAGE_LIMIT_EXCEEDED fail before ingest", t => {
  const { vaultDir, png, call } = fixture(t);
  const ref = png("over-limit", 13, 4473);
  const properties = TOOLS.find(tool => tool.name === "iris_overview").inputSchema.properties;
  assert.deepEqual(properties.layout.enum, ["auto", "single", "fold", "pages"]);
  assert.equal(properties.overlap.type, "integer");
  for (const opts of [
    { layout: "spread" }, { layout: "pages", ruler: true }, { layout: "fold", ruler: false },
    { layout: "auto", overlap: 0 }, { layout: "single", overlap: 120 }, { layout: "pages", overlap: 129 },
  ]) {
    assert.throws(() => call("iris_overview", { ref, maxSide: 256, ...opts }), InvalidParamsError);
  }
  const { handlePayload: run } = createMcpHandler();
  run({ jsonrpc: "2.0", id: 1, method: "initialize", params: initParams });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  const result = run({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "iris_overview", arguments: { vaultDir, ref, layout: "pages", maxSide: 256 } },
  });
  assert.equal(result.error.code, -32602);
  assert.equal(result.error.data.error, "PAGE_LIMIT_EXCEEDED");
  assert.equal(result.error.data.requiredPages, 33);
  assert.equal(result.error.data.limit, 32);
  assert.ok(result.error.data.recommendation);
  for (const name of ["index.json", "blobs", "notes", "crops"]) assert.equal(fs.existsSync(path.join(vaultDir, name)), false);
});

test("iris_note: one compact batch receipt, strict alternatives and no replay after index failure", (t) => {
  const { vaultDir, png, call } = fixture(t);
  const ref = png("note", 2400, 1);
  const row = { level: "overview", content: "图".repeat(3000) };
  const observations = [row, { level: "verified-1:1", content: "单元格", region: { x: 1, y: 0, w: 1, h: 1 } }];
  assert.equal(resolveNoteAction({ observations, aiTitle: "title" }), "append");
  assert.ok(!JSON.stringify(TOOLS).includes("oneOf"));
  for (const extra of [
    { observations: [] }, { observations: Array(33).fill(row) }, { level: "overview" },
    { content: "flat" }, { full: false }, { region: observations[1].region }, { action: "read" },
    { userTitle: "x" }, { observations: [{ ...row, userTitle: "x" }] },
    { observations: [{ ...observations[1], full: true }] },
  ]) {
    assert.throws(() => call("iris_note", { ref, observations, ...extra }), InvalidParamsError);
  }
  assert.ok(!fs.existsSync(path.join(vaultDir, "index.json")));
  const res = call("iris_note", { ref, observations, aiTitle: "layout", tags: ["tag"] });
  assert.equal(res.noteCommitted, true);
  assert.equal(res.indexUpdated, true);
  assert.deepEqual([res.appended, res.firstId, res.lastId], [2, "obs_1", "obs_2"]);
  assert.deepEqual(res.tags, ["tag"]);
  assert.equal(res.noteStatus, "verified-1:1");
  assert.ok(!JSON.stringify(res).includes("单元格"));
  const fail = t.mock.method(IrisVault.prototype, "saveIndex", () => { throw new Error("disk busy"); });
  const partial = call("iris_note", { ref: res.sha256, observations: [row], tags: ["长".repeat(9000)] });
  assert.equal(fail.mock.callCount(), 1);
  fail.mock.restore();
  assert.equal(partial.truncated, true);
  assert.equal(partial.noteCommitted, true);
  assert.equal(partial.indexUpdated, false);
  assert.equal(partial.recovery, "rebuild-index");
  assert.equal(partial.lastId, "obs_3");
  assert.equal(partial.notePath, res.notePath);
  assert.equal(JSON.parse(fs.readFileSync(res.notePath, "utf8")).observations.length, 3);
});

test("MCP lifecycle rejects premature, malformed, batched or repeated initialization", () => {
  const { handlePayload: handle, getState } = createMcpHandler();
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: initParams };
  const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
  const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
  assert.equal(handle(ready), null);
  assert.equal(handle(list).error.code, -32600);
  assert.equal(handle([init])[0].error.code, -32600);
  assert.equal(handle({ ...init, params: {} }).error.code, -32602);
  assert.equal(handle({ ...init, id: 1.25 }).error.code, -32600);
  assert.equal(getState().phase, "uninitialized");
  assert.equal(handle(init).result.protocolVersion, initParams.protocolVersion);
  assert.equal(getState().phase, "initializing");
  assert.equal(handle({ ...list, method: "tools/call" }).error.code, -32600);
  assert.equal(handle(ready), null);
  assert.equal(getState().phase, "ready");
  assert.equal(handle(init).error.code, -32600);
  assert.equal(handle(list).result.tools.length, 5);
  assert.equal(handle([ready, ready]), null);
  assert.equal(handle([ready, list]).length, 1);
  assert.equal(handle([]).error.code, -32600);
  const old = createMcpHandler();
  const version = "2024-11-05";
  assert.equal(old.handlePayload({ ...init, params: { ...initParams, protocolVersion: version } }).result.protocolVersion, version);
});

test("8000B cap holds for long paths, deep data, omitted final observation and tool errors", () => {
  const huge = "图🙂\n".repeat(4000);
  const note = { observations: [{ text: huge }] };
  const dropped = boundedJson(serializeBoundedJson({ note, tags: ["x".repeat(7900)] }));
  assert.equal(dropped.omittedObservations, 1);
  assert.deepEqual(dropped.note.observations, []);
  assert.equal(note.observations[0].text, huge);
  assert.equal(boundedJson(serializeBoundedJson({ text: huge }, 8000, huge)).truncated, true);
  let deep = "value";
  for (let i = 0; i < 10000; i++) deep = { nested: deep };
  assert.equal(boundedJson(serializeBoundedJson(deep)).truncated, true);

  const { handlePayload: handle } = createMcpHandler();
  const request = (method, params) => handle({ jsonrpc: "2.0", id: 1, method, params });
  request("initialize", initParams);
  handle({ jsonrpc: "2.0", method: "notifications/initialized" });
  const unknown = request(huge);
  assert.equal(boundedJson(JSON.stringify(unknown)).error.code, -32601);
  const invalid = request("tools/call", { name: "iris_inspect", arguments: { paths: [deep] } });
  assert.equal(invalid.error.code, -32602);
  const longPath = request("tools/call", { name: "iris_index", arguments: { vaultDir: "大".repeat(3000) } });
  boundedJson(longPath.result.content[0].text);
  const failed = request("tools/call", { name: "iris_note", arguments: { ref: huge, vaultDir: REPO_ROOT } });
  assert.equal(failed.result.isError, true);
  assert.ok(boundedJson(failed.result.content[0].text).error);
});

test("32-tile grid returns every output and rejects invalid input before ingestion", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-grid-"));
  try {
    const vaultDir = path.join(tmp, "vault");
    const ref = path.join(tmp, "grid.png");
    const png = new PNG({ width: 128, height: 64 });
    fs.writeFileSync(ref, PNG.sync.write(png));
    const grid = { cols: 8, rows: 4, overlap: 0 };
    const call = (name, args) => executeTool(name, { vaultDir, ...args });
    for (const args of [{ boxes: [] }, { boxes: [], grid }, { grid: { ...grid, cols: 0 } }]) {
      assert.throws(() => call("iris_crop", { ref, ...args }), InvalidParamsError);
    }
    assert.throws(() => call("iris_inspect", { paths: [ref, 23] }), InvalidParamsError);
    assert.throws(() => call("iris_note", {
      ref, content: "invalid", level: "verified-1:1", full: true, region: { x: 0, y: 0, w: 1, h: 1 },
    }), InvalidParamsError);
    assert.equal(fs.existsSync(path.join(vaultDir, "index.json")), false);

    const result = boundedJson(call("iris_crop", { ref, grid }).text);
    assert.equal(result.count, 32);
    assert.equal(result.crops.length, 32);
    assert.equal(new Set(result.crops.map((c) => c.file)).size, 32);
    result.crops.forEach(({ file, region }, i) => {
      assert.deepEqual(region, { x: 16 * (i % 8), y: 16 * Math.floor(i / 8), w: 16, h: 16 });
      assert.ok(fs.existsSync(path.join(result.cropsDir, file)));
    });
    const boxes = result.crops.map((c) => ({ ...c.region, label: "长".repeat(5000) }));
    const large = boundedJson(call("iris_crop", { ref: result.sha256, boxes }).text);
    assert.equal(large.crops.length, 32);
    assert.equal(large.labelsOmitted, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Stdio MCP: real entrypoint, negotiated session, batches, errors, provenance and bounded UTF-8", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-mcp-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const imgPath = path.join(tmp, "board.png");
  const png = new PNG({ width: 300, height: 200 });
  png.data.fill(180);
  const data = PNG.sync.write(png);
  fs.writeFileSync(imgPath, data);
  const sha = sha256Buffer(data);
  const request = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
  const tool = (id, name, args) => request(id, "tools/call", { name, arguments: args });
  const input = [
    request(1, "initialize", { ...initParams, protocolVersion: "2099-01-01" }),
    request(undefined, "notifications/initialized"),
    [request("b1", "ping"), request("b2", "ping")],
    { jsonrpc: "1.0", id: 3, method: "ping" },
    {},
    request(null, "ping"),
    tool(6, "iris_nonexistent", {}),
    tool(7, "iris_inspect", { paths: [] }),
    tool(8, "iris_inspect", { paths: [imgPath], client: "agy", conversationId: "conv-1", project: "p1" }),
    tool(9, "iris_inspect", { paths: [sha], conversationId: "conv-2" }),
    tool(10, "iris_index", { conversationId: "conv-2" }),
    tool(11, "iris_note", { ref: sha, userTitle: "nope", aiTitle: "ok" }),
    tool(12, "iris_note", {
      ref: sha, level: "verified-1:1", full: true,
      aiTitle: "字".repeat(159) + "🙂末尾",
      content: "季度核心指标分层与核验规则逐字核实文本。".repeat(350),
    }),
    tool(13, "iris_note", { ref: sha, action: "read" }),
    tool(14, "iris_inspect", { paths: Array(20).fill(sha) }),
  ];
  const output = await runNode(tmp, [ENTRY_PATH], input.map(m => JSON.stringify(m)).join("\r\n") + "\n", {
    ...process.env, AGY_IRIS_VAULT: path.join(tmp, "vault"),
  });
  // No stray stdout, including replies to notifications. Each line must be one JSON value.
  const replies = output.trimEnd().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(replies.map(r => Array.isArray(r) ? r.map(m => m.id) : r.id),
    [1, ["b1", "b2"], 3, null, null, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  assert.equal(replies[0].result.protocolVersion, "2025-03-26");
  assert.deepEqual(replies[1].map(r => r.result), [{}, {}]);
  assert.deepEqual(replies.slice(2, 7).map(r => r.error.code), [-32600, -32600, -32600, -32602, -32602]);
  const result = id => {
    const { result } = replies.find(r => r.id === id);
    assert.equal(result.isError, false);
    return boundedJson(result.content[0].text);
  };
  assert.equal(result(8).items[0].sha256, sha);
  assert.equal(result(9).items[0].sha256, sha);
  assert.equal(result(10).matched, 1);
  assert.equal(replies.find(r => r.id === 11).error.code, -32602);
  assert.equal(result(12).aiTitle, "字".repeat(159) + "🙂");
  assert.equal(result(13).truncated, true);
  assert.ok(result(13).fullPath);
  assert.equal(result(14).truncated, true);
  assert.ok(result(14).omittedCount > 0);
});
