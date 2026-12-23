# agy-iris Image Routing Rules (Antigravity)

Use `agy-iris` whenever the user provides local image paths, large screenshots/tables (`>2000px`), or asks to recall/cross-check archived images in the local vault.

## Workflow (Hybrid MCP + Built-in `read_file`)

1. **Inspect first (`iris_inspect`)**: Batch 1..20 local image paths (or sha256 prefixes) into one `iris_inspect` call, passing `client: "agy"`, `via: "local-path"`, and optional `project` / `conversationId`. It archives immutable originals by pure SHA-256, reads dimensions/bitDepth/exifOrientation from headers without decoding pixels, and reports `noteStatus`, `fitsLosslessReadFile`, and `pixelOpsSupported`.
2. **Reuse verified notes before loading pixels**: If `noteStatus === "verified-1:1"`, read `notePath` (`notes/<aa>/<sha256>.json`) via built-in `read_file` first. Only load pixels if the user asks about regions or visual details not covered in `observations[]`.
3. **Small images (`fitsLosslessReadFile === true`, i.e. `<=2000px` max side)**: Use Antigravity's built-in `read_file` on `blobPath`. If `exifOrientation !== 1`, do not transfer coordinates from a rotated display: all regions use the raw pixel matrix.
4. **Large/dense images (`>2000px` max side)**:
   - **Check `pixelOpsSupported` first**:
     - If true (8-bit PNG/JPEG within 64 MP and 100 MiB), view the `iris_overview` output via `read_file`. Use its outer, zero-based ruler to request `iris_crop` with either `boxes` or `grid`, never both. At most 32 tiles per call.
     - Read every required tile promptly. Use `outputPath` for a single tile or join `cropsDir` with each `file` for compact results. If `relativeToVault` is true, resolve the directory against the inspected vault root. Use the returned `region`, not a guessed box. If the cache is busy, wait 5 seconds before retrying.
     - If false, do **NOT** call `iris_overview` or `iris_crop`, and do **NOT** record `level: "verified-1:1"` notes from host-downscaled views (`overview` only).
   - Never guess dense text or exact numbers from an overview.
5. **Persist objective structured notes (`iris_note`)**:
   - Store AI-generated semantic titles in `aiTitle` (`userTitle` is programmatically locked to user/CLI).
   - Use `level: "overview"` for coarse layout observations only.
    - Use `level: "verified-1:1"` with an in-bounds integer `region: { x, y, w, h }` or `full: true`, never both. Only use full after checking the entire original or every 1:1 tile. Tag `client: "agy"` and optional `model` / `conversationId`.
6. **Browse vault (`iris_index`)**: Query `index.json` by `client`, `project`, `tag`, `noteStatus`, `conversationId`, or `query` without touching `blobs/`.
   - Tool text is JSON capped at 8000 UTF-8 bytes. If `truncated`, read the complete note via `read_file` or narrow the query. Do not treat an omitted observation as absent or repeat a write just to retrieve its result.
