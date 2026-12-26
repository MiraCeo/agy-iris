// App-only protocol primitives. No config resolution, catalog reads or business
// mutations here: all filesystem helpers take the already bound physical root.
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { normalizeAliasLabel } from "./conversation-aliases.mjs";
import { fold } from "./index-query.mjs";
import {
  atomicWriteFile, InvalidParamsError, managedPath, physicalKey, requireVaultLock, sha256Buffer, validateAppParameter,
} from "./shared.mjs";

const hex = /^[0-9a-f]{64}$/;
const digest = { type: "string", pattern: hex.source };
const count = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const vaultEpoch = { ...count, minimum: 1 };
const paneId = { type: "string", pattern: "^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$" };
const targets = ["crops", "thumbs", "both"];
const historyScopes = ["current", "all"];
const labelPattern = "^(?![a-zA-Z]:[\\\\/]|(?:\\.{1,2})?[\\\\/]|[?*]+$)";
export const METADATA_LIMITS = {
  userTitle: { points: 160 }, summary: { points: 240 },
  tags: { points: 48, maxItems: 64 }, projects: { points: 80, maxItems: 32 },
};
// The wire value can have padding. Enforce Unicode scalar limits *after*
// trimming, not via the router's UTF-16 length check on the raw string.
const metadataFields = Object.entries(METADATA_LIMITS).map(([key, { points, maxItems }]) => {
  const text = { type: "string", pattern: labelPattern,
    description: "Single line, up to " + points + " Unicode code points after trimming." };
  return [key, maxItems ? { type: "array", maxItems, items: { ...text, minLength: 1 } } : text];
});
const patch = {
  type: "object", minProperties: 1, additionalProperties: false,
  properties: Object.fromEntries(metadataFields),
};
const nodeId = /^[A-Za-z0-9_-]{24}$/;
const actions = {
  setAlias: { nodeId: { type: "string", pattern: nodeId.source }, expectedAliasRevision: count,
    label: { type: "string", pattern: labelPattern } },
  patchMetadata: { sha256: digest, expectedRev: digest, patch },
  previewDelete: { paneId, sha256: digest },
  confirmDelete: { paneId, sha256: digest, expectedRev: digest, confirmToken: digest,
    forceProtectedCrops: { type: "boolean", default: false } },
  clearCache: { target: { type: "string", enum: targets } },
  clearHistory: { scope: { type: "string", enum: historyScopes } },
};

// Publish the same closed branches we validate. Top-level properties also let
// clients that only inspect the common MCP object schema discover the fields.
const branches = new Map(Object.entries(actions).map(([action, fields]) => {
  const properties = { action: { type: "string", enum: [action] }, vaultEpoch, ...fields };
  const required = Object.keys(properties).filter(key => key !== "forceProtectedCrops");
  return [action, { type: "object", properties, required, additionalProperties: false }];
}));
export const MANAGE_INPUT_SCHEMA = {
  type: "object", required: ["action", "vaultEpoch"], additionalProperties: false,
  properties: { action: { type: "string", enum: [...branches.keys()] }, vaultEpoch, ...Object.assign({}, ...Object.values(actions)) },
  oneOf: [...branches.values()],
};

const invalidText = /[\p{Cc}\p{Bidi_Control}\u2028\u2029\ud800-\udfff]/u;
const label = new RegExp(labelPattern);

export function normalizeMetadataPatch(value) {
  validateAppParameter(value, patch, "iris_app_manage.patch");
  const out = {};
  for (const [key, raw] of Object.entries(value)) {
    const { points, maxItems } = METADATA_LIMITS[key];
    const normalize = input => {
      const text = input.trim();
      // Check the original too: a trailing newline is not a clear.
      if (invalidText.test(input) || !label.test(text) || (maxItems && !text) ||
          text.length > 2 * points || Array.from(text).length > points) {
        throw new InvalidParamsError("Invalid metadata field: " + key);
      }
      return text;
    };
    if (!maxItems) out[key] = normalize(raw);
    else {
      const seen = new Set();
      out[key] = [];
      for (const input of raw) {
        const text = normalize(input);
        const id = key === "tags" ? fold(text) : text;
        if (!seen.has(id)) out[key].push(text);
        seen.add(id);
      }
    }
  }
  return out;
}

export function validateGovernanceArgs(args) {
  const branch = branches.get(args?.action);
  if (!branch) throw new InvalidParamsError("Invalid App parameter: iris_app_manage.action");
  validateAppParameter(args, branch, "iris_app_manage");
  if (args.action === "patchMetadata") return { ...args, patch: normalizeMetadataPatch(args.patch) };
  if (args.action === "setAlias") {
    const label = normalizeAliasLabel(args.label);
    validateAppParameter(label, actions.setAlias.label, "iris_app_manage.label");
    return { ...args, label };
  }
  // Do not mutate the request, or inherit an opt-in from a prototype.
  return args.action === "confirmDelete" ? { forceProtectedCrops: false, ...args } : { ...args };
}

export function governanceHandler(handlers, action) {
  if (branches.has(action) && handlers && Object.hasOwn(handlers, action) && typeof handlers[action] === "function") {
    return handlers[action];
  }
}

export function GOVERNANCE_CAPABILITIES(handlers) {
  const has = action => !process.env.IRIS_APP_HTML && !!governanceHandler(handlers, action);
  return {
    aliases: Number(has("setAlias")), metadata: Number(has("patchMetadata")),
    delete: Number(has("previewDelete") && has("confirmDelete")), cacheClear: Number(has("clearCache")),
    historyClear: Number(has("clearHistory")),
  };
}

export const GOVERNANCE_ERROR_CODES = Object.freeze([
  "UNSUPPORTED_ACTION", "GOVERNANCE_DISABLED", "APP_OPERATION_FAILED", "RESULT_TOO_LARGE",
  "CONFIG_INVALID", "CONFIG_CONFLICT", "VAULT_CHANGED", "VAULT_INVALID", "VAULT_BUSY", "VAULT_NOT_FOUND",
  "VAULT_LOCK_REQUIRED", "LOCK_RECOVERY_REQUIRED", "PENDING_RECOVERY", "UNSAFE_VAULT_ENTRY",
  "GENERATIONS_INVALID", "GENERATION_WRITE_FAILED", "IMAGE_NOT_FOUND", "NOTE_COMMIT_FAILED",
  "ALIAS_CONFLICT", "INVALID_ALIAS_NODE", "ALIASES_INVALID", "ALIASES_LIMIT", "ALIASES_WRITE_FAILED", "ALIASES_UNREADABLE",
  "CONVERSATION_REQUIRED", "HISTORY_INVALID", "HISTORY_WRITE_FAILED", "HISTORY_UNREADABLE",
  "METADATA_CONFLICT", "NOTE_CONFLICT", "DELETE_TOKEN_EXPIRED", "DELETE_TOKEN_INVALID", "DELETE_CONFLICT",
  "DELETE_PREVIEW_TOO_LARGE", "DELETE_PENDING", "DELETE_RECOVERY_REQUIRED",
  "DELETE_BUSY", "DELETE_FAILED", "CACHE_BUSY", "CACHE_CLEAR_FAILED", "CACHE_CLEAR_PARTIAL", "CACHE_UNSAFE",
]);

// A fixed-size projection for both completed writes and errors after a commit.
// Only a successful setAlias receipt can return its bounded, stored label.
// Never include it on failures, in logs, or for any other action.
export function governanceReceiptFields(source = {}, action) {
  const out = {};
  if (!source || typeof source !== "object") return out;
  if (action === "confirmDelete" && source.action === action && source.ok === true && source.deleteCommitted === true) {
    Object.assign(out, { ok: true, action });
  }
  if (action === "setAlias" && source.action === action && source.ok === true &&
      typeof source.nodeId === "string" && nodeId.test(source.nodeId)) {
    Object.assign(out, { ok: true, action, nodeId: source.nodeId, label: normalizeAliasLabel(source.label) });
  }
  if (action === "clearHistory" && source.action === action && source.ok === true && historyScopes.includes(source.scope)) {
    Object.assign(out, { ok: true, action, scope: source.scope });
  }
  if (action === "clearCache" && source.action === action && source.ok === true && targets.includes(source.target)) {
    Object.assign(out, { ok: true, action });
    for (const name of ["crops", "thumbs"]) {
      const bucket = source[name];
      if (!bucket) continue;
      out[name] = {};
      for (const key of ["cleared", "bytesCleared", "skippedProtected", "skippedActive", "skippedUnsafe", "failed"]) {
        if (Number.isSafeInteger(bucket[key]) && bucket[key] >= 0) out[name][key] = bucket[key];
      }
    }
  }
  for (const key of ["committed", "aliasCommitted", "metadataCommitted", "noteCommitted", "archiveCommitted",
    "deleteCommitted", "deleted", "blobDeleted", "noteDeleted", "noteRemoved", "cacheClearCommitted", "cacheCleared", "indexUpdated", "pendingRecovery",
    "recoveryRequired", "lockReleased", "vaultLockReleased", "configLockReleased", "dirSyncFailed", "retryable",
    "partial", "changed", "summaryApplied"]) {
    if (typeof source[key] === "boolean") out[key] = source[key];
  }
  for (const key of ["revision", "aliasRevision", "deleteGen", "cropGen", "thumbGen", "retryAfterMs",
    "bytes", "deletedBytes", "freedBytes", "clearedBytes", "removedBytes", "removedFiles", "clearedFiles", "skippedFiles",
    "cleared", "clearedEntries", "clearedConversations", "removed", "skipped", "protectedCrops"]) {
    if (out.action === "confirmDelete" && key === "bytes") continue; // log only
    if (Number.isSafeInteger(source[key]) && source[key] >= 0) out[key] = source[key];
  }
  for (const key of ["sha256", "noteRev", "rev", "newRev"]) {
    if (typeof source[key] === "string" && hex.test(source[key])) out[key] = source[key];
  }
  if (GOVERNANCE_ERROR_CODES.includes(source.code)) out.code = source.code;
  if (targets.includes(source.target)) out.target = source.target;
  if (source.recovery === "rebuild-index") out.recovery = source.recovery;
  if (source.lockRecovery === "offline-lock-recovery") out.lockRecovery = source.lockRecovery;
  return out;
}

export function governanceError(code, details = {}) {
  if (!GOVERNANCE_ERROR_CODES.includes(code)) code = "APP_OPERATION_FAILED";
  return Object.assign(new Error(code), { code, details: { ...governanceReceiptFields(details), code } });
}

export function computeNoteRevision(rawBytes) {
  return sha256Buffer(rawBytes);
}

export const GENERATIONS_FILE = ".iris-generations.json";
const counters = ["deleteGen", "cropGen", "thumbGen"];
const maxJournalBytes = 4096;

function generationsPath(root) {
  try {
    return managedPath(root, path.join(root, GENERATIONS_FILE));
  } catch {
    throw governanceError("UNSAFE_VAULT_ENTRY");
  }
}

export function readGenerations(vaultDir) {
  const file = generationsPath(path.resolve(vaultDir));
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return { schemaVersion: 1, deleteGen: 0, cropGen: 0, thumbGen: 0 };
  if (!stat.isFile() || stat.nlink !== 1n || physicalKey(fs.realpathSync.native(file)) !== physicalKey(file)) {
    throw governanceError("UNSAFE_VAULT_ENTRY");
  }
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw governanceError("UNSAFE_VAULT_ENTRY");
    }
    if (opened.size > maxJournalBytes) throw governanceError("GENERATIONS_INVALID");
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = fs.readSync(fd, bytes, used, bytes.length - used);
      if (!n) break;
      used += n;
    }
    if (used !== bytes.length - 1) throw governanceError("GENERATIONS_INVALID");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, used));
    const doc = JSON.parse(text);
    // Exactly four numeric fields; duplicate keys must not reset a counter.
    if (doc?.schemaVersion !== 1 || Object.keys(doc).length !== 4 || text.split(":").length !== 5 ||
        !counters.every(key => Number.isSafeInteger(doc[key]) && doc[key] >= 0)) {
      throw governanceError("GENERATIONS_INVALID");
    }
    return doc;
  } catch (err) {
    if (err.code === "UNSAFE_VAULT_ENTRY" || err.code === "ELOOP") throw governanceError("UNSAFE_VAULT_ENTRY");
    throw governanceError("GENERATIONS_INVALID");
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// The caller owns the whole synchronous IrisVault.withLock transaction. Never
// acquire a second lock, initialize a missing vault or replace corrupt state.
export function bumpGenerationLocked(vaultDir, field, { syncDir } = {}) {
  if (!counters.includes(field)) throw new InvalidParamsError("Invalid generation field");
  const root = path.resolve(vaultDir);
  requireVaultLock(root);
  const doc = readGenerations(root);
  if (doc[field] === Number.MAX_SAFE_INTEGER) throw governanceError("GENERATIONS_INVALID");
  doc[field]++;
  const file = generationsPath(root);
  try {
    atomicWriteFile(file, JSON.stringify(doc) + "\n", { durable: true, ...(syncDir && { syncDir }) });
  } catch (err) {
    // A directory fsync error happens *after* the rename; do not invite replay.
    throw governanceError("GENERATION_WRITE_FAILED", err.directorySyncFailed
      ? { [field]: doc[field], dirSyncFailed: true, retryable: false } : {});
  }
  return doc;
}

export const DELETE_TOKEN_TTL_MS = 120_000;
const maxTokens = 64;
const scope = ["physicalVaultKey", "vaultEpoch", "paneId", "sha256"];
const bindingKeys = [...scope, "noteRev", "blobIdentity"];
function completeBinding(value) {
  if (!value || Object.keys(value).length !== bindingKeys.length || !bindingKeys.every(key => Object.hasOwn(value, key))) return false;
  const { vaultEpoch, blobIdentity } = value;
  return Number.isSafeInteger(vaultEpoch) && vaultEpoch > 0 &&
    ["physicalVaultKey", "paneId", "sha256", "noteRev"].every(key => typeof value[key] === "string" && value[key].length > 0) &&
    ((typeof blobIdentity === "string" && blobIdentity.length > 0) ||
      (blobIdentity !== null && typeof blobIdentity === "object" && Object.keys(blobIdentity).length > 0));
}

export class DeleteTokenStore {
  #entries = [];
  #now;

  constructor({ now = () => performance.now() } = {}) { this.#now = now; }

  issue(binding, diskEpoch = binding?.vaultEpoch) {
    if (!completeBinding(binding)) throw governanceError("DELETE_TOKEN_INVALID");
    const now = this.#now();
    const token = randomBytes(32);
    const entry = { token, binding: structuredClone(binding), diskEpoch, expires: now + DELETE_TOKEN_TTL_MS };
    this.#entries = this.#entries.filter(row => row.expires > now);
    if (this.#entries.length >= maxTokens) this.#entries.shift();
    this.#entries.push(entry);
    return token.toString("hex");
  }

  #take(token) {
    if (typeof token !== "string" || !hex.test(token)) throw governanceError("DELETE_TOKEN_INVALID");
    const bytes = Buffer.from(token, "hex");
    let index = -1;
    for (const [i, entry] of this.#entries.entries()) {
      if (timingSafeEqual(bytes, entry.token)) index = i;
    }
    if (index === -1) throw governanceError("DELETE_TOKEN_INVALID");
    // Burn a matched token even on an expired, cross-pane or conflicting attempt.
    const [entry] = this.#entries.splice(index, 1);
    if (this.#now() >= entry.expires) throw governanceError("DELETE_TOKEN_EXPIRED");
    return entry;
  }

  // A confirmation cannot supply its own blob witness. Burn before any
  // busy check and compare the stored identity again under all three locks.
  consumeConfirmation(token, request, diskEpoch = request.vaultEpoch) {
    const { binding: stored, diskEpoch: previewEpoch } = this.#take(token);
    if (scope.some(key => stored[key] !== request[key])) throw governanceError("DELETE_TOKEN_INVALID");
    // Explicit roots have their own visible epoch. Still fence any change
    // to the persisted selection between preview and confirmation.
    if (diskEpoch !== previewEpoch) throw governanceError("VAULT_CHANGED");
    if (stored.noteRev !== request.expectedRev) throw governanceError("DELETE_CONFLICT");
    return stored.blobIdentity;
  }

  discard(token) {
    try { this.#take(token); } catch { /* already consumed, expired or unknown */ }
  }

  consume(token, binding) {
    const { binding: stored } = this.#take(token);
    if (!completeBinding(binding) || scope.some(key => stored[key] !== binding[key])) {
      throw governanceError("DELETE_TOKEN_INVALID");
    }
    if (stored.noteRev !== binding.noteRev || !isDeepStrictEqual(stored.blobIdentity, binding.blobIdentity)) {
      throw governanceError("DELETE_CONFLICT");
    }
    return true;
  }

  invalidateForSha(physicalVaultKey, sha256) {
    this.#entries = this.#entries.filter(({ binding }) =>
      binding.physicalVaultKey !== physicalVaultKey || binding.sha256 !== sha256);
  }

  clear() { this.#entries.length = 0; }
}
