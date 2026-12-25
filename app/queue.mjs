import { button, el, icon } from "./ui.mjs";
import { queuePreview } from "./queue-preview.mjs";
import { bindPreview, dismissPreview } from "./hover-preview.mjs";
import { bind, msg, setText } from "./i18n.mjs";
import { formatPillLabel, formatPlaceholder, formatQueueName } from "./pills.mjs";

const warmLabels = {
  warming: msg("预热中"), ready: msg("就绪"), cold: msg("冷回退"), direct: msg("直读"),
};

// The strip and dialog share a single small URL per live instance. The
// gallery and viewer may release their own URLs independently at any time.
export function createQueue({ root, loadImage, remove, open, retryWarm }) {
  const entries = new Map();
  const rail = el("div", "queue-rail");
  const left = button("chevron-left", msg("向左滚动待发送图片"), () => scroll(-1));
  const right = button("chevron-right", msg("向右滚动待发送图片"), () => scroll(1));
  left.className = "queue-arrow queue-left";
  right.className = "queue-arrow queue-right";
  left.hidden = right.hidden = true;
  root.append(rail, left, right);
  let revealLast = false, dialog, grid, warmPaused = false;

  function edges() {
    if (!rail.clientWidth) return;
    if (revealLast) {
      rail.scrollLeft = rail.scrollWidth;
      revealLast = false;
    }
    left.hidden = rail.scrollLeft < 1;
    right.hidden = rail.scrollLeft + rail.clientWidth >= rail.scrollWidth - 1;
  }
  function scroll(direction) {
    dismissPreview();
    rail.scrollLeft += direction * Math.max(120, rail.clientWidth - 36);
    edges();
  }
  // Never use scrollIntoView here: that can also move the gallery viewport.
  rail.onscroll = edges;
  const observer = new ResizeObserver(edges);
  observer.observe(rail);

  function card(entry, parent) {
    const { item } = entry;
    const tile = el("div", "queue-card");
    const main = el("button", "queue-open");
    main.type = "button";
    main.onclick = () => {
      close();
      return open(item.sha256, item.region);
    };
    const cover = el("span", "queue-cover");
    const img = el("img");
    img.alt = "";
    img.draggable = false;
    const placeholder = el("span", "queue-placeholder");
    placeholder.append(icon("image", 22));
    const order = el("span", "queue-order");
    cover.append(placeholder, img, order);
    if (item.region) cover.append(el("span", "queue-region", msg("区域 {0}", item.number)));
    const badge = el("span", "queue-warm");
    cover.append(badge);
    const name = el("bdi", "queue-name");
    main.append(cover, name);
    img.onload = bindPreview(main, item, () => formatPlaceholder(item), () => img.complete && {
      img, located: entry.located,
      originalName: item.nameKind === "clipboard" || item.nameKind === "screenshot" ? item.title : null,
    });
    const label = () => formatPillLabel(item);
    const removeLabel = msg("移除 {0}", label);
    const drop = button("x", removeLabel, () => remove(item.key));
    drop.className = "queue-remove";
    const retry = el("button", "queue-retry-warm", msg("冷回退 ↻"));
    retry.type = "button";
    const retryLabel = msg("重试预热");
    bind(retry, "title", retryLabel);
    bind(retry, "aria-label", retryLabel);
    retry.onclick = () => {
      if (!warmPaused && entry.warm === "cold" && entries.get(item.instanceId) === entry) return retryWarm?.(item.instanceId);
    };
    tile.append(main, drop, retry);
    parent.append(tile);
    function refreshWarm() {
      const state = entry.warm;
      const text = warmLabels[state];
      badge.hidden = !text || state === "cold";
      badge.setAttribute("data-state", state ?? "");
      setText(badge, text ?? "");
      const hint = state === "skip" && item.pixelOpsSupported === false ? msg("此图片不支持预热") : "";
      bind(main, "title", hint);
      bind(main, "aria-description", text ?? hint);
      if ((state !== "cold" || warmPaused) && document.activeElement === retry) main.focus({ preventScroll: true });
      retry.hidden = state !== "cold";
      retry.disabled = warmPaused;
    }
    function refresh(renamed = false) {
      if (renamed) {
        dismissPreview(main);
        setText(name, () => formatQueueName(item));
        bind(drop, "title", removeLabel);
        bind(drop, "aria-label", removeLabel);
      }
      if (renamed || order.textContent !== String(entry.index)) {
        order.textContent = String(entry.index);
        bind(main, "aria-label", msg("查看详情 · {0} · {1}", entry.index, label));
      }
      if (entry.url && img.hidden) img.src = entry.url;
      img.hidden = !entry.url;
      placeholder.hidden = Boolean(entry.url);
      if (entry.failed) setText(placeholder, msg("暂无预览"));
    }
    img.hidden = true;
    refresh(true);
    refreshWarm();
    return { tile, main, refresh, refreshWarm };
  }

  // Keep only the current presentation on the live entry so a dialog
  // opened after delivery starts with the same state as the strip.
  function setWarm(instanceId, state) {
    const entry = entries.get(instanceId);
    if (state !== "skip" && !Object.hasOwn(warmLabels, state)) state = undefined;
    if (!entry || entry.warm === state) return;
    entry.warm = state;
    entry.compact.refreshWarm();
    entry.expanded?.refreshWarm();
  }

  function setWarmPaused(paused) {
    const next = Boolean(paused);
    if (warmPaused === next) return;
    warmPaused = next;
    for (const entry of entries.values()) {
      entry.compact.refreshWarm();
      entry.expanded?.refreshWarm();
    }
  }

  function expand() {
    if (!entries.size || dialog?.open) return;
    dismissPreview();
    if (!dialog) {
      dialog = el("dialog", "queue-dialog");
      bind(dialog, "aria-label", msg("待发送图片"));
      const heading = el("div", "queue-heading");
      heading.append(el("strong", "", msg("待发送图片")), button("x", msg("关闭"), close));
      grid = el("div", "queue-grid");
      dialog.append(heading, grid);
      document.body.append(dialog);
      dialog.onclose = () => dismissPreview();
      dialog.onclick = event => {
        if (event.target !== dialog) return;
        const rect = dialog.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right ||
            event.clientY < rect.top || event.clientY > rect.bottom) close();
      };
    }
    for (const entry of entries.values()) entry.expanded ??= card(entry, grid);
    dialog.showModal();
  }
  function close() {
    dismissPreview();
    if (dialog?.open) dialog.close();
  }

  function add({ preview, ...item }, index) {
    const controller = new AbortController();
    const entry = { item, index, controller };
    entries.set(item.instanceId, entry);
    entry.compact = card(entry, rail);
    if (dialog?.open) entry.expanded = card(entry, grid);
    revealLast = true;
    queuePreview(item, preview, loadImage, controller.signal).then(({ blob, located }) => {
      if (controller.signal.aborted) return;
      entry.located = located;
      entry.url = URL.createObjectURL(blob);
      entry.compact.refresh();
      entry.expanded?.refresh();
    }).catch(() => {
      if (controller.signal.aborted) return;
      entry.failed = true;
      entry.compact.refresh();
      entry.expanded?.refresh();
    });
  }
  function render(items) {
    const ids = new Set(items.map(item => item.instanceId));
    let focusIndex;
    for (const [id, entry] of entries) {
      if (ids.has(id)) continue;
      const visible = dialog?.open ? entry.expanded : entry.compact;
      dismissPreview(visible.main);
      if (document.activeElement && visible.tile.contains(document.activeElement)) focusIndex = entry.index - 1;
      entry.controller.abort();
      entry.compact.tile.remove();
      entry.expanded?.tile.remove();
      if (entry.url) URL.revokeObjectURL(entry.url);
      entries.delete(id);
    }
    if (!entries.size) {
      if (dialog?.open) close();
      revealLast = false;
      focusIndex = undefined;
    }
    // PillSet is append-only except for removals. Never detach surviving
    // nodes on a host ACK, poll, upload progress event or renumbering.
    items.forEach((item, i) => {
      const entry = entries.get(item.instanceId);
      if (!entry) return add(item, i + 1);
      const renamed = entry.item.title !== item.title || entry.item.nameKind !== item.nameKind;
      if (!renamed && entry.index === i + 1) return;
      entry.item.title = item.title;
      entry.item.nameKind = item.nameKind;
      entry.index = i + 1;
      entry.compact.refresh(renamed);
      entry.expanded?.refresh(renamed);
    });
    if (focusIndex != null && items.length) {
      const entry = entries.get(items[Math.min(focusIndex, items.length - 1)].instanceId);
      (dialog?.open ? entry.expanded : entry.compact).main.focus({ preventScroll: true });
    }
    edges();
  }
  function destroy() {
    observer.disconnect();
    render([]);
    dialog?.remove();
    root.replaceChildren();
  }
  return { render, setWarm, setWarmPaused, expand, close, destroy };
}
