// Optional integrated test: build assets/app.html first. IRIS_PLAYWRIGHT and
// IRIS_CHROMIUM have the same meaning as in edge-gallery.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)(process.env.IRIS_PLAYWRIGHT || "playwright");
const html = readFileSync(new URL("../../assets/app.html", import.meta.url), "utf8");

// Only the outer frame implements the host. Exercise the real inline bundle,
// pointer capture, bitmap decode, dialog top layer and model-context transport.
function host(source) {
  const frame = document.createElement("iframe");
  frame.style = "position:fixed;inset:0;width:100%;height:100%;border:none";
  const canvas = document.createElement("canvas");
  canvas.width = 160;
  canvas.height = 90;
  canvas.getContext("2d").fillRect(0, 0, 160, 90);
  const base64 = canvas.toDataURL().split(",")[1], bytes = atob(base64).length;
  const items = Array.from({ length: 8 }, (_, i) => ({
    sha256: String(i + 1).repeat(64), format: "png", width: 320, height: 180, bytes,
    title: "Image " + (i + 1), pixelOpsSupported: true, lastSeenAt: "2026-12-24T08:00:00Z",
  }));
  const conversationId = "pointer-fixture";
  const sends = window.sends = [], unexpected = window.unexpected = [];
  let version;
  addEventListener("message", ({ data, source: from }) => {
    if (from !== frame.contentWindow || data?.id === undefined) return;
    const { id, method, params } = data;
    const reply = result => from.postMessage({ jsonrpc: "2.0", id, result }, "*");
    const ok = data => reply({ content: [], structuredContent: { ok: true, data },
      _meta: { "antigravity.google/conversation_id": conversationId, "agy-iris/vault": "fixture" } });
    if (method === "ui/initialize") {
      version = params.appInfo.version;
      return reply({
        protocolVersion: params.protocolVersion, hostInfo: { name: "offline", version: "1" },
        hostCapabilities: { serverTools: {}, updateModelContext: {} },
        hostContext: { theme: "light", locale: "en-US" },
      });
    }
    if (method === "ui/update-model-context") {
      sends.push(params.content.map(part => /ref=([a-f0-9]{64})/.exec(part.text)?.[1]));
      return reply({});
    }
    const a = params.arguments;
    switch (params.name) {
      case "iris_app_open": return ok({ conversationId, version });
      case "iris_app_list": return ok({ items, total: items.length, nextOffset: null,
        conversationScoped: true, breadcrumbs: [{ kind: "root", nodeId: "root" }] });
      case "iris_app_image": return ok({ ...a, base64, bytes, totalBytes: bytes, nextOffset: bytes,
        eof: true, mimeType: "image/png", renderedSize: { width: 160, height: 90 },
        scale: { p: 1, q: 2 }, exifOrientation: 1 });
      case "iris_app_consumption": return ok({ epoch: "fixture", seq: 1, consumed: a.items.map(() => null) });
      default: unexpected.push(method + ":" + params.name);
    }
  });
  frame.srcdoc = source;
  document.body.append(frame);
}

const browser = await chromium.launch({
  ...(process.env.IRIS_CHROMIUM ? { executablePath: process.env.IRIS_CHROMIUM } : { channel: "msedge" }),
  headless: true, args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"],
});
try {
  const http = [], errors = [];
  const context = await browser.newContext({ offline: true, serviceWorkers: "block", viewport: { width: 980, height: 1080 } });
  context.setDefaultTimeout(5000);
  await context.route(/^https?:/i, route => { http.push(route.request().url()); return route.abort(); });
  await context.addInitScript(() => {
    if (window === top) return;
    window.storageAccess = [];
    for (const key of ["localStorage", "sessionStorage", "indexedDB"]) {
      Object.defineProperty(window, key, { get() { window.storageAccess.push(key); } });
    }
  });
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(error.message));
  await page.evaluate(host, html);
  await page.frameLocator("iframe").locator("#images .tile-cover img").first().waitFor();
  const f = page.frames()[1], mouse = page.mouse;
  const tiles = f.locator("#images .tile:not(.folder)"), rail = f.locator(".queue-rail");
  const grid = f.locator(".queue-dialog[open] .queue-grid");
  assert.equal(await tiles.locator(".tile-queue").count(), 8, "Run npm run build:app before testing");
  const paint = () => f.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const move = async (locator, x = .5, y = .5) => {
    const box = await locator.boundingBox();
    await mouse.move(box.x + box.width * x, box.y + box.height * y, { steps: 6 });
  };
  const cards = parent => parent.locator(".queue-card");
  const order = parent => cards(parent).evaluateAll(nodes => nodes.map(el => [
    el.dataset.instanceId, el.dataset.sha256, el.querySelector(".queue-order").textContent,
  ]));
  const ids = await tiles.evaluateAll(nodes => nodes.map(el => el.dataset.id));
  const selected = () => tiles.evaluateAll(nodes => nodes.filter(el => el.dataset.selected === "true").map(el => el.dataset.id));
  const expected = [];
  let sends = 0;
  async function delivered() {
    await page.waitForFunction(n => window.sends.length >= n, ++sends);
    await f.waitForSelector(".capture-state[data-status=attached]", { state: "attached" });
    await paint();
    const updates = await page.evaluate(() => window.sends);
    assert.equal(updates.length, sends);
    assert.deepEqual(updates.at(-1), expected);
    const snapshot = await order(rail);
    assert.deepEqual(snapshot.map(([, sha, n]) => [sha, n]), expected.map((sha, i) => [sha, String(i + 1)]));
    assert.equal(await f.locator(".queue-drag-ghost,.queue-drop-indicator,.queue-card.is-dragging,.capture-drop-active").count(), 0);
    assert.ok(await f.isHidden("#viewer"));
    return snapshot;
  }

  // Start on real whitespace between cards. Drag backwards across #2 and #1,
  // then pick up #2: the batch must still be in visual order, in one send.
  await paint();
  const second = tiles.nth(1).locator(".tile-open");
  const a = await tiles.nth(1).boundingBox(), b = await tiles.nth(2).boundingBox();
  assert.equal(a.y, b.y);
  await mouse.move((a.x + a.width + b.x) / 2, a.y + a.height * .65);
  await mouse.down();
  await move(tiles.first(), .4, .35);
  await f.waitForSelector(".pointer-marquee");
  await mouse.up();
  await f.waitForSelector(".pointer-marquee", { state: "detached" });
  // A browser text selection here would hijack the next image drag.
  assert.ok(await f.evaluate(() => getSelection().isCollapsed));
  assert.deepEqual(await selected(), ids.slice(0, 2));
  assert.equal(await cards(rail).count(), 0);

  // Escape restores the committed selection, even after the physical release
  // generates a compatibility click on the blank grid.
  const left = await tiles.nth(1).boundingBox(), right = await tiles.nth(2).boundingBox();
  await mouse.move((left.x + left.width + right.x) / 2, right.y + right.height * .55);
  await mouse.down();
  await move(tiles.nth(2), .6, .3);
  await f.waitForSelector(".pointer-marquee");
  await paint();
  assert.deepEqual(await selected(), [ids[2]]);
  await page.keyboard.press("Escape");
  await f.waitForSelector(".pointer-marquee", { state: "detached" });
  await mouse.up();
  assert.deepEqual(await selected(), ids.slice(0, 2));

  await second.hover();
  await f.waitForSelector(".hover-preview canvas");
  await f.evaluate(() => {
    // Check every frame, including active target hover and the first delivery.
    const samples = window.positions = [];
    function sample() {
      const root = document.querySelector("#capture"), capture = root.getBoundingClientRect();
      const stage = root.classList.contains("capture-drop-active") ? "over" :
        root.dataset.queued === "true" ? "queued" : "compact";
      samples.push([stage, capture.top, capture.height, document.querySelector("#gallery").getBoundingClientRect().top]);
      window.sampling = requestAnimationFrame(sample);
    }
    sample();
  });
  await mouse.down();
  await move(tiles.first().locator(".tile-open"));
  await f.waitForSelector(".queue-drag-ghost");
  assert.equal(await f.textContent(".queue-drag-ghost"), "×2");
  await page.waitForTimeout(500); // exceed the 400ms hover dwell
  assert.equal(await f.locator(".hover-preview").count(), 0);
  await move(f.locator("#capture"));
  await f.waitForSelector("#capture.capture-drop-active");
  await paint();
  assert.equal(await cards(rail).count(), 0, "hover queued the batch before release");
  await mouse.up();
  expected.push(...ids.slice(0, 2));
  await delivered();
  assert.deepEqual(await selected(), expected, "drop collapsed the selection");
  const positions = await f.evaluate(() => { cancelAnimationFrame(window.sampling); return window.positions; });
  const phases = positions.map(([stage]) => stage);
  assert.deepEqual(phases.filter((stage, i) => stage !== phases[i - 1]), ["compact", "over", "queued"]);
  const [, top, , galleryTop] = positions[0];
  for (const [stage, ...geometry] of positions) {
    const height = stage === "queued" ? 216 : 44;
    assert.deepEqual(geometry, [top, height, galleryTop + height - 44], "capture/gallery jitter: " + stage);
  }

  for (let i = 2; i < 8; i++) {
    await tiles.nth(i).hover();
    await tiles.nth(i).locator(".tile-queue").click();
    expected.push(ids[i]);
    await delivered();
  }
  const original = await order(rail);
  const instances = new Map(original.map(([id, sha]) => [sha, id]));
  assert.equal(new Set(instances.values()).size, 8);
  async function reorder(parent, from, to) {
    const source = cards(parent).nth(from), target = cards(parent).nth(to);
    const layer = parent === grid ? f.locator(".queue-dialog[open]") : f.locator("body");
    await mouse.move(1, 1); // ensure a fresh pointerenter even after resizing the dialog
    await source.locator(".queue-open").hover();
    await layer.locator(".hover-preview canvas").waitFor(); // suppression released
    await mouse.down();
    if (parent === rail) {
      const box = await rail.boundingBox();
      await mouse.move(box.x + box.width - 3, box.y + box.height * .7, { steps: 8 });
      await f.waitForFunction(() => {
        const r = document.querySelector(".queue-rail");
        return r.scrollLeft > 0 && r.scrollLeft + r.clientWidth >= r.scrollWidth - 1;
      });
    }
    await move(target, from < to ? .7 : .3);
    await layer.locator(".queue-drag-ghost").waitFor();
    await layer.locator(".queue-drop-indicator").waitFor();
    assert.ok(await source.evaluate(el => el.classList.contains("is-dragging")));
    assert.equal(await f.locator(".hover-preview").count(), 0);
    await mouse.up();
    expected.splice(to, 0, ...expected.splice(from, 1));
    const snapshot = await delivered();
    assert.deepEqual(snapshot.map(([id]) => id), expected.map(sha => instances.get(sha)));
    if (parent === grid) assert.deepEqual(await order(grid), snapshot);
  }
  await rail.evaluate(el => { el.scrollLeft = 0; });
  await paint();
  await reorder(rail, 0, 7);
  await f.click(".capture-action[aria-haspopup=dialog]");
  await grid.waitFor();
  for (const [width, columns, from, to] of [[980, 4, 7, 0], [480, 2, 0, 7]]) {
    await page.setViewportSize({ width, height: 1080 });
    await paint();
    assert.deepEqual(await order(grid), await order(rail));
    assert.equal(await grid.evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length), columns);
    await reorder(grid, from, to);
  }
  assert.deepEqual(await page.evaluate(() => window.unexpected), []);
  assert.deepEqual(errors, []);
  assert.deepEqual(http, []);
  assert.deepEqual(await f.evaluate(() => window.storageAccess), []);
  assert.deepEqual(await context.storageState(), { cookies: [], origins: [] });
  console.log("Passed: marquee, batch drop, stable drag (44→216 only on drop), 8-card rail, 4/2-column dialog, hover, 0 HTTP, 0 storage");
} finally {
  await browser.close();
}
