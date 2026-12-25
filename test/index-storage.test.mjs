import assert from "node:assert/strict";
import test from "node:test";
import { MAX_INLINE_BYTES } from "../src/mcp-server.mjs";
import { IrisVault } from "../src/vault.mjs";
import { fixture, ref } from "./index-fixture.mjs";

test("P1-02: 10,000 small projections retain only their own bytes, not shared Buffer slabs", t => {
  const count = 10_000, rowBytes = 2834, cap = 32 * 1024 * 1024;
  const overhead = Buffer.byteLength(JSON.stringify({ ref: ref(1), summary: "" }));
  const summary = "🌐" + "x".repeat(rowBytes - overhead - 4);
  const { vault, items, query, queries } = fixture(t, [{ summary }]);
  // Share the source summary instead of writing a 30 MiB index. Exercise
  // normal validation, projection, cursor commit and lookup on real rows.
  const [template] = Object.values(items);
  for (let i = 2; i <= count; i++) {
    const sha256 = ref(i).padEnd(64, "a");
    items[sha256] = { ...template, sha256, blobRelPath: vault.blobRelPath(sha256, "png"),
      noteRelPath: vault.noteRelPath(sha256) };
  }
  t.mock.method(IrisVault.prototype, "readIndexMap", () => ({ items }));
  const first = query({ fields: ["summary"], limit: 1 });
  assert.equal(first.matched, count);
  assert.equal(first.items[0].summary, summary);
  const snapshot = queries.prepare({ cursor: first.nextCursor });
  const buffers = new Set(snapshot.rows.map(({ data }) => data.buffer));
  const retained = [...buffers].reduce((sum, buffer) => sum + buffer.byteLength, 0);
  t.diagnostic("Backing bytes: " + retained + "; charged: " + snapshot.bytes + "; cap: " + cap);
  assert.ok(retained <= snapshot.bytes && snapshot.bytes <= cap);
  assert.equal(retained, count * rowBytes);
  assert.equal(buffers.size, count);
  assert.deepEqual(query({ cursor: first.nextCursor }).items, [{ ref: ref(2), summary }]);
});

test("P1-02: snapshot accounting charges a view's entire backing allocation", t => {
  const { queries, items, vault } = fixture(t, [{}], { maxBytes: 4096 });
  const page = queries.prepare({ fields: [] });
  const encode = () => Buffer.alloc(8192).subarray(0, 32);
  assert.throws(() => queries.freeze(page, vault, { items }, encode, MAX_INLINE_BYTES), { code: "SNAPSHOT_TOO_LARGE" });
});

test("freeze charges exact missing-index storage before note I/O and never retains metadata bodies", t => {
  const { queries, items, vault } = fixture(t, [{}, {}, {}]);
  const reads = t.mock.method(IrisVault.prototype, "loadNoteDoc");
  const query = Array.from({ length: 300 }, (_, i) => "term-" + i).join(" ");
  const freeze = () => {
    const page = queries.prepare({ query, fields: [], includeObservations: true });
    queries.freeze(page, vault, { items }, row => Buffer.alloc(Buffer.byteLength(JSON.stringify(row))), MAX_INLINE_BYTES);
    return page;
  };
  const partial = freeze();
  let vectorBytes = 0;
  for (const row of partial.rows) {
    assert.ok(!("it" in row));
    assert.equal(row.missing.length, 300);
    assert.equal(row.missing.buffer.byteLength, row.missing.byteLength);
    vectorBytes += row.missing.byteLength;
  }
  for (const item of Object.values(items)) item.summary = query;
  const complete = freeze();
  assert.ok(partial.bytes >= complete.bytes + vectorBytes);
  queries.maxBytes = partial.bytes - 1;
  for (const item of Object.values(items)) item.summary = "";
  assert.throws(freeze, { code: "SNAPSHOT_TOO_LARGE" });
  assert.equal(reads.mock.callCount(), 0);
});
