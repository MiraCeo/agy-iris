// Coordinates are pixel edges, not pixel centres. Transform order is raw CAS
// pixels → sampled PNG → EXIF → CSS zoom and pan. No devicePixelRatio here.
const positive = n => Number.isSafeInteger(n) && n > 0;

function geometry({ originalSize, renderedSize, scale, exifOrientation = 1, zoom = 1, pan = { x: 0, y: 0 } }) {
  const { width: ow, height: oh } = originalSize;
  const { width: w, height: h } = renderedSize;
  const { p, q } = scale;
  if (![ow, oh, w, h, p, q, ow * p, oh * p, exifOrientation].every(positive) ||
      Math.ceil(ow * p / q) !== w || Math.ceil(oh * p / q) !== h || exifOrientation > 8 ||
      ![zoom, pan.x, pan.y].every(Number.isFinite) || zoom <= 0) {
    throw new RangeError("Invalid image geometry");
  }

  // CSS matrix(a,b,c,d,e,f); the linear part is orthogonal for all 8 EXIF tags.
  const matrices = [
    null, [1, 0, 0, 1, 0, 0], [-1, 0, 0, 1, w, 0], [-1, 0, 0, -1, w, h], [1, 0, 0, -1, 0, h],
    [0, 1, 1, 0, 0, 0], [0, 1, -1, 0, h, 0], [0, -1, -1, 0, h, w], [0, -1, 1, 0, 0, w],
  ];
  const [a, b, c, d, e, f] = matrices[exifOrientation];

  // The area sampler clips ONLY the last sample. It still occupies one
  // whole PNG pixel; scaling the entire axis by rendered/original drifts.
  function sample(t, original, rendered) {
    const last = rendered - 1, rest = t * p - last * q;
    return rest <= 0 ? t * p / q : last + rest / (original * p - last * q);
  }

  function unsample(t, original, rendered, error) {
    const last = rendered - 1;
    const px = t <= last ? t * q / p : (last * q + (t - last) * (original * p - last * q)) / p;
    // Round-trip cancellation after pan/zoom can turn 13 into 12.999999999999998.
    const near = Math.round(px);
    return Math.abs(px - near) <= error ? near : px;
  }

  return {
    matrix: [a * zoom, b * zoom, c * zoom, d * zoom, e * zoom + pan.x, f * zoom + pan.y],
    size: { width: (a ? w : h) * zoom, height: (a ? h : w) * zoom },
    ow, oh,
    forward(x, y) {
      const u = sample(x, ow, w), v = sample(y, oh, h);
      return { x: (a * u + c * v + e) * zoom + pan.x, y: (b * u + d * v + f) * zoom + pan.y };
    },
    inverse(x, y) {
      const u = (x - pan.x) / zoom - e, v = (y - pan.y) / zoom - f;
      const error = 16 * Number.EPSILON * (w + h + (Math.abs(pan.x) + Math.abs(pan.y)) / zoom) * q / p;
      return { x: unsample(a * u + b * v, ow, w, error), y: unsample(c * u + d * v, oh, h, error) };
    },
  };
}

export const imageMatrix = transform => geometry(transform).matrix;
export const displaySize = transform => geometry(transform).size;

function clipEndpoints(x1, y1, x2, y2, width, height) {
  if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
  const left = Math.max(0, Math.min(x1, x2)), right = Math.min(width, Math.max(x1, x2));
  const top = Math.max(0, Math.min(y1, y2)), bottom = Math.min(height, Math.max(y1, y2));
  return left < right && top < bottom ? { left, right, top, bottom } : null;
}

export function origRectToDisplayRect(rect, transform) {
  const { ow, oh, forward } = geometry(transform);
  const { x, y, w, h } = rect === "full" ? { x: 0, y: 0, w: ow, h: oh } : rect;
  const box = clipEndpoints(x, y, x + w, y + h, ow, oh);
  if (!box) return null;
  const a = forward(box.left, box.top), b = forward(box.right, box.bottom);
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
}

// Signed w/h allow dragging in any direction. Clip *before* rounding so
// overlay-only clicks and empty intersections cannot produce a phantom ROI.
export function displayBoxToOrigRect({ x, y, w, h }, transform) {
  if (![x, y, w, h].every(Number.isFinite) || !w || !h) return null;
  const { ow, oh, inverse } = geometry(transform);
  const a = inverse(x, y), b = inverse(x + w, y + h);
  // Subtracting and re-adding a negative origin can move an exact edge
  // just across an integer and make ceil() select one extra pixel.
  const box = clipEndpoints(a.x, a.y, b.x, b.y, ow, oh);
  if (!box) return null;
  const left = Math.floor(box.left), top = Math.floor(box.top);
  return { x: left, y: top, w: Math.ceil(box.right) - left, h: Math.ceil(box.bottom) - top };
}
