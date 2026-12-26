#!/usr/bin/env node
/**
 * Zero-dependency Stdio MCP server for agy-iris (Immutable Raw Image Store for Antigravity).
 * - Protocol: JSON-RPC 2.0 over newline-delimited stdio
 * - 2025-11-25 with optional MCP Apps, or legacy 2025-03-26 / 2024-11-05 with batches
 * - Model responses strictly <= 8000 UTF-8 bytes (always valid JSON, zero U+FFFD)
 * - Programmatically blocks AI writes from modifying userTitle
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import {
  AGY_EXTENSION, APP_RESOURCE, UI_EXTENSION, acceptAppRead, executeAppTool, isAppTool, negotiatedAppTools, readAppResource,
} from "./app-router.mjs";
import { cleanupUploads } from "./app-upload.mjs";
import { computeHeaderPlan } from "./canvas-pack.mjs";
import { configPathOf, needsAdoption, resolveConfig } from "./config.mjs";
import { consumption, conversationField, conversationKey, currentSource } from "./consumption.mjs";
import { appendConversationHistoryLocked, historyItemKey, readClearEpoch } from "./conversation-history.mjs";
import { cropEvidence } from "./crop-evidence.mjs";
import { DeleteTokenStore, readGenerations } from "./governance.mjs";
import { intersectBox, prepareCropRef, prepareOverviewRef } from "./imaging.mjs";
import { INDEX_FIELDS, IndexQueries, scanIndex } from "./index-query.mjs";
import { inspectTotalBytes, recordResult, resultDiagnostics } from "./operation-log.mjs";
import { drainPendingUnlocks, joinPrewarm, joinSheetPrewarm, pendingUnlockFor, PrewarmSession } from "./prewarm.mjs";
import { checkNode, cleanUnicode, physicalKey, sourceFileIdentity, truncateUtf8Safe } from "./shared.mjs";
import { MAX_SHEET_ITEMS, SHEET_GRIDS, SHEET_HEADER_HEIGHT, SheetQueries, prepareSheet } from "./sheet.mjs";
import { InvalidParamsError, IrisVault, releaseStatus } from "./vault.mjs";

export { InvalidParamsError, truncateUtf8Safe };

export const SERVER_INFO = {
  name: "agy-iris",
  version: "0.5.5",
};

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-03-26", "2024-11-05"];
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
const browseFilters = {
  ...source, tag: string, query: string,
  noteStatus: { type: "string", enum: ["none", "overview", "verified-1:1"] },
  sortBy: { type: "string", enum: ["lastSeenAt", "fileMtime"], default: "lastSeenAt" },
  since: string, until: string,
  includeObservations: { type: "boolean", default: false, description: "Also search note text; requires nonempty query." },
};
const coordinates = ["x", "y", "w", "h"];
const observation = {
  level: { type: "string", enum: ["overview", "verified-1:1"] },
  content: string,
  region: {
    type: "object", additionalProperties: false,
    properties: { x: integer, y: integer, w: integer, h: integer },
    required: coordinates,
  },
  full: { type: "boolean", description: "Entire image checked at 1:1; omit region." },
};

export const TOOLS = [
  {
    name: "iris_inspect",
    description: "Archive paths or look up SHA refs. Single inputs report verifiedScope. Large supported images auto-preview unless noteStatus is verified-1:1. Use overview:false for pages.",
    inputSchema: {
      type: "object", additionalProperties: false,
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
      type: "object", additionalProperties: false,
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
    description: "Read 1:1 boxes or grid (max 32 tiles). Packs 2+ by default; pack:false for separate PNGs. Follow request readId, not sheet slot. Keep supplied boxes exact; for new boxes, group nearby targets with generous margins. Read outputPath or cropsDir/file.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        ref,
        boxes: {
          type: "array", minItems: 1, maxItems: 32,
          items: {
            type: "object", additionalProperties: false,
            properties: {
              x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" }, label: string,
            },
            required: coordinates,
          },
        },
        grid: {
          type: "object", additionalProperties: false,
          properties: {
            cols: integer, rows: integer,
            overlap: { ...integer, description: "Overrides top-level overlap. Both sides expand by this many pixels (2×overlap shared before clipping)." },
          },
          required: ["cols", "rows"],
        },
        overlap: { ...integer, description: "Always defaults to 60 px. For long strips consider 120. Grid expands both sides by overlap (internal shared width 2×overlap)." },
        autoTile: { type: "boolean", description: "Split boxes over 1800px (default true)." },
        pack: { type: "boolean", description: "Pack 2+ 1:1 tiles into <=2000x2000 sheets with external headers (default true). Set false for separate PNGs." },
        ...source, ...common,
      },
      required: ["ref"],
    },
  },
  {
    name: "iris_note",
    description: "Read or append notes; set aiTitle and summary on first use. Large verified-1:1 needs region or full:true. verifiedScope reports claimed coverage. Never replay committed writes.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        ref,
        action: { type: "string", enum: ["read", "append", "meta"] },
        observations: {
          type: "array", minItems: 1, maxItems: 32,
          description: "Use instead of top-level level/content/region/full.",
          items: { type: "object", properties: observation, required: ["level", "content"], additionalProperties: false },
        },
        ...observation,
        aiTitle: { ...string, description: "8–16 Chinese characters." },
        summary: { ...string, description: "32–48 Chinese characters; identifiers first." },
        tags, model: string, ...source, ...common,
      },
      required: ["ref"],
    },
  },
  {
    name: "iris_index",
    description: 'Find past images by whitespace-separated AND terms. Rank by relevance, then sortBy newest first. Filter [since,until) with ISO timestamps or YYYY-MM-DD (UTC). Use fields:[] or fields:["title"] for compact sweeps. Follow nextCursor even on empty pages.',
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        ...browseFilters,
        fields: { type: "array", items: { ...string, enum: INDEX_FIELDS },
          description: "Replace date/title/preview (+ deep hit); [] for ref only." },
        stats: { type: "boolean", default: false, description: "Vault totals only; no search or paging options." },
        cursor: { ...string, description: "Resume with nextCursor only; optional limit and vaultDir." },
        limit: { ...integer, minimum: 1, maximum: 100, default: 30 }, ...common,
      },
    },
  },
  {
    name: "iris_sheet",
    description: "Compare existing vault refs in order or browse with index filters and cursor. Equal-cell 2x2/3x4/4x4/5x5 previews are not pixel-exact; auto targets 3x4 (12). Use pack for 1:1 reading-order packing. Check standalone flags.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        refs: { type: "array", items: { ...string, pattern: "^[0-9a-fA-F]{8,64}$" }, minItems: 1, maxItems: MAX_SHEET_ITEMS,
          description: "Existing SHA-256 or unique hex prefixes only. Excludes filters, limit and cursor." },
        grid: { ...string, enum: SHEET_GRIDS, description: "Defaults to auto. Explicit grids reset the default limit." },
        ...browseFilters,
        cursor: { ...string, description: "Resume this tool's nextCursor even after an empty page; only grid, limit and vaultDir may change." },
        limit: { ...integer, minimum: 1, maximum: MAX_SHEET_ITEMS, description: "At most grid capacity; auto and pack default to 12." },
        ...common,
      },
    },
  },
];

export const MODEL_TOOLS = TOOLS;
const TOOL_SCHEMAS = new Map(MODEL_TOOLS.map((t) => [t.name, t.inputSchema]));

/**
 * Shared note-action resolution used by both MCP and CLI so behavior is 100% consistent.
 */
export function resolveNoteAction(opts = {}) {
  if (opts.action === "read" || opts.read) {
    const writes = ["observations", ...Object.keys(observation), "text", "meta", "aiTitle", "userTitle",
      "summary", "tags", "model", ...Object.keys(source)];
    if (writes.some(key => opts[key] !== undefined) || (opts.action && opts.action !== "read")) {
      throw new InvalidParamsError("read and write fields are mutually exclusive");
    }
    return "read";
  }
  if (opts.action) return opts.action;
  if (Object.hasOwn(opts, "observations") || opts.content !== undefined || opts.text !== undefined) return "append";
  const hasMeta =
    Boolean(opts.meta) ||
    opts.aiTitle !== undefined ||
    opts.userTitle !== undefined ||
    opts.summary !== undefined ||
    (Array.isArray(opts.tags) && opts.tags.length > 0) ||
    opts.project !== undefined;
  if (hasMeta) return "meta";
  // Source-only fields and an empty tag list don't identify a write.
  // Never silently reinterpret them as a read.
  if (["model", "client", "conversationId", "tags"].some(key => opts[key] !== undefined)) {
    throw new InvalidParamsError("Specify a note action for write fields");
  }
  return "read";
}

// Never turn a valid filesystem address into a different one by stripping
// characters. Preserve clean addresses verbatim; withhold unusable ones.
const PATH_FIELDS = new Set(["vaultDir", "indexPath", "blobPath", "notePath", "fullPath",
  "overviewPath", "outputPath", "cropsDir", "path"]);

function modelJson(payload) {
  return JSON.stringify(payload, (key, value) => {
    // Unknown extension keys must not overwrite valid ones after cleanup.
    // Known dynamic keys (byClient) are normalized at aggregation time.
    if (cleanUnicode(key) !== key) return undefined;
    if (typeof value !== "string") return value;
    const cleaned = cleanUnicode(value);
    return cleaned !== value && PATH_FIELDS.has(key) ? null : cleaned;
  });
}

// Always measure the serialized form: escaping can expand even an ASCII string.
function fit(value, maxBytes) {
  try {
    const text = modelJson(value);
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

function includeField(payload, object, key, value, cap = MAX_INLINE_BYTES) {
  if (value === undefined) return false;
  const previous = object[key];
  object[key] = value;
  if (fit(payload, cap)) return true;
  if (previous === undefined) delete object[key];
  else object[key] = previous;
  return false;
}

const SCOPE_DETAILS = ["verifiedAreaRatio", "verifiedScopeSource"];

// Preserve a suffix of complete observations before metadata. Only shorten
// a body when even the latest observation on its own would exceed the budget.
function serializeNoteRead(payload, cap, fullPath) {
  const { note, sha256, shortId, noteStatus } = payload;
  const rows = note.observations;
  const frame = {
    truncated: true, sha256, shortId, noteStatus, notePath: fullPath,
    ...(payload.verifiedScope !== undefined && { verifiedScope: payload.verifiedScope }),
    ...(payload.lockReleased === false && {
      lockReleased: false, lockRecovery: payload.lockRecovery, retryable: false,
    }),
  };
  const includeScopeDetails = target => {
    for (const key of SCOPE_DETAILS) includeField(target, target, key, payload[key], cap);
  };
  const build = n => ({
    ...frame, omittedObservations: rows.length - n,
    note: { observations: rows.slice(rows.length - n) },
  });
  const latest = rows.at(-1);
  const minimal = latest && { id: latest.id, level: latest.level, region: latest.region, cropEvidence: latest.cropEvidence, text: "",
    textTruncated: true, originalTextBytes: Buffer.byteLength(latest.text ?? "") };
  if (!fit({ ...build(0), note: { observations: latest ? [minimal] : [] } }, cap) && typeof sha256 === "string") {
    frame.notePath = "notes/" + sha256.slice(0, 2) + "/" + sha256 + ".json";
    frame.relativeToVault = true;
  }
  const page = largestPage(rows.length, build, cap);
  if (!page) return null;
  const result = JSON.parse(page);
  if (rows.length && !result.note.observations.length) {
    const { id, level, region, cropEvidence, text } = latest;
    if (typeof text === "string") {
      const row = { id, level, region, cropEvidence, text };
      const one = build(0);
      one.omittedObservations--;
      one.note.observations = [row];
      const whole = fit(one, cap);
      if (!whole) Object.assign(row, minimal);
      includeScopeDetails(one);
      if (whole) return modelJson(one);
      if (fullPath && !one.relativeToVault) includeField(one, one, "fullPath", fullPath, Math.floor(cap / 2));
      const shortened = largestPage(Math.min(row.originalTextBytes, cap), n => {
        row.text = truncateUtf8Safe(text, n);
        return one;
      }, cap);
      if (shortened) return shortened;
    }
  }
  includeScopeDetails(result);
  if (!result.relativeToVault && fullPath) includeField(result, result, "fullPath", fullPath, cap);
  if (note.sources?.length) {
    const sourcePage = largestPage(note.sources.length, n => ({
      ...result, omittedSources: note.sources.length - n,
      note: { ...result.note, sources: note.sources.slice(note.sources.length - n) },
    }), cap);
    if (sourcePage) Object.assign(result, JSON.parse(sourcePage));
  }
  for (const [key, value] of Object.entries(note)) {
    if (key !== "sources" && key !== "observations") includeField(result, result.note, key, value, cap);
  }
  return modelJson(result);
}

export function serializeBoundedJson(payload, maxBytes = MAX_INLINE_BYTES, fallbackPath = null) {
  const cap = Number.isInteger(maxBytes) ? Math.min(maxBytes, MAX_INLINE_BYTES) : MAX_INLINE_BYTES;
  const complete = fit(payload, cap);
  if (complete) return complete;

  const summary = { truncated: true, ...fields(payload, COMMIT_FIELDS) };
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

  if (Array.isArray(payload?.note?.observations)) {
    const read = serializeNoteRead(payload, cap, fullPath);
    if (read) return read;
    summary.omittedObservations = payload.note.observations.length;
  }

  // Prefer exact omission counts over a path that no longer fits. Never return a partial path.
  const small = fit(summary, cap);
  if (small) return small;
  delete summary.fullPath;
  return fit(summary, cap) ?? fit(fields(payload, COMMIT_FIELDS), cap) ?? (cap >= 2 ? "{}" : "0");
}

// Keep every file and original region, including slot ownership on packed sheets.
export function serializeCrops(result, cropsDir) {
  if (result.count === 1) {
    const single = fit(result, MAX_INLINE_BYTES);
    if (single) return single;
  }
  const crops = result.crops.map(entry => {
    const file = path.basename(entry.outputPath);
    if (entry.packed && Array.isArray(entry.packedRegions)) {
      return {
        file, packed: true, pixelExact: entry.pixelExact, size: entry.size,
        packedRegions: entry.packedRegions.map(({ slot, readId, label, region, dst }) => ({
          slot, ...(readId ? { readId } : {}), ...(label ? { label } : {}), region, ...(dst ? { dst } : {}),
        })),
      };
    }
    const { readId, region, label } = entry;
    return { file, ...(readId ? { readId } : {}), region, ...(label ? { label } : {}) };
  });
  const { idMode, ...metadata } = result;
  const compact = { ...metadata, ...(idMode ? { idMode } : {}), cropsDir, crops };
  let text = fit(compact, MAX_INLINE_BYTES);
  if (text) return text;
  const regions = crops.flatMap(c => c.packedRegions ?? [c]);
  if (regions.some(r => r.label)) {
    for (const r of regions) delete r.label;
    compact.labelsOmitted = true;
    text = fit(compact, MAX_INLINE_BYTES);
    if (text) return text;
  }
  compact.cropsDir = "crops";
  compact.relativeToVault = true;
  text = fit(compact, MAX_INLINE_BYTES);
  if (text) return text;
  if (regions.some(r => r.dst)) {
    // Preserve the only locator for tiles too narrow for even a 1x ID
    // (4px padding per side, 5px glyphs with a 1px gap).
    const headerless = [];
    for (const r of regions) {
      if (r.dst && r.readId && r.dst.w - 8 < String(r.readId).length * 6 - 1) headerless.push(r);
      else delete r.dst;
    }
    compact.dstOmitted = true;
    if (headerless.length) {
      text = fit(compact, MAX_INLINE_BYTES);
      if (text) return text;
      for (const r of headerless) delete r.dst;
    }
    text = fit(compact, MAX_INLINE_BYTES);
    if (text) return text;
  }
  return finishManifest({
    ...fields(compact, ["idMode", "count", "packed", "regionCount", "crops", "cropsDir", "relativeToVault",
      "labelsOmitted", "dstOmitted", ...COMMIT_FIELDS, "sha256", "shortId", "originalSize"]),
    truncated: true,
  }, result);
}

// Never truncate a sheet by dropping images: read IDs, refs and paths must
// still identify every occurrence. Keep the original rows for delivery review.
export function serializeSheet(result, vaultDir, cropsDir) {
  let text = fit(result, MAX_INLINE_BYTES);
  if (text) return text;

  const entries = [];
  function withoutTitle({ title, ...entry }) {
    entries.push(entry);
    return entry;
  }
  const sheets = result.sheets.map(sheet => {
    if (sheet.standalone) return withoutTitle(sheet);
    const key = sheet.packedRegions ? "packedRegions" : "slots";
    return { ...sheet, [key]: sheet[key].map(withoutTitle) };
  });
  const out = { ...result, sheets, titlesOmitted: true };
  text = fit(out, MAX_INLINE_BYTES);
  if (text) return text;

  out.relativeToVault = true;
  out.cropsDir = path.relative(vaultDir, cropsDir);
  for (const sheet of sheets) {
    if (sheet.standalone) {
      const blob = path.isAbsolute(sheet.blobPath) ? path.relative(vaultDir, sheet.blobPath) : sheet.blobPath;
      sheet.blobPath = blob.split(path.sep).join("/");
    } else {
      sheet.file = path.basename(sheet.outputPath);
      delete sheet.outputPath;
    }
  }
  text = fit(out, MAX_INLINE_BYTES);
  if (text) return text;

  out.detailsOmitted = true;
  const headerless = [];
  for (const entry of entries) {
    for (const key of ["date", "size", "noteStatus", "reason"]) delete entry[key];
    if (!entry.dst) continue;
    const header = computeHeaderPlan(entry.readId, entry.region, entry.dst.w, SHEET_HEADER_HEIGHT, { showOrigin: false });
    if (header.mode === "none") headerless.push(entry);
    else delete entry.dst;
  }
  text = fit(out, MAX_INLINE_BYTES);
  if (text) return text;

  // The unique ref already identifies the image, even for a 64-digit
  // collision. Prefer the only locator for a narrow tile to a second digest.
  for (const entry of entries) delete entry.sha256;
  text = fit(out, MAX_INLINE_BYTES);
  if (text) return text;
  if (headerless.length) {
    for (const entry of headerless) delete entry.dst;
    text = fit(out, MAX_INLINE_BYTES);
    if (text) return text;
  }

  // A direct blob is intrinsically cached and never packed. Omitting those
  // redundant flags leaves room for all 25 full-length refs plus recovery.
  for (const sheet of sheets) {
    if (!sheet.standalone) continue;
    delete sheet.cached;
    delete sheet.packed;
  }
  const compact = {
    ...fields(out, ["mode", "grid", "idMode", "count", "matched", "scanned", "skipped", "sheets",
      "cropsDir", "relativeToVault", "titlesOmitted", "detailsOmitted", "nextCursor", ...COMMIT_FIELDS]),
    truncated: true,
  };
  if (!fit(compact, MAX_INLINE_BYTES)) throw new Error("Invalid sheet manifest");
  return finishManifest(compact, result);
}

// A page manifest is indivisible: generic list truncation would lose reading order
// and the ownership boundary between neighboring pages.
export function serializePages(result, vaultDir) {
  const cropsDir = result.cropsDir ?? path.join(vaultDir, "crops");
  const absolute = fit({ ...result, cropsDir }, MAX_INLINE_BYTES);
  if (absolute) return absolute;
  const relative = fit({ ...result, cropsDir: "crops", relativeToVault: true }, MAX_INLINE_BYTES);
  if (relative) return relative;

  // At most 32 generated rows, with bounded integer coordinates and fixed
  // suffixes. Reserve the complete table and recovery flags before adding
  // metadata. Error messages are not bounded by their Unicode point count.
  const compact = {
    layout: "pages", count: result.count, pages: result.pages,
    ...fields(result, COMMIT_FIELDS), truncated: true, cropsDir: "crops", relativeToVault: true,
  };
  for (const key of ["sha256", "pixelExact", "maxNoteLevel", "filePrefix", "scale", "axis", "originalSize",
    "virtualSize", "overlap", "exifOrientation", "strategy", "shortId", "orientationNote"]) {
    includeField(compact, compact, key, result[key]);
  }
  return finishManifest(compact, result);
}

// Never paginate a manifest to fit optional diagnostics. Measure each
// shortened field after JSON escaping, which may expand control characters.
function finishManifest(compact, result) {
  for (const key of ["pendingError", "lockError", "indexError"]) {
    if (result[key]) includeField(compact, compact, key, truncateUtf8Safe(result[key], 160));
  }
  return modelJson(compact);
}

function serializeOverview(result, vaultDir) {
  if (result.layout === "pages") return serializePages(result, vaultDir);
  const direct = fit(result, MAX_INLINE_BYTES);
  if (direct) return direct;
  const outputPath = path.relative(vaultDir, result.outputPath);
  return serializeBoundedJson({ ...result, outputPath, relativeToVault: true });
}

const COMMIT_FIELDS = [
  "blobPublished", "archiveCommitted", "noteCommitted", "indexUpdated", "pendingRecovery",
  "recovery", "recoveryRequired", "lockReleased", "lockRecovery", "retryable", "deduplicated",
  "renderCompleted", "retryBy", "retryAfterMs",
];

function fields(data, keys) {
  return Object.fromEntries(keys.filter(key => data?.[key] !== undefined).map(key => [key, data[key]]));
}

export function needsRecovery(item) {
  return item.indexUpdated === false || item.pendingRecovery || item.lockReleased === false || !!item.recovery;
}

export function inspectReport(vault, results) {
  const items = results.map((item, i) => {
    const ok = !item.error && item.noteCommitted !== false;
    const status = { i, ok, shortId: item.shortId ?? item.sha256?.slice(0, 12) ?? null };
    if (!ok || item.overviewError) status.code = item.code ?? (ok ? "OVERVIEW_FAILED" : "INSPECT_FAILED");
    return { ...item, ...status };
  });
  const count = items.length;
  const failed = items.filter(item => !item.ok).length;
  const succeeded = count - failed;
  const overviewFailed = items.filter(item => item.overviewError).length;
  const partial = succeeded > 0 && (failed > 0 || overviewFailed > 0 || items.some(needsRecovery));
  return { vaultDir: vault.root, count, succeeded, failed, overviewFailed, partial, truncated: false, items };
}

const INSPECT_FACTS = [...COMMIT_FIELDS, "code", "overviewCode"];
const INSPECT_ROUTING = ["noteStatus", "verifiedScope", "fitsLosslessReadFile", "pixelOpsSupported", "maxNoteLevel"];
const INSPECT_PATHS = ["overviewPath", "notePath", "blobPath"];
const INSPECT_PREVIEW = ["overviewLayout", "foldAxis", "foldCount", "pageCount", "bandsOmitted",
  "overviewSize", "overviewStrategy", "overviewCached"];

function inspectSummary(message, code, budget) {
  // A single control character can cost six bytes after JSON escaping.
  const line = cleanUnicode(message ?? "").replace(/[\s\x00-\x1f]+/gu, " ").trim();
  return truncateUtf8Safe(line || code, budget);
}

// No generic pagination: reserve all slots and their routing decisions before
// spending a single byte on paths, extended diagnostics or user metadata.
function serializeInspect(report) {
  const complete = fit(report, MAX_INLINE_BYTES);
  if (complete) return complete;
  const { vaultDir, items, ...stats } = report;
  // P0: totals and identities are bounded by the 20-slot input limit.
  const out = { ...stats, truncated: true, items: items.map(({ i, ok, shortId }) => ({ i, ok, shortId })) };
  const add = (key, get = item => item[key]) => {
    for (const item of items) includeField(out, out.items[item.i], key, get(item));
  };

  // P1 + P2: shorten summaries together, never at the expense of a later
  // slot's recovery facts or a false-valued routing flag.
  const core = items.map(item => ({
    ...out.items[item.i], ...fields(item, INSPECT_FACTS), ...(item.ok && fields(item, INSPECT_ROUTING)),
  }));
  for (const budget of [64, 16, 4]) {
    for (const item of items) {
      if (!item.ok) core[item.i].error = inspectSummary(item.error, item.code, budget);
      if (item.overviewError) core[item.i].overviewError = inspectSummary(item.overviewError, item.code, budget);
    }
    if (fit({ ...out, items: core }, MAX_INLINE_BYTES)) {
      out.items = core;
      break;
    }
  }
  if (out.items !== core) {
    // Out-of-contract codes or metadata: keep the cap even if the mandatory
    // fields alone cannot fit. Do not spend anything on lower tiers.
    for (const key of [...INSPECT_FACTS, "error", ...INSPECT_ROUTING, "overviewError"]) {
      add(key, item => core[item.i][key]);
    }
    return modelJson(out);
  }

  // P3: retry references and precision first. Never infer preview fields
  // from the original image's dimensions or format.
  add("sha256", item => item.retryBy === "sha256" ? item.sha256 : undefined);
  for (const key of ["pixelExact", "pagesPixelExact"]) add(key);
  add("sha256", item => item.retryBy !== "sha256" ? item.sha256 : undefined);
  const absolute = {
    ...out, vaultDir,
    items: items.map(item => ({ ...core[item.i], ...fields(item, [...INSPECT_PATHS, ...INSPECT_PREVIEW]) })),
  };
  if (fit(absolute, MAX_INLINE_BYTES)) {
    Object.assign(out, absolute);
  } else {
    // Use one path convention across the batch, prioritizing the path
    // indicated by each reading decision over secondary paths.
    const relative = includeField(out, out, "relativeToVault", true);
    const addPath = (key, when) => {
      if (relative) add(key, item => item[key] && when(item) ? path.relative(vaultDir, item[key]) : undefined);
    };
    addPath("overviewPath", () => true);
    addPath("notePath", item => item.noteStatus === "verified-1:1");
    addPath("blobPath", item => item.fitsLosslessReadFile);
    for (const key of INSPECT_PREVIEW) add(key);
    addPath("blobPath", item => !item.fitsLosslessReadFile);
    addPath("notePath", item => item.noteStatus !== "verified-1:1");
    if (!out.items.some(row => INSPECT_PATHS.some(key => row[key]))) delete out.relativeToVault;
  }

  // P4: original image facts and detailed navigation tables.
  for (const key of [
    "bytes", "width", "height", "format", "exifOrientation", "fitsReadFileSize", "isLongStrip",
    "bitDepth", ...SCOPE_DETAILS, "strips", "readingBands", "bandsOmittedReason", "pixelOpsReason", "orientationNote",
  ]) add(key);

  // P5: expand diagnostics only after the entire batch has had a chance.
  for (const key of ["error", "overviewError"]) {
    add(key, item => item[key] ? inspectSummary(item[key], item.code, 240) : undefined);
  }
  for (const key of ["indexError", "lockError", "pendingError", "input"]) {
    add(key, item => item[key] ? truncateUtf8Safe(item[key], 240) : undefined);
  }
  for (const key of [
    "recommendation", "mimeType", "seenCount", "sourcesCount", "fileMtime", "userTitle",
    "aiTitle", "summary", "tags", "projects", "clients", "originalNames", "sources",
  ]) add(key);
  return modelJson(out);
}

function serializeIndexStats(stats) {
  const text = fit(stats, MAX_INLINE_BYTES);
  if (text) return text;
  // Client names and paths are arbitrary strings. Never show a partial path
  // or silently present a subset of the client counts as the whole vault.
  const { vaultDir, indexPath, byClient, ...totals } = stats;
  const entries = Object.entries(byClient);
  const compact = { ...totals, byClient: {}, omittedClients: entries.length, truncated: true };
  includeField(compact, compact, "vaultDir", vaultDir);
  includeField(compact, compact, "indexPath", indexPath);
  return largestPage(entries.length, n => ({
    ...compact, byClient: Object.fromEntries(entries.slice(0, n)), omittedClients: entries.length - n,
  }), MAX_INLINE_BYTES);
}

// Called only for a row that cannot fit on an otherwise empty page. Keep
// short fields first, then the longest complete list prefixes / summary.
function compactIndexItem(frame, item) {
  const row = { ref: item.ref, truncated: true };
  const payload = { ...frame, items: [row] };
  const long = [];
  for (const [key, value] of Object.entries(item)) {
    if (key === "summary" || Array.isArray(value)) long.push([key, value]);
    else includeField(payload, row, key, value);
  }
  for (const [key, value] of long) {
    if (includeField(payload, row, key, value)) continue;
    const list = Array.isArray(value);
    const partial = largestPage(list ? value.length : Buffer.byteLength(value), n => ({
      ...payload, items: [{ ...row, [key]: list ? value.slice(0, n) : truncateUtf8Safe(value, n, "…") }],
    }), MAX_INLINE_BYTES);
    if (partial) row[key] = JSON.parse(partial).items[0][key];
  }
  return { ...fields(row, Object.keys(item)), truncated: true };
}

function encodeIndexItem(item) {
  // Don't retain a multi-megabyte summary or list in a snapshot when even
  // the bare row already exceeds the entire allowance for a page.
  const text = fit(item, MAX_INLINE_BYTES) ?? modelJson(compactIndexItem({}, item));
  // Each cached row owns exactly its UTF-8 storage, never a shared pool slab.
  const data = Buffer.allocUnsafeSlow(Buffer.byteLength(text, "utf8"));
  data.write(text, "utf8");
  return data;
}

// Only the serializer commits progress. A hit rejected by the byte frame
// keeps its decision on the cursor, not the note or a slice of its body.
export function serializeIndexPage(page, vault, limits = defaultIndexQueries.scan) {
  const items = [];
  const total = page.rows.length;
  // Even direct callers get a bounded, canonical warning. The diagnostic
  // is capped at 240 code points (at most 1440 bytes after JSON escaping).
  const recovery = releaseStatus(page.recovery ?? {});
  const frame = (scanned, count, skipped) => ({
    ...(!page.deep || scanned === total ? { matched: page.deep ? count : total } : {}),
    ...(page.deep && { scanned }), ...(skipped && { skipped }),
    items, nextCursor: scanned === total ? null : page.nextCursor, ...recovery,
  });
  // Non-matches after an accepted hit can still increase the counters.
  const reserve = { ...frame(total, total, page.deep ? total : 0), nextCursor: page.nextCursor };
  for (const { item, decision } of scanIndex(page, vault, limits)) {
    const skipped = page.skipped + (decision.skipped ? 1 : 0);
    if (item) {
      const trial = frame(page.scanned + 1, page.matched + 1, skipped);
      items.push(item);
      if (!fit(trial, MAX_INLINE_BYTES)) {
        items.pop();
        if (items.length) {
          const saved = fit(decision, MAX_INLINE_BYTES);
          page.pending = saved ? JSON.parse(saved) : { match: true, truncated: true };
          break;
        }
        items.push(compactIndexItem(trial, item));
      }
      page.matched++;
    }
    page.pending = null;
    page.skipped = skipped;
    page.scanned++;
    if (items.length === page.limit || (item && !fit(reserve, MAX_INLINE_BYTES - 1))) break;
  }
  const text = fit(frame(page.scanned, page.matched, page.skipped), MAX_INLINE_BYTES);
  // Never commit a page if even its mandatory envelope cannot be represented.
  if (!text) throw Object.assign(new Error("Invalid index page envelope"), { code: "INDEX_PAGE_TOO_LARGE", details: recovery });
  return text;
}

// A truncation must never hide that a note is already committed.
export function serializeReceipt(receipt) {
  const text = fit(receipt, MAX_INLINE_BYTES);
  if (text) return text;
  const compact = { truncated: true };
  const fields = ["sha256", "shortId", ...COMMIT_FIELDS, "summaryApplied", "cropEvidence", "cropEvidenceByRow", "code", "appended", "firstId",
    "lastId", "noteStatus", "verifiedScope", ...SCOPE_DETAILS, "observationId", "levelRecorded", "region", "error", "notePath"];
  for (const key of new Set([...fields, ...Object.keys(receipt)])) includeField(compact, compact, key, receipt[key]);
  return modelJson(compact);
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
    if (!Number.isSafeInteger(value) || value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) fail();
  } else if (schema.type === "number") {
    if (!Number.isFinite(value)) fail();
  } else if (typeof value !== schema.type || (schema.enum && !schema.enum.includes(value))) {
    fail();
  }
}

export function toolError(err) {
  const error = truncateUtf8Safe(err.message || "Tool execution failed", 1000);
  return { error, ...(err.code && { code: err.code }), ...err.details };
}

function validateNote(a) {
  const action = resolveNoteAction(a);
  const flat = Object.keys(observation).some(key => Object.hasOwn(a, key));
  if (flat && a.observations) throw new InvalidParamsError("observations and flat fields are mutually exclusive");
  if (action !== "append" && (flat || a.observations)) {
    throw new InvalidParamsError("Observation fields require append");
  }
  if (action === "append") {
    for (const row of a.observations ?? [a]) {
      if (!row.level || !row.content?.trim()) throw new InvalidParamsError("append requires level and non-empty content");
      if (row.full && row.region) throw new InvalidParamsError("full=true and region are mutually exclusive");
    }
  }
  return action;
}

function renderResult(name, vault, data) {
  if (name === "iris_index") return data; // already bounded atomically with the cursor commit
  if (name === "iris_sheet") return { text: serializeSheet(data, vault.root, vault.cropsDir) };
  if (name === "iris_note") {
    return { text: data.note ? serializeBoundedJson(data, MAX_INLINE_BYTES, data.notePath) : serializeReceipt(data) };
  }
  if (name === "iris_inspect") {
    const report = inspectReport(vault, data);
    return { text: serializeInspect(report), isError: report.succeeded === 0 };
  }
  return { text: name === "iris_crop" ? serializeCrops(data, vault.cropsDir) : serializeOverview(data, vault.root) };
}

const defaultIndexQueries = new IndexQueries();
const defaultSheetQueries = new SheetQueries();

export function executeTool(name, args = {}, context = null, queries = defaultIndexQueries, sheetQueries = defaultSheetQueries) {
  context ??= {};
  const data = executeModel(name, args, context, queries, sheetQueries, false);
  return renderResult(name, context.vault, data);
}

function executeModel(name, args = {}, context, queries, sheetQueries, allowJoin) {
  const schema = TOOL_SCHEMAS.get(name);
  if (!schema) throw new UnknownToolError(name);
  validateArg(args, schema, name);
  const a = args;
  if (a.ref !== undefined && !a.ref.trim()) throw new InvalidParamsError("ref must be non-empty");
  if (a.vaultDir !== undefined && !a.vaultDir.trim()) throw new InvalidParamsError("vaultDir must be non-empty");
  const action = name === "iris_note" ? validateNote(a) : null;
  if (name === "iris_crop") {
    if ((a.boxes !== undefined) === (a.grid !== undefined)) {
      throw new InvalidParamsError('Provide exactly one of non-empty "boxes" or "grid"');
    }
    if (a.pack !== undefined && typeof a.pack !== "boolean") throw new InvalidParamsError("pack must be a boolean");
  }
  if (name === "iris_sheet") {
    // Lease a continuation before binding the vault or waiting for an
    // unlock. Failures before prepareSheet takes over must release it too.
    const page = sheetQueries.prepare(a);
    const fail = err => { sheetQueries.release(page); throw err; };
    try {
      const out = bindModel(name, a, action, page, context, sheetQueries, allowJoin);
      return out instanceof Promise ? out.catch(fail) : out;
    } catch (err) { return fail(err); }
  }
  return bindModel(name, a, action, name === "iris_index" ? queries.prepare(a) : null, context, queries, allowJoin);
}

function bindModel(name, a, action, page, context, queries, allowJoin) {
  // Cursor ownership survives a default switch. Never consult the new
  // default for a continuation, or for a tool with its own explicit root.
  const root = a.vaultDir ?? page?.root;
  let config = null;
  if (!root) {
    // Bind any valid config snapshot that does not need first-run adoption
    // read-only before awaiting any lock barrier. Never swallow config read
    // errors and re-select a different default after an async wait.
    const preview = resolveConfig({ ...context?.configOptions, adopt: false });
    if (name === "iris_index" || !needsAdoption(context?.configOptions)) {
      config = preview;
    } else {
      const adoptAndVerify = () => {
        const adopted = resolveConfig(context?.configOptions);
        if (adopted.physicalKey !== preview.physicalKey || adopted.vaultEpoch !== preview.vaultEpoch) {
          throw Object.assign(new Error("IRIS vault changed while waiting for configuration unlock"), {
            details: { code: "VAULT_CHANGED" },
          });
        }
        return adopted;
      };
      const cfgUnlock = allowJoin ? pendingUnlockFor(physicalKey(configPathOf(context?.configOptions)), preview.physicalKey) : null;
      if (cfgUnlock) {
        if (context.conversation) context.historyClearEpoch = readClearEpoch(preview.root, context.conversation);
        return cfgUnlock.then(() => {
          const adopted = adoptAndVerify();
          const vault = IrisVault.forRequest(adopted.root, context?.configOptions);
          return finishModelForVault(name, a, action, page, adopted, vault, context, queries, allowJoin);
        });
      }
      config = adoptAndVerify();
    }
  }
  const vault = IrisVault.forRequest(root ?? config.root, context?.configOptions);
  if (page?.root && physicalKey(page.root) !== vault.physicalKey) {
    throw new InvalidParamsError("cursor belongs to another vault");
  }
  return finishModelForVault(name, a, action, page, config, vault, context, queries, allowJoin);
}

function finishModelForVault(name, a, action, page, config, vault, context, queries, allowJoin) {
  if (context) context.vault = vault;
  // A clear during a prewarm unlock wait must also fence this dispatch.
  if (context?.conversation) context.historyClearEpoch ??= readClearEpoch(vault.root, context.conversation);
  // Index reads never take .vault.lock, even on the first page. Keep the
  // entire cursor check/serialize/commit sequence synchronous.
  const vaultUnlock = allowJoin && name !== "iris_index" ? pendingUnlockFor(vault.physicalKey) : null;
  if (vaultUnlock) {
    return vaultUnlock.then(() => runBoundModel(name, a, action, page, config, vault, context, queries, allowJoin));
  }
  return runBoundModel(name, a, action, page, config, vault, context, queries, allowJoin);
}

function runBoundModel(name, a, action, page, config, vault, context, queries, allowJoin) {
  const protectedPaths = context?.batch?.protect(vault);
  const evidence = context?.evidence;
  const finish = data => {
    if (context) context.data = data;
    return data;
  };

  if (name === "iris_sheet") {
    const plan = prepareSheet(vault, a, { queries, page, protectedPaths });
    context.deleteGen = plan.deleteGen;
    context.sources = plan.evidenceSources;
    if (evidence) evidence.sources = plan.evidenceSources;
    if (allowJoin && a.grid === "pack" && plan.pendingPackTargets) {
      const fail = err => { plan.release(); throw err; };
      try {
        const pending = joinSheetPrewarm(vault, config, plan.pendingPackTargets);
        if (pending) return pending.then(() => plan.render({ joined: true }), fail).then(finish);
      } catch (err) { return fail(err); }
    }
    return finish(plan.render());
  }

  if (["iris_inspect", "iris_overview", "iris_crop"].includes(name)) {
    // A batch can yield between rows, during a worker join or on stdout.
    // Never refresh a replacement cache or pin replacement sources later.
    if (context.batch) context.deleteGen = readGenerations(vault.root).deleteGen;
    const opts = context?.batch ? { ...a, protectedPaths } : a;
    const onRecoveryLockFailure = status => context?.batch?.observe(vault, status);
    const join = allowJoin ? (item, artifacts) => joinPrewarm(vault, config, item, artifacts) : undefined;
    if (name === "iris_inspect") {
      const data = vault.inspect(a.paths, opts, join);
      return data instanceof Promise ? data.then(finish) : finish(data);
    }
    const prepare = name === "iris_crop" ? prepareCropRef : prepareOverviewRef;
    const plan = prepare(vault, a.ref, opts, {
      client: a.client || "agy", project: a.project, conversationId: a.conversationId, onRecoveryLockFailure,
    });
    // Pin the canonical source before a possible worker wait/cache hit.
    // This is not evidence until output review AND stdout delivery succeed.
    if (context?.batch) {
      const { blobRelPath, bytes } = plan.item;
      try {
        const file = vault.absPath(blobRelPath);
        const sourceIdentity = sourceFileIdentity(file, bytes);
        context.source = { file, identity: sourceIdentity };
        if (evidence && (name === "iris_crop" || a.layout === "pages")) {
          evidence.source = { blobRelPath, bytes, sourceIdentity };
        }
      } catch { /* Missing or unverifiable source: deliver normally without proof. */ }
    }
    const pending = join?.(plan.item, plan.artifacts);
    return pending ? pending.then(plan.render).then(finish) : finish(plan.render());
  }

  if (name === "iris_note") {
    if (action === "read") {
      const res = vault.readNote(a.ref);
      if (context) context.data = { shortId: res.shortId, ...releaseStatus(res) };
      return res;
    }
    const coverage = evidence && (({ sha256, sourceIdentity, region }) => evidence.tracker.coverage({
      sessionKey: evidence.sessionKey, physicalVaultKey: vault.physicalKey,
      conversationId: evidence.conversationId, sha256, sourceIdentity,
    }, region));
    const receipt = action === "append"
      ? vault.appendNote(a.ref, a, { coverage })
      : vault.updateMeta(a.ref, { ...a, client: a.client || "agy" });
    if (context) context.data = receipt;
    return receipt;
  }

  queries.checkGeneration(page, vault);
  const index = page.root ? null : vault.loadIndexReadOnly({ forQuery: true });
  if (index) page.recovery = releaseStatus(index);
  if (context && page.recovery?.lockReleased === false) context.data = page.recovery;
  try {
    if (page.stats) {
      // Only the model projection merges cleaned keys, once per image.
      const stats = vault.indexStats(index, names => new Set(names.map(cleanUnicode)));
      const text = serializeIndexStats(stats);
      queries.checkGeneration(page, vault);
      return { text };
    }
    if (index) queries.freeze(page, vault, index, encodeIndexItem, MAX_INLINE_BYTES);
    const text = serializeIndexPage(page, vault, queries.scan);
    queries.checkGeneration(page, vault);
    queries.commit(page);
    return { text };
  } catch (err) {
    if (page.recovery?.lockReleased === false) err.details = { ...err.details, ...page.recovery };
    throw err;
  }
}

function rpcError(id, code, message, data) {
  // Leave room for JSON escaping even for arbitrary method names and diagnostics.
  const error = { code, message: truncateUtf8Safe(message, 1000) };
  if (data) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

function outputPaths(data) {
  if (Array.isArray(data)) return data.filter(item => item.overviewStrategy !== "direct-blob")
    .map(item => item.overviewPath).filter(Boolean);
  if (data.crops) return data.crops.map(crop => crop.outputPath);
  if (data.sheets) return data.sheets.filter(s => !s.standalone && s.outputPath).map(s => s.outputPath);
  if (data.pages) return data.pages.map(page => path.join(data.cropsDir, data.filePrefix + page.suffix));
  return data.outputPath && data.strategy !== "direct-blob" ? [data.outputPath] : [];
}

function expiredOutput(data) {
  const failed = {
    code: "OUTPUT_EXPIRED", error: "OUTPUT_EXPIRED: a derived output expired before delivery",
    sha256: data.sha256, shortId: data.shortId, archiveCommitted: false,
  };
  for (const key of [...COMMIT_FIELDS, "lockError", "indexError", "pendingError"]) {
    if (key !== "retryBy" && data[key] !== undefined) failed[key] = data[key];
  }
  return { ...failed, renderCompleted: false, ...(data.sha256 && !needsRecovery(data) && { retryBy: "sha256" }) };
}

function reviewRelease(review) {
  return {
    ...releaseStatus(review),
    ...(review?.pendingRecovery ? fields(review, ["pendingRecovery", "recovery", "retryable"]) : {}),
  };
}

function reviewOutput({ vault, name, data, paths, result }, review) {
  const { expired } = review;
  const release = reviewRelease(review);
  const missing = paths.some(file => expired.has(file));
  if (!missing && release.lockReleased !== false) return;
  let out;
  if (Array.isArray(data)) {
    for (const item of data) {
      if (!item.overviewPath) continue;
      Object.assign(item, release);
      if (!expired.has(item.overviewPath)) continue;
      const { error, ...failure } = expiredOutput(item);
      const recommendation = needsRecovery(item) ? "Complete recovery before reading." : "Retry preview by SHA-256.";
      Object.assign(item, failure, { overviewError: error, recommendation });
      for (const key of ["overviewPath", "overviewLayout", "overviewCached", "overviewSize", "overviewStrategy",
        "pixelExact", "maxNoteLevel", "foldAxis", "foldCount", "strips", "pageCount", "pagesPixelExact",
        "readingBands", "bandsOmitted", "bandsOmittedReason"]) delete item[key];
    }
    out = renderResult(name, vault, data);
  } else if (missing) {
    out = { text: serializeReceipt(expiredOutput({ ...data, ...release })), isError: true };
  } else out = renderResult(name, vault, Object.assign(data, release));
  result.content[0].text = out.text;
  result.isError = out.isError ?? false;
}

// Fall back to the already bounded receipt, not the object whose review
// just failed. Never forward a path that could not be confirmed.
function failReview(result, review) {
  const saved = JSON.parse(result.content[0].text);
  const release = reviewRelease(review);
  const failure = expiredOutput({ ...saved, ...release });
  if (saved.items) {
    failure.items = saved.items.map(item => fields(item, ["i", "ok", "shortId", "sha256", "code", ...COMMIT_FIELDS]));
  }
  result.content[0].text = serializeReceipt(failure);
  result.isError = true;
}

// Use the final, bounded receipt as the source of truth. A successful render
// can still fail delivery; logging it before review would report false success.
function logModelResult({ vault, name, started, result, diagnostics, totalBytes }, transportFailed) {
  if (!vault) return;
  try {
    const data = JSON.parse(result.content[0].text);
    if (result.isError) data.ok = false;
    if (data.items?.some(item => item.code === "OUTPUT_EXPIRED")) data.code = "OUTPUT_EXPIRED";
    const error = transportFailed ? { code: "TRANSPORT_FAILED" } : undefined;
    const failedDelivery = transportFailed || result.isError || data.partial ||
      data.code === "OUTPUT_EXPIRED" || data.code === "TRANSPORT_FAILED";
    recordResult(vault, name.slice(5), started, data, error, {
      ...diagnostics, totalBytes, ...(failedDelivery && { cached: undefined }),
    });
  } catch { /* diagnostics must never affect the model receipt */ }
}

// Pins come from the render plan, never from compact JSON or a later index
// lookup. One stale source must not credit it or suppress unrelated images.
function recordEvidence(vault, evidence, sha256, source, regions) {
  if (!source || !regions.length) return;
  try {
    const { blobRelPath, bytes, sourceIdentity } = source;
    if (sourceFileIdentity(vault.absPath(blobRelPath), bytes) !== sourceIdentity) return;
    evidence.tracker.record({ sessionKey: evidence.sessionKey, physicalVaultKey: vault.physicalKey,
      conversationId: evidence.conversationId, sha256, sourceIdentity }, regions, evidence.startedSeq);
  } catch { /* Delivery already succeeded; evidence is best effort. */ }
}

// One delivery (a single model call or a legacy array) owns its reservations
// until the writer takes its turn. Never change the shape of its envelope.
// Retain actual absolute paths, not potentially relative/compacted JSON fields.
class OutputBatch {
  constructor(single = false) { this.single = single; }
  #reviewed = false;
  #confirmed = false;
  responses = [];
  events = [];
  reads = [];
  protectedByVault = new Map();
  pending = new Map();
  offline = new Map();

  observe(vault, data) {
    if (!vault || !data) return;
    const status = Array.isArray(data) ? data.find(item => item.lockReleased === false) : data;
    if (status?.lockReleased === false && !this.offline.has(vault.physicalKey)) {
      this.offline.set(vault.physicalKey, fields(status, ["lockReleased", "lockRecovery", "retryable", "lockError"]));
    }
  }

  protect(vault) {
    const key = vault.physicalKey;
    if (this.offline.has(key)) {
      const err = new Error("Vault requires offline lock recovery");
      err.details = { code: "LOCK_RECOVERY_REQUIRED", lockReleased: false, lockRecovery: "offline-lock-recovery", retryable: false };
      throw err;
    }
    if (!this.protectedByVault.has(key)) this.protectedByVault.set(key, new Set());
    return this.protectedByVault.get(key);
  }

  record({ vault, data, startedSeq, evidence, source, sources: sheetSources, deleteGen, conversation, historyClearEpoch },
    { name, arguments: args }, result) {
    if (!vault || !data) return;
    const key = vault.physicalKey;
    const sheetRead = name === "iris_sheet" && data.mode === "refs" && data.grid === "pack";
    if (sheetRead || name === "iris_inspect" || name === "iris_overview" || (name === "iris_crop" && args.boxes)) {
      // Retain references to the rows reviewed in finish(), including full
      // digests that may not fit in a bounded, multi-item inspect receipt.
      if (conversation) {
        const sources = new Map();
        if (sheetRead) {
          // Direct-only packs have no output paths to review. Keep the
          // original pins for confirmation, independently of crop evidence.
          for (const [sha256, { blobRelPath, sourceIdentity }] of sheetSources) {
            try { sources.set(sha256, { file: vault.absPath(blobRelPath), identity: sourceIdentity }); }
            catch { /* do not credit this row */ }
          }
        } else if (name === "iris_inspect") {
          for (const { sha256, blobPath, bytes } of data) {
            if (!blobPath) continue;
            try {
              const file = vault.absPath(blobPath);
              sources.set(sha256, { file, identity: sourceFileIdentity(file, bytes) });
            } catch { /* do not credit this row */ }
          }
          try { if (deleteGen !== readGenerations(vault.root).deleteGen) sources.clear(); }
          catch { sources.clear(); }
        } else sources.set(data.sha256, source);
        this.reads.push({ vault, key, conversation, startedSeq, name, data, result, boxes: args.boxes, sources, deleteGen, historyClearEpoch });
      }
    }
    const paths = outputPaths(data);
    if (!paths.length) return;
    if (!this.pending.has(key)) this.pending.set(key, []);
    this.pending.get(key).push({ vault, name, data, paths, result, evidence, deleteGen });
  }

  finish() {
    const online = new Map();
    for (const [key, requests] of this.pending) {
      if (!this.offline.has(key)) {
        const { vault, deleteGen } = requests[0];
        online.set(key, { vault, deleteGen, paths: this.protectedByVault.get(key) });
      }
    }
    IrisVault.refreshOutputGroups(online);
    for (const [key, requests] of this.pending) {
      const review = online.get(key)?.review ?? {
        expired: this.protectedByVault.get(key), ...this.offline.get(key),
      };
      for (const request of requests) {
        try { reviewOutput(request, review); }
        catch { failReview(request.result, review); }
      }
    }
    this.#reviewed = true;
    return this.single ? this.responses[0] : this.responses;
  }

  log(transportFailed = false) {
    for (const event of this.events) logModelResult(event, transportFailed);
  }

  async confirmDelivery() {
    if (!this.#reviewed || this.#confirmed) return;
    this.#confirmed = true;
    // Crop consumption tracks requested boxes only. For evidence use the
    // reviewed outputs themselves, including grid tiles and auto-splits.
    for (const requests of this.pending.values()) {
      for (const { vault, name, data, result, evidence, deleteGen } of requests) {
        if ((!evidence?.source && !evidence?.sources) || result.isError || needsRecovery(data) ||
            data.renderCompleted === false || data.noteCommitted === false) continue;
        try {
          vault.assertNoDeletePending();
          if (readGenerations(vault.root).deleteGen !== deleteGen) continue;
          if (name === "iris_sheet") {
            if (data.grid !== "pack") continue;
            const seen = new Set();
            for (const sheet of data.sheets) {
              if (sheet.standalone || sheet.pixelExact !== true || sheet.fitsLosslessReadFile !== true) continue;
              for (const { sha256, region: { w, h } } of sheet.packedRegions) {
                if (seen.has(sha256)) continue;
                seen.add(sha256);
                recordEvidence(vault, evidence, sha256, evidence.sources.get(sha256), [{ x: 0, y: 0, w, h }]);
              }
            }
            continue;
          }
          const regions = name === "iris_crop"
            ? data.crops.flatMap(tile => tile.fitsLosslessReadFile !== true
              ? []
              : tile.packed && Array.isArray(tile.packedRegions)
                ? tile.packedRegions.map(r => r.region)
                : [tile.region])
            : data.layout === "pages" && data.pixelExact === true ? data.pages.map(page => page.coreRegion) : [];
          recordEvidence(vault, evidence, data.sha256, evidence.source, regions);
        } catch { /* Best effort. Never alter delivery or consumption on a tracker failure. */ }
      }
    }
    const deliveries = new Map();
    for (const read of this.reads) {
      const { vault, key, conversation, startedSeq, name, data, result, boxes, sources, deleteGen, historyClearEpoch } = read;
      if (result.isError || needsRecovery(data)) continue;
      try {
        let items;
        if (name === "iris_inspect") {
          items = data.filter(row => !row.error && !row.overviewError && row.noteCommitted !== false &&
            row.renderCompleted !== false && !needsRecovery(row));
        } else if (name === "iris_sheet") {
          const shas = new Set();
          for (const sheet of data.sheets) {
            if (sheet.pixelExact !== true || sheet.fitsLosslessReadFile !== true) continue;
            if (sheet.standalone) shas.add(sheet.sha256);
            else if (sheet.packed === true) {
              for (const { sha256 } of sheet.packedRegions) shas.add(sha256);
            }
          }
          if (!shas.size) continue;
          items = Array.from(shas, sha256 => ({ sha256, region: null }));
        } else if (name === "iris_crop") {
          // The renderer may have split one box into overlapping tiles.
          // Repeat its exact clipping/rounding on the original request only.
          const [width, height] = data.originalSize.split("x").map(Number);
          items = boxes.map(box => ({ sha256: data.sha256, region: intersectBox(box, width, height) }));
        } else items = [data];
        vault.assertNoDeletePending();
        if (readGenerations(vault.root).deleteGen !== deleteGen) continue;
        const consumedAt = consumption.record(key, conversation, startedSeq, items, sources, { clearEpoch: historyClearEpoch });
        if (!conversation || !items.length || this.offline.has(key)) continue;
        if (!deliveries.has(key)) deliveries.set(key, []);
        deliveries.get(key).push({ vault, conversation, historyClearEpoch, startedSeq, sources, deleteGen,
          items: items.map(({ sha256, region }) => ({ sha256, region: region ?? null, consumedAt })) });
      } catch { /* A best-effort watermark must not affect stdio delivery. */ }
    }
    // Credit every watermark before any await. Only the optional history
    // write waits for a local unlock, once per physical vault per delivery.
    for (const [key, reads] of deliveries) {
      try {
        const unlockWait = pendingUnlockFor(key);
        if (unlockWait) await unlockWait;
        persistHistory(key, reads);
      } catch { /* Keep unpersisted history in memory; stdout already succeeded. */ }
    }
  }
}

function persistHistory(key, reads) {
  const { vault } = reads[0];
  if (!checkNode(vault.root, "dir") || !fs.existsSync(vault.indexPath)) return;
  const batches = [];
  const written = vault.withLock(() => {
    vault.assertNoDeletePending();
    const { deleteGen } = readGenerations(vault.root);
    for (const read of reads) {
      if (read.deleteGen !== deleteGen || !consumption.allowsHistory(key, read.conversation, read.startedSeq)) continue;
      const items = read.items.filter(({ sha256 }) => consumption.allows(key, sha256, read.startedSeq) &&
        currentSource(vault.root, read.sources?.get(sha256)));
      if (items.length) batches.push({ conversationId: read.conversation, capturedClearEpoch: read.historyClearEpoch,
        startedSeq: read.startedSeq, items });
    }
    if (batches.length) return appendConversationHistoryLocked(vault.root, batches);
  }, { createRoot: false, lockTimeoutMs: 50 });
  if (!written?.ok || written.lockReleased === false) return;
  // A conversation can have multiple starts in a legacy array. Don't mark
  // a newer in-memory read or a pointer evicted by the per-file limits.
  const retained = new Map(written.persisted.map(({ conversationId, items }) =>
    [conversationId, new Set(items.map(historyItemKey))]));
  for (const { conversationId, items, startedSeq } of batches) {
    const keys = retained.get(conversationId);
    if (keys) consumption.markPersisted(key, conversationId, items.filter(item => keys.has(historyItemKey(item))), startedSeq);
  }
}

export function createMcpHandler({ queueRead, deliverWait, indexQueries = new IndexQueries(), sheetQueries = new SheetQueries(),
  vaultDir, prewarm = new PrewarmSession(),
  configOptions = { vaultDir }, launcher, governanceHandlers, evidenceTracker = cropEvidence, onDeleteStep } = {}) {
  let phase = "uninitialized";
  let negotiatedVersion = null;
  let ui = false, antigravity = false;
  const reads = new Map(), waits = new Map();
  const deleteTokens = new DeleteTokenStore();
  const sessionKey = randomUUID();

  function cancelRead(id) {
    const controller = reads.get(id) ?? waits.get(id);
    reads.delete(id);
    waits.delete(id);
    controller?.abort();
  }

  // Remain cancellable through stdout delivery. Prewarm result waiters use
  // their own admission limit and never enter the list/image queue.
  function appRequest(id, execute, wait) {
    if (reads.has(id) || waits.has(id)) return rpcError(id, -32600, "Duplicate App read request id");
    if (!wait && reads.size >= 100) return rpcError(id, -32000, "IMAGE_BUSY");
    const registry = wait ? waits : reads;
    const controller = new AbortController();
    const { signal } = controller;
    registry.set(id, controller);
    async function run(deliver = response => response) {
      try {
        if (signal.aborted) return null;
        const response = await execute(signal);
        return signal.aborted ? null : await deliver(response, signal);
      } finally {
        if (registry.get(id) === controller) registry.delete(id);
      }
    }
    if (wait) return run(deliverWait);
    if (!queueRead) return run();
    queueRead(run, signal);
    return null;
  }

  function handleSingle(msg, batch = null, requestBytes) {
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
      if (method === "notifications/cancelled" && validParams) cancelRead(params?.requestId);
      return null;
    }
    if (!validParams) return rpcError(id, -32602, "params must be an object");
    if (method === "initialize") {
      if (batch || phase !== "uninitialized") return rpcError(id, -32600, "Expected a single initial initialize request");
      const requested = params?.protocolVersion;
      const info = params?.clientInfo;
      if (
        typeof requested !== "string" || !requested.trim() || !isPlainObject(params.capabilities) ||
        !isPlainObject(info) || typeof info.name !== "string" || typeof info.version !== "string"
      ) {
        return rpcError(id, -32602, "initialize requires protocolVersion, capabilities and clientInfo");
      }
      negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      const extensions = params.capabilities.extensions;
      const mimes = extensions?.[UI_EXTENSION]?.mimeTypes;
      ui = negotiatedVersion === "2025-11-25" && Array.isArray(mimes) && mimes.includes(APP_RESOURCE.mimeType);
      antigravity = ui && isPlainObject(extensions[AGY_EXTENSION]);
      phase = "initializing";
      return {
        jsonrpc: "2.0", id,
        result: {
          protocolVersion: negotiatedVersion,
          capabilities: { tools: { listChanged: false }, ...(ui && { resources: { listChanged: false } }) },
          serverInfo: SERVER_INFO,
        },
      };
    }
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "notifications/initialized") return rpcError(id, -32600, "Notifications must not have an id");
    const resource = ui && (method === "resources/list" || method === "resources/read");
    if (!resource && method !== "tools/list" && method !== "tools/call") return rpcError(id, -32601, "Method not found: " + method);
    if (phase !== "ready") return rpcError(id, -32600, "Initialize the MCP session before using tools");

    if (method === "resources/read") {
      if (Object.keys(params ?? {}).some(key => !["uri", "_meta"].includes(key))) return rpcError(id, -32602, "Invalid resource parameters");
      try { return { jsonrpc: "2.0", id, result: readAppResource(params?.uri) }; }
      catch (err) {
        return err instanceof InvalidParamsError ? rpcError(id, -32602, err.message) : rpcError(id, -32603, "UI resource unavailable");
      }
    }
    if (method === "tools/list" || method === "resources/list") {
      if (params?.cursor !== undefined) return rpcError(id, -32602, "Invalid cursor");
      if (resource) return { jsonrpc: "2.0", id, result: { resources: [APP_RESOURCE] } };
      const tools = ui ? [...MODEL_TOOLS, ...negotiatedAppTools(antigravity)] : MODEL_TOOLS;
      return { jsonrpc: "2.0", id, result: { tools } };
    }
    if (typeof params?.name !== "string" || !params.name) return rpcError(id, -32602, "tools/call requires name");
    if (isAppTool(params.name)) {
      if (!ui) return rpcError(id, -32602, "Unknown tool: " + params.name);
      if (Object.keys(params).some(key => !["name", "arguments", "_meta"].includes(key))) {
        return rpcError(id, -32602, "Invalid App tool parameters");
      }
      if (params.name === "iris_app_prewarm" && (requestBytes ?? Buffer.byteLength(JSON.stringify(msg))) > 4096) {
        return rpcError(id, -32602, "Prewarm request exceeds 4 KiB");
      }
      const queued = params.name === "iris_app_image" || params.name === "iris_app_list";
      const wait = params.name === "iris_app_prewarm" && params.arguments?.waitForResult === true &&
        Array.isArray(params.arguments.items) && params.arguments.items.length > 0;
      const binding = queued ? acceptAppRead(params.name, params.arguments, configOptions) : undefined;
      const execute = signal => executeAppTool(params.name, params.arguments, {
        id, meta: params._meta, antigravity, version: SERVER_INFO.version, signal, binding, configOptions, launcher, prewarm,
        governanceHandlers, deleteTokens, evidenceTracker, onDeleteStep,
      }).then(result => ({ jsonrpc: "2.0", id, result }), err => err instanceof InvalidParamsError
        ? rpcError(id, -32602, err.message) : rpcError(id, -32603, "App tool failed"));
      return queued || wait ? appRequest(id, execute, wait) : execute();
    }
    const started = performance.now();
    const sheet = params.name === "iris_sheet";
    const consumableSheet = sheet && Array.isArray(params.arguments?.refs) && params.arguments?.grid === "pack";
    const startedSeq = batch && (!sheet || consumableSheet) ? consumption.start() : undefined;
    const context = { batch, configOptions, startedSeq };
    if (sheet || ["iris_inspect", "iris_crop", "iris_overview", "iris_note"].includes(params.name)) {
      // On a sheet conversationId is a search filter, never host identity.
      const host = params._meta?.[conversationField], claimed = sheet ? undefined : params.arguments?.conversationId;
      const conversationId = conversationKey(sheet || host !== undefined ? host : claimed);
      if (startedSeq !== undefined && params.name !== "iris_note" && conversationId) context.conversation = conversationId;
      // Never use a malformed host or attest an observation attributed to a
      // different conversation. Leave note provenance and validation unchanged.
      if (evidenceTracker && params.name !== "iris_inspect" && conversationId &&
          (claimed === undefined || conversationKey(claimed) === conversationId)) {
        context.evidence = { tracker: evidenceTracker, sessionKey, conversationId, startedSeq: evidenceTracker.start?.() };
      }
    }
    const complete = (out, failure) => completeModel(id, params, context, started, out, failure);
    let out;
    try {
      out = executeModel(params.name, params.arguments, context, indexQueries, sheetQueries, negotiatedVersion === "2025-11-25");
    } catch (err) { return complete(null, err); }
    return out instanceof Promise ? out.then(complete, err => complete(null, err)) : complete(out);
  }

  function completeModel(id, params, context, started, out, failure) {
    const { batch } = context;
    // Even a protocol-level InvalidParamsError can come from inside a
    // vault lock. Register the failed release before any early RPC return.
    batch?.observe(context.vault, context.data);
    // Keep only the small projection alongside the receipt: bounded manifests
    // may omit tile/preview cache flags, and final review can mutate the rows.
    const diagnostics = { source: "mcp" };
    const totalBytes = params.name === "iris_inspect" ? inspectTotalBytes(context.data) : undefined;
    if (!failure && params.name !== "iris_index") {
      Object.assign(diagnostics, resultDiagnostics(params.name.slice(5), context.data));
      try { out = renderResult(params.name, context.vault, out); }
      catch (err) { failure = err; }
    }
    if (failure) {
      batch?.observe(context.vault, failure.details);
      if (failure instanceof UnknownToolError || (failure instanceof InvalidParamsError && !failure.details?.archiveCommitted)) {
        return rpcError(id, -32602, failure.message, failure.details);
      }
      context.data = null;
      out = { isError: true, text: serializeReceipt(toolError(failure)) };
    }
    const result = { content: [{ type: "text", text: out.text }], isError: out.isError ?? false };
    batch?.record(context, params, result);
    if (params.name !== "iris_index") {
      const event = { name: params.name, started, result, vault: context.vault, diagnostics, totalBytes };
      if (batch) batch.events.push(event);
      else logModelResult(event);
    }
    return { jsonrpc: "2.0", id, result };
  }

  function handlePayload(parsed, { deferBatch = false, requestBytes } = {}) {
    if (!Array.isArray(parsed)) {
      if (!deferBatch || parsed?.method !== "tools/call" || !TOOL_SCHEMAS.has(parsed.params?.name)) {
        return handleSingle(parsed, null, requestBytes);
      }
      const delivery = new OutputBatch(true);
      const response = handleSingle(parsed, delivery);
      const collect = result => {
        if (result === null) return null;
        delivery.responses.push(result);
        return delivery;
      };
      return response instanceof Promise ? response.then(collect) : collect(response);
    }
    if (negotiatedVersion === "2025-11-25") return rpcError(null, -32600, "Batch requests are not supported");
    if (!parsed.length) return rpcError(null, -32600, "Invalid Request: empty batch");
    const batch = new OutputBatch();
    for (const msg of parsed) {
      const resp = handleSingle(msg, batch);
      if (resp !== null) batch.responses.push(resp);
    }
    if (!batch.responses.length) return null;
    if (deferBatch) return batch;
    const responses = batch.finish();
    batch.log();
    return responses;
  }

  return {
    handlePayload,
    close() {
      deleteTokens.clear();
      prewarm.close();
      try { evidenceTracker.clearSession(sessionKey); } catch { /* optional, bounded history */ }
    },
    closePrewarm() { prewarm.close(); },
    cancelReads() { for (const id of [...reads.keys(), ...waits.keys()]) cancelRead(id); },
    getState: () => ({ phase, initialized: phase === "ready", negotiatedVersion }),
  };
}

const defaultHandler = createMcpHandler();
export function handleJsonRpcMessage(parsed) {
  return defaultHandler.handlePayload(parsed);
}

// Consume a chunk at a time. A line event emitter can keep materializing
// requests from stdin while stdout is blocked by a large resource or image.
async function* lines(input) {
  let rest = "";
  for await (const chunk of input.setEncoding("utf8")) {
    let start = 0;
    for (let i = chunk.indexOf("\n"); i !== -1; i = chunk.indexOf("\n", start)) {
      yield rest + chunk.slice(start, i);
      rest = "";
      start = i + 1;
    }
    rest += chunk.slice(start);
  }
  if (rest) yield rest;
}

export async function startStdioServer({ input = process.stdin, output = process.stdout, vaultDir,
  configOptions = {}, governanceHandlers, evidenceTracker } = {}) {
  if (vaultDir) configOptions = { ...configOptions, vaultDir };
  const handler = createMcpHandler({ queueRead, configOptions, governanceHandlers, evidenceTracker, async deliverWait(response, signal) {
    await send(response, signal);
    return null; // already sent; keep this call in the normal eight-request window
  } });
  try {
    const root = configOptions.vaultDir || resolveConfig({ ...configOptions, adopt: false }).root;
    cleanupUploads(new IrisVault(root));
  } catch { /* an optional directory cannot disable MCP */ }
  const pending = new Set(), reads = new Set(), waiting = new Set();
  let tail = Promise.resolve(), writeFailure, releaseWrite;
  const abort = new AbortController();
  function stop(err) {
    writeFailure ??= err || new Error("MCP output closed");
    abort.abort();
    handler.close();
    handler.cancelReads();
    input.destroy();
  }
  function closed() {
    stop();
    releaseWrite?.(); // A terminated pipe might never invoke the pending callback.
  }
  output.on("error", stop);
  output.once("close", closed);
  function send(response, signal) {
    if (response === null) return;
    tail = tail.then(async () => {
      const batch = response instanceof OutputBatch ? response : null;
      if (signal?.aborted) return;
      try {
        if (writeFailure) return;
        if (batch?.pending?.size) {
          const unlock = pendingUnlockFor(...batch.pending.keys());
          if (unlock) await unlock;
          if (signal?.aborted || writeFailure) return;
        }
        // Recheck only when previous callbacks and drains have settled.
        // No vault lock is held during the write or the delivery wait.
        const line = JSON.stringify(batch ? batch.finish() : response) + "\n";
        const written = new Promise(resolve => { releaseWrite = resolve; });
        const settle = releaseWrite;
        const accepted = output.write(line, err => {
          if (err) stop(err);
          settle();
        });
        const drain = accepted ? null : once(output, "drain", { signal: abort.signal });
        // true means below highWaterMark, not delivered. A drain error also
        // must not allow teardown to race the completion callback.
        const [, drained] = await Promise.allSettled([written, drain]);
        if (drained.status === "rejected" && !writeFailure) stop(drained.reason);
        if (!writeFailure) await batch?.confirmDelivery();
      } catch (err) {
        stop(err);
      } finally {
        releaseWrite = undefined;
        batch?.log(!!writeFailure);
      }
    }).catch(stop);
    return tail;
  }
  // Unlike a promise chain, this queue can unlink obsolete work immediately.
  // Leave stdin available for cancellations and ping even at the App read cap.
  function queueRead(run, signal) {
    const job = { run };
    waiting.add(job);
    signal.addEventListener("abort", () => waiting.delete(job), { once: true });
    pumpReads();
  }
  function pumpReads() {
    while (!writeFailure && reads.size < 4 && waiting.size) {
      const job = waiting.values().next().value;
      waiting.delete(job);
      const task = job.run(send).catch(stop);
      reads.add(task);
      task.then(() => { reads.delete(task); pumpReads(); });
    }
  }
  async function dispatch(msg, requestBytes) {
    if (writeFailure) return;
    try {
      const response = handler.handlePayload(msg, { deferBatch: true, requestBytes });
      return send(response instanceof Promise ? await response : response);
    } catch {
      return send(rpcError(msg?.id ?? null, -32603, "Internal error"));
    }
  }
  function track(set, task) {
    set.add(task);
    task.then(() => set.delete(task));
  }
  try {
    for await (const line of lines(input)) {
      if (writeFailure) break;
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg;
      try { msg = JSON.parse(trimmed); }
      catch (err) {
        if (pending.size >= 8) await Promise.race(pending);
        if (writeFailure) break;
        track(pending, send(rpcError(null, -32700, "Parse error: " + err.message)));
        continue;
      }
      // Process response-less cancellation notifications immediately even when
      // all eight request slots are occupied, so waiters can unblock promptly.
      if (msg && typeof msg === "object" && !Array.isArray(msg) && !Object.hasOwn(msg, "id") &&
          msg.jsonrpc === "2.0" && msg.method === "notifications/cancelled") {
        handler.handlePayload(msg, { deferBatch: true });
        continue;
      }
      // Each slot is released at delivery, not at the end of rendering.
      if (pending.size >= 8) await Promise.race(pending);
      if (writeFailure) break;
      track(pending, dispatch(msg, msg?.params?.name === "iris_app_prewarm" ? Buffer.byteLength(line) : undefined));
    }
  } catch (err) {
    stop(err);
  } finally {
    // EOF stops speculative waits immediately, but an accepted confirmation
    // can still be waiting for a vault barrier. Drain it before clearing tokens.
    handler.closePrewarm();
    await Promise.all(pending);
    while (reads.size) await Promise.all(reads);
    handler.close();
    await drainPendingUnlocks();
    // Node invokes the write callback before emitting its matching error.
    if (writeFailure) await new Promise(resolve => setImmediate(resolve));
    output.off("error", stop);
    output.off("close", closed);
  }
  if (writeFailure) throw writeFailure;
}

export function isDirectExecution(moduleUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(moduleUrl)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isDirectExecution(import.meta.url)) {
  await startStdioServer();
}
