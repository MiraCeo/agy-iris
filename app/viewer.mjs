import { bind, errorLabel, key, languageTag, msg, setText, t } from "./i18n.mjs";
import { displayBoxToOrigRect, displaySize, imageMatrix, origRectToDisplayRect } from "./coords.mjs";
import { createMetadataPanel } from "./governance.mjs";
import { createDeleteControl } from "./delete.mjs";
import { imageTitle } from "./gallery.mjs";
import { formatPillLabel, formatQueueName, makePill } from "./pills.mjs";
import { el, icon } from "./ui.mjs";

const node = (tag, cls, text) => {
  const el = document.createElement(tag);
  if (cls) el.className = "viewer-" + cls;
  if (text != null) setText(el, text);
  return el;
};
const div = (cls, text) => node("div", cls, text);
const clamp = (value, lo, hi) => Math.max(lo, Math.min(value, hi));
const date = stamp => stamp ? new Date(stamp).toLocaleString(languageTag(), { hour12: false }) : "—";
const level = status => t(status === "verified-1:1" ? key("1:1 已核验") : status === "overview" ? key("概览") : key("暂无观察"));
const coords = box => box && box !== "full" ? "(" + box.x + ", " + box.y + ") · " + box.w + " × " + box.h : t("整图");

function button(label, glyph, action, compact = false) {
  const el = node("button");
  el.type = "button";
  bind(el, "title", msg(label));
  bind(el, "aria-label", msg(label));
  el.className = compact ? "btn icon-only" : "btn";
  if (glyph) el.append(icon(glyph, 16));
  if (!compact) el.append(node("span", null, msg(label)));
  el.onclick = action;
  return el;
}

// Each viewer (and each 1:1 window) owns its requests and Blob URLs.
// Late completions from an earlier image must not mutate the next viewer.
async function picture(ctx, args, signal) {
  const { blob, ...meta } = await ctx.loadImage(args, signal);
  signal.throwIfAborted();
  if (blob === null && args.tier === "model") return { meta };
  if (meta.renderedSize?.width === 0 || meta.renderedSize?.height === 0) throw new Error();
  let url = URL.createObjectURL(blob);
  const img = node("img", "image");
  img.alt = "";
  img.draggable = false;
  function release() {
    if (!url) return;
    signal.removeEventListener("abort", release);
    img.removeAttribute("src");
    URL.revokeObjectURL(url);
    url = null;
  }
  signal.addEventListener("abort", release);
  try {
    img.src = url;
    await img.decode();
    signal.throwIfAborted();
    return { img, meta };
  } catch (err) {
    release();
    throw err;
  }
}

function inspectPixels(ctx, detail, box) {
  const { root, signal } = ctx;
  const local = new AbortController();
  const dialog = node("dialog", "dialog");
  const header = div("dialog-head");
  const w = Math.min(1800, box.w), h = Math.min(1800, box.h);
  const region = { x: box.x + Math.floor((box.w - w) / 2), y: box.y + Math.floor((box.h - h) / 2), w, h };
  const limited = w < box.w || h < box.h;
  const title = msg(limited ? key("1:1 · 选区中心") : key("1:1 · 原始矩阵"));
  bind(dialog, "aria-label", title);
  header.append(node("strong", null, title), node("span", "sub", coords(region)), button(key("关闭局部"), "x", () => dialog.close(), true));
  const area = div("pixels", msg("正在读取原图像素…"));
  dialog.append(header, area);
  root.append(dialog);
  const dispose = () => {
    local.abort();
    signal.removeEventListener("abort", dispose);
    dialog.remove();
  };
  signal.addEventListener("abort", dispose, { once: true });
  dialog.onclose = dispose;
  dialog.onclick = e => { if (e.target === dialog) dialog.close(); };
  dialog.showModal();
  picture(ctx, { sha256: detail.sha256, tier: "region", region }, local.signal).then(({ img }) => {
    bind(img, "alt", msg("未旋转原图局部 {0}", coords(region)));
    area.replaceChildren(img);
  }).catch(() => {
    if (!local.signal.aborted) setText(area, msg("局部读取失败，请关闭后重试。"));
  });
}

function setTitle(heading, detail) {
  const title = () => imageTitle(detail);
  setText(heading, title);
  bind(heading, "title", title);
}

function metadata(detail, panel, deletion, copyPath) {
  const { image } = detail;
  const summary = div("section");
  summary.append(panel);
  const specs = node("dl", "specs");
  const exif = image.exifOrientation || 1;
  const fields = [
    [key("原始尺寸"), image.width + " × " + image.height + " px"],
    [key("格式 / 位深"), () => image.format.toUpperCase() + " · " + (image.bitDepth ? image.bitDepth + " bit" : t("未知位深"))],
    [key("原件大小"), () => image.bytes.toLocaleString(languageTag()) + " B"],
    [key("EXIF 方向"), () => exif + t(exif === 1 ? key(" · 无旋转") : key(" · 含方向标记"))],
    [key("观察精度"), () => level(detail.noteStatus)], ["SHA-256", detail.sha256],
  ];
  for (const [key, value] of fields) specs.append(node("dt", null, msg(key)), node("dd", null, value));
  const actions = div("anchors");
  const short = el("button", "btn primary copy-short-id", msg("复制短 ID"));
  const ref = el("button", "btn copy-ref", msg("复制 ref="));
  short.type = ref.type = "button";
  short.onclick = () => copyPath(detail.sha256.slice(0, 12), "shortId");
  ref.onclick = () => copyPath("ref=" + detail.sha256, "ref");
  actions.append(short, ref);
  summary.append(specs, actions, deletion);
  return summary;
}

// Membership belongs to the whole image. An unbound row alone is never
// evidence that this image belongs in an unlinked directory.
function sessionControls(ctx, label, { alias, conversationId: id, nodeId }, unlinkedNodeId) {
  const conversation = Boolean(id || nodeId);
  const token = conversation ? nodeId : unlinkedNodeId;
  if (!conversation && !token) return div("sub", () => t(label) + " · " + t("未绑定"));
  const text = div("sub");
  if (label) text.append(node("span", null, msg(label)));
  const actions = div("session");
  const name = id ? alias || id : msg(conversation ? key("此对话") : key("未关联对话"));
  const title = el("bdi", id && alias ? "thread-alias" : "", name);
  if (token && ctx.onOpenFolder) {
    const folder = node("button", "folder");
    folder.type = "button";
    bind(folder, "title", msg("打开文件夹 · {0}", name));
    folder.append(icon("folder", 14), title);
    folder.onclick = () => ctx.onOpenFolder(conversation
      ? { kind: "conversation", nodeId: token, ...(id ? { conversationId: id, name } : { nameKey: "untitled" }) }
      : { kind: "unlinked", nodeId: token }, ctx.signal);
    actions.append(folder);
  } else actions.append(title);
  if (id) {
    const copy = el("button", "copy-id");
    copy.type = "button";
    bind(copy, "title", msg("复制会话 ID"));
    bind(copy, "aria-label", msg("复制会话 ID"));
    if (alias) copy.append(el("bdi", "", id));
    copy.append(icon("copy", 14));
    copy.onclick = () => ctx.copyPath(id, "conversation");
    actions.append(copy);
  }
  text.append(actions);
  return text;
}

function provenance(detail, ctx) {
  const group = node("details", "section");
  group.open = true;
  group.append(node("summary", null, msg("来源投递记录 · {0}", detail.sources.length)));
  if (!detail.sources.length) {
    group.append(div("sub", msg("暂无投递记录")));
    if (detail.unlinkedNodeId) group.append(sessionControls(ctx, null, {}, detail.unlinkedNodeId));
  }
  for (const source of detail.sources) {
    const row = div("source");
    row.append(node("strong", null, [source.client, source.via].filter(Boolean).join(" · ")),
      div("sub", () => date(source.recordedAt)), sessionControls(ctx, key("投递会话"), source, detail.unlinkedNodeId));
    if (source.originalName || source.path) row.append(div("name", source.originalName || source.path));
    group.append(row);
  }
  return group;
}

function bounds(el, box) {
  el.style.transform = "translate(" + box.x + "px," + box.y + "px)";
  el.style.width = box.w + "px";
  el.style.height = box.h + "px";
}

// The bitmap uses CSS pixels. All overlays and drag edges go through
// coords.mjs, including clipped tail pixels and EXIF mirrors.
function workspace(ctx, detail, target, initialRegion) {
  const { signal, call, aux, action, attach, selection } = ctx;
  const { image, sha256, pixelOpsSupported } = detail;
  const backend = pixelOpsSupported === true;
  const native = !backend && (detail.nativePreviewEligible || detail.browserPreviewEligible);
  const pane = div("pane"), aside = node("aside", "info");
  const toolbar = div("toolbar"), stage = div("stage"), footer = div("footer");
  const state = div("hint", msg("正在加载预览…"));
  const overlays = div("marks"), outline = div("outline");
  const observations = div("section"), cards = div("cards");
  const entries = [];
  const size = () => ({ w: stage.clientWidth, h: stage.clientHeight });
  const unit = (view = transform) => ({ ...view, zoom: 1, pan: { x: 0, y: 0 } });
  const full = { x: 0, y: 0, w: image.width, h: image.height };
  let bitmap, transform, drag, roi, selected, hovered, frame, fitting = true;
  let mode = "pan", showMarks = true;
  let next = detail.nextObsOffset;

  const zoomOut = button(key("缩小"), "minus", () => zoom(transform.zoom / 1.25), true);
  const zoomIn = button(key("放大"), "plus", () => zoom(transform.zoom * 1.25), true);
  const fitBtn = button(key("适应窗口"), "maximize", fit, true);
  const reset = button("100%", null, () => zoom(transform.scale.q / transform.scale.p));
  const pan = button(key("平移"), "hand", () => setMode("pan"));
  const select = button(key("框选"), "scan", () => setMode("box"));
  const marks = button(key("观察框"), "layers", () => {
    showMarks = !showMarks;
    marks.setAttribute("aria-pressed", String(showMarks));
    draw();
  });
  marks.setAttribute("aria-pressed", "true");
  const orientation = button(key("原始矩阵"), null, () => {
    const raw = transform.exifOrientation === 1;
    transform.exifOrientation = raw ? bitmap.exif : 1;
    const label = msg(raw ? key("原始矩阵") : key("按 EXIF 摆正"));
    setText(orientation, label);
    bind(orientation, "title", label);
    bind(orientation, "aria-label", label);
    fit();
  });
  orientation.hidden = true;
  const strip = div("model"), header = div("anchors"), prompt = node("pre");
  strip.hidden = true;
  strip.append(header, prompt);
  function resetScroll() { prompt.scrollTop = prompt.scrollLeft = 0; }
  function setCollapsed(hidden) {
    prompt.hidden = hidden;
    collapse.setAttribute("aria-expanded", String(!hidden));
    if (!hidden) resetScroll();
  }
  const collapse = button(key("展开或收起提示文本"), "chevron-down", () => {
    setCollapsed(!prompt.hidden);
    layout();
  }, true);
  let model, original, promptDetail, promptRegion, pill;
  const activeRegion = () => roi || (selected && selected.region !== full ? selected.region : null);
  function syncPrompt() {
    const region = activeRegion();
    if (strip.hidden || (promptRegion === region && promptDetail === detail)) return;
    pill = makePill(detail, region);
    promptDetail = detail;
    promptRegion = region;
    // Only the draft knows a region's number; use fresh pill metadata for titles.
    const item = region ? ctx.queued?.(pill.key) : pill;
    setText(prompt, () => (item ? formatPillLabel(pill, item.number) : "▣ " + formatQueueName(pill)) + "\n" + pill.text);
    resetScroll();
  }
  const modelBtn = button(key("模型视角"), null, action(async () => {
    if (!model) {
      const result = await picture(ctx, { sha256, tier: "model" }, signal);
      if (signal.aborted) return;
      const { strategy, strips, renderedSize = result.meta.renderedSize, cached, pixelExact } = result.meta.modelView;
      const route = strategy === "fold" ? msg("折叠概览 · {0}段", strips) :
        strategy === "single" ? msg("单图概览") : strategy === "direct" ? msg("原图直读 · 模型直接无损查看") :
        msg("不支持像素裁切 · 仅提供路径与元数据");
      header.append(div("tag", route), div("tag", renderedSize.width + "×" + renderedSize.height));
      if (result.img) {
        header.append(div("tag", cached ? msg("已命中缓存") : msg("按需渲染")));
        bind(result.img, "alt", route);
        stage.prepend(result.img);
        // The rulers and folded strips are already pixels in the PNG.
        // Its coordinate space has no original-image scale or EXIF.
        result.transform = { originalSize: renderedSize, renderedSize, scale: { p: 1, q: 1 } };
      }
      header.append(div("tag", pixelExact ? "1:1" : msg("仅概览")),
        button(key("复制文本"), "copy", action(() => ctx.copyPath(pill.text, "modelText"))), collapse);
      model = result;
    }
    const on = strip.hidden;
    strip.hidden = !on;
    modelBtn.setAttribute("aria-pressed", String(on));
    syncPrompt();
    if (on && !prompt.hidden) setCollapsed(window.innerHeight <= 560 || stage.clientHeight < 160);
    if (!model.img) return layout();
    stopDrag();
    model.img.hidden = !on;
    bitmap.img.hidden = select.disabled = marks.disabled = orientation.disabled = hd.disabled = on;
    if (on) {
      original = { transform, fitting, mode };
      transform = model.transform;
      fitting = model.fitting ?? true;
      setMode("pan");
    } else {
      model.fitting = fitting;
      ({ transform, fitting, mode } = original);
      original = null;
      setMode(mode);
    }
    layout();
  }));
  modelBtn.setAttribute("aria-pressed", "false");
  toolbar.append(zoomOut, zoomIn, fitBtn, reset, pan);
  if (backend) toolbar.append(select);
  toolbar.append(marks, orientation, modelBtn);
  stage.tabIndex = 0;
  stage.append(state, overlays, outline);
  overlays.hidden = outline.hidden = true;
  const reading = div("reading");
  const status = div("status");
  function clearRegion() {
    if (!roi) return false;
    roi = null;
    draw();
    return true;
  }
  const clear = button(key("取消选区"), "x", clearRegion, true);
  clear.hidden = true;
  const hd = button(key("1:1 局部"), "zoom-in", () => inspectPixels(ctx, detail, roi || selected?.region || visible()));
  hd.hidden = !backend;
  const noSession = () => !selection(sha256).canAttach;
  const noRegion = () => noSession() || !backend || !bitmap || !activeRegion();
  const source = () => bitmap && { img: bitmap.img, transform: unit(original?.transform) };
  const attachFull = aux && button(key("加入整图"), "paperclip", action(() => {
    if (!noSession()) return attach(detail, null, source());
  }, noSession));
  const attachRegion = aux && backend && button(key("加入选区"), "paperclip", action(() => {
    if (!noRegion()) return attach(detail, activeRegion(), source());
  }, noRegion));
  function syncAttach() {
    if (attachFull) attachFull.disabled = !!attachFull.dataset.busy || noSession();
    if (attachRegion) attachRegion.disabled = !!attachRegion.dataset.busy || noRegion();
  }
  const tools = [zoomOut, zoomIn, fitBtn, reset, pan, select, marks, orientation, hd, modelBtn];
  tools.forEach(b => { b.disabled = true; });
  footer.append(reading, status);
  if (backend) footer.append(clear, hd);
  if (attachFull) footer.append(attachFull);
  if (attachRegion) {
    attachRegion.classList.add("primary");
    footer.append(attachRegion);
  }
  syncAttach();
  pane.append(toolbar, stage, strip, footer);
  const obsTitle = node("h3", null, msg("对话核验记录"));
  const count = node("small", "sub");
  obsTitle.append(count);
  const advances = (after, offset) => Number.isSafeInteger(after) && after > offset;
  const more = button(key("更多观察记录"), "chevron-down", action(async () => {
    const base = detail, offset = next, { noteRev, aliasRevision } = base;
    const stale = () => signal.aborted || base !== detail || next !== offset;
    if (stale() || !advances(offset, 0)) return;
    const read = async obsOffset => {
      try { return await call("detail", { sha256, obsOffset }, signal); }
      catch (err) { if (!stale()) throw err; }
    };
    const accept = (page, obsOffset) => {
      if (stale()) return false;
      const after = page.nextObsOffset;
      if (page.sha256 !== sha256 || page.obsOffset !== obsOffset || (after != null && !advances(after, obsOffset))) {
        throw new Error(t("观察记录分页无效，请刷新重试。"));
      }
      return true;
    };
    const result = await read(offset);
    if (!accept(result, offset)) return;
    if (noteRev !== result.noteRev || aliasRevision !== result.aliasRevision) {
      const first = await read(0);
      if (!accept(first, 0)) return;
      // Keep any draft and its original conflict revision, or a
      // committed-write notice, even as the observation pages change.
      if (first.noteRev !== noteRev) editor.sync(first);
      updateDetail(first);
      return;
    }
    next = result.nextObsOffset;
    appendRows(result.observations, result.unlinkedNodeId);
  }));
  observations.append(obsTitle, cards, more);
  const deletion = createDeleteControl(ctx, sha256);
  const editor = createMetadataPanel(ctx, detail, updateDetail);
  function renderInfo() {
    aside.replaceChildren(metadata(detail, editor.panel, deletion.panel, ctx.copyPath), observations, provenance(detail, ctx));
  }
  // Refresh in place: even equal counts can hide changed conversations.
  // Keep the decoded bitmap, zoom and ROI, never mix observation revisions.
  function updateDetail(fresh) {
    detail = fresh;
    setTitle(ctx.heading, detail);
    if (bitmap) bitmap.img.alt = imageTitle(detail);
    const selectionId = selected?.row.id;
    selected = hovered = null;
    entries.length = 0;
    cards.replaceChildren();
    next = detail.nextObsOffset;
    appendRows(detail.observations);
    if (selectionId) {
      selected = entries.find(entry => entry.row.id === selectionId);
      highlight(selected);
      syncPrompt();
    }
    renderInfo();
  }
  let scrollTop, center = backend && initialRegion;
  const controls = { setDelete: deletion.setDelete, clearRegion,
    refreshSelection() {
      syncAttach();
      promptDetail = null;
      syncPrompt();
    },
    setMetadata(enabled) {
      ctx.metadata = enabled;
      editor.setMetadata(enabled);
    },
    suspend() {
      scrollTop = aside.scrollTop;
      stopDrag();
    },
    resume() {
      if (scrollTop != null) aside.scrollTop = scrollTop;
      layout();
    },
  };
  renderInfo();
  target.append(pane, aside);

  function setMode(value) {
    mode = backend ? value : "pan";
    stage.dataset.mode = mode;
    bind(stage, "aria-label", msg(backend && !original ? key("图像检验画布，滚轮缩放，拖动平移或框选，按 Shift 临时框选") :
      key("图像预览，滚轮缩放，拖动平移")));
    pan.setAttribute("aria-pressed", String(mode === "pan"));
    select.setAttribute("aria-pressed", String(mode === "box"));
    draw();
  }

  function visible() {
    const { w, h } = size();
    return displayBoxToOrigRect({ x: 0, y: 0, w, h }, transform) || full;
  }

  function draw() {
    syncPrompt();
    if (!transform || !transform.zoom || frame || signal.aborted) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      const { zoom, scale } = transform;
      (original ? model : bitmap).img.style.transform = "matrix(" + imageMatrix(transform).join(",") + ")";
      overlays.hidden = !showMarks || !!original;
      if (!overlays.hidden) {
        for (const entry of entries) {
          const box = origRectToDisplayRect(entry.region, transform);
          bounds(entry.mark, box);
          entry.mark.dataset.small = String(box.w < 30 || box.h < 30);
        }
      }
      outline.hidden = !roi || !!original;
      if (!outline.hidden) {
        const box = origRectToDisplayRect(roi, transform);
        bounds(outline, box);
        outline.dataset.small = String(box.w < 8 || box.h < 8);
      }
      clear.hidden = !roi;
      syncAttach();
      reading.textContent = Math.round(zoom * scale.p / scale.q * 1000) / 10 + "%";
      setText(status, () => roi ? t("选区 {0}", coords(roi)) : selected ? t("观察 {0}", coords(selected.row.region)) :
        t(original ? key("模型视角") : native ? key("原件预览") : scale.p === scale.q ? key("原始分辨率") : key("缩放预览")) +
        t(mode === "pan" ? key(" · 拖动平移") : key(" · 拖动框选")));
    });
  }

  function fit() {
    if (!transform || ctx.suspended()) return;
    const { w, h } = size();
    const { width, height } = displaySize(unit());
    const z = Math.min(Math.max(1, w - 24) / width, Math.max(1, h - 24) / height, transform.scale.q / transform.scale.p);
    transform.zoom = z;
    transform.pan = { x: (w - width * z) / 2, y: (h - height * z) / 2 };
    fitting = true;
    draw();
  }

  function move(x, y) {
    const { w, h } = size();
    const { width, height } = displaySize(transform);
    const minimum = (n, v) => Math.min(n / 2, v / 2, 40);
    const dx = minimum(width, w), dy = minimum(height, h);
    transform.pan = { x: clamp(x, dx - width, w - dx), y: clamp(y, dy - height, h - dy) };
    fitting = false;
    draw();
  }

  function zoom(value, point) {
    const { w, h } = size();
    const { x, y } = point ?? { x: w / 2, y: h / 2 };
    const { width, height } = displaySize(unit());
    const lo = Math.min(0.25, w / width / 2, h / height / 2);
    const z = clamp(value, Math.max(lo, 1e-6), Math.max(32, transform.scale.q / transform.scale.p));
    const ratio = z / transform.zoom;
    transform.zoom = z;
    move(x - (x - transform.pan.x) * ratio, y - (y - transform.pan.y) * ratio);
  }

  function highlight(entry) {
    hovered = entry;
    for (const item of entries) {
      const active = (hovered || selected) === item;
      item.mark.classList.toggle("is-active", active);
      item.card.classList.toggle("is-active", active);
      item.card.setAttribute("aria-pressed", String(item === selected));
    }
  }

  function focusRegion(region, maxZoom) {
    const { w, h } = size();
    const rect = origRectToDisplayRect(region, unit());
    const z = Math.min(Math.max(1, w - 64) / rect.w, Math.max(1, h - 64) / rect.h, maxZoom);
    transform.zoom = z;
    move((w - rect.w * z) / 2 - rect.x * z, (h - rect.h * z) / 2 - rect.y * z);
  }

  function choose(entry, fromImage) {
    const showPrompt = !fromImage && !strip.hidden && !prompt.hidden;
    selected = entry;
    roi = null;
    highlight(entry);
    if (fromImage) entry.card.scrollIntoView({ block: "nearest" });
    else if (transform && !original) {
      if (!showMarks) marks.click();
      if (entry.row.region === "full" || !entry.row.region) fit();
      else focusRegion(entry.region, Math.max(2, transform.zoom));
      if (!showPrompt && stage.getBoundingClientRect().bottom < 80) stage.scrollIntoView({ block: "center" });
    }
    draw();
    if (showPrompt && strip.getBoundingClientRect().bottom <= 0) strip.scrollIntoView?.({ block: "nearest" });
  }

  function appendRows(rows, unlinkedNodeId = detail.unlinkedNodeId) {
    for (const row of rows) {
      const number = entries.length + 1;
      const region = row.region && row.region !== "full" ? row.region : full;
      const card = node("button", "card");
      const mark = node("button", "mark");
      const entry = { row, card, mark, region };
      entries.push(entry);
      const warning = row.cropEvidence === "unverified" && msg("缺少近期 1:1 覆盖证据");
      const label = () => number + " · " + (warning ? warning() : level(row.level));
      const line = div("card-title");
      line.append(node("strong", null, warning ? number + " · 1:1" : label), node("span", null, () => coords(row.region)));
      if (warning) line.append(node("span", "evidence", warning));
      const session = sessionControls(ctx, key("核验会话"), row, unlinkedNodeId);
      card.append(line, div("text", row.text + (row.truncated ? "…" : "")), div("sub", () => date(row.recordedAt)));
      bind(mark, "aria-label", () => label() + " " + coords(row.region));
      bind(mark, "title", () => label() + " · " + coords(row.region));
      mark.append(node("span", null, number));
      for (const el of [card, mark]) {
        el.type = "button";
        el.dataset.level = row.level;
        if (warning) el.dataset.evidence = "unverified";
        el.onpointerenter = el.onfocus = () => { if (!drag) highlight(entry); };
        el.onpointerleave = el.onblur = () => { if (hovered === entry) highlight(null); };
        el.onclick = () => choose(entry, el === mark);
      }
      // Session navigation and copying must never select this observation.
      const review = div("review");
      review.append(card, session);
      cards.append(review);
    }
    // Full-image observations go behind small regions so that both remain clickable.
    const sorted = entries.slice().sort((a, b) => b.region.w * b.region.h - a.region.w * a.region.h);
    overlays.replaceChildren(...sorted.map(entry => entry.mark));
    count.textContent = entries.length + " / " + detail.obsTotal;
    if (!entries.length) cards.append(div("sub", msg("暂无观察记录")));
    more.hidden = !advances(next, detail.obsOffset ?? 0);
    marks.hidden = !entries.length;
    draw();
  }

  function pointer(e) {
    const rect = stage.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function updateDrag(e) {
    const { x, y } = pointer(e);
    const dx = x - drag.x, dy = y - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 2) return;
    drag.moved = true;
    if (drag.mode === "pan") move(drag.pan.x + dx, drag.pan.y + dy);
    else {
      if (selected || hovered) {
        selected = null;
        highlight(null);
      }
      roi = displayBoxToOrigRect({ x: drag.x, y: drag.y, w: dx, h: dy }, transform);
      draw();
    }
  }

  stage.onwheel = e => {
    if (!transform || drag || !e.deltaY) return;
    e.preventDefault();
    const step = clamp(e.deltaY * (e.deltaMode ? 16 : 1), -240, 240);
    zoom(transform.zoom * Math.exp(-step * 0.002), pointer(e));
  };
  stage.onpointerdown = e => {
    if (!transform || drag || e.button > 1) return;
    e.preventDefault();
    const mark = e.target.closest(".viewer-mark");
    const entry = mark && entries.find(item => item.mark === mark);
    drag = { ...pointer(e), id: e.pointerId, pan: transform.pan, entry,
      mode: !backend || original || e.button === 1 ? "pan" : e.shiftKey ? "box" : mode };
    stage.setPointerCapture(e.pointerId);
    stage.dataset.drag = drag.mode;
    stage.focus({ preventScroll: true });
  };
  stage.onpointermove = e => { if (drag?.id === e.pointerId) updateDrag(e); };
  stage.onpointerup = e => {
    if (drag?.id !== e.pointerId) return;
    updateDrag(e);
    if (!drag.moved && drag.entry) choose(drag.entry, true);
    stopDrag();
  };
  function stopDrag() { drag = null; delete stage.dataset.drag; }
  stage.onlostpointercapture = stopDrag;
  stage.onkeydown = e => {
    if (!transform || e.defaultPrevented || e.isComposing) return;
    if (e.key === "+" || e.key === "=") zoomIn.click();
    else if (e.key === "-") zoomOut.click();
    else if (e.key === "0") fit();
    else return;
    e.preventDefault();
  };
  function layout() {
    const { w, h } = size();
    if (!transform || signal.aborted || ctx.suspended() || !w || !h) return;
    if (center && !original) {
      // A decode can finish behind another page. Consume the initial
      // original-pixel box only once the stage actually has dimensions.
      roi = center;
      center = null;
      focusRegion(roi, Math.max(32, transform.scale.q / transform.scale.p));
    } else if (fitting) fit();
    else {
      const { x, y } = transform.pan;
      const b = roi && !original && origRectToDisplayRect(roi, transform);
      if (b && (b.x >= w || b.y >= h || b.x + b.w <= 0 || b.y + b.h <= 0)) {
        move(x + (w - b.w) / 2 - b.x, y + (h - b.h) / 2 - b.y);
      } else move(x, y);
    }
  }
  const resize = new ResizeObserver(layout);
  resize.observe(stage);
  signal.addEventListener("abort", () => {
    resize.disconnect();
    if (frame) cancelAnimationFrame(frame);
  }, { once: true });

  appendRows(detail.observations);
  setMode(mode);
  if (!backend && !native) {
    toolbar.replaceChildren(modelBtn);
    modelBtn.disabled = false;
    footer.hidden = !aux;
    setText(state, msg("此原件超出预览范围，可打开原图位置或复制路径。"));
    return controls;
  }

  picture(ctx, { sha256, tier: native ? "original" : "preview" }, signal).then(({ img, meta }) => {
    if (signal.aborted) return;
    const { renderedSize, scale, exifOrientation = 1 } = meta;
    bitmap = { img, exif: exifOrientation };
    transform = { originalSize: image, renderedSize, scale, exifOrientation };
    bind(img, "alt", () => imageTitle(detail));
    img.width = renderedSize.width;
    img.height = renderedSize.height;
    stage.prepend(img);
    state.remove();
    orientation.hidden = exifOrientation === 1;
    tools.forEach(b => { b.disabled = false; });
    layout();
  }).catch(() => {
    if (native) modelBtn.disabled = false;
    if (!signal.aborted) setText(state, msg("图片预览失败，可返回后重试或打开原图位置。"));
  });
  return controls;
}

export function createViewer({ root, aux, call, loadImage, attach, selection, queued, fileView, notify, copyPath, onBack, onOpenFolder,
  metadata = false, onMetadataSaved, canDelete = false, deletion }) {
  let current, controls, suspended = false;
  function suspend() {
    if (!current || suspended) return;
    suspended = true;
    controls?.suspend();
    root.hidden = true;
  }
  function resume() {
    if (!current || !suspended) return;
    root.hidden = suspended = false;
    controls?.resume();
  }
  function close() {
    current?.abort();
    controls = null;
    current = null;
    root.hidden = true;
    root.replaceChildren();
  }

  async function open(sha256, region = null) {
    current?.abort();
    suspended = false;
    controls = null;
    current = new AbortController();
    const { signal } = current;
    const action = (fn, disabled = () => false) => async e => {
      const control = e.currentTarget;
      control.dataset.busy = "true";
      control.disabled = true;
      try { await fn(); }
      catch (error) { if (!signal.aborted) notify(error.code ? errorLabel(error.code) : error.message || t("操作失败，请重试")); }
      finally {
        delete control.dataset.busy;
        if (!signal.aborted) control.disabled = disabled();
      }
    };
    const header = div("header"), content = div("body");
    const heading = node("h2", null, msg("正在打开图片…"));
    const back = button(key("返回图库"), "arrow-left", onBack ?? close, true);
    header.append(back, heading);
    root.hidden = false;
    root.replaceChildren(header, content);
    back.focus({ preventScroll: true });
    try {
      const detail = await call("detail", { sha256 }, signal);
      if (signal.aborted) return;
      setTitle(heading, detail);
      if (aux) header.append(button(key("打开原图"), "external-link", action(() => fileView(detail)), true));
      header.append(button(key("打开原图位置"), "folder", action(async () => {
        let result;
        try { result = await call("reveal", { sha256 }, signal); }
        catch (err) { throw new Error(errorLabel(err.code, "无法打开原图位置，请在详情中复制原图路径。")); }
        if (!signal.aborted) notify(t(result?.mode === "folder" ? key("已打开所在文件夹") : key("已请求打开原图位置")));
      }), true),
        button(key("复制原图路径"), "copy", action(() => copyPath(detail.blobPath)), true));
      controls = workspace({ root, signal, call, loadImage, aux, attach, selection, queued, action, copyPath, notify, suspended: () => suspended,
        heading, metadata, onMetadataSaved, canDelete, deletion, onOpenFolder }, detail, content, region);
    } catch (err) {
      if (signal.aborted) return;
      setText(heading, msg("无法读取图片详情"));
      content.append(div("hint", () => errorLabel(err.code, "请确认原件和笔记可用。")), button(key("重新加载"), null, () => open(sha256, region)));
    }
  }
  return { open, close, suspend, resume, clearRegion() { return controls?.clearRegion(); },
    refreshSelection() { controls?.refreshSelection(); },
    setDelete(enabled) {
      if (canDelete === enabled) return;
      canDelete = enabled;
      controls?.setDelete(enabled);
    },
    setMetadata(enabled) {
      metadata = enabled;
      controls?.setMetadata(enabled);
    } };
}
