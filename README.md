# agy-iris

**IRIS = Immutable Raw Image Store**（不可变原始图像资料库）

面向 **Antigravity（`agy`）** 的本地优先、纯 JavaScript（零原生二进制依赖）无损原图资料库与视觉路由插件，提供 **CLI** 与 **Stdio MCP** 两套同构入口。

## 核心能力（v0.1）

* **不可变原件库（`blobs/`）**：按纯 `SHA-256` 去重存储无损原图，永不改写，标题与来源全部外置。
* **双层结构化 JSON（`index.json` + `notes/<aa>/<sha256>.json`）**：轻量总目录用于跨会话秒查（含 `clients`、`projects`、`userTitle`、`aiTitle`、`fileMtime`、`noteStatus`）；单图伴生 JSON 记录详细来源（`client` / `via` / `conversationId` / `path`）与带像素坐标的分级观察记录（`overview` / `verified-1:1`）。
* **整数倍 `BOX` 概览 + 1:1 原生精切**：纯 JS（`pngjs` + `jpeg-js`）处理 8 位 PNG/JPEG（≤64 MP、≤100 MiB），生成带外置原图像素标尺的概览与 1:1 局部切片。以原始像素矩阵为坐标系，不按 EXIF 自动旋转。实际读图交由 Antigravity 内置 `read_file`。
* **离线自检（`verify`）**：全量核验每个 `blobs/` 文件的 `SHA-256`、每份 `notes/*.json` 的契约字段以及 `index.json` 一致性。

完整数据契约与边界见 [SPEC.md](SPEC.md)。

## 快速开始

需要 **Node.js >= 20**。资料库应位于支持硬链接的本地文件系统（例如 NTFS）。原件发布不支持覆盖式回退。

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

将本目录复制或目录联接（junction）到 `~/.gemini/config/plugins/agy-iris`（已内置 `plugin.json`、`mcp_config.json`、`rules/AGENTS.md`）并在 Antigravity 中启用即可。

MCP 通过 `src/mcp-entry.mjs` 启动，完成初始化握手后才能调用工具。每个工具文本结果为 ≤8000 字节 JSON。多片切图返回公共 `cropsDir` 与每片的 `file`、`region`；一次最多 32 片。若缓存被近期批次占满，请等待 5 秒后重试，或提高 `AGY_IRIS_MAX_CROPS`。

## 明确不做（v0.1）

* 不修改客户端二进制或 DOM，不注册每步阻塞 Hook，不启后台守护进程，不调用云端 OCR 或外部计费 API。
