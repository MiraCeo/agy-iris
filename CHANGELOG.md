# Changelog

Notable changes to [agy-iris](README.md), following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.5.5] - 2026-12-27

### Added

- **Queue grouping:** The side pane suggests one `iris_sheet` call per group of whole images that fit together at 1:1, or one `iris_crop` call for multiple regions of the same image (up to 32 tiles). Each attachment keeps its own reference and label. Matching reads can reuse in-flight pre-warming.

### Changed

- **Sent history:** With a valid host conversation, confirmed lossless `iris_sheet` reads using explicit `refs` and `grid:"pack"` count once per image, including eligible standalone originals. Browsing and equal-cell previews never clear queued items or add to Sent.
- **Deployment:** The runtime includes `src/pack-grouping.mjs`. Upgrades from v0.5.4 (`043594b`) preserve Vault v1, runtime dependencies and all 6 model and 15 App tool input schemas.
- **App bundle:** `assets/app.html` is **442,499 B (432.13 KiB)** with `Other vendor: 0 B`.

### Fixed

- **Queue updates:** Cold groups retry together. Late replies cannot overwrite a newer grouping. Clearing Sent collapses the list and refreshes selection even if another update emptied it first.

## [0.5.4] - 2026-12-27

### Added

- **Visual browsing and comparison:** `iris_sheet` and CLI `sheet` accept up to 25 existing vault references in order or browse by index filters. The default page fits 12 images in a 3×4 grid. Equal-cell previews are for navigation only. MCP supports single-use sheet cursors, including after an empty deep-search page.
- **Cross-image 1:1 packing:** `grid:"pack"` keeps whole images in reading order. Images that cannot share a canvas retain their original blob paths. Confirmed delivery of an exact packed canvas credits each distinct image once. Neither mode consumes queued items or writes sent history.

### Changed

- **Cache and logs:** Sheets share the crop budget. Deleting any image clears all managed multi-image sheets and their checksums. Sheet diagnostics omit image references, paths and titles.
- **Compatibility:** Six model tools and 15 App-only tools (21 total). All 20 existing input schemas, Vault v1 and runtime dependencies are unchanged. Managed upgrade coverage includes v0.5.3 (`1dcc75d`).
- **App bundle:** Only the embedded version changed. `assets/app.html` is **438,608 B (428.33 KiB)** with `Other vendor: 0 B`.

## [0.5.3] - 2026-12-27

### Added

- **Request-based crop IDs:** `iris_crop` returns `idMode: "request-v1"` and a `readId` for every packed or standalone tile. Box or grid cell `#i` becomes `#i.1`, `#i.2`, … when split. Headers print the request ID at twice the size when space permits. `slot` still restarts on each sheet. Compact replies prioritize `dst` for tiles too narrow to print an ID.
- **Note coverage (`verifiedScope` V1):** Single-image `iris_inspect` and `iris_note` reads and write receipts report `none`, `partial`, `full` or `unknown` for the note’s 1:1 claims. An exact rectangle union counts overlaps once. This is independent of `cropEvidence`. Batch inspection omits scope for verified items. The three `noteStatus` values and automatic preview rules are unchanged.

### Changed

- **Reading-Order Packing 2.0:** Crop sheets prefer request order, balance page breaks and use the widest fitting spacing tier. The compact MaxRects layout remains the fallback if ordered packing would increase the number of outputs or distinct files. Packed cache keys use `pk2`; native crops retain their existing keys.
- **Deployment and compatibility:** The runtime includes `src/verified-scope.mjs`. Upgrade coverage now includes v0.5.2 (`c702ec2`) with its history module. Vault v1 and all input schemas for the five model tools and 15 App-only tools are unchanged.
- **App bundle:** Only the embedded version changed. `assets/app.html` is **438,608 bytes (428.328125 KiB)**, below the **436 KiB** cap, with `Other vendor: 0 B`.

## [0.5.2] - 2026-12-26

### Added

- **Local sent history:** After confirmed delivery, IRIS saves per-conversation references to whole images and regions in the vault’s optional `conversation-history.json`. Up to 64 distinct entries per conversation and 256 conversations fit within a 4 MiB limit. Restarting restores history, not queue receipts. The file stores neither image bytes nor chat messages.
- **Clear sent history:** With `historyClear: 1`, **Clear this chat** in the side pane and **Clear all sent history** in Health & Log call the App-only `clearHistory` action with scope `current` or `all`. Both prevent earlier in-flight reads from restoring cleared entries. The `history.clear` log event omits conversation IDs and image references. Clearing history leaves drafts, originals, notes and caches intact.

### Changed

- **Smaller App bundle (Tier 2):** Build-time pruning of unused MCP SDK and Zod code reduced the single-file App from **471.97 KiB to 427.6 KiB**. The integrated bundle with shared receipt validation, focus recovery and bilingual recovery messages is **428.33 KiB**, below the **436 KiB** regression cap. Runtime validation and dependency versions are unchanged.
- **Verification and upgrades:** Read-only `verify` warns on malformed history (`HISTORY_INVALID`) without rewriting it. Only an explicit vault-wide clear can reset a malformed regular file. Deployment includes the new history module, checks all five governance capabilities and protects the history file. Upgrade tests now include v0.5.1 without a Vault v1 migration.

## [0.5.1] - 2026-12-26

### Changed

- **Sent history:** `iris_app_consumption` with `includeHistory: true` returns up to 64 recent whole-image or region reads per vault and conversation. The side pane groups them by image, newest first. One image with N distinct regions has a single card (`本对话已发 (1图·N选区)`, badge `N选区`). **↺ Queue again** adds the full image, even if the model read only regions.
- **Empty queue:** The history toggle stays in place beside the 44px upload strip in `#capture` (▾ / ▴), without a **Queued (0)** tab. Esc collapses history and focuses the toggle.

### Fixed

- **Side pane:** History refreshes and queue changes recover keyboard focus. With drafts queued, switching between **Queued** and **Sent** keeps the standard 216px height stable.
- **Model view:** The prompt starts collapsed in short windows. Resizing the canvas pans an off-screen selection back into view. The prompt’s `pre` leaves room for a horizontal scrollbar and resets to the start when expanded or updated. Region numbers match the queue; unqueued regions show no number. Images without a preview no longer show observation overlays.
- **Keyboard and layout:** Tab and Shift+Tab stay inside the welcome guide, which now explains that the side pane is where you attach images. Display dropdowns regain focus after saving unless you moved it elsewhere. Health & Log uses 8px horizontal cell padding to fit the English log table at 900 × 800.

## [0.5.0] - 2026-12-26

### Added

- **1:1 crop sheets (P1):** By default, `iris_crop` packs two or more boxes or tiles onto PNG sheets up to 2000 × 2000 px using 2D MaxRects-BSSF. External `#1`, `#2`, … headers leave source pixels untouched. Each sheet’s `packedRegions` maps slots to original rectangles, which count separately toward `cropEvidence`. Set `pack: false` for individual PNGs. The CLI accepts `--pack` and `--no-pack`.
- **Crop byte budget (M2):** `AGY_IRIS_MAX_CROP_BYTES` defaults to 256 MiB for managed PNGs and checksums, alongside the 120-file limit. Settings and Health & Log show the effective limits and their sources read-only.

### Changed

- **Foreground rendering (M1):** On a cold miss, IRIS checks the cache under the vault lock, releases it for decoding, rendering, encoding and hashing, then reacquires it to revalidate and publish. A fully cached render needs only the first lock visit.
- **Thumbnail hits (M2):** Valid hits no longer take `thumbs/.cache.lock`, scan the directory or run eviction. Cold writes enforce the current limits. Stale hits refresh recency on Windows as well as macOS and Linux.

## [0.4.8] - 2026-12-26

### Added

- **Side-pane history:** Expand the sent count beside the compact upload strip, or switch between pending and sent items when the queue has drafts. Review and requeue up to 20 recent whole images or regions the model read in this conversation. `iris_app_consumption` returns history on request (`includeHistory: true`) from server process memory only, never `localStorage`.
- **Model View:** In Details, see the model’s route (`direct`, `single`, `fold` or `unsupported`) and copy the prompt as it updates with the selected region. `iris_app_image` with `tier: "model"` reuses a valid overview read-only or renders it in worker memory without writing to `crops/`. Direct and unsupported routes return metadata without a second image transfer.
- **First-run guide:** Learn how to capture images, select regions and manage the gallery. The guide opens automatically only for an empty vault until dismissed. Dismissal sets the optional `onboardingDismissed` flag in schema-v1 `config.json`. Reopen the guide anytime from Settings.
- This changelog, with links to the changes between successive tags.

## [0.4.7] - 2026-12-26

### Added

- Separate Grid size settings (small, medium or large) for the full page and side pane, plus an option to hide seconds in timestamps and generated names.
- Click a selected image’s title after a short pause to rename it. The editor starts with the displayed name.
- **Ctrl+F** / **Cmd+F** for gallery search and macOS shortcuts for folder navigation and deletion review.

### Changed

- Reduced the side pane’s upload area to 44 px when cards are visible and the queue is empty and idle.
- Moved the selection bar to the bottom center so it no longer pushes cards down.

### Fixed

- Kept the selection and scroll position after a rename if the image still matches the current filters.
- Kept List titles visible in narrow panes and context menus open while scrolling.

## [0.4.6] - 2026-12-26

### Changed

- Compacted translations, HTML and CSS at build time, reducing `assets/app.html` from 475,402 to 464,259 bytes.

### Fixed

- Prevented gallery refreshes from discarding an inline rename draft.
- Made CLI `verify` return a JSON report even for a missing vault or an unsafe managed entry.
- Reported `lockReleased: false` when cache cleanup could not release the vault lock.

### Security & Reliability

- Batch deletion now skips replaced records and stops sending confirmations if another pane deletes an image.
- Added end-to-end tests for batch deletion in Edge using the bundled App.

## [0.4.5] - 2026-12-26

### Added

- Multi-selection by dragging a box, Ctrl/Cmd-clicking individual cards or Shift-clicking a range, plus right-click menus for common actions.
- Inline renaming with **F2**, batch tagging and permanent deletion of selected images.
- Drag and drop from the gallery to the side pane queue. Reordering queued items requires no new upload or pre-warming.

### Changed

- A single click selects an image or folder. Double-click or press **Enter** to open it.
- The side pane’s **+** button queues a whole image without changing any queued regions.

## [0.4.4] - 2026-12-26

### Added

- `verify` reports leftover hard links after an interrupted write. Use `rebuild-index --repair-links` to repair them explicitly.
- A size breakdown by component for the App bundle, with a CI limit of less than 480 KiB.

### Changed

- Made `iris_index` lock-free and read-only, even on first use. It reports pending writes or deletions instead of attempting recovery.
- `iris_inspect` now shares one index snapshot across read-only SHA lookups in a batch. Commit status, recovery steps and image paths take priority in the 8,000-byte response.

### Security & Reliability

- The installer now records both directory renames during upgrades so it can diagnose interruptions without replaying the transaction.
- All five model tools now reject unknown arguments. Vault lock timeouts now return `VAULT_BUSY`.

## [0.4.3] - 2026-12-26

### Added

- Links from image Details to the IRIS folders of source and review conversations.
- Copy buttons for the 12-character image ID and the full `ref=<sha256>` reference.

### Changed

- Gallery and `iris_index` searches now require all terms to match across fields. Results that match every term in titles or tags rank highest.

### Fixed

- Removed a redundant full-image RGBA buffer allocation during PNG encoding.

## [0.4.2] - 2026-12-26

### Added

- **Quick delete** on gallery cards opens the same deletion preview as **Delete record** in the viewer.

### Changed

- Replaced typed IDs with one confirmation for ordinary deletions. A second step applies to reviewed images, images with custom titles and those shared across conversations or projects.
- Standardized Grid cards at 200 px in both views, with 4:3 image thumbnails, format labels, pixel dimensions and usage counts.
- Moved the **Cold** retry button to the lower left so it no longer covers the center of the thumbnail.

## [0.4.1] - 2026-12-26

### Added

- A refresh button beside the address bar that reloads only the current view.

### Changed

- Replaced the Settings and Health & Log drawers with dedicated pages. The side pane opens Settings in its own view.
- Back navigation restores viewer zoom, pan, selection and unsaved edits, as well as the gallery page and scroll position.
- Replaced hash suffixes on generic clipboard and screenshot names with stable timestamps across the gallery, viewer, queue and composer.

## [0.4.0] - 2026-12-26

### Added

- Vault-local conversation aliases and manual editing of image titles, summaries, tags and projects. Model updates preserve user-written summaries.
- App-only permanent deletion with an impact preview and confirmation by 12-character image ID. Deletion applies across the vault and leaves the external source file untouched.
- **Health** controls to clear cached crops, thumbnails or both without deleting originals or notes.
- Coverage checks for `verified-1:1` observations. Missing crop evidence shows as `unverified` but does not block saving.

### Security & Reliability

- After an interrupted deletion, `rebuild-index` preserves an intact record or finishes cleanup if the vault copy was already removed.

## [0.3.2] - 2026-12-25

### Added

- Queue badges for **Warming**, **Ready**, **Cold fallback** and **Direct**, with a manual retry for cold items.
- Crop cache usage in Health, including how many entries are within the five-second protection window.
- `ref`, `source`, `cached` and `strategy` fields in the operation log.

### Changed

- Gave generic screenshots readable composer labels with a short ID and dimensions, capped at 60 Unicode code points.
- Made opening Health and running App verification read-only.

### Fixed

- Corrected Windows deployment checks when short 8.3 paths and long paths refer to the same directory.

## [0.3.1] - 2026-12-25

### Added

- Background pre-warming of overviews and 1:1 selections after the host accepts an attachment. It uses only free cache slots and can be disabled with `AGY_IRIS_PREWARM=0`.
- CI on Windows, macOS and Linux to run the test suite, simulate installation and compare App builds byte for byte.

### Changed

- Refined model guidance on when a folded overview is enough and how to preserve the requested box when cropping.
- Expanded the [calibration report](docs/empirical-calibration.md) with results from the 15-tier `Pass^3` pre-warming study.

## [0.3.0] - 2026-12-25

First public open-source release, licensed under [MIT](LICENSE).

### Added

- English and Simplified Chinese interfaces, READMEs and user guides.
- Settings for the vault directory, language and hover preview delay.
- Support for revealing originals in the macOS and Linux file managers as well as Windows Explorer.

### Changed

- Adopted `~/.agy-iris-vault` as the cross-platform default, with a one-time check for an existing legacy vault on Windows.

## [0.2.5] - 2026-12-24

### Added

- An **Overview** album with optional grouping by date, project or file size.
- A folder address bar with back, forward and up controls, plus a shortcut to the current conversation in the side pane.

### Changed

- Unified both views around **Folders** and **Overview** tabs. Each tab retains its own search, filters, page and scroll position.

## [0.2.4] - 2026-12-24

### Added

- Previews after hovering over an image or queue thumbnail for 400 ms.

### Changed

- Kept capture, search and navigation visible while results scroll independently, falling back to page scrolling in short windows.
- Made List rows more compact and kept row actions visible.

## [0.2.3] - 2026-12-24

### Added

- Virtual project and conversation folders that organize images without moving the originals.
- Folder sorting by activity, image count or name, and image sorting by date, size, name or resolution.
- Resumable observation search scoped to a folder or conversation, with an option to search the whole vault.

## [0.2.2] - 2026-12-24

### Changed

- Redesigned the side pane queue as an expandable filmstrip with stable region numbers.
- Cleared matching items after successful model reads in the same conversation without rewriting the draft. A late read cannot remove a requeued item.

### Fixed

- Stopped waiting for Windows Explorer to exit when revealing an original.

## [0.2.1] - 2026-12-24

### Added

- Field selection, date filters and a `stats: true` option for vault totals in `iris_index`.
- Opt-in observation search with limits on how much note data each request scans.

### Changed

- `iris_index` now returns compact pages of up to 8,000 UTF-8 bytes. Pass `nextCursor` as `cursor` to continue.

## [0.2.0] - 2026-12-24

### Added

- **IRIS Vault**, an Antigravity MCP App with a side pane for capture and a full-page gallery.
- Lossless uploads by drag and drop, paste or file picker, in 512 KiB chunks for images up to 100 MiB.
- Conversation-specific queues for up to eight whole images or selected regions, attached as composer pills.
- A dedicated `thumbs/` cache that does not consume the model's crop budget, plus bounded JSONL operation logs.

## [0.1.3] - 2026-12-24

### Security & Reliability

- Recorded pending vault writes so recovery can finish interrupted commits without appending observations twice.
- Verified v4 cache entries against their digests before reuse.
- Preserved individual failures in truncated batch inspection results.
- Enforced PNG and JPEG decoding limits while still allowing oversized originals to be archived by streaming.
- Added deployment locks and file manifests to prevent upgrades from overwriting local changes.

## [0.1.2] - 2026-12-24

### Added

- Folded overviews for tall or wide images. Automatic layout chooses between `single` and `fold`.
- An explicit `pages` layout that scales by the short edge for sequential reading.

### Changed

- Applied Paeth filtering to generated PNGs while preserving transparency and leaving originals untouched.

### Security & Reliability

- Backed up the existing installation before in-place Windows upgrades so failed updates can roll back.

## [0.1.1] - 2026-12-24

### Added

- Batch submission of up to 32 observations per image in a single `iris_note` call.

### Changed

- When inspecting one eligible large image, `iris_inspect` now returns the overview path without a second call.
- Added rational scaling and continuous area sampling alongside integer downscaling to fit overviews within 2,000 px.

## [0.1.0] - 2026-12-23

### Added

- A local vault that deduplicates immutable originals by SHA-256 and keeps provenance and pixel-based observations in separate notes.
- A CLI and five stdio MCP tools for inspecting images, searching the index, generating overviews, cropping and managing notes.
- Overviews with pixel rulers and 1:1 crops for supported PNG and JPEG images.

### Security & Reliability

- Serialized vault writes with a lock and provided `verify` and `rebuild-index` for non-destructive checks and recovery.

[0.5.4]: https://github.com/MiraCeo/agy-iris/compare/v0.5.3...v0.5.4
[0.5.3]: https://github.com/MiraCeo/agy-iris/compare/v0.5.2...v0.5.3
[0.5.2]: https://github.com/MiraCeo/agy-iris/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/MiraCeo/agy-iris/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/MiraCeo/agy-iris/compare/v0.4.8...v0.5.0
[0.4.8]: https://github.com/MiraCeo/agy-iris/compare/v0.4.7...v0.4.8
[0.4.7]: https://github.com/MiraCeo/agy-iris/compare/v0.4.6...v0.4.7
[0.4.6]: https://github.com/MiraCeo/agy-iris/compare/v0.4.5...v0.4.6
[0.4.5]: https://github.com/MiraCeo/agy-iris/compare/v0.4.4...v0.4.5
[0.4.4]: https://github.com/MiraCeo/agy-iris/compare/v0.4.3...v0.4.4
[0.4.3]: https://github.com/MiraCeo/agy-iris/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/MiraCeo/agy-iris/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/MiraCeo/agy-iris/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/MiraCeo/agy-iris/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/MiraCeo/agy-iris/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/MiraCeo/agy-iris/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/MiraCeo/agy-iris/compare/v0.2.5...v0.3.0
[0.2.5]: https://github.com/MiraCeo/agy-iris/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/MiraCeo/agy-iris/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/MiraCeo/agy-iris/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/MiraCeo/agy-iris/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/MiraCeo/agy-iris/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/MiraCeo/agy-iris/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/MiraCeo/agy-iris/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/MiraCeo/agy-iris/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/MiraCeo/agy-iris/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/MiraCeo/agy-iris/tree/v0.1.0
