import { formatBytes as bytes, icon, el } from "./ui.mjs";
import { bind, errorLabel, key, languageTag, msg, setText, t, translateTemplate } from "./i18n.mjs";
import { cachePolicyBlock, cacheReceipt, clearSentHistory } from "./governance.mjs";

const operations = {
  inspect: msg("检查图片"), overview: msg("生成概览"), crop: msg("像素裁切"), note: msg("读写笔记"),
  "ingest.commit": msg("上传入库"), "ingest.cancel": msg("取消上传"), reveal: msg("定位原件"),
  verify: msg("全库校验"), recover: msg("提交恢复"), "rebuild-index": msg("重建索引"), "alias.set": msg("重命名对话"),
  "metadata.patch": msg("编辑元数据"), "record.delete": msg("删除记录"), "cache.clear": msg("清理缓存"),
  "history.clear": msg("清理已发历史"),
};
const sources = { mcp: "MCP", cli: "CLI", app: "App", prewarm: key("预热") };
const strategies = { single: key("单图"), fold: key("折叠"), pages: key("分页"), crop: key("裁切") };

const notices = {
  VAULT_LOCK: msg("资料库锁占用"), UPLOAD_LOCK: msg("上传锁占用"), THUMB_LOCK: msg("缩略图锁占用"),
  LOG_LOCK: msg("日志锁占用"), PENDING: msg("存在待恢复提交"), PENDING_INVALID: msg("无法读取待恢复提交"),
  INDEX_UNAVAILABLE: msg("索引不可用"), CROPS_UNAVAILABLE: msg("无法统计裁切缓存"),
  THUMBS_UNAVAILABLE: msg("无法统计缩略图缓存"), UPLOADS_UNAVAILABLE: msg("无法读取上传会话"),
  UPLOADS_NEED_ATTENTION: msg("存在过期或异常上传"),
};

const number = value => Number.isFinite(value) ? value.toLocaleString(languageTag()) : "—";
const clocks = new Map(["en", "zh-CN"].map(tag => [tag, new Intl.DateTimeFormat(tag, {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
})]));
const clock = date => () => clocks.get(languageTag()).format(date);

// Filters apply to loaded pages only. Continue from the server cursor, not the
// number of visible events (a page can contain no matches).
export function filterOperations(rows, event, result) {
  return rows.filter(row => (!event || row.event === event) &&
    (!result || (result === "success" ? row.ok === true : row.ok === false)));
}

// Rows can rotate out of both live files while browsing a snapshot.
// Continue only the server-issued snapshot, never the rendered row count.
export function requestLogPage(call, cursor) {
  return call("logs", { ...(cursor && { cursor }), limit: 100 });
}

export function auditStatus(report) {
  const { ok, errorCount = 0, warningCount = 0, lockReleased } = report;
  if (lockReleased === false) return { title: t("资料库锁释放失败 · 需离线恢复"), tone: "error" };
  if (!ok || errorCount) return { title: t("校验未通过"), tone: "error" };
  if (warningCount) return { title: t("原件校验通过 · 有诊断提醒"), tone: "notice" };
  return { title: t("全库校验通过"), tone: "ok" };
}

function metric(label, value, exactBytes) {
  const item = el("div");
  const data = el("dd", "", value);
  if (Number.isFinite(exactBytes)) data.title = number(exactBytes) + " B";
  item.append(el("dt", "", msg(label)), data);
  return item;
}

export function renderSummary(root, data, policy = root) {
  const { byNoteStatus: counts, totalItems, totalBlobBytes, warnings, cropSlots: slots } = data;
  const totals = el("dl", "health-totals");
  totals.append(metric(key("图片总数"), number(totalItems)), metric(key("原件占用"), bytes(totalBlobBytes), totalBlobBytes));
  const scale = el("div", "health-scale");
  const legend = el("dl", "health-legend");
  for (const [level, label] of [["verified-1:1", key("已核验")], ["overview", key("仅概览")], ["none", key("无记录")]]) {
    const count = counts?.[level];
    const block = el("span");
    block.style.flexGrow = String(count || 0);
    scale.append(block);
    legend.append(metric(label, number(count)));
  }
  const metrics = el("dl", "health-metrics");
  metrics.append(
    metric(key("裁切缓存"), bytes(data.cropsBytes), data.cropsBytes),
    metric(key("缓存槽位"), slots ? `${number(slots.used)} / ${number(slots.limit)}` : msg("未知")),
    metric(key("近 5 秒保护"), slots ? number(slots.protected) : msg("未知")),
    metric(key("缩略图缓存"), bytes(data.thumbsBytes), data.thumbsBytes),
    metric(key("活动上传"), number(data.activeUploads)),
    metric(key("预留空间"), bytes(data.reservedBytes), data.reservedBytes),
    metric(key("提交中"), number(data.committingUploads)),
    metric(key("过期上传"), number(data.expiredUploads)),
    metric(key("异常上传"), number(data.invalidUploads)),
    metric(key("待恢复提交"), number(data.pending)),
    metric(key("丢弃日志"), number(data.droppedEvents)),
  );
  const alert = el("div", "health-notices");
  const slotWarning = slots && (slots.protected >= slots.limit
    ? msg("受保护的槽位已达上限，生成新概览或裁切图时可能遇到 CACHE_BUSY。")
    : slots.used >= slots.limit ? msg("无空闲预热槽位，冷缓存仍可淘汰。") : null);
  alert.dataset.tone = warnings.length || slotWarning ? "notice" : "ok";
  if (slotWarning) alert.append(el("span", "", slotWarning));
  else if (!warnings.length) setText(alert, msg("无待处理告警"));
  for (const code of warnings) {
    const warning = el("span", "", Object.hasOwn(notices, code) ? notices[code] : code);
    warning.title = code;
    alert.append(warning);
  }
  root.replaceChildren(totals, scale, legend, metrics, alert);
  if (data.cachePolicy) policy.append(cachePolicyBlock(data.cachePolicy));
}

function renderAudit(root, report) {
  const status = auditStatus(report);
  const { checkedBlobs, checkedNotes, totalBytes, errorCount, warningCount, temporaryFileCount } = report;
  const header = el("strong", "", () => auditStatus(report).title);
  header.dataset.tone = status.tone;
  root.replaceChildren(header, el("p", "", msg("上次校验 {0}", clock(new Date()))),
    el("p", "", msg("原件 {0} · 笔记 {1} · {2}", number(checkedBlobs), number(checkedNotes), bytes(totalBytes))),
    el("p", "", msg("错误 {0} · 提醒 {1} · 临时文件 {2}", number(errorCount), number(warningCount), number(temporaryFileCount))));
  if (report.lockError) root.append(el("p", "", report.lockError));
  for (const [name, rows, total] of [[key("错误详情"), report.errors, errorCount], [key("提醒详情"), report.warnings, warningCount]]) {
    if (!rows?.length) continue;
    const group = el("details");
    group.open = true;
    group.append(el("summary", "", () => t(name) + (rows.length < total ? t("（前 {0} 条）", rows.length) : "")));
    const list = el("ul");
    for (const row of rows) list.append(el("li", "", row));
    group.append(list);
    root.append(group);
  }
}

export function logRow(item) {
  const row = el("tr");
  const date = new Date(item.recordedAt);
  const time = el("time", "", clock(date));
  time.dateTime = item.recordedAt;
  bind(time, "title", () => date.toLocaleString(languageTag()));
  const event = el("td", "", Object.hasOwn(operations, item.event) ? operations[item.event] : item.event);
  event.title = item.event;
  const source = sources[item.source], strategy = strategies[item.strategy];
  const cache = typeof item.cached === "boolean" && (item.cached ? key("缓存命中") : key("新生成"));
  if (source || strategy || item.ref || cache) {
    event.append(el("small", "health-log-detail", () => [
      source && t(source), strategy && t(strategy), item.ref && "#" + item.ref, cache && t(cache),
    ].filter(Boolean).join(" · ")));
  }
  const status = el("span", "health-result", msg(item.ok ? key("成功") : key("失败")));
  status.dataset.tone = item.ok ? "ok" : "error";
  const outcome = el("td");
  outcome.append(status);
  if (item.code) {
    const code = el("small", "", item.code);
    bind(code, "title", () => errorLabel(item.code, item.code));
    outcome.append(code);
  }
  const timestamp = el("td");
  timestamp.append(time);
  row.append(timestamp, event, outcome, el("td", "", number(item.durationMs) + " ms"), el("td", "", bytes(item.bytes)));
  return row;
}

function mount({ root, call, onBack, visible }) {
  // Static shell only. User-supplied data and diagnostics always use textContent.
  root.innerHTML = `
    <header class="workspace-header health-header">
      <button type="button" class="btn health-back">返回</button>
      <h2 id="health-title">健康与操作日志</h2>
      <button type="button" class="btn health-refresh">刷新</button>
    </header>
    <div class="health-body">
      <section class="health-overview" tabindex="0" aria-label="资料库概览">
        <h3>资料库概览</h3>
        <div class="health-stats" role="status"></div>
        <section class="health-maintenance" tabindex="-1" aria-label="资料库维护">
          <div class="health-policy"></div>
          <div class="health-clear" hidden></div>
          <div class="health-history-clear" hidden></div>
        </section>
        <button type="button" class="btn health-verify">执行全库校验</button>
        <p class="health-hint">只读检查原件、笔记和索引，不自动修复。</p>
        <div class="health-report" role="status"></div>
      </section>
      <section class="health-history">
        <div class="health-filters">
          <h3>操作日志</h3>
          <select class="health-event" aria-label="按事件筛选"><option value="">全部事件</option></select>
          <select class="health-outcome" aria-label="按结果筛选">
            <option value="">全部结果</option><option value="success">成功</option><option value="failure">失败</option>
          </select>
        </div>
        <p class="health-counter" role="status"></p>
        <div class="health-scroll" tabindex="0" role="region" aria-label="操作记录">
          <table aria-label="最近的操作">
            <thead><tr><th>时间</th><th>事件</th><th>结果</th><th>耗时</th><th>大小</th></tr></thead>
            <tbody></tbody>
          </table>
          <p class="health-empty"></p>
        </div>
        <p class="health-log-error" role="alert"></p>
        <button type="button" class="btn health-more" hidden>加载更多</button>
      </section>
    </div>`;
  translateTemplate(root);
  const get = selector => root.querySelector(selector);
  const back = get(".health-back"), maintenance = get(".health-maintenance"), policy = get(".health-policy");
  const body = get(".health-body"), overview = get(".health-overview");
  const stats = get(".health-stats"), report = get(".health-report"), scroll = get(".health-scroll");
  const verify = get(".health-verify"), refresh = get(".health-refresh"), more = get(".health-more");
  const event = get(".health-event"), outcome = get(".health-outcome"), table = get("tbody");
  const logError = get(".health-log-error"), counter = get(".health-counter"), empty = get(".health-empty");
  back.prepend(icon("arrow-left", 16));
  back.onclick = onBack;
  refresh.prepend(icon("refresh", 16));
  verify.prepend(icon("shield", 16));
  for (const [id, label] of Object.entries(operations)) {
    const option = new Option("", id);
    setText(option, label);
    event.add(option);
  }

  let entries = [], next = null, total = 0, invalid = 0, saved = null;
  function renderLogs(append = false) {
    const matches = filterOperations(entries, event.value, outcome.value);
    const filtering = event.value || outcome.value;
    setText(counter, () => (filtering ? t("匹配 {0} 条 · ", matches.length) : "") +
      t("已加载 {0} / {1} 条", entries.length, total) + (invalid ? t(" · 已跳过 {0} 条异常记录", invalid) : ""));
    if (!append) {
      table.replaceChildren();
      scroll.scrollTop = 0;
      if (saved) saved.scroll = 0;
    }
    const fragment = document.createDocumentFragment();
    for (const item of matches.slice(table.rows.length)) fragment.append(logRow(item));
    table.append(fragment);
    setText(empty, matches.length ? "" :
      msg(entries.length ? key("已加载的记录中没有匹配项") : key("暂无操作记录")));
    more.hidden = next == null;
  }
  event.onchange = outcome.onchange = () => renderLogs();

  async function summary() {
    setText(stats, msg("正在读取统计…"));
    policy.replaceChildren();
    try {
      renderSummary(stats, await call("health", { mode: "summary" }), policy);
    } catch (err) {
      setText(stats, () => errorLabel(err.code, "无法获取统计，请刷新重试。"));
    }
    // First load expands the metrics above the explicit Settings destination.
    if (visible() && !document.hidden && document.activeElement === maintenance) maintenance.scrollIntoView({ block: "nearest" });
  }
  async function logs(append) {
    logError.textContent = "";
    if (!append) {
      setText(counter, msg("正在读取最近 100 条记录…"));
      empty.textContent = "";
      table.replaceChildren();
      next = null;
      entries = [];
      total = invalid = 0;
      more.hidden = true;
    }
    try {
      const page = await requestLogPage(call, next);
      entries.push(...page.items);
      next = page.nextCursor;
      total = page.total;
      invalid = page.invalid;
      renderLogs(append);
    } catch (err) {
      if (err.code === "LOG_CURSOR_EXPIRED") {
        next = null;
        more.hidden = true;
        setText(logError, msg("日志快照已过期，请刷新后重新浏览。"));
        return;
      }
      if (!append) counter.textContent = "";
      setText(logError, () => errorLabel(err.code, append ? key("加载失败，请重试。") : key("无法读取日志，请刷新重试。")));
    }
  }
  async function audit() {
    setText(report, msg("正在核对全部原件，请稍候…"));
    if (!document.hidden) report.scrollIntoView({ block: "nearest" });
    try {
      renderAudit(report, await call("health", { mode: "verify" }));
    } catch (err) {
      setText(report, () => errorLabel(err.code, "校验未完成，请稍后重试。"));
    }
    if (visible() && !document.hidden) report.scrollIntoView({ block: "nearest" });
  }

  const reload = () => Promise.all([summary(), logs(false)]);
  const buttons = new Set([refresh, verify, more]);
  // Each capability retires its own controls and queued writes. Both use the
  // same busy lock through the post-write summary and log refresh.
  function clearGroup(controls, targets, clear, hint) {
    let permission;
    return enabled => {
      if (enabled === !!permission) return;
      permission?.abort();
      permission = enabled ? new AbortController() : null;
      for (const button of controls.querySelectorAll("button")) buttons.delete(button);
      controls.hidden = !enabled;
      controls.replaceChildren();
      if (!enabled) return;
      const { signal } = permission;
      const result = el("div", "clear-result");
      result.setAttribute("role", "status");
      const actions = el("div", "clear-actions");
      for (const [target, label] of targets) {
        const button = el("button", "btn clear-" + target, msg(label));
        button.disabled = busy;
        button.onclick = () => {
          if (signal.aborted) return;
          return run(button, async () => {
            await clear(result, signal, target);
            if (!signal.aborted) await reload();
          });
        };
        buttons.add(button);
        actions.append(button);
      }
      controls.append(actions);
      if (hint) controls.append(el("p", "health-hint", hint));
      controls.append(result);
    };
  }
  const setCacheClear = clearGroup(get(".health-clear"), [
    ["crops", key("清理切片缓存")], ["thumbs", key("清理缩略图缓存")], ["both", key("清理全部缓存")],
  ], clearCache, msg("跳过使用中或近 5 秒内的缓存，保留原件和笔记。"));
  const setHistoryClear = clearGroup(get(".health-history-clear"), [
    ["history-all", key("清空全部已发历史")],
  ], clearHistory);
  async function clearCache(result, signal, target) {
    result.dataset.tone = "notice";
    setText(result, msg("正在清理缓存…"));
    try {
      const receipt = await call("manage", { action: "clearCache", target }, signal);
      if (!signal.aborted) cacheReceipt(result, receipt, target);
    } catch (err) {
      if (signal.aborted) return;
      if (err.details?.crops || err.details?.thumbs) cacheReceipt(result, err.details, target);
      else {
        result.dataset.tone = "error";
        setText(result, () => errorLabel(err.code, "无法清理缓存。"));
      }
    }
  }
  async function clearHistory(result, signal) {
    result.dataset.tone = "notice";
    setText(result, msg("正在清理已发历史…"));
    const { clearedConversations, clearedEntries, error } = await clearSentHistory(call, "all", signal);
    if (signal.aborted) return;
    result.dataset.tone = error ? "error" : "ok";
    setText(result, error ?? (() => t("已发历史已清空") + " · " +
      t("已清理 {0} 个对话、{1} 条记录。", number(clearedConversations), number(clearedEntries))));
  }

  // Navigation never cancels a committed task or starts another one.
  let busy = false;
  async function run(task, execute) {
    if (busy || !visible()) return;
    busy = true;
    for (const button of buttons) button.disabled = true;
    task.setAttribute("aria-busy", "true");
    try {
      await execute();
    } finally {
      task.removeAttribute("aria-busy");
      busy = false;
      for (const button of buttons) button.disabled = false;
    }
  }
  refresh.onclick = () => run(refresh, reload);
  verify.onclick = () => run(verify, audit);
  more.onclick = () => next != null && run(more, () => logs(true));
  function saveScroll() {
    saved = { body: body.scrollTop, overview: overview.scrollTop, scroll: scroll.scrollTop };
  }
  function restoreScroll() {
    if (!saved) return;
    body.scrollTop = saved.body;
    overview.scrollTop = saved.overview;
    scroll.scrollTop = saved.scroll;
  }
  function focus(cache) {
    if (!visible() || document.hidden) return;
    (cache ? maintenance : back).focus({ preventScroll: true });
    if (cache) maintenance.scrollIntoView({ block: "nearest" });
  }
  return { focus, refresh: refresh.onclick, restoreScroll, saveScroll, setCacheClear, setHistoryClear };
}

export function createHealth({ root, call, onBack }) {
  let panel, cacheClear = false, historyClear = false, destroyed = false;
  const visible = () => !destroyed && !root.hidden;
  return {
    show({ cache = false } = {}) {
      if (destroyed) return;
      root.hidden = false;
      // Keep the actual DOM, log snapshot and both scroll containers on Back.
      if (!panel) {
        panel = mount({ root, call, onBack, visible });
        panel.setCacheClear(cacheClear);
        panel.setHistoryClear(historyClear);
        panel.refresh();
      } else panel.restoreScroll();
      panel.focus(cache);
    },
    hide() {
      if (panel && !root.hidden) panel.saveScroll();
      root.hidden = true;
    },
    setCacheClear(enabled) {
      cacheClear = enabled === true;
      panel?.setCacheClear(cacheClear);
    },
    setHistoryClear(enabled) {
      historyClear = enabled === true;
      panel?.setHistoryClear(historyClear);
    },
    destroy() {
      destroyed = root.hidden = true;
      panel?.setCacheClear(false);
      panel?.setHistoryClear(false);
      root.replaceChildren();
      panel = undefined;
    },
  };
}
