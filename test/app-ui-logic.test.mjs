import assert from "node:assert/strict";
import { File } from "node:buffer";
import { createHash, randomBytes, webcrypto } from "node:crypto";
import test from "node:test";
import { displayBoxToOrigRect, displaySize, imageMatrix, origRectToDisplayRect } from "../app/coords.mjs";
import { makePill, pillLabel, PillSet } from "../app/pills.mjs";
import { chunkDigest, uploadFile } from "../app/upload.mjs";
import { createCapture } from "../app/capture.mjs";
import { createViewer } from "../app/viewer.mjs";
import { setImmediate as tick } from "node:timers/promises";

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

test("pills: human labels use sanitized title precedence and truncate without splitting Unicode", () => {
  const input = { ...sourcePill, userTitle: " \n  文\u202e本\u0000\t ", aiTitle: "AI", originalName: "上传.png" };
  assert.equal(pillLabel(input), "🖼 文 本");
  assert.equal(pillLabel({ ...input, userTitle: "\0\u009F" }, 1), "▣ AI · 区域1");
  assert.equal(pillLabel({ ...sourcePill, originalName: "原名" }), "🖼 原名");
  assert.equal(pillLabel(sourcePill), "🖼 图像.png");
  assert.equal(pillLabel({ ...sourcePill, originalNames: [] }), "🖼 111111111111");
  const long = pillLabel({ ...input, userTitle: "📸".repeat(100) }, 2);
  assert.equal([...long].length, 48);
  assert.match(long, /^▣ 📸+… · 区域2$/u);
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
  assert.deepEqual(calls[7].map(block => block.text), pills.items.map(pill => pill.text));
  assert.ok(calls[7].every(block => block.type === "text"));
  assert.equal(calls[7][1].text, makePill(other).text);
  assert.equal(calls[7][2]._meta.label, "▣ 图像.png · 区域1");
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
  assert.deepEqual(confirmed.items, [makePill(sourcePill)]);
});

test("pills: drafts are conversation-local and switching back never implicitly attaches old context", async () => {
  const calls = [];
  const pills = drafts(params => calls.push(params));
  await pills.add(sourcePill);
  pills.setConversation("B");
  assert.deepEqual(pills.items, []);
  await pills.add(sourcePill, pixelBox);
  pills.setConversation("A");
  assert.deepEqual(pills.items, [makePill(sourcePill)]);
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
    for (const title of ["框选", "挂载区域", "1:1 局部"]) assert.ok(!nodes.some(n => n.title === title));
    const pointer = { pointerId: 1, button: 0, target: stage, shiftKey: true, preventDefault() {} };
    stage.onpointerdown({ ...pointer, clientX: 40, clientY: 40 });
    assert.equal(stage.dataset.drag, "pan");
    stage.onpointerup({ ...pointer, clientX: 80, clientY: 80 });
    nodes.find(n => n.className === "viewer-card").onclick();
    await tick();
    assert.ok(nodes.find(n => n.className === "viewer-outline").hidden);
    assert.equal(await pills.add(detail, pixelBox), "unsupported");
    const whole = nodes.find(n => n.title === "挂载整图");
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

function captureFixture(t) {
  const element = () => ({
    children: [], dataset: {}, setAttribute() {}, remove() { this.removed = true; },
    append(...children) { this.children.push(...children); }, replaceChildren(...children) { this.children = children; },
  });
  const document = { createElement: element, createElementNS: element, addEventListener() {} };
  for (const [key, value] of Object.entries({ document, crypto: webcrypto })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  return element;
}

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
      action.onclick(); // no double dispatch while waiting for a reply
      await check;
    }
    assert.deepEqual(commits, Array.from({ length: 4 }, () => ({
      uploadId: "retained-id", expectedSha256: digestBytes("raw"),
    })));
    assert.deepEqual(calls, ["ingest_begin", "ingest_chunk", ...Array(4).fill("ingest_commit"),
      ...(scenario === "normal" ? ["detail"] : [])]);
    if (scenario === "normal") {
      assert.equal(row.removed, true);
      assert.deepEqual(sent.map(items => items.length), [1]);
    } else {
      assert.match(message.textContent, scenario === "clear" ? /已清空，未挂载/ : /对话已切换，未挂载/);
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
