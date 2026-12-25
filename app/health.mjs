import { formatBytes as bytes, icon, el } from "./ui.mjs";
import { bind, errorLabel, languageTag, msg, setText, t, translateTemplate } from "./i18n.mjs";
import { cachePolicyBlock, cacheReceipt } from "./governance.mjs";

const operations = {
  inspect: "检查图片", overview: "生成概览", crop: "像素裁切", note: "读写笔记",
  "ingest.commit": "上传入库", "ingest.cancel": "取消上传", reveal: "定位原件",
  verify: "全库校验", recover: "提交恢复", "rebuild-index": "重建索引", "alias.set": "重命名对话",
  "metadata.patch": "编辑元数据", "record.delete": "删除记录", "cache.clear": "清理缓存",
};
const sources = { mcp: "MCP", cli: "CLI", app: "App", prewarm: "预热" };
const strategies = { single: "单图", fold: "折叠", pages: "分页", crop: "裁切" };

const notices = {
  VAULT_LOCK: "资料库锁占用", UPLOAD_LOCK: "上传锁占用", THUMB_LOCK: "缩略图锁占用",
  LOG_LOCK: "日志锁占用", PENDING: "存在待恢复提交", PENDING_INVALID: "无法读取待恢复提交",
  INDEX_UNAVAILABLE: "索引不可用", CROPS_UNAVAILABLE: "无法统计裁切缓存",
  THUMBS_UNAVAILABLE: "无法统计缩略图缓存", UPLOADS_UNAVAILABLE: "无法读取上传会话",
  UPLOADS_NEED_ATTENTION: "存在过期或异常上传",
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
  const { ok, errorCount = 0, warningCount = 0, lockReleased, leaseReleased } = report;
  if (lockReleased === false) return { title: t("资料库锁释放失败 · 需离线恢复"), tone: "error" };
  if (!ok || errorCount) return { title: t("校验未通过"), tone: "error" };
  if (leaseReleased === false) return { title: t("原件校验通过 · 校验租约释放失败"), tone: "notice" };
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
  totals.append(metric("图片总数", number(totalItems)), metric("原件占用", bytes(totalBlobBytes), totalBlobBytes));
  const scale = el("div", "health-scale");
  const legend = el("dl", "health-legend");
  for (const [level, label] of [["verified-1:1", "已核验"], ["overview", "仅概览"], ["none", "无记录"]]) {
    const count = counts?.[level];
    const block = el("span");
    block.style.flexGrow = String(count || 0);
    scale.append(block);
    legend.append(metric(label, number(count)));
  }
  const metrics = el("dl", "health-metrics");
  metrics.append(
    metric("裁切缓存", bytes(data.cropsBytes), data.cropsBytes),
    metric("缓存槽位", slots ? `${number(slots.used)} / ${number(slots.limit)}` : msg("未知")),
    metric("近 5 秒保护", slots ? number(slots.protected) : msg("未知")),
    metric("缩略图缓存", bytes(data.thumbsBytes), data.thumbsBytes),
    metric("活动上传", number(data.activeUploads)),
    metric("预留空间", bytes(data.reservedBytes), data.reservedBytes),
    metric("提交中", number(data.committingUploads)),
    metric("过期上传", number(data.expiredUploads)),
    metric("异常上传", number(data.invalidUploads)),
    metric("待恢复提交", number(data.pending)),
    metric("丢弃日志", number(data.droppedEvents)),
  );
  const alert = el("div", "health-notices");
  const slotWarning = slots && (slots.protected >= slots.limit
    ? "受保护的槽位已达上限，生成新概览或裁切图时可能遇到 CACHE_BUSY。"
    : slots.used >= slots.limit ? "无空闲预热槽位，冷缓存仍可淘汰。" : null);
  alert.dataset.tone = warnings.length || slotWarning ? "notice" : "ok";
  if (slotWarning) alert.append(el("span", "", msg(slotWarning)));
  else if (!warnings.length) setText(alert, msg("无待处理告警"));
  for (const code of warnings) {
    const warning = el("span", "", notices[code] ? msg(notices[code]) : code);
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
  if (report.leaseReleased === false) {
    root.append(el("p", "", msg("校验租约释放失败，其他进程可能暂时将资料库视为繁忙，下次操作恢复后将自动清理。")));
  }
  for (const [name, rows, total] of [["错误详情", report.errors, errorCount], ["提醒详情", report.warnings, warningCount]]) {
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
  const event = el("td", "", operations[item.event] ? msg(operations[item.event]) : item.event);
  event.title = item.event;
  const source = sources[item.source], strategy = strategies[item.strategy];
  const cache = typeof item.cached === "boolean" && (item.cached ? "缓存命中" : "新生成");
  if (source || strategy || item.ref || cache) {
    event.append(el("small", "health-log-detail", () => [
      source && t(source), strategy && t(strategy), item.ref && "#" + item.ref, cache && t(cache),
    ].filter(Boolean).join(" · ")));
  }
  const status = el("span", "health-result", msg(item.ok ? "成功" : "失败"));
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
        <section class="health-maintenance" tabindex="-1" aria-label="缓存维护">
          <div class="health-policy"></div>
          <div class="health-clear" hidden></div>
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
    setText(option, msg(label));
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
      msg(entries.length ? "已加载的记录中没有匹配项" : "暂无操作记录"));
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
        more.hidden = true;
        setText(logError, msg("日志快照已过期，请刷新后重新浏览。"));
        return;
      }
      if (!append) counter.textContent = "";
      setText(logError, () => errorLabel(err.code, append ? "加载失败，请重试。" : "无法读取日志，请刷新重试。"));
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

  const controls = get(".health-clear");
  const result = el("div", "clear-result");
  result.setAttribute("role", "status");
  let permission, buttons = [];
  function setCacheClear(enabled) {
    if (enabled === !!permission) return;
    permission?.abort();
    permission = null;
    buttons = [];
    controls.hidden = !enabled;
    controls.replaceChildren();
    if (!enabled) return;
    // Retire queued writes as well as their visible controls on revocation.
    permission = new AbortController();
    const { signal } = permission;
    result.replaceChildren();
    const actions = el("div", "clear-actions");
    for (const [target, label] of [["crops", "清理切片缓存"], ["thumbs", "清理缩略图缓存"], ["both", "清理全部缓存"]]) {
      const button = el("button", "btn clear-" + target, msg(label));
      button.disabled = busy;
      button.onclick = () => {
        if (!signal.aborted) return run(button, target, signal);
      };
      buttons.push(button);
      actions.append(button);
    }
    controls.append(actions, el("p", "health-hint", msg("跳过使用中或近 5 秒内的缓存，保留原件和笔记。")), result);
  }
  async function clear(target, signal) {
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
    if (!signal.aborted) await Promise.all([summary(), logs(false)]);
  }

  // Navigation never cancels a committed task or starts another one.
  let busy = false;
  async function run(task, target, signal) {
    if (busy || !visible()) return;
    busy = true;
    refresh.disabled = verify.disabled = more.disabled = true;
    for (const button of buttons) button.disabled = true;
    task.setAttribute("aria-busy", "true");
    try {
      if (target) await clear(target, signal);
      else if (task === verify) await audit();
      else if (task === more) await logs(true);
      else await Promise.all([summary(), logs(false)]);
    } finally {
      task.removeAttribute("aria-busy");
      refresh.disabled = verify.disabled = more.disabled = busy = false;
      for (const button of buttons) button.disabled = false;
    }
  }
  refresh.onclick = () => run(refresh);
  verify.onclick = () => run(verify);
  more.onclick = () => run(more);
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
  return { focus, refresh: refresh.onclick, restoreScroll, saveScroll, setCacheClear };
}

export function createHealth({ root, call, onBack }) {
  let panel, cacheClear = false, destroyed = false;
  const visible = () => !destroyed && !root.hidden;
  return {
    show({ cache = false } = {}) {
      if (destroyed) return;
      root.hidden = false;
      // Keep the actual DOM, log snapshot and both scroll containers on Back.
      if (!panel) {
        panel = mount({ root, call, onBack, visible });
        panel.setCacheClear(cacheClear);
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
    destroy() {
      destroyed = root.hidden = true;
      panel?.setCacheClear(false);
      root.replaceChildren();
      panel = undefined;
    },
  };
}
