import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PNG } from "pngjs";
import { APP_TOOLS } from "../src/app-router.mjs";
import { conversationField } from "../src/consumption.mjs";
import { readGenerations } from "../src/governance.mjs";
import { createMcpHandler, MODEL_TOOLS } from "../src/mcp-server.mjs";
import { IrisVault, sha256Buffer } from "../src/vault.mjs";
import { historicalInstaller, release032, release032Files, release032Rev } from "./fixtures/historical-deployment.mjs";

export const release040Files = [...release032Files, "src/governance.mjs", "src/conversation-aliases.mjs",
  "src/crop-evidence.mjs", "src/cache-maintenance.mjs"];
// 0.4.2 through 0.4.8 changed the shipped bytes, not the 0.4.1 runtime file set.
export const release041Files = [...release040Files, "src/pill-source.mjs", "src/timestamp.mjs"];
export const release042Rev = "00f6112a0e74d0b0b38fd175ec5968948c8f0a16";
export const release043Rev = "31f0475f24927c71ad24915f139a7ddde5295bd5";
export const release044Rev = "af70dbd4d8e22a859ce0b5402b71d03115e4cbf8";
export const release045Rev = "7b45d5e47695625b677560a274df9cec75f3d10c";
export const release046Rev = "bcd4a721cbabd19104ed26c86ed2b045ab794aa6";
export const release047Rev = "a50d89c65db46259b6a7ae2a560775a0fb23740d";
export const release048Rev = "f1d1c8a846368be21e9f29c460d9fefedb12c943";
export const release050Rev = "388657c42ece691e9e8d5adae604ac2472d5d7df";
export const release051Rev = "6a71f77ba35d5f6823c2eeb464f8367bcf8caa80";
export const release052Rev = "c702ec2055ee4d291ac17a949d21ec46a6e4d8a1";
export const release053Rev = "1dcc75d503daf81305d1f30d54f09a25a3526502";
export const release054Rev = "043594bc49ce7f9a6703597a74d89abfa52fb968";
export const release050Files = [...release041Files, "src/canvas-pack.mjs"];
export const release052Files = [...release050Files, "src/conversation-history.mjs"];
export const release053Files = [...release052Files, "src/verified-scope.mjs"];
export const release054Files = [...release053Files, "src/sheet.mjs"];
export const upgradeCases = [
  { version: "0.3.2", rev: release032Rev, load: release032 },
  { version: "0.4.2", rev: release042Rev, load: (t, tmp, vault, options) =>
    historicalInstaller(t, tmp, vault, release042Rev, release041Files, options) },
  { version: "0.4.3", rev: release043Rev, load: (t, tmp, vault, options) =>
    historicalInstaller(t, tmp, vault, release043Rev, release041Files, options) },
  { version: "0.4.4", rev: release044Rev, load: (t, tmp, vault, options) =>
    historicalInstaller(t, tmp, vault, release044Rev, release041Files, options) },
  { version: "0.4.5", rev: release045Rev, load: (t, tmp, vault, options) =>
    historicalInstaller(t, tmp, vault, release045Rev, release041Files, options) },
  { version: "0.4.6", rev: release046Rev, load: (t, tmp, vault, options) =>
    historicalInstaller(t, tmp, vault, release046Rev, release041Files, options) },
  { version: "0.4.7", rev: release047Rev, load: (t, tmp, vault, options) =>
    historicalInstaller(t, tmp, vault, release047Rev, release041Files, options) },
  { version: "0.4.8", rev: release048Rev, load: (t, tmp, vault, options) =>
    historicalInstaller(t, tmp, vault, release048Rev, release041Files, options) },
  { version: "0.5.0", rev: release050Rev, load: (t, tmp, vault, options) =>
    historicalInstaller(t, tmp, vault, release050Rev, release050Files, options) },
  { version: "0.5.1", rev: release051Rev, load: (t, tmp, vault, options) =>
    historicalInstaller(t, tmp, vault, release051Rev, release050Files, options) },
  { version: "0.5.2", rev: release052Rev, load: (t, tmp, vault, options) =>
    historicalInstaller(t, tmp, vault, release052Rev, release052Files, options) },
  { version: "0.5.3", rev: release053Rev, load: (t, tmp, vault, options) =>
    historicalInstaller(t, tmp, vault, release053Rev, release053Files, options) },
  { version: "0.5.4", rev: release054Rev, load: (t, tmp, vault, options) =>
    historicalInstaller(t, tmp, vault, release054Rev, release054Files, options) },
];

const read = file => fs.readFileSync(file);
const snapshot = dir => fs.readdirSync(dir, { recursive: true }).sort().map(name => {
  const file = path.join(dir, name), stat = fs.lstatSync(file, { bigint: true });
  return [name, stat.ino, stat.mtimeNs, stat.isFile() && sha256Buffer(read(file))];
});

// Exercise the old writer and the new reader on the very same physical vault.
// Everything, including config, legacy discovery and the old runtime, is local to this test.
export async function upgradeVault(t, { version: previous, rev, load }) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-v1-upgrade-")));
  const vaultDir = path.join(home, "archive"), configPath = path.join(home, "prefs", "config.json");
  const configOptions = { home, env: {}, vaultDir, configPath, legacyDir: path.join(home, "legacy"),
    maxThumbs: 10, maxThumbBytes: 1024 * 1024, maxCrops: 10 };
  const html = process.env.IRIS_APP_HTML;
  delete process.env.IRIS_APP_HTML;
  t.after(() => {
    if (html !== undefined) process.env.IRIS_APP_HTML = html;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const release = await load(t, home, vaultDir, { skipMissing: previous !== "0.3.2" });
  if (!release && previous !== "0.3.2") return;
  let Writer = IrisVault;
  if (release) {
    const { source } = release;
    assert.equal(JSON.parse(read(path.join(source, "package.json"))).version, previous);
    Writer = (await import(pathToFileURL(path.join(source, "src/vault.mjs")))).IrisVault;
    assert.notEqual(Writer, IrisVault);
    const hasSheet = rev === release054Rev;
    assert.equal(fs.existsSync(path.join(source, "src/sheet.mjs")), hasSheet);
    assert.equal(fs.existsSync(path.join(source, "src/pack-grouping.mjs")), false);
    assert.deepEqual(JSON.parse(read(path.join(source, "mcp_config.json"))).mcpServers.iris.tools.iris_sheet,
      hasSheet ? { eager: true } : undefined);
    if (rev === release052Rev || rev === release053Rev || hasSheet) {
      // Compare the actual shipped schemas, including nested descriptions, independently of tool copy.
      const server = await import(pathToFileURL(path.join(source, "src/mcp-server.mjs")));
      const router = await import(pathToFileURL(path.join(source, "src/app-router.mjs")));
      const inputs = tools => tools.map(({ name, inputSchema }) => ({ name, inputSchema }));
      assert.equal(server.MODEL_TOOLS.length, hasSheet ? 6 : 5);
      assert.equal(server.MODEL_TOOLS.some(t => t.name === "iris_sheet"), hasSheet);
      assert.equal(router.APP_TOOLS.length, 15);
      assert.deepEqual(inputs(hasSheet ? MODEL_TOOLS : MODEL_TOOLS.filter(t => t.name !== "iris_sheet")), inputs(server.MODEL_TOOLS));
      assert.deepEqual(inputs(APP_TOOLS), inputs(router.APP_TOOLS));
    }
    t.diagnostic(`Created the fixture using ${rev.slice(0, 7)}'s IrisVault`);
  } else t.diagnostic("No historical Git objects: exercising unextended schema-v1 records only");

  const old = new Writer(vaultDir);
  const conversationId = "upgrade-fixture";
  function archive(width, manual = false) {
    const png = new PNG({ width, height: 12 });
    png.data.fill(width % 256);
    const file = path.join(home, "sample-" + width + ".png");
    fs.writeFileSync(file, PNG.sync.write(png));
    const item = old.ingestFile(file, { conversationId });
    old.appendNote(item.sha256, { level: "overview", content: "Original observation" });
    if (manual) old.patchMetadataManual({ sha256: item.sha256, expectedRev: sha256Buffer(read(item.notePath)),
      patch: { summary: "Preserved human summary" } });
    const note = read(item.notePath);
    assert.equal(JSON.parse(note).schemaVersion, 1);
    if (manual) assert.equal(JSON.parse(note).summaryOwner, "user");
    else assert.doesNotMatch(note.toString(), /"summaryOwner"|"cropEvidence"/);
    return { ...item, file, note, blob: read(item.blobPath) };
  }
  const edit = archive(2100), untouched = archive(23, previous !== "0.3.2"), remove = archive(25);
  const vault = new IrisVault(vaultDir);
  for (const name of ["conversation-aliases.json", "conversation-history.json", ".iris-generations.json"]) {
    assert.equal(fs.existsSync(path.join(vaultDir, name)), false);
  }
  const before = snapshot(vaultDir);
  const { handlePayload: run, close } = createMcpHandler({ configOptions });
  t.after(close);
  let id = 0;
  run({ jsonrpc: "2.0", method: "initialize", id: ++id, params: {
    protocolVersion: "2025-11-25", clientInfo: { name: "upgrade", version: "1" },
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
  } });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  const { tools } = run({ jsonrpc: "2.0", method: "tools/list", id: ++id }).result;
  assert.equal(tools.length, 21);
  assert.equal(tools.filter(t => t.name === "iris_sheet" && !t._meta?.ui).length, 1);
  const rpc = (name, args, options) => run({ jsonrpc: "2.0", method: "tools/call", id: ++id,
    params: { name: "iris_" + name, arguments: args, _meta: { [conversationField]: conversationId } } }, options);
  const app = async (name, args = {}) => {
    const frame = await rpc("app_" + name, args);
    assert.equal(frame.error, undefined);
    const body = frame.result.structuredContent;
    assert.equal(body.ok, true, JSON.stringify(body.error));
    return body.data;
  };
  const { version, vaultEpoch } = await app("open");
  assert.equal(version, "0.5.5");
  const manage = (action, args) => app("manage", { vaultEpoch, action, ...args });
  const folders = await app("list", { scope: "all", view: "folders" });
  const detail = await app("detail", { sha256: edit.sha256 });
  const proof = () => app("consumption", { checkRecords: true,
    items: [edit, remove].map(({ sha256 }) => ({ sha256, region: null })) });
  const baseline = await proof();
  assert.equal(baseline.deleteGen, 0);
  assert.match(detail.recordId, /^[0-9a-f]{64}$/);
  assert.equal(baseline.recordIds[0], detail.recordId);
  const page = await app("list", { scope: "all", view: "images" });
  assert.equal(page.items.find(row => row.sha256 === remove.sha256).recordId, baseline.recordIds[1]);
  assert.equal(detail.noteRev, sha256Buffer(edit.note));
  assert.equal((await app("health", { mode: "verify" })).ok, true);
  assert.equal(vault.verify().ok, true);
  assert.deepEqual(snapshot(vaultDir), before, "open, browse and verify must not rewrite the old archive");

  const { nodeId } = folders.items.find(row => row.conversationId === conversationId);
  const label = "Reviewed collection";
  assert.equal((await manage("setAlias", { nodeId, label, expectedAliasRevision: folders.aliasRevision })).aliasRevision, 1);
  const patch = { userTitle: "Human title", summary: "Human summary", tags: ["review"], projects: ["fixtures"] };
  const write = await manage("patchMetadata", { sha256: edit.sha256, expectedRev: detail.noteRev, patch });
  assert.ok(write.noteCommitted && write.indexUpdated);
  assert.deepEqual((await proof()).recordIds, baseline.recordIds);
  const region = { x: 2, y: 1, w: 80, h: 7 };
  const observation = async () => {
    const frame = await rpc("note", { ref: edit.sha256, region, level: "verified-1:1", content: "Checked",
      summary: "Model suggestion" });
    assert.equal(frame.result.isError, false);
    const receipt = JSON.parse(frame.result.content[0].text);
    assert.equal(receipt.summaryApplied, false);
    assert.equal(receipt.verifiedScope, "partial");
    return receipt.cropEvidence;
  };
  assert.equal(await observation(), "unverified");
  const batch = await rpc("crop", { ref: edit.sha256, boxes: [region] }, { deferBatch: true });
  const { result } = batch.finish();
  assert.equal(result.isError, false);
  const crop = JSON.parse(result.content[0].text);
  assert.equal(crop.idMode, "request-v1");
  assert.equal(crop.crops[0].readId, "#1");
  await batch.confirmDelivery();
  batch.log();
  const history = () => app("consumption", { items: [], includeHistory: true });
  assert.deepEqual((await history()).history.map(({ sha256, region }) => ({ sha256, region })), [{ sha256: edit.sha256, region }]);
  assert.deepEqual(await manage("clearHistory", { scope: "current" }), {
    ok: true, action: "clearHistory", scope: "current", changed: true, clearedConversations: 1, clearedEntries: 1, revision: 2,
  });
  assert.deepEqual((await history()).history, []);
  assert.equal(await observation(), "covered");
  const changed = vault.loadNoteDoc(edit.sha256);
  assert.equal(changed.summary, patch.summary);
  assert.equal(changed.summaryOwner, "user");
  assert.deepEqual(changed.observations[0], JSON.parse(edit.note).observations[0]);
  assert.deepEqual(changed.observations.slice(1).map(row => row.cropEvidence), ["unverified", "covered"]);

  await app("image", { sha256: untouched.sha256, tier: "thumb" });
  for (const dir of [vault.cropsDir, vault.thumbsDir]) {
    for (const name of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, name), 10, 10);
  }
  const cache = await manage("clearCache", { target: "both" });
  assert.ok(!cache.partial && cache.crops.cleared === 1 && cache.thumbs.cleared === 1);
  // Render the original writer's records without re-ingestion or an index rebuild.
  const refs = [untouched.sha256, remove.sha256];
  const outputs = [];
  for (const grid of ["2x2", "pack"]) {
    const delivery = await rpc("sheet", { refs, grid }, { deferBatch: true });
    const { result } = delivery.finish();
    assert.equal(result.isError, false);
    const { sheets: [sheet] } = JSON.parse(result.content[0].text);
    assert.equal(sheet.pixelExact, grid === "pack");
    assert.deepEqual((sheet.slots ?? sheet.packedRegions).map(row => row.sha256), refs);
    if (sheet.slots) assert.ok(sheet.slots.every(row => row.rendered));
    assert.ok(fs.existsSync(sheet.outputPath));
    outputs.push(sheet.outputPath);
    await delivery.confirmDelivery();
    delivery.log();
    const sent = (await history()).history.map(({ sha256, region }) => ({ sha256, region }));
    assert.deepEqual(sent, grid === "pack" ? [...refs].sort().map(sha256 => ({ sha256, region: null })) : []);
  }
  const target = { paneId: randomUUID(), sha256: remove.sha256 };
  const preview = await manage("previewDelete", target);
  assert.equal(preview.recordId, baseline.recordIds[1]);
  assert.deepEqual(preview.conversationAliases, [label]);
  const receipt = await manage("confirmDelete", { ...target, expectedRev: preview.noteRev, confirmToken: preview.confirmToken });
  assert.ok(receipt.deleteCommitted && receipt.noteRemoved && !receipt.pendingRecovery);
  for (const file of outputs) {
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(file + ".sha256"), false);
  }
  assert.equal(receipt.deleteGen, baseline.deleteGen + 1);
  assert.deepEqual((await proof()).recordIds, [detail.recordId, null]);
  assert.equal((await app("list", { scope: "all", view: "images", nodeId })).total, 1);
  assert.deepEqual(readGenerations(vaultDir), { schemaVersion: 1, cropGen: 1, thumbGen: 1, deleteGen: 1 });
  assert.equal(vault.verify().ok, true);
  assert.equal(vault.rebuildIndex().rebuiltItems, 2);
  assert.equal(vault.verify().ok, true);
  assert.equal(fs.existsSync(remove.blobPath), false);
  assert.equal(fs.existsSync(remove.notePath), false);
  assert.deepEqual(read(remove.file), remove.blob);
  assert.deepEqual(Object.keys(vault.loadIndex().items).sort(), [edit.sha256, untouched.sha256].sort());
  for (const row of [edit, untouched]) {
    assert.equal(sha256Buffer(read(row.blobPath)), row.sha256);
    assert.deepEqual(read(row.blobPath), row.blob);
  }
  assert.deepEqual(read(untouched.notePath), untouched.note);
  assert.deepEqual(vault.loadNoteDoc(edit.sha256), changed);
  assert.equal(vault.ingestFile(remove.file).sha256, remove.sha256);
  const imported = await proof();
  assert.equal(imported.deleteGen, 1);
  assert.match(imported.recordIds[1], /^[0-9a-f]{64}$/);
  assert.notEqual(imported.recordIds[1], baseline.recordIds[1]);
  assert.equal(vault.verify().ok, true);
}
