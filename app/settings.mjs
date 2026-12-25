import { errorLabel, msg, resolveLocale, setLocale, setText, t } from "./i18n.mjs";
import { dismissPreview, setHoverDwellMs } from "./hover-preview.mjs";

const get = id => document.getElementById(id);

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
  const locale = get("locale"), dwell = get("hover-dwell");
  let enabled = false, pending = false, disposed = false, saved, checked, pref = "auto";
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
    preview.disabled = pending || locked || busy || !dir.value.trim();
    change.disabled = pending || locked || busy || !checked || checked.input !== dir.value ||
      (checked.needsCreate && !create.checked);
    locale.disabled = dwell.disabled = pending || !saved;
    close.disabled = pending;
  }
  function invalidate() {
    checked = null;
    create.checked = false;
    setText(result, "");
    refresh();
  }
  async function run(action, args, done) {
    if (disposed || pending || !enabled) return;
    pending = true;
    refresh();
    setText(status, action === "get" ? msg("正在读取设置…") : action === "preview" ? msg("正在检查…")
      : args.vaultDir ? msg("正在切换资料库…") : "");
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
  function accept(data) {
    saved = data;
    preferences(data);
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
      }
    });
  }
  dir.oninput = invalidate;
  create.onchange = refresh;
  preview.onclick = () => {
    refresh();
    if (preview.disabled) return;
    const input = dir.value;
    invalidate();
    return run("preview", { vaultDir: input }, data => {
      if (dir.value !== input) return;
      checked = { ...data, input };
      const kind = { existing: "现有资料库", empty: "空目录", missing: "目录不存在，将新建" }[data.kind];
      setText(result, () => t(kind) + "\n" + data.vaultDir);
    });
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
  close.onclick = () => { if (!pending) dialog.close(); };
  dialog.oncancel = event => { if (pending) event.preventDefault(); };
  toggle.onclick = () => {
    if (!enabled || pending || dialog.open) return;
    dismissPreview();
    saved = null;
    dir.value = "";
    invalidate();
    dialog.showModal();
    return run("get", {}, accept);
  };
  return {
    observe(data) {
      enabled = data.capabilities?.settings === true;
      toggle.hidden = !enabled;
      if (!enabled && dialog.open) dialog.close();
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
      if (dialog.open) dialog.close();
      dir.value = "";
      setText(result, "");
      setText(status, "");
    },
  };
}
