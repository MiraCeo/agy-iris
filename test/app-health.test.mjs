import assert from "node:assert/strict";
import test from "node:test";
import { auditStatus, createHealth, filterOperations, requestLogPage } from "../app/health.mjs";
import { setLocale, t as translate } from "../app/i18n.mjs";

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
  const lease = auditStatus({ ...clean, leaseReleased: false });
  assert.equal(lease.tone, "notice");
  assert.match(lease.title, /校验租约释放失败/);
});

test("health events, verification and warning counters follow the selected language", t => {
  t.after(() => setLocale("zh"));
  setLocale("en");
  assert.equal(auditStatus({ ok: true }).title, "Vault verified");
  assert.match(auditStatus({ ok: true, lockReleased: false }).title, /Offline recovery/);
  assert.equal(auditStatus({ ok: true, errorCount: 0, warningCount: 0, leaseReleased: false }).tone, "notice");
  assert.match(auditStatus({ ok: true, errorCount: 0, warningCount: 0, leaseReleased: false }).title, /Verify lease could not be released/);
  assert.equal(translate("已加载 {0} / {1} 条", 5, 39), "Loaded 5 of 39");
  assert.equal(translate("定位原件"), "Reveal original");
  setLocale("zh");
  assert.equal(auditStatus({ ok: false }).title, "校验未通过");
});

test("P2-04: disabled health toggle refuses opening or firing epochless health/logs calls", () => {
  const listeners = new Map(), attrs = new Map();
  let calls = 0;
  const toggle = {
    disabled: true,
    setAttribute: (k, v) => attrs.set(k, v),
    addEventListener: (k, fn) => listeners.set(k, fn),
    removeEventListener: k => listeners.delete(k),
  };
  const root = { id: "health", hidden: true, append() {}, replaceChildren() {} };
  const health = createHealth({ root, toggle, call: async () => { calls++; return {}; } });
  listeners.get("click")();
  assert.equal(root.hidden, true);
  assert.equal(calls, 0);
  health.destroy();
});
