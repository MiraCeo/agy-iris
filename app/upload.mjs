import { key, t } from "./i18n.mjs";

const CHUNK = 512 * 1024;
const MAX_BYTES = 100 * 1024 * 1024;

// SHA-256 (FIPS 180-4). Used only for mandatory per-chunk digests in a view
// without WebCrypto. Input is at most 512 KiB, so the bit count fits 32 bits.
const K = [
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
];
const rotr = (x, n) => (x >>> n) | (x << (32 - n));

export function chunkDigest(bytes) {
  if (bytes.length > CHUNK) throw new RangeError(t("分片过大"));
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 4, bytes.length * 8);
  const hash = new Uint32Array([
    0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let start = 0; start < padded.length; start += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(start + 4 * i);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15], y = w[i - 2];
      w[i] = w[i - 16] + (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) +
        w[i - 7] + (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10));
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let i = 0; i < 64; i++) {
      const t1 = h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i];
      const t2 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    hash[0] += a; hash[1] += b; hash[2] += c; hash[3] += d;
    hash[4] += e; hash[5] += f; hash[6] += g; hash[7] += h;
  }
  return Array.from(hash, n => n.toString(16).padStart(8, "0")).join("");
}

async function digest(subtle, data) {
  if (!subtle) return;
  try {
    const result = await subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(result), n => n.toString(16).padStart(2, "0")).join("");
  } catch { /* the host may refuse WebCrypto even if the API is present */ }
}

function encode(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export function fileProblem(file, translate = t) {
  if (!file.size) return translate(key("无法上传空文件"));
  if (file.size > MAX_BYTES) return translate(key("超过 100 MiB，请改用本地路径归档"));
  if (!/^image\/(png|jpeg|webp|bmp|gif)$/i.test(file.type) && !/\.(png|jpe?g|webp|bmp|gif)$/i.test(file.name)) {
    return translate(key("仅支持 PNG、JPEG、WebP、BMP 与 GIF"));
  }
  return "";
}

export const TERMINAL_COMMIT_ERRORS = new Set([
  "UPLOAD_EXPIRED", "UPLOAD_NOT_FOUND", "SHA256_MISMATCH", "CHUNK_SHA256_MISMATCH",
  "UPLOAD_INCOMPLETE", "UPLOAD_TRUNCATED", "INVALID_IMAGE", "IMAGE_UNSUPPORTED",
  "INVALID_UPLOAD_SESSION", "UNSAFE_UPLOAD_FILE", "VAULT_CHANGED", "UPLOAD_RECEIPT_STALE",
]);
export const CANCELABLE_COMMIT_ERRORS = new Set([
  "SHA256_MISMATCH", "CHUNK_SHA256_MISMATCH", "UPLOAD_INCOMPLETE",
  "UPLOAD_TRUNCATED", "INVALID_IMAGE", "IMAGE_UNSUPPORTED",
]);

export async function uploadFile(file, via, { call, signal, progress = () => {}, translate = t, subtle = globalThis.crypto?.subtle }) {
  const problem = fileProblem(file);
  if (problem) throw new Error(problem);
  signal.throwIfAborted();
  const { lastModified } = file;
  const began = await call("ingest_begin", {
    originalName: file.name, bytes: file.size, via,
    ...(Number.isSafeInteger(lastModified) && lastModified >= 0 && lastModified <= 4102444799999 && { lastModified }),
  });
  if (began?.lockReleased === false || began?.lockRecovery === "offline-lock-recovery") {
    throw Object.assign(new Error("CONFIG_LOCK_RECOVERY"), { code: "CONFIG_LOCK_RECOVERY", details: began });
  }
  const { uploadId } = began;
  let cancellation, commitArgs;
  const cancel = () => {
    cancellation ??= Promise.resolve().then(() => call("ingest_cancel", { uploadId })).catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    progress(translate(key("正在校验原件")), 0);
    // No whole-file copy in the fallback path; commit independently hashes the CAS snapshot.
    let expectedSha256;
    if (subtle) {
      try { expectedSha256 = await digest(subtle, await file.arrayBuffer()); }
      catch { /* low-memory views can still read and hash bounded slices */ }
    }
    const total = Math.ceil(file.size / CHUNK);
    for (let offset = 0; offset < file.size; offset += CHUNK) {
      signal.throwIfAborted();
      progress(translate(key("正在上传 {0}/{1}"), offset / CHUNK + 1, total), offset / file.size);
      const bytes = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer());
      const chunkSha256 = await digest(subtle, bytes) ?? chunkDigest(bytes);
      signal.throwIfAborted();
      const ack = await call("ingest_chunk", { uploadId, offset, chunkSha256, base64: encode(bytes) });
      if (ack.nextOffset !== offset + bytes.length) throw new Error(t("分片回执不匹配"));
    }
    signal.throwIfAborted();
    // Once commit starts, cancellation could misreport an already published original.
    signal.removeEventListener("abort", cancel);
    progress(translate(key("正在入库")), 1, false);
    commitArgs = { uploadId, ...(expectedSha256 && { expectedSha256 }) };
    return await call("ingest_commit", commitArgs);
  } catch (err) {
    // An interrupted commit may already have published the original. Do
    // not discard evidence that the server needs to reconstruct its ACK.
    const info = err.details;
    const code = info?.code ?? err.code;
    const committedOrPending = Boolean(info?.blobPublished || info?.noteCommitted ||
      info?.pendingRecovery || info?.lockReleased === false);
    const terminalNonCommitted = !committedOrPending && typeof code === "string" && TERMINAL_COMMIT_ERRORS.has(code);
    if (commitArgs) {
      if (!terminalNonCommitted) {
        // Keep the original request only in memory. Never cancel the session
        // needed for receipt recovery or retain the File for a full transfer.
        throw Object.assign(new Error(code || err.message || "COMMIT_UNCONFIRMED"), {
          code: code || "COMMIT_UNCONFIRMED", details: info, commitArgs,
        });
      }
      if (!signal.aborted && CANCELABLE_COMMIT_ERRORS.has(code) && info?.retryable !== false) {
        cancel();
        await cancellation;
      }
      throw err;
    }
    if (!committedOrPending && info?.retryable !== false) {
      cancel();
      await cancellation;
    }
    throw err;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
