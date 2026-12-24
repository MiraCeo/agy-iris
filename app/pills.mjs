// A host context update replaces the entire previous set. Keep the desired
// draft separate from its delivery status; no context retry ever calls a tool.
export const MAX_PILLS = 8;

function clean(value) {
  return typeof value === "string"
    ? value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/gu, " ").trim()
    : "";
}

export function pillLabel(item, number = 0) {
  const title = [item.userTitle, item.aiTitle, item.originalName, item.originalNames?.[0], item.shortId]
    .map(clean).find(Boolean) || item.sha256.slice(0, 12);
  const prefix = number ? "▣ " : "🖼 ";
  const suffix = number ? " · 区域" + number : "";
  const available = 48 - [...prefix, ...suffix].length;
  const chars = Array.from(title);
  return prefix + (chars.length > available ? chars.slice(0, available - 1).join("") + "…" : title) + suffix;
}

export function makePill(item, region = null, number = 1) {
  const { sha256 } = item;
  const { width, height } = item.image ?? item;
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) ||
      ![width, height].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error("图片信息无效");
  let box = null;
  if (region !== null) {
    const { x, y, w, h } = region;
    if (![x, y, w, h].every(Number.isSafeInteger) || x < 0 || y < 0 || w <= 0 || h <= 0 ||
        x + w > width || y + h > height) throw new Error("区域超出原图");
    box = { x, y, w, h }; // canonical field order, regardless of caller
  }
  const label = pillLabel(item, box ? number : 0);
  const text = box
    ? "[agy-iris] Original 0-based unrotated pixels.\nref=" + sha256 + "\niris_crop boxes=" + JSON.stringify([box])
    : "[agy-iris] Original image " + width + "×" + height + '.\nref=' + sha256 + '\nUse iris_inspect; use layout:"pages" for full reading.';
  return { key: sha256 + JSON.stringify(box), label, text };
}

export class PillSet {
  #drafts = new Map();
  #autoPending = new Set();
  #tail = Promise.resolve();
  #revision = 0;
  #lastSwitch = 0;
  #generation = 0;
  #conversationId = null;
  #draft = null;
  #update;
  #sync;
  #onChange;
  #status = "idle";

  constructor({ updateModelContext, syncConversation, onChange = () => {} }) {
    this.#update = updateModelContext;
    this.#sync = syncConversation;
    this.#onChange = onChange;
  }

  get generation() { return this.#generation; }
  get conversationId() { return this.#conversationId; }
  get status() { return this.#status; }
  get items() { return this.#draft ? Array.from(this.#draft.pills.values()) : []; }

  #publish(status) {
    this.#status = status;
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
      this.#draft = this.#drafts.get(key) ?? { pills: new Map(), nextRegion: 1 };
      this.#drafts.delete(key);
      this.#drafts.set(key, this.#draft);
      if (this.#drafts.size > 32) this.#drafts.delete(this.#drafts.keys().next().value);
    }
    // Never push an old draft into a freshly switched composer.
    this.#publish(this.#draft?.pills.size ? "pending" : "idle");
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

  async add(item, region = null, ticket = this.ticket(), receipt) {
    const reason = this.blocked(ticket, receipt);
    if (reason) return reason;
    if (region !== null && item.pixelOpsSupported !== true) return "unsupported";
    const { pills, nextRegion } = this.#draft;
    const pill = makePill(item, region, nextRegion);
    if (pills.has(pill.key)) return "duplicate";
    if (pills.size >= MAX_PILLS) return "full";
    if (region) this.#draft.nextRegion++;
    pills.set(pill.key, pill);
    if (receipt) this.#autoPending.add(pill.key);
    return this.#send(ticket, receipt);
  }

  async remove(key) {
    if (!this.#draft?.pills.delete(key)) return "absent";
    this.#autoPending.delete(key);
    return this.#draft.pills.size ? this.#send() : this.clear();
  }

  async clear() {
    ++this.#generation;
    if (!this.#draft) return "missing";
    this.#draft.pills.clear();
    this.#autoPending.clear();
    this.#draft.nextRegion = 1;
    return this.#send();
  }

  retry() { return this.#send(); }

  #send(ticket = this.ticket(), receipt) {
    const revision = ++this.#revision;
    const items = this.items;
    const content = items.map(({ text, label }) => ({ type: "text", text, _meta: { label } }));
    this.#publish("syncing");
    this.#tail = this.#tail.then(async () => {
      // The host replaces its whole context. Only the newest unsent
      // snapshot may be delivered, even when a non-final pill was removed.
      const stale = () => this.blocked(ticket, receipt) ?? (revision !== this.#revision ? "superseded" : null);
      if (stale()) return stale();
      let status;
      try {
        // A queued snapshot may have been waiting for the previous host ACK.
        if (this.#sync) {
          const id = await this.#sync();
          if (!this.blocked(ticket)) this.setConversation(id);
        }
        // Cross-check the queued identity, the server's begin binding and
        // the latest host-confirmed identity immediately before sending.
        if (stale()) return stale();
        const reply = await this.#update({ content });
        status = reply?.isError ? "failed" : content.length ? "attached" : "idle";
        // Submitting a snapshot is not an ACK. A late success must not
        // acknowledge a replacement with the same SHA in a new draft.
        if (!reply?.isError && !this.blocked(ticket, receipt)) {
          for (const item of items) {
            if (this.#draft.pills.get(item.key) === item) this.#autoPending.delete(item.key);
          }
        }
      } catch {
        status = "failed";
      }
      if (stale()) return stale();
      if (revision === this.#revision) this.#publish(status);
      return status;
    });
    return this.#tail;
  }
}
