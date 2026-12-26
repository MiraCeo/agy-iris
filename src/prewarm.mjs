// Layer A: replaceable pane subscriptions, never model context or consumption.
// Only metadata is queued. All sessions share the same bounded image lane.
import path from "node:path";
import { appIndex, matchesAppHeader } from "./app-catalog.mjs";
import { enqueuePrewarm } from "./app-images.mjs";
import { cacheEvents } from "./cache-maintenance.mjs";
import { readVaultEpoch, tryPrewarmPublish } from "./config.mjs";
import { readGenerations } from "./governance.mjs";
import { needsImageProbe, pixelOpsSupported } from "./headers.mjs";
import { fitsDirect, planCropArtifacts, planOverviewArtifact, validCache } from "./imaging.mjs";
import { recordOperation } from "./operation-log.mjs";
import { planQueuePacking, QUEUE_CROP_MAX_TILE, QUEUE_CROP_OVERLAP } from "./pack-grouping.mjs";
import { checkNode, physicalKey, sourceFileIdentity } from "./shared.mjs";
import { planSheetPack, sheetPackFileName, sheetPackSourceDigest } from "./sheet.mjs";
import { IrisVault } from "./vault.mjs";

const intents = new Set(), flights = new Map(), activeFlights = new Set(), waiters = new Set();
const foreground = new Set();
const activeUnlocks = new Set(), unlockBarriers = new Map();
const lockDiagnostics = [];
const ttl = 60_000, capacity = 16;
const enabled = () => process.env.AGY_IRIS_PREWARM !== "0";
const generation = config => [physicalKey(config.configPath), config.vaultEpoch, config.overridden];
const keyOf = (config, source, { name, width, height }, { cropGen, deleteGen }) =>
  JSON.stringify([config.physicalKey, ...generation(config), cropGen, deleteGen, name, width, height, source]);

function recordLockDiagnostic(flight, lockPath, err) {
  flight.unlockFailed = true;
  lockDiagnostics.push({
    ts: new Date().toISOString(),
    lockPath,
    lockReleased: false,
    lockRecovery: "offline-lock-recovery",
    code: err?.code ?? "LOCK_RELEASE_FAILED",
    message: err?.message ?? String(err ?? "Lock release failed"),
  });
  if (lockDiagnostics.length > 32) lockDiagnostics.shift();
}

export function getPrewarmDiagnostics() {
  return lockDiagnostics.map(entry => ({ ...entry }));
}

export function resetPrewarmDiagnostics() {
  lockDiagnostics.length = 0;
}

export function drainPendingUnlocks() {
  if (!activeUnlocks.size) return Promise.resolve();
  return (async () => {
    while (activeUnlocks.size) await Promise.allSettled([...activeUnlocks]);
  })();
}

// Synchronously returns null when no async unlock is pending (zero hot-path overhead),
// or a Promise that drains all matching pending unlocks before callers take sync locks.
export function pendingUnlockFor(...keys) {
  if (!activeUnlocks.size) return null;
  const targets = keys.filter(Boolean);
  const matching = () => {
    if (!targets.length) return [...activeUnlocks];
    const set = new Set();
    for (const key of targets) {
      for (const p of unlockBarriers.get(key) ?? []) set.add(p);
    }
    return [...set];
  };
  const initial = matching();
  if (!initial.length) return null;
  return (async () => {
    let batch = initial;
    while (batch.length) {
      await Promise.allSettled(batch);
      batch = matching();
    }
  })();
}

function trackUnlock(flight, details) {
  const unlocks = [];
  if (!details || typeof details !== "object") return unlocks;
  const watch = (promise, lockPath, resourceKeys) => {
    const keys = [...resourceKeys, ...(lockPath ? [physicalKey(lockPath)] : [])];
    const tracked = promise.then(res => {
      if (res && res.released === false) recordLockDiagnostic(flight, lockPath, res.error);
    });
    activeUnlocks.add(tracked);
    for (const k of keys) {
      let set = unlockBarriers.get(k);
      if (!set) unlockBarriers.set(k, set = new Set());
      set.add(tracked);
    }
    tracked.finally(() => {
      activeUnlocks.delete(tracked);
      for (const k of keys) {
        const set = unlockBarriers.get(k);
        if (!set) continue;
        set.delete(tracked);
        if (!set.size) unlockBarriers.delete(k);
      }
    });
    flight.pendingUnlocks.push(tracked);
    unlocks.push(tracked);
  };
  if (details.pendingUnlock) {
    watch(details.pendingUnlock, details.lockPath ?? "vault.lock", [flight.config.physicalKey]);
  } else if (details.vaultLockReleased === false) {
    recordLockDiagnostic(flight, details.lockPath ?? "vault.lock", {
      code: details.vaultLockCode ?? details.lockErrorCode,
      message: details.vaultLockError ?? details.lockError,
    });
  }
  if (details.configPendingUnlock) {
    watch(details.configPendingUnlock, details.configLockPath ?? "config.json.lock", [physicalKey(flight.config.configPath)]);
  } else if (details.configLockReleased === false) {
    recordLockDiagnostic(flight, details.configLockPath ?? "config.json.lock", {
      code: details.configLockCode,
      message: details.configLockError,
    });
  }
  if (details.lockReleased === false && details.vaultLockReleased !== false && details.configLockReleased !== false &&
      !details.pendingUnlock && !details.configPendingUnlock) {
    recordLockDiagnostic(flight,
      details.configLockPath ?? details.lockPath ?? "lock",
      { code: details.configLockCode ?? details.lockErrorCode, message: details.configLockError ?? details.lockError },
    );
  }
  return unlocks;
}

function matchesGeneration(root, { cropGen, deleteGen }) {
  const gen = readGenerations(root);
  return gen.cropGen === cropGen && gen.deleteGen === deleteGen;
}

function current(intent) {
  const { state, config, options } = intent;
  return enabled() && !state.retired && matchesGeneration(config.root, intent) &&
    readVaultEpoch(config.configPath, options).epoch === config.vaultEpoch;
}

function flightBarrier(flight) {
  return pendingUnlockFor(flight.config.physicalKey, physicalKey(flight.config.configPath));
}

function dropComputeNeed(flight, key) {
  if (!flight.computeJoined.delete(key)) return;
  if (!flight.computeJoined.size) {
    flight.demote?.();
    if (!flight.subscribers.size) flight.controller.abort();
  }
}

function finishJoined(flight, key) {
  const ready = flight.joined.get(key);
  if (!ready) return;
  flight.joined.delete(key);
  ready.resolve();
  if (!flight.joined.size && !flight.computeJoined.size) {
    flight.demote?.();
    if (!flight.subscribers.size) {
      forget(flight);
      flight.controller.abort();
    }
  }
}

function settleJoined(flight, key) {
  dropComputeNeed(flight, key);
  if (!flight.joined.has(key)) return;
  const barrier = flightBarrier(flight);
  if (barrier) barrier.then(() => finishJoined(flight, key));
  else finishJoined(flight, key);
}

function forget(flight) {
  for (const key of flight.keys) if (flights.get(key) === flight) flights.delete(key);
  flight.computeJoined.clear();
  const barrier = flightBarrier(flight);
  const releaseAll = () => {
    for (const ready of flight.joined.values()) ready.resolve();
    flight.joined.clear();
    flight.demote?.();
  };
  if (barrier && flight.joined.size) barrier.then(releaseAll);
  else releaseAll();
}

function release(intent) {
  if (!intents.delete(intent)) return;
  intent.settled = true;
  clearImmediate(intent.start);
  clearTimeout(intent.timer);
  for (const flight of intent.jobs) {
    flight.subscribers.delete(intent);
    if (!flight.subscribers.size && !flight.computeJoined.size) {
      if (!flight.joined.size) forget(flight);
      flight.controller.abort();
    }
  }
  intent.jobs.clear();
  intent.done(intent.outcome);
}

function subscribe(intent, flight) {
  // Identical panes joining the same work share one terminal event. Different
  // ROIs can share just one tile, so account for completion per subscriber.
  for (const peer of flight.subscribers) {
    if (peer.key === intent.key) {
      intent.report = peer.report;
      intent.generatedKeys = peer.generatedKeys;
    }
  }
  flight.subscribers.add(intent);
  intent.jobs.add(flight);
}

function available(flight, key, cached, entry) {
  for (const intent of flight.subscribers) {
    if (!intent.expectedKeys.has(key)) continue;
    intent.readyKeys.add(key);
    if (entry) intent.verified.set(key, { ...entry });
    if (!cached) intent.generatedKeys.add(key);
  }
}

function checkedNote(vault, row) {
  if (!row) return;
  // Match the App catalog's background note budget. Never synchronously
  // materialize an unbounded authoritative document for a speculative hit.
  const noteStat = checkNode(vault.absPath(row.noteRelPath));
  if (!noteStat || noteStat.nlink !== 1 || noteStat.size > 4 * 1024 * 1024) return;
  const note = vault.loadNoteDoc(row.sha256, { forApp: true });
  if (matchesAppHeader(note, row)) return note;
}

function eligible(vault, { sha256, region, boxes }) {
  // Never call resolveRef/loadIndex: neither path ingestion nor pending
  // recovery belongs in background work. A stale projection is a miss.
  const row = appIndex(vault).items[sha256];
  const note = checkedNote(vault, row);
  if (!note) return;
  if (!region && !boxes) {
    if (row.noteStatus === "verified-1:1" || note.observations.some(o => o.level === "verified-1:1")) return "skip";
    // Reading a whole blob (e.g. a small WebP) needs no pixel decoder,
    // but still requires the archived original to exist intact on disk.
    if (fitsDirect(row)) {
      const source = safeManagedFileId(vault, row.blobRelPath, row.bytes);
      return source ? { direct: true, root: vault.root, file: row.blobRelPath, bytes: row.bytes, source } : undefined;
    }
  }
  return pixelOpsSupported(row) ? row : "skip";
}

const expectedImage = ({ sha256, format, width, height, bytes }) => ({ sha256, format, width, height, bytes });
const sameImage = (expected, row) => row && Object.keys(expected).every(key => expected[key] === row[key]);

function plan(vault, row, { region, boxes = region && [region] }) {
  const artifacts = boxes
    ? planCropArtifacts(row, {
      boxes, autoTile: true, maxTileSide: QUEUE_CROP_MAX_TILE, overlap: QUEUE_CROP_OVERLAP,
    }, vault.maxCrops)
    : [planOverviewArtifact(row, { layout: "auto", mode: "auto", ruler: true }, vault.maxCrops)];
  if (!artifacts.length || artifacts.some(a => !a.name)) return; // no direct-blob events
  return { artifacts, file: vault.absPath(row.blobRelPath), expected: expectedImage(row) };
}

function speculativeVault(intent) {
  const { config, options } = intent;
  if (!current(intent)) return;
  const vault = new IrisVault(config.root, { ...options, lockTimeoutMs: 0 });
  // Classification and existing cache hits don't consume a slot. Keep every
  // other safety gate (pending work, active uploads and locks) in force.
  if (vault.physicalKey !== config.physicalKey || !vault.canPrewarm({ requireSlot: false })) return;
  return vault;
}

function noteStamp(vault, sha256s) {
  const paths = ["index.json", ...[...sha256s].map(sha => vault.noteRelPath(sha))];
  return () => paths.map(file => sourceFileIdentity(vault.absPath(file))).join("/");
}

function start(intent, selection) {
  const { deleteGen } = intent;
  const vault = speculativeVault(intent);
  if (!vault) return;
  const stamp = noteStamp(vault, intent.sha256s), version = stamp();
  const row = eligible(vault, selection);
  if (!row) return;
  if (row.direct) {
    intent.outcome = "direct";
    intent.directCheck = { root: row.root, file: row.file, bytes: row.bytes, source: row.source, deleteGen };
    return;
  }
  if (typeof row === "string") {
    intent.outcome = row;
    return;
  }
  const planned = plan(vault, row, selection);
  if (!planned) return;
  const { expected, file, artifacts } = planned;
  const source = sourceFileIdentity(file, expected.bytes);
  const { kind, plan: layoutPlan } = artifacts[0];
  return startArtifacts(intent, vault, {
    artifacts, worker: { file, expected, source }, sources: [{ file, bytes: expected.bytes, source }],
    stamp, version, revalidate: () => sameImage(expected, eligible(vault, selection)),
    event: kind === "packed-crop" ? "crop" : kind,
    log: { bytes: expected.bytes, ref: expected.sha256.slice(0, 8), strategy: layoutPlan?.layout ?? "crop" },
  });
}

function startSheetPack(intent, groupShas) {
  const vault = speculativeVault(intent);
  if (!vault) return;
  const stamp = noteStamp(vault, intent.sha256s), version = stamp();
  // A verified observation suppresses a single overview, not a member
  // of an exact multi-image request. Never probe a legacy row here.
  function readRows() {
    const { items } = appIndex(vault);
    const rows = groupShas.map(sha => items[sha]);
    if (rows.every(row => checkedNote(vault, row) && !needsImageProbe(row) && pixelOpsSupported(row))) return rows;
  }
  const rows = readRows();
  if (!rows) return;
  const pins = new Map(), sources = [];
  let totalBytes = 0;
  for (const row of rows) {
    const { sha256, blobRelPath, bytes } = row;
    const sourceIdentity = safeManagedFileId(vault, blobRelPath, bytes);
    if (!sourceIdentity) return;
    pins.set(sha256, { blobRelPath, bytes, sourceIdentity });
    sources.push({ file: blobRelPath, bytes, source: sourceIdentity });
    totalBytes += bytes;
  }
  const artifacts = [], directChecks = [];
  for (const page of planSheetPack(rows)) {
    if (page.standalone) {
      const { index } = page.item;
      directChecks[index] = { ...sources[index], root: vault.root, deleteGen: intent.deleteGen };
      continue;
    }
    const { width, height, placements } = page;
    artifacts.push({
      kind: "sheet-pack", name: sheetPackFileName(page, pins), width, height,
      sourceDigest: sheetPackSourceDigest(placements, pins),
      placements: placements.map(({ slot, readId, slotY, dst, region, item }) => ({
        slot, readId, slotY, dst, region, sha256: item.sha256,
        file: vault.absPath(item.blobRelPath), expected: expectedImage(item), source: pins.get(item.sha256).sourceIdentity,
      })),
    });
  }
  const expected = rows.map(expectedImage);
  return startArtifacts(intent, vault, {
    artifacts, worker: { multiSource: true }, sources, directChecks, stamp, version,
    revalidate: () => readRows()?.every((row, i) =>
      sameImage(expected[i], row) && row.blobRelPath === sources[i].file),
    event: "sheet", log: { bytes: totalBytes, strategy: "sheet" },
  });
}

function sourcesMatch(vault, sources) {
  return sources.every(({ file, bytes, source }) => safeManagedFileId(vault, file, bytes) === source);
}

// Single blobs and sheet pages share the same flight, pin, admission and
// unlock lifecycle. Each flight key depends only on that artifact's inputs;
// publication and terminal readiness depend on the entire selection.
function startArtifacts(intent, vault, {
  artifacts, worker, sources, directChecks, stamp, version, revalidate, event, log,
}) {
  const { config, options, cropGen, deleteGen } = intent;
  const allSourcesMatch = () => sourcesMatch(vault, sources);
  // Allow benign note edits during decode. Re-read changed documents
  // outside both locks; compare only file identities inside the locks.
  function unchanged() {
    const next = stamp();
    if (next === version) return true;
    if (!revalidate() || stamp() !== next) return false;
    version = next;
    return true;
  }
  const artifactKey = a => keyOf(config, a.sourceDigest ?? worker.source, a, intent);
  const artifactRel = a => path.join("crops", a.name);
  function verifyAndPin(a) {
    const rel = artifactRel(a);
    const beforePng = safeManagedFileId(vault, rel), beforeSha = safeManagedFileId(vault, rel + ".sha256");
    if (!beforePng || !beforeSha) return null;
    if (!validCache(vault, vault.absPath(rel), a.width, a.height)) return null;
    const afterPng = safeManagedFileId(vault, rel), afterSha = safeManagedFileId(vault, rel + ".sha256");
    if (afterPng !== beforePng || afterSha !== beforeSha) return null;
    return { name: a.name, width: a.width, height: a.height, pngId: afterPng, shaId: afterSha };
  }
  let slotFull = new Set(artifacts.map(a => a.name)).size > vault.maxCrops;
  function finish(started) {
    const finished = performance.now();
    if (intent.settled || finished >= intent.deadline || !current(intent) ||
        !allSourcesMatch() || !unchanged()) return;
    intent.directChecks = directChecks;
    if (!artifacts.length) return;
    const unlockFailed = [...intent.jobs].some(job => job.unlockFailed);
    // Re-verify all planned artifacts on disk without re-hashing unchanged
    // verified files or touching mtime. Never pin an unverified artifact
    // without running validCache().
    const checks = [];
    let allOnDisk = intent.expectedKeys.size > 0 && intent.readyKeys.size === intent.expectedKeys.size;
    if (allOnDisk) {
      for (const a of artifacts) {
        const key = artifactKey(a);
        const entry = intent.verified.get(key) ?? verifyAndPin(a);
        if (!entry || !checkCachedEntry(vault, entry)) {
          allOnDisk = false;
          break;
        }
        checks.push(entry);
      }
    }
    const capacityFull = slotFull || [...intent.jobs].some(job => job.slotFull);
    const code = unlockFailed ? "LOCK_RECOVERY_REQUIRED"
      : !allOnDisk ? (capacityFull ? "CACHE_BUSY" : "RENDER_FAILED") : undefined;
    intent.outcome = code ? "cold" : "ready";
    intent.readyCheck = !code ? { root: vault.root, sources, cropGen, deleteGen, artifacts: checks } : undefined;
    if (intent.report.logged) return;
    intent.report.logged = true;
    recordOperation(vault, event, {
      started, finished, ok: !code, code, ...log, source: "prewarm",
      cached: code ? undefined : intent.generatedKeys.size === 0, defer: true,
    });
  }
  if (slotFull) return finish;
  const missing = new Map();
  for (const artifact of artifacts) {
    const key = artifactKey(artifact);
    intent.expectedKeys.add(key);
    const flight = flights.get(key);
    if (flight) subscribe(intent, flight);
    else {
      const pinned = verifyAndPin(artifact);
      if (pinned) {
        intent.readyKeys.add(key);
        intent.verified.set(key, pinned);
      } else missing.set(key, artifact);
    }
  }
  if (!missing.size) return finish;
  if (!vault.canPrewarm()) {
    slotFull = true;
    return finish;
  }
  const controller = new AbortController();
  const flight = {
    config, controller, subscribers: new Set(), keys: [...missing.keys()],
    joined: new Map(), computeJoined: new Set(), pendingUnlocks: [], slotFull: false,
  };
  activeFlights.add(flight);
  const job = { root: vault.root, ...worker, artifacts: [...missing.values()] };
  // Two different ROIs can share just one tile. Retain the decode, not
  // the publishing rights for every tile of the original subscription.
  const wanted = key => flight.computeJoined.has(key) ||
    [...flight.subscribers].some(s => s.expectedKeys.has(key) && performance.now() < s.deadline);
  const live = () => !controller.signal.aborted && current(intent);
  subscribe(intent, flight);
  for (const key of flight.keys) flights.set(key, flight);
  const scheduled = enqueuePrewarm(job, controller.signal, {
    beforeStart() {
      if (!live() || !vault.canPrewarm({ requireSlot: false }) ||
          !allSourcesMatch() || !unchanged()) return false;
      job.artifacts = job.artifacts.filter(a => {
        const key = artifactKey(a);
        if (wanted(key)) {
          const pinned = verifyAndPin(a);
          if (!pinned) return true;
          available(flight, key, true, pinned);
        }
        if (flights.get(key) === flight) flights.delete(key);
        settleJoined(flight, key);
        return false;
      });
      if (job.artifacts.length > 0 && !vault.canPrewarm()) {
        flight.slotFull = true;
        return false;
      }
      return job.artifacts.length > 0;
    },
    publish(artifact, png, digest) {
      const key = artifactKey(artifact);
      if (flights.get(key) === flight) flights.delete(key);
      try {
        if (!live() || !wanted(key) || !unchanged()) return;
        try {
          const outcome = tryPrewarmPublish(config, options, () => vault.publishCold(artifact, png, digest, () =>
            matchesGeneration(vault.root, intent) && stamp() === version && allSourcesMatch(), cropGen));
          trackUnlock(flight, outcome);
          if (outcome.published === true) {
            // Cryptographically verify & pin after publication (before === after
            // around validCache) so an unlocked external replacement between rename
            // and stat can never pin a corrupted file as trusted.
            const pinned = verifyAndPin(artifact);
            if (pinned) available(flight, key, false, pinned);
          } else {
            if (outcome.reason === "CACHE_BUSY") flight.slotFull = true;
            const pinned = verifyAndPin(artifact);
            if (pinned) available(flight, key, true, pinned); // foreground won the race
          }
        } catch (err) {
          trackUnlock(flight, err?.details);
        }
      } finally {
        // settleJoined() awaits any shared vault/config unlock barrier before
        // waking model waiters so synchronous Atomics.wait() cannot starve it.
        settleJoined(flight, key);
      }
    },
    nextIndex(fromIndex) {
      if (!live()) return -1;
      for (let i = fromIndex; i < job.artifacts.length; i++) {
        const key = artifactKey(job.artifacts[i]);
        if (!wanted(key)) {
          if (flights.get(key) === flight) flights.delete(key);
          continue;
        }
        if (!flight.computeJoined.size && !vault.canPrewarm()) {
          flight.slotFull = true;
          return -1;
        }
        return i;
      }
      return -1;
    },
  });
  flight.promote = scheduled.promote;
  flight.demote = scheduled.demote;
  // Neither preemption nor failure is retried. A joined model will perform
  // ordinary cache verification and foreground rendering on a miss.
  flight.promise = scheduled.promise.catch(() => {}).finally(async () => {
    try {
      if (flight.pendingUnlocks.length) await Promise.allSettled(flight.pendingUnlocks);
      const barrier = flightBarrier(flight);
      if (barrier) await barrier;
    } finally {
      forget(flight);
      activeFlights.delete(flight);
    }
  });
  return finish;
}

function request(binding, selection, key) {
  if (intents.size >= capacity) return;
  // Capture at acceptance, not inside the deferred start. A stale pane's
  // selection key stays stable: only an explicit attempt can rewarm it.
  let cropGen, deleteGen;
  try { ({ cropGen, deleteGen } = readGenerations(binding.config.root)); } catch { return; }
  const started = performance.now();
  const sha256s = new Set(selection.groupShas ?? [selection.sha256]);
  const intent = { ...binding, cropGen, deleteGen, sha256s, jobs: new Set(), deadline: started + ttl, key, report: {},
    expectedKeys: new Set(), readyKeys: new Set(), generatedKeys: new Set(), verified: new Map(), outcome: "cold" };
  intent.finished = new Promise(resolve => { intent.done = resolve; });
  intents.add(intent);
  intent.timer = setTimeout(() => release(intent), ttl).unref();
  // Even with result reporting, dispatch never blocks the control lane.
  intent.start = setImmediate(async () => {
    try {
      const finish = selection.groupShas ? startSheetPack(intent, selection.groupShas) : start(intent, selection);
      await Promise.all([...intent.jobs].map(job => job.promise));
      finish?.(started);
    } catch { /* best effort; no paths or errors on the control plane */ }
    finally { release(intent); }
  });
  return intent;
}

export function revokePrewarm(physicalVaultKey) {
  for (const waiter of waiters) {
    if (waiter.vault === physicalVaultKey) waiter.cancel();
  }
  releaseSelections(physicalVaultKey);
}

function releaseSelections(physicalVaultKey) {
  for (const intent of intents) {
    if (intent.config.physicalKey === physicalVaultKey) release(intent);
  }
}

// release() drops pane subscriptions but never cancels a joined model's
// compute lease. A delete must reject those foreground requests, not evict them.
export function cancelSpeculativeForSha(physicalVaultKey, sha256) {
  for (const intent of intents) {
    if (intent.config.physicalKey === physicalVaultKey && intent.sha256s.has(sha256)) release(intent);
  }
}

export function hasForegroundForSha(physicalVaultKey, sha256) {
  for (const job of foreground) {
    if (job.vault === physicalVaultKey && job.sha256s.has(sha256)) return true;
  }
  return false;
}

// Release only speculative subscriptions. Unlike a vault switch, clearing
// must resolve interested panes as cold and leave joined P0 requests alive.
cacheEvents.on("beforeCropClear", (physicalVaultKey, active) => {
  for (const job of foreground) {
    if (job.vault === physicalVaultKey) for (const name of job.names) active.add(name);
  }
  releaseSelections(physicalVaultKey);
});

function safeManagedFileId(vault, relPath, bytes) {
  try { return sourceFileIdentity(vault.absPath(relPath), bytes); } catch { return null; }
}

// Read-only re-check before reporting or reusing a "ready" outcome.
// Always traverses vault.absPath() (catching replaced crops/ junctions),
// uses pinned file identities to avoid re-hashing unchanged verified caches,
// and never touches mtime or triggers implicit re-rendering.
function checkCachedEntry(vault, entry) {
  const rel = path.join("crops", entry.name);
  const curPng = safeManagedFileId(vault, rel), curSha = safeManagedFileId(vault, rel + ".sha256");
  if (!curPng || !curSha) return false;
  if (curPng === entry.pngId && curSha === entry.shaId) return true;
  if (!validCache(vault, vault.absPath(rel), entry.width, entry.height)) return false;
  const afterPng = safeManagedFileId(vault, rel), afterSha = safeManagedFileId(vault, rel + ".sha256");
  if (afterPng !== curPng || afterSha !== curSha) return false;
  entry.pngId = afterPng;
  entry.shaId = afterSha;
  return true;
}

function stillReady(check) {
  if (!check) return false;
  try {
    const vault = new IrisVault(check.root, { lockTimeoutMs: 0 });
    vault.assertNoDeletePending();
    if (!matchesGeneration(vault.root, check)) return false;
    if (!sourcesMatch(vault, check.sources)) return false;
    return check.artifacts.every(entry => checkCachedEntry(vault, entry));
  } catch { return false; }
}

function stillClassified(outcome, check) {
  if (!check) return false;
  try {
    const vault = new IrisVault(check.root, { lockTimeoutMs: 0 });
    vault.assertNoDeletePending();
    return readGenerations(vault.root).deleteGen === check.deleteGen &&
      (outcome === "skip" || safeManagedFileId(vault, check.file, check.bytes) === check.source);
  } catch { return false; }
}

// One listener per live selection (installed in replace), not one Promise
// chain per revision. A signal abandons the reply, not the subscription.
function waitForPane(pane, vault, order, signal) {
  if (signal?.aborted || waiters.size >= 2) return;
  return new Promise(resolve => {
    function settle(result) {
      if (!waiters.delete(waiter)) return;
      signal?.removeEventListener("abort", waiter.cancel);
      pane.waiter = undefined;
      resolve(result);
    }
    const waiter = {
      vault, cancel: () => settle(),
      check() {
        for (const slot of pane.active.values()) if (slot.intent) return;
        // Packed members share one all-sources/all-outputs pin. Check it
        // once per reply; fallback standalone members have independent pins.
        const checked = new Map();
        const states = order.map(({ key, memberIndex }) => {
          const slot = pane.active.get(key);
          if (!slot) return "cold";
          const outcome = slot.memberOutcomes[memberIndex], check = slot.memberChecks[memberIndex];
          if (outcome === "cold") return outcome;
          if (!checked.has(check)) {
            checked.set(check, outcome === "ready" ? stillReady(check) : stillClassified(outcome, check));
          }
          if (checked.get(check)) return outcome;
          slot.memberOutcomes[memberIndex] = "cold";
          slot.memberChecks[memberIndex] = undefined;
          return "cold";
        });
        settle({ accepted: true, revision: pane.revision, states });
      },
    };
    pane.waiter = waiter;
    waiters.add(waiter);
    signal?.addEventListener("abort", waiter.cancel, { once: true });
    waiter.check();
  });
}

const regionKey = r => r && [r.x, r.y, r.w, r.h];

function queueGroups({ config, options }, canonical) {
  if (canonical.length < 2) return [];
  try {
    const vault = new IrisVault(config.root, { ...options, lockTimeoutMs: 0 });
    if (vault.physicalKey !== config.physicalKey) return [];
    const { items } = appIndex(vault);
    return planQueuePacking(canonical.map(({ sha256, region }) => {
      const row = items[sha256];
      return {
        sha256, region, width: row?.width, height: row?.height,
        pixelOpsSupported: Boolean(row && !needsImageProbe(row) && pixelOpsSupported(row)),
      };
    })).byIndex;
  } catch { return []; } // Missing or stale projections cannot authorize grouping.
}

function paneSelections(binding, items) {
  const selected = new Map(), canonical = [], seen = new Map();
  const inputIndices = items.map(({ sha256, region, attempt = 0 }) => {
    sha256 = sha256.toLowerCase();
    const key = JSON.stringify([sha256, regionKey(region)]);
    if (!seen.has(key)) {
      seen.set(key, canonical.length);
      canonical.push({ sha256, region, attempt });
    }
    const index = seen.get(key);
    canonical[index].attempt = Math.max(canonical[index].attempt, attempt);
    return index;
  });
  const warm = enabled(), positions = [];
  const byIndex = warm ? queueGroups(binding, canonical) : [];
  const identity = [binding.config.physicalKey, ...generation(binding.config)];
  for (const [i, item] of canonical.entries()) {
    if (byIndex[i]?.memberIndex) continue;
    const group = byIndex[i]?.group;
    const indices = group?.indices ?? [i];
    let selection, key;
    if (group?.kind === "sheet") {
      const groupShas = indices.map(j => canonical[j].sha256);
      selection = { groupShas };
      key = JSON.stringify([...identity, "sheet-pack", groupShas]);
    } else if (group?.kind === "crop") {
      const boxes = indices.map(j => canonical[j].region);
      selection = { sha256: item.sha256, boxes };
      key = JSON.stringify([...identity, "crop-pack", item.sha256, boxes.map(regionKey)]);
    } else {
      selection = item;
      key = JSON.stringify([...identity, "single", item.sha256, regionKey(item.region)]);
    }
    const attempt = group ? indices.map(j => canonical[j].attempt).join(",") : item.attempt;
    if (warm) selected.set(key, { selection, attempt, size: indices.length });
    indices.forEach((index, memberIndex) => { positions[index] = { key, memberIndex }; });
  }
  return { selected, order: inputIndices.map(i => positions[i]) };
}

export class PrewarmSession {
  #panes = new Map();
  #closed = false;

  replace(binding, { paneId, revision, items, waitForResult }, signal) {
    if (this.#closed || items.length > 8) return;
    paneId = paneId.toLowerCase();
    const previous = this.#panes.get(paneId);
    // Bound revision tombstones as well as live work. Don't evict one
    // and then allow a stale snapshot to resurrect that pane.
    if (!previous && this.#panes.size >= 1024) return;
    if (previous && previous.revision >= revision) return; // stale delivery
    previous?.waiter?.cancel();
    const { selected, order } = paneSelections(binding, items);
    const active = new Map();
    for (const [key, slot] of previous?.active ?? []) {
      if (!selected.has(key) && slot.intent) release(slot.intent);
    }
    for (const [key, { selection, attempt, size }] of selected) {
      const prior = previous?.active.get(key);
      // Attempt is a completed-selection retry token, never an artifact key.
      if (prior && (prior.intent || prior.attempt === attempt)) {
        prior.attempt = attempt;
        active.set(key, prior);
        continue;
      }
      const intent = request(binding, selection, key);
      const slot = { attempt, intent, memberOutcomes: Array(size).fill("cold"), memberChecks: Array(size) };
      active.set(key, slot);
      intent?.finished.then(outcome => {
        // Retain only the terminal enum, tiny read-only check descriptor and retry token.
        const check = outcome === "ready" ? intent.readyCheck : outcome === "direct" ? intent.directCheck :
          outcome === "skip" ? { root: intent.config.root, deleteGen: intent.deleteGen } : undefined;
        slot.memberOutcomes.fill(outcome);
        slot.memberChecks.fill(check);
        intent.directChecks?.forEach((pin, i) => {
          slot.memberOutcomes[i] = "direct";
          slot.memberChecks[i] = pin;
        });
        slot.intent = undefined;
        this.#panes.get(paneId)?.waiter?.check();
      });
    }
    const pane = { revision, active };
    this.#panes.set(paneId, pane);
    if (waitForResult === true && items.length) return waitForPane(pane, binding.config.physicalKey, order, signal);
  }

  async whenIdle() {
    for (;;) {
      const tasks = [
        ...[...this.#panes.values()].flatMap(pane =>
          [...pane.active.values()].filter(slot => slot.intent).map(slot => slot.intent.finished)),
        ...[...activeFlights].map(flight => flight.promise),
        ...[...activeUnlocks],
      ];
      if (!tasks.length) return;
      await Promise.allSettled(tasks);
    }
  }

  close() {
    this.#closed = true;
    for (const { active, waiter } of this.#panes.values()) {
      waiter?.cancel();
      for (const { intent } of active.values()) if (intent) release(intent);
    }
    this.#panes.clear();
  }
}

// A modern model call only becomes async on an exact artifact hit. Explicit
// roots never resolve the user's default: match the already bound generation.
export function joinPrewarm(vault, config, item, artifacts) {
  if (!flights.size || !artifacts.length || !enabled()) return;
  try {
    const source = sourceFileIdentity(vault.absPath(item.blobRelPath), item.bytes);
    return joinTargets(vault, config, {
      generation: readGenerations(vault.root), allShas: [item.sha256],
      allManagedNames: artifacts.map(a => a.name).filter(Boolean), artifacts,
    }, source);
  } catch { return; }
}

export function joinSheetPrewarm(vault, config, targets) {
  if (!flights.size || !targets.artifacts.length || !enabled()) return;
  return joinTargets(vault, config, targets);
}

function joinTargets(vault, config, { generation: gen, allShas, allManagedNames, artifacts }, source) {
  const matches = new Map();
  try {
    const candidates = config ? [config] : new Set([...flights.values()].map(f => f.config));
    for (const bound of candidates) {
      if (bound.physicalKey !== vault.physicalKey) continue;
      for (const artifact of artifacts) {
        const key = keyOf(bound, source ?? artifact.sourceDigest, artifact, gen);
        const flight = flights.get(key);
        if (!flight || (!config && readVaultEpoch(bound.configPath).epoch !== bound.vaultEpoch)) continue;
        if (!matches.has(flight)) matches.set(flight, []);
        matches.get(flight).push(key);
      }
    }
  } catch { return; }
  if (!matches.size) return;
  const pending = [];
  for (const [flight, keys] of matches) {
    for (const key of keys) {
      if (!flight.joined.has(key)) {
        const ready = {};
        ready.promise = new Promise(resolve => { ready.resolve = resolve; });
        flight.joined.set(key, ready);
      }
      flight.computeJoined.add(key);
      pending.push(flight.joined.get(key).promise);
    }
    flight.promote();
  }
  // Protect all sources and cached siblings until the whole request resumes.
  const job = { vault: vault.physicalKey, sha256s: new Set(allShas), names: allManagedNames };
  foreground.add(job);
  return Promise.all(pending).finally(() => foreground.delete(job));
}
