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
  version: "0.3.2", prewarm: 1,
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

function terminalSetup(t, overrides) {
  const session = setup(t, overrides);
  const calls = [];
  session.capture.setPrewarm((items, { revision, signal }) => {
    const { promise, release } = barrier();
    calls.push({ items, revision, signal, finish: states => release({ accepted: true, revision, states }) });
    return items.length ? promise : { accepted: true };
  }, true);
  return { ...session, calls, cards: find(session.root, "queue-rail").children };
}

const small = (id, width = 640, height = 360) => ({ ...detail, sha256: id.repeat(64), width, height });
const badges = cards => cards.map(card => find(card, "queue-warm").textContent);
const ids = capture => capture.queueSnapshot().items.map(item => item.instanceId);
const wires = call => call.items.map(item => item.sha256[0]);

test("sheet-pack entry, reorder and exit retire only the affected attempts and terminal states", async t => {
  const { capture, cards, calls, clock } = terminalSetup(t);
  const b = small("b"), c = small("c");
  await capture.setFull([b, detail], true); // a is too large to pack
  await clock.fire();
  calls[0].finish(["direct", "ready"]);
  await tick();
  const independent = calls[0].items[1];
  await capture.attach(c);
  assert.deepEqual(badges(cards), ["", "就绪", ""]);
  await clock.fire();
  assert.equal(calls.length, 2, "entering a group without removals must not revoke the old set first");
  const pair = calls[1];
  assert.deepEqual(pair.items, [{ sha256: b.sha256, region: null, attempt: pair.revision },
    independent, { sha256: c.sha256, region: null, attempt: pair.revision }]);
  pair.finish(["cold", "ready", "ready"]);
  await tick();
  const [first, large, last] = ids(capture);
  await capture.reorder([last, large, first]);
  assert.deepEqual(badges(cards), ["", "就绪", ""]);
  await clock.fire();
  const reversed = calls[2];
  assert.deepEqual(wires(reversed), ["c", "a", "b"]);
  assert.deepEqual(reversed.items.map(i => i.attempt), [reversed.revision, independent.attempt, reversed.revision]);
  reversed.finish(["ready", "ready", "cold"]);
  await tick();
  await capture.setFull([c], false);
  assert.deepEqual(calls[3].items, [independent], "revoke the old pair immediately, not just its removed member");
  assert.deepEqual(badges(cards), ["就绪", ""]);
  await clock.fire();
  assert.deepEqual(calls[4].items, [independent, { sha256: b.sha256, region: null, attempt: calls[4].revision }]);
  calls[4].finish(["ready", "direct"]);
  await tick();
  assert.deepEqual(badges(cards), ["就绪", "直读"]);
});

test("crop-pack entry replaces a cold single; swapping boxes changes the attempt and preserves ROI numbers", async t => {
  const { capture, cards, calls, clock, updates } = terminalSetup(t);
  const second = { ...region, x: 31 };
  await capture.attach(detail, region);
  await clock.fire();
  calls[0].finish(["cold"]);
  await tick();
  await capture.attach(detail, second);
  await clock.fire();
  const pair = calls[1];
  assert.deepEqual(pair.items.map(i => i.region), [region, second]);
  assert.ok(pair.items.every(i => i.attempt === pair.revision && i.attempt > calls[0].revision));
  pair.finish(["ready", "ready"]);
  await tick();
  await capture.reorder(ids(capture).reverse());
  assert.deepEqual(badges(cards), ["", ""]);
  await clock.fire();
  const latest = calls[2];
  assert.deepEqual(latest.items, [second, region].map(region => ({ ...full, region, attempt: latest.revision })));
  assert.deepEqual(capture.queueSnapshot().items.map(i => i.number), [2, 1]);
  assert.ok(updates.at(-1).content[0].text.endsWith("boxes=" + JSON.stringify([second, region])));
  latest.finish(["ready", "ready"]);
  await tick();
  assert.deepEqual(badges(cards), ["就绪", "就绪"]);
});

test("a cold member excludes its whole pack; retry refreshes that pack alone, never the composer", async t => {
  const { capture, cards, calls, clock, updates } = terminalSetup(t);
  await capture.setFull([small("b"), small("c")], true);
  await capture.attach(detail, region);
  await capture.attach(detail, { ...region, x: 10 });
  await capture.setFull([small("d", 2200), small("e", 2200)], true);
  await clock.fire();
  calls[0].finish(["ready", "cold", "cold", "direct", "cold", "ready"]);
  await tick();
  await capture.attach(small("f", 2200));
  const count = updates.length;
  assert.deepEqual(calls[1].items, [calls[0].items[5]]);
  await clock.fire();
  assert.deepEqual(wires(calls[2]), ["e", "f"]);
  calls[2].finish(["ready", "direct"]);
  await tick();
  assert.deepEqual(badges(cards), ["就绪", "冷回退", "冷回退", "直读", "冷回退", "就绪", "直读"]);
  find(cards[1], "queue-retry-warm").onclick();
  const sheet = calls[3];
  assert.deepEqual(wires(sheet), ["b", "c", "e", "f"]);
  assert.deepEqual(sheet.items.slice(2), calls[2].items);
  assert.ok(sheet.items.slice(0, 2).every(i => i.attempt === sheet.revision));
  assert.deepEqual(badges(cards).slice(0, 4), ["预热中", "预热中", "冷回退", "直读"]);
  sheet.finish(["cold", "ready", "ready", "direct"]);
  await tick();
  find(cards[2], "queue-retry-warm").onclick();
  const crop = calls[4];
  assert.deepEqual(crop.items, [
    ...calls[0].items.slice(2, 4).map(i => ({ ...i, attempt: crop.revision })), ...calls[2].items,
  ]);
  assert.deepEqual(badges(cards).slice(0, 4), ["冷回退", "就绪", "预热中", "预热中"]);
  crop.finish(["ready", "ready", "ready", "direct"]);
  await tick();
  assert.equal(clock.size, 0);
  assert.equal(updates.length, count);
});

test("cold filtering and independent retry cannot turn a 33-tile draft into a different crop pack", async t => {
  const { capture, cards, calls, clock } = terminalSetup(t);
  const large = { ...detail, width: 54000 };
  for (const [x, w] of [[0, 54000], [1, 100], [2, 100]]) await capture.attach(large, { x, y: 0, w, h: 1 });
  await capture.attach(small("b", 2100));
  await clock.fire();
  calls[0].finish(["cold", "ready", "ready", "cold"]);
  await tick();
  await capture.attach(small("c", 2100));
  assert.deepEqual(calls[1].items, []);
  await clock.fire();
  assert.deepEqual(wires(calls[2]), ["c"]);
  calls[2].finish(["direct"]);
  await tick();
  find(cards[3], "queue-retry-warm").onclick();
  assert.deepEqual(wires(calls[3]), ["b", "c"]);
  calls[3].finish(["direct", "direct"]);
  await tick();
  find(cards[0], "queue-retry-warm").onclick();
  assert.deepEqual(wires(calls[4]), ["a", "a", "a", "b", "c"]);
  assert.deepEqual(calls[4].items.slice(1, 3), calls[0].items.slice(1, 3));
});

test("upload pause during a topology debounce and during its resumed wait never strands warming badges", async t => {
  let begin;
  const { capture, root, cards, calls, clock } = terminalSetup(t, {
    call: (name, args) => name === "ingest_begin" ? begin.promise : Promise.resolve(watermark(args.items)),
  });
  const pause = async () => {
    begin = barrier();
    const [input] = root.children;
    input.files = [new File(["x"], "other.png", { type: "image/png" })];
    input.onchange();
    await tick();
    assert.equal(clock.size, 0);
    assert.deepEqual(calls.at(-1).items, []);
    assert.deepEqual(badges(cards), ["", ""]);
  };
  const resume = async () => {
    begin.release(Promise.reject(Object.assign(new Error(), { code: "UPLOAD_SIZE" })));
    await tick();
    await clock.fire();
    assert.deepEqual(wires(calls.at(-1)), ["b", "c"]);
    assert.deepEqual(badges(cards), ["预热中", "预热中"]);
  };
  await capture.attach(small("b"));
  await clock.fire();
  calls[0].finish(["direct"]);
  await tick();
  await capture.attach(small("c"));
  const stale = clock.current;
  await pause();
  stale();
  assert.equal(calls.length, 2);
  await resume();
  const held = calls.at(-1);
  await pause();
  assert.ok(held.signal.aborted);
  await resume();
  held.finish(["cold", "cold"]);
  calls.at(-1).finish(["ready", "ready"]);
  await tick();
  assert.deepEqual(badges(cards), ["就绪", "就绪"]);
  assert.equal(clock.size, 0);
});

test("AB → AC → AB with unchanged instances rejects both late terminal replies, even for the same pack key", async t => {
  const { capture, cards, calls, clock } = terminalSetup(t);
  // Exactly two fit. The third is independent; all three instances survive.
  await capture.setFull(Array.from("abc", id => small(id, 950, 1200)), true);
  await clock.fire();
  const [a, b, c] = ids(capture);
  await capture.reorder([a, c, b]);
  await capture.reorder([a, b, c]);
  assert.deepEqual(calls.map(wires), [["a", "b", "c"], ["a", "c", "b"], ["a", "b", "c"]]);
  assert.deepEqual(calls.map(call => call.signal.aborted), [true, true, false]);
  for (const { items, revision } of calls) assert.ok(items.every(i => i.attempt === revision));
  calls[1].finish(["cold", "cold", "cold"]);
  await tick();
  assert.deepEqual(badges(cards), ["预热中", "预热中", "预热中"]);
  calls[2].finish(["ready", "ready", "direct"]);
  await tick();
  calls[0].finish(["cold", "cold", "cold"]);
  await tick();
  assert.deepEqual(badges(cards), ["就绪", "就绪", "直读"]);
  assert.equal(clock.size, 0);
});

test("committed history clear collapses the tray and releases busy once even when a concurrent read already emptied it", async t => {
  const states = [], pending = barrier();
  let capture, history = [{ ...detail, region: null, consumedAt: 123 }];
  const session = setup(t, {
    onSelection() { if (capture) states.push(capture.busy); },
    async call(name, args) {
      if (name === "manage") return pending.promise;
      return { ...watermark(args.items), history };
    },
  });
  capture = session.capture;
  const [, , , tray, toggle] = session.root.children;
  capture.setHistoryClear(true);
  await tick();
  await toggle.click();
  const clear = session.root.querySelector(".capture-history-clear");
  assert.equal(clear.hidden, false);
  states.length = 0;
  const clearing = clear.click();
  assert.ok(capture.busy);
  history = [];
  await capture.checkConsumption();
  assert.deepEqual(states, [true]);
  pending.release({ ok: true, action: "clearHistory", scope: "current", changed: true,
    clearedConversations: 1, clearedEntries: 1 });
  await clearing;
  assert.deepEqual(states, [true, false]);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.ok(toggle.hidden && tray.hidden && clear.hidden && !clear.disabled);
  assert.equal(find(tray, "capture-history").children.length, 0);
});

test("batch reorder keeps debounce, outstanding attempts and terminal badges on the same instances", async t => {
  const { capture, clock, cards, calls, updates } = terminalSetup(t);
  const { rail, canReorder } = capture.queueSnapshot();
  rail.insertBefore = (node, before) => {
    cards.splice(cards.indexOf(node), 1);
    cards.splice(before ? cards.indexOf(before) : cards.length, 0, node);
  };
  const batch = Array.from("abc", s => ({ ...detail, sha256: s.repeat(64) }));
  const summary = await capture.setFull([batch[0], ...batch], true);
  assert.deepEqual(summary.addedItems, batch);
  assert.equal(updates.length, 1);
  const debounce = clock.current;
  const [a, b, c] = capture.queueSnapshot().items.map(item => item.instanceId);
  assert.equal(canReorder(), true);
  assert.equal(await capture.reorder([b, a, c]), "attached");
  assert.equal(clock.current, debounce);
  await clock.fire();
  assert.deepEqual(calls[0].items.map(item => item.sha256), batch.map(item => item.sha256));
  await capture.reorder([c, b, a]);
  assert.equal(calls[0].signal.aborted, false);
  calls[0].finish(["ready", "cold", "direct"]);
  await tick();
  const badges = () => cards.map(card => find(card, "queue-warm").textContent);
  assert.deepEqual(badges(), ["直读", "冷回退", "就绪"]);
  await capture.reorder([b, c, a]);
  assert.deepEqual(badges(), ["冷回退", "直读", "就绪"]);
  assert.equal((await capture.setFull(batch, true)).already, 3);
  assert.equal(updates.length, 4);
  assert.equal(calls.length, 1);
  assert.equal(clock.size, 0);
});

test("batch addition allocates attempts only to new instances, after successful attachment", async t => {
  const { capture, clock, calls } = terminalSetup(t);
  await capture.attach(detail);
  await clock.fire();
  calls[0].finish(["ready"]);
  await tick();
  const other = { ...detail, sha256: "2".repeat(64) };
  const result = await capture.setFull([detail, other, { item: other }], true);
  assert.deepEqual(result.addedItems, [other]);
  await clock.fire();
  assert.equal(calls.length, 2);
  // Prewarm replaces the entire subscription. The old attempt is retained.
  const [old, fresh] = calls[1].items;
  assert.deepEqual(old, calls[0].items[0]);
  assert.ok(fresh.attempt > old.attempt);
  assert.equal(fresh.sha256, other.sha256);
});

test("eight attachments use one ordered terminal request; retry only changes the cold item's attempt", async t => {
  let renders = 0, reads = 0;
  const { capture, cards, clock, calls, updates } = terminalSetup(t, {
    onSelection() { renders++; },
    async call(name, { items }) { reads++; return watermark(items); },
  });
  for (let i = 0; i < 8; i++) await capture.attach({ ...detail, sha256: String(i).repeat(64) }, i % 2 ? region : null);
  assert.equal(calls.length, 0);
  const before = [renders, reads, updates.length];
  await clock.fire();
  const [first] = calls;
  assert.equal(first.items.length, 8);
  assert.ok(first.items.every(({ attempt }) => Number.isSafeInteger(attempt) && attempt > 0));
  const labels = () => cards.map(card => find(card, "queue-warm").textContent);
  assert.deepEqual(labels(), Array(8).fill("预热中"));
  capture.setHidden(true); // Viewer visibility is not a subscription change.
  assert.equal(first.signal.aborted, false);
  first.finish(["direct", "cold", "skip", "ready", "direct", "ready", "direct", "ready"]);
  await tick();
  assert.deepEqual(labels(), ["直读", "冷回退", "", "就绪", "直读", "就绪", "直读", "就绪"]);
  assert.equal(calls.length, 1);
  assert.equal(clock.size, 0);
  find(cards[1], "queue-retry-warm").onclick();
  assert.equal(calls.length, 2);
  const retry = calls[1];
  assert.ok(retry.items[1].attempt > first.items[1].attempt);
  assert.deepEqual(retry.items, first.items.map((item, i) => i === 1 ? { ...item, attempt: retry.items[1].attempt } : item));
  assert.deepEqual(labels().slice(0, 4), ["直读", "预热中", "", "就绪"]);
  retry.finish(["direct", "ready", "skip", "ready", "direct", "ready", "direct", "ready"]);
  await tick();
  assert.equal(labels()[1], "就绪");
  assert.equal(clock.size, 0);
  assert.deepEqual([renders, reads, updates.length], before);
  assert.equal(calls.length, 2);
});

test("a clear observed on the next focus check retires ready badges without a retry or host write", async t => {
  let generation = 0;
  const server = { ...serverWithSettings(), prewarmResult: 1, reply({ name }, result) {
    if (name === "iris_app_open" && generation) result._meta["agy-iris/crop-gen"] = generation;
    return result;
  } };
  const clock = debounce(t);
  const { n, barriers, updates, change } = await mountApp(t, { aux: true, server });
  barriers.prewarmReply = ({ revision }) => ({ accepted: true, revision, states: ["ready"] });
  await select(n);
  await clock.fire();
  const badge = find(n.capture, "queue-warm");
  assert.equal(badge.textContent, "就绪");
  generation = 1;
  change("A", "focus");
  await tick();
  assert.equal(badge.textContent, "冷回退");
  assert.equal(badge.hidden, true, "a cache clear replaces rather than stacks badges");
  const retry = find(n.capture, "queue-retry-warm");
  assert.equal(retry.hidden, false);
  assert.equal(retry.textContent, "冷回退 ↻");
  assert.equal(retry.attributes["aria-label"], "重试预热");
  assert.equal(clock.size, 0);
  assert.equal(barriers.prewarms.filter(r => r.items.length).length, 1);
  assert.equal(updates.length, 1);
});

test("same SHA and ROI re-add has a fresh attempt even when the bridge coalesces the empty revoke", async t => {
  const { capture, root, clock, updates } = setup(t);
  const open = barrier(), requests = [];
  const invoke = createCaller({ callServerTool({ name, arguments: args }, { signal }) {
    if (name === "iris_app_open") return open.promise;
    const { promise, release } = barrier();
    requests.push({ args, signal, finish: state => release({ structuredContent: {
      ok: true, data: { accepted: true, revision: args.revision, states: [state] },
    } }) });
    return promise; // Host deliberately ignores abort.
  } });
  capture.setPrewarm((items, { signal, revision }) => invoke("prewarm", { items, revision, ...(signal && { waitForResult: true }) }, signal), true);
  await capture.attach(detail, region);
  await clock.fire();
  const pending = invoke("open");
  await find(root, "queue-remove").onclick();
  assert.equal(requests[0].signal.aborted, true);
  await capture.attach(detail, region);
  await clock.fire();
  assert.equal(requests.length, 1);
  open.release({ structuredContent: { ok: true, data: {} } });
  await pending;
  assert.equal(requests.length, 2);
  const [first, second] = requests;
  assert.equal(second.args.revision, first.args.revision + 2);
  assert.ok(second.args.items[0].attempt > first.args.items[0].attempt);
  const badge = find(find(root, "queue-rail").children.at(-1), "queue-warm");
  first.finish("ready");
  await tick();
  assert.equal(badge.textContent, "预热中");
  second.finish("cold");
  await tick();
  assert.equal(badge.textContent, "冷回退");
  assert.equal(updates.length, 3);
});

test("A → B → A with the same restored instance rejects the previous generation's late status", async t => {
  const { capture, root, cards, calls, clock, updates } = terminalSetup(t);
  await capture.attach(detail, region);
  await clock.fire();
  capture.setConversation("B");
  capture.setConversation("A");
  assert.equal(calls[0].signal.aborted, true);
  assert.deepEqual(calls[1].items, []);
  assert.equal(calls[1].signal, undefined);
  assert.equal(clock.size, 0);
  await find(root, "capture-action capture-retry").onclick();
  await clock.fire();
  assert.ok(calls[2].items[0].attempt > calls[0].items[0].attempt);
  calls[2].finish(["cold"]);
  await tick();
  calls[0].finish(["ready"]);
  await tick();
  assert.equal(find(cards.at(-1), "queue-warm").textContent, "冷回退");
  assert.equal(updates.length, 2);
});

test("an added attachment immediately replaces a held waiter and retains the overlapping attempt", async t => {
  const { capture, cards, calls, clock } = terminalSetup(t);
  await capture.attach(detail);
  await clock.fire();
  await capture.attach(detail, region);
  assert.equal(calls[0].signal.aborted, true);
  assert.deepEqual(calls[1].items[0], calls[0].items[0]);
  assert.equal(clock.size, 0);
  calls[0].finish(["ready"]);
  await tick();
  assert.equal(find(cards[0], "queue-warm").textContent, "预热中");
  capture.destroy();
  assert.equal(calls[1].signal.aborted, true);
  assert.deepEqual(calls[2].items, []);
  calls[1].finish(["ready", "ready"]);
  await tick();
  assert.equal(calls.length, 3);
});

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
  await (find(n.images, "tile-queue") ?? find(n.images, "tile-open")).onclick();
}

test("real SDK: terminal opt-in is independent, strictly negotiated and withdrawn on downgrade", async t => {
  const server = { ...serverWithSettings(), prewarmResult: "1" }, clock = debounce(t);
  const { n, barriers, change, cancelled, updates } = await mountApp(t, { aux: true, server });
  await select(n);
  const badge = find(n.capture, "queue-warm");
  await clock.fire();
  assert.deepEqual(barriers.prewarms[0].items, [full]);
  assert.equal(barriers.prewarms[0].waitForResult, undefined);
  assert.equal(badge.hidden, true);
  server.prewarmResult = 1;
  change("A");
  await tick();
  barriers.prewarmReply = ({ revision }) => ({ accepted: true, revision, states: ["ready"] });
  barriers.holdPrewarm = true;
  await clock.fire();
  const request = barriers.prewarms[1];
  assert.equal(request.waitForResult, true);
  assert.ok(request.items[0].attempt > 0);
  assert.equal(badge.textContent, "预热中");
  delete server.prewarmResult;
  change("A");
  await tick();
  assert.ok(cancelled.includes(barriers.heldPrewarmId));
  assert.equal(badge.hidden, true);
  barriers.releasePrewarm();
  await clock.fire();
  assert.deepEqual(barriers.prewarms[2].items, [full]);
  assert.equal(barriers.prewarms[2].waitForResult, undefined);
  assert.equal(badge.hidden, true);
  assert.equal(updates.length, 1);
});

test("real SDK: consumption cancels a terminal wait and sends a non-waiting revoke before its late reply", async t => {
  const server = { ...serverWithSettings(), prewarmResult: 1 }, clock = debounce(t);
  const { n, barriers, change, cancelled, updates } = await mountApp(t, { aux: true, server });
  await select(n);
  barriers.holdPrewarm = true;
  await clock.fire();
  barriers.consumed = 12;
  change("A");
  await tick();
  assert.ok(cancelled.includes(barriers.heldPrewarmId));
  assert.equal(n.capture.dataset.queued, "false");
  assert.deepEqual(barriers.prewarms.map(r => [r.waitForResult, r.items.length]), [[true, 1], [undefined, 0]]);
  barriers.releasePrewarm();
  await tick();
  assert.equal(updates.length, 1);
  assert.equal(clock.size, 0);
});

test("real SDK: vault remount isolates late states; retry sends a new attempt, never a composer update", async t => {
  const server = { ...serverWithSettings(), prewarmResult: 1 }, clock = debounce(t);
  const { n, barriers, change, cancelled, updates, reads } = await mountApp(t, { aux: true, server });
  let state = "ready";
  barriers.prewarmReply = ({ revision, items }) => items.length ? { accepted: true, revision, states: [state] } : { accepted: true };
  barriers.holdPrewarm = true;
  await select(n);
  await clock.fire();
  server.settings.vaultEpoch++;
  change("A");
  await tick();
  assert.ok(cancelled.includes(barriers.heldPrewarmId));
  state = "cold";
  await select(n);
  await clock.fire();
  const badge = find(n.capture, "queue-warm"), retry = find(n.capture, "queue-retry-warm");
  assert.equal(badge.textContent, "冷回退");
  assert.equal(badge.hidden, true);
  assert.equal(retry.hidden, false);
  barriers.releasePrewarm();
  await tick();
  assert.equal(badge.textContent, "冷回退");
  state = "ready";
  const before = reads.length;
  retry.onclick();
  assert.equal(badge.textContent, "预热中");
  assert.equal(badge.hidden, false);
  assert.equal(retry.hidden, true);
  await tick();
  assert.equal(badge.textContent, "就绪");
  assert.equal(retry.hidden, true);
  assert.deepEqual(barriers.prewarms.map(r => [r.vaultEpoch, r.revision, r.items.length]),
    [[3, 1, 1], [3, 2, 0], [4, 3, 1], [4, 4, 1]]);
  const attempts = barriers.prewarms.flatMap(r => r.items.map(i => i.attempt));
  assert.equal(new Set(attempts).size, 3);
  assert.equal(reads.length, before);
  assert.equal(updates.length, 2);
  assert.equal(clock.size, 0);
});

for (const mode of ["ack", "stale", "length", "unknown", "VAULT_CHANGED", "APP_OPERATION_FAILED"]) {
  test("real SDK: terminal wait ignores " + mode + " without a badge, reload, toast, consumption or poll", async t => {
    const server = { ...serverWithSettings(), prewarmResult: 1 }, clock = debounce(t);
    const { n, barriers, updates, reads, lists } = await mountApp(t, { aux: true, server });
    assert.deepEqual(reads.splice(0), [{ host: "A", items: [] }], "initial history read");
    await select(n);
    const before = lists.length;
    n.toast.hidden = true;
    if (mode.includes("_")) barriers.prewarmError = mode;
    if (mode !== "ack") barriers.prewarmReply = ({ revision }) => ({
      accepted: true, revision: mode === "stale" ? revision - 1 : revision,
      states: mode === "length" ? ["ready", "ready"] : [mode === "unknown" ? "hot" : "ready"],
    });
    await clock.fire();
    assert.equal(barriers.prewarms.length, 1);
    assert.equal(barriers.prewarms[0].waitForResult, true);
    assert.equal(find(n.capture, "queue-warm").hidden, true);
    assert.equal(find(n.capture, "capture-state").dataset.status, "attached");
    assert.equal(clock.size, 0);
    assert.equal(n.toast.hidden, true);
    assert.equal(lists.length, before);
    assert.equal(updates.length, 1);
    assert.deepEqual(reads, [{ host: "A", items: [] }]);
  });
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
    assert.deepEqual(reads.splice(0), [{ host: "A", items: [] }], "initial history read");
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

test("P1-04: unrelated failed upload pauses prewarm without auto-retrying a previously cold item", async t => {
  const { capture, root, cards, calls, clock } = terminalSetup(t, {
    call(name, args) {
      if (name === "ingest_begin") return Promise.reject(Object.assign(new Error("UPLOAD_SIZE"), { code: "UPLOAD_SIZE" }));
      return Promise.resolve(watermark(args.items));
    },
  });
  await capture.attach(detail);
  await clock.fire();
  assert.equal(calls.length, 1);
  calls[0].finish(["cold"]);
  await tick();
  assert.equal(find(cards[0], "queue-warm").textContent, "冷回退");
  const file = new File([new Uint8Array([137, 80, 78, 71])], "other.png", { type: "image/png" });
  const [input] = root.children;
  input.files = [file];
  await input.onchange();
  await tick();
  assert.equal(clock.size, 0);
  // Only the empty revoke during upload; no automatic re-submission of the cold item.
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].items, []);
  assert.equal(find(cards[0], "queue-warm").textContent, "冷回退");
  // Explicit manual retry still works with a fresh attempt.
  find(cards[0], "queue-retry-warm").onclick();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].items.length, 1);
  assert.ok(calls[2].items[0].attempt > calls[0].items[0].attempt);
  capture.destroy();
});

test("R2-P1-02 & R2-P2-03: manual retry cancels pending 200ms debounce timer; upload pause disables retry button", async t => {
  const begin = barrier();
  const { capture, root, cards, calls, clock } = terminalSetup(t, {
    call(name, args) {
      if (name === "ingest_begin") return begin.promise;
      return Promise.resolve(watermark(args.items));
    },
  });
  const second = { ...detail, sha256: "2".repeat(64) };
  await capture.attach(detail);
  await clock.fire();
  calls[0].finish(["cold"]);
  await tick();
  // Attach B -> arms 200ms debounce timer for [B] only (excluding cold A).
  await capture.attach(second);
  assert.equal(clock.size, 1);
  const staleCallback = clock.current;
  // Click retry on A within 200ms: cancels debounce timer and submits [A, B].
  find(cards[0], "queue-retry-warm").onclick();
  assert.equal(clock.size, 0);
  const retryIdx = calls.length - 1;
  assert.equal(calls[retryIdx].items.length, 2);
  // Even if an already-queued timer callback fires late, it must not clobber the retry.
  staleCallback();
  await tick();
  assert.equal(calls.length, retryIdx + 1);
  assert.equal(calls[retryIdx].signal.aborted, false);
  calls[retryIdx].finish(["cold", "ready"]);
  await tick();
  // During an active upload, the retry button is disabled and ignores clicks; re-enables after failure.
  const retryBtn = find(cards[0], "queue-retry-warm");
  assert.equal(retryBtn.disabled, false);
  const [input] = root.children;
  input.files = [new File([new Uint8Array([137, 80, 78, 71])], "p.png", { type: "image/png" })];
  const uploading = input.onchange();
  await tick();
  assert.equal(retryBtn.disabled, true);
  retryBtn.onclick();
  assert.equal(calls.length, retryIdx + 2); // only the pause revoke
  begin.release(Promise.reject(Object.assign(new Error("UPLOAD_SIZE"), { code: "UPLOAD_SIZE" })));
  await uploading;
  await tick();
  assert.equal(retryBtn.disabled, false);
  capture.destroy();
});

test("P2-01: high-priority open preempts a low-priority terminal prewarm wait when 4 bridge slots are full", async () => {
  const active = [], openStarted = barrier();
  const invoke = createCaller({ callServerTool({ name }, { signal }) {
    if (name === "iris_app_open") {
      openStarted.release();
      return Promise.resolve({ structuredContent: { ok: true, data: { conversationId: "A" } } });
    }
    const slot = { name, signal, done: barrier() };
    active.push(slot);
    return slot.done.promise;
  } });
  const prewarm = invoke("prewarm", { items: [full], revision: 1, waitForResult: true });
  const imgs = [1, 2, 3].map(i => invoke("image", { sha256: full.sha256, tier: "thumb", i }));
  assert.equal(active.length, 4);
  const open = invoke("open");
  await openStarted.promise;
  assert.equal(active[0].signal.aborted, true);
  await assert.rejects(prewarm);
  assert.deepEqual(await open, { conversationId: "A" });
  for (const slot of active.slice(1)) slot.done.release({ structuredContent: { ok: true, data: {} } });
  await Promise.all(imgs);
});

test("reverting a topology change within 200ms debounce reschedules instead of stranding blank badges", async t => {
  const { capture, clock, cards, calls } = terminalSetup(t);
  const smallA = { ...detail, sha256: "a".repeat(64), width: 600, height: 400 };
  const smallB = { ...detail, sha256: "b".repeat(64), width: 600, height: 400 };
  await capture.setFull([smallA, smallB], true);
  await clock.fire();
  assert.equal(calls.length, 1);
  calls[0].finish(["ready", "ready"]);
  await tick();
  const badges = () => cards.map(card => find(card, "queue-warm").textContent);
  assert.deepEqual(badges(), ["就绪", "就绪"]);
  // Reorder [A, B] -> [B, A] arms 200ms debounce and clears stale group badges.
  const [idA, idB] = capture.queueSnapshot().items.map(item => item.instanceId);
  await capture.reorder([idB, idA]);
  assert.equal(clock.size, 1);
  // Revert [B, A] -> [A, B] within 200ms: must still arm debounce and restore badges.
  await capture.reorder([idA, idB]);
  assert.equal(clock.size, 1);
  await clock.fire();
  assert.equal(calls.length, 2);
  assert.deepEqual(badges(), ["预热中", "预热中"]);
  calls[1].finish(["ready", "ready"]);
  await tick();
  assert.deepEqual(badges(), ["就绪", "就绪"]);
});
