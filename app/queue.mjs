import { button, el, icon } from "./ui.mjs";
import { queuePreview } from "./queue-preview.mjs";

// The strip and dialog share a single small URL per live instance. The
// gallery and viewer may release their own URLs independently at any time.
export function createQueue({ root, loadImage, remove, open }) {
  const entries = new Map();
  const listeners = new AbortController();
  const { signal } = listeners;
  const rail = el("div", "queue-rail");
  const left = button("chevron-left", "向左滚动待发送图片", () => scroll(-1));
  const right = button("chevron-right", "向右滚动待发送图片", () => scroll(1));
  left.className = "queue-arrow queue-left";
  right.className = "queue-arrow queue-right";
  left.hidden = right.hidden = true;
  root.append(rail, left, right);
  let revealLast = false, hover, dialog, grid;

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
    dismiss();
    rail.scrollLeft += direction * Math.max(120, rail.clientWidth - 36);
    edges();
  }
  // Never use scrollIntoView here: that can also move the gallery viewport.
  rail.onscroll = edges;
  const observer = new ResizeObserver(edges);
  observer.observe(rail);

  function dismiss() {
    if (!hover) return;
    clearTimeout(hover.timer);
    hover.popup?.remove();
    hover = null;
  }
  function show() {
    if (!hover?.ready || !hover.entry.url || hover.popup) return;
    const { entry, anchor } = hover;
    const { region } = entry.item;
    const popup = hover.popup = el("div", "queue-hover");
    popup.setAttribute("aria-hidden", "true");
    const img = el("img");
    img.alt = "";
    img.src = entry.url;
    popup.append(img);
    if (region) {
      const { x, y, w, h } = region;
      popup.append(el("span", "", (entry.located ? "原图定位 · " : "") + "(" + x + ", " + y + ") · " + w + " × " + h));
    }
    (dialog?.open ? dialog : document.body).append(popup);
    const rect = anchor.getBoundingClientRect();
    const maxLeft = window.innerWidth - popup.offsetWidth - 6, maxTop = window.innerHeight - popup.offsetHeight - 6;
    const top = rect.bottom + 6 <= maxTop ? rect.bottom + 6 : rect.top - popup.offsetHeight - 6;
    popup.style.left = Math.max(6, Math.min(maxLeft, rect.left + (rect.width - popup.offsetWidth) / 2)) + "px";
    popup.style.top = Math.max(6, Math.min(maxTop, top)) + "px";
  }
  function schedule(entry, anchor) {
    dismiss();
    const pending = hover = { entry, anchor };
    pending.timer = setTimeout(() => { pending.ready = true; show(); }, 300);
  }
  window.addEventListener("scroll", dismiss, { capture: true, passive: true, signal });
  window.addEventListener("resize", dismiss, { signal });
  window.addEventListener("blur", dismiss, { signal });
  document.addEventListener("visibilitychange", dismiss, { signal });
  document.addEventListener("keydown", event => { if (event.key === "Escape") dismiss(); }, { signal });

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
    if (item.region) cover.append(el("span", "queue-region", "区域 " + item.number));
    const name = item.label.replace(/^(🖼|▣) /u, "");
    const title = item.region ? name.replace(/ · 区域\d+$/u, "") : name;
    main.append(cover, el("bdi", "queue-name", title));
    main.onpointerenter = event => { if (event.pointerType !== "touch") schedule(entry, main); };
    main.onfocus = () => schedule(entry, main);
    main.onpointerleave = main.onblur = dismiss;
    const drop = button("x", "移除 " + item.label, () => remove(item.key));
    drop.className = "queue-remove";
    tile.append(main, drop);
    parent.append(tile);
    function refresh() {
      if (order.textContent !== String(entry.index)) {
        order.textContent = String(entry.index);
        main.setAttribute("aria-label", "查看详情 · " + entry.index + " · " + item.label);
      }
      if (entry.url && img.hidden) img.src = entry.url;
      img.hidden = !entry.url;
      placeholder.hidden = Boolean(entry.url);
      if (entry.failed) placeholder.textContent = "暂无预览";
    }
    img.hidden = true;
    refresh();
    return { tile, main, refresh };
  }

  function expand() {
    if (!entries.size || dialog?.open) return;
    dismiss();
    if (!dialog) {
      dialog = el("dialog", "queue-dialog");
      dialog.setAttribute("aria-label", "待发送图片");
      const heading = el("div", "queue-heading");
      heading.append(el("strong", "", "待发送图片"), button("x", "关闭", close));
      grid = el("div", "queue-grid");
      dialog.append(heading, grid);
      document.body.append(dialog);
      dialog.onclose = dismiss;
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
    dismiss();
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
      if (hover?.entry === entry) show();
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
      dismiss();
      const visible = dialog?.open ? entry.expanded : entry.compact;
      if (document.activeElement && visible.tile.contains(document.activeElement)) focusIndex = entry.index - 1;
      entry.controller.abort();
      entry.compact.tile.remove();
      entry.expanded?.tile.remove();
      if (entry.url) URL.revokeObjectURL(entry.url);
      entries.delete(id);
    }
    if (!entries.size) {
      close();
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
    listeners.abort();
    observer.disconnect();
    render([]);
    dialog?.remove();
    root.replaceChildren();
  }
  return { render, expand, close, destroy };
}
