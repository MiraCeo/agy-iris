// Optional offline UI acceptance. Point IRIS_PLAYWRIGHT at an existing
// Playwright installation; neither the App nor npm test imports Playwright.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = createRequire(import.meta.url)(process.env.IRIS_PLAYWRIGHT || "playwright");
const cwd = fileURLToPath(new URL("../../", import.meta.url));
const out = mkdtempSync(join(tmpdir(), "iris-edge-"));
const html = readFileSync(join(cwd, "assets/app.html"), "utf8");
const old = execFileSync("git", ["show", "v0.2.4:assets/app.html"], {
  cwd, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" }, encoding: "utf8", windowsHide: true,
});
console.log(out);

// Synthetic MCP host and generated fixtures only. Use the shipped script,
// CSP, iframe transport, decoders and layout without opening any local file.
function host({ source, aux, dark, mismatch }) {
  const frame = document.createElement("iframe");
  frame.style = "position:fixed;inset:0;width:100%;height:100%;border:none";
  const colors = ["#2b628c", "#267e7a", "#df9852", "#9d685f", "#667ac6"];
  const thumbs = colors.map((color, i) => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 180;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 320, 180);
    ctx.fillStyle = "#ffffff4d";
    ctx.beginPath();
    ctx.arc(95 + i * 30, 90, 70, 0, Math.PI * 2);
    ctx.fill();
    return canvas.toDataURL().split(",")[1];
  });
  const date = "2026-12-24T08:00:00Z";
  const images = Array.from({ length: 48 }, (_, i) => ({
    sha256: (i + 1).toString(16).padStart(64, "0"), format: "png", title: "水岸 · 色彩提案 " + (i + 1),
    width: 640, height: 360, bytes: 6144, lastSeenAt: date, pixelOpsSupported: true,
    noteStatus: ["overview", "verified-1:1", "none"][i % 3],
  }));
  if (aux && innerWidth === 360) images[0].originalNames = ["长".repeat(246) + ".png"];
  const folders = images.slice(0, 24).map((it, i) => ({
    kind: "conversation", group: "conversations", nodeId: "node-" + i, name: it.title,
    conversationId: String(i).padStart(8, "0") + "-1234-4123-8888-e1e210abcdef", shortId: "id-" + i,
    covers: images.slice(i, i + i % 4 + 1), count: i + 3, activity: date, current: !i,
  }));
  const cachePolicy = {
    crops: { limit: 200, source: "default" }, thumbs: { limit: 1000, source: "default" },
    thumbBytes: { limit: 64 * 1024 * 1024, source: "config" },
  };
  const calls = window.calls = { open: 0, settings: 0, consumption: 0, updateModelContext: 0, list: 0,
    health: 0, logs: 0, detail: 0, manage: 0 };
  window.imageCalls = 0;
  window.conversation = "A";
  window.failures = [];
  addEventListener("message", ({ data, source: from }) => {
    const { id, method, params } = data;
    if (from !== frame.contentWindow || id === undefined) return;
    const reply = result => from.postMessage({ jsonrpc: "2.0", id, result }, "*");
    const ok = (data, meta) => reply({ content: [], structuredContent: { ok: true, data },
      _meta: { "antigravity.google/conversation_id": window.conversation, "agy-iris/vault": "fixture", ...meta } });
    if (method === "ui/initialize") {
      window.version = params.appInfo.version;
      return reply({
        protocolVersion: params.protocolVersion, hostInfo: { name: "offline", version: "1" },
        hostCapabilities: { serverTools: {}, ...(aux && { updateModelContext: {} }) },
        hostContext: { theme: dark ? "dark" : "light", locale: "zh-CN" },
      });
    }
    if (method === "ui/update-model-context") {
      calls.updateModelContext++;
      return reply({});
    }
    const tool = params.name?.replace(/^iris_app_/, "");
    if (Object.hasOwn(calls, tool)) calls[tool]++;
    const a = params.arguments;
    switch (params.name) {
      case "iris_app_open": return ok({ conversationId: window.conversation, version: mismatch ? "older" : window.version,
        vaultEpoch: 1, settingsRevision: 1, capabilities: { settings: true } },
        { "agy-iris/governance": { aliases: 1, cacheClear: 1, metadata: 1 } });
      case "iris_app_settings": {
        if (a.action === "preview") return ok({ kind: "missing", needsCreate: true, vaultDir: a.vaultDir });
        if (a.action === "get") return ok({ revision: 1, vaultEpoch: 1, vaultSource: "default", cachePolicy,
          vaultOverridden: false, locale: "auto", hoverDwellMs: 400, vaultDir: "/fixture/vault" });
        return window.failures.push(a.action);
      }
      case "iris_app_health": {
        if (a.mode === "verify") return ok({ ok: true, checkedBlobs: 48, checkedNotes: 32, totalBytes: 294912,
          errorCount: 0, warningCount: 18, temporaryFileCount: 0,
          warnings: Array.from({ length: 18 }, (_, i) => "fixture warning " + (i + 1)) });
        return ok({ totalItems: 48, totalBlobBytes: 294912, byNoteStatus: { "verified-1:1": 16, overview: 16, none: 16 },
          cachePolicy, cropsBytes: 4096, thumbsBytes: 8192, cropSlots: { used: 8, limit: 200, protected: 0 },
          activeUploads: 0, reservedBytes: 0, committingUploads: 0, expiredUploads: 0, invalidUploads: 0,
          pending: 0, droppedEvents: 0, warnings: [] });
      }
      case "iris_app_logs": {
        if (a.cursor != null && a.cursor !== "next-page") window.failures.push(a.cursor);
        const items = Array.from({ length: a.cursor ? 2 : 100 }, (_, i) => ({
          recordedAt: date, event: i % 2 ? "overview" : "inspect", source: "app", ok: true, durationMs: 15, bytes: 6144,
        }));
        return ok({ items, nextCursor: a.cursor ? null : "next-page", total: 102, invalid: 0 });
      }
      case "iris_app_consumption": return ok({ epoch: "fixture", seq: 1, consumed: a.items.map(() => null) });
      case "iris_app_reveal":
        window.revealed = a.sha256;
        return ok({});
      case "iris_app_list": {
        window.lastList = a;
        const album = images.map((image, i) => ({
          ...image, userTitle: image.title, sortMs: Date.parse(date) - Math.floor(i / 16) * 86400000,
          groupKey: "b", groupLabel: "项目 B",
        }));
        if (a.groupBy === "project") album.splice(0, 0, { ...album[0], groupKey: "a", groupLabel: "项目 A" });
        const scoped = a.scope === "conversation";
        const data = {
          items: a.query === "empty" || scoped && (!window.conversation || window.emptyThread) ? [] : a.view === "folders" ? folders :
            a.groupBy ? album.slice(0, 48) : images,
          nextOffset: null, conversationScoped: scoped && !!window.conversation, aliasRevision: 1,
          breadcrumbs: [{ kind: "root", nodeId: "root" }, ...folders.filter(folder => folder.nodeId === a.nodeId)],
          groupCounts: { projects: 0, conversations: 24, unlinked: 0 },
        };
        if (a.searchIn) {
          if (a.offset === 0) return ok({ ...data, items: [], total: 0, snapshotId: "s",
            scanned: 8, totalCandidates: 48, nextOffset: 8, scanComplete: false });
          if (!window.stalled) { window.stalled = true; return; }
          Object.assign(data, { scanned: 48, totalCandidates: 48, scanComplete: true });
        }
        return ok({ ...data, total: data.items.length });
      }
      case "iris_app_image": {
        window.imageCalls++;
        const base64 = thumbs[parseInt(a.sha256, 16) % thumbs.length], bytes = atob(base64).length;
        return ok({ ...a, base64, bytes, totalBytes: bytes, nextOffset: bytes, eof: true, mimeType: "image/png",
          renderedSize: { width: 320, height: 180 }, scale: { p: 1, q: 2 },
          exifOrientation: a.sha256 === images[0].sha256 && window.lastList.groupBy ? 6 : 1 });
      }
      case "iris_app_detail": {
        if (window.holdDetail) { window.reading = true; return; }
        const image = images.find(it => it.sha256 === a.sha256);
        return ok({ ...image, image, userTitle: image.title, noteRev: "a".repeat(64), metadataTruncated: {},
          sources: [{ client: "test", originalName: "底部.png" }],
          obsTotal: 6, observations: images.slice(0, 6).map(it => ({
            level: "overview", region: "full", recordedAt: date, text: it.title,
          })) });
      }
      default: window.failures.push(method + ":" + params.name);
    }
  });
  frame.srcdoc = source;
  document.body.append(frame);
}

const browser = await chromium.launch({
  channel: "msedge", headless: true, ignoreDefaultArgs: ["--hide-scrollbars"],
  args: ["--disable-background-networking", "--disable-component-update", "--host-resolver-rules=MAP * ~NOTFOUND"],
});
const report = { version: browser.version(), sha256: createHash("sha256").update(html).digest("hex"),
  http: [], cases: [], touch: [], workspaces: [] };

async function offlineContext(width, height, hasTouch = false) {
  const context = await browser.newContext({ offline: true, serviceWorkers: "block", viewport: { width, height }, hasTouch });
  await context.route(/^https?:/i, route => { report.http.push(route.request().url()); return route.abort(); });
  context.setDefaultTimeout(4500);
  return context;
}

// Visibility alone misses opacity:0 and a sibling blocking pointer events.
async function checkPencil(folder, expected) {
  const state = await folder.locator(".alias-rename").evaluate(button => {
    const style = getComputedStyle(button);
    const rect = button.getBoundingClientRect();
    return [Number(style.opacity), style.pointerEvents !== "none",
      button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))];
  });
  assert.deepEqual(state, expected ? [1, true, true] : [0, false, false]);
}

async function noOverflow(f, selectors) {
  const overflow = await f.evaluate(selectors => ["html", "#top", "main", ...selectors].filter(selector => {
    const el = document.querySelector(selector);
    return !el?.clientWidth || el.scrollWidth > el.clientWidth || el.getBoundingClientRect().right > innerWidth + 1;
  }), selectors);
  assert.deepEqual(overflow, []);
}

// P2-04: no mouse movement, focus or first tap on the card to reveal its buttons.
async function checkTouch(aux) {
  const context = await offlineContext(360, 720, true);
  const tag = (aux ? "aux" : "global") + "-touch-360x720";
  try {
    const page = await context.newPage(), errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.evaluate(host, { source: html, aux });
    const f = page.frameLocator("iframe");
    await f.locator(".tile").first().waitFor();
    if (aux) await f.locator("#up").tap();
    const folder = f.locator("[data-layout=grid] .folder").first();
    await folder.waitFor();
    assert.ok(await folder.evaluate(el => !el.matches(":hover,:focus-within")));
    await checkPencil(folder, true);
    await folder.locator(".alias-rename").tap();
    await f.locator(".alias-cancel").tap();
    await f.locator(".alias-dialog").waitFor({ state: "hidden" });
    await f.locator("#overview").tap();
    const tiles = f.locator("[data-layout=album] .tile");
    await tiles.first().locator("img").waitFor();
    const actions = tiles.first().locator(".tile-actions");
    const buttons = await actions.evaluate(el => {
      const style = getComputedStyle(el);
      if (!matchMedia("(hover: none)").matches || el.closest(".tile").matches(":hover,:focus-within") ||
          style.opacity !== "1" || style.pointerEvents === "none") return [];
      return [...el.children].map(button => {
        const { left, top, width, height } = button.getBoundingClientRect();
        const target = document.elementFromPoint(left + width / 2, top + height / 2);
        return button.contains(target) && button.getAttribute("aria-label");
      });
    });
    assert.deepEqual(buttons, aux ? ["查看详情", "打开原图位置"] : ["打开原图位置"]);
    await page.screenshot({ path: join(out, tag + ".png") });
    await actions.locator('[aria-label="打开原图位置"]').tap();
    await page.waitForFunction(() => window.revealed);
    assert.equal(await page.evaluate(() => window.revealed), "1".padStart(64, "0"));
    assert.equal(await f.locator("#viewer").isVisible(), false);
    if (aux) {
      await tiles.nth(1).locator('[aria-label="查看详情"]').tap();
      await f.locator(".viewer-stage img").waitFor();
      assert.equal(await f.locator("#capture").getAttribute("data-queued"), "false");
    }
    assert.deepEqual(await page.evaluate(() => window.failures), []);
    assert.deepEqual(errors, []);
    report.touch.push({ tag, buttons });
    console.log(tag, "hover:none", buttons);
  } finally { await context.close(); }
}

async function check(width, height, aux) {
  const context = await offlineContext(width, height);
  const errors = [], tag = (aux ? "aux-" : "global-") + width + "x" + height;
  let page, f;
  const paint = () => f.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const shot = name => page.screenshot({ path: join(out, tag + "-" + name + ".png"), animations: "disabled" });
  const start = async source => {
    page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    await page.evaluate(host, { source, aux, dark: width === 900 });
    await page.frameLocator("iframe").locator(".tile").first().waitFor();
    f = page.frames()[1];
    await paint();
  };
  const layout = async key => {
    if (width < 620) await f.click("#filter-toggle");
    await f.click("#" + key);
    if (width < 620) await page.keyboard.press("Escape");
    await paint();
  };
  const measure = () => f.evaluate(() => {
    const get = id => document.getElementById(id);
    const pane = get("gallery-scroll");
    const tiles = [...document.querySelectorAll(".tile")].map(n => n.getBoundingClientRect());
    const top = Math.max(0, pane?.getBoundingClientRect().top ?? 0);
    return {
      height: tiles[0].height, visible: tiles.filter(r => r.top >= top && r.bottom <= innerHeight).length,
      in600: tiles.filter(r => r.bottom <= tiles[0].top + 600).length,
      stage: get("capture").offsetHeight, toolbar: get("scope").getBoundingClientRect().y,
      fixed: getComputedStyle(document.body).overflowY === "hidden", top,
      overflow: pane && pane.scrollWidth - pane.clientWidth,
      y: pane?.scrollTop || scrollY,
    };
  });
  const checkAlbum = async () => {
    assert.deepEqual(await f.locator("#scope button").allTextContents(), ["文件夹", "总览"]);
    assert.equal(await f.isVisible("#home"), aux);
    assert.equal(await f.textContent("#crumbs"), aux ? "资料库›当前对话" : "资料库");
    assert.ok(await f.evaluate(() => {
      const address = document.getElementById("address"), style = getComputedStyle(address);
      return style.backgroundColor !== "rgba(0, 0, 0, 0)" && parseFloat(style.borderRadius) >= 6 &&
        address.getBoundingClientRect().top >= document.getElementById("query").getBoundingClientRect().bottom &&
        [...document.querySelectorAll("#nav > button")].every(button => {
          const css = getComputedStyle(button);
          return css.borderWidth === "0px" && css.backgroundColor === "rgba(0, 0, 0, 0)" && button.querySelector("svg");
        });
    }));
    // Focus the frame before counting: a window focus is itself a host
    // identity notification. The local refresh must issue only a list read.
    await f.focus("#nav-refresh");
    await paint();
    const calls = await page.evaluate(() => window.calls);
    await f.click("#nav-refresh");
    await page.waitForFunction(n => window.calls.list > n, calls.list);
    await f.waitForSelector("#nav-refresh:enabled");
    await paint();
    assert.equal(await page.evaluate(() => window.lastList.refresh), true);
    assert.deepEqual(await page.evaluate(() => window.calls), { ...calls, list: calls.list + 1 });
    await shot("navigation");
    if (width === 360) {
      await noOverflow(f, ["#gallery", "#nav", "#address", "#crumbs"]);
      await f.click("#settings-toggle");
      await f.waitForSelector("#settings-back:enabled");
      assert.equal(await f.getAttribute("body", "data-page"), "settings");
      assert.equal(await f.getAttribute("#settings-toggle", "aria-current"), "page");
      assert.ok(await f.isDisabled("#refresh"));
      assert.ok(await f.isHidden("#gallery") && await f.isHidden("#capture"));
      await noOverflow(f, ["#settings", "#settings-content"]);
      if (aux) {
        assert.ok(await f.isHidden("#health-toggle"));
        assert.equal(await f.locator("#health > *").count(), 0);
        assert.ok(await f.isHidden("#settings-nav"));
        assert.equal(await f.locator("#settings-content > section:visible").count(), 3);
        assert.match(await f.textContent("#settings-budget"), /请在完整版的「健康与日志」中清理缓存/);
        await f.locator("#hover-dwell").scrollIntoViewIfNeeded();
      } else {
        await f.click("#settings-nav-cache");
        await f.waitForSelector("#settings-health");
      }
      await noOverflow(f, ["#settings", "#settings-content"]);
      await shot("settings");
      await f.click("#settings-back");
      await f.waitForSelector("#gallery .tile");
      await paint();
      assert.equal(await f.isVisible("#capture"), aux);
      assert.ok(await f.isEnabled("#refresh"));
      assert.equal(await page.evaluate(() => window.calls.list), calls.list + 1);
      assert.equal(await page.evaluate(() => window.calls.health + window.calls.logs), 0);
      await noOverflow(f, ["#nav", "#address", "#crumbs"]);
    }
    await f.click("#overview");
    await f.waitForSelector('[data-layout=album] .tile img');
    await paint();
    assert.equal(await f.isVisible("#trail"), false);
    assert.equal(await f.locator("#trail").count(), 1);
    assert.equal(await f.isVisible("#layout"), false);
    assert.equal(await f.locator("#images .tile-meta, #images [title]").count(), 0);
    assert.equal(await f.locator("#images .group").count(), 3);
    assert.equal((await measure()).overflow, 0);
    const size = await f.locator(".tile").first().evaluate(tile => {
      const rect = tile.getBoundingClientRect();
      return { width: rect.width, height: rect.height, gap: getComputedStyle(tile.parentNode).gap,
        fit: getComputedStyle(tile.querySelector("img")).objectFit };
    });
    assert.equal(size.fit, "cover");
    assert.equal(size.width, size.height);
    assert.equal(size.gap, aux ? "4px" : "6px");
    assert.ok(size.width >= (aux ? 88 : 110) && size.width <= (aux ? 96 : 128), JSON.stringify(size));
    await shot("album");
    if (width === 360 && height === 720 || width === 1280 && height === 800) {
      const first = f.locator(".tile-open").first();
      await page.mouse.move(0, 0);
      await f.waitForFunction(() => document.querySelector(".tile img")?.naturalWidth);
      await paint();
      await first.evaluate(el => el.addEventListener("pointerenter", () => {
        const start = performance.now();
        const observer = new MutationObserver(() => {
          if (!document.querySelector(".hover-preview canvas")) return;
          window.dwellMs = performance.now() - start;
          observer.disconnect();
        });
        observer.observe(document.body, { childList: true });
      }, { capture: true, once: true }));
      await first.hover();
      const reads = await page.evaluate(() => window.imageCalls);
      await f.waitForSelector(".hover-preview canvas");
      size.dwellMs = await f.evaluate(() => window.dwellMs);
      size.canvas = await f.locator(".hover-preview canvas").evaluate(c => [c.width, c.height]);
      size.extraReads = (await page.evaluate(() => window.imageCalls)) - reads;
      assert.ok(size.dwellMs >= 395, "400 ms dwell must not fire early");
      assert.deepEqual(size.canvas, [135, 240]);
      assert.equal(size.extraReads, 0, "EXIF dwell reuses the existing bitmap");
      await shot("album-preview");
      await page.mouse.move(0, 0);
      if (width < 620) await f.click("#filter-toggle");
      await f.selectOption("#groupBy", "project");
      if (width < 620) await page.keyboard.press("Escape");
      await f.waitForSelector(".group:text('项目 B')");
      await paint();
      const copies = f.locator(".tile").filter({ has: f.locator('[aria-label*="提案 1 ·"]') });
      assert.equal(await copies.count(), 2);
      if (aux) {
        // Exercise the lower bound in the actual browser, including the
        // current OS scrollbar gutter (not a fixed platform assumption).
        const chrome = await f.evaluate(() => innerWidth - document.getElementById("gallery-scroll").clientWidth);
        await page.setViewportSize({ width: chrome + 364, height });
        await paint();
        const before = await measure();
        await first.click();
        await f.waitForSelector(".queue-rail img:not([hidden])");
        await paint();
        const after = await measure();
        assert.deepEqual([before.stage, after.stage, after.toolbar], [216, 216, before.toolbar]);
        assert.deepEqual(await copies.locator(".tile-number").allTextContents(), ["1", "1"]);
        assert.equal(await copies.locator('[aria-pressed=true]').count(), 2);
        assert.equal(await f.locator(".queue-rail .queue-open").count(), 1);
        await first.hover();
        const dimensions = await copies.first().evaluate(tile => {
          const rect = el => el.getBoundingClientRect();
          const badge = rect(tile.querySelector(".tile-number")), actions = tile.querySelector(".tile-actions");
          return [rect(tile).width, rect(tile).height, badge.width, badge.height, badge.left - rect(tile).left,
            rect(actions).left - badge.right, getComputedStyle(actions).opacity,
            ...Array.from(actions.children, el => [rect(el).width, rect(el).height, rect(el.querySelector("svg")).width])];
        });
        assert.deepEqual(dimensions, [88, 88, 18, 18, 4, 12, "1", [24, 24, 14], [24, 24, 14]]);
        size.minimum = dimensions;
        await shot("album-selected-88");
        await copies.last().locator(".tile-open").click();
        await f.waitForSelector("#capture[data-queued=false]");
        assert.equal(await copies.locator('[aria-pressed=true]').count(), 0);
        await page.setViewportSize({ width, height });
        await paint();
      }
      if (width === 360) {
        const second = copies.last();
        await second.evaluate(el => {
          const pane = document.getElementById("gallery-scroll");
          pane.scrollTop += el.getBoundingClientRect().top - pane.getBoundingClientRect().top - 3;
        });
        await paint();
        const position = (await measure()).y;
        assert.ok(position > 90);
        await second.locator(aux ? ".tile-actions button" : ".tile-open").first().click();
        await f.waitForSelector(".viewer-stage img");
        await f.click("#refresh");
        await f.waitForSelector("#refresh:enabled");
        await page.keyboard.press("Escape");
        await f.waitForSelector("#gallery-scroll .tile");
        await paint();
        assert.equal((await measure()).y, position);
        assert.ok(await f.evaluate(() => document.activeElement.closest(".tile")?.dataset.id.startsWith("b\0")));
      }
    }
    await f.click("#folders");
    await f.waitForSelector("#trail");
    await paint();
    assert.equal(await f.isDisabled("#back"), true);
    return size;
  };
  const checkEmpty = async () => {
    for (const id of [null, "empty"]) {
      await page.evaluate(id => { window.conversation = id; window.emptyThread = true; }, id);
      await f.evaluate(() => window.dispatchEvent(new Event("focus")));
      await f.waitForSelector(id ? "#empty strong:text('当前对话还没有图片')" : "#empty strong:text('尚未关联对话')");
      await paint();
      assert.equal(await f.isVisible("#home"), !!id);
      assert.equal(await f.textContent("#crumbs"), "资料库›当前对话");
      assert.equal(await page.evaluate(() => window.lastList.scope), "conversation");
      assert.equal(await page.evaluate(() => "nodeId" in window.lastList), false);
      assert.equal(await f.isDisabled("#back"), true);
      assert.equal(await f.isDisabled("#forward"), true);
      await shot(id ? "empty" : "no-host");
      assert.equal(await f.locator("#capture").evaluate(el => el.offsetHeight), 216);
      if (!id) {
        await f.click("#empty button");
        await f.waitForSelector(".folder");
        assert.equal(await f.textContent("#crumbs"), "资料库");
      }
    }
    await page.evaluate(() => { window.conversation = "A"; window.emptyThread = false; });
    await f.evaluate(() => window.dispatchEvent(new Event("focus")));
    await f.waitForSelector(".tile-open");
    await paint();
  };
  try {
    await start(old);
    if (!aux) await f.click("#all");
    await layout("list");
    const baseline = await measure();
    await page.close();

    await start(html);
    const album = await checkAlbum();
    if (aux && width === 360 && height === 720) await checkEmpty();
    if (aux) await f.click("#up");
    await f.waitForSelector(".tile-mosaic img");
    await paint();
    const grid = await measure();
    assert.equal(grid.fixed, height >= 540);
    assert.equal(grid.overflow, 0);
    assert.equal(await f.textContent(".group"), "对话 24");
    assert.ok(await f.evaluate(() => getComputedStyle(document.querySelector(".tile-frame"), "::before").clipPath.startsWith("polygon")));
    await shot("folders");
    if (width === 1280 && height === 800) {
      const folder = f.locator(".folder").first();
      await page.mouse.move(0, 0);
      await checkPencil(folder, false);
      await folder.locator(".tile-open").hover();
      await checkPencil(folder, true);
      await page.mouse.move(0, 0);
      await folder.locator(".tile-open").focus();
      await page.keyboard.press("Tab");
      assert.ok(await folder.locator(".alias-rename").evaluate(el => el.matches(":focus-visible")));
      await checkPencil(folder, true);
      await page.keyboard.press("Enter");
      await f.waitForSelector(".alias-dialog[open]");
      await page.keyboard.press("Escape");
      await f.waitForSelector(".alias-dialog", { state: "hidden" });
    }
    await f.click("#filter-toggle");
    await paint();
    const panel = await f.evaluate(() => {
      const rect = document.querySelector(innerWidth < 620 ? "#facets" : "#filters").getBoundingClientRect();
      const deep = document.querySelector("#deep");
      return [rect.top >= 0, rect.bottom <= innerHeight, deep.disabled, deep.offsetWidth < 22, deep.offsetWidth > 0];
    });
    assert.ok(panel.every(Boolean), JSON.stringify(panel));
    assert.equal((await measure()).top, grid.top);
    await shot("filters");
    await page.keyboard.press("Escape");
    assert.equal(await f.evaluate(() => document.activeElement.id), "filter-toggle");
    await f.click("#filter-toggle");
    await page.mouse.click(4, 75);
    assert.equal(await f.isVisible("#filters"), false);
    assert.equal(await f.evaluate(() => document.activeElement.id), "filter-toggle");
    await layout("list");
    const folder = await measure();
    assert.equal(folder.height, 52);
    assert.equal(folder.in600, 11);
    assert.ok(folder.visible > grid.visible, JSON.stringify({ folder, grid }));
    assert.equal(folder.overflow, 0);
    const id = await f.locator(".folder-thread").first().evaluate(el => [el.textContent, el.scrollWidth <= el.clientWidth]);
    assert.deepEqual(id, ["会话 ID：00000000-1234-4123-8888-e1e210abcdef", width > 360]);
    await shot("threads");
    await f.click(aux ? "#home" : ".tile-open");
    await f.waitForSelector(".tile:not(.folder) img");
    await paint();
    if (width === 360) await noOverflow(f, ["#nav", "#address", "#crumbs"]);
    const rows = await measure();
    assert.equal(rows.height, 46);
    assert.equal(rows.in600, 13);
    assert.equal(rows.in600, baseline.in600);
    assert.ok(rows.visible >= baseline.visible - 1, JSON.stringify({ rows, baseline }));
    assert.equal(rows.overflow, 0);
    assert.equal(await f.isVisible("#pages"), false);
    await shot("images");
    if (aux) {
      assert.equal(rows.stage, height < 600 ? 194 : 216);
      await f.click(".tile-open");
      await f.waitForSelector(".queue-rail img:not([hidden])");
      await paint();
      const queued = await measure();
      assert.equal(queued.stage, rows.stage);
      assert.equal(queued.toolbar, rows.toolbar);
      await shot("queued");
      if (width === 620) {
        await f.click(".capture-action[aria-haspopup=dialog]");
        await f.hover("dialog .queue-open");
        await f.waitForSelector("dialog .hover-preview canvas");
        await page.keyboard.press("Escape");
        assert.ok(await f.isVisible("dialog[open]"));
        assert.equal(await f.isVisible(".hover-preview"), false);
        await page.keyboard.press("Escape");
        await f.waitForSelector("dialog", { state: "hidden" });
      }
    }
    await f.evaluate(() => {
      const pane = document.getElementById("gallery-scroll");
      (getComputedStyle(pane).overflowY === "auto" ? pane : window).scrollTo(0, 360);
    });
    await paint();
    const scrolled = await measure();
    assert.equal(scrolled.y, 360);
    assert.equal(scrolled.toolbar, rows.toolbar - (rows.fixed ? 0 : 360));
    // Use a fully visible target so automation doesn't scroll before pointerdown.
    const button = f.locator(aux ? '.tile-actions [aria-label="查看详情"]' : ".tile-open").nth(8);
    await button.click();
    await f.waitForSelector(".viewer-stage img");
    await paint();
    const detail = await f.evaluate(() => {
      const info = document.querySelector(".viewer-info");
      const narrow = getComputedStyle(info).overflowY === "visible";
      if (narrow) scrollTo(0, document.body.scrollHeight);
      else info.scrollTop = info.scrollHeight;
      const sources = document.querySelector(".viewer-source");
      return { narrow, offset: narrow ? scrollY : info.scrollTop, bottom: sources.getBoundingClientRect().bottom };
    });
    assert.equal(detail.narrow, width < 800);
    assert.ok(detail.offset > 0 && detail.bottom <= height + 1, JSON.stringify(detail));
    await shot("detail");
    if (width === 620) {
      await f.click("#refresh");
      await f.waitForSelector("#refresh:enabled");
    }
    await page.keyboard.press("Escape");
    await f.waitForSelector("#gallery-scroll");
    await paint();
    assert.equal((await measure()).y, 360);
    assert.ok(await f.evaluate(() => document.activeElement.closest(".tile")?.dataset.id.endsWith("09")));
    if (aux && width === 360 && height === 720) {
      for (const [h, locked] of [[540, false], [552, false], [580, true], [720, true]]) {
        await page.setViewportSize({ width, height: h });
        await paint();
        const m = await measure();
        assert.equal(m.fixed, locked, JSON.stringify(m));
        assert.equal(m.stage, h < 600 ? 194 : 216);
      }
      // The document scroll origin can round a half-pixel toolbar edge.
      assert.ok(Math.abs((await measure()).y - 360) <= 1);
    }
    if (aux && width === 360) {
      // P2-04: trigger a real pending draft by leaving and returning to A.
      for (const id of ["B", "A"]) {
        await page.evaluate(next => { window.conversation = next; }, id);
        await f.evaluate(() => window.dispatchEvent(new Event("focus")));
        await f.waitForSelector(id === "B" ? "#capture[data-queued=false]" : ".capture-state[data-status=pending]");
        await f.waitForSelector(".tile");
        await paint();
      }
      const pending = await measure();
      assert.equal(pending.stage, rows.stage);
      assert.equal(pending.toolbar, rows.toolbar);
      assert.equal(await f.textContent(".capture-retry"), "重新添加");
      assert.ok(await f.locator(".capture-heading").evaluate(el =>
        el.offsetHeight === 36 && el.scrollWidth <= el.clientWidth &&
        [...el.querySelectorAll("strong,.capture-state")].every(n => n.clientWidth > 0 &&
          getComputedStyle(n).whiteSpace === "nowrap" && getComputedStyle(n).textOverflow === "ellipsis") &&
        [...el.querySelectorAll(".capture-action")].every(n => n.clientWidth >= n.scrollWidth)));
      await shot("pending");

      if (height === 480) {
        // P2-06: a 250-character filename is clamped, never its metadata.
        await page.setViewportSize({ width, height: 300 });
        await paint();
        await f.hover(".queue-rail .queue-open");
        await f.waitForSelector(".hover-preview canvas");
        assert.ok(await f.locator(".hover-preview").evaluate(el => {
          const [image, title, info] = el.children;
          const bounds = el.getBoundingClientRect(), bottom = info.getBoundingClientRect().bottom;
          return bounds.top >= 6 && bounds.bottom <= innerHeight - 6 && image.clientHeight > 0 &&
            image.clientHeight < 240 && title.textContent.length === 250 &&
            title.clientHeight === 2 * parseFloat(getComputedStyle(title).lineHeight) &&
            info.textContent === "640 × 360 · 6 KiB" && bottom <= bounds.bottom && info.clientHeight > 0;
        }));
        await shot("preview-360x300");
      }
    }
    if (width === 900) {
      await button.click();
      await f.waitForSelector(".viewer-stage img");
      await page.evaluate(() => { window.holdDetail = true; });
      await f.click("#refresh");
      await page.waitForFunction(() => window.reading);
      await page.evaluate(useFocus => {
        window.conversation = "B";
        if (!useFocus) document.querySelector("iframe").contentWindow.postMessage({
          jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "light" },
        }, "*");
      }, aux);
      if (aux) await f.evaluate(() => window.dispatchEvent(new Event("focus")));
      await f.waitForSelector("#gallery-scroll .tile");
      await paint();
      assert.equal((await measure()).y, 0);
      assert.ok(await f.isDisabled("#back"));
      assert.equal(await f.getAttribute("#folders", "aria-pressed"), "true");
      assert.equal(await page.evaluate(() => window.lastList.refresh), undefined);
    }
    if (width === 620 || width === 1280 && height === 800) {
      await f.evaluate(() => document.getElementById("gallery-scroll").scrollTop = 0);
      await layout("grid");
      await page.mouse.move(0, 0);
      await f.waitForSelector(".tile-cover img");
      await paint();
      const action = f.locator(".tile-actions").first();
      assert.equal(await action.evaluate(el => getComputedStyle(el).opacity), "0");
      await f.hover(".tile-open");
      assert.equal(await action.evaluate(el => getComputedStyle(el).opacity), "1");
      const reads = await page.evaluate(() => window.imageCalls);
      await f.waitForSelector("body > .hover-preview canvas");
      assert.equal(await page.evaluate(() => window.imageCalls), reads);
      await shot("preview");
      await action.locator("button").first().hover();
      assert.equal(await f.isVisible(".hover-preview"), false);
      if (width === 620) {
        const tile = f.locator(".tile").first();
        await tile.evaluate(el => {
          const pane = document.getElementById("gallery-scroll");
          pane.scrollTop += el.getBoundingClientRect().top - pane.getBoundingClientRect().top + 100;
        });
        await paint();
        await layout("list");
        const visible = await tile.evaluate(el => el.getBoundingClientRect().bottom -
          document.getElementById("gallery-scroll").getBoundingClientRect().top);
        assert.ok(Math.abs(visible - 16) <= 1, "the grid anchor must stay visible after switching to list");
      }
      await f.fill("#query", "empty");
      await f.waitForSelector("#empty");
      assert.ok(await f.locator("#gallery-scroll").evaluate(el => el.scrollHeight === el.clientHeight));
      await f.click("#filter-toggle");
      await f.check("#deep");
      await f.waitForSelector("#checked:text('已检查 8 / 48 张')");
      assert.equal((await f.locator("#scan").boundingBox()).height, 28);
      await f.click("#stop");
      assert.equal(await f.textContent("#checked"), "已停止 · 8/48");
      await f.click("#stop");
      await f.waitForSelector("#scan", { state: "hidden" });
      await f.fill("#query", "未提交");
      assert.equal(await f.innerText("#run-search"), "按 Enter 搜索");
      assert.equal(await page.evaluate(() => window.lastList.query), "empty");
    }
    assert.deepEqual(await page.evaluate(() => window.failures), []);
    assert.deepEqual(errors, []);
    const result = { tag, baseline, grid, folder, rows, detail, album };
    report.cases.push(result);
    console.log(tag, "visible", baseline.visible, "->", rows.visible, "per 600px", baseline.in600, "->", rows.in600);
  } catch (error) {
    console.error(tag, errors, await measure().catch(() => null));
    await shot("failure");
    throw error;
  } finally { await context.close(); }
}

async function checkWorkspace(width, height) {
  const tag = "workspace-" + width + "x" + height;
  const context = await offlineContext(width, height);
  const page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const shot = name => page.screenshot({ path: join(out, tag + "-" + name + ".png"), animations: "disabled" });
  const desktop = height > 500, mismatch = width === 1920;
  try {
    await page.evaluate(host, { source: html, aux: false, mismatch });
    await page.frameLocator("iframe").locator(".folder").first().waitFor();
    const f = page.frames()[1];
    const focus = selector => f.evaluate(s => document.activeElement.matches(s), selector);
    const viewerState = () => f.evaluate(() => {
      const get = selector => document.querySelector(selector), img = get(".viewer-stage img");
      return { src: img.src, transform: img.style.transform, zoom: get(".viewer-reading").textContent,
        roi: get(".viewer-status").textContent, outline: get(".viewer-outline").style.cssText,
        draft: get(".metadata-userTitle").value, scroll: get(".viewer-info").scrollTop };
    });
    assert.equal(await page.evaluate(() => window.version), "0.4.1");
    assert.ok(await f.isHidden("#boot"));
    assert.equal(await page.evaluate(() => window.calls.health + window.calls.logs), 0);
    let before, settingsCalls;
    if (desktop) {
      await f.click(".folder .tile-open");
      await f.click(".tile:not(.folder) .tile-open");
      await f.waitForSelector(".viewer-stage img");
      await f.click('.viewer-toolbar [aria-label="放大"]');
      await f.click('.viewer-toolbar [aria-label="框选"]');
      const stage = await f.locator(".viewer-stage").boundingBox();
      const x = stage.x + stage.width / 2, y = stage.y + stage.height / 2;
      await page.mouse.move(x - 90, y - 65);
      await page.mouse.down();
      await page.mouse.move(x + 50, y + 35, { steps: 5 });
      await page.mouse.up();
      await f.waitForSelector(".viewer-outline");
      await f.click(".metadata-edit");
      await f.fill(".metadata-userTitle", "未保存的标题");
      await f.locator(".viewer-info").evaluate(el => el.scrollTop = 240);
      before = await viewerState();
      assert.equal(before.zoom, "125%");
      assert.match(before.roi, /^选区 /);
      assert.ok(before.scroll > 0);
      await f.click("#settings-toggle");
      await f.waitForSelector("#settings-back:enabled");
      const nav = await f.locator("#settings-nav").boundingBox();
      const content = await f.locator("#settings-content").boundingBox();
      assert.ok(nav.width >= 200 && nav.width <= 240 && content.x > nav.x + nav.width &&
        content.width > 0 && content.width <= 840);
      await f.fill("#vault-dir", "/fixture/draft");
      await f.click("#vault-preview");
      await f.check("#vault-create");
      assert.ok(await f.isEnabled("#vault-switch"));
      await shot("settings");
      await f.click("#settings-nav-cache");
      settingsCalls = await page.evaluate(() => window.calls.settings);
      await f.click("#settings-health");
    } else await f.click("#health-toggle");
    await f.waitForSelector(".health-more:enabled");
    assert.equal(await f.getAttribute("#health-toggle", "aria-current"), "page");
    assert.ok(await f.isDisabled("#refresh"));
    assert.ok(await f.isHidden("#boot") && await f.isHidden("#gallery") &&
      await f.isHidden("#settings") && await f.isHidden("#viewer"));
    if (desktop) {
      assert.ok(await focus(".health-maintenance"));
      assert.ok(await f.locator(".clear-both").evaluate(el => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.left + 12, r.top + 12));
      }));
    }
    const bounds = () => f.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      const top = rect("#top"), main = rect("main"), health = rect("#health");
      const left = rect(".health-overview"), right = rect(".health-history");
      return { top: top.bottom, main: main.top, end: main.bottom, gap: main.height - health.height,
        columns: left.width >= 340 && left.width <= 460 && left.right < right.left &&
          left.top === right.top && left.bottom === right.bottom && left.bottom >= innerHeight - 32 };
    });
    const layout = await bounds();
    assert.ok(layout.columns && layout.top === layout.main && layout.end === height &&
      layout.gap >= 0 && layout.gap <= 52, JSON.stringify(layout));
    await noOverflow(f, ["#health", ".health-overview", ".health-history", ".health-scroll"]);
    if (mismatch) {
      await f.click("#dismiss-update");
      const resized = await bounds();
      assert.ok(resized.columns && resized.top < layout.top && resized.main === resized.top && resized.end === height);
    }
    await shot("overview");
    // The user can reach every action even at 500 px tall. Trial clicks
    // scroll and hit-test without committing a cache-clear request.
    for (const name of ["crops", "thumbs", "both"]) await f.locator(".clear-" + name).click({ trial: true });
    assert.equal(await page.evaluate(() => window.calls.manage), 0);
    await f.click(".health-verify");
    const last = f.locator(".health-report li").last();
    await last.waitFor();
    await last.scrollIntoViewIfNeeded();
    assert.equal(await last.textContent(), "fixture warning 18");
    assert.ok(await last.evaluate(el => {
      const rect = el.getBoundingClientRect(), pane = el.closest(".health-overview").getBoundingClientRect();
      return rect.top >= pane.top && rect.bottom <= pane.bottom && rect.bottom <= innerHeight;
    }));
    await shot("verify");
    await f.selectOption(".health-event", "inspect");
    const scroll = await f.evaluate(() => {
      const get = selector => document.querySelector(selector);
      const stats = get(".health-overview"), logs = get(".health-scroll");
      const bottom = stats.scrollTop;
      logs.scrollTop = 360;
      const independent = bottom > 0 && stats.scrollTop === bottom && logs.scrollTop === 360;
      stats.scrollTop = 125;
      const fixed = [".health-filters", ".health-counter", ".health-more"].every(selector => {
        const rect = get(selector).getBoundingClientRect();
        return rect.top >= get("#top").getBoundingClientRect().bottom && rect.bottom <= innerHeight;
      });
      const sticky = get(".health-scroll th").getBoundingClientRect().top - logs.getBoundingClientRect().top;
      return { bottom, independent, fixed, sticky, left: stats.scrollTop, right: logs.scrollTop };
    });
    assert.ok(scroll.independent && scroll.fixed && Math.abs(scroll.sticky) < 3 &&
      scroll.left === 125 && scroll.right === 360, JSON.stringify(scroll));
    await shot("independent-scroll");
    if (desktop) {
      await f.click(".health-back");
      await f.waitForSelector("#settings-health");
      assert.ok(await focus("#settings-health"));
      assert.equal(await f.getAttribute("#settings-nav-cache", "aria-current"), "page");
      await f.click("#settings-nav-vault");
      assert.equal(await f.inputValue("#vault-dir"), "/fixture/draft");
      assert.ok(await f.isHidden("#create-option") && !await f.isChecked("#vault-create") && await f.isDisabled("#vault-switch"));
      assert.equal(await page.evaluate(() => window.calls.settings), settingsCalls);
      await f.click("#settings-back");
      await f.waitForSelector(".viewer-outline");
      assert.ok(await focus("#settings-toggle"));
      assert.deepEqual(await viewerState(), before);
      assert.equal(await page.evaluate(() => window.calls.detail), 1);
      await shot("resume");
      await page.keyboard.press("Escape");
      await f.waitForSelector(".viewer-outline", { state: "hidden" });
      assert.ok(await f.isVisible("#viewer"));
      await page.keyboard.press("Alt+ArrowLeft");
      await f.waitForFunction(() => document.activeElement.matches(".tile:not(.folder) .tile-open"));
    } else {
      await f.click("#settings-toggle");
      await f.waitForSelector("#settings-back:enabled");
      await page.keyboard.press("Escape");
      await f.waitForSelector(".health-more");
      assert.equal(await f.inputValue(".health-event"), "inspect");
      assert.equal(await f.locator(".health-overview").evaluate(el => el.scrollTop), scroll.left);
      assert.equal(await f.locator(".health-scroll").evaluate(el => el.scrollTop), scroll.right);
      await f.click(".health-more");
      await f.waitForSelector(".health-scroll tbody tr:nth-child(51)");
      assert.equal(await page.evaluate(() => window.calls.logs), 2);
    }
    assert.deepEqual(await page.evaluate(() => window.failures), []);
    assert.deepEqual(errors, []);
    report.workspaces.push({ tag, layout, scroll, zoom: before?.zoom, roi: before?.roi });
    console.log(tag, "independent scroll", scroll.left, scroll.right, before?.zoom ?? "log cursor");
  } catch (error) {
    console.error(tag, errors, await page.evaluate(() => [window.calls, window.failures]));
    await shot("failure");
    throw error;
  } finally { await context.close(); }
}

try {
  for (const [w, h] of [[1440, 900], [1920, 1080], [1280, 500]]) await checkWorkspace(w, h);
  for (const aux of [true, false]) await checkTouch(aux);
  for (const [w, h] of [[360, 720], [620, 800], [900, 900], [1280, 800], [360, 480], [1280, 500]]) {
    for (const aux of [true, false]) await check(w, h, aux);
  }
  assert.deepEqual(report.http, []);
  console.log("Passed:", report.cases.length, "gallery,", report.touch.length, "touch,", report.workspaces.length,
    "workspace;", report.http.length, "HTTP requests");
} finally {
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
  await browser.close();
}
