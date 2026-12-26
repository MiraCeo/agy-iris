import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { consumption } from "../src/consumption.mjs";
import { CropEvidenceTracker } from "../src/crop-evidence.mjs";
import {
  createMcpHandler, executeTool, InvalidParamsError, MAX_INLINE_BYTES, serializeCrops, TOOLS,
} from "../src/mcp-server.mjs";

const sha256 = "a".repeat(64);
const cropsDir = path.join("vault", "crops");
const rect = (x, y, w = 120, h = 60) => ({ x, y, w, h });
const longLabel = '标题"\\'.repeat(1200);

function sheet(i, label = "header") {
  return {
    packed: true, pixelExact: true, size: "244x80", fitsReadFileSize: true, fitsLosslessReadFile: true,
    cached: false, outputPath: path.join(cropsDir, `${sha256}_pk_v4_${i.toString(16).padStart(16, "0")}.png`),
    packedRegions: [0, 1].map(j => ({
      slot: "#" + (j + 1), readId: "#" + (2 * i + j + 1), label,
      region: rect(100 + 120 * j, 30 + 80 * i), dst: rect(124 * j, 20),
    })),
  };
}

function manifest(crops) {
  return {
    sha256, shortId: sha256.slice(0, 12), originalSize: "2560x1528", idMode: "request-v1", packed: true,
    regionCount: crops.reduce((n, c) => n + (c.packedRegions?.length ?? 1), 0), count: crops.length, crops,
  };
}

function bounded(result, dir = cropsDir) {
  const text = serializeCrops(result, dir);
  assert.ok(Buffer.byteLength(text, "utf8") <= MAX_INLINE_BYTES);
  assert.ok(!text.includes("\uFFFD"));
  return JSON.parse(text);
}

test("iris_crop advertises optional boolean pack and rejects non-booleans before opening a vault", () => {
  const { description, inputSchema } = TOOLS.find(tool => tool.name === "iris_crop");
  assert.equal(inputSchema.properties.pack.type, "boolean");
  assert.ok(!inputSchema.required.includes("pack"));
  assert.match(description, /2\+.*default.*pack:\s*false/);
  for (const pack of [null, 0, "false", {}, []]) {
    assert.throws(() => executeTool("iris_crop", { ref: sha256, boxes: [rect(0, 0)], pack }),
      err => err instanceof InvalidParamsError && /pack/.test(err.message));
  }
});

test("one sheet keeps the full receipt when it fits, then drops labels before destinations", () => {
  const result = manifest([sheet(0)]);
  assert.deepEqual(bounded(result), result);
  result.crops[0].packedRegions[0].label = longLabel;
  const compact = bounded(result);
  assert.equal(compact.cropsDir, cropsDir);
  assert.equal(compact.labelsOmitted, true);
  assert.equal(compact.crops[0].file, path.basename(result.crops[0].outputPath));
  assert.deepEqual(compact.crops[0].packedRegions,
    result.crops[0].packedRegions.map(({ label, ...rest }) => rest));
  assert.equal(result.crops[0].packedRegions[0].label, longLabel);
});

test("multiple sheets keep ordered files, exactness, labels and optional destinations", () => {
  const result = manifest([sheet(0), sheet(1, "标题")]);
  delete result.crops[1].packedRegions[1].dst;
  delete result.crops[1].packedRegions[1].label;
  assert.deepEqual(bounded(result), {
    ...result, cropsDir,
    crops: result.crops.map(({ outputPath, packedRegions }) => ({
      file: path.basename(outputPath), packed: true, pixelExact: true, size: "244x80", packedRegions,
    })),
  });
});

test("mixed sheets and standalone crops drop both kinds of labels before shortening the directory", () => {
  const single = {
    readId: "#3", label: "wide", region: rect(0, 0, 2100), size: "2100x60", fitsReadFileSize: false,
    fitsLosslessReadFile: false, cached: true, outputPath: path.join(cropsDir, `${sha256}_c_v4_0_0_2100x60.png`),
  };
  const result = manifest([sheet(0), single]);
  const file = path.basename(single.outputPath);
  assert.deepEqual(bounded(result).crops[1], { file, readId: "#3", label: "wide", region: single.region });
  single.label = longLabel;
  const compact = bounded(result, path.join("深".repeat(3000), "crops"));
  assert.equal(compact.labelsOmitted, true);
  assert.equal(compact.relativeToVault, true);
  assert.equal(compact.cropsDir, "crops");
  assert.equal(compact.regionCount, 3);
  assert.deepEqual(compact.crops[1], { file, readId: "#3", region: single.region });
  assert.deepEqual(compact.crops[0].packedRegions,
    result.crops[0].packedRegions.map(({ label, ...rest }) => rest));
});

test("32 regions survive destination removal and escaped diagnostic fallback without losing recovery flags", () => {
  const flags = {
    archiveCommitted: true, noteCommitted: true, indexUpdated: false, pendingRecovery: true,
    recovery: "rebuild-index", lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false,
  };
  const result = {
    ...manifest(Array.from({ length: 16 }, (_, i) => sheet(i, longLabel))), ...flags,
    // Leave 4 bytes of headroom after dropping destinations, including all 32 read IDs.
    pendingError: "\u0001".repeat(240), lockError: "\u0002".repeat(179),
  };
  const expected = {
    idMode: "request-v1", count: 16, packed: true, regionCount: 32, cropsDir: "crops", relativeToVault: true,
    labelsOmitted: true, dstOmitted: true, sha256, shortId: result.shortId, originalSize: result.originalSize, ...flags,
    crops: result.crops.map(({ outputPath, packedRegions }) => ({
      file: path.basename(outputPath), packed: true, pixelExact: true, size: "244x80",
      packedRegions: packedRegions.map(({ slot, readId, region }) => ({ slot, readId, region })),
    })),
  };
  assert.deepEqual(bounded(result), { ...expected, pendingError: result.pendingError, lockError: result.lockError });
  const { pendingError, lockError, indexError, ...fallback } = bounded({ ...result, indexError: "\u0003".repeat(240) });
  assert.deepEqual(fallback, { ...expected, truncated: true });
  assert.ok([pendingError, lockError, indexError].every(error => !error || error.length <= 160));
  assert.deepEqual(result.crops[0], sheet(0, longLabel));
});

test("confirmed sheets credit only lossless original regions; consumption still uses clipped requests", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iris-mcp-pack-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const ref = path.join(dir, "source.png");
  fs.writeFileSync(ref, PNG.sync.write(new PNG({ width: 2100, height: 180 })));
  const tracker = new CropEvidenceTracker();
  const record = t.mock.method(tracker, "record");
  const { handlePayload, close } = createMcpHandler({ evidenceTracker: tracker, configOptions: { maxCrops: 32 } });
  t.after(close);
  handlePayload({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "packing", version: "1" },
  } });
  handlePayload({ jsonrpc: "2.0", method: "notifications/initialized" });
  const conversationId = "packing";
  const boxes = [rect(100, 30, 240), rect(100, 110, 240), rect(-5, 0, 125)];
  const args = { vaultDir: path.join(dir, "vault"), ref, boxes, pack: false, conversationId };
  const batch = await handlePayload({ jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "iris_crop", arguments: args } }, { deferBatch: true });

  // Keep the real files and source pin for review, substituting only the pending renderer metadata.
  const [{ vault, data, result }] = batch.pending.values().next().value;
  assert.equal(data.count, boxes.length);
  assert.ok(data.crops.every(c => !c.packed));
  const [first, second, single] = data.crops;
  data.packed = true;
  data.regionCount = 5;
  data.crops = [
    { ...sheet(0), outputPath: first.outputPath },
    { ...sheet(1), outputPath: second.outputPath, fitsLosslessReadFile: false },
    { ...single, readId: "#5" },
  ];
  result.content[0].text = serializeCrops(data, vault.cropsDir);
  assert.equal(batch.finish().result.isError, false);
  assert.equal(record.mock.callCount(), 0);
  batch.confirmDelivery();
  batch.confirmDelivery();
  assert.equal(record.mock.callCount(), 1);
  const [binding, regions] = record.mock.calls[0].arguments;
  assert.deepEqual(regions, [rect(100, 30), rect(220, 30), rect(0, 0)]);
  assert.equal(tracker.coverage(binding, boxes[0]), "covered");
  assert.equal(tracker.coverage(binding, boxes[1]), "unverified");
  assert.equal(tracker.coverage(binding, rect(0, 0, 244, 80)), "unverified");
  const items = [boxes[0], boxes[1], rect(0, 0), regions[0], null].map(region => ({ sha256: data.sha256, region }));
  const { consumed } = consumption.query(vault.physicalKey, conversationId, items);
  assert.deepEqual(consumed.map(seq => seq !== null), [true, true, true, false, false]);
});
