import { bind, errorLabel, msg, setText } from "./i18n.mjs";
import { el } from "./ui.mjs";

// Destruction must not be authorized by a shortened detail/list response,
// a mismatched preview, or a partial transport frame.
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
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
  field("原始尺寸", [p.width + " × " + p.height + " px · " + p.bytes + " B"]);
  if (high) {
    field("自定义标题", [p.userTitle]);
    field("AI 标题", [p.aiTitle]);
  }
  field("原始文件名", p.originalNames);
  field("关联项目", p.projects);
  field("会话 ID", p.conversationIds, p.conversationAliases);
  return facts;
}

function button(cls, label) {
  const control = el("button", "btn delete-" + cls, msg(label));
  control.type = "button";
  return control;
}

function committedNotice(receipt) {
  if (receipt.lockReleased === false) {
    return msg(receipt.pendingRecovery ? "记录已删除。请离线恢复锁，再执行 rebuild-index。请勿重复删除。" :
      "记录已删除。请离线恢复锁，请勿重复删除。");
  }
  return msg(receipt.pendingRecovery ? "记录已删除。请执行 rebuild-index 完成恢复，请勿重复删除。" : "记录已永久删除");
}

export function createDeleteControl({ signal, canDelete, deletion }, sha256) {
  const panel = el("div", "delete-actions");
  let entry;

  function setDelete(enabled) {
    entry = null;
    panel.replaceChildren();
    if (enabled !== true || !deletion || signal.aborted) return;
    const open = entry = button("record", "删除记录");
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
export function createDeleteCoordinator({ call, paneId, canDelete, onDeleted, notify }) {
  let active, destroyed = false;
  function setEnabled(enabled) {
    canDelete = enabled === true;
    if (!canDelete) active?.abort();
  }

  function open({ sha256, opener, signal }) {
    if (destroyed || active || canDelete !== true || !paneId || signal?.aborted ||
        opener?.isConnected === false || !digest(sha256)) return;
    const owner = active = new AbortController();
    const dialog = el("dialog", "delete-dialog");
    const header = el("header");
    const heading = el("strong");
    const id = el("code");
    header.append(heading, id);
    const body = el("div", "delete-body");
    const warning = el("p", "delete-warning", msg("将从整个资料库永久删除这条记录的原件、笔记和缓存，影响所有关联会话。此操作无法撤销。"));
    const details = el("div");
    const summary = el("div", "delete-summary");
    const status = el("div", "delete-status");
    status.setAttribute("role", "alert");
    const footer = el("footer");
    const cancel = button("cancel", "取消"), refresh = button("refresh", "重新预览");
    const next = button("continue", "继续删除"), back = button("back", "上一步");
    const confirm = button("confirm", "永久删除");
    cancel.autofocus = true;
    footer.append(back, cancel, refresh, next, confirm);
    body.append(warning, details, summary, status);
    dialog.append(header, body, footer);
    let preview, step;
    const retire = () => owner.abort();
    signal?.addEventListener("abort", retire, { once: true });
    owner.signal.onabort = () => {
      signal?.removeEventListener("abort", retire);
      preview = null;
      active = null;
      if (dialog.open) dialog.close();
      dialog.remove();
    };
    function cancelDialog() {
      if (owner.signal.aborted || step === "committing") return;
      retire();
      if (opener && opener.isConnected !== false) opener.focus({ preventScroll: true });
    }
    dialog.oncancel = e => { e.preventDefault(); cancelDialog(); };
    dialog.onclose = cancelDialog;
    cancel.onclick = cancelDialog;
    refresh.onclick = load;
    next.onclick = () => { if (preview && step === "review") show("final"); };
    back.onclick = () => { if (preview && step === "final") show("review"); };
    confirm.onclick = submit;
    document.body.append(dialog);
    return load();

    function show(state, message = "") {
      step = state;
      const final = step === "final";
      const title = msg(final ? "确认永久删除" : "删除记录");
      bind(dialog, "aria-label", title);
      setText(heading, title);
      setText(status, message);
      details.hidden = step !== "ordinary" && step !== "review";
      summary.hidden = back.hidden = !final;
      next.hidden = step !== "review";
      refresh.hidden = step !== "retry";
      confirm.hidden = !final && step !== "ordinary";
      setText(confirm, msg(final ? "确认永久删除" : "永久删除"));
      cancel.disabled = back.disabled = confirm.disabled = false;
      if (!dialog.open) dialog.showModal();
      body.scrollTop = 0;
      cancel.focus({ preventScroll: true });
    }

    function failure({ code: reason, details: error }) {
      if (owner.signal.aborted) return;
      preview = null;
      if (error?.pendingRecovery || error?.lockReleased === false) {
        return show("failed", msg(error.lockReleased === false ? "请先停止所有写入并执行离线锁恢复" :
          "删除状态待恢复。请暂停操作并执行 rebuild-index。"));
      }
      const retry = ["DELETE_BUSY", "DELETE_TOKEN_EXPIRED", "DELETE_TOKEN_INVALID", "DELETE_CONFLICT"].includes(reason);
      show(retry ? "retry" : "failed", reason === "UNSAFE_VAULT_ENTRY" ? msg("资料库中存在不安全的文件，已阻止删除。") :
        () => errorLabel(reason, "无法确认删除结果，请刷新图库核对，不要重复提交。"));
    }

    async function load() {
      if (owner.signal.aborted || (step && step !== "retry")) return;
      id.textContent = "";
      details.replaceChildren();
      summary.replaceChildren();
      show("loading", msg("正在核对删除范围…"));
      try {
        const data = await call("manage", { action: "previewDelete", paneId, sha256 }, owner.signal);
        if (owner.signal.aborted) return;
        if (!complete(data, sha256)) return failure({ code: "DELETE_PREVIEW_TOO_LARGE" });
        const high = isHighValue(data);
        id.textContent = data.confirmShortId;
        details.append(el("strong", "delete-counts", msg("{0} 条来源 · {1} 条观察", data.sourceCount, data.observationCount)),
          provenance(data, high));
        if (high) {
          const title = data.userTitle.trim() || data.aiTitle.trim() || data.originalNames[0] || data.confirmShortId;
          summary.append(el("strong", "", msg("{0} 个项目 · {1} 个会话 · {2} 条观察",
            data.projects.length, data.conversationIds.length, data.observationCount)), el("bdi", "", title));
        }
        preview = data;
        show(high ? "review" : "ordinary");
      } catch (err) { failure(err); }
    }

    async function submit(event) {
      // Never reinterpret the second click of Continue as confirmation,
      // even if the new button happens to land under the pointer.
      if (!preview || (step !== "ordinary" && step !== "final") || event?.detail > 1) return;
      const { noteRev: expectedRev, confirmToken } = preview;
      // Burn locally before dispatch. No failure may reuse this token.
      preview = null;
      step = "committing";
      cancel.disabled = confirm.disabled = back.disabled = true;
      setText(status, msg("正在删除记录…"));
      let receipt;
      try {
        receipt = await call("manage", { action: "confirmDelete", sha256, paneId, expectedRev, confirmToken }, owner.signal);
      } catch (err) {
        if (err.details?.deleteCommitted !== true) return failure(err);
        receipt = err.details;
      }
      if (destroyed) return;
      if (receipt?.deleteCommitted !== true || (receipt.sha256 && receipt.sha256 !== sha256)) return failure({});
      // A host event may have retired the opener since dispatch. A
      // committed receipt still invalidates this mount, not a new vault.
      retire();
      try { return onDeleted?.(sha256, receipt); }
      finally { notify(committedNotice(receipt)); }
    }
  }
  return { open, setEnabled, destroy() { destroyed = true; active?.abort(); } };
}
