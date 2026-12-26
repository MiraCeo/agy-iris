import { bind, errorLabel, key, msg, setText } from "./i18n.mjs";
import { digest, mustStop, targets } from "./governance.mjs";
import { el } from "./ui.mjs";

// Destruction must not be authorized by a shortened detail/list response,
// a mismatched preview, or a partial transport frame.
const count = n => Number.isSafeInteger(n) && n >= 0;
function complete(p, sha256) {
  return p?.ok === true && p.action === "previewDelete" && !p.truncated && !p.omitted &&
    digest(sha256) && p.sha256 === sha256 && p.confirmShortId === sha256.slice(0, 12) &&
    digest(p.confirmToken) && digest(p.noteRev) &&
    [p.width, p.height, p.bytes, p.expiresInMs].every(n => count(n) && n > 0) &&
    [p.sourceCount, p.observationCount, p.protectedCropCount, p.protectedCropRetryAfterMs].every(count) &&
    (!Object.hasOwn(p, "noteStatus") || ["none", "overview", "verified-1:1"].includes(p.noteStatus)) &&
    typeof p.userTitle === "string" && typeof p.aiTitle === "string" &&
    [p.originalNames, p.projects, p.conversationIds].every(a => Array.isArray(a) && a.every(v => typeof v === "string")) &&
    Array.isArray(p.conversationAliases) && p.conversationAliases.length === p.conversationIds.length &&
    p.conversationAliases.every(v => v === null || typeof v === "string");
}

// Classify only a complete preview. An older server without a review
// level cannot establish that the record has no notes.
export function isHighValue(p) {
  return p.observationCount > 0 ||
    p.noteStatus !== "none" ||
    p.conversationIds.length >= 2 ||
    p.projects.length >= 2 ||
    p.userTitle.trim().length > 0;
}

function provenance(p, high) {
  const facts = el("dl", "delete-facts");
  function field(label, values, aliases) {
    const value = el("dd");
    if (!values.length) value.textContent = "—";
    values.forEach((text, i) => {
      const row = el("div");
      if (aliases?.[i]) row.append(el("bdi", "thread-alias", aliases[i]));
      row.append(el("bdi", "", text || "—"));
      value.append(row);
    });
    facts.append(el("dt", "", msg(label)), value);
  }
  field(key("原始尺寸"), [p.width + " × " + p.height + " px · " + p.bytes + " B"]);
  if (high) {
    field(key("自定义标题"), [p.userTitle]);
    field(key("AI 标题"), [p.aiTitle]);
  }
  field(key("原始文件名"), p.originalNames);
  field(key("关联项目"), p.projects);
  field(key("会话 ID"), p.conversationIds, p.conversationAliases);
  return facts;
}

function button(cls, label) {
  const control = el("button", "btn delete-" + cls, msg(label));
  control.type = "button";
  return control;
}

function committedNotice(receipt) {
  if (receipt.lockReleased === false) {
    return receipt.pendingRecovery ? msg("记录已删除。请离线恢复锁，再执行 rebuild-index。请勿重复删除。") :
      msg("记录已删除。请离线恢复锁，请勿重复删除。");
  }
  return receipt.pendingRecovery ? msg("记录已删除。请执行 rebuild-index 完成恢复，请勿重复删除。") : msg("记录已永久删除");
}

export function createDeleteControl({ signal, canDelete, deletion }, sha256) {
  const panel = el("div", "delete-actions");
  let entry;

  function setDelete(enabled) {
    entry = null;
    panel.replaceChildren();
    if (enabled !== true || !deletion || signal.aborted) return;
    const open = entry = button("record", key("删除记录"));
    open.setAttribute("aria-haspopup", "dialog");
    open.onclick = () => {
      if (entry === open && !signal.aborted) return deletion.open({ sha256, opener: open, signal });
    };
    panel.append(open);
  }
  setDelete(canDelete);
  return { panel, setDelete };
}

// One owner per mount. The opener owns the lifetime of a preview, not
// that of a dispatched confirmation (see the transport in bridge.mjs).
export function createDeleteCoordinator({ call, paneId, canDelete, onDeleted, onRecordDeleted, onBatchFinished, fallbackFocus, notify }) {
  let active, destroyed = false, generation, check;
  function observeDeleteGen(value) {
    generation = value;
    return Boolean(check?.());
  }
  function setEnabled(enabled) {
    canDelete = enabled === true;
    if (!canDelete) active?.abort();
  }

  function openMany({ items, opener }) {
    return open({ opener }, targets(items));
  }

  function open({ sha256, opener, returnFocus, signal }, batch) {
    if (destroyed || active || canDelete !== true || !paneId || signal?.aborted ||
        opener?.isConnected === false || !(batch ? batch.length : digest(sha256))) return;
    const owner = active = new AbortController();
    const abort = owner.signal;
    const dialog = el("dialog", "delete-dialog");
    const header = el("header");
    const heading = el("strong");
    const id = el("code");
    header.append(heading, id);
    const body = el("div", "delete-body");
    const warning = el("p", "delete-warning", batch ? msg("将从整个资料库永久删除已核对的记录，无法撤销。") :
      msg("将从整个资料库永久删除这条记录的原件、笔记和缓存，影响所有关联会话。此操作无法撤销。"));
    const details = el("div");
    const summary = el("div", "delete-summary");
    const status = el("div", "delete-status");
    status.setAttribute("role", "alert");
    const footer = el("footer");
    const cancel = button("cancel", key("取消")), refresh = button("refresh", key("重新预览"));
    const next = button("continue", key("继续删除")), back = button("back", key("上一步"));
    const confirm = button("confirm", key("永久删除"));
    cancel.autofocus = true;
    footer.append(back, cancel, refresh, next, confirm);
    body.append(warning, summary, details, status);
    dialog.append(header, body, footer);
    const ready = [];
    let step, start = generation, committed = 0, inFlight = false, externalStop = false;
    const retire = () => owner.abort();
    // A sample can race a confirmation. Reconcile it against actual
    // receipts after dispatch, never against the number of attempts.
    const external = (pending = 0) => {
      start ??= generation;
      return start !== undefined && (!count(generation) || generation < start || generation - start > committed + pending);
    };
    if (batch) check = () => {
      if (step === "committing") {
        if (external(inFlight ? 1 : 0)) externalStop = true;
        return true;
      }
      if (external(0)) retire();
      return false;
    };
    signal?.addEventListener("abort", retire, { once: true });
    abort.onabort = () => {
      signal?.removeEventListener("abort", retire);
      ready.length = 0;
      check = null;
      active = null;
      if (dialog.open) dialog.close();
      dialog.remove();
    };
    function cancelDialog() {
      if (abort.aborted || step === "committing") return;
      const restoreFallback = step === "result" && (committed || externalStop);
      retire();
      const target = returnFocus ?? opener;
      if (target && target.isConnected !== false) target.focus({ preventScroll: true });
      else if (restoreFallback) fallbackFocus?.();
    }
    dialog.oncancel = e => { e.preventDefault(); cancelDialog(); };
    // The review can shrink under the second press, even onto the
    // backdrop. Keep focus on Cancel as well as guarding submit below.
    dialog.onmousedown = e => { if (step === "final" && e.detail > 1) e.preventDefault(); };
    dialog.onclose = cancelDialog;
    cancel.onclick = cancelDialog;
    refresh.onclick = load;
    next.onclick = () => { if (ready.length && step === "review") show("final"); };
    back.onclick = () => { if (ready.length && step === "final") show("review"); };
    confirm.onclick = submit;
    document.body.append(dialog);
    return load();

    function show(state, message = "") {
      step = state;
      const final = step === "final";
      const title = msg(final ? key("确认永久删除") : key("删除记录"));
      bind(dialog, "aria-label", title);
      setText(heading, title);
      setText(status, message);
      details.hidden = step !== "ordinary" && step !== "review";
      back.hidden = !final;
      summary.hidden = !final && !batch;
      next.hidden = step !== "review";
      refresh.hidden = step !== "retry";
      confirm.hidden = !final && step !== "ordinary";
      setText(confirm, msg(final ? key("确认永久删除") : key("永久删除")));
      cancel.disabled = back.disabled = confirm.disabled = false;
      if (!dialog.open) dialog.showModal();
      body.scrollTop = 0;
      cancel.focus({ preventScroll: true });
    }

    function retryable(reason) {
      return ["DELETE_BUSY", "DELETE_TOKEN_EXPIRED", "DELETE_TOKEN_INVALID", "DELETE_CONFLICT"].includes(reason);
    }

    function problem(reason, error) {
      if (error?.lockReleased === false) return msg("请先停止所有写入并执行离线锁恢复");
      if (error?.pendingRecovery || reason === "PENDING_RECOVERY") return () => errorLabel("DELETE_PENDING");
      return reason === "UNSAFE_VAULT_ENTRY" ? msg("资料库中存在不安全的文件，已阻止删除。") :
        () => errorLabel(reason, "无法确认删除结果，请刷新图库核对，不要重复提交。");
    }

    function failure(reason, error) {
      if (abort.aborted) return;
      ready.length = 0;
      show(!batch && retryable(reason) && !mustStop(error ?? {}, reason) ? "retry" : "failed", problem(reason, error));
    }

    async function load() {
      if (abort.aborted || (step && step !== "retry")) return;
      id.textContent = "";
      details.replaceChildren();
      summary.replaceChildren();
      show("loading", msg("正在核对删除范围…"));
      let highCount = 0;
      for (const { sha256: key, recordId } of batch ?? [{ sha256 }]) {
        let data;
        try {
          if (digest(key)) data = await call("manage", { action: "previewDelete", paneId, sha256: key }, abort);
        } catch (err) {
          if (!batch || mustStop(err.details ?? err, err.code)) return failure(err.code, err.details);
        }
        if (abort.aborted) return;
        if (!complete(data, key) || (batch && data.recordId !== undefined && data.recordId !== recordId)) {
          if (!batch) return failure("DELETE_PREVIEW_TOO_LARGE");
          continue;
        }
        const { noteRev: expectedRev, confirmToken, confirmShortId } = data;
        ready.push({ action: "confirmDelete", sha256: key, paneId, expectedRev, confirmToken });
        const high = isHighValue(data);
        if (high) highCount++;
        const title = data.userTitle.trim() || data.aiTitle.trim() || data.originalNames[0];
        const row = batch ? el("details") : details;
        if (batch) {
          row.append(el("summary", "", title ? confirmShortId + " · " + title : confirmShortId));
          details.append(row);
        } else id.textContent = confirmShortId;
        row.append(el("strong", "delete-counts", msg("{0} 条来源 · {1} 条观察", data.sourceCount, data.observationCount)),
          provenance(data, high));
        if (!batch && high) {
          summary.append(el("strong", "", msg("{0} 个项目 · {1} 个会话 · {2} 条观察",
            data.projects.length, data.conversationIds.length, data.observationCount)), el("bdi", "", title || confirmShortId));
        }
      }
      if (batch) setText(summary, msg("普通 {0} · 高价值 {1} · 无法预览 {2}", ready.length - highCount,
        highCount, batch.length - ready.length));
      show(!ready.length ? "failed" : highCount ? "review" : "ordinary");
    }

    async function submit(event) {
      // Never reinterpret the second click of Continue as confirmation,
      // even if the new button happens to land under the pointer.
      if (!ready.length || (step !== "ordinary" && step !== "final") || event?.detail > 1) return;
      step = "committing";
      if (batch) details.hidden = true;
      cancel.disabled = confirm.disabled = back.disabled = true;
      const total = ready.length;
      let failed = 0, pendingRecovery = 0, stopped;
      while (ready.length) {
        setText(status, batch ? msg("{0} / {1}", committed + failed, total) : msg("正在删除记录…"));
        const key = ready[0].sha256;
        let receipt, reason;
        inFlight = true;
        try {
          // Remove the only retained token before dispatch. No automatic retry.
          receipt = await call("manage", ready.shift(), abort);
        } catch (err) {
          receipt = err.details;
          reason = err.code;
        } finally {
          inFlight = false;
        }
        if (destroyed) return;
        const ok = receipt?.deleteCommitted === true && (!receipt.sha256 || receipt.sha256 === key);
        if (!batch) {
          if (!ok) return failure(reason, receipt);
          retire();
          try { return onDeleted?.(key, receipt); }
          finally { notify(committedNotice(receipt)); }
        }
        receipt ??= {};
        reason ??= receipt.code;
        if (ok) {
          committed++;
          onRecordDeleted?.(key, receipt);
        } else failed++;
        if (receipt.pendingRecovery || reason === "PENDING_RECOVERY") pendingRecovery++;
        if (count(receipt.deleteGen) && !external()) observeDeleteGen(receipt.deleteGen);
        if (mustStop(receipt, reason) || (!ok && !retryable(reason) && reason !== "NOTE_CONFLICT")) {
          stopped = problem(reason, receipt);
          break;
        }
        if (externalStop || external()) break;
      }
      ready.length = 0;
      externalStop ||= external();
      const skipped = batch.length - committed - failed;
      const summaryText = msg("已删除 {0} · 失败 {1} · 跳过 {2} · 待恢复 {3}", committed, failed, skipped, pendingRecovery);
      if (!abort.aborted) {
        check = null;
        warning.hidden = !stopped;
        if (stopped) setText(warning, stopped);
        setText(cancel, msg("关闭"));
        show("result", summaryText);
      } else if (!destroyed && (committed || stopped || pendingRecovery)) {
        notify(stopped ?? summaryText);
      }
      if (committed || externalStop) return onBatchFinished?.({
        committed, failed, skipped, pendingRecovery, open: !abort.aborted, deleteGen: generation,
      });
    }
  }
  return { open, openMany, observeDeleteGen, cancel: () => active?.abort(), setEnabled,
    destroy() { destroyed = true; active?.abort(); } };
}
