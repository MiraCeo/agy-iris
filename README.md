English · [简体中文](README.zh-CN.md)

# agy-iris v0.5.3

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

## What changed in v0.5.3

- **Follow the request across sheets.** `iris_crop` prefers reading order when it fits in no more images than compact packing. Match the printed ID to `readId` in the [crop receipt](docs/guide.md#reading-a-crop-receipt), not the sheet-local `slot`. If box 2 splits into `#2.1` and `#2.2`, the next box is still `#3`, even when a denser layout reorders tiles.
- **Check what a note covers.** Single-image `iris_inspect` and `iris_note` report [`verifiedScope`](docs/guide.md#checking-note-coverage) for `verified-1:1` observations. A note about one corner need not cover the whole image. For gaps, request an overview or crop the target at 1:1. Scope describes recorded regions, not proof of pixel delivery.

## What changed in v0.5.2

- **Pick up where you left off.** Reopen **Sent** in the same conversation after restarting. IRIS saves references to recent model reads in the local vault’s `conversation-history.json`, not copies of images or chat messages.
- **Clear sent history separately.** In **Sent**, choose **Clear this chat**. For every conversation in this vault, use **Health & Log → Clear all sent history** on the full page. Neither action changes the queue, originals or notes. [How sent history works](docs/guide.md#reuse-sent-items-1a).
- **Smaller App.** Tier 2 build-time pruning removes unused SDK and Zod code from the single HTML file. The new regression budget is **436 KiB**.

## What changed in v0.5.1

- **One history card per image.** The side pane groups up to 64 recent model reads in this conversation. **Sent (1 img · 2 areas)** means one image with two distinct regions. **↺ Queue again** adds the full image. With an empty queue, toggle history beside the 44 px upload strip or press Esc to close it and return focus to the toggle.
- **Model view.** Short windows start with the prompt collapsed. The viewer brings off-screen selections back into view after layout changes and uses the queue’s region numbers.
- **Keyboard and layout.** Tab stays inside the welcome guide, display settings restore focus after saving, and the English Health & Log table fits a 900 × 800 window.

## What changed in v0.5.0

- **Read several regions at 1:1.** With two or more boxes or tiles, `iris_crop` uses 2D packing to fit them onto PNG sheets up to 2000 × 2000 px, without scaling or rotation. Numbered headers (`#1`, `#2`, …) sit outside the source pixels. Use `pack: false` for separate PNGs (CLI: `--no-pack`; `--pack` is the default).
- **Map each crop back to the original.** Read `outputPath` or `cropsDir/file`. For notes, use `packedRegions[].region`, not the sheet coordinates (`dst`). MCP tracks `cropEvidence` for each delivered region, not the rectangle enclosing them all.
- **Shorter locks and a cache byte budget.** On a foreground miss, IRIS checks the cache under lock, renders outside the vault lock, then rechecks and publishes under lock. Thumbnail hits neither take `.cache.lock` nor scan `thumbs/`. Managed PNGs and checksums in `crops/` now share a **256 MiB** budget (`AGY_IRIS_MAX_CROP_BYTES`) alongside the default limit of 120 PNGs. Settings and Health & Log show the effective limits read-only.

## What changed in v0.4.8

- **Sent history (1A).** The optional `includeHistory: true` on `iris_app_consumption` introduced access to recent model reads for this vault and conversation. Before v0.5.2, history was available only in server memory.
- **Model view (2A).** In Details, see how the model will read the image: original (`direct`), single or folded overview (`single` / `fold`), or path and metadata only (`unsupported`). `iris_app_image` with `tier: "model"` reuses a valid overview read-only or renders it in worker memory, never writing to `crops/`. The prompt updates live with your region of interest (ROI). Use **Copy text** to copy it.
- **Welcome guide (3A).** The guide opens automatically only for an empty vault. Dismissing it saves `onboardingDismissed: true` in `config.json` v1 (optional, default `false`). Reopen it from **Settings → Interface & Display → Show welcome guide again**.

## What changed in v0.4.7

- **Rename in place.** Select one image, pause, then click its title again, or press **F2**. The editor starts with the displayed title. Saving restores the scroll position and selection for cards still in the results. Double-click still opens the image.
- **More room to browse.** Choose a centered, fixed-width S/M/L Grid separately for each view. List keeps titles visible below 320 px, even in a 260 px pane. The selection bar sits at the bottom center without pushing cards down, and notifications appear above it. Right-click menus stay open while you scroll.
- **Side pane.** With cards or sent history and an idle, empty queue, the upload area shrinks to 44 px. With items queued, the upload area and tray share a fixed height (216 px, or 194 px in short windows). In Grid and Overview, hover or focus a card to reveal its **＋** queue button (`.tile-queue`); queued numbers stay visible.
- **Gallery shortcuts.** **Ctrl+F** / **Cmd+F** selects the search text. In Folders, use **Alt+←/→/↑** or **Cmd+[**, **Cmd+]**, **Cmd+↑** for back, forward and up. **Delete** or **Cmd+Backspace** opens the deletion preview. These shortcuts leave text editing alone.

### Display settings · `config.json` v1

In **Settings → Interface & Display**, changes apply immediately. v0.4.7 reads v0.4.6 files without migration and uses these defaults for missing fields:

| Optional field | Values | Default |
| --- | --- | --- |
| `gridSizeGlobal` | `"small"`, `"medium"`, `"large"` (full page: 168 / 200 / 248 px) | `"medium"` |
| `gridSizeAux` | `"small"`, `"medium"`, `"large"` (side pane: 156 / 184 / 220 px) | `"medium"` |
| `showSeconds` | `true` / `false` for gallery timestamps and generated names | `true` |

Gallery timestamps use local `MM/DD HH:mm:ss`, with a year prefix outside the current year. Turn off seconds for `MM/DD HH:mm`.

## What changed in v0.4.6

- **Batch deletion:** The App skips records replaced since selection and stops sending confirmations if another pane changes the deletion count. Check the summary for deleted, failed, skipped and pending items before reviewing the remaining records.
- **Read-only verification:** `node src/cli.mjs verify` now returns a JSON report even when a configured vault is missing or a managed entry is unsafe. If cache cleanup reports `lockReleased:false`, keep the receipt and [recover the lock offline](docs/guide.md#recovery-and-troubleshooting) before taking further action.
- **Smaller App:** The build compacts bilingual messages, static HTML and internal CSS variables without modifying the MCP Apps SDK or Zod. Vault v1 and `config.json` v1 need no migration.

## What changed in v0.4.5

- **Click to select, double-click to open.** In both the side pane and full page, a single click selects an image or folder without opening it or sending anything. Double-click or press **Enter** to open it. Selected image titles expand in Grid and List, and appear as floating labels in Overview.
- **Queue separately.** In the side pane, click **＋** on an image to queue it, or click its number to remove it without changing queued regions. Drag images into the queue and drag queued items to reorder them. The limit is still eight items per conversation.
- **Work with multiple cards.** Ctrl/Cmd-click to toggle cards, Shift-click for a range, or drag from empty space to draw a selection. Right-click for actions, use **F2** to rename, or use the selection bar to add tags or review a permanent deletion. A photo in several projects is processed only once. [Gallery shortcuts](docs/guide.md#selecting-and-opening-cards).

## What changed in v0.4.4

- **Vault recovery:** On `HARDLINK_REPAIR_REQUIRED`, stop writers and back up the vault before explicitly repairing links with `rebuild-index --repair-links`. Normal reads never repair them.
- **Batch inspection:** `iris_inspect` reuses an index snapshot for read-only SHA lookups in the same batch. Within 8,000 UTF-8 bytes it prioritizes commit status and routing information over long descriptions. The operation log counts image `bytes` before truncation.
- **Read-only search:** `iris_index` is lock-free and makes zero disk writes, even on first use. If a pending write or delete intent is present (`PENDING_RECOVERY` / `DELETE_PENDING`), wait for an active writer to finish or run offline recovery; lock-acquiring write/render operations return `VAULT_BUSY` on lock timeout. Tool schemas reject unknown arguments (`additionalProperties: false`).
- **Interrupted upgrades:** Replacing an existing directory journals both renames in a parent-directory `.tx.json`. After an interruption, the installer diagnoses the files on disk without replaying the transaction, even if the target is missing. See [offline recovery](docs/guide.md#interrupted-deployment).

## At a glance

- **Immutable Vault v1:** Stores original bytes once in `blobs/` by SHA-256, keeps authoritative provenance and pixel-coordinated notes in `notes/`, and builds a rebuildable `index.json` with separate `thumbs/` and `crops/` cache budgets.
- **Workspace navigation:** Open Settings or Health & Log from a zoomed image. Back restores your selection, pan, zoom and unsaved edits. Returning to the gallery preserves the page and scroll position. Use the refresh button beside the address bar to reload just the current view.
- **Search:** The App and `iris_index` split queries on whitespace, require **all** terms (AND), and rank hits by relevance tier. Try `invoice April` instead of searching twice.
- **Trace an image:** In Details, open a source or review conversation’s IRIS folder, or copy its exact ID. **Unlinked local images** appears only if no source or observation links the image to a conversation. **Copy short ID** copies the first 12 SHA-256 characters (`shortId`); **Copy ref=** copies `ref=` plus the full hash.
- **Vault controls:** Rename conversations locally, edit titles, summaries, tags and projects, or clear derived caches without changing originals. Notes distinguish delivered 1:1 crop coverage from unverified coverage. Managed installs through v0.5.2 can upgrade without converting Vault v1.
- **Tiered deletion:** **Quick delete** on an image card and **Delete record** in the viewer open the same preview. Confirm once for an ordinary record. Observations, a review level, a custom title, or multiple conversations or projects trigger a second confirmation. Deletion affects **every conversation in this vault**, not the external source file. [Deletion and recovery](docs/guide.md#vault-controls-and-deletion).
- **IRIS Vault UI (Side Pane & Full Page):** Drop, paste (`Ctrl+V`), or pick images up to 100 MiB. Queue up to 8 whole images or regions per conversation in the side pane. For a region, draw the box and click **Attach selection**. Browse by Folders or Overview album groups (date, project, size); inspect originals with pan/zoom/EXIF controls.
- **Settings:** The full page groups Vault, Cache & Storage and Interface & Display in a sidebar. The side pane stacks the same groups. Set the language, hover delay, card sizes and time precision here. Switching vaults never moves files.
- **5 model-visible tools + CLI:** `iris_inspect`, `iris_index`, `iris_overview` (`single` / `fold` / `pages`), `iris_crop`, and `iris_note`. A negotiated MCP Apps session adds 15 App-only tools (20 total), including `iris_app_manage`, backed by a single-file HTML bundle.
- **Grid cards:** Folders and images share a width within each view, with 12 px gaps. Image corners show queue controls in the side pane, actions, review level (if any) and pixel dimensions. A format pill shows the actual image type; the next line pairs the timestamp or file size with **Used n×** (`seenCount`). Overview keeps its compact square tiles.
- **Readable names:** Explicit titles take priority. A PNG named `011.png` appears as `011` with a **PNG** pill. Generic names become labels like `Clipboard 12-24 16:00:00` in the gallery and viewer. Queue and composer labels retain filename extensions and add dimensions to generic labels. Composer labels stay within 60 Unicode code points.
- **Pre-warming:** After host confirmation, `iris_app_prewarm` uses free cache slots for a large image’s default overview or a full 1:1 selection. Click **Cold ↻** at the bottom left to retry without covering the thumbnail. Set `AGY_IRIS_PREWARM=0` in the MCP server environment to disable it.
- **Health & Log (full page):** Review storage, clear caches or sent history independently, and check the operation log. Viewing and verifying are read-only. Opening this page from Settings takes you to the maintenance controls without clearing anything.
- **Cross-platform defaults:** Defaults to `~/.agy-iris-vault` (with a one-time Windows check for the legacy vault), plus cross-platform file reveal (`explorer.exe`, `open -R`, `xdg-open`).

## Platform Support

**Windows is verified on real Antigravity Desktop hardware.** GitHub Actions CI runs the Node.js suite (`npm test`), simulated `--target` deployment, and byte-exact `assets/app.html` deterministic build verification across **Windows, macOS, and Linux**; real-world macOS and Linux Desktop testing is welcome via [Issues](https://github.com/MiraCeo/agy-iris/issues) and [PRs](https://github.com/MiraCeo/agy-iris/pulls).

`npm test` runs `test/*.test.mjs`, not the offline Edge scripts. After `npm run build:app`, run `delete-governance.mjs`, `edge-gallery.mjs` and `edge-pointer.mjs` separately with Playwright. See the [browser test commands](docs/guide.md#offline-browser-tests).

## Guardrails & Non-Goals (v0.5.3)

### Architectural guardrails
- **Minimal runtime footprint:** Pure JavaScript with only `jpeg-js@0.4.4` and `pngjs@^7.0.0` at runtime; self-contained `assets/app.html` with no external URLs/CDN, source maps, `localStorage`, or `IndexedDB`.
- **Bundle budget:** `npm test` enforces a `≤ 436 KiB` regression cap for v0.5.3 and requires `Other vendor: 0 B`. Tier 2 changes only the bundle, not `node_modules`. The zero-write build check requires a byte-exact match and `< 480 KiB`. Local builds warn at 480 KiB and fail above 512 KiB.
- **Strictly local & non-invasive:** No HTTP server, open ports, background daemon, clipboard watcher, binary/DOM patching, per-step blocking hooks, cloud sync, or external OCR/billing APIs.
- **Immutable originals:** Archived blobs are never modified, re-encoded, or silently moved; damaged vaults or configs are reported for explicit recovery rather than overwritten.

### Explicit non-goals in v0.5.3
- No model or CLI delete command. Clearing a queue, sent history or a cache never deletes an image record.
- No persistent gallery selection or cross-page batch operations.
- No access to private host APIs or replacement of native composer controls.

## Roadmap

- **`v0.5.3` (current):** Reading-Order Packing 2.0, request-based crop IDs and `verifiedScope` V1 for notes.
- **`v0.5.2`:** Persistent local sent history, per-chat and vault-wide clearing, and a smaller App bundle.
- **`v0.5.1`:** Per-image history, compact Model view and keyboard focus fixes.
- **`v0.5.0`:** 1:1 multi-region packing, shorter render locks and a byte budget for derived images.
- **`v0.4.8` (final v0.4.x feature release):** Sent history, Model view and a first-run guide.
- **`v0.4.7`:** Desktop gallery refinements, compact upload bar and independent display settings.
- **`v0.4.6`:** Batch deletion checks, structured verification reports, cache lock recovery and a smaller App bundle.
- **`v0.4.5`:** Desktop gallery selection, keyboard shortcuts, context menus, batch actions and queue reordering.
- **`v0.4.4`:** Explicit hard-link repair, batch inspection improvements, zero-write search, deployment crash diagnostics and bundle attribution. No UI changes.
- **`v0.4.3`:** Multi-term search and relevance ranking within the 8,000-byte `iris_index` budget, plus IRIS folder navigation and image references in Details.
- **`v0.4.2`:** Tiered confirmation, gallery Quick delete, responsive toolbars, fixed-width cards and unobtrusive queue retries.
- **Future ideas (not in v0.5.3):** Zero-daemon `agy-iris clip` CLI, inline verification cards, cross-client reuse, and SEP-1865 `image` block support when available in the host.

## Documentation

- [Changelog](CHANGELOG.md)
- [User Guide, CLI & Recovery](docs/guide.md) ([中文手册](docs/guide.zh-CN.md))
- [Full Specification (SPEC.md)](SPEC.md)
- [Empirical Calibration & 323-Run Benchmark Matrix (`Pass^3`)](docs/empirical-calibration.md)

## License

[MIT](LICENSE) · Copyright (c) 2026 MiraCeo
