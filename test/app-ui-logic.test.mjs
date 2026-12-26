import assert from "node:assert/strict";
import { File } from "node:buffer";
import { createHash, randomBytes, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { displayBoxToOrigRect, displaySize, imageMatrix, origRectToDisplayRect } from "../app/coords.mjs";
import {
  classifyPlaceholder, formatLabelTime, formatModelContext, formatPillLabel, formatPlaceholder, formatQueueName,
  getShowSeconds, makePill, MAX_LABEL_POINTS, pillLabel, PillSet, resolveLabelTime, resolvePillName, setShowSeconds,
} from "../app/pills.mjs";
import { chunkDigest, uploadFile } from "../app/upload.mjs";
import { createCapture as mountCapture, monitorConsumption } from "../app/capture.mjs";
import { createViewer } from "../app/viewer.mjs";
import { msg, setLocale, setText } from "../app/i18n.mjs";
import { dom } from "./app-fixture.mjs";
import { createSettings } from "../app/settings.mjs";
import { setImmediate as tick } from "node:timers/promises";

const stylesheet = name => readFileSync(new URL("../app/" + name + ".css", import.meta.url), "utf8");

test("toolbar: quiet actions retain hover and keyboard feedback without flattening search or view switches", () => {
  const css = stylesheet("style");
  const [idle, feedback] = css.match(/\.head-actions \.btn\.icon-only[^{}]*\{[^}]*\}/g);
  for (const selector of [".head-actions .btn.icon-only", ".sort", "#order", "#filter-toggle:not(.active)"]) {
    assert.ok(idle.includes(selector), selector);
    const focus = selector === ".sort" ? ":focus-within" : ":focus-visible";
    assert.ok(feedback.includes(selector + ":is(:hover," + focus + ")"), selector);
  }
  assert.doesNotMatch(idle, /\.search|\.switch|#scope|#folders|#overview/);
  assert.match(idle, /border-color:\s*transparent/);
  assert.match(idle, /background:\s*transparent/);
  assert.match(feedback, /background:\s*var\(--soft\)/);
  assert.match(css, /@media\(620px <= width < 640px\)[\s\S]*?\.search\s*\{\s*grid-column:2\/-1/);
  assert.match(css, /@media\(640px <= width < 930px\)[\s\S]*?minmax\(var\(--search-min/);
});

test("visual feedback: dark shadows, selection bar clearance and quieter success indicators", () => {
  const css = stylesheet("style"), health = stylesheet("health");
  assert.match(css, /--shadow:[^;]*light-dark\(rgb\(15 23 42 \/ \.12\), rgb\(0 0 0 \/ \.45\)\)/);
  assert.match(css, /\.selection-bar\s*\{\s*anchor-name:\s*--selection-bar/);
  const toast = css.match(/:has\(\.selection-bar:not\(\[hidden\]\)\) #toast\s*\{[^}]+\}/)[0];
  assert.match(toast, /position-anchor:\s*--selection-bar/);
  assert.match(toast, /position-area:\s*top span-all;/);
  assert.match(toast, /margin-block:\s*12px/);
  assert.match(toast, /position-try-fallbacks:\s*flip-block/);
  assert.doesNotMatch(health, /\.health-scroll\s*\{[^}]*border:/);
  assert.match(health, /\.health-result\[data-tone=ok\]\s*\{[^}]*currentColor 4%/);
  assert.match(stylesheet("queue"), /\.queue-warm\[data-state=ready\]\s*\{[^}]*box-shadow:\s*0 1px 2px/);
});

function transform(width, height, p = 1, q = 1, exifOrientation = 1, zoom = 1, x = 0, y = 0) {
  return {
    originalSize: { width, height },
    renderedSize: { width: Math.ceil(width * p / q), height: Math.ceil(height * p / q) },
    scale: { p, q }, exifOrientation, zoom, pan: { x, y },
  };
}

// Independent corner placements; round-trips alone cannot detect swapping
// clockwise with counterclockwise or mixing up the two diagonal reflections.
for (const [exif, left, top, width, height] of [
  [1, 1, 2, 3, 2], [2, 7, 2, 3, 2], [3, 7, 3, 3, 2], [4, 1, 3, 3, 2],
  [5, 2, 1, 2, 3], [6, 3, 1, 2, 3], [7, 3, 7, 2, 3], [8, 2, 7, 2, 3],
]) {
  test("viewer: EXIF " + exif + " maps edges, CSS matrix and inverse selection consistently", () => {
    const t = transform(11, 7, 1, 1, exif, 2.5, 9, -17);
    const expected = { x: left * 2.5 + 9, y: top * 2.5 - 17, w: width * 2.5, h: height * 2.5 };
    const original = { x: 1, y: 2, w: 3, h: 2 };
    assert.deepEqual(origRectToDisplayRect(original, t), expected);
    assert.deepEqual(displayBoxToOrigRect(expected, t), original);
    const [a, b, c, d, e, f] = imageMatrix(t);
    const points = [[1, 2], [4, 4]].map(([x, y]) => [a * x + c * y + e, b * x + d * y + f]);
    assert.equal(Math.min(...points.map(p => p[0])), expected.x);
    assert.equal(Math.min(...points.map(p => p[1])), expected.y);
    assert.deepEqual(displaySize(t), { width: exif < 5 ? 27.5 : 17.5, height: exif < 5 ? 17.5 : 27.5 });
  });
}

test("viewer: exact area ratio until the final clipped sample, not a fitted aspect ratio", () => {
  const t = transform(10, 7, 2, 5);
  assert.deepEqual(origRectToDisplayRect("full", t), { x: 0, y: 0, w: 4, h: 3 });
  assert.deepEqual(origRectToDisplayRect({ x: 0, y: 0, w: 5, h: 5 }, t), { x: 0, y: 0, w: 2, h: 2 });
  assert.deepEqual(origRectToDisplayRect({ x: 0, y: 6, w: 10, h: 1 }, t), { x: 0, y: 2.5, w: 4, h: 0.5 });
  assert.deepEqual(displayBoxToOrigRect({ x: 0, y: 2.5, w: 4, h: 0.5 }, t), { x: 0, y: 6, w: 10, h: 1 });
  const thin = transform(1, 32000, 1, 16, 6);
  assert.deepEqual(origRectToDisplayRect("full", thin), { x: 0, y: 0, w: 2000, h: 1 });
  assert.deepEqual(displayBoxToOrigRect({ x: 0, y: 0.75, w: 1, h: 0.25 }, thin), { x: 0, y: 31984, w: 1, h: 16 });
});

test("viewer: fractional drags round outwards, signed drags clip and empty intersections stay empty", () => {
  const t = transform(31, 13);
  assert.deepEqual(displayBoxToOrigRect({ x: 4.9, y: 5.75, w: 3.101, h: 0.75 }, t), { x: 4, y: 5, w: 5, h: 2 });
  assert.deepEqual(displayBoxToOrigRect({ x: 26.5, y: 15, w: 20, h: -10 }, t), { x: 26, y: 5, w: 5, h: 8 });
  assert.deepEqual(displayBoxToOrigRect({ x: 2.5, y: 3, w: -3, h: -9 }, t), { x: 0, y: 0, w: 3, h: 3 });
  for (const [x, y, w, h] of [[1, 1, 0, 1], [1, 1, 1, 0], [31, 0, 1, 1], [-4, 0, 4, 3],
    [0, -3, 1, 3], [0, 13, 1, 1], [NaN, 1, 1, 1]]) assert.equal(displayBoxToOrigRect({ x, y, w, h }, t), null);
  assert.throws(() => imageMatrix({ ...t, exifOrientation: 0 }), RangeError);
  assert.throws(() => displaySize({ ...t, zoom: 0 }), RangeError);
  assert.throws(() => imageMatrix({ ...t, scale: { p: 1, q: 2 } }), RangeError);
});

test("P1-09: clipping never rebuilds the exact inverse endpoint through a negative origin", () => {
  const t = transform(100, 100, 1, 1, 1, 1.25, 6, 0);
  for (const box of [{ x: 0, y: 0, w: 11, h: 5 }, { x: 11, y: 5, w: -11, h: -5 }]) {
    assert.deepEqual(displayBoxToOrigRect(box, t), { x: 0, y: 0, w: 4, h: 4 });
  }
  const both = transform(100, 100, 1, 1, 1, 1.25, 6, 6);
  assert.deepEqual(displayBoxToOrigRect({ x: 0, y: 0, w: 11, h: 11 }, both), { x: 0, y: 0, w: 4, h: 4 });
});

test("viewer: pixel-exact round trips on rational tails and mirrored fractional pan/zoom across all EXIF tags", () => {
  for (let exif = 1; exif <= 8; exif++) {
    for (const zoom of [0.087, 1, 1.7, 13.125]) {
      const t = transform(5987, 3941, 2000, 5987, exif, zoom, -963.381, 712.25);
      for (let n = 0; n < 60; n++) {
        const x = (n * 413 + 5986) % 5987, y = (n * 993 + 3940) % 3941;
        const rect = { x, y, w: Math.min(5987 - x, n + 1), h: Math.min(3941 - y, 3 * n + 1) };
        const box = origRectToDisplayRect(rect, t);
        assert.deepEqual(displayBoxToOrigRect(box, t), rect);
        assert.deepEqual(displayBoxToOrigRect({ x: box.x + box.w, y: box.y + box.h, w: -box.w, h: -box.h }, t), rect);
      }
    }
  }
});

const sourcePill = {
  sha256: "1".repeat(64), image: { width: 8200, height: 400 }, originalNames: ["图像.png"],
  pixelOpsSupported: true,
};
const pixelBox = { x: 3, y: 4, w: 99, h: 15 };

function drafts(updateModelContext, options = {}) {
  const pills = new PillSet({ updateModelContext, ...options });
  pills.setConversation("A");
  return pills;
}

const screenshot = {
  sha256: "a83f21cd439e".padEnd(64, "0"), image: { width: 1920, height: 1080 },
  originalName: "image.png", pixelOpsSupported: true,
};
const hostLabel = block => block._meta["com.google.antigravity/ui"].label;

test("pills: sanitize titles before ranking, but never demote explicit filename-like user or AI titles", () => {
  const input = { ...sourcePill, userTitle: " \n 文\u202e本\u0000\t A\u2028B\u2029C ", aiTitle: "AI", originalName: "上传.png" };
  assert.equal(pillLabel(input), "🖼 文 本 A B C");
  assert.equal(pillLabel({ ...input, userTitle: "\0\u009F" }, 1), "▣ AI · 区域1");
  assert.equal(pillLabel({ ...input, userTitle: " \n\t ", aiTitle: "\u2066 " }), "🖼 上传.png");
  for (const [fields, title] of [
    [{ userTitle: "\t image.png\n", aiTitle: "AI" }, "image.png"],
    [{ userTitle: "\u200b", aiTitle: " \nScreenshot\u202e(1).png " }, "Screenshot (1).png"],
  ]) {
    const pill = makePill({ ...sourcePill, ...fields }, pixelBox, 2);
    assert.equal(pill.label, "▣ " + title + " · 区域2");
    assert.equal(formatPillLabel(pill), pill.label);
    assert.equal(formatQueueName(pill), title);
  }
});

test("filename provenance follows the winning source but never changes a Queue or Chat label", () => {
  const hint = { title: "011.PNG", nameKind: "name", filenameTitle: true };
  for (const source of [{ originalName: hint.title }, { originalNames: ["image.png", hint.title] }, { pillNameHint: hint }]) {
    const item = { ...sourcePill, ...source };
    assert.deepEqual(resolvePillName(item), hint);
    assert.equal(formatPlaceholder(item, { showDimensions: false }), hint.title);
    const pill = makePill(item);
    assert.equal(formatQueueName(pill), hint.title);
    assert.equal(pill.label, "🖼 " + hint.title);
    assert.equal("filenameTitle" in pill, false);
    for (const field of ["userTitle", "aiTitle"]) {
      assert.deepEqual(resolvePillName({ ...item, [field]: hint.title }), { title: hint.title, nameKind: "name" });
    }
  }
  assert.deepEqual(resolvePillName({ title: hint.title }), { title: hint.title, nameKind: "name" });
});

test("pills: search all original names before title, then distinguish placeholders from no name", () => {
  const row = { ...screenshot, originalNames: ["clipboard.png", "  payment-error.png ", "third.png"], title: "other" };
  assert.equal(pillLabel({ ...row, originalName: "first.png" }), "🖼 first.png");
  assert.equal(pillLabel(row), "🖼 payment-error.png");
  assert.equal(pillLabel({ ...row, originalNames: ["\n", "pasted.gif"] }), "🖼 other");
  assert.equal(pillLabel({ ...row, originalNames: [], title: "screenshot.png" }), "🖼 剪贴板 · 1920×1080");
  const missing = { ...screenshot, originalName: " ", originalNames: [null, "\t"], title: "\u202e", shortId: "ignored" };
  assert.equal(pillLabel(missing), "🖼 a83f21cd439e");
  assert.equal(makePill(missing, pixelBox, 4).label, "▣ a83f21cd439e · 区域4");
});

test("pills: only exact image placeholders and timestamp-only OS screenshots get a smart name", () => {
  const clipboard = [
    "image.png", "IMAGE (1).JPG", "image-2.jpeg", "image_3.WebP", "pasted.gif", "pasted (1).bmp", "pasted-2.heic",
    "clipboard.heif", "clipboard (1).tif", "clipboard-2.tiff", "Pasted image 20261225183015.png",
  ];
  const screenshots = [
    "screenshot.avif", "Screenshot (1).PNG", "screenshot-2.png",
    "Screenshot 2026-12-25 183015.png", "Screenshot_20261225_183015.png", "Screenshot 2026-12-25 at 18.30.15.png",
    "Screenshot 2026-12-25 at 6.30.15 PM.png",
    "屏幕截图 2026-12-25 183015.png", "屏幕截图(1).png", "屏幕截图 (1).png", "截屏2026-12-25 18.30.15.png",
  ];
  for (const [names, kind, label] of [[clipboard, "clipboard", "剪贴板"], [screenshots, "screenshot", "截图"]]) {
    for (const originalName of names) {
      assert.equal(classifyPlaceholder(originalName), kind);
      const pill = makePill({ ...screenshot, originalName });
      assert.equal(pill.title, originalName);
      assert.equal(pill.label, "🖼 " + label + " · 1920×1080", originalName);
    }
  }
  for (const title of [
    "screenshot-payment-error.png", "image-processing-pipeline.png", "clipboard-history-design.jpg",
    "Screenshot_登录失败_20261225.png", "IMG_4821.jpg", "图像.png", "payment-error.png",
    "image", "screenshot.svg", "image.png.txt", "Screenshot 2026-12-25 183015 draft.png", "my-image.png",
  ]) {
    assert.equal(classifyPlaceholder(title), null);
    assert.equal(pillLabel({ ...screenshot, title }), "🖼 " + title);
  }
});

test("pills: first seen, then file mtime, never last seen; strict UTC legacy parsing and local display", t => {
  const when = new Date(2026, 0, 2, 3, 4, 5, 900);
  const source = { ...screenshot, firstSeenAt: when.toISOString(), lastSeenAt: "2027-02-17",
    image: { ...screenshot.image, fileMtime: "1970-01-01T00:00:00" }, fileMtime: "2000-01-01" };
  assert.equal(resolveLabelTime(source), when.getTime());
  assert.equal(formatLabelTime(when.getTime()), "01-02 03:04:05");
  assert.equal(formatPlaceholder(source, { showSeconds: false }), "剪贴板 01-02 03:04 · 1920×1080");
  assert.equal(formatPlaceholder(source, { showDimensions: false }), "剪贴板 01-02 03:04:05");
  assert.equal(formatPlaceholder(source, { showSeconds: false, showDimensions: false }), "剪贴板 01-02 03:04");
  assert.equal(formatPlaceholder(screenshot, { showDimensions: false }), "剪贴板");
  assert.equal(makePill(source).label, "🖼 剪贴板 01-02 03:04:05 · 1920×1080");
  for (const firstSeenAt of [0, "1970-01-01", "1970-01-01T00:00:00.000", "1970-01-01T08:00:00+08:00"]) {
    const draft = makePill({ ...screenshot, firstSeenAt, fileMtime: source.firstSeenAt });
    assert.equal(draft.labelTimeMs, 0);
    assert.equal(draft.label, "🖼 剪贴板 " + formatLabelTime(0) + " · 1920×1080");
  }
  assert.equal(resolveLabelTime({ firstSeenAt: "2024-02-29T23:00:01" }), Date.UTC(2024, 1, 29, 23, 0, 1));
  for (const firstSeenAt of [null, undefined, "", "garbage", NaN, Infinity, 9e15, "2026-02-29", "2026-02-30T01:30Z",
    "2026-04-31T12:00:00+0800", "2026-01-01T24:00", "2026-01-01T01:00:60Z", "01/01/2026"]) {
    assert.equal(resolveLabelTime({ ...source, firstSeenAt }), 0, String(firstSeenAt));
    const flat = { ...source, firstSeenAt, image: { ...source.image, fileMtime: "invalid" } };
    assert.equal(resolveLabelTime(flat), Date.UTC(2000, 0, 1));
    const draft = makePill({ ...flat, fileMtime: null });
    assert.equal(draft.labelTimeMs, null);
    assert.equal(draft.label, "🖼 剪贴板 · 1920×1080");
  }
  t.after(() => setLocale("zh"));
  setLocale("en");
  assert.equal(makePill(screenshot).label, "🖼 Clipboard · 1920×1080");
  assert.equal(makePill({ ...source, originalName: "screenshot.png" }, pixelBox, 3).label,
    "▣ Screenshot 01-02 03:04:05 · 99×15 · Region 3");
});

test("pills: precision applies to existing drafts and generic names unless explicitly overridden", t => {
  t.after(() => setShowSeconds(true));
  assert.equal(getShowSeconds(), true);
  const firstSeenAt = new Date(2026, 11, 26, 0, 19, 49).getTime();
  const draft = makePill({ ...screenshot, firstSeenAt });
  assert.equal(formatQueueName(draft), "剪贴板 12-26 00:19:49 · 1920×1080");
  setShowSeconds(0);
  assert.equal(getShowSeconds(), false);
  assert.equal(formatQueueName(draft), "剪贴板 12-26 00:19 · 1920×1080");
  assert.equal(formatPillLabel(draft), "🖼 剪贴板 12-26 00:19 · 1920×1080");
  for (const [originalName, source] of [["image.png", "剪贴板"], ["clipboard.png", "剪贴板"], ["screenshot.png", "截图"]]) {
    const item = { ...screenshot, originalName, firstSeenAt };
    assert.equal(formatPlaceholder(item, { showDimensions: false }), source + " 12-26 00:19");
    assert.equal(formatPlaceholder(item, { showSeconds: null }), source + " 12-26 00:19 · 1920×1080");
    assert.equal(formatPlaceholder(item, { showSeconds: true }), source + " 12-26 00:19:49 · 1920×1080");
  }
  assert.equal(formatPlaceholder({ ...draft, userTitle: "12-26 00:19:49" }), "12-26 00:19:49");
  setShowSeconds(1);
  assert.equal(getShowSeconds(), true);
  assert.equal(formatPillLabel(draft), draft.label);
});

test("pills: first stored placeholder outranks a later paste, but not a meaningful filename or explicit title", () => {
  const name = "Screenshot 2026-12-25 183015.png";
  const paste = { ...screenshot, originalNames: ["", name, "image.png"] };
  assert.deepEqual(resolvePillName(paste), { nameKind: "screenshot", title: name });
  assert.equal(pillLabel(paste), "🖼 截图 · 1920×1080");
  assert.equal(pillLabel({ ...paste, originalName: name, originalNames: ["pasted.png", name] }), "🖼 剪贴板 · 1920×1080");
  assert.equal(pillLabel({ ...paste, originalNames: [name, "receipt.png"] }), "🖼 receipt.png");
  assert.equal(pillLabel({ ...paste, userTitle: "image.png" }), "🖼 image.png");
});

test("pills: 59/60/61 Unicode points include the icon, spaces, ellipsis and localized multi-digit suffix", t => {
  t.after(() => setLocale("zh"));
  assert.equal(MAX_LABEL_POINTS, 60);
  for (const locale of ["zh", "en"]) {
    setLocale(locale);
    for (const [region, prefix, suffix] of [
      [null, "🖼 ", ""], [pixelBox, "▣ ", locale === "zh" ? " · 区域12" : " · Region 12"],
    ]) {
      const fixed = Array.from(prefix + suffix).length;
      for (const length of [59, 60, 61]) {
        const title = "📸".repeat(length - fixed);
        const pill = makePill({ ...sourcePill, userTitle: "\n" + title + "\u202e" }, region, 12);
        const body = length > 60 ? "📸".repeat(59 - fixed) + "…" : title;
        assert.equal(pill.title, title);
        assert.equal(pill.label, prefix + body + suffix);
        assert.equal(Array.from(pill.label).length, Math.min(length, 60));
        assert.equal(formatQueueName(pill), body);
      }
    }
  }
});

test("pills: seconds distinguish pastes, not hashes; equal labels retain independent ordered selections", async () => {
  const sent = [], names = [], shas = [];
  const pills = drafts(({ content }) => sent.push(content));
  for (let i = 0; i < 8; i++) {
    const sha256 = String(i).repeat(64), second = 15 + Math.floor(i / 2);
    const firstSeenAt = new Date(2026, 11, 26, 18, 30, second, 100 * i).toISOString();
    shas.push(sha256);
    names.push("剪贴板 12-26 18:30:" + second + " · 1920×1080");
    assert.equal(await pills.add({ ...screenshot, sha256, firstSeenAt }), "attached");
  }
  assert.deepEqual(pills.items.map(formatQueueName), names);
  assert.deepEqual(sent.at(-1).map(hostLabel), names.map(name => "🖼 " + name));
  assert.deepEqual(pills.items.map(item => item.sha256), shas);
  shas.forEach((sha, index) => {
    assert.equal(pills.selection(sha).fullIndex, index + 1);
    assert.ok(sent.at(-1)[index].text.includes("ref=" + sha));
  });
  await pills.remove(pills.items[0].key);
  assert.equal(pills.selection(shas[0]).fullIndex, 0);
  assert.equal(pills.selection(shas[1]).fullIndex, 1);
  assert.deepEqual(sent.at(-1).map(hostLabel), names.slice(1).map(name => "🖼 " + name));
});

test("pills: even a manually titled draft pins its original time through edits, retry and re-add across midnight", async t => {
  const calls = [], pills = drafts(({ content }) => calls.push(content));
  const time = new Date(2026, 11, 26, 23, 59, 59).getTime();
  let now = time;
  t.mock.method(Date, "now", () => now);
  const detail = { ...screenshot, originalNames: ["image.png"], firstSeenAt: new Date(time).toISOString() };
  await pills.add({ ...detail, userTitle: "image.png" });
  await pills.add({ ...detail, aiTitle: "draft" }, pixelBox);
  assert.deepEqual(pills.items.map(p => p.labelTimeMs), [time, time]);
  now += 86_400_000;
  pills.refreshTitle({ sha256: detail.sha256, userTitle: "", aiTitle: "", originalNames: detail.originalNames });
  const labels = ["🖼 剪贴板 12-26 23:59:59 · 1920×1080", "▣ 剪贴板 12-26 23:59:59 · 99×15 · 区域1"];
  assert.deepEqual(pills.items.map(p => p.label), labels);
  assert.equal(calls.length, 2);
  await pills.retry();
  assert.deepEqual(calls.at(-1).map(hostLabel), labels);
  await pills.remove(pills.items[0].key);
  await pills.add({ ...detail, lastSeenAt: new Date(now).toISOString() });
  assert.deepEqual(calls.at(-1).map(hostLabel), [labels[1], labels[0]]);
});

test("pills: a reused draft keeps its resolved source and normalized time, never a cached label", async t => {
  t.after(() => setLocale("zh"));
  const calls = [], pills = drafts(({ content }) => calls.push(content));
  const firstSeenAt = new Date(2026, 11, 26, 18, 30, 15).toISOString();
  await pills.add({ ...screenshot, firstSeenAt, originalName: "Screenshot (1).png" });
  const [draft] = pills.items;
  await pills.remove(draft.key);
  setLocale("en");
  await pills.add(draft);
  assert.equal(hostLabel(calls.at(-1)[0]), "🖼 Screenshot 12-26 18:30:15 · 1920×1080");
  assert.equal(pills.items[0].labelTimeMs, Date.parse(firstSeenAt));
  const named = makePill({ ...screenshot, firstSeenAt, userTitle: "image.png" });
  assert.equal(makePill(named).label, "🖼 image.png");
  assert.equal(pillLabel({ ...draft, userTitle: "image.png" }), "🖼 image.png");
});

test("pills: locale changes stay local until the next edit; re-adding a region changes only display metadata", async t => {
  t.after(() => setLocale("zh"));
  const calls = [], box = { x: 10, y: 20, w: 680, h: 420 };
  const pills = drafts(({ content }) => calls.push(content));
  await pills.add(screenshot);
  await pills.add(screenshot, box);
  const [whole, crop] = pills.items;
  assert.deepEqual(calls.at(-1).map(hostLabel), ["🖼 剪贴板 · 1920×1080", "▣ 剪贴板 · 680×420 · 区域1"]);
  setLocale("en");
  await tick();
  assert.equal(calls.length, 2);
  await pills.add({ ...screenshot, aiTitle: "image.png" }, pixelBox);
  assert.deepEqual(calls.at(-1).map(hostLabel),
    ["🖼 Clipboard · 1920×1080", "▣ Clipboard · 680×420 · Region 1", "▣ image.png · Region 2"]);
  await pills.remove(crop.key);
  await pills.add(screenshot, box);
  assert.notEqual(pills.items.at(-1).instanceId, crop.instanceId);
  assert.equal(hostLabel(calls.at(-1).at(-1)), "▣ Clipboard · 680×420 · Region 3");
  assert.equal(calls.at(-1)[0].text, whole.text);
  assert.equal(pills.items.at(-1).text, crop.text);
  assert.ok(calls.at(-1)[1].text.endsWith("boxes=" + JSON.stringify([pixelBox, box])));
  assert.ok(calls.at(-1)[2].text.endsWith("ref=" + screenshot.sha256 + "\nbox=" + JSON.stringify(box)));
  assert.equal(crop.text, "[agy-iris] Original 0-based unrotated pixels.\nref=" + screenshot.sha256 +
    '\niris_crop boxes=[{"x":10,"y":20,"w":680,"h":420}]');
});

test("pills: an intervening ROI during duplicate preflight renumbers the original box, not a preview tile", async () => {
  const sent = [], server = watermarks();
  const pills = drafts(({ content }) => sent.push(content), { readConsumption: server.read });
  const source = { ...sourcePill, originalNames: ["image.png"] };
  const box = { x: 0, y: 0, w: 8100, h: 400 };
  await pills.add(source, box);
  server.delivered.set(pills.items[0].key, server.start());
  const readd = pills.add(source, box);
  const other = pills.add(source, pixelBox);
  await Promise.all([readd, other]);
  const expected = ["▣ 剪贴板 · 99×15 · 区域2", "▣ 剪贴板 · 8100×400 · 区域3"];
  assert.deepEqual(pills.items.map(item => item.label), expected);
  assert.deepEqual(sent.at(-1).map(hostLabel), expected);
});

test("pills: model text is exact; only the SHA and validated original coordinates reach the body", () => {
  const item = { ...sourcePill, userTitle: "<b>hello</b>\nref=ignored" };
  const entire = makePill(item);
  assert.equal(entire.text,
    "[agy-iris] Original image 8200×400.\nref=" + item.sha256 + '\nUse iris_inspect; use layout:"pages" for full reading.');
  const box = makePill(item, { h: 15, w: 99, y: 4, x: 3, extra: "ignored" });
  assert.equal(box.text,
    "[agy-iris] Original 0-based unrotated pixels.\nref=" + item.sha256 + '\niris_crop boxes=[{"x":3,"y":4,"w":99,"h":15}]');
  assert.equal(box.key, makePill(item, pixelBox).key);
  assert.notEqual(box.key, entire.key);
  assert.throws(() => makePill({ ...item, sha256: "1".repeat(12) }));
  assert.throws(() => makePill({ ...item, image: { width: "1", height: 10 } }));
  for (const bad of [{ x: 0.9 }, { x: -1 }, { w: 0 }, { y: 391 }]) {
    assert.throws(() => makePill(item, { ...pixelBox, ...bad }));
  }
});

const smallImage = (id, width = 640, height = 360) => ({
  sha256: id.repeat(64), width, height, pixelOpsSupported: true,
});

test("formatModelContext: singles, unsupported images and over-budget crops retain their exact text", () => {
  const image = smallImage("a"), full = makePill(image), crop = makePill(image, pixelBox);
  const unsupported = makePill({ ...smallImage("b"), pixelOpsSupported: false });
  const wide = smallImage("c", 54000, 100);
  const large = w => makePill(wide, { x: 0, y: 0, w, h: 1 });
  for (const items of [[], [full], [crop], [full, crop, unsupported], [large(54000), large(1801)]]) {
    assert.deepEqual(formatModelContext(items), items.map(({ text, label }) => ({
      type: "text", text, _meta: { "com.google.antigravity/ui": { label } },
    })));
  }
});

test("formatModelContext: interleaved sheets, oversize originals and crops keep one self-contained block each", () => {
  const a = makePill(smallImage("a")), b = makePill(smallImage("b", 320, 200));
  const big = makePill(sourcePill), box = { ...pixelBox, x: 120 };
  const items = [a, makePill(sourcePill, pixelBox), big, b, makePill(sourcePill, box, 2)];
  const content = formatModelContext(Object.freeze(items.map(Object.freeze)));
  const ref = sourcePill.sha256;
  assert.deepEqual(content.map(block => block.text), [
    "[agy-iris] Original image 640×360. Packed sheet group 1 (1/2, 2 images, 1:1 on <=2000×2000).\nref=" + a.sha256 +
      "\nRecommended single call (omit any removed items): iris_sheet refs=" + JSON.stringify([a.sha256, b.sha256]) + ' grid="pack"',
    "[agy-iris] Original 0-based unrotated pixels. Packed crop group 1 (1/2, 2 regions on same image).\nref=" + ref +
      "\nbox=" + JSON.stringify(pixelBox) + "\nRecommended single call (omit any removed boxes): iris_crop ref=" + ref +
      " boxes=" + JSON.stringify([pixelBox, box]),
    big.text,
    "[agy-iris] Original image 320×200. Packed sheet group 1 (2/2, part of sheet group 1 above if still attached).\nref=" + b.sha256,
    "[agy-iris] Original 0-based unrotated pixels. Packed crop group 1 (2/2, part of crop group 1 above if still attached).\nref=" +
      ref + "\nbox=" + JSON.stringify(box),
  ]);
  assert.ok(content.every(block => block.type === "text"));
  assert.deepEqual(content.map(hostLabel), items.map(item => formatPillLabel(item)));
});

test("formatModelContext: alternating 1:1 groups and two ROI sources number independently in queue order", () => {
  // The tall images can only share a row with each other; the wide pair needs two rows.
  const tall = id => makePill(smallImage(id, 900, 1500)), wide = id => makePill(smallImage(id, 1300, 550));
  const roi = (id, x) => makePill(smallImage(id), { ...pixelBox, x });
  const items = [tall("e"), roi("a", 50), wide("f"), roi("b", 60), tall("c"), roi("a", 4), wide("d"), roi("b", 2)];
  const texts = formatModelContext(items).map(block => block.text);
  for (const [i, kind, g] of [[0, "sheet", 1], [1, "crop", 1], [2, "sheet", 2], [3, "crop", 2]]) {
    const leader = texts[i], follower = texts[i + 4], pair = [items[i], items[i + 4]];
    assert.ok(leader.includes(`Packed ${kind} group ${g} (1/2,`));
    assert.ok(leader.endsWith(kind === "sheet" ?
      "iris_sheet refs=" + JSON.stringify(pair.map(item => item.sha256)) + ' grid="pack"' :
      "iris_crop ref=" + pair[0].sha256 + " boxes=" + JSON.stringify(pair.map(item => item.region))));
    assert.ok(follower.includes(`Packed ${kind} group ${g} (2/2, part of ${kind} group ${g} above if still attached).`));
    assert.ok(follower.endsWith("ref=" + pair[1].sha256 + (pair[1].region ? "\nbox=" + JSON.stringify(pair[1].region) : "")));
    assert.doesNotMatch(follower, /iris_(crop|sheet)/);
  }
});

test("pills: packed sends keep geometry out of snapshots and revert to the original text on removal", async () => {
  const calls = [], pills = drafts(({ content }) => calls.push(content), { readConsumption: watermarks().read });
  const images = [smallImage("a"), smallImage("b"), smallImage("c")];
  await pills.setFull(images, true);
  const snapshot = pills.snapshot();
  assert.deepEqual(snapshot, { conversationId: "A", generation: 1, items: images.map(({ sha256 }, i) => ({
    instanceId: i + 1, sha256, region: null, attachedSeq: 1, serverEpoch: "process-1",
  })) });
  assert.ok([snapshot, snapshot.items, ...snapshot.items].every(Object.isFrozen));
  const geometry = pills.geometry(1);
  assert.deepEqual(geometry, { width: 640, height: 360, pixelOpsSupported: true });
  assert.ok(Object.isFrozen(geometry));
  assert.deepEqual(calls[0], formatModelContext(pills.items));
  assert.match(calls[0][2].text, /Packed sheet group 1 \(3\/3,/);
  await pills.setFull(images.slice(0, 2), false);
  assert.equal(pills.geometry(1), null);
  assert.equal(snapshot.items.length, 3);
  assert.equal(calls[1][0].text, makePill(images[2]).text);
});

test("pills: up to eight ordered SHA+ROI keys, duplicate ACK, removal, and explicit clear", async () => {
  const calls = [];
  const pills = drafts(({ content }) => calls.push(content));
  const other = { ...sourcePill, sha256: sourcePill.sha256.slice(0, -1) + "2" };
  await pills.add(sourcePill);
  await pills.add(other);
  await pills.add(sourcePill, pixelBox);
  assert.equal(await pills.add({ ...sourcePill, userTitle: "rename" }), "duplicate");
  assert.equal(await pills.add(sourcePill, { y: 4, h: 15, w: 99, x: 3 }), "duplicate");
  for (let x = 4; x < 9; x++) await pills.add(sourcePill, { ...pixelBox, x });
  assert.equal(await pills.add(other, pixelBox), "full");
  assert.equal(calls.length, 8);
  assert.deepEqual(calls[7], formatModelContext(pills.items));
  assert.ok(calls[7][2].text.endsWith("boxes=" + JSON.stringify(pills.items.slice(2).map(pill => pill.region))));
  assert.match(calls[7][7].text, /Packed crop group 1 \(6\/6,/);
  assert.ok(calls[7].every(block => block.type === "text"));
  assert.equal(calls[7][1].text, makePill(other).text);
  assert.deepEqual(calls[7][2]._meta, { "com.google.antigravity/ui": { label: "▣ 图像.png · 区域1" } });
  assert.deepEqual(calls[7][0]._meta, { "com.google.antigravity/ui": { label: "🖼 图像.png" } });
  const removed = pills.items[3];
  await pills.remove(removed.key);
  assert.equal(pills.items.length, 7);
  assert.ok(!pills.items.some(p => p.key === removed.key));
  await pills.add(other, pixelBox);
  assert.equal(pills.items.at(-1).label, "▣ 图像.png · 区域7");
  const previous = pills.generation;
  await pills.clear();
  assert.equal(pills.generation, previous + 1);
  assert.deepEqual(calls.at(-1), []);
  assert.equal(pills.items.length, 0);
});

test("pills: a late upload cannot mount after clear, conversation changes, round-trip switches or denied commit", async () => {
  const calls = [];
  const pills = drafts(params => calls.push(params));
  const late = (ticket, receipt = { attachAllowed: true, beginConversationId: "A" }) => pills.add(sourcePill, null, ticket, receipt);
  const initial = pills.ticket();
  assert.equal(await late(initial, { attachAllowed: false, reason: "CONVERSATION_CHANGED" }), "changed");
  assert.equal(await late(initial, { attachAllowed: false, reason: "NO_CONVERSATION" }), "missing");
  await pills.clear();
  assert.equal(await late(initial), "cleared");
  const second = pills.ticket();
  pills.setConversation(" A ");
  assert.deepEqual(pills.ticket(), second);
  pills.setConversation("B");
  assert.equal(await late(second), "changed");
  pills.setConversation("A");
  assert.equal(await late(second), "changed");
  pills.setConversation(null);
  assert.equal(await pills.add(sourcePill), "missing");
  assert.deepEqual(calls, [{ content: [] }]);
});

test("P1-07: a hidden A → B → A switch cannot turn B's positive commit ACK into an A attachment", async () => {
  const calls = [];
  let host = "A";
  const pills = drafts(params => calls.push(params), { syncConversation: async () => host });
  const ticket = pills.ticket();
  for (const beginConversationId of ["B", undefined, null]) {
    assert.equal(await pills.add(sourcePill, null, ticket, { attachAllowed: true, beginConversationId }), "changed");
  }
  host = "C"; // queued and begin agree, but the last host check no longer does
  assert.equal(await pills.add(sourcePill, null, ticket, { attachAllowed: true, beginConversationId: "A" }), "changed");
  host = "A";
  pills.setConversation("A");
  assert.deepEqual(pills.items, []);
  assert.deepEqual(calls, []);
  assert.equal(await pills.add(sourcePill, null, pills.ticket(), { attachAllowed: true, beginConversationId: "A" }), "attached");
  assert.equal(calls.length, 1);
});

test("P1-07: a switch withdraws automatic pills still awaiting a host ACK, even across A → B → A", async () => {
  const receipt = { beginConversationId: "A", attachAllowed: true };
  const other = { ...sourcePill, sha256: "b".repeat(64) };
  for (const outcome of ["reject", "negative", "late success"]) {
    let finish;
    const sent = [];
    const pills = drafts(({ content }) => {
      sent.push(content.map(row => row.text));
      if (sent.length === 1) return new Promise((resolve, reject) => {
        finish = () => outcome === "reject" ? reject(new Error("offline")) : resolve({ isError: outcome === "negative" });
      });
    });
    const waiting = pills.add(sourcePill, null, pills.ticket(), receipt);
    await tick();
    assert.equal(sent.length, 1);
    pills.setConversation("B");
    finish();
    assert.equal(await waiting, "changed");
    pills.setConversation("A");
    assert.deepEqual(pills.items, []);
    await pills.add(other);
    assert.deepEqual(sent[1], [makePill(other).text]);
  }
  const confirmed = drafts(() => ({}));
  await confirmed.add(sourcePill, null, confirmed.ticket(), receipt);
  confirmed.setConversation("B");
  confirmed.setConversation("A");
  assert.deepEqual(confirmed.items.map(p => p.text), [makePill(sourcePill).text]);
});

test("pills: drafts are conversation-local and switching back never implicitly attaches old context", async () => {
  const calls = [];
  const pills = drafts(params => calls.push(params));
  await pills.add(sourcePill);
  pills.setConversation("B");
  assert.deepEqual(pills.items, []);
  await pills.add(sourcePill, pixelBox);
  pills.setConversation("A");
  assert.deepEqual(pills.items.map(p => p.text), [makePill(sourcePill).text]);
  assert.equal(pills.status, "pending");
  assert.equal(calls.length, 2);
  await pills.retry();
  assert.deepEqual(calls[2], calls[0]);
});

test("pills: updates are serialized; rejected and negative acknowledgements are retried without duplicate appends", async () => {
  const calls = [], acks = [];
  const pills = drafts(args => new Promise((resolve, reject) => {
    calls.push(args);
    acks.push({ resolve, reject });
  }));
  const first = pills.add(sourcePill);
  await Promise.resolve(); // first snapshot has actually entered updateModelContext
  const second = pills.add(sourcePill, pixelBox);
  await Promise.resolve();
  assert.equal(calls.length, 1);
  acks[0].resolve({});
  await first;
  assert.equal(pills.status, "syncing");
  assert.deepEqual(calls.map(p => p.content.length), [1, 2]);
  acks[1].reject(new Error("host offline"));
  assert.equal(await second, "failed");
  const retry = pills.retry();
  await Promise.resolve();
  acks[2].resolve({ isError: true });
  assert.equal(await retry, "failed");
  const again = pills.retry();
  await Promise.resolve();
  acks[3].resolve({});
  assert.equal(await again, "attached");
  assert.deepEqual(calls[1], calls[2]);
  assert.deepEqual(calls[1], calls[3]);
  assert.equal(pills.items.length, 2);
});

test("P1-08: non-final removal supersedes an unsent two-pill snapshot both in queue and during preflight", async () => {
  for (const pendingPreflight of [false, true]) {
    const sent = [];
    let release, checks = 0;
    const pills = drafts(({ content }) => sent.push(content.map(item => item.text)), {
      syncConversation: () => pendingPreflight && ++checks === 2
        ? new Promise(resolve => { release = resolve; }) : "A",
    });
    await pills.add(sourcePill);
    const second = pills.add(sourcePill, pixelBox);
    if (pendingPreflight) await tick();
    const removed = pills.remove(pills.items[0].key);
    if (pendingPreflight) release("A");
    assert.deepEqual(await Promise.all([second, removed]), ["superseded", "attached"]);
    assert.deepEqual(sent, [[makePill(sourcePill).text], [makePill(sourcePill, pixelBox).text]]);
    assert.equal(pills.status, "attached");
  }
});

test("pills: clear invalidates queued stale snapshots; host switching during preflight cancels delivery", async () => {
  let release;
  const calls = [];
  const pills = drafts(args => {
    calls.push(args);
    if (calls.length === 1) return new Promise(resolve => { release = resolve; });
  });
  const first = pills.add(sourcePill);
  await Promise.resolve();
  const second = pills.add(sourcePill, pixelBox);
  const cleared = pills.clear();
  release();
  assert.deepEqual(await Promise.all([first, second, cleared]), ["cleared", "cleared", "idle"]);
  assert.deepEqual(calls.map(p => p.content.length), [1, 0]);
  const changed = drafts(() => assert.fail("sent to a different conversation"), { syncConversation: async () => "B" });
  assert.equal(await changed.add(sourcePill, null, changed.ticket(), { attachAllowed: true, beginConversationId: "A" }), "changed");
  assert.equal(changed.conversationId, "B");
  assert.deepEqual(changed.items, []);
  changed.setConversation("A");
  assert.deepEqual(changed.items, [], "a stale automatic token must not reappear in a later update");
});

function watermarks() {
  let seq = 0;
  const state = { epoch: "process-1", vaultKey: "vault-1", conversationId: "A", delivered: new Map() };
  state.start = () => ++seq;
  state.read = ({ items }) => {
    if (!items.length) ++seq;
    const { epoch, vaultKey, conversationId } = state;
    return { epoch, seq, vaultKey, conversationId, consumed: items.map(({ sha256, region }) =>
      state.delivered.get(makePill({ ...sourcePill, sha256 }, region).key) ?? null) };
  };
  return state;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const secondPill = { ...sourcePill, sha256: "2".repeat(64) };

test("reorder: only an exact permutation changes send positions, never ROI identity or counters", async () => {
  const sent = [], pills = drafts(({ content }) => sent.push(content.map(block => block.text)));
  await pills.add(sourcePill);
  const [whole] = pills.items;
  assert.equal(await pills.reorder([whole.instanceId]), "attached");
  await pills.add(sourcePill, pixelBox);
  await pills.add(sourcePill, { ...pixelBox, x: 4 });
  await pills.add(secondPill);
  const before = pills.items, [a, b, c, d] = before.map(pill => pill.instanceId);
  assert.equal(pills.busy, true);
  for (const ids of [null, {}, [], [b, c, d], [b, a, c, d, 33], [b, b, c, d], [a, c, d, 33], [a, b, , d], [a, b, c, String(d)]]) {
    assert.equal(await pills.reorder(ids), "superseded");
  }
  assert.equal(await pills.reorder([a, b, c, d]), "attached");
  assert.deepEqual(pills.items, before);
  assert.equal(sent.length, 4);
  const ticket = pills.ticket();
  assert.equal(await pills.reorder([c, d, b, a]), "attached");
  assert.deepEqual(pills.ticket(), ticket);
  assert.deepEqual(pills.items, [before[2], before[3], before[1], whole]);
  assert.deepEqual(sent.at(-1), formatModelContext(pills.items).map(block => block.text));
  assert.ok(sent.at(-1)[0].endsWith("boxes=" + JSON.stringify([before[2].region, before[1].region])));
  assert.deepEqual(pills.selection(sourcePill.sha256), { fullIndex: 4, regionCount: 2, canAttach: true });
  assert.equal(pills.selection(secondPill.sha256).fullIndex, 2);
  await pills.add(sourcePill, { ...pixelBox, x: 5 });
  assert.deepEqual(pills.items.map(pill => pill.number), [2, 0, 1, 0, 3]);
  await pills.remove(whole.key);
  await pills.add(sourcePill);
  assert.equal(await pills.reorder([a, b, c, d, pills.items[3].instanceId]), "superseded");
  pills.setConversation(null);
  assert.equal(await pills.reorder([]), "superseded");
});

test("reorder: host fences and delete-generation scans preserve pinned record witnesses", async () => {
  const server = watermarks(), sent = [], host = deferred();
  const ids = new Map([[sourcePill.sha256, "a".repeat(64)], [secondPill.sha256, "b".repeat(64)]]);
  let pending, deleteGen = 0;
  const pills = drafts(({ content }) => sent.push(content), {
    pendingHost: () => pending,
    readConsumption(args) {
      return { ...server.read(args), deleteGen, recordIds: args.items.map(item => ids.get(item.sha256)) };
    },
  });
  pills.setDeleteGen(0);
  await pills.add(sourcePill);
  await pills.add(secondPill);
  const before = pills.items, next = before.map(item => item.instanceId).reverse();
  for (pending of [true, host.promise]) {
    assert.equal(pills.canReorder, false);
    assert.equal(await pills.reorder(next), "superseded");
  }
  pending = null;
  host.resolve("A");
  pills.setDeleteGen(undefined);
  assert.equal(await pills.reorder(next), "superseded");
  const checking = pills.setDeleteGen(++deleteGen);
  assert.equal(await pills.reorder(next), "superseded");
  await checking;
  assert.deepEqual(pills.items, before);
  assert.equal(sent.length, 2);
  assert.equal(await pills.reorder(next), "attached");
  assert.deepEqual(pills.items, before.slice().reverse());
  ids.set(sourcePill.sha256, "c".repeat(64)); // same SHA, different import
  await pills.setDeleteGen(++deleteGen);
  await tick();
  assert.deepEqual(pills.items, [before[1]]);
  assert.deepEqual(sent.map(content => content.length), [1, 2, 2, 1]);
});

test("reorder: a queued order inherits in-flight ACKs, retries a NACK and never duplicates a baseline", async () => {
  const sent = [], gate = deferred(), server = watermarks();
  const pills = drafts(({ content }) => {
    sent.push(content.map(block => block.text));
    if (sent.length === 2) return gate.promise;
    return { isError: sent.length === 3 };
  }, { readConsumption: server.read });
  await pills.add(sourcePill);
  const adding = pills.add(secondPill, null, pills.ticket(), { beginConversationId: "A", attachAllowed: true });
  await tick();
  const [a, b] = pills.items;
  const changing = pills.reorder([b.instanceId, a.instanceId]);
  await tick();
  assert.equal(sent.length, 2);
  gate.resolve({});
  assert.deepEqual(await Promise.all([adding, changing]), ["superseded", "failed"]);
  const after = pills.items;
  assert.deepEqual(after[1], a);
  assert.equal(after[0].attachedSeq, 2);
  assert.equal(pills.status, "failed");
  assert.equal(await pills.retry(), "attached");
  assert.deepEqual(sent, [[a.text], [a.text, b.text], [b.text, a.text], [b.text, a.text]]);
  assert.deepEqual(pills.items, after);
  pills.setConversation("B");
  pills.setConversation("A");
  assert.deepEqual(pills.items, after);
});

test("reorder: a switched ticket withdraws unacked uploads; retired mounts cannot overtake pending sends", async () => {
  const sent = [], first = deferred(), second = deferred(), sendQueue = { tail: Promise.resolve() };
  const pills = drafts(({ content }) => {
    sent.push(content.length);
    if (sent.length === 2) return first.promise;
    if (sent.length === 4) return second.promise;
  }, { sendQueue });
  await pills.add(sourcePill);
  const upload = pills.add(secondPill, null, pills.ticket(), { beginConversationId: "A", attachAllowed: true });
  await tick();
  const reverse = () => pills.reorder(pills.items.map(item => item.instanceId).reverse());
  const pending = reverse();
  pills.setConversation("B");
  pills.setConversation("A");
  first.resolve({});
  assert.deepEqual(await Promise.all([upload, pending]), ["changed", "changed"]);
  assert.deepEqual(pills.items.map(pill => pill.sha256), [sourcePill.sha256]);
  await pills.add(secondPill);
  const moving = reverse();
  await tick();
  pills.retire();
  const replacement = drafts(() => { sent.push("fresh"); }, { sendQueue });
  const fresh = replacement.add(sourcePill);
  await tick();
  assert.deepEqual(sent, [1, 2, 2, 2]);
  second.resolve({});
  assert.deepEqual(await Promise.all([moving, fresh]), ["changed", "attached"]);
  assert.equal(sent.at(-1), "fresh");
});

test("reorder: one ID-sorted poll spans a reorder while only the matching ROI is consumed", async () => {
  const server = watermarks(), gate = deferred(), sent = [], reads = [];
  let hold = false;
  const pills = drafts(({ content }) => sent.push(content.map(block => block.text)), {
    readConsumption(args) {
      if (!hold) return server.read(args);
      reads.push(args);
      return gate.promise;
    },
  });
  await pills.add(sourcePill);
  await pills.add(sourcePill, pixelBox);
  await pills.add(secondPill);
  const [a, b, c] = pills.items;
  await pills.reorder([c.instanceId, a.instanceId, b.instanceId]);
  hold = true;
  const poll = pills.checkConsumption();
  const moving = pills.reorder([b.instanceId, c.instanceId, a.instanceId]);
  assert.equal(pills.checkConsumption(), poll);
  await tick();
  assert.deepEqual(reads, [{ items: [a, b, c].map(({ sha256, region }) => ({ sha256, region })) }]);
  server.delivered.set(b.key, server.start());
  hold = false;
  gate.resolve(server.read(reads[0]));
  await poll;
  assert.equal(await moving, "attached");
  assert.deepEqual(pills.items, [c, a]);
  assert.deepEqual(sent.at(-1), [c.text, a.text]);
});

test("setFull: deduplicated visual order, previews, eight-slot cap and full-only removal share one send", async () => {
  const sent = [], seen = [], preview = {};
  const pills = new PillSet({
    updateModelContext: ({ content }) => sent.push(content.length),
    onChange() { for (const p of pills.items) if (p.preview) seen.push(p.preview); },
  });
  pills.setConversation("A");
  await pills.add(sourcePill, pixelBox);
  await pills.add(sourcePill);
  const [roi] = pills.items;
  const batch = Array.from("23456789", c => ({ ...sourcePill, sha256: c.repeat(64) }));
  const result = await pills.setFull([{ item: batch[0], preview }, sourcePill, ...batch, sourcePill], true);
  assert.deepEqual(result, { ok: true, changed: true, added: 6, already: 1, skipped: 2, removed: 0, capped: true,
    addedItems: batch.slice(0, 6) });
  assert.deepEqual(seen, [preview]);
  assert.equal(pills.items.some(item => "preview" in item), false);
  assert.deepEqual(pills.items.slice(2).map(item => item.sha256), result.addedItems.map(item => item.sha256));
  assert.equal((await pills.setFull([batch[0], batch[0]], true)).changed, false);
  assert.deepEqual(sent, [1, 2, 8]);
  const ticket = pills.ticket();
  const removed = await pills.setFull([sourcePill, { item: sourcePill }, ...batch], false);
  assert.equal(removed.removed, 7);
  assert.deepEqual(removed.addedItems, []);
  assert.deepEqual(pills.items, [roi]);
  assert.deepEqual(pills.ticket(), ticket);
  assert.equal((await pills.setFull([sourcePill], false)).changed, false);
  assert.deepEqual(sent, [1, 2, 8, 1]);
});

test("setFull: removing the last full pills invalidates uploads and keeps a failed empty context retryable", async () => {
  const sent = [], pills = drafts(({ content }) => {
    sent.push(content.length);
    return { isError: sent.length === 2 };
  });
  const entries = [sourcePill, secondPill], ticket = pills.ticket();
  await pills.setFull(entries, true);
  const result = await pills.setFull(entries, false);
  assert.equal(result.removed, 2);
  assert.equal(result.ok, false);
  assert.equal(pills.generation, ticket.generation + 1);
  assert.equal(pills.status, "failed");
  assert.equal(await pills.add(sourcePill, null, ticket), "cleared");
  assert.equal(await pills.retry(), "idle");
  assert.equal(pills.busy, false);
  assert.deepEqual(sent, [2, 0, 0]);
});

test("setFull: one host fence and removal watches prevent stale partial additions", async () => {
  for (const cause of ["switch", "deleteGen", "delete", "reject", "success"]) {
    const gate = deferred(), sent = [];
    let pending = true;
    const pills = drafts(({ content }) => sent.push(content.length), { pendingHost: () => pending && gate.promise });
    const adding = pills.setFull([sourcePill, secondPill], true);
    assert.equal(pills.size, 0);
    assert.equal(pills.busy, true);
    pending = false;
    if (cause === "switch") {
      pills.setConversation("B");
      pills.setConversation("A");
    }
    if (cause === "deleteGen") pills.setDeleteGen(1);
    if (cause === "delete") pills.deleteRecord(secondPill.sha256);
    if (cause === "reject") gate.reject(new Error("offline"));
    else gate.resolve("A");
    const result = await adding;
    const success = cause === "success";
    assert.equal(result.ok, success);
    assert.equal(result.changed, success);
    assert.equal(pills.busy, success);
    assert.deepEqual(sent, success ? [2] : []);
  }
});

test("setFull: consumed duplicates free slots before admission and manual removal wins a late preflight", async () => {
  const server = watermarks(), gate = deferred(), sent = [];
  let hold = false;
  const pills = drafts(({ content }) => sent.push(content.length), {
    readConsumption: args => hold ? gate.promise : server.read(args),
  });
  const batch = Array.from("12345678", c => ({ ...sourcePill, sha256: c.repeat(64) }));
  await pills.setFull(batch, true);
  const [a, b] = pills.items;
  server.delivered.set(a.key, server.start());
  server.delivered.set(b.key, server.start());
  const fresh = { ...sourcePill, sha256: "9".repeat(64) };
  assert.deepEqual((await pills.setFull([batch[1], fresh], true)).addedItems, [batch[1], fresh]);
  assert.notEqual(pills.items[6].instanceId, b.instanceId);
  const poll = server.read({ items: pills.items });
  hold = true;
  const stale = pills.setFull([fresh, batch[0]], true);
  hold = false;
  await pills.remove(makePill(fresh).key);
  gate.resolve(poll);
  assert.equal((await stale).changed, false);
  assert.deepEqual(sent, [8, 8, 7]);
  assert.equal(pills.size, 7);
});

test("6.3 P1-01: removing Y still submits [] when the preflight silently consumes X", async () => {
  const server = watermarks(), sent = [];
  const pills = drafts(({ content }) => sent.push(content.map(c => c.text)), { readConsumption: server.read });
  await pills.add(sourcePill);
  await pills.add(secondPill);
  const [x, y] = pills.items;
  server.delivered.set(x.key, server.start());
  assert.equal(await pills.remove(y.key), "idle");
  assert.equal(pills.size, 0);
  assert.deepEqual(sent, [[x.text], [x.text, y.text], []]);
  await pills.add(sourcePill);
  server.delivered.set(x.key, server.start());
  await pills.checkConsumption();
  assert.equal(pills.size, 0);
  assert.equal(sent.length, 4, "a poll alone never clears the host");
});

test("6.3 P1-01: a failed removal remains retryable if a later poll consumes the survivor", async () => {
  const server = watermarks(), sent = [];
  const pills = drafts(({ content }) => {
    sent.push(content.length);
    return { isError: sent.length === 3 };
  }, { readConsumption: server.read });
  await pills.add(sourcePill);
  await pills.add(secondPill);
  const [x, y] = pills.items;
  assert.equal(await pills.remove(y.key), "failed");
  server.delivered.set(x.key, server.start());
  await pills.checkConsumption();
  assert.equal(pills.status, "failed");
  assert.equal(pills.size, 0);
  assert.deepEqual(sent, [1, 2, 1]);
  assert.equal(await pills.retry(), "idle");
  assert.deepEqual(sent, [1, 2, 1, 0]);
});

test("6.3 P1-02: manual removal wins over an earlier duplicate upload or ROI waiting for a check", async () => {
  for (const region of [null, pixelBox]) {
    const server = watermarks(), sent = [], gate = deferred();
    let hold = false;
    const pills = drafts(({ content }) => sent.push(content.map(c => c.text)), {
      readConsumption: args => hold && args.items.length === 2 ? gate.promise : server.read(args),
    });
    await pills.add(sourcePill, region);
    await pills.add(secondPill);
    const [x, y] = pills.items;
    hold = true;
    const receipt = region ? undefined : { beginConversationId: "A", attachAllowed: true };
    const old = pills.add(sourcePill, region, pills.ticket(), receipt);
    await tick();
    assert.equal(await pills.remove(x.key), "attached");
    hold = false;
    gate.resolve(server.read({ items: [x, y] }));
    assert.equal(await old, "superseded");
    assert.deepEqual(pills.items, [y]);
    assert.deepEqual(sent, [[x.text], [x.text, y.text], [y.text]]);
    assert.equal(await pills.add(sourcePill, region), "attached", "new clicks must still work");
  }
});

test("6.3 P1-02: a full-queue preflight respects only later explicit removals of its own key", async () => {
  for (const cancel of [false, true]) {
    const server = watermarks(), gate = deferred();
    let hold = false;
    const pills = drafts(() => ({}), {
      readConsumption: args => hold ? gate.promise : server.read(args),
    });
    for (let x = 0; x < 8; x++) await pills.add(sourcePill, { ...pixelBox, x });
    const before = server.read({ items: pills.items });
    hold = true;
    const old = pills.add(secondPill);
    hold = false;
    await pills.remove(pills.items[0].key);
    if (cancel) {
      await pills.add(secondPill);
      await pills.remove(makePill(secondPill).key);
    }
    gate.resolve(before);
    assert.equal(await old, cancel ? "superseded" : "attached");
    assert.equal(pills.selection(secondPill.sha256).fullIndex, cancel ? 0 : 8);
  }
});

test("6.3 P1-03: a reselected image samples only after sync and ACK, later than old reads at either boundary", async () => {
  const server = watermarks(), events = [], sync = deferred(), ack = deferred();
  let reselecting = false;
  const pills = drafts(() => {
    events.push("send");
    return reselecting ? ack.promise : {};
  }, {
    syncConversation() { events.push("sync"); return reselecting ? sync.promise : "A"; },
    readConsumption(args) { events.push(args.items.length ? "poll" : "baseline"); return server.read(args); },
  });
  await pills.add(sourcePill);
  const [original] = pills.items;
  await pills.remove(original.key);
  events.length = 0;
  reselecting = true;
  const adding = pills.add(sourcePill);
  await tick();
  server.start(); // seq 2
  const oldRead = server.start();
  assert.equal(oldRead, 3);
  server.delivered.set(original.key, oldRead);
  assert.deepEqual(events, ["sync"]);
  sync.resolve("A");
  await tick();
  assert.deepEqual(events, ["sync", "send"]);
  assert.equal(pills.items[0].attachedSeq, null);
  const beforeAck = server.start();
  server.delivered.set(original.key, beforeAck);
  ack.resolve({});
  assert.equal(await adding, "attached");
  assert.deepEqual(events, ["sync", "send", "baseline"]);
  const [fresh] = pills.items;
  assert.notEqual(fresh.instanceId, original.instanceId);
  assert.ok(fresh.attachedSeq >= beforeAck);
  await pills.checkConsumption();
  assert.deepEqual(pills.items, [fresh]);
  server.delivered.set(original.key, server.start());
  await pills.checkConsumption();
  assert.equal(pills.size, 0);
});

test("6.3 P1-03: failed ACK never samples; lost post-ACK baseline leaves an unprunable retryable item", async () => {
  const server = watermarks(), events = [];
  const pills = drafts(() => {
    events.push("send");
    return { isError: events.length === 1 };
  }, { readConsumption(args) {
    events.push(args.items.length ? "poll" : "baseline");
    if (events.length === 3) throw new Error("lost sample");
    return server.read(args);
  } });
  assert.equal(await pills.add(sourcePill), "failed");
  assert.deepEqual(events, ["send"]);
  assert.equal(await pills.retry(), "failed");
  assert.deepEqual(events, ["send", "send", "baseline"]);
  const [item] = pills.items;
  assert.equal(item.attachedSeq, null);
  assert.equal(item.serverEpoch, null);
  server.delivered.set(item.key, server.start());
  await pills.checkConsumption();
  assert.deepEqual(pills.items, [item]);
  assert.equal(await pills.retry(), "attached");
  assert.ok(pills.items[0].attachedSeq > server.delivered.get(item.key));
});

test("6.3 P1-03: a delayed post-ACK sample cannot bind a replacement or a switched draft", async () => {
  for (const action of ["replace", "switch", "append"]) {
    const server = watermarks(), gate = deferred(), sent = [];
    let waiting = false;
    const pills = drafts(({ content }) => sent.push(content.length), {
      readConsumption: args => waiting && !args.items.length ? gate.promise : server.read(args),
    });
    await pills.add(secondPill);
    const [stable] = pills.items;
    waiting = true;
    const pending = pills.add(sourcePill);
    await tick();
    assert.deepEqual(sent, [1, 2], "the sample is pending, not the ACK");
    const original = pills.items[1], old = server.read({ items: [] });
    let later;
    if (action === "switch") {
      pills.setConversation("B");
      pills.setConversation("A");
    } else if (action === "replace") {
      const removing = pills.remove(original.key);
      later = Promise.all([removing, pills.add(sourcePill)]);
    } else later = pills.add(sourcePill, pixelBox);
    waiting = false;
    gate.resolve(old);
    assert.equal(await pending, action === "switch" ? "changed" : "superseded");
    await later;
    const [first, next] = pills.items;
    assert.deepEqual(first, stable);
    if (action === "switch") assert.equal(next.attachedSeq, null);
    if (action === "replace") {
      assert.notEqual(next.instanceId, original.instanceId);
      assert.ok(next.attachedSeq > old.seq);
    }
    if (action === "append") {
      assert.equal(next.attachedSeq, old.seq, "unrelated edits preserve the first acknowledged baseline");
      assert.ok(pills.items[2].attachedSeq > old.seq);
    }
  }
});

test("6.3 P2-02: eight-item poll, repeated duplicates and full-queue clicks share one in-flight read", async () => {
  const server = watermarks(), gate = deferred();
  let waiting = false, count = 0;
  const pills = drafts(() => ({}), { readConsumption(args) {
    if (waiting) { count++; return gate.promise; }
    return server.read(args);
  } });
  for (let x = 0; x < 8; x++) await pills.add(sourcePill, { ...pixelBox, x });
  waiting = true;
  const poll = pills.checkConsumption();
  const duplicate = pills.items.map(item => pills.add(sourcePill, item.region));
  const overflow = [pills.add(secondPill), pills.add(sourcePill)];
  assert.equal(count, 1);
  assert.equal(pills.checkConsumption(), poll);
  waiting = false;
  gate.resolve(server.read({ items: pills.items }));
  await poll;
  assert.deepEqual(await Promise.all(duplicate), Array(8).fill("duplicate"));
  assert.deepEqual(await Promise.all(overflow), ["full", "full"]);
  assert.equal(pills.size, 8);
  assert.notEqual(pills.checkConsumption(), poll);
  await pills.checkConsumption();
});

test("6.3 P2-02: rejected reads are evicted; generations and replacement instances never reuse stale flights", async () => {
  const server = watermarks(), gates = [];
  let waiting = false;
  const pills = drafts(() => ({}), { readConsumption(args) {
    if (!waiting || !args.items.length) return server.read(args);
    const gate = deferred();
    gates.push(gate);
    return gate.promise;
  } });
  await pills.add(sourcePill);
  waiting = true;
  const rejected = pills.checkConsumption();
  const same = pills.checkConsumption();
  for (const gate of gates) gate.reject(new Error("offline"));
  await Promise.all([rejected, same].map(p => assert.rejects(p, /offline/)));
  assert.equal(gates.length, 1);
  const old = pills.checkConsumption();
  pills.setConversation("B");
  pills.setConversation("A");
  const restored = pills.checkConsumption();
  assert.equal(gates.length, 3);
  const stale = server.read({ items: pills.items });
  gates[1].resolve(stale);
  await old;
  assert.equal(pills.checkConsumption(), restored);
  // Prune locally, then recreate the same key without changing generation.
  const [item] = pills.items;
  pills.pruneConsumed([{ ...pills.ticket(), ...item, epoch: item.serverEpoch, consumedSeq: server.start() }]);
  assert.equal(await pills.add(sourcePill), "attached");
  const fresh = pills.checkConsumption();
  assert.equal(gates.length, 4);
  gates[2].resolve(stale);
  gates[3].resolve(server.read({ items: pills.items }));
  await Promise.all([restored, fresh]);
  assert.notEqual(pills.items[0].instanceId, item.instanceId);
});

test("consumption: ACK fixes one baseline per instance; re-add outruns late deliveries, silent last removal preserves tickets", async () => {
  const sent = [], server = watermarks();
  const pills = drafts(({ content }) => sent.push(content), { readConsumption: server.read });
  await pills.add(sourcePill);
  const [original] = pills.items;
  assert.equal(original.attachedSeq, 1);
  const slow = server.start();
  await pills.add(sourcePill, pixelBox);
  const [whole, roi] = pills.items;
  assert.equal(whole.attachedSeq, original.attachedSeq);
  assert.ok(roi.attachedSeq > slow);
  await pills.remove(whole.key);
  await pills.add(sourcePill);
  const [same, next] = pills.items;
  assert.deepEqual(same, roi);
  assert.notEqual(next.instanceId, whole.instanceId);
  assert.ok(next.attachedSeq > slow);
  server.delivered.set(next.key, slow);
  await pills.checkConsumption();
  assert.deepEqual(pills.items, [same, next]);
  const ticket = pills.ticket();
  server.delivered.set(roi.key, server.start());
  await pills.checkConsumption();
  assert.deepEqual(pills.items, [next]);
  assert.deepEqual(pills.selection(next.sha256), { fullIndex: 1, regionCount: 0, canAttach: true });
  server.delivered.set(next.key, server.start());
  await pills.checkConsumption();
  assert.equal(pills.size, 0);
  assert.equal(pills.status, "idle");
  assert.equal(sent.length, 4);
  assert.deepEqual(ticket, pills.ticket());
  assert.equal(await pills.add(sourcePill, null, ticket, { beginConversationId: "A", attachAllowed: true }), "attached");
});

test("consumption: every identity boundary and strict sequence comparison is required; no automatic A → B → A replay", async () => {
  const sent = [], server = watermarks();
  let resume, hold = false;
  const pills = drafts(args => sent.push(args), { readConsumption: args => hold
    ? new Promise(resolve => { resume = () => resolve(server.read(args)); }) : server.read(args) });
  await pills.add(sourcePill, pixelBox);
  const [roi] = pills.items;
  const matching = { ...pills.ticket(), key: roi.key, instanceId: roi.instanceId, epoch: roi.serverEpoch,
    vaultKey: roi.vaultKey, regionKey: roi.regionKey, consumedSeq: server.start() };
  for (const change of [{ epoch: "restarted" }, { vaultKey: "other" }, { conversationId: "B" },
    { generation: pills.generation + 1 }, { instanceId: roi.instanceId + 1 }, { regionKey: "full" },
    { key: makePill(sourcePill).key }, { consumedSeq: roi.attachedSeq }, { consumedSeq: null }, { consumedSeq: Infinity }]) {
    assert.equal(pills.pruneConsumed([{ ...matching, ...change }]), 0);
  }
  hold = true;
  server.delivered.set(roi.key, matching.consumedSeq);
  const checking = pills.checkConsumption();
  pills.setConversation("B");
  pills.setConversation("A");
  resume();
  await checking;
  assert.deepEqual(pills.items, [roi]);
  assert.equal(pills.status, "pending");
  hold = false;
  await pills.retry();
  assert.equal(sent.length, 1, "a reattach of a fully consumed queue must not send even an empty context");
  assert.equal(pills.size, 0);
});

test("consumption: preflight prunes confirmed items before a fresh send, including an already-full queue", async () => {
  const server = watermarks(), sent = [];
  const pills = drafts(({ content }) => sent.push(content), { readConsumption: server.read });
  for (let x = 0; x < 8; x++) await pills.add(sourcePill, { ...pixelBox, x });
  const [first, second] = pills.items;
  server.delivered.set(first.key, server.start());
  assert.equal(await pills.add(sourcePill), "attached");
  assert.equal(pills.size, 8);
  assert.equal(sent.at(-1).some(block => block.text === first.text), false);
  server.delivered.set(second.key, server.start());
  assert.equal(await pills.add(sourcePill, second.region), "attached");
  assert.equal(pills.items.at(-1).number, 9);
  assert.ok(pills.items.at(-1).attachedSeq > server.delivered.get(second.key));
  assert.equal(sent.length, 10);
});

test("consumption: a poll racing the final host check cannot reintroduce a stale snapshot", async () => {
  const server = watermarks(), sent = [];
  let resume, wait = false;
  const pills = drafts(({ content }) => sent.push(content), { readConsumption: server.read,
    syncConversation: () => wait ? new Promise(resolve => { resume = resolve; }) : "A" });
  await pills.add(sourcePill);
  wait = true;
  const adding = pills.add(sourcePill, pixelBox);
  await tick();
  server.delivered.set(pills.items[0].key, server.start());
  await pills.checkConsumption();
  resume("A");
  assert.equal(await adding, "attached");
  assert.deepEqual(sent.at(-1).map(block => block.text), [makePill(sourcePill, pixelBox).text]);
  assert.equal(sent.length, 2);
});

test("consumption: a different host at the post-ACK baseline invalidates automatic replay even if open sees A again", async () => {
  const server = watermarks(), sent = [];
  const pills = drafts(({ content }) => {
    sent.push(content.map(c => c.text));
    if (sent.length === 1) server.conversationId = "B"; // switch between ACK and baseline
    return {};
  }, { readConsumption: server.read, syncConversation: async () => "A" });
  const ticket = pills.ticket();
  const receipt = { beginConversationId: "A", attachAllowed: true };
  assert.equal(await pills.add(sourcePill, null, ticket, receipt), "changed");
  assert.deepEqual(sent, [[makePill(sourcePill).text]]);
  assert.equal(pills.conversationId, "A");
  assert.equal(pills.size, 0);
  server.conversationId = "A";
  assert.equal(await pills.add(sourcePill, null, ticket, receipt), "changed");
  assert.equal(await pills.add(sourcePill, pixelBox), "attached");
  assert.deepEqual(sent, [[makePill(sourcePill).text], [makePill(sourcePill, pixelBox).text]]);

  // Even without an open callback, an explicit identity conflict is not a
  // transport failure and must not promote this automatic item to a draft.
  server.conversationId = "B";
  const noSync = drafts(() => ({}), { readConsumption: server.read });
  assert.equal(await noSync.add(sourcePill, null, noSync.ticket(), receipt), "failed");
  assert.equal(noSync.status, "idle", "withdrawing an upload is not a failed manual clear");
  noSync.setConversation("B");
  noSync.setConversation("A");
  assert.equal(noSync.size, 0);
});

for (const order of [
  ["open(B)", "ACK"],
  ["ACK", "baseline(B)", "open(B)"],
  ["ACK", "open(B)", "baseline(B)"],
]) {
  test("6.3 P1-R03: no automatic replay after " + order.join(" → "), async () => {
    const server = watermarks(), sent = [];
    const ack = deferred(), open = deferred(), sample = deferred();
    let switching = false, samples = 0, opens = 0;
    function syncConversation() {
      if (!switching) return server.conversationId;
      opens++;
      return open.promise;
    }
    const pills = drafts(({ content }) => {
      sent.push(content.map(c => c.text));
      if (sent.length === 2) return ack.promise;
    }, { syncConversation, readConsumption(args) {
      if (!switching) return server.read(args);
      samples++;
      return sample.promise;
    } });
    // B already has an independent, acknowledged instance of this same SHA.
    server.conversationId = "B";
    pills.setConversation("B");
    await pills.add(sourcePill);
    const [inB] = pills.items;
    server.conversationId = "A";
    pills.setConversation("A");
    const upload = pills.add(sourcePill, null, pills.ticket(), { beginConversationId: "A", attachAllowed: true });
    await tick();
    assert.equal(sent.length, 2);
    assert.notEqual(pills.items[0].instanceId, inB.instanceId);

    switching = true;
    server.conversationId = "B";
    const opening = syncConversation().then(id => pills.setConversation(id));
    for (const step of order) {
      if (step === "open(B)") open.resolve("B");
      if (step === "ACK") ack.resolve({});
      if (step === "baseline(B)") sample.resolve(server.read({ items: [] }));
      await tick();
    }
    await opening;
    assert.equal(await upload, "changed");
    assert.equal(samples, order[0] === "ACK" ? 1 : 0);
    assert.equal(opens, order[1] === "baseline(B)" ? 2 : 1, "stale evidence must not reopen B");
    assert.equal(pills.conversationId, "B");
    assert.deepEqual(pills.items, [inB]);
    assert.equal(pills.status, "pending");

    switching = false;
    server.conversationId = "A";
    pills.setConversation("A");
    assert.deepEqual(pills.items, []);
    assert.equal(pills.status, "idle");
    await pills.add(secondPill);
    const x = makePill(sourcePill).text;
    assert.deepEqual(sent, [[x], [x], [makePill(secondPill).text]]);
  });
}

test("6.3 P1-R03: a late sample after returning to A affects only the exact conflicting auto instance", async () => {
  for (const outcome of ["conflict", "no session", "queued edit", "replacement", "offline"]) {
    const server = watermarks(), sample = deferred(), sent = [];
    let changes = 0, waiting = true;
    const pills = drafts(({ content }) => sent.push(content.map(c => c.text)), {
      syncConversation: () => "A", onChange: () => changes++,
      readConsumption: args => waiting ? sample.promise : server.read(args),
    });
    const upload = pills.add(sourcePill, null, pills.ticket(), { beginConversationId: "A", attachAllowed: true });
    await tick();
    pills.setConversation("B");
    pills.setConversation("A");
    const [original] = pills.items;
    assert.equal(original.attachedSeq, null);
    assert.equal(pills.status, "pending");
    let edits;
    if (outcome === "replacement") {
      // The next writes queue behind the old sample, but local edits are immediate.
      edits = Promise.all([pills.remove(original.key), pills.add(sourcePill)]);
    } else if (outcome === "queued edit") edits = pills.add(secondPill);
    const before = changes, ticket = pills.ticket();
    waiting = false;
    if (outcome === "offline") sample.reject(new Error("transport offline"));
    else if (outcome === "no session") sample.resolve({ conversationId: null, epoch: null, seq: 0, consumed: [] });
    else sample.resolve({ ...server.read({ items: [] }), conversationId: "B" });
    assert.equal(await upload, "changed");
    await edits;
    assert.deepEqual(pills.ticket(), ticket);
    if (outcome === "queued edit") {
      assert.deepEqual(sent, [[original.text], [makePill(secondPill).text]]);
      assert.equal(pills.status, "attached");
    } else if (outcome === "replacement") {
      assert.notEqual(pills.items[0].instanceId, original.instanceId);
      assert.equal(pills.status, "attached");
    } else if (outcome === "offline") {
      assert.deepEqual(pills.items, [original]);
      assert.equal(pills.status, "pending");
      assert.equal(sent.length, 1);
      assert.equal(await pills.retry(), "attached");
    } else {
      assert.equal(changes, before + 1, "refresh the active draft without a context update");
      assert.equal(pills.status, "idle");
      assert.equal(pills.size, 0);
      assert.equal(sent.length, 1);
    }
  }
});

test("consumption: failed ACKs have no baseline; failed reads, foreign vaults or epochs cannot clear the queue", async () => {
  const server = watermarks();
  let attempts = 0, failing = false;
  const pills = drafts(() => ({ isError: ++attempts === 1 }), { readConsumption: args => {
    if (failing) throw new Error("offline");
    return server.read(args);
  } });
  assert.equal(await pills.add(sourcePill), "failed");
  assert.equal(pills.items[0].attachedSeq, null);
  const seq = server.start();
  assert.equal(await pills.retry(), "attached");
  const [item] = pills.items;
  assert.ok(item.attachedSeq > seq);
  server.delivered.set(item.key, server.start());
  failing = true;
  await assert.rejects(pills.checkConsumption());
  failing = false;
  server.vaultKey = "other";
  await assert.rejects(pills.checkConsumption());
  server.vaultKey = item.vaultKey;
  server.conversationId = "B";
  await assert.rejects(pills.checkConsumption());
  server.conversationId = "A";
  server.epoch = "new";
  await pills.checkConsumption();
  assert.deepEqual(pills.items, [item]);
  assert.equal(attempts, 2);
});

test("consumption: polling single-flights visible nonempty queues only, backs off and stops on teardown", async () => {
  let timer, delay, visible = true, reads = 0, finish;
  const clock = {
    setTimeout(fn, ms) { assert.equal(timer, undefined); delay = ms; return timer = fn; },
    clearTimeout() { timer = undefined; },
  };
  const pills = { size: 0, checkConsumption() {
    reads++;
    return new Promise((resolve, reject) => { finish = ok => ok ? resolve() : reject(new Error("offline")); });
  } };
  const poll = monitorConsumption(pills, () => visible, clock);
  poll.schedule();
  await poll.check();
  assert.equal(timer, undefined);
  pills.size++;
  poll.schedule();
  assert.equal(delay, 4000);
  const first = timer();
  await poll.check();
  assert.equal(reads, 1);
  finish(false);
  await first;
  assert.equal(delay, 8000);
  visible = false;
  await poll.check();
  assert.equal(timer, undefined);
  visible = true;
  const second = poll.check();
  finish(true);
  await second;
  assert.equal(delay, 4000);
  pills.size = 0;
  poll.schedule();
  assert.equal(timer, undefined);
  pills.size++;
  poll.schedule();
  poll.stop();
  assert.equal(timer, undefined);
  await poll.check();
  assert.equal(reads, 2);
});

test("P1-10: fallback viewers only pan, even on Shift-drag and observation clicks, and can attach only whole images", async t => {
  const element = () => ({
    children: [], dataset: {}, style: {}, classList: { add() {}, toggle() {} },
    clientWidth: 160, clientHeight: 160,
    append(...nodes) { this.children.push(...nodes); }, prepend(...nodes) { this.children.unshift(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; }, setAttribute() {}, removeAttribute() {}, remove() {},
    focus() {}, setPointerCapture() {}, closest() {}, async decode() {},
    getBoundingClientRect() { return { left: 0, top: 0, bottom: 160 }; },
  });
  for (const [key, value] of Object.entries({
    document: { createElement: element, createElementNS: element },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: callback => { queueMicrotask(callback); return 1; },
    cancelAnimationFrame: () => {},
  })) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]);
  }
  const descendants = n => [n, ...n.children.flatMap(descendants)];
  for (const format of ["gif", "bmp", "webp", "png"]) {
    const root = element(), tiers = [], sent = [];
    const detail = {
      ...sourcePill, image: { width: 120, height: 100, format, bytes: 321 },
      pixelOpsSupported: false, browserPreviewEligible: true, sources: [],
      observations: [{ region: pixelBox, level: "overview", text: "sample" }], obsTotal: 1,
    };
    const pills = drafts(({ content }) => sent.push(...content));
    const viewer = createViewer({
      root, aux: true, call: async () => detail, attach: (item, region) => pills.add(item, region),
      selection: sha256 => pills.selection(sha256),
      loadImage: async ({ tier }) => {
        tiers.push(tier);
        return { blob: new Blob(["test"]), renderedSize: detail.image, scale: { p: 1, q: 1 } };
      },
    });
    await viewer.open(detail.sha256);
    await tick();
    const nodes = descendants(root);
    const stage = nodes.find(n => n.className === "viewer-stage");
    assert.equal(stage.dataset.mode, "pan");
    for (const title of ["框选", "加入选区", "1:1 局部"]) assert.ok(!nodes.some(n => n.title === title));
    const pointer = { pointerId: 1, button: 0, target: stage, shiftKey: true, preventDefault() {} };
    stage.onpointerdown({ ...pointer, clientX: 40, clientY: 40 });
    assert.equal(stage.dataset.drag, "pan");
    stage.onpointerup({ ...pointer, clientX: 80, clientY: 80 });
    nodes.find(n => n.className === "viewer-card").onclick();
    await tick();
    assert.ok(nodes.find(n => n.className === "viewer-outline").hidden);
    assert.equal(await pills.add(detail, pixelBox), "unsupported");
    const whole = nodes.find(n => n.title === "加入整图");
    await whole.onclick({ currentTarget: whole });
    assert.deepEqual(tiers, ["original"]);
    assert.deepEqual(sent.map(s => s.text), [makePill(detail).text]);
    viewer.close();
  }
});

const digestBytes = data => createHash("sha256").update(data).digest("hex");
test("upload: restricted-view chunk digest agrees with Node SHA-256 at message padding boundaries", () => {
  for (const size of [0, 1, 55, 56, 63, 64, 65, 511, 512 * 1024]) {
    const bytes = randomBytes(size);
    assert.equal(chunkDigest(bytes), digestBytes(bytes));
  }
});

test("upload: 512 KiB order, byte-for-byte chunks, optional whole-file digest and no repeated CAS on host retry", async () => {
  const bytes = randomBytes(512 * 1024 + 7);
  const file = new File([bytes], "raw.png", { type: "image/png" });
  for (const subtle of [webcrypto.subtle, null, { digest: async () => { throw new Error("unavailable"); } }]) {
    const events = [], progress = [];
    const call = async (name, args) => {
      events.push(name);
      if (name === "ingest_begin") {
        assert.deepEqual(args, { originalName: file.name, via: "app-picker", bytes: bytes.length, lastModified: file.lastModified });
        return { uploadId: "u" };
      }
      assert.equal(args.uploadId, "u");
      if (name === "ingest_chunk") {
        const slice = bytes.subarray(args.offset, args.offset + 524288);
        assert.deepEqual(Buffer.from(args.base64, "base64"), slice);
        assert.equal(args.chunkSha256, digestBytes(slice));
        return { nextOffset: args.offset + slice.length };
      }
      assert.equal(name, "ingest_commit");
      assert.equal(args.expectedSha256, subtle === webcrypto.subtle ? digestBytes(bytes) : undefined);
      return { sha256: digestBytes(bytes), attachAllowed: true, beginConversationId: "A" };
    };
    const pills = drafts(() => {
      throw new Error("offline");
    });
    const ticket = pills.ticket();
    const receipt = await uploadFile(file, "app-picker", {
      call, signal: new AbortController().signal, subtle, progress: msg => progress.push(msg),
    });
    assert.equal(await pills.add({ ...sourcePill, sha256: receipt.sha256 }, null, ticket, receipt), "failed");
    assert.equal(await pills.retry(), "failed");
    assert.deepEqual(events, ["ingest_begin", "ingest_chunk", "ingest_chunk", "ingest_commit"]);
    assert.ok(progress.includes("正在上传 2/2"));
  }
});

test("P2-04: begin forwards valid source millisecond timestamps only, including epoch zero", async () => {
  for (const value of [0, 1712345678123, 4102444799999, -1, 4102444800000, 1.25, NaN, "1000", undefined]) {
    const file = new File(["raw"], "sample.png");
    Object.defineProperty(file, "lastModified", { value });
    let begin;
    await uploadFile(file, "app-drop", {
      signal: new AbortController().signal,
      call: async (name, args) => {
        if (name === "ingest_begin") begin = args;
        return { uploadId: "u", nextOffset: 3 };
      },
    });
    if ([0, 1712345678123, 4102444799999].includes(value)) assert.equal(begin.lastModified, value);
    else assert.ok(!Object.hasOwn(begin, "lastModified"));
  }
});

test("P1-04: an uncertain CAS publication neither triggers upload cancellation nor replays the transfer", async () => {
  const calls = [];
  const info = { blobPublished: true, noteCommitted: false, pendingRecovery: true, retryable: false };
  await assert.rejects(uploadFile(new File(["raw"], "sample.png"), "app-picker", {
    signal: new AbortController().signal,
    call: async name => {
      calls.push(name);
      if (name === "ingest_commit") throw Object.assign(new Error(), { details: info });
      return { uploadId: "u", nextOffset: 3 };
    },
  }), error => error.details === info);
  assert.deepEqual(calls, ["ingest_begin", "ingest_chunk", "ingest_commit"]);
});

// These v0.4.7 stubs model only the upload / delivery protocol. A history
// read is not the empty post-ACK watermark that some of them await.
function createCapture({ call, ...options }) {
  return mountCapture({ ...options, call: (name, args, ...rest) =>
    name === "consumption" && args.includeHistory && !args.items.length ? {} : call(name, args, ...rest) });
}

function captureFixture(t) {
  const element = () => ({
    children: [], dataset: {}, setAttribute() {}, remove() { this.removed = true; }, contains() { return false; },
    append(...children) { this.children.push(...children); }, replaceChildren(...children) { this.children = children; },
  });
  const document = { createElement: element, createElementNS: element, addEventListener() {}, body: element() };
  class ResizeObserver { observe() {} disconnect() {} }
  for (const [key, value] of Object.entries({ document, window: { addEventListener() {} }, ResizeObserver, crypto: webcrypto })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  return element;
}

test("capture: empty queue hides the count, not missing-session guidance or the retry for a failed clear", async t => {
  const element = captureFixture(t), root = element(), server = watermarks();
  const sent = [];
  const capture = createCapture({
    root, notify() {}, syncConversation: async () => "A", call(name, args) {
      assert.equal(name, "consumption");
      return server.read(args);
    },
    updateModelContext({ content }) {
      sent.push(content.length);
      return { isError: sent.length === 2 };
    },
  });
  t.after(capture.destroy);
  const tray = root.children[3];
  const [, count, , state, retry, expand, clear] = tray.children[0].children;
  assert.ok(!tray.hidden && count.hidden && expand.hidden);
  assert.match(state.textContent, /当前无对话/);
  assert.equal(await capture.attach(sourcePill), "missing");
  capture.setConversation("A");
  assert.equal(tray.hidden, true);
  assert.equal(await capture.toggleFull(sourcePill), "attached");
  assert.equal(count.textContent, "1/8");
  assert.equal(state.textContent, "已添加到输入框");
  assert.equal(await clear.onclick(), "failed");
  assert.equal(root.dataset.queued, "false");
  assert.ok(!tray.hidden && count.hidden && !retry.hidden);
  assert.equal(state.textContent, "清空失败，请重试");
  assert.equal(capture.busy, true, "a failed clear still blocks a vault switch");
  assert.equal(await retry.onclick(), "idle");
  assert.equal(capture.busy, false);
  assert.equal(tray.hidden, true);
  assert.deepEqual(sent, [1, 0, 0]);
});

test("6.3 P1-01: an empty post-prune removal shows progress, then offers a working clear retry on NACK", async t => {
  const element = captureFixture(t), root = element(), server = watermarks();
  const sent = [], ack = deferred();
  const capture = createCapture({
    root, notify() {}, syncConversation: async () => "A", call: (_, args) => server.read(args),
    updateModelContext({ content }) {
      sent.push(content.length);
      if (sent.length === 3) return ack.promise;
    },
  });
  t.after(capture.destroy);
  capture.setConversation("A");
  await capture.toggleFull(sourcePill);
  await capture.toggleFull(secondPill);
  server.delivered.set(makePill(sourcePill).key, server.start());
  const tray = root.children[3], rail = tray.children[1].children[0];
  const [, count, , state, retry] = tray.children[0].children;
  const removing = rail.children[1].children[1].onclick(); // × on Y
  await tick();
  assert.deepEqual(sent, [1, 2, 0]);
  assert.equal(root.children[1].children[0].children[2].textContent, "正在清空…");
  ack.resolve({ isError: true });
  assert.equal(await removing, "failed");
  assert.ok(!tray.hidden && count.hidden && !retry.hidden);
  assert.equal(state.textContent, "清空失败，请重试");
  assert.equal(await retry.onclick(), "idle");
  assert.deepEqual(sent, [1, 2, 0, 0]);
  assert.equal(tray.hidden, true);
});

test("capture: attaching a duplicate image.png uses the original screenshot category and archive time", { timeout: 5000 }, async t => {
  t.after(() => capture.destroy());
  const root = captureFixture(t)(), server = watermarks(), sent = deferred();
  const sha256 = digestBytes("raw"), calls = [];
  const capture = createCapture({
    root, notify() {}, refresh() {}, syncConversation: async () => "A",
    updateModelContext({ content }) { sent.resolve(content); },
    async call(name, args) {
      calls.push(name);
      if (name === "consumption") return server.read(args);
      if (name === "ingest_begin") return { uploadId: "paste" };
      if (name === "ingest_chunk") return { nextOffset: 3 };
      if (name === "ingest_commit") return { sha256, deduplicated: true, attachAllowed: true, beginConversationId: "A" };
      if (name === "detail") return {
        sha256, image: screenshot.image, originalNames: ["Screenshot (1).png", "image.png"],
        firstSeenAt: new Date(2026, 11, 26, 18, 30, 15).toISOString(), lastSeenAt: "2027-01-01",
      };
      throw new Error("unexpected " + name);
    },
  });
  capture.setConversation("A");
  const [input] = root.children;
  input.files = [new File(["raw"], "image.png", { type: "image/png" })];
  input.onchange();
  assert.deepEqual((await sent.promise).map(hostLabel), ["🖼 截图 12-26 18:30:15 · 1920×1080"]);
  await tick();
  assert.deepEqual(calls, ["ingest_begin", "ingest_chunk", "ingest_commit", "detail", "consumption"]);
});

test("6.3 P1-R01: removing X during duplicate upload detail wins without cancelling the next FIFO upload", { timeout: 5000 }, async t => {
  t.after(() => capture.destroy()); // release live queue nodes before restoring the fake DOM
  const root = captureFixture(t)(), server = watermarks();
  const started = deferred(), detail = deferred(), last = deferred();
  const x = { ...sourcePill, sha256: digestBytes("xxx") }, y = secondPill;
  const z = { ...sourcePill, sha256: digestBytes("zzz") };
  const sent = [], uploads = [];
  const capture = createCapture({
    root, notify() {}, refresh() {}, syncConversation: async () => "A",
    updateModelContext({ content }) {
      sent.push(content.map(c => c.text));
      if (sent.at(-1).includes(makePill(z).text)) last.resolve();
      return {};
    },
    async call(name, args) {
      if (name === "consumption") return server.read(args);
      if (name === "ingest_begin") {
        uploads.push(args.originalName);
        return { uploadId: args.originalName };
      }
      if (name === "ingest_chunk") return { nextOffset: 3 };
      if (name === "ingest_commit") return {
        sha256: args.expectedSha256, attachAllowed: true, beginConversationId: "A",
      };
      if (name === "detail" && args.sha256 === x.sha256) {
        started.resolve();
        return detail.promise;
      }
      if (name === "detail" && args.sha256 === z.sha256) return z;
      throw new Error("unexpected " + name);
    },
  });
  capture.setConversation("A");
  await capture.attach(x);
  await capture.attach(y);
  const [input, , jobs, tray] = root.children;
  input.files = [new File(["xxx"], "x.png"), new File(["zzz"], "z.png")];
  input.onchange();
  await started.promise;
  assert.deepEqual(uploads, ["x.png"]);
  const rail = tray.children[1].children[0];
  await rail.children[0].children[1].onclick(); // × on X while its detail is pending
  detail.resolve(x);
  await last.promise;
  await tick();
  const [X, Y, Z] = [x, y, z].map(image => makePill(image).text);
  assert.deepEqual(uploads, ["x.png", "z.png"]);
  assert.deepEqual(sent, [[X], [X, Y], [Y], [Y, Z]]);
  assert.deepEqual([x, y, z].map(image => capture.selection(image.sha256).fullIndex), [0, 1, 2]);
  assert.ok(jobs.children[0].removed);
});

test("6.3 P1-R02: an ACKed upload survives a failed baseline and A → B → A, then retries without re-upload", { timeout: 5000 }, async t => {
  t.after(() => capture.destroy());
  const root = captureFixture(t)(), server = watermarks(), sampling = deferred();
  const calls = [], sent = [];
  let offline = true;
  const capture = createCapture({
    root, notify() {}, refresh() {}, syncConversation: async () => "A",
    updateModelContext({ content }) {
      sent.push(content.map(c => c.text));
      calls.push("ACK");
      return {};
    },
    async call(name, args) {
      calls.push(name);
      if (name === "ingest_begin") return { uploadId: "only-once" };
      if (name === "ingest_chunk") return { nextOffset: 3 };
      if (name === "ingest_commit") return { sha256: sourcePill.sha256, attachAllowed: true, beginConversationId: "A" };
      if (name === "detail") return sourcePill;
      if (name === "consumption" && offline && !args.items.length) {
        sampling.resolve();
        throw new Error("transport offline");
      }
      if (name === "consumption") return server.read(args);
      throw new Error("unexpected " + name);
    },
  });
  capture.setConversation("A");
  const [input, , , tray] = root.children;
  const [, count, , state, retry] = tray.children[0].children;
  input.files = [new File(["raw"], "x.png")];
  input.onchange();
  await sampling.promise;
  await tick();
  assert.deepEqual(calls, ["ingest_begin", "ingest_chunk", "ingest_commit", "detail", "ACK", "consumption"]);
  assert.equal(state.dataset.status, "failed");
  assert.equal(retry.hidden, false);
  offline = false;
  capture.setConversation("B");
  assert.equal(capture.selection(sourcePill.sha256).fullIndex, 0);
  capture.setConversation("A");
  const x = makePill(sourcePill);
  server.delivered.set(x.key, server.start());
  await capture.checkConsumption();
  assert.equal(capture.selection(x.sha256).fullIndex, 1);
  assert.equal(count.textContent, "1/8");
  assert.equal(state.dataset.status, "pending");
  assert.ok(!tray.hidden && !retry.hidden);
  assert.deepEqual(sent, [[x.text]], "switching back cannot replay the ACKed upload");
  assert.equal(calls.length, 6, "an unbound item cannot be polled or silently removed");
  assert.equal(await retry.onclick(), "attached");
  assert.deepEqual(calls.slice(6), ["ACK", "consumption"]);
  assert.deepEqual(sent, [[x.text], [x.text]]);
  await capture.checkConsumption();
  assert.equal(capture.selection(x.sha256).fullIndex, 1);
  server.delivered.set(x.key, server.start());
  await capture.checkConsumption();
  assert.equal(capture.selection(x.sha256).fullIndex, 0);
  assert.equal(sent.length, 2);
});

test("P1-F02: offline lock recovery outranks receipt checks on initial, repeated and successful commit replies", async t => {
  const element = captureFixture(t);
  for (const scenario of ["initial", "repeat", "success"]) {
    const root = element(), calls = [], sent = [];
    let ready;
    const initial = new Promise(resolve => { ready = resolve; });
    const capture = createCapture({
      root, notify() {}, refresh() {}, syncConversation: async () => "A",
      updateModelContext: args => sent.push(args),
      async call(name) {
        calls.push(name);
        if (name === "ingest_begin") return { uploadId: "retained-id" };
        if (name === "ingest_chunk") return { nextOffset: 3 };
        ready();
        const facts = {
          sha256: sourcePill.sha256, archiveCommitted: true, noteCommitted: true,
          lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false,
        };
        if (scenario === "success") return { ...facts, attachAllowed: true, beginConversationId: "A" };
        const code = "UPLOAD_RECEIPT_FAILED";
        const details = scenario === "repeat" && calls.length === 3
          ? { code, noteCommitted: true, indexUpdated: false, retryable: false, receiptCheckable: true }
          : { ...facts, code };
        throw Object.assign(new Error(code), { code, details });
      },
    });
    capture.setConversation("A");
    const [input, , jobs, tray] = root.children;
    input.files = [new File(["raw"], "sample.png")];
    input.onchange();
    await initial;
    await tick();
    const [, message, action] = jobs.children[0].children;
    if (scenario === "repeat") {
      assert.equal(action.textContent, "核对入库状态");
      await action.onclick();
    }
    assert.match(message.textContent, /已入库.*离线锁恢复/, scenario);
    assert.equal(action.textContent, "关闭", scenario);
    assert.equal(tray.children[0].children.at(-1).disabled, true);
    await action.onclick();
    assert.deepEqual(calls, ["ingest_begin", "ingest_chunk", "ingest_commit", ...(scenario === "repeat" ? ["ingest_commit"] : [])]);
    assert.deepEqual(sent, []);
    capture.destroy();
  }
});

test("P2-R02: receipt recovery UI keeps the exact commit through repeated failures and honors the original ticket", async t => {
  const element = captureFixture(t);
  for (const scenario of ["normal", "switch", "clear"]) {
    const root = element(), calls = [], sent = [], commits = [];
    let ready;
    const initial = new Promise(resolve => { ready = resolve; });
    const capture = createCapture({
      root, notify() {}, refresh() {}, syncConversation: async () => "A",
      updateModelContext: ({ content }) => sent.push(content),
      async call(name, args) {
        calls.push(name);
        if (name === "ingest_begin") return { uploadId: "retained-id" };
        if (name === "ingest_chunk") return { nextOffset: 3 };
        if (name === "detail") return sourcePill;
        if (name === "consumption") return { conversationId: "A", vaultKey: "V", epoch: "E", seq: 1, consumed: [] };
        if (name === "ingest_commit") {
          ready();
          commits.push({ ...args });
          if (commits.length < 4) {
            const code = commits.length === 2 ? "VAULT_BUSY" : "UPLOAD_RECEIPT_FAILED";
            throw Object.assign(new Error(code), { code, details: { code, retryable: true,
              ...(code === "UPLOAD_RECEIPT_FAILED" && { archiveCommitted: true, noteCommitted: true }) } });
          }
          return { sha256: sourcePill.sha256, attachAllowed: true, beginConversationId: "A" };
        }
        throw new Error("unexpected " + name);
      },
    });
    capture.setConversation("A");
    const [input, , jobs, tray] = root.children;
    input.files = [new File(["raw"], "sample.png")];
    input.onchange();
    await initial;
    await tick();
    const row = jobs.children[0];
    const [, message, action] = row.children;
    for (let i = 0; i < 3; i++) {
      assert.equal(capture.busy, true, "a receipt check blocks switching even after a host switch");
      assert.equal(action.textContent, "核对入库状态");
      assert.equal(action.hidden, false);
      if (i === 2 && scenario === "switch") {
        capture.setConversation("B");
        capture.setConversation("A");
      }
      if (i === 2 && scenario === "clear") {
        const clear = tray.children[0].children.at(-1);
        assert.equal(clear.disabled, false);
        await clear.onclick();
      }
      const check = action.onclick();
      assert.equal(capture.busy, true, "even when a clear made the original ticket ineligible");
      action.onclick(); // no double dispatch while waiting for a reply
      await check;
    }
    assert.deepEqual(commits, Array.from({ length: 4 }, () => ({
      uploadId: "retained-id", expectedSha256: digestBytes("raw"),
    })));
    assert.deepEqual(calls, ["ingest_begin", "ingest_chunk", ...Array(4).fill("ingest_commit"),
      ...(scenario === "normal" ? ["detail", "consumption"] : [])]);
    if (scenario === "normal") {
      assert.equal(row.removed, true);
      assert.deepEqual(sent.map(items => items.length), [1]);
    } else {
      assert.match(message.textContent, scenario === "clear" ? /已清空，未添加到输入框/ : /对话已切换，未添加到输入框/);
      assert.equal(sent.flat().length, 0);
    }
    capture.destroy();
  }
});

test("upload: invalid sizes fail before begin, cancellation while a chunk is in flight sends exactly one cancel", async () => {
  const events = [], controller = new AbortController();
  const call = async (name, args) => {
    events.push(name);
    if (name === "ingest_begin") return { uploadId: "u" };
    if (name === "ingest_chunk") {
      controller.abort();
      return { nextOffset: 4 };
    }
    assert.equal(name, "ingest_cancel");
    assert.deepEqual(args, { uploadId: "u" });
  };
  const send = file => uploadFile(file, "app-paste", { call, signal: controller.signal });
  await assert.rejects(send({ size: 0 }), /空文件/);
  await assert.rejects(send({ size: 104857601 }), /本地路径/);
  assert.deepEqual(events, []);
  await assert.rejects(send(new File(["test"], "snap.png", { type: "image/png" })), { name: "AbortError" });
  assert.deepEqual(events, ["ingest_begin", "ingest_chunk", "ingest_cancel"]);
});

test("upload: a rejected full-file allocation falls back to bounded slices and still verifies each digest", async () => {
  const file = new File(["raw"], "image.png", { type: "image/png" });
  file.arrayBuffer = async () => { throw new Error("memory quota"); };
  const seen = [];
  await uploadFile(file, "app-drop", {
    signal: new AbortController().signal, subtle: webcrypto.subtle,
    call: async (name, params) => {
      seen.push(name);
      if (name === "ingest_begin") return { uploadId: "u" };
      if (name === "ingest_chunk") {
        assert.equal(params.chunkSha256, digestBytes("raw"));
        return { nextOffset: 3 };
      }
      assert.equal(params.expectedSha256, undefined);
    },
  });
  assert.deepEqual(seen, ["ingest_begin", "ingest_chunk", "ingest_commit"]);
});

test("P1-01: shared session sendQueue serializes host context updates across vault-switch PillSet mounts", async () => {
  const sendQueue = { tail: Promise.resolve() };
  const events = [], ackA = deferred(), ackB = deferred();
  const pillsA = new PillSet({
    sendQueue, syncConversation: async () => "A",
    async updateModelContext({ content }) {
      events.push("start:a");
      await ackA.promise;
      events.push("finish:a");
      return { content };
    },
  });
  const pillsB = new PillSet({
    sendQueue, syncConversation: async () => "A",
    async updateModelContext({ content }) {
      events.push("start:b");
      await ackB.promise;
      events.push("finish:b");
      return { content };
    },
  });
  pillsA.setConversation("A");
  pillsB.setConversation("A");
  const sendA = pillsA.add(sourcePill);
  await tick();
  assert.deepEqual(events, ["start:a"]);
  pillsA.retire();
  const sendB = pillsB.add(secondPill);
  await tick();
  // B must wait behind A's in-flight update rather than overtaking it.
  assert.deepEqual(events, ["start:a"]);
  ackB.resolve();
  await tick();
  assert.deepEqual(events, ["start:a"]);
  ackA.resolve();
  await Promise.all([sendA, sendB]);
  assert.deepEqual(events, ["start:a", "finish:a", "start:b", "finish:b"]);
});

test("P1-06: commit transport timeout without details never cancels and keeps busy receipt-check affordance", async t => {
  const element = captureFixture(t);
  const root = element(), calls = [], sent = [];
  let attempts = 0, firstDone;
  const waited = new Promise(resolve => { firstDone = resolve; });
  const capture = createCapture({
    root, notify() {}, refresh() {}, syncConversation: async () => "A",
    updateModelContext: ({ content }) => sent.push(content),
    async call(name) {
      calls.push(name);
      if (name === "ingest_begin") return { uploadId: "lost-ack-id" };
      if (name === "ingest_chunk") return { nextOffset: 3 };
      if (name === "detail") return sourcePill;
      if (name === "consumption") return { conversationId: "A", vaultKey: "V", epoch: "E", seq: 1, consumed: [] };
      if (name === "ingest_commit") {
        attempts++;
        if (attempts === 1) {
          firstDone();
          throw new Error("transport timeout");
        }
        return { sha256: sourcePill.sha256, attachAllowed: true, beginConversationId: "A" };
      }
      throw new Error("unexpected " + name);
    },
  });
  capture.setConversation("A");
  const [input, , jobs] = root.children;
  input.files = [new File(["raw"], "sample.png")];
  input.onchange();
  await waited;
  await tick();
  assert.deepEqual(calls, ["ingest_begin", "ingest_chunk", "ingest_commit"]);
  assert.equal(capture.busy, true);
  const action = jobs.children[0].children[2];
  assert.equal(action.textContent, "核对入库状态");
  await action.onclick();
  assert.deepEqual(calls, ["ingest_begin", "ingest_chunk", "ingest_commit", "ingest_commit", "detail", "consumption"]);
  assert.equal(sent.length, 1);
  capture.destroy();
});

test("P2-03: empty-queue pendingHost click marks busy, clear ACK releases busy before render, and busy blocks preview", async t => {
  const hostWait = deferred();
  const observedBusy = [];
  const pills = new PillSet({
    pendingHost: () => hostWait.promise,
    syncConversation: async () => "A",
    updateModelContext: async () => ({}),
    onChange: () => observedBusy.push(pills.busy),
  });
  pills.setConversation("A");
  observedBusy.length = 0;
  const adding = pills.add(sourcePill);
  assert.equal(pills.busy, true);
  assert.equal(observedBusy.at(-1), true);
  hostWait.resolve("A");
  await adding;
  observedBusy.length = 0;
  await pills.clear();
  assert.equal(pills.busy, false);
  assert.equal(observedBusy.at(-1), false, "busy must already be false on the final clear render");

  const n = dom(t);
  const calls = [];
  let isBusy = true;
  const settings = createSettings({
    call: async (name, args) => {
      calls.push([name, args]);
      return { revision: 1, vaultEpoch: 1, vaultDir: "/a", vaultSource: "config", vaultOverridden: false, locale: "zh", hoverDwellMs: 400 };
    },
    blocked: () => isBusy,
    reload() {},
    hostLocale: () => "zh-CN",
    notify() {},
  });
  await settings.observe({ capabilities: { settings: true }, settingsRevision: 1 });
  await settings.show();
  n["vault-dir"].value = "/b";
  settings.refresh();
  assert.equal(n["vault-preview"].disabled, true);
  await n["vault-preview"].onclick();
  assert.deepEqual(calls, [["settings", { action: "get" }], ["settings", { action: "get" }]]);
  isBusy = false;
  settings.refresh();
  assert.equal(n["vault-preview"].disabled, false);
  settings.destroy();
});

test("P2-06: setText clears stale parent empty binding so switching language preserves region text", t => {
  t.after(() => setLocale("zh"));
  setLocale("zh");
  const textNode = { nodeType: 3, textContent: "", data: "", childNodes: [] };
  const badge = {
    nodeType: 1, childNodes: [], firstChild: null,
    get textContent() { return this.firstChild ? this.firstChild.textContent : ""; },
    set textContent(v) {
      if (v === "") {
        this.firstChild = null;
        this.childNodes = [];
      } else {
        textNode.textContent = textNode.data = String(v);
        this.firstChild = textNode;
        this.childNodes = [textNode];
      }
    },
  };
  const doc = { documentElement: { lang: "zh-CN" }, body: { nodeType: 1, childNodes: [badge] } };
  setText(badge, "");
  setText(badge, msg("{0}区", 1));
  assert.equal(badge.textContent, "1区");
  setLocale("en", doc);
  assert.equal(badge.textContent, "1R");
});

test("P1-R02 & P2-N02: terminal commit errors cancel on initial or retry check; aborted commit never cancels; begin offline lock stops transfer", async t => {
  // 1. Initial timeout -> retry check gets SHA256_MISMATCH -> cancels and clears busy.
  const element = captureFixture(t);
  const root = element(), calls = [];
  let attempts = 0, firstDone;
  const waited = new Promise(resolve => { firstDone = resolve; });
  const capture = createCapture({
    root, notify() {}, refresh() {}, syncConversation: async () => "A",
    updateModelContext: () => ({}),
    async call(name) {
      calls.push(name);
      if (name === "ingest_begin") return { uploadId: "retry-mismatch" };
      if (name === "ingest_chunk") return { nextOffset: 3 };
      if (name === "ingest_cancel") return { cancelled: true };
      if (name === "ingest_commit") {
        attempts++;
        if (attempts === 1) {
          firstDone();
          throw new Error("timeout");
        }
        throw Object.assign(new Error("SHA256_MISMATCH"), { code: "SHA256_MISMATCH" });
      }
      throw new Error("unexpected " + name);
    },
  });
  capture.setConversation("A");
  const [input, , jobs] = root.children;
  input.files = [new File(["raw"], "sample.png")];
  input.onchange();
  await waited;
  await tick();
  assert.equal(capture.busy, true);
  await jobs.children[0].children[2].onclick();
  assert.deepEqual(calls, ["ingest_begin", "ingest_chunk", "ingest_commit", "ingest_commit", "ingest_cancel"]);
  assert.equal(capture.busy, false);
  capture.destroy();

  // 2. Deterministic INVALID_IMAGE / CHUNK_SHA256_MISMATCH / UPLOAD_INCOMPLETE cancel immediately.
  for (const code of ["INVALID_IMAGE", "CHUNK_SHA256_MISMATCH", "UPLOAD_INCOMPLETE"]) {
    const seq = [];
    await assert.rejects(uploadFile(new File(["raw"], "bad.png", { type: "image/png" }), "app-picker", {
      signal: new AbortController().signal,
      async call(name) {
        seq.push(name);
        if (name === "ingest_begin") return { uploadId: "u-" + code };
        if (name === "ingest_chunk") return { nextOffset: 3 };
        if (name === "ingest_commit") throw Object.assign(new Error(code), { code });
        if (name === "ingest_cancel") return { cancelled: true };
      },
    }), { code });
    assert.deepEqual(seq, ["ingest_begin", "ingest_chunk", "ingest_commit", "ingest_cancel"]);
  }

  // 3. Aborted signal after commit dispatch must never send ingest_cancel and must preserve commitArgs.
  const aborted = new AbortController(), abortSeq = [];
  let abortErr;
  await assert.rejects(uploadFile(new File(["raw"], "a.png", { type: "image/png" }), "app-picker", {
    signal: aborted.signal,
    async call(name) {
      abortSeq.push(name);
      if (name === "ingest_begin") return { uploadId: "u-abort" };
      if (name === "ingest_chunk") return { nextOffset: 3 };
      if (name === "ingest_commit") {
        aborted.abort();
        throw new Error("transport aborted");
      }
      throw new Error("must not call " + name);
    },
  }), err => {
    abortErr = err;
    return true;
  });
  assert.deepEqual(abortSeq, ["ingest_begin", "ingest_chunk", "ingest_commit"]);
  assert.equal(abortErr?.commitArgs?.uploadId, "u-abort");
  assert.match(abortErr?.commitArgs?.expectedSha256 ?? "", /^[0-9a-f]{64}$/);

  // 4. ingest_begin with lockReleased:false stops immediately without sending chunk/commit/cancel.
  const beginSeq = [];
  await assert.rejects(uploadFile(new File(["raw"], "a.png", { type: "image/png" }), "app-picker", {
    signal: new AbortController().signal,
    async call(name) {
      beginSeq.push(name);
      if (name === "ingest_begin") return { uploadId: "u-lock", lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false };
      throw new Error("must not call " + name);
    },
  }), { code: "CONFIG_LOCK_RECOVERY" });
  assert.deepEqual(beginSeq, ["ingest_begin"]);
});

test("P2-R03 & P2-N02: concurrent failed pendingHost restores idle; settings forwards lock recovery diagnostic across reload", async t => {
  const wait = deferred(), renders = [];
  const pills = new PillSet({
    pendingHost: () => wait.promise,
    syncConversation: async () => "A",
    updateModelContext: async () => ({}),
    onChange: () => renders.push(pills.busy),
  });
  pills.setConversation("A");
  renders.length = 0;
  const first = pills.add(sourcePill), second = pills.add(secondPill);
  wait.reject(new Error("host offline"));
  assert.deepEqual(await Promise.all([first, second]), ["failed", "failed"]);
  assert.equal(pills.busy, false);
  assert.equal(renders.at(-1), false);

  const n = dom(t);
  let reloadArg = null;
  const settings = createSettings({
    call: async (_name, args) => {
      if (args.action === "get") {
        return { revision: 1, vaultEpoch: 1, vaultDir: "/a", vaultSource: "config", vaultOverridden: false, locale: "zh", hoverDwellMs: 400 };
      }
      if (args.action === "preview") return { vaultDir: "/b", kind: "empty", needsCreate: false };
      return {
        revision: 2, vaultEpoch: 2, vaultDir: "/b", vaultSource: "config", vaultOverridden: false,
        locale: "zh", hoverDwellMs: 400, reloadRequired: true, lockReleased: false, lockRecovery: "offline-lock-recovery",
      };
    },
    blocked: () => false,
    reload: notice => { reloadArg = notice; },
    hostLocale: () => "zh-CN",
    notify() {},
  });
  await settings.observe({ capabilities: { settings: true }, settingsRevision: 1 });
  await settings.show();
  n["vault-dir"].value = "/b";
  await n["vault-preview"].onclick();
  await n["vault-switch"].onclick();
  assert.equal(typeof reloadArg, "function");
  assert.match(reloadArg(), /配置锁释放失败/);
  settings.destroy();
});

test("P1-F01, P2-F01 & P2-F05: post-commit abort keeps recovery in active Capture only; pre-commit config lock & settings failure show exact diagnostics; failed manual retry notifies idle", async t => {
  // 1. P1-F01 (active Capture vs destroyed Capture on post-commit abort + transport error).
  for (const destroyMidCommit of [false, true]) {
    const element = captureFixture(t);
    const root = element(), commitCalls = [];
    let capture, firstCommit = deferred();
    capture = createCapture({
      root, notify() {}, refresh() {}, syncConversation: async () => "A",
      updateModelContext: () => ({}),
      async call(name, args) {
        if (name === "ingest_begin") return { uploadId: "u-post-abort" };
        if (name === "ingest_chunk") return { nextOffset: 3 };
        if (name === "ingest_commit") {
          commitCalls.push(args);
          if (commitCalls.length === 1) {
            firstCommit.resolve();
            if (destroyMidCommit) capture.destroy();
            else jobs.children[0].children[2].onclick(); // simulate cancel click racing commit
            throw new Error("transport lost");
          }
          return {
            sha256: "a".repeat(64), bytes: 3, blobPath: "/v/a.png", deduplicated: false, seenCount: 1,
            beginConversationId: "A", attachAllowed: true, noteCommitted: true,
          };
        }
        if (name === "detail") return { ...sourcePill, sha256: "a".repeat(64) };
        throw new Error("unexpected " + name);
      },
    });
    capture.setConversation("A");
    t.after(() => capture.destroy());
    const [input, , jobs] = root.children;
    input.files = [new File(["raw"], "a.png", { type: "image/png" })];
    input.onchange();
    await firstCommit.promise;
    await tick();
    if (destroyMidCommit) {
      assert.equal(capture.busy, false);
      assert.notEqual(jobs.children[0].children[2].textContent, "核对入库状态");
    } else {
      assert.equal(capture.busy, true);
      assert.equal(jobs.children.length, 1);
      assert.equal(jobs.children[0].children[2].textContent, "核对入库状态");
      await jobs.children[0].children[2].onclick();
      assert.equal(commitCalls.length, 2);
      assert.deepEqual(commitCalls[1], commitCalls[0]);
      assert.equal(commitCalls[1].uploadId, "u-post-abort");
      assert.match(commitCalls[1].expectedSha256 ?? "", /^[0-9a-f]{64}$/);
      assert.equal(capture.selection("a".repeat(64)).fullIndex, 1);
      capture.destroy();
    }
  }

  // 2. P2-F01 (Capture pre-commit config lock shows CONFIG_LOCK_RECOVERY, NOT "Commit unconfirmed").
  {
    const element = captureFixture(t);
    const root = element();
    const began = deferred();
    const capture = createCapture({
      root, notify() {}, refresh() {}, syncConversation: async () => "A",
      updateModelContext: () => ({}),
      async call(name) {
        if (name === "ingest_begin") {
          began.resolve();
          return { uploadId: "u-lock", lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false };
        }
        throw new Error("unexpected " + name);
      },
    });
    capture.setConversation("A");
    const [input, , jobs] = root.children;
    input.files = [new File(["raw"], "a.png", { type: "image/png" })];
    input.onchange();
    await began.promise;
    await tick();
    const statusText = jobs.children[0].children[1].textContent;
    assert.match(statusText, /配置锁释放失败/);
    assert.doesNotMatch(statusText, /提交状态待核对|Commit unconfirmed/);
    capture.destroy();
  }

  // 3. P2-F01 (Settings failure preserves both primary CONFIG_CONFLICT and config lock recovery guidance).
  {
    const n = dom(t);
    const settings = createSettings({
      call: async (_name, args) => {
        if (args.action === "get") {
          return { revision: 1, vaultEpoch: 1, vaultDir: "/a", vaultSource: "config", vaultOverridden: false, locale: "zh", hoverDwellMs: 400 };
        }
        throw Object.assign(new Error("CONFIG_CONFLICT"), {
          code: "CONFIG_CONFLICT",
          details: { code: "CONFIG_CONFLICT", lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false },
        });
      },
      blocked: () => false, reload() {}, hostLocale: () => "zh-CN", notify() {},
    });
    await settings.observe({ capabilities: { settings: true }, settingsRevision: 1 });
    await settings.show();
    n["locale"].value = "en";
    await n["locale"].onchange();
    assert.match(n["settings-status"].textContent, /设置已更改/);
    assert.match(n["settings-status"].textContent, /配置锁释放失败/);
    settings.destroy();
  }

  // 4. P2-F05 (manual retry attachReceipt detail() failure notifies idle state so Settings re-enables).
  {
    const element = captureFixture(t);
    const root = element();
    let detailCalls = 0, capture;
    const firstDetail = deferred(), secondDetail = deferred(), busyEvents = [];
    capture = createCapture({
      root, notify() {}, refresh() {}, syncConversation: async () => "A",
      updateModelContext: () => ({}),
      onSelection: () => { if (capture) busyEvents.push(capture.busy); },
      async call(name) {
        if (name === "ingest_begin") return { uploadId: "u-retry-detail" };
        if (name === "ingest_chunk") return { nextOffset: 3 };
        if (name === "ingest_commit") {
          return {
            sha256: "b".repeat(64), bytes: 3, blobPath: "/v/b.png", deduplicated: false, seenCount: 1,
            beginConversationId: "A", attachAllowed: true, noteCommitted: true,
          };
        }
        if (name === "detail") {
          detailCalls++;
          if (detailCalls === 1) {
            firstDetail.resolve();
            throw new Error("detail fail 1");
          }
          await secondDetail.promise;
          throw new Error("detail fail 2");
        }
        throw new Error("unexpected " + name);
      },
    });
    capture.setConversation("A");
    const [input, , jobs] = root.children;
    input.files = [new File(["raw"], "b.png", { type: "image/png" })];
    input.onchange();
    await firstDetail.promise;
    await tick();
    assert.equal(detailCalls, 1);
    assert.equal(capture.busy, false);
    busyEvents.length = 0;
    const retryPromise = jobs.children[0].children[2].onclick();
    assert.equal(capture.busy, true);
    assert.equal(busyEvents.at(-1), true);
    secondDetail.resolve();
    await retryPromise;
    assert.equal(detailCalls, 2);
    assert.equal(capture.busy, false);
    assert.equal(busyEvents.at(-1), false);
    capture.destroy();
  }
});

test("pills: post-mutation supersession on setFull still resolves ok:true while pre-mutation supersession stays ok:false", async () => {
  let firstSend;
  const pills = drafts(() => {
    if (!firstSend) {
      return new Promise(resolve => { firstSend = () => resolve({}); });
    }
    return {};
  });
  const a = { ...screenshot, sha256: "a".repeat(64) };
  const b = { ...screenshot, sha256: "b".repeat(64) };
  const c = { ...screenshot, sha256: "c".repeat(64) };
  const pending = pills.setFull([a, b], true);
  await tick();
  const newer = pills.add(c);
  firstSend();
  const [r1, r2] = await Promise.all([pending, newer]);
  assert.equal(r1.changed, true);
  assert.equal(r1.ok, true, "superseded send after mutating draft must not surface a spurious error toast");
  assert.equal(r2, "attached");
});
