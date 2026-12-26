import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { deployRuntime } from "../scripts/deployment.mjs";
import { appRuntime, catalogRuntime, historicalInstaller, release032Files, release032Rev } from "./fixtures/historical-deployment.mjs";
import { release040Files, release041Files, release042Rev, release043Rev, release044Rev, release045Rev,
  release046Rev, release047Rev, release048Rev, release050Rev, release051Rev, release052Rev, release053Rev,
  release054Rev, release050Files, release052Files, release053Files, release054Files } from "./upgrade-vault.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = ".agy-iris-manifest.json";
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");
const json = (dir, rel) => JSON.parse(read(dir, rel));
const html = read(root, "assets/app.html");
const htmlSha = createHash("sha256").update(html).digest("hex");

test("package, installed lock graph, plugin and server agree on the release and runtime dependency boundary", async () => {
  const pkg = json(root, "package.json");
  const lock = json(root, "package-lock.json");
  const { SERVER_INFO } = await import("../src/mcp-server.mjs");
  for (const descriptor of [pkg, lock, lock.packages[""], json(root, "plugin.json"), SERVER_INFO]) {
    assert.equal(descriptor.version, "0.5.5");
  }
  assert.ok(read(root, "rules/AGENTS.md").startsWith(`# agy-iris v${pkg.version} · `));
  const homepage = "https://github.com/MiraCeo/agy-iris";
  for (const descriptor of [pkg, json(root, "plugin.json")]) {
    assert.equal(descriptor.repository, homepage);
    assert.equal(descriptor.homepage, homepage);
    assert.equal(descriptor.license, "MIT");
  }
  assert.equal(pkg.bugs, homepage + "/issues");
  assert.match(read(root, "LICENSE"), /^MIT License\s+Copyright \(c\) 2026 MiraCeo/);
  assert.match(read(root, "README.md"), /\(README\.zh-CN\.md\)/);
  assert.match(read(root, "README.zh-CN.md"), /\(README\.md\)/);
  assert.deepEqual(pkg.dependencies, { "jpeg-js": "0.4.4", pngjs: "^7.0.0" });
  assert.deepEqual(lock.packages[""].dependencies, pkg.dependencies);
  assert.deepEqual(lock.packages[""].devDependencies, pkg.devDependencies);
  for (const name of ["esbuild", "@modelcontextprotocol/ext-apps", "zod"]) {
    assert.ok(pkg.devDependencies[name]);
    assert.equal(lock.packages["node_modules/" + name].dev, true);
  }
  assert.deepEqual(Object.keys(lock.packages).filter(name => name && !lock.packages[name].dev).sort(),
    ["node_modules/jpeg-js", "node_modules/pngjs"]);
});

function fixture(t) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "iris-app-deploy-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  return { tmp, target: path.join(tmp, "plugin"), vault: path.join(tmp, "vault") };
}

test("the shipped rename pencil is hover-only on grid folders and reachable by keyboard and touch", () => {
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  const hover = /@media\(hover:hover\)\{(?:[^{}]|\{[^{}]*\})*\}/g;
  const selector = "[data-layout=grid] .folder:not(:hover,:focus-within)>.alias-rename";
  assert.ok(css.match(hover).some(block => block.includes(selector + "{opacity:0;pointer-events:none}")));
  assert.ok(!css.replace(hover, "").includes(selector));
  for (const [, selectors, declarations] of css.matchAll(/([^{}]*\.alias-rename[^{}]*)\{([^{}]*)\}/g)) {
    assert.doesNotMatch(declarations, /display:none|visibility:hidden/);
    if (/opacity:0|pointer-events:none/.test(declarations)) assert.ok(selectors.endsWith(selector));
  }
});

// Test the shipped bytes (including the real bundled SDK) with a tiny iframe
// host. No browser storage, network APIs, npm runtime imports or eval.
test("self-contained app opens Folders at the current conversation in aux and the library root in global", async () => {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.doesNotMatch(html, /(?:https?|wss?|ftp):\/\/|<script[^>]+src=|<link\b|sourceMappingURL|@import\b|localStorage|indexedDB/i);
  assert.match(html, /Content-Security-Policy" content="default-src 'none';[^"]*img-src blob:/);
  assert.doesNotMatch(html, /药丸|capture-pick/);
  const logo = read(root, "assets/logo.svg");
  assert.doesNotMatch(logo, /<rect\b/);
  assert.match(logo, /viewBox="0 0 24 24"[^>]+fill="none" stroke="#525866" stroke-width="1\.6"/);
  assert.match(html, /class="iris"[^>]+fill="none" stroke="currentColor" stroke-width="1\.6"/);
  assert.doesNotMatch(html.split("<script>")[0], /url\s*\(|\b(?:href|src|download)\s*=/i);
  for (const [surface, capabilities, scope, settings = false] of [
    ["global", { message: {} }, "all"], // messaging alone cannot mount a pill
    ["aux_pane", { updateModelContext: {} }, "conversation"],
    ["global", {}, "all", true],
    ["aux_pane", { updateModelContext: {} }, "conversation", true],
  ]) {
    const aux = surface === "aux_pane";
    const calls = [];
    const cover = { sha256: "a".repeat(64), width: 4, height: 2, bytes: 108, format: "png", pixelOpsSupported: true };
    let listener;
    const parent = {
      postMessage(message) {
        const { method, id, params } = message;
        calls.push(structuredClone(message));
        if (id === undefined) return;
        const result = method === "ui/initialize" ? {
          protocolVersion: params.protocolVersion, hostInfo: { name: "test", version: "1" },
          hostCapabilities: { serverTools: {}, ...capabilities }, hostContext: { locale: "en-US" },
        } : params.name === "iris_app_open" ? {
          content: [], structuredContent: { ok: true, data: {
            conversationId: "A", version: settings ? "0.5.5" : "0.2.5",
            ...(settings && { vaultEpoch: 3, settingsRevision: 4, capabilities: { settings: true } }),
          } },
        } : params.name === "iris_app_settings" ? {
          content: [], structuredContent: { ok: true, data: {
            revision: 4, vaultEpoch: 3, locale: "zh", hoverDwellMs: 0, onboardingDismissed: false,
            vaultDir: "/fixture/vault", vaultSource: "config", vaultOverridden: false, reloadRequired: false,
          } },
        } : params.name === "iris_app_consumption" ? (settings ? {
          content: [], structuredContent: { ok: true, data: { epoch: "fixture", seq: 0, consumed: [], history: [] } },
          _meta: { "antigravity.google/conversation_id": "A" },
        } : { content: [], isError: true }) : {
          content: [], structuredContent: { ok: true, data: {
            total: 1, conversationScoped: scope === "conversation", nextOffset: null,
            ...(!aux && { groupCounts: { projects: 1, conversations: 0, unlinked: 0 } }),
            breadcrumbs: [{ nodeId: "root", name: "图片资料库", kind: "root" }],
            items: [aux
              ? { ...cover, title: "<unsafe>", noteStatus: "none" }
              : { nodeId: "p", kind: "project", group: "projects", name: "<unsafe>", count: 1, covers: [cover] }],
          } },
        };
        queueMicrotask(() => listener({ source: parent, data: { jsonrpc: "2.0", id, result } }));
      },
    };
    const element = () => ({
      children: [], dataset: {}, style: {}, classList: { toggle() {} }, value: "", lastChild: {},
      append(...nodes) { this.children.push(...nodes); }, prepend(...nodes) { this.children.unshift(...nodes); },
      contains(node) { return this === node || this.children.some(child => child?.contains?.(node)); },
      replaceChildren(...nodes) { this.children = nodes; }, setAttribute() {}, removeAttribute() {}, addEventListener() {},
    });
    const nodes = Object.fromEntries([...html.split("<script>")[0].matchAll(/\bid="([^"]+)"/g)].map(m => [m[1], element()]));
    const document = { getElementById: id => nodes[id], createElement: element, createElementNS: element,
      body: element(), documentElement: element(), addEventListener() {}, querySelectorAll: () => [] };
    const local = nodes["nav-refresh"];
    const markup = html.match(/<button id="home"[^>]*><\/button>\s*(<button id="nav-refresh"[^>]*>)<\/button>\s*<div id="address"/)[1];
    assert.match(markup, /data-icon="refresh"/);
    local.getAttribute = key => markup.match(new RegExp(key + '="([^"]+)"'))?.[1];
    local.setAttribute = (key, value) => { local[key] = value; };
    document.body.append(local);
    class Observer { observe() {} disconnect() {} }
    runInNewContext(scripts[0][1], {
      window: { parent, addEventListener(name, fn) { if (name === "message") listener = fn; }, removeEventListener() {} },
      document, IntersectionObserver: Observer, ResizeObserver: Observer, requestAnimationFrame() {},
      URL, AbortController, AbortSignal, TextEncoder, TextDecoder, setTimeout: (...args) => setTimeout(...args).unref(), clearTimeout,
    }, { contextCodeGeneration: { strings: false, wasm: false } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.map(m => m.method), ["ui/initialize", "ui/notifications/initialized",
      "tools/call", ...(settings ? ["tools/call"] : []), ...(aux ? ["tools/call"] : []), "tools/call"]);
    assert.equal(calls[0].params.appInfo.version, "0.5.5");
    assert.equal(calls[2].params.name, "iris_app_open");
    assert.equal(nodes["settings-toggle"].hidden, !settings);
    assert.equal(nodes["update-notice"].hidden, settings);
    assert.equal(document.documentElement.lang, settings ? "zh-CN" : "en");
    if (settings) {
      assert.equal(calls[3].params.name, "iris_app_settings");
      assert.deepEqual(calls[3].params.arguments, { action: "get", vaultEpoch: 3 });
      assert.equal(nodes["hover-dwell"].value, "0");
    } else {
      nodes["dismiss-update"].onclick();
      assert.equal(nodes["update-notice"].hidden, true);
    }
    if (aux) {
      assert.equal(calls.at(-2).params.name, "iris_app_consumption");
      assert.deepEqual(calls.at(-2).params.arguments, { items: [], includeHistory: true, ...(settings && { vaultEpoch: 3 }) });
    }
    assert.equal(calls.at(-1).params.name, "iris_app_list");
    assert.deepEqual(calls.at(-1).params.arguments, {
      scope, view: aux ? "images" : "folders", sortBy: aux ? "lastSeenAt" : "activity",
      order: "desc", offset: 0, limit: aux ? 48 : 24, ...(settings && { vaultEpoch: 3 }),
    });
    assert.equal(document.body.dataset.surface, surface);
    assert.equal(document.body.dataset.page, "gallery");
    assert.equal(nodes.boot.hidden, true);
    assert.equal(nodes.gallery.hidden, false);
    assert.ok(nodes.viewer.hidden && nodes.settings.hidden && nodes.health.hidden);
    assert.equal(nodes["health-toggle"].hidden, aux);
    assert.equal(nodes["settings-toggle"].disabled, !settings);
    assert.doesNotMatch(html.split("<script>")[0], /<dialog\b|aria-haspopup="dialog"/);
    assert.equal(nodes.conversation, undefined);
    assert.ok(nodes.folders && nodes.overview);
    assert.equal(nodes.home.hidden, !aux);
    assert.equal(nodes.back.disabled, true);
    assert.equal(nodes.forward.disabled, true);
    assert.equal(nodes.up.disabled, !aux);
    assert.notEqual(nodes.trail.hidden, true);
    assert.equal(nodes.scope.hidden, false);
    assert.equal(nodes.facets.hidden, false);
    assert.equal(nodes.sortBy.value, aux ? "lastSeenAt" : "activity");
    assert.equal(nodes.empty.hidden, true);
    const hasSafeTitle = node => node.textContent === "<unsafe>" || node.children?.some(hasSafeTitle);
    assert.ok(hasSafeTitle(nodes.images));
    assert.equal(local.title, settings ? "刷新当前视图" : "Refresh current view");
    assert.equal(local["aria-label"], local.title);
    assert.equal(local.disabled, false);
    const before = calls.length, args = calls.at(-1).params.arguments;
    await local.onclick();
    assert.deepEqual(calls.slice(before).map(m => m.params.name), ["iris_app_list"]);
    assert.deepEqual(calls.at(-1).params.arguments, { ...args, refresh: true });
    assert.equal(local.disabled, false);
  }
});

test("first install reports publication even if parent sync or the tail of rename fails", t => {
  const { tmp, target, vault } = fixture(t);
  const fault = new Error("post-rename fault");
  if (process.platform === "win32") {
    // syncDirectory is a no-op on Windows. Inject at the same publication boundary.
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (from, to) => {
      rename(from, to);
      if (to === target) throw fault;
    });
  } else {
    const open = fs.openSync;
    t.mock.method(fs, "openSync", (file, ...args) => {
      if (file === tmp && fs.existsSync(target)) throw fault;
      return open(file, ...args);
    });
  }
  const receipt = deployRuntime(root, target, vault);
  assert.equal(receipt.published, true);
  assert.equal(receipt.cleanupCompleted, false);
  assert.equal(receipt.retryable, false);
  assert.equal(receipt.cleanupError, fault.message);
  assert.equal(json(target, manifest).files["assets/app.html"], htmlSha);
});

test("production staging copies only explicitly listed packages, modules and the exact App bundle", t => {
  const { tmp, target, vault } = fixture(t);
  const lock = json(root, "package-lock.json");
  assert.equal(lock.version, "0.5.5");
  assert.equal(lock.packages[""].version, lock.version);
  assert.deepEqual(Object.keys(lock.packages).filter(k => !lock.packages[k].dev).sort(),
    ["", "node_modules/jpeg-js", "node_modules/pngjs"]);
  deployRuntime(root, target, vault);
  const source = path.join(tmp, "source");
  fs.cpSync(target, source, { recursive: true });
  for (const rel of [".bin", "esbuild", "zod", "@modelcontextprotocol/ext-apps", "pngjs/node_modules/zod"]) {
    const dir = path.join(source, "node_modules", rel);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "dev.js"), "not for release");
  }
  fs.writeFileSync(path.join(source, "src", "unlisted.mjs"), "// dev only");
  fs.copyFileSync(path.join(root, "package.json"), path.join(source, "package.json"));
  deployRuntime(source, target, vault);
  assert.deepEqual(fs.readdirSync(path.join(target, "node_modules")).sort(), ["jpeg-js", "pngjs"]);
  assert.equal(json(target, "package.json").devDependencies, undefined);
  assert.deepEqual(json(target, "package.json").dependencies, { "jpeg-js": "0.4.4", pngjs: "^7.0.0" });
  const { files } = json(target, manifest);
  assert.equal(files["assets/app.html"], htmlSha);
  assert.ok(!Object.keys(files).some(rel => /\.bin|esbuild|ext-apps|zod|unlisted/.test(rel)));
  for (const mod of ["app-router", "app-catalog", "app-upload", "app-images", "image-worker", "prewarm",
    "operation-log", "index-query", "timestamp", "pill-source", "consumption", "config", "governance", "conversation-aliases",
    "conversation-history", "crop-evidence", "cache-maintenance", "canvas-pack", "verified-scope", "sheet", "pack-grouping"]) {
    assert.ok(files["src/" + mod + ".mjs"]);
  }
  assert.equal(fs.existsSync(vault), false);
});

test("dual handshake rejects broken ordinary and App replies before publication", t => {
  const { tmp, target, vault } = fixture(t);
  deployRuntime(root, target, vault);
  const source = path.join(tmp, "source");
  fs.cpSync(target, source, { recursive: true });
  const control = read(target, manifest);
  const entry = read(source, "src/mcp-entry.mjs");
  for (const [mutation, expected] of [
    ["if (r.id === 5 && r.error) { delete r.error; r.result = {} }", /non-UI access/],
    ["if (Array.isArray(r)) r.pop()", /legacy batch/],
    ["if (r.id === 2 && r.result.tools.length > 6) r.result.tools.pop()", /2025-11-25: tools\/list/],
    ["if (r.id === 2 && r.result.tools.length > 6) r.result.tools.find(t => t.name === 'iris_app_prewarm').annotations.readOnlyHint = true", /2025-11-25: tools\/list/],
    ["if (r.id === 2 && r.result.tools.length > 6) r.result.tools.find(t => t.name === 'iris_app_manage').annotations.destructiveHint = false", /2025-11-25: tools\/list/],
    ["if (r.id === 2 && r.result.tools.length > 6) r.result.tools.find(t => t.name === 'iris_app_manage').inputSchema.oneOf.pop()", /2025-11-25: tools\/list/],
    ["if (r.id === 2 && r.result.tools.length > 6) r.result.tools.find(t => t.name === 'iris_app_manage')._meta.ui.visibility.push('model')", /2025-11-25: tools\/list/],
    ["if (r.id === 4 && r.result) r.result.contents[0].text += '!'", /resources\/read/],
    ["if (r.id === 2 && r.result.tools.length > 6) r.result.tools.find(t => t.name === 'iris_app_open').inputSchema = {}", /app entrypoints/],
    ["if (r.id === 5 && r.result) r.result.structuredContent.extra = 'x'.repeat(512)", /iris_app_open/],
    ["if (r.id === 5 && r.result) delete r.result.structuredContent.data.capabilities", /iris_app_open/],
    ["if (r.id === 5 && r.result) delete r.result._meta['agy-iris/prewarm']", /iris_app_open/],
    ["if (r.id === 5 && r.result) delete r.result._meta['agy-iris/prewarm-result']", /iris_app_open/],
    ["if (r.id === 5 && r.result) delete r.result._meta['agy-iris/governance']", /iris_app_open/],
    ["if (r.id === 5 && r.result) delete r.result._meta['agy-iris/delete-gen']", /iris_app_open/],
    ...["aliases", "metadata", "delete", "cacheClear", "historyClear"].map(key =>
      ["if (r.id === 5 && r.result) r.result._meta['agy-iris/governance']." + key + " = 0", /iris_app_open/]),
    ["if (r.id === 5 && r.result) r.result.structuredContent.data.vaultDir = 'leak'", /iris_app_open/],
  ]) {
    fs.writeFileSync(path.join(source, "src/mcp-entry.mjs"), `
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk, ...args) => {
        const r = JSON.parse(chunk);
        ${mutation};
        return write(JSON.stringify(r) + "\\n", ...args);
      };
      ${entry.slice(entry.indexOf("\n") + 1)}`);
    assert.throws(() => deployRuntime(source, target, vault), expected);
    assert.equal(read(target, manifest), control);
    assert.equal(read(target, "src/mcp-entry.mjs"), entry);
  }
});

test("deployment protects auxiliary vault entries even when nested or empty", t => {
  const { target, vault } = fixture(t);
  deployRuntime(root, target, vault);
  for (const marker of [".uploads", "thumbs", "logs"]) {
    const dir = path.join(target, "src", marker);
    fs.mkdirSync(dir);
    assert.throws(() => deployRuntime(root, target, vault), /vault or lock/);
    fs.rmdirSync(dir);
  }
  for (const marker of [".iris-generations.json", "conversation-aliases.json", "conversation-history.json"]) {
    const file = path.join(target, "src", marker);
    fs.writeFileSync(file, "{}");
    assert.throws(() => deployRuntime(root, target, vault), /vault or lock/);
    assert.equal(fs.readFileSync(file, "utf8"), "{}");
    fs.unlinkSync(file);
  }
});

test("CI requires historical Git objects even for the schema-v1 fallback", async t => {
  const { tmp, vault } = fixture(t);
  const ci = process.env.CI;
  t.after(() => { if (ci === undefined) delete process.env.CI; else process.env.CI = ci; });
  process.env.CI = "true";
  const missing = "0".repeat(40);
  const ctx = { skip: () => assert.fail("CI must not skip historical tests") };
  for (const skipMissing of [true, false]) {
    await assert.rejects(historicalInstaller(ctx, tmp, vault, missing, [], { skipMissing }),
      new RegExp("Required historical Git object unavailable: " + missing));
  }
});

test("P2-12: real 7e41dea copier, busy root, permanent backup, narrow npm lock exception and rollback", async t => {
  const { tmp, vault } = fixture(t);
  const legacy = await historicalInstaller(t, tmp, vault, "7e41dea2018bda4e0ccb672fdbe76ac23f1ec9a7");
  if (!legacy) return;
  const { source, hiddenLock, old } = legacy;
  const target = path.join(tmp, "plugins", "legacy");
  old.deployRuntime(source, target, vault);
  assert.equal(fs.existsSync(path.join(target, manifest)), false);
  const original = read(target, hiddenLock);
  const rename = fs.renameSync;
  let interrupt = true;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (from === target) throw Object.assign(new Error("busy"), { code: "EPERM" });
    if (interrupt && to === path.join(target, manifest)) {
      assert.equal(fs.existsSync(path.join(target, hiddenLock)), false);
      throw new Error("stop at manifest");
    }
    rename(from, to);
  });
  const extra = path.join(target, "node_modules", ".private.json");
  fs.writeFileSync(extra, "unowned");
  assert.throws(() => deployRuntime(root, target, vault), /No deletion authority/);
  assert.equal(fs.readFileSync(extra, "utf8"), "unowned");
  fs.unlinkSync(extra);
  fs.writeFileSync(path.join(target, hiddenLock), "{}");
  assert.throws(() => deployRuntime(root, target, vault), /Unrecognized legacy npm lock/);
  assert.equal(read(target, hiddenLock), "{}");
  fs.writeFileSync(path.join(target, hiddenLock), original);
  assert.throws(() => deployRuntime(root, target, vault), /stop at manifest/);
  assert.equal(read(target, hiddenLock), original);
  assert.equal(json(target, "plugin.json").version, "0.1.2");
  interrupt = false;
  const result = deployRuntime(root, target, vault);
  assert.equal(result.mode, "in-place");
  assert.equal(read(result.backupPath, hiddenLock), original);
  assert.equal(fs.existsSync(path.join(target, hiddenLock)), false);
  assert.equal(json(target, manifest).version, "0.5.5");
});

for (const [version, rev, extras] of [
  ["0.1.3", "1a9d9dc70cf0ddc34628ba05502309028675a194", []],
  ["0.2.0", "ef8de66c1bb7fad31113d5ee9d5bdd5737c5f055", appRuntime],
  ["0.2.1", "a56de7480619cef54b9825b328a4420d961c3b83", [...appRuntime, "src/index-query.mjs"]],
  ["0.2.2", "c97ec44fa9b372cc85d5148f743d988a2ca5809e", [...appRuntime, "src/index-query.mjs", "src/consumption.mjs"]],
  ["0.2.3", "f35172d423127afefb18ffbbd23ae667d5468784", catalogRuntime],
  ["0.2.4", "cc846f338289a2ba421356c4ee764408da9b6831", catalogRuntime],
  ["0.2.5", "25c1c50988de15d5cd5aaa64a4487d2481bd4636", catalogRuntime],
  ["0.3.0", "1fd3685ddcbd1cadc67a0f1432637c09d5fb7f8b", [...catalogRuntime, "src/config.mjs"]],
  ["0.3.1", "3fab1da65a3d3910eb7c1fe81d71865dd362f7e9", [...catalogRuntime, "src/config.mjs", "src/prewarm.mjs"]],
  ["0.3.2", release032Rev, release032Files],
  ["0.4.0", "4239c633b441a7e216a71cedd7b5a97d4d0761e4", release040Files],
  ["0.4.1", "fb0b77c5164908e45752a4776dcab69f21283ea1", release041Files],
  ["0.4.2", release042Rev, release041Files],
  ["0.4.3", release043Rev, release041Files],
  ["0.4.4", release044Rev, release041Files],
  ["0.4.5", release045Rev, release041Files],
  ["0.4.6", release046Rev, release041Files],
  ["0.4.7", release047Rev, release041Files],
  ["0.4.8", release048Rev, release041Files],
  ["0.5.0", release050Rev, release050Files],
  ["0.5.1", release051Rev, release050Files],
  ["0.5.2", release052Rev, release052Files],
  ["0.5.3", release053Rev, release053Files],
  ["0.5.4", release054Rev, release054Files],
]) {
  test(`${rev.slice(0, 7)}: upgrade real v${version} installer manifests by replacement and in-place`, async t => {
    const { tmp, vault } = fixture(t);
    const history = await historicalInstaller(t, tmp, vault, rev, extras);
    if (!history) return;
    const { source, old, hiddenLock } = history;
    for (const mode of ["atomic", "in-place"]) {
      const target = path.join(tmp, mode);
      old.deployRuntime(source, target, vault);
      const previous = json(target, manifest);
      assert.equal(previous.version, version);
      assert.equal(Boolean(previous.files[hiddenLock]), version === "0.1.3");
      assert.equal(fs.existsSync(path.join(target, "assets/app.html")), version !== "0.1.3");
      assert.equal(Boolean(previous.files["src/index-query.mjs"]), extras.includes("src/index-query.mjs"));
      assert.equal(Boolean(previous.files["src/consumption.mjs"]), extras.includes("src/consumption.mjs"));
      assert.equal(Boolean(previous.files["src/app-catalog.mjs"]), extras.includes("src/app-catalog.mjs"));
      assert.equal(Boolean(previous.files["src/config.mjs"]), extras.includes("src/config.mjs"));
      assert.equal(Boolean(previous.files["src/prewarm.mjs"]), extras.includes("src/prewarm.mjs"));
      assert.equal(Boolean(previous.files["src/governance.mjs"]), extras.includes("src/governance.mjs"));
      assert.equal(Boolean(previous.files["src/pill-source.mjs"]), extras.includes("src/pill-source.mjs"));
      assert.equal(Boolean(previous.files["src/timestamp.mjs"]), extras.includes("src/timestamp.mjs"));
      assert.equal(Boolean(previous.files["src/canvas-pack.mjs"]), extras.includes("src/canvas-pack.mjs"));
      assert.equal(Boolean(previous.files["src/conversation-history.mjs"]), extras.includes("src/conversation-history.mjs"));
      assert.equal(Boolean(previous.files["src/verified-scope.mjs"]), extras.includes("src/verified-scope.mjs"));
      const hasSheet = extras.includes("src/sheet.mjs");
      assert.equal(Boolean(previous.files["src/sheet.mjs"]), hasSheet);
      assert.equal(fs.existsSync(path.join(target, "src/sheet.mjs")), hasSheet);
      assert.deepEqual(json(target, "mcp_config.json").mcpServers.iris.tools.iris_sheet, hasSheet ? { eager: true } : undefined);
      assert.equal(previous.files["src/pack-grouping.mjs"], undefined);
      assert.equal(fs.existsSync(path.join(target, "src/pack-grouping.mjs")), false);
      if (version !== "0.1.3") assert.notEqual(previous.files["assets/app.html"], htmlSha);
      const rename = fs.renameSync;
      const busy = t.mock.method(fs, "renameSync", (from, to) => {
        if (mode === "in-place" && from === target) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        return rename(from, to);
      });
      const result = deployRuntime(root, target, vault);
      busy.mock.restore();
      assert.equal(result.mode, mode);
      assert.equal(result.version, "0.5.5");
      assert.equal(fs.existsSync(path.join(target, hiddenLock)), false);
      const { files, version: installed } = json(target, manifest);
      assert.equal(installed, result.version);
      assert.deepEqual(json(target, "mcp_config.json").mcpServers.iris.tools.iris_sheet, { eager: true });
      assert.ok(files["src/crop-evidence.mjs"]);
      assert.ok(files["src/cache-maintenance.mjs"]);
      assert.equal(read(target, "src/cache-maintenance.mjs"), read(root, "src/cache-maintenance.mjs"));
      assert.equal(read(target, "src/crop-evidence.mjs"), read(root, "src/crop-evidence.mjs"));
      assert.ok(files["src/conversation-aliases.mjs"]);
      assert.equal(read(target, "src/conversation-aliases.mjs"), read(root, "src/conversation-aliases.mjs"));
      assert.ok(files["src/governance.mjs"]);
      assert.equal(read(target, "src/governance.mjs"), read(root, "src/governance.mjs"));
      assert.ok(files["src/prewarm.mjs"]);
      assert.equal(read(target, "src/prewarm.mjs"), read(root, "src/prewarm.mjs"));
      assert.ok(files["src/config.mjs"]);
      assert.equal(read(target, "src/config.mjs"), read(root, "src/config.mjs"));
      assert.ok(files["src/app-catalog.mjs"]);
      assert.equal(read(target, "src/app-catalog.mjs"), read(root, "src/app-catalog.mjs"));
      assert.ok(files["src/consumption.mjs"]);
      assert.equal(read(target, "src/consumption.mjs"), read(root, "src/consumption.mjs"));
      assert.ok(files["src/index-query.mjs"]);
      assert.equal(read(target, "src/index-query.mjs"), read(root, "src/index-query.mjs"));
      for (const module of ["src/timestamp.mjs", "src/pill-source.mjs", "src/canvas-pack.mjs",
        "src/conversation-history.mjs", "src/verified-scope.mjs", "src/sheet.mjs", "src/pack-grouping.mjs"]) {
        const bytes = fs.readFileSync(path.join(root, module));
        assert.equal(files[module], createHash("sha256").update(bytes).digest("hex"));
        assert.deepEqual(fs.readFileSync(path.join(target, module)), bytes);
      }
      assert.equal(files["assets/app.html"], htmlSha);
      assert.equal(read(target, "assets/app.html"), html);
      assert.equal(fs.existsSync(vault), false);
    }
  });
}
