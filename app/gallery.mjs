import { button, el, formatBytes, icon } from "./ui.mjs";
import { imageMatrix } from "./coords.mjs";

export function previewTier(item, animated = false) {
  if (item.browserPreviewEligible ?? item.nativePreviewEligible) {
    if (item.bytes > 4 * 1024 * 1024 || item.width * item.height > 8_000_000) return null;
    return item.format === "gif" && !animated ? "paused" : "original";
  }
  if (item.pixelOpsSupported === false || !["png", "jpeg"].includes(item.format)) return null;
  return "thumb";
}

// Object URLs live only while a card is visible. The hard byte budget also
// handles an unusually large viewport filled entirely with native previews.
export class UrlCache {
  #entries = new Map();
  #size = 0;
  constructor(limit = 64 * 1024 * 1024) { this.limit = limit; }
  get bytes() { return this.#size; }
  get(key) {
    const entry = this.#entries.get(key);
    if (entry) {
      this.#entries.delete(key);
      this.#entries.set(key, entry);
    }
    return entry?.url;
  }
  put(key, blob, onRelease) {
    this.drop(key);
    if (blob.size > this.limit) throw new Error("图片超出缓存预算");
    while (this.bytes + blob.size > this.limit) this.drop(this.#entries.keys().next().value, true);
    const url = URL.createObjectURL(blob);
    this.#entries.set(key, { url, size: blob.size, onRelease });
    this.#size += blob.size;
    return url;
  }
  drop(key, evicted = false) {
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#entries.delete(key);
    this.#size -= entry.size;
    URL.revokeObjectURL(entry.url);
    entry.onRelease?.(evicted);
  }
  clear() { for (const key of this.#entries.keys()) this.drop(key); }
}

export function createThumbnails(loadImage) {
  const visible = new Set(), pending = new Set(), jobs = new Map(), cache = new UrlCache();
  let paused = false;
  function pump() {
    while (!paused && jobs.size < 4 && pending.size) {
      const card = pending.values().next().value;
      pending.delete(card);
      if (!card.tier || cache.get(card) || jobs.has(card)) continue;
      const controller = new AbortController();
      jobs.set(card, controller);
      const { signal } = controller;
      loadImage({ sha256: card.item.sha256, tier: card.tier }, signal).then(meta => {
        if (signal.aborted) return;
        const url = cache.put(card, meta.blob, card.release);
        card.show(meta, url, () => cache.drop(card));
      }).catch(err => {
        if (signal.aborted) return;
        // Older v1 rows can be probed only by the image worker. A confirmed
        // Adam7 PNG gets exactly one bounded native retry, never a GIF autoplay.
        const hint = err.details;
        if (card.tier === "thumb" && err.code === "IMAGE_UNSUPPORTED" &&
            card.item.format === "png" && hint?.format === "png" && hint.browserPreviewEligible === true &&
            (!hint.sha256 || hint.sha256 === card.item.sha256) &&
            previewTier({ ...card.item, ...hint }) === "original") {
          card.tier = "original";
          pending.add(card);
          return;
        }
        card.failed();
      }).finally(() => {
        jobs.delete(card);
        if (signal.aborted && visible.has(card)) pending.add(card);
        pump();
      });
    }
  }
  function observe(card, inView) {
    if (inView) {
      visible.add(card);
      pending.add(card);
    } else {
      visible.delete(card);
      pending.delete(card);
      jobs.get(card)?.abort();
      cache.drop(card);
    }
    pump();
  }
  function pause(value) {
    paused = value;
    if (value) {
      for (const job of jobs.values()) job.abort();
      cache.clear();
    } else {
      for (const card of visible) pending.add(card);
      pump();
    }
  }
  function clear() {
    visible.clear();
    pending.clear();
    for (const job of jobs.values()) job.abort();
    cache.clear();
  }
  return { observe, pause, clear };
}

const time = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
const titles = { "verified-1:1": "1:1 已核验", overview: "仅概览", none: "无记录" };
function imageCard(item, { aux, open, call, notify, selection, toggleFull, thumbs }) {
  const { sha256, format, width, height, noteStatus } = item;
  const name = item.title || item.userTitle || item.aiTitle || item.originalNames?.[0] || sha256.slice(0, 12);
  const tile = el("article", "tile"), main = el("button", "tile-open");
  // The thumbnail may be released while the selection stays active. Keep
  // both indicators outside the replaceable bitmap, not in the URL cache.
  const frame = el("span", "tile-frame");
  const cover = el("span", "tile-cover");
  const number = el("span", "tile-number"), regions = el("span", "tile-regions");
  frame.append(cover);
  if (aux) frame.append(number, regions);
  let preview;
  function refreshSelection() {
    const { canAttach, fullIndex, regionCount } = aux ? selection(sha256) : {};
    const action = !canAttach ? "查看详情" : fullIndex ? "取消整图" : "加入整图";
    number.hidden = !fullIndex;
    number.textContent = fullIndex ? String(fullIndex) : "";
    regions.hidden = !regionCount;
    regions.textContent = regionCount ? regionCount + " 个区域" : "";
    main.title = action;
    main.setAttribute("aria-label", [action, name, titles[noteStatus], regions.textContent].filter(Boolean).join(" · "));
    if (canAttach) main.setAttribute("aria-pressed", String(!!fullIndex));
    else main.removeAttribute("aria-pressed");
  }
  refreshSelection();
  main.onclick = async () => {
    if (!aux || !selection(sha256).canAttach) return open(sha256);
    try { await toggleFull(item, preview); }
    catch { notify("添加失败，请重试"); }
  };
  const info = el("span", "tile-meta");
  const title = el("bdi", "tile-title", name);
  title.title = name;
  const stamp = item.lastSeenAt || item.fileMtime;
  const extra = item.projects?.[0] || (stamp ? time.format(new Date(stamp)) : "");
  info.append(title, el("span", "tile-info", format.toUpperCase() + " · " + width + " × " + height),
    el("span", "tile-extra", extra));
  info.title = formatBytes(item.bytes) + (stamp ? " · " + time.format(new Date(stamp)) : "");
  const badge = el("span", "tile-badge", titles[noteStatus]);
  badge.dataset.level = noteStatus;
  if (noteStatus !== "none") badge.prepend(icon(noteStatus === "overview" ? "layers" : "check", 13));
  info.append(badge);
  main.append(frame, info);
  const actions = el("div", "tile-actions");
  function shortcut(glyph, label, run) {
    const control = button(glyph, label, async () => {
      control.disabled = true;
      try { await run(); }
      catch { notify(label + "失败，请在详情中重试"); }
      finally { control.disabled = false; }
    });
    actions.append(control);
  }
  if (aux) shortcut("maximize", "查看详情", () => open(sha256));
  shortcut("folder", "打开原图位置", async () => {
    await call("reveal", { sha256 });
    notify("已请求打开原图位置");
  });
  tile.append(main, actions);
  function placeholder(text) {
    const note = el("span", "tile-placeholder");
    note.append(icon("image", 24), el("b", "", format.toUpperCase()), text);
    cover.replaceChildren(note);
  }
  const card = {
    item, tile, refreshSelection, tier: previewTier(item),
    show(meta, url, revoke) {
      const img = el("img");
      img.alt = "";
      img.draggable = false;
      img.decoding = "async";
      const { renderedSize, scale, exifOrientation } = meta;
      const transform = { originalSize: item, renderedSize, scale, exifOrientation };
      const matrix = imageMatrix(transform);
      img.style.transform = "matrix(" + [...matrix.slice(0, 4), 0, 0].join(",") + ")";
      if (!matrix[0]) img.classList.add("swap");
      img.onload = () => {
        if (img.parentNode === cover) preview = { img, transform };
      };
      img.onerror = () => {
        if (img.parentNode !== cover) return;
        revoke();
        card.failed();
      };
      cover.replaceChildren(img);
      img.src = url;
    },
    release(evicted) {
      preview = undefined;
      cover.replaceChildren();
      // Re-entering the viewport must never start an animation by itself.
      if (format === "gif") animate();
      else if (evicted) placeholder(formatBytes(item.bytes));
    },
    failed() { placeholder("无法预览"); },
  };
  function animate() {
    card.tier = null;
    if (tile.querySelector(".tile-load")) return;
    const play = el("button", "tile-load btn", "加载动画");
    play.prepend(icon("play", 13));
    play.onclick = () => {
      play.remove();
      card.tier = previewTier(item, true);
      thumbs.observe(card, true);
    };
    tile.append(play);
  }
  if (card.tier === "paused") animate();
  else if (!card.tier) placeholder(formatBytes(item.bytes));
  return card;
}

export function createGallery({ aux, call, loadImage, open, notify, selection, toggleFull }) {
  const get = id => document.getElementById(id);
  const images = get("images"), empty = get("empty"), search = get("query");
  const previous = get("previous"), more = get("more"), pages = get("pages");
  const thumbs = createThumbnails(loadImage);
  const cards = new Map();
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const card = cards.get(target);
      if (card) thumbs.observe(card, isIntersecting);
    }
  });
  let hidden = false;
  function visibility() { thumbs.pause(document.hidden || hidden); }
  document.addEventListener("visibilitychange", visibility);
  visibility();

  const filters = ["project", "client", "tag", "noteStatus"];
  const filterToggle = get("filter-toggle");
  let scope = aux ? "conversation" : "all";
  let next, busy, timer, listing;
  const history = [0];
  function args() {
    const request = { scope, offset: history.at(-1), limit: 48 };
    if (search.value.trim()) request.query = search.value.trim();
    if (!aux) {
      for (const key of [...filters, "sortBy"]) {
        const value = get(key).value.trim();
        if (value) request[key] = value;
      }
    }
    return request;
  }
  function reset() {
    search.value = "";
    for (const key of filters) get(key).value = "";
    get("sortBy").value = "lastSeenAt";
    refresh();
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
  async function load() {
    clearTimeout(timer);
    listing?.abort();
    listing = new AbortController();
    const { signal } = listing;
    const request = args();
    const count = filters.filter(key => request[key]).length;
    filterToggle.classList.toggle("active", count > 0);
    filterToggle.lastChild.textContent = count ? "筛选 · " + count : "筛选";
    const filtered = count || request.query;
    get("heading").textContent = filtered ? "筛选结果" : scope === "all" ? "全部图片" : "当前对话";
    get("range").textContent = "";
    get("count").textContent = "…";
    pages.hidden = empty.hidden = busy = true;
    clearCards();
    images.setAttribute("aria-busy", "true");
    try {
      const data = await call("list", request, signal);
      if (signal.aborted) return;
      get("count").textContent = data.total.toLocaleString("zh-CN");
      next = data.nextOffset;
      if (!data.items.length) {
        if (scope === "conversation" && !data.conversationScoped) {
          message("尚未关联对话", "切换到有对话的窗口，或选择「全部图片」浏览资料库。");
        } else if (filtered) message("没有匹配的图片", "尝试其他关键词，或清除当前筛选条件。", reset, "清除筛选");
        else if (scope === "conversation") message("当前对话还没有图片", "拖入图片或粘贴截图，即可无损保存并添加到输入框。");
        else message("资料库还没有图片", "在对话辅栏投递图片，或使用 iris_inspect 归档本地原件。");
        return;
      }
      for (const item of data.items) {
        const card = imageCard(item, { aux, open, call, notify, selection, toggleFull, thumbs });
        cards.set(card.tile, card);
        images.append(card.tile);
        observer.observe(card.tile);
      }
      get("range").textContent = (request.offset + 1) + "–" + (request.offset + data.items.length) + " / " + data.total;
      previous.disabled = history.length === 1;
      more.disabled = next == null;
      get("page").textContent = "第 " + history.length + " 页";
      pages.hidden = previous.disabled && more.disabled;
    } catch {
      if (signal.aborted) return;
      clearCards();
      message("无法读取图库", "请检查资料库连接后重试。", load, "重新加载");
    } finally {
      if (!signal.aborted) {
        listing = undefined;
        busy = false;
        images.removeAttribute("aria-busy");
      }
    }
  }
  function refresh() { history.length = 1; return load(); }
  function searchChanged() {
    listing?.abort();
    // Invalidate the old cursor synchronously, not when the debounce fires.
    history.length = 1;
    next = null;
    previous.disabled = more.disabled = busy = true;
    clearTimeout(timer);
    timer = setTimeout(refresh, 240);
  }
  function turn(forward) {
    if (busy || (forward ? next == null : history.length === 1)) return;
    if (forward) history.push(next);
    else history.pop();
    load();
    get("gallery").scrollIntoView({ block: "start" });
  }
  previous.onclick = () => turn(false);
  more.onclick = () => turn(true);
  more.append(icon("chevron-right"));
  function switcher(keys, apply) {
    for (const key of keys) get(key).onclick = () => {
      for (const k of keys) get(k).setAttribute("aria-pressed", String(k === key));
      apply(key);
    };
  }
  get("scope").hidden = !aux;
  get("facets").hidden = aux;
  if (aux) switcher(["conversation", "all"], key => { scope = key; refresh(); });
  else {
    switcher(["grid", "list"], key => { images.dataset.layout = key; });
    filterToggle.onclick = () => {
      const filters = get("filters");
      filters.hidden = !filters.hidden;
      filterToggle.setAttribute("aria-expanded", String(!filters.hidden));
    };
    get("reset").onclick = reset;
    get("sortBy").onchange = get("noteStatus").onchange = refresh;
    for (const key of ["project", "client", "tag"]) get(key).oninput = searchChanged;
  }
  search.oninput = searchChanged;
  search.onkeydown = event => { if (event.key === "Enter" && !event.isComposing) refresh(); };
  get("gallery").hidden = false;
  return {
    refresh,
    refreshSelection() { for (const card of cards.values()) card.refreshSelection(); },
    setHidden(value) { hidden = value; visibility(); },
    destroy() {
      listing?.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
      clearCards();
    },
  };
}
