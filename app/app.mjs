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
let hostConversationId, syncTail = Promise.resolve();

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

async function syncConversation() {
  // Re-read host-injected identity, never infer it from a card or a previous
  // tool result. Serialize checks so a delayed earlier open cannot win.
  const task = syncTail.catch(() => {}).then(async () => {
    if (disposed) return null;
    const { conversationId } = await call("open");
    const current = typeof conversationId === "string" ? conversationId.trim() || null : null;
    if (disposed) return null;
    // Also rebind after an interrupted consumption check invalidated its
    // tickets while the host still reports the last known identity.
    if (hostConversationId !== current || capture?.conversationId !== current) {
      const changed = hostConversationId !== undefined;
      hostConversationId = current;
      capture?.setConversation(current);
      if (changed) {
        viewer?.close();
        gallery?.hostChanged();
      }
    }
    return current;
  });
  syncTail = task;
  // A focus/host notification may have requested another check during the
  // previous open. Observe every switch, but authorize only with the latest ID.
  let latest = task, id = await latest;
  while (latest !== syncTail) {
    latest = syncTail;
    id = await latest;
  }
  return id;
}

async function start() {
  const contextChanged = event => {
    if (!capture || disposed) return;
    if (event?.type === "visibilitychange" && document.hidden) return capture.checkConsumption();
    // Observe host switches even in the background (A → B → A). The monitor
    // itself never polls a hidden panel, even on an explicit host event.
    syncConversation().catch(() => notify("无法确认当前对话，请刷新重试")).then(capture.checkConsumption);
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
    await syncConversation();
    capture.setHidden(false);
    document.addEventListener("visibilitychange", contextChanged);
    window.addEventListener("focus", contextChanged);
  } else {
    const toggle = get("health-toggle");
    toggle.hidden = false;
    health = createHealth({ root: get("health"), toggle, call, notify });
  }

  viewer = createViewer({
    root: view, aux, call, loadImage, copyPath, notify, selection: capture?.selection,
    fileView: detail => openFileView(app, detail),
    attach: capture?.attach,
  });

  async function open(sha256, region = null) {
    get("toast").hidden = true;
    active = { sha256, region, focus: document.activeElement, scroll: window.scrollY };
    capture?.setHidden(true);
    gallery.setHidden(true);
    await viewer.open(sha256, region);
    if (active?.sha256 === sha256 && !view.hidden) view.scrollIntoView({ block: "start" });
  }
  gallery = createGallery({ aux, call, loadImage, open, notify, hasHost: () => !!hostConversationId,
    selection: capture?.selection, toggleFull: capture?.toggleFull });
  const observer = new MutationObserver(() => {
    if (!view.hidden || !active) return;
    const previous = active;
    active = null;
    gallery.setHidden(false);
    capture?.setHidden(false);
    window.scrollTo(0, previous.scroll);
    previous.focus?.focus({ preventScroll: true });
  });
  observer.observe(view, { attributes: true, attributeFilter: ["hidden"] });

  document.addEventListener("keydown", event => {
    if (event.isComposing || event.defaultPrevented || document.querySelector("dialog[open]")) return;
    if (event.key === "Escape" && !view.hidden) viewer.close();
  });
  refresh.onclick = async () => {
    refresh.disabled = true;
    try {
      if (aux) {
        await syncConversation();
        await capture.checkConsumption();
      }
      if (active && !view.hidden) await viewer.open(active.sha256, active.region);
      await gallery.refresh(true);
    } catch { notify("刷新失败，请稍后重试"); }
    finally { refresh.disabled = false; }
  };
  window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    disposed = true;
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
