// Geometric scope of the note's claims, independent of pixel delivery evidence.
export const MAX_SCOPE_RECTS = 1024;

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidInBoundsRect(region, width, height) {
  if (!isPlainObject(region)) return false;
  const { x, y, w, h } = region;
  return [x, y, w, h].every(Number.isSafeInteger) && x >= 0 && y >= 0 && w > 0 && h > 0 &&
    Number.isSafeInteger(x + w) && x + w <= width && Number.isSafeInteger(y + h) && y + h <= height;
}

function unionArea(rects) {
  const edges = new Set();
  for (const r of rects) edges.add(r.x).add(r.x2);
  const xs = [...edges].sort((a, b) => a - b);
  rects.sort((a, b) => a.y - b.y);
  let area = 0n;
  // Active intervals are constant within each half-open x strip. Sort by y
  // just once, then count only the part past the previous merged interval.
  for (let i = 1; i < xs.length; i++) {
    const left = xs[i - 1], right = xs[i];
    let end = 0, covered = 0;
    for (const r of rects) {
      if (r.x > left || r.x2 < right || r.y2 <= end) continue;
      covered += r.y2 - Math.max(end, r.y);
      end = r.y2;
    }
    // Each length fits in a safe integer, but their product need not.
    area += BigInt(right - left) * BigInt(covered);
  }
  return area;
}

function full(source) {
  return { verifiedScope: "full", verifiedScopeSource: source, verifiedAreaRatio: 1 };
}

export function computeVerifiedScope(observations, image) {
  const verified = Array.isArray(observations) ? observations.filter(o => o && o.level === "verified-1:1") : [];
  if (!verified.length) return { verifiedScope: "none" };
  if (!isPlainObject(image) || !Number.isSafeInteger(image.width) || image.width <= 0 ||
      !Number.isSafeInteger(image.height) || image.height <= 0) return { verifiedScope: "unknown" };

  const { width, height } = image;
  const uniqueRects = new Map();
  let hasExplicitFull = false, hasFullRect = false, hasUnknown = false, rectLimitExceeded = false;
  for (const { region } of verified) {
    if (region === "full") {
      hasExplicitFull = true;
    } else if (isValidInBoundsRect(region, width, height)) {
      const { x, y, w, h } = region;
      if (x === 0 && y === 0 && w === width && h === height) hasFullRect = true;
      // Cap storage and sweep work, but still look for later whole-image claims.
      if (!rectLimitExceeded) {
        uniqueRects.set(`${x},${y},${w},${h}`, { x, y, x2: x + w, y2: y + h });
        if (uniqueRects.size > MAX_SCOPE_RECTS) rectLimitExceeded = true;
      }
    } else {
      hasUnknown = true;
    }
  }

  if (hasExplicitFull) return full("explicit");
  if (hasFullRect) return full("union");
  if (rectLimitExceeded) return { verifiedScope: "unknown" };
  const area = unionArea([...uniqueRects.values()]);
  const totalArea = BigInt(width) * BigInt(height);
  if (area === totalArea) return full("union");
  if (hasUnknown) return { verifiedScope: "unknown" };
  const ratio = Math.min(0.9999, Number((area * 10000n) / totalArea) / 10000);
  return { verifiedScope: "partial", verifiedAreaRatio: ratio };
}
