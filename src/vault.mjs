/**
 * Immutable content-addressed image vault (blobs/, notes/*.json, crops/, index.json).
 * - Exclusive lock directory covering complete synchronous read-modify-write cycles
 * - notes/<aa>/<sha256>.json is the authoritative metadata source; index.json is a rebuildable projection
 * - Non-overwriting CAS blob publication (hardlink + EEXIST + SHA-256 verification)
 * - Programmatic protection of userTitle and strict in-bounds region validation
 */

import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  MIME_BY_FORMAT, needsImageProbe, parseImageHeader, pixelOpsReason, pixelOpsSupported, probeImageFile, readExact,
} from "./headers.mjs";
import { fitsDirect, planOverviewScale, prepareOverview, saveCacheBytes, validCache } from "./imaging.mjs";
import { uploadStats } from "./app-upload.mjs";
import { CROP_GRACE_MS, MANAGED_CROP_RE, THUMB_RE, clearCache, inspectDeleteCache, resolveCachePolicy } from "./cache-maintenance.mjs";
import { resolveConfig } from "./config.mjs";
import { readAliases } from "./conversation-aliases.mjs";
import { purgeShaFromHistoryLocked, readConversationHistory } from "./conversation-history.mjs";
import {
  bumpGenerationLocked, computeNoteRevision, governanceError, governanceReceiptFields, normalizeMetadataPatch, readGenerations,
} from "./governance.mjs";
import { indexCandidates, indexFilters, inConversation, matchObservations, skippableNoteError, timestamp } from "./index-query.mjs";
import { diagnoseLogs, recordOperation } from "./operation-log.mjs";
import {
  ANTIGRAVITY_LOSSLESS_MAX_SIDE, InvalidParamsError, InvalidVaultEntryError, TRANSIENT_FS_CODES,
  atomicWriteFile, captureOwnedLockId, captureParentId, checkNode, cleanUnicode, dirIdentity, dirIdentityState, managedPath,
  physicalKey, physicalRoot, requireVaultLock, retryTransient, scheduleUnlockRetry, sha256Buffer, sleepSync, sourceFileIdentity, syncDirectory,
  verifyOwnedLockDir, writeTemp,
} from "./shared.mjs";
import { computeVerifiedScope } from "./verified-scope.mjs";

export { ANTIGRAVITY_LOSSLESS_MAX_SIDE, InvalidParamsError, atomicWriteFile, sha256Buffer };

export { DEFAULT_VAULT_DIR } from "./config.mjs";
export const INDEX_SCHEMA_VERSION = 1;
export const NOTE_SCHEMA_VERSION = 1;
export { DEFAULT_MAX_CROPS, DEFAULT_MAX_CROP_BYTES } from "./cache-maintenance.mjs";

// A local single-SHA commit can advance an in-memory reader from exactly
// one known generation to the next. External writes and rebuilds cannot.
export const indexWrites = new EventEmitter();
export function indexVersion(vault) {
  const s = fs.lstatSync(vault.absPath("index.json"), { bigint: true, throwIfNoEntry: false });
  if (s && !s.isFile()) throw new InvalidVaultEntryError("Unsafe index");
  return s ? [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":") : "missing";
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const OPERATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const deleteRecoveryRequired = () => governanceError("DELETE_RECOVERY_REQUIRED", {
  pendingRecovery: true, recovery: "rebuild-index", retryable: false,
});
const deletePending = () => governanceError("DELETE_PENDING", {
  pendingRecovery: true, recovery: "rebuild-index", retryable: false,
});

// Delete intents are not replayable. In particular, never accept a path, a
// draft, unknown fields or duplicate keys (all seven values are ASCII atoms).
function validateDeleteIntent(intent, sha, raw) {
  if (intent.schemaVersion !== 1 || intent.sha256 !== sha || !SHA256_RE.test(sha) ||
      Object.keys(intent).length !== 7 || raw.replace(/[ \r\n\t]/g, "") !== JSON.stringify(intent) ||
      typeof intent.operationId !== "string" || !OPERATION_ID_RE.test(intent.operationId) ||
      !Object.values(MIME_BY_FORMAT).some(spec => spec.ext === intent.ext) ||
      typeof intent.noteDigest !== "string" || !SHA256_RE.test(intent.noteDigest) ||
      typeof intent.blobIdentity !== "string" || !/^\d+:\d+:[1-9]\d*:-?\d+:-?\d+$/.test(intent.blobIdentity)) {
    throw deleteRecoveryRequired();
  }
}

// Missing is not unsafe. All other leaf states must be private regular
// files, with the same physical path as the checked canonical spelling.
function deleteFileId(vault, file) {
  try {
    const full = vault.absPath(file);
    if (!checkNode(full)) return null;
    if (physicalKey(fs.realpathSync.native(full)) !== physicalKey(full)) throw governanceError("UNSAFE_VAULT_ENTRY");
    return sourceFileIdentity(full);
  } catch (err) {
    if (err instanceof InvalidVaultEntryError || !err.code) throw governanceError("UNSAFE_VAULT_ENTRY");
    throw err;
  }
}

function unchanged(vault, file, identity) {
  if (deleteFileId(vault, file) !== identity) throw governanceError("DELETE_CONFLICT");
}

// A crash after intent removal leaves no delete witness for rebuild-index.
// Attempt the optional purge while that witness and the vault lock still exist.
function purgeCommittedHistory(root, sha256) {
  try { purgeShaFromHistoryLocked(root, sha256); } catch { /* never block CAS recovery */ }
}

const HEX_PREFIX_RE = /^[0-9a-f]{8,64}$/;
const isShaRef = ref => typeof ref === "string" && HEX_PREFIX_RE.test(ref.trim().toLowerCase());
const VALID_LEVELS = new Set(["overview", "verified-1:1"]);
const VALID_NOTE_STATUSES = new Set(["none", "overview", "verified-1:1"]);
// Keep a leading BOM visible to JSON.parse (which rejects it), just as in
// readFileSync(..., "utf8"). Reject malformed UTF-8 instead of replacing it.
const noteDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const DELIVERY_LOCK_TIMEOUT_MS = 1000;

// Capacity depends on the managed PNG itself, not whether its companion or
// contents are valid. Share the same no-follow stat with byte and LRU accounting.
function* cropFiles(vault, { candidatesOnly = false } = {}) {
  const dir = vault.directory(vault.cropsDir, false);
  if (!checkNode(dir, "dir")) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const candidate = MANAGED_CROP_RE.test(entry.name);
    if (candidatesOnly && !candidate) continue;
    const fp = path.join(dir, entry.name);
    const stat = checkNode(fp, entry.isDirectory() ? "dir" : "file");
    if (!stat?.isFile()) continue;
    yield { fp, name: entry.name, stat, managed: candidate && stat.nlink === 1 };
  }
}

function cropEntryBytes(fp, stat) {
  const sidecar = fs.lstatSync(fp + ".sha256", { bigint: true, throwIfNoEntry: false });
  return stat.size + (sidecar?.isFile() && sidecar.nlink === 1n ? Number(sidecar.size) : 0);
}

export function resolveVaultDir(explicitDir) {
  // A request-bound vault (also the read-only adoption probe) must never
  // consult mutable preferences again, even after a queue or worker delay.
  return explicitDir ? physicalRoot(explicitDir) : resolveConfig().root;
}

export function resolveMaxCrops(explicitMax) {
  return resolveCachePolicy({ maxCrops: explicitMax }).crops.limit;
}

const PROBE_KEYS = ["interlace", "supportedJPEG", "estimatedDecoderBytes"];

function validProbe(data) {
  return (data.interlace === undefined || (data.format === "png" && [0, 1].includes(data.interlace))) &&
    (data.supportedJPEG === undefined || (data.format === "jpeg" && typeof data.supportedJPEG === "boolean")) &&
    (data.estimatedDecoderBytes === undefined || (data.format === "jpeg" &&
      Number.isSafeInteger(data.estimatedDecoderBytes) && data.estimatedDecoderBytes > 0));
}

function digestNote(note) {
  return sha256Buffer(JSON.stringify(note));
}

// Revision tokens cover the exact published JSON, including its final LF.
const documentText = (doc, indent) => JSON.stringify(doc, null, indent) + "\n";

function cleanupTemp(tmp) {
  if (!tmp) return;
  try { retryTransient(() => fs.unlinkSync(tmp)); } catch { /* never undo publication */ }
}

function lockFailure(err) {
  return {
    lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false,
    lockError: shorten(err.message, 240),
  };
}

export function releaseStatus(result) {
  return result.lockReleased === false ? lockFailure(new Error(result.lockError)) : {};
}

function commitStatus(result) {
  const { item, pending, sourcesCount, notePath, verifiedScope, ...status } = result;
  return status;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

// Hash one file at a time. The parser can seek to individual JPEG/RIFF segments.
function readBlobInfo(filePath, expectedSha, needHeader = true) {
  checkNode(filePath);
  const fd = fs.openSync(filePath, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const hash = crypto.createHash("sha256");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const readAt = (offset, length) => readExact(fd, offset, length);
    let bytes = 0, prefix;
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, bytes);
      if (!n) break;
      if (!bytes && n === size) prefix = chunk.subarray(0, n);
      bytes += n;
      hash.update(chunk.subarray(0, n));
    }
    if (bytes !== size || hash.digest("hex") !== expectedSha) {
      throw new Error(`Immutable blob corruption: SHA-256 mismatch for ${filePath}`);
    }
    if (!needHeader) return;
    prefix ??= readAt(0, Math.min(size, chunk.length));
    const header = parseImageHeader(prefix, size, readAt);
    return { ...header, bytes };
  } finally {
    fs.closeSync(fd);
  }
}

// Link the already verified inode. An EEXIST race never authorizes replacement.
function publishImmutableBlob(staged, absBlob, sha) {
  checkNode(absBlob);
  try {
    fs.linkSync(staged, absBlob);
  } catch (err) {
    if (err.code !== "EEXIST") throw new Error(`Cannot publish immutable blob by hard link (${err.code}): ${err.message}`, { cause: err });
    readBlobInfo(absBlob, sha, false);
  }
}

function emptyIndex() {
  return {
    schemaVersion: INDEX_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    items: {},
  };
}

function dedupePush(arr, value) {
  if (!value || typeof value !== "string") return arr;
  const trimmed = value.trim();
  if (!trimmed) return arr;
  if (!arr.includes(trimmed)) {
    arr.push(trimmed);
  }
  return arr;
}

function normalizeClient(client) {
  if (!client || typeof client !== "string") return "agy";
  const cleaned = client.trim().toLowerCase();
  return cleaned || "agy";
}

function normalizeVia(via) {
  if (!via || typeof via !== "string") return "local-path";
  const cleaned = via.trim().toLowerCase();
  return cleaned || "local-path";
}

function normalizeConversationId(conversationId) {
  if (!conversationId || typeof conversationId !== "string") return null;
  const trimmed = conversationId.trim();
  return trimmed || null;
}

function toPosixRel(relPath) {
  return relPath.replace(/\\/g, "/");
}

function shorten(text, maxPoints) {
  // Bound the prefix first: a Unicode code point takes at most two UTF-16 units.
  const prefix = cleanUnicode(text.trim().slice(0, 2 * maxPoints));
  return Array.from(prefix).slice(0, maxPoints).join("");
}

function arraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Validate a region against optional image bounds (imgW, imgH).
 * Enforces integer non-negative x/y, positive w/h, and x+w <= imgW, y+h <= imgH.
 */
export function validateRegion(region, imgW = null, imgH = null) {
  if (region === "full") return "full";
  if (!isPlainObject(region)) return null;
  const { x, y, w, h } = region;
  if (
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    !Number.isInteger(w) ||
    !Number.isInteger(h) ||
    x < 0 ||
    y < 0 ||
    w <= 0 ||
    h <= 0
  ) {
    return null;
  }
  if (Number.isInteger(imgW) && Number.isInteger(imgH)) {
    if (x + w > imgW || y + h > imgH) return null;
  }
  return { x, y, w, h };
}

function addSourceRecord(sources, candidate) {
  const existing = sources.find((s) =>
    s.client === candidate.client && s.via === candidate.via &&
    (s.conversationId ?? null) === candidate.conversationId && (s.path ?? null) === candidate.path &&
    (s.originalName ?? null) === (candidate.originalName ?? null)
  );
  if (existing) {
    existing.recordedAt = candidate.recordedAt;
    return false;
  }
  // Keep complete provenance history inside notes/<aa>/<sha256>.json (no silent truncation)
  sources.push(candidate);
  return true;
}

function computeNoteStatus(observations) {
  if (!Array.isArray(observations) || observations.length === 0) return "none";
  if (observations.some((o) => o && o.level === "verified-1:1")) return "verified-1:1";
  if (observations.some((o) => o && o.level === "overview")) return "overview";
  return "none";
}

const OBSERVATION_FIELDS = ["level", "content", "region", "full"];

function prepareObservations(entry, image) {
  const { width, height } = image;
  const batch = Object.hasOwn(entry, "observations");
  if (batch && OBSERVATION_FIELDS.some(key => Object.hasOwn(entry, key))) {
    throw new InvalidParamsError("observations and flat observation fields are mutually exclusive");
  }
  const rows = batch ? entry.observations : [entry];
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 32) {
    throw new InvalidParamsError("observations must contain 1..32 items");
  }
  const requiresRegion = !fitsDirect(image);
  return Array.from(rows, (row, i) => {
    const fail = message => { throw new InvalidParamsError(`observations[${i}]: ${message}`); };
    if (!isPlainObject(row) || (batch && Object.keys(row).some(k => !OBSERVATION_FIELDS.includes(k)))) {
      fail("Expected { level, content, region?, full? }");
    }
    if (!VALID_LEVELS.has(row.level)) fail("Invalid note level");
    if (typeof row.content !== "string" || !row.content.trim()) fail("Note content must not be empty");
    if (row.full !== undefined && typeof row.full !== "boolean") fail("full must be a boolean");
    if (row.full && row.region !== undefined) fail("full and region are mutually exclusive");
    if (batch && row.region === "full") fail("Use full: true in a batch");
    const explicit = row.full ? "full" : row.region;
    if (explicit === undefined && row.level === "verified-1:1" && requiresRegion) {
      fail("Large or uncalibrated verified-1:1 notes require an explicit pixel region or full=true after reading all tiles");
    }
    const region = explicit === undefined ? "full" : validateRegion(explicit, width, height);
    if (!region) fail(`Invalid or out-of-bounds region for ${width}x${height} image`);
    return { level: row.level, region, text: row.content.replace(/\r\n/g, "\n").trim() };
  });
}

function evidenceIdentity(file, bytes) {
  try { return sourceFileIdentity(file, bytes); }
  catch { return null; } // Optional evidence must never replace or weaken blob validation.
}

function annotateCropEvidence({ sha256, image }, pending, sourceIdentity, coverage) {
  const { width: w, height: h } = image;
  for (const row of pending) {
    if (row.level !== "verified-1:1") continue;
    row.cropEvidence = "unverified";
    if (!sourceIdentity) continue;
    const region = row.region === "full" ? { x: 0, y: 0, w, h } : { ...row.region };
    try {
      if (coverage({ sha256, sourceIdentity, region }) === "covered") row.cropEvidence = "covered";
    } catch { /* A tracker failure is not a reason to reject a valid observation. */ }
  }
}

function appendPrepared(note, pending, provenance) {
  let maxId = 0;
  for (const existing of note.observations) {
    const match = /^obs_(\d+)$/.exec(existing.id);
    if (match) maxId = Math.max(maxId, Number(match[1]));
  }
  if (!Number.isSafeInteger(maxId + pending.length)) throw new Error("Invalid observation sequence");
  for (const row of pending) {
    row.id = `obs_${++maxId}`;
    note.observations.push({ ...row, ...provenance });
  }
}

function noteReceipt({ item, notePath, pending, verifiedScope, indexUpdated, deduplicated, archiveCommitted, sourcesCount, ...status }) {
  const { sha256, noteStatus, userTitle, aiTitle, summary, tags, clients } = item;
  const cropEvidenceByRow = pending.map(row => row.cropEvidence ?? null);
  return {
    shortId: sha256.slice(0, 12), sha256, appended: pending.length,
    firstId: pending[0]?.id ?? null, lastId: pending.at(-1)?.id ?? null,
    noteStatus, ...verifiedScope, noteCommitted: true, indexUpdated,
    ...(cropEvidenceByRow.some(Boolean) && {
      cropEvidence: cropEvidenceByRow.includes("unverified") ? "unverified" : "covered", cropEvidenceByRow,
    }),
    ...status,
    userTitle, aiTitle, summary, tags, clients, notePath,
  };
}

// A sibling staging writer owns hidden temporary files. It may finish and
// unlink one after readdir(), even while we hold the CAS lock. Don't mask
// missing authorities, links, permission failures or errors from onTemp.
function reportTemp(vault, file, onTemp) {
  let stat;
  try { stat = fs.lstatSync(vault.absPath(file), { bigint: true }); }
  catch (err) { if (err.code !== "ENOENT") throw err; }
  if (stat && !stat.isFile()) throw governanceError("UNSAFE_VAULT_ENTRY");
  if (stat) onTemp?.(file, Number(stat.size));
  return stat;
}

// Only the three exact names used by commitLocked, probeLocalFile and
// atomicWriteFile(exclusive) can witness a stranded publication. In particular
// the stream staging name says nothing about the SHA of its eventual blob.
function publicationName(root, canonical, alias) {
  const { kind, sha, file } = canonical;
  const dir = path.dirname(alias.file);
  const name = path.basename(alias.file);
  if (kind !== alias.kind || !alias.temp) return false;
  if (kind === "blob" && dir === path.join(root, "blobs")) {
    return OPERATION_ID_RE.test(name.slice(1, -4));
  }
  if (dir !== path.dirname(file)) return false;
  if (kind === "blob") {
    return name.startsWith("." + sha + ".") && OPERATION_ID_RE.test(name.slice(sha.length + 2, -4));
  }
  const prefix = "." + sha + ".json.";
  if (!name.startsWith(prefix)) return false;
  const match = /^([1-9]\d{0,9})\.[0-9a-f]{12}\.tmp$/.exec(name.slice(prefix.length));
  return !!match && Number(match[1]) <= 0xffffffff;
}

// First prove the two names exhaust the physical link set. The pair audit
// below must still prove the shard, extension, digest, header and note.
function inspectPublicationLinks({ root, entries }) {
  const groups = new Map(), candidates = [], unsafe = [];
  for (const entry of entries.values()) {
    const { dev, ino, nlink } = entry;
    if (nlink === 1n) continue;
    const key = dev + ":" + ino;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  for (const group of groups.values()) {
    const canonical = group.find(entry => entry.sha);
    const alias = group.find(entry => entry.temp);
    if (group.length !== 2 || !canonical || !alias || canonical.ino === 0n ||
        canonical.nlink !== 2n || alias.nlink !== 2n || !publicationName(root, canonical, alias)) {
      unsafe.push("Unproven archive link: " + group.map(entry => entry.file).join(", "));
      continue;
    }
    candidates.push({ canonical, alias });
  }
  return { candidates, unsafe };
}

function linkDiagnostic(linkIssues, repairPlan) {
  if (linkIssues.length) {
    return { code: "UNSAFE_VAULT_ENTRY", message: "UNSAFE_VAULT_ENTRY: " + linkIssues.join(" | ") };
  }
  if (!repairPlan.length) return null;
  const repairableBlobLinks = repairPlan.filter(link => link.canonical.kind === "blob").length;
  return {
    code: "HARDLINK_REPAIR_REQUIRED", repairRequired: true,
    repairableBlobLinks, repairableNoteLinks: repairPlan.length - repairableBlobLinks,
    message: "Residual publication hardlinks: stop all writers and run agy-iris rebuild-index --repair-links.",
  };
}

function hasAnyFilesRecursive(dir) {
  if (!checkNode(dir, "dir")) return false;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    checkNode(full, ent.isDirectory() ? "dir" : "file");
    if (ent.name.startsWith(".") && ent.name.endsWith(".tmp")) continue;
    if (ent.isFile()) return true;
    if (ent.isDirectory() && hasAnyFilesRecursive(full)) return true;
  }
  return false;
}

function isStringArray(v) {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

export function validateNoteDocument(doc, expectedSha256 = null, { forApp = false } = {}) {
  const errors = [];
  if (!isPlainObject(doc)) {
    return ["Note document is not a JSON object"];
  }
  if (doc.schemaVersion !== NOTE_SCHEMA_VERSION) {
    errors.push("Invalid note schemaVersion");
  }
  if (typeof doc.sha256 !== "string" || !SHA256_RE.test(doc.sha256)) {
    errors.push("Invalid note sha256");
  } else if (expectedSha256 && doc.sha256 !== expectedSha256) {
    errors.push(`Note sha256 mismatch: expected=${expectedSha256}, actual=${doc.sha256}`);
  }
  if (!isPlainObject(doc.image)) {
    errors.push("Missing or invalid note.image object");
  } else {
    const { width, height, bytes, format, mimeType, bitDepth, exifOrientation } = doc.image;
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
      errors.push("note.image.width and height must be positive integers");
    }
    if (!Number.isInteger(bytes) || bytes <= 0) {
      errors.push("note.image.bytes must be a positive integer");
    }
    if (typeof format !== "string" || !format || typeof mimeType !== "string" || !mimeType) {
      errors.push("note.image.format and mimeType must be non-empty strings");
    }
    if (bitDepth !== undefined && (!Number.isInteger(bitDepth) || bitDepth <= 0)) {
      errors.push("note.image.bitDepth must be a positive integer when present");
    }
    if (exifOrientation !== undefined && (!Number.isInteger(exifOrientation) || exifOrientation < 1 || exifOrientation > 8)) {
      errors.push("note.image.exifOrientation must be integer 1..8 when present");
    }
  }

  const spec = typeof doc.image?.format === "string" && Object.hasOwn(MIME_BY_FORMAT, doc.image.format)
    && MIME_BY_FORMAT[doc.image.format];
  if (!spec || !validProbe(doc.image) || spec.mimeType !== doc.image?.mimeType || typeof doc.sha256 !== "string" ||
      doc.blobRelPath !== `blobs/${doc.sha256.slice(0, 2)}/${doc.sha256}.${spec.ext}`) {
    errors.push("Invalid note format, mimeType or blobRelPath");
  }
  if (!validStats(doc, { legacy: true, forApp }) || (doc.image?.fileMtime != null && !validDate(doc.image.fileMtime))) {
    errors.push("Invalid note timestamps or statistics");
  }

  if (typeof doc.userTitle !== "string" || typeof doc.aiTitle !== "string" || typeof doc.summary !== "string") {
    errors.push("userTitle, aiTitle, and summary must be strings");
  }
  if (Object.hasOwn(doc, "summaryOwner") && doc.summaryOwner !== "user") {
    errors.push("Invalid summaryOwner");
  }
  if (
    !isStringArray(doc.tags) ||
    !isStringArray(doc.projects) ||
    !isStringArray(doc.clients) ||
    !isStringArray(doc.originalNames)
  ) {
    errors.push("tags, projects, clients, and originalNames must be string arrays");
  }

  if (!Array.isArray(doc.sources)) {
    errors.push("note.sources must be an array");
  } else {
    for (let i = 0; i < doc.sources.length; i++) {
      const s = doc.sources[i];
      if (!isPlainObject(s) || typeof s.client !== "string" || typeof s.via !== "string" || !validDate(s.recordedAt)
          || (s.path != null && typeof s.path !== "string")
          || (s.originalName != null && typeof s.originalName !== "string")
          || (s.conversationId != null && typeof s.conversationId !== "string")) {
        errors.push(`Invalid source record at sources[${i}]`);
      }
    }
  }

  // Optional v1 transaction witnesses belong only to the authoritative note.
  // IDs are independent of upload credentials and survive source de-duplication.
  if (doc.uploadCommits !== undefined && (!isPlainObject(doc.uploadCommits) ||
      Object.entries(doc.uploadCommits).some(([id, count]) =>
        !OPERATION_ID_RE.test(id) ||
        !Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(doc.seenCount) || count > doc.seenCount))) {
    errors.push("Invalid upload commit witnesses");
  }

  const imgW = Number.isInteger(doc.image?.width) ? doc.image.width : null;
  const imgH = Number.isInteger(doc.image?.height) ? doc.image.height : null;
  if (!Array.isArray(doc.observations)) {
    errors.push("note.observations must be an array");
  } else {
    const ids = new Set();
    for (let i = 0; i < doc.observations.length; i++) {
      const o = doc.observations[i];
      if (!isPlainObject(o) || typeof o.id !== "string" || !o.id || ids.has(o.id) || !validDate(o.recordedAt)
          || typeof o.client !== "string" || (o.conversationId != null && typeof o.conversationId !== "string")
          || !VALID_LEVELS.has(o.level) || typeof o.text !== "string" || !o.text.trim()) {
        errors.push(`Invalid observation at observations[${i}]`);
        continue;
      }
      ids.add(o.id);
      if (Object.hasOwn(o, "cropEvidence") && (o.level !== "verified-1:1" || !isPlainObject(doc.image) ||
          fitsDirect(doc.image) || !["covered", "unverified"].includes(o.cropEvidence))) {
        errors.push(`Invalid cropEvidence at observations[${i}]`);
      }
      if (o.region === undefined || o.region === null) {
        if (o.level === "verified-1:1") {
          errors.push(`Missing region on verified-1:1 observation at observations[${i}]`);
        }
      } else if (validateRegion(o.region, imgW, imgH) === null) {
        errors.push(`Out-of-bounds or invalid region at observations[${i}]`);
      }
    }
  }
  return errors;
}

function validDate(s) {
  return typeof s === "string" && Number.isFinite(Date.parse(s));
}

// Only on freshly parsed App projections, before sharing them with readers.
// Provenance times, counters, headers and paths still require v1 validation.
function normalizeAppDates(row, image) {
  if (!isPlainObject(row)) return;
  if (timestamp(row.firstSeenAt) === null) row.firstSeenAt = null;
  if (timestamp(row.lastSeenAt) === null) row.lastSeenAt = null;
  if (isPlainObject(image) && timestamp(image.fileMtime) === null) image.fileMtime = null;
}

// Only read-only directory queries tolerate missing or malformed sort
// timestamps. They still validate the rest of the v1 record, including paths.
function validSortTime(value, forQuery) {
  return forQuery ? value == null || typeof value === "string" : validDate(value);
}

function validStats(obj, { legacy = false, forQuery = false, forApp = false } = {}) {
  return ((legacy && obj.seenCount === undefined) || (Number.isSafeInteger(obj.seenCount) && obj.seenCount > 0)) &&
    ((legacy && obj.firstSeenAt === undefined) || validSortTime(obj.firstSeenAt, forApp)) &&
    ((legacy && obj.lastSeenAt === undefined) || validSortTime(obj.lastSeenAt, forQuery || forApp));
}

export function validateIndexItem(sha256, item, { forQuery = false, forApp = false } = {}) {
  const errors = [];
  if (!SHA256_RE.test(sha256) || !isPlainObject(item) || item.sha256 !== sha256) {
    return [`Invalid index entry key or mismatched sha256: ${sha256}`];
  }
  if (!Number.isInteger(item.width) || item.width <= 0 || !Number.isInteger(item.height) || item.height <= 0) {
    errors.push(`Invalid dimensions for ${sha256.slice(0, 12)}`);
  }
  if (!Number.isInteger(item.bytes) || item.bytes <= 0) {
    errors.push(`Invalid bytes for ${sha256.slice(0, 12)}`);
  }
  if (!VALID_NOTE_STATUSES.has(item.noteStatus)) {
    errors.push(`Invalid noteStatus for ${sha256.slice(0, 12)}: ${item.noteStatus}`);
  }
  const format = typeof item.format === "string" && Object.hasOwn(MIME_BY_FORMAT, item.format) && MIME_BY_FORMAT[item.format];
  if (!format || !validProbe(item) || format.ext !== item.ext || format.mimeType !== item.mimeType || !validStats(item, { forQuery, forApp }) ||
      (item.fileMtime != null && !validSortTime(item.fileMtime, forQuery || forApp)) ||
      (item.bitDepth !== undefined && (!Number.isInteger(item.bitDepth) || item.bitDepth <= 0)) ||
      (item.exifOrientation !== undefined && (!Number.isInteger(item.exifOrientation) ||
        item.exifOrientation < 1 || item.exifOrientation > 8))) {
    errors.push(`Invalid image metadata or statistics for ${sha256.slice(0, 12)}`);
  }
  const expectedBlob = `blobs/${sha256.slice(0, 2)}/${sha256}.${item.ext}`;
  const expectedNote = `notes/${sha256.slice(0, 2)}/${sha256}.json`;
  if (item.blobRelPath !== expectedBlob) {
    errors.push(`Non-canonical blobRelPath for ${sha256.slice(0, 12)}: ${item.blobRelPath}`);
  }
  if (item.noteRelPath !== expectedNote) {
    errors.push(`Non-canonical noteRelPath for ${sha256.slice(0, 12)}: ${item.noteRelPath}`);
  }
  if (typeof item.userTitle !== "string" || typeof item.aiTitle !== "string" || typeof item.summary !== "string") {
    errors.push(`Titles/summary must be strings for ${sha256.slice(0, 12)}`);
  }
  if (
    !isStringArray(item.tags) ||
    !isStringArray(item.projects) ||
    !isStringArray(item.clients) ||
    !isStringArray(item.originalNames)
  ) {
    errors.push(`Metadata arrays must be string arrays for ${sha256.slice(0, 12)}`);
  }
  return errors;
}

// Only missing legacy fields can be inferred. Never normalize a contradictory header.
function bindHeader(doc, image) {
  for (const key of ["format", "mimeType", "width", "height", "bytes", "bitDepth", "exifOrientation"]) {
    if (doc.image[key] === undefined && (key === "bitDepth" || key === "exifOrientation")) {
      doc.image[key] = image[key];
    }
    if (doc.image[key] !== image[key]) throw new Error(`Image ${key} mismatch for ${doc.sha256}`);
  }
  for (const key of PROBE_KEYS) {
    if (image[key] === undefined) continue;
    if (doc.image[key] !== undefined && doc.image[key] !== image[key]) throw new Error(`Image ${key} mismatch for ${doc.sha256}`);
    doc.image[key] = image[key];
  }
}

function bindImage(doc, image, previous = null) {
  bindHeader(doc, image);
  if (!validStats(doc)) {
    const old = previous?.sha256 === doc.sha256 && validStats(previous) ? previous : null;
    const dates = [...doc.sources, ...doc.observations].map(e => e.recordedAt).filter(validDate).sort();
    doc.firstSeenAt ??= old?.firstSeenAt ?? dates[0] ?? doc.image.fileMtime;
    doc.lastSeenAt ??= old?.lastSeenAt ?? dates.at(-1) ?? doc.firstSeenAt;
    doc.seenCount ??= old?.seenCount ?? Math.max(1, doc.sources.length);
    if (!validStats(doc)) throw new Error(`Cannot infer statistics for ${doc.sha256}`);
  }
}

function projectIndexItemFromNote(noteDoc) {
  const ext = MIME_BY_FORMAT[noteDoc.image.format].ext;
  return {
    sha256: noteDoc.sha256,
    ext,
    format: noteDoc.image.format,
    mimeType: noteDoc.image.mimeType,
    width: noteDoc.image.width,
    height: noteDoc.image.height,
    bytes: noteDoc.image.bytes,
    bitDepth: noteDoc.image.bitDepth,
    exifOrientation: noteDoc.image.exifOrientation,
    ...Object.fromEntries(PROBE_KEYS.filter(k => noteDoc.image[k] !== undefined).map(k => [k, noteDoc.image[k]])),
    blobRelPath: noteDoc.blobRelPath,
    noteRelPath: toPosixRel(path.join("notes", noteDoc.sha256.slice(0, 2), `${noteDoc.sha256}.json`)),
    noteStatus: computeNoteStatus(noteDoc.observations),
    userTitle: noteDoc.userTitle,
    aiTitle: noteDoc.aiTitle,
    summary: noteDoc.summary,
    tags: [...noteDoc.tags],
    projects: [...noteDoc.projects],
    clients: [...noteDoc.clients],
    originalNames: [...noteDoc.originalNames],
    fileMtime: noteDoc.image.fileMtime ?? null,
    firstSeenAt: noteDoc.firstSeenAt,
    lastSeenAt: noteDoc.lastSeenAt,
    seenCount: noteDoc.seenCount,
  };
}

function recommend(item) {
  if (item.overviewError) return "Archive saved. Check overviewError before attempting pixel reads.";
  if (item.noteStatus === "verified-1:1" && item.notePath) {
    if (item.verifiedScope === "full" || item.verifiedScope === undefined) {
      return "Read notePath first. Load pixels only for uncovered details.";
    }
    if (item.verifiedScope === "partial") {
      const r = item.verifiedAreaRatio ?? 0;
      if (r >= 0.995) {
        return "Partial verified-1:1 notes (near-full, gaps remain). Read notePath first; for uncovered regions call iris_overview or iris_inspect with overview=true.";
      }
      const percent = r < 0.0001 ? "<0.01" : `~${(r * 100).toFixed(r < 0.01 ? 2 : 1)}`;
      return `Partial verified-1:1 notes (${percent}% covered; uncovered regions remain). Read notePath first; for other regions call iris_overview or iris_inspect with overview=true.`;
    }
    return "Verified-1:1 note scope is unknown. Read notePath first; do not assume full-image verification—call iris_overview or iris_inspect with overview=true for other areas.";
  }
  if (item.fitsLosslessReadFile) return "Read blobPath directly.";
  if (item.fitsReadFileSize) return "Size fits read_file, but this format is uncalibrated. Do not infer verified 1:1 evidence.";
  if (!item.pixelOpsSupported) return "No local pixel operations. Use blobPath for orientation only, not verbatim text.";
  if (item.overviewLayout === "fold") {
    const reading = item.bandsOmitted
      ? "Page limit exceeded."
      : `For full reading: iris_overview(layout:"pages") (${item.pagesPixelExact ? "1:1" : "scaled"}).`;
    return `Read overviewPath (absolute original ticks). Stop if legible for the task. Fold is overview only, never verified-1:1. ${reading} Use iris_crop only for unclear details or required 1:1 checks.`;
  }
  const first = item.overviewPath ? "Read overviewPath" : "Use iris_overview";
  if (item.isLongStrip) {
    return `${first} for navigation. Stop if legible for the task. For full reading: iris_overview(layout:"pages"). Use iris_crop only for unclear details or required 1:1 checks.`;
  }
  return `${first}. Stop if legible; crop 1:1 only for unclear text or fine detail.`;
}

export class IrisVault {
  #ownedLock;

  // Config-lock timeouts and config path overrides aren't vault options.
  static forRequest(root, { maxCrops, maxCropBytes, maxThumbs, maxThumbBytes } = {}) {
    return new IrisVault(root, { maxCrops, maxCropBytes, maxThumbs, maxThumbBytes });
  }

  /**
   * @param {string} [vaultDir]
   * @param {{ maxCrops?: number, maxCropBytes?: number, maxThumbs?: number, maxThumbBytes?: number, lockTimeoutMs?: number }} [opts]
   */
  constructor(vaultDir, opts = {}) {
    this.root = resolveVaultDir(vaultDir);
    this.physicalKey = physicalKey(this.root);
    this.pendingDir = path.join(this.root, ".pending");
    this.blobsDir = path.join(this.root, "blobs");
    this.notesDir = path.join(this.root, "notes");
    this.cropsDir = path.join(this.root, "crops");
    // Optional data is checked at each use, not in checkLayout(): a failed
    // cache, log or upload must never make the authoritative CAS unreadable.
    this.uploadsDir = path.join(this.root, ".uploads");
    this.thumbsDir = path.join(this.root, "thumbs");
    this.logsDir = path.join(this.root, "logs");
    this.indexPath = path.join(this.root, "index.json");
    this.lockPath = path.join(this.root, ".vault.lock");
    const { maxCrops, maxCropBytes, maxThumbs, maxThumbBytes } = opts;
    this.cacheOptions = { maxCrops, maxCropBytes, maxThumbs, maxThumbBytes };
    this.lockTimeoutMs = Number.isFinite(opts.lockTimeoutMs) ? opts.lockTimeoutMs : 10000;
    this._lockDepth = 0;
  }

  get cachePolicy() { return resolveCachePolicy(this.cacheOptions); }
  get maxCrops() { return this.cachePolicy.crops.limit; }
  set maxCrops(value) { this.cacheOptions.maxCrops = value; }
  get maxCropBytes() { return this.cachePolicy.cropBytes.limit; }

  directory(dir, create = false) {
    return managedPath(this.root, dir, { directory: true, create });
  }

  syncDir(dir) {
    syncDirectory(this.directory(dir));
  }

  #writeDocument(file, doc, { exclusive = false, indent } = {}) {
    atomicWriteFile(file, documentText(doc, indent), {
      durable: true, exclusive, syncDir: dir => this.syncDir(dir),
    });
  }

  ensureLayout() {
    for (const dir of [this.blobsDir, this.notesDir, this.cropsDir, this.pendingDir]) this.directory(dir, true);
  }

  checkLayout({ checkCrops = true } = {}) {
    const dirs = checkCrops
      ? [this.blobsDir, this.notesDir, this.cropsDir, this.pendingDir, this.lockPath]
      : [this.blobsDir, this.notesDir, this.pendingDir, this.lockPath];
    for (const dir of dirs) this.directory(dir);
    this.absPath("index.json");
  }

  // Synchronous, reentrant per instance. Never steal based on time, PID or a stale stat.
  // A crashed owner's directory must be removed offline with all writers stopped.
  #acquireLock(createRoot, waitUntil = Infinity, uploadOperation, lockTimeoutMs) {
    if (!Number.isFinite(lockTimeoutMs)) lockTimeoutMs = this.lockTimeoutMs;
    this.directory(this.root, createRoot);
    this.directory(this.lockPath);
    // Only an upload can reuse its independent transaction UUID as proof
    // of lock ownership after interruption. Never use an upload credential.
    const token = typeof uploadOperation === "string" && OPERATION_ID_RE.test(uploadOperation)
      ? uploadOperation : crypto.randomUUID();
    const owner = path.join(this.lockPath, `${process.pid}-${token}`);
    const deadline = Math.min(waitUntil, performance.now() + lockTimeoutMs);
    for (;;) {
      try {
        fs.mkdirSync(this.lockPath);
        break;
      } catch (err) {
        if (err.code !== "EEXIST" && !TRANSIENT_FS_CODES.has(err.code)) throw err;
        checkNode(this.lockPath, "dir");
        const remaining = deadline - performance.now();
        if (remaining > 0) sleepSync(Math.min(20, remaining));
        if (performance.now() >= deadline) {
          // An upload can race another owner between its lock check and
          // acquisition. Contention is not proof of a failed unlock.
          const message = uploadOperation ? "VAULT_BUSY" :
            `Timed out waiting for ${this.lockPath}; never remove a live lock. Stop all writers before manual recovery.`;
          throw Object.assign(new Error(message), {
            code: "VAULT_BUSY", details: { code: "VAULT_BUSY", retryable: true },
          });
        }
      }
    }

    let lockId = null, ownerCreated = false, initialParentId = null;
    try {
      initialParentId = captureParentId(this.lockPath, lockTimeoutMs !== 0);
      this.directory(this.lockPath);
      fs.mkdirSync(owner);
      ownerCreated = true;
      this.directory(owner);
      lockId = captureOwnedLockId(this.lockPath, owner, initialParentId, lockTimeoutMs !== 0);
    } catch (err) {
      // Never delete an unverified parent lock dir. Preserve the scene and
      // record offline-recovery diagnostics whenever ownership cannot be proved.
      let rollbackErr = null;
      const parentId = lockId ?? initialParentId;
      if (ownerCreated) {
        try {
          fs.rmdirSync(owner);
          ownerCreated = false;
          const check = verifyOwnedLockDir(this.lockPath, parentId, true);
          if (check.state === "ok") {
            try { fs.rmdirSync(this.lockPath); }
            catch (e) { if (e?.code !== "ENOENT") rollbackErr = e; }
          } else if (check.state !== "gone") {
            rollbackErr = check.error ?? Object.assign(new Error("Lock ownership unverified"), { code: "LOCK_UNVERIFIED" });
          }
        } catch (e) {
          if (e?.code === "ENOENT") {
            if (dirIdentityState(this.lockPath).state !== "gone") rollbackErr = e;
          } else {
            rollbackErr = e;
          }
        }
      } else {
        const check = verifyOwnedLockDir(this.lockPath, parentId, true);
        if (check.state === "ok") {
          try { fs.rmdirSync(this.lockPath); }
          catch (e) { if (e?.code !== "ENOENT") rollbackErr = e; }
        } else if (check.state !== "gone") {
          rollbackErr = check.error ?? Object.assign(new Error("Lock ownership unverified"), { code: "LOCK_UNVERIFIED" });
        }
      }
      if (rollbackErr) {
        err.details = {
          ...err.details,
          ...lockFailure(rollbackErr),
          vaultLockReleased: false,
          vaultLockError: rollbackErr.message,
          vaultLockCode: rollbackErr.code,
          lockPath: this.lockPath,
        };
      }
      throw err;
    }
    this.#ownedLock = { owner, lockId };
    this._lockDepth = 1;
    return beforeUnlock => {
      this.#ownedLock = undefined;
      this._lockDepth = 0;
      beforeUnlock?.();
      let ownerRemoved = false, inAsyncRetry = false;
      const remove = () => {
        if (!ownerRemoved) {
          try {
            this.directory(owner);
            fs.rmdirSync(owner);
          } catch (e) {
            // In async retry, verify() already confirmed this.lockPath is still
            // our exact lockId, so an already-gone owner must proceed to remove parent.
            if (e?.code !== "ENOENT" || !inAsyncRetry) throw e;
          }
          ownerRemoved = true;
        }
        const check = verifyOwnedLockDir(this.lockPath, lockId, true);
        if (check.state === "gone") return;
        if (check.state !== "ok") throw check.error;
        fs.rmdirSync(this.lockPath);
      };
      try {
        retryTransient(remove, 6, lockTimeoutMs !== 0);
      } catch (err) {
        if (lockTimeoutMs === 0 && TRANSIENT_FS_CODES.has(err?.code)) {
          inAsyncRetry = true;
          const verify = () => verifyOwnedLockDir(this.lockPath, lockId, ownerRemoved);
          err.pendingUnlock = scheduleUnlockRetry(remove, { verify });
          err.lockPath = this.lockPath;
        }
        throw err;
      }
    };
  }

  withLock(fn, { createRoot = true, uploadOperation, beforeUnlock, lockTimeoutMs } = {}) {
    if (this._lockDepth) return fn();
    const release = this.#acquireLock(createRoot, Infinity, uploadOperation, lockTimeoutMs);
    this.recoveryEvent = null;
    let result, failure;
    try {
      result = fn();
    } catch (err) {
      failure = err;
    }
    try {
      release(beforeUnlock);
    } catch (err) {
      const diagnostic = {
        ...lockFailure(err),
        vaultLockReleased: false,
        vaultLockError: err.message,
        vaultLockCode: err.code,
        lockPath: err.lockPath ?? this.lockPath,
        ...(err.pendingUnlock && { pendingUnlock: err.pendingUnlock }),
      };
      if (failure) failure.details = { ...failure.details, ...diagnostic };
      else if (result && typeof result === "object") Object.assign(result, diagnostic);
      else throw Object.assign(err, { details: diagnostic });
    }
    if (this.recoveryEvent && !this._lockDepth && result?.lockReleased !== false &&
        failure?.details?.lockReleased !== false) {
      // The business operation may have failed *after* a successful recovery.
      if (!this.recoveryEvent.ok) this.recoveryEvent.code = failure?.details?.code ?? failure?.code;
      recordOperation(this, "recover", this.recoveryEvent);
      this.recoveryEvent = null;
    }
    if (failure) throw failure;
    return result;
  }

  loadIndexRaw(options) {
    this.checkLayout(options);
    if (!fs.existsSync(this.indexPath)) {
      if (hasAnyFilesRecursive(this.blobsDir) || hasAnyFilesRecursive(this.notesDir)) {
        throw new Error(
          `index.json is missing while blobs/ or notes/ already contain data in ${this.root}. ` +
            `Refusing to treat vault as empty; run "agy-iris rebuild-index" to recover safely from notes/ and blobs/.`,
        );
      }
      return emptyIndex();
    }
    const index = this.readIndexMap();
    if (options?.forApp) {
      for (const item of Object.values(index.items)) normalizeAppDates(item, item);
    }
    return this.validateIndexMap(index, options);
  }

  validateIndexMap(index, options) {
    for (const [sha, item] of Object.entries(index.items)) {
      const errors = validateIndexItem(sha, item, options);
      if (errors.length) throw new Error(`Corrupt index.json: ${errors.join("; ")}. Run rebuild-index.`);
    }
    return index;
  }

  pendingFiles(onTemp) {
    this.directory(this.pendingDir);
    if (!checkNode(this.pendingDir, "dir")) return [];
    const pending = [];
    for (const name of fs.readdirSync(this.pendingDir)) {
      if (name.startsWith(".") && name.endsWith(".tmp")) {
        reportTemp(this, path.join(this.pendingDir, name), onTemp);
        continue; // interrupted atomic write, never a commit intent
      }
      const file = this.absPath(path.join(".pending", name));
      if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new Error(`Invalid pending filename: ${name}`);
      pending.push(file);
    }
    return pending;
  }

  // A read-only consumer may neither recover nor silently skip drafts. Give
  // deletes precedence, then validate *all* remaining files before reporting
  // an ordinary recovery requirement. Only a disappearing intent is benign.
  assertIndexReadable() {
    for (let attempt = 0; ; attempt++) {
      try {
        const files = this.pendingFiles();
        this.assertNoDeletePending(files);
        for (const file of files) {
          if (this.readIntent(file).kind === "delete") throw deletePending();
        }
        if (files.length) throw governanceError("PENDING_RECOVERY", {
          pendingRecovery: true, recovery: "rebuild-index", retryable: false,
        });
        return;
      } catch (err) {
        if (err.code === "ENOENT" && !attempt) continue;
        if (err instanceof InvalidVaultEntryError) throw governanceError("UNSAFE_VAULT_ENTRY");
        throw err;
      }
    }
  }

  loadIndexReadOnly({ forQuery = true } = {}) {
    this.assertIndexReadable();
    try {
      return this.loadIndexRaw({ forQuery });
    } catch (err) {
      // Keep the parser/validation diagnostic and propagate OS failures as-is.
      if (!err.code) Object.assign(err, { code: "VAULT_INVALID", details: { code: "VAULT_INVALID" } });
      throw err;
    }
  }

  loadIndex(options) {
    // Fast readers never create a lock or write a projection. Recheck under
    // the writer lock; a live writer may already have finished its intent.
    const files = this.pendingFiles();
    if (!files.length) return this.loadIndexRaw(options);
    this.assertNoDeletePending(files);
    const recover = () => {
      this.recoverPendingLocked();
      return this.loadIndexRaw(options);
    };
    return this._lockDepth ? recover() : this.withLock(recover);
  }

  // Also usable by read-only catalog/cache code that cannot acquire the
  // writer lock. Non-delete drafts remain unresolved there, not replayed.
  assertNoDeletePending(files = this.pendingFiles()) {
    for (const file of files) {
      try {
        if (this.readIntent(file, { deleteOnly: true })) throw deletePending();
      } catch (err) {
        if (err.code !== "ENOENT") throw err; // raced a completed writer
      }
    }
  }

  readIntent(file, { deleteOnly = false } = {}) {
    const full = this.absPath(file);
    const stat = checkNode(full);
    if (stat && stat.nlink !== 1) throw governanceError("UNSAFE_VAULT_ENTRY");
    const raw = fs.readFileSync(full, "utf8");
    let intent;
    try { intent = JSON.parse(raw); }
    catch (err) {
      if (deleteOnly) return;
      throw err;
    }
    const sha = path.basename(file, ".json");
    if (intent?.kind === "delete") {
      validateDeleteIntent(intent, sha, raw);
      return intent;
    }
    if (isPlainObject(intent) && Object.hasOwn(intent, "blobIdentity")) throw deleteRecoveryRequired();
    if (deleteOnly) return;
    if (!isPlainObject(intent) || intent.schemaVersion !== 1 || intent.sha256 !== sha ||
        !SHA256_RE.test(sha) || !["create", "reindex"].includes(intent.kind) ||
        typeof intent.operationId !== "string" || !intent.operationId.trim() ||
        Object.keys(intent).length !== (intent.kind === "create" ? 6 : 4)) {
      throw new Error(`Invalid pending intent: ${file}`);
    }
    if (intent.kind === "create") {
      const { note, noteDigest } = intent;
      const errors = validateNoteDocument(note, sha);
      if (errors.length || !validStats(note) || needsImageProbe(note.image) || digestNote(note) !== noteDigest) {
        throw new Error(`Invalid pending note or digest for ${sha}: ${errors.join("; ")}`);
      }
    }
    return intent;
  }

  #syncBarrier(dir) {
    try { this.syncDir(dir); }
    catch (err) { err.directorySyncFailed = true; throw err; }
  }

  removeIntent(file, expectedIdentity) {
    retryTransient(() => {
      if (expectedIdentity) unchanged(this, file, expectedIdentity);
      const target = this.absPath(file);
      try { fs.unlinkSync(target); }
      catch (err) {
        // A witnessed delete intent can already be gone after a reported
        // I/O error. Finish its directory barrier rather than replay unlink.
        if (!expectedIdentity || deleteFileId(this, target) !== null) throw err;
      }
    });
    this.#syncBarrier(this.pendingDir);
  }

  // Live preflight and offline cancellation use exactly the same B/N/I
  // checks. A missing B is never permission to *create* a replacement.
  #deleteState({ sha256: sha, ext, noteDigest, blobIdentity: expectedBlob }, index) {
    const blobPath = this.absPath(this.blobRelPath(sha, ext));
    const notePath = this.absPath(this.noteRelPath(sha));
    this.checkBlobNames(sha, ext);
    const blobIdentity = deleteFileId(this, blobPath), noteIdentity = deleteFileId(this, notePath);
    const indexed = Object.hasOwn(index.items, sha);
    const state = [!!blobIdentity, !!noteIdentity, indexed].map(Number).join("");
    const item = index.items[sha];
    const snapshot = { state, item, blobPath, notePath, blobIdentity, noteIdentity };
    if (state === "000") return snapshot;
    if (!["111", "110", "010"].includes(state)) throw governanceError("DELETE_CONFLICT");

    const { note, noteRev } = this.loadNoteWithRevision(sha, { expectedRev: noteDigest });
    if (note.blobRelPath !== this.blobRelPath(sha, ext) ||
        (expectedBlob !== undefined && expectedBlob.split(":")[2] !== String(note.image.bytes))) {
      throw governanceError("DELETE_CONFLICT");
    }
    if (blobIdentity) {
      if (expectedBlob !== undefined && expectedBlob !== blobIdentity) throw governanceError("DELETE_CONFLICT");
      const image = readBlobInfo(blobPath, sha);
      bindImage(note, image, item);
      if (indexed) {
        const projection = projectIndexItemFromNote(note);
        // Old v1 rows can omit probe fields, but a present value must
        // agree with the authoritative note AND the freshly read header.
        for (const key of ["bitDepth", "exifOrientation", ...PROBE_KEYS]) {
          if (!Object.hasOwn(item, key)) delete projection[key];
        }
        if (!isDeepStrictEqual(item, projection)) throw governanceError("DELETE_CONFLICT");
      }
      unchanged(this, blobPath, blobIdentity);
    }
    unchanged(this, notePath, noteIdentity);
    return { ...snapshot, note, noteRev };
  }

  // No lock, layout creation, pending recovery or log on the preview path.
  readDeleteTarget(sha256, { expectedRev, blobIdentity } = {}) {
    if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) throw new InvalidParamsError("Full sha256 required");
    try {
      const pending = this.pendingFiles();
      for (const file of pending) {
        const intent = this.readIntent(file);
        if (intent.kind === "delete") throw deletePending();
        if (intent.sha256 === sha256) throw governanceError("DELETE_BUSY", { retryable: true });
      }
      const indexIdentity = deleteFileId(this, this.indexPath);
      const index = this.loadIndexRaw();
      const item = index.items[sha256];
      if (!item) throw governanceError(expectedRev === undefined ? "IMAGE_NOT_FOUND" : "DELETE_CONFLICT");
      const target = this.#deleteState({ sha256, ext: item.ext, noteDigest: expectedRev, blobIdentity }, index);
      if (target.state !== "111") throw governanceError("DELETE_CONFLICT");
      unchanged(this, this.indexPath, indexIdentity);
      return { ...target, index, indexIdentity };
    } catch (err) {
      if (err instanceof InvalidVaultEntryError) throw governanceError("UNSAFE_VAULT_ENTRY");
      if (err.code === "NOTE_CONFLICT") throw governanceError("DELETE_CONFLICT");
      if (err.details?.code) throw err;
      throw governanceError("VAULT_INVALID");
    }
  }

  // Called only inside config -> vault -> thumbnail lock, with a consumed
  // token. onStep is a synchronous fault seam, never a request parameter.
  deleteLocked({ sha256, expectedRev, blobIdentity }, { onStep, onChecked } = {}) {
    if (!this._lockDepth) throw governanceError("VAULT_LOCK_REQUIRED");
    requireVaultLock(this.root);
    const thumbLock = this.directory(path.join(this.thumbsDir, ".cache.lock"));
    const lockId = dirIdentity(thumbLock);
    if (!lockId) throw governanceError("VAULT_LOCK_REQUIRED");
    const checkLocks = () => {
      requireVaultLock(this.root);
      if (dirIdentity(this.directory(thumbLock)) !== lockId) throw governanceError("UNSAFE_VAULT_ENTRY");
    };
    if (typeof expectedRev !== "string" || !SHA256_RE.test(expectedRev) || typeof blobIdentity !== "string") {
      throw governanceError("DELETE_CONFLICT");
    }
    const { item, index, indexIdentity, blobPath, notePath, noteIdentity } =
      this.readDeleteTarget(sha256, { expectedRev, blobIdentity });
    onChecked?.(item);
    if (readGenerations(this.root).deleteGen === Number.MAX_SAFE_INTEGER) throw governanceError("GENERATIONS_INVALID");
    const cache = inspectDeleteCache(this, sha256);

    const intent = { schemaVersion: 1, kind: "delete", sha256, operationId: crypto.randomUUID(),
      ext: item.ext, noteDigest: expectedRev, blobIdentity };
    const file = this.absPath(path.join(this.pendingDir, sha256 + ".json"));
    const status = { sha256, deleteCommitted: false, indexUpdated: false, noteRemoved: false,
      cacheCleared: false, pendingRecovery: false, retryable: false };
    let writingIntent = false, replacingIndex = false;
    const assertPair = () => {
      unchanged(this, notePath, noteIdentity);
      unchanged(this, blobPath, blobIdentity);
    };
    const unlink = (target, identity, field) => {
      unchanged(this, target, identity);
      try { fs.unlinkSync(target); }
      catch (err) {
        // The system call may have taken effect before reporting failure.
        try { status[field] = deleteFileId(this, target) === null; } catch { /* cannot establish absence */ }
        throw err;
      }
      status[field] = true;
    };
    try {
      onStep?.("beforeIntent");
      checkLocks();
      assertPair();
      unchanged(this, this.indexPath, indexIdentity);
      this.directory(this.pendingDir, true);
      unchanged(this, file, null);
      writingIntent = true;
      this.#writeDocument(file, intent);
      writingIntent = false;
      status.pendingRecovery = true;
      const intentId = deleteFileId(this, file);
      if (!intentId) throw governanceError("DELETE_CONFLICT");
      onStep?.("afterIntent");

      onStep?.("beforeThumbs");
      checkLocks();
      cache.remove("thumbs");
      onStep?.("afterThumbs");
      onStep?.("beforeCrops");
      cache.remove("crops");
      status.cacheCleared = true;
      onStep?.("afterCrops");

      onStep?.("beforeIndex");
      unchanged(this, file, intentId);
      unchanged(this, this.indexPath, indexIdentity);
      assertPair();
      delete index.items[sha256];
      replacingIndex = true;
      this.saveIndex(index);
      replacingIndex = false;
      status.indexUpdated = true;
      const nextIndexId = deleteFileId(this, this.indexPath);
      if (!nextIndexId) throw governanceError("DELETE_CONFLICT");
      onStep?.("afterIndex");

      onStep?.("beforeGeneration");
      const { deleteGen } = bumpGenerationLocked(this.root, "deleteGen", { syncDir: dir => this.syncDir(dir) });
      status.deleteGen = deleteGen;
      onStep?.("afterGeneration");

      onStep?.("beforeBlob");
      checkLocks();
      if (readGenerations(this.root).deleteGen !== deleteGen) throw governanceError("DELETE_CONFLICT");
      unchanged(this, file, intentId);
      unchanged(this, this.indexPath, nextIndexId);
      unchanged(this, notePath, noteIdentity);
      unlink(blobPath, blobIdentity, "deleteCommitted"); // sole irreversible commit
      onStep?.("afterBlob");
      onStep?.("beforeNote");
      unchanged(this, file, intentId);
      unchanged(this, blobPath, null);
      unlink(notePath, noteIdentity, "noteRemoved");
      onStep?.("afterNote");

      onStep?.("beforeSync");
      this.#syncBarrier(path.dirname(blobPath));
      this.#syncBarrier(path.dirname(notePath));
      onStep?.("afterSync");
      onStep?.("beforeCleanup");
      purgeCommittedHistory(this.root, sha256);
      this.removeIntent(file, intentId);
      status.pendingRecovery = false;
      onStep?.("afterCleanup");
      return status;
    } catch (err) {
      if (writingIntent) {
        try { status.pendingRecovery = deleteFileId(this, file) !== null; }
        catch { status.pendingRecovery = true; }
      }
      if (replacingIndex) {
        try { status.indexUpdated = isDeepStrictEqual(this.readIndexMap(), index); } catch { /* unknown */ }
      }
      if (status.pendingRecovery) status.recovery = "rebuild-index";
      if (err.directorySyncFailed || err.details?.dirSyncFailed) status.dirSyncFailed = true;
      if (Number.isSafeInteger(err.details?.deleteGen)) status.deleteGen = err.details.deleteGen;
      const code = err instanceof InvalidVaultEntryError ? "UNSAFE_VAULT_ENTRY" : err.details?.code ?? "DELETE_FAILED";
      if (status.deleteCommitted) return { ...status, code };
      throw governanceError(code, status);
    }
  }

  // A previous link/rename may be visible despite a failed directory flush.
  // Complete the barrier for *every* pair before unlinking even one intent.
  #syncRecovery({ files, shards }) {
    if (!files.length) return;
    try {
      for (const dir of shards) this.syncDir(dir);
      this.syncDir(path.dirname(this.indexPath));
    } catch (err) {
      err.details = { ...err.details, pendingRecovery: true, retryable: false };
      throw err;
    }
  }

  #deleteRecoveryState(file, intent, index) {
    try {
      if (!index) throw deleteRecoveryRequired(); // no index file != evidence of a removed entry
      const fileId = deleteFileId(this, file);
      if (!fileId) throw deleteRecoveryRequired();
      const { state, blobPath, notePath, noteIdentity } = this.#deleteState(intent, index);
      return { state, intent, file, fileId, blobPath, notePath, noteIdentity };
    } catch (err) {
      if (err instanceof InvalidVaultEntryError || err.code === "UNSAFE_VAULT_ENTRY") {
        throw governanceError("UNSAFE_VAULT_ENTRY");
      }
      throw deleteRecoveryRequired();
    }
  }

  // A reindex record has no replayable payload. A create draft may only
  // complete a missing note for its own verified immutable blob.
  recoverPendingLocked({ rebuilding = false } = {}) {
    if (!this._lockDepth) throw new Error("Pending recovery requires the vault lock");
    const files = this.pendingFiles();
    const recovery = { files, shards: new Set(), deletes: new Map() };
    if (!files.length) return recovery;
    if (!rebuilding) this.assertNoDeletePending(files);
    this.recoveryEvent = { started: performance.now(), ok: false };
    const intents = files.map(file => this.readIntent(file));
    const deleting = intents.some(intent => intent.kind === "delete");
    if (deleting && !rebuilding) throw deletePending();
    const missingIndex = deleting ? !deleteFileId(this, this.indexPath) : !checkNode(this.absPath("index.json"));
    if (deleting && missingIndex) throw deleteRecoveryRequired();
    // A broken *projection* for a reindex intent does not invalidate the
    // authoritative pair. Validate the resulting map, not that stale value.
    let index;
    try { index = missingIndex ? emptyIndex() : this.readIndexMap(); }
    catch (err) { if (deleting) throw deleteRecoveryRequired(); throw err; }
    const additions = [];
    let changed = false;
    for (const [i, file] of files.entries()) {
      const { kind, sha256: sha, note: draft } = intents[i];
      if (kind === "delete") {
        // 111/110 retain the pair. 010/000 have already committed. Never
        // unlink a blob here, or clean even a residual note before audit.
        const entry = this.#deleteRecoveryState(file, intents[i], index);
        recovery.deletes.set(file, entry);
        for (const dir of [path.dirname(entry.blobPath), path.dirname(entry.notePath)]) {
          if (checkNode(dir, "dir")) recovery.shards.add(dir);
        }
        continue;
      }
      const notePath = this.absPath(this.noteRelPath(sha));
      const noteExists = !!checkNode(notePath);
      const indexed = index.items[sha];
      const inIndex = Object.hasOwn(index.items, sha);
      if (kind === "reindex" && !noteExists) throw new Error(`Missing authoritative note for pending reindex: ${sha}`);
      const note = noteExists ? this.loadNoteDoc(sha) : draft;
      const ext = MIME_BY_FORMAT[note.image.format].ext;
      const blob = this.absPath(this.blobRelPath(sha, ext));
      const published = !!checkNode(blob);
      this.checkBlobNames(sha, ext);
      if (!published && !noteExists && !inIndex) continue; // 000: nothing was published
      if (!published || (!noteExists && inIndex)) throw new Error(`Inconsistent pending blob/note/index state: ${sha}`);
      recovery.shards.add(path.dirname(blob));
      recovery.shards.add(path.dirname(notePath));
      const image = readBlobInfo(blob, sha);
      if (draft && draft !== note) bindImage(draft, image);
      bindImage(note, image, indexed);
      if (!noteExists) additions.push(note); // 100
      const item = projectIndexItemFromNote(note);
      if (kind === "create" && inIndex) {
        if (!isDeepStrictEqual(indexed, item)) throw new Error(`Inconsistent pending index projection for ${sha}`);
        continue; // 111
      }
      index.items[sha] = item; // 110 or reindex
      changed = true;
    }
    if (!rebuilding) this.validateIndexMap(index);
    for (const note of additions) this.saveNoteDoc(note, { exclusive: true });
    if (rebuilding) return recovery; // caller audits the entire vault before replacing index or clearing intents
    if (missingIndex) {
      // Never replace the entire vault by the (possibly tiny) pending subset.
      const { candidate, errors } = this.audit(emptyIndex(), true);
      if (errors.length) throw new Error(`Pending recovery aborted: ${errors.join(" | ")}`);
      if (Object.keys(candidate.items).length) this.saveIndex(candidate);
    } else if (changed) this.saveIndex(index);
    this.#syncRecovery(recovery);
    for (const file of files) this.removeIntent(file);
    this.recoveryEvent.ok = true;
    this.recoveryEvent.finished = performance.now();
  }

  checkBlobNames(sha, ext) {
    const dir = this.directory(path.join(this.blobsDir, sha.slice(0, 2)));
    if (fs.existsSync(dir) && fs.readdirSync(dir).some(name =>
      name.toLowerCase().startsWith(sha + ".") && name !== `${sha}.${ext}`)) {
      throw new Error(`Unexpected blob extension or duplicate for ${sha}`);
    }
  }

  // Recovery consults the old key set even when individual projections are wrong.
  readIndexMap() {
    const raw = fs.readFileSync(this.absPath("index.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed) || parsed.schemaVersion !== INDEX_SCHEMA_VERSION || !isPlainObject(parsed.items)) {
      throw new Error(`Unsupported or corrupt index.json at ${this.indexPath} (expected object items map)`);
    }
    return parsed;
  }

  saveIndex(index, changedSha) {
    this.ensureLayout();
    index.schemaVersion = INDEX_SCHEMA_VERSION;
    index.updatedAt = new Date().toISOString();
    let before;
    if (changedSha && indexWrites.listenerCount("commit")) {
      try { before = indexVersion(this); } catch { /* optional cache hint */ }
    }
    this.#writeDocument(this.absPath("index.json"), index, { indent: 2 });
    if (before) {
      try { indexWrites.emit("commit", this.physicalKey, before, indexVersion(this), changedSha); }
      catch { /* Never let a cache affect the outcome of a durable write. */ }
    }
  }

  blobRelPath(sha256, ext) {
    return toPosixRel(path.join("blobs", sha256.slice(0, 2), `${sha256}.${ext}`));
  }

  noteRelPath(sha256) {
    return toPosixRel(path.join("notes", sha256.slice(0, 2), `${sha256}.json`));
  }

  absPath(relPath) {
    return managedPath(this.root, path.resolve(this.root, relPath));
  }

  // A direct read bypasses decoding, not the immutable-blob contract.
  verifyBlob(item) {
    const { sha256, format, blobRelPath } = item;
    if (!SHA256_RE.test(sha256) || !Object.hasOwn(MIME_BY_FORMAT, format) ||
        blobRelPath !== this.blobRelPath(sha256, MIME_BY_FORMAT[format].ext)) {
      throw new Error("Invalid direct-blob identity or noncanonical path");
    }
    const actual = readBlobInfo(this.absPath(blobRelPath), sha256);
    bindHeader({ sha256, image: { ...item } }, actual);
    return actual;
  }

  /**
   * Load authoritative notes/<aa>/<sha256>.json.
   * Throws if missing unless allowCreate=true (for brand-new SHA ingestion only).
   */
  loadNoteDoc(sha256, { allowCreate = false, template = null, readBytes = fs.readFileSync, forApp = false } = {}) {
    const relNote = this.noteRelPath(sha256);
    const absNote = this.absPath(relNote);
    let bytes;
    try {
      bytes = readBytes(absNote);
    } catch (err) {
      // existsSync would collapse access and resource failures into "missing".
      if (err.code !== "ENOENT") throw err;
      if (allowCreate && template) return template;
      throw new InvalidVaultEntryError(`Missing authoritative note document for ${sha256.slice(0, 12)}: ${absNote}. Run verify.`, { cause: err });
    }
    const parsed = JSON.parse(noteDecoder.decode(bytes));
    if (forApp) normalizeAppDates(parsed, parsed?.image);
    const errs = validateNoteDocument(parsed, sha256, { forApp });
    if (errs.length > 0) {
      throw new InvalidVaultEntryError(`Corrupt note document ${absNote}: ${errs.join("; ")}`);
    }
    return parsed;
  }

  // A single read supplies both the CAS token and the validated document.
  // Hash before parsing, App date normalization or removal of private fields.
  loadNoteWithRevision(sha256, { forApp = false, expectedRev } = {}) {
    let noteRev;
    const note = this.loadNoteDoc(sha256, { forApp, readBytes(file) {
      const bytes = fs.readFileSync(file);
      noteRev = computeNoteRevision(bytes);
      if (expectedRev !== undefined && noteRev !== expectedRev) {
        throw governanceError("NOTE_CONFLICT", { noteRev });
      }
      return bytes;
    } });
    return { note, noteRev };
  }

  saveNoteDoc(noteDoc, { exclusive = false } = {}) {
    const errs = validateNoteDocument(noteDoc, noteDoc.sha256);
    if (errs.length > 0) {
      throw new Error(`Refusing to write invalid note document: ${errs.join("; ")}`);
    }
    const relNote = this.noteRelPath(noteDoc.sha256);
    this.directory(path.dirname(path.join(this.root, relNote)), true);
    const absNote = this.absPath(relNote);
    this.#writeDocument(absNote, noteDoc, { indent: 2, exclusive });
    return { relNote, absNote };
  }

  /**
   * Read-only unless the caller explicitly requests large-file staging.
   */
  probeLocalFile(filePath, { decode = false, stage = false, forceStream = false, onStreamChunk } = {}) {
    if (typeof filePath !== "string" || !filePath.trim()) throw new InvalidParamsError("Image file path is required");
    const relative = path.relative(this.root, path.resolve(filePath));
    if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep)) {
      this.absPath(relative); // Explicit paths into the managed tree still obey the same boundary.
      if (!forceStream && physicalKey(relative.split(path.sep)[0]) === ".uploads") {
        throw new InvalidParamsError("Upload staging files are not local image sources");
      }
    }
    const stagePath = stage ? () => {
      this.directory(this.blobsDir, true);
      return path.join(this.blobsDir, `.${crypto.randomUUID()}.tmp`);
    } : undefined;
    return probeImageFile(filePath, { decode, stagePath, forceStream, onStreamChunk });
  }

  // SHA keys and prefixes win over bare filenames. Prefix a hex filename with ./ to force a path.
  findRef(index, ref) {
    if (typeof ref !== "string" || !ref.trim()) throw new InvalidParamsError("Image reference is required");
    const key = ref.trim().toLowerCase();
    if (!HEX_PREFIX_RE.test(key)) return null;
    if (SHA256_RE.test(key)) return index.items[key] ?? null;
    const matches = Object.keys(index.items).filter(sha => sha.startsWith(key));
    if (matches.length > 1) throw new Error(`Ambiguous sha256 prefix "${key}" matches ${matches.length} items`);
    return matches.length ? index.items[matches[0]] : null;
  }

  resolveRef(ref, opts = {}) {
    return this.#resolveFromIndex(this.loadIndex(), ref, opts);
  }

  #resolveFromIndex(index, ref, opts) {
    // Recovery can succeed but leave its lock behind. Notify the batch
    // before any SHA lookup or layout validation can throw.
    if (index.lockReleased === false) opts.onRecoveryLockFailure?.(releaseStatus(index));
    let item = this.findRef(index, ref);
    if (!item) {
      const stage = opts.autoIngest !== false;
      if (stage && index.lockReleased === false) {
        throw Object.assign(new Error("Pending recovered; vault needs offline lock recovery"), {
          details: { code: "LOCK_RECOVERY_REQUIRED", ...releaseStatus(index) },
        });
      }
      const snapshot = this.probeLocalFile(ref, { decode: opts.decode, stage });
      if (stage) {
        const result = this.edit(ref, opts, { snapshot });
        return { ...result.item, ...commitStatus(result) };
      }
      item = index.items[snapshot.sha256];
      if (!item) throw new Error(`Image reference not found in vault: ${ref}`);
    }
    this.absPath(item.blobRelPath);
    this.absPath(item.noteRelPath);
    if (needsImageProbe(item)) item = { ...item, ...this.verifyBlob(item) };
    if (index.lockReleased === false) return { ...item, ...releaseStatus(index) };
    return item;
  }

  #inspectVersion() {
    const root = dirIdentityState(this.root);
    if (root.error) throw root.error;
    if (root.state === "changed") throw governanceError("UNSAFE_VAULT_ENTRY");
    return {
      physicalKey: this.physicalKey, rootIdentity: root.id, indexVersion: indexVersion(this),
      deleteGen: readGenerations(this.root).deleteGen,
    };
  }

  #inspectIndex(reader) {
    const snapshot = reader.snapshot;
    reader.snapshot = null; // no stale fallback on an error, recovery or failed unlock
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.pendingFiles().length) return this.loadIndex();
      const before = this.#inspectVersion();
      const reuse = !attempt && snapshot && snapshot.physicalKey === before.physicalKey &&
        snapshot.rootIdentity === before.rootIdentity && snapshot.indexVersion === before.indexVersion &&
        snapshot.deleteGen === before.deleteGen;
      let index;
      try {
        index = reuse ? snapshot.index : this.loadIndexRaw();
      } catch (err) {
        // A concurrent publication can also produce the missing-index
        // diagnostic rather than ENOENT. Never retry a stable corrupt index.
        if (err.code && err.code !== "ENOENT") throw err;
        if (this.pendingFiles().length) return this.loadIndex();
        if (!isDeepStrictEqual(before, this.#inspectVersion())) continue;
        throw err;
      }
      if (index.lockReleased === false || index.pendingRecovery) return index;
      if (this.pendingFiles().length) return this.loadIndex();
      if (!isDeepStrictEqual(before, this.#inspectVersion())) continue;
      if (before.rootIdentity && !before.rootIdentity.endsWith(":0") && before.indexVersion !== "missing") {
        reader.snapshot = reuse ? snapshot : { ...before, index };
      }
      return index;
    }
    throw governanceError("VAULT_CHANGED");
  }

  // Keep the projected item until rendering finishes. Each edit and each cache
  // operation takes its own lock; no lock spans this batch.
  inspect(paths, meta = {}, join) {
    // Yield only on a real join. CLI, batch and cache misses stay synchronous.
    const steps = this.#inspectSteps(paths, meta, join);
    function resume() {
      const { done, value } = steps.next();
      return done ? value : value.then(resume);
    }
    return resume();
  }

  *#inspectSteps(paths, meta, join) {
    if (!Array.isArray(paths) || !paths.length || paths.length > 20 || paths.some(p => typeof p !== "string" || !p.trim())) {
      throw new InvalidParamsError("Expected 1..20 non-empty image paths or SHA references");
    }
    if (meta.overview !== undefined && typeof meta.overview !== "boolean") {
      throw new InvalidParamsError("overview must be a boolean");
    }
    if (meta.overview && paths.length > 3) {
      throw new InvalidParamsError("overview=true accepts at most 3 items");
    }
    const previews = new Map();
    const reader = { snapshot: null };
    const protectedPaths = meta.protectedPaths ?? new Set();
    const auto = meta.overview === undefined && paths.length === 1;
    let offline = false;
    const items = [];
    for (const ref of paths) {
      if (offline) {
        items.push({
          input: shorten(ref, 240), code: "LOCK_RECOVERY_REQUIRED", error: "Vault requires offline lock recovery",
          lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false,
        });
        continue;
      }
      try {
        const bySha = isShaRef(ref);
        const record = this.inspectRecord(ref, meta, bySha, reader);
        offline = record.lockReleased === false;
        const { item } = record;
        const result = this.#inspectResult(record, paths.length);
        items.push(result);
        if (result.indexUpdated === false || result.lockReleased === false || result.pendingRecovery) continue;
        const eligible = auto && !result.fitsReadFileSize && result.noteStatus !== "verified-1:1";
        if (!result.pixelOpsSupported || !(meta.overview || eligible)) continue;

        if (!previews.has(item.sha256)) {
          reader.snapshot = null; // never carry an index across cache work or a yield
          try {
            const plan = prepareOverview(this, item, { layout: "auto", protectedPaths });
            const pending = join?.(item, plan.artifacts);
            if (pending) yield pending;
            const ov = plan.render();
            offline = ov.lockReleased === false;
            const preview = {
              ...releaseStatus(ov),
              overviewPath: ov.outputPath, overviewSize: ov.outputSize,
              overviewStrategy: ov.strategy, overviewCached: ov.cached,
              overviewLayout: ov.layout, pixelExact: ov.pixelExact, maxNoteLevel: ov.maxNoteLevel,
            };
            if (ov.layout === "fold") {
              Object.assign(preview, {
                foldAxis: ov.axis, foldCount: ov.foldCount,
                pageCount: ov.pageCount, pagesPixelExact: ov.pagesPixelExact,
              });
              if (ov.bandsOmitted) {
                preview.bandsOmitted = true;
                preview.bandsOmittedReason = ov.bandsOmittedReason;
              }
              if (paths.length === 1) {
                preview.strips = ov.strips;
                if (ov.readingBands) preview.readingBands = ov.readingBands;
              }
            }
            previews.set(item.sha256, preview);
          } catch (err) {
            offline = err.details?.lockReleased === false;
            previews.set(item.sha256, {
              code: err.code === "VAULT_BUSY" ? err.code : "RENDER_FAILED", renderCompleted: false, retryBy: "sha256",
              ...err.details, overviewError: shorten(err.message, 240),
            });
          }
        }
      } catch (err) {
        reader.snapshot = null;
        offline ||= err.details?.lockReleased === false;
        items.push({ input: shorten(ref, 240), code: err.code || "INSPECT_FAILED", ...err.details, error: shorten(err.message, 240) });
      }
    }
    reader.snapshot = null;
    if (paths.length > 1 && !meta.protectedPaths && protectedPaths.size && !offline) {
      const refresh = this.refreshOutputs(protectedPaths);
      for (const [sha, preview] of previews) {
        if (refresh.expired.has(preview.overviewPath)) {
          previews.set(sha, { code: "OUTPUT_EXPIRED", overviewError: "OUTPUT_EXPIRED", renderCompleted: false, retryBy: "sha256" });
        }
        Object.assign(previews.get(sha), releaseStatus(refresh));
      }
    }
    for (const item of items) {
      const preview = previews.get(item.sha256);
      if (!preview || item.error || item.indexUpdated === false || item.pendingRecovery) continue;
      Object.assign(item, preview);
      // A preview is shared by SHA, but only some slots committed an ingest.
      if (item.code === "VAULT_BUSY" && item.archiveCommitted) item.retryable = false;
      item.recommendation = recommend(item);
      if (preview.overviewPath) preview.overviewCached = true; // later references reuse this result
    }
    return items;
  }

  inspectRecord(ref, meta, bySha, reader) {
    if (!bySha || meta.project || meta.tags?.length || meta.userTitle !== undefined || normalizeConversationId(meta.conversationId)) {
      if (reader) reader.snapshot = null;
      return this.edit(ref, meta, bySha ? { bySha: true } : { forcePath: true });
    }
    const index = reader ? this.#inspectIndex(reader) : this.loadIndex();
    try {
      const item = this.#resolveFromIndex(index, ref, { autoIngest: false });
      return { item, deduplicated: true, ...releaseStatus(item) };
    } catch (err) {
      if (index.lockReleased === false) err.details = { ...err.details, ...releaseStatus(index) };
      throw err;
    }
  }

  #inspectScope({ item, verifiedScope, lockReleased }, count) {
    if (item.noteStatus !== "verified-1:1") return { verifiedScope: "none" };
    if (count > 1) return {}; // Never open notes for scope in a batch, even for mixed path/SHA input.
    if (verifiedScope) return verifiedScope; // Use the exact note committed under the writer lock.
    const unknown = { verifiedScope: "unknown" };
    if (lockReleased === false) return unknown;
    try {
      const noteDoc = this.loadNoteDoc(item.sha256, { allowCreate: false });
      if (!noteDoc?.image || noteDoc.image.width !== item.width || noteDoc.image.height !== item.height) return unknown;
      const scope = computeVerifiedScope(noteDoc.observations, noteDoc.image);
      // A read-only SHA lookup may have seen a stale verified index projection.
      return scope.verifiedScope === "none" ? unknown : scope;
    } catch {
      return unknown;
    }
  }

  #inspectResult(record, count = 1) {
    return this.buildInspectResult(record.item, {
      ...commitStatus(record), sourcesCount: record.sourcesCount, ...this.#inspectScope(record, count),
    });
  }

  ingestFile(filePath, meta = {}) {
    return this.#inspectResult(this.inspectRecord(filePath, meta, false));
  }

  inspectRef(ref, meta = {}) {
    return this.#inspectResult(this.inspectRecord(ref, meta, true));
  }

  edit(ref, meta, { snapshot = null, bySha = false, forcePath = false, noteAction = null, coverage } = {}) {
    try {
      // Snapshot unambiguous paths before contending for the writer lock.
      // Bare hex names still get an authoritative index lookup first.
      if (snapshot === null && !bySha && (forcePath || !isShaRef(ref))) {
        snapshot = this.probeLocalFile(ref, { stage: true });
      }
      // Reject deterministic render failures before a fresh vault exists.
      if (snapshot) meta.beforeIngest?.({
        ...snapshot.header, sha256: snapshot.sha256, bytes: snapshot.bytes,
        fileMtime: snapshot.fileMtime ?? snapshot.stat.mtime.toISOString(),
      });
      return this.withLock(() => {
        const index = this.loadIndex();
        const match = snapshot || forcePath ? null : this.findRef(index, ref);
        if (!snapshot && !match) {
          if (bySha) throw new Error(`Unknown sha256 reference: ${ref}`);
          snapshot = this.probeLocalFile(ref, { stage: true });
        }
        return this.editLocked(index, match, snapshot, meta, bySha, noteAction, coverage);
      }, { createRoot: true, uploadOperation: snapshot?.uploadOperation });
    } finally {
      cleanupTemp(snapshot?.stagedPath);
    }
  }

  editLocked(index, match, snapshot, meta, bySha, noteAction, coverage) {
    const previous = snapshot ? index.items[snapshot.sha256] : match;
    const sha = snapshot?.sha256 ?? previous.sha256;
    const now = new Date().toISOString();
    const client = normalizeClient(meta.client);
    const conversationId = normalizeConversationId(meta.conversationId);
    const notePath = this.absPath(this.noteRelPath(sha));
    if (previous && !fs.existsSync(notePath)) {
      throw new Error(`Note file missing on disk for already-indexed image ${sha}: ${notePath}`);
    }

    let image, template;
    if (snapshot) {
      const { ext, ...header } = snapshot.header;
      image = { ...header, bytes: snapshot.bytes, fileMtime: snapshot.fileMtime ?? snapshot.stat.mtime.toISOString() };
      template = {
        schemaVersion: NOTE_SCHEMA_VERSION, sha256: sha, blobRelPath: this.blobRelPath(sha, ext),
        image, userTitle: "", aiTitle: "", summary: "", tags: [], projects: [], clients: [],
        originalNames: [], sources: [], observations: [], firstSeenAt: now, lastSeenAt: now, seenCount: 1,
      };
    } else {
      image = previous;
    }
    if (!previous) {
      this.checkBlobNames(sha, snapshot.header.ext);
      if (checkNode(notePath) || checkNode(this.absPath(template.blobRelPath))) {
        throw new Error(`Unindexed note or orphan blob without valid pending intent: ${sha}. Run verify.`);
      }
    }
    const note = this.loadNoteDoc(sha, { allowCreate: !previous, template });
    const operationId = snapshot?.uploadOperation;
    if (operationId && note.uploadCommits?.[operationId]) {
      throw Object.assign(new Error("Upload already committed"), { code: "UPLOAD_COMPLETED" });
    }
    const blobPath = this.absPath(note.blobRelPath);
    const pending = noteAction === "append" ? prepareObservations(meta, note.image) : [];
    const verified = pending.some(row => row.level === "verified-1:1");
    if (previous && !checkNode(blobPath)) throw new Error(`Missing blob for ${sha}`);
    // A new ingest has no previously delivered CAS identity. For an existing
    // blob, bracket the mandatory SHA/header check with identity samples.
    const applicable = verified && !fitsDirect(note.image);
    const before = applicable && previous && coverage ? evidenceIdentity(blobPath, note.image.bytes) : null;
    if (previous && (snapshot || verified || needsImageProbe(image) || needsImageProbe(note.image))) {
      image = readBlobInfo(blobPath, sha);
    }
    bindImage(note, image, previous);
    if (pending.length) {
      if (applicable) {
        const identity = before && before === evidenceIdentity(blobPath, image.bytes) ? before : null;
        annotateCropEvidence(note, pending, identity, coverage);
      }
      const model = typeof meta.model === "string" ? meta.model.trim() || null : null;
      appendPrepared(note, pending, { recordedAt: now, client, conversationId, model });
    }
    if (typeof meta.userTitle === "string") {
      const title = shorten(meta.userTitle, 160);
      if (meta.allowOverwriteUserTitle !== true && (!snapshot || note.userTitle || noteAction)) {
        throw new InvalidParamsError("Modifying userTitle is restricted to explicit user/CLI actions");
      }
      note.userTitle = title;
    }
    if (typeof meta.aiTitle === "string") note.aiTitle = shorten(meta.aiTitle, 160) || note.aiTitle;
    const summaryBlocked = note.summaryOwner === "user" && typeof meta.summary === "string";
    if (!summaryBlocked && typeof meta.summary === "string") note.summary = shorten(meta.summary, 240) || note.summary;
    dedupePush(note.projects, meta.project);
    if (Array.isArray(meta.tags)) for (const tag of meta.tags) dedupePush(note.tags, tag);
    if (snapshot || meta.client || pending.length || bySha) dedupePush(note.clients, client);
    if (snapshot) {
      dedupePush(note.originalNames, snapshot.originalName ?? path.basename(snapshot.absInput));
      note.image.fileMtime ??= image.fileMtime;
    }
    if (snapshot || (bySha && conversationId)) {
      addSourceRecord(note.sources, {
        client, conversationId, via: normalizeVia(meta.via || (snapshot ? "local-path" : "sha-ref")),
        path: snapshot?.absInput ?? null, recordedAt: now,
        ...(snapshot?.originalName && { originalName: snapshot.originalName }),
      });
      if (note !== template) note.seenCount++;
    }
    note.lastSeenAt = now;
    if (operationId) (note.uploadCommits ??= {})[operationId] = note.seenCount;
    const errors = validateNoteDocument(note, sha);
    if (errors.length) throw new Error(`Invalid note: ${errors.join("; ")}`);
    const item = projectIndexItemFromNote(note);
    const result = this.commitLocked(index, note, item, pending, previous ? null : snapshot, blobPath, notePath, operationId);
    if (noteAction && summaryBlocked) result.summaryApplied = false;
    return result;
  }

  commitLocked(index, note, item, pending, snapshot, blobPath, notePath, operationId = crypto.randomUUID()) {
    const sha = note.sha256;
    const verifiedScope = computeVerifiedScope(note.observations, note.image);
    const intent = {
      schemaVersion: 1, kind: snapshot ? "create" : "reindex", sha256: sha, operationId,
      ...(snapshot && { noteDigest: digestNote(note), note }),
    };
    this.directory(this.pendingDir, true);
    const file = this.absPath(path.join(".pending", sha + ".json"));
    let staged;
    try {
      if (snapshot) {
        this.directory(path.dirname(blobPath), true);
        staged = snapshot.stagedPath ?? path.join(path.dirname(blobPath), `.${sha}.${crypto.randomUUID()}.tmp`);
        if (!snapshot.stagedPath) writeTemp(staged, snapshot.buf, true);
        bindImage(note, readBlobInfo(this.absPath(staged), sha));
      }
      this.#writeDocument(file, intent);
      let durabilityError, durabilityCode;
      try {
        if (snapshot) {
          publishImmutableBlob(staged, this.absPath(blobPath), sha);
          this.syncDir(path.dirname(blobPath));
        }
        // First publication must not overwrite a note that appeared since
        // preflight. Only edits to an existing authority use replace-rename.
        this.saveNoteDoc(note, { exclusive: !!snapshot });
      } catch (err) {
        // A system call may have completed before the failure was reported.
        // Read back the exact state, never replay an append or a seenCount.
        let committed = false;
        try { committed = isDeepStrictEqual(this.loadNoteDoc(sha), note); } catch { /* absent or invalid */ }
        if (!committed) {
          let published = false;
          if (snapshot) {
            try {
              readBlobInfo(this.absPath(blobPath), sha, false);
              published = true;
            } catch { /* an unverified EEXIST is not proof of publication */ }
          }
          err.details = {
            code: "NOTE_COMMIT_FAILED", sha256: sha, noteCommitted: false, pendingRecovery: true,
            ...(snapshot && { blobPublished: published }), retryable: false,
          };
          throw err;
        }
        const hardlinkCleanup = err.code === "HARDLINK_REPAIR_REQUIRED" || Boolean(err.details?.tempCleanupFailed);
        if (err.directorySyncFailed || hardlinkCleanup) {
          durabilityError = err;
          if (hardlinkCleanup) durabilityCode = "HARDLINK_REPAIR_REQUIRED";
        }
      }
      const result = {
        item, notePath, pending, verifiedScope, sourcesCount: note.sources.length, deduplicated: !snapshot,
        archiveCommitted: true, noteCommitted: true, indexUpdated: true,
      };
      if (durabilityError) return {
        ...result, ...(durabilityCode && { code: durabilityCode }),
        indexUpdated: false, recovery: "rebuild-index", pendingRecovery: true, retryable: false,
        pendingError: shorten(durabilityError.message, 240),
      };
      index.items[sha] = item;
      try {
        this.saveIndex(index, sha);
      } catch (err) {
        let updated = false;
        try { updated = isDeepStrictEqual(this.readIndexMap(), index); } catch { /* incomplete projection */ }
        if (!updated) return {
          ...result, indexUpdated: false, pendingRecovery: true, recovery: "rebuild-index", retryable: false,
          indexError: shorten(err.message, 240),
        };
        if (err.directorySyncFailed) return {
          ...result, pendingRecovery: true, retryable: false, pendingError: shorten(err.message, 240),
        };
      }
      try {
        this.removeIntent(file);
      } catch (err) {
        return { ...result, pendingRecovery: true, retryable: false, pendingError: shorten(err.message, 240) };
      }
      return result;
    } finally {
      if (!snapshot?.stagedPath) cleanupTemp(staged);
    }
  }

  buildInspectResult(item, extra = {}) {
    const absBlob = this.absPath(item.blobRelPath);
    const absNote = this.absPath(item.noteRelPath);
    const maxSide = Math.max(item.width, item.height);
    const fitsReadFileSize = maxSide <= ANTIGRAVITY_LOSSLESS_MAX_SIDE;
    const supported = pixelOpsSupported(item);
    const exifOrientation = item.exifOrientation ?? 1;

    const plan = planOverviewScale(item.width, item.height);
    const isLongStrip = !fitsReadFileSize && maxSide >= 3 * Math.min(item.width, item.height) &&
      Math.min(plan.renderedWidth, plan.renderedHeight) < 500;

    const res = {
      sha256: item.sha256,
      shortId: item.sha256.slice(0, 12),
      format: item.format,
      mimeType: item.mimeType,
      width: item.width,
      height: item.height,
      bytes: item.bytes,
      bitDepth: item.bitDepth,
      exifOrientation,
      fileMtime: item.fileMtime || null,
      fitsReadFileSize,
      fitsLosslessReadFile: fitsDirect(item),
      ...(!supported && { pixelOpsReason: pixelOpsReason(item) }),
      pixelOpsSupported: supported,
      isLongStrip,
      blobPath: absBlob,
      notePath: fs.existsSync(absNote) ? absNote : null,
      noteStatus: item.noteStatus,
      userTitle: item.userTitle || "",
      aiTitle: item.aiTitle || "",
      summary: item.summary || "",
      tags: item.tags || [],
      projects: item.projects || [],
      clients: item.clients || [],
      originalNames: item.originalNames || [],
      seenCount: item.seenCount || 1,
      ...extra,
    };
    res.recommendation = recommend(res);
    if (exifOrientation !== 1) {
      res.orientationNote = `JPEG has EXIF Orientation=${exifOrientation}. All agy-iris dimensions and crop/ruler coordinates use the raw decoded pixel matrix.`;
    }
    return res;
  }

  readNote(ref) {
    let recovery;
    try {
      const item = this.resolveRef(ref, {
        autoIngest: false,
        // Path checks can fail inside resolveRef before it returns the item.
        onRecoveryLockFailure: status => { recovery = status; },
      });
      recovery ??= releaseStatus(item);
      const { uploadCommits, ...noteDoc } = this.loadNoteDoc(item.sha256, { allowCreate: false });
      const absNote = this.absPath(this.noteRelPath(item.sha256));
      return {
        sha256: item.sha256,
        shortId: item.sha256.slice(0, 12),
        noteStatus: computeNoteStatus(noteDoc.observations),
        ...computeVerifiedScope(noteDoc.observations, noteDoc.image),
        notePath: absNote,
        ...recovery,
        note: noteDoc,
      };
    } catch (err) {
      if (recovery?.lockReleased === false) err.details = { ...err.details, ...recovery };
      throw err;
    }
  }

  // App-only replacement, not a sighting, import, or AI metadata append.
  // The router holds the config selection stable throughout this transaction.
  patchMetadataManual({ sha256, expectedRev, patch }) {
    if (typeof sha256 !== "string" || !SHA256_RE.test(sha256) ||
        typeof expectedRev !== "string" || !SHA256_RE.test(expectedRev)) {
      throw new InvalidParamsError("Full sha256 and expectedRev required");
    }
    const fields = normalizeMetadataPatch(patch);
    if (!checkNode(this.root, "dir")) throw governanceError("IMAGE_NOT_FOUND");
    return this.withLock(() => {
      this.recoverPendingLocked();
      const index = this.loadIndexRaw();
      const previous = index.items[sha256];
      if (!previous) throw governanceError("IMAGE_NOT_FOUND");
      const blobPath = this.absPath(previous.blobRelPath);
      if (!checkNode(blobPath)) throw governanceError("IMAGE_NOT_FOUND");
      const { note, noteRev } = this.loadNoteWithRevision(sha256, { expectedRev });
      const next = { ...note, ...fields };
      if (Object.hasOwn(fields, "summary")) {
        if (fields.summary) next.summaryOwner = "user";
        else delete next.summaryOwner;
      }
      if (isDeepStrictEqual(next, note)) return { changed: false, noteRev };
      if (validateNoteDocument(next, sha256).length) throw governanceError("VAULT_INVALID");

      // Check the immutable header and infer any legacy projection-only
      // defaults on a copy. Never backfill counters or dates in the note.
      const projection = { ...next, image: { ...next.image } };
      bindImage(projection, previous, previous);
      const item = projectIndexItemFromNote(projection);
      const nextRev = computeNoteRevision(documentText(next, 2));
      const result = this.commitLocked(index, next, item, [], null, blobPath, this.absPath(item.noteRelPath));
      return { changed: true, sha256: item.sha256, noteRev: nextRev, ...governanceReceiptFields(result) };
    }, { createRoot: false });
  }

  updateMeta(ref, meta = {}) {
    if (meta.userTitle !== undefined && meta.allowOverwriteUserTitle !== true) {
      throw new InvalidParamsError("Modifying userTitle is restricted to explicit user/CLI actions");
    }
    const result = this.edit(ref, meta, { noteAction: "meta" });
    return { ...noteReceipt(result), projects: result.item.projects };
  }

  appendNote(ref, entry, { coverage } = {}) {
    if (!isPlainObject(entry)) throw new InvalidParamsError("Expected note arguments");
    if (Object.hasOwn(entry, "cropEvidence")) throw new InvalidParamsError("cropEvidence is server-generated");
    if (entry.userTitle !== undefined && entry.allowOverwriteUserTitle !== true) {
      throw new InvalidParamsError("Modifying userTitle is restricted to explicit user/CLI actions");
    }
    const result = this.edit(ref, entry, { noteAction: "append", coverage });
    const receipt = noteReceipt(result);
    if (Object.hasOwn(entry, "observations")) return receipt;
    const [obs] = result.pending;
    return { ...receipt, observationId: obs.id, levelRecorded: obs.level, region: obs.region };
  }

  // Inventory independently of index validity. A broken index or pending
  // intent must not hide remnants left behind by an interrupted write.
  #inventory(onTemp) {
    this.checkLayout();
    const errors = [];
    const entries = new Map();
    const dirs = new Map([[this.root, dirIdentity(this.root)]]);
    const collect = (root, kind, pattern) => {
      const files = new Map();
      const walk = dir => {
        const directory = dirIdentityState(dir);
        if (directory.error) throw directory.error;
        if (directory.state !== "ok") throw governanceError("UNSAFE_VAULT_ENTRY");
        dirs.set(dir, directory.id);
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          const temp = entry.name.startsWith(".") && entry.name.endsWith(".tmp");
          if (entry.isDirectory()) {
            if (temp || pattern.test(entry.name)) throw governanceError("UNSAFE_VAULT_ENTRY");
            walk(full);
            continue;
          }
          const stat = temp ? reportTemp(this, full, onTemp) : fs.lstatSync(full, { bigint: true });
          if (temp && !stat) continue; // a staging writer finished between readdir and lstat
          if (!stat?.isFile()) throw governanceError("UNSAFE_VAULT_ENTRY");
          const { dev, ino, nlink, size, mtimeNs, ctimeNs } = stat;
          const identity = { file: full, kind, temp, dev, ino, nlink, size, mtimeNs, ctimeNs };
          entries.set(full, identity);
          if (temp) continue;
          const match = pattern.exec(entry.name);
          if (!entry.isFile() || !match || files.has(match[1])) {
            errors.push(`Unexpected or duplicate archive file: ${full}`);
            continue;
          }
          identity.sha = match[1];
          files.set(match[1], full);
        }
      };
      if (checkNode(root, "dir")) walk(root);
      return files;
    };
    const blobs = collect(this.blobsDir, "blob", /^([a-f0-9]{64})\.[a-z0-9]+$/);
    const notes = collect(this.notesDir, "note", /^([a-f0-9]{64})\.json$/);
    return { root: this.root, blobs, notes, errors, entries, dirs };
  }

  // Both recovery and verification validate physical pairs, including entries not in the index.
  audit(previous, rebuilding, inventory = this.#inventory()) {
    const { blobs, notes, errors } = inventory;
    const { candidates, unsafe: linkIssues } = inspectPublicationLinks(inventory);
    const linked = new Set(candidates.map(({ canonical }) => canonical.sha));
    const verified = new Map();
    const candidate = emptyIndex();
    const migrations = [];
    let checkedBlobs = 0, checkedNotes = 0, totalBytes = 0;
    const keys = new Set([...Object.keys(previous.items), ...blobs.keys(), ...notes.keys()]);
    for (const sha of keys) {
      const old = previous.items[sha];
      try {
        if (!SHA256_RE.test(sha)) throw new Error("Invalid index key");
        if (!notes.has(sha)) throw new Error("Missing authoritative note; orphan blob or stale index");
        if (!blobs.has(sha)) throw new Error("Missing blob");
        if (notes.get(sha) !== this.absPath(this.noteRelPath(sha))) throw new Error("Noncanonical note path");
        const image = readBlobInfo(blobs.get(sha), sha);
        if (blobs.get(sha) !== this.absPath(this.blobRelPath(sha, image.ext))) throw new Error("Noncanonical blob path");
        checkedBlobs++;
        totalBytes += image.bytes;
        const { note, noteRev } = linked.has(sha) ? this.loadNoteWithRevision(sha) : { note: this.loadNoteDoc(sha) };
        const legacy = note.image.bitDepth === undefined || note.image.exifOrientation === undefined || !validStats(note);
        bindImage(note, image, old);
        const projected = projectIndexItemFromNote(note);
        const issues = validateIndexItem(sha, projected);
        if (issues.length) throw new Error(issues.join("; "));
        if (noteRev) verified.set(sha, noteRev);
        if (legacy) {
          if (!rebuilding) throw new Error("Incomplete legacy fields; run rebuild-index");
          migrations.push(sha);
        }
        if (!rebuilding) {
          if (!old) throw new Error("Unindexed pair; run rebuild-index");
          for (const [key, value] of Object.entries(projected)) {
            if (PROBE_KEYS.includes(key) && old[key] === undefined) continue;
            if (Array.isArray(value) ? arraysEqual(old[key], value) : value === old[key]) continue;
            const label = ["userTitle", "aiTitle", "summary"].includes(key) ? "Title/summary" : key;
            throw new Error(`${label} drift between index.json and note`);
          }
        }
        checkedNotes++;
        candidate.items[sha] = projected;
      } catch (err) {
        errors.push(`${sha}: ${err.message}`);
      }
    }
    // Link cleanup is never implicit in pending recovery. A stranded alias
    // must not prevent a valid create draft from restoring a missing index.
    const repairPlan = [];
    for (const link of candidates) {
      const noteRev = verified.get(link.canonical.sha);
      if (noteRev) repairPlan.push({ ...link, noteRev });
      else linkIssues.push("Unverified linked pair: " + link.canonical.file);
    }
    return { candidate, migrations, errors, linkIssues, repairPlan, checkedBlobs, checkedNotes, totalBytes };
  }

  #repairPublicationLink({ canonical, alias, noteRev }, inventory, item) {
    const { sha } = canonical;
    const pair = [inventory.blobs.get(sha), inventory.notes.get(sha)].map(file => inventory.entries.get(file));
    const ancestors = new Set([this.root, this.blobsDir, this.notesDir, ...pair.map(entry => path.dirname(entry.file))]);
    const unsafe = () => { throw governanceError("UNSAFE_VAULT_ENTRY"); };
    const checkPaths = removed => {
      if (!this.#ownedLock) unsafe();
      const { owner, lockId } = this.#ownedLock;
      captureOwnedLockId(this.directory(this.lockPath), owner, lockId, false);
      for (const dir of ancestors) {
        const id = inventory.dirs.get(dir);
        if (!id || id.endsWith(":0") || dirIdentity(this.directory(dir)) !== id) unsafe();
      }
      for (const entry of [...pair, alias]) {
        const stat = fs.lstatSync(this.absPath(entry.file), { bigint: true, throwIfNoEntry: false });
        if (removed && entry === alias) {
          if (stat) unsafe();
          continue;
        }
        const unlinked = removed && entry === canonical;
        if (!stat?.isFile() || stat.ino === 0n || stat.dev !== entry.dev || stat.ino !== entry.ino ||
            stat.nlink !== (unlinked ? 1n : entry.nlink) || stat.size !== entry.size ||
            stat.mtimeNs !== entry.mtimeNs || (!unlinked && stat.ctimeNs !== entry.ctimeNs)) unsafe();
        // The other half of this pair might itself be next in the plan.
        // Unlink changes ctime, not the identity or bytes of the survivor.
        if (unlinked) Object.assign(entry, { nlink: 1n, ctimeNs: stat.ctimeNs });
      }
    };
    const confirm = removed => {
      checkPaths(removed);
      this.verifyBlob(item);
      if (this.loadNoteWithRevision(sha).noteRev !== noteRev) unsafe();
      checkPaths(removed);
    };
    confirm(false);
    fs.unlinkSync(alias.file);
    this.syncDir(path.dirname(alias.file));
    confirm(true);
  }

  rebuildIndex({ repairLinks = false } = {}) {
    const rebuild = () => {
      this.checkLayout();
      const pending = this.recoverPendingLocked({ rebuilding: true });
      const previous = fs.existsSync(this.indexPath) ? this.readIndexMap() : emptyIndex();
      const inventory = this.#inventory();
      for (const { state, intent, notePath } of pending.deletes.values()) {
        // Only a verified 010 note may be absent from the candidate. A
        // misplaced note, duplicate blob, or orphan at any other SHA must
        // still abort the entire rebuild before this note can be removed.
        if (state !== "010") continue;
        if (inventory.notes.get(intent.sha256) !== notePath || inventory.blobs.has(intent.sha256)) {
          throw deleteRecoveryRequired();
        }
        inventory.notes.delete(intent.sha256);
      }
      const { candidate, migrations, errors, checkedNotes, linkIssues, repairPlan } = this.audit(previous, true, inventory);
      const diagnostic = linkDiagnostic(linkIssues, repairPlan);
      if (diagnostic && (linkIssues.length || repairLinks !== true)) {
        const { message, ...details } = diagnostic;
        throw Object.assign(new Error("rebuild-index aborted: " + [message, ...errors].join(" | ")), {
          code: details.code, details,
        });
      }
      if (errors.length) throw new Error(`rebuild-index aborted: ${errors.join(" | ")}`);
      for (const link of repairPlan) this.#repairPublicationLink(link, inventory, candidate.items[link.canonical.sha]);
      // Keep the exact raw digest of a retained 111/110 note valid until
      // its intent removal has been synced. A second crash must not turn a
      // routine v1 backfill into a contradictory delete witness.
      const deferred = new Set(Array.from(pending.deletes.values(), row => row.intent.sha256));
      const result = {
        ok: true, vaultDir: this.root, indexPath: this.indexPath, rebuiltItems: checkedNotes, migratedNotes: 0,
        repairedBlobLinks: diagnostic?.repairableBlobLinks ?? 0, repairedNoteLinks: diagnostic?.repairableNoteLinks ?? 0,
      };
      const migrate = sha => {
        const note = this.loadNoteDoc(sha);
        const item = candidate.items[sha];
        bindImage(note, item, item);
        this.saveNoteDoc(note);
        result.migratedNotes++;
      };
      for (const sha of migrations) if (!deferred.has(sha)) migrate(sha);
      this.saveIndex(candidate);
      for (const { state, file, fileId, notePath, noteIdentity, blobPath } of pending.deletes.values()) {
        if (state !== "010") continue;
        unchanged(this, file, fileId);
        unchanged(this, blobPath, null);
        unchanged(this, notePath, noteIdentity);
        fs.unlinkSync(notePath);
      }
      this.#syncRecovery(pending);
      // Retained 111/110 pairs still have their original blob and history.
      for (const { state, intent } of pending.deletes.values()) {
        if (state === "010" || state === "000") purgeCommittedHistory(this.root, intent.sha256);
      }
      try {
        // A previous intent unlink may be visible but its final fsync may
        // have failed. Explicit rebuild also retries that empty-dir barrier.
        if (!pending.files.length) this.#syncBarrier(this.pendingDir);
        for (const file of pending.files) this.removeIntent(file, pending.deletes.get(file)?.fileId);
        for (const sha of migrations) if (deferred.has(sha)) migrate(sha);
        if (this.recoveryEvent) {
          this.recoveryEvent.ok = true;
          this.recoveryEvent.finished = performance.now();
        }
      } catch (err) {
        return { ...result, indexUpdated: true, pendingRecovery: true, retryable: false, pendingError: shorten(err.message, 240) };
      }
      return result;
    };
    try {
      return this.withLock(rebuild);
    } catch (err) {
      if (err instanceof InvalidVaultEntryError) {
        err.code = "UNSAFE_VAULT_ENTRY";
        err.details = { ...err.details, code: err.code };
      }
      throw err;
    }
  }

  indexStats(index, projectClients = names => names) {
    const allItems = Object.values(index.items);
    const byNoteStatus = { none: 0, overview: 0, "verified-1:1": 0 };
    const clients = new Map();
    let totalBlobBytes = 0;
    for (const it of allItems) {
      totalBlobBytes += it.bytes;
      byNoteStatus[it.noteStatus]++;
      for (const c of projectClients(it.clients)) clients.set(c, (clients.get(c) ?? 0) + 1);
    }
    return {
      vaultDir: this.root, indexPath: this.indexPath, totalItems: allItems.length,
      ...releaseStatus(index), totalBlobBytes, byNoteStatus, byClient: Object.fromEntries(clients),
    };
  }

  // CLI retains its full rows and exact totals, not the MCP cursor projection.
  queryIndex(filters = {}) {
    const query = indexFilters(filters);
    const index = this.loadIndex({ forQuery: true });
    try {
      return this.#cliIndex(index, query, filters.limit);
    } catch (err) {
      if (index.lockReleased === false) err.details = { ...err.details, ...releaseStatus(index) };
      throw err;
    }
  }

  #cliIndex(index, query, requestedLimit) {
    let candidates = indexCandidates(index, query);
    if (query.conversationId || query.includeObservations) {
      candidates = candidates.filter(({ it, missing }) => {
        if (!query.conversationId && !missing.length) return true;
        try {
          const note = this.loadNoteDoc(it.sha256);
          if (query.conversationId && !inConversation(note, query.conversationId)) return false;
          return matchObservations(note.observations, query.tokens, missing, { wantsHit: false }).match;
        } catch (err) {
          if (!skippableNoteError(err)) throw err;
          return false;
        }
      });
    }
    const totalMatched = candidates.length;
    const limit = Math.min(Math.max(Number(requestedLimit) || 30, 1), 100);
    const sliced = candidates.slice(0, limit);
    return {
      ...this.indexStats(index),
      matched: totalMatched,
      showing: sliced.length,
      items: sliced.map(({ it }) => ({
        shortId: it.sha256.slice(0, 12),
        sha256: it.sha256,
        format: it.format,
        size: `${it.width}x${it.height}`,
        bytes: it.bytes,
        fileMtime: it.fileMtime || null,
        noteStatus: it.noteStatus,
        userTitle: it.userTitle || "",
        aiTitle: it.aiTitle || "",
        summary: it.summary || "",
        tags: it.tags || [],
        projects: it.projects || [],
        clients: it.clients || [],
        originalNames: it.originalNames || [],
        blobPath: this.absPath(it.blobRelPath),
        notePath: it.noteRelPath ? this.absPath(it.noteRelPath) : null,
      })),
    };
  }

  // Recheck promised paths before a batch response is serialized. Never
  // regenerate a missing output from an input path, which would repeat ingestion.
  refreshOutputs(paths, { deferTouch = false, deleteGen } = {}) {
    try {
      return this.withLock(() => {
        this.assertNoDeletePending();
        if (deleteGen !== undefined && readGenerations(this.root).deleteGen !== deleteGen) {
          return { expired: new Set(paths) };
        }
        const expired = new Set();
        for (const file of paths) {
          try {
            if (!validCache(this, file)) expired.add(file);
          } catch { expired.add(file); }
        }
        if (!deferTouch) this.#touchOutputs(paths, expired, new Date());
        return { expired };
      }, { createRoot: false });
    } catch (err) {
      return { expired: new Set(paths), ...(err?.code === "VAULT_BUSY" ? {} : err?.details) };
    }
  }

  #touchOutputs(paths, expired, now) {
    for (const file of paths) {
      if (expired.has(file)) continue;
      try { fs.utimesSync(this.absPath(file), now, now); }
      catch { expired.add(file); }
    }
  }

  // One entry per physical vault. Only the final delivery check spans locks;
  // acquisition order is independent of RPC order, release runs in reverse.
  static refreshOutputGroups(groups) {
    const held = [];
    // One monotonic wait budget for this entire delivery, not one per vault.
    // After it runs out, mkdir still gets one non-blocking try for free roots.
    const waitUntil = performance.now() + DELIVERY_LOCK_TIMEOUT_MS;
    let refreshedAt;
    const refuse = (group, err) => {
      group.review = { ...(err?.code === "VAULT_BUSY" ? {} : err?.details), expired: new Set(group.paths) };
    };
    try {
      for (const key of [...groups.keys()].sort()) {
        const group = groups.get(key);
        try {
          const release = group.vault.#acquireLock(false, waitUntil);
          held.push({ group, release });
        } catch (err) { refuse(group, err); }
      }
      for (const { group } of held) {
        try { group.review = group.vault.refreshOutputs(group.paths, { deferTouch: true, deleteGen: group.deleteGen }); }
        catch (err) { refuse(group, err); }
      }
      // Hashing even a single large batch may exceed the full grace window.
      const now = new Date();
      refreshedAt = now.getTime();
      for (const { group } of held) {
        try { group.vault.#touchOutputs(group.paths, group.review.expired, now); }
        catch (err) { refuse(group, err); }
      }
    } finally {
      for (const { group, release } of held.reverse()) {
        try { release(); }
        catch (err) { Object.assign(group.review, lockFailure(err)); }
      }
    }
    // A peer can evict an early release while later unlocks are still in
    // progress. Do not advertise paths outside a provable grace window.
    const age = Date.now() - refreshedAt;
    if (!(age >= 0 && age < CROP_GRACE_MS)) {
      for (const { group } of held) group.review.expired = new Set(group.paths);
    }
  }

  clearCache(request) {
    return clearCache(this, request);
  }

  readCropUsage(nowMs = Date.now()) {
    let cropsBytes = 0;
    const cropSlots = { used: 0, limit: this.maxCrops, protected: 0, graceMs: CROP_GRACE_MS };
    try {
      for (const { stat, managed } of cropFiles(this)) {
        cropsBytes += stat.size;
        if (!managed) continue;
        cropSlots.used++;
        if (nowMs - stat.mtimeMs < CROP_GRACE_MS) cropSlots.protected++;
      }
      return { cropsBytes, cropSlots };
    } catch {
      return { cropsBytes: null, cropSlots: null };
    }
  }

  // Speculation has no recovery or pruning authority. This check is also
  // repeated after acquiring the config and vault locks, in that order.
  canPrewarm({ requireSlot = true, bytes = 0 } = {}) {
    this.checkLayout();
    if ((!this._lockDepth && checkNode(this.lockPath, "dir")) || this.pendingFiles().length ||
        checkNode(this.directory(path.join(this.uploadsDir, ".upload.lock")), "dir")) return false;
    const uploads = uploadStats(this);
    if (uploads.activeUploads || uploads.invalidUploads || uploads.unreadableUploads) return false;
    // A read-only hit needs no free slot. Cold publication always checks capacity.
    if (!requireSlot) return true;
    const { maxCrops, maxCropBytes } = this;
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > maxCropBytes) return false;
    let count = 0, totalBytes = bytes;
    for (const { fp, stat, managed } of cropFiles(this)) {
      if (!managed) continue;
      totalBytes += cropEntryBytes(fp, stat);
      if (++count >= maxCrops || totalBytes > maxCropBytes) return false;
    }
    return true;
  }

  publishCold({ name, width, height }, png, digest, stillCurrent, cropGen) {
    if (!MANAGED_CROP_RE.test(name) || this.lockTimeoutMs !== 0) return { published: false };
    return this.withLock(() => {
      if (!this.canPrewarm({ requireSlot: false }) || !stillCurrent()) return { published: false };
      const output = path.join(this.cropsDir, name);
      if (validCache(this, output, width, height)) return { published: false };
      if (!this.canPrewarm({ bytes: png.length + 64 })) return { published: false, reason: "CACHE_BUSY" };
      if (checkNode(output)?.nlink > 1 || checkNode(output + ".sha256")?.nlink > 1) return { published: false };
      this.directory(this.cropsDir, true);
      const published = saveCacheBytes(this, output, png, { cropGen, digest, mtime: new Date(Date.now() - 60_000) });
      return { published };
    }, { createRoot: false });
  }

  // Reserve space for all planned paths before publishing. The same lock covers the
  // caller's generation step. Leave a short read window for other completed batches.
  pruneCrops(protectedPaths = new Set(), { touch = true, pendingBytes = 0, replacingPaths = [] } = {}) {
    return this.withLock(() => {
      const { maxCrops, maxCropBytes } = this;
      const planned = new Set([...protectedPaths].map(p => physicalKey(path.resolve(p))));
      const replacing = new Set([...replacingPaths].map(p => physicalKey(path.resolve(p))));
      if (planned.size > maxCrops) {
        throw Object.assign(new Error(`Batch exceeds cache capacity (maxCrops=${maxCrops})`), {
          details: { code: "CACHE_BUSY" },
        });
      }
      const now = new Date();
      const evictable = [], digests = [];
      const removeOrphanDigest = digest => retryTransient(() => {
        // Recheck both names on every retry. Even a disguised directory
        // occupies the PNG name, and shared sidecars are never ours to unlink.
        if (fs.lstatSync(digest.slice(0, -7), { throwIfNoEntry: false })) return;
        const stat = fs.lstatSync(digest, { bigint: true, throwIfNoEntry: false });
        if (stat?.isFile() && stat.nlink === 1n) fs.unlinkSync(digest);
      });
      let count = planned.size;
      let totalBytes = Number.isSafeInteger(pendingBytes) && pendingBytes >= 0 ? pendingBytes : 0;
      let evictableBytes = 0, protectedOtherBytes = 0;
      for (const { fp, name, stat, managed } of cropFiles(this)) {
        try {
          if (name.endsWith(".sha256") && MANAGED_CROP_RE.test(name.slice(0, -7))) {
            digests.push(fp);
            continue;
          }
          if (!managed) continue;
          const key = physicalKey(fp);
          const size = cropEntryBytes(fp, stat);
          if (planned.has(key)) {
            if (!replacing.has(key)) totalBytes += size;
            if (touch) fs.utimesSync(fp, now, now);
            continue;
          }
          totalBytes += size;
          const { mtimeMs } = stat;
          count++;
          if (now.getTime() - mtimeMs >= CROP_GRACE_MS) {
            evictable.push({ fp, mtimeMs, size });
            evictableBytes += size;
          } else protectedOtherBytes += size;
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
      }
      // No unlink (even of orphans) until both budgets are feasible. Only
      // the foreground batch itself may exceed an unusually small byte cap.
      if (count - evictable.length > maxCrops ||
          (totalBytes - evictableBytes > maxCropBytes && protectedOtherBytes > 0)) {
        throw Object.assign(new Error("Crop cache busy: recent results protected for 5s; retry later"), {
          details: { code: "CACHE_BUSY", retryAfterMs: CROP_GRACE_MS },
        });
      }
      for (const digest of digests) {
        try { removeOrphanDigest(digest); }
        catch (err) { if (err.code !== "ENOENT") throw err; }
      }
      if (count <= maxCrops && totalBytes <= maxCropBytes) return 0;
      evictable.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let removed = 0;
      for (const { fp, size } of evictable) {
        if (count <= maxCrops && totalBytes <= maxCropBytes) break;
        try {
          const digest = this.absPath(fp + ".sha256");
          retryTransient(() => fs.unlinkSync(fp));
          removed++;
          removeOrphanDigest(digest);
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
        count--;
        totalBytes -= size;
      }
      return removed;
    });
  }

  // Ancillary data is neither an input to audit() nor a reason to repair the
  // index. Report problems independently, even with a pending CAS intent.
  #diagnoseOptional(warnings) {
    try { diagnoseLogs(this, warnings); }
    catch { warnings.push("logs: unsafe or unreadable log files"); }
    try {
      const { expiredUploads, invalidUploads } = uploadStats(this);
      if (checkNode(this.directory(path.join(this.uploadsDir, ".upload.lock")), "dir")) {
        warnings.push(".uploads: upload lock present");
      }
      if (expiredUploads) warnings.push(".uploads: " + expiredUploads + " expired sessions");
      if (invalidUploads) warnings.push(".uploads: " + invalidUploads + " invalid sessions");
    } catch { warnings.push(".uploads: unsafe or unreadable upload sessions"); }
    try {
      const dir = this.directory(this.thumbsDir);
      if (!checkNode(dir, "dir")) return;
      const names = new Set(fs.readdirSync(dir));
      for (const name of names) {
        if (name === ".cache.lock") {
          this.directory(path.join(dir, name));
          warnings.push("thumbs: cache lock present");
          continue;
        }
        if (name.endsWith(".sha256") && THUMB_RE.test(name.slice(0, -7)) && names.has(name.slice(0, -7))) continue;
        const file = this.absPath(path.join(dir, name));
        const stat = checkNode(file);
        if (!THUMB_RE.test(name) || stat?.nlink !== 1 || stat.size > 524288 ||
            checkNode(this.absPath(file + ".sha256"))?.nlink !== 1 || !validCache(this, file)) {
          warnings.push("thumbs: unexpected entry or invalid cache pair");
          break;
        }
      }
    } catch { warnings.push("thumbs: unsafe or unreadable cache"); }
  }

  verify() {
    return this.verifyReadOnly();
  }

  // Neither CLI nor App verification writes even a temporary lock. In
  // particular a crashed delete may still have its offline writer lock.
  verifyReadOnly() {
    const result = {
      vaultDir: this.root, warnings: [], temporaryFiles: [], checkedBlobs: 0, checkedNotes: 0, totalBytes: 0,
    };
    try {
      if (!checkNode(this.root, "dir")) {
        return { ...result, ok: false, code: "VAULT_NOT_FOUND", errors: [`Vault does not exist: ${this.root}`] };
      }
      // Aliases are not an index projection. Corrupt contents only affect
      // display names, but unsafe or unreadable nodes must fail the audit.
      try {
        const aliases = readAliases(this.root);
        if (aliases.invalid) result.warnings.push(aliases.code);
      } catch (err) {
        const code = err.code === "UNSAFE_VAULT_ENTRY" ? err.code : "ALIASES_UNREADABLE";
        return { ...result, ok: false, code, errors: [code] };
      }
      try {
        const history = readConversationHistory(this.root);
        if (history.invalid) result.warnings.push(history.code);
      } catch (err) {
        const code = err.code === "UNSAFE_VAULT_ENTRY" ? err.code : "HISTORY_UNREADABLE";
        return { ...result, ok: false, code, errors: [code] };
      }
      try {
        readGenerations(this.root);
      } catch (err) {
        const code = err.code === "UNSAFE_VAULT_ENTRY" || err.code === "GENERATIONS_INVALID"
          ? err.code : "GENERATIONS_UNREADABLE";
        return { ...result, ok: false, code, errors: [code] };
      }
      this.#diagnoseOptional(result.warnings);
      const onTemp = (file, bytes) => {
        result.temporaryFiles.push({ path: file, bytes });
        result.warnings.push(`Temporary file left in vault: ${file} (${bytes} bytes)`);
      };
      const inventory = this.#inventory(onTemp);
      const pending = this.pendingFiles(onTemp);
      let index;
      for (const file of pending) {
        try {
          const intent = this.readIntent(file);
          let label = intent.kind;
          if (intent.kind === "delete") {
            result.code ??= "DELETE_PENDING";
            index ??= deleteFileId(this, this.indexPath) && this.readIndexMap();
            const { state } = this.#deleteRecoveryState(file, intent, index);
            label += " " + state;
          }
          inventory.errors.push(`Pending ${label}: ${file}`);
        } catch (err) {
          if (err.code === "DELETE_RECOVERY_REQUIRED" || err.code === "UNSAFE_VAULT_ENTRY") result.code = err.code;
          inventory.errors.push(`Pending error: ${err.message}`);
        }
      }
      if (pending.length && !index) return { ...result, ok: false, errors: inventory.errors };
      try {
        index ??= this.loadIndexRaw();
      } catch (err) {
        // A missing or broken projection must not hide the required offline
        // repair. Retain its diagnostic and audit only the physical pairs.
        if (err.code || !Array.from(inventory.entries.values()).some(entry => entry.nlink !== 1n)) throw err;
        inventory.errors.push(err.message);
      }
      const { errors, checkedBlobs, checkedNotes, totalBytes, linkIssues, repairPlan } =
        this.audit(index ?? emptyIndex(), !index, inventory);
      const diagnostic = linkDiagnostic(linkIssues, repairPlan);
      if (diagnostic && !pending.length) {
        const { message, ...details } = diagnostic;
        Object.assign(result, details);
        errors.push(message);
      }
      return { ...result, checkedBlobs, checkedNotes, totalBytes, errors, ok: !errors.length };
    } catch (err) {
      if (err instanceof InvalidVaultEntryError) result.code = "UNSAFE_VAULT_ENTRY";
      return { ...result, ...err.details, errors: [err.message], ok: false };
    }
  }
}
