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
import { cropRef, generateOverview } from "./imaging.mjs";
import { InvalidParamsError, IrisVault } from "./vault.mjs";

export { InvalidParamsError };

export const SERVER_INFO = {
  name: "agy-iris",
  version: "0.1.0",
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

export const TOOLS = [
  {
    name: "iris_inspect",
    description:
      "Batch-ingest/inspect 1..20 local image paths or sha256 refs into the immutable CAS vault. Computes pure SHA-256, deduplicates losslessly, records provenance (client/via/conversationId) in notes/<aa>/<sha256>.json, reads header dimensions/bitDepth/exifOrientation without decoding pixels, and returns noteStatus plus next recommendation.",
    inputSchema: {
      type: "object",
      properties: {
        paths: {
          type: "array",
          items: { type: "string" },
          description: "List of local image file paths or existing sha256 / >=8-char hex prefixes (1..20).",
        },
        client: {
          type: "string",
          description: "Source client identifier (default: 'agy').",
        },
        via: {
          type: "string",
          description: "Ingestion channel (e.g., 'local-path', 'agy-uploaded', 'clipboard'; default: 'local-path').",
        },
        conversationId: {
          type: "string",
          description: "Optional Antigravity conversation ID for provenance traceability.",
        },
        project: {
          type: "string",
          description: "Optional project or workspace name to associate with inspected/ingested images.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional tags to attach to inspected/ingested images.",
        },
        vaultDir: {
          type: "string",
          description: "Optional override for vault root directory (default: AGY_IRIS_VAULT or D:\\agy-iris-vault).",
        },
        toolSummary: {
          type: "string",
          description: "Optional brief 2-5 word summary for Antigravity eager-loaded calls.",
        },
      },
      required: ["paths"],
    },
  },
  {
    name: "iris_overview",
    description:
      "Generate (or reuse) a <=2000px overview PNG for a large 8-bit PNG/JPEG image using integer BOX downscaling (Math.ceil, premultiplied alpha, zero moire) with an outer original-pixel coordinate ruler. Returns outputPath for built-in read_file; never inlines base64 pixels.",
    inputSchema: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: "Image sha256, unique >=8-char hex prefix, or local file path.",
        },
        ruler: {
          type: "boolean",
          description: "Draw outer pixel coordinate ruler in original 0-based pixel coordinates (default: true).",
        },
        mode: {
          type: "string",
          enum: ["auto", "integer"],
          description: "Scaling mode: auto (integer BOX above 2400px, area-fit for 2001..2400px) or strict integer.",
        },
        maxSide: {
          type: "integer",
          description: "Maximum output side in pixels (clamped to 256..2000, default: 2000).",
        },
        client: {
          type: "string",
          description: "Source client identifier if ref is a newly ingested file path (default: 'agy').",
        },
        conversationId: {
          type: "string",
          description: "Optional conversation ID if ref is a newly ingested file path.",
        },
        project: {
          type: "string",
          description: "Optional project tag if ref is a newly ingested file path.",
        },
        vaultDir: {
          type: "string",
          description: "Optional override for vault root directory.",
        },
        toolSummary: {
          type: "string",
          description: "Optional brief 2-5 word summary for Antigravity eager-loaded calls.",
        },
      },
      required: ["ref"],
    },
  },
  {
    name: "iris_crop",
    description:
      "Crop 1:1 PNGs from an 8-bit PNG/JPEG. Supply either boxes or grid, at most 32 tiles. Boxes >1800px auto-tile with 60px overlap. For each crop use outputPath if present, else join cropsDir and file.",
    inputSchema: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: "Image sha256, unique >=8-char hex prefix, or local file path.",
        },
        boxes: {
          type: "array",
          description: "Array of crop boxes in ORIGINAL image pixels: { x, y, w, h, label? }.",
          items: {
            type: "object",
            properties: {
              x: { type: "number" },
              y: { type: "number" },
              w: { type: "number" },
              h: { type: "number" },
              label: { type: "string" },
            },
            required: ["x", "y", "w", "h"],
          },
        },
        grid: {
          type: "object",
          description: "Alternative to boxes: split the whole image into an even grid { cols, rows, overlap? }.",
          properties: {
            cols: { type: "integer" },
            rows: { type: "integer" },
            overlap: { type: "integer" },
          },
          required: ["cols", "rows"],
        },
        overlap: {
          type: "integer",
          description: "Non-negative overlap in pixels when auto-tiling boxes >1800px (default: 60).",
        },
        autoTile: {
          type: "boolean",
          description: "Automatically split boxes >1800px into overlapping 1:1 tiles (default: true).",
        },
        vaultDir: {
          type: "string",
          description: "Optional override for vault root directory.",
        },
        toolSummary: {
          type: "string",
          description: "Optional brief 2-5 word summary for Antigravity eager-loaded calls.",
        },
      },
      required: ["ref"],
    },
  },
  {
    name: "iris_note",
    description:
      "Read, update AI metadata (aiTitle/summary/tags/project), or append precision-tagged objective observations to notes/<aa>/<sha256>.json. Never overwrites userTitle. For >2000px images, verified-1:1 observations require an in-bounds pixel region object { x, y, w, h } (or full=true only after complete 1:1 tiling).",
    inputSchema: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: "Image sha256, unique >=8-char hex prefix, or local file path.",
        },
        action: {
          type: "string",
          enum: ["read", "append", "meta"],
          description: "Action to perform (auto-inferred when omitted).",
        },
        level: {
          type: "string",
          enum: ["overview", "verified-1:1"],
          description: "Precision tier for appended observation.",
        },
        content: {
          type: "string",
          description: "Objective observation or verbatim text extracted from the image.",
        },
        region: {
          type: "object",
          description: "In-bounds integer pixel coordinates { x, y, w, h } verified at 1:1.",
          properties: {
            x: { type: "integer" },
            y: { type: "integer" },
            w: { type: "integer" },
            h: { type: "integer" },
          },
          required: ["x", "y", "w", "h"],
        },
        full: {
          type: "boolean",
          description: "Set true when observation covers the entire image at 1:1 (replaces string region='full').",
        },
        aiTitle: {
          type: "string",
          description: "AI-generated semantic title (never touches userTitle).",
        },
        summary: {
          type: "string",
          description: "Concise one-line summary synced to index.json.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Tags synced to index.json.",
        },
        project: {
          type: "string",
          description: "Project name synced to index.json.",
        },
        client: {
          type: "string",
          description: "Client recording this observation (default: 'agy').",
        },
        model: {
          type: "string",
          description: "Optional model identifier recording this observation.",
        },
        conversationId: {
          type: "string",
          description: "Optional conversation ID recording this observation.",
        },
        vaultDir: {
          type: "string",
          description: "Optional override for vault root directory.",
        },
        toolSummary: {
          type: "string",
          description: "Optional brief 2-5 word summary for Antigravity eager-loaded calls.",
        },
      },
      required: ["ref"],
    },
  },
  {
    name: "iris_index",
    description:
      "Search and summarize the vault's global index.json by client, project, tag, noteStatus, conversationId, or keyword without reading any image blobs.",
    inputSchema: {
      type: "object",
      properties: {
        client: { type: "string" },
        project: { type: "string" },
        tag: { type: "string" },
        noteStatus: { type: "string", enum: ["none", "overview", "verified-1:1"] },
        conversationId: { type: "string" },
        query: { type: "string" },
        sortBy: { type: "string", enum: ["lastSeenAt", "fileMtime"] },
        limit: { type: "integer" },
        vaultDir: { type: "string" },
        toolSummary: { type: "string" },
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
  if (opts.content !== undefined || opts.text !== undefined) return "append";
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
    return text && Buffer.byteLength(text) <= maxBytes ? text : null;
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
    if (!Array.isArray(value)) fail();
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
    if (!a.paths.length || a.paths.length > 20 || a.paths.some((p) => !p.trim())) {
      throw new InvalidParamsError("paths must be an array of 1..20 non-empty strings");
    }
    const items = a.paths.map((entry) => {
      try {
        return /^[0-9a-f]{8,64}$/i.test(entry.trim()) ? vault.inspectRef(entry, a) : vault.ingestFile(entry, a);
      } catch (err) {
        return { input: truncateUtf8Safe(entry, 500), error: truncateUtf8Safe(err.message, 500) };
      }
    });
    return {
      text: serializeBoundedJson({ vaultDir: vault.root, count: items.length, items }, MAX_INLINE_BYTES, vault.indexPath),
      isError: items.every((item) => item.error !== undefined),
    };
  }

  if (name === "iris_overview") {
    const item = vault.resolveRef(a.ref, { ...a, autoIngest: true, client: a.client || "agy" });
    const res = generateOverview(vault, item, a);
    return { text: serializeBoundedJson(res, MAX_INLINE_BYTES, res.outputPath) };
  }

  if (name === "iris_crop") {
    if ((a.boxes !== undefined) === (a.grid !== undefined) || a.boxes?.length === 0) {
      throw new InvalidParamsError('Provide exactly one of non-empty "boxes" or "grid"');
    }
    const res = cropRef(vault, a.ref, a, { client: "agy" });
    return { text: serializeCrops(res, vault.cropsDir) };
  }

  if (name === "iris_note") {
    if (a.full && a.region !== undefined) throw new InvalidParamsError("full=true and region are mutually exclusive");
    const action = resolveNoteAction(a);
    if (action !== "append" && (a.content !== undefined || a.level !== undefined || a.full || a.region)) {
      throw new InvalidParamsError("content, level, full and region require append");
    }
    let res;
    if (action === "read") {
      res = vault.readNote(a.ref);
    } else if (action === "meta") {
      res = vault.updateMeta(a.ref, { ...a, client: a.client || "agy" });
    } else {
      if (!a.level || !a.content?.trim()) throw new InvalidParamsError("append requires level and non-empty content");
      res = vault.appendNote(a.ref, a);
    }
    return { text: serializeBoundedJson(res, MAX_INLINE_BYTES, res.notePath) };
  }

  const res = vault.queryIndex(a);
  return { text: serializeBoundedJson(res, MAX_INLINE_BYTES, res.indexPath) };
}

function rpcError(id, code, message) {
  // Leave room for JSON escaping even for arbitrary method names and diagnostics.
  return { jsonrpc: "2.0", id, error: { code, message: truncateUtf8Safe(message, 1000) } };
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
      if (err instanceof UnknownToolError || err instanceof InvalidParamsError) return rpcError(id, -32602, err.message);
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
