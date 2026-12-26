import assert from "node:assert/strict";
import { File } from "node:buffer";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createCapture } from "../app/capture.mjs";
import { refreshBindings } from "../app/i18n.mjs";
import { formatLabelTime, formatQueueName, getShowSeconds, setShowSeconds } from "../app/pills.mjs";
import { createPointer } from "../app/pointer.mjs";

function setup(t, call, { history = async () => ({}), ...hooks } = {}) {
  function element(tag) {
    const flags = new Set(), attrs = {};
    return {
      tagName: typeof tag === "string" ? tag.toUpperCase() : "",
      children: [], hidden: false, dataset: {}, style: {}, attributes: attrs,
      setAttribute(name, value) { attrs[name] = String(value); },
      getAttribute(name) { return attrs[name] ?? null; },
      remove() {},
      append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = items; },
      classList: {
        add(name) { flags.add(name); },
        toggle(name, value) { if (value) flags.add(name); else flags.delete(name); },
        contains: name => flags.has(name),
      },
    };
  }
  const doc = Object.assign(new EventTarget(), {
    createElement: element, createElementNS: element, body: element(), hidden: false,
  });
  const globals = { document: doc, window: new EventTarget(), ResizeObserver: class { observe() {} disconnect() {} } };
  let capture;
  t.after(() => capture?.destroy());
  for (const [key, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => before ? Object.defineProperty(globalThis, key, before) : delete globalThis[key]);
  }
  const root = element();
  capture = createCapture({
    root, syncConversation: async () => "A", updateModelContext: async () => ({}), notify() {}, refresh() {},
    // Keep optional history reads separate from delivery watermarks and file transfers.
    call: (name, args, ...rest) => name === "consumption" && args.includeHistory && !args.items.length
      ? history(args) : call(name, args, ...rest),
    ...hooks,
  });
  capture.setConversation("A");
  return { root, capture, doc };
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
function visible(node) {
  return node.hidden ? [] : [node, ...node.children.flatMap(visible)];
}
const byClass = (node, name) => visible(node).find(n => n.className?.split(" ").includes(name));
const byText = (node, text) => visible(node).find(n => n.textContent === text);

test("1A: history keeps the compact drop target, refreshes on open and re-attaches the exact ROI", async t => {
  const reads = [], opens = [], thumbs = [];
  const previous = getShowSeconds();
  t.after(() => setShowSeconds(previous));
  setShowSeconds(true);
  const { root, capture } = setup(t, async () => ({
    epoch: "E", vaultKey: "V", conversationId: "A", seq: 1, consumed: [],
  }), {
    history: async args => { reads.push(args); return { conversationId: "A", history: [sent] }; },
    open: (...args) => opens.push(args),
    loadImage: async args => { thumbs.push(args); return { blob: new Blob(["thumb"]) }; },
  });
  capture.setCompact(true);
  const [, drop, , tray] = root.children;
  await tick();
  assert.deepEqual(reads, [{ items: [], includeHistory: true }]);
  assert.equal(root.dataset.compact, "true");
  assert.equal(root.dataset.queued, "false");
  assert.equal(tray.hidden, true);
  const toggle = byClass(root, "capture-history-toggle");
  assert.equal(toggle.textContent, "本对话已发 (1) ▾");
  toggle.onclick();
  await tick();
  assert.equal(reads.length, 2);
  const rail = byClass(root, "capture-history");
  assert.ok(byText(root, "仅记录当前进程内已被模型读取的图片"));
  assert.ok(byClass(rail, "queue-region"));
  assert.ok(thumbs.some(args => args.sha256 === sent.sha256 && args.tier === "thumb"));
  const name = byClass(rail, "queue-name");
  const time = byText(rail, formatLabelTime(sent.consumedAt));
  assert.equal(name.textContent, formatQueueName(sent));
  setShowSeconds(false);
  refreshBindings({ body: root });
  assert.equal(time.textContent, formatLabelTime(sent.consumedAt, { showSeconds: false }));
  assert.equal(name.textContent, formatQueueName(sent));
  byClass(rail, "queue-open").onclick();
  assert.deepEqual(opens, [[sent.sha256, sent.region]]);
  byText(root, "待发送 (0)").onclick();
  assert.equal(tray.hidden, true);
  assert.equal(root.children[1], drop);
  byClass(root, "capture-history-toggle").onclick();
  await tick();
  await byText(root, "↺ 再次加入").onclick();
  await tick();
  const [queued] = capture.queueSnapshot().items;
  assert.equal(queued.sha256, sent.sha256);
  assert.deepEqual(queued.region, sent.region);
  const heading = byClass(root, "capture-heading");
  byText(heading, "待发送 (1)").onclick();
  assert.ok(byClass(root, "capture-film"));
  byText(heading, "本对话已发 (1)").onclick();
  assert.ok(byClass(root, "capture-history"));
});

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

test("1A: shared thumbnails are lazy and released on deletion; stale cards cannot queue a deleted record", async t => {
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
  assert.deepEqual(rail.children.map(card => byClass(card, "queue-cover").children[0].src), ["blob:1", "blob:1"]);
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
  doc.scrollingElement = { scrollTop: 0 };
  doc.body.append = () => {};
  doc.elementFromPoint = () => drop;
  root.contains = node => node === drop;
  root.classList.remove = name => root.classList.toggle(name, false);
  const source = { id: "src", sha256: "f".repeat(64) }, batches = [];
  const gallery = {
    getCards: () => [source], getSelectedIds: () => new Set(), getCardByElement: () => source,
    canDragToQueue: () => true, isBlocked: () => false, onGestureStart() {}, onGestureEnd() {},
    onDropToQueue: items => batches.push(items),
  };
  const engine = createPointer({ gallery, capture, suppressPreview: () => () => {} });
  t.after(() => engine.destroy());
  const target = { closest: () => null, setPointerCapture() {}, releasePointerCapture() {} };
  const file = new File(["test"], "demo.png", { type: "image/png" });
  const data = { types: ["Files"], files: [file] };
  function send(type, clientY) {
    const event = new Event(type, { cancelable: true });
    if (type.startsWith("pointer")) {
      Object.assign(event, { pointerId: 1, button: 0, isPrimary: true, clientY, clientX: 20 });
      Object.defineProperty(event, "target", { value: target });
      Object.defineProperty(event, "dataTransfer", { get() { assert.fail("unexpected file drag access"); } });
    } else event.dataTransfer = data;
    doc.dispatchEvent(event);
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
