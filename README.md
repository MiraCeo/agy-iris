# agy-iris

**IRIS = Immutable Raw Image Store**（不可变原始图像资料库）

面向 **Antigravity（`agy`）** 的本地优先、纯 JavaScript（零原生二进制依赖）无损原图资料库与视觉路由插件，提供 **CLI** 与 **Stdio MCP** 两套同构入口。

## 核心能力（v0.1）

* **不可变原件库（`blobs/`）**：按纯 `SHA-256` 去重存储无损原图，永不改写，标题与来源全部外置。
* **双层结构化 JSON（`index.json` + `notes/<aa>/<sha256>.json`）**：轻量总目录用于跨会话秒查（含 `clients`、`projects`、`userTitle`、`aiTitle`、`fileMtime`、`noteStatus`）；单图伴生 JSON 记录详细来源（`client` / `via` / `conversationId` / `path`）与带像素坐标的分级观察记录（`overview` / `verified-1:1`）。
* **整数倍 `BOX` 概览 + 1:1 原生精切**：纯 JS（`pngjs` + `jpeg-js`）生成 `≤2000px` 带外置原图像素标尺的概览 PNG 与 1:1 无损局部切片，把实际读图交还 Antigravity 内置零审查直通的 `read_file`。
* **离线自检（`verify`）**：全量核验每个 `blobs/` 文件的 `SHA-256`、每份 `notes/*.json` 的契约字段以及 `index.json` 一致性。

完整数据契约与边界见 [SPEC.md](SPEC.md)。

## 快速开始

需要 **Node.js >= 20**。

```powershell
cd agy-iris
npm install
npm test
```

### CLI 示例

```powershell
# 1. 入库并记录来源（默认库：D:\agy-iris-vault，可用 --vault 或 AGY_IRIS_VAULT 覆盖）
node src/cli.mjs inspect "D:\path\to\table.png" --client agy --via local-path --project my-proj --tag table

# 2. 生成带外置原图像素标尺的整数倍 BOX 概览图（<=2000px 无损 PNG）
node src/cli.mjs overview <sha256-prefix>

# 3. 按原图像素坐标 1:1 无损切图（支持多框批量与 --grid 2x2）
node src/cli.mjs crop <sha256-prefix> --box 1920,2000,1392,985

# 4. 写入经过 1:1 核实的结构化伴生记录
node src/cli.mjs note <sha256-prefix> --level verified-1:1 --region 1920,2000,1392,985 --ai-title "全景对比表" --summary "9列16行对比表" --text "逐字核实内容..."

# 5. 按来源端/项目/标签/状态检索全局 index.json
node src/cli.mjs index --client agy --project my-proj

# 6. 离线校验所有 blobs 的 SHA-256 与所有 notes/*.json 契约
node src/cli.mjs verify
```

### 挂载到 Antigravity

将本目录复制或目录联接（junction）到 `~/.gemini/config/plugins/agy-iris`（已内置 `plugin.json`、`mcp_config.json`、`rules/AGENTS.md`）并在 Antigravity 中启用即可。

## 明确不做（v0.1）

* 不修改客户端二进制或 DOM，不注册每步阻塞 Hook，不启后台守护进程，不调用云端 OCR 或外部计费 API。
