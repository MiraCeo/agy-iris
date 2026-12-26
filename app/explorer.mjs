import { bind, errorLabel, key, msg, setText, t } from "./i18n.mjs";
import { albumGroup, createThumbnails, folderCard, folderName, imageCard } from "./gallery.mjs";
import { createAliasEditor } from "./governance.mjs";
import { createDesktop } from "./desktop.mjs";
import { dismissPreview } from "./hover-preview.mjs";
import { scrollState } from "./scroll-state.mjs";
import { composing as isComposing, el, icon } from "./ui.mjs";

const root = { kind: "root", name: key("资料库") };
const CURRENT = { kind: "current", name: key("当前对话") };
// A server-issued conversation (even one marked current) can be a project
// intersection. Never reinterpret its id or infer a parent for CURRENT.
const issued = ({ nodeId, name, nameKey, nameMs, kind, alias }) => ({ kind: "issued", type: kind, nodeId, name, nameKey, nameMs, alias });
const nodeName = node => node.kind === "issued" ? folderName(node) : t(node.name);
const groups = { projects: key("项目"), conversations: key("对话"), unlinked: key("未关联对话") };
const filters = ["project", "client", "tag", "noteStatus"];
const imageFields = {
  lastSeenAt: key("最近更新"), firstSeenAt: key("入库时间"), fileMtime: key("文件修改时间"),
  bytes: key("文件大小"), name: key("名称"), pixels: key("分辨率"),
};
const folderFields = { activity: key("最近活跃"), count: key("图片数量"), name: key("名称") };
const dateFields = { firstSeenAt: key("入库时间"), fileMtime: key("修改时间") };
const page = () => ({ stack: [{ offset: 0, before: 0 }] });
const pages = album => album ? { images: page() } : { images: page(), folders: page() };
const searchState = album => ({
  query: "", draft: "", deep: false, stopped: false, filters: {}, pages: pages(album), position: { scrollTop: 0 },
});

// Keep navigation data only. A history entry owns its cursors but never
// retains image bytes, DOM nodes, host identity or a reference to the queue.
function location(path, layout = "grid") {
  return {
    ...searchState(false), browseNode: path.at(-1), path, layout, world: false, alternate: null,
    images: { sortBy: "lastSeenAt", order: "desc" }, folders: { sortBy: "activity", order: "desc" },
  };
}
function tabs(aux) {
  return {
    folders: { current: location(aux ? [root, CURRENT] : [root]), backStack: [], forwardStack: [] },
    overview: { ...searchState(true), groupBy: "date", dateField: "firstSeenAt", sortBy: "firstSeenAt", order: "desc" },
  };
}

export function createGallery(options) {
  const { aux, call, loadImage, notify } = options;
  const get = id => document.getElementById(id);
  const images = get("images"), empty = get("empty"), search = get("query"), deep = get("deep");
  const previous = get("previous"), more = get("more"), pager = get("pages");
  const navRefresh = get("nav-refresh");
  const sort = get("sortBy"), order = get("order"), toggle = get("filter-toggle");
  const panel = get("facets"), scan = get("scan"), stop = get("stop"), meter = get("meter");
  const thumbs = createThumbnails(loadImage, { maxConcurrent: 3 });
  const cards = new Map();
  const editor = createAliasEditor(call, notify, refresh);
  let { aliases } = options;
  const scroll = scrollState(get, cards, positionPanel);
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const card = cards.get(target);
      if (card) thumbs.observe(card, isIntersecting);
    }
  });
  let { folders, overview } = tabs(aux);
  let state = folders.current, linked = false, revision = 0;
  let hidden = false, paused = false, busy = false, composing = false, timer, listing, resume;
  const desktopOptions = { ...options, paused: () => paused };
  const desktop = createDesktop(desktopOptions, cards, get("gallery-scroll"), editor, () => navRefresh.onclick());
  const { select } = desktop;
  const album = () => !!state.groupBy;
  const directory = () => !album() && (state.browseNode.kind === "root" || state.browseNode.type === "project");
  const view = () => directory() && !state.query ? "folders" : "images";
  const current = () => state.browseNode?.kind === "current";
  const inThread = () => !state.world && (current() || state.browseNode?.type === "conversation");
  const local = () => !album() && state.browseNode.kind !== "root";
  const pressed = (id, value) => get(id).setAttribute("aria-pressed", String(value));
  function sorting(type = view()) {
    if (!album()) return state[type];
    const { groupBy, dateField, sortBy, order } = state;
    if (groupBy === "project") return { sortBy: "project", order: "asc" };
    return { sortBy: groupBy === "size" ? "bytes" : groupBy === "date" ? dateField : sortBy, order };
  }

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
      desktop.suspend();
      dismissPreview();
      cancelRead();
    }
    // A settled page, stopped scan or unsubmitted draft has no work to
    // resume. load (not refresh) keeps every acknowledged cursor and offset.
    else if (resume) return load(resume);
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

  function updateNavRefresh() {
    // A stopped scan still blocks pagination (busy), but owns no pending
    // read. A local refresh must never retry a failed host identity check.
    navRefresh.disabled = Boolean(resume || composing || options.hostUnconfirmed?.());
  }
  function controls() {
    updateNavRefresh();
    const { browseNode, world, query, groupBy } = state;
    const count = Object.keys(state.filters).length;
    toggle.classList.toggle("active", state.deep || count > 0);
    bind(toggle, "aria-label", () => t("排序与筛选 · {0} 项筛选", count) + (state.deep ? t(" · 同时搜索详细笔记") : ""));
    setText(get("filter-label"), count ? msg("筛选 · {0}", count) : msg("筛选"));
    pressed("folders", !album());
    pressed("overview", album());
    get("trail").hidden = get("layout").hidden = get("project-field").hidden = get("client-field").hidden = album();
    get("grouping").hidden = !album();
    get("groupBy").value = groupBy ?? "date";
    get("sort-field").hidden = groupBy === "size" || groupBy === "project";
    order.hidden = groupBy === "project";
    // Keep the layout descriptor and its compact tile-style scope together.
    images.className = images.dataset.layout = album() ? "album" : state.layout;
    for (const key of ["grid", "list"]) pressed(key, state.layout === key);
    get("search-scope").hidden = !query || !local();
    pressed("local", !world);
    pressed("world", world);
    setText(get("local"), msg(current() || browseNode?.type === "conversation"
      ? key("此对话") : browseNode?.type === "project" ? key("此项目") : key("此目录")));
    bind(search, "placeholder", world || album() ? msg("搜索全部图片") : current() ? msg("搜索当前对话")
      : browseNode.kind === "root" ? msg("搜索文件夹、对话 ID 或图片") : msg("搜索“{0}”", () => nodeName(browseNode)));
    deep.disabled = !state.draft;
    deep.checked = state.deep;
    get("run-search").hidden = !state.deep && state.draft === query;
    setText(get("run-search"), msg(state.draft === query ? key("搜索") : key("按 Enter 搜索")));
    const fields = groupBy === "date" ? dateFields : view() === "folders" ? folderFields : inThread()
      ? { ...imageFields, conversationActivity: key("本对话最近记录") } : imageFields;
    const activeSort = sorting();
    if (!album() && !Object.hasOwn(fields, activeSort.sortBy)) activeSort.sortBy = "lastSeenAt";
    sort.replaceChildren(...Object.entries(fields).map(([key, label]) => {
      const option = el("option", "", msg(label));
      option.value = key;
      return option;
    }));
    sort.value = activeSort.sortBy;
    const asc = activeSort.order === "asc";
    order.textContent = asc ? "↑" : "↓";
    const instruction = msg(asc ? key("升序 · 切换到降序") : key("降序 · 切换到升序"));
    bind(order, "title", instruction);
    bind(order, "aria-label", instruction);
    get("back").disabled = !folders.backStack.length;
    get("forward").disabled = !folders.forwardStack.length;
    get("home").hidden = !aux || !(options.hasConversation?.() ?? linked);
    get("home").disabled = current();
    if (album()) return;
    get("up").disabled = state.path.length < 2;
    const crumbs = get("crumbs");
    crumbs.replaceChildren();
    state.path.forEach((node, i) => {
      const link = el("button", "", () => nodeName(node));
      bind(link, "title", () => nodeName(node));
      link.onclick = () => openPath(i);
      if (i) crumbs.append("›");
      if (i === state.path.length - 1) link.setAttribute("aria-current", "page");
      crumbs.append(link);
    });
    if (aliases && !world && browseNode.type === "conversation") editor.add(crumbs, browseNode, state.aliasRevision);
  }

  function show(target, jump = false) {
    state = target;
    if (!album()) folders.current = target;
    search.value = state.draft;
    for (const key of filters) get(key).value = state.filters[key] ?? "";
    filterPanel(false);
    composing = false;
    return load({ position: state.position, jump });
  }
  function switchTab(toAlbum) {
    if (toAlbum === album()) return;
    state.position = saveScroll();
    return show(toAlbum ? overview : folders.current);
  }
  // Move ownership of a whole location, including both mixed cursors and
  // the alternate scope. The active location is never also in either stack.
  function remember(stack, position = saveScroll()) {
    state.position = position;
    if (stack.length === 50) stack.shift();
    // The inactive Overview tab remains editable after a Viewer jump.
    // Back owns a separate snapshot and the displaced Folders location.
    stack.push(album() ? { returnTab: "overview", overview: structuredClone(state), priorFolder: folders.current } : state);
  }
  function go(path) {
    const node = path.at(-1);
    if (album() || (node.kind === state.browseNode.kind && node.nodeId === state.browseNode.nodeId)) return;
    remember(folders.backStack);
    folders.forwardStack.length = 0;
    return show(location(path, state.layout));
  }
  function travel(forward) {
    if (album()) return;
    const { backStack, forwardStack } = folders;
    const target = (forward ? forwardStack : backStack).pop();
    if (!target) return;
    remember(forward ? backStack : forwardStack);
    if (target.returnTab === "overview") {
      folders.current = target.priorFolder;
      overview = target.overview;
      return show(overview);
    }
    return show(target);
  }
  function openPath(i) {
    if (i >= 0 && i < state.path.length - 1) return go(state.path.slice(0, i + 1));
  }
  function enter(item) {
    return go([...(state.world ? [root] : state.path), issued(item)]);
  }
  function changeScope(world) {
    if (album() || state.world === world) return;
    // The same query has two independent cursors. Switching to the library
    // must not send a conversation-only sort there, or lose our local page.
    const next = state.alternate;
    state.alternate = { pages: state.pages, images: state.images, stopped: state.stopped, position: saveScroll() };
    state.world = world;
    state.stopped = !!next?.stopped;
    state.images = next?.images ?? { ...state.images };
    state.pages = next?.pages ?? pages();
    return load({ position: next?.position });
  }

  function message(title, hint, action, label) {
    empty.hidden = false;
    const art = el("span", "illustration");
    art.append(icon(action ? "search" : "image", 32));
    empty.replaceChildren(art, el("strong", "", msg(title)), el("p", "", typeof hint === "function" ? hint : msg(hint)));
    if (action) {
      const btn = el("button", "btn", msg(label));
      btn.onclick = action;
      empty.append(btn);
    }
  }
  function clearCards() {
    desktop.reset();
    observer.disconnect();
    for (const card of cards.values()) card.retire?.();
    thumbs.clear();
    cards.clear();
    images.replaceChildren();
  }
  function render(items, counts, aliasRevision) {
    const now = Date.now(), cursor = state.pages.images;
    let group, key;
    for (const item of items) {
      // The server groups before pagination. Insert headings at boundaries
      // without reordering this page or a mixed search result.
      if (album()) {
        const groupBy = state.groupBy;
        const heading = albumGroup(item, groupBy, now);
        key = heading.key;
        if (key != null && key !== group) {
          const continued = group === undefined && cursor.stack.at(-1).previousGroup === key;
          images.append(el("h3", "group", () => albumGroup(item, groupBy, now).label + (continued ? t("（续）") : "")));
          group = key;
        }
        cursor.lastGroup = key;
      } else if (counts && item.group && item.group !== group) {
        group = item.group;
        images.append(el("h3", "group", () => t(groups[item.group]) + " " + counts[item.group]));
      }
      const card = item.nodeId ? folderCard(item, { enter, select })
        : imageCard(item, { ...desktopOptions, select, sortBy: sorting("images").sortBy, thumbs, album: album(), groupKey: key });
      if (aliases && item.nodeId && item.kind === "conversation" && Number.isSafeInteger(aliasRevision) && aliasRevision >= 0) {
        card.aliasRevision = aliasRevision;
        editor.add(card.tile, item, aliasRevision);
      }
      cards.set(card.tile, card);
      images.append(card.tile);
      observer.observe(card.tile);
    }
  }
  function renderMatches(data) {
    const cursor = state.pages.folders;
    const title = el("h3", "group", msg("文件夹 · {0}", data.total));
    for (const forward of [false, true]) {
      const btn = el("button", "btn icon-only");
      btn.append(icon(forward ? "chevron-right" : "chevron-left"));
      const label = msg(forward ? key("下一页文件夹") : key("上一页文件夹"));
      bind(btn, "title", label);
      bind(btn, "aria-label", label);
      btn.disabled = forward ? cursor.next == null : cursor.stack.length === 1;
      btn.onclick = () => turn(forward, "folders");
      if (cursor.next != null || cursor.stack.length > 1) title.append(btn);
    }
    images.append(title);
    render(data.items, null, data.aliasRevision);
  }

  function progress(data) {
    meter.max = data.totalCandidates || 1;
    meter.value = data.scanned;
    setText(get("checked"), () => t("已检查 {0} / {1} 张", data.scanned, data.totalCandidates) +
      (data.skipped ? t(" · 跳过 {0}", data.skipped) : ""));
  }

  async function read(type, force, signal) {
    const { query, world, browseNode } = state;
    const scope = current() && !world ? "conversation" : "all";
    const cursor = state.pages[type], entry = cursor.stack.at(-1);
    const detailed = type === "images" && state.deep;
    const args = {
      scope, view: type, ...sorting(type), ...state.filters, limit: type === "folders" ? 24 : 48,
      ...(album() && { groupBy: state.groupBy }),
      ...(!world && browseNode?.kind === "issued" && { nodeId: browseNode.nodeId }),
      ...(query && { query }), ...(detailed && { searchIn: "all" }),
    };
    for (;;) {
      // A host notification may race a click or visibility resume. The
      // server binds even scope:all snapshots to the issuing conversation.
      // The first page also creates a host-bound snapshot. After a failed
      // identity check it must wait for recovery just like a continuation.
      const recovering = options.hostUnconfirmed?.();
      if ((cursor.snapshotId || recovering) && options.confirmedHost) {
        await options.confirmedHost();
        signal.throwIfAborted();
        if (recovering) controls();
      }
      const { offset } = entry;
      const data = await call("list", {
        ...args, offset, ...(cursor.snapshotId ? { snapshotId: cursor.snapshotId } : force && { refresh: true }),
      }, signal);
      signal.throwIfAborted();
      cursor.snapshotId = data.snapshotId;
      // Never start a second forced generation when resuming a confirmed read.
      resume.force = false;
      cursor.next = data.nextOffset;
      cursor.after = entry.before + data.items.length;
      if (detailed) {
        const { scanned, totalCandidates, skipped } = data;
        cursor.progress = { scanned, totalCandidates, skipped };
        progress(cursor.progress);
      }
      if (!detailed || data.items.length || cursor.next == null) return data;
      // Deep-search cursors count candidates, not hits. A bounded slice can
      // yield no rows. Only nonempty pages belong in the Back stack.
      if (!(cursor.next > offset) || !cursor.snapshotId) throw new Error(t("无效的扫描进度"));
      entry.offset = cursor.next;
    }
  }

  function canonicalPath(data) {
    if (state.world || state.browseNode?.kind !== "issued" ||
        data.breadcrumbs?.at(-1)?.nodeId !== state.browseNode.nodeId) return;
    state.path = [root, ...data.breadcrumbs.slice(1).map(issued)];
    state.browseNode = state.path.at(-1);
    state.aliasRevision = data.aliasRevision;
    return true;
  }
  function results(data, matches) {
    const type = view(), cursor = state.pages[type];
    if (current() && !state.world) {
      linked = !!data.conversationScoped;
      controls();
    } else if (canonicalPath(data)) controls();
    if (state.browseNode?.kind === "issued" && data.conversationTotal && data.conversationNodeId && !state.world) {
      const all = get("all-in-thread");
      all.hidden = false;
      setText(all, msg("查看此对话全部 {0} 张 →", data.conversationTotal));
      all.onclick = () => {
        const node = { ...state.browseNode, nodeId: data.conversationNodeId, kind: "conversation" };
        return go([root, issued(node)]);
      };
    }
    const unknown = get("unresolved");
    const unresolved = Math.max(0, ...[data.unresolvedCount, matches?.unresolvedCount].filter(Number.isSafeInteger));
    unknown.hidden = album() || !unresolved;
    if (!unknown.hidden) setText(unknown, msg("{0} 张图片的归属暂未确认，可在「总览」中查看。", unresolved));
    if (matches?.items.length) {
      renderMatches(matches);
      images.append(el("h3", "group", msg("图片 · {0}", data.total)));
    }
    render(data.items, type === "folders" && data.groupCounts, data.aliasRevision);
    const { before } = cursor.stack.at(-1);
    const continued = state.deep && !data.scanComplete && cursor.next != null;
    const hasPrevious = cursor.stack.length > 1;
    pager.hidden = !(hasPrevious || data.nextOffset !== null);
    setText(get("range"), pager.hidden ? "" : continued ? msg("已找到 {0} 张 ·", data.total) :
      data.items.length ? (before + 1) + "–" + cursor.after + " / " + data.total : msg("共 {0} 张", data.total));
    previous.disabled = !hasPrevious;
    previous.hidden = continued && !hasPrevious;
    more.disabled = cursor.next == null;
    setText(more, msg(continued ? key("继续检查") : key("下一页")));
    more.append(icon("chevron-right"));
    if (data.items.length) return;
    if (current() && !state.world && !linked) {
      message(key("尚未关联对话"), key("可返回资料库浏览历史图片"), () => go([root]), key("返回资料库"));
    } else if (state.deep && before) {
      message(key("检查完成"), key("后续没有更多匹配图片。"));
    } else if (state.query && local() && !state.world) {
      message(key("此范围没有匹配的图片"), key("保留关键词，扩大搜索范围。"), () => changeScope(true), key("搜索全部图片"));
    } else if (state.query || Object.keys(state.filters).length) {
      message(key("没有匹配的图片"), key("尝试其他关键词，或清除当前筛选条件。"), reset, key("清除筛选"));
    } else if (current()) {
      message(key("当前对话还没有图片"), key("拖入图片或粘贴截图即可添加"));
    } else if (type === "folders" && unresolved) {
      message(key("没有可进入的目录"), key("总览包含无法解析笔记的原件。"), () => switchTab(true), key("总览"));
    } else message(key("这里还没有图片"), key("在对话辅栏投递图片，或使用 iris_inspect 归档本地原件。"));
  }

  function invalidate(nextRead) {
    revision++;
    dismissPreview();
    scroll.cancel();
    cancelRead();
    resume = nextRead;
    previous.disabled = more.disabled = busy = true;
    if (!nextRead?.preserve) clearResults();
    controls();
  }
  function clearResults() {
    pager.hidden = empty.hidden = scan.hidden = get("all-in-thread").hidden = get("unresolved").hidden = true;
    get("all-in-thread").onclick = null;
    get("range").textContent = "";
    images.removeAttribute("aria-busy");
    clearCards();
  }

  function saveScroll() {
    return resume?.position ?? scroll.save();
  }
  function showStopped() {
    options.onHasItems?.(false);
    images.removeAttribute("aria-busy");
    scan.hidden = stop.hidden = false;
    meter.hidden = true;
    const p = state.pages.images.progress;
    setText(get("checked"), msg("已停止 · {0}/{1}", p?.scanned ?? 0, p?.totalCandidates ?? "…"));
    setText(stop, msg("继续检查"));
  }
  async function load({ force = false, position = { scrollTop: 0 }, focus, jump = false, preserve = false } = {}) {
    invalidate(state.stopped ? undefined : { force, position, focus, jump, preserve });
    if (state.stopped) {
      showStopped();
      scroll.restore(position, focus);
      return;
    }
    if (paused) return;
    listing = new AbortController();
    const { signal } = listing;
    const type = view();
    let deferred = false;
    if (!preserve) images.setAttribute("aria-busy", "true");
    if (state.deep) {
      scan.hidden = stop.hidden = meter.hidden = false;
      setText(stop, msg("停止"));
      if (state.pages.images.progress) progress(state.pages.images.progress);
      else {
        setText(get("checked"), msg("已检查 {0} / {1} 张", 0, "…"));
        meter.removeAttribute("value");
      }
    }
    try {
      const mixed = !album() && state.query && (directory() || state.world);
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
      // Only unfiltered membership can prove that a folder disappeared.
      // Walk the issued path, not a project name or a synthesized node id.
      if (data.nodeMissing && !state.world && state.browseNode?.kind === "issued") {
        canonicalPath(data);
        // Ordinary invalidations (notably deletion) already have a receipt
        // whose recovery instructions must survive the parent walk.
        if (jump) notify?.(t("该文件夹已不可用。"));
        state.path = state.path.slice(0, -1);
        state.browseNode = state.path.at(-1);
        return refresh(false, local());
      }
      // Keep the old page mounted throughout a metadata read. In particular,
      // the click that blurred a rename input may select a different card.
      // A second F2 in the meantime owns its draft until it closes.
      if (preserve && deferReload(reloadMetadata)) { deferred = true; return; }
      const snapshot = preserve && desktop.capture(focus);
      if (preserve) clearResults();
      results(data, matches);
      if (snapshot) focus = desktop.restore(snapshot) ?? (snapshot.focusId ? search : focus);
    } catch (err) {
      if (signal.aborted) return;
      listing.abort();
      // Only the first unfiltered read of a freshly issued Viewer target
      // may interpret invalid params as an evicted token. Never retry root.
      if (jump && state.browseNode.kind === "issued" && String(err.code) === "-32602") {
        notify?.(t("该文件夹已不可用。"));
        return show(location([root], state.layout));
      }
      if (err.code === "SNAPSHOT_EXPIRED" && !force) {
        notify?.(t("分页快照已过期，已返回第一页"));
        return refresh(true);
      }
      clearResults();
      if (options.hostUnconfirmed?.()) {
        message(key("尚未确认当前对话"), key("请重新确认对话后再浏览图库。"), () => refresh(true), key("重新确认"));
      } else message(key("无法读取图库"), () => errorLabel(err.code, "请检查资料库连接后重试。"), () => refresh(true), key("重新加载"));
    } finally {
      if (signal === listing?.signal) {
        listing = resume = undefined;
        updateNavRefresh();
        busy = false;
        scan.hidden = true;
        images.removeAttribute("aria-busy");
        options.onHasItems?.(cards.size > 0);
        if (!deferred) scroll.restore(position, focus);
      }
    }
  }

  function refresh(force = false, keepAlternate = false) {
    if (!album() && !keepAlternate) state.alternate = null;
    state.stopped = false;
    state.pages = pages(album());
    return load({ force });
  }
  function deferReload(fn) {
    const ticket = revision;
    return options.edits?.defer?.(() => { if (ticket === revision) return fn(); });
  }
  function reloadMetadata() {
    return load({ preserve: true, position: saveScroll() });
  }
  function reset() {
    search.value = "";
    for (const key of filters) get(key).value = "";
    state.draft = state.query = "";
    if (!album()) state.world = false;
    state.deep = false;
    state.filters = {};
    return refresh();
  }
  function edited(event, keyword) {
    if (composing || event?.isComposing) return;
    if (keyword) {
      state.draft = search.value.trim();
      if (!state.draft) {
        if (!album()) state.world = false;
        state.deep = false;
      }
      // Sorting, faceting, history and refresh read only the committed query.
      if (state.deep) {
        desktop.reset();
        return controls();
      }
      state.query = state.draft;
    }
    if (!album()) state.alternate = null;
    state.filters = {};
    for (const key of filters) {
      if (album() && (key === "project" || key === "client")) continue;
      const value = get(key).value.trim();
      if (value) state.filters[key] = value;
    }
    state.stopped = false;
    state.pages = pages(album());
    invalidate({});
    if (!paused) timer = setTimeout(() => load(), 240);
  }
  function submit() {
    state.query = state.draft = search.value.trim();
    if (!state.query) {
      if (!album()) state.world = false;
      state.deep = false;
    }
    return refresh();
  }
  function turn(forward, type = view()) {
    const cursor = state.pages[type];
    if (busy || (forward ? cursor.next == null : cursor.stack.length === 1)) return;
    if (forward) cursor.stack.push({ offset: cursor.next, before: cursor.after, previousGroup: cursor.lastGroup });
    else cursor.stack.pop();
    return load();
  }

  get("scope").hidden = get("facets").hidden = get("gallery").hidden = false;
  get("folders").onclick = () => switchTab(false);
  get("overview").onclick = () => switchTab(true);
  get("back").onclick = () => travel(false);
  get("forward").onclick = () => travel(true);
  get("up").onclick = () => !album() && openPath(state.path.length - 2);
  get("home").onclick = () => !get("home").hidden && go([root, CURRENT]);
  navRefresh.onclick = () => {
    updateNavRefresh();
    if (!navRefresh.disabled) return refresh(true, true);
  };
  get("local").onclick = () => changeScope(false);
  get("world").onclick = () => changeScope(true);
  previous.onclick = () => turn(false);
  more.onclick = () => turn(true);
  toggle.onclick = () => filterPanel(get("filters").hidden);
  get("reset").onclick = reset;
  for (const key of ["grid", "list"]) get(key).onclick = () => {
    if (album() || key === state.layout) return;
    options.edits?.cancel();
    desktop.close();
    dismissPreview();
    const position = scroll.save();
    images.className = images.dataset.layout = state.layout = key;
    pressed("grid", key === "grid");
    pressed("list", key === "list");
    if (!busy) scroll.restore(position);
  };
  get("groupBy").onchange = () => {
    state.groupBy = get("groupBy").value;
    state.order = "desc";
    return refresh();
  };
  sort.onchange = () => {
    if (state.groupBy === "date") state.dateField = sort.value;
    else if (album()) state.sortBy = sort.value;
    else state[view()].sortBy = sort.value;
    return refresh(false, true);
  };
  order.onclick = () => {
    const target = album() ? state : state[view()];
    target.order = target.order === "desc" ? "asc" : "desc";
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
    input.oncompositionstart = () => {
      composing = true;
      if (!state.deep || key !== "query") invalidate();
      else updateNavRefresh();
    };
    input.oncompositionend = () => { composing = false; edited(null, key === "query"); };
    input.oninput = event => edited(event, key === "query");
    input.onkeydown = event => {
      if (event.key === "Enter" && !event.repeat && !composing && !isComposing(event)) return key === "query" ? submit() : refresh();
    };
  }
  deep.onchange = () => {
    state.deep = deep.checked;
    filterPanel(false, true);
    return refresh();
  };
  get("run-search").onclick = submit;
  stop.onclick = () => {
    if (state.stopped) {
      state.stopped = false;
      return load();
    }
    if (!listing) return;
    // A top-bar refresh may still be waiting on its identity preflight.
    // Stopping is a newer user decision even without a navigation.
    revision++;
    cancelRead();
    if (resume?.preserve) clearResults();
    resume = undefined;
    updateNavRefresh();
    state.stopped = true;
    showStopped();
  };

  function keyboard(event) {
    const { key, altKey, ctrlKey, metaKey, shiftKey } = event;
    if (paused || isComposing(event) || event.defaultPrevented || document.querySelector("dialog[open]") ||
        (event.repeat && (altKey || ctrlKey || metaKey || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key)))) return;
    const alt = altKey && !ctrlKey && !metaKey, cmd = metaKey && !ctrlKey && !altKey;
    if (!get("filters").hidden && (key === "Escape" || (alt && key === "ArrowLeft"))) {
      if (key === "Escape" && desktop.menuOpen) return desktop.keyboard(event, toggle);
      event.preventDefault();
      return filterPanel(false, true);
    }
    if (desktop.keyboard(event)) return;
    if (!album() && ((alt && ["ArrowLeft", "ArrowRight", "ArrowUp"].includes(key)) ||
        (cmd && ["[", "]", "ArrowUp"].includes(key)))) {
      event.preventDefault();
      if (key !== "ArrowUp") return travel(key === "ArrowRight" || key === "]");
      return openPath(state.path.length - 2);
    }
    const find = (ctrlKey || metaKey) && !altKey && !shiftKey && key.toLowerCase() === "f";
    if (find || (key === "/" && !altKey && !ctrlKey && !metaKey)) {
      event.preventDefault();
      search.focus();
      if (find) search.select();
    }
  }
  function outside(event) {
    if (get("filters").hidden || event.target.closest("#facets,#filter-toggle")) return;
    if (desktop.menuOpen && event.target.closest(".tile-menu")) return;
    if (event.type === "focusin") return filterPanel(false);
    if (!event.target.closest("button,input,select,textarea,a,[tabindex]")) event.preventDefault();
    filterPanel(false, true);
  }
  document.addEventListener("keydown", keyboard);
  document.addEventListener("pointerdown", outside);
  document.addEventListener("focusin", outside);
  window.addEventListener("scroll", positionPanel);
  return {
    pointer: desktop.pointer,
    setGesture(value) { desktopOptions.gesture = value; },
    get revision() { return revision; },
    refresh(force) {
      // An upload refreshes live results only. The other scope may own
      // a paused scan too, including its exact unconsumed page and progress.
      if (!force && (state.stopped || deferReload(() => this.refresh()))) return;
      return refresh(force, !force && state.alternate?.stopped);
    },
    saveScroll,
    openFolder(target, previous) {
      const node = target.kind === "current" ? CURRENT : issued(target.kind === "unlinked"
        ? { ...target, nameKey: "unlinked" } : target);
      const here = state.browseNode;
      if (!album() && here.kind === node.kind && here.nodeId === node.nodeId &&
          !state.world && !state.query && !state.draft && !state.deep && !Object.keys(state.filters).length &&
          state.pages.images.stack.length === 1 && state.images.sortBy === "lastSeenAt" && state.images.order === "desc") {
        return this.setHidden(false, previous);
      }
      // The old DOM has no geometry while hidden. Install the destination
      // before resuming reads; the old return frame belongs only to Back.
      remember(folders.backStack, previous?.position ?? state.position);
      folders.forwardStack.length = 0;
      const loading = show(location([root, node], folders.current.layout), node.kind === "issued");
      return paused ? this.setHidden(false) : loading;
    },
    recordsDeleted() {
      editor.close();
      // Invalidate all occurrences (mosaics and project duplicates), not
      // just the tile used to open the viewer. load() walks missing nodes.
      return this.metadataChanged(true);
    },
    metadataChanged(keepStopped = false) {
      // All snapshots freeze membership and ordering, even those tucked
      // behind Back, the other search scope, or the inactive tab.
      function rewind(target) {
        if (target.returnTab === "overview") {
          rewind(target.overview);
          return rewind(target.priorFolder);
        }
        const old = target.pages;
        target.pages = pages(!!target.groupBy);
        // Keep ordinary page offsets on the live page, never a frozen
        // snapshot ID. Deep cursors count scan candidates and must restart.
        if (!keepStopped && !paused && target === state && !target.deep) {
          for (const type of Object.keys(target.pages)) target.pages[type].stack = old[type].stack;
        }
        target.position = { scrollTop: 0 };
        if (!keepStopped) target.stopped = false;
        if (target.alternate) rewind(target.alternate);
      }
      for (const target of [overview, folders.current, ...folders.backStack, ...folders.forwardStack]) {
        rewind(target);
      }
      if (keepStopped) return load();
      if (!deferReload(reloadMetadata)) return reloadMetadata();
    },
    setAliases(enabled) {
      aliases = enabled;
      editor.close();
      return load({ position: saveScroll() });
    },
    setDelete(enabled) {
      if (desktopOptions.canDelete === enabled) return;
      desktopOptions.canDelete = enabled;
      for (const card of cards.values()) card.setDelete?.(enabled);
      desktop.update();
    },
    setMetadata(enabled) {
      desktopOptions.metadata = enabled;
      if (!enabled) options.edits?.cancel();
      desktop.update();
    },
    hostChanged() {
      editor.close();
      ({ folders, overview } = tabs(aux));
      linked = false;
      return show(folders.current);
    },
    refreshSelection() {
      for (const card of cards.values()) card.refreshSelection?.();
      desktop.update();
    },
    refreshDisplay() {
      for (const card of cards.values()) card.refreshDisplay?.();
    },
    setHidden(value, previous) {
      get("gallery").hidden = hidden = value;
      if (hidden) filterPanel(false);
      if (previous) {
        if (resume) Object.assign(resume, { position: previous.position, focus: previous.focus });
        else scroll.restore(previous.position, previous.focus);
      }
      return visibility();
    },
    destroy() {
      revision++;
      editor.close();
      dismissPreview();
      scroll.destroy();
      cancelRead();
      resume = undefined;
      document.removeEventListener("visibilitychange", visibility);
      document.removeEventListener("keydown", keyboard);
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("scroll", positionPanel);
      clearCards();
      desktop.destroy();
    },
  };
}
