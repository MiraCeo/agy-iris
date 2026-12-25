English · [简体中文](README.zh-CN.md)

# agy-iris v0.3.0

Keep original images on disk and send Antigravity a reference to the exact image or region you want it to read. **IRIS** (Immutable Raw Image Store) deduplicates originals by SHA-256, builds overviews and multi-column fold canvases for navigation, and stores pixel-coordinated observations so you can reuse verified facts across conversations.

## Why keep the original?

> **Thinking VLMs want to see clearly — downscaling screenshots to 1024 px saves 0 vision tokens while forcing models to burn up to 7× more thinking tokens trying to guess.**

On Antigravity Desktop `44.9.1` (Windows), pasting a large screenshot into chat downscaled its long edge to **1024 px** (often re-encoded as lossy JPEG), whereas `read_file` delivered tested PNG, JPEG, and WebP images up to **2000 px**. Across **all 4 Gemini families** (`Gemini Hydrogen`, `Gemini Helium`, `Gemini Carbon` [Low–High], `Gemini Neon`) and **all 15 reasoning tiers**, both `1024 px` and `2000 px` consumed the **exact same vision input tokens** per image (`1,135` / `1,101` / `1,069`).

Across **178 isolated blind runs** (135-run 15-tier cross-model matrix + 43-run `Gemini Neon High` 4-track suite, cold vaults, `v0.2.5` imaging core — unchanged in `v0.3.0`), `agy-iris` scored **`408 / 408 (100.0%)`**:

### 15-tier cross-model matrix (135 runs · 345 objective items)

| Arm | Accuracy | Output tokens | Est. vision input | Unweighted total | Wall time |
| --- | ---: | ---: | ---: | ---: | ---: |
| `1024 px` chat paste equiv. (45 imgs) | 85/345 (24.6%) | 513,573 | 49,590 | 563,163 | 3,741 s |
| `2000 px` `read_file` raw (45 imgs) | 253/345 (73.3%) | 422,423 | 49,590 | 472,013 | 3,017 s |
| **`agy-iris` active overview / fold / 1:1 (165 imgs)** | **345/345 (100.0%)** | **207,825** | 184,800 | **392,625 (-30.3%)** | **1,935 s** *(1,609 s LLM)* |

- **Lower total tokens even with extra 1:1 crops:** Adding every crop's estimated vision input tokens unweighted (1:1) still leaves `agy-iris` **30.3% below `1024 px`** and **16.8% below `2000 px`**; output/thinking tokens — which carry higher weight in Antigravity quota and Gemini API / PAYG billing — drop by **59.5%** vs `1024 px` and **50.8%** vs `2000 px`.
- **Strict 1-image vs 1-image (`F2 900×7200`, 8:1 ops log):** Across the 7 tiers that solved all 10 items from a single 3-column `fold` overview with **zero crops**, `agy-iris Fold` (`70/70`, `22.2k` outTok, `255 s`) beat `2000 px` (`39/70`, `37.2k` outTok, `397 s`) by **+44.3 pp**, **40.2% fewer output tokens**, and **1.56× faster** wall time; vs `1024 px` (`0/70`, `66.2k` outTok, `685 s`), **+100.0 pp**, **66.4% fewer output tokens**, and **2.69× faster**.
- **Clear pixels beat 75× thinking compute:** `Gemini Carbon (Low) + agy-iris` (`23/23`, `2,645` outTok, `100 s`) beat `Gemini Neon (XHigh) + 1024 px` (`7/23`, `198,404` outTok, `1,434 s`) by **+69.6 pp**, **75× fewer output tokens**, and **14.3× faster** wall time.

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

## At a glance

- **Immutable Vault v1:** Stores original bytes once in `blobs/` by SHA-256, keeps authoritative provenance and pixel-coordinated notes in `notes/`, and builds a rebuildable `index.json` with separate `thumbs/` and `crops/` cache budgets.
- **IRIS Vault UI (Side Pane & Full Page):** Drop, paste (`Ctrl+V`), or pick images up to 100 MiB; queue up to 8 whole images or Shift-drag regions per conversation; browse by Folders or Overview album groups (date, project, size); inspect originals with pan/zoom/EXIF controls.
- **Minimal 3-item Settings:** Vault directory (with preview/confirm; switching never moves files), UI language (`Auto / 简体中文 / English`), and hover preview delay (`Off / 200 / 400 / 800 ms`), shared via `~/.agy-iris/config.json`.
- **5 model-visible tools + CLI:** `iris_inspect`, `iris_index`, `iris_overview` (`single` / `fold` / `pages`), `iris_crop`, and `iris_note`. A negotiated MCP Apps session adds 13 App-only tools (18 total) backed by a single-file `≤512 KiB` HTML bundle.
- **Zero-crash cross-platform defaults:** Defaults to `~/.agy-iris-vault` (with a one-time Windows check for legacy `D:\agy-iris-vault`), plus cross-platform file reveal (`explorer.exe`, `open -R`, `xdg-open`).

## Platform Support

**Windows is verified on real Antigravity Desktop hardware.** macOS and Linux have cross-platform paths and file-manager support ready for community testing. [Issues](https://github.com/MiraCeo/agy-iris/issues) and [PRs](https://github.com/MiraCeo/agy-iris/pulls) are welcome.

## Guardrails & Non-Goals (v0.3.0)

### Architectural guardrails
- **Minimal runtime footprint:** Pure JavaScript with only `jpeg-js@0.4.4` and `pngjs@^7.0.0` at runtime; self-contained `assets/app.html` (`≤512 KiB`) with zero external URLs/CDN, source maps, `localStorage`, or `IndexedDB`.
- **Strictly local & non-invasive:** No HTTP server, open ports, background daemon, clipboard watcher, binary/DOM patching, per-step blocking hooks, cloud sync, or external OCR/billing APIs.
- **Immutable originals:** Archived blobs are never modified, re-encoded, or silently moved; damaged vaults or configs are reported for explicit recovery rather than overwritten.

### Explicit non-goals in v0.3.0
- No manual metadata editing or image deletion yet (deferred until full provenance UI and explicit two-step confirmation land).
- No detail-view "Jump to IRIS folder", queue drag-to-reorder, or click vs. double-click gesture separation.
- No host `ConversationService` hooks or native composer pill thumbnails (tracked via upstream host capabilities).

## Roadmap (TODO)

- **`v0.3.1` (Pre-warm & polish):** Background overview/crop pre-warming for queued images (cutting cold-decode latency), refined `fold` overview and `iris_crop` hints for reasoning/lightweight models, and three low-probability audit edge-case fixes.
- **`v0.4.0` (UX polish & vault governance):** Detail-view "Jump to IRIS folder", queue drag-reorder, click vs. double-click, refreshed search/filter layout, first-run onboarding overlay, human metadata editing & explicit two-step confirmed delete, compact strip `<260 px`, and OS folder picker / cache controls.
- **`v0.5.0` (Fast capture & ecosystem):** Zero-daemon `agy-iris clip` CLI, inline verification cards, cross-client reuse, and SEP-1865 `image` block support when available in host.

## Documentation

- [User Guide, CLI & Recovery](docs/guide.md) ([中文手册](docs/guide.zh-CN.md))
- [Full Specification (SPEC.md)](SPEC.md)
- [Empirical Calibration & 178-Run Benchmark Matrix](docs/empirical-calibration.md)

## License

[MIT](LICENSE) · Copyright (c) 2026 MiraCeo
