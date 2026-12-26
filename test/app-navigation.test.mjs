import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createViewer } from "../app/viewer.mjs";
import { makePill } from "../app/pills.mjs";
import { clipboard, dom, find, fire, image, mountApp, selectCard, openCard, toggleQueue } from "./app-fixture.mjs";

const ok = data => ({ content: [], structuredContent: { ok: true, data } });
const detail = { ...image, image, observations: [], sources: [], obsTotal: 0, blobPath: "/fixture/picture.bmp",
  metadataTruncated: {}, noteRev: "b".repeat(64), tags: [], projects: [] };

async function workspace(t, options = {}) {
  const calls = [];
  const server = {
    version: "0.5.0", gen: 1, replyDetail: true,
    settings: { vaultDir: "/fixture", vaultSource: "config", revision: 9, vaultEpoch: 3, locale: "zh", hoverDwellMs: 400 },
    reply({ name, arguments: args }, result) {
      calls.push(name);
      if (name === "iris_app_open") result._meta = {
        "agy-iris/delete-gen": server.gen, "agy-iris/governance": { metadata: 1, cacheClear: 1 },
      };
      if (name === "iris_app_consumption" && args.checkRecords) Object.assign(result.structuredContent.data,
        { deleteGen: server.gen, recordIds: args.items.map(() => "c".repeat(64)) });
      if (name === "iris_app_detail") return ok({ ...detail, ...server.detail, pixelOpsSupported: !!server.replyImage });
      if (name === "iris_app_image") return ok({ ...args, offset: 0, base64: "AA==", eof: true,
        bytes: 1, nextOffset: 1, totalBytes: 1, mimeType: "image/bmp", renderedSize: image, scale: { p: 1, q: 1 } });
      if (name === "iris_app_health") return ok({ warnings: [] });
      if (name === "iris_app_logs") return ok({ items: [], total: 0, invalid: 0 });
      return result;
    },
    ...options,
  };
  const app = await mountApp(t, { aux: !!options.aux, server });
  const { n } = app;
  return { ...app, server, calls,
    health: () => n["health-toggle"].onclick(),
    settings: () => n["settings-toggle"].onclick(),
    async viewer() {
      await n.overview.onclick();
      const opener = find(n.images, "tile-open");
      opener.focus();
      const before = calls.length;
      selectCard(opener);
      assert.equal(opener.parentNode.dataset.selected, "true");
      assert.equal(calls.length, before);
      await openCard(opener);
      return opener;
    },
  };
}

function page(n, name) {
  assert.equal(document.body.dataset.page, name);
  for (const id of ["gallery", "viewer", "health", "settings"]) assert.equal(n[id].hidden, id !== name, id);
  const aux = document.body.dataset.surface === "aux_pane";
  assert.equal(n.capture.hidden, !aux || name !== "gallery");
  assert.equal(n.boot.hidden, true);
  assert.equal(n.refresh.disabled, name === "settings" || name === "health");
  for (const id of ["health", "settings"]) {
    assert.equal(n[id + "-toggle"].attributes["aria-current"], name === id ? "page" : undefined);
  }
}

function press(key = "Escape", options = {}) {
  const event = Object.assign(new Event("keydown", { cancelable: true }), { key, altKey: key === "ArrowLeft", ...options });
  document.dispatchEvent(event);
  return event.defaultPrevented;
}

function enableTitleSave(server) {
  const reply = server.reply;
  server.detail = { recordId: "c".repeat(64) };
  server.reply = (params, initial) => {
    const result = reply(params, initial);
    if (params.name === "iris_app_manage" && params.arguments.action === "patchMetadata") {
      Object.assign(server.detail, params.arguments.patch, { noteRev: "d".repeat(64) });
      return ok({ noteCommitted: true, indexUpdated: true });
    }
    if (params.name === "iris_app_list" && server.detail.userTitle) {
      result.structuredContent.data.items = result.structuredContent.data.items.map(item =>
        item.sha256 === image.sha256 ? { ...item, title: server.detail.userTitle } : item);
    }
    return result;
  };
}

for (const blur of [false, true]) {
  test("UX-P1-01: inline rename restores scroll and " + (blur ? "the newly clicked card" : "the Enter opener"), async t => {
    const { n, server, barriers, lists, calls } = await workspace(t);
    enableTitleSave(server);
    barriers.batch = true;
    await n.overview.onclick();
    const [first, second] = n.images.querySelectorAll(".tile-open");
    const reads = lists.length;
    n["gallery-scroll"].scrollTop = 294;
    first.focus();
    selectCard(first);
    assert.ok(press("F2"));
    await tick();
    const input = find(n.images, "tile-rename-input");
    assert.equal(document.activeElement, input);
    input.value = "新标题";
    if (blur) {
      fire(second, "pointerdown", { button: 0, pointerId: 1 });
      second.focus();
      await tick(); // The host has saved before the user releases the mouse.
      assert.equal(server.detail.userTitle, "新标题");
      assert.equal(lists.length, reads);
      assert.ok(n.images.contains(second));
      fire(second, "pointerup", { button: 0, pointerId: 1 });
      selectCard(second);
    } else await fire(input, "keydown", { key: "Enter" }).result;
    await tick();
    const next = n.images.querySelectorAll(".tile-open");
    assert.equal(calls.filter(c => c === "iris_app_manage").length, 1);
    assert.equal(lists.length, reads + 1);
    assert.notEqual(next[0], first);
    assert.equal(find(next[0], "tile-chip").textContent, "新标题");
    assert.equal(n["gallery-scroll"].scrollTop, 294);
    assert.equal(document.activeElement, next[blur ? 1 : 0]);
    assert.deepEqual(next.map(button => button.getAttribute("aria-pressed")),
      blur ? ["false", "true", "false", "false"] : ["true", "false", "false", "false"]);
  });
}

for (const save of [false, true]) {
  test("UX-P2-04: Viewer Escape preserves the selected occurrence for immediate F2, save=" + save, async t => {
    const { n, viewer, server, lists } = await workspace(t);
    enableTitleSave(server);
    await n.overview.onclick();
    n["gallery-scroll"].scrollTop = 318;
    const opener = await viewer();
    const reads = lists.length;
    if (save) {
      find(n.viewer, "btn metadata-edit").click();
      find(n.viewer, "metadata-userTitle").value = "详情标题";
      await find(n.viewer, "btn primary metadata-save").click();
      assert.equal(lists.length, reads, "the hidden gallery waits for return");
    }
    n["gallery-scroll"].scrollTop = 0;
    assert.ok(press());
    await tick();
    page(n, "gallery");
    const current = find(n.images, "tile-open");
    assert.equal(current === opener, !save);
    assert.equal(lists.length, reads + Number(save));
    assert.equal(n["gallery-scroll"].scrollTop, 318);
    assert.equal(document.activeElement, current);
    assert.equal(current.getAttribute("aria-pressed"), "true");
    assert.ok(press("F2"));
    await tick();
    assert.equal(find(n.images, "tile-rename-input").value, save ? "详情标题" : image.title);
  });
}

test("boot disables every page entry; Health is global-only and lazy", async t => {
  const { n, health, settings, barriers, calls } = await workspace(t, { holdOpen: true });
  for (const id of ["refresh", "health-toggle", "settings-toggle"]) assert.ok(n[id].disabled);
  health();
  settings();
  assert.equal(n.boot.hidden, false);
  barriers.release();
  await tick();
  page(n, "gallery");
  assert.ok(!calls.includes("iris_app_health"));
  health();
  await tick();
  page(n, "health");
  assert.equal(calls.filter(name => name === "iris_app_health").length, 1);
});

function onboarding(t, reason, aux = false) {
  const prefs = { vaultDir: "/fixture", vaultSource: "config", revision: 9, vaultEpoch: 3, locale: "auto",
    hoverDwellMs: 400, onboardingDismissed: reason === "dismissed" };
  if (reason === "legacy") delete prefs.onboardingDismissed;
  return workspace(t, {
    aux, settings: prefs,
    reply({ name, arguments: args }, result) {
      if (name === "iris_app_settings" && args.onboardingDismissed && !result.isError) {
        result.structuredContent.data.onboardingDismissed = prefs.onboardingDismissed = true;
      }
      if (name !== "iris_app_list") return result;
      if (reason === "failure") return { content: [], isError: true };
      if (reason === "populated" && args.scope === "all") return result;
      if (reason === "modal") {
        const other = document.createElement("dialog");
        document.body.append(other);
        other.showModal();
      }
      return ok({ items: [], total: 0, nextOffset: null, unresolvedCount: Number(reason === "unresolved") });
    },
  });
}

for (const reason of ["dismissed", "legacy", "failure", "populated", "unresolved", "modal"]) {
  test("Onboarding requires confirmed first-run settings, an empty vault and no modal: " + reason, async t => {
    const { barriers } = await onboarding(t, reason);
    assert.equal(document.querySelector("#onboarding-dialog"), null);
    assert.deepEqual(barriers.settings.map(a => a.action), ["get"]);
  });
}

test("Onboarding distinguishes an empty conversation from an empty vault", async t => {
  const { lists } = await onboarding(t, "populated", true);
  assert.deepEqual(lists.map(row => row.scope), ["conversation", "all"]);
  assert.equal(lists[1].limit, 1);
  assert.equal(document.querySelector("#onboarding-dialog"), null);
});

for (const conflict of [false, true]) {
  test("Onboarding closes once, tolerates conflicts and replays from Display without writing, conflict=" + conflict, async t => {
    const { n, settings, server, barriers, hostLocale } = await onboarding(t, "empty", conflict);
    const guide = document.querySelector("#onboarding-dialog");
    assert.equal(guide.open, true);
    assert.equal(guide.querySelector("h2").textContent, "欢迎使用 IRIS Vault");
    assert.equal(guide.querySelectorAll("li").length, 3);
    assert.equal(guide.querySelector(".primary").textContent, "开始使用");
    hostLocale("en");
    assert.equal(guide.querySelector("h2").textContent, "Welcome to IRIS Vault");
    assert.equal(guide.querySelector(".primary").textContent, "Get started");
    for (const tip of guide.querySelectorAll("li")) assert.doesNotMatch(tip.textContent, /\p{Script=Han}/u);
    hostLocale("zh-CN");
    await tick();
    if (conflict) server.settings.revision++;
    if (conflict) guide.click(); // backdrop
    else guide.querySelector(".icon-only").click();
    assert.equal(document.querySelector("#onboarding-dialog"), null);
    await tick();
    assert.deepEqual(barriers.settings[1], { action: "update", expectedRevision: 9, vaultEpoch: 3, onboardingDismissed: true });
    assert.ok(!n.toast.textContent && !n["settings-status"].textContent);
    await n.refresh.onclick();
    assert.equal(document.querySelector("#onboarding-dialog"), null);
    await settings();
    n["settings-nav-display"].click();
    n["replay-guide"].click();
    const replay = document.querySelector("#onboarding-dialog");
    assert.equal(replay.open, true);
    assert.equal(press(), false, "Escape belongs to the native dialog");
    replay.close();
    page(n, "settings");
    n["replay-guide"].click();
    document.querySelector("#onboarding-dialog").querySelector(".primary").click();
    assert.equal(document.querySelector("#onboarding-dialog"), null);
    assert.equal(barriers.settings.filter(a => a.action === "update").length, 1);
  });
}

test("aux Settings hides both panes and fences deferred Gallery focus/scroll", async t => {
  const { n, settings, health, lists, calls } = await workspace(t, { aux: true });
  const frames = [];
  t.mock.method(globalThis, "requestAnimationFrame", fn => frames.push(fn));
  await n.overview.onclick();
  const count = lists.length;
  assert.ok(frames.length);
  n["gallery-scroll"].scrollTop = 177;
  n.order.focus();
  await settings();
  health();
  frames.splice(0).forEach(fn => fn());
  assert.equal(n["gallery-scroll"].scrollTop, 177);
  assert.equal(document.activeElement, n["settings-back"]);
  page(n, "settings");
  assert.ok(n["health-toggle"].hidden && n["settings-health"].hidden && !n.health.innerHTML);
  assert.ok(!calls.includes("iris_app_health"));
  n["settings-back"].onclick();
  frames.splice(0).forEach(fn => fn());
  page(n, "gallery");
  assert.equal(lists.length, count);
  assert.equal(document.activeElement, n.order);
});

test("active entries do not stack; direct switches unwind, preserving the Gallery snapshot", async t => {
  const { n, health, settings, lists, calls } = await workspace(t);
  await n.more.onclick();
  const count = lists.length, saved = n.images.children[0];
  n["gallery-scroll"].scrollTop = 241;
  n.order.focus();
  health();
  health();
  await settings();
  await settings();
  page(n, "settings");
  health();
  page(n, "health");
  press("ArrowLeft");
  page(n, "gallery");
  assert.equal(document.activeElement, n.order);
  assert.equal(n["gallery-scroll"].scrollTop, 241);
  assert.equal(n.images.children[0], saved);
  assert.equal(lists.length, count);
  assert.equal(n.range.textContent, "2–2 / 2");
  assert.equal(calls.filter(name => name === "iris_app_settings").length, 2);
  await n.previous.onclick();
  assert.equal(lists.at(-1).snapshotId, lists[1].snapshotId);
});

test("FE-P2-09: host revision bumps during a background settings read coalesce into one fresh get", async t => {
  const { n, server, barriers, change } = await workspace(t);
  barriers.holdSettings = "get";
  for (const revision of [10, 11, 12, 10]) {
    server.settings.revision = revision;
    change("A", "focus");
    await tick();
  }
  assert.equal(barriers.settings.length, 2);
  Object.assign(server.settings, { revision: 12, hoverDwellMs: 800 });
  barriers.releaseSettings();
  await tick();
  assert.equal(n["hover-dwell"].value, "800");
  change("A", "focus");
  await tick();
  assert.deepEqual(barriers.settings.map(row => row.action), ["get", "get", "get"]);
});

test("opening Settings while a stale background get is in flight catches up to observed revision", async t => {
  const { n, settings, server, barriers, change } = await workspace(t);
  barriers.holdSettings = "get";
  server.settings.revision = 10;
  change("A", "focus");
  await tick();
  server.settings.revision = 12;
  server.settings.hoverDwellMs = 800;
  change("A", "focus");
  await tick();
  const opening = settings();
  barriers.releaseSettings();
  await opening;
  assert.equal(n["hover-dwell"].value, "800");
  n["settings-nav-display"].onclick();
  n["hover-dwell"].value = "200";
  await n["hover-dwell"].onchange();
  assert.equal(barriers.settings.at(-1).expectedRevision, 12);
  assert.deepEqual([server.settings.revision, server.settings.hoverDwellMs], [13, 200]);
});

test("Settings → Health → Back retains the draft and revision; stale updates conflict until reopened", async t => {
  const { n, settings, barriers, server, change, calls } = await workspace(t);
  await settings();
  n["vault-dir"].value = "/draft";
  await n["vault-preview"].onclick();
  n["vault-create"].checked = true;
  n["vault-create"].onchange();
  assert.equal(n["vault-switch"].disabled, false);
  n["settings-nav-cache"].onclick();
  n["settings-content"].scrollTop = 98;
  n["settings-health"].focus();
  n["settings-health"].onclick();
  await tick();
  page(n, "health");
  assert.equal(document.activeElement, find(n.health, "health-maintenance"));
  assert.ok(!calls.includes("iris_app_manage"));
  server.settings.revision++;
  server.settings.hoverDwellMs = 800;
  change("A", "focus");
  await tick();
  find(n.health, "health-back").onclick();
  page(n, "settings");
  assert.equal(n["settings-content"].scrollTop, 98);
  assert.equal(n["settings-nav-cache"].attributes["aria-current"], "page");
  assert.equal(document.activeElement, n["settings-health"]);
  assert.equal(n["vault-dir"].value, "/draft");
  assert.equal(n["vault-canonical"].textContent, "");
  assert.ok(n["vault-switch"].disabled && !n["vault-create"].checked && n["create-option"].hidden);
  n["vault-switch"].onclick();
  assert.deepEqual(barriers.settings.map(row => row.action), ["get", "get", "preview"]);
  n["settings-nav-display"].onclick();
  n["hover-dwell"].value = "200";
  await n["hover-dwell"].onchange();
  assert.equal(barriers.settings.at(-1).expectedRevision, 9);
  assert.match(n["settings-status"].textContent, /设置已更改/);
  assert.equal(n["hover-dwell"].value, "400");
  assert.deepEqual([server.settings.revision, server.settings.hoverDwellMs], [10, 800]);
  press();
  await settings();
  assert.equal(n["vault-dir"].value, "/fixture");
  assert.equal(barriers.settings.at(-1).action, "get");
  assert.equal(n["settings-status"].textContent, "");
  assert.equal(n["hover-dwell"].value, "800");
  n["settings-nav-display"].onclick();
  n["hover-dwell"].value = "200";
  await n["hover-dwell"].onchange();
  assert.equal(barriers.settings.at(-1).expectedRevision, 10);
  assert.deepEqual([server.settings.revision, server.settings.hoverDwellMs], [11, 200]);
});

test("refresh preflight and a rejected clipboard promise cannot reopen Viewer through another page", async t => {
  const { n, viewer, settings, health, calls, barriers, lists } = await workspace(t);
  const opener = await viewer();
  const count = lists.length;
  const header = find(n.viewer, "viewer-header");
  find(n.viewer, "btn metadata-edit").onclick();
  const title = find(n.viewer, "metadata-userTitle");
  title.value = "draft";
  let reject;
  clipboard(t, () => new Promise((_, fail) => { reject = fail; }));
  const copy = header.children.at(-1);
  const writing = copy.onclick({ currentTarget: copy });
  barriers.holdOpen = true;
  const refresh = n.refresh.onclick();
  await tick();
  window.scrollY = 175;
  title.focus();
  await settings();
  health();
  reject(new Error("no clipboard"));
  await writing;
  assert.ok(!find(document.body, "copy-dialog"));
  barriers.release();
  await refresh;
  page(n, "health");
  press();
  page(n, "settings");
  press();
  page(n, "viewer");
  assert.equal(document.activeElement, title);
  assert.equal(title.value, "draft");
  assert.equal(window.scrollY, 175);
  assert.equal(find(n.viewer, "viewer-header"), header);
  assert.equal(calls.filter(name => name === "iris_app_detail").length, 1);
  header.children[0].onclick();
  page(n, "gallery");
  assert.equal(n.viewer.children.length, 0);
  assert.equal(document.activeElement, opener);
  assert.equal(lists.length, count);
});

test("Model View: metadata-only hint keeps the model prompt copyable with a manual fallback", async t => {
  const { n, viewer, updates } = await workspace(t, {
    replyImage: true,
    reply({ name, arguments: args }, result) {
      if (name === "iris_app_detail") return ok(detail);
      if (name === "iris_app_image") return ok({ ...args, mimeType: "image/bmp",
        base64: "", totalBytes: 0, bytes: 0, nextOffset: 0, eof: true,
        modelView: { strategy: "unsupported", renderedSize: image } });
      return result;
    },
  });
  await viewer();
  const hint = find(n.viewer, "viewer-hint");
  const toolbar = find(n.viewer, "viewer-toolbar");
  assert.match(hint.textContent, /超出预览范围/);
  await toolbar.querySelector("button").click();
  assert.equal(find(n.viewer, "viewer-hint"), hint);
  const copy = find(n.viewer, "viewer-model").querySelector("button"), text = makePill(detail).text;
  const writes = [];
  clipboard(t, async value => {
    if (writes.length) throw new Error("denied");
    writes.push(value);
  });
  await copy.click();
  assert.deepEqual(writes, [text]);
  assert.equal(n.toast.textContent, "模型提示文本已复制");
  await copy.click();
  const dialog = document.querySelector(".copy-dialog");
  assert.equal(dialog.querySelector("label").textContent, "请按 Ctrl+C 复制模型提示文本");
  assert.equal(dialog.querySelector("textarea").value, text);
  assert.deepEqual(updates, []);
});

test("path, conversation and both SHA anchors have distinct copy receipts and selected manual fallbacks", async t => {
  const id = "Raw-ID-Case", writes = [];
  const { n, viewer, updates } = await workspace(t, { detail: { sources: [{ conversationId: id }] } });
  await viewer();
  let denied = false;
  clipboard(t, async value => {
    if (denied) throw new Error("denied");
    writes.push(value);
  });
  assert.equal(find(n.viewer, "viewer-specs").children.at(-1).textContent, image.sha256);
  const actions = [
    [find(n.viewer, "viewer-header").children.at(-1), detail.blobPath, "原图路径"],
    [find(n.viewer, "copy-id"), id, "会话 ID"],
    [find(n.viewer, "btn primary copy-short-id"), image.sha256.slice(0, 12), "短 ID"],
    [find(n.viewer, "btn copy-ref"), "ref=" + image.sha256, "ref="],
  ];
  for (const [button, value, label] of actions) {
    denied = false;
    await button.onclick({ currentTarget: button });
    assert.equal(writes.pop(), value);
    assert.equal(n.toast.textContent, label === "原图路径" ? "原图路径已复制" : label + " 已复制");
    denied = true;
    await button.onclick({ currentTarget: button });
    const dialog = document.body.children.at(-1), [prompt, close] = dialog.children;
    assert.ok(dialog.open && dialog.className === "copy-dialog");
    assert.equal(prompt.textContent, "请按 Ctrl+C 复制" + (label === "ref=" ? " " : "") + label);
    const input = prompt.children[0];
    assert.deepEqual([input.readOnly, input.value, input.selectionStart, input.selectionEnd], [true, value, 0, value.length]);
    close.onclick();
    assert.ok(!dialog.open);
  }
  assert.deepEqual(updates, []);
});

for (const [aux, conversationId, current] of [[true, "A", true], [true, "a", false], [false, "A", false]]) {
  test(`Viewer jump aux=${aux} conversation=${conversationId} waits for the host; Back restores Overview`, async t => {
    const nodeId = "n".repeat(24);
    const { n, viewer, barriers, change, lists, updates, mismatches } =
      await workspace(t, { aux, detail: { sources: [{ conversationId, nodeId }] } });
    if (!aux) await viewer();
    if (aux) {
      await n.overview.onclick();
      selectCard(n.images);
      assert.equal(updates.length, 0);
      await toggleQueue(n.images);
      assert.equal(updates.length, 1, "the independent aux queue button attaches the image");
      await find(n.capture, "queue-open").onclick();
    }
    page(n, "viewer");
    const before = structuredClone(updates), start = lists.length;
    barriers.holdOpen = true;
    change("A", "focus");
    const pending = find(n.viewer, "viewer-folder").onclick();
    await tick();
    page(n, "viewer");
    assert.equal(lists.length, start);
    barriers.release();
    await pending;
    page(n, "gallery");
    assert.equal(n.folders.attributes["aria-pressed"], "true");
    assert.equal(lists.length, start + 1);
    const request = lists.at(-1);
    assert.deepEqual([request.host, request.scope, request.nodeId, request.groupBy, request.offset],
      ["A", current ? "conversation" : "all", current ? undefined : nodeId, undefined, 0]);
    assert.equal(n.viewer.children.length, 0);
    await n.back.onclick();
    assert.equal(lists.at(-1).groupBy, "date");
    assert.equal(n.overview.attributes["aria-pressed"], "true");
    assert.deepEqual(updates, before);
    assert.deepEqual(mismatches, []);
    if (aux) assert.equal(find(n.capture, "queue-name").textContent, image.title);
  });
}

for (const reason of ["page", "host", "close", "refresh"]) {
  test("late folder confirmation cannot navigate after " + reason, async t => {
    const nodeId = "x".repeat(24);
    const { n, viewer, barriers, change, lists, health } =
      await workspace(t, { detail: { sources: [{ conversationId: "A", nodeId }] } });
    await viewer();
    const link = find(n.viewer, "viewer-folder");
    barriers.holdOpen = true;
    const refresh = reason === "refresh" ? n.refresh.onclick() : change(reason === "host" ? "B" : "A", "focus");
    const pending = link.onclick();
    await tick();
    if (reason === "page") { health(); press(); }
    if (reason === "close") press();
    barriers.release();
    await Promise.all([refresh, pending]);
    await tick();
    assert.ok(!lists.some(row => row.nodeId === nodeId));
    page(n, reason === "page" || reason === "refresh" ? "viewer" : "gallery");
    if (reason === "refresh") assert.notEqual(find(n.viewer, "viewer-folder"), link);
  });
}

test("round trip during refresh invalidates page revision even when the same Viewer resumes", async t => {
  const { n, viewer, health, barriers, calls } = await workspace(t);
  await viewer();
  barriers.holdOpen = true;
  const pending = n.refresh.onclick();
  await tick();
  health();
  press();
  barriers.release();
  await pending;
  page(n, "viewer");
  assert.equal(calls.filter(name => name === "iris_app_detail").length, 1);
});

for (const reason of ["host", "delete"]) {
  test(reason + " invalidation removes the suspended Viewer without showing Gallery under Health", async t => {
    const { n, viewer, settings, health, change, lists, server } = await workspace(t);
    await viewer();
    await settings();
    health();
    const count = lists.length;
    if (reason === "delete") server.gen++;
    change(reason === "host" ? "B" : "A");
    await tick();
    page(n, "health");
    assert.equal(n.viewer.children.length, 0);
    assert.equal(lists.length, count);
    press();
    page(n, "settings");
    press();
    await tick();
    page(n, "gallery");
    assert.equal(lists.at(-1).snapshotId, undefined);
    assert.equal(lists.at(-1).view, reason === "host" ? "folders" : "images");
    assert.equal(lists.length, count + 1);
  });
}

test("vault switch locks Back, shortcuts and page entries and remounts at fresh Gallery", async t => {
  const { n, viewer, settings, health, barriers, lists } = await workspace(t);
  await viewer();
  health();
  await settings();
  n["vault-dir"].value = "/new";
  await n["vault-preview"].onclick();
  n["vault-create"].checked = true;
  n["vault-create"].onchange();
  barriers.holdSettings = "update";
  const pending = n["vault-switch"].onclick();
  await tick();
  for (const id of ["refresh", "settings-toggle", "health-toggle", "settings-back", "settings-health"]) assert.ok(n[id].disabled);
  press();
  press("ArrowLeft");
  n["settings-back"].onclick();
  health();
  page(n, "settings");
  barriers.holdOpen = true;
  barriers.releaseSettings();
  await pending;
  await tick();
  assert.equal(n.boot.hidden, false);
  assert.equal(n.viewer.children.length, 0);
  for (const id of ["refresh", "settings-toggle", "health-toggle"]) assert.ok(n[id].disabled);
  barriers.release();
  await tick();
  page(n, "gallery");
  assert.equal(lists.at(-1).vaultEpoch, 4);
  assert.equal(lists.at(-1).view, "folders");
  assert.equal(n["vault-dir"].value, "/new-canonical");
  press();
  page(n, "gallery");
});

test("Escape and Alt+Left respect native dialogs, IME, repeat, preventDefault, filters and folder history", async t => {
  const { n, settings } = await workspace(t);
  await openCard(n.images);
  assert.equal(n.back.disabled, false);
  n["filter-toggle"].onclick();
  assert.ok(press("ArrowLeft"));
  assert.equal(n.filters.hidden, true);
  assert.equal(n.back.disabled, false);
  n["filter-toggle"].onclick();
  press();
  assert.equal(n.filters.hidden, true);
  await settings();
  document.querySelector = selector => selector === "dialog[open]" ? {} : null;
  for (const key of ["Escape", "ArrowLeft"]) assert.ok(!press(key));
  document.querySelector = () => null;
  for (const key of ["Escape", "ArrowLeft"]) {
    assert.ok(!press(key, { isComposing: true }));
    assert.ok(!press(key, { repeat: true }));
    const consumed = Object.assign(new Event("keydown", { cancelable: true }), { key, altKey: true });
    consumed.preventDefault();
    document.dispatchEvent(consumed);
  }
  page(n, "settings");
  assert.ok(press());
  page(n, "gallery");
  assert.ok(press("ArrowLeft"));
  await tick();
  assert.equal(n.back.disabled, true);
  assert.equal(n.forward.disabled, false);
});

test("Viewer clears ROI before Back even when the canvas does not own focus", async t => {
  const { n, viewer } = await workspace(t, { replyImage: true });
  const make = document.createElement;
  document.createElement = tag => Object.assign(make(tag), { clientWidth: 400, decode: async () => {},
    getBoundingClientRect: () => ({ left: 0, top: 0 }) });
  await viewer();
  await tick();
  const stage = find(n.viewer, "viewer-stage"), outline = find(n.viewer, "viewer-outline");
  const e = { button: 0, shiftKey: true, pointerId: 1, target: stage, clientX: 188, clientY: 195, preventDefault() {} };
  for (const key of ["Escape", "ArrowLeft"]) {
    stage.onpointerdown(e);
    stage.onpointerup({ ...e, clientX: 208, clientY: 202 });
    assert.equal(outline.hidden, false);
    n.refresh.focus();
    assert.ok(press(key));
    assert.equal(outline.hidden, true);
    page(n, "viewer");
  }
  press();
  page(n, "gallery");
});

test("FE-P2-08: rejected decode releases its Blob and abort listener immediately, even racing close", async t => {
  const n = dom(t), make = document.createElement, revoked = [];
  let reject, signal, listeners, count = 0;
  document.createElement = tag => Object.assign(make(tag), {
    decode: () => new Promise((_, fail) => { reject = fail; }),
  });
  t.mock.method(URL, "createObjectURL", () => "blob:" + ++count);
  t.mock.method(URL, "revokeObjectURL", url => revoked.push(url));
  const viewer = createViewer({
    root: n.viewer, call: async () => ({ ...detail, pixelOpsSupported: true }),
    async loadImage(_, current) {
      signal = current;
      listeners = getEventListeners(signal, "abort");
      return { blob: new Blob(["invalid"]) };
    },
  });
  await viewer.open(detail.sha256);
  reject(new Error("decode"));
  await tick();
  assert.match(find(n.viewer, "viewer-hint").textContent, /预览失败/);
  assert.deepEqual(getEventListeners(signal, "abort"), listeners);
  assert.deepEqual(revoked, ["blob:1"]);
  viewer.close();
  await viewer.open(detail.sha256);
  viewer.close();
  reject(new Error("aborted decode"));
  await tick();
  assert.deepEqual(revoked, ["blob:1", "blob:2"]);
});

test("suspended decode defers initial ROI until a measurable resume; only close releases the Blob", async t => {
  const n = dom(t);
  let resize;
  const urls = [], revoked = [], make = document.createElement;
  document.createElement = () => Object.assign(make(), { clientWidth: 384, clientHeight: 304, decode: async () => {} });
  t.mock.method(URL, "createObjectURL", () => { urls.push("blob:fixture"); return urls[0]; });
  t.mock.method(URL, "revokeObjectURL", url => revoked.push(url));
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: class {
    constructor(notify) { resize = notify; }
    observe() {} disconnect() {}
  } });
  const image = { ...detail.image, width: 800, height: 400 };
  const viewer = createViewer({ root: n.viewer, call: async () => ({ ...detail, image, pixelOpsSupported: true }),
    loadImage: async () => ({ blob: new Blob(["image"]), renderedSize: image, scale: { p: 1, q: 1 } }) });
  const opening = viewer.open(detail.sha256, { x: 300, y: 80, w: 120, h: 120 });
  viewer.suspend();
  await opening;
  await tick();
  const stage = find(n.viewer, "viewer-stage"), bitmap = find(n.viewer, "viewer-image");
  assert.ok(n.viewer.hidden);
  assert.equal(bitmap.style.transform, undefined);
  stage.clientWidth = 0;
  viewer.resume();
  assert.equal(bitmap.style.transform, undefined);
  stage.clientWidth = 384;
  resize();
  const matrix = bitmap.style.transform;
  const outline = find(n.viewer, "viewer-outline");
  assert.equal(outline.style.transform, "translate(72px,32px)");
  const aside = find(n.viewer, "viewer-info");
  aside.scrollTop = 195;
  viewer.suspend();
  stage.clientHeight = aside.scrollTop = 0;
  resize();
  assert.equal(bitmap.style.transform, matrix);
  assert.deepEqual(revoked, []);
  stage.clientHeight = 304;
  viewer.resume();
  assert.equal(bitmap.style.transform, matrix);
  assert.equal(aside.scrollTop, 195);
  assert.deepEqual(urls, ["blob:fixture"]);
  viewer.close();
  assert.deepEqual(revoked, urls);
});
