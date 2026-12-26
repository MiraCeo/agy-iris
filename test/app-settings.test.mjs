import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { PNG } from "pngjs";
import { createSettings } from "../app/settings.mjs";
import { uploadStats } from "../src/app-upload.mjs";
import { updateConfig } from "../src/config.mjs";
import { createMcpHandler } from "../src/mcp-server.mjs";
import { readOperations } from "../src/operation-log.mjs";
import { IrisVault, sha256Buffer } from "../src/vault.mjs";
import { dom } from "./app-fixture.mjs";
import { runNode } from "./run-node.mjs";

const upload = { originalName: "draft.png", bytes: 8, via: "app-picker" };
const list = { scope: "all" };
const folders = { ...list, view: "folders" };
const change = (vaultDir, expectedRevision = 1) =>
  ({ action: "update", vaultDir, expectedRevision, createIfMissing: true });

function connect(configOptions, queueRead) {
  const run = createMcpHandler({ configOptions, queueRead }).handlePayload;
  let seq = 0;
  run({ jsonrpc: "2.0", id: ++seq, method: "initialize", params: {
    clientInfo: { name: "settings", version: "1" }, protocolVersion: "2025-11-25",
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
  } });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  const rpc = (name, args, id = ++seq) => run({
    jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args },
  });
  const app = (name, ...args) => rpc("iris_app_" + name, ...args);
  const call = async (...args) => {
    const frame = await app(...args);
    assert.equal(frame.error, undefined);
    const { data, ok, error } = frame.result.structuredContent;
    assert.equal(ok, true, JSON.stringify(error));
    return data;
  };
  const expect = async (name, args, code) => {
    const frame = await app(name, args);
    assert.deepEqual(frame.result.content, []);
    assert.equal(frame.result.isError, true);
    assert.equal(frame.result.structuredContent.error.code, code);
  };
  const listTools = () => run({ jsonrpc: "2.0", id: ++seq, method: "tools/list" }).result.tools;
  return { rpc, app, call, expect, listTools };
}

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-switch-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "prefs", "config.json");
  const a = path.join(home, "A"), b = path.join(home, "B");
  fs.mkdirSync(path.dirname(file));
  fs.mkdirSync(a);
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, revision: 1, vaultDir: a, locale: "auto", hoverDwellMs: 400 }));
  const opts = { env: { AGY_IRIS_CONFIG: file }, legacyDir: path.join(home, "legacy"), home };
  const ingest = (n, dir = a) => {
    const file = path.join(home, n + ".png");
    fs.writeFileSync(file, PNG.sync.write(new PNG({ width: n, height: n })));
    return new IrisVault(dir).ingestFile(file, { project: "Album" });
  };
  const child = async body => {
    const module = pathToFileURL(path.resolve("src/app-router.mjs")).href;
    const source = "import { executeAppTool } from " + JSON.stringify(module) +
      "; const call = (name,args) => executeAppTool('iris_app_' + name,args,{configOptions:" +
      JSON.stringify(opts) + "}).then(r=>r.structuredContent); " + body;
    const env = { ...process.env, HOME: home, USERPROFILE: home, ...opts.env, AGY_IRIS_VAULT: a };
    return JSON.parse(await runNode(home, ["--input-type=module", "-e", source], undefined, env));
  };
  return { home, file, a, b, opts, ingest, child, ...connect(opts) };
}

test("Settings advertises optional display preferences without adding MCP tools", t => {
  const tools = fixture(t).listTools();
  assert.equal(tools.length, 20);
  const apps = tools.filter(tool => tool._meta?.ui);
  assert.equal(apps.length, 15);
  const { properties, required } = apps.find(tool => tool.name === "iris_app_settings").inputSchema;
  assert.deepEqual(required, ["action"]);
  for (const key of ["gridSizeGlobal", "gridSizeAux"]) {
    assert.equal(properties[key].type, "string");
    assert.deepEqual(properties[key].enum, ["small", "medium", "large"]);
  }
  assert.equal(properties.showSeconds.type, "boolean");
  assert.deepEqual(properties.onboardingDismissed, { type: "boolean" });
});

test("Display selects recover lost keyboard focus after saving but respect navigation", async t => {
  const n = dom(t);
  const page = createSettings({
    blocked: () => false, hostLocale: () => "zh",
    call: (_, patch) => ({ revision: 1, vaultDir: "fixture", locale: "zh", hoverDwellMs: 400, ...patch }),
  });
  t.after(() => page.destroy());
  await page.observe({ capabilities: { settings: true } });
  await page.show();
  n["settings-nav-display"].click();
  for (const [id, value] of [["grid-size-global", "large"], ["grid-size-aux", "small"],
    ["show-seconds", "false"], ["hover-dwell", "200"], ["locale", "auto"]]) {
    const control = n[id];
    control.focus();
    control.value = value;
    const saving = control.onchange();
    assert.equal(control.disabled, true);
    // Native selects lose focus on disable; the fixture needs an explicit blur.
    if (id === "locale") control.blur();
    else document.body.focus();
    await saving;
    assert.equal(control.disabled, false);
    assert.equal(document.activeElement?.id, id);
    assert.deepEqual(control.focusOptions, { preventScroll: true });
  }
  const saving = n.locale.onchange();
  n["vault-dir"].focus();
  await saving;
  assert.equal(document.activeElement.id, "vault-dir");
  document.body.focus();
  await n.locale.onchange();
  assert.equal(document.activeElement, document.body);
  n.locale.focus();
  const leaving = n.locale.onchange();
  document.body.focus();
  page.hide();
  await leaving;
  assert.equal(document.activeElement, document.body);
});

test("Settings is action-strict, app-only and does not put paths into open", async t => {
  const { app, call, expect, a, b } = fixture(t);
  const open = await call("open", {});
  assert.equal(open.capabilities.settings, true);
  assert.equal(open.settingsRevision, 1);
  assert.equal(open.vaultEpoch, 1);
  assert.ok(!Object.hasOwn(open, "vaultDir"));
  assert.ok(Buffer.byteLength(JSON.stringify({ ok: true, data: open })) <= 512);
  const settings = await call("settings", { action: "get", vaultEpoch: 1 });
  assert.equal(settings.vaultDir, a);
  assert.equal(settings.vaultSource, "config");
  assert.equal(settings.vaultOverridden, false);
  assert.equal(settings.gridSizeGlobal, "medium");
  assert.equal(settings.gridSizeAux, "medium");
  assert.equal(settings.showSeconds, true);
  assert.equal(settings.onboardingDismissed, false);
  for (const args of [
    {}, null, { action: "set" }, { action: "get", vaultDir: a }, { action: "get", locale: "en" },
    { action: "get", vaultEpoch: 0 }, { action: "get", extra: false }, { action: "preview" },
    { action: "preview", vaultDir: b, createIfMissing: true }, { action: "preview", vaultDir: " " },
    { action: "get", showSeconds: false }, { action: "preview", vaultDir: b, gridSizeGlobal: "small" },
    { action: "get", onboardingDismissed: true }, { action: "preview", vaultDir: b, onboardingDismissed: false },
    { action: "update", onboardingDismissed: true },
    { action: "update", gridSizeAux: "medium" },
    { action: "update", locale: "en" }, { action: "update", expectedRevision: 1 },
    ...[{ hoverDwellMs: "0" }, { hoverDwellMs: 1 }, { locale: "fr" }, { locale: "zh", createIfMissing: true },
      { locale: null }, { locale: "zh", expectedRevision: -1 }, { vaultDir: b, createIfMissing: 1 },
      { showSeconds: false, createIfMissing: true }]
      .map(patch => ({ action: "update", expectedRevision: 1, ...patch })),
  ]) assert.equal((await app("settings", args)).error?.code, -32602, JSON.stringify(args));
  await expect("settings", change(b, 0), "CONFIG_CONFLICT");
  assert.equal(fs.existsSync(b), false);
  const updated = await call("settings", { action: "update", expectedRevision: 1, hoverDwellMs: 0, locale: "en" },
    '"'.repeat(300000));
  assert.deepEqual(updated, { ...settings, locale: "en", hoverDwellMs: 0, revision: 2 });
  assert.deepEqual(await call("open", {}), { ...open, settingsRevision: 2 });
});

test("v0.4.7 Settings round-trips display patches on v0.4.6 config without switching vaults", async t => {
  const { file, a, call, expect } = fixture(t);
  const legacy = { schemaVersion: 1, revision: 1, vaultDir: a, locale: "zh", hoverDwellMs: 0 };
  fs.writeFileSync(file, JSON.stringify(legacy));
  const get = () => call("settings", { action: "get" });
  let current = await get();
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), legacy);
  assert.equal(current.vaultDir, a);
  assert.equal(current.locale, "zh");
  assert.equal(current.hoverDwellMs, 0);
  assert.equal(current.reloadRequired, false);
  for (const patch of [
    { showSeconds: false }, { gridSizeGlobal: "small" }, { gridSizeAux: "large" },
    { showSeconds: false }, // Same value: still a CAS write, not a vault switch.
    { hoverDwellMs: 200 },
    { gridSizeGlobal: "large", gridSizeAux: "small", showSeconds: true },
  ]) {
    const next = await call("settings", { action: "update", expectedRevision: current.revision, ...patch });
    assert.deepEqual(next, { ...current, ...patch, revision: current.revision + 1 });
    assert.deepEqual(await get(), next);
    current = next;
  }
  await expect("settings", { action: "update", expectedRevision: 1, showSeconds: false }, "CONFIG_CONFLICT");
  assert.deepEqual(await get(), current);
});

test("Settings persists onboarding dismissal and reset with revision checks and no vault switch", async t => {
  const { file, call, expect } = fixture(t);
  const saved = JSON.parse(fs.readFileSync(file));
  const get = () => call("settings", { action: "get" });
  const initial = await get();
  assert.equal(initial.onboardingDismissed, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), saved);
  const update = { action: "update", expectedRevision: 1, onboardingDismissed: true };
  const dismissed = await call("settings", update);
  assert.deepEqual(dismissed, { ...initial, revision: 2, onboardingDismissed: true });
  await expect("settings", { ...update, onboardingDismissed: false }, "CONFIG_CONFLICT");
  assert.deepEqual(await get(), dismissed);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { ...saved, revision: 2, onboardingDismissed: true });
  const reset = await call("settings", { ...update, expectedRevision: 2, onboardingDismissed: false });
  assert.deepEqual(reset, { ...initial, revision: 3 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { ...saved, revision: 3, onboardingDismissed: false });
});

test("Settings accepts one CAS update for a vault switch and all preferences", async t => {
  const { b, call } = fixture(t);
  const current = await call("settings", { action: "get" });
  const prefs = {
    locale: "en", hoverDwellMs: 800, gridSizeGlobal: "small", gridSizeAux: "large",
    showSeconds: false, onboardingDismissed: true,
  };
  const next = await call("settings", { ...change(b), ...prefs });
  assert.deepEqual(next, { ...current, ...prefs, vaultDir: b, revision: 2, vaultEpoch: 2, reloadRequired: true });
  assert.deepEqual(await call("settings", { action: "get" }), { ...next, reloadRequired: false });
});

test("Settings rejects invalid display parameters and never repairs corrupt preferences", async t => {
  const { app, expect, file } = fixture(t);
  const legacy = JSON.parse(fs.readFileSync(file));
  const update = { action: "update", expectedRevision: 1, locale: "en" };
  const invalid = [
    { gridSizeGlobal: "Small" }, { gridSizeGlobal: null }, { gridSizeAux: "extra-large" }, { gridSizeAux: ["large"] },
    { showSeconds: 0 }, { showSeconds: "false" }, { showSeconds: null },
    { onboardingDismissed: 0 }, { onboardingDismissed: "true" }, { onboardingDismissed: null },
  ];
  for (const patch of invalid) {
    const frame = await app("settings", { ...update, ...patch });
    assert.equal(frame.error?.code, -32602, JSON.stringify(patch));
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), legacy);
  for (const patch of invalid) {
    const broken = JSON.stringify({ ...legacy, ...patch });
    fs.writeFileSync(file, broken);
    await expect("settings", { action: "get" }, "CONFIG_INVALID");
    await expect("settings", update, "CONFIG_INVALID");
    assert.equal(fs.readFileSync(file, "utf8"), broken);
  }
});

test("preview never creates, and update revalidates content and hard-link capability", async t => {
  const { opts, home, a, b, ingest, call, expect } = fixture(t);
  const preview = vaultDir => ({ action: "preview", vaultDir });
  const first = connect({ ...opts, env: { AGY_IRIS_CONFIG: path.join(home, "first", "config.json") } });
  assert.deepEqual(await first.call("settings", preview(b)), { vaultDir: b, kind: "missing", needsCreate: true });
  assert.equal(fs.existsSync(path.join(home, "first")), false);
  await expect("settings", { ...change(b), createIfMissing: false }, "VAULT_INVALID");
  assert.equal(fs.existsSync(b), false);
  assert.equal((await call("settings", preview(a))).kind, "empty");
  ingest(5);
  assert.equal((await call("settings", preview(a))).kind, "existing");
  fs.mkdirSync(b);
  assert.equal((await call("settings", preview(b))).kind, "empty");
  const other = path.join(b, "other");
  fs.writeFileSync(other, "untouched");
  await expect("settings", change(b), "VAULT_INVALID");
  fs.unlinkSync(other);
  const link = t.mock.method(fs, "linkSync", () => { throw new Error("no hard links"); });
  await expect("settings", change(b), "VAULT_UNWRITABLE");
  assert.equal(link.mock.callCount(), 1);
  assert.deepEqual(fs.readdirSync(b), []);
  assert.equal((await call("open", {})).settingsRevision, 1);
});

test("A → B → A retires readers, snapshots and node IDs even with identical conversation and root", async t => {
  const { opts, call, a, b, ingest, expect, app } = fixture(t);
  const peer = connect(opts);
  const { sha256 } = ingest(3);
  const page = await call("list", folders);
  const nodeId = page.items[0].nodeId;
  const inFlight = app("list", { ...folders, refresh: true, vaultEpoch: 1 });
  const image = peer.app("image", { sha256, tier: "original", vaultEpoch: 1 });
  const switched = await call("settings", change(b), '"'.repeat(300000));
  assert.equal(switched.vaultEpoch, 2);
  assert.equal(switched.reloadRequired, true);
  for (const frame of await Promise.all([inFlight, image])) {
    assert.equal(frame.result.structuredContent.error.code, "VAULT_CHANGED");
  }
  assert.equal((await peer.call("open", {})).vaultEpoch, 2);
  assert.equal((await peer.call("list", list)).total, 0);
  await peer.expect("ingest_begin", { ...upload, vaultEpoch: 1 }, "VAULT_CHANGED");
  assert.deepEqual(fs.readdirSync(b), []);
  assert.equal((await peer.call("settings", change(a, 2))).vaultEpoch, 3);
  await expect("list", { ...list, vaultEpoch: 1 }, "VAULT_CHANGED");
  await expect("list", { ...folders, snapshotId: page.snapshotId }, "SNAPSHOT_EXPIRED");
  assert.equal((await app("list", { ...list, nodeId })).error.code, -32602);
  const back = await call("list", { ...folders, vaultEpoch: 3 });
  assert.notEqual(back.items[0].nodeId, nodeId);
  assert.equal(back.items[0].covers[0].sha256, sha256);
});

test("queue admission captures both list and image before a slot: never read the new default", async t => {
  const { opts, a, b, ingest, call } = fixture(t);
  const { sha256 } = ingest(4);
  const jobs = [];
  const peer = connect(opts, run => jobs.push(run));
  const queue = () => {
    assert.equal(peer.app("list", list), null);
    assert.equal(peer.app("image", { sha256, tier: "original" }), null);
  };
  const deliver = async () => (await jobs.shift()(v => v)).result.structuredContent;
  queue();
  // Change the path source while both reads wait, without notifying the
  // router. Looking up a vault at execution would now read B.
  opts.env.AGY_IRIS_VAULT = b;
  assert.equal((await deliver()).data.items[0].sha256, sha256);
  assert.equal((await deliver()).data.sha256, sha256);
  delete opts.env.AGY_IRIS_VAULT;
  queue();
  await call("settings", change(b));
  assert.equal((await deliver()).error.code, "VAULT_CHANGED");
  assert.equal((await deliver()).error.code, "VAULT_CHANGED");
  assert.deepEqual(fs.readdirSync(b), []);
  assert.ok(fs.existsSync(a));
});

test("a peer process can neither bypass active upload admission nor hide a round trip", async t => {
  const { a, b, opts, child, call, expect } = fixture(t);
  const { data: session } = await child("console.log(JSON.stringify(await call('ingest_begin'," +
    JSON.stringify(upload) + ")));");
  await expect("settings", change(b), "VAULT_BUSY");
  assert.equal(fs.existsSync(b), false);
  await call("ingest_cancel", { uploadId: session.uploadId, vaultEpoch: 1 });
  const lock = path.join(a, ".uploads", ".upload.lock");
  fs.mkdirSync(lock);
  await expect("settings", change(b), "VAULT_BUSY");
  fs.rmdirSync(lock);
  const busy = path.join(opts.env.AGY_IRIS_CONFIG + ".lock");
  fs.mkdirSync(busy);
  await connect({ ...opts, lockTimeoutMs: 0 }).expect("ingest_begin", upload, "CONFIG_CONFLICT");
  fs.rmdirSync(busy);
  const result = await child("await call('settings'," + JSON.stringify(change(b)) +
    ");console.log(JSON.stringify(await call('settings'," + JSON.stringify(change(a, 2)) + ")));");
  assert.equal(result.data.vaultEpoch, 3);
  await expect("ingest_cancel", { uploadId: session.uploadId, vaultEpoch: 1 }, "VAULT_CHANGED");
  assert.equal((await call("open", {})).vaultEpoch, 3);
});

test("P2-R4-03: Settings cannot switch during a real commit with a directory at payload.part", async t => {
  const { a, b, call, expect } = fixture(t);
  const bytes = PNG.sync.write(new PNG({ width: 3, height: 2 }));
  const chunkSha256 = sha256Buffer(bytes);
  const { uploadId } = await call("ingest_begin", { ...upload, bytes: bytes.length });
  await call("ingest_chunk", { uploadId, offset: 0, chunkSha256, base64: bytes.toString("base64") });
  const probe = IrisVault.prototype.probeLocalFile;
  let blocked;
  const hook = t.mock.method(IrisVault.prototype, "probeLocalFile", function(file, options) {
    assert.equal(file, path.join(a, ".uploads", uploadId, "payload.part"));
    assert.ok(fs.statSync(path.join(path.dirname(file), ".commit.lock")).isDirectory());
    fs.renameSync(file, file + ".saved");
    fs.mkdirSync(file);
    try {
      assert.deepEqual(uploadStats(new IrisVault(a)), {
        activeUploads: 1, committingUploads: 1, invalidUploads: 1, unreadableUploads: 0,
        reservedBytes: bytes.length, completedUploads: 0, expiredUploads: 0,
      });
      // Settings executes before its first yield, while the commit still owns the lease.
      blocked = expect("settings", change(b), "VAULT_BUSY");
    } finally {
      fs.rmdirSync(file);
      fs.renameSync(file + ".saved", file);
    }
    return probe.call(this, file, options);
  });
  const receipt = await call("ingest_commit", { uploadId });
  await blocked;
  assert.equal(receipt.noteCommitted, true);
  assert.deepEqual(await call("ingest_commit", { uploadId }), receipt);
  assert.equal(hook.mock.callCount(), 1);
  assert.equal(new IrisVault(a).loadNoteDoc(chunkSha256).seenCount, 1);
  assert.equal((await call("settings", change(b))).vaultDir, b);
});

test("verification blocks switching before its first yield; preference-only edits do not change the epoch", async t => {
  const { b, call, expect, ingest } = fixture(t);
  ingest(4);
  const audit = call("health", { mode: "verify" });
  await expect("settings", change(b), "VAULT_BUSY");
  const next = await call("settings", { action: "update", expectedRevision: 1, locale: "zh", hoverDwellMs: 800 });
  assert.equal(next.vaultEpoch, 1);
  assert.equal(next.reloadRequired, false);
  assert.equal((await audit).ok, true);
  assert.equal((await call("settings", change(b, 2))).vaultEpoch, 2);
});

// Final directory snapshots alone miss a lock or lease created and deleted in one call.
async function assertZeroWrites(t, run) {
  const calls = [], spies = [];
  const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
  const writes = flags => typeof flags === "number"
    ? flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)
    : /[wa+]/.test(flags);
  for (const method of ["mkdir", "writeFile", "appendFile", "rename", "unlink", "rmdir", "rm", "truncate",
    "ftruncate", "utimes", "futimes", "link", "symlink", "copyFile", "write", "open"]) {
    for (const [api, key] of [[fs, method + "Sync"], [fs, method], [fs.promises, method]]) {
      const original = api[key];
      if (!original) continue;
      spies.push(t.mock.method(api, key, function(...args) {
        if (method !== "open" || writes(args[1])) calls.push([key, args[0]]);
        return original.apply(this, args);
      }));
    }
  }
  try { await run(); }
  finally {
    for (const spy of spies) spy.mock.restore();
    assert.deepEqual(calls, []);
  }
}

test("Health summary, logs and verify never adopt, lock, repair a torn log or replay an intent", async t => {
  const { home, a, opts, ingest } = fixture(t);
  const { sha256 } = ingest(3);
  const vault = new IrisVault(a);
  const log = path.join(vault.directory(vault.logsDir, true), "iris.jsonl");
  fs.writeFileSync(log, "torn");
  fs.writeFileSync(path.join(vault.cropsDir, sha256 + "_c_v4_active.png"), "invalid");
  fs.writeFileSync(path.join(vault.cropsDir, sha256 + "_ov_v3_orphan.png.sha256"), "orphan");
  const configPath = path.join(home, "unadopted", "config.json");
  const { call, expect } = connect({ ...opts, configPath, legacyDir: a, platform: "win32" });
  const check = async pending => {
    const report = await call("health", { mode: "summary" });
    assert.equal(report.totalItems, 1);
    assert.equal(report.pending, pending);
    assert.equal(report.cropSlots.used, 1);
    assert.equal(report.cropsBytes, 13);
    assert.equal((await call("logs", {})).invalid, 1);
    const first = call("health", { mode: "verify" });
    await expect("health", { mode: "verify" }, "VERIFY_BUSY");
    const audit = await first;
    assert.equal(audit.ok, !pending);
    assert.equal(audit.checkedNotes, pending ? 0 : 1);
    if (pending) assert.match(audit.errors[0], /Pending reindex/);
    assert.ok(!("leaseReleased" in audit) && !("lockReleased" in audit));
    assert.equal((await call("logs", {})).total, 0);
  };
  await assertZeroWrites(t, () => check(0));
  assert.equal(fs.existsSync(path.dirname(configPath)), false);
  const intent = path.join(vault.pendingDir, sha256 + ".json");
  fs.writeFileSync(intent, JSON.stringify({ schemaVersion: 1, kind: "reindex", operationId: "pending", sha256 }));
  const leases = configPath + ".verify";
  fs.mkdirSync(leases, { recursive: true });
  fs.writeFileSync(path.join(leases, "old.json"), JSON.stringify({ pid: -1, vaultKey: vault.physicalKey }));
  await assertZeroWrites(t, () => check(1));
  assert.deepEqual(fs.readdirSync(leases), ["old.json"]);
  assert.equal(fs.existsSync(configPath), false);
  assert.equal(fs.existsSync(intent), true);
  assert.equal(fs.readFileSync(log, "utf8"), "torn");
});

test("Health on first run leaves the default vault and preferences absent, even with a config lock", async t => {
  const { home, opts } = fixture(t);
  const configPath = path.join(home, "prefs", "new.json");
  fs.mkdirSync(configPath + ".lock");
  const { call } = connect({ ...opts, configPath, platform: "win32", lockTimeoutMs: 0 });
  await assertZeroWrites(t, async () => {
    assert.equal((await call("health", {})).cropSlots.used, 0);
    assert.equal((await call("logs", {})).total, 0);
    assert.equal((await call("health", { mode: "verify" })).code, "VAULT_NOT_FOUND");
  });
  assert.equal(fs.existsSync(path.join(home, ".agy-iris-vault")), false);
  assert.equal(fs.existsSync(configPath), false);
});

test("Health reports unknown crop slots in a configured vault without following a junction", async t => {
  const { a, b, call, expect } = fixture(t);
  fs.mkdirSync(b);
  fs.writeFileSync(path.join(b, "private.png"), "outside");
  fs.symlinkSync(b, path.join(a, "crops"), "junction");
  await assertZeroWrites(t, async () => {
    const summary = await call("health", {});
    assert.equal(summary.cropSlots, null);
    assert.equal(summary.cropsBytes, null);
    assert.ok(summary.warnings.includes("CROPS_UNAVAILABLE"));
    await expect("list", list, "VAULT_INVALID");
  });
});

test("Settings repairs an unavailable configured path but preserves malformed configuration", async t => {
  const { a, b, file, call, expect } = fixture(t);
  fs.rmdirSync(a);
  fs.writeFileSync(a, "not an archive");
  await expect("list", list, "VAULT_INVALID");
  assert.equal((await call("open", {})).capabilities.settings, true);
  assert.equal((await call("settings", { action: "get" })).vaultError, "VAULT_INVALID");
  const result = await call("settings", change(b));
  assert.equal(result.vaultDir, b);
  assert.equal(result.reloadRequired, true);
  assert.equal(fs.readFileSync(a, "utf8"), "not an archive");
  assert.equal((await call("list", list)).total, 0);
  fs.writeFileSync(file, "{");
  await expect("settings", { action: "get" }, "CONFIG_INVALID");
  await expect("settings", change(a, 2), "CONFIG_INVALID");
  assert.equal(fs.readFileSync(file, "utf8"), "{");
});

test("env/explicit overrides cannot be switched or saved as preferences", async t => {
  const { opts, file, a, b, home } = fixture(t);
  opts.env.AGY_IRIS_VAULT = b;
  const explicit = path.join(home, "explicit");
  for (const [source, vaultDir] of [["env", b], ["explicit", explicit]]) {
    const { call, expect } = connect(source === "env" ? opts : { ...opts, vaultDir });
    const current = await call("settings", { action: "get" });
    assert.equal(current.vaultOverridden, true);
    assert.equal(current.vaultSource, source);
    assert.equal(current.vaultDir, vaultDir);
    await expect("settings", change(a, current.revision), "VAULT_OVERRIDDEN");
    await call("settings", { action: "update", expectedRevision: current.revision, hoverDwellMs: 200 });
    assert.equal(JSON.parse(fs.readFileSync(file)).vaultDir, a);
  }
});

test("model cursor and non-batched operation log remain bound to the archive used for the request", async t => {
  const { opts, a, b, rpc, call, ingest } = fixture(t);
  const first = ingest(3), second = ingest(4);
  const index = args => JSON.parse(rpc("iris_index", args).result.content[0].text);
  const page = index({ limit: 1, fields: ["sha256"] });
  assert.ok(page.nextCursor);
  const original = IrisVault.prototype.readNote;
  t.mock.method(IrisVault.prototype, "readNote", function(...args) {
    opts.env.AGY_IRIS_VAULT = b;
    return original.apply(this, args);
  });
  assert.equal(rpc("iris_note", { action: "read", ref: first.sha256 }).result.isError, false);
  delete opts.env.AGY_IRIS_VAULT;
  assert.equal(readOperations(new IrisVault(a)).items[0].event, "note");
  assert.equal(fs.existsSync(b), false);
  await call("settings", change(b));
  assert.equal(index({}).matched, 0);
  assert.equal(rpc("iris_index", { cursor: page.nextCursor, vaultDir: b }).error.code, -32602);
  const last = index({ cursor: page.nextCursor });
  assert.deepEqual([page.items[0].sha256, last.items[0].sha256].sort(), [first.sha256, second.sha256].sort());
});

test("P1-02: cross-process A -> B -> A retires already queued older-epoch list reads", async t => {
  const { opts, a, b, ingest } = fixture(t);
  ingest(4);
  const jobs = [];
  const peer = connect(opts, run => jobs.push(run));
  assert.equal(peer.app("list", list), null);
  // Simulate another MCP process completing A(1) -> B(2) -> A(3) directly on disk.
  const first = updateConfig({ expectedRevision: 1, vaultDir: b, createIfMissing: true }, opts);
  assert.equal(first.vaultEpoch, 2);
  const second = updateConfig({ expectedRevision: 2, vaultDir: a }, opts);
  assert.equal(second.vaultEpoch, 3);
  const out = (await jobs.shift()(v => v)).result.structuredContent;
  assert.equal(out.ok, false);
  assert.equal(out.error.code, "VAULT_CHANGED");
  const fresh = await peer.call("open", {});
  assert.equal(fresh.vaultEpoch, 3);
});

test("App verify rejects an external switch and an A → B → A round trip without leasing the config", async t => {
  const { opts, a, b, ingest, expect, call } = fixture(t);
  ingest(2);
  // Like another server, publish directly, outside the router's local beforeSwitch.
  const switched = expect("health", { mode: "verify" }, "VAULT_CHANGED");
  updateConfig({ expectedRevision: 1, vaultDir: b, createIfMissing: true }, opts);
  await switched;
  updateConfig({ expectedRevision: 2, vaultDir: a }, opts);
  const roundTrip = expect("health", { mode: "verify", vaultEpoch: 3 }, "VAULT_CHANGED");
  updateConfig({ expectedRevision: 3, vaultDir: b }, opts);
  updateConfig({ expectedRevision: 4, vaultDir: a }, opts);
  await roundTrip;
  assert.equal((await call("health", { mode: "verify", vaultEpoch: 5 })).checkedNotes, 1);
});

test("App verify rechecks the physical root, selection and persisted epoch after the audit", async t => {
  const { a, b, file, expect } = fixture(t);
  const audit = IrisVault.prototype.verifyReadOnly;
  let replace = () => {
    fs.renameSync(a, b);
    fs.mkdirSync(a); // Same pathname and identical empty contents, different directory.
  };
  t.mock.method(IrisVault.prototype, "verifyReadOnly", function() {
    const result = audit.call(this);
    replace();
    return result;
  });
  await expect("health", { mode: "verify" }, "VAULT_CHANGED");
  replace = () => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), vaultDir: b }));
  await expect("health", { mode: "verify" }, "VAULT_CHANGED");
  replace = () => fs.writeFileSync(file + ".vault-epoch", JSON.stringify({ revision: 1, epoch: 2, previousEpoch: 1 }));
  await expect("health", { mode: "verify" }, "VAULT_CHANGED");
});

test("P1-04 & P1-05: ingest_begin preserves uploadId on config unlock EIO; unreadable session blocks switch", async t => {
  const { opts, a, b, file, call, expect } = fixture(t);
  const rmdir = fs.rmdirSync;
  const mockRmdir = t.mock.method(fs, "rmdirSync", p => {
    if (p === file + ".lock") throw Object.assign(new Error("unlock EIO"), { code: "EIO" });
    return rmdir(p);
  });
  const started = await call("ingest_begin", upload);
  assert.ok(started.uploadId);
  assert.equal(started.lockReleased, false);
  assert.equal(started.lockRecovery, "offline-lock-recovery");
  mockRmdir.mock.restore();
  rmdir(file + ".lock");

  const sessionPath = path.join(a, ".uploads", started.uploadId, "session.json");
  const readFile = fs.readFileSync;
  const mockRead = t.mock.method(fs, "readFileSync", (p, ...rest) => {
    if (p === sessionPath) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return readFile(p, ...rest);
  });
  await expect("settings", change(b), "VAULT_BUSY");
  mockRead.mock.restore();
  await call("ingest_cancel", { uploadId: started.uploadId });
  const switched = await call("settings", change(b));
  assert.equal(switched.vaultDir, b);
});

test("P2-01 & P2-07: corrupt .uploads recovers via Settings; explicit consumption.vaultDir ignores broken default", async t => {
  const { opts, a, b, call } = fixture(t);
  fs.writeFileSync(path.join(a, ".uploads"), "corrupt file");
  const info = await call("settings", { action: "get" });
  assert.equal(info.vaultError, "VAULT_INVALID");
  const watermarks = await call("consumption", { vaultDir: b, items: [] });
  assert.deepEqual(watermarks.consumed, []);
  const switched = await call("settings", change(b));
  assert.equal(switched.vaultDir, b);
  assert.equal(switched.reloadRequired, true);
});

test("P1-R01: production default configOptions honors process.env.AGY_IRIS_CONFIG for cross-process epoch checks", async t => {
  const { opts, a, b, file, ingest } = fixture(t);
  ingest(3);
  const prevConfig = process.env.AGY_IRIS_CONFIG;
  const prevVault = process.env.AGY_IRIS_VAULT;
  process.env.AGY_IRIS_CONFIG = file;
  delete process.env.AGY_IRIS_VAULT;
  t.after(() => {
    if (prevConfig === undefined) delete process.env.AGY_IRIS_CONFIG; else process.env.AGY_IRIS_CONFIG = prevConfig;
    if (prevVault === undefined) delete process.env.AGY_IRIS_VAULT; else process.env.AGY_IRIS_VAULT = prevVault;
  });
  const jobs = [];
  const prod = connect(undefined, run => jobs.push(run));
  assert.equal(prod.app("list", list), null);
  updateConfig({ expectedRevision: 1, vaultDir: b, createIfMissing: true }, opts);
  updateConfig({ expectedRevision: 2, vaultDir: a }, opts);
  const queued = (await jobs.shift()(v => v)).result.structuredContent;
  assert.equal(queued.ok, false);
  assert.equal(queued.error.code, "VAULT_CHANGED");
  const fresh = await prod.call("open", {});
  assert.equal(fresh.vaultEpoch, 3);
  assert.equal(prod.app("list", { ...list, vaultEpoch: 3 }), null);
  const okList = (await jobs.shift()(v => v)).result.structuredContent;
  assert.equal(okList.ok, true);
  assert.equal(okList.data.items.length, 1);
});

test("P1-R02 & P2-R01: corrupt image returns INVALID_IMAGE and malformed sessions do not block switch", async t => {
  const { a, b, call, expect, ingest } = fixture(t);
  ingest(2);
  const badBytes = Buffer.from("not-a-real-png");
  const began = await call("ingest_begin", { originalName: "sample.png", bytes: badBytes.length, via: "app-picker" });
  const { createHash } = await import("node:crypto");
  const chunkSha256 = createHash("sha256").update(badBytes).digest("hex");
  await call("ingest_chunk", { uploadId: began.uploadId, offset: 0, chunkSha256, base64: badBytes.toString("base64") });
  await expect("ingest_commit", { uploadId: began.uploadId }, "INVALID_IMAGE");
  await call("ingest_cancel", { uploadId: began.uploadId });

  // Deterministic malformed session JSON must not be classified as unreadableUploads.
  const badDir = path.join(a, ".uploads", "11111111-1111-4111-8111-111111111111");
  fs.mkdirSync(badDir, { recursive: true });
  for (const content of ["{}", "null", JSON.stringify({ uploadId: "11111111-1111-4111-8111-111111111111", bytes: 1, originalName: "a.png", via: "app-picker", sha256: "bad" })]) {
    fs.writeFileSync(path.join(badDir, "session.json"), content);
    const stats = uploadStats(new IrisVault(a));
    assert.equal(stats.invalidUploads, 1);
    assert.equal(stats.unreadableUploads, 0);
  }
  fs.rmSync(badDir, { recursive: true, force: true });

  const switched = await call("settings", change(b));
  assert.equal(switched.vaultDir, b);
  assert.equal(switched.reloadRequired, true);
});

test("P1-F02 & P2-F03: transient staging write failure stays recoverable (not INVALID_IMAGE) and directory session.json never blocks vault switch", async t => {
  const { a, b, call, expect } = fixture(t);
  const { createHash } = await import("node:crypto");

  // 1. Valid PNG + single writeSync returning 0 during staging must NOT map to INVALID_IMAGE or drop the upload session.
  const validPng = PNG.sync.write(new PNG({ width: 1, height: 1 }));
  const digest = createHash("sha256").update(validPng).digest("hex");
  const began = await call("ingest_begin", { originalName: "ok.png", bytes: validPng.length, via: "app-picker", expectedSha256: digest });
  await call("ingest_chunk", { uploadId: began.uploadId, offset: 0, chunkSha256: digest, base64: validPng.toString("base64") });
  const realWriteSync = fs.writeSync;
  let faulted = false;
  const mockWrite = t.mock.method(fs, "writeSync", (...args) => {
    if (!faulted && Buffer.isBuffer(args[1]) && args[1].length === validPng.length) {
      faulted = true;
      return 0;
    }
    return realWriteSync(...args);
  });
  await expect("ingest_commit", { uploadId: began.uploadId, expectedSha256: digest }, "APP_OPERATION_FAILED");
  mockWrite.mock.restore();
  assert.equal(faulted, true);
  assert.equal(uploadStats(new IrisVault(a)).activeUploads, 1);
  const recovered = await call("ingest_commit", { uploadId: began.uploadId, expectedSha256: digest });
  assert.equal(recovered.noteCommitted, true);
  assert.equal(recovered.sha256, digest);

  // 2. Replacing session.json with an empty directory is deterministic corruption and must NOT block switching away.
  const corruptDir = path.join(a, ".uploads", "22222222-2222-4222-8222-222222222222", "session.json");
  fs.mkdirSync(corruptDir, { recursive: true });
  const stats = uploadStats(new IrisVault(a));
  assert.equal(stats.activeUploads, 0);
  assert.equal(stats.invalidUploads, 1);
  assert.equal(stats.unreadableUploads, 0);
  const switched = await call("settings", change(b));
  assert.equal(switched.vaultDir, b);
  assert.equal(switched.reloadRequired, true);
});

test("P2-06 & R2-P1-04: valid-timestamp committing upload checks PID range and treats uncertain kill errors conservatively", async t => {
  const { a, b, call } = fixture(t);
  const now = Date.now();
  const sessionDir = path.join(a, ".uploads", "33333333-3333-4333-8333-333333333333");
  fs.mkdirSync(path.join(sessionDir, ".commit.lock"), { recursive: true });
  fs.mkdirSync(path.join(sessionDir, "payload.part"), { recursive: true });
  const writeSession = ownerPid => fs.writeFileSync(path.join(sessionDir, "session.json"), JSON.stringify({
    version: 1,
    uploadId: "33333333-3333-4333-8333-333333333333",
    state: "committing",
    operationId: "44444444-4444-4444-8444-444444444444",
    ownerPid,
    originalName: "bad.png",
    bytes: 500,
    received: 500,
    via: "app-drop",
    conversationId: "conv-1",
    createdAt: now,
    updatedAt: now,
  }));
  // 1. Valid in-range external PID whose kill(0) throws UNKNOWN must be treated conservatively as alive.
  const extPid = process.pid === 12345 ? 12346 : 12345;
  writeSession(extPid);
  const realKill = process.kill;
  const mockKill = t.mock.method(process, "kill", (pid, sig) => {
    if (pid === extPid && sig === 0) throw Object.assign(new Error("UNKNOWN"), { code: "UNKNOWN" });
    return realKill.call(process, pid, sig);
  });
  const aliveStats = uploadStats(new IrisVault(a));
  mockKill.mock.restore();
  assert.equal(aliveStats.activeUploads, 1);
  assert.equal(aliveStats.committingUploads, 1);
  assert.equal(aliveStats.reservedBytes, 500);
  assert.equal(aliveStats.invalidUploads, 1);
  // 2. Impossible out-of-range PID is never treated as alive and does not block Settings switch.
  writeSession(Number.MAX_SAFE_INTEGER);
  const stats = uploadStats(new IrisVault(a));
  assert.equal(stats.activeUploads, 0);
  assert.equal(stats.committingUploads, 0);
  assert.equal(stats.reservedBytes, 0);
  assert.equal(stats.invalidUploads, 1);
  const switched = await call("settings", change(b));
  assert.equal(switched.vaultDir, b);
  assert.equal(switched.reloadRequired, true);
});
