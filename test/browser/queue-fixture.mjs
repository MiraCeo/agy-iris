import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)(process.env.IRIS_PLAYWRIGHT || "playwright");
const html = readFileSync(new URL("../../assets/app.html", import.meta.url), "utf8");

// Only the outer frame implements the host. Exercise the real inline bundle,
// pointer capture, bitmap decode, dialog top layer and model-context transport.
function host({ source, prewarm }) {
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
  if (prewarm) window.warm = [];
  let version;
  addEventListener("message", ({ data, source: from }) => {
    if (from !== frame.contentWindow || data?.id === undefined) return;
    const { id, method, params } = data;
    const reply = result => from.postMessage({ jsonrpc: "2.0", id, result }, "*");
    const ok = (data, meta) => reply({ content: [], structuredContent: { ok: true, data },
      _meta: { "antigravity.google/conversation_id": conversationId, "agy-iris/vault": "fixture", ...meta } });
    if (method === "ui/initialize") {
      version = params.appInfo.version;
      return reply({
        protocolVersion: params.protocolVersion, hostInfo: { name: "offline", version: "1" },
        hostCapabilities: { serverTools: {}, updateModelContext: {} },
        hostContext: { theme: "light", locale: "en-US" },
      });
    }
    if (method === "ui/update-model-context") {
      if (prewarm) window.draft = params.content;
      sends.push(params.content.map(part => /ref=([a-f0-9]{64})/.exec(part.text)?.[1]));
      return reply({});
    }
    const a = params.arguments;
    if (prewarm) {
      if (params.name === "iris_app_open") return ok({
        conversationId, version, vaultEpoch: 1, settingsRevision: 1, capabilities: { settings: true },
      }, { "agy-iris/prewarm": 1, "agy-iris/prewarm-result": 1, "agy-iris/crop-gen": 1 });
      if (params.name === "iris_app_settings" && a.action === "get") return ok({
        revision: 1, vaultEpoch: 1, locale: "en", hoverDwellMs: 400, onboardingDismissed: true,
        vaultDir: "/fixture/vault", vaultSource: "default", vaultOverridden: false,
      });
      if (params.name === "iris_app_prewarm") {
        window.warm.push(a);
        const state = a.items.length === 1 ? "direct" : window.acceptRetry ? "ready" : "cold";
        return ok({ accepted: true, revision: a.revision, states: a.items.map(() => state) });
      }
    }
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

export async function runQueueTest(exercise, { prewarm = false } = {}) {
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
    await page.evaluate(host, { source: html, prewarm });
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

    await exercise({ page, f, mouse, tiles, rail, grid, paint, move, cards, order, ids, selected, expected, delivered });
    assert.deepEqual(await page.evaluate(() => window.unexpected), []);
    assert.deepEqual(errors, []);
    assert.deepEqual(http, []);
    assert.deepEqual(await f.evaluate(() => window.storageAccess), []);
    assert.deepEqual(await context.storageState(), { cookies: [], origins: [] });
  } finally {
    await browser.close();
  }
}
