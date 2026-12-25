import assert from "node:assert/strict";
import test from "node:test";
import { setLocale } from "../app/i18n.mjs";
import { createSettings } from "../app/settings.mjs";
import { dom } from "./app-fixture.mjs";

const prefs = { revision: 7, vaultDir: "/fixture", vaultSource: "config", vaultOverridden: false,
  locale: "zh", hoverDwellMs: 400 };
const sample = { capabilities: { settings: true }, settingsRevision: 7 };

function fixture(t, reply, aux = false) {
  const n = dom(t), calls = [], routes = [];
  document.body.append(...Object.values(n));
  const page = createSettings({
    aux, hostLocale: () => "zh", blocked: () => false,
    call(name, args, signal) {
      assert.equal(name, "settings");
      calls.push(args);
      return reply(args, signal);
    },
    onBack: () => routes.push("back"), onHealth: () => routes.push("health"),
    notify: assert.fail, reload: assert.fail,
  });
  t.after(() => page.destroy());
  return { n, calls, routes, page };
}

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
