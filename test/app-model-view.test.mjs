import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { dom, fire, image, mountApp, openCard } from "./app-fixture.mjs";
import { readImage } from "../app/bridge.mjs";
import { createViewer } from "../app/viewer.mjs";
import { makePill } from "../app/pills.mjs";
import { setLocale } from "../app/i18n.mjs";

const roi = { x: 420, y: 130, w: 80, h: 40 };
const other = { x: 320, y: 90, w: 88, h: 20 };
const size = { width: 720, height: 360 };
const scale = { p: 1, q: 1 };

test("Model tier: only an empty final model response skips Blob creation; normal chunk checks still apply", async () => {
  const request = { sha256: image.sha256, tier: "model" };
  const empty = { ...request, totalBytes: 0, bytes: 0, offset: 0, nextOffset: 0, eof: true, base64: "", mimeType: "image/png" };
  for (const strategy of ["direct", "unsupported"]) {
    const modelView = { strategy, renderedSize: size };
    const result = await readImage(() => ({ ...empty, modelView }), request);
    assert.equal(result.blob, null);
    assert.equal(result.modelView, modelView);
  }
  for (const change of [{ tier: "thumb" }, { eof: false }, { base64: "YQ==" }, { totalBytes: 1 }, { offset: 2 }]) {
    await assert.rejects(readImage(() => ({ ...empty, ...change }), { ...request, tier: change.tier ?? "model" }));
  }
  const part = { ...empty, bytes: 1, base64: "YQ==", nextOffset: 1, eof: false, totalBytes: 2 };
  const result = await readImage((_, { offset }) => offset ?
    { ...part, offset, nextOffset: 2, eof: true, base64: "Yg==" } : part, request);
  assert.equal(await result.blob.text(), "ab");
  await assert.rejects(readImage(() => ({ ...part, totalBytes: 20 * 1024 ** 2 + 1 }), request), /分片信息无效/);
});

async function setup(t, strategy, loadModel, decode = async () => {}, previewSize = size) {
  const { viewer: root } = dom(t);
  const make = document.createElement, calls = [], copied = [], added = [], revoked = [], urls = [];
  document.createElement = tag => Object.assign(make(tag), { clientWidth: 400, decode });
  t.mock.method(URL, "createObjectURL", () => "blob:" + urls.push(1));
  t.mock.method(URL, "revokeObjectURL", url => revoked.push(url));
  const native = strategy === "unsupported", rendered = ["fold", "single"].includes(strategy);
  const detail = {
    ...image, image: { ...image, ...size, format: native ? "bmp" : "png" },
    userTitle: "长".repeat(70), pixelOpsSupported: !native, browserPreviewEligible: native, sources: [],
    observations: [other, "full"].map(region => ({ region, text: "verified", level: "overview" })), obsTotal: 2,
  };
  const queued = rendered ? makePill(detail, roi, 4) : null;
  const viewer = createViewer({
    root, aux: true, call: async () => detail, selection: () => ({ canAttach: true }),
    queued: key => queued?.key === key ? queued : null,
    copyPath: (...args) => copied.push(args), attach: (...args) => added.push(args), notify: assert.fail,
    loadImage: async ({ sha256, tier }, signal) => {
      assert.equal(sha256, detail.sha256);
      calls.push(tier);
      if (tier !== "model") return { blob: new Blob(["source"]), renderedSize: previewSize, scale, exifOrientation: rendered ? 6 : 1 };
      if (loadModel) return loadModel(signal);
      const renderedSize = rendered ? { width: 940, height: 310 } : size;
      return { blob: rendered ? new Blob(["view"]) : null, renderedSize, scale: { p: 1, q: 3 },
        modelView: { strategy, renderedSize, strips: 3, cached: strategy === "fold", pixelExact: strategy === "direct" } };
    },
  });
  t.after(() => viewer.close());
  await viewer.open(detail.sha256, rendered ? roi : null);
  await tick();
  const get = selector => root.querySelector(selector);
  const btn = title => root.querySelectorAll("button").find(button => button.title === title);
  const stage = get(".viewer-stage"), strip = get(".viewer-model");
  assert.equal(stage.parentNode.children.at(-2), strip);
  assert.ok(strip.hidden);
  const toggle = btn("模型视角");
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  assert.deepEqual(calls, [native ? "original" : "preview"]);
  return { detail, calls, copied, added, revoked, urls, viewer, root, btn, get, stage, strip, toggle,
    source: get(".viewer-image"), prompt: get("pre"), badges: () => strip.querySelectorAll(".viewer-tag").map(n => n.textContent) };
}

for (const strategy of ["fold", "single"]) test("Model View: " + strategy + " uses PNG geometry and preserves original coordinates", async t => {
  const { detail, calls, copied, added, revoked, viewer, root, btn, get, stage, strip, toggle, source, prompt, badges } =
    await setup(t, strategy);
  const outline = get(".viewer-outline"), marks = get(".viewer-marks");
  btn("框选").click();
  btn("放大").click();
  const before = source.style.transform, box = outline.style.transform;
  assert.equal(outline.hidden, false);
  await toggle.click();
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
  assert.equal(strip.hidden, false);
  assert.deepEqual(badges(), [strategy === "fold" ? "折叠概览 · 3段" : "单图概览", "940×310",
    strategy === "fold" ? "已命中缓存" : "按需渲染", "仅概览"]);
  assert.ok(marks.hidden && outline.hidden && source.hidden && btn("框选").disabled);
  const preview = get(".viewer-image");
  assert.notEqual(preview, source);
  assert.equal(preview.style.transform, "matrix(0.4,0,0,0.4,12,138)");
  const p = { button: 0, pointerId: 1, shiftKey: true, target: stage, clientX: 50, clientY: 60, preventDefault() {} };
  stage.onwheel({ ...p, deltaY: -120 });
  assert.notEqual(preview.style.transform, "matrix(0.4,0,0,0.4,12,138)");
  btn("100%").click();
  const oneToOne = preview.style.transform;
  assert.match(oneToOne, /^matrix\(1,0,0,1,/);
  stage.onpointerdown(p);
  assert.equal(stage.dataset.drag, "pan");
  stage.onpointerup({ ...p, clientX: 100, clientY: 100 });
  const moved = preview.style.transform;
  assert.notEqual(moved, oneToOne);
  const pill = makePill(detail, roi, 4);
  assert.equal(prompt.textContent, pill.label + "\n" + pill.text);
  assert.equal(Array.from(pill.label).length, 60);
  await btn("复制文本").click();
  assert.deepEqual(copied, [[pill.text, "modelText"]]);
  await btn("加入选区").click();
  assert.equal(added[0][2].img, source);
  assert.equal(added[0][2].transform.exifOrientation, 6);
  assert.deepEqual(added[0][1], roi);
  const collapse = btn("展开或收起提示文本");
  collapse.click();
  assert.ok(prompt.hidden && !strip.hidden);
  collapse.click();
  assert.equal(prompt.hidden, false);
  await toggle.click();
  assert.ok(strip.hidden && preview.hidden && !marks.hidden && !source.hidden && !outline.hidden);
  assert.equal(stage.dataset.mode, "box");
  assert.equal(source.style.transform, before);
  assert.equal(outline.style.transform, box);
  await toggle.click();
  assert.equal(preview.style.transform, moved);
  assert.ok(viewer.clearRegion());
  const [region, full] = root.querySelectorAll(".viewer-card");
  assert.ok(prompt.textContent.endsWith(makePill(detail).text));
  window.innerWidth = 360;
  strip.rect = { top: -200, bottom: -40 };
  prompt.scrollLeft = 120;
  prompt.scrollTop = 15;
  region.click();
  assert.deepEqual([prompt.scrollLeft, prompt.scrollTop], [0, 0]);
  assert.deepEqual(strip.scrolled, { block: "nearest" });
  assert.ok(prompt.textContent.endsWith(makePill(detail, other).text));
  strip.rect = { top: 24, bottom: 184 };
  strip.scrolled = false;
  prompt.scrollLeft = 45;
  full.click();
  assert.equal(prompt.scrollLeft, 0);
  assert.equal(strip.scrolled, false);
  assert.ok(prompt.textContent.endsWith(makePill(detail).text));
  collapse.click();
  region.click();
  prompt.scrollLeft = 70; // Edge retains the hidden pre's offset until it has a layout box again.
  collapse.click();
  assert.equal(prompt.scrollLeft, 0);
  assert.deepEqual(calls, ["preview", "model"]);
  assert.deepEqual(revoked, []);
  viewer.close();
  assert.deepEqual(revoked, ["blob:1", "blob:2"]);
});

for (const strategy of ["direct", "unsupported"]) test("Model View: " + strategy + " reuses the existing image", async t => {
  const { calls, btn, detail, get, stage, toggle, source, prompt, badges, urls } = await setup(t, strategy);
  await toggle.click();
  assert.equal(get(".viewer-image"), source);
  assert.equal(urls.length, 1);
  assert.ok(prompt.textContent.endsWith(makePill(detail).text));
  if (strategy === "direct") {
    assert.deepEqual(badges(), ["原图直读 · 模型直接无损查看", "720×360", "1:1"]);
    btn("100%").click();
    const p = { button: 0, pointerId: 1, shiftKey: true, target: stage, clientX: 50, clientY: 60, preventDefault() {} };
    stage.onpointerdown(p);
    stage.onpointerup({ ...p, clientX: 100, clientY: 100 });
    assert.ok(prompt.textContent.endsWith(makePill(detail, { x: 210, y: 40, w: 50, h: 40 }).text));
  } else {
    assert.deepEqual(badges(), ["不支持像素裁切 · 仅提供路径与元数据", "720×360", "仅概览"]);
    t.after(() => setLocale("zh"));
    setLocale("en");
    assert.equal(toggle.title, "Model view");
    assert.ok(btn("Copy text"));
  }
  await toggle.click();
  await toggle.click();
  assert.equal(calls.filter(tier => tier === "model").length, 1);
});

test("Model View: short screens collapse the prompt and keep a clipped direct ROI visible at the same zoom", async t => {
  const { stage, strip, prompt, toggle, btn, get } = await setup(t, "direct");
  window.innerHeight = 560;
  Object.defineProperty(stage, "clientHeight", { get: () => strip.hidden ? 400 : prompt.hidden ? 300 : 120 });
  btn("100%").click();
  fire(stage, "pointerdown", { button: 0, pointerId: 1, shiftKey: true, clientX: 310, clientY: 320 });
  fire(stage, "pointerup", { pointerId: 1, clientX: 360, clientY: 360 });
  const outline = get(".viewer-outline");
  assert.equal(outline.style.transform, "translate(310px,320px)");
  await toggle.click();
  const collapse = btn("展开或收起提示文本");
  assert.ok(prompt.hidden && !strip.hidden);
  assert.equal(collapse.getAttribute("aria-expanded"), "false");
  assert.equal(outline.style.transform, "translate(175px,130px)");
  collapse.click();
  assert.equal(prompt.hidden, false);
  assert.equal(collapse.getAttribute("aria-expanded"), "true");
  assert.equal(outline.style.transform, "translate(175px,40px)");
  assert.equal(outline.style.width, "50px");
  collapse.click();
  await toggle.click();
  assert.equal(outline.style.transform, "translate(175px,40px)", "a visible ROI must not jump");
  stage.clientWidth = 170;
  await toggle.click();
  assert.equal(outline.style.transform, "translate(60px,130px)");
});

test("Model View: a tight stage collapses the prompt even on a taller screen", async t => {
  const { stage, toggle, prompt } = await setup(t, "direct");
  stage.clientHeight = 112;
  await toggle.click();
  assert.ok(prompt.hidden);
});

test("Model View: preview stays single-box while the host groups attached regions with their own labels", async t => {
  const ok = data => ({ content: [], structuredContent: { ok: true, data } });
  const detail = { ...image, image: { ...image, ...size }, sources: [], pixelOpsSupported: true,
    observations: [{ region: other, text: "sample", level: "overview" }], obsTotal: 1 };
  const { n, updates } = await mountApp(t, { aux: true, server: {
    replyDetail: true, replyImage: true,
    reply({ name, arguments: args }, result) {
      if (name === "iris_app_detail") return ok(detail);
      if (name === "iris_app_image") return ok({ ...args, mimeType: "image/png", eof: true, renderedSize: size, scale,
        ...(args.tier === "model" ? { base64: "", totalBytes: 0, modelView: { strategy: "direct" } }
          : { base64: "AA==", totalBytes: 1, bytes: 1, nextOffset: 1 }) });
      return result;
    },
  } });
  const make = document.createElement;
  document.createElement = tag => Object.assign(make(tag), { clientWidth: 400, decode: async () => {} });
  await n.overview.onclick();
  await openCard(n.images.querySelector(".tile-open"));
  await tick();
  const stage = n.viewer.querySelector(".viewer-stage"), prompt = n.viewer.querySelector("pre");
  const click = title => n.viewer.querySelectorAll("button").find(b => b.title === title).click();
  await click("模型视角");
  fire(stage, "pointerdown", { button: 0, pointerId: 1, shiftKey: true, clientX: 150, clientY: 170 });
  fire(stage, "pointerup", { pointerId: 1, clientX: 240, clientY: 210 });
  const boxes = [];
  async function attach(number) {
    const preview = prompt.textContent;
    assert.doesNotMatch(preview, /区域\d/);
    const body = preview.slice(preview.indexOf("\n") + 1);
    const [box] = JSON.parse(body.split("boxes=")[1]);
    boxes.push(box);
    assert.equal(body, makePill(detail, box).text);
    await click("加入选区");
    const draft = updates.at(-1).params.content, sent = draft.at(-1);
    const label = sent._meta["com.google.antigravity/ui"].label;
    assert.ok(label.endsWith("区域" + number));
    assert.equal(prompt.textContent, label + "\n" + body);
    assert.equal(draft.length, number);
    if (number === 1) assert.equal(sent.text, body);
    else {
      assert.deepEqual(box, other);
      assert.ok(draft[0].text.endsWith("iris_crop ref=" + detail.sha256 + " boxes=" + JSON.stringify(boxes)));
      assert.match(sent.text, /Packed crop group 1 \(2\/2,/);
      assert.ok(sent.text.endsWith("ref=" + detail.sha256 + "\nbox=" + JSON.stringify(other)));
    }
  }
  await attach(1);
  await click("取消选区");
  n.viewer.querySelector(".viewer-card").click();
  await attach(2);
});

test("Model View: no duplicate fetch or stale Blob if closed while loading", async t => {
  let finish, signal;
  const { calls, viewer, toggle, urls, revoked } = await setup(t, "single", current => {
    signal = current;
    return new Promise(resolve => { finish = resolve; });
  });
  const pending = toggle.click();
  toggle.click();
  viewer.close();
  assert.ok(signal.aborted);
  finish({ blob: new Blob(["stale"]) });
  await pending;
  assert.deepEqual(calls, ["preview", "model"]);
  assert.equal(urls.length, 1);
  assert.deepEqual(revoked, ["blob:1"]);
});

test("Model View: native decode failure leaves the hint and metadata route available", async t => {
  const { get, toggle, badges } = await setup(t, "unsupported", null, async () => { throw new Error("bad bitmap"); });
  await toggle.click();
  assert.match(get(".viewer-hint").textContent, /预览失败/);
  assert.ok(get(".viewer-marks").hidden);
  assert.equal(badges()[0], "不支持像素裁切 · 仅提供路径与元数据");
});

test("Model View: a zero-size or metadata-only preview never shows orphan observation badges", async t => {
  const { viewer, detail, get, toggle } = await setup(t, "unsupported", null, undefined, { width: 0, height: 0 });
  assert.ok(get(".viewer-marks").hidden);
  await toggle.click();
  assert.ok(get(".viewer-marks").hidden);
  detail.browserPreviewEligible = false;
  await viewer.open(detail.sha256);
  assert.ok(!get(".viewer-image") && get(".viewer-card"));
  assert.ok(get(".viewer-marks").hidden);
});

test("Onboarding: Tab and Shift+Tab wrap within the dialog without intercepting Escape", async t => {
  const { n } = await mountApp(t, { server: { settings: {
    revision: 1, vaultEpoch: 1, vaultDir: "fixture", locale: "zh", hoverDwellMs: 400,
  } } });
  await n["settings-toggle"].click();
  n["settings-nav-display"].click();
  n["replay-guide"].click();
  const guide = document.querySelector("#onboarding-dialog");
  const [close, start] = guide.querySelectorAll("button");
  start.focus();
  for (const shiftKey of [false, true]) for (const button of [close, start]) {
    assert.ok(fire(document.activeElement, "keydown", { key: "Tab", shiftKey }).defaultPrevented);
    assert.equal(document.activeElement, button);
  }
  close.hidden = true;
  assert.ok(fire(start, "keydown", { key: "Tab" }).defaultPrevented);
  assert.equal(document.activeElement, start);
  assert.equal(fire(start, "keydown", { key: "Escape" }).defaultPrevented, false);
  start.click();
  assert.equal(guide.open, false);
});

test("Model View: queued region prompt header adopts refreshed userTitle instead of stale draft copy", async t => {
  const { viewer: root } = dom(t);
  const make = document.createElement;
  document.createElement = tag => Object.assign(make(tag), { clientWidth: 400, decode: async () => {} });
  t.mock.method(URL, "createObjectURL", () => "blob:1");
  t.mock.method(URL, "revokeObjectURL", () => {});
  const detail = {
    ...image, image: { ...image, ...size, format: "png" }, userTitle: "Old Title",
    pixelOpsSupported: true, browserPreviewEligible: false, sources: [], observations: [], obsTotal: 0,
  };
  // Draft stays frozen on the pre-save title (simulating updateDetail running before capture.refreshTitle).
  const staleDraft = makePill(detail, roi, 2);
  const viewer = createViewer({
    root, aux: true, call: async () => ({ ...detail }), selection: () => ({ canAttach: true }),
    queued: key => (staleDraft.key === key ? { ...staleDraft } : null),
    copyPath() {}, attach() {}, notify: assert.fail,
    loadImage: async ({ tier }) => tier === "model"
      ? { blob: null, renderedSize: size, scale, modelView: { strategy: "direct", renderedSize: size, strips: 1, cached: false, pixelExact: true } }
      : { blob: new Blob(["x"]), renderedSize: size, scale, exifOrientation: 1 },
  });
  t.after(() => viewer.close());
  await viewer.open(detail.sha256, roi);
  await tick();
  const btn = title => root.querySelectorAll("button").find(b => b.title === title);
  await btn("模型视角").click();
  assert.match(root.querySelector("pre").textContent, /^▣ Old Title · 区域2\n/);
  detail.userTitle = "New Title";
  await viewer.open(detail.sha256, roi);
  await tick();
  await btn("模型视角").click();
  assert.match(root.querySelector("pre").textContent, /^▣ New Title · 区域2\n/);
});
