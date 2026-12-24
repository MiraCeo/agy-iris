import { createThumbnails, folderCard, imageCard } from "./gallery.mjs";
import { dismissPreview } from "./hover-preview.mjs";
import { scrollState } from "./scroll-state.mjs";
import { el, icon } from "./ui.mjs";

const root = { kind: "root", name: "图片资料库", nodeId: "root" };
const groups = { projects: "项目", conversations: "对话", unlinked: "未关联对话" };
const filters = ["project", "client", "tag", "noteStatus"];
const imageFields = {
  lastSeenAt: "最近更新", firstSeenAt: "入库时间", fileMtime: "文件修改时间",
  bytes: "文件大小", name: "名称", pixels: "分辨率",
};
const folderFields = { activity: "最近活跃", count: "图片数量", name: "名称" };
const page = () => ({ stack: [{ offset: 0, before: 0 }] });
const pages = () => ({ images: page(), folders: page() });

// Keep navigation data only. A history entry owns its cursors but never
// retains image bytes, DOM nodes, host identity or a reference to the queue.
function location(mode, browseNode = root, path = [root]) {
  return {
    mode, browseNode, path, query: "", draft: "", world: false, deep: false, filters: {}, pages: pages(),
    images: { sortBy: "lastSeenAt", order: "desc" }, folders: { sortBy: "activity", order: "desc" },
  };
}

export function createGallery(options) {
  const { aux, call, loadImage, notify } = options;
  const get = id => document.getElementById(id);
  const images = get("images"), empty = get("empty"), search = get("query"), deep = get("deep");
  const previous = get("previous"), more = get("more"), pager = get("pages");
  const sort = get("sortBy"), order = get("order"), toggle = get("filter-toggle");
  const panel = get("facets"), scan = get("scan"), stop = get("stop"), meter = get("meter");
  const thumbs = createThumbnails(loadImage);
  const cards = new Map();
  const scroll = scrollState(get, cards, positionPanel);
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const card = cards.get(target);
      if (card) thumbs.observe(card, isIntersecting);
    }
  });
  const history = [];
  const home = () => location(aux ? "conversation" : "folders");
  let state = home();
  let hidden = false, paused = false, busy = false, composing = false, timer, listing, resume;
  const directory = () => state.mode === "folders" && ["root", "project"].includes(state.browseNode.kind);
  const view = () => directory() && !state.query ? "folders" : "images";
  const inThread = () => !state.world && (state.mode === "conversation" || state.browseNode.kind === "conversation");
  const local = () => state.mode === "conversation" || state.browseNode !== root;
  const pressed = (id, value) => get(id).setAttribute("aria-pressed", String(value));

  function cancelRead() {
    clearTimeout(timer);
    timer = undefined;
    listing?.abort();
    listing = undefined;
  }
  function visibility() {
    const next = Boolean(document.hidden || hidden);
    if (paused === next) return;
    paused = next;
    thumbs.pause(paused);
    if (paused) {
      dismissPreview();
      cancelRead();
    }
    // A settled page, stopped scan or unsubmitted draft has no work to
    // resume. load (not refresh) keeps every acknowledged cursor and offset.
    else if (resume) return load(resume.force, resume.position, resume.focus);
    else scroll.flush();
  }
  document.addEventListener("visibilitychange", visibility);
  visibility();

  function positionPanel() {
    if (get("filters").hidden) return;
    const { top, bottom } = toggle.getBoundingClientRect();
    const below = window.innerHeight - bottom, above = top - get("top").offsetHeight;
    const up = below < 340 && above > below;
    panel.dataset.above = String(up);
    panel.style.setProperty("--room", Math.max(0, (up ? above : below) - 14) + "px");
  }
  function filterPanel(open, focus = false) {
    get("filters").hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    if (open) positionPanel();
    else if (focus) toggle.focus({ preventScroll: true });
  }

  function controls() {
    const { browseNode, mode, world, query } = state;
    const count = Object.keys(state.filters).length;
    toggle.classList.toggle("active", state.deep || count > 0);
    toggle.setAttribute("aria-label", "排序与筛选 · " + count + " 项筛选" + (state.deep ? " · 同时搜索详细笔记" : ""));
    get("filter-label").textContent = count ? "筛选 · " + count : "筛选";
    for (const key of ["folders", "conversation", "all"]) pressed(key, key === mode);
    get("search-scope").hidden = !query || !local();
    pressed("local", !world);
    pressed("world", world);
    get("local").textContent = mode === "conversation" || browseNode.kind === "conversation"
      ? "此对话" : browseNode.kind === "project" ? "此项目" : "此目录";
    search.placeholder = world || mode === "all" ? "搜索全部图片" : mode === "conversation" ? "搜索当前对话"
      : browseNode === root ? "搜索文件夹、对话 ID 或图片" : "搜索“" + browseNode.name + "”";
    deep.disabled = !state.draft;
    deep.checked = state.deep;
    get("run-search").hidden = !state.deep && state.draft === query;
    get("run-search").textContent = state.draft === query ? "搜索" : "按 Enter 搜索";
    const fields = view() === "folders" ? folderFields : inThread()
      ? { ...imageFields, conversationActivity: "本对话最近记录" } : imageFields;
    const sorting = state[view()];
    if (!Object.hasOwn(fields, sorting.sortBy)) sorting.sortBy = "lastSeenAt";
    sort.replaceChildren(...Object.entries(fields).map(([key, label]) => {
      const option = el("option", "", label);
      option.value = key;
      return option;
    }));
    sort.value = sorting.sortBy;
    const asc = sorting.order === "asc";
    order.textContent = asc ? "↑" : "↓";
    order.title = asc ? "升序 · 切换到降序" : "降序 · 切换到升序";
    order.setAttribute("aria-label", order.title);
    get("nav").hidden = aux && mode !== "folders" && !history.length;
    get("back").disabled = !history.length;
    get("up").disabled = state.path.length < 2;
    const crumbs = get("crumbs");
    crumbs.replaceChildren();
    if (mode !== "folders") {
      crumbs.append(mode === "conversation" ? "当前对话" : "全部图片");
      return;
    }
    state.path.forEach((node, i) => {
      const link = el("button", "", node.name);
      link.title = node.name;
      link.onclick = () => openPath(i);
      if (i) crumbs.append("/");
      if (i === state.path.length - 1) link.setAttribute("aria-current", "page");
      crumbs.append(link);
    });
  }

  function show(target, position) {
    state = target;
    search.value = state.draft;
    for (const key of filters) get(key).value = state.filters[key] ?? "";
    filterPanel(false);
    composing = false;
    return load(false, position);
  }
  function go(target) {
    if (history.length === 50) history.shift();
    history.push({ state, position: saveScroll() });
    return show(target);
  }
  function back() {
    const entry = history.pop();
    if (entry) return show(entry.state, entry.position);
  }
  function openPath(i) {
    if (i < 0) return;
    const path = state.path.slice(0, i + 1);
    return go(location("folders", i ? path[i] : root, path));
  }
  function enter({ nodeId, name, kind }) {
    const node = { nodeId, name, kind };
    return go(location("folders", node, [...(state.world ? [root] : state.path), node]));
  }
  function changeScope(world) {
    if (state.world === world) return;
    // The same query has two independent cursors. Switching to the library
    // must not send a conversation-only sort there, or lose our local page.
    const next = state.alternate;
    state.alternate = { pages: state.pages, images: state.images, position: saveScroll() };
    state.world = world;
    state.images = next?.images ?? { ...state.images };
    state.pages = next?.pages ?? pages();
    return load(false, next?.position);
  }

  function message(title, hint, action, label) {
    empty.hidden = false;
    const art = el("span", "illustration");
    art.append(icon(action ? "search" : "image", 32));
    empty.replaceChildren(art, el("strong", "", title), el("p", "", hint));
    if (action) {
      const btn = el("button", "btn", label);
      btn.onclick = action;
      empty.append(btn);
    }
  }
  function clearCards() {
    observer.disconnect();
    thumbs.clear();
    cards.clear();
    images.replaceChildren();
  }
  function render(items, counts) {
    let group;
    for (const item of items) {
      // The server groups before pagination. Insert headings at boundaries
      // without reordering this page or a mixed search result.
      if (counts && item.group && item.group !== group) {
        group = item.group;
        images.append(el("h3", "group", groups[group] + " " + counts[group]));
      }
      const card = item.nodeId ? folderCard(item, { enter })
        : imageCard(item, { ...options, sortBy: state.images.sortBy, thumbs });
      cards.set(card.tile, card);
      images.append(card.tile);
      observer.observe(card.tile);
    }
  }
  function renderMatches(data) {
    const cursor = state.pages.folders;
    const title = el("h3", "group", "文件夹 · " + data.total);
    for (const forward of [false, true]) {
      const btn = el("button", "btn icon-only");
      btn.append(icon(forward ? "chevron-right" : "chevron-left"));
      btn.title = forward ? "下一页文件夹" : "上一页文件夹";
      btn.setAttribute("aria-label", btn.title);
      btn.disabled = forward ? cursor.next == null : cursor.stack.length === 1;
      btn.onclick = () => turn(forward, "folders");
      if (cursor.next != null || cursor.stack.length > 1) title.append(btn);
    }
    images.append(title);
    render(data.items);
  }

  function progress(data) {
    meter.max = data.totalCandidates || 1;
    meter.value = data.scanned;
    get("checked").textContent = "已检查 " + data.scanned + " / " + data.totalCandidates + " 张" +
      (data.skipped ? " · 跳过 " + data.skipped : "");
  }

  async function read(type, force, signal) {
    const { query, world, browseNode } = state;
    const scope = state.mode === "conversation" && !world ? "conversation" : "all";
    const cursor = state.pages[type], current = cursor.stack.at(-1);
    const detailed = type === "images" && state.deep;
    const args = {
      scope, view: type, ...state[type], ...state.filters, limit: type === "folders" ? 24 : 48,
      ...(!world && browseNode !== root && { nodeId: browseNode.nodeId }),
      ...(query && { query }), ...(detailed && { searchIn: "all" }),
    };
    for (;;) {
      // A host notification may race a click or visibility resume. The
      // server binds even scope:all snapshots to the issuing conversation.
      if (cursor.snapshotId && options.confirmedHost) {
        await options.confirmedHost();
        signal.throwIfAborted();
      }
      const { offset } = current;
      const data = await call("list", {
        ...args, offset, ...(cursor.snapshotId ? { snapshotId: cursor.snapshotId } : force && { refresh: true }),
      }, signal);
      signal.throwIfAborted();
      cursor.snapshotId = data.snapshotId;
      // Never start a second forced generation when resuming a confirmed read.
      resume.force = false;
      cursor.next = data.nextOffset;
      cursor.after = current.before + data.items.length;
      if (detailed) {
        const { scanned, totalCandidates, skipped } = data;
        cursor.progress = { scanned, totalCandidates, skipped };
        progress(cursor.progress);
      }
      if (!detailed || data.items.length || cursor.next == null) return data;
      // Deep-search cursors count candidates, not hits. A bounded slice can
      // yield no rows. Only nonempty pages belong in the Back stack.
      if (!(cursor.next > offset) || !cursor.snapshotId) throw new Error("无效的扫描进度");
      current.offset = cursor.next;
    }
  }

  function results(data, matches) {
    const type = view(), cursor = state.pages[type];
    if (!state.world && state.mode === "folders" && data.breadcrumbs?.length) {
      state.path = data.breadcrumbs;
      const current = state.path.at(-1);
      if (state.browseNode !== root && current.nodeId === state.browseNode.nodeId) state.browseNode = current;
      controls();
    }
    if (data.conversationTotal && data.conversationNodeId && !state.world) {
      const all = get("all-in-thread");
      all.hidden = false;
      all.textContent = "查看此对话全部 " + data.conversationTotal + " 张 →";
      all.onclick = () => {
        const node = { nodeId: data.conversationNodeId, name: state.browseNode.name, kind: "conversation" };
        return go(location("folders", node, [root, node]));
      };
    }
    const unknown = get("unresolved");
    const unresolved = Math.max(0, ...[data.unresolvedCount, matches?.unresolvedCount].filter(Number.isSafeInteger));
    unknown.hidden = !unresolved;
    if (unresolved) unknown.textContent = unresolved + " 张图片的归属暂未确认，可在「全部图片」中查看。";
    if (matches?.items.length) {
      renderMatches(matches);
      images.append(el("h3", "group", "图片 · " + data.total));
    }
    render(data.items, type === "folders" && data.groupCounts);
    const { before } = cursor.stack.at(-1);
    const continued = state.deep && !data.scanComplete && cursor.next != null;
    const hasPrevious = cursor.stack.length > 1;
    pager.hidden = !(hasPrevious || data.nextOffset !== null);
    get("range").textContent = pager.hidden ? "" : continued ? "已找到 " + data.total + " 张 ·" :
      data.items.length ? (before + 1) + "–" + cursor.after + " / " + data.total : "共 " + data.total + " 张";
    previous.disabled = !hasPrevious;
    previous.hidden = continued && !hasPrevious;
    more.disabled = cursor.next == null;
    more.textContent = continued ? "继续检查" : "下一页";
    more.append(icon("chevron-right"));
    if (data.items.length) return;
    if (inThread() && state.mode === "conversation" && !data.conversationScoped) {
      message("尚未关联对话", "切换到有对话的窗口，或选择「全部图片」浏览资料库。");
    } else if (state.deep && before) {
      message("检查完成", "后续没有更多匹配图片。");
    } else if (state.query && local() && !state.world) {
      message("此范围没有匹配的图片", "保留关键词，扩大搜索范围。", () => changeScope(true), "搜索全部图片");
    } else if (state.query || Object.keys(state.filters).length) {
      message("没有匹配的图片", "尝试其他关键词，或清除当前筛选条件。", reset, "清除筛选");
    } else if (state.mode === "conversation") {
      message("当前对话还没有图片", "拖入图片或粘贴截图，即可无损保存并添加到输入框。");
    } else if (type === "folders" && unresolved) {
      message("没有可进入的目录", "查看全部图片，包含无法解析笔记的原件。", () => go(location("all")), "全部图片");
    } else message("这里还没有图片", "在对话辅栏投递图片，或使用 iris_inspect 归档本地原件。");
  }

  function invalidate() {
    dismissPreview();
    scroll.cancel();
    cancelRead();
    resume = undefined;
    previous.disabled = more.disabled = busy = true;
    pager.hidden = empty.hidden = scan.hidden = get("all-in-thread").hidden = get("unresolved").hidden = true;
    get("range").textContent = "";
    clearCards();
    controls();
  }

  function saveScroll() {
    return resume?.position ?? scroll.save();
  }
  async function load(force = false, position = { scrollTop: 0 }, focus) {
    invalidate();
    resume = { force, position, focus };
    if (paused) return;
    listing = new AbortController();
    const { signal } = listing;
    const type = view();
    images.setAttribute("aria-busy", "true");
    if (state.deep) {
      scan.hidden = stop.hidden = meter.hidden = false;
      stop.textContent = "停止";
      if (state.pages.images.progress) progress(state.pages.images.progress);
      else {
        get("checked").textContent = "已检查 0 / … 张";
        meter.removeAttribute("value");
      }
    }
    try {
      const mixed = state.query && (directory() || state.world);
      let data, matches;
      if (force && mixed) {
        // Two refreshes can reach the server in different request windows.
        // Finish the rebuild before taking the detailed-search snapshot.
        matches = await read("folders", true, signal);
        signal.throwIfAborted();
        data = await read(type, false, signal);
      } else {
        [data, matches] = await Promise.all([read(type, force, signal), mixed ? read("folders", false, signal) : null]);
      }
      if (signal.aborted) return;
      results(data, matches);
    } catch (err) {
      if (signal.aborted) return;
      listing.abort();
      if (err.code === "SNAPSHOT_EXPIRED" && !force) {
        notify?.("分页快照已过期，已返回第一页");
        return refresh(true);
      }
      clearCards();
      message("无法读取图库", "请检查资料库连接后重试。", () => refresh(true), "重新加载");
    } finally {
      if (signal === listing?.signal) {
        listing = resume = undefined;
        busy = false;
        scan.hidden = true;
        images.removeAttribute("aria-busy");
        scroll.restore(position, focus);
      }
    }
  }

  function refresh(force = false, keepAlternate = false) {
    if (!keepAlternate) state.alternate = null;
    state.pages = pages();
    return load(force);
  }
  function reset() {
    search.value = "";
    for (const key of filters) get(key).value = "";
    state.draft = state.query = "";
    state.world = state.deep = false;
    state.filters = {};
    return refresh();
  }
  function edited(event, keyword) {
    if (composing || event?.isComposing) return invalidate();
    state.alternate = null;
    if (keyword) {
      state.draft = search.value.trim();
      if (!state.draft) state.world = state.deep = false;
      // Sorting, faceting, history and refresh read only the committed query.
      if (!state.deep) state.query = state.draft;
    }
    state.filters = {};
    for (const key of filters) {
      const value = get(key).value.trim();
      if (value) state.filters[key] = value;
    }
    state.pages = pages();
    invalidate();
    if (state.deep && keyword) images.removeAttribute("aria-busy");
    else {
      resume = {};
      if (!paused) timer = setTimeout(() => load(), 240);
    }
  }
  function submit() {
    state.query = state.draft = search.value.trim();
    if (!state.query) state.world = state.deep = false;
    return refresh();
  }
  function turn(forward, type = view()) {
    const cursor = state.pages[type];
    if (busy || (forward ? cursor.next == null : cursor.stack.length === 1)) return;
    if (forward) cursor.stack.push({ offset: cursor.next, before: cursor.after });
    else cursor.stack.pop();
    return load();
  }

  get("conversation").hidden = !aux;
  get("scope").hidden = get("facets").hidden = get("gallery").hidden = false;
  for (const key of ["conversation", "all", "folders"]) {
    get(key).onclick = () => go(location(key));
  }
  get("back").onclick = back;
  get("up").onclick = () => openPath(state.path.length - 2);
  get("local").onclick = () => changeScope(false);
  get("world").onclick = () => changeScope(true);
  previous.onclick = () => turn(false);
  more.onclick = () => turn(true);
  toggle.onclick = () => filterPanel(get("filters").hidden);
  get("reset").onclick = reset;
  for (const key of ["grid", "list"]) get(key).onclick = () => {
    dismissPreview();
    const position = scroll.save();
    images.dataset.layout = key;
    pressed("grid", key === "grid");
    pressed("list", key === "list");
    if (!busy) scroll.restore(position);
  };
  sort.onchange = () => {
    state[view()].sortBy = sort.value;
    return refresh(false, true);
  };
  order.onclick = () => {
    const sorting = state[view()];
    sorting.order = sorting.order === "desc" ? "asc" : "desc";
    return refresh(false, true);
  };
  get("noteStatus").onchange = () => {
    const value = get("noteStatus").value;
    if (value) state.filters.noteStatus = value;
    else delete state.filters.noteStatus;
    return refresh();
  };
  for (const key of ["query", "project", "tag", "client"]) {
    const input = get(key);
    input.oncompositionstart = () => { composing = true; invalidate(); };
    input.oncompositionend = () => { composing = false; edited(null, key === "query"); };
    input.oninput = event => edited(event, key === "query");
    input.onkeydown = event => {
      if (event.key === "Enter" && !composing && !event.isComposing) return key === "query" ? submit() : refresh();
    };
  }
  deep.onchange = () => {
    state.deep = deep.checked;
    filterPanel(false, true);
    return refresh();
  };
  get("run-search").onclick = submit;
  stop.onclick = () => {
    if (!listing) return load();
    cancelRead();
    resume = undefined;
    images.removeAttribute("aria-busy");
    meter.hidden = true;
    const p = state.pages.images.progress;
    get("checked").textContent = "已停止 · " + (p?.scanned ?? 0) + "/" + (p?.totalCandidates ?? "…");
    stop.textContent = "继续检查";
  };

  function keyboard(event) {
    if (paused || event.isComposing || event.defaultPrevented || document.querySelector("dialog[open]")) return;
    if (event.key === "Escape" && !get("filters").hidden) {
      event.preventDefault();
      return filterPanel(false, true);
    }
    if (event.ctrlKey || event.metaKey) return;
    if (event.altKey && ["ArrowLeft", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      if (event.key === "ArrowLeft") return back();
      return openPath(state.path.length - 2);
    }
    if (event.key === "/" && !event.altKey && !event.target.matches("input, textarea, select, [contenteditable]")) {
      event.preventDefault();
      search.focus();
    }
  }
  function outside(event) {
    if (get("filters").hidden || event.target.closest("#facets,#filter-toggle")) return;
    if (!event.target.closest("button,input,select,textarea,a,[tabindex]")) event.preventDefault();
    filterPanel(false, true);
  }
  document.addEventListener("keydown", keyboard);
  document.addEventListener("pointerdown", outside);
  window.addEventListener("scroll", positionPanel);
  return {
    refresh, saveScroll,
    hostChanged() {
      history.length = 0;
      const next = show(home());
      hidden = false;
      return visibility() ?? next;
    },
    refreshSelection() { for (const card of cards.values()) card.refreshSelection?.(); },
    setHidden(value, previous) {
      hidden = value;
      if (hidden) filterPanel(false);
      if (previous) {
        if (resume) Object.assign(resume, { position: previous.position, focus: previous.focus });
        else scroll.restore(previous.position, previous.focus);
      }
      return visibility();
    },
    destroy() {
      dismissPreview();
      scroll.destroy();
      cancelRead();
      resume = undefined;
      document.removeEventListener("visibilitychange", visibility);
      document.removeEventListener("keydown", keyboard);
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("scroll", positionPanel);
      clearCards();
    },
  };
}
