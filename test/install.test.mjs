import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runNode } from "./run-node.mjs";

const script = fileURLToPath(new URL("../scripts/install.mjs", import.meta.url));

function temp(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-iris-install-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return tmp;
}

test("install stages only runtime files and replaces an earlier deployment", async (t) => {
  const tmp = temp(t);
  const target = path.join(tmp, "plugins", "图像 资料库");
  const install = () => runNode(tmp, [script, "--target", target]);
  await install();
  fs.writeFileSync(path.join(target, "src", "stale.mjs"), "obsolete");
  await install();
  assert.deepEqual(fs.readdirSync(target).sort(),
    ["assets", "mcp_config.json", "node_modules", "package.json", "plugin.json", "rules", "src"]);
  assert.equal(fs.existsSync(path.join(target, "src", "stale.mjs")), false);
  const plugin = JSON.parse(fs.readFileSync(path.join(target, "plugin.json"), "utf8"));
  assert.ok(fs.existsSync(path.join(target, plugin.logo)));
  const help = await runNode(tmp, [path.join(target, "src", "cli.mjs"), "--help"]);
  assert.ok(help.includes(plugin.version));
});

test("install refuses unrelated directories, checkouts, and junctions", (t) => {
  const tmp = temp(t);
  const target = path.join(tmp, "unrelated");
  const reject = dir => {
    const result = spawnSync(process.execPath, [script, "--target", dir], { stdio: "ignore", windowsHide: true });
    assert.equal(result.status, 1);
  };
  fs.mkdirSync(target);
  const marker = path.join(target, "keep.txt");
  fs.writeFileSync(marker, "keep");
  reject(target);
  fs.writeFileSync(path.join(target, "plugin.json"), '{"name":"agy-iris"}');
  fs.mkdirSync(path.join(target, ".git"));
  reject(target);
  fs.rmdirSync(path.join(target, ".git"));
  const link = path.join(tmp, "link");
  fs.symlinkSync(target, link, "junction");
  reject(link);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(marker, "utf8"), "keep");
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
    const result = spawnSync(process.execPath, [script, "--target", target], { stdio: "ignore", windowsHide: true });
    assert.equal(result.status, 1, extra);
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
    const result = spawnSync(process.execPath, [script, "--target", target], {
      stdio: "ignore", windowsHide: true, env: { ...process.env, AGY_IRIS_VAULT: vault },
    });
    assert.equal(result.status, 1, vault);
    assert.equal(fs.readFileSync(manifest, "utf8"), previous);
    assert.deepEqual(fs.readdirSync(path.join(target, "src")), []);
  }
});

test("source overlap and incomplete staging leave an existing deployment intact", (t) => {
  const tmp = temp(t);
  const source = path.join(tmp, "checkout");
  const copy = path.join(source, "scripts", "install.mjs");
  const target = path.join(tmp, "plugin");
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.copyFileSync(script, copy);
  fs.mkdirSync(target);
  const previous = path.join(target, "plugin.json");
  fs.writeFileSync(previous, '{"name":"agy-iris"}');
  for (const dir of [path.join(source, "nested", "plugin"), target]) {
    const result = spawnSync(process.execPath, [copy, "--target", dir], { stdio: "ignore", windowsHide: true });
    assert.equal(result.status, 1);
  }
  assert.equal(fs.existsSync(path.join(source, "nested")), false);
  assert.equal(fs.readFileSync(previous, "utf8"), '{"name":"agy-iris"}');
  assert.deepEqual(fs.readdirSync(tmp).sort(), ["checkout", "plugin"]);
});
