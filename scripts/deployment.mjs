import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { deploymentPaths } from "../src/config.mjs";
import { ALIASES_FILE } from "../src/conversation-aliases.mjs";
import { HISTORY_FILE } from "../src/conversation-history.mjs";
import { GENERATIONS_FILE, MANAGE_INPUT_SCHEMA } from "../src/governance.mjs";
import { atomicWriteFile, syncDirectory } from "../src/shared.mjs";

const runtime = ["package.json", "plugin.json", "mcp_config.json", "rules", "assets", "src", "node_modules"];
const legacyModules = ["cli", "headers", "imaging", "mcp-entry", "mcp-server", "shared", "vault"];
const modules = [...legacyModules, "config", "app-router", "app-catalog", "app-upload", "app-images", "image-worker",
  "prewarm", "operation-log", "index-query", "timestamp", "pill-source", "consumption", "governance", "conversation-aliases",
  "conversation-history", "crop-evidence", "verified-scope", "cache-maintenance", "canvas-pack", "sheet", "pack-grouping"];
const dependencies = ["jpeg-js", "pngjs"]; // Neither package has runtime transitive dependencies.
const legacyTools = ["iris_crop", "iris_index", "iris_inspect", "iris_note", "iris_overview"];
const tools = [...legacyTools, "iris_sheet"].sort();
const appTools = [
  "iris_app_consumption",
  "iris_app_detail", "iris_app_health", "iris_app_image", "iris_app_ingest_begin", "iris_app_ingest_cancel",
  "iris_app_ingest_chunk", "iris_app_ingest_commit", "iris_app_list", "iris_app_logs", "iris_app_manage", "iris_app_open",
  "iris_app_prewarm", "iris_app_reveal", "iris_app_settings",
];
const excluded = new Set([".git", "test", "docs", "scripts", "node_modules", ".bin"]);
const manifest = ".agy-iris-manifest.json";
const stagingPrefix = ".agy-iris-staging-";
const recovery = "offline-deployment-recovery";
const sha = data => createHash("sha256").update(data).digest("hex");
const lstat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const readJSON = file => JSON.parse(fs.readFileSync(file, "utf8"));
const physicalKey = file => process.platform === "win32" ? file.toLowerCase() : file;
const deploymentPrefix = target => path.join(path.dirname(target), ".agy-iris-deploy-" + sha(physicalKey(target)));

function contains(parent, child) {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

// Resolve aliases above the target even when the last components do not yet exist.
function canonical(requested) {
  let ancestor = requested;
  while (!lstat(ancestor)) {
    if (path.dirname(ancestor) === ancestor) throw new Error("Volume unavailable: " + requested);
    ancestor = path.dirname(ancestor);
  }
  return path.resolve(fs.realpathSync.native(ancestor), path.relative(ancestor, requested));
}

function destination(source, requested, options) {
  if (lstat(requested)?.isSymbolicLink()) {
    // Never resolve a substituted leaf. The physical parent still locates the journal.
    const targetDir = path.join(canonical(path.dirname(requested)), path.basename(requested));
    const transactionPath = deploymentPrefix(targetDir) + ".tx.json";
    const err = new Error("Refusing a symlink or junction target");
    if (lstat(transactionPath)) {
      const details = { targetDir, transactionPath, phase: "conflict", recovery, retryable: false };
      Object.assign(err, details, { details });
    }
    throw err;
  }
  const target = canonical(requested);
  if (contains(source, target) || contains(target, source) || path.dirname(target) === target) {
    throw new Error("Target must be a dedicated plugin directory outside the source tree");
  }
  // Read preferences, but never probe/adopt a legacy archive or create config
  // during deployment. Protect the saved path even under a temporary override.
  const { root, configuredRoot, configPath, legacyRoot } = deploymentPaths(options);
  function protect(dir, label, physical = canonical(dir)) {
    if (contains(requested, dir) || contains(dir, requested) || contains(target, physical) || contains(physical, target)) {
      throw new Error("Refusing to install over " + label);
    }
  }
  protect(path.dirname(configPath), "AGY_IRIS_CONFIG directory");
  for (const dir of new Set([root, configuredRoot])) if (dir) protect(dir, "AGY_IRIS_VAULT or configured vault");
  if (legacyRoot) protect(legacyRoot, "legacy vault", legacyRoot);
  return target;
}

function incomplete(result, details) {
  return Object.assign(result, { cleanupCompleted: false, recovery, retryable: false }, details);
}

function directoryIdentity(dir) {
  const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory() || stat.isSymbolicLink() || !stat.ino) throw new Error("Invalid deployment directory: " + dir);
  return stat.dev + ":" + stat.ino;
}

function checkDirectory(dir, identity) {
  if (directoryIdentity(dir) !== identity) throw new Error("Deployment directory changed: " + dir);
}

function withDeployLock(target, deploy) {
  const parent = path.dirname(target);
  const parentIdentity = directoryIdentity(parent);
  const prefix = deploymentPrefix(target);
  const transactionPath = prefix + ".tx.json";
  const lock = prefix + ".lock";
  const marker = path.join(lock, "owner");
  const owner = randomUUID();
  try {
    fs.mkdirSync(lock);
  } catch (err) {
    if (err.code === "EEXIST") {
      const pending = lstat(transactionPath);
      const diagnostic = pending ? `; transaction: ${transactionPath}. Stop all installers before moving the lock offline, then retry for diagnosis.` : "";
      throw Object.assign(new Error("Deployment locked (recover offline): " + lock + diagnostic), {
        details: { lockPath: lock, recovery, ...(pending && { transactionPath }) },
      });
    }
    throw err;
  }
  const lockIdentity = directoryIdentity(lock);
  function assertOwner() {
    checkDirectory(parent, parentIdentity);
    if (directoryIdentity(lock) !== lockIdentity || !lstat(marker)?.isFile() || fs.readFileSync(marker, "utf8") !== owner) {
      throw new Error("Deployment lock ownership changed: " + lock);
    }
  }
  let result, failure;
  try {
    fs.writeFileSync(marker, owner, { flag: "wx" });
    assertOwner();
    if (lstat(transactionPath)) reportInterrupted(target, transactionPath);
    result = deploy(assertOwner, transactionPath, parentIdentity);
  } catch (err) {
    failure = err;
  }
  try {
    assertOwner();
    fs.unlinkSync(marker);
    fs.rmdirSync(lock);
    if (result) result.lockReleased = true;
  } catch (err) {
    if (failure) failure.message += "; lock release failed: " + err.message;
    else incomplete(result, { lockReleased: false, lockPath: lock, lockError: err.message });
  }
  if (failure) throw failure;
  return result;
}

function safePath(rel) {
  if (typeof rel !== "string" || rel.split("/").some(name =>
    !name || name.endsWith(".") || name.endsWith(" ") || /[\\:\x00-\x1f*?"<>|]/.test(name) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name))) {
    throw new Error("Invalid deployment path: " + rel);
  }
  return rel;
}

function regularNode(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1)) {
    throw new Error("Refusing to replace a link or special file: " + file);
  }
  return stat;
}

// Include empty directories in backup comparisons, never in file ownership.
function snapshot(root) {
  const files = new Map();
  const dirs = new Set();
  const conflicts = [];
  function visit(dir, prefix) {
    const names = new Set();
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const rel = safePath(prefix + name);
      const lower = name.toLowerCase();
      if (names.has(lower)) conflicts.push("case collision: " + rel);
      names.add(lower);
      if ([".git", ".hg", ".svn"].includes(lower)) {
        conflicts.push("unexpected entry: " + file);
        continue;
      }
      if (["blobs", "notes", "crops", ".pending", ".uploads", "thumbs", "logs",
        GENERATIONS_FILE, ALIASES_FILE, HISTORY_FILE].includes(lower) ||
          lower.endsWith(".lock")) {
        conflicts.push("vault or lock: " + file);
        continue;
      }
      const stat = regularNode(file);
      if (stat.isDirectory()) {
        dirs.add(rel);
        visit(file, rel + "/");
      } else {
        files.set(rel, sha(fs.readFileSync(file)));
      }
    }
  }
  if (!regularNode(root).isDirectory()) throw new Error("Expected a dedicated plugin directory");
  visit(root, "");
  if (conflicts.length) throw new Error("Refusing to replace: " + conflicts.join("; "));
  return { files, dirs };
}

function verifyCopy(expected, dir) {
  const actual = snapshot(dir);
  if (expected.dirs.size !== actual.dirs.size || [...expected.dirs].some(d => !actual.dirs.has(d)) ||
      expected.files.size !== actual.files.size || [...expected.files].some(([rel, hash]) => actual.files.get(rel) !== hash)) {
    throw new Error("Deployment contents changed or copy incomplete: " + dir);
  }
  return actual;
}

function validateRuntime(dir, tree, legacy = false) {
  function required(rel) {
    if (!tree.files.has(safePath(rel))) throw new Error("Missing runtime file: " + rel);
    return path.join(dir, rel);
  }
  const plugin = readJSON(required("plugin.json"));
  if (plugin?.name !== "agy-iris" || (legacy && plugin.version !== "0.1.2")) {
    throw new Error("unrelated directory or unsupported plugin version");
  }
  const pkg = readJSON(required("package.json"));
  if (pkg.name !== plugin.name || pkg.version !== plugin.version || !/^\d+\.\d+\.\d+$/.test(pkg.version)) {
    throw new Error("Inconsistent package/plugin name or version");
  }
  if (pkg.type !== "module" || pkg.bin?.["agy-iris"] !== "./src/cli.mjs") {
    throw new Error("Invalid CLI entrypoint");
  }
  for (const mod of legacy ? legacyModules : modules) {
    const file = required("src/" + mod + ".mjs");
    if (!lstat(file).size) throw new Error("Empty runtime module: " + file);
  }
  required("rules/AGENTS.md");
  required(plugin.logo);
  if (!legacy && !lstat(required("assets/app.html")).size) throw new Error("Empty runtime app HTML");
  const config = readJSON(required("mcp_config.json")).mcpServers;
  const iris = config?.iris;
  const expectedTools = legacy ? legacyTools : tools;
  if (Object.keys(config ?? {}).length !== 1 || iris?.command !== "node" ||
      !Array.isArray(iris.args) || iris.args.length !== 1 || iris.args[0] !== "${PLUGIN_ROOT}/src/mcp-entry.mjs" ||
      !isDeepStrictEqual(Object.keys(iris.tools ?? {}).sort(), expectedTools)) {
    throw new Error("Invalid MCP configuration or entrypoint");
  }
  if (Object.keys(pkg.dependencies ?? {}).length !== dependencies.length || !dependencies.every(n => pkg.dependencies[n]) ||
      (!legacy && pkg.dependencies["jpeg-js"] !== "0.4.4")) {
    throw new Error("Invalid runtime dependencies");
  }
  const require = createRequire(required("src/imaging.mjs"));
  for (const name of Object.keys(pkg.dependencies)) {
    const base = "node_modules/" + name + "/";
    const dep = readJSON(required(base + "package.json"));
    const main = required(base + safePath(dep.main?.replace(/^\.\//, "")));
    // No fallback to an ancestor install or an alternate ESM conditional export.
    if (dep.name !== name || dep.exports !== undefined || Object.keys(dep.dependencies ?? {}).length || require.resolve(name) !== main ||
        (name === "jpeg-js" && dep.version !== "0.4.4")) {
      throw new Error("Invalid staged dependency: " + name);
    }
  }
  return pkg.version;
}

function stageRuntime(source, next) {
  // Check every parent before copying an individual file across it. In
  // particular, never traverse the checkout's node_modules as a whole.
  function checked(rel, directory) {
    const file = path.join(source, rel);
    if (!lstat(file)) throw Object.assign(new Error("Missing runtime file: " + rel), { code: "ENOENT" });
    if (regularNode(file).isDirectory() !== directory) throw new Error("Invalid runtime path: " + rel);
    return file;
  }
  for (const rel of runtime) {
    const dir = !rel.endsWith(".json");
    const from = checked(rel, dir);
    const to = path.join(next, rel);
    if (dir) fs.mkdirSync(to);
    else if (rel === "package.json") {
      const pkg = readJSON(from);
      delete pkg.devDependencies;
      if (pkg.scripts) delete pkg.scripts["build:app"];
      fs.writeFileSync(to, JSON.stringify(pkg, null, 2) + "\n");
    } else fs.copyFileSync(from, to);
  }
  for (const rel of ["rules/AGENTS.md", "assets/logo.svg", "assets/app.html", ...modules.map(m => "src/" + m + ".mjs")]) {
    fs.copyFileSync(checked(rel, false), path.join(next, rel));
  }
  for (const name of dependencies) {
    const rel = "node_modules/" + name;
    fs.cpSync(checked(rel, true), path.join(next, rel), {
      recursive: true,
      filter(file) {
        if (excluded.has(path.basename(file).toLowerCase())) return false;
        regularNode(file);
        return true;
      },
    });
  }
}

// Run from stdin in the staged root, not from this installer's node_modules.
// Fixed 2×1 inputs exercise real decoders independently of the staged encoder.
const codecProbe = String.raw`
  const assert = require("node:assert/strict");
  const { dependencies } = require("./package.json");
  // Only exact versions and the project's positive-major caret range are
  // supported; do not silently accept prereleases or unknown range syntax.
  const release = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
  for (const name of ["jpeg-js", "pngjs"]) {
    const wanted = dependencies[name];
    const actual = require(name + "/package.json").version;
    const message = name + " version " + actual + " does not match " + wanted;
    assert.match(actual, release, message);
    if (actual === wanted) continue;
    assert.ok(wanted.startsWith("^") && release.test(wanted.slice(1)), message);
    const [major, minor, patch] = actual.split(".").map(Number);
    const [m, n, p] = wanted.slice(1).split(".").map(Number);
    assert.ok(major > 0 && major === m && (minor > n || (minor === n && patch >= p)), message);
  }
  const jpeg = require("jpeg-js");
  const { PNG } = require("pngjs");
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4AWNmZGL+//fuvHMADdwET7CtsrwAAAAASUVORK5CYII=", "base64");
  const jpegBytes = Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ" +
    "EBAQEBAQEBAQEBAQEBAQEBAQEBAQH/2wBDAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB" +
    "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAARCAABAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACv/EAB" +
    "oQAAEFAQAAAAAAAAAAAAAAAAkABgg5eLf/xAAVAQEBAAAAAAAAAAAAAAAAAAAICf/EAB4RAAECBwEAAAAAAAAAAAAA" +
    "AAUABgMENTZ1drS1/9oADAMBAAIRAxEAPwBEQy63R9YhihwdhKfr1vJ27Me9WbSSAUILiR3HBX//2Q==", "base64");
  function check(image, rgba) {
    assert.equal(image.width, 2);
    assert.equal(image.height, 1);
    assert.deepEqual([...image.data], rgba);
  }
  check(jpeg.decode(jpegBytes, { useTArray: true, formatAsRGBA: true }), [0, 2, 3, 255, 253, 221, 158, 255]);
  const png = PNG.sync.read(pngBytes);
  check(png, [1, 2, 3, 255, 253, 222, 159, 77]);
  png.data[0] = 43;
  const encoded = PNG.sync.write(png, { colorType: 6, filterType: 4, deflateStrategy: 3 });
  check(PNG.sync.read(encoded), [43, 2, 3, 255, 253, 222, 159, 77]);
  console.log("codecs ok");
`;

// No inherited NODE_PATH/NODE_OPTIONS, real profile or vault. File-backed stdio
// works even when a Windows sandbox disallows creating named pipes.
function smokeTest(next, tmp, version) {
  function run(args, input = "") {
    const stdin = path.join(tmp, "input");
    const stdout = path.join(tmp, "output");
    fs.writeFileSync(stdin, input);
    const fds = [];
    try {
      fds.push(fs.openSync(stdin, "r"));
      fds.push(fs.openSync(stdout, "w"));
      fds.push(fs.openSync(path.join(tmp, "error"), "w"));
      const result = spawnSync(process.execPath, args, {
        cwd: next, stdio: fds, windowsHide: true, timeout: 15_000,
        env: {
          SystemRoot: process.env.SystemRoot, HOME: tmp, USERPROFILE: tmp, TMP: tmp, TEMP: tmp,
          AGY_IRIS_VAULT: path.join(tmp, "smoke-vault"),
          AGY_IRIS_CONFIG: path.join(tmp, "smoke-config", "config.json"),
        },
      });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error("Staging smoke test failed: " + args[0] + ": " +
        fs.readFileSync(path.join(tmp, "error"), "utf8").slice(0, 1000));
    } finally {
      for (const fd of fds) fs.closeSync(fd);
    }
    return fs.readFileSync(stdout, "utf8").trim();
  }
  if (run(["--input-type=commonjs", "-"], codecProbe) !== "codecs ok") {
    throw new Error("Staging smoke test failed: codec probe did not complete");
  }
  const help = run(["src/cli.mjs", "--help"]);
  if (!help.includes("agy-iris v" + version) || !help.includes("Usage:")) throw new Error("Invalid staging CLI help");
  for (const ui of [false, true]) {
    checkHandshake(input => run(["src/mcp-entry.mjs"], input), next, version, ui);
  }
}

function checkHandshake(run, next, version, ui) {
  const protocolVersion = ui ? "2025-11-25" : "2025-03-26";
  const uri = "ui://iris/app.html";
  const mimeType = "text/html;profile=mcp-app";
  const agy = "com.google.antigravity/ui";
  const capabilities = ui ? { extensions: {
    "io.modelcontextprotocol/ui": { mimeTypes: [mimeType] }, [agy]: { entrypoints: ["aux_pane", "global"] },
  } } : {};
  const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
  const requests = [
    rpc(1, "initialize", { protocolVersion, capabilities, clientInfo: { name: "install", version } }),
    rpc(undefined, "notifications/initialized"),
    rpc(2, "tools/list"),
    rpc(3, "resources/list"),
    rpc(4, "resources/read", { uri }),
    rpc(5, "tools/call", { name: "iris_app_open", arguments: {} }),
    [rpc(6, "ping"), rpc(7, "tools/call", { name: "iris_index", arguments: {} })],
  ];
  const output = run(requests.map(r => JSON.stringify(r) + "\n").join(""));
  function check(valid, what) {
    if (!valid) throw new Error("Invalid staging MCP " + protocolVersion + ": " + what);
  }
  // App replies may legitimately finish out of order. Never pair by line number.
  const lines = output.split(/\r?\n/).map(line => JSON.parse(line));
  const replies = new Map();
  let batch;
  for (const msg of lines) {
    if (Array.isArray(msg)) {
      check(!ui && !batch, "unexpected batch");
      batch = msg;
    } else {
      check(msg?.jsonrpc === "2.0" && !replies.has(msg.id) &&
        Object.hasOwn(msg, "result") !== Object.hasOwn(msg, "error"), "invalid envelope or duplicate id");
      replies.set(msg.id, msg);
    }
  }
  check(lines.length === 6 && [1, 2, 3, 4, 5].every(id => replies.has(id)), "missing reply");
  const init = replies.get(1).result;
  const entries = replies.get(2).result?.tools;
  check(init?.serverInfo?.name === "agy-iris" && init.serverInfo.version === version &&
    init.protocolVersion === protocolVersion && init.capabilities?.tools &&
    (ui ? init.capabilities.resources : !Object.hasOwn(init.capabilities, "resources")), "initialization");
  check(Array.isArray(entries) && entries.every(t => typeof t?.name === "string"), "tools/list");
  const apps = entries.filter(t => t.name.startsWith("iris_app_"));
  const model = entries.filter(t => !t.name.startsWith("iris_app_"));
  const matches = (actual, names) => actual.length === names.length &&
    actual.map(t => t.name).sort().every((name, i) => name === names[i]);
  check(matches(model, tools) && model.every(t => !t._meta?.ui?.visibility || t._meta.ui.visibility.includes("model")) &&
    matches(apps, ui ? appTools : []) && apps.every(t => JSON.stringify(t._meta?.ui?.visibility) === '["app"]'), "tools/list");
  if (!ui) {
    check(replies.get(3).error?.code === -32601 && replies.get(4).error?.code === -32601 &&
      replies.get(5).error?.code === -32602, "non-UI access to resources or app tools");
    const text = batch?.[1]?.result?.content?.[0]?.text;
    check(batch?.length === 2 && batch.every((r, i) => r.jsonrpc === "2.0" && r.id === i + 6 && r.result && !r.error) &&
      !batch[1].result.isError && typeof text === "string" && Buffer.byteLength(text) <= 8000 &&
      Array.isArray(JSON.parse(text).items), "legacy batch");
    return;
  }
  check(replies.get(null)?.error?.code === -32600, "unexpected batch acceptance");
  const manage = apps.find(t => t.name === "iris_app_manage");
  check(apps[0].name === "iris_app_open" &&
    manage?.annotations?.readOnlyHint === false && manage.annotations.destructiveHint === true &&
    isDeepStrictEqual(manage.inputSchema, MANAGE_INPUT_SCHEMA) &&
    apps.find(t => t.name === "iris_app_prewarm")?.annotations?.readOnlyHint === false, "tools/list");
  const entry = apps[0];
  const points = entry._meta[agy]?.entrypoints;
  check(entry._meta.ui.resourceUri === uri && entry.annotations?.readOnlyHint === true &&
    entry.inputSchema?.type === "object" && JSON.stringify(entry.inputSchema.properties) === "{}" &&
    !(entry.inputSchema.required?.length) &&
    Array.isArray(points) && points.length === 2 && points.every(p => p.title === "IRIS Vault") &&
    points.some(p => p.type === "aux_pane" && p.hideFloatingComposer === true) && points.some(p => p.type === "global"),
    "app entrypoints");
  const resources = replies.get(3).result?.resources;
  const contents = replies.get(4).result?.contents;
  const single = list => Array.isArray(list) && list.length === 1 && list[0].uri === uri && list[0].mimeType === mimeType;
  check(single(resources) && resources[0]._meta?.ui?.prefersBorder === false, "resources/list");
  check(single(contents) && typeof contents[0].text === "string" &&
    sha(contents[0].text) === sha(fs.readFileSync(path.join(next, "assets/app.html"))), "resources/read");
  const open = replies.get(5).result;
  const data = open?.structuredContent?.data;
  const governance = open?._meta?.["agy-iris/governance"];
  check(open?.structuredContent?.ok === true && !open.isError && JSON.stringify(open.content) === "[]" &&
    open._meta?.["agy-iris/prewarm"] === 1 &&
    open._meta?.["agy-iris/prewarm-result"] === 1 &&
    open._meta?.["agy-iris/delete-gen"] === 0 &&
    isDeepStrictEqual(governance, { aliases: 1, metadata: 1, delete: 1, cacheClear: 1, historyClear: 1 }) &&
    Buffer.byteLength(JSON.stringify(open.structuredContent)) <= 512 && data?.version === version && data.appProtocol === 1 &&
    data.capabilities?.settings === true && Number.isSafeInteger(data.vaultEpoch) && data.vaultEpoch > 0 &&
    Number.isSafeInteger(data.settingsRevision) && data.settingsRevision >= 0 && !Object.hasOwn(data, "vaultDir") &&
    data.conversationId === null && Array.isArray(data.surfaceHints) &&
    ["aux_pane", "global"].every(surface => data.surfaceHints.includes(surface)), "iris_app_open");
}

function runtimeFile(rel) {
  const parts = safePath(rel).split("/");
  return runtime.includes(parts[0]) && parts[0].endsWith(".json") === (parts.length === 1);
}

function readManifest(target) {
  const text = fs.readFileSync(path.join(target, manifest), "utf8");
  const data = JSON.parse(text);
  // JSON.parse alone discards duplicate keys, including escaped spellings.
  const keys = [...text.matchAll(/"(?:\\.|[^"\\])*"\s*(:?)/g)].filter(m => m[1]).length;
  if (data?.schemaVersion !== 1 || data.plugin !== "agy-iris" || typeof data.version !== "string" ||
      !/^\d+\.\d+\.\d+$/.test(data.version) ||
      Object.keys(data).length !== 4 || !data.files || typeof data.files !== "object" || Array.isArray(data.files) ||
      keys !== Object.keys(data.files).length + 4) {
    throw new Error("Invalid or duplicate deployment manifest fields");
  }
  const files = new Map(Object.entries(data.files));
  const paths = new Map();
  for (const [rel, hash] of files) {
    if (!runtimeFile(rel) || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error("Invalid deployment manifest entry: " + rel);
    }
    let prefix = "";
    for (const part of rel.split("/")) {
      prefix = prefix ? prefix + "/" + part : part;
      const key = prefix.toLowerCase();
      if ((paths.has(key) && paths.get(key) !== prefix) || (prefix !== rel && files.has(prefix))) {
        throw new Error("Deployment manifest path collision: " + rel);
      }
      paths.set(key, prefix);
    }
  }
  if (!["plugin.json", "package.json", "mcp_config.json", "src/mcp-entry.mjs"].every(rel => files.has(rel))) {
    throw new Error("Incomplete deployment manifest");
  }
  return { files, version: data.version };
}

function assessTarget(target, tree) {
  if (!lstat(target)) return null;
  const old = tree ?? snapshot(target);
  if (!old.files.size && !old.dirs.size) return old;
  const conflicts = [];
  try {
    if (!old.files.has(manifest)) {
      if (old.dirs.has(manifest)) throw new Error("Invalid deployment manifest");
      validateRuntime(target, old, true);
      old.legacy = true;
      for (const rel of [...old.files.keys(), ...old.dirs]) {
        if (!runtime.includes(rel.split("/")[0]) || (rel.includes("/") &&
            !/^(node_modules\/.+|src\/[^/]+\.mjs|rules\/AGENTS\.md|assets\/[^/]+\.(svg|png))$/i.test(rel))) {
          conflicts.push("unexpected entry: " + rel);
        }
      }
    } else {
      const parsed = readManifest(target);
      old.owned = parsed.files;
      for (const [rel, hash] of old.files) {
        if (rel === manifest) continue;
        if (!old.owned.has(rel)) conflicts.push("unmanaged: " + rel);
        else if (old.owned.get(rel) !== hash) conflicts.push("modified: " + rel);
      }
      if (!conflicts.length && old.files.has("plugin.json")) {
        const plugin = readJSON(path.join(target, "plugin.json"));
        if (plugin.name !== "agy-iris" || plugin.version !== parsed.version) {
          conflicts.push("manifest identity disagrees with plugin.json");
        }
      }
    }
    if (conflicts.length) throw new Error(conflicts.join("; "));
  } catch (err) {
    throw new Error("Refusing to replace " + target + ": " + err.message, { cause: err });
  }
  return old;
}

function backup(target, previous, old) {
  fs.cpSync(target, previous, {
    recursive: true, preserveTimestamps: true,
    filter(file) { regularNode(file); return true; },
  });
  verifyCopy(old, previous);
  verifyCopy(old, target);
}

// The old manifest alone cannot prove the exact previous tree: managed files
// may legitimately be missing, and a migrating v0.1.2 has no manifest at all.
function treeDigest(tree) {
  return sha(JSON.stringify([[...tree.dirs], [...tree.files]]));
}

function classifyInterrupted(target, old, planned, tx) {
  const live = snapshot(target);
  const allowedDirs = new Set(old.dirs);
  for (const rel of planned.keys()) {
    for (let dir = path.posix.dirname(rel); dir !== "."; dir = path.posix.dirname(dir)) allowedDirs.add(dir);
  }
  for (const dir of live.dirs) if (!allowedDirs.has(dir)) throw new Error("Unexpected directory: " + dir);
  for (const dir of old.dirs) if (!live.dirs.has(dir)) throw new Error("Missing directory: " + dir);
  let unchanged = live.dirs.size === old.dirs.size, complete = true;
  for (const rel of new Set([...live.files.keys(), ...old.files.keys(), ...planned.keys()])) {
    const current = live.files.get(rel);
    const before = current === old.files.get(rel);
    const after = current === planned.get(rel);
    if (!before && !after) throw new Error("Third-party change: " + rel);
    unchanged &&= before;
    complete &&= after;
  }
  if (complete && (!unchanged || tx.phase === "committed")) return "committed";
  if (tx.phase === "committed" || (tx.oldManifestDigest !== tx.newManifestDigest &&
      live.files.get(manifest) === tx.newManifestDigest && !complete)) {
    throw new Error("Third-party change after manifest commit");
  }
  return unchanged ? "unchanged" : "partial";
}

// Exclusive atomic creation briefly gives the transaction two names. A
// process that dies at linkSync leaves the same inode under the exact temp
// pattern. Allow that case for read-only diagnosis, never for runtime files.
function readTransaction(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile()) throw new Error("Expected a regular deployment transaction");
  if (stat.nlink !== 1n) {
    const parent = path.dirname(file);
    const prefix = "." + path.basename(file) + ".";
    const interrupted = stat.nlink === 2n && stat.ino !== 0n && fs.readdirSync(parent).some(name => {
      if (!name.startsWith(prefix) || !/^\d+\.[0-9a-f]{12}\.tmp$/.test(name.slice(prefix.length))) return false;
      const temp = fs.lstatSync(path.join(parent, name), { bigint: true });
      return temp.isFile() && temp.dev === stat.dev && temp.ino === stat.ino;
    });
    if (!interrupted) throw new Error("Unexpected deployment transaction link");
  }
  const text = fs.readFileSync(file, "utf8");
  const tx = JSON.parse(text);
  // Both journal formats are flat; duplicate keys must not change the mode or location.
  if (!tx || typeof tx !== "object" || Array.isArray(tx) ||
      [...text.matchAll(/"(?:\\.|[^"\\])*"\s*(:?)/g)].filter(m => m[1]).length !== Object.keys(tx).length) {
    throw new Error("Invalid deployment transaction fields");
  }
  return tx;
}

function transactionPaths(target, tx) {
  if (tx.canonicalTarget !== physicalKey(target) ||
      typeof tx.transactionId !== "string" || !/^[A-Za-z0-9]{6}$/.test(tx.transactionId)) {
    throw new Error("Invalid deployment transaction or target");
  }
  const parent = path.dirname(target);
  const tmp = path.join(parent, stagingPrefix + tx.transactionId);
  return { target, parent, tmp, previous: path.join(tmp, "previous"), next: path.join(tmp, "next") };
}

function checkPlan(tmp, digest) {
  const plan = path.join(tmp, manifest);
  if (!regularNode(plan).isFile() || sha(fs.readFileSync(plan)) !== digest) {
    throw new Error("Invalid saved deployment manifest");
  }
}

function validateAtomicRecord(tx) {
  const identities = [tx.parentIdentity, tx.stagingIdentity, tx.oldDirectoryIdentity, tx.newDirectoryIdentity];
  const digests = [tx.newManifestDigest, tx.oldTreeDigest, tx.newTreeDigest];
  const migration = Object.hasOwn(tx, "migrationBackupId");
  if (tx.oldManifestDigest !== null) digests.push(tx.oldManifestDigest);
  if (Object.keys(tx).length !== (migration ? 13 : 12) ||
      !["prepared", "previous-moved", "published", "cleanup"].includes(tx.phase) ||
      identities.some(id => typeof id !== "string" || !/^\d+:[1-9]\d*$/.test(id)) || new Set(identities).size !== 4 ||
      digests.some(hash => typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) ||
      (!migration && tx.oldManifestDigest === null && tx.oldTreeDigest !== treeDigest({ dirs: [], files: [] })) ||
      (migration && (tx.oldManifestDigest !== null || typeof tx.migrationBackupId !== "string" ||
        !/^[A-Za-z0-9]{6}$/.test(tx.migrationBackupId)))) {
    throw new Error("Invalid atomic deployment transaction");
  }
}

// A rename can be one step ahead of the durable phase. Directory identities,
// not matching file digests, distinguish a reinstall from an untouched target.
function atomicState({ parent, target, tmp, previous, next }, tx, allowPruned = false) {
  checkDirectory(parent, tx.parentIdentity);
  const cleanup = allowPruned && tx.phase === "cleanup";
  const staging = directoryIdentity(tmp);
  if (staging !== tx.stagingIdentity && !(cleanup && staging === null)) throw new Error("Invalid staging directory");
  if (staging) {
    for (const name of fs.readdirSync(tmp)) {
      if (![manifest, "next", "previous"].includes(name)) throw new Error("Unexpected staging entry: " + name);
    }
    if (!cleanup || lstat(path.join(tmp, manifest))) checkPlan(tmp, tx.newManifestDigest);
  }
  const live = directoryIdentity(target);
  const saved = staging && directoryIdentity(previous);
  const pending = staging && directoryIdentity(next);
  if (pending === tx.newDirectoryIdentity) {
    if (tx.phase === "prepared" && live === tx.oldDirectoryIdentity && !saved) return "unchanged";
    if (["prepared", "previous-moved"].includes(tx.phase) && !live && saved === tx.oldDirectoryIdentity) return "partial";
  } else if (!pending && live === tx.newDirectoryIdentity && tx.phase !== "prepared" &&
             (saved === tx.oldDirectoryIdentity || (cleanup && !saved))) return "committed";
  throw new Error("Conflicting atomic deployment directories or phase");
}

function verifyOld(dir, tx, cleaning = false) {
  const tree = snapshot(dir);
  const digest = tree.files.get(manifest) ?? null;
  if (treeDigest(tree) !== tx.oldTreeDigest || digest !== tx.oldManifestDigest) {
    // Recursive cleanup may already have removed the manifest or some files.
    // A surviving manifest must still be the old one and cover every file.
    if (!cleaning || (digest && digest !== tx.oldManifestDigest) || tree.dirs.has(manifest) ||
        (!digest && [...tree.files.keys()].some(rel => !runtimeFile(rel))) ||
        (!tx.migrationBackupId && !tx.oldManifestDigest)) throw new Error("Incomplete or changed backup: " + dir);
    if (digest) assessTarget(dir, tree);
    return false;
  }
  if (!!assessTarget(dir, tree)?.legacy !== !!tx.migrationBackupId) throw new Error("Invalid migration evidence");
  return true;
}

function verifyNew(dir, tx) {
  const tree = assessTarget(dir);
  if (!tree?.owned || tree.files.size !== tree.owned.size + 1 || tree.files.get(manifest) !== tx.newManifestDigest ||
      treeDigest(tree) !== tx.newTreeDigest) throw new Error("Incomplete or changed deployment: " + dir);
  return readJSON(path.join(dir, "plugin.json")).version;
}

function migrationBackup(parent, tx) {
  const root = path.resolve(parent, "..", ".agy-iris-backups");
  if (contains(parent, root) || !directoryIdentity(root)) throw new Error("Invalid migration backup location");
  const dir = path.join(root, "v0.1.2-" + tx.migrationBackupId);
  verifyOld(dir, tx);
  return dir;
}

function diagnoseAtomic(paths, tx, details) {
  validateAtomicRecord(tx);
  const { parent, target, tmp, previous, next } = paths;
  checkDirectory(parent, tx.parentIdentity);
  const permanent = tx.migrationBackupId && migrationBackup(parent, tx);
  details.phase = "conflict";
  const state = atomicState(paths, tx, true);
  const version = verifyNew(state === "committed" ? target : next, tx);
  let backupPath = permanent;
  if (state === "unchanged") verifyOld(target, tx);
  else if (lstat(previous) && verifyOld(previous, tx, tx.phase === "cleanup")) backupPath ??= previous;
  if (atomicState(paths, tx, true) !== state) throw new Error("Deployment changed during diagnosis");
  Object.assign(details, { phase: state, mode: "atomic", transactionId: tx.transactionId, stagingPath: tmp,
    version, published: state === "committed", ...(backupPath && { backupPath }) });
}

function diagnoseInPlace({ target, parent, tmp, previous }, tx, details) {
  if ((tx.mode !== undefined && tx.mode !== "in-place") ||
      !["applying", "committed"].includes(tx.phase) || typeof tx.backupPath !== "string") {
    throw new Error("Invalid in-place deployment transaction");
  }
  if (!regularNode(tmp).isDirectory()) throw new Error("Invalid staging directory");
  let saved = previous;
  if (physicalKey(tx.backupPath) !== physicalKey(saved)) {
    const name = path.basename(tx.backupPath);
    const root = path.resolve(parent, "..", ".agy-iris-backups");
    saved = path.join(root, name);
    if (contains(parent, root) || !/^v0\.1\.2-[A-Za-z0-9]{6}$/.test(name) ||
        physicalKey(tx.backupPath) !== physicalKey(saved) || !regularNode(root).isDirectory()) {
      throw new Error("Invalid migration backup location");
    }
  }
  const old = assessTarget(saved);
  if (!old || treeDigest(old) !== tx.backupDigest || (old.files.get(manifest) ?? null) !== tx.oldManifestDigest ||
      !!old.legacy !== (path.dirname(saved) !== tmp)) throw new Error("Invalid or incomplete transaction backup");
  Object.assign(details, { transactionId: tx.transactionId, stagingPath: tmp, backupPath: saved });
  checkPlan(tmp, tx.newManifestDigest);
  const planned = readManifest(tmp);
  planned.files.set(manifest, tx.newManifestDigest);
  details.phase = "conflict";
  details.phase = classifyInterrupted(target, old, planned.files, tx);
  details.published = details.phase === "committed";
  details.version = planned.version;
}

// Leftover evidence is never authorization to replay, restore or delete.
function reportInterrupted(target, transactionPath) {
  const details = { targetDir: target, transactionPath, phase: "invalid", recovery, retryable: false };
  let instruction;
  try {
    const tx = readTransaction(transactionPath);
    const paths = transactionPaths(target, tx);
    if (tx.mode === "atomic") diagnoseAtomic(paths, tx, details);
    else diagnoseInPlace(paths, tx, details);
    instruction = {
      unchanged: "No target changes. Verify and retire the stale transaction and staging offline before retrying.",
      partial: "Partial update. Restore the verified backup offline before retiring the transaction and retrying.",
      committed: "Manifest and files committed. Finish cleanup offline; do not repeat publication.",
    }[details.phase];
  } catch (err) {
    instruction = err.message + ". Refusing automatic recovery. Preserve all evidence for offline inspection.";
  }
  const message = `Interrupted deployment (${details.phase}): ${instruction} Transaction: ${transactionPath}` +
    (details.backupPath ? "; verified backup: " + details.backupPath : "");
  throw Object.assign(new Error(message), { ...details, details });
}

// A legacy deployment has no manifest. Keep its verified snapshot outside
// both the staging tree and the plugin search root, even on success.
function migrateBackup(target, old) {
  const parent = path.dirname(target);
  const root = path.resolve(parent, "..", ".agy-iris-backups");
  if (contains(parent, root)) throw new Error("No independent migration backup location");
  if (!lstat(root)) fs.mkdirSync(root);
  if (!regularNode(root).isDirectory()) throw new Error("Invalid backup directory: " + root);
  const saved = fs.mkdtempSync(path.join(root, "v0.1.2-"));
  backup(target, saved, old);
  return saved;
}

// The v0.1.2 copier included npm's generated installed-tree lock. Permit
// only that exact path and digest, never a wildcard over node_modules.
function authorizeLegacyLock(old, staged, saved) {
  const extras = [...old.files.keys()].filter(rel => !staged.files.has(rel));
  if (!extras.length) return;
  const rel = "node_modules/.package-lock.json";
  if (extras.length !== 1 || extras[0] !== rel || !saved) {
    throw new Error("No deletion authority for legacy files: " + extras.join(", "));
  }
  verifyCopy(old, saved);
  const lock = readJSON(path.join(saved, rel));
  if (lock?.name !== "agy-iris" || lock.version !== "0.1.2" || lock.lockfileVersion !== 3 ||
      lock.requires !== true || Object.keys(lock).some(key => !["name", "version", "lockfileVersion", "requires", "packages"].includes(key)) ||
      Object.keys(lock.packages ?? {}).length !== dependencies.length || !dependencies.every(dep => {
        const key = "node_modules/" + dep;
        const version = readJSON(path.join(saved, key, "package.json")).version;
        return lock.packages[key]?.version === version && !lock.packages[key].link;
      })) {
    throw new Error("Unrecognized legacy npm lock: " + rel);
  }
  old.owned = new Map([[rel, old.files.get(rel)]]);
}

function rollbackFailed(error, rollback, previous) {
  const message = "Update failed (" + error.message + "); rollback failed (" + rollback.message + "). Backup: " + previous;
  return Object.assign(new AggregateError([error, rollback], message), { backupPath: previous });
}

function checkTransaction(assertOwner, file, tx) {
  assertOwner();
  if (!regularNode(file).isFile() || !fs.readFileSync(file).equals(Buffer.from(JSON.stringify(tx)))) {
    throw new Error("Deployment transaction ownership changed");
  }
}

// Windows may keep the plugin root open as a process cwd. Publish individual
// files by same-volume rename and journal only mutations made by this attempt.
function syncInPlace(next, target, previous, old, staged, identity) {
  const changed = [];
  const createdDirs = [];
  function assertTarget() {
    const live = fs.lstatSync(target, { bigint: true });
    if (!live.isDirectory() || live.isSymbolicLink() || live.dev !== identity.dev || live.ino !== identity.ino ||
        physicalKey(fs.realpathSync.native(target)) !== physicalKey(target)) {
      throw new Error("Deployment root changed during in-place update: " + target);
    }
  }
  function liveFile(rel) {
    assertTarget();
    const parts = rel.split("/");
    const name = parts.pop();
    let dir = target;
    for (const part of parts) {
      dir = path.join(dir, part);
      if (!lstat(dir)) {
        fs.mkdirSync(dir);
        createdDirs.push(dir);
      }
      if (!regularNode(dir).isDirectory()) throw new Error("Expected directory: " + dir);
    }
    return path.join(dir, name);
  }
  function digest(file) {
    if (!lstat(file)) return;
    regularNode(file);
    return sha(fs.readFileSync(file));
  }
  function update(rel) {
    const live = liveFile(rel);
    const before = old.files.get(rel);
    const after = staged.files.get(rel);
    if (digest(live) !== before) throw new Error("Concurrent deployment change: " + rel);
    if (before === after) return;
    if (!after && old.owned?.get(rel) !== before) throw new Error("No deletion authority: " + rel);
    changed.push(rel);
    if (after) fs.renameSync(path.join(next, rel), live);
    else fs.rmSync(live);
  }
  try {
    for (const rel of staged.files.keys()) if (rel !== manifest) update(rel);
    for (const rel of old.files.keys()) if (!staged.files.has(rel)) update(rel);
    const actual = snapshot(target);
    actual.files.delete(manifest);
    if (actual.files.size !== staged.files.size - 1 ||
        [...actual.files].some(([rel, hash]) => staged.files.get(rel) !== hash)) {
      throw new Error("Unexpected files during in-place deployment");
    }
    update(manifest);
  } catch (error) {
    const failures = [];
    for (const rel of changed.reverse()) {
      try {
        const live = liveFile(rel);
        const current = digest(live);
        if (current === old.files.get(rel)) continue; // Never reopen an unchanged busy file.
        if (current !== staged.files.get(rel)) throw new Error("Concurrent change: " + rel);
        if (!old.files.has(rel)) {
          // A failed rename may have left the source intact and a third-party file here.
          if (!lstat(path.join(next, rel))) fs.unlinkSync(live);
        } else {
          const saved = path.join(previous, rel);
          const restore = path.join(next, ".restore-" + randomUUID());
          fs.cpSync(saved, restore, { preserveTimestamps: true });
          fs.renameSync(restore, live);
        }
      } catch (rollback) {
        failures.push(rollback);
      }
    }
    for (const dir of createdDirs.reverse()) {
      try {
        assertTarget();
        if (regularNode(dir).isDirectory() && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
      } catch (rollback) {
        failures.push(rollback);
      }
    }
    if (failures.length) throw rollbackFailed(error, failures[0], previous);
    throw error;
  }
}

function publishInPlace(tmp, target, old, staged, result, assertOwner, transactionPath) {
  const next = path.join(tmp, "next");
  const identity = fs.lstatSync(target, { bigint: true });
  if (!identity.isDirectory() || identity.isSymbolicLink()) throw new Error("Invalid in-place deployment root");
  const backupPath = result.backupPath ?? path.join(tmp, "previous");
  if (!result.backupPath) backup(target, backupPath, old);
  checkPlan(tmp, staged.files.get(manifest));
  const transactionId = path.basename(tmp).slice(stagingPrefix.length);
  const tx = {
    mode: "in-place", transactionId, canonicalTarget: physicalKey(target), backupPath,
    backupDigest: treeDigest(old), oldManifestDigest: old.files.get(manifest) ?? null,
    newManifestDigest: staged.files.get(manifest), phase: "applying",
  };
  const evidence = { transactionId, transactionPath, stagingPath: tmp, backupPath };
  function clearTransaction() {
    checkTransaction(assertOwner, transactionPath, tx);
    fs.unlinkSync(transactionPath);
    syncDirectory(path.dirname(transactionPath));
  }
  assertOwner();
  try {
    atomicWriteFile(transactionPath, JSON.stringify(tx), { durable: true, exclusive: true });
    checkTransaction(assertOwner, transactionPath, tx);
    syncInPlace(next, target, backupPath, old, staged, identity);
  } catch (err) {
    if (!err.backupPath && lstat(transactionPath)) {
      try {
        verifyCopy(old, target);
        clearTransaction();
      } catch (rollback) {
        err = rollbackFailed(err, rollback, backupPath);
      }
    }
    if (err.backupPath) Object.assign(err, evidence, { details: { ...evidence, recovery } });
    throw err;
  }
  result.mode = "in-place";
  // Publication succeeded. No error beyond this line may trigger rollback
  // or ordinary staging cleanup that would discard outstanding evidence.
  try {
    checkTransaction(assertOwner, transactionPath, tx);
    tx.phase = "committed";
    atomicWriteFile(transactionPath, JSON.stringify(tx), { durable: true });
    clearTransaction();
  } catch (err) {
    incomplete(result, { ...evidence, cleanupError: "Transaction cleanup failed: " + err.message });
  }
  return result;
}

const removeStaging = dir => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });

function publishAtomic(tx, target, result, assertOwner, transactionPath, verifyDestination) {
  validateAtomicRecord(tx);
  const paths = transactionPaths(target, tx);
  const { parent, tmp, next, previous } = paths;
  const evidence = { transactionId: tx.transactionId, transactionPath, stagingPath: tmp };
  function guard(expected, allowPruned = false) {
    checkTransaction(assertOwner, transactionPath, tx);
    const state = atomicState(paths, tx, allowPruned);
    if (expected && state !== expected) throw new Error("Unexpected deployment state: " + state);
    return state;
  }
  function advance(phase, state) {
    guard(state);
    const updated = { ...tx, phase };
    try {
      atomicWriteFile(transactionPath, JSON.stringify(updated), { durable: true });
    } catch (err) {
      // A directory sync can fail *after* the journal replacement took effect.
      // Only accept the exact bytes of one of this run's two adjacent states.
      try {
        checkTransaction(assertOwner, transactionPath, updated);
        tx = updated;
      } catch { /* The rollback guard checks the original bytes. */ }
      throw err;
    }
    tx = updated;
  }
  function syncMove() {
    syncDirectory(parent);
    syncDirectory(tmp);
  }
  function retire(state) {
    guard(state, state === "committed");
    fs.unlinkSync(transactionPath);
    syncDirectory(parent);
  }
  function verifyPublished() {
    guard("committed");
    verifyNew(target, tx);
    verifyOld(previous, tx);
    if (tx.migrationBackupId) migrationBackup(parent, tx);
  }
  function recordBackup() {
    try {
      checkDirectory(parent, tx.parentIdentity);
      if (tx.migrationBackupId) evidence.backupPath = migrationBackup(parent, tx);
      else if (directoryIdentity(tmp) === tx.stagingIdentity && lstat(previous)) {
        checkDirectory(previous, tx.oldDirectoryIdentity);
        verifyOld(previous, tx);
        evidence.backupPath = previous;
      }
    } catch (err) {
      delete result.backupPath;
      evidence.backupError = err.message;
    }
  }

  assertOwner();
  if (atomicState(paths, tx) !== "unchanged") throw new Error("Unexpected initial deployment state");
  atomicWriteFile(transactionPath, JSON.stringify(tx), { durable: true, exclusive: true });
  let busy = false, publishing = false, published = false;
  try {
    guard("unchanged");
    verifyOld(target, tx);
    verifyNew(next, tx);
    verifyDestination();
    guard("unchanged");
    try {
      fs.renameSync(target, previous);
    } catch (err) {
      // No journal I/O or second rename can qualify for the Windows fallback.
      busy = err.code === "EBUSY" || err.code === "EPERM";
      throw err;
    }
    syncMove();
    advance("previous-moved", "partial");
    guard("partial");
    verifyOld(previous, tx);
    verifyNew(next, tx);
    verifyDestination();
    guard("partial");
    publishing = true;
    fs.renameSync(next, target);
    published = true;
    syncMove();
    advance("published", "committed");
    verifyPublished();
    advance("cleanup", "committed");
    verifyPublished();
    guard("committed");
    removeStaging(tmp);
    syncDirectory(parent);
    checkDirectory(tmp, null);
    verifyNew(target, tx);
    retire("committed");
    return result;
  } catch (error) {
    // An exception from rename itself does not prove that it had no effect.
    if (publishing && !published) {
      try { published = directoryIdentity(target) === tx.newDirectoryIdentity; }
      catch { /* An unknown occupant must never be overwritten. */ }
    }
    if (published) {
      recordBackup();
      return incomplete(result, { ...evidence, cleanupError: error.message });
    }

    try {
      const state = guard();
      if (state === "partial") {
        // Roll the journal back first so either side of the restore is
        // diagnosable even if the installer dies a second time.
        busy = false;
        verifyOld(previous, tx);
        if (tx.phase !== "prepared") {
          advance("prepared", "partial");
          guard("partial");
          verifyOld(previous, tx);
        }
        guard("partial");
        fs.renameSync(previous, target);
        syncMove();
      }
      guard("unchanged");
      verifyOld(target, tx);
      verifyNew(next, tx);
      retire("unchanged");
      if (busy) {
        assertOwner();
        verifyDestination();
        if (lstat(transactionPath) || atomicState(paths, tx) !== "unchanged") throw new Error("Unsafe in-place fallback");
        verifyOld(target, tx);
        return null; // Only a clean, verified, no-move failure may switch modes.
      }
    } catch (rollback) {
      recordBackup();
      const failure = new AggregateError([error, rollback],
        "Update failed (" + error.message + "); rollback failed (" + rollback.message + ")");
      const details = { ...evidence, mode: "atomic", recovery, retryable: false };
      throw Object.assign(failure, details, { details });
    }
    throw error;
  }
}

function publish(context, verifyDestination) {
  const { tmp, target, assertOwner, transactionPath, parentIdentity, stagingIdentity, newDirectoryIdentity } = context;
  const next = path.join(tmp, "next");
  const staged = snapshot(next);
  const version = validateRuntime(next, staged);
  const oldDirectoryIdentity = directoryIdentity(target);
  const old = assessTarget(target);
  const smoke = path.join(tmp, "smoke");
  fs.mkdirSync(smoke);
  smokeTest(next, smoke, version);
  assertOwner();
  checkDirectory(tmp, stagingIdentity);
  checkDirectory(next, newDirectoryIdentity);
  removeStaging(smoke);
  verifyDestination();
  checkDirectory(target, oldDirectoryIdentity);
  const result = { published: true, target, targetDir: target, version, mode: "atomic", cleanupCompleted: true };
  if (old) {
    result.previousDigest = treeDigest(old);
    verifyCopy(old, target);
    if (old.legacy) result.backupPath = migrateBackup(target, old);
  }
  const content = JSON.stringify({
    schemaVersion: 1, plugin: "agy-iris", version, files: Object.fromEntries(staged.files),
  }, null, 2) + "\n";
  fs.writeFileSync(path.join(next, manifest), content, { flag: "wx" });
  staged.files.set(manifest, sha(content));
  // treeDigest preserves insertion order. Only a fresh walk after writing
  // the manifest has the same ordering as the eventual published directory.
  const installed = verifyCopy(staged, next);
  assertOwner();
  if (!old) {
    checkDirectory(next, newDirectoryIdentity);
    checkDirectory(target, null);
    if (lstat(transactionPath)) reportInterrupted(target, transactionPath);
    try {
      fs.renameSync(next, target);
      syncDirectory(path.dirname(target));
    } catch (err) {
      if (directoryIdentity(target) !== newDirectoryIdentity) throw err;
      return incomplete(result, { cleanupError: err.message });
    }
    return result;
  }

  // This copy stays in staging even after next/ becomes the new target.
  atomicWriteFile(path.join(tmp, manifest), content, { durable: true });
  const tx = {
    mode: "atomic", transactionId: path.basename(tmp).slice(stagingPrefix.length),
    canonicalTarget: physicalKey(target), phase: "prepared",
    parentIdentity, stagingIdentity, oldDirectoryIdentity, newDirectoryIdentity,
    oldManifestDigest: old.files.get(manifest) ?? null, newManifestDigest: staged.files.get(manifest),
    oldTreeDigest: result.previousDigest, newTreeDigest: treeDigest(installed),
    ...(result.backupPath && { migrationBackupId: path.basename(result.backupPath).slice("v0.1.2-".length) }),
  };
  const atomic = publishAtomic(tx, target, result, assertOwner, transactionPath, verifyDestination);
  if (atomic) return atomic;
  if (old.legacy) authorizeLegacyLock(old, staged, result.backupPath);
  return publishInPlace(tmp, target, old, staged, result, assertOwner, transactionPath);
}

export function deployRuntime(sourceDir, targetDir, vaultDir, env = process.env) {
  if (!targetDir?.trim()) throw new Error("A target directory is required");
  const source = fs.realpathSync.native(sourceDir);
  const requested = path.resolve(targetDir);
  const target = destination(source, requested, { vaultDir, env });
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  return withDeployLock(target, (assertOwner, transactionPath, parentIdentity) => {
    const tmp = fs.mkdtempSync(path.join(parent, stagingPrefix));
    const stagingIdentity = directoryIdentity(tmp);
    let result, failure;
    try {
      const next = path.join(tmp, "next");
      fs.mkdirSync(next);
      const newDirectoryIdentity = directoryIdentity(next);
      stageRuntime(source, next);
      result = publish({ tmp, target, assertOwner, transactionPath, parentIdentity, stagingIdentity, newDirectoryIdentity }, () => {
        // Staging includes subprocesses. Recheck the live preferences and
        // target aliases at publication, not just at the original preflight.
        const current = destination(source, requested, { vaultDir, env });
        if (physicalKey(current) !== physicalKey(target)) throw new Error("Deployment target changed during staging");
      });
    } catch (err) {
      failure = err;
    }
    // Even a throwing exclusive creation can leave a durable transaction.
    // Do not sweep its evidence, or a substituted staging directory.
    const replaced = result?.mode === "atomic" && result.previousDigest !== undefined;
    if (!failure?.transactionPath && !result?.transactionPath && !replaced) {
      try {
        assertOwner();
        checkDirectory(tmp, stagingIdentity);
        if (lstat(transactionPath)) {
          const details = { transactionPath, stagingPath: tmp, recovery, retryable: false };
          if (failure) Object.assign(failure, details, { details });
          throw new Error("Outstanding transaction: " + transactionPath);
        }
        removeStaging(tmp);
      } catch (err) {
        if (failure) failure.message += "; staging cleanup failed: " + err.message;
        else {
          incomplete(result, { stagingPath: tmp, cleanupError: "Staging cleanup failed: " + err.message });
          const saved = path.join(tmp, "previous");
          if (!result.backupPath && fs.existsSync(saved)) {
            // A recursive cleanup may have already removed part of previous/.
            try {
              if (treeDigest(snapshot(saved)) !== result.previousDigest) throw new Error("Incomplete staging backup");
              result.backupPath = saved;
            } catch (check) { result.backupError = check.message; }
          }
        }
      }
    }
    if (failure) throw failure;
    delete result.previousDigest;
    return result;
  });
}

// Keep argument handling and receipts independently testable on isolated targets.
export function runDeployment(args, env = process.env, output = console) {
  try {
    if (args.length && (args.length !== 2 || args[0] !== "--target" || !args[1].trim() || args[1].startsWith("--"))) {
      throw new Error("Usage: node scripts/install.mjs [--target <dir>]");
    }
    const source = fileURLToPath(new URL("../", import.meta.url));
    const requested = args[1] ?? path.join(os.homedir(), ".gemini", "config", "plugins", "agy-iris");
    const result = deployRuntime(source, requested, undefined, env);
    if (!result.cleanupCompleted || !result.lockReleased) {
      output.log(JSON.stringify(result));
      return 1;
    }
    output.log(`Installed agy-iris (${result.mode}) at ${result.target}`);
    if (result.backupPath) output.log(`Retained v0.1.2 migration backupPath: ${result.backupPath}`);
    return 0;
  } catch (err) {
    output.error(err.details ? JSON.stringify({ error: err.message, ...err.details }) : `agy-iris install: ${err.message}`);
    return 1;
  }
}
