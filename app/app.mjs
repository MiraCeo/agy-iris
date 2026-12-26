import { bind, errorLabel, key, msg, refreshBindings, resolveLocale, setLocale, setText, t, translateTemplate } from "./i18n.mjs";
import { createSettings, versionNotice } from "./settings.mjs";
import { dismissPreview, suppressPreview } from "./hover-preview.mjs";
import { createPointer } from "./pointer.mjs";
import { createEdits } from "./edits.mjs";
import { App } from "@modelcontextprotocol/ext-apps";
import { applyTheme, canRename, createCaller, isCommit, openFileView, readImage } from "./bridge.mjs";
import { createCapture } from "./capture.mjs";
import { createDeleteCoordinator } from "./delete.mjs";
import { createGallery } from "./gallery.mjs";
import { createHealth } from "./health.mjs";
import { createViewer } from "./viewer.mjs";
import { button, composing, el, icon } from "./ui.mjs";

const app = new App({ name: "IRIS Vault", version: IRIS_APP_VERSION }, {}, { autoResize: false, webMcpBridge: false });
const get = name => document.getElementById(name);
const invoke = createCaller(app);
const showVersionNotice = versionNotice(IRIS_APP_VERSION);
// Serialize host context updates across vault-switch reloads so an in-flight
// update from a retired vault can never settle after and overwrite a newer vault.
const hostSendQueue = { tail: Promise.resolve() };
let locale, session;
// One pane and one monotonic revision stream across vault remounts. A final
// empty replace-set must survive aborting the retiring session's UI requests.
let paneId, prewarmControl, prewarmRevision = 0;
function paneKey() {
  if (paneId) return paneId;
  const rng = globalThis.crypto;
  if (rng?.randomUUID) return paneId = rng.randomUUID();
  // randomUUID is secure-context-only in some embedded hosts.
  if (!rng?.getRandomValues) return;
  const bytes = rng.getRandomValues(new Uint8Array(16));
  bytes[6] = bytes[6] & 15 | 64;
  bytes[8] = bytes[8] & 63 | 128;
  return paneId = Array.from(bytes, (b, i) =>
    ([4, 6, 8, 10].includes(i) ? "-" : "") + b.toString(16).padStart(2, "0")).join("");
}

function connectionFailed(error) {
  setText(get("status"), msg("连接失败"));
  const retry = el("button", "btn", msg("重新连接"));
  retry.onclick = () => location.reload();
  get("boot").hidden = false;
  get("boot").replaceChildren(el("strong", "", msg("无法连接 IRIS Vault")),
    el("span", "", () => errorLabel(error?.code, "请在支持 MCP Apps 的宿主中重新打开。")), retry);
}

async function start() {
  translateTemplate(document.body);
  app.onhostcontextchanged = ctx => {
    applyTheme(ctx);
    if (Object.hasOwn(ctx, "locale")) {
      locale = ctx.locale;
      session?.hostChanged();
    }
    session?.checkHost();
  };
  app.ontoolresult = () => session?.checkHost();
  await app.connect();
  const host = app.getHostContext();
  applyTheme(host);
  locale = host?.locale;
  setLocale(resolveLocale("auto", locale));
  const aux = Boolean(app.getHostCapabilities()?.updateModelContext);
  document.body.dataset.surface = aux ? "aux_pane" : "global";
  for (const n of document.querySelectorAll("[data-icon]")) n.prepend(icon(n.dataset.icon, 17));
  window.addEventListener("pagehide", event => { if (!event.persisted) session?.dispose(); });
  mount(aux);
}

// A vault, unlike a conversation, owns every draft, cursor and URL. Reuse
// only the SDK connection and the static shell. An old closure cannot call
// the new session's bridge or deliver an old ticket to its composer.
function mount(aux, postNotice = null) {
  const scope = new AbortController();
  let vaultEpoch, initialSettings, aliases = false, metadata = false, canDelete = false;
  let observedDeleteGen, appliedDeleteGen, firstListEmpty;
  function reload(notice = null) {
    if (disposed) return;
    dispose();
    mount(aux, notice);
  }
  async function call(name, args, signal, observe) {
    scope.signal.throwIfAborted();
    const guarded = name !== "open" && vaultEpoch !== undefined;
    const bound = guarded ? { ...args, vaultEpoch } : args;
    const abort = signal ? AbortSignal.any([scope.signal, signal]) : scope.signal;
    try {
      const data = await invoke(name, bound, abort, observe);
      (isCommit(name, args) ? scope.signal : abort).throwIfAborted();
      // The gallery also reports zero cards on failures or unresolved folders.
      if (name === "list") firstListEmpty ??= data.total === 0 && data.items?.length === 0 && !data.unresolvedCount;
      return data;
    } catch (err) {
      scope.signal.throwIfAborted();
      if (guarded && err.code === "VAULT_CHANGED") reload();
      throw err;
    }
  }
  async function sendPrewarm(items, { revision, signal }) {
    // Never use call(): even VAULT_CHANGED on a speculative request must
    // not reload the App, touch delivery/consumption or surface an error.
    const control = prewarmControl;
    if (!control || control.signal.aborted) return;
    try {
      if (!paneKey()) return;
      // Only terminal waits have a per-request signal. Empty revokes must
      // survive retiring the mount and still use its original vault epoch.
      const abort = signal ? AbortSignal.any([control.signal, signal]) : control.signal;
      const res = await invoke("prewarm", {
        vaultEpoch, paneId, revision, items, ...(signal && { waitForResult: true }),
      }, abort);
      if (!abort.aborted) return res;
    } catch { /* speculation is independent of delivery */ }
  }
  const loadImage = (args, signal) => readImage(call, args, signal);
  const view = get("viewer"), refresh = get("refresh");
  const healthToggle = get("health-toggle"), settingsToggle = get("settings-toggle");
  let toastTimer, capture, gallery, viewer, health, active, pointer, disposed = false;
  let page = "gallery", pageRevision = 0, booting = true, refreshing = false;
  const backStack = [];
  // This value is owned exclusively by iris_app_open. Explorer nodes never
  // participate in queue selection, delivery preflight or consumption checks.
  let hostConversationId, hostEpoch = 0, issued = 0, observed = 0, syncTail;
  let resetThrough = 0, lastHostCheck = 0, pendingHostChecks = 0;
  let hostUnconfirmed = false, pendingOpens = 0;

  function notify(text) {
    const toast = get("toast");
    if (disposed) return;
    setText(toast, text);
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 3500);
  }

  async function copyPath(value, kind = "path") {
    if (disposed) return;
    const [copied, manual] = {
      path: [key("原图路径已复制"), key("请按 Ctrl+C 复制原图路径")],
      conversation: [key("会话 ID 已复制"), key("请按 Ctrl+C 复制会话 ID")],
      shortId: [key("短 ID 已复制"), key("请按 Ctrl+C 复制短 ID")],
      ref: [key("ref= 已复制"), key("请按 Ctrl+C 复制 ref=")],
      modelText: [key("模型提示文本已复制"), key("请按 Ctrl+C 复制模型提示文本")],
    }[kind === true ? "conversation" : kind || "path"];
    const origin = page, revision = pageRevision;
    try {
      await navigator.clipboard.writeText(value);
      if (revision === pageRevision) notify(msg(copied));
    } catch {
      if (disposed || origin !== page || revision !== pageRevision) return;
      // Clipboard permission may be unavailable inside sandboxed host frames.
      const prompt = el("dialog", "copy-dialog");
      const label = el("label", "", msg(manual));
      const input = el("textarea");
      input.readOnly = true;
      input.value = value;
      label.append(input);
      const close = el("button", "btn", msg("关闭"));
      close.onclick = () => prompt.close();
      prompt.onclose = () => prompt.remove();
      prompt.append(label, close);
      document.body.append(prompt);
      prompt.showModal();
      input.select();
    }
  }

  let prewarmSerial = 0;
  function disablePrewarm(serial = prewarmSerial) {
    if (serial < prewarmSerial) return;
    prewarmSerial = serial;
    prewarmControl?.abort();
    prewarmControl = undefined;
    capture?.setPrewarm(null);
  }

  function invalidateGalleryReturn(focus = null) {
    const frame = backStack.find(entry => entry.page === "gallery");
    if (frame) {
      frame.position = { scrollTop: 0 };
      frame.focus = focus;
    }
  }

  function retireViewer() {
    if (!active) return;
    if (page === "viewer") return back();
    // A host change or a committed delete can invalidate a suspended
    // viewer without interrupting the settings draft or the log filters.
    const index = backStack.findIndex(entry => entry.page === "viewer");
    if (index !== -1) backStack.splice(index, 1);
    active = null;
    viewer.close();
  }

  function retirePages(sha256) {
    dismissPreview();
    invalidateGalleryReturn(get("query"));
    gallery?.recordsDeleted(sha256);
    if (!sha256 || active?.sha256 === sha256) retireViewer();
  }

  const { signal } = scope;
  const edits = createEdits({ call, notify, onMetadataSaved, suppressPreview, isEnabled: () => metadata, signal });
  function onMetadataSaved(result) {
    if (disposed) return;
    // A committed save whose detail refresh failed only returns { sha256 }.
    // Don't replace a known queue label with the short SHA in that case.
    const fresh = result?.noteRev && result;
    if (fresh) capture?.refreshTitle(fresh);
    return gallery.metadataChanged();
  }
  const focusQuery = () => { if (!disposed && page === "gallery") get("query").focus({ preventScroll: true }); };
  const deletion = createDeleteCoordinator({ call, paneId: paneKey(), canDelete, onDeleted, notify,
    fallbackFocus: focusQuery,
    onRecordDeleted: sha256 => capture?.deleteRecord(sha256),
    onBatchFinished(summary) {
      // The last receipt can precede its first open sample. Mark this list
      // refresh only; the queue still reconciles against the sampled host.
      const generation = summary.deleteGen ?? observedDeleteGen;
      if (disposed || (!summary.committed && generation === appliedDeleteGen)) return;
      appliedDeleteGen = generation;
      retirePages();
      if (!summary.open) focusQuery();
      if (summary.committed) syncConversation().catch(() => {});
    },
  });
  function onDeleted(sha256, receipt) {
    if (disposed || !receipt.deleteCommitted) return;
    const replacement = capture?.deleteRecord(sha256);
    retirePages(sha256);
    // Card DOM is gone; use the stable search field even if a second
    // generation invalidation overtakes the replacement list.
    if (page === "gallery") get("query").focus({ preventScroll: true });
    // A queued context replacement samples open itself. Without one,
    // advance the pane before its next selection or visibility check.
    if (!replacement) syncConversation().catch(() => {});
  }

  function observeHost(serial, data, { external, queued, forList, meta }) {
    if (disposed || serial <= resetThrough) return;
    const id = data?.conversationId;
    // Explicit null means a confirmed host without a conversation. A missing
    // or malformed identity is not a successful sample.
    if (id !== null && !(typeof id === "string" && id.trim())) {
      disablePrewarm(serial);
      if (external) {
        // A newer successful sample may already cover this late failure.
        // Otherwise invalidate without reopening the last known draft.
        if (serial > observed) hostUnconfirmed = true;
        rebindHost(serial);
      }
      if (data !== undefined) throw new Error(t("无效的对话身份"));
      return;
    }
    const current = id?.trim() ?? null;
    const uncertain = external && queued && serial < lastHostCheck;
    if (serial < observed) {
      // Late B is evidence of a switch, never a destination. An earlier
      // conservative reset may have preceded B's own draft and cursors.
      if (uncertain || current !== hostConversationId) rebindHost(serial);
      return;
    }
    if (hostUnconfirmed && serial !== issued) return;
    const recovering = hostUnconfirmed;
    hostUnconfirmed = false;
    observed = serial;
    showVersionNotice(data);
    const epoch = data.capabilities?.settings === true ? data.vaultEpoch : undefined;
    const bound = Number.isSafeInteger(epoch) && epoch > 0;
    const canPrewarm = aux && meta?.["agy-iris/prewarm"] === 1 && bound;
    if (serial >= prewarmSerial) {
      prewarmSerial = serial;
      if (!canPrewarm) disablePrewarm(serial);
    }
    if (hostConversationId !== undefined && vaultEpoch !== epoch) return reload();
    vaultEpoch = epoch;
    const enabled = canRename(meta) && bound;
    if (enabled !== aliases) {
      aliases = enabled;
      gallery?.setAliases(enabled);
    }
    const editable = bound && meta?.["agy-iris/governance"]?.metadata === 1;
    const deletable = bound && meta?.["agy-iris/governance"]?.delete === 1 && !!paneKey();
    if (canDelete !== deletable) {
      canDelete = deletable;
      deletion.setEnabled(canDelete);
      viewer?.setDelete(canDelete);
      gallery?.setDelete(canDelete);
    }
    const next = meta?.["agy-iris/delete-gen"];
    const generation = Number.isSafeInteger(next) && next >= 0 ? next : undefined;
    const deferRefresh = deletion.observeDeleteGen(generation);
    if (generation !== undefined) {
      observedDeleteGen = generation;
      appliedDeleteGen ??= generation;
      if (!deferRefresh && appliedDeleteGen !== generation) {
        appliedDeleteGen = generation;
        retirePages();
      }
    }
    health?.setCacheClear(bound && meta?.["agy-iris/governance"]?.cacheClear === 1);
    const historyClearable = bound && meta?.["agy-iris/governance"]?.historyClear === 1;
    health?.setHistoryClear(historyClearable);
    capture?.setHistoryClear(historyClearable);
    if (editable !== metadata) {
      metadata = editable;
      viewer?.setMetadata(editable);
      gallery?.setMetadata(editable);
    }
    if (canPrewarm && serial >= prewarmSerial) {
      prewarmControl ??= new AbortController();
      capture.setPrewarm(sendPrewarm, meta?.["agy-iris/prewarm-result"] === 1, meta?.["agy-iris/crop-gen"]);
    }
    const loading = settings.observe(data);
    if (hostConversationId === undefined) initialSettings = loading;
    // An interrupted consumption check may have detached the tray even
    // when the newly confirmed identity is the last known one.
    const sameHost = !recovering && !uncertain && current === hostConversationId && (!capture || capture.conversationId === current);
    const check = capture?.setDeleteGen(generation, sameHost);
    if (sameHost) return check;
    const first = hostConversationId === undefined;
    hostConversationId = current;
    // The failure already cleared both tabs. Let the navigation that retried
    // open finish its first page rather than resetting it back to CURRENT.
    if (first || (recovering && forList)) capture?.setConversation(current);
    else rebindHost(serial);
    return check;
  }

  function rebindHost(serial) {
    // Cover only samples up to the one that caused this reset. Neither the
    // latest issued request nor a later same-ID ACK proves a reset occurred.
    resetThrough = serial;
    deletion.cancel();
    hostEpoch++;
    // Rebinding the same ID must still retire outstanding pill/receipt tickets.
    if (hostUnconfirmed || capture?.conversationId === hostConversationId) capture?.setConversation(null);
    if (!hostUnconfirmed) capture?.setConversation(hostConversationId);
    invalidateGalleryReturn();
    gallery?.hostChanged();
    retireViewer();
  }

  function confirmBrowseHost() {
    // A later navigation may retry once. The reset caused by a failed open
    // runs while that open is pending; never recursively retry on failure.
    return hostUnconfirmed && !pendingOpens ? syncConversation("list") : confirmedHost();
  }

  async function confirmedHost() {
    let pending, result;
    do {
      pending = syncTail;
      result = await pending;
    } while (pending !== syncTail);
    if (result.status === "rejected") throw result.reason;
    if (hostUnconfirmed || hostConversationId === undefined) throw new Error(t("尚未确认当前对话"));
    return hostConversationId;
  }

  function syncConversation(source) {
    if (disposed) return Promise.resolve(null);
    // Every open contributes to confirmation. Only external notifications
    // fence draft edits and count as overlapping host changes; a send's own
    // preflight must not create a second host event.
    const serial = ++issued;
    const external = source === "external";
    if (external) {
      lastHostCheck = serial;
      pendingHostChecks++;
    }
    pendingOpens++;
    let check;
    const read = call("open", {}, undefined, (data, queued, meta) => {
      check = observeHost(serial, data, { external, queued, meta, forList: source === "list" });
    }).then(() => check).catch(err => {
      if (!disposed && serial > resetThrough) disablePrewarm(serial);
      throw err;
    }).finally(() => {
      pendingOpens--;
      if (external) pendingHostChecks--;
    });
    syncTail = Promise.allSettled([syncTail, read]).then(([, latest]) => latest);
    return confirmedHost();
  }
  const settings = createSettings({ aux, call, blocked: () => !!capture?.busy, reload, hostLocale: () => locale, notify,
    onDisplayChange: () => { refreshBindings(); gallery?.refreshDisplay?.(); },
    onBack: back, onHealth: () => navigate("health", { cache: true }), onChange: settingsChanged });
  function showGuide(onclose) {
    if (document.querySelector("dialog[open]")) return;
    const guide = el("dialog", "onboarding-dialog"), panel = el("div"), tips = el("ul");
    const header = el("header", "workspace-header"), title = msg("欢迎使用 IRIS Vault");
    const start = el("button", "btn primary", msg("开始使用"));
    const close = () => guide.close();
    guide.id = guide.className;
    bind(guide, "aria-label", title);
    header.append(el("h2", "", title), button("x", msg("关闭"), close));
    for (const text of [
      msg("点击辅栏上传区、拖入或按 Ctrl+V 粘贴截图，原像素无损入库。"),
      msg("在辅栏中点卡片左上角加入整图，或在详情中框选局部，按 1:1 发给模型。"),
      msg("切换文件夹与总览，慢单击或按 F2 重命名，右键打开菜单，框选批量操作。"),
    ]) tips.append(el("li", "", text));
    start.autofocus = true;
    start.onclick = close;
    panel.append(header, tips, start);
    guide.append(panel);
    guide.onkeydown = e => {
      if (e.key !== "Tab") return;
      e.preventDefault();
      const tabs = [...guide.querySelectorAll("button")].filter(b => !b.hidden && !b.disabled && b.offsetWidth);
      if (e.shiftKey) tabs.reverse();
      (tabs[tabs.indexOf(document.activeElement) + 1] || tabs[0])?.focus();
    };
    guide.onclick = e => { if (e.target === guide) close(); };
    guide.onclose = () => { guide.remove(); onclose?.(); };
    document.body.append(guide);
    guide.showModal();
  }
  get("replay-guide").onclick = () => showGuide();

  function renderTop() {
    const locked = disposed || booting || settings.pending;
    get("dismiss-update").disabled = locked;
    refresh.disabled = locked || refreshing || (page !== "gallery" && page !== "viewer");
    settingsToggle.hidden = !settings.enabled;
    settingsToggle.disabled = locked || !settings.enabled;
    healthToggle.hidden = aux;
    healthToggle.disabled = locked || aux;
    for (const [name, button] of [["settings", settingsToggle], ["health", healthToggle]]) {
      if (!booting && page === name) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
  }
  function settingsChanged() {
    if (disposed) return;
    if (!settings.enabled && !settings.pending) {
      if (page === "settings") return back();
      const index = backStack.findIndex(entry => entry.page === "settings");
      if (index !== -1) {
        backStack.splice(index, 1);
        settings.hide({ exit: true });
      }
    }
    renderTop();
  }
  function resetNavigation() {
    pageRevision++;
    backStack.length = 0;
    active = null;
    page = "gallery";
    booting = true;
    delete document.body.dataset.page;
    // No previous mount's CSS lock should outlive its scroll controller.
    document.body.classList.toggle("fixed", false);
    for (const id of ["capture", "gallery", "viewer", "health", "settings"]) get(id).hidden = true;
    get("boot").hidden = false;
    renderTop();
  }

  // Page frames keep only the return target. The owning components retain
  // their DOM, cursors, bitmap and drafts until a true exit or vault reset.
  function renderPage(previous, options = {}) {
    document.body.dataset.page = page;
    booting = false;
    get("boot").hidden = true;
    for (const id of ["viewer", "health", "settings"]) get(id).hidden = page !== id;
    renderTop();
    if (page === "gallery") {
      capture?.setHidden(false);
      if (options.folder) return gallery.openFolder(options.folder, previous);
      return gallery.setHidden(false, previous);
    }
    let result;
    if (page === "viewer") {
      if (!previous) {
        active = { sha256: options.sha256, region: options.region };
        return viewer.open(active.sha256, active.region);
      }
      viewer.resume();
      window.scrollTo(0, previous.scrollY);
    } else if (page === "health") result = health.show(options);
    else result = settings.show();
    const focus = previous?.focus;
    if (!options.cache && focus && focus.isConnected !== false) focus.focus({ preventScroll: true });
    return result;
  }
  function navigate(next, options = {}) {
    if (disposed || booting || settings.pending || page === next ||
        (next === "health" && !health) || (next === "settings" && !settings.enabled)) return;
    const index = backStack.findIndex(frame => frame.page === next);
    let previous, retired = [];
    if (index !== -1) {
      [previous, ...retired] = backStack.splice(index);
    } else {
      const frame = { page, focus: document.activeElement };
      if (page === "gallery") frame.position = gallery.saveScroll();
      if (page === "viewer") frame.scrollY = window.scrollY;
      backStack.push(frame);
    }
    pageRevision++;
    dismissPreview();
    for (const skipped of retired) {
      if (skipped.page === "viewer") {
        active = null;
        viewer.close();
      } else if (skipped.page === "settings") settings.hide({ exit: true });
    }
    if (page === "gallery") {
      capture?.setHidden(true);
      gallery.setHidden(true);
    } else if (page === "viewer") {
      if (previous) {
        active = null;
        viewer.close();
      } else viewer.suspend();
    } else if (page === "settings") settings.hide({ exit: !!previous });
    else health.hide();
    page = next;
    return renderPage(previous, options);
  }
  function back() {
    const target = backStack.at(-1);
    if (target) return navigate(target.page);
  }

  settingsToggle.onclick = () => navigate("settings");
  healthToggle.onclick = () => navigate("health");
  resetNavigation();
  const checkHost = event => {
    if (!syncTail || disposed) return;
    if (event?.type === "visibilitychange" && document.hidden) return capture?.checkConsumption();
    // Observe host switches even in the background (A → B → A). The monitor
    // itself never polls a hidden panel, even on an explicit host event.
    syncConversation("external").then(capture?.checkConsumption).catch(() => notify(msg("无法确认当前对话，请刷新重试")));
  };

  function keydown(event) {
    if (composing(event) || event.defaultPrevented || event.repeat || booting || page === "gallery" ||
        document.querySelector("dialog[open]")) return;
    if (event.key !== "Escape" && !(event.key === "ArrowLeft" && event.altKey && !event.ctrlKey && !event.metaKey)) return;
    event.preventDefault();
    if (settings.pending || (page === "viewer" && viewer.clearRegion())) return;
    return back();
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    hostEpoch++;
    document.removeEventListener("visibilitychange", checkHost);
    window.removeEventListener("focus", checkHost);
    document.removeEventListener("keydown", keydown);
    clearTimeout(toastTimer);
    get("toast").hidden = true;
    pointer?.destroy();
    edits.destroy();
    deletion.destroy();
    resetNavigation();
    scope.abort();
    dismissPreview();
    viewer?.close();
    capture?.destroy();
    health?.destroy();
    gallery?.destroy();
    settings.destroy();
    for (const dialog of document.querySelectorAll(".copy-dialog, .onboarding-dialog")) dialog.remove();
    for (const id of ["query", "project", "client", "tag", "noteStatus"]) get(id).value = "";
    get("filters").hidden = true;
    get("filter-toggle").setAttribute("aria-expanded", "false");
    get("gallery-scroll").scrollTop = 0;
    window.scrollTo?.(0, 0);
  }

  session = { dispose, checkHost, hostChanged: settings.hostChanged };
  ready().catch(error => { if (!disposed) connectionFailed(error); });
  async function ready() {
    if (aux) {
      capture = createCapture({
        root: get("capture"), call, loadImage, open, sendQueue: hostSendQueue,
        nextPrewarmRevision: () => ++prewarmRevision,
        updateModelContext: params => {
          if (disposed || scope.signal.aborted) throw Object.assign(new Error("VAULT_CHANGED"), { code: "VAULT_CHANGED" });
          return app.updateModelContext(params);
        },
        syncConversation, pendingHost: () => hostUnconfirmed || (pendingHostChecks ? confirmedHost() : null),
        refresh: () => !disposed && gallery?.refresh(), notify,
        onSelection() {
          settings.refresh();
          gallery?.refreshSelection();
          viewer?.refreshSelection();
        },
      });
    } else {
      health = createHealth({ root: get("health"), call, onBack: back });
    }
    // Register before the explorer so a visibility resume also fences old cursors.
    document.addEventListener("visibilitychange", checkHost);
    window.addEventListener("focus", checkHost);
    await syncConversation();
    if (initialSettings) await initialSettings;
    if (disposed) return;
    viewer = createViewer({
      root: view, aux, call, loadImage, copyPath, notify, selection: capture?.selection,
      queued: key => capture?.queueSnapshot().items.find(item => item.key === key),
      onBack: back,
      async onOpenFolder(target, signal) {
        const entry = active, origin = pageRevision, epoch = hostEpoch;
        const stale = () => disposed || signal.aborted || page !== "viewer" || !entry ||
          active !== entry || origin !== pageRevision || epoch !== hostEpoch;
        try { await confirmedHost(); }
        catch {
          if (!stale()) notify(msg("无法确认当前对话，请刷新重试"));
          return;
        }
        if (stale()) return;
        const current = aux && target.kind === "conversation" && hostConversationId != null &&
          target.conversationId === hostConversationId;
        return navigate("gallery", { folder: current ? { kind: "current" } : target });
      },
      fileView: detail => openFileView(app, detail),
      attach: capture?.attach, metadata, canDelete, deletion, onMetadataSaved,
    });

    async function open(sha256, region = null) {
      if (disposed || page !== "gallery" || booting) return;
      if (hostUnconfirmed) return notify(msg("无法确认当前对话，请刷新重试"));
      get("toast").hidden = true;
      const opening = navigate("viewer", { sha256, region });
      const revision = pageRevision;
      await opening;
      if (!disposed && pageRevision === revision && page === "viewer") view.scrollIntoView({ block: "start" });
    }
    let hasItems;
    gallery = createGallery({ aux, call, loadImage, open, notify, aliases, metadata, edits, canDelete, deletion, confirmedHost: confirmBrowseHost,
      onHasItems(has) { hasItems = has; capture?.setCompact?.(has); },
      hostUnconfirmed: () => hostUnconfirmed,
      hasConversation: () => !hostUnconfirmed && !!hostConversationId,
      selection: capture?.selection, toggleFull: capture?.toggleFull, setFull: capture?.setFull });
    pointer = createPointer({ gallery: gallery.pointer, capture, suppressPreview, signal });
    gallery.setGesture(pointer);
    document.addEventListener("keydown", keydown);
    refresh.onclick = async () => {
      if (disposed || refresh.disabled) return;
      const entry = active, epoch = hostEpoch, revision = gallery.revision, origin = pageRevision;
      const stale = () => disposed || origin !== pageRevision || active !== entry || epoch !== hostEpoch || revision !== gallery.revision;
      refreshing = refresh.disabled = true;
      try {
        await syncConversation();
        if (stale()) return;
        if (capture) {
          await capture.checkConsumption();
          if (stale()) return;
        }
        if (entry && !view.hidden) await viewer.open(entry.sha256, entry.region);
        if (!stale()) await gallery.refresh(true);
      } catch { if (!stale()) notify(msg("刷新失败，请稍后重试")); }
      finally { refreshing = false; if (!disposed) renderTop(); }
    };
    renderPage();
    setText(get("status"), msg(aux ? key("对话辅栏") : key("本地资料库")));
    if (postNotice) notify(postNotice);
    const initial = gallery.refresh(), revision = gallery.revision;
    await initial;
    if (!firstListEmpty || hasItems !== false || settings.onboardingDismissed !== false) return;
    // An empty conversation in the aux pane need not mean an empty vault.
    if (aux && (await call("list", { scope: "all", view: "images", limit: 1 }).catch(() => null))?.total !== 0) return;
    if (!disposed && page === "gallery" && revision === gallery.revision) showGuide(settings.dismissOnboarding);
  }
}
start().catch(connectionFailed);
