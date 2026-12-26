// Contact sheets and exact cross-image packs share the crop cache. Only
// exact packs participate in queue prewarm and explicit-ref consumption.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PNG } from "pngjs";
import { packRects2D, renderPackedCanvas } from "./canvas-pack.mjs";
import { readGenerations } from "./governance.mjs";
import { needsImageProbe, parseImageHeader, pixelOpsSupported } from "./headers.mjs";
import {
  cacheDigest, copyRgbaRows, decodeImageFile, downscaleArea, downscaleIntegerBox,
  drawText5x7, encodePng, fillRect, fitsDirect, planAppScale, planIntervals,
  planScaleToBounds, renderAreaWindow, saveCacheBytes, validCache,
} from "./imaging.mjs";
import { indexCandidates, indexFilters, scanIndex, timestamp, uniqueRefs } from "./index-query.mjs";
import {
  InvalidParamsError, cleanUnicode, physicalKey, sourceFileIdentity, truncateUtf8Safe,
} from "./shared.mjs";

/**
 * @typedef {"auto"|"2x2"|"3x4"|"4x4"|"5x5"|"pack"} SheetGrid
 * @typedef {{blobRelPath: string, bytes: number, sourceIdentity: string}} EvidenceSource
 * @typedef {{generation: ReturnType<typeof readGenerations>, allShas: string[], allManagedNames: string[],
 *   artifacts: {name: string, width: number, height: number, sourceDigest: string}[]}} PendingPackTargets
 * @typedef {{x: number, y: number, w: number, h: number}} Rect
 * @typedef {{ref: string, sha256: string, size: string, title: string, date: string|null,
 *   noteStatus: "none"|"overview"|"verified-1:1"}} SheetImage
 * @typedef {SheetImage & {slot: string, readId: string, region: Rect, dst: Rect}} PackedRegion
 * @typedef {SheetImage & {slot: string, renderKind: "thumb320"|"fit"|"fold"|"placeholder",
 *   rendered: boolean, reason?: string}} GridSlot
 * @typedef {{standalone: false, cached: boolean, size: string, outputPath: string,
 *   fitsLosslessReadFile: true}} ManagedSheet
 * @typedef {ManagedSheet & {packed: false, pixelExact: false, maxNoteLevel: "none", slots: GridSlot[]}} GridSheet
 * @typedef {ManagedSheet & {packed: true, pixelExact: true, maxNoteLevel: "verified-1:1",
 *   idMode: "request-v1", packedRegions: PackedRegion[]}} PackedSheet
 * @typedef {SheetImage & {standalone: true, packed: false, cached: true, readId: string, blobPath: string,
 *   fitsLosslessReadFile: boolean, pixelExact: boolean, maxNoteLevel: SheetImage["noteStatus"], reason?: string}} DirectSheet
 * @typedef {{mode: "refs"|"browse", grid: SheetGrid, count: number, sheets: (GridSheet|PackedSheet|DirectSheet)[],
 *   idMode?: "request-v1", matched?: number, scanned?: number, skipped?: number, nextCursor?: string|null,
 *   lockReleased?: boolean, lockRecovery?: string, lockError?: string, retryable?: boolean}} SheetResult
 * @typedef {{grid?: SheetGrid, refs?: string[], limit?: number, cursor?: string, vaultDir?: string,
 *   toolSummary?: string, query?: string, project?: string, tag?: string, client?: string, conversationId?: string,
 *   noteStatus?: SheetImage["noteStatus"], since?: string, until?: string, sortBy?: "lastSeenAt"|"fileMtime",
 *   includeObservations?: boolean}} SheetArgs
 * @typedef {{queries?: SheetQueries, protectedPaths?: Set<string>, page?: ReturnType<SheetQueries["prepare"]>}} SheetOptions
 */
export const SHEET_VERSION = "sh1";
export const SHEET_GRIDS = Object.freeze(["auto", "2x2", "3x4", "4x4", "5x5", "pack"]);
export const MAX_SHEET_ITEMS = 25;
export const SHEET_MAX_SIDE = 2000;
export const SHEET_MARGIN = 8;
export const SHEET_GAP = 8;
export const SHEET_HEADER_HEIGHT = 20;

const cellSide = n => Math.floor((SHEET_MAX_SIDE - 2 * SHEET_MARGIN - (n - 1) * SHEET_GAP) / n);
const spec = (cols, rows) => Object.freeze({ cols, rows, cellW: cellSide(cols), cellH: cellSide(rows) });
export const SHEET_GRID_SPECS = Object.freeze({
  "2x2": spec(2, 2), "3x4": spec(3, 4), "4x4": spec(4, 4), "5x5": spec(5, 5),
});

export function gridMaxLimit(grid = "auto") {
  if (!SHEET_GRIDS.includes(grid)) throw new InvalidParamsError("Invalid sheet grid");
  const layout = SHEET_GRID_SPECS[grid];
  return layout ? layout.cols * layout.rows : MAX_SHEET_ITEMS;
}

export function gridDefaultLimit(grid = "auto") {
  return grid === "auto" || grid === "pack" ? 12 : gridMaxLimit(grid);
}

function failure(code, message = code, details = {}) {
  return Object.assign(new Error(message), { code, details: { code, ...details } });
}

const expired = () => failure("CURSOR_EXPIRED", "Cursor unavailable; start a new iris_sheet query");
const common = ["grid", "vaultDir", "toolSummary"];
const browse = ["limit", "query", "project", "tag", "client", "conversationId", "noteStatus",
  "since", "until", "sortBy", "includeObservations"];

// Store a bounded projection, not arbitrary metadata or a reference to the
// live index. scanIndex expects JSON bytes and resolves only *Path fields.
function project(it, ref, sortBy = "lastSeenAt") {
  const ms = timestamp(it[sortBy]);
  const title = cleanUnicode(it.userTitle).trim() || cleanUnicode(it.aiTitle).trim() ||
    cleanUnicode(it.originalNames[0] ?? "").trim() || ref;
  return {
    ref, sha256: it.sha256, date: ms === null ? null : new Date(ms).toISOString().slice(0, 10),
    noteStatus: it.noteStatus, title: truncateUtf8Safe(title, 48, "…"),
    blobRelPath: it.blobRelPath, bytes: it.bytes, width: it.width, height: it.height,
    format: it.format, mimeType: it.mimeType, bitDepth: it.bitDepth, exifOrientation: it.exifOrientation,
    interlace: it.interlace, supportedJPEG: it.supportedJPEG, estimatedDecoderBytes: it.estimatedDecoderBytes,
  };
}

/** Single-use tokens. A continuation works on a copy until the entire render succeeds. */
export class SheetQueries {
  #cache = new Map();
  #bytes = 0;

  constructor({ now = () => Date.now(), maxBytes = 32 * 1024 * 1024, scan = {} } = {}) {
    this.now = now;
    this.maxBytes = maxBytes;
    this.scan = { maxNotes: 128, maxBytes: 4 * 1024 * 1024, maxMs: 100, now: () => performance.now(), ...scan };
  }

  #drop(key) {
    const state = this.#cache.get(key);
    if (state) this.#bytes -= state.bytes;
    this.#cache.delete(key);
  }

  /** @param {SheetArgs} [args] */
  prepare(args = {}) {
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new InvalidParamsError("Expected sheet parameters");
    const now = this.now();
    for (const [key, state] of this.#cache) if (now - state.touched >= 600_000) this.#drop(key);
    const { refs, cursor } = args;
    const allowed = refs !== undefined ? ["refs"] : cursor !== undefined ? ["cursor", "limit"] : browse;
    const conflict = Object.keys(args).find(key => !common.includes(key) && !allowed.includes(key));
    if (conflict) {
      const mode = refs !== undefined ? "refs" : cursor !== undefined ? "cursor" : "browse";
      throw new InvalidParamsError(mode + " cannot be combined with " + conflict);
    }
    let state;
    if (cursor !== undefined) {
      if (typeof cursor !== "string" || !cursor.trim()) throw new InvalidParamsError("cursor must be non-empty");
      state = this.#cache.get(cursor);
      if (!state || state.inFlight) throw expired();
    }
    const grid = args.grid === undefined ? state?.grid ?? "auto" : args.grid;
    const capacity = gridMaxLimit(grid);
    if (refs !== undefined) {
      if (!Array.isArray(refs) || refs.length < 1 || refs.length > capacity) {
        throw new InvalidParamsError(`refs must contain 1..${capacity} items for grid ${grid}`);
      }
      for (const ref of refs) {
        if (typeof ref !== "string" || !/^[0-9a-f]{8,64}$/i.test(ref)) {
          throw new InvalidParamsError("refs must be existing hexadecimal vault references (8..64 characters)");
        }
      }
      return { mode: "refs", grid, refs: [...refs] };
    }
    const limit = args.limit !== undefined ? args.limit :
      state && args.grid === undefined ? state.limit : gridDefaultLimit(grid);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > capacity) {
      throw new InvalidParamsError(`limit must be 1..${capacity} for grid ${grid}`);
    }
    if ((args.sortBy !== undefined && !["lastSeenAt", "fileMtime"].includes(args.sortBy)) ||
        (args.noteStatus !== undefined && !["none", "overview", "verified-1:1"].includes(args.noteStatus)) ||
        (args.includeObservations !== undefined && typeof args.includeObservations !== "boolean")) {
      throw new InvalidParamsError("Invalid sheet browse filter");
    }
    const page = {
      ...(state ?? { filters: indexFilters({ ...args, fields: [] }), scanned: 0, skipped: 0, matched: 0 }),
      mode: "browse", grid, limit, cursor, nextCursor: randomBytes(16).toString("base64url"),
    };
    // Acquire only after validating the overrides. A stale release must not
    // release another request's lease on this same (retryable) token.
    if (state) {
      state.inFlight = true;
      state.lease = page;
    }
    return page;
  }

  release(page) {
    const state = this.#cache.get(page.cursor);
    if (state?.lease === page) {
      state.inFlight = false;
      delete state.lease;
    }
  }

  checkLease(page) {
    if (page.cursor && this.#cache.get(page.cursor)?.lease !== page) throw expired();
  }

  checkGeneration(page, vault) {
    if (page.root && physicalKey(page.root) !== physicalKey(vault.root)) {
      throw new InvalidParamsError("cursor belongs to another vault");
    }
    this.checkLease(page);
    vault.assertIndexReadable();
    const { deleteGen } = readGenerations(vault.root);
    page.deleteGen ??= deleteGen;
    if (page.deleteGen !== deleteGen) {
      this.#drop(page.cursor);
      throw expired();
    }
  }

  freeze(page, vault, index) {
    const f = page.filters;
    page.root = vault.root;
    page.deep = Boolean(f.includeObservations || f.conversationId);
    const refs = uniqueRefs(index.items);
    page.bytes = 1024 + 2 * JSON.stringify([page.root, f]).length + 32 * f.tokens.length;
    page.rows = indexCandidates(index, f, ({ it, missing }) => {
      const json = JSON.stringify(project(it, refs.get(it.sha256), f.sortBy));
      const data = Buffer.allocUnsafeSlow(Buffer.byteLength(json));
      data.write(json);
      page.bytes += data.byteLength + 384;
      if (missing.length) page.bytes += missing.buffer.byteLength + 160;
      if (page.bytes > this.maxBytes) throw failure("SNAPSHOT_TOO_LARGE", "Sheet snapshot too large; narrow filters");
      return { sha: it.sha256, missing, data };
    });
  }

  commit(page) {
    if (page.mode === "refs") return;
    this.checkLease(page);
    if (page.scanned >= page.rows.length) return this.#drop(page.cursor);
    if (page.bytes > this.maxBytes) throw failure("SNAPSHOT_TOO_LARGE", "Sheet snapshot too large; narrow filters");
    this.#drop(page.cursor);
    while (this.#cache.size >= 5 || this.#bytes + page.bytes > this.maxBytes) {
      this.#drop(this.#cache.keys().next().value);
    }
    this.#cache.set(page.nextCursor, { ...page, inFlight: false, touched: this.now() });
    this.#bytes += page.bytes;
  }
}

function selectItems(vault, queries, page) {
  queries.checkGeneration(page, vault);
  if (page.mode === "refs") {
    const index = vault.loadIndexReadOnly({ forQuery: true });
    const refs = uniqueRefs(index.items);
    return page.refs.map(ref => {
      let it;
      try { it = vault.findRef(index, ref); }
      catch (err) {
        if (err.message.startsWith("Ambiguous sha256 prefix")) throw new InvalidParamsError(err.message);
        throw err;
      }
      if (!it) throw failure("IMAGE_NOT_FOUND", "Image reference not found in vault");
      return project(it, refs.get(it.sha256));
    });
  }
  if (!page.rows) queries.freeze(page, vault, vault.loadIndexReadOnly({ forQuery: true }));
  const items = [];
  for (const { item, decision } of scanIndex(page, vault, queries.scan)) {
    page.scanned++;
    if (decision.skipped) page.skipped++;
    if (item) {
      items.push(item);
      page.matched++;
      if (items.length === page.limit) break;
    }
  }
  queries.checkGeneration(page, vault);
  return items;
}

function receipt(page, grid, count, sheets) {
  const result = { mode: page.mode, grid, ...(grid === "pack" && count && { idMode: "request-v1" }), count, sheets };
  if (page.mode === "refs") return result;
  const done = page.scanned === page.rows.length;
  return {
    ...result, ...((!page.deep || done) && { matched: page.deep ? page.matched : page.rows.length }),
    ...(page.deep && { scanned: page.scanned }), ...(page.skipped && { skipped: page.skipped }),
    nextCursor: done ? null : page.nextCursor,
  };
}

const THUMB_SIDE = 320;
const THUMB_MAX_BYTES = 524_288;

// The App can clear or replace either cache file without the vault lock.
// Consume only bytes from the very same descriptor we hashed; never touch
// mtime, create a directory, take the thumb lock, or populate a miss.
function readThumb(vault, item, thumbGen) {
  try {
    const file = vault.absPath(path.join(vault.thumbsDir, item.sha256 + "_th_t1_m320.png"));
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const before = fs.fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.size < 33n || before.size > THUMB_MAX_BYTES) return;
      const png = Buffer.allocUnsafe(Number(before.size));
      for (let pos = 0; pos < png.length;) {
        const n = fs.readSync(fd, png, pos, png.length - pos, pos);
        if (!n) return;
        pos += n;
      }
      const header = parseImageHeader(png.subarray(0, 33));
      const { width, height } = planAppScale(item, THUMB_SIDE).renderedSize;
      if (header.format !== "png" || header.bitDepth !== 8 || header.interlace !== 0 ||
          header.width !== width || header.height !== height) return;
      const sidecar = vault.absPath(file + ".sha256");
      const sha = fs.lstatSync(sidecar, { bigint: true });
      if (!sha.isFile() || sha.nlink !== 1n || sha.size !== 64n ||
          fs.readFileSync(sidecar, "utf8") !== cacheDigest(file, png)) return;
      const after = fs.fstatSync(fd, { bigint: true });
      if (!after.isFile() || after.nlink !== 1n || after.dev !== before.dev || after.ino !== before.ino ||
          after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) return;
      if (readGenerations(vault.root).thumbGen === thumbGen) return png;
    } finally {
      fs.closeSync(fd);
    }
  } catch { /* A missing, unsafe or unreadable optional cache is a miss. */ }
}

function unsupportedReason(item) {
  if (["webp", "gif", "bmp"].includes(item.format)) return item.format.toUpperCase();
  return item.bitDepth === 16 ? "16-BIT" : "UNSUPPORTED";
}

function gridKind(vault, item, dst, reuseThumbs, thumbGen) {
  if (item.reason || !pixelOpsSupported(item)) {
    return { renderKind: "placeholder", reason: item.reason ?? unsupportedReason(item) };
  }
  const long = Math.max(item.width, item.height);
  if (long >= 3 * Math.min(item.width, item.height) && long > Math.max(dst.w, dst.h)) return { renderKind: "fold" };
  if (reuseThumbs && readThumb(vault, item, thumbGen)) return { renderKind: "thumb320" };
  return { renderKind: "fit" };
}

const regionOf = ({ width: w, height: h }) => ({ x: 0, y: 0, w, h });

const hash = key => createHash("sha256").update(JSON.stringify(key)).digest("hex");
const sheetName = key => `sheet_${SHEET_VERSION}_${hash(key).slice(0, 16)}.png`;

export function sheetPackSourceDigest(placements, pins) {
  return hash(placements.map(p => {
    const sha = p.sha256 ?? p.item.sha256;
    return [sha, pins.get(sha).sourceIdentity];
  }));
}

export function sheetPackFileName({ width: w, height: h, placements }, pins) {
  // Titles, note state and changing unique-prefix lengths are receipt-only.
  // Bind hits to the verified physical version: a same-size replacement
  // must not inherit 1:1 evidence (or silently reuse a healthy fit).
  return sheetName({
    v: SHEET_VERSION, mode: "pack", w, h,
    slots: placements.map(({ item: { sha256 }, readId, dst }) =>
      [sha256, pins.get(sha256).sourceIdentity, readId, dst.x, dst.y, dst.w, dst.h]),
  });
}

function sheetPath(vault, plan, pins) {
  const { grid, width: w, height: h, placements } = plan;
  const name = grid === "pack" ? sheetPackFileName(plan, pins) : sheetName({
    v: SHEET_VERSION, mode: "grid", grid, w, h,
    slots: placements.map(({ item, renderKind, reason }) =>
      [item.sha256, pins.get(item.sha256)?.sourceIdentity, item.width, item.height, renderKind, reason]),
  });
  return path.join(vault.cropsDir, name);
}

function planGrid(vault, items, grid, thumbGen) {
  const { cols, cellW, cellH } = SHEET_GRID_SPECS[grid];
  const usedCols = Math.min(cols, items.length), usedRows = Math.ceil(items.length / cols);
  const width = 2 * SHEET_MARGIN + usedCols * cellW + (usedCols - 1) * SHEET_GAP;
  const height = 2 * SHEET_MARGIN + usedRows * cellH + (usedRows - 1) * SHEET_GAP;
  const { thumbs, thumbBytes } = vault.cachePolicy;
  const reuseThumbs = cols >= 4 && thumbs.limit > 0 && thumbBytes.limit > 0;
  const kinds = new Map();
  const placements = items.map((item, i) => {
    const slot = "#" + String(i + 1).padStart(2, "0");
    const x = SHEET_MARGIN + (i % cols) * (cellW + SHEET_GAP);
    const slotY = SHEET_MARGIN + Math.floor(i / cols) * (cellH + SHEET_GAP);
    const dst = { x, y: slotY + SHEET_HEADER_HEIGHT, w: cellW, h: cellH - SHEET_HEADER_HEIGHT };
    if (!kinds.has(item.sha256)) kinds.set(item.sha256, gridKind(vault, item, dst, reuseThumbs, thumbGen));
    return { slot, slotY, dst, region: regionOf(item), item, ...kinds.get(item.sha256) };
  });
  return { grid, width, height, placements };
}

export function planSheetPack(items) {
  const rects = items.map((item, index) => ({
    ...item, index, readId: "#" + (index + 1), groupId: index + 1,
    w: item.width, h: item.height, forcedStandalone: !pixelOpsSupported(item),
  }));
  return packRects2D(rects, { strictOrder: true, standaloneKey: it => it.sha256 }).map(page => {
    if (page.standalone) return { standalone: true, item: page.item };
    const placements = page.placements.map(p => ({ ...p, region: regionOf(p.item) }));
    return { grid: "pack", width: page.width, height: page.height, placements };
  });
}

function metadata({ ref, sha256, width, height, date, noteStatus, title }) {
  return { ref, sha256, size: `${width}x${height}`, date, noteStatus, title };
}

function describeSheet(vault, plan) {
  if (plan.standalone) {
    const { item } = plan, fits = fitsDirect(item);
    const maxNoteLevel = fits ? "verified-1:1" : ["png", "jpeg", "webp"].includes(item.format) ? "overview" : "none";
    const reason = !pixelOpsSupported(item) ? unsupportedReason(item) : !fits ? "OVERSIZE" : null;
    return {
      packed: false, standalone: true, cached: true, blobPath: vault.absPath(item.blobRelPath),
      readId: item.readId, ...metadata(item), fitsLosslessReadFile: fits, pixelExact: fits, maxNoteLevel,
      ...(reason && { reason }),
    };
  }
  const { grid, width, height, outputPath, cached, placements } = plan;
  const common = { standalone: false, size: `${width}x${height}`, outputPath, cached, fitsLosslessReadFile: true };
  if (grid === "pack") return {
    ...common, packed: true, pixelExact: true, maxNoteLevel: "verified-1:1", idMode: "request-v1",
    packedRegions: placements.map(({ slot, readId, item, region, dst }) =>
      ({ slot, readId, ...metadata(item), region, dst })),
  };
  return {
    ...common, packed: false, pixelExact: false, maxNoteLevel: "none",
    slots: placements.map(({ slot, item, renderKind, reason }) => ({
      slot, ...metadata(item), renderKind, rendered: renderKind !== "placeholder", ...(reason && { reason }),
    })),
  };
}

function fit(src, w, h) {
  const plan = planScaleToBounds(src.width, src.height, w, h, "auto");
  if (plan.strategy === "native-1:1") return src;
  if (plan.ratio?.p === 1) return downscaleIntegerBox(src, plan.ratio.q);
  return downscaleArea(src, plan.renderedWidth, plan.renderedHeight, plan.ratio);
}

function center(src, dst, data, width) {
  const x = dst.x + Math.floor((dst.w - src.width) / 2);
  const y = dst.y + Math.floor((dst.h - src.height) / 2);
  copyRgbaRows(src, regionOf(src), data, width, x, y);
}

// Split the long axis without overlap. Maximize the worst strip scale, using
// fewer cuts on ties. Only the current strided view needs resampling.
function miniFold(src, dst, data, width) {
  const vertical = src.height > src.width, gap = 2;
  const long = Math.max(src.width, src.height), short = Math.min(src.width, src.height);
  let best;
  for (let k = 2; k <= 4; k++) {
    const across = Math.floor(((vertical ? dst.w : dst.h) - (k - 1) * gap) / k);
    const along = vertical ? dst.h : dst.w;
    const span = Math.ceil(long / k);
    const { ratio } = planScaleToBounds(short, span, across, along, "auto");
    const scale = ratio ? ratio.p / ratio.q : Math.min(across / short, along / span);
    if (!best || scale > best.scale) best = { k, across, along, scale };
  }
  const { k, across, along } = best;
  const strips = planIntervals(long, k).map(([start, end]) => {
    const offset = vertical ? start * src.width : start;
    const view = {
      width: vertical ? short : end - start, height: vertical ? end - start : short,
      data: src.data.subarray(offset * 4), stride: src.width,
    };
    return fit(view, vertical ? across : along, vertical ? along : across);
  });
  const total = strips.reduce((n, s) => n + (vertical ? s.width : s.height), (k - 1) * gap);
  let pos = Math.floor(((vertical ? dst.w : dst.h) - total) / 2);
  for (const strip of strips) {
    const box = vertical ? { ...dst, x: dst.x + pos, w: strip.width } : { ...dst, y: dst.y + pos, h: strip.height };
    center(strip, box, data, width);
    pos += (vertical ? strip.width : strip.height) + gap;
  }
}

function drawPlaceholder({ dst, reason }, data, width, height) {
  const { x, y, w, h } = dst;
  fillRect(data, width, height, x, y, w, h, 243, 244, 246);
  const text = reason === "UNREADABLE" ? "ERROR" : reason;
  const left = x + Math.floor((w - (text.length * 12 - 2)) / 2);
  drawText5x7(data, width, height, left, y + Math.floor((h - 14) / 2), text, 75, 85, 99, x + w, y + h, 2);
}

function readPixels(vault, item, renderKind, thumbGen) {
  if (renderKind === "thumb320") {
    const bytes = readThumb(vault, item, thumbGen);
    if (bytes) {
      try { return PNG.sync.read(bytes); } catch { /* Reproduce the App sampling grid below. */ }
    }
  }
  const src = decodeImageFile(vault.absPath(item.blobRelPath), item.format, item);
  if (renderKind !== "thumb320") return src;
  const { scale, renderedSize } = planAppScale(item, THUMB_SIDE);
  return renderAreaWindow(src, { ...scale, dstW: renderedSize.width, dstH: renderedSize.height });
}

function renderOne(vault, plan, generation, pins) {
  const { width, height, placements, grid } = plan;
  let degraded = false;
  const paint = (placement, data, stride, x, y) => {
    const { item, dst, region, renderKind } = placement;
    if (renderKind === "placeholder") return drawPlaceholder(placement, data, width, height);
    let src;
    try {
      src = readPixels(vault, item, renderKind, generation.thumbGen);
    } catch {
      recheck(vault, generation, pins);
      if (grid === "pack") throw failure("RENDER_FAILED", "Could not decode packed image");
      degraded = true;
      placement.renderKind = "placeholder";
      placement.reason = "CORRUPT";
      return drawPlaceholder(placement, data, width, height);
    }
    if (grid === "pack") copyRgbaRows(src, region, data, stride, x, y);
    else if (renderKind === "fold") miniFold(src, dst, data, stride);
    else center(renderKind === "fit" ? fit(src, dst.w, dst.h) : src, dst, data, stride);
  };
  const canvas = renderPackedCanvas(width, height, placements, paint, {
    headerHeight: SHEET_HEADER_HEIGHT, fillRect, drawText: drawText5x7, showOrigin: false,
  });
  // A decode failure must never populate the normal fit/fold cache key:
  // after repair the next request must not report a placeholder as a hit.
  if (degraded) plan.outputPath = sheetPath(vault, plan, pins);
  const png = encodePng(canvas);
  return { png, digest: cacheDigest(plan.outputPath, png) };
}

const missingSource = () => failure("IMAGE_NOT_FOUND", "Sheet source changed before delivery");
const cacheBusy = () => failure("CACHE_BUSY", "Sheet cache changed during rendering", { retryable: true });

function checkDelete(vault, expected) {
  vault.assertNoDeletePending();
  const current = readGenerations(vault.root);
  if (current.deleteGen !== expected.deleteGen) throw missingSource();
  return current;
}

// A direct blob bypasses the decoder but not CAS verification. Verify direct
// and legacy headers outside the lock, then bind that read to the locked pin.
function probe(vault, item, page) {
  try {
    item.probedIdentity = sourceFileIdentity(vault.absPath(item.blobRelPath));
    Object.assign(item, vault.verifyBlob(item));
  } catch (err) {
    checkDelete(vault, page);
    if (page.grid === "pack") throw failure("RENDER_FAILED", "Could not verify packed image");
    item.reason = err.code ? "UNREADABLE" : "CORRUPT";
  }
}

function pinSources(vault, sources, pack) {
  const pins = new Map();
  for (const item of sources.values()) {
    const { sha256, blobRelPath, bytes } = item;
    let file, sourceIdentity;
    try {
      file = vault.absPath(blobRelPath);
      sourceIdentity = sourceFileIdentity(file, bytes);
    } catch {
      if (item.probedIdentity && !item.reason) throw missingSource();
      if (pack) throw failure("RENDER_FAILED", "Could not pin packed image");
      // A truncated but private original can still be pinned for a badge.
      // Never read bytes from missing, linked or otherwise unsafe originals.
      try { if (file) sourceIdentity = sourceFileIdentity(file); } catch { /* unavailable */ }
      item.reason = sourceIdentity ? "CORRUPT" : "UNREADABLE";
      if (!sourceIdentity) continue;
    }
    if (item.probedIdentity && item.probedIdentity !== sourceIdentity) throw missingSource();
    pins.set(sha256, Object.freeze({ blobRelPath, bytes, sourceIdentity }));
  }
  return pins;
}

function recheck(vault, generation, pins) {
  const current = checkDelete(vault, generation);
  if (current.cropGen !== generation.cropGen) throw cacheBusy();
  for (const { blobRelPath, sourceIdentity } of pins.values()) {
    try {
      if (sourceFileIdentity(vault.absPath(blobRelPath)) === sourceIdentity) continue;
    } catch { /* A replaced, unsafe or vanished original invalidates the whole batch. */ }
    throw missingSource();
  }
}

function requireReleased(status) {
  if (status.lockReleased === false) {
    throw failure("LOCK_RECOVERY_REQUIRED", "Vault lock release failed", status);
  }
}

function renderSheetBatch(vault, page, items, grid, protectedPaths) {
  const sources = new Map(items.map(item => [item.sha256, item]));
  const ordered = items.map(item => sources.get(item.sha256));
  for (const item of sources.values()) if (needsImageProbe(item)) probe(vault, item, page);

  const pack = grid === "pack";
  let plans = pack ? planSheetPack(ordered) : null;
  if (pack) {
    for (const plan of plans) {
      if (!plan.standalone) continue;
      const item = sources.get(plan.item.sha256);
      if (!item.probedIdentity) probe(vault, item, page);
    }
  }

  let generation, evidenceSources, managed;
  const reserved = () => new Set([...(protectedPaths ?? []), ...managed.map(p => p.outputPath)]);
  const hit = plan => validCache(vault, plan.outputPath, plan.width, plan.height);

  function checkPages() {
    for (const plan of managed) plan.cached = hit(plan);
    const missing = managed.filter(p => !p.cached);
    if (missing.length) return { missing };
    vault.pruneCrops(reserved(), { touch: true });
    return {};
  }

  // 1. Snapshot under a single lock. A fully warm batch needs no codec
  // work or second lock. Direct-only packs never even create crops/.
  const initial = vault.withLock(() => {
    generation = checkDelete(vault, page);
    evidenceSources = pinSources(vault, sources, pack);
    plans ??= [planGrid(vault, ordered, grid, generation.thumbGen)];
    managed = plans.filter(p => !p.standalone);
    if (!managed.length) return {};
    for (const plan of managed) plan.outputPath = sheetPath(vault, plan, evidenceSources);
    const paths = new Set(managed.map(p => p.outputPath));
    if (paths.size > vault.maxCrops) {
      throw new InvalidParamsError(`Sheet batch produces ${paths.size} unique files, exceeding vault maxCrops=${vault.maxCrops}`);
    }
    return checkPages();
  });

  const pendingPackTargets = pack && initial.missing?.length > 0 && initial.lockReleased !== false ? {
    generation: { ...generation }, allShas: [...sources.keys()], allManagedNames: managed.map(p => path.basename(p.outputPath)),
    artifacts: initial.missing.map(p => ({
      name: path.basename(p.outputPath), width: p.width, height: p.height,
      sourceDigest: sheetPackSourceDigest(p.placements, evidenceSources),
    })),
  } : undefined;

  // 2. Exactly one decoded original per painter invocation. Only encoded
  // outputs survive between pages, including a bounded retry for peer eviction.
  function render({ joined = false } = {}) {
    const rendered = new Map();
    let status = initial;
    if (joined && initial.missing?.length) {
      requireReleased(initial);
      // A sibling hit can be evicted while waiting for another page.
      status = vault.withLock(() => {
        recheck(vault, generation, evidenceSources);
        return checkPages();
      });
    } else if (!status.missing) recheck(vault, generation, evidenceSources);
    for (let attempt = 0; status.missing; attempt++) {
      const { missing, ...release } = status;
      requireReleased(release);
      for (const plan of missing) {
        if (rendered.has(plan.outputPath)) continue;
        const bytes = renderOne(vault, plan, generation, evidenceSources);
        rendered.set(plan.outputPath, bytes);
      }

      // 3. Revalidate every pin, including direct blobs and original cache
      // hits. Admit all unique PNG + sidecar pairs before publishing any.
      status = vault.withLock(() => {
        recheck(vault, generation, evidenceSources);
        const toWrite = new Map(), evicted = [];
        for (const plan of managed) {
          const file = plan.outputPath;
          plan.cached = toWrite.has(file) || hit(plan);
          if (plan.cached) continue;
          if (rendered.has(file)) toWrite.set(file, rendered.get(file));
          else evicted.push(plan);
        }
        if (evicted.length) {
          if (attempt) throw cacheBusy();
          return { missing: evicted };
        }
        const paths = reserved();
        let pendingBytes = 0;
        for (const { png } of toWrite.values()) pendingBytes += png.length + 64;
        vault.pruneCrops(paths, { touch: false, pendingBytes, replacingPaths: [...toWrite.keys()] });
        const { deleteGen, cropGen } = generation; // thumb eviction cannot invalidate a frozen sampling grid.
        for (const [file, { png, digest }] of toWrite) {
          if (!saveCacheBytes(vault, file, png, { deleteGen, cropGen, digest })) throw cacheBusy();
        }
        vault.pruneCrops(paths, { touch: true });
        return {};
      });
    }
    for (const plan of managed) protectedPaths?.add(plan.outputPath);
    return { ...receipt(page, grid, items.length, plans.map(p => describeSheet(vault, p))), ...status };
  }
  return { render, evidenceSources: new Map(evidenceSources), ...(pendingPackTargets && { pendingPackTargets }) };
}

const defaultQueries = new SheetQueries();

/**
 * Synchronous plan/continuation, like prepareCropRef. To reserve a cursor
 * across a host unlock wait, pass page: queries.prepare(args) and release
 * that page if the wait itself fails. Call render() once, or release() on
 * cancellation. Pins belong to the host, never to the serialized receipt.
 * @param {import("./vault.mjs").IrisVault} vault
 * @param {SheetArgs} [args]
 * @param {SheetOptions} [options]
 * @returns {{render: (options?: {joined?: boolean}) => SheetResult, release: () => void, deleteGen: number,
 *   evidenceSources: Map<string, EvidenceSource>, pendingPackTargets?: PendingPackTargets}}
 */
export function prepareSheet(vault, args = {}, {
  queries = defaultQueries, protectedPaths, page = queries.prepare(args),
} = {}) {
  let settled = false;
  function release() {
    if (!settled) queries.release(page);
    settled = true;
  }
  try {
    const items = selectItems(vault, queries, page);
    const grid = items.length && page.grid === "auto"
      ? Object.keys(SHEET_GRID_SPECS).find(g => items.length <= gridMaxLimit(g)) : page.grid;
    // An empty bounded scan is a real page, not a request for a blank canvas.
    const batch = items.length ? renderSheetBatch(vault, page, items, grid, protectedPaths) :
      { evidenceSources: new Map(), render: () => receipt(page, grid, 0, []) };
    return {
      ...batch, deleteGen: page.deleteGen, release,
      render(options) {
        if (settled) throw expired();
        try {
          if (items.length) queries.checkLease(page);
          else queries.checkGeneration(page, vault);
          const result = batch.render(options);
          queries.commit(page);
          settled = true;
          return result;
        } finally {
          release();
        }
      },
    };
  } catch (err) {
    release();
    throw err;
  }
}

/**
 * @param {import("./vault.mjs").IrisVault} vault
 * @param {SheetArgs} [args]
 * @param {SheetOptions} [opts]
 * @returns {SheetResult}
 */
export function generateSheet(vault, args = {}, opts) {
  return prepareSheet(vault, args, opts).render();
}
