import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createDesktop } from "../app/desktop.mjs";
import { createEdits } from "../app/edits.mjs";
import { createGallery } from "../app/explorer.mjs";
import { folderCard } from "../app/gallery.mjs";
import { setLocale } from "../app/i18n.mjs";
import { dom, fire, image, openCard, project, rows, selectCard, thread, toggleQueue } from "./app-fixture.mjs";

const photo = i => ({ ...image, sha256: String(i).repeat(64), title: "<img onerror=bad>" + i });
const pictures = [1, 2, 3, 4, 5].map(photo);
const key = (key, init, target = document.body) => fire(target, "keydown", { key, ...init });
const menu = () => document.querySelector('[role="menu"]');
const labels = root => root.querySelectorAll("button").map(b => b.textContent);
const right = (target, clientX = 30, clientY = 60) => {
  assert.ok(fire(target, "contextmenu", { clientX, clientY }).defaultPrevented);
  assert.equal(document.querySelectorAll('[role="menu"]').length, 1);
  return menu();
};

async function setup(t, items = pictures, options = {}) {
  let gallery;
  t.after(() => gallery?.destroy());
  const n = dom(t), calls = [], queued = new Set();
  const events = { attach: true, editing: false, dragging: false };
  gallery = createGallery({
    aux: false, aliases: true, metadata: true, canDelete: true,
    selection: sha => ({ canAttach: events.attach, fullIndex: +queued.has(sha), regionCount: 1 }),
    toggleFull: item => calls.push(["toggle", item.sha256]),
    setFull(entries, add) {
      calls.push(["queue", add, entries.map(c => c.item.sha256)]);
      for (const { item } of entries) queued[add ? "add" : "delete"](item.sha256);
      gallery.refreshSelection();
      return events.result;
    },
    edits: {
      rename: card => calls.push(["rename", card]),
      addTags: (items, opener) => calls.push(["tags", items, opener]),
      isEditing: () => events.editing,
      cancel() { events.editing = false; },
    },
    deletion: {
      open: ({ sha256, opener, returnFocus }) => calls.push(["delete", sha256, opener, returnFocus]),
      openMany: ({ items, opener }) => calls.push(["batch", items, opener]),
    },
    open: sha => calls.push(["open", sha]),
    notify: label => calls.push(["notice", typeof label === "function" ? label() : label]),
    call(name, args) {
      calls.push([name, args]);
      return rows(items, { aliasRevision: 9, snapshotId: "page", nextOffset: args.offset ? null : 1 });
    },
    ...options,
  });
  gallery.setGesture({
    isActive: () => events.dragging,
    cancel() { events.dragging = false; },
  });
  await gallery.refresh();
  const { pointer } = gallery;
  const selected = () => [...pointer.getSelectedIds()];
  const bar = n.gallery.querySelector(".selection-bar");
  calls.length = 0;
  return { gallery, n, calls, selected, bar, pointer, events, queued, cards: pointer.getCards() };
}

for (const aux of [true, false]) {
  test("A1 immediate selection, no read or send, independent shortcuts: aux=" + aux, async t => {
    const { calls, cards: [a, b], gallery, selected } = await setup(t, pictures, { aux });
    selectCard(a.tile);
    assert.deepEqual(calls, []);
    assert.equal(a.tile.dataset.selected, "true");
    assert.equal(a.tile.dataset.expanded, "true");
    assert.equal(a.titleEl.textContent, photo(1).title);
    assert.equal(a.titleEl.children.length, 0);
    const queue = b.tile.querySelector(".tile-queue");
    if (aux) {
      assert.equal(queue.parentNode, b.tile);
      assert.equal(queue.type, "button");
      assert.equal(queue.textContent, "＋");
      assert.equal(queue.attributes["aria-pressed"], "false");
      assert.equal(b.tile.querySelector(".tile-actions").children.length, 3);
      await toggleQueue(b.tile);
      assert.deepEqual(calls.pop(), ["toggle", b.sha256]);
    } else assert.equal(queue, null);
    a.release(true);
    gallery.refreshSelection();
    assert.deepEqual(selected(), [a.id]);
    selectCard(b.tile);
    assert.equal(a.tile.dataset.selected, undefined);
    assert.deepEqual(selected(), [b.id]);
    assert.deepEqual(calls, []);
    await openCard(b.tile);
    assert.deepEqual(calls, [["open", b.sha256]]);
  });
}

test("touch uses the same occurrence within 350ms / 20px and suppresses the native follow-up only", async t => {
  const { cards: [a, b], calls } = await setup(t, ["a", "b"].map(groupKey => ({ ...image, groupKey })));
  let now = 100;
  t.mock.method(Date, "now", () => now);
  const tap = (card, x, pointerType = "touch") => selectCard(card.tile, { pointerType, clientX: x, clientY: 20 });
  tap(a, 0);
  assert.equal(a.tile.dataset.selected, "true");
  tap(b, 0);
  tap(b, 21);
  now += 351;
  tap(b, 21);
  assert.deepEqual(calls, []);
  now += 349;
  tap(b, 1);
  await openCard(b.tile);
  assert.deepEqual(calls, [["open", image.sha256]]);
  window.matchMedia = () => ({ matches: true });
  tap(a, 10, "");
  tap(a, 12, "");
  assert.equal(calls.length, 2);
  window.matchMedia = () => ({ matches: false });
  tap(a, 10, "mouse");
  tap(a, 12, "mouse");
  assert.equal(calls.length, 2);
  await openCard(a.tile);
  assert.equal(calls.length, 3);
});

test("selected folders expand; primary selection and live counts are independent of queue toggles", async t => {
  const items = [{ ...project, name: "长标题".repeat(50) }, ...["a", "b"].map(groupKey => ({ ...image, groupKey }))];
  const { n, cards: [folder, a, copy], queued, gallery } = await setup(t, items, { aux: true });
  const summary = n.gallery.querySelector('[aria-live="polite"]');
  for (const card of [folder, a, copy]) assert.equal(card.opener.getAttribute("aria-pressed"), "false");
  selectCard(folder.tile);
  assert.equal(folder.tile.dataset.expanded, "true");
  assert.equal(folder.opener.getAttribute("aria-pressed"), "true");
  assert.equal(summary.textContent, "已选 1 项 · 0 张图片");
  n.list.click();
  assert.equal(folder.tile.dataset.expanded, "true");
  selectCard(copy.tile);
  assert.equal(folder.tile.dataset.expanded, undefined);
  assert.equal(folder.opener.getAttribute("aria-pressed"), "false");
  queued.add(a.sha256);
  gallery.refreshSelection();
  assert.equal(a.tile.querySelector(".tile-queue").getAttribute("aria-pressed"), "true");
  assert.equal(a.opener.getAttribute("aria-pressed"), "false");
  assert.equal(copy.opener.getAttribute("aria-pressed"), "true");
  selectCard(a.tile, { ctrlKey: true });
  assert.equal(summary.textContent, "已选 2 项 · 1 张图片");
  for (const card of [a, copy]) {
    assert.equal(card.tile.dataset.expanded, undefined);
    assert.equal(card.opener.getAttribute("aria-pressed"), "true");
  }
  selectCard(a.tile, { ctrlKey: true });
  assert.equal(copy.tile.dataset.expanded, "true");
  key("Escape");
  assert.equal(summary.textContent, "已选 0 项 · 0 张图片");
  selectCard(a.tile);
  selectCard(a.tile, { ctrlKey: true });
  assert.equal(summary.textContent, "已选 0 项 · 0 张图片");
});

test("pending F2 detail cannot open after selection moves, even back to the same occurrence", async t => {
  let release;
  const edits = createEdits({
    isEnabled: () => true, notify: assert.fail,
    call: () => new Promise(resolve => { release = () => resolve({
      ...image, userTitle: "old", recordId: "a".repeat(64), noteRev: "b".repeat(64), metadataTruncated: {},
    }); }),
  });
  const { cards: [a, b] } = await setup(t, ["a", "b"].map(groupKey => ({ ...image, groupKey })), { edits });
  for (const back of [false, true]) {
    selectCard(a.tile);
    key("F2", {}, a.opener);
    assert.ok(edits.isEditing());
    selectCard(b.tile);
    if (back) selectCard(a.tile);
    const focus = (back ? a : b).opener;
    focus.focus();
    release();
    await tick();
    assert.equal(edits.isEditing(), false);
    assert.equal(document.activeElement, focus);
    assert.equal(document.querySelector(".tile-rename-input"), null);
  }
  selectCard(b.tile);
  key("F2", {}, a.opener);
  assert.equal(a.tile.dataset.selected, "true");
  release();
  await tick();
  const input = a.tile.querySelector(".tile-rename-input");
  assert.ok(input);
  input.value = "draft";
  for (const flags of [{ keyCode: 229 }, { isComposing: true }]) {
    key("Escape", flags, input);
    assert.equal(document.activeElement, input);
    assert.equal(a.tile.querySelector(".tile-rename-input")?.value, "draft");
  }
  key("Escape", {}, input);
  assert.ok(!edits.isEditing());
});

test("upload completion coalesces behind the active draft; a later navigation supersedes it", async t => {
  const edits = createEdits({
    isEnabled: () => true, notify: assert.fail,
    call: async () => ({ ...image, recordId: "a".repeat(64), noteRev: "b".repeat(64), metadataTruncated: {} }),
  });
  const { gallery, calls, pointer, n } = await setup(t, [image], { edits });
  for (const navigate of [false, true]) {
    const [card] = pointer.getCards();
    selectCard(card.tile);
    await edits.rename(card);
    const input = document.activeElement;
    input.value = "draft";
    await gallery.refresh();
    await gallery.refresh();
    assert.equal(calls.length, 0);
    assert.equal(document.activeElement, input);
    assert.equal(card.tile.querySelector(".tile-rename-input")?.value, "draft");
    if (navigate) await n.overview.click();
    else key("Escape", {}, input);
    await tick();
    assert.equal(calls.length, 1);
    assert.equal(calls.pop()[1].groupBy, navigate ? "date" : undefined);
  }
});

test("Ctrl/Cmd toggle, anchored Shift range, union and blank click operate on rendered occurrences", async t => {
  const { cards: [a,b,c,d,e], n, selected, bar } = await setup(t);
  selectCard(a.tile);
  selectCard(d.tile, { metaKey: true });
  assert.deepEqual(selected(), [a.id, d.id]);
  assert.equal(bar.hidden, false);
  selectCard(b.tile, { shiftKey: true });
  assert.deepEqual(selected(), [b.id, c.id, d.id]);
  selectCard(e.tile, { ctrlKey: true, shiftKey: true });
  assert.deepEqual(selected(), [b.id, c.id, d.id, e.id]);
  selectCard(b.tile, { ctrlKey: true });
  assert.deepEqual(selected(), [c.id, d.id, e.id]);
  fire(n.images, "click");
  assert.deepEqual(selected(), []);
  assert.equal(bar.hidden, true);
  assert.ok(key("a", { metaKey: true }).defaultPrevented);
  assert.equal(selected().length, 5);
  bar.querySelectorAll("button").at(-1).click();
  assert.deepEqual(selected(), []);
});

test("mixed selection excludes folders, deduplicates project copies per SHA and keeps the queue independent", async t => {
  const items = [project, { ...image, groupKey: "A" }, photo(2), { ...image, groupKey: "B" }];
  const { cards: [folder,a,b,copy], calls, selected, bar, pointer, events } = await setup(t, items, { aux: true });
  selectCard(copy.tile);
  assert.deepEqual(selected(), ["B\0" + image.sha256]);
  selectCard(a.tile, { ctrlKey: true });
  assert.equal(selected().length, 2);
  key("Delete");
  assert.equal(calls.pop()[0], "delete");
  key("a", { ctrlKey: true });
  assert.equal(bar.firstChild.textContent, "已选 4 项 · 2 张图片");
  const multi = right(copy.tile);
  assert.deepEqual(labels(multi), ["批量加入队列", "添加标签", "永久删除"]);
  assert.equal(multi.firstChild.textContent, bar.firstChild.textContent);
  multi.querySelectorAll("button")[1].click();
  const [name, tags, opener] = calls.pop();
  assert.equal(name, "tags");
  assert.deepEqual(tags.map(i => i.sha256), [a.sha256, b.sha256]);
  assert.equal(opener, a.opener);
  key("Delete");
  const [del, targets] = calls.pop();
  assert.equal(del, "batch");
  assert.deepEqual(targets, tags);
  assert.ok(!pointer.canDragToQueue(folder));
  assert.ok(pointer.canDragToQueue(a));
  events.result = { ok: true, capped: true, added: 1, already: 0, skipped: 1 };
  key(" ");
  await tick();
  assert.deepEqual(calls.splice(0), [
    ["queue", true, [a.sha256, b.sha256]], ["notice", "已加入 1 张 · 已在队列 0 张 · 超限跳过 1 张"],
  ]);
  assert.equal(selected().length, 4);
  events.result = { ok: true };
  assert.equal(labels(bar)[0], "批量移出队列");
  key(" ");
  assert.deepEqual(calls.pop(), ["queue", false, [a.sha256, b.sha256]]);
  await pointer.onDropToQueue([folder,a,copy,b]);
  assert.deepEqual(calls.pop(), ["queue", true, [a.sha256, b.sha256]]);
  assert.equal(selected().length, 4);
});

test("a partial queue offers both actions; Space adds missing whole images then removes all", async t => {
  const { cards: [a, b], queued, calls, gallery, bar, selected } = await setup(t, pictures, { aux: true });
  queued.add(a.sha256);
  gallery.refreshSelection();
  selectCard(a.tile);
  selectCard(b.tile, { ctrlKey: true });
  assert.deepEqual(labels(bar), ["批量加入队列", "批量移出队列", "添加标签", "永久删除", "取消选择"]);
  assert.deepEqual(labels(right(a.tile)), labels(bar).slice(0, -1));
  key("Escape");
  key(" ");
  assert.deepEqual([...queued], [a.sha256, b.sha256]);
  key(" ");
  assert.equal(queued.size, 0);
  assert.deepEqual(calls.map(c => c[1]), [true, false]);
  assert.deepEqual(selected(), [a.id, b.id]);
  gallery.setMetadata(false);
  gallery.setDelete(false);
  assert.deepEqual(labels(bar), ["批量加入队列", "取消选择"]);
  await gallery.hostChanged();
  await gallery.pointer.onDropToQueue([a, b]);
  assert.equal(calls.at(-1)[0], "list", "a retired drag cannot target the new session");
});

test("global and unissued folders never inherit aux queue or alias commands", async t => {
  const { cards: [folder, a], calls } = await setup(t, [thread, image], { aliases: false });
  assert.deepEqual(labels(right(folder.tile)), ["打开"]);
  key("Escape");
  key("F2");
  assert.deepEqual(calls, []);
  const popup = right(a.tile);
  assert.deepEqual(labels(popup), ["打开", "重命名", "添加标签", "打开原图位置", "永久删除"]);
  await popup.querySelectorAll("button")[3].click();
  assert.deepEqual(calls[0], ["reveal", { sha256: image.sha256 }]);
  assert.equal(menu(), null);
});

test("marquee paints only highlight until commit and cancel restores the exact prior expansion", async t => {
  const { pointer, n, cards: [a,b,c], selected, bar } = await setup(t);
  assert.ok(pointer.isBlankMarqueeTarget(n.images));
  assert.ok(!pointer.isBlankMarqueeTarget(n.previous));
  assert.equal(pointer.getCardByElement(a.titleEl), a);
  selectCard(a.tile);
  const ids = new Set([b.id, c.id]);
  pointer.onGestureStart();
  pointer.onMarqueeStart();
  pointer.onMarqueePreview(ids);
  assert.deepEqual(selected(), [a.id]);
  assert.equal(a.tile.dataset.selected, undefined);
  assert.equal(a.tile.dataset.expanded, "true");
  assert.equal(b.tile.dataset.selected, "true");
  assert.equal(b.tile.dataset.expanded, undefined);
  assert.equal(bar.hidden, true);
  pointer.onMarqueeCancel();
  assert.equal(a.tile.dataset.selected, "true");
  assert.equal(b.tile.dataset.selected, undefined);
  pointer.onMarqueeStart();
  pointer.onMarqueePreview(ids);
  pointer.onMarqueeCommit(ids);
  pointer.onGestureEnd();
  ids.clear();
  assert.deepEqual(selected(), [b.id, c.id]);
  assert.equal(a.tile.dataset.expanded, undefined);
  assert.equal(b.tile.dataset.expanded, undefined);
  assert.equal(c.tile.dataset.expanded, undefined);
  assert.equal(bar.hidden, false);
});

test("a single viewport-clamped context menu wraps, restores focus, and respects live capabilities", async t => {
  const { gallery, cards: [a,b,c], events, calls, selected, n } = await setup(t, pictures, { aux: true });
  selectCard(a.tile);
  selectCard(b.tile, { ctrlKey: true });
  right(a.titleEl);
  assert.deepEqual(selected(), [a.id, b.id]);
  const popup = right(c.tile, 899, 718);
  assert.deepEqual(selected(), [c.id]);
  assert.deepEqual(labels(popup), ["打开", "加入队列", "重命名", "添加标签", "打开原图位置", "永久删除"]);
  assert.equal(popup.style.left, "740px");
  assert.equal(popup.style.top, "670px");
  const buttons = popup.querySelectorAll('[role="menuitem"]');
  assert.equal(buttons.length, 6);
  assert.equal(document.activeElement, buttons[0]);
  key("ArrowUp");
  assert.equal(document.activeElement, buttons.at(-1));
  key("ArrowDown");
  assert.equal(document.activeElement, buttons[0]);
  key("Escape");
  assert.equal(document.activeElement, c.opener);
  assert.equal(menu(), null);
  assert.deepEqual(selected(), [c.id]);
  right(c.tile);
  key("Enter");
  assert.deepEqual(calls.pop(), ["open", c.sha256]);
  assert.equal(menu(), null);
  const stale = right(a.tile).querySelectorAll("button").at(-1);
  gallery.setDelete(false);
  gallery.setMetadata(false);
  events.attach = false;
  gallery.refreshSelection();
  stale.click();
  assert.deepEqual(calls, []);
  assert.ok(a.tile.querySelector(".tile-queue").disabled);
  const reduced = right(a.tile, -10, -50);
  assert.deepEqual(labels(reduced), ["打开", "打开原图位置"]);
  assert.deepEqual([reduced.style.left, reduced.style.top], ["0px", "0px"]);
  right(c.tile);
  window.dispatchEvent(new Event("blur"));
  assert.equal(menu(), null);
  right(a.tile);
  fire(n.query, "pointerdown");
  assert.equal(menu(), null);
  key("F2");
  key("Delete");
  key(" ");
  assert.deepEqual(calls, []);
});

test("the fixed context menu keeps its target and focus through late, pane and window scrolls", async t => {
  const { n, cards: [a] } = await setup(t);
  const pane = n["gallery-scroll"];
  pane.scrollTop = 172;
  window.scrollY = 33;
  const popup = right(a.tile);
  for (const source of [pane, window]) {
    fire(source, "scroll");
    if (source === pane) pane.scrollTop++;
    else window.scrollY--;
    fire(source, "scroll");
    assert.equal(menu(), popup);
    assert.equal(document.activeElement, popup.querySelector("button"));
  }
  key("Escape");
  assert.equal(menu(), null);
  assert.equal(document.activeElement, a.opener);
});

test("blank menu uses the local refresh, shows clear only with selection and survives English localization", async t => {
  const { n, calls, selected, cards } = await setup(t);
  t.after(() => setLocale("zh"));
  const popup = right(n.images);
  assert.deepEqual(labels(popup), ["全选", "刷新当前视图"]);
  setLocale("en");
  assert.deepEqual(labels(popup), ["Select all", "Refresh current view"]);
  key("Enter");
  assert.equal(selected().length, cards.length);
  const actions = right(n["gallery-scroll"]);
  assert.deepEqual(labels(actions), ["Select all", "Clear selection", "Refresh current view"]);
  await actions.querySelectorAll("button")[2].click();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "list");
  assert.equal(calls[0][1].refresh, true);
  assert.deepEqual(selected(), []);
  assert.equal(menu(), null);
});

test("queue ACK keeps the menu, bar and focus; command changes and resize close the menu", async t => {
  const { gallery, cards: [a,b], queued, bar } = await setup(t, pictures, { aux: true });
  selectCard(a.tile);
  selectCard(b.tile, { ctrlKey: true });
  const action = bar.querySelector("button"), popup = right(b.tile);
  key("ArrowDown");
  const focus = document.activeElement;
  gallery.refreshSelection();
  assert.equal(menu(), popup);
  assert.equal(document.activeElement, focus);
  assert.equal(bar.querySelector("button"), action);
  queued.add(a.sha256);
  gallery.refreshSelection();
  assert.equal(menu(), null);
  assert.equal(document.activeElement, b.opener);
  right(a.tile);
  window.dispatchEvent(new Event("resize"));
  assert.equal(menu(), null);
  assert.equal(document.activeElement, a.opener);
});

test("gallery commands stay out of capture, queue panel, toolbar and filter controls", async t => {
  const { n, cards: [a], calls, selected } = await setup(t, pictures, { aux: true });
  selectCard(a.tile);
  const queue = document.createElement("button");
  queue.className = "queue-open";
  n.capture.append(queue);
  for (const target of [n.capture, queue, n.refresh, n.grid, n.order]) {
    target.focus();
    for (const k of ["Delete", "F2", "a", "ArrowDown", " "]) {
      assert.ok(!key(k, { ctrlKey: k === "a" }, target).defaultPrevented);
    }
    assert.ok(!key("Delete").defaultPrevented);
    const slash = key("/", {}, target);
    assert.ok(slash.defaultPrevented, "/ focuses search from " + (target.id || target.className));
    assert.equal(document.activeElement, n.query);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(selected(), [a.id]);
  a.opener.focus();
  key("F2");
  assert.equal(calls.pop()[0], "rename");
});

test("Tab focus overrides stale selection for Delete, Cmd+Backspace, queue Space and F2", async t => {
  const { cards: [a,b,c], calls, selected } = await setup(t, pictures, { aux: true });
  selectCard(a.tile);
  selectCard(b.tile, { ctrlKey: true });
  c.opener.focus();
  for (const [k, init] of [["Delete", {}], ["Backspace", { metaKey: true }]]) {
    assert.ok(key(k, init).defaultPrevented);
    assert.deepEqual(calls.pop(), ["delete", c.sha256, c.opener, c.opener]);
  }
  for (const init of [{}, { ctrlKey: true }, { metaKey: true, altKey: true }, { metaKey: true, repeat: true }]) {
    assert.ok(!key("Backspace", init).defaultPrevented);
  }
  key(" ");
  assert.deepEqual(calls.pop(), ["queue", true, [c.sha256]]);
  assert.deepEqual(selected(), [a.id, b.id]);
  b.opener.focus();
  key("Backspace", { metaKey: true });
  assert.deepEqual(calls.pop(), ["batch", [a.item, b.item], a.opener]);
  c.opener.focus();
  key("F2");
  assert.deepEqual(calls.pop(), ["rename", c]);
  assert.deepEqual(selected(), [c.id]);
  assert.deepEqual(calls, []);
});

test("Tab then Shift+Arrow anchors at focus; tile-queue keeps native activation and shares navigation", async t => {
  const { cards, selected, calls } = await setup(t, pictures, { aux: true });
  const [a, b, c] = cards, queue = a.tile.querySelector(".tile-queue");
  cards.forEach((card, i) => { card.tile.rect = { left: i * 210 }; });
  a.opener.focus();
  key("ArrowRight", { shiftKey: true });
  assert.deepEqual(selected(), [a.id, b.id]);
  key("ArrowRight", { repeat: true });
  assert.equal(document.activeElement, c.opener);
  assert.deepEqual(selected(), [c.id]);
  queue.focus();
  for (const k of ["Enter", " ", "Delete", "F2"]) assert.ok(!key(k).defaultPrevented);
  assert.ok(key("a", { metaKey: true }).defaultPrevented);
  assert.equal(selected().length, cards.length);
  assert.ok(key("Escape").defaultPrevented);
  assert.deepEqual(selected(), []);
  assert.ok(key("ArrowRight").defaultPrevented);
  assert.equal(document.activeElement, b.opener);
  assert.deepEqual(selected(), [b.id]);
  for (const k of ["Enter", "Delete", "F2", "Escape", " "]) assert.ok(!key(k, { repeat: true }).defaultPrevented);
  assert.deepEqual(selected(), [b.id]);
  assert.deepEqual(calls, []);
});

test("arrows follow geometry, Shift extends by render order; native actions, IME and editors keep their keys", async t => {
  const { n, cards: [a,b,c,d,e], selected, calls, events, gallery } = await setup(t);
  // Visual order deliberately differs from DOM order.
  [a,c,b,d,e].forEach((card, i) => {
    card.tile.rect = { left: i % 2 * 220, top: 240 * Math.floor(i / 2), width: 200, height: 210 };
  });
  selectCard(a.tile);
  key("ArrowRight");
  assert.equal(document.activeElement, c.opener);
  key("ArrowDown", { shiftKey: true });
  assert.deepEqual(selected(), [c.id, d.id]);
  key("ArrowLeft", { shiftKey: true });
  assert.deepEqual(selected(), [b.id, c.id]);
  key("ArrowUp");
  assert.deepEqual(selected(), [a.id]);
  key("Enter");
  assert.deepEqual(calls.pop(), ["open", a.sha256]);
  key(" ");
  assert.deepEqual(selected(), []);
  key(" ");
  key("F2");
  assert.deepEqual(calls.pop(), ["rename", a]);
  key("Delete");
  assert.deepEqual(calls.pop(), ["delete", a.sha256, a.opener, a.opener]);
  const trash = a.tile.querySelector('[aria-haspopup="dialog"]');
  for (const button of [a.reveal, trash, n.grid]) {
    for (const k of ["Enter", " "]) assert.ok(!key(k, {}, button).defaultPrevented);
  }
  const rich = document.createElement("div");
  rich.setAttribute("contenteditable", "true");
  const nested = document.createElement("span");
  rich.append(nested);
  const area = document.createElement("textarea");
  document.body.append(rich, area);
  for (const target of [n.query, n.sortBy, nested, area]) {
    assert.ok(!key("a", { ctrlKey: true }, target).defaultPrevented);
    assert.ok(!key("Delete", {}, target).defaultPrevented);
  }
  for (const flags of [{ repeat: true }, { isComposing: true }]) key("Delete", flags);
  const dialog = document.createElement("dialog");
  document.body.append(dialog);
  dialog.showModal();
  key("Delete");
  key("Escape");
  assert.ok(dialog.open);
  dialog.close();
  events.editing = true;
  key("Delete");
  key("Escape");
  assert.ok(!events.editing);
  events.dragging = true;
  key("Escape");
  assert.ok(!events.dragging);
  n["filter-toggle"].click();
  key("Escape");
  assert.ok(n.filters.hidden);
  assert.deepEqual(selected(), [a.id]);
  assert.deepEqual(calls, []);
  assert.ok(!key("Escape").defaultPrevented, "filter toggle now has focus");
  for (const control of [n["filter-toggle"], n.folders, n.refresh, n.back]) {
    control.focus();
    assert.ok(!key("Delete", {}, control).defaultPrevented, "gallery Delete stays scoped off " + (control.id || control.className));
    const slash = key("/", {}, control);
    assert.ok(slash.defaultPrevented);
    assert.equal(document.activeElement, n.query);
  }
  a.opener.focus();
  key("Escape");
  assert.deepEqual(selected(), []);
  key("/");
  assert.equal(document.activeElement, n.query);
  gallery.setHidden(true);
  assert.ok(!key("a", { ctrlKey: true }).defaultPrevented);
});

test("folder commands require an issued conversation and retain the revision of that page", async t => {
  const { n, cards: [folder,conversation], calls } = await setup(t, [project, thread]);
  assert.deepEqual(labels(right(folder.tile)), ["打开"]);
  assert.deepEqual(labels(right(conversation.tile)), ["打开", "重命名"]);
  key("Escape");
  key("Enter");
  await tick();
  assert.equal(calls.at(-1)[1].nodeId, thread.nodeId);
  const root = document.createElement("div");
  const cards = new Map(), renamed = [];
  const desk = createDesktop({ paused: () => false }, cards, root, {
    edit: (...args) => renamed.push(args),
  });
  const card = folderCard(thread, { select: desk.select });
  card.aliasRevision = 0;
  cards.set(card.tile, card);
  root.append(card.tile);
  selectCard(card.tile);
  desk.keyboard({ target: card.opener, key: "F2", preventDefault() {} });
  assert.deepEqual(renamed, [[thread, 0]]);
  desk.destroy();
  assert.equal(n.back.disabled, false);
});

test("suspending for Viewer closes menus but keeps selection for immediate F2 or Delete on return", async t => {
  const { gallery, cards: [a], selected, calls } = await setup(t);
  right(a.tile);
  gallery.setHidden(true);
  assert.equal(menu(), null);
  assert.deepEqual(selected(), [a.id]);
  assert.ok(!key("Delete").defaultPrevented);
  await gallery.setHidden(false, { position: { scrollTop: 0 }, focus: a.opener });
  assert.equal(document.activeElement, a.opener);
  assert.deepEqual(selected(), [a.id]);
  key("F2");
  key("Delete");
  assert.deepEqual(calls, [["rename", a], ["delete", a.sha256, a.opener, a.opener]]);
});

test("metadata refresh prunes missing selections, retains the Shift anchor and does not steal search focus", async t => {
  const items = [...pictures];
  const { n, gallery, pointer, cards: [a,b,c,d], selected } = await setup(t, items);
  selectCard(b.tile);
  selectCard(d.tile, { shiftKey: true });
  d.opener.focus();
  items.splice(3, 1);
  await gallery.metadataChanged();
  const [newA, , newC] = pointer.getCards();
  assert.deepEqual(selected(), [b.id, c.id]);
  assert.equal(document.activeElement, newC.opener);
  selectCard(newA.tile, { shiftKey: true });
  assert.deepEqual(selected(), [a.id, b.id]);
  n.query.focus();
  await gallery.metadataChanged();
  assert.deepEqual(selected(), [a.id, b.id]);
  assert.equal(document.activeElement, n.query);
});

test("layouts preserve selection; page, sort, search, filter, tab, group, folder, host and destroy retire it", async t => {
  const { n, gallery, selected, pointer } = await setup(t, [project, image]);
  const first = () => pointer.getCards()[0];
  selectCard(first().tile);
  for (const layout of [n.list, n.grid]) {
    layout.click();
    assert.deepEqual(selected(), [project.nodeId]);
  }
  for (const navigate of [
    () => n.more.click(), () => n.order.click(), () => n.noteStatus.onchange(),
    () => openCard(first().tile), () => n.back.click(), () => n.overview.click(),
    () => { n.groupBy.value = "project"; return n.groupBy.onchange(); },
    () => gallery.hostChanged(),
    () => { n.query.value = "image"; n.query.oninput(); return n.query.onkeydown({ key: "Enter" }); },
    () => gallery.destroy(),
  ]) {
    const tile = first().tile;
    right(tile);
    assert.equal(selected().length, 1);
    const pending = navigate();
    assert.deepEqual(selected(), []);
    assert.equal(menu(), null);
    assert.equal(tile.dataset.selected, undefined);
    await pending;
  }
  assert.ok(!key("a", { ctrlKey: true }).defaultPrevented);
});

test("context menu is blocked during active pointer gesture and keyboard clicks do not trigger coarse double-tap", async t => {
  const { cards: [folder, first], pointer, calls, selected } = await setup(t, [project, image]);
  // 1. Right-click while an active pointer gesture is running must not open the context menu.
  pointer.onGestureStart();
  const ev = fire(first.tile, "contextmenu", { clientX: 10, clientY: 10 });
  assert.equal(ev.defaultPrevented, false, "context menu event is ignored during active drag/marquee");
  assert.equal(menu(), null, "context menu must not open during active drag/marquee");
  pointer.onGestureEnd();
  assert.ok(right(first.tile), "context menu resumes once gesture ends");
  key("Escape");

  // 2. Synthetic keyboard click (detail === 0) on a coarse-pointer device must not double-tap enter a folder.
  const prevMatch = window.matchMedia;
  window.matchMedia = q => ({ matches: q.includes("coarse") });
  try {
    const beforeCalls = calls.length;
    folder.opener.onclick({ detail: 0, clientX: 0, clientY: 0, pointerType: "" });
    folder.opener.onclick({ detail: 0, clientX: 0, clientY: 0, pointerType: "" });
    await tick();
    assert.equal(calls.length, beforeCalls, "repeated detail===0 clicks must not double-tap enter folder");
  } finally { window.matchMedia = prevMatch; }
  assert.ok(selected().length >= 1);
});

test("switching Grid <-> List cancels any open inline rename", async t => {
  let cancelled = 0;
  const { n } = await setup(t, [image], { edits: { cancel() { cancelled++; }, isEditing: () => false } });
  cancelled = 0;
  n.list.click();
  assert.equal(cancelled, 1, "switching layout cancels any open inline rename");
});

test("slow second click on a selected Album chip renames only that occurrence", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { n, calls, pointer } = await setup(t);
  await n.overview.click();
  calls.length = 0;
  const [a] = pointer.getCards(), chip = a.tile.querySelector(".tile-chip");
  const click = () => fire(chip, "click", { detail: 1, button: 0, pointerType: "mouse" });
  click();
  t.mock.timers.tick(500);
  assert.deepEqual(calls, []);
  assert.equal(a.tile.dataset.expanded, "true");
  click();
  t.mock.timers.tick(380);
  assert.deepEqual(calls, [["rename", a]]);
});

test("Windows-style slow second click on .tile-title enters rename for selected image or conversation folder only", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());
  const { cards: [a, b], calls, selected, pointer, gallery, n } = await setup(t, [photo(1), photo(2)]);
  const titleClick = (card, init = {}) => fire(card.titleEl, "click", { detail: 1, button: 0, pointerType: "mouse", ...init });

  // 1. First click on unselected .tile-title only selects; never schedules rename.
  titleClick(a);
  assert.deepEqual(selected(), [a.id]);
  t.mock.timers.tick(500);
  assert.deepEqual(calls, []);

  // 2. Second slow click on already-solely-selected image .tile-title enters rename at 380ms.
  titleClick(a);
  t.mock.timers.tick(379);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  assert.deepEqual(calls.splice(0), [["rename", a]]);

  // 3. Thumbnail/opener click, modified click, detail:0 keyboard click, touch, and multi-selection never schedule rename.
  fire(a.opener, "click", { detail: 1, button: 0, pointerType: "mouse" });
  titleClick(a, { ctrlKey: true });
  selectCard(a.tile);
  titleClick(a, { shiftKey: true });
  titleClick(a, { altKey: true });
  titleClick(a, { detail: 0 });
  titleClick(a, { pointerType: "touch" });
  selectCard(b.tile, { ctrlKey: true });
  titleClick(a); // collapses multi-select to [a]; wasSole was false
  t.mock.timers.tick(500);
  assert.deepEqual(calls, []);

  // 4. Fast double-click on .tile-title (detail:2 / dblclick) cancels pending rename and opens Viewer.
  titleClick(a);
  t.mock.timers.tick(150);
  titleClick(a, { detail: 2 });
  await openCard(a.tile);
  t.mock.timers.tick(500);
  assert.deepEqual(calls.splice(0), [["open", a.sha256]]);

  // Direct dblclick without click(detail:2) also cancels pending rename.
  titleClick(a);
  t.mock.timers.tick(150);
  await openCard(a.tile);
  t.mock.timers.tick(500);
  assert.deepEqual(calls.splice(0), [["open", a.sha256]]);

  // 5. Interrupting events cancel pending slow-click rename.
  for (const interrupt of [
    () => selectCard(b.tile),
    () => { pointer.onGestureStart(); pointer.onGestureEnd(); },
    () => { right(a.tile); key("Escape"); },
    () => key("Escape"),
    () => fire(n.query, "pointerdown"),
    () => fire(n.query, "focusin"),
    () => window.dispatchEvent(new Event("scroll")),
    () => window.dispatchEvent(new Event("resize")),
    () => window.dispatchEvent(new Event("blur")),
  ]) {
    selectCard(a.tile);
    titleClick(a);
    t.mock.timers.tick(150);
    interrupt();
    t.mock.timers.tick(500);
    assert.deepEqual(calls, []);
  }

  // 6. Folder cards: conversation folder with aliasRevision renames; project/unlinked folder is a no-op.
  const root = document.createElement("div");
  document.body.append(root);
  const cards = new Map(), renamed = [], entered = [];
  const desk = createDesktop({ paused: () => false }, cards, root, {
    edit: (...args) => renamed.push(args),
  });
  t.after(() => { desk.destroy(); root.remove(); });
  const projCard = folderCard(project, { enter: it => entered.push(it), select: desk.select });
  const convCard = folderCard(thread, { enter: it => entered.push(it), select: desk.select });
  convCard.aliasRevision = 4;
  cards.set(projCard.tile, projCard);
  cards.set(convCard.tile, convCard);
  root.append(projCard.tile, convCard.tile);

  // Project folder: slow title click is a no-op.
  titleClick(projCard);
  titleClick(projCard);
  t.mock.timers.tick(500);
  assert.deepEqual(renamed, []);

  // Conversation folder: slow title click triggers aliasEditor.edit after 380ms.
  titleClick(convCard);
  t.mock.timers.tick(500);
  assert.deepEqual(renamed, []);
  titleClick(convCard);
  t.mock.timers.tick(380);
  assert.deepEqual(renamed.splice(0), [[thread, 4]]);

  // desk.reset() cancels pending rename timer.
  titleClick(convCard);
  t.mock.timers.tick(100);
  desk.reset();
  t.mock.timers.tick(500);
  assert.deepEqual(renamed, []);

  // Conversation folder fast double-click opens folder and cancels pending rename.
  selectCard(convCard.tile);
  titleClick(convCard);
  t.mock.timers.tick(100);
  openCard(convCard.tile);
  t.mock.timers.tick(500);
  assert.deepEqual(renamed, []);
  assert.deepEqual(entered, [thread]);
});

test("v0.4.7 audit: Alt/Cmd arrow repeats and Ctrl+Shift+F never hijack navigation or IDE Find in Files", async t => {
  const { n, calls } = await setup(t, [project, thread]);
  assert.ok(!key("f", { ctrlKey: true, shiftKey: true }).defaultPrevented);
  assert.ok(!key("f", { metaKey: true, shiftKey: true }).defaultPrevented);
  assert.notEqual(document.activeElement, n.query);
  for (const mod of [{ altKey: true }, { metaKey: true }]) {
    assert.ok(!key("ArrowLeft", { ...mod, repeat: true }).defaultPrevented);
    assert.ok(!key("ArrowUp", { ...mod, repeat: true }).defaultPrevented);
  }
  assert.deepEqual(calls, []);
});
