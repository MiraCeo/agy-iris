import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { PNG } from "pngjs";
import { setLocale } from "../app/i18n.mjs";
import { createViewer } from "../app/viewer.mjs";
import { consumption, conversationField } from "../src/consumption.mjs";
import { CropEvidenceTracker } from "../src/crop-evidence.mjs";
import { createMcpHandler, serializeReceipt, startStdioServer } from "../src/mcp-server.mjs";
import { readOperations } from "../src/operation-log.mjs";
import { sourceFileIdentity } from "../src/shared.mjs";
import { InvalidParamsError, IrisVault, validateNoteDocument } from "../src/vault.mjs";
import { dom, find, image } from "./app-fixture.mjs";
import { runNode } from "./run-node.mjs";

const rect = (x, y = 0, w = 1, h = 1) => ({ x, y, w, h });
const thread = "PRIVATE-Conversation";
const binding = { sessionKey: "session", physicalVaultKey: "vault", conversationId: thread,
  sha256: "a".repeat(64), sourceIdentity: "1:2:3:4:5" };
const verified = (region, content = "PRIVATE-Observation") =>
  ({ level: "verified-1:1", content, ...(region ? { region } : { full: true }) });
const overview = { level: "overview", content: "summary" };
const init = (protocolVersion = "2025-11-25") => ({ jsonrpc: "2.0", method: "initialize", id: 1, params: {
  protocolVersion, clientInfo: { name: "crop-evidence", version: "1" },
  capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
} });
const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
let seq = 1;
const tool = (name, args, conversation = thread) => ({ jsonrpc: "2.0", method: "tools/call", id: ++seq,
  params: { name: "iris_" + name, arguments: args, _meta: { [conversationField]: conversation } } });
const line = msg => JSON.stringify(msg) + "\n";
const crop = (ref, boxes, extra = {}, host) => tool("crop", { ref, boxes, ...extra }, host);
const note = (ref, region, extra = {}, host) => tool("note", { ref, ...verified(region), ...extra }, host);
function body(frame) {
  assert.equal(frame.error, undefined);
  const text = frame.result.content[0].text;
  assert.equal(frame.result.isError, false, text);
  assert.ok(Buffer.byteLength(text) <= 8000);
  return JSON.parse(text);
}

function fixture(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-evidence-")));
  const vault = new IrisVault(path.join(dir, "vault"));
  const configPath = path.join(dir, "prefs", "config.json");
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, AGY_IRIS_CONFIG: configPath, AGY_IRIS_VAULT: vault.root };
  const previous = {};
  for (const [key, value] of Object.entries({ AGY_IRIS_PREWARM: "1", AGY_IRIS_MAX_CROPS: "120",
    AGY_IRIS_CONFIG: configPath, AGY_IRIS_VAULT: vault.root })) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  function ingest(bytes, ext = "png") {
    const file = path.join(dir, "fixture-" + ++seq + "." + ext);
    fs.writeFileSync(file, bytes);
    return { ...vault.ingestFile(file), file };
  }
  function png(w = 2001, h = 12) {
    const src = new PNG({ width: w, height: h });
    src.data.fill(seq % 256);
    return ingest(PNG.sync.write(src));
  }
  function session(evidenceTracker, version) {
    const { handlePayload: run, close } = createMcpHandler({ vaultDir: vault.root, evidenceTracker });
    t.after(close);
    run(init(version));
    run(ready);
    const stage = request => run(request, { deferBatch: true });
    async function deliver(request) {
      const batch = await stage(request);
      const frame = batch.finish();
      batch.confirmDelivery();
      batch.log();
      return body(frame);
    }
    const write = async (...args) => body(await run(note(...args)));
    const app = async (name, args) => {
      const { result } = await run(tool("app_" + name, args));
      assert.equal(result.structuredContent.ok, true, JSON.stringify(result.structuredContent.error));
      return result.structuredContent.data;
    };
    return { run, stage, deliver, write, app, close };
  }
  return { vault, dir, env, session, ingest, png };
}

test("half-open sweep clips both axes, merges adjacent pieces and rejects even a 1 px interior hole", () => {
  const tracker = new CropEvidenceTracker();
  const target = rect(10, 10, 100, 100);
  const status = r => tracker.coverage(binding, r);
  tracker.record(binding, [rect(0, 0, 60, 120), rect(61, 0, 80, 120), rect(0, 5, 130, 55), rect(0, 61, 130, 55)]);
  assert.equal(status(target), "unverified"); // 9999/10000 covered, summed area exceeds the target
  assert.equal(status(rect(60, 60)), "unverified");
  assert.equal(status(rect(50, 5, 32, 55)), "covered");
  assert.equal(status(rect(10, 60, 50, 1)), "covered");
  const missing = rect(60, 60);
  tracker.record(binding, [missing]);
  missing.x = 0;
  assert.equal(status(target), "covered");
  for (const bad of [null, rect(-1), rect(1.2), rect(0, 0, 0), rect(Number.MAX_SAFE_INTEGER)]) {
    assert.equal(status(bad), "unverified");
  }
  tracker.clear();
  tracker.record(binding, [rect(0, 0, 5, 10), rect(6, 0, 4, 10)]);
  assert.equal(status(rect(0, 0, 10, 10)), "unverified");
  tracker.record(binding, [rect(5, 0, 1, 7), rect(5, 5, 1, 5)]);
  assert.equal(status(rect(0, 0, 10, 10)), "covered");
});

test("exact union agrees with an independent pixel mask over deterministic small targets", () => {
  const tracker = new CropEvidenceTracker();
  let seed = 42;
  const rand = n => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) % n;
  const box = () => rect(rand(10), rand(10), 1 + rand(6), 1 + rand(6));
  function pixels({ x, y, w, h }) {
    return Array.from({ length: w * h }, (_, i) => (y + Math.floor(i / w)) * 16 + x + i % w);
  }
  for (let i = 0; i < 80; i++) {
    tracker.clear();
    const pieces = Array.from({ length: 1 + rand(25) }, box);
    const mask = new Set(pieces.flatMap(pixels));
    tracker.record(binding, pieces);
    for (let j = 0; j < 20; j++) {
      const target = box();
      assert.equal(tracker.coverage(binding, target), pixels(target).every(p => mask.has(p)) ? "covered" : "unverified");
    }
  }
});

test("15-minute monotonic deadlines are per rectangle; reads touch recency but never renew coverage", () => {
  let now = 0;
  const tracker = new CropEvidenceTracker({ now: () => now });
  const pair = rect(0, 0, 2, 1);
  tracker.record(binding, [rect(0)]);
  now = 100;
  tracker.record(binding, [rect(1)]);
  now = 900000 - 1;
  assert.equal(tracker.coverage(binding, pair), "covered");
  now++;
  assert.equal(tracker.coverage(binding, pair), "unverified");
  assert.equal(tracker.coverage(binding, rect(1)), "covered");
  tracker.record(binding, [rect(0), rect(1)]);
  now += 101;
  assert.equal(tracker.coverage(binding, pair), "covered");
  now += 900000;
  assert.equal(tracker.coverage(binding, pair), "unverified");
});

test("per-key 128 and global 4096 LRU count rectangles rather than calls or bindings", () => {
  const tracker = new CropEvidenceTracker(() => 1);
  const group = i => ({ ...binding, conversationId: "group-" + i });
  const cells = Array.from({ length: 128 }, (_, i) => rect(i));
  tracker.record(group(0), cells);
  assert.equal(tracker.coverage(group(0), rect(0)), "covered");
  tracker.record(group(0), [rect(128)]);
  assert.equal(tracker.coverage(group(0), rect(1)), "unverified");
  assert.equal(tracker.coverage(group(0), rect(0)), "covered");
  assert.equal(tracker.coverage(group(0), rect(2, 0, 127, 1)), "covered");
  tracker.clear();
  for (let i = 0; i < 32; i++) tracker.record(group(i), cells);
  assert.equal(tracker.coverage(group(0), rect(0)), "covered");
  tracker.record(group(32), [rect(0)]);
  assert.equal(tracker.coverage(group(0), rect(1)), "unverified");
  assert.equal(tracker.coverage(group(0), rect(0)), "covered");
  assert.equal(tracker.coverage(group(0), rect(2)), "covered");
  assert.equal(tracker.coverage(group(32), rect(0)), "covered");
});

test("all five identity dimensions are mandatory, case-sensitive and isolated; SHA invalidation spans sessions", () => {
  const tracker = new CropEvidenceTracker();
  const pixel = rect(1);
  tracker.record(binding, [pixel]);
  for (const key of Object.keys(binding)) {
    for (const value of [undefined, "", null, 123, binding[key].toUpperCase()]) {
      const different = { ...binding, [key]: value };
      if (value === binding[key]) continue;
      assert.equal(tracker.coverage(different, pixel), "unverified");
      if (typeof value !== "string" || !value) {
        tracker.record(different, [pixel]);
        assert.equal(tracker.coverage(different, pixel), "unverified");
      }
    }
  }
  const peer = { ...binding, sessionKey: "other" };
  const elsewhere = { ...binding, physicalVaultKey: "elsewhere" };
  const other = { ...binding, sha256: "b".repeat(64) };
  for (const key of [peer, elsewhere, other]) tracker.record(key, [pixel]);
  tracker.invalidateForSha(binding.physicalVaultKey, binding.sha256);
  for (const key of [binding, peer]) assert.equal(tracker.coverage(key, pixel), "unverified");
  for (const key of [elsewhere, other]) assert.equal(tracker.coverage(key, pixel), "covered");
  tracker.clear();
  assert.equal(tracker.coverage(other, pixel), "unverified");
});

test("fitsDirect, not dimensions alone, determines applicable verified rows; overview and small PNG stay byte-compatible", async t => {
  const { ingest, png, vault, session } = fixture(t);
  const { run, write } = session();
  const bmp = Buffer.alloc(58);
  bmp.write("BM"); bmp.writeUInt32LE(58, 2); bmp.writeUInt32LE(54, 10); bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(1, 18); bmp.writeInt32LE(1, 22); bmp.writeUInt16LE(1, 26); bmp.writeUInt16LE(24, 28);
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  const small = png(2000, 2).sha256;
  const summary = body(await run(tool("note", { ref: small, observations: [overview, verified()] })));
  assert.equal("cropEvidence" in summary || "cropEvidenceByRow" in summary, false);
  assert.ok(vault.loadNoteDoc(small).observations.every(row => !("cropEvidence" in row)));
  for (const { sha256: ref } of [png(2001, 2), ingest(bmp, "bmp"), ingest(gif, "gif")]) {
    const general = body(await run(tool("note", { ref, ...overview })));
    assert.equal("cropEvidence" in general || "cropEvidenceByRow" in general, false);
    const receipt = await write(ref);
    assert.equal(receipt.cropEvidence, "unverified");
    assert.deepEqual(receipt.cropEvidenceByRow, ["unverified"]);
    const [first, second] = vault.loadNoteDoc(ref).observations;
    assert.ok(!Object.hasOwn(first, "cropEvidence"));
    assert.equal(second.cropEvidence, "unverified");
  }
  assert.equal(vault.verify().ok, true);
});

test("without host metadata, explicit crop source fields support local ingestion and delivered 1:1 evidence", async t => {
  const { session, vault, dir } = fixture(t);
  const { deliver, run } = session(new CropEvidenceTracker());
  const file = path.join(dir, "source.png");
  fs.writeFileSync(file, PNG.sync.write(new PNG({ width: 2100, height: 12 })));
  const source = { client: "local-mcp", project: "project-a", conversationId: thread };
  const region = rect(11, 0, 300, 12);
  const request = crop(file, [region], source);
  delete request.params._meta;
  const { sha256 } = await deliver(request);
  const doc = vault.loadNoteDoc(sha256);
  assert.equal(doc.sources[0].client, source.client);
  assert.equal(doc.sources[0].conversationId, thread);
  assert.deepEqual(doc.projects, [source.project]);
  for (const [conversationId, expected] of [[thread, "covered"], ["other", "unverified"]]) {
    const append = note(sha256, region, { conversationId });
    delete append.params._meta;
    assert.equal(body(await run(append)).cropEvidence, expected);
  }
});

test("only reviewed and confirmed deliveries count; multiple deliveries stitch and matching cached tiles count again", async t => {
  const { png, session, vault } = fixture(t);
  const { sha256: ref } = png();
  const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
  const { stage, write, run, deliver } = session(tracker);
  const left = rect(0, 0, 1000, 12), right = rect(999, 0, 1002, 12);
  body(await run(crop(ref, [left])));
  assert.equal(record.mock.callCount(), 0);
  const delivery = await stage(crop(ref, [left]));
  assert.equal(body(delivery.finish()).crops[0].cached, true);
  assert.equal((await write(ref, left)).cropEvidence, "unverified");
  assert.equal(record.mock.callCount(), 0);
  delivery.confirmDelivery();
  delivery.confirmDelivery();
  assert.equal(record.mock.callCount(), 1);
  assert.equal((await write(ref, left)).cropEvidence, "covered");
  assert.equal((await write(ref)).cropEvidence, "unverified");
  await deliver(crop(ref, [right]));
  assert.equal((await write(ref)).cropEvidence, "covered");
  const whole = consumption.query(vault.physicalKey, thread, [{ sha256: ref, region: null }]);
  assert.deepEqual(whole.consumed, [null]);
  tracker.invalidateForSha(vault.physicalKey, ref);
  assert.equal((await write(ref, left)).cropEvidence, "unverified");
  assert.equal((await deliver(crop(ref, [left]))).crops[0].cached, true);
  assert.equal((await write(ref, left)).cropEvidence, "covered");
});

test("grid and autoTile use delivered regions, while an oversize autoTile:false output proves no pixels", async t => {
  const { png, vault, session } = fixture(t);
  const { sha256: ref } = png(2100, 16);
  const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
  const { write, deliver } = session(tracker);
  const full = rect(0, 0, 2100, 16);
  const oversized = await deliver(crop(ref, [full], { autoTile: false }));
  assert.equal(oversized.crops[0].fitsLosslessReadFile, false);
  assert.equal(record.mock.callCount(), 0);
  assert.equal((await write(ref, rect(0))).cropEvidence, "unverified");
  const valid = rect(0, 0, 2000, 16);
  await deliver(crop(ref, [full, valid], { autoTile: false }));
  assert.deepEqual(record.mock.calls.at(-1).arguments[1], [valid]);
  assert.equal((await write(ref, valid)).cropEvidence, "covered");
  assert.equal((await write(ref)).cropEvidence, "unverified");
  async function checkSheet(request, count) {
    tracker.clear();
    const data = await deliver(request);
    assert.equal(data.crops.length, 1);
    const [sheet] = data.crops;
    assert.equal(sheet.packed, true);
    assert.equal(sheet.pixelExact, true);
    const regions = sheet.packedRegions.map(r => r.region);
    assert.equal(regions.length, count);
    assert.deepEqual(record.mock.calls.at(-1).arguments[1], regions);
    assert.equal((await write(ref)).cropEvidence, "covered");
    return regions;
  }
  await checkSheet(crop(ref, [full]), 2);
  const grid = await checkSheet(tool("crop", { ref, grid: { cols: 4, rows: 2, overlap: 0 } }), 8);
  const items = grid.map(region => ({ sha256: ref, region }));
  assert.ok(consumption.query(vault.physicalKey, thread, items).consumed.every(value => value === null));
});

test("only pixelExact pages count, with original horizontal and vertical coreRegion ownership, not u or readRegion", async t => {
  const { session, png } = fixture(t);
  const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
  const { deliver, write } = session(tracker);
  for (const axis of ["x", "y"]) {
    const { sha256: ref } = axis === "x" ? png(2281, 23) : png(23, 2281);
    for (const layout of ["fold", "single"]) {
      const out = await deliver(tool("overview", { ref, layout, maxSide: 512, ruler: true }));
      assert.equal(out.layout, layout);
      assert.equal((await write(ref, rect(0))).cropEvidence, "unverified");
    }
    const out = await deliver(tool("overview", { ref, layout: "pages", maxSide: 512, overlap: 100 }));
    assert.equal(out.pixelExact, true);
    assert.equal(out.axis, axis);
    assert.notEqual(out.pages[1].u, out.pages[1].coreRegion[axis]);
    assert.deepEqual(record.mock.calls.at(-1).arguments[1], out.pages.map(p => p.coreRegion));
    assert.equal((await write(ref)).cropEvidence, "covered");
  }
  const { sha256: ref } = png(280, 2001);
  const pages = await deliver(tool("overview", { ref, layout: "pages", maxSide: 256 }));
  assert.equal(pages.pixelExact, false);
  assert.equal(record.mock.callCount(), 2);
  assert.equal((await write(ref, rect(0))).cropEvidence, "unverified");
});

test("App region reads, speculative prewarm and inspect are not deliveries; their cached model crop is", async t => {
  const { png, session } = fixture(t);
  const { sha256: ref } = png(2080, 36);
  const region = rect(1, 1, 10, 12);
  const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
  const { app, deliver, write } = session(tracker);
  const status = await app("prewarm", { vaultEpoch: 1, paneId: randomUUID(), revision: 1, waitForResult: true,
    items: [{ sha256: ref, region }] });
  assert.deepEqual(status.states, ["ready"]);
  await app("detail", { sha256: ref });
  await app("image", { sha256: ref, tier: "region", region });
  await deliver(tool("inspect", { paths: [ref], overview: true }));
  assert.equal(record.mock.callCount(), 0);
  assert.equal((await write(ref, region)).cropEvidence, "unverified");
  assert.equal((await deliver(crop(ref, [region]))).crops[0].cached, true);
  assert.equal((await write(ref, region)).cropEvidence, "covered");
});

test("legacy RPC batch: crop cannot attest a note in its own response, only the next confirmed call", async t => {
  const { png, session, vault } = fixture(t);
  const { sha256: ref } = png();
  const { stage, write } = session(undefined, "2025-03-26");
  const region = rect(8, 1, 20, 5);
  const batch = await stage([crop(ref, [region]), note(ref, region)]);
  const [rendered, appended] = batch.finish();
  assert.equal(body(rendered).count, 1);
  assert.equal(body(appended).cropEvidence, "unverified");
  batch.confirmDelivery();
  assert.equal((await write(ref, region)).cropEvidence, "covered");
  assert.deepEqual(vault.loadNoteDoc(ref).observations.map(o => o.cropEvidence), ["unverified", "covered"]);
});

test("stdio requires both callback and drain before a later note can use a crop", async t => {
  const { png, vault } = fixture(t);
  const { sha256: ref } = png();
  for (const callbackFirst of [true, false]) {
    const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
    const input = new PassThrough(), output = new EventEmitter(), replies = [];
    const region = rect(10, 1, 10, 8);
    const request = crop(ref, [region]);
    let complete;
    output.write = (text, callback) => {
      const reply = JSON.parse(text);
      replies.push(reply);
      if (reply.id === request.id) {
        complete = callback;
        output.emit("blocked");
        return false;
      }
      queueMicrotask(callback);
      return true;
    };
    const done = startStdioServer({ input, output, vaultDir: vault.root, evidenceTracker: tracker });
    const blocked = once(output, "blocked");
    input.write([init(), ready, request].map(line).join(""));
    await blocked;
    if (callbackFirst) complete(); else output.emit("drain");
    input.write(line(note(ref, region)));
    await tick();
    assert.equal(record.mock.callCount(), 0);
    assert.equal(vault.loadNoteDoc(ref).observations.at(-1).cropEvidence, "unverified");
    if (callbackFirst) output.emit("drain"); else complete();
    await tick();
    assert.equal(record.mock.callCount(), 1);
    input.end(line(note(ref, region)));
    await done;
    assert.deepEqual(replies.slice(2).map(reply => body(reply).cropEvidence), ["unverified", "covered"]);
  }
});

test("write, drain and pipe failures log transport failure but never record evidence", async t => {
  const { png, vault } = fixture(t);
  const { sha256: ref } = png();
  for (const fail of ["callback", "drain", "close"]) {
    const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
    const output = new EventEmitter();
    output.write = (text, done) => {
      if (JSON.parse(text).id === 1) { queueMicrotask(done); return true; }
      queueMicrotask(() => {
        if (fail === "callback") done(new Error("write failed"));
        else if (fail === "close") output.emit("close");
        else { done(); output.emit("error", new Error("drain failed")); }
      });
      return fail === "callback";
    };
    const input = Readable.from([[init(), ready, crop(ref, [rect(1)])].map(line).join("")]);
    await assert.rejects(startStdioServer({ input, output, vaultDir: vault.root, evidenceTracker: tracker }), /failed|closed/);
    assert.equal(record.mock.callCount(), 0);
    assert.equal(readOperations(vault).items[0].code, "TRANSPORT_FAILED");
  }
});

test("expired outputs, failed unlocks and replaced or unverifiable sources cannot supply evidence", async t => {
  const { png, session } = fixture(t);
  const { sha256: ref, blobPath } = png();
  const tracker = new CropEvidenceTracker(), record = t.mock.method(tracker, "record");
  const { stage, deliver, write } = session(tracker);
  const request = crop(ref, [rect(1)]);
  for (const expired of [true, false]) {
    const mock = t.mock.method(IrisVault.prototype, "refreshOutputs", paths => expired ? { expired: new Set(paths) }
      : { expired: new Set(), lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false });
    const batch = await stage(request);
    const result = batch.finish().result;
    const data = JSON.parse(result.content[0].text);
    if (expired) assert.equal(data.code, "OUTPUT_EXPIRED");
    else assert.equal(data.lockReleased, false);
    batch.confirmDelivery();
    mock.mock.restore();
  }
  function replace() {
    const before = sourceFileIdentity(blobPath);
    fs.copyFileSync(blobPath, blobPath + ".new");
    fs.renameSync(blobPath + ".new", blobPath);
    assert.notEqual(sourceFileIdentity(blobPath), before);
  }
  const batch = await stage(request);
  body(batch.finish());
  replace();
  batch.confirmDelivery();
  assert.equal(record.mock.callCount(), 0);
  await deliver(request);
  assert.equal((await write(ref, rect(1))).cropEvidence, "covered");
  const stat = fs.lstatSync;
  const mock = t.mock.method(fs, "lstatSync", (file, options) => {
    if (file === blobPath && options?.bigint) throw new Error("identity unavailable");
    return stat(file, options);
  });
  assert.equal((await write(ref, rect(1))).cropEvidence, "unverified");
  mock.mock.restore();
  replace();
  assert.equal((await write(ref, rect(1))).cropEvidence, "unverified");
});

test("same SHA in another vault, conversation, handler, child MCP or CLI cannot inherit coverage", async t => {
  const { png, session, env, dir } = fixture(t);
  const { sha256: ref, file } = png();
  const other = new IrisVault(path.join(dir, "other"));
  assert.equal(other.ingestFile(file).sha256, ref);
  const a = session(), b = session();
  const region = rect(1, 0, 12, 4);
  await a.deliver(crop(ref, [region]));
  assert.equal((await a.write(ref, region)).cropEvidence, "covered");
  for (const host of [null, " ", thread.toLowerCase()]) {
    assert.equal((await a.write(ref, region, {}, host)).cropEvidence, "unverified");
  }
  assert.equal((await a.write(ref, region, { conversationId: "other" })).cropEvidence, "unverified");
  assert.equal((await a.write(ref, region, { vaultDir: other.root })).cropEvidence, "unverified");
  assert.equal((await b.write(ref, region)).cropEvidence, "unverified");
  await b.deliver(crop(ref, [region]));
  a.close();
  assert.equal((await b.write(ref, region)).cropEvidence, "covered");
  const child = await runNode(dir, ["src/mcp-entry.mjs"], [init(), ready, note(ref, region)].map(line).join(""), env);
  assert.equal(body(JSON.parse(child.trim().split("\n").at(-1))).cropEvidence, "unverified");
  const cli = JSON.parse(await runNode(dir, ["src/cli.mjs", "note", ref, "--level", "verified-1:1",
    "--region", "1,0,12,4", "--text", "CLI", "--conversation-id", thread], undefined, env));
  assert.equal(cli.cropEvidence, "unverified");
  assert.equal((await session().write(ref, region)).cropEvidence, "unverified");
});

test("32 mixed observations retain weakest evidence, exact per-row nulls and commit flags under the 8000 B cap", async t => {
  const { png, session, vault } = fixture(t);
  const { sha256: ref } = png();
  const { run, deliver } = session();
  await deliver(crop(ref, [rect(0, 0, 10, 10)]));
  const observations = Array.from({ length: 32 }, (_, i) => i % 3 === 0 ? overview : verified(rect(i)));
  const expected = observations.map((row, i) => row === overview ? null : i < 10 ? "covered" : "unverified");
  const receipt = body(await run(tool("note", { ref, observations, tags: ["x".repeat(20000)] })));
  assert.equal(receipt.truncated, true);
  assert.equal(receipt.noteCommitted, true);
  assert.equal(receipt.appended, 32);
  assert.equal(receipt.cropEvidence, "unverified");
  assert.deepEqual(receipt.cropEvidenceByRow, expected);
  const saved = vault.loadNoteDoc(ref).observations;
  assert.deepEqual(saved.map(row => row.cropEvidence ?? null), expected);
  const covered = body(await run(tool("note", { ref, observations: [overview, verified(rect(1))] })));
  assert.equal(covered.cropEvidence, "covered");
  assert.deepEqual(covered.cropEvidenceByRow, [null, "covered"]);
  const general = body(await run(tool("note", { ref, observations: [overview, overview] })));
  assert.ok(!("cropEvidence" in general) && !("cropEvidenceByRow" in general));
  const mandatory = { noteCommitted: true, archiveCommitted: true, indexUpdated: false, pendingRecovery: true,
    retryable: false, recovery: "rebuild-index", lockReleased: false, lockRecovery: "offline-lock-recovery",
    cropEvidence: "unverified", cropEvidenceByRow: expected };
  const text = serializeReceipt({ notePath: "x".repeat(7500), indexError: "\n".repeat(6000), ...mandatory });
  assert.ok(Buffer.byteLength(text) <= 8000);
  assert.deepEqual(JSON.parse(text), { truncated: true, ...mandatory });
});

test("soft tracker exceptions never fail delivery or valid notes, and evidence never bypasses hard checks", async t => {
  const { png, session, vault } = fixture(t);
  const { sha256: ref, blobPath } = png();
  const broken = () => { throw new Error("PRIVATE-TRACKER"); };
  const tracker = { record: t.mock.fn(broken), coverage: t.mock.fn(broken) };
  const { write, run, deliver } = session(tracker);
  await deliver(crop(ref, [rect(4)]));
  assert.equal(tracker.record.mock.callCount(), 1);
  for (const args of [
    { ref, ...verified(), cropEvidence: "covered" }, { ref, ...verified(), cropEvidenceByRow: ["covered"] },
    { ref, observations: [{ ...verified(), cropEvidence: "unverified" }] },
    { ref, observations: [verified(), verified(rect(2001))] }, { ref, level: "verified-1:1", content: "no region" },
  ]) assert.equal((await run(tool("note", args))).error.code, -32602);
  assert.throws(() => vault.appendNote(ref, { ...verified(), cropEvidence: "covered" }), InvalidParamsError);
  assert.equal(tracker.coverage.mock.callCount(), 0);
  assert.equal(vault.loadNoteDoc(ref).observations.length, 0);
  const receipt = await write(ref, rect(4));
  assert.equal(receipt.cropEvidence, "unverified");
  assert.equal(receipt.noteCommitted, true);
  assert.equal(tracker.coverage.mock.callCount(), 1);
  fs.writeFileSync(blobPath, "corrupt");
  const bad = await run(note(ref, rect(4)));
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /corruption|mismatch/i);
  assert.equal(tracker.coverage.mock.callCount(), 1);
  assert.equal(vault.loadNoteDoc(ref).observations.length, 1);
  const log = fs.readFileSync(path.join(vault.logsDir, "iris.jsonl"), "utf8");
  assert.doesNotMatch(log, /PRIVATE|cropEvidence|sessionKey|sourceIdentity|region|boxes|rectangles|observations/);
});

test("truncated MCP reads, App detail and App search retain soft evidence while legacy v1 rows are never backfilled", async t => {
  const { png, session, vault } = fixture(t);
  const { sha256: ref } = png();
  const { run, app, write } = session();
  await write(ref, rect(0));
  const legacy = vault.loadNoteDoc(ref);
  const [row] = legacy.observations;
  for (const bad of [false, null, "verified", ""]) {
    row.cropEvidence = bad;
    assert.ok(validateNoteDocument(legacy, ref).some(message => message.includes("cropEvidence")));
  }
  delete row.cropEvidence;
  vault.withLock(() => vault.saveNoteDoc(legacy));
  assert.equal(vault.verify().ok, true);
  await write(ref, rect(1), { content: "needle " + "证据".repeat(55000) });
  const result = body(await run(tool("note", { ref, action: "read" })));
  const [latest] = result.note.observations;
  assert.equal(latest.textTruncated, true);
  assert.equal(latest.cropEvidence, "unverified");
  const detail = await app("detail", { sha256: ref, obsOffset: 1 });
  assert.equal(detail.observations[0].truncated, true);
  assert.equal(detail.observations[0].cropEvidence, "unverified");
  const page = await app("list", { scope: "all", searchIn: "all", query: "needle" });
  assert.equal(page.items[0].hit.cropEvidence, "unverified");
  assert.equal(vault.rebuildIndex().ok, true);
  assert.equal(vault.verify().ok, true);
  assert.ok(!Object.hasOwn(vault.loadNoteDoc(ref).observations[0], "cropEvidence"));
  assert.ok(!fs.readFileSync(vault.indexPath, "utf8").includes("cropEvidence"));
});

test("Viewer shows the bilingual amber marker only on unverified cards, not on covered or historical rows", async t => {
  const { viewer: panel } = dom(t);
  document.body.append(panel);
  setLocale("zh");
  const observations = ["unverified", "covered", null].map((value, i) => ({
    id: "obs_" + i, text: "row", region: "full", level: "verified-1:1", ...(value && { cropEvidence: value }),
  }));
  const viewer = createViewer({ root: panel, aux: false,
    call: async () => ({ ...image, image, sources: [], observations, obsTotal: 3 }) });
  await viewer.open(image.sha256);
  const reviews = find(panel, "viewer-cards").children;
  assert.equal(reviews.length, 3);
  const cards = reviews.map(row => find(row, "viewer-card"));
  const badge = find(cards[0], "viewer-evidence");
  assert.equal(badge.textContent, "缺少近期 1:1 覆盖证据");
  assert.equal(cards[0].dataset.evidence, "unverified");
  for (const card of cards.slice(1)) assert.equal(find(card, "viewer-evidence"), undefined);
  setLocale("en");
  assert.equal(badge.textContent, "Unverified 1:1 coverage");
  setLocale("zh");
  const css = fs.readFileSync(new URL("../app/viewer.css", import.meta.url), "utf8");
  assert.match(css, /\.viewer-evidence\s*\{[^}]*#fff0cb/);
  viewer.close();
});
