import { icon, el, button, formatBytes } from "./ui.mjs";
import { MAX_PILLS, PillSet } from "./pills.mjs";
import { fileProblem, uploadFile } from "./upload.mjs";

const labels = {
  attached: "已入库 · 已挂载",
  duplicate: "药丸已在托盘中",
  full: "已入库 · 已达到 8 枚上限，未挂载",
  changed: "已入库 · 对话已切换，未挂载",
  cleared: "已入库 · 已清空，未挂载",
  missing: "已入库 · 当前无对话，未挂载",
  failed: "已入库 · 挂载失败",
  unsupported: "此格式仅支持挂载整图",
};

export function createCapture({ root, call, updateModelContext, syncConversation, refresh, notify }) {
  const listeners = new AbortController();
  const active = new Set();
  const checks = new Map();
  const pills = new PillSet({ updateModelContext, syncConversation, onChange: render });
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
  const glyph = el("span", "capture-glyph");
  glyph.append(icon("upload", 19));
  const invitation = el("span", "capture-invitation");
  const title = el("strong", "", "拖入图片或粘贴截图");
  invitation.append(title, el("span", "", "无损入库  ·  Ctrl + V  ·  单张 ≤ 100 MiB"));
  drop.append(glyph, invitation, el("span", "capture-pick", "选择图片"));
  const jobs = el("div", "capture-jobs");
  jobs.setAttribute("role", "status");

  const tray = el("div", "capture-tray");
  const heading = el("div", "capture-heading");
  const count = el("span", "capture-count");
  const clear = el("button", "capture-action", "清空药丸");
  clear.onclick = () => pills.clear();
  heading.append(icon("paperclip", 15), el("strong", "", "待发送药丸"), count, clear);
  const tokens = el("div", "capture-tokens");
  const state = el("span", "capture-state");
  state.setAttribute("role", "status");
  const retry = el("button", "capture-action");
  const retryText = el("span");
  retry.append(icon("refresh", 13), retryText);
  retry.onclick = () => pills.retry();
  const status = el("div", "capture-status");
  status.append(state, retry);
  const note = el("small", "capture-note", "带药丸发送后若宿主弹出草稿恢复提示属正常现象，消息已送达。");
  tray.append(heading, tokens, status, note);
  root.replaceChildren(input, drop, jobs, tray);

  function render() {
    const items = pills.items;
    count.textContent = items.length + "/" + MAX_PILLS;
    clear.disabled = !items.length && !active.size && ![...checks.values()].some(ticket => !pills.blocked(ticket));
    tokens.replaceChildren();
    for (const { key, label } of items) {
      const item = el("span", "capture-token");
      const text = el("span", "", label);
      text.title = label;
      const remove = button("x", "移除 " + label, () => pills.remove(key));
      remove.className = "capture-remove";
      item.append(text, remove);
      tokens.append(item);
    }
    state.dataset.status = pills.status;
    state.textContent = {
      attached: labels.attached,
      idle: pills.conversationId ? "投递图片后自动挂载，也可从图库选取。" : "当前无对话，投递后仅入库。",
      pending: "已切回此对话 · 请重新挂载",
      syncing: items.length ? "正在挂载…" : "正在清空…",
      failed: items.length ? labels.failed : "清空失败，请重试",
    }[pills.status];
    retry.hidden = !["pending", "failed"].includes(pills.status);
    retryText.textContent = items.length ? "重试挂载" : "重试清空";
    note.hidden = !items.length;
  }

  async function attach(detail, region = null, ticket = pills.ticket(), receipt) {
    const result = await pills.add(detail, region, ticket, receipt);
    if (!receipt && labels[result]) notify(labels[result]);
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
    function finish(text, error = false, retry = null, label = "重试挂载") {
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
  async function attachReceipt(receipt, ticket, ui, originalName) {
    const blocked = pills.blocked(ticket, receipt);
    if (blocked) return ui.finish(labels[blocked]);
    ui.progress("已入库 · 正在挂载", 1, false);
    try {
      const detail = await call("detail", { sha256: receipt.sha256, obsLimit: 1 });
      if (disposed) return;
      const result = await attach({ ...detail, originalName }, null, ticket, receipt);
      if (["attached", "failed", "duplicate", "superseded"].includes(result)) {
        // ACK and retry status now belong to the tray, not the upload.
        ui.row.remove();
        if (result === "duplicate") notify("已入库 · " + labels.duplicate);
      } else {
        ui.finish(labels[result]);
      }
    } catch {
      ui.finish("已入库 · 未能读取图片信息", true, () => attachReceipt(receipt, ticket, ui, originalName));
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
    await complete(receipt, ticket, ui, file.name);
  }

  async function complete(receipt, ticket, ui, originalName) {
    if (disposed || needsRecovery(ui, receipt)) return;
    // A denied commit may be the first evidence of a silent host switch.
    // Rebind the tray even when we won't be sending a context update.
    if (!receipt.attachAllowed || receipt.beginConversationId !== ticket.conversationId) {
      await syncConversation().catch(() => notify("请刷新以确认当前对话"));
    }
    Promise.resolve().then(refresh).catch(() => notify("已入库 · 图库刷新失败"));
    if (receipt.pendingRecovery || receipt.indexUpdated === false) {
      return ui.finish("已入库 · 资料库需恢复，未挂载", true);
    }
    await attachReceipt(receipt, ticket, ui, originalName);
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
      ui.action.onclick = () => {
        controller.abort();
        ui.row.remove();
      };
      tail = tail.then(() => transfer(file, via, ticket, ui, controller))
        .catch(() => ui.finish("请检查投递状态", true))
        .finally(() => {
          active.delete(controller);
          if (!disposed) render();
        });
    }
    render();
  }

  drop.onclick = () => input.click();
  input.onchange = () => {
    enqueue(Array.from(input.files), "app-picker");
    input.value = "";
  };
  const listen = (name, fn) => document.addEventListener(name, fn, { signal: listeners.signal });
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
    title.textContent = active ? "松开即可无损入库" : "拖入图片或粘贴截图";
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
    attach,
    setConversation: id => pills.setConversation(id),
    destroy() {
      disposed = true;
      listeners.abort();
      pills.setConversation(null);
      checks.clear();
      for (const controller of active) controller.abort();
      root.replaceChildren();
    },
  };
}
