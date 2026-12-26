import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { runNode } from "./run-node.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IrisVault, sha256Buffer } from "../src/vault.mjs";
import { cropRef, planOverviewLayout } from "../src/imaging.mjs";
import { sleepSync } from "../src/shared.mjs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import {
  InvalidParamsError, MAX_INLINE_BYTES, TOOLS, createMcpHandler, executeTool, resolveNoteAction,
  serializeBoundedJson, serializeCrops, serializePages, serializeReceipt,
} from "../src/mcp-server.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY_PATH = path.join(REPO_ROOT, "src", "mcp-entry.mjs");

function boundedJson(text) {
  assert.ok(Buffer.byteLength(text) <= MAX_INLINE_BYTES);
  assert.ok(!text.includes("\uFFFD"));
  return JSON.parse(text);
}

const initParams = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } };

function fixture(t, maxCrops = 120) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-mcp-")));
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
  // Warm SHA: preflight + touch. Cold SHA: preflight, reserve encoded bytes, then touch.
  assert.deepEqual(cacheVisits.mock.calls.map(c => c.arguments[1].touch), [false, true, false, false, true]);
  assert.ok(cacheVisits.mock.calls[3].arguments[1].pendingBytes > 64);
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
  const filesInCache = fs.readdirSync(path.dirname(first.overviewPath));
  assert.equal(filesInCache.filter(file => file.endsWith(".png")).length, 2);
  assert.equal(filesInCache.filter(file => file.endsWith(".png.sha256")).length, 2);
});

test("inspect: a long strip kept as single reuses overviewPath and reserves pages for reading", t => {
  const { png, inspect, call } = fixture(t);
  const [metadata] = inspect([png("narrow", 30, 2100)], false);
  assert.equal(metadata.isLongStrip, true);
  assert.equal(metadata.overviewPath, undefined);
  assert.match(metadata.recommendation, /iris_overview for navigation/);
  assert.match(metadata.recommendation, /Stop if legible for the task/);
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
    assert.match(item.recommendation, /Stop if legible for the task\. Fold is overview only, never verified-1:1\./);
    assert.match(item.recommendation, /For full reading: iris_overview\(layout:"pages"\) \(1:1\)/);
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

test("fold differentiates scaled pages and page limits; crop keeps user boxes exact", t => {
  const { png, inspect } = fixture(t);
  process.env.AGY_IRIS_OVERVIEW_MAX_SIDE = "512";
  const [scaled] = inspect([png("scaled", 530, 3900)]);
  assert.equal(scaled.pagesPixelExact, false);
  assert.match(scaled.recommendation, /never verified-1:1.*\(scaled\)\./);
  process.env.AGY_IRIS_MAX_CROPS = "1";
  const [limited] = inspect([scaled.sha256]);
  assert.equal(limited.bandsOmitted, true);
  assert.match(limited.recommendation, /never verified-1:1\. Page limit exceeded\./);
  assert.doesNotMatch(limited.recommendation, /layout:"pages"/);
  assert.match(TOOLS.find(t => t.name === "iris_crop").description,
    /Keep supplied boxes exact; for new boxes, group nearby targets with generous margins/);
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
  assert.equal(handle(list).result.tools.length, 6);
  assert.equal(handle([ready, ready]), null);
  assert.equal(handle([ready, list]).length, 1);
  assert.equal(handle([]).error.code, -32600);
  const old = createMcpHandler();
  const version = "2024-11-05";
  assert.equal(old.handlePayload({ ...init, params: { ...initParams, protocolVersion: version } }).result.protocolVersion, version);
});

test("H6: advertised model schemas are closed recursively; unknown keys fail before filesystem access", t => {
  function closed(schema) {
    if (schema.type === "object") {
      assert.equal(schema.additionalProperties, false);
      for (const child of Object.values(schema.properties)) closed(child);
    }
    if (schema.type === "array") closed(schema.items);
  }
  const listing = ui => {
    const { handlePayload: run } = createMcpHandler();
    const capabilities = ui ? { extensions: {
      "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
    } } : {};
    const init = run({ jsonrpc: "2.0", id: 1, method: "initialize",
      params: { ...initParams, protocolVersion: "2025-11-25", capabilities } });
    assert.equal(init.result.serverInfo.version, "0.5.5");
    run({ jsonrpc: "2.0", method: "notifications/initialized" });
    const tools = run({ jsonrpc: "2.0", id: 2, method: "tools/list" }).result.tools;
    assert.equal(tools.length, ui ? 21 : 6);
    assert.deepEqual(tools.slice(0, 6), TOOLS);
    for (const name of ["iris_inspect", "iris_note", "iris_crop"]) {
      assert.match(tools.find(t => t.name === name).description, name === "iris_crop" ? /readId/ : /verifiedScope/);
    }
    for (const tool of tools.slice(0, 6)) closed(tool.inputSchema);
    return run;
  };
  listing(true);
  const run = listing(false);
  const access = ["lstatSync", "statSync", "existsSync", "openSync", "readFileSync", "mkdirSync"]
    .map(name => t.mock.method(fs, name));
  const requests = t.mock.method(IrisVault, "forRequest");
  const ref = "abcd1234", box = { x: 1, y: 2, w: 3, h: 4, extra: true };
  const row = { level: "verified-1:1", content: "checked" };
  for (const [name, args] of [
    ["iris_inspect", { paths: [ref], extra: true }],
    ["iris_overview", { ref, extra: true }],
    ["iris_crop", { ref, grid: { cols: 1, rows: 1 }, extra: true }],
    ["iris_note", { ref, extra: true }],
    ["iris_index", { extra: true }],
    ["iris_sheet", { extra: true }],
    ["iris_crop", { ref, boxes: [box] }],
    ["iris_crop", { ref, grid: { cols: 1, rows: 1, extra: true } }],
    ["iris_note", { ref, ...row, region: box }],
    ["iris_note", { ref, observations: [{ ...row, extra: true }] }],
    ["iris_note", { ref, observations: [{ ...row, region: box }] }],
  ]) {
    const { error } = run({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } });
    assert.equal(error.code, -32602, name);
    assert.match(error.message, /Unknown parameter: extra/);
  }
  for (const fn of [...access, requests]) assert.equal(fn.mock.callCount(), 0, fn.name);
});

test("8000B cap holds for long paths, deep data, omitted final observation and tool errors", t => {
  const { tmp, vaultDir } = fixture(t);
  const huge = "图🙂\n".repeat(4000);
  const note = { observations: [{ text: huge }] };
  const dropped = boundedJson(serializeBoundedJson({ note, tags: ["x".repeat(7900)] }));
  assert.equal(dropped.omittedObservations, 0);
  assert.equal(dropped.note.observations[0].textTruncated, true);
  assert.equal(dropped.note.observations[0].originalTextBytes, Buffer.byteLength(huge));
  const tiny = boundedJson(serializeBoundedJson({ note }, 96));
  assert.equal(tiny.omittedObservations, 1);
  assert.deepEqual(tiny.note.observations, []);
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
  const longPath = request("tools/call", { name: "iris_index", arguments: { vaultDir: path.join(tmp, "大".repeat(3000)) } });
  boundedJson(longPath.result.content[0].text);
  const failed = request("tools/call", { name: "iris_note", arguments: { ref: huge, vaultDir } });
  assert.equal(failed.result.isError, true);
  assert.ok(boundedJson(failed.result.content[0].text).error);
});

test("bounded note reads retain verification scope for intact, reduced and oversized observations", () => {
  const scope = { verifiedScope: "full", verifiedAreaRatio: 1, verifiedScopeSource: "explicit" };
  const row = { id: "obs_1", level: "verified-1:1", region: "full", cropEvidence: "unverified", text: "ok" };
  const huge = "图🙂".repeat(2000);
  for (const [observations, omitted, shortened] of [
    [[{ ...row, text: huge }, { ...row, id: "obs_2" }], 1, false],
    [[{ ...row, metadata: huge }], 0, false],
    [[{ ...row, text: huge }], 0, true],
  ]) {
    const result = boundedJson(serializeBoundedJson({ ...scope, noteStatus: row.level, note: { observations } }));
    assert.equal(result.truncated, true);
    assert.equal(result.omittedObservations, omitted);
    assert.equal(result.note.observations.length, 1);
    const [latest] = result.note.observations;
    assert.equal(latest.id, observations.at(-1).id);
    assert.equal(latest.cropEvidence, "unverified");
    assert.equal(!!latest.textTruncated, shortened);
    for (const [key, value] of Object.entries(scope)) assert.equal(result[key], value, key);
  }
});

test("bounded note receipts prioritize verification scope over tags that would otherwise fit", () => {
  const facts = { noteCommitted: true, noteStatus: "verified-1:1", cropEvidence: "unverified" };
  const scope = { verifiedScope: "full", verifiedAreaRatio: 1, verifiedScopeSource: "union" };
  const room = MAX_INLINE_BYTES - Buffer.byteLength(JSON.stringify({ truncated: true, ...facts, tags: [""] }));
  const tags = ["图".repeat(Math.floor(room / 3))];
  const receipt = boundedJson(serializeReceipt({ ...facts, tags, ...scope }));
  assert.ok(!Object.hasOwn(receipt, "tags"));
  assert.deepEqual(receipt, { truncated: true, ...facts, ...scope });
});

test("8000B compact crop fallback retains all 32 standalone read IDs, coordinates and commit fields", () => {
  const sha256 = "a".repeat(64);
  const cropsDir = path.join("vault", "crops");
  const crops = Array.from({ length: 32 }, (_, i) => {
    const x = 10000000 + i, y = 20000000, w = 30000000, h = 40000000;
    return {
      readId: "#32." + (i + 1), label: "标签".repeat(10), region: { x, y, w, h },
      outputPath: path.join(cropsDir, `${sha256}_c_v4_${x}_${y}_${w}x${h}.png`),
    };
  });
  const facts = {
    idMode: "request-v1", sha256, shortId: sha256.slice(0, 12), originalSize: "99999999x99999999",
    count: 32, regionCount: 32, blobPublished: true, archiveCommitted: true, noteCommitted: true,
    indexUpdated: false, pendingRecovery: true, recovery: "rebuild-index", recoveryRequired: true,
    lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false, deduplicated: false,
    renderCompleted: true, retryBy: "sha256", retryAfterMs: 1000,
  };
  const text = serializeCrops({ ...facts, crops, indexError: "\u0001".repeat(240) }, cropsDir);
  assert.ok(Buffer.byteLength(text, "utf8") <= 8000);
  const result = boundedJson(text);
  assert.equal(result.truncated, true);
  assert.equal(result.labelsOmitted, true);
  assert.equal(result.relativeToVault, true);
  for (const [key, value] of Object.entries(facts)) assert.equal(result[key], value, key);
  assert.deepEqual(result.crops, crops.map(({ readId, region, outputPath }) => ({
    readId, region, file: path.basename(outputPath),
  })));
});

test("packed crop compaction drops visible destinations before headerless ones at the exact ID width", () => {
  const cropsDir = path.join("长".repeat(50), "crops");
  // A six-character readId fits at 43px (8px padding + 35px glyphs), not 42px.
  const packedRegions = [42, 43].map((w, i) => ({
    slot: "#" + (i + 1), readId: "#32." + (32 - i), region: { x: 100 * i, y: 0, w, h: 20 },
    dst: { x: 46 * i, y: 20, w, h: 20 },
  }));
  const crops = [
    { packed: true, pixelExact: true, size: "89x40", outputPath: path.join(cropsDir, "sheet.png"), packedRegions },
    { readId: "#1", region: { x: 0, y: 100, w: 10, h: 20 }, outputPath: path.join(cropsDir, "single.png") },
  ];
  const manifest = { idMode: "request-v1", count: 2, regionCount: 3, packed: true, crops };
  const compact = boundedJson(serializeCrops(manifest, cropsDir));
  assert.equal(compact.idMode, manifest.idMode);
  assert.deepEqual(compact.crops[0].packedRegions, packedRegions);
  assert.equal(compact.crops[1].readId, "#1");
  const relative = { ...compact, cropsDir: "crops", relativeToVault: true, indexError: "" };
  const room = MAX_INLINE_BYTES - Buffer.byteLength(JSON.stringify(relative));
  // Overflow the relative envelope by just enough to require one or both dst removals.
  for (const excess of [1, 30]) {
    const result = boundedJson(serializeCrops({ ...manifest, indexError: "x".repeat(room + excess) }, cropsDir));
    assert.equal(result.dstOmitted, true);
    assert.equal(result.truncated, undefined);
    assert.ok(packedRegions.every(row => row.dst), "compaction must not mutate the renderer's placements");
    assert.deepEqual(result.crops[0].packedRegions, packedRegions.map(({ dst, ...row }, i) =>
      i === 0 && excess === 1 ? { ...row, dst } : row));
  }
});

test("MCP: overlapping auto-tiles map by readId to partial then full verified note scope", t => {
  const { png, call, inspect } = fixture(t);
  const [item] = inspect([png("scope", 2100, 16)], false);
  assert.equal(item.verifiedScope, "none");
  const ref = item.sha256;
  const crop = call("iris_crop", { ref, boxes: [{ x: 0, y: 0, w: 2100, h: 16 }] });
  assert.equal(crop.idMode, "request-v1");
  const tiles = crop.crops[0].packedRegions;
  assert.deepEqual(tiles.map(t => [t.slot, t.readId]), [["#1", "#1.1"], ["#2", "#1.2"]]);
  const append = ({ readId, region }) => call("iris_note", { ref, region, level: "verified-1:1", content: readId });
  assert.equal(append(tiles[0]).verifiedScope, "partial");
  const [partial] = inspect([ref]);
  assert.equal(partial.noteStatus, "verified-1:1");
  assert.equal(partial.verifiedScope, "partial");
  assert.equal(partial.overviewPath, undefined);
  for (const result of [append(tiles[1]), call("iris_note", { ref }), inspect([ref])[0]]) {
    assert.equal(result.verifiedScope, "full");
    assert.equal(result.verifiedScopeSource, "union");
    assert.equal(result.verifiedAreaRatio, 1);
  }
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

    const result = boundedJson(call("iris_crop", { ref, grid, pack: false }).text);
    assert.equal(result.idMode, "request-v1");
    assert.equal(result.count, 32);
    assert.equal(result.crops.length, 32);
    assert.equal(new Set(result.crops.map((c) => c.file)).size, 32);
    result.crops.forEach(({ file, region, readId }, i) => {
      assert.equal(readId, "#" + (i + 1));
      assert.deepEqual(region, { x: 16 * (i % 8), y: 16 * Math.floor(i / 8), w: 16, h: 16 });
      assert.ok(fs.existsSync(path.join(result.cropsDir, file)));
    });
    const boxes = result.crops.map((c) => ({ ...c.region, label: "长".repeat(5000) }));
    const large = boundedJson(call("iris_crop", { ref: result.sha256, boxes, pack: false }).text);
    assert.equal(large.crops.length, 32);
    assert.equal(large.labelsOmitted, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("32 crops keep all regions and recovery flags under two maximally escaped diagnostics", t => {
  const { vaultDir, png, call } = fixture(t, 32);
  const ref = png("crop-double-fault", 1200, 1100);
  const boxes = Array.from({ length: 32 }, (_, i) => ({ x: 1000 + i, y: 1000, w: 100, h: 100 }));
  const pendingError = "\u0001".repeat(240), lockError = "\u0002".repeat(240);
  t.mock.method(IrisVault.prototype, "removeIntent", () => { throw new Error(pendingError); });
  const rmdir = fs.rmdirSync;
  const lock = new IrisVault(vaultDir).lockPath;
  let releases = 0;
  const unlock = t.mock.method(fs, "rmdirSync", dir => {
    if (dir === lock && ++releases === 3) throw new Error(lockError); // publish release, after ingest and preflight
    rmdir(dir);
  });
  const result = call("iris_crop", { ref, boxes, pack: false });
  unlock.mock.restore();
  assert.equal(releases, 3);
  assert.equal(result.count, 32);
  assert.deepEqual(result.crops.map(c => c.region), boxes);
  assert.equal(new Set(result.crops.map(c => c.file)).size, 32);
  assert.equal(result.relativeToVault, true);
  for (const { file } of result.crops) assert.ok(fs.existsSync(path.join(vaultDir, result.cropsDir, file)));
  assert.equal(result.archiveCommitted, true);
  assert.equal(result.noteCommitted, true);
  assert.equal(result.indexUpdated, true);
  assert.equal(result.pendingRecovery, true);
  assert.equal(result.lockReleased, false);
  assert.equal(result.lockRecovery, "offline-lock-recovery");
  assert.equal(result.retryable, false);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify({ ...result, pendingError, lockError })) > MAX_INLINE_BYTES);
});

test("Stdio MCP: real entrypoint, negotiated session, batches, errors, provenance and bounded UTF-8", async (t) => {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-mcp-")));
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
  const directory = result(10);
  const date = directory.items[0].date;
  assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(directory, {
    matched: 1, scanned: 1, items: [{ ref: sha.slice(0, 12), date, title: "board.png" }], nextCursor: null,
  });
  assert.equal(replies.find(r => r.id === 11).error.code, -32602);
  assert.equal(result(12).aiTitle, "字".repeat(159) + "🙂");
  assert.equal(result(13).truncated, true);
  assert.ok(result(13).fullPath);
  assert.equal(result(14).truncated, true);
  assert.equal(result(14).items.length, 20);
  assert.equal(result(14).succeeded, 20);
  assert.equal(result(14).failed, 0);
  assert.ok(result(14).items.every((item, i) => item.i === i && item.ok && item.shortId === sha.slice(0, 12)));
});

function session(vaultDir) {
  const { handlePayload: run } = createMcpHandler();
  run({ jsonrpc: "2.0", id: 1, method: "initialize", params: initParams });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  let id = 1;
  const request = (name, args) => ({
    jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: { vaultDir, ...args } },
  });
  const body = reply => boundedJson(reply.result.content[0].text);
  return { run, request, body };
}

test("inspect: every slot survives 1..20 items, long metadata, partial and total failure", t => {
  const { vaultDir, png, inspect, call, tmp } = fixture(t);
  const [image] = inspect([png("ok", 12, 15)]);
  call("iris_note", { ref: image.sha256, tags: ["🙂".repeat(3000)] });
  const missing = path.join(tmp, "not-an-image.png");
  for (let n = 1; n <= 20; n++) {
    const paths = [...Array(n - 1).fill(image.sha256), missing];
    const reply = executeTool("iris_inspect", { vaultDir, paths });
    const result = boundedJson(reply.text);
    assert.equal(reply.isError, n === 1);
    assert.equal(result.count, n);
    assert.equal(result.succeeded, n - 1);
    assert.equal(result.failed, 1);
    assert.equal(result.overviewFailed, 0);
    assert.equal(result.partial, n > 1);
    assert.equal(result.truncated, n > 1);
    assert.equal(result.items.length, n);
    assert.ok(result.items.every((item, i) => item.i === i && item.ok === (i < n - 1)));
    assert.ok(result.items.slice(0, -1).every(item => item.shortId === image.shortId));
    assert.ok(result.items.at(-1).code);
    assert.ok(result.items.at(-1).error);
  }
  const paths = Array(20).fill(path.join(tmp, "图".repeat(350)));
  const failed = executeTool("iris_inspect", { vaultDir, paths });
  assert.equal(failed.isError, true);
  const all = boundedJson(failed.text);
  assert.equal(all.failed, 20);
  assert.equal(all.items.length, 20);
  assert.ok(all.items.every((item, i) => item.i === i && !item.ok && item.code && item.error));
});

test("H3: 15/19/20 plain SHA slots keep every routing decision and actionable path without fake previews", t => {
  const { vaultDir, png, tmp, inspect, call } = fixture(t);
  const gif = path.join(tmp, "unsupported.gif");
  fs.writeFileSync(gif, Buffer.from("47494638396100104000000000", "hex"));
  const [verified, direct, unsupported] = inspect([png("note", 11, 12), png("direct", 13, 14), gif]);
  call("iris_note", { ref: verified.sha256, level: "verified-1:1", content: "verified",
    tags: ["图🙂\u0001".repeat(900)] });
  const single = call("iris_inspect", { paths: [verified.sha256] });
  assert.equal(single.truncated, true);
  assert.equal(single.items[0].verifiedScope, "full");
  assert.equal(single.items[0].verifiedScopeSource, "explicit");
  assert.equal(single.items[0].verifiedAreaRatio, 1);
  const originals = [{ ...verified, noteStatus: "verified-1:1" }, direct, unsupported];
  for (const count of [15, 19, 20]) {
    const rows = Array.from({ length: count }, (_, i) => originals[i % 3]);
    rows[count - 1] = unsupported; // both routing flags are false in the final slot
    const report = call("iris_inspect", { paths: rows.map(row => row.sha256) });
    assert.deepEqual([report.truncated, report.count, report.succeeded, report.failed], [true, count, count, 0]);
    assert.equal(report.items.length, count);
    for (const [i, item] of report.items.entries()) {
      const original = rows[i];
      assert.deepEqual([item.i, item.ok, item.shortId, item.deduplicated], [i, true, original.shortId, true]);
      assert.equal(item.verifiedScope, original.noteStatus === "verified-1:1" ? undefined : "none");
      for (const key of ["sha256", "noteStatus", "fitsLosslessReadFile", "pixelOpsSupported"]) {
        assert.equal(item[key], original[key], key + " at " + i);
      }
      for (const key of ["pixelExact", "pagesPixelExact", "maxNoteLevel", "overviewLayout", "overviewPath"]) {
        assert.ok(!(key in item), key);
      }
      for (const key of ["blobPath", "notePath"]) {
        if (item[key] || (key === "notePath" ? original.noteStatus === "verified-1:1" : original.fitsLosslessReadFile)) {
          assert.equal(report.relativeToVault ? path.join(vaultDir, item[key]) : item[key], original[key]);
        }
      }
    }
    assert.equal(report.items.at(-1).fitsLosslessReadFile, false);
    assert.equal(report.items.at(-1).pixelOpsSupported, false);
  }
});

test("H3: escaped failures cannot crowd out later commit facts, false routing flags or the retry SHA", t => {
  const { vaultDir, call } = fixture(t);
  const huge = '\u0001\n"\\中文🙂'.repeat(600);
  const rows = Array.from({ length: 20 }, (_, i) => ({
    sha256: i.toString(16).padStart(12, "0").padEnd(64, "a"), bytes: 123,
    blobPublished: true, archiveCommitted: true, noteCommitted: true, indexUpdated: false, deduplicated: false,
    code: "PENDING_RECOVERY", recoveryRequired: true,
    pendingRecovery: true, recovery: "rebuild-index", retryable: false, indexError: huge,
    noteStatus: "overview", fitsLosslessReadFile: false, pixelOpsSupported: false,
    pixelOpsReason: huge, tags: [huge], recommendation: huge,
  }));
  rows[0] = { error: huge, input: huge, code: "ENOENT" };
  rows[1] = { error: "\0".repeat(240), input: huge, code: "NOTE_COMMIT_FAILED",
    noteCommitted: false, blobPublished: true, pendingRecovery: true, retryable: false };
  const last = rows.at(-1);
  Object.assign(last, { code: "RENDER_FAILED", renderCompleted: false, overviewError: huge,
    retryBy: "sha256", retryAfterMs: 0, recoveryRequired: true, lockReleased: false,
    lockRecovery: "offline-lock-recovery", lockError: huge, pendingError: huge });
  t.mock.method(IrisVault.prototype, "inspect", () => rows);
  const report = call("iris_inspect", { vaultDir, paths: Array(20).fill("x") });
  assert.deepEqual([report.truncated, report.partial, report.failed, report.overviewFailed], [true, true, 2, 1]);
  assert.equal(report.items.length, 20);
  for (const [i, item] of report.items.entries()) {
    assert.equal(item.i, i);
    assert.equal(item.ok, i > 1);
    if (!item.ok) assert.ok(item.error.trim());
    for (const key of ["code", "blobPublished", "archiveCommitted", "noteCommitted", "indexUpdated", "deduplicated",
      "pendingRecovery", "recovery", "retryable", "noteStatus", "fitsLosslessReadFile", "pixelOpsSupported",
      "renderCompleted", "retryBy", "retryAfterMs", "recoveryRequired", "lockReleased", "lockRecovery"]) {
      assert.equal(item[key], rows[i][key], key + " at " + i);
    }
  }
  assert.ok(report.items.slice(2, -1).some(item => !item.sha256), "must be too tight for all full digests");
  assert.ok(report.items.at(-1).overviewError.trim());
  assert.equal(report.items.at(-1).sha256, last.sha256);
});

test("inspect: recovery details outrank large tags and diagnostics in the final slot", t => {
  const { vaultDir } = fixture(t);
  const huge = "x".repeat(30000);
  const rows = Array.from({ length: 20 }, (_, i) => ({
    sha256: i.toString(16).padStart(64, "0"), noteCommitted: true, archiveCommitted: true, indexUpdated: true,
    tags: [huge], deduplicated: false, noteStatus: "overview", verifiedScope: "none",
  }));
  Object.assign(rows.at(-1), {
    indexUpdated: false, recovery: "rebuild-index", retryable: false, pendingRecovery: true,
    lockReleased: false, lockRecovery: "offline-lock-recovery", lockError: huge,
  });
  t.mock.method(IrisVault.prototype, "inspect", () => rows);
  const reply = executeTool("iris_inspect", { vaultDir, paths: Array(20).fill("x") });
  const result = boundedJson(reply.text);
  assert.equal(reply.isError, false);
  assert.equal(result.partial, true);
  assert.equal(result.items.length, 20);
  assert.ok(result.items.every(item => item.verifiedScope === "none"));
  const last = result.items.at(-1);
  assert.equal(last.i, 19);
  assert.equal(last.indexUpdated, false);
  assert.equal(last.noteCommitted, true);
  assert.equal(last.pendingRecovery, true);
  assert.equal(last.lockReleased, false);
  assert.equal(last.lockRecovery, "offline-lock-recovery");
  assert.equal(last.recovery, "rebuild-index");
  assert.equal(last.retryable, false);
});

test("implicit note reads reject ambiguous source-only fields and empty tags before opening the vault", t => {
  const { vaultDir, png, call } = fixture(t);
  const ref = png("ambiguous", 12, 9);
  for (const extra of [{ model: "m" }, { client: "reader" }, { conversationId: "t" }, { tags: [] }]) {
    assert.throws(() => call("iris_note", { ref, ...extra }), InvalidParamsError);
    assert.throws(() => resolveNoteAction(extra), InvalidParamsError);
  }
  assert.equal(fs.existsSync(vaultDir), false);
  assert.equal(resolveNoteAction({ ref }), "read");
  assert.equal(resolveNoteAction({ ref, tags: ["tag"] }), "meta");
  assert.equal(resolveNoteAction({ ref, content: "note", level: "overview", model: "m" }), "append");
});

test("note read excludes write fields, prioritizes intact observations and marks only oversized text", t => {
  const { vaultDir, png, call } = fixture(t);
  const ref = png("note-read", 200, 100);
  for (const extra of [
    { content: "text" }, { aiTitle: "" }, { summary: "s" }, { project: "p" }, { tags: [] },
    { model: "m" }, { conversationId: "c" }, { client: "write" }, { full: false },
  ]) assert.throws(() => call("iris_note", { action: "read", ref, ...extra }), InvalidParamsError);
  assert.equal(fs.existsSync(vaultDir), false);
  const text = "正文🙂".repeat(280);
  const row = { level: "overview", content: text };
  const { sha256, notePath } = call("iris_note", { ref, observations: [row, row, row], tags: ["y".repeat(10000)] });
  const read = () => call("iris_note", { action: "read", ref: sha256 });
  const page = read();
  assert.equal(page.truncated, true);
  assert.equal(page.omittedObservations, 1);
  assert.deepEqual(page.note.observations.map(item => item.id), ["obs_2", "obs_3"]);
  assert.ok(page.note.observations.every(item => item.text === text && !item.textTruncated));
  const huge = '中"🙂\n'.repeat(3500).trim();
  const region = { x: 1, y: 2, w: 3, h: 4 };
  call("iris_note", { ref: sha256, level: "verified-1:1", content: huge, region });
  const shortened = read();
  assert.equal(shortened.notePath, notePath);
  assert.equal(shortened.omittedObservations, 3);
  const [obs] = shortened.note.observations;
  assert.equal(obs.id, "obs_4");
  assert.equal(obs.level, "verified-1:1");
  assert.deepEqual(obs.region, region);
  assert.equal(obs.originalTextBytes, Buffer.byteLength(huge));
  assert.equal(obs.textTruncated, true);
  assert.ok(obs.text.endsWith("...") && huge.startsWith(obs.text.slice(0, -3)));
  assert.equal(JSON.parse(fs.readFileSync(notePath, "utf8")).observations.at(-1).text, huge);
});

test("JSON-RPC batch protects crop, pages and inspect across aliases beyond grace; refreshes per physical vault", t => {
  const { vaultDir, png, tmp } = fixture(t, 4);
  const alias = path.join(tmp, "alias");
  fs.mkdirSync(vaultDir);
  fs.symlinkSync(vaultDir, alias, process.platform === "win32" ? "junction" : "dir");
  const other = path.join(tmp, "other");
  const ref = png("short", 130, 90);
  const strip = png("pages", 14, 330);
  const { run, request, body } = session(vaultDir);
  const original = IrisVault.prototype.pruneCrops;
  t.mock.method(IrisVault.prototype, "pruneCrops", function (...args) {
    const old = new Date(Date.now() - 20000);
    for (const name of fs.readdirSync(this.cropsDir)) fs.utimesSync(path.join(this.cropsDir, name), old, old);
    return original.apply(this, args);
  });
  const refresh = t.mock.method(IrisVault.prototype, "refreshOutputs");
  const replies = run([
    request("iris_crop", { ref, boxes: [{ x: 0, y: 0, w: 6, h: 10 }] }),
    request("iris_overview", { vaultDir: alias, ref: strip, layout: "pages", maxSide: 256, overlap: 0 }),
    request("iris_inspect", { paths: [ref], overview: true }),
    request("iris_overview", { vaultDir: alias, ref: png("over", 99, 101), layout: "single" }),
    request("iris_overview", { vaultDir: other, ref, layout: "single" }),
  ]);
  const [crop, pages, inspect, refused, separate] = replies.map(body);
  assert.equal(refresh.mock.callCount(), 2);
  assert.equal(pages.count, 2);
  assert.equal(replies[3].result.isError, true);
  assert.equal(refused.code, "CACHE_BUSY");
  assert.equal(refused.archiveCommitted, true);
  assert.equal(refused.renderCompleted, false);
  assert.equal(refused.retryBy, "sha256");
  assert.equal(refused.retryAfterMs, undefined);
  const expected = [
    crop.crops[0].outputPath, ...pages.pages.map(p => path.join(pages.cropsDir, pages.filePrefix + p.suffix)),
    inspect.items[0].overviewPath, separate.outputPath,
  ];
  for (const file of expected) assert.ok(Date.now() - fs.statSync(file).mtimeMs < 5000);
  assert.ok(!JSON.stringify(replies).includes(".png.sha256"));
});

test("batch expiry preserves archive receipts and leaves other vaults and direct-blob output intact", t => {
  const { vaultDir, png, tmp } = fixture(t, 10);
  const ref = png("expire", 170, 100);
  const { run, request, body } = session(vaultDir);
  const refresh = IrisVault.prototype.refreshOutputs;
  const key = new IrisVault(vaultDir).physicalKey;
  t.mock.method(IrisVault.prototype, "refreshOutputs", function (paths) {
    if (this.physicalKey === key) for (const file of paths) fs.unlinkSync(file);
    return refresh.call(this, paths);
  });
  const replies = run([
    request("iris_overview", { ref }),
    request("iris_crop", { ref, grid: { cols: 2, rows: 1, overlap: 0 } }),
    request("iris_overview", { ref, layout: "pages" }),
    request("iris_inspect", { paths: [ref], overview: true }),
    request("iris_overview", { ref, vaultDir: path.join(tmp, "other") }),
    request("iris_overview", { ref, ruler: false, layout: "single" }),
  ]);
  const data = replies.map(body);
  for (const [i, failure] of data.slice(0, 3).entries()) {
    assert.equal(replies[i].result.isError, true);
    assert.equal(failure.code, "OUTPUT_EXPIRED");
    assert.equal(failure.archiveCommitted, true);
    assert.equal(failure.noteCommitted, true);
    assert.equal(failure.retryBy, "sha256");
    assert.equal(failure.renderCompleted, false);
    assert.ok(failure.sha256);
    assert.ok(!failure.outputPath && !failure.crops && !failure.pages);
  }
  const report = data[3];
  assert.equal(report.partial, true);
  assert.equal(report.overviewFailed, 1);
  assert.equal(report.failed, 0);
  assert.equal(report.items[0].code, "OUTPUT_EXPIRED");
  assert.equal(report.items[0].archiveCommitted, true);
  assert.equal(report.items[0].overviewPath, undefined);
  assert.ok(fs.existsSync(data[4].outputPath));
  assert.equal(data[5].strategy, "direct-blob");
  assert.ok(fs.existsSync(data[5].outputPath));
});

test("MCP crop contract: 60 always default, 120 suggested, grid expands each side", t => {
  const { png, call } = fixture(t);
  const schema = TOOLS.find(tool => tool.name === "iris_crop").inputSchema;
  assert.match(schema.properties.overlap.description, /defaults to 60.*consider 120.*2×overlap/);
  const ref = png("long-grid", 96, 2400);
  for (const [args, overlap] of [
    [{ grid: { cols: 1, rows: 2 } }, 2 * 60],
    [{ boxes: [{ x: 0, y: 0, w: 96, h: 2400 }] }, 60],
  ]) {
    const separate = call("iris_crop", { ref, ...args, pack: false });
    assert.equal(separate.crops.length, 2);
    const regions = separate.crops.map(item => item.region);
    const [first, second] = regions;
    assert.equal(first.y + first.h - second.y, overlap);
    const packed = call("iris_crop", { ref: separate.sha256, ...args });
    assert.equal(packed.crops.length, 1);
    assert.equal(packed.regionCount, 2);
    assert.deepEqual(packed.crops[0].packedRegions.map(item => item.region), regions);
  }
});

test("MCP late index + unlock failure preserves both recovery instructions and blocks replay in the same batch", t => {
  const { vaultDir, png, call } = fixture(t, 1);
  const { run, body, request } = session(vaultDir);
  const ref = png("commit", 123, 12);
  call("iris_overview", { ref: png("warm", 120, 12) });
  const save = t.mock.method(IrisVault.prototype, "saveIndex", () => { throw new Error("index failure"); });
  const remove = fs.rmdirSync;
  const locked = t.mock.method(fs, "rmdirSync", function (file, ...args) {
    if (String(file) === path.join(vaultDir, ".vault.lock")) throw new Error("lock removal failure");
    return remove.call(this, file, ...args);
  });
  const replies = run([
    request("iris_overview", { ref }),
    request("iris_note", { ref, level: "overview", content: "Do not append" }),
  ]);
  locked.mock.restore();
  save.mock.restore();
  assert.ok(replies.every(reply => reply.result.isError));
  const [failure, blocked] = replies.map(body);
  assert.equal(failure.code, "INDEX_RECOVERY_REQUIRED");
  assert.equal(failure.noteCommitted, true);
  assert.equal(failure.indexUpdated, false);
  assert.equal(failure.pendingRecovery, true);
  assert.equal(failure.recovery, "rebuild-index");
  assert.equal(failure.lockReleased, false);
  assert.equal(failure.lockRecovery, "offline-lock-recovery");
  assert.equal(failure.retryable, false);
  assert.equal(failure.retryBy, undefined);
  assert.equal(failure.retryAfterMs, undefined);
  assert.equal(blocked.code, "LOCK_RECOVERY_REQUIRED");
  const vault = new IrisVault(vaultDir);
  const note = vault.loadNoteDoc(failure.sha256);
  assert.equal(note.seenCount, 1);
  assert.equal(note.observations.length, 0);
  assert.ok(fs.existsSync(vault.lockPath));
});

test("MCP batch carries final refresh lock failure through bounded 32-page results", t => {
  const { vaultDir, png } = fixture(t, 32);
  const { run, body, request } = session(vaultDir);
  const ref = png("32pages", 257, 4489);
  const refresh = IrisVault.prototype.refreshOutputs;
  t.mock.method(IrisVault.prototype, "refreshOutputs", function (paths) {
    return {
      ...refresh.call(this, paths), lockReleased: false, lockRecovery: "offline-lock-recovery",
      lockError: "故障".repeat(120), retryable: false,
    };
  });
  const [reply] = run([request("iris_overview", { ref, layout: "pages", maxSide: 256 })]);
  const data = body(reply);
  assert.equal(data.pages.length, 32);
  assert.equal(data.lockReleased, false);
  assert.equal(data.lockRecovery, "offline-lock-recovery");
  assert.equal(data.retryable, false);
  assert.equal(data.archiveCommitted, true);
  assert.equal(data.indexUpdated, true);
});

test("32 pages survive pending cleanup and final unlock errors without hiding a committed sibling note", t => {
  const { vaultDir, tmp } = fixture(t, 32);
  const { run, body, request } = session(vaultDir);
  const vault = new IrisVault(vaultDir);
  // Five-digit source coordinates and a real EXIF warning put even the
  // relative manifest over budget with the two maximal diagnostics.
  const ref = path.join(tmp, "pages-double-fault.jpg");
  const width = 100, height = 34000;
  const exifBuffer = Buffer.from("45786966000049492a0008000000010012010300010000000600000000000000", "hex");
  fs.writeFileSync(ref, jpeg.encode({ width, height, data: Buffer.alloc(width * height * 4), exifBuffer }).data);
  const options = { layout: "pages", maxSide: 1200 };
  const plan = planOverviewLayout([width, height], options);
  const diagnostic = "🧭".repeat(240);
  assert.equal(Buffer.byteLength(diagnostic), 960);
  const unlink = fs.unlinkSync, rmdir = fs.rmdirSync;
  let injected = false, delivering = false;
  const pending = t.mock.method(fs, "unlinkSync", file => {
    if (!injected && path.dirname(String(file)) === vault.pendingDir) {
      injected = true;
      throw new Error(diagnostic);
    }
    unlink(file);
  });
  const refresh = IrisVault.prototype.refreshOutputs;
  t.mock.method(IrisVault.prototype, "refreshOutputs", function (...args) {
    delivering = true;
    return refresh.apply(this, args);
  });
  const unlock = t.mock.method(fs, "rmdirSync", dir => {
    if (delivering && dir === vault.lockPath) throw new Error(diagnostic);
    rmdir(dir);
  });
  const replies = run([
    request("iris_overview", { ref, ...options }),
    request("iris_note", { ref, level: "overview", content: "must retain receipt" }),
  ]);
  pending.mock.restore();
  unlock.mock.restore();
  assert.equal(replies.length, 2);
  const [pages, receipt] = replies.map(body);
  assert.equal(pages.count, 32);
  assert.equal(pages.truncated, true);
  assert.deepEqual(pages.pages, plan.pages.map(page => ({ ...page, cached: false })));
  assert.ok(pages.filePrefix.startsWith(pages.sha256));
  assert.equal(pages.relativeToVault, true);
  assert.equal(pages.pixelExact, plan.pixelExact);
  assert.equal(pages.maxNoteLevel, plan.maxNoteLevel);
  assert.equal(pages.pendingRecovery, true);
  assert.equal(pages.lockReleased, false);
  assert.equal(pages.lockRecovery, "offline-lock-recovery");
  assert.equal(pages.retryable, false);
  assert.equal(pages.archiveCommitted, true);
  assert.equal(pages.indexUpdated, true);
  assert.equal(receipt.sha256, pages.sha256);
  assert.equal(receipt.noteCommitted, true);
  assert.equal(receipt.indexUpdated, true);
  assert.equal(receipt.firstId, "obs_1");
  assert.equal(vault.loadNoteDoc(receipt.sha256).observations.length, 1);
  const extra = boundedJson(serializePages({
    ...pages, pendingError: diagnostic, lockError: diagnostic, indexError: diagnostic,
    recovery: "rebuild-index", indexUpdated: false,
  }, vaultDir));
  assert.deepEqual(extra.pages, pages.pages);
  assert.equal(extra.recovery, "rebuild-index");
  assert.equal(extra.indexUpdated, false);
  assert.equal(extra.lockRecovery, pages.lockRecovery);
});

test("an exception reviewing one RPC result cannot discard a same-vault output or a note receipt", t => {
  const { vaultDir, png } = fixture(t);
  const { run, body, request } = session(vaultDir);
  const ref = png("review", 128, 32);
  const refresh = IrisVault.prototype.refreshOutputs;
  t.mock.method(IrisVault.prototype, "refreshOutputs", function (...args) {
    const review = refresh.apply(this, args);
    const has = review.expired.has.bind(review.expired);
    review.expired.has = file => {
      if (file.includes("_ov_") && !fs.existsSync(this.lockPath)) throw new Error("injected final review error");
      return has(file);
    };
    return review;
  });
  const replies = run([
    request("iris_overview", { ref }),
    request("iris_crop", { ref, grid: { cols: 1, rows: 1 } }),
    request("iris_note", { ref, level: "overview", content: "confirmed" }),
  ]);
  const [expired, crop, receipt] = replies.map(body);
  assert.ok(replies[0].result.isError);
  assert.equal(expired.code, "OUTPUT_EXPIRED");
  assert.equal(expired.archiveCommitted, true);
  assert.equal(expired.outputPath, undefined);
  assert.ok(fs.existsSync(crop.crops[0].outputPath));
  assert.equal(receipt.noteCommitted, true);
  assert.equal(receipt.lastId, "obs_1");
});

for (const [tool, options, reason] of [
  ["iris_crop", { boxes: [{ x: 12, y: 0, w: 1, h: 1 }] }, /empty intersection/],
  ["iris_overview", { layout: "pages", maxSide: 256 }, /PAGE_LIMIT_EXCEEDED/],
]) {
  test(`F1-01: SHA ${tool} planning error preserves failed recovery unlock and blocks the next write`, t => {
    const { vaultDir, png } = fixture(t);
    const { run, request, body } = session(vaultDir);
    const vault = new IrisVault(vaultDir);
    const { sha256: ref } = vault.ingestFile(png("pending", 12, 4473));
    const fault = t.mock.method(vault, "saveIndex", () => { throw new Error("projection interrupted"); });
    const receipt = vault.appendNote(ref, { level: "overview", content: "recorded once" });
    fault.mock.restore();
    assert.equal(receipt.pendingRecovery, true);
    assert.equal(vault.readIntent(vault.pendingFiles()[0]).kind, "reindex");
    const remove = fs.rmdirSync;
    const unlock = t.mock.method(fs, "rmdirSync", dir => {
      if (dir === vault.lockPath) throw new Error("recovery unlock failed");
      return remove(dir);
    });
    // Fail fast if the dispatcher reaches a second write instead of rejecting it before lock acquisition.
    const writes = t.mock.method(IrisVault.prototype, "appendNote", () => { throw new Error("unexpected write"); });
    const [invalid, next] = run([
      request(tool, { ref, ...options }),
      request("iris_note", { ref, level: "overview", content: "must not run" }),
    ]);
    unlock.mock.restore();
    assert.equal(vault.pendingFiles().length, 0);
    assert.equal(vault.loadIndexRaw().items[ref].noteStatus, "overview");
    assert.equal(vault.loadNoteDoc(ref).observations.length, 1);
    assert.ok(fs.existsSync(vault.lockPath));
    assert.equal(invalid.error.code, -32602);
    assert.match(invalid.error.message, reason);
    const details = invalid.error.data;
    assert.equal(details?.lockReleased, false);
    assert.equal(details.lockRecovery, "offline-lock-recovery");
    assert.equal(details.retryable, false);
    if (tool === "iris_overview") {
      assert.equal(details.error, "PAGE_LIMIT_EXCEEDED");
      assert.equal(details.requiredPages, 33);
      assert.equal(details.limit, 32);
    }
    assert.equal(writes.mock.callCount(), 0);
    assert.equal(next.result.isError, true);
    assert.equal(body(next).code, "LOCK_RECOVERY_REQUIRED");
  });
}

test("an invalid region plus failed release marks the vault offline before -32602 and expires unconfirmed outputs", t => {
  const { vaultDir, png, tmp } = fixture(t);
  const { run, body, request } = session(vaultDir);
  const vault = new IrisVault(vaultDir);
  const ref = png("bad-region", 12, 16);
  const remove = fs.rmdirSync;
  let releaseCount = 0;
  const fault = t.mock.method(fs, "rmdirSync", dir => {
    // Path overview ingests, preflights and publishes. The fourth lock is the invalid append.
    if (dir === vault.lockPath && ++releaseCount === 4) throw new Error("failed to unlock invalid append");
    remove(dir);
  });
  const attempts = t.mock.method(IrisVault.prototype, "appendNote");
  const row = { ref, level: "overview", content: "never replay" };
  const replies = run([
    request("iris_overview", { ref }),
    request("iris_note", { ...row, region: { x: 12, y: 0, w: 5, h: 1 } }),
    request("iris_note", row),
    request("iris_note", { ...row, vaultDir: path.join(tmp, "other") }),
  ]);
  fault.mock.restore();
  assert.equal(releaseCount, 4);
  assert.equal(attempts.mock.callCount(), 2); // invalid append + unrelated vault, no lock attempt by the blocked request
  assert.equal(replies[1].error.code, -32602);
  assert.equal(replies[1].error.data.lockReleased, false);
  const blocked = body(replies[2]);
  assert.equal(blocked.code, "LOCK_RECOVERY_REQUIRED");
  assert.equal(blocked.lockRecovery, "offline-lock-recovery");
  assert.equal(blocked.retryable, false);
  const expired = body(replies[0]);
  assert.equal(expired.code, "OUTPUT_EXPIRED");
  assert.equal(expired.archiveCommitted, true);
  assert.equal(expired.noteCommitted, true);
  assert.equal(expired.lockReleased, false);
  assert.equal(expired.outputPath, undefined);
  assert.equal(vault.loadNoteDoc(expired.sha256).observations.length, 0);
  assert.equal(body(replies[3]).noteCommitted, true);
});

for (const phase of ["decode", "resolve path"]) {
  test(`P1-06: failed recovery unlock survives a second note's ${phase} error and blocks only that vault`, t => {
    const { tmp, vaultDir, png } = fixture(t);
    const { run, request, body } = session(vaultDir);
    const vault = new IrisVault(vaultDir);
    const a = vault.ingestFile(png("pending", 12, 14));
    const b = vault.ingestFile(png("unreadable", 13, 14));
    const interrupted = t.mock.method(vault, "saveIndex", () => { throw new Error("projection interrupted"); });
    const receipt = vault.appendNote(a.sha256, { level: "overview", content: "recover A once" });
    interrupted.mock.restore();
    assert.equal(receipt.pendingRecovery, true);
    assert.equal(vault.readIntent(vault.pendingFiles()[0]).kind, "reindex");

    if (phase === "decode") {
      fs.writeFileSync(b.notePath, Buffer.from([0xff]));
    } else {
      const absPath = IrisVault.prototype.absPath;
      t.mock.method(IrisVault.prototype, "absPath", function (rel) {
        if (rel === vault.noteRelPath(b.sha256)) {
          throw Object.assign(new Error("note path unavailable"), { code: "EIO", details: { sha256: b.sha256 } });
        }
        return absPath.call(this, rel);
      });
    }
    const remove = fs.rmdirSync;
    const unlock = t.mock.method(fs, "rmdirSync", dir => {
      if (dir === vault.lockPath) throw new Error("recovery unlock failed");
      return remove(dir);
    });
    const loads = t.mock.method(IrisVault.prototype, "loadIndex");
    const reads = t.mock.method(IrisVault.prototype, "loadIndexReadOnly");
    const [failed, blocked, other] = run([
      request("iris_note", { action: "read", ref: b.sha256 }),
      request("iris_index", { fields: [] }),
      request("iris_index", { fields: [], vaultDir: path.join(tmp, "other") }),
    ]);
    unlock.mock.restore();
    assert.equal(vault.pendingFiles().length, 0);
    assert.equal(vault.loadIndexRaw().items[a.sha256].noteStatus, "overview");
    assert.ok(fs.existsSync(vault.lockPath));
    assert.equal(failed.result.isError, true);
    const error = body(failed);
    assert.equal(error.code, phase === "decode" ? "ERR_ENCODING_INVALID_ENCODED_DATA" : "EIO");
    if (phase !== "decode") assert.equal(error.sha256, b.sha256);
    assert.equal(error.lockReleased, false);
    assert.equal(error.lockRecovery, "offline-lock-recovery");
    assert.equal(error.retryable, false);
    assert.equal(error.lockError, "recovery unlock failed");
    assert.equal(blocked.result.isError, true);
    assert.equal(body(blocked).code, "LOCK_RECOVERY_REQUIRED");
    assert.equal(other.result.isError, false);
    assert.equal(body(other).matched, 0);
    assert.equal(loads.mock.callCount(), 1); // only iris_note may recover
    assert.equal(reads.mock.callCount(), 1); // only the unrelated vault
    assert.equal(reads.mock.calls[0].this.root, path.join(tmp, "other"));
  });
}

test("H6: iris_index stats rejects real pending recovery without locking, mutating or logging", t => {
  const { vaultDir, png } = fixture(t);
  const vault = new IrisVault(vaultDir);
  const { sha256 } = vault.ingestFile(png("index", 12, 17));
  const pending = path.join(vault.pendingDir, sha256 + ".json");
  const intent = JSON.stringify({ schemaVersion: 1, kind: "reindex", operationId: "recovery", sha256 });
  fs.writeFileSync(pending, intent);
  const before = fs.readFileSync(vault.indexPath);
  const locks = t.mock.method(IrisVault.prototype, "withLock");
  const { run, request, body } = session(vaultDir);
  const response = run(request("iris_index", { stats: true }));
  assert.equal(response.result.isError, true);
  const { error, ...status } = body(response);
  assert.ok(error);
  assert.deepEqual(status, { code: "PENDING_RECOVERY", pendingRecovery: true, recovery: "rebuild-index", retryable: false });
  assert.equal(locks.mock.callCount(), 0);
  assert.equal(fs.readFileSync(pending, "utf8"), intent);
  assert.deepEqual(fs.readFileSync(vault.indexPath), before);
  assert.equal(fs.existsSync(vault.logsDir), false);
});

test("H6: iris_index stats packs oversized byClient separately from pending recovery", t => {
  const { vaultDir, png } = fixture(t);
  const vault = new IrisVault(vaultDir);
  const { bytes } = vault.ingestFile(png("index", 12, 17), { client: "😃".repeat(3000) });
  const read = t.mock.fn(options => vault.loadIndexRaw(options));
  t.mock.method(IrisVault, "forRequest", () => ({
    root: vault.root, assertIndexReadable() {}, loadIndexReadOnly: read, indexStats: vault.indexStats.bind(vault),
  }));
  const result = boundedJson(executeTool("iris_index", { vaultDir, stats: true }).text);
  assert.deepEqual(read.mock.calls.map(call => call.arguments), [[{ forQuery: true }]]);
  assert.equal(result.truncated, true);
  assert.equal(result.omittedClients, 1);
  assert.equal(result.totalItems, 1);
  assert.equal(result.totalBlobBytes, bytes);
  assert.deepEqual(result.byClient, {});
  assert.equal(result.items, undefined);
  assert.equal(result.lockReleased, undefined);
});

// Advance wall time only. Lock timeouts still use the real monotonic clock.
function delayedClock(t) {
  const NativeDate = Date;
  let extra = 0;
  globalThis.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [NativeDate.now() + extra])); }
    static now() { return NativeDate.now() + extra; }
  };
  t.after(() => { globalThis.Date = NativeDate; });
  return () => { extra += 6500; };
}

test("single-vault refresh takes one timestamp only after every slow digest check", t => {
  const { vaultDir, png } = fixture(t);
  const vault = new IrisVault(vaultDir);
  const paths = new Set(cropRef(vault, png("late", 256, 32), {
    grid: { cols: 2, rows: 1, overlap: 0 }, pack: false,
  }).crops.map(crop => crop.outputPath));
  assert.equal(paths.size, 2);
  const delay = delayedClock(t);
  const read = fs.readFileSync;
  let checks = 0, completed;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    const result = read(file, ...args);
    if (String(file).endsWith(".sha256")) {
      checks++;
      delay();
      completed = Date.now();
    }
    return result;
  });
  assert.equal(vault.refreshOutputs(paths).expired.size, 0);
  assert.equal(checks, 2);
  const times = [...paths].map(file => Math.round(fs.statSync(file).mtimeMs));
  assert.equal(times[0], times[1]);
  assert.ok(times[0] >= completed);
});

test("physical-order multi-vault delivery holds A against another process while B is slow and refreshes both last", t => {
  const { tmp, png } = fixture(t);
  const a = new IrisVault(path.join(tmp, "a"));
  const b = new IrisVault(path.join(tmp, "b"));
  const ref = png("parallel", 64, 37);
  const { run, request, body } = session(a.root);
  const refresh = IrisVault.prototype.refreshOutputs;
  const order = [];
  const delay = delayedClock(t);
  let competitor, completed;
  t.mock.method(IrisVault.prototype, "refreshOutputs", function (paths, opts) {
    order.push(this.physicalKey);
    if (this.physicalKey === b.physicalKey) {
      // Simulate an earlier output outside the grace window. A real peer
      // would evict it to make room if the first lock had been released.
      delay();
      for (const name of fs.readdirSync(a.cropsDir)) fs.utimesSync(path.join(a.cropsDir, name), 0, 0);
      const code = `
        import { IrisVault } from "./src/vault.mjs";
        import path from "node:path";
        const v = new IrisVault(process.argv[1], { maxCrops: 1, lockTimeoutMs: 40 });
        try { v.pruneCrops(new Set([path.join(v.cropsDir, "other.png")])); process.exitCode = 2; }
        catch (err) { if (!/Timed out/.test(err.message)) throw err; }
      `;
      competitor = spawnSync(process.execPath, ["--input-type=module", "-e", code, a.root], {
        cwd: REPO_ROOT, stdio: "inherit", timeout: 10_000, windowsHide: true,
      });
    }
    const review = refresh.call(this, paths, opts);
    completed = Date.now();
    return review;
  });
  const replies = run([b, a].map(vault => request("iris_overview", { ref, vaultDir: vault.root })));
  assert.deepEqual(order, [a.physicalKey, b.physicalKey]);
  assert.ifError(competitor.error);
  assert.equal(competitor.status, 0);
  const times = replies.map(reply => Math.round(fs.statSync(body(reply).outputPath).mtimeMs));
  assert.equal(times[0], times[1]);
  assert.ok(times[0] >= completed);
  assert.ok(!fs.existsSync(a.lockPath) && !fs.existsSync(b.lockPath));
});

test("F1-02: delayed successful releases let a peer evict B before A unlocks; never deliver stale paths", t => {
  const { tmp, png } = fixture(t);
  const [a, b] = ["a", "b"].map(name => new IrisVault(path.join(tmp, name)));
  const { run, request, body } = session(a.root);
  const ref = png("slow-release", 41, 32);
  const released = [];
  const rmdir = fs.rmdirSync;
  let delivering = false, peer, file;
  const refresh = IrisVault.prototype.refreshOutputs;
  t.mock.method(IrisVault.prototype, "refreshOutputs", function (paths, opts) {
    if (this.physicalKey === b.physicalKey) {
      [file] = paths;
      delivering = true;
    }
    return refresh.call(this, paths, opts);
  });
  const unlock = t.mock.method(fs, "rmdirSync", dir => {
    if (!delivering || (dir !== b.lockPath && dir !== a.lockPath)) return rmdir(dir);
    if (dir === b.lockPath) {
      rmdir(dir);
      released.push(dir);
      sleepSync(2550);
      return;
    }
    sleepSync(2550);
    // The other process uses the real filesystem clock and LRU. Neither
    // the mtime nor the file itself is modified by this test process.
    const code = `
      import { IrisVault } from "./src/vault.mjs";
      import path from "node:path";
      const v = new IrisVault(process.argv[1], { maxCrops: 1, lockTimeoutMs: 100 });
      if (v.pruneCrops(new Set([path.join(v.cropsDir, "new.png")])) !== 1) process.exitCode = 2;
    `;
    peer = spawnSync(process.execPath, ["--input-type=module", "-e", code, b.root], {
      cwd: REPO_ROOT, stdio: "inherit", timeout: 5000, windowsHide: true,
    });
    rmdir(dir);
    released.push(dir);
  });
  const replies = run([b, a].map(vault => request("iris_overview", { ref, vaultDir: vault.root })));
  unlock.mock.restore();
  assert.deepEqual(released, [b.lockPath, a.lockPath]);
  assert.ifError(peer.error);
  assert.equal(peer.status, 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(file + ".sha256"), false);
  for (const reply of replies) {
    const result = body(reply);
    assert.equal(result.code, "OUTPUT_EXPIRED");
    assert.equal(reply.result.isError, true);
    assert.equal(result.archiveCommitted, true);
    assert.equal(result.noteCommitted, true);
    assert.equal(result.indexUpdated, true);
    assert.equal(result.retryBy, "sha256");
    assert.equal(result.outputPath, undefined);
  }
});

test("F1-03: B and C share one short delivery wait while a real writer waits for A", async t => {
  const { tmp, png } = fixture(t);
  const [a, b, c] = ["a", "b", "c"].map(name => new IrisVault(path.join(tmp, name)));
  const { run, request, body } = session(a.root);
  const ref = png("contended", 54, 12);
  const sha = sha256Buffer(fs.readFileSync(ref));
  const refresh = IrisVault.refreshOutputGroups;
  const mkdir = fs.mkdirSync;
  let delivery = false, started, elapsed, writer;
  const attempts = new Map([[b.lockPath, 0], [c.lockPath, 0]]);
  t.mock.method(IrisVault, "refreshOutputGroups", groups => {
    // All three renders succeeded; B/C become busy only at delivery.
    mkdir(b.lockPath);
    mkdir(c.lockPath);
    delivery = true;
    started = performance.now();
    refresh(groups);
    elapsed = performance.now() - started;
    delivery = false;
  });
  t.mock.method(fs, "mkdirSync", (dir, ...args) => {
    if (delivery && attempts.has(dir)) {
      attempts.set(dir, attempts.get(dir) + 1);
      if (!writer) {
        const code = `
          import fs from "node:fs";
          import { IrisVault } from "./src/vault.mjs";
          const v = new IrisVault(process.argv[1]); // default 10s write timeout
          const contended = fs.existsSync(v.lockPath);
          const receipt = v.appendNote(process.argv[2], { level: "overview", content: "peer" });
          console.log(JSON.stringify({ contended, receipt }));
        `;
        writer = runNode(tmp, ["--input-type=module", "-e", code, a.root, sha]);
      }
    }
    return mkdir(dir, ...args);
  });
  const replies = run([c, b, a].map(vault => request("iris_overview", { ref, vaultDir: vault.root })));
  const { contended, receipt } = JSON.parse(await writer);
  assert.ok(contended && receipt.noteCommitted && receipt.indexUpdated);
  assert.equal(receipt.firstId, "obs_1");
  assert.ok(elapsed < 2000, `Shared delivery wait took ${elapsed} ms`);
  assert.ok(attempts.get(b.lockPath) > 1);
  assert.equal(attempts.get(c.lockPath), 1); // expired budget: non-blocking attempt only
  assert.ok(!fs.existsSync(a.lockPath) && fs.existsSync(b.lockPath) && fs.existsSync(c.lockPath));
  for (const reply of replies.slice(0, 2)) {
    const result = body(reply);
    assert.equal(reply.result.isError, true);
    assert.equal(result.code, "OUTPUT_EXPIRED");
    assert.equal(result.archiveCommitted, true);
    assert.equal(result.noteCommitted, true);
    assert.notEqual(result.retryable, true);
    assert.equal(result.outputPath, undefined);
  }
  assert.ok(fs.existsSync(body(replies[2]).outputPath));
});

test("H6: delivery VAULT_BUSY timeout never leaks retryable:true into committed receipts or healthy direct-blob rows", t => {
  const { tmp, png } = fixture(t);
  const vault = new IrisVault(path.join(tmp, "v1"));
  const big = png("big-derived", 2400, 1200);
  const small = png("small-direct", 320, 240);
  const { run, request, body } = session(vault.root);
  const origInspect = IrisVault.prototype.inspect;
  t.mock.method(IrisVault.prototype, "inspect", function (paths, opts, join) {
    const rows = origInspect.call(this, paths, opts, join);
    if (Array.isArray(rows) && rows.length === 2) {
      rows[1].overviewPath = rows[1].blobPath;
      rows[1].overviewStrategy = "direct-blob";
    }
    return rows;
  });
  const refresh = IrisVault.refreshOutputGroups;
  t.mock.method(IrisVault, "refreshOutputGroups", groups => {
    for (const group of groups.values()) fs.mkdirSync(group.vault.lockPath);
    try { return refresh(groups); }
    finally {
      for (const group of groups.values()) fs.rmSync(group.vault.lockPath, { recursive: true, force: true });
    }
  });
  const reply = run([request("iris_inspect", { paths: [big, small], overview: true })])[0];
  const res = body(reply);
  assert.equal(res.items.length, 2);
  const [derived, direct] = res.items;
  assert.equal(derived.code, "OUTPUT_EXPIRED");
  assert.equal(derived.archiveCommitted, true);
  assert.notEqual(derived.retryable, true);
  assert.equal(derived.retryBy, "sha256");
  assert.equal(derived.overviewPath, undefined);
  assert.equal(direct.ok, true);
  assert.equal(direct.code, undefined);
  assert.equal(direct.retryable, undefined);
  assert.ok(direct.overviewPath && fs.existsSync(direct.overviewPath));

  // Verify pendingRecovery:true + retryable:false is preserved under delivery lock timeout.
  const vault2 = new IrisVault(path.join(tmp, "v2"));
  const pendingBig = png("pending-derived", 2400, 1200);
  t.mock.method(IrisVault.prototype, "removeIntent", () => {
    throw Object.assign(new Error("remove failed"), { code: "EACCES" });
  });
  const pendingReply = run([request("iris_overview", { ref: pendingBig, vaultDir: vault2.root })])[0];
  const pendingBody = body(pendingReply);
  assert.equal(pendingBody.code, "OUTPUT_EXPIRED");
  assert.equal(pendingBody.archiveCommitted, true);
  assert.equal(pendingBody.pendingRecovery, true);
  assert.equal(pendingBody.retryable, false);
  assert.equal(pendingBody.retryBy, undefined);
});
