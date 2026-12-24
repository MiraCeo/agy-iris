# agy-iris v0.1.2 规格说明（SPEC）

**IRIS = Immutable Raw Image Store**（不可变原始图像资料库）。

`agy-iris` 是一个面向 **Antigravity（`agy`）** 的本地优先、纯 JavaScript（零原生二进制依赖）图像资料库与视觉路由插件，提供 **CLI** 与 **标准 Stdio MCP** 两套入口。

---

## 1. 背景与要解决的问题

经本地实测，当前客户端在图像处理上普遍存在两个极端：
* **Antigravity 聊天贴图**：实测长边超过 `1024px` 时，落盘图会被缩至长边 `1024px` 并编码为有损 JPEG；长边 `≤1024px` 时可能保留原尺寸，但不保证逐字节保留原件。对话气泡中的 `320px / ~10 KB` 缩略图不能用于还原原图或核实密集文字。
* *（背景对照：Codex 将多 MB 无损 PNG Base64 反复内联写进会话 JSONL，导致单会话体积上 GB、总历史膨胀数十 GB。）*

`agy-iris` v0.1 专攻 **Antigravity**，将「本地不可变归档」与「模型按需视觉读取」彻底解耦：
1. 原件按 `SHA-256` 无损落盘、永不改写、去重外链；
2. 伴生笔记与总索引均采用严格结构化 JSON，支持来源溯源、标题分离与精度分级；
3. 已核实笔记优先，概览足够就停止；需要精读时再从原件 1:1 切图。像素读取交还给 Antigravity 内置 `read_file`。

尺寸阈值、视觉 token 和缩放取舍见[实测校准](docs/empirical-calibration.md)。

---

## 2. 目录与双层 JSON 文件契约

默认资料库根目录：`D:\agy-iris-vault`（可通过环境变量 `AGY_IRIS_VAULT` 或命令行 `--vault <dir>` 覆盖）。

```text
<VAULT_DIR>/
  index.json                      # 全局轻量总索引（schemaVersion: 1，原子落盘）
  blobs/<aa>/<sha256>.<ext>       # 不可变无损原件（纯 sha256 命名，只读永不修改）
  notes/<aa>/<sha256>.json        # 单图结构化伴生档（schemaVersion: 1，来源/标题/分级读图记录）
  crops/<name>.png                # 派生预览图与 1:1 切片（可重建，LRU 淘汰）
  .vault.lock/<pid>-<token>/      # 持锁期间存在的独占目录及本次持有者标记
```

### 2.1 不可变性、并发锁与权威源边界
* **原件只发布一次**：同目录临时文件通过硬链接发布至规范 SHA 路径。首次写入含 `verified-1:1` 的记录时，新原件须先回读临时文件，校验 SHA 和图像头，成功后才发布。已有目标或 `EEXIST` 时重新计算磁盘 SHA；不支持硬链接则失败，不回退到会覆盖目标的 rename。临时链接清理失败不改变发布结果。可变 JSON 和派生 PNG 才使用同目录临时文件 + 有限重试的原子替换。
* **跨进程互斥**：原子创建 `.vault.lock/`，持有者使用唯一子目录标识。同步写入、重建、校验及派生缓存批次受同一把锁保护。等待采用单调时钟、退避及默认 10 秒超时；不根据 mtime 或 PID 自动删锁。正常释放仅删除自己的标记和空锁目录。崩溃遗留锁须在所有访问程序停止后离线处理，不得在线抢锁。
* **权威源与恢复**：每次先写权威 note，再写 index 投影；这不是跨文件事务。索引提交失败后应重建，不要重复追加。非空库缺索引禁止按空库写入。`verify` 与 `rebuild-index` 同步比对旧索引键、物理原件和权威笔记，分块计算 SHA，核对规范路径、扩展名、格式、MIME、宽高、字节数、位深与方向。重建可以修复索引漂移或补录完整配对；遇到缺档、孤儿、重复、头部矛盾或不可解析的旧索引则中止，不覆盖原索引。
* **旧版迁移**：全库校验通过后才回填旧 note 缺失的位深、方向和统计。图像字段来自真实原件；统计优先保留同 SHA 的有效旧索引值，否则按现存来源和观察时间估算，不声称还原无法推知的历史。源文件修改时间不是归档副本的修改时间。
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
      "bitDepth": 8,
      "exifOrientation": 1,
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
    "bitDepth": 8,
    "exifOrientation": 1,
    "fileMtime": "2026-12-21T02:40:00.000Z"
  },
  "firstSeenAt": "2026-12-23T12:00:00.000Z",
  "lastSeenAt": "2026-12-23T12:05:00.000Z",
  "seenCount": 1,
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
* `verified-1:1`：仅限实际核对过的原件、原生分页和未被宿主再次缩放的 1:1 精切。折叠图、带标尺的单图、缩放单图与缩放分页均不得作为 1:1 证据。
* **护栏**：对长边 `>2000px` 的图片写入 `verified-1:1` 时，必须提供图内整数 `region`，或在完整读完 1:1 分块后显式传 MCP `full:true` / CLI `--full`，二者互斥。落盘整图记为 `"full"`。已有 `verified-1:1` 不因后续概览降级。路径入库、笔记区域校验与切图预检绑定到同一份字节快照。
* **来源**：按路径导入或按 SHA/前缀 inspect 并指定新会话时记录来源，纯引用的 `path` 为 `null`。同一来源重复访问更新时间并累加 `seenCount`，不以去重后的 sources 长度代替计数。标题和摘要分别保留至多 160、240 个 Unicode 码点。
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
   * **解码预算保护**：`pixelOpsSupported` 同时要求 8 位 PNG/JPEG、≤64,000,000 像素、≤100 MiB；这是准入条件，不保证受损文件可解码。单次 `crop` 在分配前检查累计切片数，上限 32。
2. **单矩形概览（v3）**：
   * 优先级：显式 `maxSide` → `AGY_IRIS_OVERVIEW_MAX_SIDE` → 2000，钳制至 256–2000。默认外置标尺占左 52、上 28 px，先扣除得到 `availW/availH`。两轴都能容纳则为 `native-1:1`；无标尺且能容纳时直接返回原件。
   * 令 `fit = min(availW/W, availH/H)`。`integer` 在需要缩小时取 `k = ceil(1/fit)` 做 1/k BOX。`auto` 在两轴向上取整后仍不超框的最简分数中选最大的 `p/q`（0 < p < q ≤ 8）。若该值低于 `0.95 × fit` 或无候选，连续 `area-fit` 填充目标框。
   * 命中比例时返回 `ratio:{p,q}`，内容尺寸按各轴 `ceil(n × p/q)`。p=1 用 `integer-box-1/q`，否则用 `rational-area-p_q`。目标像素 u 覆盖 `[u×q/p, min(n,(u+1)×q/p))`，按实际交集面积和预乘 Alpha 归一，不补透明像素。
   * 标尺只标注 `0 ≤ x < n`；整数和有理数按 `floor(x×p/q)` 映射，连续缩放按实际内容尺寸等比例映射。总尺寸含标尺不超预算；单矩形内核本身不折叠、不分页。
3. **局部精读（`crop`）**：
   * 所有坐标均为**原图像素坐标**，采用严格半开区间交集计算，**空交集直接报错**（绝不伪造 1×1 边缘像素）。
   * 永远输出 **1:1 原生像素无损 PNG**；单框超 `1800px` 且 `autoTile: true` 时自动按 `60px` 重叠区拆块；`grid` 使用 `Math.floor(i * W / cols)` 严格分界并拒绝负重叠或超像素数网格。
4. **临时切片配额（LRU）**：
   * `crops/` 仅管理完整 SHA-256 + 算法版本的派生 PNG（当前 v3），默认上限 **120**（`AGY_IRIS_MAX_CROPS` 可覆盖）。按 mtime 近似 LRU，保护最近 5 秒的输出。`crop` 和 `pages` 整批预留，超配额则写入前拒绝；多图 `inspect` 逐项预留，后续项不得淘汰本批已生成或复用的概览。容量不足仅该项返回 `overviewError`，返回前用短锁刷新成功路径的保护时间。

### 3.1 四通道与证据上限（v0.1.2）

`single` 看全图，`fold` 找位置，`pages` 连续阅读，`crop` 回原图精读。`layout:"auto"` 只在 single 和 fold 中选择。原图尺寸记作 W×H，短边 S、长边 L，H ≥ W 时长轴为 y，否则为 x。所有区域均为原图未旋转矩阵的 0-based 半开区间。`dst` 和 `u` 只描述派生图位置，不是笔记坐标。

| 输出 | pixelExact | maxNoteLevel |
| --- | --- | --- |
| single 无标尺且直接返回原件 | true | verified-1:1 |
| single 派生图、所有 fold、缩放 pages | false | overview |
| 原生 pages（P=Q=1） | true | verified-1:1 |

* T 为钳制后的 `maxSide`，默认 2000。单图与折叠默认有标尺，分页默认无标尺。禁止 fold 关闭标尺、pages 开启标尺；auto 关闭标尺固定走 single。仅显式 fold/pages 接受 `overlap`，默认 120，须为 0 到 `floor(T/2)` 的安全整数。
* 共用分段：一段覆盖全部；多段时给定长度 B、段数 N、重叠 O，取 `t(i)=floor(i×(B−O)/N)`，第 i 段为 `[t(i), t(i+1)+O)`（i 从 0 开始）。
* 新派生 PNG 统一使用 RGBA、Paeth（filter 4）及 deflateStrategy 3。单图与切片沿用 v3 缓存；折叠和分页分别使用 `_ov_v3_f1_m{T}_o{O}_{a|i}_k{k}.png`、`_ov_v3_pg1_m{T}_o{O}_{a|i}_{01..32}.png`，均以完整 SHA 为前缀。

### 3.2 折叠导航

O 为**原图像素**，必须小于 L。竖图分栏 C1…，横图分行 R1…，方向不变。对 k=2、3、4 试算，栏间隔 4 px。令 `slot=floor((T−(k−1)×4)/k)`，竖图短/长预算为 `slot−52, T−28`，横图为 `slot−28, T−52`。排除非正预算和空段。按最大栏 `S × (ceil((L−O)/k)+O)` 复用矩形缩放内核，各栏共用比例。选实际倍率最大者（平局取更小 k），连续拟合的倍率按渲染长边与最大栏长之比计算。

自动折叠要求有标尺、L > T、L ≥ 2S 且折叠倍率至少为单图的 1.25 倍；显式 fold 只要求几何可行。标尺从本栏原图起点往上取整至刻度倍数，严格小于终点。透明像素不与底色合成。`strips[].src` 是原图 [x,y,w,h]，`dst` 是不含标尺的拼图内容框。

`readingBands` 是**同 T、同 mode、默认输出重叠 120** 的分页读取区投影，不是折叠栏。每项含页号、原图 region、两边是否均 ≤2000 的 `fitsSingleCrop`。当它为 true 且长边为 1801–2000 px，须显式传 `autoTile:false` 才能单片读取。超页数限制时仍返回导航图、`pageCount/pagesPixelExact` 和 `bandsOmitted/bandsOmittedReason`，不展开数组。

### 3.3 短边优先分页

1. O 为**输出像素**。短边 S ≤ T 时 P/Q=1/1；否则 integer 取 1/ceil(S/T)，auto 先试 95% 有理数窗口，未命中将 T/S 精确约分。虚拟短边 `U=ceil(SP/Q)`、长边 `V=ceil(LP/Q)`；V ≤ T 只出一页，否则 `N=ceil((V−O)/(T−O))`。
2. 在 V 上分段。虚拟区间 [a,b) 对应原图 `readRegion` 长轴 [A,D)，其中 `A=floor(aQ/P)`、`D=min(L,ceil(bQ/P))`。最外边界为 0 与 L，内部边界为 `floor((前页D+本页A)/2)`。相邻边界之间为 `coreRegion`，各归属区包含于对应读取区且无缝、不重叠地覆盖原图。短轴总是原图全宽或全高。
3. 不构造虚拟大图，也不先裁 readRegion 再拟合。每页用全局偏移 `u=a` 直接采样同一原件。对全局输出坐标 g，取分子区间 `[gQ,min((g+1)Q,srcLen×P))` 与源像素区间 `[nP,(n+1)P)` 的交长；两轴权重相乘，预乘 Alpha 后按真实覆盖归一。P=1 时走整数 BOX 或原生切片。相邻页重叠区解码 RGBA 必须逐字节相等。
4. 先检查解码资格，再检查 N ≤ min(32, maxCrops)，入库前完成。超限时 `InvalidParamsError.details` 包含 `error:"PAGE_LIMIT_EXCEEDED"`、`requiredPages`、`limit` 与建议，MCP 通过 `-32602 / error.data`、CLI 通过 stderr JSON 返回。全部命中不解码；缺页时仅解码一次，逐张编码、原子写入。

---

## 4. 工具与接口面（Antigravity MCP + CLI 同构）

* **Stdio**：`src/mcp-entry.mjs` 无条件启动。支持 `2025-03-26`（含批处理）和 `2024-11-05`，不支持的版本协商至前者。状态为 `uninitialized → initializing → ready`：单独发送一次 `initialize`，再发无 id 的 `notifications/initialized`。就绪前拒绝工具调用和列表，允许 ping。通知不回包，混合批次仅返回需要响应的项。
* **错误**：解析错误 `-32700`，非法请求、非法 ID 或握手顺序 `-32600`，未知方法 `-32601`，未知工具或参数错误 `-32602`；执行失败用 `isError:true` 和结构化错误文本。
* **结果**：每个工具的 `content[0].text` 是 ≤8000 UTF-8 字节的合法 JSON，限制不含 JSON-RPC 外壳、工具声明或批次数组。列表及长笔记按完整项裁减并标记 `truncated`、省略数量和可容纳的完整路径；过长路径不截半。实际读图与长笔记由 Antigravity 内置 `read_file` 完成。
* **检查**：`iris_inspect` 接受 1–20 个路径或 SHA 引用。默认仅对单张长边 >2000、支持像素处理且未核实的图片生成一张 auto 导航图。`overview:false` 关闭，`true` 强制（最多 3 项，跳过不支持的图）。串行按 SHA 复用，按项持锁、批末刷新。成功附 `overviewPath/overviewSize/overviewStrategy/overviewCached/overviewLayout` 和精度；fold 另附 `foldAxis/foldCount/pageCount/pagesPixelExact`，单图还附栏和阅读带。渲染失败用 `overviewError`，不撤销入库。
* **长条**：保留 `isLongStrip` 兼容判定（原图长边 >2000、长短比 ≥3，默认单矩形内容短边 <500），它不决定是否折叠。通读可 `overview:false` 跳过导航，再显式请求 pages。
* **分页清单**：每页含 `page/suffix/size/u/readRegion/coreRegion/cached`，页号从 1 开始。按 `cropsDir` 加 `filePrefix + suffix` 定位。整份清单若因绝对路径超出 8000 字节则改用 `cropsDir:"crops", relativeToVault:true` 并重新计量，不截页、不丢坐标和精度。
* **批量记录**：`iris_note` 的 `observations` 为 1–32 条 `{level,content,region?,full?}`，与同名顶层单条字段互斥。共用标题、摘要、标签、项目、客户端、模型和会话。单次持锁先校验整批；只要有一条 verified 就复验一次原件。按已有最大编号连续分配 ID，整批一次写 note、一次更新 index。
* **收据**：返回 `shortId/sha256/appended/firstId/lastId/noteStatus/noteCommitted/indexUpdated` 及可容纳的 `notePath/userTitle/aiTitle/summary/tags/clients`，不回显观察正文。权威 note 已提交但索引失败时明确返回 `noteCommitted:true, indexUpdated:false, recovery:"rebuild-index"`。先恢复，不重放。
* **切片**：`boxes`、`grid` 必须二选一。单片优先保留 `crops[0].outputPath`；多片统一返回 `cropsDir` 和完整 `crops:[{file,region,label?}]`，按目录拼接文件名。超长标签可省略（`labelsOmitted:true`），超长公共目录改为库相对路径（`relativeToVault:true`）。最多 32 块，绝不裁掉切片条目。CLI 保留逐项绝对路径。

| MCP 工具名 | CLI 子命令 | 职责 |
| :--- | :--- | :--- |
| `iris_inspect` | `inspect <paths...>` | 批量算 SHA-256、无损入库、记录来源（`client`/`via`/`conversationId`），返回元信息与已有笔记状态 |
| `iris_overview` | `overview <ref>` | 选择 auto、single、fold 或 pages，显式调整缩放、标尺与重叠 |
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
