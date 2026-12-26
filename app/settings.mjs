import { errorLabel, key, msg, resolveLocale, setLocale, setText } from "./i18n.mjs";
import { dismissPreview, setHoverDwellMs } from "./hover-preview.mjs";
import { cachePolicyBlock, sourceLabel } from "./governance.mjs";
import { setShowSeconds } from "./pills.mjs";
import { el } from "./ui.mjs";

const get = id => document.getElementById(id);
const unsafePaste = /[\p{Cc}\p{Bidi_Control}\u2028\u2029\ud800-\udfff]/u;

// The host OS owns canonicalization, overlap and access checks. Reject only
// unambiguous input errors here; allow POSIX, drive and UNC paths.
function pathError(value) {
  if (unsafePaste.test(value)) return key("请粘贴单行路径，不含控制字符。");
  if (value.length > 4096) return key("路径过长，最多 4096 个字符。");
  if (!/^(?:\/|[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i.test(value)) return key("请输入绝对目录路径。");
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

export function createSettings({
  aux = false, call, blocked, reload, hostLocale, notify, onBack, onHealth, onChange, onDisplayChange,
}) {
  const back = get("settings-back"), health = get("settings-health"), content = get("settings-content");
  const categories = ["vault", "cache", "display"].map(name => ({
    button: get("settings-nav-" + name), section: get("settings-" + name),
  }));
  const dir = get("vault-dir"), preview = get("vault-preview"), create = get("vault-create");
  const change = get("vault-switch"), result = get("vault-result"), status = get("settings-status");
  const canonical = get("vault-canonical"), active = get("vault-active"), source = get("vault-source");
  const budget = get("settings-budget");
  const locale = get("locale"), dwell = get("hover-dwell");
  const globalSize = get("grid-size-global"), auxSize = get("grid-size-aux"), seconds = get("show-seconds");
  const displayControls = [locale, dwell, globalSize, auxSize, seconds, get("replay-guide")];
  let enabled = false, pending = false, disposed = false, saved, checked, pref = "auto", timer, check;
  // A suspended edit owns both its draft and its original config revision.
  // Directory confirmation, unlike the draft, only lives while visible.
  let editing = false, visible = false, scrollTop = 0, loading, observed = 0;
  get("settings-nav").hidden = health.hidden = aux;
  function select(current) {
    for (const category of categories) {
      const selected = !aux && category === current;
      category.section.hidden = !aux && !selected;
      if (selected) category.button.setAttribute("aria-current", "page");
      else category.button.removeAttribute("aria-current");
    }
    content.scrollTop = 0;
  }
  for (const category of categories) category.button.onclick = () => {
    if (!aux && visible && !pending && category.section.hidden) select(category);
  };
  back.onclick = () => { if (visible && !pending) return onBack(); };
  health.onclick = () => { if (!aux && visible && enabled && !pending) return onHealth(); };
  function applyLanguage() {
    if (setLocale(resolveLocale(pref, hostLocale()))) dismissPreview();
  }
  function applyDisplay(data) {
    const gridSizeGlobal = data.gridSizeGlobal ?? "medium", gridSizeAux = data.gridSizeAux ?? "medium";
    const showSeconds = data.showSeconds ?? true;
    globalSize.value = gridSizeGlobal;
    auxSize.value = gridSizeAux;
    seconds.value = String(showSeconds);
    document.body.dataset.cardSize = aux ? gridSizeAux : gridSizeGlobal;
    setShowSeconds(showSeconds);
    onDisplayChange?.();
  }
  function preferences(data) {
    pref = locale.value = data.locale;
    setHoverDwellMs(data.hoverDwellMs);
    dwell.value = String(data.hoverDwellMs);
    applyLanguage();
    applyDisplay(data);
  }
  function refresh() {
    if (disposed) return;
    const locked = !visible || !enabled || !saved || !!saved.vaultOverridden;
    dir.readOnly = locked || pending;
    get("vault-override").hidden = !saved?.vaultOverridden;
    const busy = !locked && blocked();
    get("vault-blocked").hidden = !busy;
    get("create-option").hidden = !checked?.needsCreate;
    create.disabled = pending || locked || busy;
    preview.disabled = pending || locked || busy || !!pathError(dir.value);
    change.disabled = pending || locked || busy || !checked || checked.input !== dir.value ||
      (checked.needsCreate && !create.checked);
    for (const control of displayControls) control.disabled = pending || !visible || !enabled || !saved;
    back.disabled = health.disabled = pending;
    for (const category of categories) category.button.disabled = pending;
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
    onChange?.();
    setText(status, action === "get" ? msg("正在读取设置…") : args.vaultDir ? msg("正在切换资料库…") : "");
    try {
      let data = await call("settings", { action, ...args }), retried;
      // Coalesce newer host samples without flashing stale preferences or replaying writes.
      while (!disposed && enabled && (!editing || !saved) && action === "get" && !data.reloadRequired &&
        data.revision < observed && retried !== observed) {
        retried = observed;
        data = await call("settings", { action });
      }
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
        if (visible) status.scrollIntoView?.({ block: "nearest" });
        else notify(diagnostic);
      }
    } catch (err) {
      if (disposed) return;
      if (saved) preferences(saved);
      const fallback = action === "get" ? key("无法读取设置，请重新打开设置。") : key("设置保存失败，请重试。");
      const lockFailed = err.code !== "CONFIG_LOCK_RECOVERY" &&
        (err.details?.lockReleased === false || err.details?.lockRecovery === "offline-lock-recovery");
      const label = () => {
        const primary = errorLabel(err.code, fallback);
        return lockFailed ? primary + " " + errorLabel("CONFIG_LOCK_RECOVERY") : primary;
      };
      setText(status, label);
      if (visible) status.scrollIntoView?.({ block: "nearest" });
      else notify(label);
    } finally {
      pending = false;
      if (!disposed) {
        refresh();
        onChange?.();
      }
    }
  }
  function describe(data) {
    setText(active, data.vaultDir);
    setText(source, sourceLabel(data.vaultSource));
    setText(get("vault-override"), msg(data.vaultSource === "explicit"
      ? key("启动参数已指定资料库，目录只读。") : key("AGY_IRIS_VAULT 已指定资料库，目录只读。")));
    budget.hidden = !data.cachePolicy && !aux;
    budget.replaceChildren();
    if (data.cachePolicy) budget.append(cachePolicyBlock(data.cachePolicy));
    if (aux) budget.append(el("p", "", msg("请在完整版的「健康与日志」中清理缓存。")));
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
    if (disposed || !visible || dir.readOnly) return;
    invalidate();
    const invalid = pathError(dir.value);
    if (invalid) return badge("invalid", msg(invalid));
    if (!preview.disabled) timer = setTimeout(preview.onclick, 350);
  };
  dir.onpaste = event => {
    if (disposed || !visible || dir.readOnly) return;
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
    if (disposed || !enabled || !visible || pending) return;
    invalidate();
    if (preview.disabled) return;
    const input = dir.value;
    check = new AbortController();
    const { signal } = check;
    const stale = () => signal.aborted || dir.value !== input || !visible;
    badge("checking", msg("正在检查…"));
    try {
      const data = await call("settings", { action: "preview", vaultDir: input }, signal);
      if (stale()) return;
      const labels = { existing: key("现有资料库"), empty: key("空目录"), missing: key("目录不存在，将新建") };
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
    if (!visible) return;
    refresh();
    if (change.disabled) return;
    return update({ vaultDir: checked.vaultDir, ...(checked.needsCreate && { createIfMissing: true }) });
  };
  async function changeDisplay(control, patch) {
    if (!visible || control.disabled) return;
    const focused = document.activeElement === control;
    preferences({ ...saved, ...patch });
    await update(patch);
    const current = document.activeElement;
    if (focused && visible && !disposed && !control.disabled && (!current || current === document.body)) {
      control.focus({ preventScroll: true });
    }
  }
  locale.onchange = () => changeDisplay(locale, { locale: locale.value });
  dwell.onchange = () => changeDisplay(dwell, { hoverDwellMs: Number(dwell.value) });
  globalSize.onchange = () => changeDisplay(globalSize, { gridSizeGlobal: globalSize.value });
  auxSize.onchange = () => changeDisplay(auxSize, { gridSizeAux: auxSize.value });
  seconds.onchange = () => changeDisplay(seconds, { showSeconds: seconds.value === "true" });
  async function show() {
    if (disposed || !enabled || visible) return;
    visible = true;
    if (editing) {
      refresh();
      content.scrollTop = scrollTop;
    } else {
      editing = true;
      select(categories[0]);
      saved = null;
      setText(active, "");
      setText(source, "");
      budget.hidden = true;
      dir.value = "";
      invalidate();
      // A read already started by a host notification can serve this entry.
      if (pending) onChange?.();
      const origin = document.activeElement;
      await (pending ? loading : run("get", {}, accept));
      if (document.activeElement !== origin && document.activeElement !== document.body) return;
    }
    if (visible && enabled && !disposed) back.focus({ preventScroll: true });
  }
  function hide({ exit = false } = {}) {
    if (visible) {
      scrollTop = content.scrollTop;
      visible = false;
      invalidate();
    }
    if (exit) {
      editing = false;
      dir.value = "";
    }
  }
  refresh();
  return {
    show, hide,
    get enabled() { return enabled; },
    get pending() { return visible && pending; },
    get onboardingDismissed() { return enabled && saved ? saved.onboardingDismissed : undefined; },
    async dismissOnboarding() {
      const initial = saved;
      if (disposed || !enabled || initial?.onboardingDismissed !== false) return;
      try {
        const data = await call("settings", { action: "update", expectedRevision: initial.revision, onboardingDismissed: true });
        if (saved === initial) saved = data;
      } catch { /* Closing the guide never blocks navigation or retries a conflict. */ }
    },
    observe(data) {
      const available = data.capabilities?.settings === true;
      if (enabled !== available) {
        enabled = available;
        if (!enabled) invalidate();
        onChange?.();
      }
      // An unchanged revision does not generate another settings read.
      // Never overwrite the revision of an edit already shown to the user.
      if (Number.isSafeInteger(data.settingsRevision)) observed = Math.max(observed, data.settingsRevision);
      if (enabled && !editing && (!saved || observed > saved.revision)) {
        if (!pending) loading = run("get", {}, accept);
        return loading;
      }
    },
    hostChanged() { if (pref === "auto") applyLanguage(); },
    refresh() { if (visible) refresh(); },
    destroy() {
      disposed = true;
      editing = visible = false;
      clearTimeout(timer);
      check?.abort();
      create.checked = false;
      change.disabled = true;
      dir.value = "";
      setText(result, "");
      setText(canonical, "");
      setText(active, "");
      setText(source, "");
      budget.hidden = true;
      budget.replaceChildren();
      setText(status, "");
    },
  };
}
