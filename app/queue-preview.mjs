import { t } from "./i18n.mjs";
import { imageMatrix, origRectToDisplayRect } from "./coords.mjs";

// Round outwards, then expand small spans without moving either edge past
// the selection. At a canvas edge only the outer half-stroke may be clipped.
function locatorSpan(start, end, limit) {
  const low = Math.floor(start), high = Math.ceil(end);
  const length = Math.min(limit, Math.max(12, high - low));
  const origin = Math.floor((low + high - length) / 2);
  return [Math.max(0, Math.min(limit - length, origin)), length];
}

// The decoded image has no viewer zoom or pan. Transform its pixel edges
// directly into a small canvas; never allocate a second full-size canvas.
export function previewPlan(transform, region, maxWidth = 272, maxHeight = 192) {
  const unit = { ...transform, zoom: 1, pan: { x: 0, y: 0 } };
  const box = origRectToDisplayRect(region || "full", unit);
  const locate = region && (box.w < 24 || box.h < 24);
  const crop = locate ? origRectToDisplayRect("full", unit) : box;
  const ratio = Math.min(1, maxWidth / crop.w, maxHeight / crop.h);
  const w = Math.max(1, Math.round(crop.w * ratio)), h = Math.max(1, Math.round(crop.h * ratio));
  const sx = w / crop.w, sy = h / crop.h;
  // Even a one-pixel-wide panorama needs room for a visible locator.
  const width = locate ? Math.max(18, w) : w, height = locate ? Math.max(18, h) : h;
  const dx = (width - w) / 2 - crop.x * sx, dy = (height - h) / 2 - crop.y * sy;
  const [a, b, c, d, e, f] = imageMatrix(unit);
  const matrix = [a * sx, b * sy, c * sx, d * sy, e * sx + dx, f * sy + dy];
  let locator;
  if (locate) {
    const [x, lw] = locatorSpan(dx + box.x * sx, dx + (box.x + box.w) * sx, width);
    const [y, lh] = locatorSpan(dy + box.y * sy, dy + (box.y + box.h) * sy, height);
    locator = [x, y, lw, lh];
  }
  return { width, height, matrix, locator };
}

// Queue cards already hold oriented, cropped snapshots. When copying one
// for the hover layer, don't apply the original's EXIF or ROI a second time.
export function previewCanvas(img, transform, region, maxWidth, maxHeight) {
  const { width, height, matrix, locator } = transform
    ? previewPlan(transform, region, maxWidth, maxHeight)
    : { width: img.naturalWidth, height: img.naturalHeight };
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  context.imageSmoothingQuality = "high";
  if (matrix) context.setTransform(...matrix);
  context.drawImage(img, 0, 0);
  if (locator) {
    context.resetTransform();
    context.lineWidth = 6;
    context.strokeStyle = "#181b24";
    context.strokeRect(...locator);
    context.lineWidth = 3;
    context.strokeStyle = "#ffdc39";
    context.strokeRect(...locator);
  }
  return { canvas, located: Boolean(locator) };
}

function snapshot(img, transform, region) {
  const { canvas, located } = previewCanvas(img, transform, region);
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob
    ? resolve({ blob, located }) : reject(new Error(t("无法生成缩略图")))));
}

async function decode(blob, transform, region, signal) {
  const bitmap = await createImageBitmap(blob);
  try {
    signal.throwIfAborted();
    // A local File / native original already has its orientation applied by
    // the browser. Only the server's raw, sampled PNG needs a manual matrix.
    const size = { width: bitmap.width, height: bitmap.height };
    return snapshot(bitmap, transform ?? {
      originalSize: size, renderedSize: size, scale: { p: 1, q: 1 },
    }, region);
  } finally { bitmap.close(); }
}

export async function queuePreview(item, source, loadImage, signal) {
  const { sha256, width, height, region, pixelOpsSupported, browserPreviewEligible } = item;
  signal.throwIfAborted();
  try {
    // Snapshot synchronously before returning control to the viewer, which
    // can release its image immediately when the user closes the detail view.
    if (source?.img && source.img.naturalWidth !== 0) return await snapshot(source.img, source.transform, region);
    if (!region && source?.file && width * height <= 8_000_000 &&
        (pixelOpsSupported || browserPreviewEligible)) {
      return await decode(source.file, null, null, signal);
    }
  } catch {
    signal.throwIfAborted(); // stale viewer or unsupported File: try a bounded server image
  }
  if (pixelOpsSupported === false && !browserPreviewEligible) throw new Error(t("无法预览"));
  let result;
  try {
    result = await loadImage({ sha256, tier: browserPreviewEligible ? "original" : "thumb" }, signal);
  } catch (error) {
    // A legacy v1 projection may only learn about interlacing in the worker.
    const hint = error.details;
    if (browserPreviewEligible || error.code !== "IMAGE_UNSUPPORTED" || item.format !== "png" ||
        hint?.sha256 !== sha256 || hint.format !== "png" || hint.browserPreviewEligible !== true) throw error;
    signal.throwIfAborted();
    result = await loadImage({ sha256, tier: "original" }, signal);
  }
  signal.throwIfAborted();
  const { blob, tier, scale, renderedSize, exifOrientation } = result;
  return decode(blob, tier === "original" ? null : { originalSize: item, scale, renderedSize, exifOrientation },
    region, signal);
}
