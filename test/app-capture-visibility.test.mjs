import assert from "node:assert/strict";
import { File } from "node:buffer";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createCapture } from "../app/capture.mjs";
import { createPointer } from "../app/pointer.mjs";

function setup(t, call) {
  function element() {
    const flags = new Set();
    return {
      children: [], hidden: false, dataset: {}, style: {}, setAttribute() {}, remove() {},
      append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = items; },
      classList: {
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
    root, call, syncConversation: async () => "A", updateModelContext: async () => ({}), notify() {}, refresh() {},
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
