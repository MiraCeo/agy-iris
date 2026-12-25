// Read-only virtual directories. No filesystem paths are accepted from the App.
// The index projection is immutable here; links retain only ids and timestamps.
import { randomBytes } from "node:crypto";
import { open } from "node:fs/promises";
import path from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { aliasIdentity, readAliases } from "./conversation-aliases.mjs";
import { readGenerations } from "./governance.mjs";
import { nativePreviewEligible, needsImageProbe, pixelOpsSupported } from "./headers.mjs";
import { classifyMetadata, fold, matchObservations, queryTokens, skippableNoteError, timestamp } from "./index-query.mjs";
import { resolvePillName } from "./pill-source.mjs";
import { InvalidParamsError, sha256Buffer, truncateUtf8Safe } from "./shared.mjs";
import { indexVersion, indexWrites } from "./vault.mjs";

export const imageSorts = ["firstSeenAt", "lastSeenAt", "fileMtime", "bytes", "name", "pixels", "conversationActivity"];
export const folderSorts = ["activity", "count", "name"];
const albumSorts = {
  date: ["firstSeenAt", "fileMtime"], project: ["project"], size: ["bytes"],
  none: imageSorts.filter(key => key !== "conversationActivity"),
};
export const albumGroups = Object.keys(albumSorts);
const collator = new Intl.Collator("zh-CN", { numeric: true });
const invalid = message => { throw new InvalidParamsError(message); };
const fail = code => { throw Object.assign(new Error(code), { code }); };
const key = () => randomBytes(18).toString("base64url");
const root = { kind: "root", nodeId: "root", nameKey: "library", name: "Image library" };
const libraries = new Map();
const snapshots = new Map();

export function invalidateCatalog(id, { keepNodes = false } = {}) {
  const previous = libraries.get(id);
  // A deletion retires all data and snapshots. Keep only issued navigation
  // addresses so the next unfiltered membership check can report nodeMissing.
  if (keepNodes && previous) {
    const { nodes, ids } = previous;
    libraries.set(id, { nodes, ids, dirty: new Set(), catalogRev: 0 });
  } else libraries.delete(id);
  for (const [key, page] of snapshots) if (page.vault === id) snapshots.delete(key);
}

function library(vault) {
  const id = vault.physicalKey;
  const { deleteGen } = readGenerations(vault.root);
  if (libraries.has(id) && libraries.get(id).deleteGen !== deleteGen) invalidateCatalog(id, { keepNodes: true });
  const state = libraries.get(id) ?? { nodes: new Map(), ids: new Map(), dirty: new Set(), catalogRev: 0 };
  state.deleteGen = deleteGen;
  libraries.delete(id);
  libraries.set(id, state);
  if (libraries.size > 8) {
    // A snapshot is only usable while its issuer can still resolve its IDs.
    const oldest = libraries.keys().next().value;
    invalidateCatalog(oldest);
  }
  return state;
}

// Only reuse association maps across a continuous chain of known local
// commits. An intervening external replacement forces a full rescan.
indexWrites.on("commit", (id, before, after, sha) => {
  const state = libraries.get(id);
  if (state?.generation !== before) return;
  state.dirty.add(sha);
  state.generation = after;
});

function raw(vault, state, version, force) {
  if (!force && version !== "missing" && state.rawVersion === version) return state.index;
  const index = vault.loadIndexRaw({ forApp: true });
  if (indexVersion(vault) !== version) fail("CATALOG_CHANGED");
  state.index = index;
  state.rawVersion = version;
  return index;
}

export function appIndex(vault) {
  const state = library(vault);
  vault.assertNoDeletePending();
  const index = raw(vault, state, indexVersion(vault), false);
  if (readGenerations(vault.root).deleteGen !== state.deleteGen) fail("CATALOG_CHANGED");
  return index;
}

function revision(vault, state) {
  if (libraries.get(vault.physicalKey) !== state || readGenerations(vault.root).deleteGen !== state.deleteGen) fail("SNAPSHOT_EXPIRED");
  const files = vault.pendingFiles();
  vault.assertNoDeletePending(files);
  const pending = files.map(file => path.basename(file, ".json")).sort();
  const version = indexVersion(vault);
  const aliases = aliasIdentity(vault.root);
  return { pending, version, aliases, stamp: [version, aliases, ...pending].join("/") };
}

// Keep one parsed Map per physical vault, not per snapshot. An alias change
// affects titles, ordering and search, never membership, node IDs or covers.
export function appAliases(vault, identity = aliasIdentity(vault.root)) {
  const state = library(vault);
  if (state.aliases?.identity !== identity) {
    const aliases = readAliases(vault.root);
    if (aliases.identity !== identity) fail("CATALOG_CHANGED");
    state.aliases = aliases;
  }
  return state.aliases;
}

const maxBytes = 4 * 1024 * 1024, maxNotes = 128;
const defer = Symbol("next slice");
const slice = () => ({ bytes: 0, notes: 0, deadline: performance.now() + 100 });
const full = b => b.notes >= maxNotes || b.bytes >= maxBytes || (b.notes > 0 && performance.now() >= b.deadline);

// As in bindHeader, never accept a contradiction. Unlike the write path,
// neither v1 projection needs to supply missing legacy fields to the other.
const requiredHeader = ["format", "mimeType", "bytes", "width", "height"];
const optionalHeader = ["bitDepth", "exifOrientation", "interlace", "supportedJPEG", "estimatedDecoderBytes"];
export function matchesAppHeader(note, item) {
  const { image } = note;
  return note.blobRelPath === item.blobRelPath &&
    requiredHeader.every(k => image[k] === item[k]) &&
    optionalHeader.every(k => image[k] === undefined || item[k] === undefined || image[k] === item[k]);
}

// Pin a single version by handle. Refuse an oversized note before allocating,
// and parse only the bytes charged to this slice, using the v1 validator.
async function readNote(vault, item, budget, signal, preserveCompleted = false) {
  signal?.throwIfAborted();
  if (full(budget)) return defer;
  budget.notes++;
  let handle;
  try {
    handle = await open(vault.absPath(item.noteRelPath), "r");
    const { size } = await handle.stat();
    if (size > maxBytes) return null;
    if (size + budget.bytes > maxBytes) return defer;
    budget.bytes += size;
    const buf = Buffer.allocUnsafe(size);
    for (let pos = 0; pos < size;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buf, pos, Math.min(65536, size - pos), pos);
      if (!bytesRead) return null;
      pos += bytesRead;
    }
    // Project scans must finish a fully read note even if the last await
    // raced cancellation. Partial reads still stop before the next chunk.
    if (!preserveCompleted) signal?.throwIfAborted();
    const note = vault.loadNoteDoc(item.sha256, { forApp: true, readBytes: () => buf });
    return matchesAppHeader(note, item) ? note : null;
  } catch (err) {
    if (!skippableNoteError(err)) throw err;
    return null;
  } finally {
    await handle?.close();
  }
}

function associations(note) {
  if (!note) return null;
  const links = new Map();
  for (const records of [note.sources, note.observations]) {
    for (const { conversationId: id, recordedAt } of records) {
      if (!id?.trim()) continue;
      const ms = timestamp(recordedAt);
      if (!links.has(id) || (ms ?? -Infinity) > (timestamp(links.get(id)) ?? -Infinity)) {
        links.set(id, ms === null ? null : recordedAt);
      }
    }
  }
  return links;
}

function shortenIds(ids) {
  const sorted = [...ids].sort();
  return new Map(sorted.map((id, i) => {
    let n = 8;
    for (const other of [sorted[i - 1], sorted[i + 1]]) {
      if (!other) continue;
      let length = 0;
      while (length < id.length && id[length] === other[length]) length++;
      n = Math.max(n, length + 1);
    }
    if (/[\uD800-\uDBFF]/.test(id[n - 1] ?? "")) n++;
    return [id, id.slice(0, n)];
  }));
}

async function build(vault, state, rev, force, signal) {
  const { catalogRev } = state;
  function checkRevision() {
    if (revision(vault, state).stamp !== rev.stamp || state.catalogRev !== catalogRev) fail("CATALOG_CHANGED");
  }
  await yieldTurn(undefined, { signal });
  checkRevision();
  const index = raw(vault, state, rev.version, force);
  const previous = !force && !rev.pending.length && state.generation === rev.version ? state.catalog : null;
  const links = new Map(), counts = new Map(), pending = new Set(rev.pending);
  let unresolvedCount = 0, budget = slice();
  for (const item of Object.values(index.items)) {
    const sha = item.sha256;
    let link = !state.dirty.has(sha) ? previous?.links.get(sha) : undefined;
    if (pending.has(sha)) link = null; // never combine an intent's note with the old projection
    if (link === undefined) {
      let note = await readNote(vault, item, budget, signal);
      if (note === defer) {
        await yieldTurn(undefined, { signal });
        checkRevision();
        budget = slice();
        note = await readNote(vault, item, budget, signal);
      }
      link = associations(note);
    }
    links.set(sha, link);
    if (!link) unresolvedCount++;
    else for (const id of link.keys()) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  signal.throwIfAborted();
  checkRevision();
  const catalog = { index, links, counts, shortIds: shortenIds(counts.keys()), unresolvedCount,
    stamp: rev.stamp, aliasIdentity: rev.aliases, catalogRev };
  // An older incremental build must not supersede a forced recheck.
  if (state.flight?.controller.signal !== signal) return catalog;
  state.catalog = catalog;
  state.generation = pending.size ? null : rev.version;
  state.dirty.clear();
  return catalog;
}

// Each consumer has its own cancellation. A cancelled last subscriber must
// detach the flight synchronously so a rapid A -> B -> A can start afresh.
function subscribe(flight, signal) {
  signal?.throwIfAborted();
  flight.users++;
  if (!signal) return flight.promise;
  return new Promise((resolve, reject) => {
    const cancel = () => {
      if (!--flight.users) flight.controller.abort();
      reject(signal.reason);
    };
    signal.addEventListener("abort", cancel, { once: true });
    flight.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

// A note-only repair need not change the disk stamp. Fence older scans
// before yielding, once per shared refresh (even if aborted).
function invalidate(state) {
  state.catalogRev++;
  state.catalog = state.generation = state.rawVersion = null;
}

async function catalogFor(vault, state, force, signal) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const rev = revision(vault, state);
    let flight = state.flight;
    if (!flight || flight.controller.signal.aborted || flight.stamp !== rev.stamp || (force && !flight.force)) {
      if (!force && state.catalog?.stamp === rev.stamp && rev.version !== "missing") return state.catalog;
      if (force) invalidate(state);
      const controller = new AbortController();
      state.flight = flight = { controller, stamp: rev.stamp, users: 0, force };
      flight.promise = build(vault, state, rev, force, controller.signal).finally(() => {
        if (state.flight === flight) state.flight = null;
      });
    }
    try { return await subscribe(flight, signal); }
    catch (err) {
      if (attempt >= 2 || err.code !== "CATALOG_CHANGED") throw err;
    }
  }
}

// Tokens carry membership only. A subset's title must never be written to
// the whole-conversation node, even when issued as a navigation shortcut.
function issue(state, { kind, project, conversationId, whole }, memberSha) {
  const identity = JSON.stringify([kind, project, conversationId, whole]);
  let nodeId = state.ids.get(identity);
  if (!nodeId) {
    nodeId = key();
    state.ids.set(identity, nodeId);
    state.nodes.set(nodeId, { kind, project, conversationId, whole, nodeId });
  }
  if (kind === "conversation" && memberSha) state.nodes.get(nodeId).memberSha = memberSha;
  return nodeId;
}

// A detail can be the first request. Issue addresses without a catalog scan;
// opening a conversation will prove membership before any alias edits.
export function detailNodeIssuer(vault) {
  const state = library(vault);
  return {
    conversation: id => issue(state, { kind: "conversation", conversationId: id, whole: true }),
    unlinked: project => issue(state, { kind: "unlinked", project, conversationId: null }),
  };
}

// Recheck an actual member under the write lock. A stale token alone (or
// the host's current conversation) cannot create an orphan alias.
export function resolveConversationNode(vault, nodeId) {
  const node = libraries.get(vault.physicalKey)?.nodes.get(nodeId);
  if (node?.kind !== "conversation" || !node.memberSha) fail("INVALID_ALIAS_NODE");
  const item = appIndex(vault).items[node.memberSha];
  if (!item || vault.pendingFiles().some(file => path.basename(file, ".json") === node.memberSha)) fail("INVALID_ALIAS_NODE");
  try {
    const note = vault.loadNoteDoc(node.memberSha, { forApp: true });
    const projects = new Set(note.projects.filter(p => p.trim()));
    if (matchesAppHeader(note, item) && inNode(node, projects, associations(note))) return node.conversationId;
  } catch (err) {
    if (!skippableNoteError(err)) throw err;
  }
  fail("INVALID_ALIAS_NODE");
}

function breadcrumbs(state, node, best, resolveTitle) {
  const path = [root];
  if (node.project && node.kind !== "project") {
    const parent = { kind: "project", project: node.project };
    path.push({ kind: parent.kind, name: label(node.project), nodeId: issue(state, parent) });
  }
  if (node !== root) path.push({ kind: node.kind, ...nodeName(node, best, resolveTitle), nodeId: node.nodeId });
  return path;
}

const label = text => truncateUtf8Safe(text, 512, "…");
const title = item => item.userTitle.trim() || item.aiTitle.trim() || item.originalNames[0]?.trim() || item.sha256.slice(0, 12);
// Even the compact fallback can carry all 160 Unicode scalars of a manual
// title. A huge, unrelated metadata field must not replace it with the SHA.
const compactTitle = text => truncateUtf8Safe(text, 640, "…");
const orderKey = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const groupRank = { projects: 0, conversations: 1, unlinked: 2 };
const sizeBuckets = [["small", "Small"], ["medium", "Medium"], ["large", "Large"]];
const sizeRank = bytes => bytes >= 2_000_000 ? 2 : bytes >= 500_000 ? 1 : 0;
function sortRows(rows, { sortBy, order, folder, tokens, groupBy }) {
  const sign = order === "asc" ? 1 : -1;
  const grouped = folder && !tokens.length;
  for (const row of rows) {
    const it = row.item ?? row;
    switch (sortBy) {
      case "name": row.value = row.name ?? title(it); break;
      case "bytes": case "count": row.value = it[sortBy]; break;
      case "pixels": row.value = it.width * it.height; break;
      case "conversationActivity": row.value = timestamp(row.conversationActivity); break;
      default: row.value = timestamp(it[sortBy]);
    }
  }
  rows.sort((a, b) => {
    if (grouped && a.entry.group !== b.entry.group) return groupRank[a.entry.group] - groupRank[b.entry.group];
    if (groupBy === "size") {
      const bucket = sizeRank(a.value) - sizeRank(b.value);
      if (bucket) return sign * bucket;
    }
    // Only the browser knows the local day. Never move a match across
    // distinct timestamps in date albums, or across size buckets above.
    const relevance = folder ? 0 : a.tier - b.tier;
    if (groupBy !== "date" && relevance) return relevance;
    if ((a.value === null) !== (b.value === null)) return a.value === null ? 1 : -1;
    const diff = sortBy === "name" ? collator.compare(a.value, b.value) : orderKey(a.value, b.value);
    return sign * diff || relevance || orderKey(a.sha256, b.sha256) || orderKey(a.identity, b.identity);
  });
}

function cover(item) {
  const { sha256, format, width, height, bytes, exifOrientation = 1 } = item;
  return { sha256, format, width, height, bytes, exifOrientation,
    pixelOpsSupported: needsImageProbe(item) ? null : pixelOpsSupported(item),
    nativePreviewEligible: nativePreviewEligible(item) };
}

function representative(item) {
  for (const [rank, names] of [[0, [item.userTitle]], [1, [item.aiTitle]], [2, item.originalNames]]) {
    for (const raw of names) {
      const name = (rank === 2 ? raw.split(/[\\/]/).at(-1) : raw).trim();
      const stem = name.replace(/\.(?:png|jpe?g|gif|bmp|webp)$/i, "").trim();
      if (!stem || /^(?:img|media|screen[ _-]?shot)(?:$|[\d _.(（-])/i.test(stem) ||
          /^(?:image|clipboard|截图|屏幕截图|截屏|图片|粘贴|未命名|untitled)?[\d\s_.:()（）年月日时分秒+-]*$/i.test(stem) ||
          /^\d{4}[-_]?\d\d[-_]?\d\dT[\d:.+-]+Z?$/i.test(stem) || /^[a-f\d]{24,}$/i.test(stem)) continue;
      return { rank, text: label(name) };
    }
  }
  return { rank: 3 };
}

const recentFirst = (a, b) => b.ms - a.ms || orderKey(a.item.sha256, b.item.sha256);
function candidate(item, activity) {
  return { item, activity, ms: timestamp(activity) ?? -Infinity, ...representative(item) };
}

function prefer(best, member) {
  if (!best || member.rank < best.rank || (member.rank === best.rank && recentFirst(member, best) < 0)) return member;
  return best;
}

// Rank on the complete membership, independent of the current search and
// filters. If no meaningful title exists, the latest member wins the tie.
// Generated labels use stable English fallbacks for search and sorting, not
// the App's transient language. Never interpret a project/title as a key.
function searchNames(descriptor) {
  const out = [descriptor.name];
  if (descriptor.nameKey === "unlinked") out.push("未关联对话的本地图片");
  else if (descriptor.nameKey === "untitled") out.push("未命名对话");
  else if (descriptor.nameKey === "dated" && Number.isFinite(descriptor.nameMs)) {
    const date = new Date(descriptor.nameMs);
    out.push(
      `${date.getMonth() + 1}月${date.getDate()}日的对话`,
      `${date.toLocaleDateString("zh-CN", { month: "long", day: "numeric" })}的对话`,
      `Conversation on ${date.toLocaleDateString("en", { month: "long", day: "numeric" })}`,
    );
  }
  return out;
}

function nodeName({ kind, project, conversationId }, best, resolveTitle) {
  if (kind === "project") return { name: label(project) };
  if (kind === "unlinked") return { nameKey: "unlinked", name: "Unlinked local images" };
  const alias = resolveTitle?.(conversationId);
  if (alias) return { name: alias, alias };
  if (best?.text) return { name: best.text };
  if (!Number.isFinite(best?.ms)) return { nameKey: "untitled", name: "Untitled conversation" };
  const date = new Date(best.ms);
  return { nameKey: "dated", nameMs: best.ms, name: "Conversation " + (date.getMonth() + 1) + "/" + date.getDate() };
}

function facets(item, projects, args) {
  return (!args.project || projects.has(args.project)) &&
    (!args.client || item.clients.some(c => fold(c) === fold(args.client.trim()))) &&
    (!args.tag || item.tags.some(t => fold(t) === fold(args.tag))) &&
    (!args.noteStatus || item.noteStatus === args.noteStatus);
}

function inNode(node, projects, links) {
  if (node.project && !projects.has(node.project)) return false;
  if (node.kind === "project" || node.kind === "root") return true;
  if (!node.whole && !node.project && projects.size) return false;
  return node.kind === "conversation" ? links?.has(node.conversationId) : links?.size === 0;
}

function folders(state, catalog, node, args, { host, tokens }, resolveTitle) {
  const buckets = new Map();
  let present = !node.project;
  const add = (kind, project, conversationId, item, activity, visible, whole) => {
    const identity = JSON.stringify([kind, project, conversationId, whole]);
    let row = buckets.get(identity);
    if (!row) {
      row = { identity, kind, project, conversationId, whole, members: [] };
      buckets.set(identity, row);
    }
    const member = candidate(item, activity);
    row.best = prefer(row.best, member);
    if (!visible) return;
    if (!row.sha256 || row.sha256 > item.sha256) row.sha256 = item.sha256;
    row.lead = prefer(row.lead, member);
    row.members.push(member);
  };
  for (const item of Object.values(catalog.index.items)) {
    const projects = new Set(item.projects.filter(p => p.trim()));
    if (node.project && !projects.has(node.project)) continue;
    present = true;
    const visible = facets(item, projects, args);
    if (!node.project) {
      for (const p of projects) {
        if (visible && (!args.project || args.project === p)) add("project", p, null, item, item.lastSeenAt, true);
      }
      if (projects.size && !tokens.length) continue;
    }
    const links = catalog.links.get(item.sha256);
    if (!links) continue;
    if (visible && !links.size && (node.project || !projects.size)) add("unlinked", node.project, null, item, item.lastSeenAt, true);
    for (const [id, when] of links) add("conversation", node.project, id, item, when, visible, !node.project && tokens.length ? true : undefined);
  }
  const rows = [];
  for (const row of buckets.values()) {
    const { kind, conversationId, project, members } = row;
    if (!members.length) continue;
    members.sort(recentFirst);
    const activity = members[0].ms === -Infinity ? null : members[0].activity;
    const descriptor = nodeName(row, row.best, resolveTitle);
    const { name } = descriptor;
    if (tokens.length) {
      const names = kind === "project" ? [project] : searchNames(descriptor);
      if (conversationId) names.push(conversationId);
      const fields = names.map(fold);
      if (!tokens.every(token => fields.some(field => field.includes(token)))) continue;
    }
    const chosen = [row.lead.item];
    for (const { item } of members) {
      if (chosen.length === 4) break;
      if (item !== row.lead.item) chosen.push(item);
    }
    const entry = {
      kind, ...descriptor, group: kind === "unlinked" ? kind : kind + "s", activity, count: members.length,
      nodeId: issue(state, row, row.lead.item.sha256), covers: chosen.map(cover),
      ...(conversationId && { conversationId, shortId: catalog.shortIds.get(conversationId), current: conversationId === host }),
    };
    rows.push({ name, count: entry.count, activity, identity: row.identity, sha256: row.sha256, entry });
  }
  return { rows, present };
}

function images(catalog, node, args, conversation, { tokens, deep }) {
  const rows = [];
  let intersection = 0, best;
  for (const item of Object.values(catalog.index.items)) {
    const projects = new Set(item.projects.filter(p => p.trim()));
    const links = catalog.links?.get(item.sha256);
    if (!inNode(node, projects, links) || (conversation && !links?.has(conversation))) continue;
    intersection++;
    if (node.kind === "conversation") best = prefer(best, candidate(item, links.get(conversation)));
    if (!facets(item, projects, args)) continue;
    const { tier, missing } = classifyMetadata(item, tokens);
    if (tier === 4 && !deep) continue;
    rows.push({ sha256: item.sha256, item, tier, missing, conversationActivity: conversation ? links.get(conversation) : undefined });
  }
  return { rows, intersection, best };
}

function brief({ item, conversationActivity, hit }) {
  const header = cover(item);
  return { ...header, browserPreviewEligible: header.nativePreviewEligible, noteStatus: item.noteStatus,
    firstSeenAt: item.firstSeenAt, lastSeenAt: item.lastSeenAt, fileMtime: item.fileMtime, seenCount: item.seenCount,
    ...(conversationActivity !== undefined && { conversationActivity }), ...(hit && { hit }) };
}

function imageRow(row) {
  const { item } = row;
  const { userTitle, aiTitle, summary, tags, projects, clients, originalNames } = item;
  return { ...brief(row), title: title(item), userTitle, aiTitle, summary, tags, projects, clients, originalNames };
}

// Overview and compact rows omit the source fields. Rank before truncation:
// "image.png" can be a literal title, and a later filename may be meaningful.
export function pillNameHint({ sha256, userTitle, aiTitle, originalNames }) {
  const hint = resolvePillName({ sha256, userTitle, aiTitle, originalNames });
  return { nameKind: hint.nameKind, title: compactTitle(hint.title),
    ...(hint.filenameTitle === true && { filenameTitle: true }) };
}

function terseImageRow(row, compact) {
  const fields = brief(row);
  fields.title = title(row.item);
  fields.pillNameHint = pillNameHint(row.item);
  if (compact) {
    fields.title = compactTitle(fields.title);
    // Even otherwise valid v1 timestamps can have unbounded fractional digits.
    for (const key of ["firstSeenAt", "lastSeenAt", "fileMtime", "conversationActivity"]) {
      if (fields[key]?.length > 64) {
        const ms = timestamp(fields[key]);
        fields[key] = ms === null ? null : new Date(ms).toISOString();
      }
    }
  }
  return fields;
}

// Sort unique images once; inserting in that order sorts every bucket.
// Only immutable index and query data are shared. Each occurrence owns its scan
// position, slice boundary and selection as a distinct display row.
function projectRows(rows) {
  sortRows(rows, { sortBy: "firstSeenAt", order: "desc" });
  const buckets = new Map();
  for (const row of rows) {
    const names = new Set(row.item.projects.filter(p => p.trim()));
    if (!names.size) names.add(null);
    for (const name of names) {
      let bucket = buckets.get(name);
      if (!bucket) {
        // A truncated label (including the literal "Unassigned") is not an ID.
        bucket = {
          groupKey: name === null ? "unassigned" : sha256Buffer(JSON.stringify(name)),
          groupLabel: name === null ? "Unassigned" : label(name), rows: [],
        };
        buckets.set(name, bucket);
      }
      bucket.rows.push({ ...row, groupKey: bucket.groupKey, groupLabel: bucket.groupLabel });
    }
  }
  const names = [...buckets.keys()].sort((a, b) => {
    if (a === null || b === null) return a === null ? 1 : -1;
    return collator.compare(a, b) || orderKey(a, b);
  });
  return names.flatMap(name => buckets.get(name).rows);
}

function albumRow(page, row, compact = false) {
  const { item, value, hit } = row;
  let { groupKey = null, groupLabel = null } = row;
  if (page.groupBy === "size") [groupKey, groupLabel] = sizeBuckets[sizeRank(item.bytes)];
  // Days are local to the browser, not the server. No UTC day grouping.
  const sortMs = ["firstSeenAt", "lastSeenAt", "fileMtime", "project"].includes(page.sortBy) ? value : null;
  return { ...terseImageRow(row, compact), groupKey, groupLabel, sortMs,
    ...(hit && { hit: { ...hit } }) };
}

function options(args, host) {
  const { view = "images", scope = "conversation", nodeId = "root", groupBy,
    order = groupBy === "project" ? "asc" : "desc" } = args;
  const folder = view === "folders";
  if (groupBy && (scope !== "all" || view !== "images" || args.nodeId !== undefined)) invalid("Groups require all images without a node");
  if (groupBy === "project" && order !== "asc") invalid("Project groups are ascending");
  const sorts = groupBy ? albumSorts[groupBy] : folder ? folderSorts : imageSorts;
  const sortBy = args.sortBy ?? (groupBy ? sorts[0] : folder ? "activity" : "lastSeenAt");
  // Clearing the App search also disables deep scanning, even if the
  // selected search mode is still "all".
  const tokens = queryTokens(args.query), deep = args.searchIn === "all" && tokens.length > 0;
  if (!sorts.includes(sortBy)) invalid("sortBy does not apply to view");
  if (scope !== "all" && (folder || args.nodeId !== undefined)) invalid("Browsing nodes requires scope: all");
  if (folder && args.searchIn === "all") invalid("Detailed search requires an image query");
  if (args.refresh && args.snapshotId) invalid("Start refresh without a snapshot");
  const identity = JSON.stringify([host, view, scope, nodeId, groupBy, order, sortBy, tokens, deep,
    args.project, args.client, args.tag, args.noteStatus]);
  return { scope, nodeId, folder, groupBy, sortBy, order, tokens, deep, identity, host };
}

async function freeze(vault, args, opts, signal) {
  const { scope, nodeId, folder, groupBy, sortBy, deep, host } = opts;
  const state = library(vault);
  const node = nodeId === "root" ? root : state.nodes.get(nodeId);
  if (!node || (folder && !["root", "project"].includes(node.kind))) invalid("Unknown or incompatible node");
  const scoped = scope === "conversation";
  const conversation = scoped ? host : node.conversationId;
  if (sortBy === "conversationActivity" && !scoped && !conversation) invalid("Requires a conversation");
  const data = { conversationScoped: scoped && !!host, breadcrumbs: [root] };
  const page = { ...opts, vault: vault.physicalKey, state, conversation, data, rows: [], scanned: 0, matched: 0, skipped: 0 };
  if (scoped && !host) return page;

  // Plain all/project image lists must not open thousands of unrelated notes
  // before the first deep-search slice. Only membership queries need links.
  let catalog;
  if (folder || conversation || node.kind === "unlinked" || (args.refresh && !groupBy)) {
    catalog = await catalogFor(vault, state, args.refresh, signal);
  } else {
    // An album refresh must not do an association scan and then read each
    // note again for search. Invalidate cached links; rebuild them on demand.
    if (args.refresh) invalidate(state);
    const rev = revision(vault, state);
    catalog = rev.version !== "missing" && state.catalog?.stamp === rev.stamp ? state.catalog :
      { index: raw(vault, state, rev.version, false), stamp: rev.stamp, aliasIdentity: rev.aliases, catalogRev: state.catalogRev };
  }
  signal?.throwIfAborted();
  page.stamp = catalog.stamp;
  page.catalogRev = catalog.catalogRev;
  page.aliasIdentity = catalog.aliasIdentity;
  let resolveTitle;
  if (folder || node.kind === "conversation") {
    const aliases = appAliases(vault, catalog.aliasIdentity);
    data.aliasRevision = aliases.revision;
    resolveTitle = id => aliases.entries.get(id);
  }
  if (catalog.links) data.unresolvedCount = catalog.unresolvedCount;
  // An issued node outlives an edit. Only unfiltered membership may
  // invalidate a breadcrumb; an empty facet/search result is not proof.
  if (folder) {
    data.breadcrumbs = breadcrumbs(state, node);
    const { rows, present } = folders(state, catalog, node, args, opts, resolveTitle);
    page.rows = rows;
    if (!present) data.nodeMissing = true;
  } else {
    const { rows, intersection, best } = images(catalog, node, args, conversation, opts);
    page.rows = rows;
    if (node !== root && !intersection) data.nodeMissing = true;
    // A previously issued folder can stay open while its old lead moves
    // to another project. Refresh the membership proof with the breadcrumb.
    if (best) node.memberSha = best.item.sha256;
    data.breadcrumbs = breadcrumbs(state, node, best, resolveTitle);
    const total = conversation && catalog.counts.get(conversation);
    if (node.project && total > intersection) {
      data.conversationTotal = total;
      data.conversationNodeId = issue(state, { kind: "conversation", conversationId: conversation, whole: true }, best?.item.sha256);
    }
  }
  // Both root and project pages render group headers. Mixed search renders
  // a single sorted folder stream, never one stream per group.
  if (groupBy === "project") {
    page.rows = projectRows(page.rows);
    if (deep) page.decisions = new Map();
  } else sortRows(page.rows, opts);
  if (folder) {
    data.groupCounts = { projects: 0, conversations: 0, unlinked: 0 };
    for (const { entry } of page.rows) data.groupCounts[entry.group]++;
  }
  if (!deep) page.scanned = page.matched = page.rows.length;
  return page;
}

// Even a bounded string can be a V8 slice of the entire observation (notably
// an exact 120-byte match). Copy only the final, bounded values we retain.
const detached = s => Buffer.from(s, "utf8").toString("utf8");
function findHit(note, page, row) {
  const { match, hit } = matchObservations(note.observations, page.tokens, row.missing,
    { conversationId: page.conversation });
  if (!hit) return { match };
  const { obs, text } = hit;
  return { match, hit: { id: detached(label(obs.id)), text: detached(text),
    ...(obs.cropEvidence && { cropEvidence: obs.cropEvidence }) } };
}

function scanRevision(vault, page) {
  const rev = revision(vault, page.state);
  if (page.stamp !== rev.stamp || page.catalogRev !== page.state.catalogRev) fail("SNAPSHOT_EXPIRED");
  return rev;
}

// Deep offsets address candidates, not matches. Retain bounded decisions,
// never document bodies. A previously completed slice is replayable without
// touching disk. Commit only after cancellation and generation checks.
async function scan(vault, page, offset, limit, signal) {
  if (offset > page.scanned) invalid("Follow nextOffset when scanning notes");
  const rows = page.rows;
  if (offset === rows.length) return [];
  if (offset === page.scanned) {
    const pending = new Set(scanRevision(vault, page).pending);
    const budget = slice(), decisions = [];
    let matched = 0, skipped = 0;
    for (let i = offset; i < rows.length && i - offset < maxNotes && matched < limit && !full(budget); i++) {
      const row = rows[i];
      let decision = page.decisions?.get(row.sha256);
      if (!decision) {
        let note;
        if (pending.has(row.sha256)) budget.notes++;
        else note = await readNote(vault, row.item, budget, signal, !!page.decisions);
        if (note === defer) break;
        // Preserve completed reads across a cancelled slice without advancing
        // its frontier or counters. Charge an unreadable SHA at its first row.
        decision = note ? findHit(note, page, row) : { match: row.tier !== 4, skippedAt: i };
        page.decisions?.set(row.sha256, decision);
        signal?.throwIfAborted();
      }
      if (decision.skippedAt === i) skipped++;
      if (decision.match) matched++;
      decisions.push({ match: decision.match, hit: decision.hit, index: i });
    }
    signal?.throwIfAborted();
    scanRevision(vault, page);
    // Concurrent reads of the same snapshot can race. Reuse the winner.
    if (page.scanned === offset) {
      const end = offset + decisions.length;
      for (const d of decisions) Object.assign(rows[d.index], d, { end });
      page.scanned = end;
      page.matched += matched;
      page.skipped += skipped;
    }
  }
  return rows.slice(offset, rows[offset].end).filter(row => row.match);
}

// Concurrent continuations at the project scan frontier must share actual
// reads, not just reuse the winner's rows. Each caller paginates separately.
async function searchRows(vault, page, offset, limit, signal) {
  if (!page.decisions || offset !== page.scanned) return scan(vault, page, offset, limit, signal);
  signal?.throwIfAborted();
  let flight = page.flight;
  if (flight?.controller.signal.aborted) {
    // A full read may be awaiting its final bytes or handle.close(). Let
    // it cache the decision before a retry touches the same frontier.
    try { await flight.promise; } catch { /* cancelled request */ }
    return searchRows(vault, page, offset, limit, signal);
  }
  if (!flight || flight.offset !== offset) {
    const controller = new AbortController();
    page.flight = flight = { offset, controller, users: 0 };
    flight.promise = scan(vault, page, offset, limit, controller.signal).finally(() => {
      if (page.flight === flight) page.flight = null;
    });
  }
  return subscribe(flight, signal);
}

function retain(id, page) {
  // A cold build or scan may have outlived eviction and even re-opening.
  if (libraries.get(page.vault) !== page.state) fail("SNAPSHOT_EXPIRED");
  snapshots.delete(id);
  page.touched = Date.now();
  snapshots.set(id, page);
  if (snapshots.size > 32) snapshots.delete(snapshots.keys().next().value);
}

// paginate owns the wire budget, including the actual escaped JSON-RPC id.
export async function listCatalog(vault, args, host, signal, paginate) {
  signal?.throwIfAborted();
  const opts = options(args, host);
  const { offset = 0, limit = opts.folder ? 24 : 48 } = args;
  for (const [id, page] of snapshots) if (Date.now() - page.touched >= 300_000) snapshots.delete(id);
  const snapshotId = args.snapshotId ?? key();
  let page = snapshots.get(snapshotId);
  if (args.snapshotId) {
    if (!page) fail("SNAPSHOT_EXPIRED");
    if (page.vault !== vault.physicalKey || opts.identity !== page.identity) invalid("Snapshot context mismatch");
    if (library(vault) !== page.state) fail("SNAPSHOT_EXPIRED");
  } else page = await freeze(vault, args, opts, signal);

  const rows = page.deep ? await searchRows(vault, page, offset, limit, signal) : page.rows;
  signal?.throwIfAborted();
  vault.assertNoDeletePending();
  if (readGenerations(vault.root).deleteGen !== page.state.deleteGen) fail("SNAPSHOT_EXPIRED");
  // Ordinary pages intentionally freeze index membership, but must never
  // replay an obsolete alias or its CAS revision after an external rename.
  if (page.aliasIdentity !== undefined && page.aliasIdentity !== aliasIdentity(vault.root)) fail("SNAPSHOT_EXPIRED");
  const data = { ...page.data, snapshotId, offset, total: page.matched, nextOffset: null,
    scanned: page.scanned, totalCandidates: page.rows.length, scanComplete: page.scanned === page.rows.length,
    skipped: page.skipped };
  const next = paginate(data, rows, page.deep ? 0 : offset, limit,
    page.folder ? row => row.entry : page.groupBy ? row => albumRow(page, row) : imageRow,
    page.folder ? ({ entry }) => ({ ...entry, covers: [], conversationId: undefined, shortId: undefined }) :
      page.groupBy ? row => albumRow(page, row, true) : row => terseImageRow(row, true));
  if (page.deep) {
    const end = next === null ? page.rows[offset]?.end : rows[next].index;
    data.nextOffset = end < page.rows.length ? end : null;
  } else data.nextOffset = next;
  // An external deletion can race projection of this page's record IDs.
  if (readGenerations(vault.root).deleteGen !== page.state.deleteGen) fail("SNAPSHOT_EXPIRED");
  // A running scan can outlive its own snapshot even within the same library.
  if (args.snapshotId && snapshots.get(snapshotId) !== page) fail("SNAPSHOT_EXPIRED");
  retain(snapshotId, page);
  return data;
}
