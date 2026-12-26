[English](README.md) · 简体中文

# agy-iris v0.5.5

面向 **Antigravity（`agy`）** 的本地无损原图资料库与视觉路由插件。**IRIS**（Immutable Raw Image Store，不可变原始图像资料库）按 SHA-256 去重归档无损原图，生成带原图坐标标尺的概览与多列折叠画布，并保存带像素坐标的核验记录，便于跨会话精准复用。

## 为什么保留原件？

> **模型自己也想看清楚——把截图压到 1024 px 省不了 1 个视觉 token，反而会逼模型多烧最高 7 倍的思考 token 去硬猜。**

在 Antigravity Desktop `44.9.1`（Windows）实测中，大图粘贴到聊天框后会缩至长边 **1024 px**（常转为有损 JPEG），而 `read_file` 可直读长边不超过 **2000 px** 的受测 PNG、JPEG 和 WebP。在 Antigravity Desktop `2.43.1` 中，聊天框粘贴/拖拽/选文件前端已放宽至 **2000 px / 3.75 MiB**，但仍有四道硬边界未解：超过 `2000 px` 的 4K 表格/微目标/长条图仍受单图 `2000 px` 上限截断；绝大多数 `>128 KiB` 不透明 PNG 截屏落盘仍被转为有损 `Q=85` 4:2:0 JPEG；`≤2000 px` 原图 JPEG/WebP 仍会二次有损重编码；内置浏览器一键截图仍锁死 `1024 px`。在全部 **4 个 Gemini 家族**（`Gemini Hydrogen`、`Gemini Helium`、`Gemini Carbon`［Low–High，无 XHigh］、`Gemini Neon`）× **全 15 个推理档位**上，`1024 px` 与 `2000 px` 消耗的视觉输入 token **逐 token 完全一致**（`1,135` / `1,101` / `1,069`）。

在 **323 轮独立隔离盲测**中（`178` 轮 `v0.2.5` 冷库基线 + `135` 轮 `v0.3.1` 全 15 档 × 3 遍 `Pass^3` 预热矩阵 + `10` 轮先导/ROI 对照），`agy-iris` 全部 **233 轮**累计取得 **`1,513 / 1,513 (100.0%)`**，其中 `v0.3.1` 达成 **`1,035 / 1,035 (100.0%)`** 与 **`15/15` 全档 `Pass^3`**。

### 全 15 推理档位同题面总账（135 跑 · 345 项客观真值）

| 实验臂 | 准确率 | 思考/输出 token | 估算视觉输入 | 无加权总 token | 墙钟耗时 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `1024 px` 粘贴等效（45 图） | 85/345 (24.6%) | 513,573 | 49,590 | 563,163 | 3,741 秒 |
| `2000 px` `read_file` 原图（45 图） | 253/345 (73.3%) | 422,423 | 49,590 | 472,013 | 3,017 秒 |
| **`agy-iris` 概览 / 折叠 / 1:1 精切（165 图）** | **345/345 (100.0%)** | **207,825** | 184,800 | **392,625 (-30.3%)** | **1,935 秒** *(纯 LLM 1,609 秒)* |

* **把多读切片的视觉输入全算进总账，总 token 依然最低**：即便按 1:1 无加权累加所有切片的视觉输入，`agy-iris` 总 token 仍比 `1024 px` 少 **30.3%**、比 `2000 px` 少 **16.8%**；而在 Antigravity 配额与 Gemini API / PAYG 计费中权重更高的**思考与输出 token**，更是直接比 `1024 px` 下降 **59.5%**、比 `2000 px` 下降 **50.8%**。
* **严格 1 图 vs 1 图（`F2 900×7200` 8:1 极端长条）**：在 7 个靠单张 3 列 `fold` 概览 **0 切片**通关的档位上，`agy-iris Fold`（`70/70`、`22.2k` 输出、`255 秒`）对比 `2000 px`（`39/70`、`37.2k` 输出、`397 秒`），准确率 **+44.3 pp**、输出 token **省 40.2%**、耗时 **快 1.56 倍**；对比 `1024 px`（`0/70`、`66.2k` 输出、`685 秒`），准确率 **+100.0 pp**、输出 token **省 66.4%**、耗时 **快 2.69 倍**。
* **清晰像素对思考算力的降维打击**：`Gemini Carbon (Low) + agy-iris`（`23/23`、`2,645` 输出、`100 秒`）对比 `Gemini Neon (XHigh) + 1024 px`（`7/23`、`198,404` 输出、`1,434 秒`），准确率 **+69.6 pp**、输出 token **省 75 倍**、耗时 **快 14.3 倍**。
* **`v0.3.1` 后台预热与 `Pass^3` 稳定性验证（135 跑 · 全 15 档 × 3 遍）**：底层预热命中将前台解码/渲染压至 **`2.7–5.0 ms`**（提速 **`80×–164×`**）；端到端全部 15 档达成 **`1,035/1,035 (100.0%)`**、**`15/15` `Pass^3`**、**`135/135` `overviewCached: true`**，全 15 档工具耗时单调下降、中位总工具耗时 **`315 秒 → 180 秒`（`-42.9%`，快 `1.75×`）**；更新后的 `fold` 停读提示将 `F2` 零切片率由 **`46.7% → 57.8%`**（`Gemini Neon Medium` 达 `3/3` 零切片、图数 `12 → 8`）。

### 1:1 真实像素对比（最近邻，无二次插值）

![Excel 4K BibTeX 对比](docs/assets/compare_01_excel_4k_bibtex.png)
*4K 密集表格（`3840×2160`）：`integer-box-1/2` 整数盒滤波概览锐度与 1:1 精切，彻底消除先验幻觉（`@misc{mandi2023roco` 被误脑补为 `zhao2023roco`）。*

![V* Bench 微目标对比](docs/assets/compare_02_vstar_sign16_tiger.png)
*占画面 0.13% 的微小立牌（`4240×2700`）：`1024 px` 全 15 档 `0/15`；精切 1 块后全 15 档 `15/15`，`Gemini Neon (XHigh)` 单题思考量从 `41k` 压到 `1.9k` token。*

![8:1 极端长条折叠画布对比](docs/assets/compare_03_f2_fold_canvas.png)
*8:1 运维日志长条（`900×7200`，严格 1 图 vs 1 图）：3 列 `fold` 将不可读的 `128×1024` / `250×2000` 细条重排为清晰 `1964×1682` 画布，视觉 token 预算几乎相同（~1.1k）。*

完整 15 档逐档数据与早期单图校准记录见[实测校准与盲测矩阵](docs/empirical-calibration.md)（特定客户端与模型的实测记录，不是协议保证）。概览看不清小字时，直接回原件读取 1:1 切片。

## 快速开始

需要 **Node.js 20+** 与 npm，在仓库根目录运行：

```sh
npm ci
npm run build:app
node scripts/install.mjs
```

重启 Antigravity Desktop，启用 **agy-iris**，即可从辅栏或全页打开 **IRIS Vault**。安装器默认写入 `~/.gemini/config/plugins/agy-iris`（可用 `--target <目录>` 指向独立位置）。设置项、CLI 用法与故障恢复详见[使用、CLI 与排障手册](docs/guide.zh-CN.md)。

## 核心亮点

* **多图与多选区自动分组**：能按 1:1 拼在同页的整图，辅栏建议每组调用一次 `iris_sheet`；同图多个选区（合计不超过 32 片）则建议一次 `iris_crop`。每项仍保留自己的标签和引用。
* **[看图找图](docs/guide.zh-CN.md#多图浏览与比较)**：调用 `iris_sheet({project:"report"})` 或运行 `node src/cli.mjs sheet --project report`，默认每页最多预览 12 张图。筛选浏览和等大网格预览都不会移除队列项或写入已发历史。
* **按 1:1 并排比较整图**：传已有 `refs` 和 `grid:"pack"`，按阅读顺序拼图，不缩放。关联对话后，MCP 确认无损交付的整图会计入「本对话已发」并移出对应队列，单独返回的无损原件也算。
* **跨页按请求编号读图**：与紧凑排版相比，只要不增加输出数或不同文件数，`iris_crop` 就优先按阅读顺序排版。用图上编号查[切片回执](docs/guide.zh-CN.md#如何读切片回执)中的 `readId`，不用页内位置 `slot`。第 2 个框拆为 `#2.1` 和 `#2.2` 后，即使紧凑排版调整了位置，第 3 个框仍是 `#3`。
* **复用笔记前先看覆盖范围**：单图 `iris_inspect` 和 `iris_note` 通过 [`verifiedScope`](docs/guide.zh-CN.md#查看笔记覆盖范围) 说明 `verified-1:1` 观察记录覆盖的区域，不证明像素已交付。未覆盖的部分可请求概览或按 1:1 切图。
* **预览模型能读到什么**：[详情中的模型视角](docs/guide.zh-CN.md#详情中的模型视角)显示原图直读（`direct`）、单图或折叠概览（`single` / `fold`）或仅提供路径与元数据（`unsupported`）。提示文本随选区实时更新，点「复制文本」不会将图片加入队列。
* **重启后复用已发图片**：回到同一资料库、同一对话，[「本对话已发」](docs/guide.zh-CN.md#本对话已发)按图片合并最近最多 64 项模型读取记录。本地的 `conversation-history.json` 保存图片和选区引用，不保存图片或聊天内容。即使只读过选区，点「↺ 再次加入」也会加入整图。

完整版本历史见 [CHANGELOG.md](CHANGELOG.md)。

## 核心功能一览

### 图库与队列

* **上传与投递**：支持拖拽、粘贴（`Ctrl+V`）或选择文件，单张 ≤100 MiB。在辅栏点 **＋** 加入整图，或框选后点「加入选区」。每个对话最多排队 8 项，可拖动排序。点序号移出整图，不影响已排队的选区。
* **浏览与返回**：按文件夹浏览，或在总览中按日期、项目、大小分组。详情支持平移、缩放和按 EXIF 方向查看。返回图库时恢复分页和滚动位置；从设置或健康页返回时保留缩放、平移、选区和编辑草稿。地址栏旁的刷新按钮只重读当前视图。
* **[图库快捷键](docs/guide.zh-CN.md#选择与打开卡片)**：单击选中，双击或按 Enter 打开。Ctrl/Cmd 点选增减卡片，Shift 点选连续范围。按 F2 重命名，Ctrl/Cmd+F 选中搜索文字，Delete 或 Cmd+Backspace 打开删除预览。在文件夹中用 Alt+←/→/↑ 或 `Cmd+[` / `Cmd+]` / `Cmd+↑` 后退、前进、返回上级。
* **多词检索**：App 和 `iris_index` 按空白分词，要求**所有词都命中**（如「发票 四月」），再按相关性分层排序。`iris_index` 无锁且严格零写入。
* **[图片溯源](docs/guide.zh-CN.md#从详情查找相关图片)**：在详情中打开投递或核验会话的 IRIS 文件夹，也可复制准确的会话 ID。只有来源和观察均未关联会话时，才显示「未关联对话」入口。「复制短 ID」取 SHA-256 前 12 位（`shortId`）；「复制 ref=」取 `ref=` 加完整哈希。
* **[卡片与名称](docs/guide.zh-CN.md#找图与导航)**：网格卡片显示格式、像素尺寸、已有的核验等级、时间或大小及「引用 n 次」（`seenCount`）。明确标题优先；名为 `011.png` 的 PNG 显示为「011」加 **PNG** 标签。占位名显示为「剪贴板 12-24 16:00:00」等。队列和输入框保留有意义文件名的扩展名，为占位名追加尺寸。输入框标签最多 60 个 Unicode 码点。

### 显示设置 · `config.json` v1

在[「设置 → 界面与显示」](docs/guide.zh-CN.md#configjson-v1)调整语言、悬停延迟和显示选项，即时生效。[首次使用引导](docs/guide.zh-CN.md#日常使用)仅在空库且未关闭过引导时自动弹出。关闭后保存 `onboardingDismissed: true`，可随时点「重新查看使用引导」。

| 可选字段 | 取值 | 默认值 |
| --- | --- | --- |
| `gridSizeGlobal` | `"small"`、`"medium"`、`"large"`（全页：168 / 200 / 248 px） | `"medium"` |
| `gridSizeAux` | `"small"`、`"medium"`、`"large"`（辅栏：156 / 184 / 220 px） | `"medium"` |
| `showSeconds` | `true` / `false`，控制图库时间和自动命名是否显示秒 | `true` |

图库使用本地时间 `MM/DD HH:mm:ss`，非当年的记录在前面加年份。关闭秒数后显示 `MM/DD HH:mm`。

### 工具与存储

* **[6 个模型可见工具 + CLI](docs/guide.zh-CN.md#模型可见的六个工具)**：提供 `iris_inspect`、`iris_index`、`iris_sheet`、`iris_overview`（`single` / `fold` / `pages`）、`iris_crop`、`iris_note`；协商 MCP Apps 会话后增加 15 个仅 App 可见工具（含 `iris_app_manage`，共 21 个），前端打包为单个自包含 HTML。
* **多选区 1:1 拼图**：`iris_crop` 默认（`--pack`）将多块切片拼成不超过 2000 × 2000 px 的 PNG，不缩放、不旋转，编号栏不遮挡原图像素。设 `pack: false`（CLI 用 `--no-pack`）可输出独立 PNG。读取 `outputPath` 或 `cropsDir/file`，用 `packedRegions[].region` 而非 `dst` 写笔记。MCP 按实际交付的选区分别记录 `cropEvidence`。
* **不可变原件库（Vault v1）**：原图按 SHA-256 存入 `blobs/` 永不改写，来源与像素级观察记录存入 `notes/`，支持重建的 `index.json` 负责跨会话秒查，`thumbs/` 与 `crops/` 独立配额。
* **资料库位置**：默认 `~/.agy-iris-vault`，Windows 首次运行时会检查旧库。可用系统文件管理器定位原图（Windows `explorer.exe` / macOS `open -R` / Linux `xdg-open`）。
* **[后台预热](docs/guide.zh-CN.md#后台预热)**：宿主确认挂载后，`iris_app_prewarm` 利用空闲缓存槽提前生成概览、选区切片或跨图拼图。点「冷回退 ↻」重试单项或整组，不重发草稿。在 MCP 服务环境设置 `AGY_IRIS_PREWARM=0` 即可关闭预热。
* **缓存上限**：`crops/` 默认限制为 120 张 PNG、含校验文件共 256 MiB（`AGY_IRIS_MAX_CROP_BYTES`）。「设置」和「健康与日志」只读显示生效上限。前台未命中时在资料库锁外渲染；缩略图命中时不取缓存锁、不扫描目录。

### 资料库管理与恢复

* **资料库管理**：可设置本库对话别名，编辑标题、摘要、标签与项目，切库不搬运文件。全页「健康与日志」可查看存储占用和操作日志、执行只读校验或单独清理派生缓存。
* **已发历史**：要清空当前对话的已发记录，点「本对话已发 → 清空本对话」；要清空整个库的已发记录，点「健康与日志 → 清空全部已发历史」。两者都不影响队列、原件和笔记。
* **[分级删除](docs/guide.zh-CN.md#资料库管理与删除)**：「快捷删除」和「删除记录」打开同一份预览。已有观察、核验记录、自定义标题或关联多个对话、项目时需二次确认。批量删除跳过已被替换的记录，删除计数异常变化时停止确认。删除影响**本库所有对话共用的整条记录**，不影响库外源文件。
* **[离线恢复](docs/guide.zh-CN.md#校验与恢复)**：`node src/cli.mjs verify` 只读校验并输出 JSON 报告。遇到 `lockReleased:false`，保留回执并离线恢复锁。遇到 `HARDLINK_REPAIR_REQUIRED`，先停止所有访问、备份并核对现场，再执行 `rebuild-index --repair-links`，随后重新校验。
* **[升级中断](docs/guide.zh-CN.md#挂载到-antigravity-与部署排障)**：包括 v0.5.4 在内的受管版本可直接升级，无需转换 Vault v1。若替换目录时中断，安装器根据父目录中的 `.tx.json` 诊断两次重命名的状态，不重放事务。

## 平台支持

**Windows 已通过真实 Antigravity Desktop 环境验证。** GitHub Actions CI 已在 **Windows、macOS、Linux** 三端覆盖 Node.js 测试（`npm test`）、`--target` 模拟部署与 `assets/app.html` 逐字节确定性构建校验；macOS 与 Linux 真机体验欢迎提交 [Issue](https://github.com/MiraCeo/agy-iris/issues) 和 [PR](https://github.com/MiraCeo/agy-iris/pulls)。

`npm test` 运行 `test/*.test.mjs`，不含离线 Edge 脚本。执行 `npm run build:app` 后，可用 Playwright 分别运行 `delete-governance.mjs`、`edge-gallery.mjs`、`edge-ux-check.mjs` 和 `edge-pointer.mjs`，详见[离线浏览器验收](docs/guide.zh-CN.md#离线浏览器验收)。

## 设计红线与明确不做

### 架构红线
* **极简运行时边界**：纯 JavaScript，运行时仅依赖 `jpeg-js@0.4.4` 与 `pngjs@^7.0.0`；单个自包含 `assets/app.html`，零外部 URL/CDN、零 source map、零 `localStorage` / `IndexedDB`。
* **打包预算**：`npm test` 回归上限为 `≤ 436 KiB`，要求 `Other vendor: 0 B`。构建时裁去包中未使用的 SDK 和 Zod 代码，不改动 `node_modules`。零写入构建检查要求逐字节一致且 `< 480 KiB`。本地构建从 480 KiB 起警告，超过 512 KiB 才失败。
* **纯本地、零侵入**：不启 HTTP 服务、不监听端口、不启后台守护进程或剪贴板常驻、不修改客户端二进制或 DOM、不注册每步阻塞 Hook、不调用云端同步或外部 OCR / 计费 API。
* **不可变原件**：原图永不改写、不重编码、不静默搬移；遇到损坏资料库或异常配置只报错并引导恢复，绝不静默覆盖。

### 明确不做
* 模型与 CLI 均不提供删除命令。清空队列、已发历史或缓存都不会删除图片记录。
* 不持久化图库选择，不跨页批量操作。
* 不访问宿主私有接口，不替换原生输入框控件。

## 后续方向

* **图像工具计划**：按填充率对宽图分块，用 `iris_diff` 对比图片。
* **工作流设想**：无需常驻进程的 `agy-iris clip` CLI、跨客户端复用、行内核验卡片，以及在宿主支持后接入 SEP-1865 `image` 块。

## 详细文档

* [使用、CLI 与排障手册](docs/guide.zh-CN.md)（[English Guide](docs/guide.md)）
* [完整协议与架构规范（SPEC.md）](SPEC.md)
* [实测校准与 323 轮跨模型盲测矩阵（含 `v0.3.1` `Pass^3`）](docs/empirical-calibration.md)

## 许可证

[MIT](LICENSE) · Copyright (c) 2026 MiraCeo
