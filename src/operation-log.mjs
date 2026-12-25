// Best effort only. Never concatenate user data or exception messages into
// the log, and don't accept arbitrary fields even when reading old events.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { checkNode } from "./shared.mjs";

export const MAX_LOG_BYTES = 1024 * 1024;
const MAX_EVENT_BYTES = 1024;
const CURRENT = "iris.jsonl", PREVIOUS = "iris.1.jsonl", LOCK = ".writer.lock";
const events = new Set(["inspect", "overview", "crop", "note", "ingest.commit", "ingest.cancel",
  "reveal", "verify", "recover", "rebuild-index"]);
const codes = new Set([
  "ENOENT", "EACCES", "EPERM", "EBUSY", "ENOSPC", "EINVAL", "EIO", "FAILED", "INVALID_PARAMS",
  "LOCK_RECOVERY_REQUIRED", "OUTPUT_EXPIRED", "INSPECT_FAILED", "RENDER_FAILED", "PARTIAL", "PENDING_RECOVERY",
  "NOTE_COMMIT_FAILED", "CACHE_BUSY", "PAGE_LIMIT_EXCEEDED", "OVERVIEW_FAILED",
  "VAULT_NOT_FOUND", "VERIFY_BUSY", "IMAGE_NOT_FOUND", "REVEAL_FAILED", "VERIFY_FAILED",
  "UPLOAD_SIZE", "INVALID_UPLOAD_SOURCE", "INVALID_SHA256", "UPLOAD_NOT_FOUND", "UPLOAD_BUSY",
  "INVALID_UPLOAD_ID", "UNSAFE_UPLOAD_FILE", "INVALID_UPLOAD_SESSION", "UPLOAD_METADATA_LIMIT",
  "UPLOAD_QUOTA", "UPLOAD_EXPIRED", "UPLOAD_COMMITTING", "UPLOAD_OFFSET", "UPLOAD_CHUNK_SIZE",
  "INVALID_UPLOAD_CHUNK", "CHUNK_SHA256_MISMATCH", "UPLOAD_COMPLETED", "UPLOAD_CHUNK_CONFLICT",
  "UPLOAD_WRITE_FAILED", "UPLOAD_INCOMPLETE", "SHA256_MISMATCH", "UPLOAD_RECEIPT_FAILED",
  "TRANSPORT_FAILED", "VAULT_BUSY", "UPLOAD_TRUNCATED",
]);
export let droppedEvents = 0;
// An App health audit must not even repair a torn log line. Queue its small
// event until the next regular writer in the same physical vault.
const deferred = [];
const count = n => Number.isSafeInteger(n) && n >= 0;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function project({ id, recordedAt, event, ok, code, durationMs, bytes }) {
  if (!events.has(event) || typeof ok !== "boolean" || !count(durationMs) ||
      typeof recordedAt !== "string" || !Number.isFinite(Date.parse(recordedAt)) ||
      new Date(recordedAt).toISOString() !== recordedAt) throw new Error("Invalid log event");
  return { ...(typeof id === "string" && uuid.test(id) && { id }), recordedAt, event, ok, durationMs, ...(count(bytes) && { bytes }),
    ...(!ok && { code: codes.has(code) ? code : "FAILED" }) };
}

function logFile(vault, name) {
  const file = vault.absPath(path.join(vault.logsDir, name));
  const stat = checkNode(file);
  if (stat && (stat.nlink !== 1 || stat.size > MAX_LOG_BYTES)) throw new Error("Unsafe log file");
  return { file, size: stat?.size ?? 0, inode: stat?.ino };
}

// Only a crash tail needs repair. In the normal case read one byte, not 1 MiB.
function repairTail(file, size) {
  if (!size) return 0;
  const fd = fs.openSync(file, "r+");
  try {
    const last = Buffer.alloc(1);
    if (fs.readSync(fd, last, 0, 1, size - 1) !== 1) throw new Error("Log changed");
    if (last[0] === 10) return size;
    const end = fs.readFileSync(fd).lastIndexOf(10) + 1;
    fs.ftruncateSync(fd, end);
    return end;
  } finally {
    fs.closeSync(fd);
  }
}

export function recordOperation(vault, event, { started, finished, ok = true, code, bytes, defer = false } = {}) {
  if (!events.has(event)) return;
  try {
    // Failed reads and verification of a nonexistent vault must not initialize it.
    if (!vault || vault._lockDepth || !checkNode(vault.root, "dir") ||
        (!checkNode(vault.directory(vault.blobsDir), "dir") && !checkNode(vault.directory(vault.uploadsDir), "dir"))) return;
    const durationMs = started === undefined ? 0 : Math.max(0, Math.round((finished ?? performance.now()) - started));
    const line = JSON.stringify(project({
      id: randomUUID(), recordedAt: new Date().toISOString(), event, ok, code, durationMs, bytes,
    })) + "\n";
    if (Buffer.byteLength(line) > MAX_EVENT_BYTES) throw new Error("Log event too large");
    if (defer) {
      if (deferred.length >= 32) { deferred.shift(); droppedEvents++; }
      deferred.push({ key: vault.physicalKey, line });
      return;
    }
    const dir = vault.directory(vault.logsDir, true);
    const lock = vault.directory(path.join(dir, LOCK));
    fs.mkdirSync(lock); // one try; don't wait behind a writer or steal its lock
    try {
      const current = logFile(vault, CURRENT), previous = logFile(vault, PREVIOUS);
      const size = repairTail(current.file, current.size);
      const lines = deferred.filter(row => row.key === vault.physicalKey).map(row => row.line).join("") + line;
      if (size + Buffer.byteLength(lines) > MAX_LOG_BYTES) fs.renameSync(current.file, previous.file);
      fs.appendFileSync(current.file, lines);
      for (let i = deferred.length - 1; i >= 0; i--) {
        if (deferred[i].key === vault.physicalKey) deferred.splice(i, 1);
      }
    } finally {
      fs.rmdirSync(vault.directory(lock));
    }
  } catch {
    droppedEvents++;
  }
}

export function recordResult(vault, event, started, result, error, defer = false) {
  if (!events.has(event) || error?.details?.lockReleased === false || result?.lockReleased === false) return;
  const failed = result?.items?.find(item => item.error || item.code);
  const ok = !error && !result?.failed && !result?.partial && result?.ok !== false &&
    result?.indexUpdated !== false && !result?.pendingRecovery;
  const bytes = result?.bytes ?? result?.totalBytes ?? result?.items?.reduce((n, item) => n + (item.bytes ?? 0), 0);
  const code = error?.details?.code ?? error?.code ?? result?.code ?? failed?.code ??
    (result?.pendingRecovery ? "PENDING_RECOVERY" : result?.partial ? "PARTIAL" : "FAILED");
  recordOperation(vault, event, { started, ok, bytes, code, defer });
}

// A concurrent rotation can otherwise make current appear again as previous.
// Read without acquiring or creating a writer lock (verify must be read-only).
function generations(vault) {
  const names = [CURRENT, PREVIOUS];
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const before = names.map(name => logFile(vault, name));
      const texts = before.map(({ file, size }) => size ? fs.readFileSync(file, "utf8") : "");
      if (names.every((name, i) => logFile(vault, name).inode === before[i].inode)) return texts;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
  throw Object.assign(new Error("Logs rotating"), { code: "LOG_BUSY" });
}

function scan(vault, visit) {
  let invalid = 0;
  for (const text of generations(vault)) {
    if (!text) continue;
    let end = text.lastIndexOf("\n");
    if (end !== text.length - 1) invalid++;
    while (end >= 0) {
      const start = end === 0 ? 0 : text.lastIndexOf("\n", end - 1) + 1;
      const line = text.slice(start, end);
      end = start - 1;
      if (line.length < 70 || line[0] !== "{" || Buffer.byteLength(line) + 1 > MAX_EVENT_BYTES) {
        invalid++;
        continue;
      }
      try { visit(project(JSON.parse(line))); } catch { invalid++; }
    }
  }
  return invalid;
}

// A cursor names a frozen newest-first window plus the last delivered event.
// Keep only sanitized rows, bounded by the two file budgets and a small LRU.
// Never restart at a drifting offset on a stale cursor, even after restart.
const snapshots = new Map();
const SNAPSHOT_TTL = 10 * 60_000;
export function readOperations(vault, { cursor, offset = 0, limit = 100 } = {}) {
  const now = performance.now();
  for (const [key, snapshot] of snapshots) if (now - snapshot.used >= SNAPSHOT_TTL) snapshots.delete(key);
  let key, window;
  if (cursor !== undefined) {
    const [snapshotId, anchor] = cursor.split(":");
    key = snapshotId;
    window = snapshots.get(key);
    const last = window?.vault === vault.physicalKey ? window.rows.findIndex(row => row.id === anchor) : -1;
    if (last < 0) throw Object.assign(new Error("Log cursor expired"), { code: "LOG_CURSOR_EXPIRED" });
    offset = last + 1;
    snapshots.delete(key);
  } else {
    key = randomUUID();
    const rows = [], seen = new Set();
    const invalid = scan(vault, item => {
      // Accept legacy lines (without IDs) and repeated old records without
      // ever allowing two rows in this snapshot to share an anchor.
      if (!item.id || seen.has(item.id)) item.id = randomUUID();
      seen.add(item.id);
      rows.push(item);
    });
    window = { vault: vault.physicalKey, rows, invalid };
  }
  const total = window.rows.length;
  const items = window.rows.slice(offset, offset + Math.min(200, limit)).map(row => ({ ...row }));
  const end = offset + items.length;
  const nextOffset = end < total ? end : null; // compatibility for previous clients
  const nextCursor = nextOffset === null ? null : key + ":" + items.at(-1).id;
  if (cursor || nextCursor) {
    window.used = now;
    snapshots.set(key, window);
    if (snapshots.size > 5) snapshots.delete(snapshots.keys().next().value);
  }
  return { items, offset, total, nextOffset, nextCursor, invalid: window.invalid, droppedEvents };
}

export function diagnoseLogs(vault, warnings) {
  const dir = vault.directory(vault.logsDir);
  if (!checkNode(dir, "dir")) return 0;
  const names = fs.readdirSync(dir);
  if (names.includes(LOCK)) {
    vault.directory(path.join(dir, LOCK));
    warnings.push("logs: writer lock present");
  }
  if (names.some(n => ![LOCK, CURRENT, PREVIOUS].includes(n))) warnings.push("logs: unexpected entry");
  let valid = 0;
  const invalid = scan(vault, () => { valid++; });
  if (invalid) warnings.push("logs: " + invalid + " malformed or incomplete events");
  return valid;
}
