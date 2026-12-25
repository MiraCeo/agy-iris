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
const scratch = "9".repeat(64);
const conversationIds = ["source-" + "abcdef0123456789".repeat(15), "review-only"];
const rev = "c".repeat(64);

function host({ html, aux, locale, sha256, other, scratch, conversationIds, rev, narrow }) {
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
  const discard = { ...item, sha256: scratch, title: "Scratch", userTitle: "", noteStatus: "none",
    aiTitle: "AI only", originalNames: ["scratch.png"], projects: ["Ocean"], seenCount: 42 };
  const folder = { kind: "conversation", group: "conversations", nodeId: "a".repeat(24), name: alias,
    conversationId: conversationIds[0], shortId: "source-a", activity: date };
  const audit = window.audit = { updates: [], requests: [], errors: [], gen: 0, lists: 0, canDelete: true };
  const deleted = new Set();
  let previews = 0, busy = true;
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
      case "iris_app_open": return ok({ conversationId: "A", version: "0.4.4", appProtocol: 1,
        capabilities: { settings: true }, vaultEpoch: 3, settingsRevision: 1 }, {
        "agy-iris/governance": { aliases: 1, metadata: 1, delete: Number(audit.canDelete), cacheClear: 1 },
        "agy-iris/delete-gen": audit.gen,
      });
      case "iris_app_settings": return ok({ revision: 1, vaultEpoch: 3, vaultSource: "default",
        vaultDir: "/fixture", locale: "auto", hoverDwellMs: 0, vaultOverridden: false });
      case "iris_app_consumption": return ok({ epoch: "fixture", seq: 1, consumed: a.items.map(() => null),
        ...(a.checkRecords && { deleteGen: audit.gen,
          recordIds: a.items.map(i => deleted.has(i.sha256) ? null : i.sha256 === other ? "d".repeat(64) : "e".repeat(64)) }) },
        { "antigravity.google/conversation_id": "A", "agy-iris/vault": "f".repeat(64) });
      case "iris_app_list": {
        audit.lists++;
        const rows = [discard, item, survivor].filter(row => !deleted.has(row.sha256));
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
          const ordinary = a.sha256 === scratch;
          return ok({ ...(ordinary ? discard : item), action: a.action, ok: true,
            shortId: a.sha256.slice(0, 8), confirmShortId: a.sha256.slice(0, 12),
            sourceCount: ordinary ? 1 : 2, observationCount: ordinary ? 0 : 1,
            conversationIds: ordinary ? ["temp"] : conversationIds, conversationAliases: ordinary ? [null] : [alias, null],
            protectedCropCount: 0, protectedCropRetryAfterMs: 0,
            noteRev: rev, confirmToken: String(++previews).padStart(64, "0"), expiresInMs: 120000 });
        }
        if (a.action !== "confirmDelete") break;
        if (a.sha256 === sha256 && busy) {
          busy = false;
          return reply({ content: [], isError: true, structuredContent: { ok: false, error: { code: "DELETE_BUSY" } } });
        }
        const commit = () => {
          audit.gen++;
          deleted.add(a.sha256);
          const pendingRecovery = a.sha256 === sha256 && !aux;
          ok({ action: a.action, ok: true, sha256: a.sha256, deleteCommitted: true, noteRemoved: !pendingRecovery,
            indexUpdated: true, cacheCleared: true, pendingRecovery, retryable: false });
        };
        if (audit.hold) { window.releaseCommit = commit; return; }
        return commit();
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
    await page.evaluate(host, { html, aux, locale, sha256, other, scratch, conversationIds, rev, narrow });
    const f = page.frameLocator("iframe");
    const card = digest => f.locator('.tile[data-id="' + digest + '"]');
    const tile = digest => card(digest).locator(".tile-open");
    const quick = digest => card(digest).locator('.tile-actions button[aria-haspopup="dialog"]');
    const entry = f.locator(".delete-record"), modal = f.locator(".delete-dialog");
    const submit = modal.locator(".delete-confirm"), cancel = modal.locator(".delete-cancel");
    const next = modal.locator(".delete-continue"), back = modal.locator(".delete-back");
    const focused = locator => locator.evaluate(el => document.activeElement === el);
    const checkDialog = async button => {
      await button.waitFor();
      assert.equal(await f.locator("body > .delete-dialog[open]").count(), 1);
      assert.ok(await focused(cancel));
      assert.equal(await modal.locator("input").count(), 0);
      assert.equal(await button.getAttribute("type"), "button");
      assert.ok(await button.isEnabled());
    };
    const enable = async value => {
      await page.evaluate(value => { window.audit.canDelete = value; }, value);
      await f.locator("body").evaluate(() => window.dispatchEvent(new Event("focus")));
      await quick(other).waitFor({ state: value ? "attached" : "detached" });
    };
    const updates = n => page.waitForFunction(n => window.audit.updates.length >= n, n);
    if (!aux) await f.locator(".folder .tile-open").click();
    await tile(scratch).locator("img").waitFor();
    assert.equal(await f.locator("html").getAttribute("lang"), zh ? "zh-CN" : "en");
    // An AI title and repeated sightings do not require a second confirmation.
    const openQuick = async () => {
      await tile(scratch).hover();
      await quick(scratch).click();
      await checkDialog(submit);
      assert.ok(!await next.isVisible());
    };
    assert.equal(await quick(scratch).getAttribute("aria-label"), zh ? "快捷删除" : "Quick delete");
    await openQuick();
    assert.equal(await submit.innerText(), zh ? "永久删除" : "Delete permanently");
    assert.match(await modal.innerText(), /320 × 180 px · \d+ B/);
    assert.match(await modal.innerText(), /scratch\.png/);
    await shot("quick");
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });
    assert.ok(await focused(quick(scratch)));
    // Revoke while previewing, then restore the same cards without a list read.
    const lists = await page.evaluate(() => window.audit.lists);
    await openQuick();
    await enable(false);
    await modal.waitFor({ state: "detached" });
    assert.equal(await f.locator(".tile-actions [aria-haspopup=dialog]").count(), 0);
    await enable(true);
    assert.equal(await page.evaluate(() => window.audit.lists), lists);
    await openQuick();
    await submit.click();
    await modal.waitFor({ state: "detached" });
    await tile(scratch).waitFor({ state: "detached" });
    await tile(sha256).locator("img").waitFor();
    assert.ok(await f.locator("body").evaluate(() => document.activeElement.matches("#query, .tile-open")));
    assert.deepEqual(await page.evaluate(() => window.audit.updates), []);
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
    assert.equal(await entry.innerText(), zh ? "删除记录" : "Delete record");
    await entry.scrollIntoViewIfNeeded();
    await shot("viewer");
    await entry.click();
    await checkDialog(next);
    await page.keyboard.press("Enter"); // default focus must cancel, never submit
    await modal.waitFor({ state: "detached" });
    assert.ok(await focused(entry));
    await entry.click();
    await checkDialog(next);
    assert.equal(await next.innerText(), zh ? "继续删除" : "Continue");
    assert.ok(!await submit.isVisible());
    // A retained Gallery opener must not replace the Viewer's active dialog.
    const original = await modal.elementHandle();
    await quick(other).evaluate(el => el.click());
    assert.equal(await f.locator(".delete-dialog").count(), 1);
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
    await shot("preview");
    await modal.locator(".delete-body").evaluate(el => el.scrollTop = el.scrollHeight);
    // Real pointer double-click: the second click must not hit a newly
    // positioned final button. Back and Continue reuse the same preview.
    await next.dblclick();
    await submit.waitFor();
    assert.ok(await submit.isEnabled());
    assert.ok(!await next.isVisible());
    assert.ok(await original.evaluate(el => el.isConnected && el.open));
    assert.equal(await modal.locator(".delete-body").evaluate(el => el.scrollTop), 0);
    assert.equal(await submit.innerText(), zh ? "确认永久删除" : "Confirm permanent deletion");
    assert.match(await modal.innerText(), zh ? /潮汐预报/ : /Tide forecast/);
    assert.ok(await modal.evaluate(el => el.scrollWidth <= el.clientWidth &&
      el.querySelector("footer").scrollWidth <= el.clientWidth));
    await back.click();
    await checkDialog(next);
    await next.click();
    await checkDialog(submit);
    assert.ok(await original.evaluate(el => el.isConnected && el.open));
    assert.equal(await page.evaluate(() => window.audit.requests.length), 6);
    await submit.click();
    const refresh = modal.locator(".delete-refresh");
    await refresh.waitFor();
    assert.ok(!await submit.isVisible() && !await next.isVisible());
    assert.match(await modal.locator(".delete-status").innerText(), zh ? /忙/ : /busy/i);
    await shot("busy");
    await refresh.click();
    await checkDialog(next);
    await next.click();
    await checkDialog(submit);
    await shot("confirm");
    const delayed = !aux && !zh;
    if (delayed) await page.evaluate(() => { window.audit.hold = true; });
    await submit.click();
    if (delayed) {
      // Simulate a revocation after dispatch, then suspend the Viewer.
      // The late receipt must retire its frame, not close Settings.
      await page.waitForFunction(() => !!window.releaseCommit);
      await enable(false);
      await modal.waitFor({ state: "detached" });
      assert.equal(await entry.count(), 0);
      await f.locator("#settings-toggle").click();
      await f.locator("#settings-back:enabled").waitFor();
      assert.equal(await f.locator(".viewer-stage").count(), 1);
      await page.evaluate(() => window.releaseCommit());
      await f.locator(".viewer-stage").waitFor({ state: "detached" });
      await f.locator("#settings-back").click();
      await f.locator("#gallery").waitFor();
    }
    await f.locator("#viewer").waitFor({ state: "hidden" });
    if (aux) await updates(keep ? 4 : 3);
    else assert.match(await f.locator("#toast").innerText(), /rebuild-index/);
    await f.locator("#images .tile").first().waitFor();
    assert.equal(await tile(sha256).count(), 0);
    const audit = await page.evaluate(() => window.audit);
    assert.equal(audit.version, "0.4.4");
    assert.equal(audit.gen, 2);
    assert.deepEqual(audit.requests.map(r => r.action), [
      "previewDelete", "previewDelete", "previewDelete", "confirmDelete",
      "previewDelete", "previewDelete", "confirmDelete", "previewDelete", "confirmDelete",
    ]);
    const pane = audit.requests[0].paneId;
    assert.match(pane, /^[\da-f-]{36}$/);
    assert.ok(audit.requests.every((a, i) => a.sha256 === (i < 4 ? scratch : sha256) && a.paneId === pane && a.vaultEpoch === 3));
    const confirmations = audit.requests.filter(r => r.action === "confirmDelete");
    assert.ok(confirmations.every(a => !Object.hasOwn(a, "forceProtectedCrops")));
    assert.deepEqual(confirmations.map(a => a.confirmToken), ["3", "5", "6"].map(s => s.padStart(64, "0")));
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
