// Best-effort, process-local watermarks, never a vault record or an operation log.
import { randomUUID } from "node:crypto";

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

export class ConsumptionTracker {
  #epoch = randomUUID();
  #seq = 0;
  #recent = new Map();
  #nextExpiry = Infinity;
  #now;

  constructor(now = Date.now) { this.#now = now; }

  start() { return ++this.#seq; }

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

  record(vault, conversation, startedSeq, items) {
    const consumedAt = this.#now();
    this.#expire(consumedAt);
    for (const item of items) {
      if (!/^[0-9a-f]{64}$/.test(item.sha256)) continue;
      const id = key(vault, conversation, item);
      // A slow, earlier delivery cannot supersede a later start.
      if (this.#recent.get(id)?.startedSeq >= startedSeq) continue;
      this.#recent.delete(id);
      this.#recent.set(id, { startedSeq, consumedAt });
      this.#nextExpiry = Math.min(this.#nextExpiry, consumedAt + ttl);
      if (this.#recent.size > limit) this.#recent.delete(this.#recent.keys().next().value);
    }
  }

  query(vault, conversation, items) {
    if (!conversation) return { epoch: null, seq: 0, consumed: items.map(() => null) };
    // An empty query after the host ACK fences off all earlier starts,
    // including writes still awaiting delivery. Regular polls are read-only.
    const seq = items.length ? this.#seq : this.start();
    this.#expire(this.#now());
    const consumed = items.map(item => {
      const id = key(vault, conversation, item);
      const entry = this.#recent.get(id);
      if (!entry) return null;
      this.#recent.delete(id);
      this.#recent.set(id, entry); // refresh LRU order, not the TTL
      return entry.startedSeq;
    });
    return { epoch: this.#epoch, seq, consumed };
  }
}

export const consumption = new ConsumptionTracker();
