import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { App } from "@modelcontextprotocol/ext-apps";
import { createCaller, openFileView, applyTheme, readImage } from "../app/bridge.mjs";
import { albumGroup, createGallery, createThumbnails, imageCard, previewTier, UrlCache } from "../app/gallery.mjs";
import { createAliasEditor } from "../app/governance.mjs";
import { setLocale } from "../app/i18n.mjs";
import * as pillSettings from "../app/pills.mjs";
import { createViewer } from "../app/viewer.mjs";
import { dom, openCard, selectCard, toggleQueue } from "./app-fixture.mjs";

const { PillSet } = pillSettings;

test("fileView: the installed SDK accepts the lightweight extension schema, validates replies and handles -32601", async t => {
  const app = new App({ name: "IRIS test", version: "1" }, {}, { autoResize: false, webMcpBridge: false });
  const requests = [];
  const replies = [{ result: {} }, { result: { isError: true } }, { result: { isError: "invalid" } },
    { error: { code: -32601, message: "not supported" } }];
  await app.connect({
    async start() {}, async close() {},
    async send({ method, params, id }) {
      if (id === undefined) return;
      let response;
      if (method === "ui/initialize") {
        response = { result: { protocolVersion: params.protocolVersion, hostCapabilities: {},
          hostInfo: { name: "mock", version: "1" }, hostContext: {} } };
      } else {
        requests.push({ method, params });
        response = replies.shift();
      }
      queueMicrotask(() => this.onmessage({ jsonrpc: "2.0", id, ...response }));
    },
  });
  t.after(() => app.close());
  const blobUri = "file:///D:/Temporary%20Vault/blobs/00/test.png";
  await openFileView(app, { blobUri });
  assert.deepEqual(requests[0], { method: "com.google.antigravity/toggle-aux-pane", params: { tabType: "fileView", uri: blobUri } });
  await assert.rejects(openFileView(app, { blobUri }), /打开原图失败/);
  await assert.rejects(openFileView(app, { blobUri }), /打开原图失败/);
  await assert.rejects(openFileView(app, { blobUri }), /不支持/);
  await assert.rejects(openFileView(app, { blobUri: "ui://iris/app.html" }), /无效/);
  assert.equal(requests.length, 4);
});

test("FE-P2-10: partial colors survive within a theme but cannot leak across themes", () => {
  const vars = new Map();
  const root = { style: { setProperty: (key, value) => vars.set(key, value), removeProperty: key => vars.delete(key) }, dataset: {} };
  applyTheme({ theme: "light", styles: { variables: {
    "--color-text-info": "#666", "--font-sans": "system-ui", "--color-background-ghost": "url(invalid)",
    "--color-background-primary": "#fff", "--other": "ignored", "--font-heading": "ignored",
  } } }, root);
  applyTheme({ theme: "light", styles: { variables: { "--color-border-primary": "#eee" } } }, root);
  assert.deepEqual(Object.fromEntries(vars), { "--color-text-info": "#666", "--font-sans": "system-ui",
    "--color-background-primary": "#fff", "--color-border-primary": "#eee" });
  applyTheme({ theme: "dark", styles: { variables: { "--color-text-info": "#abc", "--color-ring-primary": "#eee" } } }, root);
  assert.equal(root.dataset.theme, "dark");
  assert.equal(root.style.colorScheme, "dark");
  assert.deepEqual(Object.fromEntries(vars), { "--color-text-info": "#abc", "--font-sans": "system-ui",
    "--color-ring-primary": "#eee" });
  applyTheme({ theme: "light" }, root);
  assert.deepEqual(Object.fromEntries(vars), { "--font-sans": "system-ui" });
});

test("gallery: small native fallback, GIF consent, large unsupported originals and old v1 hints", () => {
  const item = { browserPreviewEligible: true, pixelOpsSupported: false, bytes: 4194304, width: 4000, height: 2000 };
  for (const format of ["webp", "png", "bmp"]) assert.equal(previewTier({ ...item, format }), "original");
  assert.equal(previewTier({ ...item, format: "gif" }), "paused");
  assert.equal(previewTier({ ...item, format: "gif" }, true), "original");
  for (const change of [{ bytes: 4194305 }, { width: 4001 }, { browserPreviewEligible: false }]) {
    assert.equal(previewTier({ ...item, format: "webp", ...change }), null);
  }
  assert.equal(previewTier({ pixelOpsSupported: true, format: "png" }), "thumb");
  assert.equal(previewTier({ pixelOpsSupported: null, format: "jpeg" }), "thumb");
  assert.equal(previewTier({ pixelOpsSupported: false, format: "jpeg" }), null);
});

test("gallery: LRU enforces the byte ceiling and releases every object URL exactly once", t => {
  const revoked = [];
  t.mock.method(URL, "revokeObjectURL", url => { revoked.push(url); });
  let counter = 0;
  t.mock.method(URL, "createObjectURL", () => "blob:" + ++counter);
  const cache = new UrlCache(10);
  const a = cache.put("A", { size: 4 });
  const b = cache.put("B", { size: 3 });
  assert.equal(cache.get("A"), a);
  const c = cache.put("C", { size: 5 });
  assert.deepEqual(revoked, [b]);
  assert.equal(cache.bytes, 9);
  assert.throws(() => cache.put("X", { size: 11 }));
  cache.drop("A");
  cache.drop("A");
  cache.clear();
  assert.deepEqual(revoked, [b, a, c]);
  assert.equal(cache.bytes, 0);
});

test("gallery: four visible thumbnails at a time; hidden, scrolled-away and replaced cards discard late completions", async () => {
  const jobs = [], shown = [], released = [];
  const thumbnails = createThumbnails(({ sha256 }, signal) => new Promise(resolve => {
    jobs.push({ id: sha256, signal, done: () => resolve({ blob: new Blob(["bytes"]) }) });
  }));
  const cards = Array.from({ length: 7 }, (_, id) => ({
    item: { sha256: id }, tier: "thumb", show: () => shown.push(id), release: () => released.push(id),
  }));
  cards.forEach(c => thumbnails.observe(c, true));
  assert.equal(jobs.length, 4);
  thumbnails.observe(cards[0], false);
  assert.ok(jobs[0].signal.aborted);
  jobs[0].done();
  jobs[1].done();
  await tick();
  assert.equal(jobs.length, 6);
  assert.deepEqual(shown, [1]);
  thumbnails.pause(true);
  jobs.slice(2).forEach(j => j.done());
  await tick();
  assert.equal(jobs.length, 6);
  assert.deepEqual(released, [1]);
  thumbnails.pause(false);
  assert.equal(jobs.length, 10);
  assert.ok(jobs.slice(6).every(j => j.id !== 0));
  thumbnails.clear();
  jobs.slice(6).forEach(j => j.done());
  await tick();
  assert.deepEqual(shown, [1]);
  assert.equal(jobs.length, 10);
});

test("bridge: four shared tools/call slots, no aborted queued calls, structured errors free their slots", async () => {
  let active = 0, peak = 0;
  const called = [];
  const call = createCaller({ async callServerTool({ name, arguments: args }) {
    called.push(name);
    peak = Math.max(peak, ++active);
    await tick();
    active--;
    if (args.fail) return { isError: true, structuredContent: { ok: false, error: { code: "UPLOAD_QUOTA" } } };
    return { structuredContent: { ok: true, data: args } };
  } });
  const requests = ["list", "image", "detail", "image", "ingest_begin", "logs"].map((name, i) => call(name, { fail: i === 4 }));
  const controller = new AbortController();
  requests.push(call("reveal", {}, controller.signal));
  controller.abort();
  const results = await Promise.allSettled(requests);
  assert.equal(peak, 4);
  assert.equal(called.length, 6);
  assert.ok(called.every(name => name.startsWith("iris_app_")));
  assert.equal(results[4].reason.code, "UPLOAD_QUOTA");
  assert.equal(results[5].status, "fulfilled");
  assert.equal(results[6].reason.name, "AbortError");
});

test("P2-11: queued abort rejects before any of four occupied slots is released", async () => {
  const started = [];
  const call = createCaller({ callServerTool({ name }) {
    return new Promise(resolve => started.push(() => resolve({ structuredContent: { ok: true, data: name } })));
  } });
  const active = Promise.all(Array.from({ length: 4 }, () => call("image")));
  const controller = new AbortController();
  let settled = false;
  const cancelled = assert.rejects(call("list", {}, controller.signal), { name: "AbortError" }).then(() => { settled = true; });
  controller.abort();
  await tick();
  assert.equal(settled, true);
  await cancelled;
  started.forEach(done => done());
  await active;
  assert.equal(started.length, 4);
});

test("P2-R02: a saturated caller drains every open FIFO before normal FIFO, without serialization or a fifth slot", async () => {
  const started = [], completed = [];
  const call = createCaller({ callServerTool({ name, arguments: { id } }) {
    started.push([name, id]);
    return new Promise(resolve => completed.push(() => resolve({ structuredContent: { ok: true, data: id } })));
  } });
  const foreground = Array.from({ length: 4 }, (_, id) => call("image", { id }));
  const normal = [call("list", { id: 4 }), call("detail", { id: 5 })];
  const first = call("open", { id: 6 });
  const cancelled = new AbortController();
  const removed = assert.rejects(call("open", { id: 7 }, cancelled.signal), { name: "AbortError" });
  const second = call("open", { id: 8 });
  cancelled.abort();
  await removed;
  assert.equal(started.length, 4);
  completed[1]();
  await tick();
  assert.deepEqual(started.slice(4), [["iris_app_open", 6]]);
  completed[3]();
  await tick();
  assert.deepEqual(started.slice(4), [["iris_app_open", 6], ["iris_app_open", 8]]);
  completed[0]();
  completed[2]();
  await tick();
  assert.deepEqual(started.slice(6), [["iris_app_list", 4], ["iris_app_detail", 5]]);
  completed.slice(4).forEach(done => done());
  assert.deepEqual(await Promise.all([...foreground, ...normal, first, second]), [0, 1, 2, 3, 4, 5, 6, 8]);
});

test("6.3 P1-02: a snapshot waits for all identity observers and fails closed on an unconfirmed host", async () => {
  const requests = [], events = [];
  const call = createCaller({ callServerTool({ name }) {
    events.push(name);
    return new Promise(resolve => requests.push(ok => resolve({
      content: [], structuredContent: { ok, data: {} },
    })));
  } });
  const first = call("open", {}, undefined, () => events.push("first"));
  const cursor = call("list", { snapshotId: "old" });
  const second = call("open", {}, undefined, () => events.push("second"));
  requests[1](true);
  await second;
  assert.deepEqual(events, ["iris_app_open", "iris_app_open", "second"]);
  requests[0](true);
  await first;
  assert.deepEqual(events.slice(-2), ["first", "iris_app_list"]);
  requests[2](true);
  await cursor;

  const failed = assert.rejects(call("open"), /APP_OPERATION_FAILED/);
  const blocked = assert.rejects(call("list", { snapshotId: "old" }), /APP_OPERATION_FAILED/);
  requests[3](false);
  await Promise.all([failed, blocked]);
  assert.equal(requests.length, 4);
  const retry = call("open");
  const fresh = call("list", { snapshotId: "confirmed" });
  requests[4](true);
  await retry;
  requests[5](true);
  await fresh;
});

test("P2-R02: a dense gallery leaves the fourth slot for the intermediate B in A → B → A", async t => {
  let host = "A";
  const reads = [], samples = [];
  const call = createCaller({ callServerTool({ name }, { signal }) {
    const conversationId = host;
    if (name === "iris_app_open") samples.push(conversationId);
    return new Promise(resolve => reads.push({ name, signal, done: () => resolve({
      structuredContent: { ok: true, data: name === "iris_app_image" ? bitmap() : conversationId },
    }) }));
  } });
  const first = call("open");
  reads[0].done();
  assert.equal(await first, "A");
  const thumbs = createThumbnails((args, signal) => call("image", args, signal), { maxConcurrent: 3 });
  t.after(() => thumbs.clear());
  for (let i = 0; i < 48; ++i) {
    thumbs.observe({ item: { sha256: String(i) }, tier: "thumb", show() {}, failed: assert.fail }, true);
  }
  assert.equal(reads.length, 4);
  host = "B";
  const middle = call("open");
  assert.deepEqual(samples, ["A", "B"]);
  const blocked = call("list");
  host = "A";
  const last = call("open");
  assert.equal(reads.length, 5);
  reads[1].done();
  await tick();
  assert.deepEqual(samples, ["A", "B", "A"]);
  assert.equal(reads.length, 6, "a replacement thumbnail and ordinary calls wait");
  reads[5].done();
  reads[4].done();
  assert.deepEqual(await Promise.all([middle, last]), ["B", "A"]);
  assert.deepEqual(reads.slice(6).map(r => r.name), ["iris_app_list", "iris_app_image"]);
  reads[6].done();
  await blocked;
  thumbs.clear();
  assert.ok([2, 3, 7].every(index => reads[index].signal.aborted));
});

function galleryDOM(t) {
  const nodes = dom(t, undefined, {
    IntersectionObserver: class {
      constructor(callback) { nodes.visibility = (target, isIntersecting) => callback([{ target, isIntersecting }]); }
      disconnect() {} observe() {}
    },
    requestAnimationFrame: callback => { queueMicrotask(callback); return 1; },
    cancelAnimationFrame: () => {},
  });
  window.innerWidth = 384;
  const make = document.createElement;
  document.createElement = tag => Object.assign(make(tag), {
    clientWidth: 384, clientHeight: 304, style: {}, async decode() {},
    rect: { width: 384, height: 304 },
  });
  return nodes;
}

const descendants = el => [el, ...(el.children ?? []).flatMap(descendants)];
const image = {
  format: "jpeg", sha256: "a".repeat(64), width: 2400, height: 1200, bytes: 8192,
  title: "测试图片", noteStatus: "verified-1:1", pixelOpsSupported: true,
};
const region = { x: 800, y: 300, w: 160, h: 80 };
const bitmap = () => ({
  blob: new Blob(["preview"]), renderedSize: { width: 1200, height: 600 }, scale: { p: 1, q: 2 }, exifOrientation: 6,
});

test("P2-04: only hover-capable devices hide idle grid and album shortcuts", t => {
  const css = readFileSync(new URL("../app/gallery.css", import.meta.url), "utf8");
  const hover = /@media\s*\(hover:\s*hover\)\s*\{(?:[^{}]|\{[^{}]*\})*\}/g;
  const desktop = css.match(hover).join("\n"), touch = css.replace(hover, "");
  for (const selector of [
    "#address:not(:hover,:focus-within) #crumbs .alias-rename",
    "[data-layout=grid] .tile:not(:hover,:focus-within) .tile-actions",
    "[data-layout=album] .tile:not(:hover,:focus-within) .tile-actions",
    "[data-layout=grid] .tile:not(:hover,:focus-within) .tile-queue[aria-pressed=false]",
    "[data-layout=album] .tile:not(:hover,:focus-within) .tile-queue[aria-pressed=false]",
    "[data-layout=grid] .folder:not(:hover,:focus-within) > .alias-rename",
  ]) {
    assert.ok(desktop.includes(selector), selector + " must be hover-only");
    assert.ok(!touch.includes(selector), selector + " must not disable touch shortcuts");
  }
  galleryDOM(t);
  const tile = document.createElement("article");
  const create = document.createElement;
  t.mock.method(document, "createElement", tag => Object.assign(create(), { tag }));
  createAliasEditor().add(tile, { nodeId: "conversation", kind: "conversation" }, 0);
  const [rename] = tile.children;
  assert.equal(rename.tag, "button");
  assert.equal(rename.type, "button");
  assert.equal(rename.attributes["aria-label"], "重命名对话");
  assert.ok(!rename.disabled && !rename.hidden && rename.tabIndex !== -1 && rename.attributes.tabindex !== "-1");
});

test("gallery layout: centered fixed-width tiers, bottom selection and clickable expanded album chips", () => {
  const css = readFileSync(new URL("../app/gallery.css", import.meta.url), "utf8").replace(/\s+/g, " ");
  const grid = css.match(/#images\[data-layout=grid\] \{([^}]*)\}/)[1];
  assert.ok(grid.includes("repeat(auto-fill, min(var(--card-w), 100%))"));
  assert.ok(grid.includes("justify-content: center") && grid.includes("gap: 12px"));
  assert.ok(grid.includes("--card-w: 200px"));
  for (const [surface, small, large] of [["", 168, 248], ["[data-surface=aux_pane]", 156, 220]]) {
    for (const [size, width] of [["small", small], ["large", large]]) {
      assert.ok(css.includes("body" + surface + "[data-card-size=" + size + "] #images { --card-w: " + width + "px;"));
    }
  }
  assert.ok(css.includes("body[data-surface=aux_pane] #images { --card-w: 184px;"));
  const bar = css.match(/\.selection-bar \{([^}]*)\}/)[1];
  for (const rule of ["position: sticky", "order: 1", "top: auto", "bottom: 0", "align-self: center"]) {
    assert.ok(bar.includes(rule), rule);
  }
  assert.match(css, /\[data-expanded\] \.tile-chip \{[^}]*pointer-events:\s*auto/);
  assert.match(css, /\.tile-open:focus-visible \{[^}]*outline-offset:\s*-2px/);
});

test("List layout: compact rows reserve a title track, wide rows budget for a cross-year timestamp", () => {
  const css = readFileSync(new URL("../app/gallery.css", import.meta.url), "utf8").replace(/\s+/g, " ");
  const rows = condition => css.split("@container rows (" + condition + ")")[1].split("@container")[0];
  const narrow = rows("width < 320px");
  assert.match(narrow, /"cover name" "cover metric"[^;]*\/ 32px minmax\(0,1fr\)/);
  for (const item of [".tile-badge", ".tile-extra", ".tile-actions .btn:not(:first-child)"]) {
    assert.ok(narrow.split(item)[1].split("}")[0].includes("display: none"), item);
  }
  assert.match(rows("width < 520px"), /\.tile-stats \{[^}]*flex-wrap: wrap/);
  assert.ok(rows("min-width:520px").includes("minmax(0,1fr) 192px"));
  assert.ok(rows("min-width:760px").includes("minmax(0,1fr) 200px"));
});

test("compact gallery and album distinguish placeholder sources from literal titles, even after a locale switch", t => {
  galleryDOM(t);
  t.after(() => setLocale("zh"));
  const row = { ...image, title: "image.png", firstSeenAt: new Date(2026, 11, 26, 18, 30, 15).toISOString() };
  for (const album of [false, true]) {
    for (const nameKind of ["clipboard", "name"]) {
      const { tile } = imageCard({ ...row, pillNameHint: { title: row.title, nameKind } }, { album });
      document.body.append(tile);
      const main = tile.querySelector(".tile-open");
      const title = descendants(tile).find(node => node.className === "tile-title");
      for (const [locale, prefix] of [["zh", "剪贴板"], ["en", "Clipboard"], ["zh", "剪贴板"]]) {
        setLocale(locale);
        const expected = nameKind === "name" ? row.title : prefix + " 12-26 18:30:15";
        assert.ok(main.attributes["aria-label"].includes(expected));
        assert.ok(!main.attributes["aria-label"].includes("2400×1200"));
        if (!album) assert.equal(title.textContent, expected);
      }
    }
  }
});

test("UX-P2-02: refreshDisplay updates the metric and placeholder in place without a new read", async t => {
  const nodes = galleryDOM(t), calls = [];
  const time = seconds => new Date(new Date().getFullYear(), 11, 26, 0, 19, seconds).toISOString();
  const item = { ...image, title: "image.jpg", firstSeenAt: time(49), lastSeenAt: time(49) };
  const gallery = createGallery({
    aux: true, selection: () => ({ canAttach: true }),
    call: async name => {
      calls.push(name);
      return { items: [item], total: 1, nextOffset: null, conversationScoped: true };
    },
    loadImage: assert.fail,
  });
  await gallery.refresh();
  const tile = nodes.images.firstChild, opener = tile.querySelector(".tile-open");
  const title = tile.querySelector(".tile-title"), metric = tile.querySelector(".tile-info");
  const check = suffix => {
    const name = "剪贴板 12-26 00:19" + suffix;
    assert.equal(title.textContent, name);
    assert.equal(metric.textContent, "12/26 00:19" + suffix);
    assert.ok(opener.getAttribute("aria-label").includes(name));
    assert.equal(tile.querySelector(".tile-queue").getAttribute("aria-label"), "加入整图 · " + name);
  };
  check(":49");
  selectCard(tile);
  opener.focus();
  item.firstSeenAt = item.lastSeenAt = time(51);
  gallery.refreshDisplay();
  check(":51");
  if (pillSettings.setShowSeconds) {
    t.after(() => pillSettings.setShowSeconds(true));
    pillSettings.setShowSeconds(false);
    gallery.refreshDisplay();
    check("");
    pillSettings.setShowSeconds(true);
    gallery.refreshDisplay();
    check(":51");
  }
  assert.equal(nodes.images.firstChild, tile);
  assert.equal(document.activeElement, opener);
  assert.equal(opener.getAttribute("aria-pressed"), "true");
  assert.deepEqual(calls, ["list"]);
  gallery.destroy();
});

test("title row only elides proven matching filename extensions; header drives the adjacent format pill", t => {
  galleryDOM(t);
  const name = { nameKind: "name", title: "011.png" };
  for (const [format, source, label, pill] of [
    ["png", { originalNames: ["image.png", "011.png"] }, "011", "PNG"],
    ["png", { originalNames: ["wrong.jpg"] }, "wrong.jpg", "PNG"],
    ["png", { userTitle: "image.png", originalNames: ["image.png"] }, "image.png", "PNG"],
    ["png", { aiTitle: "011.png", originalNames: ["011.png"] }, "011.png", "PNG"],
    ["png", { originalName: ".png" }, ".png", "PNG"],
    ["png", { originalName: "  slide.PNG.PNG " }, "slide.PNG", "PNG"],
    ["png", { title: "011.png" }, "011.png", "PNG"],
    ["png", { pillNameHint: name }, "011.png", "PNG"],
    ["png", { pillNameHint: { ...name, filenameTitle: "true" } }, "011.png", "PNG"],
    ["png", { pillNameHint: { ...name, filenameTitle: true } }, "011", "PNG"],
    ["jpeg", { originalName: "a.b.JpG" }, "a.b", "JPG"],
    ["jpeg", { originalName: "a.JPeg" }, "a", "JPG"],
    ["webp", { originalName: "photo.WebP" }, "photo", "WEBP"],
  ]) {
    const { tile } = imageCard({ ...image, format, ...source }, {});
    const row = descendants(tile).find(node => node.className === "tile-title-row");
    assert.deepEqual(row.children.map(node => node.className), ["tile-title", "tile-format"]);
    assert.deepEqual(row.children.map(node => node.textContent), [label, pill]);
  }
});

test("grid metadata has only two rows; badges and dimensions belong to the frame, never the thumbnail", t => {
  galleryDOM(t);
  t.after(() => setLocale("zh"));
  for (const noteStatus of ["none", "overview", "verified-1:1"]) {
    const card = imageCard({ ...image, noteStatus, seenCount: 17 }, {
      aux: true, selection: () => ({ canAttach: true, fullIndex: 1, regionCount: 2 }),
    });
    document.body.append(card.tile);
    const part = name => descendants(card.tile).find(node => node.className === "tile-" + name);
    assert.deepEqual(part("meta").children.map(node => node.className), ["tile-title-row", "tile-stats"]);
    assert.equal(part("queue").parentNode, card.tile);
    assert.equal(part("regions").parentNode, card.tile);
    assert.deepEqual([part("queue").textContent, part("regions").textContent], ["1", "2区"]);
    assert.equal(part("extra").parentNode, part("frame"));
    assert.equal(part("usage").textContent, "引用 17 次");
    if (noteStatus === "none") {
      assert.equal(part("badge"), undefined);
      assert.doesNotMatch(part("open").attributes["aria-label"], /无记录/);
    } else {
      assert.equal(part("badge").parentNode, part("frame"));
      assert.equal(part("badge").textContent, noteStatus === "overview" ? "概览" : "1:1");
      assert.equal(part("badge").children.length, noteStatus === "overview" ? 0 : 1);
    }
    setLocale("en");
    assert.equal(part("usage").textContent, "Used 17×");
    assert.equal(part("regions").textContent, "2R");
    assert.doesNotMatch(part("open").attributes["aria-label"], /No notes/);
    assert.match(part("open").attributes["aria-label"], /Regions: 2/);
    if (noteStatus === "overview") assert.equal(part("badge").textContent, "Overview");
    setLocale("zh");
  }
});

test("album: local day keys survive midnight, year rollover and a 23-hour yesterday", t => {
  const tz = process.env.TZ;
  t.after(() => {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  });
  process.env.TZ = "America/New_York";
  const day = (sortMs, now) => albumGroup({ sortMs }, "date", now);
  const old = +new Date(2026, 11, 31, 23, 59, 59, 999), midnight = old + 1;
  assert.equal(day(old, old).label, "今天");
  assert.equal(day(old, midnight).label, "昨天");
  assert.equal(day(old, old).key, day(old, midnight).key);
  assert.notEqual(day(old, midnight).key, day(midnight, midnight).key);
  assert.equal(day(old, +new Date(2027, 0, 2)).label, "2026年12月31日");
  assert.equal(day(+new Date(2026, 2, 8, 12), +new Date(2026, 2, 9, 0, 30)).label, "昨天");
  assert.equal(day(0, 0).label, "今天");
  for (const value of [null, undefined, Infinity, NaN, "0", 9e15]) {
    assert.deepEqual(day(value, midnight), { key: "undated", label: "未记录日期" });
  }
  const project = { groupKey: "p:key", groupLabel: "未标记项目" };
  assert.deepEqual(albumGroup(project, "project"), { key: "p:key", label: "未标记项目（项目名）" });
  assert.deepEqual(albumGroup({ ...project, groupKey: "unassigned" }, "project"),
    { key: "unassigned", label: "未标记项目" });
  assert.deepEqual(albumGroup(project, "none"), { key: null, label: null });
  assert.deepEqual(albumGroup({ groupKey: "medium", groupLabel: "中图" }, "size"), { key: "medium", label: "中图" });
});

test("album: two project occurrences share one URL and one queue selection, not one navigation anchor", async t => {
  galleryDOM(t);
  const calls = [], revoked = [], cards = [], opened = [];
  t.mock.method(URL, "revokeObjectURL", url => revoked.push(url));
  const thumbs = createThumbnails(async args => {
    calls.push(args);
    return bitmap();
  }, { maxConcurrent: 3 });
  t.after(() => thumbs.clear());
  const pills = new PillSet({
    updateModelContext: async () => {},
    onChange: () => cards.forEach(card => card.refreshSelection()),
  });
  pills.setConversation("current");
  const options = {
    aux: true, album: true, thumbs, open: sha => opened.push(sha),
    selection: sha => pills.selection(sha), toggleFull: item => pills.toggleFull(item),
  };
  const part = (card, name) => descendants(card.tile).find(node => node.className === "tile-" + name);
  for (const groupKey of ["A", "B"]) {
    const card = imageCard({ ...image, groupKey, hit: { text: "not a footer" } }, options);
    cards.push(card);
    assert.equal(card.tile.dataset.id, groupKey + "\0" + image.sha256);
    assert.ok(descendants(card.tile).every(node => !node.title));
    assert.equal(part(card, "meta"), undefined);
    const buttons = part(card, "actions").children;
    assert.deepEqual(buttons.map(b => b.attributes["aria-label"]), ["查看详情", "打开原图位置"]);
    assert.ok(buttons.every(b => b.children[0].attributes.width === 14));
    thumbs.observe(card, true);
  }
  await tick();
  assert.deepEqual(calls, [{ sha256: image.sha256, tier: "thumb" }]);
  const [a, b] = cards;
  const url = part(a, "cover").children[0].src;
  assert.equal(url, part(b, "cover").children[0].src);
  selectCard(a.tile);
  assert.equal(a.tile.dataset.selected, "true");
  assert.notEqual(b.tile.dataset.selected, "true");
  assert.equal(part(a, "meta"), undefined);
  assert.equal(pills.size, 0);
  assert.deepEqual(opened, []);
  await toggleQueue(a.tile);
  assert.equal(pills.size, 1);
  assert.equal(pills.items[0].key, image.sha256 + ":full");
  await pills.add(image, region);
  await pills.add(image, { ...region, x: 0 });
  for (const card of cards) {
    assert.equal(part(card, "queue").attributes["aria-pressed"], "true");
    assert.equal(part(card, "queue").textContent, "1");
    assert.equal(part(card, "regions").textContent, "2区");
  }
  thumbs.observe(a, false);
  assert.deepEqual(revoked, []);
  await part(b, "actions").children[0].onclick();
  assert.deepEqual(opened, [image.sha256]);
  await toggleQueue(b.tile);
  assert.equal(pills.size, 2);
  assert.ok(pills.items.every(item => item.region));
  for (const card of cards) {
    assert.equal(part(card, "queue").attributes["aria-pressed"], "false");
    assert.equal(part(card, "queue").textContent, "＋");
    assert.equal(part(card, "queue").hidden, false);
    assert.equal(part(card, "regions").textContent, "2区");
  }
  assert.equal(a.tile.dataset.selected, "true");
  assert.notEqual(b.tile.dataset.selected, "true");
  await openCard(b.tile);
  assert.deepEqual(opened, [image.sha256, image.sha256]);
  thumbs.observe(b, false);
  assert.deepEqual(revoked, [url]);
});

test("album: compact unsupported format and unplayed GIF have no automatic reads or native tooltips", t => {
  galleryDOM(t);
  const reads = [];
  const thumbs = createThumbnails(async request => { reads.push(request); return bitmap(); });
  t.after(() => thumbs.clear());
  const options = { thumbs, album: true };
  const gif = imageCard({ ...image, format: "gif", browserPreviewEligible: true }, options);
  const webp = imageCard({ ...image, format: "webp", pixelOpsSupported: false }, options);
  for (const card of [gif, webp]) {
    thumbs.observe(card, true);
    assert.ok(descendants(card.tile).every(node => !node.title));
    assert.equal(card.tile.dataset.id, image.sha256);
  }
  assert.equal(gif.tile.querySelector(".tile-load").attributes["aria-label"], "播放 GIF");
  assert.equal(descendants(webp.tile).find(node => node.className === "tile-placeholder").textContent, "WEBP");
  assert.deepEqual(reads, []);
});

test("P2-R02: the production album scheduler bounds 48 intersecting cards to three concurrent reads", async t => {
  const nodes = galleryDOM(t), jobs = [];
  const items = Array.from({ length: 48 }, (_, i) => ({
    ...image, sha256: i.toString(16).padStart(64, "0"), sortMs: 0,
  }));
  const gallery = createGallery({
    aux: false, call: async () => ({ items, total: 48, nextOffset: null }),
    loadImage: (_, signal) => new Promise(resolve => jobs.push({ signal, finish: () => resolve(bitmap()) })),
  });
  await nodes.overview.onclick();
  const cards = nodes.images.children.filter(node => node.className === "tile");
  assert.equal(cards.length, 48);
  for (const card of cards) nodes.visibility(card, true);
  assert.equal(jobs.length, 3);
  jobs[0].finish();
  await tick();
  assert.equal(jobs.length, 4);
  gallery.setHidden(true);
  assert.ok(jobs.slice(1).every(job => job.signal.aborted));
  jobs.slice(1).forEach(job => job.finish());
  await tick();
  assert.equal(jobs.length, 4);
  gallery.destroy();
});

test("gallery: dwell snapshots outlive LRU eviction, not intersection loss; GIFs and action controls never trigger reads", async t => {
  galleryDOM(t);
  document.body.replaceChildren();
  const calls = [], revoked = [], draws = [];
  let show, hovered, urls = 0;
  t.mock.method(globalThis, "setTimeout", (fn, delay) => {
    assert.equal(delay, 400);
    show = fn;
  });
  t.mock.method(URL, "createObjectURL", () => "blob:" + ++urls);
  t.mock.method(URL, "revokeObjectURL", url => revoked.push(url));
  document.elementFromPoint = () => hovered;
  const create = document.createElement;
  document.createElement = tag => Object.assign(create(), tag === "canvas" ? {
    getContext: () => ({ setTransform() {}, drawImage: img => draws.push(img) }),
  } : {});
  const thumbs = createThumbnails(async args => {
    calls.push(args);
    // Simulate cache pressure without allocating a 40 MiB image.
    return { ...bitmap(), blob: { size: 40 * 1024 * 1024 } };
  });
  t.after(() => thumbs.clear());
  const dwell = card => {
    hovered = card.tile.children[0];
    hovered.onpointerenter({ pointerType: "mouse", clientX: 30, clientY: 50 });
    show();
  };
  const gif = imageCard({ ...image, format: "gif", browserPreviewEligible: true }, { thumbs });
  thumbs.observe(gif, true);
  dwell(gif);
  assert.equal(gif.tile.querySelector(".tile-load").onpointerenter, undefined);
  assert.equal(calls.length, 0);
  assert.equal(document.body.children.length, 0);
  const card = imageCard(image, { thumbs, album: true });
  thumbs.observe(card, true);
  await tick();
  const cover = descendants(card.tile).find(node => node.className === "tile-cover");
  const img = cover.children[0];
  img.naturalWidth = 1200;
  img.onload();
  dwell(card);
  assert.deepEqual(draws, [img]);
  const [popup] = document.body.children;
  const [canvas, title] = popup.children;
  assert.deepEqual([canvas.width, canvas.height], [120, 240], "oriented thumbnail was drawn once");
  assert.equal(title.textContent, image.title);
  assert.deepEqual(calls, [{ sha256: image.sha256, tier: "thumb" }]);
  assert.equal(urls, 1);
  const other = imageCard({ ...image, sha256: "b".repeat(64) }, { thumbs });
  thumbs.observe(other, true);
  await tick();
  assert.deepEqual(revoked, ["blob:1"]);
  assert.equal(img.parentNode, null);
  thumbs.observe(other, false);
  assert.equal(document.body.children[0], popup, "unrelated departures do not dismiss the active canvas");
  thumbs.observe(card, false);
  assert.equal(document.body.children.length, 0);
  assert.equal(calls.length, 2);
  assert.equal(urls, 2);
  assert.equal(draws.length, 1);
});

test("aux gallery toggles only the full image directly from list rows and keeps both indicators independent of the thumbnail", async t => {
  const nodes = galleryDOM(t), calls = [], opened = [], attached = [], sources = [], notices = [];
  let gallery;
  const pills = new PillSet({
    updateModelContext: async ({ content }) => { attached.push(content); },
    onChange: () => gallery?.refreshSelection(),
  });
  pills.setConversation("A");
  await pills.add(image, region);
  gallery = createGallery({
    aux: true, hasConversation: () => true, open: sha => opened.push(sha), selection: sha => pills.selection(sha),
    toggleFull(item, source) {
      sources.push({ item, source });
      return pills.toggleFull(item, source);
    },
    loadImage: async () => bitmap(),
    notify: text => notices.push(text),
    call: async (name, args) => {
      calls.push({ name, args });
      return { items: [image], total: 1, nextOffset: null, conversationScoped: true };
    },
  });
  await gallery.refresh();
  const tile = nodes.images.children[0];
  const part = name => descendants(tile).find(el => el.className === "tile-" + name);
  const main = part("open"), order = part("queue"), regions = part("regions");
  assert.equal(tile.dataset.id, image.sha256);
  assert.match(main.attributes["aria-label"], /测试图片/);
  assert.match(order.attributes["aria-label"], /加入整图 · 测试图片/);
  assert.equal(order.type, "button");
  assert.equal(order.parentNode, tile);
  assert.equal(main.attributes["aria-pressed"], "false");
  for (const name of ["open", "meta", "title"]) assert.equal(part(name).title, undefined);
  assert.ok(descendants(part("actions")).every(node => !node.onpointerenter));
  assert.equal(part("badge").parentNode, part("frame"));
  assert.equal(order.hidden, false);
  assert.equal(order.textContent, "＋");
  assert.equal(regions.textContent, "1区");
  assert.equal(order.attributes["aria-pressed"], "false");
  nodes.visibility(tile, true);
  await tick();
  const img = part("cover").children[0];
  img.onload();
  const before = attached.length;
  selectCard(tile);
  assert.equal(tile.dataset.selected, "true");
  assert.equal(attached.length, before);
  assert.deepEqual([opened.length, sources.length], [0, 0]);
  await toggleQueue(tile);
  assert.equal(order.attributes["aria-pressed"], "true");
  assert.equal(String(order.textContent), "2");
  assert.equal(order.hidden, false);
  assert.equal(sources[0].item, image);
  assert.equal(sources[0].source.img, img);
  assert.equal(sources[0].source.transform.exifOrientation, 6);
  assert.equal(attached.at(-1).length, 2);
  nodes.visibility(tile, false);
  assert.equal(part("cover").children.length, 0);
  assert.equal(order.hidden, false);
  assert.equal(tile.dataset.selected, "true");
  await toggleQueue(tile);
  assert.equal(tile.dataset.selected, "true");
  assert.equal(order.hidden, false);
  assert.equal(order.textContent, "＋");
  assert.equal(sources[1].source, undefined);
  assert.equal(regions.hidden, false);
  assert.deepEqual(attached.at(-1), attached[0]);
  assert.equal(opened.length, 0);
  assert.deepEqual(calls.map(c => c.name), ["list"]);
  const [detail, reveal] = part("actions").children;
  assert.deepEqual(part("actions").children.map(b => b.title), ["查看详情", "打开原图位置"]);
  await detail.onclick();
  await reveal.onclick();
  assert.deepEqual(calls[1], { name: "reveal", args: { sha256: image.sha256 } });
  assert.deepEqual(notices, ["已请求打开原图位置"]);
  pills.setConversation(null);
  assert.equal(regions.hidden, true);
  assert.equal(main.attributes["aria-pressed"], "true", "gallery selection survives queue retirement");
  assert.ok(order.disabled || order.hidden);
  selectCard(tile);
  assert.deepEqual(opened, [image.sha256]);
  await openCard(tile);
  assert.deepEqual(opened, [image.sha256, image.sha256]);
  assert.equal(sources.length, 2);
  gallery.destroy();
});

test("global gallery cards open details on double-click and have one location shortcut", async t => {
  const nodes = galleryDOM(t), opened = [];
  const gallery = createGallery({
    aux: false, open: sha => opened.push(sha),
    call: async () => ({ items: [image], total: 1, nextOffset: null }),
  });
  await nodes.overview.onclick();
  const [main, actions] = nodes.images.children.find(node => node.className === "tile").children;
  assert.equal(main.attributes["aria-pressed"], "false");
  selectCard(main);
  assert.equal(main.parentNode.dataset.selected, "true");
  assert.equal(main.parentNode.querySelector(".tile-queue"), null);
  assert.deepEqual(opened, []);
  await openCard(main);
  assert.deepEqual(opened, [image.sha256]);
  assert.deepEqual(actions.children.map(b => b.attributes["aria-label"]), ["打开原图位置"]);
  assert.equal(main.attributes["aria-pressed"], "true");
  gallery.destroy();
});

test("Reveal restores lost focus, but a late reply never takes it from another control or a replacement card", async t => {
  const nodes = galleryDOM(t);
  let finish;
  const card = imageCard(image, {
    call: () => new Promise(resolve => { finish = resolve; }), notify() {},
  });
  nodes.images.append(card.tile);
  for (const next of ["body", "search", "retire"]) {
    card.reveal.focus();
    const pending = card.reveal.click();
    assert.equal(card.reveal.disabled, true);
    document.body.focus(); // Browsers blur the focused button when disabled.
    if (next === "search") nodes.query.focus();
    if (next === "retire") card.retire();
    finish();
    await pending;
    assert.equal(card.reveal.disabled, false);
    assert.equal(document.activeElement, next === "body" ? card.opener : next === "search" ? nodes.query : document.body);
  }
  assert.deepEqual(card.opener.focusOptions, { preventScroll: true });
});

test("quick delete is a localized sibling shortcut on both surfaces; revocation and retirement fence old clicks", t => {
  galleryDOM(t);
  t.after(() => setLocale("zh"));
  for (const aux of [false, true]) for (const album of [false, true]) {
    const requests = [];
    const card = imageCard(image, {
      aux, album, canDelete: true, deletion: { open: args => requests.push(args) },
      selection: () => ({ canAttach: true }), open: assert.fail, toggleFull: assert.fail, call: assert.fail,
    });
    document.body.append(card.tile);
    const [main, actions] = card.tile.children;
    const quick = actions.children.at(-1);
    assert.equal(actions.children.length, aux ? 3 : 2);
    assert.equal(main.contains(quick), false);
    assert.equal(quick.type, "button");
    assert.equal(quick.attributes["aria-haspopup"], "dialog");
    assert.equal(quick.attributes["aria-label"], "快捷删除");
    assert.equal(quick.children[0].attributes.width, album ? 14 : 16);
    assert.ok(quick.children[0].children[0].attributes.d);
    setLocale("en");
    assert.equal(quick.attributes["aria-label"], "Quick delete");
    if (album) assert.ok(descendants(card.tile).every(node => !node.title));
    setLocale("zh");
    quick.click();
    assert.equal(requests[0].sha256, image.sha256);
    assert.equal(requests[0].opener, quick);
    assert.equal(requests[0].returnFocus, quick);
    assert.equal(requests[0].signal.aborted, false);
    assert.notEqual(quick.disabled, true);
    card.setDelete(false);
    assert.equal(actions.children.length, aux ? 2 : 1);
    assert.ok(requests[0].signal.aborted);
    card.setDelete(true);
    card.setDelete(true);
    assert.equal(actions.children.length, aux ? 3 : 2);
    const replacement = actions.children.at(-1);
    quick.onclick();
    replacement.onclick();
    assert.equal(requests[1].opener, replacement);
    assert.equal(requests[1].signal.aborted, false);
    card.remove(main);
    assert.equal(requests[2].opener, main);
    assert.equal(requests[2].returnFocus, main);
    assert.equal(requests[2].signal, requests[1].signal);
    card.retire();
    assert.ok(requests[1].signal.aborted);
    replacement.onclick();
    card.remove(main);
    assert.equal(requests.length, 3);
  }
});

test("both viewers default to pan; a queued ROI is centered after EXIF and reused unrotated without a region request", async t => {
  galleryDOM(t);
  for (const aux of [false, true]) {
    const root = document.createElement("div"), reads = [], sends = [];
    let canAttach = true;
    const detail = { ...image, image, sources: [], observations: [], obsTotal: 0 };
    const viewer = createViewer({
      root, aux, call: async () => detail, selection: () => ({ canAttach }),
      attach: (...args) => sends.push(args),
      loadImage: async args => { reads.push(args); return bitmap(); },
    });
    await viewer.open(image.sha256, aux ? region : null);
    await tick();
    const nodes = descendants(root);
    const control = label => nodes.find(el => el.title === label);
    const stage = nodes.find(el => el.className === "viewer-stage");
    const outline = nodes.find(el => el.className === "viewer-outline");
    assert.equal(stage.dataset.mode, "pan");
    assert.equal(control("平移").attributes["aria-pressed"], "true");
    assert.equal(outline.hidden, !aux);
    const img = nodes.find(el => el.className === "viewer-image");
    const matrix = img.style.transform;
    viewer.suspend();
    assert.equal(root.hidden, true);
    viewer.resume();
    assert.equal(root.hidden, false);
    assert.equal(nodes.find(el => el.className === "viewer-image"), img);
    assert.equal(img.style.transform, matrix);
    if (aux) {
      // Original 160x80 → sampled 80x40 → rotated 40x80 → centered 120x240.
      assert.deepEqual(outline.style, { width: "120px", height: "240px", transform: "translate(132px,32px)" });
      const add = control("加入选区");
      assert.equal(add.disabled, false);
      await add.onclick({ currentTarget: add });
      const [item, box, source] = sends[0];
      assert.equal(item, detail);
      assert.deepEqual(box, region);
      assert.equal(source.img, nodes.find(el => el.className === "viewer-image"));
      assert.equal(source.transform.exifOrientation, 6);
      assert.equal(source.transform.zoom, 1);
      canAttach = false;
      viewer.refreshSelection();
      assert.ok(add.disabled && control("加入整图").disabled);
      await add.onclick({ currentTarget: add });
      assert.equal(sends.length, 1);
    } else assert.ok(!control("加入选区") && !control("加入整图"));
    const drag = (button, shiftKey, expected) => {
      const e = { button, shiftKey, pointerId: 1, target: stage, clientX: 20, clientY: 30, preventDefault() {} };
      stage.onpointerdown(e);
      assert.equal(stage.dataset.drag, expected);
      stage.onpointerup(e);
    };
    drag(0, false, "pan");
    drag(0, true, "box");
    assert.equal(stage.dataset.mode, "pan");
    control("框选").onclick();
    drag(0, false, "box");
    drag(1, true, "pan");
    assert.deepEqual(reads, [{ sha256: image.sha256, tier: "preview" }]);
    viewer.close();
  }
});

test("P2-11: refreshing and typing cancel stale lists immediately; late responses cannot overwrite the latest result", async t => {
  const nodes = galleryDOM(t);
  const calls = [];
  const gallery = createGallery({ aux: false, call(name, args, signal) {
    return new Promise(resolve => calls.push({ name, args, signal,
      finish: total => resolve({ total, items: total ? [image] : [], nextOffset: total > 1 ? 1 : null }),
    }));
  } });
  const old = nodes.overview.onclick();
  const replaced = gallery.refresh();
  assert.equal(calls[0].signal.aborted, true);
  nodes.query.value = "new";
  nodes.query.oninput();
  assert.equal(calls[1].signal.aborted, true);
  const latest = gallery.refresh();
  assert.equal(calls[2].args.query, "new");
  calls[2].finish(0);
  await latest;
  calls[0].finish(3);
  calls[1].finish(1);
  await Promise.all([old, replaced]);
  assert.equal(nodes.images.children.length, 0);
  assert.equal(nodes.empty.hidden, false);
  assert.equal(nodes.pages.hidden, true);
  const last = gallery.refresh();
  gallery.destroy();
  assert.equal(calls[3].signal.aborted, true);
  calls[3].finish(2);
  await last;
});

test("P2-R04: text edits invalidate both pagination controls before the 240 ms debounce", async t => {
  const nodes = galleryDOM(t);
  const requests = [];
  let fire;
  t.mock.method(globalThis, "setTimeout", (callback, ms) => {
    assert.equal(ms, 240);
    fire = callback;
  });
  const gallery = createGallery({
    aux: true, hasConversation: () => true, selection: () => ({ canAttach: false }),
    call: async (name, args) => {
      requests.push(args);
      return { conversationScoped: true, total: 120, items: [image], nextOffset: args.offset + 48 };
    },
  });
  await gallery.refresh();
  for (const key of ["query", "client", "tag", "project"]) {
    nodes.more.onclick();
    await tick();
    assert.equal(requests.at(-1).offset, 48);
    assert.equal(nodes.previous.disabled, false);
    assert.equal(nodes.more.disabled, false);
    const before = requests.length;
    nodes[key].value = key + "-new";
    nodes[key].oninput();
    assert.ok(nodes.more.disabled && nodes.previous.disabled);
    // Even a click already queued before the buttons became disabled is inert.
    nodes.more.onclick();
    nodes.previous.onclick();
    assert.equal(requests.length, before);
    await fire();
    assert.equal(requests.length, before + 1);
    assert.equal(requests.at(-1).offset, 0);
    assert.equal(requests.at(-1)[key], key + "-new");
    assert.equal(nodes.previous.disabled, true);
    assert.equal(nodes.more.disabled, false);
  }
  gallery.destroy();
});

test("P2-10: old PNG probe switches a visible thumbnail to a bounded native read exactly once", async () => {
  const sha256 = "a".repeat(64);
  const item = { sha256, format: "png", width: 3, height: 1, bytes: 3, pixelOpsSupported: null };
  for (const change of [{}, { browserPreviewEligible: false }, { sha256: "b".repeat(64) },
    { bytes: 4194305 }, { format: "gif" }, { code: "IMAGE_CORRUPT" }]) {
    const tiers = [], displayed = [];
    const error = { ...item, mimeType: "image/png", browserPreviewEligible: true, code: "IMAGE_UNSUPPORTED", ...change };
    const call = createCaller({
      async callServerTool({ arguments: { tier } }) {
        tiers.push(tier);
        if (tier === "thumb") return { isError: true, structuredContent: { ok: false, error } };
        return { structuredContent: { ok: true, data: {
          ...item, tier, mimeType: "image/png", offset: 0, nextOffset: 3, totalBytes: 3, eof: true, base64: btoa("PNG"),
        } } };
      },
    });
    const thumbnails = createThumbnails((args, signal) => readImage(call, args, signal));
    const card = { tier: previewTier(item), item, show: meta => displayed.push(meta.tier), failed: () => displayed.push("failed") };
    thumbnails.observe(card, true);
    await tick();
    if (Object.keys(change).length) {
      assert.deepEqual(tiers, ["thumb"]);
      assert.deepEqual(displayed, ["failed"]);
    } else {
      assert.deepEqual(tiers, ["thumb", "original"]);
      assert.deepEqual(displayed, ["original"]);
      thumbnails.observe(card, false);
      thumbnails.observe(card, true);
      await tick();
      assert.deepEqual(tiers, ["thumb", "original", "original"]);
    }
    thumbnails.clear();
  }
});

test("P2-11: the installed SDK sends cancellation for all four offscreen requests before unrelated calls need their slots", async t => {
  const app = new App({ name: "iris", version: "1" }, {}, { autoResize: false, webMcpBridge: false });
  const images = [], cancelled = [];
  const ok = data => ({ content: [], structuredContent: { ok: true, data } });
  const transport = {
    async start() {}, async close() {},
    async send({ id, method, params }) {
      if (method === "notifications/cancelled") cancelled.push(params.requestId);
      if (id === undefined) return;
      if (params.name === "iris_app_image") { images.push(id); return; }
      const result = method === "ui/initialize" ? { protocolVersion: params.protocolVersion,
        hostCapabilities: { serverTools: {} }, hostInfo: { name: "mock", version: "1" }, hostContext: {} } : ok(params.name);
      queueMicrotask(() => this.onmessage({ jsonrpc: "2.0", id, result }));
    },
  };
  await app.connect(transport);
  t.after(() => app.close());
  const call = createCaller(app);
  const rows = [], cards = [0, 1, 2, 3].map(i => ({
    tier: "thumb", item: { sha256: String(i).repeat(64) }, show: () => rows.push("late"), failed: () => rows.push("failed"),
  }));
  const thumbs = createThumbnails((args, signal) => readImage(call, args, signal));
  cards.forEach(c => thumbs.observe(c, true));
  await tick();
  assert.equal(images.length, 4);
  const foreground = Promise.all([call("detail"), call("open")]);
  cards.forEach(c => thumbs.observe(c, false));
  await tick();
  assert.deepEqual(cancelled, images);
  assert.deepEqual(await foreground, ["iris_app_detail", "iris_app_open"]);
  for (const id of images) transport.onmessage({ jsonrpc: "2.0", id, result: ok({}) });
  await tick();
  assert.deepEqual(rows, []);
  thumbs.clear();
});

test("P2-11: a transport ignoring abort cannot retain the local slots or release them twice on late replies", async () => {
  const started = [];
  const call = createCaller({ callServerTool({ name }, opts) {
    return new Promise(resolve => started.push({ name, signal: opts.signal, done: () =>
      resolve({ structuredContent: { ok: true, data: name } }) }));
  } });
  const controller = new AbortController();
  const stale = Promise.allSettled(Array.from({ length: 4 }, () => call("image", {}, controller.signal)));
  const next = Promise.all(Array.from({ length: 5 }, () => call("detail")));
  assert.equal(started.length, 4);
  controller.abort();
  await tick();
  assert.equal(started.length, 8);
  assert.ok(started.slice(0, 4).every(request => request.signal === controller.signal));
  assert.ok((await stale).every(request => request.reason.name === "AbortError"));
  started.slice(0, 4).forEach(request => request.done());
  await tick();
  assert.equal(started.length, 8);
  started.slice(4).forEach(request => request.done());
  await tick();
  assert.equal(started.length, 9);
  started[8].done();
  assert.deepEqual(await next, Array(5).fill("iris_app_detail"));
});

test("bridge: image bytes reassemble without duplicate Base64; invalid identities, lengths and offset loops are rejected", async () => {
  const request = { sha256: "0".repeat(64), tier: "preview" };
  const parts = [0, 1].map(i => ({
    ...request, offset: i * 3, bytes: 3, totalBytes: 6, nextOffset: (i + 1) * 3, eof: !!i,
    base64: btoa(i ? "def" : "abc"), mimeType: "image/png", scale: { p: 1, q: 3 }, exifOrientation: 7,
  }));
  const result = await readImage((name, args) => parts[args.offset / 3], request);
  assert.equal(await result.blob.text(), "abcdef");
  assert.equal(result.blob.type, "image/png");
  assert.equal(result.exifOrientation, 7);
  assert.deepEqual(result.scale, { p: 1, q: 3 });
  assert.equal(result.base64, undefined);
  for (const change of [{ sha256: "f" }, { offset: 1 }, { totalBytes: 8 }, { nextOffset: 3 },
    { mimeType: "text/html" }, { tier: "region" }, { bytes: 5 }, { eof: false }]) {
    await assert.rejects(readImage((name, { offset }) => offset ? { ...parts[1], ...change } : parts[0], request));
  }
  const controller = new AbortController();
  await assert.rejects(readImage(() => { controller.abort(); return parts[0]; }, request, controller.signal),
    { name: "AbortError" });
});
