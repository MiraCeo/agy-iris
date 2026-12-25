import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import { App } from "@modelcontextprotocol/ext-apps";
import { createGallery } from "../app/explorer.mjs";

const root = { kind: "root", name: "图片资料库", nodeId: "root" };
const project = { kind: "project", group: "projects", name: "品牌", nodeId: "p", count: 4 };
const thread = { kind: "conversation", group: "conversations", name: "样稿", nodeId: "pc",
  count: 2, conversationId: "HISTORICAL", shortId: "HISTORIC" };
const unlinked = { kind: "unlinked", group: "unlinked", name: "未关联", nodeId: "u", count: 1 };
const image = { format: "bmp", title: "手稿", sha256: "a".repeat(64), noteStatus: "none",
  width: 40, height: 20, bytes: 160, pixelOpsSupported: false };
const find = (node, name) => node.className === name ? node :
  node.children?.map(child => find(child, name)).find(Boolean);
const rows = (items, rest) => ({ total: items.length, items, nextOffset: null, ...rest });

function dom(t, visible = () => false) {
  function element() {
    return {
      children: [], classList: { toggle(key, on) { this[key] = on; }, add() {} },
      value: "", attributes: {}, dataset: {}, style: { setProperty(key, value) { this[key] = value; } },
      scrollTop: 0, offsetHeight: 50, clientHeight: 400,
      getBoundingClientRect() { return this.rect ?? { top: 0, bottom: 0 }; },
      setAttribute(key, value) { this.attributes[key] = value; },
      removeAttribute(key) { delete this.attributes[key]; },
      append(...children) { this.children.push(...children); },
      prepend(...children) { this.children.unshift(...children); },
      replaceChildren(...children) { this.children = children; },
      focus(options) { this.focused = true; this.focusOptions = options; }, scrollIntoView() {}, remove() {},
    };
  }
  const html = readFileSync(new URL("../app/index.html", import.meta.url), "utf8");
  const nodes = Object.fromEntries(Array.from(html.matchAll(/\bid="([^"]+)"/g), m => [m[1], element()]));
  nodes["health-toggle"].addEventListener = nodes["health-toggle"].removeEventListener = () => {};
  nodes.viewer.hidden = nodes.filters.hidden = true;
  nodes["gallery-scroll"].rect = { top: 320, bottom: 720 };
  const doc = Object.assign(new EventTarget(), {
    createElement: element, createElementNS: element, querySelectorAll: () => [], querySelector: () => null,
    matches: () => false, closest: () => null,
    getElementById: id => nodes[id], body: element(), documentElement: element(),
  });
  const win = Object.assign(new EventTarget(), { scrollY: 0, innerHeight: 720, scrollTo(x, y) { this.scrollY = y; } });
  class Observer { observe() {} disconnect() {} }
  class Intersections extends Observer {
    constructor(notify) { super(); this.notify = notify; }
    observe(target) { if (visible()) this.notify([{ target, isIntersecting: true }]); }
  }
  class MutationObserver {
    constructor(fn) { this.notify = fn; }
    observe(node) { node.mutated = this.notify; }
    disconnect() {}
  }
  const globals = { window: win, document: doc, ResizeObserver: Observer, MutationObserver,
    IntersectionObserver: Intersections, requestAnimationFrame: fn => fn(), IRIS_APP_VERSION: "0.3.0" };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  return nodes;
}

function setup(t, reply, options = {}) {
  let gallery;
  t.after(() => gallery?.destroy());
  const nodes = dom(t), calls = [];
  gallery = createGallery({ aux: false, selection: () => ({ canAttach: false }), ...options, call(name, args, signal) {
    assert.equal(name, "list");
    calls.push({ ...args, signal });
    return reply(args);
  } });
  return { nodes, calls, gallery };
}

function type(nodes, value) {
  nodes.query.value = value;
  nodes.query.oninput();
  return nodes.query.onkeydown({ key: "Enter" });
}

const pathText = n => n.crumbs.children.map(el => el.textContent ?? el).join("");
const alt = async key => {
  const event = Object.assign(new Event("keydown", { cancelable: true }), { altKey: true, key });
  document.dispatchEvent(event);
  await tick();
  return event.defaultPrevented;
};

test("aux opens virtual CURRENT, never infers a project and keeps the issued current intersection separate", async t => {
  let hasImages = false, linked = true;
  const same = { ...thread, current: true };
  const { nodes: n, calls, gallery } = setup(t, args => {
    if (args.scope === "conversation") return rows(hasImages ? [image] : [], {
      conversationScoped: linked, breadcrumbs: [root],
    });
    if (args.nodeId === "pc") return rows([image], { breadcrumbs: [root, project, same] });
    return args.nodeId === "p" ? rows([same], { breadcrumbs: [root, project] }) : rows([project]);
  }, { aux: true, hasConversation: () => linked });
  await gallery.refresh();
  assert.equal(n.folders.attributes["aria-pressed"], "true");
  assert.equal(n.overview.attributes["aria-pressed"], "false");
  assert.equal(n.conversation, undefined);
  assert.equal(pathText(n), "资料库›当前对话");
  assert.equal(n.home.hidden, false);
  assert.equal(n.home.disabled, true);
  assert.equal(n.up.disabled, false);
  assert.deepEqual(n.empty.children.slice(1).map(x => x.textContent), ["当前对话还没有图片", "拖入图片或粘贴截图即可添加"]);
  await n.crumbs.children.at(-1).onclick();
  await n.home.onclick();
  await n.folders.onclick();
  assert.equal(calls.length, 1, "the active node and tab are inert");
  hasImages = true;
  await gallery.refresh();
  assert.equal(pathText(n), "资料库›当前对话");
  assert.equal(n.empty.hidden, true);
  assert.ok(calls.every(a => a.scope === "conversation" && a.view === "images" && !("nodeId" in a)));
  await n.up.onclick();
  assert.equal(pathText(n), "资料库");
  assert.equal(n.up.disabled, true);
  assert.equal(n.home.disabled, false);
  await find(n.images, "tile-open").onclick();
  await find(n.images, "tile-open").onclick();
  assert.equal(pathText(n), "资料库›品牌›样稿");
  assert.equal(calls.at(-1).nodeId, "pc");
  assert.equal(calls.at(-1).scope, "all");
  assert.equal(await alt("ArrowUp"), true);
  assert.equal(calls.at(-1).nodeId, "p");
  await alt("ArrowLeft");
  assert.equal(calls.at(-1).nodeId, "pc");
  await n.home.onclick();
  assert.equal(n.forward.disabled, true);
  assert.equal(calls.at(-1).scope, "conversation");
  assert.equal(pathText(n), "资料库›当前对话");
  await n.crumbs.children[0].onclick();
  assert.equal(pathText(n), "资料库");
  assert.equal(calls.at(-1).nodeId, undefined);
  linked = hasImages = false;
  const before = calls.length;
  await gallery.hostChanged();
  assert.equal(calls.length, before + 1);
  assert.equal(calls.at(-1).scope, "conversation");
  assert.equal(n.home.hidden, true);
  assert.deepEqual(n.empty.children.slice(1).map(x => x.textContent),
    ["尚未关联对话", "可返回资料库浏览历史图片", "返回资料库"]);
  await n.empty.children.at(-1).onclick();
  assert.equal(calls.at(-1).view, "folders");
  assert.equal(pathText(n), "资料库");
  assert.ok(calls.every(a => a.nodeId !== "current"));
});

test("symmetric history keeps layout, alternate, pagination, filters and draft independently of the overview", async t => {
  const { nodes: n, calls, gallery } = setup(t, a => {
    if (a.view === "folders") return rows(a.query ? [] : [thread]);
    return rows([image], { total: 3, snapshotId: a.groupBy ?? a.nodeId ?? "world",
      nextOffset: a.offset < 2 ? a.offset + 1 : null });
  });
  await gallery.refresh();
  await find(n.images, "tile-open").onclick();
  n.list.onclick();
  n.client.value = "iris";
  await type(n, "封面");
  await n.more.onclick();
  await n.world.onclick();
  await n.more.onclick();
  await n.more.onclick();
  await n.local.onclick();
  n["gallery-scroll"].scrollTop = 273;
  await n.up.onclick();
  n.grid.onclick();
  await n.order.onclick();
  await alt("ArrowLeft");
  assert.equal(n.forward.disabled, false);
  assert.equal(n.images.dataset.layout, "list");
  assert.equal(n.client.value, "iris");
  assert.equal(n["gallery-scroll"].scrollTop, 273);
  assert.equal(calls.at(-1).snapshotId, "pc");
  assert.equal(calls.at(-1).offset, 1);
  await n.overview.onclick();
  assert.equal(await alt("ArrowRight"), false);
  assert.ok(n.trail.hidden && n.layout.hidden && n["client-field"].hidden && n["project-field"].hidden);
  assert.equal(n.images.dataset.layout, "album");
  assert.equal(n.query.value, "");
  assert.equal(calls.at(-1).client, undefined);
  assert.deepEqual(n.sortBy.children.map(o => o.value), ["firstSeenAt", "fileMtime"]);
  n.sortBy.value = "fileMtime";
  await n.sortBy.onchange();
  await n.order.onclick();
  n.tag.value = "水彩";
  await type(n, "总览词");
  await n.more.onclick();
  n["gallery-scroll"].scrollTop = 98;
  await n.folders.onclick();
  assert.equal(n.images.dataset.layout, "list");
  assert.equal(n.query.value, "封面");
  await n.world.onclick();
  assert.equal(calls.at(-2).snapshotId, "world");
  assert.equal(calls.at(-2).offset, 2);
  await n.local.onclick();
  await n.more.onclick();
  n.grid.onclick();
  await n.order.onclick();
  n.list.onclick();
  assert.equal(n.forward.disabled, false);
  assert.equal(await alt("ArrowRight"), true);
  assert.equal(n.images.dataset.layout, "grid");
  assert.equal(calls.at(-1).order, "asc");
  assert.equal(pathText(n), "资料库");
  await n.back.onclick();
  assert.equal(n.images.dataset.layout, "list");
  await n.overview.onclick();
  assert.equal(n["gallery-scroll"].scrollTop, 98);
  assert.equal(n.query.value, "总览词");
  assert.equal(n.tag.value, "水彩");
  const requests = calls.filter(a => a.groupBy);
  assert.ok(requests.every(a => a.view === "images" && a.scope === "all" && !("nodeId" in a) && a.limit === 48));
  const last = requests.at(-1);
  assert.deepEqual([last.snapshotId, last.offset, last.order, last.sortBy], ["date", 1, "asc", "fileMtime"]);
  await gallery.hostChanged();
  assert.ok(n.forward.disabled && n.back.disabled);
  await n.overview.onclick();
  assert.equal(n.query.value, "");
  assert.equal(calls.at(-1).snapshotId, undefined);
  assert.equal(calls.at(-1).sortBy, "firstSeenAt");
});

test("both history stacks cap at 50; new navigation after a back discards the forward branch", async t => {
  const { nodes: n, gallery } = setup(t, a => rows(a.view === "folders" ? [thread] : [image]));
  await gallery.refresh();
  for (let i = 0; i < 27; i++) {
    await find(n.images, "tile-open").onclick();
    await n.up.onclick();
  }
  for (const key of ["back", "forward"]) {
    for (let i = 0; i < 50; i++) {
      assert.equal(n[key].disabled, false);
      await n[key].onclick();
    }
    assert.equal(n[key].disabled, true);
  }
  await n.back.onclick();
  assert.equal(n.forward.disabled, false);
  await n.crumbs.children[0].onclick();
  assert.equal(n.forward.disabled, true);
});

test("overview: local date boundary across midnight, continued pages, empty dates and four image-only orders", async t => {
  const midnight = new Date(2027, 0, 1).getTime();
  let clock = midnight - 1;
  t.mock.method(Date, "now", () => clock);
  const { nodes: n, calls } = setup(t, a => rows(a.offset ?
    [{ ...image, sortMs: midnight - 5 }, { ...image, sortMs: null }] : [{ ...image, sortMs: midnight - 1 }],
  { nextOffset: a.offset ? null : 1, total: 3, snapshotId: "date" }));
  const headings = () => n.images.children.filter(el => el.className === "group").map(el => el.textContent);
  await n.overview.onclick();
  assert.deepEqual(headings(), ["今天"]);
  clock = midnight + 1;
  await n.more.onclick();
  assert.deepEqual(headings(), ["昨天（续）", "未记录日期"]);
  await n.previous.onclick();
  assert.deepEqual(headings(), ["昨天"]);
  for (const [groupBy, sortBy, order] of [["project", "project", "asc"], ["size", "bytes", "desc"],
    ["none", "firstSeenAt", "desc"], ["date", "firstSeenAt", "desc"]]) {
    n.groupBy.value = groupBy;
    await n.groupBy.onchange();
    const last = calls.at(-1);
    assert.deepEqual([last.groupBy, last.sortBy, last.order, last.snapshotId], [groupBy, sortBy, order, undefined]);
    assert.equal(n.order.hidden, groupBy === "project");
    if (groupBy === "none") assert.deepEqual(headings(), []);
  }
});

test("project B has its own detail return anchor even after cards were replaced", async t => {
  const { nodes: n, gallery } = setup(t, () => rows(["a", "b"].map(groupKey => ({
    ...image, groupKey, groupLabel: "项目 " + groupKey,
  }))));
  await n.overview.onclick();
  n.groupBy.value = "project";
  await n.groupBy.onchange();
  const pane = n["gallery-scroll"], tiles = () => n.images.children.filter(el => el.className === "tile");
  pane.scrollTop = 800;
  tiles()[0].rect = { top: 0, bottom: 88 };
  tiles()[1].rect = { top: 312, bottom: 400, height: 88 };
  const position = gallery.saveScroll();
  assert.equal(position.anchorId, "b\0" + image.sha256);
  gallery.setHidden(true);
  await gallery.refresh(true);
  const frames = [];
  t.mock.method(globalThis, "requestAnimationFrame", fn => frames.push(fn));
  await gallery.setHidden(false, { position });
  tiles()[0].rect = { top: 15, bottom: 103, height: 88 };
  tiles()[1].rect = { top: 400, bottom: 488, height: 88 };
  frames.forEach(fn => fn());
  assert.equal(pane.scrollTop, 888);
});

test("compact toolbar: deep and filters float at either width, sort alone stays inactive, no redundant results row", async t => {
  const { nodes: n, gallery } = setup(t, () => rows([]));
  await gallery.refresh();
  assert.ok(!n.count && !n.heading && !n["send-hint"]);
  assert.equal(n.deep.disabled, true);
  const toggle = n["filter-toggle"];
  await n.order.onclick();
  assert.equal(toggle.classList.active, false);
  for (const width of [360, 1280]) {
    window.innerWidth = width;
    toggle.rect = { top: 380, bottom: 418 };
    toggle.onclick();
    assert.equal(n.filters.hidden, false);
    assert.equal(n.facets.dataset.above, "true");
    assert.equal(n.facets.style["--room"], "316px");
    await n.noteStatus.onchange();
    assert.equal(toggle.attributes["aria-expanded"], "true");
    document.dispatchEvent(new Event("pointerdown"));
    assert.equal(n.filters.hidden, true);
    assert.deepEqual(toggle.focusOptions, { preventScroll: true });
  }
  n.tag.value = "水彩";
  n.tag.oninput();
  assert.equal(toggle.classList.active, true);
  assert.match(toggle.attributes["aria-label"], /1 项筛选/);
});

test("pagination depends on the server cursor, not on a full page; both directions reset the inner scroll", async t => {
  let single = true;
  const { nodes: n, gallery } = setup(t, ({ limit, offset }) => single ?
    rows(Array(limit).fill(project)) : rows([project], { total: 2, nextOffset: offset ? null : 1 }));
  await gallery.refresh();
  assert.equal(n.pages.hidden, true);
  assert.equal(n.range.textContent, "");
  single = false;
  await gallery.refresh();
  assert.equal(n.pages.hidden, false);
  assert.equal(n.range.textContent, "1–1 / 2");
  for (const key of ["more", "previous"]) {
    n["gallery-scroll"].scrollTop = 610;
    await n[key].onclick();
    assert.equal(n["gallery-scroll"].scrollTop, 0);
    assert.equal(n.pages.hidden, false);
    assert.equal(n.more.disabled, key === "more");
  }
});

test("first visible anchor survives hidden loading and reflow; stale detail and history frames lose to a host change", async t => {
  let block, release;
  const { nodes: n, gallery } = setup(t, () => {
    if (block) return new Promise(resolve => { release = resolve; });
    return rows([project, thread]);
  });
  const pane = n["gallery-scroll"];
  await gallery.refresh();
  assert.equal(document.body.classList.fixed, true);
  pane.scrollTop = 460;
  n.images.children[0].rect = { top: 220, bottom: 310 };
  n.images.children[1].rect = { top: 315, bottom: 375, height: 60 };
  const position = gallery.saveScroll();
  assert.deepEqual(position, { scrollTop: 460, anchorId: thread.nodeId, anchorOffset: -5, anchorHeight: 60 });
  await n.overview.onclick();
  block = true;
  const old = n.folders.onclick();
  gallery.setHidden(true);
  release(rows([]));
  await old;
  block = false;
  const frames = [];
  t.mock.method(globalThis, "requestAnimationFrame", fn => frames.push(fn));
  await gallery.setHidden(false);
  assert.equal(n.images.attributes["aria-busy"], undefined);
  assert.equal(pane.scrollTop, 0, "wait for layout");
  n.images.children[1].rect = { top: 510, bottom: 570, height: 60 };
  frames.shift()();
  assert.equal(pane.scrollTop, 195, "preserve relative position, not absolute pixels");
  gallery.setHidden(true);
  const focus = n.order;
  gallery.setHidden(false, { position, focus });
  await gallery.hostChanged();
  frames.reverse().forEach(fn => fn());
  assert.equal(focus.focused, undefined);
  assert.equal(pane.scrollTop, 0);
  assert.equal(n.back.disabled, true);
});

test("P2-02: a grid anchor clipped by 100px remains visible in a 46px list row without nudging same-height returns", async t => {
  const { nodes: n, gallery } = setup(t, () => rows([image]));
  await gallery.refresh();
  const pane = n["gallery-scroll"], tile = n.images.children[0];
  pane.scrollTop = 700;
  tile.getBoundingClientRect = () => {
    const list = n.images.dataset.layout === "list";
    const height = list ? 46 : 200;
    const top = pane.rect.top + (list ? 138 : 600) - pane.scrollTop;
    return { top, height, bottom: top + height };
  };
  assert.equal(gallery.saveScroll().anchorOffset, -100);
  n.list.onclick();
  assert.equal(tile.getBoundingClientRect().bottom - pane.rect.top, 16);
  assert.equal(gallery.saveScroll().anchorId, image.sha256);
  pane.scrollTop = 180; // just 4px visible, but the row didn't shrink
  const position = gallery.saveScroll();
  gallery.setHidden(true);
  pane.scrollTop = 0;
  gallery.setHidden(false, { position });
  assert.equal(pane.scrollTop, 180);
});

test("short windows and cramped content use document scroll; recovery requires 24px of headroom", async t => {
  const { nodes: n, gallery } = setup(t, () => rows([project]));
  const pane = n["gallery-scroll"];
  const fit = (height, room) => {
    window.innerHeight = height;
    pane.clientHeight = room;
    pane.rect.top = height - room - window.scrollY;
    window.dispatchEvent(new Event("resize"));
    return document.body.classList.fixed;
  };
  await gallery.refresh();
  assert.equal(fit(540, 150), true);
  assert.equal(fit(650, 149), false);
  assert.equal(fit(650, 173), false);
  assert.equal(fit(650, 174), true);
  assert.equal(fit(539, 200), false);
  window.scrollY = 413;
  await n.overview.onclick();
  assert.equal(window.scrollY, 0);
  await n.folders.onclick();
  assert.equal(window.scrollY, 413);
});

test("folders: root groups, per-view sorting, path parent vs history, independent mixed-search cursors", async t => {
  const { nodes: n, calls, gallery } = setup(t, args => {
    if (args.view === "images") return rows([image], {
      breadcrumbs: args.nodeId === "pc" ? [root, project, thread] : [root, project],
      conversationTotal: args.nodeId === "pc" ? 6 : null, conversationNodeId: "c",
      snapshotId: "i", nextOffset: args.offset ? null : 1, total: 2,
    });
    if (args.nodeId === "p") return rows([thread], { snapshotId: "f", breadcrumbs: [root, project] });
    return rows([project, thread, unlinked], { breadcrumbs: [root], unresolvedCount: 1,
      groupCounts: { projects: 1, conversations: 1, unlinked: 1 } });
  });
  await gallery.refresh();
  assert.equal(calls[0].view, "folders");
  assert.equal(calls[0].limit, 24);
  assert.equal(n.conversation, undefined);
  assert.equal(n.home.hidden, true);
  assert.equal(n.crumbs.children[0].textContent, "资料库");
  assert.equal(n.unresolved.hidden, false);
  assert.deepEqual(n.images.children.filter(el => el.className === "group").map(el => el.textContent),
    ["项目 1", "对话 1", "未关联对话 1"]);
  n.sortBy.value = "count";
  await n.sortBy.onchange();
  await n.order.onclick();
  assert.equal(calls.at(-1).order, "asc");
  assert.equal(calls.at(-1).sortBy, "count");
  await find(n.images, "tile-open").onclick();
  assert.equal(calls.at(-1).nodeId, "p");
  assert.match(n.query.placeholder, /品牌/);
  n.tag.value = "插画";
  await type(n, "样稿");
  assert.deepEqual(calls.slice(-2).map(a => [a.view, a.nodeId, a.tag, a.query]), [
    ["images", "p", "插画", "样稿"], ["folders", "p", "插画", "样稿"],
  ]);
  assert.ok(find(n.images, "tile folder") && find(n.images, "tile"));
  n.sortBy.value = "bytes";
  await n.sortBy.onchange();
  await n.more.onclick();
  assert.equal(n.range.textContent, "2–2 / 2");
  n["gallery-scroll"].scrollTop = 435;
  await find(n.images, "tile-open").onclick();
  assert.equal(calls.at(-1).nodeId, "pc");
  assert.equal(n.query.value, "");
  assert.equal(n["all-in-thread"].textContent, "查看此对话全部 6 张 →");
  assert.ok(n.sortBy.children.some(o => o.value === "conversationActivity"));
  await n.back.onclick();
  assert.deepEqual(calls.slice(-2).map(a => [a.view, a.snapshotId, a.offset]), [["images", "i", 1], ["folders", "f", 0]]);
  assert.equal(n.range.textContent, "2–2 / 2");
  assert.equal(n.tag.value, "插画");
  assert.equal(n.sortBy.value, "bytes");
  assert.equal(n.query.value, "样稿");
  assert.equal(n["gallery-scroll"].scrollTop, 435);
  await find(n.images, "tile-open").onclick();
  document.dispatchEvent(Object.assign(new Event("keydown"), { altKey: true, key: "ArrowUp" }));
  await tick();
  assert.equal(calls.at(-1).nodeId, "p");
  assert.equal(calls.at(-1).view, "folders");
  assert.equal(n.query.value, "");
  document.dispatchEvent(Object.assign(new Event("keydown"), { altKey: true, key: "ArrowLeft" }));
  await tick();
  await n["all-in-thread"].onclick();
  assert.equal(calls.at(-1).nodeId, "c");
  assert.equal(calls.at(-1).scope, "all");
  await gallery.refresh(true);
  assert.equal(calls.at(-1).refresh, true);
  assert.equal(calls.at(-1).snapshotId, undefined);
});

test("P2-03: refreshed breadcrumb and search hint follow the current node name, never changing the browsing id", async t => {
  const { nodes: n, calls, gallery } = setup(t, args => {
    if (!args.nodeId) return rows([thread], { breadcrumbs: [root] });
    const name = args.refresh ? "更新后的名称" : thread.name;
    return rows([image], { breadcrumbs: [root, { ...thread, name }] });
  });
  await gallery.refresh();
  await find(n.images, "tile-open").onclick();
  assert.match(n.query.placeholder, /样稿/);
  await gallery.refresh(true);
  assert.equal(n.crumbs.children.at(-1).textContent, "更新后的名称");
  assert.match(n.query.placeholder, /更新后的名称/);
  await type(n, "图");
  assert.equal(calls.at(-1).nodeId, thread.nodeId);
});

test("P2-04: split groups repeat their heading on each page; mixed folder matches keep server order", async t => {
  const second = { ...project, name: "二", nodeId: "p2" };
  const { nodes: n, gallery } = setup(t, args => {
    if (args.view === "images") return rows([]);
    if (args.query) return rows([thread, project]);
    const groupCounts = { projects: 2, conversations: 1, unlinked: 1 };
    return args.offset ? rows([second, thread, unlinked], { groupCounts, total: 4 }) :
      rows([project], { groupCounts, total: 4, nextOffset: 1 });
  });
  const rendered = () => n.images.children.map(child => child.className === "group" ?
    child.textContent : find(child, "tile-title").textContent);
  await gallery.refresh();
  assert.deepEqual(rendered(), ["项目 2", "品牌"]);
  await n.more.onclick();
  assert.deepEqual(rendered(), ["项目 2", "二", "对话 1", "样稿", "未关联对话 1", "未关联"]);
  await type(n, "稿");
  assert.deepEqual(rendered(), ["文件夹 · 2", "样稿", "品牌", "图片 · 0"]);
});

test("P2-05: hiding the document and opening details cancel in-flight scans; only the last resume restarts at the confirmed offset", async t => {
  let finish;
  const { nodes: n, calls, gallery } = setup(t, args => {
    if (!args.searchIn) return rows([]);
    if (!args.offset) return rows([image], { scanned: 1, totalCandidates: 9, nextOffset: 1, snapshotId: "s" });
    if (args.offset === 1) return rows([], { scanned: 5, totalCandidates: 9, nextOffset: 5, snapshotId: "s" });
    if (!finish) return new Promise(resolve => { finish = resolve; });
    return rows([image], { total: 2, scanned: 9, totalCandidates: 9, scanComplete: true, snapshotId: "s" });
  });
  const visibility = hidden => {
    document.hidden = hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  await n.overview.onclick();
  await type(n, "详情");
  n.deep.checked = true;
  await n.deep.onchange();
  const old = n.more.onclick();
  await tick();
  const before = calls.length;
  assert.equal(calls.at(-1).offset, 5);
  gallery.setHidden(true);
  assert.ok(calls.at(-1).signal.aborted);
  visibility(true);
  gallery.setHidden(false);
  assert.equal(calls.length, before);
  visibility(false);
  assert.match(n.checked.textContent, /已检查 5 \/ 9/);
  await tick();
  assert.equal(calls.length, before + 1);
  assert.equal(calls.at(-1).offset, 5);
  assert.equal(calls.at(-1).snapshotId, "s");
  finish(rows([], { total: 999 }));
  await old;
  assert.equal(n.range.textContent, "2–2 / 2");
  assert.equal(n.scan.hidden, true);
  visibility(true);
  visibility(false);
  gallery.setHidden(true);
  gallery.setHidden(false);
  assert.equal(calls.length, before + 1, "no refetch after a completed page");
  await n.previous.onclick();
  assert.equal(calls.at(-1).offset, 0);
  assert.equal(n.range.textContent, "已找到 1 张 ·");
});

test("P2-05: tab hiding cancels both mixed requests and the debounce; hidden refresh supersedes the deferred input", async t => {
  let stalled = false;
  const late = [], timers = new Set();
  t.mock.method(globalThis, "setTimeout", fn => { timers.add(fn); return fn; });
  t.mock.method(globalThis, "clearTimeout", fn => timers.delete(fn));
  const { nodes: n, calls, gallery } = setup(t, args => {
    if (stalled) return new Promise(resolve => late.push(resolve));
    return rows(args.view === "folders" ? [project] : [image]);
  });
  const visibility = hidden => {
    document.hidden = hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  n.query.value = "待查询";
  n.query.oninput();
  assert.equal(timers.size, 1);
  visibility(true);
  assert.equal(timers.size, 0);
  assert.equal(calls.length, 0);
  visibility(false);
  await tick();
  assert.equal(calls.length, 2);
  assert.ok(calls.every(a => a.query === "待查询"));
  stalled = true;
  const old = type(n, "已提交");
  visibility(true);
  assert.equal(late.length, 2);
  assert.ok(calls.slice(-2).every(a => a.signal.aborted));
  stalled = false;
  await gallery.refresh(true);
  assert.equal(calls.length, 4);
  visibility(false);
  await tick();
  assert.equal(calls.length, 6);
  assert.deepEqual(calls.slice(-2).map(a => [a.view, a.query, a.refresh]), [
    ["folders", "已提交", true], ["images", "已提交", undefined],
  ]);
  late.forEach(resolve => resolve(rows([], { total: 999 })));
  await old;
  assert.equal(n.images.children.filter(row => row.className === "tile").length, 1);
});

test("P2-05: a partial mixed refresh resumes the committed snapshot without starting a second forced generation", async t => {
  let finish, stall = false;
  const { nodes: n, calls, gallery } = setup(t, args => {
    if (args.view === "images" && stall && !finish) return new Promise(resolve => { finish = resolve; });
    if (args.view === "images") return rows([image], { snapshotId: "images" });
    return rows([thread], { snapshotId: "folders" });
  });
  await type(n, "混合");
  stall = true;
  const old = gallery.refresh(true);
  await tick();
  gallery.setHidden(true);
  await gallery.setHidden(false);
  assert.deepEqual(calls.slice(-2).map(a => [a.view, a.snapshotId, a.refresh]), [
    ["images", undefined, undefined], ["folders", "folders", undefined],
  ]);
  finish(rows([]));
  await old;
  assert.ok(find(n.images, "tile folder"));
});

test("P2-01: a forced mixed search waits for exactly one catalog generation before beginning the deep scan", async t => {
  let release;
  const { nodes: n, calls, gallery } = setup(t, args => {
    if (args.view === "folders" && args.refresh) return new Promise(resolve => { release = resolve; });
    if (args.view === "folders") return rows([thread]);
    return rows([image], { scanned: 1, totalCandidates: 1, scanComplete: true });
  });
  await type(n, "混合");
  n.deep.checked = true;
  await n.deep.onchange();
  const start = calls.length;
  const refresh = gallery.refresh(true);
  await tick();
  assert.deepEqual(calls.slice(start).map(a => [a.view, a.refresh]), [["folders", true]]);
  release(rows([thread]));
  await refresh;
  assert.deepEqual(calls.slice(start).map(a => [a.view, a.refresh, a.searchIn]), [
    ["folders", true, undefined], ["images", undefined, "all"],
  ]);
  const retry = gallery.refresh(true);
  gallery.setHidden(true);
  const before = calls.length;
  release(rows([thread]));
  await retry;
  assert.equal(calls.length, before, "a cancelled folder refresh cannot start a deep scan");
});

test("P2-06: deep draft stays private through ordering, filters, widening, history, visibility and refresh until explicitly submitted", async t => {
  const { nodes: n, calls, gallery } = setup(t, args => rows(args.view === "folders" ? [thread] : [image]));
  await gallery.refresh();
  await find(n.images, "tile-open").onclick();
  await type(n, "已提交");
  n.deep.checked = true;
  await n.deep.onchange();
  const start = calls.length;
  n.query.value = "仅草稿";
  n.query.oninput();
  assert.equal(n["run-search"].hidden, false);
  assert.equal(n["run-search"].textContent, "按 Enter 搜索");
  assert.equal(n["filter-toggle"].classList.active, true);
  assert.match(n["filter-toggle"].attributes["aria-label"], /0 项筛选.*详细笔记/);
  gallery.setHidden(true);
  gallery.setHidden(false);
  assert.equal(calls.length, start);
  n.sortBy.value = "bytes";
  await n.sortBy.onchange();
  await n.order.onclick();
  n.noteStatus.value = "overview";
  await n.noteStatus.onchange();
  n.tag.value = "封面";
  n.tag.oninput();
  await n.tag.onkeydown({ key: "Enter" });
  assert.match(n["filter-toggle"].attributes["aria-label"], /2 项筛选.*详细笔记/);
  await gallery.refresh(true);
  await n.world.onclick();
  await n.local.onclick();
  await n.overview.onclick();
  await n.folders.onclick();
  await n.up.onclick();
  await n.back.onclick();
  assert.equal(n.query.value, "仅草稿");
  assert.equal(n["run-search"].textContent, "按 Enter 搜索");
  assert.ok(calls.slice(start).filter(a => a.query).every(a => a.query === "已提交"));
  await n.query.onkeydown({ key: "Enter" });
  assert.equal(n["run-search"].textContent, "搜索");
  assert.equal(calls.at(-1).query, "仅草稿");
  assert.equal(calls.at(-1).searchIn, "all");
  n.query.value = "另一个词";
  n.query.oninput();
  await n["run-search"].onclick();
  assert.equal(calls.at(-1).query, "另一个词");
  assert.equal(n["run-search"].textContent, "搜索");
  n.query.value = "";
  n.query.oninput();
  assert.equal(n.deep.checked, false);
  assert.equal(n.deep.disabled, true);
});

test("P2-07: cold mixed searches report the largest valid unresolved count, even without matching folders", async t => {
  let folders, images;
  const { nodes: n } = setup(t, args => rows([], { unresolvedCount: args.view === "folders" ? folders : images }));
  for (const [a, b, expected] of [[3, undefined, 3], [2, 5, 5], [4, 0, 4], ["9", 1, 1], [null, -1, 0]]) {
    folders = a;
    images = b;
    await type(n, "无匹配");
    assert.equal(n.unresolved.hidden, expected === 0);
    if (expected) assert.ok(n.unresolved.textContent.startsWith(expected + " 张"));
  }
});

test("IME suppresses intermediate requests, local/world retains the query and directory, explicit deep search resumes empty slices", async t => {
  const pending = new Set();
  t.mock.method(globalThis, "setTimeout", (fn, ms) => {
    assert.equal(ms, 240);
    pending.add(fn);
    return fn;
  });
  t.mock.method(globalThis, "clearTimeout", fn => pending.delete(fn));
  const { nodes: n, calls, gallery } = setup(t, args => {
    if (args.view === "folders") return rows(args.query ? [] : [thread]);
    if (args.searchIn !== "all") return rows([]);
    const scanned = args.offset + 2;
    return rows(args.offset === 0 ? [] : [{ ...image, hit: { text: "详情命中" } }], {
      nextOffset: scanned < 6 ? scanned : null, scanned, totalCandidates: 6, snapshotId: "s",
      scanComplete: scanned === 6, skipped: 1, total: args.offset / 2,
    });
  });
  await gallery.refresh();
  await find(n.images, "tile-open").onclick();
  assert.equal(n.deep.disabled, true);
  n.query.oncompositionstart();
  n.query.value = "xiang";
  n.query.oninput();
  n.query.onkeydown({ key: "Enter", isComposing: true });
  assert.equal(pending.size, 0);
  n.query.value = "详情";
  n.query.oncompositionend();
  n.query.oninput();
  assert.equal(pending.size, 1);
  await [...pending][0]();
  assert.equal(calls.at(-1).nodeId, "pc");
  assert.equal(n.local.textContent, "此对话");
  assert.equal(n.deep.disabled, false);
  assert.equal(n.empty.children.at(-1).textContent, "搜索全部图片");
  await n.empty.children.at(-1).onclick();
  assert.ok(calls.slice(-2).every(a => !a.nodeId && a.scope === "all" && a.query === "详情"));
  assert.equal(n.query.value, "详情");
  await n.local.onclick();
  assert.equal(calls.at(-1).nodeId, "pc");
  n.deep.checked = true;
  await n.deep.onchange();
  assert.deepEqual(calls.slice(-2).map(a => [a.searchIn, a.offset, a.snapshotId]), [["all", 0, undefined], ["all", 2, "s"]]);
  assert.match(n.checked.textContent, /已检查 4 \/ 6 张.*跳过 1/);
  assert.equal(n.empty.hidden, true);
  assert.equal(find(n.images, "tile-hit").textContent, "详情命中");
  await n.more.onclick();
  assert.equal(calls.at(-1).offset, 4);
  n["gallery-scroll"].scrollTop = 150;
  await n.world.onclick();
  assert.equal(n.query.value, "详情");
  assert.equal(n["gallery-scroll"].scrollTop, 0);
  await n.local.onclick();
  assert.equal(n["gallery-scroll"].scrollTop, 150);
  assert.equal(calls.at(-1).nodeId, "pc");
  assert.equal(calls.at(-1).offset, 4);
  assert.equal(calls.at(-1).snapshotId, "s");
  await n.previous.onclick();
  assert.equal(calls.at(-1).offset, 2);
  const before = calls.length;
  n.query.value = "修改";
  n.query.oninput();
  assert.equal(pending.size, 0);
  assert.equal(calls.length, before);
  await n.query.onkeydown({ key: "Enter" });
  assert.equal(calls.at(-1).query, "修改");
});

test("deep search: stop aborts current read, resume uses its unconsumed offset and snapshot; a late response is inert", async t => {
  let finish;
  const { nodes: n, calls, gallery } = setup(t, args => {
    if (!args.searchIn) return rows([]);
    if (!args.offset) return rows([], { scanned: 2, totalCandidates: 4, nextOffset: 2, snapshotId: "s" });
    if (!finish) return new Promise(resolve => { finish = resolve; });
    return rows([image], { scanned: 4, totalCandidates: 4, scanComplete: true, snapshotId: "s" });
  });
  await n.overview.onclick();
  await type(n, "abc");
  n.deep.checked = true;
  const old = n.deep.onchange();
  await tick();
  assert.equal(n.stop.hidden, false);
  assert.equal(n.scan.hidden, false);
  assert.equal(n.meter.value, 2);
  assert.match(n.checked.textContent, /已检查 2 \/ 4/);
  n.stop.onclick();
  assert.ok(calls.at(-1).signal.aborted);
  assert.equal(n.checked.textContent, "已停止 · 2/4");
  assert.equal(n.stop.textContent, "继续检查");
  const length = calls.length;
  gallery.setHidden(true);
  gallery.setHidden(false);
  assert.equal(calls.length, length);
  n.query.value = "still a draft";
  n.query.oninput();
  await n.folders.onclick();
  await n.overview.onclick();
  await gallery.refresh(); // A capture finishing in the background.
  assert.equal(calls.length, length + 1);
  assert.equal(n.query.value, "still a draft");
  assert.equal(n.checked.textContent, "已停止 · 2/4");
  assert.equal(n.stop.textContent, "继续检查");
  await n.stop.onclick();
  assert.equal(calls.at(-1).query, "abc");
  assert.equal(calls.at(-1).snapshotId, "s");
  assert.equal(calls.at(-1).offset, 2);
  finish(rows([]));
  await old;
  assert.equal(n.scan.hidden, true);
  assert.equal(n.pages.hidden, true);
  assert.ok(find(n.images, "tile"));
});

test("a stopped folder scan and unsubmitted text survive up/back/forward, tab switches and scope alternation", async t => {
  let finish;
  const { nodes: n, calls, gallery } = setup(t, a => {
    if (!a.searchIn || !a.nodeId) return rows(a.view === "folders" ? [thread] : []);
    if (!a.offset) return rows([], { scanned: 3, totalCandidates: 5, nextOffset: 3, snapshotId: "scan" });
    if (!finish) return new Promise(resolve => { finish = resolve; });
    return rows([image], { scanned: 5, totalCandidates: 5, scanComplete: true, snapshotId: "scan" });
  });
  await gallery.refresh();
  await find(n.images, "tile-open").onclick();
  await type(n, "原词");
  n.deep.checked = true;
  const old = n.deep.onchange();
  await tick();
  n.stop.onclick();
  n.query.value = "草稿";
  n.query.oninput();
  await n.up.onclick();
  await n.back.onclick();
  await n.forward.onclick();
  await n.back.onclick();
  await n.overview.onclick();
  await n.folders.onclick();
  await n.world.onclick();
  await n.local.onclick();
  assert.equal(n.query.value, "草稿");
  assert.equal(n.scan.hidden, false);
  assert.equal(n.checked.textContent, "已停止 · 3/5");
  assert.equal(calls.filter(a => a.searchIn && a.nodeId).length, 2);
  assert.ok(!calls.some(a => a.query === "草稿"));
  await n.stop.onclick();
  assert.deepEqual([calls.at(-1).snapshotId, calls.at(-1).offset, calls.at(-1).query], ["scan", 3, "原词"]);
  finish(rows([]));
  await old;
  assert.ok(find(n.images, "tile-open"));
});

for (const world of [false, true]) {
  test("6.3 P2-02: a background refresh preserves a stopped " + (world ? "world" : "local") + " alternate", async t => {
    let release;
    const { nodes: n, calls, gallery } = setup(t, a => {
      if (!a.searchIn || a.view === "folders" || !!a.nodeId === world) {
        return rows(a.view === "folders" ? [thread] : [image]);
      }
      if (!a.offset) return rows([], { scanned: 7, totalCandidates: 12, nextOffset: 7, snapshotId: "held" });
      if (!release) return new Promise(resolve => { release = resolve; });
      return rows([image], { scanned: 12, totalCandidates: 12, scanComplete: true, snapshotId: "held" });
    });
    await gallery.refresh();
    await find(n.images, "tile-open").onclick();
    await type(n, "原词");
    if (world) await n.world.onclick();
    n.deep.checked = true;
    const old = n.deep.onchange();
    await tick();
    n.stop.onclick();
    release(rows([]));
    await old;
    n.query.value = "未提交";
    n.query.oninput();
    await (world ? n.local : n.world).onclick();
    const count = calls.length;
    await gallery.refresh(); // upload completion, NOT the top refresh button
    assert.ok(calls.length > count, "the active, non-stopped scope still refreshes");
    const before = calls.length;
    await (world ? n.world : n.local).onclick();
    assert.equal(calls.length, before, "do not start either half of a stopped mixed search");
    assert.equal(n.query.value, "未提交");
    assert.equal(n.checked.textContent, "已停止 · 7/12");
    assert.equal(n.stop.textContent, "继续检查");
    await n.stop.onclick();
    const resumed = calls.slice(before).find(a => a.view === "images");
    assert.deepEqual([resumed.query, resumed.offset, resumed.snapshotId], ["原词", 7, "held"]);
  });
}

test("scope-specific order survives widening, expired snapshots restart once, and keyboard/filter controls work on a narrow surface", async t => {
  const { nodes: n, calls, gallery } = setup(t, args => {
    if (args.snapshotId === "old") throw Object.assign(new Error(), { code: "SNAPSHOT_EXPIRED" });
    if (args.view === "folders") return rows(args.query ? [] : [thread]);
    return rows([image], { snapshotId: args.refresh ? "new" : "old", nextOffset: 1, total: 2 });
  });
  window.innerWidth = 384;
  await gallery.refresh();
  await find(n.images, "tile-open").onclick();
  document.dispatchEvent(Object.assign(new Event("keydown"), { key: "/" }));
  assert.equal(n.query.focused, true);
  await type(n, "稿");
  n["filter-toggle"].onclick();
  assert.equal(n.filters.hidden, false);
  n.noteStatus.value = "overview";
  await n.noteStatus.onchange();
  n.sortBy.value = "conversationActivity";
  await n.sortBy.onchange();
  assert.equal(calls.at(-1).sortBy, "conversationActivity");
  n.list.onclick();
  assert.equal(n.images.dataset.layout, "list");
  document.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
  assert.equal(n.filters.hidden, true);
  await n.world.onclick();
  assert.equal(calls.at(-2).sortBy, "lastSeenAt");
  assert.ok(calls.slice(-2).every(a => a.noteStatus === "overview" && !a.nodeId));
  await n.local.onclick();
  assert.equal(calls.at(-2).snapshotId, "old");
  assert.equal(calls.at(-1).snapshotId, undefined);
  assert.equal(calls.at(-1).refresh, true);
  assert.equal(calls.at(-1).sortBy, "conversationActivity");
  assert.equal(n.range.textContent, "1–1 / 2");
  await n.more.onclick();
  assert.equal(calls.at(-1).snapshotId, "new");
});

// Exercise the actual entry point and SDK. Delay responses independently of
// dispatch so each open samples the host at request time, not at release.
let session = 0;
async function mountApp(t, { aux = false, initial = "A", server = { version: "0.2.5" } } = {}) {
  let app, host = initial;
  const updates = [], reads = [], lists = [], cancelled = [];
  const samples = [], details = [], mismatches = [], snapshots = new Map();
  const barriers = { images: [], reveals: [], settings: [] };
  t.after(async () => {
    window.dispatchEvent(new Event("pagehide"));
    await app?.close();
  });
  const n = dom(t, () => barriers.dense);
  document.body.append(...Object.values(n));
  n.settings.showModal = () => { n.settings.open = true; };
  n.settings.close = () => { n.settings.open = false; };
  const ok = data => ({ content: [], structuredContent: { ok: true, data } });
  const transport = {
    async start() {}, async close() {},
    async send({ id, method, params }) {
      if (method === "notifications/cancelled") cancelled.push(params.requestId);
      if (id === undefined) return;
      let result;
      if (method === "ui/initialize") {
        result = { protocolVersion: params.protocolVersion, hostContext: { locale: "zh-CN" },
          hostInfo: { name: "mock", version: "1" }, hostCapabilities: { serverTools: {}, ...(aux && { updateModelContext: {} }) } };
      } else if (method === "ui/update-model-context") {
        updates.push({ host, params });
        result = {};
      } else if (params.name === "iris_app_open") {
        samples.push(host);
        result = ok(barriers.incompleteOpen ? {} : { conversationId: host, version: server.version,
          ...(server.settings && { capabilities: { settings: true }, vaultEpoch: server.settings.vaultEpoch,
            settingsRevision: server.settings.revision }) });
        barriers.incompleteOpen = false;
        if (barriers.failOpen) {
          barriers.failOpen = false;
          result = { content: [], isError: true };
        }
        if (barriers.holdOpen) {
          barriers.holdOpen = false;
          barriers.release = () => this.onmessage({ jsonrpc: "2.0", id, result });
          return;
        }
      } else if (params.name === "iris_app_settings") {
        const args = params.arguments;
        barriers.settings.push(args);
        if (server.error) result = { content: [], isError: true, structuredContent: { ok: false, error: { code: server.error } } };
        else if (args.action === "preview") {
          result = ok({ vaultDir: args.vaultDir + "-canonical", kind: "missing", needsCreate: true });
        } else {
          const prefs = server.settings;
          if (args.action === "update") {
            prefs.revision++;
            if (args.vaultDir) prefs.vaultEpoch++;
            for (const key of ["vaultDir", "locale", "hoverDwellMs"]) if (key in args) prefs[key] = args[key];
          }
          result = ok({ ...prefs, reloadRequired: !!args.vaultDir });
        }
      } else if (params.name === "iris_app_image" || params.name === "iris_app_reveal") {
        const pending = params.name === "iris_app_image" ? barriers.images : barriers.reveals;
        pending.push({ id, finish: () => this.onmessage({ jsonrpc: "2.0", id, result: ok({}) }) });
        return;
      } else if (params.name === "iris_app_detail") {
        details.push({ id, finish: () => this.onmessage({ jsonrpc: "2.0", id, result: ok(image) }) });
        return;
      } else if (params.name === "iris_app_list") {
        const args = params.arguments;
        lists.push({ host, ...args });
        if (args.query) {
          barriers.stale = { id, finish: () => this.onmessage({ jsonrpc: "2.0", id, result: ok(rows([image])) }) };
          return;
        }
        const snapshotId = args.snapshotId ?? "snapshot-" + lists.length;
        if (args.vaultEpoch !== server.settings?.vaultEpoch) {
          result = { content: [], isError: true, structuredContent: { ok: false, error: { code: "VAULT_CHANGED" } } };
        } else if (args.snapshotId && snapshots.get(snapshotId) !== host) {
          mismatches.push(snapshotId);
          result = { content: [], isError: true, structuredContent: { ok: false, error: { code: "Snapshot context mismatch" } } };
        } else {
          snapshots.set(snapshotId, host);
          const items = barriers.batch && args.groupBy ? Array.from({ length: 4 }, (_, i) => ({
            ...image, sha256: i ? String(i).repeat(64) : image.sha256,
          })) : barriers.dense && args.groupBy ? Array.from({ length: 48 }, (_, i) => ({
            ...image, format: "png", pixelOpsSupported: true, sha256: String(i).padStart(64, "0"),
          })) : args.scope === "conversation" ? [] : args.view === "images" ? [image]
            : args.nodeId === "p" ? [thread] : [project];
          result = ok(rows(items, { conversationScoped: args.scope === "conversation" && !!host, snapshotId,
            ...(!aux && { total: 2, nextOffset: args.offset ? null : 1 }) }));
        }
      } else if (params.name === "iris_app_consumption") {
        const items = params.arguments.items;
        reads.push({ host, items });
        result = { ...ok({ seq: 11, epoch: "epoch", consumed: items.map(() => null) }),
          _meta: { "antigravity.google/conversation_id": host, "agy-iris/vault": "v" } };
      } else result = { content: [], isError: true };
      queueMicrotask(() => this.onmessage({ jsonrpc: "2.0", id, result }));
    },
  };
  const connect = App.prototype.connect;
  t.mock.method(App.prototype, "connect", function() {
    app = this;
    return connect.call(this, transport);
  });
  await import("../app/app.mjs?session=" + ++session);
  await tick();
  return {
    n, lists, reads, updates, cancelled, samples, details, mismatches, barriers,
    hostLocale: locale => app.onhostcontextchanged({ locale }),
    change(id, event = "context") {
      host = id;
      if (event === "focus") window.dispatchEvent(new Event("focus"));
      else if (event === "visible") {
        document.hidden = false;
        document.dispatchEvent(new Event("visibilitychange"));
      } else if (event === "tool") app.ontoolresult({ content: [] });
      else app.onhostcontextchanged(event === "theme" ? { theme: "dark" } : {});
    },
  };
}

test("6.3 P2-01: stop wins over an earlier top refresh waiting for the same host on the same tab", async t => {
  const { n, lists, barriers, cancelled } = await mountApp(t);
  await n.overview.onclick();
  const pending = type(n, "during preflight");
  await tick();
  n.deep.checked = true;
  const scan = n.deep.onchange();
  await tick();
  const before = lists.length, held = barriers.stale;
  barriers.holdOpen = true;
  const refresh = n.refresh.onclick();
  await tick();
  n.stop.onclick();
  await Promise.all([pending, scan]);
  assert.ok(cancelled.includes(held.id));
  barriers.release();
  await tick();
  assert.equal(lists.length, before, "the delayed force-refresh must not start a new scan");
  await refresh;
  assert.equal(n.refresh.disabled, false);
  assert.equal(n.stop.textContent, "继续检查");
  const resume = n.stop.onclick();
  await tick();
  assert.equal(lists.length, before + 1);
  barriers.stale.finish();
  await resume;
});

test("a delayed preflight cannot refresh a different tab or restart its stopped scan", async t => {
  const { n, lists, barriers } = await mountApp(t);
  await n.overview.onclick();
  const pending = type(n, "abc");
  await tick();
  n.deep.checked = true;
  const scan = n.deep.onchange();
  await tick();
  n.stop.onclick();
  await Promise.all([pending, scan]);
  await n.folders.onclick();
  barriers.holdOpen = true;
  const refresh = n.refresh.onclick();
  await tick();
  const before = lists.length;
  await n.overview.onclick();
  barriers.release();
  await refresh;
  assert.equal(lists.length, before);
  assert.equal(n.stop.textContent, "继续检查");
});

const albumTiles = n => n.images.children.filter(el => el.className === "tile");
const revealTile = tile => find(tile, "tile-actions").children.at(-1).onclick();

// Use the real event routes, not a direct invocation of the common handler.
const hostSignals = ["context", "focus", "visible", "tool"];
function hostMatrix(title, run) {
  for (const source of hostSignals) {
    test(title + " [P1-R04: " + source + "]", t => run(t, source));
  }
}

hostMatrix("6.3 P1-R03: a settled failed B check cannot leave B's second image in A's next edit", async (t, source) => {
  const { n, barriers, change, samples, updates, lists } = await mountApp(t, { aux: true });
  barriers.batch = true;
  barriers.failOpen = true;
  change("B", source);
  await tick(); // no held requests: the failure is already settled
  const afterFailure = { samples: [...samples], lists: lists.length, home: n.home.hidden };
  await n.overview.onclick();
  await find(albumTiles(n)[1], "tile-open").onclick();
  change("A");
  await tick();
  await n.overview.onclick();
  await find(albumTiles(n)[2], "tile-open").onclick();
  const a = updates.filter(update => update.host === "A");
  assert.deepEqual(a.map(update => update.params.content.length), [1]);
  assert.ok(a[0].params.content[0].text.includes("2".repeat(64)), "only the third image belongs to A");
  assert.deepEqual(afterFailure, { samples: ["A", "B"], lists: 1, home: true });
  assert.deepEqual(updates.map(update => update.host), ["B", "A"], "only a confirmed B can receive the first edit");
});

for (const clear of [false, true]) {
  hostMatrix("6.3 P1-R03: after B fails first, four saturated slots cannot redirect a " +
    (clear ? "clear" : "selection") + " to A", async (t, source) => {
    const { n, barriers, change, samples, updates, mismatches } = await mountApp(t, { aux: true });
    barriers.batch = true;
    if (clear) {
      await n.overview.onclick();
      await find(albumTiles(n)[0], "tile-open").onclick();
      assert.equal(n.capture.dataset.queued, "true");
    }
    const clearButton = find(n.capture, "capture-heading").children.find(child => child.title === "清空队列");
    barriers.failOpen = true;
    change("B", source);
    await tick();
    const detached = n.capture.dataset.queued;
    await n.overview.onclick();
    const tiles = albumTiles(n);
    const reveals = tiles.map(revealTile);
    await tick();
    assert.equal(barriers.reveals.length, 4);
    const before = samples.length;
    const edit = clear ? clearButton.onclick() : find(tiles[1], "tile-open").onclick();
    await tick();
    change("A");
    assert.equal(samples.length, before, "both preflights are behind four occupied slots");
    barriers.reveals.forEach(job => job.finish());
    await Promise.all([edit, ...reveals]);
    await tick();
    assert.deepEqual(updates.map(u => [u.host, u.params.content.length]), clear ? [["A", 1]] : []);
    assert.equal(detached, "false", "never expose the old A draft during a failed B check");
    assert.equal(n.capture.dataset.queued, String(clear));
    await n.overview.onclick();
    assert.equal(find(albumTiles(n)[0], "tile-open").attributes["aria-pressed"], String(clear));
    assert.equal(find(albumTiles(n)[1], "tile-open").attributes["aria-pressed"], "false");
    assert.deepEqual(mismatches, []);
    if (clear) {
      // Even previously bound controls must reject edits *before* any
      // navigation or new host notification can recover the identity.
      const remove = find(n.capture, "queue-remove");
      barriers.failOpen = true;
      change("B", source);
      await tick();
      const failedAt = samples.length;
      assert.equal(await remove.onclick(), "changed");
      assert.equal(await clearButton.onclick(), "changed");
      assert.equal(samples.length, failedAt);
      change("A");
      await tick();
      assert.equal(n.capture.dataset.queued, "true");
      assert.deepEqual(updates.map(u => [u.host, u.params.content.length]), [["A", 1]]);
    }
  });
}

hostMatrix("6.3 P1-R03: first-page requests wait for recovery; neither B cursor is reused after returning to A", async (t, source) => {
  const { n, barriers, change, lists, samples, mismatches } = await mountApp(t, { aux: true });
  await n.overview.onclick();
  barriers.failOpen = true;
  change("B", source);
  await tick();
  barriers.holdOpen = true;
  const album = n.overview.onclick();
  await tick();
  const whileWaiting = { lists: lists.length, samples: [...samples] };
  barriers.holdOpen = false;
  barriers.release?.();
  await album;
  change("A");
  await tick();
  await n.folders.onclick();
  await n.overview.onclick();
  assert.deepEqual(mismatches, [], "A must never receive B's snapshot-3");
  assert.deepEqual(whileWaiting, { lists: 2, samples: ["A", "B", "B"] });
  assert.deepEqual(lists.slice(2).map(a => [a.host, a.scope, a.snapshotId]), [
    ["B", "all", undefined], ["A", "conversation", undefined], ["A", "all", undefined],
  ]);

  // Neither a second transport failure nor an ACK missing the identity
  // field may unlock the first page. A confirmed null is distinct.
  const count = lists.length, checks = samples.length;
  barriers.failOpen = true;
  change("B", source);
  await tick();
  barriers.failOpen = true;
  await n.overview.onclick();
  barriers.incompleteOpen = true;
  await n.folders.onclick();
  assert.equal(samples.length, checks + 3, "one check per action; no retry loop");
  assert.equal(lists.length, count);
  assert.ok(n.home.hidden && !n.empty.hidden);
  change(null);
  await tick();
  assert.equal(lists.length, count + 1);
  assert.equal(lists.at(-1).host, null);
  assert.equal(n.empty.children[1].textContent, "尚未关联对话");
});

hostMatrix("an in-flight B holds the click until the newer context A and late B both succeed", async (t, source) => {
  const { n, barriers, change, samples, updates, mismatches } = await mountApp(t, { aux: true });
  barriers.batch = true;
  await n.overview.onclick();
  barriers.holdOpen = true;
  change("B", source);
  await tick();
  assert.deepEqual(samples, ["A", "B"]);
  const edit = find(albumTiles(n)[1], "tile-open").onclick();
  const during = n.capture.dataset.queued;
  change("A", "context");
  await tick();
  const beforeRelease = [n.capture.dataset.queued, updates.length, ...samples];
  barriers.release();
  await edit;
  await tick();
  assert.equal(during, "false", "no optimistic edit to A while the first sample is outstanding");
  assert.deepEqual(beforeRelease, ["false", 0, "A", "B", "A"]);
  assert.equal(n.folders.attributes["aria-pressed"], "true");
  assert.equal(n.capture.dataset.queued, "false");
  assert.deepEqual(updates, []);
  await n.overview.onclick();
  await find(albumTiles(n)[2], "tile-open").onclick();
  assert.deepEqual(updates.map(u => [u.host, u.params.content.length]), [["A", 1]]);
  assert.ok(updates[0].params.content[0].text.includes("2".repeat(64)));
  assert.deepEqual(mismatches, []);
});

hostMatrix("a single same-ID check delays but preserves the edit, navigation and cursors", async (t, source) => {
  const { n, barriers, change, lists, samples, updates } = await mountApp(t, { aux: true });
  await n.up.onclick();
  await n.overview.onclick();
  barriers.holdOpen = true;
  change("A", source);
  const edit = find(n.images, "tile-open").onclick();
  await tick();
  const during = [n.capture.dataset.queued, updates.length, samples.length];
  barriers.release();
  await edit;
  assert.deepEqual(during, ["false", 0, 2]);
  assert.deepEqual(updates.map(u => [u.host, u.params.content.length]), [["A", 1]]);
  assert.equal(samples.length, 3, "the internal send preflight ran once and did not wait on itself");
  assert.equal(n.overview.attributes["aria-pressed"], "true");
  assert.equal(lists.length, 3);
  await n.folders.onclick();
  assert.equal(n.back.disabled, false);
  assert.equal(lists.at(-1).snapshotId, "snapshot-2");
  await n.overview.onclick();
  assert.equal(lists.at(-1).snapshotId, "snapshot-3");
});

// Under full saturation, both notifications can sample A. Exercise every
// ordered pair so a missed signal on either side of the gap is observable.
for (const last of hostSignals) {
  for (const clear of [false, true]) {
    hostMatrix("four slots: " + (clear ? "clear" : "add") + " during B before " + last + "(A)", async (t, first) => {
      const { n, barriers, change, lists, samples, updates } = await mountApp(t, { aux: true });
      barriers.batch = true;
      await n.up.onclick();
      await n.overview.onclick();
      const tiles = albumTiles(n);
      if (clear) await find(tiles[0], "tile-open").onclick();
      const control = clear ? find(n.capture, "capture-heading").children.find(b => b.title === "清空队列")
        : find(tiles[1], "tile-open");
      const reveals = tiles.map(revealTile);
      await tick();
      assert.equal(barriers.reveals.length, 4);
      const before = samples.length;
      change("B", first);
      const edit = control.onclick();
      await tick();
      const during = n.capture.dataset.queued;
      change("A", last);
      assert.equal(samples.length, before, "no extra slot");
      barriers.reveals.forEach(job => job.finish());
      await Promise.all([edit, ...reveals]);
      await tick();
      assert.equal(during, String(clear));
      assert.deepEqual(samples.slice(before), ["A", "A"]);
      assert.deepEqual(updates.map(u => [u.host, u.params.content.length]), clear ? [["A", 1]] : []);
      assert.equal(n.capture.dataset.queued, String(clear));
      assert.ok(n.back.disabled && n.forward.disabled);
      assert.equal(pathText(n), "资料库›当前对话");
      assert.equal(lists.at(-1).scope, "conversation");
      assert.equal(lists.at(-1).snapshotId, undefined);
      await n.overview.onclick();
      assert.equal(lists.at(-1).snapshotId, undefined);
      assert.equal(find(albumTiles(n)[0], "tile-open").attributes["aria-pressed"], String(clear));
    });
  }
}

test("6.3 P1-R01: a late B still fences the draft and both B cursors after a queued theme rebind", async t => {
  const { n, lists, samples, updates, barriers, change, mismatches } = await mountApp(t, { aux: true });
  barriers.batch = true;
  await n.overview.onclick();
  const reveals = albumTiles(n).map(revealTile);
  await tick();
  assert.equal(barriers.reveals.length, 4);

  // Sample #2 was queued on A. Let it start, then queue #3 on B while
  // #2 is still outstanding. Applying #2 invalidates the original epoch.
  barriers.holdOpen = true;
  change("A", "theme");
  assert.deepEqual(samples, ["A"]);
  barriers.reveals[0].finish();
  await tick();
  const releaseTheme = barriers.release;
  assert.deepEqual(samples, ["A", "A"]);
  barriers.holdOpen = true;
  change("B");
  await tick();
  assert.deepEqual(samples, ["A", "A"]);
  releaseTheme();
  await tick();
  assert.deepEqual(samples, ["A", "A", "B"]);
  assert.equal(n.folders.attributes["aria-pressed"], "true");
  barriers.reveals[1].finish();
  await tick();
  await n.overview.onclick();
  assert.deepEqual(lists.map(a => [a.host, a.scope]), [
    ["A", "conversation"], ["A", "all"], ["B", "conversation"], ["B", "all"],
  ]);
  const click = find(n.images, "tile-open").onclick();
  await tick();
  change("A"); // #4 succeeds before #3. It does not prove continuity.
  await tick();
  assert.deepEqual(samples, ["A", "A", "B", "A"]);
  assert.equal(n.capture.dataset.queued, "false");
  const returning = n.folders.onclick(); // waiting to reuse B's snapshot-3
  await tick();
  assert.equal(lists.length, 4);
  barriers.release();
  barriers.reveals.slice(2).forEach(job => job.finish());
  await Promise.all([click, returning, ...reveals]);
  await tick();
  await n.overview.onclick(); // B's album snapshot must also be gone
  assert.deepEqual(updates, []);
  assert.equal(n.capture.dataset.queued, "false");
  assert.deepEqual(mismatches, []);
  assert.deepEqual(lists.slice(4).map(a => [a.host, a.scope, a.snapshotId]), [
    ["A", "conversation", undefined], ["A", "all", undefined],
  ]);
  change("A", "theme");
  await tick();
  assert.equal(n.overview.attributes["aria-pressed"], "true", "late B never became the destination");
  assert.equal(lists.length, 6, "a single same-ID theme does not reset the new album");
});

test("6.3 P1-R02: failure of a directly dispatched B cannot be masked by a later A success", async t => {
  const { n, lists, samples, updates, barriers, change } = await mountApp(t, { aux: true });
  barriers.batch = true;
  for (const occupied of [0, 3]) {
    await n.overview.onclick();
    const tiles = albumTiles(n);
    const reveals = tiles.slice(0, occupied).map(revealTile);
    await tick();
    assert.equal(barriers.reveals.length, occupied);
    const before = lists.length;
    barriers.holdOpen = barriers.failOpen = true;
    change("B");
    await tick();
    assert.equal(samples.at(-1), "B", "B dispatched before releasing any slot");
    const click = find(tiles[3], "tile-open").onclick();
    await tick();
    change("A");
    if (occupied) barriers.reveals[0].finish();
    await tick();
    assert.deepEqual(samples.slice(-2), ["B", "A"]);
    assert.equal(n.capture.dataset.queued, "false", "B is still unconfirmed");
    barriers.release(); // the older, directly dispatched B fails last
    barriers.reveals.slice(1).forEach(job => job.finish());
    await Promise.all([click, ...reveals]);
    await tick();
    assert.deepEqual(updates, [], "wrong delivery with " + occupied + " occupied slots");
    assert.equal(n.capture.dataset.queued, "false");
    assert.equal(n.folders.attributes["aria-pressed"], "true");
    assert.deepEqual(lists.slice(before).map(a => [a.host, a.scope, a.snapshotId]), [["A", "conversation", undefined]]);
    await n.overview.onclick();
    assert.equal(lists.at(-1).snapshotId, undefined);
  }
});

test("6.3 P2-R01: clear between two unsampled switches preserves A's local and delivered item", async t => {
  const { n, samples, updates, barriers, change } = await mountApp(t, { aux: true });
  barriers.batch = true;
  await n.overview.onclick();
  const tiles = albumTiles(n);
  await find(tiles[0], "tile-open").onclick();
  assert.equal(n.capture.dataset.queued, "true");
  const clear = find(n.capture, "capture-heading").children.find(child => child.title === "清空队列");
  const reveals = tiles.map(revealTile);
  await tick();
  assert.equal(barriers.reveals.length, 4);
  const before = samples.length;
  change("B");
  const clearing = clear.onclick();
  await tick();
  const during = n.capture.dataset.queued;
  change("A");
  assert.equal(samples.length, before);
  barriers.reveals.forEach(job => job.finish());
  await Promise.all([clearing, ...reveals]);
  await tick();
  assert.equal(during, "true", "no local deletion while confirmation is pending");
  assert.deepEqual(updates.map(u => [u.host, u.params.content.length]), [["A", 1]]);
  assert.equal(n.capture.dataset.queued, "true");
  await n.overview.onclick();
  assert.equal(find(n.images, "tile-open").attributes["aria-pressed"], "true");
  // Waiting on a normal theme update must postpone a clear, not drop it.
  barriers.holdOpen = true;
  change("A", "theme");
  const confirmed = clear.onclick();
  await tick();
  assert.equal(n.capture.dataset.queued, "true");
  barriers.release();
  await confirmed;
  assert.equal(n.capture.dataset.queued, "false");
  assert.deepEqual(updates.map(u => [u.host, u.params.content.length]), [["A", 1], ["A", 0]]);
});

test("6.3 P1-01: both opens miss B under full saturation; a click in B cannot be delivered or retained in A", async t => {
  const { n, lists, samples, updates, barriers, change } = await mountApp(t, { aux: true });
  await n.up.onclick();
  await find(n.images, "tile-open").onclick();
  await n.back.onclick();
  assert.ok(!n.back.disabled && !n.forward.disabled);
  barriers.dense = true;
  await n.overview.onclick();
  const tiles = albumTiles(n);
  const reveal = revealTile(tiles[0]);
  await tick();
  assert.deepEqual([barriers.images.length, barriers.reveals.length], [3, 1]);
  change("B");
  const clicked = find(tiles[1], "tile-open").onclick();
  await tick();
  assert.deepEqual(samples, ["A"]);
  barriers.dense = false;
  change("A");
  barriers.reveals[0].finish();
  await reveal;
  await tick();
  assert.ok(samples.length >= 3 && samples.every(s => s === "A"), "B was never sampled");
  assert.deepEqual(updates, []);
  assert.equal(n.capture.dataset.queued, "false", "do not keep a B edit in the A draft");
  await clicked;
  assert.equal(pathText(n), "资料库›当前对话");
  assert.ok(n.back.disabled && n.forward.disabled);
  assert.equal(lists.at(-1).scope, "conversation");
  assert.equal(lists.at(-1).snapshotId, undefined);
  await n.overview.onclick();
  assert.equal(lists.at(-1).snapshotId, undefined);
  await find(n.images, "tile-open").onclick();
  assert.deepEqual(updates.map(u => [u.host, u.params.content.length]), [["A", 1]]);
  assert.ok(updates[0].params.content[0].text.includes(image.sha256));
});

for (const overlap of [false, true]) {
  test("6.3 P1-01: reselect during a queued context check " +
    (overlap ? "is invalid even when the missed B sample fails" : "survives a single same-ID theme change"), async t => {
    const { n, lists, samples, updates, barriers, change } = await mountApp(t, { aux: true });
    await n.up.onclick();
    barriers.batch = true;
    await n.overview.onclick();
    const tiles = albumTiles(n);
    const toggle = find(tiles[0], "tile-open");
    await toggle.onclick();
    await toggle.onclick();
    assert.deepEqual(updates.map(u => u.params.content.length), [1, 0]);
    const before = samples.length, pageCount = lists.length;
    const reveals = tiles.map(revealTile);
    await tick();
    assert.equal(barriers.reveals.length, 4);
    barriers.failOpen = overlap;
    change(overlap ? "B" : "A", overlap ? "context" : "theme");
    const reselect = toggle.onclick();
    await tick();
    assert.equal(samples.length, before);
    assert.equal(n.capture.dataset.queued, "false");
    // A tool result is also an identity signal: in the single-theme
    // control it must arrive only after the theme check has completed.
    if (overlap) change("A");
    barriers.reveals.forEach(job => job.finish());
    await Promise.all([...reveals, reselect]);
    if (!overlap) change("A", "tool");
    await tick();
    assert.deepEqual(updates.map(u => u.params.content.length), overlap ? [1, 0] : [1, 0, 1]);
    assert.equal(n.capture.dataset.queued, String(!overlap));
    assert.equal(n.overview.attributes["aria-pressed"], String(!overlap));
    assert.equal(n.back.disabled, overlap);
    assert.equal(lists.length, pageCount + Number(overlap));
    if (!overlap) assert.equal(document.documentElement.dataset.theme, "dark");
  });
}

test("6.3 P1-01: an unsampled switch invalidates a queued detail and its return target", async t => {
  const { n, lists, samples, details, barriers, change } = await mountApp(t);
  barriers.batch = true;
  await n.overview.onclick();
  const tiles = albumTiles(n);
  const reveals = tiles.slice(0, 4).map(revealTile);
  await tick();
  assert.equal(barriers.reveals.length, 4);
  const pending = find(tiles[0], "tile-open").onclick();
  await tick();
  assert.equal(n.viewer.hidden, false);
  change("B");
  change("A");
  barriers.reveals[0].finish();
  await tick();
  assert.equal(n.viewer.hidden, true);
  assert.deepEqual(samples, ["A", "A", "A"]);
  assert.equal(details.length, 0);
  n.viewer.mutated();
  barriers.reveals.slice(1).forEach(job => job.finish());
  await Promise.all([...reveals, pending]);
  assert.equal(lists.at(-1).view, "folders");
  assert.equal(n.folders.attributes["aria-pressed"], "true");
});

for (const next of ["A", "B"]) {
  hostMatrix("6.3 P1-02: queued snapshot-1 cannot overtake an in-flight open(" + next + ") after four reveals", async (t, source) => {
    const { n, lists, samples, mismatches, barriers, change } = await mountApp(t);
    barriers.batch = true;
    await n.overview.onclick();
    const reveals = albumTiles(n).slice(0, 4).map(revealTile);
    await tick();
    assert.equal(barriers.reveals.length, 4);
    const folders = n.folders.onclick();
    await tick();
    assert.equal(lists.length, 2);
    barriers.holdOpen = true;
    change(next, source);
    assert.deepEqual(samples, ["A"]);
    barriers.reveals[0].finish();
    await tick();
    assert.deepEqual(samples, ["A", next]);
    barriers.reveals[1].finish();
    await tick();
    assert.equal(lists.length, 2, "no dispatch while identity is pending, even with capacity");
    assert.equal(n.empty.hidden, true);
    barriers.release();
    await folders;
    await tick();
    assert.deepEqual(mismatches, []);
    assert.deepEqual(lists.slice(2).map(a => [a.host, a.snapshotId]), [[next, next === "A" ? "snapshot-1" : undefined]]);
    barriers.reveals.slice(2).forEach(job => job.finish());
    await Promise.all(reveals);
  });
}

for (const aux of [false, true]) {
  test("P2-R02: a saturated album samples B before a queued normal read, and late B invalidates A in " +
    (aux ? "aux" : "global"), async t => {
    const { n, change, lists, samples, barriers, cancelled } = await mountApp(t, { aux });
    if (aux) await n.up.onclick();
    await find(n.images, "tile-open").onclick();
    await n.back.onclick();
    assert.equal(n.forward.disabled, false);
    barriers.dense = true;
    await n.overview.onclick();
    await tick();
    assert.equal(barriers.images.length, 3, "48 visible images must leave one slot");
    const tiles = n.images.children.filter(el => el.className === "tile");
    const reveal = i => find(tiles[i], "tile-actions").children.at(-1).onclick();
    const one = reveal(0), two = reveal(1);
    await tick();
    assert.equal(barriers.reveals.length, 1);
    barriers.holdOpen = true;
    change("B");
    await tick();
    assert.deepEqual(samples, ["A"], "no fifth slot");
    barriers.reveals[0].finish();
    await one;
    await tick();
    assert.deepEqual(samples, ["A", "B"]);
    assert.equal(barriers.reveals.length, 1, "identity wins the fourth slot");
    change("A");
    barriers.images[0].finish();
    await tick();
    assert.deepEqual(samples, ["A", "B", "A"]);
    const old = lists.length;
    assert.equal(n.overview.attributes["aria-pressed"], "true");
    barriers.dense = false;
    barriers.release();
    await tick();
    assert.equal(n.folders.attributes["aria-pressed"], "true");
    assert.ok(n.back.disabled && n.forward.disabled);
    assert.equal(pathText(n), aux ? "资料库›当前对话" : "资料库");
    assert.ok(barriers.images.slice(1).every(({ id }) => cancelled.includes(id)));
    assert.equal(barriers.reveals.length, 2);
    barriers.reveals[1].finish();
    await two;
    await n.overview.onclick();
    assert.equal(lists.at(-1).snapshotId, undefined);
    assert.equal(lists.at(-1).host, "A");
    assert.equal(lists.length, old + 2, "a new root and a new overview snapshot");
    assert.ok(lists.every(a => a.host === "A"), "stale B is evidence, not a new destination");
  });
}

test("aux history never redirects selection or watermark; a genuine A → B → A resets the explorer and cancels the older list", async t => {
  const { n, lists, updates, reads, cancelled, change, barriers } = await mountApp(t, { aux: true });
  assert.equal(lists.at(-1).scope, "conversation");
  await n.up.onclick();
  const folder = find(n.images, "tile-open");
  assert.equal(folder.attributes["aria-pressed"], undefined);
  await folder.onclick();
  await find(n.images, "tile-open").onclick();
  assert.equal(n["send-hint"], undefined);
  assert.deepEqual(lists.slice(-3).map(req => req.nodeId), [undefined, "p", "pc"]);
  assert.ok(lists.every(req => !Object.hasOwn(req, "conversationId")));
  assert.deepEqual([updates.length, reads.length], [0, 0]);
  const card = find(n.images, "tile-open");
  await card.onclick();
  assert.equal(card.attributes["aria-pressed"], "true");
  assert.equal(updates.length, 1);
  assert.equal(updates[0].host, "A");
  assert.ok(updates[0].params.content[0].text.includes(image.sha256));
  assert.deepEqual(reads, [{ host: "A", items: [] }]);
  const old = type(n, "delayed");
  await tick();
  const { stale } = barriers;
  change("B", "focus");
  await tick();
  assert.deepEqual(cancelled, [stale.id]);
  change("A", "focus");
  await tick();
  stale.finish();
  await old;
  assert.deepEqual(lists.slice(-2).map(a => [a.host, a.scope, a.nodeId]), [
    ["B", "conversation", undefined], ["A", "conversation", undefined],
  ]);
  assert.equal(n.query.value, "");
  assert.equal(n.back.disabled, true);
  assert.equal(n.images.children.length, 0);
  assert.equal(n.folders.attributes["aria-pressed"], "true");
  assert.equal(n.home.disabled, true);
  assert.ok(reads.every(read => read.host === "A"));
  assert.equal(updates.length, 1, "host switches must not replay the draft");
});

test("P1-01: global gates a concurrent page turn on host identity and only sends B's snapshot", async t => {
  const { n, change, lists, barriers, mismatches, samples } = await mountApp(t);
  assert.deepEqual(samples, ["A"]);
  await n.overview.onclick();
  assert.equal(n.back.disabled, true, "switching tabs is not navigation");
  barriers.holdOpen = true;
  change("B");
  const pending = n.more.onclick();
  await tick();
  assert.equal(lists.length, 2, "no A cursor sent while awaiting B");
  barriers.release();
  await pending;
  await tick();
  assert.equal(n.back.disabled, true);
  assert.equal(n.folders.attributes["aria-pressed"], "true");
  assert.equal(lists.at(-1).view, "folders");
  assert.equal(lists.at(-1).snapshotId, undefined);
  await n.more.onclick();
  assert.equal(lists.at(-1).host, "B");
  assert.equal(lists.at(-1).snapshotId, "snapshot-3");
  assert.equal(n.range.textContent, "2–2 / 2");
  assert.deepEqual(mismatches, []);
});

test("P1-01: global A → B → A invalidates pending detail, late responses and queued return frames", async t => {
  const { n, change, lists, details, cancelled } = await mountApp(t);
  await n.overview.onclick();
  const frames = [];
  t.mock.method(globalThis, "requestAnimationFrame", fn => frames.push(fn));
  const pane = n["gallery-scroll"];
  pane.scrollTop = 473;
  document.activeElement = n.order;
  const button = find(n.images, "tile-open");
  const first = button.onclick();
  await tick();
  document.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
  n.viewer.mutated();
  await first;
  assert.ok(frames.length, "detail return has not painted yet");
  const second = button.onclick();
  await tick();
  assert.equal(n.viewer.hidden, false);
  change("B");
  await tick();
  assert.equal(n.viewer.hidden, true);
  n.viewer.mutated();
  change("A", "tool");
  await tick();
  assert.deepEqual(cancelled, details.map(row => row.id));
  for (const row of details) row.finish();
  await second;
  frames.reverse().forEach(fn => fn());
  assert.deepEqual(lists.slice(-2).map(a => [a.host, a.view, a.offset]), [["B", "folders", 0], ["A", "folders", 0]]);
  assert.equal(n.viewer.children.length, 0);
  assert.equal(n.order.focused, undefined);
  assert.equal(pane.scrollTop, 0);
  assert.equal(n.back.disabled, true);
});

test("P1-01: global with no conversation rechecks signals without reloading or losing its cursor", async t => {
  const { n, samples, lists, change } = await mountApp(t, { initial: null });
  await n.overview.onclick();
  document.hidden = true;
  document.dispatchEvent(new Event("visibilitychange"));
  for (const event of ["context", "tool", "visible", "focus"]) change(null, event);
  await tick();
  assert.equal(samples.length, 5);
  assert.equal(lists.length, 2);
  await n.more.onclick();
  assert.equal(lists.at(-1).snapshotId, "snapshot-2");
  assert.equal(n.overview.attributes["aria-pressed"], "true");
  change("B", "visible");
  await tick();
  assert.equal(n.folders.attributes["aria-pressed"], "true");
});

test("P2-01: a delayed A open cannot serialize away B or roll back a later identity", async t => {
  const { n, change, barriers, lists, samples } = await mountApp(t);
  await n.overview.onclick();
  barriers.holdOpen = true;
  change("A", "focus");
  await tick();
  change("B");
  await tick();
  assert.deepEqual(samples, ["A", "A", "B"]);
  assert.equal(lists.at(-1).host, "B");
  assert.equal(n.back.disabled, true);
  change("A");
  await tick();
  assert.equal(lists.at(-1).host, "A");
  change("C");
  await tick();
  await n.overview.onclick();
  barriers.release();
  await tick();
  change("C");
  await tick();
  assert.equal(n.overview.attributes["aria-pressed"], "true");
  assert.deepEqual(lists.map(a => a.host), ["A", "A", "B", "A", "C", "C"]);
});

for (const aux of [false, true]) {
  test("P2-01: late B after newer A fences old navigation and delivery in " + (aux ? "aux" : "global"), async t => {
    const { n, change, barriers, samples, lists, updates } = await mountApp(t, { aux });
    await n.overview.onclick();
    barriers.holdOpen = true;
    change("B");
    change("A");
    await tick();
    assert.deepEqual(samples, ["A", "B", "A"]);
    const action = find(n.images, "tile-open").onclick();
    await tick();
    assert.equal(updates.length, 0);
    barriers.release();
    await tick();
    assert.equal(n.viewer.hidden, true);
    assert.equal(n.back.disabled, true);
    assert.equal(lists.at(-1).host, "A");
    assert.equal(n.folders.attributes["aria-pressed"], "true");
    assert.equal(n.home.hidden, !aux);
    await action;
    assert.equal(updates.length, 0);
    change("A");
    await tick();
    assert.equal(lists.length, 3, "the late B never becomes the current identity");
  });
}
