// Only selected after negotiating the Apps extension. No model-tool argument
// inheritance, filesystem refs, queryIndex fallback, or text copies of payloads.
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  albumGroups, appAliases, appIndex, detailNodeIssuer, folderSorts, imageSorts, invalidateCatalog, listCatalog, matchesAppHeader,
  pillNameHint, resolveConversationNode,
} from "./app-catalog.mjs";
import { getAppImage, nativePreviewEligible, probeAppImage } from "./app-images.mjs";
import { beginUpload, cancelUpload, commitUpload, deleteUploadBusy, uploadRecoveryFields, uploadStats, writeChunk } from "./app-upload.mjs";
import { inspectDeleteCache, resolveCachePolicy, tryThumbLock } from "./cache-maintenance.mjs";
import { consumption, conversationField, conversationKey } from "./consumption.mjs";
import { cropEvidence } from "./crop-evidence.mjs";
import {
  configPathOf, gridSizes, needsAdoption, preferenceKeys, previewVault, readVaultEpoch, resolveConfig, updateConfig, withConfigLock,
} from "./config.mjs";
import { ALIASES_FILE, readAliases, setConversationAliasLocked } from "./conversation-aliases.mjs";
import {
  HISTORY_FILE, MAX_HISTORY_PER_CONVERSATION, clearConversationHistoryLocked, effectiveClearEpoch,
  historyItemKey, purgeShaFromHistoryLocked, readConversationHistory,
} from "./conversation-history.mjs";
import {
  DELETE_TOKEN_TTL_MS, DeleteTokenStore, GOVERNANCE_CAPABILITIES, MANAGE_INPUT_SCHEMA, METADATA_LIMITS,
  governanceError, governanceHandler, governanceReceiptFields,
  readGenerations, validateGovernanceArgs,
} from "./governance.mjs";
import { needsImageProbe, pixelOpsSupported } from "./headers.mjs";
import { droppedEvents, readOperations, recordResult, resultDiagnostics } from "./operation-log.mjs";
import { cancelSpeculativeForSha, hasForegroundForSha, pendingUnlockFor, PrewarmSession, revokePrewarm } from "./prewarm.mjs";
import { checkNode, InvalidParamsError, InvalidVaultEntryError, physicalKey, sha256Buffer, sourceFileIdentity, validateAppParameter } from "./shared.mjs";
import { IrisVault } from "./vault.mjs";

export const UI_EXTENSION = "io.modelcontextprotocol/ui";
export const AGY_EXTENSION = "com.google.antigravity/ui";
export const APP_RESOURCE = {
  uri: "ui://iris/app.html", name: "IRIS Vault", mimeType: "text/html;profile=mcp-app",
  _meta: { ui: { prefersBorder: false } },
};
const entrypoints = [
  { type: "aux_pane", title: "IRIS Vault", hideFloatingComposer: true },
  { type: "global", title: "IRIS Vault" },
];

export function readAppResource(uri) {
  if (uri !== APP_RESOURCE.uri) throw new InvalidParamsError("Unknown UI resource");
  const file = process.env.IRIS_APP_HTML || new URL("../assets/app.html", import.meta.url);
  const text = fs.readFileSync(file, "utf8");
  const { mimeType, _meta } = APP_RESOURCE;
  return { contents: [{ uri, mimeType, _meta, text }] };
}

const string = { type: "string", maxLength: 4096 };
const sha256 = { type: "string", pattern: "^[0-9a-f]{64}$" };
const uploadId = { type: "string", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$" };
const choice = (...values) => ({ type: "string", enum: values });
const integer = (minimum, maximum = Number.MAX_SAFE_INTEGER) => ({ type: "integer", minimum, maximum });
const offset = integer(0);
const object = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const region = object({ x: offset, y: offset, w: integer(1, 1800), h: integer(1, 1800) }, ["x", "y", "w", "h"]);
// A queue selection may span many 1:1 tiles. Unlike image.region, this
// describes the original requested rectangle, not an individual tile.
const selection = object({ x: offset, y: offset, w: integer(1), h: integer(1) }, ["x", "y", "w", "h"]);

function tool(name, description, inputSchema, readOnlyHint = true) {
  const ui = { visibility: ["app"] };
  if (name === "open") ui.resourceUri = APP_RESOURCE.uri;
  else inputSchema.properties.vaultEpoch ??= integer(1);
  const annotations = { readOnlyHint, ...(name === "manage" && { destructiveHint: true }) };
  return { name: "iris_app_" + name, description, inputSchema, annotations, _meta: { ui } };
}

export const APP_TOOLS = [
  tool("open", "Open IRIS Vault.", object({})),
  tool("settings", "Read preferences, preview a vault directory or update settings.", object({
    action: choice("get", "preview", "update"), expectedRevision: offset,
    vaultDir: { ...string, pattern: "\\S" }, createIfMissing: { type: "boolean" },
    locale: choice("auto", "zh", "en"), hoverDwellMs: { type: "integer", enum: [0, 200, 400, 800] },
    gridSizeGlobal: choice(...gridSizes), gridSizeAux: choice(...gridSizes), showSeconds: { type: "boolean" },
    onboardingDismissed: { type: "boolean" },
  }, ["action"]), false),
  tool("consumption", "Check delivered image and selection reads in this conversation.", object({
    vaultDir: { ...string, pattern: "\\S" },
    checkRecords: { type: "boolean" }, includeHistory: { type: "boolean" },
    items: { type: "array", minItems: 0, maxItems: 8, items: object({
      sha256: { type: "string", pattern: "^[0-9a-fA-F]{64}$" },
      region: { ...selection, type: ["object", "null"] },
    }, ["sha256", "region"]) },
  }, ["items"])),
  tool("list", "Browse the current conversation or the whole vault.", object({
    scope: choice("conversation", "all"), project: string, client: string, tag: string,
    noteStatus: choice("none", "overview", "verified-1:1"), query: string,
    view: choice("folders", "images"), nodeId: { type: "string", pattern: "^(?:root|[A-Za-z0-9_-]{24})$" },
    order: choice("asc", "desc"), searchIn: choice("metadata", "all"),
    snapshotId: { type: "string", pattern: "^[A-Za-z0-9_-]{24}$" }, refresh: { type: "boolean" },
    groupBy: choice(...albumGroups),
    sortBy: choice(...new Set([...imageSorts, ...folderSorts, "project"])), offset, limit: integer(1, 100),
  })),
  tool("detail", "Read metadata, sources and an observation page.", object({
    sha256, obsOffset: offset, obsLimit: integer(1, 100),
  }, ["sha256"])),
  tool("image", "Read a bounded image chunk.", object({
    sha256, tier: choice("thumb", "preview", "original", "region", "model"), region, offset,
    maxBytes: { ...integer(1, 524288), default: 524288 },
  }, ["sha256", "tier"])),
  tool("ingest_begin", "Reserve a lossless upload.", object({
    originalName: { ...string, minLength: 1, maxLength: 255, pattern: "^[^\\\\/:\\x00-\\x1f]+$" },
    bytes: integer(1, 100 * 1024 * 1024), via: choice("app-drop", "app-paste", "app-picker"),
    expectedSha256: sha256, lastModified: integer(0, 4102444799999),
  }, ["originalName", "bytes", "via"]), false),
  tool("ingest_chunk", "Append an ordered, checksummed chunk.", object({
    uploadId, offset, chunkSha256: sha256, base64: { type: "string", minLength: 4, maxLength: 1398104 },
  }, ["uploadId", "offset", "chunkSha256", "base64"]), false),
  tool("ingest_commit", "Verify and publish an upload.", object({ uploadId, expectedSha256: sha256 }, ["uploadId"]), false),
  tool("ingest_cancel", "Cancel an incomplete upload.", object({ uploadId }, ["uploadId"]), false),
  tool("reveal", "Reveal a vault original in the system file manager.", object({ sha256 }, ["sha256"]), false),
  tool("health", "Read aggregate health or explicitly verify the archive.", object({ mode: choice("summary", "verify") })),
  tool("logs", "Read newest operations first. Continue with nextCursor.", object({
    cursor: { type: "string", pattern: "^[a-f0-9-]{36}:[a-f0-9-]{36}$" },
    offset, limit: { ...integer(1, 200), default: 100 },
  })),
  tool("prewarm", "Replace this pane's speculative image cache requests.", object({
    paneId: { type: "string", pattern: "^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$" },
    revision: integer(1), waitForResult: { type: "boolean", enum: [true] },
    items: { type: "array", minItems: 0, maxItems: 8, items: object({
      sha256, region: { ...selection, type: ["object", "null"] }, attempt: integer(1),
    }, ["sha256", "region"]) },
  }, ["vaultEpoch", "paneId", "revision", "items"]), false),
  tool("manage", "Manage the current vault using an enabled App action.", MANAGE_INPUT_SCHEMA, false),
];

const schemas = new Map(APP_TOOLS.map(t => [t.name, t.inputSchema]));
export const isAppTool = name => schemas.has(name);
export function negotiatedAppTools(antigravity) {
  if (!antigravity) return APP_TOOLS;
  const [open, ...rest] = APP_TOOLS;
  return [{ ...open, _meta: { ...open._meta, [AGY_EXTENSION]: { entrypoints } } }, ...rest];
}

function errorResult(code, details = {}) {
  return { content: [], isError: true, structuredContent: { ok: false, error: { ...details, code } } };
}

function appFailure(name, err) {
  if (name === "iris_app_manage") {
    // Schema errors are raised before dispatch. Handler exceptions, including
    // validation failures within a transaction, must not echo free text.
    const status = { ...governanceReceiptFields(err), ...governanceReceiptFields(err?.details) };
    return errorResult(status.code ?? "APP_OPERATION_FAILED", status);
  }
  const status = uploadRecoveryFields(err.details ?? {});
  if (err.details?.recoveryRequired === true) status.recoveryRequired = true;
  if (err.details?.dirSyncFailed === true) status.dirSyncFailed = true;
  if (err instanceof InvalidParamsError && !Object.keys(status).length) throw err;
  if (name === "iris_app_list" && ["SNAPSHOT_EXPIRED", "CATALOG_CHANGED"].includes(err.code)) return errorResult(err.code);
  const code = status.code ?? uploadRecoveryFields(err).code ?? "APP_OPERATION_FAILED";
  if (name === "iris_app_image" && code === "IMAGE_UNSUPPORTED") {
    const { format, mimeType, width, height, bytes, exifOrientation, browserPreviewEligible } = err.details ?? {};
    return errorResult(code, { ...status, format, mimeType, width, height, bytes, exifOrientation,
      pixelOpsSupported: false, browserPreviewEligible: browserPreviewEligible === true });
  }
  return errorResult(code, status);
}

const wireBytes = (id, result) => Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id, result }));
const success = data => ({ content: [], structuredContent: { ok: true, data } });
const pageBudget = 256 * 1024;
export function serializeAppResult(name, data, id = null, meta, action) {
  // Classify by validated request action, never by flags in a preview result.
  // The closed write projection is small regardless of handler payload or id.
  if (name === "iris_app_manage" && governanceEvents.has(action)) {
    return success(governanceReceiptFields(data, action));
  }
  if (name === "iris_app_ingest_begin") {
    const { uploadId, offset, chunkBytes, maxChunkBytes, minChunkBytes } = data;
    data = { uploadId, offset, chunkBytes, maxChunkBytes, minChunkBytes, ...uploadRecoveryFields(data) };
  } else if (name === "iris_app_ingest_commit") {
    // Also project retained receipts when replayed from session.json.
    const { bytes, blobPath, deduplicated, seenCount, beginConversationId, attachAllowed, reason } = data;
    data = { ...uploadRecoveryFields(data), bytes, blobPath, deduplicated, seenCount,
      beginConversationId, attachAllowed, ...(reason && { reason }) };
  }
  const result = success(data);
  if (meta) result._meta = meta;
  if (name === "iris_app_open") {
    return Buffer.byteLength(JSON.stringify(result.structuredContent)) <= 512 ? result : errorResult("RESULT_TOO_LARGE");
  }
  // An id chosen by the client must never hide a completed side effect
  // (in particular the only uploadId that permits a receipt retry).
  if (name.startsWith("iris_app_ingest_") || name === "iris_app_reveal" ||
      (name === "iris_app_settings" && action === "update")) return result;
  const cap = name === "iris_app_image" ? 768 * 1024 : pageBudget;
  if (wireBytes(id, result) <= cap) return result;
  return errorResult(name === "iris_app_manage" && action === "previewDelete" ? "DELETE_PREVIEW_TOO_LARGE" : "RESULT_TOO_LARGE");
}

// Preserve whole rows whenever possible. An exceptionally large row must not
// strand the next page; signal the compact fallback instead of skipping it.
function pageRows(data, key, rows, start, limit, project, compact, id) {
  const out = data[key] = [];
  let room = pageBudget - wireBytes(id, success(data)) - 128;
  for (const row of rows.slice(start, start + limit)) {
    let value = project(row);
    let bytes = Buffer.byteLength(JSON.stringify(value)) + 1;
    if (bytes > room) {
      if (out.length) break;
      value = { ...compact(row), truncated: true };
      bytes = Buffer.byteLength(JSON.stringify(value)) + 1;
      if (bytes > room) throw Object.assign(new Error(), { code: "RESULT_TOO_LARGE" });
    }
    out.push(value);
    room -= bytes;
  }
  const end = start + out.length;
  return end < rows.length ? end : null;
}

function locate(vault, sha) {
  // Do not call resolveRef: a missing digest must never become a local filename.
  const item = appIndex(vault).items[sha];
  const blobPath = item && vault.absPath(item.blobRelPath);
  if (!blobPath || !checkNode(blobPath)) throw Object.assign(new Error(), { code: "IMAGE_NOT_FOUND" });
  return { item, blobPath };
}

// Very old, hand-edited or unusually busy records can exceed the budget
// before even one observation. Preserve the complete image header and a
// deterministic prefix of every collection and disclose all omitted counts.
function boundMetadata(data, id) {
  // Bound each replacement independently, even on a small page. Do not
  // present a partial array (or a split legacy multiline row) as editable.
  const flags = data.metadataTruncated = {};
  const omitted = {};
  const prefix = (text, n) => text.length <= n ? text : Array.from(text.slice(0, 2 * n)).slice(0, n).join("");
  for (const [key, { points, maxItems }] of Object.entries(METADATA_LIMITS)) {
    const value = data[key];
    if (maxItems) {
      let length = 0;
      for (const row of value) {
        if (length === maxItems || prefix(row, points) !== row || /[\r\n]/.test(row)) break;
        length++;
      }
      if (length < value.length) {
        omitted[key] = value.length - length;
        data[key] = value.slice(0, length);
      }
    } else data[key] = prefix(value, points);
    flags[key] = value !== data[key];
    if (flags[key]) data.truncated = true;
  }
  function boundRows(key, room) {
    const values = data[key];
    let length = 0;
    for (const row of values) {
      room -= Buffer.byteLength(JSON.stringify(row)) + 1;
      if (key === "verificationConversationIds") room -= Buffer.byteLength(JSON.stringify(data.verificationAliases[length])) + 1;
      if (room < 0) break;
      length++;
    }
    if (length === values.length) return;
    data.truncated = true;
    data[key] = values.slice(0, length);
    if (key === "verificationConversationIds") data.verificationAliases = data.verificationAliases.slice(0, length);
    omitted[key] = values.length - length;
  }
  // One byte plus (row + separator) per entry includes both array brackets.
  boundRows("sources", 96 * 1024 - 1);
  if (Object.keys(omitted).length) data.omitted = omitted;
  if (wireBytes(id, success(data)) <= pageBudget - 16384) return;
  data.truncated = true;
  data.omitted = omitted;
  data.aiTitle = prefix(data.aiTitle, METADATA_LIMITS.userTitle.points);
  // The two already bounded editable lists fit together in < 34 KiB even
  // with six-byte JSON escapes. Never budget them away due to large sources.
  for (const key of ["originalNames", "clients", "verificationConversationIds"]) boundRows(key, 16 * 1024);
}

const reservedNodeId = "_".repeat(24);
const linkedRow = row => !!row.conversationId?.trim();

async function detail(vault, { sha256, obsOffset = 0, obsLimit = 48 }, id, signal) {
  const { item, blobPath } = locate(vault, sha256);
  const { note: full, noteRev } = vault.loadNoteWithRevision(sha256, { forApp: true });
  if (!matchesAppHeader(full, item)) throw new Error("Inconsistent archive");
  // Only emptiness and the first distinct project matter. Check the entire
  // record, including rows that will not fit on this page.
  const linked = full.sources.some(linkedRow) || full.observations.some(linkedRow);
  const firstProject = item.projects.find(project => project.trim());
  const { observations, uploadCommits, unlinkedNodeId, ...note } = full;
  if (needsImageProbe(note.image)) {
    const { deleteGen } = readGenerations(vault.root);
    Object.assign(note.image, await probeAppImage(vault, item, signal));
    if (readGenerations(vault.root).deleteGen !== deleteGen) throw fault("IMAGE_NOT_FOUND");
  }
  const aliases = appAliases(vault);
  const named = ({ alias: ignored, nodeId: ignoredNode, ...row }) => {
    const alias = aliases.entries.get(row.conversationId);
    if (alias) row.alias = alias;
    if (linkedRow(row)) row.nodeId = reservedNodeId;
    return row;
  };
  const verificationConversationIds = [...new Set(observations.filter(o => o.level === "verified-1:1" && o.conversationId)
    .map(o => o.conversationId))];
  const data = {
    ...note, noteRev, recordId: recordId(vault, item), noteStatus: item.noteStatus, blobPath, blobUri: pathToFileURL(blobPath).href,
    aliasRevision: aliases.revision, sources: note.sources.map(named),
    ...(!linked && { unlinkedNodeId: reservedNodeId }),
    pixelOpsSupported: pixelOpsSupported(note.image), nativePreviewEligible: nativePreviewEligible(note.image),
    browserPreviewEligible: nativePreviewEligible(note.image),
    verificationConversationIds, verificationAliases: verificationConversationIds.map(id => aliases.entries.get(id) ?? null),
    obsOffset, obsTotal: observations.length,
  };
  boundMetadata(data, id);
  // Resolve filename provenance against the entire note, not the visible
  // prefix: a meaningful filename may follow thousands of placeholders.
  if (data.omitted?.originalNames) data.pillNameHint = pillNameHint(note);
  data.nextObsOffset = pageRows(data, "observations", observations, obsOffset, obsLimit, named,
    ({ id, level, recordedAt, region, text, conversationId, cropEvidence }) => {
      const row = named({ id, level, recordedAt, region, conversationId, ...(cropEvidence && { cropEvidence }),
        text: text.slice(0, 2048).replace(/[\uD800-\uDBFF]$/, ""),
        originalTextBytes: Buffer.byteLength(text),
      });
      // A legacy ID can itself exceed the page. Never give the user a
      // truncated value that looks like a copyable exact conversation ID.
      if (!conversationId || Buffer.byteLength(conversationId) > 4096) {
        delete row.conversationId;
        delete row.alias;
      }
      return row;
    }, id);
  // Allocate only retained addresses. Compact rows may hide an oversized
  // ID; their opaque navigation token still targets the exact original.
  const nodes = detailNodeIssuer(vault);
  if (!linked) data.unlinkedNodeId = nodes.unlinked(firstProject);
  for (const row of data.sources) if (row.nodeId) row.nodeId = nodes.conversation(row.conversationId);
  for (const [i, row] of data.observations.entries()) {
    if (row.nodeId) row.nodeId = nodes.conversation(observations[obsOffset + i].conversationId);
  }
  return data;
}

// A resident launcher must not retain a completed request through its listeners.
function ignoreLateLauncherError() {}

function reveal(vault, { sha256 }, { platform = process.platform, spawn = childProcess.spawn, timeoutMs = 3000 } = {}) {
  const { item, blobPath } = locate(vault, sha256);
  if (checkNode(blobPath)?.nlink !== 1) throw Object.assign(new Error(), { code: "REVEAL_FAILED" });
  const windows = platform === "win32", mac = platform === "darwin";
  const mode = windows || mac ? "select" : "folder";
  const [file, params] = windows ? ["explorer.exe", ["/select," + blobPath]] :
    mac ? ["/usr/bin/open", ["-R", blobPath]] : ["xdg-open", [path.dirname(blobPath)]];
  return new Promise((resolve, reject) => {
    let child, timer, settled = false;
    function finish(ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child) {
        child.off("spawn", onSpawn);
        child.off("exit", onExit);
        child.off("error", onError);
        child.on("error", ignoreLateLauncherError);
      }
      if (ok) resolve({ sha256: item.sha256, revealed: true, mode });
      else reject(Object.assign(new Error(), { code: "REVEAL_FAILED" }));
    }
    function onError() { finish(false); }
    function onExit(code, signal) { finish(!signal && (code === 0 || (windows && code === 1))); }
    function onSpawn() {
      // Explorer may hand off to an existing shell or keep the new window
      // alive. On POSIX a successful spawn alone says nothing about display
      // availability: require a zero exit, even for persistent launchers.
      clearTimeout(timer);
      timer = setTimeout(() => {
        finish(windows);
        child.unref();
      }, windows ? 350 : timeoutMs);
    }
    try {
      child = spawn(file, params, { shell: false, stdio: "ignore" });
    } catch {
      return finish(false);
    }
    timer = setTimeout(() => { finish(false); child.unref(); }, timeoutMs);
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("spawn", onSpawn);
  });
}

function thumbUsage(vault) {
  const dir = vault.thumbsDir;
  let bytes = 0;
  if (checkNode(vault.directory(dir), "dir")) {
    for (const name of fs.readdirSync(dir)) {
      if (name === ".cache.lock") continue;
      bytes += checkNode(vault.absPath(path.join(dir, name)))?.size ?? 0;
    }
  }
  return bytes;
}

function summary(vault) {
  const warnings = [];
  const measure = (label, fn, fallback = null) => {
    try { return fn(); } catch { warnings.push(label); return fallback; }
  };
  const pending = measure("PENDING_INVALID", () => vault.pendingFiles().length);
  if (pending) warnings.push("PENDING");
  for (const [name, dir] of [["VAULT_LOCK", vault.lockPath], ["UPLOAD_LOCK", path.join(vault.uploadsDir, ".upload.lock")],
    ["THUMB_LOCK", path.join(vault.thumbsDir, ".cache.lock")], ["LOG_LOCK", path.join(vault.logsDir, ".writer.lock")]]) {
    if (measure(name, () => checkNode(vault.directory(dir), "dir"))) warnings.push(name);
  }
  const rows = measure("INDEX_UNAVAILABLE", () => Object.values(vault.loadIndexRaw({ checkCrops: false }).items));
  const byNoteStatus = { none: 0, overview: 0, "verified-1:1": 0 };
  let totalBlobBytes = 0;
  for (const item of rows ?? []) {
    byNoteStatus[item.noteStatus]++;
    totalBlobBytes += item.bytes;
  }
  const uploads = measure("UPLOADS_UNAVAILABLE", () => uploadStats(vault), { activeUploads: null });
  if (uploads.expiredUploads || uploads.invalidUploads) warnings.push("UPLOADS_NEED_ATTENTION");
  const { cropsBytes, cropSlots } = vault.readCropUsage();
  if (cropSlots === null) warnings.push("CROPS_UNAVAILABLE");
  return {
    totalItems: rows?.length ?? null, totalBlobBytes: rows ? totalBlobBytes : null, byNoteStatus: rows ? byNoteStatus : null,
    cropsBytes, cropSlots, cachePolicy: vault.cachePolicy, thumbsBytes: measure("THUMBS_UNAVAILABLE", () => thumbUsage(vault)),
    ...uploads, pending, warnings, droppedEvents,
  };
}

// Include unindexed pairs and pending intents, even malformed ones. Hash only
// metadata (never atime) in stable order; the audit itself reads the contents.
const auditStat = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
function auditFiles(vault) {
  const digest = createHash("sha256");
  function visit(file, descend = true) {
    const s = auditStat(file);
    digest.update(JSON.stringify([file, s && [s.dev, s.ino, s.mode, s.nlink, s.size, s.mtimeNs, s.ctimeNs].join(":")]));
    if (!descend || !s?.isDirectory() || s.isSymbolicLink()) return;
    for (const name of fs.readdirSync(vault.directory(file)).sort()) {
      visit(path.join(file, name), file !== vault.pendingDir);
    }
  }
  try {
    visit(vault.blobsDir);
    visit(vault.notesDir);
    visit(vault.pendingDir);
    visit(vault.indexPath, false);
    visit(path.join(vault.root, ALIASES_FILE), false);
    visit(path.join(vault.root, HISTORY_FILE), false);
  } catch { throw fault("VERIFY_BUSY"); } // No reliable snapshot.
  return digest.digest("hex");
}

function auditRoot(vault, initial) {
  let root;
  try { root = auditStat(vault.directory(vault.root)); }
  catch { throw fault("VAULT_CHANGED"); }
  // A replacement directory can have the same canonical path. A missing
  // root is also a stable state: the core will report VAULT_NOT_FOUND.
  const id = root && [root.dev, root.ino].join(":");
  if (initial && initial.id !== id) throw fault("VAULT_CHANGED");
  const stamp = root && [root.mtimeNs, root.ctimeNs].join(":");
  // Root timestamps also catch a lock created and removed between probes.
  if (auditStat(vault.lockPath) || (initial && initial.stamp !== stamp)) throw fault("VERIFY_BUSY");
  return { id, stamp };
}

function checkAuditSelection(state, config, options) {
  let active;
  try { active = resolveConfig({ ...options, adopt: false, recover: true }); }
  catch { throw fault("VAULT_CHANGED"); }
  if (state.retired || active.physicalKey !== state.key || active.vaultEpoch !== config.vaultEpoch ||
      physicalKey(active.configPath) !== physicalKey(config.configPath)) throw fault("VAULT_CHANGED");
}

const verifying = new Set();
async function verify(vault, state, config, configOptions) {
  if (verifying.has(vault.physicalKey)) throw fault("VERIFY_BUSY");
  const root = auditRoot(vault);
  verifying.add(vault.physicalKey);
  try {
    const before = auditFiles(vault);
    await yieldTurn();
    checkAuditSelection(state, config, configOptions);
    auditRoot(vault, root);
    const result = vault.verifyReadOnly();
    auditRoot(vault, root);
    if (auditFiles(vault) !== before) throw fault("VERIFY_BUSY");
    const { errors, warnings, temporaryFiles, ...stats } = result;
    return {
      ...stats, errors: errors.slice(0, 100), warnings: warnings.slice(0, 100),
      errorCount: errors.length, warningCount: warnings.length, temporaryFileCount: temporaryFiles.length,
    };
  } finally {
    verifying.delete(vault.physicalKey);
    // Fence even a failed audit: a simultaneous switch takes precedence
    // over a busy or inconsistent result from the previously selected vault.
    checkAuditSelection(state, config, configOptions);
    auditRoot(vault, root);
  }
}

const operations = new Map([
  ["iris_app_ingest_commit", "ingest.commit"], ["iris_app_ingest_cancel", "ingest.cancel"], ["iris_app_reveal", "reveal"],
]);
const governanceEvents = new Map([
  ["setAlias", "alias.set"], ["patchMetadata", "metadata.patch"],
  ["confirmDelete", "record.delete"], ["clearCache", "cache.clear"], ["clearHistory", "history.clear"],
]);

// Config -> vault is the same lock order as prewarm publication. Recheck
// selection under the config lock and hold it through the synchronous write.
function withSelection(vault, { configOptions, state }, write) {
  return withConfigLock(current => {
    if (observe(current) !== state || current.physicalKey !== vault.physicalKey) throw fault("VAULT_CHANGED");
    return write();
  }, configOptions);
}

function previewDelete(vault, { action, vaultEpoch, paneId, sha256 }, { deleteTokens, id, config }) {
  if (!checkNode(vault.root, "dir")) throw governanceError("IMAGE_NOT_FOUND");
  const { item, note, noteRev, blobIdentity } = vault.readDeleteTarget(sha256);
  const { protectedCropCount, protectedCropRetryAfterMs } = inspectDeleteCache(vault, sha256);
  const aliases = readAliases(vault.root);
  if (!aliases.ok) throw governanceError("ALIASES_INVALID");
  const ids = new Set();
  for (const rows of [note.sources, note.observations]) {
    for (const { conversationId } of rows) if (conversationId?.trim()) ids.add(conversationId);
  }
  const conversationIds = [...ids];
  const { bytes, width, height } = note.image;
  const data = {
    ok: true, action, sha256, shortId: sha256.slice(0, 8), confirmShortId: sha256.slice(0, 12), bytes, width, height,
    recordId: recordId(vault, item),
    userTitle: note.userTitle, aiTitle: note.aiTitle, originalNames: note.originalNames, projects: note.projects,
    conversationIds, conversationAliases: conversationIds.map(key => aliases.entries.get(key) ?? null),
    sourceCount: note.sources.length, observationCount: note.observations.length, noteStatus: item.noteStatus,
    protectedCropCount, protectedCropRetryAfterMs, noteRev, confirmToken: "0".repeat(64), expiresInMs: DELETE_TOKEN_TTL_MS,
  };
  // Charge the entire escaped frame, including the real RPC id. Do not even
  // issue a capability (or evict one) for a preview that cannot be delivered.
  if (wireBytes(id ?? null, success(data)) > pageBudget) throw governanceError("DELETE_PREVIEW_TOO_LARGE");
  data.confirmToken = deleteTokens.issue({
    physicalVaultKey: vault.physicalKey, vaultEpoch, paneId, sha256, noteRev, blobIdentity,
  }, config.vaultEpoch);
  return data;
}

function requireIdle(vault, sha256) {
  if (hasForegroundForSha(vault.physicalKey, sha256) || deleteUploadBusy(vault, sha256)) {
    throw governanceError("DELETE_BUSY");
  }
}

function confirmDelete(vault, args, context) {
  const { action, sha256, expectedRev, confirmToken } = args;
  const { deleteTokens, config, configOptions, state, evidenceTracker, onDeleteStep } = context;
  const key = vault.physicalKey;
  const blobIdentity = deleteTokens.consumeConfirmation(confirmToken, { ...args, physicalVaultKey: key }, config.vaultEpoch);
  cancelSpeculativeForSha(key, sha256);
  requireIdle(vault, sha256);
  if (!checkNode(vault.root, "dir")) throw governanceError("DELETE_CONFLICT");
  if (checkNode(vault.directory(vault.lockPath), "dir")) throw governanceError("DELETE_BUSY");
  let bytes;
  const selection = { state, configOptions: { ...configOptions, adopt: false } };
  const receipt = withSelection(vault, selection, () => vault.withLock(() => {
    const deleted = tryThumbLock(vault, () => {
      const current = resolveConfig(selection.configOptions);
      if (current.physicalKey !== key || current.vaultEpoch !== config.vaultEpoch || observe(current) !== state) {
        throw governanceError("VAULT_CHANGED");
      }
      requireIdle(vault, sha256);
      return vault.deleteLocked({ sha256, expectedRev, blobIdentity }, {
        onStep: onDeleteStep, onChecked: item => { bytes = item.bytes; },
      });
    });
    if (deleted?.deleteCommitted === true && !deleted.pendingRecovery) {
      try { purgeShaFromHistoryLocked(vault.root, sha256); } catch { /* optional companion */ }
    }
    return deleted;
  }, { createRoot: false, beforeUnlock: () => onDeleteStep?.("beforeUnlock") }));

  // The blob unlink is final even when a subsequent cleanup or unlock
  // failed. Fence delayed deliveries synchronously, before yielding to JS.
  if (receipt.deleteCommitted) {
    invalidateCatalog(key, { keepNodes: true });
    deleteTokens.invalidateForSha(key, sha256);
    consumption.invalidateForSha(key, sha256);
    cropEvidence.invalidateForSha(key, sha256);
    if (evidenceTracker && evidenceTracker !== cropEvidence) {
      try { evidenceTracker.invalidateForSha?.(key, sha256); } catch { /* optional tracker */ }
    }
  }
  return { ...receipt, ok: true, action, sha256, bytes };
}

const defaultGovernanceHandlers = {
  previewDelete, confirmDelete,
  clearHistory(vault, { scope }, context) {
    const { conversationId } = context;
    if (scope === "current" && !conversationId) throw governanceError("CONVERSATION_REQUIRED");
    if (!checkNode(vault.root, "dir")) throw fault("VAULT_NOT_FOUND");
    return withSelection(vault, context, () => vault.withLock(() => {
      const hide = () => consumption.clearHistory(vault.physicalKey, scope === "current" ? conversationId : null);
      try {
        const receipt = clearConversationHistoryLocked(vault.root, { scope, conversationId });
        hide();
        return receipt;
      } catch (err) {
        if (err.code === "HISTORY_WRITE_FAILED" && err.details?.committed === true) hide();
        throw err;
      }
    }, { createRoot: false }));
  },
  clearCache(vault, { target }, context) {
    if (!checkNode(vault.root, "dir")) throw fault("VAULT_NOT_FOUND");
    return withSelection(vault, context, () => vault.clearCache({ target }));
  },
  patchMetadata(vault, args, context) {
    if (!checkNode(vault.root, "dir")) throw fault("IMAGE_NOT_FOUND");
    return withSelection(vault, context, () => vault.patchMetadataManual(args));
  },
  setAlias(vault, { action, nodeId, expectedAliasRevision, label }, context) {
    if (!checkNode(vault.root, "dir")) throw fault("INVALID_ALIAS_NODE");
    return withSelection(vault, context, () => vault.withLock(() => {
      const conversationId = resolveConversationNode(vault, nodeId);
      const receipt = setConversationAliasLocked(vault.root, { conversationId, expectedAliasRevision, label });
      return { ok: true, action, nodeId, ...receipt };
    }, { createRoot: false }));
  },
};

function run(vault, name, args, conversationId, id, signal, launcher, { state, config, thumbGen, deleteGen }, configOptions) {
  switch (name) {
    case "iris_app_list": {
      // Charge witnesses to the same frame as the row. Never stat the
      // whole library for a page or attach a witness to a directory.
      const pin = project => row => {
        const value = project(row);
        if (row.item) value.recordId = recordId(vault, row.item);
        return value;
      };
      return listCatalog(vault, args, conversationId, signal, (data, rows, start, limit, project, compact) =>
        pageRows(data, "items", rows, start, limit, pin(project), pin(compact), id));
    }
    case "iris_app_detail": return detail(vault, args, id, signal);
    case "iris_app_image": return getAppImage(vault, args, signal, thumbGen, deleteGen);
    case "iris_app_ingest_begin": return beginUpload(vault, args, conversationId);
    case "iris_app_ingest_chunk": return writeChunk(vault, args);
    case "iris_app_ingest_commit": return commitUpload(vault, args, conversationId);
    case "iris_app_ingest_cancel": return cancelUpload(vault, args);
    case "iris_app_reveal": return reveal(vault, args, launcher);
    case "iris_app_health": return args.mode === "verify" ? verify(vault, state, config, configOptions) : summary(vault);
    case "iris_app_logs": return readOperations(vault, args);
    default: throw new InvalidParamsError("Unknown App tool");
  }
}

function validateRequest(name, args) {
  if (!schemas.has(name)) throw new InvalidParamsError("Unknown App tool");
  validateAppParameter(args, schemas.get(name), name);
  if (name === "iris_app_prewarm" && Buffer.byteLength(JSON.stringify(args)) > 4096) {
    throw new InvalidParamsError("Prewarm request exceeds 4 KiB");
  }
  if (name === "iris_app_settings") {
    const { action, vaultEpoch, ...values } = args;
    const hasDir = Object.hasOwn(values, "vaultDir");
    const valid = action === "get" ? !Object.keys(values).length :
      action === "preview" ? hasDir && Object.keys(values).length === 1 :
      values.expectedRevision !== undefined && (hasDir || preferenceKeys.some(key => Object.hasOwn(values, key))) &&
        (hasDir || values.createIfMissing === undefined);
    if (!valid) throw new InvalidParamsError("Invalid settings action parameters");
  }
  if (name === "iris_app_logs" && args.cursor && args.offset !== undefined) {
    throw new InvalidParamsError("Use cursor or offset, not both");
  }
  if (name === "iris_app_image" && (args.tier === "region") !== !!args.region) {
    throw new InvalidParamsError("region is required only for the region tier");
  }
}

const fault = code => Object.assign(new Error(code), { code });

// Sessions sharing a preference file share cancellation, not an IrisVault.
// Explicit and environment overrides are independent of preference switches.
// The durable epoch also catches A -> B -> A in another stdio process.
const generations = new Map();
function observe(config) {
  const { configPath, physicalKey: key, overridden, vaultEpoch } = config;
  const scope = JSON.stringify([physicalKey(configPath), overridden ? key : null]);
  let state = generations.get(scope);
  if (state && (state.key !== key || (!overridden && state.diskEpoch !== vaultEpoch))) {
    state.retired = true;
    revokePrewarm(state.key);
    invalidateCatalog(state.key);
    for (const controller of state.readers) controller.abort(fault("VAULT_CHANGED"));
  }
  if (!state || state.retired) {
    const epoch = Math.max(overridden ? 1 : vaultEpoch, state ? state.epoch + 1 : 1);
    state = { key, epoch, diskEpoch: vaultEpoch, readers: new Set(), retired: false };
    generations.set(scope, state);
  }
  return state;
}

function bind(args, options, name) {
  const diagnostic = name === "iris_app_health" && args.mode !== "verify";
  const config = resolveConfig(diagnostic ? { ...options, recover: true } : options);
  if (diagnostic && config.vaultError) checkCropDiagnostic(config);
  const state = observe(config);
  if (args.vaultEpoch !== undefined && args.vaultEpoch !== state.epoch) throw fault("VAULT_CHANGED");
  // The stdio image queue can outlive a clear before dispatching a worker.
  if (name === "iris_app_image" || name === "iris_app_detail") {
    const { thumbGen, deleteGen } = readGenerations(config.root);
    return { config, state, thumbGen, deleteGen };
  }
  return { config, state };
}

function isStale(state, config, configOptions) {
  if (state.retired) return true;
  if (config?.overridden) return false;
  let disk;
  try { disk = readVaultEpoch(config.configPath, configOptions); } catch { return true; }
  if (disk.epoch !== state.diskEpoch) {
    state.retired = true;
    revokePrewarm(state.key);
    invalidateCatalog(state.key);
    for (const controller of state.readers) controller.abort(fault("VAULT_CHANGED"));
    return true;
  }
  return false;
}

function beforeSwitch(current) {
  revokePrewarm(current.physicalKey);
  if (verifying.has(current.physicalKey)) throw fault("VAULT_BUSY");
  let rootStat;
  try { rootStat = fs.lstatSync(current.root, { throwIfNoEntry: false }); }
  catch { throw fault("VAULT_BUSY"); }
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
  const vault = new IrisVault(current.root);
  let lockStat;
  try { lockStat = fs.lstatSync(vault.lockPath, { throwIfNoEntry: false }); }
  catch { throw fault("VAULT_BUSY"); }
  if (lockStat && lockStat.isDirectory() && !lockStat.isSymbolicLink()) throw fault("VAULT_BUSY");
  let uploadsStat;
  try { uploadsStat = fs.lstatSync(vault.uploadsDir, { throwIfNoEntry: false }); }
  catch { throw fault("VAULT_BUSY"); }
  if (!uploadsStat) return;
  // A deterministically corrupt managed node (e.g. .uploads replaced by a regular file)
  // cannot host active uploads and must remain recoverable via Settings.
  if (uploadsStat.isSymbolicLink() || !uploadsStat.isDirectory()) return;
  let uploadLockStat;
  try { uploadLockStat = fs.lstatSync(path.join(vault.uploadsDir, ".upload.lock"), { throwIfNoEntry: false }); }
  catch { throw fault("VAULT_BUSY"); }
  if (uploadLockStat && uploadLockStat.isDirectory() && !uploadLockStat.isSymbolicLink()) throw fault("VAULT_BUSY");
  let stats;
  try { stats = uploadStats(vault); } catch { throw fault("VAULT_BUSY"); }
  if (stats.activeUploads || stats.unreadableUploads) throw fault("VAULT_BUSY");
}

function settings(args, options) {
  const { action, vaultEpoch, ...patch } = args;
  const { config, state } = bind(args, { ...options, recover: true, adopt: action === "get" });
  if (action === "preview") return previewVault(args.vaultDir, options);
  const result = action === "get" ? config : updateConfig(patch, {
    ...options, beforeSwitch,
    beforeUpdate(current) { if (observe(current) !== state) throw fault("VAULT_CHANGED"); },
  });
  return {
    revision: result.revision, vaultEpoch: observe(result).epoch,
    vaultDir: result.root, vaultSource: result.source, vaultOverridden: result.overridden,
    cachePolicy: resolveCachePolicy(options),
    locale: result.locale, hoverDwellMs: result.hoverDwellMs, reloadRequired: !!result.reloadRequired,
    gridSizeGlobal: result.gridSizeGlobal, gridSizeAux: result.gridSizeAux, showSeconds: result.showSeconds,
    onboardingDismissed: Boolean(result.onboardingDismissed),
    ...(result.vaultError && { vaultError: result.vaultError.code ?? "VAULT_INVALID" }),
    ...(result.lockReleased === false && {
      lockReleased: false, lockRecovery: result.lockRecovery ?? "offline-lock-recovery", retryable: false,
    }),
    ...(result.dirSyncFailed && { dirSyncFailed: true }),
  };
}

const healthRead = name => name === "iris_app_health" || name === "iris_app_logs";

// Config normally rejects unsafe managed directories. Allow summary to
// diagnose crops/ only after root and config boundary checks succeeded.
function checkCropDiagnostic({ root, vaultError }) {
  const cause = vaultError.cause ?? vaultError;
  const crops = path.join(root, "crops");
  if (cause.path === crops) return; // lstat of crops/ itself failed.
  if (cause.code !== "VAULT_INVALID") throw vaultError;
  const stat = fs.lstatSync(crops, { throwIfNoEntry: false });
  if (!stat || (stat.isDirectory() && !stat.isSymbolicLink())) throw vaultError;
}

// Capture the identity before the stdio queue. Delay *only* the work, including
// reporting any binding failure (a cancelled job may never get a slot).
export function acceptAppRead(name, args = {}, options) {
  try {
    validateRequest(name, args);
    return { ...bind(args, { ...options, adopt: false }, name), needsAdopt: !healthRead(name) && needsAdoption(options) };
  } catch (error) { return { error }; }
}

const defaultPrewarm = new PrewarmSession();
const defaultDeleteTokens = new DeleteTokenStore();

// Unlike a note revision this witness survives title edits, but not deletion
// and a fresh import of the same bytes. Never send paths or inode numbers.
function recordId(vault, item) {
  if (!item) return null;
  try {
    const identity = sourceFileIdentity(vault.absPath(item.blobRelPath), item.bytes);
    return sha256Buffer(JSON.stringify([vault.physicalKey, item.sha256, identity]));
  } catch (err) {
    if (err.code === "ENOENT" || err instanceof InvalidVaultEntryError) return null;
    throw err;
  }
}

// Older indexes may have retained a full path instead of a display name.
// win32 accepts both slash styles, including paths from a different host.
function historyLabel(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return path.win32.isAbsolute(text) || /^file:\/\//i.test(text) ? path.win32.basename(text) : value;
}

function historyRow({ sha256, region, consumedAt }, item) {
  const hint = item.pillNameHint;
  return {
    sha256, region, consumedAt,
    userTitle: historyLabel(item.userTitle), aiTitle: historyLabel(item.aiTitle),
    originalNames: Array.isArray(item.originalNames) ? item.originalNames.slice(0, 3).map(historyLabel) : [],
    pillNameHint: hint && typeof hint === "object" ? {
      nameKind: historyLabel(hint.nameKind), title: historyLabel(hint.title),
      ...(hint.filenameTitle === true && { filenameTitle: true }),
    } : historyLabel(hint),
    width: item.width, height: item.height, format: item.format, bytes: item.bytes,
    firstSeenAt: item.firstSeenAt ?? null, fileMtime: item.fileMtime ?? null,
    pixelOpsSupported: needsImageProbe(item) ? null : pixelOpsSupported(item),
    browserPreviewEligible: nativePreviewEligible(item),
  };
}

function sentHistory(vault, conversationId) {
  let disk;
  try { disk = readConversationHistory(vault.root); }
  catch (err) {
    if (err.code === "UNSAFE_VAULT_ENTRY") throw err;
    throw fault("HISTORY_UNREADABLE");
  }
  const limit = MAX_HISTORY_PER_CONVERSATION;
  if (!disk.ok) return consumption.history(vault.physicalKey, conversationId, limit);
  // Missing on healthy disk means cleared or evicted. Only an unpersisted
  // delivery captured at or above the current clear floor may supplement it.
  const floor = effectiveClearEpoch(disk, conversationId);
  const entries = new Map();
  for (const entry of disk.conversations.get(conversationId)?.entries ?? []) entries.set(historyItemKey(entry), entry);
  for (const entry of consumption.history(vault.physicalKey, conversationId, limit, { includePersisted: false })) {
    if (entry.clearEpoch < floor) continue;
    const key = historyItemKey(entry);
    if ((entries.get(key)?.consumedAt ?? -1) < entry.consumedAt) entries.set(key, entry);
  }
  // Stable sort preserves the tracker's descending start order for memory ties.
  return [...entries.values()].sort((a, b) => b.consumedAt - a.consumedAt).slice(0, limit);
}

// Both opt-ins share a single read-only index snapshot and deletion fence.
function consumptionDetails(vault, { items, checkRecords, includeHistory }, conversationId, id) {
  const key = vault?.physicalKey ?? null;
  const result = consumption.query(key, conversationId, items);
  const meta = { [conversationField]: conversationId, ...(key && { "agy-iris/vault": sha256Buffer(key) }) };
  const reply = () => serializeAppResult("iris_app_consumption", result, id, meta);
  const withHistory = includeHistory === true && conversationId;
  if (!checkRecords && !withHistory) return reply();
  const { deleteGen } = readGenerations(vault.root);
  const entries = withHistory ? sentHistory(vault, conversationId) : null;
  const index = checkRecords || entries?.length ? appIndex(vault) : null;
  if (checkRecords) {
    result.deleteGen = deleteGen;
    result.recordIds = items.map(({ sha256 }) => recordId(vault, index.items[sha256.toLowerCase()]));
  }
  if (entries) {
    result.history = [];
    let room = pageBudget - 512 - wireBytes(id ?? null, { ...success(result), _meta: meta });
    for (const entry of entries) {
      const item = index.items[entry.sha256];
      if (!item) continue;
      const row = historyRow(entry, item);
      const bytes = Buffer.byteLength(JSON.stringify(row)) + (result.history.length ? 1 : 0);
      if (bytes > room) break;
      result.history.push(row);
      room -= bytes;
    }
  }
  vault.assertNoDeletePending();
  if (deleteGen !== readGenerations(vault.root).deleteGen) throw fault("CATALOG_CHANGED");
  return reply();
}

export async function executeAppTool(name, args = {}, {
  meta, id, antigravity, version = "0.5.4", signal, binding, configOptions, launcher, prewarm = defaultPrewarm,
  governanceHandlers = defaultGovernanceHandlers, deleteTokens = defaultDeleteTokens, onDeleteStep, evidenceTracker,
} = {}) {
  const manage = name === "iris_app_manage";
  if (manage) {
    args = validateGovernanceArgs(args);
    // Queued read bindings and externally supplied HTML never grant write authority.
    binding = undefined;
    if (process.env.IRIS_APP_HTML) return errorResult("GOVERNANCE_DISABLED");
  } else if (!binding) validateRequest(name, args);
  const action = args?.action;
  const raw = meta?.[conversationField];
  const conversationId = conversationKey(raw);
  const event = manage ? governanceEvents.get(action) :
    name === "iris_app_health" && args.mode === "verify" ? "verify" : operations.get(name);
  const started = performance.now();
  let vault, data, failure, reader, state;
  const cancel = () => reader.abort(signal.reason);
  try {
    const cfgKey = physicalKey(configPathOf(configOptions));
    if (name === "iris_app_open") {
      const openUnlock = pendingUnlockFor(cfgKey);
      if (openUnlock) await openUnlock;
      const current = bind(args, { ...configOptions, recover: true });
      // A focus/visibility check in an idle peer should retire its "ready"
      // badges too, without submitting a new speculative job. This optional
      // hint must not prevent opening Settings to diagnose an invalid vault.
      let cropGen, deleteGen;
      if (!current.config.vaultError) {
        try { ({ cropGen, deleteGen } = readGenerations(current.config.root)); } catch { /* diagnostic open */ }
      }
      return serializeAppResult(name, { version, appProtocol: 1,
        surfaceHints: antigravity ? entrypoints.map(e => e.type) : [], conversationId,
        vaultEpoch: current.state.epoch, settingsRevision: current.config.revision,
        capabilities: { settings: true } }, id, { "agy-iris/prewarm": 1, "agy-iris/prewarm-result": 1,
        ...(cropGen && { "agy-iris/crop-gen": cropGen }),
        ...(deleteGen !== undefined && { "agy-iris/delete-gen": deleteGen }),
        "agy-iris/governance": GOVERNANCE_CAPABILITIES(governanceHandlers) });
    }
    if (name === "iris_app_prewarm") {
      const bound = bind(args, { ...configOptions, adopt: false });
      const pending = prewarm.replace({ ...bound, options: configOptions }, args, signal);
      if (pending && args.waitForResult && args.items.length) {
        const result = await pending;
        // Re-verify bound physical root and persisted epoch before returning
        // states so cross-process A→B→A switches never leak old-epoch results.
        let valid = !isStale(bound.state, bound.config, configOptions);
        if (valid) {
          try {
            const fresh = resolveConfig({ ...configOptions, adopt: false });
            valid = fresh.physicalKey === bound.config.physicalKey && observe(fresh) === bound.state;
          } catch { valid = false; }
        }
        // Project by position only: never expose worker or cache diagnostics.
        if (valid && result?.revision === args.revision && Array.isArray(result.states) &&
            result.states.length === args.items.length &&
            result.states.every(state => ["ready", "cold", "direct", "skip"].includes(state))) {
          return success({ accepted: true, revision: args.revision, states: result.states });
        }
      }
      return success({ accepted: true });
    }
    if (name === "iris_app_consumption") {
      if (binding?.error) throw binding.error;
      const effectiveOpts = args.vaultDir !== undefined ? { ...configOptions, vaultDir: args.vaultDir } : configOptions;
      binding ??= bind(args, { ...effectiveOpts, adopt: false });
      state = binding.state;
      if (isStale(state, binding.config, effectiveOpts)) throw fault("VAULT_CHANGED");
      // Bind the reply to its actual host context, not the context the UI
      // saw before an asynchronous call. Do not expose the vault path.
      const selection = conversationId || args.checkRecords ? new IrisVault(binding.config.root) : null;
      selection?.assertNoDeletePending();
      return consumptionDetails(selection, args, conversationId, id);
    }
    if (name === "iris_app_settings") {
      // Jointly drain both config and active vault unlock barriers in a loop
      // so interleaved dual-lock retries never fall into synchronous Atomics.wait.
      for (;;) {
        let vaultKey = null, probeFailed = false;
        try { vaultKey = resolveConfig({ ...configOptions, adopt: false, recover: true })?.physicalKey ?? null; }
        catch { probeFailed = true; }
        const wait = probeFailed ? pendingUnlockFor() : pendingUnlockFor(cfgKey, vaultKey);
        if (!wait) break;
        await wait;
      }
      return serializeAppResult(name, settings(args, configOptions), id, undefined, action);
    }
    if (binding?.error) throw binding.error;
    // Capture read-only accepted identity BEFORE awaiting any unlock barrier so
    // requests that omit optional vaultEpoch can never be redirected to a new vault.
    const accepted = binding ?? bind(args, { ...configOptions, adopt: false }, name);
    const handler = manage && governanceHandler(governanceHandlers, action);
    if (manage && !handler) return errorResult("UNSUPPORTED_ACTION");
    const acceptedKey = accepted.state.key, acceptedEpoch = accepted.state.epoch;
    const mustAdopt = !healthRead(name) && !(manage && (action === "previewDelete" || action === "confirmDelete")) &&
      (binding ? binding.needsAdopt : needsAdoption(configOptions));
    for (;;) {
      const wait = pendingUnlockFor(cfgKey, acceptedKey);
      if (!wait) break;
      await wait;
    }
    binding = mustAdopt ? bind(args, configOptions) : accepted;
    state = binding.state;
    if (state.key !== acceptedKey || state.epoch !== acceptedEpoch || isStale(state, binding.config, configOptions)) {
      throw fault("VAULT_CHANGED");
    }
    for (;;) {
      const bothWait = pendingUnlockFor(cfgKey, state.key);
      if (!bothWait) break;
      await bothWait;
    }
    if (state.key !== acceptedKey || state.epoch !== acceptedEpoch || isStale(state, binding.config, configOptions)) {
      throw fault("VAULT_CHANGED");
    }
    if (manage && process.env.IRIS_APP_HTML) return errorResult("GOVERNANCE_DISABLED");
    vault = IrisVault.forRequest(binding.config.root, configOptions);
    if (vault.physicalKey !== state.key) throw fault("VAULT_CHANGED");
    vault.vaultEpoch = state.epoch;
    if (["iris_app_list", "iris_app_image", "iris_app_detail"].includes(name)) {
      signal?.throwIfAborted();
      reader = new AbortController();
      state.readers.add(reader);
      signal?.addEventListener("abort", cancel, { once: true });
    }
    const execute = () => run(vault, name, args, conversationId, id, reader?.signal ?? signal, launcher, accepted, configOptions);
    if (manage) {
      // Handlers own the synchronous transaction and authoritative revision checks.
      // Only the host, never the action arguments, can select a conversation.
      data = await handler(vault, args, { deleteTokens, configOptions, state, config: binding.config, id, onDeleteStep,
        evidenceTracker, conversationId });
    } else if (name === "iris_app_ingest_begin") {
      // Lock order: config -> admission. The durable session then blocks a
      // switch until cancellation, expiration or a completed commit receipt.
      data = withConfigLock(current => {
        if (observe(current) !== state) throw fault("VAULT_CHANGED");
        return execute();
      }, configOptions);
      // Preempt pure-prewarm computations on this vault immediately so uploads
      // never compete for CPU/disk, while preserving P0 model-joined flights.
      revokePrewarm(state.key);
    } else data = await execute();
    if (reader && isStale(state, binding.config, configOptions)) throw fault("VAULT_CHANGED");
    if (reader && accepted.deleteGen !== undefined && readGenerations(vault.root).deleteGen !== accepted.deleteGen) {
      throw fault("IMAGE_NOT_FOUND");
    }
    return serializeAppResult(name, data, id, undefined, action);
  } catch (err) {
    if (manage && (action === "confirmDelete" || action === "previewDelete")) {
      if (action === "confirmDelete") deleteTokens.discard(args.confirmToken);
      if (err instanceof InvalidVaultEntryError || ["CACHE_UNSAFE", "VAULT_INVALID", "ELOOP", "ENOTDIR"].includes(err.code)) {
        err = governanceError("UNSAFE_VAULT_ENTRY", err.details);
      } else if (err.code === "CACHE_BUSY") err = governanceError("DELETE_BUSY", err.details);
    }
    failure = err;
    if (reader && (state.retired || isStale(state, binding?.config, configOptions))) return errorResult("VAULT_CHANGED");
    return appFailure(name, err);
  } finally {
    if (reader) {
      signal?.removeEventListener("abort", cancel);
      state.readers.delete(reader);
    }
    if (event && vault) recordResult(vault, event, started, data, failure, {
      source: "app", defer: event === "verify", ...resultDiagnostics(event, data),
    });
  }
}
