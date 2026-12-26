import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { PNG } from "pngjs";
import { createCaller } from "../app/bridge.mjs";
import { PillSet } from "../app/pills.mjs";
import { executeAppTool } from "../src/app-router.mjs";
import { tryThumbLock } from "../src/cache-maintenance.mjs";
import { consumption, ConsumptionTracker } from "../src/consumption.mjs";
import { HISTORY_FILE, readConversationHistory } from "../src/conversation-history.mjs";
import { createMcpHandler, startStdioServer } from "../src/mcp-server.mjs";
import { IrisVault } from "../src/vault.mjs";

const cid = "antigravity.google/conversation_id";
const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: {
  protocolVersion: "2025-11-25", clientInfo: { name: "delivery", version: "1" },
  capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
} };
const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
let rpcId = 1;
const call = (name, args, id) => ({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call",
  params: { name: "iris_" + name, arguments: args, _meta: { [cid]: id } } });

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-consumption-"));
  const old = { AGY_IRIS_VAULT: process.env.AGY_IRIS_VAULT, AGY_IRIS_CONFIG: process.env.AGY_IRIS_CONFIG };
  process.env.AGY_IRIS_VAULT = path.join(tmp, "vault");
  process.env.AGY_IRIS_CONFIG = path.join(tmp, "config.json");
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });
  const vault = new IrisVault(), source = path.join(tmp, "source.png");
  fs.writeFileSync(source, PNG.sync.write(new PNG({ width: 2120, height: 64 })));
  const { sha256: ref } = vault.ingestFile(source);
  const item = (region = null) => ({ sha256: ref, region });
  const query = async (items, conversation = "A", vaultDir = vault.root) => {
    const result = await executeAppTool("iris_app_consumption", { items, vaultDir }, { meta: { [cid]: conversation } });
    assert.equal(result.structuredContent.ok, true);
    return result.structuredContent.data;
  };
  return { ref, tmp, vault, source, item, query };
}

const writeOk = (output, done) => { queueMicrotask(done); return true; };
function deliver(requests, write = writeOk, first = init) {
  const output = new EventEmitter(), replies = [];
  output.write = (line, done) => {
    const reply = JSON.parse(line);
    if (reply.id === 1) return writeOk(output, done);
    replies.push(reply);
    return write(output, done);
  };
  const input = Readable.from([[first, ready, ...requests].map(msg => JSON.stringify(msg)).join("\n") + "\n"]);
  return { output, replies, finished: startStdioServer({ input, output }) };
}
async function send(...requests) {
  const { replies, finished } = deliver(requests);
  await finished;
  assert.equal(requests.length, replies.length);
  return requests.map(request => replies.find(reply => reply.id === request.id));
}

test("inspect counts only successful rows; overview respects exact host id, argument fallback and physical vault", async t => {
  const { ref, item, query, tmp } = fixture(t);
  const baseline = await query([]);
  const absent = "f".repeat(64);
  const [inspect] = await send(call("inspect", { paths: [absent, ref], conversationId: " A " }));
  assert.deepEqual(JSON.parse(inspect.result.content[0].text).items.map(row => row.ok), [false, true]);
  const { epoch, consumed: [first, missing] } = await query([item(), { sha256: absent, region: null }]);
  assert.equal(epoch, baseline.epoch);
  assert.ok(first > baseline.seq);
  assert.equal(missing, null);
  assert.deepEqual((await query([item()], "a")).consumed, [null]);
  assert.deepEqual((await query([item()], "A", path.join(tmp, "other"))).consumed, [null]);
  const [overview] = await send(call("overview", { ref, conversationId: "A", layout: "single" }, " B "));
  assert.equal(overview.result.isError, false);
  assert.deepEqual((await query([item()])).consumed, [first]);
  assert.ok((await query([item()], "B")).consumed[0] > first);
  await send(call("inspect", { paths: [ref], conversationId: "C", overview: false }, 12));
  assert.deepEqual((await query([item()], "C")).consumed, [null]);
});

test("crop consumes only original normalized boxes, never auto-tiles, grid boxes or the full image", async t => {
  const { ref, vault, item, query } = fixture(t);
  const large = { x: 1, y: 2, w: 2100, h: 58 };
  const edge = { x: -0.4, y: 3.1, w: 13.5, h: 6.5, label: "partial" };
  const clipped = { x: 0, y: 3, w: 14, h: 7 };
  function packedRegions(reply, count) {
    const data = JSON.parse(reply.result.content[0].text);
    assert.equal(data.crops.length, 1);
    assert.equal(data.crops[0].packed, true);
    assert.equal(data.crops[0].packedRegions.length, count);
    return data.crops[0].packedRegions;
  }
  const [response] = await send(call("crop", { ref, boxes: [large, edge] }, "A"));
  const regions = packedRegions(response, 3);
  assert.deepEqual(regions.find(r => r.label === edge.label).region, clipped);
  const autoTiles = regions.filter(r => r.label !== edge.label).map(r => item(r.region));
  const items = [item(), item(large), item(clipped), ...autoTiles, item({ ...large, x: 2 })];
  const { seq, consumed } = await query(items);
  assert.ok(seq > 0);
  assert.deepEqual(consumed, [null, seq, seq, null, null, null]);
  assert.deepEqual((await query(items, "B")).consumed, items.map(() => null));
  const [grid] = await send(call("crop", { ref, grid: { cols: 2, rows: 1 } }, "A"));
  const tiles = packedRegions(grid, 2).map(({ region }) => item(region));
  assert.deepEqual((await query([...items, ...tiles])).consumed, [...consumed, null, null]);
  assert.deepEqual(consumption.history(vault.physicalKey, "A").map(row => row.region), [large, clipped]);
});

test("history checks the original stdio source even after a peer deletes and re-imports the same bytes", async t => {
  const { ref, vault, source } = fixture(t);
  const read = () => send(call("inspect", { paths: [ref], overview: false }, "A"));
  const history = () => consumption.history(vault.physicalKey, "A");
  await read();
  const [original] = history();
  assert.equal(original.sha256, ref);
  // Bypass local invalidation, just as a delete in another process would.
  const writer = new IrisVault(vault.root);
  const { noteRev, blobIdentity } = writer.readDeleteTarget(ref);
  const result = writer.withLock(() => tryThumbLock(writer, () =>
    writer.deleteLocked({ sha256: ref, expectedRev: noteRev, blobIdentity })));
  assert.equal(result.deleteCommitted, true);
  assert.equal(writer.ingestFile(source).sha256, ref);
  assert.deepEqual(history(), []);
  await read();
  assert.ok(history()[0].startedSeq > original.startedSeq);
});

test("no App, index, note, unscoped, failed or non-stdio model call marks an item consumed", async t => {
  const { ref, item, query } = fixture(t);
  const inspect = call("inspect", { paths: [ref], overview: false }, "A");
  const run = createMcpHandler().handlePayload;
  run(init);
  run(ready);
  assert.equal(run(inspect).result.isError, false);
  const replies = await send(
    call("app_detail", { sha256: ref }, "A"), call("app_image", { sha256: ref, tier: "thumb" }, "A"),
    call("index", {}, "A"), call("note", { ref }, "A"), call("overview", { ref }),
    call("crop", { ref, boxes: [{ x: 0, y: 0, w: 10, h: 10 }] }),
    call("overview", { ref, layout: "pages", overlap: -1 }, "A"),
    call("crop", { ref, boxes: [{ x: 0, y: 0, w: 10, h: 10 }, { x: 0, y: 999, w: 1, h: 1 }] }, "A"),
  );
  for (const r of replies.slice(0, -2)) assert.ok(r.result && !r.result.isError);
  for (const r of replies.slice(-2)) assert.ok(r.error || r.result.isError);
  assert.deepEqual((await query([item(), item({ x: 0, y: 0, w: 10, h: 10 })])).consumed, [null, null]);
});

test("stdout callback and drain must both succeed; a late delivery keeps its pre-reattachment start sequence", async t => {
  const { ref, vault, item, query } = fixture(t);
  const history = () => consumption.history(vault.physicalKey, "A");
  const request = call("inspect", { paths: [ref], overview: false }, "A");
  const initial = await query([]);
  let callback;
  const { finished, output } = deliver([request], (_, done) => { callback = done; return false; });
  await tick();
  const pending = await query([item()]);
  assert.deepEqual(pending.consumed, [null]);
  assert.ok(pending.seq > initial.seq);
  const rebound = await query([]);
  assert.ok(rebound.seq > pending.seq);
  callback();
  await tick();
  assert.deepEqual((await query([item()])).consumed, [null]);
  assert.deepEqual(history(), []);
  output.emit("drain");
  await finished;
  assert.deepEqual((await query([item()])).consumed, [pending.seq]);
  assert.equal(history()[0].startedSeq, pending.seq);
  const legacy = { ...init, params: { ...init.params, protocolVersion: "2025-03-26" } };
  await deliver([[request]], writeOk, legacy).finished;
  assert.ok((await query([item()])).consumed[0] > rebound.seq);
});

test("history lock contention keeps stdout, queue credits and a local fallback until a fresh delivery persists", async t => {
  const { ref, vault, item } = fixture(t);
  const read = () => send(call("inspect", { paths: [ref], overview: false }, "A"));
  const local = () => consumption.history(vault.physicalKey, "A");
  const poll = async () => (await executeAppTool("iris_app_consumption", {
    items: [item()], includeHistory: true, vaultDir: vault.root,
  }, { meta: { [cid]: "A" } })).structuredContent.data;
  const original = IrisVault.prototype.withLock;
  let attempts = 0;
  const busy = t.mock.method(IrisVault.prototype, "withLock", function (fn, options) {
    if (options?.lockTimeoutMs === 50 && options.createRoot === false) {
      attempts++;
      throw Object.assign(new Error("busy"), { code: "VAULT_BUSY" });
    }
    return original.call(this, fn, options);
  });
  assert.equal((await read())[0].result.isError, false);
  assert.equal(attempts, 1);
  assert.equal(fs.existsSync(path.join(vault.root, HISTORY_FILE)), false);
  const [first] = local();
  assert.equal(first.persisted, false);
  const pending = await poll();
  assert.deepEqual(pending.consumed, [first.startedSeq]);
  assert.deepEqual(pending.history.map(row => row.sha256), [ref]);
  busy.mock.restore();
  await read();
  assert.equal(local()[0].persisted, true);
  assert.deepEqual(consumption.history(vault.physicalKey, "A", 64, { includePersisted: false }), []);
  assert.equal(readConversationHistory(vault.root).conversations.get("A").entries.length, 1);
  const persisted = await poll();
  assert.ok(persisted.consumed[0] > first.startedSeq);
  assert.deepEqual(persisted.history.map(row => row.sha256), [ref]);
});

test("one delivered legacy batch uses one history lock and one revision for a physical vault", async t => {
  const { ref, vault } = fixture(t);
  const legacy = { ...init, params: { ...init.params, protocolVersion: "2025-03-26" } };
  const requests = ["A", "B", "A"].map(id => call("inspect", { paths: [ref], overview: false }, id));
  const lock = t.mock.method(IrisVault.prototype, "withLock");
  const { replies, finished } = deliver([requests], writeOk, legacy);
  await finished;
  assert.equal(replies[0].length, requests.length);
  assert.equal(lock.mock.calls.filter(({ arguments: [, options] }) => options?.lockTimeoutMs === 50).length, 1);
  const disk = readConversationHistory(vault.root);
  assert.equal(disk.revision, 1);
  assert.equal(disk.conversations.size, 2);
  for (const id of ["A", "B"]) {
    assert.deepEqual(disk.conversations.get(id).entries.map(item => item.sha256), [ref]);
    assert.deepEqual(consumption.history(vault.physicalKey, id).map(row => row.persisted), [true]);
  }
});

test("App bridge and PillSet silently reconcile the exact stdio read, without replaying a re-added image", async t => {
  const { ref, vault } = fixture(t);
  const image = { ...vault.loadIndexRaw().items[ref], pixelOpsSupported: true };
  const box = { x: 4, y: 4, w: 2048, h: 56 };
  const bridge = createCaller({ callServerTool: ({ name, arguments: args }) =>
    executeAppTool(name, args, { meta: { [cid]: "A" } }) });
  const updates = [];
  const queue = new PillSet({
    updateModelContext(request) { updates.push(request); return {}; },
    readConsumption: args => bridge("consumption", args),
  });
  queue.setConversation("A");
  await queue.add(image);
  const [initial] = queue.items;
  await queue.add(image, box);
  assert.equal(queue.items[0].attachedSeq, initial.attachedSeq);
  assert.equal(updates.length, 2);
  await send(call("inspect", { paths: [ref], overview: false }, "A"));
  await queue.checkConsumption();
  assert.deepEqual(queue.items.map(i => i.region), [box]);
  assert.equal(updates.length, 2);
  await queue.add(image);
  const rebound = queue.items[1];
  assert.notEqual(rebound.instanceId, initial.instanceId);
  assert.ok(rebound.attachedSeq > initial.attachedSeq);
  await send(call("crop", { ref, boxes: [box] }, "A"));
  await queue.checkConsumption();
  assert.deepEqual(queue.items.map(i => i.instanceId), [rebound.instanceId]);
  assert.equal(updates.length, 3);
});

test("6.3 P1-03: stdio delivery during host sync predates the replacement's ACK baseline", async t => {
  const { ref, vault, item, query } = fixture(t);
  const image = vault.loadIndexRaw().items[ref];
  const bridge = createCaller({ callServerTool: ({ name, arguments: args }) =>
    executeAppTool(name, args, { meta: { [cid]: "A" } }) });
  const updates = [];
  const read = () => send(call("inspect", { paths: [ref], overview: false }, "A"));
  let duringSync;
  const queue = new PillSet({
    updateModelContext({ content }) { updates.push(content.length); return {}; },
    readConsumption: args => bridge("consumption", args),
    async syncConversation() {
      if (updates.length === 2) {
        await read();
        [duringSync] = (await query([item()])).consumed;
      }
      return "A";
    },
  });
  queue.setConversation("A");
  await queue.add(image);
  const [first] = queue.items;
  await queue.remove(first.key);
  assert.equal(await queue.add(image), "attached");
  assert.ok(duringSync > first.attachedSeq);
  await queue.checkConsumption();
  const [replacement] = queue.items;
  assert.ok(replacement && replacement.attachedSeq >= duringSync);
  assert.notEqual(replacement.instanceId, first.instanceId);
  await read();
  await queue.checkConsumption();
  assert.equal(queue.size, 0);
  assert.deepEqual(updates, [1, 0, 1]);
});

test("failed review of inspect, overview or crop and failed stdout never publish watermarks", async t => {
  const { ref, item, query } = fixture(t);
  const box = { x: 1, y: 1, w: 15, h: 15 };
  const expired = t.mock.method(IrisVault.prototype, "refreshOutputs", paths => ({ expired: new Set(paths) }));
  const [inspect, ...reads] = await send(call("inspect", { paths: [ref], overview: true }, "A"),
    call("overview", { ref, layout: "single", ruler: true }, "A"), call("crop", { ref, boxes: [box] }, "A"));
  assert.equal(JSON.parse(inspect.result.content[0].text).items[0].code, "OUTPUT_EXPIRED");
  for (const r of reads) assert.equal(JSON.parse(r.result.content[0].text).code, "OUTPUT_EXPIRED");
  expired.mock.restore();
  for (const fail of [
    (_, done) => done(new Error("write failed")),
    (stream, done) => { stream.emit("error", new Error("write failed")); done(); },
    stream => stream.emit("close"),
  ]) {
    const { finished } = deliver([call("crop", { ref, boxes: [box] }, "A")], (stream, done) => {
      queueMicrotask(() => fail(stream, done));
      return true;
    });
    await assert.rejects(finished, /write failed|output closed/);
  }
  assert.deepEqual((await query([item(), item(box)])).consumed, [null, null]);
});

test("history snapshots are scoped, newest by delivery then start, and do not advance the fence", () => {
  let now = 10;
  const tracker = new ConsumptionTracker(() => now);
  const sha256 = "a".repeat(64), other = "b".repeat(64);
  const box = { x: 1, y: 2, w: 3, h: 4 }, region = { ...box, label: "private" };
  const late = tracker.start(), full = tracker.start(), roi = tracker.start();
  tracker.record("vault", "A", full, [{ sha256 }]);
  tracker.record("vault", "A", roi, [{ sha256, region }]);
  region.x = 99;
  now++;
  tracker.record("vault", "A", late, [{ sha256 }, { sha256: other }]);
  tracker.record("vault", "B", tracker.start(), [{ sha256 }]);
  const peer = tracker.start();
  tracker.record("other", "A", peer, [{ sha256 }]);
  const expected = [
    { sha256: other, region: null, consumedAt: 11, startedSeq: late, persisted: false, clearEpoch: 0 },
    { sha256, region: box, consumedAt: 10, startedSeq: roi, persisted: false, clearEpoch: 0 },
    { sha256, region: null, consumedAt: 10, startedSeq: full, persisted: false, clearEpoch: 0 },
  ];
  assert.deepEqual(tracker.history("vault", null), []);
  assert.deepEqual(tracker.history("vault", "A", 0), []);
  const recent = tracker.history("vault", "A", 2);
  assert.deepEqual(recent, expected.slice(0, 2));
  recent[1].region.y = 99;
  assert.deepEqual(tracker.history("vault", "A"), expected);
  assert.equal(tracker.start(), peer + 1);

  const pending = tracker.start();
  tracker.invalidateForSha("vault", sha256);
  assert.equal(tracker.allows("vault", sha256, pending), false);
  assert.equal(tracker.allows("other", sha256, pending), true);
  tracker.record("vault", "A", pending, [{ sha256 }]);
  assert.deepEqual(tracker.history("vault", "A"), [expected[0]]);
  assert.deepEqual(tracker.history("vault", "B"), []);
  assert.equal(tracker.history("other", "A")[0].startedSeq, peer);
});

test("clear floors hide late history without advancing, suppressing or deleting pending queue credits", () => {
  let now = 0;
  const tracker = new ConsumptionTracker(() => now);
  const item = { sha256: "a".repeat(64) }, other = { sha256: "b".repeat(64) };
  const first = tracker.start();
  for (const [vault, conversation] of [["vault", "A"], ["vault", "B"], ["other", "A"]]) {
    tracker.record(vault, conversation, first, [item]);
  }
  const pending = tracker.start();
  const poll = () => tracker.query("vault", "A", [item, other]);
  const before = poll();
  now++;
  tracker.clearHistory("vault", "A");
  assert.deepEqual(poll(), before);
  assert.deepEqual(tracker.history("vault", "A"), []);
  assert.equal(tracker.history("vault", "B").length, 1);
  assert.equal(tracker.allows("vault", other.sha256, pending), true);
  tracker.record("vault", "A", pending, [other]);
  assert.deepEqual(poll(), { ...before, consumed: [first, pending] });
  assert.deepEqual(tracker.history("vault", "A"), []);

  const next = tracker.start();
  assert.equal(next, pending + 1);
  tracker.record("vault", "A", next, [item], undefined, { clearEpoch: 3 });
  assert.deepEqual(tracker.history("vault", "A").map(row => row.clearEpoch), [3]);
  tracker.clearHistory("vault");
  tracker.record("vault", "C", next, [other]);
  for (const id of ["A", "B", "C"]) assert.deepEqual(tracker.history("vault", id), []);
  assert.deepEqual(poll(), { ...before, seq: next, consumed: [next, pending] });
  assert.deepEqual(tracker.query("vault", "C", [other]).consumed, [next]);
  assert.equal(tracker.history("other", "A").length, 1);
  tracker.record("vault", "C", tracker.start(), [other], undefined, { clearEpoch: 4 });
  assert.equal(tracker.history("vault", "C")[0].clearEpoch, 4);
  now = 45 * 60 * 1000;
  assert.deepEqual(tracker.query("vault", "B", [item]).consumed, [null]);
  assert.deepEqual(poll().consumed, [next, pending]);
  now++;
  assert.deepEqual(poll().consumed, [null, null]);
});

test("persistence marks only matching pointers, never a newer delivery, and a resend becomes a fresh fallback", () => {
  const tracker = new ConsumptionTracker(() => 10);
  const full = { sha256: "a".repeat(64) };
  const crop = { ...full, region: { x: 1, y: 2, w: 3, h: 4 } };
  const fallback = () => tracker.history("vault", "A", 64, { includePersisted: false });
  const first = tracker.start();
  assert.equal(tracker.record("vault", "A", first, [full, crop], undefined, { clearEpoch: 1 }), 10);
  tracker.record("vault", "B", first, [full]);
  tracker.markPersisted("vault", "A", [full], first);
  assert.deepEqual(fallback().map(row => row.region), [crop.region]);
  assert.deepEqual(tracker.history("vault", "A").map(row => row.persisted), [true, false]);
  assert.equal(tracker.history("vault", "B")[0].persisted, false);
  const second = tracker.start();
  tracker.record("vault", "A", second, [full], undefined, { clearEpoch: 2 });
  tracker.markPersisted("vault", "A", [full, crop], first);
  assert.deepEqual(fallback(), [{ ...full, region: null, consumedAt: 10, startedSeq: second,
    clearEpoch: 2, persisted: false }]);
  tracker.markPersisted("vault", "A", [full], second);
  assert.deepEqual(fallback(), []);
  tracker.markPersisted("vault", "B", [full], second);
  assert.equal(tracker.history("vault", "B")[0].persisted, true);
  assert.deepEqual(tracker.query("vault", "A", [full, crop]).consumed, [second, first]);
});

test("history defaults to 64 raw entries so many crops leave room for earlier images", () => {
  const tracker = new ConsumptionTracker(() => 10);
  const record = item => tracker.record("vault", "A", tracker.start(), [item]);
  const earlier = "b".repeat(64), sha256 = "c".repeat(64);
  record({ sha256: "a".repeat(64) });
  record({ sha256: earlier });
  for (let x = 0; x < 63; x++) record({ sha256, region: { x, y: 0, w: 1, h: 1 } });

  const history = tracker.history("vault", "A");
  assert.equal(history.length, 64);
  assert.deepEqual(history.slice(0, 63).map(row => row.region.x), Array.from({ length: 63 }, (_, i) => 62 - i));
  assert.equal(history.at(-1).sha256, earlier);
  assert.deepEqual(tracker.history("vault", "A", 20), history.slice(0, 20));
  assert.equal(tracker.history("vault", "A", 65).length, 65);
});

test("4096-entry LRU, absolute 45-minute TTL, out-of-order deliveries and process epochs", () => {
  let now = 0;
  const tracker = new ConsumptionTracker(() => now);
  const item = i => ({ sha256: i.toString(16).padStart(64, "0"), region: null });
  const read = (...ids) => tracker.query("vault", "A", ids.map(item));
  const first = tracker.start(), second = tracker.start();
  tracker.record("vault", "A", second, Array.from({ length: 4096 }, (_, i) => item(i)));
  tracker.record("vault", "A", first, [item(0)]);
  assert.deepEqual(read(0).consumed, [second]);
  assert.equal(tracker.history("vault", "A").length, 64);
  tracker.record("vault", "A", tracker.start(), [item(4096)]);
  assert.deepEqual(read(0, 1, 2).consumed, [second, null, second]);
  now = 45 * 60 * 1000 - 1;
  assert.deepEqual(read(0).consumed, [second]);
  now++;
  assert.deepEqual(tracker.history("vault", "A"), []);
  assert.deepEqual(read(0).consumed, [null]);
  tracker.record("vault", "A", tracker.start(), [item(0)]);
  now++;
  const newer = tracker.start();
  tracker.record("vault", "A", newer, Array.from({ length: 4095 }, (_, i) => item(i + 1)));
  read(0); // most recently read but first to expire
  now += 45 * 60 * 1000 - 1;
  tracker.record("vault", "A", tracker.start(), [item(4096)]);
  assert.deepEqual(read(0, 1).consumed, [null, newer]);
  assert.notEqual(read().epoch, new ConsumptionTracker().query("vault", "A", []).epoch);
});
