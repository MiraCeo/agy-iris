import assert from "node:assert/strict";
import test from "node:test";
import {
  bindPreview, dismissPreview, HOVER_DWELL_MS, HOVER_SLOP_PX, PREVIEW_MAX_WIDTH, PREVIEW_MAX_HEIGHT, setHoverDwellMs, suppressPreview,
} from "../app/hover-preview.mjs";

const item = { width: 640, height: 320, bytes: 6144, title: "完整标题".repeat(20) };
const img = { naturalWidth: 320, naturalHeight: 160 };
const frame = {
  img, transform: { originalSize: item, renderedSize: { width: 320, height: 160 },
    scale: { p: 1, q: 2 }, exifOrientation: 6 },
};
const pointer = (clientX = 0, clientY = 0, pointerType = "mouse") => ({ clientX, clientY, pointerType });

function fixture(t) {
  let now = 0;
  const timers = new Map(), draws = [], popups = [];
  t.mock.method(globalThis, "setTimeout", (fn, delay) => {
    timers.set(fn, now + delay);
    return fn;
  });
  t.mock.method(globalThis, "clearTimeout", fn => timers.delete(fn));
  function advance(ms) {
    now += ms;
    for (const [fn, time] of timers) {
      if (time > now) continue;
      timers.delete(fn);
      fn();
    }
  }
  const context = {
    setTransform(...matrix) { this.matrix = matrix; },
    drawImage(image) { draws.push({ image, matrix: this.matrix }); },
  };
  const document = Object.assign(new EventTarget(), {
    body: { append: node => popups.push(node) },
    elementFromPoint(x, y) { this.tested = [x, y]; return this.hit; },
    createElement(tag) {
      return {
        tag, style: {}, offsetWidth: 332, offsetHeight: 280, setAttribute() {},
        getContext: () => context,
        append(...children) { this.children = children; },
        remove() { popups.splice(popups.indexOf(this), 1); },
      };
    },
  });
  const window = Object.assign(new EventTarget(), { innerWidth: 360, innerHeight: 720 });
  for (const [key, value] of Object.entries({ document, window })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
  t.after(() => dismissPreview());
  function bind(source = () => frame) {
    const anchor = {
      matches: selector => selector === ":focus-visible" && document.focusVisible === anchor,
      contains: node => node === anchor || node?.parent === anchor,
      closest: () => null,
      getBoundingClientRect: () => ({ top: 620, bottom: 700, left: 8, width: 50 }),
    };
    document.hit = { parent: anchor };
    anchor.ready = bindPreview(anchor, item, item.title, source);
    return anchor;
  }
  return { bind, advance, draws, popups, timers };
}

test("gesture suppression dismisses, blocks late decodes and nests across pointer and keyboard", t => {
  const { bind, advance, popups, timers } = fixture(t);
  const main = bind();
  main.onpointerenter(pointer());
  advance(400);
  assert.equal(popups.length, 1);
  suppressPreview()();
  assert.equal(popups.length, 0);

  let source;
  const slow = bind(() => source);
  slow.onpointerenter(pointer());
  advance(400);
  const release = suppressPreview(), other = suppressPreview();
  t.after(release);
  t.after(other);
  release();
  release();
  source = frame;
  slow.ready();
  document.focusVisible = slow;
  slow.onfocus();
  slow.onpointerenter(pointer());
  slow.onpointermove(pointer(20, 40));
  assert.equal(timers.size, 0);
  advance(500);
  assert.equal(popups.length, 0);
  other();
  other();
  slow.ready();
  assert.equal(popups.length, 0);
  slow.onfocus();
  advance(400);
  assert.equal(popups.length, 1);
  slow.onpointerenter(pointer());
  assert.equal(timers.size, 1);
  suppressPreview()();
  assert.equal(timers.size, 0);
});

test("hover preference changes dismiss old previews and Off never schedules a timer", t => {
  const { bind, advance, popups, timers } = fixture(t);
  t.after(() => setHoverDwellMs(400));
  const main = bind();
  document.focusVisible = main;
  for (const ms of [200, 400, 800]) {
    setHoverDwellMs(ms);
    assert.equal(popups.length, 0);
    main.onpointerenter(pointer());
    advance(ms - 1);
    assert.equal(popups.length, 0);
    advance(1);
    assert.equal(popups.length, 1);
  }
  main.onfocus();
  assert.equal(timers.size, 1);
  setHoverDwellMs(0);
  assert.equal(timers.size, 0);
  main.onpointerenter(pointer());
  main.onpointermove(pointer(200, 100));
  main.onfocus();
  assert.equal(timers.size, 0, "no zero-delay timeout");
  advance(800);
  assert.equal(popups.length, 0);
});

test("hover: at 399 ms nothing; 400 ms takes a single bounded EXIF-correct snapshot with the full title", t => {
  assert.deepEqual([HOVER_DWELL_MS, HOVER_SLOP_PX, PREVIEW_MAX_WIDTH, PREVIEW_MAX_HEIGHT], [400, 3, 320, 240]);
  const { bind, advance, draws, popups } = fixture(t);
  const main = bind();
  main.onpointerenter(pointer(10, 650));
  advance(399);
  main.onpointermove(pointer(13, 650)); // exactly 3 px is still within slop
  assert.equal(draws.length, 0);
  advance(1);
  assert.deepEqual(document.tested, [13, 650]);
  assert.equal(popups.length, 1);
  const [canvas, title, detail] = popups[0].children;
  assert.deepEqual([canvas.tag, canvas.width, canvas.height], ["canvas", 120, 240]);
  assert.equal(title.textContent, item.title);
  assert.equal(detail.textContent, "640 × 320 · 6 KiB");
  assert.equal(popups[0].style.left, "6px");
  assert.equal(popups[0].style.top, "334px");
  main.ready();
  advance(400);
  assert.deepEqual(draws, [{ image: img, matrix: [0, 0.75, -0.75, 0, 120, 0] }]);
  main.onpointerleave();
  assert.equal(popups.length, 0);
});

test("hover: sub-threshold steps reset at cumulative Euclidean distance > 3 px and validate the latest hit", t => {
  const { bind, advance, draws, popups } = fixture(t);
  const main = bind();
  main.onpointerenter(pointer());
  for (const point of [[1, 1], [2, 2], [2, 3]]) {
    advance(100);
    main.onpointermove(pointer(...point));
  }
  advance(399);
  assert.equal(popups.length, 0);
  advance(1);
  assert.equal(popups.length, 1);
  main.onpointerleave(); // entering the separate shortcut immediately exits the main button
  assert.equal(popups.length, 0);
  main.onpointerenter(pointer());
  document.hit = { className: "tile-actions" };
  advance(400);
  assert.equal(draws.length, 1, "a shortcut replacing the hit cannot trigger a preview");
});

test("hover: late decode can complete a dwell, but cannot resurrect another instance or ignore movement", t => {
  const { bind, advance, popups, draws } = fixture(t);
  let source;
  const first = bind(() => source);
  first.onpointerenter(pointer());
  advance(400);
  assert.equal(popups.length, 0);
  first.onpointermove(pointer(0, 4));
  source = frame;
  first.ready();
  advance(399);
  assert.equal(popups.length, 0);
  advance(1);
  assert.equal(popups.length, 1);
  const second = bind();
  second.onpointerenter(pointer());
  dismissPreview(first);
  first.ready();
  assert.equal(popups.length, 0);
  advance(400);
  assert.equal(popups.length, 1);
  dismissPreview(second);
  second.ready();
  assert.equal(popups.length, 0);
  assert.equal(draws.length, 2);
});

test("hover: touch and mouse focus never arm; keyboard preview consumes exactly one Escape", t => {
  const { bind, advance, popups, timers } = fixture(t);
  const main = bind();
  main.onpointerenter(pointer(1, 2, "touch"));
  main.onpointermove(pointer(10, 20, "touch"));
  main.onfocus();
  assert.equal(timers.size, 0);
  document.focusVisible = main;
  document.hit = null;
  main.onfocus();
  advance(400);
  assert.equal(popups.length, 1);
  window.dispatchEvent(new Event("pointermove")); // mouse went straight to a sibling, no pointerleave
  assert.equal(popups.length, 0);
  main.onfocus();
  advance(400);
  assert.equal(popups.length, 1);
  let underlying = 0;
  window.addEventListener("keydown", () => underlying++);
  const escape = () => window.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" }));
  assert.equal(escape(), false);
  assert.equal(popups.length, 0);
  assert.equal(underlying, 0);
  assert.equal(escape(), true);
  assert.equal(underlying, 1);
});

test("hover: dismissal events cancel both pending timers and displayed previews without delaying activation", t => {
  const { bind, advance, popups, timers } = fixture(t);
  const main = bind();
  assert.equal(main.onclick, undefined);
  const events = ["scroll", "wheel", "pointerdown", "pointercancel", "resize", "blur", "visibilitychange"];
  for (const type of events) {
    for (const elapsed of [399, 400]) {
      main.onpointerenter(pointer());
      advance(elapsed);
      assert.equal(popups.length, Number(elapsed === 400), type);
      (type === "visibilitychange" ? document : window).dispatchEvent(new Event(type));
      assert.equal(timers.size, 0);
      advance(400);
      assert.equal(popups.length, 0, type);
    }
  }
});
