import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createEdits } from "../app/edits.mjs";
import { dom } from "./app-fixture.mjs";

const hex = i => i.toString(16).padStart(64, "0");
const note = (i, extra) => ({
  sha256: hex(i), recordId: hex(i + 100), noteRev: hex(i + 200), metadataTruncated: {},
  tags: [], projects: ["Retain me"], summary: "Protected", aiTitle: "AI", originalNames: ["file.png"], ...extra,
});
const read = ({ sha256 }) => ["detail", { sha256, obsLimit: 1 }];
const write = ({ sha256, noteRev }, patch) =>
  ["manage", { action: "patchMetadata", sha256, expectedRev: noteRev, patch }];
const fail = (code, fields) => { throw Object.assign(new Error(code), { code, details: { code, ...fields } }); };
const committed = { changed: true, noteCommitted: true, indexUpdated: true };
const key = (input, key = "Enter", isComposing = false) =>
  input.onkeydown({ key, isComposing, preventDefault() {}, stopPropagation() {} });
const type = (input, value) => { input.value = value; input.oninput?.({ target: input }); };
const text = node => [node.textContent, ...node.children.map(text)].join(" ");
const child = (node, match) => match(node) ? node : node.children.map(el => child(el, match)).find(Boolean);
const has = cls => el => el.className?.split(" ").includes(cls);
const inline = card => child(card.tile, has("tile-rename-input"));
const counts = notices => notices.at(-1).match(/\d+/g).map(Number);

function setup(t, ...notes) {
  dom(t);
  const mount = new AbortController(), calls = [], notices = [], saved = [];
  const state = {
    enabled: true, suppressed: 0,
    read: ({ sha256 }) => structuredClone(notes.find(n => n.sha256 === sha256)),
    write: () => committed,
  };
  const cards = notes.map(({ sha256, recordId }) => {
    const tile = document.createElement("article"), opener = document.createElement("button");
    const titleEl = document.createElement("span");
    opener.className = "tile-open";
    titleEl.textContent = "Formatted fallback";
    opener.append(titleEl);
    tile.append(opener);
    document.body.append(tile);
    return { id: sha256, sha256, tile, titleEl, opener, item: { sha256, recordId, userTitle: "stale" } };
  });
  const edits = createEdits({
    signal: mount.signal, isEnabled: () => state.enabled,
    notify: label => notices.push(typeof label === "function" ? label() : label),
    onMetadataSaved: (...args) => saved.push(args),
    suppressPreview() { state.suppressed++; return () => state.suppressed--; },
    async call(tool, args, signal) {
      calls.push([tool, structuredClone(args)]);
      return tool === "detail" ? state.read(args, signal) : state.write(args, signal);
    },
  });
  t.after(edits.destroy);
  async function rename(card = cards[0]) {
    await edits.rename(card);
    return inline(card);
  }
  function tags(items = cards.map(c => c.item)) {
    edits.addTags(items, cards[0].opener);
    const dialogs = document.body.children.filter(el => el.tagName === "DIALOG" && el.open);
    assert.equal(dialogs.length, 1);
    const [dialog] = dialogs;
    const input = child(dialog, el => el.tagName === "TEXTAREA");
    const save = child(dialog, has("primary"));
    type(input, "new");
    return { dialog, input, save };
  }
  return { edits, cards, state, calls, notices, saved, mount, rename, tags };
}

test("F2 starts from raw detail only, even on an album card, and Escape restores the opener", async t => {
  const original = note(1);
  const { cards: [card], state, calls, edits, rename } = setup(t, original);
  card.album = true;
  const input = await rename();
  assert.equal(input.tagName, "INPUT");
  assert.equal(card.tile.dataset.renaming, "true");
  assert.equal(input.style.top, undefined);
  assert.equal(input.style.left, undefined);
  assert.equal(input.style.width, undefined);
  const css = readFileSync(new URL("../app/viewer.css", import.meta.url), "utf8");
  assert.match(css, /\.tile\[data-renaming\] \.tile-actions\s*\{\s*display:\s*none/);
  assert.match(css, /\.tile\[data-renaming\] :is\(\.tile-title-row,\.tile-chip\)\s*\{\s*visibility:\s*hidden/);
  assert.match(css, /\[data-layout=album\] \.tile-rename-input\s*\{[^}]*bottom:\s*3px/);
  assert.ok(card.tile.children.includes(input));
  assert.ok(!card.opener.contains(input));
  assert.equal(input.value, "Formatted fallback");
  assert.equal(input.placeholder, "留空恢复自动命名");
  assert.equal(edits.isEditing(), true);
  assert.equal(state.suppressed, 1);
  type(input, "discard");
  key(input, "Escape");
  assert.equal(document.activeElement, card.opener);
  assert.equal(card.tile.dataset.renaming, undefined);
  assert.equal(inline(card), undefined);
  assert.equal(edits.isEditing(), false);
  assert.equal(state.suppressed, 0);
  input.onblur?.();
  await tick();
  assert.deepEqual(calls, [read(original)]);
  const unchanged = await rename();
  assert.equal(unchanged.value, "Formatted fallback");
  key(unchanged, "Enter");
  await tick();
  assert.equal(edits.isEditing(), false);
  assert.deepEqual(calls, [read(original), read(original)]);
  const cleared = await rename();
  type(cleared, "");
  key(cleared, "Enter");
  await tick();
  assert.equal(edits.isEditing(), false);
  assert.deepEqual(calls, [read(original), read(original), read(original)]);
});

test("UX-P2-01: List F2 overlays just the title column without releasing action widths", async t => {
  const { cards: [card], rename } = setup(t, note(1));
  const list = document.createElement("div"), row = document.createElement("span");
  list.dataset.layout = "list";
  document.body.append(list);
  list.append(card.tile);
  row.className = "tile-title-row";
  row.offsetLeft = 48;
  row.offsetTop = 14;
  row.offsetWidth = 180;
  card.titleEl.offsetTop = 14;
  card.opener.append(row);
  row.append(card.titleEl);
  let input = await rename();
  assert.equal(input.style.top, "13px");
  assert.equal(input.style.left, "44px");
  assert.equal(input.style.width, "188px");
  key(input, "Escape");
  row.offsetWidth = 70;
  input = await rename();
  assert.equal(input.style.width, "120px");
  key(input, "Escape");
  list.dataset.layout = "grid";
  input = await rename();
  assert.equal(input.style.left, undefined);
  assert.equal(input.style.width, undefined);
  assert.equal(input.style.top, "11px");

  const css = readFileSync(new URL("../app/viewer.css", import.meta.url), "utf8");
  const actions = css.match(/\[data-layout=list\] \.tile\[data-renaming\] \.tile-actions\s*\{([^}]*)\}/)[1];
  assert.match(actions, /display:\s*flex/);
  assert.match(actions, /visibility:\s*hidden/);
  assert.match(actions, /pointer-events:\s*none/);
});

test("UX-P1-01: a pending rename never takes focus back from the newly clicked card", async t => {
  const { cards: [a, b], rename, state, saved } = setup(t, note(1), note(2));
  let release;
  state.write = () => new Promise(resolve => { release = () => resolve(committed); });
  const input = await rename(a);
  type(input, "Saved");
  const saving = key(input);
  await tick();
  b.opener.focus();
  release();
  await saving;
  assert.equal(saved.length, 1);
  assert.equal(document.activeElement, b.opener);
});

test("IME confirmation never submits; a 160-code-point title commits once on Enter + blur", async t => {
  const original = note(1, { userTitle: "Raw" });
  const { state, rename, calls, saved, edits, cards: [card] } = setup(t, original);
  card.titleEl.offsetTop = 76;
  const input = await rename(), value = "🌱".repeat(160);
  assert.equal(input.style.top, "73px");
  assert.equal(input.value, "Raw");
  type(input, "typing");
  input.oncompositionstart();
  key(input);
  input.oncompositionend();
  key(input, "Enter", true);
  input.onkeydown({ key: "Enter", keyCode: 229 });
  await tick();
  assert.deepEqual(calls, [read(original)]);
  type(input, value + "a");
  key(input);
  await tick();
  assert.deepEqual(calls, [read(original)]);
  assert.equal(edits.isEditing(), true);
  const fresh = { ...original, userTitle: value, noteRev: hex(900) };
  state.read = () => fresh;
  type(input, "  " + value + " ");
  key(input);
  input.onblur();
  await tick();
  assert.deepEqual(calls, [read(original), write(original, { userTitle: value }), read(original)]);
  assert.deepEqual(saved, [[fresh]]);
  assert.equal(state.suppressed, 0);
  assert.equal(edits.isEditing(), false);
  assert.equal(document.activeElement, card.opener);
});

test("outside blur skips unchanged input but blanking a custom title clears only userTitle", async t => {
  const original = note(1, { userTitle: "Custom" });
  const { state, rename, calls, saved } = setup(t, original);
  (await rename()).onblur();
  await tick();
  assert.deepEqual(calls, [read(original)]);
  const input = await rename();
  const fresh = { ...original, userTitle: "", noteRev: hex(301) };
  state.read = () => fresh;
  type(input, "   ");
  input.onblur();
  await tick();
  assert.deepEqual(calls, [read(original), read(original), write(original, { userTitle: "" }), read(original)]);
  assert.deepEqual(saved, [[fresh]]);
});

test("F2 refuses a replaced record, missing identity/revision, or truncated title", async t => {
  const original = note(1);
  const { state, rename, edits, calls } = setup(t, original);
  const cases = [{ sha256: hex(5) }, { recordId: hex(6) }, { recordId: undefined },
    { noteRev: undefined }, { noteRev: "short" }, { metadataTruncated: { userTitle: true } }];
  for (const invalid of cases) {
    state.read = () => ({ ...original, ...invalid });
    assert.equal(await rename(), undefined);
    assert.equal(edits.isEditing(), false);
    assert.equal(state.suppressed, 0);
  }
  assert.deepEqual(calls, cases.map(() => read(original)));
});

test("replacement F2 retires both an unresolved detail and a modified draft without a write", async t => {
  const a = note(1), b = note(2);
  const { cards, state, rename, calls } = setup(t, a, b);
  let release;
  state.read = () => new Promise(resolve => { release = resolve; });
  const pending = rename();
  await tick();
  state.read = () => b;
  const current = await rename(cards[1]);
  release(a);
  assert.equal(await pending, undefined);
  assert.equal(inline(cards[1]), current);
  type(current, "draft");
  state.read = () => a;
  assert.ok(await rename());
  current.onblur?.();
  await tick();
  assert.equal(inline(cards[1]), undefined);
  assert.deepEqual(calls, [read(a), read(b), read(a)]);
});

for (const reason of ["cancel", "destroy", "mount abort", "capability loss"]) {
  test("no deferred blur save after " + reason, async t => {
    const original = note(1);
    const { edits, rename, mount, calls, state, cards } = setup(t, original);
    state.enabled = false;
    assert.equal(await rename(), undefined);
    edits.addTags([cards[0].item], cards[0].opener);
    assert.ok(!document.body.children.some(el => el.open));
    state.enabled = true;
    const input = await rename();
    type(input, "discard");
    const staleBlur = input.onblur;
    const pending = staleBlur();
    if (reason === "mount abort") mount.abort();
    else if (reason === "capability loss") state.enabled = false;
    else edits[reason]();
    staleBlur();
    await pending;
    await tick();
    assert.deepEqual(calls, [read(original)]);
    assert.equal(edits.isEditing(), false);
    assert.equal(state.suppressed, 0);
  });
}

test("NOTE_CONFLICT displays the latest title but preserves the draft until explicit Enter", async t => {
  const original = note(1, { userTitle: "Old" });
  const latest = { ...original, userTitle: "Other pane", noteRev: hex(901) };
  const { state, rename, notices, saved, calls, cards } = setup(t, original);
  const input = await rename();
  state.write = () => fail("NOTE_CONFLICT", { noteRev: latest.noteRev });
  state.read = () => latest;
  type(input, "Mine");
  key(input);
  await tick();
  assert.equal(inline(cards[0]).value, "Mine");
  assert.match([...notices, text(document.body)].join(" "), /Other pane/);
  input.onblur();
  await tick();
  assert.deepEqual(calls, [read(original), write(original, { userTitle: "Mine" }), read(original)]);
  assert.deepEqual(saved, []);
  const fresh = { ...latest, userTitle: "Mine", noteRev: hex(902) };
  state.write = () => committed;
  state.read = () => fresh;
  key(input);
  await tick();
  assert.deepEqual(calls.slice(3), [write(latest, { userTitle: "Mine" }), read(original)]);
  assert.deepEqual(saved, [[fresh]]);
});

test("conflict refresh failure leaves Enter as a read-only retry before reconfirming", async t => {
  const original = note(1);
  const latest = { ...original, userTitle: "Their title", noteRev: hex(333) };
  const { state, calls, saved, rename, notices } = setup(t, original);
  const input = await rename();
  type(input, "Draft");
  state.write = () => fail("NOTE_CONFLICT");
  state.read = () => fail("OFFLINE");
  await key(input);
  state.read = () => latest;
  await key(input);
  assert.equal(input.value, "Draft");
  assert.match(notices.at(-1), /Their title/);
  await input.onblur();
  assert.deepEqual(calls, [read(original), write(original, { userTitle: "Draft" }), read(original), read(original)]);
  state.write = () => ({ ok: true });
  const fresh = { ...latest, userTitle: "Draft", noteRev: hex(334) };
  state.read = () => fresh;
  await key(input);
  assert.deepEqual(calls.slice(4), [write(latest, { userTitle: "Draft" }), read(original)]);
  assert.deepEqual(saved, [[fresh]]);
});

for (const [label, receipt, expected] of [
  ["ordinary receipt", () => committed, /已保存.*刷新失败/],
  ["index stale", () => ({ ...committed, indexUpdated: false }), /重建索引/],
  ["pending recovery", () => fail("PENDING_RECOVERY", { noteCommitted: true, pendingRecovery: true }), /重建索引/],
  ["recovery code", () => fail("VAULT_RECOVERY", { noteCommitted: true }), /重建索引/],
  ["lock failure before index", () => ({ ...committed, lockReleased: false, indexUpdated: false }), /离线恢复/],
]) {
  test("G-P1-03: failed readback never masks a committed rename or permits replay: " + label, async t => {
    const original = note(1);
    const { state, rename, calls, notices, edits } = setup(t, original);
    const input = await rename();
    state.write = receipt;
    state.read = () => fail("PENDING_RECOVERY");
    type(input, "Saved");
    const staleBlur = input.onblur;
    key(input);
    await tick();
    assert.equal(notices.length, 1);
    assert.match(notices[0], expected);
    assert.equal(edits.isEditing(), false);
    staleBlur();
    await tick();
    assert.deepEqual(calls, [read(original), write(original, { userTitle: "Saved" }), read(original)]);
  });
}

test("a committed refresh survives retirement of its card but cannot close a newer edit", async t => {
  const first = note(1), second = note(2);
  const { state, rename, cards, saved } = setup(t, first, second);
  const input = await rename();
  type(input, "Saved");
  const readNote = state.read;
  let finish;
  state.read = () => new Promise(resolve => { finish = resolve; });
  const commit = key(input);
  await tick();
  state.read = readNote;
  const newer = await rename(cards[1]);
  const fresh = { ...first, userTitle: "Saved", noteRev: hex(905) };
  finish(fresh);
  await commit;
  assert.deepEqual(saved, [[fresh]]);
  assert.equal(inline(cards[1]), newer);
});

test("batch tags: live Unicode validation, serial visual order, lossless folding, conflicts and one refresh", async t => {
  const max = "🌱".repeat(48), additions = ["Blue", max, "x", "y"];
  const a = note(1, { tags: ["Straße", "Kelvin", "Keep, me"] });
  const b = note(2), c = note(3, { tags: ["STRASSE", "kelvin", ...additions] }), d = note(4);
  const { tags, state, calls, notices, saved } = setup(t, a, b, c, d);
  const { input, save, dialog } = tags([a, b, { ...a }, c, d]);
  const before = text(dialog);
  type(input, max + "🌱");
  assert.ok(save.disabled || text(dialog) !== before, "invalid input gets immediate feedback");
  await save.onclick();
  assert.deepEqual(calls, []);
  type(input, " STRASSE,kelvin,Blue blue\n" + max + "\tx y ");
  assert.ok(!save.disabled);
  let release;
  state.write = ({ sha256 }) => {
    if (sha256 === b.sha256) return fail("NOTE_CONFLICT");
    if (sha256 === a.sha256) return new Promise(resolve => { release = resolve; });
    return committed;
  };
  const pending = save.onclick();
  await tick();
  assert.deepEqual(calls, [read(a), write(a, { tags: [...a.tags, ...additions] })]);
  assert.deepEqual(saved, []);
  release(committed);
  await pending;
  await tick();
  const merged = ["STRASSE", "kelvin", ...additions];
  assert.deepEqual(calls.slice(2), [read(b), write(b, { tags: merged }), read(c), read(d), write(d, { tags: merged })]);
  assert.deepEqual(counts(notices), [2, 1, 1, 0, 0]);
  assert.deepEqual(saved, [[]]);
});

test("never truncate, normalize, or overwrite damaged or stale tag lists; exactly 64 is valid", async t => {
  const full = Array.from({ length: 64 }, (_, i) => "tag" + i);
  const damaged = [[""], [" padded"], ["x", "X"], ["a\u2067b"], [null], ["../path"], ["🌱".repeat(49)], full];
  const invalid = damaged.map((tags, i) => note(i, { tags }));
  invalid.push(note(20, { metadataTruncated: { tags: true } }), note(21), note(22), note(23));
  const valid = note(30, { tags: full.slice(1), metadataTruncated: { projects: true } });
  const { tags, state, calls, saved, notices } = setup(t, ...invalid, valid);
  Object.assign(invalid.at(-1), { recordId: hex(999) });
  Object.assign(invalid.at(-2), { noteRev: undefined });
  const readNote = state.read;
  state.read = args => args.sha256 === invalid.at(-3).sha256 ? note(99) : readNote(args);
  await tags().save.onclick();
  await tick();
  assert.deepEqual(calls, [...invalid.map(read), read(valid), write(valid, { tags: [...valid.tags, "new"] })]);
  assert.deepEqual(counts(notices), [1, 0, 0, invalid.length, 0]);
  assert.deepEqual(saved, [[]]);
});

for (const [reason, respond, success] of [
  ["PENDING_RECOVERY", () => fail("PENDING_RECOVERY", { noteCommitted: true, pendingRecovery: true }), 1],
  ["lock release", () => ({ ...committed, lockReleased: false }), 1],
  ["vault change", () => fail("VAULT_CHANGED"), 0],
  ["host change", () => fail("HOST_CHANGED"), 0],
  ["revocation", () => fail("GOVERNANCE_DISABLED"), 0],
]) {
  test("batch tags stop on " + reason + " and preserve committed facts", async t => {
    const first = note(1);
    const { tags, calls, state, notices, saved } = setup(t, first, note(2), note(3));
    state.write = respond;
    await tags().save.onclick();
    await tick();
    assert.deepEqual(calls, [read(first), write(first, { tags: ["new"] })]);
    assert.deepEqual(saved, success ? [[]] : []);
    assert.equal(counts(notices)[0], success);
    assert.equal(counts(notices).at(-1), 2);
  });
}

test("capability loss during a batch detail read blocks the corresponding write", async t => {
  const first = note(1);
  const { tags, state, calls, saved } = setup(t, first, note(2));
  state.read = () => { state.enabled = false; return first; };
  await tags().save.onclick();
  await tick();
  assert.deepEqual(calls, [read(first)]);
  assert.deepEqual(saved, []);
});

test("committed errors without a stop flag count once; no-op batches do not refresh", async t => {
  const first = note(1), second = note(2);
  const { tags, state, calls, saved, notices } = setup(t, first, second);
  state.write = ({ sha256 }) => sha256 === first.sha256
    ? fail("NOTE_COMMIT_FAILED", { noteCommitted: true }) : { ok: true };
  const { save } = tags();
  const running = save.onclick();
  await save.onclick();
  await running;
  assert.deepEqual(counts(notices), [2, 0, 0, 0, 0]);
  first.tags = second.tags = ["NEW"];
  await tags().save.onclick();
  assert.deepEqual(calls, [read(first), write(first, { tags: ["new"] }), read(second),
    write(second, { tags: ["new"] }), read(first), read(second)]);
  assert.deepEqual(counts(notices), [0, 2, 0, 0, 0]);
  assert.deepEqual(saved, [[]]);
});

test("missing metadataTruncated is rejected", async t => {
  const missing = note(1);
  delete missing.metadataTruncated;
  const { rename, notices, calls } = setup(t, missing);
  await rename();
  assert.equal(calls.length, 1);
  assert.match(notices.at(-1), /无法读取图片详情/);
});

test("mid-read batch cancel counts remaining items as not run", async t => {
  const n1 = note(1), n2 = note(2), n3 = note(3);
  const ctx = setup(t, n1, n2, n3);
  let abortRead;
  ctx.state.read = (args, signal) => {
    if (args.sha256 === n2.sha256) {
      return new Promise((_, reject) => {
        abortRead = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        signal?.addEventListener("abort", abortRead, { once: true });
      });
    }
    return args.sha256 === n1.sha256 ? n1 : n3;
  };
  const { save } = ctx.tags();
  const running = save.onclick();
  await tick();
  await tick();
  ctx.edits.cancel();
  await running;
  assert.deepEqual(counts(ctx.notices), [1, 0, 0, 0, 2], "aborted in-flight read counts as not run, not skipped");
});
