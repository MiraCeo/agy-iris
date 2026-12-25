# agy-iris v0.4.0 · Antigravity image routing
1. Inspect 1–20 paths/refs once with `iris_inspect`; check each `ok` and `overviewError`. Read verified `notePath` first, then `read_file(blobPath)` if `fitsLosslessReadFile`. Size alone is not proof.
2. Reuse `overviewPath`; stop if legible. Fold ticks, `strips.src` and `readingBands[].region` use unrotated original coordinates, never mosaic `dst` or page `u`. Skip pixel operations if unsupported.
3. For full reading, inspect with `overview:false` then `iris_overview({ref,layout:"pages"})`. Read `cropsDir/(filePrefix + suffix)` in order, `readRegion` for context, `coreRegion` once. Resolve relative paths from the vault.
4. On page limits or blurry text use fold + `iris_crop`. Overlap defaults to 60 (suggest 120 for strips); grid expands each side. For one 1801–2000 px tile set `autoTile:false`. Read `outputPath` or `cropsDir/file`.
5. Respect `pixelExact/maxNoteLevel`. Only checked calibrated originals, native pages or unscaled crops qualify for `verified-1:1`. Give original integer regions; `full:true` requires complete coverage. `cropEvidence: "unverified"` means recent crop/page coverage is unconfirmed. Never treat it as proof of 1:1 reading.
6. Delegate 4+ pages/tiles (or image reads in long sessions) read-only. Batch 1–32 observations via `iris_note`; use `aiTitle`, never `userTitle`. Read `notePath` for truncated text. Keep reads separate from writes.
7. Preserve receipts; never replay commits. Report offline lock recovery before `rebuild-index`. For `CACHE_BUSY` or `OUTPUT_EXPIRED` retry rendering by SHA only, respecting `retryAfterMs`.
8. For past images, search `iris_index` by metadata/time first, then add `includeObservations:true` if needed. Only call `iris_note` (read) or `iris_inspect` on shortlisted refs.
9. On first useful `iris_note` append, include searchable `aiTitle` (8–16 Chinese characters) and `summary` (32–48, key details first).
10. Pass a concise, plain `toolSummary` on eager `iris_*` calls; pass `project` to `iris_inspect` / `iris_note` only when the project name is clear. Never guess it.
