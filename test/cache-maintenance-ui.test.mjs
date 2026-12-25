import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { setLocale } from "../app/i18n.mjs";
import { find, mountApp } from "./app-fixture.mjs";

const policy = {
  crops: { limit: 83, source: "default" },
  thumbs: { limit: 0, source: "env" },
  thumbBytes: { limit: 10241, source: "explicit" },
};
const crops = { cleared: 2, bytesCleared: 87654, skippedProtected: 3, skippedActive: 4, skippedUnsafe: 5, failed: 6 };
const thumbs = { cleared: 7, bytesCleared: 456, skippedProtected: 0, skippedActive: 0, skippedUnsafe: 0, failed: 0 };
const ok = data => ({ content: [], structuredContent: { ok: true, data } });
const fail = code => ({ content: [], isError: true, structuredContent: { ok: false, error: { code } } });
const text = node => [node.textContent, ...(node.children ?? []).map(text)].join(" ").trim();
const clear = (n, target) => find(n.health, "btn clear-" + target);

// The drawer parses its own trusted HTML lazily. Supply only the selectors
// actually present in that shell; the real code builds all dynamic controls.
function drawer(t) {
  const make = document.createElement;
  const previous = globalThis.Option;
  globalThis.Option = function (_, value) { return { ...make(), value }; };
  t.after(() => { if (previous) globalThis.Option = previous; else delete globalThis.Option; });
  document.createDocumentFragment = make;
  document.createElement = tag => {
    const node = make();
    if (tag === "dialog") {
      const fields = new Map();
      node.showModal = () => { node.open = true; };
      node.close = () => { node.open = false; };
      node.querySelector = selector => {
        if (!node.innerHTML.includes(selector.startsWith(".") ? selector.slice(1) : "<" + selector)) return null;
        if (!fields.has(selector)) {
          const field = make();
          field.className = selector.slice(1);
          field.add = field.append;
          field.rows = [];
          fields.set(selector, field);
          node.append(field);
        }
        return fields.get(selector);
      };
    }
    return node;
  };
}

async function mount(t, overrides = {}) {
  const writes = [], reads = [];
  const state = { flag: 1, kind: "existing" };
  const server = {
    version: "0.3.2",
    settings: { vaultDir: "/fixture", vaultSource: "config", locale: "zh", hoverDwellMs: 0,
      revision: 17, vaultEpoch: 8, cachePolicy: policy, ...overrides },
    reply({ name, arguments: args }, result) {
      if (name === "iris_app_open" && state.flag !== undefined) {
        result._meta = { "agy-iris/governance": { cacheClear: state.flag } };
      }
      if (name === "iris_app_settings" && args.action === "preview") {
        if (state.error) return fail(state.error);
        return ok({ vaultDir: args.vaultDir + "-canonical", kind: state.kind, needsCreate: state.kind === "missing" });
      }
      if (name === "iris_app_health") {
        reads.push(args);
        return ok({ cachePolicy: policy, warnings: [], cropSlots: { used: 29, limit: 83, protected: 11 } });
      }
      if (name === "iris_app_logs") return ok({ items: [], total: 0, invalid: 0 });
      if (name === "iris_app_manage") {
        writes.push(args);
        if (state.error) return fail(state.error);
        return ok({ ok: true, action: "clearCache", target: args.target, crops, thumbs, partial: args.target !== "thumbs" });
      }
      return result;
    },
  };
  const app = await mountApp(t, { server });
  t.after(() => setLocale("zh"));
  drawer(t);
  async function health() {
    app.n["health-toggle"].onclick();
    await tick();
    assert.equal(app.n.health.hidden, false);
  }
  return { ...app, health, state, writes, reads, settings: app.barriers.settings };
}

test("Health gates cache writes on numeric capability 1 and revokes controls without another click", async t => {
  const { n, state, change, health, writes, reads } = await mount(t);
  state.flag = undefined;
  change("A", "focus");
  await tick();
  await health();
  for (const flag of [undefined, true, "1", 0, 1]) {
    state.flag = flag;
    change("A", "focus");
    await tick();
    for (const target of ["crops", "thumbs", "both"]) {
      const button = clear(n, target);
      assert.equal(!!button && !button.hidden && !button.disabled, flag === 1);
    }
  }
  const retired = clear(n, "both");
  state.flag = 0;
  change("A");
  await tick();
  await retired.onclick();
  assert.deepEqual(writes, []);
  assert.ok(reads.every(row => row.mode === "summary"));
});

test("Health and Settings show the same bilingual read-only policy, including zero and exact bytes", async t => {
  const { n, health, reads, writes, settings } = await mount(t);
  await n["settings-toggle"].onclick();
  const budget = find(n["settings-budget"], "cache-policy");
  assert.ok(budget);
  assert.ok(!clear(n, "both"));
  n["settings-close"].onclick();
  await health();
  const summary = find(n.health, "cache-policy");
  assert.ok(summary);
  for (const locale of ["zh", "en"]) {
    setLocale(locale);
    assert.equal(text(summary), text(budget));
    assert.match(text(n["settings-budget"]), locale === "zh" ? /健康与日志/ : /Health & logs/);
    assert.match(text(summary), locale === "zh" ? /只读.*83.*默认.*\b0\b.*环境变量.*10241 B.*显式/ :
      /read.only.*83.*default.*\b0\b.*env.*10241 B.*explicit/i);
    assert.match(text(n.health), locale === "zh" ? /保护.*11/ : /protected.*11/i);
  }
  assert.deepEqual(writes, []);
  assert.ok(settings.every(s => s.action === "get"));
  assert.deepEqual(reads, [{ mode: "summary", vaultEpoch: 8 }]);
});

test("Health sends only the chosen clear target, suppresses double clicks, renders exact counts, never verifies", async t => {
  const { n, health, writes, reads } = await mount(t);
  await health();
  for (const [target, label] of [["crops", "清理切片缓存"], ["thumbs", "清理缩略图缓存"], ["both", "清理全部缓存"]]) {
    const button = clear(n, target);
    assert.equal(button.textContent, label);
    const pending = button.onclick();
    await button.onclick();
    await pending;
    await tick();
    const result = find(n.health, "clear-result");
    assert.equal(result.dataset.tone, target === "thumbs" ? "ok" : "notice");
    assert.equal(text(result).includes("87654 B"), target !== "thumbs");
    assert.equal(text(result).includes("456 B"), target !== "crops");
    if (target !== "thumbs") assert.match(text(result), /清理 2 项.*保护中 3.*使用中 4.*不安全 5.*失败 6/);
    if (target !== "crops") assert.match(text(result), /清理 7 项.*保护中 0.*使用中 0.*不安全 0.*失败 0/);
  }
  setLocale("en");
  assert.match(text(find(n.health, "clear-result")), /87654 B.*protected.*3.*active.*4.*unsafe.*5.*failed.*6.*456 B/i);
  assert.deepEqual(writes, ["crops", "thumbs", "both"].map(target => ({ action: "clearCache", vaultEpoch: 8, target })));
  assert.deepEqual(reads, Array(4).fill({ mode: "summary", vaultEpoch: 8 }));
});

test("Health shows busy and unsafe failures without auto-retrying or running verification", async t => {
  const { n, health, state, writes, reads } = await mount(t);
  await health();
  for (const [error, en] of [["CACHE_BUSY", /busy/i], ["CACHE_UNSAFE", /unsafe/i]]) {
    setLocale("zh");
    state.error = error;
    await clear(n, "crops").onclick();
    await tick();
    const result = find(n.health, "clear-result");
    assert.match(text(result), /忙|安全/);
    setLocale("en");
    assert.match(text(result), en);
  }
  assert.equal(writes.length, 2);
  assert.ok(reads.every(row => row.mode === "summary"));
});

for (const [vaultSource, zh, en] of [
  ["default", "默认值", "Default"], ["config", "配置文件", "Config file"],
  ["env", "环境变量", "Environment"], ["explicit", "显式指定", "Explicit"],
]) {
  test("Settings displays active vault and enforces source override: " + vaultSource, async t => {
    const vaultOverridden = ["explicit", "env"].includes(vaultSource);
    const { n, settings } = await mount(t, { vaultSource, vaultOverridden });
    await n["settings-toggle"].onclick();
    assert.equal(n["vault-active"].textContent, "/fixture");
    assert.equal(n["vault-source"].textContent, zh);
    setLocale("en");
    assert.equal(n["vault-source"].textContent, en);
    assert.equal(n["vault-override"].hidden, !vaultOverridden);
    assert.equal(n["vault-dir"].readOnly, vaultOverridden);
    if (vaultOverridden) {
      assert.match(n["vault-override"].textContent, vaultSource === "env" ? /AGY_IRIS_VAULT/ : /launch argument/);
      assert.equal(n["vault-preview"].disabled, true);
      assert.equal(n["vault-switch"].disabled, true);
      await n["vault-preview"].onclick();
      await n["vault-switch"].onclick();
    }
    assert.ok(settings.every(row => row.action === "get"));
  });
}

test("Settings badges and canonical preview follow each draft; only a confirmed missing path creates a vault", async t => {
  const { n, state, settings } = await mount(t);
  await n["settings-toggle"].onclick();
  const dir = n["vault-dir"], badge = n["vault-result"], change = n["vault-switch"], create = n["vault-create"];
  for (const [kind, value, zh, en] of [
    ["existing", "C:\\Work\\Library", "现有资料库", /Existing vault/],
    ["empty", "\\\\server\\share name", "空目录", /Empty directory/],
    ["missing", "/new path", "目录不存在，将新建", /Missing directory/],
  ]) {
    state.kind = kind;
    setLocale("zh");
    dir.value = value;
    dir.oninput();
    assert.equal(change.disabled, true);
    assert.equal(create.checked, false);
    assert.equal(n["vault-canonical"].textContent, "");
    const pending = n["vault-preview"].onclick();
    assert.equal(badge.dataset.kind, "checking");
    await pending;
    assert.equal(badge.dataset.kind, kind);
    assert.equal(badge.textContent, zh);
    setLocale("en");
    assert.match(badge.textContent, en);
    assert.equal(n["vault-canonical"].textContent, value + "-canonical");
    assert.equal(n["vault-active"].textContent, "/fixture");
    assert.equal(change.disabled, kind === "missing");
    assert.equal(n["create-option"].hidden, kind !== "missing");
    assert.deepEqual(settings.at(-1), { action: "preview", vaultDir: value, vaultEpoch: 8 });
  }
  await change.onclick();
  assert.equal(settings.some(row => row.action === "update"), false);
  create.checked = true;
  create.onchange();
  assert.equal(change.disabled, false);
  dir.value = "/a different path";
  dir.oninput();
  assert.equal(create.checked, false);
  assert.equal(change.disabled, true);
  await n["vault-preview"].onclick();
  create.checked = true;
  create.onchange();
  await change.onclick();
  assert.deepEqual(settings.filter(row => row.action === "update"), [{
    action: "update", expectedRevision: 17, vaultEpoch: 8, vaultDir: "/a different path-canonical", createIfMissing: true,
  }]);
});

test("Settings debounces live path checks, cancels obsolete drafts and never joins multiline pastes", async t => {
  const { n, settings } = await mount(t);
  await n["settings-toggle"].onclick();
  const timers = new Set(), start = setTimeout, cancel = clearTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms !== 350) return start(fn, ms, ...args);
    timers.add(fn);
    return fn;
  });
  t.mock.method(globalThis, "clearTimeout", id => { if (!timers.delete(id)) cancel(id); });
  const dir = n["vault-dir"], badge = n["vault-result"];
  function paste(value) {
    let prevented = false;
    dir.onpaste({ preventDefault() { prevented = true; }, clipboardData: { getData: () => value } });
    assert.equal(prevented, true);
  }
  dir.value = "/obsolete";
  dir.oninput();
  paste('"C:\\New folder"');
  assert.equal(dir.value, "C:\\New folder");
  assert.equal(timers.size, 1);
  await [...timers][0]();
  assert.equal(badge.dataset.kind, "existing");
  assert.deepEqual(settings.filter(row => row.action === "preview"), [{
    action: "preview", vaultDir: "C:\\New folder", vaultEpoch: 8,
  }]);
  assert.equal(n["vault-switch"].disabled, false);
  paste("/first\n/second");
  assert.equal(badge.dataset.kind, "invalid");
  assert.match(badge.textContent, /单行/);
  assert.equal(n["vault-switch"].disabled, true);
  await n["vault-switch"].onclick();
  for (const path of ["relative/folder", "/" + "x".repeat(4096), "/wrong\u202e"]) {
    dir.value = path;
    dir.oninput();
    assert.equal(n["vault-preview"].disabled, true);
    assert.equal(badge.dataset.kind, "invalid");
    assert.equal(timers.size, 0);
  }
  assert.equal(settings.some(row => row.action === "update"), false);
  dir.value = "/queued";
  dir.oninput();
  n["settings-close"].onclick();
  assert.equal(timers.size, 0);
});

test("a stale or rejected path check never enables switching; an empty directory needs no creation flag", async t => {
  const { n, state, settings } = await mount(t);
  await n["settings-toggle"].onclick();
  const dir = n["vault-dir"], badge = n["vault-result"];
  dir.value = "/first";
  dir.oninput();
  const pending = n["vault-preview"].onclick();
  dir.value = "/second";
  dir.oninput();
  await pending;
  assert.equal(n["vault-canonical"].textContent, "");
  assert.equal(n["vault-switch"].disabled, true);
  state.error = "VAULT_INVALID";
  await n["vault-preview"].onclick();
  assert.equal(n["vault-switch"].disabled, true);
  assert.equal(badge.dataset.kind, "invalid");
  assert.match(badge.textContent, /不可用|不安全/);
  setLocale("en");
  assert.match(badge.textContent, /unavailable|unsafe/i);
  state.error = undefined;
  state.kind = "empty";
  await n["vault-preview"].onclick();
  await n["vault-switch"].onclick();
  assert.deepEqual(settings.filter(row => row.action === "update"), [{
    action: "update", expectedRevision: 17, vaultEpoch: 8, vaultDir: "/second-canonical",
  }]);
});
