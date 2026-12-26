import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createPointer } from "../app/pointer.mjs";

const rect = (left, top, width, height) => ({ left, top, right: left + width, bottom: top + height, width, height });

function node(className, parent, tag = "div") {
  const classes = new Set([className]);
  const el = {
    className, children: [], dataset: {}, style: {}, scrollLeft: 0, scrollTop: 0, captures: [],
    classList: {
      contains: name => classes.has(name),
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    },
    matches: selector => selector.split(",").some(s => s === tag || (s.startsWith(".") && classes.has(s.slice(1)))),
    closest(selector) { return this.matches(selector) ? this : this.parentNode?.closest(selector); },
    contains(child) { return child === this || !!child?.parentNode && this.contains(child.parentNode); },
    append(child) { this.children.push(child); child.parentNode = this; },
    remove() { this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); this.parentNode = null; },
    setPointerCapture(id) { this.captures.push(id); },
    hasPointerCapture(id) { return this.captures.includes(id); },
    releasePointerCapture(id) { assert.equal(this.captures.pop(), id); },
  };
  parent?.append(el);
  return el;
}

// Live client rectangles: scrolling changes every hit test even when the
// pointer stays put. One clock tick is exactly one requested frame.
function fixture(t, { fixed = true, columns, selected = [], fallback, aborted } = {}) {
  const body = node("body"), pane = node("gallery-scroll", body), page = node("html");
  body.classList.toggle("fixed", fixed);
  pane.getBoundingClientRect = () => rect(0, 100, 300, 300);
  const scroller = fixed ? pane : page;
  scroller.scrollTop = 80;
  const root = node("capture", body), drop = node("capture-drop", root, "button");
  const rail = node("queue-rail", root), dialog = node("queue-dialog", body, "dialog");
  const heading = node("queue-heading", dialog), grid = node("queue-grid", dialog);
  grid.previousElementSibling = heading;
  dialog.getBoundingClientRect = () => rect(0, 0, columns * 100, 10 + 640 / columns);
  heading.getBoundingClientRect = () => rect(0, 0, columns * 100, 10);
  rail.getBoundingClientRect = () => rect(0, 0, 300, 80);
  grid.getBoundingClientRect = () => rect(0, 10 - dialog.scrollTop, columns * 100, 640 / columns);
  const items = Array.from({ length: 8 }, (_, i) => ({ instanceId: 20 + i }));
  const parent = columns ? grid : rail;
  for (const { instanceId } of items) {
    const i = parent.children.length, card = node("queue-card", parent);
    card.dataset.instanceId = String(instanceId);
    card.getBoundingClientRect = () => columns ? rect(i % columns * 100, 10 + Math.floor(i / columns) * 80 - dialog.scrollTop, 90, 70)
      : rect(i * 100 - rail.scrollLeft, 0, 90, 70);
    node("queue-order", node("queue-open", card, "button"));
  }

  const frames = new Map(), scope = new AbortController(), hits = [];
  let seq = 0;
  const doc = Object.assign(new EventTarget(), {
    body, scrollingElement: page, createElement: tag => node("", null, tag),
    elementFromPoint(x, y) { hits.push([x, y]); return y < 90 ? drop : pane; },
  });
  const win = Object.assign(new EventTarget(), { innerHeight: 400 });
  const globals = { document: doc, window: win,
    requestAnimationFrame(fn) { frames.set(++seq, fn); return seq; },
    cancelAnimationFrame: id => frames.delete(id),
  };
  for (const [name, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]);
  }
  function paint() {
    assert.equal(frames.size, 1);
    const [key, run] = frames.entries().next().value;
    frames.delete(key);
    run();
  }
  const cards = ["a", "b", "c", "folder", "a2", "d", "e"].map((id, i) => {
    const tile = node("tile", pane), opener = node("tile-open", tile, "button");
    const sha256 = id === "folder" ? null : id[0].repeat(64);
    tile.getBoundingClientRect = () => rect(i % 2 * 100 + 10,
      210 + Math.floor(i / 2) * 100 - scroller.scrollTop, 80, 60);
    return { id, tile, opener, sha256, item: { sha256 } };
  });
  const log = { selected, starts: 0, ends: 0, held: 0, commits: [], previews: [], restores: [], drops: [], orders: [] };
  const gallery = {
    scrollRoot: pane, getCards: () => cards, getSelectedIds: () => new Set(log.selected),
    getCardByElement: target => cards.find(c => c.tile.contains(target)),
    isBlankMarqueeTarget: target => target === pane, isBlocked: () => !!columns,
    canDragToQueue: card => !!card.sha256,
    onGestureStart() { log.starts++; }, onGestureEnd() { log.ends++; },
    onMarqueeStart() { log.startedMarquee = true; },
    onMarqueePreview: ids => log.previews.push([...ids]),
    onMarqueeCommit: ids => log.commits.push(log.selected = [...ids]),
    onMarqueeCancel: ids => log.restores.push([...ids]),
    onDropToQueue: fallback ? undefined : entries => log.drops.push(entries),
  };
  const snapshot = {
    items, rail, captureRoot: root, canReorder: () => true,
    getDialogGrid: () => grid, isDialogOpen: () => !!columns,
  };
  const capture = {
    queueSnapshot: () => snapshot,
    reorder: ids => log.orders.push(ids),
    setFull(entries, add) { assert.equal(add, true); log.drops.push(entries); },
  };
  if (aborted) scope.abort();
  const engine = createPointer({
    gallery, capture, signal: scope.signal,
    suppressPreview() { log.held++; return () => log.held--; },
  });
  t.after(() => engine.destroy());

  function emit(type, x, y, target = pane, options) {
    const e = Object.assign(new Event(type, { cancelable: true }), {
      isPrimary: true, button: 0, pointerId: 1, clientX: x, clientY: y, detail: 1, ...options,
    });
    Object.defineProperty(e, "target", { value: target });
    doc.dispatchEvent(e);
    return e.defaultPrevented;
  }
  const down = (target, x, y, options) => emit("pointerdown", x, y, target, options);
  const move = (x, y, options) => emit("pointermove", x, y, pane, options);
  const up = (x, y, options) => emit("pointerup", x, y, pane, options);
  const overlay = name => (columns ? dialog : body).children.find(el => el.className === name);
  return { engine, down, move, up, emit, log, frames, paint, overlay, pane, scroller, root, parent, cards,
    scope, snapshot, doc, win, hits, body, gallery };
}

test("ARMED leaves clicks intact through 5px; only the primary pointer can activate and finish", async t => {
  const { cards, down, move, up, emit, engine, frames, log } = fixture(t);
  const { opener } = cards[0];
  for (const options of [{ button: 1 }, { button: 2 }, { isPrimary: false }]) {
    down(opener, 0, 0, options);
    move(50, 50);
    up(50, 50);
  }
  assert.equal(down(opener, 40, 160), false);
  move(43, 164);
  assert.equal(engine.isActive(), false);
  up(43, 164);
  assert.deepEqual([log.starts, frames.size, log.held], [0, 0, 0]);
  for (const type of ["click", "dblclick"]) assert.equal(emit(type, 43, 164, opener), false);
  down(opener, 40, 160);
  down(cards[1].opener, 180, 160, { pointerId: 2 });
  move(10, 10, { pointerId: 2 });
  assert.deepEqual(opener.captures, []);
  move(43, 164.01);
  assert.equal(engine.isActive(), true);
  assert.deepEqual(opener.captures, [1]);
  assert.equal(log.held, 1);
  up(0, 0, { pointerId: 2 });
  emit("pointercancel", 0, 0, opener, { pointerId: 2 });
  assert.equal(log.held, 1);
  up(40, 25); // release before the first RAF still uses the last point
  assert.equal(log.drops[0][0], cards[0]);
  assert.deepEqual([log.ends, frames.size, log.held], [1, 0, 0]);
  assert.deepEqual(opener.captures, []);
  assert.equal(emit("click", 40, 25, opener, { detail: 0 }), false);
  assert.equal(emit("click", 40, 25, opener, { pointerId: 2 }), false);
  for (const type of ["click", "dblclick"]) assert.equal(emit(type, 40, 25, opener), true);
  down(opener, 40, 160);
  up(40, 160);
  assert.equal(emit("click", 40, 160, opener), false);
  down(opener, 40, 160);
  move(40, 25);
  up(40, 25);
  await delay(5);
  assert.equal(emit("click", 40, 25, opener), false);
});

test("interactive descendants, folders and disabled gestures are not drag handles", t => {
  const { down, move, up, cards, log, parent, snapshot, gallery, pane } = fixture(t);
  const tile = cards[0].tile;
  const reject = target => {
    down(target, 0, 0);
    move(80, 90);
    up(80, 90);
    assert.equal(log.starts, 0);
  };
  for (const tag of ["input", "textarea", "select", "a", "button"]) reject(node("btn", tile, tag));
  for (const name of ["tile-actions", "alias-rename"]) reject(node("icon", node(name, tile)));
  reject(node("tile-load", tile, "button"));
  for (const name of ["queue-remove", "queue-retry-warm"]) reject(node(name, parent.children[0], "button"));
  reject(cards[3].opener);
  snapshot.canReorder = () => false;
  reject(parent.children[0]);
  gallery.canDragToQueue = () => false;
  reject(cards[0].opener);
  gallery.isBlocked = () => true;
  reject(pane);
});

test("reverse marquee uses occurrence IDs, Ctrl/Cmd toggles against one saved selection, not the last frame", t => {
  const { down, move, paint, up, overlay, pane, log, emit } = fixture(t);
  assert.equal(down(pane, 205, 200), false, "let an unfocused iframe acquire keyboard focus");
  assert.ok(emit("selectstart"));
  move(120, 170);
  move(20, 140);
  assert.ok(log.startedMarquee);
  assert.deepEqual(log.previews, []);
  paint();
  assert.deepEqual(log.previews, [["a", "b"]]);
  assert.deepEqual(overlay("pointer-marquee").style, { left: "20px", top: "140px", width: "185px", height: "60px" });
  up(20, 140);
  assert.equal(emit("selectstart"), false);
  assert.equal(emit("click", 20, 140), true);
  assert.deepEqual(log.commits, [["a", "b"]]);
  assert.equal(overlay("pointer-marquee"), undefined);
  for (const key of ["ctrlKey", "metaKey"]) {
    log.selected = ["a", "b"];
    down(pane, 5, 205, { [key]: true });
    move(80, 250);
    paint();
    assert.deepEqual(log.previews.at(-1), ["a", "b", "c"]);
    move(80, 150);
    paint();
    assert.deepEqual(log.previews.at(-1), ["b"]);
    up(80, 350);
    assert.deepEqual(log.selected, ["a", "b", "c", "a2"]);
  }
});

for (const fixed of [true, false]) {
  test("marquee stays anchored across manual and RAF edge scroll in " + (fixed ? "fixed pane" : "document"), t => {
    const { down, move, paint, up, pane, scroller, frames, log, overlay } = fixture(t, { fixed });
    down(pane, 5, 200);
    scroller.scrollTop += 50;
    move(85, 400);
    paint();
    assert.equal(scroller.scrollTop, 146);
    assert.equal(overlay("pointer-marquee").style.top, "134px");
    assert.deepEqual(log.previews.at(-1), ["c", "a2", "e"]);
    paint();
    assert.equal(scroller.scrollTop, 162);
    move(85, fixed ? 100 : 0);
    paint();
    assert.equal(scroller.scrollTop, 146);
    up(85, 50);
    assert.deepEqual(log.selected, ["a"]);
    assert.equal(frames.size, 0);
    assert.equal(pane.scrollTop, fixed ? 146 : 0);
  });
}

test("selected drag deduplicates images by SHA in visual order; hit-test uses the real drop surface", t => {
  const selected = ["b", "a2", "a", "folder"];
  const { down, move, paint, up, cards, root, hits, log, overlay } = fixture(t, { selected });
  down(node("img", cards[1].opener), 120, 150);
  move(130, 60);
  paint();
  assert.equal(overlay("queue-drag-ghost").textContent, "×2");
  assert.equal(root.classList.contains("capture-drop-active"), true);
  move(130, 200);
  paint();
  assert.equal(root.classList.contains("capture-drop-active"), false);
  up(40, 20);
  assert.deepEqual(hits, [[130, 60], [130, 200], [40, 20]]);
  assert.deepEqual(log.drops.map(group => group.map(c => c.id)), [["a", "b"]]);
  assert.deepEqual(log.selected, selected);
  assert.equal(root.classList.contains("capture-drop-active"), false);
  assert.equal(overlay("queue-drag-ghost"), undefined);
  for (const hidden of [false, true]) {
    down(cards[0].opener, 30, 150);
    move(30, 20);
    paint();
    root.hidden = hidden;
    up(30, hidden ? 20 : 200);
    assert.equal(log.drops.length, 1);
    assert.equal(root.classList.contains("capture-drop-active"), false);
  }
});

test("a nonmember dragged from tile-queue submits only that card through capture.setFull fallback", t => {
  const { down, move, up, log, cards } = fixture(t, { selected: ["a", "b"], fallback: true });
  down(node("tile-queue", cards[2].tile, "button"), 35, 250);
  move(50, 60);
  up(50, 60);
  assert.deepEqual(log.drops, [[cards[2]]]);
  assert.deepEqual(log.selected, ["a", "b"]);
});

test("rail order uses horizontal midpoints after auto-scroll and never drops outside the rail", t => {
  const { down, move, up, paint, log, overlay, parent, frames, snapshot } = fixture(t);
  const card = parent.children[0], badge = card.children[0].children[0];
  down(badge, 8, 10);
  move(300, 30);
  paint();
  paint();
  assert.equal(parent.scrollLeft, 32);
  assert.ok(card.classList.contains("is-dragging"));
  assert.equal(overlay("queue-drop-indicator").style.left, "268px");
  up(275, 25);
  assert.deepEqual(log.orders, [[21, 22, 20, 23, 24, 25, 26, 27]]);
  assert.equal(frames.size, 0);
  assert.equal(card.classList.contains("is-dragging"), false);
  assert.equal(overlay("queue-drop-indicator"), undefined);
  for (const y of [81, 12]) {
    down(card, 36, 20);
    move(0, 22);
    paint();
    if (y === 12) snapshot.canReorder = () => false;
    up(220, y);
    assert.equal(log.orders.length, 1);
  }
  assert.equal(parent.scrollLeft, 0);
});

for (const columns of [2, 4]) {
  test(columns + "-column dialog uses row then midpoint; overlays stay in the modal top layer", t => {
    const { down, move, up, paint, log, overlay, parent, body } = fixture(t, { columns });
    const card = parent.children[7], target = parent.children[columns].getBoundingClientRect();
    down(card.children[0], 150, 300);
    move(25, target.top + 10);
    paint();
    assert.equal(overlay("queue-drop-indicator").style.top, target.top + "px");
    assert.equal(overlay("queue-drag-ghost").parentNode, parent.parentNode);
    assert.equal(body.children.some(el => el.className === "queue-drag-ghost"), false);
    up(80, target.top + 10);
    const expected = [20, 21, 22, 23, 24, 25, 26];
    expected.splice(columns + 1, 0, 27);
    assert.deepEqual(log.orders, [expected]);
    assert.equal(overlay("queue-drag-ghost"), undefined);
    assert.equal(overlay("queue-drop-indicator"), undefined);
    assert.equal(log.held, 0);
  });
}

test("compact queue ignores clipped rows and its sticky header, auto-scrolls only within the body", t => {
  const { down, move, up, paint, log, overlay, parent, frames } = fixture(t, { columns: 2 });
  const dialog = parent.parentNode, source = parent.children[2];
  dialog.getBoundingClientRect = () => rect(0, 0, 200, 130);
  dialog.scrollTop = 60;
  for (const y of [5, 131]) {
    down(source, 30, 60);
    move(125, y);
    paint();
    assert.ok(overlay("queue-drop-indicator").hidden);
    assert.equal(dialog.scrollTop, 60);
    up(125, y);
    assert.deepEqual(log.orders, []);
  }
  down(source, 30, 60);
  move(125, 130);
  paint();
  assert.equal(dialog.scrollTop, 76);
  const line = overlay("queue-drop-indicator");
  assert.equal(parseInt(line.style.top) + parseInt(line.style.height), 130);
  move(125, 10);
  paint();
  assert.equal(dialog.scrollTop, 60);
  assert.equal(line.style.top, "10px");
  up(125, 5);
  assert.equal(frames.size, 0);
  assert.deepEqual(log.orders, [], "release rechecks the sticky header even before the next frame");
});

for (const reason of ["pointercancel", "lostpointercapture", "blur", "hidden", "Escape", "cancel", "abort", "destroy"]) {
  test(reason + " retires the gesture, cancels RAF and restores pre-marquee selection exactly once", t => {
    const { down, move, up, emit, log, paint, pane, engine, frames, win, doc, scope, overlay } =
      fixture(t, { selected: ["b", "a2"] });
    down(pane, 5, 200);
    move(60, 150);
    paint();
    move(60, 250);
    assert.deepEqual(log.previews, [["a"]]);
    if (reason === "Escape") assert.ok(emit("keydown", 0, 0, pane, { key: "Escape" }));
    else if (reason === "blur") win.dispatchEvent(new Event("blur"));
    else if (reason === "hidden") {
      emit("visibilitychange");
      assert.ok(engine.isActive());
      doc.hidden = true;
      emit("visibilitychange");
      doc.hidden = false;
    } else if (reason === "abort") scope.abort();
    else if (reason === "destroy" || reason === "cancel") engine[reason]();
    else emit(reason);
    engine.cancel();
    assert.deepEqual(log.restores, [["b", "a2"]]);
    assert.deepEqual([log.ends, log.held, frames.size, engine.isActive()], [1, 0, 0, false]);
    assert.equal(overlay("pointer-marquee"), undefined);
    assert.deepEqual(pane.captures, []);
    up(60, 250);
    if (reason === "Escape") assert.equal(emit("click", 60, 250), true, "the release must not clear restored IDs");
    assert.deepEqual(log.commits, []);
    down(pane, 5, 200);
    up(5, 200);
    assert.equal(emit("click", 5, 200), false);
    if (reason === "abort" || reason === "destroy") {
      down(pane, 5, 200);
      move(60, 150);
      assert.equal(log.starts, 1);
    }
  });
}

test("cancel cleans highlights and captured queue sources", t => {
  const { down, move, paint, root, cards, parent, log, engine, overlay } = fixture(t);
  down(cards[1].opener, 120, 160);
  move(60, 60);
  paint();
  engine.cancel();
  assert.equal(root.classList.contains("capture-drop-active"), false);
  const card = parent.children[0];
  down(card, 10, 10);
  move(200, 15);
  paint();
  engine.destroy();
  assert.equal(card.classList.contains("is-dragging"), false);
  assert.equal(overlay("queue-drop-indicator"), undefined);
  assert.deepEqual([log.orders, log.drops, log.held], [[], [], 0]);
});

test("already aborted mounts cannot arm", t => {
  const stale = fixture(t, { aborted: true });
  stale.down(stale.pane, 5, 200);
  stale.move(60, 150);
  assert.equal(stale.log.starts, 0);
});

test("cancelled gallery-to-queue and queue-reorder drags outside the drop zone still suppress trailing click", t => {
  const { down, move, up, paint, emit, cards, parent, log } = fixture(t);
  down(cards[1].opener, 120, 160);
  move(180, 180);
  paint();
  up(180, 180);
  assert.deepEqual(log.drops, []);
  assert.equal(emit("click", 180, 180), true, "trailing click after !over gallery drag must be suppressed");
  const card = parent.children[0];
  down(card, 10, 10);
  move(200, 260);
  paint();
  up(200, 260);
  assert.deepEqual(log.orders, []);
  assert.equal(emit("click", 200, 260), true, "trailing click after !over queue reorder must be suppressed");
  down(cards[1].opener, 120, 160);
  up(120, 160);
  assert.equal(emit("click", 120, 160), false, "independent subsequent click must not be swallowed");
});
