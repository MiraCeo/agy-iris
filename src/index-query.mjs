// The CLI and model share index-level filtering, not response shape or paging.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { readGenerations } from "./governance.mjs";
import { InvalidParamsError, InvalidVaultEntryError, cleanUnicode as clean, truncateUtf8Safe } from "./shared.mjs";

export const INDEX_FIELDS = [
  "title", "date", "preview", "summary", "noteStatus", "tags", "size", "format", "sha256",
  "originalNames", "projects", "clients", "blobPath", "notePath", "lastSeenAt", "fileMtime", "hit",
];

// A four-digit local year can become an expanded UTC year after the offset.
const MIN_UTC_MS = Date.parse("0000-01-01T00:00:00.000Z");
const MAX_UTC_MS = Date.parse("9999-12-31T23:59:59.999Z");

// Interpret both stored times and query boundaries independently of the host
// zone. Check the civil date before applying any offset: V8 rolls Feb 30 over.
export function timestamp(value) {
  if (typeof value !== "string") return null;
  const parts = /^(\d{4}-\d\d-\d\d)(?:T((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?)(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/i.exec(value);
  if (parts) {
    const [, date, time = "00:00", zone = "Z"] = parts;
    const midnight = Date.parse(date + "T00:00Z");
    const ms = Date.parse(date + "T" + time + zone);
    if (Number.isFinite(midnight) && new Date(midnight).toISOString().startsWith(date) &&
        ms >= MIN_UTC_MS && ms <= MAX_UTC_MS) return ms;
  }
  return null;
}

function bound(value, key) {
  if (value === undefined) return null;
  const ms = timestamp(value);
  if (ms === null) throw new InvalidParamsError(key + " must be a valid ISO timestamp or YYYY-MM-DD (UTC)");
  return ms;
}

// End in uppercase so a word-final sigma and an isolated sigma compare
// equally. Lowercase first so expansions such as İ and ß remain searchable.
export const fold = s => s.toLowerCase().toUpperCase();

export function indexFilters(args) {
  const since = bound(args.since, "since"), until = bound(args.until, "until");
  if (since !== null && until !== null && since >= until) throw new InvalidParamsError("since must precede until");
  for (const key of ["client", "conversationId", "project", "tag", "query"]) {
    const value = args[key];
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      throw new InvalidParamsError(key + " must be a non-empty string");
    }
  }
  const query = fold(args.query ?? "");
  if (args.includeObservations && !query) {
    throw new InvalidParamsError("includeObservations requires a non-empty query");
  }
  const defaults = ["date", "title", "preview"];
  if (args.includeObservations) defaults.push("hit");
  return {
    client: args.client?.trim().toLowerCase(), project: args.project?.toLowerCase(), tag: args.tag?.toLowerCase(),
    conversationId: args.conversationId?.trim().toLowerCase(), noteStatus: args.noteStatus, query,
    since, until, sortBy: args.sortBy ?? "lastSeenAt", includeObservations: args.includeObservations ?? false,
    fields: args.fields ? [...new Set(args.fields)] : defaults,
  };
}

export function matchesMetadata(it, q) {
  const contains = s => fold(s).includes(q);
  return contains(it.sha256) || contains(it.userTitle) || contains(it.aiTitle) || contains(it.summary) ||
    it.originalNames.some(contains) || it.projects.some(contains) || it.tags.some(contains);
}

export function inConversation(doc, id) {
  const matches = row => row.conversationId?.toLowerCase() === id;
  return doc.sources.some(matches) || doc.observations.some(matches);
}

export function indexCandidates(index, f) {
  const rows = [];
  for (const it of Object.values(index.items)) {
    if (f.client && !it.clients.some(c => c.toLowerCase() === f.client)) continue;
    if (f.project && !it.projects.some(p => p.toLowerCase().includes(f.project))) continue;
    if (f.tag && !it.tags.some(t => t.toLowerCase() === f.tag)) continue;
    if (f.noteStatus && it.noteStatus !== f.noteStatus) continue;
    const time = timestamp(it[f.sortBy]);
    if (f.since !== null && (time === null || time < f.since)) continue;
    if (f.until !== null && (time === null || time >= f.until)) continue;
    if (!f.includeObservations && f.query && !matchesMetadata(it, f.query)) continue;
    rows.push({ it, time: time ?? -Infinity });
  }
  rows.sort((a, b) => {
    if (a.time !== b.time) return b.time - a.time;
    // The validated index map has exactly one entry per SHA.
    return a.it.sha256 === b.it.sha256 ? 0 : a.it.sha256 < b.it.sha256 ? -1 : 1;
  });
  return rows.map(row => row.it);
}

// The longest common prefix of a key with any other key is attained by
// one of its two neighbors. Compute before filtering, including hidden rows.
function uniqueRefs(items) {
  const keys = Object.keys(items).sort();
  const refs = new Map();
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    let length = 12;
    while (length < key.length && (keys[i - 1]?.startsWith(key.slice(0, length)) ||
      keys[i + 1]?.startsWith(key.slice(0, length)))) length++;
    refs.set(key, key.slice(0, length));
  }
  return refs;
}

const line = s => clean(s).replace(/\s+/gu, " ").trim();

function project(it, ref, f) {
  const result = { ref };
  for (const field of f.fields) {
    switch (field) {
      case "date": {
        const ms = timestamp(it[f.sortBy]);
        result.date = ms === null ? null : new Date(ms).toISOString().slice(0, 10);
        break;
      }
      case "fileMtime":
      case "lastSeenAt": result[field] = timestamp(it[field]) === null ? null : it[field]; break;
      case "title": {
        const title = clean(it.userTitle).trim() || clean(it.aiTitle).trim() || clean(it.originalNames[0] ?? "").trim();
        result.title = truncateUtf8Safe(title || ref, 48, "…");
        break;
      }
      case "preview": {
        const text = line(it.summary);
        if (text) result.preview = truncateUtf8Safe(text, 144, "…");
        break;
      }
      case "size": result.size = it.width + "x" + it.height; break;
      // Resolve and validate paths only for actual hits, never for the whole index.
      case "blobPath": result.blobPath = it.blobRelPath; break;
      case "notePath": result.notePath = it.noteRelPath; break;
      case "hit": result.hit = null; break; // preserve requested key order
      default: result[field] = Array.isArray(it[field]) ? it[field].map(clean) : clean(it[field]);
    }
  }
  return result;
}

// A cursor is a random, single-use key, not a client-supplied offset. Rotate
// only after serialization succeeds; no unbounded history of page tokens.
export class IndexQueries {
  #cache = new Map();
  #bytes = 0;

  constructor({ now = () => Date.now(), maxBytes = 32 * 1024 * 1024, scan = {} } = {}) {
    this.now = now;
    this.maxBytes = maxBytes;
    this.scan = { maxNotes: 128, maxBytes: 4 * 1024 * 1024, maxMs: 100, now: () => performance.now(), ...scan };
  }

  #drop(key) {
    const entry = this.#cache.get(key);
    if (entry) this.#bytes -= entry.bytes;
    this.#cache.delete(key);
  }

  // Bracket the index read and serialization. A fresh page must not bind
  // pre-delete rows to a post-delete generation during a concurrent rename.
  checkGeneration(page, vault) {
    vault.assertNoDeletePending();
    const { deleteGen } = readGenerations(vault.root);
    if (page.deleteGen === undefined) page.deleteGen = deleteGen;
    if (page.deleteGen !== deleteGen) {
      this.#drop(page.cursor);
      throw Object.assign(new Error("Cursor unavailable; start a new iris_index query"), { code: "CURSOR_EXPIRED" });
    }
  }

  prepare(args) {
    const now = this.now();
    for (const [key, state] of this.#cache) if (now - state.touched >= 600_000) this.#drop(key);
    const { stats, cursor, limit } = args;
    if (stats || cursor !== undefined) {
      const allowed = stats ? ["stats", "vaultDir", "toolSummary"] : ["cursor", "limit", "vaultDir", "toolSummary"];
      const conflict = Object.keys(args).find(key => !allowed.includes(key));
      if (conflict) throw new InvalidParamsError((stats ? "stats" : "cursor") + " cannot be combined with " + conflict);
    }
    if (stats) return { stats: true };
    let state;
    if (cursor !== undefined) {
      if (!cursor.trim()) throw new InvalidParamsError("cursor must be non-empty");
      state = this.#cache.get(cursor);
      if (!state) throw Object.assign(new Error("Cursor unavailable; start a new iris_index query"), { code: "CURSOR_EXPIRED" });
    } else {
      state = { filters: indexFilters(args), scanned: 0, skipped: 0, matched: 0 };
    }
    return { ...state, limit: limit ?? state.limit ?? 30, cursor, nextCursor: randomBytes(16).toString("base64url") };
  }

  freeze(page, vault, index, encode, inlineBytes) {
    const { filters: f } = page;
    page.root = vault.root;
    page.deep = Boolean(f.includeObservations || f.conversationId);
    // Keep only immutable projections and metadata decisions. Reserve a
    // bounded pending hit as well as the SHA, buffer and row object overhead.
    const refs = uniqueRefs(index.items);
    page.bytes = 1024 + 2 * JSON.stringify([page.root, f, page.recovery]).length;
    if (f.includeObservations && f.fields.includes("hit")) page.bytes += 2 * inlineBytes;
    page.rows = indexCandidates(index, f).map(it => {
      const data = encode(project(it, refs.get(it.sha256), f));
      page.bytes += data.buffer.byteLength + 384; // charge backing storage, not just the view
      if (page.bytes > this.maxBytes) {
        throw Object.assign(new Error("Index snapshot too large; narrow filters or fields"), { code: "SNAPSHOT_TOO_LARGE" });
      }
      return { sha: it.sha256, metadata: !f.includeObservations || matchesMetadata(it, f.query), data };
    });
  }

  commit(page) {
    this.#drop(page.cursor);
    if (page.scanned === page.rows.length) return;
    while (this.#cache.size >= 5 || this.#bytes + page.bytes > this.maxBytes) {
      this.#drop(this.#cache.keys().next().value);
    }
    page.touched = this.now();
    this.#cache.set(page.nextCursor, page);
    this.#bytes += page.bytes;
  }
}

// The OS handle pins one version even if a writer atomically replaces the
// note. Charge bytes before parsing, including reads of corrupt documents.
const DEFER = Symbol("next page");
function readBounded(file, budget) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    if (size > budget.maxBytes) throw new InvalidVaultEntryError("Note exceeds single-request byte budget");
    if (size > budget.maxBytes - budget.bytes) throw DEFER;
    const buf = Buffer.allocUnsafe(size);
    for (let pos = 0; pos < size;) {
      const n = fs.readSync(fd, buf, pos, size - pos, pos);
      if (!n) throw Object.assign(new Error("Incomplete note read"), { code: "EIO" });
      pos += n;
      budget.bytes += n;
    }
    return buf; // the vault owns UTF-8 decoding, BOM policy and JSON validation
  } finally {
    fs.closeSync(fd);
  }
}

export function snippet(text, query) {
  const normalized = fold(text);
  let offset = normalized.indexOf(query);
  if (offset < 0) return null;
  // Some case mappings expand (e.g. U+0130); translate back to source offsets.
  let end = offset + query.length;
  if (normalized.length !== text.length) {
    let src = 0, folded = 0, start = 0;
    for (const ch of text) {
      if (folded <= offset) start = src;
      src += ch.length;
      folded += fold(ch).length;
      if (folded >= end) break;
    }
    offset = start;
    end = src;
  }
  // Slice the source, not the folded string. Do not trim the match in
  // isolation: the query itself may supply the spaces separating words.
  const keyword = clean(text.slice(offset, end));
  const remaining = 120 - Buffer.byteLength(keyword);
  if (remaining <= 0) return truncateUtf8Safe(keyword, 120, "…");
  const before = clean(text.slice(Math.max(0, offset - 120), offset));
  const after = clean(text.slice(end, end + 120));
  const left = Math.max(Math.floor(remaining / 2), remaining - Buffer.byteLength(after));
  const reverse = s => Array.from(s).reverse().join("");
  const prefix = reverse(truncateUtf8Safe(reverse(before), left, "…"));
  return prefix + keyword + truncateUtf8Safe(after, remaining - Buffer.byteLength(prefix), "…");
}

// Allowlist only deterministic per-entry failures. All other exceptions,
// including transient system errors, abort the page before cursor commit.
export function skippableNoteError(err) {
  return err instanceof InvalidVaultEntryError || err instanceof SyntaxError ||
    ["ENOENT", "ENOTDIR", "EISDIR", "ERR_ENCODING_INVALID_ENCODED_DATA"].includes(err?.code);
}

function searchNote(vault, row, f, budget) {
  const wantsHit = f.includeObservations && f.fields.includes("hit");
  if (row.metadata && !f.conversationId && !wantsHit) return { match: true };
  let doc;
  budget.notes++;
  try {
    doc = vault.loadNoteDoc(row.sha, { readBytes: file => readBounded(file, budget) });
  } catch (err) {
    if (err === DEFER) return null;
    if (!skippableNoteError(err)) throw err;
    // Missing evidence cannot satisfy a conversation constraint. An independent
    // metadata hit remains a hit, but its missing text is still disclosed.
    return { match: row.metadata && !f.conversationId, skipped: true };
  }
  if (f.conversationId && !inConversation(doc, f.conversationId)) return { match: false };
  if (f.includeObservations && (wantsHit || !row.metadata)) {
    for (let i = doc.observations.length - 1; i >= 0; i--) {
      const obs = doc.observations[i];
      if (!wantsHit) {
        if (fold(obs.text).includes(f.query)) return { match: true };
      } else {
        const text = snippet(obs.text, f.query);
        if (text !== null) return { match: true, hit: { id: clean(obs.id), text } };
      }
    }
  }
  return { match: row.metadata };
}

// Yield decisions without advancing the stored position. Only the serializer
// knows which hits fit and when the page has no room for any more.
export function* scanIndex(page, vault, limits) {
  const budget = { ...limits, bytes: 0, notes: 0 };
  const deadline = limits.now() + limits.maxMs;
  const start = page.scanned;
  for (let i = start; i < page.rows.length; i++) {
    if (page.deep && (budget.notes >= limits.maxNotes || budget.bytes >= limits.maxBytes ||
        (i > start && limits.now() >= deadline))) break;
    const row = page.rows[i];
    const decision = page.pending ? { ...page.pending } : searchNote(vault, row, page.filters, budget);
    if (!decision) break;
    if (!decision.match) {
      yield { decision };
      continue;
    }
    const item = JSON.parse(row.data.toString("utf8"));
    if (item.blobPath) item.blobPath = vault.absPath(item.blobPath);
    if (item.notePath) {
      try { item.notePath = vault.absPath(item.notePath); }
      catch (err) {
        if (!page.deep || !skippableNoteError(err)) throw err;
        delete item.notePath; // never return an unsafe path for a metadata hit
        decision.skipped = true;
      }
    }
    if (decision.hit) item.hit = decision.hit;
    else delete item.hit;
    if (decision.truncated) item.truncated = true;
    yield { item, decision };
  }
}
