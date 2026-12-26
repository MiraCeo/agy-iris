import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { setLocale } from "../app/i18n.mjs";
import { createViewer } from "../app/viewer.mjs";
import { clipboard, dom, find, image, mountApp, project, root, thread } from "./app-fixture.mjs";

const ok = data => ({ content: [], structuredContent: { ok: true, data } });
const fail = error => ({ content: [], isError: true, structuredContent: { ok: false, error } });
const edit = n => find(n.viewer, "btn metadata-edit");
const save = n => find(n.viewer, "btn primary metadata-save");
const field = (n, key) => find(n.viewer, "metadata-" + key);
const title = n => find(n.viewer, "viewer-header").children[1].textContent;
function open(n) {
  const button = find(n.images, "tile-open");
  return button.ondblclick ? button.ondblclick({ detail: 2, preventDefault() {}, stopPropagation() {} }) : button.onclick();
}
function toggleQueue(n) {
  const queue = node => node.className?.split(" ").includes("tile-queue") ? node : node.children?.map(queue).find(Boolean);
  const button = queue(n.images) ?? find(n.images, "tile-open");
  return button.onclick({ detail: 1, preventDefault() {}, stopPropagation() {} });
}
const crumbs = n => n.crumbs.children.map(node => node.textContent ?? node).join("");
const text = node => [node.textContent, ...Array.from(node.children ?? [], text)].join(" ");
function type(n, key, value) {
  const input = field(n, key);
  input.value = value;
  input.oninput?.({ target: input });
}
async function back(n) {
  find(n.viewer, "viewer-header").children[0].onclick();
  await tick();
}

// Run the real app through the SDK. The mock holds authoritative state separately
// from each delivered detail object, including writes from a second pane.
async function mount(t, { aux = false, fields = {} } = {}) {
  const writes = [], reads = [];
  const note = { ...image, image, userTitle: image.title, aiTitle: "AI title", originalNames: ["原件.bmp"],
    tags: ["Cold"], projects: [project.name], summary: "摘要", summaryOwner: "user",
    observations: [], sources: [], obsTotal: 0, metadataTruncated: {}, noteRev: "b".repeat(64), ...fields };
  const state = { metadata: 1, missing: [] };
  const server = {
    version: "0.3.2", settings: { vaultDir: "/fixture", locale: "auto", hoverDwellMs: 400, revision: 9, vaultEpoch: 3 },
    replyDetail: true, replyQuery: true,
    reply({ name, arguments: args }, result) {
      if (name === "iris_app_open" && state.metadata !== undefined) {
        result._meta = { "agy-iris/governance": { metadata: state.metadata } };
      }
      if (name === "iris_app_detail") {
        reads.push(args);
        return state.detailError ? fail({ code: "PENDING_RECOVERY" }) : ok(structuredClone(note));
      }
      if (name === "iris_app_list") {
        const data = result.structuredContent.data;
        data.breadcrumbs = args.nodeId === thread.nodeId ? [root, project, thread] :
          args.nodeId === project.nodeId ? [root, project] : [root];
        if (state.missing.includes(args.nodeId)) data.nodeMissing = true;
        if (data.nodeMissing || (args.tag && !note.tags.includes(args.tag)) || (args.query && args.view === "folders")) {
          Object.assign(data, { total: 0, items: [], nextOffset: null });
        } else if (args.view === "images") {
          const { firstSeenAt, userTitle, aiTitle, originalNames } = note;
          data.items = [{ ...image, firstSeenAt, title: userTitle || aiTitle || originalNames[0] || image.sha256.slice(0, 12),
            ...(!args.groupBy && { userTitle, aiTitle, originalNames: [...originalNames] }) }];
        }
      }
      if (name !== "iris_app_manage") return result;
      writes.push(args);
      if (args.expectedRev !== note.noteRev) return fail({ code: "NOTE_CONFLICT", noteRev: note.noteRev });
      Object.assign(note, args.patch, { noteRev: String(writes.length).repeat(64) });
      if (!note.summary) delete note.summaryOwner;
      const receipt = { changed: true, noteRev: note.noteRev, noteCommitted: true, indexUpdated: true };
      if (!state.partial) return ok(receipt);
      Object.assign(receipt, { indexUpdated: false, pendingRecovery: true, recovery: "rebuild-index", retryable: false });
      return state.partial === "error" ? fail({ code: "PENDING_RECOVERY", ...receipt }) : ok(receipt);
    },
  };
  const mounted = await mountApp(t, { aux, server });
  t.after(() => setLocale("zh"));
  return { ...mounted, state, note, writes, reads };
}

test("metadata is strictly opt-in; revocation retires a live draft and its save handler", async t => {
  const { n, state, change, writes } = await mount(t);
  await n.overview.onclick();
  await open(n);
  for (const flag of [undefined, true, "1", 0, 1]) {
    state.metadata = flag;
    change("A", "focus");
    await tick();
    assert.equal(!!edit(n), flag === 1);
  }
  edit(n).onclick();
  type(n, "userTitle", "discard me");
  const retired = save(n);
  state.metadata = 0;
  change("A");
  await tick();
  assert.equal(edit(n), undefined);
  assert.equal(save(n), undefined);
  await retired.onclick();
  assert.deepEqual(writes, []);
});

test("bilingual editor submits only changed fields and does not replace truncated history", async t => {
  const { n, note, writes, reads } = await mount(t);
  note.truncated = true;
  note.metadataTruncated = { userTitle: false, summary: false, tags: true, projects: true };
  await n.overview.onclick();
  await open(n);
  assert.match(edit(n).textContent, /编辑/);
  assert.match(field(n, "owner").textContent, /手动|保护/);
  assert.match(text(n.viewer), /AI title/);
  setLocale("en");
  assert.match(edit(n).textContent, /Edit/);
  assert.match(field(n, "owner").textContent, /manual|protect/i);
  edit(n).onclick();
  assert.equal(save(n).textContent, "Save");
  assert.match(field(n, "ai").textContent, /read.only/i);
  assert.match(field(n, "blocked").textContent, /truncat|read.only|cannot edit/i);
  for (const key of ["tags", "projects"]) {
    assert.equal(field(n, key).disabled, true);
    field(n, key).value = ""; // never serialize even if the disabled control changes
  }
  type(n, "userTitle", "🌱".repeat(160));
  type(n, "summary", "");
  await save(n).onclick();
  assert.deepEqual(writes, [{ action: "patchMetadata", vaultEpoch: 3, sha256: image.sha256,
    expectedRev: "b".repeat(64), patch: { userTitle: "🌱".repeat(160), summary: "" } }]);
  assert.deepEqual(reads, Array(2).fill({ vaultEpoch: 3, sha256: image.sha256 }));
  assert.equal(title(n), note.userTitle);
  assert.equal(field(n, "owner"), undefined);
});

test("full-sized arrays preserve commas and spelling; truncation locks only the affected text fields", async t => {
  const { n, note, writes } = await mount(t);
  note.truncated = true;
  note.metadataTruncated = { userTitle: true, summary: true, tags: false, projects: false };
  note.tags = Array.from({ length: 64 }, (_, i) => "🌱," + i);
  note.projects = Array.from({ length: 32 }, (_, i) => "Group / " + i);
  await n.overview.onclick();
  await open(n);
  edit(n).onclick();
  assert.equal(field(n, "userTitle").disabled, true);
  assert.equal(field(n, "summary").disabled, true);
  for (const key of ["tags", "projects"]) {
    assert.ok(!field(n, key).disabled);
    assert.deepEqual(field(n, key).value.split("\n"), note[key]);
  }
  const tags = [...note.tags.slice(0, -1), "Updated"];
  type(n, "tags", tags.join("\n"));
  await save(n).onclick();
  assert.deepEqual(writes[0].patch, { tags });
});

test("invalid drafts stay local and cancel restores the read-only view", async t => {
  const { n, writes } = await mount(t);
  await n.overview.onclick();
  await open(n);
  edit(n).onclick();
  for (const [key, value] of [
    ["userTitle", "🌱".repeat(161)], ["summary", "two\nlines"], ["tags", "x\n\ny"],
    ["tags", "x\n".repeat(64) + "x"], ["projects", "a\u2067b"], ["projects", "x".repeat(81)],
  ]) {
    const before = field(n, key).value;
    type(n, key, value);
    await save(n).onclick();
    assert.ok(field(n, "status").textContent);
    assert.equal(field(n, key).value, value);
    type(n, key, before);
  }
  find(n.viewer, "btn metadata-cancel").onclick();
  assert.deepEqual(writes, []);
  assert.equal(title(n), image.title);
  assert.ok(edit(n));
});

test("conflict keeps the draft, requires a fresh detail and explicit resave against that revision", async t => {
  const { n, note, writes, reads } = await mount(t);
  await n.overview.onclick();
  await open(n);
  edit(n).onclick();
  type(n, "userTitle", "My title");
  Object.assign(note, { userTitle: "Other pane", noteRev: "c".repeat(64) });
  await save(n).onclick();
  assert.equal(save(n).disabled, true);
  assert.equal(field(n, "userTitle").value, "My title");
  assert.match(field(n, "status").textContent, /草稿/);
  setLocale("en");
  assert.match(field(n, "status").textContent, /draft/i);
  Object.assign(note, { userTitle: "Newest title", tags: ["New"], noteRev: "d".repeat(64) });
  note.obsTotal = 1;
  note.observations.push({ id: "obs_1", level: "overview", text: "Concurrent observation", recordedAt: "2026-01-01" });
  note.sources.push({ client: "agy", via: "sha-ref", conversationId: "New source", recordedAt: "2026-01-01" });
  await find(n.viewer, "btn metadata-reload").onclick();
  assert.equal(writes.length, 1);
  assert.equal(reads.length, 2);
  assert.match(text(n.viewer), /Newest title/);
  assert.match(text(n.viewer), /Concurrent observation/);
  assert.match(text(n.viewer), /New source/);
  assert.equal(field(n, "userTitle").value, "My title");
  assert.equal(field(n, "tags").value, "New");
  assert.equal(save(n).textContent, "Save again");
  await save(n).onclick();
  assert.deepEqual(writes[1], { ...writes[0], expectedRev: "d".repeat(64), patch: { userTitle: "My title" } });
  assert.equal(reads.length, 3);
  assert.equal(title(n), "My title");
});

const review = id => ({ id, conversationId: id, nodeId: id.repeat(24), level: "overview", text: "row " + id });
const sourceLink = n => find(find(n.viewer, "viewer-source"), "viewer-folder");
const reviews = n => find(n.viewer, "viewer-cards").children;
const moreReviews = n => find(n.viewer, "viewer-info").children[1].children.at(-1);
const moreClick = n => moreReviews(n).onclick({ currentTarget: moreReviews(n) });

test("authoritative edits replace equal-count session controls and leave both SHA anchors usable", async t => {
  const { n, note, lists } = await mount(t, { fields: {
    aliasRevision: 1, sources: [review("s")], observations: [review("a")], obsTotal: 1,
  } });
  const copied = [];
  clipboard(t, async value => copied.push(value));
  await n.overview.onclick();
  await open(n);
  edit(n).onclick();
  type(n, "summary", "edit");
  note.sources = [review("x")];
  note.observations = [review("y")];
  await save(n).onclick();
  assert.equal(sourceLink(n).children.at(-1).textContent, "x");
  assert.equal(find(reviews(n)[0], "viewer-folder").children.at(-1).textContent, "y");
  await find(n.viewer, "btn primary copy-short-id").onclick();
  await find(n.viewer, "btn copy-ref").onclick();
  await find(reviews(n)[0], "copy-id").onclick();
  assert.deepEqual(copied, [image.sha256.slice(0, 12), "ref=" + image.sha256, "y"]);
  await sourceLink(n).onclick();
  assert.equal(lists.at(-1).nodeId, "x".repeat(24));
  await n.back.onclick();
  assert.equal(lists.at(-1).snapshotId, undefined, "the saved Overview must not restore a pre-edit cursor");
});

async function pagedViewer(t) {
  const n = dom(t), make = document.createElement;
  document.createElement = tag => Object.assign(make(tag), { clientWidth: 400, decode: async () => {} });
  const pixels = { ...image, width: 800, height: 400 };
  const first = { ...image, image: pixels, pixelOpsSupported: true, noteRev: "a".repeat(64), aliasRevision: 1,
    metadataTruncated: {}, obsOffset: 0, nextObsOffset: 1, obsTotal: 2, sources: [review("s")], observations: [review("a")] };
  const offsets = [], notifications = [], jumps = [], copies = [];
  const state = { decodes: 0, read: () => first };
  const viewer = createViewer({
    root: n.viewer, metadata: true, notify: label => notifications.push(label),
    copyPath: value => copies.push(value), onOpenFolder: target => jumps.push(target),
    call: async (tool, args, signal) => {
      if (tool === "manage") return { noteCommitted: true, indexUpdated: true };
      offsets.push(args.obsOffset);
      return state.read(args, signal);
    },
    loadImage: async () => {
      state.decodes++;
      return { blob: new Blob(["image"]), renderedSize: pixels, scale: { p: 1, q: 1 } };
    },
  });
  t.after(viewer.close);
  await viewer.open(image.sha256, { x: 300, y: 80, w: 120, h: 120 });
  await tick();
  return { n, viewer, state, first, offsets, notifications, jumps, copies };
}

for (const revision of ["noteRev", "aliasRevision"]) {
  test("More observations: " + revision + " drift re-reads page zero without losing zoom, pixels or ROI", async t => {
    const { n, state, first, offsets, notifications, jumps, copies } = await pagedViewer(t);
    const bitmap = find(n.viewer, "viewer-image"), outline = find(n.viewer, "viewer-outline");
    const zoom = bitmap.style.transform, roi = outline.style.transform;
    assert.ok(zoom && roi && !outline.hidden);
    const changed = { ...first, [revision]: revision === "noteRev" ? "c".repeat(64) : 2,
      observations: [review("b")], sources: [review("t")] };
    const tail = { ...changed, obsOffset: 1, nextObsOffset: null, observations: [review("z")] };
    state.read = args => args.obsOffset === 0 ? changed : tail;
    await moreClick(n);
    assert.deepEqual(offsets, [undefined, 1, 0]);
    assert.equal(reviews(n).length, 1);
    assert.equal(find(reviews(n)[0], "viewer-text").textContent, "row b");
    assert.equal(sourceLink(n).children.at(-1).textContent, "t");
    assert.equal(find(n.viewer, "viewer-image"), bitmap);
    assert.equal(state.decodes, 1);
    assert.deepEqual([bitmap.style.transform, outline.style.transform, outline.hidden], [zoom, roi, false]);
    await moreClick(n);
    assert.deepEqual(offsets, [undefined, 1, 0, 1]);
    assert.equal(reviews(n).length, 2);
    assert.equal(moreReviews(n).hidden, true);
    const last = reviews(n).at(-1);
    assert.equal(last.children[1].className, "viewer-sub");
    assert.equal(find(last.children[0], "copy-id"), undefined);
    find(last, "copy-id").onclick();
    find(last, "viewer-folder").onclick();
    assert.deepEqual([copies, jumps.map(item => item.nodeId)], [["z"], ["z".repeat(24)]]);
    assert.equal(outline.hidden, false);
    assert.deepEqual(notifications, []);
  });
}

test("canceling an open metadata form after More observations noteRev drift adopts latest metadata", async t => {
  const { n, state, first } = await pagedViewer(t);
  edit(n).onclick();
  type(n, "summary", "local draft");
  const changed = { ...first, noteRev: "d".repeat(64), summary: "fresh summary", observations: [review("b")], nextObsOffset: null };
  state.read = args => args.obsOffset === 0 ? changed : { ...changed, obsOffset: 1 };
  await moreClick(n);
  assert.equal(field(n, "summary").value, "local draft", "open draft stays intact during background drift");
  find(n.viewer, "btn metadata-cancel").onclick();
  assert.equal(find(n.viewer, "viewer-summary").textContent, "fresh summary");
  edit(n).onclick();
  assert.equal(field(n, "summary").value, "fresh summary");
});

test("More observations rejects mismatched images, incorrect offsets and stalled cursors without advancing", async t => {
  const { n, state, first, offsets, notifications } = await pagedViewer(t);
  for (const invalid of [{ sha256: "f".repeat(64) }, { obsOffset: 0 }, { nextObsOffset: 1 }, { nextObsOffset: -1 }]) {
    state.read = () => ({ ...first, obsOffset: 1, nextObsOffset: null, ...invalid });
    await moreClick(n);
    assert.equal(reviews(n).length, 1);
    assert.equal(moreReviews(n).disabled, false);
    assert.match(notifications.pop(), /分页/);
  }
  assert.deepEqual(offsets, [undefined, 1, 1, 1, 1]);
});

for (const reason of ["save", "switch", "close"]) {
  test("More observations ignores a late page after " + reason, async t => {
    const { n, state, first, viewer, offsets, notifications } = await pagedViewer(t);
    let release;
    const original = reviews(n);
    state.read = () => new Promise(resolve => { release = resolve; });
    const pending = moreClick(n);
    state.read = args => ({ ...first, sha256: args.sha256, noteRev: "b".repeat(64), observations: [review("b")] });
    if (reason === "close") viewer.close();
    else if (reason === "switch") await viewer.open("f".repeat(64));
    else {
      edit(n).onclick();
      type(n, "summary", "save");
      await save(n).onclick();
    }
    release({ ...first, obsOffset: 1, nextObsOffset: null, observations: [review("z")] });
    await pending;
    assert.equal(original.length, 1);
    if (reason !== "close") {
      assert.equal(reviews(n).length, 1);
      assert.equal(find(reviews(n)[0], "viewer-text").textContent, "row b");
    }
    assert.ok(!offsets.includes(0));
    assert.deepEqual(notifications, []);
  });
}

test("a field that becomes truncated during conflict review is not resubmitted", async t => {
  const { n, note, writes } = await mount(t);
  await n.overview.onclick();
  await open(n);
  edit(n).onclick();
  type(n, "summary", "Change");
  type(n, "tags", "New tags");
  note.noteRev = "d".repeat(64);
  note.metadataTruncated.tags = true;
  await save(n).onclick();
  await find(n.viewer, "btn metadata-reload").onclick();
  assert.equal(field(n, "tags").disabled, true);
  assert.equal(field(n, "tags").value, "New tags", "the user can still see the unsubmitted draft");
  await save(n).onclick();
  assert.deepEqual(writes[1].patch, { summary: "Change" });
});

for (const partial of ["success", "error"]) {
  test("committed edit never offers replay after index failure: " + partial + " envelope", async t => {
    const { n, state, writes } = await mount(t);
    await n.overview.onclick();
    await open(n);
    edit(n).onclick();
    type(n, "projects", "A\na");
    state.partial = partial;
    state.detailError = true;
    await save(n).onclick();
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].patch, { projects: ["A", "a"] });
    assert.equal(save(n), undefined);
    assert.match(field(n, "status").textContent, /索引|rebuild-index/);
    setLocale("en");
    assert.match(field(n, "status").textContent, /index/i);
  });
}

test("saving invalidates both tabs, alternate scope and history without resetting search, filters or sort", async t => {
  const { n, lists } = await mount(t);
  await n.more.onclick(); // root page 2 will become a history entry
  await open(n);
  await n.more.onclick();
  await open(n);
  n.project.value = project.name;
  n.tag.value = "Cold";
  n.query.value = "cover";
  n.query.oninput();
  await n.query.onkeydown({ key: "Enter" });
  n.sortBy.value = "bytes";
  await n.sortBy.onchange();
  await n.order.onclick();
  await n.more.onclick();
  await n.world.onclick();
  await n.more.onclick();
  await n.local.onclick();
  assert.equal(lists.at(-1).offset, 1);
  await n.overview.onclick();
  n.tag.value = "Cold";
  n.query.value = "overview";
  n.query.oninput();
  await n.query.onkeydown({ key: "Enter" });
  n.sortBy.value = "fileMtime";
  await n.sortBy.onchange();
  await n.more.onclick();
  await n.folders.onclick();
  await open(n);
  edit(n).onclick();
  type(n, "tags", "");
  const start = lists.length;
  const old = new Set(lists.map(a => a.snapshotId).filter(Boolean));
  assert.ok(old.size >= 5, "both tabs, alternate scope and two prior folders have live cursors");
  await save(n).onclick();
  await back(n);
  assert.equal(crumbs(n), "资料库›品牌›样稿");
  assert.equal(n.empty.hidden, false, "empty filtered results must not pop a valid folder");
  assert.equal(find(n.images, "tile"), undefined);
  const local = lists.at(-1);
  assert.deepEqual([local.nodeId, local.project, local.tag, local.query, local.sortBy, local.order],
    [thread.nodeId, project.name, "Cold", "cover", "bytes", "asc"]);
  await n.world.onclick();
  assert.equal(lists.findLast(a => a.view === "images").nodeId, undefined);
  await n.overview.onclick();
  assert.deepEqual([n.query.value, n.tag.value, n.sortBy.value], ["overview", "Cold", "fileMtime"]);
  assert.equal(find(n.images, "tile"), undefined);
  await n.folders.onclick();
  await n.back.onclick();
  await n.back.onclick();
  assert.equal(crumbs(n), "资料库");
  assert.ok(lists.slice(start).every(a => !old.has(a.snapshotId) && a.offset === 0));
});

for (const vanished of [false, true]) {
  test("vanished intersection falls back to " + (vanished ? "library" : "surviving project"), async t => {
    const { n, state, writes } = await mount(t);
    await open(n);
    await open(n);
    await open(n);
    edit(n).onclick();
    type(n, "projects", "");
    state.missing = vanished ? [thread.nodeId, project.nodeId] : [thread.nodeId];
    await save(n).onclick();
    assert.deepEqual(writes[0].patch, { projects: [] });
    await back(n);
    assert.equal(crumbs(n), vanished ? "资料库" : "资料库›品牌");
    assert.equal(n.empty.hidden, true);
  });
}

test("localized Gallery and Viewer headings omit dimensions while Queue and Pills preserve them and provenance", async t => {
  const firstSeenAt = new Date(2026, 11, 26, 18, 30, 15).toISOString();
  const originalName = "屏幕截图 (1).png";
  const { n, updates, writes, reads } = await mount(t, { aux: true, fields: {
    userTitle: "", aiTitle: "", originalNames: [originalName, "image.png"], firstSeenAt,
    sources: [{ originalName, path: "/fixture/ignored.png" }, { path: "/fixture/image.png" }],
  } });
  await toggleQueue(n);
  const smart = "截图 12-26 18:30:15", dimensions = " · 40×20";
  assert.equal(updates[0].params.content[0]._meta["com.google.antigravity/ui"].label, "🖼 " + smart + dimensions);
  assert.equal(reads.length, 0, "attaching a card does not require a detail lookup");
  await find(n.capture, "queue-open").onclick();
  edit(n).onclick();
  for (const [locale, name] of [["zh", smart], ["en", "Screenshot 12-26 18:30:15"], ["zh", smart]]) {
    setLocale(locale);
    assert.equal(find(n.images, "tile-title").textContent, name);
    assert.ok(find(n.images, "tile-open").attributes["aria-label"].includes(name));
    assert.equal(find(n.capture, "queue-name").textContent, name + dimensions);
    assert.ok(find(n.capture, "queue-open").attributes["aria-label"].includes(name + dimensions));
    assert.equal(title(n), name);
    assert.equal(find(n.viewer, "viewer-header").children[1].title, name);
    assert.equal(find(n.viewer, "viewer-name").textContent, originalName);
    assert.ok(text(n.viewer).includes("/fixture/image.png"));
    assert.equal(field(n, "userTitle").value, "");
  }
  assert.equal(reads.length, 1);
  type(n, "userTitle", "image.png");
  await save(n).onclick();
  assert.equal(title(n), "image.png");
  assert.equal(find(n.capture, "queue-name").textContent, "image.png");
  edit(n).onclick();
  type(n, "userTitle", "");
  await save(n).onclick();
  assert.deepEqual(writes.map(write => write.patch), [{ userTitle: "image.png" }, { userTitle: "" }]);
  assert.equal(title(n), smart);
  assert.equal(find(n.capture, "queue-name").textContent, smart + dimensions);
  assert.equal(updates.length, 1);
});

test("aux rename and clear refresh the local queue and gallery without a new model context delivery", async t => {
  const { n, updates, note, change } = await mount(t, { aux: true });
  await toggleQueue(n);
  assert.equal(updates.length, 1);
  assert.equal(find(n.capture, "queue-name").textContent, image.title);
  for (const [next, aiTitle, names, expected, heading = expected] of [
    ["New name", "AI", ["原件.bmp"], "New name"],
    ["", "AI", ["原件.bmp"], "AI"],
    ["原件.bmp", "", ["原件.bmp"], "原件.bmp"],
    ["", "", ["原件.bmp", "other"], "原件.bmp", "原件"],
    ["", "", [], image.sha256.slice(0, 12)],
  ]) {
    // The detail fixture retains a stale title property; explicit fields must win.
    Object.assign(note, { userTitle: image.title, aiTitle, originalNames: names });
    await find(n.capture, "queue-open").onclick();
    edit(n).onclick();
    type(n, "userTitle", next);
    await save(n).onclick();
    assert.equal(title(n), heading);
    await back(n);
    assert.equal(find(n.capture, "queue-name").textContent, expected);
    assert.ok(find(n.capture, "queue-open").attributes["aria-label"].includes(expected));
    assert.equal(find(n.images, "tile-title").textContent, heading);
    assert.equal(find(n.images, "tile-format").textContent, "BMP");
    assert.equal(updates.length, 1);
  }
  change("B");
  await tick();
  change("A");
  await tick();
  const restored = find(n.capture, "queue-rail").children.at(-1);
  assert.equal(find(restored, "queue-name").textContent, image.sha256.slice(0, 12));
  assert.equal(updates.length, 1);
});
