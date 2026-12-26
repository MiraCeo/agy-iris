import { readFileSync } from "node:fs";
import { setImmediate as tick } from "node:timers/promises";
import { App } from "@modelcontextprotocol/ext-apps";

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

// Keep DOM0 return values so race tests can await the exact handler, not a
// guessed number of microtask turns. Bubble through the original ancestry
// even when the handler replaces the gallery or closes its menu.
export function fire(target, type, init = {}) {
  const event = new Event(type, { bubbles: init.bubbles ?? true, cancelable: true });
  for (const [key, value] of Object.entries(init)) Object.defineProperty(event, key, { value });
  target.dispatchEvent(event);
  return event;
}

function dispatch(event) {
  const path = [this];
  if (event.bubbles) while (path.at(-1).parentNode) path.push(path.at(-1).parentNode);
  Object.defineProperty(event, "target", { value: this, configurable: true });
  for (const node of path) {
    Object.defineProperty(event, "currentTarget", { value: node, configurable: true });
    EventTarget.prototype.dispatchEvent.call(node, event);
    const result = node["on" + event.type]?.(event);
    if (result !== undefined) event.result = result;
    if (event.cancelBubble) break;
  }
  return !event.defaultPrevented;
}

export const selectCard = (tile, init) => fire(find(tile, "tile-open"), "click", init).result;
export const openCard = (tile, init) => fire(find(tile, "tile-open"), "dblclick", init).result;
export const toggleQueue = (tile, init) => fire(find(tile, "tile-queue"), "click", init).result;

function dom(t, visible = () => false, overrides = {}) {
  function element(tag = "") {
    const captures = new Set();
    // As in the native DOM, spying on insertBefore for reorder operations
    // must not intercept append/prepend of newly created children.
    function insertBefore(child, reference) {
      if (child === reference) return child;
      if (typeof child === "object") {
        if (child.parentNode) child.remove();
        child.parentNode = node;
      }
      const index = reference == null ? node.children.length : node.children.indexOf(reference);
      if (index < 0) throw new Error("Not a child");
      node.children.splice(index, 0, child);
      return child;
    }
    const node = Object.assign(new EventTarget(), {
      tagName: tag.toUpperCase(), className: "", children: [], parentNode: null, dispatchEvent: dispatch,
      classList: {
        toggle(key, on) { this[key] = on; },
        add(...keys) { for (const key of keys) this.toggle(key, true); },
        remove(...keys) { for (const key of keys) this.toggle(key, false); },
        contains(key) { return this[key] ?? node.className.split(" ").includes(key); },
      },
      value: "", attributes: {}, dataset: {},
      style: { setProperty(key, value) { this[key] = value; }, removeProperty(key) { delete this[key]; } },
      scrollTop: 0, offsetWidth: 160, offsetHeight: 50, clientHeight: 400,
      getBoundingClientRect() {
        const { top = 0, left = 0, bottom, right, width, height } = this.rect ?? {};
        // Without supplied layout a node must not become a visible scroll anchor.
        const w = width ?? (right == null ? 0 : right - left);
        const h = height ?? (bottom == null ? 0 : bottom - top);
        return { x: left, y: top, top, left, width: w, height: h, bottom: bottom ?? top + h, right: right ?? left + w };
      },
      setAttribute(key, value) { this.attributes[key] = value; },
      getAttribute(key) { return this.attributes[key] ?? null; },
      removeAttribute(key) { delete this.attributes[key]; },
      insertBefore,
      append(...children) { for (const child of children) insertBefore(child, null); },
      contains(node) { return this === node || this.children.some(child => child?.contains?.(node)); },
      prepend(...children) { for (const child of children.reverse()) insertBefore(child, this.firstChild); },
      replaceChildren(...children) {
        for (const child of this.children) if (typeof child === "object") child.parentNode = null;
        this.children = [];
        this.append(...children);
      },
      remove() {
        if (this.parentNode) this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
        this.parentNode = null;
      },
      matches(selector) {
        return selector.split(",").some(part => {
          const [parent, child] = part.trim().split(/\s+/);
          if (child) return this.matches(child) && !!this.parentNode?.closest(parent);
          const m = parent.match(/^([\w-]*)(?:\.([\w-]+)|#([\w-]+)|\[([\w-]+)(?:=["']?([^"'\]]+)["']?)?\])?$/);
          if (!m || m[1] && this.tagName !== m[1].toUpperCase()) return false;
          if (m[2]) return this.classList.contains(m[2]);
          if (m[3]) return this.id === m[3];
          if (!m[4]) return true;
          const value = m[4].startsWith("data-") ? this.dataset[m[4].slice(5)] : this.attributes[m[4]] ?? this[m[4]];
          return m[5] == null ? value != null && value !== false : String(value) === m[5];
        });
      },
      closest(selector) { return this.matches(selector) ? this : this.parentNode?.closest(selector) ?? null; },
      querySelectorAll(selector) {
        return this.children.flatMap(child => child?.matches
          ? [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)] : []);
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
      focus(options) {
        if (this !== doc.activeElement) doc.activeElement?.blur();
        doc.activeElement = this; this.focused = true; this.focusOptions = options;
        fire(this, "focus", { bubbles: false });
      },
      blur() {
        if (this === doc.activeElement) doc.activeElement = null;
        if (this.focused) this.focused = false;
        fire(this, "blur", { bubbles: false });
      },
      click() { if (!this.disabled) return fire(this, "click").result; },
      setPointerCapture(id) { captures.add(id); },
      hasPointerCapture(id) { return captures.has(id); },
      releasePointerCapture(id) { captures.delete(id); },
      select() { this.focus(); this.selectionStart = 0; this.selectionEnd = this.value.length; },
      showModal() { this.open = true; },
      close() { this.open = false; this.onclose?.(); },
      scrollIntoView(options) { this.scrolled = options ?? true; },
    });
    return Object.defineProperties(node, {
      parentElement: { get: () => node.parentNode },
      firstChild: { get: () => node.children[0] ?? null },
      lastChild: { get: () => node.children.at(-1) ?? null },
    });
  }
  const html = readFileSync(new URL("../app/index.html", import.meta.url), "utf8");
  const nodes = Object.fromEntries(Array.from(html.matchAll(/<(\w+)[^>]*\bid="([^"]+)"/g),
    ([, tag, id]) => [id, Object.assign(element(tag), { id })]));
  // Only model selectors present in the lazily created Health shell.
  // Replacing that shell on a vault switch also replaces its child nodes.
  nodes.health.querySelector = function (selector) {
    const name = selector.startsWith(".") ? selector.slice(1) : selector;
    if (!this.innerHTML?.includes(selector.startsWith(".") ? name : "<" + name)) return null;
    let field = this.children.find(child => child.className === name);
    if (!field) {
      field = element();
      Object.assign(field, { className: name, add: field.append, rows: [] });
      this.append(field);
    }
    return field;
  };
  nodes.viewer.hidden = nodes.filters.hidden = true;
  nodes["gallery-scroll"].rect = { top: 320, bottom: 720 };
  const doc = Object.assign(new EventTarget(), {
    createElement: element, createElementNS: (_, tag) => element(tag), createDocumentFragment: element, dispatchEvent: dispatch,
    querySelectorAll: sel => doc.body.querySelectorAll(sel), querySelector: sel => doc.body.querySelector(sel),
    matches: () => false, closest: () => null,
    getElementById: id => nodes[id], body: element("body"), documentElement: element("html"),
  });
  const win = Object.assign(new EventTarget(), { scrollY: 0, innerWidth: 900, innerHeight: 720, scrollTo(x, y) { this.scrollY = y; } });
  doc.parentNode = win;
  doc.scrollingElement = doc.documentElement;
  doc.documentElement.parentNode = doc;
  doc.documentElement.append(doc.body);
  nodes["gallery-scroll"].append(nodes.unresolved, nodes["all-in-thread"], nodes.images, nodes.empty, nodes.pages);
  nodes.pages.append(nodes.previous, nodes.range, nodes.more);
  nodes.gallery.append(nodes["gallery-scroll"]);
  doc.body.append(...Object.values(nodes).filter(node => !node.parentNode));
  class Observer { observe() {} disconnect() {} }
  class Intersections extends Observer {
    constructor(notify) { super(); this.notify = notify; }
    observe(target) { if (visible()) this.notify([{ target, isIntersecting: true }]); }
  }
  function Option(_, value) { return Object.assign(element("option"), { value }); }
  const globals = { window: win, document: doc, ResizeObserver: Observer, Option,
    IntersectionObserver: Intersections, requestAnimationFrame: fn => fn(), cancelAnimationFrame() {},
    IRIS_APP_VERSION: "0.5.2", ...overrides };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  return nodes;
}

export function clipboard(t, writeText) {
  const nav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText } } });
  t.after(() => nav ? Object.defineProperty(globalThis, "navigator", nav) : delete globalThis.navigator);
}

// Exercise the actual entry point and SDK. Delay responses independently of
// dispatch so each open samples the host at request time, not at release.
let session = 0;
async function mountApp(t, { aux = false, initial = "A", server = { version: "0.2.5" } } = {}) {
  let app, host = initial;
  const updates = [], reads = [], lists = [], cancelled = [];
  const samples = [], details = [], mismatches = [], snapshots = new Map();
  const barriers = { images: [], reveals: [], settings: [], prewarms: [], holdOpen: server.holdOpen };
  t.after(async () => {
    window.dispatchEvent(new Event("pagehide"));
    await app?.close();
  });
  const n = dom(t, () => barriers.dense);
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
        if (server.prewarm !== undefined) result._meta = { "agy-iris/prewarm": server.prewarm };
        if (server.prewarmResult !== undefined) (result._meta ??= {})["agy-iris/prewarm-result"] = server.prewarmResult;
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
      } else if (params.name === "iris_app_prewarm") {
        barriers.prewarms.push(params.arguments);
        result = barriers.prewarmError
          ? { content: [], isError: true, structuredContent: { ok: false, error: { code: barriers.prewarmError } } }
          : ok(barriers.prewarmReply?.(params.arguments) ?? { accepted: true });
        if (barriers.holdPrewarm) {
          barriers.holdPrewarm = false;
          barriers.heldPrewarmId = id;
          barriers.releasePrewarm = () => this.onmessage({ jsonrpc: "2.0", id, result });
          return;
        }
      } else if (params.name === "iris_app_settings") {
        const args = params.arguments;
        barriers.settings.push(args);
        const code = server.error || (args.action === "update" && args.expectedRevision !== server.settings.revision && "CONFIG_CONFLICT");
        if (code) result = { content: [], isError: true, structuredContent: { ok: false, error: { code } } };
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
      } else if ((params.name === "iris_app_image" && !server.replyImage) || params.name === "iris_app_reveal") {
        const pending = params.name === "iris_app_image" ? barriers.images : barriers.reveals;
        pending.push({ id, finish: () => this.onmessage({ jsonrpc: "2.0", id, result: ok({}) }) });
        return;
      } else if (params.name === "iris_app_detail" && !server.replyDetail) {
        details.push({ id, finish: () => this.onmessage({ jsonrpc: "2.0", id, result: ok(image) }) });
        return;
      } else if (params.name === "iris_app_list") {
        const args = params.arguments;
        lists.push({ host, ...args });
        if (args.query && !server.replyQuery) {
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
        result = { ...ok({ seq: barriers.consumed ?? 11, epoch: "epoch", consumed: items.map(() => barriers.consumed ?? null) }),
          _meta: { "antigravity.google/conversation_id": host, "agy-iris/vault": "v" } };
      } else result = { content: [], isError: true };
      if (params?.name && server.reply) result = server.reply(params, result);
      if (params?.name === "iris_app_settings" && barriers.holdSettings === params.arguments.action) {
        barriers.holdSettings = null;
        barriers.releaseSettings = () => this.onmessage({ jsonrpc: "2.0", id, result });
        return;
      }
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

export { root, project, thread, unlinked, image, find, rows, dom, mountApp };
