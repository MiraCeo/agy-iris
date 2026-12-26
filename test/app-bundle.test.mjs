import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import * as source from "../app/i18n.mjs";
import { appPlugin, bundleBudget, checkCSS, compactHTML, compileMessages, jsGroup } from "../scripts/build-app.mjs";
import { runNode } from "./run-node.mjs";

const assets = new URL("../assets/", import.meta.url);
const file = new URL("app.html", assets);
const shipped = fs.readFileSync(file);

test("v0.4.8 App stays within the 474 KiB release regression budget", () => {
  assert.ok(shipped.length <= 474 * 1024, `App: ${shipped.length} B`);
});

test("T-P2-09: attribution groups repository, SDK and Zod inputs by path boundary", () => {
  for (const [path, group] of [
    ["app/i18n.mjs", "App JS"], ["src/shared.mjs", "Shared JS"],
    ["node_modules/@modelcontextprotocol/ext-apps/dist/src/app.js", "MCP Apps SDK"],
    ["node_modules/@modelcontextprotocol/client/dist/index.mjs", "MCP Apps SDK"],
    ["node_modules/zod/v4/core/schemas.js", "Zod"],
    ["node_modules/zod-extra/index.js", "Other vendor"],
    ["node_modules/@modelcontextprotocol-other/app.js", "Other vendor"],
  ]) assert.equal(jsGroup(path), group, path);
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
  assert.equal(restored, compactHTML(template));
  assert.doesNotMatch(restored, />\s*\n\s*</);
  assert.match(html, /<header class="workspace-header health-header"><button/);
  const svg = '<svg viewBox="0 0 24 24">\n  <path d="M3 7V4h3"/>\n</svg>';
  assert.equal(compactHTML(svg + "<b> a </b> <i>b</i>"), svg.replace(/\n */g, "") + "<b> a </b> <i>b</i>");
});

test("shipped CSS has no dangling references and retains JS and host property names", () => {
  const html = shipped.toString("utf8");
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  const js = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.match(css, /var\(--room\)/);
  assert.match(js, /\.setProperty\("--room",/);
  assert.match(css, /var\(--color-background-primary,/);
  assert.match(css, /var\(--font-sans,/);
  assert.doesNotMatch(css, /--(?:accent|muted|panel|line)\b/);
  checkCSS(css, js);
  assert.throws(() => checkCSS(css + ".x{color:var(--typo,red)}", js), /Unbound.*--typo/);
  assert.throws(() => checkCSS(css, ""), /Unbound.*--room/);
});

test("only static message keys and error fallbacks compile, not titles or substitution values", () => {
  const index = key => Object.keys(source.en).indexOf(key);
  const code = 'msg("设置"); t("移除 {0}", "设置"); errorLabel(err.code, "设置")';
  assert.equal(compileMessages(code),
    `msg(${index("设置")}); t(${index("移除 {0}")}, "设置"); errorLabel(err.code, ${index("设置")})`);
  const raw = `t(key); msg("设置" + title); t("not a key"); obj.t("设置"); const note = 'msg("设置")'`;
  assert.equal(compileMessages(raw), raw);
  const html = shipped.toString("utf8");
  assert.doesNotMatch(html, /校验租约|verify lease/i);
  assert.equal(html.split("原件校验通过 · 有诊断提醒").length, 2, "stored once, not repeated at the call site");
  assert.match(html, /DELETE_TOKEN_EXPIRED:\d+/);
});

test("source and minified App share every bilingual key, error, placeholder and live binding", async t => {
  // Exercise the production plugin without shipping any test/debug globals.
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(new URL("../", import.meta.url)),
      contents: 'export * from "./app/i18n.mjs"; export { auditStatus } from "./app/health.mjs";' },
    plugins: [appPlugin()], bundle: true, minify: true, write: false, format: "esm", target: "es2022",
  });
  const built = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  t.after(() => source.setLocale("zh"));
  assert.deepEqual(built.en, source.en);
  const entries = Object.entries(source.en);
  for (const [key, value] of entries) {
    const slots = s => (s.match(/\{\d+\}/g) ?? []).sort();
    assert.deepEqual(slots(value), slots(key), key);
  }
  for (const api of [source, built]) {
    const text = { nodeType: 3, data: "设置" }, label = {}, button = {};
    const doc = { documentElement: {}, body: { childNodes: [text, label, button] } };
    api.translateTemplate(doc.body);
    let tag = "A";
    const lazy = api.msg("移除 {0}", () => tag);
    api.bind(button, "title", lazy);
    api.setText(label, api.msg("选区 {0}", api.msg("设置")));
    const user = ["设置", "D:/图库/设置", "移除 {0}"].map(textContent => ({ textContent }));
    doc.body.childNodes.push(...user);
    for (const locale of ["en", "zh"]) {
      const english = locale === "en";
      tag = english ? "B" : "C";
      api.setLocale(locale, doc);
      for (const [index, [key, translation]] of entries.entries()) {
        const expected = english ? translation : key;
        assert.equal(api.t(key), expected);
        if (api === built) assert.equal(api.t(index), expected);
      }
      for (const [code, key] of Object.entries(source.errors)) {
        if (api === built) assert.ok(Number.isInteger(api.errors[code]));
        assert.equal(api.errorLabel(code), english ? source.en[key] : key);
      }
      assert.equal(api.errorLabel("toString", "设置"), english ? "Settings" : "设置");
      assert.equal(api.t("0"), "0");
      assert.equal(api.t("未收录 {0}", "设置"), "未收录 设置");
      assert.equal(text.data, english ? "Settings" : "设置");
      assert.equal(label.textContent, english ? "Selection Settings" : "选区 设置");
      assert.equal(button.title, english ? "Remove B" : "移除 C");
      assert.deepEqual(user.map(n => n.textContent), ["设置", "D:/图库/设置", "移除 {0}"]);
      if (api === built) assert.equal(api.auditStatus({ ok: true }).title, english ? "Vault verified" : "全库校验通过");
    }
  }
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
    if (group === "Other vendor") assert.equal(Number(bytes), 0, "Option 2A permits no other vendor code");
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
