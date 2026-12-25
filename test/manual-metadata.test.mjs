import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { validateGovernanceArgs } from "../src/governance.mjs";
import { createMcpHandler } from "../src/mcp-server.mjs";
import { readOperations } from "../src/operation-log.mjs";
import { InvalidParamsError, IrisVault, validateNoteDocument } from "../src/vault.mjs";

const hash = data => createHash("sha256").update(data).digest("hex");
const read = file => fs.readFileSync(file, "utf8");
const all = { scope: "all" }, folders = { ...all, view: "folders" };
const flags = { userTitle: false, summary: false, tags: false, projects: false };
const privateText = "PRIVATE-METADATA-🔒";

// Exercise negotiated tools and model receipts on the same disposable vault.
function fixture(t, meta = {}) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-manual-")));
  const html = process.env.IRIS_APP_HTML;
  delete process.env.IRIS_APP_HTML;
  t.after(() => {
    if (html === undefined) delete process.env.IRIS_APP_HTML;
    else process.env.IRIS_APP_HTML = html;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const vault = new IrisVault(path.join(home, "vault"));
  const configPath = path.join(home, "preferences", "config.json");
  const configOptions = { home, env: {}, configPath, vaultDir: vault.root, legacyDir: path.join(home, "legacy") };
  const { handlePayload: run, close } = createMcpHandler({ configOptions });
  t.after(close);
  let id = 0;
  run({ jsonrpc: "2.0", method: "initialize", id: ++id, params: {
    protocolVersion: "2025-11-25", clientInfo: { name: "metadata", version: "1" },
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
  } });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  const rpc = (name, args) => run({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } });
  const app = (name, args) => rpc("iris_app_" + name, args);
  async function call(name, args) {
    const response = await app(name, args);
    assert.equal(response.error, undefined);
    const body = response.result.structuredContent;
    assert.equal(body.ok, true, JSON.stringify(body.error));
    assert.ok(Buffer.byteLength(JSON.stringify(response)) <= 256 * 1024);
    return body.data;
  }
  function ingest(n, fields) {
    const png = new PNG({ width: 8 + n, height: 6 });
    png.data.fill(n);
    const file = path.join(home, "source-" + n + ".png");
    fs.writeFileSync(file, PNG.sync.write(png));
    return vault.ingestFile(file, fields).sha256;
  }
  const sha256 = ingest(1, meta);
  const file = vault.absPath(vault.noteRelPath(sha256));
  const note = () => JSON.parse(read(file));
  const revision = () => hash(fs.readFileSync(file));
  const request = (patch, expectedRev = revision()) => ({ action: "patchMetadata", vaultEpoch: 1, sha256, expectedRev, patch });
  const patch = (...args) => call("manage", request(...args));
  const detail = () => call("detail", { sha256 });
  const list = args => call("list", args);
  async function model(args) {
    const frame = await rpc("iris_note", { ref: sha256, ...args });
    assert.equal(frame.result.isError, false);
    return JSON.parse(frame.result.content[0].text);
  }
  return { vault, configPath, sha256, file, note, revision, request, patch, detail, app, list, model, rpc, ingest };
}

test("manual replacement and clear preserve the entire non-editable note, original and index statistics", async t => {
  const { vault, sha256, file, note, detail, patch, revision, list } = fixture(t, {
    userTitle: "Old", aiTitle: "AI", summary: "Generated", project: "Before", tags: ["Before"], conversationId: "thread",
  });
  vault.appendNote(sha256, { content: "Observation", level: "overview", conversationId: "review" });
  const before = { ...note(), uploadCommits: { [randomUUID()]: 1 } };
  fs.writeFileSync(file, JSON.stringify(before) + "\n");
  const indexed = () => vault.loadIndexRaw().items[sha256];
  const originalIndex = indexed();
  const blob = vault.absPath(before.blobRelPath), blobStat = fs.statSync(blob, { bigint: true });
  assert.equal((await detail()).uploadCommits, undefined);
  const changed = await patch({ userTitle: "  展示 🌱  ", summary: "  用户摘要  ",
    tags: [" Straße ", "STRASSE", "A", "a", "ς", "Σ", "B, C"], projects: [" Team", "team ", "Team", " A/B "] });
  assert.ok(changed.changed && changed.noteCommitted && changed.indexUpdated);
  assert.equal(changed.noteRev, revision());
  const fields = { userTitle: "展示 🌱", summary: "用户摘要", tags: ["Straße", "A", "ς", "B, C"], projects: ["Team", "team", "A/B"] };
  assert.deepEqual(note(), { ...before, ...fields, summaryOwner: "user" });
  assert.deepEqual(indexed(), { ...originalIndex, ...fields });
  assert.equal((await detail()).summaryOwner, "user");
  assert.equal((await list(all)).items[0].title, fields.userTitle);
  const cleared = { userTitle: "", summary: "", tags: [], projects: [] };
  const result = await patch({ ...cleared, userTitle: " ", summary: "　" }, changed.noteRev);
  assert.equal(result.noteRev, revision());
  assert.deepEqual(note(), { ...before, ...cleared });
  assert.deepEqual(indexed(), { ...originalIndex, ...cleared });
  assert.equal((await list(all)).items[0].title, "AI");
  assert.deepEqual(vault.pendingFiles(), []);
  assert.equal(fs.statSync(blob, { bigint: true }).mtimeNs, blobStat.mtimeNs);
  assert.equal(hash(fs.readFileSync(blob)), sha256);
  assert.equal(vault.verifyReadOnly().ok, true);
});

test("reject invalid, over-limit and unsafe patches at both entry points without truncation or partial changes", async t => {
  const { vault, request, revision, app } = fixture(t);
  const before = revision();
  const invalid = [{}, null, 1, [], { userTitle: 1 }, { tags: "a" }, { tags: [null] }, { projects: {} },
    { tags: ["a", "  "] }, { projects: [""] }, { aiTitle: "x" }, { summaryOwner: "user" }, { observations: [] },
    { userTitle: "x", unknown: "y" }, { ["__proto__"]: {} }, { userTitle: "🌱".repeat(161) },
    { summary: "🌱".repeat(241) }, { tags: ["🌱".repeat(49)] }, { projects: ["🌱".repeat(81)] },
    { tags: Array(65).fill("same") }, { projects: Array(33).fill("same") }];
  for (const bad of ["\0", "\t", "\n", "\r", "\x1f", "\x7f", "\x80", "\x85", "\x9f", "\u061c", "\u200e", "\u200f",
    "\u2028", "\u2029", "\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069",
    "\ud800", "\udfff"]) {
    invalid.push({ userTitle: bad + "x" }, { summary: "x" + bad }, { tags: ["x" + bad] }, { projects: [bad] });
  }
  for (const value of invalid) {
    const args = request(value, before);
    assert.throws(() => validateGovernanceArgs(args), InvalidParamsError);
    assert.throws(() => vault.patchMetadataManual(args), InvalidParamsError);
    assert.equal((await app("manage", args)).error.code, -32602);
  }
  assert.equal(revision(), before);
  assert.deepEqual(vault.pendingFiles(), []);
  assert.equal(fs.existsSync(vault.logsDir), false);
});

test("maximum scalar counts and complete arrays survive boundMetadata alongside oversized sources", async t => {
  const { file, note, revision, patch, detail } = fixture(t);
  const rows = (n, width) => Array.from({ length: n }, (_, i) => "🧭".repeat(width - 2) + String(i).padStart(2, "0"));
  const fields = { userTitle: "🧭".repeat(160), summary: "🧭".repeat(240), tags: rows(64, 48), projects: rows(32, 80) };
  const legacy = note();
  legacy.sources[0].path = "源".repeat(120000);
  fs.writeFileSync(file, JSON.stringify(legacy));
  const result = await patch({ ...fields, summary: " " + fields.summary + " ", tags: fields.tags.map(s => " " + s) });
  const data = await detail();
  assert.equal(data.noteRev, revision());
  assert.equal(result.noteRev, data.noteRev);
  assert.deepEqual(data.metadataTruncated, flags);
  assert.equal(data.truncated, true);
  assert.equal(data.omitted.sources, 1);
  for (const [key, value] of Object.entries(fields)) assert.deepEqual(data[key], value);
  assert.deepEqual(note().sources, legacy.sources);
});

test("legacy truncation is field-specific; editing one field never normalizes untouched history", async t => {
  const { note, file, detail, patch, revision } = fixture(t);
  const legacy = { ...note(), userTitle: "🌱".repeat(161), summary: "s".repeat(250),
    tags: Array.from({ length: 65 }, (_, i) => "tag-" + i), projects: Array(33).fill(" old   ") };
  fs.writeFileSync(file, JSON.stringify(legacy));
  const data = await detail();
  assert.equal(data.noteRev, revision());
  assert.deepEqual(data.metadataTruncated, { userTitle: true, summary: true, tags: true, projects: true });
  assert.equal(data.userTitle, "🌱".repeat(160));
  assert.equal(data.summary.length, 240);
  assert.deepEqual(data.tags, legacy.tags.slice(0, 64));
  assert.deepEqual(data.projects, legacy.projects.slice(0, 32));
  assert.deepEqual(data.omitted, { tags: 1, projects: 1 });
  await patch({ summary: "safe" }, data.noteRev);
  assert.deepEqual(note(), { ...legacy, summary: "safe", summaryOwner: "user" });
  const another = { ...note(), userTitle: "OK", tags: ["one", "x".repeat(49), "three"], projects: ["A", "B"] };
  fs.writeFileSync(file, JSON.stringify(another));
  const page = await detail();
  assert.deepEqual(page.metadataTruncated, { ...flags, tags: true });
  assert.equal(page.omitted.tags, 2);
  await patch({ projects: [] }, page.noteRev);
  assert.deepEqual(note(), { ...another, projects: [] });
});

test("detail hashes the single raw read before date normalization; even whitespace-only external writes conflict", async t => {
  const { vault, app, request, file, note, detail, revision, sha256 } = fixture(t);
  const original = note();
  const variant = { ...original, lastSeenAt: "Jan 1 2024", uploadCommits: { [randomUUID()]: 1 } };
  const bytes = Buffer.from("  " + JSON.stringify(variant, null, 3) + "\r\n");
  fs.writeFileSync(file, bytes);
  const readFile = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, "readFileSync", (target, ...options) => {
    if (target === file) reads++;
    return readFile(target, ...options);
  });
  const data = await detail();
  assert.equal(reads, 1);
  assert.equal(data.lastSeenAt, null);
  assert.equal(data.noteRev, hash(bytes));
  assert.equal(data.uploadCommits, undefined);
  fs.appendFileSync(file, " ");
  const noteRev = revision();
  assert.notEqual(noteRev, data.noteRev);
  const args = request({ userTitle: "" }, data.noteRev);
  const err = (await app("manage", args)).result.structuredContent.error;
  assert.deepEqual(err, { code: "NOTE_CONFLICT", noteRev });
  assert.throws(() => vault.patchMetadataManual(args), e => e.code === err.code && e.details.noteRev === noteRev);
  assert.equal(revision(), noteRev);
  assert.equal(vault.loadIndexRaw().items[sha256].lastSeenAt, original.lastSeenAt);
  assert.deepEqual(vault.pendingFiles(), []);
});

test("normalized no-op does not publish a note, index, intent or operation log", async t => {
  const { vault, request, revision, patch, file } = fixture(t, { userTitle: "Title", tags: ["Tag"], project: "A" });
  const expectedRev = revision();
  const before = [file, vault.indexPath].map(read);
  const publish = t.mock.method(IrisVault.prototype, "commitLocked");
  const rename = t.mock.method(fs, "renameSync");
  const args = request({ userTitle: " Title ", summary: "  ", tags: ["Tag ", "tag"], projects: [" A ", "A"] });
  const expected = { changed: false, noteRev: expectedRev };
  assert.deepEqual(vault.patchMetadataManual(args), expected);
  assert.deepEqual(await patch(args.patch), expected);
  assert.equal(rename.mock.callCount(), 0);
  assert.equal(publish.mock.callCount(), 0);
  assert.deepEqual([file, vault.indexPath].map(read), before);
  assert.equal(fs.existsSync(vault.logsDir), false);
});

test("explicit ownership even for identical AI text blocks only the supplied summary; clear releases it", async t => {
  const { vault, note, detail, model, patch, rpc, sha256 } = fixture(t, { summary: "Same" });
  assert.deepEqual(validateNoteDocument(note()), []);
  for (const summaryOwner of [false, "ai", "", null, {}]) assert.ok(validateNoteDocument({ ...note(), summaryOwner }).length);
  const claim = await patch({ summary: "Same" });
  assert.equal(claim.changed, true);
  assert.equal(note().summaryOwner, "user");
  assert.equal((await patch({ summary: " Same " })).changed, false);
  for (const action of ["append", "meta"]) {
    const receipt = await model({ action, summary: "AI rewrite", tags: [action], aiTitle: "AI-" + action,
      project: action, ...(action === "append" && { level: "overview", content: "New observation" }) });
    assert.equal(receipt.summaryApplied, false);
    assert.equal(receipt.summary, "Same");
    assert.equal(receipt.aiTitle, "AI-" + action);
    assert.equal(receipt.appended, action === "append" ? 1 : 0);
    assert.ok(note().projects.includes(action) && note().tags.includes(action));
  }
  assert.equal(note().observations[0].text, "New observation");
  assert.equal((await detail()).summaryOwner, "user");
  assert.equal((await model({ action: "meta", summary: "" })).summaryApplied, false);
  assert.ok(!Object.hasOwn(await model({ action: "meta", tags: ["extra"] }), "summaryApplied"));
  assert.equal((await rpc("iris_note", { ref: sha256, summaryOwner: "user" })).error.code, -32602);
  await patch({ tags: [] });
  assert.equal(note().summaryOwner, "user");
  await patch({ summary: " " });
  assert.equal(Object.hasOwn(note(), "summaryOwner"), false);
  const released = await model({ action: "meta", summary: "AI maintained" });
  assert.equal(released.summary, "AI maintained");
  assert.ok(!Object.hasOwn(released, "summaryApplied"));
  assert.equal(vault.loadIndexRaw().items[sha256].summary, "AI maintained");
});

test("full SHA only, no local import; epoch, override and lock ordering fence the real App handler", async t => {
  const { vault, app, file, sha256, configPath, request, patch, revision } = fixture(t);
  const before = revision();
  const args = request({ summary: "Manual" });
  for (const key of ["resolveRef", "findRef", "updateMeta", "probeLocalFile"]) {
    t.mock.method(IrisVault.prototype, key, () => assert.fail(key));
  }
  for (const value of [file, sha256.slice(0, 12), sha256.toUpperCase(), [], null]) {
    const bad = { ...args, sha256: value };
    assert.equal((await app("manage", bad)).error.code, -32602);
    assert.throws(() => vault.patchMetadataManual(bad), InvalidParamsError);
  }
  const code = async args => (await app("manage", args)).result.structuredContent.error.code;
  assert.equal(await code({ ...args, sha256: "0".repeat(64) }), "IMAGE_NOT_FOUND");
  assert.equal(await code({ ...args, vaultEpoch: 2 }), "VAULT_CHANGED");
  const capabilities = async () => (await app("open", {})).result._meta["agy-iris/governance"];
  process.env.IRIS_APP_HTML = path.join(vault.root, "override.html");
  assert.equal((await capabilities()).metadata, 0);
  assert.equal(await code(args), "GOVERNANCE_DISABLED");
  assert.equal(revision(), before);
  delete process.env.IRIS_APP_HTML;
  assert.equal((await capabilities()).metadata, 1);
  const commit = IrisVault.prototype.commitLocked;
  let locked = false;
  t.mock.method(IrisVault.prototype, "commitLocked", function (...params) {
    locked = fs.existsSync(configPath + ".lock") && fs.existsSync(vault.lockPath) && this._lockDepth > 0;
    assert.equal(params[4], null);
    return commit.apply(this, params);
  });
  await patch(args.patch);
  assert.ok(locked);
  assert.equal(Object.keys(vault.loadIndexRaw().items).length, 1);
});

test("a pending create is recovered before lookup and CAS; manual commit uses only the existing reindex intent", async t => {
  const { vault, sha256, file, note, revision, patch } = fixture(t);
  const draft = note(), expected = revision();
  const intent = path.join(vault.pendingDir, sha256 + ".json");
  fs.writeFileSync(intent, JSON.stringify({ schemaVersion: 1, kind: "create", sha256, operationId: randomUUID(),
    note: draft, noteDigest: hash(JSON.stringify(draft)) }));
  fs.unlinkSync(file);
  vault.saveIndex({ items: {} });
  const save = IrisVault.prototype.saveNoteDoc;
  const kinds = [];
  t.mock.method(IrisVault.prototype, "saveNoteDoc", function (...params) {
    const pending = JSON.parse(read(intent));
    kinds.push(pending.kind);
    if (pending.kind === "reindex") assert.deepEqual(Object.keys(pending).sort(), ["kind", "operationId", "schemaVersion", "sha256"]);
    return save.apply(this, params);
  });
  const result = await patch({ projects: ["Recovered"] }, expected);
  assert.deepEqual(kinds, ["create", "reindex"]);
  assert.equal(result.noteRev, revision());
  assert.deepEqual(note(), { ...draft, projects: ["Recovered"] });
  assert.deepEqual(vault.pendingFiles(), []);
});

test("post-note index failure is a non-replayable success; next writer recovers before rejecting stale CAS", async t => {
  const { vault, sha256, revision, app, request, detail, note } = fixture(t);
  const oldIndex = read(vault.indexPath);
  const save = t.mock.method(IrisVault.prototype, "saveIndex", () => {
    throw Object.assign(new Error(privateText), { code: "EIO" });
  });
  const args = request({ summary: privateText });
  const result = (await app("manage", args)).result.structuredContent;
  save.mock.restore();
  assert.equal(result.ok, true);
  const receipt = { noteCommitted: true, indexUpdated: false, pendingRecovery: true,
    recovery: "rebuild-index", retryable: false, noteRev: revision(), changed: true };
  for (const [k, v] of Object.entries(receipt)) assert.equal(result.data[k], v);
  assert.equal(JSON.stringify(result).includes(privateText), false);
  assert.equal(read(vault.indexPath), oldIndex);
  assert.equal(note().summary, privateText);
  assert.equal((await detail()).noteRev, receipt.noteRev);
  assert.equal(JSON.parse(read(vault.pendingFiles()[0])).kind, "reindex");
  assert.deepEqual((await app("manage", args)).result.structuredContent.error, { code: "NOTE_CONFLICT", noteRev: receipt.noteRev });
  assert.equal(vault.loadIndexRaw().items[sha256].summary, privateText);
  assert.deepEqual(vault.pendingFiles(), []);
  assert.equal(revision(), receipt.noteRev);
  assert.equal(note().summaryOwner, "user");
});

test("real metadata.patch logs contain only the verified short ref, never draft values, revisions or failed refs", async t => {
  const { vault, sha256, request, app } = fixture(t);
  const args = request({ userTitle: privateText, tags: [privateText], summary: privateText, projects: [privateText] });
  const first = await app("manage", args);
  assert.equal(first.result.structuredContent.ok, true);
  assert.equal((await app("manage", args)).result.isError, true);
  assert.equal((await app("manage", { ...args, sha256: "deadbeef".repeat(8) })).result.isError, true);
  const log = read(path.join(vault.logsDir, "iris.jsonl"));
  for (const value of [privateText, args.expectedRev, sha256, first.result.structuredContent.data.noteRev, "deadbeef", vault.root]) {
    assert.equal(log.includes(value), false);
  }
  const rows = log.trim().split("\n").map(row => JSON.parse(row));
  assert.deepEqual(readOperations(vault).items, rows.slice().reverse());
  assert.deepEqual(rows.map(({ id, recordedAt, durationMs, ...row }) => row), [
    { event: "metadata.patch", source: "app", ok: true, ref: sha256.slice(0, 8) },
    { event: "metadata.patch", source: "app", ok: false, code: "NOTE_CONFLICT" },
    { event: "metadata.patch", source: "app", ok: false, code: "IMAGE_NOT_FOUND" },
  ]);
});

test("fresh Explorer and Overview pages distinguish missing nodes from empty filtered results after a move", async t => {
  const { list, patch, ingest, sha256 } = fixture(t, { conversationId: "thread", project: "Team", tags: ["cold"] });
  const second = ingest(2, { project: "team" });
  const project = (await list(folders)).items.find(row => row.name === "Team");
  const folder = { ...folders, nodeId: project.nodeId };
  const thread = (await list(folder)).items[0];
  const intersection = { ...all, nodeId: thread.nodeId };
  const album = { ...all, groupBy: "project" };
  assert.equal((await list(intersection)).items[0].sha256, sha256);
  assert.equal((await list({ ...album, tag: "cold" })).items.length, 1);
  await patch({ tags: ["Warm"], userTitle: "Updated" });
  for (const args of [folder, intersection, album]) {
    const empty = await list({ ...args, tag: "cold" });
    assert.equal(empty.items.length, 0);
    assert.equal(empty.nodeMissing, undefined);
  }
  assert.equal((await list({ ...album, query: "updated" })).items[0].title, "Updated");
  assert.equal((await list({ ...intersection, tag: "WARM" })).items[0].title, "Updated");
  await patch({ projects: ["team"] });
  for (const args of [folder, intersection, { ...all, nodeId: project.nodeId, query: "updated" }]) {
    const missing = await list(args);
    assert.equal(missing.nodeMissing, true);
    assert.equal(missing.items.length, 0);
  }
  assert.deepEqual((await list(folders)).items.map(row => [row.name, row.count]), [["team", 2]]);
  assert.deepEqual(new Set((await list(album)).items.map(row => row.sha256)), new Set([sha256, second]));
});

test("clearing a title falls back to the first original name and then SHA on both catalog surfaces", async t => {
  const { sha256, list, note, file, patch } = fixture(t, { userTitle: "Custom" });
  await patch({ userTitle: "" });
  for (const groupBy of [undefined, "none"]) {
    const page = await list(groupBy ? { ...all, groupBy } : all);
    assert.equal(page.items[0].title, "source-1.png");
  }
  fs.writeFileSync(file, JSON.stringify({ ...note(), originalNames: [] }));
  await patch({ tags: ["new"] });
  for (const groupBy of [undefined, "none"]) {
    const page = await list(groupBy ? { ...all, groupBy } : all);
    assert.equal(page.items[0].title, sha256.slice(0, 12));
  }
});

test("oversized legacy rows retain the full manual title in both catalogs and the blocked model receipt", async t => {
  const { file, note, list, patch, model } = fixture(t);
  const userTitle = "🌱".repeat(160);
  fs.writeFileSync(file, JSON.stringify({ ...note(), tags: ["x".repeat(300000)] }));
  await patch({ userTitle, summary: "Protected" });
  for (const args of [all, { ...all, groupBy: "none" }]) {
    const [row] = (await list(args)).items;
    if (!args.groupBy) assert.equal(row.truncated, true); // Overview already omits tags.
    assert.equal(row.title, userTitle);
  }
  const receipt = await model({ action: "meta", summary: "Ignored" });
  assert.equal(receipt.truncated, true);
  assert.equal(receipt.summaryApplied, false);
  assert.equal(note().summary, "Protected");
  assert.equal(note().tags[0].length, 300000);
});
