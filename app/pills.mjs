import { planQueuePacking } from "../src/pack-grouping.mjs";
import { resolvePillName } from "../src/pill-source.mjs";
import { timestamp } from "../src/timestamp.mjs";
import { key, t } from "./i18n.mjs";

export { classifyPlaceholder, resolvePillName } from "../src/pill-source.mjs";

// A host context update replaces the entire previous set. Keep the desired
// draft separate from its delivery status. A retry never repeats an upload.
export const MAX_PILLS = 8;
export const MAX_LABEL_POINTS = 60;
const pillKey = (sha256, regionKey = "full") => sha256 + ":" + regionKey;

let showSeconds = true;
export function getShowSeconds() { return showSeconds; }
export function setShowSeconds(value) { showSeconds = Boolean(value); }

function milliseconds(value) {
  if (Number.isSafeInteger(value) && Number.isFinite(new Date(value).getTime())) return value;
  return timestamp(value);
}

export function resolveLabelTime(item) {
  // Drafts retain only the normalized instant, not the source metadata.
  return milliseconds(item.firstSeenAt) ?? milliseconds(item.image?.fileMtime) ?? milliseconds(item.fileMtime) ??
    (item.nameKind ? milliseconds(item.labelTimeMs) : null);
}

export function formatLabelTime(ms, { showSeconds = true } = {}) {
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return "";
  const pad = n => String(n).padStart(2, "0");
  return pad(date.getMonth() + 1) + "-" + pad(date.getDate()) + " " + pad(date.getHours()) + ":" +
    pad(date.getMinutes()) + (showSeconds ? ":" + pad(date.getSeconds()) : "");
}

// Only placeholders are localized. Keep the raw name on the draft and
// format it at render/send time, not as an edit when display settings change.
export function formatPlaceholder(item, options = {}) {
  const { nameKind, title } = resolvePillName(item);
  if (nameKind === "name" || nameKind === "sha") return title;
  const { showDimensions = true } = options;
  const source = t(nameKind === "screenshot" ? key("截图") : key("剪贴板"));
  const when = formatLabelTime(resolveLabelTime(item), { showSeconds: options.showSeconds ?? getShowSeconds() });
  const label = source + (when ? " " + when : "");
  if (!showDimensions) return label;
  const { width, height } = item.image ?? item;
  return label + " · " + (item.region?.w ?? width) + "×" + (item.region?.h ?? height);
}

function labelParts(item, number) {
  const prefix = number ? "▣ " : "🖼 ";
  const suffix = number ? t(" · 区域{0}", number) : "";
  const body = formatPlaceholder(item);
  const available = MAX_LABEL_POINTS - Array.from(prefix + suffix).length;
  const points = Array.from(body);
  const name = points.length > available ? points.slice(0, available - 1).join("") + "…" : body;
  return { prefix, name, suffix };
}

export function formatPillLabel(item, number = item.number ?? 0) {
  const { prefix, name, suffix } = labelParts(item, number);
  return prefix + name + suffix;
}
export { formatPillLabel as pillLabel };

// The card already has its own region badge.
export function formatQueueName(item) {
  return labelParts(item, item.number).name;
}

export function makePill(item, region = null, number = 1) {
  const { sha256 } = item;
  const { width, height } = item.image ?? item;
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) ||
      ![width, height].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error(t("图片信息无效"));
  let box = null;
  if (region !== null) {
    const { x, y, w, h } = region;
    if (![x, y, w, h].every(Number.isSafeInteger) || x < 0 || y < 0 || w <= 0 || h <= 0 ||
        x + w > width || y + h > height) throw new Error(t("区域超出原图"));
    box = { x, y, w, h }; // canonical field order, regardless of caller
  }
  const text = box
    ? "[agy-iris] Original 0-based unrotated pixels.\nref=" + sha256 + "\niris_crop boxes=" + JSON.stringify([box])
    : "[agy-iris] Original image " + width + "×" + height + '.\nref=' + sha256 + '\nUse iris_inspect; use layout:"pages" for full reading.';
  const regionKey = box ? "roi:" + [box.x, box.y, box.w, box.h].join(",") : "full";
  // Filename elision is a Gallery/Viewer presentation choice only.
  const { title, nameKind } = resolvePillName(item);
  const pill = {
    key: pillKey(sha256, regionKey), regionKey, sha256, region: box && Object.freeze(box),
    number: box ? number : 0, width, height, format: (item.image ?? item).format,
    title, nameKind, labelTimeMs: resolveLabelTime(item), bytes: item.bytes ?? item.image?.bytes,
    browserPreviewEligible: item.browserPreviewEligible ?? item.nativePreviewEligible,
    pixelOpsSupported: item.pixelOpsSupported, text,
  };
  pill.label = formatPillLabel(pill);
  return pill;
}

// Group only at send time. The composer can drop any pill independently,
// so every member still names its own source and, for crops, its own box.
export function formatModelContext(items) {
  const { groups, byIndex } = planQueuePacking(items);
  const counts = { sheet: 0, crop: 0 };
  const numbers = groups.map(({ kind }) => ++counts[kind]);
  return items.map((item, i) => {
    let text = item.text;
    const part = byIndex[i];
    if (part) {
      const { kind, group, groupIndex, memberIndex, groupSize: k } = part;
      const { width, height, sha256, region } = item;
      const name = `${kind} group ${numbers[groupIndex]}`;
      const crop = kind === "crop";
      const source = crop ? "0-based unrotated pixels" : `image ${width}×${height}`;
      const detail = memberIndex ? `part of ${name} above if still attached`
        : crop ? `${k} regions on same image` : `${k} images, 1:1 on <=2000×2000`;
      text = `[agy-iris] Original ${source}. Packed ${name} (${memberIndex + 1}/${k}, ${detail}).\nref=${sha256}`;
      if (crop) text += "\nbox=" + JSON.stringify(region);
      if (!memberIndex) {
        const batch = JSON.stringify(group.indices.map(j => crop ? items[j].region : items[j].sha256));
        text += crop
          ? `\nRecommended single call (omit any removed boxes): iris_crop ref=${sha256} boxes=${batch}`
          : `\nRecommended single call (omit any removed items): iris_sheet refs=${batch} grid="pack"`;
      }
    }
    return { type: "text", text, _meta: { "com.google.antigravity/ui": { label: formatPillLabel(item) } } };
  });
}

export class PillSet {
  #drafts = new Map();
  #autoPending = new Set();
  #waitingAdds = new Map();
  #checks = new Map();
  #queue;
  #revision = 0;
  #lastSwitch = 0;
  #generation = 0;
  #nextInstance = 0;
  #read;
  #deleteGen;
  #reconciling;
  #unverified = false;
  #lostGeneration = false;
  #recordIds = new WeakMap();
  #conversationId = null;
  #draft = null;
  #update;
  #sync;
  #pendingHost;
  #onChange;
  #status = "idle";
  #sends = 0;
  #retired = false;

  constructor({ updateModelContext, syncConversation, pendingHost, readConsumption, sendQueue, onChange = () => {} }) {
    this.#update = updateModelContext;
    this.#sync = syncConversation;
    this.#pendingHost = pendingHost;
    this.#read = readConsumption;
    this.#queue = sendQueue ?? { tail: Promise.resolve() };
    this.#onChange = onChange;
  }

  get generation() { return this.#generation; }
  get conversationId() { return this.#conversationId; }
  get status() { return this.#status; }
  get items() { return this.#draft ? Array.from(this.#draft.pills.values(), item => ({ ...item })) : []; }
  // No labels, context strings, previews or mutable draft references. A
  // region is already frozen by makePill; sequence zero is a valid baseline.
  snapshot() {
    const items = Array.from(this.#draft?.pills.values() ?? [],
      ({ instanceId, sha256, region, attachedSeq, serverEpoch }) =>
        Object.freeze({ instanceId, sha256, region, attachedSeq, serverEpoch }));
    return Object.freeze({ ...this.ticket(), items: Object.freeze(items) });
  }
  geometry(instanceId) {
    for (const item of this.#draft?.pills.values() ?? []) {
      if (item.instanceId !== instanceId) continue;
      const { width, height, pixelOpsSupported } = item;
      return Object.freeze({ width, height, pixelOpsSupported });
    }
    return null;
  }
  get size() { return this.#draft?.pills.size ?? 0; }

  // Deletion is a desired host edit, not consumption. Retire matching
  // instances across every draft, including waits not yet in the queue.
  deleteRecord(sha256) {
    for (const [key, wait] of this.#waitingAdds) {
      if (key.startsWith(sha256 + ":")) wait.removals++;
    }
    return this.#removeDeleted(item => item.sha256 === sha256, true);
  }

  #removeDeleted(matches, submit) {
    let changed = false;
    for (const draft of this.#drafts.values()) {
      for (const [key, item] of draft.pills) {
        if (!matches(item)) continue;
        draft.pills.delete(key);
        if (draft === this.#draft) {
          changed = true;
          this.#autoPending.delete(key);
        }
      }
      if (!draft.pills.size) draft.nextRegion = 1;
    }
    if (!changed) return;
    if (submit) {
      this.#draft.removalPending = true;
      return this.#send();
    }
    ++this.#revision;
    this.#publish("pending");
  }

  // A SHA alone cannot distinguish deletion followed by re-import. Capture
  // an opaque witness before the first send, and never re-pin a stale pill.
  async #checkRecords(items, gen, ticket) {
    // Only sends need host revalidation. An open must never await a
    // nested open while reconciling the drafts it just sampled.
    const result = ticket ? await this.#watermark(ticket, items, [], true) :
      await this.#read({ checkRecords: true, items: items.map(({ sha256, region }) => ({ sha256, region })) });
    if (result?.deleteGen !== gen || !Array.isArray(result.recordIds) || result.recordIds.length !== items.length ||
        !result.recordIds.every(id => id === null || (typeof id === "string" && /^[a-f0-9]{64}$/.test(id)))) {
      throw new Error(t("无法确认当前对话的图片状态"));
    }
    const removed = [];
    items.forEach((item, i) => {
      const id = result.recordIds[i], pin = this.#recordIds.get(item);
      if (!id || (pin.id !== undefined ? pin.id !== id : pin.gen !== gen)) removed.push(item);
      else pin.id = id;
    });
    return removed;
  }

  setDeleteGen(gen, submit = true) {
    // A diagnostic open on an unreadable journal isn't proof of deletion.
    this.#lostGeneration = gen === undefined && this.#deleteGen !== undefined;
    if (gen === undefined) return;
    if (this.#deleteGen === gen && (this.#reconciling || !this.#unverified)) return this.#reconciling;
    this.#deleteGen = gen;
    this.#unverified = false;
    this.#reconciling = undefined;
    for (const wait of this.#waitingAdds.values()) wait.removals++;
    const items = [...this.#drafts.values()].flatMap(draft => [...draft.pills.values()]);
    if (!items.length) return;
    this.#unverified = true;
    const ticket = this.ticket();
    // Never await a replacement host write from inside an open/pre-send:
    // it is serialized behind the very send whose preflight we are doing.
    const scan = async () => {
      const removed = new Set();
      for (let i = 0; i < items.length; i += MAX_PILLS) {
        if (this.#retired || this.#deleteGen !== gen) return;
        const group = items.slice(i, i + MAX_PILLS);
        const stale = await this.#checkRecords(group, gen);
        for (const item of stale) removed.add(item);
      }
      if (this.#retired || this.#deleteGen !== gen || this.#lostGeneration) return;
      this.#unverified = false;
      if (removed.size) this.#removeDeleted(item => removed.has(item), submit && !this.blocked(ticket));
    };
    const job = scan().finally(() => {
      if (this.#reconciling === job) this.#reconciling = undefined;
    });
    return this.#reconciling = job;
  }
  // A title edit is not an attachment. Keep the same instances and delivery
  // baselines across conversation switches; never schedule a host write.
  refreshTitle({ sha256, userTitle, aiTitle, originalNames, pillNameHint }) {
    const { title, nameKind } = resolvePillName({ sha256, userTitle, aiTitle, originalNames, pillNameHint });
    for (const draft of this.#drafts.values()) for (const item of draft.pills.values()) {
      if (item.sha256 !== sha256) continue;
      Object.assign(item, { title, nameKind });
      item.label = formatPillLabel(item);
    }
  }
  get busy() {
    if (this.#sends || this.#waitingAdds.size) return true;
    for (const draft of this.#drafts.values()) {
      if (draft.pills.size || draft.removalPending) return true;
    }
    return false;
  }

  retire() {
    this.#retired = true;
    this.setConversation(null);
    this.#checks.clear();
    this.#drafts.clear();
    this.#waitingAdds.clear();
    this.#autoPending.clear();
  }

  selection(sha256) {
    let fullIndex = 0, regionCount = 0, index = 0;
    for (const item of this.#draft?.pills.values() ?? []) {
      index++;
      if (item.sha256 !== sha256) continue;
      if (item.region) regionCount++;
      else fullIndex = index;
    }
    return { fullIndex, regionCount, canAttach: !!this.#conversationId };
  }

  #publish(status = this.#status) {
    // An empty draft needs a retry only for an outstanding user removal.
    this.#status = this.size || this.#draft?.removalPending ? status : "idle";
    this.#onChange();
  }

  setConversation(id) {
    const key = typeof id === "string" ? id.trim() || null : null;
    if (key === this.#conversationId) return;
    // A commit can finish just before the host reports a switch. Remove its
    // unacknowledged token immediately: even an A → B → A switch must not let the
    // next unrelated edit replay an automatic attachment.
    for (const key of this.#autoPending) this.#draft.pills.delete(key);
    this.#autoPending.clear();
    this.#lastSwitch = ++this.#generation;
    ++this.#revision;
    this.#conversationId = key;
    this.#draft = null;
    if (key) {
      this.#draft = this.#drafts.get(key) ?? { pills: new Map(), nextRegion: 1, removalPending: false };
      this.#drafts.delete(key);
      this.#drafts.set(key, this.#draft);
      if (this.#drafts.size > 32) this.#drafts.delete(this.#drafts.keys().next().value);
    }
    // Never push an old draft into a freshly switched composer.
    this.#publish("pending");
  }

  ticket() { return { conversationId: this.#conversationId, generation: this.#generation }; }

  blocked(ticket, receipt) {
    if (!ticket.conversationId || !this.#conversationId || receipt?.reason === "NO_CONVERSATION") return "missing";
    if (ticket.conversationId !== this.#conversationId || ticket.generation < this.#lastSwitch ||
        (receipt !== undefined && (receipt?.attachAllowed !== true ||
          receipt.beginConversationId !== ticket.conversationId))) return "changed";
    if (this.#generation !== ticket.generation) return "cleared";
    return null;
  }

  async toggleFull(item, preview) {
    const key = pillKey(item.sha256);
    if (!this.#draft?.pills.has(key)) return this.add(item, null, this.ticket(), undefined, preview);
    const result = await this.remove(key);
    return ["idle", "attached"].includes(result) ? "removed" : result;
  }

  get #verified() {
    return !!this.#draft && !this.#retired && !this.#lostGeneration && !this.#unverified;
  }

  get canReorder() {
    if (!this.#verified) return false;
    const pending = this.#pendingHost?.();
    pending?.catch?.(() => {});
    return !pending;
  }

  async reorder(instanceIds) {
    const ticket = this.ticket(), gen = this.#deleteGen;
    if (!this.canReorder || !Array.isArray(instanceIds) || instanceIds.length !== this.size ||
        new Set(instanceIds).size !== this.size) return "superseded";
    const { pills } = this.#draft;
    const live = [...pills.values()];
    const next = Array.from(instanceIds, id => live.find(item => item.instanceId === id));
    if (next.includes(undefined) || this.blocked(ticket) || gen !== this.#deleteGen) return "superseded";
    if (next.every((item, i) => item === live[i])) return this.#status;
    // The Map order is the send order. Never replace the record witnesses,
    // ROI numbers, or objects that a pending ACK is about to bind.
    pills.clear();
    for (const item of next) pills.set(item.key, item);
    return this.#send(ticket);
  }

  // Receipt detail and capacity checks may overlap. Only an explicit remove
  // invalidates earlier waits for this key, never a poll or an unrelated edit.
  watchRemoval(sha256, regionKey) {
    return this.#watch(pillKey(sha256, regionKey));
  }

  #watch(key) {
    const wasBusy = this.busy;
    const edits = this.#waitingAdds.get(key) ?? { waiters: 0, removals: 0 };
    const version = edits.removals;
    this.#waitingAdds.set(key, edits);
    edits.waiters++;
    if (!this.#retired && !wasBusy) this.#onChange();
    let released = false;
    return {
      get removed() { return edits.removals !== version; },
      release: () => {
        if (released) return;
        released = true;
        if (--edits.waiters === 0 && this.#waitingAdds.get(key) === edits) this.#waitingAdds.delete(key);
        if (!this.#retired && !this.busy) this.#onChange();
      },
    };
  }

  // One admission boundary per user edit, even for a multi-card drop. Keep
  // watches across both awaits, then mutate synchronously before the send.
  async #edit(ticket, apply, keys = [], adding = false) {
    const gen = this.#deleteGen, pending = this.#pendingHost?.();
    if (pending === true) return "changed";
    let waits;
    const blocked = () => this.blocked(ticket) ??
      (gen !== this.#deleteGen || waits?.some(wait => wait.removed) ? "superseded" : null);
    // A consumed item must not occupy the last slot or block a manual re-add.
    const needsRead = () => adding && this.#read && this.size &&
      (this.size + keys.length > MAX_PILLS || keys.some(key => this.#draft.pills.has(key)));
    if (!pending && !needsRead()) return blocked() ?? apply(gen);
    // Keyless edits also own a busy lease while waiting for the host.
    waits = (keys.length ? keys : [""]).map(key => this.#watch(key));
    try {
      if (pending) {
        try {
          const host = await pending;
          if (typeof host === "string" && host !== ticket.conversationId) return "changed";
        } catch { return "failed"; }
      }
      if (!blocked() && needsRead()) {
        try { await this.checkConsumption(); } catch { /* retain on uncertain delivery */ }
      }
      return blocked() ?? apply(gen);
    } finally {
      for (const wait of waits) wait.release();
    }
  }

  #insert(pill, item, preview, gen, receipt) {
    const entry = { ...pill, instanceId: ++this.#nextInstance,
      attachedSeq: null, serverEpoch: null, vaultKey: null, preview };
    // A late upload detail might already describe a different import.
    this.#recordIds.set(entry, { gen, id: receipt ? undefined : item.recordId });
    this.#draft.pills.set(pill.key, entry);
    if (receipt) this.#autoPending.add(pill.key);
  }

  async add(item, region = null, ticket = this.ticket(), receipt, preview) {
    const reason = this.blocked(ticket, receipt);
    if (reason) return reason;
    if (region !== null && item.pixelOpsSupported !== true) return "unsupported";
    const { pills, nextRegion } = this.#draft;
    const pill = makePill(item, region, nextRegion);
    return this.#edit(ticket, gen => {
      if (pills.has(pill.key)) return "duplicate";
      if (pills.size >= MAX_PILLS) return "full";
      if (region) {
        // Another ROI may have been added during the capacity check.
        pill.number = this.#draft.nextRegion++;
        if (pill.number !== nextRegion) pill.label = formatPillLabel(pill);
      }
      this.#insert(pill, item, preview, gen, receipt);
      return this.#send(ticket, receipt);
    }, [pill.key], true);
  }

  async setFull(entries, add) {
    const ticket = this.ticket(), unique = new Map(), addedItems = [];
    const result = { ok: false, changed: false, added: 0, already: 0, skipped: 0, removed: 0, capped: false, addedItems };
    if (!this.#verified) return result;
    const { pills } = this.#draft;
    for (const entry of entries) {
      const item = entry.item ?? entry, key = pillKey(item.sha256);
      if (!unique.has(key)) unique.set(key, { item, preview: entry.preview, before: pills.get(key) });
    }
    const status = await this.#edit(ticket, gen => {
      if (!this.#verified) return "superseded";
      for (const [key, { item, preview, before }] of unique) {
        if (!add) {
          if (before && before === pills.get(key)) {
            this.#drop(key);
            result.removed++;
          } else result.skipped++;
        } else if (pills.has(key)) result.already++;
        else if (pills.size >= MAX_PILLS) {
          result.skipped++;
          result.capped = true;
        } else {
          let pill;
          try { pill = makePill(item); } catch { result.skipped++; continue; }
          this.#insert(pill, item, preview, gen);
          addedItems.push(item);
        }
      }
      result.added = addedItems.length;
      result.changed = !!(result.added || result.removed);
      if (!result.changed) return "idle";
      return add ? this.#send(ticket) : this.#submitRemoval();
    }, [...unique.keys()], add);
    result.ok = status === "idle" || status === "attached" || (status === "superseded" && result.changed);
    return result;
  }

  #drop(key) {
    this.#draft.pills.delete(key);
    const waiting = this.#waitingAdds.get(key);
    if (waiting) waiting.removals++;
    this.#autoPending.delete(key);
  }

  remove(key) {
    const item = this.#draft?.pills.get(key);
    return this.#edit(this.ticket(), () => {
      if (this.#draft?.pills.get(key) !== item) return "superseded";
      if (!item) return "absent";
      this.#drop(key);
      return this.#submitRemoval();
    });
  }

  clear() { return this.#edit(this.ticket(), () => this.#submitRemoval(true)); }

  #submitRemoval(clear = !this.size) {
    if (clear) {
      ++this.#generation;
      if (!this.#draft) return "missing";
      this.#draft.pills.clear();
      this.#autoPending.clear();
      this.#draft.nextRegion = 1;
    }
    this.#draft.removalPending = true;
    return this.#send();
  }

  retry() { return this.#draft ? this.#send() : Promise.resolve("missing"); }

  async #watermark(ticket, items, justAckedAuto = [], checkRecords = false) {
    const result = await this.#read({ ...(checkRecords && { checkRecords }), items: items.map(({ sha256, region }) => ({ sha256, region })) });
    // A read can be the only evidence of a hidden A → B → A switch. Never
    // adopt B from a delayed response, but invalidate A's outstanding upload
    // tickets before asking open for the latest identity. Transport errors
    // and malformed envelopes are not evidence of a switch.
    if (result?.conversationId !== ticket.conversationId &&
        (typeof result?.conversationId === "string" || (result?.conversationId === null && result.epoch === null))) {
      // open(B) may already have switched away from A. The conflicting ACK
      // still belongs to A's original instances, not to the current view.
      const origin = this.#drafts.get(ticket.conversationId);
      let removed = false;
      for (const item of justAckedAuto) {
        if (origin?.pills.get(item.key) !== item) continue;
        origin.pills.delete(item.key);
        removed = true;
      }
      if (this.blocked(ticket)) {
        // A late sample cannot rebind the host. Refresh only if A is back.
        if (removed && origin === this.#draft) this.#publish();
      } else if (this.#sync) {
        this.setConversation(null);
        const generation = this.#generation;
        const current = await this.#sync();
        if (this.#generation === generation) this.setConversation(current);
      }
      throw new Error(t("对话已切换"));
    }
    if (result?.conversationId !== ticket.conversationId || !result.vaultKey ||
        typeof result.epoch !== "string" || !result.epoch || !Number.isSafeInteger(result.seq) || result.seq < 0 ||
        !Array.isArray(result.consumed) || result.consumed.length !== items.length ||
        !result.consumed.every(n => n === null || (Number.isSafeInteger(n) && n > 0 && n <= result.seq))) {
      throw new Error(t("无法确认当前对话的图片状态"));
    }
    return result;
  }

  checkConsumption() {
    if (!this.#read || !this.size) return Promise.resolve();
    const ticket = this.ticket();
    const items = this.items.filter(item => item.attachedSeq !== null).sort((a, b) => a.instanceId - b.instanceId);
    if (!items.length) return Promise.resolve();
    // Stable request and result order across reorders of the same instances.
    const key = JSON.stringify([ticket.conversationId, ticket.generation, items.map(item => item.instanceId)]);
    if (!this.#checks.has(key)) {
      const flight = this.#checkItems(ticket, items).finally(() => this.#checks.delete(key));
      this.#checks.set(key, flight);
    }
    return this.#checks.get(key);
  }

  async #checkItems(ticket, items) {
    const { epoch, vaultKey, consumed } = await this.#watermark(ticket, items);
    if (this.blocked(ticket)) return;
    if (items.some(item => item.vaultKey !== vaultKey)) throw new Error(t("当前资料库已切换"));
    this.pruneConsumed(items.map(({ key, regionKey, instanceId }, i) => ({
      ...ticket, key, regionKey, instanceId, vaultKey, epoch, consumedSeq: consumed[i],
    })));
  }

  // This is local acknowledgement, not a user edit. In particular the last
  // removal must not clear the composer or invalidate an in-flight upload.
  pruneConsumed(matches) {
    let removed = 0;
    for (const match of matches) {
      const item = this.#draft?.pills.get(match.key);
      if (!item || match.generation !== this.#generation || match.conversationId !== this.#conversationId ||
          match.instanceId !== item.instanceId || match.regionKey !== item.regionKey ||
          match.vaultKey !== item.vaultKey || match.epoch !== item.serverEpoch ||
          item.attachedSeq === null || !Number.isSafeInteger(match.consumedSeq) ||
          match.consumedSeq <= item.attachedSeq) continue;
      this.#draft.pills.delete(item.key);
      removed++;
    }
    if (removed) this.#publish();
    return removed;
  }

  #send(ticket = this.ticket(), receipt) {
    this.#sends++;
    const revision = ++this.#revision;
    const snapshot = Array.from(this.#draft.pills.values());
    this.#publish("syncing");
    // Only the first synchronous render may hand off a File or bitmap.
    for (const item of snapshot) delete item.preview;
    let decremented = false;
    const finishSend = () => {
      if (decremented) return;
      decremented = true;
      this.#sends--;
    };
    const run = async () => {
      // The host replaces its whole context. Only the newest unsent
      // snapshot may be delivered, even when a non-final pill was removed.
      const stale = () => this.#retired ? "changed"
        : this.blocked(ticket, receipt) ?? (revision !== this.#revision ? "superseded" : null);
      if (stale()) return stale();
      let status;
      try {
        if (this.#read && snapshot.length) {
          await this.checkConsumption();
          if (stale()) return stale();
        }
        // A queued snapshot may have been waiting for the previous host ACK
        // (including an in-flight update from a retired vault generation).
        if (this.#sync) {
          const id = await this.#sync();
          if (!this.#retired && !this.blocked(ticket)) this.setConversation(id);
        }
        // Cross-check the queued identity, the server's begin binding and
        // the latest host-confirmed identity immediately before sending.
        if (stale()) return stale();
        // A poll can prune during either await without creating a new revision.
        // A removal is still a host edit if the last survivor was consumed.
        // Retrying a fully consumed draft without such an edit stays local.
        let items = snapshot.filter(item => this.#draft.pills.get(item.key) === item);
        if (items.length && this.#deleteGen !== undefined) {
          if (this.#lostGeneration) throw new Error(t("无法确认当前对话的图片状态"));
          const gen = this.#deleteGen;
          const removed = await this.#checkRecords(items, gen, ticket);
          const pending = this.#pendingHost?.();
          if (pending && pending !== true) await pending;
          if (stale()) return stale();
          if (gen !== this.#deleteGen || this.#lostGeneration || pending === true) throw new Error(t("无法确认当前对话的图片状态"));
          if (removed.length) {
            this.#removeDeleted(item => removed.includes(item), true);
            return "superseded";
          }
          items = items.filter(item => this.#draft.pills.get(item.key) === item);
        }
        if (!items.length && !this.#draft.removalPending) {
          finishSend();
          this.#publish("idle");
          return "idle";
        }
        const content = formatModelContext(items);
        const reply = await this.#update({ content });
        if (!reply?.isError && !this.#retired && !this.blocked(ticket, receipt)) {
          if (revision === this.#revision) this.#draft.removalPending = false;
          // ACK and baseline binding are separate. A transport failure after
          // ACK leaves a retryable draft, not an unacknowledged auto-upload.
          const justAckedAuto = [], unbound = [];
          for (const item of items) {
            if (this.#draft.pills.get(item.key) !== item) continue;
            if (this.#autoPending.delete(item.key)) justAckedAuto.push(item);
            if (item.attachedSeq === null) unbound.push(item);
          }
          // Reserve the boundary *after* ACK: reads from an older turn may
          // start while open or updateModelContext is still in flight.
          // A newer revision can retain some instances of this very ACK.
          if (this.#read && unbound.length) {
            const baseline = await this.#watermark(ticket, [], justAckedAuto);
            const changed = this.#retired ? "changed" : this.blocked(ticket, receipt);
            if (changed) return changed;
            if (items.some(item => item.vaultKey && item.vaultKey !== baseline.vaultKey)) {
              throw new Error(t("当前资料库已切换"));
            }
            for (const item of unbound) {
              if (this.#draft.pills.get(item.key) !== item || item.attachedSeq !== null) continue;
              item.attachedSeq = baseline.seq;
              item.serverEpoch = baseline.epoch;
              item.vaultKey = baseline.vaultKey;
            }
          }
        }
        status = reply?.isError ? "failed" : this.size ? "attached" : "idle";
      } catch {
        status = "failed";
      }
      if (stale()) return stale();
      finishSend();
      if (revision === this.#revision) this.#publish(status);
      return status;
    };
    const next = this.#queue.tail.then(run, run);
    this.#queue.tail = next.catch(() => {});
    return next.finally(finishSend);
  }
}
