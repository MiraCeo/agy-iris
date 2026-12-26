import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { auditStatus, createHealth, filterOperations, logRow, renderSummary, requestLogPage } from "../app/health.mjs";
import { setLocale, t as translate } from "../app/i18n.mjs";
import { dom, find, mountApp } from "./app-fixture.mjs";

test("health renders live bilingual crop slots and distinguishes prewarm capacity from CACHE_BUSY", t => {
  dom(t);
  t.after(() => setLocale("zh"));
  const slots = (used, protectedCount) => ({ used, limit: 120, protected: protectedCount, graceMs: 5000 });
  function check(cropSlots, warnings, zh, en) {
    renderSummary(document.body, { cropSlots, warnings, cropsBytes: cropSlots ? 1024 : null });
    const metrics = find(document.body, "health-metrics"), alert = find(document.body, "health-notices");
    for (const [locale, slotLabel, protectedLabel, unknown, expected] of [
      ["zh", "缓存槽位", "近 5 秒保护", "未知", zh],
      ["en", "Cache slots", "Protected (5s)", "Unknown", en],
    ]) {
      setLocale(locale);
      const values = Object.fromEntries(metrics.children.map(row => row.children.map(node => node.textContent)));
      assert.equal(values[slotLabel], cropSlots ? `${cropSlots.used} / 120` : unknown);
      assert.equal(values[protectedLabel], cropSlots ? String(cropSlots.protected) : unknown);
      assert.equal(alert.dataset.tone, expected.length ? "notice" : "ok");
      assert.deepEqual(alert.children.map(node => node.textContent), expected);
      if (!expected.length) assert.equal(alert.textContent, locale === "zh" ? "无待处理告警" : "No outstanding warnings");
    }
  }
  check(slots(117, 0), [], [], []);
  check(slots(120, 119), [], ["无空闲预热槽位，冷缓存仍可淘汰。"], ["No free prewarm slots. Cold files can still be evicted."]);
  check(slots(121, 120), ["VAULT_LOCK"], ["受保护的槽位已达上限，生成新概览或裁切图时可能遇到 CACHE_BUSY。", "资料库锁占用"],
    ["Protected slots have reached the limit. New overviews or crops may hit CACHE_BUSY.", "Vault locked"]);
  check(null, ["CROPS_UNAVAILABLE"], ["无法统计裁切缓存"], ["Cannot measure crop cache"]);
});

test("activity rows translate diagnostics in the event cell in place and leave legacy rows alone", t => {
  dom(t);
  t.after(() => setLocale("zh"));
  const ref = "a83f21cd";
  const samples = [
    [{ event: "overview", source: "prewarm", strategy: "fold", ref, cached: false },
      "预热 · 折叠 · #a83f21cd · 新生成", "Prewarm · Fold · #a83f21cd · Generated"],
    [{ event: "crop", source: "mcp", strategy: "crop", ref, cached: true },
      "MCP · 裁切 · #a83f21cd · 缓存命中", "MCP · Crop · #a83f21cd · Cache hit"],
    [{ event: "inspect", source: "cli", strategy: "single" }, "CLI · 单图", "CLI · Single"],
    [{ event: "overview", strategy: "pages" }, "分页", "Pages"],
    [{ event: "verify", source: "app" }, "App", "App"],
    [{ event: "note", ref }, "#a83f21cd", "#a83f21cd"],
    [{ event: "crop", cached: false }, "新生成", "Generated"],
    [{ event: "reveal" }],
  ];
  for (const [item, zh, en] of samples) {
    setLocale("zh");
    const row = logRow({ recordedAt: "2026-01-01T00:00:00.000Z", ok: true, durationMs: 1, ...item });
    document.body.replaceChildren(row);
    assert.equal(row.children.length, 5);
    const cell = row.children[1];
    assert.equal(cell.title, item.event);
    assert.equal(cell.children.length, zh ? 1 : 0);
    for (const [locale, expected] of [["zh", zh], ["en", en], ["zh", zh]]) {
      setLocale(locale);
      assert.equal(find(cell, "health-log-detail")?.textContent, expected);
      if (!expected) assert.equal(cell.textContent, locale === "zh" ? "定位原件" : "Reveal original");
    }
  }
});

test("P2-08: Health passes the snapshot cursor and never derives an offset from filtered entries", async () => {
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
  assert.deepEqual(auditStatus({ ...clean, leaseReleased: false }), auditStatus(clean));
});

test("health events, verification and warning counters follow the selected language", t => {
  t.after(() => setLocale("zh"));
  setLocale("en");
  assert.equal(auditStatus({ ok: true }).title, "Vault verified");
  assert.match(auditStatus({ ok: true, lockReleased: false }).title, /Offline recovery/);
  assert.equal(translate("已加载 {0} / {1} 条", 5, 39), "Loaded 5 of 39");
  assert.equal(translate("定位原件"), "Reveal original");
  setLocale("zh");
  assert.equal(auditStatus({ ok: false }).title, "校验未通过");
});

test("Health loads lazily and preserves both scroll positions, filters and log cursor on Back", async t => {
  const { health: root } = dom(t);
  const calls = [];
  let backs = 0;
  const health = createHealth({
    root, onBack: () => backs++,
    async call(name, args) {
      calls.push([name, args]);
      if (name === "health") return { warnings: [] };
      const item = { recordedAt: "2026-01-01T00:00:00.000Z", event: args.cursor ? "crop" : "inspect", ok: true };
      return { items: [item], total: 2, nextCursor: args.cursor ? null : "snapshot:anchor" };
    },
  });
  health.setCacheClear(true);
  assert.deepEqual(calls, []);
  assert.equal(root.children.length, 0);
  health.show();
  await tick();
  const get = name => root.querySelector(".health-" + name);
  assert.equal(document.activeElement, get("back"));
  get("event").value = "crop";
  get("outcome").value = "success";
  get("event").onchange();
  assert.match(get("counter").textContent, /匹配 0 条/);
  get("overview").scrollTop = 135;
  get("scroll").scrollTop = 345;
  health.hide();
  assert.equal(root.hidden, true);
  await get("refresh").onclick();
  await get("more").onclick();
  health.show();
  assert.equal(get("event").value, "crop");
  assert.equal(get("outcome").value, "success");
  assert.equal(get("overview").scrollTop, 135);
  assert.equal(get("scroll").scrollTop, 345);
  assert.equal(get("more").hidden, false);
  await get("more").onclick();
  assert.equal(get("more").hidden, true);
  assert.match(get("counter").textContent, /匹配 1 条.*2 \/ 2/);
  assert.deepEqual(calls, [
    ["health", { mode: "summary" }], ["logs", { limit: 100 }], ["logs", { limit: 100, cursor: "snapshot:anchor" }],
  ]);
  get("back").onclick();
  assert.equal(backs, 1);
  health.destroy();
  health.show();
  assert.equal(root.hidden, true);
  assert.equal(root.children.length, 0);
  assert.equal(calls.length, 3);
});

test("FE-P2-12: filtering cannot resurrect an expired cursor; refresh starts a new snapshot", async t => {
  const { health: root } = dom(t);
  const cursors = [];
  const health = createHealth({
    root,
    async call(name, { cursor }) {
      if (name === "health") return { warnings: [] };
      cursors.push(cursor);
      if (cursor) throw Object.assign(new Error(), { code: "LOG_CURSOR_EXPIRED" });
      return { items: [{ recordedAt: "2026-01-01", event: "crop", ok: true }], total: 2, nextCursor: "snapshot:anchor" };
    },
  });
  health.show();
  await tick();
  const more = find(root, "health-more"), event = find(root, "health-event");
  await more.onclick();
  event.value = "crop";
  event.onchange();
  assert.match(find(root, "health-counter").textContent, /匹配 1 条/);
  assert.match(find(root, "health-log-error").textContent, /过期/);
  assert.equal(more.hidden, true);
  await more.onclick();
  await find(root, "health-refresh").onclick();
  assert.deepEqual(cursors, [undefined, "snapshot:anchor", undefined]);
  assert.equal(more.hidden, false);
  health.destroy();
});

test("Health retains a single verify or clear task across navigation without scrolling a hidden page", async t => {
  const { health: root } = dom(t);
  const calls = [];
  let release;
  const health = createHealth({
    root,
    async call(name, args) {
      calls.push(args.mode ?? args.action ?? name);
      if (name === "logs") return { items: [], total: 0 };
      if (args.mode === "summary") return { warnings: [] };
      return new Promise(resolve => { release = resolve; });
    },
  });
  health.setCacheClear(true);
  health.show({ cache: true });
  assert.equal(document.activeElement, root.querySelector(".health-maintenance"));
  await tick();
  const verify = root.querySelector(".health-verify"), report = root.querySelector(".health-report");
  const clear = find(root, "btn clear-both");
  let scrolls = 0;
  report.scrollIntoView = () => scrolls++;
  const pending = verify.onclick();
  assert.equal(scrolls, 1);
  health.hide();
  health.show();
  assert.equal(clear.disabled, true);
  await verify.onclick();
  await clear.onclick();
  health.hide();
  const other = document.createElement("button");
  other.focus();
  release({ ok: true, warnings: [] });
  await pending;
  assert.equal(scrolls, 1);
  assert.equal(document.activeElement, other);
  assert.deepEqual(calls, ["summary", "logs", "verify"]);
  assert.equal(report.children[0].dataset.tone, "ok");
  await clear.onclick();
  health.show();
  const clearing = clear.onclick();
  health.hide();
  health.show();
  assert.equal(verify.disabled, true);
  await clear.onclick();
  await verify.onclick();
  health.hide();
  other.focus();
  release({ partial: false });
  await clearing;
  assert.equal(document.activeElement, other);
  assert.equal(verify.disabled, false);
  assert.deepEqual(calls, ["summary", "logs", "verify", "clearCache", "summary", "logs"]);
  health.destroy();
});

const allReceipt = { ok: true, action: "clearHistory", scope: "all", changed: true,
  clearedConversations: 2, clearedEntries: 15, revision: 5 };

test("Global Health clears all history without a conversation only for numeric governance capability 1", async t => {
  const writes = [];
  let historyClear = true;
  const ok = data => ({ content: [], structuredContent: { ok: true, data } });
  const { n, change } = await mountApp(t, { initial: null, server: {
    version: "0.5.2",
    settings: { vaultDir: "/fixture", vaultSource: "config", locale: "zh", hoverDwellMs: 0, revision: 1, vaultEpoch: 7 },
    reply({ name, arguments: args }, result) {
      if (name === "iris_app_open") result._meta = { "agy-iris/governance": { historyClear } };
      if (name === "iris_app_health") return ok({ warnings: [] });
      if (name === "iris_app_logs") return ok({ items: [], total: 0 });
      if (name === "iris_app_manage") {
        writes.push(args);
        return ok({ ...allReceipt, clearedConversations: 0, clearedEntries: 0 });
      }
      return result;
    },
  } });
  n["health-toggle"].onclick();
  await tick();
  const clear = () => find(n.health, "btn clear-history-all");
  assert.equal(clear(), undefined);
  for (historyClear of ["1", 0, 1, undefined]) {
    change(null, "focus");
    await tick();
    assert.equal(!!clear(), historyClear === 1);
    if (!clear()) continue;
    assert.equal(find(n.health, "btn clear-both"), undefined);
    await clear().onclick();
    assert.match(find(n.health, "clear-result").textContent, /0 个对话、0 条记录/);
  }
  assert.deepEqual(writes, [{ action: "clearHistory", scope: "all", vaultEpoch: 7 }]);
});

test("History shares the Health lock through refresh, renders a bilingual receipt and logs history.clear", async t => {
  const { health: root } = dom(t);
  t.after(() => setLocale("zh"));
  const calls = [];
  let release, finishLogs;
  const health = createHealth({
    root,
    async call(name, args, signal) {
      calls.push([name, args]);
      if (name === "health") return { warnings: [] };
      if (name === "logs") {
        if (!release) return { items: [], total: 0 };
        return new Promise(resolve => { finishLogs = resolve; });
      }
      assert.equal(signal.aborted, false);
      return new Promise(resolve => { release = resolve; });
    },
  });
  health.setCacheClear(true);
  health.setHistoryClear(true);
  health.show();
  const clear = find(root, "btn clear-history-all");
  assert.equal(clear.disabled, true);
  await tick();
  assert.equal(clear.textContent, "清空全部已发历史");
  const result = find(find(root, "health-history-clear"), "clear-result");
  const controls = [clear, find(root, "btn clear-both"), find(root, "health-refresh"), find(root, "health-verify")];
  const pending = clear.onclick();
  assert.equal(result.textContent, "正在清理已发历史…");
  for (const button of controls) {
    assert.equal(button.disabled, true);
    await button.onclick();
  }
  release({ ...allReceipt, lockReleased: true });
  await tick();
  assert.ok(controls.every(button => button.disabled));
  assert.deepEqual(calls, [
    ["health", { mode: "summary" }], ["logs", { limit: 100 }],
    ["manage", { action: "clearHistory", scope: "all" }],
    ["health", { mode: "summary" }], ["logs", { limit: 100 }],
  ]);
  finishLogs({ items: [{ recordedAt: "2026-01-01", event: "history.clear", ok: true }], total: 1 });
  await pending;
  assert.ok(controls.every(button => !button.disabled));
  assert.equal(result.dataset.tone, "ok");
  assert.match(result.textContent, /已发历史已清空.*已清理 2 个对话、15 条记录。/);
  const option = find(root, "health-event").children.find(item => item.value === "history.clear");
  const cell = find(root, "tbody").querySelector("tr").children[1];
  assert.equal(cell.title, "history.clear");
  assert.equal(cell.textContent, "清理已发历史");
  assert.equal(option.textContent, cell.textContent);
  setLocale("en");
  assert.equal(clear.textContent, "Clear all sent history");
  assert.match(result.textContent, /Sent history cleared.*Cleared 2 conversations and 15 entries\./);
  assert.equal(cell.textContent, "Clear sent history");
  assert.equal(option.textContent, cell.textContent);
  health.destroy();
});

test("Health reports lock and history errors, retires stale clear writes independently of cache", async t => {
  const { health: root } = dom(t);
  const calls = [];
  let respond, active;
  const health = createHealth({
    root,
    async call(name, args, signal) {
      calls.push(name);
      if (name === "health") return { warnings: [] };
      if (name === "logs") return { items: [], total: 0 };
      active = signal;
      return respond();
    },
  });
  health.show();
  await tick();
  health.setHistoryClear(true);
  const clear = find(root, "btn clear-history-all"), result = find(root, "clear-result");
  for (const [reply, message] of [
    [() => ({ ...allReceipt, scope: "current" }), /无法清理/],
    [() => ({ ...allReceipt, changed: false }), /无法清理/],
    [() => ({ ...allReceipt, clearedEntries: -1 }), /无法清理/],
    [() => ({ ...allReceipt, clearedConversations: 1.5 }), /无法清理/],
    [() => ({ ...allReceipt, lockReleased: false }), /锁释放失败/],
    [() => { throw { code: "HISTORY_UNREADABLE" }; }, /访问权限/],
    [() => { throw { code: "HISTORY_WRITE_FAILED", details: { committed: true, dirSyncFailed: true } }; }, /目录同步失败/],
    [() => { throw { code: "HISTORY_WRITE_FAILED", details: { lockReleased: false } }; }, /锁释放失败/],
    [() => { throw { code: "HISTORY_WRITE_FAILED" }; }, /无法清理已发历史/],
  ]) {
    respond = reply;
    calls.length = 0;
    await clear.onclick();
    assert.equal(result.dataset.tone, "error");
    assert.match(result.textContent, message);
    assert.deepEqual(calls, ["manage", "health", "logs"]);
  }
  calls.length = 0;
  let release;
  respond = () => new Promise(resolve => { release = resolve; });
  const pending = clear.onclick();
  health.setCacheClear(true);
  const cache = find(root, "btn clear-both");
  assert.equal(cache.disabled, true);
  assert.equal(active.aborted, false);
  health.setHistoryClear(false);
  assert.equal(active.aborted, true);
  assert.equal(find(root, "btn clear-history-all"), undefined);
  health.setHistoryClear(true);
  release(allReceipt);
  await pending;
  await clear.onclick();
  assert.deepEqual(calls, ["manage"]);
  assert.equal(cache.disabled, false);
  assert.equal(find(find(root, "health-history-clear"), "clear-result").textContent ?? "", "");
  health.destroy();
});
