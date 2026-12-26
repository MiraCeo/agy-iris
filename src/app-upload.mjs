// Upload admission and chunk ACKs are serialized across servers, but the
// streaming snapshot and the vault transaction never hold the upload lock.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteFile, checkNode, InvalidVaultEntryError, sha256Buffer, sleepSync } from "./shared.mjs";

const MiB = 1024 * 1024;
const MIN_CHUNK = 64 * 1024;
const IDLE_MS = 10 * 60_000;
const LIFETIME_MS = 60 * 60_000;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA = /^[a-f0-9]{64}$/;
const SOURCES = new Set(["app-drop", "app-paste", "app-picker"]);
const activeLeases = new Set();
const activeLocks = new Set();
const conversation = id => typeof id === "string" ? id.trim() || null : null;

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

export function uploadRecoveryFields(source = {}) {
  const result = {};
  for (const key of ["blobPublished", "noteCommitted", "archiveCommitted", "pendingRecovery",
    "indexUpdated", "lockReleased", "retryable", "receiptCheckable"]) {
    if (typeof source[key] === "boolean") result[key] = source[key];
  }
  if (typeof source.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(source.code)) result.code = source.code;
  if (typeof source.sha256 === "string" && SHA.test(source.sha256)) result.sha256 = source.sha256;
  if (source.recovery === "rebuild-index") result.recovery = source.recovery;
  if (source.lockRecovery === "offline-lock-recovery") result.lockRecovery = source.lockRecovery;
  return result;
}

function validateDigest(value) {
  if (value !== undefined && (typeof value !== "string" || !SHA.test(value))) fail("INVALID_SHA256");
}

function validateBegin({ bytes, originalName, via, expectedSha256, lastModified }) {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > 100 * MiB) fail("UPLOAD_SIZE");
  if (typeof originalName !== "string" || !originalName.trim() || originalName.length > 255 ||
      /[\\/:\x00-\x1f]/.test(originalName) || [".", ".."].includes(originalName) || !SOURCES.has(via)) {
    fail("INVALID_UPLOAD_SOURCE");
  }
  validateDigest(expectedSha256);
  if (lastModified !== undefined && (!Number.isSafeInteger(lastModified) ||
      lastModified < 0 || lastModified > 4102444799999)) fail("INVALID_LAST_MODIFIED");
}

const MAX_PID = 0x7fffffff;
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > MAX_PID) return false;
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; }
  catch (err) {
    if (err?.code === "ESRCH" || err?.code === "EINVAL" || err?.code === "ERR_OUT_OF_RANGE") return false;
    return true;
  }
}

// Stage a nonempty directory so the quota lock is never published without
// its owner. Only a positively dead PID and the exact, unique marker permit
// recovery; no mtime-based lock stealing or recursive removal.
const OWNER = /^([1-9]\d{0,9})-([0-9a-f-]{36})$/;
const staleOwner = (pid, marker) => pid === process.pid ? !activeLocks.has(marker) : !alive(pid);
function releaseOwner(vault, lock, marker) {
  fs.rmdirSync(vault.directory(path.join(lock, marker)));
  try { fs.rmdirSync(vault.directory(lock)); }
  catch (err) { if (!["ENOENT", "ENOTEMPTY"].includes(err.code)) throw err; }
}

function withUploadLock(vault, fn, create = false) {
  const root = vault.directory(vault.uploadsDir, create);
  if (!checkNode(root, "dir")) fail("UPLOAD_NOT_FOUND");
  const lock = vault.directory(path.join(root, ".upload.lock"));
  const marker = process.pid + "-" + randomUUID();
  const candidate = vault.directory(path.join(root, ".upload-" + marker + ".tmp"));
  let staged = false, marked = false, acquired = false, failure;
  activeLocks.add(marker);
  try {
    fs.mkdirSync(candidate);
    staged = true;
    fs.mkdirSync(vault.directory(path.join(candidate, marker)));
    marked = true;
    const deadline = performance.now() + 500;
    while (!acquired) {
      try {
        if (checkNode(lock, "dir")) {
          const entries = fs.readdirSync(lock);
          if (entries.length === 1) {
            const owner = OWNER.exec(entries[0]);
            if (owner && ID.test(owner[2])) {
              if (staleOwner(Number(owner[1]), entries[0])) releaseOwner(vault, lock, entries[0]);
            }
          } else if (!entries.length) {
            // The owner may have exited between its two rmdir operations.
            fs.rmdirSync(vault.directory(lock));
          }
        }
        fs.renameSync(candidate, lock);
        acquired = true;
      } catch (err) {
        if (!["ENOENT", "EEXIST", "ENOTEMPTY", "EPERM", "EACCES", "EBUSY"].includes(err.code)) throw err;
        if (performance.now() >= deadline) fail("UPLOAD_BUSY");
        sleepSync(5);
      }
    }
    return fn();
  } catch (err) {
    failure = err;
    throw err;
  } finally {
    activeLocks.delete(marker);
    try {
      if (marked) releaseOwner(vault, acquired ? lock : candidate, marker);
      else if (staged) fs.rmdirSync(vault.directory(candidate));
    }
    catch (err) { if (!failure) throw err; }
  }
}

function sessionPaths(vault, id) {
  if (typeof id !== "string" || !ID.test(id)) fail("INVALID_UPLOAD_ID");
  const dir = vault.directory(path.join(vault.uploadsDir, id));
  const session = vault.absPath(path.join(dir, "session.json"));
  const stat = checkNode(session);
  if (stat && stat.nlink !== 1) fail("UNSAFE_UPLOAD_FILE");
  return { dir, session };
}

function validateUploadFiles(vault, paths) {
  const payload = vault.absPath(path.join(paths.dir, "payload.part"));
  const stat = checkNode(payload);
  if (stat && stat.nlink !== 1) fail("UNSAFE_UPLOAD_FILE");
  const lease = vault.directory(path.join(paths.dir, ".commit.lock"));
  checkNode(lease, "dir");
  return { ...paths, payload, lease };
}

function files(vault, id) {
  return validateUploadFiles(vault, sessionPaths(vault, id));
}

function readSessionMetadata(vault, id) {
  const paths = sessionPaths(vault, id);
  const stat = checkNode(paths.session);
  if (!stat) fail("UPLOAD_NOT_FOUND");
  if (stat.size > MiB) fail("INVALID_UPLOAD_SESSION");
  const session = JSON.parse(fs.readFileSync(paths.session, "utf8"));
  if (!session || typeof session !== "object" || Array.isArray(session)) fail("INVALID_UPLOAD_SESSION");
  validateBegin(session);
  validateDigest(session.sha256);
  if (session.uploadId !== id || !["active", "committing", "completed"].includes(session.state) ||
      (session.operationId !== undefined && (typeof session.operationId !== "string" || !ID.test(session.operationId))) ||
      !Number.isSafeInteger(session.createdAt) || !Number.isSafeInteger(session.updatedAt) ||
      !Number.isSafeInteger(session.received) || session.received < 0 || session.received > session.bytes ||
      (session.state === "completed" && !Number.isSafeInteger(session.completedAt))) fail("INVALID_UPLOAD_SESSION");
  return { paths, session };
}

function load(vault, id) {
  const { paths, session } = readSessionMetadata(vault, id);
  return { paths: validateUploadFiles(vault, paths), session };
}

function save(vault, session) {
  const data = JSON.stringify(session) + "\n";
  if (Buffer.byteLength(data) > MiB) fail("UPLOAD_METADATA_LIMIT");
  atomicWriteFile(files(vault, session.uploadId).session, data, { durable: true });
}

function expired(session, now) {
  if (session.state === "committing") {
    // Pre-release legacy state has no proof, so cannot be replayed.
    return !session.operationId && now - session.createdAt >= LIFETIME_MS;
  }
  if (session.state === "completed") return now - session.completedAt >= IDLE_MS;
  return now - session.createdAt >= LIFETIME_MS || now - session.updatedAt >= IDLE_MS;
}

function removeEmpty(dir) {
  try { fs.rmdirSync(dir); }
  catch (err) {
    // An empty remnant can be retried on the next scan; never swallow a
    // replacement link or unexpected child.
    if (checkNode(dir, "dir") && fs.readdirSync(dir).length) throw err;
  }
}

function removeIdleLease(paths, session) {
  if (!checkNode(paths.lease, "dir")) return;
  if (!session || owned({ paths, session })) fail("UPLOAD_COMMITTING");
  if (fs.readdirSync(paths.lease).length) fail("INVALID_UPLOAD_SESSION");
  fs.rmdirSync(paths.lease);
}

function discard(paths, session) {
  // A failed release must leave both the ACK ledger and the payload intact
  // for the next pass. No recursive removal, not even for stale leases.
  removeIdleLease(paths, session);
  if (checkNode(paths.payload)) fs.unlinkSync(paths.payload);
  if (checkNode(paths.session)) fs.unlinkSync(paths.session);
  removeEmpty(paths.dir);
}

const DETERMINISTIC_UPLOAD_ERRORS = new Set([
  "UPLOAD_NOT_FOUND", "INVALID_UPLOAD_SESSION", "INVALID_UPLOAD_ID", "INVALID_UPLOAD_SOURCE",
  "INVALID_SHA256", "INVALID_LAST_MODIFIED", "UPLOAD_SIZE", "UNSAFE_UPLOAD_FILE", "UPLOAD_COMMITTING",
]);

function scan(vault, clean) {
  const stats = {
    activeUploads: 0, reservedBytes: 0, expiredUploads: 0, completedUploads: 0,
    committingUploads: 0, invalidUploads: 0, unreadableUploads: 0,
  };
  if (!checkNode(vault.directory(vault.uploadsDir), "dir")) return stats;
  const now = Date.now();
  for (const id of fs.readdirSync(vault.uploadsDir)) {
    if (id === ".upload.lock") continue;
    try {
      const tmp = /^\.upload-([1-9]\d{0,9})-([0-9a-f-]{36})\.tmp$/.exec(id);
      if (tmp && ID.test(tmp[2])) {
        const marker = tmp[1] + "-" + tmp[2];
        if (clean && staleOwner(Number(tmp[1]), marker)) {
          const dir = vault.directory(path.join(vault.uploadsDir, id));
          const entries = fs.readdirSync(dir);
          if (!entries.length) fs.rmdirSync(dir);
          else if (entries.length === 1 && entries[0] === marker) releaseOwner(vault, dir, marker);
          else fail("INVALID_UPLOAD_SESSION");
        }
        continue;
      }
      if (ID.test(id)) {
        const dir = vault.directory(path.join(vault.uploadsDir, id));
        let names = fs.readdirSync(dir);
        // Prior cleanup could remove session.json before its empty lease.
        // Only this exact two-directory shape is safe to reclaim.
        if (names.length === 1 && names[0] === ".commit.lock") {
          const lease = vault.directory(path.join(dir, ".commit.lock"));
          if (fs.readdirSync(lease).length) fail("INVALID_UPLOAD_SESSION");
          if (clean) {
            removeEmpty(lease);
            if (!checkNode(lease, "dir")) removeEmpty(dir);
          }
          continue;
        }
        // Abrupt exit during atomicWriteFile may leave its exact temp name.
        // No commit writer may still be using this session during reclamation.
        if (clean && !names.includes(".commit.lock")) {
          for (const name of names) {
            if (!/^\.session\.json\.\d+\.[0-9a-f]{12}\.tmp$/.test(name)) continue;
            const tmpFile = vault.absPath(path.join(dir, name));
            if (checkNode(tmpFile)?.nlink !== 1) fail("UNSAFE_UPLOAD_FILE");
            fs.unlinkSync(tmpFile);
            names = names.filter(n => n !== name);
          }
          if (names.length === 1 && names[0] === "payload.part") {
            const { payload } = files(vault, id);
            if (checkNode(payload)?.size === 0) { fs.unlinkSync(payload); names = []; }
          }
        }
        if (!names.length) {
          if (clean) removeEmpty(dir);
          continue;
        }
      }
      const { paths: metadata, session } = readSessionMetadata(vault, id);
      let paths;
      try { paths = validateUploadFiles(vault, metadata); }
      catch (err) {
        // A bad payload cannot make a live commit disappear from Settings
        // or release its reservation. Malformed sessions alone aren't busy.
        if (session.state === "committing" && session.operationId) {
          const lease = vault.directory(path.join(metadata.dir, ".commit.lock"));
          if (checkNode(lease, "dir") && owned({ paths: { lease }, session })) {
            stats.activeUploads++;
            stats.committingUploads++;
            stats.reservedBytes += session.bytes;
          }
        }
        throw err;
      }
      if (expired(session, now)) {
        if (clean) discard(paths, session);
        stats.expiredUploads++;
        continue;
      }
      if (clean && session.state !== "committing") {
        try { removeIdleLease(paths, session); } catch { /* retry cleanup before discard */ }
      }
      if (session.state === "completed") {
        stats.completedUploads++;
        // A crash or transient unlink error after recording the receipt may
        // leave the old .part. Reclaim it before admitting more reservations.
        if (checkNode(paths.payload)) {
          if (clean) fs.unlinkSync(paths.payload);
          else stats.invalidUploads++;
        }
      } else {
        stats.activeUploads++;
        stats.reservedBytes += session.bytes;
        if (session.state === "committing") stats.committingUploads++;
        const payload = checkNode(paths.payload);
        if (!payload || payload.size < session.received) stats.invalidUploads++;
      }
    } catch (err) {
      // Fail closed for new reservations, without touching unknown data.
      // Distinguish unreadable I/O/permission failures from malformed JSON so
      // a vault switch never treats an unreadable active session as idle.
      stats.invalidUploads++;
      const deterministic = err instanceof SyntaxError || err instanceof InvalidVaultEntryError ||
        DETERMINISTIC_UPLOAD_ERRORS.has(err?.code);
      if (!deterministic) stats.unreadableUploads++;
    }
  }
  return stats;
}

export function uploadStats(vault) {
  return scan(vault, false);
}

// Called before taking locks and again with admission excluded by the
// config lock. Never reclaim an expired lease or infer an idle state from
// a failed scan. Until the digest is known a transfer may target any SHA.
export function deleteUploadBusy(vault, sha256) {
  try {
    if (!checkNode(vault.directory(vault.uploadsDir), "dir")) return false;
    for (const id of fs.readdirSync(vault.uploadsDir)) {
      if (!ID.test(id)) return true; // includes an in-progress quota lock
      const { paths, session } = load(vault, id);
      const names = fs.readdirSync(paths.dir);
      if (names.some(name => !["payload.part", "session.json", ".commit.lock"].includes(name))) return true;
      const payload = checkNode(paths.payload);
      const lease = checkNode(paths.lease, "dir");
      if (session.state === "completed") {
        if (payload || lease || session.ownerPid !== undefined || !session.operationId || !session.sha256 ||
            session.sha256 !== session.receipt?.sha256 || session.received !== session.bytes ||
            session.receipt.bytes !== session.bytes || !Number.isSafeInteger(session.receipt.seenCount) ||
            session.receipt.seenCount < 1 || (session.expectedSha256 && session.expectedSha256 !== session.sha256)) return true;
        continue;
      }
      if (!session.chunks || typeof session.chunks !== "object" || Array.isArray(session.chunks)) return true;
      if (session.state === "active") {
        if (lease || session.sha256 || session.ownerPid !== undefined) return true;
        if (expired(session, Date.now())) continue;
      } else if (!session.operationId || session.received !== session.bytes) return true;
      const target = session.sha256 ?? session.expectedSha256;
      if (!target || target === sha256 || (session.expectedSha256 && session.expectedSha256 !== target) ||
          payload?.size !== session.received) return true;
    }
    return false;
  } catch (err) {
    if (err instanceof InvalidVaultEntryError || err.code === "UNSAFE_UPLOAD_FILE") fail("UNSAFE_VAULT_ENTRY");
    return true;
  }
}

export function cleanupUploads(vault) {
  if (!checkNode(vault.directory(vault.uploadsDir), "dir")) return;
  recoverInterrupted(vault);
  return withUploadLock(vault, () => scan(vault, true));
}

export function beginUpload(vault, { originalName, bytes, via, expectedSha256, lastModified }, conversationId) {
  validateBegin({ originalName, bytes, via, expectedSha256, lastModified });
  const beginConversationId = conversation(conversationId);
  if (beginConversationId && Buffer.byteLength(beginConversationId) > 4096) fail("INVALID_UPLOAD_SESSION");
  recoverInterrupted(vault);
  return withUploadLock(vault, () => {
    const { activeUploads, reservedBytes, invalidUploads } = scan(vault, true);
    if (invalidUploads) fail("INVALID_UPLOAD_SESSION");
    if (activeUploads >= 4 || bytes + reservedBytes > 256 * MiB) fail("UPLOAD_QUOTA");
    const uploadId = randomUUID();
    const now = Date.now();
    const paths = files(vault, uploadId);
    fs.mkdirSync(paths.dir);
    try {
      fs.closeSync(fs.openSync(files(vault, uploadId).payload, "wx"));
      save(vault, {
        uploadId, originalName, bytes, via, expectedSha256, lastModified, beginConversationId,
        createdAt: now, updatedAt: now, state: "active", received: 0, chunks: {},
      });
    } catch (err) {
      discard(files(vault, uploadId));
      throw err;
    }
    return { uploadId, offset: 0, chunkBytes: MiB / 2, maxChunkBytes: MiB, minChunkBytes: MIN_CHUNK };
  }, true);
}

function current(vault, uploadId) {
  const state = load(vault, uploadId);
  if (expired(state.session, Date.now())) {
    discard(state.paths, state.session);
    fail("UPLOAD_EXPIRED");
  }
  if (state.session.state === "committing") fail("UPLOAD_COMMITTING");
  return state;
}

export function writeChunk(vault, { uploadId, offset, chunkSha256, base64 }) {
  if (!Number.isSafeInteger(offset) || offset < 0) fail("UPLOAD_OFFSET");
  if (typeof base64 !== "string" || !base64 || base64.length > 4 * Math.ceil(MiB / 3)) fail("UPLOAD_CHUNK_SIZE");
  const bytes = Buffer.from(base64, "base64");
  if (!bytes.length || bytes.length > MiB) fail("UPLOAD_CHUNK_SIZE");
  if (base64 !== bytes.toString("base64")) fail("INVALID_UPLOAD_CHUNK");
  if (sha256Buffer(bytes) !== chunkSha256) fail("CHUNK_SHA256_MISMATCH");
  return withUploadLock(vault, () => {
    const { session, paths } = current(vault, uploadId);
    if (session.state !== "active") fail("UPLOAD_COMPLETED");
    const nextOffset = offset + bytes.length;
    if (offset < session.received) {
      const ack = session.chunks[offset];
      if (ack?.chunkSha256 !== chunkSha256 || ack.length !== bytes.length) fail("UPLOAD_CHUNK_CONFLICT");
      const payload = checkNode(paths.payload);
      if (!payload || payload.size < nextOffset) fail("UPLOAD_TRUNCATED");
    } else {
      if (offset !== session.received || nextOffset > session.bytes) fail("UPLOAD_OFFSET");
      if (bytes.length < MIN_CHUNK && nextOffset !== session.bytes) fail("UPLOAD_CHUNK_SIZE");
      const fd = fs.openSync(paths.payload, "r+");
      try {
        const stat = fs.fstatSync(fd);
        if (stat.nlink !== 1 || stat.size < offset) fail("UNSAFE_UPLOAD_FILE");
        // An interrupted ACK may leave an uncommitted tail. Never append
        // behind that tail or change bytes covered by a previous ACK.
        if (stat.size > offset) fs.ftruncateSync(fd, offset);
        for (let pos = 0; pos < bytes.length;) {
          const n = fs.writeSync(fd, bytes, pos, bytes.length - pos, offset + pos);
          if (!n) fail("UPLOAD_WRITE_FAILED");
          pos += n;
        }
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      session.received = nextOffset;
      session.chunks[offset] = { length: bytes.length, chunkSha256 };
    }
    session.updatedAt = Date.now();
    save(vault, session);
    return { uploadId, offset, nextOffset };
  });
}

function delivery(session, currentId) {
  const begin = session.beginConversationId, now = conversation(currentId);
  const attachAllowed = !!begin && begin === now;
  return {
    ...session.receipt, beginConversationId: begin, attachAllowed,
    ...(!attachAllowed && { reason: begin && now ? "CONVERSATION_CHANGED" : "NO_CONVERSATION" }),
  };
}

// The ACK ledger is checked against the same byte stream being hashed and
// copied into the immutable staging inode, before even parsing its header.
function checkAcks({ chunks, bytes }) {
  let offset = 0, used = 0, hash;
  return buffer => {
    let pos = 0;
    while (pos < buffer.length) {
      const ack = chunks?.[offset];
      if (!ack || !Number.isSafeInteger(ack.length) || ack.length < 1 || ack.length > MiB ||
          offset + ack.length > bytes || (ack.length < MIN_CHUNK && offset + ack.length < bytes)) {
        fail("INVALID_UPLOAD_SESSION");
      }
      hash ??= createHash("sha256");
      const end = Math.min(buffer.length, pos + ack.length - used);
      hash.update(buffer.subarray(pos, end));
      used += end - pos;
      pos = end;
      if (used === ack.length) {
        if (hash.digest("hex") !== ack.chunkSha256) fail("CHUNK_SHA256_MISMATCH");
        offset += used;
        used = 0;
        hash = undefined;
      }
    }
  };
}

function receipt(vault, item, status) {
  return {
    ...uploadRecoveryFields(status),
    sha256: item.sha256, bytes: item.bytes, blobPath: vault.absPath(item.blobRelPath),
    deduplicated: status.deduplicated, seenCount: item.seenCount, blobPublished: !status.deduplicated,
  };
}

// Both the initial edit and a reconstructed receipt are authoritative. A
// failed session write changes neither fact, however often it is retried.
function receiptFailure(err, result) {
  const offline = result.lockReleased === false || result.lockRecovery === "offline-lock-recovery";
  const retryable = !offline && result.retryable !== false;
  err.details = {
    ...uploadRecoveryFields(result), sha256: result.item?.sha256 ?? result.sha256,
    blobPublished: result.blobPublished ?? !result.deduplicated,
    code: "UPLOAD_RECEIPT_FAILED", retryable,
    // Checking a committed note is distinct from retrying a failed edit.
    ...(!retryable && { receiptCheckable: !offline && result.noteCommitted === true }),
  };
}

// The owner lease spans both sealing and CAS publication. A live owner
// removes it even when saving session.json fails. A dead owner cannot block
// repair; ownership is changed only under the short upload lock.
function owned({ paths, session }) {
  if (session.ownerPid === process.pid) return activeLeases.has(session.operationId);
  return checkNode(paths.lease, "dir") && Number.isSafeInteger(session.ownerPid) &&
    session.ownerPid > 0 && alive(session.ownerPid);
}

function claim(vault, state) {
  const { paths, session } = state;
  if (owned(state)) fail("UPLOAD_COMMITTING");
  if (checkNode(paths.lease, "dir")) fs.rmdirSync(paths.lease);
  session.ownerPid = process.pid;
  session.state = "committing";
  session.operationId ??= randomUUID();
  save(vault, session);
  fs.mkdirSync(paths.lease);
  activeLeases.add(session.operationId);
  state.claimed = true;
}

function release(vault, state) {
  if (!state.claimed) return;
  state.claimed = false;
  activeLeases.delete(state.session.operationId);
  try { fs.rmdirSync(vault.directory(state.paths.lease)); }
  catch { /* a failed lease cleanup cannot replace a CAS error or receipt */ }
}

function settle(vault, state, result) {
  const { session } = state;
  withUploadLock(vault, () => {
    release(vault, state);
    delete session.ownerPid;
    if (result) {
      session.receipt = result;
      session.state = "completed";
      session.completedAt = Date.now();
      delete session.chunks;
    } else {
      session.state = "active";
      delete session.sha256;
    }
    save(vault, session);
    if (result) scan(vault, true);
  });
}

// No quota lock here. The immutable receipt witness lives in the same
// authoritative note write that increments seenCount. A matching SHA or
// source alone is *never* evidence of this particular upload.
function recoverReceipt(vault, session, { witnessOnly = false } = {}) {
  const { sha256, operationId } = session;
  if (!sha256) return null; // the verified snapshot was not yet handed to edit()
  const lock = vault.directory(vault.lockPath);
  if (!checkNode(lock, "dir")) {
    if (witnessOnly) return readReceipt(vault, session, { witnessOnly });
    // No upload quota lock is held. Keep the note and projection consistent
    // throughout the check, including any ordinary pending recovery.
    const result = vault.withLock(() => readReceipt(vault, session), { createRoot: false, uploadOperation: operationId });
    if (result) delete result.lockError; // retain recovery flags, not raw filesystem exceptions
    return result;
  }
  // A peer's live lock (or a marker we cannot identify) says nothing
  // about the original edit. Never turn that contention into a receipt.
  let owner;
  try {
    const names = fs.readdirSync(lock);
    if (names.length === 1 && checkNode(vault.directory(path.join(lock, names[0])), "dir")) {
      owner = OWNER.exec(names[0]);
    }
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  const interruptedLock = owner?.[2] === operationId && (Number(owner[1]) === process.pid || !alive(Number(owner[1])));
  if (!interruptedLock && !witnessOnly) {
    throw Object.assign(new Error("VAULT_BUSY"), { code: "VAULT_BUSY", details: { sha256, retryable: true } });
  }
  return readReceipt(vault, session, { interruptedLock, witnessOnly });
}

function readReceipt(vault, { sha256, operationId, bytes }, { interruptedLock = false, witnessOnly = false } = {}) {
  const intentFile = vault.absPath(path.join(".pending", sha256 + ".json"));
  // Without a lease we may report a durable note witness, but must not
  // complete a draft or run pending recovery to manufacture that witness.
  const intent = !witnessOnly && checkNode(intentFile) && vault.readIntent(intentFile);
  let index;
  if (intent?.operationId === operationId && !interruptedLock) {
    index = vault.loadIndex(); // complete a published create or project the existing reindex, never replay edit()
  }
  const notePath = vault.absPath(vault.noteRelPath(sha256));
  const note = checkNode(notePath) && vault.loadNoteDoc(sha256);
  // If the original writer died with .vault.lock, do not steal it. A
  // verified published blob and its matching create draft are sufficient
  // to retire the upload, but must NOT be reported as a committed note.
  const draft = !note && intent?.operationId === operationId && intent.kind === "create" &&
    checkNode(vault.absPath(intent.note.blobRelPath)) && intent.note;
  const record = note || draft;
  const seenCount = record?.uploadCommits?.[operationId];
  if (!seenCount) return null;
  const { blobRelPath, image } = record;
  if (image.bytes !== bytes) fail("INVALID_UPLOAD_SESSION");
  vault.verifyBlob({ ...image, sha256, blobRelPath });
  let indexUpdated = false;
  try { indexUpdated = (index ?? vault.loadIndexRaw()).items[sha256]?.seenCount >= seenCount; }
  catch { /* an unreadable projection cannot invalidate the verified authoritative pair */ }
  const pending = !note || !indexUpdated || !!checkNode(intentFile);
  return receipt(vault, { sha256, blobRelPath, bytes: image.bytes, seenCount }, {
    archiveCommitted: !!note, noteCommitted: !!note, indexUpdated: !!note && indexUpdated, deduplicated: seenCount !== 1,
    ...(!note && { code: "NOTE_COMMIT_FAILED" }),
    ...(pending && { pendingRecovery: true, recovery: "rebuild-index", retryable: false }),
    ...(interruptedLock && { lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false }),
  });
}

function recoverInterrupted(vault, target) {
  if (!checkNode(vault.directory(vault.uploadsDir), "dir")) return;
  const candidates = target ? [target] : fs.readdirSync(vault.uploadsDir).filter(id => ID.test(id));
  for (const id of candidates) {
    let state, recovered, claiming = false;
    try {
      const peek = load(vault, id);
      if (peek.session.state !== "committing" || !peek.session.operationId || owned(peek)) continue;
      withUploadLock(vault, () => {
        state = load(vault, id);
        if (state.session.state === "committing" && !owned(state)) {
          claiming = true;
          claim(vault, state);
        }
      });
      claiming = false;
      if (state.claimed) {
        recovered = recoverReceipt(vault, state.session);
        settle(vault, state, recovered);
      }
    } catch (err) {
      // A second EIO may occur while rewriting "committing", before we
      // even own the lease. Check the CAS outside the quota lock, read-only.
      if (target && claiming) {
        try { recovered = recoverReceipt(vault, state.session, { witnessOnly: true }); }
        catch { /* No verified witness: preserve the original claim error. */ }
      }
      if (recovered) receiptFailure(err, recovered);
      if (target) throw err;
      // Scans are independent: count unsafe sessions in scan(), leave
      // interrupted transactions intact if their archive needs offline repair.
    } finally { if (state) release(vault, state); }
  }
}

// The completed ledger outlives a deletion. A retry is read-only with
// respect to the archive: never replay the upload or complete a draft.
// Even an intact pair for a re-imported SHA needs this operation's witness.
function retryDelivery(vault, session, conversationId) {
  const { sha256, operationId, receipt } = session;
  if (!sha256 || !operationId || receipt?.sha256 !== sha256 || receipt.bytes !== session.bytes) {
    fail("INVALID_UPLOAD_SESSION");
  }
  const check = () => {
    vault.assertNoDeletePending();
    // An offline lock can retain an interrupted create's draft instead of
    // a note. Preserve its original recovery facts, never allow attachment.
    const witness = readReceipt(vault, session, receipt.noteCommitted === false
      ? { interruptedLock: true } : { witnessOnly: true });
    if (!witness || witness.seenCount !== receipt.seenCount || witness.blobPath !== receipt.blobPath ||
        (!witness.noteCommitted && receipt.noteCommitted !== false)) fail("UPLOAD_RECEIPT_STALE");
    const result = delivery(session, conversationId);
    if (!witness.noteCommitted) result.attachAllowed = false;
    return result;
  };
  if (checkNode(vault.directory(vault.lockPath), "dir")) {
    if (receipt.lockReleased === false) return check();
    fail("VAULT_BUSY");
  }
  return vault.withLock(check, { createRoot: false, uploadOperation: operationId });
}

export function commitUpload(vault, { uploadId, expectedSha256 }, conversationId) {
  validateDigest(expectedSha256);
  recoverInterrupted(vault, uploadId);
  let state, snapshot, handedOff = false, committed;
  try {
    withUploadLock(vault, () => {
      state = current(vault, uploadId);
      const { session, paths } = state;
      if (session.state === "completed") {
        if (expectedSha256 && expectedSha256 !== session.receipt?.sha256) fail("SHA256_MISMATCH");
        return;
      }
      if (session.received !== session.bytes || checkNode(paths.payload)?.size !== session.bytes) fail("UPLOAD_INCOMPLETE");
      if (expectedSha256 && session.expectedSha256 && expectedSha256 !== session.expectedSha256) fail("SHA256_MISMATCH");
      claim(vault, state);
    });
    const { session, paths } = state;
    if (session.state === "completed") return retryDelivery(vault, session, conversationId);

    // Only a new immutable staging copy, never payload.part, can become CAS.
    try {
      snapshot = vault.probeLocalFile(paths.payload, { stage: true, forceStream: true, onStreamChunk: checkAcks(session) });
    } catch (err) {
      // Only explicit image-header rejection fails deterministically before CAS handoff;
      // transient read/staging I/O errors stay recoverable under the same uploadId.
      if (err?.code === "INVALID_IMAGE") fail("INVALID_IMAGE");
      throw err;
    }
    const expected = session.expectedSha256 ?? expectedSha256;
    if (snapshot.bytes !== session.bytes || (expected && snapshot.sha256 !== expected)) fail("SHA256_MISMATCH");
    snapshot.absInput = null;
    snapshot.originalName = session.originalName;
    snapshot.fileMtime = new Date(session.lastModified ?? Date.now()).toISOString();
    snapshot.uploadOperation = session.operationId;
    session.sha256 = snapshot.sha256;
    save(vault, session); // durable operationId → SHA before the CAS transition
    handedOff = true;
    committed = vault.edit(snapshot.sha256, {
      client: "agy", via: session.via, conversationId: session.beginConversationId,
    }, { snapshot });
    settle(vault, state, receipt(vault, committed.item, committed));
    return delivery(session, conversationId);
  } catch (err) {
    if (committed) {
      receiptFailure(err, committed);
    } else if (state?.claimed && !handedOff) {
      try { settle(vault, state, null); } catch { /* stale lease is recoverable */ }
    }
    throw err;
  } finally {
    if (state) release(vault, state);
    if (snapshot?.stagedPath && !handedOff) {
      try { fs.unlinkSync(vault.absPath(snapshot.stagedPath)); } catch { /* preserve primary error */ }
    }
  }
}

export function cancelUpload(vault, { uploadId }) {
  recoverInterrupted(vault, uploadId);
  return withUploadLock(vault, () => {
    const { session, paths } = current(vault, uploadId);
    if (session.state === "completed") fail("UPLOAD_COMPLETED");
    discard(paths, session);
    scan(vault, true);
    return { uploadId, cancelled: true };
  });
}
