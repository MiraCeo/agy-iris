// Browser and App catalog share the same source decision. Only the browser
// localizes it; a filename-like manual title must survive a compact row.
function clean(value) {
  return typeof value === "string"
    ? value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/gu, " ").trim()
    : "";
}

export function classifyPlaceholder(name) {
  if (typeof name !== "string") return null;
  const stem = name.replace(/\.(?:png|jpe?g|webp|gif|bmp|heic|heif|tiff?|avif)$/i, "");
  if (stem === name) return null;
  if (/^(?:image|pasted|clipboard)(?: \(\d+\)|[-_]\d+)?$/i.test(stem) ||
      /^pasted image \d{14}$/i.test(stem)) return "clipboard";
  if (/^(?:screenshot|屏幕截图|截屏)(?: ?\(\d+\)|[-_]\d+)?$/i.test(stem) ||
      /^screenshot_\d{8}_\d{6}$/i.test(stem) ||
      /^(?:screenshot|屏幕截图) \d{4}-\d{2}-\d{2} \d{6}$/i.test(stem) ||
      /^screenshot \d{4}-\d{2}-\d{2} at \d{1,2}\.\d{2}\.\d{2}(?: [ap]m)?$/i.test(stem) ||
      /^截屏\d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}$/.test(stem)) return "screenshot";
  return null;
}

function candidate(value) {
  const title = clean(value);
  return title ? { title, nameKind: classifyPlaceholder(title) ?? "name" } : null;
}

export function resolvePillName(item) {
  const explicit = clean(item.userTitle) || clean(item.aiTitle);
  if (explicit) return { title: explicit, nameKind: "name" };
  // A draft already carries the same descriptor as a compact row's hint.
  // Do not reclassify its literal title when the draft is reused.
  const hint = item.pillNameHint ?? item;
  if (["name", "clipboard", "screenshot", "sha"].includes(hint.nameKind)) {
    const title = clean(hint.title);
    if (title) return { title, nameKind: hint.nameKind,
      ...(hint.nameKind === "name" && hint.filenameTitle === true && { filenameTitle: true }) };
  }

  // An upload can supply a new meaningful name, but a repeated paste must
  // not reclassify an earlier screenshot of the very same bytes.
  const upload = candidate(item.originalName);
  if (upload?.nameKind === "name") return { ...upload, filenameTitle: true };
  let first;
  const stored = Array.isArray(item.originalNames);
  if (stored) for (const raw of item.originalNames) {
    const name = candidate(raw);
    if (name?.nameKind === "name") return { ...name, filenameTitle: true };
    first ??= name;
  }
  // A full record's derived title can be stale after clearing a manual
  // title. Only fall back to it for rows without authoritative metadata;
  // a legacy display string alone is never evidence of a filename.
  const fallback = stored && ("userTitle" in item || "aiTitle" in item) ? null : candidate(item.title);
  if (fallback?.nameKind === "name") return fallback;
  return first ?? upload ?? fallback ?? { title: item.sha256.slice(0, 12), nameKind: "sha" };
}
