// App-only companion. Never copy labels into notes, the search index or logs.
import fs from "node:fs";
import path from "node:path";
import { atomicWriteFile, InvalidParamsError, managedPath, physicalKey, requireVaultLock } from "./shared.mjs";

export const ALIASES_FILE = "conversation-aliases.json";
const maxBytes = 4 * 1024 * 1024, maxEntries = 8192;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const error = (code, details = {}) => Object.assign(new Error(code), { code, details: { code, ...details } });
const revisionOk = n => Number.isSafeInteger(n) && n >= 0;
// Like the catalog, reject blank IDs but never change a nonblank ID's spelling.
const idOk = id => typeof id === "string" && !!id.trim();

export function normalizeAliasLabel(label) {
  // Check before trim so even a trailing newline cannot masquerade as a clear.
  // With /u the surrogate range matches lone halves, not astral code points.
  if (typeof label !== "string" || /[\p{Cc}\p{Bidi_Control}\u2028\u2029\ud800-\udfff]/u.test(label)) {
    throw new InvalidParamsError("Invalid conversation alias label");
  }
  const trimmed = label.trim();
  if (Buffer.byteLength(trimmed) > 320 || Array.from(trimmed).length > 80) {
    throw new InvalidParamsError("Conversation alias label too long");
  }
  return trimmed;
}

const fingerprint = s => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");

function inspect(vaultDir) {
  const root = path.resolve(vaultDir), file = path.join(root, ALIASES_FILE);
  try {
    managedPath(root, file);
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return { file, identity: null };
    if (!stat.isFile() || stat.nlink !== 1n || physicalKey(fs.realpathSync.native(file)) !== physicalKey(file)) {
      throw error("UNSAFE_VAULT_ENTRY");
    }
    return { file, identity: fingerprint(stat), stat };
  } catch (err) {
    if (err.code && !["ELOOP", "ENOTDIR"].includes(err.code)) throw err;
    throw error("UNSAFE_VAULT_ENTRY");
  }
}

// Catalog snapshots can fence external renames without parsing the document.
export function aliasIdentity(vaultDir) {
  return inspect(vaultDir).identity;
}

// JSON.parse silently collapses duplicate keys. In this closed schema every
// row must account for exactly two property separators, plus three at top level.
function fieldCount(text) {
  let quoted = false, count = 0;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ":") count++;
  }
  return count;
}

function invalid(identity) {
  return { ok: false, invalid: true, code: "ALIASES_INVALID", revision: 0, entries: new Map(), identity };
}

function parse(bytes, identity) {
  try {
    const text = decoder.decode(bytes), doc = JSON.parse(text);
    if (doc?.schemaVersion !== 1 || !revisionOk(doc.revision) || !Array.isArray(doc.entries) ||
        doc.entries.length > maxEntries || fieldCount(text) !== 3 + 2 * doc.entries.length) return invalid(identity);
    const entries = new Map();
    for (const row of doc.entries) {
      if (!idOk(row?.conversationId) || entries.has(row.conversationId)) return invalid(identity);
      const label = normalizeAliasLabel(row.label);
      if (!label) return invalid(identity);
      entries.set(row.conversationId, label);
    }
    return { ok: true, exists: true, revision: doc.revision, entries, identity };
  } catch {
    return invalid(identity);
  }
}

export function readAliases(vaultDir) {
  const { file, identity, stat } = inspect(vaultDir);
  if (!stat) return { ok: true, exists: false, revision: 0, entries: new Map(), identity: null };
  if (stat.size > maxBytes) return invalid(identity);
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw error("UNSAFE_VAULT_ENTRY");
    }
    // Bound the read even if the file is extended in place after lstat.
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
    if (err.code === "ELOOP" || err.code === "EISDIR") throw error("UNSAFE_VAULT_ENTRY");
    throw err; // Never mistake a transient OS read failure for missing data.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function setConversationAliasLocked(vaultDir, { conversationId, expectedAliasRevision, label }) {
  const root = path.resolve(vaultDir);
  requireVaultLock(root);
  if (!idOk(conversationId) || !revisionOk(expectedAliasRevision)) throw new InvalidParamsError("Invalid alias parameters");
  label = normalizeAliasLabel(label);
  const current = readAliases(root);
  if (!current.ok) throw error("ALIASES_INVALID");
  const { entries, revision } = current;
  if (expectedAliasRevision !== revision) throw error("ALIAS_CONFLICT", { aliasRevision: revision });
  if ((entries.get(conversationId) ?? "") === label) return { changed: false, aliasRevision: revision, label };
  if (revision === Number.MAX_SAFE_INTEGER) throw error("ALIASES_INVALID");
  if (label) entries.set(conversationId, label);
  else entries.delete(conversationId);
  if (entries.size > maxEntries) throw error("ALIASES_LIMIT");
  const aliasRevision = revision + 1;
  const rows = Array.from(entries, ([conversationId, label]) => ({ conversationId, label }));
  const raw = JSON.stringify({ schemaVersion: 1, revision: aliasRevision, entries: rows }) + "\n";
  if (Buffer.byteLength(raw) > maxBytes) throw error("ALIASES_LIMIT");
  // Editors outside the vault lock must not silently lose a replacement file.
  const { file, identity } = inspect(root);
  if (identity !== current.identity) {
    const latest = readAliases(root);
    if (!latest.ok) throw error("ALIASES_INVALID");
    throw error("ALIAS_CONFLICT", { aliasRevision: latest.revision });
  }
  try {
    atomicWriteFile(file, raw, { durable: true });
  } catch (err) {
    throw error("ALIASES_WRITE_FAILED", err.directorySyncFailed
      ? { aliasCommitted: true, aliasRevision, dirSyncFailed: true, retryable: false } : {});
  }
  return { changed: true, aliasRevision, label };
}
