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
const old = execFileSync("git", ["show", "f42e5e7:assets/app.html"], {
  cwd, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" }, encoding: "utf8", windowsHide: true,
});
console.log(out);

// Synthetic MCP host and generated fixtures only. Use the shipped script,
// CSP, iframe transport, decoders and layout without opening any local file.
function host({ source, aux, dark }) {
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
  window.imageCalls = 0;
  window.conversation = "A";
  window.failures = [];
  addEventListener("message", ({ data, source: from }) => {
    const { id, method, params } = data;
    if (from !== frame.contentWindow || id === undefined) return;
    const reply = result => from.postMessage({ jsonrpc: "2.0", id, result }, "*");
    const ok = data => reply({ content: [], structuredContent: { ok: true, data },
      _meta: { "antigravity.google/conversation_id": window.conversation, "agy-iris/vault": "fixture" } });
    if (method === "ui/initialize") return reply({
      protocolVersion: params.protocolVersion, hostInfo: { name: "offline", version: "1" },
      hostCapabilities: { serverTools: {}, ...(aux && { updateModelContext: {} }) },
      hostContext: { theme: dark ? "dark" : "light" },
    });
    if (method === "ui/update-model-context") return reply({});
    const a = params.arguments;
    switch (params.name) {
      case "iris_app_open": return ok({ conversationId: window.conversation });
      case "iris_app_consumption": return ok({ epoch: "fixture", seq: 1, consumed: a.items.map(() => null) });
      case "iris_app_list": {
        window.lastList = a;
        const data = {
          items: a.query === "empty" ? [] : a.view === "folders" ? folders : images,
          nextOffset: null, conversationScoped: true,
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
          renderedSize: { width: 320, height: 180 }, scale: { p: 1, q: 2 }, exifOrientation: 1 });
      }
      case "iris_app_detail": {
        if (window.holdDetail) { window.reading = true; return; }
        const image = images.find(it => it.sha256 === a.sha256);
        return ok({ ...image, image, userTitle: image.title, sources: [{ client: "test", originalName: "底部.png" }],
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
const report = { version: browser.version(), sha256: createHash("sha256").update(html).digest("hex"), http: [], cases: [] };

async function check(width, height, aux) {
  const context = await browser.newContext({ offline: true, serviceWorkers: "block", viewport: { width, height } });
  await context.route(/^https?:/i, route => { report.http.push(route.request().url()); return route.abort(); });
  context.setDefaultTimeout(4500);
  const errors = [], tag = (aux ? "aux-" : "global-") + width + "x" + height;
  let page, f;
  const paint = () => f.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const shot = name => page.screenshot({ path: join(out, tag + "-" + name + ".png") });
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
  try {
    await start(old);
    if (!aux) await f.click("#all");
    await layout("list");
    const baseline = await measure();
    await page.close();

    await start(html);
    if (aux) await f.click("#folders");
    await f.waitForSelector(".tile-mosaic img");
    await paint();
    const grid = await measure();
    assert.equal(grid.fixed, height >= 540);
    assert.equal(grid.overflow, 0);
    assert.equal(await f.textContent(".group"), "对话 24");
    assert.ok(await f.evaluate(() => getComputedStyle(document.querySelector(".tile-frame"), "::before").clipPath.startsWith("polygon")));
    await shot("folders");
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
    await f.click(aux ? "#conversation" : "#all");
    await f.waitForSelector(".tile:not(.folder) img");
    await paint();
    const rows = await measure();
    assert.equal(rows.height, 46);
    assert.equal(rows.in600, 13);
    assert.ok(rows.in600 > baseline.in600);
    assert.ok(rows.visible > baseline.visible);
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
      assert.equal(await f.getAttribute(aux ? "#conversation" : "#folders", "aria-pressed"), "true");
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
    const result = { tag, baseline, grid, folder, rows, detail };
    report.cases.push(result);
    console.log(tag, "visible", baseline.visible, "->", rows.visible, "per 600px", baseline.in600, "->", rows.in600);
  } catch (error) {
    console.error(tag, errors, await measure().catch(() => null));
    await shot("failure");
    throw error;
  } finally { await context.close(); }
}

try {
  for (const [w, h] of [[360, 720], [620, 800], [900, 900], [1280, 800], [360, 480], [1280, 500]]) {
    for (const aux of [true, false]) await check(w, h, aux);
  }
  assert.deepEqual(report.http, []);
} finally {
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
  await browser.close();
}
