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
import { generateCrops, generateOverview } from "./imaging.mjs";
import { IrisVault } from "./vault.mjs";

export const SERVER_INFO = {
  name: "agy-iris",
  version: "0.1.0",
};

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"];
export const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
export const MAX_INLINE_BYTES = 8000;

export class InvalidParamsError extends Error {
  constructor(message) {
    super(message);
    this.name = "InvalidParamsError";
  }
}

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
      "Crop one or more 1:1 native-pixel lossless PNG regions from an immutable 8-bit PNG/JPEG vault blob using original image coordinates (or an even grid). Rejects empty intersections; boxes >1800px auto-tile with 60px overlap so every output stays <=2000px for lossless read_file.",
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

const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

/**
 * Shared note-action resolution used by both MCP and CLI so behavior is 100% consistent.
 */
export function resolveNoteAction(opts = {}) {
  if (opts.action) return opts.action;
  if (opts.read) return "read";
  if (opts.content || opts.text) return "append";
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
  const s = String(str ?? "");
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const budget = Math.max(0, maxBytes - suffixBytes);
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

/**
 * Serialize a structured JSON payload guaranteed to be valid JSON and strictly <= maxBytes UTF-8.
 * Trims list entries or long observation text at the object level before JSON.stringify.
 */
export function serializeBoundedJson(payload, maxBytes = MAX_INLINE_BYTES, fallbackPath = null) {
  let json = JSON.stringify(payload, null, 2);
  if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;

  const clone = structuredClone(payload);
  clone.truncated = true;
  if (fallbackPath) clone.fullPath = fallbackPath;

  // 1. Trim list-style payloads (items / crops)
  for (const listKey of ["items", "crops"]) {
    if (Array.isArray(clone[listKey])) {
      const originalCount = clone[listKey].length;
      while (clone[listKey].length > 0) {
        clone.showing = clone[listKey].length;
        clone.omittedCount = originalCount - clone[listKey].length;
        json = JSON.stringify(clone, null, 2);
        if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
        clone[listKey].pop();
      }
      clone.showing = 0;
      clone.omittedCount = originalCount;
    }
  }

  // 2. Trim note read payloads (observations & sources)
  if (clone.note && typeof clone.note === "object") {
    if (Array.isArray(clone.note.sources) && clone.note.sources.length > 3) {
      clone.omittedSources = clone.note.sources.length - 3;
      clone.note.sources = clone.note.sources.slice(-3);
      json = JSON.stringify(clone, null, 2);
      if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
    }
    if (Array.isArray(clone.note.observations)) {
      const totalObs = clone.note.observations.length;
      // First shrink individual long text fields
      for (const obs of clone.note.observations) {
        if (typeof obs.text === "string" && Buffer.byteLength(obs.text, "utf8") > 400) {
          obs.text = truncateUtf8Safe(obs.text, 400, " ...[truncated; read full notePath via read_file]");
        }
      }
      json = JSON.stringify(clone, null, 2);
      if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
      // Next drop older observations while keeping the newest ones
      while (clone.note.observations.length > 0) {
        clone.omittedObservations = totalObs - clone.note.observations.length;
        json = JSON.stringify(clone, null, 2);
        if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;
        clone.note.observations.shift();
      }
    }
  }

  // 3. Try compact JSON (no pretty whitespace)
  json = JSON.stringify(clone);
  if (Buffer.byteLength(json, "utf8") <= maxBytes) return json;

  // 4. Guaranteed minimal valid JSON fallback
  const minimal = {
    truncated: true,
    fullPath: fallbackPath || clone.notePath || clone.indexPath || null,
    message: "Response exceeded inline byte cap; inspect fullPath via read_file or narrow query.",
  };
  return JSON.stringify(minimal);
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function executeTool(name, args) {
  if (!TOOL_NAMES.has(name)) {
    throw new UnknownToolError(name);
  }
  if (args !== undefined && !isPlainObject(args)) {
    throw new InvalidParamsError("Tool arguments must be a JSON object");
  }
  const a = args || {};
  const vault = new IrisVault(a.vaultDir);

  if (name === "iris_inspect") {
    if (!Array.isArray(a.paths) || a.paths.length === 0 || a.paths.length > 20) {
      throw new InvalidParamsError("paths must be an array of 1..20 strings");
    }
    if (a.userTitle !== undefined) {
      throw new InvalidParamsError("userTitle cannot be modified via AI MCP tools; use CLI --user-title instead");
    }
    const results = [];
    for (const entry of a.paths) {
      if (typeof entry !== "string" || !entry.trim()) {
        results.push({ input: entry, error: "Path/ref must be a non-empty string" });
        continue;
      }
      try {
        const isHexRef = /^[0-9a-f]{8,64}$/i.test(entry.trim());
        let res;
        if (isHexRef) {
          const hasMetaUpdate = Boolean(a.project) || (Array.isArray(a.tags) && a.tags.length > 0);
          if (hasMetaUpdate) {
            vault.updateMeta(entry, {
              project: a.project,
              tags: a.tags,
              client: a.client || "agy",
              conversationId: a.conversationId,
              allowOverwriteUserTitle: false,
            });
          }
          const existing = vault.resolveRef(entry, { autoIngest: false });
          res = vault.buildInspectResult(existing, { deduplicated: true });
        } else {
          res = vault.ingestFile(entry, {
            client: a.client || "agy",
            via: a.via || "local-path",
            conversationId: a.conversationId,
            project: a.project,
            tags: a.tags,
            allowOverwriteUserTitle: false,
          });
        }
        results.push(res);
      } catch (err) {
        results.push({ input: entry, error: truncateUtf8Safe(err.message, 500) });
      }
    }
    return {
      text: serializeBoundedJson(
        { vaultDir: vault.root, count: results.length, items: results },
        MAX_INLINE_BYTES,
        vault.indexPath,
      ),
    };
  }

  if (name === "iris_overview") {
    if (typeof a.ref !== "string" || !a.ref.trim()) {
      throw new InvalidParamsError("ref must be a non-empty string");
    }
    if (a.mode !== undefined && a.mode !== "auto" && a.mode !== "integer") {
      throw new InvalidParamsError('mode must be "auto" or "integer"');
    }
    const item = vault.resolveRef(a.ref, {
      autoIngest: true,
      client: a.client || "agy",
      conversationId: a.conversationId,
      project: a.project,
    });
    const res = generateOverview(vault, item, {
      ruler: a.ruler !== false,
      mode: a.mode || "auto",
      maxSide: a.maxSide,
    });
    return { text: serializeBoundedJson(res, MAX_INLINE_BYTES, res.outputPath) };
  }

  if (name === "iris_crop") {
    if (typeof a.ref !== "string" || !a.ref.trim()) {
      throw new InvalidParamsError("ref must be a non-empty string");
    }
    if (!Array.isArray(a.boxes) && !isPlainObject(a.grid)) {
      throw new InvalidParamsError('Provide either non-empty "boxes" array or "grid" { cols, rows }');
    }
    const item = vault.resolveRef(a.ref, { autoIngest: true, client: "agy" });
    const res = generateCrops(vault, item, {
      boxes: a.boxes,
      grid: a.grid,
      overlap: a.overlap,
      autoTile: a.autoTile !== false,
    });
    return { text: serializeBoundedJson(res, MAX_INLINE_BYTES) };
  }

  if (name === "iris_note") {
    if (typeof a.ref !== "string" || !a.ref.trim()) {
      throw new InvalidParamsError("ref must be a non-empty string");
    }
    if (a.userTitle !== undefined) {
      throw new InvalidParamsError("userTitle cannot be modified via AI MCP tools; use aiTitle or CLI --user-title");
    }
    const action = resolveNoteAction(a);

    if (action === "read") {
      const res = vault.readNote(a.ref);
      return { text: serializeBoundedJson(res, MAX_INLINE_BYTES, res.notePath) };
    }
    if (action === "meta") {
      const res = vault.updateMeta(a.ref, {
        aiTitle: a.aiTitle,
        summary: a.summary,
        tags: a.tags,
        project: a.project,
        client: a.client || "agy",
        conversationId: a.conversationId,
        allowOverwriteUserTitle: false,
      });
      return { text: serializeBoundedJson(res, MAX_INLINE_BYTES, res.notePath) };
    }
    if (action === "append") {
      if (a.level !== "overview" && a.level !== "verified-1:1") {
        throw new InvalidParamsError('level must be "overview" or "verified-1:1"');
      }
      if (typeof a.content !== "string" || !a.content.trim()) {
        throw new InvalidParamsError("content must be a non-empty string");
      }
      const regionVal = a.full === true ? "full" : a.region;
      const res = vault.appendNote(a.ref, {
        level: a.level,
        content: a.content,
        region: regionVal,
        aiTitle: a.aiTitle,
        summary: a.summary,
        tags: a.tags,
        project: a.project,
        client: a.client || "agy",
        model: a.model,
        conversationId: a.conversationId,
        allowOverwriteUserTitle: false,
      });
      return { text: serializeBoundedJson(res, MAX_INLINE_BYTES, res.notePath) };
    }
    throw new InvalidParamsError(`Unsupported iris_note action: ${action}`);
  }

  if (name === "iris_index") {
    const res = vault.queryIndex({
      client: a.client,
      project: a.project,
      tag: a.tag,
      noteStatus: a.noteStatus,
      conversationId: a.conversationId,
      query: a.query,
      sortBy: a.sortBy,
      limit: a.limit,
    });
    return { text: serializeBoundedJson(res, MAX_INLINE_BYTES, res.indexPath) };
  }

  throw new UnknownToolError(name);
}

/**
 * Create stateful JSON-RPC 2.0 MCP message processor supporting:
 * - Strict JSON-RPC 2.0 validation
 * - Real protocol version negotiation whitelist
 * - Batch array requests (MCP 2025-03-26)
 * - Proper -32600 / -32601 / -32602 vs runtime isError separation
 */
export function createMcpHandler() {
  let initialized = false;
  let negotiatedVersion = DEFAULT_PROTOCOL_VERSION;

  function handleSingle(msg) {
    if (!isPlainObject(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string" || !msg.method) {
      const respId = isPlainObject(msg) && (typeof msg.id === "string" || typeof msg.id === "number") ? msg.id : null;
      return { jsonrpc: "2.0", id: respId, error: { code: -32600, message: "Invalid Request" } };
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
    if (hasId) {
      // MCP forbids null request IDs; must be string or finite number
      const validId = typeof msg.id === "string" || (typeof msg.id === "number" && Number.isFinite(msg.id));
      if (!validId) {
        return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: id must be string or number" } };
      }
    }

    const { id, method, params } = msg;

    // Notifications (no id property) produce no response
    if (!hasId) {
      if (method === "notifications/initialized") {
        initialized = true;
      }
      return null;
    }

    if (method === "initialize") {
      const requested = params?.protocolVersion;
      negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiatedVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    }

    if (method === "tools/call") {
      if (!isPlainObject(params) || typeof params.name !== "string" || !params.name) {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: tools/call requires string name" } };
      }
      const toolName = params.name;
      const toolArgs = params.arguments;
      try {
        const out = executeTool(toolName, toolArgs);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: out.text }],
            isError: false,
          },
        };
      } catch (err) {
        if (err instanceof UnknownToolError || err instanceof InvalidParamsError) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: truncateUtf8Safe(err.message, 2000) },
          };
        }
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: truncateUtf8Safe(`Error (${toolName}): ${err.message}`, MAX_INLINE_BYTES) }],
            isError: true,
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  function handlePayload(parsed) {
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: empty batch" } };
      }
      const responses = [];
      for (const item of parsed) {
        const resp = handleSingle(item);
        if (resp !== null) responses.push(resp);
      }
      return responses.length > 0 ? responses : null;
    }
    return handleSingle(parsed);
  }

  return {
    handlePayload,
    getState: () => ({ initialized, negotiatedVersion }),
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
      const errResp = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: truncateUtf8Safe(`Parse error: ${err.message}`, 1000) },
      };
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
