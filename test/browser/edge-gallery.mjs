// Optional offline UI acceptance. Point IRIS_PLAYWRIGHT at an existing
// Playwright installation and IRIS_CHROMIUM at a local Edge executable
// (defaults to the msedge channel). Neither the App nor npm test imports Playwright.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";

const { chromium } = createRequire(import.meta.url)(process.env.IRIS_PLAYWRIGHT || "playwright");
const cwd = fileURLToPath(new URL("../../", import.meta.url));
const { version } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
const out = mkdtempSync(join(tmpdir(), "iris-edge-"));
const html = readFileSync(join(cwd, "assets/app.html"), "utf8");
const old = execFileSync("git", ["show", "v0.2.4:assets/app.html"], {
  cwd, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" }, encoding: "utf8", windowsHide: true,
});
console.log(out);

// Synthetic MCP host and generated fixtures only. Use the shipped script,
// CSP, iframe transport, decoders and layout without opening any local file.
function host({ source, aux, dark, mismatch, locale = "zh-CN", canDelete = true, matrix = false, provenance,
  historyROI, historyClear, model, metadataOnly, emptyVault, emptyThread }) {
  const frame = document.createElement("iframe");
  frame.style = "position:fixed;inset:0;width:100%;height:100%;border:none";
  const colors = ["#2b628c", "#267e7a", "#df9852", "#9d685f", "#667ac6"];
  if (matrix) colors[1] = "#fff";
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
  if (model === "unsupported") Object.assign(images[0], { pixelOpsSupported: false, browserPreviewEligible: !metadataOnly });
  // Three reads of one original: two distinct selections and a repeat.
  const history = historyROI ? [historyROI, { ...historyROI, x: 168 }, historyROI].map((region, i) => ({
    ...images[0], userTitle: images[0].title, region, consumedAt: Date.now() - i * 1000,
  })) : [];
  if (matrix) {
    const local = year => new Date(year, 11, 26, 0, 19, 49).toISOString(), year = new Date().getFullYear();
    const filename = title => ({ title, originalNames: [title] });
    Object.assign(images[0], filename("Screenshot.png"), {
      firstSeenAt: local(year), lastSeenAt: local(year), seenCount: 4,
    });
    Object.assign(images[1], { format: "gif", browserPreviewEligible: true, pixelOpsSupported: false,
      title: "UnbrokenAnimationTitle".repeat(5), lastSeenAt: local(year - 1), seenCount: 27 });
    Object.assign(images[2], filename("011.png"), { lastSeenAt: "invalid" });
    Object.assign(images[3], filename("wrong.jpg"));
    Object.assign(images[4], { userTitle: "image.png", title: "image.png" });
    Object.assign(images[5], { format: "jpeg", title: "image.png", truncated: true,
      pillNameHint: { nameKind: "name", title: "photo.JpEg", filenameTitle: true } });
    Object.assign(images[11], filename("Map.png"));
    window.warm = [];
  } else if (aux && innerWidth === 360) images[0].originalNames = ["长".repeat(246) + ".png"];
  const folders = images.slice(0, 24).map((it, i) => ({
    kind: "conversation", group: "conversations", nodeId: "node-" + i, name: it.title,
    conversationId: String(i).padStart(8, "0") + "-1234-4123-8888-e1e210abcdef", shortId: "id-" + i,
    covers: images.slice(i, i + i % 4 + 1), count: i + 3, activity: date, current: !i,
  }));
  const cachePolicy = {
    crops: { limit: 120, source: "default" }, thumbs: { limit: 500, source: "default" },
    cropBytes: { limit: 256 * 1024 * 1024, source: "default" },
    thumbBytes: { limit: 128 * 1024 * 1024, source: "default" },
  };
  const calls = window.calls = { open: 0, settings: 0, consumption: 0, updateModelContext: 0, list: 0,
    health: 0, logs: 0, detail: 0, manage: 0 };
  const settings = window.savedSettings = { revision: 1, vaultEpoch: 1, vaultSource: "default", cachePolicy, onboardingDismissed: false,
    vaultOverridden: false, locale: "auto", hoverDwellMs: 400, vaultDir: "/fixture/vault" };
  window.emptyThread = emptyThread;
  window.modelRequests = [];
  window.settingsWrites = [];
  window.historyClears = [];
  window.imageCalls = 0;
  window.conversation = provenance?.source.conversationId ?? "A";
  if (provenance) images[0].sha256 = provenance.sha256;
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
        hostContext: { theme: dark ? "dark" : "light", locale },
      });
    }
    if (method === "ui/update-model-context") {
      calls.updateModelContext++;
      window.draft = params.content;
      if (matrix) window.labels = params.content.map(item => item._meta["com.google.antigravity/ui"].label);
      return reply({});
    }
    const tool = params.name?.replace(/^iris_app_/, "");
    if (Object.hasOwn(calls, tool)) calls[tool]++;
    const a = params.arguments;
    switch (params.name) {
      case "iris_app_open": return ok({ conversationId: window.conversation, version: mismatch ? "older" : window.version,
        vaultEpoch: 1, settingsRevision: settings.revision, capabilities: { settings: true } },
        { "agy-iris/governance": { aliases: 1, cacheClear: 1, metadata: 1, ...(canDelete && { delete: 1 }),
          ...(historyClear && { historyClear }) },
          ...(matrix && { "agy-iris/prewarm": 1, "agy-iris/prewarm-result": 1, "agy-iris/crop-gen": 1 }) });
      case "iris_app_prewarm":
        window.warm.push(a);
        return ok({ accepted: true, revision: a.revision,
          states: a.items.map(item => item.region && !window.acceptRetry ? "cold" : "ready") });
      case "iris_app_settings": {
        if (a.action === "preview") return ok({ kind: "missing", needsCreate: true, vaultDir: a.vaultDir });
        if (a.action === "get") return ok(settings);
        if (a.action === "update" && a.expectedRevision === settings.revision) {
          const keys = ["locale", "hoverDwellMs", "gridSizeGlobal", "gridSizeAux", "showSeconds", "onboardingDismissed"].filter(k => k in a);
          if (keys.length === 1) {
            window.settingsWrites.push(a);
            settings[keys[0]] = a[keys[0]];
            settings.revision++;
            return ok(settings);
          }
        }
        return window.failures.push(a.action);
      }
      case "iris_app_manage": {
        if (a.action === "clearHistory" && historyClear === 1) {
          window.historyClears.push(a);
          history.length = 0;
          // Two distinct selections here, plus another conversation for a global clear.
          return ok({ ok: true, action: "clearHistory", scope: a.scope, changed: true, revision: 2,
            clearedConversations: aux ? 1 : 2, clearedEntries: aux ? 2 : 7 });
        }
        const image = images.find(it => it.sha256 === a.sha256);
        if (a.action !== "patchMetadata" || !image || a.expectedRev !== (image.noteRev ?? "a".repeat(64)) || !a.patch?.userTitle)
          return window.failures.push(a);
        image.title = image.userTitle = a.patch.userTitle;
        image.noteRev = "b".repeat(64);
        return ok({ noteCommitted: true, indexUpdated: true });
      }
      case "iris_app_health": {
        if (a.mode === "verify") return ok({ ok: true, checkedBlobs: 48, checkedNotes: 32, totalBytes: 294912,
          errorCount: 0, warningCount: 18, temporaryFileCount: 0,
          warnings: Array.from({ length: 18 }, (_, i) => "fixture warning " + (i + 1)) });
        return ok({ totalItems: 48, totalBlobBytes: 294912, byNoteStatus: { "verified-1:1": 16, overview: 16, none: 16 },
          cachePolicy, cropsBytes: 4096, thumbsBytes: 8192, cropSlots: { used: 8, limit: cachePolicy.crops.limit, protected: 0 },
          activeUploads: 0, reservedBytes: 0, committingUploads: 0, expiredUploads: 0, invalidUploads: 0,
          pending: 0, droppedEvents: 0, warnings: [] });
      }
      case "iris_app_logs": {
        if (a.cursor != null && a.cursor !== "next-page") window.failures.push(a.cursor);
        const items = Array.from({ length: a.cursor ? 2 : 100 }, (_, i) => ({
          recordedAt: date, event: i % 2 ? "overview" : "inspect", source: "app", ok: true, durationMs: 15, bytes: 6144,
        }));
        if (!a.cursor && window.historyClears.length) {
          items[0] = { recordedAt: date, event: "history.clear", source: "app", ok: true, durationMs: 2 };
        }
        return ok({ items, nextCursor: a.cursor ? null : "next-page", total: 102, invalid: 0 });
      }
      case "iris_app_consumption": return ok({ epoch: "fixture", seq: 1, consumed: a.items.map(() => null),
        ...(a.includeHistory === true && { history }) });
      case "iris_app_reveal":
        window.revealed = a.sha256;
        return ok({});
      case "iris_app_list": {
        window.lastList = a;
        const album = images.map((image, i) => ({
          ...image, userTitle: image.title, sortMs: Date.parse(date) - Math.floor(i / 16) * 86400000,
          groupKey: "b", groupLabel: "项目 B",
        }));
        if (a.groupBy === "project") {
          album.splice(0, 0, { ...album[0], groupKey: "a", groupLabel: "项目 A" });
          Object.assign(album[2], { format: "gif", browserPreviewEligible: true });
        }
        const scoped = a.scope === "conversation";
        const data = {
          items: emptyVault || a.query === "empty" || scoped && (!window.conversation || window.emptyThread) ? [] : a.view === "folders" ? folders :
            a.groupBy ? album.slice(0, 48) : images,
          nextOffset: null, conversationScoped: scoped && !!window.conversation, aliasRevision: 1,
          breadcrumbs: [{ kind: "root", nodeId: "root" }, ...folders.filter(folder => folder.nodeId === a.nodeId)],
          groupCounts: { projects: 0, conversations: 24, unlinked: 0 },
        };
        if (provenance && a.nodeId) {
          const { source, first, more, unlinked } = provenance;
          if (a.nodeId === unlinked) data.breadcrumbs.push(
            { kind: "project", nodeId: "p".repeat(24), name: "Offline project" },
            { kind: "unlinked", nodeId: unlinked, nameKey: "unlinked" });
          else {
            const thread = [source, first, more].find(item => item.nodeId === a.nodeId);
            if (!thread) window.failures.push(a.nodeId);
            else data.breadcrumbs.push({ ...thread, kind: "conversation", name: thread === source ? "Delivery" : "Review" });
          }
        }
        if (matrix && a.searchIn) {
          data.items = data.items.map(item => ({ ...item, hit: { text: "Deep-search match" } }));
          Object.assign(data, { scanned: 48, totalCandidates: 48, scanComplete: true });
        } else if (a.searchIn) {
          if (a.offset === 0) return ok({ ...data, items: [], total: 0, snapshotId: "s",
            scanned: 8, totalCandidates: 48, nextOffset: 8, scanComplete: false });
          if (!window.stalled) { window.stalled = true; return; }
          Object.assign(data, { scanned: 48, totalCandidates: 48, scanComplete: true });
        }
        const total = data.items.length;
        if (a.limit === 1) data.items = data.items.slice(0, 1);
        return ok({ ...data, total });
      }
      case "iris_app_image": {
        window.imageCalls++;
        if (a.tier === "model") {
          window.modelRequests.push(a);
          const rendered = model === "single" || model === "fold";
          const base64 = rendered ? thumbs[3] : "", bytes = atob(base64).length;
          const renderedSize = rendered ? { width: 320, height: 180 } : { width: 640, height: 360 };
          return ok({ ...a, base64, bytes, totalBytes: bytes, nextOffset: bytes, eof: true, mimeType: "image/png",
            renderedSize, scale: { p: 1, q: model === "single" ? 2 : 1 },
            modelView: { strategy: model, renderedSize, strips: model === "fold" ? 3 : 1,
              pixelExact: model === "direct", cached: model === "fold" } });
        }
        const base64 = thumbs[parseInt(a.sha256, 16) % thumbs.length], bytes = atob(base64).length;
        return ok({ ...a, base64, bytes, totalBytes: bytes, nextOffset: bytes, eof: true, mimeType: "image/png",
          renderedSize: { width: 320, height: 180 }, scale: { p: 1, q: 2 },
          exifOrientation: a.sha256 === images[0].sha256 && window.lastList.groupBy ? 6 : 1 });
      }
      case "iris_app_detail": {
        if (window.holdDetail) { window.reading = true; return; }
        const image = images.find(it => it.sha256 === a.sha256);
        if (provenance) {
          window.lastDetail = a;
          const { source, first, more, legacy, unlinked } = provenance;
          const obsOffset = a.obsOffset ?? 0;
          const detail = { ...image, image, noteRev: "a".repeat(64), aliasRevision: 1, metadataTruncated: {}, obsOffset };
          const row = { level: "overview", region: "full", recordedAt: date, text: "Review" };
          if (image === images[1]) return ok({ ...detail, sources: [], unlinkedNodeId: unlinked,
            obsTotal: 1, observations: [row], nextObsOffset: null });
          return ok({ ...detail, sources: [source, { client: "local" }, { conversationId: legacy }],
            obsTotal: 3, observations: obsOffset ? [{ ...row, ...more }] : [{ ...row, ...first }, row],
            nextObsOffset: obsOffset ? null : 2 });
        }
        return ok({ ...image, image, userTitle: matrix ? image.userTitle : image.title,
          recordId: image.sha256, noteRev: image.noteRev ?? "a".repeat(64), metadataTruncated: {},
          sources: [{ client: "test", originalName: "底部.png" }],
          obsTotal: 6, observations: images.slice(0, 6).map((it, i) => ({
            level: "overview", region: model && !i ? { x: 80, y: 40, w: 120, h: 60 } : "full", recordedAt: date, text: it.title,
          })) });
      }
      default: window.failures.push(method + ":" + params.name);
    }
  });
  frame.srcdoc = source;
  document.body.append(frame);
}

const browser = await chromium.launch({
  ...(process.env.IRIS_CHROMIUM ? { executablePath: process.env.IRIS_CHROMIUM } : { channel: "msedge" }),
  headless: true, ignoreDefaultArgs: ["--hide-scrollbars"],
  args: ["--disable-background-networking", "--disable-component-update", "--host-resolver-rules=MAP * ~NOTFOUND"],
});
const report = { version: browser.version(), sha256: createHash("sha256").update(html).digest("hex"),
  http: [], storage: [], cases: [], touch: [], workspaces: [], matrix: [], provenance: [], desktop: [], release: [] };

async function offlineContext(width, height, hasTouch = false) {
  const context = await browser.newContext({ offline: true, serviceWorkers: "block", viewport: { width, height }, hasTouch });
  await context.route(/^https?:/i, route => { report.http.push(route.request().url()); return route.abort(); });
  // Keep a record in the synthetic parent even across a fresh App mount.
  await context.addInitScript(() => {
    if (window === top) { window.storageAccess = []; return; }
    for (const key of ["localStorage", "sessionStorage", "indexedDB", "caches"]) {
      Object.defineProperty(window, key, { get() { top.storageAccess.push(key); } });
    }
  });
  context.setDefaultTimeout(4500);
  return context;
}

async function closeOffline(context) {
  try {
    for (const page of context.pages()) report.storage.push(...await page.evaluate(() => window.storageAccess));
    assert.deepEqual(await context.storageState(), { cookies: [], origins: [] });
    assert.deepEqual(report.storage, []);
  } finally { await context.close(); }
}

const openCard = tile => tile.locator(".tile-open").dblclick();
async function toggleQueue(tile) {
  await tile.hover();
  await tile.locator(".tile-queue").click();
}

async function selectCard(page, tile, target = ".tile-open") {
  const effects = () => page.evaluate(() => [window.calls.list, window.calls.detail, window.calls.updateModelContext]);
  const before = await effects();
  await tile.locator(target).click();
  assert.equal(await tile.getAttribute("data-selected"), "true");
  assert.deepEqual(await effects(), before, "selection alone does not navigate or send a queue update");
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

// The new node tokens are opaque, distinct from both the host ID and the
// display alias. Keep clipboard traffic inside this one synthetic iframe.
const provenance = {
  sha256: "abcdef0123456789".repeat(4),
  source: { conversationId: "ceafd100-18a0-42f1-abcd-e1e210abcdef", nodeId: "s".repeat(24), alias: "LongAlias".repeat(7) },
  first: { conversationId: "ceafd101-18a0-42f1-abcd-e1e210abcdef", nodeId: "f".repeat(24) },
  more: { conversationId: "ceafd102-18a0-42f1-abcd-e1e210abcdef", nodeId: "m".repeat(24) },
  legacy: "ceafd103-18a0-42f1-abcd-e1e210abcdef", unlinked: "u".repeat(24),
};

async function checkCopies(f, zh) {
  const { sha256, source, first } = provenance;
  const anchors = f.locator(".viewer-info .viewer-anchors");
  const shortId = anchors.locator(".copy-short-id"), ref = anchors.locator(".copy-ref");
  assert.ok((await f.textContent(".viewer-specs dd:last-child")).includes(sha256));
  assert.equal(await shortId.innerText(), zh ? "复制短 ID" : "Copy short ID");
  assert.equal(await ref.innerText(), zh ? "复制 ref=" : "Copy ref=");
  await f.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: {
      async writeText(text) {
        if (window.deny) throw new DOMException("Denied", "NotAllowedError");
        window.copied = text;
      },
    } });
  });
  const actions = [
    [shortId, sha256.slice(0, 12), zh ? /短 ID/ : /short ID/i],
    [ref, "ref=" + sha256, /ref=/i],
    [f.locator(".viewer-source .copy-id").first(), source.conversationId, zh ? /会话 ID/ : /conversation ID/i],
    [f.locator(".viewer-review .copy-id").first(), first.conversationId, zh ? /会话 ID/ : /conversation ID/i],
  ];
  for (const [button, value, label] of actions) {
    await button.click();
    assert.equal(await f.evaluate(() => window.copied), value);
    assert.match(await f.innerText("#toast:visible"), label);
    assert.equal(await f.locator('.viewer-card[aria-pressed="true"]').count(), 0);
  }
  await f.evaluate(() => { window.deny = true; });
  for (const [button, value, label] of actions.slice(0, 3)) {
    await button.click();
    const dialog = f.locator(".copy-dialog[open]");
    const hint = await dialog.locator("label").innerText();
    assert.match(hint, /Ctrl\+C/);
    assert.match(hint, label);
    assert.deepEqual(await dialog.locator("textarea").evaluate(el =>
      [el.readOnly, el.value, el.selectionStart, el.selectionEnd]), [true, value, 0, value.length]);
    await dialog.locator("button").click();
    await dialog.waitFor({ state: "detached" });
  }
}

async function checkProvenance(aux, locale, dark) {
  const zh = locale === "zh-CN";
  const tag = ["provenance", aux ? "aux" : "global", locale, dark ? "dark" : "light"].join("-");
  const context = await offlineContext(360, 800), page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.evaluate(host, { source: html, aux, locale, dark, provenance });
    await page.frameLocator("iframe").locator(".tile").first().waitFor();
    const f = page.frames()[1], tiles = f.locator("#images .tile:not(.folder)");
    const paint = () => f.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const open = async index => {
      const tile = tiles.nth(index);
      if (aux) {
        await tile.hover();
        await tile.getByRole("button", { name: zh ? "查看详情" : "View details", exact: true }).click();
      } else await openCard(tile);
      await f.waitForSelector(".viewer-stage img");
    };
    const queue = () => f.locator(".queue-rail .queue-name").allTextContents();
    if (aux) {
      await toggleQueue(tiles.first());
      await f.waitForSelector(".capture-state[data-status=attached]", { state: "attached" });
    }
    const draft = await queue();
    assert.equal(draft.length, aux ? 1 : 0);
    const sends = await page.evaluate(() => window.calls.updateModelContext);
    const jump = async (button, nodeId, crumb) => {
      await button.click();
      await f.waitForSelector('#folders[aria-pressed=true]');
      await tiles.first().waitFor();
      await paint();
      const args = await page.evaluate(() => window.lastList);
      assert.deepEqual([args.view, args.scope, args.nodeId, args.offset, args.query, args.groupBy],
        ["images", nodeId ? "all" : "conversation", nodeId, 0, undefined, undefined]);
      assert.equal(await f.textContent("#crumbs [aria-current]"), crumb);
      assert.ok(await f.isHidden("#viewer"));
      assert.equal(await f.inputValue("#query"), "");
      assert.equal(await f.locator("#gallery-scroll").evaluate(el => el.scrollTop), 0);
      assert.deepEqual(await queue(), draft);
      assert.equal(await page.evaluate(() => window.calls.updateModelContext), sends);
      if (aux) assert.equal(await tiles.first().locator(".tile-queue").textContent(), "1");
    };
    await f.click("#overview");
    await f.fill("#query", "色彩 提案");
    await f.press("#query", "Enter");
    await page.waitForFunction(() => window.lastList.query === "色彩 提案");
    await f.waitForSelector("[data-layout=album] .tile img");
    await paint();
    const pane = f.locator("#gallery-scroll");
    await pane.evaluate(el => { el.scrollTop = 20; });
    assert.equal(await pane.evaluate(el => el.scrollTop), 20);
    await open(0);
    assert.equal(await f.evaluate(() => document.documentElement.style.colorScheme), dark ? "dark" : "light");
    const sources = f.locator(".viewer-source"), delivery = sources.first().locator(".viewer-folder");
    assert.equal(await delivery.locator("bdi").textContent(), provenance.source.alias);
    assert.equal(await sources.nth(2).locator(".viewer-folder").count(), 0);
    assert.ok(await sources.nth(2).locator(".copy-id").isVisible());
    assert.ok((await sources.nth(2).locator("bdi").allTextContents()).includes(provenance.legacy));
    for (const mixed of [sources.nth(1), f.locator(".viewer-cards > *").nth(1)]) {
      assert.match(await mixed.innerText(), zh ? /未绑定/ : /Unbound/);
      assert.equal(await mixed.locator(".viewer-folder, .copy-id").count(), 0);
    }
    const sessions = f.locator(".viewer-review > .viewer-card + .viewer-sub");
    assert.ok(await sessions.first().locator(".viewer-folder").isVisible());
    await checkCopies(f, zh);
    const more = f.getByRole("button", { name: zh ? "更多观察记录" : "More observations" });
    await more.click();
    await f.locator(".viewer-card").nth(2).waitFor();
    assert.equal(await page.evaluate(() => window.lastDetail.obsOffset), 2);
    assert.ok(await more.isHidden());
    assert.equal(await sessions.locator(".copy-id").count(), 2);
    assert.equal(await sessions.locator(".viewer-folder").count(), 2);
    assert.equal(await f.locator("#viewer button button").count(), 0);
    const widths = [320, 1280, 1440, 360];
    for (const width of widths) {
      await page.setViewportSize({ width, height: 800 });
      await paint();
      await noOverflow(f, ["#viewer", ".viewer-body", ".viewer-info", ".viewer-specs", ".viewer-info .viewer-anchors", ".viewer-cards"]);
      const overflow = await f.evaluate(() => [...document.querySelectorAll(
        ".viewer-specs dd,.viewer-anchors button,.viewer-source,.viewer-review,.viewer-sub,.viewer-folder,.copy-id"
      )].filter(el => el.clientWidth && (el.scrollWidth > el.clientWidth || el.getBoundingClientRect().right > innerWidth + 1))
        .map(el => el.className || el.tagName));
      assert.deepEqual(overflow, [], tag + " " + width + ": " + overflow);
    }
    await jump(delivery, aux ? undefined : provenance.source.nodeId, aux ? (zh ? "当前对话" : "Current conversation") : "Delivery");
    await f.click("#back");
    await f.waitForSelector("[data-layout=album] .tile img");
    await paint();
    assert.equal(await f.getAttribute("#overview", "aria-pressed"), "true");
    assert.equal(await f.inputValue("#query"), "色彩 提案");
    assert.equal(await pane.evaluate(el => el.scrollTop), 20);
    await open(0);
    await more.click();
    await jump(sessions.last().locator(".viewer-folder"), provenance.more.nodeId, "Review");
    await open(1);
    const unlinked = f.locator("details .viewer-folder");
    assert.equal(await unlinked.innerText(), zh ? "未关联对话" : "Unlinked local images");
    assert.equal(await sessions.locator(".viewer-folder").count(), 1);
    assert.equal(await f.locator("#viewer .copy-id, #viewer button button").count(), 0);
    await jump(unlinked, provenance.unlinked, zh ? "未关联对话的本地图片" : "Unlinked local images");
    assert.ok((await f.textContent("#crumbs")).includes("Offline project"));
    assert.deepEqual(await page.evaluate(() => window.failures), []);
    assert.deepEqual(errors, []);
    report.provenance.push({ tag, widths, sends });
    console.log(tag, widths, "anchor copy, navigation, Back and unlinked");
  } catch (error) {
    console.error(tag, errors, await page.evaluate(() => [window.calls, window.lastList, window.failures]));
    await page.screenshot({ path: join(out, tag + "-failure.png") });
    throw error;
  } finally { await closeOffline(context); }
}

function actionLabels(aux, zh, canDelete) {
  const labels = [zh ? "打开原图位置" : "Reveal original"];
  if (aux) labels.unshift(zh ? "查看详情" : "View details");
  if (canDelete) labels.push(zh ? "快捷删除" : "Quick delete");
  return labels;
}

// P2-04: no mouse movement, focus or first tap on the card to reveal its buttons.
async function checkTouch({ aux, locale, canDelete, tag }) {
  const context = await offlineContext(360, 720, true);
  const zh = locale === "zh-CN";
  tag += "-touch-360x720";
  try {
    const page = await context.newPage(), errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.evaluate(host, { source: html, aux, locale, canDelete });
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
    await folder.locator(".tile-open").tap();
    assert.equal(await folder.getAttribute("data-selected"), "true");
    await folder.locator(".tile-open").tap();
    await f.locator("#crumbs .alias-rename").waitFor();
    await checkPencil(f.locator("#address"), true);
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
    assert.deepEqual(buttons, actionLabels(aux, zh, canDelete));
    await page.screenshot({ path: join(out, tag + ".png") });
    await actions.getByRole("button", { name: zh ? "打开原图位置" : "Reveal original" }).tap();
    await page.waitForFunction(() => window.revealed);
    assert.equal(await page.evaluate(() => window.revealed), "1".padStart(64, "0"));
    assert.equal(await f.locator("#viewer").isVisible(), false);
    if (aux) {
      await tiles.nth(1).getByRole("button", { name: zh ? "查看详情" : "View details" }).tap();
      await f.locator(".viewer-stage img").waitFor();
      assert.equal(await f.locator("#capture").getAttribute("data-queued"), "false");
    }
    assert.deepEqual(await page.evaluate(() => window.failures), []);
    assert.deepEqual(errors, []);
    report.touch.push({ tag, buttons });
    console.log(tag, "hover:none", buttons);
  } finally { await closeOffline(context); }
}

// Reuse the same live page while resizing: this also exercises CSS breakpoints
// on decoded thumbnails and existing queue cards, not just initial layout.
const viewports = [
  [360, 480], [360, 720], [619, 800], [620, 800], [639, 800], [640, 800], [641, 800],
  [800, 800], [900, 900], [929, 800], [930, 800], [1280, 800], [1440, 900], [1920, 1080],
];

function layoutProbe({ mode, aux, labels }) {
  const get = selector => document.querySelector(selector);
  const box = (selector, parent = document) => parent.querySelector(selector).getBoundingClientRect();
  const verify = (value, reason) => {
    if (!value) throw new Error(innerWidth + "x" + innerHeight + " " + mode + ": " + reason);
  };
  const close = (a, b) => Math.abs(a - b) <= 1;
  const sameRow = (a, b) => close(a.top + a.height / 2, b.top + b.height / 2);
  const scope = box("#scope"), search = box(".search"), filter = box("#filter-toggle"), sort = box("#sorting");
  verify(get("#gallery #scope") && !get("#top #scope"), "misplaced switch");
  for (const selector of ["html", "#top", "main", "#gallery", ".tools", ".search", "#sorting", "#gallery-scroll", "#images"]) {
    const node = get(selector);
    verify(node.scrollWidth <= node.clientWidth, selector + " overflow: " + (node.scrollWidth - node.clientWidth));
  }
  const album = mode === "album" || mode === "albumDraft";
  const draft = mode === "deep" || mode === "albumDraft";
  const query = box("#query").width;
  verify(query >= 98, "query too narrow: " + query);
  if (draft) verify(box("#run-search").width && box("#run-search").left >= box("#query").right, "Enter hint");
  if (innerWidth < 620) {
    verify(scope.bottom < search.top && sameRow(search, filter) && !sort.width, "narrow toolbar");
  } else {
    verify(sameRow(scope, search) && scope.right < search.left && filter.right < sort.left, "search/sort collision");
    verify(innerWidth < 640 ? filter.top > search.bottom && sameRow(filter, sort) :
      sameRow(scope, filter) && sameRow(filter, sort) && search.right < filter.left, "toolbar rows");
    if (!draft || innerWidth >= 930) verify(sort.height <= 40, "sort controls wrapped");
    if (album) verify(box("#groupBy").width && box("#sortBy").width, "missing album selects");
    if (innerWidth >= 640 && innerWidth < 930) {
      verify([6, 7].includes(parseFloat(getComputedStyle(get(".tools")).columnGap)), "compact gap");
    }
  }
  if (aux) {
    const queued = !album && mode !== "folders";
    verify(get("#capture").dataset.queued === String(queued), "unexpected queue state");
    verify(box("#capture").height === (queued ? (innerHeight < 600 ? 194 : 216) : 44), "capture height");
  }
  const cards = Array.from(document.querySelectorAll("#images .tile")), tile = cards[0];
  const rect = tile.getBoundingClientRect(), width = rect.width;
  if (mode === "folders" || mode === "grid") {
    const grid = box("#images"), style = getComputedStyle(get("#images"));
    verify(cards.every(card => card.getBoundingClientRect().width === (aux ? 184 : 200)), "nonuniform tracks");
    const last = cards.map(c => c.getBoundingClientRect()).filter(r => r.top === rect.top).at(-1);
    verify(style.gap === "12px" && style.justifyContent === "center" &&
      close(rect.left - grid.left, grid.right - last.right), "grid alignment");
  }
  if (mode === "folders") return { query, width };
  const buttons = [...tile.querySelectorAll(".tile-actions button")];
  verify(buttons.length === labels.length && buttons.every((b, i) => b.getAttribute("aria-label") === labels[i]),
    "wrong action set");
  if (album) {
    verify(width === rect.height && width >= (aux ? 88 : 110) && width <= (aux ? 96 : 128), "album square");
    verify(!get(".tile-meta"), "album metadata");
    if (buttons.length === 3) verify(box(".tile-actions").height === 76, "album stack");
  } else if (mode === "grid") {
    const cover = box(".tile-cover"), badge = box(".tile-frame .tile-badge"), extra = box(".tile-frame .tile-extra");
    const actions = box(".tile-actions"), title = box(".tile-title", cards[1]);
    const gif = box(".tile-cover", cards[1]), play = box(".tile-load", cards[1]);
    verify(close(gif.width / 4 * 3, gif.height) && sameRow(play, gif) &&
      close(play.left + play.width / 2, gif.left + gif.width / 2), "GIF off-center");
    const line = parseFloat(getComputedStyle(cards[1].querySelector(".tile-title")).lineHeight);
    verify(close(title.height, line * 2), "two-line clamp " + title.height + " vs " + line);
    verify(buttons.every(b => b.offsetHeight === 30 && b.offsetWidth === 30), "action size");
    verify(actions.right <= cover.right && actions.top >= cover.top && actions.bottom < badge.top &&
      actions.right > cover.right - 14 && actions.top < cover.top + 14, "top-right actions");
    verify(badge.bottom <= cover.bottom && badge.bottom > cover.bottom - 14 && badge.left < cover.left + 14 &&
      extra.bottom <= cover.bottom && extra.bottom > cover.bottom - 14 && extra.right > cover.right - 14 &&
      badge.right < extra.left, "bottom badges");
    if (aux) {
      const num = box(".tile-queue"), region = box(".tile-regions");
      verify(num.left < cover.left + 14 && num.top < cover.top + 14 && num.width && region.width &&
        num.right < region.left && sameRow(num, region) && region.right < actions.left, "selection collision");
    }
    const date = box(".tile-info"), usage = box(".tile-usage"), stats = box(".tile-stats");
    verify(close(date.left, stats.left) && close(usage.right, stats.right) && date.right < usage.left, "stats layout");
  } else if (mode === "list") {
    const name = cards[1].querySelector(".tile-title");
    verify(rect.height === 46 && close(name.offsetHeight, parseFloat(getComputedStyle(name).lineHeight)), "list line");
    verify(getComputedStyle(get(".tile-extra"), "::before").content === "none", "duplicate list format");
  } else {
    verify(get(".tile-hit").textContent === "Deep-search match" && box(".tile-hit").height, "missing search hit");
  }
  return { query, width };
}

async function checkWhiteMat(first) {
  const cover = first.locator(".tile-cover");
  const style = await cover.evaluate(el => {
    const img = getComputedStyle(el.querySelector("img"));
    return [img.filter, img.objectFit, getComputedStyle(el, "::after").boxShadow];
  });
  assert.deepEqual(style.slice(0, 2), ["none", "contain"]);
  assert.match(style[2], /inset/);
  assert.match(style[2], /0px 0px 0px 1px/);
  const { width, height, data } = PNG.sync.read(await cover.screenshot());
  const pixel = y => {
    const index = 4 * (width * y + Math.floor(width / 2));
    return [...data.subarray(index, index + 3)];
  };
  assert.deepEqual(pixel(Math.floor(height / 2)), [255, 255, 255]);
  assert.ok(pixel(9).every(channel => channel < 245), "white contents must stand out from the mat");
}

async function checkRetry(card, zh, expectedWidth) {
  const state = await card.evaluate(card => {
    const main = card.querySelector(".queue-open"), button = card.querySelector(":scope > .queue-retry-warm");
    const frame = card.querySelector(".queue-cover").getBoundingClientRect();
    const region = card.querySelector(".queue-region").getBoundingClientRect(), retry = button.getBoundingClientRect();
    const hit = r => document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      text: button.textContent, title: button.title, label: button.getAttribute("aria-label"),
      width: frame.width, size: [retry.height, retry.left - frame.left, frame.bottom - retry.bottom],
      clear: main.contains(hit(frame)) && button.contains(hit(retry)) && retry.right < region.left &&
        retry.width <= frame.width / 2 - 8 && button.scrollWidth <= button.clientWidth &&
        !card.querySelector(".queue-warm").offsetWidth && !button.disabled,
    };
  });
  const title = zh ? "重试预热" : "Retry prewarm";
  assert.deepEqual(state, { text: zh ? "冷回退 ↻" : "Cold ↻", title, label: title,
    width: expectedWidth ?? state.width, size: [24, 6, 6], clear: true });
}

// Real drag selections, queue delivery, prewarm results and manual group retry.
async function addRegions(page, f, zh) {
  await f.click('.viewer-toolbar [aria-label="' + (zh ? "框选" : "Select") + '"]');
  const stage = await f.locator(".viewer-stage").boundingBox();
  const x = stage.x + stage.width / 2, y = stage.y + stage.height / 2;
  for (const offset of [-80, 20]) {
    await page.mouse.move(x + offset, y - 40);
    await page.mouse.down();
    await page.mouse.move(x + offset + 60, y + 20, { steps: 3 });
    await page.mouse.up();
    await f.click(".viewer-footer .primary:enabled");
    await f.waitForSelector(".capture-state[data-status=attached]", { state: "attached" });
  }
  await page.keyboard.press("Escape");
  await f.waitForSelector(".viewer-outline", { state: "hidden" });
}

async function retryQueue(page, f, zh, tag) {
  const strip = f.locator(".queue-rail .queue-card"), modal = f.locator(".queue-dialog .queue-card");
  const last = strip.last();
  await last.locator(".queue-retry-warm").waitFor();
  for (const width of [640, 360]) {
    await page.setViewportSize({ width, height: 720 });
    await last.scrollIntoViewIfNeeded();
    await checkRetry(last, zh, width === 640 ? 136 : 120);
    await page.screenshot({ path: join(out, tag + "-cold-" + width + ".png") });
    await f.click(".capture-action[aria-haspopup=dialog]");
    await checkRetry(modal.last(), zh);
    if (width === 640) await page.keyboard.press("Escape");
  }
  // The first group retry stays cold. A retry on the other member in
  // the rail must warm both, without retrying the unrelated whole image.
  const [sends, count] = await page.evaluate(() => [window.calls.updateModelContext, window.warm.length]);
  await modal.last().locator(".queue-retry-warm").click();
  await page.waitForFunction(count => window.warm.length > count, count);
  await modal.last().locator(".queue-retry-warm").waitFor();
  assert.ok(await modal.last().locator(".queue-open").evaluate(el => el.matches(":focus")));
  await page.keyboard.press("Escape");
  await page.evaluate(() => { window.acceptRetry = true; });
  await strip.nth(1).locator(".queue-retry-warm").click();
  await strip.nth(1).locator(".queue-warm[data-state=ready]").waitFor();
  assert.ok(await strip.nth(1).locator(".queue-open").evaluate(el => el.matches(":focus")));
  assert.equal(await f.locator(".queue-warm[data-state=ready]").count(), 6);
  assert.equal(await page.evaluate(() => window.calls.updateModelContext), sends);
  const [initial, ...retries] = await page.evaluate(count => window.warm.slice(count - 1), count);
  assert.equal(initial.items.length, 3);
  assert.equal(retries.length, 2);
  for (const { items, revision } of retries) {
    assert.ok(revision > initial.revision);
    assert.deepEqual(items, initial.items.map(item => item.region ? { ...item, attempt: revision } : item));
  }
}

// Keep the top image partially visible. Other cards crossing the observer
// boundary can legitimately release URLs, so monitor the anchor's URL only.
async function switchLayout(f) {
  const anchor = await f.locator(".tile").first().elementHandle();
  await anchor.evaluate(el => {
    const pane = document.querySelector("#gallery-scroll");
    pane.scrollTop += el.getBoundingClientRect().top - pane.getBoundingClientRect().top + 100;
  });
  const img = await f.locator(".tile").first().locator("img").elementHandle();
  const src = await img.getAttribute("src");
  assert.match(src, /^blob:/);
  for (const layout of ["list", "grid", "list"]) {
    await f.click("#" + layout);
    const position = await f.evaluate(async ({ anchor, img, src }) => {
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      const top = document.querySelector("#gallery-scroll").getBoundingClientRect().top;
      return [anchor === document.querySelector(".tile"), img === anchor.querySelector("img") && img.src === src,
        Math.round(anchor.getBoundingClientRect().top - top)];
    }, { anchor, img, src });
    assert.deepEqual(position.slice(0, 2), [true, true], "card or object URL rebuilt");
    assert.ok(Math.abs(position[2] + 30) <= 1, JSON.stringify(position));
  }
  await img.dispose();
  await anchor.dispose();
}

async function checkMatrix({ aux, locale, canDelete, tag }) {
  const zh = locale === "zh-CN", labels = actionLabels(aux, zh, canDelete);
  const context = await offlineContext(900, 900), page = await context.newPage(), errors = [];
  const cases = viewports.map(([width, height]) => ({ tag, width, height }));
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.evaluate(host, { source: html, aux, locale, canDelete, matrix: true });
    await page.frameLocator("iframe").locator(".tile").first().waitFor();
    const f = page.frames()[1], tiles = f.locator(".tile"), first = tiles.first();
    const resize = async (width = 900, height = 900) => {
      await page.setViewportSize({ width, height });
      await f.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    };
    const sweep = async mode => {
      for (const row of cases) {
        await resize(row.width, row.height);
        row[mode] = await f.evaluate(layoutProbe, { mode, aux, labels });
      }
      await resize();
    };
    if (aux) await f.click("#up");
    await f.waitForSelector(".folder");
    await sweep("folders");
    await selectCard(page, f.locator(".folder").first());
    await f.click("#overview");
    await f.waitForSelector("[data-layout=album] .tile img");
    const square = await first.boundingBox();
    await selectCard(page, first);
    assert.deepEqual(await first.boundingBox(), square, "the selection chip must not shift the album");
    await sweep("album");
    // Combine the two English selects with an unsubmitted deep-search hint.
    await f.selectOption("#groupBy", "none");
    await f.fill("#query", "Overview");
    await f.press("#query", "Enter");
    await f.click("#filter-toggle");
    await f.check("#deep");
    await page.waitForFunction(() => window.lastList.groupBy === "none" && window.lastList.searchIn === "all");
    await f.waitForSelector("[data-layout=album] .tile img");
    await f.fill("#query", "pending");
    await sweep("albumDraft");
    assert.equal(await page.evaluate(() => window.lastList.query), "Overview");
    await f.click("#folders");
    await openCard(f.locator(".folder").first());
    await f.waitForSelector("#crumbs .alias-rename");
    const address = f.locator("#address"), pencil = address.locator(".alias-rename");
    await page.mouse.move(0, 0);
    await f.focus("#nav-refresh");
    await checkPencil(address, false);
    const rect = await pencil.boundingBox();
    await address.hover();
    await checkPencil(address, true);
    assert.deepEqual(await pencil.boundingBox(), rect, "pencil must not reflow breadcrumbs");
    await page.mouse.move(0, 0);
    await f.focus("#crumbs [aria-current]");
    await page.keyboard.press("Tab");
    assert.ok(await pencil.evaluate(el => el.matches(":focus-visible")));
    await checkPencil(address, true);
    await f.focus("#query");
    await checkPencil(address, false);

    const title = (zh ? "截图" : "Screenshot") + " 12-26 00:19:49";
    const text = (i, selector) => tiles.nth(i).locator(selector).textContent();
    assert.equal(await text(0, ".tile-title"), title);
    assert.equal(await text(0, ".tile-frame .tile-extra"), "640×360");
    assert.equal(await text(0, ".tile-stats .tile-info"), "12/26 00:19:49");
    assert.equal(await text(0, ".tile-stats .tile-usage"), zh ? "引用 4 次" : "Used 4×");
    assert.equal(await text(1, ".tile-info"), (new Date().getFullYear() - 1) + "/12/26 00:19:49");
    assert.equal(await text(2, ".tile-stats"), "—");
    assert.equal(await tiles.nth(2).locator(".tile-badge,.tile-usage").count(), 0);
    assert.doesNotMatch(await tiles.nth(2).locator(".tile-open").getAttribute("aria-label"), /无记录|No notes/);
    assert.ok((await f.locator(".tile-stats").allTextContents()).every(t => !t.includes("·")));
    assert.deepEqual((await f.locator(".tile-format").allTextContents()).slice(0, 6),
      ["PNG", "GIF", "PNG", "PNG", "PNG", "JPG"]);
    assert.deepEqual((await f.locator(".tile-title").allTextContents()).slice(2, 6),
      ["011", "wrong.jpg", "image.png", "photo"]);
    await first.locator("img").waitFor();
    await checkWhiteMat(first);
    if (aux) {
      const queueVis = tile => tile.locator(".tile-queue").evaluate(el => {
        const s = getComputedStyle(el);
        return [Number(s.opacity), s.pointerEvents !== "none"];
      });
      await page.mouse.move(0, 0);
      assert.deepEqual(await queueVis(first), [0, false], "unqueued + stays hidden until hover");
      await first.hover();
      assert.deepEqual(await queueVis(first), [1, true], "unqueued + appears on hover");
    }
    await selectCard(page, first);
    if (aux) {
      await toggleQueue(first);
      await f.waitForSelector(".queue-rail .queue-name");
      await f.focus("#query");
      await page.mouse.move(0, 0);
      const queuedVis = await first.locator(".tile-queue").evaluate(el => {
        const s = getComputedStyle(el);
        return [Number(s.opacity), s.pointerEvents !== "none"];
      });
      assert.deepEqual(queuedVis, [1, true], "queued badge stays permanently visible");
      await first.hover();
      await first.locator(".tile-actions button").first().click();
    } else await openCard(first);
    await f.waitForSelector(".viewer-stage img");
    assert.equal(await f.textContent(".viewer-header h2"), title);
    assert.equal(await f.getAttribute(".viewer-stage img", "alt"), title);
    assert.equal(await f.locator(".delete-record").count(), canDelete ? 1 : 0);
    if (aux) await addRegions(page, f, zh);
    await page.keyboard.press("Escape");
    await f.waitForSelector(".tile-cover img");
    if (aux) {
      const label = title + " · 640×360";
      assert.equal(await f.textContent(".queue-rail .queue-name"), label);
      assert.equal(await page.evaluate(() => window.labels[0]), "🖼 " + label);
      assert.equal(await text(0, ".tile-queue"), "1");
      assert.equal(await text(0, ".tile-regions"), zh ? "2区" : "2R");
    }
    await sweep("grid");
    await first.hover();
    await page.screenshot({ path: join(out, tag + "-cards.png") });
    if (aux) {
      await retryQueue(page, f, zh, tag);
      await resize();
      await toggleQueue(tiles.nth(2));
      await page.waitForFunction(() => window.labels.length === 4);
      assert.equal(await f.locator(".queue-rail .queue-name").last().textContent(), "011.png");
      assert.equal(await page.evaluate(() => window.labels.at(-1)), "🖼 011.png");
    }
    await switchLayout(f);
    await sweep("list");
    const long = tiles.nth(1);
    await selectCard(page, long, ".tile-title");
    for (const layout of ["list", "grid"]) {
      if (layout === "grid") await f.click("#grid");
      assert.equal(await long.getAttribute("data-selected"), "true");
      assert.ok(await long.locator(".tile-title").evaluate(title =>
        title.clientHeight >= title.scrollHeight - 1 && title.clientWidth >= title.scrollWidth - 1),
        "selected " + layout + " title expands in place");
    }
    assert.equal((await long.boundingBox()).width, aux ? 184 : 200);
    await f.selectOption("#sortBy", "bytes");
    await first.locator('.tile-info:text("6 KiB")').waitFor();
    await f.fill("#query", "Deep");
    await f.press("#query", "Enter");
    await f.click("#filter-toggle");
    await f.check("#deep");
    await f.waitForSelector(".tile-hit");
    await f.fill("#query", "pending");
    assert.equal(await f.innerText("#run-search"), zh ? "按 Enter 搜索" : "Press Enter");
    await sweep("deep");
    assert.equal(await page.evaluate(() => window.lastList.query), "Deep");
    assert.deepEqual(await page.evaluate(() => window.failures), []);
    assert.deepEqual(errors, []);
    report.matrix.push(...cases);
    console.log(tag, cases.length, "viewports; minimum query",
      Math.floor(Math.min(...cases.flatMap(c => [c.folders, c.album, c.albumDraft, c.grid, c.list, c.deep].map(m => m.query)))), "px");
  } catch (error) {
    console.error(tag, errors, await page.evaluate(() => [window.calls, window.failures]));
    await page.screenshot({ path: join(out, tag + "-failure.png") });
    throw error;
  } finally { await closeOffline(context); }
}

async function checkDesktop(aux) {
  const tag = (aux ? "aux" : "global") + "-desktop";
  const context = await offlineContext(1000, 800), page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.evaluate(host, { source: html, aux, matrix: true });
    await page.frameLocator("iframe").locator(".tile").first().waitFor();
    const f = page.frames()[1], tiles = f.locator("#images .tile:not(.folder)"), first = tiles.first();
    const paint = () => f.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    if (!aux) await openCard(f.locator(".folder").first());
    await first.waitFor();
    const metric = first.locator(".tile-info"), title = first.locator(".tile-title");
    assert.equal(await metric.textContent(), "12/26 00:19:49");
    const reads = await page.evaluate(() => window.calls.list);
    await f.click("#settings-toggle");
    await f.waitForSelector("#settings-back:enabled");
    if (!aux) await f.click("#settings-nav-display");
    // A legacy settings response lacks all three keys. Even the suspended
    // gallery must update before navigating back, without another list read.
    for (const [control, value] of [["#grid-size-global", "large"], ["#grid-size-aux", "small"], ["#show-seconds", "false"]]) {
      assert.equal(await f.inputValue(control), control === "#show-seconds" ? "true" : "medium");
      await f.selectOption(control, value);
      await f.waitForSelector(control + ":enabled");
      assert.equal(await f.inputValue(control), value);
      assert.equal(await f.getAttribute("body", "data-card-size"), !aux ? "large" : control === "#grid-size-global" ? "medium" : "small");
    }
    assert.equal(await metric.textContent(), "12/26 00:19");
    assert.equal(await title.textContent(), "截图 12-26 00:19");
    await f.click("#settings-back");
    await first.waitFor();
    assert.equal((await first.boundingBox()).width, aux ? 156 : 248);
    assert.equal(await page.evaluate(() => window.calls.list), reads);

    await f.click("#list");
    await paint();
    const pane = f.locator("#gallery-scroll"), bar = f.locator(".selection-bar");
    const top = (await first.boundingBox()).y;
    await selectCard(page, first);
    await tiles.nth(2).locator(".tile-open").click({ modifiers: ["Control"] });
    await bar.waitFor();
    assert.equal((await first.boundingBox()).y, top, "selection bar moved the first row");
    assert.ok(await bar.evaluate(el => {
      const r = el.getBoundingClientRect(), pane = el.parentElement, p = pane.getBoundingClientRect();
      return Math.abs(r.left + r.width / 2 - p.left - pane.clientWidth / 2) <= 1 && Math.abs(r.bottom - p.bottom) <= 12;
    }), "selection bar must be centered at the bottom of the scroll pane");
    await first.locator('[aria-label="打开原图位置"]').click();
    await f.waitForSelector("#toast:visible");
    const toast = await f.locator("#toast").boundingBox();
    assert.ok(toast.y >= 0 && toast.y + toast.height < (await bar.boundingBox()).y, "toast obscures selection");

    await tiles.nth(2).locator(".tile-open").click({ button: "right" });
    const menu = f.locator(".tile-menu");
    await menu.waitFor();
    const rect = await menu.boundingBox();
    await pane.evaluate(el => el.scrollTop = 360);
    await paint();
    assert.equal(await pane.evaluate(el => el.scrollTop), 360);
    assert.deepEqual(await menu.boundingBox(), rect, "scroll displaced or dismissed the menu");
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached" });
    assert.ok(await tiles.nth(2).locator(".tile-open").evaluate(el => document.activeElement === el));

    const row = tiles.nth(11), label = row.locator(".tile-title");
    const original = await label.textContent(), id = await row.getAttribute("data-id");
    assert.equal(original, "Map", "display title omits the matching filename suffix");
    await selectCard(page, row);
    await bar.waitFor({ state: "hidden" });
    await label.click(); // A separate title click, not a double-click or F2.
    const input = row.locator(".tile-rename-input");
    assert.equal(await input.inputValue(), original);
    await input.fill("已改名");
    await input.press("Enter");
    await row.locator('.tile-title:text-is("已改名")').waitFor();
    await paint();
    assert.equal(await page.evaluate(() => window.calls.manage), 1);
    assert.equal(await pane.evaluate(el => el.scrollTop), 360);
    assert.deepEqual(await f.locator(".tile[data-selected]").evaluateAll(nodes => nodes.map(n => n.dataset.id)), [id]);

    await page.setViewportSize({ width: 260, height: 800 });
    await paint();
    const normal = tiles.nth(12).locator(".tile-title");
    const narrow = await normal.boundingBox();
    assert.ok(narrow?.width > 0 && narrow.x >= 0 && narrow.x + narrow.width <= 260 && await normal.isVisible());
    assert.ok(await normal.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }), "narrow List title is covered or outside the viewport");
    await noOverflow(f, ["#gallery-scroll", "#images"]);
    assert.deepEqual(await page.evaluate(() => window.failures), []);
    assert.deepEqual(errors, []);
    report.desktop.push({ tag, titleWidth: narrow.width });
    console.log(tag, "display, selection, toast, menu, rename; 260px List title", narrow.width, "px");
  } catch (error) {
    console.error(tag, errors, await page.evaluate(() => [window.calls, window.failures]));
    await page.screenshot({ path: join(out, tag + "-failure.png") });
    throw error;
  } finally { await closeOffline(context); }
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
      space: innerHeight - tiles[0].top, contentWidth: get("images").getBoundingClientRect().width,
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
      assert.match(await f.textContent("#settings-budget .cache-policy"), /裁切空间.*256 MiB.*268435456 B/);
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
        await selectCard(page, copies.first());
        assert.notEqual(await copies.last().getAttribute("data-selected"), "true");
        await toggleQueue(copies.first());
        await f.waitForSelector(".queue-rail img:not([hidden])");
        await paint();
        const after = await measure();
        assert.deepEqual([before.stage, after.stage, after.toolbar], [44, 216, before.toolbar + 216 - 44]);
        assert.deepEqual(await copies.locator(".tile-queue").allTextContents(), ["1", "1"]);
        // Selection belongs to one card; queue membership follows the SHA
        // across both project groups. Both buttons now expose aria-pressed.
        assert.equal(await copies.locator(".tile-open[aria-pressed=true]").count(), 1);
        assert.equal(await copies.locator(".tile-queue[aria-pressed=true]").count(), 2);
        assert.equal(await f.locator(".queue-rail .queue-open").count(), 1);
        await first.hover();
        const dimensions = await copies.first().evaluate(tile => {
          const rect = el => el.getBoundingClientRect();
          const badge = rect(tile.querySelector(".tile-queue")), actions = tile.querySelector(".tile-actions");
          return [rect(tile).width, rect(tile).height, badge.width, badge.height, badge.left - rect(tile).left,
            rect(actions).left > badge.right, rect(actions).bottom <= rect(tile).bottom, rect(actions).height,
            getComputedStyle(actions).flexDirection, getComputedStyle(actions).opacity,
            ...Array.from(actions.children, el => [rect(el).width, rect(el).height, rect(el.querySelector("svg")).width])];
        });
        assert.deepEqual(dimensions, [88, 88, 18, 18, 4, true, true, 76, "column", "1", [24, 24, 14], [24, 24, 14], [24, 24, 14]]);
        assert.ok(await f.locator(".tile-load[aria-label='播放 GIF']").evaluate(play => {
          const tile = play.closest(".tile"), actions = tile.querySelector(".tile-actions");
          return tile.offsetWidth === 88 && play.getBoundingClientRect().right <= actions.getBoundingClientRect().left;
        }));
        assert.equal(await f.locator("#images [title]").count(), 0);
        size.minimum = dimensions;
        await shot("album-selected-88");
        await toggleQueue(copies.last());
        await f.waitForSelector("#capture[data-queued=false]");
        assert.equal(await copies.locator(".tile-open[aria-pressed=true]").count(), 1);
        assert.equal(await copies.locator(".tile-queue[aria-pressed=true]").count(), 0);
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
        if (aux) await second.locator(".tile-actions button").first().click();
        else await openCard(second);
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
    // Six 184px columns can beat List. This fixture fits two Grid rows in
    // 600px; only the first row has the taller current-conversation badge.
    const columns = Math.floor((grid.contentWidth + 12) / ((aux ? 184 : 200) + 12));
    assert.equal(grid.in600, columns * 2);
    assert.equal(grid.visible % columns, 0);
    assert.equal(folder.visible, Math.floor(folder.space / 52));
    assert.equal(folder.overflow, 0);
    const id = await f.locator(".folder-thread").first().evaluate(el => [el.textContent, el.scrollWidth <= el.clientWidth]);
    assert.deepEqual(id, ["会话 ID：00000000-1234-4123-8888-e1e210abcdef", width > 360]);
    await shot("threads");
    if (aux) await f.click("#home");
    else await openCard(f.locator(".folder").first());
    await f.waitForSelector(".tile:not(.folder) img");
    await paint();
    if (width === 360) await noOverflow(f, ["#nav", "#address", "#crumbs"]);
    const rows = await measure();
    assert.equal(rows.height, 46);
    assert.equal(rows.in600, 13);
    assert.equal(rows.in600, baseline.in600);
    assert.ok(rows.visible >= baseline.visible - 1, JSON.stringify({ rows, baseline }));
    assert.equal(rows.overflow, 0);
    assert.equal(await f.locator('[data-layout=list] .tile-actions button[aria-label="快捷删除"][aria-haspopup=dialog]').count(), 48);
    assert.equal(await f.isVisible("#pages"), false);
    await shot("images");
    const fullStage = height < 600 ? 194 : 216;
    const toolbar = rows.toolbar + (aux ? fullStage - 44 : 0);
    if (aux) {
      assert.equal(rows.stage, 44);
      await toggleQueue(f.locator(".tile").first());
      await f.waitForSelector(".queue-rail img:not([hidden])");
      await paint();
      const queued = await measure();
      assert.equal(queued.stage, fullStage);
      assert.equal(queued.toolbar, toolbar);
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
    assert.equal(scrolled.toolbar, toolbar - (rows.fixed ? 0 : 360));
    // Use a fully visible target so automation doesn't scroll before pointerdown.
    const target = f.locator(".tile").nth(8);
    const inspect = () => aux ? target.locator('.tile-actions [aria-label="查看详情"]').click() : openCard(target);
    await inspect();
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
      assert.equal(pending.stage, fullStage);
      assert.equal(pending.toolbar, toolbar);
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
      await inspect();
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
      assert.deepEqual(await action.evaluate(el => [el.offsetWidth, el.offsetHeight,
        el.lastElementChild.getAttribute("aria-label")]), [aux ? 98 : 64, 30, "快捷删除"]);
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
  } finally { await closeOffline(context); }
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
    assert.equal(await page.evaluate(() => window.version), version);
    assert.ok(await f.isHidden("#boot"));
    assert.equal(await page.evaluate(() => window.calls.health + window.calls.logs), 0);
    let before, settingsCalls;
    if (desktop) {
      await openCard(f.locator(".folder").first());
      await openCard(f.locator(".tile:not(.folder)").first());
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
    assert.match(await f.textContent("#health .cache-policy"), /256 MiB.*268435456 B/);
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
  } finally { await closeOffline(context); }
}

// Use a fresh host per scenario. Only the synthetic settings object survives
// reloading the iframe; the App never receives a browser storage backend.
async function checkRelease(tag, options, check) {
  const context = await offlineContext(options.width ?? (options.model || !options.aux ? 1280 : 360), options.height ?? 900);
  const page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.evaluate(host, { source: html, ...options });
    await page.frameLocator("iframe").locator(options.emptyVault || options.emptyThread ? "#empty" : ".tile").first().waitFor();
    const f = page.frames()[1];
    assert.equal(await page.evaluate(() => window.version), version);
    await check(page, f, options);
    assert.deepEqual(await page.evaluate(() => window.failures), []);
    assert.deepEqual(errors, []);
    report.release.push(tag);
    console.log(tag, "ok");
  } catch (error) {
    console.error(tag, errors, await page.evaluate(() => [window.calls, window.failures]));
    await page.screenshot({ path: join(out, tag + "-failure.png") });
    throw error;
  } finally { await closeOffline(context); }
}

async function checkHistory(page, f) {
  const toggle = f.locator(".capture-history-toggle"), rail = f.locator(".capture-history");
  const tabs = f.locator(".capture-heading .switch button"), queued = f.locator(".queue-rail .queue-card");
  const sent = "本对话已发 (1图·2选区)";
  await toggle.waitFor();
  const origin = await toggle.boundingBox();
  async function empty(open) {
    assert.equal(await toggle.innerText(), sent + (open ? " ▴" : " ▾"));
    assert.equal(await toggle.getAttribute("aria-expanded"), String(open));
    assert.deepEqual(await toggle.boundingBox(), origin);
    assert.equal(await f.locator("#capture[data-queued=false] .capture-drop").evaluate(el => el.offsetHeight), 44);
    assert.equal(await rail.isVisible(), open);
    assert.equal(await f.isVisible(".capture-tray"), open);
    assert.ok(await f.isVisible(".capture-more") && await f.isHidden(".capture-heading"));
    assert.equal(await f.getByRole("button", { name: "待发送 (0)" }).count(), 0);
    await noOverflow(f, ["#capture"]);
  }
  await empty(false);
  await toggle.click();
  await rail.locator("img").first().waitFor();
  await empty(true);
  assert.ok(await f.isHidden(".capture-history-clear"), "legacy host cannot clear sent history");
  assert.deepEqual(await rail.locator(".queue-name").allTextContents(), ["水岸 · 色彩提案 1"]);
  assert.equal(await rail.locator(".queue-region").innerText(), "2选区");
  await toggle.click();
  await empty(false);
  await toggle.click();
  await rail.locator(".queue-open").focus();
  await page.keyboard.press("Escape");
  await empty(false);
  assert.ok(await toggle.evaluate(el => el === document.activeElement));
  await page.keyboard.press("Enter");
  await empty(true);
  assert.equal(await page.evaluate(() => window.calls.updateModelContext), 0);
  const add = rail.getByRole("button", { name: "↺ 再次加入" });
  await add.click();
  await f.waitForSelector(".capture-state[data-status=attached]", { state: "attached" });
  assert.deepEqual(await tabs.allTextContents(), ["待发送 (1)", sent]);
  assert.ok(await add.evaluate(el => el === document.activeElement));
  const height = () => f.locator("#capture").evaluate(el => el.offsetHeight);
  assert.equal(await height(), 216);
  await tabs.first().click();
  assert.equal(await height(), 216);
  assert.equal(await tabs.first().getAttribute("aria-pressed"), "true");
  assert.ok(await rail.isHidden() && await toggle.isHidden() && await queued.isVisible());
  const sha = "1".padStart(64, "0");
  assert.equal(await queued.getAttribute("data-sha256"), sha);
  assert.equal(await queued.locator(".queue-region").count(), 0);
  assert.deepEqual(await page.evaluate(() => window.draft.map(item => item.text)), [
    '[agy-iris] Original image 640×360.\nref=' + sha + '\nUse iris_inspect; use layout:"pages" for full reading.',
  ]);
  await tabs.last().click();
  assert.equal(await tabs.last().getAttribute("aria-pressed"), "true");
  assert.ok(await rail.isVisible() && await queued.isHidden());
  assert.equal(await height(), 216);
  await tabs.first().click();
  assert.ok(await queued.isVisible());
  assert.equal(await page.evaluate(() => window.calls.updateModelContext), 1, "switching tabs must not resend");
  await queued.locator(".queue-remove").click();
  await toggle.waitFor();
  await empty(false);
  assert.ok(await toggle.evaluate(el => el === document.activeElement));
}

async function checkClearCurrent(page, f) {
  const capture = f.locator("#capture"), toggle = capture.locator(".capture-history-toggle");
  const clear = capture.getByRole("button", { name: "清空本对话", exact: true });
  await toggle.click();
  await capture.locator(".capture-history .queue-open").waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.equal(await capture.locator(".capture-history-foot small:visible").innerText(), "按对话保存在本地资料库，跨重启保留");
  await noOverflow(f, ["#capture", ".capture-history-foot"]);
  const reads = await page.evaluate(() => window.calls.consumption);
  await clear.click();
  await toggle.waitFor({ state: "hidden" });
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await capture.locator(".capture-history > *").count(), 0);
  assert.ok(await capture.locator(".capture-tray").isHidden() && await clear.isHidden());
  assert.ok(await capture.locator(".capture-drop").evaluate(el => el === document.activeElement),
    "clearing current history must restore keyboard focus to drop zone");
  assert.deepEqual(await page.evaluate(() => window.historyClears),
    [{ action: "clearHistory", scope: "current", vaultEpoch: 1 }]);
  assert.deepEqual(await page.evaluate(() => [window.calls.consumption, window.calls.updateModelContext]),
    [reads, 0], "the receipt alone collapses history without polling or touching the draft");
}

async function checkClearAll(page, f) {
  await f.click("#health-toggle");
  await f.waitForSelector(".health-more:enabled");
  const controls = f.locator("#health .health-history-clear");
  const cell = f.locator('.health-scroll tbody td[title="history.clear"]');
  assert.equal(await cell.count(), 0);
  await controls.getByRole("button", { name: "清空全部已发历史", exact: true }).click();
  await cell.waitFor();
  assert.deepEqual(await page.evaluate(() => window.historyClears),
    [{ action: "clearHistory", scope: "all", vaultEpoch: 1 }]);
  assert.deepEqual(await page.evaluate(() => [window.calls.health, window.calls.logs]), [2, 2]);
  assert.equal(await controls.locator('.clear-result[data-tone="ok"]:visible').innerText(),
    "已发历史已清空 · 已清理 2 个对话、7 条记录。");
  await f.selectOption(".health-event", "history.clear");
  assert.equal(await f.locator(".health-scroll tbody tr").count(), 1);
  assert.match(await cell.innerText(), /^清理已发历史/);
  assert.equal(await f.innerText(".health-scroll tbody .health-result"), "成功");
}

async function openModel(f) {
  const tile = f.locator("#images .tile:not(.folder)").first();
  await tile.hover();
  await tile.getByRole("button", { name: "查看详情", exact: true }).click();
  const stage = f.locator(".viewer-stage"), image = stage.locator("img:visible");
  const button = name => f.getByRole("button", { name, exact: true });
  const toggle = button("模型视角"), strip = f.locator(".viewer-model"), prompt = strip.locator("pre");
  const paint = () => f.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await stage.waitFor();
  return { stage, image, button, toggle, strip, prompt, paint };
}

async function checkModel(page, f, { model, metadataOnly }) {
  const { stage, image, button, toggle, strip, prompt, paint } = await openModel(f);
  if (metadataOnly) {
    assert.match(await stage.locator(".viewer-hint").innerText(), /超出预览范围/);
    assert.ok(await f.isVisible(".viewer-card") && await f.isHidden(".viewer-marks"));
    await toggle.click();
    await prompt.waitFor();
    assert.match(await strip.innerText(), /仅提供路径与元数据/);
    assert.ok(await image.isHidden() && await f.isHidden(".viewer-marks"));
    assert.equal(await page.evaluate(() => window.calls.updateModelContext), 0);
    return;
  }
  await image.waitFor();
  const original = await image.getAttribute("src");
  assert.ok(await strip.isHidden());
  if (model !== "unsupported") await button("框选").click();
  await toggle.click();
  await prompt.waitFor();
  await paint();
  assert.equal(await toggle.getAttribute("aria-pressed"), "true");
  const routes = {
    direct: ["原图直读 · 模型直接无损查看", "640×360", "1:1"],
    single: ["单图概览", "320×180", "按需渲染", "仅概览"],
    fold: ["折叠概览 · 3段", "320×180", "已命中缓存", "仅概览"],
    unsupported: ["不支持像素裁切 · 仅提供路径与元数据", "640×360", "仅概览"],
  };
  assert.deepEqual(await strip.locator(".viewer-tag").allTextContents(), routes[model]);
  await noOverflow(f, [".viewer-model", ".viewer-model .viewer-anchors"]);
  assert.match(await prompt.evaluate(el => getComputedStyle(el).fontFamily), /monospace/i);
  const full = await prompt.textContent(), sha = "1".padStart(64, "0");
  assert.ok(full.includes("[agy-iris] Original image 640×360.\nref=" + sha + "\nUse iris_inspect"));
  const rendered = model === "single" || model === "fold";
  assert.equal(await image.getAttribute("src") !== original, rendered);
  await f.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { value: { async writeText(text) { window.copied = text; } } });
  });
  const copy = async () => {
    await button("复制文本").click();
    const value = await prompt.textContent();
    assert.equal(await f.evaluate(() => window.copied), value.slice(value.indexOf("\n") + 1));
  };
  if (model === "direct") {
    // Inspect the live prompt twice *before* pointerup, in original pixels.
    const box = await image.boundingBox();
    await page.mouse.move(box.x + 100, box.y + 60);
    await page.mouse.down();
    const drag = async (x, y) => {
      await page.mouse.move(box.x + x, box.y + y, { steps: 3 });
      const text = await prompt.textContent();
      assert.ok(text.includes("ref=" + sha + "\niris_crop boxes="));
      const [region] = JSON.parse(text.split("boxes=")[1]);
      await paint();
      assert.equal(await f.innerText(".viewer-status"), `选区 (${region.x}, ${region.y}) · ${region.w} × ${region.h}`);
      return region;
    };
    const a = await drag(180, 120), b = await drag(290, 200);
    await page.mouse.up();
    assert.ok(a.x === b.x && a.y === b.y && a.w < b.w && a.h < b.h);
    await copy();
    await button("取消选区").click();
    assert.equal(await prompt.textContent(), full);
  } else if (rendered) {
    // An overview has its own pixel space. Only original-coordinate
    // observations, not gestures on the mosaic, can change this ROI.
    assert.ok(await button("框选").isDisabled() && await f.isHidden(".viewer-marks"));
    const cards = f.locator(".viewer-card");
    await cards.first().click();
    assert.ok((await prompt.textContent()).endsWith('iris_crop boxes=[{"x":80,"y":40,"w":120,"h":60}]'));
    await copy();
    await cards.nth(1).click();
    assert.equal(await prompt.textContent(), full);
  } else await copy();
  await toggle.click();
  await paint();
  assert.equal(await toggle.getAttribute("aria-pressed"), "false");
  assert.ok(await strip.isHidden() && await f.isHidden(".viewer-outline"));
  assert.equal(await image.getAttribute("src"), original);
  if (model !== "unsupported") {
    assert.equal(await stage.getAttribute("data-mode"), "box");
    assert.ok(await button("框选").isEnabled() && await f.isVisible(".viewer-marks"));
  }
  assert.deepEqual(await page.evaluate(() => window.modelRequests.map(a => [a.sha256, a.tier, a.offset])), [[sha, "model", 0]]);
  assert.equal(await page.evaluate(() => window.calls.updateModelContext), 0);
}

async function checkPackedSheet(page, f) {
  const tiles = f.locator("#images .tile:not(.folder)");
  const refs = ["2", "1"].map(n => n.padStart(64, "0"));
  for (const i of [1, 0]) {
    await toggleQueue(tiles.nth(i));
    await f.waitForSelector(".capture-state[data-status=attached]", { state: "attached" });
  }
  const texts = await page.evaluate(() => window.draft.map(item => item.text));
  assert.equal(texts.length, 2);
  assert.ok(texts[0].endsWith("iris_sheet refs=" + JSON.stringify(refs) + ' grid="pack"'));
  assert.ok(texts[1].endsWith("ref=" + refs[1]));
  assert.doesNotMatch(texts[1], /iris_sheet/);
}

async function checkModelLayout(page, f) {
  const { stage, image, button, toggle, strip, prompt, paint } = await openModel(f);
  const collapse = button("展开或收起提示文本"), outline = f.locator(".viewer-outline");
  await image.waitFor();
  await button("100%").click();
  await button("框选").click();
  await paint();
  // At 100% the bitmap extends past the stage. Draw a selection near
  // the bottom that the new header alone would otherwise fully clip.
  const before = await stage.boundingBox();
  const x = before.x + before.width / 2, y = before.y + before.height;
  await page.mouse.move(x + 70, y - 24);
  await page.mouse.down();
  await page.mouse.move(x + 110, y - 6, { steps: 3 });
  await page.mouse.up();
  await outline.waitFor();
  const original = await outline.boundingBox(), status = await f.innerText(".viewer-status");
  await toggle.click();
  await strip.waitFor();
  await paint();
  assert.ok(await prompt.isHidden());
  assert.equal(await collapse.getAttribute("aria-expanded"), "false");
  const area = await stage.boundingBox(), moved = await outline.boundingBox();
  assert.ok(original.y >= area.y + area.height, "fixture must force the selection out of view");
  assert.ok(Math.abs(moved.x + moved.width / 2 - area.x - area.width / 2) <= 1 &&
    Math.abs(moved.y + moved.height / 2 - area.y - area.height / 2) <= 1, "selection was not centered");
  assert.equal(await f.innerText(".viewer-reading"), "100%");
  assert.equal(await f.innerText(".viewer-status"), status);
  await collapse.click();
  await prompt.waitFor();
  assert.equal(await collapse.getAttribute("aria-expanded"), "true");
  const boxes = [], sha = "1".padStart(64, "0");
  async function attach(n) {
    const preview = await prompt.textContent();
    assert.match(preview, /iris_crop boxes=/);
    assert.doesNotMatch(preview, /区域\d/);
    const body = preview.slice(preview.indexOf("\n") + 1);
    boxes.push(JSON.parse(body.split("boxes=")[1])[0]);
    await button("加入选区").click();
    await page.waitForFunction(n => window.draft?.length === n, n);
    await f.waitForSelector(".capture-state[data-status=attached]", { state: "attached" });
    const draft = await page.evaluate(() => window.draft), item = draft.at(-1);
    const label = item._meta["com.google.antigravity/ui"].label;
    assert.ok(label.endsWith("区域" + n));
    assert.equal(await prompt.textContent(), label + "\n" + body, "Viewer keeps the individual ROI preview");
    if (n === 1) assert.equal(item.text, body);
    else {
      assert.match(draft[0].text, /Packed crop group 1 \(1\/2,/);
      assert.ok(draft[0].text.endsWith("iris_crop ref=" + sha + " boxes=" + JSON.stringify(boxes)));
      assert.match(item.text, /Packed crop group 1 \(2\/2,/);
      assert.ok(item.text.endsWith("ref=" + sha + "\nbox=" + JSON.stringify(boxes[1])));
    }
  }
  await attach(1);
  await page.setViewportSize({ width: 360, height: 800 });
  await paint();
  // Horizontal scroll is necessary for the SHA, but all four lines
  // must fit above the scrollbar. Content changes and reopening reset it.
  async function scrollPrompt() {
    assert.equal(await prompt.evaluate(el => el.scrollHeight - el.clientHeight), 0);
    assert.ok(await prompt.evaluate(el => (el.scrollLeft = 80, el.scrollLeft > 0)));
  }
  await scrollPrompt();
  await collapse.click();
  await collapse.click();
  assert.equal(await prompt.evaluate(el => el.scrollLeft), 0);
  await scrollPrompt();
  await f.locator(".viewer-card").first().click();
  assert.equal(await prompt.evaluate(el => el.scrollLeft), 0);
  assert.ok((await prompt.textContent()).endsWith('iris_crop boxes=[{"x":80,"y":40,"w":120,"h":60}]'));
  await attach(2);
  await button("返回图库").click();
  await f.waitForSelector(".queue-rail .queue-region");
  assert.deepEqual(await f.locator(".queue-rail .queue-region").allTextContents(), ["区域 1", "区域 2"]);
  assert.equal(await page.evaluate(() => window.calls.updateModelContext), 2);
}

async function checkGuide(page, f, { aux, emptyVault, emptyThread }) {
  const dialog = f.locator("#onboarding-dialog[open]");
  const start = dialog.getByRole("button", { name: "开始使用" });
  const close = dialog.getByRole("button", { name: "关闭" });
  async function checkTrap() {
    await dialog.waitFor();
    assert.equal(await dialog.locator("li").count(), 3);
    assert.equal(await dialog.locator("li").nth(1).innerText(),
      "在辅栏中点卡片左上角加入整图，或在详情中框选局部，按 1:1 发给模型。");
    assert.ok(await start.evaluate(el => el === document.activeElement));
    for (const key of ["Tab", "Shift+Tab"]) for (const target of [close, start]) {
      await page.keyboard.press(key);
      assert.ok(await target.evaluate(el => el === document.activeElement), key + " escaped the guide");
    }
  }
  assert.equal(await page.evaluate(() => window.savedSettings.onboardingDismissed), false);
  if (emptyVault || emptyThread) {
    // An empty thread is not proof of an empty vault.
    await page.waitForFunction(() => window.lastList.scope === "all" && window.lastList.limit === 1);
  }
  if (emptyVault) {
    await checkTrap();
    await start.click();
    await page.waitForFunction(() => window.savedSettings.onboardingDismissed === true);
    assert.deepEqual(await page.evaluate(() => window.settingsWrites), [
      { action: "update", expectedRevision: 1, onboardingDismissed: true, vaultEpoch: 1 },
    ]);
    const reads = await page.evaluate(() => {
      const frame = document.querySelector("iframe");
      frame.srcdoc = frame.srcdoc;
      return window.calls.list;
    });
    await page.waitForFunction(n => window.calls.list > n, reads);
    await f.waitForSelector("#empty");
  }
  await f.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.ok(await dialog.isHidden());
  await f.click("#settings-toggle");
  if (!aux) await f.click("#settings-nav-display");
  await f.getByRole("button", { name: "重新查看使用引导" }).click();
  await checkTrap();
  assert.equal(await dialog.locator("h2").innerText(), "欢迎使用 IRIS Vault");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  assert.ok(await f.isVisible("#settings"));
  assert.equal(await page.evaluate(() => window.settingsWrites.length), emptyVault ? 1 : 0);
  if (!aux) {
    for (const [id, value] of [["hover-dwell", "200"], ["grid-size-global", "large"], ["grid-size-aux", "small"],
      ["show-seconds", "false"], ["locale", "en"]]) {
      const control = f.locator("#" + id);
      await control.focus();
      await control.selectOption(value);
      await f.waitForSelector("#" + id + ":enabled");
      assert.equal(await control.inputValue(), value);
      assert.ok(await control.evaluate(el => el === document.activeElement), id + " lost focus during save");
    }
    assert.equal(await page.evaluate(() => window.settingsWrites.length), 5);
    await f.click("#replay-guide");
    assert.match(await dialog.locator("li").nth(1).innerText(), /^In the side panel,/);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
  }
}

async function checkHealthLogs(page, f) {
  await f.click("#health-toggle");
  await f.waitForSelector(".health-more:enabled");
  assert.ok(await f.isHidden(".health-history-clear"), "legacy host cannot clear sent history");
  assert.equal(await f.innerText(".health-history h3"), "Activity log");
  assert.equal(await f.locator(".health-scroll tbody tr").count(), 100);
  await noOverflow(f, ["#health", ".health-history", ".health-scroll"]);
  assert.equal(await f.locator(".health-scroll").evaluate(el => el.scrollWidth - el.clientWidth), 0);
}

try {
  const historyROI = { x: 12, y: 24, w: 120, h: 80 };
  await checkRelease("1A-history", { aux: true, historyROI }, checkHistory);
  await checkRelease("0.5.2-history-current", { aux: true, historyROI, historyClear: 1 }, checkClearCurrent);
  await checkRelease("0.5.2-history-all", { aux: false, historyClear: 1 }, checkClearAll);
  for (const model of ["direct", "single", "fold", "unsupported"]) {
    await checkRelease("2A-" + model, { aux: true, model }, checkModel);
  }
  await checkRelease("2A-metadata", { aux: true, model: "unsupported", metadataOnly: true }, checkModel);
  await checkRelease("2A-layout", { aux: true, model: "direct", height: 560 }, checkModelLayout);
  await checkRelease("sheet-pack", { aux: true }, checkPackedSheet);
  await checkRelease("3A-empty", { aux: true, emptyVault: true }, checkGuide);
  await checkRelease("3A-nonempty", { aux: false }, checkGuide);
  await checkRelease("3A-empty-thread", { aux: true, emptyThread: true }, checkGuide);
  await checkRelease("3A-health", { aux: false, locale: "en-US", width: 900, height: 800 }, checkHealthLogs);
  for (const aux of [true, false]) await checkDesktop(aux);
  for (const [w, h] of [[360, 720], [620, 800], [900, 900], [1280, 800], [360, 480], [1280, 500]]) {
    for (const aux of [true, false]) await check(w, h, aux);
  }
  for (const aux of [true, false]) for (const locale of ["en-US", "zh-CN"]) {
    for (const dark of [false, true]) await checkProvenance(aux, locale, dark);
  }
  for (const aux of [true, false]) for (const locale of ["en-US", "zh-CN"]) for (const canDelete of [true, false]) {
    const tag = [aux ? "aux" : "global", locale, canDelete ? "delete" : "no-delete"].join("-");
    const mode = { aux, locale, canDelete, tag };
    await checkMatrix(mode);
    await checkTouch(mode);
  }
  for (const [w, h] of [[1440, 900], [1920, 1080], [1280, 500]]) await checkWorkspace(w, h);
  assert.deepEqual(report.http, []);
  console.log("Passed:", report.provenance.length, "provenance,", report.matrix.length, "matrix,", report.cases.length, "gallery,", report.touch.length,
    "touch,", report.workspaces.length, "workspace,", report.desktop.length, "desktop,", report.release.length, "release;",
    report.http.length, "HTTP requests,", report.storage.length, "storage accesses");
} finally {
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
  await browser.close();
}
