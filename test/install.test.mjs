import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deployRuntime } from "../scripts/deployment.mjs";
import { runNode } from "./run-node.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

function temp(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-install-"));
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

test("install CLI validates arguments and vault environment before deploying to --target", t => {
  const tmp = temp(t);
  const target = path.join(tmp, "临时 插件");
  const script = path.join(root, "scripts", "install.mjs");
  const log = path.join(tmp, "output.txt");
  function invoke(vault, ...extra) {
    const fd = fs.openSync(log, "w");
    try {
      const result = spawnSync(process.execPath, [script, "--target", target, ...extra], {
        cwd: tmp, windowsHide: true, stdio: ["ignore", fd, fd],
        env: { ...process.env, HOME: tmp, USERPROFILE: tmp, AGY_IRIS_VAULT: vault },
      });
      assert.ifError(result.error);
      return result.status;
    } finally {
      fs.closeSync(fd);
    }
  }
  const vault = path.join(tmp, "vault");
  assert.equal(invoke(vault, "--unknown"), 1);
  assert.match(fs.readFileSync(log, "utf8"), /Usage:/);
  assert.equal(invoke(path.join(target, "archive")), 1);
  assert.match(fs.readFileSync(log, "utf8"), /AGY_IRIS_VAULT/);
  assert.equal(fs.existsSync(target), false);
  assert.equal(invoke(vault), 0);
  assert.match(fs.readFileSync(log, "utf8"), /Installed agy-iris/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, "plugin.json"), "utf8")).name, "agy-iris");
  assert.equal(fs.existsSync(vault), false);
});

test("install stages only runtime files and replaces an earlier deployment", async (t) => {
  const tmp = temp(t);
  const target = path.join(tmp, "plugins", "图像 资料库");
  deployRuntime(root, target);
  fs.writeFileSync(path.join(target, "src", "stale.mjs"), "obsolete");
  deployRuntime(root, target);
  assert.deepEqual(fs.readdirSync(target).sort(),
    ["assets", "mcp_config.json", "node_modules", "package.json", "plugin.json", "rules", "src"]);
  assert.equal(fs.existsSync(path.join(target, "src", "stale.mjs")), false);
  const plugin = JSON.parse(fs.readFileSync(path.join(target, "plugin.json"), "utf8"));
  assert.ok(fs.existsSync(path.join(target, plugin.logo)));
  const help = await runNode(tmp, [path.join(target, "src", "cli.mjs"), "--help"]);
  assert.ok(help.includes(plugin.version));
});

for (const failure of ["backup", "manifest", "copy", "delete"]) {
  test(`in-place install rolls back a ${failure} failure and cleans up after retry`, t => {
    const tmp = fs.realpathSync(temp(t));
    const target = path.join(tmp, "plugin");
    const modules = path.join(target, "node_modules");
    const stale = path.join(target, "src", "stale.mjs");
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.mkdirSync(path.join(modules, "jpeg-js", "empty"), { recursive: true });
    fs.writeFileSync(path.join(target, "package.json"), "{}");
    fs.writeFileSync(path.join(target, "plugin.json"), '{"name":"agy-iris","version":"0.1.0"}');
    fs.writeFileSync(path.join(modules, "jpeg-js", "index.js"), Buffer.from([0, 255, 42]));
    fs.writeFileSync(stale, "obsolete");
    const before = snapshot(target);
    const { renameSync, cpSync, copyFileSync, rmSync } = fs;
    t.mock.method(fs, "renameSync", (src, dest) => {
      if (src === target) throw Object.assign(new Error("directory busy"), {
        code: failure === "delete" ? "EPERM" : "EBUSY",
      });
      return renameSync(src, dest);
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
      if (failure === "backup" && src === target) failOnce();
      cpSync(src, dest, opts);
      if (failure === "copy" && dest === modules) failOnce();
    });
    t.mock.method(fs, "copyFileSync", (src, dest, flags) => {
      if (failure === "manifest" && dest === path.join(target, "plugin.json")) failOnce();
      copyFileSync(src, dest, flags);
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
