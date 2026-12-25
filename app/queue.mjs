import { button, el, icon } from "./ui.mjs";
import { queuePreview } from "./queue-preview.mjs";
import { bindPreview, dismissPreview } from "./hover-preview.mjs";
import { bind, msg, setText } from "./i18n.mjs";
import { pillLabel } from "./pills.mjs";

// The strip and dialog share a single small URL per live instance. The
// gallery and viewer may release their own URLs independently at any time.
export function createQueue({ root, loadImage, remove, open }) {
  const entries = new Map();
  const rail = el("div", "queue-rail");
  const left = button("chevron-left", msg("向左滚动待发送图片"), () => scroll(-1));
  const right = button("chevron-right", msg("向右滚动待发送图片"), () => scroll(1));
  left.className = "queue-arrow queue-left";
  right.className = "queue-arrow queue-right";
  left.hidden = right.hidden = true;
  root.append(rail, left, right);
  let revealLast = false, dialog, grid;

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
    main.append(cover, el("bdi", "queue-name", item.title));
    img.onload = bindPreview(main, item, item.title, () => img.complete && { img, located: entry.located });
    const label = () => pillLabel(item, item.number);
    const drop = button("x", msg("移除 {0}", label), () => remove(item.key));
    drop.className = "queue-remove";
    tile.append(main, drop);
    parent.append(tile);
    function refresh() {
      if (order.textContent !== String(entry.index)) {
        order.textContent = String(entry.index);
        bind(main, "aria-label", msg("查看详情 · {0} · {1}", entry.index, label));
      }
      if (entry.url && img.hidden) img.src = entry.url;
      img.hidden = !entry.url;
      placeholder.hidden = Boolean(entry.url);
      if (entry.failed) setText(placeholder, msg("暂无预览"));
    }
    img.hidden = true;
    refresh();
    return { tile, main, refresh };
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
      if (entry.index === i + 1) return;
      entry.index = i + 1;
      entry.compact.refresh();
      entry.expanded?.refresh();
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
  return { render, expand, close, destroy };
}
