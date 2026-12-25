// Layer A: replaceable pane subscriptions, never model context or consumption.
// Only metadata is queued. All sessions share the same bounded image lane.
import path from "node:path";
import { appIndex, matchesAppHeader } from "./app-catalog.mjs";
import { enqueuePrewarm } from "./app-images.mjs";
import { readVaultEpoch, tryPrewarmPublish } from "./config.mjs";
import { pixelOpsSupported } from "./headers.mjs";
import { planCropArtifacts, planOverviewArtifact, validCache } from "./imaging.mjs";
import { checkNode, physicalKey, sourceFileIdentity } from "./shared.mjs";
import { IrisVault } from "./vault.mjs";

const intents = new Set(), flights = new Map(), activeFlights = new Set();
const activeUnlocks = new Set(), unlockBarriers = new Map();
const lockDiagnostics = [];
const ttl = 60_000, capacity = 16;
const enabled = () => process.env.AGY_IRIS_PREWARM !== "0";
const generation = config => [physicalKey(config.configPath), config.vaultEpoch, config.overridden];
const keyOf = (config, source, { name, width, height }) =>
  JSON.stringify([config.physicalKey, ...generation(config), name, width, height, source]);

function recordLockDiagnostic(lockPath, err) {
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
      if (res && res.released === false) recordLockDiagnostic(lockPath, res.error);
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
    recordLockDiagnostic(details.lockPath ?? "vault.lock", {
      code: details.vaultLockCode ?? details.lockErrorCode,
      message: details.vaultLockError ?? details.lockError,
    });
  }
  if (details.configPendingUnlock) {
    watch(details.configPendingUnlock, details.configLockPath ?? "config.json.lock", [physicalKey(flight.config.configPath)]);
  } else if (details.configLockReleased === false) {
    recordLockDiagnostic(details.configLockPath ?? "config.json.lock", {
      code: details.configLockCode,
      message: details.configLockError,
    });
  }
  if (details.lockReleased === false && details.vaultLockReleased !== false && details.configLockReleased !== false &&
      !details.pendingUnlock && !details.configPendingUnlock) {
    recordLockDiagnostic(
      details.configLockPath ?? details.lockPath ?? "lock",
      { code: details.configLockCode ?? details.lockErrorCode, message: details.configLockError ?? details.lockError },
    );
  }
  return unlocks;
}

function current({ state, config, options }) {
  return enabled() && !state.retired &&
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
  intent.done();
}

function subscribe(intent, flight, keys) {
  for (const key of keys) intent.keys.add(key);
  flight.subscribers.add(intent);
  intent.jobs.add(flight);
}

function eligible(vault, { sha256, region }) {
  // Never call resolveRef/loadIndex: neither path ingestion nor pending
  // recovery belongs in background work. A stale projection is a miss.
  const row = appIndex(vault).items[sha256];
  if (!row || !pixelOpsSupported(row)) return;
  // Match the App catalog's background note budget. Never synchronously
  // materialize an unbounded authoritative document for a speculative hit.
  const noteStat = checkNode(vault.absPath(row.noteRelPath));
  if (!noteStat || noteStat.nlink !== 1 || noteStat.size > 4 * 1024 * 1024) return;
  const note = vault.loadNoteDoc(sha256, { forApp: true });
  if (!matchesAppHeader(note, row)) return;
  if (!region) {
    const info = vault.buildInspectResult(row);
    if (info.fitsReadFileSize || info.fitsLosslessReadFile || info.noteStatus === "verified-1:1" ||
        note.observations.some(o => o.level === "verified-1:1")) return;
  }
  return row;
}

function plan(vault, selection) {
  const { sha256, region } = selection;
  const row = eligible(vault, selection);
  if (!row) return;
  const artifacts = region
    ? planCropArtifacts(row, { boxes: [region], autoTile: true, maxTileSide: 1800, overlap: 60 }, vault.maxCrops)
    : [planOverviewArtifact(row, { layout: "auto", mode: "auto", ruler: true }, vault.maxCrops)];
  const { format, width, height, bytes } = row;
  return { artifacts, file: vault.absPath(row.blobRelPath), expected: { sha256, format, width, height, bytes } };
}

function start(intent, selection) {
  const { config, options } = intent;
  if (!current(intent)) return;
  const vault = new IrisVault(config.root, { lockTimeoutMs: 0 });
  if (vault.physicalKey !== config.physicalKey || !vault.canPrewarm()) return;
  // A matching inspect can legitimately edit the note during decode.
  // Revalidate changed documents outside both locks; inside, compare
  // only file identities so a late change cannot slip past the check.
  const stamp = () => [sourceFileIdentity(vault.absPath("index.json")),
    sourceFileIdentity(vault.absPath(vault.noteRelPath(selection.sha256)))].join("/");
  let version = stamp();
  const planned = plan(vault, selection);
  if (!planned) return;
  const { expected, file } = planned;
  function unchanged() {
    const next = stamp();
    if (next === version) return true;
    const row = eligible(vault, selection);
    if (!row || Object.keys(expected).some(key => expected[key] !== row[key]) || stamp() !== next) return false;
    version = next;
    return true;
  }
  const source = sourceFileIdentity(file, expected.bytes);
  const missing = new Map();
  for (const artifact of planned.artifacts) {
    const key = keyOf(config, source, artifact);
    const flight = flights.get(key);
    if (flight) subscribe(intent, flight, [key]);
    else if (!validCache(vault, path.join(vault.cropsDir, artifact.name), artifact.width, artifact.height)) {
      missing.set(key, artifact);
    }
  }
  if (!missing.size) return;
  const controller = new AbortController();
  const flight = {
    config, controller, subscribers: new Set(), keys: [...missing.keys()],
    joined: new Map(), computeJoined: new Set(), pendingUnlocks: [],
  };
  activeFlights.add(flight);
  const job = { root: vault.root, file, expected, source, artifacts: [...missing.values()] };
  // Two different ROIs can share just one tile. Retain the decode, not
  // the publishing rights for every tile of the original subscription.
  const wanted = key => flight.computeJoined.has(key) ||
    [...flight.subscribers].some(s => s.keys.has(key) && performance.now() < s.deadline);
  const live = () => !controller.signal.aborted && current(intent);
  subscribe(intent, flight, flight.keys);
  for (const key of flight.keys) flights.set(key, flight);
  const scheduled = enqueuePrewarm(job, controller.signal, {
    beforeStart() {
      if (!live() || !vault.canPrewarm() || sourceFileIdentity(vault.absPath(file)) !== source || !unchanged()) return false;
      job.artifacts = job.artifacts.filter(a => {
        const key = keyOf(config, source, a);
        if (wanted(key) && !validCache(vault, path.join(vault.cropsDir, a.name), a.width, a.height)) return true;
        if (flights.get(key) === flight) flights.delete(key);
        settleJoined(flight, key);
        return false;
      });
      return job.artifacts.length > 0;
    },
    publish(artifact, png, digest) {
      const key = keyOf(config, source, artifact);
      if (flights.get(key) === flight) flights.delete(key);
      try {
        if (!live() || !wanted(key) || !unchanged()) return;
        try {
          const outcome = tryPrewarmPublish(config, options, () => vault.publishCold(artifact, png, digest, () =>
            stamp() === version && sourceFileIdentity(vault.absPath(file)) === source));
          trackUnlock(flight, outcome);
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
        const key = keyOf(config, source, job.artifacts[i]);
        if (!wanted(key)) {
          if (flights.get(key) === flight) flights.delete(key);
          continue;
        }
        if (!flight.computeJoined.size && !vault.canPrewarm()) return -1;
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
}

function request(binding, selection) {
  if (intents.size >= capacity) return;
  const intent = { ...binding, jobs: new Set(), keys: new Set(), deadline: performance.now() + ttl };
  intent.finished = new Promise(resolve => { intent.done = resolve; });
  intents.add(intent);
  intent.timer = setTimeout(() => release(intent), ttl).unref();
  // The ACK precedes catalog access, validation and all worker activity.
  intent.start = setImmediate(async () => {
    try {
      start(intent, selection);
      await Promise.all([...intent.jobs].map(job => job.promise));
    } catch { /* best effort; no paths or errors on the control plane */ }
    finally { release(intent); }
  });
  return intent;
}

export function revokePrewarm(physicalVaultKey) {
  for (const intent of intents) {
    if (intent.config.physicalKey === physicalVaultKey) release(intent);
  }
}

export class PrewarmSession {
  #panes = new Map();
  #closed = false;

  replace(binding, { paneId, revision, items }) {
    if (this.#closed || items.length > 8) return;
    paneId = paneId.toLowerCase();
    const previous = this.#panes.get(paneId);
    // Bound revision tombstones as well as live work. Don't evict one
    // and then allow a stale snapshot to resurrect that pane.
    if (!previous && this.#panes.size >= 1024) return;
    if (previous && previous.revision >= revision) return; // stale delivery
    const selected = new Map();
    if (enabled()) {
      for (const item of items) {
        const { sha256, region: r } = item;
        selected.set(JSON.stringify([binding.config.physicalKey, ...generation(binding.config),
          sha256, r && [r.x, r.y, r.w, r.h]]), item);
      }
    }
    const active = new Map();
    for (const [key, intent] of previous?.active ?? []) {
      if (selected.has(key)) active.set(key, intent);
      else if (intent) release(intent);
    }
    for (const [key, item] of selected) {
      if (active.has(key)) continue;
      const intent = request(binding, item);
      active.set(key, intent);
      // Keep only the key for completed items, not the vault or the job.
      intent?.finished.then(() => {
        const pane = this.#panes.get(paneId);
        if (pane?.active.get(key) === intent) pane.active.set(key, undefined);
      });
    }
    this.#panes.set(paneId, { revision, active });
  }

  async whenIdle() {
    for (;;) {
      const tasks = [
        ...[...this.#panes.values()].flatMap(pane =>
          [...pane.active.values()].filter(intent => intent && !intent.settled).map(intent => intent.finished)),
        ...[...activeFlights].map(flight => flight.promise),
        ...[...activeUnlocks],
      ];
      if (!tasks.length) return;
      await Promise.allSettled(tasks);
    }
  }

  close() {
    this.#closed = true;
    for (const { active } of this.#panes.values()) {
      for (const intent of active.values()) if (intent) release(intent);
    }
    this.#panes.clear();
  }
}

// A modern model call only becomes async on an exact artifact hit. Explicit
// roots never resolve the user's default: match the already bound generation.
export function joinPrewarm(vault, config, item, artifacts) {
  if (!flights.size || !artifacts.length || !enabled()) return;
  const matches = new Map();
  try {
    const source = sourceFileIdentity(vault.absPath(item.blobRelPath), item.bytes);
    const candidates = config ? [config] : new Set([...flights.values()].map(f => f.config));
    for (const bound of candidates) {
      if (bound.physicalKey !== vault.physicalKey) continue;
      for (const artifact of artifacts) {
        const key = keyOf(bound, source, artifact);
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
  return Promise.all(pending);
}
