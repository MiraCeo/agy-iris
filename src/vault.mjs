/**
 * Immutable content-addressed image vault (blobs/, notes/*.json, crops/, index.json).
 * - Cross-process exclusive file lock covering complete read-modify-write cycles
 * - notes/<aa>/<sha256>.json is the authoritative metadata source; index.json is a rebuildable projection
 * - Non-overwriting CAS blob publication (hardlink + EEXIST + SHA-256 verification)
 * - Programmatic protection of userTitle and strict in-bounds region validation
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseImageHeader } from "./headers.mjs";

export const DEFAULT_VAULT_DIR = "D:\\agy-iris-vault";
export const INDEX_SCHEMA_VERSION = 1;
export const NOTE_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_CROPS = 120;
export const ANTIGRAVITY_LOSSLESS_MAX_SIDE = 2000;

const SHA256_RE = /^[0-9a-f]{64}$/;
const HEX_PREFIX_RE = /^[0-9a-f]{8,64}$/;
const VALID_LEVELS = new Set(["overview", "verified-1:1"]);
const VALID_NOTE_STATUSES = new Set(["none", "overview", "verified-1:1"]);
const MANAGED_CROP_RE = /^[0-9a-f]{64}_(?:ov|c)_v\d+_[a-zA-Z0-9_]+\.png$/;
const TRANSIENT_FS_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, Math.floor(ms)));
}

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

function renameWithRetry(src, dst, maxRetries = 6) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err) {
      if (attempt >= maxRetries || !TRANSIENT_FS_CODES.has(err?.code)) {
        throw err;
      }
      sleepSync(15 * (attempt + 1));
    }
  }
}

export function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, content);
    renameWithRetry(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      /* best-effort cleanup */
    }
    throw err;
  }
}

/**
 * Publish an immutable CAS blob without ever overwriting an existing destination.
 * Uses same-directory temp file + hardlink (atomic non-overwriting on NTFS/POSIX),
 * falling back to rename only if hardlinks are unsupported on the filesystem.
 * Returns true if the blob already existed (deduplicated) after verifying its SHA-256.
 */
function publishImmutableBlob(absBlob, buf, expectedSha256) {
  const verifyExisting = () => {
    const diskBuf = fs.readFileSync(absBlob);
    const actualSha = sha256Buffer(diskBuf);
    if (actualSha !== expectedSha256) {
      throw new Error(
        `Immutable blob corruption detected for ${expectedSha256}: disk SHA-256=${actualSha}. Run verify.`,
      );
    }
    return true;
  };

  if (fs.existsSync(absBlob)) {
    return verifyExisting();
  }

  const dir = path.dirname(absBlob);
  ensureDir(dir);
  const tmpPath = path.join(
    dir,
    `.${path.basename(absBlob)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, buf);
    try {
      fs.linkSync(tmpPath, absBlob);
      fs.unlinkSync(tmpPath);
      return false;
    } catch (err) {
      if (err?.code === "EEXIST") {
        fs.unlinkSync(tmpPath);
        return verifyExisting();
      }
      // Fallback for filesystems without hardlink support (e.g. exFAT/FAT32)
      if (err?.code === "EXDEV" || err?.code === "ENOTSUP" || err?.code === "EOPNOTSUPP" || err?.code === "EPERM") {
        if (fs.existsSync(absBlob)) {
          fs.unlinkSync(tmpPath);
          return verifyExisting();
        }
        renameWithRetry(tmpPath, absBlob);
        return false;
      }
      throw err;
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      /* best-effort cleanup */
    }
    throw err;
  }
}

function emptyIndex() {
  return {
    schemaVersion: INDEX_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    items: {},
  };
}

function dedupePush(arr, value, maxLen = 0) {
  if (!value || typeof value !== "string") return arr;
  const trimmed = value.trim();
  if (!trimmed) return arr;
  if (!arr.includes(trimmed)) {
    arr.push(trimmed);
    if (maxLen > 0 && arr.length > maxLen) arr.splice(0, arr.length - maxLen);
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

function sanitizeText(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").trim();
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
  const key = `${candidate.client}|${candidate.via}|${candidate.conversationId || ""}|${candidate.path || ""}`;
  const existing = sources.find(
    (s) => `${s.client}|${s.via}|${s.conversationId || ""}|${s.path || ""}` === key,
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
  if (!SHA256_RE.test(String(doc.sha256 || ""))) {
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

  const expectedBlobPrefix = SHA256_RE.test(String(doc.sha256 || ""))
    ? `blobs/${doc.sha256.slice(0, 2)}/${doc.sha256}.`
    : null;
  if (typeof doc.blobRelPath !== "string" || (expectedBlobPrefix && !doc.blobRelPath.startsWith(expectedBlobPrefix))) {
    errors.push(`Invalid note.blobRelPath: ${doc.blobRelPath}`);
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
      if (!isPlainObject(s) || typeof s.client !== "string" || typeof s.via !== "string" || typeof s.recordedAt !== "string") {
        errors.push(`Invalid source record at sources[${i}]`);
      }
    }
  }

  const imgW = Number.isInteger(doc.image?.width) ? doc.image.width : null;
  const imgH = Number.isInteger(doc.image?.height) ? doc.image.height : null;
  if (!Array.isArray(doc.observations)) {
    errors.push("note.observations must be an array");
  } else {
    for (let i = 0; i < doc.observations.length; i++) {
      const o = doc.observations[i];
      if (!isPlainObject(o) || typeof o.id !== "string" || !VALID_LEVELS.has(o.level) || typeof o.text !== "string" || !o.text.trim()) {
        errors.push(`Invalid observation at observations[${i}]`);
        continue;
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

function projectIndexItemFromNote(noteDoc, existingItem = null) {
  const ext = path.extname(noteDoc.blobRelPath).replace(/^\./, "") || noteDoc.image.format;
  const now = new Date().toISOString();
  const firstSourceTs = noteDoc.sources[0]?.recordedAt || now;
  const lastSourceTs = noteDoc.sources[noteDoc.sources.length - 1]?.recordedAt || firstSourceTs;
  return {
    sha256: noteDoc.sha256,
    ext,
    format: noteDoc.image.format,
    mimeType: noteDoc.image.mimeType,
    width: noteDoc.image.width,
    height: noteDoc.image.height,
    bytes: noteDoc.image.bytes,
    bitDepth: noteDoc.image.bitDepth ?? 8,
    exifOrientation: noteDoc.image.exifOrientation ?? 1,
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
    fileMtime: noteDoc.image.fileMtime || existingItem?.fileMtime || null,
    firstSeenAt: existingItem?.firstSeenAt || firstSourceTs,
    lastSeenAt: existingItem?.lastSeenAt || lastSourceTs,
    seenCount: Math.max(Number(existingItem?.seenCount) || 0, noteDoc.sources.length || 1),
  };
}

export class IrisVault {
  /**
   * @param {string} [vaultDir]
   * @param {{ maxCrops?: number, lockTimeoutMs?: number, staleLockMs?: number }} [opts]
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
    this.staleLockMs = Number.isFinite(opts.staleLockMs) ? opts.staleLockMs : 30000;
    this._lockDepth = 0;
  }

  ensureLayout() {
    ensureDir(this.blobsDir);
    ensureDir(this.notesDir);
    ensureDir(this.cropsDir);
  }

  /**
   * Cross-process exclusive vault lock covering read-modify-write transactions.
   * Re-entrant within the same IrisVault instance.
   */
  withLock(fn) {
    if (this._lockDepth > 0) {
      this._lockDepth += 1;
      try {
        return fn();
      } finally {
        this._lockDepth -= 1;
      }
    }

    ensureDir(this.root);
    const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(6).toString("hex")}`;
    const deadline = Date.now() + this.lockTimeoutMs;
    let acquired = false;

    while (!acquired) {
      try {
        const fd = fs.openSync(this.lockPath, "wx");
        try {
          fs.writeFileSync(fd, JSON.stringify({ token, pid: process.pid, createdAt: new Date().toISOString() }));
        } finally {
          fs.closeSync(fd);
        }
        acquired = true;
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;
        // Check stale lock recovery
        try {
          const st = fs.statSync(this.lockPath);
          if (Date.now() - st.mtimeMs > this.staleLockMs) {
            try {
              fs.unlinkSync(this.lockPath);
            } catch {
              /* another waiter may have unlinked it */
            }
            continue;
          }
        } catch {
          /* lock disappeared between open and stat; retry immediately */
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out after ${this.lockTimeoutMs}ms waiting for vault lock: ${this.lockPath}`);
        }
        sleepSync(20);
      }
    }

    this._lockDepth = 1;
    try {
      return fn();
    } finally {
      this._lockDepth = 0;
      try {
        const content = fs.readFileSync(this.lockPath, "utf8");
        if (JSON.parse(content)?.token === token) {
          fs.unlinkSync(this.lockPath);
        }
      } catch {
        /* lock already cleaned or replaced */
      }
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
    if (!fs.existsSync(absInput)) {
      throw new Error(`File not found: ${absInput}`);
    }
    const stat = fs.statSync(absInput);
    if (!stat.isFile()) {
      throw new Error(`Path is not a regular file: ${absInput}`);
    }
    const buf = fs.readFileSync(absInput);
    const header = parseImageHeader(buf);
    const sha256 = sha256Buffer(buf);
    return { absInput, stat, buf, header, sha256 };
  }

  /**
   * Ingest a local image file into the immutable CAS store (idempotent by SHA-256).
   * Always hydrates from authoritative notes/<aa>/<sha256>.json when present on disk.
   */
  ingestFile(filePath, meta = {}) {
    const { absInput, stat, buf, header, sha256 } = this.probeLocalFile(filePath);
    const allowOverwriteUserTitle = Boolean(meta.allowOverwriteUserTitle);

    return this.withLock(() => {
      const now = new Date().toISOString();
      const fileMtime = stat.mtime.toISOString();
      const client = normalizeClient(meta.client);
      const via = normalizeVia(meta.via);
      const conversationId = normalizeConversationId(meta.conversationId);
      const baseName = path.basename(absInput);

      this.ensureLayout();
      const relBlob = this.blobRelPath(sha256, header.ext);
      const absBlob = this.absPath(relBlob);
      const relNote = this.noteRelPath(sha256);
      const absNote = this.absPath(relNote);

      const index = this.loadIndex();
      const existingIndexItem = index.items[sha256] || null;
      const noteExistsOnDisk = fs.existsSync(absNote);

      // Guard: if index claims this SHA exists, its note MUST exist on disk (do not silently wipe observations!)
      if (existingIndexItem && !noteExistsOnDisk) {
        throw new Error(
          `Note file missing on disk for already-indexed image ${sha256.slice(0, 12)}: ${absNote}. Refusing to recreate blank note; run verify.`,
        );
      }

      const deduplicated = publishImmutableBlob(absBlob, buf, sha256);

      // Hydrate from authoritative noteDoc if it exists (even if index lagged behind after an interrupted write)
      const noteDoc = this.loadNoteDoc(sha256, {
        allowCreate: !existingIndexItem,
        template: {
          schemaVersion: NOTE_SCHEMA_VERSION,
          sha256,
          blobRelPath: relBlob,
          image: {
            format: header.format,
            mimeType: header.mimeType,
            width: header.width,
            height: header.height,
            bytes: buf.length,
            bitDepth: header.bitDepth,
            exifOrientation: header.exifOrientation,
            fileMtime,
          },
          userTitle: "",
          aiTitle: "",
          summary: "",
          tags: [],
          projects: [],
          clients: [],
          originalNames: [],
          sources: [],
          observations: [],
        },
      });

      // Enforce userTitle protection: never overwrite existing non-empty userTitle unless explicitly permitted
      if (typeof meta.userTitle === "string") {
        const nextTitle = meta.userTitle.trim().slice(0, 160);
        if (noteDoc.userTitle && noteDoc.userTitle !== nextTitle && !allowOverwriteUserTitle) {
          throw new Error(
            `Refusing to overwrite existing userTitle "${noteDoc.userTitle}" without explicit user permission`,
          );
        }
        if (nextTitle || allowOverwriteUserTitle) {
          noteDoc.userTitle = nextTitle;
        }
      }

      if (!noteDoc.image.fileMtime) noteDoc.image.fileMtime = fileMtime;
      dedupePush(noteDoc.originalNames, baseName);
      dedupePush(noteDoc.clients, client);
      if (meta.project) dedupePush(noteDoc.projects, meta.project);
      if (Array.isArray(meta.tags)) {
        for (const tag of meta.tags) dedupePush(noteDoc.tags, tag);
      }
      addSourceRecord(noteDoc.sources, {
        client,
        via,
        conversationId,
        path: absInput,
        recordedAt: now,
      });

      // Write authoritative note first, then update index projection
      this.saveNoteDoc(noteDoc);
      const projected = projectIndexItemFromNote(noteDoc, existingIndexItem);
      projected.lastSeenAt = now;
      projected.seenCount = existingIndexItem ? (Number(existingIndexItem.seenCount) || 1) + 1 : 1;
      index.items[sha256] = projected;
      this.saveIndex(index);

      return this.buildInspectResult(projected, {
        deduplicated,
        sourcesCount: noteDoc.sources.length,
      });
    });
  }

  /**
   * Resolve a reference: full sha256, unique >=8-char hex prefix, or local file path.
   */
  resolveRef(ref, opts = {}) {
    if (!ref || typeof ref !== "string") {
      throw new Error("Image reference (sha256, prefix, or file path) is required");
    }
    const trimmed = ref.trim();
    const lower = trimmed.toLowerCase();
    const index = this.loadIndex();

    if (SHA256_RE.test(lower) && index.items[lower]) {
      return index.items[lower];
    }
    if (HEX_PREFIX_RE.test(lower)) {
      const matches = Object.keys(index.items).filter((k) => k.startsWith(lower));
      if (matches.length === 1) return index.items[matches[0]];
      if (matches.length > 1) {
        throw new Error(`Ambiguous sha256 prefix "${trimmed}" matches ${matches.length} items`);
      }
    }

    const resolvedPath = path.resolve(trimmed);
    if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
      if (opts.autoIngest !== false) {
        const res = this.ingestFile(resolvedPath, {
          project: opts.project,
          client: opts.client,
          via: opts.via,
          conversationId: opts.conversationId,
        });
        return this.loadIndex().items[res.sha256];
      }
      const sha = sha256Buffer(fs.readFileSync(resolvedPath));
      if (index.items[sha]) return index.items[sha];
    }

    throw new Error(`Image reference not found in vault and not an existing file: ${ref}`);
  }

  /**
   * Pure read-only probe of a ref's dimensions (from index or file header) without mutating disk.
   */
  probeRefDimensions(ref) {
    const trimmed = String(ref || "").trim();
    const lower = trimmed.toLowerCase();
    const index = this.loadIndex();
    if (SHA256_RE.test(lower) && index.items[lower]) {
      return { width: index.items[lower].width, height: index.items[lower].height };
    }
    if (HEX_PREFIX_RE.test(lower)) {
      const matches = Object.keys(index.items).filter((k) => k.startsWith(lower));
      if (matches.length === 1) {
        return { width: index.items[matches[0]].width, height: index.items[matches[0]].height };
      }
      if (matches.length > 1) {
        throw new Error(`Ambiguous sha256 prefix "${trimmed}" matches ${matches.length} items`);
      }
    }
    const probed = this.probeLocalFile(trimmed);
    return { width: probed.header.width, height: probed.header.height };
  }

  buildInspectResult(item, extra = {}) {
    const absBlob = this.absPath(item.blobRelPath);
    const absNote = this.absPath(item.noteRelPath);
    const maxSide = Math.max(item.width, item.height);
    const fitsLossless = maxSide <= ANTIGRAVITY_LOSSLESS_MAX_SIDE;
    const is16BitPng = item.format === "png" && item.bitDepth === 16;
    const pixelOpsSupported = (item.format === "png" && !is16BitPng) || item.format === "jpeg";
    const exifOrientation = item.exifOrientation ?? 1;

    let recommendation;
    if (item.noteStatus === "verified-1:1" && fs.existsSync(absNote)) {
      recommendation = `Verified 1:1 note exists. Read "${absNote}" via read_file before loading pixels; crop original only for unrecorded regions.`;
    } else if (fitsLossless) {
      recommendation = `Image is ${item.width}x${item.height} (<= ${ANTIGRAVITY_LOSSLESS_MAX_SIDE}px). Call read_file directly on "${absBlob}" for bit-for-bit lossless viewing, then record findings via iris_note.`;
    } else if (pixelOpsSupported) {
      recommendation = `Image is ${item.width}x${item.height} (> ${ANTIGRAVITY_LOSSLESS_MAX_SIDE}px). Call iris_overview first to get a ruler-annotated integer-scaled PNG, then iris_crop specific regions at 1:1 native pixels.`;
    } else if (is16BitPng) {
      recommendation = `Image is 16-bit PNG (${item.width}x${item.height}). Pure-JS 8-bit cropping is disabled to avoid silent bit-depth loss; inspect blob directly.`;
    } else {
      recommendation = `Image is ${item.width}x${item.height} (${item.format}). Pure-JS crop/overview only supports 8-bit PNG/JPEG in v0.1; do NOT call iris_overview/iris_crop or record verified-1:1 notes from host-downscaled views.`;
    }

    const res = {
      sha256: item.sha256,
      shortId: item.sha256.slice(0, 12),
      format: item.format,
      mimeType: item.mimeType,
      width: item.width,
      height: item.height,
      bytes: item.bytes,
      bitDepth: item.bitDepth ?? 8,
      exifOrientation,
      fileMtime: item.fileMtime || null,
      fitsLosslessReadFile: fitsLossless,
      pixelOpsSupported,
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
      recommendation,
    };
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

  /**
   * Update metadata fields on notes/<aa>/<sha256>.json & index.json under vault lock.
   * Programmatically blocks overwriting an existing userTitle unless allowOverwriteUserTitle=true.
   */
  updateMeta(ref, meta = {}) {
    const allowOverwriteUserTitle = Boolean(meta.allowOverwriteUserTitle);

    return this.withLock(() => {
      const item = this.resolveRef(ref, {
        autoIngest: true,
        project: meta.project,
        client: meta.client,
        conversationId: meta.conversationId,
      });
      const index = this.loadIndex();
      const rec = index.items[item.sha256];
      const noteDoc = this.loadNoteDoc(item.sha256, { allowCreate: false });
      const now = new Date().toISOString();

      if (typeof meta.userTitle === "string") {
        const nextTitle = meta.userTitle.trim().slice(0, 160);
        if (!allowOverwriteUserTitle) {
          throw new Error("Modifying userTitle is restricted to explicit user/CLI actions (AI must use aiTitle)");
        }
        noteDoc.userTitle = nextTitle;
      }
      if (typeof meta.aiTitle === "string" && meta.aiTitle.trim()) {
        noteDoc.aiTitle = meta.aiTitle.trim().slice(0, 160);
      }
      if (typeof meta.summary === "string" && meta.summary.trim()) {
        noteDoc.summary = meta.summary.trim().slice(0, 240);
      }
      if (meta.project) dedupePush(noteDoc.projects, meta.project);
      if (meta.client) dedupePush(noteDoc.clients, normalizeClient(meta.client));
      if (Array.isArray(meta.tags)) {
        for (const tag of meta.tags) dedupePush(noteDoc.tags, tag);
      }

      const { absNote } = this.saveNoteDoc(noteDoc);
      const projected = projectIndexItemFromNote(noteDoc, rec);
      projected.lastSeenAt = now;
      index.items[item.sha256] = projected;
      this.saveIndex(index);

      return {
        sha256: projected.sha256,
        shortId: projected.sha256.slice(0, 12),
        notePath: absNote,
        noteStatus: projected.noteStatus,
        userTitle: projected.userTitle,
        aiTitle: projected.aiTitle,
        summary: projected.summary,
        tags: projected.tags,
        projects: projected.projects,
        clients: projected.clients,
      };
    });
  }

  /**
   * Append a structured, precision-tagged observation to notes/<aa>/<sha256>.json.
   * Validates ALL parameters and image bounds BEFORE mutating disk or ingesting.
   */
  appendNote(ref, entry) {
    if (!entry || !VALID_LEVELS.has(entry.level)) {
      throw new Error('Note level must be "overview" or "verified-1:1"');
    }
    const body = sanitizeText(entry.content);
    if (!body) {
      throw new Error("Note content must not be empty");
    }
    const allowOverwriteUserTitle = Boolean(entry.allowOverwriteUserTitle);
    if (typeof entry.userTitle === "string" && !allowOverwriteUserTitle) {
      throw new Error("Modifying userTitle is restricted to explicit user/CLI actions (AI must use aiTitle)");
    }

    // Validate bounds BEFORE acquiring lock or auto-ingesting (P1-11: zero side effects on invalid input!)
    const dims = this.probeRefDimensions(ref);
    const maxSide = Math.max(dims.width, dims.height);

    let normalizedRegion = "full";
    if (entry.region !== undefined && entry.region !== null) {
      const valid = validateRegion(entry.region, dims.width, dims.height);
      if (valid === null) {
        throw new Error(
          `Invalid or out-of-bounds region for ${dims.width}x${dims.height} image; ` +
            `expected integer { x, y, w, h } with 0 <= x, 0 <= y, w > 0, h > 0, x+w <= ${dims.width}, y+h <= ${dims.height}, or "full".`,
        );
      }
      normalizedRegion = valid;
    } else if (entry.level === "verified-1:1" && maxSide > ANTIGRAVITY_LOSSLESS_MAX_SIDE) {
      throw new Error(
        `Image is ${dims.width}x${dims.height} (> ${ANTIGRAVITY_LOSSLESS_MAX_SIDE}px). ` +
          `To prevent hallucination caching, "verified-1:1" notes require an explicit pixel region { x, y, w, h } ` +
          `(or pass full=true / region="full" only after reading complete 1:1 tiles). Use level="overview" for coarse views.`,
      );
    }

    return this.withLock(() => {
      const item = this.resolveRef(ref, {
        autoIngest: true,
        project: entry.project,
        client: entry.client,
        conversationId: entry.conversationId,
      });
      const index = this.loadIndex();
      const rec = index.items[item.sha256];
      const noteDoc = this.loadNoteDoc(item.sha256, { allowCreate: false });
      const now = new Date().toISOString();
      const client = normalizeClient(entry.client);
      const conversationId = normalizeConversationId(entry.conversationId);
      const model = typeof entry.model === "string" && entry.model.trim() ? entry.model.trim() : null;

      // Generate monotonically increasing unique observation ID even if older ones were edited
      let maxIdNum = noteDoc.observations.length;
      for (const existingObs of noteDoc.observations) {
        const m = /^obs_(\d+)$/.exec(String(existingObs.id || ""));
        if (m) maxIdNum = Math.max(maxIdNum, Number(m[1]));
      }
      const obsId = `obs_${maxIdNum + 1}`;
      noteDoc.observations.push({
        id: obsId,
        recordedAt: now,
        level: entry.level,
        region: normalizedRegion,
        client,
        model,
        conversationId,
        text: body,
      });

      if (typeof entry.userTitle === "string" && allowOverwriteUserTitle) {
        noteDoc.userTitle = entry.userTitle.trim().slice(0, 160);
      }
      if (typeof entry.aiTitle === "string" && entry.aiTitle.trim()) {
        noteDoc.aiTitle = entry.aiTitle.trim().slice(0, 160);
      }
      if (typeof entry.summary === "string" && entry.summary.trim()) {
        noteDoc.summary = entry.summary.trim().slice(0, 240);
      }
      if (entry.project) dedupePush(noteDoc.projects, entry.project);
      dedupePush(noteDoc.clients, client);
      if (Array.isArray(entry.tags)) {
        for (const tag of entry.tags) dedupePush(noteDoc.tags, tag);
      }

      const { absNote } = this.saveNoteDoc(noteDoc);
      const projected = projectIndexItemFromNote(noteDoc, rec);
      projected.lastSeenAt = now;
      index.items[item.sha256] = projected;
      this.saveIndex(index);

      return {
        sha256: projected.sha256,
        shortId: projected.sha256.slice(0, 12),
        observationId: obsId,
        notePath: absNote,
        noteStatus: projected.noteStatus,
        levelRecorded: entry.level,
        region: normalizedRegion,
        userTitle: projected.userTitle,
        aiTitle: projected.aiTitle,
        summary: projected.summary,
        tags: projected.tags,
        clients: projected.clients,
      };
    });
  }

  /**
   * Rebuild index.json authoritatively from notes/<aa>/<sha256>.json + blobs/<aa>/<sha256>.<ext>.
   * Recovers cleanly from deleted or interrupted index.json without losing any note metadata.
   */
  rebuildIndex() {
    return this.withLock(() => {
      this.ensureLayout();
      const rebuilt = emptyIndex();
      const errors = [];
      const recoveredNotes = [];
      const orphanBlobs = [];

      const blobBySha = new Map();
      if (fs.existsSync(this.blobsDir)) {
        const walkBlobs = (dir) => {
          for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            if (ent.name.startsWith(".")) continue;
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) {
              walkBlobs(full);
            } else if (ent.isFile()) {
              const m = /^([0-9a-f]{64})\.([a-z0-9]+)$/.exec(ent.name);
              if (!m) {
                errors.push(`Unexpected filename in blobs/: ${full}`);
                continue;
              }
              const sha = m[1];
              const raw = fs.readFileSync(full);
              const actualSha = sha256Buffer(raw);
              if (actualSha !== sha) {
                errors.push(`SHA-256 mismatch while rebuilding blob ${full}: actual=${actualSha}`);
                continue;
              }
              const hdr = parseImageHeader(raw);
              blobBySha.set(sha, { full, rel: toPosixRel(path.relative(this.root, full)), raw, hdr });
            }
          }
        };
        walkBlobs(this.blobsDir);
      }

      const seenShas = new Set();
      if (fs.existsSync(this.notesDir)) {
        const walkNotes = (dir) => {
          for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            if (ent.name.startsWith(".")) continue;
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) {
              walkNotes(full);
            } else if (ent.isFile()) {
              const m = /^([0-9a-f]{64})\.json$/.exec(ent.name);
              if (!m) {
                errors.push(`Unexpected filename in notes/: ${full}`);
                continue;
              }
              const sha = m[1];
              let doc;
              try {
                doc = JSON.parse(fs.readFileSync(full, "utf8"));
              } catch (err) {
                errors.push(`Unparseable note JSON ${full}: ${err.message}`);
                continue;
              }
              const noteErrs = validateNoteDocument(doc, sha);
              if (noteErrs.length > 0) {
                errors.push(`Invalid note JSON ${full}: ${noteErrs.join("; ")}`);
                continue;
              }
              if (!blobBySha.has(sha)) {
                errors.push(`Note ${full} references missing blob for ${sha}`);
                continue;
              }
              rebuilt.items[sha] = projectIndexItemFromNote(doc, null);
              seenShas.add(sha);
              recoveredNotes.push(sha);
            }
          }
        };
        walkNotes(this.notesDir);
      }

      for (const [sha, binfo] of blobBySha.entries()) {
        if (!seenShas.has(sha)) {
          orphanBlobs.push(binfo.rel);
        }
      }

      if (errors.length > 0) {
        throw new Error(`rebuild-index aborted with ${errors.length} error(s): ${errors.join(" | ")}`);
      }

      this.saveIndex(rebuilt);
      return {
        ok: true,
        vaultDir: this.root,
        indexPath: this.indexPath,
        rebuiltItems: recoveredNotes.length,
        orphanBlobs,
      };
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

  /**
   * LRU prune of managed agy-iris derived files in crops/ only.
   * Never deletes user files not matching MANAGED_CROP_RE, and never deletes files in protectedPaths.
   */
  pruneCrops(protectedPaths = new Set()) {
    if (!fs.existsSync(this.cropsDir)) return 0;
    const protectedResolved = new Set([...protectedPaths].map((p) => path.resolve(p)));
    const entries = fs
      .readdirSync(this.cropsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && MANAGED_CROP_RE.test(e.name))
      .map((e) => {
        const fp = path.resolve(this.cropsDir, e.name);
        return { fp, mtimeMs: fs.statSync(fp).mtimeMs, protected: protectedResolved.has(fp) };
      });
    if (entries.length <= this.maxCrops) return 0;

    const evictable = entries.filter((e) => !e.protected).sort((a, b) => a.mtimeMs - b.mtimeMs);
    const needed = entries.length - this.maxCrops;
    const toRemove = evictable.slice(0, needed);
    let removed = 0;
    for (const { fp } of toRemove) {
      try {
        fs.unlinkSync(fp);
        removed += 1;
      } catch {
        /* ignore concurrent unlink */
      }
    }
    return removed;
  }

  /**
   * Strict offline integrity verification:
   * - Validates index.json structure & every item's canonical paths and fields
   * - Validates every blob's SHA-256, length, and header dimensions
   * - Validates every notes/<aa>/<sha256>.json schema, observation regions, and exact mirror match with index.json
   * - Detects orphan blobs and orphan notes
   */
  verify() {
    const errors = [];
    const warnings = [];
    let index;
    try {
      index = this.loadIndex();
    } catch (err) {
      return {
        ok: false,
        vaultDir: this.root,
        checkedBlobs: 0,
        checkedNotes: 0,
        totalBytes: 0,
        errors: [err.message],
        warnings,
      };
    }

    const trackedBlobs = new Set();
    const trackedNotes = new Set();
    let checkedBlobs = 0;
    let checkedNotes = 0;
    let totalBytes = 0;

    for (const [sha256, item] of Object.entries(index.items)) {
      const idxErrs = validateIndexItem(sha256, item);
      if (idxErrs.length > 0) {
        errors.push(...idxErrs);
        continue;
      }
      const absBlob = this.absPath(item.blobRelPath);
      trackedBlobs.add(absBlob);
      if (!fs.existsSync(absBlob)) {
        errors.push(`Missing blob for ${sha256.slice(0, 12)}: ${absBlob}`);
        continue;
      }
      const raw = fs.readFileSync(absBlob);
      const actualSha = sha256Buffer(raw);
      if (actualSha !== sha256) {
        errors.push(`SHA-256 MISMATCH for ${absBlob}: expected=${sha256}, actual=${actualSha}`);
        continue;
      }
      if (raw.length !== item.bytes) {
        errors.push(`Byte length mismatch for ${sha256.slice(0, 12)}: index=${item.bytes}, disk=${raw.length}`);
      }
      try {
        const hdr = parseImageHeader(raw);
        if (hdr.width !== item.width || hdr.height !== item.height) {
          errors.push(
            `Dimension mismatch for ${sha256.slice(0, 12)}: index=${item.width}x${item.height}, header=${hdr.width}x${hdr.height}`,
          );
        }
      } catch (err) {
        errors.push(`Header parse failure for ${sha256.slice(0, 12)}: ${err.message}`);
      }

      const absNote = this.absPath(item.noteRelPath);
      trackedNotes.add(absNote);
      if (!fs.existsSync(absNote)) {
        errors.push(`Missing note JSON for ${sha256.slice(0, 12)}: ${absNote}`);
      } else {
        try {
          const doc = JSON.parse(fs.readFileSync(absNote, "utf8"));
          const noteErrs = validateNoteDocument(doc, sha256);
          if (noteErrs.length > 0) {
            errors.push(`Invalid note JSON for ${sha256.slice(0, 12)}: ${noteErrs.join("; ")}`);
          } else {
            const expectedStatus = computeNoteStatus(doc.observations);
            if (expectedStatus !== item.noteStatus) {
              errors.push(
                `Note status drift for ${sha256.slice(0, 12)}: index=${item.noteStatus}, observations=${expectedStatus}`,
              );
            }
            if (doc.userTitle !== item.userTitle || doc.aiTitle !== item.aiTitle || doc.summary !== item.summary) {
              errors.push(`Title/summary drift between index.json and note JSON for ${sha256.slice(0, 12)}`);
            }
            if (
              !arraysEqual(doc.tags, item.tags) ||
              !arraysEqual(doc.projects, item.projects) ||
              !arraysEqual(doc.clients, item.clients) ||
              !arraysEqual(doc.originalNames, item.originalNames)
            ) {
              errors.push(`Metadata array drift between index.json and note JSON for ${sha256.slice(0, 12)}`);
            }
            if (doc.image.width !== item.width || doc.image.height !== item.height || doc.image.bytes !== item.bytes) {
              errors.push(`Image metadata drift between index.json and note JSON for ${sha256.slice(0, 12)}`);
            }
            checkedNotes += 1;
          }
        } catch (err) {
          errors.push(`Unparseable note JSON for ${sha256.slice(0, 12)}: ${err.message}`);
        }
      }

      checkedBlobs += 1;
      totalBytes += raw.length;
    }

    const scanOrphans = (rootDir, tracked, kind) => {
      if (!fs.existsSync(rootDir)) return;
      const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            walk(full);
          } else if (ent.isFile() && !ent.name.startsWith(".")) {
            if (!tracked.has(path.resolve(full))) {
              warnings.push(`Orphan ${kind} not in index.json: ${full}`);
            }
          }
        }
      };
      walk(rootDir);
    };

    scanOrphans(this.blobsDir, trackedBlobs, "blob");
    scanOrphans(this.notesDir, trackedNotes, "note");

    return {
      ok: errors.length === 0,
      vaultDir: this.root,
      checkedBlobs,
      checkedNotes,
      totalBytes,
      errors,
      warnings,
    };
  }
}
