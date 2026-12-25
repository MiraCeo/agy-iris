import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { PNG } from "pngjs";
import { getAppImage } from "../src/app-images.mjs";
import { acceptAppRead, executeAppTool } from "../src/app-router.mjs";
import { beginUpload, commitUpload, writeChunk } from "../src/app-upload.mjs";
import { consumption, conversationField } from "../src/consumption.mjs";
import { cropEvidence, CropEvidenceTracker } from "../src/crop-evidence.mjs";
import { bumpGenerationLocked } from "../src/governance.mjs";
import { prepareCropRef, prepareOverviewRef } from "../src/imaging.mjs";
import { createMcpHandler } from "../src/mcp-server.mjs";
import { readOperations } from "../src/operation-log.mjs";
import { hasForegroundForSha, PrewarmSession } from "../src/prewarm.mjs";
import { IrisVault } from "../src/vault.mjs";

const region = { x: 1, y: 1, w: 40, h: 8 };

function fixture(t, onDeleteStep) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-delete-invalidation-")));
  const vault = new IrisVault(path.join(home, "vault"));
  const configOptions = { home, env: {}, vaultDir: vault.root, configPath: path.join(home, "prefs", "config.json"),
    legacyDir: path.join(home, "legacy") };
  for (const [key, val] of Object.entries({ AGY_IRIS_PREWARM: "1", IRIS_APP_HTML: undefined,
    AGY_IRIS_MAX_CROPS: "120", AGY_IRIS_VAULT: vault.root, AGY_IRIS_CONFIG: configOptions.configPath })) {
    const prev = process.env[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
    t.after(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; });
  }
  const source = path.join(home, "source.png");
  const bytes = PNG.sync.write(new PNG({ width: 2101, height: 20 }));
  fs.writeFileSync(source, bytes);
  const { sha256, blobPath } = vault.ingestFile(source);
  const paneId = randomUUID(), prewarm = new PrewarmSession();
  const clients = [];
  function client(conversationId) {
    const { handlePayload, close } = createMcpHandler({ configOptions, prewarm, onDeleteStep });
    clients.push(close);
    let id = 0;
    handlePayload({ jsonrpc: "2.0", method: "initialize", id: ++id, params: {
      protocolVersion: "2025-11-25", clientInfo: { name: "delete-invalidation", version: "1" },
      capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
    } });
    handlePayload({ jsonrpc: "2.0", method: "notifications/initialized" });
    return (name, args, options) => handlePayload({ jsonrpc: "2.0", method: "tools/call", id: ++id,
      params: { name: "iris_" + name, arguments: args, _meta: { [conversationField]: conversationId } } }, options);
  }
  t.after(async () => {
    clients.forEach(close => close());
    await prewarm.whenIdle();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const call = client("A");
  const manage = async (action, opts) => {
    const frame = await call("app_manage", { action, sha256, paneId, vaultEpoch: 1, ...opts });
    assert.equal(frame.error, undefined);
    return frame.result.structuredContent;
  };
  const erase = async (errorCode) => {
    const preview = await manage("previewDelete");
    assert.equal(preview.ok, true, JSON.stringify(preview.error));
    const { confirmToken, noteRev: expectedRev } = preview.data;
    const result = await manage("confirmDelete", { confirmToken, expectedRev, forceProtectedCrops: true });
    if (errorCode) return assert.equal(result.error?.code, errorCode);
    assert.equal(result.data?.deleteCommitted, true, JSON.stringify(result));
    return result.data;
  };
  const warm = async () => {
    const { result } = await call("app_prewarm", { vaultEpoch: 1, paneId, revision: 1,
      items: [{ sha256, region }], waitForResult: true });
    return result.structuredContent.data.states;
  };
  return { vault, configOptions, client, call, erase, warm, source, sha256, bytes, blobPath,
    idle: () => prewarm.whenIdle(), thumb: path.join(vault.thumbsDir, sha256 + "_th_t1_m320.png") };
}

// Hold a real job at the worker boundary without sleeping or racing decoding.
function holdWorker(t, kind) {
  const send = Worker.prototype.postMessage;
  return new Promise(resolve => {
    const gate = t.mock.method(Worker.prototype, "postMessage", function(job, ...rest) {
      if (job.jobType !== kind) return send.call(this, job, ...rest);
      gate.mock.restore();
      resolve(() => send.call(this, job, ...rest));
    });
  });
}

test("force never evicts a foreground P0 model join or writes an intent; retry after rendering succeeds", async t => {
  const { vault, sha256, warm, erase, call, idle } = fixture(t);
  const entered = holdWorker(t, "prewarm"), request = warm();
  const resume = await entered;
  const model = call("crop", { ref: sha256, boxes: [region] });
  try {
    assert.equal(hasForegroundForSha(vault.physicalKey, sha256), true);
    await erase("DELETE_BUSY");
    assert.equal(hasForegroundForSha(vault.physicalKey, sha256), true);
    assert.deepEqual(vault.pendingFiles(), []);
  } finally { resume(); }
  assert.equal((await model).result.isError, false);
  await request;
  await idle();
  assert.equal(hasForegroundForSha(vault.physicalKey, sha256), false);
  await erase();
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
});

test("a purely speculative in-flight job is cancelled by delete and its waiter resolves cold", async t => {
  const { vault, warm, erase, idle } = fixture(t);
  const entered = holdWorker(t, "prewarm"), request = warm();
  await entered;
  await erase();
  assert.deepEqual(await request, ["cold"]);
  await idle();
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
});

test("111 pending fences ready and direct slots, normal App reads and the pre-stdout cache touch", async t => {
  const { vault, sha256, call, erase, source } = fixture(t, stage => {
    if (stage === "afterIntent") throw new Error("stop");
  });
  const small = source + ".small.png";
  fs.writeFileSync(small, PNG.sync.write(new PNG({ width: 3, height: 4 })));
  const direct = vault.ingestFile(small);
  const paneId = randomUUID();
  const repeat = async revision => (await call("app_prewarm", { vaultEpoch: 1, paneId, revision, waitForResult: true,
    items: [{ sha256, region }, { sha256: direct.sha256, region: null }] })).result.structuredContent.data.states;
  assert.deepEqual(await repeat(1), ["ready", "direct"]);
  const batch = await call("crop", { ref: sha256, boxes: [region] }, { deferBatch: true });
  await erase("DELETE_FAILED");
  assert.deepEqual(await repeat(2), ["cold", "cold"]);
  for (const [name, args] of [["list", { scope: "all" }], ["image", { sha256, tier: "thumb" }],
    ["detail", { sha256 }], ["consumption", { items: [{ sha256, region }] }]]) {
    assert.equal((await call("app_" + name, args)).result.structuredContent.error?.code, "DELETE_PENDING");
  }
  const touch = t.mock.method(fs, "utimesSync");
  assert.equal(batch.finish().result.isError, true);
  assert.equal(touch.mock.callCount(), 0);
  assert.equal(vault.pendingFiles().length, 1);
});

test("pre-stdout review cannot touch regenerated same-SHA output from a new delete generation", async t => {
  const { vault, sha256, call, erase, source } = fixture(t);
  const pending = await call("crop", { ref: sha256, boxes: [region] }, { deferBatch: true });
  await erase();
  vault.ingestFile(source);
  const crop = prepareCropRef(vault, sha256, { boxes: [region] }).render().crops[0];
  const old = new Date(Date.now() - 10_000);
  fs.utimesSync(crop.outputPath, old, old);
  const before = fs.statSync(crop.outputPath).mtimeMs;
  assert.equal(pending.finish().result.isError, true);
  assert.equal(fs.statSync(crop.outputPath).mtimeMs, before);
});

for (const change of ["deleteGen", "blobIdentity"]) {
  test("prewarm rechecks " + change + " inside its publish lock, even with the original index and note", async t => {
    const { vault, blobPath, warm, idle } = fixture(t);
    const publish = IrisVault.prototype.publishCold;
    const late = t.mock.method(IrisVault.prototype, "publishCold", function(...args) {
      if (change === "deleteGen") this.withLock(() => bumpGenerationLocked(this.root, "deleteGen"));
      else fs.utimesSync(blobPath, 10, 10);
      return publish.apply(this, args);
    });
    assert.deepEqual(await warm(), ["cold"]);
    await idle();
    assert.equal(late.mock.callCount(), 1);
    assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  });

  test("late thumbnail checks " + change + " after the worker and before publishing either half", async t => {
    const { vault, sha256, thumb, blobPath } = fixture(t);
    const entered = holdWorker(t, "thumb"), request = getAppImage(vault, { sha256, tier: "thumb" });
    const resume = await entered;
    if (change === "deleteGen") vault.withLock(() => bumpGenerationLocked(vault.root, "deleteGen"));
    else fs.utimesSync(blobPath, 10, 10);
    resume();
    await assert.rejects(request, { code: "IMAGE_NOT_FOUND" });
    assert.ok(!fs.existsSync(thumb) && !fs.existsSync(thumb + ".sha256"));
  });
}

test("queued and dispatched thumbnail reads cannot attach to a new import of the same bytes", async t => {
  const { vault, sha256, erase, source, thumb, configOptions } = fixture(t);
  const args = { sha256, tier: "thumb", vaultEpoch: 1 };
  const binding = acceptAppRead("iris_app_image", args, configOptions);
  const entered = holdWorker(t, "thumb"), request = getAppImage(vault, args);
  const resume = await entered;
  try {
    await erase();
    assert.equal(vault.ingestFile(source).sha256, sha256);
  } finally { resume(); }
  await assert.rejects(request, { code: "IMAGE_NOT_FOUND" });
  const queued = await executeAppTool("iris_app_image", args, { configOptions, binding });
  assert.equal(queued.structuredContent.error.code, "IMAGE_NOT_FOUND");
  assert.ok(!fs.existsSync(thumb) && !fs.existsSync(thumb + ".sha256"));
  assert.equal((await getAppImage(vault, args)).eof, true);
  assert.ok(fs.existsSync(thumb) && fs.existsSync(thumb + ".sha256"));
});

test("cached crops and overviews revalidate the bound generation and original before touching any output", t => {
  const { vault, sha256, blobPath } = fixture(t);
  const plans = [
    () => prepareCropRef(vault, sha256, { boxes: [region] }),
    () => prepareOverviewRef(vault, sha256, { ruler: true }),
  ];
  for (const make of plans) {
    make().render();
    const hit = make().render();
    assert.equal(hit.cached ?? hit.crops[0].cached, true);
  }
  const stale = plans.map(make => make());
  const prune = t.mock.method(vault, "pruneCrops");
  vault.withLock(() => bumpGenerationLocked(vault.root, "deleteGen"));
  for (const plan of stale) assert.throws(plan.render, err => err.details?.code === "IMAGE_NOT_FOUND");
  const missing = plans.map(make => make());
  fs.unlinkSync(blobPath);
  for (const plan of missing) assert.throws(plan.render);
  assert.equal(prune.mock.callCount(), 0);
});

test("replayed completed upload verifies the exact operation and logs the closed stale code", async t => {
  const { vault, sha256, bytes, source, erase, call } = fixture(t);
  const { uploadId } = beginUpload(vault, { bytes: bytes.length, via: "app-drop", originalName: "source.png" }, "A");
  writeChunk(vault, { uploadId, offset: 0, chunkSha256: sha256, base64: bytes.toString("base64") });
  const retry = () => commitUpload(vault, { uploadId }, "A");
  const receipt = retry();
  assert.equal(receipt.attachAllowed, true);
  assert.deepEqual(retry(), receipt);
  await erase();
  assert.throws(retry, { code: "UPLOAD_RECEIPT_STALE" });
  assert.equal(vault.loadIndex().items[sha256], undefined);
  vault.ingestFile(source);
  assert.throws(retry, { code: "UPLOAD_RECEIPT_STALE" });
  const result = await call("app_ingest_commit", { uploadId });
  assert.equal(result.result.structuredContent.error.code, "UPLOAD_RECEIPT_STALE");
  const event = readOperations(vault).items[0];
  assert.equal(event.event, "ingest.commit");
  assert.equal(event.code, "UPLOAD_RECEIPT_STALE");
  assert.ok(!JSON.stringify(event).includes(uploadId));
  const doc = vault.loadNoteDoc(sha256);
  assert.equal(doc.seenCount, 1);
  assert.equal(doc.uploadCommits, undefined);
  assert.equal(vault.verify().ok, true);
});

for (const pending of [true, false]) {
  test("terminal skip becomes cold on " + (pending ? "111 pending" : "same SHA re-import") + " without a new attempt", async t => {
    const { vault, sha256, source, erase, call } = fixture(t, stage => {
      if (pending && stage === "afterIntent") throw new Error("stop");
    });
    vault.appendNote(sha256, { level: "verified-1:1", content: "read", region });
    const paneId = randomUUID();
    const run = async revision => (await call("app_prewarm", { paneId, revision, vaultEpoch: 1,
      waitForResult: true, items: [{ sha256, region: null, attempt: 1 }] })).result.structuredContent.data.states;
    assert.deepEqual(await run(1), ["skip"]);
    assert.deepEqual(await run(2), ["skip"]);
    await erase(pending ? "DELETE_FAILED" : undefined);
    if (!pending) vault.ingestFile(source);
    assert.deepEqual(await run(3), ["cold"]);
  });
}

test("generation changes between review and ACK block evidence and consumption even for identical inodes", async t => {
  const { vault, sha256, call } = fixture(t);
  const record = t.mock.method(cropEvidence, "record");
  const batches = [];
  for (const [name, args] of [["crop", { ref: sha256, boxes: [region] }], ["inspect", { paths: [sha256], overview: false }]]) {
    const batch = await call(name, args, { deferBatch: true });
    assert.equal(batch.finish().result.isError, false);
    batches.push(batch);
  }
  vault.withLock(() => bumpGenerationLocked(vault.root, "deleteGen"));
  for (const batch of batches) batch.confirmDelivery();
  assert.equal(record.mock.callCount(), 0);
  assert.deepEqual(consumption.query(vault.physicalKey, "A", [{ sha256 }, { sha256, region }]).consumed, [null, null]);
});

for (const interrupted of [false, true]) {
  test("delete invalidates full + region watermarks and all sessions' evidence before late delivery" +
    (interrupted ? " even with pending recovery" : ""), async t => {
    const { vault, sha256, call, client, erase, source } = fixture(t, stage => {
      if (interrupted && stage === "afterBlob") throw new Error("crash");
    });
    const record = t.mock.method(cropEvidence, "record");
    const read = id => consumption.query(vault.physicalKey, id, [{ sha256 }, { sha256, region }]).consumed;
    const stage = async (run, name, args) => {
      const batch = await run(name, args, { deferBatch: true });
      assert.equal(batch.finish().result.isError, false);
      return batch;
    };
    const crop = run => stage(run, "crop", { ref: sha256, boxes: [region] });
    const whole = run => stage(run, "inspect", { paths: [sha256], overview: false });
    for (const [id, run] of [["A", call], ["B", client("B")]]) {
      (await crop(run)).confirmDelivery();
      (await whole(run)).confirmDelivery();
      assert.ok(read(id).every(seq => seq > 0));
    }
    const proofs = record.mock.calls.map(c => c.arguments[0]);
    assert.equal(proofs.length, 2);
    assert.ok(proofs.every(proof => cropEvidence.coverage(proof, region) === "covered"));
    const pending = [await crop(call), await whole(call)];
    assert.equal((await erase()).pendingRecovery, interrupted);
    if (interrupted) vault.rebuildIndex();
    vault.ingestFile(source);
    for (const batch of pending) batch.confirmDelivery();
    assert.ok(proofs.every(proof => cropEvidence.coverage(proof, region) === "unverified"));
    for (const id of ["A", "B"]) assert.deepEqual(read(id), [null, null]);
    (await crop(call)).confirmDelivery();
    assert.ok(read("A")[1] > 0);
    assert.equal(cropEvidence.coverage(record.mock.calls.at(-1).arguments[0], region), "covered");
  });
}

test("a peer stdio process cannot leave or restore watermarks across deletion and same-SHA re-import", async t => {
  const { vault, sha256, call, source } = fixture(t);
  const stage = async (name, args) => {
    const batch = await call(name, args, { deferBatch: true });
    assert.equal(batch.finish().result.isError, false);
    return batch;
  };
  const read = async () => (await call("app_consumption", {
    items: [{ sha256, region: null }, { sha256, region }],
  })).result.structuredContent.data.consumed;
  const crop = () => stage("crop", { ref: sha256, boxes: [region] });
  const inspect = () => stage("inspect", { paths: [sha256], overview: false });
  (await crop()).confirmDelivery();
  (await inspect()).confirmDelivery();
  assert.ok((await read()).every(seq => seq > 0));
  const pending = [await crop(), await inspect()];
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { executeAppTool } from "${new URL("../src/app-router.mjs", import.meta.url)}";
    const remove = async (action, args) => (await executeAppTool("iris_app_manage", {
      paneId: "${randomUUID()}", sha256: "${sha256}", vaultEpoch: 1, action, ...args,
    })).structuredContent.data;
    const { noteRev, confirmToken } = await remove("previewDelete");
    const result = await remove("confirmDelete", { expectedRev: noteRev, confirmToken, forceProtectedCrops: true });
    if (!result.deleteCommitted) process.exitCode = 1;
  `], { encoding: "utf8", windowsHide: true });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(vault.ingestFile(source).sha256, sha256);
  assert.deepEqual(await read(), [null, null]);
  for (const batch of pending) batch.confirmDelivery();
  assert.deepEqual(await read(), [null, null]);
  (await crop()).confirmDelivery();
  assert.ok((await read())[1] > 0);
});

test("even an apparently unchanged source identity cannot recredit a delayed pre-delete delivery", () => {
  const tracker = new CropEvidenceTracker();
  const binding = { physicalVaultKey: "A", sessionKey: "B", sha256: "a".repeat(64),
    conversationId: "C", sourceIdentity: "unchanged" };
  const peer = { ...binding, physicalVaultKey: "D" };
  const seq = tracker.start();
  tracker.invalidateForSha(binding.physicalVaultKey, binding.sha256);
  for (const id of [peer, binding]) tracker.record(id, [region], seq);
  assert.equal(tracker.coverage(binding, region), "unverified");
  assert.equal(tracker.coverage(peer, region), "covered");
  tracker.record(binding, [region], tracker.start());
  assert.equal(tracker.coverage(binding, region), "covered");
});
