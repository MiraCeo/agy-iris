import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createDeleteCoordinator, isHighValue } from "../app/delete.mjs";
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
  sourceCount: 3, observationCount: 13, noteStatus: "overview", protectedCropCount: 0, protectedCropRetryAfterMs: 0,
  noteRev: "b".repeat(64), expiresInMs: 120000,
};
const committed = { ok: true, action: "confirmDelete", sha256, deleteCommitted: true, indexUpdated: true,
  noteRemoved: true, cacheCleared: true, pendingRecovery: false, retryable: false };
const error = (code, details) => { throw Object.assign(new Error("private"), { code, details: { code, ...details } }); };

async function setup(t, canDelete = true) {
  const { viewer: root } = dom(t), paneId = randomUUID();
  const { body } = document;
  body.append(root);
  const create = document.createElement;
  let dialog;
  const inputs = [];
  t.mock.method(document, "createElement", tag => {
    const element = create(tag);
    if (tag === "input") inputs.push(element);
    if (tag === "dialog") {
      dialog = element;
      element.showModal = () => { element.open = true; };
      element.close = () => { element.open = false; };
      element.remove = () => { body.children = body.children.filter(child => child !== element); };
    }
    return element;
  });
  const calls = [], signals = [], notices = [], removed = [];
  const state = {
    data: valid,
    preview: () => ({ ...state.data, confirmToken: String(calls.length).padStart(64, "0") }),
    submit: () => committed,
  };
  async function call(name, args, signal) {
    if (name === "detail") return { ...image, sha256, image, sources: [], observations: [], obsTotal: 0, truncated: true };
    assert.equal(name, "manage");
    calls.push(args);
    signals.push(signal);
    return args.action === "previewDelete" ? state.preview() : state.submit();
  }
  const notify = message => notices.push(message);
  const deletion = createDeleteCoordinator({ call, paneId, canDelete, notify, onDeleted: (...args) => removed.push(args) });
  const viewer = createViewer({ root, aux: false, call, canDelete, deletion, notify });
  t.after(() => { deletion.destroy(); viewer.close(); setLocale("zh"); });
  setLocale("zh");
  await viewer.open(sha256);
  const entry = () => find(root, "btn delete-record");
  const get = key => find(dialog, "delete-" + key);
  const btn = key => find(dialog, "btn delete-" + key);
  function enable(value) {
    deletion.setEnabled(value);
    viewer.setDelete(value);
  }
  return { viewer, paneId, calls, signals, notices, removed, state, entry, get, btn, inputs, deletion, enable, dialog: () => dialog };
}

const ordinary = { ...valid, observationCount: 0, noteStatus: "none", userTitle: "", aiTitle: "",
  conversationIds: ["single"], conversationAliases: ["Alias"], projects: ["Group A"] };

test("the Viewer and batch delete cannot replace each other's active review", async t => {
  const { calls, deletion, entry, dialog, btn } = await setup(t);
  const opener = entry(), items = [{ sha256, recordId: "f".repeat(64) }];
  await opener.onclick();
  const single = dialog();
  await deletion.openMany({ items, opener });
  assert.equal(dialog(), single);
  assert.equal(calls.length, 1);
  btn("cancel").onclick();
  await deletion.openMany({ items, opener });
  const batch = dialog();
  assert.ok(batch.open && batch !== single);
  await opener.onclick();
  assert.equal(dialog(), batch);
  assert.deepEqual(calls.map(c => c.action), ["previewDelete", "previewDelete"]);
  btn("cancel").onclick();
  assert.equal(document.activeElement, opener);
});

test("ordinary: one click without inputs; AI title, dimensions, byte size, sightings and blank title do not upgrade", async t => {
  const { paneId, entry, dialog, get, btn, inputs, calls, removed, state } = await setup(t);
  state.data = { ...ordinary, aiTitle: "Auto", userTitle: " \t\n", width: 17000, bytes: 10 ** 10, seenCount: 555 };
  assert.equal(isHighValue({ ...ordinary, aiTitle: "Auto" }), false);
  assert.equal(isHighValue(state.data), false);
  await entry().onclick();
  assert.ok(document.body.children.includes(dialog()));
  assert.equal(document.activeElement, btn("cancel"));
  assert.equal(btn("cancel").textContent, "取消");
  assert.equal(btn("confirm").textContent, "永久删除");
  assert.equal(btn("confirm").type, "button");
  assert.ok(btn("continue").hidden && btn("back").hidden);
  assert.ok(!btn("confirm").hidden && !btn("confirm").disabled);
  assert.deepEqual(inputs, []);
  setLocale("en");
  assert.equal(btn("confirm").textContent, "Delete permanently");
  assert.match(text(get("counts")), /Sources: 3/);
  assert.match(text(get("facts")), /17000 × 1536 px · 10000000000 B.*image.png.*Alias.*single/);
  await btn("confirm").onclick();
  assert.deepEqual(calls, [{ action: "previewDelete", sha256, paneId },
    { action: "confirmDelete", sha256, paneId, expectedRev: valid.noteRev, confirmToken: "1".padStart(64, "0") }]);
  assert.deepEqual(removed, [[sha256, committed]]);
  assert.equal(dialog().open, false);
});

for (const [trigger, patch] of [
  ["one observation", { observationCount: 1 }],
  ["overview note", { noteStatus: "overview" }],
  ["verified note", { noteStatus: "verified-1:1" }],
  ["two conversations", { conversationIds: ["a", "b"], conversationAliases: [null, null] }],
  ["two projects", { projects: ["A", "B"] }],
  ["user title", { userTitle: " custom " }],
  ["legacy preview without noteStatus", null],
]) {
  test("high-value: " + trigger + " alone requires a separate final confirmation", async t => {
    const { state, entry, btn, inputs, calls, removed } = await setup(t);
    state.data = { ...ordinary, ...patch };
    if (!patch) delete state.data.noteStatus;
    assert.equal(isHighValue(state.data), true);
    await entry().onclick();
    const next = btn("continue"), submit = btn("confirm");
    assert.ok(!next.hidden && submit.hidden && btn("back").hidden);
    assert.equal(next.textContent, "继续删除");
    assert.notEqual(next, submit);
    await submit.onclick();
    next.onclick();
    next.onclick();
    await submit.onclick({ detail: 2 });
    assert.equal(calls.length, 1);
    assert.ok(next.hidden && !submit.hidden && !btn("back").hidden);
    assert.equal(submit.textContent, "确认永久删除");
    assert.equal(submit.type, "button");
    assert.equal(btn("back").textContent, "上一步");
    assert.equal(document.activeElement, btn("cancel"));
    assert.deepEqual(inputs, []);
    await submit.onclick();
    assert.equal(calls.length, 2);
    assert.deepEqual(removed, [[sha256, committed]]);
  });
}

test("high-value: literal bilingual provenance, Back and Continue reuse one preview and refocus cancel", async t => {
  const { entry, dialog, get, btn, calls, removed } = await setup(t);
  const opener = entry();
  assert.equal(opener.textContent, "删除记录");
  await opener.onclick();
  const modal = dialog();
  assert.ok(btn("cancel").autofocus && document.activeElement === btn("cancel"));
  assert.match(text(modal), /整个资料库.*无法撤销/);
  setLocale("en");
  assert.equal(btn("continue").textContent, "Continue");
  assert.match(text(modal), /entire vault.*cannot be undone/);
  assert.match(text(modal), /Sources: 3 · Observations: 13/);
  for (const raw of [valid.userTitle, valid.aiTitle, ...valid.originalNames, ...valid.projects, ...valid.conversationIds,
    "Alias <B>", short, "2048 × 1536", "2100457 B", "Delete record"]) assert.ok(text(modal).includes(raw));
  assert.ok(!text(modal).includes(valid.noteRev) && !text(modal).includes("0000".repeat(8)));
  for (let i = 0; i < 2; i++) {
    get("body").scrollTop = 100;
    btn("continue").focus();
    btn("continue").onclick();
    assert.equal(document.activeElement, btn("cancel"));
    assert.equal(get("body").scrollTop, 0);
    assert.match(text(get("summary")), /Projects: 2 · Conversations: 2 · Observations: 13.*设置/);
    assert.equal(btn("back").textContent, "Back");
    assert.equal(btn("confirm").textContent, "Confirm permanent deletion");
    if (!i) {
      btn("back").onclick();
      assert.ok(!btn("continue").hidden && btn("confirm").hidden);
      await btn("confirm").onclick();
    }
  }
  assert.equal(dialog(), modal);
  assert.equal(calls.length, 1);
  await btn("confirm").onclick();
  assert.equal(calls.at(-1).confirmToken, "1".padStart(64, "0"));
  assert.deepEqual(removed, [[sha256, committed]]);
});

test("cancel returns focus to a connected opener and retires the token and stale dialog", async t => {
  const { entry, btn, dialog, calls } = await setup(t);
  const opener = entry();
  await opener.onclick();
  btn("continue").onclick();
  const stale = btn("confirm");
  btn("cancel").onclick();
  assert.equal(document.activeElement, opener);
  assert.equal(dialog().open, false);
  await opener.onclick();
  await stale.onclick();
  opener.isConnected = false;
  dialog().oncancel({ preventDefault() {} });
  assert.notEqual(document.activeElement, opener);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.action === "previewDelete"));
});

test("DELETE_BUSY burns the token; only manual refresh can reclassify the next preview", async t => {
  const { state, entry, get, btn, inputs, calls, removed } = await setup(t);
  state.data = { ...ordinary, protectedCropCount: 1, protectedCropRetryAfterMs: 3111 };
  state.submit = () => error("DELETE_BUSY", { retryAfterMs: 2500 });
  await entry().onclick();
  await btn("confirm").onclick();
  const first = calls.at(-1);
  assert.equal(Object.hasOwn(first, "forceProtectedCrops"), false);
  assert.match(get("status").textContent, /前台任务.*上传/);
  setLocale("en");
  assert.match(get("status").textContent, /active tasks.*uploads.*commits/);
  assert.ok(!btn("refresh").hidden && btn("confirm").hidden);
  await btn("confirm").onclick();
  await tick();
  assert.equal(calls.length, 2);
  state.data = { ...valid, noteRev: "a".repeat(64) };
  await btn("refresh").onclick();
  assert.ok(!btn("continue").hidden && btn("confirm").hidden);
  await btn("refresh").onclick();
  await btn("confirm").onclick();
  assert.equal(calls.length, 3);
  assert.deepEqual(inputs, []);
  state.submit = () => committed;
  btn("continue").onclick();
  await btn("confirm").onclick();
  assert.equal(calls.length, 4);
  assert.notEqual(calls.at(-1).confirmToken, first.confirmToken);
  assert.equal(calls.at(-1).expectedRev, state.data.noteRev);
  assert.deepEqual(removed, [[sha256, committed]]);
});

test("malformed and oversized previews never authorize a delete, even after a complete earlier preview", async t => {
  const { entry, state, btn, get, calls } = await setup(t);
  const preview = state.preview;
  setLocale("en");
  await entry().onclick();
  btn("continue").onclick();
  assert.equal(btn("confirm").hidden, false);
  btn("cancel").onclick();
  for (const patch of [{ truncated: true }, { omitted: true }, { sha256: "c".repeat(64) }, { confirmShortId: short.slice(1) },
    { originalNames: undefined }, { conversationAliases: [] }, { confirmToken: null }, { userTitle: null },
    { noteStatus: "verified" }, { noteStatus: null }, { noteStatus: false }, { noteStatus: "" }, null]) {
    state.preview = () => patch ? { ...preview(), ...patch } : error("DELETE_PREVIEW_TOO_LARGE");
    await entry().onclick();
    assert.match(get("status").textContent, /full record history/);
    assert.ok(btn("confirm").hidden && btn("continue").hidden && btn("refresh").hidden);
    btn("continue").onclick();
    await btn("confirm").onclick();
    await btn("refresh").onclick();
    btn("cancel").onclick();
  }
  assert.ok(calls.every(c => c.action === "previewDelete"));
});

for (const [reason, label] of [["DELETE_TOKEN_EXPIRED", /expired/], ["DELETE_TOKEN_INVALID", /no longer valid/],
  ["DELETE_CONFLICT", /changed/]]) {
  test(reason + " can only start over from a manually requested preview", async t => {
    const { entry, state, get, btn, calls } = await setup(t);
    state.submit = () => error(reason);
    await entry().onclick();
    btn("continue").onclick();
    await btn("confirm").onclick();
    assert.match(get("status").textContent, /重新预览/);
    setLocale("en");
    assert.match(get("status").textContent, label);
    assert.ok(!get("status").textContent.includes("private"));
    assert.equal(btn("refresh").hidden, false);
    btn("back").onclick();
    await btn("confirm").onclick();
    assert.equal(calls.length, 2);
    state.data = ordinary;
    await btn("refresh").onclick();
    assert.ok(!btn("confirm").hidden && btn("continue").hidden);
    assert.equal(calls.at(-1).action, "previewDelete");
  });
}

test("capability loss or viewer close retires live dialogs, stale entries, late previews and armed buttons", async t => {
  const { entry, state, viewer, btn, dialog, enable, signals, calls } = await setup(t, false);
  assert.equal(entry(), undefined);
  enable(true);
  const old = entry(), preview = state.preview;
  let finish;
  state.preview = () => new Promise(resolve => { finish = () => resolve(preview()); });
  const waiting = old.onclick();
  enable(false);
  assert.equal(entry(), undefined);
  assert.ok(signals[0].aborted && !dialog().open);
  finish();
  await waiting;
  assert.ok(btn("confirm").hidden && btn("continue").hidden);
  enable(true);
  await old.onclick();
  assert.equal(calls.length, 1);
  state.preview = preview;
  await entry().onclick();
  btn("continue").onclick();
  viewer.close();
  assert.equal(dialog().open, false);
  await btn("confirm").onclick();
  assert.equal(calls.length, 2);
});

for (const failure of [true, false]) {
  test("committed recovery receipt survives a retired viewer and never offers replay: error=" + failure, async t => {
    const { entry, state, btn, dialog, viewer, calls, notices, removed } = await setup(t);
    let finish;
    const receipt = { ...committed, pendingRecovery: true, noteRemoved: false };
    state.submit = () => new Promise((resolve, reject) => {
      finish = () => failure ? reject(Object.assign(new Error("private"), { details: receipt })) : resolve(receipt);
    });
    await entry().onclick();
    btn("continue").onclick();
    const submit = btn("confirm");
    const sent = submit.onclick();
    dialog().oncancel({ preventDefault() {} });
    assert.ok(dialog().open && submit.disabled && btn("cancel").disabled && btn("back").disabled);
    btn("back").onclick();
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

test("destroyed mount cannot reopen or forward a late receipt into another vault", async t => {
  const { entry, state, btn, dialog, deletion, calls, notices, removed } = await setup(t);
  let finish;
  state.submit = () => new Promise(resolve => { finish = () => resolve(committed); });
  await entry().onclick();
  btn("continue").onclick();
  const sent = btn("confirm").onclick();
  deletion.destroy();
  assert.equal(dialog().open, false);
  finish();
  await sent;
  deletion.setEnabled(true);
  await entry().onclick();
  assert.equal(calls.length, 2);
  assert.deepEqual(notices, []);
  assert.deepEqual(removed, []);
});
