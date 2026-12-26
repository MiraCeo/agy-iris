import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { dom, image } from "./app-fixture.mjs";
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

async function setup(t, strategy, loadModel, decode = async () => {}) {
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
  const viewer = createViewer({
    root, aux: true, call: async () => detail, selection: () => ({ canAttach: true }),
    copyPath: (...args) => copied.push(args), attach: (...args) => added.push(args), notify: assert.fail,
    loadImage: async ({ sha256, tier }, signal) => {
      assert.equal(sha256, detail.sha256);
      calls.push(tier);
      if (tier !== "model") return { blob: new Blob(["source"]), renderedSize: size, scale, exifOrientation: rendered ? 6 : 1 };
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
  const pill = makePill(detail, roi);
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
  region.click();
  assert.ok(prompt.textContent.endsWith(makePill(detail, other).text));
  full.click();
  assert.ok(prompt.textContent.endsWith(makePill(detail).text));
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
  assert.equal(badges()[0], "不支持像素裁切 · 仅提供路径与元数据");
});
