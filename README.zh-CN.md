[English](README.md) · 简体中文

# agy-iris v0.3.0

面向 **Antigravity（`agy`）** 的本地无损原图资料库与视觉路由插件。**IRIS**（Immutable Raw Image Store，不可变原始图像资料库）按 SHA-256 去重归档无损原图，生成带原图坐标标尺的概览与多列折叠画布，并保存带像素坐标的核验记录，便于跨会话精准复用。

## 为什么保留原件？

> **模型自己也想看清楚——把截图压到 1024 px 省不了 1 个视觉 token，反而会逼模型多烧最高 7 倍的思考 token 去硬猜。**

在 Antigravity Desktop `44.9.1`（Windows）实测中，大图粘贴到聊天框后会缩至长边 **1024 px**（常转为有损 JPEG），而 `read_file` 可直读长边不超过 **2000 px** 的受测 PNG、JPEG 和 WebP。在全部 **4 个 Gemini 家族**（`Gemini Hydrogen`、`Gemini Helium`、`Gemini Carbon`［Low–High，无 XHigh］、`Gemini Neon`）× **全 15 个推理档位**上，`1024 px` 与 `2000 px` 消耗的视觉输入 token **逐 token 完全一致**（`1,135` / `1,101` / `1,069`）。

在 **178 轮独立隔离冷库盲测**中（135 轮 15 档跨模型矩阵 + 43 轮 `Gemini Neon High` 4 轨扩展，使用与 `v0.3.0` 同构的 `v0.2.5` 图像内核），`agy-iris` 取得 **`408 / 408 (100.0%)`** 全满贯：

### 全 15 推理档位同题面总账（135 跑 · 345 项客观真值）

| 实验臂 | 准确率 | 思考/输出 token | 估算视觉输入 | 无加权总 token | 墙钟耗时 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `1024 px` 粘贴等效（45 图） | 85/345 (24.6%) | 513,573 | 49,590 | 563,163 | 3,741 秒 |
| `2000 px` `read_file` 原图（45 图） | 253/345 (73.3%) | 422,423 | 49,590 | 472,013 | 3,017 秒 |
| **`agy-iris` 概览 / 折叠 / 1:1 精切（165 图）** | **345/345 (100.0%)** | **207,825** | 184,800 | **392,625 (-30.3%)** | **1,935 秒** *(纯 LLM 1,609 秒)* |

* **把多读切片的视觉输入全算进总账，总 token 依然最低**：即便按 1:1 无加权累加所有切片的视觉输入，`agy-iris` 总 token 仍比 `1024 px` 少 **30.3%**、比 `2000 px` 少 **16.8%**；而在 Antigravity 配额与 Gemini API / PAYG 计费中权重更高的**思考与输出 token**，更是直接比 `1024 px` 下降 **59.5%**、比 `2000 px` 下降 **50.8%**。
* **严格 1 图 vs 1 图（`F2 900×7200` 8:1 极端长条）**：在 7 个靠单张 3 列 `fold` 概览 **0 切片**通关的档位上，`agy-iris Fold`（`70/70`、`22.2k` 输出、`255 秒`）对比 `2000 px`（`39/70`、`37.2k` 输出、`397 秒`），准确率 **+44.3 pp**、输出 token **省 40.2%**、耗时 **快 1.56 倍**；对比 `1024 px`（`0/70`、`66.2k` 输出、`685 秒`），准确率 **+100.0 pp**、输出 token **省 66.4%**、耗时 **快 2.69 倍**。
* **清晰像素对思考算力的降维打击**：`Gemini Carbon (Low) + agy-iris`（`23/23`、`2,645` 输出、`100 秒`）对比 `Gemini Neon (XHigh) + 1024 px`（`7/23`、`198,404` 输出、`1,434 秒`），准确率 **+69.6 pp**、输出 token **省 75 倍**、耗时 **快 14.3 倍**。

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

## 核心功能一览

* **不可变原件库（Vault v1）**：原图按 SHA-256 存入 `blobs/` 永不改写，来源与像素级观察记录存入 `notes/`，支持重建的 `index.json` 负责跨会话秒查，`thumbs/` 与 `crops/` 独立配额。
* **IRIS Vault 辅栏与全页图库**：支持点击、拖拽与 `Ctrl+V` 无损上传（单张 ≤100 MiB），每个对话最多挂载 8 项整图或 Shift 框选区域；提供「文件夹」与「总览」（按日期/项目/大小分组）双视图及平移/缩放/EXIF 检验工作台。
* **极简 3 项设置**：资料库目录（预览确认、切库绝不搬运存档）、语言（跟随宿主 / 简体中文 / English）、悬停预览延迟（关闭 / 200 / 400 / 800 ms），通过 `~/.agy-iris/config.json` 在 CLI、MCP 与 App 间共享。
* **5 个模型可见工具 + CLI**：提供 `iris_inspect`、`iris_index`、`iris_overview`（`single` / `fold` / `pages`）、`iris_crop`、`iris_note`；协商 MCP Apps 会话后增加 13 个仅 App 可见工具（共 18 个），前端打包为单个 `≤512 KiB` 自包含 HTML。
* **跨平台零崩溃默认值**：全平台默认 `~/.agy-iris-vault`（Windows 首次运行一次性检查旧库 `D:\agy-iris-vault`），支持跨平台定位原图（Windows `explorer.exe` / macOS `open -R` / Linux `xdg-open`）。

## 平台支持

**Windows 已通过真实 Antigravity Desktop 环境验证。** macOS 和 Linux 已具备跨平台路径与文件管理器支持，待社区实测，欢迎提交 [Issue](https://github.com/MiraCeo/agy-iris/issues) 和 [PR](https://github.com/MiraCeo/agy-iris/pulls)。

## 设计红线与明确不做（v0.3.0）

### 架构红线
* **极简运行时边界**：纯 JavaScript，运行时仅依赖 `jpeg-js@0.4.4` 与 `pngjs@^7.0.0`；单个自包含 `assets/app.html`（≤512 KiB），零外部 URL/CDN、零 source map、零 `localStorage` / `IndexedDB`。
* **纯本地、零侵入**：不启 HTTP 服务、不监听端口、不启后台守护进程或剪贴板常驻、不修改客户端二进制或 DOM、不注册每步阻塞 Hook、不调用云端同步或外部 OCR / 计费 API。
* **不可变原件**：原图永不改写、不重编码、不静默搬移；遇到损坏资料库或异常配置只报错并引导恢复，绝不静默覆盖。

### 明确不做（v0.3.0）
* 暂不提供人工编辑元数据或删图功能（待来源展示齐备与 UI 显式二次确认机制完善后纳入）。
* 暂不提供从详情跳转到 IRIS 文件夹、队列拖拽排序或单击与双击的手势区分。
* 不接入宿主私有 `ConversationService`，不强行注入聊天框药丸缩略图（等待宿主原生能力支持）。

## 后续计划（TODO）

* **`v0.3.1`（后台预热与打磨）**：待发送队列后台预热 `overview`/选区缓存（消除冷态解码延迟）、微调长图 `fold` 概览直停与 `iris_crop` 边距提示，并收口 `v0.3.0` 盲审留存的 3 个低概率边缘用例。
* **`v0.4.0`（交互升级与图库治理）**：详情页跳转 IRIS 文件夹、待发送队列拖拽排序、单击/双击区分、搜索与筛选区重构、初次使用引导遮罩、人工元数据编辑与二次确认删图、`<260 px` 紧凑态与系统文件夹选择/缓存控制。
* **`v0.5.0`（快捷采集与生态扩展）**：零常驻 `agy-iris clip` CLI、行内核验卡片、跨客户端复用，以及跟进宿主对 SEP-1865 `image` 块的支持。

## 详细文档

* [使用、CLI 与排障手册](docs/guide.zh-CN.md)（[English Guide](docs/guide.md)）
* [完整协议与架构规范（SPEC.md）](SPEC.md)
* [实测校准与 178 轮跨模型盲测矩阵](docs/empirical-calibration.md)

## 许可证

[MIT](LICENSE) · Copyright (c) 2026 MiraCeo
