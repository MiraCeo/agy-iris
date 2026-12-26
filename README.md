English · [简体中文](README.zh-CN.md)

# agy-iris v0.5.5

Keep original images on disk and send Antigravity a reference to the exact image or region you want it to read. **IRIS** (Immutable Raw Image Store) deduplicates originals by SHA-256, builds overviews and multi-column fold canvases for navigation, and stores pixel-coordinated observations so you can reuse verified facts across conversations.

## Why keep the original?

> **Thinking VLMs want to see clearly — downscaling screenshots to 1024 px saves 0 vision tokens while forcing models to burn up to 7× more thinking tokens trying to guess.**

On Antigravity Desktop `44.9.1` (Windows), pasting a large screenshot into chat downscaled its long edge to **1024 px** (often re-encoded as lossy JPEG), whereas `read_file` delivered tested PNG, JPEG, and WebP images up to **2000 px**. In Antigravity Desktop `2.43.1`, chat paste/drop/pick raised its front-end cap to **2000 px / 3.75 MiB**, yet four gaps remain: screenshots larger than `2000 px` (4K tables, tiny UI targets, tall logs) still hit the single-image `2000 px` ceiling; most opaque PNG screenshots above `128 KiB` are still transcoded on disk to lossy `Q=85` 4:2:0 JPEG; `≤2000 px` JPEG/WebP attachments still undergo lossy re-encoding; and built-in browser screenshots remain capped at `1024 px`. Across **all 4 Gemini families** (`Gemini Hydrogen`, `Gemini Helium`, `Gemini Carbon` [Low–High], `Gemini Neon`) and **all 15 reasoning tiers**, both `1024 px` and `2000 px` consumed the **exact same vision input tokens** per image (`1,135` / `1,101` / `1,069`).

Across **323 isolated blind runs** (`178`-run cold-vault baseline + `135`-run `v0.3.1` 15-tier × 3-repeat `Pass^3` pre-warm matrix + `10`-run pilot/ROI checks), `agy-iris` scored **`1,513 / 1,513 (100.0%)`** across all **233** `agy-iris` runs (`1,035 / 1,035` and **`15/15` `Pass^3`** on `v0.3.1`).

### 15-tier cross-model matrix (135 runs · 345 objective items)

| Arm | Accuracy | Output tokens | Est. vision input | Unweighted total | Wall time |
| --- | ---: | ---: | ---: | ---: | ---: |
| `1024 px` chat paste equiv. (45 imgs) | 85/345 (24.6%) | 513,573 | 49,590 | 563,163 | 3,741 s |
| `2000 px` `read_file` raw (45 imgs) | 253/345 (73.3%) | 422,423 | 49,590 | 472,013 | 3,017 s |
| **`agy-iris` active overview / fold / 1:1 (165 imgs)** | **345/345 (100.0%)** | **207,825** | 184,800 | **392,625 (-30.3%)** | **1,935 s** *(1,609 s LLM)* |

- **Lower total tokens even with extra 1:1 crops:** Adding every crop's estimated vision input tokens unweighted (1:1) still leaves `agy-iris` **30.3% below `1024 px`** and **16.8% below `2000 px`**; output/thinking tokens — which carry higher weight in Antigravity quota and Gemini API / PAYG billing — drop by **59.5%** vs `1024 px` and **50.8%** vs `2000 px`.
- **Strict 1-image vs 1-image (`F2 900×7200`, 8:1 ops log):** Across the 7 tiers that solved all 10 items from a single 3-column `fold` overview with **zero crops**, `agy-iris Fold` (`70/70`, `22.2k` outTok, `255 s`) beat `2000 px` (`39/70`, `37.2k` outTok, `397 s`) by **+44.3 pp**, **40.2% fewer output tokens**, and **1.56× faster** wall time; vs `1024 px` (`0/70`, `66.2k` outTok, `685 s`), **+100.0 pp**, **66.4% fewer output tokens**, and **2.69× faster**.
- **Clear pixels beat 75× thinking compute:** `Gemini Carbon (Low) + agy-iris` (`23/23`, `2,645` outTok, `100 s`) beat `Gemini Neon (XHigh) + 1024 px` (`7/23`, `198,404` outTok, `1,434 s`) by **+69.6 pp**, **75× fewer output tokens**, and **14.3× faster** wall time.
- **`v0.3.1` background pre-warm & `Pass^3` stability (135 runs, 15 tiers × 3 repeats):** Local cache-hit decode latency drops to **`2.7–5.0 ms`** (**`80×–164×`** faster than cold render). End-to-end across all 15 tiers: **`1,035/1,035 (100.0%)`**, **`15/15` `Pass^3`**, **`135/135` `overviewCached: true`**, total median tool time drops **42.9%** (`315 s → 180 s`, faster on all 15 tiers), and updated fold hints lift `F2` zero-crop rate from **`46.7% → 57.8%`** (`Gemini Neon Medium`: `3/3` zero-crop, `12 → 8` images).

### Visual comparisons (1:1 nearest-neighbor)

![Excel 4K BibTeX comparison](docs/assets/compare_01_excel_4k_bibtex.png)
*4K spreadsheet (`3840×2160`): `integer-box-1/2` overview sharpness and 1:1 cropping eliminate prior-driven hallucination (`@misc{mandi2023roco` vs `zhao2023roco`).*

![V* Bench tiny object comparison](docs/assets/compare_02_vstar_sign16_tiger.png)
*Tiny 0.13% target (`4240×2700`): `1024 px` scored `0/15` across all tiers; one 1:1 crop took all 15 tiers to `15/15` while cutting `Gemini Neon (XHigh)` thinking from `41k` to `1.9k` tokens.*

![8:1 tall log fold canvas comparison](docs/assets/compare_03_f2_fold_canvas.png)
*Extreme 8:1 strip (`900×7200`, strict 1-image vs 1-image): 3-column `fold` turns an unreadable `128×1024` / `250×2000` sliver into a legible `1964×1682` canvas at the same ~1.1k vision token budget.*

These are [measurements on tested Desktop builds and models, not protocol guarantees](docs/empirical-calibration.md). For small text, request a 1:1 crop rather than enlarging a blurred overview.

## Quickstart

From a checkout with **Node.js 20+** and npm:

```sh
npm ci
npm run build:app
node scripts/install.mjs
```

Restart Antigravity Desktop, enable **agy-iris**, and open **IRIS Vault** from the side pane or full-page view. The installer targets `~/.gemini/config/plugins/agy-iris` (pass `--target <dir>` to stage separately). See the [User Guide](docs/guide.md) for settings, CLI usage, and recovery commands.

## Highlights

- **Queue several images or regions.** The side pane suggests one `iris_sheet` call for whole images that fit together at 1:1, or one `iris_crop` call for regions of the same image (up to 32 tiles). Each attachment keeps its own label and reference.
- **[Browse by sight](docs/guide.md#comparing-images).** Use `iris_sheet({project:"report"})` or `node src/cli.mjs sheet --project report` to preview up to 12 images by default. Browsing and equal-cell previews never clear queued items or add to Sent.
- **Compare whole images at 1:1.** Pass existing `refs` with `grid:"pack"` to preserve order and scale. In a connected chat, confirmed lossless MCP deliveries count toward Sent and clear matching queue entries, even for originals returned separately.
- **Follow a crop across sheets.** `iris_crop` keeps tiles in reading order when doing so needs no more outputs or distinct files than compact packing. Match the printed ID to `readId` in the [crop receipt](docs/guide.md#reading-a-crop-receipt), not the sheet-local `slot`. If box 2 splits into `#2.1` and `#2.2`, box 3 stays `#3` even when compact packing rearranges the tiles.
- **Check a note before reusing it.** Single-image `iris_inspect` and `iris_note` report [`verifiedScope`](docs/guide.md#checking-note-coverage) for `verified-1:1` observations. Coverage describes what the note claims, not whether the model received those pixels. Request an overview or a 1:1 crop for gaps.
- **Preview what the model can read.** [Model view in Details](docs/guide.md#model-view-in-details) shows the original (`direct`), an overview (`single` / `fold`), or path and metadata only (`unsupported`). The prompt follows your selection. **Copy text** copies it without queuing the image.
- **Reuse images after a restart.** [Sent](docs/guide.md#reuse-sent-items) groups up to 64 recent reads by image in the same vault and conversation. IRIS saves references in `conversation-history.json`, not images or chat messages. **↺ Queue again** adds the whole image, even if the model read only one region.

See [CHANGELOG.md](CHANGELOG.md) for the full release history.

## At a glance

### Gallery and queue

- **Upload and attach:** Drop, paste (`Ctrl+V`), or pick images up to 100 MiB each. In the side pane, click **＋** for a whole image or draw a box and click **Attach selection**. Drag to reorder up to 8 items per conversation. Click a card’s queue number to remove the whole image without removing queued regions.
- **Browse:** Use Folders or group Overview by date, project or size. Pan, zoom or check EXIF orientation in Details. **Back** restores the gallery page and scroll position; returning from Settings or Health & Log restores the viewer, selection and unsaved edits. Refresh beside the address bar reloads just the current view.
- **[Desktop shortcuts](docs/guide.md#selecting-and-opening-cards):** Click to select, double-click or press Enter to open. Ctrl/Cmd-click toggles cards; Shift-click selects a range. Use F2 to rename, Ctrl/Cmd+F to select the query and Delete or Cmd+Backspace to preview deletion. In Folders, use Alt+←/→/↑ or `Cmd+[` / `Cmd+]` / `Cmd+↑` for back, forward and up.
- **Search:** The App and `iris_index` match **all** whitespace-separated terms (try `invoice April`) and rank results by relevance. `iris_index` is lock-free and never writes to disk.
- **[Trace an image](docs/guide.md#finding-related-images-from-details):** Open a source or review conversation’s IRIS folder or copy its exact ID. **Unlinked local images** appears only if no source or observation links the image to a conversation. **Copy short ID** copies the first 12 SHA-256 characters (`shortId`); **Copy ref=** copies `ref=` plus the full hash.
- **[Read a card](docs/guide.md#reading-the-gallery):** Grid cards show format, dimensions, review level (if any), time or size and **Used n×** (`seenCount`). Explicit titles take priority. A PNG named `011.png` appears as `011` **PNG**. Generic names become labels like `Clipboard 12-24 16:00:00`. Queue and composer labels keep meaningful extensions and add dimensions to generic names. Composer labels are capped at 60 Unicode code points.

### Display settings · `config.json` v1

Changes to language, hover delay and display in [Settings → Interface & Display](docs/guide.md#configjson-v1) take effect immediately. The [welcome guide](docs/guide.md#using-iris-vault) opens automatically only in an empty vault. Dismissing it saves `onboardingDismissed: true`. Choose **Show welcome guide again** to reopen it.

| Optional field | Values | Default |
| --- | --- | --- |
| `gridSizeGlobal` | `"small"`, `"medium"`, `"large"` (full page: 168 / 200 / 248 px) | `"medium"` |
| `gridSizeAux` | `"small"`, `"medium"`, `"large"` (side pane: 156 / 184 / 220 px) | `"medium"` |
| `showSeconds` | `true` / `false` for gallery timestamps and generated names | `true` |

Gallery timestamps use local `MM/DD HH:mm:ss`, with a year prefix outside the current year. Turn off seconds for `MM/DD HH:mm`.

### Tools and storage

- **[6 model-visible tools + CLI](docs/guide.md#model-tools-and-cli):** `iris_inspect`, `iris_index`, `iris_sheet`, `iris_overview` (`single` / `fold` / `pages`), `iris_crop`, and `iris_note`. A negotiated MCP Apps session adds 15 App-only tools (21 total), including `iris_app_manage`, backed by a single-file HTML bundle.
- **1:1 regions:** By default (`--pack`), `iris_crop` packs multiple tiles onto PNG sheets up to 2000 × 2000 px without scaling or rotation. Headers stay outside source pixels. Use `pack: false` (CLI: `--no-pack`) for separate PNGs. Read `outputPath` or `cropsDir/file`; record `packedRegions[].region`, not `dst`. MCP tracks `cropEvidence` per delivered region.
- **Immutable Vault v1:** Stores original bytes once in `blobs/` by SHA-256, keeps authoritative provenance and pixel-coordinated notes in `notes/`, and builds a rebuildable `index.json` with separate `thumbs/` and `crops/` cache budgets.
- **Vault location:** IRIS defaults to `~/.agy-iris-vault` after a one-time legacy vault check on Windows. Reveal originals with `explorer.exe`, `open -R` or `xdg-open`.
- **[Pre-warming](docs/guide.md#background-pre-warming):** After host confirmation, `iris_app_prewarm` uses free cache slots for overviews, crops and packed sheets. **Cold ↻** retries the item or its entire group without resending the draft. Set `AGY_IRIS_PREWARM=0` in the MCP server environment to disable pre-warming.
- **Cache limits:** `crops/` defaults to 120 PNGs and 256 MiB including checksums (`AGY_IRIS_MAX_CROP_BYTES`). Settings and Health & Log show the effective limits. Foreground misses render outside the vault lock; thumbnail hits skip the cache lock and directory scan.

### Vault management and recovery

- **Vault controls:** Rename conversations locally, edit titles, summaries, tags and projects, or switch vaults without moving files. **Health & Log** on the full page shows storage and operations, runs read-only verification and lets you clear derived caches separately.
- **Sent history:** Choose **Sent → Clear this chat** for one conversation or **Health & Log → Clear all sent history** for the whole vault. Neither affects the queue, originals or notes.
- **[Deletion](docs/guide.md#vault-controls-and-deletion):** **Quick delete** and **Delete record** open the same preview. Observations, a review level, a custom title or multiple conversations or projects require a second confirmation. Batch deletion skips replaced records and stops if the deletion count changes unexpectedly. Deletion affects **every conversation in this vault**, not the external source file.
- **[Offline recovery](docs/guide.md#recovery-and-troubleshooting):** `node src/cli.mjs verify` checks the vault without writing and returns a JSON report. On `lockReleased:false`, keep the receipt and recover the lock offline. On `HARDLINK_REPAIR_REQUIRED`, stop all access, back up and inspect the vault before running `rebuild-index --repair-links`, then verify again.
- **[Interrupted upgrades](docs/guide.md#interrupted-deployment):** Managed installs through v0.5.4 upgrade without a Vault v1 migration. If replacement stops midway, the installer diagnoses the two renames using the parent directory’s `.tx.json` without replaying them.

## Platform Support

**Windows is verified on real Antigravity Desktop hardware.** GitHub Actions CI runs the Node.js suite (`npm test`), simulated `--target` deployment, and byte-exact `assets/app.html` deterministic build verification across **Windows, macOS, and Linux**; real-world macOS and Linux Desktop testing is welcome via [Issues](https://github.com/MiraCeo/agy-iris/issues) and [PRs](https://github.com/MiraCeo/agy-iris/pulls).

`npm test` runs `test/*.test.mjs`, not the offline Edge scripts. After `npm run build:app`, run `delete-governance.mjs`, `edge-gallery.mjs`, `edge-ux-check.mjs` and `edge-pointer.mjs` separately with Playwright. See the [browser test commands](docs/guide.md#offline-browser-tests).

## Guardrails & Non-Goals

### Architectural guardrails
- **Minimal runtime footprint:** Pure JavaScript with only `jpeg-js@0.4.4` and `pngjs@^7.0.0` at runtime; self-contained `assets/app.html` with no external URLs/CDN, source maps, `localStorage`, or `IndexedDB`.
- **Bundle budget:** `npm test` enforces a `≤ 436 KiB` regression cap and requires `Other vendor: 0 B`. Build-time pruning removes unused SDK and Zod code from the bundle without changing `node_modules`. The zero-write build check requires a byte-exact match and `< 480 KiB`. Local builds warn at 480 KiB and fail above 512 KiB.
- **Strictly local & non-invasive:** No HTTP server, open ports, background daemon, clipboard watcher, binary/DOM patching, per-step blocking hooks, cloud sync, or external OCR/billing APIs.
- **Immutable originals:** Archived blobs are never modified, re-encoded, or silently moved; damaged vaults or configs are reported for explicit recovery rather than overwritten.

### Explicit non-goals
- No model or CLI delete command. Clearing a queue, sent history or a cache never deletes an image record.
- No persistent gallery selection or cross-page batch operations.
- No access to private host APIs or replacement of native composer controls.

## Roadmap

- **Planned image tools:** Fill-ratio–based chunking for wide images and `iris_diff` for image comparisons.
- **Future workflows:** A daemon-free `agy-iris clip` CLI, cross-client reuse, inline verification cards and SEP-1865 `image` blocks when the host supports them.

## Documentation

- [User Guide, CLI & Recovery](docs/guide.md) ([中文手册](docs/guide.zh-CN.md))
- [Full Specification (SPEC.md)](SPEC.md)
- [Empirical Calibration & 323-Run Benchmark Matrix (`Pass^3`)](docs/empirical-calibration.md)

## License

[MIT](LICENSE) · Copyright (c) 2026 MiraCeo
