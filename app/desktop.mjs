import { msg, setText } from "./i18n.mjs";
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
  let selected = new Set(), activeId, anchorId, revision = 0, menu, tap, gesture, signature, countLabel;
  const chosen = () => getCards().filter(card => selected.has(card.id));
  function paint(ids, commit) {
    for (const { id, tile, opener } of cards.values()) {
      const data = tile.dataset;
      if (ids.has(id)) data.selected = "true";
      else delete data.selected;
      // Leave committed geometry intact during marquee hit testing.
      if (commit) {
        opener.setAttribute("aria-pressed", String(!!data.selected));
        if (data.selected) data.expanded = "true";
        else delete data.expanded;
      }
    }
  }
  function commit(ids, id, anchor = id) {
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
    if (options.paused() || !cards.has(tile)) return;
    const id = tile.dataset.id, last = tap;
    choose(id, e);
    if (e.detail !== 0 && !modified(e) && !e.shiftKey && (e.pointerType === "touch" || window.matchMedia?.("(pointer: coarse)").matches)) {
      const now = Date.now(), { clientX: x = 0, clientY: y = 0 } = e;
      if (last?.id === id && now - last.now <= 350 && Math.hypot(last.x - x, last.y - y) <= 20) return true;
      tap = { id, now, x, y };
    }
  }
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
    if (single) actions.push(["打开", single.open]);
    if (first && canDragToQueue(first)) {
      const n = entries.filter(c => selection(c.sha256).fullIndex).length;
      if (n < items.length) actions.push([single ? "加入队列" : "批量加入队列", () => queue(entries, true), " "]);
      if (n) actions.push([single ? "移出队列" : "批量移出队列", () => queue(entries, false), " "]);
    }
    if (single && (first ? options.metadata : single.aliasRevision != null)) {
      const ticket = revision;
      actions.push(["重命名", () => first ? edits.rename(first,
        () => ticket === revision && selected.has(first.id) && cards.get(first.tile) === first)
        : aliasEditor.edit(single.item, single.aliasRevision), "F2"]);
    }
    if (first) {
      if (options.metadata) actions.push(["添加标签", () => edits.addTags(items, opener)]);
      if (single) actions.push(["打开原图位置", () => first.reveal.click()]);
      if (options.canDelete) actions.push(["永久删除", items.length === 1 ? first.remove :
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
    if (!bar.hidden) draw(bar, [...actions, ["取消选择", clear]], true);
    else bar.replaceChildren();
  }
  function close(restore) {
    if (!menu) return;
    const { opener } = menu;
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
    close();
    dismissPreview();
    if (card && !selected.has(card.id)) commit([card.id], card.id);
    const actions = card ? commands(chosen()) : [
      ["全选", all], ...(selected.size ? [["取消选择", clear]] : []), ["刷新当前视图", refresh],
    ];
    if (!actions.length) actions.push(["取消选择", clear]);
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
  const outside = e => { if (menu && (e.target === window || !menu.contains(e.target))) close(); };
  const listeners = new AbortController(), { signal } = listeners;
  document.addEventListener("pointerdown", outside, { signal });
  document.addEventListener("focusin", outside, { signal });
  window.addEventListener("scroll", outside, { signal, capture: true });
  window.addEventListener("blur", close, { signal });
  const resized = () => close(true);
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
  function keyboard(e) {
    const { key } = e;
    const target = e.target === document || e.target === document.body ? document.activeElement ?? document.body : e.target;
    if (composing(e)) return true;
    if (menu && e.altKey) close();
    if (menu) {
      const buttons = [...menu.querySelectorAll("button")];
      if (key === "Escape") close(true);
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
      if (target !== document.body && (!scrollRoot.contains(target) || target.closest(".tile-queue"))) return;
      const card = getCardByElement(target) ?? getCards().find(c => c.id === activeId);
      if (modified(e)) {
        if (key.toLowerCase() !== "a") return;
        all();
      } else if (key === "Escape") clear();
      else if (key.startsWith("Arrow")) move(card, e);
      else {
        if ((key === " " || key === "Enter") && target.closest("button") && target !== card?.opener) return;
        if (key === "Enter" && card) card.open();
        else if (key === " " && !aux && card) choose(card.id, { ctrlKey: true });
        else {
          if (![" ", "F2", "Delete"].includes(key)) return;
          const action = commands(selected.size ? chosen() : card && key === " " ? [card] : []).find(a => a[2] === key);
          if (!action) return;
          action[1]();
        }
      }
    }
    e.preventDefault();
    return true;
  }
  function reset() {
    options.gesture?.cancel();
    edits?.cancel();
    clear();
  }
  const pointer = {
    scrollRoot, getCards, getSelectedIds: () => new Set(selected), getCardByElement,
    canDragToQueue, isBlankMarqueeTarget, notify,
    isBlocked: () => !!(options.paused() || edits?.isEditing() || document.querySelector("dialog[open]")),
    onGestureStart() { close(); gesture = true; },
    onGestureEnd() { gesture = false; },
    onMarqueeStart() { tap = null; },
    onMarqueePreview: ids => paint(ids),
    onMarqueeCommit: ids => commit(ids, [...ids].at(-1)),
    onMarqueeCancel: () => paint(selected),
    onDropToQueue: items => {
      const batch = images(items).filter(c => cards.has(c.tile) && canDragToQueue(c));
      if (batch.length) return queue(batch, true);
    },
  };
  return { select, pointer, keyboard, update, close, reset, destroy() {
    close();
    listeners.abort();
    scrollRoot.onclick = scrollRoot.oncontextmenu = null;
    bar.remove();
    summary.remove();
  } };
}
