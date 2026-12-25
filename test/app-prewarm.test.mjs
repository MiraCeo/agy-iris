import assert from "node:assert/strict";
import { File } from "node:buffer";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createCaller } from "../app/bridge.mjs";
import { createCapture } from "../app/capture.mjs";
import { PillSet } from "../app/pills.mjs";
import { dom, find, image, mountApp } from "./app-fixture.mjs";

const detail = { ...image, width: 3000, height: 2000, format: "png", pixelOpsSupported: true };
const full = { sha256: image.sha256, region: null };
const region = { x: 5, y: 0, w: 1900, h: 900 };
const roi = { sha256: image.sha256, region };
const watermark = items => ({ conversationId: "A", epoch: "E", vaultKey: "V", seq: 0, consumed: items.map(() => null) });
const serverWithSettings = () => ({
  version: "0.3.1", prewarm: 1,
  settings: { vaultDir: "/fixture", vaultEpoch: 3, revision: 1, locale: "zh", hoverDwellMs: 0 },
});

function barrier() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

// Drive only pre-warm debounce callbacks, including cancelled tasks which
// may already have been queued in a suspended host.
function debounce(t) {
  const timers = new Set();
  const start = setTimeout, cancel = clearTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms !== 200) return start(fn, ms, ...args);
    timers.add(fn);
    return fn;
  });
  t.mock.method(globalThis, "clearTimeout", token => { if (!timers.delete(token)) cancel(token); });
  return {
    get size() { return timers.size; },
    get current() { return timers.values().next().value; },
    async fire() {
      assert.equal(timers.size, 1);
      const fn = this.current;
      timers.delete(fn);
      fn();
      await tick();
    },
  };
}

function setup(t, overrides) {
  const clock = debounce(t), sets = [], updates = [];
  let capture;
  t.after(() => capture?.destroy());
  const root = dom(t).capture;
  capture = createCapture({
    root, syncConversation: async () => capture.conversationId, notify() {}, refresh() {},
    updateModelContext: async params => { updates.push(params); return {}; },
    call: async (name, { items }) => watermark(items), ...overrides,
  });
  capture.setPrewarm(items => sets.push(items));
  capture.setConversation("A");
  return { root, capture, sets, updates, clock };
}

test("pill snapshot contains only frozen attachment identities, not composer text or paths", async () => {
  const pills = new PillSet({ updateModelContext: async () => ({}), readConsumption: async ({ items }) => watermark(items) });
  pills.setConversation("A");
  await pills.add({ ...detail, blobPath: "/unused" }, region);
  const snapshot = pills.snapshot();
  assert.deepEqual(snapshot, { conversationId: "A", generation: 1,
    items: [{ ...roi, instanceId: 1, attachedSeq: 0, serverEpoch: "E" }] });
  for (const node of [snapshot, snapshot.items, snapshot.items[0], snapshot.items[0].region]) assert.ok(Object.isFrozen(node));
  await pills.clear();
  assert.equal(snapshot.items.length, 1);
  assert.deepEqual(pills.snapshot(), { conversationId: "A", generation: 2, items: [] });
});

test("no intent until both ACK and watermark succeed; Viewer does not cancel or suppress a queued ROI", async t => {
  const ack = barrier(), baseline = barrier();
  let retry = false;
  const { root, capture, clock, sets } = setup(t, {
    updateModelContext: () => ack.promise,
    call: async () => { if (retry) return watermark([]); await baseline.promise; throw new Error("unconfirmed"); },
  });
  const edit = capture.attach(detail, region);
  await tick();
  assert.equal(clock.size, 0);
  ack.release({});
  await tick();
  assert.equal(clock.size, 0);
  baseline.release();
  assert.equal(await edit, "failed");
  assert.equal(clock.size, 0);
  retry = true;
  capture.setHidden(true);
  assert.equal(await find(root, "capture-action capture-retry").onclick(), "attached");
  await clock.fire();
  assert.deepEqual(sets, [[roi]]);
  await capture.setHidden(false);
  capture.setHidden(true);
  assert.equal(clock.size, 0);
  assert.deepEqual(sets, [[roi]]);
});

test("A → B → A invalidates old timers and requires reattachment; remove/clear/dispose replace the set", async t => {
  const { capture, root, sets, clock, updates } = setup(t);
  await capture.attach(detail);
  const stale = clock.current;
  await capture.attach(detail, region);
  await clock.fire();
  assert.deepEqual(sets, [[full, roi]]);
  capture.setConversation("B");
  capture.setConversation("A");
  stale();
  assert.equal(clock.size, 0);
  assert.deepEqual(sets, [[full, roi], []]);
  assert.equal(updates.length, 2);
  await find(root, "capture-action capture-retry").onclick();
  await clock.fire();
  await find(root, "queue-remove").onclick();
  assert.deepEqual(sets.slice(-2), [[full, roi], [roi]]);
  await find(root, "capture-heading").children.at(-1).onclick();
  assert.deepEqual(sets.at(-1), []);
  assert.equal(capture.busy, false);
  await capture.attach(detail);
  await clock.fire();
  capture.destroy();
  assert.deepEqual(sets.slice(-2), [[full], []]);
  assert.equal(updates.length, 6);
});

test("active upload and uncertain commit suppress even manual additions until final receipt", async t => {
  const begin = barrier(), unconfirmed = barrier();
  let commits = 0;
  const { root, capture, sets, clock } = setup(t, { async call(name, args) {
    if (name === "ingest_begin") return begin.promise;
    if (name === "ingest_chunk") return { nextOffset: 1 };
    if (name === "ingest_commit") {
      if (++commits === 1) {
        unconfirmed.release();
        throw Object.assign(new Error(), { code: "VAULT_BUSY" });
      }
      return { sha256: detail.sha256, beginConversationId: "A", attachAllowed: true };
    }
    if (name === "detail") return detail;
    return watermark(args.items);
  } });
  const [input, , jobs] = root.children;
  input.files = [new File(["a"], "x.png", { type: "image/png" })];
  input.onchange();
  await capture.attach(detail, region);
  assert.equal(clock.size, 0);
  begin.release({ uploadId: "U" });
  await unconfirmed.promise;
  await tick();
  assert.equal(clock.size, 0);
  await jobs.children[0].children[2].onclick();
  await clock.fire();
  assert.deepEqual(sets, [[roi, full]]);
  assert.equal(commits, 2);
});

test("bridge: four shared slots, open > normal > replaceable prewarm, at most one control in flight", async () => {
  const started = [], finish = [];
  const invoke = createCaller({ callServerTool({ name, arguments: { revision } }) {
    started.push([name, revision]);
    return new Promise(resolve => finish.push(() => resolve({ structuredContent: { ok: true, data: {} } })));
  } });
  const work = Array.from({ length: 4 }, () => invoke("image"));
  const replace = revision => invoke("prewarm", { revision });
  work.push(replace(1), replace(2), invoke("list"), invoke("open"));
  assert.equal(started.length, 4);
  finish[0](); finish[1](); finish[2]();
  await tick();
  assert.deepEqual(started.slice(4), [["iris_app_open", undefined], ["iris_app_list", undefined]]);
  finish[4]();
  await tick();
  work.push(replace(3), replace(4));
  assert.deepEqual(started.slice(6), [["iris_app_prewarm", 2]]);
  finish[6]();
  await tick();
  assert.deepEqual(started.slice(7), [["iris_app_prewarm", 4]]);
  finish[3](); finish[5](); finish[7]();
  await Promise.all(work);
});

async function select(n) {
  await n.overview.onclick();
  await find(n.images, "tile-open").onclick();
}

test("real SDK: version alone never enables prewarm; hot-upgrade negotiates _meta and downgrade cancels queued sends", async t => {
  const clock = debounce(t), server = serverWithSettings();
  delete server.prewarm;
  const { n, barriers, updates, change } = await mountApp(t, { aux: true, server });
  await select(n);
  assert.equal(clock.size, 0);
  server.prewarm = "1";
  change("A");
  await tick();
  assert.equal(clock.size, 0);
  server.prewarm = 1;
  change("A");
  await tick();
  assert.equal(clock.size, 1);
  delete server.prewarm;
  barriers.holdOpen = true;
  change("A");
  await clock.fire();
  barriers.release();
  await tick();
  assert.deepEqual(barriers.prewarms, []);
  assert.equal(updates.length, 1);
});

for (const error of [null, "VAULT_CHANGED", "APP_OPERATION_FAILED"]) {
  test("real SDK: silent " + (error ?? "ACK") + " cannot reload, toast, edit or consume; real reads still prune", async t => {
    const clock = debounce(t);
    const { n, barriers, updates, change, reads, lists } = await mountApp(t, { aux: true, server: serverWithSettings() });
    barriers.prewarmError = error;
    await select(n);
    const before = lists.length;
    n.toast.hidden = true;
    await clock.fire();
    const [intent] = barriers.prewarms;
    assert.match(intent.paneId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.deepEqual(intent, { vaultEpoch: 3, paneId: intent.paneId, revision: 1, items: [full] });
    assert.equal(clock.size, 0);
    assert.equal(n.toast.hidden, true);
    assert.equal(find(n.capture, "capture-state").dataset.status, "attached");
    assert.equal(lists.length, before);
    assert.deepEqual(reads, [{ host: "A", items: [] }]);
    assert.equal(updates[0].params.content[0].text, "[agy-iris] Original image 40×20.\nref=" + image.sha256 +
      '\nUse iris_inspect; use layout:"pages" for full reading.');
    barriers.consumed = 12;
    change("A");
    await tick();
    assert.equal(n.capture.dataset.queued, "false");
    assert.equal(updates.length, 1);
    assert.deepEqual(barriers.prewarms, [intent, { ...intent, revision: 2, items: [] }]);
    assert.equal(n.toast.hidden, true);
  });
}

test("real SDK: a held prewarm after consumption never blocks Settings", async t => {
  const clock = debounce(t);
  const { n, barriers, change } = await mountApp(t, { aux: true, server: serverWithSettings() });
  barriers.holdPrewarm = true;
  await select(n);
  await clock.fire();
  barriers.consumed = 12;
  change("A");
  await tick();
  await n["settings-toggle"].onclick();
  assert.equal(n["vault-blocked"].hidden, true);
  assert.equal(n["vault-preview"].disabled, false);
  assert.equal(barriers.prewarms.length, 1);
  barriers.releasePrewarm();
  await tick();
  assert.deepEqual(barriers.prewarms.map(req => req.items), [[full], []]);
});

test("real SDK: vault remount and page disposal revoke the correct epoch with monotonic pane revisions", async t => {
  const clock = debounce(t), server = serverWithSettings();
  const { n, barriers, updates, change } = await mountApp(t, { aux: true, server });
  await select(n);
  await clock.fire();
  server.settings.vaultEpoch++;
  change("A");
  await tick();
  await select(n);
  await clock.fire();
  window.dispatchEvent(new Event("pagehide"));
  await tick();
  assert.equal(new Set(barriers.prewarms.map(req => req.paneId)).size, 1);
  assert.deepEqual(barriers.prewarms.map(({ vaultEpoch, revision, items }) => [vaultEpoch, revision, items]),
    [[3, 1, [full]], [3, 2, []], [4, 3, [full]], [4, 4, []]]);
  assert.equal(updates.length, 2);
});

for (const mode of ["failOpen", "incompleteOpen"]) {
  test("P2-04: real SDK clears stale prewarm capability when open fails (" + mode + ") during server downgrade", async t => {
    const clock = debounce(t), server = serverWithSettings();
    const { n, barriers, change } = await mountApp(t, { aux: true, server });
    await select(n);
    assert.equal(clock.size, 1);
    delete server.prewarm;
    barriers.holdOpen = true;
    barriers[mode] = true;
    change("A");
    await clock.fire();
    barriers.release();
    await tick();
    assert.deepEqual(barriers.prewarms, []);
  });
}

test("R2-P2-01: out-of-order older open cannot revive stale prewarm capability after newer open failed on downgrade", async t => {
  const clock = debounce(t), server = serverWithSettings();
  const { n, barriers, change } = await mountApp(t, { aux: true, server });
  await select(n);
  assert.equal(clock.size, 1);
  // Hold older open (#1 with prewarm:1), then downgrade and fail newer open (#2), then release older (#1).
  barriers.holdOpen = true;
  change("A");
  await tick();
  const releaseOlder = barriers.release;
  delete server.prewarm;
  barriers.failOpen = true;
  change("A");
  await tick();
  releaseOlder();
  await tick();
  if (clock.size) await clock.fire();
  await tick();
  assert.deepEqual(barriers.prewarms, []);
});

test("R2-P2-02: switching A -> B when first open fails and second recovers still revokes A's prewarm ([1, 0])", async t => {
  const clock = debounce(t), server = serverWithSettings();
  const { n, barriers, change } = await mountApp(t, { aux: true, server });
  await select(n);
  await clock.fire();
  assert.deepEqual(barriers.prewarms.map(r => r.items.length), [1]);
  barriers.failOpen = true;
  change("B");
  await tick();
  change("B");
  await tick();
  assert.equal(clock.size, 0);
  assert.deepEqual(barriers.prewarms.map(r => r.items.length), [1, 0]);
});

test("R3-P2-02: aborted empty revoke during overlapping failed open keeps serverDirty and resends revoke on recovery", async t => {
  const clock = debounce(t), server = serverWithSettings();
  const { n, barriers, change } = await mountApp(t, { aux: true, server });
  await select(n);
  await clock.fire();
  assert.deepEqual(barriers.prewarms.map(r => r.items.length), [1]);
  // Hold the empty revoke triggered by switching to B, then fail an overlapping open (aborting that revoke),
  // then recover on B: capture must resend the empty revoke because the first one never ACKed.
  barriers.holdPrewarm = true;
  change("B");
  await tick();
  assert.equal(barriers.prewarms.length, 2);
  barriers.failOpen = true;
  change("B");
  await tick();
  barriers.releasePrewarm();
  await tick();
  change("B");
  await tick();
  assert.deepEqual(barriers.prewarms.map(r => r.items.length), [1, 0, 0]);
});

test("R4-P2-05: failed empty revoke on APP_OPERATION_FAILED never auto-retries on ordinary UI redraws", async t => {
  const clock = debounce(t), server = serverWithSettings();
  const { n, barriers, change } = await mountApp(t, { aux: true, server });
  await select(n);
  await clock.fire();
  assert.deepEqual(barriers.prewarms.map(r => r.items.length), [1]);
  barriers.prewarmError = "APP_OPERATION_FAILED";
  await select(n);
  await tick();
  assert.deepEqual(barriers.prewarms.map(r => r.items.length), [1, 0]);
  // Ordinary host check / UI redraw must NOT trigger a third empty revoke.
  barriers.prewarmError = null;
  change("A");
  await tick();
  assert.deepEqual(barriers.prewarms.map(r => r.items.length), [1, 0]);
});
