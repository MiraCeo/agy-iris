import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { setLocale } from "../app/i18n.mjs";
import { createViewer } from "../app/viewer.mjs";
import { dom, find, image, mountApp, project, root, thread, unlinked } from "./app-fixture.mjs";

const rename = node => find(node, "btn icon-only alias-rename");
const save = dialog => find(dialog, "btn primary alias-save");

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
  await find(mounted.n.images, "tile-open").onclick();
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
  await find(n.images, "tile-open").onclick();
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
  assert.deepEqual(copied, [[source.conversationId, true], [review.conversationId, true]]);
  viewer.close();
});
