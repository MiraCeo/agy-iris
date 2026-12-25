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
    typeof p.userTitle === "string" && typeof p.aiTitle === "string" &&
    [p.originalNames, p.projects, p.conversationIds].every(a => Array.isArray(a) && a.every(v => typeof v === "string")) &&
    Array.isArray(p.conversationAliases) && p.conversationAliases.length === p.conversationIds.length &&
    p.conversationAliases.every(v => v === null || typeof v === "string");
}

function provenance(p) {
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
  field("自定义标题", [p.userTitle]);
  field("AI 标题", [p.aiTitle]);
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

export function createDeleteControl({ root, signal, call, paneId, canDelete, onDeleted, notify }, sha256) {
  const panel = el("div", "delete-actions");
  let active, entry;
  signal.addEventListener("abort", () => active?.abort(), { once: true });

  function setDelete(enabled) {
    active?.abort();
    entry = null;
    panel.replaceChildren();
    if (enabled !== true || !paneId || signal.aborted) return;
    const open = entry = button("record", "删除记录");
    open.setAttribute("aria-haspopup", "dialog");
    open.onclick = () => {
      if (!signal.aborted && entry === open && !active) return show();
    };
    panel.append(open);
  }

  function show() {
    const owner = active = new AbortController();
    const dialog = el("dialog", "delete-dialog");
    bind(dialog, "aria-label", msg("删除记录"));
    const header = el("header");
    const id = el("code");
    header.append(el("strong", "", msg("删除记录")), id);
    const body = el("div", "delete-body");
    const warning = el("p", "delete-warning", msg("将从整个资料库永久删除这条记录的原件、笔记和缓存，影响所有关联会话。此操作无法撤销。"));
    const details = el("div");
    const grace = el("div", "delete-grace");
    const optIn = el("label");
    const force = el("input", "delete-force");
    force.type = "checkbox";
    force.autocomplete = "off";
    const wait = el("small");
    optIn.append(force, el("span", "", msg("强制跳过 5 秒切片保护窗")));
    grace.append(optIn, wait);
    const challenge = el("label", "delete-challenge");
    const prompt = el("span");
    const code = el("input", "delete-code");
    code.type = "text";
    code.autocomplete = "off";
    code.spellcheck = false;
    code.autocapitalize = "off";
    challenge.append(prompt, code);
    const status = el("div", "delete-status");
    status.setAttribute("role", "alert");
    const footer = el("footer");
    const cancel = button("cancel", "取消"), refresh = button("refresh", "重新预览");
    const confirm = button("confirm", "永久删除");
    cancel.autofocus = true;
    footer.append(cancel, refresh, confirm);
    body.append(warning, details, grace, challenge, status);
    dialog.append(header, body, footer);
    let preview, busyRev, loading = false, committing = false;
    const close = () => { if (!committing) owner.abort(); };
    owner.signal.onabort = () => {
      preview = null;
      active = null;
      if (dialog.open) dialog.close();
      dialog.remove();
    };
    dialog.oncancel = e => { e.preventDefault(); close(); };
    dialog.onclose = () => owner.abort();
    cancel.onclick = close;
    refresh.onclick = load;
    code.oninput = () => { confirm.disabled = !preview || code.value !== preview.confirmShortId; };
    confirm.onclick = submit;
    root.append(dialog);
    dialog.showModal();
    return load();

    function protect(ms) {
      grace.hidden = false;
      setText(wait, msg("切片仍受保护。可等待约 {0} 秒，或明确跳过保护窗。", Math.ceil(ms / 1000)));
    }

    function failure({ code: reason, details: error }, attemptedRev) {
      if (owner.signal.aborted) return;
      cancel.disabled = false;
      confirm.hidden = challenge.hidden = grace.hidden = true;
      force.checked = false;
      force.disabled = false;
      const busy = reason === "DELETE_BUSY" && error?.retryAfterMs > 0;
      busyRev = busy ? attemptedRev : undefined;
      if (busy) protect(error.retryAfterMs);
      if (error?.pendingRecovery || error?.lockReleased === false) {
        setText(status, msg(error.lockReleased === false ? "请先停止所有写入并执行离线锁恢复" :
          "删除状态待恢复。请暂停操作并执行 rebuild-index。"));
      } else {
        refresh.hidden = !["DELETE_BUSY", "DELETE_TOKEN_EXPIRED", "DELETE_TOKEN_INVALID", "DELETE_CONFLICT"].includes(reason);
        setText(status, busy ? msg("本次未删除。请重新预览并再次核对。") :
          reason === "UNSAFE_VAULT_ENTRY" ? msg("资料库中存在不安全的文件，已阻止删除。") :
          () => errorLabel(reason, "无法确认删除结果，请刷新图库核对，不要重复提交。"));
      }
      body.scrollTop = body.scrollHeight;
      cancel.focus({ preventScroll: true });
    }

    async function load() {
      if (loading || committing || preview || owner.signal.aborted) return;
      loading = true;
      const optedIn = !grace.hidden && force.checked === true;
      force.checked = false;
      code.value = id.textContent = "";
      details.replaceChildren();
      challenge.hidden = grace.hidden = refresh.hidden = confirm.hidden = confirm.disabled = true;
      setText(status, msg("正在核对删除范围…"));
      cancel.focus({ preventScroll: true });
      try {
        const data = await call("manage", { action: "previewDelete", paneId, sha256 }, owner.signal);
        if (owner.signal.aborted) return;
        if (!complete(data, sha256)) return failure({ code: "DELETE_PREVIEW_TOO_LARGE" });
        id.textContent = data.confirmShortId;
        details.append(el("strong", "delete-counts", msg("{0} 条来源 · {1} 条观察", data.sourceCount, data.observationCount)),
          provenance(data));
        if (data.protectedCropCount) {
          protect(data.protectedCropRetryAfterMs);
          // Only preserve an explicit opt-in made on the busy screen
          // for this same record revision, never for changed provenance.
          force.checked = optedIn && busyRev === data.noteRev;
        }
        setText(prompt, msg("输入 {0} 确认删除", data.confirmShortId));
        setText(status, "");
        challenge.hidden = confirm.hidden = code.disabled = force.disabled = false;
        body.scrollTop = 0;
        preview = data;
      } catch (err) { failure(err); }
      finally { loading = false; }
    }

    async function submit() {
      if (owner.signal.aborted || !preview || code.value !== preview.confirmShortId) return;
      const { noteRev: expectedRev, confirmToken } = preview;
      // Burn locally before dispatch. No failure may reuse this token.
      preview = null;
      committing = cancel.disabled = confirm.disabled = code.disabled = force.disabled = true;
      setText(status, msg("正在删除记录…"));
      let receipt;
      try {
        receipt = await call("manage", { action: "confirmDelete", sha256, paneId, expectedRev, confirmToken,
          forceProtectedCrops: !grace.hidden && force.checked === true }, owner.signal);
      } catch (err) {
        if (err.details?.deleteCommitted !== true) return failure(err, expectedRev);
        receipt = err.details;
      } finally { committing = false; }
      if (receipt?.deleteCommitted !== true || (receipt.sha256 && receipt.sha256 !== sha256)) return failure({});
      // The confirmation may already have committed when a host event
      // closed the viewer. Retire this SHA even if our dialog is gone.
      owner.abort();
      try { return onDeleted?.(sha256, receipt); }
      finally { notify(committedNotice(receipt)); }
    }
  }
  setDelete(canDelete);
  return { panel, setDelete };
}
