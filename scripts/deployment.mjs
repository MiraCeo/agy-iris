import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { atomicWriteFile, syncDirectory } from "../src/shared.mjs";

const runtime = ["package.json", "plugin.json", "mcp_config.json", "rules", "assets", "src", "node_modules"];
const modules = ["cli", "headers", "imaging", "mcp-entry", "mcp-server", "shared", "vault"];
const tools = ["iris_crop", "iris_index", "iris_inspect", "iris_note", "iris_overview"];
const excluded = new Set([".git", "test", "docs", "scripts"]);
const manifest = ".agy-iris-manifest.json";
const stagingPrefix = ".agy-iris-staging-";
const recovery = "offline-deployment-recovery";
const sha = data => createHash("sha256").update(data).digest("hex");
const lstat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const readJSON = file => JSON.parse(fs.readFileSync(file, "utf8"));
const physicalKey = file => process.platform === "win32" ? file.toLowerCase() : file;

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
  return path.resolve(fs.realpathSync(ancestor), path.relative(ancestor, requested));
}

function destination(source, requested, vaultDir) {
  if (lstat(requested)?.isSymbolicLink()) throw new Error("Refusing a symlink or junction target");
  const target = canonical(requested);
  if (contains(source, target) || contains(target, source) || path.dirname(target) === target) {
    throw new Error("Target must be a dedicated plugin directory outside the source tree");
  }
  if (vaultDir) {
    const vault = path.resolve(vaultDir);
    const physical = canonical(vault);
    if (contains(requested, vault) || contains(target, physical) || contains(physical, target)) {
      throw new Error("Refusing to install over AGY_IRIS_VAULT");
    }
  }
  return target;
}

function incomplete(result, details) {
  return Object.assign(result, { cleanupCompleted: false, recovery, retryable: false }, details);
}

function withDeployLock(target, deploy) {
  const prefix = path.join(path.dirname(target), ".agy-iris-deploy-" + sha(physicalKey(target)));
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
  function assertOwner() {
    if (!lstat(lock)?.isDirectory() || !lstat(marker)?.isFile() || fs.readFileSync(marker, "utf8") !== owner) {
      throw new Error("Deployment lock ownership changed: " + lock);
    }
  }
  let result, failure;
  try {
    fs.writeFileSync(marker, owner, { flag: "wx" });
    if (lstat(transactionPath)) reportInterrupted(target, transactionPath);
    result = deploy(assertOwner, transactionPath);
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
      if (["blobs", "notes", "crops", ".pending"].includes(lower) || lower.endsWith(".lock")) {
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
  for (const mod of modules) {
    const file = required("src/" + mod + ".mjs");
    if (!lstat(file).size) throw new Error("Empty runtime module: " + file);
  }
  required("rules/AGENTS.md");
  required(plugin.logo);
  const config = readJSON(required("mcp_config.json")).mcpServers;
  const iris = config?.iris;
  if (Object.keys(config ?? {}).length !== 1 || iris?.command !== "node" ||
      !Array.isArray(iris.args) || iris.args.length !== 1 || iris.args[0] !== "${PLUGIN_ROOT}/src/mcp-entry.mjs" ||
      Object.keys(iris.tools ?? {}).length !== tools.length || Object.keys(iris.tools).sort().join() !== tools.join()) {
    throw new Error("Invalid MCP configuration or entrypoint");
  }
  if (Object.keys(pkg.dependencies ?? {}).length !== 2 || !pkg.dependencies["jpeg-js"] || !pkg.dependencies.pngjs ||
      (!legacy && pkg.dependencies["jpeg-js"] !== "0.4.4")) {
    throw new Error("Invalid runtime dependencies");
  }
  const require = createRequire(required("src/imaging.mjs"));
  for (const name of Object.keys(pkg.dependencies)) {
    const base = "node_modules/" + name + "/";
    const dep = readJSON(required(base + "package.json"));
    const main = required(base + safePath(dep.main?.replace(/^\.\//, "")));
    // No fallback to an ancestor install or an alternate ESM conditional export.
    if (dep.name !== name || dep.exports !== undefined || require.resolve(name) !== main ||
        (name === "jpeg-js" && dep.version !== "0.4.4")) {
      throw new Error("Invalid staged dependency: " + name);
    }
  }
  return pkg.version;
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
  const requests = [
    { id: 1, method: "initialize", params: {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "install", version },
    } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
  ];
  const replies = run(["src/mcp-entry.mjs"], requests.map(r => JSON.stringify({ jsonrpc: "2.0", ...r }) + "\n").join(""))
    .split(/\r?\n/).map(line => JSON.parse(line));
  const info = replies[0]?.result?.serverInfo;
  const entries = replies[1]?.result?.tools;
  if (replies.length !== 2 || replies.some((r, i) => r.jsonrpc !== "2.0" || r.id !== i + 1 || r.error) ||
      info?.name !== "agy-iris" || info.version !== version || !Array.isArray(entries) ||
      replies[0].result.protocolVersion !== "2025-03-26" || entries.length !== tools.length ||
      entries.map(t => t.name).sort().join() !== tools.join()) {
    throw new Error("Invalid staging MCP initialization or tools/list");
  }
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
    const parts = safePath(rel).split("/");
    const top = parts[0];
    if (!runtime.includes(top) || top.endsWith(".json") !== (parts.length === 1) ||
        typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error("Invalid deployment manifest entry: " + rel);
    }
    let prefix = "";
    for (const part of parts) {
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

function assessTarget(target) {
  if (!lstat(target)) return null;
  const old = snapshot(target);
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
  return readJSON(file);
}

// A leftover transaction is diagnostic evidence, NOT authorization to write
// or delete anything. Reconstruct both allowed locations independently of
// supplied paths; never read an arbitrary backup path from a JSON document.
function reportInterrupted(target, transactionPath) {
  const details = { targetDir: target, transactionPath, phase: "invalid", recovery, retryable: false };
  let instruction;
  try {
    const tx = readTransaction(transactionPath);
    if (tx?.canonicalTarget !== physicalKey(target) || !["applying", "committed"].includes(tx.phase) ||
        typeof tx.transactionId !== "string" || !/^[A-Za-z0-9]{6}$/.test(tx.transactionId) ||
        typeof tx.backupPath !== "string") throw new Error("Invalid deployment transaction or target");
    const parent = path.dirname(target);
    const tmp = path.join(parent, stagingPrefix + tx.transactionId);
    if (!regularNode(tmp).isDirectory()) throw new Error("Invalid staging directory");
    let saved = path.join(tmp, "previous");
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
    const plan = path.join(tmp, manifest);
    if (!regularNode(plan).isFile() || sha(fs.readFileSync(plan)) !== tx.newManifestDigest) {
      throw new Error("Invalid saved deployment manifest");
    }
    const planned = readManifest(tmp);
    planned.files.set(manifest, tx.newManifestDigest);
    details.phase = "conflict";
    details.phase = classifyInterrupted(target, old, planned.files, tx);
    details.published = details.phase === "committed";
    details.version = planned.version;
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

// A legacy deployment has no deletion authority. Keep its verified snapshot
// outside both the staging tree and the plugin search root, even on success.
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

function rollbackFailed(error, rollback, previous) {
  const message = "Update failed (" + error.message + "); rollback failed (" + rollback.message + "). Backup: " + previous;
  return Object.assign(new AggregateError([error, rollback], message), { backupPath: previous });
}

function restorePrevious(previous, target, error) {
  try {
    if (lstat(target)) throw new Error("Cannot restore over an occupied target: " + target);
    fs.renameSync(previous, target);
  } catch (rollback) {
    throw rollbackFailed(error, rollback, previous);
  }
  throw error;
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
  // Keep a separate planned manifest: the one under next/ moves into the
  // target last. Diagnosis must not depend on today's checkout or file set.
  const plan = fs.readFileSync(path.join(next, manifest));
  if (sha(plan) !== staged.files.get(manifest)) throw new Error("Staged manifest changed");
  atomicWriteFile(path.join(tmp, manifest), plan, { durable: true });
  const transactionId = path.basename(tmp).slice(stagingPrefix.length);
  const tx = {
    transactionId, canonicalTarget: physicalKey(target), backupPath,
    backupDigest: treeDigest(old), oldManifestDigest: old.files.get(manifest) ?? null,
    newManifestDigest: staged.files.get(manifest), phase: "applying",
  };
  const evidence = { transactionId, transactionPath, stagingPath: tmp, backupPath };
  function checkTransaction() {
    assertOwner();
    if (!regularNode(transactionPath).isFile() ||
        fs.readFileSync(transactionPath, "utf8") !== JSON.stringify(tx)) {
      throw new Error("Deployment transaction ownership changed");
    }
  }
  function clearTransaction() {
    checkTransaction();
    fs.unlinkSync(transactionPath);
    syncDirectory(path.dirname(transactionPath));
  }
  assertOwner();
  try {
    atomicWriteFile(transactionPath, JSON.stringify(tx), { durable: true, exclusive: true });
    checkTransaction();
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
    checkTransaction();
    tx.phase = "committed";
    atomicWriteFile(transactionPath, JSON.stringify(tx), { durable: true });
    clearTransaction();
  } catch (err) {
    incomplete(result, { ...evidence, cleanupError: "Transaction cleanup failed: " + err.message });
  }
  return result;
}

function publish(tmp, target, assertOwner, transactionPath) {
  const next = path.join(tmp, "next");
  const previous = path.join(tmp, "previous");
  const staged = snapshot(next);
  const version = validateRuntime(next, staged);
  const old = assessTarget(target);
  smokeTest(next, tmp, version);
  const content = JSON.stringify({
    schemaVersion: 1, plugin: "agy-iris", version, files: Object.fromEntries(staged.files),
  }, null, 2) + "\n";
  fs.writeFileSync(path.join(next, manifest), content, { flag: "wx" });
  staged.files.set(manifest, sha(content));
  verifyCopy(staged, next);
  assertOwner();
  const result = { published: true, target, targetDir: target, version, mode: "atomic", cleanupCompleted: true };
  if (old) {
    result.previousDigest = treeDigest(old);
    verifyCopy(old, target);
    if (old.legacy) result.backupPath = migrateBackup(target, old);
    assertOwner();
    try {
      fs.renameSync(target, previous);
    } catch (err) {
      if (lstat(previous)) restorePrevious(previous, target, err);
      if (err.code !== "EBUSY" && err.code !== "EPERM") throw err;
      if (old.legacy) {
        const extras = [...old.files.keys()].filter(rel => !staged.files.has(rel));
        if (extras.length) throw new Error("No deletion authority for legacy files: " + extras.join(", "));
      }
      return publishInPlace(tmp, target, old, staged, result, assertOwner, transactionPath);
    }
  }
  try {
    if (old) verifyCopy(old, previous);
    if (lstat(target)) throw new Error("Target appeared during deployment: " + target);
    assertOwner();
    fs.renameSync(next, target);
  } catch (error) {
    if (old) restorePrevious(previous, target, error);
    throw error;
  }
  return result;
}

// Explicit paths only. CLI defaults and environment handling belong to the entrypoint.
export function deployRuntime(sourceDir, targetDir, vaultDir) {
  if (!targetDir?.trim()) throw new Error("A target directory is required");
  const source = fs.realpathSync(sourceDir);
  const target = destination(source, path.resolve(targetDir), vaultDir);
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  return withDeployLock(target, (assertOwner, transactionPath) => {
    const tmp = fs.mkdtempSync(path.join(parent, stagingPrefix));
    let result, failure;
    try {
      const next = path.join(tmp, "next");
      fs.mkdirSync(next);
      for (const name of runtime) {
        fs.cpSync(path.join(source, name), path.join(next, name), {
          recursive: true,
          filter(src) {
            if (excluded.has(path.basename(src))) return false;
            regularNode(src);
            return true;
          },
        });
      }
      result = publish(tmp, target, assertOwner, transactionPath);
    } catch (err) {
      failure = err;
    }
    if (!failure?.transactionPath && !result?.transactionPath) {
      const cleanup = failure?.backupPath && contains(tmp, failure.backupPath) ? path.join(tmp, "next") : tmp;
      try {
        fs.rmSync(cleanup, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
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
