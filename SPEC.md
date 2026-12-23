# agy-iris v0.1 规格说明（SPEC）

**IRIS = Immutable Raw Image Store**（不可变原始图像资料库）。

`agy-iris` 是一个面向 **Antigravity（`agy`）** 的本地优先、纯 JavaScript（零原生二进制依赖）图像资料库与视觉路由插件，提供 **CLI** 与 **标准 Stdio MCP** 两套入口。

---

## 1. 背景与要解决的问题

经本地实测，当前客户端在图像处理上普遍存在两个极端：
* **Antigravity 现有行为（破坏性压图）**：聊天输入框贴图在落盘层即被压成 `1024px` 有损 JPG 并丢弃原图；对话记录气泡内仅存 `320px / ~10 KB` 缩略图，回看与右键复制/保存均丢失原画质，且高密度大图（如 `3312×2985` 表格）容易引发模型静默幻觉。
* *（背景对照：Codex 将多 MB 无损 PNG Base64 反复内联写进会话 JSONL，导致单会话体积上 GB、总历史膨胀数十 GB。）*

`agy-iris` v0.1 专攻 **Antigravity**，将「本地不可变归档」与「模型按需视觉读取」彻底解耦：
1. 原件按 `SHA-256` 无损落盘、永不改写、去重外链；
2. 伴生笔记与总索引均采用严格结构化 JSON，支持来源溯源、标题分离与精度分级；
3. 模型按「已核实笔记优先 → 整数倍 `BOX` 带标尺全景初看 → 原件 1:1 局部无损精切」分层读图，并把最终像素读取交还给 Antigravity 内置零审查、`≤2000px` 逐字节直传的 `read_file`。

---

## 2. 目录与双层 JSON 文件契约

默认资料库根目录：`D:\agy-iris-vault`（可通过环境变量 `AGY_IRIS_VAULT` 或命令行 `--vault <dir>` 覆盖）。

```text
<VAULT_DIR>/
  index.json                      # 全局轻量总索引（schemaVersion: 1，原子落盘）
  blobs/<aa>/<sha256>.<ext>       # 不可变无损原件（纯 sha256 命名，只读永不修改）
  notes/<aa>/<sha256>.json        # 单图结构化伴生档（schemaVersion: 1，来源/标题/分级读图记录）
  crops/<name>.png                # 派生预览图与 1:1 切片（可随时清空重建，FIFO 自动轮转）
```

### 2.1 不可变性、并发锁与权威源边界
* `blobs/<aa>/<sha256>.<ext>` **仅使用纯 64 位十六进制 `sha256` + 原始格式后缀命名**，绝不嵌入人工标题或 AI 标题；发布新原件采用同目录临时文件 + 非覆盖硬链接（遇 `EEXIST` 校验已有原件真实 `SHA-256`，仅在不支持硬链接的文件系统回退原子重命名）。
* **权威源与投影关系**：`notes/<aa>/<sha256>.json` 是元数据与读图记录的**唯一权威来源**，`index.json` 是可重建投影；库中已有 `blobs/` 或 `notes/` 而 `index.json` 缺失时拒绝按空库覆盖，需通过 `agy-iris rebuild-index` 从 `notes/` 与 `blobs/` 恢复。
* **跨进程写锁**：所有写入操作（入库、写笔记、改元数据、重建索引）均受 `<VAULT_DIR>/.vault.lock` 独占锁保护（覆盖完整 read-modify-write 周期，含等待超时与失效锁自动恢复）。
* 标题拆分为三个独立字段保存在 `notes/<aa>/<sha256>.json`（并在 `index.json` 同步一份供快速检索）：
  * `userTitle`：用户手动命名的标题，**程序级禁止 AI MCP 工具覆盖**（仅显式 CLI `--user-title` 可修改）；
  * `aiTitle`：AI 读图后生成的简洁语义标题；
  * `originalNames`：原文件入库时的磁盘文件名列表。

### 2.2 `index.json` 结构（全局轻量总目录，v1）
仅保留全局检索、筛选与快速统计必需的轻量字段（不塞长篇逐字观察正文）：

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-12-23T12:00:00.000Z",
  "items": {
    "<sha256>": {
      "sha256": "<64-hex>",
      "ext": "png",
      "format": "png",
      "mimeType": "image/png",
      "width": 3312,
      "height": 2985,
      "bytes": 1503555,
      "blobRelPath": "blobs/bf/bfb9471e....png",
      "noteRelPath": "notes/bf/bfb9471e....json",
      "noteStatus": "none",
      "userTitle": "",
      "aiTitle": "",
      "summary": "",
      "tags": [],
      "projects": ["demo-metrics"],
      "clients": ["agy"],
      "originalNames": ["quarterly-comparison.png"],
      "fileMtime": "2026-12-21T02:40:00.000Z",
      "firstSeenAt": "2026-12-23T12:00:00.000Z",
      "lastSeenAt": "2026-12-23T12:00:00.000Z",
      "seenCount": 1
    }
  }
}
```

### 2.3 `notes/<aa>/<sha256>.json` 结构（单图伴生结构化档，v1）
存放单张图的完整来源溯源与分级读图记录，供模型读取、校验器审计及后续 v0.2 面板直接按坐标叠加画框：

```json
{
  "schemaVersion": 1,
  "sha256": "<64-hex>",
  "blobRelPath": "blobs/bf/bfb9471e....png",
  "image": {
    "format": "png",
    "mimeType": "image/png",
    "width": 3312,
    "height": 2985,
    "bytes": 1503555,
    "fileMtime": "2026-12-21T02:40:00.000Z"
  },
  "userTitle": "",
  "aiTitle": "季度核心指标与版本对比总表",
  "summary": "9列16行季度业务指标对比表。",
  "tags": ["table"],
  "projects": ["demo-metrics"],
  "clients": ["agy"],
  "originalNames": ["quarterly-comparison.png"],
  "sources": [
    {
      "client": "agy",
      "via": "local-path",
      "conversationId": "00000000-0000-4000-8000-000000000001",
      "path": "/path/to/demo-metrics/quarterly-comparison.png",
      "recordedAt": "2026-12-23T12:00:00.000Z"
    }
  ],
  "observations": [
    {
      "id": "obs_1",
      "recordedAt": "2026-12-23T12:05:00.000Z",
      "level": "verified-1:1",
      "region": { "x": 1920, "y": 2000, "w": 1392, "h": 985 },
      "client": "agy",
      "model": "gemini-4-neon-high",
      "conversationId": "00000000-0000-4000-8000-000000000001",
      "text": "逐字核实的客观内容..."
    }
  ]
}
```

### 2.4 伴生记录精度分级（防幻觉固化）
* `none`：尚未记录任何 `observations`。
* `overview`：基于全景/缩放视图的粗看概览（版式、模块划分、主题），**不得**作为密字或精确数字的唯一依据。
* `verified-1:1`：基于无损原件（长边 `≤2000px` 原图，或明确记录原图像素坐标 `{ x, y, w, h }` 的 1:1 切片）逐字核实后的客观事实。
* **护栏**：对长边 `>2000px` 的图片写入 `verified-1:1` 时，必须提供具体 `region` 坐标（或仅在完整读完 1:1 分块后显式传 `"full"`）；已有 `verified-1:1` 状态不会被后续 `overview` 观察降级。
* **明确不记**：不存 Base64 缩略图、不提取 EXIF GPS/设备隐私字段、不在 `observations` 里混入当前任务主观推断。

---

## 3. 缩放、标尺与裁切算法规则

Antigravity 内置 `read_file` 经实测遵循统一阈值：
* 长边 `≤ 2000px` 的 PNG / JPEG / WebP：逐字节原样直传；
* 长边 `> 2000px`：自动降采样并重编码为 `2000px` JPEG。

据此制定确定性规则（默认 `maxSide = 2000`）：

1. **格式支持与坐标体系（纯 JS，零原生二进制）**：
   * 零依赖严格文件头解析与无损入库：**PNG / JPEG / WebP / GIF / BMP** 全支持（校验容器/块长度、`IHDR`、合法 DIB 类型、段边界与 `EOI`）。
   * 像素级缩放与裁切（`pngjs` + `jpeg-js`）：仅支持 **8-bit PNG / JPEG**；**16-bit PNG** 明确拒绝纯 JS 像素切图（防静默降为 8-bit 违背 1:1 无损承诺）；`≤2000px` 的 WebP/GIF 直接走 `read_file` 原样直读；`>2000px` 的非 8-bit PNG/JPEG 不走本地精切流程。
   * **EXIF Orientation 坐标口径**：解析 JPEG 时仅读取 `0x0112` Orientation 标签（绝不读取 GPS/设备隐私字段）；所有尺寸、标尺与切图坐标统一使用**原始解码像素矩阵坐标系**，当 `exifOrientation !== 1` 时在 `inspect`/`overview` 中显式标注。
   * **解码预算保护**：单图解码上限 `64 MP` / `100 MB`，单次 `crop` 最多展开 `32` 块切片。
2. **全景初看（`overview`）**：
   * 先将 `maxSide` 钳制至 `[256, 2000]`；若原图长边 `≤ maxSide` 且 `ruler: false`，不生成派生文件，直接返回 `blobs/` 原件路径。
   * 若原图长边 `> avail`：
     * `origMaxSide > 2400`（或显式 `mode: "integer"`）：选取最小整数分母 `k`，采用 `Math.ceil` 尺寸 + 边缘块按实际像素数平均 + **预乘 Alpha 权重**的 **`k×k` BOX 区域平均**（不丢末行、零非整数摩尔纹、零透明色渗透）；
     * `2001 <= origMaxSide <= 2400` 且 `mode: "auto"`：采用预乘 Alpha 区域平均（Area resampling）轻缩至目标框。
   * **外置像素标尺（默认开启 `ruler: true`）**：在生成图**外侧**扩展浅色边距（上 28px、左 52px）绘制 5×7 点阵刻度（标注 0-based 原图像素坐标，刻度严格 `< origW / origH`），总宽高严格 `≤ maxSide`。
3. **局部精读（`crop`）**：
   * 所有坐标均为**原图像素坐标**，采用严格半开区间交集计算，**空交集直接报错**（绝不伪造 1×1 边缘像素）。
   * 永远输出 **1:1 原生像素无损 PNG**；单框超 `1800px` 且 `autoTile: true` 时自动按 `60px` 重叠区拆块；`grid` 使用 `Math.floor(i * W / cols)` 严格分界并拒绝负重叠或超像素数网格。
4. **临时切片配额（LRU）**：
   * `crops/` 内仅管理本程序命名（含完整 64 位 SHA-256 与算法版本号 `v1`）的派生 PNG，默认上限 **120**（`AGY_IRIS_MAX_CROPS` 可覆盖），按最近使用时间（LRU）淘汰旧文件，且淘汰时严格保护本次返回批次（批次唯一输出超配额直接报错）。

---

## 4. 工具与接口面（Antigravity MCP + CLI 同构）

所有 MCP 工具返回均为在对象层严格裁减后的合法 JSON（`≤ 8000` UTF-8 字节，绝不截断 UTF-8 字符或破坏 JSON，绝不内联 Base64 图像）；协议支持真实版本白名单（`2025-03-26` 含 JSON-RPC 批处理数组、`2024-11-05`），通过独立无条件入口 `src/mcp-entry.mjs` 兼容 Windows junction 挂载；实际读图与读长笔记交还内置 `read_file`。

| MCP 工具名 | CLI 子命令 | 职责 |
| :--- | :--- | :--- |
| `iris_inspect` | `inspect <paths...>` | 批量算 SHA-256、无损入库、记录来源（`client`/`via`/`conversationId`），返回元信息与已有笔记状态 |
| `iris_overview` | `overview <ref>` | 生成（或复用）带外置原图像素标尺的整数倍 `BOX` 概览 PNG |
| `iris_crop` | `crop <ref>` | 按原图坐标框数组或 `grid` 一次切出多块 1:1 无损 PNG 切片 |
| `iris_note` | `note <ref>` | 读取、更新 AI 元信息（`aiTitle`/`summary`/`tags`）或追加分级结构化 `observations` |
| `iris_index` | `index` | 按 `client`/`project`/`tag`/`noteStatus`/`conversationId`/`query` 检索全局 `index.json` |
| *(CLI 专用)* | `verify` | 离线校验所有 `blobs/` 的 SHA-256、所有 `notes/*.json` 契约合法性与 `index.json` 镜像一致性 |
| *(CLI 专用)* | `rebuild-index` | 从权威 `notes/*.json` 与 `blobs/` 重建 `index.json`（修复索引丢失/中断） |

---

## 5. v0.1 明确不做什么

* **不做**客户端界面注入、聊天气泡 `320px` 缩略图替换或浏览器/侧栏 UI（留待 v0.2 静态页/官方侧栏面板、v0.3 可选 Powertools 伴生扩展）。
* **不做**非 Antigravity 宿主适配（Codex 仅作背景对照，不纳入 v0.1 方案）。
* **不做**后台守护进程、剪贴板监听、每步阻塞 Hook、自定义 Agent、云端同步或外部 OCR/模型计费调用。
