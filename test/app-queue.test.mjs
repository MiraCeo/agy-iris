import assert from "node:assert/strict";
import { File } from "node:buffer";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { setHoverDwellMs } from "../app/hover-preview.mjs";
import { setLocale } from "../app/i18n.mjs";
import { createQueue } from "../app/queue.mjs";
import { previewPlan, queuePreview } from "../app/queue-preview.mjs";
import { makePill } from "../app/pills.mjs";

const transform = {
  originalSize: { width: 1001, height: 601 }, renderedSize: { width: 501, height: 301 },
  scale: { p: 1, q: 2 }, exifOrientation: 6, zoom: 0.1, pan: { x: 200, y: -321 },
};
const item = {
  instanceId: 1, key: "full", label: "🖼 海报", sha256: "f".repeat(64), region: null, number: 0,
  ...transform.originalSize, format: "png", pixelOpsSupported: true, title: "海报",
};
const roi = {
  ...item, instanceId: 2, key: "roi", label: "▣ 海报 · 区域7", number: 7,
  region: { x: 799, y: 397, w: 202, h: 204 },
};

test("queue: canvas ROI maps raw sampled corners through every EXIF tag, including fractional edge samples", () => {
  // The first edge is at 399.5,198.5, NOT 799 * 501 / 1001,397 * 301 / 601.
  // Each final half-sample occupies a complete PNG pixel on both axes.
  const corners = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0], [1, 0], [1, 1], [0, 1]];
  for (let exifOrientation = 1; exifOrientation <= 8; exifOrientation++) {
    const plan = previewPlan({ ...transform, exifOrientation }, roi.region);
    const { width, height, matrix: [a, b, c, d, e, f] } = plan;
    assert.equal(plan.locator, undefined);
    assert.deepEqual([width, height], exifOrientation <= 4 ? [102, 103] : [103, 102]);
    const [x, y] = corners[exifOrientation - 1];
    for (const [u, v, tx, ty] of [[399.5, 198.5, x, y], [501, 301, 1 - x, 1 - y]]) {
      assert.ok(Math.abs(a * u + c * v + e - tx * width) < 1e-9);
      assert.ok(Math.abs(b * u + d * v + f - ty * height) < 1e-9);
    }
  }
});

test("queue: threshold is 24 decoded pixels on both axes, never CSS zoom; tiny regions get a bounded locator", () => {
  const box = { x: 0, y: 0, w: 48, h: 48 };
  assert.equal(previewPlan(transform, box).locator, undefined);
  for (const region of [{ ...box, w: 47 }, { ...box, h: 47 }, { x: 1000, y: 600, w: 1, h: 1 }]) {
    const tiny = previewPlan({ ...transform, zoom: 200 }, region);
    const full = previewPlan(transform, null);
    assert.deepEqual(tiny.matrix, full.matrix);
    assert.equal(tiny.height, 192);
    const [x, y, w, h] = tiny.locator;
    assert.ok(w >= 12 && h >= 12 && x >= 0 && y >= 0 && x + w <= tiny.width && y + h <= tiny.height);
  }
  const wide = previewPlan({ ...transform, exifOrientation: 1 }, null);
  assert.equal(wide.width, 272);
  assert.ok(wide.height <= 192);
});

test("P2-03: locator contains the actual sampled ROI even at corners and on thin strips in all EXIF orientations", () => {
  const panorama = { originalSize: { width: 1, height: 32000 }, renderedSize: { width: 1, height: 2000 },
    scale: { p: 1, q: 16 } };
  // Sample-space endpoints are independent of previewPlan. The last
  // clipped half sample in the 1001×601 image occupies a full PNG pixel.
  for (const [source, region, u0, v0, u1, v1] of [
    [transform, { x: 0, y: 0, w: 1, h: 1 }, 0, 0, 0.5, 0.5],
    [transform, { x: 1000, y: 600, w: 1, h: 1 }, 500, 300, 501, 301],
    [transform, { x: 0, y: 599, w: 1001, h: 2 }, 0, 299.5, 501, 301],
    [transform, { x: 301, y: 0, w: 1, h: 601 }, 150.5, 0, 151, 301],
    [panorama, { x: 0, y: 0, w: 1, h: 32000 }, 0, 0, 1, 2000],
  ]) {
    for (let exifOrientation = 1; exifOrientation <= 8; exifOrientation++) {
      const plan = previewPlan({ ...source, exifOrientation }, region);
      const { width, height, matrix: [a, b, c, d, e, f], locator: [x, y, w, h] } = plan;
      assert.ok(width <= 272 && height <= 192);
      assert.ok(w >= 12 && h >= 12 && x >= 0 && y >= 0 && x + w <= width && y + h <= height);
      for (const u of [u0, u1]) for (const v of [v0, v1]) {
        const px = a * u + c * v + e, py = b * u + d * v + f;
        assert.ok(x <= px + 1e-9 && px <= x + w + 1e-9 && y <= py + 1e-9 && py <= y + h + 1e-9,
          "EXIF " + exifOrientation + ": " + [px, py] + " outside " + plan.locator);
      }
    }
  }
});

function fixture(t) {
  const decoded = [], closed = [], canvases = [], revoked = [], urls = [];
  function element(tag) {
    if (tag === "canvas") {
      const ctx = {
        lines: [], setTransform(...m) { this.matrix = m; }, drawImage(img) { this.img = img; },
        resetTransform() {}, strokeRect(...box) { this.lines.push(box); },
      };
      const canvas = { ctx, style: {}, getContext: () => ctx, toBlob: fn => fn(new Blob(["preview"])) };
      canvases.push(canvas);
      return canvas;
    }
    return {
      tag, children: [], style: {}, dataset: {}, moves: 0, offsetWidth: 330, offsetHeight: 250, scrollLeft: 0,
      complete: true, naturalWidth: 103, naturalHeight: 102,
      matches(query) { return query === ":focus-visible" && document.activeElement === this; },
      closest(query) { return this.open && query === "dialog[open]" ? this : this.parent?.closest(query); },
      append(...nodes) { for (const n of nodes) { n.parent = this; this.children.push(n); } },
      insertBefore(node, before) {
        this.moves++;
        assert.equal(node.parent, this);
        if (node.contains(document.activeElement)) document.activeElement = document.body;
        node.remove();
        assert.ok(before === null || this.children.includes(before));
        this.children.splice(before === null ? this.children.length : this.children.indexOf(before), 0, node);
      },
      remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); },
      contains(n) { return n === this || this.children.some(child => child.contains(n)); },
      replaceChildren() { this.children = []; }, setAttribute(key, value) { this[key] = value; },
      focus(options) { this.focusOptions = options; document.activeElement = this; this.onfocus?.(); },
      getBoundingClientRect() { return { top: 100, bottom: 200, left: 100, width: 120, right: 220 }; },
      showModal() { this.open = true; }, close() { this.open = false; this.onclose(); },
    };
  }
  const document = Object.assign(new EventTarget(), {
    body: element(), documentElement: element(), createElement: element, createElementNS: element,
  });
  const window = Object.assign(new EventTarget(), { innerWidth: 680, innerHeight: 720 });
  const createImageBitmap = async blob => {
    decoded.push(blob);
    return { ...transform.renderedSize, close: () => closed.push(blob) };
  };
  for (const [key, value] of Object.entries({
    document, window, createImageBitmap, ResizeObserver: class { observe() {} disconnect() {} },
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  t.mock.method(URL, "createObjectURL", blob => "blob:" + urls.push(blob));
  t.mock.method(URL, "revokeObjectURL", url => revoked.push(url));
  return { root: element(), decoded, closed, canvases, revoked, urls };
}

test("queue: snapshots viewer synchronously, draws a two-tone locator only on fallback and reuses bounded Files", async t => {
  const { canvases, decoded, closed } = fixture(t);
  const signal = new AbortController().signal;
  const source = { img: {}, transform };
  const calls = [];
  const load = ({ tier }) => {
    calls.push(tier);
    return { tier, blob: new Blob(), ...transform };
  };
  const pending = queuePreview(roi, source, load, signal);
  assert.equal(canvases[0].ctx.img, source.img);
  assert.deepEqual(canvases[0].ctx.matrix, previewPlan(transform, roi.region).matrix);
  assert.equal((await pending).located, false);
  assert.equal(canvases[0].ctx.lines.length, 0);
  const small = { ...roi, region: { ...roi.region, h: 3 } };
  assert.ok((await queuePreview(small, source, load, signal)).located);
  const marker = previewPlan(transform, small.region).locator;
  assert.deepEqual(canvases[1].ctx.lines, [marker, marker]);
  const file = new File(["data"], "海报.png");
  await queuePreview(item, { file }, load, signal);
  assert.deepEqual(decoded, [file]);
  assert.deepEqual(calls, []);
  await queuePreview(item, null, load, signal);
  await queuePreview({ ...item, format: "webp", pixelOpsSupported: false, browserPreviewEligible: true }, null, load, signal);
  assert.deepEqual(calls, ["thumb", "original"]);
  assert.deepEqual(closed, decoded);
  assert.ok(canvases.every(c => c.width <= 272 && c.height <= 192));
});

test("queue: huge Files stay on the thumbnail path and only a matching v1 PNG hint enables native fallback", async t => {
  const { decoded } = fixture(t);
  const signal = new AbortController().signal;
  const file = new File(["data"], "海报.png");
  const calls = [];
  const huge = { ...item, width: 10010, height: 6010 };
  await queuePreview(huge, { file }, ({ tier }) => {
    calls.push(tier);
    return { tier, blob: new Blob(), renderedSize: transform.renderedSize, scale: { p: 1, q: 20 } };
  }, signal);
  assert.deepEqual(calls, ["thumb"]);
  assert.ok(!decoded.includes(file));
  const old = { ...item, pixelOpsSupported: null };
  const details = { format: "png", browserPreviewEligible: true, sha256: item.sha256 };
  const load = async ({ tier }) => {
    calls.push(tier);
    if (tier === "thumb") throw Object.assign(new Error("interlaced"), { code: "IMAGE_UNSUPPORTED", details });
    return { tier, blob: new Blob() };
  };
  await queuePreview(old, { img: { naturalWidth: 0 }, transform }, load, signal);
  assert.deepEqual(calls, ["thumb", "thumb", "original"]);
  details.sha256 = "0".repeat(64);
  await assert.rejects(queuePreview(old, null, load, signal), /interlaced/);
  assert.deepEqual(calls, ["thumb", "thumb", "original", "thumb"]);
});

test("queue: stable cards, numbering, keyboard hover, strip-only scrolling, modal actions and shared URL lifecycle", async t => {
  const { root, urls, revoked } = fixture(t);
  setHoverDwellMs(400); // Don't inherit the App fixture's disabled hover setting.
  const opened = [], removed = [];
  const queue = createQueue({ root, open: (...args) => opened.push(args), remove: key => removed.push(key) });
  const [rail, left, right] = root.children;
  rail.clientWidth = 240;
  rail.scrollWidth = 280;
  const source = { img: {}, transform };
  queue.render([{ ...item, preview: source }, { ...roi, preview: source }]);
  assert.equal(rail.scrollLeft, rail.scrollWidth);
  assert.ok(!left.hidden && right.hidden);
  rail.scrollLeft = 12;
  rail.onscroll();
  assert.ok(!left.hidden && !right.hidden);
  rail.scrollLeft = 0;
  rail.onscroll();
  assert.ok(left.hidden && !right.hidden);
  right.onclick();
  assert.ok(rail.scrollLeft > 0);
  await tick();
  const tile = rail.children[1], main = tile.children[0], cover = main.children[0];
  assert.equal(cover.children[2].textContent, "2");
  assert.equal(cover.children[3].textContent, "区域 7");
  assert.equal(main.children[1].textContent, "海报");
  const url = cover.children[1].src;
  let fire;
  t.mock.method(globalThis, "setTimeout", (fn, ms) => { assert.equal(ms, 400); fire = fn; });
  main.focus();
  rail.scrollLeft = 8;
  queue.render([item, roi]); // model ACK without the large preview inputs
  assert.equal(rail.scrollLeft, 8);
  assert.equal(rail.children[1], tile);
  assert.equal(document.activeElement, main);
  assert.equal(document.body.children.length, 0);
  cover.children[1].complete = false;
  fire();
  assert.equal(document.body.children.length, 0, "a partial decode is not a valid canvas source");
  cover.children[1].complete = true;
  cover.children[1].onload();
  const [canvas, title, detail] = document.body.children[0].children;
  assert.equal(canvas.ctx.img, cover.children[1]);
  assert.equal(canvas.ctx.matrix, undefined, "no second EXIF or ROI transform on the queue bitmap");
  assert.deepEqual([canvas.width, canvas.height], [103, 102]);
  assert.equal(title.textContent, "海报");
  assert.equal(detail.textContent, "(799, 397) · 202 × 204");
  window.dispatchEvent(new Event("scroll"));
  assert.equal(document.body.children.length, 0);
  queue.expand();
  const dialog = document.body.children[0];
  assert.ok(dialog.open);
  const expanded = dialog.children[1].children[1];
  assert.equal(expanded.children[0].children[0].children[1].src, url);
  expanded.children[0].focus();
  fire();
  assert.equal(dialog.children[2].className, "hover-preview");
  assert.equal(document.body.children.length, 1, "dialog-owned preview stays in the top layer");
  const esc = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
  for (const guard of [{ repeat: true }, { isComposing: true }]) {
    const ignored = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape", ...guard });
    window.dispatchEvent(ignored);
    assert.ok(!ignored.defaultPrevented && dialog.open && dialog.children.length === 3);
  }
  const alt = Object.assign(new Event("keydown", { cancelable: true }), { key: "ArrowLeft", altKey: true });
  window.dispatchEvent(alt);
  assert.ok(!alt.defaultPrevented && dialog.open && dialog.children.length === 2);
  expanded.children[0].focus();
  fire();
  window.dispatchEvent(esc);
  assert.ok(esc.defaultPrevented && dialog.open);
  assert.equal(dialog.children.length, 2);
  assert.equal(expanded.children[1].onpointerenter, undefined);
  expanded.children[1].onclick();
  assert.deepEqual(removed, [roi.key]);
  expanded.children[0].onclick();
  assert.deepEqual(opened, [[roi.sha256, roi.region]]);
  assert.equal(dialog.open, false);
  queue.expand();
  dialog.onclick({ target: dialog, clientX: 30, clientY: 150 });
  assert.equal(dialog.open, false);
  queue.render([roi]);
  assert.equal(rail.children[0], tile);
  assert.equal(cover.children[2].textContent, "1");
  assert.equal(cover.children[3].textContent, "区域 7");
  assert.equal(urls.length, 2);
  assert.equal(revoked.length, 1);
  assert.notEqual(revoked[0], url);
  queue.destroy();
  assert.equal(revoked[1], url);
  assert.equal(revoked.length, 2);
  assert.equal(document.body.children.length, 0);
});

test("queue: reorder moves only displaced cards, including across dialog lifetimes, without reloading previews", async t => {
  const { root, urls, revoked } = fixture(t);
  const loads = [];
  const queue = createQueue({ root, loadImage: ({ tier }) => {
    loads.push(tier);
    return { tier, blob: new Blob(), ...transform };
  } });
  const { rail, cardOrder, getDialogGrid, isDialogOpen } = queue;
  const c = { ...item, instanceId: 3, sha256: "c".repeat(64) };
  const d = { ...item, instanceId: 4, sha256: "d".repeat(64) };
  queue.render([item, roi, c, d]);
  queue.setWarm(2, "cold");
  const compact = [...rail.children];
  queue.render([roi, c, d, item]); // first to last, while thumbnails are pending
  assert.equal(rail.moves, 1);
  assert.deepEqual(cardOrder(), [2, 3, 4, 1]);
  assert.equal(isDialogOpen(), false);
  assert.equal(getDialogGrid(), undefined);
  await tick();
  queue.expand();
  assert.equal(isDialogOpen(), true);
  const grid = getDialogGrid(), expanded = [grid.children[3], ...grid.children.slice(0, 3)];
  const views = [[rail, compact], [grid, expanded]];
  const src = card => card.children[0].children[0].children[1].src;
  const original = compact.map(src);
  function check() {
    for (const [parent, cards] of views) {
      assert.equal(parent.children.length, 4);
      cardOrder().forEach((id, i) => {
        const card = parent.children[i], cover = card.children[0].children[0];
        assert.equal(card, cards[id - 1]);
        assert.equal(card.dataset.instanceId, String(id));
        assert.equal(card.dataset.sha256, [item, roi, c, d][id - 1].sha256);
        assert.equal(cover.children[2].textContent, String(i + 1));
        assert.equal(cover.children[1].draggable, false);
        assert.equal(src(card), original[id - 1]);
        assert.equal(card.children[2].hidden, id !== roi.instanceId);
        if (id === roi.instanceId) assert.equal(cover.children[3].textContent, "区域 7");
      });
    }
  }
  check();
  const retry = expanded[1].children[2];
  retry.focus();
  rail.scrollLeft = 70;
  queue.render([c, d, item, roi]);
  assert.equal(document.activeElement, retry);
  assert.deepEqual(retry.focusOptions, { preventScroll: true });
  assert.equal(rail.scrollLeft, 70);
  assert.deepEqual(cardOrder(), [3, 4, 1, 2]);
  queue.render([c, d, item, roi]); // an ACK moves nothing
  assert.deepEqual([rail.moves, grid.moves], [2, 1]);
  check();
  queue.close();
  const remove = compact[1].children[1];
  remove.focus();
  queue.render([roi, c, d, item]); // last to first, grid already exists
  assert.equal(document.activeElement, remove);
  assert.deepEqual(remove.focusOptions, { preventScroll: true });
  queue.expand();
  assert.equal(getDialogGrid(), grid);
  assert.deepEqual([rail.moves, grid.moves], [3, 2]);
  check();
  queue.render([item, d, c, roi]); // reverse
  assert.deepEqual([rail.moves, grid.moves], [6, 5]);
  check();
  await tick();
  assert.equal(loads.length, 4);
  assert.equal(urls.length, 4);
  assert.deepEqual(revoked, []);
  queue.close();
  queue.render([d, c, roi]); // replace a removed instance while the dialog is closed
  queue.render([d, { ...item, instanceId: 5 }, c, roi]);
  queue.expand();
  await tick();
  assert.deepEqual(cardOrder(), [4, 5, 3, 2]);
  for (const parent of [rail, grid]) {
    assert.deepEqual(parent.children.map(card => Number(card.dataset.instanceId)), cardOrder());
    assert.equal(src(parent.children[1]), "blob:5");
  }
  assert.deepEqual(revoked, [original[0]]);
  queue.destroy();
  assert.deepEqual(revoked.sort(), [...original, "blob:5"].sort());
});

test("queue: placeholder names and accessible labels follow locale and order in both live views", async t => {
  const { root, urls } = fixture(t);
  document.body.append(root);
  t.after(() => setLocale("zh"));
  const queue = createQueue({ root });
  const source = { ...transform.originalSize, sha256: "a83f21cd".repeat(8), originalName: "image.png",
    firstSeenAt: new Date(2026, 11, 26, 18, 30, 15).toISOString() };
  const preview = { img: {}, transform };
  const whole = { ...makePill(source), instanceId: 1, preview };
  const crop = { ...makePill(source, { x: 3, y: 7, w: 680, h: 420 }, 3), instanceId: 2, preview };
  queue.render([whole, crop]);
  queue.expand();
  await tick();
  const views = [root.children[0], document.body.children[1].children[1]];
  const crops = views.map(view => view.children[1]);
  for (const locale of ["zh", "en", "zh"]) {
    setLocale(locale);
    const zh = locale === "zh";
    const stem = (zh ? "剪贴板" : "Clipboard") + " 12-26 18:30:15 · ";
    const names = [stem + "1001×601", stem + "680×420"];
    const labels = ["🖼 " + names[0], "▣ " + names[1] + (zh ? " · 区域3" : " · Region 3")];
    for (const view of views) {
      view.children.forEach((tile, i) => {
        const [main, remove] = tile.children;
        assert.equal(main.children[1].className, "queue-name");
        assert.equal(main.children[1].textContent, names[i]);
        assert.equal(main["aria-label"], (zh ? "查看详情 · " : "View details · ") + (i + 1) + " · " + labels[i]);
        assert.equal(remove["aria-label"], (zh ? "移除 " : "Remove ") + labels[i]);
        assert.equal(remove.title, remove["aria-label"]);
      });
    }
  }
  queue.render([crop]);
  setLocale("en");
  views.forEach((view, i) => {
    assert.equal(view.children[0], crops[i]);
    assert.equal(crops[i].children[0]["aria-label"], "View details · 1 · ▣ Clipboard 12-26 18:30:15 · 680×420 · Region 3");
  });
  assert.equal(urls.length, 2);
  queue.destroy();
});

test("queue: pointer and keyboard previews show the full smart name and the original filename separately", async t => {
  const { root } = fixture(t);
  document.body.append(root);
  setHoverDwellMs(400);
  t.after(() => setLocale("zh"));
  const queue = createQueue({ root });
  const originalName = "Screenshot 2026-12-25 at 6.30.15 PM.png";
  const firstSeenAt = new Date(2026, 11, 26, 18, 30, 15).toISOString();
  const pill = makePill({ ...transform.originalSize, sha256: item.sha256, firstSeenAt, originalName }, roi.region, 3);
  queue.render([{ ...pill, instanceId: 1, preview: { img: {}, transform } }]);
  await tick();
  const main = root.children[0].children[0].children[0];
  document.elementFromPoint = () => main;
  let fire;
  t.mock.method(globalThis, "setTimeout", fn => { fire = fn; });
  for (const show of [() => main.onpointerenter({ pointerType: "mouse", clientX: 123, clientY: 123 }), () => main.focus()]) {
    show();
    fire();
    const popup = document.body.children[1];
    for (const [locale, label] of [["zh", "截图"], ["en", "Screenshot"]]) {
      setLocale(locale);
      assert.equal(popup.children[1].textContent, label + " 12-26 18:30:15 · 202×204");
      assert.equal(popup.children[2].textContent, originalName);
    }
    main.onblur();
  }
  queue.destroy();
});

test("queue: prewarm badges bind both live views without replacing cards, thumbnails, focus or scroll", async t => {
  const { root, urls, revoked } = fixture(t);
  document.body.append(root);
  t.after(() => setLocale("zh"));
  const retries = [], loads = [];
  const queue = createQueue({ root, retryWarm: id => retries.push(id), loadImage: ({ tier }) => {
    loads.push(tier);
    return { tier, blob: new Blob(), ...transform };
  } });
  const [rail] = root.children;
  queue.render([item, { ...roi, attachedSeq: 0 }]);
  queue.setWarm(roi.instanceId, "warming");
  queue.expand(); // Created after the first status, but before preview delivery.
  const dialog = document.body.children[1], grid = dialog.children[1];
  const views = [rail, grid].map(parent => {
    const tile = parent.children[1], [main, remove, retry] = tile.children;
    const cover = main.children[0], [, img, order, region, badge] = cover.children;
    const otherCover = parent.children[0].children[0].children[0];
    assert.equal(badge.textContent, "预热中");
    assert.equal(retry.hidden, true);
    return { parent, tile, main, remove, retry, cover, img, order, region, badge, otherCover };
  });
  await tick();
  const url = views[0].img.src;
  assert.ok(url);
  rail.scrollLeft = 31;
  dialog.scrollTop = 47;
  views[1].remove.focus();
  for (const [state, zh, en] of [
    ["warming", "预热中", "Warming"], ["ready", "就绪", "Ready"], ["cold", "冷回退", "Cold fallback"],
    ["direct", "直读", "Direct"], ["skip", "", ""], [undefined, "", ""],
  ]) {
    queue.setWarm(roi.instanceId, state);
    for (const [locale, text] of [["zh", zh], ["en", en]]) {
      setLocale(locale);
      for (const { parent, tile, main, retry, cover, img, order, region, badge, otherCover } of views) {
        assert.equal(parent.children[1], tile);
        assert.equal(tile.children[0], main);
        assert.equal(tile.children[2], retry);
        assert.equal(retry.tag, "button");
        assert.equal(retry.type, "button");
        assert.equal(main.contains(retry), false, "retry must never nest inside open");
        assert.equal(main.children[0], cover);
        assert.equal(cover.children[1], img);
        assert.equal(cover.children[4], badge);
        assert.equal(img.src, url);
        assert.equal(order.textContent, "2");
        assert.equal(region.textContent, locale === "zh" ? "区域 7" : "Region 7");
        assert.equal(badge.hidden, !text || state === "cold", "the cold pill replaces the badge");
        assert.equal(badge["data-state"], state ?? "");
        assert.equal(badge.textContent, text);
        assert.equal(main["aria-description"], text);
        assert.equal(main.title, "");
        assert.equal(retry.hidden, state !== "cold");
        assert.equal(retry.textContent, locale === "zh" ? "冷回退 ↻" : "Cold ↻");
        assert.equal(retry["aria-label"], locale === "zh" ? "重试预热" : "Retry prewarm");
        assert.equal(retry.title, retry["aria-label"]);
        assert.equal(otherCover.children.at(-1).hidden, true, "same SHA, other instance");
      }
    }
    assert.equal(document.activeElement, views[1].remove);
    assert.equal(rail.scrollLeft, 31);
    assert.equal(dialog.scrollTop, 47);
    views[1].retry.onclick(); // Only cold is actionable, never the card's open/remove handlers.
    assert.ok(dialog.open);
  }
  assert.deepEqual(retries, [roi.instanceId]);
  assert.deepEqual(loads, ["thumb", "thumb"]);
  assert.equal(urls.length, 2);
  assert.deepEqual(revoked, []);
  queue.close();
  queue.setWarm(roi.instanceId, "cold");
  views[0].retry.focus();
  views[0].retry.onclick();
  queue.setWarm(roi.instanceId, "warming");
  assert.equal(document.activeElement, views[0].main, "hiding the focused retry keeps focus on its own card");
  assert.equal(rail.scrollLeft, 31);
  queue.setWarm(roi.instanceId, "cold");
  queue.render([item]);
  views[0].retry.onclick();
  queue.setWarm(roi.instanceId, "ready");
  assert.deepEqual(retries, [roi.instanceId, roi.instanceId], "detached controls are inert");
  queue.destroy();
  assert.equal(revoked.length, 2);
});

test("queue: already-cold region opens in a synced dialog and pausing returns focus on the same card", t => {
  const { root } = fixture(t);
  document.body.append(root);
  const attempts = [], opened = [];
  const queue = createQueue({ root, retryWarm: id => attempts.push(id), open: (...args) => opened.push(args) });
  queue.render([{ ...roi, preview: { img: {}, transform } }]);
  queue.setWarm(roi.instanceId, "cold");
  queue.expand();
  const dialog = document.body.children[1];
  const views = [root.children[0], dialog.children[1]].map(parent => {
    const [main, , retry] = parent.children[0].children;
    assert.equal(main.children[0].children.at(-1).hidden, true);
    assert.equal(main["aria-description"], "冷回退");
    assert.equal(retry.hidden, false);
    return { main, retry };
  });
  views[1].retry.focus();
  queue.setWarmPaused(true);
  assert.equal(document.activeElement, views[1].main);
  for (const { retry } of views) {
    assert.equal(retry.hidden, false);
    assert.equal(retry.disabled, true);
    retry.onclick();
  }
  assert.deepEqual(attempts, []);
  queue.setWarmPaused(false);
  for (const { retry } of views) assert.equal(retry.disabled, false);
  views[1].retry.onclick();
  assert.deepEqual(attempts, [roi.instanceId]);
  assert.deepEqual(opened, []);
  assert.equal(dialog.open, true);
  views[1].main.onclick();
  assert.deepEqual(opened, [[roi.sha256, roi.region]]);
  assert.equal(dialog.open, false);
  queue.destroy();
});

test("queue: skip only marks explicitly unsupported whole images, not verified or unknown ones", t => {
  const { root } = fixture(t);
  document.body.append(root);
  t.after(() => setLocale("zh"));
  const queue = createQueue({ root });
  const items = [true, false, null, undefined].map((pixelOpsSupported, i) => ({
    ...item, instanceId: i + 1, pixelOpsSupported, preview: { img: {}, transform },
  }));
  queue.render(items);
  for (const { instanceId } of items) queue.setWarm(instanceId, "skip");
  queue.expand();
  const views = [root.children[0], document.body.children[1].children[1]];
  for (const [locale, hint] of [["zh", "此图片不支持预热"], ["en", "Prewarm is not supported for this image."]]) {
    setLocale(locale);
    for (const view of views) {
      items.forEach(({ pixelOpsSupported }, i) => {
        const main = view.children[i].children[0];
        assert.equal(main.title, pixelOpsSupported === false ? hint : "");
        assert.equal(main["aria-description"], main.title);
      });
    }
  }
  queue.setWarm(items[1].instanceId, undefined);
  setLocale("zh");
  for (const view of views) assert.equal(view.children[1].children[0].title, "");
  queue.destroy();
});

test("queue: preview retains the original title and byte size independently of the compact host label", async t => {
  const { root } = fixture(t);
  setHoverDwellMs(400);
  const userTitle = "未裁剪标题".repeat(20);
  const pill = makePill({ ...item, userTitle, image: { ...transform.originalSize, bytes: 12345 } });
  assert.equal(pill.title, userTitle);
  assert.equal(pill.bytes, 12345);
  assert.equal([...pill.label].length, 60);
  assert.ok(!pill.text.includes(userTitle));
  const queue = createQueue({ root });
  queue.render([{ ...pill, instanceId: 1, preview: { img: {}, transform } }]);
  await tick();
  const main = root.children[0].children[0].children[0];
  assert.equal(main["aria-label"], "查看详情 · 1 · " + pill.label);
  let fire;
  t.mock.method(globalThis, "setTimeout", fn => { fire = fn; });
  main.focus();
  fire();
  assert.equal(document.body.children[0].children[1].textContent, userTitle);
  queue.destroy();
});

test("queue: a late thumbnail cannot claim a new instance of the same SHA or leak a URL", async t => {
  const { root, urls, revoked } = fixture(t);
  const pending = [];
  const queue = createQueue({ root, loadImage: ({ tier }, signal) => new Promise(resolve => {
    pending.push({ signal, complete: () => resolve({ tier, blob: new Blob(), ...transform }) });
  }) });
  queue.render([item]);
  queue.render([]);
  queue.render([{ ...item, instanceId: 3 }]);
  assert.ok(pending[0].signal.aborted);
  pending[0].complete();
  await tick();
  assert.equal(urls.length, 0);
  pending[1].complete();
  await tick();
  assert.equal(urls.length, 1);
  queue.destroy();
  assert.deepEqual(revoked, ["blob:1"]);
});
