# agy-iris v0.1.2

**IRIS = Immutable Raw Image Store**（不可变原始图像资料库）

面向 **Antigravity（`agy`）** 的本地优先、纯 JavaScript（零原生二进制依赖）无损原图资料库与视觉路由插件，提供 **CLI** 与 **Stdio MCP** 两套同构入口。

## 核心能力

* **不可变原件库（`blobs/`）**：按纯 `SHA-256` 去重存储无损原图，永不改写，标题与来源全部外置。
* **双层结构化 JSON（`index.json` + `notes/<aa>/<sha256>.json`）**：轻量总目录用于跨会话秒查（含 `clients`、`projects`、`userTitle`、`aiTitle`、`fileMtime`、`noteStatus`）；单图伴生 JSON 记录详细来源（`client` / `via` / `conversationId` / `path`）与带像素坐标的分级观察记录（`overview` / `verified-1:1`）。
* **单图、折叠、分页、精切**：纯 JS（`pngjs` + `jpeg-js`）处理 8 位 PNG/JPEG（≤64 MP、≤100 MiB）。派生 PNG 默认使用 Paeth 过滤，保留透明通道。原件不重编码。实际读图交由 Antigravity 内置 `read_file`。
* **离线自检（`verify`）**：全量核验每个 `blobs/` 文件的 `SHA-256`、每份 `notes/*.json` 的契约字段以及 `index.json` 一致性。

完整契约见 [SPEC.md](SPEC.md)；尺寸、视觉成本及复测条件见[实测校准](docs/empirical-calibration.md)。

## 快速开始

需要 **Node.js >= 20**。资料库应位于支持硬链接的本地文件系统（例如 NTFS）。原件发布不支持覆盖式回退。

```powershell
cd agy-iris
npm install
npm test
```

### v0.1.2：选择阅读方式

| 需求 | 调用 | 证据上限 |
| --- | --- | --- |
| 看整体 | `iris_overview`，`layout:"single"` | 通常为 `overview`；关闭标尺且直接返回原件时为 `verified-1:1` |
| 在长图中定位 | `layout:"fold"`，竖图分栏、横图分行，均不旋转 | 即使某栏没有缩放，也只作 `overview` |
| 从头到尾阅读 | `layout:"pages"`，按短边定全局比例，顺序读页 | `pixelExact:true` 的原生页才可逐字核实；缩放页只作 `overview` |
| 精读局部小字 | `iris_crop`，按原图像素框 1:1 切片 | 读取未被宿主再缩放的原生像素后可记 `verified-1:1` |

默认 `layout:"auto"` 只选单图或一张折叠导航图，绝不自动分页。所有裁切框和笔记坐标都以**未按 EXIF 旋转的原图左上角为 (0,0)**。折叠图的标尺与 `strips[].src` 是原图坐标，`dst` 只是拼图上的内容位置。可按 `readingBands` 选择原图区域。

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
node src/cli.mjs note $ref --level verified-1:1 --region 1920,2000,1392,985 --ai-title "全景对比表" --summary "9列16行对比表" --text "逐字核实内容..."

# 5. 按来源端/项目/标签/状态检索全局 index.json
node src/cli.mjs index --client agy --project my-proj

# 6. 离线校验所有 blobs 的 SHA-256 与所有 notes/*.json 契约
node src/cli.mjs verify
```

### 一次检查、一次记录

单图 `iris_inspect` 对符合条件的大图返回 `overviewPath` 和 `overviewLayout`；小图读 `blobPath`，已核实的优先读 `notePath`。多图默认只归档及探测元数据。用 `overview:false` 直跳分页流程，或 `overview:true` 强制生成导航图（最多 3 个输入，跳过不支持的图片）；CLI 对应 `--no-overview` / `--overview`。可用 `AGY_IRIS_OVERVIEW_MAX_SIDE` 调整默认预算（256–2000 px）。

**通读长图**：用 `iris_inspect({paths:[path],overview:false})` 取得引用，然后 `iris_overview({ref,layout:"pages"})`。按页码拼接 `cropsDir` 与 `filePrefix + suffix` 并读取；若 `relativeToVault:true`，从资料库根目录解析相对路径。每页用 `readRegion` 理解上下文，只归纳 `coreRegion`，避免重叠处重复计入。若 `pagesPixelExact:false` 或分页结果为 `pixelExact:false`，需回原图精切核实小字。超出 32 页或缓存配额会返回 `PAGE_LIMIT_EXCEEDED`，改用折叠导航与局部精切。

CLI 的 `--layout`、`--ruler` / `--no-ruler` 只适用于 `overview`，`--overlap` 适用于 `overview` 和 `crop`。在 `overview` 中 `--overlap` 仅接受显式 fold（原图像素）和 pages（输出像素），默认 120，范围为 0 到 `floor(maxSide / 2)`；在 `crop` 中默认 60。fold 必带标尺，pages 不带标尺。分页不得用虚拟页偏移 `u` 直接写入笔记。

阅读带的 `fitsSingleCrop:true` 表示两轴都不超过 2000 px，不代表默认裁切不会拆片。长边为 1801–2000 px 时，如要单片读取，请给 `iris_crop` 传 `autoTile:false`，或给 CLI `crop` 加 `--no-auto-tile`。

概览已经看清就停止；模糊数字、文字或标识符再按需读取 1:1 切片。每图用一次 `iris_note` 提交 1–32 条记录，共享元信息；旧单条格式仍可用，但不能混用：

```json
{
  "ref": "bfb9471e",
  "aiTitle": "统计表",
  "observations": [
    { "level": "overview", "content": "左侧为行标题。" },
    { "level": "verified-1:1", "region": { "x": 0, "y": 0, "w": 640, "h": 360 }, "content": "首行标题：项目" }
  ]
}
```

收据含追加数、首尾 ID 和提交状态，无需再查索引确认。若 `noteCommitted:true, indexUpdated:false`，按下节重建，不要重复写入。

### 校验与恢复

`notes/` 是权威记录，`index.json` 是检索投影。先停止其他写入并备份资料库；以下命令对同一个库运行：

```powershell
node src/cli.mjs verify --vault "D:\agy-iris-vault"
# 仅在索引丢失、投影漂移或需要迁移旧 note 时执行：
node src/cli.mjs rebuild-index --vault "D:\agy-iris-vault"
node src/cli.mjs verify --vault "D:\agy-iris-vault"
```

* 重建分块校验每份原件的 SHA、头部、路径及配对关系。核对通过才会补齐旧 note 缺失的方向、位深、统计并替换索引。若提示 note 已保存而索引失败，重建即可，不要重复追加。
* 缺失 note、孤儿原件、摘要不符或头部冲突时，重建中止并保留旧索引。先从备份找回配对文件；不要通过删除原件或创建空笔记消除错误。旧索引本身无法解析时，先离线留存并核对旧索引副本，再按缺失索引恢复。
* 遇到锁等待超时，先等待长任务结束。程序不会抢占活锁。只有确认所有访问该库的 CLI 和 MCP 进程已停止，才能离线移走崩溃残留的 `.vault.lock` 目录，再执行校验。

### 挂载到 Antigravity

安装依赖后先执行 `agy plugin validate --strict`。准备部署时运行 `node scripts/install.mjs`，默认目标为 `~/.gemini/config/plugins/agy-iris`；可用 `--target "D:\staging\agy-iris"` 指向独立目录。

* **覆盖前检查**：拒绝源码、目录联接、无关非空目录、清单外条目和额外本地规则。除检查 `AGY_IRIS_VAULT` 外，还会递归检查旧部署（包括 `node_modules/`）中的资料库目录组合和锁标记，发现即停止。
* **常规替换**：在目标同一父目录暂存并检查新版本。先重命名移开旧目录，再以同卷原子重命名发布新目录；发布失败则移回旧目录。这是两次重命名，并非一次目录交换。
* **Windows 占用回退**：移开旧目录遇到 `EBUSY` / `EPERM` 时，先完整备份，再原位同步。备份失败不改目标；复制或删除失败则还原旧文件、移除本次新增项并报错。成功或回滚完成后清理暂存目录；若回滚本身也失败，保留备份并报告路径。原位同步不具备原子可见性，更新期间不要读取插件文件。

安装成功后在 Antigravity 中启用或重新加载插件。

MCP 通过 `src/mcp-entry.mjs` 启动，完成初始化握手后才能调用工具。每个工具文本结果为 ≤8000 字节 JSON。多片切图返回公共 `cropsDir` 与每片的 `file`、`region`；一次最多 32 片。若缓存被近期批次占满，请等待 5 秒后重试，或提高 `AGY_IRIS_MAX_CROPS`。

## 明确不做（v0.1）

* 不修改客户端二进制或 DOM，不注册每步阻塞 Hook，不启后台守护进程，不调用云端 OCR 或外部计费 API。
