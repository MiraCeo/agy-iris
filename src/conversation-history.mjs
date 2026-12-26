// App-only sent-history pointers. Display metadata always comes from the live
// index; model responses, source paths and image contents never belong here.
import fs from "node:fs";
import path from "node:path";
import { conversationKey } from "./consumption.mjs";
import { governanceError } from "./governance.mjs";
import { atomicWriteFile, InvalidParamsError, managedPath, physicalKey, requireVaultLock } from "./shared.mjs";

export const HISTORY_FILE = "conversation-history.json";
export const MAX_HISTORY_CONVERSATIONS = 256;
export const MAX_HISTORY_PER_CONVERSATION = 64;
export const MAX_CLEARED_CONVERSATIONS = 512;
export const MAX_HISTORY_BYTES = 4 * 1024 * 1024;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const fingerprint = s => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
const validCount = n => Number.isSafeInteger(n) && n >= 0;
const validId = id => typeof id === "string" && conversationKey(id) === id;
const compare = (a, b) => a === b ? 0 : a < b ? -1 : 1;

export function historyItemKey({ sha256, region }) {
  const area = region ? "roi:" + [region.x, region.y, region.w, region.h].join(",") : "full";
  return sha256 + ":" + area;
}

function compareHistoryEntries(a, b) {
  return b.consumedAt - a.consumedAt || compare(historyItemKey(a), historyItemKey(b));
}

function inspect(vaultDir) {
  const root = path.resolve(vaultDir), file = path.join(root, HISTORY_FILE);
  try {
    managedPath(root, file);
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return { file, identity: null };
    if (!stat.isFile() || stat.nlink !== 1n || physicalKey(fs.realpathSync.native(file)) !== physicalKey(file)) {
      throw governanceError("UNSAFE_VAULT_ENTRY");
    }
    return { file, identity: fingerprint(stat), stat };
  } catch (err) {
    if (err.code && !["ELOOP", "ENOTDIR"].includes(err.code)) throw err;
    throw governanceError("UNSAFE_VAULT_ENTRY");
  }
}

export function historyIdentity(vaultDir) {
  return inspect(vaultDir).identity;
}

// Once every required field has been validated, any additional separator
// outside a string is either an unknown field or a duplicate lost by JSON.parse.
function fieldCount(text) {
  let quoted = false, fields = 0;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ":") fields++;
  }
  return fields;
}

function validEntry({ sha256, consumedAt, region }) {
  return typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256) && validCount(consumedAt) &&
    (region === null || (validCount(region?.x) && validCount(region.y) && validCount(region.w) && region.w > 0 &&
      validCount(region.h) && region.h > 0));
}

function empty(identity) {
  return { revision: 0, clearAllEpoch: 0, clearedConversations: new Map(), conversations: new Map(), identity };
}

function invalid(identity) {
  return { ok: false, invalid: true, code: "HISTORY_INVALID", ...empty(identity) };
}

function parse(bytes, identity) {
  try {
    const text = decoder.decode(bytes), doc = JSON.parse(text);
    if (doc?.schemaVersion !== 1 || !validCount(doc.revision) || !validCount(doc.clearAllEpoch) ||
        !Array.isArray(doc.clearedConversations) || doc.clearedConversations.length > MAX_CLEARED_CONVERSATIONS ||
        !Array.isArray(doc.conversations) || doc.conversations.length > MAX_HISTORY_CONVERSATIONS) return invalid(identity);
    const clearedConversations = new Map(), conversations = new Map();
    let fields = 5 + 2 * doc.clearedConversations.length;
    for (const { conversationId, clearEpoch } of doc.clearedConversations) {
      if (!validId(conversationId) || !validCount(clearEpoch) || clearedConversations.has(conversationId)) return invalid(identity);
      clearedConversations.set(conversationId, clearEpoch);
    }
    for (const row of doc.conversations) {
      if (!validId(row.conversationId) || conversations.has(row.conversationId) || !validCount(row.updatedAt) ||
          !Array.isArray(row.entries) || row.entries.length > MAX_HISTORY_PER_CONVERSATION) return invalid(identity);
      fields += 3;
      const seen = new Set();
      for (const entry of row.entries) {
        if (!validEntry(entry)) return invalid(identity);
        fields += entry.region ? 7 : 3;
        const key = historyItemKey(entry);
        if (seen.has(key)) return invalid(identity);
        seen.add(key);
      }
      conversations.set(row.conversationId, row);
    }
    if (fieldCount(text) !== fields) return invalid(identity);
    return { ok: true, exists: true, revision: doc.revision, clearAllEpoch: doc.clearAllEpoch,
      clearedConversations, conversations, identity };
  } catch {
    return invalid(identity);
  }
}

export function readConversationHistory(vaultDir) {
  const { file, identity, stat } = inspect(vaultDir);
  if (!stat) return { ok: true, exists: false, ...empty(null) };
  if (stat.size > MAX_HISTORY_BYTES) return invalid(identity);
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw governanceError("UNSAFE_VAULT_ENTRY");
    }
    // A trailing probe byte bounds reads even if a concurrent editor grows the file.
    const bytes = Buffer.allocUnsafe(Number(stat.size) + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = fs.readSync(fd, bytes, used, bytes.length - used);
      if (!n) break;
      used += n;
    }
    if (used !== bytes.length - 1 || fingerprint(fs.fstatSync(fd, { bigint: true })) !== identity) return invalid(identity);
    return parse(bytes.subarray(0, used), identity);
  } catch (err) {
    if (err.code === "ELOOP" || err.code === "EISDIR") throw governanceError("UNSAFE_VAULT_ENTRY");
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function effectiveClearEpoch(doc, conversationId) {
  return Math.max(doc.clearAllEpoch, doc.clearedConversations.get(conversationId) ?? 0);
}

export function readClearEpoch(vaultDir, conversationId) {
  try {
    const doc = readConversationHistory(vaultDir);
    return doc.ok ? effectiveClearEpoch(doc, conversationId) : 0;
  } catch { return 0; }
}

// All three writers participate in the caller's synchronous vault transaction.
function publish(root, current, { clearing = false } = {}) {
  const revision = current.revision + 1;
  if (!validCount(revision)) throw governanceError("HISTORY_INVALID");
  const conversations = [...current.conversations.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt || compare(a.conversationId, b.conversationId))
    .slice(0, MAX_HISTORY_CONVERSATIONS);
  const clearedConversations = Array.from(current.clearedConversations, ([conversationId, clearEpoch]) =>
    ({ conversationId, clearEpoch }));
  const doc = { schemaVersion: 1, revision, clearAllEpoch: current.clearAllEpoch, clearedConversations, conversations };
  if (clearing) {
    clearedConversations.sort((a, b) => b.clearEpoch - a.clearEpoch || compare(a.conversationId, b.conversationId));
    while (clearedConversations.length > MAX_CLEARED_CONVERSATIONS) {
      doc.clearAllEpoch = Math.max(doc.clearAllEpoch, clearedConversations.pop().clearEpoch);
    }
  }
  let raw = JSON.stringify(doc) + "\n";
  let bytes = Buffer.byteLength(raw);
  if (bytes > MAX_HISTORY_BYTES) {
    // Subtract the exact bytes of each tail row and its comma, then re-encode
    // once rather than stringifying a multi-MiB document per eviction.
    while (bytes > MAX_HISTORY_BYTES && conversations.length) {
      bytes -= Buffer.byteLength(JSON.stringify(conversations.pop())) + (conversations.length ? 1 : 0);
    }
    // Escaped 4096-byte IDs can fill 4 MiB with fewer than 512 markers
    // alone. A clear must still fence every ID whose marker is evicted.
    while (clearing && bytes > MAX_HISTORY_BYTES && clearedConversations.length) {
      const marker = clearedConversations.pop();
      bytes -= Buffer.byteLength(JSON.stringify(marker)) + (clearedConversations.length ? 1 : 0);
      const floor = Math.max(doc.clearAllEpoch, marker.clearEpoch);
      bytes += String(floor).length - String(doc.clearAllEpoch).length;
      doc.clearAllEpoch = floor;
    }
    raw = JSON.stringify(doc) + "\n";
    if (Buffer.byteLength(raw) > MAX_HISTORY_BYTES) throw governanceError("HISTORY_WRITE_FAILED");
  }
  // Do not clobber a replacement by an editor outside the vault lock.
  const { file, identity } = inspect(root);
  if (identity !== current.identity) throw governanceError("HISTORY_WRITE_FAILED");
  try {
    atomicWriteFile(file, raw, { durable: true });
  } catch (err) {
    throw governanceError("HISTORY_WRITE_FAILED", err.directorySyncFailed
      ? { committed: true, dirSyncFailed: true, retryable: false } : {});
  }
  return doc;
}

function keepNewest(pointers, entry) {
  const key = historyItemKey(entry);
  if ((pointers.get(key)?.consumedAt ?? -1) < entry.consumedAt) pointers.set(key, entry);
}

export function appendConversationHistoryLocked(vaultDir, batches, { now = Date.now } = {}) {
  const root = path.resolve(vaultDir);
  requireVaultLock(root);
  const current = readConversationHistory(root);
  if (!current.ok) return { ok: false, invalid: true, code: current.code, persisted: [] };
  const incoming = new Map();
  for (const { conversationId, items, capturedClearEpoch = 0 } of batches) {
    if (!validId(conversationId) || !validCount(capturedClearEpoch) || !Array.isArray(items) ||
        effectiveClearEpoch(current, conversationId) > capturedClearEpoch) continue;
    for (const item of items) {
      if (!item) continue;
      const { sha256, region } = item;
      const entry = { sha256, region: region == null ? null : { x: region.x, y: region.y, w: region.w, h: region.h },
        consumedAt: item.consumedAt ?? now() };
      if (!validEntry(entry)) continue;
      if (!incoming.has(conversationId)) incoming.set(conversationId, new Map());
      keepNewest(incoming.get(conversationId), entry);
    }
  }
  if (!incoming.size) return { ok: true, changed: false, revision: current.revision, persisted: [] };
  for (const [conversationId, pointers] of incoming) {
    const merged = new Map(pointers);
    for (const entry of current.conversations.get(conversationId)?.entries ?? []) keepNewest(merged, entry);
    const entries = [...merged.values()].sort(compareHistoryEntries).slice(0, MAX_HISTORY_PER_CONVERSATION);
    current.conversations.set(conversationId, { conversationId, updatedAt: entries[0].consumedAt, entries });
  }
  const { revision, conversations } = publish(root, current);
  const persisted = [];
  for (const { conversationId, entries } of conversations) {
    const pointers = incoming.get(conversationId);
    if (!pointers) continue;
    const items = entries.filter(entry => pointers.has(historyItemKey(entry)));
    if (items.length) persisted.push({ conversationId, items });
  }
  return { ok: true, changed: true, revision, persisted };
}

export function purgeShaFromHistoryLocked(vaultDir, sha256) {
  const root = path.resolve(vaultDir);
  requireVaultLock(root);
  const current = readConversationHistory(root);
  if (!current.ok || !current.exists) return { changed: false };
  let removedEntries = 0, removedConversations = 0;
  for (const [id, row] of current.conversations) {
    const entries = row.entries.filter(entry => entry.sha256 !== sha256);
    if (entries.length === row.entries.length) continue;
    removedEntries += row.entries.length - entries.length;
    if (entries.length) {
      row.entries = entries;
      row.updatedAt = Math.max(...entries.map(entry => entry.consumedAt));
    } else {
      current.conversations.delete(id);
      removedConversations++;
    }
  }
  if (!removedEntries) return { changed: false };
  const { revision } = publish(root, current);
  return { changed: true, removedEntries, removedConversations, revision };
}

export function clearConversationHistoryLocked(vaultDir, { scope, conversationId }) {
  const root = path.resolve(vaultDir);
  requireVaultLock(root);
  if (scope !== "current" && scope !== "all") throw new InvalidParamsError("Invalid clearHistory scope");
  if (scope === "current" && !validId(conversationId)) throw governanceError("CONVERSATION_REQUIRED");
  let current;
  try { current = readConversationHistory(root); }
  catch (err) {
    if (err.code === "UNSAFE_VAULT_ENTRY") throw err;
    throw governanceError("HISTORY_UNREADABLE");
  }
  // Only an explicit global clear may replace corrupt regular-file evidence.
  if (!current.ok && scope !== "all") throw governanceError("HISTORY_INVALID");
  const nextEpoch = Math.max(current.clearAllEpoch, ...current.clearedConversations.values()) + 1;
  if (!validCount(nextEpoch)) throw governanceError("HISTORY_INVALID");
  let clearedEntries = 0, clearedConversations = 0;
  if (scope === "all") {
    for (const row of current.conversations.values()) clearedEntries += row.entries.length;
    clearedConversations = current.conversations.size;
    current.clearAllEpoch = nextEpoch;
    current.clearedConversations.clear();
    current.conversations.clear();
  } else {
    clearedEntries = current.conversations.get(conversationId)?.entries.length ?? 0;
    clearedConversations = Number(current.conversations.delete(conversationId));
    current.clearedConversations.set(conversationId, nextEpoch);
  }
  // Even a clear against a missing/empty file must fence in-flight deliveries.
  const { revision } = publish(root, current, { clearing: true });
  return { ok: true, action: "clearHistory", scope, changed: true, clearedEntries, clearedConversations, revision };
}
