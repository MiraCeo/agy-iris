import { key, msg, setText } from "./i18n.mjs";
import { composing, el } from "./ui.mjs";
import { dismissPreview } from "./hover-preview.mjs";

const modified = e => e.ctrlKey || e.metaKey;
const editing = "input,textarea,select,[contenteditable]";
const identify = card => card.id;

// Keep occurrences in rendered order until a command crosses the record boundary.
export function createDesktop(options, cards, scrollRoot, aliasEditor, refresh) {
  const { aux, selection, notify, edits, deletion } = options;
  const getCards = () => [...cards.values()];
  const getCardByElement = target => cards.get(target.closest(".tile"));
  const canDragToQueue = card => !!(aux && card?.sha256 && selection(card.sha256).canAttach);
  const isBlankMarqueeTarget = target => scrollRoot.contains(target) &&
    !target.closest(".tile,button,.selection-bar,#pages," + editing);
  const bar = el("div", "selection-bar"), summary = el("span", "selection-summary");
  summary.setAttribute("aria-live", "polite");
  scrollRoot.prepend(bar, summary);
  let selected = new Set(), activeId, anchorId, revision = 0, menu, tap, gesture, signature, countLabel, renameTimer, pendingRename;
  const chosen = () => getCards().filter(card => selected.has(card.id));
  const canRename = card => !!(card && (card.sha256 ? options.metadata : card.aliasRevision != null));
  function cancelRename() {
    if (renameTimer !== undefined) {
      clearTimeout(renameTimer);
      renameTimer = undefined;
    }
    pendingRename = null;
  }
  function runRename(card, ticket) {
    cancelRename();
    return card.sha256
      ? edits.rename(card, () => ticket === revision && selected.size === 1 && selected.has(card.id) && cards.get(card.tile) === card)
      : aliasEditor.edit(card.item, card.aliasRevision);
  }
  function paint(ids, commit) {
    for (const { id, tile, opener } of cards.values()) {
      const data = tile.dataset;
      if (ids.has(id)) data.selected = "true";
      else delete data.selected;
      // Leave committed geometry intact during marquee hit testing.
      if (commit) {
        opener.setAttribute("aria-pressed", String(!!data.selected));
        if (data.selected && ids.size === 1) data.expanded = "true";
        else delete data.expanded;
      }
    }
  }
  function commit(ids, id, anchor = id) {
    cancelRename();
    const before = selected.size;
    selected = new Set(ids);
    tap = null;
    activeId = id;
    anchorId = anchor;
    revision++;
    paint(selected, true);
    if (before || selected.size) {
      countLabel = msg("已选 {0} 项 · {1} 张图片", selected.size, images(chosen()).length);
      setText(summary, countLabel);
    }
    update();
  }
  const clear = () => commit([]);
  // Keep occurrence IDs only: metadata changes can replace, reorder or remove tiles.
  function capture(focus = document.activeElement) {
    const focusId = !focus || focus === document.body ? activeId : getCardByElement(focus)?.id;
    return { ids: [...selected], activeId, anchorId, focusId };
  }
  function restore(snapshot) {
    const current = new Map(getCards().map(card => [card.id, card]));
    const ids = snapshot.ids.filter(id => current.has(id));
    commit(ids, current.has(snapshot.activeId) ? snapshot.activeId : ids.at(-1),
      current.has(snapshot.anchorId) ? snapshot.anchorId : ids[0]);
    if (snapshot.focusId) return (current.get(snapshot.focusId) ?? current.get(ids.at(-1)))?.opener;
  }
  function all() {
    const ids = getCards().map(identify);
    commit(ids, ids.at(-1), ids[0]);
  }
  function choose(id, e) {
    const union = modified(e);
    if (e.shiftKey && anchorId) {
      const ids = getCards().map(identify), a = ids.indexOf(anchorId), b = ids.indexOf(id);
      const range = ids.slice(Math.min(a, b), Math.max(a, b) + 1);
      commit(union ? [...selected, ...range] : range, id, anchorId);
    } else {
      const next = new Set(union ? selected : []);
      if (!next.delete(id)) next.add(id);
      commit(next, id);
    }
  }
  function select(tile, e) {
    cancelRename();
    if (options.paused() || !cards.has(tile)) return;
    const card = cards.get(tile), id = tile.dataset.id, last = tap;
    const wasSole = selected.size === 1 && selected.has(id);
    const coarse = e.pointerType === "touch" || window.matchMedia?.("(pointer: coarse)").matches;
    const target = e.target?.nodeType === 3 ? e.target.parentNode : e.target;
    const slowRename = wasSole && Boolean(target?.closest?.(".tile-title, .tile-chip")) && e.detail === 1 &&
      (e.button == null || e.button === 0) && !modified(e) && !e.shiftKey && !e.altKey && !coarse &&
      canRename(card) && !menu && !gesture && !pointer.isBlocked();
    choose(id, e);
    if (slowRename) {
      const ticket = revision;
      pendingRename = card;
      renameTimer = setTimeout(() => {
        renameTimer = undefined;
        pendingRename = null;
        if (ticket === revision && selected.size === 1 && selected.has(id) && cards.get(tile) === card &&
            !menu && !gesture && !pointer.isBlocked() && canRename(card)) runRename(card, ticket);
      }, 380);
    }
    if (e.detail !== 0 && !modified(e) && !e.shiftKey && coarse) {
      const now = Date.now(), { clientX: x = 0, clientY: y = 0 } = e;
      if (last?.id === id && now - last.now <= 350 && Math.hypot(last.x - x, last.y - y) <= 20) return true;
      tap = { id, now, x, y };
    }
  }
  select.cancel = cancelRename;
  function images(list) {
    const seen = new Set();
    return list.filter(({ sha256 }) => sha256 && !seen.has(sha256) && seen.add(sha256));
  }
  async function queue(entries, add) {
    const ticket = revision;
    try {
      const result = await options.setFull(entries.map(({ item, preview }) => ({ item, preview })), add);
      if (ticket !== revision) return;
      if (result?.capped) notify(msg("已加入 {0} 张 · 已在队列 {1} 张 · 超限跳过 {2} 张", result.added, result.already, result.skipped));
      else if (result?.ok === false) notify(msg("操作失败，请重试"));
    } catch { if (ticket === revision) notify(msg("操作失败，请重试")); }
  }

  // One command table for shortcuts, the selection bar and the menu.
  function commands(list) {
    const single = list.length === 1 && list[0], entries = images(list);
    const items = entries.map(c => c.item), first = entries[0], opener = first?.opener;
    const actions = [];
    if (single) actions.push([key("打开"), single.open]);
    if (first && canDragToQueue(first)) {
      const n = entries.filter(c => selection(c.sha256).fullIndex).length;
      if (n < items.length) actions.push([single ? key("加入队列") : key("批量加入队列"), () => queue(entries, true), " "]);
      if (n) actions.push([single ? key("移出队列") : key("批量移出队列"), () => queue(entries, false), " "]);
    }
    if (single && canRename(single)) {
      const ticket = revision;
      actions.push([key("重命名"), () => runRename(single, ticket), "F2"]);
    }
    if (first) {
      if (options.metadata) actions.push([key("添加标签"), () => edits.addTags(items, opener)]);
      if (single) actions.push([key("打开原图位置"), () => first.reveal.click()]);
      if (options.canDelete) actions.push([key("永久删除"), items.length === 1 ? () => first.remove(first.opener) :
        () => deletion.openMany({ items, opener }), "Delete"]);
    }
    return actions;
  }
  function draw(target, actions, count) {
    const version = revision;
    target.replaceChildren();
    if (count) target.append(el("span", "", countLabel));
    for (const [label, run, key] of actions) {
      const button = el("button", "", msg(label));
      if (target !== bar) button.setAttribute("role", "menuitem");
      if (key && key !== " ") button.setAttribute("aria-keyshortcuts", key);
      button.onclick = () => {
        if (version !== revision || !target.contains(button) || target !== bar && menu !== target) return;
        close(true);
        return run();
      };
      target.append(button);
    }
  }
  function update() {
    // Delivery ACKs can refresh badges without changing any commands.
    const actions = commands(chosen());
    const next = revision + ":" + actions.map(a => a[0]);
    if (next === signature) return;
    signature = next;
    close(true);
    bar.hidden = selected.size < 2;
    if (!bar.hidden) draw(bar, [...actions, [key("取消选择"), clear]], true);
    else bar.replaceChildren();
  }
  function close(restore, opener = menu?.opener) {
    if (!menu) return;
    menu.resize.disconnect();
    menu.remove();
    menu = null;
    if (restore === true) opener?.focus({ preventScroll: true });
  }
  scrollRoot.onclick = e => { if (isBlankMarqueeTarget(e.target)) clear(); };
  scrollRoot.oncontextmenu = e => {
    const card = getCardByElement(e.target);
    if (gesture || pointer.isBlocked() || !card && !isBlankMarqueeTarget(e.target)) return;
    e.preventDefault();
    cancelRename();
    close();
    dismissPreview();
    if (card && !selected.has(card.id)) commit([card.id], card.id);
    const actions = card ? commands(chosen()) : [
      [key("全选"), all], ...(selected.size ? [[key("取消选择"), clear]] : []), [key("刷新当前视图"), refresh],
    ];
    if (!actions.length) actions.push([key("取消选择"), clear]);
    menu = el("div", "tile-menu");
    menu.opener = card?.opener ?? document.activeElement;
    menu.setAttribute("role", "menu");
    draw(menu, actions, card && selected.size > 1);
    document.body.append(menu);
    const popup = menu, { clientX, clientY } = e;
    function clamp() {
      popup.style.left = Math.max(0, Math.min(clientX, window.innerWidth - popup.offsetWidth)) + "px";
      popup.style.top = Math.max(0, Math.min(clientY, window.innerHeight - popup.offsetHeight)) + "px";
    }
    clamp();
    menu.resize = new ResizeObserver(clamp); // translated labels can resize the menu
    menu.resize.observe(menu);
    menu.querySelector("button").focus({ preventScroll: true });
  };
  const outside = e => { if (menu && !menu.contains(e.target)) close(); };
  const onPointerDown = e => {
    if (pendingRename && !pendingRename.titleEl?.contains?.(e.target)) cancelRename();
    outside(e);
  };
  const onFocusIn = e => {
    if (pendingRename && !pendingRename.opener.contains(e.target)) cancelRename();
    outside(e);
  };
  const onBlur = () => { cancelRename(); close(); };
  const listeners = new AbortController(), { signal } = listeners;
  document.addEventListener("pointerdown", onPointerDown, { signal });
  document.addEventListener("focusin", onFocusIn, { signal });
  scrollRoot.addEventListener("dblclick", cancelRename, { signal });
  window.addEventListener("scroll", cancelRename, { signal, capture: true });
  window.addEventListener("blur", onBlur, { signal });
  const resized = () => { cancelRename(); close(true); };
  window.addEventListener("resize", resized, { signal });
  window.visualViewport?.addEventListener("resize", resized, { signal });

  function move(origin, e) {
    const horizontal = /Left|Right/.test(e.key), forward = /Right|Down/.test(e.key);
    let best, score = Infinity;
    const rect = origin?.tile.getBoundingClientRect();
    for (const card of cards.values()) {
      if (!rect) { best = card; break; }
      const { left, top } = card.tile.getBoundingClientRect();
      const x = left - rect.left, y = top - rect.top;
      const step = (horizontal ? x : y) * (forward ? 1 : -1);
      const distance = step + 3 * Math.abs(horizontal ? y : x);
      if (step > 0 && distance < score) {
        best = card;
        score = distance;
      }
    }
    if (best) {
      choose(best.id, e);
      best.opener.focus();
    }
  }
  function keyboard(e, menuReturnFocus) {
    cancelRename();
    const { key } = e;
    const target = e.target === document || e.target === document.body ? document.activeElement ?? document.body : e.target;
    if (composing(e)) return true;
    if (menu && e.altKey) close();
    if (menu) {
      const buttons = [...menu.querySelectorAll("button")];
      if (key === "Escape") close(true, menuReturnFocus);
      else if (key === "Enter") document.activeElement.click();
      else if (key === "ArrowUp" || key === "ArrowDown") {
        const index = buttons.indexOf(document.activeElement) + (key === "ArrowUp" ? -1 : 1);
        buttons.at(index % buttons.length).focus();
      } else { if (key === "Tab") close(); return true; }
    } else if (gesture || options.gesture?.isActive()) {
      if (key !== "Escape") return true;
      options.gesture?.cancel();
    } else if (edits?.isEditing()) {
      if (key !== "Escape") return true;
      edits.cancel();
    } else {
      if (target.closest(editing)) return true;
      if (e.altKey) return;
      if (target !== document.body && !scrollRoot.contains(target)) return;
      const focusedCard = getCardByElement(target);
      const card = focusedCard ?? getCards().find(c => c.id === activeId);
      const cmdDelete = e.metaKey && !e.ctrlKey && key === "Backspace";
      if (modified(e) && !cmdDelete) {
        if (key.toLowerCase() !== "a") return;
        all();
      } else if (key === "Escape") clear();
      else if (key.startsWith("Arrow")) {
        if (e.shiftKey && !anchorId && focusedCard) anchorId = focusedCard.id;
        move(card, e);
      } else {
        if (target.closest(".tile-queue")) return;
        if ((key === " " || key === "Enter") && target.closest("button") && target !== card?.opener) return;
        if (key === "Enter" && card) card.open();
        else if (key === " " && !aux && card) choose(card.id, { ctrlKey: true });
        else {
          const command = cmdDelete ? "Delete" : key;
          if (![" ", "F2", "Delete"].includes(command)) return;
          // Tab can move focus without changing the selection. Never apply a
          // command to a different selection; F2 also needs a live sole selection.
          const single = focusedCard && !selected.has(focusedCard.id);
          if (single && command === "F2" && canRename(focusedCard)) commit([card.id], card.id);
          const list = single || (!selected.size && card && key === " ") ? [card] : chosen();
          const action = commands(list).find(a => a[2] === command);
          if (!action) return;
          action[1]();
        }
      }
    }
    e.preventDefault();
    return true;
  }
  function suspend() {
    cancelRename();
    close();
    tap = null;
    options.gesture?.cancel();
    edits?.cancel();
  }
  function reset() {
    suspend();
    clear();
  }
  const pointer = {
    scrollRoot, getCards, getSelectedIds: () => new Set(selected), getCardByElement,
    canDragToQueue, isBlankMarqueeTarget, notify,
    isBlocked: () => !!(options.paused() || edits?.isEditing() || document.querySelector("dialog[open]")),
    onGestureStart() { cancelRename(); close(); gesture = true; },
    onGestureEnd() { gesture = false; },
    onMarqueeStart() { cancelRename(); tap = null; },
    onMarqueePreview: ids => paint(ids),
    onMarqueeCommit: ids => commit(ids, [...ids].at(-1)),
    onMarqueeCancel: () => paint(selected),
    onDropToQueue: items => {
      const batch = images(items).filter(c => cards.has(c.tile) && canDragToQueue(c));
      if (batch.length) return queue(batch, true);
    },
  };
  return { select, pointer, keyboard, update, close, suspend, reset, capture, restore,
    get menuOpen() { return !!menu; },
    destroy() {
      cancelRename();
      close();
      listeners.abort();
      scrollRoot.onclick = scrollRoot.oncontextmenu = null;
      bar.remove();
      summary.remove();
    },
  };
}
