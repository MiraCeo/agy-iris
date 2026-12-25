import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { PNG } from "pngjs";
import { fixture, seen } from "./index-fixture.mjs";
import { runNode } from "./run-node.mjs";
import { IrisVault } from "../src/vault.mjs";
import { createMcpHandler } from "../src/mcp-server.mjs";
import { getAppImage } from "../src/app-images.mjs";

const all = { scope: "all" };
const album = groupBy => ({ ...all, view: "images", groupBy });
const folders = { ...all, view: "folders" };
const byName = { sortBy: "name", order: "asc" };
const deep = { query: "needle", searchIn: "all" };
const cid = "antigravity.google/conversation_id";
const obs = (conversationId, text, recordedAt = seen) => ({ conversationId, text, recordedAt });
const shas = page => page.items.map(i => i.sha256);

function setup(t, rows) {
  const ctx = fixture(t, rows);
  const { vault, items } = ctx;
  const previous = process.env.AGY_IRIS_VAULT;
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_IRIS_VAULT;
    else process.env.AGY_IRIS_VAULT = previous;
  });
  process.env.AGY_IRIS_VAULT = vault.root;
  const keys = Object.keys(items);
  const file = i => vault.absPath(items[keys[i]].noteRelPath);
  function note(i, ids = [], texts = []) {
    const { sha256, blobRelPath, width, height, bytes, format, mimeType, projects } = items[keys[i]];
    const doc = {
      schemaVersion: 1, sha256, blobRelPath, image: { width, height, bytes, format, mimeType },
      clients: [], projects, tags: [], originalNames: [], userTitle: "", aiTitle: "", summary: "",
      sources: ids.map(id => ({ recordedAt: seen, client: "agy", via: "test",
        ...(typeof id === "string" ? { conversationId: id } : id) })),
      observations: texts.map((o, n) => ({ id: "obs_" + n, client: "agy", level: "overview", ...o })),
    };
    const target = file(i);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(doc));
    return target;
  }
  const run = createMcpHandler().handlePayload;
  run({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: "2025-11-25", clientInfo: { name: "catalog", version: "1" },
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
  } });
  run({ jsonrpc: "2.0", method: "notifications/initialized" });
  let seq = 1;
  const rpc = (args, host, id = ++seq) => run({ jsonrpc: "2.0", id, method: "tools/call",
    params: { name: "iris_app_list", arguments: args, _meta: { [cid]: host } } });
  const list = async (...args) => {
    const frame = await rpc(...args);
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= 256 * 1024);
    assert.equal(frame.error, undefined);
    const body = frame.result.structuredContent;
    assert.equal(body.ok, true, JSON.stringify(body.error));
    return body.data;
  };
  const cancel = requestId => run({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });
  return { ...ctx, note, file, keys, rpc, list, cancel };
}

test("P1-01: exact 120-byte hits do not pin twenty 1 MiB observations in the live deep snapshot", async t => {
  const { dir, note } = setup(t, Array.from({ length: 20 }, () => ({})));
  const query = "AbCD".repeat(30);
  const padding = "x".repeat(512 * 1024 - 60);
  for (let i = 0; i < 20; i++) note(i, [], [{ ...obs(null, padding + query + padding), id: "observation_number_" + i }]);
  // Measure a separate process: no fixture strings, test mocks or parallel
  // tests contribute to the retained heap. Re-read after GC to keep the
  // snapshot live, rather than passing merely because it was discarded.
  const source = `
    import assert from "node:assert/strict";
    import { setImmediate as tick } from "node:timers/promises";
    import { executeAppTool } from "${new URL("../src/app-router.mjs", import.meta.url).href}";
    async function read(args) {
      const result = await executeAppTool("iris_app_list", { scope: "all", ...args });
      assert.ok(result.structuredContent.ok);
      return result.structuredContent.data;
    }
    const heap = async () => {
      await tick();
      global.gc();
      global.gc();
      return process.memoryUsage().heapUsed;
    };
    await read({});
    const before = await heap();
    const args = { query: "${query}", searchIn: "all" };
    let offset = 0, snapshotId, count = 0;
    do {
      const page = await read({ ...args, offset, ...(snapshotId && { snapshotId }) });
      for (const row of page.items) {
        assert.deepEqual(row.hit, { id: "observation_number_" + count++, text: args.query });
      }
      snapshotId = page.snapshotId;
      offset = page.nextOffset;
    } while (offset !== null);
    assert.equal(count, 20);
    const retained = await heap() - before;
    assert.equal((await read({ ...args, snapshotId })).items[0].hit.text, args.query);
    console.log(retained);
  `;
  const retained = Number(await runNode(dir, ["--expose-gc", "--input-type=module", "-"], source));
  t.diagnostic("retained heap after GC: " + retained + " B");
  assert.ok(retained < 8 * 1024 * 1024, "a 120 B slice retained the observation body");
});

test("P1-02: contradictory PNG/JPEG headers count as unresolved and skipped; legacy omissions on either side remain readable", async t => {
  const png = { bitDepth: 8, exifOrientation: 1, interlace: 0 };
  const jpeg = { format: "jpeg", ext: "jpg", mimeType: "image/jpeg", supportedJPEG: true, estimatedDecoderBytes: 4096 };
  const { list, note, vault, items, keys } = setup(t, [png, png, png, jpeg, jpeg, png, {}, png]);
  for (const i of [3, 4]) items[keys[i]].blobRelPath = vault.blobRelPath(keys[i], "jpg");
  vault.saveIndex({ items });
  const headers = [{ interlace: 1 }, { exifOrientation: 6 }, { bitDepth: 16 },
    { supportedJPEG: false }, { estimatedDecoderBytes: 2048 }, {}, png, png];
  for (const [i, fields] of headers.entries()) {
    const file = note(i, [], [obs(null, "needle")]);
    const doc = JSON.parse(fs.readFileSync(file));
    Object.assign(doc.image, fields);
    fs.writeFileSync(file, JSON.stringify(doc));
  }
  const before = fs.readFileSync(vault.indexPath);
  const top = await list(folders);
  assert.equal(top.unresolvedCount, 5);
  assert.deepEqual(top.items.map(i => [i.group, i.count]), [["unlinked", 3]]);
  assert.deepEqual(shas(await list({ ...all, nodeId: top.items[0].nodeId })), keys.slice(5));
  let page = await list({ ...all, ...deep });
  const matches = shas(page);
  while (page.nextOffset !== null) {
    page = await list({ ...all, ...deep, snapshotId: page.snapshotId, offset: page.nextOffset });
    matches.push(...shas(page));
  }
  assert.equal(page.skipped, 5);
  assert.deepEqual(matches, keys.slice(5));
  const images = await list(all);
  assert.deepEqual(shas(images), keys);
  assert.equal(images.items[6].pixelOpsSupported, null);
  assert.equal(images.items[0].nativePreviewEligible, false);
  assert.deepEqual(fs.readFileSync(vault.indexPath), before);
  assert.deepEqual(fs.readdirSync(vault.blobsDir), []);
});

test("P2-01: forced note-only refresh seals the old scan frontier, not previously confirmed hits", async t => {
  const { list, rpc, vault, note, keys } = setup(t, [{}, {}]);
  const args = { ...all, ...deep, limit: 1 };
  note(0, ["C"], [obs("C", "needle A")]);
  note(1, ["C"], [obs("C", "other")]);
  const original = fs.readFileSync(vault.indexPath);
  const first = await list(args);
  const scoped = await list({ ...deep, limit: 1 }, "C");
  assert.equal(first.scanComplete, false);
  assert.equal(first.nextOffset, 1);
  note(0, ["C"], [obs("C", "other")]);
  note(1, ["C"], [obs("C", "needle B")]);
  await list({ ...folders, refresh: true });
  assert.deepEqual(fs.readFileSync(vault.indexPath), original);
  for (const [page, params, host] of [[first, args], [scoped, { ...deep, limit: 1 }, "C"]]) {
    const replay = { ...params, snapshotId: page.snapshotId };
    const stale = await rpc({ ...replay, offset: page.nextOffset }, host);
    assert.equal(stale.result.structuredContent.error?.code, "SNAPSHOT_EXPIRED");
    assert.deepEqual((await list(replay, host)).items, page.items);
    assert.equal(page.items[0].hit.text, "needle A");
  }
  assert.deepEqual(shas(await list(args)), [keys[1]]);
});

test("P2-01: refreshing during the read rejects the in-flight slice; concurrent refreshes share one build", async t => {
  const { list, rpc, note } = setup(t, [{}, {}]);
  note(0, ["A"], [obs("A", "needle-first")]);
  note(1, ["A"], [obs("A", "needle-second")]);
  const args = { ...all, ...deep, limit: 1 };
  const first = await list(args);
  const replay = { ...args, snapshotId: first.snapshotId };
  const pending = rpc({ ...replay, offset: first.nextOffset });
  const reads = t.mock.method(IrisVault.prototype, "loadIndexRaw");
  const [left, right] = await Promise.all([list({ ...folders, refresh: true }), list({ ...folders, refresh: true })]);
  assert.deepEqual(left.items, right.items);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal((await pending).result.structuredContent.error?.code, "SNAPSHOT_EXPIRED");
  const old = await list(replay);
  assert.equal(old.scanned, 1);
  assert.deepEqual(old.items, first.items);
});

test("P2-03: full conversation names are independent of project and facet subsets and renew on refresh", async t => {
  const { list, note, items, keys, vault } = setup(t, [
    { projects: ["P"], aiTitle: "项目局部", tags: ["切片"] },
    { projects: ["P"], userTitle: "项目代表" },
    { projects: ["Q"], userTitle: "全局代表" },
    { aiTitle: "独立入口" },
  ]);
  for (let i = 0; i < 4; i++) note(i, [{ conversationId: "Thread", recordedAt: i === 2 ? "2026-12-24" : seen }]);
  const root = await list(folders);
  const p = root.items.find(i => i.name === "P");
  const standalone = root.items.find(i => i.kind === "conversation");
  const whole = (await list({ ...folders, query: "Thread" })).items[0];
  assert.equal(whole.name, "全局代表");
  const pc = (await list({ ...folders, nodeId: p.nodeId })).items[0];
  const open = (entry, extra) => list({ ...all, nodeId: entry.nodeId, ...extra });
  const crumb = async (...args) => (await open(...args)).breadcrumbs.at(-1).name;
  const intersection = await open(pc);
  assert.equal(intersection.conversationNodeId, whole.nodeId);
  assert.equal(await crumb(whole), "全局代表");
  assert.equal(await crumb(standalone), "独立入口");
  const subset = (await list({ ...folders, nodeId: p.nodeId, tag: "切片" })).items[0];
  assert.equal(subset.nodeId, pc.nodeId);
  assert.equal(subset.count, 1);
  assert.equal(subset.name, "项目代表");
  assert.equal(await crumb(pc, { tag: "切片" }), "项目代表");
  assert.equal(await crumb(whole, { query: "项目局部" }), "全局代表");
  items[keys[2]].userTitle = "刷新后的全局名";
  items[keys[1]].userTitle = "刷新后的项目名";
  vault.saveIndex({ items });
  assert.equal(await crumb(whole, { refresh: true }), "刷新后的全局名");
  assert.equal(await crumb(pc), "刷新后的项目名");
  assert.equal(await crumb(pc, { snapshotId: intersection.snapshotId }), "项目代表");
});

test("P2-04: group before sorting and paging at root; mixed folder search still sorts globally", async t => {
  const { list, note } = setup(t, [
    { userTitle: "命中1" }, { projects: ["命中10"] }, { userTitle: "命中3" }, { projects: ["命中2"] }, {},
  ]);
  note(0, ["A"]);
  note(1);
  note(2, ["B"]);
  note(3);
  note(4);
  for (const order of ["asc", "desc"]) {
    for (const sortBy of ["name", "activity", "count"]) {
      const args = { ...folders, nodeId: "root", sortBy, order, limit: 2 };
      const first = await list(args);
      const second = await list({ ...args, snapshotId: first.snapshotId, offset: first.nextOffset });
      const last = await list({ ...args, snapshotId: first.snapshotId, offset: second.nextOffset });
      for (const page of [first, second, last]) {
        assert.deepEqual(page.groupCounts, { projects: 2, conversations: 2, unlinked: 1 });
      }
      assert.deepEqual([...first.items, ...second.items, ...last.items].map(i => i.group),
        ["projects", "projects", "conversations", "conversations", "unlinked"]);
      if (sortBy === "name") {
        assert.deepEqual(first.items.map(i => i.name), order === "asc" ? ["命中2", "命中10"] : ["命中10", "命中2"]);
        assert.deepEqual(second.items.map(i => i.name), order === "asc" ? ["命中1", "命中3"] : ["命中3", "命中1"]);
      }
    }
  }
  const mixed = await list({ ...folders, ...byName, query: "命中" });
  assert.deepEqual(mixed.groupCounts, { projects: 2, conversations: 2, unlinked: 0 });
  assert.deepEqual(mixed.items.map(i => i.name), ["命中1", "命中2", "命中3", "命中10"]);
});

test("folder terms can span the displayed name or alias and the same conversation ID", async t => {
  const { list, note, vault } = setup(t, [
    { projects: ["Blue summer"] }, { userTitle: "Blue cover" }, { userTitle: "Green" }, { userTitle: "Blue" },
  ]);
  note(0, ["summer-1"]);
  note(1, ["summer-2"]);
  note(2, ["summer-3"]);
  note(3, ["other"]);
  fs.writeFileSync(path.join(vault.root, "conversation-aliases.json"), JSON.stringify({
    schemaVersion: 1, revision: 1, entries: [{ conversationId: "summer-1", label: "Blue alias" }],
  }));
  const page = await list({ ...folders, ...byName, query: " summer\tBLUE  blue " });
  assert.deepEqual(page.items.map(row => row.name), ["Blue alias", "Blue cover", "Blue summer"]);
  assert.equal(page.items[0].alias, "Blue alias");
  assert.equal((await list({ ...folders, query: "aliassummer" })).total, 0);
  assert.deepEqual((await list({ ...folders, query: "  " })).items, (await list(folders)).items);
});

test("project groupCounts count filtered folders, not members or page rows, and keep conversations contiguous", async t => {
  const { list, note } = setup(t, Array.from({ length: 7 }, (_, i) => ({
    projects: ["P"], tags: i === 6 ? [] : ["visible"],
  })));
  note(0, ["single"]);
  for (const i of [1, 2, 3]) note(i, ["triple"]);
  for (const i of [4, 5]) note(i);
  note(6, ["filtered"]);
  const { nodeId } = (await list(folders)).items[0];
  const args = { ...folders, nodeId, tag: "visible", sortBy: "count", order: "asc", limit: 1 };
  const first = await list(args);
  const next = offset => list({ ...args, snapshotId: first.snapshotId, offset });
  const pages = [first, await next(1), await next(2)];
  for (const page of pages) assert.deepEqual(page.groupCounts, { projects: 0, conversations: 2, unlinked: 1 });
  assert.deepEqual(pages.map(({ items: [item] }) => [item.group, item.count]),
    [["conversations", 1], ["conversations", 3], ["unlinked", 2]]);
  assert.deepEqual((await list({ ...args, tag: "absent" })).groupCounts, { projects: 0, conversations: 0, unlinked: 0 });
  assert.equal((await list({ ...all, nodeId })).groupCounts, undefined);
});

test("P2-R01: a stalled continuation cannot revive a same-library snapshot evicted by 32 newer pages", async t => {
  const { list, rpc, note } = setup(t, [{}, {}]);
  note(0, [], [obs(null, "needle first")]);
  const sample = await fs.promises.open(note(1, [], [obs(null, "needle second")]), "r");
  const proto = Object.getPrototypeOf(sample);
  await sample.close();
  const args = { ...all, ...deep, limit: 1 };
  const first = await list(args);
  assert.equal(first.nextOffset, 1);
  const next = { ...args, snapshotId: first.snapshotId, offset: first.nextOffset };
  // Pause the actual asynchronous note read, not a timer or an estimated I/O delay.
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  const read = proto.read;
  t.mock.method(proto, "read", async function(...params) {
    entered();
    await resume;
    return read.apply(this, params);
  });
  const pending = rpc(next);
  let oldest;
  try {
    await started;
    oldest = await list(all);
    for (let i = 1; i < 32; i++) await list(all);
  } finally { release(); }
  assert.equal((await pending).result.structuredContent.error?.code, "SNAPSHOT_EXPIRED");
  assert.equal((await rpc(next)).result.structuredContent.error?.code, "SNAPSHOT_EXPIRED");
  assert.deepEqual((await list({ ...all, snapshotId: oldest.snapshotId })).items, oldest.items);
});

test("P2-09: evicting a physical library expires its node-bearing snapshots, including in-flight builds", async t => {
  const { list, rpc, note, vault } = setup(t, [{ projects: ["P"] }, { projects: ["Q"] }]);
  note(0, ["C"]);
  note(1);
  const page = await list({ ...folders, limit: 1 });
  const inFlight = rpc({ ...folders, refresh: true });
  const others = Array.from({ length: 8 }, () => fixture(t, [{}]));
  for (const other of others) {
    process.env.AGY_IRIS_VAULT = other.vault.root;
    await list(all);
  }
  process.env.AGY_IRIS_VAULT = vault.root;
  const renewed = await list(folders);
  assert.notEqual(renewed.items[0].nodeId, page.items[0].nodeId);
  const stale = await rpc({ ...folders, limit: 1, snapshotId: page.snapshotId, offset: page.nextOffset });
  assert.equal(stale.result.structuredContent.error?.code, "SNAPSHOT_EXPIRED");
  assert.equal((await inFlight).result.structuredContent.error?.code, "SNAPSHOT_EXPIRED");
  assert.equal((await list({ ...folders, nodeId: renewed.items[0].nodeId })).total, 1);
});

test("intersections deduplicate CAS membership, distinguish standalone C and whole C, and never trust a path or foreign node", async t => {
  const { list, note, keys, rpc } = setup(t, [
    { projects: ["P", "P", "P2", " "], userTitle: "共同图" }, { projects: ["P2"] },
    { projects: ["P"] }, {}, {}, {},
  ]);
  note(0, ["C", "C"], [obs("B", "other"), obs("C", "again")]);
  note(1, ["C"]);
  note(2);
  note(3, ["C", ""]);
  note(4, [" "]);
  note(5, [], [obs("A", "only observation")]);
  const top = await list({ ...folders, ...byName }, "C");
  assert.equal(top.total, 5);
  assert.deepEqual(top.items.filter(i => i.group === "projects").map(i => [i.name, i.count]), [["P", 2], ["P2", 2]]);
  assert.deepEqual(top.items.filter(i => i.group === "conversations").map(i => i.conversationId).sort(), ["A", "C"]);
  const p = top.items.find(i => i.name === "P"), c = top.items.find(i => i.conversationId === "C");
  assert.ok(c.current);
  assert.equal(c.count, 1);
  const images = node => list({ ...all, nodeId: node.nodeId });
  assert.deepEqual(shas(await images(c)), [keys[3]]);
  assert.deepEqual(shas(await images(top.items.find(i => i.group === "unlinked"))), [keys[4]]);
  const children = await list({ ...folders, nodeId: p.nodeId });
  assert.equal(children.total, 3);
  assert.deepEqual(shas(await images(children.items.find(i => i.group === "unlinked"))), [keys[2]]);
  const pc = children.items.find(i => i.conversationId === "C");
  const page = await images(pc);
  assert.deepEqual(shas(page), [keys[0]]);
  assert.deepEqual(page.breadcrumbs.map(i => i.nodeId), ["root", p.nodeId, pc.nodeId]);
  assert.equal(page.conversationTotal, 3);
  assert.deepEqual(shas(await list({ ...all, nodeId: page.conversationNodeId })), [keys[0], keys[1], keys[3]]);
  assert.deepEqual(shas(await list({}, "C")), [keys[0], keys[1], keys[3]]);
  assert.deepEqual(shas(await list({})), []);
  assert.deepEqual(shas(await list({ ...all, project: "P" })), [keys[0], keys[2]]);
  assert.deepEqual((await list({ ...folders, project: "P" })).items.map(i => i.name), ["P"]);
  assert.equal((await list({ ...all, project: "p" })).total, 0);
  assert.equal((await list({ ...all, nodeId: p.nodeId })).total, 2);
  assert.equal((await list({ ...all, nodeId: pc.nodeId, query: "共同" })).total, 1);
  assert.equal((await list({ ...folders, query: "共同" })).items.find(i => i.conversationId === "C").count, 3);
  assert.equal((await list({ ...folders, nodeId: p.nodeId, query: "共同" })).items.find(i => i.conversationId === "C").count, 1);

  for (const args of [
    { ...all, nodeId: "../index.json" }, { ...all, nodeId: "a".repeat(24) }, { nodeId: p.nodeId }, { view: "folders" },
    { nodeId: "root" }, { ...folders, nodeId: pc.nodeId }, { ...all, sortBy: "activity" }, { ...folders, sortBy: "bytes" },
    { ...all, sortBy: "conversationActivity" }, { ...all, nodeId: p.nodeId, sortBy: "conversationActivity" },
    { ...folders, searchIn: "all", query: "x" }, { refresh: 1 }, { order: "ascending" }, { searchIn: "body" }, { conversationId: "C" },
    { ...folders, snapshotId: top.snapshotId, refresh: true }, { ...all, snapshotId: top.snapshotId },
  ]) assert.equal((await rpc(args, "C")).error.code, -32602, JSON.stringify(args));
  const other = fixture(t, [{}]);
  process.env.AGY_IRIS_VAULT = other.vault.root;
  assert.equal((await rpc({ ...all, nodeId: p.nodeId })).error.code, -32602);
  assert.equal((await rpc({ ...folders, ...byName, snapshotId: top.snapshotId }, "C")).error.code, -32602);
});

test("representative titles and stable covers, short-id collisions, local fallback dates and folder query by partial ID", async t => {
  const a = "12345678-aa", b = "12345678-ab", c = "other";
  const { list, keys, note } = setup(t, [
    { originalNames: ["image.png"] }, { aiTitle: "机器标题" }, { originalNames: ["有辨识度.png"] },
    { userTitle: "人工标题" }, { originalNames: ["IMG_2993.jpg"] },
    { originalNames: ["image.png", "clipboard.png", "截图.png", "Screenshot_20261224.png", "media_12.jpg", "IMG_1138.jpg",
      "2026-12-24.png", "2026-12-23T08-12-10.999Z.png"] },
    { originalNames: ["夏夜.png"] }, { userTitle: "截图.png", aiTitle: "分析标题" },
  ]);
  for (let i = 0; i < 5; i++) note(i, [a], [obs(a, "不应出现在目录", "2026-12-24T00:00:00.00" + i + "Z")]);
  note(5, [{ conversationId: b, recordedAt: "2026-03-15T12:00:00" }]);
  note(6, [c]);
  note(7, ["fourth"]);
  const page = await list(folders, a);
  assert.ok(page.items.every(i => i.group === "conversations"));
  const first = page.items.find(i => i.conversationId === a);
  assert.equal(first.name, "人工标题");
  assert.equal(first.shortId, a);
  assert.ok(first.current);
  assert.equal(first.covers.length, 4);
  assert.deepEqual(first.covers.map(i => i.sha256), [keys[3], keys[4], keys[2], keys[1]]);
  assert.deepEqual(Object.keys(first.covers[0]).sort(), ["bytes", "exifOrientation", "format", "height",
    "nativePreviewEligible", "pixelOpsSupported", "sha256", "width"]);
  assert.doesNotMatch(JSON.stringify(page), /不应出现在目录|base64|blobRelPath|noteRelPath/);
  for (const sortBy of ["name", "count", "activity"]) {
    const sorted = await list({ ...folders, sortBy, order: "asc", refresh: true });
    assert.deepEqual(sorted.items.find(i => i.conversationId === a).covers, first.covers);
  }
  const dated = page.items.find(i => i.conversationId === b);
  assert.equal(dated.nameKey, "dated");
  assert.equal(dated.nameMs, Date.parse("2026-03-15T12:00:00Z"));
  const local = new Date(dated.nameMs);
  assert.equal(dated.name, "Conversation " + (local.getMonth() + 1) + "/" + local.getDate());
  assert.equal(page.breadcrumbs[0].nameKey, "library");
  assert.equal(first.nameKey, undefined);
  assert.equal(page.items.find(i => i.conversationId === c).name, "夏夜.png");
  assert.equal(page.items.find(i => i.conversationId === "fourth").name, "分析标题");
  assert.equal((await list({ ...folders, query: "345678" })).total, 2);
  assert.equal((await list({ ...folders, query: b })).total, 1);
});

test("bad, oversized, missing and pending notes stay unresolved, never unlinked; a manual refresh sees note-only repairs", async t => {
  const { vault, note, file, list, keys } = setup(t, [{}, {}, {}, {}, {}]);
  fs.writeFileSync(note(0), "{");
  fs.writeFileSync(note(1), Buffer.alloc(4 * 1024 * 1024 + 1));
  note(2);
  note(3, ["unknown"]);
  const pending = path.join(vault.pendingDir, keys[3] + ".json");
  fs.writeFileSync(pending, "unresolved");
  const load = t.mock.method(IrisVault.prototype, "loadIndex", () => assert.fail("implicit recovery"));
  const initial = await list(folders);
  assert.equal(initial.unresolvedCount, 4);
  assert.equal(initial.items.length, 1);
  assert.equal(initial.items[0].kind, "unlinked");
  assert.equal(initial.items[0].count, 1);
  assert.equal((await list(all)).total, 5);
  assert.equal((await list({}, "unknown")).total, 0);
  assert.equal(fs.readFileSync(pending, "utf8"), "unresolved");
  assert.ok(!fs.existsSync(vault.lockPath));
  assert.equal(load.mock.callCount(), 0);
  fs.unlinkSync(pending);
  assert.equal((await list({}, "unknown")).total, 1);
  assert.equal((await list(folders)).unresolvedCount, 3);
  assert.ok(!fs.existsSync(file(4)));
  note(0, ["repaired"]);
  assert.equal((await list(folders)).unresolvedCount, 3);
  assert.equal((await list({ ...folders, refresh: true })).unresolvedCount, 2);
  // Even five candidates can span multiple time slices. Only the last
  // page includes the cumulative skipped count for the entire fixture.
  let searched = await list({ ...all, ...deep });
  while (searched.nextOffset !== null) {
    assert.ok(searched.nextOffset > searched.offset);
    searched = await list({ ...all, ...deep, snapshotId: searched.snapshotId, offset: searched.nextOffset });
  }
  assert.equal(searched.scanned, keys.length);
  assert.equal(searched.scanComplete, true);
  assert.equal(searched.skipped, 2);
  assert.equal(searched.total, 0);
});

test("image order is global, millisecond-accurate, collated and stable both ways, with missing/invalid dates always last", async t => {
  const earlier = "2026-01-01T00:00:00.010Z", later = "2026-01-01T01:00:00.011+01:00";
  const rows = [
    { userTitle: "照片10", width: 5, bytes: 30, firstSeenAt: later, lastSeenAt: earlier, fileMtime: later },
    { aiTitle: "照片2", width: 3, bytes: 20, firstSeenAt: earlier, lastSeenAt: later, fileMtime: earlier },
    { originalNames: ["照片1"], width: 6, bytes: 10, firstSeenAt: undefined, lastSeenAt: null, fileMtime: "2026-02-30" },
    { userTitle: "照片1", width: 3, bytes: 20, firstSeenAt: "bad", lastSeenAt: "bad", fileMtime: null },
  ];
  const { list, keys, note } = setup(t, rows);
  for (let i = 0; i < 4; i++) note(i, [{ conversationId: "C", recordedAt: i ? earlier : later }], [obs("D", "other")]);
  for (const [sortBy, asc, desc] of [
    ["name", "2310", "0123"], ["bytes", "2130", "0132"], ["pixels", "1302", "2013"],
    ["firstSeenAt", "1023", "0123"], ["lastSeenAt", "0123", "1023"], ["fileMtime", "1023", "0123"],
    ["conversationActivity", "1230", "0123"],
  ]) {
    for (const [order, expected] of [["asc", asc], ["desc", desc]]) {
      const opts = { sortBy, order, limit: 2 };
      const first = await list(opts, "C");
      assert.ok(Object.hasOwn(first.items[0], "firstSeenAt"));
      const second = await list({ ...opts, snapshotId: first.snapshotId, offset: first.nextOffset }, "C");
      assert.deepEqual([...shas(first), ...shas(second)], [...expected].map(i => keys[i]), sortBy + order);
      assert.equal(second.nextOffset, null);
      if (sortBy === "conversationActivity") continue;
      const wall = await list({ ...album("none"), sortBy, order });
      assert.deepEqual(shas(wall), [...expected].map(i => keys[i]));
      assert.ok(wall.items.every(item => item.groupKey === null && item.groupLabel === null));
      if (["firstSeenAt", "fileMtime"].includes(sortBy)) {
        const dates = await list({ ...album("date"), sortBy, order });
        assert.deepEqual(shas(dates), shas(wall));
        const valid = [Date.parse(earlier), Date.parse(later)];
        assert.deepEqual(dates.items.map(i => i.sortMs), [...(order === "asc" ? valid : valid.reverse()), null, null]);
      }
    }
  }
});

test("AND relevance leads explicit image sorts, stays inside project/size buckets and only breaks date ties", async t => {
  const early = "2026-01-01", mid = "2026-01-02", late = "2026-01-04";
  const { list, keys } = setup(t, [
    { userTitle: "amber", originalNames: ["blue.jpg"], projects: ["A"], firstSeenAt: late, bytes: 2_100_000 },
    { aiTitle: "blue", tags: ["amber"], projects: ["A"], firstSeenAt: mid, bytes: 500_000 },
    { userTitle: "amber", summary: "blue", projects: ["B"], firstSeenAt: late, bytes: 2_000_000 },
    { userTitle: "blue amber", projects: ["A", "B"], firstSeenAt: early, bytes: 2_000_000 },
    { aiTitle: "blue", originalNames: ["amber"], projects: ["A"], firstSeenAt: mid, bytes: 499_999 },
    { userTitle: "blue amber", projects: ["B"], firstSeenAt: null, bytes: 500_000 },
    { userTitle: "blue", projects: ["A"] },
    { userTitle: "amber blue", projects: ["B"], firstSeenAt: early, bytes: 2_120_000 },
  ]);
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  const unfiltered = await list(all);
  for (const searchIn of ["metadata", "all"]) {
    const cleared = await list({ ...all, query: " \t ", searchIn });
    assert.deepEqual(cleared.items, unfiltered.items);
    assert.equal(cleared.skipped, 0);
  }
  for (const [args, asc, desc] of [
    [{ ...all, sortBy: "bytes" }, "1537240", "7315204"],
    [{ ...album("none"), sortBy: "bytes" }, "1537240", "7315204"],
    [album("size"), "4153720", "7320154"],
    [album("date"), "3714205", "2014375"],
    [album("project"), "13043752"],
  ]) {
    for (const [order, expected] of [["asc", asc], ["desc", desc]]) {
      if (!expected) continue;
      const page = await list({ ...args, order, query: " amber\tBLUE  blue " });
      assert.deepEqual(shas(page), [...expected].map(i => keys[i]), JSON.stringify({ args, order }));
      assert.ok(page.items.every(row => !("tier" in row || "missing" in row || "tokens" in row)));
    }
  }
  assert.equal(reads.mock.callCount(), 0);
});

test("album arguments are all-image only; the grouping is part of the snapshot identity", async t => {
  const { list, rpc, keys } = setup(t, [{ lastSeenAt: "2020-12-31" }, { firstSeenAt: "2020-12-31" }]);
  const legacy = await list(all);
  assert.deepEqual(shas(legacy), keys.toReversed());
  assert.ok("summary" in legacy.items[0] && !("sortMs" in legacy.items[0]));
  const dates = await list(album("date"));
  assert.deepEqual(shas(dates), keys);
  assert.deepEqual(shas(await list(album("none"))), keys);
  const { snapshotId } = dates;
  assert.deepEqual((await list({ ...album("date"), sortBy: "firstSeenAt", order: "desc", snapshotId })).items, dates.items);
  for (const args of [
    { ...album("date"), scope: "conversation" }, { groupBy: "project" }, { ...folders, groupBy: "date" },
    { ...album("none"), nodeId: "root" }, { ...album("size"), nodeId: "a".repeat(24) }, album("unknown"),
    { ...album("date"), sortBy: "lastSeenAt" }, { ...album("size"), sortBy: "pixels" },
    { ...album("project"), sortBy: "firstSeenAt" }, { ...album("project"), order: "desc" },
    { ...album("none"), sortBy: "conversationActivity" }, { ...all, sortBy: "project" },
    { ...album("none"), snapshotId }, { ...all, sortBy: "firstSeenAt", snapshotId },
    { ...album("date"), snapshotId: legacy.snapshotId }, { ...album("date"), order: "asc", snapshotId },
  ]) assert.equal((await rpc(args)).error?.code, -32602, JSON.stringify(args));
});

test("size uses decimal inclusive thresholds, global byte ordering and SHA ties before pagination", async t => {
  const sizes = [499999, 500000, 1999999, 2000000, 2000001, 499998, 500000, 2000000];
  const { list, keys } = setup(t, sizes.map(bytes => ({ bytes })));
  for (const [options, expected] of [[{}, "43721605"], [{ sortBy: "bytes", order: "asc" }, "50162374"]]) {
    const args = { ...album("size"), ...options, limit: 3 };
    const page = await list(args);
    const rows = [...page.items];
    for (const offset of [3, 6]) rows.push(...(await list({ ...args, offset, snapshotId: page.snapshotId })).items);
    assert.deepEqual(rows.map(i => i.sha256), [...expected].map(i => keys[i]));
    for (const i of rows) {
      assert.deepEqual([i.groupKey, i.groupLabel, i.sortMs], i.bytes < 500000 ? ["small", "Small", null] :
        i.bytes < 2000000 ? ["medium", "Medium", null] : ["large", "Large", null]);
    }
  }
});

test("project display rows are independent, naturally sorted, terse and distinct from the null bucket", async t => {
  const { list, keys } = setup(t, [
    { projects: ["项目10", "项目2", "项目10"], firstSeenAt: "2020-01-01", userTitle: "共享图" },
    { projects: ["项目2"] }, { projects: ["项目2", "项目10"] }, { projects: ["未标记项目"] },
    { projects: [] }, { projects: [" ", ""] }, { projects: ["项目02"] },
  ]);
  const args = album("project");
  const page = await list(args);
  assert.equal(page.total, 9);
  assert.deepEqual(shas(page), [..."361202045"].map(i => keys[i]));
  assert.deepEqual(page.items.map(i => i.groupLabel),
    ["未标记项目", "项目02", "项目2", "项目2", "项目2", "项目10", "项目10", "Unassigned", "Unassigned"]);
  const grouped = page.items.map(i => i.groupKey);
  assert.notEqual(grouped[0], grouped[7]);
  assert.equal(grouped[7], grouped[8]);
  assert.notEqual(grouped[4], grouped[6]);
  assert.equal(page.items[4].title, "共享图");
  for (const row of page.items) {
    for (const field of ["summary", "originalNames", "tags", "projects", "clients", "userTitle", "aiTitle"]) {
      assert.ok(!(field in row));
    }
  }
  const next = await list({ ...args, sortBy: "project", order: "asc", snapshotId: page.snapshotId, offset: 4, limit: 3 });
  assert.deepEqual(next.items, page.items.slice(4, 7));
  assert.equal(next.nextOffset, 7);
});

test("a many-project album paginates 48 display rows, not 48 unique SHA values", async t => {
  const many = Array.from({ length: 55 }, (_, i) => "组" + i);
  const { list } = setup(t, [{ projects: many }]);
  const first = await list(album("project"));
  assert.equal(first.total, 55);
  assert.equal(first.items.length, 48);
  assert.equal(first.nextOffset, 48);
  assert.deepEqual(first.items.map(i => i.groupLabel), many.slice(0, 48));
});

test("project deep search reads each SHA once across slices, concurrent continuations, duplicates and replay", async t => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ projects: ["P2", "P10"], summary: i === 3 ? "needle" : "" }));
  const { list, note, keys } = setup(t, rows);
  for (let i = 0; i < rows.length; i++) {
    const file = note(i, [], [obs(null, i < 2 ? "针".repeat(400) + "needle" : "unrelated")]);
    if (i < 3) continue;
    const doc = JSON.parse(fs.readFileSync(file));
    doc.image.bytes++;
    fs.writeFileSync(file, JSON.stringify(doc));
  }
  const read = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  const args = { ...album("project"), ...deep, limit: 1 };
  const first = await list({ ...args, refresh: true });
  assert.equal(read.mock.callCount(), 1);
  assert.equal(first.totalCandidates, 10);
  const next = offset => list({ ...args, snapshotId: first.snapshotId, offset });
  const [second, twin] = await Promise.all([next(first.nextOffset), next(first.nextOffset)]);
  assert.deepEqual(second, twin);
  assert.equal(read.mock.callCount(), 2);
  const found = [...first.items, ...second.items];
  let page = second;
  while (page.nextOffset !== null) {
    assert.ok(page.nextOffset > page.offset);
    page = await next(page.nextOffset);
    found.push(...page.items);
  }
  assert.equal(page.total, 6);
  assert.equal(page.scanned, 10);
  assert.equal(page.skipped, 2);
  assert.deepEqual(found.map(i => i.sha256), [..."301301"].map(i => keys[i]));
  assert.deepEqual(found.map(i => i.groupLabel), ["P2", "P2", "P2", "P10", "P10", "P10"]);
  assert.equal(found[0].hit, undefined);
  assert.deepEqual(found[1].hit, found[4].hit);
  assert.notEqual(found[1].hit, found[4].hit);
  assert.ok(Buffer.byteLength(found[1].hit.text) <= 120 && found[1].hit.text.includes("needle"));
  assert.deepEqual((await next(0)).items, first.items);
  assert.deepEqual(read.mock.calls.map(c => c.arguments[0]), [..."30124"].map(i => keys[i]));
});

test("P2-03: cancel after the final project note read but before parsing; immediate retry does not reread disk", async t => {
  const { list, note, keys, rpc, cancel } = setup(t, [{ projects: ["A", "B"] }, { projects: ["A", "B"] }]);
  note(0, [], [obs(null, "needle first")]);
  const file = note(1, [], [obs(null, "needle second" + "文".repeat(1000))]);
  const args = { ...album("project"), ...deep, limit: 1 };
  const first = await list(args);
  const next = { ...args, snapshotId: first.snapshotId, offset: first.nextOffset };
  const probe = await fs.promises.open(file, "r");
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const original = proto.read;
  const size = fs.statSync(file).size;
  let retry;
  const reads = t.mock.method(proto, "read", async function(...params) {
    const result = await original.apply(this, params);
    if (!retry) {
      assert.equal(result.bytesRead, size);
      cancel("abort-final-read");
      retry = list(next);
    }
    return result;
  });
  assert.equal(await rpc(next, null, "abort-final-read"), null);
  const resumed = await retry;
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(shas(resumed), [keys[1]]);
  assert.deepEqual([resumed.scanned, resumed.total, resumed.skipped], [2, 2, 0]);
  assert.match(resumed.items[0].hit.text, /needle second/);
  assert.ok(Buffer.byteLength(resumed.items[0].hit.text) <= 120);
  const copies = await list({ ...next, offset: resumed.nextOffset, limit: 2 });
  assert.deepEqual(shas(copies), keys);
  assert.deepEqual(copies.items[1].hit, resumed.items[0].hit);
  assert.equal(reads.mock.callCount(), 1);
});

test("cancelling after a project note is parsed and immediately retrying does not read it again", async t => {
  const { list, note, keys, rpc, cancel } = setup(t, [{ projects: ["A", "B"] }, { projects: ["A", "B"] }]);
  note(0, [], [obs(null, "needle first")]);
  note(1, [], [obs(null, "needle second")]);
  const args = { ...album("project"), ...deep, limit: 1 };
  const first = await list(args);
  const next = { ...args, snapshotId: first.snapshotId, offset: first.nextOffset };
  const original = IrisVault.prototype.loadNoteDoc;
  let retry;
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc", function(...params) {
    const doc = original.apply(this, params);
    // Abort before the asynchronous handle.close() can finish.
    if (!retry) {
      cancel("abort-project");
      retry = list(next);
    }
    return doc;
  });
  assert.equal(await rpc(next, null, "abort-project"), null);
  assert.deepEqual(shas(await retry), [keys[1]]);
  assert.equal(reads.mock.callCount(), 1);
});

test("only terse App rows carry bounded name hints; explicit titles, stored order and later meaningful names survive", async t => {
  const screenshot = "Screenshot 2026-12-25 at 6.30.15 PM.png";
  const { list, vault, keys, query } = setup(t, [
    { userTitle: "image.png", originalNames: [screenshot] },
    { aiTitle: "image.png", originalNames: ["real.png"] },
    { originalNames: ["image.png", screenshot] },
    { originalNames: [screenshot, "image.png"] },
    { originalNames: ["image.png", "payment-error.png"], seenCount: 12 },
    {},
  ]);
  const before = fs.readFileSync(vault.indexPath);
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  const full = await list(all);
  const overview = await list(album("none"));
  assert.deepEqual(overview.items.map(i => i.pillNameHint), [
    { title: "image.png", nameKind: "name" },
    { title: "image.png", nameKind: "name" },
    { title: "image.png", nameKind: "clipboard" },
    { title: screenshot, nameKind: "screenshot" },
    { title: "payment-error.png", nameKind: "name", filenameTitle: true },
    { title: keys[5].slice(0, 12), nameKind: "sha" },
  ]);
  assert.ok(overview.items.every(i => !("originalNames" in i) && !("userTitle" in i) && !("aiTitle" in i)));
  assert.ok(full.items.every(i => !("pillNameHint" in i)));
  for (const { items } of [full, overview]) assert.deepEqual(items.map(i => i.seenCount), [1, 1, 1, 1, 12, 1]);
  assert.equal(reads.mock.callCount(), 0);
  const model = query({ fields: ["title", "originalNames"] });
  assert.deepEqual(model.items.map(i => i.title), full.items.map(i => i.title));
  assert.deepEqual(model.items.map(i => i.title), overview.items.map(i => i.title));
  assert.deepEqual(model.items.map(i => i.originalNames), full.items.map(i => i.originalNames));
  assert.doesNotMatch(JSON.stringify(model), /pillNameHint|filenameTitle/);
  assert.deepEqual(fs.readFileSync(vault.indexPath), before);
});

test("compact directory and overview rows keep name provenance and valid times without leaking the originals", async t => {
  const epoch = "1970-01-01T00:00:00." + "0".repeat(270000) + "Z";
  const { list } = setup(t, [
    { firstSeenAt: epoch, userTitle: "image.png", originalNames: ["meaningful.png"], seenCount: 17 },
    { firstSeenAt: "2026-02-30", fileMtime: epoch, originalNames: ["image.png"], seenCount: 43 },
  ]);
  for (const args of [all, album("none")]) {
    const first = await list(args);
    assert.equal(first.nextOffset, 1);
    const second = await list({ ...args, snapshotId: first.snapshotId, offset: first.nextOffset });
    assert.equal(second.nextOffset, null);
    const [manual, paste] = [...first.items, ...second.items];
    assert.deepEqual([manual.seenCount, paste.seenCount], [17, 43]);
    for (const item of [manual, paste]) {
      assert.equal(item.truncated, true);
      assert.equal(item.title, "image.png");
      assert.ok(!("originalNames" in item) && !("userTitle" in item));
    }
    assert.deepEqual(manual.pillNameHint, { title: "image.png", nameKind: "name" });
    assert.deepEqual(paste.pillNameHint, { title: "image.png", nameKind: "clipboard" });
    assert.equal(manual.firstSeenAt, new Date(0).toISOString());
    assert.equal(paste.firstSeenAt, null);
    assert.equal(paste.fileMtime, new Date(0).toISOString());
  }
});

test("oversized rows retain the selected filename provenance and count without expanding the wire budget", async t => {
  const { list, vault } = setup(t, [{ originalNames: ["image.png", "011.PNG"],
    seenCount: 21, fileMtime: "2024-01-01T00:00:00." + "0".repeat(270000) + "Z" }]);
  const before = fs.readFileSync(vault.indexPath);
  for (const args of [all, album("none"), album("project")]) {
    const [row] = (await list(args)).items;
    assert.equal(row.truncated, true);
    assert.equal(row.seenCount, 21);
    assert.deepEqual(row.pillNameHint, { title: "011.PNG", nameKind: "name", filenameTitle: true });
    assert.ok(!("originalNames" in row));
  }
  assert.deepEqual(fs.readFileSync(vault.indexPath), before);
});

test("oversized album rows retain distinct stable group identity, title and preview eligibility", async t => {
  const prefix = "项目".repeat(1000);
  const { list } = setup(t, [{ projects: [prefix + "1", prefix + "2"], bitDepth: 8, interlace: 0, exifOrientation: 1,
    userTitle: "相同的超长标题".repeat(30000), summary: "大".repeat(200000) }]);
  const args = album("project");
  const first = await list(args);
  assert.equal(first.nextOffset, 1);
  const second = await list({ ...args, snapshotId: first.snapshotId, offset: first.nextOffset });
  assert.equal(second.nextOffset, null);
  assert.notEqual(first.items[0].groupKey, second.items[0].groupKey);
  for (const page of [first, second]) {
    const [item] = page.items;
    assert.equal(item.truncated, true);
    assert.match(item.title, /^相同的超长标题/);
    assert.deepEqual(item.pillNameHint, { title: item.title, nameKind: "name" });
    assert.ok(Buffer.byteLength(item.pillNameHint.title) <= 640);
    assert.match(item.pillNameHint.title, /…$/);
    assert.equal(item.pixelOpsSupported, true);
    assert.equal(typeof item.browserPreviewEligible, "boolean");
    assert.ok(!("projects" in item) && !("summary" in item));
  }
  assert.deepEqual((await list(args)).items, first.items);
});

test("a pending intent appearing during aggregation invalidates the just-read associations before publication", async t => {
  const { list, vault, keys, note } = setup(t, [{}, {}]);
  note(0, ["changed"]);
  note(1);
  const intent = path.join(vault.pendingDir, keys[0] + ".json");
  const original = IrisVault.prototype.loadNoteDoc;
  t.mock.method(IrisVault.prototype, "loadNoteDoc", function(sha, options) {
    const doc = original.call(this, sha, options);
    if (sha === keys[0]) fs.writeFileSync(intent, "{}");
    return doc;
  });
  const result = await list(folders);
  assert.equal(result.unresolvedCount, 1);
  assert.deepEqual(result.items.map(i => [i.group, i.count]), [["unlinked", 1]]);
  assert.ok(fs.existsSync(intent) && !fs.existsSync(vault.lockPath));
});

test("24/48 page defaults and the actual 256 KiB frame cap apply before returning repeatable folder pages", async t => {
  const { list, note, keys } = setup(t, Array.from({ length: 55 }, (_, i) => ({ userTitle: "会话" + i })));
  for (let i = 0; i < keys.length; i++) note(i, [String(i).padStart(8, "0") + "a".repeat(3600)]);
  const images = await list(all);
  assert.equal(images.items.length, 48);
  assert.equal(images.nextOffset, 48);
  const first = await list(folders);
  assert.equal(first.items.length, 24);
  assert.equal(first.nextOffset, 24);
  const next = await list({ ...folders, offset: first.nextOffset, snapshotId: first.snapshotId });
  assert.equal(next.items[0].name, "会话24");
  const bounded = await list({ ...folders, limit: 100 }, null, "长".repeat(40000));
  assert.ok(bounded.items.length > 0 && bounded.items.length < bounded.total);
  assert.equal(bounded.nextOffset, bounded.items.length);
  assert.deepEqual((await list({ ...folders, snapshotId: first.snapshotId })).items, first.items);
});

test("folder sort uses all candidates, not just the current page; equal counts break on SHA", async t => {
  const { list, note } = setup(t, [
    { projects: ["项目10"], lastSeenAt: "2026-12-20" }, { projects: ["项目2"], lastSeenAt: "2026-12-21" },
    { projects: ["项目2"], lastSeenAt: "2026-12-22" }, { projects: ["项目1"], lastSeenAt: "invalid" },
  ]);
  for (let i = 0; i < 4; i++) note(i, ["C"]);
  for (const [sortBy, asc, desc] of [["count", "102", "210"], ["name", "021", "120"], ["activity", "120", "210"]]) {
    for (const [order, expected] of [["asc", asc], ["desc", desc]]) {
      const args = { ...folders, sortBy, order, limit: 1 };
      const page = await list(args);
      const names = [page.items[0].name];
      for (const offset of [1, 2]) names.push((await list({ ...args, snapshotId: page.snapshotId, offset })).items[0].name);
      assert.deepEqual(names, [...expected].map(i => ["项目1", "项目10", "项目2"][i]));
    }
  }
});

test("conversation deep search only reads matching observations, returns one UTF-8 bounded excerpt and preserves metadata hits", async t => {
  const { list, note, keys } = setup(t, [{ projects: ["P"] }, { projects: ["P"] }, { summary: "needle from metadata" }]);
  note(0, ["A"], [obs("B", "needle-private"), obs("a", "needle-wrong-case"), obs(null, "needle-null")]);
  note(1, [], [obs("A", "needle-old"), obs("A", "中".repeat(80) + "Needle-visible" + "文".repeat(100)), obs("B", "needle-private")]);
  note(2, ["A"]);
  const p = (await list(folders)).items.find(i => i.kind === "project");
  const a = (await list({ ...folders, nodeId: p.nodeId })).items.find(i => i.conversationId === "A");
  const local = await list({ ...all, nodeId: a.nodeId, ...deep }, "B");
  assert.deepEqual(shas(local), [keys[1]]);
  const { hit } = local.items[0];
  assert.equal(hit.id, "obs_1");
  assert.ok(Buffer.byteLength(hit.text) <= 120);
  assert.match(hit.text, /Needle-visible/);
  assert.doesNotMatch(hit.text, /private|�/);
  assert.deepEqual(shas(await list(deep, "A")), [keys[2], keys[1]]);
  assert.deepEqual(shas(await list({ ...all, nodeId: p.nodeId, ...deep })), [keys[0], keys[1]]);
  assert.equal((await list({ ...all, query: "needle" })).total, 1);
  assert.equal((await list({ ...all, ...deep })).total, 3);
  assert.equal((await list(deep)).total, 0);
});

test("deep AND combines eligible observations only, retaining the newest contributing crop or metadata hit", async t => {
  const { list, note, keys } = setup(t, [
    { summary: "amber", width: 2600 }, { userTitle: "amber" }, { tags: ["amber", "blue", "violet"] },
    { userTitle: "amber" },
  ]);
  note(0, ["A"], [obs("A", "violet"), { ...obs("A", "blue crop"), level: "verified-1:1",
    region: { x: 0, y: 0, w: 3, h: 4 }, cropEvidence: "covered" }, obs("A", "amber"), obs("B", "violet blue")]);
  note(1, ["A"], [obs("A", "blue"), obs("a", "violet"), obs(null, "violet"), obs("B", "violet")]);
  note(2, ["A"], [obs("A", "blue"), obs("A", "amber"), obs("B", "violet")]);
  note(3, ["A"], [obs("A", "blue")]);
  async function hits(scope, host) {
    const args = { scope, query: "amber blue violet", searchIn: "all", limit: 1 };
    const items = [];
    let page = await list(args, host);
    for (;;) {
      items.push(...page.items);
      if (page.nextOffset === null) return items;
      page = await list({ ...args, snapshotId: page.snapshotId, offset: page.nextOffset }, host);
    }
  }
  const scoped = await hits("conversation", "A");
  assert.deepEqual(scoped.map(row => row.sha256), [keys[2], keys[0]]);
  assert.deepEqual(scoped.map(row => row.hit), [
    { id: "obs_1", text: "amber" }, { id: "obs_1", text: "blue crop", cropEvidence: "covered" },
  ]);
  const unscoped = await hits("all");
  assert.deepEqual(unscoped.map(row => row.sha256), [keys[2], keys[0], keys[1]]);
  assert.deepEqual(unscoped[1].hit, { id: "obs_3", text: "violet blue" });
  assert.deepEqual(unscoped[2].hit, { id: "obs_3", text: "violet" });
});

test("bounded slices allow empty intermediate pages, repeated backwards reads, and no scan through a changed index", async t => {
  const { list, rpc, note, keys, vault, items } = setup(t, Array.from({ length: 132 }, () => ({})));
  for (let i = 0; i < 132; i++) note(i, [], i >= 129 ? [obs("A", "needle")] : []);
  const args = { ...all, ...deep, limit: 1 };
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  let part = await list(args);
  assert.ok(!part.scanComplete && part.scanned > 0 && part.scanned <= 128);
  assert.equal(part.totalCandidates, 132);
  assert.equal(part.total, 0);
  assert.equal(part.items.length, 0);
  assert.equal(reads.mock.callCount(), part.scanned);
  const next = offset => list({ ...args, snapshotId: part.snapshotId, offset });
  const first = part;
  const pages = [];
  while (!part.scanComplete) {
    const scanned = part.scanned;
    assert.ok(part.nextOffset > part.offset);
    part = await next(part.nextOffset);
    assert.ok(part.scanned > scanned && part.scanned - scanned <= 128);
    if (part.items.length) pages.push(part);
  }
  assert.equal(part.total, 3);
  assert.equal(part.nextOffset, null);
  assert.deepEqual(pages.flatMap(shas), keys.slice(129));
  assert.equal((await next(0)).nextOffset, first.nextOffset);
  assert.deepEqual((await next(pages[0].offset)).items, pages[0].items);
  assert.equal(reads.mock.callCount(), 132);
  const again = await list(args);
  vault.saveIndex({ items });
  const stale = await rpc({ ...args, snapshotId: again.snapshotId, offset: again.nextOffset });
  assert.equal(stale.result.structuredContent.error.code, "SNAPSHOT_EXPIRED");
});

test("byte budget defers rather than dropping the next note; cancellation discards a partially scanned page", async t => {
  const { list, note, keys, rpc, cancel } = setup(t, [{}, {}, {}]);
  const prefix = "x".repeat(2200000);
  note(0, [], [obs("A", prefix)]);
  note(1, [], [obs("A", prefix + "needle")]);
  note(2);
  const opts = { ...all, ...deep };
  const first = await list(opts);
  assert.equal(first.scanned, 1);
  assert.equal(first.nextOffset, 1);
  assert.equal(first.skipped, 0);
  const next = { ...opts, snapshotId: first.snapshotId, offset: 1 };
  const slow = rpc(next, null, "deep");
  cancel("deep");
  assert.equal(await slow, null);
  assert.deepEqual(shas(await list(next)), [keys[1]]);
});

test("cold aggregation shares a cancellable flight, yields between notes and does not publish a mixed generation", async t => {
  const { vault, items, keys, list, note, rpc, cancel } = setup(t, Array.from({ length: 2000 }, () => ({})));
  for (let i = 0; i < 2000; i++) note(i, ["A"]);
  const raw = t.mock.method(IrisVault.prototype, "loadIndexRaw");
  const orig = IrisVault.prototype.loadNoteDoc;
  let changed = false;
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc", function(...args) {
    const doc = orig.apply(this, args);
    if (!changed && args[0] === keys[2]) {
      changed = true;
      note(0, ["B"]);
      items[keys[0]].userTitle = "changed";
      vault.saveIndex({ items });
    }
    return doc;
  });
  const abandoned = rpc(folders, "C", "stop");
  cancel("stop");
  assert.equal(await abandoned, null);
  await tick();
  assert.equal(reads.mock.callCount(), 0);
  raw.mock.resetCalls();
  const shared = rpc(folders, "A", "shared");
  const survivor = list(folders, "B");
  cancel("shared");
  assert.equal(await shared, null);
  await tick();
  assert.ok(reads.mock.callCount() <= 128);
  const result = await survivor;
  assert.equal(raw.mock.callCount(), 2, "one initial load plus the changed generation");
  assert.ok(changed);
  assert.equal(result.items.find(i => i.current).conversationId, "B");
  assert.equal(result.items.find(i => i.conversationId === "A").count, 1999);
  const before = reads.mock.callCount();
  assert.deepEqual(shas(await list({}, "B")), [keys[0]]);
  assert.equal(reads.mock.callCount(), before);
});

test("same-process writes invalidate only their SHA; metadata snapshots survive writes, not host changes or expiry", async t => {
  const { dir, vault, list, rpc } = setup(t, []);
  const ingest = i => {
    const file = path.join(dir, i + ".png");
    fs.writeFileSync(file, PNG.sync.write(new PNG({ width: i, height: 2 })));
    return vault.ingestFile(file, { conversationId: "A", aiTitle: "图" + i });
  };
  ingest(1);
  const second = ingest(2);
  const opts = { ...byName, limit: 1 };
  const start = await list(opts, "A");
  const next = { ...opts, snapshotId: start.snapshotId, offset: 1 };
  assert.equal((await list(next, "A")).items[0].title, "图2");
  vault.appendNote(second.sha256, { conversationId: "B", level: "overview", content: "note", aiTitle: "新标题" });
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  assert.deepEqual(shas(await list({}, "B")), [second.sha256]);
  assert.deepEqual(reads.mock.calls.map(c => c.arguments[0]), [second.sha256]);
  assert.equal((await list(next, "A")).items[0].title, "图2");
  assert.equal((await rpc(next, "B")).error.code, -32602);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 300_001);
  assert.equal((await rpc(next, "A")).result.structuredContent.error.code, "SNAPSHOT_EXPIRED");
});

test("hot thumbs reuse the raw projection, re-read a replaced index and verify even a same-size corrupt original", async t => {
  const { vault, dir, list } = setup(t, []);
  const file = path.join(dir, "test.png"), bytes = PNG.sync.write(new PNG({ width: 7, height: 4 }));
  fs.writeFileSync(file, bytes);
  const { sha256, blobPath } = vault.ingestFile(file);
  const read = t.mock.method(IrisVault.prototype, "loadIndexRaw");
  const get = () => getAppImage(vault, { sha256, tier: "thumb" });
  await list(folders);
  await get();
  await get();
  assert.equal(read.mock.callCount(), 1);
  const stat = fs.statSync(vault.indexPath), replacement = path.join(dir, "copy.json");
  fs.copyFileSync(vault.indexPath, replacement);
  fs.utimesSync(replacement, stat.atime, stat.mtime);
  fs.renameSync(replacement, vault.indexPath);
  await get();
  assert.equal(read.mock.callCount(), 2);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(blobPath, bytes);
  await assert.rejects(get(), { code: "IMAGE_CORRUPT" });
});

test("P2-05: generated folder names match both Chinese and English displayed names without changing sort order", async t => {
  const march15 = "2026-03-15T10:00:00.000Z";
  const { list, note } = setup(t, [
    { originalNames: ["IMG_0001.png"], lastSeenAt: march15 },
    { originalNames: ["IMG_0002.png"], lastSeenAt: march15 },
  ]);
  note(0, [{ conversationId: "conv-dated", recordedAt: march15 }]);
  note(1, []);
  for (const query of ["未关联对话的本地图片", "Unlinked local images"]) {
    const res = await list({ ...folders, query });
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].kind, "unlinked");
  }
  for (const query of ["3月15日的对话", "Conversation on March 15", "Conversation 3/15"]) {
    const res = await list({ ...folders, query });
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].conversationId, "conv-dated");
  }
});
