import { key, t } from "./i18n.mjs";

export const canRename = meta => meta?.["agy-iris/governance"]?.aliases === 1;
export const isCommit = (name, args) => name === "manage" &&
  (args.action === "confirmDelete" || args.action === "patchMetadata");

// Keep four slots for the entire view, not four per component. Never start
// another chunk of an obsolete read, including jobs waiting in this queue.
export function createCaller(app) {
  let active = 0, sampling = 0, latestOpen = 0, openError, warming = false, activeWarmWait;
  // Every host notification is a separate identity sample. Admit those
  // first, preserving FIFO order within each class and the same four slots.
  const priority = new Set(), normal = new Set(), control = new Set();
  function pump() {
    while (active < 4 && (priority.size || normal.size || control.size)) {
      const waiting = priority.size ? priority : normal.size ? normal : control;
      // Apply all pending identity/capability observations first. The
      // control slot is replaceable, not a fifth concurrent tools/call.
      if (waiting === control && (warming || sampling)) return;
      const job = waiting.values().next().value;
      const { name, args, signal, resolve, reject } = job;
      // A cursor may already have passed the explorer's preflight when a
      // new open overtakes it. Keep its FIFO position until all samples
      // have been applied. Waiting consumes no slot and never blocks open.
      // A pending open may also revoke the editor's capability or replace the
      // entire vault. Apply the observation before admitting a queued save.
      const continuation = (name === "list" && args.snapshotId) || name === "manage";
      if (continuation && sampling) return;
      waiting.delete(job);
      signal?.removeEventListener("abort", job.cancelQueued);
      if (signal?.aborted) { reject(signal.reason); continue; }
      if (continuation && openError) { reject(openError); continue; }
      active++;
      const warmWait = name === "prewarm" && args.waitForResult === true ? new AbortController() : null;
      // The editor can cancel a queued write, not a dispatched commit.
      const callSignal = isCommit(name, args) ? undefined : warmWait ? warmWait.signal : signal;
      const forwardAbort = warmWait ? () => warmWait.abort(signal.reason) : null;
      if (warmWait) {
        activeWarmWait = warmWait;
        signal?.addEventListener("abort", forwardAbort, { once: true });
      }
      if (name === "prewarm") warming = true;
      if (name === "open") {
        job.sequence = ++latestOpen;
        sampling++;
      }
      const run = async () => {
        const result = await app.callServerTool({ name: "iris_app_" + name, arguments: args }, {
          signal: callSignal, ...(name === "health" && args.mode === "verify" && { timeout: 600000 }),
          // Let the server's 60 s intent deadline settle first. Replacement
          // still releases this slot immediately via the request signal.
          ...(name === "prewarm" && args.waitForResult && { timeout: 65000 }),
        });
        callSignal?.throwIfAborted();
        const body = result.structuredContent;
        if (result.isError || !body?.ok) {
          const code = body?.error?.code || "APP_OPERATION_FAILED";
          throw Object.assign(new Error(code), { code, details: body?.error });
        }
        if (name === "open") job.meta = result._meta;
        if (name === "consumption") return {
          ...body.data,
          conversationId: result._meta?.["antigravity.google/conversation_id"] ?? null,
          vaultKey: result._meta?.["agy-iris/vault"] ?? null,
        };
        return body.data;
      };
      // SDK cancellation is propagated to the transport. Also free our
      // own slot if a host ignores cancellation and replies much later.
      let done = false;
      const abort = () => settle(reject, callSignal.reason);
      function settle(callback, value) {
        if (done) return;
        done = true;
        callSignal?.removeEventListener("abort", abort);
        if (forwardAbort) signal?.removeEventListener("abort", forwardAbort);
        if (warmWait && activeWarmWait === warmWait) activeWarmWait = undefined;
        if (name === "prewarm") warming = false;
        if (name === "open") {
          // Apply the observation before releasing the slot. A .then on
          // the caller's promise would run *after* the next pump.
          try { job.observe?.(callback === resolve ? value : undefined, job.queued, job.meta); }
          catch (error) { callback = reject; value = error; }
          sampling--;
          if (latestOpen === job.sequence) openError = callback === reject ? value : null;
        }
        active--;
        callback(value);
        // Allow the SDK to post notifications/cancelled before admitting
        // a replacement request to the view's four-call window.
        if (callSignal?.aborted) queueMicrotask(pump);
        else pump();
      }
      callSignal?.addEventListener("abort", abort, { once: true });
      run().then(data => settle(resolve, data), err => settle(reject, err));
    }
  }
  return (name, args = {}, signal, observe) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const waiting = name === "open" ? priority : name === "prewarm" ? control : normal;
    if (waiting === control && control.size) {
      const previous = control.values().next().value;
      control.delete(previous);
      previous.signal?.removeEventListener("abort", previous.cancelQueued);
      previous.resolve();
    }
    const job = { name, args, signal, resolve, reject, observe, queued: active === 4 };
    job.cancelQueued = () => {
      waiting.delete(job);
      reject(signal.reason);
      // A gated continuation may have been the head with spare capacity.
      if (active < 4 && (waiting.size || control.size)) queueMicrotask(pump);
    };
    signal?.addEventListener("abort", job.cancelQueued, { once: true });
    waiting.add(job);
    // Yield a low-priority terminal prewarm wait when high-priority open arrives at saturation.
    if (waiting === priority && active >= 4 && activeWarmWait) activeWarmWait.abort();
    pump();
  });
}

// SDK 2.x needs a Standard Schema for non-spec methods. Validate the host
// acknowledgement directly; this extension needs no extra schema library.
const acknowledgement = {
  "~standard": {
    version: 1, vendor: "iris",
    validate(value) {
      return value && typeof value === "object" && !Array.isArray(value) &&
        (value.isError === undefined || typeof value.isError === "boolean")
        ? { value } : { issues: [{ message: "Expected a fileView acknowledgement" }] };
    },
  },
};

export async function openFileView(app, { blobUri }) {
  if (!blobUri?.startsWith("file:///")) throw new Error(t("原图地址无效"));
  try {
    const result = await app.request({
      method: "com.google.antigravity/toggle-aux-pane", params: { tabType: "fileView", uri: blobUri },
    }, acknowledgement, { timeout: 10000 });
    if (result.isError) throw new Error("fileView failed");
  } catch (err) {
    throw new Error(t(err.code === -32601
      ? key("宿主不支持文件视图，请使用「打开原图位置」") : key("打开原图失败，请使用「打开原图位置」")));
  }
}

const MiB = 1024 * 1024;
const limits = { thumb: MiB / 2, original: 4 * MiB, preview: 20 * MiB, region: 16 * MiB, model: 20 * MiB };
export async function readImage(call, request, signal) {
  const chunks = [];
  let first, offset = 0;
  for (;;) {
    signal?.throwIfAborted();
    const { base64, ...meta } = await call("image", { ...request, offset, maxBytes: MiB / 2 }, signal);
    signal?.throwIfAborted();
    first ??= meta;
    if (meta.offset !== offset || meta.sha256 !== request.sha256 || meta.tier !== request.tier ||
        !Number.isSafeInteger(meta.totalBytes) || meta.totalBytes > limits[request.tier] ||
        meta.totalBytes !== first.totalBytes || meta.mimeType !== first.mimeType ||
        !/^image\/(png|jpeg|webp|gif|bmp)$/.test(meta.mimeType) ||
        typeof base64 !== "string" || base64.length > 699052) throw new Error(t("图像分片信息无效"));
    if (meta.tier === "model" && meta.totalBytes === 0 && meta.eof === true && base64 === "") {
      return { blob: null, ...first };
    }
    const raw = atob(base64);
    if (!raw.length || raw.length > MiB / 2 || meta.bytes !== raw.length || meta.nextOffset !== offset + raw.length ||
        meta.nextOffset > meta.totalBytes || meta.eof !== (meta.nextOffset === meta.totalBytes)) {
      throw new Error(t("图像分片不完整"));
    }
    const part = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) part[i] = raw.charCodeAt(i);
    chunks.push(part);
    offset = meta.nextOffset;
    if (meta.eof) return { ...first, blob: new Blob(chunks, { type: meta.mimeType }), bytes: offset, nextOffset: offset, eof: true };
  }
}

const hostColors = new WeakMap();
export function applyTheme({ theme, styles } = {}, root = document.documentElement) {
  let colors = hostColors.get(root);
  if (!colors) hostColors.set(root, colors = new Set());
  if (theme === "dark" || theme === "light") {
    if (theme !== root.dataset.theme) {
      for (const key of colors) root.style.removeProperty(key);
      colors.clear();
    }
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
  }
  for (const [key, value] of Object.entries(styles?.variables ?? {})) {
    if (!/^(?:--color-(?:background|text|border|ring)-[a-z-]+|--font-sans)$/.test(key)) continue;
    if (typeof value !== "string" || /url\s*\(|[{};]/i.test(value)) continue;
    if (key !== "--font-sans") colors.add(key);
    root.style.setProperty(key, value);
  }
}
