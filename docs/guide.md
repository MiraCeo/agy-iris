English · [简体中文](guide.zh-CN.md) · [Back to README](../README.md)

# agy-iris v0.4.1 — User Guide, CLI & Recovery

This document covers day-to-day usage of **IRIS Vault**, settings and vault resolution rules, model tools, CLI examples, local architecture, and offline recovery. For full protocol contracts, see [SPEC.md](../SPEC.md).

## Using IRIS Vault

- **Side pane (`updateModelContext` available):** drop, paste (`Ctrl+V`), or pick images (up to 100 MiB each, streamed in 512 KiB chunks with SHA-256 verification). Click a card to add/remove the whole image; open **Details** and Shift-drag (or use Box Select) to queue a 1:1 region. Up to 8 whole images or regions can be queued per conversation; clearing the queue never deletes originals. After the model reads a queued item in the same conversation, the side pane silently clears delivered items without rewriting the composer input.
- **Full page:** opens **Folders** at the vault root, or switch to **Overview** to browse the whole collection grouped by date, project, or size (or ungrouped). Search metadata first, then enable observation-text search when needed. Open **Health & Log** to inspect storage, `crops/` slot occupancy (`used / limit`) and 5-second protection counts, warnings, and recent operations (annotated with zero-privacy `ref`, `source`, `cached`, `strategy` tags); both Health summary and on-demand App verification are strictly zero-write.
- **Viewer:** defaults to pan mode. Scroll to zoom around the pointer, drag to pan, or hold `Shift` to draw a region. Compare overview (`overview`) and verified (`verified-1:1`) bounding boxes against observations. Reveal originals in the OS file manager on Windows (`explorer.exe`) and macOS (`open -R`), or open the containing directory on Linux (`xdg-open`). Copy the raw path from Details if no launcher is available.

### Moving between pages

Use **Back** to retrace your steps. For example, open Settings from an image, then choose **Cache & Storage → Open Health & Log →**. Back once restores your settings category and directory draft; Back again restores the viewer's zoom, pan, selected region or observation, scroll position and unsaved metadata. Back from the viewer restores the gallery page without reloading it. Selecting an earlier page in the top bar returns directly to it, without creating a loop.

- **Esc / Alt+←:** dismiss a hover preview first. An open dialog handles its own keys. Otherwise clear the viewer selection or close the gallery filters before going back a page. In Folders, Alt+← then goes back through folder history.
- **Refresh current view** beside the address bar reloads the active folder or search from its first page. It does not recheck the host, read settings, poll consumption or resubmit attachments. The top-bar refresh also checks the host and is available only in the gallery and viewer.
- **Rename:** hover a conversation folder in grid view or tab into it to reveal the pencil. On touch devices and in list view it stays visible.
- **Image labels:** a user title, AI title or meaningful filename takes precedence. Generic names such as `image.png` become **Clipboard** or **Screenshot** plus local time and dimensions. Time comes from the first archive date, then file modification time; missing time is omitted. A selection uses its own dimensions. Composer labels have a 60-code-point limit. Original names and model instructions are unchanged.

## Vault controls and deletion

These controls appear only when the connected server advertises them. Servers before v0.4.0 and sessions using `IRIS_APP_HTML` hide them. The model has no delete tool.

- **Folders → Rename conversation:** set a vault-only alias (up to 80 characters). Clear it to restore automatic naming. The conversation ID and host title stay unchanged.
- **Image details → Edit:** replace the user title, summary, tags or projects. A saved nonempty summary is protected from model updates until you clear it. Truncated fields are read-only. If another editor saved first, reload and review before saving again.
- **Full page → Health & Log → Clear cache:** choose crops, thumbnails or both. Check the counts of cleared, protected, active, unsafe and failed entries. This skips recent files and never removes a note or original. Settings and Health show the effective limits and their sources.
- **Viewer → Delete record:** review the 12-character prefix, dimensions, bytes, both titles, filenames, projects, conversation IDs and aliases, and source and observation counts. Type the prefix exactly, then choose **Delete permanently**. Cancel has initial focus. This removes the archived image, its note and its managed caches for **every conversation in this vault**, not the file you imported from outside the vault. Whole images and regions are removed from all local drafts. If composer sync fails, retry the queue update, not deletion.

The preview expires after 120 seconds. If it expires, the record changes, or a confirmation is busy, review a fresh preview. Oversized previews cannot be confirmed. Wait for the five-second crop protection window, or explicitly check **Force skip 5s crop protection window**. It starts unchecked and never overrides foreground model work, uploads, pending commits or unsafe files. Nothing retries deletion automatically.

The queue checks for deletions in other panes on open, resume and before sending. Reimporting the same image does not restore an old selection.

## Background pre-warming

Once the host has accepted the attachment and the side pane has recorded its read baseline, the App can prepare the same files the model would request. It waits for uploads and receipt checks to settle. Opening the viewer keeps queued work; removing an item, clearing the queue or switching conversations or vaults withdraws the corresponding requests.

- **Whole image:** prepare the default `auto` overview for eligible images over 2000 px on the long edge unless already marked `verified-1:1`. It uses `AGY_IRIS_OVERVIEW_MAX_SIDE` and never generates pages automatically.
- **Selection:** prepare the entire 1:1 box, even on a small or verified image. A 1900×900 selection becomes two overlapping tiles, not a center crop like the viewer’s local preview.

Pre-warming uses free `crops/` slots only. A full cache, unsupported image or failed background job leaves the normal foreground read available. When both sides negotiate `_meta["agy-iris/prewarm-result"]: 1`, queued cards show a lightweight bottom-left status badge (**Warming / Ready / Cold fallback / Direct**) and an explicit **Retry prewarm** button on cold fallback (without editing the composer or auto-retrying). Pre-warming never changes the original, notes, counts, composer text or read status. To turn it off, set **`AGY_IRIS_PREWARM=0`** in the MCP server environment and restart the server. This is not a Settings or `config.json` field.

## Settings and vault path resolution

Open **⚙ Settings**. On the full page, choose **Vault**, **Cache & Storage** or **Interface & Display**. The side pane stacks these groups in one column. While away from the gallery, new uploads from paste, drop and the file picker are ignored; transfers already underway continue.

**Open Health & Log →** is a full-page shortcut, not a clear command. It focuses cache maintenance. Scroll the left column to reach every action and the verification report. On the right, filters apply to loaded rows; **Load more** continues the same snapshot. The log scrolls below its sticky header. Narrow or very short windows stack the columns. The page loads on first entry and has its own refresh. Visiting Settings and returning preserves log filters, position and cursor without restarting verification.

Leaving Settings cancels directory checks and clears creation confirmation. After a detour to Health, preview the preserved path again before switching. Leaving Settings via Back ends the edit: reopening reads current preferences. Wait for a save to finish before navigating. A successful vault switch starts in the new gallery with no previous viewer or draft.

The three preferences are:

1. **Vault directory:** enter an absolute path and preview it. Choose an existing Vault v1 directory, an empty directory, or explicitly confirm creating a missing one. Use a local filesystem supporting hard links. Finish uploads, resolve pending receipts, and send or clear drafts before switching. Switching reloads the gallery and **never moves or copies archived files**.
2. **Language:** follow host (`zh*` → Chinese, otherwise English), 简体中文, or English. Switching language preserves drafts.
3. **Hover preview delay:** Off, 200, 400 (default), or 800 ms.

The CLI, MCP server, and App share `~/.agy-iris/config.json`. Set `AGY_IRIS_CONFIG` to an absolute file path to isolate configuration. Vault resolution order (highest priority first):

1. Explicit `--vault` CLI flag or model tool `vaultDir`.
2. `AGY_IRIS_VAULT` environment variable (vault selection becomes read-only in Settings).
3. Saved `vaultDir` in the config file.
4. On Windows only, a one-time check for the legacy vault.
5. `~/.agy-iris-vault` on all platforms.

Temporary overrides are never persisted. On first unoverridden run, Windows records its legacy or home-vault choice even if language preferences already exist. The installer never adopts archives; damaged legacy vaults or unavailable configured vaults are reported instead of silently replaced.

## Model tools and CLI

| Model-visible tool | Purpose |
| --- | --- |
| `iris_inspect` | Archive local paths (1–20 items) or inspect references. Reuse a verified note before reading pixels. |
| `iris_index` | Find past images by metadata, `[since, until)` time range, or observation text. Continue with `nextCursor` until `null`. After deletion, restart an expired query (`CURSOR_EXPIRED`). |
| `iris_overview` | Build a `single` overview, a multi-column `fold` navigation canvas, or ordered `pages` for long images. |
| `iris_crop` | Read 1:1 native-resolution regions (boxes or grid, max 32 tiles) in unrotated original pixel coordinates. |
| `iris_note` | Read a note or batch-append 1–32 observations with evidence level (`overview` / `verified-1:1`) and coordinates. |

```sh
node src/cli.mjs inspect ./table.png --project report
node src/cli.mjs index --project report
node src/cli.mjs overview SHORT_ID --layout fold --overlap 120
node src/cli.mjs crop SHORT_ID --box 0,0,640,360
node src/cli.mjs verify
```

Use the returned `shortId` in place of `SHORT_ID`. Only original pixels or pixel-exact derivatives qualify for `verified-1:1`. JPEG and non-interlaced 8-bit PNG support local pixel operations within decode budgets (≤64 MP, ≤100 MiB); other supported originals can still be archived.

Stop if the overview is legible for the task. A fold is navigation only, never 1:1 evidence. Request `layout:"pages"` for continuous reading or use `iris_crop` for unclear details and required 1:1 checks. Keep supplied boxes exact; for new boxes, group nearby targets with generous margins.

For images that cannot be read losslessly in one pass, a new `verified-1:1` observation carries `cropEvidence`: `covered` means the server delivered matching 1:1 crops or pixel-exact page cores for that area in the same session and conversation within 15 minutes. `unverified` means coverage could not be established. Neither proves that a claim is correct, and missing evidence does not block saving.

## Local architecture & build

- Pure JavaScript with only `jpeg-js@0.4.4` and `pngjs@^7.0.0` at runtime.
- Stdio MCP (`src/mcp-entry.mjs`) exposes 5 model tools; a negotiated MCP Apps (`2025-11-25`) session adds 15 App-only tools (20 total, including `iris_app_manage`) and `ui://iris/app.html`. The App calls `iris_app_prewarm` only if `iris_app_open` advertises `_meta["agy-iris/prewarm"]: 1`, and requests terminal per-item status only if `_meta["agy-iris/prewarm-result"]: 1` is also advertised. Older v0.3.0/v0.3.1 servers degrade cleanly.
- `app/` compiles via `npm run build:app` into a single self-contained `assets/app.html` (`≤512 KiB`, no CDN, source maps, `localStorage`, or `IndexedDB`). Override locally only when debugging via `IRIS_APP_HTML`.
- Vault v1 layout: `blobs/` (immutable originals), `notes/` (authoritative JSON), `index.json` (rebuildable projection), `thumbs/` (default 500 items / 128 MiB via `AGY_IRIS_MAX_THUMBS`, `AGY_IRIS_MAX_THUMB_BYTES`), and `crops/` (separate budget via `AGY_IRIS_MAX_CROPS`). Conversation aliases and cache/deletion counters are stored separately in `conversation-aliases.json` and `.iris-generations.json`.

## Recovery and troubleshooting

- **Version notice or missing Settings:** restart Antigravity Desktop to load the matching MCP server. Older servers still serve the gallery, viewer, and uploads; unsupported Settings stay hidden.
- **Settings conflict or invalid config:** reopen Settings after a concurrent edit. Back up malformed or newer-schema config files before repairing them. Reconnect disconnected storage or pick the intended vault in Settings.
- **Uncertain upload status:** click **Check archive status** on the upload row to re-verify the same upload ID without re-uploading or duplicating counts. On `VAULT_BUSY`, wait for other writers or verification to finish. `UPLOAD_RECEIPT_STALE` means the old receipt no longer proves that record exists. It cannot reattach a later import.
- **Index drift:** stop all writers and back up the vault. Run `node src/cli.mjs verify`. If originals and notes are intact while `index.json` is missing or stale, run `node src/cli.mjs rebuild-index` and verify again. Never delete `.pending/` manually; remove stale `.vault.lock` offline only after all CLI/MCP processes have stopped.
- **Interrupted deletion:** `DELETE_PENDING` blocks normal reads. Stop all writers, back up the vault, resolve stranded locks offline, then run `node src/cli.mjs verify` → `node src/cli.mjs rebuild-index` → `node src/cli.mjs verify`. Verification is read-only. Rebuild preserves an intact pair or finishes cleanup after the original was removed. If `deleteCommitted:true`, **do not repeat the delete**, even with `pendingRecovery:true`. On `DELETE_RECOVERY_REQUIRED`, preserve the scene and reconcile it with a backup; do not discard the index or intent.
- **Upgrade & interrupted deployment:** managed installs (`v0.1.3`, `v0.2.0`–`v0.2.5`, `v0.3.0`–`v0.3.2`, `v0.4.0`) can upgrade without a vault migration; modified or unmanaged files block replacement. If an interrupted install reports `published:true`, preserve the receipt and follow [offline cleanup](../SPEC.md#5-部署与迁移) instead of re-publishing.
