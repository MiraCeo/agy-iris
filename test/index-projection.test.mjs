import assert from "node:assert/strict";
import test from "node:test";
import { InvalidParamsError, MAX_INLINE_BYTES, TOOLS } from "../src/mcp-server.mjs";
import { fixture, ref, seen } from "./index-fixture.mjs";

test("default index: 30 full Chinese titles and previews fit, the next page starts at 31", t => {
  const title = "题".repeat(16);
  const summary = "摘".repeat(48);
  const { call, query } = fixture(t, Array.from({ length: 31 }, () => ({ userTitle: title, summary })));
  const { page, bytes } = call();
  t.diagnostic(`30 × (16 + 48 Chinese characters), including nextCursor: ${bytes} UTF-8 bytes`);
  assert.equal(MAX_INLINE_BYTES, 8000);
  assert.equal(typeof page.nextCursor, "string");
  assert.ok(page.nextCursor);
  const expected = n => ({ ref: ref(n), date: "2026-12-23", title, preview: summary });
  assert.deepEqual(page, {
    matched: 31, items: Array.from({ length: 30 }, (_, i) => expected(i + 1)), nextCursor: page.nextCursor,
  });
  assert.deepEqual(query({ cursor: page.nextCursor }), { matched: 31, items: [expected(31)], nextCursor: null });
});

test("fields replace defaults, preserve first occurrence order and support 100 compact titles", t => {
  const { query } = fixture(t, Array.from({ length: 100 }, (_, i) => ({ aiTitle: "图" + i })));
  const refs = Array.from({ length: 100 }, (_, i) => ({ ref: ref(i + 1) }));
  assert.deepEqual(query({ fields: [], limit: 100 }), { matched: 100, items: refs, nextCursor: null });
  const titles = refs.map((item, i) => ({ ...item, title: "图" + i }));
  assert.deepEqual(query({ fields: ["title"], limit: 100 }), { matched: 100, items: titles, nextCursor: null });
  const ordered = query({ fields: ["tags", "title", "tags", "date", "title"], limit: 1 });
  assert.deepEqual(Object.keys(ordered.items[0]), ["ref", "tags", "title", "date"]);
  assert.equal(ordered.items.length, 1);
  assert.equal(ordered.matched, 100);
});

test("compact ranked sweeps retain explicit null dates, empty summaries and arrays", t => {
  const { query } = fixture(t, [{ aiTitle: "green leaf", clients: [] }]);
  const fields = ["date", "fileMtime", "summary", "tags", "projects", "clients", "originalNames"];
  assert.deepEqual(query({ query: "leaf green", sortBy: "fileMtime", fields }).items, [{
    ref: ref(1), date: null, fileMtime: null, summary: "", tags: [], projects: [], clients: [], originalNames: [],
  }]);
});

test("explicit index fields expose full summary, provenance, paths and timestamps only on request", t => {
  const row = {
    sha256: "a".repeat(64), aiTitle: "标题", summary: "摘要\n   第二行", noteStatus: "overview",
    projects: ["Demo"], tags: ["List"], clients: ["agy"], originalNames: ["test.png"],
    fileMtime: "2026-12-21T15:59:59.999Z",
  };
  const { vault, query } = fixture(t, [row]);
  const expected = {
    title: row.aiTitle, date: "2026-12-23", preview: "摘要 第二行", summary: row.summary,
    noteStatus: row.noteStatus, tags: row.tags, size: "32x16", format: "png", sha256: row.sha256,
    originalNames: row.originalNames, projects: row.projects, clients: row.clients,
    blobPath: vault.absPath(vault.blobRelPath(row.sha256, "png")), notePath: vault.absPath(vault.noteRelPath(row.sha256)),
    lastSeenAt: seen, fileMtime: row.fileMtime,
  };
  const fields = [...Object.keys(expected), "hit"];
  const schema = TOOLS.find(tool => tool.name === "iris_index").inputSchema.properties;
  assert.deepEqual([...schema.fields.items.enum].sort(), [...fields].sort());
  assert.deepEqual(query({ fields }).items, [{ ref: "a".repeat(12), ...expected }]);
});

test("stats is a separate full-vault response; invalid index options fail before paging", t => {
  const { vault, query } = fixture(t, [{ clients: ["agy", "cli"] }, { noteStatus: "verified-1:1" }]);
  assert.deepEqual(query({ stats: true, toolSummary: "count" }), {
    vaultDir: vault.root, indexPath: vault.indexPath, totalItems: 2, totalBlobBytes: 512,
    byNoteStatus: { none: 1, overview: 0, "verified-1:1": 1 }, byClient: { agy: 2, cli: 1 },
  });
  assert.deepEqual(query({ stats: false }), query());
  for (const [key, value] of Object.entries({
    client: "agy", project: "X", tag: "t", conversationId: "C", noteStatus: "none", query: "t",
    sortBy: "lastSeenAt", limit: 30, since: "2026-12-22", until: "2026-12-24",
    fields: [], cursor: "test", includeObservations: false,
  })) assert.throws(() => query({ stats: true, [key]: value }), InvalidParamsError, key);
  for (const limit of [0, -1, 101, 2.5, "30", null, false]) assert.throws(() => query({ limit }), InvalidParamsError);
  for (const args of [
    { fields: "title" }, { fields: ["ref"] }, { fields: ["title", "bytes"] }, { fields: [1] },
    { stats: 1 }, { includeObservations: "true" }, { includeObservations: true },
    { includeObservations: true, query: " \n " }, { sortBy: "firstSeenAt" },
  ]) assert.throws(() => query(args), InvalidParamsError, JSON.stringify(args));
});

test("title fallback and UTF-8 cuts preserve code points; queries still match hidden metadata", t => {
  const prefix = "字".repeat(13) + "🌍"; // 43 B: another emoji would cross the 45 B prefix limit.
  const lead = "🍏".repeat(35); // 140 B before ellipsis
  const { query } = fixture(t, [
    { userTitle: prefix + "🧭findTITLE", aiTitle: "hidden AI", summary: lead + "🚀findSUMMARY" },
    { aiTitle: "AI 标题", originalNames: ["abc.png"], summary: "  一\r\n 二\t三   " },
    { originalNames: ["first.png", "next.png"], summary: " \t\n" },
    {},
  ]);
  const { items } = query();
  assert.deepEqual(items.map(i => i.title), [prefix + "…", "AI 标题", "first.png", ref(4)]);
  assert.deepEqual(items.map(i => i.preview), [lead + "…", "一 二 三", undefined, undefined]);
  for (const { title, preview = "" } of items) {
    assert.ok(title.isWellFormed() && preview.isWellFormed());
    assert.ok(Buffer.byteLength(title) <= 48 && Buffer.byteLength(preview) <= 144);
  }
  for (const needle of ["findtitle", "findsummary", "hidden ai"]) {
    assert.deepEqual(query({ query: needle, fields: [] }).items, [{ ref: ref(1) }]);
  }
});

test("ref uses the shortest unique prefix in the whole vault, not just the selected rows", t => {
  const base = "abc123456789";
  const rows = ["123a", "123b", "2"].map(s => ({ sha256: (base + s).padEnd(64, "0"), tags: [s] }));
  const { query } = fixture(t, rows);
  assert.deepEqual(query({ fields: [] }).items.map(i => i.ref), [base + "123a", base + "123b", base + "2"]);
  assert.deepEqual(query({ tag: "123a" }).items, [{ ref: base + "123a", title: base + "123a", date: "2026-12-23" }]);
});

test("stray UTF-16 halves do not introduce replacement characters in the directory", t => {
  const { query } = fixture(t, [{ aiTitle: "图\ud800🌐片", summary: "前缀\udc00尾部" }]);
  const [item] = query().items;
  assert.equal(item.title, "图🌐片");
  assert.equal(item.preview, "前缀尾部");
});

test("ranges are [since, until) UTC instants on sortBy; ties sort by SHA, missing values come last", t => {
  const { query } = fixture(t, [
    { sha256: "d".repeat(64), fileMtime: "2026-12-23T08:00:00+08:00" },
    { sha256: "c".repeat(64), fileMtime: "2026-12-22T20:00:00-04:00" },
    { sha256: "b".repeat(64), fileMtime: "2026-12-23T23:59:59.999Z" },
    { sha256: "f".repeat(64), fileMtime: "2026-12-24T00:00:00Z" },
    { sha256: "a".repeat(64), lastSeenAt: "2026-12-24T00:00:00Z" },
  ]);
  const ids = args => query(args).items.map(i => i.ref[0]).join("");
  const range = { since: "2026-12-23", until: "2026-12-24" };
  const sortBy = "fileMtime";
  assert.equal(ids(range), "bcdf");
  assert.equal(ids({ sortBy, ...range }), "bcd");
  assert.equal(ids({ sortBy, since: "2026-12-23T01:00:00+01:00" }), "fbcd");
  assert.equal(ids({ sortBy, since: "2026-12-23T00:00:00.001" }), "fb");
  assert.equal(ids({ sortBy, until: "2026-12-23T00:00:00.001Z" }), "cd");
  const { items } = query({ sortBy });
  assert.equal(items.map(i => i.ref[0]).join(""), "fbcda");
  assert.deepEqual(items.map(i => i.date ?? null), ["2026-12-24", "2026-12-23", "2026-12-23", "2026-12-23", null]);
});

test("P1-03: unzoned stored times and boundaries are UTC even on a UTC+8 host", t => {
  const previous = process.env.TZ;
  process.env.TZ = "Asia/Shanghai";
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
  const unzoned = "2026-12-23T01:00:00";
  assert.equal(new Date(unzoned).getTimezoneOffset(), -480);
  const { query } = fixture(t, [unzoned, "2026-12-23T09:00:00+08:00", "2026-12-23T00:59:59Z"]
    .map(time => ({ lastSeenAt: time, fileMtime: time })));
  for (const sortBy of ["fileMtime", "lastSeenAt"]) {
    const day = query({ sortBy, since: "2026-12-23", until: "2026-12-24", fields: ["date"] });
    assert.deepEqual(day.items, [1, 2, 3].map(n => ({ ref: ref(n), date: "2026-12-23" })));
    const fromOne = query({ sortBy, since: unzoned, fields: [] });
    assert.deepEqual(fromOne.items, [1, 2].map(n => ({ ref: ref(n) })));
  }
});

test("P1-03: impossible stored dates sort with missing timestamps and cannot drift into a range", t => {
  const valid = "2026-02-28T01:00:00Z";
  const { query, vault } = fixture(t, ["2026-02-30T00:00:00Z", "2026-13-01", undefined, valid]
    .map(time => ({ lastSeenAt: time, fileMtime: time })));
  for (const sortBy of ["fileMtime", "lastSeenAt"]) {
    const { items } = query({ sortBy, fields: ["date", "fileMtime", "lastSeenAt"] });
    assert.deepEqual(items, [
      { ref: ref(4), date: "2026-02-28", fileMtime: valid, lastSeenAt: valid },
      ...[1, 2, 3].map(n => ({ ref: ref(n), date: null, fileMtime: null, lastSeenAt: null })),
    ]);
    assert.equal(query({ sortBy, since: "2026-03-02", until: "2026-03-03" }).matched, 0);
    assert.equal(query({ sortBy, until: "2027-01-01" }).matched, 1);
    assert.equal(vault.queryIndex({ sortBy }).items[0].shortId, ref(4));
  }
  assert.throws(() => vault.loadIndexRaw(), /Corrupt index/); // no relaxation for ordinary vault operations
});

test("P2-07: offset conversion cannot produce an expanded UTC year in a directory date", t => {
  const over = "9999-12-31T23:59:59-01:00", under = "0000-01-01T00:00:00+08:00";
  const min = "0000-01-01T08:00:00+08:00", max = "9999-12-31T22:59:59.999-01:00";
  const { query } = fixture(t, [over, under, min, max].map(time => ({ lastSeenAt: time, fileMtime: time })));
  for (const sortBy of ["lastSeenAt", "fileMtime"]) {
    assert.deepEqual(query({ sortBy, fields: ["date", sortBy] }).items, [
      { ref: ref(4), date: "9999-12-31", [sortBy]: max },
      { ref: ref(3), date: "0000-01-01", [sortBy]: min },
      { ref: ref(1), date: null, [sortBy]: null },
      { ref: ref(2), date: null, [sortBy]: null },
    ]);
    assert.equal(query({ sortBy, since: min }).matched, 2);
    assert.equal(query({ sortBy, until: max }).matched, 1);
  }
  for (const value of [under, over]) {
    for (const key of ["since", "until"]) assert.throws(() => query({ [key]: value }), InvalidParamsError);
  }
});

test("reject invalid civil dates, malformed timestamps and reversed or equal bounds", t => {
  const { query } = fixture(t, []);
  for (const value of ["", "2026", "12/23/2026", "2026-02-29", "2026-04-31T12:00:00Z", "2026-12-23T25:00:00Z"]) {
    for (const key of ["since", "until"]) assert.throws(() => query({ [key]: value }), InvalidParamsError, value);
  }
  for (const until of ["2026-12-22", "2026-12-23T08:00:00+08:00"]) {
    assert.throws(() => query({ since: "2026-12-23", until }), InvalidParamsError);
  }
  assert.deepEqual(query({ since: "2024-02-29" }), { matched: 0, items: [], nextCursor: null });
});

test("escaped fields spill to the next page intact; only a row too big on its own degrades", t => {
  const summary = '"\\'.repeat(1200); // Escaped JSON is > 4 kB per row.
  const { query } = fixture(t, [
    { summary }, { summary }, { summary: "大".repeat(8000), originalNames: ["🧭".repeat(5000)] }, { summary: "end" },
  ]);
  let page = query({ fields: ["summary", "originalNames", "blobPath", "notePath"] });
  const rows = [];
  for (;;) {
    assert.ok(page.items.length > 0);
    assert.equal(page.truncated, undefined);
    rows.push(...page.items);
    assert.ok(rows.length <= 4, "cursor did not advance");
    if (page.nextCursor === null) break;
    page = query({ cursor: page.nextCursor });
  }
  assert.deepEqual(rows.map(i => i.ref), [1, 2, 3, 4].map(ref));
  assert.deepEqual(rows.map(i => i.truncated), [undefined, undefined, true, undefined]);
  assert.deepEqual([rows[0].summary, rows[1].summary, rows[3].summary], [summary, summary, "end"]);
});

test("a huge single summary is clipped before snapshot accounting and leaves room for later pages", t => {
  const { query } = fixture(t, [{ summary: "汉".repeat(30_000) }, { summary: "end" }], { maxBytes: 16_000 });
  const first = query({ fields: ["summary"], limit: 1 });
  assert.ok(first.nextCursor);
  assert.equal(first.items[0].truncated, true);
  assert.ok(Buffer.byteLength(first.items[0].summary) > 7500);
  assert.ok(first.items[0].summary.endsWith("…"));
  assert.deepEqual(query({ cursor: first.nextCursor }).items, [{ ref: ref(2), summary: "end" }]);
});
