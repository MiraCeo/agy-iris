# agy-iris v0.2.5

**IRIS = Immutable Raw Image Store**（不可变原始图像资料库）

面向 **Antigravity（`agy`）** 的本地无损原图资料库与视觉路由插件。运行时仅依赖纯 JavaScript 的 `jpeg-js` 和 `pngjs`，提供 **CLI**、**Stdio MCP** 以及 **IRIS Vault 辅栏和全页图库**。

## 核心能力

* **不可变原件库（`blobs/`）**：按纯 `SHA-256` 去重存储无损原图，永不改写，标题与来源全部外置。
* **双层结构化 JSON（`index.json` + `notes/<aa>/<sha256>.json`）**：轻量总目录用于跨会话秒查（含 `clients`、`projects`、`userTitle`、`aiTitle`、`fileMtime`、`noteStatus`）；单图伴生 JSON 记录详细来源（`client` / `via` / `conversationId` / `path`）与带像素坐标的分级观察记录（`overview` / `verified-1:1`）。
* **单图、折叠、分页、精切**：纯 JS（`pngjs` + `jpeg-js@0.4.4`）处理非交错 8 位 PNG 和受支持的 8 位 JPEG（≤64 MP、≤100 MiB，JPEG 估算解码记账 ≤1 GiB）。超预算原件仍可流式归档。派生 PNG 使用 Paeth 过滤，保留透明通道；原件不重编码。
* **可恢复提交**：`.pending/` 记录建档最终状态或重建投影的意图，不重放追加操作。`verify` 只诊断，图库只读浏览不触发恢复；常规写入和模型读取遇到待恢复项会取锁复核。根目录可用别名；库内受管路径禁止符号链接、目录联接及特殊文件。

完整契约见 [SPEC.md](SPEC.md)；尺寸、视觉成本及复测条件见[实测校准](docs/empirical-calibration.md)。

## 快速开始

需要 **Node.js >= 20**。资料库应位于支持硬链接的本地文件系统（例如 NTFS）。原件发布不支持覆盖式回退。

```powershell
cd agy-iris
npm ci
npm run build:app
npm test
```

可选离线验收：本机已有 Edge、Playwright 和历史标签 `v0.2.4`时，将 `IRIS_PLAYWRIGHT` 指向外部 Playwright 包目录，执行 `node test/browser/edge-gallery.mjs`。脚本用新建的临时浏览器配置及模拟 MCP 宿主加载两版打包 HTML，在多档尺寸分别核对辅栏和全页；截图和 `report.json` 存放在输出的临时目录。不需要安装插件或打开资料库。

### IRIS Vault：辅栏投递与全页图库

在声明 MCP Apps 的 `2025-11-25` 会话中，宿主可加载 `ui://iris/app.html`。支持 Antigravity 扩展时，可从辅栏或全页入口打开 **IRIS Vault**。界面跟随宿主明暗主题。协商后共 17 个工具，其中 12 个仅供 App 调用，模型仍只看到原来的 5 个。

**辅栏**（宿主提供 `updateModelContext`）

1. 点击虚线区多选、拖入图片，或在面板内按 **Ctrl+V** 粘贴截图。每张限 100 MiB，按 512 KiB 分片无损上传；服务端封存时逐片复核摘要，首次入库保留有效的原文件修改时间。提交前可取消。更大的图片请通过 CLI 或 `iris_inspect` 按本地路径归档。
2. **单击图片卡片加入整图，再点取消整图**，不影响已选区域。点右上角「查看详情」，用「框选」或 Shift 拖出选区后点「加入选区」。WebP、BMP、GIF、交错 PNG 仅支持加入整图。默认打开「文件夹」里的 **资料库 › 当前对话**，即使对话还没有图片也不会跳到其他目录。尚未关联对话时，可主动返回资料库浏览历史图片；此时只能浏览和入库，单击图片打开详情。
3. **待发送图片**按对话隔离，最多 8 项。圆标表示发送顺序，「区域 N」标识同一选区，移除其他项不会改变区域编号。横向滚动或点「展开全部」查看，悬停或键盘聚焦可放大，点缩略图回到原图或对应选区。选区太小时用整图加定位框。点 × 或「清空」不会删除原件。
4. 排队、上传开始和添加到输入框前的会话一致，入库后才会自动添加整图。重复上传或重复加入同一区域只提示，不会取消选择。上传期间清空或切换对话会阻止自动添加。「重试」不会重传文件。**携带图片发送后若宿主弹出草稿恢复提示属正常现象，消息已送达。**
5. 模型在同一会话中成功读取并交付整图或对应选区后，辅栏会静默整理已读项，**不会改写输入框**。手动移除仍会同步到输入框；若清空失败，点「重试清空」。重新加入图片后，旧读取请求即使晚到也不会把它移除。记录只在当前服务进程内保留 45 分钟；重启、过期或无法确认时保留队列，可手动移除。
6. 打开详情时暂停队列轮询和粘贴、拖放上传，仍可点「加入整图」「加入选区」。返回图库后立即检查已读项并恢复上传入口。

**全页**（无 `updateModelContext`）默认进入「文件夹」的资料库根目录。单击文件夹进入，单击图片打开详情；GIF 须显式点击「加载动画」或相册中的 GIF 播放按钮。点击「健康与日志」查看占用、告警与最近 100 条操作，支持筛选和加载更多；仅「执行全库校验」会启动只读校验。

**文件夹与总览**

两个入口都只有「文件夹」和「总览」两个标签页，分别记住搜索、筛选、分页和滚动位置。切回时不会提交详细笔记搜索草稿，也不会重启手动停止的检查。浏览历史对话或全库相册不会切换发送目标，图片始终加入宿主当前对话。宿主实际切换对话后，两页浏览记录清空，辅栏回到新对话，全页回到资料库。

* **文件夹**：搜索框下方是地址栏。点路径中的任一级可直接跳转；**Alt+← / Alt+→** 后退或前进，**Alt+↑** 到上一级。辅栏有关联对话时，点小屋图标回到「当前对话」，它的上一级始终是资料库。从项目中进入同一对话则只看该项目内的图片，上一级仍是项目。翻页、排序和网格/列表切换不抹掉前进记录。
* **总览**：以正方形小图浏览全库，不显示地址栏或文字底栏。搜索只匹配图片，可按标签、核验精度筛选，或勾选「同时搜索详细笔记」。停稳 400ms 可看完整比例的预览，无需下载额外图片。

| 总览分组 | 排列方式 |
| --- | --- |
| 按日期 | 默认按入库时间从新到旧，可改用修改时间或切换升降序。按本地日历分组，同一天跨页标「（续）」，未记录日期的图片放最后。 |
| 按项目 | 项目名自然升序，未标记项目放最后。多项目图片在每个所属项目下各出现一次，计数按展示项计算。单击任一处加入整图，所有副本同步亮起并显示相同序号，只占一个队列位置。 |
| 按大小 | 大图 ≥ 2,000,000 字节；中图 ≥ 500,000 且 < 2,000,000 字节；其余为小图。按字节数升序或降序。 |
| 不分组 | 连续图墙，不显示分组标题，默认按入库时间从新到旧。 |

**找图与导航**

* 图库上方的投递区、搜索和导航保持可见，结果区独立滚动。窗口过矮或结果区不足 150px 时整页滚动。打开图片后，宽屏可单独滚动右侧记录，窄屏向下滚动页面即可看到来源。返回时优先定位到原来可见的卡片。
* **网格**用折耳拼贴区分文件夹和照片。鼠标进入照片卡片或用 Tab 聚焦，右上角操作立即显示。**列表**行尾常驻操作按钮，会话行直接显示会话 ID（窄栏省略，悬停 ID 可看全文）。在图片或待发送缩略图上停稳 400ms 可预览，触摸不自动弹出，Esc 先收起预览。
* 根目录依次展示项目、未标项目的对话、未关联项目或对话的本地图片。项目内按对话分组，另列没有关联对话的图片。相同原件可以出现在多个项目和对话中，每个目录内只算一次。项目名明确时可在 `iris_inspect` / `iris_note` 传入 `project`，不必猜测。
* 对话名从标题、可辨识文件名或最近活跃日期推导，短 ID 用于区分。点击「查看此对话全部 N 张」可跨项目查看。笔记缺失、损坏、过大或待提交的图片不会被当成本地未关联图片，可在「总览」中找到。点刷新强制复核。
* 按 **/** 聚焦搜索。「文件夹」默认在所在目录中搜索，项目或对话内可保留关键词切换到全库。根目录和项目内分别展示命中的文件夹及图片，支持按部分对话 ID 找文件夹。
* 「文件夹」中点「筛选」（窄栏为 ⇅）可按项目完整名称、来源端、标签、核验精度筛选。有关键词时可勾选「同时搜索详细笔记」，按钮上的圆点表示筛选或深搜已开启。点外部或按 Esc 收起面板。宽屏直接切换排序和视图，窄栏在 ⇅ 内切换。
* 普通搜索匹配元数据。深搜改词后，搜索框右侧显示「按 Enter 搜索」。按 Enter 或点击该按钮提交；排序和筛选仍使用上次提交的词。在对话范围内只匹配该对话的观察正文。检查时可点「停止」，稍后点「继续检查」；打开详情或隐藏页面只会暂停尚未完成的请求，恢复时不会重新提交草稿或已停止的查询。
* 文件夹可按最近活跃、图片数量、名称排序（默认每页 24 项），目录分组标题显示筛选后的全组数量。目录内图片可按最近更新、入库时间、文件修改时间、大小、名称、分辨率排序，对话内另有「本对话最近记录」。图片默认每页 48 项。只有多页才显示底部区间与翻页按钮；深搜尚未查完时，显示累计已找到的数量，可继续检查。

**检验工作台**：两种入口均默认平移。滚轮以指针为中心缩放，拖动平移或按住 Shift 临时框选。支持适应窗口、100%、原始矩阵与按 EXIF 摆正。蓝框对应概览、绿框对应 1:1 核验，框和观察记录可双向定位。「1:1 局部」按原件像素读取，超过 1800×1800 时显示选区中心。画布缩放不改变观察坐标，也不会自动提升核验精度。两种图库均可「打开原图位置」，详情中可复制原图路径；辅栏还可用「打开原图」交给宿主文件视图。详见 [SPEC §4.1](SPEC.md#41-mcp-apps)。

`app/` 由开发依赖打包为单个自包含的 `assets/app.html`（目标 ≤356 KiB，上限 384 KiB，无远程资源或持久化浏览器存储）。修改后重新运行 `npm run build:app`；仅在本地调试时可显式设置 `IRIS_APP_HTML` 覆盖 HTML 路径。部署按生产依赖白名单复制，不需要 SDK 或构建器。缩略图使用独立 `thumbs/`，默认 500 项、128 MiB（`AGY_IRIS_MAX_THUMBS`、`AGY_IRIS_MAX_THUMB_BYTES`），不占模型的 `crops/` 配额。

### 选择阅读方式

| 需求 | 调用 | 证据上限 |
| --- | --- | --- |
| 看整体 | `iris_overview`，`layout:"single"` | 通常为 `overview`；无标尺直返且 `fitsLosslessReadFile:true` 的原件可用于核实 |
| 在长图中定位 | `layout:"fold"`，竖图分栏、横图分行，均不旋转 | 即使某栏没有缩放，也只作 `overview` |
| 从头到尾阅读 | `layout:"pages"`，按短边定全局比例，顺序读页 | `pixelExact:true` 的原生页才可逐字核实；缩放页只作 `overview` |
| 精读局部小字 | `iris_crop`，按原图像素框 1:1 切片 | 读取未被宿主再缩放的原生像素后可记 `verified-1:1` |

默认 `layout:"auto"` 只选单图或一张折叠导航图，绝不自动分页。所有裁切框和笔记坐标都以**未按 EXIF 旋转的原图左上角为 (0,0)**。折叠图的标尺与 `strips[].src` 是原图坐标，`dst` 只是拼图上的内容位置。可按 `readingBands` 选择原图区域。

### 找回之前聊过的图（MCP）

先用 `iris_index` 查完整元数据和时间；记得图中某句话但目录没命中时，再搜观察正文。只对选中的 `ref` 调用 `iris_note({ref,action:"read"})` 或 `iris_inspect({paths:[ref]})`。

```js
// 只查 12 月 23 日（UTC）。默认按最近更新时间，可改为 sortBy:"fileMtime"。
iris_index({query:"对比表", since:"2026-12-23", until:"2026-12-24"})
iris_index({query:"首行标题", includeObservations:true})  // 目录或观察命中
iris_index({cursor:nextCursor})                           // 用上一页的非空游标续查
iris_index({fields:["title"], limit:100})                 // 仅 ref + title；fields:[] 仅 ref
iris_index({stats:true})                                  // 单独获取全库统计
```

* 默认返回 `{matched,items:[{ref,date,title,preview}],nextCursor}`。标题 ≤48 B，摘要预览 ≤144 B，摘要为空则省略预览。每页默认 30 张（`limit` 为 1–100 的整数），同时受 8000 UTF-8 字节限制。`fields` **替换**默认字段，始终保留库内唯一的 SHA 前缀 `ref`。
* 筛选项不用就省略，不能传空白字符串。时间区间为 `[since, until)`，无时区的时间按 UTC 解析，纯日期按 UTC 零点算。观察正文命中默认附一段 `hit`。深搜或按 `conversationId` 过滤时，未扫完只报累计 `scanned`，不报 `matched`；有跳过的笔记则报 `skipped`。**空页不代表结束**，直到 `nextCursor:null` 才停止。
* 缺失、损坏或超限的笔记计入 `skipped`。若续页因 `EMFILE`、`EIO` 等系统读取错误失败，本页不消耗游标；故障解除后可用同一游标重试。
* 在同一进程、同一库中**按顺序使用最新游标**。续页只传 `cursor` 和可选的 `limit`、`vaultDir`、`toolSummary`；未改 `limit` 则沿用上页值。游标已用、快照空闲 10 分钟或被淘汰时返回 `CURSOR_EXPIRED`，请重新发起查询。CLI `index` 仍返回完整字段和统计。详见 [SPEC §4.0](SPEC.md#40-iris_index)。

### CLI 示例

```powershell
# 1. 入库并记录来源（默认库：D:\agy-iris-vault，可用 --vault 或 AGY_IRIS_VAULT 覆盖）
$image = "D:\path\to\table.png"
$item = (node src/cli.mjs inspect $image --client agy --project my-proj --tag table | ConvertFrom-Json).items[0]
$ref = $item.shortId

# 2. inspect 已返回 overviewPath 时直接读图。按需选择以下一种方式
node src/cli.mjs overview $ref --layout single --mode integer
node src/cli.mjs overview $ref --layout fold --overlap 120
node src/cli.mjs overview $ref --layout pages --overlap 120

# 3. 按原图像素坐标 1:1 无损切图（支持多框批量与 --grid 2x2）
node src/cli.mjs crop $ref --box 1920,2000,1392,985

# 4. 写入经过 1:1 核实的结构化伴生记录
node src/cli.mjs note $ref --level verified-1:1 --region 1920,2000,1392,985 --ai-title "季度核心指标对比表" --summary "九列十六行业务对比表，按模块列出基线值、目标值、达成率、异常备注和统计周期。" --text "逐字核实内容..."

# 5. 按来源端/项目/标签/状态检索全局 index.json
node src/cli.mjs index --client agy --project my-proj

# 6. 离线校验所有 blobs 的 SHA-256 与所有 notes/*.json 契约
node src/cli.mjs verify
```

### 一次检查、一次记录

单图 `iris_inspect` 对符合条件的大图返回 `overviewPath` 和 `overviewLayout`，已核实的优先读 `notePath`。`fitsReadFileSize` 只看长边是否 ≤2000 px；`fitsLosslessReadFile` 还要求是实测过的 PNG、JPEG 或 WebP。小 BMP/GIF 不自动视为 1:1 证据。`pixelOpsSupported:false` 时查看 `pixelOpsReason`，例如 `PNG_INTERLACED` 仅归档，不本地解码。

`inspect` 接受 1–20 项，结果按原序保留 `i`（从 0 开始）、`ok`、`shortId`。先看 `succeeded/failed/overviewFailed/partial`，再看各项提交状态；`truncated:true` 表示省略细节，不会丢失失败项。MCP 仅在全部归档或引用失败时置 `isError:true`；CLI 部分失败也返回非零退出码并保留完整 JSON。多图默认只返回元数据。`overview:false` 跳过导航，`overview:true` 强制生成导航图（最多 3 项）；CLI 对应 `--no-overview` / `--overview`。默认预算由 `AGY_IRIS_OVERVIEW_MAX_SIDE` 调整（256–2000 px）。

**通读长图**：用 `iris_inspect({paths:[path],overview:false})` 取得引用，然后 `iris_overview({ref,layout:"pages"})`。按页码拼接 `cropsDir` 与 `filePrefix + suffix` 并读取；若 `relativeToVault:true`，从资料库根目录解析相对路径。每页用 `readRegion` 理解上下文，只归纳 `coreRegion`，避免重叠处重复计入。若 `pagesPixelExact:false` 或分页结果为 `pixelExact:false`，需回原图精切核实小字。超出 32 页或缓存配额会返回 `PAGE_LIMIT_EXCEEDED`，改用折叠导航与局部精切。

CLI 的 `--layout`、`--ruler` / `--no-ruler` 只适用于 `overview`，`--overlap` 适用于 `overview` 和 `crop`。在 `overview` 中 `--overlap` 仅接受显式 fold（原图像素）和 pages（输出像素），默认 120，范围为 0 到 `floor(maxSide / 2)`；在 `crop` 中默认 60。fold 必带标尺，pages 不带标尺。分页不得用虚拟页偏移 `u` 直接写入笔记。

`crop` 的重叠默认始终为 **60 px**，长图建议显式设置 120，不会自动切换。`grid` 在每条内部分界两侧各扩 `overlap`，相邻格通常共享 `2×overlap`。阅读带的 `fitsSingleCrop:true` 表示两轴都不超过 2000 px，不代表默认裁切不会拆片。长边为 1801–2000 px 时，如要单片读取，请给 `iris_crop` 传 `autoTile:false`，或给 CLI `crop` 加 `--no-auto-tile`。

CLI 支持 `--选项=值`，例如 `--box=-10,0,80,40`。`note --read` 或 MCP `action:"read"` 不能混用写入字段。MCP 优先返回完整观察，单条正文超限时会标注 `textTruncated:true` 和 `originalTextBytes`，请按 `notePath` 读完整正文。

概览已经看清就停止；模糊数字、文字或标识符再按需读取 1:1 切片。每图用一次 `iris_note` 提交 1–32 条记录，共享元信息；旧单条格式仍可用，但不能混用。首次有效追加时，写好可检索的 `aiTitle`（8–16 个中文字）和 `summary`（32–48 个中文字，辨识信息前置）。观察正文不会自动回填为摘要。

```json
{
  "ref": "bfb9471e",
  "aiTitle": "季度核心指标对比表",
  "summary": "九列十六行业务对比表，按模块列出基线值、目标值、达成率、异常备注和统计周期。",
  "observations": [
    { "level": "overview", "content": "左侧为行标题。" },
    { "level": "verified-1:1", "region": { "x": 0, "y": 0, "w": 640, "h": 360 }, "content": "首行标题：项目" }
  ]
}
```

收据含追加数、首尾 ID 和提交状态，无需再查索引确认。若 `noteCommitted:true, indexUpdated:false`，按下节重建，不要重复写入。

读取源文件前后会在同一个文件描述符上比较大小、修改时间和状态变更时间。检测到读取期间的等长改写也会拒绝入库。无标尺的 `single` 直返原件前仍会分块校验文件、SHA-256、格式和尺寸；`directBlob` 只表示无需生成派生图，并非 1:1 证据资格。

### 校验与恢复

`notes/` 是权威记录，`index.json` 是检索投影。先停止其他写入并备份资料库；以下命令对同一个库运行：

```powershell
node src/cli.mjs verify --vault "D:\agy-iris-vault"
# 仅在索引丢失、投影漂移或需要迁移旧 note 时执行：
node src/cli.mjs rebuild-index --vault "D:\agy-iris-vault"
node src/cli.mjs verify --vault "D:\agy-iris-vault"
```

* `verify` 对不存在的库返回 `VAULT_NOT_FOUND`，不创建目录。CLI 校验不创建、截断或轮转日志。`temporaryFiles` 列出 `blobs/`、`notes/`、`.pending/` 内仍存在的隐藏 `.tmp` 路径和字节数，只警示、不删除。恢复在平台支持时重新同步相关原件分片、笔记分片与索引目录；同步失败保留提交意图。
* 看到「回执待核对」时，点上传项上的**「核对入库状态」**。它用原上传编号再次核对提交，不重传文件、不重复计次。遇到 `VAULT_BUSY` 等待其他写入结束后再点；若期间切换对话或清空队列，核对成功也不会自动添加到输入框。
* 日志「加载更多」沿用首次读取的快照，新增和轮转不改变已加载的顺序；提示过期时点击刷新获取新快照。
* `lockReleased:false` 或 `lockRecovery:"offline-lock-recovery"` 优先按离线流程处理锁，**保留回执，不重提原请求**。同时有 `recovery:"rebuild-index"` 时，处理锁后再重建。即使此次请求因参数错误失败，同一批的后续同库操作也会立即报告离线恢复要求。
* `blobPublished:true, noteCommitted:false, pendingRecovery:true` 表示原件已发布，需用有效建档草案补齐。`noteCommitted:true` 而索引失败或清理未完成时，只从权威记录恢复。切勿手动删除 `.pending/` 或重复追加；`retryable:false` 不是普通可重试错误。
* 重建分块校验每份原件的 SHA、头部、路径及配对关系。核对通过才会补齐旧 note 缺失的方向、位深、统计并替换索引。没有可信提交意图的孤儿原件、缺失笔记、摘要不符或头部冲突会中止重建。先从备份找回配对文件，不要通过删除原件或创建空笔记消除错误。旧索引本身无法解析时，先离线留存并核对旧索引副本，再按缺失索引恢复。
* 遇到锁等待超时，先等待长任务结束。程序不会抢占活锁。只有确认所有访问该库的 CLI 和 MCP 进程已停止，才能离线移走崩溃残留的 `.vault.lock` 目录，再执行校验。

### 挂载到 Antigravity

安装依赖后先执行 `agy plugin validate --strict`。准备部署时运行 `node scripts/install.mjs`，默认目标为 `~/.gemini/config/plugins/agy-iris`；可用 `--target "D:\staging\agy-iris"` 指向独立目录。

* **部署所有权**：目标父目录的 `.agy-iris-deploy-<物理目标哈希>.lock/` 独占覆盖检查到清理，崩溃后只可离线处理。暂存副本须通过 CLI、普通端和 App 端双握手、资源摘要及依赖版本核验，并实际解码 JPEG、解码及写回 PNG、比对像素。通过后生成 `.agy-iris-manifest.json`，记录含依赖的全部文件 SHA-256。已有合法清单的 v0.1.3、v0.2.0、v0.2.1、v0.2.2、v0.2.3、v0.2.4 均可直接升级。缺失受管文件可补；本地修改、清单外文件、非法清单、源码、链接、嵌套库（含 `.pending/`、`.uploads/`、`logs/`、`thumbs/`）或锁都会阻止覆盖。
* **旧版迁移**：仅结构完整且无清单的 v0.1.2 可迁移。先在插件扫描目录的同级 `.agy-iris-backups/v0.1.2-…/` 完整备份并逐项校验；成功后保留并输出 `backupPath`。无清单原位升级仅允许清理已核验的历史 npm 隐藏锁 `node_modules/.package-lock.json`，其他旧独有文件仍阻止迁移。
* **常规替换**：在目标同一父目录暂存并检查新版本。先重命名移开旧目录，再以同卷原子重命名发布新目录；发布失败则移回旧目录。这是两次重命名，并非一次目录交换。
* **Windows 占用回退**：移开旧目录遇到 `EBUSY` / `EPERM` 时，先完整备份，再原位同步，只删除旧清单确认且未改动的受管文件，最后提交清单。失败则还原旧文件、移除本次新增项并报错；回滚失败保留备份并报告路径。原位同步不具备原子可见性，更新期间不要读取插件文件。

**部署中断时**，先区分发布与清理。若 CLI 非零退出但标准输出 JSON 为 `published:true`，说明已发布；按 `cleanupCompleted`、`lockReleased` 和返回路径离线处理，不要再次发布。`backupPath` 指向保留的备份，`stagingPath` 本身不保证含完整备份。

原位写入前会在目标父目录保存 `.agy-iris-deploy-<物理目标哈希>.tx.json`。硬中断后先确认所有安装进程已停止，保留现场并离线移走残留的部署锁，再以同一目标运行安装器。检测到事务时只诊断，不改写目标；从标准错误 JSON 查看 `phase` 和已核验的 `backupPath`：

| `phase` | 处理方法 |
| --- | --- |
| `unchanged` | 目标未变。核对后离线移走残留事务和暂存目录，再重试。 |
| `partial` | 已部分替换。先离线用核验通过的备份还原，核对后再处理残留事务。 |
| `committed` | 清单和文件已提交。仅完成清理，不重复发布。 |
| `conflict` / `invalid` | 检出额外变更或证据不足。保留现场，人工核对，不自动覆盖。 |

保留 v0.1.2 永久迁移备份。安装成功后在 Antigravity 中启用或重新加载插件。

MCP 通过 `src/mcp-entry.mjs` 启动，完成初始化握手后才能调用工具。模型始终可见 5 个工具，每个文本结果为 ≤8000 字节 JSON。多片切图返回公共 `cropsDir` 与每片的 `file`、`region`；一次最多 32 片。v4 用整数面积权重和动态标尺，缓存 PNG 与 `.sha256` 伴生文件算一个条目，损坏时重建。旧协议的同一 JSON-RPC 批次不会淘汰前项；`2025-11-25` 不接受批次。

多库批次交付前按物理库键排序加锁，所有输出摘要复核完成后才统一刷新保护时间。离线或无法确认的派生路径会标记 `OUTPUT_EXPIRED`。复核或序列化失败只影响对应结果，不吞掉同批笔记回执。分页结果优先保留完整页表、坐标、提交和恢复状态，必要时缩短或省略诊断正文。

遇到 `CACHE_BUSY`、`RENDER_FAILED` 或 `OUTPUT_EXPIRED`，先检查恢复要求。`archiveCommitted:true` 表示路径已入库，按 `retryBy:"sha256"` 用返回的 SHA 重新请求图像，避免重复计次。仅近期输出保护窗口会给出 `retryAfterMs:5000`；若整批超过容量，请拆批或提高 `AGY_IRIS_MAX_CROPS`。

## 明确不做（v0.2.5）

* 不提供从详情跳转到 IRIS 文件夹、设置面板、队列拖拽排序或单击与双击的手势区分。
* 不提供人工编辑元数据或删图功能，不接入宿主 ConversationService。虚拟目录不改变 v1 存储，待发送队列只控制聊天上下文。
* 不修改客户端二进制或 DOM，不注册每步阻塞 Hook，不启后台守护进程，不调用云端 OCR 或外部计费 API。
