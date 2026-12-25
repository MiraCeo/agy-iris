import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { appIndex } from "./app-catalog.mjs";
import { nativePreviewEligible, needsImageProbe, pixelOpsSupported } from "./headers.mjs";
import { planAppScale, saveCacheBytes, validCache } from "./imaging.mjs";
import { checkNode } from "./shared.mjs";

export { nativePreviewEligible };

const MAX_CHUNK = 512 * 1024;
const THUMB = /^[a-f0-9]{64}_th_t1_m320\.png$/;
const flights = new Map();

function failure(code) {
  return Object.assign(new Error(code), { code });
}

// A single process-wide cold lane. Queue metadata only, not blobs, and keep
// the worker referenced until the last outstanding response has arrived.
const queue = [];
let worker, idleTimer, retiring = false;

function retire() {
  // Don't create the next worker until this one really exits. New arrivals
  // during terminate() stay queued, and are not failures of the old worker.
  retiring = true;
  void worker.terminate();
}

function startWorker() {
  const thread = new Worker(new URL("./image-worker.mjs", import.meta.url), { execArgv: [] });
  thread.once("error", () => { /* exit follows; settle exactly once there */ });
  thread.once("exit", () => {
    clearTimeout(idleTimer);
    worker = undefined;
    if (!retiring) queue.shift()?.reject(failure("RENDER_FAILED"));
    retiring = false;
    if (queue.length) dispatch();
  });
  thread.on("message", ({ chunk, totalBytes, header, error }) => {
    const pending = queue.shift();
    if (error) pending.reject(failure(error));
    else if (header) pending.resolve(header);
    else pending.resolve({ chunk: Buffer.from(chunk.buffer), totalBytes });
    if (queue.length) return dispatch();
    thread.unref();
    idleTimer = setTimeout(() => {
      if (!queue.length && worker === thread && !retiring) retire();
    }, 30_000).unref();
  });
  return thread;
}

function dispatch() {
  clearTimeout(idleTimer);
  try {
    worker ??= startWorker();
    worker.ref();
    if (retiring) return;
    queue[0].sent = true;
    worker.postMessage(queue[0].job);
  } catch {
    queue.shift().reject(failure("RENDER_FAILED"));
    if (worker) retire();
    else if (queue.length) dispatch();
  }
}

async function enqueue(job, signal) {
  signal?.throwIfAborted();
  if (queue.length >= 100) throw failure("IMAGE_BUSY");
  let cancel;
  try {
    return await new Promise((resolve, reject) => {
      const entry = { job, resolve, reject, sent: false };
      cancel = () => {
        // A running job still owns the next worker message. Leave its slot
        // in place, but discard the reply instead of resolving another job.
        const index = queue.indexOf(entry);
        if (index >= 0 && !entry.sent) queue.splice(index, 1);
        reject(signal.reason);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      queue.push(entry);
      if (queue.length === 1) dispatch();
    });
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

function coalesce(key, signal, start) {
  signal?.throwIfAborted();
  let flight = flights.get(key);
  if (!flight) {
    flight = { controller: new AbortController(), consumers: 0 };
    flight.promise = start(flight.controller.signal).finally(() => {
      if (flights.get(key) === flight) flights.delete(key);
    });
    flights.set(key, flight);
  }
  flight.consumers++;
  if (!signal) return flight.promise;
  return new Promise((resolve, reject) => {
    const cancel = () => {
      if (--flight.consumers === 0 && flights.get(key) === flight) {
        flights.delete(key);
        flight.controller.abort();
      }
      reject(signal.reason);
    };
    signal.addEventListener("abort", cancel, { once: true });
    flight.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

// Older v1 projections omit some decoder fields. A probe hashes the complete
// blob, so use the same bounded worker lane as rendering. Never clone notes,
// source metadata or unbounded title/tag arrays into the worker queue.
export async function probeAppImage(vault, item, signal) {
  signal?.throwIfAborted();
  const { sha256, blobRelPath, format, mimeType, width, height, bytes, bitDepth, exifOrientation,
    interlace, supportedJPEG, estimatedDecoderBytes } = item;
  const expected = { sha256, blobRelPath, format, mimeType, width, height, bytes, bitDepth, exifOrientation,
    interlace, supportedJPEG, estimatedDecoderBytes };
  const file = vault.absPath(blobRelPath);
  const key = JSON.stringify(["probe", vault.physicalKey, vault.vaultEpoch, expected]);
  return coalesce(key, signal, shared => enqueue({ root: vault.root, file, expected, probe: true }, shared));
}

function budget(value, fallback) {
  const n = Number(value);
  return value?.trim() && Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

function pruneThumbs(dir, newest) {
  const count = budget(process.env.AGY_IRIS_MAX_THUMBS, 500);
  const bytes = budget(process.env.AGY_IRIS_MAX_THUMB_BYTES, 134217728);
  const entries = [];
  let total = 0;
  const names = new Set(fs.readdirSync(dir));
  for (const name of names) {
    const file = path.join(dir, name);
    if (name.endsWith(".sha256") && THUMB.test(name.slice(0, -7))) {
      if (!names.has(name.slice(0, -7)) && checkNode(file)) fs.unlinkSync(file);
      continue;
    }
    if (!THUMB.test(name)) continue;
    const stat = checkNode(file);
    const sidecar = checkNode(file + ".sha256");
    const size = stat.size + (sidecar?.size ?? 0);
    if (size > bytes || !sidecar) {
      fs.unlinkSync(file);
      if (sidecar) fs.unlinkSync(file + ".sha256");
      continue;
    }
    total += size;
    entries.push({ file, size, sidecar, time: file === newest ? Infinity : stat.mtimeMs });
  }
  entries.sort((a, b) => a.time - b.time);
  for (let i = 0; entries.length - i > count || total > bytes; i++) {
    const { file, size, sidecar } = entries[i];
    fs.unlinkSync(file);
    if (sidecar) fs.unlinkSync(file + ".sha256");
    total -= size;
  }
}

// Only the lookup/touch and publish/prune transactions use this lock. A
// busy cache can be bypassed; no lock is held across a worker round trip.
async function withThumbLock(vault, signal, fn) {
  signal.throwIfAborted();
  const dir = vault.directory(vault.thumbsDir, true);
  const lock = vault.directory(path.join(dir, ".cache.lock"));
  for (let i = 0; i < 10; i++) {
    try {
      fs.mkdirSync(lock);
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      vault.directory(lock);
      await delay(5, undefined, { signal });
      signal.throwIfAborted();
      continue;
    }
    try {
      return fn(dir);
    } finally {
      fs.rmdirSync(vault.directory(lock));
    }
  }
}

async function thumbnail(vault, job, signal) {
  const file = path.join(vault.thumbsDir, job.expected.sha256 + "_th_t1_m320.png");
  const hit = await withThumbLock(vault, signal, dir => {
    const { width, height } = job.plan.renderedSize;
    const stat = checkNode(vault.absPath(file));
    if (!stat || stat.size > MAX_CHUNK) return;
    const png = Buffer.allocUnsafe(stat.size);
    if (!validCache(vault, file, width, height, png)) return;
    if (stat.nlink !== 1) throw failure("UNSAFE_CACHE");
    const now = (performance.timeOrigin + performance.now()) / 1000;
    fs.utimesSync(file, now, now);
    pruneThumbs(dir, file);
    return png;
  });
  if (hit) {
    // The thumbnail's sidecar proves nothing about the CAS original. Verify
    // its stream outside the cache lock, without materializing a second image.
    await original(job.file, job.expected, 0, 0, signal);
    return hit;
  }
  const { chunk, totalBytes } = await enqueue({ ...job, offset: 0, maxBytes: MAX_CHUNK }, signal);
  if (chunk.length !== totalBytes) throw failure("RENDER_FAILED");
  await withThumbLock(vault, signal, dir => {
    saveCacheBytes(vault, file, chunk);
    pruneThumbs(dir, file);
  });
  return chunk;
}

// Hash the very stream used for this chunk, with bounded scratch space even
// for originals that exceed the decoder's size budget.
async function original(file, { bytes, sha256 }, offset, maxBytes, signal) {
  if (offset > bytes) throw failure("INVALID_PARAMS");
  const chunk = Buffer.allocUnsafe(Math.min(maxBytes, bytes - offset));
  const hash = createHash("sha256");
  let pos = 0;
  for await (const buf of fs.createReadStream(file, { signal })) {
    if (pos + buf.length > bytes) throw failure("IMAGE_CORRUPT");
    hash.update(buf);
    if (pos < offset + chunk.length && pos + buf.length > offset) {
      buf.copy(chunk, Math.max(0, pos - offset), Math.max(0, offset - pos));
    }
    pos += buf.length;
  }
  if (pos !== bytes || hash.digest("hex") !== sha256) throw failure("IMAGE_CORRUPT");
  return { chunk, totalBytes: bytes };
}

function planImage(item, tier, region) {
  if (tier === "region") {
    const { x, y, w, h } = region ?? {};
    if (![x, y, w, h].every(Number.isSafeInteger) || x < 0 || y < 0 || w < 1 || h < 1 ||
        w > 1800 || h > 1800 || x + w > item.width || y + h > item.height) throw failure("INVALID_PARAMS");
    return { region: { x, y, w, h }, scale: { p: 1, q: 1 }, renderedSize: { width: w, height: h } };
  }
  if (region !== undefined) throw failure("INVALID_PARAMS");
  return planAppScale(item, tier === "thumb" ? 320 : tier === "preview" ? 2000 : Infinity);
}

export async function getAppImage(vault, { sha256, tier, region, offset = 0, maxBytes = MAX_CHUNK }, signal) {
  signal?.throwIfAborted();
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) ||
      !["thumb", "preview", "original", "region"].includes(tier) ||
      !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1 || maxBytes > MAX_CHUNK) throw failure("INVALID_PARAMS");
  let item = appIndex(vault).items[sha256];
  if (!item) throw failure("IMAGE_NOT_FOUND");
  const file = vault.absPath(item.blobRelPath);
  const stat = checkNode(file);
  if (!stat || stat.size !== item.bytes) throw failure("IMAGE_CORRUPT");
  if (needsImageProbe(item)) item = { ...item, ...await probeAppImage(vault, item, signal) };
  signal?.throwIfAborted();
  const plan = planImage(item, tier, region);
  let chunk, totalBytes;
  if (tier === "original") {
    ({ chunk, totalBytes } = await original(file, item, offset, maxBytes, signal));
  } else {
    if (!pixelOpsSupported(item)) {
      // A legacy projection may only have learned about Adam7 in the worker.
      // Return the verified eligibility with the refusal; never rewrite the index.
      const { format, mimeType, width, height, bytes, exifOrientation } = item;
      throw Object.assign(failure("IMAGE_UNSUPPORTED"), { details: {
        sha256, format, mimeType, width, height, bytes, exifOrientation,
        pixelOpsSupported: false, browserPreviewEligible: nativePreviewEligible(item),
      } });
    }
    const { width, height, format, bytes } = item;
    const expected = { sha256, width, height, format, bytes };
    const job = { root: vault.root, vaultEpoch: vault.vaultEpoch, file, expected, plan, tier, offset, maxBytes };
    if (tier === "thumb") {
      const key = JSON.stringify([tier, vault.physicalKey, vault.vaultEpoch, expected, stat.ino, stat.mtimeMs, stat.ctimeMs]);
      const png = await coalesce(key, signal, shared => thumbnail(vault, job, shared));
      if (offset > png.length) throw failure("INVALID_PARAMS");
      chunk = png.subarray(offset, offset + maxBytes);
      totalBytes = png.length;
    } else {
      ({ chunk, totalBytes } = await enqueue(job, signal));
    }
  }
  signal?.throwIfAborted();
  const nextOffset = offset + chunk.length;
  return {
    sha256, tier, mimeType: tier === "original" ? item.mimeType : "image/png",
    ...plan, exifOrientation: item.exifOrientation, totalBytes, bytes: chunk.length,
    offset, nextOffset, eof: nextOffset === totalBytes, base64: chunk.toString("base64"),
  };
}
