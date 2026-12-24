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

function dom(t) {
  function element() {
    return {
      children: [], classList: { toggle() {}, add() {} }, value: "", attributes: {}, dataset: {}, style: {},
      setAttribute(key, value) { this.attributes[key] = value; },
      removeAttribute(key) { delete this.attributes[key]; },
      append(...children) { this.children.push(...children); },
      prepend(...children) { this.children.unshift(...children); },
      replaceChildren(...children) { this.children = children; },
      focus() { this.focused = true; }, scrollIntoView() {}, remove() {},
    };
  }
  const html = readFileSync(new URL("../app/index.html", import.meta.url), "utf8");
  const nodes = Object.fromEntries(Array.from(html.matchAll(/\bid="([^"]+)"/g), m => [m[1], element()]));
  const doc = Object.assign(new EventTarget(), {
    createElement: element, createElementNS: element, querySelectorAll: () => [], querySelector: () => null,
    matches: () => false,
    getElementById: id => nodes[id], body: element(), documentElement: element(),
  });
  const win = Object.assign(new EventTarget(), { scrollY: 0, scrollTo(x, y) { this.scrollY = y; } });
  class Observer { observe() {} disconnect() {} }
  const globals = { window: win, document: doc, ResizeObserver: Observer, MutationObserver: Observer,
    IntersectionObserver: Observer, IRIS_APP_VERSION: "0.2.3" };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  return nodes;
}

function setup(t, reply) {
  let gallery;
  t.after(() => gallery?.destroy());
  const nodes = dom(t), calls = [];
  gallery = createGallery({ aux: false, call(name, args, signal) {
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

test("folders: root groups, per-view sorting, path parent vs history, independent mixed-search cursors", async t => {
  const { nodes: n, calls, gallery } = setup(t, args => {
    if (args.view === "images") return rows([image], {
      breadcrumbs: args.nodeId === "pc" ? [root, project, thread] : [root, project],
      conversationTotal: args.nodeId === "pc" ? 6 : null, conversationNodeId: "c",
      snapshotId: "i", nextOffset: args.offset ? null : 1, total: 2,
    });
    if (args.nodeId === "p") return rows([thread], { snapshotId: "f", breadcrumbs: [root, project] });
    return rows([project, thread, unlinked], { breadcrumbs: [root], unresolvedCount: 1 });
  });
  await gallery.refresh();
  assert.equal(calls[0].view, "folders");
  assert.equal(calls[0].limit, 24);
  assert.equal(n.conversation.hidden, true);
  assert.equal(n.unresolved.hidden, false);
  assert.deepEqual(n.images.children.filter(el => el.className === "group").map(el => el.textContent),
    ["项目", "对话", "未关联对话"]);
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
  assert.equal(n.page.textContent, "第 2 页");
  window.scrollY = 435;
  await find(n.images, "tile-open").onclick();
  assert.equal(calls.at(-1).nodeId, "pc");
  assert.equal(n.query.value, "");
  assert.equal(n["all-in-thread"].textContent, "查看此对话全部 6 张 →");
  assert.ok(n.sortBy.children.some(o => o.value === "conversationActivity"));
  await n.back.onclick();
  assert.deepEqual(calls.slice(-2).map(a => [a.view, a.snapshotId, a.offset]), [["images", "i", 1], ["folders", "f", 0]]);
  assert.equal(n.page.textContent, "第 2 页");
  assert.equal(n.tag.value, "插画");
  assert.equal(n.sortBy.value, "bytes");
  assert.equal(n.query.value, "样稿");
  assert.equal(window.scrollY, 435);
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
    return args.offset ? rows([second, thread, unlinked]) : rows([project], { nextOffset: 1 });
  });
  const rendered = () => n.images.children.map(child => child.className === "group" ?
    child.textContent : find(child, "tile-title").textContent);
  await gallery.refresh();
  assert.deepEqual(rendered(), ["项目", "品牌"]);
  await n.more.onclick();
  assert.deepEqual(rendered(), ["项目", "二", "对话", "样稿", "未关联对话", "未关联"]);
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
  await n.all.onclick();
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
  assert.equal(n.page.textContent, "第 2 页");
  assert.equal(n.count.textContent, "2");
  visibility(true);
  visibility(false);
  gallery.setHidden(true);
  gallery.setHidden(false);
  assert.equal(calls.length, before + 1, "no refetch after a completed page");
  await n.previous.onclick();
  assert.equal(calls.at(-1).offset, 0);
  assert.equal(n.page.textContent, "第 1 页");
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
  assert.equal(n.count.textContent, "1");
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
  await gallery.refresh(true);
  await n.world.onclick();
  await n.local.onclick();
  await n.all.onclick();
  await n.back.onclick();
  assert.equal(n.query.value, "仅草稿");
  assert.ok(calls.slice(start).filter(a => a.query).every(a => a.query === "已提交"));
  await n.query.onkeydown({ key: "Enter" });
  assert.equal(calls.at(-1).query, "仅草稿");
  assert.equal(calls.at(-1).searchIn, "all");
  n.query.value = "另一个词";
  n.query.oninput();
  await n["run-search"].onclick();
  assert.equal(calls.at(-1).query, "另一个词");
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
  window.scrollY = 150;
  await n.world.onclick();
  assert.equal(n.query.value, "详情");
  window.scrollY = 0;
  await n.local.onclick();
  assert.equal(window.scrollY, 150);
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
  const { nodes: n, calls } = setup(t, args => {
    if (!args.searchIn) return rows([]);
    if (!args.offset) return rows([], { scanned: 2, totalCandidates: 4, nextOffset: 2, snapshotId: "s" });
    if (!finish) return new Promise(resolve => { finish = resolve; });
    return rows([image], { scanned: 4, totalCandidates: 4, scanComplete: true, snapshotId: "s" });
  });
  await n.all.onclick();
  await type(n, "abc");
  n.deep.checked = true;
  const old = n.deep.onchange();
  await tick();
  assert.equal(n.stop.hidden, false);
  n.stop.onclick();
  assert.ok(calls.at(-1).signal.aborted);
  assert.match(n.checked.textContent, /已检查 2 \/ 4/);
  await n.empty.children.at(-1).onclick();
  assert.equal(calls.at(-1).snapshotId, "s");
  assert.equal(calls.at(-1).offset, 2);
  finish(rows([]));
  await old;
  assert.equal(n.count.textContent, "1");
  assert.ok(find(n.images, "tile"));
});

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
  assert.equal(n.page.textContent, "第 1 页");
  await n.more.onclick();
  assert.equal(calls.at(-1).snapshotId, "new");
});

// Exercise the real entry point, SDK cancellation transport, capture, PillSet
// and queue together. Only the iframe, host and its responses are synthetic.
test("aux history never redirects selection or watermark; a genuine A → B → A resets the explorer and cancels the older list", async t => {
  let app, host = "A", stale;
  const updates = [], reads = [], lists = [], cancelled = [];
  t.after(async () => {
    window.dispatchEvent(new Event("pagehide"));
    await app?.close();
  });
  const n = dom(t);
  const ok = data => ({ content: [], structuredContent: { ok: true, data } });
  const transport = {
    async start() {}, async close() {},
    async send({ id, method, params }) {
      if (method === "notifications/cancelled") cancelled.push(params.requestId);
      if (id === undefined) return;
      let result;
      if (method === "ui/initialize") {
        result = { protocolVersion: params.protocolVersion, hostContext: {},
          hostInfo: { name: "mock", version: "1" }, hostCapabilities: { serverTools: {}, updateModelContext: {} } };
      } else if (method === "ui/update-model-context") {
        updates.push({ host, params });
        result = {};
      } else if (params.name === "iris_app_open") {
        result = ok({ conversationId: host });
      } else if (params.name === "iris_app_list") {
        const args = params.arguments;
        lists.push({ host, ...args });
        if (args.query) {
          stale = { id, finish: () => this.onmessage({ jsonrpc: "2.0", id, result: ok(rows([image])) }) };
          return;
        }
        result = ok(rows(args.scope === "conversation" ? [] : args.nodeId === "pc" ? [image]
          : args.nodeId === "p" ? [thread] : [project], { conversationScoped: args.scope === "conversation" }));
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
  await import("../app/app.mjs");
  await tick();
  assert.equal(lists.at(-1).scope, "conversation");
  await n.folders.onclick();
  const folder = find(n.images, "tile-open");
  assert.equal(folder.attributes["aria-pressed"], undefined);
  await folder.onclick();
  await find(n.images, "tile-open").onclick();
  assert.equal(n["send-hint"].hidden, false);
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
  host = "B";
  window.dispatchEvent(new Event("focus"));
  await tick();
  assert.deepEqual(cancelled, [stale.id]);
  host = "A";
  window.dispatchEvent(new Event("focus"));
  await tick();
  stale.finish();
  await old;
  assert.deepEqual(lists.slice(-2).map(a => [a.host, a.scope, a.nodeId]), [
    ["B", "conversation", undefined], ["A", "conversation", undefined],
  ]);
  assert.equal(n.query.value, "");
  assert.equal(n.back.disabled, true);
  assert.equal(n.images.children.length, 0);
  assert.equal(n.conversation.attributes["aria-pressed"], "true");
  assert.ok(reads.every(read => read.host === "A"));
  assert.equal(updates.length, 1, "host switches must not replay the draft");
});
