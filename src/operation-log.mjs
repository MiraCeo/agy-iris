// Best effort only. Never concatenate user data or exception messages into
// the log, and don't accept arbitrary fields even when reading old events.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { GOVERNANCE_ERROR_CODES } from "./governance.mjs";
import { captureParentId, checkNode, dirIdentity, retryTransient } from "./shared.mjs";

export const MAX_LOG_BYTES = 1024 * 1024;
const MAX_EVENT_BYTES = 1024;
const CURRENT = "iris.jsonl", PREVIOUS = "iris.1.jsonl", LOCK = ".writer.lock";
const governanceEvents = new Map([
  ["alias.set", {}],
  ["metadata.patch", { ref: true }],
  ["record.delete", { ref: true, bytes: true }],
  ["cache.clear", { bytes: true }],
  ["history.clear", {}],
]);
const events = new Set(["inspect", "overview", "crop", "note", "sheet", "ingest.commit", "ingest.cancel",
  "reveal", "verify", "recover", "rebuild-index", ...governanceEvents.keys()]);
const sources = new Set(["mcp", "cli", "app", "prewarm"]);
const strategies = new Set(["single", "fold", "pages", "crop", "sheet"]);
const codes = new Set([
  "ENOENT", "EACCES", "EPERM", "EBUSY", "ENOSPC", "EINVAL", "EIO", "FAILED", "INVALID_PARAMS",
  "LOCK_RECOVERY_REQUIRED", "OUTPUT_EXPIRED", "INSPECT_FAILED", "RENDER_FAILED", "PARTIAL", "PENDING_RECOVERY",
  "HARDLINK_REPAIR_REQUIRED", "NOTE_COMMIT_FAILED", "CACHE_BUSY", "PAGE_LIMIT_EXCEEDED", "OVERVIEW_FAILED",
  "VAULT_NOT_FOUND", "VERIFY_BUSY", "IMAGE_NOT_FOUND", "REVEAL_FAILED", "VERIFY_FAILED",
  "UPLOAD_SIZE", "INVALID_UPLOAD_SOURCE", "INVALID_SHA256", "UPLOAD_NOT_FOUND", "UPLOAD_BUSY",
  "INVALID_UPLOAD_ID", "UNSAFE_UPLOAD_FILE", "INVALID_UPLOAD_SESSION", "UPLOAD_METADATA_LIMIT",
  "UPLOAD_QUOTA", "UPLOAD_EXPIRED", "UPLOAD_COMMITTING", "UPLOAD_OFFSET", "UPLOAD_CHUNK_SIZE",
  "INVALID_UPLOAD_CHUNK", "CHUNK_SHA256_MISMATCH", "UPLOAD_COMPLETED", "UPLOAD_CHUNK_CONFLICT",
  "UPLOAD_WRITE_FAILED", "UPLOAD_INCOMPLETE", "SHA256_MISMATCH", "UPLOAD_RECEIPT_FAILED", "UPLOAD_RECEIPT_STALE",
  "TRANSPORT_FAILED", "VAULT_BUSY", "UPLOAD_TRUNCATED", ...GOVERNANCE_ERROR_CODES,
]);
export let droppedEvents = 0;
// Neither an App audit nor prewarm may touch logs/. Bound them independently
// so speculative work cannot crowd out audits; preserve their enqueue order.
const deferredVerify = [], deferredPrewarm = [];
let sequence = 0;
const count = n => Number.isSafeInteger(n) && n >= 0;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function project({ id, recordedAt, event, ok, code, durationMs, bytes, ref, source, cached, strategy }) {
  if (!events.has(event) || typeof ok !== "boolean" || !count(durationMs) ||
      typeof recordedAt !== "string" || !Number.isFinite(Date.parse(recordedAt)) ||
      new Date(recordedAt).toISOString() !== recordedAt) throw new Error("Invalid log event");
  const base = { ...(typeof id === "string" && uuid.test(id) && { id }), recordedAt, event, ok, durationMs,
    ...(!ok && { code: codes.has(code) ? code : "FAILED" }) };
  const shortRef = event !== "sheet" && typeof ref === "string" && /^[a-f0-9]{8}$/.test(ref);
  const governance = governanceEvents.get(event);
  // App-only receipts: never log a failed caller's digest or rendering diagnostics.
  if (governance) return { ...base, source: "app",
    ...(governance.ref && ok && shortRef && { ref }),
    ...(governance.bytes && count(bytes) && { bytes }) };
  return { ...base, ...(count(bytes) && { bytes }), ...(shortRef && { ref }),
    ...(sources.has(source) && { source }),
    ...(typeof cached === "boolean" && { cached }),
    ...(strategies.has(strategy) && { strategy }) };
}

function cacheStatus(parts) {
  if (!Array.isArray(parts) || !parts.length) return;
  let hit = true;
  for (const part of parts) {
    if (typeof part?.cached !== "boolean") return;
    if (!part.cached) hit = false;
  }
  return hit;
}

// Only call with resolved business results, never arguments or exceptions.
// MCP has raw inspect rows here; CLI has the unabridged inspect report.
export function resultDiagnostics(event, result) {
  const rows = event === "inspect" ? (Array.isArray(result) ? result : result?.items) : null;
  const item = event === "inspect" ? (rows?.length === 1 ? rows[0] : null) : result;
  const governance = governanceEvents.get(event);
  if (!item || item.error) return {};
  if (governance) {
    if (!governance.ref || item.ok === false) return {};
  } else if (!["inspect", "overview", "crop", "note", "sheet", "ingest.commit", "reveal"].includes(event)) return {};
  if (event === "sheet") {
    const managedSheets = (item.sheets ?? []).filter(sheet => !sheet.standalone);
    const cached = cacheStatus(managedSheets);
    return { strategy: "sheet", ...(typeof cached === "boolean" && { cached }) };
  }
  const out = {};
  if (typeof item.sha256 === "string" && /^[a-f0-9]{64}$/.test(item.sha256)) out.ref = item.sha256.slice(0, 8);
  else if (!governance && typeof item.shortId === "string" && /^[a-f0-9]{8}(?:[a-f0-9]{4})?$/.test(item.shortId)) out.ref = item.shortId.slice(0, 8);

  let cached;
  if (event === "crop") {
    out.strategy = "crop";
    cached = cacheStatus(item.crops);
  } else if (event === "overview" || event === "inspect") {
    const inspect = event === "inspect";
    if ((inspect ? item.overviewStrategy : item.strategy) === "direct-blob") return out;
    const layout = inspect ? item.overviewLayout : item.layout;
    if (layout !== "single" && layout !== "fold" && layout !== "pages") return out;
    out.strategy = layout;
    cached = inspect ? item.overviewCached : layout === "pages" ? cacheStatus(item.pages) : item.cached;
  }
  if (typeof cached === "boolean") out.cached = cached;
  return out;
}

function logFile(vault, name) {
  const file = vault.absPath(path.join(vault.logsDir, name));
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1n || stat.size > MAX_LOG_BYTES)) throw new Error("Unsafe log file");
  return { file, size: Number(stat?.size ?? 0), inode: stat?.ino };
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

export function recordOperation(vault, event, {
  started, finished, ok = true, code, bytes, defer = false, ref, source, cached, strategy,
} = {}) {
  if (!events.has(event)) return;
  try {
    // Failed reads and verification of a nonexistent vault must not initialize it.
    if (!vault || vault._lockDepth || !checkNode(vault.root, "dir") ||
        (!checkNode(vault.directory(vault.blobsDir), "dir") && !checkNode(vault.directory(vault.uploadsDir), "dir"))) return;
    const durationMs = started === undefined ? 0 : Math.max(0, Math.round((finished ?? performance.now()) - started));
    const line = JSON.stringify(project({
      id: randomUUID(), recordedAt: new Date().toISOString(), event, ok, code, durationMs, bytes, ref, source, cached, strategy,
    })) + "\n";
    if (Buffer.byteLength(line) > MAX_EVENT_BYTES) throw new Error("Log event too large");
    if (defer || source === "prewarm") {
      const queue = source === "prewarm" ? deferredPrewarm : deferredVerify;
      if (queue.length >= 32) { queue.shift(); droppedEvents++; }
      queue.push({ key: vault.physicalKey, line, order: sequence++ });
      return;
    }
    const dir = vault.directory(vault.logsDir, true);
    const lock = vault.directory(path.join(dir, LOCK));
    fs.mkdirSync(lock); // one try; don't wait behind a writer or steal its lock
    const owned = captureParentId(lock);
    try {
      const current = logFile(vault, CURRENT), previous = logFile(vault, PREVIOUS);
      const size = repairTail(current.file, current.size);
      const lines = [...deferredVerify, ...deferredPrewarm].filter(row => row.key === vault.physicalKey)
        .sort((a, b) => a.order - b.order).map(row => row.line).join("") + line;
      if (size + Buffer.byteLength(lines) > MAX_LOG_BYTES) {
        retryTransient(() => fs.renameSync(current.file, previous.file));
      }
      fs.appendFileSync(current.file, lines);
      for (const queue of [deferredVerify, deferredPrewarm]) {
        for (let i = queue.length - 1; i >= 0; i--) {
          if (queue[i].key === vault.physicalKey) queue.splice(i, 1);
        }
      }
    } finally {
      retryTransient(() => {
        if (dirIdentity(vault.directory(lock)) !== owned) throw new Error("Log lock changed");
        fs.rmdirSync(lock);
      });
    }
  } catch {
    droppedEvents++;
  }
}

// Count original images per resolved slot, not unique blobs or previews.
// A failed preview doesn't undo the archive. Never publish a partial sum.
export function inspectTotalBytes(rows) {
  if (!Array.isArray(rows)) return;
  let total = 0;
  for (const row of rows) {
    if (!row || row.error || row.ok === false || row.noteCommitted === false) continue;
    if (!count(row.bytes) || !count(total + row.bytes)) return;
    total += row.bytes;
  }
  return total;
}

export function recordResult(vault, event, started, result, error, opts = false) {
  if (!events.has(event) || error?.details?.lockReleased === false || result?.lockReleased === false) return;
  if ((event === "metadata.patch" || event === "alias.set" || event === "history.clear") &&
      !error && result?.changed === false) return; // Zero-write no-op.
  const { source, ref, cached, strategy, defer = false } = typeof opts === "boolean" ? { defer: opts } : opts;
  // Governance receipts are not inspect batches. Never traverse an unrelated
  // items property or derive log fields from it after a write has committed.
  const batch = governanceEvents.has(event) ? undefined : result;
  const failed = batch?.items?.find(item => item.error || item.code);
  const ok = !error && !result?.failed && !result?.partial && result?.ok !== false &&
    result?.indexUpdated !== false && !result?.pendingRecovery;
  let bytes;
  if (event === "inspect") {
    // An explicitly absent MCP total is untrusted, not a reason to sum the
    // bounded receipt. CLI supplies a complete, unabridged report instead.
    bytes = Object.hasOwn(opts, "totalBytes") ? opts.totalBytes : inspectTotalBytes(result?.items);
  } else if (event === "cache.clear" && result?.action === "clearCache") {
    bytes = (result.crops?.bytesCleared ?? 0) + (result.thumbs?.bytesCleared ?? 0);
  } else {
    bytes = result?.bytes ?? batch?.totalBytes ?? batch?.items?.reduce((n, item) => n + (item.bytes ?? 0), 0);
  }
  const code = error?.details?.code ?? error?.code ?? result?.code ?? failed?.code ??
    (result?.pendingRecovery ? "PENDING_RECOVERY" : result?.partial ? "PARTIAL" : "FAILED");
  recordOperation(vault, event, { started, ok, bytes, code, defer, ref, source, cached, strategy });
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
  const pageSize = Math.max(1, Math.min(200, Math.trunc(limit) || 1));
  const items = window.rows.slice(offset, offset + pageSize).map(row => ({ ...row }));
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
