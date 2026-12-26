import fs from "node:fs";
import { parentPort } from "node:worker_threads";
import { cacheDigest, decodeImageFile, encodePng, renderAreaWindow, renderCropPixels, renderOverviewPixels } from "./imaging.mjs";
import { managedPath, sourceFileIdentity } from "./shared.mjs";
import { IrisVault } from "./vault.mjs";

// Retain at most one encoded PNG for continuation reads. Never
// retain decoded pixels. Recheck physical identity after waiting in the
// queue; a new first chunk always rechecks the CAS digest.
let continuation, warm;

function render(job) {
  const { file, expected, plan } = job;
  const src = decodeImageFile(file, expected.format, expected);
  if (job.tier === "model") return encodePng(renderOverviewPixels(src, job.artifact));
  const { scale, renderedSize, region } = plan;
  const image = renderAreaWindow(src, {
    ...scale, dstX: region?.x, dstY: region?.y,
    dstW: renderedSize.width, dstH: renderedSize.height,
  });
  return encodePng(image);
}

// The original is retained only between acknowledgements for one ROI.
function prewarm(job, send) {
  if (job.cancel) {
    if (warm?.id === job.jobId) warm = undefined;
    return;
  }
  if (job.next === undefined) {
    managedPath(job.root, job.file);
    if (sourceFileIdentity(job.file, job.expected.bytes) !== job.source) throw new Error("Source changed");
    warm = { id: job.jobId, artifacts: job.artifacts, src: decodeImageFile(job.file, job.expected.format, job.expected) };
  }
  if (warm?.id !== job.jobId) throw new Error("Stale tile");
  const index = job.next ?? 0;
  const artifact = warm.artifacts[index];
  if (!["overview", "crop", "packed-crop"].includes(artifact?.kind)) throw new Error("Invalid prewarm artifact");
  const render = artifact.kind === "overview" ? renderOverviewPixels : renderCropPixels;
  const png = encodePng(render(warm.src, artifact));
  if (index + 1 === warm.artifacts.length) warm = undefined;
  const chunk = Uint8Array.from(png);
  send({ chunk, index, digest: cacheDigest(artifact.name, png) }, [chunk.buffer]);
}

parentPort.on("message", job => {
  const { workerGeneration, jobId, jobType } = job;
  const send = (message, transfer) => parentPort.postMessage({ workerGeneration, jobId, jobType, ...message }, transfer);
  try {
    if (jobType === "prewarm") return prewarm(job, send);
    const { root, file, expected, tier, plan, offset, maxBytes } = job;
    managedPath(root, file);
    if (job.probe) {
      send({ header: new IrisVault(root).verifyBlob(expected) });
      return;
    }
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.size !== BigInt(expected.bytes)) {
      send({ error: "IMAGE_CORRUPT" });
      return;
    }
    const version = [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].map(String);
    const key = JSON.stringify([root, job.vaultEpoch, file, version, expected, tier, job.artifact ?? plan]);
    const png = offset && continuation?.key === key ? continuation.png : render(job);
    if (offset > png.length) {
      send({ error: "INVALID_PARAMS" });
      return;
    }
    // Only transfer the requested bytes; the PNG buffer may be pooled.
    const chunk = Uint8Array.from(png.subarray(offset, offset + maxBytes));
    if (offset + chunk.length < png.length) continuation = { key, png };
    else if (continuation?.key === key) continuation = undefined;
    send({ chunk, totalBytes: png.length }, [chunk.buffer]);
  } catch (err) {
    warm = undefined;
    const corrupt = job.probe || err.message?.startsWith("Immutable blob corruption");
    send({ error: corrupt ? "IMAGE_CORRUPT" : "RENDER_FAILED" });
  }
});
