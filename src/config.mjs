// Only this module chooses a default vault. All subsequent operations receive
// an explicit, canonical root; neither the probe nor a worker resolves it anew.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { uploadStats } from "./app-upload.mjs";
import { ALIASES_FILE, aliasIdentity } from "./conversation-aliases.mjs";
import { GENERATIONS_FILE } from "./governance.mjs";
import { diagnoseLogs } from "./operation-log.mjs";
import {
  TRANSIENT_FS_CODES, atomicWriteFile, captureOwnedLockId, captureParentId, checkNode, dirIdentityState, physicalKey,
  physicalRoot, retryTransient, scheduleUnlockRetry, sleepSync, syncDirectory, verifyOwnedLockDir,
} from "./shared.mjs";
import { IrisVault } from "./vault.mjs";

const defaultVault = home => path.join(home, ".agy-iris-vault");
export const DEFAULT_VAULT_DIR = defaultVault(os.homedir());
const LEGACY_DIR = "D:\\agy-iris-vault";
const PLUGIN_DIR = fileURLToPath(new URL("../", import.meta.url));
const MAX_BYTES = 64 * 1024;
const initial = { schemaVersion: 1, revision: 0, locale: "auto", hoverDwellMs: 400 };
const keys = new Set([...Object.keys(initial), "vaultDir"]);
const MANAGED_DIRS = ["blobs", "notes", "crops", "thumbs", ".uploads", "logs", ".pending", ".vault.lock"];
const MANAGED_ENTRIES = new Set(["index.json", GENERATIONS_FILE, ALIASES_FILE, ...MANAGED_DIRS]);
const lstat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const positive = n => Number.isSafeInteger(n) && n > 0;
const error = (code, message, cause) => Object.assign(new Error(message, { cause }), { code });
const invalid = cause => error("CONFIG_INVALID", "Invalid or unavailable IRIS configuration; check AGY_IRIS_CONFIG.", cause);

function absolute(value) {
  if (typeof value !== "string" || !path.isAbsolute(value) || /[\x00-\x1f\ud800-\udfff]/u.test(value)) return false;
  if (process.platform !== "win32") return true;
  if (!/^(?:[a-z]:[\\/]|\\\\[^?.\\/][^\\/]*[\\/][^\\/]+)/i.test(value)) return false;
  return value.slice(path.parse(value).root.length).split(/[\\/]/).every(name =>
    !/[:*?"<>|]|[. ]$/.test(name) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name));
}

// Do not follow a junction even above a not-yet-created directory.
function safeDirectory(dir) {
  dir = path.resolve(dir);
  // macOS exposes the system temporary directories through these aliases.
  if (process.platform === "darwin") dir = dir.replace(/^\/(tmp|var)(?=\/|$)/, base =>
    fs.realpathSync.native(base) === "/private" + base ? "/private" + base : base);
  const ancestors = [dir];
  for (let p = dir; p !== path.dirname(p); p = path.dirname(p)) ancestors.push(path.dirname(p));
  for (const p of ancestors.reverse()) {
    const stat = lstat(p);
    if (!stat) break;
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe directory: " + p);
  }
  return physicalRoot(dir);
}

function context({ env = process.env, home = os.homedir(), platform = process.platform, legacyDir = LEGACY_DIR,
  vaultDir, configPath = env.AGY_IRIS_CONFIG ?? path.join(home, ".agy-iris", "config.json"),
  pluginDir = PLUGIN_DIR, lockTimeoutMs = 2000, recover = false } = {}) {
  try {
    if (!absolute(configPath) || !path.basename(configPath) || /[\\/]$/.test(configPath) ||
        [".", ".."].includes(path.basename(configPath))) throw invalid();
    configPath = path.join(safeDirectory(path.dirname(configPath)), path.basename(configPath));
  } catch (e) { throw invalid(e); }
  return {
    configPath, legacyDir: platform === "win32" ? legacyDir : null, pluginDir, lockTimeoutMs, recover,
    defaultDir: defaultVault(home), override: vaultDir || env.AGY_IRIS_VAULT,
    overrideSource: vaultDir ? "explicit" : env.AGY_IRIS_VAULT ? "env" : null,
  };
}

function validate(doc) {
  if (doc?.schemaVersion !== 1 || !positive(doc.revision) || Object.keys(doc).some(key => !keys.has(key)) ||
      !["auto", "zh", "en"].includes(doc.locale) || ![0, 200, 400, 800].includes(doc.hoverDwellMs) ||
      (Object.hasOwn(doc, "vaultDir") && !absolute(doc.vaultDir))) throw invalid();
  return doc;
}

// Bound the read itself even if another writer changes the file after stat.
function read(file, fallback) {
  let fd;
  try {
    const stat = lstat(file);
    if (!stat) return fallback;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) throw invalid();
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > MAX_BYTES) throw invalid();
    const bytes = Buffer.allocUnsafe(opened.size + 1);
    let read = 0;
    while (read < bytes.length) {
      const n = fs.readSync(fd, bytes, read, bytes.length - read);
      if (!n) break;
      read += n;
    }
    if (read !== opened.size) throw invalid();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, read));
    const doc = JSON.parse(text);
    // Both files are flat records. As in the deployment manifest, count
    // keys before JSON.parse can silently collapse duplicate spellings.
    const fields = [...text.matchAll(/"(?:\\.|[^"\\])*"\s*(:?)/g)].filter(m => m[1]).length;
    if (!doc || Array.isArray(doc) || typeof doc !== "object" || Object.keys(doc).length !== fields) throw invalid();
    return doc;
  } catch (e) { throw invalid(e); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function preferences({ configPath }) {
  const doc = read(configPath, initial);
  return doc === initial ? initial : validate(doc);
}

// Installer protection is read-only. In particular, never probe D: or make a
// first-run decision while staging or replacing a plugin.
export function deploymentPaths(options) {
  const ctx = context(options), { vaultDir } = preferences(ctx);
  return {
    configPath: ctx.configPath, root: path.resolve(ctx.override || vaultDir || ctx.defaultDir),
    configuredRoot: vaultDir, legacyRoot: vaultDir ? undefined : ctx.legacyDir ?? undefined,
  };
}

// A separate generation journal fences A -> B -> A across servers without
// treating unrelated locale/dwell edits as switches. Publish the journal
// first: until config.json commits, readers still see the previous epoch.
function snapshot(ctx) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = preferences(ctx);
    const journal = read(ctx.configPath + ".vault-epoch", undefined);
    if (journal === undefined) return { doc, epoch: 1 };
    if (!positive(journal?.revision) || !positive(journal.epoch) || !positive(journal.previousEpoch)) throw invalid();
    if (journal.revision <= doc.revision) return { doc, epoch: journal.epoch };
    // A racing publisher may have committed multiple switches. Never pair
    // a re-read preference with an epoch observed before that re-read.
    if (preferences(ctx).revision === doc.revision) return { doc, epoch: journal.previousEpoch, pending: true };
  }
  throw error("CONFIG_CONFLICT", "IRIS settings changed during resolution.");
}

function persist(ctx, state, doc, epoch = state.epoch) {
  validate(doc);
  const raw = JSON.stringify(doc, null, 2) + "\n";
  if (Buffer.byteLength(raw) > MAX_BYTES || !positive(epoch)) throw invalid();
  // The lock coordinates IRIS processes, not an editor or a restore utility.
  if (preferences(ctx).revision !== state.doc.revision) throw error("CONFIG_CONFLICT", "IRIS settings have changed.");
  let dirSyncFailed = false;
  try {
    if (epoch !== state.epoch || state.pending) {
      const journal = { revision: doc.revision, previousEpoch: state.epoch, epoch };
      try {
        atomicWriteFile(ctx.configPath + ".vault-epoch", JSON.stringify(journal) + "\n", { durable: true });
      } catch (e) {
        if (!e?.directorySyncFailed) throw e;
        dirSyncFailed = true;
      }
    }
    try {
      atomicWriteFile(ctx.configPath, raw, { durable: true });
    } catch (e) {
      if (!e?.directorySyncFailed) throw e;
      dirSyncFailed = true;
    }
  } catch (e) { throw invalid(e); }
  return { committed: true, dirSyncFailed };
}

function configSidecars(ctx) {
  return [ctx.configPath, ctx.configPath + ".lock", ctx.configPath + ".vault-epoch", ctx.configPath + ".verify"];
}

function assertConfigBoundary(ctx, ...roots) {
  const sidecars = configSidecars(ctx);
  for (const raw of roots) {
    if (!raw || typeof raw !== "string") continue;
    let resolved;
    try { resolved = physicalRoot(raw); }
    catch {
      try { resolved = path.resolve(raw); } catch { continue; }
    }
    for (const file of sidecars) {
      if (overlaps(resolved, file)) throw invalid(new Error("Configuration overlaps vault directory"));
    }
  }
}

function precheckBoundaries(ctx, extra = []) {
  const roots = [ctx.override, ctx.defaultDir, ...extra];
  let doc;
  try {
    doc = preferences(ctx);
    if (doc.vaultDir) roots.push(doc.vaultDir);
  } catch { /* broken config will be reported by snapshot() */ }
  if (doc && shouldAdopt(ctx, doc)) {
    let candidate;
    try {
      if (lstat(ctx.legacyDir)) {
        candidate = safeDirectory(ctx.legacyDir);
        if (inspect(candidate, true) === "existing") roots.push(candidate);
      }
    } catch (e) {
      // Even a damaged archive must be protected before mkdir. Never treat
      // a rejected junction as a candidate (or follow it to the config).
      if (candidate) roots.push(candidate);
      else if (!ctx.recover) throw legacyError(ctx.legacyDir, e);
      // In recovery mode resolveState reports the unsafe legacy directory.
    }
  }
  assertConfigBoundary(ctx, ...roots);
}

// This synchronous, cross-process lock serializes settings changes, verify
// leases and upload admission. It never takes or removes .vault.lock or steals a lock.
function locked(ctx, fn, boundaryRoots = []) {
  precheckBoundaries(ctx, boundaryRoots);
  const dir = path.dirname(ctx.configPath), lock = ctx.configPath + ".lock";
  const owner = path.join(lock, `${process.pid}-${randomUUID()}`);
  const until = performance.now() + ctx.lockTimeoutMs;
  let lockId = null, lockCreated = false, ownerCreated = false, initialParentId = null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    safeDirectory(dir);
    for (;;) {
      try { fs.mkdirSync(lock); lockCreated = true; break; }
      catch (e) {
        if (e.code !== "EEXIST") throw e;
        if (performance.now() >= until) throw error("CONFIG_CONFLICT", "IRIS configuration is locked.");
        sleepSync(15);
      }
    }
    initialParentId = captureParentId(lock, ctx.lockTimeoutMs !== 0);
    fs.mkdirSync(owner);
    ownerCreated = true;
    lockId = captureOwnedLockId(lock, owner, initialParentId, ctx.lockTimeoutMs !== 0);
  } catch (e) {
    // Never delete an unverified parent lock dir. Preserve the scene and
    // record offline-recovery diagnostics whenever ownership cannot be proved.
    let rollbackErr = null;
    const parentId = lockId ?? initialParentId;
    if (lockCreated) {
      if (ownerCreated) {
        try {
          fs.rmdirSync(owner);
          ownerCreated = false;
          const check = verifyOwnedLockDir(lock, parentId, true);
          if (check.state === "ok") {
            try { fs.rmdirSync(lock); }
            catch (err) { if (err?.code !== "ENOENT") rollbackErr = err; }
          } else if (check.state !== "gone") {
            rollbackErr = check.error ?? Object.assign(new Error("Lock ownership unverified"), { code: "LOCK_UNVERIFIED" });
          }
        } catch (err) {
          if (err?.code === "ENOENT") {
            if (dirIdentityState(lock).state !== "gone") rollbackErr = err;
          } else {
            rollbackErr = err;
          }
        }
      } else {
        const check = verifyOwnedLockDir(lock, parentId, true);
        if (check.state === "ok") {
          try { fs.rmdirSync(lock); }
          catch (err) { if (err?.code !== "ENOENT") rollbackErr = err; }
        } else if (check.state !== "gone") {
          rollbackErr = check.error ?? Object.assign(new Error("Lock ownership unverified"), { code: "LOCK_UNVERIFIED" });
        }
      }
    }
    const outErr = e.code === "CONFIG_CONFLICT" ? e : invalid(e);
    if (rollbackErr) {
      outErr.details = {
        ...outErr.details,
        lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false,
        configLockReleased: false, configLockPath: lock,
        configLockError: rollbackErr.message, configLockCode: rollbackErr.code,
      };
    }
    throw outErr;
  }
  let value, primaryError, lockReleased = true, unlockError, pendingUnlock;
  let ownerRemoved = false, inAsyncRetry = false;
  const removeLock = () => {
    if (!ownerRemoved) {
      try { fs.rmdirSync(owner); }
      catch (e) { if (e?.code !== "ENOENT" || !inAsyncRetry) throw e; }
      ownerRemoved = true;
    }
    const check = verifyOwnedLockDir(lock, lockId, true);
    if (check.state === "gone") return;
    if (check.state !== "ok") throw check.error;
    fs.rmdirSync(lock);
  };
  try { value = fn(snapshot(ctx)); }
  catch (e) { primaryError = e; }
  finally {
    try { retryTransient(removeLock, 6, ctx.lockTimeoutMs !== 0); }
    catch (err) {
      lockReleased = false;
      unlockError = err;
      if (ctx.lockTimeoutMs === 0 && TRANSIENT_FS_CODES.has(err?.code)) {
        inAsyncRetry = true;
        const verify = () => verifyOwnedLockDir(lock, lockId, ownerRemoved);
        pendingUnlock = scheduleUnlockRetry(removeLock, { verify });
      }
    }
  }
  if (!lockReleased) {
    const recovery = {
      lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false,
      configLockReleased: false, configLockPath: lock,
      ...(unlockError && { configLockError: unlockError.message, configLockCode: unlockError.code }),
      ...(pendingUnlock && { configPendingUnlock: pendingUnlock }),
    };
    if (primaryError) {
      primaryError.details = { ...primaryError.details, ...recovery };
      throw primaryError;
    }
    if (value && typeof value === "object") return { ...value, ...recovery };
    return value;
  }
  if (primaryError) throw primaryError;
  return value;
}

const MAX_PID = 0x7fffffff;
function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PID) return false;
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; }
  catch (e) {
    if (e?.code === "ESRCH" || e?.code === "EINVAL" || e?.code === "ERR_OUT_OF_RANGE") return false;
    return true;
  }
}

const retiredLocalLeases = new Set();

function hasActiveVerifyLease(ctx, vaultKey) {
  const dir = ctx.configPath + ".verify";
  const stat = lstat(dir);
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) return true;
  let names;
  try { names = fs.readdirSync(dir); } catch { return true; }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const fstat = lstat(file);
      if (!fstat || !fstat.isFile() || fstat.isSymbolicLink() || fstat.size > 4096) return true;
      const lease = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!lease || typeof lease.vaultKey !== "string" || !Number.isSafeInteger(lease.pid)) return true;
      if (lease.pid === process.pid && typeof lease.leaseId === "string" && retiredLocalLeases.has(lease.leaseId)) {
        try {
          retryTransient(() => fs.unlinkSync(file));
          retiredLocalLeases.delete(lease.leaseId);
          continue;
        } catch {
          return true;
        }
      }
      if (lease.vaultKey === vaultKey && processAlive(lease.pid)) return true;
      if (!processAlive(lease.pid)) {
        try { fs.unlinkSync(file); } catch { /* best-effort stale lease cleanup */ }
      }
    } catch {
      return true;
    }
  }
  try { fs.rmdirSync(dir); } catch { /* ignore non-empty */ }
  return false;
}

export function acquireVerifyLease(vaultKey, options = {}) {
  const ctx = context({ ...options, recover: true });
  return locked(ctx, state => {
    const current = resolveState(ctx, state, false);
    if (!current.overridden && options.expectedEpoch !== undefined && state.epoch !== options.expectedEpoch) {
      throw error("VAULT_CHANGED", "Vault changed before verification.");
    }
    if (current.physicalKey !== vaultKey) throw error("VAULT_CHANGED", "Vault changed before verification.");
    if (hasActiveVerifyLease(ctx, vaultKey)) throw error("VERIFY_BUSY", "Verification already in progress.");
    const lockStat = lstat(path.join(current.root, ".vault.lock"));
    if (lockStat && lockStat.isDirectory() && !lockStat.isSymbolicLink()) {
      throw error("VERIFY_BUSY", "Vault lock is held.");
    }
    const dir = ctx.configPath + ".verify";
    fs.mkdirSync(dir, { recursive: true });
    safeDirectory(dir);
    const leaseId = randomUUID();
    const file = path.join(dir, `${leaseId}.json`);
    atomicWriteFile(file, JSON.stringify({ pid: process.pid, vaultKey, leaseId }) + "\n");
    return { leaseId, leaseFile: file, leaseDir: dir };
  });
}

export function releaseVerifyLease(lease) {
  if (!lease?.leaseFile) return { leaseReleased: true };
  if (lease.leaseId) retiredLocalLeases.add(lease.leaseId);
  let leaseReleased = true;
  try {
    retryTransient(() => fs.unlinkSync(lease.leaseFile));
    if (lease.leaseId) retiredLocalLeases.delete(lease.leaseId);
  } catch (err) {
    if (err?.code === "ENOENT") {
      if (lease.leaseId) retiredLocalLeases.delete(lease.leaseId);
    } else {
      leaseReleased = false;
    }
  }
  try { fs.rmdirSync(lease.leaseDir); } catch { /* ignore non-empty or missing */ }
  return { leaseReleased };
}

function checkVaultStructure(root) {
  if (!lstat(root)) return;
  for (const name of MANAGED_DIRS) {
    const stat = lstat(path.join(root, name));
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
      throw error("VAULT_INVALID", `Corrupt managed directory entry: ${name}`);
    }
  }
  const indexStat = lstat(path.join(root, "index.json"));
  if (indexStat && (indexStat.isSymbolicLink() || !indexStat.isFile())) {
    throw error("VAULT_INVALID", "Corrupt vault index entry.");
  }
  const generations = lstat(path.join(root, GENERATIONS_FILE));
  if (generations && (!generations.isFile() || generations.isSymbolicLink() || generations.nlink !== 1)) {
    throw error("VAULT_INVALID", "Corrupt vault generations entry.");
  }
}

function hasAnyFile(dir) {
  const stat = lstat(dir);
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return false;
  for (const name of fs.readdirSync(dir)) {
    const child = path.join(dir, name);
    const cstat = lstat(child);
    if (!cstat) continue;
    if (!cstat.isDirectory() || cstat.isSymbolicLink()) return true;
    if (fs.readdirSync(child).length) return true;
  }
  return false;
}

function hasUploadEvidence(dir) {
  const stat = lstat(dir);
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) return true;
  for (const name of fs.readdirSync(dir)) {
    const child = path.join(dir, name);
    const cstat = lstat(child);
    if (!cstat) continue;
    if (!cstat.isDirectory() || cstat.isSymbolicLink() || name === ".upload.lock") return true;
    if (fs.readdirSync(child).length) return true;
  }
  return false;
}

function inspect(root, legacy = false) {
  if (!lstat(root)) return "missing";
  const names = new Set(fs.readdirSync(root).map(physicalKey));
  if (!names.size) return "empty";
  // Reject linked companions on selection only. An already configured vault
  // must remain available for diagnosis and model reads, which need no aliases.
  if (names.has(ALIASES_FILE)) aliasIdentity(root);
  const vault = new IrisVault(root);
  if (names.has("index.json")) {
    checkVaultStructure(root);
    for (const dir of [vault.uploadsDir, vault.logsDir, vault.thumbsDir]) vault.directory(dir);
    vault.loadIndexRaw();
    for (const file of vault.pendingFiles()) vault.readIntent(file);
    return "existing";
  }
  const unexpected = [...names].filter(name => !MANAGED_ENTRIES.has(name));
  if (unexpected.length) {
    const hasIrisEvidence = hasAnyFile(vault.blobsDir) || hasAnyFile(vault.notesDir) ||
      hasAnyFile(vault.pendingDir) || hasUploadEvidence(vault.uploadsDir) ||
      Boolean(lstat(path.join(vault.logsDir, "iris.jsonl"))) ||
      Boolean(lstat(path.join(vault.logsDir, "iris.1.jsonl"))) ||
      Boolean(lstat(path.join(vault.logsDir, ".writer.lock")));
    if (hasIrisEvidence) throw new Error("Unrecognized files alongside IRIS archive data");
    if (legacy) return "unrelated";
    throw new Error("Not an IRIS vault");
  }
  checkVaultStructure(root);
  for (const dir of [vault.uploadsDir, vault.logsDir, vault.thumbsDir]) vault.directory(dir);
  // Never call loadIndex(), verify(), or acquire a vault lock: pending
  // intents are evidence, not permission to replay a transaction here.
  vault.loadIndexRaw();
  const pendingFiles = vault.pendingFiles();
  for (const file of pendingFiles) vault.readIntent(file);
  if (pendingFiles.length) return "existing";
  if (legacy && names.size === 1 && names.has("logs")) {
    const reserved = new Set(["iris.jsonl", "iris.1.jsonl", ".writer.lock"]);
    const entries = fs.readdirSync(vault.logsDir, { withFileTypes: true });
    if (entries.every(entry => entry.isFile() && !reserved.has(physicalKey(entry.name)) &&
        checkNode(vault.absPath(path.join(vault.logsDir, entry.name)))?.nlink === 1)) return "unrelated";
  }
  if (names.has(".uploads") || names.has("logs")) {
    const warnings = [];
    const validEvents = diagnoseLogs(vault, warnings);
    const stats = uploadStats(vault);
    const hasUploadLock = Boolean(lstat(path.join(vault.uploadsDir, ".upload.lock")));
    if (warnings.length || stats.invalidUploads || stats.unreadableUploads || hasUploadLock) {
      throw new Error("Unrecognized staging or log data");
    }
    const hasPositiveEvidence = validEvents > 0 ||
      (stats.activeUploads + stats.expiredUploads + stats.completedUploads) > 0;
    if (hasPositiveEvidence) return "existing";
  }
  if (legacy) return "unrelated";
  throw new Error("Not an IRIS vault");
}

function legacyError(dir, cause) {
  return Object.assign(error("VAULT_INVALID", "Legacy IRIS vault requires recovery: " + dir, cause),
    { details: { recoveryRequired: true } });
}

function metadata(ctx, { doc, epoch }, root, source, vaultError) {
  return {
    root, physicalKey: physicalKey(root), source, overridden: !!ctx.override,
    revision: doc.revision, configPath: ctx.configPath, locale: doc.locale, hoverDwellMs: doc.hoverDwellMs,
    vaultEpoch: epoch, ...(vaultError && { vaultError }),
  };
}

const shouldAdopt = (ctx, doc) => ctx.legacyDir && !ctx.override && !doc.vaultDir;
function resolveState(ctx, state, adopt) {
  let { doc } = state;
  let selected = ctx.override || doc.vaultDir || ctx.defaultDir;
  let source = ctx.overrideSource || (doc.vaultDir ? "config" : "default");
  let root;
  try {
    if (shouldAdopt(ctx, doc)) {
      let candidate;
      try {
        if (lstat(ctx.legacyDir)) {
          candidate = safeDirectory(ctx.legacyDir);
          if (inspect(candidate, true) === "existing") {
            selected = candidate;
            source = "legacy";
          }
        }
      } catch (e) {
        if (candidate) assertConfigBoundary(ctx, candidate);
        throw legacyError(ctx.legacyDir, e);
      }
    }
    try {
      root = ctx.override ? physicalRoot(selected) : safeDirectory(selected);
    } catch (e) {
      if (source !== "legacy") assertConfigBoundary(ctx, path.resolve(selected));
      throw e;
    }
    assertConfigBoundary(ctx, root);
    // The default may be lazily initialized by the first write. A manually
    // selected, unavailable archive is not a request to create a new one.
    if (source === "config" && !lstat(root) && physicalKey(selected) !== physicalKey(ctx.defaultDir)) {
      throw new Error("Configured vault is missing.");
    }
    if (!ctx.override) checkVaultStructure(root);
  } catch (e) {
    if (e.code === "CONFIG_INVALID") throw e;
    const vaultError = e.code === "VAULT_INVALID" ? e : error("VAULT_INVALID", "IRIS vault unavailable: " + selected, e);
    if (!ctx.recover) throw vaultError;
    if (e.details?.recoveryRequired) { source = "legacy"; selected = ctx.legacyDir; }
    return metadata(ctx, state, path.resolve(selected), source, vaultError);
  }
  let dirSyncFailed = false;
  if (adopt && shouldAdopt(ctx, doc)) {
    doc = { ...doc, revision: doc.revision + 1, vaultDir: root };
    ({ dirSyncFailed } = persist(ctx, state, doc));
  }
  return { ...metadata(ctx, { ...state, doc }, root, source), ...(dirSyncFailed && { dirSyncFailed: true }) };
}

export function readVaultEpoch(configPath, options) {
  const ctx = context({ ...options, configPath, vaultDir: undefined, env: {}, recover: true });
  const state = snapshot(ctx);
  return { epoch: state.epoch };
}

export function resolveConfig(options) {
  const ctx = context(options), state = snapshot(ctx);
  if (options?.adopt !== false && shouldAdopt(ctx, state.doc)) {
    return locked(ctx, fresh => resolveState(ctx, fresh, true));
  }
  return resolveState(ctx, state, false);
}

export const configPathOf = options => context(options).configPath;

export function needsAdoption(options) {
  const ctx = context(options), state = snapshot(ctx);
  return Boolean(shouldAdopt(ctx, state.doc));
}

export function withConfigLock(callback, options) {
  const ctx = context(options);
  return locked(ctx, state => callback(resolveState(ctx, state, true)));
}

// A speculative cache write is never an occasion for first-run adoption,
// journal repair or waiting for Settings. Fence even a completed A→B→A.
export function tryPrewarmPublish(bound, options, publish) {
  const ctx = context({ ...options, lockTimeoutMs: 0, recover: false });
  if (physicalKey(ctx.configPath) !== physicalKey(bound.configPath)) return { published: false };
  return locked(ctx, state => {
    if (state.pending || state.epoch !== bound.vaultEpoch) return { published: false };
    const current = resolveState(ctx, state, false);
    if (current.physicalKey === bound.physicalKey && current.overridden === bound.overridden) {
      const out = publish();
      return out && typeof out === "object" ? out : { published: false };
    }
    return { published: false };
  }, [bound.root]);
}

function contains(parent, child) {
  const rel = path.relative(physicalKey(parent), physicalKey(child));
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}
const overlaps = (a, b) => contains(a, b) || contains(b, a);

function preview(dir, ctx, active) {
  try {
    if (!absolute(dir)) throw new Error("Expected an absolute directory");
    const vaultDir = safeDirectory(path.resolve(dir));
    if (overlaps(vaultDir, path.dirname(ctx.configPath)) || overlaps(vaultDir, physicalRoot(ctx.pluginDir)) ||
        (active && physicalKey(active) !== physicalKey(vaultDir) && overlaps(vaultDir, active))) {
      throw new Error("Overlapping managed directories");
    }
    const kind = inspect(vaultDir);
    return { vaultDir, kind, needsCreate: kind === "missing" };
  } catch (e) { throw error("VAULT_INVALID", "Expected a safe IRIS vault or an empty directory.", e); }
}

export function previewVault(vaultDir, options) {
  const ctx = context({ ...options, recover: true });
  return preview(vaultDir, ctx, resolveState(ctx, snapshot(ctx), false).root);
}

function checkWritable(target, createIfMissing) {
  const { vaultDir: root, needsCreate } = target;
  if (needsCreate && createIfMissing !== true) throw error("VAULT_INVALID", "Confirm creation of the new vault.");
  const file = path.join(root, ".iris-probe-" + randomUUID());
  const link = file + ".link";
  try {
    if (needsCreate) {
      fs.mkdirSync(root, { recursive: true });
      syncDirectory(path.dirname(root));
    }
    if (physicalKey(safeDirectory(root)) !== physicalKey(root)) throw new Error("Vault root changed");
    if (target.kind !== "existing" && inspect(root) !== "empty") throw new Error("Vault is no longer empty");
    fs.writeFileSync(file, "", { flag: "wx" });
    try {
      fs.linkSync(file, link);
      retryTransient(() => fs.unlinkSync(link));
    } finally { retryTransient(() => fs.unlinkSync(file)); }
  } catch (e) { throw error("VAULT_UNWRITABLE", "The vault requires write access and hard links.", e); }
}

export function updateConfig(patch, options = {}) {
  const ctx = context({ ...options, recover: true });
  return locked(ctx, state => {
    const { expectedRevision, vaultDir, createIfMissing, locale, hoverDwellMs } = patch;
    if (expectedRevision !== state.doc.revision) throw error("CONFIG_CONFLICT", "IRIS settings have changed.");
    if (vaultDir !== undefined && ctx.override) throw error("VAULT_OVERRIDDEN", "The vault is overridden.");
    const current = resolveState(ctx, state, false);
    options.beforeUpdate?.(current);
    const doc = validate({
      ...state.doc, revision: state.doc.revision + 1,
      ...(locale !== undefined && { locale }), ...(hoverDwellMs !== undefined && { hoverDwellMs }),
    });
    let root = current.root, source = current.source, reloadRequired = false;
    if (vaultDir !== undefined) {
      const target = preview(vaultDir, ctx, current.root);
      root = target.vaultDir;
      reloadRequired = !!current.vaultError || physicalKey(root) !== current.physicalKey;
      if (reloadRequired) {
        if (hasActiveVerifyLease(ctx, current.physicalKey)) throw error("VAULT_BUSY", "Verification is in progress.");
        options.beforeSwitch?.(current, target);
      }
      checkWritable(target, createIfMissing);
      doc.vaultDir = root;
      source = "config";
    }
    const epoch = state.epoch + Number(reloadRequired);
    const { dirSyncFailed } = persist(ctx, state, doc, epoch);
    return {
      ...metadata(ctx, { doc, epoch }, root, source, vaultDir === undefined && current.vaultError),
      reloadRequired, ...(dirSyncFailed && { dirSyncFailed: true }),
    };
  });
}
