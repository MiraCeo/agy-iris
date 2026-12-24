import { icon, el, formatBytes } from "./ui.mjs";
import { MAX_PILLS, PillSet } from "./pills.mjs";
import { createQueue } from "./queue.mjs";
import { fileProblem, uploadFile } from "./upload.mjs";

const labels = {
  attached: "已添加到输入框",
  duplicate: "此图片已在待发送队列",
  full: "待发送图片已达 8 张上限",
  changed: "已入库 · 对话已切换，未添加到输入框",
  cleared: "已入库 · 已清空，未添加到输入框",
  missing: "当前无对话，无法添加到输入框",
  failed: "添加失败，请重试",
  unsupported: "此格式仅支持加入整图",
};

// Completion-based scheduling: even a suspended host cannot stack polls.
// A focus/visibility check can bring the next read forward but not overlap it.
export function monitorConsumption(pills, visible, clock = globalThis) {
  let timer, running = false, stopped = false, delay = 4000, checkOnReturn = false;
  const enabled = () => !stopped && pills.size > 0 && visible();
  function cancel() {
    clock.clearTimeout(timer);
    timer = undefined;
  }
  function schedule() {
    if (!enabled()) {
      cancel();
      delay = 4000;
      checkOnReturn = false;
    } else if (!running && timer === undefined) timer = clock.setTimeout(check, delay);
  }
  async function check() {
    cancel();
    if (running || !enabled()) return;
    running = true;
    try {
      await pills.checkConsumption();
      delay = 4000;
    } catch {
      delay = Math.min(60000, delay * 2);
    } finally {
      running = false;
      if (checkOnReturn) {
        checkOnReturn = false;
        await check();
      } else schedule();
    }
  }
  function resume() {
    // An in-flight read started before entering detail. Coalesce repeated
    // returns, but don't rely on that old read for the restored gallery.
    if (running) checkOnReturn = enabled();
    else return check();
  }
  return { schedule, check, resume, stop() { stopped = true; cancel(); } };
}

export function createCapture({ root, call, loadImage, open, updateModelContext, syncConversation, pendingHost,
  refresh, notify, onSelection = () => {} }) {
  const listeners = new AbortController();
  const active = new Set();
  const checks = new Map();
  const pills = new PillSet({
    updateModelContext, syncConversation, pendingHost, onChange: render,
    readConsumption: args => call("consumption", args, listeners.signal),
  });
  const visible = () => !document.hidden && !root.hidden;
  const monitor = monitorConsumption(pills, visible);
  let tail = Promise.resolve();
  let disposed = false;

  const input = el("input");
  input.type = "file";
  input.multiple = true;
  input.hidden = true;
  input.accept = "image/png,image/jpeg,image/gif,image/bmp,image/webp";
  const drop = el("button", "capture-drop");
  drop.type = "button";
  drop.setAttribute("aria-label", "选择图片，支持多选");
  const glyph = icon("upload", 35);
  glyph.setAttribute("stroke-width", 1.45);
  const invitation = el("span", "capture-invitation");
  const hint = "也可以直接粘贴截图 Ctrl+V · 无损保存 · 单张 ≤ 100 MiB";
  const subtitle = el("span", "", hint);
  subtitle.setAttribute("role", "status");
  invitation.append(glyph, el("strong", "", "点击或拖入图片到这里"), subtitle);
  drop.append(invitation, el("span", "capture-more", "＋ 继续添加图片 · 拖入或 Ctrl+V"));
  const jobs = el("div", "capture-jobs");
  jobs.setAttribute("role", "status");

  const tray = el("div", "capture-tray");
  const heading = el("div", "capture-heading");
  const title = el("strong", "", "待发送图片");
  const count = el("span", "capture-count");
  const state = el("span", "capture-state");
  state.setAttribute("role", "status");
  const retry = el("button", "capture-action capture-retry");
  retry.onclick = () => pills.retry();
  const clear = el("button", "capture-action", "清空");
  clear.title = "清空队列";
  clear.onclick = () => pills.clear();
  const note = el("button", "capture-info", "ⓘ");
  note.title = "携带图片发送后若宿主弹出草稿恢复提示属正常现象，消息已送达。";
  note.setAttribute("aria-label", note.title);
  note.onclick = () => notify(note.title);
  const film = el("div", "capture-film");
  const queue = createQueue({ root: film, open, loadImage, remove: key => pills.remove(key) });
  const expand = el("button", "capture-action", "展开全部");
  expand.setAttribute("aria-haspopup", "dialog");
  expand.onclick = queue.expand;
  heading.append(title, count, note, state, retry, expand, clear);
  tray.append(heading, film);
  root.replaceChildren(input, drop, jobs, tray);

  function render() {
    if (disposed) return;
    const items = pills.items;
    const empty = !items.length;
    const busy = active.size || [...checks.values()].some(ticket => !pills.blocked(ticket));
    const retryable = ["pending", "failed"].includes(pills.status);
    root.dataset.queued = String(!empty);
    tray.hidden = empty && !busy && !!pills.conversationId && !retryable;
    // Use the existing subtitle line rather than growing an empty tray.
    subtitle.textContent = tray.hidden && pills.status === "syncing" ? "正在清空…" : hint;
    title.hidden = count.hidden = note.hidden = expand.hidden = film.hidden = empty;
    count.textContent = empty ? "" : items.length + "/" + MAX_PILLS;
    clear.disabled = clear.hidden = empty && (!busy || !pills.conversationId);
    state.dataset.status = pills.status;
    state.textContent = {
      attached: labels.attached,
      idle: pills.conversationId ? (busy ? "清空可阻止上传后自动添加" : "") : "当前无对话，投递后仅入库。",
      pending: "已切回此对话",
      syncing: empty ? "正在清空…" : "正在添加…",
      failed: empty ? "清空失败，请重试" : labels.failed,
    }[pills.status];
    retry.hidden = !retryable;
    retry.textContent = empty ? "重试清空" : pills.status === "pending" ? "重新添加" : "重试";
    queue.render(items);
    monitor.schedule();
    onSelection();
  }

  async function attach(detail, region = null, preview, ticket = pills.ticket(), receipt) {
    const result = await pills.add(detail, region, ticket, receipt, preview);
    if (!receipt && labels[result]) notify(labels[result]);
    return result;
  }

  async function toggleFull(item, preview) {
    const result = await pills.toggleFull(item, preview);
    if (labels[result]) notify(labels[result]);
    return result;
  }

  function rowFor(file) {
    const row = el("div", "capture-job");
    const name = el("span", "capture-filename", file.name);
    name.title = file.name + " · " + formatBytes(file.size);
    const status = el("span", "capture-message", "等待上传");
    const action = el("button", "capture-action", "取消");
    const meter = el("progress");
    meter.max = 1;
    row.append(name, status, action, meter);
    jobs.append(row);
    function progress(text, fraction, cancellable = true) {
      status.textContent = text;
      meter.value = fraction;
      action.hidden = !cancellable;
    }
    function finish(text, error = false, retry = null, label = "重试添加") {
      row.dataset.error = String(error);
      status.textContent = text;
      meter.hidden = true;
      action.hidden = false;
      action.textContent = retry ? label : "关闭";
      action.onclick = () => {
        if (!retry) return row.remove();
        if (action.hidden || disposed) return;
        action.hidden = true;
        return retry();
      };
    }
    return { row, action, progress, finish };
  }

  // A receipt is final: attaching it may retry detail/context, never transfer.
  async function attachReceipt(receipt, ticket, ui, originalName, file) {
    const blocked = pills.blocked(ticket, receipt);
    if (blocked) return ui.finish(blocked === "missing" ? "已入库 · 当前无对话" : labels[blocked]);
    ui.progress("已入库 · 正在添加", 1, false);
    const wait = pills.watchRemoval(receipt.sha256);
    try {
      const detail = await call("detail", { sha256: receipt.sha256, obsLimit: 1 });
      if (disposed) return;
      if (wait.removed) return ui.row.remove();
      if (detail.sha256 !== receipt.sha256) throw new Error("图片回执不匹配");
      const result = await attach({ ...detail, originalName }, null, file && { file }, ticket, receipt);
      if (["attached", "failed", "duplicate", "superseded"].includes(result)) {
        // ACK and retry status now belong to the tray, not the upload.
        ui.row.remove();
        if (result === "duplicate") notify("已入库 · " + labels.duplicate);
        if (result === "attached") notify(labels.attached);
      } else {
        ui.finish(labels[result]);
      }
    } catch {
      if (wait.removed) return ui.row.remove();
      ui.finish("已入库 · 未能读取图片信息", true, () => attachReceipt(receipt, ticket, ui, originalName));
    } finally {
      wait.release();
    }
  }

  // A receipt check is not a new upload. An explicit check permission may
  // coexist with index recovery, but it must never override an offline lock.
  function needsRecovery(ui, info) {
    const offline = info?.lockReleased === false || info?.lockRecovery === "offline-lock-recovery";
    const checkable = info?.receiptCheckable ?? (info?.retryable !== false);
    if (!offline && checkable) return false;
    const state = info?.noteCommitted ? "已入库" : "提交状态待核对";
    const instruction = offline ? "请先停止所有写入并执行离线锁恢复" : "资料库需恢复";
    ui.finish(state + " · " + instruction + "，请勿重复投递", true);
    if (checks.delete(ui)) render();
    return true;
  }

  // A retry can only repeat commit with its original arguments. Keep the
  // enqueue ticket across checks so switching or clearing still blocks attach.
  function offerCheck(commitArgs, ticket, ui, originalName, error) {
    checks.set(ui, ticket);
    const message = error.code === "VAULT_BUSY" ? "资料库忙，请稍后核对" :
      error.details?.noteCommitted ? "已入库 · 回执待核对" : "提交状态待核对，请勿重复投递";
    ui.finish(message, true, async () => {
      ui.progress("正在核对入库状态", 1, false);
      let receipt;
      try {
        receipt = await call("ingest_commit", commitArgs);
      } catch (err) {
        if (disposed || needsRecovery(ui, err.details)) return;
        if (!["UPLOAD_EXPIRED", "UPLOAD_NOT_FOUND", "SHA256_MISMATCH"].includes(err.code)) {
          return offerCheck(commitArgs, ticket, ui, originalName, err);
        }
        checks.delete(ui);
        ui.finish("无法核对回执，请检查图库，勿重复投递", true);
        render();
        return;
      }
      try { await complete(receipt, ticket, ui, originalName); }
      finally {
        checks.delete(ui);
        if (!disposed) render();
      }
    }, "核对入库状态");
  }

  async function transfer(file, via, ticket, ui, controller) {
    const { signal } = controller;
    let receipt;
    try {
      signal.throwIfAborted();
      ui.progress("准备上传", 0);
      // Files are sent one at a time in the user's order. Do not start the
      // next file of an earlier batch against a different conversation.
      const current = await syncConversation();
      if (current !== ticket.conversationId) return ui.finish("对话已切换 · 尚未上传");
      receipt = await uploadFile(file, via, { call, signal, progress: ui.progress });
    } catch (err) {
      if (signal.aborted) return ui.row.remove();
      const info = err.details;
      if (needsRecovery(ui, info)) return;
      if (err.commitArgs) return offerCheck(err.commitArgs, ticket, ui, file.name, err);
      if (info?.noteCommitted || info?.blobPublished || info?.pendingRecovery) {
        return ui.finish((info.noteCommitted ? "已入库" : "提交状态待核对") + " · 需恢复，请勿重复投递", true);
      }
      const reason = {
        UPLOAD_QUOTA: "上传配额已满，请稍后再试",
        UPLOAD_EXPIRED: "上传已过期，请重新投递",
        SHA256_MISMATCH: "原件校验失败",
        CHUNK_SHA256_MISMATCH: "分片校验失败",
      }[err.code] || "入库未确认，请检查图库和文件格式";
      return ui.finish(reason, true);
    }
    await complete(receipt, ticket, ui, file.name, file);
  }

  async function complete(receipt, ticket, ui, originalName, file) {
    if (disposed || needsRecovery(ui, receipt)) return;
    // A denied commit may be the first evidence of a silent host switch.
    // Rebind the tray even when we won't be sending a context update.
    if (!receipt.attachAllowed || receipt.beginConversationId !== ticket.conversationId) {
      await syncConversation().catch(() => notify("请刷新以确认当前对话"));
    }
    Promise.resolve().then(refresh).catch(() => notify("已入库 · 图库刷新失败"));
    if (receipt.pendingRecovery || receipt.indexUpdated === false) {
      return ui.finish("已入库 · 资料库需恢复，未添加到输入框", true);
    }
    await attachReceipt(receipt, ticket, ui, originalName, file);
  }

  const waiting = new Set();
  const pending = el("div", "capture-job");
  const summary = el("span", "capture-message");
  const cancelAll = el("button", "capture-action", "取消等待");
  pending.append(summary, cancelAll);
  cancelAll.onclick = () => {
    for (const ui of waiting) ui.action.onclick();
  };
  function summarize() {
    if (!waiting.size) return pending.remove();
    summary.textContent = "另有 " + waiting.size + " 张等待上传";
    jobs.append(pending);
  }

  function enqueue(files, via) {
    const ticket = pills.ticket();
    for (const file of files) {
      const ui = rowFor(file);
      const issue = fileProblem(file);
      if (issue) {
        ui.finish(issue, true);
        continue;
      }
      const controller = new AbortController();
      active.add(controller);
      if (active.size > 1) {
        ui.row.hidden = true;
        waiting.add(ui);
      }
      ui.action.onclick = () => {
        controller.abort();
        if (waiting.delete(ui)) summarize();
        ui.row.remove();
      };
      tail = tail.then(() => {
        if (waiting.delete(ui)) summarize();
        ui.row.hidden = false;
        return transfer(file, via, ticket, ui, controller);
      })
        .catch(() => ui.finish("请检查投递状态", true))
        .finally(() => {
          active.delete(controller);
          if (!disposed) render();
        });
    }
    summarize();
    render();
  }

  drop.onclick = () => input.click();
  input.onchange = () => {
    enqueue(Array.from(input.files), "app-picker");
    input.value = "";
  };
  const listen = (name, fn) => document.addEventListener(name, event => {
    if (visible()) fn(event);
  }, { signal: listeners.signal });
  listen("paste", event => {
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    let images = Array.from(clipboard.files).filter(f => f.type.startsWith("image/"));
    if (!images.length) images = Array.from(clipboard.items).filter(i => i.type.startsWith("image/"))
      .map(i => i.getAsFile()).filter(Boolean);
    if (!images.length) return;
    event.preventDefault();
    enqueue(images, "app-paste");
  });
  function highlight(active) {
    drop.classList.toggle("is-dragging", active);
  }
  listen("dragover", event => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    highlight(true);
  });
  listen("dragleave", event => { if (!event.relatedTarget) highlight(false); });
  listen("dragend", () => highlight(false));
  listen("drop", event => {
    highlight(false);
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    enqueue(event.dataTransfer.files, "app-drop");
  });

  render();
  return {
    attach, toggleFull, close: queue.close,
    get conversationId() { return pills.conversationId; },
    selection: sha256 => pills.selection(sha256),
    checkConsumption: monitor.check,
    setHidden(hidden) {
      root.hidden = hidden;
      if (!hidden) return monitor.resume();
      queue.close();
      highlight(false);
      monitor.schedule();
    },
    setConversation(id) {
      if (id !== pills.conversationId) queue.close();
      pills.setConversation(id);
    },
    destroy() {
      disposed = true;
      monitor.stop();
      queue.destroy();
      listeners.abort();
      pills.setConversation(null);
      checks.clear();
      waiting.clear();
      for (const controller of active) controller.abort();
      root.replaceChildren();
    },
  };
}
