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
  MIME_BY_FORMAT, needsImageProbe, parseImageHeader, pixelOpsReason, pixelOpsSupported, probeImageFile,
} from "./headers.mjs";
import { fitsDirect, planOverviewScale, prepareOverview, saveCacheBytes, validCache } from "./imaging.mjs";
import { uploadStats } from "./app-upload.mjs";
import { resolveConfig } from "./config.mjs";
import { indexCandidates, indexFilters, inConversation, skippableNoteError, timestamp } from "./index-query.mjs";
import { diagnoseLogs, recordOperation } from "./operation-log.mjs";
import {
  ANTIGRAVITY_LOSSLESS_MAX_SIDE, InvalidParamsError, InvalidVaultEntryError, TRANSIENT_FS_CODES,
  atomicWriteFile, captureOwnedLockId, captureParentId, checkNode, cleanUnicode, dirIdentityState, managedPath,
  physicalKey, physicalRoot, retryTransient, scheduleUnlockRetry, sha256Buffer, sleepSync, syncDirectory,
  verifyOwnedLockDir, writeTemp,
} from "./shared.mjs";

export { ANTIGRAVITY_LOSSLESS_MAX_SIDE, InvalidParamsError, atomicWriteFile, sha256Buffer };

export { DEFAULT_VAULT_DIR } from "./config.mjs";
export const INDEX_SCHEMA_VERSION = 1;
export const NOTE_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_CROPS = 120;

// A local single-SHA commit can advance an in-memory reader from exactly
// one known generation to the next. External writes and rebuilds cannot.
export const indexWrites = new EventEmitter();
export function indexVersion(vault) {
  const s = fs.lstatSync(vault.absPath("index.json"), { bigint: true, throwIfNoEntry: false });
  if (s && !s.isFile()) throw new InvalidVaultEntryError("Unsafe index");
  return s ? [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":") : "missing";
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const UPLOAD_OPERATION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX_PREFIX_RE = /^[0-9a-f]{8,64}$/;
const VALID_LEVELS = new Set(["overview", "verified-1:1"]);
const VALID_NOTE_STATUSES = new Set(["none", "overview", "verified-1:1"]);
// Keep a leading BOM visible to JSON.parse (which rejects it), just as in
// readFileSync(..., "utf8"). Reject malformed UTF-8 instead of replacing it.
const noteDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const MANAGED_CROP_RE = /^[0-9a-f]{64}_(?:ov|c)_v\d+_[a-zA-Z0-9_]+\.png$/;
const CROP_GRACE_MS = 5000;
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

export function resolveVaultDir(explicitDir) {
  // A request-bound vault (also the read-only adoption probe) must never
  // consult mutable preferences again, even after a queue or worker delay.
  return explicitDir ? physicalRoot(explicitDir) : resolveConfig().root;
}

export function resolveMaxCrops(explicitMax) {
  const raw = explicitMax ?? process.env.AGY_IRIS_MAX_CROPS;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 1) return Math.floor(n);
  return DEFAULT_MAX_CROPS;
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
  const { item, pending, sourcesCount, notePath, ...status } = result;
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
    const readAt = (offset, length) => {
      const buf = Buffer.alloc(length);
      if (fs.readSync(fd, buf, 0, length, offset) !== length) throw new Error("Truncated container");
      return buf;
    };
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

function noteReceipt({ item, notePath, pending, indexUpdated, deduplicated, archiveCommitted, sourcesCount, ...status }) {
  const { sha256, noteStatus, userTitle, aiTitle, summary, tags, clients } = item;
  return {
    shortId: sha256.slice(0, 12), sha256, appended: pending.length,
    firstId: pending[0]?.id ?? null, lastId: pending.at(-1)?.id ?? null,
    noteStatus, noteCommitted: true, indexUpdated,
    ...status,
    userTitle, aiTitle, summary, tags, clients, notePath,
  };
}

// A sibling staging writer owns hidden temporary files. It may finish and
// unlink one after readdir(), even while we hold the CAS lock. Don't mask
// missing authorities, links, permission failures or errors from onTemp.
function reportTemp(vault, file, onTemp) {
  let stat;
  try { stat = checkNode(vault.absPath(file)); }
  catch (err) { if (err.code !== "ENOENT") throw err; }
  if (stat) onTemp?.(file, stat.size);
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
        !UPLOAD_OPERATION_RE.test(id) ||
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
  if (item.noteStatus === "verified-1:1" && item.notePath) return "Read notePath first. Load pixels only for uncovered details.";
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
  /**
   * @param {string} [vaultDir]
   * @param {{ maxCrops?: number, lockTimeoutMs?: number }} [opts]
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
    this.maxCrops = resolveMaxCrops(opts.maxCrops);
    this.lockTimeoutMs = Number.isFinite(opts.lockTimeoutMs) ? opts.lockTimeoutMs : 10000;
    this._lockDepth = 0;
  }

  directory(dir, create = false) {
    return managedPath(this.root, dir, { directory: true, create });
  }

  syncDir(dir) {
    syncDirectory(this.directory(dir));
  }

  #writeDocument(file, doc, { exclusive = false, indent } = {}) {
    atomicWriteFile(file, JSON.stringify(doc, null, indent) + "\n", {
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
  #acquireLock(createRoot, waitUntil = Infinity, uploadOperation) {
    this.directory(this.root, createRoot);
    this.directory(this.lockPath);
    // Only an upload can reuse its independent transaction UUID as proof
    // of lock ownership after interruption. Never use an upload credential.
    const token = typeof uploadOperation === "string" && UPLOAD_OPERATION_RE.test(uploadOperation)
      ? uploadOperation : crypto.randomUUID();
    const owner = path.join(this.lockPath, `${process.pid}-${token}`);
    const deadline = Math.min(waitUntil, performance.now() + this.lockTimeoutMs);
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
          if (uploadOperation) {
            throw Object.assign(new Error("VAULT_BUSY"), { code: "VAULT_BUSY", details: { retryable: true } });
          }
          throw new Error(`Timed out waiting for ${this.lockPath}; never remove a live lock. Stop all writers before manual recovery.`);
        }
      }
    }

    let lockId = null, ownerCreated = false, initialParentId = null;
    try {
      initialParentId = captureParentId(this.lockPath, this.lockTimeoutMs !== 0);
      this.directory(this.lockPath);
      fs.mkdirSync(owner);
      ownerCreated = true;
      this.directory(owner);
      lockId = captureOwnedLockId(this.lockPath, owner, initialParentId, this.lockTimeoutMs !== 0);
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
    this._lockDepth = 1;
    return () => {
      this._lockDepth = 0;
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
        retryTransient(remove, 6, this.lockTimeoutMs !== 0);
      } catch (err) {
        if (this.lockTimeoutMs === 0 && TRANSIENT_FS_CODES.has(err?.code)) {
          inAsyncRetry = true;
          const verify = () => verifyOwnedLockDir(this.lockPath, lockId, ownerRemoved);
          err.pendingUnlock = scheduleUnlockRetry(remove, { verify });
          err.lockPath = this.lockPath;
        }
        throw err;
      }
    };
  }

  withLock(fn, { createRoot = true, uploadOperation } = {}) {
    if (this._lockDepth) return fn();
    const release = this.#acquireLock(createRoot, Infinity, uploadOperation);
    this.recoveryEvent = null;
    let result, failure;
    try {
      result = fn();
    } catch (err) {
      failure = err;
    }
    try {
      release();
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
    if (!fs.existsSync(this.pendingDir)) return [];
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

  loadIndex(options) {
    // Fast readers never create a lock or write a projection. Recheck under
    // the writer lock; a live writer may already have finished its intent.
    if (!this.pendingFiles().length) return this.loadIndexRaw(options);
    const recover = () => {
      this.recoverPendingLocked();
      return this.loadIndexRaw(options);
    };
    return this._lockDepth ? recover() : this.withLock(recover);
  }

  readIntent(file) {
    const intent = JSON.parse(fs.readFileSync(this.absPath(file), "utf8"));
    const sha = path.basename(file, ".json");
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

  removeIntent(file) {
    retryTransient(() => fs.unlinkSync(this.absPath(file)));
    this.syncDir(this.pendingDir);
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

  // A reindex record has no replayable payload. A create draft may only
  // complete a missing note for its own verified immutable blob.
  recoverPendingLocked({ rebuilding = false } = {}) {
    if (!this._lockDepth) throw new Error("Pending recovery requires the vault lock");
    const files = this.pendingFiles();
    const recovery = { files, shards: new Set() };
    if (!files.length) return recovery;
    this.recoveryEvent = { started: performance.now(), ok: false };
    const missingIndex = !checkNode(this.absPath("index.json"));
    // A broken *projection* for a reindex intent does not invalidate the
    // authoritative pair. Validate the resulting map, not that stale value.
    const index = missingIndex ? emptyIndex() : this.readIndexMap();
    const additions = [];
    let changed = false;
    for (const file of files) {
      const { kind, sha256: sha, note: draft } = this.readIntent(file);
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
    const index = this.loadIndex();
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
        const bySha = HEX_PREFIX_RE.test(ref.trim().toLowerCase());
        const record = this.inspectRecord(ref, meta, bySha);
        offline = record.lockReleased === false;
        const { item } = record;
        const result = this.buildInspectResult(item, { ...commitStatus(record), sourcesCount: record.sourcesCount });
        items.push(result);
        if (result.indexUpdated === false || result.lockReleased === false || result.pendingRecovery) continue;
        const eligible = auto && !result.fitsReadFileSize && result.noteStatus !== "verified-1:1";
        if (!result.pixelOpsSupported || !(meta.overview || eligible)) continue;

        if (!previews.has(item.sha256)) {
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
              code: "RENDER_FAILED", renderCompleted: false, retryBy: "sha256",
              ...err.details, overviewError: shorten(err.message, 240),
            });
          }
        }
      } catch (err) {
        offline = err.details?.lockReleased === false;
        items.push({ input: shorten(ref, 240), code: err.code || "INSPECT_FAILED", ...err.details, error: shorten(err.message, 240) });
      }
    }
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
      item.recommendation = recommend(item);
      if (preview.overviewPath) preview.overviewCached = true; // later references reuse this result
    }
    return items;
  }

  inspectRecord(ref, meta, bySha) {
    if (!bySha) return this.edit(ref, meta, { forcePath: true });
    if (!meta.project && !meta.tags?.length && meta.userTitle === undefined && !normalizeConversationId(meta.conversationId)) {
      const item = this.resolveRef(ref, { autoIngest: false });
      return { item, deduplicated: true, ...releaseStatus(item) };
    }
    return this.edit(ref, meta, { bySha: true });
  }

  ingestFile(filePath, meta = {}) {
    const record = this.inspectRecord(filePath, meta, false);
    return this.buildInspectResult(record.item, { ...commitStatus(record), sourcesCount: record.sourcesCount });
  }

  inspectRef(ref, meta = {}) {
    const record = this.inspectRecord(ref, meta, true);
    return this.buildInspectResult(record.item, { ...commitStatus(record), sourcesCount: record.sourcesCount });
  }

  edit(ref, meta, { snapshot = null, bySha = false, forcePath = false, noteAction = null } = {}) {
    try {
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
        return this.editLocked(index, match, snapshot, meta, bySha, noteAction);
      }, { uploadOperation: snapshot?.uploadOperation });
    } finally {
      cleanupTemp(snapshot?.stagedPath);
    }
  }

  editLocked(index, match, snapshot, meta, bySha, noteAction) {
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
    if (previous && (snapshot || verified || needsImageProbe(image) || needsImageProbe(note.image))) {
      image = readBlobInfo(blobPath, sha);
    }
    bindImage(note, image, previous);
    if (pending.length) {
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
    if (typeof meta.summary === "string") note.summary = shorten(meta.summary, 240) || note.summary;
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
    return this.commitLocked(index, note, item, pending, previous ? null : snapshot, blobPath, notePath, operationId);
  }

  commitLocked(index, note, item, pending, snapshot, blobPath, notePath, operationId = crypto.randomUUID()) {
    const sha = note.sha256;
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
      let durabilityError;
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
        if (err.directorySyncFailed) durabilityError = err;
      }
      const result = {
        item, notePath, pending, sourcesCount: note.sources.length, deduplicated: !snapshot,
        archiveCommitted: true, noteCommitted: true, indexUpdated: true,
      };
      if (durabilityError) return {
        ...result, indexUpdated: false, recovery: "rebuild-index", pendingRecovery: true, retryable: false,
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
        notePath: absNote,
        ...recovery,
        note: noteDoc,
      };
    } catch (err) {
      if (recovery?.lockReleased === false) err.details = { ...err.details, ...recovery };
      throw err;
    }
  }

  updateMeta(ref, meta = {}) {
    if (meta.userTitle !== undefined && meta.allowOverwriteUserTitle !== true) {
      throw new InvalidParamsError("Modifying userTitle is restricted to explicit user/CLI actions");
    }
    const result = this.edit(ref, meta, { noteAction: "meta" });
    return { ...noteReceipt(result), projects: result.item.projects };
  }

  appendNote(ref, entry) {
    if (!isPlainObject(entry)) throw new InvalidParamsError("Expected note arguments");
    if (entry.userTitle !== undefined && entry.allowOverwriteUserTitle !== true) {
      throw new InvalidParamsError("Modifying userTitle is restricted to explicit user/CLI actions");
    }
    const result = this.edit(ref, entry, { noteAction: "append" });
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
    const collect = (root, pattern) => {
      const files = new Map();
      const walk = dir => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (!entry.isDirectory() && entry.name.startsWith(".") && entry.name.endsWith(".tmp")) {
            reportTemp(this, full, onTemp);
            continue;
          }
          checkNode(full, entry.isDirectory() ? "dir" : "file");
          if (entry.isDirectory()) {
            walk(full);
            continue;
          }
          const match = pattern.exec(entry.name);
          if (!entry.isFile() || !match || files.has(match[1])) {
            errors.push(`Unexpected or duplicate archive file: ${full}`);
            continue;
          }
          files.set(match[1], full);
        }
      };
      if (fs.existsSync(root)) walk(root);
      return files;
    };
    const blobs = collect(this.blobsDir, /^([a-f0-9]{64})\.[a-z0-9]+$/);
    const notes = collect(this.notesDir, /^([a-f0-9]{64})\.json$/);
    return { blobs, notes, errors };
  }

  // Both recovery and verification validate physical pairs, including entries not in the index.
  audit(previous, rebuilding, { blobs, notes, errors } = this.#inventory()) {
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
        const note = this.loadNoteDoc(sha);
        const legacy = note.image.bitDepth === undefined || note.image.exifOrientation === undefined || !validStats(note);
        bindImage(note, image, old);
        const projected = projectIndexItemFromNote(note);
        const issues = validateIndexItem(sha, projected);
        if (issues.length) throw new Error(issues.join("; "));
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
    return { candidate, migrations, errors, checkedBlobs, checkedNotes, totalBytes };
  }

  rebuildIndex() {
    return this.withLock(() => {
      this.checkLayout();
      const pending = this.recoverPendingLocked({ rebuilding: true });
      const previous = fs.existsSync(this.indexPath) ? this.readIndexMap() : emptyIndex();
      const { candidate, migrations, errors, checkedNotes } = this.audit(previous, true);
      if (errors.length) throw new Error(`rebuild-index aborted: ${errors.join(" | ")}`);
      // Nothing is written until every SHA is accounted for. Backfills are idempotent.
      for (const sha of migrations) {
        const note = this.loadNoteDoc(sha);
        const item = candidate.items[sha];
        bindImage(note, item, item);
        this.saveNoteDoc(note);
      }
      this.saveIndex(candidate);
      this.#syncRecovery(pending);
      const result = { ok: true, vaultDir: this.root, indexPath: this.indexPath, rebuiltItems: checkedNotes, migratedNotes: migrations.length };
      try {
        for (const file of pending.files) this.removeIntent(file);
        if (this.recoveryEvent) {
          this.recoveryEvent.ok = true;
          this.recoveryEvent.finished = performance.now();
        }
      } catch (err) {
        return { ...result, indexUpdated: true, pendingRecovery: true, retryable: false, pendingError: shorten(err.message, 240) };
      }
      return result;
    });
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
    let items = indexCandidates(index, query);
    if (query.conversationId) {
      items = items.filter(it => {
        try { return inConversation(this.loadNoteDoc(it.sha256), query.conversationId); }
        catch (err) {
          if (!skippableNoteError(err)) throw err;
          return false;
        }
      });
    }
    const totalMatched = items.length;
    const limit = Math.min(Math.max(Number(requestedLimit) || 30, 1), 100);
    const sliced = items.slice(0, limit);
    return {
      ...this.indexStats(index),
      matched: totalMatched,
      showing: sliced.length,
      items: sliced.map((it) => ({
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
  refreshOutputs(paths, { deferTouch = false } = {}) {
    try {
      return this.withLock(() => {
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
      return { expired: new Set(paths), ...err.details };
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
      group.review = { ...err.details, expired: new Set(group.paths) };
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
        try { group.review = group.vault.refreshOutputs(group.paths, { deferTouch: true }); }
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
  canPrewarm({ requireSlot = true } = {}) {
    this.checkLayout();
    if ((!this._lockDepth && checkNode(this.lockPath, "dir")) || this.pendingFiles().length ||
        checkNode(this.directory(path.join(this.uploadsDir, ".upload.lock")), "dir")) return false;
    const uploads = uploadStats(this);
    if (uploads.activeUploads || uploads.invalidUploads || uploads.unreadableUploads) return false;
    // A read-only hit needs no free slot. Cold publication always checks capacity.
    if (!requireSlot) return true;
    let count = 0;
    for (const { managed } of cropFiles(this)) {
      if (managed && ++count >= this.maxCrops) return false;
    }
    return true;
  }

  publishCold({ name, width, height }, png, digest, stillCurrent) {
    if (!MANAGED_CROP_RE.test(name) || this.lockTimeoutMs !== 0) return { published: false };
    return this.withLock(() => {
      if (!this.canPrewarm({ requireSlot: false }) || !stillCurrent()) return { published: false };
      const output = path.join(this.cropsDir, name);
      if (validCache(this, output, width, height)) return { published: false };
      if (!this.canPrewarm()) return { published: false, reason: "CACHE_BUSY" };
      if (checkNode(output)?.nlink > 1 || checkNode(output + ".sha256")?.nlink > 1) return { published: false };
      this.directory(this.cropsDir, true);
      saveCacheBytes(this, output, png, { digest, mtime: new Date(Date.now() - 60_000) });
      return { published: true };
    }, { createRoot: false });
  }

  // Reserve space for all planned paths before publishing. The same lock covers the
  // caller's generation step. Leave a short read window for other completed batches.
  pruneCrops(protectedPaths = new Set(), { touch = true } = {}) {
    return this.withLock(() => {
      const planned = new Set([...protectedPaths].map(p => path.resolve(p)));
      if (planned.size > this.maxCrops) {
        throw Object.assign(new Error(`Batch exceeds cache capacity (maxCrops=${this.maxCrops})`), {
          details: { code: "CACHE_BUSY" },
        });
      }
      const now = new Date();
      const evictable = [];
      let count = planned.size;
      for (const { fp, name, stat, managed } of cropFiles(this)) {
        if (name.endsWith(".sha256") && MANAGED_CROP_RE.test(name.slice(0, -7))) {
          // Only a missing PNG makes an orphan. A directory with that name
          // occupies no slot and is not permission to remove its companion.
          if (!fs.lstatSync(fp.slice(0, -7), { throwIfNoEntry: false })) fs.rmSync(fp, { force: true });
          continue;
        }
        if (!managed) continue;
        try {
          if (planned.has(fp)) {
            if (touch) fs.utimesSync(fp, now, now);
            continue;
          }
          const { mtimeMs } = stat;
          count++;
          if (now.getTime() - mtimeMs >= CROP_GRACE_MS) evictable.push({ fp, mtimeMs });
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
      }
      const needed = count - this.maxCrops;
      if (needed <= 0) return 0;
      if (needed > evictable.length) {
        throw Object.assign(new Error("Crop cache busy: recent results protected for 5s; retry later"), {
          details: { code: "CACHE_BUSY", retryAfterMs: CROP_GRACE_MS },
        });
      }
      evictable.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let removed = 0;
      for (const { fp } of evictable.slice(0, needed)) {
        try {
          const digest = this.absPath(fp + ".sha256");
          fs.unlinkSync(fp);
          if (checkNode(digest)) fs.unlinkSync(digest);
          removed++;
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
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
        if (/^[0-9a-f]{64}_th_t1_m320\.png\.sha256$/.test(name) && names.has(name.slice(0, -7))) continue;
        const file = this.absPath(path.join(dir, name));
        const stat = checkNode(file);
        if (!/^[0-9a-f]{64}_th_t1_m320\.png$/.test(name) || stat?.nlink !== 1 || stat.size > 524288 ||
            checkNode(this.absPath(file + ".sha256"))?.nlink !== 1 || !validCache(this, file)) {
          warnings.push("thumbs: unexpected entry or invalid cache pair");
          break;
        }
      }
    } catch { warnings.push("thumbs: unsafe or unreadable cache"); }
  }

  verify() {
    return this.#verify(audit => this.withLock(audit, { createRoot: false }));
  }

  // The App checks for concurrent changes around this raw, non-recovering audit.
  verifyReadOnly() {
    return this.#verify(audit => audit());
  }

  #verify(run) {
    const result = {
      vaultDir: this.root, warnings: [], temporaryFiles: [], checkedBlobs: 0, checkedNotes: 0, totalBytes: 0,
    };
    try {
      if (!checkNode(this.root, "dir")) {
        return { ...result, ok: false, code: "VAULT_NOT_FOUND", errors: [`Vault does not exist: ${this.root}`] };
      }
      return run(() => {
        this.#diagnoseOptional(result.warnings);
        const onTemp = (file, bytes) => {
          result.temporaryFiles.push({ path: file, bytes });
          result.warnings.push(`Temporary file left in vault: ${file} (${bytes} bytes)`);
        };
        const inventory = this.#inventory(onTemp);
        const pending = this.pendingFiles(onTemp);
        if (pending.length) {
          const errors = pending.map(file => {
            try { return `Pending ${this.readIntent(file).kind}: ${file}`; }
            catch (err) { return `Pending error: ${err.message}`; }
          });
          return { ...result, ok: false, errors };
        }
        const { errors, checkedBlobs, checkedNotes, totalBytes } = this.audit(this.loadIndexRaw(), false, inventory);
        return { ...result, checkedBlobs, checkedNotes, totalBytes, errors, ok: !errors.length };
      });
    } catch (err) {
      return { ...result, ...err.details, errors: [err.message], ok: false };
    }
  }
}
