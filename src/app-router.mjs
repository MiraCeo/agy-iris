// Only selected after negotiating the Apps extension. No model-tool argument
// inheritance, filesystem refs, queryIndex fallback, or text copies of payloads.
import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { getAppImage, nativePreviewEligible, probeAppImage } from "./app-images.mjs";
import { beginUpload, cancelUpload, commitUpload, uploadRecoveryFields, uploadStats, writeChunk } from "./app-upload.mjs";
import { consumption, conversationField, conversationKey } from "./consumption.mjs";
import { needsImageProbe, pixelOpsSupported } from "./headers.mjs";
import { droppedEvents, readOperations, recordResult } from "./operation-log.mjs";
import { checkNode, InvalidParamsError, sha256Buffer } from "./shared.mjs";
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
  return { name: "iris_app_" + name, description, inputSchema, annotations: { readOnlyHint }, _meta: { ui } };
}

export const APP_TOOLS = [
  tool("open", "Open IRIS Vault.", object({})),
  tool("consumption", "Check delivered image and selection reads in this conversation.", object({
    vaultDir: { ...string, pattern: "\\S" },
    items: { type: "array", minItems: 0, maxItems: 8, items: object({
      sha256: { type: "string", pattern: "^[0-9a-fA-F]{64}$" },
      region: { ...selection, type: ["object", "null"] },
    }, ["sha256", "region"]) },
  }, ["items"])),
  tool("list", "Browse the current conversation or the whole vault.", object({
    scope: choice("conversation", "all"), project: string, client: string, tag: string,
    noteStatus: choice("none", "overview", "verified-1:1"), query: string,
    sortBy: choice("lastSeenAt", "fileMtime"), offset, limit: { ...integer(1, 100), default: 48 },
  })),
  tool("detail", "Read metadata, sources and an observation page.", object({
    sha256, obsOffset: offset, obsLimit: integer(1, 100),
  }, ["sha256"])),
  tool("image", "Read a bounded image chunk.", object({
    sha256, tier: choice("thumb", "preview", "original", "region"), region, offset,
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
  tool("reveal", "Select a vault original in Explorer.", object({ sha256 }, ["sha256"]), false),
  tool("health", "Read aggregate health or explicitly verify the archive.", object({ mode: choice("summary", "verify") })),
  tool("logs", "Read newest operations first. Continue with nextCursor.", object({
    cursor: { type: "string", pattern: "^[a-f0-9-]{36}:[a-f0-9-]{36}$" },
    offset, limit: { ...integer(1, 200), default: 100 },
  })),
];

const schemas = new Map(APP_TOOLS.map(t => [t.name, t.inputSchema]));
export const isAppTool = name => schemas.has(name);
export function negotiatedAppTools(antigravity) {
  if (!antigravity) return APP_TOOLS;
  const [open, ...rest] = APP_TOOLS;
  return [{ ...open, _meta: { ...open._meta, [AGY_EXTENSION]: { entrypoints } } }, ...rest];
}

function validate(value, schema, field) {
  const invalid = () => { throw new InvalidParamsError("Invalid App parameter: " + field); };
  if (value === null && Array.isArray(schema.type) && schema.type.includes("null")) return;
  if (schema.type === "array") {
    if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems) invalid();
    for (const item of value) validate(item, schema.items, field + "[]");
  } else if (schema.type === "integer") {
    if (!Number.isSafeInteger(value) || value < schema.minimum || value > schema.maximum) invalid();
  } else if (schema.type === "string") {
    if (typeof value !== "string" || value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity) ||
        (schema.enum && !schema.enum.includes(value)) || (schema.pattern && !new RegExp(schema.pattern).test(value))) invalid();
  } else {
    if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) invalid();
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(schema.properties ?? {}, key)) invalid();
      validate(value[key], schema.properties[key], field + "." + key);
    }
  }
}

function errorResult(code, details = {}) {
  return { content: [], isError: true, structuredContent: { ok: false, error: { ...details, code } } };
}

function appFailure(name, err) {
  const status = uploadRecoveryFields(err.details ?? {});
  if (err instanceof InvalidParamsError && !Object.keys(status).length) throw err;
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
export function serializeAppResult(name, data, id = null, meta) {
  if (name === "iris_app_ingest_commit") {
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
  if (name.startsWith("iris_app_ingest_") || name === "iris_app_reveal") return result;
  const cap = name === "iris_app_image" ? 768 * 1024 : pageBudget;
  return wireBytes(id, result) <= cap ? result : errorResult("RESULT_TOO_LARGE");
}

function matches(item, args) {
  const lower = str => str.toLowerCase();
  const { project, client, tag, noteStatus, query } = args;
  if (noteStatus && item.noteStatus !== noteStatus) return false;
  if (project && !item.projects.some(p => lower(p).includes(lower(project)))) return false;
  if (client && !item.clients.some(c => lower(c) === lower(client.trim()))) return false;
  if (tag && !item.tags.some(t => lower(t) === lower(tag))) return false;
  if (!query) return true;
  const q = lower(query);
  return [item.sha256, item.userTitle, item.aiTitle, item.summary, ...item.originalNames, ...item.projects, ...item.tags]
    .some(text => lower(text).includes(q));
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

function list(vault, args, conversationId, id) {
  const { scope = "conversation", offset = 0, limit = 48, sortBy = "lastSeenAt" } = args;
  const scoped = scope === "conversation";
  const data = { conversationScoped: scoped && !!conversationId, offset, total: 0, nextOffset: null, items: [] };
  if (scoped && !conversationId) return data;
  const rows = Object.values(vault.loadIndexRaw().items).filter(item => {
    if (!matches(item, args)) return false;
    if (!scoped) return true;
    const note = vault.loadNoteDoc(item.sha256);
    const here = row => row.conversationId === conversationId;
    return note.sources.some(here) || note.observations.some(here);
  });
  rows.sort((a, b) => (b[sortBy] || "").localeCompare(a[sortBy] || "") || a.sha256.localeCompare(b.sha256));
  data.total = rows.length;
  const brief = item => ({
    sha256: item.sha256, width: item.width, height: item.height, bytes: item.bytes,
    format: item.format, noteStatus: item.noteStatus,
    // A legacy projection with missing decoder flags needs the existing
    // worker probe, not a premature "unsupported" decision in the gallery.
    pixelOpsSupported: needsImageProbe(item) ? null : pixelOpsSupported(item),
    browserPreviewEligible: nativePreviewEligible(item), exifOrientation: item.exifOrientation ?? 1,
  });
  data.nextOffset = pageRows(data, "items", rows, offset, limit, item => ({
    ...brief(item), title: item.userTitle || item.aiTitle || item.originalNames[0] || item.sha256.slice(0, 12),
    userTitle: item.userTitle, aiTitle: item.aiTitle, summary: item.summary, tags: item.tags,
    projects: item.projects, clients: item.clients, originalNames: item.originalNames, seenCount: item.seenCount,
    lastSeenAt: item.lastSeenAt, fileMtime: item.fileMtime, nativePreviewEligible: nativePreviewEligible(item),
  }), brief, id);
  return data;
}

function locate(vault, sha) {
  // Do not call resolveRef: a missing digest must never become a local filename.
  const item = vault.loadIndexRaw().items[sha];
  const blobPath = item && vault.absPath(item.blobRelPath);
  if (!blobPath || !checkNode(blobPath)) throw Object.assign(new Error(), { code: "IMAGE_NOT_FOUND" });
  return { item, blobPath };
}

// Very old, hand-edited or unusually busy records can exceed the budget
// before even one observation. Preserve the complete image header and a
// deterministic prefix of every collection and disclose all omitted counts.
function boundMetadata(data, id) {
  if (wireBytes(id, success(data)) <= pageBudget - 16384) return;
  data.truncated = true;
  data.omitted = {};
  for (const key of ["sources", "tags", "originalNames", "clients", "projects", "verificationConversationIds"]) {
    const values = data[key];
    let length = 0, room = key === "sources" ? 96 * 1024 : 16 * 1024;
    for (const row of values) {
      room -= Buffer.byteLength(JSON.stringify(row)) + 1;
      if (room < 0) break;
      length++;
    }
    data[key] = values.slice(0, length);
    if (length < values.length) data.omitted[key] = values.length - length;
  }
}

async function detail(vault, { sha256, obsOffset = 0, obsLimit = 48 }, id) {
  const { item, blobPath } = locate(vault, sha256);
  const { observations, uploadCommits, ...note } = vault.loadNoteDoc(sha256);
  if (note.blobRelPath !== item.blobRelPath) throw new Error("Inconsistent archive");
  if (needsImageProbe(note.image)) Object.assign(note.image, await probeAppImage(vault, item));
  const data = {
    ...note, noteStatus: item.noteStatus, blobPath, blobUri: pathToFileURL(blobPath).href,
    pixelOpsSupported: pixelOpsSupported(note.image), nativePreviewEligible: nativePreviewEligible(note.image),
    browserPreviewEligible: nativePreviewEligible(note.image),
    verificationConversationIds: [...new Set(observations.filter(o => o.level === "verified-1:1" && o.conversationId)
      .map(o => o.conversationId))],
    obsOffset, obsTotal: observations.length,
  };
  boundMetadata(data, id);
  data.nextObsOffset = pageRows(data, "observations", observations, obsOffset, obsLimit, row => row,
    ({ id, level, recordedAt, region, text }) => ({
      id, level, recordedAt, region, text: text.slice(0, 2048).replace(/[\uD800-\uDBFF]$/, ""),
      originalTextBytes: Buffer.byteLength(text),
    }), id);
  return data;
}

// A resident Explorer must not retain a completed request through its listeners.
function ignoreLateExplorerError() {}

function reveal(vault, { sha256 }) {
  const { blobPath } = locate(vault, sha256);
  if (checkNode(blobPath)?.nlink !== 1) throw Object.assign(new Error(), { code: "REVEAL_FAILED" });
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
        child.on("error", ignoreLateExplorerError);
      }
      if (ok) resolve({ sha256, revealed: true });
      else reject(Object.assign(new Error(), { code: "REVEAL_FAILED" }));
    }
    function onError() { finish(false); }
    function onExit(code, signal) { finish(!signal && (code === 0 || code === 1)); }
    function onSpawn() {
      // Explorer may hand off to an existing shell or keep the new window
      // alive. Dispatch is the only observable success, not selection itself.
      timer = setTimeout(() => {
        finish(true);
        child.unref();
      }, 350);
    }
    try {
      child = childProcess.spawn("explorer.exe", ["/select," + blobPath], { shell: false, stdio: "ignore" });
    } catch {
      return finish(false);
    }
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("spawn", onSpawn);
  });
}

function usage(vault, dir) {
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
  const rows = measure("INDEX_UNAVAILABLE", () => Object.values(vault.loadIndexRaw().items));
  const byNoteStatus = { none: 0, overview: 0, "verified-1:1": 0 };
  let totalBlobBytes = 0;
  for (const item of rows ?? []) {
    byNoteStatus[item.noteStatus]++;
    totalBlobBytes += item.bytes;
  }
  const uploads = measure("UPLOADS_UNAVAILABLE", () => uploadStats(vault), { activeUploads: null });
  if (uploads.expiredUploads || uploads.invalidUploads) warnings.push("UPLOADS_NEED_ATTENTION");
  return {
    totalItems: rows?.length ?? null, totalBlobBytes: rows ? totalBlobBytes : null, byNoteStatus: rows ? byNoteStatus : null,
    cropsBytes: measure("CROPS_UNAVAILABLE", () => usage(vault, vault.cropsDir)),
    thumbsBytes: measure("THUMBS_UNAVAILABLE", () => usage(vault, vault.thumbsDir)),
    ...uploads, pending, warnings, droppedEvents,
  };
}

const verifying = new Set();
async function verify(vault) {
  if (verifying.has(vault.physicalKey) || checkNode(vault.directory(vault.lockPath), "dir")) {
    throw Object.assign(new Error(), { code: "VERIFY_BUSY" });
  }
  verifying.add(vault.physicalKey);
  try {
    await yieldTurn();
    // verify() audits raw state under the ordinary cross-process lock. It
    // never calls loadIndex(), which would automatically recover a pending intent.
    vault.lockTimeoutMs = 0;
    const result = vault.verify();
    const { errors, warnings, temporaryFiles, ...stats } = result;
    return { ...stats, errors: errors.slice(0, 100), warnings: warnings.slice(0, 100),
      errorCount: errors.length, warningCount: warnings.length, temporaryFileCount: temporaryFiles.length };
  } finally {
    verifying.delete(vault.physicalKey);
  }
}

const operations = new Map([
  ["iris_app_ingest_commit", "ingest.commit"], ["iris_app_ingest_cancel", "ingest.cancel"], ["iris_app_reveal", "reveal"],
]);

function run(vault, name, args, conversationId, id, signal) {
  switch (name) {
    case "iris_app_list": return list(vault, args, conversationId, id);
    case "iris_app_detail": return detail(vault, args, id);
    case "iris_app_image": return getAppImage(vault, args, signal);
    case "iris_app_ingest_begin": return beginUpload(vault, args, conversationId);
    case "iris_app_ingest_chunk": return writeChunk(vault, args);
    case "iris_app_ingest_commit": return commitUpload(vault, args, conversationId);
    case "iris_app_ingest_cancel": return cancelUpload(vault, args);
    case "iris_app_reveal": return reveal(vault, args);
    case "iris_app_health": return args.mode === "verify" ? verify(vault) : summary(vault);
    case "iris_app_logs": return readOperations(vault, args);
    default: throw new InvalidParamsError("Unknown App tool");
  }
}

export async function executeAppTool(name, args = {}, { meta, id, antigravity, version = "0.2.2", signal } = {}) {
  if (!schemas.has(name)) throw new InvalidParamsError("Unknown App tool");
  validate(args, schemas.get(name), name);
  if (name === "iris_app_logs" && args.cursor && args.offset !== undefined) {
    throw new InvalidParamsError("Use cursor or offset, not both");
  }
  if (name === "iris_app_image" && (args.tier === "region") !== !!args.region) {
    throw new InvalidParamsError("region is required only for the region tier");
  }
  const raw = meta?.[conversationField];
  const conversationId = conversationKey(raw);
  if (name === "iris_app_open") {
    return serializeAppResult(name, { version, appProtocol: 1,
      surfaceHints: antigravity ? entrypoints.map(e => e.type) : [], conversationId }, id);
  }
  const event = name === "iris_app_health" && args.mode === "verify" ? "verify" : operations.get(name);
  const started = performance.now();
  let vault, data, failure;
  try {
    if (name === "iris_app_consumption") {
      // Bind the reply to its actual host context, not the context the UI
      // saw before an asynchronous call. Do not expose the vault path.
      const key = conversationId ? new IrisVault(args.vaultDir).physicalKey : null;
      return serializeAppResult(name, consumption.query(key, conversationId, args.items), id,
        { [conversationField]: conversationId, ...(key && { "agy-iris/vault": sha256Buffer(key) }) });
    }
    vault = new IrisVault();
    data = await run(vault, name, args, conversationId, id, signal);
    return serializeAppResult(name, data, id);
  } catch (err) {
    failure = err;
    return appFailure(name, err);
  } finally {
    if (event && vault) recordResult(vault, event, started, data, failure, event === "verify");
  }
}
