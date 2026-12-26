import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { en, setLocale } from "../app/i18n.mjs";
import { getShowSeconds, setShowSeconds } from "../app/pills.mjs";
import { createSettings } from "../app/settings.mjs";
import { dom } from "./app-fixture.mjs";

const prefs = { revision: 7, vaultDir: "/fixture", vaultSource: "config", vaultOverridden: false,
  locale: "zh", hoverDwellMs: 400 };
const sample = { capabilities: { settings: true }, settingsRevision: 7 };

function fixture(t, reply, aux = false, onDisplayChange) {
  const n = dom(t), calls = [], routes = [];
  document.body.append(...Object.values(n));
  const page = createSettings({
    aux, hostLocale: () => "zh", blocked: () => false, onDisplayChange,
    call(name, args, signal) {
      assert.equal(name, "settings");
      calls.push(args);
      return reply(args, signal);
    },
    onBack: () => routes.push("back"), onHealth: () => routes.push("health"),
    notify: assert.fail, reload: assert.fail,
  });
  t.after(() => page.destroy());
  t.after(() => setShowSeconds(true));
  return { n, calls, routes, page };
}

test("Display rows use stable option values and translated labels", () => {
  const html = readFileSync(new URL("../app/index.html", import.meta.url), "utf8");
  const display = html.match(/<section id="settings-display">([\s\S]*?)<\/section>/)[1];
  const sizes = [["small", "小"], ["medium", "中"], ["large", "大"]];
  for (const [id, title, choices] of [
    ["grid-size-global", "全页卡片尺寸", sizes],
    ["grid-size-aux", "辅栏卡片尺寸", sizes],
    ["show-seconds", "时间与命名精度", [["true", "显示秒（HH:mm:ss）"], ["false", "精简（HH:mm）"]]],
  ]) {
    const row = display.match(new RegExp('<label>([^<]+)<select id="' + id + '">([\\s\\S]*?)</select>\\s*</label>'));
    assert.equal(row[1].trim(), title);
    assert.deepEqual(Array.from(row[2].matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g),
      ([, value, label]) => [value, label]), choices);
    for (const key of [title, ...choices.map(([, label]) => label)]) assert.match(en[key], /[a-z]/i, key);
  }
});

const displayIds = ["grid-size-global", "grid-size-aux", "show-seconds"];
for (const aux of [false, true]) {
  test("Display changes immediately, saving only the edited preference: " + (aux ? "aux" : "global"), async t => {
    let saved = { ...prefs, gridSizeGlobal: "large", gridSizeAux: "small", showSeconds: false };
    const renders = [];
    const { page, calls, n } = fixture(t, ({ action, expectedRevision, ...patch }) => {
      if (action === "update") saved = { ...saved, ...patch, revision: saved.revision + 1 };
      return saved;
    }, aux, () => renders.push([document.body.dataset.cardSize, getShowSeconds()]));
    const controls = displayIds.map(id => n[id]);
    const checkDisabled = disabled => controls.forEach(control => assert.equal(control.disabled, disabled));
    checkDisabled(true);
    await page.observe(sample);
    assert.deepEqual(renders, [[aux ? "small" : "large", false]]);
    checkDisabled(true);
    await page.show();
    checkDisabled(false);
    assert.deepEqual(controls.map(control => control.value), ["large", "small", "false"]);

    for (const [control, value, patch, size, seconds] of [
      [controls[0], "medium", { gridSizeGlobal: "medium" }, aux ? "small" : "medium", false],
      [controls[1], "large", { gridSizeAux: "large" }, aux ? "large" : "medium", false],
      [controls[2], "true", { showSeconds: true }, aux ? "large" : "medium", true],
      [controls[2], "false", { showSeconds: false }, aux ? "large" : "medium", false],
    ]) {
      const expectedRevision = saved.revision;
      control.value = value;
      renders.length = 0;
      const pending = control.onchange();
      assert.deepEqual(renders, [[size, seconds]]);
      assert.deepEqual(calls.at(-1), { action: "update", expectedRevision, ...patch });
      checkDisabled(true);
      await pending;
      checkDisabled(false);
      assert.deepEqual(renders.at(-1), [size, seconds]);
      assert.equal(control.value, value);
    }
    page.hide();
    checkDisabled(true);
  });
}

test("Older settings default to medium and seconds, and a failed save restores the display", async t => {
  const { page, n } = fixture(t, ({ action }) => {
    if (action === "update") throw new Error("offline");
    return prefs;
  });
  await page.observe(sample);
  await page.show();
  const defaults = () => {
    assert.deepEqual(displayIds.map(id => n[id].value), ["medium", "medium", "true"]);
    assert.equal(document.body.dataset.cardSize, "medium");
    assert.equal(getShowSeconds(), true);
  };
  defaults();
  for (const [id, value] of [["grid-size-global", "large"], ["show-seconds", "false"]]) {
    n[id].value = value;
    await n[id].onchange();
    assert.match(n["settings-status"].textContent, /设置保存失败/);
    defaults();
  }
});

test("Settings adopts an outstanding host read and blocks navigation only once visible", async t => {
  let finish;
  const { page, n, calls, routes } = fixture(t, () => new Promise(resolve => { finish = resolve; }));
  const background = page.observe(sample);
  assert.equal(page.pending, false);
  const opening = page.show();
  assert.equal(page.pending, true);
  assert.equal(n["settings-back"].disabled, true);
  n["settings-back"].onclick();
  n["settings-health"].onclick();
  n["settings-nav-display"].onclick();
  assert.equal(n["settings-display"].hidden, true);
  assert.deepEqual(routes, []);
  finish(prefs);
  await Promise.all([background, opening]);
  assert.deepEqual(calls, [{ action: "get" }]);
  assert.equal(page.pending, false);
  assert.equal(n["settings-back"].disabled, false);
  n["settings-nav-cache"].onclick();
  n["settings-health"].onclick();
  assert.deepEqual(routes, ["health"]);
});

test("Suspension aborts an in-flight preview even if the reply arrives after returning to the same path", async t => {
  let release, request;
  const { page, n, calls } = fixture(t, ({ action }, signal) => {
    if (action === "preview") {
      request = signal;
      return new Promise(resolve => { release = resolve; });
    }
    return prefs;
  });
  await page.observe(sample);
  await page.show();
  n["vault-dir"].value = "/draft";
  n["vault-dir"].oninput();
  const pending = n["vault-preview"].onclick();
  n["settings-nav-cache"].onclick();
  n["settings-content"].scrollTop = 35;
  page.hide();
  assert.equal(request.aborted, true);
  n["settings-content"].scrollTop = 0;
  await page.observe({ ...sample, settingsRevision: 8 });
  await page.show();
  assert.equal(n["settings-content"].scrollTop, 35);
  assert.equal(n["settings-nav-cache"].attributes["aria-current"], "page");
  n["settings-nav-vault"].onclick();
  release({ vaultDir: "/draft", kind: "empty", needsCreate: false });
  await pending;
  assert.equal(n["vault-dir"].value, "/draft");
  assert.equal(n["vault-switch"].disabled, true);
  assert.equal(n["vault-canonical"].textContent, "");
  assert.deepEqual(calls.map(row => row.action), ["get", "get", "preview"]);
  n["settings-nav-display"].onclick();
  n["hover-dwell"].value = "200";
  await n["hover-dwell"].onchange();
  assert.deepEqual(calls.at(-1), { action: "update", expectedRevision: 7, hoverDwellMs: 200 });
  page.hide();
  page.hide({ exit: true });
  await page.show();
  assert.equal(calls.at(-1).action, "get");
  assert.equal(n["vault-dir"].value, "/fixture");
  assert.equal(n["settings-vault"].hidden, false);
});

test("Aux Settings shows all groups and a bilingual cache hint, never a Health route", async t => {
  const { page, n, routes } = fixture(t, () => prefs, true);
  await page.observe(sample);
  await page.show();
  assert.equal(n["settings-nav"].hidden, true);
  for (const id of ["settings-vault", "settings-cache", "settings-display"]) assert.equal(n[id].hidden, false);
  assert.equal(n["settings-health"].hidden, true);
  n["settings-health"].onclick();
  assert.deepEqual(routes, []);
  const hint = n["settings-budget"].children.at(-1);
  assert.match(hint.textContent, /请在完整版的「健康与日志」中清理缓存/);
  setLocale("en");
  assert.match(hint.textContent, /Health & Log in the full-page app/);
  setLocale("zh");
});
