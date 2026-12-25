import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import { createThumbnails, folderCard, imageCard } from "../app/gallery.mjs";

function dom(t, decode = async () => {}) {
  function element() {
    return {
      children: [], style: {}, dataset: {}, attrs: {}, classList: { add() {} }, decode,
      append(...children) {
        for (const child of children) if (typeof child === "object") child.parentNode = this;
        this.children.push(...children);
      },
      prepend(...children) { this.children.unshift(...children); },
      replaceChildren(...children) {
        for (const child of this.children) if (typeof child === "object") child.parentNode = null;
        this.children = [];
        this.append(...children);
      },
      setAttribute(key, value) { this.attrs[key] = value; },
      removeAttribute(key) { delete this.attrs[key]; },
      remove() { this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1); },
      querySelector(sel) { return this.children.find(c => c.className?.split(" ").includes(sel.slice(1))); },
    };
  }
  const saved = Object.getOwnPropertyDescriptor(globalThis, "document");
  globalThis.document = { createElement: element, createElementNS: element };
  t.after(() => saved ? Object.defineProperty(globalThis, "document", saved) : delete globalThis.document);
}
const descendants = node => [node, ...(node.children ?? []).flatMap(descendants)];
const part = (card, cls) => descendants(card.tile).find(e => e.className === cls);
const image = sha256 => ({
  sha256, format: "png", width: 3840, height: 2160, bytes: 3_620_000, noteStatus: "overview",
  firstSeenAt: "2024-04-01T03:00:00Z", lastSeenAt: "2025-02-02T00:00:00Z", fileMtime: "2023-03-02T03:00:00Z",
  conversationActivity: "2026-12-24T01:22:00Z", title: "测试图", originalNames: ["界面 10.png"],
});
const bitmap = () => ({ renderedSize: { width: 320, height: 180 }, scale: { p: 1, q: 12 },
  exifOrientation: 6, blob: new Blob(["preview"]) });
const folder = (...ids) => folderCard({ name: "项目", count: ids.length, covers: ids.map(image) }, {});

test("folder cards build 1–4 cell mosaics, expose short and full IDs, and only enter the folder", t => {
  dom(t);
  for (let count = 1; count <= 5; count++) {
    const item = {
      name: "<unsafe>", count, activity: "2026-12-24T04:06:00Z", shortId: "abcde1234", current: true,
      nodeId: "opaque-token", conversationId: "abcde123-7890-4321-8765-abcdef123456",
      covers: Array.from({ length: count }, (_, i) => image(String(i))),
    };
    const entered = [];
    const card = folderCard(item, { enter: value => entered.push(value) });
    const mosaic = part(card, "tile-mosaic");
    assert.equal(mosaic.dataset.size, String(Math.min(4, count)));
    assert.equal(mosaic.children.length, Math.min(4, count));
    assert.equal(part(card, "tile-title").textContent, "<unsafe>");
    assert.equal(part(card, "tile-title").children.length, 0, "no redundant folder glyph");
    assert.equal(card.tile.dataset.id, item.nodeId);
    assert.ok(part(card, "tile-info").textContent.startsWith(count + " 张 · 2026"));
    assert.equal(part(card, "folder-id").textContent, item.shortId);
    assert.equal(part(card, "folder-id").title, item.conversationId);
    const thread = part(card, "folder-thread");
    assert.equal(thread.textContent, "会话 ID：");
    assert.equal(thread.children[0].textContent, item.conversationId);
    assert.equal(part(card, "folder-current").textContent, "当前对话");
    assert.equal(card.refreshSelection, undefined);
    const button = part(card, "tile-open");
    assert.equal(button.attrs["aria-pressed"], undefined);
    button.onclick();
    assert.deepEqual(entered, [item]);
  }
  const project = folderCard({ nodeId: "opaque-token", name: "项目", count: 1 }, {});
  assert.equal(part(project, "folder-thread"), undefined, "a navigation token is never a conversation ID");
});

test("card stats pair a compact local date (or binary size) with usage; deep hits stay separate text", t => {
  dom(t);
  const year = new Date().getFullYear();
  const item = { ...image("a"), hit: { id: "n1", text: "<strong>局部</strong>笔记" }, seenCount: 42,
    firstSeenAt: new Date(year, 0, 1, 0, 2).toISOString(), lastSeenAt: new Date(year, 11, 26, 23, 39).toISOString(),
    fileMtime: new Date(year - 1, 6, 2).toISOString(), conversationActivity: new Date(year, 1, 8).toISOString() };
  for (const [sortBy, expected] of Object.entries({
    bytes: "3.5 MiB", pixels: "12/26", name: "12/26",
    firstSeenAt: "01/01", lastSeenAt: "12/26", fileMtime: year - 1 + "/07/02", conversationActivity: "02/08",
  })) {
    const card = imageCard(item, { sortBy });
    assert.deepEqual(part(card, "tile-stats").children.map(node => node.textContent), [expected, "引用 42 次"]);
    assert.deepEqual(part(card, "tile-meta").children.map(node => node.className), ["tile-title-row", "tile-stats", "tile-hit"]);
    assert.equal(part(card, "tile-extra").textContent, "3840×2160");
    assert.equal(part(card, "tile-extra").parentNode, part(card, "tile-frame"));
    assert.equal(part(card, "tile-format").textContent, "PNG");
    assert.equal(part(card, "tile-hit").textContent, item.hit.text);
  }
  for (const fileMtime of [null, undefined, "", "nonsense", "2025-02-29", "2025-02-30T01:02:03Z"]) {
    assert.equal(part(imageCard({ ...item, fileMtime }, { sortBy: "fileMtime" }), "tile-info").textContent, "—");
  }
  for (const seenCount of [undefined, null, 0, -1, 1.5, "12", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const empty = imageCard({ ...item, seenCount, bytes: undefined }, { sortBy: "bytes" });
    assert.deepEqual(part(empty, "tile-stats").children.map(node => node.textContent), ["—"]);
  }
});

test("visible mains decode before fill, at most two fill requests run, and image tiles can still start", async t => {
  const decode = [], jobs = [];
  dom(t, () => new Promise(resolve => decode.push(resolve)));
  const thumbs = createThumbnails(({ sha256, tier }, signal) => new Promise(resolve => {
    jobs.push({ sha256, tier, signal, done: () => resolve(bitmap()) });
  }));
  t.after(() => thumbs.clear());
  const first = folder("a", "b", "c", "d"), second = folder("e", "f", "g", "h");
  thumbs.observe(first, true);
  thumbs.observe(second, true);
  const ids = () => jobs.map(j => j.sha256).join("");
  assert.equal(ids(), "ae");
  jobs[0].done();
  await tick();
  decode[0]();
  await tick();
  assert.equal(ids(), "ae");
  jobs[1].done();
  await tick();
  assert.equal(ids(), "ae");
  decode[1]();
  await tick();
  assert.equal(ids(), "aebc");
  const primary = part(first, "tile-mosaic").children[0].children[0];
  assert.match(primary.style.transform, /^matrix\(0,1,-1,0,0,0\)$/);
  thumbs.observe(imageCard(image("x"), {}), true);
  thumbs.observe(imageCard(image("y"), {}), true);
  assert.equal(ids(), "aebcxy");
  jobs[2].done();
  await tick();
  assert.equal(ids(), "aebcxyd");
  jobs[4].done();
  jobs[5].done();
  await tick();
  assert.equal(ids(), "aebcxyd");
  assert.ok(jobs.every(j => j.tier === "thumb"));
  thumbs.clear();
  assert.ok(jobs[3].signal.aborted && jobs[6].signal.aborted);
  jobs[3].done();
  jobs[6].done();
  await tick();
  assert.equal(ids(), "aebcxyd");
  assert.equal(primary.parentNode, null);
});

function trackedReads(t) {
  const jobs = [];
  const thumbs = createThumbnails(({ sha256 }, signal) => new Promise(resolve => {
    const job = { sha256, signal, finish() { job.finished = true; resolve(bitmap()); } };
    jobs.push(job);
  }));
  t.after(() => thumbs.clear());
  dom(t);
  const active = () => jobs.filter(j => !j.finished && !j.signal.aborted);
  return { thumbs, jobs, active };
}

test("P2-08: a departed main leaves a shared read charged to the two fill slots", async t => {
  const { thumbs, jobs, active } = trackedReads(t);
  const shared = folder("b");
  thumbs.observe(folder("a", "b", "c", "d"), true);
  thumbs.observe(shared, true);
  thumbs.observe(shared, false);
  jobs[0].finish();
  await tick();
  assert.deepEqual(active().map(j => j.sha256), ["b", "c"]);
  thumbs.observe(folder("x"), true);
  thumbs.observe(imageCard(image("y"), {}), true);
  assert.deepEqual(active().map(j => j.sha256), ["b", "c", "x", "y"]);
});

test("P2-08: promotion frees a fill slot, overflow is preempted and a late reply cannot settle its replacement", async t => {
  const { thumbs, jobs, active } = trackedReads(t);
  const mosaic = folder("a", "b", "c", "d");
  const foreground = imageCard(image("b"), {});
  thumbs.observe(mosaic, true);
  jobs[0].finish();
  await tick();
  assert.equal(active().length, 2);
  thumbs.observe(foreground, true);
  await tick();
  assert.deepEqual(active().map(j => j.sha256), ["b", "c", "d"]);
  thumbs.observe(folder("x"), true);
  assert.equal(active().length, 4);
  thumbs.observe(foreground, false);
  const cancelled = jobs.filter(j => j.signal.aborted);
  assert.equal(cancelled.length, 1, "even a saturated scheduler must rebalance demoted reads");
  const [old] = cancelled;
  const fills = active().filter(j => j.sha256 !== "x");
  assert.equal(fills.length, 2);
  thumbs.observe(imageCard(image("y"), {}), true);
  thumbs.observe(imageCard(image("z"), {}), true);
  assert.deepEqual(active().slice(-2).map(j => j.sha256), ["x", "y"]);
  active().find(j => j.sha256 === "x").finish();
  await tick();
  assert.equal(active().length, 4);
  assert.equal(active().at(-1).sha256, "z");
  fills[0].finish();
  await tick();
  const replacement = active().find(j => j.sha256 === old.sha256);
  assert.ok(replacement && replacement !== old);
  const slot = mosaic.cells.find(cell => cell.item.sha256 === old.sha256).slot;
  const cover = part(mosaic, "tile-mosaic").children[slot];
  old.finish();
  await tick();
  assert.equal(cover.children[0].src, undefined);
  thumbs.observe(folder("w"), true);
  assert.equal(active().length, 4, "a stale completion never frees an extra slot");
  replacement.finish();
  await tick();
  assert.match(cover.children[0].src, /^blob:/);
  assert.equal(active().at(-1).sha256, "w");
  assert.equal(jobs.filter(j => j.sha256 === old.sha256).length, 2);
});

test("folder and image consumers share one in-flight and cached thumb until the final observer leaves", async t => {
  dom(t);
  const revoked = [], jobs = [];
  t.mock.method(URL, "revokeObjectURL", url => revoked.push(url));
  const thumbs = createThumbnails(({ sha256 }, signal) => new Promise(resolve => {
    jobs.push({ sha256, signal, done: () => resolve(bitmap()) });
  }));
  const first = folder("a"), second = folder("a"), third = imageCard(image("a"), {});
  thumbs.observe(first, true);
  thumbs.observe(second, true);
  thumbs.observe(first, false);
  assert.equal(jobs.length, 1);
  assert.ok(!jobs[0].signal.aborted);
  jobs[0].done();
  await tick();
  const url = part(second, "tile-cover").children[0].src;
  assert.match(url, /^blob:/);
  thumbs.observe(third, true);
  assert.equal(jobs.length, 1);
  assert.equal(part(third, "tile-cover").children[0].src, url);
  thumbs.observe(second, false);
  assert.deepEqual(revoked, []);
  thumbs.observe(third, false);
  assert.deepEqual(revoked, [url]);
  thumbs.clear();
});

test("native-only folder covers and Adam7 worker hints never trigger an original or an animated read", async t => {
  dom(t);
  const jobs = [];
  const thumbs = createThumbnails(async ({ sha256, tier }) => {
    jobs.push([sha256, tier]);
    if (sha256 === "legacy") throw Object.assign(new Error(), {
      code: "IMAGE_UNSUPPORTED", details: { ...image(sha256), width: 320, browserPreviewEligible: true },
    });
    return bitmap();
  });
  const mixed = folderCard({ name: "test", count: 4, covers: [
    ...["gif", "webp", "png"].map(format => ({
      ...image(format), format, width: 320, pixelOpsSupported: false, nativePreviewEligible: true,
    })), { ...image("legacy"), pixelOpsSupported: null },
  ] }, {});
  thumbs.observe(mixed, true);
  thumbs.observe(folder("main"), true);
  await tick();
  assert.deepEqual(jobs, [["main", "thumb"], ["legacy", "thumb"]]);
  assert.deepEqual(part(mixed, "tile-mosaic").children.map(c => c.children[0]), ["GIF", "WEBP", "PNG", "PNG"]);
  thumbs.clear();
});

test("even an interrupted explicit GIF play needs a new click after scrolling back into view", async t => {
  dom(t);
  const jobs = [];
  const thumbs = createThumbnails(({ tier }, signal) => new Promise(resolve => {
    jobs.push({ tier, signal, done: () => resolve(bitmap()) });
  }));
  const gif = imageCard({ ...image("gif"), width: 320, format: "gif", nativePreviewEligible: true }, { thumbs });
  thumbs.observe(gif, true);
  assert.equal(jobs.length, 0);
  part(gif, "tile-load btn").onclick();
  assert.equal(jobs[0].tier, "original");
  thumbs.observe(gif, false);
  assert.ok(jobs[0].signal.aborted);
  thumbs.observe(gif, true);
  jobs[0].done();
  await tick();
  assert.equal(jobs.length, 1);
  assert.ok(part(gif, "tile-load btn"));
  thumbs.clear();
});
