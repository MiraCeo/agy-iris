/**
 * Immutable content-addressed image vault (blobs/, notes/*.json, crops/, index.json).
 * - Exclusive lock directory covering complete synchronous read-modify-write cycles
 * - notes/<aa>/<sha256>.json is the authoritative metadata source; index.json is a rebuildable projection
 * - Non-overwriting CAS blob publication (hardlink + EEXIST + SHA-256 verification)
 * - Programmatic protection of userTitle and strict in-bounds region validation
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MIME_BY_FORMAT, parseImageHeader, pixelOpsSupported } from "./headers.mjs";
import { generateOverview, planOverviewScale } from "./imaging.mjs";
import {
  ANTIGRAVITY_LOSSLESS_MAX_SIDE, InvalidParamsError, TRANSIENT_FS_CODES,
  atomicWriteFile, retryTransient, sleepSync,
} from "./shared.mjs";

export { ANTIGRAVITY_LOSSLESS_MAX_SIDE, InvalidParamsError, atomicWriteFile };

export const DEFAULT_VAULT_DIR = "D:\\agy-iris-vault";
export const INDEX_SCHEMA_VERSION = 1;
export const NOTE_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_CROPS = 120;

const SHA256_RE = /^[0-9a-f]{64}$/;
const HEX_PREFIX_RE = /^[0-9a-f]{8,64}$/;
const VALID_LEVELS = new Set(["overview", "verified-1:1"]);
const VALID_NOTE_STATUSES = new Set(["none", "overview", "verified-1:1"]);
const MANAGED_CROP_RE = /^[0-9a-f]{64}_(?:ov|c)_v\d+_[a-zA-Z0-9_]+\.png$/;
const CROP_GRACE_MS = 5000;

export function resolveVaultDir(explicitDir) {
  const dir = explicitDir || process.env.AGY_IRIS_VAULT || DEFAULT_VAULT_DIR;
  return path.resolve(dir);
}

export function resolveMaxCrops(explicitMax) {
  const raw = explicitMax ?? process.env.AGY_IRIS_MAX_CROPS;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 1) return Math.floor(n);
  return DEFAULT_MAX_CROPS;
}

export function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

// Hash one file at a time. The parser can seek to individual JPEG/RIFF segments.
function readBlobInfo(filePath, expectedSha, needHeader = true) {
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

// No overwrite-capable fallback. A hard link is the commit point; cleanup is not publication.
function publishImmutableBlob(absBlob, buf, expectedSha256, verifyStaged) {
  const verifyExisting = () => {
    readBlobInfo(absBlob, expectedSha256, false);
    return true;
  };
  if (fs.existsSync(absBlob)) return verifyExisting();
  const dir = path.dirname(absBlob);
  ensureDir(dir);
  const tmpPath = path.join(dir, `.${expectedSha256}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmpPath, buf, { flag: "wx" });
    // Verify the staged inode, not the final name: a failed read-back must
    // leave only the disposable temp file for the finally block.
    if (verifyStaged) readBlobInfo(tmpPath, expectedSha256);
    try {
      fs.linkSync(tmpPath, absBlob);
    } catch (err) {
      if (err.code === "EEXIST") return verifyExisting();
      throw new Error(`Cannot publish immutable blob by hard link (${err.code}): ${err.message}`, { cause: err });
    }
    return false;
  } finally {
    try {
      retryTransient(() => fs.unlinkSync(tmpPath));
    } catch {
      // A leftover hidden temporary link is safer than changing the published file.
    }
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
  const prefix = text.trim().slice(0, 2 * maxPoints).toWellFormed();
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
    (s.conversationId ?? null) === candidate.conversationId && (s.path ?? null) === candidate.path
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

function prepareObservations(entry, { width, height }) {
  const batch = Object.hasOwn(entry, "observations");
  if (batch && OBSERVATION_FIELDS.some(key => Object.hasOwn(entry, key))) {
    throw new InvalidParamsError("observations and flat observation fields are mutually exclusive");
  }
  const rows = batch ? entry.observations : [entry];
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 32) {
    throw new InvalidParamsError("observations must contain 1..32 items");
  }
  const large = Math.max(width, height) > ANTIGRAVITY_LOSSLESS_MAX_SIDE;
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
    if (explicit === undefined && row.level === "verified-1:1" && large) {
      fail("Large verified-1:1 notes require an explicit pixel region or full=true after reading all tiles");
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

function noteReceipt({ item, notePath, pending, indexUpdated }) {
  const { sha256, noteStatus, userTitle, aiTitle, summary, tags, clients } = item;
  return {
    shortId: sha256.slice(0, 12), sha256, appended: pending.length,
    firstId: pending[0]?.id ?? null, lastId: pending.at(-1)?.id ?? null,
    noteStatus, noteCommitted: true, indexUpdated,
    ...(!indexUpdated && { recovery: "rebuild-index" }),
    userTitle, aiTitle, summary, tags, clients, notePath,
  };
}

function hasAnyFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return false;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isFile()) return true;
    if (ent.isDirectory() && hasAnyFilesRecursive(full)) return true;
  }
  return false;
}

function isStringArray(v) {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

export function validateNoteDocument(doc, expectedSha256 = null) {
  const errors = [];
  if (!isPlainObject(doc)) {
    return ["Note document is not a JSON object"];
  }
  if (doc.schemaVersion !== NOTE_SCHEMA_VERSION) {
    errors.push(`Invalid note schemaVersion: ${doc.schemaVersion}`);
  }
  if (typeof doc.sha256 !== "string" || !SHA256_RE.test(doc.sha256)) {
    errors.push(`Invalid note sha256: ${doc.sha256}`);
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
  if (!spec || spec.mimeType !== doc.image?.mimeType ||
      doc.blobRelPath !== `blobs/${String(doc.sha256).slice(0, 2)}/${doc.sha256}.${spec.ext}`) {
    errors.push("Invalid note format, mimeType or blobRelPath");
  }
  if (!validStats(doc, true) || (doc.image?.fileMtime != null && !validDate(doc.image.fileMtime))) {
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
          || (s.conversationId != null && typeof s.conversationId !== "string")) {
        errors.push(`Invalid source record at sources[${i}]`);
      }
    }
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

function validStats(obj, legacy = false) {
  return ((legacy && obj.seenCount === undefined) || (Number.isSafeInteger(obj.seenCount) && obj.seenCount > 0)) &&
    ["firstSeenAt", "lastSeenAt"].every(k => (legacy && obj[k] === undefined) || validDate(obj[k]));
}

export function validateIndexItem(sha256, item) {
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
  if (!format || format.ext !== item.ext || format.mimeType !== item.mimeType || !validStats(item) ||
      (item.fileMtime != null && !validDate(item.fileMtime)) ||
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
function bindImage(doc, image, previous = null) {
  for (const key of ["format", "mimeType", "width", "height", "bytes", "bitDepth", "exifOrientation"]) {
    if (doc.image[key] === undefined && (key === "bitDepth" || key === "exifOrientation")) {
      doc.image[key] = image[key];
    }
    if (doc.image[key] !== image[key]) throw new Error(`Image ${key} mismatch for ${doc.sha256}`);
  }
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
  if (!item.pixelOpsSupported) return "No local pixel operations. Use blobPath for orientation only, not verbatim text.";
  if (item.overviewLayout === "fold") {
    const reading = item.bandsOmitted
      ? "Page limit exceeded."
      : `Use iris_overview(layout:"pages") for sequential ${item.pagesPixelExact ? "1:1" : "scaled"} reading.`;
    return `Read overviewPath for navigation (absolute original ticks). ${reading} Use iris_crop for exact details.`;
  }
  const first = item.overviewPath ? "Read overviewPath" : "Use iris_overview";
  if (item.isLongStrip) {
    return `${first} for navigation. Use iris_overview(layout:"pages") for sequential reading or iris_crop for exact details.`;
  }
  return `${first}. Stop if legible; crop 1:1 only for unclear text or fine detail.`;
}

// An unrelated writer can run between items. Renew only this batch's successful
// previews, and never advertise a path that disappeared during that gap.
function refreshPreviews(vault, previews) {
  const fail = (sha, err) => previews.set(sha, { overviewError: shorten(err.message, 240) });
  try {
    vault.withLock(() => {
      const now = new Date();
      for (const [sha, preview] of previews) {
        if (!preview.overviewPath) continue;
        try {
          fs.utimesSync(preview.overviewPath, now, now);
        } catch (err) {
          fail(sha, err);
        }
      }
    });
  } catch (err) {
    for (const [sha, preview] of previews) if (preview.overviewPath) fail(sha, err);
  }
}

export class IrisVault {
  /**
   * @param {string} [vaultDir]
   * @param {{ maxCrops?: number, lockTimeoutMs?: number }} [opts]
   */
  constructor(vaultDir, opts = {}) {
    this.root = resolveVaultDir(vaultDir);
    this.blobsDir = path.join(this.root, "blobs");
    this.notesDir = path.join(this.root, "notes");
    this.cropsDir = path.join(this.root, "crops");
    this.indexPath = path.join(this.root, "index.json");
    this.lockPath = path.join(this.root, ".vault.lock");
    this.maxCrops = resolveMaxCrops(opts.maxCrops);
    this.lockTimeoutMs = Number.isFinite(opts.lockTimeoutMs) ? opts.lockTimeoutMs : 10000;
    this._lockDepth = 0;
  }

  ensureLayout() {
    ensureDir(this.blobsDir);
    ensureDir(this.notesDir);
    ensureDir(this.cropsDir);
  }

  // Synchronous, reentrant per instance. Never steal based on time, PID or a stale stat.
  // A crashed owner's directory must be removed offline with all writers stopped.
  withLock(fn) {
    if (this._lockDepth) return fn();
    ensureDir(this.root);
    const owner = path.join(this.lockPath, `${process.pid}-${crypto.randomUUID()}`);
    const deadline = performance.now() + this.lockTimeoutMs;
    for (;;) {
      try {
        fs.mkdirSync(this.lockPath);
        break;
      } catch (err) {
        if (err.code !== "EEXIST" && !TRANSIENT_FS_CODES.has(err.code)) throw err;
        const remaining = deadline - performance.now();
        if (remaining > 0) sleepSync(Math.min(20, remaining));
        if (performance.now() >= deadline) {
          throw new Error(`Timed out waiting for ${this.lockPath}; never remove a live lock. Stop all writers before manual recovery.`);
        }
      }
    }

    try {
      fs.mkdirSync(owner);
    } catch (err) {
      try { fs.rmdirSync(this.lockPath); } catch { /* leave nonempty locks alone */ }
      throw err;
    }
    this._lockDepth = 1;
    try {
      return fn();
    } finally {
      this._lockDepth = 0;
      // Remove our own token by name, not by read-then-unlink. Never recursively remove a lock.
      retryTransient(() => fs.rmdirSync(owner));
      retryTransient(() => fs.rmdirSync(this.lockPath));
    }
  }

  loadIndex() {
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
    for (const [sha, item] of Object.entries(index.items)) {
      const errors = validateIndexItem(sha, item);
      if (errors.length) throw new Error(`Corrupt index.json: ${errors.join("; ")}. Run rebuild-index.`);
    }
    return index;
  }

  // Recovery consults the old key set even when individual projections are wrong.
  readIndexMap() {
    const raw = fs.readFileSync(this.indexPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed) || parsed.schemaVersion !== INDEX_SCHEMA_VERSION || !isPlainObject(parsed.items)) {
      throw new Error(`Unsupported or corrupt index.json at ${this.indexPath} (expected object items map)`);
    }
    return parsed;
  }

  saveIndex(index) {
    this.ensureLayout();
    index.schemaVersion = INDEX_SCHEMA_VERSION;
    index.updatedAt = new Date().toISOString();
    atomicWriteFile(this.indexPath, JSON.stringify(index, null, 2) + "\n");
  }

  blobRelPath(sha256, ext) {
    return toPosixRel(path.join("blobs", sha256.slice(0, 2), `${sha256}.${ext}`));
  }

  noteRelPath(sha256) {
    return toPosixRel(path.join("notes", sha256.slice(0, 2), `${sha256}.json`));
  }

  absPath(relPath) {
    const resolved = path.resolve(this.root, relPath);
    const rel = path.relative(this.root, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Path escapes vault root: ${relPath}`);
    }
    return resolved;
  }

  /**
   * Load authoritative notes/<aa>/<sha256>.json.
   * Throws if missing unless allowCreate=true (for brand-new SHA ingestion only).
   */
  loadNoteDoc(sha256, { allowCreate = false, template = null } = {}) {
    const relNote = this.noteRelPath(sha256);
    const absNote = this.absPath(relNote);
    if (fs.existsSync(absNote)) {
      const parsed = JSON.parse(fs.readFileSync(absNote, "utf8"));
      const errs = validateNoteDocument(parsed, sha256);
      if (errs.length > 0) {
        throw new Error(`Corrupt note document ${absNote}: ${errs.join("; ")}`);
      }
      return parsed;
    }
    if (!allowCreate || !template) {
      throw new Error(`Missing authoritative note document for ${sha256.slice(0, 12)}: ${absNote}. Run verify.`);
    }
    return template;
  }

  saveNoteDoc(noteDoc) {
    const errs = validateNoteDocument(noteDoc, noteDoc.sha256);
    if (errs.length > 0) {
      throw new Error(`Refusing to write invalid note document: ${errs.join("; ")}`);
    }
    const relNote = this.noteRelPath(noteDoc.sha256);
    const absNote = this.absPath(relNote);
    atomicWriteFile(absNote, JSON.stringify(noteDoc, null, 2) + "\n");
    return { relNote, absNote };
  }

  /**
   * Read local image file and parse header WITHOUT mutating the vault.
   */
  probeLocalFile(filePath) {
    if (!filePath || typeof filePath !== "string") {
      throw new Error("Image file path is required");
    }
    const absInput = path.resolve(filePath);
    const fd = fs.openSync(absInput, "r");
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new Error(`Path is not a regular file: ${absInput}`);
      const buf = fs.readFileSync(fd);
      const header = parseImageHeader(buf);
      return { absInput, stat, buf, header, sha256: sha256Buffer(buf) };
    } finally {
      fs.closeSync(fd);
    }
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
    const item = this.findRef(index, ref);
    if (item) {
      if (item.bitDepth === undefined || item.exifOrientation === undefined) {
        const actual = readBlobInfo(this.absPath(item.blobRelPath), item.sha256);
        return { ...item, ...actual };
      }
      return item;
    }
    const snapshot = this.probeLocalFile(ref.trim());
    if (opts.autoIngest === false) {
      const existing = index.items[snapshot.sha256];
      if (!existing) throw new Error(`Image reference not found in vault: ${ref}`);
      return existing;
    }
    return this.edit(ref, opts, { snapshot }).item;
  }

  // Keep the projected item until rendering finishes. Each edit and each cache
  // operation takes its own lock; no lock spans this batch.
  inspect(paths, meta = {}) {
    if (!Array.isArray(paths) || !paths.length || paths.some(p => typeof p !== "string" || !p.trim())) {
      throw new InvalidParamsError("Expected non-empty image paths or SHA references");
    }
    if (meta.overview !== undefined && typeof meta.overview !== "boolean") {
      throw new InvalidParamsError("overview must be a boolean");
    }
    if (meta.overview && paths.length > 3) {
      throw new InvalidParamsError("overview=true accepts at most 3 items");
    }
    const previews = new Map();
    const protectedPaths = new Set();
    const auto = meta.overview === undefined && paths.length === 1;
    const items = paths.map(ref => {
      try {
        const bySha = HEX_PREFIX_RE.test(ref.trim().toLowerCase());
        const { item, deduplicated, sourcesCount } = this.inspectRecord(ref, meta, bySha);
        const result = this.buildInspectResult(item, { deduplicated, sourcesCount });
        const eligible = auto && !result.fitsLosslessReadFile && result.noteStatus !== "verified-1:1";
        if (!result.pixelOpsSupported || !(meta.overview || eligible)) return result;

        if (!previews.has(item.sha256)) {
          try {
            const ov = generateOverview(this, item, { layout: "auto", protectedPaths });
            protectedPaths.add(ov.outputPath);
            const preview = {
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
            previews.set(item.sha256, { overviewError: shorten(err.message, 240) });
          }
        }
        return result;
      } catch (err) {
        return { input: shorten(ref, 240), error: shorten(err.message, 240) };
      }
    });
    if (paths.length > 1 && protectedPaths.size) refreshPreviews(this, previews);
    for (const item of items) {
      const preview = previews.get(item.sha256);
      if (!preview) continue;
      Object.assign(item, preview);
      item.recommendation = recommend(item);
      if (preview.overviewPath) preview.overviewCached = true; // later references reuse this result
    }
    return items;
  }

  inspectRecord(ref, meta, bySha) {
    if (!bySha) {
      const snapshot = this.probeLocalFile(ref);
      return this.edit(ref, meta, { snapshot });
    }
    if (!meta.project && !meta.tags?.length && meta.userTitle === undefined && !normalizeConversationId(meta.conversationId)) {
      return { item: this.resolveRef(ref, { autoIngest: false }), deduplicated: true };
    }
    return this.edit(ref, meta, { bySha: true });
  }

  ingestFile(filePath, meta = {}) {
    const { item, deduplicated, sourcesCount } = this.inspectRecord(filePath, meta, false);
    return this.buildInspectResult(item, { deduplicated, sourcesCount });
  }

  inspectRef(ref, meta = {}) {
    const { item, sourcesCount } = this.inspectRecord(ref, meta, true);
    return this.buildInspectResult(item, { deduplicated: true, sourcesCount });
  }

  // A path is read once. Validate against the exact bytes that will be published;
  // a metadata change or observation is part of that same write, not a second ingest.
  edit(ref, meta, { snapshot = null, bySha = false, noteAction = null } = {}) {
    // Layout and quota depend only on this immutable snapshot. Reject them
    // before even creating a lock directory in a fresh vault.
    if (snapshot) meta.beforeIngest?.({
      ...snapshot.header, sha256: snapshot.sha256, bytes: snapshot.buf.length,
      fileMtime: snapshot.stat.mtime.toISOString(),
    });
    return this.withLock(() => {
      const index = this.loadIndex();
      const match = snapshot ? null : this.findRef(index, ref);
      if (!snapshot && !match) {
        if (bySha) throw new Error(`Unknown sha256 reference: ${ref}`);
        snapshot = this.probeLocalFile(ref.trim());
      }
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
        image = { ...header, bytes: snapshot.buf.length, fileMtime: snapshot.stat.mtime.toISOString() };
        template = {
          schemaVersion: NOTE_SCHEMA_VERSION, sha256: sha, blobRelPath: this.blobRelPath(sha, ext),
          image, userTitle: "", aiTitle: "", summary: "", tags: [], projects: [], clients: [],
          originalNames: [], sources: [], observations: [], firstSeenAt: now, lastSeenAt: now, seenCount: 1,
        };
      } else {
        image = previous;
      }
      const note = this.loadNoteDoc(sha, { allowCreate: !previous, template });
      const blobPath = this.absPath(note.blobRelPath);
      const pending = noteAction === "append" ? prepareObservations(meta, note.image) : [];
      const verified = pending.some(row => row.level === "verified-1:1");
      if (!snapshot && (verified || image.bitDepth === undefined || image.exifOrientation === undefined ||
          note.image.bitDepth === undefined || note.image.exifOrientation === undefined)) {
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
      if (typeof meta.aiTitle === "string" && meta.aiTitle.trim()) note.aiTitle = shorten(meta.aiTitle, 160);
      if (typeof meta.summary === "string" && meta.summary.trim()) note.summary = shorten(meta.summary, 240);
      dedupePush(note.projects, meta.project);
      if (Array.isArray(meta.tags)) for (const tag of meta.tags) dedupePush(note.tags, tag);
      if (snapshot || meta.client || pending.length || bySha) dedupePush(note.clients, client);
      if (snapshot) {
        dedupePush(note.originalNames, path.basename(snapshot.absInput));
        note.image.fileMtime ??= image.fileMtime;
      }
      if (snapshot || (bySha && conversationId)) {
        addSourceRecord(note.sources, {
          client, conversationId, via: normalizeVia(meta.via || (snapshot ? "local-path" : "sha-ref")),
          path: snapshot?.absInput ?? null, recordedAt: now,
        });
        if (note !== template) note.seenCount++;
      }
      note.lastSeenAt = now;
      const errors = validateNoteDocument(note, sha);
      if (errors.length) throw new Error(`Invalid note: ${errors.join("; ")}`);
      const item = projectIndexItemFromNote(note);
      const deduplicated = snapshot ? publishImmutableBlob(blobPath, snapshot.buf, sha, verified) : true;
      this.saveNoteDoc(note);
      index.items[sha] = item;
      let indexUpdated = true;
      try {
        this.saveIndex(index);
      } catch (err) {
        if (!noteAction) {
          throw new Error(`Note already saved; run rebuild-index instead of repeating the write: ${err.message}`, { cause: err });
        }
        indexUpdated = false;
      }
      return { item, notePath, pending, indexUpdated, deduplicated, sourcesCount: note.sources.length };
    });
  }

  buildInspectResult(item, extra = {}) {
    const absBlob = this.absPath(item.blobRelPath);
    const absNote = this.absPath(item.noteRelPath);
    const maxSide = Math.max(item.width, item.height);
    const fitsLossless = maxSide <= ANTIGRAVITY_LOSSLESS_MAX_SIDE;
    const supported = pixelOpsSupported(item);
    const exifOrientation = item.exifOrientation ?? 1;

    const plan = planOverviewScale(item.width, item.height);
    const isLongStrip = !fitsLossless && maxSide >= 3 * Math.min(item.width, item.height) &&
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
      fitsLosslessReadFile: fitsLossless,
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
    const item = this.resolveRef(ref, { autoIngest: false });
    const noteDoc = this.loadNoteDoc(item.sha256, { allowCreate: false });
    const absNote = this.absPath(this.noteRelPath(item.sha256));
    return {
      sha256: item.sha256,
      shortId: item.sha256.slice(0, 12),
      noteStatus: computeNoteStatus(noteDoc.observations),
      notePath: absNote,
      note: noteDoc,
    };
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

  // Both recovery and verification validate physical pairs, including entries not in the index.
  audit(previous, rebuilding) {
    const errors = [];
    const candidate = emptyIndex();
    const migrations = [];
    let checkedBlobs = 0, checkedNotes = 0, totalBytes = 0;
    const collect = (root, pattern) => {
      const files = new Map();
      const walk = dir => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
            continue;
          }
          if (entry.name.startsWith(".") && entry.name.endsWith(".tmp")) continue;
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
      return { ok: true, vaultDir: this.root, indexPath: this.indexPath, rebuiltItems: checkedNotes, migratedNotes: migrations.length };
    });
  }

  /**
   * Query global index.json without reading any image blobs.
   */
  queryIndex(filters = {}) {
    const index = this.loadIndex();
    let items = Object.values(index.items);

    if (filters.client) {
      const c = String(filters.client).trim().toLowerCase();
      items = items.filter((it) => (it.clients || []).some((x) => x.toLowerCase() === c));
    }
    if (filters.project) {
      const p = String(filters.project).toLowerCase();
      items = items.filter((it) => (it.projects || []).some((x) => x.toLowerCase().includes(p)));
    }
    if (filters.tag) {
      const t = String(filters.tag).toLowerCase();
      items = items.filter((it) => (it.tags || []).some((x) => x.toLowerCase() === t));
    }
    if (filters.noteStatus) {
      items = items.filter((it) => it.noteStatus === filters.noteStatus);
    }
    if (filters.conversationId) {
      const cid = String(filters.conversationId).trim().toLowerCase();
      items = items.filter((it) => {
        try {
          const doc = this.loadNoteDoc(it.sha256, { allowCreate: false });
          return (
            doc.sources.some((s) => (s.conversationId || "").toLowerCase() === cid) ||
            doc.observations.some((o) => (o.conversationId || "").toLowerCase() === cid)
          );
        } catch {
          return false;
        }
      });
    }
    if (filters.query) {
      const q = String(filters.query).toLowerCase();
      items = items.filter(
        (it) =>
          it.sha256.includes(q) ||
          (it.userTitle || "").toLowerCase().includes(q) ||
          (it.aiTitle || "").toLowerCase().includes(q) ||
          (it.summary || "").toLowerCase().includes(q) ||
          (it.originalNames || []).some((n) => n.toLowerCase().includes(q)) ||
          (it.projects || []).some((p) => p.toLowerCase().includes(q)) ||
          (it.tags || []).some((t) => t.toLowerCase().includes(q)),
      );
    }

    const sortField = filters.sortBy === "fileMtime" ? "fileMtime" : "lastSeenAt";
    items.sort((a, b) => String(b[sortField] || "").localeCompare(String(a[sortField] || "")));

    const totalMatched = items.length;
    const limit = Math.min(Math.max(Number(filters.limit) || 30, 1), 100);
    const sliced = items.slice(0, limit);

    const allItems = Object.values(index.items);
    const totalBytes = allItems.reduce((acc, it) => acc + (it.bytes || 0), 0);
    const byStatus = { none: 0, overview: 0, "verified-1:1": 0 };
    const byClient = {};
    for (const it of allItems) {
      byStatus[it.noteStatus] = (byStatus[it.noteStatus] || 0) + 1;
      for (const c of it.clients || []) {
        byClient[c] = (byClient[c] || 0) + 1;
      }
    }

    return {
      vaultDir: this.root,
      indexPath: this.indexPath,
      totalItems: allItems.length,
      totalBlobBytes: totalBytes,
      byNoteStatus: byStatus,
      byClient,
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

  // Reserve space for all planned paths before publishing. The same lock covers the
  // caller's generation step. Leave a short read window for other completed batches.
  pruneCrops(protectedPaths = new Set()) {
    return this.withLock(() => {
      const planned = new Set([...protectedPaths].map(p => path.resolve(p)));
      if (planned.size > this.maxCrops) throw new Error(`Batch exceeds cache capacity (maxCrops=${this.maxCrops})`);
      if (!fs.existsSync(this.cropsDir)) return 0;
      const now = new Date();
      const evictable = [];
      let count = planned.size;
      for (const ent of fs.readdirSync(this.cropsDir, { withFileTypes: true })) {
        if (!ent.isFile() || !MANAGED_CROP_RE.test(ent.name)) continue;
        const fp = path.join(this.cropsDir, ent.name);
        try {
          if (planned.has(fp)) {
            fs.utimesSync(fp, now, now);
            continue;
          }
          const { mtimeMs } = fs.statSync(fp);
          count++;
          if (now.getTime() - mtimeMs >= CROP_GRACE_MS) evictable.push({ fp, mtimeMs });
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
      }
      const needed = count - this.maxCrops;
      if (needed <= 0) return 0;
      if (needed > evictable.length) throw new Error("Crop cache busy: recent results protected for 5s; retry later");
      evictable.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let removed = 0;
      for (const { fp } of evictable.slice(0, needed)) {
        try {
          fs.unlinkSync(fp);
          removed++;
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
      }
      return removed;
    });
  }

  verify() {
    const result = { vaultDir: this.root, warnings: [], checkedBlobs: 0, checkedNotes: 0, totalBytes: 0 };
    try {
      return this.withLock(() => {
        const { errors, checkedBlobs, checkedNotes, totalBytes } = this.audit(this.loadIndex(), false);
        return { ...result, checkedBlobs, checkedNotes, totalBytes, errors, ok: !errors.length };
      });
    } catch (err) {
      return { ...result, errors: [err.message], ok: false };
    }
  }
}
