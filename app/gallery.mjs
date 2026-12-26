import { bind, errorLabel, key, languageTag, msg, setText, t } from "./i18n.mjs";
import { el, formatBytes, icon } from "./ui.mjs";
import { imageMatrix } from "./coords.mjs";
import { bindPreview, dismissPreview } from "./hover-preview.mjs";
import * as pills from "./pills.mjs";
import { timestamp } from "../src/timestamp.mjs";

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
    if (blob.size > this.limit) throw new Error(t("图片超出缓存预算"));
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

export function createThumbnails(loadImage, { maxConcurrent = 4 } = {}) {
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 4) throw new RangeError("maxConcurrent");
  // One read and one object URL per visible SHA/tier, even across a search
  // result's folder mosaics and individual image tiles.
  const visible = new Set(), entries = new Map(), binding = new Map(), cache = new UrlCache();
  let paused = false, queued = false;
  function detach(cell) {
    const entry = binding.get(cell);
    if (!entry) return;
    binding.delete(cell);
    entry.cells.delete(cell);
    // A cancelled GIF read loses its explicit play consent as well.
    if (entry.meta || cell.item.format === "gif") cell.release?.();
    if (!entry.cells.size) {
      entries.delete(entry.key);
      entry.job?.abort();
      cache.drop(entry);
    }
  }
  function display(entry, cell) {
    return cell.show(entry.meta, cache.get(entry), () => detach(cell));
  }
  function attach(cell) {
    if (!cell.tier || binding.get(cell)?.meta) return;
    const { tier, item: { sha256 } } = cell, key = tier + sha256;
    let entry = entries.get(key);
    if (!entry) {
      entry = { key, tier, sha256, cells: new Set() };
      entries.set(key, entry);
    }
    binding.set(cell, entry);
    entry.cells.add(cell);
    if (entry.meta) display(entry, cell);
    else if (!entry.job) entry.done = false;
  }
  async function start(entry) {
    const { sha256, tier } = entry;
    const job = entry.job = new AbortController();
    const { signal } = job;
    try {
      const meta = await loadImage({ sha256, tier }, signal);
      if (signal.aborted) return;
      cache.put(entry, meta.blob, evicted => {
        entry.meta = null;
        for (const cell of entry.cells) cell.release?.(evicted);
      });
      entry.meta = meta;
      await Promise.all(Array.from(entry.cells, cell => display(entry, cell)));
    } catch (err) {
      if (signal.aborted) return;
      // A worker-confirmed Adam7 PNG gets one bounded native retry on an
      // image tile only. Mosaics never fetch originals, even on fallback.
      const hint = err.details;
      for (const cell of entry.cells) {
        if (cell.slot == null && tier === "thumb" && err.code === "IMAGE_UNSUPPORTED" &&
            cell.item.format === "png" && hint?.format === "png" && hint.browserPreviewEligible === true &&
            (!hint.sha256 || hint.sha256 === sha256) && previewTier({ ...cell.item, ...hint }) === "original") {
          detach(cell);
          cell.tier = "original";
          attach(cell);
        } else cell.failed();
      }
    } finally {
      // A preempted read may settle after this same entry has restarted.
      if (entry.job === job) {
        entry.done = true;
        entry.job = null;
        queueMicrotask(() => pump());
      }
    }
  }
  function pump(fill = false) {
    if (paused) return;
    const queues = [[], [], []]; // image, main cover, remaining covers
    let mainPending = false, active = 0, filling = 0;
    for (const entry of entries.values()) {
      if (entry.done) continue;
      let priority = 2;
      for (const { slot } of entry.cells) {
        if (slot === 0) mainPending = true;
        priority = Math.min(priority, slot == null ? 0 : slot === 0 ? 1 : 2);
      }
      // A shared read's priority follows its live subscribers, including
      // when all slots are occupied. Keep preempted subscribers bound
      // so the next available slot can retry without a new visibility event.
      if (!entry.job) queues[priority].push(entry);
      else if (!entry.meta) {
        if (priority === 2 && filling === 2) {
          entry.job.abort();
          entry.job = null;
        } else {
          active++;
          if (priority === 2) filling++;
        }
      }
    }
    for (const [i, queue] of queues.entries()) {
      for (const entry of queue) {
        if (active >= maxConcurrent || (i === 2 && (mainPending || filling >= 2))) return;
        // Let the entire IntersectionObserver batch register its main covers
        // before filling (the first folder might have a GIF as its lead).
        if (i === 2 && !fill) {
          if (!queued) {
            queued = true;
            queueMicrotask(() => { queued = false; pump(true); });
          }
          return;
        }
        active++;
        if (i === 2) filling++;
        start(entry);
      }
    }
  }
  function observe(card, inView) {
    if (inView) visible.add(card);
    else {
      visible.delete(card);
      // No bitmap to release when decoding is pending or the LRU already
      // evicted it. Retire only this card's dwell timer or canvas.
      card.dismiss?.();
    }
    if (paused) return;
    for (const cell of card.cells ?? [card]) (inView ? attach : detach)(cell);
    pump();
  }
  function reset() {
    for (const card of visible) card.dismiss?.();
    for (const cell of binding.keys()) detach(cell);
  }
  function pause(value) {
    if (paused === value) return;
    paused = value;
    if (value) return reset();
    for (const card of visible) for (const cell of card.cells ?? [card]) attach(cell);
    pump();
  }
  return { observe, pause, clear() { reset(); visible.clear(); } };
}

// Local calendar dates, not UTC and not fixed 24-hour windows. Only the
// label is relative: the key must still match a prior page after midnight.
const day = d => [d.getFullYear(), d.getMonth() + 1, d.getDate()].join("-");
const sizeLabels = { small: key("小图"), medium: key("中图"), large: key("大图") };
export function albumGroup({ groupKey, groupLabel, sortMs }, groupBy, now = Date.now()) {
  if (groupBy === "none") return { key: null, label: null };
  if (groupBy === "project") {
    const unassigned = t("未标记项目");
    if (groupKey === "unassigned") return { key: groupKey, label: unassigned };
    return { key: groupKey, label: groupLabel === unassigned ? t("{0}（项目名）", groupLabel) : groupLabel };
  }
  if (groupBy === "size") {
    const label = sizeLabels[groupKey];
    return { key: groupKey, label: label ? t(label) : groupLabel };
  }
  const date = new Date(sortMs);
  if (!Number.isFinite(sortMs) || !Number.isFinite(date.getTime())) return { key: "undated", label: t("未记录日期") };
  const key = day(date), today = new Date(now);
  if (key === day(today)) return { key, label: t("今天") };
  today.setDate(today.getDate() - 1);
  return { key, label: key === day(today) ? t("昨天") : date.toLocaleDateString(languageTag(), { dateStyle: "long" }) };
}

// Names without a descriptor come from the archive and are never translated.
export function folderName({ name, nameKey, nameMs }) {
  if (nameKey === "library") return t("图片资料库");
  if (nameKey === "unlinked") return t("未关联对话的本地图片");
  if (nameKey === "untitled") return t("未命名对话");
  if (nameKey === "dated" && Number.isFinite(nameMs)) {
    return t("{0}的对话", new Date(nameMs).toLocaleDateString(languageTag(), { month: "long", day: "numeric" }));
  }
  return name;
}

const formats = new Map();
function stamp(value, time = false) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return "—";
  const key = languageTag() + time;
  if (!formats.has(key)) formats.set(key, new Intl.DateTimeFormat(languageTag(),
    { dateStyle: "short", ...(time && { timeStyle: "short" }) }));
  return formats.get(key).format(ms);
}
function metric(item, field) {
  if (field === "bytes") return formatBytes(item.bytes);
  const ms = timestamp(["firstSeenAt", "fileMtime", "conversationActivity"].includes(field) ? item[field] : item.lastSeenAt);
  if (ms === null) return "—";
  const date = new Date(ms), year = date.getFullYear();
  const pad = n => String(n).padStart(2, "0");
  return (year === new Date().getFullYear() ? "" : String(year).padStart(4, "0") + "/") +
    pad(date.getMonth() + 1) + "/" + pad(date.getDate()) + " " +
    pad(date.getHours()) + ":" + pad(date.getMinutes()) +
    ((pills.getShowSeconds?.() ?? true) ? ":" + pad(date.getSeconds()) : "");
}

function mountImage(cover, item, { renderedSize, scale, exifOrientation }, url, revoke, failed, ready) {
  const img = el("img");
  img.alt = "";
  img.draggable = false;
  img.decoding = "async";
  const transform = { originalSize: item, renderedSize, scale, exifOrientation };
  const matrix = imageMatrix(transform);
  img.style.transform = "matrix(" + [...matrix.slice(0, 4), 0, 0].join(",") + ")";
  if (!matrix[0]) img.classList.add("swap");
  img.onload = () => {
    if (img.parentNode === cover) ready?.({ img, transform });
  };
  img.onerror = () => {
    if (img.parentNode !== cover) return;
    revoke();
    failed();
  };
  cover.replaceChildren(img);
  img.src = url;
  return img;
}

// A touch double tap may open the card before a synthetic dblclick.
function bindOpen(tile, main, select, open) {
  let handled;
  main.setAttribute("aria-pressed", "false");
  main.onclick = (event = {}) => {
    if (!select) {
      tile.dataset.selected = "true";
      main.setAttribute("aria-pressed", "true");
      return;
    }
    handled = select(tile, event);
    if (handled) return open();
  };
  main.ondblclick = () => {
    select?.cancel?.();
    if (!handled) return open();
  };
}

export function folderCard(item, { enter, select }) {
  const tile = el("article", "tile folder"), main = el("button", "tile-open");
  tile.dataset.id = item.nodeId;
  const open = () => enter(item);
  bindOpen(tile, main, select, open);
  const frame = el("span", "tile-frame"), mosaic = el("span", "tile-mosaic");
  const cells = (item.covers ?? []).slice(0, 4).map((image, slot) => {
    const cover = el("span", "tile-cover");
    mosaic.append(cover);
    const failed = () => cover.replaceChildren(image.format.toUpperCase());
    const tier = previewTier(image) === "thumb" ? "thumb" : null;
    if (!tier) failed();
    else cover.append(icon("image"));
    return {
      item: image, slot, tier, failed,
      show(meta, url, revoke) {
        const img = mountImage(cover, image, meta, url, revoke, failed);
        if (!slot) return img.decode?.().catch(() => {}); // onerror owns the placeholder
      },
      release() { cover.replaceChildren(icon("image")); },
    };
  });
  mosaic.dataset.size = String(cells.length);
  if (!cells.length) mosaic.append(icon("folder", 28));
  frame.append(mosaic);
  const info = el("span", "tile-meta");
  const label = el("bdi", "tile-title", () => folderName(item));
  bind(label, "title", () => folderName(item));
  const stats = el("span", "tile-info", msg("{0} 张 · {1}", item.count, () => stamp(item.activity)));
  bind(stats, "title", msg("最近活跃 · {0}", () => stamp(item.activity, true)));
  info.append(label, stats);
  if (item.conversationId) {
    const id = el("bdi", "folder-id", item.shortId);
    const thread = el("span", "folder-thread", msg("会话 ID："));
    thread.append(el("bdi", "", item.conversationId));
    id.title = thread.title = item.conversationId;
    info.append(id, thread);
  }
  if (item.current) info.append(el("span", "folder-current", msg("当前对话")));
  main.append(frame, info);
  tile.append(main);
  return { tile, cells, opener: main, titleEl: label, item, open, id: tile.dataset.id };
}

const titles = { "verified-1:1": key("1:1 已核验"), overview: key("仅概览") };
export function imageTitle(item) {
  const text = pills.formatPlaceholder(item, { showDimensions: false, showSeconds: pills.getShowSeconds?.() ?? true });
  const dot = text.lastIndexOf(".");
  if (dot <= 0) return text;
  const ext = text.slice(dot + 1).toLowerCase(), format = (item.image ?? item).format;
  if (ext !== format && !(format === "jpeg" && ext === "jpg")) return text;
  // The format is authoritative, but only an actual filename can be elided.
  // Literal titles and older, unproven display strings are never rewritten.
  return pills.resolvePillName(item).filenameTitle === true ? text.slice(0, dot).trimEnd() : text;
}

export function imageCard(item, {
  aux, open, call, notify, select, selection, toggleFull, thumbs, deletion, canDelete,
  sortBy = "lastSeenAt", album, groupKey = item.groupKey,
}) {
  const { sha256, format, width, height, noteStatus } = item;
  const name = () => imageTitle(item);
  const tile = el("article", "tile"), main = el("button", "tile-open");
  // Navigation and selection are per occurrence, the queue and cache per SHA.
  tile.dataset.id = groupKey ? groupKey + "\0" + sha256 : sha256;
  // The thumbnail may be released while the selection stays active. Keep
  // both indicators outside the replaceable bitmap, not in the URL cache.
  const frame = el("span", "tile-frame");
  const cover = el("span", "tile-cover");
  const queue = aux && el("button", "tile-queue"), regions = aux && el("span", "tile-regions");
  frame.append(cover);
  let preview, retired = false;
  const ready = bindPreview(main, item, name, () => preview);
  function refreshSelection() {
    const { canAttach, fullIndex, regionCount } = aux ? selection(sha256) : {};
    if (aux) {
      queue.hidden = queue.disabled = !canAttach;
      queue.textContent = String(fullIndex || "＋");
      queue.setAttribute("aria-pressed", String(!!fullIndex));
      bind(queue, "aria-label", () => t(fullIndex ? key("取消整图") : key("加入整图")) + " · " + name());
      regions.hidden = !regionCount;
      setText(regions, regionCount ? msg("{0}区", regionCount) : "");
    }
    bind(main, "aria-label", () => [name(), titles[noteStatus] && t(titles[noteStatus]),
      regionCount && t("{0} 个区域", regionCount)].filter(Boolean).join(" · "));
  }
  const view = () => { if (!retired) return open(sha256); };
  bindOpen(tile, main, select, view);
  main.append(frame);
  const titleEl = el("bdi", album ? "tile-chip" : "tile-title");
  let metricEl;
  if (album) main.append(titleEl);
  else {
    if (titles[noteStatus]) {
      const badge = el("span", "tile-badge", noteStatus === "overview" ? msg("概览") : "1:1");
      badge.dataset.level = noteStatus;
      if (noteStatus === "verified-1:1") badge.prepend(icon("check", 13));
      frame.append(badge);
    }
    frame.append(el("span", "tile-extra", width + "×" + height));
    const info = el("span", "tile-meta");
    const row = el("span", "tile-title-row"), stats = el("span", "tile-stats");
    row.append(titleEl, el("span", "tile-format", format === "jpeg" ? "JPG" : format.toUpperCase()));
    metricEl = el("span", "tile-info");
    stats.append(metricEl);
    if (Number.isSafeInteger(item.seenCount) && item.seenCount > 0) {
      stats.append(el("span", "tile-usage", msg("引用 {0} 次", item.seenCount)));
    }
    info.append(row, stats);
    if (item.hit) info.append(el("span", "tile-hit", item.hit.text));
    main.append(info);
  }
  function refreshDisplay() {
    setText(titleEl, name);
    if (metricEl) setText(metricEl, () => metric(item, sortBy));
    refreshSelection(); // Accessible names include the same placeholder as the title.
  }
  refreshDisplay();
  const actions = el("div", "tile-actions");
  function shortcut(glyph, label, run) {
    const control = el("button", "btn icon-only");
    control.type = "button";
    if (!album) bind(control, "title", msg(label));
    bind(control, "aria-label", msg(label));
    control.append(icon(glyph, album ? 14 : 16));
    if (run) control.onclick = async () => {
      if (retired) return;
      control.disabled = true;
      try { await run(); }
      catch (err) { notify(err.code || glyph === "folder" ? errorLabel(err.code || "REVEAL_FAILED") : t("{0}失败，请在详情中重试", t(label))); }
      finally {
        control.disabled = false;
        // Disabling Reveal blurs the button. Do not reclaim focus from a newer interaction.
        const active = document.activeElement;
        if (control === reveal && !retired && (!active || active === document.body || active === control)) {
          main.focus({ preventScroll: true });
        }
      }
    };
    actions.append(control);
    return control;
  }
  if (aux) shortcut("maximize", key("查看详情"), view);
  const reveal = shortcut("folder", key("打开原图位置"), async () => {
    const response = await call("reveal", { sha256 });
    notify(t(response?.mode === "folder" ? key("已打开所在文件夹") : key("已请求打开原图位置")));
  });
  let quick;
  function setDelete(enabled) {
    if (enabled !== true) {
      quick?.owner.abort();
      quick?.opener.remove();
      quick = null;
      return;
    }
    if (!deletion || retired || quick) return;
    const opener = shortcut("trash", key("快捷删除"));
    const owner = new AbortController();
    // Leave the opener focusable even while the preview is pending.
    const remove = (returnFocus = opener) => {
      if (owner.signal.aborted) return;
      dismissPreview();
      return deletion.open({ sha256, opener: returnFocus, returnFocus, signal: owner.signal });
    };
    quick = { opener, owner, remove };
    opener.setAttribute("aria-haspopup", "dialog");
    opener.onclick = () => remove();
  }
  setDelete(canDelete);
  tile.append(main, actions);
  if (aux) {
    queue.type = "button";
    queue.onclick = async () => {
      if (retired || !selection(sha256).canAttach) return;
      try { await toggleFull(item, preview); }
      catch { notify(t("添加失败，请重试")); }
    };
    tile.append(queue, regions);
  }
  function placeholder(text) {
    const note = el("span", "tile-placeholder");
    if (album) note.textContent = format.toUpperCase();
    else note.append(icon("image", 24), el("b", "", format.toUpperCase()), el("span", "", text));
    cover.replaceChildren(note);
  }
  const card = {
    item, tile, id: tile.dataset.id, sha256, opener: main, titleEl, album, open: view, reveal,
    refreshDisplay, refreshSelection, setDelete, tier: previewTier(item),
    get preview() { return preview; },
    remove: returnFocus => quick?.remove(returnFocus),
    dismiss: () => dismissPreview(main),
    retire() {
      retired = true;
      setDelete(false);
      dismissPreview(main);
      preview = undefined;
      main.onfocus = main.onpointerenter = main.onpointermove = null;
    },
    show(meta, url, revoke) {
      mountImage(cover, item, meta, url, revoke, card.failed, value => { preview = value; ready(); });
    },
    release(evicted) {
      preview = undefined;
      cover.replaceChildren();
      // Re-entering the viewport must never start an animation by itself.
      if (format === "gif") animate();
      else if (evicted) placeholder(formatBytes(item.bytes));
    },
    failed() { placeholder(msg("无法预览")); },
  };
  function animate() {
    card.tier = null;
    if (tile.querySelector(".tile-load")) return;
    const play = el("button", "tile-load btn", album ? "GIF" : msg("加载动画"));
    if (album) bind(play, "aria-label", msg("播放 GIF"));
    play.prepend(icon("play", 13));
    play.onclick = () => {
      if (retired) return;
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

export { createGallery } from "./explorer.mjs";
