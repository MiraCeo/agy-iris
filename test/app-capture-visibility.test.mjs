import assert from "node:assert/strict";
import { File } from "node:buffer";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createCapture } from "../app/capture.mjs";
import { refreshBindings, setLocale } from "../app/i18n.mjs";
import { formatLabelTime, formatQueueName, getShowSeconds, setShowSeconds } from "../app/pills.mjs";
import { createPointer } from "../app/pointer.mjs";
import { dom, fire, mountApp } from "./app-fixture.mjs";

function setup(t, call, { history = async () => ({}), ...hooks } = {}) {
  let capture;
  t.after(() => capture?.destroy());
  const root = dom(t).capture;
  capture = createCapture({
    root, syncConversation: async () => "A", updateModelContext: async () => ({}), notify() {}, refresh() {},
    // Keep optional history reads separate from delivery watermarks and file transfers.
    call: (name, args, ...rest) => name === "consumption" && args.includeHistory && !args.items.length
      ? history(args) : call(name, args, ...rest),
    ...hooks,
  });
  capture.setConversation("A");
  return { root, capture, doc: document };
}

test("setCompact is opt-in and survives warning tray and queue changes without replacing the drop target", async t => {
  const { root, capture } = setup(t, async () => ({
    epoch: "E", vaultKey: "V", conversationId: "A", seq: 1, consumed: [],
  }));
  const [, drop, , tray] = root.children;
  assert.equal(root.dataset.compact, "false");
  capture.setCompact(1);
  assert.equal(root.dataset.compact, "true");
  assert.equal(root.dataset.queued, "false");
  assert.equal(tray.hidden, true);
  assert.equal(drop.children[1].className, "capture-more");
  assert.ok(drop.children[1].textContent);

  capture.setConversation(null);
  assert.equal(tray.hidden, false);
  assert.equal(root.dataset.compact, "true");
  capture.setConversation("A");
  const image = { sha256: "a".repeat(64), width: 12, height: 32, pixelOpsSupported: false };
  assert.equal(await capture.attach(image), "attached");
  assert.equal(root.dataset.queued, "true");
  assert.equal(root.dataset.compact, "true");
  assert.equal((await capture.setFull([image], false)).removed, 1);
  assert.equal(root.dataset.queued, "false");
  assert.equal(tray.hidden, true);
  assert.equal(root.dataset.compact, "true");
  capture.setCompact(0);
  assert.equal(root.dataset.compact, "false");
  assert.equal(root.children[1], drop);
});

const sent = {
  sha256: "c".repeat(64), width: 640, height: 480, format: "png", pixelOpsSupported: true,
  originalNames: ["screenshot.png"], region: { x: 3, y: 5, w: 160, h: 40 },
  firstSeenAt: 1730602800000, consumedAt: 1730603035000,
};
const full = { ...sent, sha256: "d".repeat(64), region: null, userTitle: "Full" };
const currentReceipt = { ok: true, action: "clearHistory", scope: "current", changed: true,
  clearedConversations: 1, clearedEntries: 2, revision: 3 };
const watermark = async (_, { items }) => ({
  epoch: "E", vaultKey: "V", conversationId: "A", seq: 1, consumed: items.map(() => null),
});
function visible(node) {
  return node.hidden ? [] : [node, ...node.children.flatMap(visible)];
}
const byClass = (node, name) => visible(node).find(n => n.className?.split(" ").includes(name));
const byText = (node, text) => visible(node).find(n => n.textContent === text);

test("empty queue keeps the same compact toggle; Escape from a card or the toggle collapses locally", async t => {
  const { root, doc } = setup(t, watermark, {
    history: async () => ({ conversationId: "A", history: [full] }),
  });
  await tick();
  const [, drop, , tray, toggle] = root.children;
  const [heading, film, rail, foot] = tray.children;
  assert.ok(rail.id);
  assert.equal(toggle.getAttribute("aria-controls"), rail.id);
  function check(open) {
    assert.equal(byClass(root, "capture-history-toggle"), toggle);
    assert.equal(toggle.hidden, false);
    assert.equal(toggle.textContent, "本对话已发 (1) " + (open ? "▴" : "▾"));
    assert.equal(toggle.getAttribute("aria-expanded"), String(open));
    assert.equal(root.children[1], drop);
    assert.equal(root.dataset.compact, "true");
    assert.equal(root.dataset.queued, "false");
    assert.equal(tray.hidden, !open);
    assert.equal(rail.hidden, !open);
    assert.equal(foot.hidden, !open);
    assert.equal(film.hidden, true);
    assert.equal(byClass(root, "capture-heading"), undefined);
    assert.equal(byText(root, "待发送 (0)"), undefined);
    assert.equal(doc.activeElement, toggle);
  }
  toggle.focus();
  check(false);
  await toggle.click();
  check(true);
  assert.equal(heading.hidden, true);
  assert.equal(byClass(rail, "queue-region"), undefined);
  assert.equal(byClass(rail, "queue-open").title, "整图");
  await toggle.click();
  check(false);

  let escaped = 0;
  doc.addEventListener("keydown", e => { if (e.key === "Escape") escaped++; });
  for (const fromRail of [false, true]) {
    await toggle.click();
    check(true);
    const target = fromRail ? byClass(rail, "queue-open") : toggle;
    target.focus();
    fire(target, "keydown", { key: "Escape" });
    assert.equal(escaped, 0);
    check(false);
  }
  fire(toggle, "keydown", { key: "Escape" });
  assert.equal(escaped, 1, "collapsed history must not consume Escape");
});

test("sent history clear requires an open tray, a conversation and capability; success fences older reads", async t => {
  const notices = [], calls = [];
  const data = { conversationId: "A", history: [sent, full] };
  let reply = data, finish, releaseRead;
  const { root, capture, doc } = setup(t, (name, args, signal) => {
    calls.push({ name, args, signal });
    return new Promise(resolve => { finish = resolve; });
  }, { history: async () => reply, notify: message => notices.push(message()) });
  await tick();
  const [, drop, , tray, toggle] = root.children;
  const button = root.querySelector(".capture-history-clear");
  assert.equal(button.hidden, true);
  await toggle.click();
  assert.ok(byText(root, "按对话保存在本地资料库，跨重启保留"));
  assert.equal(button.hidden, true);
  await button.onclick();
  assert.equal(calls.length, 0);
  capture.setHistoryClear(true);
  assert.equal(byText(root, "清空本对话"), button);
  await toggle.click();
  assert.equal(button.hidden, true);
  await toggle.click();
  reply = new Promise(resolve => { releaseRead = resolve; });
  const stale = capture.checkConsumption();
  await tick();
  button.focus();
  const clearing = button.click();
  assert.equal(button.disabled, true);
  await button.onclick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "manage");
  assert.deepEqual(calls[0].args, { action: "clearHistory", scope: "current" });
  assert.equal(calls[0].signal.aborted, false);
  finish(currentReceipt);
  await clearing;
  assert.equal(button.disabled, false);
  assert.equal(button.hidden, true);
  assert.equal(tray.hidden, true);
  assert.equal(doc.activeElement, drop);
  assert.deepEqual(notices, ["已清空当前对话的已发记录"]);
  releaseRead(data);
  await stale;
  assert.equal(toggle.hidden, true);
  assert.equal(tray.querySelector(".capture-history").children.length, 0);
});

test("history clear restores focus after browser-like button disable blur and releases busy before notifying selection", async t => {
  const busyStates = [];
  let reply, capture;
  const { root, capture: created, doc } = setup(t, () => reply(), {
    history: async () => ({ conversationId: "A", history: [sent] }),
    onSelection: () => { if (capture) busyStates.push(capture.busy); },
  });
  capture = created;
  capture.setHistoryClear(true);
  await tick();
  const [, drop, , , toggle] = root.children;
  await toggle.click();
  const button = root.querySelector(".capture-history-clear");
  let disabled = false;
  Object.defineProperty(button, "disabled", {
    get() { return disabled; },
    set(value) {
      disabled = Boolean(value);
      if (disabled && doc.activeElement === button) doc.activeElement = doc.body;
    },
  });

  busyStates.length = 0;
  button.focus();
  reply = () => Promise.reject({ code: "UNKNOWN" });
  await button.click();
  assert.equal(capture.busy, false);
  assert.equal(busyStates.at(-1), false, "failed clear must notify selection after clearing busy");
  assert.equal(doc.activeElement, button, "failed clear must restore focus to clear button");

  busyStates.length = 0;
  reply = () => Promise.resolve(currentReceipt);
  await button.click();
  assert.equal(capture.busy, false);
  assert.equal(busyStates.at(-1), false, "committed clear must notify selection after clearing busy");
  assert.equal(doc.activeElement, drop, "committed clear must restore focus to fallback after disable blur");
});

test("history clear preserves cards on failure and ignores late replies after revocation or host change", async t => {
  const requests = [], notices = [];
  const { root, capture } = setup(t, (name, args, signal) => new Promise((resolve, reject) => {
    requests.push({ signal, resolve, reject });
  }), {
    history: async () => ({ conversationId: "A", history: [sent] }),
    notify: message => notices.push(message()),
  });
  capture.setHistoryClear(true);
  await tick();
  const toggle = byClass(root, "capture-history-toggle");
  await toggle.click();
  const button = byClass(root, "capture-history-clear");
  const failed = button.click();
  requests[0].reject({ code: "UNKNOWN" });
  await failed;
  assert.deepEqual(notices, ["无法清理已发历史。"]);
  assert.equal(button.disabled, false);
  assert.ok(byClass(root, "queue-open"));

  const revoked = button.click();
  capture.setHistoryClear(false);
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(button.hidden, true);
  capture.setHistoryClear(true);
  const switched = button.click();
  requests[1].resolve({});
  await revoked;
  assert.equal(button.disabled, true, "old completion must not unlock the new clear");
  capture.setConversation(null);
  assert.equal(requests[2].signal.aborted, true);
  assert.equal(button.hidden, true);
  capture.setConversation("A");
  await tick();
  await toggle.click();
  requests[2].resolve({});
  await switched;
  assert.ok(byClass(root, "queue-open"));
  assert.equal(button.disabled, false);
  assert.deepEqual(notices, ["无法清理已发历史。"]);
});

test("current history clear retires cards only on commit and prioritizes offline recovery", async t => {
  let reply;
  const notices = [];
  const { root, capture } = setup(t, () => reply(), {
    history: async () => ({ conversationId: "A", history: [sent, full] }),
    notify: message => notices.push(message()),
  });
  capture.setHistoryClear(true);
  await tick();
  const toggle = root.querySelector(".capture-history-toggle");
  const button = root.querySelector(".capture-history-clear");
  for (const [respond, message, committed] of [
    [() => ({ ...currentReceipt, scope: "all" }), /无法清理/, false],
    [() => ({ ...currentReceipt, changed: false }), /无法清理/, false],
    [() => { throw { code: "CONVERSATION_REQUIRED" }; }, /尚未确认当前对话/, false],
    [() => { throw { code: "HISTORY_INVALID" }; }, /清空全部已发历史/, false],
    [() => { throw { code: "HISTORY_UNREADABLE" }; }, /访问权限/, false],
    [() => { throw { code: "HISTORY_WRITE_FAILED", details: { lockReleased: false } }; }, /锁释放失败/, false],
    [() => ({ ...currentReceipt, lockReleased: false }), /锁释放失败/, true],
    [() => { throw { code: "HISTORY_WRITE_FAILED", details: { committed: true, dirSyncFailed: true } }; }, /目录同步失败/, true],
  ]) {
    if (toggle.hidden) await capture.checkConsumption();
    if (button.hidden) await toggle.click();
    reply = respond;
    await button.click();
    assert.match(notices.pop(), message);
    assert.equal(toggle.hidden, committed);
    assert.equal(button.hidden, committed);
    assert.equal(!!byClass(root, "queue-open"), !committed);
  }
});

test("aux pane honors the exact historyClear version and sends the current scope with its vault epoch", async t => {
  let historyClear = true;
  const writes = [];
  const { n, change } = await mountApp(t, { aux: true, server: {
    version: "0.5.3", settings: { vaultEpoch: 4, revision: 1, locale: "zh" },
    reply({ name, arguments: args }, result) {
      if (name === "iris_app_open") result._meta = { "agy-iris/governance": { historyClear } };
      if (name === "iris_app_consumption" && args.includeHistory) result.structuredContent.data.history = [full];
      if (name === "iris_app_manage") {
        writes.push(args);
        return { content: [], structuredContent: { ok: true, data: { ...currentReceipt, clearedEntries: 1 } } };
      }
      return result;
    },
  } });
  await byClass(n.capture, "capture-history-toggle").click();
  assert.equal(byClass(n.capture, "capture-history-clear"), undefined);
  historyClear = 1;
  change("A");
  await tick();
  await byClass(n.capture, "capture-history-clear").click();
  assert.deepEqual(writes, [{ action: "clearHistory", scope: "current", vaultEpoch: 4 }]);
  assert.equal(byClass(n.capture, "capture-history-toggle"), undefined);
});

test("a lone area opens that selection, but re-adding queues one full image and keeps history active", async t => {
  const reads = [], opens = [], thumbs = [];
  const previous = getShowSeconds();
  t.after(() => setShowSeconds(previous));
  setShowSeconds(true);
  const { root, capture, doc } = setup(t, watermark, {
    history: async args => { reads.push(args); return { conversationId: "A", history: [sent] }; },
    open: (...args) => opens.push(args),
    loadImage: async args => { thumbs.push(args); return { blob: new Blob(["thumb"]) }; },
  });
  await tick();
  assert.deepEqual(reads, [{ items: [], includeHistory: true }]);
  const toggle = byClass(root, "capture-history-toggle");
  assert.equal(toggle.textContent, "本对话已发 (1图·1选区) ▾");
  await toggle.click();
  await tick();
  assert.equal(reads.length, 2);
  const rail = byClass(root, "capture-history");
  assert.ok(byText(root, "按对话保存在本地资料库，跨重启保留"));
  const cover = byClass(rail, "queue-cover");
  assert.equal(byClass(cover, "queue-region").textContent, "1选区");
  assert.ok(thumbs.some(args => args.sha256 === sent.sha256 && args.tier === "thumb"));
  const name = byClass(rail, "queue-name");
  const time = byClass(cover, "queue-warm");
  assert.equal(time.textContent, formatLabelTime(sent.consumedAt));
  assert.equal(name.textContent, formatQueueName(sent));
  setShowSeconds(false);
  refreshBindings({ body: root });
  assert.equal(time.textContent, formatLabelTime(sent.consumedAt, { showSeconds: false }));
  assert.equal(name.textContent, formatQueueName(sent));
  const main = byClass(rail, "queue-open");
  assert.equal(main.title, "1 个选区");
  t.after(() => setLocale("zh", null));
  setLocale("en");
  assert.ok(byText(root, "Saved per conversation in this vault across restarts."));
  assert.equal(toggle.textContent, "Sent (1 img · 1 area) ▴");
  assert.equal(byClass(cover, "queue-region").textContent, "1 area");
  assert.equal(main.title, "1 area");
  setLocale("zh");
  main.click();
  assert.deepEqual(opens, [[sent.sha256, sent.region]]);
  const add = byText(root, "↺ 再次加入");
  add.focus();
  assert.equal(await add.click(), "attached");
  assert.equal(doc.activeElement, add);
  assert.deepEqual(capture.queueSnapshot().items.map(({ sha256, region }) => ({ sha256, region })),
    [{ sha256: sent.sha256, region: null }]);
  assert.equal(toggle.hidden, true);
  assert.equal(rail.hidden, false);
  const heading = byClass(root, "capture-heading");
  const pending = byText(heading, "待发送 (1)"), history = byText(heading, "本对话已发 (1图·1选区)");
  assert.equal(history.getAttribute("aria-pressed"), "true");
  await history.click();
  assert.equal(reads.length, 2);
  assert.equal(rail.hidden, false);
  pending.focus();
  pending.click();
  assert.ok(byClass(root, "capture-film"));
  assert.equal(rail.hidden, true);
  await history.click();
  assert.equal(rail.hidden, false);
});

test("history groups by newest image and counts distinct coordinates, not deliveries or full images", async t => {
  const opens = [];
  const older = { ...sent, consumedAt: sent.consumedAt - 60000, userTitle: "Old" };
  let history = [
    { ...sent, userTitle: "Newest" },
    { ...older, region: { h: 40, w: 160, y: 5, x: 3 } },
    { ...older, region: { ...sent.region, x: 4 } },
    { ...older, region: { ...sent.region, w: 161 } },
  ];
  const { root, capture } = setup(t, watermark, {
    history: async () => ({ conversationId: "A", history }),
    open: (...args) => opens.push(args),
  });
  t.after(() => setLocale("zh", null));
  await tick();
  const toggle = byText(root, "本对话已发 (1图·3选区) ▾");
  await toggle.click();
  const rail = byClass(root, "capture-history");
  assert.equal(rail.children.length, 1);
  const main = byClass(rail, "queue-open");
  assert.equal(byClass(main, "queue-name").textContent, "Newest");
  assert.equal(byClass(main, "queue-warm").textContent, formatLabelTime(sent.consumedAt));
  const badge = byClass(main, "queue-region");
  assert.equal(badge.textContent, "3选区");
  assert.equal(main.title, "3 个选区");
  main.click();
  setLocale("en");
  assert.equal(toggle.textContent, "Sent (1 img · 3 areas) ▴");
  assert.equal(badge.textContent, "3 areas");
  assert.equal(main.title, "3 areas");
  setLocale("zh");
  await byText(rail, "↺ 再次加入").click();
  const items = capture.queueSnapshot().items;
  assert.equal(items.length, 1);
  assert.equal(items[0].region, null);
  assert.equal(items[0].title, "Newest");

  history = [full, ...history, { ...older, region: null }];
  await capture.checkConsumption();
  assert.ok(byText(root, "本对话已发 (2图·3选区)"));
  assert.deepEqual(rail.children.map(card => byClass(card, "queue-name").textContent), ["Full", "Newest"]);
  assert.equal(byClass(rail.children[0], "queue-region"), undefined);
  assert.equal(byClass(rail.children[1], "queue-open").title, "整图 + 3 个选区");
  byClass(rail.children[0], "queue-open").click();
  history = [{ ...full, region: sent.region, consumedAt: sent.consumedAt + 1 }, ...history];
  await capture.checkConsumption();
  assert.ok(byText(root, "本对话已发 (2图·4选区)"), "equal coordinates on another image count separately");
  await byText(rail.children[0], "↺ 再次加入").click();
  assert.deepEqual(capture.queueSnapshot().items.map(item => item.region), [null, null]);
  assert.ok(byText(root, "待发送 (2)"));
  assert.equal(rail.hidden, false);
  history = [sent, { ...older, region: null }];
  await capture.checkConsumption();
  const mixed = byClass(rail, "queue-open");
  assert.equal(mixed.title, "整图 + 1 个选区");
  mixed.click();
  assert.deepEqual(opens, [[sent.sha256, null], [full.sha256, null], [sent.sha256, null]]);
});

test("history refresh follows the focused SHA and button across reorder, then falls back to a visible control", async t => {
  let history = [sent, full];
  const { root, capture, doc } = setup(t, watermark, {
    history: async () => ({ conversationId: "A", history }),
  });
  await tick();
  const [, drop, , , toggle] = root.children;
  await toggle.click();
  const rail = byClass(root, "capture-history");
  const [first] = rail.children;
  byClass(first, "queue-open").focus();
  history = [{ ...full, consumedAt: full.consumedAt + 1 }, sent];
  await capture.checkConsumption();
  assert.notEqual(first, rail.children[1]);
  assert.equal(doc.activeElement, byClass(rail.children[1], "queue-open"));
  byText(rail.children[1], "↺ 再次加入").focus();
  history = [{ ...sent, consumedAt: sent.consumedAt + 2 }, full];
  await capture.checkConsumption();
  assert.equal(doc.activeElement, byText(rail.children[0], "↺ 再次加入"));
  history = [full];
  await capture.checkConsumption();
  assert.equal(doc.activeElement, toggle);
  assert.equal(toggle.textContent, "本对话已发 (1) ▴");
  byClass(rail, "queue-open").focus();
  history = [];
  await capture.checkConsumption();
  assert.equal(doc.activeElement, drop);
  assert.equal(toggle.hidden, true);

  history = [sent, full];
  await capture.checkConsumption();
  assert.equal(doc.activeElement, drop, "a background refresh must not steal focus");
  await toggle.click();
  const add = byText(rail.children[0], "↺ 再次加入");
  add.focus();
  await add.click();
  history = [full];
  await capture.checkConsumption();
  assert.equal(doc.activeElement, byText(root, "本对话已发 (1)"));
  assert.notEqual(doc.activeElement, doc.body);
});

for (const hasHistory of [true, false]) {
  test("clearing from the film or Clear restores focus to " + (hasHistory ? "history" : "drop"), async t => {
    const { root, capture, doc } = setup(t, watermark, {
      history: async () => ({ conversationId: "A", history: hasHistory ? [sent] : [] }),
    });
    const [, drop, , , toggle] = root.children;
    for (const fromFilm of [false, true]) {
      await capture.attach(full);
      const target = fromFilm ? byClass(root, "queue-remove") : byText(root, "清空");
      target.focus();
      await target.click();
      assert.equal(capture.queueSnapshot().items.length, 0);
      assert.equal(doc.activeElement, hasHistory ? toggle : drop);
      assert.notEqual(doc.activeElement, doc.body);
    }
  });
}

test("1A: unavailable history does not block capture; a consuming poll discovers history without manual refresh", async t => {
  let poll, consumed = false;
  t.mock.method(globalThis, "setTimeout", fn => (poll = fn));
  const { root, capture } = setup(t, async (_, { items }) => {
    consumed = !!items.length;
    return { epoch: "E", vaultKey: "V", conversationId: "A", seq: consumed ? 2 : 1, consumed: items.map(() => 2) };
  }, {
    history: async () => {
      if (!consumed) throw new Error("unsupported argument");
      return { conversationId: "A", history: [sent] };
    },
  });
  assert.equal(await capture.attach(sent, sent.region), "attached");
  assert.equal(byClass(root, "capture-history-toggle"), undefined);
  await poll();
  await tick();
  assert.equal(capture.queueSnapshot().items.length, 0);
  assert.ok(byClass(root, "capture-history-toggle"));
});

test("1A: one lazy thumbnail per image is released on deletion; stale cards cannot queue a deleted record", async t => {
  const urls = [], revoked = [], reads = [];
  t.mock.method(URL, "createObjectURL", () => "blob:" + urls.push(1));
  t.mock.method(URL, "revokeObjectURL", url => revoked.push(url));
  const { root, capture } = setup(t, async () => ({}), {
    history: async () => ({ conversationId: "A", history: [sent, { ...sent, region: null }] }),
    loadImage: async args => { reads.push(args); return { blob: new Blob(["thumb"]) }; },
  });
  await tick();
  assert.deepEqual(reads, []);
  await byClass(root, "capture-history-toggle").onclick();
  const rail = byClass(root, "capture-history");
  const add = byText(rail, "↺ 再次加入");
  assert.deepEqual(reads, [{ sha256: sent.sha256, tier: "thumb" }]);
  assert.deepEqual(rail.children.map(card => byClass(card, "queue-cover").children[0].src), ["blob:1"]);
  capture.deleteRecord(sent.sha256);
  assert.deepEqual(revoked, ["blob:1"]);
  assert.equal(rail.children.length, 0);
  assert.equal(byClass(root, "capture-history-toggle"), undefined);
  await add.onclick();
  assert.deepEqual(capture.queueSnapshot().items, []);
});

test("1A: manual refresh works without a queue; delete, generation and A → B → A fence late history reads", async t => {
  const full = { conversationId: "A", history: [sent] };
  let reply;
  const { root, capture } = setup(t, async () => ({}), { history: async () => reply });
  capture.setDeleteGen(0);
  await tick();
  const toggle = () => byClass(root, "capture-history-toggle");
  for (const invalidate of [
    () => capture.deleteRecord(sent.sha256),
    () => capture.setDeleteGen(1),
    () => { capture.setConversation("B"); capture.setConversation("A"); },
  ]) {
    reply = full;
    await capture.checkConsumption();
    await tick();
    assert.ok(toggle());
    let finish;
    reply = new Promise(resolve => { finish = resolve; });
    const pending = capture.checkConsumption();
    await tick();
    reply = { conversationId: "A", history: [] };
    invalidate();
    assert.equal(toggle(), undefined);
    finish(full);
    await pending;
    await tick();
    assert.equal(toggle(), undefined);
  }
});

test("the 44px unqueued strip stays compact during internal drags, not external file drops", () => {
  const css = readFileSync(new URL("../app/capture.css", import.meta.url), "utf8");
  const compact = css.match(/#capture\[data-compact=true\][\s\S]*?^}/m)?.[0] ?? "";
  assert.ok(compact.includes("[data-queued=false]"));
  assert.ok(compact.includes(":not([data-clearing=true])"));
  assert.ok(!compact.includes(".capture-drop-active"));
  assert.ok(compact.includes(":not(:has(.capture-tray:not([hidden]), .capture-jobs:not(:empty), .capture-drop.is-dragging))"));
  assert.match(compact, /\.capture-drop\s*\{[^}]*height:\s*44px/);
  assert.match(compact, /\.capture-invitation\s*\{[^}]*display:\s*none/);
  assert.match(compact, /\.capture-more\s*\{[^}]*display:\s*block[^}]*white-space:\s*nowrap/);
  assert.ok(compact.includes("#capture:has(.capture-history-toggle:not([hidden]))"));
  assert.match(css, /\.capture-history-toggle\s*\{[^}]*grid-area:\s*1\/2/);
  assert.match(css, /\.capture-tray small\s*\{[^}]*display:\s*block[^}]*line-height:\s*14px/);
});

test("P2-01: detail cancels the poll timer and blocks focus checks; returning checks immediately and resumes", async t => {
  const timers = new Set(), calls = [];
  t.mock.method(globalThis, "setTimeout", (fn, ms) => {
    assert.equal(ms, 4000);
    timers.add(fn);
    return fn;
  });
  t.mock.method(globalThis, "clearTimeout", fn => timers.delete(fn));
  let hold;
  const { root, capture, doc } = setup(t, async (name, { items }) => {
    calls.push([name, items.length]);
    if (hold) await hold;
    return { epoch: "E", vaultKey: "V", conversationId: "A", seq: 1, consumed: items.map(() => null) };
  });
  const image = { sha256: "f".repeat(64), width: 12, height: 32, pixelOpsSupported: false };
  assert.equal(await capture.attach(image), "attached");
  const [scheduled] = timers;
  assert.equal(timers.size, 1);
  capture.setHidden(true);
  assert.equal(root.hidden, true);
  assert.equal(timers.size, 0);
  await scheduled(); // a timer task already queued when the viewer opened
  await capture.checkConsumption(); // e.g. focus / host context notification
  assert.deepEqual(calls, [["consumption", 0]]);
  await capture.setHidden(false);
  assert.equal(root.hidden, false);
  assert.deepEqual(calls.at(-1), ["consumption", 1]);
  assert.equal(timers.size, 1);

  // A request from before opening detail may still be awaiting its reply.
  // The return check must wait for it, not run concurrently or be dropped.
  let release;
  hold = new Promise(resolve => { release = resolve; });
  const request = capture.checkConsumption();
  await tick();
  capture.setHidden(true);
  capture.setHidden(false);
  assert.equal(calls.length, 3);
  release();
  await request;
  await tick();
  assert.equal(calls.length, 4);
  assert.equal(timers.size, 1);
  capture.setHidden(true);
  doc.hidden = true;
  await capture.setHidden(false);
  assert.equal(calls.length, 4);
  assert.equal(timers.size, 0);
});

test("P2-05: document paste and file drops cannot create invisible upload jobs while viewing detail", async t => {
  const starts = [];
  const { root, capture, doc } = setup(t, async (name, args) => {
    starts.push([name, args.via]);
    throw new Error("stop before transfer");
  });
  const [picker, drop, jobs] = root.children;
  const file = new File(["test"], "demo.png", { type: "image/png" });
  function dispatch(type) {
    const data = { types: ["Files"], files: [file] };
    const event = Object.assign(new Event(type, { cancelable: true }), {
      [type === "paste" ? "clipboardData" : "dataTransfer"]: data,
    });
    doc.dispatchEvent(event);
    return event.defaultPrevented;
  }
  assert.ok(dispatch("dragover"));
  assert.ok(drop.classList.contains("is-dragging"));
  capture.setHidden(true);
  assert.equal(dispatch("paste"), false);
  dispatch("dragover");
  assert.equal(drop.classList.contains("is-dragging"), false);
  dispatch("drop");
  picker.files = [file];
  picker.value = "demo.png";
  picker.onchange();
  assert.equal(picker.value, "");
  capture.setHidden(false);
  doc.hidden = true;
  picker.onchange();
  doc.hidden = false;
  await tick();
  assert.equal(jobs.children.length, 0);
  assert.deepEqual(starts, []);
  picker.onchange();
  await tick();
  assert.ok(dispatch("paste"));
  await tick();
  assert.ok(dispatch("dragover"));
  assert.ok(dispatch("drop"));
  await tick();
  assert.deepEqual(starts, [["ingest_begin", "app-picker"], ["ingest_begin", "app-paste"], ["ingest_begin", "app-drop"]]);
});

test("queue snapshot tracks live visibility and exposes draft order independently of capture.busy", async t => {
  const { root, capture, doc } = setup(t, async (_, { items }) => ({
    epoch: "E", vaultKey: "V", conversationId: "A", seq: 1, consumed: items.map(() => null),
  }));
  const first = capture.queueSnapshot();
  assert.equal(first.captureRoot, root);
  assert.equal(first.rail.className, "queue-rail");
  assert.equal(first.getDialogGrid(), undefined);
  assert.equal(first.isDialogOpen(), false);
  assert.equal(first.canReorder(), false);
  const entries = Array.from("ab", s => ({ sha256: s.repeat(64), width: 1, height: 2, pixelOpsSupported: false }));
  assert.equal((await capture.setFull(entries, true)).added, 2);
  assert.deepEqual(first.items, []);
  assert.deepEqual(capture.queueSnapshot().items.map(item => item.instanceId), [1, 2]);
  assert.equal(capture.busy, true);
  assert.equal(first.canReorder(), true);
  doc.hidden = true;
  assert.equal(first.canReorder(), false);
  doc.hidden = false;
  capture.setHidden(true);
  assert.equal(first.canReorder(), false);
  await capture.setHidden(false);
  assert.equal(first.canReorder(), true);
  assert.equal((await capture.setFull(entries, false)).removed, 2);
  assert.equal(first.canReorder(), false);
  assert.equal(capture.busy, false);
});

test("an internal drag uses neither OS drag events nor file jobs; OS drop remains independent", async t => {
  const calls = [];
  const { root, capture, doc } = setup(t, async (name, args) => {
    calls.push([name, args.via]);
    throw new Error("stop before transfer");
  });
  const [, drop, jobs] = root.children;
  doc.elementFromPoint = () => drop;
  const source = { id: "src", sha256: "f".repeat(64) }, batches = [];
  const gallery = {
    getCards: () => [source], getSelectedIds: () => new Set(), getCardByElement: () => source,
    canDragToQueue: () => true, isBlocked: () => false, onGestureStart() {}, onGestureEnd() {},
    onDropToQueue: items => batches.push(items),
  };
  const engine = createPointer({ gallery, capture, suppressPreview: () => () => {} });
  t.after(() => engine.destroy());
  const target = doc.createElement("div");
  doc.body.append(target);
  const file = new File(["test"], "demo.png", { type: "image/png" });
  const data = { types: ["Files"], files: [file] };
  function send(type, clientY) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    if (type.startsWith("pointer")) {
      Object.assign(event, { pointerId: 1, button: 0, isPrimary: true, clientY, clientX: 20 });
      Object.defineProperty(event, "dataTransfer", { get() { assert.fail("unexpected file drag access"); } });
    } else event.dataTransfer = data;
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }
  const globals = { requestAnimationFrame: () => 1, cancelAnimationFrame() {} };
  for (const [name, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]);
  }
  send("pointerdown", 200);
  send("pointermove", 50);
  assert.ok(send("dragover"));
  assert.equal(data.dropEffect, "copy");
  send("pointerup", 40);
  assert.deepEqual(batches, [[source]]);
  assert.equal(jobs.children.length, 0);
  assert.ok(drop.classList.contains("is-dragging"));
  assert.ok(send("drop"));
  await tick();
  assert.equal(drop.classList.contains("is-dragging"), false);
  assert.deepEqual(calls, [["ingest_begin", "app-drop"]]);
  assert.equal(batches.length, 1);
});

test("navigating away after commit leaves the upload receipt intact and never replays or cancels it", async t => {
  let committed, release;
  const started = new Promise(resolve => { committed = resolve; });
  const calls = [];
  const { root, capture } = setup(t, async name => {
    calls.push(name);
    if (name === "ingest_begin") return { uploadId: "fixture" };
    if (name === "ingest_chunk") return { nextOffset: 3 };
    if (name === "ingest_commit") {
      committed();
      return new Promise(resolve => { release = resolve; });
    }
    throw new Error("unexpected " + name);
  });
  const [picker, , jobs] = root.children;
  picker.files = [new File(["raw"], "fixture.png", { type: "image/png" })];
  picker.onchange();
  await started;
  capture.setHidden(true);
  release({ sha256: "a".repeat(64), noteCommitted: true, pendingRecovery: true });
  await tick();
  capture.setHidden(false);
  assert.match(jobs.children[0].children[1].textContent, /已入库.*恢复/);
  assert.deepEqual(calls, ["ingest_begin", "ingest_chunk", "ingest_commit"]);
});

test("1A history cards apply EXIF orientation and clicking active sentTab stays idempotent when queued", async t => {
  const sha = "c".repeat(64);
  const historyItem = {
    sha256: sha, region: null, consumedAt: Date.now(), userTitle: "Rotated",
    aiTitle: null, originalNames: ["r.jpg"], pillNameHint: null,
    width: 120, height: 80, format: "jpeg", bytes: 100, firstSeenAt: Date.now(),
    pixelOpsSupported: true, browserPreviewEligible: false,
  };
  let showMeta;
  const { root, capture } = setup(t, async (name, args) => {
    if (name === "consumption") {
      return { epoch: "E", vaultKey: "V", conversationId: "A", seq: 1, consumed: args.items.map(() => null) };
    }
    throw new Error("unexpected " + name);
  }, {
    history: async () => ({
      epoch: "E", vaultKey: "V", conversationId: "A", seq: 1, consumed: [], history: [historyItem],
    }),
    loadImage: async () => {
      showMeta = {
        blob: new Blob(["x"], { type: "image/png" }),
        renderedSize: { width: 120, height: 80 }, scale: { p: 1, q: 1 }, exifOrientation: 6,
      };
      return showMeta;
    },
  });
  await tick();
  await capture.attach({ sha256: "d".repeat(64), width: 10, height: 10, pixelOpsSupported: false });
  await tick();
  const tray = root.children[3];
  const heading = tray.children[0];
  const tabs = heading.children[0].children[1];
  const [pendingTab, sentTab] = tabs.children;
  const rail = tray.children[2];
  await sentTab.onclick();
  await tick();
  assert.equal(sentTab.getAttribute("aria-pressed"), "true");
  assert.equal(rail.hidden, false);
  // Re-clicking active sentTab while items are queued must remain on history (idempotent).
  await sentTab.onclick();
  assert.equal(sentTab.getAttribute("aria-pressed"), "true");
  assert.equal(rail.hidden, false);
  assert.equal(pendingTab.getAttribute("aria-pressed"), "false");
  // EXIF orientation 6 thumbnail rotates and gets swap class.
  const cover = rail.children[0].children[0].children[0];
  const img = cover.children.find(n => n.tagName === "IMG");
  assert.ok(img, "expected rotated thumbnail img");
  assert.ok(img.style.transform.startsWith("matrix("));
  assert.equal(img.classList.contains("swap"), true);
});

test("1A audit P2: multi-region/mixed placeholder cards show full dimensions; focus restores on hidden controls without stealing visible clear", async t => {
  const sha = "e".repeat(64);
  const now = Date.now();
  const base = {
    sha256: sha, userTitle: "", aiTitle: null, originalNames: ["image.png"], pillNameHint: null,
    width: 640, height: 480, format: "png", bytes: 100, firstSeenAt: now - 5000,
    pixelOpsSupported: true, browserPreviewEligible: false,
  };
  let releaseUpload;
  const uploadPending = new Promise(r => { releaseUpload = r; });
  const { root, capture, doc } = setup(t, async (name, args) => {
    if (name === "ingest_begin") {
      await uploadPending;
      throw new Error("cancelled");
    }
    if (name === "consumption") {
      return { epoch: "E", vaultKey: "V", conversationId: "A", seq: 1, consumed: args.items.map(() => null) };
    }
    throw new Error("unexpected " + name);
  }, {
    history: async () => ({
      epoch: "E", vaultKey: "V", conversationId: "A", seq: 1, consumed: [], history: [
        { ...base, region: { x: 10, y: 20, w: 160, h: 40 }, consumedAt: now },
        { ...base, region: null, consumedAt: now - 1000 },
      ],
    }),
  });
  await tick();
  const [picker, drop, , tray, toggle] = root.children;
  const heading = tray.children[0];
  const [, , note, , retry, expand, clear] = heading.children;
  const rail = tray.children[2];
  await toggle.onclick();
  await tick();
  // Mixed (full + region) unnamed screenshot card must display full 640x480, not newest region 160x40.
  const name = rail.children[0].children[0].children[1].textContent;
  assert.match(name, /640×480/);
  assert.doesNotMatch(name, /160×40/);
  // Close history, attach an item, focus note/expand, then clear -> focus restores to toggle (not body).
  toggle.onclick();
  await capture.attach({ sha256: "f".repeat(64), width: 10, height: 10, pixelOpsSupported: false });
  await tick();
  expand.focus();
  assert.equal(doc.activeElement, expand);
  await clear.onclick();
  await tick();
  assert.equal(doc.activeElement, toggle);
  // While empty-queue upload keeps clear visible, re-rendering must NOT steal focus from clear.
  picker.files = [new File(["x"], "u.png", { type: "image/png" })];
  picker.onchange();
  await tick();
  assert.equal(clear.hidden, false);
  clear.focus();
  assert.equal(doc.activeElement, clear);
  capture.setCompact(true); // triggers render() while clear is visible and empty === true
  assert.equal(doc.activeElement, clear);
  // Focusing note/retry when hidden restores to fallback rather than body.
  releaseUpload();
  await tick();
  assert.equal(clear.hidden, true);
  assert.equal(doc.activeElement, toggle);
  assert.ok(note && retry);
});
