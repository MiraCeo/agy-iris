import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { getEventListeners, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { beginUpload, commitUpload, writeChunk } from "../src/app-upload.mjs";
import { resolveConfig } from "../src/config.mjs";
import { consumption } from "../src/consumption.mjs";
import { MAX_DECODE_FILE_BYTES, pixelOpsReason } from "../src/headers.mjs";
import { encodePng, generateCrops, generateOverview, prepareCropRef, validCache } from "../src/imaging.mjs";
import { readOperations, recordOperation } from "../src/operation-log.mjs";
import { PrewarmSession, joinPrewarm, joinSheetPrewarm, resetPrewarmDiagnostics, revokePrewarm } from "../src/prewarm.mjs";
import { generateSheet, prepareSheet } from "../src/sheet.mjs";
import { IrisVault } from "../src/vault.mjs";

const selection = ({ sha256 }, region = null) => ({ sha256, region });
const pixel = { x: 0, y: 0, w: 1, h: 1 };
const roi = { x: 8, y: 4, w: 1900, h: 900 };
// With 60 px overlap the two 1050×980 tiles fit neither side by side nor
// stacked. Prewarm uses default packing, so each tile keeps its own cache key.
const twoTiles = { x: 0, y: 0, w: 2040, h: 980 };
const firstTile = { ...twoTiles, w: 1050 }, secondTile = { ...firstTile, x: 990 };

function image(width, height, format = "png") {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const y = Math.floor(i / width), x = i % width;
    data[i * 4] = x;
    data[i * 4 + 1] = y;
    data[i * 4 + 2] = x + y;
    data[i * 4 + 3] = x % 13 ? 255 : 0;
  }
  const src = { width, height, data };
  return format === "png" ? encodePng(src) : jpeg.encode(src, 85).data;
}

const twoTilePng = image(twoTiles.w, twoTiles.h);
// Exactly two per page: three columns would overflow, as would two rows.
const twoPagePngs = [670, 671, 672, 673].map(width =>
  encodePng({ width, height: 980, data: Buffer.alloc(width * 980 * 4, width % 256) }));

// Include the exact files, bytes, inodes and timestamps, not just the
// public projection: a rewrite of an unchanged note is a mutation too.
function snapshot(root, exclude) {
  return Object.fromEntries(fs.readdirSync(root).flatMap(name => {
    const file = path.join(root, name);
    if (file === exclude) return [];
    const s = fs.lstatSync(file, { bigint: true });
    return [[name, s.isDirectory() ? snapshot(file, exclude)
      : [s.ino, s.mtimeNs, s.ctimeNs, createHash("sha256").update(fs.readFileSync(file)).digest("hex")]]];
  }));
}

function fixture(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-prewarm-")));
  const options = {
    home: dir, env: {}, vaultDir: path.join(dir, "vault"), legacyDir: path.join(dir, "legacy"),
    configPath: path.join(dir, "prefs", "config.json"), pluginDir: path.join(dir, "plugin"),
  };
  for (const [key, value] of Object.entries({
    AGY_IRIS_PREWARM: "1", AGY_IRIS_OVERVIEW_MAX_SIDE: "512", AGY_IRIS_MAX_CROPS: "120",
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const config = resolveConfig(options);
  const vault = new IrisVault(config.root);
  const session = new PrewarmSession(), paneId = randomUUID();
  t.after(() => {
    session.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const binding = { config, options, state: { retired: false } };
  let revision = 0;
  function submit(paneId, revision, ...items) {
    return session.replace(binding, { paneId, revision, items });
  }
  const waitOn = (paneId, ...items) => session.replace(binding, { paneId, revision: ++revision, items, waitForResult: true });
  const wait = (...items) => waitOn(paneId, ...items);
  function replace(...items) {
    submit(paneId, ++revision, ...items);
    return session.whenIdle();
  }
  const jobs = [], post = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, "postMessage", function(job, ...rest) {
    if (job.jobType === "prewarm") jobs.push({
      thread: this.threadId, id: job.jobId, next: job.next, names: job.artifacts?.map(a => a.name),
      sheet: job.multiSource ? job : undefined,
      locked: fs.existsSync(vault.lockPath) || fs.existsSync(config.configPath + ".lock"),
      published: fs.readdirSync(vault.cropsDir).filter(name => name.endsWith(".png")),
    });
    return post.call(this, job, ...rest);
  });
  function ingest(bytes) {
    const input = path.join(dir, "input");
    fs.writeFileSync(input, bytes);
    return vault.ingestFile(input, { conversationId: "A", project: "fixture" });
  }
  return { dir, vault, jobs, replace, ingest, config, submit, paneId, wait, waitOn, binding, session };
}

// No prewarm action (including an all-hit intent) is allowed to make a log
// directory. Simulate the next ordinary business write to inspect the queue.
function flush(vault) {
  assert.equal(fs.existsSync(vault.logsDir), false);
  recordOperation(vault, "note", { source: "mcp" });
  const { items, invalid } = readOperations(vault);
  assert.equal(invalid, 0);
  assert.equal(items.shift().event, "note");
  assert.ok(items.every(event => event.source === "prewarm"));
  return items.reverse();
}

for (const format of ["png", "jpeg"]) {
  test(`pre-warm ${format}: auto single, fold and packed 1900×900 ROI match cold foreground output byte-for-byte`, async t => {
    const { dir, vault, jobs, wait, ingest } = fixture(t);
    const control = new IrisVault(path.join(dir, "foreground"));
    function pair(w, h) {
      const item = ingest(image(w, h, format));
      return [item, control.resolveRef(item.blobPath)];
    }
    const [large, single] = pair(2010, 1024), [strip, fold] = pair(41, 2533);
    vault.appendNote(large.sha256, { level: "overview", content: "retained observation" });
    const items = [selection(large), selection(strip), selection(large, roi)];
    const before = snapshot(vault.root, vault.cropsDir);
    const watermark = () => consumption.query(vault.physicalKey, "A", items);
    const initial = watermark();
    assert.deepEqual(await wait(...items), { accepted: true, revision: 1, states: ["ready", "ready", "ready"] });
    assert.deepEqual(snapshot(vault.root, vault.cropsDir), before);
    assert.deepEqual(watermark(), initial);
    assert.equal(jobs.length, 3);
    assert.equal(jobs.some(job => job.locked), false);
    assert.equal(new Set(jobs.map(job => job.thread)).size, 1);
    assert.ok(jobs.every(job => job.next === undefined && job.names.length === 1));

    const foreground = generateCrops(control, single, { boxes: [roi] });
    assert.equal(foreground.idMode, "request-v1");
    const expected = [generateOverview(control, single), generateOverview(control, fold), ...foreground.crops];
    assert.deepEqual(expected.slice(0, 2).map(a => a.layout), ["single", "fold"]);
    assert.match(expected[0].outputPath, /_m512_r1\.png$/);
    assert.match(expected[1].outputPath, /_m512_o120_a_k\d\.png$/);
    assert.equal(expected.length, 3);
    const sheet = expected[2];
    assert.equal(sheet.packed, true);
    // At loose spacing the two tiles fit vertically, but not side by side.
    assert.equal(sheet.size, "1012x1904");
    assert.match(sheet.outputPath, /_pk_v4_[a-f0-9]{16}\.png$/);
    assert.ok(jobs.some(job => job.names[0] === path.basename(sheet.outputPath)));
    assert.deepEqual(sheet.packedRegions, [
      { slot: "#1", readId: "#1.1", label: "r1c1", region: { ...roi, w: 980 }, dst: { x: 16, y: 36, w: 980, h: 900 } },
      { slot: "#2", readId: "#1.2", label: "r1c2", region: { ...roi, x: 928, w: 980 }, dst: { x: 16, y: 988, w: 980, h: 900 } },
    ]);
    assert.deepEqual(fs.readdirSync(vault.cropsDir).sort(), fs.readdirSync(control.cropsDir).sort());
    for (const { outputPath, cached } of expected) {
      assert.equal(cached, false);
      const file = path.join(vault.cropsDir, path.basename(outputPath));
      assert.ok(fs.statSync(file).mtimeMs <= Date.now() - 5000);
      for (const suffix of ["", ".sha256"]) {
        assert.deepEqual(fs.readFileSync(file + suffix), fs.readFileSync(outputPath + suffix));
      }
    }
    const row = vault.resolveRef(large.sha256);
    assert.ok(generateOverview(vault, row).cached);
    assert.ok(generateOverview(vault, vault.resolveRef(strip.sha256)).cached);
    const hit = generateCrops(vault, row, { boxes: [roi] });
    assert.equal(hit.idMode, "request-v1");
    assert.deepEqual(hit.crops[0].packedRegions, sheet.packedRegions);
    assert.ok(hit.crops.every(c => c.cached));
    const events = flush(vault);
    assert.deepEqual(events.map(e => e.strategy).sort(), ["crop", "fold", "single"]);
    for (const event of events) {
      const item = event.strategy === "fold" ? strip : large;
      assert.equal(event.event, event.strategy === "crop" ? "crop" : "overview");
      assert.equal(event.ref, item.sha256.slice(0, 8));
      assert.equal(event.bytes, item.bytes);
      assert.equal(event.ok, true);
      assert.equal(event.cached, false);
    }
  });
}

test("crop-pack: same-image ROIs join the exact foreground pack, deduplicating boxes before assigning read IDs", async t => {
  const { vault, config, wait, ingest, jobs } = fixture(t);
  const item = ingest(image(260, 120));
  const boxes = [{ x: 5, y: 10, w: 110, h: 90 }, { x: 145, y: 14, w: 80, h: 40 }];
  const [a, b] = boxes.map(box => selection(item, box));
  const pending = wait(a, selection(item), b, { ...a, sha256: a.sha256.toUpperCase() });
  await new Promise(setImmediate);
  const plan = prepareCropRef(vault, item.sha256, { boxes });
  const joined = joinPrewarm(vault, config, plan.item, plan.artifacts);
  assert.ok(joined instanceof Promise);
  const decode = t.mock.method(PNG.sync, "read");
  await joined;
  const { crops } = plan.render();
  assert.deepEqual((await pending).states, ["ready", "direct", "ready", "ready"]);
  assert.equal(decode.mock.callCount(), 0);
  assert.equal(crops.length, 1);
  assert.equal(crops[0].cached, true);
  assert.equal(crops[0].packed, true);
  assert.deepEqual(crops[0].packedRegions.map(p => p.region), boxes);
  assert.deepEqual(jobs.map(j => j.names), [[path.basename(crops[0].outputPath)]]);
  assert.deepEqual(flush(vault).map(e => [e.event, e.strategy, e.cached]), [["crop", "crop", false]]);
});

test("sheet-pack: verified notes and benign concurrent edits permit an exact PNG + JPEG join with no foreground decode", async t => {
  const { vault, config, wait, ingest, jobs } = fixture(t);
  const a = ingest(image(257, 120)), b = ingest(image(150, 96, "jpeg"));
  const refs = [a.sha256, b.sha256], args = { refs, grid: "pack" };
  vault.appendNote(a.sha256, { level: "verified-1:1", full: true, content: "already checked" });
  assert.equal(vault.loadIndexRaw().items[a.sha256].noteStatus, "verified-1:1");
  const plan = prepareSheet(vault, args), targets = plan.pendingPackTargets;
  const [artifact] = targets.artifacts;
  assert.deepEqual(targets.allShas, refs);
  assert.deepEqual(targets.allManagedNames, [artifact.name]);
  assert.match(artifact.name, /^sheet_sh1_[0-9a-f]{16}\.png$/);
  const identities = refs.map(sha => [sha, plan.evidenceSources.get(sha).sourceIdentity]);
  assert.equal(artifact.sourceDigest, createHash("sha256").update(JSON.stringify(identities)).digest("hex"));
  const pending = wait(selection(a), selection(b), selection(b));
  await new Promise(setImmediate);
  vault.appendNote(b.sha256, { level: "overview", content: "updated while rendering" });
  assert.equal(joinSheetPrewarm(vault, config, {
    ...targets, artifacts: [{ ...artifact, sourceDigest: "0".repeat(64) }],
  }), undefined);
  const joined = joinSheetPrewarm(vault, config, targets);
  assert.ok(joined instanceof Promise);
  const png = t.mock.method(PNG.sync, "read"), jpg = t.mock.method(jpeg, "decode");
  await joined;
  const { sheets: [sheet] } = plan.render({ joined: true });
  assert.deepEqual((await pending).states, ["ready", "ready", "ready"]);
  assert.deepEqual(jobs.map(j => j.names), [[artifact.name]]);
  assert.equal(sheet.cached, true);
  assert.equal(path.basename(sheet.outputPath), artifact.name);
  assert.deepEqual(sheet.packedRegions.map(p => p.sha256), refs);
  assert.equal(png.mock.callCount() + jpg.mock.callCount(), 0);
  const hot = prepareSheet(vault, args);
  assert.equal(hot.pendingPackTargets, undefined);
  hot.release();
  const bytes = fs.readFileSync(sheet.outputPath);
  fs.unlinkSync(sheet.outputPath);
  const cold = generateSheet(vault, args).sheets[0];
  assert.equal(cold.cached, false);
  assert.deepEqual(fs.readFileSync(cold.outputPath), bytes);
  const events = flush(vault);
  assert.deepEqual(events.map(e => [e.event, e.strategy, e.bytes, e.cached]), [["sheet", "sheet", a.bytes + b.bytes, false]]);
  assert.ok(!("ref" in events[0]));
});

test("sheet-pack: joined recheck repairs an evicted sibling hit and decodes only the missing page", async t => {
  const { vault, config, wait, ingest, jobs } = fixture(t);
  const rows = twoPagePngs.map(ingest), items = rows.map(row => selection(row));
  const args = { refs: rows.map(row => row.sha256), grid: "pack" };
  const [first, second] = generateSheet(vault, args).sheets;
  const original = fs.readFileSync(second.outputPath);
  fs.unlinkSync(second.outputPath);
  const plan = prepareSheet(vault, args), targets = plan.pendingPackTargets;
  assert.deepEqual(targets.allManagedNames, [first, second].map(p => path.basename(p.outputPath)));
  assert.deepEqual(targets.artifacts.map(a => a.name), [path.basename(second.outputPath)]);
  const pending = wait(...items);
  await new Promise(setImmediate);
  const joined = joinSheetPrewarm(vault, config, targets);
  assert.ok(joined instanceof Promise);
  fs.unlinkSync(first.outputPath);
  await joined;
  assert.deepEqual((await pending).states, Array(4).fill("cold"));
  assert.deepEqual(jobs.map(j => j.names), [[path.basename(second.outputPath)]]);
  assert.deepEqual(fs.readFileSync(second.outputPath), original);
  const decode = t.mock.method(PNG.sync, "read");
  const { sheets } = plan.render({ joined: true });
  assert.deepEqual(sheets.map(s => s.cached), [false, true]);
  assert.equal(decode.mock.callCount(), 2);
  assert.ok(sheets.every(s => validCache(vault, s.outputPath)));
});

test("sheet-pack: a peer eviction during the post-join fallback still runs the bounded second decode", t => {
  const { vault, ingest } = fixture(t);
  const args = { refs: twoPagePngs.map(png => ingest(png).sha256), grid: "pack" };
  const [first, second] = generateSheet(vault, args).sheets;
  fs.unlinkSync(first.outputPath);
  const plan = prepareSheet(vault, args);
  assert.deepEqual(plan.pendingPackTargets.artifacts.map(a => a.name), [path.basename(first.outputPath)]);
  // The flight settled without filling page one. Page two disappears only
  // after the post-join lock is released, while the foreground paints one.
  const read = PNG.sync.read;
  const decode = t.mock.method(PNG.sync, "read", (...params) => {
    assert.equal(vault._lockDepth, 0);
    if (decode.mock.callCount() === 0) fs.unlinkSync(second.outputPath);
    return read(...params);
  });
  const { sheets } = plan.render({ joined: true });
  assert.deepEqual(sheets.map(s => s.cached), [false, false]);
  assert.equal(decode.mock.callCount(), 4);
  assert.ok(sheets.every(s => validCache(vault, s.outputPath)));
});

test("sheet-pack: a failed initial unlock cannot advertise a join or acquire a second lock", t => {
  const { vault, ingest } = fixture(t);
  const refs = [ingest(image(111, 42)).sha256, ingest(image(120, 44)).sha256];
  const grid = prepareSheet(vault, { refs, grid: "2x2" });
  assert.ok(!("pendingPackTargets" in grid));
  grid.release();
  const lock = vault.withLock;
  const locks = t.mock.method(vault, "withLock", fn => ({ ...lock.call(vault, fn), lockReleased: false }));
  const plan = prepareSheet(vault, { refs, grid: "pack" });
  assert.ok(!("pendingPackTargets" in plan));
  assert.throws(() => plan.render({ joined: true }), { code: "LOCK_RECOVERY_REQUIRED" });
  assert.equal(locks.mock.callCount(), 1);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
});

test("sheet-pack: ordered retry tokens use the max per duplicate and recheck every source and sidecar", async t => {
  const { vault, wait, ingest, jobs } = fixture(t);
  const rows = twoPagePngs.map(ingest), items = rows.map(row => selection(row));
  const ready = Array(4).fill("ready"), cold = Array(4).fill("cold");
  const dup = { ...items[0], attempt: 9 };
  assert.deepEqual((await wait(...items, dup)).states, [...ready, "ready"]);
  assert.deepEqual(jobs.map(j => j.next), [undefined, 1]);
  const [first, last] = jobs[0].names;
  fs.unlinkSync(path.join(vault.cropsDir, last + ".sha256"));
  items[0] = dup;
  assert.deepEqual((await wait(...items)).states, cold);
  assert.equal(jobs.length, 2);
  items[1].attempt = 1; // tuple changed, group maximum still 9
  assert.deepEqual((await wait(...items)).states, ready);
  assert.deepEqual(jobs[2].names, [last]);
  fs.utimesSync(rows.at(-1).blobPath, 100, 100);
  assert.deepEqual((await wait(...items)).states, cold);
  assert.equal(jobs.length, 3);
  assert.ok(validCache(vault, path.join(vault.cropsDir, first)));
});

test("sheet-pack: deletion of a later page's source at the publish fence prevents even page one from committing", async t => {
  const { vault, wait, ingest } = fixture(t);
  const rows = twoPagePngs.map(ingest), last = rows.at(-1);
  const publish = IrisVault.prototype.publishCold;
  let locked, page;
  t.mock.method(IrisVault.prototype, "publishCold", function(artifact, png, digest, stillCurrent, gen) {
    return publish.call(this, artifact, png, digest, () => {
      locked = fs.existsSync(this.lockPath);
      page = artifact.placements.map(p => p.sha256);
      fs.unlinkSync(last.blobPath);
      return stillCurrent();
    }, gen);
  });
  assert.deepEqual((await wait(...rows.map(row => selection(row)))).states, Array(4).fill("cold"));
  assert.equal(locked, true);
  assert.deepEqual(page, rows.slice(0, 2).map(row => row.sha256));
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
});

test("sheet-pack: a malformed note, a missing blob or failed CAS check on a later member fails the entire group", async t => {
  const { vault, wait, ingest, jobs } = fixture(t);
  const bytes = image(182, 65), a = ingest(image(120, 70)), b = ingest(bytes);
  const note = fs.readFileSync(b.notePath);
  const retry = async attempt => (await wait(selection(a), { ...selection(b), attempt })).states;
  fs.writeFileSync(b.notePath, "{");
  assert.deepEqual(await retry(1), ["cold", "cold"]);
  fs.writeFileSync(b.notePath, note);
  fs.unlinkSync(b.blobPath);
  assert.deepEqual(await retry(2), ["cold", "cold"]);
  assert.deepEqual(jobs, []);
  const corrupt = Buffer.from(bytes);
  corrupt[corrupt.length - 1] ^= 1;
  fs.writeFileSync(b.blobPath, corrupt);
  assert.deepEqual(await retry(3), ["cold", "cold"]);
  assert.equal(jobs.length, 1);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  fs.writeFileSync(b.blobPath, bytes);
  assert.deepEqual(await retry(4), ["ready", "ready"]);
});

test("sheet-pack: too many unique pages for maxCrops is CACHE_BUSY before dispatch", async t => {
  const { vault, wait, ingest, jobs } = fixture(t);
  const rows = twoPagePngs.map(ingest);
  process.env.AGY_IRIS_MAX_CROPS = "1";
  assert.deepEqual((await wait(...rows.map(row => selection(row)))).states, Array(4).fill("cold"));
  assert.deepEqual(jobs, []);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  assert.deepEqual(flush(vault).map(e => [e.event, e.ok, e.code]), [["sheet", false, "CACHE_BUSY"]]);
});

test("worker rejects mixed prewarm modes and drops sheet state on failure, cancellation and completion", { timeout: 10_000 }, async t => {
  const { wait, ingest, jobs } = fixture(t);
  const items = [ingest(image(60, 60)), ingest(image(80, 60))].map(row => selection(row));
  assert.deepEqual((await wait(...items)).states, ["ready", "ready"]);
  const { root, artifacts: [page] } = jobs[0].sheet;
  const [first] = page.placements;
  const crop = { kind: "crop", name: "crop.png", box: pixel };
  const worker = new Worker(new URL("../src/image-worker.mjs", import.meta.url), { execArgv: [] });
  t.after(() => worker.terminate());
  const send = job => worker.postMessage({ jobId: 1, jobType: "prewarm", root, ...job });
  const run = async job => {
    send(job);
    const [reply] = await once(worker, "message");
    return reply;
  };
  const start = (...artifacts) => run({ multiSource: true, artifacts });
  const rejected = async pending => assert.equal((await pending).error, "RENDER_FAILED");
  // A valid first artifact must not hide an incompatible later one.
  await rejected(run({ ...first, artifacts: [crop, page] }));
  await rejected(start(page, crop));
  const changed = { ...page, placements: [{ ...first, source: "stale" }] };
  assert.ok((await start(page, changed)).chunk);
  await rejected(run({ next: 1 }));
  await rejected(run({ next: 0 }));
  assert.ok((await start(page, page)).chunk);
  send({ cancel: true });
  await rejected(run({ next: 1 }));
  assert.ok((await start(page)).chunk);
  await rejected(run({ next: 0 }));
});

test("deferred prewarm logs count one intent across duplicate panes, all hits and mixed tile regeneration", async t => {
  const { vault, jobs, replace, submit, ingest } = fixture(t);
  const item = ingest(twoTilePng), crop = selection(item, twoTiles);
  const idle = replace(crop, crop);
  submit(randomUUID(), 1, crop); // joins the same two-tile flight
  await idle;
  assert.deepEqual(jobs.map(job => job.next), [undefined, 1]); // one decode, one continuation
  assert.equal(jobs[0].id, jobs[1].id);
  assert.deepEqual(jobs[0].names, [
    item.sha256 + "_c_v4_0_0_1050x980.png", item.sha256 + "_c_v4_990_0_1050x980.png",
  ]);
  assert.deepEqual(jobs[1].published, [jobs[0].names[0]]);
  await replace(crop); // retained selection, not a new intent
  await replace();
  await replace(crop, crop);
  assert.equal(jobs.length, 2);
  await replace();
  fs.unlinkSync(path.join(vault.cropsDir, jobs[0].names[1] + ".sha256"));
  await replace(crop);
  assert.equal(jobs.length, 3);
  assert.deepEqual(jobs[2].names, [jobs[0].names[1]]);
  const events = flush(vault);
  assert.deepEqual(events.map(e => e.cached), [false, true, false]);
  assert.ok(events.every(e => e.event === "crop" && e.strategy === "crop" && e.ok && e.ref === item.sha256.slice(0, 8)));
  const raw = fs.readFileSync(path.join(vault.logsDir, "iris.jsonl"), "utf8");
  for (const secret of [item.sha256, item.blobPath, "input", "fixture"]) assert.ok(!raw.includes(secret));
});

test("revoked, stale, direct, missing and disabled selections never enqueue success", async t => {
  const { vault, jobs, replace, submit, paneId, ingest } = fixture(t);
  const large = selection(ingest(image(2010, 9))), direct = selection(ingest(image(1, 1)));
  const pending = replace(large);
  await new Promise(setImmediate); // dispatched, but the worker has not delivered
  assert.equal(jobs.length, 1);
  await replace();
  await pending;
  submit(paneId, 1, large);
  await new Promise(setImmediate);
  await replace(direct, selection({ sha256: "a".repeat(64) }));
  process.env.AGY_IRIS_PREWARM = "0";
  await replace(large);
  assert.equal(jobs.length, 1);
  assert.deepEqual(flush(vault), []);
});

test("a 2040×980 ROI with only one published tile is cold even when that tile's own subscriber is ready", async t => {
  const { vault, wait, waitOn, ingest, jobs } = fixture(t);
  const item = ingest(twoTilePng);
  // The ROI fits the per-call limit, but the first tile fills the last slot.
  generateCrops(vault, vault.resolveRef(item.sha256), { boxes: [pixel] });
  process.env.AGY_IRIS_MAX_CROPS = "2";
  const full = selection(item, twoTiles), first = selection(item, firstTile);
  const [main, peer] = await Promise.all([wait(full, full), waitOn(randomUUID(), first)]);
  assert.deepEqual(main, { accepted: true, revision: 1, states: ["cold", "cold"] });
  assert.deepEqual(peer.states, ["ready"]);
  assert.equal(jobs.filter(job => job.names).length, 1, "overlap joins the same flight");
  assert.equal(fs.readdirSync(vault.cropsDir).filter(name => name.endsWith(".png")).length, 2);
  const events = flush(vault);
  assert.equal(events.length, 2);
  assert.ok(events.every(e => e.event === "crop"));
  assert.equal(events.find(e => e.ok).cached, false);
  assert.ok(!("cached" in events.find(e => !e.ok)));
});

test("direct-read size and verified notes skip whole images but not explicit 1:1 selections", async t => {
  const { vault, jobs, wait, ingest } = fixture(t);
  const small = ingest(image(2000, 9)), large = ingest(image(2001, 9));
  vault.appendNote(large.sha256, { level: "verified-1:1", content: "confirmed", region: pixel });
  assert.deepEqual((await wait(selection(small), selection(large))).states, ["direct", "skip"]);
  assert.equal(jobs.length, 0);
  const crop = selection(large, pixel), direct = selection(small), skip = selection(large);
  assert.deepEqual(await wait(crop, direct, selection(small, pixel), skip, skip, crop, direct, crop), {
    accepted: true, revision: 2, states: ["ready", "direct", "ready", "skip", "skip", "ready", "direct", "ready"],
  });
  assert.equal(jobs.length, 2);
  for (const { sha256 } of [small, large]) {
    assert.ok(validCache(vault, path.join(vault.cropsDir, sha256 + "_c_v4_0_0_1x1.png"), 1, 1));
  }
});

test("valid hits never refresh timestamps; missing or corrupt sidecars regenerate only the bad tile", async t => {
  const { vault, jobs, replace, ingest } = fixture(t);
  const item = ingest(twoTilePng);
  const { crops } = generateCrops(vault, vault.resolveRef(item.sha256), { boxes: [twoTiles] });
  assert.deepEqual(crops.map(c => c.readId), ["#1.1", "#1.2"]);
  assert.deepEqual(crops.map(c => c.region), [firstTile, secondTile]);
  for (const { outputPath } of crops) fs.utimesSync(outputPath, 100, 100);
  const files = snapshot(vault.cropsDir);
  await replace(selection(item, twoTiles));
  assert.deepEqual(snapshot(vault.cropsDir), files);
  assert.equal(jobs.length, 0);
  const [{ outputPath: safe }, { outputPath: damaged }] = crops;
  const original = fs.readFileSync(damaged);
  for (const corrupt of [false, true]) {
    await replace();
    if (corrupt) fs.writeFileSync(damaged + ".sha256", "0".repeat(64));
    else fs.unlinkSync(damaged + ".sha256");
    await replace(selection(item, twoTiles));
    assert.deepEqual(jobs.at(-1).names, [path.basename(damaged)]);
    assert.ok(validCache(vault, damaged, secondTile.w, secondTile.h));
    assert.deepEqual(fs.readFileSync(damaged), original);
    const now = snapshot(vault.cropsDir);
    for (const key of [path.basename(safe), path.basename(safe) + ".sha256"]) assert.deepEqual(now[key], files[key]);
  }
  assert.equal(jobs.length, 2);
});

test("WebP, GIF, BMP, Adam7, non-8-bit and over-budget metadata never enter the worker", async t => {
  const { vault, jobs, wait, ingest } = fixture(t);
  const webp = Buffer.from("5249464612000000574542505650384c050000002f0000000000", "hex");
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  const bmp = Buffer.from("424d3a000000000000003600000028000000010000000100000001001800".padEnd(116, "0"), "hex");
  const adam7 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAFoEvQfAAAACklEQVR4AWMAAQAABQABNtCI3QAAAABJRU5ErkJggg==", "base64");
  // Header-only eligibility fixtures: none of these payloads should be decoded.
  const sixteen = image(1, 1);
  sixteen[24] = 16;
  const huge = image(1, 1);
  huge.writeUInt32BE(64_000_001, 16);
  const photo = image(2, 2, "jpeg");
  const sof = photo.indexOf(Buffer.from([0xff, 0xc0]));
  photo.writeUInt16BE(8000, sof + 5);
  photo.writeUInt16BE(8000, sof + 7);
  const items = [webp, gif, bmp, adam7, sixteen, huge, photo].map(ingest);
  assert.deepEqual(items.map(i => i.pixelOpsReason), [
    "UNSUPPORTED_FORMAT", "UNSUPPORTED_FORMAT", "UNSUPPORTED_FORMAT", "PNG_INTERLACED",
    "UNSUPPORTED_BIT_DEPTH", "PIXEL_LIMIT", "JPEG_DECODER_MEMORY_LIMIT",
  ]);
  // Model a >100 MiB v1 projection without allocating a 100 MiB test blob.
  const big = ingest(image(2001, 1));
  const index = vault.loadIndexRaw(), note = JSON.parse(fs.readFileSync(big.notePath));
  index.items[big.sha256].bytes = note.image.bytes = MAX_DECODE_FILE_BYTES + 1;
  fs.writeFileSync(vault.indexPath, JSON.stringify(index));
  fs.writeFileSync(big.notePath, JSON.stringify(note));
  assert.equal(pixelOpsReason(vault.loadIndexRaw().items[big.sha256]), "FILE_SIZE_LIMIT");
  items.push(big);
  assert.deepEqual((await wait(...items.map(item => selection(item)))).states,
    ["direct", "skip", "skip", "direct", "direct", "skip", "skip", "skip"]);
  assert.deepEqual((await wait(...items.map(item => selection(item, pixel)))).states, Array(8).fill("skip"));
  assert.deepEqual(jobs, []);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
});

test("pending recovery, vault locks, malformed notes and active uploads are never repaired or touched", async t => {
  const { vault, jobs, replace, ingest } = fixture(t);
  const item = ingest(image(2001, 9));
  async function skip() {
    const before = snapshot(vault.root);
    await replace(selection(item), selection(item, pixel));
    await replace();
    assert.deepEqual(snapshot(vault.root), before);
    assert.deepEqual(jobs, []);
  }
  const pending = path.join(vault.pendingDir, item.sha256 + ".json");
  fs.writeFileSync(pending, "{");
  await skip();
  fs.unlinkSync(pending);
  fs.mkdirSync(vault.lockPath);
  await skip();
  fs.rmdirSync(vault.lockPath);
  const note = fs.readFileSync(item.notePath);
  fs.writeFileSync(item.notePath, "{");
  await skip();
  fs.writeFileSync(item.notePath, note);
  beginUpload(vault, { bytes: 123, originalName: "next.png", via: "app-drop" }, "A");
  await skip();
});

test("pre-warming a just-committed upload leaves its retained receipt and source history intact", async t => {
  const { vault, jobs, replace } = fixture(t);
  const bytes = image(2010, 11);
  const { uploadId } = beginUpload(vault, { bytes: bytes.length, originalName: "new.png", via: "app-paste" }, "A");
  writeChunk(vault, { uploadId, offset: 0, base64: bytes.toString("base64"),
    chunkSha256: createHash("sha256").update(bytes).digest("hex") });
  const receipt = commitUpload(vault, { uploadId }, "A");
  const before = snapshot(vault.root, vault.cropsDir);
  const open = t.mock.method(fs, "openSync");
  await replace(selection(receipt));
  assert.ok(!open.mock.calls.some(({ arguments: [file] }) => file === receipt.blobPath), "CAS bytes read on main thread");
  open.mock.restore();
  assert.equal(jobs.length, 1);
  assert.deepEqual(snapshot(vault.root, vault.cropsDir), before);
  assert.deepEqual(commitUpload(vault, { uploadId }, "A"), receipt);
  assert.ok(generateOverview(vault, vault.resolveRef(receipt.sha256)).cached);
});

test("full cache: existing hit remains ready without a second hash or mtime refresh; no evictions", async t => {
  const { vault, jobs, wait, ingest } = fixture(t);
  const item = ingest(image(2001, 9)), small = ingest(image(1, 1));
  const { outputPath } = generateOverview(vault, vault.resolveRef(item.sha256));
  fs.utimesSync(outputPath, 100, 100);
  const before = snapshot(vault.cropsDir);
  process.env.AGY_IRIS_MAX_CROPS = "1";
  const open = t.mock.method(fs, "openSync");
  assert.deepEqual((await wait(selection(item, pixel), selection(item), selection(small), selection(item))).states,
    ["cold", "ready", "direct", "ready"]);
  assert.equal(open.mock.calls.filter(({ arguments: [file] }) => file === outputPath).length, 1);
  open.mock.restore();
  assert.deepEqual(jobs, []);
  assert.deepEqual(snapshot(vault.cropsDir), before);
});

test("CAS corruption is cold, not auto-retried; a changed attempt rechecks without an intervening revoke", async t => {
  const { vault, jobs, wait, ingest } = fixture(t);
  const bytes = image(2001, 9), item = ingest(bytes);
  const broken = Buffer.from(bytes);
  broken[broken.length - 1] ^= 1;
  fs.writeFileSync(item.blobPath, broken);
  assert.deepEqual((await wait(selection(item))).states, ["cold"]);
  assert.equal(jobs.length, 1);
  assert.deepEqual(fs.readdirSync(vault.cropsDir), []);
  fs.writeFileSync(item.blobPath, bytes);
  assert.deepEqual((await wait(selection(item))).states, ["cold"]);
  assert.equal(jobs.length, 1);
  const retry = { ...selection(item), attempt: 1 };
  assert.deepEqual((await wait(retry)).states, ["ready"]);
  assert.deepEqual((await wait(retry)).states, ["ready"]);
  assert.deepEqual((await wait({ ...retry, attempt: 2 })).states, ["ready"]);
  assert.equal(jobs.length, 2);
  assert.ok(generateOverview(vault, vault.resolveRef(item.sha256)).cached);
  const events = flush(vault);
  assert.deepEqual(events.map(e => e.ok), [false, true, true]);
  assert.deepEqual(events.map(e => e.cached), [undefined, false, true]);
  assert.equal(events[0].code, "RENDER_FAILED");
  assert.ok(!("cached" in events[0]));
});

test("AGY_IRIS_PREWARM=0 is a no-op even with eligible items; foreground rendering still works", async t => {
  const { vault, jobs, wait, ingest, config } = fixture(t);
  const item = ingest(image(2001, 9));
  const before = snapshot(vault.root);
  process.env.AGY_IRIS_PREWARM = "0";
  assert.deepEqual((await wait(selection(item), selection(item, pixel))).states, ["cold", "cold"]);
  assert.deepEqual(snapshot(vault.root), before);
  assert.deepEqual(jobs, []);
  assert.equal(fs.existsSync(path.dirname(config.configPath)), false);
  assert.equal(generateOverview(vault, vault.resolveRef(item.sha256)).cached, false);
});

test("newer revisions settle obsolete waiters immediately, without piling up listeners or restarting work", async t => {
  const { session, binding, jobs, paneId, ingest, vault } = fixture(t);
  const item = selection(ingest(image(2010, 10))), { signal } = new AbortController();
  const send = (revision, items = [item]) =>
    session.replace(binding, { paneId, revision, items, waitForResult: true }, signal);
  let result = send(1);
  await new Promise(setImmediate); // flight is running
  assert.equal(jobs.length, 1);
  for (let revision = 2; revision <= 50; revision++) {
    const stale = result;
    result = send(revision, [{ ...item, attempt: revision }]);
    assert.equal(await Promise.race([stale, Promise.resolve("blocked")]), undefined);
    assert.equal(getEventListeners(signal, "abort").length, 1);
  }
  assert.equal(send(20), undefined); // can't displace the current waiter
  assert.deepEqual(await result, { accepted: true, revision: 50, states: ["ready"] });
  assert.equal(getEventListeners(signal, "abort").length, 0);
  assert.equal(jobs.length, 1);
  assert.equal(flush(vault).length, 1);
  assert.equal(send(51, []), undefined);
  const waiting = send(52);
  revokePrewarm(vault.physicalKey);
  assert.equal(await waiting, undefined);
  assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("intent timeouts and the 16-intent cap are cold; legacy submissions never wait", async t => {
  const { wait, submit, jobs, ingest } = fixture(t);
  const item = ingest(image(60, 10)), crop = x => selection(item, { ...pixel, x });
  const timer = globalThis.setTimeout, expiries = [];
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms === 60_000) expiries.push(fn);
    return timer(fn, ms, ...args);
  });
  const pending = wait(crop(0));
  expiries[0]();
  assert.deepEqual((await pending).states, ["cold"]);
  for (let i = 1; i <= 16; i++) assert.equal(submit(randomUUID(), 1, crop(i)), undefined);
  assert.deepEqual((await wait(crop(22))).states, ["cold"]);
  assert.equal(expiries.length, 17);
  assert.equal(jobs.length, 0);
});

test("foreground wins both a running publish and a queued beforeStart: both intents are verified hits", async t => {
  const { vault, wait, ingest, jobs } = fixture(t);
  const items = [ingest(image(2001, 9)), ingest(image(2010, 11))];
  const pending = wait(...items.map(item => selection(item)));
  await new Promise(setImmediate);
  assert.equal(jobs.length, 1);
  for (const item of items) generateOverview(vault, vault.resolveRef(item.sha256));
  const before = snapshot(vault.cropsDir);
  assert.deepEqual((await pending).states, ["ready", "ready"]);
  assert.equal(jobs.length, 1);
  assert.deepEqual(snapshot(vault.cropsDir), before);
  assert.deepEqual(flush(vault).map(event => event.cached), [true, true]);
});

test("successful publication waits for unlock; permanent failure is cold without leaking diagnostics", async t => {
  const { vault, wait, ingest } = fixture(t);
  const item = ingest(image(2001, 9)), publish = IrisVault.prototype.publishCold;
  let published, unlock;
  const injected = new Promise(resolve => { published = resolve; });
  const pendingUnlock = new Promise(resolve => { unlock = resolve; });
  t.after(resetPrewarmDiagnostics);
  t.mock.method(IrisVault.prototype, "publishCold", function(...args) {
    const result = publish.apply(this, args);
    published();
    return { ...result, lockPath: this.lockPath, vaultLockReleased: false, pendingUnlock };
  });
  const pending = wait(selection(item));
  await injected;
  await new Promise(setImmediate);
  assert.equal(await Promise.race([pending, Promise.resolve("held")]), "held");
  unlock({ released: false, error: new Error("secret path") });
  assert.deepEqual(await pending, { accepted: true, revision: 1, states: ["cold"] });
  const [event] = flush(vault);
  assert.equal(event.code, "LOCK_RECOVERY_REQUIRED");
  assert.ok(!("cached" in event));
  assert.doesNotMatch(fs.readFileSync(path.join(vault.logsDir, "iris.jsonl"), "utf8"), /secret path|vault\.lock/);
});

test("P1-01: evicted cache downgrades reused ready slot to cold on subsequent revision without regenerating", async t => {
  const { vault, jobs, wait, ingest } = fixture(t);
  process.env.AGY_IRIS_MAX_CROPS = "1";
  const a = ingest(image(2001, 9)), b = ingest(image(2002, 9));
  const selA = selection(a), selB = selection(b);
  assert.deepEqual((await wait(selA)).states, ["ready"]);
  assert.equal(jobs.length, 1);
  const capped = new IrisVault(vault.root);
  const { outputPath: outB } = generateOverview(capped, capped.resolveRef(b.sha256));
  fs.utimesSync(outB, 200, 200);
  const before = snapshot(vault.cropsDir);
  assert.deepEqual((await wait(selA, selB)).states, ["cold", "ready"]);
  assert.equal(jobs.length, 1);
  assert.deepEqual(snapshot(vault.cropsDir), before);
});

test("P1-01: two-tile ROI where tile 1 is evicted before tile 2 settles returns cold and logs failure", async t => {
  const { vault, wait, ingest } = fixture(t);
  const item = ingest(twoTilePng);
  const res = generateCrops(vault, vault.resolveRef(item.sha256), { boxes: [twoTiles], autoTile: true });
  assert.equal(res.crops.length, 2);
  fs.rmSync(res.crops[1].outputPath, { force: true });
  fs.rmSync(res.crops[1].outputPath + ".sha256", { force: true });
  const publish = IrisVault.prototype.publishCold;
  t.mock.method(IrisVault.prototype, "publishCold", function(...args) {
    fs.rmSync(res.crops[0].outputPath, { force: true });
    fs.rmSync(res.crops[0].outputPath + ".sha256", { force: true });
    return publish.apply(this, args);
  });
  const reply = await wait(selection(item, twoTiles));
  assert.deepEqual(reply.states, ["cold"]);
  const [event] = flush(vault);
  assert.equal(event.ok, false);
});

test("P2-02: direct requires intact original blob and full-cache skip logs CACHE_BUSY instead of RENDER_FAILED", async t => {
  const { vault, wait, ingest } = fixture(t);
  const small = ingest(image(10, 10));
  fs.rmSync(small.blobPath, { force: true });
  assert.deepEqual((await wait(selection(small))).states, ["cold"]);

  process.env.AGY_IRIS_MAX_CROPS = "1";
  const a = ingest(image(2001, 9)), b = ingest(image(2002, 9));
  generateOverview(vault, vault.resolveRef(a.sha256));
  assert.deepEqual((await wait(selection(b))).states, ["cold"]);
  const [event] = flush(vault);
  assert.equal(event.ok, false);
  assert.equal(event.code, "CACHE_BUSY");
});

test("R2-P1-01 & R3-P1-01: tampered sidecar immediately after publishCold or before tile 2 finishes returns cold; crops/ junction rejected", async t => {
  const { dir, vault, wait, waitOn, ingest } = fixture(t);
  const item = ingest(twoTilePng);
  const publish = IrisVault.prototype.publishCold;
  let publishedFirst = null, count = 0;
  t.mock.method(IrisVault.prototype, "publishCold", function(artifact, ...rest) {
    const out = publish.call(this, artifact, ...rest);
    if (++count === 1 && out.published) {
      publishedFirst = path.join(this.cropsDir, artifact.name);
      // Tamper immediately after publishCold rename (before identity pinning) with an equal-length 64-byte wrong digest.
      fs.writeFileSync(publishedFirst + ".sha256", "0".repeat(64));
    }
    return out;
  });
  const fullSel = selection(item, twoTiles), tile1Sel = selection(item, firstTile);
  const peer = randomUUID();
  const check = async () => (await Promise.all([wait(fullSel), waitOn(peer, tile1Sel)])).flatMap(r => r.states);
  assert.deepEqual(await check(), ["cold", "cold"]);
  assert.equal(count, 2);
  assert.equal(validCache(vault, publishedFirst, firstTile.w, firstTile.h), false);
  // Subsequent revision reusing same attempt must also stay cold.
  assert.deepEqual(await check(), ["cold", "cold"]);
  const events = flush(vault);
  assert.equal(events.length, 2);
  assert.ok(events.every(e => e.ok === false && e.code === "RENDER_FAILED"));

  // Clean item succeeds, then moving crops/ behind a junction must downgrade reused ready to cold.
  const clean = ingest(image(2003, 9));
  const selClean = selection(clean);
  assert.deepEqual((await wait(selClean)).states, ["ready"]);
  const moved = path.join(dir, "moved-crops");
  fs.renameSync(vault.cropsDir, moved);
  fs.symlinkSync(moved, vault.cropsDir, "junction");
  assert.deepEqual((await wait(selClean)).states, ["cold"]);
});

test("R2-P2-01 & R3-P2-01: reused direct downgrades if original vanishes; shared flight propagates CACHE_BUSY to all subscribers", async t => {
  const { vault, jobs, wait, waitOn, submit, ingest } = fixture(t);
  const small = ingest(image(12, 12));
  const selSmall = selection(small);
  assert.deepEqual((await wait(selSmall)).states, ["direct"]);
  fs.rmSync(small.blobPath, { force: true });
  assert.deepEqual((await wait(selSmall)).states, ["cold"]);

  // 1 free slot (maxCrops=2 with 1 pre-filled): shared flight serves full ROI + tile 1 + tile 2.
  const wide = ingest(twoTilePng);
  generateCrops(vault, vault.resolveRef(wide.sha256), { boxes: [pixel] });
  process.env.AGY_IRIS_MAX_CROPS = "2";
  const fullSel = selection(wide, twoTiles);
  const tile1Sel = selection(wide, firstTile);
  const tile2Sel = selection(wide, secondTile);
  // Only two simultaneous waiters are allowed. Subscribe all three panes now
  // and collect the third pane's retained result after the shared flight ends.
  const last = randomUUID();
  const pending = Promise.all([wait(fullSel), waitOn(randomUUID(), tile1Sel)]);
  submit(last, 1, tile2Sel);
  const results = [...await pending, await waitOn(last, tile2Sel)];
  assert.deepEqual(results.flatMap(r => r.states), ["cold", "ready", "cold"]);
  assert.equal(jobs.filter(j => j.names).length, 1);
  const events = flush(vault);
  assert.equal(events.length, 3);
  const failed = events.filter(e => !e.ok);
  assert.equal(failed.length, 2);
  assert.deepEqual(failed.map(e => e.code), ["CACHE_BUSY", "CACHE_BUSY"]);
});
