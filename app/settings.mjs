import { errorLabel, msg, resolveLocale, setLocale, setText } from "./i18n.mjs";
import { dismissPreview, setHoverDwellMs } from "./hover-preview.mjs";
import { cachePolicyBlock, sourceLabel } from "./governance.mjs";
import { el } from "./ui.mjs";

const get = id => document.getElementById(id);
const unsafePaste = /[\p{Cc}\p{Bidi_Control}\u2028\u2029\ud800-\udfff]/u;

// The host OS owns canonicalization, overlap and access checks. Reject only
// unambiguous input errors here; allow POSIX, drive and UNC paths.
function pathError(value) {
  if (unsafePaste.test(value)) return "请粘贴单行路径，不含控制字符。";
  if (value.length > 4096) return "路径过长，最多 4096 个字符。";
  if (!/^(?:\/|[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i.test(value)) return "请输入绝对目录路径。";
}

// Dismissal belongs to a version pair, not a vault or a conversation.
export function versionNotice(appVersion) {
  const dismissed = new Set(), banner = get("update-notice");
  return data => {
    const mismatch = typeof data.version !== "string" || data.version !== appVersion;
    const key = JSON.stringify([data.version, appVersion]);
    banner.hidden = !mismatch || dismissed.has(key);
    get("dismiss-update").onclick = () => {
      dismissed.add(key);
      banner.hidden = true;
    };
  };
}

export function createSettings({ call, blocked, reload, hostLocale, notify }) {
  const toggle = get("settings-toggle"), dialog = get("settings"), close = get("settings-close");
  const dir = get("vault-dir"), preview = get("vault-preview"), create = get("vault-create");
  const change = get("vault-switch"), result = get("vault-result"), status = get("settings-status");
  const canonical = get("vault-canonical"), active = get("vault-active"), source = get("vault-source");
  const budget = get("settings-budget");
  const locale = get("locale"), dwell = get("hover-dwell");
  let enabled = false, pending = false, disposed = false, saved, checked, pref = "auto", timer, check;
  toggle.hidden = true;
  function applyLanguage() {
    if (setLocale(resolveLocale(pref, hostLocale()))) dismissPreview();
  }
  function preferences(data) {
    pref = locale.value = data.locale;
    setHoverDwellMs(data.hoverDwellMs);
    dwell.value = String(data.hoverDwellMs);
    applyLanguage();
  }
  function refresh() {
    const locked = !saved || saved.vaultOverridden;
    dir.readOnly = !!locked || pending;
    get("vault-override").hidden = !saved?.vaultOverridden;
    const busy = !locked && blocked();
    get("vault-blocked").hidden = !busy;
    get("create-option").hidden = !checked?.needsCreate;
    preview.disabled = pending || locked || busy || !!pathError(dir.value);
    change.disabled = pending || locked || busy || !checked || checked.input !== dir.value ||
      (checked.needsCreate && !create.checked);
    locale.disabled = dwell.disabled = pending || !saved;
    close.disabled = pending;
  }
  function invalidate() {
    clearTimeout(timer);
    check?.abort();
    check = null;
    checked = null;
    create.checked = false;
    setText(result, "");
    result.dataset.kind = "";
    setText(canonical, "");
    refresh();
  }
  async function run(action, args, done) {
    if (disposed || pending || !enabled) return;
    pending = true;
    refresh();
    setText(status, action === "get" ? msg("正在读取设置…") : args.vaultDir ? msg("正在切换资料库…") : "");
    try {
      const data = await call("settings", { action, ...args });
      if (disposed) return;
      const diagnostic = data.lockReleased === false
        ? msg("设置已保存，但配置锁释放失败，请离线检查残留配置锁。")
        : data.dirSyncFailed
          ? msg("设置已保存，但目录同步失败，请检查磁盘状态。")
          : null;
      if (data.reloadRequired) return reload(diagnostic);
      setText(status, "");
      done(data);
      if (diagnostic) {
        setText(status, diagnostic);
        if (!dialog.open) notify(diagnostic);
      }
    } catch (err) {
      if (disposed) return;
      if (saved) preferences(saved);
      const fallback = action === "get" ? "无法读取设置，请重新打开设置。" : "设置保存失败，请重试。";
      const lockFailed = err.code !== "CONFIG_LOCK_RECOVERY" &&
        (err.details?.lockReleased === false || err.details?.lockRecovery === "offline-lock-recovery");
      const label = () => {
        const primary = errorLabel(err.code, fallback);
        return lockFailed ? primary + " " + errorLabel("CONFIG_LOCK_RECOVERY") : primary;
      };
      setText(status, label);
      if (!dialog.open) notify(label);
    } finally {
      pending = false;
      if (!disposed) refresh();
    }
  }
  function describe(data) {
    setText(active, data.vaultDir);
    setText(source, sourceLabel(data.vaultSource));
    setText(get("vault-override"), msg(data.vaultSource === "explicit"
      ? "启动参数已指定资料库，目录只读。" : "AGY_IRIS_VAULT 已指定资料库，目录只读。"));
    budget.hidden = !data.cachePolicy;
    if (data.cachePolicy) budget.replaceChildren(cachePolicyBlock(data.cachePolicy),
      el("p", "", msg("请在完整版的「健康与日志」中清理缓存。")));
  }
  function accept(data) {
    saved = data;
    preferences(data);
    describe(data);
    dir.value = data.vaultDir;
    invalidate();
    if (data.vaultError) setText(status, () => errorLabel(data.vaultError));
  }
  // No automatic retries on a conflict: reopening obtains a fresh revision.
  function update(patch) {
    if (patch.vaultDir && blocked()) return;
    return run("update", { expectedRevision: saved.revision, ...patch }, data => {
      if (patch.vaultDir) accept(data);
      else {
        saved = data;
        preferences(saved);
        describe(data);
      }
    });
  }
  function badge(kind, text) {
    result.dataset.kind = kind;
    setText(result, text);
  }
  dir.oninput = () => {
    if (disposed || dir.readOnly) return;
    invalidate();
    const invalid = pathError(dir.value);
    if (invalid) return badge("invalid", msg(invalid));
    if (!preview.disabled) timer = setTimeout(preview.onclick, 350);
  };
  dir.onpaste = event => {
    if (disposed || dir.readOnly) return;
    const text = event.clipboardData?.getData("text/plain");
    if (!text) return;
    // A single-line input silently joins pasted lines. Never validate the
    // resulting different directory. Accept Windows Copy as path quotes.
    if (unsafePaste.test(text)) {
      event.preventDefault();
      invalidate();
      return badge("invalid", msg("请粘贴单行路径，不含控制字符。"));
    }
    if (/^".+"$/.test(text)) {
      event.preventDefault();
      dir.value = text.slice(1, -1);
      dir.oninput();
    }
  };
  create.onchange = refresh;
  preview.onclick = async () => {
    if (disposed || !enabled || !dialog.open || pending) return;
    invalidate();
    if (preview.disabled) return;
    const input = dir.value;
    check = new AbortController();
    const { signal } = check;
    const stale = () => signal.aborted || dir.value !== input || !dialog.open;
    badge("checking", msg("正在检查…"));
    try {
      const data = await call("settings", { action: "preview", vaultDir: input }, signal);
      if (stale()) return;
      const labels = { existing: "现有资料库", empty: "空目录", missing: "目录不存在，将新建" };
      if (!Object.hasOwn(labels, data.kind) || !data.vaultDir || data.needsCreate !== (data.kind === "missing")) throw new Error();
      checked = { ...data, input };
      badge(data.kind, msg(labels[data.kind]));
      setText(canonical, data.vaultDir);
    } catch (err) {
      if (!stale()) badge("invalid", () => errorLabel(err.code, "无法检查目录，请核对路径和访问权限。"));
    } finally {
      if (!stale()) refresh();
    }
  };
  change.onclick = () => {
    // Re-check immediately before dispatch, not just when the preview ran.
    refresh();
    if (change.disabled) return;
    return update({ vaultDir: checked.vaultDir, ...(checked.needsCreate && { createIfMissing: true }) });
  };
  locale.onchange = () => {
    if (locale.disabled) return;
    pref = locale.value;
    applyLanguage();
    return update({ locale: pref });
  };
  dwell.onchange = () => {
    if (dwell.disabled) return;
    const hoverDwellMs = Number(dwell.value);
    setHoverDwellMs(hoverDwellMs);
    return update({ hoverDwellMs });
  };
  close.onclick = () => { if (!pending) { invalidate(); dialog.close(); } };
  dialog.oncancel = event => { if (pending) event.preventDefault(); else invalidate(); };
  toggle.onclick = () => {
    if (!enabled || pending || dialog.open) return;
    dismissPreview();
    saved = null;
    setText(active, "");
    setText(source, "");
    budget.hidden = true;
    dir.value = "";
    invalidate();
    dialog.showModal();
    return run("get", {}, accept);
  };
  return {
    observe(data) {
      enabled = data.capabilities?.settings === true;
      toggle.hidden = !enabled;
      if (!enabled && dialog.open) { invalidate(); dialog.close(); }
      // An unchanged revision does not generate another settings read.
      // Never overwrite the revision of an edit already shown to the user.
      if (enabled && !dialog.open && (!saved || data.settingsRevision > saved.revision)) {
        return run("get", {}, accept);
      }
    },
    hostChanged() { if (pref === "auto") applyLanguage(); },
    refresh() { if (dialog.open) refresh(); },
    destroy() {
      disposed = true;
      clearTimeout(timer);
      check?.abort();
      if (dialog.open) dialog.close();
      dir.value = "";
      setText(result, "");
      setText(canonical, "");
      setText(active, "");
      setText(source, "");
      budget.hidden = true;
      setText(status, "");
    },
  };
}
