import assert from "node:assert/strict";
import { File } from "node:buffer";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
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
      tag, children: [], style: {}, offsetWidth: 330, offsetHeight: 250, scrollLeft: 0,
      complete: true, naturalWidth: 103, naturalHeight: 102,
      matches(query) { return query === ":focus-visible" && document.activeElement === this; },
      closest(query) { return this.open && query === "dialog[open]" ? this : this.parent?.closest(query); },
      append(...nodes) { for (const n of nodes) { n.parent = this; this.children.push(n); } },
      remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); },
      contains(n) { return n === this || this.children.some(child => child.contains(n)); },
      replaceChildren() { this.children = []; }, setAttribute(key, value) { this[key] = value; },
      focus() { document.activeElement = this; this.onfocus?.(); },
      getBoundingClientRect() { return { top: 100, bottom: 200, left: 100, width: 120, right: 220 }; },
      showModal() { this.open = true; }, close() { this.open = false; this.onclose(); },
    };
  }
  const document = Object.assign(new EventTarget(), { body: element(), createElement: element, createElementNS: element });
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

test("queue: preview retains the original title and byte size independently of the compact host label", () => {
  const userTitle = "未裁剪标题".repeat(20);
  const pill = makePill({ ...item, userTitle, image: { ...transform.originalSize, bytes: 12345 } });
  assert.equal(pill.title, userTitle);
  assert.equal(pill.bytes, 12345);
  assert.equal([...pill.label].length, 48);
  assert.ok(!pill.text.includes(userTitle));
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
