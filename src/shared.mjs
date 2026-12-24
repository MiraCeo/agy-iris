// Shared primitives keep image rendering independent of the vault implementation.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const ANTIGRAVITY_LOSSLESS_MAX_SIDE = 2000;
export class InvalidParamsError extends Error {
  name = "InvalidParamsError";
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

export function retryTransient(op, maxRetries = 6) {
  for (let attempt = 0; ; attempt++) {
    try {
      op();
      return;
    } catch (err) {
      if (attempt >= maxRetries || !TRANSIENT_FS_CODES.has(err?.code)) {
        throw err;
      }
      sleepSync(15 * (attempt + 1));
    }
  }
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

export function atomicWriteFile(filePath, content, { durable = false, exclusive = false, syncDir = syncDirectory } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeTemp(tmpPath, content, durable);
    if (exclusive) fs.linkSync(tmpPath, filePath);
    else retryTransient(() => fs.renameSync(tmpPath, filePath));
    if (durable) {
      try { syncDir(dir); }
      catch (err) { err.directorySyncFailed = true; throw err; }
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      /* best-effort cleanup */
    }
  }
}
