import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createAliasEditor } from "../app/governance.mjs";
import { setLocale } from "../app/i18n.mjs";
import { createViewer } from "../app/viewer.mjs";
import { dom, find, fire, image, mountApp, project, root, thread, unlinked } from "./app-fixture.mjs";

const rename = node => find(node, "btn icon-only alias-rename");
const save = dialog => find(dialog, "btn primary alias-save");
function openCard(n) {
  const button = find(n.images, "tile-open");
  return button.ondblclick ? button.ondblclick({ detail: 2, preventDefault() {}, stopPropagation() {} }) : button.onclick();
}

test("direct folder rename uses the same issued conversation and revision checks as the pencil", async t => {
  dom(t);
  const writes = [];
  const editor = createAliasEditor(async (name, args) => {
    writes.push([name, args]);
    return args;
  }, null, () => {});
  for (const item of [project, unlinked, { kind: "current" }, { ...thread, nodeId: undefined }]) {
    editor.edit(item, 1);
  }
  for (const rev of [undefined, -1, "1"]) editor.edit(thread, rev);
  assert.equal(find(document.body, "alias-dialog"), undefined);
  editor.edit({ ...thread, alias: "Original" }, 0);
  const dialog = find(document.body, "alias-dialog");
  const input = find(dialog, "alias-input");
  assert.equal(input.value, "Original");
  input.value = "Renamed";
  await save(dialog).onclick();
  assert.deepEqual(writes, [["manage", { action: "setAlias", nodeId: thread.nodeId,
    expectedAliasRevision: 0, label: "Renamed" }]]);
  assert.equal(dialog.open, false);
});

// Run the actual open → SDK bridge → Explorer pipeline. The simulated writer
// has a different revision from Settings and targets a non-host conversation.
async function mount(t, aliases) {
  const state = { aliases, revision: 2, label: "" }, writes = [];
  const server = {
    version: "0.3.2", settings: { vaultDir: "/fixture", locale: "auto", hoverDwellMs: 400, revision: 9, vaultEpoch: 3 },
    reply({ name, arguments: args }, result) {
      if (name === "iris_app_open" && state.aliases !== undefined) {
        result._meta = { "agy-iris/governance": { aliases: state.aliases } };
      }
      if (name === "iris_app_list") {
        const data = result.structuredContent.data;
        const item = { ...thread, alias: state.label, name: state.label || thread.name };
        data.aliasRevision = state.revision;
        if (args.nodeId === project.nodeId) data.items = [item, unlinked];
        if (args.nodeId === thread.nodeId) data.breadcrumbs = [root, project, item];
      }
      if (name !== "iris_app_manage") return result;
      writes.push(args);
      if (args.expectedAliasRevision !== state.revision) {
        return { content: [], isError: true, structuredContent: { ok: false,
          error: { code: "ALIAS_CONFLICT", aliasRevision: state.revision } } };
      }
      state.label = args.label;
      return { content: [], structuredContent: { ok: true, data: { ok: true, action: "setAlias",
        nodeId: args.nodeId, label: state.label, aliasRevision: ++state.revision, changed: true } } };
    },
  };
  const mounted = await mountApp(t, { server });
  const make = document.createElement;
  let dialog;
  t.mock.method(document, "createElement", tag => {
    const el = make(tag);
    if (tag === "input") el.select = () => el.focus();
    if (tag === "dialog") {
      dialog = el;
      el.showModal = () => { el.open = true; };
      el.close = () => { el.open = false; };
    }
    return el;
  });
  assert.equal(rename(mounted.n.images), undefined, "project nodes are not renameable");
  await openCard(mounted.n);
  return { ...mounted, state, writes, dialog: () => dialog };
}

test("Explorer only enables alias writes on negotiated numeric 1 and retires a draft on revocation", async t => {
  const { n, state, change, writes, dialog } = await mount(t);
  assert.equal(rename(n.images), undefined);
  for (const flag of [0, true, "1", 1]) {
    state.aliases = flag;
    change("A", "focus");
    await tick();
    assert.equal(!!rename(n.images), flag === 1);
  }
  const cards = n.images.children.filter(node => node.className === "tile folder");
  assert.equal(cards.length, 2);
  assert.ok(cards[0].children.includes(rename(cards[0])), "rename must be a sibling of open");
  assert.equal(rename(find(cards[0], "tile-open")), undefined);
  assert.equal(rename(cards[1]), undefined, "unlinked");
  rename(cards[0]).onclick();
  assert.equal(dialog().open, true);
  state.aliases = 0;
  change("A", "focus");
  await tick();
  assert.equal(dialog().open, false);
  assert.equal(rename(n.images), undefined);
  await save(dialog()).onclick();
  assert.deepEqual(writes, []);
});

test("FE-P1-03: IME and held Enter cannot confirm a conflicting alias revision", async t => {
  const { n, state, writes, dialog } = await mount(t, 1);
  rename(n.images).onclick();
  const edit = dialog(), input = find(edit, "alias-input");
  const enter = init => fire(input, "keydown", { key: "Enter", ...init }).result;
  input.value = "Draft";
  state.revision++;
  await enter({ isComposing: true });
  await enter({ keyCode: 229 });
  await enter({ repeat: true });
  assert.equal(writes.length, 0);
  await enter();
  assert.equal(edit.open, true);
  await enter({ repeat: true });
  await enter();
  assert.ok(fire(save(edit), "keydown", { key: "Enter", repeat: true }).defaultPrevented);
  assert.deepEqual(writes.map(w => w.expectedAliasRevision), [2]);
  assert.equal(input.value, "Draft");
  fire(input, "keyup", { key: "Enter" });
  await enter();
  assert.deepEqual(writes.map(w => w.expectedAliasRevision), [2, 3]);
  assert.equal(edit.open, false);

  // After ALIAS_CONFLICT, clearing back to the original empty value still writes to overwrite remote change.
  state.alias = "";
  rename(n.images).onclick();
  const conflictEdit = dialog(), conflictInput = find(conflictEdit, "alias-input");
  conflictInput.value = "Temp";
  state.revision++;
  await save(conflictEdit).onclick();
  assert.equal(conflictEdit.open, true);
  conflictInput.value = "";
  await save(conflictEdit).onclick();
  assert.equal(conflictEdit.open, false);
  assert.equal(writes.at(-1).label, "");
});

test("alias dialog keeps a conflicting draft, refreshes the issued node, resaves and clears from the header", async t => {
  const { n, state, writes, dialog, lists } = await mount(t, 1);
  rename(n.images).onclick();
  const edit = dialog(), input = find(edit, "alias-input"), status = find(edit, "alias-status");
  assert.equal(input.value, "", "automatic names are not manual drafts");
  for (const bad of ["🌱".repeat(81), "a\u202Eb", "x\ud800"]) {
    input.value = bad;
    await save(edit).onclick();
    assert.match(status.textContent, /80/);
  }
  assert.deepEqual(writes, []);
  const label = "🌱".repeat(80);
  input.value = " " + label + " ";
  state.label = "Other pane";
  state.revision++;
  await save(edit).onclick();
  assert.equal(edit.open, true);
  assert.match(status.textContent, /草稿/);
  assert.deepEqual(writes, [{ action: "setAlias", nodeId: thread.nodeId, expectedAliasRevision: 2, vaultEpoch: 3, label }]);
  setLocale("en");
  assert.match(status.textContent, /draft/);
  assert.equal(save(edit).textContent, "Save again");
  state.revision++;
  await find(edit, "btn alias-refresh").onclick();
  assert.equal(lists.at(-1).nodeId, thread.nodeId);
  assert.equal(find(edit, "alias-current").textContent, state.label);
  assert.equal(input.value, " " + label + " ");
  assert.equal(writes.length, 1, "refresh cannot overwrite a newer alias");
  await save(edit).onclick();
  assert.equal(edit.open, false);
  assert.deepEqual(writes[1], { ...writes[0], expectedAliasRevision: 4 });
  assert.equal(find(n.images, "tile-title").textContent, label);
  await openCard(n);
  const header = () => n.crumbs.children.find(el => el.attributes?.["aria-current"] === "page");
  assert.equal(header().textContent, label);
  assert.ok(n.crumbs.children.includes(rename(n.crumbs)));
  rename(n.crumbs).onclick();
  assert.equal(find(dialog(), "alias-input").value, label);
  find(dialog(), "btn alias-clear").onclick();
  assert.equal(writes.length, 2);
  await save(dialog()).onclick();
  assert.deepEqual(writes[2], { ...writes[0], expectedAliasRevision: 5, label: "" });
  assert.equal(header().textContent, thread.name);
  setLocale("zh");
});

test("viewer shows literal aliases and copies exact raw IDs without nesting buttons in observation cards", async t => {
  const { viewer: panel } = dom(t), copied = [];
  const source = { alias: "设置", conversationId: "__proto__" };
  const review = { alias: "Sample <b>", conversationId: "Case-Sensitive", level: "verified-1:1", text: "x" };
  const viewer = createViewer({ root: panel, aux: false, copyPath: (...args) => copied.push(args),
    call: async () => ({ ...image, image, sources: [source], observations: [review], obsTotal: 1 }) });
  await viewer.open(image.sha256);
  for (const [section, row] of [["viewer-source", source], ["viewer-review", review]]) {
    const group = find(panel, section);
    assert.equal(find(group, "thread-alias").textContent, row.alias);
    const copy = find(group, "copy-id");
    assert.equal(copy.children[0].textContent, row.conversationId);
    copy.onclick();
  }
  assert.equal(find(find(panel, "viewer-card"), "copy-id"), undefined);
  assert.deepEqual(copied, [[source.conversationId, "conversation"], [review.conversationId, "conversation"]]);
  assert.equal(find(panel, "viewer-folder"), undefined, "aliases on an older server do not imply a node");
  viewer.close();
});

test("source and review controls isolate literal IDs, with or without aliases and issued tokens", async t => {
  const { viewer: panel } = dom(t), copies = [], jumps = [];
  const id = "aB-<img>-123", token = "X".repeat(24);
  let row;
  const viewer = createViewer({ root: panel,
    copyPath: (...args) => copies.push(args), onOpenFolder: (...args) => jumps.push(args),
    call: async () => ({ ...image, image, sources: [row], observations: [row], obsTotal: 1 }) });
  for (const alias of [undefined, "设置"]) for (const nodeId of [token, undefined]) {
    row = { conversationId: id, alias, nodeId, text: "Inspect", level: "overview" };
    await viewer.open(image.sha256);
    const review = find(panel, "viewer-review"), card = find(review, "viewer-card");
    assert.equal(card.tagName, "BUTTON");
    assert.equal(review.children[1].className, "viewer-sub");
    for (const name of ["copy-id", "viewer-folder"]) assert.equal(find(card, name), undefined);
    for (const group of [find(panel, "viewer-source"), review]) {
      const session = find(group, "viewer-session"), copy = find(session, "copy-id");
      const link = find(session, "viewer-folder");
      assert.equal(!!link, !!nodeId);
      assert.ok(session.children.includes(copy));
      const literal = link ? link.children.at(-1) : session.children[0];
      assert.equal(literal.tagName, "BDI");
      assert.equal(literal.textContent, alias ?? id);
      if (alias) assert.equal(copy.children[0].textContent, id);
      copy.onclick();
      assert.deepEqual(copies.pop(), [id, "conversation"]);
      assert.equal(jumps.length, 0);
      if (link) {
        link.onclick();
        const [target, signal] = jumps.pop();
        assert.deepEqual(target, { kind: "conversation", nodeId, conversationId: id, name: alias ?? id });
        assert.equal(signal.aborted, false);
      }
    }
    assert.notEqual(card.attributes["aria-pressed"], "true");
  }
  viewer.close();
});

test("unbound rows use only the image's unlinked token, including with zero sources", async t => {
  const { viewer: panel } = dom(t), jumps = [];
  const unlinkedNodeId = "u".repeat(24);
  const data = { ...image, image, sources: [{}], observations: [{ level: "overview", text: "local" }], obsTotal: 1 };
  const viewer = createViewer({ root: panel, onOpenFolder: target => jumps.push(target), call: async () => data });
  t.after(() => setLocale("zh"));
  setLocale("en");
  await viewer.open(image.sha256);
  assert.match(find(find(panel, "viewer-review").children[1], "viewer-sub").textContent, /Unbound/);
  assert.equal(find(panel, "viewer-folder"), undefined);
  data.unlinkedNodeId = unlinkedNodeId;
  for (const sources of [[{}], []]) {
    data.sources = sources;
    await viewer.open(image.sha256);
    const aside = find(panel, "viewer-info");
    for (const section of [find(aside, "viewer-review"), aside.children.at(-1)]) {
      const link = find(section, "viewer-folder");
      assert.equal(link.children.at(-1).textContent, "Unlinked local images");
      link.onclick();
      assert.deepEqual(jumps.pop(), { kind: "unlinked", nodeId: unlinkedNodeId });
    }
    assert.equal(find(panel, "copy-id"), undefined);
    assert.equal(find(find(aside, "viewer-card"), "viewer-folder"), undefined);
  }
  viewer.close();
});

test("compact observation with server-issued nodeId and omitted oversized conversationId still navigates", async t => {
  const { viewer: panel } = dom(t), jumps = [];
  const compactToken = "c".repeat(24);
  const data = {
    ...image, image, sources: [],
    observations: [{ id: "obs_1", level: "overview", text: "compact", nodeId: compactToken }],
    obsTotal: 1,
  };
  const viewer = createViewer({ root: panel, onOpenFolder: target => jumps.push(target), call: async () => data });
  t.after(() => setLocale("zh"));
  setLocale("en");
  await viewer.open(image.sha256);
  const review = find(panel, "viewer-review");
  const link = find(review.children[1], "viewer-folder");
  assert.equal(link.children.at(-1).textContent, "This conversation");
  assert.equal(find(review, "copy-id"), undefined);
  assert.equal(find(review.children[0], "viewer-folder"), undefined);
  link.onclick();
  assert.deepEqual(jumps.pop(), { kind: "conversation", nodeId: compactToken, nameKey: "untitled" });
  viewer.close();
});
