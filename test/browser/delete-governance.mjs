// Optional offline acceptance of the shipped bundle. Set IRIS_PLAYWRIGHT to
// an existing Playwright package. Optionally point IRIS_CHROMIUM at a local
// Chromium executable instead of Playwright's default browser.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { chromium } = createRequire(import.meta.url)(process.env.IRIS_PLAYWRIGHT || "playwright");
const html = readFileSync(new URL("../../assets/app.html", import.meta.url), "utf8");
const out = mkdtempSync(join(tmpdir(), "iris-delete-ui-"));
console.log(out);
// A local blank host gives the iframe a secure context for Web Crypto.
const blank = join(out, "host.html");
writeFileSync(blank, "<!doctype html><title>Offline IRIS fixture</title>");
const sha256 = "1234abcdef56".padEnd(64, "7"), other = "b".repeat(64);
const short = sha256.slice(0, 12);
const conversationIds = ["source-" + "abcdef0123456789".repeat(7), "review-only"];
const rev = "c".repeat(64);

function host({ html, aux, locale, sha256, other, conversationIds, rev, narrow }) {
  const frame = document.createElement("iframe");
  frame.style = "position:fixed;inset:0;width:100%;height:100%;border:0";
  const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d");
  canvas.width = 320;
  canvas.height = 180;
  ctx.fillStyle = "#1f5966";
  ctx.fillRect(0, 0, 320, 180);
  ctx.fillStyle = "#edb56b";
  ctx.beginPath();
  ctx.arc(205, 72, 44, 0, Math.PI * 2);
  ctx.fill();
  const base64 = canvas.toDataURL().split(",")[1], bytes = atob(base64).length;
  const zh = locale === "zh-CN";
  const title = zh ? "潮汐预报" : "Tide forecast";
  const alias = zh ? "灯塔图集" : "Lighthouse collection";
  const date = "2026-12-01T00:00:00Z";
  const image = { width: 320, height: 180, format: "png", bitDepth: 8, bytes, exifOrientation: 1 };
  const item = { ...image, sha256, title, userTitle: title, aiTitle: zh ? "海上日落" : "Sunset at sea",
    originalNames: ["tides.png", "map-final.png"], projects: ["Ocean", "Atlas"], pixelOpsSupported: true,
    noteStatus: "overview", lastSeenAt: date };
  const survivor = { ...item, sha256: other, title: "Kelp", userTitle: "Kelp" };
  const folder = { kind: "conversation", group: "conversations", nodeId: "a".repeat(24), name: alias,
    conversationId: conversationIds[0], shortId: "source-a", activity: date };
  const audit = window.audit = { updates: [], requests: [], errors: [], gen: 0 };
  let previews = 0;
  window.addEventListener("message", ({ data, source }) => {
    const { id, method, params } = data;
    if (source !== frame.contentWindow || id === undefined) return;
    const reply = result => source.postMessage({ jsonrpc: "2.0", id, result }, "*");
    const ok = (data, meta = {}) => reply({ content: [], structuredContent: { ok: true, data }, _meta: meta });
    if (method === "ui/initialize") {
      audit.version = params.appInfo.version;
      return reply({ protocolVersion: params.protocolVersion, hostInfo: { name: "offline", version: "1" },
        hostCapabilities: { serverTools: {}, ...(aux && { updateModelContext: {} }) },
        hostContext: { locale, theme: narrow ? "dark" : "light" } });
    }
    if (method === "ui/update-model-context") {
      audit.updates.push(params.content.map(c => c.text));
      return reply({});
    }
    const a = params.arguments;
    switch (params.name) {
      case "iris_app_open": return ok({ conversationId: "A", version: "0.4.1", appProtocol: 1,
        capabilities: { settings: true }, vaultEpoch: 3, settingsRevision: 1 }, {
        "agy-iris/governance": { aliases: 1, metadata: 1, delete: 1, cacheClear: 1 },
        "agy-iris/delete-gen": audit.gen,
      });
      case "iris_app_settings": return ok({ revision: 1, vaultEpoch: 3, vaultSource: "default",
        vaultDir: "/fixture", locale: "auto", hoverDwellMs: 0, vaultOverridden: false });
      case "iris_app_consumption": return ok({ epoch: "fixture", seq: 1, consumed: a.items.map(() => null),
        ...(a.checkRecords && { deleteGen: audit.gen,
          recordIds: a.items.map(i => i.sha256 === other ? "d".repeat(64) : audit.gen ? null : "e".repeat(64)) }) },
        { "antigravity.google/conversation_id": "A", "agy-iris/vault": "f".repeat(64) });
      case "iris_app_list": {
        const rows = audit.gen ? [survivor] : [item, survivor];
        const items = a.view === "folders" ? [{ ...folder, covers: rows, count: rows.length }] : rows;
        return ok({ items, total: items.length, nextOffset: null, aliasRevision: 1,
          groupCounts: { projects: 0, conversations: 1, unlinked: 0 }, conversationScoped: a.scope === "conversation",
          breadcrumbs: [{ kind: "root", nodeId: "root" }, ...(a.nodeId ? [folder] : [])] });
      }
      case "iris_app_image": return ok({ ...a, base64, bytes, totalBytes: bytes, nextOffset: bytes, eof: true,
        mimeType: "image/png", renderedSize: { width: 320, height: 180 }, scale: { p: 1, q: 1 }, exifOrientation: 1 });
      case "iris_app_detail": return ok({ ...item, image, noteRev: rev, metadataTruncated: {},
        obsTotal: 1, sources: item.originalNames.map(originalName => ({ originalName, client: "fixture", recordedAt: date })),
        observations: [{ level: "overview", text: title, recordedAt: date, region: { x: 160, y: 30, w: 96, h: 90 } }] });
      case "iris_app_manage": {
        audit.requests.push(a);
        if (a.action === "previewDelete") {
          const protectedCropCount = Number(aux || previews >= 2);
          return ok({ ...item, action: a.action, ok: true, shortId: sha256.slice(0, 8), confirmShortId: sha256.slice(0, 12),
            sourceCount: 2, observationCount: 1, conversationIds, conversationAliases: [alias, null],
            protectedCropCount, protectedCropRetryAfterMs: protectedCropCount * 4800,
            noteRev: rev, confirmToken: String(++previews).padStart(64, "0"), expiresInMs: 120000 });
        }
        if (a.action !== "confirmDelete") break;
        if (!a.forceProtectedCrops) return reply({ content: [], isError: true, structuredContent: {
          ok: false, error: { code: "DELETE_BUSY", retryAfterMs: 3900 } } });
        audit.gen++;
        return ok({ action: a.action, ok: true, sha256, deleteCommitted: true, noteRemoved: aux,
          indexUpdated: true, cacheCleared: true, pendingRecovery: !aux, retryable: false });
      }
    }
    audit.errors.push(method + ":" + params.name);
  });
  frame.srcdoc = html;
  document.body.append(frame);
}

const browser = await chromium.launch({ executablePath: process.env.IRIS_CHROMIUM,
  headless: true, ignoreDefaultArgs: ["--hide-scrollbars"],
  args: ["--disable-background-networking", "--disable-component-update", "--host-resolver-rules=MAP * ~NOTFOUND"] });
const report = { browser: browser.version(), sha256: createHash("sha256").update(html).digest("hex"), cases: [], http: [] };

async function check(width, height, aux, locale) {
  const narrow = width < 480, zh = locale === "zh-CN";
  const tag = [aux ? "aux" : "global", width + "x" + height, locale].join("-");
  const context = await browser.newContext({ offline: true, viewport: { width, height }, locale, serviceWorkers: "block" });
  context.setDefaultTimeout(6000);
  await context.route(/^https?:/i, route => { report.http.push(route.request().url()); return route.abort(); });
  const page = await context.newPage(), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const shot = name => page.screenshot({ path: join(out, tag + "-" + name + ".png") });
  try {
    await page.goto(pathToFileURL(blank).href);
    await page.evaluate(host, { html, aux, locale, sha256, other, conversationIds, rev, narrow });
    const f = page.frameLocator("iframe");
    const tile = digest => f.locator('.tile[data-id="' + digest + '"] .tile-open');
    const updates = n => page.waitForFunction(n => window.audit.updates.length >= n, n);
    if (!aux) await f.locator(".folder .tile-open").click();
    await tile(sha256).locator("img").waitFor();
    assert.equal(await f.locator("html").getAttribute("lang"), zh ? "zh-CN" : "en");
    const keep = aux && !narrow;
    if (aux) {
      await tile(sha256).click();
      await updates(1);
      if (keep) { await tile(other).click(); await updates(2); }
      await f.locator(".queue-open").first().click();
    } else await tile(sha256).click();
    await f.locator(".viewer-stage img").waitFor();
    if (aux) {
      await f.locator(".viewer-card").click();
      await f.locator(".viewer-footer .primary").click();
      await updates(keep ? 3 : 2);
    }
    const entry = f.locator(".delete-record"), modal = f.locator(".delete-dialog");
    const submit = modal.locator(".delete-confirm"), cancel = modal.locator(".delete-cancel");
    const code = modal.locator(".delete-code"), force = modal.locator(".delete-force");
    assert.equal(await entry.innerText(), zh ? "删除记录" : "Delete record");
    await entry.scrollIntoViewIfNeeded();
    await shot("viewer");
    await entry.click();
    await code.waitFor();
    assert.ok(await cancel.evaluate(el => document.activeElement === el));
    await page.keyboard.press("Enter"); // default focus must cancel, never submit
    await modal.waitFor({ state: "detached" });
    await entry.click();
    await code.waitFor();
    assert.ok(await cancel.evaluate(el => document.activeElement === el));
    assert.ok(await submit.isDisabled());
    assert.equal(await submit.innerText(), zh ? "永久删除" : "Delete permanently");
    assert.equal(await modal.locator("header code").innerText(), short);
    assert.match(await modal.locator(".delete-warning").innerText(), zh ? /整个资料库.*无法撤销/ : /entire vault.*cannot be undone/);
    const facts = await modal.locator(".delete-facts bdi").allTextContents();
    assert.match(facts[0], /^320 × 180 px · \d+ B$/);
    assert.deepEqual(facts.slice(1), [zh ? "潮汐预报" : "Tide forecast", zh ? "海上日落" : "Sunset at sea",
      "tides.png", "map-final.png", "Ocean", "Atlas", zh ? "灯塔图集" : "Lighthouse collection", ...conversationIds]);
    assert.match(await modal.locator(".delete-counts").innerText(), /2.*1/);
    const metrics = await modal.evaluate(node => {
      const rect = node.getBoundingClientRect(), scroller = node.querySelector(".delete-body");
      const overflow = [node, scroller, ...node.querySelectorAll("bdi, .delete-warning, footer, header")]
        .some(el => el.scrollWidth > el.clientWidth + 1);
      return { inView: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
        overflow, scrollable: scroller.scrollHeight > scroller.clientHeight };
    });
    assert.ok(metrics.inView && !metrics.overflow && (!narrow || metrics.scrollable), JSON.stringify(metrics));
    assert.equal(await force.isVisible(), aux);
    if (aux) assert.ok(!await force.isChecked());
    await shot("preview");
    await code.fill(short.toUpperCase());
    assert.ok(await submit.isDisabled());
    await code.fill(short);
    assert.ok(await submit.isEnabled());
    await code.press("Enter");
    assert.equal(await page.evaluate(() => window.audit.requests.length), 2);
    await submit.click();
    const refresh = modal.locator(".delete-refresh");
    await refresh.waitFor();
    assert.ok(await force.isVisible() && !await force.isChecked());
    assert.match(await modal.locator(".delete-grace small").innerText(), /4/);
    await shot("busy");
    await refresh.click();
    await code.waitFor();
    assert.ok(await submit.isDisabled() && !await force.isChecked());
    assert.equal(await code.inputValue(), "");
    await force.check();
    await code.pressSequentially(short.slice(0, -1));
    assert.ok(await submit.isDisabled());
    await code.pressSequentially(short.at(-1));
    assert.ok(await submit.isEnabled());
    await shot("confirm");
    await submit.click();
    await f.locator("#viewer").waitFor({ state: "hidden" });
    if (aux) await updates(keep ? 4 : 3);
    else assert.match(await f.locator("#toast").innerText(), /rebuild-index/);
    await f.locator("#images .tile").first().waitFor();
    assert.equal(await tile(sha256).count(), 0);
    const audit = await page.evaluate(() => window.audit);
    assert.equal(audit.version, "0.4.1");
    assert.equal(audit.gen, 1);
    assert.deepEqual(audit.requests.map(r => r.action), ["previewDelete", "previewDelete", "confirmDelete", "previewDelete", "confirmDelete"]);
    const pane = audit.requests[0].paneId;
    assert.match(pane, /^[\da-f-]{36}$/);
    assert.ok(audit.requests.every(a => a.sha256 === sha256 && a.paneId === pane && a.vaultEpoch === 3));
    const confirmations = audit.requests.filter(r => r.action === "confirmDelete");
    assert.deepEqual(confirmations.map(a => a.forceProtectedCrops), [false, true]);
    assert.deepEqual(confirmations.map(a => a.confirmToken), ["2", "3"].map(s => s.padStart(64, "0")));
    assert.ok(confirmations.every(a => a.expectedRev === rev));
    const sizes = audit.updates.map(a => a.length);
    assert.deepEqual(sizes, !aux ? [] : keep ? [1, 2, 3, 1] : [1, 2, 0]);
    if (aux) {
      assert.ok(audit.updates.at(-2).some(text => text.includes("iris_crop")));
      assert.ok(audit.updates.at(-1).every(text => text.includes(other) && !text.includes(sha256)));
      assert.equal(await f.locator(".queue-rail .queue-card").count(), Number(keep));
    }
    assert.deepEqual([...audit.errors, ...errors], []);
    await shot("done");
    report.cases.push({ tag, ...metrics, sizes });
    console.log(tag, "ok", sizes);
  } catch (err) {
    await shot("failure");
    console.error(tag, errors, await page.evaluate(() => window.audit?.errors));
    throw err;
  } finally { await context.close(); }
}

try {
  for (const locale of ["zh-CN", "en-US"]) {
    for (const [width, height, aux] of [[360, 720, true], [900, 800, true], [1440, 900, false]]) {
      await check(width, height, aux, locale);
    }
  }
  assert.deepEqual(report.http, []);
  console.log("Passed:", report.cases.length, "delete governance;", report.http.length, "HTTP requests");
} finally {
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
  await browser.close();
}
