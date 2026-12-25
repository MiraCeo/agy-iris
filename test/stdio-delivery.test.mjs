import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { PNG } from "pngjs";
import { cropRef } from "../src/imaging.mjs";
import { createMcpHandler, executeTool, MAX_INLINE_BYTES, startStdioServer } from "../src/mcp-server.mjs";
import { readOperations } from "../src/operation-log.mjs";
import { IrisVault } from "../src/vault.mjs";
import { runNode } from "./run-node.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "iris-delivery-"));
  const old = process.env.AGY_IRIS_VAULT;
  process.env.AGY_IRIS_VAULT = path.join(root, "vault");
  t.after(() => {
    if (old === undefined) delete process.env.AGY_IRIS_VAULT;
    else process.env.AGY_IRIS_VAULT = old;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ref = path.join(root, "source.png");
  fs.writeFileSync(ref, PNG.sync.write(new PNG({ width: 51, height: 43 })));
  return { ref, vault: new IrisVault(undefined, { maxCrops: 1 }), other: new IrisVault(path.join(root, "other")) };
}

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: {
  protocolVersion: "2025-03-26", clientInfo: { name: "delivery", version: "1" }, capabilities: {},
} };
const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
const ping = { jsonrpc: "2.0", id: 2, method: "ping" };
const inputFor = (...requests) => Readable.from([requests.map(row => JSON.stringify(row)).join("\n") + "\n"]);
const crop = (id, ref, vault) => ({ jsonrpc: "2.0", id, method: "tools/call", params: {
  name: "iris_crop", arguments: { ref, vaultDir: vault.root, boxes: [{ x: 1, y: 1, w: 10, h: 10 }] },
} });

test("3.2-1: compact crop receipts retain mixed and all-hit diagnostics without the tile bodies", t => {
  const { vault, ref } = fixture(t);
  const run = createMcpHandler().handlePayload;
  run(init);
  run(ready);
  const request = crop(2, ref, vault);
  const { boxes } = request.params.arguments;
  const { sha256 } = cropRef(vault, ref, { boxes });
  boxes.push({ x: 5, y: 5, w: 8, h: 8, label: "private-label" });
  for (const cached of [false, true]) {
    const delivery = run([request], { deferBatch: true });
    const [reply] = delivery.finish();
    const data = JSON.parse(reply.result.content[0].text);
    assert.equal(data.crops.length, 2);
    assert.ok(data.crops.every(tile => !("cached" in tile)));
    const expected = { source: "mcp", ref: sha256.slice(0, 8), strategy: "crop", cached };
    assert.deepEqual(delivery.events[0].diagnostics, expected);
    delivery.log();
    const [row] = readOperations(vault).items;
    assert.deepEqual({ source: row.source, ref: row.ref, strategy: row.strategy, cached: row.cached }, expected);
  }
});

test("3.2-1: single inspect uses the preview projection even when its bounded row loses layout and cache", t => {
  const { vault, ref } = fixture(t);
  const [preview] = vault.inspect([ref], { overview: true });
  const { sha256, shortId, overviewPath, overviewLayout, overviewCached, overviewStrategy } = preview;
  const row = { sha256, shortId, overviewPath, pixelOpsReason: "", tags: ["x".repeat(MAX_INLINE_BYTES)] };
  t.mock.method(IrisVault.prototype, "inspect", () => [row]);
  const args = { vaultDir: vault.root, paths: [ref], overview: true };
  // Fill the available space with a higher-priority field, independent of
  // the platform-specific lengths of the absolute vault and preview paths.
  const probe = executeTool("iris_inspect", args);
  row.pixelOpsReason = "x".repeat(MAX_INLINE_BYTES - Buffer.byteLength(probe.text));
  Object.assign(row, { overviewLayout, overviewCached, overviewStrategy });
  const run = createMcpHandler().handlePayload;
  run(init);
  run(ready);
  const [reply] = run([{ jsonrpc: "2.0", id: 2, method: "tools/call", params: {
    name: "iris_inspect", arguments: args,
  } }]);
  const report = JSON.parse(reply.result.content[0].text);
  assert.ok(report.truncated && report.items[0].ok);
  assert.ok(!("overviewCached" in report.items[0]) && !("overviewLayout" in report.items[0]));
  const [log] = readOperations(vault).items;
  assert.equal(log.source, "mcp");
  assert.equal(log.ref, sha256.slice(0, 8));
  assert.equal(log.strategy, "single");
  assert.equal(log.cached, false);
});

test("3.2-1: note reads log only a resolved ref, never the caller's unresolved hex prefix", t => {
  const { vault, ref } = fixture(t);
  const { sha256 } = vault.ingestFile(ref);
  const run = createMcpHandler().handlePayload;
  run(init);
  run(ready);
  const note = ref => run({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {
    name: "iris_note", arguments: { vaultDir: vault.root, action: "read", ref },
  } });
  assert.equal(note(sha256).result.isError, false);
  assert.equal(note("deadbeef").result.isError, true);
  const [failure, success] = readOperations(vault).items;
  assert.equal(success.ref, sha256.slice(0, 8));
  assert.ok(!("ref" in failure));
  for (const row of [success, failure]) {
    assert.equal(row.source, "mcp");
    assert.ok(!("cached" in row) && !("strategy" in row));
  }
});

test("P1-05 / P2-07: >5s of stdout backpressure expires an evicted crop, refreshes a survivor and logs final outcomes", async t => {
  const { vault, other, ref } = fixture(t);
  const output = new EventEmitter(), replies = [];
  output.write = (line, complete) => {
    replies.push(JSON.parse(line));
    queueMicrotask(complete);
    return replies.length !== 1; // first write completed but still waiting for drain
  };
  const input = inputFor(init, ready, [crop(2, ref, vault), crop(3, ref, other)]);
  const done = startStdioServer({ input, output });
  await tick();
  assert.equal(replies.length, 1);
  assert.equal(readOperations(vault).total, 0);
  assert.equal(fs.existsSync(vault.lockPath), false);
  const [sha256] = Object.keys(vault.loadIndexRaw().items);
  const file = path.join(vault.cropsDir, fs.readdirSync(vault.cropsDir).find(name => name.endsWith(".png")));
  assert.ok(fs.existsSync(file));
  await delay(5250);
  // A different writer really evicts the old result while stdout is blocked.
  cropRef(vault, sha256, { boxes: [{ x: 10, y: 10, w: 10, h: 10 }] });
  assert.ok(!fs.existsSync(file));
  const before = Date.now();
  output.emit("drain");
  await done;
  assert.equal(replies.length, 2);
  const [missing, valid] = replies[1].map(r => JSON.parse(r.result.content[0].text));
  assert.equal(missing.code, "OUTPUT_EXPIRED");
  assert.ok(missing.archiveCommitted && missing.noteCommitted);
  assert.ok(!missing.crops && !missing.outputPath);
  assert.equal(vault.loadNoteDoc(sha256).seenCount, 1);
  assert.ok(fs.statSync(valid.crops[0].outputPath).mtimeMs >= before - 2);
  const records = readOperations(vault).items;
  assert.equal(records.length, 1);
  assert.equal(records[0].event, "crop");
  assert.equal(records[0].code, "OUTPUT_EXPIRED");
  assert.equal(records[0].ok, false);
  assert.equal(readOperations(other).items[0].ok, true);
});

test("P2-07: synchronous legacy inspect logs a failed preview without retracting the archive", t => {
  const { vault, ref } = fixture(t);
  const [seed] = vault.inspect([ref], { overview: true });
  const run = createMcpHandler().handlePayload;
  run(init);
  run(ready);
  t.mock.method(IrisVault.prototype, "refreshOutputs", paths => ({ expired: new Set(paths) }));
  const [reply] = run([{ jsonrpc: "2.0", id: 2, method: "tools/call", params: {
    name: "iris_inspect", arguments: { paths: [ref], overview: true },
  } }]);
  const result = JSON.parse(reply.result.content[0].text);
  assert.equal(result.partial, true);
  assert.ok(result.items[0].archiveCommitted);
  const [row] = readOperations(vault).items;
  assert.equal(row.event, "inspect");
  assert.equal(row.code, "OUTPUT_EXPIRED");
  assert.equal(row.ok, false);
  assert.equal(row.ref, seed.sha256.slice(0, 8));
  assert.equal(row.strategy, "single");
  assert.ok(!("cached" in row));
});

test("P1-06: EOF after write(true) waits for the Writable callback and absorbs its late stream error", async t => {
  fixture(t);
  let complete;
  const output = new Writable({
    highWaterMark: 65536,
    write(chunk, enc, callback) { complete = callback; },
  });
  const input = inputFor(ping);
  const done = startStdioServer({ input, output });
  let settled = false;
  const rejected = assert.rejects(done.finally(() => { settled = true; }), /late write failure/);
  await tick();
  assert.equal(input.readableEnded, true);
  assert.equal(output.writableNeedDrain, false);
  assert.equal(settled, false);
  assert.equal(output.listenerCount("error"), 1);
  complete(new Error("late write failure"));
  await rejected;
  assert.equal(output.listenerCount("error"), 0);
  assert.equal(output.listenerCount("close"), 0);
});

test("P1-06: drain alone does not complete a write or let the next response overtake its callback", async t => {
  fixture(t);
  const output = new EventEmitter(), callbacks = [];
  output.write = (line, callback) => { callbacks.push(callback); return callbacks.length !== 1; };
  const done = startStdioServer({ input: inputFor(init, ping), output });
  await tick();
  output.emit("drain");
  await tick();
  assert.equal(callbacks.length, 1);
  callbacks[0]();
  await tick();
  assert.equal(callbacks.length, 2);
  callbacks[1]();
  await done;
  assert.equal(output.listenerCount("drain"), 0);
});

test("G04: all three protocols revalidate singleton crop, overview and inspect after a >5s drain and cross-process eviction", async t => {
  const { ref } = fixture(t);
  const tmp = path.dirname(ref);
  fs.writeFileSync(ref, PNG.sync.write(new PNG({ width: 2120, height: 64 })));
  const sessions = [];
  // Share the real five-second wait, but use independent streams and vaults
  // for every version, tool and outcome. No request below is a JSON-RPC array.
  for (const protocolVersion of ["2025-11-25", "2025-03-26", "2024-11-05"]) {
    const initVersion = { ...init, params: { ...init.params, protocolVersion } };
    const output = new EventEmitter(), replies = [], cases = [];
    output.write = (line, complete) => {
      replies.push(JSON.parse(line));
      queueMicrotask(complete);
      return replies.length !== 1;
    };
    for (const name of ["iris_crop", "iris_overview", "iris_inspect"]) {
      for (const evict of [true, false]) {
        const id = [protocolVersion, name, evict].join("-");
        const vault = new IrisVault(path.join(tmp, id));
        const request = crop(id, ref, vault);
        request.params.name = name;
        if (name === "iris_overview") request.params.arguments = { vaultDir: vault.root, ref, layout: "single", ruler: true };
        if (name === "iris_inspect") request.params.arguments = { vaultDir: vault.root, paths: [ref], overview: true };
        cases.push({ id, vault, request, name, evict });
      }
    }
    const input = inputFor(initVersion, ready, ...cases.map(c => c.request));
    sessions.push({ output, replies, cases, done: startStdioServer({ input, output }) });
  }
  const all = sessions.flatMap(s => s.cases);
  try {
    await tick();
    for (const { replies } of sessions) assert.equal(replies.length, 1);
    for (const c of all) {
      const { vault } = c;
      assert.equal(fs.existsSync(vault.lockPath), false);
      assert.equal(readOperations(vault).total, 0);
      const files = fs.readdirSync(vault.cropsDir).filter(name => name.endsWith(".png"));
      assert.equal(files.length, 1, c.id);
      c.outputPath = path.join(vault.cropsDir, files[0]);
      [c.sha256] = Object.keys(vault.loadIndexRaw().items);
    }
    await delay(5250);
    const child = [
      'import { IrisVault } from "' + new URL("../src/vault.mjs", import.meta.url).href + '";',
      'import { cropRef } from "' + new URL("../src/imaging.mjs", import.meta.url).href + '";',
      'for (const root of process.argv.slice(1)) {',
      '  const vault = new IrisVault(root, { maxCrops: 1 });',
      '  const [sha] = Object.keys(vault.loadIndexRaw().items);',
      '  cropRef(vault, sha, { boxes: [{x: 25, y: 3, w: 11, h: 12}] });',
      '}',
    ].join("\n");
    await runNode(tmp, ["--input-type=module", "-e", child, ...all.filter(c => c.evict).map(c => c.vault.root)]);
    for (const c of all) assert.equal(fs.existsSync(c.outputPath), !c.evict, c.id);
  } finally {
    for (const s of sessions) {
      s.before = Date.now();
      s.output.emit("drain");
    }
    await Promise.all(sessions.map(s => s.done));
  }
  for (const { replies, cases, before } of sessions) {
    assert.deepEqual(replies.slice(1).map(r => r.id), cases.map(c => c.id));
    for (const [i, c] of cases.entries()) {
      const result = replies[i + 1].result;
      const text = result.content[0].text;
      assert.ok(Buffer.byteLength(text) <= 8000);
      const data = JSON.parse(text);
      const entry = c.name === "iris_inspect" ? data.items[0] : data;
      const promised = entry.crops?.[0].outputPath ?? entry.overviewPath ?? entry.outputPath;
      assert.equal(entry.sha256, c.sha256);
      assert.equal(c.vault.loadNoteDoc(c.sha256).seenCount, 1);
      const { items: logs } = readOperations(c.vault);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].ok, !c.evict, c.id);
      assert.equal(logs[0].source, "mcp");
      assert.equal(logs[0].ref, c.sha256.slice(0, 8));
      assert.equal(logs[0].cached, c.evict ? undefined : false);
      if (c.evict) {
        assert.equal(promised, undefined);
        assert.equal(entry.code, "OUTPUT_EXPIRED", c.id);
        assert.equal(logs[0].code, "OUTPUT_EXPIRED");
        assert.equal(entry.archiveCommitted, true);
        assert.equal(entry.noteCommitted, true);
      } else {
        assert.equal(promised, c.outputPath);
        assert.ok(fs.statSync(promised).mtimeMs >= before - 2, c.id);
      }
    }
  }
});

test("P2-R06: single and batch delivery logs wait for successful callbacks, including below highWaterMark", async t => {
  const { vault, ref } = fixture(t);
  const output = new EventEmitter(), writes = [];
  output.write = (line, done) => {
    writes.push(done);
    return writes.length !== 3;
  };
  const input = inputFor(init, ready, crop(2, ref, vault), [crop(3, ref, vault)]);
  const done = startStdioServer({ input, output });
  await tick();
  writes[0]();
  await tick();
  assert.equal(writes.length, 2);
  assert.equal(readOperations(vault).total, 0);
  writes[1]();
  await tick();
  assert.equal(writes.length, 3);
  assert.equal(readOperations(vault).total, 1);
  writes[2]();
  await tick();
  assert.equal(readOperations(vault).total, 1);
  output.emit("drain");
  await done;
  assert.deepEqual(readOperations(vault).items.map(r => r.ok), [true, true]);
});

test("P2-R06: callback or stream failure logs TRANSPORT_FAILED instead of success without replaying the CAS", async t => {
  const { ref, vault, other } = fixture(t);
  for (const [target, batch] of [[vault, true], [other, false]]) {
    const output = new EventEmitter(), request = crop(2, ref, target);
    if (batch) cropRef(target, ref, { boxes: request.params.arguments.boxes });
    let complete, receipt;
    output.write = (line, callback) => {
      const reply = JSON.parse(line);
      if (reply.id === 1) queueMicrotask(callback);
      else {
        receipt = JSON.parse((batch ? reply[0] : reply).result.content[0].text);
        complete = callback;
      }
      return true;
    };
    const input = inputFor(init, ready, batch ? [request] : request);
    const done = assert.rejects(startStdioServer({ input, output }), /broken pipe/);
    await tick();
    assert.equal(readOperations(target).total, 0);
    if (batch) complete(new Error("broken pipe"));
    else {
      output.emit("error", new Error("broken pipe"));
      complete();
    }
    await done;
    const { items } = readOperations(target);
    assert.equal(items.length, 1);
    assert.equal(items[0].ok, false);
    assert.equal(items[0].code, "TRANSPORT_FAILED");
    assert.equal(receipt.crops[0].cached, batch); // failed deliveries of both hits and newly generated crops
    assert.equal(items[0].ref, receipt.sha256.slice(0, 8));
    assert.equal(items[0].strategy, "crop");
    assert.ok(!("cached" in items[0]));
    assert.equal(Object.values(target.loadIndexRaw().items)[0].seenCount, batch ? 2 : 1);
  }
});
