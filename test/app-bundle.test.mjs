import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import * as source from "../app/i18n.mjs";
import { appPlugin, bundleBudget, checkCSS, compactHTML, compileMessages, jsGroup, pruneBuildSchemas2026,
  stripDescribeCalls, stubJSONSchemaProcessors, stubToJSONSchema, verifyExtAppsProtocol } from "../scripts/build-app.mjs";
import { runNode } from "./run-node.mjs";

const assets = new URL("../assets/", import.meta.url);
const file = new URL("app.html", assets);
const shipped = fs.readFileSync(file);

test("v0.5.2 App stays within the 436 KiB release regression budget", () => {
  assert.ok(shipped.length <= 436 * 1024, `App: ${shipped.length} B`);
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
  const index = key => Object.keys(source.en).indexOf(key) + 1;
  const code = 'msg("设置"); t("移除 {0}", "设置"); errorLabel(err.code, "设置")';
  assert.equal(compileMessages(code),
    `msg(${index("设置")}); t(${index("移除 {0}")}, "设置"); errorLabel(err.code, ${index("设置")})`);
  const first = Object.keys(source.en)[0];
  assert.equal(source.key(first), first);
  assert.equal(compileMessages(`key("${first}") && t(key( "设置" )); msg(x ? key("设置") : key("${first}"))`),
    `1 && t(${index("设置")}); msg(x ? ${index("设置")} : 1)`);
  assert.throws(() => compileMessages('key("not a key")'), /Missing translation.*not a key/);
  const raw = `t(key); msg("设置" + title); t("not a key"); obj.t("设置"); const note = 'msg("设置")';
    obj.key("设置"); $key("设置"); key(dynamic); 'key("设置")'; /* key("missing") */ // key("设置")`;
  assert.equal(compileMessages(raw), raw);
  const html = shipped.toString("utf8");
  assert.doesNotMatch(html, /校验租约|verify lease/i);
  assert.equal(html.split("原件校验通过 · 有诊断提醒").length, 2, "stored once, not repeated at the call site");
  assert.equal(html.split("请按 Ctrl+C 复制模型提示文本").length, 2, "indirect keys are stored only in the catalog");
  assert.doesNotMatch(html, /console\.(debug|log|warn)\(/);
  assert.match(html, /console\.error\("Failed to parse message"/);
  assert.match(html, /DELETE_TOKEN_EXPIRED:\d+/);
});

test("ext-apps descriptions must be pure literals and match the pinned count and protocol", () => {
  const untouched = '/* x.describe("ignored") */ const text = ".describe(bad)"; // .describe(1)\n';
  const source = String.raw`a.describe("a ) \"(\\").b.describe('it\'s (ok)').c` +
    '.describe(`a\nmulti-line ) \\` literal`).optional()';
  assert.equal(stripDescribeCalls(untouched + source, 3), untouched + "a.b.c.optional()");
  for (const arg of ["", "compute()", '"a" + "b"', '"a", 1', '`hello ${fn({})}`', '"unterminated']) {
    assert.throws(() => stripDescribeCalls("a.describe(" + arg + ")", 1), /literal/);
  }
  assert.throws(() => stripDescribeCalls(source), /117/);
  const sdk = 'var X="2026-01-26";export{X as LATEST_PROTOCOL_VERSION}';
  assert.equal(verifyExtAppsProtocol(sdk), true);
  assert.throws(() => verifyExtAppsProtocol(sdk.replace("01-26", "07-28")), /LATEST_PROTOCOL_VERSION/);
  assert.throws(() => verifyExtAppsProtocol(sdk.replace("X as", "Y as")), /LATEST_PROTOCOL_VERSION/);
  assert.throws(() => verifyExtAppsProtocol("// " + sdk), /LATEST_PROTOCOL_VERSION/);
});

test("only a unique, balanced 2026 schema builder can be pruned", () => {
  const prefix = 'const text = "function buildSchemas2026() {}"; function buildSchemas2025(){return 1}\n';
  const body = 'function buildSchemas2026() { /* } */ if (ok && /}/.test(x) || /"/.test(x)) { return { s: "}", r: /}/ }; } return `${{x: "}"}.x}`; }';
  assert.equal(pruneBuildSchemas2026(prefix + body + "after()"),
    prefix + 'function buildSchemas2026(){throw new Error("MCP 2026-07-28 disabled")}after()');
  for (const bad of [prefix, body + body, body.slice(0, -1)]) {
    assert.throws(() => pruneBuildSchemas2026(bad), /buildSchemas2026|Unbalanced/);
  }
});

test("Zod stubs reject missing, extra or renamed exports before tree shaking", () => {
  const read = name => fs.readFileSync(new URL("../node_modules/zod/v4/core/" + name + ".js", import.meta.url), "utf8");
  const toJSON = read("to-json-schema"), processors = read("json-schema-processors");
  for (const [stub, input] of [[stubToJSONSchema, toJSON], [stubJSONSchemaProcessors, processors]]) {
    assert.throws(() => stub(""), /Missing Zod exports/);
    assert.throws(() => stub(input + "\nexport const added = 1;"), /Unexpected Zod export/);
  }
  assert.throws(() => stubToJSONSchema(toJSON.replace("as process }", "as other }")), /Zod export/);
  assert.throws(() => stubToJSONSchema(toJSON.trimEnd().slice(0, -1) + ", extra = 1;"), /Unexpected Zod export/);
  assert.throws(() => stubJSONSchemaProcessors(processors.replace("stringProcessor", "otherProcessor")), /Zod export/);
  assert.throws(() => stubJSONSchemaProcessors(processors.replace("aggregateChecks(schema)", "aggregateChecks()")), /aggregateChecks/);
  const stub = stubJSONSchemaProcessors(processors);
  assert.match(stub, /export const allProcessors = \{\}/);
  assert.equal(stub.match(/export const \w+Processor = disabled;/g).length, 39);
});

test("a skipped vendor filter fails even if esbuild itself has no errors", async () => {
  await assert.rejects(build({ stdin: { contents: "export const ok = true" }, plugins: [appPlugin()],
    bundle: true, write: false, logLevel: "silent" }), /Unexpected App vendor transform counts/);
});

async function bundleFixture() {
  // Exercise the production plugin without shipping any test/debug globals.
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(new URL("../", import.meta.url)),
      contents: `export * from "./app/i18n.mjs";
        export { auditStatus } from "./app/health.mjs";
        export { App } from "@modelcontextprotocol/ext-apps";
        export { string, number, bigint, object, boolean } from "zod";` },
    plugins: [appPlugin()], bundle: true, minify: true, write: false, format: "esm", target: "es2022",
    legalComments: "none", drop: ["debugger"], pure: ["console.debug", "console.log", "console.warn"],
  });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

let fixture;
const bundled = () => fixture ??= bundleFixture();

test("source and minified App share every bilingual key, error, placeholder and live binding", async t => {
  const built = await bundled();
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
        assert.equal(api.t(index + 1), expected);
      }
      for (const [code, key] of Object.entries(source.errors)) {
        if (api === built) assert.ok(Number.isInteger(api.errors[code]) && api.errors[code] >= 1);
        assert.equal(api.errorLabel(code), english ? source.en[key] : key);
      }
      assert.equal(api.errorLabel("toString", "设置"), english ? "Settings" : "设置");
      assert.equal(api.t("0"), "0");
      assert.equal(api.t("1"), "1");
      for (const invalid of [0, -1, 1.5, entries.length + 1]) assert.equal(api.t(invalid), String(invalid));
      assert.equal(api.t("未收录 {0}", "设置"), "未收录 设置");
      assert.equal(text.data, english ? "Settings" : "设置");
      assert.equal(label.textContent, english ? "Selection Settings" : "选区 设置");
      assert.equal(button.title, english ? "Remove B" : "移除 C");
      assert.deepEqual(user.map(n => n.textContent), ["设置", "D:/图库/设置", "移除 {0}"]);
      if (api === built) assert.equal(api.auditStatus({ ok: true }).title, english ? "Vault verified" : "全库校验通过");
    }
  }
});

test("pruned Zod retains Standard Schema validation and string, number and bigint checks", async () => {
  const z = await bundled();
  const text = z.string().email().min(4).max(31);
  const number = z.number().int().min(-2).max(33);
  const bigint = z.bigint().min(-3n).max(13n);
  assert.deepEqual([text.format, text.minLength, text.maxLength], ["email", 4, 31]);
  assert.deepEqual([number.isInt, number.minValue, number.maxValue], [true, -2, 33]);
  assert.deepEqual([bigint.minValue, bigint.maxValue], [-3n, 13n]);
  const standard = number["~standard"];
  assert.deepEqual(await standard.validate(2), { value: 2 });
  assert.ok((await standard.validate(2.5)).issues.length);
  assert.throws(() => number.toJSONSchema(), /zod json-schema disabled/);
  assert.throws(() => standard.jsonSchema.input(), /zod json-schema disabled/);
  assert.throws(() => standard.jsonSchema.output(), /zod json-schema disabled/);
});

test("pruned App negotiates, receives host notifications and validates tool and extension results", { timeout: 10000 }, async t => {
  const { App, object, boolean } = await bundled();
  const createApp = () => new App({ name: "IRIS Vault", version: "test" }, {}, { autoResize: false, webMcpBridge: false });
  const app = createApp();
  const context = { theme: "light", locale: "zh-CN" }, capabilities = { updateModelContext: { text: {} } };
  const content = [{ type: "text", text: "ok" }];
  const responses = {
    "ui/initialize": { protocolVersion: "2026-01-26", hostInfo: { name: "test", version: "1" },
      hostContext: context, hostCapabilities: capabilities },
    "tools/call": { content, structuredContent: { ok: true } },
    "ui/update-model-context": {},
    "com.google.antigravity/toggle-aux-pane": { isError: false },
  };
  const sent = [];
  const createTransport = () => ({
    async start() {},
    async close() { this.onclose?.(); },
    async send(message) {
      sent.push(message);
      if (message.id === undefined) return;
      assert.ok(Object.hasOwn(responses, message.method), message.method);
      this.onmessage({ jsonrpc: "2.0", id: message.id, result: responses[message.method] });
    },
  });
  const transport = createTransport();
  const changed = new Promise(resolve => { app.onhostcontextchanged = resolve; });
  const tool = new Promise(resolve => { app.ontoolresult = resolve; });
  t.after(() => app.close());
  await app.connect(transport);
  assert.deepEqual(sent.map(m => m.method), ["ui/initialize", "ui/notifications/initialized"]);
  assert.equal(sent[0].params.protocolVersion, "2026-01-26");
  assert.deepEqual(app.getHostContext(), context);
  assert.deepEqual(app.getHostCapabilities(), capabilities);
  transport.onmessage({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "dark" } });
  transport.onmessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content } });
  assert.deepEqual(await changed, { theme: "dark" });
  assert.deepEqual(app.getHostContext(), { ...context, theme: "dark" });
  assert.deepEqual((await tool).content, content);

  const open = { name: "iris_app_open", arguments: {} };
  assert.deepEqual((await app.callServerTool(open)).structuredContent, { ok: true });
  assert.equal(sent.at(-1).params.name, open.name);
  await app.updateModelContext({ content });
  assert.equal(sent.at(-1).method, "ui/update-model-context");
  assert.deepEqual(sent.at(-1).params.content, content);
  const request = { method: "com.google.antigravity/toggle-aux-pane", params: { tabType: "fileView" } };
  const acknowledgement = object({ isError: boolean() });
  assert.deepEqual(await app.request(request, acknowledgement), { isError: false });
  responses[request.method] = { isError: "no" };
  await assert.rejects(app.request(request, acknowledgement), /invalid result/i);
  responses["tools/call"] = { content: "bad" };
  await assert.rejects(app.callServerTool(open), /invalid result/i);
  responses["ui/initialize"].hostContext = { theme: "not-a-theme" };
  await assert.rejects(createApp().connect(createTransport()), /invalid result/i);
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
