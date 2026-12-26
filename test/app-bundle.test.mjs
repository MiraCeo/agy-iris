import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { bundleBudget } from "../scripts/build-app.mjs";
import { runNode } from "./run-node.mjs";

const assets = new URL("../assets/", import.meta.url);
const file = new URL("app.html", assets);
const shipped = fs.readFileSync(file);

test("v0.4.5 App grows by at most 22 KiB over v0.4.4 (477,895 B total)", () => {
  const baseline = 455_367;
  assert.ok(shipped.length <= baseline + 22 * 1024,
    `App: ${shipped.length} B; net growth since v0.4.4: ${shipped.length - baseline} B`);
});

test("CI requires < 480 KiB; normal build warns from 480 KiB through 512 KiB inclusive", () => {
  for (const [bytes, build, check] of [
    [491519, "pass", "pass"],
    [491520, "warn", "fail"],
    [524288, "warn", "fail"],
    [524289, "fail", "fail"],
  ]) {
    assert.equal(bundleBudget(bytes), build, `build: ${bytes} B`);
    assert.equal(bundleBudget(bytes, true), check, `--check: ${bytes} B`);
  }
  assert.ok(shipped.length < 480 * 1024, `App must stay below 480 KiB: ${shipped.length} bytes`);
});

test("shipped App has a single inline script and style, no external assets, source maps or storage", () => {
  const html = shipped.toString("utf8");
  assert.deepEqual(html.match(/<\/?(?:script|style)\b[^>]*>/gi), ["<style>", "</style>", "<script>", "</script>"]);
  assert.doesNotMatch(html, /(?:https?|wss?|ftp):\/\/|["'`]\/\/|<link\b|sourceMappingURL|@import\b|localStorage|indexedDB/i);
  assert.doesNotMatch(html.split("<script>")[0], /url\s*\(|\b(?:href|src|srcset)\s*=/i);
  const template = fs.readFileSync(new URL("../app/index.html", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const restored = html.replace(/<style>[\s\S]*?<\/style>/, "<style>/* IRIS_CSS */</style>")
    .replace(/<script>[\s\S]*?<\/script>/, "<script>/* IRIS_APP */</script>");
  assert.equal(restored, template);
});

test("--check twice is read-only and reports deterministic, fully attributed App bytes", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "iris-bundle-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  const snapshot = () => {
    const { ino, mtimeNs, ctimeNs } = fs.statSync(file, { bigint: true });
    return [ino, mtimeNs, ctimeNs, fs.readdirSync(assets).sort()];
  };
  const before = snapshot();
  const check = () => runNode(tmp, ["scripts/build-app.mjs", "--check"]);
  const report = await check();
  assert.equal(await check(), report);
  assert.deepEqual(snapshot(), before);
  assert.ok(fs.readFileSync(file).equals(shipped));

  const lines = report.trimEnd().split(/\r?\n/);
  assert.equal(lines.shift(), `Verified assets/app.html (${shipped.length} bytes, ${(shipped.length / 1024).toFixed(2)} KiB)`);
  assert.equal(lines.shift(), "SHA-256: " + createHash("sha256").update(shipped).digest("hex"));
  let sum = 0;
  for (const group of ["App JS", "Shared JS", "MCP Apps SDK", "Zod", "Other vendor", "App CSS",
    "Bundler overhead", "HTML shell", "Inline transformation delta"]) {
    const [, name, bytes] = lines.shift().match(/^(.+): (-?\d+) B$/);
    assert.equal(name, group);
    if (group !== "Inline transformation delta") assert.ok(Number(bytes) >= 0);
    sum += Number(bytes);
  }
  assert.equal(sum, shipped.length);
  for (const [type, n] of [["JS", 5], ["CSS", 3]]) {
    assert.equal(lines.shift(), `Top ${n} ${type}:`);
    let previous;
    for (let i = 0; i < n; i++) {
      const [, size, input] = lines.shift().match(/^  (\d+) B  (.+)$/);
      const bytes = Number(size);
      assert.match(input, /^(?:app|src|node_modules)\//);
      assert.doesNotMatch(input, /\\|\.\.\//);
      assert.match(input, type === "JS" ? /\.[cm]?js$/ : /\.css$/);
      if (previous) assert.ok(previous.bytes > bytes || (previous.bytes === bytes && previous.input < input));
      previous = { bytes, input };
    }
  }
  assert.deepEqual(lines, []);
});
