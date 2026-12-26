// Shared primitives keep image rendering independent of the vault implementation.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const ANTIGRAVITY_LOSSLESS_MAX_SIDE = 2000;
export class InvalidParamsError extends Error {
  name = "InvalidParamsError";
}

// The small schema vocabulary shared by the App router and its action protocols.
// Only descend through declared properties, never through arbitrary input.
export function validateAppParameter(value, schema, field) {
  const invalid = () => { throw new InvalidParamsError("Invalid App parameter: " + field); };
  if (value === null && Array.isArray(schema.type) && schema.type.includes("null")) return;
  if (schema.type === "array") {
    if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems) invalid();
    for (const item of value) validateAppParameter(item, schema.items, field + "[]");
  } else if (schema.type === "boolean") {
    if (typeof value !== "boolean" || (schema.enum && !schema.enum.includes(value))) invalid();
  } else if (schema.type === "integer") {
    if (!Number.isSafeInteger(value) || value < schema.minimum || value > schema.maximum ||
        (schema.enum && !schema.enum.includes(value))) invalid();
  } else if (schema.type === "string") {
    if (typeof value !== "string" || value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity) ||
        (schema.enum && !schema.enum.includes(value)) || (schema.pattern && !new RegExp(schema.pattern).test(value))) invalid();
  } else {
    if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) invalid();
    const keys = Object.keys(value);
    if (keys.length < (schema.minProperties ?? 0)) invalid();
    for (const key of keys) {
      if (!Object.hasOwn(schema.properties ?? {}, key)) invalid();
      validateAppParameter(value[key], schema.properties[key], field + "." + key);
    }
  }
}

// A malformed entry is local to one record, unlike an OS read failure.
export class InvalidVaultEntryError extends Error {}

// With /u a well-formed surrogate pair is one code point and survives.
// Never use toWellFormed() here: it inserts the very character we exclude.
export function cleanUnicode(text) {
  return text.replace(/[\uD800-\uDFFF\uFFFD]/gu, "");
}

// Charge the suffix to the same byte budget and only cut between code points.
export function truncateUtf8Safe(str, maxBytes, suffix = "...") {
  const s = cleanUnicode(String(str ?? ""));
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  suffix = cleanUnicode(suffix);
  const budget = maxBytes - Buffer.byteLength(suffix, "utf8");
  if (budget < 0) return "";
  let bytes = 0;
  let out = "";
  for (const ch of s) {
    bytes += Buffer.byteLength(ch, "utf8");
    if (bytes > budget) break;
    out += ch;
  }
  return out + suffix;
}

export const TRANSIENT_FS_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, Math.floor(ms)));
}

export function retryTransient(op, maxRetries = 6, backoff = true) {
  for (let attempt = 0; ; attempt++) {
    try {
      op();
      return;
    } catch (err) {
      if (attempt >= maxRetries || !TRANSIENT_FS_CODES.has(err?.code)) {
        throw err;
      }
      if (backoff) sleepSync(15 * (attempt + 1));
    }
  }
}

export function dirIdentityState(dir) {
  try {
    const stat = fs.lstatSync(dir, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { state: "changed" };
    return { state: "ok", id: `${stat.dev}:${stat.ino}` };
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return { state: "gone" };
    if (TRANSIENT_FS_CODES.has(err?.code)) return { state: "transient", error: err };
    return { state: "error", error: err };
  }
}

export function dirIdentity(dir) {
  const res = dirIdentityState(dir);
  return res.state === "ok" ? res.id : null;
}

export function captureParentId(dir, backoff = true) {
  let id = null;
  retryTransient(() => {
    const res = dirIdentityState(dir);
    if (res.state === "ok") { id = res.id; return; }
    if (res.state === "transient") throw res.error;
    throw res.error ?? Object.assign(new Error("Lock identity unavailable: " + dir), { code: "LOCK_UNVERIFIED" });
  }, 6, backoff);
  return id;
}

export function captureOwnedLockId(dir, owner, expectedParentId, backoff = true) {
  if (!expectedParentId) {
    throw Object.assign(new Error("Lock parent identity required: " + dir), { code: "LOCK_UNVERIFIED" });
  }
  let id = null;
  const ownerName = path.basename(owner);
  retryTransient(() => {
    const before = dirIdentityState(dir);
    if (before.state === "transient") throw before.error;
    if (before.state !== "ok" || before.id !== expectedParentId) {
      throw before.error ?? Object.assign(new Error("Lock identity unavailable: " + dir), { code: "LOCK_UNVERIFIED" });
    }
    // Require our unique random owner subdir to be the SOLE entry inside dir,
    // bracketed by matching parent-dir inode reads, so two owners can never coexist.
    let entries;
    try { entries = fs.readdirSync(dir); }
    catch (err) {
      if (TRANSIENT_FS_CODES.has(err?.code)) throw err;
      throw Object.assign(new Error("Lock directory unreadable: " + dir), { code: "LOCK_UNVERIFIED", cause: err });
    }
    if (entries.length !== 1 || entries[0] !== ownerName) {
      throw Object.assign(new Error("Lock ownership contested: " + dir), { code: "LOCK_UNVERIFIED" });
    }
    const own = dirIdentityState(owner);
    if (own.state === "transient") throw own.error;
    if (own.state !== "ok") {
      throw own.error ?? Object.assign(new Error("Lock owner missing: " + owner), { code: "LOCK_UNVERIFIED" });
    }
    const after = dirIdentityState(dir);
    if (after.state === "transient") throw after.error;
    if (after.state !== "ok" || after.id !== before.id) {
      throw after.error ?? Object.assign(new Error("Lock identity changed: " + dir), { code: "LOCK_UNVERIFIED" });
    }
    id = before.id;
  }, 6, backoff);
  return id;
}

export function verifyOwnedLockDir(dir, expectedId, requireEmpty = true) {
  if (!expectedId) {
    return { state: "error", error: Object.assign(new Error("Lock identity unavailable"), { code: "LOCK_UNVERIFIED" }) };
  }
  const idState = dirIdentityState(dir);
  if (idState.state === "gone" || idState.state === "changed") return { state: "gone" };
  if (idState.state !== "ok") return idState;
  if (idState.id !== expectedId) return { state: "gone" };
  if (requireEmpty) {
    try {
      // Same-inode lock dir containing unexpected files is contaminated, NEVER gone.
      if (fs.readdirSync(dir).length) {
        return { state: "error", error: Object.assign(new Error("Lock directory not empty: " + dir), { code: "ENOTEMPTY" }) };
      }
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return { state: "gone" };
      if (TRANSIENT_FS_CODES.has(err?.code)) return { state: "transient", error: err };
      return { state: "error", error: err };
    }
  }
  return { state: "ok" };
}

export function scheduleUnlockRetry(op, { maxRetries = 8, baseMs = 15, verify } = {}) {
  return new Promise(resolve => {
    let attempt = 0;
    const step = () => {
      attempt++;
      try {
        const check = verify ? verify() : { state: "ok" };
        if (check.state === "gone") return resolve({ released: true, verifiedGone: true });
        if (check.state === "transient") {
          if (attempt >= maxRetries) return resolve({ released: false, error: check.error });
          setTimeout(step, baseMs * attempt);
          return;
        }
        if (check.state !== "ok") {
          return resolve({ released: false, error: check.error ?? new Error("Lock ownership unverified") });
        }
        op();
        return resolve({ released: true });
      } catch (err) {
        if (err?.code === "ENOENT") return resolve({ released: true });
        if (attempt >= maxRetries || !TRANSIENT_FS_CODES.has(err?.code)) {
          return resolve({ released: false, error: err });
        }
        setTimeout(step, baseMs * attempt);
      }
    };
    setTimeout(step, baseMs);
  });
}

export function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function physicalKey(file) {
  return process.platform === "win32" ? file.toLowerCase() : file;
}

// Resolve aliases of the root, even if only an ancestor exists. Below that
// boundary links (including junctions and broken links) are never followed.
export function physicalRoot(dir) {
  let parent = path.resolve(dir);
  const missing = [];
  while (!fs.lstatSync(parent, { throwIfNoEntry: false })) {
    if (parent === path.dirname(parent)) throw new Error(`Missing volume: ${parent}`);
    missing.push(path.basename(parent));
    parent = path.dirname(parent);
  }
  const real = fs.realpathSync.native(parent);
  if (!fs.statSync(real).isDirectory()) throw new Error(`Not a directory: ${parent}`);
  return path.join(real, ...missing.reverse());
}

export function checkNode(file, type = "file") {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || !(type === "dir" ? stat.isDirectory() : stat.isFile()))) {
    throw new InvalidVaultEntryError(`Unsafe vault node (link or unexpected type): ${file}`);
  }
  return stat;
}

export function sourceFileIdentity(file, bytes) {
  const s = fs.lstatSync(file, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n || (bytes !== undefined && s.size !== BigInt(bytes))) {
    throw new InvalidVaultEntryError("Unsafe source file");
  }
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
}

export function managedPath(root, file, { directory = false, create = false } = {}) {
  const relative = path.relative(root, file);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error(`Path escapes vault root: ${file}`);
  }
  if (physicalKey(physicalRoot(root)) !== physicalKey(root)) throw new Error(`Vault root changed: ${root}`);
  const parts = relative ? relative.split(path.sep) : [];
  let current = root;
  for (let i = 0; i <= parts.length; i++) {
    if (i) current = path.join(current, parts[i - 1]);
    const isDir = !i || i < parts.length || directory;
    if (!checkNode(current, isDir ? "dir" : "file")) {
      if (!create || !isDir) break;
      try { fs.mkdirSync(current, { recursive: !i }); }
      catch (err) { if (err.code !== "EEXIST") throw err; }
      if (!checkNode(current, "dir") || physicalKey(fs.realpathSync.native(current)) !== physicalKey(current)) {
        throw new Error(`Unsafe directory location: ${current}`);
      }
      syncDirectory(path.dirname(current));
    }
  }
  return path.resolve(root, relative);
}

// Companion writers are synchronous participants in IrisVault.withLock, not
// independent lock acquirers. Refuse missing, foreign or contaminated locks.
export function requireVaultLock(root) {
  const lock = path.join(root, ".vault.lock");
  try {
    managedPath(root, lock, { directory: true });
    const owners = checkNode(lock, "dir") ? fs.readdirSync(lock) : [];
    if (owners.length === 1 && owners[0].startsWith(process.pid + "-") &&
        checkNode(path.join(lock, owners[0]), "dir")) return;
  } catch {
    throw Object.assign(new Error("UNSAFE_VAULT_ENTRY"), { code: "UNSAFE_VAULT_ENTRY" });
  }
  throw Object.assign(new Error("VAULT_LOCK_REQUIRED"), { code: "VAULT_LOCK_REQUIRED" });
}

export function syncDirectory(dir) {
  if (process.platform === "win32") return; // no directory handles through fs.openSync
  let fd;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch (err) {
    if (!["EINVAL", "ENOTSUP", "EISDIR", "ENOSYS"].includes(err.code)) throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function writeTemp(file, content, durable) {
  const fd = fs.openSync(file, "wx");
  try {
    fs.writeFileSync(fd, content);
    if (durable) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function atomicWriteFile(filePath, content, { durable = false, exclusive = false, syncDir = syncDirectory, mtime } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  let failure;
  try {
    writeTemp(tmpPath, content, durable);
    // A speculative output must already be evictable when it becomes visible.
    if (mtime !== undefined) fs.utimesSync(tmpPath, mtime, mtime);
    if (exclusive) fs.linkSync(tmpPath, filePath);
    else if (mtime !== undefined) fs.renameSync(tmpPath, filePath);
    else retryTransient(() => fs.renameSync(tmpPath, filePath));
    if (durable) {
      try { syncDir(dir); }
      catch (err) { err.directorySyncFailed = true; throw err; }
    }
  } catch (err) {
    failure = err;
    throw err;
  } finally {
    try {
      if (exclusive || fs.existsSync(tmpPath)) retryTransient(() => fs.unlinkSync(tmpPath));
    } catch (err) {
      // An exclusive publication leaves a second hard link until cleanup.
      // Preserve any primary write/sync failure rather than masking it.
      if (exclusive && err.code !== "ENOENT") {
        if (failure) failure.details = { ...failure.details, tempCleanupFailed: true };
        else throw Object.assign(new Error("Exclusive publication temp cleanup failed", { cause: err }),
          { code: "HARDLINK_REPAIR_REQUIRED" });
      }
    }
  }
}
