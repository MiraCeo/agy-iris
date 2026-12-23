// Shared primitives keep image rendering independent of the vault implementation.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const ANTIGRAVITY_LOSSLESS_MAX_SIDE = 2000;
export class InvalidParamsError extends Error {
  name = "InvalidParamsError";
}

export const TRANSIENT_FS_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, Math.floor(ms)));
}

export function retryTransient(op, maxRetries = 6) {
  for (let attempt = 0; ; attempt++) {
    try {
      op();
      return;
    } catch (err) {
      if (attempt >= maxRetries || !TRANSIENT_FS_CODES.has(err?.code)) {
        throw err;
      }
      sleepSync(15 * (attempt + 1));
    }
  }
}

export function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, content, { flag: "wx" });
    retryTransient(() => fs.renameSync(tmpPath, filePath));
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      /* best-effort cleanup */
    }
    throw err;
  }
}
