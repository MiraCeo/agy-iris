import { bind, errorLabel, msg, setText, t } from "./i18n.mjs";
import { imageMatrix } from "./coords.mjs";
import { icon, el, formatBytes } from "./ui.mjs";
import { formatLabelTime, formatQueueName, getShowSeconds, MAX_PILLS, PillSet } from "./pills.mjs";
import { createQueue } from "./queue.mjs";
import { createThumbnails, previewTier } from "./gallery.mjs";
import { queuePreview } from "./queue-preview.mjs";
import { CANCELABLE_COMMIT_ERRORS, fileProblem, TERMINAL_COMMIT_ERRORS, uploadFile } from "./upload.mjs";

const labels = {
  attached: "已添加到输入框",
  duplicate: "此图片已在待发送队列",
  full: "待发送图片已达 8 张上限",
  changed: "已入库 · 对话已切换，未添加到输入框",
  cleared: "已入库 · 已清空，未添加到输入框",
  missing: "当前无对话，无法添加到输入框",
  failed: "添加失败，请重试",
  unsupported: "此格式仅支持加入整图",
};

// Completion-based scheduling: even a suspended host cannot stack polls.
// A focus/visibility check can bring the next read forward but not overlap it.
export function monitorConsumption(pills, visible, clock = globalThis) {
  let timer, running = false, stopped = false, delay = 4000, checkOnReturn = false;
  const enabled = () => !stopped && pills.size > 0 && visible();
  function cancel() {
    clock.clearTimeout(timer);
    timer = undefined;
  }
  function schedule() {
    if (!enabled()) {
      cancel();
      delay = 4000;
      checkOnReturn = false;
    } else if (!running && timer === undefined) timer = clock.setTimeout(check, delay);
  }
  async function check() {
    cancel();
    if (running || !enabled()) return;
    running = true;
    try {
      await pills.checkConsumption();
      delay = 4000;
    } catch {
      delay = Math.min(60000, delay * 2);
    } finally {
      running = false;
      if (checkOnReturn) {
        checkOnReturn = false;
        await check();
      } else schedule();
    }
  }
  function resume() {
    // An in-flight read started before entering detail. Coalesce repeated
    // returns, but don't rely on that old read for the restored gallery.
    if (running) checkOnReturn = enabled();
    else return check();
  }
  return { schedule, check, resume, stop() { stopped = true; cancel(); } };
}

export function createCapture({ root, call, loadImage, open, updateModelContext, syncConversation, pendingHost,
  sendQueue, refresh, notify, nextPrewarmRevision, onSelection = () => {} }) {
  const listeners = new AbortController();
  const active = new Set();
  const checks = new Map();
  const candidates = new Set();
  let deleteGen;
  // A delete fences auto-attachment, not the commit or its receipt check.
  function invalidateCandidates(sha256) {
    for (const ui of candidates) {
      if (sha256) {
        if (ui.sha256 && ui.sha256 !== sha256) continue;
        ui.deleted.add(sha256);
        if (!ui.sha256) continue;
      }
      if (ui.attaching) ui.retire();
      else candidates.delete(ui);
    }
    if (checks.size) render();
  }
  // Pre-send checks can also prune pills, independently of the poll timer.
  class Draft extends PillSet {
    pruneConsumed(matches) {
      const removed = super.pruneConsumed(matches);
      if (removed) afterPrune = refreshHistory();
      return removed;
    }
  }
  const pills = new Draft({
    updateModelContext, syncConversation, pendingHost, sendQueue, onChange: render,
    readConsumption: args => call("consumption", args, listeners.signal),
  });
  const visible = () => !document.hidden && !root.hidden;
  const monitor = monitorConsumption(pills, visible);
  let tail = Promise.resolve();
  let disposed = false;

  // Only additions are debounced. Remove obsolete subscriptions immediately,
  // even if a replacement context ACK is still pending. The Viewer hides the
  // tray but does not change its draft, so visibility is deliberately absent.
  let prewarm, timer, attachedGeneration, sent = [], serverDirty = false, needsRecoveryClear = false, prewarmSeq = 0;
  let withResult = false, waiter, warmGeneration, wanted, cropGen = 0;
  const warmStates = new Map();
  // makePill freezes the canonical region and snapshot() retains its identity.
  const member = items => a => items.some(b => a.instanceId === b.instanceId && a.sha256 === b.sha256 &&
    a.region === b.region && a.serverEpoch === b.serverEpoch);
  const attached = item => item.attachedSeq !== null && item.serverEpoch;
  const cold = id => warmStates.get(id)?.state === "cold";
  const uploading = () => active.size > 0 || checks.size > 0;
  function forgetWarm(id) {
    warmStates.delete(id);
    queue.setWarm(id, undefined);
  }
  function pruneWarm(liveItems, generation) {
    for (const id of warmStates.keys()) {
      if (warmGeneration !== generation || !liveItems.some(item => item.instanceId === id)) forgetWarm(id);
    }
    warmGeneration = generation;
  }
  function clearWarming() {
    for (const [id, entry] of warmStates) {
      if (entry.state === "warming") forgetWarm(id);
    }
  }
  async function replacePrewarm(items, retryId) {
    const ticket = pills.ticket();
    const generation = cropGen;
    clearTimeout(timer);
    timer = undefined;
    const seq = ++prewarmSeq, revision = nextPrewarmRevision?.() ?? seq;
    waiter?.abort();
    const request = waiter = withResult && items.length ? new AbortController() : undefined;
    sent = items;
    if (items.length > 0) serverDirty = true;
    needsRecoveryClear = false;
    const wire = items.map(({ instanceId, sha256, region }) => {
      if (!request) return { sha256, region };
      // A new instance or explicit retry gets a fresh attempt even if a
      // queued empty replace was coalesced. Neighbours keep their attempts.
      if (!warmStates.has(instanceId) || instanceId === retryId) {
        warmStates.set(instanceId, { attempt: revision, state: "warming" });
        queue.setWarm(instanceId, "warming");
      }
      return { sha256, region, attempt: warmStates.get(instanceId).attempt };
    });
    let reply;
    try { reply = await prewarm(wire, { revision, signal: request?.signal }); }
    catch { /* no error surface or implicit retries */ }
    if (seq !== prewarmSeq) return;
    waiter = undefined;
    // Only clear serverDirty after a matching empty-set revoke actually ACKs;
    // an explicit capability drop while dirty re-arms needsRecoveryClear.
    if (!items.length && reply?.accepted === true) serverDirty = false;
    if (!request || request.signal.aborted || disposed || pills.blocked(ticket)) return;
    const current = pills.snapshot().items;
    if (!items.every(member(current))) return;
    const states = reply?.states;
    const terminal = reply?.accepted === true && reply.revision === revision &&
      Array.isArray(states) && states.length === items.length &&
      states.every(value => ["ready", "cold", "direct", "skip"].includes(value));
    items.forEach(({ instanceId }, i) => {
      const warm = warmStates.get(instanceId);
      if (!warm) return;
      // A bare ACK (e.g. waiter cap) is not evidence of a hit or miss.
      if (!terminal && warm.state !== "warming") return;
      warm.state = terminal ? states[i] : undefined;
      if (warm.state === "ready" && generation !== cropGen) warm.state = "cold";
      queue.setWarm(instanceId, warm.state);
    });
  }
  function retryWarm(instanceId) {
    if (disposed || !withResult || uploading() || !cold(instanceId)) return;
    const snapshot = pills.snapshot();
    if (attachedGeneration !== snapshot.generation) return;
    const live = snapshot.items.filter(attached);
    if (!live.some(item => item.instanceId === instanceId)) return;
    const next = live.filter(item => item.instanceId === instanceId || !cold(item.instanceId));
    replacePrewarm(next, instanceId);
  }
  function reconcilePrewarm() {
    if (!prewarm) return;
    const snapshot = pills.snapshot();
    // A restored A draft after A → B → A has an old baseline, but is not
    // attached in the new generation until the host accepts it again.
    if (pills.status === "attached") attachedGeneration = snapshot.generation;
    const live = disposed || attachedGeneration !== snapshot.generation ? [] : snapshot.items.filter(attached);
    pruneWarm(live, snapshot.generation);
    const paused = uploading();
    queue.setWarmPaused(paused);
    if (paused) clearWarming();
    // A subscription is a set. Reordering must neither restart the debounce
    // nor resend a terminal batch just because one of its results was cold.
    const next = paused ? [] : live;
    if (next.length && wanted?.length === next.length && next.every(member(wanted))) return;
    wanted = next;
    clearTimeout(timer);
    timer = undefined;
    // Preserve terminal "cold" entries across unrelated upload pauses so
    // resuming never auto-retries failed items without explicit user action.
    const items = next.filter(item => !cold(item.instanceId));
    const retained = items.filter(member(sent));
    // Supersede a terminal wait immediately, even if the SDK host ignores
    // cancellation. The server can retain compute for overlapping items.
    if (waiter && (retained.length !== sent.length || retained.length !== items.length)) {
      replacePrewarm(items);
      return;
    }
    if (retained.length !== sent.length || (needsRecoveryClear && !items.length)) replacePrewarm(retained);
    if (retained.length === items.length) return;
    const armedSeq = prewarmSeq;
    const pending = timer = setTimeout(() => {
      if (timer !== pending || prewarmSeq !== armedSeq || disposed || uploading() || pills.blocked(snapshot)) return;
      timer = undefined;
      replacePrewarm(items);
    }, 200);
  }

  const input = el("input");
  input.type = "file";
  input.multiple = true;
  input.hidden = true;
  input.accept = "image/png,image/jpeg,image/gif,image/bmp,image/webp";
  const drop = el("button", "capture-drop");
  drop.type = "button";
  bind(drop, "aria-label", msg("选择图片，支持多选"));
  const glyph = icon("upload", 35);
  glyph.setAttribute("stroke-width", 1.45);
  const invitation = el("span", "capture-invitation");
  const hint = msg("也可以直接粘贴截图 Ctrl+V · 无损保存 · 单张 ≤ 100 MiB");
  const subtitle = el("span", "", hint);
  subtitle.setAttribute("role", "status");
  invitation.append(glyph, el("strong", "", msg("点击或拖入图片到这里")), subtitle);
  drop.append(invitation, el("span", "capture-more", msg("＋ 继续添加图片 · 拖入或 Ctrl+V")));
  const jobs = el("div", "capture-jobs");
  jobs.setAttribute("role", "status");

  const tray = el("div", "capture-tray");
  const heading = el("div", "capture-heading");
  const title = el("div");
  const label = el("strong", "", msg("待发送图片"));
  const count = el("span", "capture-count");
  const state = el("span", "capture-state");
  state.setAttribute("role", "status");
  const retry = el("button", "capture-action capture-retry");
  retry.onclick = () => pills.retry();
  const clear = el("button", "capture-action", msg("清空"));
  bind(clear, "title", msg("清空队列"));
  clear.onclick = () => pills.clear();
  const note = el("button", "capture-info", "ⓘ");
  const prompt = msg("携带图片发送后若宿主弹出草稿恢复提示属正常现象，消息已送达。");
  bind(note, "title", prompt);
  bind(note, "aria-label", prompt);
  note.onclick = () => notify(note.title);
  const film = el("div", "capture-film");
  const queue = createQueue({ root: film, open, loadImage, retryWarm, remove: key => pills.remove(key) });
  const expand = el("button", "capture-action", msg("展开全部"));
  expand.setAttribute("aria-haspopup", "dialog");
  expand.onclick = queue.expand;
  const toggle = el("button", "capture-history-toggle");
  const tabs = el("div", "switch");
  const pendingTab = el("button"), sentTab = el("button");
  const rail = el("div", "capture-history");
  const caption = el("small", "", msg("仅记录当前进程内已被模型读取的图片"));
  // Native files have no server thumbnail. Use the queue's bounded,
  // still-frame snapshot instead of playing GIFs or retaining originals.
  const thumbs = createThumbnails((args, signal) => args.tier === "original"
    ? queuePreview({ sha256: args.sha256, browserPreviewEligible: true }, null, loadImage, signal)
    : loadImage(args, signal), { maxConcurrent: 2 });
  tabs.append(pendingTab, sentTab);
  title.append(label, tabs);
  heading.append(title, count, note, state, retry, expand, clear);
  tray.append(heading, film, rail, caption);
  root.replaceChildren(input, drop, jobs, tray, toggle);

  let history = [], historyOpen = false, conversation = null, read, afterPrune, shown, compact = false;
  pendingTab.onclick = () => {
    historyOpen = false;
    render();
    if (!toggle.hidden) toggle.focus?.();
  };
  function openHistory() {
    const collapsed = !toggle.hidden;
    historyOpen = true;
    render();
    if (collapsed) sentTab.focus?.();
    return refreshHistory();
  }
  toggle.onclick = () => historyOpen ? pendingTab.onclick() : openHistory();
  sentTab.onclick = () => historyOpen ? (!pills.size && pendingTab.onclick()) : openHistory();

  // A legacy backend rejecting includeHistory must not interrupt delivery.
  async function refreshHistory() {
    if (!conversation || disposed) return;
    read?.abort();
    read = new AbortController();
    const { signal } = read;
    let result;
    try { result = await call("consumption", { items: [], includeHistory: true }, signal); }
    catch { return; }
    if (signal.aborted || result?.conversationId !== conversation || !Array.isArray(result.history)) return;
    if (JSON.stringify(result.history) !== JSON.stringify(history)) {
      history = result.history;
      render();
    }
  }

  function pruneHistory(sha256) {
    read?.abort();
    const kept = sha256 ? history.filter(item => item.sha256 !== sha256) : [];
    if (kept.length === history.length) return;
    history = kept;
    render();
  }

  function historyCard(item) {
    const { sha256, region } = item;
    const card = el("div"), main = el("button", "queue-open"), cover = el("span", "queue-cover");
    const badges = [el("span", "queue-warm", () => formatLabelTime(item.consumedAt, { showSeconds: getShowSeconds() }))];
    if (region) badges.push(el("span", "queue-region", "ROI"));
    const placeholder = () => cover.replaceChildren(icon("image"), ...badges);
    placeholder();
    main.append(cover, el("bdi", "queue-name", () => formatQueueName(item)));
    const current = () => !disposed && historyOpen && history.includes(item);
    main.onclick = () => current() && open(sha256, region);
    const add = el("button", "capture-action", msg("↺ 再次加入"));
    add.onclick = () => current() && attach(item, region);
    card.append(main, add);
    rail.append(card);
    // Share the read and URL across all regions of the same original.
    thumbs.observe({ item, tier: previewTier(item, true), failed: placeholder, release: placeholder,
      show(meta, url) {
        const img = el("img");
        img.alt = "";
        img.draggable = false;
        img.onerror = placeholder;
        if (meta?.exifOrientation > 1 && meta.renderedSize && meta.scale) {
          const matrix = imageMatrix({ originalSize: item, ...meta });
          img.style.transform = "matrix(" + [...matrix.slice(0, 4), 0, 0].join(",") + ")";
          if (!matrix[0]) img.classList.add("swap");
        }
        img.src = url;
        cover.replaceChildren(img, ...badges);
      },
    }, true);
  }

  function setCompact(value) {
    compact = Boolean(value);
    root.dataset.compact = String(compact || !!history.length);
  }

  function render() {
    if (disposed) return;
    const items = pills.items;
    const empty = !items.length;
    const busy = active.size || [...checks].some(([ui, ticket]) => candidates.has(ui) && !pills.blocked(ticket));
    const retryable = ["pending", "failed"].includes(pills.status);
    if (conversation !== pills.conversationId) {
      conversation = pills.conversationId;
      read?.abort();
      history = [];
      refreshHistory();
    }
    const m = history.length;
    if (!m) historyOpen = false;
    setCompact(compact);
    root.dataset.queued = String(!empty || historyOpen);
    tray.hidden = empty && !historyOpen && !busy && !!pills.conversationId && !retryable;
    toggle.hidden = !tray.hidden || !m;
    tabs.hidden = !m;
    label.hidden = !!m;
    if (m) {
      setText(pendingTab, msg("待发送 ({0})", items.length));
      setText(sentTab, msg("本对话已发 ({0})", m));
      setText(toggle, () => t("本对话已发 ({0})", m) + " ▾");
      pendingTab.setAttribute("aria-pressed", String(!historyOpen));
      sentTab.setAttribute("aria-pressed", String(historyOpen));
    }
    caption.hidden = rail.hidden = !historyOpen;
    if (shown !== (historyOpen && history)) {
      shown = historyOpen && history;
      thumbs.clear();
      rail.replaceChildren();
      if (shown) history.forEach(historyCard);
    }
    root.dataset.clearing = String(tray.hidden && pills.status === "syncing");
    // Use the existing subtitle line rather than growing an empty tray.
    setText(subtitle, tray.hidden && pills.status === "syncing" ? msg("正在清空…") : hint);
    title.hidden = empty && !historyOpen;
    count.hidden = empty || !!m;
    note.hidden = expand.hidden = film.hidden = empty || historyOpen;
    count.textContent = empty ? "" : items.length + "/" + MAX_PILLS;
    clear.disabled = clear.hidden = historyOpen || (empty && (!busy || !pills.conversationId));
    state.hidden = historyOpen;
    state.dataset.status = pills.status;
    setText(state, msg({
      attached: labels.attached,
      idle: pills.conversationId ? (busy ? "清空可阻止上传后自动添加" : "") : "当前无对话，投递后仅入库。",
      pending: "已切回此对话",
      syncing: empty ? "正在清空…" : "正在添加…",
      failed: empty ? "清空失败，请重试" : labels.failed,
    }[pills.status]));
    retry.hidden = !retryable || historyOpen;
    setText(retry, msg(empty ? "重试清空" : pills.status === "pending" ? "重新添加" : "重试"));
    queue.render(items);
    monitor.schedule();
    reconcilePrewarm();
    onSelection();
  }

  async function attach(detail, region = null, preview, ticket = pills.ticket(), receipt) {
    const result = await pills.add(detail, region, ticket, receipt, preview);
    if (!receipt && labels[result]) notify(t(labels[result]));
    return result;
  }

  async function toggleFull(item, preview) {
    const result = await pills.toggleFull(item, preview);
    if (labels[result]) notify(t(labels[result]));
    return result;
  }

  function rowFor(file) {
    const row = el("div", "capture-job");
    const name = el("span", "capture-filename", file.name);
    name.title = file.name + " · " + formatBytes(file.size);
    const status = el("span", "capture-message", msg("等待上传"));
    const action = el("button", "capture-action", msg("取消"));
    const meter = el("progress");
    meter.max = 1;
    row.append(name, status, action, meter);
    jobs.append(row);
    const ui = { row, action, progress, finish, deleted: new Set(), retire() {
      candidates.delete(ui);
      ui.retired = true;
      row.remove();
    } };
    function progress(text, fraction, cancellable = true) {
      setText(status, text);
      meter.value = fraction;
      action.hidden = !cancellable;
    }
    function finish(text, error = false, retry = null, label = "重试添加") {
      if (!retry) candidates.delete(ui);
      row.dataset.error = String(error);
      setText(status, text);
      meter.hidden = true;
      action.hidden = false;
      setText(action, msg(retry ? label : "关闭"));
      action.onclick = () => {
        if (!retry) return row.remove();
        if (action.hidden || disposed || ui.retired) return;
        action.hidden = true;
        return retry();
      };
    }
    return ui;
  }

  // A receipt is final: attaching it may retry detail/context, never transfer.
  async function attachReceipt(receipt, ticket, ui, originalName, file) {
    if (ui.retired) return;
    const blocked = pills.blocked(ticket, receipt);
    if (blocked) return ui.finish(msg(blocked === "missing" ? "已入库 · 当前无对话" : labels[blocked]));
    ui.progress(msg("已入库 · 正在添加"), 1, false);
    const wait = pills.watchRemoval(receipt.sha256);
    try {
      const detail = await call("detail", { sha256: receipt.sha256, obsLimit: 1 });
      if (disposed || ui.retired) return;
      if (wait.removed) return ui.retire();
      if (detail.sha256 !== receipt.sha256) throw new Error(t("图片回执不匹配"));
      const result = await attach({ ...detail, originalName }, null, file && { file }, ticket, receipt);
      if (ui.retired) return;
      if (["attached", "failed", "duplicate", "superseded"].includes(result)) {
        // ACK and retry status now belong to the tray, not the upload.
        ui.retire();
        if (result === "duplicate") notify(t("已入库 · {0}", msg(labels.duplicate)));
        if (result === "attached") notify(t(labels.attached));
      } else {
        ui.finish(msg(labels[result]));
      }
    } catch {
      if (wait.removed || ui.retired) return ui.retire();
      ui.finish(msg("已入库 · 未能读取图片信息"), true, () => attachReceipt(receipt, ticket, ui, originalName));
    } finally {
      wait.release();
    }
  }

  // A receipt check is not a new upload. An explicit check permission may
  // coexist with index recovery, but it must never override an offline lock.
  function needsRecovery(ui, info) {
    const offline = info?.lockReleased === false || info?.lockRecovery === "offline-lock-recovery";
    const checkable = info?.receiptCheckable ?? (info?.retryable !== false);
    if (!offline && checkable) return false;
    const state = info?.noteCommitted ? "已入库" : "提交状态待核对";
    const instruction = offline ? "请先停止所有写入并执行离线锁恢复" : "资料库需恢复";
    ui.finish(msg("{0} · {1}，请勿重复投递", msg(state), msg(instruction)), true);
    if (checks.delete(ui)) render();
    return true;
  }

  // A retry can only repeat commit with its original arguments. Keep the
  // enqueue ticket across checks so switching or clearing still blocks attach.
  function offerCheck(commitArgs, ticket, ui, originalName, error) {
    if (ui.retired) return;
    checks.set(ui, ticket);
    render();
    const message = error.code === "VAULT_BUSY" ? "资料库忙，请稍后核对" :
      error.details?.noteCommitted ? "已入库 · 回执待核对" : "提交状态待核对，请勿重复投递";
    ui.finish(msg(message), true, async () => {
      ui.progress(msg("正在核对入库状态"), 1, false);
      let receipt;
      try {
        receipt = await call("ingest_commit", commitArgs);
      } catch (err) {
        if (disposed || ui.retired || needsRecovery(ui, err.details)) return;
        const info = err.details;
        const code = info?.code ?? err.code;
        const committedOrPending = Boolean(info?.blobPublished || info?.noteCommitted ||
          info?.pendingRecovery || info?.lockReleased === false);
        const terminalNonCommitted = !committedOrPending && typeof code === "string" && TERMINAL_COMMIT_ERRORS.has(code);
        if (!terminalNonCommitted) {
          return offerCheck(commitArgs, ticket, ui, originalName, err);
        }
        if (CANCELABLE_COMMIT_ERRORS.has(code) && info?.retryable !== false) {
          await call("ingest_cancel", { uploadId: commitArgs.uploadId }).catch(() => {});
        }
        checks.delete(ui);
        ui.finish(() => errorLabel(code, "无法核对回执，请检查图库，勿重复投递"), true);
        render();
        return;
      }
      try { await complete(receipt, ticket, ui, originalName); }
      finally {
        checks.delete(ui);
        if (!disposed) render();
      }
    }, "核对入库状态");
  }

  async function transfer(file, via, ticket, ui, controller) {
    const { signal } = controller;
    let receipt;
    try {
      signal.throwIfAborted();
      ui.progress(msg("准备上传"), 0);
      // Files are sent one at a time in the user's order. Do not start the
      // next file of an earlier batch against a different conversation.
      const current = await syncConversation();
      if (current !== ticket.conversationId) return ui.finish(msg("对话已切换 · 尚未上传"));
      const transferCall = (name, args, ...rest) => {
        if (name === "ingest_commit") {
          ui.sha256 = args.expectedSha256;
          candidates.add(ui);
        }
        return call(name, args, ...rest);
      };
      receipt = await uploadFile(file, via, { call: transferCall, signal, progress: ui.progress, translate: msg });
    } catch (err) {
      if (disposed || ui.retired) return;
      const info = err.details;
      const ensureRow = () => { if ("parentNode" in ui.row && !ui.row.parentNode) jobs.append(ui.row); };
      const preCommitLock = !err.commitArgs && !info?.noteCommitted && !info?.blobPublished && !info?.pendingRecovery &&
        (err.code === "CONFIG_LOCK_RECOVERY" || info?.lockReleased === false || info?.lockRecovery === "offline-lock-recovery");
      if (preCommitLock) {
        ensureRow();
        return ui.finish(() => err.code === "CONFIG_LOCK_RECOVERY"
          ? errorLabel("CONFIG_LOCK_RECOVERY")
          : errorLabel(err.code, "入库未确认，请检查图库和文件格式") + " · " + errorLabel("CONFIG_LOCK_RECOVERY"), true);
      }
      if (needsRecovery(ui, info)) {
        ensureRow();
        return;
      }
      if (err.commitArgs) {
        ensureRow();
        return offerCheck(err.commitArgs, ticket, ui, file.name, err);
      }
      if (signal.aborted) return ui.row.remove();
      if (info?.noteCommitted || info?.blobPublished || info?.pendingRecovery) {
        ensureRow();
        return ui.finish(msg("{0} · 需恢复，请勿重复投递", msg(info.noteCommitted ? "已入库" : "提交状态待核对")), true);
      }
      return ui.finish(() => errorLabel(err.code, "入库未确认，请检查图库和文件格式"), true);
    }
    await complete(receipt, ticket, ui, file.name, file);
  }

  async function complete(receipt, ticket, ui, originalName, file) {
    if (disposed || ui.retired || needsRecovery(ui, receipt)) return;
    ui.sha256 = receipt.sha256;
    if (ui.deleted.has(receipt.sha256)) return ui.retire();
    // A denied commit may be the first evidence of a silent host switch.
    // Rebind the tray even when we won't be sending a context update.
    if (!receipt.attachAllowed || receipt.beginConversationId !== ticket.conversationId) {
      await syncConversation().catch(() => notify(t("请刷新以确认当前对话")));
    }
    Promise.resolve().then(refresh).catch(() => notify(t("已入库 · 图库刷新失败")));
    if (receipt.pendingRecovery || receipt.indexUpdated === false) {
      return ui.finish(msg("已入库 · 资料库需恢复，未添加到输入框"), true);
    }
    if (!candidates.has(ui)) return ui.finish(msg("已入库"));
    ui.attaching = true;
    await attachReceipt(receipt, ticket, ui, originalName, file);
  }

  const waiting = new Set();
  const pending = el("div", "capture-job");
  const summary = el("span", "capture-message");
  const cancelAll = el("button", "capture-action", msg("取消等待"));
  pending.append(summary, cancelAll);
  cancelAll.onclick = () => {
    for (const ui of waiting) ui.action.onclick();
  };
  function summarize() {
    if (!waiting.size) return pending.remove();
    setText(summary, msg("另有 {0} 张等待上传", waiting.size));
    jobs.append(pending);
  }

  function enqueue(files, via) {
    if (disposed || document.querySelector?.("dialog[open]")) return;
    const ticket = pills.ticket();
    for (const file of files) {
      const ui = rowFor(file);
      const issue = fileProblem(file, msg);
      if (issue) {
        ui.finish(issue, true);
        continue;
      }
      const controller = new AbortController();
      active.add(controller);
      if (active.size > 1) {
        ui.row.hidden = true;
        waiting.add(ui);
      }
      ui.action.onclick = () => {
        controller.abort();
        if (waiting.delete(ui)) summarize();
        ui.row.remove();
      };
      tail = tail.then(() => {
        if (waiting.delete(ui)) summarize();
        ui.row.hidden = false;
        return transfer(file, via, ticket, ui, controller);
      })
        .catch(() => { if (!disposed) ui.finish(msg("请检查投递状态"), true); })
        .finally(() => {
          active.delete(controller);
          if (!disposed) render();
        });
    }
    summarize();
    render();
  }

  drop.onclick = () => input.click();
  input.onchange = () => {
    if (visible()) enqueue(Array.from(input.files), "app-picker");
    input.value = "";
  };
  const listen = (name, fn) => document.addEventListener(name, event => {
    if (visible()) fn(event);
  }, { signal: listeners.signal });
  listen("paste", event => {
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    let images = Array.from(clipboard.files).filter(f => f.type.startsWith("image/"));
    if (!images.length) images = Array.from(clipboard.items).filter(i => i.type.startsWith("image/"))
      .map(i => i.getAsFile()).filter(Boolean);
    if (!images.length) return;
    event.preventDefault();
    enqueue(images, "app-paste");
  });
  function highlight(active) {
    drop.classList.toggle("is-dragging", active);
  }
  listen("dragover", event => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    highlight(true);
  });
  listen("dragleave", event => { if (!event.relatedTarget) highlight(false); });
  listen("dragend", () => highlight(false));
  listen("drop", event => {
    highlight(false);
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    enqueue(event.dataTransfer.files, "app-drop");
  });

  render();
  return {
    attach, toggleFull, close: queue.close,
    setCompact,
    setFull: (entries, add) => pills.setFull(entries, add),
    reorder: ids => pills.reorder(ids),
    queueSnapshot: () => ({
      items: pills.items, captureRoot: root, rail: queue.rail,
      getDialogGrid: queue.getDialogGrid, isDialogOpen: queue.isDialogOpen,
      canReorder: () => visible() && !historyOpen && pills.size > 1 && pills.canReorder,
    }),
    deleteRecord(sha256) {
      pruneHistory(sha256);
      invalidateCandidates(sha256);
      return pills.deleteRecord(sha256);
    },
    setDeleteGen(gen, submit) {
      if (gen !== deleteGen) {
        pruneHistory();
        if (deleteGen !== undefined) invalidateCandidates();
        deleteGen = gen;
      }
      return pills.setDeleteGen(gen, submit);
    },
    refreshTitle(detail) {
      pills.refreshTitle(detail);
      queue.render(pills.items);
      if (history.some(item => item.sha256 === detail.sha256)) refreshHistory();
    },
    get busy() { return uploading() || pills.busy; },
    get conversationId() { return pills.conversationId; },
    selection: sha256 => pills.selection(sha256),
    async checkConsumption() {
      const before = afterPrune;
      await monitor.check();
      if (visible()) return before === afterPrune ? refreshHistory() : afterPrune;
    },
    setPrewarm(send, results = false, generation) {
      // A different pane cleared crops. Retire just cache-backed hits,
      // preserving direct reads, attachment tickets and explicit attempts.
      if (Number.isSafeInteger(generation) && generation > cropGen) {
        cropGen = generation;
        for (const [id, warm] of warmStates) {
          if (warm.state !== "ready") continue;
          warm.state = "cold";
          queue.setWarm(id, "cold");
        }
      }
      if (prewarm === send && withResult === results) return;
      clearTimeout(timer);
      timer = undefined;
      ++prewarmSeq;
      waiter?.abort();
      waiter = undefined;
      for (const id of warmStates.keys()) forgetWarm(id);
      sent = [];
      wanted = undefined;
      if (serverDirty) needsRecoveryClear = true;
      prewarm = send;
      withResult = results;
      reconcilePrewarm();
    },
    setHidden(hidden) {
      root.hidden = hidden;
      if (!hidden) return monitor.resume();
      queue.close();
      highlight(false);
      monitor.schedule();
    },
    setConversation(id) {
      if (id !== pills.conversationId) queue.close();
      pills.setConversation(id);
    },
    destroy() {
      disposed = true;
      read?.abort();
      thumbs.clear();
      reconcilePrewarm();
      monitor.stop();
      queue.destroy();
      listeners.abort();
      pills.retire();
      candidates.clear();
      checks.clear();
      waiting.clear();
      for (const controller of active) controller.abort();
      root.replaceChildren();
    },
  };
}
