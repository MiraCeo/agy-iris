import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { executeAppTool } from "../src/app-router.mjs";
import { beginUpload, writeChunk } from "../src/app-upload.mjs";
import { setConversationAliasLocked } from "../src/conversation-aliases.mjs";
import { bumpGenerationLocked, DeleteTokenStore, GENERATIONS_FILE, readGenerations } from "../src/governance.mjs";
import { IndexQueries } from "../src/index-query.mjs";
import { executeTool } from "../src/mcp-server.mjs";
import { readOperations } from "../src/operation-log.mjs";
import { InvalidParamsError, IrisVault, sha256Buffer } from "../src/vault.mjs";

const read = file => fs.readFileSync(file);
const json = file => JSON.parse(read(file));
const sentinel = "NEVER_IN_LOG_私人路径";
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const code = (reply, expected) => assert.equal(reply.error?.code, expected, JSON.stringify(reply.error));
const invalid = "DELETE_TOKEN_INVALID";
const unsafe = "UNSAFE_VAULT_ENTRY";
const hugeId = '"\\'.repeat(70_000);

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-delete-concurrency-")));
  const configOptions = { env: {}, home, legacyDir: path.join(home, "legacy"), vaultDir: path.join(home, "vault"),
    configPath: path.join(home, "prefs", "config.json") };
  const html = process.env.IRIS_APP_HTML;
  delete process.env.IRIS_APP_HTML;
  t.after(() => {
    if (html !== undefined) process.env.IRIS_APP_HTML = html;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const vault = new IrisVault(configOptions.vaultDir);
  const ingest = (width, meta = {}) => {
    const file = path.join(home, sentinel + width + ".png");
    fs.writeFileSync(file, PNG.sync.write(new PNG({ width, height: 11 })));
    return { ...vault.ingestFile(file, meta), file };
  };
  const target = ingest(9, { conversationId: "source-" + sentinel, project: sentinel, userTitle: sentinel });
  const { sha256, notePath, blobPath } = target;
  const base = { paneId: randomUUID(), sha256, vaultEpoch: 1 };
  let now = 0;
  const deleteTokens = new DeleteTokenStore({ now: () => now });
  const call = async (name, args, options) => (await executeAppTool("iris_app_" + name, args,
    { configOptions, deleteTokens, ...options })).structuredContent;
  const manage = (args, options) => call("manage", { ...base, ...args }, options);
  const preview = async () => {
    const result = await manage({ action: "previewDelete" });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.data;
  };
  const confirm = ({ noteRev, confirmToken }, args, options) => manage({
    action: "confirmDelete", expectedRev: noteRev, confirmToken, ...args,
  }, options);
  const intent = path.join(vault.pendingDir, sha256 + ".json");
  const crop = path.join(vault.cropsDir, sha256 + "_c_v4_x0_y0_9x11.png");
  const thumb = path.join(vault.thumbsDir, sha256 + "_th_t1_m320.png");
  const intact = () => {
    assert.equal(fs.existsSync(intent), false);
    assert.ok(fs.existsSync(notePath) && fs.existsSync(blobPath) && json(vault.indexPath).items[sha256]);
    assert.equal(readGenerations(vault.root).deleteGen, 0);
  };
  return { configOptions, home, vault, ingest, ...target, base, call, manage, preview, confirm, crop, thumb,
    intent, intact, advance: ms => { now += ms; } };
}

test("read-only full-SHA preview includes all sources, observation-only IDs, aliases and raw-byte revision", async t => {
  const { vault, preview, manage, confirm, sha256, notePath, file, bytes, configOptions } = fixture(t);
  vault.appendNote(sha256, { level: "overview", content: sentinel, aiTitle: "AI-" + sentinel });
  const doc = json(notePath);
  const long = sentinel.repeat(300);
  doc.sources.push({ ...doc.sources[0], conversationId: long });
  doc.observations[0].conversationId = "only-in-overview";
  doc.observations.push({ ...doc.observations[0], id: "obs_2", conversationId: long });
  fs.writeFileSync(notePath, JSON.stringify(doc, null, 3) + "\r\n");
  vault.withLock(() => setConversationAliasLocked(vault.root, {
    conversationId: long, label: sentinel, expectedAliasRevision: 0,
  }));
  const lookup = t.mock.method(IrisVault.prototype, "resolveRef", () => assert.fail("path resolution"));
  const writes = ["openSync", "mkdirSync", "unlinkSync", "renameSync", "linkSync", "writeFileSync", "appendFileSync"]
    .map(key => t.mock.method(fs, key));
  const p = await preview();
  code(await manage({ action: "previewDelete" }, { id: hugeId }), "DELETE_PREVIEW_TOO_LARGE");
  code(await manage({ action: "previewDelete", sha256: "0".repeat(64) }), "IMAGE_NOT_FOUND");
  await assert.rejects(manage({ action: "previewDelete", sha256: sha256.slice(0, 12) }), InvalidParamsError);
  for (const spy of writes) {
    if (spy === writes[0]) for (const { arguments: [, flags] } of spy.mock.calls) {
      if (typeof flags === "number") assert.equal(flags & (fs.constants.O_RDWR | fs.constants.O_WRONLY | fs.constants.O_CREAT), 0);
      else assert.equal(flags, "r");
    } else assert.equal(spy.mock.callCount(), 0);
    spy.mock.restore();
  }
  assert.equal(lookup.mock.callCount(), 0);
  assert.ok(!fs.existsSync(vault.logsDir) && !fs.existsSync(configOptions.configPath));
  assert.match(p.confirmToken, /^[0-9a-f]{64}$/);
  assert.match(p.recordId, /^[0-9a-f]{64}$/);
  assert.deepEqual(p, {
    ok: true, action: "previewDelete", sha256, shortId: sha256.slice(0, 8), confirmShortId: sha256.slice(0, 12),
    recordId: p.recordId,
    bytes, width: 9, height: 11, userTitle: sentinel, aiTitle: "AI-" + sentinel,
    originalNames: [path.basename(file)], projects: [sentinel], conversationIds: ["source-" + sentinel, long, "only-in-overview"],
    conversationAliases: [null, sentinel, null], sourceCount: 2, observationCount: 2, noteStatus: "overview",
    protectedCropCount: 0, protectedCropRetryAfterMs: 0, noteRev: sha256Buffer(read(notePath)),
    confirmToken: p.confirmToken, expiresInMs: 120_000,
  });
  const outcome = await confirm(p, {}, { id: hugeId });
  assert.deepEqual(outcome.data, { ok: true, action: "confirmDelete", sha256, deleteCommitted: true, indexUpdated: true,
    noteRemoved: true, cacheCleared: true, pendingRecovery: false, retryable: false, deleteGen: 1 });
  code(await confirm(p), invalid);
  const { items } = readOperations(vault);
  assert.equal(items.length, 2);
  assert.deepEqual(items.map(({ id, recordedAt, durationMs, ...event }) => {
    assert.ok(Number.isSafeInteger(durationMs) && durationMs >= 0);
    return event;
  }), [
    { event: "record.delete", ok: false, source: "app", code: invalid },
    { event: "record.delete", ok: true, source: "app", ref: sha256.slice(0, 8), bytes },
  ]);
  const log = read(path.join(vault.logsDir, "iris.jsonl")).toString();
  for (const secret of [sentinel, vault.root, p.noteRev, p.confirmToken, sha256, "only-in-overview"]) assert.ok(!log.includes(secret));
});

test("real batch receipts match record witnesses and expose a peer delete between confirmations", async t => {
  const { sha256, ingest, call, preview, confirm, manage, configOptions } = fixture(t);
  const second = ingest(10).sha256, peer = ingest(11).sha256;
  const check = async () => (await call("consumption", { checkRecords: true,
    items: [sha256, second, peer].map(sha256 => ({ sha256, region: null })),
  })).data;
  const initial = await check();
  const first = await preview();
  const next = (await manage({ action: "previewDelete", sha256: second })).data;
  assert.deepEqual([first.recordId, next.recordId], initial.recordIds.slice(0, 2));
  const receipt = (await confirm(first)).data;
  assert.equal(receipt.deleteGen, initial.deleteGen + 1);

  // A separate session has its own pane and token store but shares the durable generation.
  const options = { configOptions, deleteTokens: new DeleteTokenStore() };
  const other = { paneId: randomUUID(), vaultEpoch: 1, sha256: peer };
  const peerCall = async args => (await executeAppTool("iris_app_manage", { ...other, ...args }, options)).structuredContent.data;
  const { confirmToken, noteRev } = await peerCall({ action: "previewDelete" });
  assert.equal((await peerCall({ action: "confirmDelete", confirmToken, expectedRev: noteRev })).deleteGen,
    receipt.deleteGen + 1);
  const last = (await confirm(next, { sha256: second })).data;
  assert.equal(last.deleteCommitted, true);
  assert.equal(last.deleteGen, receipt.deleteGen + 2);
  const after = await check();
  assert.equal(after.deleteGen, last.deleteGen);
  assert.deepEqual(after.recordIds, [null, null, null]);
});

test("preview and confirmation never adopt an unconfigured Windows legacy vault", async t => {
  const { vault, configOptions, manage, confirm } = fixture(t);
  const options = { configOptions: { ...configOptions, vaultDir: undefined, legacyDir: vault.root, platform: "win32" } };
  const { data } = await manage({ action: "previewDelete" }, options);
  assert.equal(fs.existsSync(configOptions.configPath), false);
  const result = await confirm(data, {}, options);
  assert.equal(result.data?.deleteCommitted, true, JSON.stringify(result.error));
  assert.equal(fs.existsSync(configOptions.configPath), false);
  assert.equal(fs.existsSync(configOptions.configPath + ".lock"), false);
});

test("oversized provenance fails closed without truncating, minting a token or logging", async t => {
  const { vault, notePath, manage } = fixture(t);
  const note = json(notePath);
  note.sources[0].conversationId = "中".repeat(90_000);
  save(notePath, note);
  const tokens = new DeleteTokenStore();
  const issue = t.mock.method(tokens, "issue");
  code(await manage({ action: "previewDelete" }, { deleteTokens: tokens }), "DELETE_PREVIEW_TOO_LARGE");
  assert.equal(issue.mock.callCount(), 0);
  assert.ok(!fs.existsSync(vault.logsDir));
});

test("the preview wire budget includes recordId and noteStatus before issuing a token", async t => {
  const { preview, manage } = fixture(t);
  const data = await preview();
  assert.equal(data.noteStatus, "none");
  const result = { content: [], structuredContent: { ok: true, data } };
  const bytes = Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id: "", result }));
  const id = "x".repeat(256 * 1024 - bytes);
  const deleteTokens = new DeleteTokenStore();
  const issue = t.mock.method(deleteTokens, "issue");
  assert.ok((await manage({ action: "previewDelete" }, { deleteTokens, id })).ok);
  code(await manage({ action: "previewDelete" }, { deleteTokens, id: id + "x" }), "DELETE_PREVIEW_TOO_LARGE");
  assert.equal(issue.mock.callCount(), 1);
});

test("wrong pane, SHA, epoch, revision and vault all burn the matched token; TTL is monotonic", async t => {
  const { preview, confirm, configOptions, home, intact, advance } = fixture(t);
  const other = { ...configOptions, vaultDir: path.join(home, "second") };
  for (const [args, options, reason] of [
    [{ paneId: randomUUID() }, {}, invalid], [{ sha256: "a".repeat(64) }, {}, invalid],
    [{ vaultEpoch: 2 }, {}, "VAULT_CHANGED"], [{ expectedRev: "0".repeat(64) }, {}, "DELETE_CONFLICT"],
    [{}, { configOptions: other }, invalid],
  ]) {
    const p = await preview();
    code(await confirm(p, args, options), reason);
    code(await confirm(p), invalid);
    intact();
  }
  const p = await preview();
  code(await confirm(p, { confirmToken: "0".repeat(64) }), invalid);
  advance(120_000);
  code(await confirm(p), "DELETE_TOKEN_EXPIRED");
  code(await confirm(p), invalid);
  intact();
});

for (const at of ["before dispatch", "inside thumb lock"]) {
  test("persisted epoch changes " + at + " fence even an unchanged explicit root", async t => {
    const { vault, preview, confirm, configOptions, intact } = fixture(t);
    const { configPath } = configOptions;
    fs.mkdirSync(path.dirname(configPath));
    save(configPath, { schemaVersion: 1, revision: 3, locale: "auto", hoverDwellMs: 400, vaultDir: vault.root });
    const p = await preview();
    const switchEpoch = () => save(configPath + ".vault-epoch", { revision: 3, previousEpoch: 2, epoch: 3 });
    if (at === "before dispatch") switchEpoch();
    else {
      const mkdir = fs.mkdirSync;
      t.mock.method(fs, "mkdirSync", (dir, ...args) => {
        const result = mkdir(dir, ...args);
        if (dir === path.join(vault.thumbsDir, ".cache.lock")) {
          assert.ok(fs.existsSync(configPath + ".lock") && fs.existsSync(vault.lockPath));
          switchEpoch();
        }
        return result;
      });
    }
    code(await confirm(p, { forceProtectedCrops: true }), "VAULT_CHANGED");
    code(await confirm(p), invalid);
    intact();
  });
}

test("late upload admission is checked again with config, vault and thumbnail locks held", async t => {
  const { vault, preview, confirm, intact } = fixture(t);
  const p = await preview();
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, "mkdirSync", (dir, ...args) => {
    const result = mkdir(dir, ...args);
    if (dir === path.join(vault.thumbsDir, ".cache.lock")) {
      mkdir(path.join(vault.uploadsDir, ".upload.lock"), { recursive: true });
    }
    return result;
  });
  code(await confirm(p, { forceProtectedCrops: true }), "DELETE_BUSY");
  intact();
});

test("competing confirmations: one mutation, sibling token revoked, clean re-import needs fresh consent", async t => {
  const { vault, preview, confirm, sha256, file } = fixture(t);
  const a = await preview(), b = await preview();
  const replies = await Promise.all([confirm(a), confirm(a), confirm(b)]);
  assert.equal(replies.filter(r => r.data?.deleteCommitted).length, 1);
  assert.equal(replies.filter(r => r.error?.code === invalid).length, 2);
  assert.equal(vault.ingestFile(file).sha256, sha256);
  code(await confirm(b), invalid);
  assert.equal((await preview()).userTitle, "");
  assert.equal(readGenerations(vault.root).deleteGen, 1);
});

test("note byte edits, same-content replacement blobs and index drift are conflicts, even when forced", async t => {
  const { preview, confirm, vault, blobPath, notePath, sha256, intact } = fixture(t);
  for (const mutate of [
    () => fs.appendFileSync(notePath, " "),
    () => { fs.copyFileSync(blobPath, blobPath + ".copy"); fs.renameSync(blobPath + ".copy", blobPath); },
    () => { const index = json(vault.indexPath); index.items[sha256].summary = sentinel; save(vault.indexPath, index); },
  ]) {
    const p = await preview();
    mutate();
    code(await confirm(p, { forceProtectedCrops: true }), "DELETE_CONFLICT");
    code(await confirm(p), invalid);
    intact();
  }
});

for (const opt of [{}, { forceProtectedCrops: false }, { forceProtectedCrops: true }]) {
  test("explicit delete removes fresh PNGs before sidecars with forceProtectedCrops " +
    (opt.forceProtectedCrops ?? "omitted"), async t => {
    const { vault, preview, confirm, crop, thumb } = fixture(t);
    vault.directory(vault.thumbsDir, true);
    const now = Math.floor(Date.now() / 1000) * 1000;
    t.mock.method(Date, "now", () => now);
    const files = [thumb, thumb + ".sha256", crop, crop + ".sha256"];
    for (const file of files) {
      fs.writeFileSync(file, "fixture");
      const date = new Date(now - (file === crop ? 4999 : 0));
      fs.utimesSync(file, date, date);
    }
    const p = await preview();
    assert.equal(p.protectedCropCount, 0);
    assert.equal(p.protectedCropRetryAfterMs, 0);
    const spy = t.mock.method(fs, "unlinkSync");
    const result = await confirm(p, opt);
    assert.equal(result.data?.deleteCommitted, true);
    assert.equal(result.data.cacheCleared, true);
    assert.deepEqual(spy.mock.calls.map(call => call.arguments[0]).filter(s => files.includes(s)), files);
    code(await confirm(p), invalid);
  });
}

for (const state of ["active", "unknown digest", "committing", "unreadable", "upload lock", "pending update", "thumb lock"]) {
  test("force cannot bypass " + state, async t => {
    const { vault, preview, confirm, sha256, bytes, file, intent, notePath, blobPath } = fixture(t);
    const p = await preview();
    if (state === "pending update") {
      save(intent, { schemaVersion: 1, kind: "reindex", sha256, operationId: randomUUID() });
    } else if (state === "thumb lock") {
      fs.mkdirSync(path.join(vault.thumbsDir, ".cache.lock"), { recursive: true });
    } else if (state === "upload lock") {
      fs.mkdirSync(path.join(vault.uploadsDir, ".upload.lock"), { recursive: true });
    } else {
      const { uploadId } = beginUpload(vault, { bytes, originalName: "test.png", via: "app-picker",
        expectedSha256: state === "unknown digest" ? undefined : sha256 });
      const session = path.join(vault.uploadsDir, uploadId, "session.json");
      if (state === "unreadable") fs.writeFileSync(session, "{");
      if (state === "committing") {
        writeChunk(vault, { uploadId, offset: 0, chunkSha256: sha256, base64: read(file).toString("base64") });
        save(session, { ...json(session), state, operationId: randomUUID(), sha256, ownerPid: process.pid });
        fs.mkdirSync(path.join(path.dirname(session), ".commit.lock"));
      }
    }
    const steps = [];
    code(await confirm(p, { forceProtectedCrops: true }, { onDeleteStep: s => steps.push(s) }), "DELETE_BUSY");
    assert.ok(!steps.includes("beforeIntent") && fs.existsSync(blobPath) && fs.existsSync(notePath));
    if (state === "pending update") assert.equal(json(intent).kind, "reindex");
    else assert.ok(!fs.existsSync(intent));
    code(await confirm(p), invalid);
  });
}

for (const node of ["blob", "note", "index", "crop", "thumb sidecar", "generation", "blob shard", "crop directory", "cache special node"]) {
  test("forced confirmation rejects unsafe " + node + " without removing any managed files", async t => {
    const { home, vault, preview, confirm, crop, thumb, blobPath, notePath, intent } = fixture(t);
    const p = await preview();
    vault.directory(vault.thumbsDir, true);
    fs.writeFileSync(thumb, "thumb");
    const outside = path.join(home, "unmanaged");
    if (node === "blob shard" || node === "crop directory") {
      const dir = node === "blob shard" ? path.dirname(blobPath) : vault.cropsDir;
      fs.renameSync(dir, outside);
      fs.symlinkSync(outside, dir, "junction");
    } else if (node === "cache special node") fs.mkdirSync(crop);
    else {
      const file = { blob: blobPath, note: notePath, index: vault.indexPath, crop, "thumb sidecar": thumb + ".sha256",
        generation: path.join(vault.root, GENERATIONS_FILE) }[node];
      if (!fs.existsSync(file)) fs.writeFileSync(file, "test");
      fs.linkSync(file, outside);
    }
    const original = read(blobPath);
    code(await confirm(p, { forceProtectedCrops: true }), unsafe);
    assert.deepEqual(read(blobPath), original);
    assert.ok(!fs.existsSync(intent) && fs.existsSync(notePath) && fs.existsSync(thumb));
  });
}

test("case variants of managed cache pairs are rejected on insensitive volumes", async t => {
  const { crop, preview, confirm, intact } = fixture(t);
  const p = await preview();
  const variant = path.join(path.dirname(crop), path.basename(crop).toUpperCase());
  fs.writeFileSync(variant, "png");
  fs.writeFileSync(variant + ".SHA256", "digest");
  const alias = fs.existsSync(crop);
  const reply = await confirm(p);
  if (alias) {
    code(reply, unsafe);
    intact();
  } else assert.ok(reply.data?.deleteCommitted); // distinct unmanaged names
  assert.ok(fs.existsSync(variant) && fs.existsSync(variant + ".SHA256"));
});

for (const external of [false, true]) {
  test("App snapshots and model cursors survive metadata edits but not " + (external ? "external deleteGen" : "delete"), async t => {
    const { vault, ingest, call, sha256, preview, confirm } = fixture(t);
    ingest(10); ingest(11);
    const queries = new IndexQueries();
    const model = args => JSON.parse(executeTool("iris_index", { vaultDir: vault.root, limit: 1, ...args }, {}, queries).text);
    const list = args => call("list", { scope: "all", limit: 1, ...args });
    const { snapshotId } = (await list()).data;
    const first = model({});
    vault.updateMeta(sha256, { summary: "ordinary edit" });
    assert.ok((await list({ snapshotId, offset: 1 })).ok);
    const second = model({ cursor: first.nextCursor });
    assert.ok(second.nextCursor);
    if (external) vault.withLock(() => bumpGenerationLocked(vault.root, "deleteGen"));
    else assert.equal((await confirm(await preview())).data.deleteCommitted, true);
    code(await list({ snapshotId, offset: 2 }), "SNAPSHOT_EXPIRED");
    assert.throws(() => model({ cursor: second.nextCursor }), { code: "CURSOR_EXPIRED" });
    assert.equal((await list()).data.total, external ? 3 : 2);
  });
}
