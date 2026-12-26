// Best-effort, process-local watermarks, never a vault record or an operation log.
import { randomUUID } from "node:crypto";
import { managedPath, sourceFileIdentity } from "./shared.mjs";

const ttl = 45 * 60 * 1000;
const limit = 4096;

export const conversationField = "antigravity.google/conversation_id";
export function conversationKey(raw) {
  const id = typeof raw === "string" ? raw.trim() : "";
  return id && Buffer.byteLength(id) <= 4096 && !/[\x00-\x1f\x7f\uD800-\uDFFF\uFFFD]/u.test(id) ? id : null;
}

function key(vault, conversation, { sha256, region }) {
  const area = region ? `roi:${region.x},${region.y},${region.w},${region.h}` : "full";
  return JSON.stringify([vault, conversation, sha256.toLowerCase(), area]);
}

function cloneRegion(region) {
  if (!region) return null;
  const { x, y, w, h } = region;
  return { x, y, w, h };
}

// Peers do not share sequence fences. A watermark from stdio also carries
// the original file identity, never the identity of a later re-import.
function current(vault, source) {
  if (!source) return false;
  try { return sourceFileIdentity(managedPath(vault, source.file)) === source.identity; }
  catch { return false; }
}
export { current as currentSource };

// A delayed stdout callback may arrive after deletion (even after the
// same bytes are imported again). Keep a per-record start-sequence fence,
// independent of the LRU of existing credits. On eviction fail closed for
// old deliveries, rather than allowing a forgotten deletion to be replayed.
export class DeliveryFence {
  #seq = 0;
  #floor = 0;
  #deleted = new Map();

  get seq() { return this.#seq; }
  start() { return ++this.#seq; }

  invalidate(vault, sha256) {
    const id = JSON.stringify([vault, sha256]);
    this.#deleted.delete(id);
    this.#deleted.set(id, this.#seq);
    if (this.#deleted.size > limit) {
      const [oldest, seq] = this.#deleted.entries().next().value;
      this.#floor = seq;
      this.#deleted.delete(oldest);
    }
  }

  allows(vault, sha256, startedSeq) {
    return startedSeq > (this.#deleted.get(JSON.stringify([vault, sha256])) ?? this.#floor);
  }
}

export class ConsumptionTracker {
  #epoch = randomUUID();
  #fence = new DeliveryFence();
  #clearAllSeq = new Map();
  #clearConvSeq = new Map();
  #recent = new Map();
  #nextExpiry = Infinity;
  #now;

  constructor(now = Date.now) { this.#now = now; }

  start() { return this.#fence.start(); }

  allows(vault, sha256, startedSeq) { return this.#fence.allows(vault, sha256, startedSeq); }

  invalidateForSha(vault, sha256) {
    this.#fence.invalidate(vault, sha256);
    for (const [id, entry] of this.#recent) {
      if (entry.vault === vault && entry.sha256 === sha256) this.#recent.delete(id);
    }
  }

  // Expiry is independent of LRU order. Sweep lazily, only when the first
  // deadline is due, so stale entries cannot evict a younger, less-read item.
  #expire(now) {
    if (now < this.#nextExpiry) return;
    this.#nextExpiry = Infinity;
    for (const [id, entry] of this.#recent) {
      const deadline = entry.consumedAt + ttl;
      if (deadline <= now) this.#recent.delete(id);
      else this.#nextExpiry = Math.min(this.#nextExpiry, deadline);
    }
  }

  allowsHistory(vault, conversation, startedSeq) {
    const floor = this.#clearConvSeq.get(vault)?.get(conversation) ?? this.#clearAllSeq.get(vault) ?? 0;
    return startedSeq > floor;
  }

  record(vault, conversation, startedSeq, items, sources, { clearEpoch = 0 } = {}) {
    const consumedAt = this.#now();
    this.#expire(consumedAt);
    const historyHidden = !this.allowsHistory(vault, conversation, startedSeq);
    for (const item of items) {
      if (!/^[0-9a-f]{64}$/.test(item.sha256)) continue;
      if (!this.allows(vault, item.sha256, startedSeq)) continue;
      const source = sources?.get(item.sha256);
      if (sources && !current(vault, source)) continue;
      const id = key(vault, conversation, item);
      // A slow, earlier delivery cannot supersede a later start.
      if (this.#recent.get(id)?.startedSeq >= startedSeq) continue;
      this.#recent.delete(id);
      this.#recent.set(id, { vault, conversation, sha256: item.sha256, region: cloneRegion(item.region),
        startedSeq, consumedAt, source, persisted: false, historyHidden, clearEpoch });
      this.#nextExpiry = Math.min(this.#nextExpiry, consumedAt + ttl);
      if (this.#recent.size > limit) this.#recent.delete(this.#recent.keys().next().value);
    }
    return consumedAt; // Share the delivery timestamp with the optional disk write.
  }

  markPersisted(vault, conversation, items, startedSeq) {
    for (const item of items) {
      const entry = this.#recent.get(key(vault, conversation, item));
      if (entry && entry.startedSeq <= startedSeq) entry.persisted = true;
    }
  }

  // Clear only the history view. Even pre-clear reads awaiting stdout must
  // still be credited by query(), independently of the history clear floor.
  clearHistory(vault, conversation = null) {
    if (conversation === null) {
      this.#clearAllSeq.set(vault, this.#fence.seq);
      this.#clearConvSeq.delete(vault);
    } else {
      if (!this.#clearConvSeq.has(vault)) this.#clearConvSeq.set(vault, new Map());
      this.#clearConvSeq.get(vault).set(conversation, this.#fence.seq);
    }
    for (const entry of this.#recent.values()) {
      if (entry.vault === vault && (conversation === null || entry.conversation === conversation)) {
        entry.historyHidden = true;
      }
    }
  }

  history(vault, conversation, max = 64, { includePersisted = true } = {}) {
    if (!conversation) return [];
    this.#expire(this.#now());
    // Don't refresh LRU order or advance the delivery fence. Check identities
    // newest first so a short history needn't stat the entire conversation.
    const entries = [...this.#recent.values()]
      .filter(entry => entry.vault === vault && entry.conversation === conversation &&
        !entry.historyHidden && (includePersisted || !entry.persisted))
      .sort((a, b) => b.consumedAt - a.consumedAt || b.startedSeq - a.startedSeq);
    const history = [];
    for (const { sha256, region, consumedAt, startedSeq, source, persisted, clearEpoch } of entries) {
      if (history.length >= max) break;
      if (source && !current(vault, source)) continue;
      history.push({ sha256, region: cloneRegion(region), consumedAt, startedSeq, persisted, clearEpoch });
    }
    return history;
  }

  query(vault, conversation, items) {
    if (!conversation) return { epoch: null, seq: 0, consumed: items.map(() => null) };
    // An empty query after the host ACK fences off all earlier starts,
    // including writes still awaiting delivery. Regular polls are read-only.
    const seq = items.length ? this.#fence.seq : this.start();
    this.#expire(this.#now());
    const consumed = items.map(item => {
      const id = key(vault, conversation, item);
      const entry = this.#recent.get(id);
      if (!entry) return null;
      this.#recent.delete(id);
      if (entry.source && !current(vault, entry.source)) return null;
      this.#recent.set(id, entry); // refresh LRU order, not the TTL
      return entry.startedSeq;
    });
    return { epoch: this.#epoch, seq, consumed };
  }
}

export const consumption = new ConsumptionTracker();
