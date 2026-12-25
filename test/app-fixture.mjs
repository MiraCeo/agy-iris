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

function dom(t, visible = () => false) {
  function element(tag = "") {
    return {
      tagName: tag.toUpperCase(),
      children: [], classList: { toggle(key, on) { this[key] = on; }, add() {} },
      value: "", attributes: {}, dataset: {}, style: { setProperty(key, value) { this[key] = value; } },
      scrollTop: 0, offsetHeight: 50, clientHeight: 400,
      getBoundingClientRect() { return this.rect ?? { top: 0, bottom: 0 }; },
      setAttribute(key, value) { this.attributes[key] = value; },
      removeAttribute(key) { delete this.attributes[key]; },
      append(...children) { this.children.push(...children); },
      contains(node) { return this === node || this.children.some(child => child?.contains?.(node)); },
      prepend(...children) { this.children.unshift(...children); },
      replaceChildren(...children) { this.children = children; },
      focus(options) { doc.activeElement = this; this.focused = true; this.focusOptions = options; },
      select() { this.focus(); this.selectionStart = 0; this.selectionEnd = this.value.length; },
      showModal() { this.open = true; },
      close() { this.open = false; this.onclose?.(); },
      scrollIntoView() {}, remove() {},
    };
  }
  const html = readFileSync(new URL("../app/index.html", import.meta.url), "utf8");
  const nodes = Object.fromEntries(Array.from(html.matchAll(/\bid="([^"]+)"/g), m => [m[1], element()]));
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
    createElement: element, createElementNS: element, createDocumentFragment: element, querySelectorAll: () => [], querySelector: () => null,
    matches: () => false, closest: () => null,
    getElementById: id => nodes[id], body: element(), documentElement: element(),
  });
  const win = Object.assign(new EventTarget(), { scrollY: 0, innerHeight: 720, scrollTo(x, y) { this.scrollY = y; } });
  class Observer { observe() {} disconnect() {} }
  class Intersections extends Observer {
    constructor(notify) { super(); this.notify = notify; }
    observe(target) { if (visible()) this.notify([{ target, isIntersecting: true }]); }
  }
  function Option(_, value) { return { ...element(), value }; }
  const globals = { window: win, document: doc, ResizeObserver: Observer, Option,
    IntersectionObserver: Intersections, requestAnimationFrame: fn => fn(), IRIS_APP_VERSION: "0.4.4" };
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
  document.body.append(...Object.values(n));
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
