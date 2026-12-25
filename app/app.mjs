import { errorLabel, msg, resolveLocale, setLocale, setText, t, translateTemplate } from "./i18n.mjs";
import { createSettings, versionNotice } from "./settings.mjs";
import { dismissPreview } from "./hover-preview.mjs";
import { App } from "@modelcontextprotocol/ext-apps";
import { applyTheme, canRename, createCaller, openFileView, readImage } from "./bridge.mjs";
import { createCapture } from "./capture.mjs";
import { createGallery } from "./gallery.mjs";
import { createHealth } from "./health.mjs";
import { createViewer } from "./viewer.mjs";
import { el, icon } from "./ui.mjs";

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
  let vaultEpoch, observer, initialSettings, aliases = false, metadata = false, canDelete = false, deleteGen;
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
      if (name === "manage" && args.action === "confirmDelete") scope.signal.throwIfAborted();
      else abort.throwIfAborted();
      return data;
    } catch (err) {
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
  let toastTimer, capture, gallery, viewer, health, active, disposed = false;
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

  async function copyPath(path, conversation = false) {
    if (disposed) return;
    try {
      await navigator.clipboard.writeText(path);
      notify(msg(conversation ? "会话 ID 已复制" : "原图路径已复制"));
    } catch {
      if (disposed) return;
      // Clipboard permission may be unavailable inside sandboxed host frames.
      const prompt = el("dialog", "copy-dialog");
      const label = el("label", "", msg(conversation ? "请按 Ctrl+C 复制会话 ID" : "请按 Ctrl+C 复制原图路径"));
      const input = el("textarea");
      input.readOnly = true;
      input.value = path;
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

  function retirePages(sha256) {
    dismissPreview();
    gallery?.recordsDeleted(sha256);
    if (active && (!sha256 || active.sha256 === sha256)) {
      active = null;
      viewer.close();
      capture?.setHidden(false);
      gallery.setHidden(false);
    }
  }

  function onDeleted(sha256) {
    if (disposed) return;
    const replacement = capture?.deleteRecord(sha256);
    retirePages(sha256);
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
    canDelete = bound && meta?.["agy-iris/governance"]?.delete === 1;
    viewer?.setDelete(canDelete);
    const next = meta?.["agy-iris/delete-gen"];
    const generation = Number.isSafeInteger(next) && next >= 0 ? next : undefined;
    if (generation !== undefined && deleteGen !== generation) {
      const initial = deleteGen === undefined;
      deleteGen = generation;
      if (!initial) retirePages();
    }
    health?.setCacheClear(bound && meta?.["agy-iris/governance"]?.cacheClear === 1);
    if (editable !== metadata) {
      metadata = editable;
      viewer?.setMetadata(editable);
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
    hostEpoch++;
    // Rebinding the same ID must still retire outstanding pill/receipt tickets.
    if (hostUnconfirmed || capture?.conversationId === hostConversationId) capture?.setConversation(null);
    if (!hostUnconfirmed) capture?.setConversation(hostConversationId);
    // Invalidate the return target before close queues its mutation.
    if (active) {
      active = null;
      viewer.close();
      capture?.setHidden(false);
    }
    gallery?.hostChanged();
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
  const settings = createSettings({ call, blocked: () => !!capture?.busy, reload, hostLocale: () => locale, notify });
  const checkHost = event => {
    if (!syncTail || disposed) return;
    if (event?.type === "visibilitychange" && document.hidden) return capture?.checkConsumption();
    // Observe host switches even in the background (A → B → A). The monitor
    // itself never polls a hidden panel, even on an explicit host event.
    syncConversation("external").then(capture?.checkConsumption).catch(() => notify(msg("无法确认当前对话，请刷新重试")));
  };

  function keydown(event) {
    if (event.isComposing || event.defaultPrevented || document.querySelector("dialog[open]")) return;
    if (event.key === "Escape" && !view.hidden) viewer.close();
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
    refresh.disabled = true;
    const healthToggle = get("health-toggle");
    if (healthToggle) healthToggle.disabled = true;
    observer?.disconnect();
    active = null;
    scope.abort();
    dismissPreview();
    viewer?.close();
    capture?.destroy();
    health?.destroy();
    gallery?.destroy();
    settings.destroy();
    for (const dialog of document.querySelectorAll(".copy-dialog")) dialog.remove();
    get("capture").hidden = get("gallery").hidden = true;
    get("boot").hidden = false;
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
      const toggle = get("health-toggle");
      toggle.hidden = false;
      toggle.disabled = true;
      health = createHealth({ root: get("health"), toggle, call, notify });
    }
    // Register before the explorer so a visibility resume also fences old cursors.
    document.addEventListener("visibilitychange", checkHost);
    window.addEventListener("focus", checkHost);
    await syncConversation();
    if (initialSettings) await initialSettings;
    if (disposed) return;
    capture?.setHidden(false);

    viewer = createViewer({
      root: view, aux, call, loadImage, copyPath, notify, selection: capture?.selection,
      fileView: detail => openFileView(app, detail),
      attach: capture?.attach, metadata, canDelete, paneId: paneKey(), onDeleted,
      onMetadataSaved(detail) {
        if (disposed) return;
        if (active) active.position = { scrollTop: 0 };
        gallery.metadataChanged();
        if (detail.image) capture?.refreshTitle(detail);
      },
    });

    async function open(sha256, region = null) {
      if (disposed) return;
      if (hostUnconfirmed) return notify(msg("无法确认当前对话，请刷新重试"));
      get("toast").hidden = true;
      const entry = active = { sha256, region, focus: document.activeElement, position: gallery.saveScroll() };
      capture?.setHidden(true);
      gallery.setHidden(true);
      await viewer.open(sha256, region);
      if (active === entry && !view.hidden) view.scrollIntoView({ block: "start" });
    }
    gallery = createGallery({ aux, call, loadImage, open, notify, aliases, confirmedHost: confirmBrowseHost,
      hostUnconfirmed: () => hostUnconfirmed,
      hasConversation: () => !hostUnconfirmed && !!hostConversationId,
      selection: capture?.selection, toggleFull: capture?.toggleFull });
    observer = new MutationObserver(() => {
      if (!view.hidden || !active) return;
      const previous = active;
      active = null;
      capture?.setHidden(false);
      gallery.setHidden(false, previous);
    });
    observer.observe(view, { attributes: true, attributeFilter: ["hidden"] });

    document.addEventListener("keydown", keydown);
    refresh.onclick = async () => {
      const entry = active, epoch = hostEpoch, revision = gallery.revision;
      const stale = () => disposed || active !== entry || epoch !== hostEpoch || revision !== gallery.revision;
      refresh.disabled = true;
      try {
        await syncConversation();
        if (stale()) return;
        if (capture) {
          await capture.checkConsumption();
          if (stale()) return;
        }
        if (entry && !view.hidden) await viewer.open(entry.sha256, entry.region);
        if (!stale()) await gallery.refresh(true);
      } catch { notify(msg("刷新失败，请稍后重试")); }
      finally { if (!disposed) refresh.disabled = false; }
    };
    get("boot").hidden = true;
    setText(get("status"), msg(aux ? "对话辅栏" : "本地资料库"));
    refresh.disabled = false;
    if (!aux) get("health-toggle").disabled = false;
    if (postNotice) notify(postNotice);
    await gallery.refresh();
  }
}
start().catch(connectionFailed);
