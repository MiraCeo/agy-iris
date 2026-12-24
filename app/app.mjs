import { App } from "@modelcontextprotocol/ext-apps";
import { applyTheme, createCaller, openFileView, readImage } from "./bridge.mjs";
import { createCapture } from "./capture.mjs";
import { createGallery } from "./gallery.mjs";
import { createHealth } from "./health.mjs";
import { createViewer } from "./viewer.mjs";
import { el, icon } from "./ui.mjs";

const app = new App({ name: "IRIS Vault", version: IRIS_APP_VERSION }, {}, { autoResize: false, webMcpBridge: false });
const get = name => document.getElementById(name);
const call = createCaller(app);
const loadImage = (args, signal) => readImage(call, args, signal);
const view = get("viewer"), refresh = get("refresh");
let toastTimer, capture, gallery, viewer, health, active, disposed = false;
// This value is owned exclusively by iris_app_open. Explorer nodes never
// participate in queue selection, delivery preflight or consumption checks.
let hostConversationId, hostEpoch = 0, issued = 0, observed = 0, syncTail;

function notify(text) {
  const toast = get("toast");
  toast.textContent = text;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 3500);
}

async function copyPath(path) {
  try {
    await navigator.clipboard.writeText(path);
    notify("原图路径已复制");
  } catch {
    // Clipboard permission may be unavailable inside sandboxed host frames.
    const prompt = el("dialog", "copy-dialog");
    const label = el("label", "", "请按 Ctrl+C 复制原图路径");
    const input = el("textarea");
    input.readOnly = true;
    input.value = path;
    label.append(input);
    const close = el("button", "btn", "关闭");
    close.onclick = () => prompt.close();
    prompt.onclose = () => prompt.remove();
    prompt.append(label, close);
    document.body.append(prompt);
    prompt.showModal();
    input.select();
  }
}

function observeHost(request, epoch, { conversationId }) {
  if (disposed) return;
  const current = typeof conversationId === "string" ? conversationId.trim() || null : null;
  const first = hostConversationId === undefined;
  if (request < observed) {
    // B arrived after the newer A. It still proves an intervening switch
    // unless we already invalidated that generation. Never adopt stale B.
    if (epoch !== hostEpoch || current === hostConversationId) return;
    capture?.setConversation(null);
  } else {
    observed = request;
    // An interrupted consumption check may have detached the tray even
    // when the newly confirmed identity is the last known one.
    if (current === hostConversationId && (!capture || capture.conversationId === current)) return;
    hostConversationId = current;
  }
  capture?.setConversation(hostConversationId);
  if (first) return;
  hostEpoch++;
  // Invalidate the return target before close queues its mutation.
  if (active) {
    active = null;
    viewer.close();
    capture?.setHidden(false);
  }
  gallery?.hostChanged();
}

async function confirmedHost() {
  let pending, result;
  do {
    pending = syncTail;
    result = await pending;
  } while (pending !== syncTail);
  if (result.status === "rejected") throw result.reason;
  return hostConversationId;
}

function syncConversation() {
  if (disposed) return Promise.resolve(null);
  // Sample on every notification, not after the last round trip. Only
  // authorization and snapshot reuse wait for all overlapping samples.
  const request = ++issued, epoch = hostEpoch;
  const read = call("open").then(data => observeHost(request, epoch, data));
  syncTail = Promise.allSettled([syncTail, read]).then(([, latest]) => latest);
  return confirmedHost();
}

async function start() {
  const contextChanged = event => {
    if (!syncTail || disposed) return;
    if (event?.type === "visibilitychange" && document.hidden) return capture?.checkConsumption();
    // Observe host switches even in the background (A → B → A). The monitor
    // itself never polls a hidden panel, even on an explicit host event.
    syncConversation().then(capture?.checkConsumption).catch(() => notify("无法确认当前对话，请刷新重试"));
  };
  app.onhostcontextchanged = ctx => {
    applyTheme(ctx);
    contextChanged();
  };
  app.ontoolresult = contextChanged;
  await app.connect();
  applyTheme(app.getHostContext());
  const aux = Boolean(app.getHostCapabilities()?.updateModelContext);
  document.body.dataset.surface = aux ? "aux_pane" : "global";
  for (const n of document.querySelectorAll("[data-icon]")) n.prepend(icon(n.dataset.icon, 17));

  if (aux) {
    capture = createCapture({
      root: get("capture"), call, loadImage, open, updateModelContext: params => app.updateModelContext(params),
      syncConversation, refresh: () => gallery.refresh(), notify,
      onSelection() {
        gallery?.refreshSelection();
        viewer?.refreshSelection();
      },
    });
  } else {
    const toggle = get("health-toggle");
    toggle.hidden = false;
    health = createHealth({ root: get("health"), toggle, call, notify });
  }
  // Register before the explorer so a visibility resume also fences old cursors.
  document.addEventListener("visibilitychange", contextChanged);
  window.addEventListener("focus", contextChanged);
  await syncConversation();
  capture?.setHidden(false);

  viewer = createViewer({
    root: view, aux, call, loadImage, copyPath, notify, selection: capture?.selection,
    fileView: detail => openFileView(app, detail),
    attach: capture?.attach,
  });

  async function open(sha256, region = null) {
    get("toast").hidden = true;
    const entry = active = { sha256, region, focus: document.activeElement, position: gallery.saveScroll() };
    capture?.setHidden(true);
    gallery.setHidden(true);
    await viewer.open(sha256, region);
    if (active === entry && !view.hidden) view.scrollIntoView({ block: "start" });
  }
  gallery = createGallery({ aux, call, loadImage, open, notify, confirmedHost,
    selection: capture?.selection, toggleFull: capture?.toggleFull });
  const observer = new MutationObserver(() => {
    if (!view.hidden || !active) return;
    const previous = active;
    active = null;
    capture?.setHidden(false);
    gallery.setHidden(false, previous);
  });
  observer.observe(view, { attributes: true, attributeFilter: ["hidden"] });

  document.addEventListener("keydown", event => {
    if (event.isComposing || event.defaultPrevented || document.querySelector("dialog[open]")) return;
    if (event.key === "Escape" && !view.hidden) viewer.close();
  });
  refresh.onclick = async () => {
    const entry = active, epoch = hostEpoch;
    const stale = () => disposed || active !== entry || epoch !== hostEpoch;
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
    } catch { notify("刷新失败，请稍后重试"); }
    finally { refresh.disabled = false; }
  };
  window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    disposed = true;
    document.removeEventListener("visibilitychange", contextChanged);
    window.removeEventListener("focus", contextChanged);
    clearTimeout(toastTimer);
    observer.disconnect();
    capture?.destroy();
    health?.destroy();
    gallery.destroy();
    viewer.close();
  });
  get("boot").hidden = true;
  get("status").textContent = aux ? "对话辅栏" : "本地资料库";
  refresh.disabled = false;
  await gallery.refresh();
}

start().catch(() => {
  get("status").textContent = "连接失败";
  const retry = el("button", "btn", "重新连接");
  retry.onclick = () => location.reload();
  get("boot").replaceChildren(el("strong", "", "无法连接 IRIS Vault"),
    el("span", "", "请在支持 MCP Apps 的宿主中重新打开。"), retry);
});
