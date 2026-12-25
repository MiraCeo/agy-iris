import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { setLocale } from "../app/i18n.mjs";
import { createViewer } from "../app/viewer.mjs";
import { dom, find, image } from "./app-fixture.mjs";

const text = node => [node.textContent, ...node.children.map(text)].join(" ");
const sha256 = "012abc345def" + "a".repeat(52), short = sha256.slice(0, 12);
const valid = {
  ok: true, action: "previewDelete", sha256, shortId: sha256.slice(0, 8), confirmShortId: short,
  width: 2048, height: 1536, bytes: 2100457, userTitle: "设置", aiTitle: "<img>user content",
  originalNames: ["image.png", "Screenshot (1).png"], projects: ["Group A", "Group B"],
  conversationIds: ["123", "x".repeat(4096) + "-tail"], conversationAliases: [null, "Alias <B>"],
  sourceCount: 3, observationCount: 13, protectedCropCount: 0, protectedCropRetryAfterMs: 0,
  noteRev: "b".repeat(64), expiresInMs: 120000,
};
const committed = { ok: true, action: "confirmDelete", sha256, deleteCommitted: true, indexUpdated: true,
  noteRemoved: true, cacheCleared: true, pendingRecovery: false, retryable: false };
const error = (code, details) => { throw Object.assign(new Error("private"), { code, details: { code, ...details } }); };

async function setup(t, canDelete = true) {
  const { viewer: root } = dom(t), paneId = randomUUID();
  document.body.append(root);
  const create = document.createElement;
  let dialog;
  t.mock.method(document, "createElement", tag => {
    const element = create(tag);
    if (tag === "dialog") {
      dialog = element;
      element.showModal = () => { element.open = true; };
      element.close = () => { element.open = false; };
    }
    return element;
  });
  const calls = [], notices = [], removed = [];
  const state = {
    preview: () => ({ ...valid, confirmToken: String(calls.length).padStart(64, "0") }),
    submit: () => committed,
  };
  const viewer = createViewer({ root, aux: false, paneId, canDelete,
    notify: message => notices.push(message), onDeleted: (...args) => removed.push(args),
    async call(name, args) {
      if (name === "detail") return { ...image, sha256, image, sources: [], observations: [], obsTotal: 0, truncated: true };
      assert.equal(name, "manage");
      calls.push(args);
      return args.action === "previewDelete" ? state.preview() : state.submit();
    },
  });
  t.after(() => { viewer.close(); setLocale("zh"); });
  setLocale("zh");
  await viewer.open(sha256);
  const entry = () => find(root, "btn delete-record");
  const get = key => find(dialog, "delete-" + key);
  const btn = key => find(dialog, "btn delete-" + key);
  function type(value) {
    get("code").value = value;
    get("code").oninput();
  }
  return { viewer, paneId, calls, notices, removed, state, entry, get, btn, type, dialog: () => dialog };
}

test("viewer shows full, literal bilingual provenance; exact code only, no implicit submit, default cancel", async t => {
  const { paneId, entry, dialog, get, btn, type, calls, removed } = await setup(t);
  assert.equal(entry().textContent, "删除记录");
  await entry().onclick();
  assert.deepEqual(calls, [{ action: "previewDelete", sha256, paneId }]);
  assert.ok(btn("cancel").focused && btn("cancel").autofocus);
  assert.ok(btn("confirm").disabled);
  assert.equal(get("force").checked, false);
  assert.ok(get("grace").hidden);
  assert.equal(btn("confirm").textContent, "永久删除");
  assert.match(text(dialog()), /整个资料库.*无法撤销/);
  setLocale("en");
  const body = text(dialog());
  assert.match(body, /entire vault.*cannot be undone/);
  assert.match(body, /Sources: 3 · Observations: 13/);
  for (const raw of [valid.userTitle, valid.aiTitle, ...valid.originalNames, ...valid.projects, ...valid.conversationIds,
    "Alias <B>", short, "2048 × 1536", "2100457 B", "Delete record", "Delete permanently"]) assert.ok(body.includes(raw));
  assert.ok(!body.includes(valid.noteRev) && !body.includes("0000".repeat(8)));
  const submit = btn("confirm");
  for (const bad of ["", short.slice(0, -1), short.toUpperCase(), short + " ", " " + short, sha256]) {
    type(bad);
    assert.ok(submit.disabled);
    await submit.onclick();
  }
  type(short);
  assert.equal(submit.disabled, false);
  assert.equal(submit.type, "button");
  get("code").onkeydown?.({ key: "Enter" });
  dialog().onkeydown?.({ key: "Delete" });
  assert.equal(calls.length, 1);
  btn("cancel").onclick();
  assert.equal(dialog().open, false);
  await submit.onclick();
  assert.equal(calls.length, 1);
  await entry().onclick();
  assert.equal(get("code").value, "");
  type(short);
  get("force").checked = true; // a hidden field cannot opt in
  await btn("confirm").onclick();
  assert.deepEqual(calls.at(-1), { action: "confirmDelete", sha256, paneId,
    expectedRev: valid.noteRev, confirmToken: "2".padStart(64, "0"), forceProtectedCrops: false });
  assert.deepEqual(removed, [[sha256, committed]]);
});

test("A3: explicit opt-in, busy consumes the token; fresh review requires fresh input, no automatic requests", async t => {
  const { state, entry, get, btn, type, calls, removed } = await setup(t);
  const preview = state.preview;
  state.preview = () => ({ ...preview(), protectedCropCount: 1, protectedCropRetryAfterMs: 3111 });
  await entry().onclick();
  assert.equal(get("grace").hidden, false);
  assert.equal(get("force").checked, false);
  assert.match(text(get("grace")), /强制跳过 5 秒切片保护窗.*4 秒/);
  get("force").checked = true;
  btn("cancel").onclick();
  await entry().onclick();
  assert.equal(get("force").checked, false);
  get("force").checked = true;
  type(short);
  state.submit = () => error("DELETE_BUSY");
  await btn("confirm").onclick();
  assert.equal(calls.at(-1).forceProtectedCrops, true);
  assert.match(get("status").textContent, /前台任务.*上传/);
  assert.ok(get("grace").hidden);
  setLocale("en");
  assert.match(get("status").textContent, /active tasks.*uploads.*commits/);
  state.preview = preview;
  await btn("refresh").onclick();
  type(short);
  state.submit = () => error("DELETE_BUSY", { retryAfterMs: 2500 });
  await btn("confirm").onclick();
  const first = calls.at(-1);
  assert.equal(first.forceProtectedCrops, false);
  assert.equal(get("grace").hidden, false);
  assert.equal(get("force").checked, false);
  assert.match(text(get("grace")), /Force skip 5s crop protection window.*3 s/);
  assert.equal(btn("refresh").hidden, false);
  await btn("confirm").onclick();
  await tick();
  assert.equal(calls.length, 5);
  get("force").checked = true;
  state.preview = () => ({ ...preview(), protectedCropCount: 1, protectedCropRetryAfterMs: 1400 });
  await btn("refresh").onclick();
  assert.equal(get("code").value, "");
  assert.ok(btn("confirm").disabled);
  state.submit = () => committed;
  type(short);
  await btn("confirm").onclick();
  assert.equal(calls.length, 7);
  assert.notEqual(calls.at(-1).confirmToken, first.confirmToken);
  assert.equal(calls.at(-1).forceProtectedCrops, true);
  assert.deepEqual(removed, [[sha256, committed]]);
});

test("malformed and oversized previews never authorize a delete, even after a complete earlier preview", async t => {
  const { entry, state, btn, get, calls, type } = await setup(t);
  const preview = state.preview;
  setLocale("en");
  await entry().onclick();
  assert.equal(btn("confirm").hidden, false);
  btn("cancel").onclick();
  for (const patch of [{ truncated: true }, { sha256: "c".repeat(64) }, { confirmShortId: short.slice(1) },
    { originalNames: undefined }, { conversationAliases: [] }, { confirmToken: null }, null]) {
    state.preview = () => patch ? { ...preview(), ...patch } : error("DELETE_PREVIEW_TOO_LARGE");
    await entry().onclick();
    assert.match(get("status").textContent, /full record history/);
    assert.equal(btn("confirm").hidden, true);
    type(short);
    await btn("confirm").onclick();
    btn("cancel").onclick();
  }
  assert.ok(calls.every(c => c.action === "previewDelete"));
});

for (const [reason, label] of [["DELETE_TOKEN_EXPIRED", /expired/], ["DELETE_CONFLICT", /changed/]]) {
  test(reason + " can only start over from a manually requested preview", async t => {
    const { entry, state, get, btn, type, calls } = await setup(t);
    state.submit = () => error(reason);
    await entry().onclick();
    type(short);
    await btn("confirm").onclick();
    assert.match(get("status").textContent, /重新预览/);
    setLocale("en");
    assert.match(get("status").textContent, label);
    assert.ok(!get("status").textContent.includes("private"));
    assert.equal(btn("refresh").hidden, false);
    await btn("confirm").onclick();
    assert.equal(calls.length, 2);
    await btn("refresh").onclick();
    assert.ok(btn("confirm").disabled);
    assert.equal(calls.at(-1).action, "previewDelete");
  });
}

test("capability loss or viewer close retires live dialogs, stale entries, late previews and armed buttons", async t => {
  const { entry, state, viewer, btn, get, dialog, type, calls } = await setup(t, false);
  assert.equal(entry(), undefined);
  viewer.setDelete(true);
  const old = entry(), preview = state.preview;
  let finish;
  state.preview = () => new Promise(resolve => { finish = () => resolve(preview()); });
  const waiting = old.onclick();
  viewer.setDelete(false);
  assert.equal(entry(), undefined);
  assert.equal(dialog().open, false);
  finish();
  await waiting;
  assert.equal(btn("confirm").hidden, true);
  viewer.setDelete(true);
  await old.onclick();
  assert.equal(calls.length, 1);
  state.preview = preview;
  await entry().onclick();
  type(short);
  assert.equal(get("code").value, short);
  viewer.close();
  await btn("confirm").onclick();
  assert.equal(calls.length, 2);
});

for (const failure of [true, false]) {
  test("committed recovery receipt survives a retired viewer and never offers replay: error=" + failure, async t => {
    const { entry, state, type, btn, dialog, viewer, calls, notices, removed } = await setup(t);
    let finish;
    const receipt = { ...committed, pendingRecovery: true, noteRemoved: false };
    state.submit = () => new Promise((resolve, reject) => {
      finish = () => failure ? reject(Object.assign(new Error("private"), { details: receipt })) : resolve(receipt);
    });
    await entry().onclick();
    type(short);
    const submit = btn("confirm");
    const sent = submit.onclick();
    dialog().oncancel({ preventDefault() {} });
    assert.ok(dialog().open && submit.disabled && btn("cancel").disabled);
    await submit.onclick();
    viewer.close();
    finish();
    await sent;
    assert.deepEqual(removed, [[sha256, receipt]]);
    assert.match(notices.at(-1)(), /已删除.*rebuild-index.*请勿/);
    setLocale("en");
    assert.match(notices.at(-1)(), /deleted.*rebuild-index.*Do not repeat/);
    assert.equal(calls.length, 2);
  });
}
