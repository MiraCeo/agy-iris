import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { App } from "@modelcontextprotocol/ext-apps";
import { createCaller, openFileView, applyTheme, readImage } from "../app/bridge.mjs";
import { createGallery, createThumbnails, previewTier, UrlCache } from "../app/gallery.mjs";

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

test("theme: a partial host update affects only approved color and font variables", () => {
  const vars = new Map();
  const root = { style: { setProperty: (key, value) => vars.set(key, value) }, dataset: {} };
  applyTheme({ theme: "light", styles: { variables: {
    "--color-text-info": "#666", "--font-sans": "system-ui", "--color-background-ghost": "url(invalid)",
    "--color-border-primary": "#fff", "--other": "ignored", "--font-heading": "ignored",
  } } }, root);
  applyTheme({ theme: "dark", styles: { variables: { "--color-text-info": "#abc", "--color-ring-primary": "#eee" } } }, root);
  assert.equal(root.dataset.theme, "dark");
  assert.equal(root.style.colorScheme, "dark");
  assert.deepEqual(Object.fromEntries(vars), { "--color-text-info": "#abc", "--font-sans": "system-ui",
    "--color-border-primary": "#fff", "--color-ring-primary": "#eee" });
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

function galleryDOM(t) {
  const nodes = {};
  const element = () => ({
    value: "", dataset: {}, lastChild: {}, classList: { toggle() {} },
    setAttribute() {}, removeAttribute() {}, append() {}, replaceChildren() {}, scrollIntoView() {},
  });
  const document = {
    getElementById: id => nodes[id] ??= element(),
    addEventListener() {}, removeEventListener() {}, createElement: element, createElementNS: element,
  };
  for (const [key, value] of Object.entries({ document, IntersectionObserver: class { disconnect() {} observe() {} } })) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]);
  }
  return nodes;
}

test("P2-11: refreshing and typing cancel stale lists immediately; late responses cannot overwrite the latest result", async t => {
  const nodes = galleryDOM(t);
  const calls = [];
  const gallery = createGallery({ aux: false, call(name, args, signal) {
    return new Promise(resolve => calls.push({ name, args, signal, finish: total => resolve({ total, items: [] }) }));
  } });
  const old = gallery.refresh();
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
  assert.equal(nodes.count.textContent, "0");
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
  const gallery = createGallery({ aux: false, call: async (name, args) => {
    requests.push(args);
    return { total: 120, items: [{ format: "png", sha256: "a".repeat(64), noteStatus: "none" }],
      nextOffset: args.offset + 48 };
  } });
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
