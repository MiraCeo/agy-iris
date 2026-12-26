// The CLI, model and App share search semantics, not response shape or paging.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { readGenerations } from "./governance.mjs";
import { InvalidParamsError, InvalidVaultEntryError, cleanUnicode as clean, truncateUtf8Safe } from "./shared.mjs";
import { timestamp } from "./timestamp.mjs";

export { timestamp };

export const INDEX_FIELDS = [
  "title", "date", "preview", "summary", "noteStatus", "tags", "size", "format", "sha256",
  "originalNames", "projects", "clients", "blobPath", "notePath", "lastSeenAt", "fileMtime", "hit",
];

function bound(value, key) {
  if (value === undefined) return null;
  const ms = timestamp(value);
  if (ms === null) throw new InvalidParamsError(key + " must be a valid ISO timestamp or YYYY-MM-DD (UTC)");
  return ms;
}

// End in uppercase so a word-final sigma and an isolated sigma compare
// equally. Lowercase first so expansions such as İ and ß remain searchable.
export const fold = s => s.toLowerCase().toUpperCase();

export function queryTokens(value = "") {
  return [...new Set(value.trim().split(/\s+/u).filter(Boolean).map(fold))];
}

export function indexFilters(args) {
  const since = bound(args.since, "since"), until = bound(args.until, "until");
  if (since !== null && until !== null && since >= until) throw new InvalidParamsError("since must precede until");
  for (const key of ["client", "conversationId", "project", "tag", "query"]) {
    const value = args[key];
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      throw new InvalidParamsError(key + " must be a non-empty string");
    }
  }
  const tokens = queryTokens(args.query);
  if (args.includeObservations && !tokens.length) {
    throw new InvalidParamsError("includeObservations requires a non-empty query");
  }
  const defaults = ["date", "title", "preview"];
  if (args.includeObservations) defaults.push("hit");
  const facet = value => value === undefined ? undefined : fold(value.trim());
  return {
    client: facet(args.client), project: facet(args.project), tag: facet(args.tag),
    conversationId: args.conversationId?.trim().toLowerCase(), noteStatus: args.noteStatus, tokens,
    since, until, sortBy: args.sortBy ?? "lastSeenAt", includeObservations: args.includeObservations ?? false,
    fields: args.fields ? [...new Set(args.fields)] : defaults,
  };
}

const none = Object.freeze([]);

// Each term uses its strongest field. The weakest of those choices determines
// the row's rank. Never let a substring straddle two titles, tags or names.
export function classifyMetadata(item, tokens) {
  if (!tokens.length) return { tier: 0, missing: none };
  const primary = [item.userTitle, item.aiTitle, ...item.tags].map(fold);
  let tier = 1, summary, provenance;
  const missing = [];
  for (const [i, token] of tokens.entries()) {
    const contains = value => value.includes(token);
    if (primary.some(contains)) continue;
    summary ??= fold(item.summary);
    if (summary.includes(token)) {
      tier = Math.max(tier, 2);
      continue;
    }
    provenance ??= [...item.originalNames, ...item.projects, item.sha256].map(fold);
    if (provenance.some(contains)) tier = 3;
    else missing.push(i);
  }
  if (!missing.length) return { tier, missing: none };
  // Exact-size index vectors, not a fixed-width bitmask or copies of terms.
  const Indices = tokens.length <= 256 ? Uint8Array : tokens.length <= 65536 ? Uint16Array : Uint32Array;
  return { tier: 4, missing: Indices.from(missing) };
}

export function matchesMetadata(it, q) {
  const { tier } = classifyMetadata(it, Array.isArray(q) ? q.map(fold) : queryTokens(q));
  return tier >= 1 && tier <= 3;
}

export function inConversation(doc, id) {
  const matches = row => row.conversationId?.toLowerCase() === id;
  return doc.sources.some(matches) || doc.observations.some(matches);
}

// Capture at classification time so a deep snapshot can enforce its byte
// limit before accumulating missing-term vectors for the entire index.
export function indexCandidates(index, f, capture = entry => entry) {
  const rows = [];
  for (const it of Object.values(index.items)) {
    if (f.client && !it.clients.some(c => fold(c) === f.client)) continue;
    if (f.project && !it.projects.some(p => fold(p).includes(f.project))) continue;
    if (f.tag && !it.tags.some(t => fold(t) === f.tag)) continue;
    if (f.noteStatus && it.noteStatus !== f.noteStatus) continue;
    const time = timestamp(it[f.sortBy]);
    if (f.since !== null && (time === null || time < f.since)) continue;
    if (f.until !== null && (time === null || time >= f.until)) continue;
    const { tier, missing } = classifyMetadata(it, f.tokens);
    if (tier === 4 && !f.includeObservations) continue;
    rows.push({ tier, time: time ?? -Infinity, sha: it.sha256, value: capture({ it, tier, missing }) });
  }
  rows.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.time !== b.time) return b.time - a.time;
    // The validated index map has exactly one entry per SHA.
    return a.sha === b.sha ? 0 : a.sha < b.sha ? -1 : 1;
  });
  return rows.map(row => row.value);
}

// The longest common prefix of a key with any other key is attained by
// one of its two neighbors. Compute before filtering, including hidden rows.
export function uniqueRefs(items) {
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

  // Bracket the index read and serialization, including frozen continuations.
  // Pending intents block this attempt; only a changed deleteGen expires it.
  checkGeneration(page, vault) {
    vault.assertIndexReadable();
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
    // Charge the token strings once, including their array slots and headers.
    page.bytes = 1024 + 2 * JSON.stringify([page.root, f, page.recovery]).length + 32 * f.tokens.length;
    if (f.includeObservations && f.fields.includes("hit")) page.bytes += 2 * inlineBytes;
    page.rows = indexCandidates(index, f, ({ it, missing }) => {
      const data = encode(project(it, refs.get(it.sha256), f));
      page.bytes += data.buffer.byteLength + 384; // charge backing storage, not just the view
      if (missing.length) page.bytes += missing.buffer.byteLength + 160; // vector and ArrayBuffer
      if (page.bytes > this.maxBytes) {
        throw Object.assign(new Error("Index snapshot too large; narrow filters or fields"), { code: "SNAPSHOT_TOO_LARGE" });
      }
      return { sha: it.sha256, missing, data };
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

function excerpt(text, normalized, spans) {
  // The earliest occurrence wins; a prefix must not displace a longer
  // anchor at the same position. Try to fit additional terms in source order.
  const anchor = spans.reduce((a, b) => b.start < a.start || (b.start === a.start && b.end > a.end) ? b : a);
  const ends = spans.map(s => s.end).filter(end => end >= anchor.end).sort((a, b) => a - b);
  // Map boundaries back in one pass, including matches inside expansions
  // such as İ → I + combining dot or ß → SS. Never walk megabytes past
  // the anchor to map a distant term that cannot fit in the excerpt.
  const expanded = normalized.length !== text.length;
  let src = expanded ? 0 : anchor.start;
  // A lone low surrogate in the query can point into a valid source pair.
  if (src && text.codePointAt(src - 1) > 0xffff) src--;
  let folded = src, offset = src, end = src, next = 0, bytes = 0;
  for (const ch of text.slice(src)) {
    if (folded <= anchor.start) offset = src;
    src += ch.length;
    folded += expanded ? fold(ch).length : ch.length;
    if (folded <= anchor.start) continue;
    bytes += Buffer.byteLength(clean(ch));
    if (bytes > 120) {
      if (!next) return truncateUtf8Safe(text.slice(offset, src), 120, "…");
      break;
    }
    while (next < ends.length && folded >= ends[next]) {
      end = src;
      next++;
    }
    if (next === ends.length) break;
  }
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

// Fold an observation once. Only the first contributing observation needs
// offsets; earlier observations can finish the AND without changing the hit.
function matchText(text, tokens, wantsHit) {
  const normalized = fold(text);
  const remaining = [], spans = [];
  for (const token of tokens) {
    const start = normalized.indexOf(token);
    if (start < 0) remaining.push(token);
    else if (wantsHit) spans.push({ start, end: start + token.length });
  }
  return { remaining, text: spans.length ? excerpt(text, normalized, spans) : null };
}

export function snippet(text, queryOrTokens, preferredTokens) {
  const terms = preferredTokens?.length ? preferredTokens : queryOrTokens;
  return matchText(text, Array.isArray(terms) ? terms.map(fold) : queryTokens(terms), true).text;
}

export function matchObservations(observations, tokens, missing, { conversationId, wantsHit = true } = {}) {
  const complete = !missing.length;
  if (complete && !wantsHit) return { match: true };
  // Never consume the snapshot's vector: a transient error can replay a page.
  let needed = complete ? tokens : Array.from(missing, i => tokens[i]);
  let hit;
  for (let i = observations.length - 1; i >= 0; i--) {
    const obs = observations[i];
    if (conversationId && obs.conversationId !== conversationId) continue;
    const result = matchText(obs.text, needed, wantsHit && !hit);
    if (result.text !== null) hit = { obs, text: result.text };
    if (complete) {
      if (hit) break;
    } else {
      needed = result.remaining;
      if (!needed.length) break;
    }
  }
  if (!complete && needed.length) return { match: false };
  return hit ? { match: true, hit } : { match: true };
}

// Allowlist only deterministic per-entry failures. All other exceptions,
// including transient system errors, abort the page before cursor commit.
export function skippableNoteError(err) {
  return err instanceof InvalidVaultEntryError || err instanceof SyntaxError ||
    ["ENOENT", "ENOTDIR", "EISDIR", "ERR_ENCODING_INVALID_ENCODED_DATA"].includes(err?.code);
}

function searchNote(vault, row, f, budget) {
  const wantsHit = f.includeObservations && f.fields.includes("hit");
  const metadata = !row.missing.length;
  if (metadata && !f.conversationId && !wantsHit) return { match: true };
  let doc;
  budget.notes++;
  try {
    doc = vault.loadNoteDoc(row.sha, { readBytes: file => readBounded(file, budget) });
  } catch (err) {
    if (err === DEFER) return null;
    if (!skippableNoteError(err)) throw err;
    // Missing evidence cannot satisfy a conversation constraint. An independent
    // metadata hit remains a hit, but its missing text is still disclosed.
    return { match: metadata && !f.conversationId, skipped: true };
  }
  if (f.conversationId && !inConversation(doc, f.conversationId)) return { match: false };
  // MCP conversationId is record membership, not an evidence restriction.
  const { match, hit } = matchObservations(doc.observations, f.tokens, row.missing, { wantsHit });
  return hit ? { match, hit: { id: clean(hit.obs.id), text: hit.text } } : { match };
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
