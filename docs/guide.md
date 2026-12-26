English · [简体中文](guide.zh-CN.md) · [Back to README](../README.md)

# agy-iris v0.5.5 — User Guide, CLI & Recovery

This guide covers **IRIS Vault**, settings and vault selection, model tools, CLI examples, local architecture, and offline recovery. See [CHANGELOG.md](../CHANGELOG.md) for release history and [SPEC.md](../SPEC.md) for the full protocol contracts.

## Using IRIS Vault

**First-run guide.** The welcome dialog introduces uploading, attaching whole images or regions in the side pane, and browsing the gallery. Tab and Shift+Tab cycle within the dialog. It opens automatically only when the vault is empty and you haven’t dismissed it. An empty conversation in a populated vault doesn’t trigger it. Choose **Get started** or close the dialog to save `onboardingDismissed: true`. **Settings → Interface & Display → Show welcome guide again** reopens it without changing that preference.

- **Side pane (`updateModelContext` available):** drop, paste (`Ctrl+V`), or pick images (up to 100 MiB each, streamed in 512 KiB chunks with SHA-256 verification). With a conversation connected, click the **＋** on an image to queue it, or click its number to remove the whole image without removing regions. For images that support pixel operations, open **Details**. Shift-drag or use **Select** to draw a region, then click **Attach selection** to queue it. Other images can be queued whole only. Up to 8 whole images or regions can be queued per conversation; clearing the queue never deletes originals. After the model reads a queued item in the same conversation, the side pane silently clears delivered items without rewriting the composer input.
- **Full page:** opens **Folders** at the vault root, or switch to **Overview** to browse the whole collection grouped by date, project, or size (or ungrouped). Search metadata first, then enable observation-text search when needed. Open **Health & Log** to inspect storage, `crops/` slot occupancy (`used / limit`) and 5-second protection counts, warnings, and recent operations (annotated with zero-privacy `ref`, `source`, `cached`, `strategy` tags); both Health summary and on-demand App verification are strictly zero-write.
- **Viewer:** defaults to pan mode. Scroll to zoom around the pointer, drag to pan, or hold `Shift` to draw a region. Use [Model view](#model-view-in-details) to preview what the model sees and copy the selection prompt. Compare overview (`overview`) and verified (`verified-1:1`) bounding boxes against observations. Reveal originals in the OS file manager on Windows (`explorer.exe`) and macOS (`open -R`), or open the containing directory on Linux (`xdg-open`). Copy the raw path from Details if no launcher is available.

**Grouping happens when you attach items.** For images that support pixel operations, IRIS suggests one `iris_sheet({refs,grid:"pack"})` call per group of two or more whole images that can share 1:1 pages in queue order. Two or more distinct regions of the same image share one `iris_crop({ref,boxes})` call if they total at most 32 tiles after splitting. The first attachment carries the suggestion; each keeps its own `ref` and, for regions, `box`. Only include items still attached. Other items keep their individual prompts.

With a conversation connected and the queue empty and idle, the side pane shows a **44px upload strip** if there are gallery cards or [sent items](#reuse-sent-items). Click the strip to pick files. Dragging a gallery image to an empty queue expands the strip only after you drop it. With items queued, the upload area and tray stay at 216px combined (194px in windows under 600px high) as you switch tabs. Upload progress rows take extra space.

### Reuse sent items

With an empty queue, click **Sent** beside the 44px strip. The same button switches between ▾ and ▴ without moving. Press **Esc** in the tray to collapse it and return focus to the button. With drafts queued, switch between **Queued** and **Sent**.

**Sent (1 img · 2 areas)** means one card with a **2 areas** badge. Click its thumbnail to open the full image. If the only read was a single region, the thumbnail opens that selection instead. **↺ Queue again** always queues the **full image**, without sending a message. To queue just a region, select it in Details and click **Attach selection**.

With `includeHistory: true`, `iris_app_consumption` returns up to 64 recent reads in the current vault and conversation, newest first. The whole image and each distinct region count separately **before** grouping. Cards are sorted by the latest read for each image.

**What survives a restart?** After a successful read that counts toward queue consumption, IRIS tries to save the conversation ID, image SHA-256, region (or whole image) and read time in the vault’s optional `conversation-history.json`. It keeps up to 256 conversations, 64 entries each, within 4 MiB. It drops older entries as needed. Titles come from the current index. The file contains no image bytes, source paths or chat messages.

If a write fails, the model still gets the result. Unsaved entries can remain in server memory for up to 45 minutes. The queue uses separate, process-local read receipts with the same time limit. A saved history entry cannot remove an item from a new queue. You can [clear sent history](#vault-controls-and-deletion) for one conversation or the entire vault.

### Model view in Details

Open an image and click **Model view**. The route and dimensions describe the whole image. The single-item prompt updates live as you select, change or clear a region. Click **Copy text** to copy the prompt body without the display label. Previewing or copying does not queue the image.

In short windows the prompt starts collapsed. Expand it to read from the beginning; changing the selection resets the scroll position. Only queued regions show a number, matching the queue. If a layout change pushes your selection off-screen, the viewer pans it back into view. Images without a preview show no observation boxes.

| Route | What you see |
| --- | --- |
| `direct` | The original image, with selection still available. |
| `single` / `fold` | A single overview or a canvas of folded strips. Toggle Model view off to draw a box on the original; the viewer restores its previous controls and selection. |
| `unsupported` | Path and metadata only for the model. A browser preview does not imply pixel operations are supported. |

The App calls `iris_app_image` with `tier: "model"`. It reuses a valid overview cache entry read-only or renders the overview in worker memory on a miss. Model view never writes to `crops/`, unlike [background pre-warming](#background-pre-warming).

### Selecting and opening cards

In both views, **click once to select** an image or folder. Selection is immediate and does not fetch details or change the composer. **Double-click, double-tap or press Enter** to open the image or enter the folder. The Details shortcut, file reveal, Quick delete, GIF play and conversation pencil still take one click.

| Action | Mouse or keyboard |
| --- | --- |
| Select several cards | Drag from empty gallery space. Ctrl/Cmd-click toggles a card; Shift-click selects a range in display order. Ctrl/Cmd+Shift-click adds a range. |
| Move or extend | Use the arrow keys to move between cards, or Shift+Arrow to extend. |
| Search | **/** focuses search. **Ctrl+F** or **Cmd+F** also selects the query. |
| Navigate Folders | Alt+← / Alt+→ go back / forward; Alt+↑ goes up. On macOS use `Cmd+[` / `Cmd+]` and `Cmd+↑`. |
| Select the page or clear it | Ctrl/Cmd+A selects all cards on the current page. Click empty space to clear. Right-click empty space for these commands and **Refresh current view**. |
| Space | Full page: toggle selection of the active card. Connected side pane: add missing whole images to the queue, or remove them if all are already queued. |
| Rename or review deletion | F2 renames one image or conversation folder. Delete or `Cmd+Backspace` opens a deletion review for selected images. Neither action changes the external source file. |

Right-click a selected card to keep the selection; right-click another card to select only that card. The menu stays open while you scroll. In the menu, ↑/↓ cycle through available actions, Enter runs one and Esc closes the menu and restores focus. The gallery leaves typing, dialogs and the native Enter/Space actions of buttons alone.

With two or more cards selected, a bar appears at the **bottom center** of the results without pushing cards down. Notifications appear above it. Use the bar to manage the queue, add tags, review a permanent deletion or clear the selection. Available commands depend on the session and server. Only images participate in batch changes: a folder does **not** include its contents. In **Overview → Project**, copies of the same image can be selected independently but share a queue number and count as one record for changes.

Drag images into the side-pane queue to add them, then drag the queued items to change their send order. If the queue fills, check the operation summary for skipped images. Clicking a queue thumbnail still opens the image or region directly.

Switching Grid ↔ List or opening an image and returning keeps the selection. Sorting, paging, changing the search, filters, grouping, folder or tab, or switching conversations clears it. Clearing the selection does **not** empty the queue.

### Moving between pages

Use **Back** to retrace your steps. For example, open Settings from an image, then choose **Cache & Storage → Open Health & Log →**. Back once restores your settings category and directory draft; Back again restores the viewer's zoom, pan, selected region or observation, scroll position and unsaved metadata. Back from the viewer restores the gallery page without reloading it. Selecting an earlier page in the top bar returns directly to it, without creating a loop.

- **Esc / Alt+←:** dismiss a hover preview first. An open dialog handles its own keys. Otherwise clear the viewer selection or close gallery filters before going back a page. Esc also dismisses a gallery menu, cancels a drag or inline rename, or clears the selection, one step at a time. In Folders, Alt+← then goes back through folder history.
- **Refresh current view** beside the address bar reloads the active folder or search from its first page. It does not recheck the host, read settings, poll consumption or resubmit attachments. The top-bar refresh also checks the host and is available only in the gallery and viewer.
- **Rename:** hover the address bar or a conversation folder in Grid view, or tab into either, to reveal the pencil. On touch devices and in folder list rows it stays visible.

### Finding related images from Details

- Click a **Source conversation** or **Review conversation** to open its whole IRIS folder across projects. This also works after **More observations**. In the side pane, a link to the active host conversation opens **Current conversation**. Browsing a different conversation never switches the send target or resubmits the queue.
- The folder opens without your old search, filters or page number. Use the address bar’s **Back** button or **Alt+←** to restore the previous results and scroll position, even if you started in **Overview**. If you were already on the first page of that folder without a search or filters, no duplicate history entry is added.
- **Unlinked local images** opens the corresponding folder under the vault root or a project. This link appears only if no source or observation links the image to a conversation. It works even with no sources. If another record is linked, a row without a conversation simply says **Unbound**.
- **Copy conversation ID** copies the exact ID, not an alias. Older servers may show a copyable ID without a folder link. Neither copying nor opening a folder selects the observation.
- Under the full SHA-256, **Copy short ID** copies its first 12 characters (`shortId`). For an unambiguous image reference, **Copy ref=** copies `ref=` followed by all 64 characters. If clipboard access is blocked, use **Ctrl+C** in the dialog.

### Reading the gallery

**Folders** and **Overview** stay in the gallery toolbar. Below 620px, use **Sort and filter** to change the sort order or switch between Grid and List in Folders.

The App and `iris_index` split a query on whitespace, require **every term** (AND), and rank matches by relevance tier. For example, `invoice April` finds only results matching both terms. Search metadata first. To include observation text, turn on deep search and press Enter after editing the query.

- **Grid:** Columns are centered with 12px gaps. S/M/L card widths are fixed at 168/200/248px on the full page and 156/184/220px in the side pane, limited by the available width. The 4:3 image frame shows queue controls and region count at upper left, actions at upper right, review level (if available) at lower left and dimensions at lower right. Click the centered play control to load a GIF.
- **Queue button:** In Grid and Overview, hover or tab into a card to reveal the unqueued **＋** (`.tile-queue`) and actions. Queued numbers stay visible. Touch devices show the controls by default.
- **List:** Actions stay visible. Below 320px of row width, the title and statistics stack beside a 32px thumbnail. Only the first shortcut remains, leaving the title readable even in a 260px pane.
- **Long titles:** A single selected image title expands in Grid and List. During a drag selection, only the highlight changes until you release. In **Overview**, a floating label shows the selected title without moving the square tiles.
- **Names and format:** A user title, AI title or meaningful filename takes precedence, in that order. The format pill comes from the image header, not the filename. A PNG named `011.png` shows `011` **PNG**, but a mislabeled PNG named `wrong.jpg` shows `wrong.jpg` **PNG**. Matching extensions on explicit titles are never removed.
- **Generic names:** An automatically named `image.png` may appear as `Clipboard 12-26 00:19:49` in the gallery and viewer. Local time comes from the first archive date, then file modification time; missing time is omitted. Queue and composer labels preserve meaningful filenames and append dimensions to generic labels, e.g. `Clipboard 12-26 00:19:49 · 640×360`. Regions use their own dimensions. Composer labels have a 60-code-point limit. Original names and model instructions are unchanged.
- **Statistics:** The left side shows local time as `MM/DD HH:mm:ss` (prepend `YYYY/` for other years; `—` if unknown), or file size when sorting by bytes. A timestamp that includes the year can be truncated beside the usage count on a narrow card. Turn off seconds in Settings for `MM/DD HH:mm` and shorter generic names. **Used n×** on the right is the record's `seenCount`, not the number of distinct conversations or thumbnail views. Missing counts on older servers are omitted. Deep-search matches keep their own snippet.

## Vault controls and deletion

These controls appear only when the connected server advertises them. Servers before v0.4.0 and sessions using `IRIS_APP_HTML` hide them. The model has no delete tool.

- **Folders → Rename conversation:** set a vault-only alias (up to 80 characters). Clear it to restore automatic naming. The conversation ID and host title stay unchanged.
- **Gallery → Rename:** select just one image or conversation folder, pause, then click its title again with the mouse. A double-click still opens it. For images, the editor selects the current display title, even when no custom title exists. Press Enter to save or Esc to cancel. Leaving the suggested name unchanged does not create a custom title. After saving, the gallery restores the scroll position and keeps the selection for cards still on the page.
- **Gallery → Add tags:** to add tags to several images without replacing existing tags, select the images and choose **Add tags**. Review the result for each batch. If a save succeeds but refreshing fails, refresh the view before editing again.
- **Image details → Edit:** replace the user title, summary, tags or projects. A saved nonempty summary is protected from model updates until you clear it. Truncated fields are read-only. If another editor saved first, reload and review before saving again.
- **Full page → Health & Log → Clear cache:** choose crops, thumbnails or both. Check the counts of cleared, protected, active, unsafe and failed entries. This skips recent files and never removes a note or original. Settings and Health show the effective limits and their sources. On `lockReleased:false`, keep the counts and [recover the lock offline](#recovery-and-troubleshooting) before continuing.
- **Side pane → Sent → Clear this chat:** clears the current conversation’s sent history and collapses the list. It does not delete the host conversation.
- **Full page → Health & Log → Clear all sent history:** clears sent history for every conversation in the active vault. The receipt counts conversations and entries, not image cards. Check **Clear sent history** (`history.clear`) in the activity log.

Both history buttons require `historyClear: 1` and use the App-only `iris_app_manage` action `clearHistory` with scope `current` or `all`. Neither clears queued drafts, originals, notes or caches. A clear writes a marker even if the counts are zero, so earlier reads still in flight cannot repopulate the list. The `history.clear` event omits conversation IDs and image references.

### Deleting a record

Choose **Quick delete** on an image in Grid, List or Overview, or **Delete record** in the viewer. Both open the same read-only preview. Check the dimensions, byte size, filenames, projects, conversation IDs and aliases, and source and observation counts. The short ID is for reference only. **Cancel** has initial focus.

- **Ordinary record:** choose **Delete permanently** after reviewing the preview.
- **Extra confirmation:** any observation, review level other than `none`, nonblank custom title, two or more conversations, or two or more projects triggers another step. The same applies if an older server omits the review level. Review both titles, choose **Continue**, then check the summary before choosing **Confirm permanent deletion**. An AI title alone does not trigger this step.

**Multiple images:** select the images and press Delete, or choose permanent deletion from the selection bar or right-click menu. Review the preview for each image. The App skips records replaced since selection and stops sending confirmations if it detects another deletion outside the batch. Check the counts of deleted, failed, skipped and pending records. Refresh and review the remaining targets; never repeat a committed deletion.

Confirmation removes the archived image, note and managed caches for **every conversation in this vault**, not the external source file. Unlike routine cache clearing, explicit deletion includes recent crops and clears **all** cached `iris_sheet` images and checksums, even for unrelated pages. Active foreground work, uploads, pending commits and unsafe files still block deletion. The preview expires after 120 seconds. If it expires, the record changes, or a confirmation is busy, review a fresh preview. Incomplete or oversized previews cannot be confirmed. Deletion never retries automatically.

Whole images and regions are removed from all local drafts. IRIS also tries to remove the image’s sent-history references across conversations. If composer sync fails, retry the queue update, not deletion. The queue checks for deletions in other panes on open, resume and before sending. Reimporting the same image does not restore an old selection.

## Background pre-warming

Once the host has accepted the attachment and the side pane has recorded its read baseline, the App can prepare the same files the model would request. It waits for uploads and receipt checks to settle. Opening the viewer keeps queued work; removing an item, clearing the queue or switching conversations or vaults withdraws the corresponding requests.

- **Grouped attachments:** prepare the same packed pages or multi-box crops as the suggested call. A matching foreground call can reuse work in progress. Reordering a group changes its layout; moving unrelated items does not restart it.
- **Ungrouped whole image:** prepare the default `auto` overview for eligible images over 2000 px on the long edge unless already marked `verified-1:1`. It uses `AGY_IRIS_OVERVIEW_MAX_SIDE` and never generates pages automatically.
- **Single selection:** prepare the entire 1:1 box, even on a small or verified image. For example, a 1900×900 selection splits into two overlapping 980×900 tiles (`#1.1`, `#1.2`) stacked on **one** 1012×1904 sheet, byte-for-byte identical to the default foreground crop. The viewer’s local preview shows only the center.

Pre-warming uses only available slots and bytes in `crops/`; it never evicts existing files. A full cache, unsupported image or failed background job leaves the normal foreground read available. When both sides negotiate `_meta["agy-iris/prewarm-result"]: 1`, queued cards show **Warming**, **Ready** or **Direct** at the bottom left. On cold fallback, **Cold ↻** replaces the badge. Click it to retry that item or its entire group, not other cold items. A cold group never retries automatically or splits into smaller jobs. Pre-warming never changes the original, notes, counts, composer text or read status. To turn it off, set **`AGY_IRIS_PREWARM=0`** in the MCP server environment and restart the server. This is not a Settings or `config.json` field.

## Settings and vault path resolution

Open **⚙ Settings**. On the full page, choose **Vault**, **Cache & Storage** or **Interface & Display**. The side pane stacks these groups in one column. While away from the gallery, new uploads from paste, drop and the file picker are ignored; transfers already underway continue.

**Open Health & Log →** is a full-page shortcut, not a clear command. It focuses cache maintenance. Scroll the left column to reach every action and the verification report. On the right, filters apply to loaded rows; **Load more** continues the same snapshot. The log scrolls below its sticky header. The English table fits a 900 × 800 window without horizontal scrolling. Narrow or very short windows stack the columns. The page loads on first entry and has its own refresh. Visiting Settings and returning preserves log filters, position and cursor without restarting verification.

Leaving Settings cancels directory checks and clears creation confirmation. After a detour to Health, preview the preserved path again before switching. Leaving Settings via Back ends the edit: reopening reads current preferences. Wait for a save to finish before navigating. A successful vault switch starts in the new gallery with no previous viewer or draft.

**Vault directory:** enter an absolute path and preview it. Choose an existing Vault v1 directory, an empty directory, or explicitly confirm creating a missing one. Use a local filesystem supporting hard links. Finish uploads, resolve pending receipts, and send or clear drafts before switching. Switching reloads the gallery and **never moves or copies archived files**.

**Interface & Display:** change language, hover delay, **Full-page card size**, **Side panel card size** or **Time & naming precision**. Display changes apply immediately without switching vaults or resending attachments. After saving, focus returns to the dropdown unless you’ve moved it elsewhere.

### `config.json` v1

v0.5.5 reads v0.4.7 through v0.5.4 settings without migration. Missing preferences use the defaults below; reading does not add them to the file. Older readers reject unknown fields, so v0.4.7 cannot read a file containing `onboardingDismissed`.

| Field | Values and defaults |
| --- | --- |
| `schemaVersion` | `1` |
| `revision` | Positive integer in a saved file; managed by IRIS to detect concurrent edits. |
| `vaultDir` (optional) | Absolute directory; omitted until selected or adopted. |
| `locale` | `"auto"` (default: Chinese for `zh*` hosts, otherwise English), `"zh"`, `"en"`. |
| `hoverDwellMs` | `0` (off), `200`, `400` (default), `800`. |
| `gridSizeGlobal` (optional) | Full-page Grid: `"small"`, `"medium"` (default), `"large"`. |
| `gridSizeAux` (optional) | Side-pane Grid: `"small"`, `"medium"` (default), `"large"`. |
| `showSeconds` (optional) | `true` (default) or `false` for gallery times and generated names. |
| `onboardingDismissed` (optional) | `false` (default) allows the guide to open on an empty vault. `true` disables automatic opening. |

The CLI, MCP server, and App share `~/.agy-iris/config.json`. Set `AGY_IRIS_CONFIG` to an absolute file path to isolate configuration. Vault resolution order (highest priority first):

1. Explicit `--vault` CLI flag or model tool `vaultDir`.
2. `AGY_IRIS_VAULT` environment variable (vault selection becomes read-only in Settings).
3. Saved `vaultDir` in the config file.
4. On Windows only, a one-time check for the legacy vault.
5. `~/.agy-iris-vault` on all platforms.

Temporary overrides are never persisted. On first use without an override, Windows records its legacy or home-vault choice even if language preferences already exist. A read-only `iris_index` call can resolve the path but does not save that choice. The installer never adopts archives; damaged legacy vaults or unavailable configured vaults are reported instead of silently replaced.

## Model tools and CLI

| Model-visible tool | Purpose |
| --- | --- |
| `iris_inspect` | Archive local paths (1–20 items) or inspect references. [Check note coverage](#checking-note-coverage) and reuse verified observations before reading pixels. |
| `iris_index` | Find past images by metadata, `[since, until)` time range, or observation text. Continue with `nextCursor` until `null`. After deletion, restart an expired query (`CURSOR_EXPIRED`). |
| `iris_sheet` | [Browse or compare images](#comparing-images) in equal cells, or pack whole images at 1:1 in reading order. |
| `iris_overview` | Build a `single` overview, a multi-column `fold` navigation canvas, or ordered `pages` for long images. |
| `iris_crop` | Read 1:1 native-resolution regions (boxes or grid, max 32 tiles). The [crop receipt](#reading-a-crop-receipt) maps request IDs to unrotated original pixel coordinates. For path imports, `client`, `project` and `conversationId` record the source. |
| `iris_note` | Read a note or batch-append 1–32 observations with evidence level (`overview` / `verified-1:1`) and coordinates. |

The model tools reject unknown arguments (`additionalProperties: false`). Omit unused fields. For example, `iris_index({query:"invoice April"})` searches metadata. Add `includeObservations:true` to search notes too. Each result page fits in 8,000 UTF-8 bytes. The returned `ref` is a vault-unique SHA prefix and may be longer than the viewer’s 12-character short ID.

**Read-only search.** `iris_index` is lock-free and makes zero disk writes for searches, statistics and cursor requests. It does not initialize a vault, persist settings, create a lock, repair pending writes or append a log. If a pending write or delete intent exists, it returns `PENDING_RECOVERY` or `DELETE_PENDING` (wait if a writer is currently active, or use the [offline recovery steps](#recovery-and-troubleshooting) if a previous write was interrupted; searching again will not repair it). Lock-acquiring write, render or rebuild operations return `VAULT_BUSY` on lock timeout.

**Batch inspection.** Pass multiple SHA references to one `iris_inspect` to reuse an index snapshot for read-only lookups. Paths and metadata updates still follow the normal commit rules. Match results by zero-based `i`, even on partial failure. When `truncated:true`, the 8,000-byte response prioritizes per-item status, recovery instructions and routing information (which file to read and what precision it supports) over verbose diagnostics and metadata. Follow `relativeToVault:true` from the vault root. If details are missing, inspect just the relevant SHA rather than resubmitting a committed path. The log counts image `bytes` before response truncation, not the length of the JSON.

```sh
node src/cli.mjs inspect ./table.png --project report
node src/cli.mjs index --project report
node src/cli.mjs overview SHORT_ID --layout fold --overlap 120
node src/cli.mjs crop SHORT_ID --box 0,0,320,180 --box 320,180,320,180
node src/cli.mjs crop SHORT_ID --grid 2x2 --no-pack
node src/cli.mjs verify
```

Use the returned `shortId` in place of `SHORT_ID`. Only original pixels or pixel-exact derivatives qualify for `verified-1:1`. JPEG and non-interlaced 8-bit PNG support local pixel operations within decode budgets (≤64 MP, ≤100 MiB); other supported originals can still be archived.

Stop if the overview is legible for the task. A fold is navigation only, never 1:1 evidence. Request `layout:"pages"` for continuous reading or use `iris_crop` for unclear details and required 1:1 checks. Keep supplied boxes exact; for new boxes, group nearby targets with generous margins. Default `overlap` is 120 source pixels for `overview --layout fold`, 120 output pixels for `overview --layout pages`, and 60 source pixels for `crop`. A crop grid expands on both sides of each internal boundary.

### Comparing images

Use `iris_sheet` to find a screenshot by sight or compare images already in the vault. Unlike `iris_crop`, it puts **different originals** on one canvas.

```js
iris_sheet({project:"report", query:"invoice April"})  // browse by index filters
iris_sheet({cursor:nextCursor, grid:"2x2"})             // next four, with larger cells
iris_sheet({refs:["bfb9471e","74aa1d38"], grid:"pack"}) // compare two saved images
```

- **Browse:** Omit `refs`. The default `grid:"auto"` takes up to 12 items and picks the smallest grid that fits the page: `2x2`, `3x4`, `4x4` or `5x5`. A fixed grid defaults to its capacity. `auto` and `pack` both accept `limit` up to 25 and default to 12.
- **Continue:** Pass the latest non-null `nextCursor` to `iris_sheet`, not `iris_index`. A bounded search of notes can return an empty page with no PNG and still have more to scan. Don’t repeat filters or use a cursor twice. Supplying `grid` without `limit` resets the page size to that grid’s default. Restart on `CURSOR_EXPIRED`.
- **Compare:** Replace the example refs with 1–25 existing, unambiguous SHA prefixes (8–64 hex characters) within the chosen capacity. Order and duplicates are preserved. Paths aren’t accepted. Don’t mix `refs` with filters, `limit` or a cursor. Import new files with `iris_inspect` first.

Read each generated PNG in `sheets[]` at `outputPath`, or resolve `cropsDir/file` from the vault root when `relativeToVault:true`. **Equal cells are for navigation only** (`pixelExact:false`, `maxNoteLevel:"none"`). Match `#01`, `#02`, … to `slots[].ref`. A placeholder means no preview was available. For coarse browsing, try `MediaResolution:"medium"` when reading the PNG.

With **`grid:"pack"`**, match each `readId` to a whole image, using `dst` for unlabelled tiles. Images that can’t share a canvas stay in order as `standalone:true`: read `blobPath` directly, relative to the vault when indicated. Check each output’s `pixelExact` and `maxNoteLevel`. Only confirmed exact packed canvases contribute recent coverage for each distinct image, not standalone paths.

**Queue and Sent:** Only MCP sheet reads with explicit `refs`, `grid:"pack"` and a valid host conversation count. On confirmed delivery, each distinct image with both `pixelExact:true` and `fitsLosslessReadFile:true` counts once, including standalone originals. Oversized originals, browsing (even with `pack`), equal-cell grids and CLI calls do not count.

```sh
node src/cli.mjs sheet --project report --query "invoice April" --grid 3x4
node src/cli.mjs sheet --refs bfb9471e,74aa1d38 --grid pack
```

CLI `sheet` accepts `--vault` and `--grid` in either mode. Browse with `--query`, `--project`, `--tag`, `--client`, `--conversation-id`, `--status`, `--since`, `--until`, `--sort-by`, `--include-observations` (requires a query) or `--limit`. The CLI is stateless: browse returns `hasMore`, not a reusable cursor. Narrow the filters or use MCP for subsequent pages.

### Reading a crop receipt

Choose either `boxes` or `grid`. With `pack: true` (default, CLI `--pack`), two or more tiles after clipping and automatic splitting are candidates for 2D packing. Each sheet is at most 2000 × 2000 px. Pixels are copied at 1:1 without rotation. A tile that cannot share a sheet stays a standalone PNG. To request one PNG per tile, use `pack: false` (CLI `--no-pack`). This does **not** disable automatic splitting; use `autoTile: false` or `--no-auto-tile` for that.

**Reading-Order Packing 2.0** prefers left-to-right, top-to-bottom request order, keeping related tiles together and balancing pages where possible. If that would require more outputs or distinct files than the compact layout, IRIS falls back to that layout. Positions can change; request IDs do not.

With `idMode: "request-v1"`, each box or row-major grid cell gets a one-based `readId` for this call. If the second box splits, its tiles are numbered `#2.1`, `#2.2`, … in row-major order. The next box is still `#3`. Standalone PNGs also have a `readId` in the receipt, even with `pack: false`.

For the two boxes above, `count: 1` means one output and `regionCount: 2` means two regions. Read `crops[0].outputPath` or join `cropsDir` and each `file` in a compact MCP receipt. Resolve `relativeToVault: true` from the vault root. A packed entry has `packed: true`, `pixelExact: true` and a map like this:

```json
{
  "packedRegions": [
    {"slot":"#1","readId":"#1","region":{"x":0,"y":0,"w":320,"h":180},"dst":{"x":16,"y":36,"w":320,"h":180}},
    {"slot":"#2","readId":"#2","region":{"x":320,"y":180,"w":320,"h":180},"dst":{"x":360,"y":36,"w":320,"h":180}}
  ]
}
```

Match the printed header to **`readId`**, not `slot`. The latter is the physical position on one sheet and restarts at `#1` on each sheet. Headers use double-size IDs when space permits. If a tile is too narrow to print an ID, locate it by `dst`, the sheet pixels excluding the header. Compact MCP receipts can drop `label` and `dst`, but prioritize keeping `dst` for these narrow tiles. If you still cannot identify a tile, request it separately.

**Write notes with `region`**, the unrotated original coordinates, never `dst`. For a standalone entry, use its single `region`. MCP credits each delivered region separately, never the gaps between them.

### Checking note coverage

`noteStatus: "verified-1:1"` means at least one such observation exists, not that it covers the whole image. A single-image `iris_inspect` result and `iris_note` read or write receipts report `verifiedScope` for **all** such observations in the note, counting overlaps once:

| `verifiedScope` | Meaning |
| --- | --- |
| `none` | No `verified-1:1` observations. |
| `partial` | Some pixels remain uncovered. `verifiedAreaRatio`, when present, rounds down to four decimal places and can be zero for tiny regions. |
| `full` | The note claims the entire image explicitly (`verifiedScopeSource: "explicit"`) or its regions cover the image (`"union"`). |
| `unknown` | The extent cannot be determined reliably. Do not assume full coverage. |

Batch inspection omits scope for verified items. Check just the relevant SHA with `iris_inspect({paths:[ref]})` or read the note with `iris_note({ref,action:"read"})`. Scope is not a new `noteStatus`: automatic overviews still skip `verified-1:1` images, even for `partial` or `unknown`. For details missing from the note, request `iris_overview({ref})` or `iris_inspect({paths:[ref],overview:true})`, then crop as needed.

Scope measures the note’s claims, **not** pixel delivery. Even `full` can coexist with `cropEvidence: "unverified"`.

For images that cannot be read losslessly in one pass, a new `verified-1:1` observation carries `cropEvidence`: `covered` means the server delivered matching 1:1 crops, pixel-exact page cores or exact packed images for that area in the same session and conversation within 15 minutes. `unverified` means coverage could not be established. Neither proves that a claim is correct, and missing evidence does not block saving.

## Local architecture & build

- Pure JavaScript with only `jpeg-js@0.4.4` and `pngjs@^7.0.0` at runtime.
- Stdio MCP (`src/mcp-entry.mjs`) exposes 6 model tools; a negotiated MCP Apps (`2025-11-25`) session adds 15 App-only tools (21 total, including `iris_app_manage`) and `ui://iris/app.html`. The App calls `iris_app_prewarm` only if `iris_app_open` advertises `_meta["agy-iris/prewarm"]: 1`, and requests terminal per-item status only if `_meta["agy-iris/prewarm-result"]: 1` is also advertised. Older v0.3.0/v0.3.1 servers degrade cleanly.
- `npm run build:app` compiles `app/` into a self-contained `assets/app.html` with one inline script and one inline stylesheet. No remote assets, CDN, CSS `@import`, source maps, `localStorage` or `IndexedDB`. Override locally only when debugging via `IRIS_APP_HTML`.
- Build-time pruning removes SDK schema descriptions, the unused MCP `2026-07-28` schema builder and Zod’s JSON Schema export code. Runtime validation stays in place. The build checks the expected dependency shapes and never edits `node_modules`.
- Both `npm run build:app` and `npm run build:app -- --check` report byte attribution for application, shared and vendor code, CSS, bundler overhead, HTML and inline transformations, plus the five largest JS and three largest CSS inputs. `npm test` requires **≤ 436 KiB** and `Other vendor: 0 B`. CI’s zero-write check requires a byte-exact match and **< 480 KiB**. Local builds warn at 480 KiB (491,520 bytes) and fail above 512 KiB (524,288 bytes).
- Vault v1 layout: `blobs/` (immutable originals), `notes/` (authoritative JSON), `index.json` (rebuildable projection), `thumbs/` (default 500 items / 128 MiB via `AGY_IRIS_MAX_THUMBS`, `AGY_IRIS_MAX_THUMB_BYTES`), and `crops/` (default 120 items via `AGY_IRIS_MAX_CROPS` and **256 MiB** via `AGY_IRIS_MAX_CROP_BYTES`). Separate files hold conversation aliases (`conversation-aliases.json`), sent history (`conversation-history.json`) and cache/deletion counters (`.iris-generations.json`).

**Cache budgets.** Set `AGY_IRIS_MAX_CROP_BYTES` to a positive integer in bytes (default `268435456`) in the server environment and restart. Settings and Health & Log show the file and byte limits and their sources, not editable preferences. Foreground rendering releases the vault lock during image processing. Each managed overview, page, crop or sheet uses one slot; its PNG and checksum both count toward the byte budget. Eviction starts with the oldest eligible files and protects recent results for five seconds. The current foreground batch alone can exceed a very small byte budget after all eligible evictions. A thumbnail hit skips the writer lock and directory scan; the next cold write enforces changed thumbnail limits.

### Offline browser tests

`npm test` runs the Node.js suite (`test/*.test.mjs`) without shell `AGY_IRIS_*` overrides. CI requires the historical Git objects for upgrade tests. The Edge scripts below run **separately** against the built `assets/app.html` in isolated contexts with mock hosts. They do not use an installed plugin or a live vault.

Set `IRIS_PLAYWRIGHT` to an existing Playwright package directory and `IRIS_CHROMIUM` to the Edge executable. Only the gallery comparison requires the local `v0.2.4` tag. From the repository root:

```sh
npm run build:app
npm run build:app -- --check
node test/browser/edge-pointer.mjs       # marquee, stable drag, expansion on drop and reordering
node test/browser/delete-governance.mjs  # single and batch deletion, queue sync
node test/browser/edge-gallery.mjs       # gallery, packed prompts, settings, history, Health log, Model view and onboarding
node test/browser/edge-ux-check.mjs      # packed queue reordering and group retry
```

## Recovery and troubleshooting

- **Version notice or missing Settings:** restart Antigravity Desktop to load the matching MCP server. Older servers still serve the gallery, viewer, and uploads; unsupported Settings stay hidden.
- **Settings conflict or invalid config:** reopen Settings after a concurrent edit. Back up malformed or newer-schema config files before repairing them. Reconnect disconnected storage or pick the intended vault in Settings.
- **Uncertain upload status:** click **Check archive status** on the upload row to re-verify the same upload ID without re-uploading or duplicating counts. On `VAULT_BUSY`, wait for other writers to finish. `UPLOAD_RECEIPT_STALE` means the old receipt no longer proves that record exists. It cannot reattach a later import.
- **Verification:** `node src/cli.mjs verify` is read-only. Inspect the JSON on stdout even on exit 1: a missing vault (`VAULT_NOT_FOUND`) or unsafe managed entry (`UNSAFE_VAULT_ENTRY`) produces `ok:false` and `errors`. Configuration and root-path safety failures go to stderr instead.
- **Sent history:** A missing file is normal. `HISTORY_INVALID` in `warnings` means the file contents are invalid. Verification and ordinary reads do not replace them. Back up the file first; only **Clear all sent history** can reset a malformed regular file, discarding every conversation’s history. `HISTORY_UNREADABLE` or `UNSAFE_VAULT_ENTRY` fails verification instead. Resolve access or file safety issues offline before trying again.
- **History clear failed:** On `CONVERSATION_REQUIRED`, reconnect to the intended conversation. For `HISTORY_WRITE_FAILED` with `committed:true` and `dirSyncFailed:true`, the file was replaced but directory sync failed. Keep the receipt and verify the result instead of repeating the clear.
- **Recovery before retry:** Check `lockReleased:false` first. Stop all processes using the vault and resolve stranded locks offline before `rebuild-index`. Preserve the receipt. Do not retry automatically if `pendingRecovery:true` or `retryable:false`. For `CACHE_BUSY`, `OUTPUT_EXPIRED` or `RENDER_FAILED`, retry rendering only when retryable and `retryBy:"sha256"`: use the returned SHA after any `retryAfterMs`, never the original path.
- **Index drift:** stop all writers and back up the vault. Run `node src/cli.mjs verify`. If originals and notes are intact while `index.json` is missing or stale, run `node src/cli.mjs rebuild-index` and verify again. Never delete `.pending/` manually; remove stale `.vault.lock` offline only after all CLI/MCP processes have stopped.
- **Unexpected hard links:** on `HARDLINK_REPAIR_REQUIRED`, stop all processes using the vault, back it up and inspect the affected paths. Neither verification nor a normal index rebuild repairs links. After confirming the files are trustworthy, run `node src/cli.mjs rebuild-index --repair-links` and then `node src/cli.mjs verify` against the same vault. Link repair cannot recover corrupted bytes; restore a verified copy if content checks fail.
- **Interrupted deletion:** `DELETE_PENDING` blocks normal reads. Stop all writers, back up the vault, resolve stranded locks offline, then run `node src/cli.mjs verify` → `node src/cli.mjs rebuild-index` → `node src/cli.mjs verify`. Verification is read-only. Rebuild preserves an intact pair or finishes cleanup after the original was removed. If `deleteCommitted:true`, **do not repeat the delete**, even with `pendingRecovery:true`. On `DELETE_RECOVERY_REQUIRED`, preserve the scene and reconcile it with a backup; do not discard the index or intent.

### Interrupted deployment

Managed installs (`v0.1.3`, `v0.2.0`–`v0.2.5`, `v0.3.0`–`v0.3.2`, `v0.4.0`–`v0.4.8`, `v0.5.0`–`v0.5.4`) can upgrade without a vault migration. Modified or unmanaged files block replacement. The installer treats `conversation-history.json` as vault data and refuses to overwrite it. Keep any permanent `v0.1.2` migration backup.

A first install to a missing directory uses one rename, then syncs the parent directory where supported. Replacing an existing directory, even an empty one, uses two renames: old target to `previous`, then `next` to target. This is not an indivisible swap. The parent’s `.agy-iris-deploy-<hash>.tx.json` records the atomic replacement. A Windows in-place fallback is possible only if the first rename fails with `EBUSY` or `EPERM`, the old target is still intact, `previous` is absent and the installer has safely removed its own prepared transaction.

If stdout reports `published:true` but cleanup or lock release failed, **do not publish again**. Keep the receipt and the remaining files. After a hard exit, first confirm that all installers have stopped. Preserve the evidence, then move any stale deployment lock aside offline. Run the installer with the **same target**. An existing transaction triggers diagnosis only, even when the target is absent. The installer exits with a nonzero status and reports the diagnostic `phase` as JSON on stderr:

| Diagnosis | Offline action |
| --- | --- |
| `unchanged` | The old installation is intact. Verify and set aside the transaction and staging directory before retrying. |
| `partial` | The old directory was moved, or an in-place sync stopped partway. Restore only from the verified `backupPath` and check the result before cleanup. |
| `committed` | The new files match the plan. Finish cleanup only; do not roll back. |
| `conflict` / `invalid` | The files changed unexpectedly or the evidence is insufficient. Preserve everything for manual inspection. |

The installer compares directory identities and content digests, not just the last recorded step. A `stagingPath` alone is not proof of a usable backup. See [deployment and migration](../SPEC.md#5-部署与迁移).
