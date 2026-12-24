import assert from "node:assert/strict";
import test from "node:test";
import { auditStatus, filterOperations, requestLogPage } from "../app/health.mjs";

test("P2-08: the drawer passes the snapshot cursor and never derives an offset from filtered entries", async () => {
  const requests = [];
  const call = async (tool, args) => {
    requests.push([tool, args]);
    return { nextCursor: "snapshot:anchor", nextOffset: 100, items: [] };
  };
  const page = await requestLogPage(call);
  await requestLogPage(call, page.nextCursor);
  assert.deepEqual(requests, [["logs", { limit: 100 }], ["logs", { cursor: "snapshot:anchor", limit: 100 }]]);
});

test("health filters keep the server order, include later pages and never mutate loaded records", () => {
  const first = Object.freeze([
    { event: "crop", ok: true, durationMs: 3 },
    { event: "inspect", ok: true, durationMs: 2 },
    { event: "crop", ok: false, code: "CACHE_BUSY" },
  ]);
  const second = Object.freeze([
    { event: "ingest.commit", ok: false, code: "SHA256_MISMATCH" },
    { event: "crop", ok: true, durationMs: 1 },
  ]);
  assert.deepEqual(filterOperations(first, "ingest.commit", "failure"), []);
  const both = Object.freeze([...first, ...second]);
  assert.deepEqual(filterOperations(both, "ingest.commit", "failure"), [second[0]]);
  assert.deepEqual(filterOperations(both, "", "failure"), [first[2], second[0]]);
  assert.deepEqual(filterOperations(both, "crop", ""), [first[0], first[2], second[1]]);
  assert.deepEqual(filterOperations(both, "crop", "success"), [first[0], second[1]]);
  assert.deepEqual(filterOperations(both, "", ""), both);
});

test("health audit distinguishes warnings, failed verification and failed lock release from a clean vault", () => {
  const clean = { ok: true, warningCount: 0, errorCount: 0 };
  assert.equal(auditStatus(clean).tone, "ok");
  assert.equal(auditStatus({ ...clean, warningCount: 2 }).tone, "notice");
  assert.equal(auditStatus({ ...clean, ok: false, code: "VAULT_NOT_FOUND" }).tone, "error");
  assert.equal(auditStatus({ ...clean, warningCount: 2, errorCount: 101 }).tone, "error");
  const unlock = auditStatus({ ...clean, warningCount: 1, lockReleased: false });
  assert.equal(unlock.tone, "error");
  assert.match(unlock.title, /离线恢复/);
});
