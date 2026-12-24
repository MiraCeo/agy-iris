#!/usr/bin/env node
/**
 * Zero-dependency Stdio MCP server for agy-iris (Immutable Raw Image Store for Antigravity).
 * - Protocol: JSON-RPC 2.0 over newline-delimited stdio
 * - Supported MCP versions: 2025-03-26 (incl. JSON-RPC batch arrays) and 2024-11-05
 * - Object-level structured truncation strictly <= 8000 UTF-8 bytes (always valid JSON, zero U+FFFD)
 * - Programmatically blocks AI writes from modifying userTitle
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { cropRef, overviewRef } from "./imaging.mjs";
import { InvalidParamsError, IrisVault } from "./vault.mjs";

export { InvalidParamsError };

export const SERVER_INFO = {
  name: "agy-iris",
  version: "0.1.2",
};

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"];
export const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
export const MAX_INLINE_BYTES = 8000;

export class UnknownToolError extends Error {
  constructor(name) {
    super(`Unknown tool: ${name}`);
    this.name = "UnknownToolError";
  }
}

const string = { type: "string" };
const integer = { type: "integer" };
const tags = { type: "array", items: string };
const ref = { ...string, description: "Local path, SHA-256 or unique 8+ hex prefix." };
const common = { vaultDir: string, toolSummary: string };
const source = { client: string, project: string, conversationId: string };
const coordinates = ["x", "y", "w", "h"];
const observation = {
  level: { type: "string", enum: ["overview", "verified-1:1"] },
  content: string,
  region: {
    type: "object",
    properties: { x: integer, y: integer, w: integer, h: integer },
    required: coordinates,
  },
  full: { type: "boolean", description: "Entire image checked at 1:1; omit region." },
};

export const TOOLS = [
  {
    name: "iris_inspect",
    description: "Archive paths or look up SHA refs. Single large supported images get one single/fold preview unless verified. Skip with overview:false for pages.",
    inputSchema: {
      type: "object",
      properties: {
        paths: { type: "array", items: string, minItems: 1, maxItems: 20 },
        overview: { type: "boolean", description: "Force previews (max 3 inputs) or skip. Batches default to metadata only." },
        via: string, tags, ...source, ...common,
      },
      required: ["paths"],
    },
  },
  {
    name: "iris_overview",
    description: "Navigate with single/fold or read pages in order. Coordinates are original 0-based pixels. Honor pixelExact and maxNoteLevel.",
    inputSchema: {
      type: "object",
      properties: {
        ref,
        layout: { type: "string", enum: ["auto", "single", "fold", "pages"], description: "Auto selects single or fold. For pages join cropsDir and filePrefix + suffix." },
        ruler: { type: "boolean", description: "Required on fold, off on pages." },
        overlap: { ...integer, description: "Fold: source px. Pages: output px. Default 120." },
        mode: { type: "string", enum: ["auto", "integer"], description: "Auto: rational/area fit. Integer: strict 1/k BOX." },
        maxSide: { ...integer, description: "256..2000 px including any ruler." },
        ...source, ...common,
      },
      required: ["ref"],
    },
  },
  {
    name: "iris_crop",
    description: "Read unclear details at 1:1. Supply original pixel boxes OR a grid, max 32 tiles. Read outputPath or join cropsDir and file.",
    inputSchema: {
      type: "object",
      properties: {
        ref,
        boxes: {
          type: "array", minItems: 1, maxItems: 32,
          items: {
            type: "object",
            properties: {
              x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" }, label: string,
            },
            required: coordinates,
          },
        },
        grid: {
          type: "object",
          properties: { cols: integer, rows: integer, overlap: integer },
          required: ["cols", "rows"],
        },
        overlap: { ...integer, description: "Tile overlap in px (default 60; long strips 120)." },
        autoTile: { type: "boolean", description: "Split boxes over 1800px (default true)." },
        ...common,
      },
      required: ["ref"],
    },
  },
  {
    name: "iris_note",
    description: "Batch observations per image, or read/update metadata. Large verified-1:1 entries need an in-bounds region or full:true. Never replay a committed write.",
    inputSchema: {
      type: "object",
      properties: {
        ref,
        action: { type: "string", enum: ["read", "append", "meta"] },
        observations: {
          type: "array", minItems: 1, maxItems: 32,
          description: "Use instead of top-level level/content/region/full.",
          items: { type: "object", properties: observation, required: ["level", "content"] },
        },
        ...observation,
        aiTitle: string, summary: string, tags, model: string, ...source, ...common,
      },
      required: ["ref"],
    },
  },
  {
    name: "iris_index",
    description: "Search archived images by metadata; not required after a write.",
    inputSchema: {
      type: "object",
      properties: {
        ...source, tag: string, query: string,
        noteStatus: { type: "string", enum: ["none", "overview", "verified-1:1"] },
        sortBy: { type: "string", enum: ["lastSeenAt", "fileMtime"] },
        limit: integer, ...common,
      },
    },
  },
];

const TOOL_SCHEMAS = new Map(TOOLS.map((t) => [t.name, t.inputSchema]));

/**
 * Shared note-action resolution used by both MCP and CLI so behavior is 100% consistent.
 */
export function resolveNoteAction(opts = {}) {
  if (opts.action) return opts.action;
  if (opts.read) return "read";
  if (Object.hasOwn(opts, "observations") || opts.content !== undefined || opts.text !== undefined) return "append";
  const hasMeta =
    Boolean(opts.meta) ||
    opts.aiTitle !== undefined ||
    opts.userTitle !== undefined ||
    opts.summary !== undefined ||
    (Array.isArray(opts.tags) && opts.tags.length > 0) ||
    opts.project !== undefined;
  return hasMeta ? "meta" : "read";
}

/**
 * Truncate a UTF-16 string safely by Unicode code points so its UTF-8 byte length <= maxBytes.
 * Never produces U+FFFD or splits surrogate pairs.
 */
export function truncateUtf8Safe(str, maxBytes, suffix = "...") {
  const s = String(str ?? "").toWellFormed();
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (suffixBytes > maxBytes) return "";
  const budget = maxBytes - suffixBytes;
  let bytes = 0;
  let out = "";
  for (const ch of s) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > budget) break;
    out += ch;
    bytes += chBytes;
  }
  return out + suffix;
}

// Always measure the serialized form: escaping can expand even an ASCII string.
function fit(value, maxBytes) {
  try {
    const text = JSON.stringify(value);
    return text && Buffer.byteLength(text, "utf8") <= maxBytes ? text : null;
  } catch {
    return null; // e.g. excessive nesting
  }
}

function largestPage(length, build, maxBytes) {
  let lo = 0;
  let hi = Math.min(length, maxBytes); // even a one-byte item needs space
  let best = null;
  while (lo <= hi) {
    const n = Math.floor((lo + hi) / 2);
    const text = fit(build(n), maxBytes);
    if (text) {
      best = text;
      lo = n + 1;
    } else {
      hi = n - 1;
    }
  }
  return best;
}

export function serializeBoundedJson(payload, maxBytes = MAX_INLINE_BYTES, fallbackPath = null) {
  const cap = Number.isInteger(maxBytes) ? Math.min(maxBytes, MAX_INLINE_BYTES) : MAX_INLINE_BYTES;
  const complete = fit(payload, cap);
  if (complete) return complete;

  const summary = { truncated: true };
  const fullPath = fallbackPath || payload?.notePath || payload?.indexPath;
  if (typeof fullPath === "string" && fit({ ...summary, fullPath }, cap)) summary.fullPath = fullPath;

  if (Array.isArray(payload?.items)) {
    const items = payload.items;
    const page = largestPage(items.length, (n) => ({
      ...payload, ...summary, showing: n, omittedCount: items.length - n, items: items.slice(0, n),
    }), cap);
    if (page) return page;
    summary.omittedCount = items.length;
  }

  if (isPlainObject(payload?.note)) {
    const note = { ...payload.note };
    if (Array.isArray(note.sources) && note.sources.length > 3) {
      summary.omittedSources = note.sources.length - 3;
      note.sources = note.sources.slice(-3);
    }
    const obs = note.observations ?? [];
    if (Array.isArray(obs)) {
      const page = largestPage(obs.length, (n) => ({
        ...payload, ...summary, omittedObservations: obs.length - n,
        note: {
          ...note,
          observations: obs.slice(obs.length - n).map((o) =>
            typeof o?.text === "string" ? { ...o, text: truncateUtf8Safe(o.text, 400) } : o),
        },
      }), cap);
      if (page) return page;
      summary.omittedObservations = obs.length;
    }
  }

  // Prefer exact omission counts over a path that no longer fits. Never return a partial path.
  const small = fit(summary, cap);
  if (small) return small;
  delete summary.fullPath;
  return fit(summary, cap) ?? fit({ truncated: true }, cap) ?? (cap >= 2 ? "{}" : "0");
}

// Never drop tiles: the vault-relative form with bounded coordinates and generated file names
// fits all 32 outputs even when user labels or the absolute vault path are exceptionally long.
function serializeCrops(result, cropsDir) {
  if (result.count === 1) {
    const single = fit(result, MAX_INLINE_BYTES);
    if (single) return single;
  }
  const crops = result.crops.map(({ outputPath, region, label }) => ({
    file: path.basename(outputPath), region, ...(label ? { label } : {}),
  }));
  const compact = { ...result, cropsDir, crops };
  let text = fit(compact, MAX_INLINE_BYTES);
  if (text) return text;
  if (crops.some((c) => c.label)) {
    for (const c of crops) delete c.label;
    compact.labelsOmitted = true;
    text = fit(compact, MAX_INLINE_BYTES);
    if (text) return text;
  }
  compact.cropsDir = "crops";
  compact.relativeToVault = true;
  return serializeBoundedJson(compact);
}

// A page manifest is indivisible: generic list truncation would lose reading order
// and the ownership boundary between neighboring pages.
export function serializePages(result, vaultDir) {
  const cropsDir = result.cropsDir ?? path.join(vaultDir, "crops");
  const absolute = fit({ ...result, cropsDir }, MAX_INLINE_BYTES);
  if (absolute) return absolute;
  const relative = fit({ ...result, cropsDir: "crops", relativeToVault: true }, MAX_INLINE_BYTES);
  if (!relative) throw new Error("Complete page manifest exceeds 8000 bytes");
  return relative;
}

function serializeOverview(result, vaultDir) {
  if (result.layout === "pages") return serializePages(result, vaultDir);
  const direct = fit(result, MAX_INLINE_BYTES);
  if (direct) return direct;
  const outputPath = path.relative(vaultDir, result.outputPath);
  return serializeBoundedJson({ ...result, outputPath, relativeToVault: true });
}

// Preserve all preview paths and their precision contracts before unbounded metadata.
function serializeInspect(vault, items) {
  const payload = { vaultDir: vault.root, count: items.length, items };
  if (items.length <= 3) {
    const complete = fit(payload, MAX_INLINE_BYTES);
    if (complete) return complete;
    payload.truncated = true;
    payload.items = items.map(({ userTitle, aiTitle, summary, tags, clients, projects, originalNames, ...item }) => item);
    const compact = fit(payload, MAX_INLINE_BYTES);
    if (compact) return compact;
    delete payload.vaultDir;
    payload.relativeToVault = true;
    for (const item of payload.items) {
      for (const key of ["blobPath", "notePath", "overviewPath"]) {
        if (item[key]) item[key] = path.relative(vault.root, item[key]);
      }
    }
    const relative = fit(payload, MAX_INLINE_BYTES);
    if (relative) return relative;
    for (const item of payload.items) {
      if (item.readingBands) {
        delete item.readingBands;
        item.bandsOmitted = true;
        item.bandsOmittedReason = "inline byte limit";
      }
    }
  }
  return serializeBoundedJson(payload, MAX_INLINE_BYTES, vault.indexPath);
}

// A truncation must never hide that a note is already committed.
function serializeReceipt(receipt) {
  const text = fit(receipt, MAX_INLINE_BYTES);
  if (text) return text;
  const { tags, clients, projects, userTitle, aiTitle, summary, notePath, ...core } = receipt;
  const compact = { ...core, truncated: true };
  for (const [key, value] of Object.entries({ notePath, userTitle, aiTitle, summary, tags, clients, projects })) {
    if (value !== undefined && fit({ ...compact, [key]: value }, MAX_INLINE_BYTES)) compact[key] = value;
  }
  return JSON.stringify(compact);
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

// Validate only the schema vocabulary used by TOOLS. Recursion follows the fixed schema,
// never user-controlled nesting, and completes before any item in a batch can be ingested.
function validateArg(value, schema, field) {
  const fail = () => { throw new InvalidParamsError("Invalid parameter: " + field); };
  if (schema.type === "object") {
    if (!isPlainObject(value)) fail();
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) throw new InvalidParamsError("Missing parameter: " + field + "." + key);
    }
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(schema.properties, key)) throw new InvalidParamsError("Unknown parameter: " + key);
      validateArg(value[key], schema.properties[key], field + "." + key);
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value) || value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) fail();
    for (const item of value) validateArg(item, schema.items, field + "[]");
  } else if (schema.type === "integer") {
    if (!Number.isSafeInteger(value)) fail();
  } else if (schema.type === "number") {
    if (!Number.isFinite(value)) fail();
  } else if (typeof value !== schema.type || (schema.enum && !schema.enum.includes(value))) {
    fail();
  }
}

export function executeTool(name, args = {}) {
  const schema = TOOL_SCHEMAS.get(name);
  if (!schema) throw new UnknownToolError(name);
  validateArg(args, schema, name);
  const a = args;
  if (a.ref !== undefined && !a.ref.trim()) throw new InvalidParamsError("ref must be non-empty");
  if (a.vaultDir !== undefined && !a.vaultDir.trim()) throw new InvalidParamsError("vaultDir must be non-empty");
  const vault = new IrisVault(a.vaultDir);

  if (name === "iris_inspect") {
    const items = vault.inspect(a.paths, a);
    return {
      text: serializeInspect(vault, items),
      isError: items.every((item) => item.error !== undefined),
    };
  }

  if (name === "iris_overview") {
    const result = overviewRef(vault, a.ref, a, {
      client: a.client || "agy", project: a.project, conversationId: a.conversationId,
    });
    return { text: serializeOverview(result, vault.root) };
  }

  if (name === "iris_crop") {
    if ((a.boxes !== undefined) === (a.grid !== undefined) || a.boxes?.length === 0) {
      throw new InvalidParamsError('Provide exactly one of non-empty "boxes" or "grid"');
    }
    const res = cropRef(vault, a.ref, a, { client: "agy" });
    return { text: serializeCrops(res, vault.cropsDir) };
  }

  if (name === "iris_note") {
    const action = resolveNoteAction(a);
    const flat = Object.keys(observation).some(key => Object.hasOwn(a, key));
    if (flat && a.observations) throw new InvalidParamsError("observations and flat fields are mutually exclusive");
    if (action !== "append" && (flat || a.observations)) {
      throw new InvalidParamsError("Observation fields require append");
    }
    if (action === "read") {
      const res = vault.readNote(a.ref);
      return { text: serializeBoundedJson(res, MAX_INLINE_BYTES, res.notePath) };
    }
    if (action === "append") {
      for (const row of a.observations ?? [a]) {
        if (!row.level || !row.content?.trim()) throw new InvalidParamsError("append requires level and non-empty content");
        if (row.full && row.region) throw new InvalidParamsError("full=true and region are mutually exclusive");
      }
    }
    const receipt = action === "append"
      ? vault.appendNote(a.ref, a)
      : vault.updateMeta(a.ref, { ...a, client: a.client || "agy" });
    return { text: serializeReceipt(receipt) };
  }

  const res = vault.queryIndex(a);
  return { text: serializeBoundedJson(res, MAX_INLINE_BYTES, res.indexPath) };
}

function rpcError(id, code, message, data) {
  // Leave room for JSON escaping even for arbitrary method names and diagnostics.
  const error = { code, message: truncateUtf8Safe(message, 1000) };
  if (data) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

export function createMcpHandler() {
  let phase = "uninitialized";
  let negotiatedVersion = null;

  function handleSingle(msg, inBatch = false) {
    if (!isPlainObject(msg)) return rpcError(null, -32600, "Invalid Request");
    const { id, method, params } = msg;
    const hasId = Object.hasOwn(msg, "id");
    const validId = typeof id === "string" || Number.isSafeInteger(id);
    if (msg.jsonrpc !== "2.0" || typeof method !== "string" || !method || (hasId && !validId)) {
      return rpcError(validId ? id : null, -32600, "Invalid Request");
    }

    const validParams = params === undefined || isPlainObject(params);
    if (!hasId) {
      if (method === "notifications/initialized" && phase === "initializing" && validParams) phase = "ready";
      return null;
    }
    if (!validParams) return rpcError(id, -32602, "params must be an object");
    if (method === "initialize") {
      if (inBatch || phase !== "uninitialized") return rpcError(id, -32600, "Expected a single initial initialize request");
      const requested = params?.protocolVersion;
      const info = params?.clientInfo;
      if (
        typeof requested !== "string" || !requested.trim() || !isPlainObject(params.capabilities) ||
        !isPlainObject(info) || typeof info.name !== "string" || typeof info.version !== "string"
      ) {
        return rpcError(id, -32602, "initialize requires protocolVersion, capabilities and clientInfo");
      }
      negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      phase = "initializing";
      return {
        jsonrpc: "2.0", id,
        result: {
          protocolVersion: negotiatedVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        },
      };
    }
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "notifications/initialized") return rpcError(id, -32600, "Notifications must not have an id");
    if (method !== "tools/list" && method !== "tools/call") return rpcError(id, -32601, "Method not found: " + method);
    if (phase !== "ready") return rpcError(id, -32600, "Initialize the MCP session before using tools");

    if (method === "tools/list") {
      if (params?.cursor !== undefined) return rpcError(id, -32602, "Invalid tools cursor");
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    }
    if (typeof params?.name !== "string" || !params.name) return rpcError(id, -32602, "tools/call requires name");
    let out;
    try {
      out = executeTool(params.name, params.arguments);
    } catch (err) {
      if (err instanceof UnknownToolError || err instanceof InvalidParamsError) return rpcError(id, -32602, err.message, err.details);
      const error = truncateUtf8Safe(err.message || "Tool execution failed", 1000);
      out = { isError: true, text: serializeBoundedJson({ tool: params.name, error }) };
    }
    return {
      jsonrpc: "2.0", id,
      result: { content: [{ type: "text", text: out.text }], isError: out.isError ?? false },
    };
  }

  function handlePayload(parsed) {
    if (!Array.isArray(parsed)) return handleSingle(parsed);
    if (!parsed.length) return rpcError(null, -32600, "Invalid Request: empty batch");
    const responses = [];
    for (const msg of parsed) {
      const resp = handleSingle(msg, true);
      if (resp !== null) responses.push(resp);
    }
    return responses.length ? responses : null;
  }

  return {
    handlePayload,
    getState: () => ({ phase, initialized: phase === "ready", negotiatedVersion }),
  };
}

const defaultHandler = createMcpHandler();
export function handleJsonRpcMessage(parsed) {
  return defaultHandler.handlePayload(parsed);
}

export function startStdioServer() {
  const handler = createMcpHandler();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      const errResp = rpcError(null, -32700, "Parse error: " + err.message);
      process.stdout.write(JSON.stringify(errResp) + "\n");
      return;
    }
    const resp = handler.handlePayload(parsed);
    if (resp !== null) {
      process.stdout.write(JSON.stringify(resp) + "\n");
    }
  });
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  startStdioServer();
}
