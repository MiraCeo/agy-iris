import assert from "node:assert/strict";
import { File } from "node:buffer";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createCapture } from "../app/capture.mjs";

function setup(t, call) {
  function element() {
    const flags = new Set();
    return {
      children: [], hidden: false, dataset: {}, setAttribute() {}, remove() {},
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
