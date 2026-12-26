// Explicit maintenance is not eviction. It never reads the index, recovers
// intents, creates a vault or takes ownership of an unrecognized file.
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { bumpGenerationLocked, governanceError } from "./governance.mjs";
import {
  checkNode, dirIdentity, InvalidParamsError, InvalidVaultEntryError, retryTransient, sourceFileIdentity, TRANSIENT_FS_CODES,
} from "./shared.mjs";

export const DEFAULT_MAX_CROPS = 120;
export const DEFAULT_MAX_CROP_BYTES = 268_435_456;
export const CROP_GRACE_MS = 5000;
export const SHEET_CROP_RE = /^sheet_sh\d+_[0-9a-f]{16}\.png$/;
export const MANAGED_CROP_RE = /^(?:[0-9a-f]{64}_(?:ov|c|pk)_v\d+_[a-zA-Z0-9_]+|sheet_sh\d+_[0-9a-f]{16})\.png$/;
export const THUMB_RE = /^[0-9a-f]{64}_th_t1_m320\.png$/;

function budget(explicit, env, fallback, minimum = 0) {
  for (const [source, value] of [["explicit", explicit], ["env", env]]) {
    if (typeof value !== "number" && !(typeof value === "string" && value.trim())) continue;
    const limit = Number(value);
    if (Number.isSafeInteger(limit) && limit >= minimum) return { limit, source };
  }
  return { limit: fallback, source: "default" };
}

export function resolveCachePolicy(opts = {}, env = process.env) {
  return {
    crops: budget(opts.maxCrops, env.AGY_IRIS_MAX_CROPS, DEFAULT_MAX_CROPS, 1),
    cropBytes: budget(opts.maxCropBytes, env.AGY_IRIS_MAX_CROP_BYTES, DEFAULT_MAX_CROP_BYTES, 1),
    thumbs: budget(opts.maxThumbs, env.AGY_IRIS_MAX_THUMBS, 500),
    thumbBytes: budget(opts.maxThumbBytes, env.AGY_IRIS_MAX_THUMB_BYTES, 134_217_728),
  };
}

const bucket = () => ({ cleared: 0, bytesCleared: 0, skippedProtected: 0, skippedActive: 0, skippedUnsafe: 0, failed: 0 });
const incomplete = b => b.skippedProtected || b.skippedActive || b.skippedUnsafe || b.failed;
const unsafe = () => governanceError("CACHE_UNSAFE");
const isUnsafe = err => err instanceof InvalidVaultEntryError || err.code === "CACHE_UNSAFE";
const lstat = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const offlineLock = { lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false };

// No vault -> scheduler -> vault import cycle. Only a loaded prewarm lane
// has flights; all such lanes must participate synchronously before unlink.
export const cacheEvents = new EventEmitter();

// One synchronous try. Both maintenance and the App image lane use the
// same lock; only the latter may wait *between* attempts. Never remove a
// replacement lock, even if another writer has already emptied it.
export function tryThumbLock(vault, fn) {
  let dir, lock;
  try {
    dir = vault.directory(vault.thumbsDir, true);
    lock = vault.directory(path.join(dir, ".cache.lock"));
    fs.mkdirSync(lock);
  } catch (err) {
    if (err.code === "EEXIST" || TRANSIENT_FS_CODES.has(err.code)) throw governanceError("CACHE_BUSY");
    if (err instanceof InvalidVaultEntryError) err.code = "CACHE_UNSAFE";
    throw err;
  }
  const owned = dirIdentity(lock);
  if (!owned) throw governanceError("CACHE_UNSAFE", offlineLock);
  let result, failure;
  try { result = fn(dir); }
  catch (err) { failure = err; }
  try {
    retryTransient(() => {
      if (dirIdentity(vault.directory(lock)) !== owned) throw unsafe();
      fs.rmdirSync(lock);
    });
  } catch (err) {
    // A failed release must never replace the blob commit fact (or an
    // earlier error that already describes an outstanding delete intent).
    if (failure) failure.details = { ...failure.details, ...offlineLock };
    else if (result?.deleteCommitted) Object.assign(result, offlineLock);
    else {
      err.details = { ...err.details, ...offlineLock };
      throw err;
    }
  }
  if (failure) throw failure;
  return result;
}

// Deletion is all-or-stop, unlike best-effort cache maintenance. Inspect
// both directories before writing the intent. Capture orphan sidecars too;
// explicit deletion has no age filter, unlike maintenance and eviction.
export function inspectDeleteCache(vault, sha256) {
  const groups = new Map();
  const reject = () => { throw governanceError("UNSAFE_VAULT_ENTRY"); };
  for (const [group, dir, managed] of [
    ["thumbs", vault.thumbsDir, THUMB_RE], ["crops", vault.cropsDir, MANAGED_CROP_RE],
  ]) {
    if (!checkNode(vault.directory(dir), "dir")) continue;
    const parent = dirIdentity(dir);
    if (!parent) reject();
    const names = new Set(fs.readdirSync(dir)), bases = new Set();
    for (const name of names) {
      const lower = name.toLowerCase();
      // Sheet names do not encode their source list. Any deletion invalidates all sheets.
      const sheet = group === "crops" && lower.startsWith("sheet_sh");
      if (!sheet && !lower.startsWith(sha256 + "_")) continue;
      const pattern = sheet ? SHEET_CROP_RE : managed;
      const base = name.endsWith(".sha256") ? name.slice(0, -7) : name;
      if (pattern.test(base)) bases.add(base);
      else if (pattern.test(lower.replace(/\.sha256$/, ""))) {
        // On a case-insensitive volume the renderer can open this under
        // the canonical name. Never silently skip or take ownership of it.
        const canonical = lstat(path.join(dir, lower)), actual = lstat(path.join(dir, name));
        if (canonical && canonical.ino === actual?.ino && canonical.dev === actual.dev) reject();
      }
    }
    const files = [];
    for (const base of bases) {
      for (const name of [base, base + ".sha256"]) {
        const file = vault.absPath(path.join(dir, name));
        const stat = lstat(file);
        if (!stat && !names.has(name)) continue;
        if (!stat?.isFile() || stat.nlink !== 1n || !names.has(name)) reject();
        files.push({ file, identity: sourceFileIdentity(file), png: path.join(dir, base) });
      }
    }
    groups.set(group, { dir, parent, files });
  }
  return { protectedCropCount: 0, protectedCropRetryAfterMs: 0, remove(group) {
    const plan = groups.get(group);
    if (!plan) return;
    const { dir, parent, files } = plan;
    for (const { file, identity, png } of files) {
      if (dirIdentity(vault.directory(dir)) !== parent || sourceFileIdentity(file) !== identity ||
          (file !== png && lstat(png))) reject();
      fs.unlinkSync(file);
    }
    if (files.length) {
      try { vault.syncDir(dir); }
      catch (err) { err.directorySyncFailed = true; throw err; }
    }
  } };
}

// One outcome per logical cache entry (including orphan sidecars). Inspect
// both halves first: an unsafe or protected half vetoes the entire removal.
function sweep(vault, dir, pattern, nowMs, active, result) {
  result.skippedActive = active.size; // includes foreground work not yet published
  if (!checkNode(dir, "dir")) return;
  const parent = dirIdentity(dir);
  if (!parent) throw unsafe();
  const names = new Set(fs.readdirSync(dir));
  const entries = new Set();
  const cutoffNs = BigInt(Math.floor(nowMs - CROP_GRACE_MS)) * 1_000_000n;
  for (const name of names) {
    if (dir === vault.thumbsDir && name === ".cache.lock") continue; // our lock
    const base = name.endsWith(".sha256") ? name.slice(0, -7) : name;
    if (!pattern.test(base)) result.skippedUnsafe++;
    else if (!active.has(base)) entries.add(base);
  }
  function inspect(name) {
    const file = path.join(dir, name);
    const stat = lstat(file);
    // Match the actual spelling even on a case-insensitive filesystem.
    if (!stat) return;
    if (!names.has(name) || !stat.isFile() || stat.nlink !== 1n) throw unsafe();
    return { file, stat };
  }
  for (const base of entries) {
    try {
      if (dirIdentity(dir) !== parent) throw unsafe();
      const png = inspect(base), sidecar = inspect(base + ".sha256");
      if (!png && !sidecar) continue;
      const files = [png, sidecar].filter(Boolean);
      if (files.some(({ stat }) => stat.mtimeNs > cutoffNs)) {
        result.skippedProtected++;
        continue;
      }
      for (const { file, stat } of files) {
        // Recheck the parent and file identity immediately before each
        // unlink, especially after removing a PNG and before its digest.
        if (dirIdentity(vault.directory(dir)) !== parent) throw unsafe();
        const current = lstat(file);
        if (!current?.isFile() || current.nlink !== 1n || current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size ||
            current.ctimeNs !== stat.ctimeNs || current.mtimeNs !== stat.mtimeNs ||
            (file === sidecar?.file && lstat(path.join(dir, base)))) throw unsafe();
        fs.unlinkSync(file);
        result.bytesCleared += Number(stat.size);
      }
      result.cleared++;
    } catch (err) {
      if (isUnsafe(err)) result.skippedUnsafe++;
      else result.failed++;
    }
  }
}

// Lock order: selected config -> vault (both generations) -> thumbnail cache.
export function clearCache(vault, request, { nowMs = Date.now() } = {}) {
  const target = request?.target;
  if (!["crops", "thumbs", "both"].includes(target) || Object.keys(request).length !== 1 ||
      !Object.hasOwn(request, "target") || !Number.isFinite(nowMs)) throw new InvalidParamsError("Invalid cache target");
  try {
    if (!checkNode(vault.root, "dir")) throw governanceError("VAULT_NOT_FOUND");
    if (!vault._lockDepth && checkNode(vault.directory(vault.lockPath), "dir")) throw governanceError("CACHE_BUSY");
  } catch (err) {
    if (isUnsafe(err)) throw unsafe();
    throw err;
  }
  return vault.withLock(() => {
    const crops = bucket(), thumbs = bucket();
    let started = false, blocked, lockStatus;
    function attempt(result, clear) {
      try { clear(); }
      catch (err) {
        if (isUnsafe(err)) result.skippedUnsafe++;
        else result.failed++;
        if (err.details?.lockReleased === false) lockStatus = offlineLock;
        blocked ??= isUnsafe(err) ? unsafe() : err;
      }
    }
    if (target !== "thumbs") attempt(crops, () => {
      const dir = vault.directory(vault.cropsDir);
      const active = new Set();
      cacheEvents.emit("beforeCropClear", vault.physicalKey, active);
      bumpGenerationLocked(vault.root, "cropGen");
      started = true;
      sweep(vault, dir, MANAGED_CROP_RE, nowMs, active, crops);
    });
    if (target !== "crops") attempt(thumbs, () => tryThumbLock(vault, dir => {
      bumpGenerationLocked(vault.root, "thumbGen");
      started = true;
      sweep(vault, dir, THUMB_RE, nowMs, new Set(), thumbs);
    }));
    // Do not turn an already completed bucket into a failed request if
    // the second writer is busy or a later cleanup step fails.
    if (!started) {
      const err = blocked ?? governanceError("CACHE_CLEAR_FAILED");
      if (lockStatus) err.details = { ...err.details, ...lockStatus };
      throw err;
    }
    const partial = !!(incomplete(crops) || incomplete(thumbs));
    return { ok: true, action: "clearCache", target, crops, thumbs, partial,
      ...(partial && { code: "CACHE_CLEAR_PARTIAL" }), ...lockStatus };
  }, { createRoot: false });
}
