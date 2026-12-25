// Volatile evidence of delivered original pixels, independent of consumption
// watermarks. Nothing here reads a file, renders an image or writes a log.
import { DeliveryFence } from "./consumption.mjs";

const ttl = 15 * 60 * 1000;
const perKey = 128, globalLimit = 4096;

function key(binding) {
  if (!binding) return;
  const { sessionKey, physicalVaultKey, conversationId, sha256, sourceIdentity } = binding;
  const parts = [sessionKey, physicalVaultKey, conversationId, sha256, sourceIdentity];
  if (parts.every(part => typeof part === "string" && part.trim())) return JSON.stringify(parts);
}

// Half-open, unrotated original coordinates only. Never round a gap away.
function rectangle(region) {
  if (!region) return;
  const { x, y, w, h } = region;
  if (![x, y, w, h].every(Number.isSafeInteger) || x < 0 || y < 0 || w <= 0 || h <= 0 ||
      !Number.isSafeInteger(x + w) || !Number.isSafeInteger(y + h)) return;
  return { x1: x, y1: y, x2: x + w, y2: y + h };
}

function covers(target, clips) {
  const edges = new Set([target.x1, target.x2]);
  for (const clip of clips) edges.add(clip.x1).add(clip.x2);
  const xs = [...edges].sort((a, b) => a - b);
  clips.sort((a, b) => a.y1 - b.y1);
  // Between two consecutive edges the active y intervals are constant.
  // Merge only contiguous or overlapping intervals, never their bounding box.
  for (let i = 1; i < xs.length; i++) {
    let end = target.y1;
    for (const r of clips) {
      if (r.x1 > xs[i - 1] || r.x2 < xs[i]) continue;
      if (r.y1 > end) return false;
      end = Math.max(end, r.y2);
      if (end === target.y2) break;
    }
    if (end !== target.y2) return false;
  }
  return true;
}

export class CropEvidenceTracker {
  #now;
  #fence = new DeliveryFence();
  #groups = new Map();
  #recent = new Set();
  #nextExpiry = Infinity;

  constructor(options = {}) {
    this.#now = typeof options === "function" ? options : options.now ?? (() => performance.now());
  }

  #remove(row) {
    this.#recent.delete(row);
    const { group } = row;
    group.rows.delete(row.id);
    if (!group.rows.size) this.#groups.delete(group.key);
  }

  #touch(row) {
    const { rows } = row.group;
    rows.delete(row.id);
    rows.set(row.id, row);
    this.#recent.delete(row);
    this.#recent.add(row);
  }

  // Recency and expiry are independent. Sweep only when a deadline is due,
  // before a stale rectangle could evict a live one from either LRU.
  #expire(now) {
    if (now < this.#nextExpiry) return;
    this.#nextExpiry = Infinity;
    for (const row of this.#recent) {
      if (now >= row.expires) this.#remove(row);
      else this.#nextExpiry = Math.min(this.#nextExpiry, row.expires);
    }
  }

  start() { return this.#fence.start(); }

  record(binding, regions, startedSeq = this.start()) {
    const k = key(binding);
    if (!k || !Array.isArray(regions) ||
        !this.#fence.allows(binding.physicalVaultKey, binding.sha256, startedSeq)) return;
    const now = this.#now();
    if (!Number.isFinite(now)) return;
    this.#expire(now);
    let group = this.#groups.get(k);
    for (const region of regions) {
      const r = rectangle(region);
      if (!r) continue;
      if (!group) {
        const { sessionKey, physicalVaultKey, sha256 } = binding;
        group = { key: k, sessionKey, physicalVaultKey, sha256, rows: new Map() };
        this.#groups.set(k, group);
      }
      const id = [r.x1, r.y1, r.x2, r.y2].join(":");
      const row = group.rows.get(id) ?? { ...r, id, group };
      row.expires = now + ttl; // only a new delivery renews the deadline
      this.#nextExpiry = Math.min(this.#nextExpiry, row.expires);
      this.#touch(row);
      if (group.rows.size > perKey) this.#remove(group.rows.values().next().value);
      if (this.#recent.size > globalLimit) this.#remove(this.#recent.values().next().value);
    }
  }

  coverage(binding, region) {
    const k = key(binding), target = rectangle(region);
    if (!k || !target) return "unverified";
    const now = this.#now();
    if (!Number.isFinite(now)) return "unverified";
    this.#expire(now);
    const group = this.#groups.get(k);
    if (!group) return "unverified";
    const clips = [];
    // Snapshot the bounded row list before changing its iteration order.
    for (const r of [...group.rows.values()]) {
      const x1 = Math.max(target.x1, r.x1), x2 = Math.min(target.x2, r.x2);
      const y1 = Math.max(target.y1, r.y1), y2 = Math.min(target.y2, r.y2);
      if (x1 >= x2 || y1 >= y2) continue;
      this.#touch(r);
      clips.push({ x1, x2, y1, y2 });
    }
    return covers(target, clips) ? "covered" : "unverified";
  }

  #discard(matches) {
    for (const group of this.#groups.values()) {
      if (!matches(group)) continue;
      for (const row of group.rows.values()) this.#recent.delete(row);
      this.#groups.delete(group.key);
    }
  }

  invalidateForSha(physicalVaultKey, sha256) {
    this.#fence.invalidate(physicalVaultKey, sha256);
    this.#discard(group => group.physicalVaultKey === physicalVaultKey && group.sha256 === sha256);
  }

  clearSession(sessionKey) {
    this.#discard(group => group.sessionKey === sessionKey);
  }

  clear() {
    this.#groups.clear();
    this.#recent.clear();
    this.#nextExpiry = Infinity;
  }
}

// One process-wide budget, but one independent identity per MCP session.
export const cropEvidence = new CropEvidenceTracker();
