import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deployRuntime, runDeployment } from "../scripts/deployment.mjs";
import { hasHistoricalObject } from "./fixtures/historical-deployment.mjs";
import { upgradeCases } from "./upgrade-vault.mjs";
import { runNode } from "./run-node.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = ".agy-iris-manifest.json";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const readJSON = file => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJSON = (file, data) => fs.writeFileSync(file, JSON.stringify(data));

// Model a previous release which shipped the indicated files.
function previousRelease(target, changes) {
  const control = path.join(target, manifest);
  const data = readJSON(control);
  for (const [rel, bytes] of Object.entries(changes)) {
    fs.writeFileSync(path.join(target, rel), bytes);
    data.files[rel] = digest(bytes);
  }
  writeJSON(control, data);
}

function temp(t) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-install-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return tmp;
}

// Compare the entire directory tree, including empty directories and binary data.
function snapshot(dir) {
  return Object.fromEntries(fs.readdirSync(dir, { withFileTypes: true }).map(entry => {
    const file = path.join(dir, entry.name);
    return [entry.name, entry.isDirectory() ? snapshot(file) : createHash("sha256").update(fs.readFileSync(file)).digest("hex")];
  }));
}

function transactionPath(target) {
  const key = process.platform === "win32" ? target.toLowerCase() : target;
  return path.join(path.dirname(target), ".agy-iris-deploy-" + digest(key) + ".tx.json");
}

test("install CLI validates arguments and vault environment before deploying to --target", t => {
  const tmp = temp(t);
  const target = path.join(tmp, "临时 插件");
  const config = path.join(tmp, "config", "config.json");
  let log;
  function invoke(vault, ...extra) {
    log = "";
    const write = line => { log += line; };
    return runDeployment(["--target", target, ...extra],
      { AGY_IRIS_VAULT: vault, AGY_IRIS_CONFIG: config }, { log: write, error: write });
  }
  const vault = path.join(tmp, "vault");
  assert.equal(invoke(vault, "--unknown"), 1);
  assert.match(log, /Usage:/);
  assert.equal(invoke(path.join(target, "archive")), 1);
  assert.match(log, /AGY_IRIS_VAULT/);
  assert.equal(fs.existsSync(target), false);
  assert.equal(invoke(vault), 0, log);
  assert.match(log, /Installed agy-iris/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, "plugin.json"), "utf8")).name, "agy-iris");
  assert.equal(fs.existsSync(vault), false);
  assert.equal(fs.existsSync(path.dirname(config)), false);
});

test("deploy refuses config and persisted vault overlap before creating parents, even under an override", t => {
  const tmp = fs.realpathSync(temp(t));
  const prefs = path.join(tmp, "prefs");
  const config = path.join(prefs, "config.json");
  const archive = path.join(tmp, "archive", "nested");
  const env = { AGY_IRIS_CONFIG: config };
  fs.mkdirSync(prefs);
  const saved = { schemaVersion: 1, revision: 9, vaultDir: archive, locale: "zh", hoverDwellMs: 0 };
  writeJSON(config, saved);
  const alias = path.join(tmp, "alias");
  fs.symlinkSync(prefs, alias, "junction");
  for (const target of [prefs, path.join(prefs, "child"), path.join(alias, "child")]) {
    assert.throws(() => deployRuntime(root, target, undefined, env), /AGY_IRIS_CONFIG/);
  }
  for (const override of [undefined, path.join(tmp, "override")]) {
    for (const target of [path.dirname(archive), archive, path.join(archive, "plugin")]) {
      assert.throws(() => deployRuntime(root, target, override, env), /vault/i);
    }
  }
  assert.deepEqual(readJSON(config), saved);
  assert.deepEqual(fs.readdirSync(prefs), ["config.json"]);
  assert.equal(fs.existsSync(path.dirname(archive)), false);
  fs.writeFileSync(config, "{");
  assert.throws(() => deployRuntime(root, path.join(tmp, "target"), undefined, env), { code: "CONFIG_INVALID" });
  assert.equal(fs.readFileSync(config, "utf8"), "{");
});

test("an empty deployment target selected as a vault while staging is never replaced", t => {
  const tmp = fs.realpathSync(temp(t));
  const target = path.join(tmp, "plugin");
  const config = path.join(tmp, "prefs", "config.json");
  fs.mkdirSync(path.dirname(config));
  fs.mkdirSync(target);
  const prefs = { schemaVersion: 1, revision: 1, vaultDir: path.join(tmp, "vault"), locale: "en", hoverDwellMs: 400 };
  writeJSON(config, prefs);
  const copy = fs.copyFileSync;
  t.mock.method(fs, "copyFileSync", (from, to, flags) => {
    if (path.basename(from) === "config.mjs") writeJSON(config, { ...prefs, revision: 2, vaultDir: target });
    copy(from, to, flags);
  });
  assert.throws(() => deployRuntime(root, target, undefined, { AGY_IRIS_CONFIG: config }), /vault/i);
  assert.deepEqual(fs.readdirSync(target), []);
  assert.equal(readJSON(config).vaultDir, target);
});

test("install stages only runtime files and replaces an earlier deployment", async (t) => {
  const tmp = temp(t);
  const target = path.join(tmp, "plugins", "图像 资料库");
  deployRuntime(root, target);
  previousRelease(target, { "src/stale.mjs": "obsolete" });
  deployRuntime(root, target);
  assert.deepEqual(fs.readdirSync(target).sort(),
    [manifest, "assets", "mcp_config.json", "node_modules", "package.json", "plugin.json", "rules", "src"]);
  assert.equal(fs.existsSync(path.join(target, "src", "stale.mjs")), false);
  const plugin = JSON.parse(fs.readFileSync(path.join(target, "plugin.json"), "utf8"));
  assert.ok(fs.existsSync(path.join(target, plugin.logo)));
  const help = await runNode(tmp, [path.join(target, "src", "cli.mjs"), "--help"], undefined,
    { ...process.env, AGY_IRIS_VAULT: path.join(tmp, "test-vault") });
  assert.ok(help.includes(plugin.version));
});

test("only replacement journals both directory moves; staging is removed before the cleanup record", t => {
  const tmp = temp(t);
  const target = path.join(tmp, "plugin");
  const tx = transactionPath(target);
  const events = [];
  const { renameSync, linkSync, unlinkSync } = fs;
  t.mock.method(fs, "linkSync", (from, to) => {
    linkSync(from, to);
    if (to === tx) events.push("exclusive:" + readJSON(tx).phase);
  });
  t.mock.method(fs, "renameSync", (from, to) => {
    if (from === target || to === target) events.push(path.basename(from) + "→" + path.basename(to));
    renameSync(from, to);
    if (to === tx) events.push(readJSON(tx).phase);
  });
  t.mock.method(fs, "unlinkSync", file => {
    if (file === tx) {
      const record = readJSON(file);
      assert.equal(record.phase, "cleanup");
      assert.equal(fs.existsSync(path.join(tmp, ".agy-iris-staging-" + record.transactionId)), false);
      events.push("unlink");
    }
    unlinkSync(file);
  });
  assert.equal(deployRuntime(root, target).mode, "atomic");
  assert.deepEqual(events, ["next→plugin"]);
  events.length = 0;
  assert.equal(deployRuntime(root, target).cleanupCompleted, true);
  assert.deepEqual(events, ["exclusive:prepared", "plugin→previous", "previous-moved", "next→plugin",
    "published", "cleanup", "unlink"]);
  assert.deepEqual(fs.readdirSync(tmp), ["plugin"]);
});

for (const failure of ["backup", "manifest", "copy", "delete"]) {
  test(`in-place install rolls back a ${failure} failure and cleans up after retry`, t => {
    const tmp = fs.realpathSync(temp(t));
    const target = path.join(tmp, "plugin");
    const modules = path.join(target, "node_modules");
    const stale = path.join(target, "src", "stale.mjs");
    deployRuntime(root, target);
    fs.mkdirSync(path.join(modules, "jpeg-js", "empty"), { recursive: true });
    previousRelease(target, {
      "package.json": "{}",
      "node_modules/jpeg-js/index.js": Buffer.from([0, 255, 42]),
      "src/stale.mjs": "obsolete",
    });
    fs.unlinkSync(path.join(target, "src", "cli.mjs"));
    fs.rmSync(path.join(target, "assets"), { recursive: true });
    const before = snapshot(target);
    const { renameSync, cpSync, rmSync } = fs;
    t.mock.method(fs, "renameSync", (src, dest) => {
      if (src === target) {
        assert.equal(readJSON(transactionPath(target)).phase, "prepared");
        throw Object.assign(new Error("directory busy"), { code: failure === "delete" ? "EPERM" : "EBUSY" });
      }
      renameSync(src, dest);
      if (failure === "manifest" && dest === path.join(target, manifest)) failOnce();
      if (failure === "copy" && dest === path.join(target, "src", "cli.mjs")) failOnce();
    });
    let injected = false;
    function failOnce() {
      if (injected) return;
      injected = true;
      if (failure === "backup") assert.deepEqual(snapshot(target), before);
      else if (failure === "manifest") assert.notEqual(fs.readFileSync(path.join(target, "package.json"), "utf8"), "{}");
      else assert.ok(fs.existsSync(path.join(target, "src", "cli.mjs"))); // real partial update
      throw Object.assign(new Error("injected failure"), { code: "EIO" });
    }
    t.mock.method(fs, "cpSync", (src, dest, opts) => {
      if (src === target) assert.equal(fs.existsSync(transactionPath(target)), false, "retire atomic tx before fallback");
      if (failure === "backup" && src === target) failOnce();
      cpSync(src, dest, opts);
    });
    t.mock.method(fs, "rmSync", (file, opts) => {
      rmSync(file, opts);
      if (failure === "delete" && file === stale) failOnce();
    });
    assert.throws(() => deployRuntime(root, target), /injected failure/);
    assert.ok(injected);
    assert.deepEqual(snapshot(target), before);
    assert.deepEqual(fs.readdirSync(tmp), ["plugin"]);
    assert.equal(deployRuntime(root, target).mode, "in-place");
    assert.deepEqual(fs.readdirSync(tmp), ["plugin"]);
    assert.equal(fs.existsSync(stale), false);
    assert.deepEqual(fs.readFileSync(path.join(target, "plugin.json")), fs.readFileSync(path.join(root, "plugin.json")));
  });
}

for (const fault of ["create journal", "retire journal", "changed journal", "changed directory"]) {
  test(`EPERM/EBUSY cannot trigger in-place fallback with ${fault}`, t => {
    const tmp = temp(t);
    const target = path.join(tmp, "plugin");
    const tx = transactionPath(target);
    deployRuntime(root, target);
    previousRelease(target, { "src/old.mjs": "must remain" });
    const before = snapshot(target);
    const { renameSync, linkSync, unlinkSync, cpSync } = fs;
    const fail = code => { throw Object.assign(new Error(fault), { code }); };
    let attemptedMove = false, attemptedFallback = false;
    t.mock.method(fs, "linkSync", (from, to) => {
      if (to === tx && fault === "create journal") fail("EPERM");
      linkSync(from, to);
    });
    t.mock.method(fs, "unlinkSync", file => {
      if (file === tx && fault === "retire journal") fail("EPERM");
      unlinkSync(file);
    });
    t.mock.method(fs, "cpSync", (src, dest, opts) => {
      if (src === target) attemptedFallback = true;
      cpSync(src, dest, opts);
    });
    t.mock.method(fs, "renameSync", (from, to) => {
      if (from !== target) return renameSync(from, to);
      attemptedMove = true;
      if (fault === "changed journal") fs.appendFileSync(tx, "\n"); // identical JSON, different raw bytes
      if (fault === "changed directory") {
        const original = path.join(tmp, "original");
        renameSync(target, original);
        cpSync(original, target, { recursive: true }); // identical tree, different inode
      }
      fail("EBUSY");
    });
    assert.throws(() => deployRuntime(root, target));
    assert.equal(attemptedMove, fault !== "create journal");
    assert.equal(attemptedFallback, false);
    assert.deepEqual(snapshot(target), before);
    if (attemptedMove) {
      const record = readJSON(tx);
      assert.equal(record.phase, "prepared");
      assert.ok(fs.existsSync(path.join(tmp, ".agy-iris-staging-" + record.transactionId, "next", manifest)));
      if (fault === "changed journal") assert.ok(fs.readFileSync(tx, "utf8").endsWith("\n"));
    }
  });
}

test("install refuses unrelated directories, checkouts, and junctions", (t) => {
  const tmp = temp(t);
  const target = path.join(tmp, "unrelated");
  fs.mkdirSync(target);
  const marker = path.join(target, "plugin.json");
  fs.writeFileSync(marker, '{"name":"unrelated"}');
  assert.throws(() => deployRuntime(root, target), /unrelated/);
  assert.equal(fs.readFileSync(marker, "utf8"), '{"name":"unrelated"}');
  fs.writeFileSync(marker, '{"name":"agy-iris"}');
  fs.mkdirSync(path.join(target, ".git"));
  assert.throws(() => deployRuntime(root, target), /unexpected entry: .*\.git/);
  fs.rmdirSync(path.join(target, ".git"));
  const link = path.join(tmp, "link");
  fs.symlinkSync(target, link, "junction");
  assert.throws(() => deployRuntime(root, link), /symlink or junction/);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(marker, "utf8"), '{"name":"agy-iris"}');
});

test("replacement never discards a vault, local rules or unexpected user files", (t) => {
  const tmp = temp(t);
  const extras = ["blobs/ab/image.png", "notes/ab/note.json", "index.json", "memo.txt", "rules/AGENTS.local.md", "src/archive/index.json", "assets/vault/blobs/ab/x.png"];
  for (const [i, extra] of extras.entries()) {
    const target = path.join(tmp, "plugin-" + i);
    const marker = path.join(target, extra);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    const manifest = path.join(target, "plugin.json");
    const previous = '{"name":"agy-iris","version":"0.1.0"}';
    fs.writeFileSync(manifest, previous);
    fs.writeFileSync(marker, "personal data");
    const entries = fs.readdirSync(target);
    assert.throws(() => deployRuntime(root, target), /Refusing to replace/, extra);
    assert.deepEqual(fs.readdirSync(target), entries);
    assert.equal(fs.readFileSync(manifest, "utf8"), previous);
    assert.equal(fs.readFileSync(marker, "utf8"), "personal data");
  }
});

test("install refuses AGY_IRIS_VAULT in a deployment even via an alias or missing descendant", (t) => {
  const tmp = temp(t);
  const target = path.join(tmp, "plugin");
  const alias = path.join(tmp, "alias");
  fs.mkdirSync(path.join(target, "src"), { recursive: true });
  fs.symlinkSync(target, alias, "junction");
  const manifest = path.join(target, "plugin.json");
  const previous = '{"name":"agy-iris","version":"0.1.0"}';
  fs.writeFileSync(manifest, previous);
  for (const vault of [target, path.join(target, "src", "archive"), path.join(alias, "src", "archive")]) {
    assert.throws(() => deployRuntime(root, target, vault), /AGY_IRIS_VAULT/, vault);
    assert.equal(fs.readFileSync(manifest, "utf8"), previous);
    assert.deepEqual(fs.readdirSync(path.join(target, "src")), []);
  }
});

test("replacement detects nested vault layouts and locks without AGY_IRIS_VAULT", t => {
  const tmp = temp(t);
  for (const marker of ["blobs", "notes", ".agy-iris.lock", ".vault.lock"]) {
    const target = path.join(tmp, "plugin-" + marker);
    const archive = path.join(target, "node_modules", "archive");
    fs.mkdirSync(archive, { recursive: true });
    fs.writeFileSync(path.join(target, "plugin.json"), '{"name":"agy-iris"}');
    if (marker === ".agy-iris.lock") fs.writeFileSync(path.join(archive, marker), "active");
    else fs.mkdirSync(path.join(archive, marker));
    if (!marker.startsWith(".")) fs.writeFileSync(path.join(archive, "index.json"), "{}");
    const before = snapshot(target);
    assert.throws(() => deployRuntime(root, target), /vault|archive/i, marker);
    assert.deepEqual(snapshot(target), before, marker);
  }
});

test("source overlap and incomplete staging leave an existing deployment intact", (t) => {
  const tmp = temp(t);
  const source = path.join(tmp, "checkout");
  const target = path.join(tmp, "plugin");
  fs.mkdirSync(source);
  fs.mkdirSync(target);
  const previous = path.join(target, "plugin.json");
  fs.writeFileSync(previous, '{"name":"agy-iris"}');
  assert.throws(() => deployRuntime(source, path.join(source, "nested", "plugin")), /source tree/);
  assert.throws(() => deployRuntime(source, target), { code: "ENOENT" });
  assert.equal(fs.existsSync(path.join(source, "nested")), false);
  assert.equal(fs.readFileSync(previous, "utf8"), '{"name":"agy-iris"}');
  assert.deepEqual(fs.readdirSync(tmp).sort(), ["checkout", "plugin"]);
});

test("manifest exactly covers staged runtime; missing files heal, local changes and links block upgrade", t => {
  const tmp = temp(t);
  const target = path.join(tmp, "plugin");
  fs.mkdirSync(target);
  deployRuntime(root, target);
  const control = path.join(target, manifest);
  const data = readJSON(control);
  function list(dir, prefix = "") {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const file = path.join(dir, e.name);
      return e.isDirectory() ? list(file, prefix + e.name + "/") :
        [[prefix + e.name, digest(fs.readFileSync(file))]];
    });
  }
  const files = Object.fromEntries(list(target).filter(([rel]) => rel !== manifest));
  assert.deepEqual(data, { schemaVersion: 1, plugin: "agy-iris", version: "0.5.5", files });
  assert.equal(files["src/prewarm.mjs"], digest(fs.readFileSync(path.join(root, "src", "prewarm.mjs"))));
  assert.equal(files["src/canvas-pack.mjs"], digest(fs.readFileSync(path.join(root, "src", "canvas-pack.mjs"))));
  assert.equal(files["src/conversation-history.mjs"], digest(fs.readFileSync(path.join(root, "src", "conversation-history.mjs"))));
  assert.equal(files["src/verified-scope.mjs"], digest(fs.readFileSync(path.join(root, "src", "verified-scope.mjs"))));
  assert.equal(files["src/sheet.mjs"], digest(fs.readFileSync(path.join(root, "src", "sheet.mjs"))));
  assert.equal(files["src/pack-grouping.mjs"], digest(fs.readFileSync(path.join(root, "src", "pack-grouping.mjs"))));
  assert.ok(files["node_modules/pngjs/lib/png.js"]);
  fs.unlinkSync(path.join(target, "src", "cli.mjs"));
  fs.unlinkSync(path.join(target, "src", "prewarm.mjs"));
  deployRuntime(root, target);
  assert.deepEqual(Object.fromEntries(list(target).filter(([rel]) => rel !== manifest)), files);
  const alias = path.join(target, "node_modules", "alias");
  fs.symlinkSync(tmp, alias, "junction");
  assert.throws(() => deployRuntime(root, target), /link/);
  fs.unlinkSync(alias);
  fs.appendFileSync(path.join(target, "node_modules", "jpeg-js", "index.js"), "// local change");
  fs.writeFileSync(path.join(target, "src", "stale.mjs"), "local");
  const before = snapshot(target);
  assert.throws(() => deployRuntime(root, target), /modified: node_modules\/jpeg-js\/index\.js.*unmanaged: src\/stale\.mjs/);
  assert.deepEqual(snapshot(target), before);
});

test("manifest parsing refuses corrupt, duplicate, escaping and case-colliding paths, including missing files", t => {
  const tmp = temp(t);
  const target = path.join(tmp, "plugin");
  deployRuntime(root, target);
  const control = path.join(target, manifest);
  const data = readJSON(control);
  const hash = data.files["src/cli.mjs"];
  const raw = JSON.stringify(data);
  const badManifests = [
    "{", JSON.stringify({ ...data, schemaVersion: 2 }),
    JSON.stringify({ ...data, version: "0.1.2" }),
    raw.replace('"files":{', '"files":{"src/cli.mjs":"' + hash + '",'),
    raw.replace('"files":{', '"files":{"src/cli.\\u006djs":"' + hash + '",'),
    ...["/src/cli.mjs", "C:/file", "src/../memo", "src//memo", "src/./memo", "src\\memo",
      "src/CLI.mjs", "src/cli.mjs.", "src/cli.mjs:stream", manifest].map(rel =>
      JSON.stringify({ ...data, files: { ...data.files, [rel]: hash } })),
  ];
  for (const text of badManifests) {
    fs.writeFileSync(control, text);
    assert.throws(() => deployRuntime(root, target), /Refusing to replace/);
    assert.equal(fs.readFileSync(control, "utf8"), text);
  }
});

function legacyTarget(tmp) {
  const target = path.join(tmp, "plugins", "agy-iris");
  deployRuntime(root, target);
  fs.unlinkSync(path.join(target, manifest));
  fs.unlinkSync(path.join(target, "assets", "app.html"));
  const config = path.join(target, "mcp_config.json");
  const legacyConfig = readJSON(config);
  delete legacyConfig.mcpServers.iris.tools.iris_sheet;
  writeJSON(config, legacyConfig);
  for (const mod of ["app-router", "app-catalog", "app-upload", "app-images", "image-worker", "prewarm",
    "operation-log", "index-query", "consumption", "config", "governance", "conversation-aliases", "crop-evidence", "cache-maintenance",
    "canvas-pack", "conversation-history", "verified-scope", "sheet", "pack-grouping"]) {
    fs.unlinkSync(path.join(target, "src", mod + ".mjs"));
  }
  for (const rel of ["package.json", "plugin.json"]) {
    const file = path.join(target, rel);
    writeJSON(file, { ...readJSON(file), version: "0.1.2" });
  }
  return target;
}

test("7e41dea v0.1.2: both upgrade modes retain the entire original runtime and its caret declaration", t => {
  const tmp = fs.realpathSync(temp(t));
  const base = legacyTarget(tmp); // includes the same two installed dependencies as v0.1.2
  const rev = "7e41dea2018bda4e0ccb672fdbe76ac23f1ec9a7";
  const git = (args, stdio) => spawnSync("git", args, {
    cwd: root, stdio, windowsHide: true, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  });
  if (hasHistoricalObject(git, rev + ":package.json")) {
    // Read the actual historical files without checking out or modifying the source tree.
    for (const rel of ["package.json", "plugin.json", "mcp_config.json", "assets/logo.svg", "rules/AGENTS.md",
      "src/cli.mjs", "src/headers.mjs", "src/imaging.mjs", "src/mcp-entry.mjs", "src/mcp-server.mjs",
      "src/shared.mjs", "src/vault.mjs"]) {
      const fd = fs.openSync(path.join(base, rel), "w");
      try {
        const result = git(["show", rev + ":" + rel], ["ignore", fd, "inherit"]);
        assert.ifError(result.error);
        assert.equal(result.status, 0, rel);
      } finally {
        fs.closeSync(fd);
      }
    }
  } else {
    // Only local source exports without Git history exercise the reconstructed layout.
    t.diagnostic("7e41dea unavailable; exercising the v0.1.2 runtime layout with reconstructed metadata");
    const pkgFile = path.join(base, "package.json");
    const pkg = readJSON(pkgFile);
    pkg.dependencies["jpeg-js"] = "^0.4.4";
    pkg.scripts.test = "node --test test/*.test.mjs";
    writeJSON(pkgFile, pkg);
    const server = path.join(base, "src", "mcp-server.mjs");
    fs.writeFileSync(server, fs.readFileSync(server, "utf8").replace('version: "0.5.5"', 'version: "0.1.2"'));
  }
  // Actual hidden lock from an offline npm ci of 7e41dea, not the current
  // development node_modules or the root package-lock.json.
  const hidden = "node_modules/.package-lock.json";
  fs.copyFileSync(new URL("./fixtures/npm-0.1.2-installed.json", import.meta.url), path.join(base, hidden));
  const before = snapshot(base);
  assert.equal(fs.existsSync(path.join(base, manifest)), false);
  assert.equal(readJSON(path.join(base, "plugin.json")).version, "0.1.2");
  assert.equal(readJSON(path.join(base, "package.json")).version, "0.1.2");
  assert.equal(readJSON(path.join(base, "package.json")).dependencies["jpeg-js"], "^0.4.4");
  assert.match(fs.readFileSync(path.join(base, "src", "mcp-server.mjs"), "utf8"), /version: "0\.1\.2"/);
  for (const mode of ["atomic", "in-place"]) {
    const parent = path.join(tmp, mode);
    const target = path.join(parent, "plugins", "agy-iris");
    fs.cpSync(base, target, { recursive: true });
    const rename = fs.renameSync;
    const busy = t.mock.method(fs, "renameSync", (from, to) => {
      if (mode === "in-place" && from === target) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return rename(from, to);
    });
    const result = deployRuntime(root, target);
    busy.mock.restore();
    assert.equal(result.mode, mode);
    assert.equal(path.dirname(result.backupPath), path.join(parent, ".agy-iris-backups"));
    assert.equal(fs.existsSync(path.join(target, hidden)), false);
    assert.deepEqual(fs.readFileSync(path.join(result.backupPath, hidden)), fs.readFileSync(path.join(base, hidden)));
    assert.deepEqual(snapshot(result.backupPath), before);
    assert.equal(readJSON(path.join(target, manifest)).version, "0.5.5");
    assert.equal(readJSON(path.join(target, "package.json")).dependencies["jpeg-js"], "0.4.4");
    assert.equal(deployRuntime(root, target).backupPath, undefined);
    assert.deepEqual(snapshot(result.backupPath), before);
  }
});

for (const { rev, version, load } of upgradeCases) {
  test(`${rev.slice(0, 7)} v${version} → v0.5.5: both publish paths roll back byte-for-byte and retry with a complete manifest`,
    t => rollbackUpgrade(t, version, load));
}

async function rollbackUpgrade(t, version, load) {
  const tmp = temp(t), vault = path.join(tmp, "vault");
  const history = await load(t, tmp, vault);
  if (!history) return;
  for (const mode of ["atomic", "in-place"]) {
    const target = path.join(tmp, mode, "plugin");
    history.old.deployRuntime(history.source, target, vault);
    const before = snapshot(target);
    assert.equal(readJSON(path.join(target, manifest)).version, version);
    assert.equal(before.src["pack-grouping.mjs"], undefined);
    for (const name of ["canvas-pack.mjs", "conversation-history.mjs", "verified-scope.mjs", "sheet.mjs"]) {
      const original = path.join(history.source, "src", name);
      assert.equal(before.src[name], fs.existsSync(original) ? digest(fs.readFileSync(original)) : undefined);
    }
    const rename = fs.renameSync;
    let fail = true;
    const mock = t.mock.method(fs, "renameSync", (from, to) => {
      if (mode === "in-place" && from === target) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      const publishing = mode === "in-place" ? to === path.join(target, manifest)
        : to === target && path.basename(from) === "next";
      if (fail && publishing) {
        fail = false;
        throw new Error("publish fault");
      }
      rename(from, to);
    });
    assert.throws(() => deployRuntime(root, target, vault), /publish fault/);
    assert.deepEqual(snapshot(target), before);
    assert.deepEqual(fs.readdirSync(path.dirname(target)), ["plugin"]);
    const result = deployRuntime(root, target, vault);
    mock.mock.restore();
    assert.equal(result.mode, mode);
    assert.equal(result.published, true);
    assert.equal(result.version, "0.5.5");
    const control = readJSON(path.join(target, manifest));
    assert.equal(control.version, result.version);
    assert.equal(control.files["src/canvas-pack.mjs"], digest(fs.readFileSync(path.join(root, "src", "canvas-pack.mjs"))));
    assert.equal(control.files["src/conversation-history.mjs"], digest(fs.readFileSync(path.join(root, "src", "conversation-history.mjs"))));
    assert.equal(control.files["src/verified-scope.mjs"], digest(fs.readFileSync(path.join(root, "src", "verified-scope.mjs"))));
    assert.equal(control.files["src/sheet.mjs"], digest(fs.readFileSync(path.join(root, "src", "sheet.mjs"))));
    assert.equal(control.files["src/pack-grouping.mjs"], digest(fs.readFileSync(path.join(root, "src", "pack-grouping.mjs"))));
    assert.notEqual(control.files["assets/app.html"], before.assets["app.html"]);
    assert.equal(control.files["assets/app.html"], digest(fs.readFileSync(path.join(root, "assets/app.html"))));
    for (const [rel, hash] of Object.entries(control.files)) {
      assert.equal(digest(fs.readFileSync(path.join(target, rel))), hash, rel);
    }
    assert.deepEqual(fs.readdirSync(path.dirname(target)), ["plugin"]);
  }
  assert.equal(fs.existsSync(vault), false);
}

test("only complete v0.1.2 deployments migrate, retaining a verified backup outside plugins", t => {
  const tmp = fs.realpathSync(temp(t));
  const target = legacyTarget(tmp);
  const pending = path.join(target, "node_modules", "jpeg-js", ".pending");
  fs.mkdirSync(pending);
  assert.throws(() => deployRuntime(root, target), /vault.*pending/);
  fs.rmdirSync(pending);
  const entry = path.join(target, "src", "mcp-entry.mjs");
  const contents = fs.readFileSync(entry);
  fs.unlinkSync(entry);
  assert.throws(() => deployRuntime(root, target), /Missing runtime file/);
  fs.writeFileSync(entry, contents);
  assert.deepEqual(fs.readdirSync(tmp), ["plugins"]);
  const before = snapshot(target);
  const { backupPath } = deployRuntime(root, target);
  assert.equal(path.dirname(backupPath), path.join(tmp, ".agy-iris-backups"));
  assert.deepEqual(snapshot(backupPath), before);
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ["agy-iris"]);
  assert.equal(readJSON(path.join(target, manifest)).version, "0.5.5");
  assert.equal(deployRuntime(root, target).backupPath, undefined);
  assert.deepEqual(snapshot(backupPath), before);
});

test("migration stops on backup integrity failure, then supports a busy Windows cwd", t => {
  const tmp = fs.realpathSync(temp(t));
  const target = legacyTarget(tmp);
  const before = snapshot(target);
  const { cpSync, renameSync } = fs;
  const brokenCopy = t.mock.method(fs, "cpSync", (src, dest, opts) => {
    cpSync(src, dest, opts);
    if (src === target) fs.unlinkSync(path.join(dest, "src", "shared.mjs"));
  });
  assert.throws(() => deployRuntime(root, target), /copy incomplete/);
  assert.deepEqual(snapshot(target), before);
  brokenCopy.mock.restore();
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (src === target) throw Object.assign(new Error("busy"), { code: "EPERM" });
    renameSync(src, dest);
  });
  const result = deployRuntime(root, target);
  assert.equal(result.mode, "in-place");
  assert.deepEqual(snapshot(result.backupPath), before);
  assert.equal(readJSON(path.join(target, manifest)).version, "0.5.5");
});

test("physical deployment lock rejects re-entry via junction, never steals and checks ownership on release", t => {
  const tmp = fs.realpathSync(temp(t));
  const parent = path.join(tmp, "plugins");
  const alias = path.join(tmp, "alias");
  fs.mkdirSync(parent);
  fs.symlinkSync(parent, alias, "junction");
  const target = path.join(parent, "Plugin");
  const key = process.platform === "win32" ? target.toLowerCase() : target;
  const lock = path.join(parent, ".agy-iris-deploy-" + digest(key) + ".lock");
  const marker = path.join(lock, "owner");
  const { mkdtempSync } = fs;
  t.mock.method(fs, "mkdtempSync", prefix => {
    assert.match(fs.readFileSync(marker, "utf8"), /^[\da-f-]{36}$/);
    const other = path.join(alias, process.platform === "win32" ? "PLUGIN" : "Plugin");
    assert.throws(() => deployRuntime(root, other), /Deployment locked/);
    fs.writeFileSync(marker, "different owner");
    return mkdtempSync(prefix);
  });
  assert.throws(() => deployRuntime(root, target), /lock ownership changed/);
  assert.equal(fs.existsSync(target), false);
  fs.utimesSync(lock, new Date(0), new Date(0));
  assert.throws(() => deployRuntime(root, target), /Deployment locked/);
  assert.equal(fs.readFileSync(marker, "utf8"), "different owner");
});

test("failed in-place rollback exposes the verified backup and never sweeps concurrent user files", t => {
  const tmp = fs.realpathSync(temp(t));
  const target = path.join(tmp, "plugin");
  deployRuntime(root, target);
  previousRelease(target, { "package.json": "{}", "src/old.mjs": "old" });
  const before = snapshot(target);
  const user = path.join(target, "user.txt");
  const { renameSync } = fs;
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (src === target) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    if (dest === path.join(target, manifest)) {
      fs.writeFileSync(user, "personal");
      throw new Error("injected publish failure");
    }
    if (dest === path.join(target, "src", "old.mjs")) throw new Error("injected rollback failure");
    renameSync(src, dest);
  });
  assert.throws(() => deployRuntime(root, target), err => {
    assert.match(err.message, /rollback failed .*Backup:/);
    assert.deepEqual(snapshot(err.backupPath), before);
    return true;
  });
  assert.equal(fs.readFileSync(user, "utf8"), "personal");
  assert.equal(fs.readFileSync(path.join(target, "package.json"), "utf8"), "{}");
  assert.equal(fs.readdirSync(tmp).some(name => name.endsWith(".lock")), false);
});

test("atomic move and publish faults restore the old directory or preserve its exact backup", t => {
  const tmp = fs.realpathSync(temp(t));
  const target = path.join(tmp, "plugin");
  deployRuntime(root, target);
  previousRelease(target, { "src/old.mjs": "previous" });
  const before = snapshot(target);
  const { renameSync } = fs;
  for (const phase of ["move", "publish", "rollback"]) {
    const mocked = t.mock.method(fs, "renameSync", (src, dest) => {
      if (dest === target && (phase === "rollback" || path.basename(src) === "next")) {
        throw new Error("injected rename failure");
      }
      renameSync(src, dest);
      if (phase === "move" && src === target) {
        throw Object.assign(new Error("injected rename failure after move"), { code: "EBUSY" });
      }
    });
    assert.throws(() => deployRuntime(root, target), err => {
      assert.match(err.message, /injected rename failure/);
      assert.deepEqual(snapshot(phase === "rollback" ? err.backupPath : target), before);
      return true;
    });
    mocked.mock.restore();
    if (phase === "rollback") {
      const record = readJSON(transactionPath(target));
      // Restoration rewinds the journal first: a crash on either side of
      // previous -> target must still be diagnosable as partial or unchanged.
      assert.equal(record.phase, "prepared");
      assert.equal(fs.existsSync(target), false);
      assert.throws(() => deployRuntime(root, target), { phase: "partial" });
    } else assert.deepEqual(fs.readdirSync(tmp), ["plugin"]);
  }
});

test("staging validates config, dependency resolution, files, CLI and real MCP replies before touching target", t => {
  const tmp = temp(t);
  const target = path.join(tmp, "plugin");
  const source = path.join(tmp, "checkout");
  deployRuntime(root, target);
  fs.cpSync(target, source, { recursive: true });
  const before = snapshot(target);
  const config = readJSON(path.join(source, "mcp_config.json"));
  config.mcpServers.iris.args[0] = "${PLUGIN_ROOT}/../src/mcp-entry.mjs";
  const pkg = readJSON(path.join(source, "package.json"));
  const jpeg = readJSON(path.join(source, "node_modules", "jpeg-js", "package.json"));
  for (const [rel, replacement, expected] of [
    ["package.json", JSON.stringify({ ...pkg, version: "9.9.9" }), /name or version/],
    ["package.json", JSON.stringify({ ...pkg, bin: { "agy-iris": "../cli.mjs" } }), /CLI entrypoint/],
    ["package.json", JSON.stringify({ ...pkg, dependencies: { ...pkg.dependencies, "jpeg-js": "^0.4.4" } }), /dependencies/],
    ["mcp_config.json", JSON.stringify(config), /Invalid MCP/],
    ["mcp_config.json", "{", SyntaxError],
    ["src/headers.mjs", null, /Missing runtime/],
    ["src/cli.mjs", null, /Missing runtime/],
    ["src/config.mjs", null, /Missing runtime/],
    ["src/governance.mjs", null, /Missing runtime/],
    ["src/conversation-aliases.mjs", null, /Missing runtime/],
    ["src/conversation-history.mjs", null, /Missing runtime/],
    ["src/verified-scope.mjs", null, /Missing runtime/],
    ["src/sheet.mjs", null, /Missing runtime/],
    ["src/pack-grouping.mjs", null, /Missing runtime/],
    ["src/crop-evidence.mjs", null, /Missing runtime/],
    ["src/cache-maintenance.mjs", null, /Missing runtime/],
    ["src/canvas-pack.mjs", null, /Missing runtime/],
    ["src/mcp-entry.mjs", null, /Missing runtime/],
    ["src/shared.mjs", "", /Empty runtime/],
    ["rules/AGENTS.md", null, /Missing runtime/],
    ["assets/logo.svg", null, /Missing runtime/],
    ["node_modules/jpeg-js/index.js", null, /Missing runtime/],
    ["node_modules/jpeg-js/package.json", JSON.stringify({ ...jpeg, main: "../../../external.js" }), /Invalid deployment path/],
    ["src/cli.mjs", "process.exit(2);", /Staging smoke test failed/],
    ["src/mcp-entry.mjs", 'console.log(JSON.stringify({jsonrpc:"2.0",id:1,result:{tools:[]}}));', /Invalid staging MCP/],
  ]) {
    const file = path.join(source, rel);
    const bytes = fs.readFileSync(file);
    if (replacement === null) fs.unlinkSync(file);
    else fs.writeFileSync(file, replacement);
    assert.throws(() => deployRuntime(source, target), expected, rel);
    fs.writeFileSync(file, bytes);
    assert.deepEqual(snapshot(target), before, rel);
    assert.deepEqual(fs.readdirSync(tmp).sort(), ["checkout", "plugin"]);
  }
});

test("staging rejects mismatched versions and present but broken codecs before replacing any old file", t => {
  const tmp = fs.realpathSync(temp(t));
  const target = path.join(tmp, "plugin");
  const source = path.join(tmp, "checkout");
  deployRuntime(root, target);
  fs.cpSync(target, source, { recursive: true });
  const before = snapshot(target);
  const renames = t.mock.method(fs, "renameSync");
  for (const [rel, modify, expected] of [
    ["node_modules/jpeg-js/package.json", json => json.replace('"0.4.4"', '"0.4.5"'), /Invalid staged dependency: jpeg-js/],
    ["node_modules/pngjs/package.json", json => json.replace('"7.0.0"', '"8.0.0"'), /pngjs version 8.0.0/],
    ["package.json", json => json.replace('"^7.0.0"', '"^7.0.1"'), /pngjs version 7.0.0/],
    ["node_modules/jpeg-js/index.js", () => "module.exports = {};", /jpeg\.decode is not a function/],
    ["node_modules/jpeg-js/index.js", () => "exports.decode = () => ({width:2, height:1, data:Buffer.alloc(8)});",
      /Staging smoke test failed/],
    ["node_modules/pngjs/lib/png.js", js => js + "\nexports.PNG.sync.read = undefined;", /PNG\.sync\.read is not a function/],
    ["node_modules/pngjs/lib/png.js", js => js +
      "\nconst encode = exports.PNG.sync.write; exports.PNG.sync.write = (im, opts) => { im.data[0]=0; return encode(im, opts); };",
      /Staging smoke test failed/],
  ]) {
    const file = path.join(source, rel);
    const original = fs.readFileSync(file, "utf8");
    const corrupted = modify(original);
    assert.notEqual(corrupted, original);
    fs.writeFileSync(file, corrupted);
    assert.throws(() => deployRuntime(source, target), expected, rel);
    fs.writeFileSync(file, original);
    assert.ok(!renames.mock.calls.some(c => c.arguments.includes(target)));
    assert.deepEqual(snapshot(target), before);
    assert.deepEqual(fs.readdirSync(tmp).sort(), ["checkout", "plugin"]);
  }
});
