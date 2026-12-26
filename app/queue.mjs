import { button, el, icon } from "./ui.mjs";
import { queuePreview } from "./queue-preview.mjs";
import { bindPreview, dismissPreview } from "./hover-preview.mjs";
import { bind, msg, setText } from "./i18n.mjs";
import { formatPillLabel, formatPlaceholder, formatQueueName } from "./pills.mjs";

const warmLabels = {
  warming: msg("预热中"), ready: msg("就绪"), cold: msg("冷回退"), direct: msg("直读"),
};
const focus = node => node.focus({ preventScroll: true });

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
  let revealLast = false, dialog, grid, warmPaused = false, ids = new Set();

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
    tile.dataset.instanceId = String(item.instanceId);
    tile.dataset.sha256 = item.sha256;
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
      if ((state !== "cold" || warmPaused) && document.activeElement === retry) focus(main);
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

  function refreshWarm({ compact, expanded }) {
    compact.refreshWarm();
    expanded?.refreshWarm();
  }
  function refresh({ compact, expanded }, renamed) {
    compact.refresh(renamed);
    expanded?.refresh(renamed);
  }
  // Keep only the current presentation on the live entry so a dialog
  // opened after delivery starts with the same state as the strip.
  function setWarm(instanceId, state) {
    const entry = entries.get(instanceId);
    if (state !== "skip" && !Object.hasOwn(warmLabels, state)) state = undefined;
    if (!entry || entry.warm === state) return;
    entry.warm = state;
    refreshWarm(entry);
  }

  function setWarmPaused(paused) {
    const next = Boolean(paused);
    if (warmPaused === next) return;
    warmPaused = next;
    entries.forEach(refreshWarm);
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
      for (const id of ids) {
        const entry = entries.get(id);
        entry.expanded = card(entry, grid);
      }
    }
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
    if (grid) entry.expanded = card(entry, grid);
    revealLast = true;
    queuePreview(item, preview, loadImage, controller.signal).then(({ blob, located }) => {
      if (controller.signal.aborted) return;
      entry.located = located;
      entry.url = URL.createObjectURL(blob);
      refresh(entry);
    }).catch(() => {
      if (controller.signal.aborted) return;
      entry.failed = true;
      refresh(entry);
    });
  }
  // Leave a longest increasing subsequence of destination indices in place.
  // With at most eight cards we can keep each candidate path in full.
  function align(parent, view) {
    const tiles = Array.from(ids, id => entries.get(id)[view].tile);
    const paths = [[]];
    for (const tile of parent.children) {
      const i = tiles.indexOf(tile);
      if (i < 0) continue;
      let n = paths.length - 1;
      while (n && paths[n].at(-1) > i) n--;
      paths[n + 1] = [...paths[n], i];
    }
    for (let i = tiles.length; i--;) {
      if (!paths.at(-1).includes(i)) parent.insertBefore(tiles[i], tiles[i + 1] ?? null);
    }
  }
  function render(items) {
    ids = new Set(items.map(item => item.instanceId));
    const focused = globalThis.document?.activeElement;
    let focusIndex;
    for (const [id, entry] of entries) {
      if (ids.has(id)) continue;
      const visible = dialog?.open ? entry.expanded : entry.compact;
      dismissPreview(visible.main);
      if (focused && visible.tile.contains(focused)) focusIndex = entry.index - 1;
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
    items.forEach((item, i) => {
      const entry = entries.get(item.instanceId);
      if (!entry) return add(item, i + 1);
      const renamed = entry.item.title !== item.title || entry.item.nameKind !== item.nameKind;
      if (!renamed && entry.index === i + 1) return;
      entry.item.title = item.title;
      entry.item.nameKind = item.nameKind;
      entry.index = i + 1;
      refresh(entry, renamed);
    });
    align(rail, "compact");
    if (grid) align(grid, "expanded");
    if (focusIndex == null && focused && focused !== document.activeElement) focus(focused);
    if (focusIndex != null && items.length) {
      const entry = entries.get(items[Math.min(focusIndex, items.length - 1)].instanceId);
      focus((dialog?.open ? entry.expanded : entry.compact).main);
    }
    edges();
  }
  function destroy() {
    observer.disconnect();
    render([]);
    dialog?.remove();
    root.replaceChildren();
  }
  return { render, setWarm, setWarmPaused, expand, close, destroy, rail,
    getDialogGrid: () => grid, isDialogOpen: () => Boolean(dialog?.open), cardOrder: () => [...ids] };
}
