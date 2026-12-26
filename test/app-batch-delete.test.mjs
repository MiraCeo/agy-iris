import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createDeleteCoordinator } from "../app/delete.mjs";
import { setLocale } from "../app/i18n.mjs";
import { dom, find } from "./app-fixture.mjs";

const [a, b, c, d, e, f] = [..."abcdef"].map(ch => ch.repeat(64));
const item = sha256 => ({ sha256, recordId: sha256.slice(1) + "0" });
const text = node => [node.textContent, ...node.children.map(text)].join(" ");
const tags = node => [node.tagName, ...node.children.flatMap(tags)];
const preview = sha256 => ({
  ok: true, action: "previewDelete", sha256, confirmShortId: sha256.slice(0, 12),
  confirmToken: "1" + sha256.slice(1), noteRev: "2" + sha256.slice(1), expiresInMs: 120000,
  width: 1200, height: 900, bytes: 123456, originalNames: ["file.png"], projects: ["project"],
  conversationIds: ["thread-id"], conversationAliases: ["<alias>"], sourceCount: 1,
  noteStatus: "none", observationCount: 0, userTitle: "", aiTitle: "",
  protectedCropCount: 0, protectedCropRetryAfterMs: 0,
});
const receipt = sha256 => ({ ok: true, action: "confirmDelete", sha256, deleteCommitted: true, pendingRecovery: false });
function fail(code, details) {
  throw Object.assign(new Error("private"), { code, details: { code, ...details } });
}

function setup(t) {
  dom(t);
  setLocale("zh");
  const paneId = randomUUID(), opener = document.createElement("button");
  document.body.append(opener);
  const calls = [], removed = [], finished = [], single = [], notices = [];
  let fallbackFocused = 0;
  const state = { preview, confirm: receipt };
  let active = 0, peak = 0;
  async function call(name, args, signal) {
    calls.push({ name, ...args, signal });
    peak = Math.max(peak, ++active);
    try {
      return await (args.action === "previewDelete" ? state.preview : state.confirm)(args.sha256);
    } finally { active--; }
  }
  const deletion = createDeleteCoordinator({
    paneId, call, canDelete: true,
    notify(value) { notices.push(typeof value === "function" ? value() : value); },
    fallbackFocus() { fallbackFocused++; },
    onRecordDeleted(sha256, data) { removed.push([sha256, data]); state.drop?.(sha256); },
    onBatchFinished(summary) { finished.push({ ...summary }); },
    onDeleted(sha256) { single.push(sha256); },
  });
  t.after(() => {
    deletion.destroy();
    assert.deepEqual(single, [], "batch must not trigger per-card gallery reloads");
    assert.ok(peak <= 1, "all RPCs must be serial");
  });
  const dialog = () => document.body.children.at(-1);
  const btn = key => find(dialog(), "btn delete-" + key);
  const open = (...shas) => deletion.openMany({ items: shas.map(item), opener });
  const writes = () => calls.filter(x => x.action === "confirmDelete").map(x => x.sha256);
  function result(committed, failed, skipped, pendingRecovery = 0) {
    assert.equal(finished.length, committed ? 1 : 0, "refresh once iff a record was deleted");
    if (committed) {
      for (const [key, count] of Object.entries({ committed, failed, skipped, pendingRecovery })) {
        assert.equal(finished[0][key], count, key);
      }
    }
  }
  return { paneId, opener, deletion, state, open, dialog, btn, calls, removed, finished, writes, result, notices,
    get fallbackFocused() { return fallbackFocused; } };
}

test("mixed review freezes visual order, skips incomplete previews, and guards the second step", async t => {
  const { deletion, state, paneId, opener, dialog, btn, calls, removed, result } = setup(t);
  const items = [c, a, b, c, d, e].map(item);
  state.preview = sha => {
    if (sha === d) fail("DELETE_PREVIEW_TOO_LARGE");
    return { ...preview(sha), ...(sha === a && { userTitle: "<draft>", recordId: item(a).recordId }),
      ...(sha === b && { truncated: true }), ...(sha === e && { sha256: f }) };
  };
  const loading = deletion.openMany({ items, opener });
  items[1].sha256 = f;
  items[1].recordId = f;
  items.length = 0;
  await loading;
  assert.deepEqual(calls.map(x => x.sha256), [c, a, b, d, e]);
  assert.ok(calls.every(x => x.name === "manage" && x.action === "previewDelete" && x.paneId === paneId));
  assert.equal(document.activeElement, btn("cancel"));
  assert.match(find(dialog(), "delete-summary").textContent, /普通 1.*高价值 1.*无法预览 3/);
  assert.ok(tags(dialog()).includes("DETAILS") && tags(dialog()).includes("SUMMARY"));
  for (const literal of ["<draft>", "<alias>", "thread-id", "project", "file.png"]) {
    assert.ok(text(dialog()).includes(literal), literal);
  }
  assert.ok(!text(dialog()).includes(preview(a).confirmToken));
  assert.ok(!btn("continue").hidden && btn("confirm").hidden);
  await btn("confirm").onclick();
  btn("continue").onclick();
  assert.equal(document.activeElement, btn("cancel"));
  assert.ok(!btn("confirm").hidden && !btn("back").hidden);
  await btn("confirm").onclick({ detail: 2 });
  btn("back").onclick();
  await deletion.open({ sha256: f, opener });
  await deletion.openMany({ items: [item(f)], opener });
  assert.equal(calls.length, 5, "one owner, no repeat previews");
  btn("continue").onclick();
  const submit = btn("confirm");
  await submit.onclick({ detail: 1 });
  await submit.onclick();
  assert.deepEqual(calls.slice(5).map(({ signal, ...request }) => request), [c, a].map(sha256 => ({
    name: "manage", action: "confirmDelete", sha256, paneId,
    expectedRev: preview(sha256).noteRev, confirmToken: preview(sha256).confirmToken,
  })));
  assert.deepEqual(removed, [[c, receipt(c)], [a, receipt(a)]]);
  assert.match(find(dialog(), "delete-status").textContent, /已删除 2.*失败 0.*跳过 3.*待恢复 0/);
  result(2, 0, 3);
});

test("mount owns dispatch: retiring the first card immediately clears it but not the rest of the batch", async t => {
  const { deletion, state, opener, btn, dialog, calls, removed, finished, writes, result } = setup(t);
  const card = new AbortController();
  const items = [a, b, c].map(sha => ({ ...item(sha), signal: card.signal }));
  let resume;
  state.drop = () => { opener.isConnected = false; card.abort(); };
  state.confirm = sha => sha === b ? new Promise(resolve => { resume = () => resolve(receipt(b)); }) : receipt(sha);
  await deletion.openMany({ items, opener, signal: card.signal });
  assert.ok(btn("continue").hidden && !btn("confirm").hidden);
  const submit = btn("confirm");
  const sending = submit.onclick();
  await tick();
  assert.deepEqual(writes(), [a, b]);
  assert.deepEqual(removed, [[a, receipt(a)]]);
  assert.deepEqual(finished, []);
  assert.ok(card.signal.aborted && !calls.at(-1).signal?.aborted);
  assert.match(text(dialog()), /1\s*\/\s*3/);
  dialog().oncancel({ preventDefault() {} });
  assert.ok(dialog().open && submit.disabled && btn("cancel").disabled);
  await submit.onclick();
  resume();
  await sending;
  assert.deepEqual(writes(), [a, b, c]);
  assert.deepEqual(removed.map(([sha]) => sha), [a, b, c]);
  result(3, 0, 0);
});

test("busy, expired and conflicted tokens are spent once; other valid targets proceed", async t => {
  const { open, btn, state, calls, writes, removed, result } = setup(t);
  const errors = new Map([[a, "DELETE_BUSY"], [b, "DELETE_TOKEN_EXPIRED"], [c, "NOTE_CONFLICT"], [d, "DELETE_CONFLICT"]]);
  state.confirm = sha => errors.has(sha) ? fail(errors.get(sha)) : receipt(sha);
  await open(a, b, c, d, e);
  await btn("confirm").onclick();
  assert.deepEqual(writes(), [a, b, c, d, e]);
  assert.equal(calls.length, 10);
  assert.deepEqual(removed, [[e, receipt(e)]]);
  result(1, 4, 0);
});

test("no complete targets cannot arm confirmation or refresh the gallery", async t => {
  const { open, state, btn, calls, removed, result } = setup(t);
  state.preview = sha => ({ ...preview(sha), ...(
    sha === a ? { omitted: true } : sha === b ? { recordId: f } : { noteRev: "" }
  ) });
  await open(a, b, c);
  assert.ok(btn("confirm").hidden || btn("confirm").disabled);
  btn("continue").onclick();
  await btn("confirm").onclick();
  assert.deepEqual(calls.map(x => x.action), Array(3).fill("previewDelete"));
  assert.deepEqual(removed, []);
  result(0);
});

test("a fully failed batch cannot be replayed or request a gallery refresh", async t => {
  const { open, btn, state, writes, removed, result } = setup(t);
  state.confirm = () => fail("DELETE_BUSY");
  await open(a, b);
  const submit = btn("confirm");
  await submit.onclick();
  await submit.onclick();
  assert.deepEqual(writes(), [a, b]);
  assert.deepEqual(removed, []);
  result(0);
});

for (const [reason, outcome, committed, pending] of [
  ["ambiguous transport", () => { throw new Error("offline"); }, 1, 0],
  ["missing commit flag", () => ({ ok: true }), 1, 0],
  ["mismatched receipt", () => receipt(f), 1, 0],
  ["vault change", () => fail("VAULT_CHANGED"), 1, 0],
  ["recovery required", () => ({ ...receipt(b), pendingRecovery: true }), 2, 1],
  ["committed error", () => fail("PENDING_RECOVERY", { ...receipt(b), pendingRecovery: true }), 2, 1],
  ["failed unlock", () => fail("LOCK_RELEASE_FAILED", { ...receipt(b), lockReleased: false }), 2, 0],
]) {
  test(reason + " stops undispatched records without losing committed facts", async t => {
    const { open, state, btn, writes, removed, result } = setup(t);
    state.confirm = sha => sha === b ? outcome() : receipt(sha);
    await open(a, b, c);
    await btn("confirm").onclick();
    assert.deepEqual(writes(), [a, b]);
    assert.deepEqual(removed.map(([sha]) => sha), [a, b].slice(0, committed));
    result(committed, 2 - committed, 1, pending);
  });
}

for (const [reason, retire] of [
  ["capability loss", deletion => deletion.setEnabled(false)],
  ["host change", deletion => deletion.cancel()],
  ["external deleteGen", deletion => deletion.observeDeleteGen(12)],
]) {
  test(reason + " during dispatch keeps the in-flight receipt and stops all later writes", async t => {
    const { deletion, open, state, btn, writes, removed, result } = setup(t);
    deletion.observeDeleteGen(10);
    state.confirm = sha => { retire(deletion); return receipt(sha); };
    await open(a, b);
    await btn("confirm").onclick();
    assert.deepEqual(writes(), [a]);
    assert.deepEqual(removed, [[a, receipt(a)]]);
    result(1, 0, 1);
  });
}

test("a generation observed during dispatch must be explained by actual receipts, not attempts", async t => {
  const { deletion, open, state, btn, writes, result } = setup(t);
  deletion.observeDeleteGen(7);
  state.confirm = sha => {
    deletion.observeDeleteGen(sha === a ? 8 : 9);
    return sha === b ? fail("DELETE_BUSY") : receipt(sha);
  };
  await open(a, b, c);
  await btn("confirm").onclick();
  assert.deepEqual(writes(), [a, b]);
  result(1, 1, 1);
});

test("receipt generations are observations, not fabricated increments", async t => {
  const { deletion, open, state, btn, writes, result } = setup(t);
  deletion.observeDeleteGen(20);
  state.confirm = sha => ({ ...receipt(sha), deleteGen: sha === a ? 21 : 23 });
  await open(a, b, c);
  await btn("confirm").onclick();
  assert.deepEqual(writes(), [a, b]);
  result(2, 0, 1);
});

test("recovery during preflight retires earlier tokens; ordinary preview failures only skip one", async t => {
  const { open, state, btn, calls, writes, result } = setup(t);
  state.preview = sha => {
    if (sha === b) fail("DELETE_PREVIEW_TOO_LARGE");
    if (sha === c) fail("PENDING_RECOVERY");
    return preview(sha);
  };
  await open(a, b, c, d);
  assert.deepEqual(calls.map(x => x.sha256), [a, b, c]);
  assert.ok(btn("confirm").hidden && btn("continue").hidden);
  await btn("confirm").onclick();
  assert.deepEqual(writes(), []);
  result(0);
});

test("cancelled preflight and external change during review leave no armed controls", async t => {
  const { deletion, opener, open, state, btn, calls, writes, result } = setup(t);
  let resume;
  state.preview = sha => new Promise(resolve => { resume = () => resolve(preview(sha)); });
  const loading = open(a, b);
  await tick();
  btn("cancel").onclick();
  assert.equal(document.activeElement, opener);
  resume();
  await loading;
  assert.equal(calls.length, 1);
  state.preview = preview;
  deletion.observeDeleteGen(4);
  await open(c, d);
  const stale = btn("confirm");
  deletion.observeDeleteGen(5);
  await stale.onclick();
  assert.deepEqual(writes(), []);
  result(0);
});

test("committing batch defers mid-batch gallery refreshes, restores fallback focus on close, and never drops retired recovery notices", async t => {
  const ctx = setup(t);
  const { deletion, opener, open, state, btn, dialog, writes, result, notices } = ctx;
  deletion.observeDeleteGen(10);
  const deferred = [];
  state.confirm = sha => {
    deferred.push(deletion.observeDeleteGen(sha === a ? 11 : 12));
    return receipt(sha);
  };
  await open(a, b);
  await btn("confirm").onclick();
  assert.deepEqual(deferred, [true, true], "explained in-batch deleteGen bumps defer mid-batch gallery reloads");
  result(2, 0, 0);
  assert.equal(ctx.fallbackFocused, 0, "fallback focus waits until the result dialog closes");
  opener.isConnected = false;
  btn("cancel").onclick();
  assert.equal(ctx.fallbackFocused, 1, "closing the result dialog restores fallback focus when opener is detached");

  // External deleteGen jump on receipt #1 stops the batch and keeps the result dialog open.
  const ctx2 = setup(t);
  ctx2.deletion.observeDeleteGen(20);
  ctx2.state.confirm = sha => ({ ...receipt(sha), deleteGen: 23 });
  await ctx2.open(a, b);
  await ctx2.btn("confirm").onclick();
  assert.deepEqual(ctx2.writes(), [a]);
  assert.equal(ctx2.dialog().open, true, "jumped receipt deleteGen keeps result dialog open");
  ctx2.result(1, 0, 1);

  // Mid-dispatch capability loss still notifies the user about committed/recovery facts.
  const ctx3 = setup(t);
  ctx3.state.confirm = sha => {
    ctx3.deletion.setEnabled(false);
    return { ...receipt(sha), pendingRecovery: true, lockReleased: false };
  };
  await ctx3.open(a, b);
  await ctx3.btn("confirm").onclick();
  assert.deepEqual(ctx3.writes(), [a]);
  assert.ok(ctx3.notices.length >= 1 && /离线锁恢复/.test(ctx3.notices.at(-1)));
  ctx3.result(1, 0, 1, 1);
  assert.equal(writes().length, 2);
  assert.equal(notices.length, 0);
});
