import fs from "node:fs";
import { parentPort } from "node:worker_threads";
import { decodeImageFile, encodePng, renderAreaWindow } from "./imaging.mjs";
import { managedPath } from "./shared.mjs";
import { IrisVault } from "./vault.mjs";

// Retain at most one encoded preview/region for continuation reads. Never
// retain decoded pixels. Recheck physical identity after waiting in the
// queue; a new first chunk always rechecks the CAS digest.
let continuation;

function render({ file, expected, plan }) {
  const src = decodeImageFile(file, expected.format, expected);
  const { scale, renderedSize, region } = plan;
  const image = renderAreaWindow(src, {
    ...scale, dstX: region?.x, dstY: region?.y,
    dstW: renderedSize.width, dstH: renderedSize.height,
  });
  return encodePng(image);
}

parentPort.on("message", job => {
  try {
    const { root, file, expected, tier, plan, offset, maxBytes } = job;
    managedPath(root, file);
    if (job.probe) {
      parentPort.postMessage({ header: new IrisVault(root).verifyBlob(expected) });
      return;
    }
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.size !== BigInt(expected.bytes)) {
      parentPort.postMessage({ error: "IMAGE_CORRUPT" });
      return;
    }
    const version = [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].map(String);
    const key = JSON.stringify([root, job.vaultEpoch, file, version, expected, tier, plan]);
    const png = offset && continuation?.key === key ? continuation.png : render(job);
    if (offset > png.length) {
      parentPort.postMessage({ error: "INVALID_PARAMS" });
      return;
    }
    // Only transfer the requested bytes; the PNG buffer may be pooled.
    const chunk = Uint8Array.from(png.subarray(offset, offset + maxBytes));
    if (offset + chunk.length < png.length) continuation = { key, png };
    else if (continuation?.key === key) continuation = undefined;
    parentPort.postMessage({ chunk, totalBytes: png.length }, [chunk.buffer]);
  } catch (err) {
    const corrupt = job.probe || err.message?.startsWith("Immutable blob corruption");
    parentPort.postMessage({ error: corrupt ? "IMAGE_CORRUPT" : "RENDER_FAILED" });
  }
});
