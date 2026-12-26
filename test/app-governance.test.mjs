import assert from "node:assert/strict";
import { File } from "node:buffer";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { App } from "@modelcontextprotocol/ext-apps";
import { createCaller } from "../app/bridge.mjs";
import { createCapture } from "../app/capture.mjs";
import { createDeleteCoordinator } from "../app/delete.mjs";
import { createThumbnails } from "../app/gallery.mjs";
import { createAliasEditor } from "../app/governance.mjs";
import { bindPreview, dismissPreview, HOVER_DWELL_MS, setHoverDwellMs } from "../app/hover-preview.mjs";
import { PillSet } from "../app/pills.mjs";
import { dom, find, fire, image, mountApp, project, root, selectCard, thread } from "./app-fixture.mjs";
import { upgradeCases, upgradeVault } from "./upgrade-vault.mjs";

for (const release of upgradeCases) {
  test(`${release.version} vault → 0.5.3 governance → verify, rebuild-index, verify leaves surviving bytes intact`,
    t => upgradeVault(t, release));
}

const sha = image.sha256;
const target = { ...image, pixelOpsSupported: true, format: "png" };
const other = { ...target, sha256: "b".repeat(64) };
const roi = { x: 1, y: 2, w: 10, h: 10 };
const ok = data => ({ content: [], structuredContent: { ok: true, data } });
const digest = c => c.repeat(64);
function gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

test("UX-P2-03: cancelling delete returns focus to the requested control or the original opener", async t => {
  dom(t);
  const opener = document.createElement("button"), tile = document.createElement("button");
  document.body.append(opener, tile);
  const held = gate();
  const deletion = createDeleteCoordinator({ call: () => held.promise, paneId: "pane", canDelete: true });
  const pending = deletion.open({ sha256: sha, opener, returnFocus: tile });
  const dialog = find(document.body, "delete-dialog");
  assert.equal(document.activeElement, find(dialog, "btn delete-cancel"));
  fire(dialog, "cancel");
  assert.equal(dialog.open, false);
  assert.equal(document.activeElement, tile);
  assert.deepEqual(tile.focusOptions, { preventScroll: true });
  held.release();
  await pending;
  assert.equal(document.activeElement, tile);

  await deletion.open({ sha256: sha, opener });
  find(document.body, "btn delete-cancel").click();
  assert.equal(document.activeElement, opener);
});

for (const key of ["ArrowLeft", "Escape"]) {
  test("UX-P2-05: a visible hover preview passes Alt+Left through but consumes Escape: " + key, t => {
    dom(t);
    setHoverDwellMs(HOVER_DWELL_MS);
    t.after(() => dismissPreview());
    const anchor = document.createElement("button");
    document.body.append(anchor);
    document.elementFromPoint = () => anchor;
    const create = document.createElement;
    document.createElement = tag => {
      const node = create(tag);
      if (tag === "canvas") node.getContext = () => ({ drawImage() {} });
      return node;
    };
    let dwell;
    t.mock.method(globalThis, "setTimeout", fn => { dwell = fn; });
    bindPreview(anchor, image, image.title, () => ({ img: { naturalWidth: 40, naturalHeight: 20 } }));
    fire(anchor, "pointerenter", { pointerType: "mouse", clientX: 1, clientY: 2 });
    dwell();
    assert.ok(find(document.body, "hover-preview"));
    const underlying = t.mock.fn();
    window.addEventListener("keydown", underlying);
    const event = fire(window, "keydown", { key, altKey: key === "ArrowLeft" });
    assert.equal(find(document.body, "hover-preview"), undefined);
    assert.equal(event.defaultPrevented, key === "Escape");
    assert.equal(underlying.mock.callCount(), key === "Escape" ? 0 : 1);
  });
}

test("UX-P2-06: unchanged aliases close without writes, notifications or refreshes", async t => {
  dom(t);
  const call = t.mock.fn(), notify = t.mock.fn(), refresh = t.mock.fn();
  const editor = createAliasEditor(call, notify, refresh);
  for (const [alias, draft] of [["Saved", "Saved"], [" Saved ", "  Saved"], [undefined, "  "]]) {
    editor.edit({ ...thread, alias }, 2);
    const dialog = find(document.body, "alias-dialog");
    find(dialog, "alias-input").value = draft;
    await find(dialog, "btn primary alias-save").click();
    assert.equal(dialog.open, false);
    assert.equal(find(document.body, "alias-dialog"), undefined);
  }
  for (const fn of [call, notify, refresh]) assert.equal(fn.mock.callCount(), 0);
});

function queueFixture() {
  const state = { generation: 0, host: "A", updates: [], ids: new Map([[sha, digest("c")], [other.sha256, digest("d")]]) };
  const pills = new PillSet({
    updateModelContext: async ({ content }) => { state.updates.push(content); return {}; },
    syncConversation: async () => {
      await pills.setDeleteGen(state.generation);
      return "A";
    },
    async readConsumption({ items, checkRecords }) {
      if (checkRecords) {
        if (state.fail) throw new Error("DELETE_PENDING");
        if (state.hold) { state.started.release(); await state.hold.promise; }
      }
      return { conversationId: state.host, seq: 1, epoch: "e", vaultKey: "v",
        consumed: items.map(() => null), deleteGen: state.generation, recordIds: items.map(i => state.ids.get(i.sha256) ?? null) };
    },
  });
  pills.setConversation("A");
  pills.setDeleteGen(0);
  return { state, pills };
}

test("a first selection made across an unrelated delete uses the card identity, not the older open generation", async () => {
  const { pills, state } = queueFixture();
  state.generation++;
  state.ids.delete(sha);
  assert.equal(await pills.add({ ...other, recordId: state.ids.get(other.sha256) }), "attached");
  assert.equal(state.updates.length, 1);
  assert.ok(state.updates[0][0].text.includes(other.sha256));
});

test("a missing generation is not a deletion; a failed pending scan is retried at the next same-generation open", async () => {
  const { pills, state } = queueFixture();
  await pills.add(target);
  await pills.add(other);
  state.generation = undefined;
  assert.equal(await pills.retry(), "failed");
  assert.equal(pills.size, 2);
  state.ids.set(sha, digest("f"));
  state.generation = 1;
  state.fail = true;
  await assert.rejects(pills.setDeleteGen(1), /DELETE_PENDING/);
  assert.equal(pills.size, 2);
  assert.equal(state.updates.length, 2);
  state.fail = false;
  await pills.setDeleteGen(1);
  await tick();
  assert.deepEqual(pills.items.map(i => i.sha256), [other.sha256]);
  assert.deepEqual(state.updates.map(content => content.length), [1, 2, 1]);
});

test("a host switch during record proof fences unacknowledged automatic upload attachments", async () => {
  const { pills, state } = queueFixture();
  state.host = "B";
  await pills.add(target, null, pills.ticket(), { beginConversationId: "A", attachAllowed: true });
  assert.equal(pills.size, 0);
  state.host = "A";
  assert.equal(await pills.add(other), "attached");
  assert.deepEqual(state.updates.map(content => content.length), [1]);
  assert.ok(state.updates[0][0].text.includes(other.sha256));
});

test("a consumption poll during pre-send record proof still prunes locally without emitting an empty context", async () => {
  const { pills, state } = queueFixture();
  await pills.add(target);
  state.started = gate();
  state.hold = gate();
  const send = pills.retry();
  await state.started.promise;
  const [item] = pills.items;
  assert.equal(pills.pruneConsumed([{ ...pills.ticket(), ...item, epoch: item.serverEpoch, consumedSeq: 2 }]), 1);
  state.hold.release();
  assert.equal(await send, "idle");
  assert.equal(state.updates.length, 1);
});

test("delete supersedes pending edits, serializes one full + ROI cleanup and keeps host failure retryable", async () => {
  const held = gate(), updates = [];
  let hold = false, fail = false, active = 0;
  const pills = new PillSet({ async updateModelContext({ content }) {
    assert.equal(++active, 1);
    updates.push(content);
    if (hold) await held.promise;
    active--;
    return { isError: fail };
  } });
  for (const id of ["other", "bound"]) {
    pills.setConversation(id);
    await pills.add(target);
    await pills.add(target, roi);
    await pills.add(other);
  }
  hold = true;
  const earlier = pills.add(target, { ...roi, w: 8 });
  await tick();
  assert.equal(updates.length, 7);
  const deletion = pills.deleteRecord(sha);
  assert.equal(pills.size, 1);
  await tick();
  assert.equal(updates.length, 7);
  hold = false;
  fail = true;
  held.release();
  assert.equal(await earlier, "superseded");
  assert.equal(await deletion, "failed");
  assert.equal(pills.status, "failed");
  assert.equal(updates.length, 8);
  assert.equal(updates.at(-1).length, 1);
  assert.ok(updates.at(-1)[0].text.includes(other.sha256));
  fail = false;
  assert.equal(await pills.retry(), "attached");
  assert.deepEqual(updates[7], updates[8]);
  pills.setConversation("other");
  assert.deepEqual(pills.items.map(i => i.sha256), [other.sha256]);
  assert.equal(updates.length, 9);
  fail = true;
  await pills.deleteRecord(other.sha256);
  assert.deepEqual(updates.at(-1), []);
  assert.equal(pills.status, "failed");
  fail = false;
  assert.equal(await pills.retry(), "idle");
  pills.setConversation("bound");
  assert.equal(pills.size, 0);
  assert.equal(updates.length, 11);
});

test("delete invalidates both a pending add and a delayed auto-attachment ticket, not an explicit new selection", async () => {
  const host = gate();
  let pending = true, writes = 0;
  const pills = new PillSet({ pendingHost: () => pending && host.promise, updateModelContext() { writes++; } });
  pills.setConversation("A");
  const full = pills.add(target), part = pills.add(target, roi);
  await pills.deleteRecord(sha);
  pending = false;
  host.release();
  assert.deepEqual(await Promise.all([full, part]), ["superseded", "superseded"]);
  assert.equal(writes, 0);
  assert.equal(await pills.add(target), "attached");
  assert.equal(writes, 1);
});

function captureFixture(t, extra) {
  const updates = [], root = dom(t).capture;
  const capture = createCapture({ root, syncConversation: async () => "A", notify() {}, refresh() {},
    updateModelContext: async ({ content }) => { updates.push(content); return {}; },
    async call(name, args) {
      if (name === "consumption") return { conversationId: "A", seq: 1, epoch: "e", vaultKey: "v",
        consumed: args.items.map(() => null) };
      if (name === "ingest_begin") return { uploadId: "U" };
      if (name === "ingest_chunk") return { nextOffset: 1 };
      return extra(name, args);
    },
  });
  capture.setConversation("A");
  t.after(() => capture.destroy());
  return { capture, updates, root };
}

for (const stage of ["initial commit", "check offered", "check in flight"]) {
  test("FE-P1-01: deleteGen during " + stage + " blocks only auto-attachment, not commit verification", async t => {
    const calls = [], arrived = gate(), held = gate();
    const { capture, root, updates } = captureFixture(t, async (name, args) => {
      calls.push([name, args]);
      if (calls.length === 1) {
        arrived.release();
        await held.promise;
        throw new Error("lost receipt");
      }
      if (calls.length === 2) {
        if (stage === "check in flight") capture.setDeleteGen(2);
        throw Object.assign(new Error(), { code: "VAULT_BUSY" });
      }
      return { sha256: args.expectedSha256, attachAllowed: true, beginConversationId: "A" };
    });
    capture.setDeleteGen(1);
    const [input, , jobs] = root.children;
    input.files = [new File(["a"], "test.png")];
    input.onchange();
    await arrived.promise;
    if (stage === "initial commit") capture.setDeleteGen(2);
    held.release();
    await tick();
    if (stage === "check offered") capture.setDeleteGen(2);
    for (let attempt = 1; attempt <= 2; attempt++) {
      assert.equal(capture.busy, true);
      const action = jobs.querySelector(".capture-action");
      assert.equal(action.textContent, "核对入库状态");
      assert.equal(calls.length, attempt, "no automatic replay");
      await action.onclick();
    }
    assert.deepEqual(calls, Array(3).fill(["ingest_commit", calls[0][1]]));
    assert.equal(capture.busy, false);
    assert.equal(capture.queueSnapshot().items.length, 0);
    assert.deepEqual(updates, []);
  });
}

for (const stage of ["ingest_commit", "detail"]) {
  test("retired upload candidate ignores late " + stage + " after same-SHA delete", async t => {
    const held = gate(), arrived = gate();
    const bytes = new Uint8Array([97]);
    const sha256 = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    const { capture, updates, root } = captureFixture(t, async name => {
      if (stage === name) { arrived.release(); await held.promise; }
      return name === "detail" ? { ...target, sha256 } : { sha256, attachAllowed: true, beginConversationId: "A" };
    });
    const input = root.children[0];
    input.files = [new File([bytes], "test.png", { type: "image/png" })];
    input.onchange();
    await arrived.promise;
    await capture.deleteRecord(sha256);
    held.release();
    await tick();
    assert.equal(updates.length, 0);
    assert.equal(capture.selection(sha256).fullIndex, 0);
    assert.equal(capture.busy, false);
  });
}

test("delete revokes late prewarm and clears the active host even when the stale reply reports ready", async t => {
  const { capture, updates } = captureFixture(t);
  const held = gate(), entered = gate(), sets = [];
  capture.setPrewarm((items, { signal, revision }) => {
    sets.push(items);
    if (!items.length) return { accepted: true };
    entered.release(signal);
    return held.promise.then(() => ({ accepted: true, revision, states: ["ready"] }));
  }, true);
  await capture.attach(target, roi);
  const signal = await entered.promise;
  await capture.deleteRecord(sha);
  assert.ok(signal.aborted);
  assert.deepEqual(sets.at(-1), []);
  held.release();
  await tick();
  assert.equal(sets.length, 2);
  assert.deepEqual(updates.at(-1), []);
  assert.equal(capture.selection(sha).regionCount, 0);
});

test("gallery retires shared mosaic, thumbnail URLs and outstanding decodes before re-import", async t => {
  const created = t.mock.method(URL, "createObjectURL", () => "blob:synthetic");
  const revoked = t.mock.method(URL, "revokeObjectURL", () => {});
  const late = gate();
  let signal, releases = 0;
  const thumbs = createThumbnails(async ({ sha256 }, abort) => {
    if (sha256 !== sha) { signal = abort; await late.promise; }
    return { blob: new Blob(["test"]) };
  });
  const cell = item => ({ item, tier: "thumb", show() {}, release() { releases++; } });
  thumbs.observe({ cells: [cell(target), cell(other)] }, true);
  thumbs.observe(cell(target), true);
  await tick();
  thumbs.clear();
  assert.ok(signal.aborted);
  late.release();
  await tick();
  assert.equal(created.mock.callCount(), 1);
  assert.equal(revoked.mock.callCount(), 1);
  assert.equal(releases, 2);
});

for (const action of ["confirmDelete", "patchMetadata"]) {
  test("bridge cancels a queued write but preserves a dispatched receipt: " + action, async () => {
    const held = gate(), requests = [];
    const call = createCaller({ callServerTool({ arguments: args }) { requests.push(args); return held.promise; } });
    const controller = new AbortController();
    const confirmation = call("manage", { action }, controller.signal);
    const reads = Array.from({ length: 3 }, () => call("image", {}));
    const queued = call("manage", { action }, controller.signal);
    controller.abort();
    await assert.rejects(queued, { name: "AbortError" });
    const receipt = action === "confirmDelete" ? { deleteCommitted: true } : { noteCommitted: true };
    held.release(ok(receipt));
    assert.deepEqual(await confirmation, receipt);
    await Promise.all(reads);
    assert.equal(requests.length, 4);
  });
}

// Run the actual entry point through the SDK transport, not a second UI
// implementation. Vary generation and immutable identity independently.
async function mount(t, aux = true) {
  const commands = [];
  const state = { capability: 1, gen: 0, record: digest("c") };
  const server = {
    version: "0.4.0", settings: { vaultEpoch: 3, revision: 2, vaultDir: "/fixture", locale: "zh", hoverDwellMs: 0 },
    replyDetail: true,
    reply({ name, arguments: args }, result) {
      if (name === "iris_app_open") {
        const flag = state.capability;
        if (flag !== undefined) result._meta = { "agy-iris/delete-gen": state.gen,
          "agy-iris/governance": { aliases: flag, metadata: flag, delete: state.delete ?? flag, cacheClear: flag } };
      }
      if (name === "iris_app_consumption" && args.checkRecords) {
        Object.assign(result.structuredContent.data, { deleteGen: state.gen, recordIds: args.items.map(() => state.record) });
      }
      if (name === "iris_app_list") {
        const data = result.structuredContent.data;
        data.aliasRevision = 1;
        if (args.view === "images") {
          data.items = state.record ? [{ ...image, recordId: state.record, userTitle: state.title }] : [];
          if (state.multiple) data.items.push(other);
        }
        data.breadcrumbs = args.nodeId === thread.nodeId ? [root, project, thread] :
          args.nodeId === project.nodeId ? [root, project] : [root];
        if (!state.record && args.nodeId === thread.nodeId) data.nodeMissing = true;
      }
      if (name === "iris_app_detail") return ok({ ...image, image, sources: [], observations: [], obsTotal: 0,
        sha256: args.sha256, recordId: state.record, userTitle: args.sha256 === sha ? state.title : undefined,
        metadataTruncated: {}, noteRev: digest(state.title ? "e" : "d") });
      if (name !== "iris_app_manage") return result;
      commands.push(args);
      if (args.action === "patchMetadata") {
        state.title = args.patch.userTitle;
        return state.error ? { content: [], isError: true, structuredContent: { ok: false,
          error: { noteCommitted: true, ...state.error } } } : ok({ noteCommitted: true });
      }
      if (args.action === "previewDelete") return ok({ ok: true, action: args.action, sha256: sha,
        confirmShortId: sha.slice(0, 12), width: 40, height: 20, bytes: 160, userTitle: "one", aiTitle: "two",
        originalNames: ["test.png"], projects: ["A"], conversationIds: ["first", "second"], conversationAliases: ["alias", null],
        sourceCount: 1, observationCount: 1, noteStatus: "overview", protectedCropCount: 0, protectedCropRetryAfterMs: 0,
        noteRev: digest("d"), confirmToken: digest("e"), expiresInMs: 120000 });
      state.gen++;
      state.record = null;
      return ok({ ok: true, action: args.action, sha256: sha, deleteCommitted: true, pendingRecovery: !!state.partial });
    },
  };
  const app = await mountApp(t, { aux, server });
  const create = document.createElement;
  document.createElement = tag => {
    const node = create(tag);
    if (tag === "dialog") Object.assign(node, {
      showModal() { this.open = true; }, close() { this.open = false; },
      remove() { document.body.children = document.body.children.filter(child => child !== this); },
    });
    return node;
  };
  const { n } = app;
  async function erase(opener = find(n.viewer, "btn delete-record")) {
    const start = commands.length;
    const dialog = await preview(opener);
    find(dialog, "btn delete-continue").onclick();
    await find(dialog, "btn delete-confirm").onclick();
    await tick();
    assert.equal(n.viewer.hidden, true);
    const [request, confirmation] = commands.slice(start);
    assert.equal(commands.length, start + 2);
    assert.equal(request.vaultEpoch, 3);
    assert.equal(confirmation.paneId, request.paneId);
    assert.ok(!Object.hasOwn(confirmation, "forceProtectedCrops"));
    assert.equal(confirmation.confirmToken, digest("e"));
  }
  return { ...app, commands, state, server, erase };
}

function openCard(n) {
  const button = find(n.images, "tile-open");
  return button.ondblclick ? button.ondblclick({ detail: 2, preventDefault() {}, stopPropagation() {} }) : button.onclick();
}
const queue = node => node.className?.split(" ").includes("tile-queue") ? node : node.children?.map(queue).find(Boolean);
const queueButton = n => queue(n.images) ?? find(n.images, "tile-open");
const toggleQueue = (n, button = queueButton(n)) => button.onclick({ detail: 1, preventDefault() {}, stopPropagation() {} });
const quick = n => find(n.images, "tile-actions")?.children.find(b => b.attributes["aria-haspopup"] === "dialog");
async function preview(opener) {
  await opener.onclick();
  const dialog = find(document.body, "delete-dialog");
  assert.ok(dialog.open && document.body.children.includes(dialog));
  assert.equal(document.activeElement, find(dialog, "btn delete-cancel"));
  return dialog;
}

// Hold only the SDK response. The request has reached the server and its
// real transport signal must still be cancelled for reads, never for commits.
function holdReply(t, action) {
  const held = gate();
  const send = App.prototype.callServerTool;
  t.mock.method(App.prototype, "callServerTool", async function(params, opts) {
    const reply = await send.call(this, params, opts);
    if ((params.arguments.action === action || params.name === action) && !Object.hasOwn(held, "signal")) {
      held.signal = opts.signal;
      await held.promise;
    }
    return reply;
  });
  return held;
}

async function inlineRename(tile) {
  selectCard(tile);
  fire(tile.querySelector(".tile-open"), "keydown", { key: "F2" });
  await tick();
  const input = tile.querySelector(".tile-rename-input");
  assert.equal(document.activeElement, input);
  return input;
}

for (const stage of ["patchMetadata", "iris_app_detail"]) {
  test("FE-P1-02/04: late " + stage + " updates queue without retiring a newer draft", async t => {
    const { n, state, commands, lists, updates } = await mount(t);
    state.multiple = true;
    await n.overview.click();
    await toggleQueue(n);
    const [a, b] = n.images.querySelectorAll(".tile");
    const first = await inlineRename(a);
    first.value = "Saved";
    const held = holdReply(t, stage);
    const saving = fire(first, "keydown", { key: "Enter" }).result;
    await tick();
    assert.ok(Object.hasOwn(held, "signal"));
    fire(first, "keydown", { key: "Escape" });
    assert.ok(!held.signal?.aborted);
    const next = await inlineRename(b);
    next.value = "Still editing";
    const before = lists.length;
    held.release();
    await saving;
    assert.equal(find(n.capture, "queue-name").textContent, "Saved");
    assert.equal(updates.length, 1);
    assert.equal(lists.length, before);
    assert.equal(b.querySelector(".tile-rename-input"), next);
    assert.equal(document.activeElement, next);
    assert.equal(next.value, "Still editing");
    fire(next, "keydown", { key: "Escape" });
    await tick();
    assert.equal(lists.length, before + 1);
    assert.equal(lists.at(-1).snapshotId, undefined);
    assert.equal(commands.length, 1);
  });
}

for (const remount of [false, true]) {
  test("FE-P1-04: dispatched viewer save belongs only to its vault; remount=" + remount, async t => {
    const { n, state, server, change, lists, commands } = await mount(t);
    state.error = { code: "LOCK_RELEASE_FAILED", lockReleased: false, indexUpdated: false };
    await toggleQueue(n);
    await openCard(n);
    find(n.viewer, "btn metadata-edit").click();
    find(n.viewer, "metadata-userTitle").value = "Saved";
    const held = holdReply(t, "patchMetadata");
    const saving = find(n.viewer, "btn primary metadata-save").click();
    await tick();
    assert.ok(Object.hasOwn(held, "signal"));
    if (remount) {
      server.settings.vaultEpoch++;
      change("A", "focus");
    } else find(n.viewer, "viewer-header").children[0].click();
    await tick();
    assert.ok(n.viewer.hidden);
    const before = lists.length;
    held.release();
    await saving;
    await tick();
    assert.equal(commands.length, 1);
    assert.equal(n.viewer.children.length, 0);
    assert.equal(lists.length, before + Number(!remount));
    if (remount) assert.ok(n.toast.hidden);
    else {
      assert.match(n.toast.textContent, /离线恢复/);
      assert.equal(find(n.capture, "queue-name").textContent, "Saved");
    }
  });
}

test("aux SDK: A3 committed receipt closes viewer, expires cards and sends a single empty replacement", async t => {
  const { n, updates, lists, erase } = await mount(t);
  const stale = queueButton(n);
  await toggleQueue(n, stale);
  await find(n.capture, "queue-open").onclick();
  await erase();
  await toggleQueue(n, stale);
  assert.deepEqual(updates.map(r => r.params.content.length), [1, 0]);
  assert.equal(n.capture.dataset.queued, "false");
  assert.equal(find(n.images, "tile-open"), undefined);
  assert.ok(lists.length > 1 && !lists.at(-1).snapshotId);
});

test("global SDK: return to nearest surviving ancestor after delete and retain recovery advice", async t => {
  const { n, lists, state, erase } = await mount(t, false);
  await openCard(n);
  await openCard(n);
  await openCard(n);
  state.partial = true;
  await erase();
  assert.equal(lists.at(-1).nodeId, project.nodeId);
  assert.match(n.toast.textContent, /rebuild-index/);
});

test("aux SDK: Gallery and Viewer share one modal and the same committed deletion path", async t => {
  const { n, commands, updates, erase } = await mount(t);
  const opener = quick(n);
  await toggleQueue(n);
  await find(n.capture, "queue-open").onclick();
  const dialog = await preview(find(n.viewer, "btn delete-record"));
  await opener.onclick();
  assert.equal(commands.length, 1);
  assert.deepEqual(document.body.children.filter(node => node.open), [dialog]);
  find(dialog, "btn delete-cancel").onclick();
  find(n.viewer, "viewer-header").children[0].onclick();
  await erase(quick(n));
  assert.equal(n.capture.dataset.queued, "false");
  assert.equal(find(n.images, "tile-open"), undefined);
  assert.deepEqual(updates.map(r => r.params.content.length), [1, 0]);
});

for (const reason of ["card retirement", "host switch", "vault switch", "capability loss"]) {
  test("aux SDK: " + reason + " cancels an outstanding quick-delete preview", async t => {
    const { n, commands, server, state, change, lists } = await mount(t);
    const held = holdReply(t, "previewDelete");
    const opener = quick(n), count = lists.length;
    // The minimal fixture's remove() is a no-op; model this card's parent.
    const actions = find(n.images, "tile-actions");
    opener.remove = () => { actions.children = actions.children.filter(child => child !== opener); };
    const pending = opener.onclick();
    await tick();
    const dialog = find(document.body, "delete-dialog");
    assert.ok(dialog.open && !held.signal.aborted);
    if (reason === "card retirement") await n.refresh.onclick();
    else {
      if (reason === "vault switch") server.settings.vaultEpoch++;
      if (reason === "capability loss") state.delete = 0;
      change(reason === "host switch" ? "B" : "A", "focus");
      await tick();
    }
    assert.ok(held.signal.aborted && !dialog.open);
    held.release();
    await pending;
    await opener.onclick();
    assert.equal(commands.length, 1);
    assert.ok(!find(document.body, "delete-dialog"));
    if (reason === "capability loss") {
      assert.equal(quick(n), undefined);
      state.delete = 1;
      change("A", "focus");
      await tick();
      assert.equal(lists.length, count);
      await preview(quick(n));
      assert.equal(commands.length, 2);
    }
  });
}

test("aux SDK: a late commit retires a suspended Viewer without interrupting Settings", async t => {
  const { n, commands, updates, lists } = await mount(t);
  await toggleQueue(n);
  await find(n.capture, "queue-open").onclick();
  const dialog = await preview(find(n.viewer, "btn delete-record"));
  find(dialog, "btn delete-continue").onclick();
  const held = holdReply(t, "confirmDelete");
  const pending = find(dialog, "btn delete-confirm").onclick();
  await tick();
  assert.equal(commands.at(-1).action, "confirmDelete");
  assert.ok(Object.hasOwn(held, "signal"));
  assert.equal(held.signal, undefined);
  await n["settings-toggle"].onclick();
  assert.ok(n.viewer.hidden && n.viewer.children.length);
  held.release();
  await pending;
  await tick();
  assert.equal(n.settings.hidden, false);
  assert.equal(n.viewer.children.length, 0);
  assert.deepEqual(updates.map(r => r.params.content.length), [1, 0]);
  n["settings-back"].onclick();
  await tick();
  assert.equal(n.gallery.hidden, false);
  assert.equal(find(n.images, "tile-open"), undefined);
  assert.equal(lists.at(-1).snapshotId, undefined);
});

test("real SDK: older servers or nonnumeric capabilities retire every open governance editor", async t => {
  const { n, change, state, commands } = await mount(t, false);
  await openCard(n);
  assert.ok(find(n.images, "btn icon-only alias-rename"));
  await openCard(n);
  await openCard(n);
  const dialog = await preview(find(n.viewer, "btn delete-record"));
  assert.ok(find(n.viewer, "btn metadata-edit") && dialog.open);
  for (const value of [0, true, "1", undefined]) {
    state.capability = value;
    change("A", "focus");
    await tick();
    assert.equal(dialog.open, false);
    assert.ok(!find(n.viewer, "btn delete-record") && !find(n.viewer, "btn metadata-edit"));
    assert.ok(!find(n.crumbs, "btn icon-only alias-rename"));
  }
  assert.equal(commands.length, 1);
});

for (const event of ["focus", "visible", "tool"]) {
  test("peer delete/re-import cannot restore another draft or send the old queue on " + event, async t => {
    const { n, updates, state, change } = await mount(t);
    await toggleQueue(n);
    change("B");
    await tick();
    await toggleQueue(n);
    state.gen++;
    state.record = digest("f");
    change("B", event);
    await tick();
    assert.equal(n.capture.dataset.queued, "false");
    change("A");
    await tick();
    assert.equal(n.capture.dataset.queued, "false");
    assert.deepEqual(updates.map(r => [r.host, r.params.content.length]), [["A", 1], ["B", 1], ["B", 0]]);
    await toggleQueue(n); // a deliberate selection of the new record is allowed
    assert.equal(updates.at(-1).params.content.length, 1);
  });
}

test("pre-send proof rejects a replaced record even without a focus notification", async t => {
  const { n, updates, state, change } = await mount(t);
  await toggleQueue(n);
  change("B");
  await tick();
  change("A");
  await tick();
  state.record = digest("f");
  await find(n.capture, "capture-action capture-retry").onclick();
  await tick();
  assert.deepEqual(updates.map(r => r.params.content.length), [1, 0]);
  assert.equal(n.capture.dataset.queued, "false");
});
