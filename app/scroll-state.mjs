// Only navigation data survives a re-render. The same anchor works across
// column changes, a switch to document scrolling, and a round trip to detail.
export function scrollState(get, cards, positionPanel) {
  const pane = get("gallery-scroll");
  let fixed = false, cramped = false, generation = 0, pending;

  function fit() {
    if (!get("viewer").hidden || get("gallery").hidden) return;
    // In flow, measure the *potential* viewport, not the (possibly very
    // tall) content. Re-enter fixed mode only after recovering another 24px.
    const space = fixed ? pane.clientHeight :
      window.innerHeight - pane.getBoundingClientRect().top - window.scrollY;
    cramped = space < (cramped ? 174 : 150);
    const next = window.innerHeight >= 540 && !cramped;
    if (next !== fixed) {
      const keep = !pending && offset() > 0 && save();
      fixed = next;
      document.body.classList.toggle("fixed", fixed);
      if (keep) restore(keep);
    }
    positionPanel();
  }
  const observer = new ResizeObserver(fit);
  for (const id of ["top", "capture", "trail", "scan", "gallery-scroll"]) observer.observe(get(id));
  window.addEventListener("resize", fit);

  const top = () => fixed ? pane.getBoundingClientRect().top : 0;
  const offset = () => fixed ? pane.scrollTop : window.scrollY;
  function save() {
    if (pending) return pending.position;
    const start = top(), end = fixed ? start + pane.clientHeight : window.innerHeight;
    const scrollTop = offset();
    for (const tile of cards.keys()) {
      const rect = tile.getBoundingClientRect();
      if (rect.bottom > start && rect.top < end) {
        return { scrollTop, anchorId: tile.dataset.id, anchorOffset: rect.top - start, anchorHeight: rect.height };
      }
    }
    return { scrollTop };
  }
  function flush() {
    if (!pending) return;
    const ticket = ++generation;
    requestAnimationFrame(() => {
      if (ticket !== generation || document.hidden || get("gallery").hidden || !get("viewer").hidden) return;
      fit();
      const { position: { scrollTop, anchorId, anchorOffset, anchorHeight }, focus } = pending;
      pending = null;
      let y = scrollTop;
      if (anchorId) for (const tile of cards.keys()) {
        if (tile.dataset.id !== anchorId) continue;
        const rect = tile.getBoundingClientRect();
        // A tall grid card can be clipped by more than the entire new row.
        // Keep 16px visible on shrink, but don't nudge an unchanged layout.
        const relative = rect.height < anchorHeight
          ? Math.max(anchorOffset, -Math.max(0, rect.height - 16)) : anchorOffset;
        y = offset() + rect.top - top() - relative;
        break;
      }
      if (fixed) pane.scrollTop = y;
      else window.scrollTo(0, y);
      let target = focus;
      if (focus?.isConnected === false) {
        // A refresh in detail may have replaced the old card.
        const id = focus.closest(".tile")?.dataset.id;
        const card = id && [...cards.keys()].find(tile => tile.dataset.id === id);
        target = card?.querySelector(focus.closest(".tile-actions") ? ".tile-actions button" : ".tile-open");
      }
      target?.focus({ preventScroll: true });
    });
  }
  function cancel() { generation++; pending = null; }
  function restore(position = { scrollTop: 0 }, focus) {
    pending = { position, focus };
    flush();
  }
  return {
    save, cancel, flush, restore,
    destroy() {
      cancel();
      observer.disconnect();
      window.removeEventListener("resize", fit);
    },
  };
}
