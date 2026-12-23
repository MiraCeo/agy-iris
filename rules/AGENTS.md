# agy-iris Image Routing Rules (Antigravity)

Use `agy-iris` whenever the user provides local image paths, large screenshots/tables (`>2000px`), or asks to recall/cross-check archived images in the local vault.

## Workflow (Hybrid MCP + Built-in `read_file`)

1. **Inspect first (`iris_inspect`)**: Batch 1..20 local image paths (or sha256 prefixes) into one `iris_inspect` call, passing `client: "agy"`, `via: "local-path"`, and optional `project` / `conversationId`. It archives immutable originals by pure SHA-256, reads dimensions/bitDepth/exifOrientation from headers without decoding pixels, and reports `noteStatus`, `fitsLosslessReadFile`, and `pixelOpsSupported`.
2. **Reuse verified notes before loading pixels**: If `noteStatus === "verified-1:1"`, read `notePath` (`notes/<aa>/<sha256>.json`) via built-in `read_file` first. Only load pixels if the user asks about regions or visual details not covered in `observations[]`.
3. **Small images (`fitsLosslessReadFile === true`, i.e. `<=2000px` max side)**: Call built-in `read_file` directly on `blobPath` (bit-for-bit lossless passthrough, ~7ms, zero cloud safety check).
4. **Large/dense images (`>2000px` max side)**:
   - **Check `pixelOpsSupported` first**:
     - If `pixelOpsSupported === true` (8-bit PNG / JPEG): call `iris_overview` (returns a `<=2000px` integer-BOX PNG with an outer 0-based original-pixel ruler), view `outputPath` via `read_file`, then batch target regions into one `iris_crop` call (outputs `<=1800px` 1:1 lossless PNGs with 60px overlap) and view all crops in parallel via `read_file`.
     - If `pixelOpsSupported === false` (e.g. `>2000px` WebP/GIF/BMP or 16-bit PNG): do **NOT** call `iris_overview` or `iris_crop`, and do **NOT** record `level: "verified-1:1"` notes from host-downscaled views (`overview` only).
   - Never guess dense text or exact numbers from an overview.
5. **Persist objective structured notes (`iris_note`)**:
   - Store AI-generated semantic titles in `aiTitle` (`userTitle` is programmatically locked to user/CLI).
   - Use `level: "overview"` for coarse layout observations only.
   - Use `level: "verified-1:1"` with explicit in-bounds integer `region: { x, y, w, h }` (or `full: true` for `<=2000px` originals / complete 1:1 tiling) for verbatim text and verified facts, tagging `client: "agy"` and optional `model` / `conversationId`.
6. **Browse vault (`iris_index`)**: Query `index.json` by `client`, `project`, `tag`, `noteStatus`, `conversationId`, or `query` without touching `blobs/`.
