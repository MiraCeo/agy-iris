import { el } from "./ui.mjs";

const { abs, max, min } = Math;
const bounds = node => node.getBoundingClientRect();

function place(node, x, y) {
  node.style.left = x + "px";
  node.style.top = y + "px";
}

// Closest row first, even at the empty end of a partial last row.
function insertion(parent, x, y, line, start, end) {
  let best = Infinity, distance = Infinity, slot, edge, row, height;
  Array.from(parent.children).forEach((card, i) => {
    const { top, bottom, left, right } = bounds(card);
    if (bottom <= start || top >= end) return;
    const dy = y == null ? 0 : abs(y - (top + bottom) / 2), dx = x - (left + right) / 2;
    if (dy > best || (dy === best && abs(dx) >= distance)) return;
    best = dy;
    distance = abs(dx);
    slot = i + (dx >= 0);
    edge = dx < 0 ? left : right - 3;
    row = max(top, start);
    height = min(bottom, end) - row;
  });
  if (slot == null) return;
  place(line, edge, row);
  line.style.height = height + "px";
  return slot;
}

export function createPointer({ gallery, capture, suppressPreview, signal }) {
  let current, ended, canceled, active = false;
  const doc = document, body = doc.body;
  const lifetime = new AbortController();
  const cancel = () => current?.();
  function destroy() {
    cancel();
    lifetime.abort();
  }
  const listen = (name, fn, controller = lifetime, node = doc) =>
    node.addEventListener(name, fn, { capture: node !== window, signal: controller.signal });
  if (signal?.aborted) destroy();
  if (signal) listen("abort", destroy, lifetime, signal);
  listen("pointerdown", down);
  // A compatibility click belongs only to this release, never to the next
  // pointerdown, keyboard activation or a later task.
  function stop(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  function click(event) {
    if (ended && event.detail !== 0 && (event.pointerId == null || event.pointerId === ended.pointerId)) stop(event);
  }
  listen("click", click);
  listen("dblclick", click);
  function guard(up) {
    ended = up;
    setTimeout(() => { if (ended === up) ended = null; }, 0);
  }
  // Escape may precede the physical release. Its compatibility click on
  // blank space would immediately clear the selection we just restored.
  listen("pointerup", e => { if (canceled === e.pointerId) guard(e); });

  function down(event) {
    ended = canceled = null;
    if (current || !event.isPrimary || event.button !== 0) return;
    const { target, pointerId, clientX: x0, clientY: y0 } = event;
    const control = target.closest("input,textarea,select,button,a,[contenteditable],.tile-actions,.alias-rename");
    if (control && !control.matches(".tile-queue,.tile-open,.queue-order,.queue-open")) return;

    const card = target.closest(".queue-card"), source = !card && gallery.getCardByElement(target);
    const queue = capture?.queueSnapshot(), root = queue?.captureRoot;
    const grid = queue?.isDialogOpen() && queue.getDialogGrid();
    const parent = grid || queue?.rail;
    if (card) {
      if (!queue?.canReorder() || !parent.contains(card)) return;
    } else if (gallery.isBlocked() || (source ? !root || !source.sha256 || !gallery.canDragToQueue(source)
      : !gallery.isBlankMarqueeTarget(target))) return;

    const marquee = !source && !card;
    const saved = !card && gallery.getSelectedIds();
    const fixed = body.classList.contains("fixed");
    const pane = fixed ? gallery.scrollRoot : doc.scrollingElement;
    const origin = marquee && y0 + pane.scrollTop;
    const layer = grid ? grid.parentNode : body;
    const session = new AbortController();
    let release, box, line, frame, items, slot, over, x, y;
    current = finish;

    function start() {
      try { target.setPointerCapture(pointerId); } catch { return finish(); }
      release = suppressPreview();
      active = true;
      gallery.onGestureStart();
      if (marquee) gallery.onMarqueeStart();
      if (source) {
        items = [source];
        if (saved.has(source.id)) {
          const batch = new Map();
          for (const c of gallery.getCards()) {
            if (c.sha256 && saved.has(c.id) && !batch.has(c.sha256)) batch.set(c.sha256, c);
          }
          items = [...batch.values()];
        }
      }
      box = marquee ? el("div", "pointer-marquee") : el("div", "queue-drag-ghost", "×" + (items?.length ?? 1));
      layer.append(box);
      if (card) {
        card.classList.add("is-dragging");
        layer.append(line = el("div", "queue-drop-indicator"));
      }
    }

    function schedule() {
      frame ??= requestAnimationFrame(() => {
        frame = null;
        if (current === finish) update(true);
      });
    }
    function scroll(node, prop, position, start, end) {
      const before = node[prop];
      const margin = min(32, (end - start) / 2);
      const edge = min(max(position, start + margin), end - margin);
      node[prop] += max(-16, min(16, (position - edge) / 2));
      if (node[prop] !== before) schedule();
    }
    function update(auto) {
      if (!marquee) place(box, x + 12, y + 12);
      if (card) {
        let { left, top, right, bottom } = bounds(parent);
        if (grid) {
          // The grid scrolls behind its sticky heading inside the dialog.
          top = max(top, bounds(grid.previousElementSibling).bottom);
          bottom = min(bottom, bounds(layer).bottom);
        }
        over = x >= left && x <= right && y >= top && y <= bottom;
        if (over) {
          if (auto) {
            if (grid) scroll(layer, "scrollTop", y, top, bottom);
            else scroll(parent, "scrollLeft", x, left, right);
          }
          slot = insertion(parent, x, grid ? y : null, line, top, bottom);
          over = slot != null;
        }
        line.hidden = !over;
        return;
      }
      if (auto && (marquee || !fixed)) {
        const rect = fixed ? bounds(pane) : { top: 0, bottom: window.innerHeight };
        scroll(pane, "scrollTop", y, rect.top, rect.bottom);
      }
      if (source) {
        over = !root.hidden && root.contains(doc.elementFromPoint(x, y));
        root.classList.toggle("capture-drop-active", over);
        return;
      }
      // Anchor in content space; compare in client coordinates as we scroll.
      const anchor = origin - pane.scrollTop;
      const left = min(x0, x), top = min(anchor, y), right = max(x0, x), bottom = max(anchor, y);
      place(box, left, top);
      box.style.width = right - left + "px";
      box.style.height = bottom - top + "px";
      const ids = new Set(event.ctrlKey || event.metaKey ? saved : []);
      for (const { tile, id } of gallery.getCards()) {
        const r = bounds(tile);
        if (r.right > left && r.left < right && r.bottom > top && r.top < bottom) {
          if (!ids.delete(id)) ids.add(id);
        }
      }
      if (auto) gallery.onMarqueePreview(ids);
      else gallery.onMarqueeCommit(ids);
    }
    function finish(up) {
      current = null;
      session.abort();
      if (!box) return;
      if (frame != null) cancelAnimationFrame(frame);
      if (up) {
        x = up.clientX;
        y = up.clientY;
        update(false);
      }
      if (target.hasPointerCapture?.(pointerId) !== false) target.releasePointerCapture(pointerId);
      box.remove();
      line?.remove();
      card?.classList.remove("is-dragging");
      if (source) root.classList.remove("capture-drop-active");
      active = false;
      gallery.onGestureEnd();
      release();
      if (!up) {
        canceled = pointerId;
        if (marquee) gallery.onMarqueeCancel(saved);
        return;
      }
      guard(up);
      if (!marquee && !over) return;
      if (source && gallery.canDragToQueue(source)) {
        if (gallery.onDropToQueue) gallery.onDropToQueue(items);
        else capture.setFull(items, true);
      }
      if (card && queue.canReorder() && parent.contains(card) && !!grid === queue.isDialogOpen()) {
        const ids = queue.items.map(item => item.instanceId);
        const from = ids.indexOf(+card.dataset.instanceId);
        if (from < 0) return;
        const [id] = ids.splice(from, 1);
        ids.splice(slot - (from < slot), 0, id);
        capture.reorder(ids);
      }
    }

    const on = (type, fn) => listen(type, fn, session);
    // Cancel native text selection, not pointerdown: a fresh iframe still
    // needs the default focus transfer to receive Escape.
    if (marquee) on("selectstart", e => e.preventDefault());
    on("pointermove", e => {
      if (e.pointerId !== pointerId) return;
      x = e.clientX;
      y = e.clientY;
      if (!box && Math.hypot(x - x0, y - y0) > 5) start();
      if (box) {
        e.preventDefault();
        schedule();
      }
    });
    on("pointerup", e => { if (e.pointerId === pointerId) finish(e); });
    for (const name of ["pointercancel", "lostpointercapture"]) on(name, e => { if (e.pointerId === pointerId) cancel(); });
    on("keydown", e => {
      if (e.key === "Escape") {
        stop(e);
        cancel();
      }
    });
    on("visibilitychange", () => { if (doc.hidden) cancel(); });
    listen("blur", cancel, session, window);
  }
  return { cancel, destroy, isActive: () => active };
}
