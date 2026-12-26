# agy-iris v0.5.5 规格说明（SPEC）

**IRIS = Immutable Raw Image Store**（不可变原始图像资料库）。

`agy-iris` 是一个面向 **Antigravity（`agy`）** 的本地优先图像资料库与视觉路由插件。运行时为纯 JavaScript，提供 **CLI** 与 **标准 Stdio MCP** 两套入口，后者按客户端能力启用 MCP Apps。

## 当前基线（v0.5.5）

* **工具**：6 个模型工具 + 15 个 App 专用工具 = 21 个工具。全部输入 schema 与 v0.5.4 一致（§4）。
* **队列分组**：辅栏为能按 1:1 同页拼排的整图和同图多个选区分别建议单次调用并按组预热（§4.1.4、§4.4）。`iris_sheet` 仅在指定 `refs` 和 `grid:"pack"`、宿主对话有效且确认无损交付时计入消费与已发历史（§4.5）。
* **存储**：沿用 Vault v1 和 `config.json` v1，无需迁移。库内的 `conversation-history.json` 按对话保存已发图片和选区的引用（§2、§4.5）。
* **1:1 拼图**：`iris_crop` 在不增加输出数或不同文件数的前提下优先按阅读顺序排版。按请求分配的 `readId` 在跨页或回退到紧凑排版时保持不变（§3.4）。
* **核验范围**：单图 `iris_inspect` 和 `iris_note` 用 `verifiedScope` 区分局部与整图核验声明，不改变 `noteStatus` 或跳过自动概览的条件（§2.4、§4）。
* **单文件 App**：`assets/app.html` 的发布回归上限为 `≤ 436 KiB`，并要求 `Other vendor: 0 B`（§4.2）。

完整版本历史见 [CHANGELOG.md](CHANGELOG.md)。

---

## 1. 背景与要解决的问题

经本地实测，当前客户端在图像处理上普遍存在两个极端：
* **Antigravity 聊天贴图**：历史版本（`44.9.1` 及之前）前端 `<canvas>` 将长边锁死在 `1024px / 1 MiB`（超限转有损 JPEG）。在 `2.43.1`（2026-12-25 实测）中，聊天输入框粘贴/拖拽/选文件前端已放宽至 `2000px / 3.75 MiB` 并新增 `≤2000px` PNG 直通，但仍有四处硬边界未解决：① 超过 `2000px` 的 4K 密集界面/微目标/长条图仍受单图 `2000px` 截断；② 绝大多数不透明 PNG 截屏（`>128 KiB` 且转 JPEG 省超 25%）落盘时仍会转码为 `Q=85` 4:2:0 有损 `.jpg`；③ `≤2000px` 原图 JPEG/WebP 仍会经 `<canvas>` 二次有损重编码；④ 内置浏览器一键截图仍锁死 `1024px / 1 MiB`。对话气泡中的 `320px / ~10 KB` 缩略图不能用于还原原图或核实密集文字。
* *（背景对照：Codex 将多 MB 无损 PNG Base64 反复内联写进会话 JSONL，导致单会话体积上 GB、总历史膨胀数十 GB。）*

`agy-iris` 将「本地不可变归档」与「模型按需视觉读取」分开：
1. 原件按 `SHA-256` 无损落盘、永不改写、去重外链；
2. 伴生笔记与总索引均采用严格结构化 JSON，支持来源溯源、标题分离与精度分级；
3. 已核实笔记优先，概览足够就停止；需要精读时再从原件 1:1 切图。像素读取交还给 Antigravity 内置 `read_file`。

尺寸阈值、视觉 token 和缩放取舍见[实测校准](docs/empirical-calibration.md)。

---

## 2. 目录与双层 JSON 文件契约

### 2.0 跨平台配置与一次性选择

* CLI、MCP、App Router、Vault 和部署复用 `src/config.mjs`，不依赖 `PLUGIN_DATA`。通过 `os.homedir()` 与 `path.join()` 计算默认路径。优先级：显式 `--vault` 或工具 `vaultDir` → `AGY_IRIS_VAULT` → 已保存 `vaultDir` → Windows 首次识别旧库 → `~/.agy-iris-vault`。前两者是临时覆盖，不写入偏好。
* `~/.agy-iris/config.json` 可用 `AGY_IRIS_CONFIG` 指定另一绝对文件路径。拒绝链接、特殊文件及不安全父路径。配置正文为 ≤64 KiB 的 UTF-8 JSON，只允许下表字段。损坏、不支持的版本或非法字段均返回 `CONFIG_INVALID`，不覆盖原件。

| `config.json` v1 字段 | 约束 | 默认值或缺省行为 |
| --- | --- | --- |
| `schemaVersion` | 固定为 `1` | 必填 |
| `revision` | 正安全整数 | 必填；无文件时运行时视为 0 |
| `vaultDir`（可选） | 绝对路径 | 走上述优先级 |
| `locale` | `"auto"`、`"zh"`、`"en"` | `"auto"` |
| `hoverDwellMs` | `0`、`200`、`400`、`800` | `400` |
| `gridSizeGlobal`（可选） | 全页网格：`"small"`、`"medium"`、`"large"` | `"medium"` |
| `gridSizeAux`（可选） | 辅栏网格：`"small"`、`"medium"`、`"large"` | `"medium"` |
| `showSeconds`（可选） | 布尔值，控制图库时间与自动占位名的秒数 | `true` |
| `onboardingDismissed`（可选） | 布尔值，是否已关闭自动弹出的首次使用引导 | `false` |

v0.5.5 可直接读 v0.4.6 至 v0.5.4 的配置，按字段补足默认值；读取或修改无关偏好不会把缺省的引导字段写入文件。兼容方向是旧配置升级；v0.4.6 不认识新增的显示偏好，v0.4.7 也会拒绝含 `onboardingDismissed` 的文件。

* 仅 Windows、无显式或环境覆盖、无已存 vaultDir 时，在运行期只读探测 `D:\agy-iris-vault`。仅有界面偏好仍需探测。按 `loadIndexRaw()` 语义识别有效 v1 数据，不调用 `loadIndex()`、不取库锁、不恢复或搬移档案。有效则保存旧库路径；无盘、目录不存在、空目录或与 IRIS 无关则保存跨平台默认值，以后挂载卷不触发切库。可识别但损坏或不可访问时要求恢复，不静默切库。部署只检查路径，不触发探测或保存。
* **只读例外**：MCP `iris_index`（`adopt:false`）与 CLI `verify`（`forVerify:true`）按相同优先级只读解析，不保存首次选择，不创建配置目录、配置锁、epoch 或资料库。游标续页沿用原快照绑定的物理库，不因默认目录变化而改查新库。
* 旧库候选的目录安全检查成功后，即使内容损坏或不可读，也须在创建配置目录前检查边界。配置路径或其附属文件与候选库重叠时报 `CONFIG_INVALID`，不在库内创建目录。仅自动探测且根目录只有 `logs/` 时，空目录或只含无关普通文件的目录视为无关；`iris.jsonl`、`iris.1.jsonl`、`.writer.lock` 仍走严格诊断。零字节日志不算有效证据；坏日志、混入额外文件、异常节点或读取失败不静默降级。手动选库规则不变。
* 解析结果携带规范 `root`、`physicalKey`、`source`（explicit/env/config/legacy/default）、`overridden`、`revision`、`configPath`、`locale`、`hoverDwellMs`、`gridSizeGlobal`、`gridSizeAux`、`showSeconds`、`onboardingDismissed` 和 `vaultEpoch`。配置写入以同目录 `<configPath>.lock/` 互斥，不使用 `.vault.lock`。在锁内重新读取并核对 expectedRevision；冲突报 `CONFIG_CONFLICT`。同目录临时文件 fsync 后原子替换，支持时同步父目录。独立的 `<configPath>.vault-epoch` 记录跨进程代数；配置文件为提交点。只改界面偏好不切库，不增加 `vaultEpoch`。

**保留 Vault v1 的原件、笔记与索引契约及 `config.json` v1**。既有资料库和偏好无需批量迁移，新增伴生文件按需创建。偏好、配置锁与切库 epoch 仍在库外；删除及缓存代数属于各个资料库：

```text
<VAULT_DIR>/
  index.json                      # 全局轻量总索引（schemaVersion: 1，原子落盘）
  conversation-aliases.json       # 可选，本库对话别名与编辑版本
  conversation-history.json       # 可选，按对话保存的已发图片、选区指针与清空代数
  .iris-generations.json          # 可选，删除与派生缓存代数
  blobs/<aa>/<sha256>.<ext>       # 不可变无损原件（纯 sha256 命名，只读永不修改）
  notes/<aa>/<sha256>.json        # 单图结构化伴生档（schemaVersion: 1，来源/标题/分级读图记录）
  crops/<name>.png                # 派生预览图、1:1 切片与多图拼图（可重建，LRU 淘汰）
  crops/<name>.png.sha256         # 缓存内容与名称的绑定摘要
  thumbs/<sha256>_th_t1_m320.png  # App 独立缩略图，另有 .sha256 伴生文件
  .uploads/<uploadId>/            # session.json 与 payload.part；完成后仅留回执
  logs/iris.jsonl                 # 当前日志；上一代为 iris.1.jsonl
  .pending/<sha256>.json          # 单图提交意图，非操作日志
  .vault.lock/<pid>-<token>/      # 持锁期间存在的独占目录及本次持有者标记
```

* `conversation-aliases.json` 为 `{schemaVersion:1,revision,entries:[{conversationId,label}]}`。缺失即空表、版本 0。ID 精确匹配且唯一；标签单行、最多 80 个 Unicode 码点和 320 UTF-8 字节。最多 8192 项、4 MiB。损坏时不覆盖；只影响 App 显示与查找，不写入笔记、索引或宿主。
* `.iris-generations.json` 为 `{schemaVersion:1,deleteGen,cropGen,thumbGen}`，最多 4096 字节。三个计数器均为非负安全整数，文件缺失视为全 0，读取不初始化。仅在库锁内持久原子递增，拒绝损坏、重复键或溢出，不静默归零。
* `conversation-history.json` 是 App 展示用的辅助文件。缺失视为空表，版本及清空代数为 0，读取不创建。写入时在库锁内复核文件身份并原子持久化。只存以下字段，不含标题、来源路径、图片字节、模型回复、聊天正文或消费水印。配置、浏览器存储和权威笔记均不保存这份映射。

  ```text
  {schemaVersion:1, revision, clearAllEpoch,
   clearedConversations:[{conversationId, clearEpoch}],
   conversations:[{conversationId, updatedAt, entries:[{sha256, region, consumedAt}]}]}
  ```

  * 对话 ID 在各自数组内唯一，按有效会话 ID 精确匹配（最多 4096 UTF-8 字节）。`region` 为整图的 `null` 或原图整数框 `{x,y,w,h}`；每个对话按完整小写 SHA-256 与区域键去重。时间为毫秒，版本、代数和时间均为非负安全整数。拒绝未知字段、重复字段、无效 UTF-8 或超限内容。
  * 每个对话最多 64 项，按 `consumedAt` 降序、同毫秒按图片与区域组合键升序。最多 256 个对话，按最新交付时间 `updatedAt` 降序、同毫秒按 ID 升序。文件最多 4 MiB，超过时整行淘汰最旧对话。另保留至多 512 个按对话清空标记；清空时如因数量或字节上限移除旧标记，将其代数并入全局下限，防止迟到的旧交付重新写入（§4.5）。

### 2.1 不可变性、并发锁与权威源边界
* **物理边界**：解析根目录已有祖先，补接缺失路径，Windows 物理键忽略大小写。锁与批次按同一物理根识别。根内对目录、分片和读写叶节点逐级 `lstat`，拒绝符号链接、联接和特殊节点，建目录后再复核真实位置。只从校验后的 SHA 和格式推导归档路径。
* **原件只发布一次**：首次建档回读同卷暂存文件核验 SHA 和图像头，再以硬链接发布。`EEXIST` 必须重新计算目标 SHA，不回退到覆盖式 rename。首次 note 也以不覆盖的链接提交；已有 note 的编辑及索引通过同目录临时文件原子替换。新原件、意图、note、index 在发布前均须 `fsync(fd)` 再关闭；支持时同步目录。可重建的 PNG 和伴生摘要不强制刷盘。
* **意外硬链接**：发布时暂存文件与正式文件可短暂指向同一 inode；归档后若仍有额外硬链接（`nlink > 1`），同一内容就可能经其他路径改写。遇 `HARDLINK_REPAIR_REQUIRED`，先停止其他访问进程、备份并核对现场。普通重建不自动修复链接，须显式运行 CLI `rebuild-index --repair-links`，再对同库 `verify`。修复只解除意外共享，不沿其他路径写入，不放宽 SHA、头部、笔记与规范路径的核验，不修复已损坏的图像字节。
* **跨进程互斥**：原子创建 `.vault.lock/`，持有者使用唯一子目录标识。同步写入、重建及 `crops/` 的预检和发布受同一把锁保护；前台像素处理不持此锁（§3.5）。CLI 与 App 校验均不创建锁。等待采用单调时钟、退避及默认 10 秒超时；不根据 mtime 或 PID 自动删锁。正常释放仅删除自己的标记和空锁目录。崩溃遗留锁须在所有访问程序停止后离线处理，不得在线抢锁。
* **权威源与恢复**：建档和更新先写权威 note，再写 index 投影；这不是跨文件事务。索引提交失败后应重建，不要重复追加。非空库缺索引禁止按空库写入。`verify` 与 `rebuild-index` 同步比对旧索引键、物理原件和权威笔记，分块计算 SHA，核对规范路径、扩展名、格式、MIME、宽高、字节数、位深与方向。重建可以修复索引漂移或补录完整配对；遇到缺档、孤儿、重复、头部矛盾或不可解析的旧索引则中止，不覆盖原索引。
* **旧版迁移**：全库校验通过后才回填旧 note 缺失的位深、方向和统计。图像字段来自真实原件；统计优先保留同 SHA 的有效旧索引值，否则按现存来源和观察时间估算，不声称还原无法推知的历史。源文件修改时间不是归档副本的修改时间。
* 标题拆分为三个独立字段保存在 `notes/<aa>/<sha256>.json`（并在 `index.json` 同步一份供快速检索）：
  * `userTitle`：用户手动命名的标题，**程序级禁止 AI MCP 工具覆盖**（可由 App 人工编辑或显式 CLI `--user-title` 修改）；
  * `aiTitle`：AI 读图后生成的简洁语义标题；
  * `originalNames`：原文件入库时的磁盘文件名列表。

#### 建档、更新意图与故障恢复

锁内先检查遗留意图，仅自动恢复 create/reindex，确认是否新 SHA，构造并校验最终 note，核验暂存原件后原子写入意图。随后依次发布原件、提交 note、提交索引、清意图、释放锁。已有档案不重复发布原件。`.pending/<sha256>.json` 公共字段为 `schemaVersion:1, kind, sha256, operationId`；`create` 再带最终 `note` 与 `noteDigest = SHA256(UTF8(JSON.stringify(note)))`，`reindex` 不带正文。无 `phase`，不保存待重放操作。

| create 的原件 B / 权威笔记 N / 索引项 I | 恢复行为 |
| --- | --- |
| 000 | 取消未发布的意图 |
| 100 | 验原件与草案，以不可覆盖方式补笔记，再补索引 |
| 110 | 验已有笔记和原件，按已有笔记补索引 |
| 111 | 验证投影一致后进入目录同步步骤，不因文件可见就直接清意图 |
| 其余 | 停止，保留现场 |

文件名 SHA、意图 SHA、草案 SHA 和已发布原件的 SHA 必须一致，草案摘要、schema 及图像头必须有效。`reindex` 仅凭校验通过的 B+N 重投影。不覆盖已有笔记、不重放观察、标题、ID 或 `seenCount`，不自动收养无有效意图的孤立原件。无删除意图且整个索引缺失时须先补齐配对，再全库校验重建。`loadIndexRaw` 不写盘，`loadIndex` 平时无写锁，发现建档或更新意图则拿锁重查；`verify` 仅报告意图，`rebuild-index` 在锁内恢复并审计。

自动恢复与显式重建都必须在清理第一份意图之前，重新同步全部已发布配对涉及的 blob 分片目录、note 分片目录和索引所在目录。任一目录同步失败时停止并保留意图，下次从实际状态重新核验，不重放操作。目录同步只在平台支持时执行；Windows 上 Node 不提供普通目录文件描述符，文件本身的 `fsync` 不省略。

CLI `verify` 只读解析配置，不采纳首次选库结果，不初始化资料库，也不写配置、日志或锁文件。配置和根路径边界检查仍先执行；配置损坏、与库重叠或已保存的库根为链接时，从标准错误返回 `CONFIG_INVALID` 或 `VAULT_INVALID`，退出码为 1。

通过边界检查后，校验器将结构化 JSON 写到标准输出：`{ok,vaultDir,checkedBlobs,checkedNotes,totalBytes,errors,warnings,temporaryFiles}`，有诊断码时另含 `code`。即使是配置指定的库，根目录缺失也返回 `ok:false,code:"VAULT_NOT_FOUND"`，受管条目不安全（如 `notes` 是普通文件）返回 `ok:false,code:"UNSAFE_VAULT_ENTRY"`，两者均保留 `errors` 并以 1 退出。`blobs/`、`notes/`、`.pending/` 内的隐藏 `.tmp` 仅列入 `temporaryFiles:[{path,bytes}]` 和 `warnings`，不视作权威记录，不自动移除。

CLI 和 App 的 `verify` 对可读但内容损坏或超限的 `conversation-history.json` 仅报告 `HISTORY_INVALID` 警告，不据此判定原件损坏，不自动修复。读取失败为 `HISTORY_UNREADABLE`；链接、多硬链接或非普通文件为 `UNSAFE_VAULT_ENTRY`，均不能当作空历史。

App 的 `iris_app_health({mode:"verify"})` 同样零写入。按物理库在进程内互斥，审计前后复核物理库身份、epoch、锁、权威文件及对话别名与历史文件状态，报告错误、警告、临时文件总数，错误和警告各最多展示 100 条。v0.4.6 已停用 `<configPath>.verify` 校验租约，不再返回 `leaseReleased`；旧目录不会妨碍切库，也不会被自动清理。上传提交租约不受影响。

#### 已确认删除与故障恢复

`delete` 是恢复凭证，不是待执行的命令。其严格字段为 `{schemaVersion:1,kind:"delete",sha256,operationId,ext,noteDigest,blobIdentity}`。operationId 为独立 UUID；noteDigest 取权威 note 的**原始文件字节** SHA-256，不是 create 草案的序列化摘要；blobIdentity 为原件的 `dev:ino:size:mtimeNs:ctimeNs`。不存路径、标题、正文、令牌或可重放的请求参数。

1. §4.1.5 完成一次性确认、锁内重验和受管缓存安全检查后，原子持久化 `.pending/<sha256>.json`。
2. 移除该 SHA 的受管 `thumbs/`、`crops/` 缓存，以及本库**全部** `sheet_sh<版本>_<16 位摘要>.png` 和校验文件（含孤立摘要）。跨图缓存名不含原件 SHA，不能只按 SHA 前缀清理。每对先 PNG 后 `.sha256`，同步目录。原子替换索引以移除条目，再持久递增 `deleteGen`。即使之后中断，也不回退代数。
3. **成功 unlink 库内 blob 是唯一不可逆提交点。** 随后移除 note，同步原件与笔记分片目录，移除并同步意图。绝不沿来源路径删除文件。
4. 解锁后按提交事实清除会话状态、写脱敏日志。后续清理、目录同步、解锁或 stdout 失败都不能撤销已提交事实。未能确认目录落盘时保留恢复要求；遗留锁先停用所有访问程序再离线处理，不抢锁。

已提交删除及其离线恢复在移除意图之前，持库锁尝试从所有对话的已发历史移除该 SHA 的整图和选区。历史文件缺失或未命中不写入，清理失败不阻断原件恢复；未提交的删除不清历史。

普通 `loadIndex()`、模型和 App 记录读取遇有效删除意图报 `DELETE_PENDING`，不执行删除。只读 `verify` 报告状态，不修复。只有显式 `rebuild-index` 按下表处理；I 是**可读索引中的单条记录**，整个索引丢失或不可解析不能当作 I=0。

| B/N/I | 锁内核验与处理 |
| --- | --- |
| 111 | 核验意图、原件身份、SHA、图像头、note 原始摘要与投影；保留记录，取消删除意图。 |
| 110 | 核验原件与权威 note，恢复索引投影，取消意图。若仍要删除须重新确认。 |
| 010 | 已提交。核验严格意图、规范路径及匹配的 note 原始摘要后清理残留 note 和意图，不重建记录。 |
| 000 | 已提交。同步相关目录后移除意图。 |
| 011 / 100 / 101 / 001，摘要不符或证据矛盾 | `DELETE_RECOVERY_REQUIRED`，停止并保留现场。 |

重建不删除 blob，不跳过其他 SHA 的核验；无有效意图的孤儿仍使重建失败。保留记录如需旧版字段回填，须在相应意图已安全移除后进行，避免二次中断造成摘要冲突。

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
      "interlace": 0,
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
`noteRev` 是权威 note **原始字节**的 SHA-256，空格和换行也计入；按需计算，不写回。`patchMetadata` 的非空 patch 只允许 `userTitle`（160 码点）、`summary`（240）、`tags`（至多 64 项，每项 48）、`projects`（至多 32 项，每项 80）。去首尾空白，拒绝控制字符、路径式输入或超限值。未传保留，传空字符串或空数组清除；数组整体替换，标签忽略大小写、项目区分大小写，去重保留首项。不得改写来源、观察、AI 标题、原文件名或计数。

人工保存非空摘要时在 note 记录 `summaryOwner:"user"`，清空摘要即移除此字段。其他写入即使携带摘要也不覆盖受保护内容，回执标记 `summaryApplied:false`，不妨碍合法观察追加。`summaryOwner`、`uploadCommits`、逐条 `cropEvidence` 不进入索引。

存放单张图的完整来源溯源与分级读图记录，供模型读取、校验器审计及 IRIS Vault 面板直接按坐标叠加画框：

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
    "interlace": 0,
    "exifOrientation": 1,
    "fileMtime": "2026-12-21T02:40:00.000Z"
  },
  "firstSeenAt": "2026-12-23T12:00:00.000Z",
  "lastSeenAt": "2026-12-23T12:05:00.000Z",
  "seenCount": 1,
  "userTitle": "",
  "aiTitle": "季度核心指标与版本对比总表",
  "summary": "9列16行季度业务指标对比表。",
  "summaryOwner": "user",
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
      "cropEvidence": "covered",
      "region": { "x": 1920, "y": 2000, "w": 1392, "h": 985 },
      "client": "agy",
      "model": "example-model",
      "conversationId": "00000000-0000-4000-8000-000000000001",
      "text": "逐字核实的客观内容..."
    }
  ]
}
```

### 2.4 伴生记录精度分级（防幻觉固化）
* `none`：尚未记录任何 `observations`。
* `overview`：基于全景/缩放视图的粗看概览（版式、模块划分、主题），**不得**作为密字或精确数字的唯一依据。
* `verified-1:1`：仅限实际核对过的原件、原生分页、未被宿主再次缩放的 1:1 精切和跨图 1:1 合成图。等大网格预览、折叠图、带标尺的单图、缩放单图与缩放分页均不得作为 1:1 证据。
* **护栏**：`fitsReadFileSize = max(W,H) ≤ 2000`；`fitsLosslessReadFile` 还要求格式属于 PNG、JPEG、WebP。后者为假时（包括未实测的 BMP/GIF），写入 `verified-1:1` 必须提供图内整数 `region`，或在完整读完 1:1 分块后显式传 MCP `full:true` / CLI `--full`，二者互斥。落盘整图记为 `"full"`。已有 `verified-1:1` 不因后续概览降级。路径入库、笔记区域校验与切图预检绑定到同一份字节快照。
* **切片覆盖提示**：仅对不能直接无损读取的图片（`fitsDirect` 为假）新增的 `verified-1:1` 观察，服务端写入 `cropEvidence:"covered"` 或 `"unverified"`；不接受调用方指定。旧观察可缺省，不强制回填。以原图半开矩形并集完整覆盖目标才算 covered；缺失、过期或不可核实仍允许写入，状态为 unverified。该字段表示交付范围，不证明观察内容正确，也不改变 `noteStatus`。
* **有效凭据**：以 MCP 会话、物理库、对话、SHA、原件身份隔离。仅计成功交付且 `fitsLosslessReadFile:true` 的 `iris_crop` 实际切片（含网格和自动分片）、`pixelExact:true` 分页核心区和 §4.0.1 的跨图 1:1 合成图。`iris_crop` 独立图计 `region`，拼图将每项 `packedRegions[].region` 逐一登记；不计 `dst`、标题、间隙或多个框的外接矩形。预热、App 查看、缩放图或失败交付不产生凭据。每个矩形单调计时 15 分钟，同键最多 128 个、全局 4096 个，纯内存。收据的 `cropEvidenceByRow` 按追加顺序排列，不适用项为 null；有任一未核实项时汇总 `cropEvidence` 为 unverified，全部不适用则省略两字段。
* **来源**：按路径导入或按 SHA/前缀 inspect 并指定新会话时记录来源，纯引用的 `path` 为 `null`。同一来源重复访问更新时间并累加 `seenCount`，不以去重后的 sources 长度代替计数。标题和摘要分别保留至多 160、240 个 Unicode 码点。
* **明确不记**：不存 Base64 缩略图、不提取 EXIF GPS/设备隐私字段、不在 `observations` 里混入当前任务主观推断。

#### 核验范围 `verifiedScope` V1

`src/verified-scope.mjs` 只计算**整份笔记中 `level:"verified-1:1"` 观察所声明的原图范围**，不是本次交付的像素范围，也不证明内容正确。它不依赖 `cropEvidence`；例如整图声明仍可能附 `cropEvidence:"unverified"`。范围仅随结果返回，不写入 note 或 index，不为三态 `noteStatus` 增加第四态。

| `verifiedScope` | 判定与附加字段 |
| :--- | :--- |
| `none` | 没有核验观察，先于图像尺寸校验判定。 |
| `partial` | 合法矩形并集未覆盖全图。`verifiedAreaRatio` 为并集面积占比，向下截断到小数点后四位，范围 0–0.9999。极小区域可显示为 0，差一个像素也不是 `full`。 |
| `full` | `verifiedAreaRatio:1`。存在落盘的 `region:"full"` 时 `verifiedScopeSource:"explicit"` 优先（含可直读图省略区域的默认值）；否则单个整图矩形或矩形并集覆盖全图时为 `"union"`。 |
| `unknown` | 有核验观察但尺寸无效，或不能确定覆盖范围。与 `none` 一样不带占比和来源。 |

图宽、高必须是正安全整数。矩形用原图半开区间 `[x,x+w) × [y,y+h)`；坐标和边界须为图内安全整数，宽高为正。去重后按 x 边界做扫描线，逐条带合并 y 区间，以 `BigInt` 精确乘加并集面积并与整图面积比较，不重复计算重叠，也不以四舍五入的比例判满。有效矩形已覆盖全图时，缺失或非法的其他区域不影响 `full`；否则这类区域使结果为 `unknown`。超过 1024 个不同的有效矩形时不再做多框并集，只认 `"full"` 声明或单个整图矩形（包括后续出现的），其余返回 `unknown`。

---

## 3. 缩放、标尺与裁切算法规则

Antigravity 内置 `read_file` 经实测遵循统一阈值：
* 长边 `≤ 2000px` 的 PNG / JPEG / WebP：逐字节原样直传；
* 长边 `> 2000px`：自动降采样并重编码为 `2000px` JPEG。

据此制定确定性规则（默认 `maxSide = 2000`）：

1. **格式支持与坐标体系（纯 JS，零原生二进制）**：
   * 零依赖严格文件头解析与无损入库：**PNG / JPEG / WebP / GIF / BMP** 全支持（校验容器/块长度、`IHDR`、合法 DIB 类型、段边界与 `EOI`）。
   * 文件打开后先 `fstat`，明确需要解码且超 100 MiB 时立即拒绝。小文件同一 fd 定长读并探测尾部；大文件普通归档以 256 KiB 分块、增量 SHA、同卷暂存。读取前后都对同一 fd 调用 `fstatSync(fd,{bigint:true})`，`size/mtimeNs/ctimeNs` 任一变化即拒绝不稳定快照。实际解码前对同一 Buffer 复验 SHA、格式、尺寸和预算。
   * 无标尺且能直返原件的 single 规划为 `directBlob:true`，不解码、不重复入库；返回前分块核验规范路径下的普通原件、SHA、格式、尺寸及元数据。缺失、链接或不符时拒绝返回。规划与渲染按同一尺寸和格式判定 `pixelExact`，直返 BMP/GIF 也只限 `overview`。
   * PNG：仅 8 位非交错。`interlace !== 0` 仅归档，原因 `PNG_INTERLACED`。解码前检查唯一首部 IHDR、颜色/位深、调色板、块边界、连续 IDAT 及完整 IEND，高度 ≤1,000,000、块数 ≤100,000。
   * JPEG：按段长跳过 APP/COM，识别扫描内的 FF00、重启、填充与渐进多扫描，须有合法 SOF、SOS 和主图 EOI。仅支持 8 位 SOF0/1/2、唯一分量 ID、1–4 采样因子、1 或 3 分量（4 分量要求能识别的 Adobe APP14）。合法但不支持的 JPEG 仅归档。
   * **EXIF Orientation 坐标口径**：解析 JPEG 时仅读取 `0x0112` Orientation 标签（绝不读取 GPS/设备隐私字段）；所有尺寸、标尺与切图坐标统一使用**原始解码像素矩阵坐标系**，当 `exifOrientation !== 1` 时在 `inspect`/`overview` 中显式标注。
   * **解码预算**：`pixelOpsSupported` 要求上述格式准入、≤64,000,000 像素、≤100 MiB。JPEG 另须 `estimatedDecoderBytes ≤ 2³⁰`；精确锁定 `jpeg-js@0.4.4`。设 C 为分量数，Hmax/Vmax 为各轴最大采样因子，X=ceil(W/(8Hmax))，Y=ceil(H/(8Vmax))。基础记账 WH(C+4)；每个分量 (h,v) 加 `256XYhv + 64×ceil(ceil(W/8)h/Hmax)×ceil(ceil(H/8)v/Vmax)`，每张 DQT 加 256，每张 DHT 加 16 和符号数。schema v1 无需升级；PNG 缺 `interlace`、JPEG 缺 `supportedJPEG` 或估算字节时从真实原件惰性探测，不默认放行。
2. **单矩形概览（v4）**：
   * 优先级：显式 `maxSide` → `AGY_IRIS_OVERVIEW_MAX_SIDE` → 2000，钳制至 256–2000。默认外置标尺占左 52、上 28 px，先扣除得到 `availW/availH`。两轴都能容纳则为 `native-1:1`；无标尺且能容纳时直接返回原件。
   * 令 `fit = min(availW/W, availH/H)`。`integer` 在需要缩小时取 `k = ceil(1/fit)` 做 1/k BOX。`auto` 在两轴向上取整后仍不超框的最简分数中选最大的 `p/q`（0 < p < q ≤ 8）。若该值低于 `0.95 × fit` 或无候选，连续 `area-fit` 填充目标框。
   * 命中比例时返回 `ratio:{p,q}`，内容尺寸按各轴 `ceil(n × p/q)`。p=1 用 `integer-box-1/q`，否则用 `rational-area-p_q`。目标像素 u 覆盖 `[u×q/p, min(n,(u+1)×q/p))`，按实际交集面积和预乘 Alpha 归一，不补透明像素。
   * single、fold 和 pages 均按整数分子计算交长与面积，最后归一舍入；连续 area-fit 独立采用 X 轴 `dstW/W`、Y 轴 `dstH/H`。single 与 fold 共用动态刻度，至少留出 76 px 和双标签宽度，不再设 5000 上限。只标注 `0 ≤ x < n`；整数和有理数按 `floor(x×p/q)` 映射，连续缩放按实际内容尺寸映射。
3. **局部精读（`crop`）**：
   * 所有坐标均为**原图像素坐标**，采用严格半开区间交集计算，**空交集直接报错**（绝不伪造 1×1 边缘像素）。
   * 永远输出 **1:1 原生像素无损 PNG**；单框超 `1800px` 且 `autoTile:true` 时自动拆块。crop 的 `overlap` 始终默认 60 个原图像素，长图建议显式传 120。`grid` 使用 `Math.floor(i * W / cols)` 分界，内部两侧各扩 O，通常共享 2×O；拒绝负重叠或超像素数网格。单次最多 32 片，在拼图前检查；拼图不改变区域坐标和重叠（§3.4）。
4. **临时切片配额（LRU）**：
   * 锁内先原子写 `<name>.png.sha256` 摘要，再原子写 v4 PNG，摘要内容为 `SHA256(UTF8(规范文件名) || 0x00 || PNG字节)` 的小写十六进制。命中须为普通文件、PNG 头尺寸符合计划且摘要匹配，不整图解码；缺失或损坏即重建。伴生文件不进工具结果，与 PNG 算一个条目并同步淘汰；仍可清理 v3。按 mtime 近似 LRU，最近 5 秒的输出受保护。
   * `AGY_IRIS_MAX_CROPS` 默认 120 项，`AGY_IRIS_MAX_CROP_BYTES` 默认 268435456 字节（256 MiB），均取正安全整数。概览、分页、独立切片和拼图共享两个上限。每个受管 PNG 占一个名额，计入自身和单链接普通摘要文件的字节数；发布前对每个待写的不同路径另预留 PNG 长度 + 64 字节。
   * 每次淘汰前先判断两个预算能否满足；其他受保护的结果阻塞时返回 `CACHE_BUSY`、`retryAfterMs:5000`，本次不删除任何条目。否则从最旧的可淘汰项开始成对移除。数量上限不放宽；若字节上限过小，淘汰全部可移除项后允许前台保留批次本身超出字节上限。预热无此例外，也不得淘汰已有条目。
   * crop 和 pages 整批预留；inspect 逐项预留。每个 JSON-RPC 数组用 `Map<物理库键, Set<绝对路径>>` 保护各库已返回的派生图，空间不足拒绝后项，不扩大入库锁。仅交付前按规范化物理键升序获取各库短锁，同时持有至完成全部摘要复核并用同一新时间戳刷新有效路径，再逆序释放。离线、锁不可用或无法确认的派生结果改报 `OUTPUT_EXPIRED`，保留提交状态。每项复核及重新序列化独立降级，不影响其他结果。

### 3.1 单张原图的四种阅读方式与证据上限

`single` 看全图，`fold` 找位置，`pages` 连续阅读，`crop` 回原图精读。`layout:"auto"` 只在 single 和 fold 中选择。原图尺寸记作 W×H，短边 S、长边 L，H ≥ W 时长轴为 y，否则为 x。所有区域均为原图未旋转矩阵的 0-based 半开区间。`dst` 和 `u` 只描述派生图位置，不是笔记坐标。

| 输出 | pixelExact | maxNoteLevel |
| --- | --- | --- |
| single 无标尺直返已校准格式的原件 | true | verified-1:1 |
| 直返未校准的 BMP/GIF | false | overview |
| single 派生图、所有 fold、缩放 pages | false | overview |
| 原生 pages（P=Q=1） | true | verified-1:1 |

* T 为钳制后的 `maxSide`，默认 2000。单图与折叠默认有标尺，分页默认无标尺。禁止 fold 关闭标尺、pages 开启标尺；auto 关闭标尺固定走 single。`iris_overview` 仅显式 fold/pages 接受 `overlap`，fold 默认 120 个原图像素，pages 默认 120 个输出像素，须为 0 到 `floor(T/2)` 的安全整数。
* 共用分段：一段覆盖全部；多段时给定长度 B、段数 N、重叠 O，取 `t(i)=floor(i×(B−O)/N)`，第 i 段为 `[t(i), t(i+1)+O)`（i 从 0 开始）。
* 新派生 PNG 统一使用 RGBA、Paeth（filter 4）及 deflateStrategy 3。四通道均使用 v4；折叠和分页分别使用 `_ov_v4_f1_m{T}_o{O}_{a|i}_k{k}.png`、`_ov_v4_pg1_m{T}_o{O}_{a|i}_{01..32}.png`，均以完整 SHA 为前缀。

### 3.2 折叠导航

O 为**原图像素**，必须小于 L。竖图分栏 C1…，横图分行 R1…，方向不变。对 k=2、3、4 试算，栏间隔 4 px。令 `slot=floor((T−(k−1)×4)/k)`，竖图短/长预算为 `slot−52, T−28`，横图为 `slot−28, T−52`。排除非正预算和空段。按最大栏 `S × (ceil((L−O)/k)+O)` 复用矩形缩放内核，各栏共用比例。选实际倍率最大者（平局取更小 k），连续拟合的倍率按渲染长边与最大栏长之比计算。

自动折叠要求有标尺、L > T、L ≥ 2S 且折叠倍率至少为单图的 1.25 倍；显式 fold 只要求几何可行。标尺从本栏原图起点往上取整至刻度倍数，严格小于终点。透明像素不与底色合成。`strips[].src` 是原图 [x,y,w,h]，`dst` 是不含标尺的拼图内容框。

`readingBands` 是**同 T、同 mode、默认输出重叠 120** 的分页读取区投影，不是折叠栏。每项含页号、原图 region、两边是否均 ≤2000 的 `fitsSingleCrop`。当它为 true 且长边为 1801–2000 px，须显式传 `autoTile:false` 才能单片读取。超页数限制时仍返回导航图、`pageCount/pagesPixelExact` 和 `bandsOmitted/bandsOmittedReason`，不展开数组。

### 3.3 短边优先分页

1. O 为**输出像素**。短边 S ≤ T 时 P/Q=1/1；否则 integer 取 1/ceil(S/T)，auto 先试 95% 有理数窗口，未命中将 T/S 精确约分。虚拟短边 `U=ceil(SP/Q)`、长边 `V=ceil(LP/Q)`；V ≤ T 只出一页，否则 `N=ceil((V−O)/(T−O))`。
2. 在 V 上分段。虚拟区间 [a,b) 对应原图 `readRegion` 长轴 [A,D)，其中 `A=floor(aQ/P)`、`D=min(L,ceil(bQ/P))`。最外边界为 0 与 L，内部边界为 `floor((前页D+本页A)/2)`。相邻边界之间为 `coreRegion`，各归属区包含于对应读取区且无缝、不重叠地覆盖原图。短轴总是原图全宽或全高。
3. 不构造虚拟大图，也不先裁 readRegion 再拟合。每页用全局偏移 `u=a` 直接采样同一原件。对全局输出坐标 g，取分子区间 `[gQ,min((g+1)Q,srcLen×P))` 与源像素区间 `[nP,(n+1)P)` 的交长；两轴权重相乘，预乘 Alpha 后按真实覆盖归一。P=1 时走整数 BOX 或原生切片。相邻页重叠区解码 RGBA 必须逐字节相等。
4. 先检查解码资格，再检查 N ≤ min(32, maxCrops)，入库前完成。超限时 `InvalidParamsError.details` 包含 `error:"PAGE_LIMIT_EXCEEDED"`、`requiredPages`、`limit` 与建议，MCP 通过 `-32602 / error.data`、CLI 通过 stderr JSON 返回。全部命中不解码；缺页时每轮只解码一次，锁外逐张编码，整批复核后再逐张原子发布（§3.5）。

### 3.4 多选区 1:1 拼图（Reading-Order Packing 2.0）

**编号先于排版**。`iris_crop` 返回 `idMode:"request-v1"`。第 i 个 `boxes` 请求框或行优先展开的第 i 个网格单元为一组。裁边后只有一片时 `readId` 为 `#i`；实际自动拆成多片时，组内从左到右、从上到下编号为 `#i.1`、`#i.2` … `#i.k`。i、k 均从 1 开始。即使框重复、跨页、单独输出或排版回退，编号仍对应本次请求，不按出图顺序重排。`slot` 仅表示拼图页内按 y、x、原序号排列的物理槽位，每页从 `#1` 重计；标题印的是 `readId`，不是 `slot`。

#### 排版与分页

展开后至少两片且未关闭拼图时，`src/canvas-pack.mjs` 按以下步骤规划，拼图最大 2000×2000 px。只平移，不旋转、不缩放；原始 RGBA 逐行复制到 `dst`。连同 20 px 外置标题栏无法放入的片强制独立输出，单片页及 `pack:false` 也使用无标题的独立图。可混合两种输出。

1. **基线 B0 与上限 K**：先以 4 px 间隔运行二维 MaxRects-BSSF。按含标题的长边、面积降序和原序号升序放置，候选位置依次比较剩余短边、剩余长边、页号、y、x。各输出按所含最小原序号排列。B0 总输出数（含独立图）为 K；另记不同文件数上限，每张拼图计 1，独立图按原图矩形去重。
2. **保序断行 DP**：只在连续区间内排版，行内从左到右，行间从上到下，不能跨越强制独立图。每行高为 20 px 加行内最大片高。按总高度、各行片高极差之和、最大行宽依次最小化，平局保留较早的末行起点。用 `tight` 求最少页数 p；若 p > K，直接用 B0。
3. **间距与精确 Min-Max 分页 DP**：从宽至紧选择仍能排出 p 页的最宽公共档。多页时先最小化组内分页次数，再最小化非强制单片页数。在这两个优先级下做三遍 DP：第一遍最小化各页内容面积（Σw×h，不计标题和间距）的最大值；第二遍锁定该上限，再最小化单页片数峰值；第三遍锁定两项上限，回溯切点，平局让前页多放。例：13 个各自独立的 600×400 请求框排为 7+6，而非 12+1。
4. **逐页放宽与回退**：切点固定后每张拼图独立选可放下该区间的最宽档，裁到实际内容边界加外边距，不补满画布。若保序方案超过 B0 的总输出数或不同文件数，整批回退 B0。回退可能打乱物理顺序，仍保留全部 `readId`。

| 间距档（px） | 外边距 | 列间隔 | 行间隔 |
| :--- | ---: | ---: | ---: |
| `loose` | 16 | 24 | 32 |
| `regular` | 12 | 16 | 24 |
| `light` | 4 | 8 | 12 |
| `tight` | 0 | 4 | 4 |

#### 标题与缓存键

* 标题栏左右各留 4 px。按能完整容纳的最高档显示：`2x+full`（2 倍 `readId` 加原图 `x,y wxh`）→ `2x+coords`（2 倍编号加 `x,y`）→ `2x`（仅 2 倍编号）→ `1x`（仅 1 倍编号）→ `none`（空栏）。后缀保持 1 倍，与编号间隔 6 px。n 个字符的 2 倍、1 倍字宽分别为 12n−2、6n−1 px。文字不越过分隔线或覆盖内容；极窄无字片依回执 `dst` 定位（§4）。
* 独立图仍为 `<sha256>_c_v4_<x>_<y>_<w>x<h>.png`，不以编号区分文件。拼图为 `<sha256>_pk_v4_<hash16>.png`，取布局 JSON 的 SHA-256 前 16 个小写十六进制字符。键按序含版本 `pk2`、画布宽高、标题高度和逐槽的 `readId`、标题档位、原图矩形及目标原点。用户标签只入回执，不入像素或缓存键。按不同缓存路径计入 `maxCrops`；摘要校验、LRU、显式清理与删除规则不变。

### 3.5 前台派生图三阶段渲染

适用于 single、fold、pages、同一原图的独立切片和拼图。多图处理见 §3.6。直读原件不预留缓存。以下次数仅计渲染本身，不含路径入库、恢复或 MCP 交付前复核。

1. **锁内预检**：在可能等待预热前绑定原件身份和 `deleteGen`。获取 `.vault.lock`，检查待删除状态、原件和代数，记录 `cropGen`，检查整批容量及命中，不提前刷新保护时间。全命中时在同一次持锁内刷新并返回，不解码。预检解锁失败则停止，不进入下一阶段。
2. **锁外渲染**：释放库锁后校验原件、解码、渲染、编码 PNG 并计算摘要。每轮只解码一次，按缺失路径去重，结果暂存在内存；编码失败不发布本轮任何输出。
3. **锁内复核发布**：再次获取库锁并复核原件、代数及各路径。原件或 `deleteGen` 变化报 `IMAGE_NOT_FOUND`，`cropGen` 变化报 `CACHE_BUSY`，不得用旧结果回填。复用并发写入的有效结果。若此前命中项被淘汰，仅允许一次锁外补渲染并重新复核，再发生则报 `CACHE_BUSY`。预留剩余待写字节后发布，最后刷新保护时间。无竞争时冷批次仅两次短持锁，热批次一次。

### 3.6 多图预览与整图拼排

`iris_sheet` 的画布长边不超过 2000 px，编号从 1 开始。旧版索引缺少像素处理所需字段时，只读验证原件并补足本次请求的图像头信息，不写回索引。

**等大网格**按行排列，边距和格间距均为 8 px。每格留 20 px 标题栏，标出 `#01` 至 `#25` 和原图尺寸。不拉伸图片，不保留整行或整列的空白尾格。即使某格原样放入，整页仍为 `pixelExact:false, maxNoteLevel:"none"`。

| 网格（列×行） | 每格尺寸 | 内容区 | 容量 |
| --- | --- | --- | --- |
| `2x2` | 988×988 | 988×968 | 4 |
| `3x4` | 656×490 | 656×470 | 12 |
| `4x4` | 490×490 | 490×470 | 16 |
| `5x5` | 390×390 | 390×370 | 25 |

* 每个 `slots[]` 项给出 `slot`、`ref`、`renderKind` 和 `rendered`。普通图等比缩小或原样居中（`fit`）；长边至少是短边的 3 倍 且长边超过内容区长边时，拆成 2–4 段无标尺小折叠（`fold`）。不支持或无法解码的图保留占位格（`placeholder`、`rendered:false`）。
* 仅 `4x4` 和 `5x5` 的普通图可复用已启用的 320 px 缩略图（`thumb320`）。同一文件描述符读取并复核单链接、尺寸、摘要、身份和 `thumbGen`；不持缩略图锁、不写入或刷新缩略图。预检冻结策略：未命中按 `fit` 处理，已命中但渲染前失效则从原图重现同一缩略比例。

**整图拼排（`grid:"pack"`）**严格保留阅读顺序，不用紧凑回退跨过独立项。`idMode:"request-v1"` 的 `readId` 为 `#1`、`#2` 等。每张合成图有至少两项，`packedRegions[]` 按项给出 `slot,readId,ref,region,dst`；`region` 是原图全幅。标题依宽度显示编号与尺寸、仅编号或留空。无缩放、无旋转，`pixelExact` 与 `fitsLosslessReadFile` 均为 true，`maxNoteLevel:"verified-1:1"`。解码失败报 `RENDER_FAILED`，不以占位图冒充原件。

不支持像素处理、连同标题无法装入或单独成页的图返回 `standalone:true`、`readId` 和已校验原件的 `blobPath`，不复制、不占切片名额。此时 `pixelExact` 等于原件的 `fitsLosslessReadFile`；长边 ≤2000 px 的 PNG、JPEG、WebP 上限为 `verified-1:1`，更大则为 `overview`，其他格式为 `none`。

**缓存**：受管路径为 `crops/sheet_sh1_<hash16>.png`。布局、原件 SHA 与文件身份、渲染方式或拼排坐标参与键计算，标题和笔记状态不参与。沿用 §3.5 的预检、渲染和发布顺序，但同时固定所有参与原件的身份，锁外按图依次解码，发布前复核全部身份、`deleteGen` 和 `cropGen`。按不同路径一次预留整批 PNG 与校验文件，再发布。全为独立项时也复核原件与代数，不创建 `crops/`。

---

## 4. 工具与接口（Antigravity MCP + CLI）

* **Stdio**：`src/mcp-entry.mjs` 无条件启动。`2025-11-25` 拒绝 JSON-RPC 数组，`2025-03-26` 和 `2024-11-05` 保留批处理，未知版本回退至 `2025-03-26`。状态为 `uninitialized → initializing → ready`：单独发送一次 `initialize`，再发无 id 的 `notifications/initialized`。就绪前拒绝工具调用和列表，允许 ping。通知不回包，混合批次仅返回需要响应的项。异步结果按原 id 配对。单对象和旧协议批次均在轮到实际写 stdout 时复核派生路径并刷新保护时间。每次写入等待完成回调，返回 false 还须等 drain；交付日志在写入结算后记录，传输失败记为 TRANSPORT_FAILED。输入 EOF 不提前解除输出错误监听。
* **错误**：解析错误 `-32700`，非法请求、非法 ID 或握手顺序 `-32600`，未知方法 `-32601`，未知工具或参数错误 `-32602`；执行失败用 `isError:true` 和结构化错误文本。六个模型工具的对象参数声明 `additionalProperties: false`，与运行时一致，拒绝未声明字段。
* **提交异常**：解锁失败保留业务结果或原始错误，附 `lockReleased:false, lockRecovery:"offline-lock-recovery", retryable:false`，不覆盖索引恢复要求。若恢复后解锁失败，后续读取再出错时也保留这些字段及 `lockError`。已发布原件但笔记未提交时披露 `blobPublished:true, noteCommitted:false, pendingRecovery:true, retryable:false`。清理意图失败不改变已提交事实。
* **离线标记**：批内先检查 `lockReleased:false`，再区分普通结果、工具错误和 `-32602`。后续同库操作直接报告 `LOCK_RECOVERY_REQUIRED`，其他库继续处理。即使 `iris_index` 退到最小摘要也须保留 `lockReleased/lockRecovery/retryable`。
* **动态失败**：确定性布局、解码准入和配额先预检。路径已入库而渲染失败时，CLI/MCP 保留 `sha256, archiveCommitted:true, deduplicated, renderCompleted:false`。先处理 `lockReleased:false` 的离线恢复，再处理索引等恢复要求。`pendingRecovery:true` 或 `retryable:false` 禁止自动重试。`CACHE_BUSY`、`OUTPUT_EXPIRED`、`RENDER_FAILED` 仅在可重试且有 `retryBy:"sha256"` 时，才用返回的 SHA 重试渲染，不重提原路径；遵守 `retryAfterMs`（仅近期保护时 `CACHE_BUSY` 带 `retryAfterMs:5000`）。
* **命令行**：支持 `--opt=value` 和负坐标，拒绝缺值、错用选项、额外位置参数。`--read` 或 MCP `action:"read"` 与写字段互斥。仅判空和 SHA 识别使用 trim，不修改真实路径。`iris_note` 未指定动作且没有明确写入内容时，单独传 `model`、`client`、`conversationId` 或空 `tags:[]` 不再默认为读取，返回参数错误。
* **模型结果**：每个模型工具的 `content[0].text` 是 ≤8000 UTF-8 字节的合法 JSON，限制不含 JSON-RPC 外壳、工具声明或批次数组。目录按游标分页，检查结果和长笔记按各自规则裁减；过长路径不截半。模型实际读图与长笔记由 Antigravity 内置 `read_file` 完成。
* **检查**：`iris_inspect` 接受 1–20 个路径或 SHA 引用。默认仅对单张长边 >2000、支持像素处理且 `noteStatus !== "verified-1:1"` 的图片生成一张 auto 导航图。已有核验记录时，即使 `verifiedScope` 为 `partial` 或 `unknown` 也仍跳过；先读笔记，未覆盖或范围不明的细节可用 `iris_overview` 或 `overview:true` 导航。`overview:false` 关闭，`true` 强制（最多 3 项，跳过不支持的图）。串行按 SHA 复用，按项执行 §3.5，批末刷新。成功附 `overviewPath/overviewSize/overviewStrategy/overviewCached/overviewLayout` 和精度；fold 另附 `foldAxis/foldCount/pageCount/pagesPixelExact`，单图还附栏和阅读带。渲染失败用 `overviewError`，不撤销入库。
* **检查范围**：`noteStatus` 不是 `verified-1:1` 时返回 `verifiedScope:"none"`。检查单个已核验项时，若发生写入则复用锁内提交笔记时算出的范围；只读 SHA 查询按需读 note，遇解锁失败、笔记不可读、尺寸不符或实际无核验观察时返回 `unknown`。多图检查不为范围额外读取笔记，已核验项省略全部范围字段，即使混合路径与 SHA 也一样；缺省不能推断为 `full`。需确认时逐张检查或读笔记。
* **批量 SHA 查询**：一次检查内的只读 SHA 引用可复用同一索引快照，避免逐项重读整库。逐项解析完整 SHA 或前缀，保留原序、重复项及各自的未命中或歧义错误。快照不跨请求或资料库复用；路径入库、来源记录或元数据修改仍按写入流程处理，不能用写入前的快照覆盖新状态。与按完整 SHA 复用导航图是两个独立机制。
* **长条**：保留 `isLongStrip` 兼容判定（原图长边 >2000、长短比 ≥3，默认单矩形内容短边 <500），它不决定是否折叠。已看清任务所需内容即可停止；fold 只作导航，不是 1:1 证据。通读可 `overview:false` 跳过导航，再显式请求 pages。仅细节不清或需要 1:1 核实时再精切；保留用户给出的原框，新框可合并相邻目标、留足边距。
* **检查预算**：按实际序列化后的 UTF-8 字节数计量。超过 8,000 B 时保留 `count/succeeded/failed/overviewFailed/partial/truncated` 与全部 `items[].i/ok/shortId`（i 从 0 开始）。优先保留提交与恢复状态、错误码和读图路由（SHA、可读路径、核验状态、能否无损直读、像素处理能力和精度），再分配长诊断与标题、标签等元数据；可用 `relativeToVault:true` 表示库相对路径，不返回半截路径。仅全失败置 `isError:true`；部分成功标 `partial:true`，CLI 非零退出并保留完整 JSON。预览失败不抹掉归档成功。操作日志的 `bytes` 从裁减前的检查结果统计原图字节数，不从裁减后的 JSON 反推；交付成功与否仍按最终结果判定。
* **读笔记**：`iris_note` 在顶层返回基于完整笔记的 `verifiedScope`（§2.4），不因截断而只计可见行。优先保留最近的完整观察；单条正文仍超限时保留 `id/level/region/notePath`，截正文并标出 `textTruncated:true, originalTextBytes`。检查和笔记结果在预算紧张时优先保留 `verifiedScope`，`verifiedAreaRatio` 和 `verifiedScopeSource` 可省略。
* **分页清单**：每页含 `page/suffix/size/u/readRegion/coreRegion/cached`，页号从 1 开始。按 `cropsDir` 加 `filePrefix + suffix` 定位。绝对路径超出 8000 字节则改用 `cropsDir:"crops", relativeToVault:true` 并重新计量；仍超限时按完整页表与坐标、提交与恢复状态、SHA/精度/路径、可选诊断正文的顺序分配预算。允许截短或省略 `pendingError/lockError/indexError`，不因诊断过长丢页或抛错。
* **批量记录**：`iris_note` 的 `observations` 为 1–32 条 `{level,content,region?,full?}`，与同名顶层单条字段互斥。共用标题、摘要、标签、项目、客户端、模型和会话。单次持锁先校验整批；只要有一条 verified 就复验一次原件。按已有最大编号连续分配 ID，整批一次写 note、一次更新 index。
* **便于检索**：首次有效追加时，建议同时填写 `aiTitle`（8–16 个中文字）和 `summary`（32–48 个中文字，辨识信息前置）。这是写作建议，不是字段长度校验；不自动用观察正文回填摘要。
* **收据**：追加观察或更新元数据时返回 `shortId/sha256/appended/firstId/lastId/noteStatus/verifiedScope/noteCommitted/indexUpdated`、适用的范围细节及可容纳的 `notePath/userTitle/aiTitle/summary/tags/clients`，不回显观察正文。范围按提交后的整份笔记计算。权威 note 已提交但索引失败时明确返回 `noteCommitted:true, indexUpdated:false, recovery:"rebuild-index"`。先恢复，不重放。
* **切片**：`iris_crop` 与 `iris_overview` 同样接受可选来源字段 `client`（MCP 默认 `agy`）、`project`、`conversationId`，按路径自动入库时记录来源；命中 SHA 引用不重写来源。`boxes`、`grid` 必须二选一。可选布尔 `pack` 默认 true；`pack:false` 逐片输出，不改变 `autoTile`。CLI 的 `--pack` 和 `--no-pack` 互斥，仅适用于 crop。
* **切片回执**：顶层 `idMode:"request-v1"`，`count` 等于 `crops.length`，`regionCount` 是展开后的原图区域数。至少一张拼图时顶层带 `packed:true`。独立项含 `readId,region,label?`；拼图项含 `packed:true,pixelExact:true,size,packedRegions:[{slot,readId,label?,region,dst}]`。`region`、`dst` 均为 `{x,y,w,h}`，前者是原图矩形，后者是页内不含标题的内容矩形，宽高相同。按 `readId` 对照请求，笔记使用 `region`，不使用 `dst`。
* **路径与压缩**：单项优先返回 `crops[0].outputPath`；多项或超长单项使用公共 `cropsDir` 与每项的 `file`。超出 8000 字节时依次省略标签（`labelsOmitted:true`）、缩短为库相对目录（`relativeToVault:true`）、精简页内位置（`dstOmitted:true`）。先省略能印出编号的切片的 `dst`，优先保留连 1 倍编号也放不下的极窄片的 `dst`；仍超限才一并省略。保留所有文件、`idMode`、编号、原图矩形及提交和恢复状态。CLI 保留逐项绝对路径。

| MCP 工具名 | CLI 子命令 | 职责 |
| :--- | :--- | :--- |
| `iris_inspect` | `inspect <paths...>` | 批量算 SHA-256、无损入库、记录来源（`client`/`via`/`conversationId`），返回元信息与已有笔记状态 |
| `iris_overview` | `overview <ref>` | 选择 auto、single、fold 或 pages，显式调整缩放、标尺与重叠 |
| `iris_crop` | `crop <ref>` | 按原图坐标框数组或 `grid` 进行 1:1 裁切，默认拼图，可用 `--no-pack` 逐片输出 |
| `iris_note` | `note <ref>` | 读取、更新 AI 元信息（`aiTitle`/`summary`/`tags`）或追加分级结构化 `observations` |
| `iris_index` | `index` | 共享索引筛选；MCP 提供极简目录、时间范围、观察正文搜索、游标和独立统计；CLI 保留原完整输出 |
| `iris_sheet` | `sheet [--refs r1,r2,...] [--grid auto]` | 浏览筛选结果或并排比较已有引用，按等大网格预览或跨图 1:1 拼排 |
| *(CLI / App health)* | `verify` | 离线校验所有 `blobs/` 的 SHA-256、所有 `notes/*.json` 契约合法性与 `index.json` 镜像一致性 |
| *(CLI 专用)* | `rebuild-index [--repair-links]` | 从权威 `notes/*.json` 与 `blobs/` 重建 `index.json`（修复索引丢失/中断）；仅显式加选项才修复硬链接 |

---

### 4.0 `iris_index`

找历史图片先查元数据和时间，再按需搜索观察正文。选中 `ref` 后才调用 `iris_note`（`action:"read"`）或 `iris_inspect`。以下为 **MCP** 契约；CLI `index` 沿用原有选项和输出，包括全库统计、`matched/showing`、`shortId`、完整 SHA、路径和元数据。两者均不改变 v1 存储格式。

**严格零写入**：首查、统计、深搜、续页及失败路径均无锁且不创建目录或锁，不写偏好、索引、缓存、操作日志，不执行待提交意图恢复。只读检查发现未决写入/重建意图返回 `PENDING_RECOVERY`，发现未决删除意图返回 `DELETE_PENDING`（活跃写入进行中请等待完成，遗留意图须按 §2.1 离线处理，查询不会代为恢复），不得抢锁或用过期数据冒充稳定结果；需要获取写锁的操作在锁超时时返回 `VAULT_BUSY`。参数声明 `additionalProperties: false`，未知字段按 `-32602` 拒绝。

**目录与统计**

* 默认返回 `{matched,items:[{ref,date,title,preview}],nextCursor}`。`limit` 默认 30，须为 1–100 的整数；`matched` 是整个查询的命中数，不是本页长度。默认不带路径、完整 SHA 或管理统计。
* `ref` 始终存在，取首次查询时**全库**唯一的最短 SHA-256 前缀，至少 12 位。`date` 为所选排序时间的 UTC `YYYY-MM-DD`，缺失则为 `null`。`title` 依次取 `userTitle → aiTitle → originalNames[0] → ref`，上限 48 B。`preview` 将 `summary` 的空白折叠为单个空格并去除首尾空白，上限 144 B，空则省略。按完整 Unicode 码点截取，UTF-8 限额包含末尾 `…` 的 3 B。
* 模型回包在计量前剥离孤立代理和 U+FFFD，保留完整代理对；显式字段、数组、命中和降级项同样处理。仅 MCP 统计按图片合并清理后同名的客户端；CLI 的 `byClient` 与 `items[].clients` 均保留原名。路径若因清理而改变则返回 `null`，不提供可能指向其他文件的地址。
* `fields` 是**替换**默认字段的字符串数组，按首次出现顺序去重，`[]` 只保留 `ref`。仅接受 `title`、`date`、`preview`、`summary`、`noteStatus`、`tags`、`size`、`format`、`sha256`、`originalNames`、`projects`、`clients`、`blobPath`、`notePath`、`lastSeenAt`、`fileMtime`、`hit`。
* `stats` 默认 `false`。`stats:true` 只取全库 `vaultDir/indexPath/totalItems/totalBlobBytes/byNoteStatus/byClient` 和必要的恢复信息，不带 `items`。除 `vaultDir/toolSummary` 外不能再传其他参数，包括筛选、排序、`fields`、`includeObservations`、`cursor`、`limit`。非法参数或互斥组合返回 `InvalidParamsError`（`-32602`）。
* 统计也受 8000 B 限制。极长路径或客户端表超限时保留总数、状态分布和恢复信息，只返回放得下的完整路径与客户端项，并用 `truncated:true` 和 `omittedClients` 说明省略情况。

**筛选与排序**

* 筛选条件取交集：`client`、`tag` 匹配整项，`project` 匹配子串，`noteStatus` 为 `none/overview/verified-1:1`。`conversationId` 检查来源或观察中的会话 ID。显式字符串筛选条件不得为空或全空白（`-32602`）。
* **v0.4.3 多词检索**：`iris_index` 和 App 搜索按空白切分 `query`，忽略首尾及连续空白产生的空项，所有词都须命中（AND）。例如 `发票 四月` 不会返回只命中「四月」的结果。图片元数据在完整 SHA、用户与 AI 标题、摘要、原文件名、项目及标签中匹配子串，不受投影或显示长度影响。搜索按相关性分层，同层沿用原排序；没有关键词时不引入相关性排序。
* `sortBy` 默认 `lastSeenAt`，可选 `fileMtime`。`since`、`until` 可单独提供，按该字段的实际毫秒时间戳筛选 **`[since, until)`**。边界和库存时间共用严格日历解析：接受 ISO-8601 时间或 `YYYY-MM-DD`；无时区按 UTC，纯日期为 UTC 零点。换算为 UTC 后年份须在 `0000` 至 `9999` 之间。非法边界和 `since >= until` 均拒绝。例如 `since:"2026-12-23",until:"2026-12-24"` 只含 UTC 23 日。时间排序按时间降序、`sha256` 升序排列；历史非法日期与缺失时间同样返回 `null`，不满足任何时间范围，无范围时排在末尾。只读检索不改写库存，也不放宽写入和校验的要求。

**有界扫描与续页**

1. 首次查询只读检查状态并读取索引，不进入会自动恢复的 `loadIndex()` 分支。先做索引级筛选（非深搜时包括 `query`），按上述顺序冻结候选集；新增图片或更新 `lastSeenAt` 不改变续页顺序。快照绑定物理库根、`deleteGen` 及规范化查询条件，不复制整库笔记。
2. `includeObservations` 默认 `false`；为 `true` 时要求非空 `query`，忽略大小写匹配元数据 **或** `observations[].text`。正文命中每图最多附一条 `hit:{id,text}`，优先较新的观察，围绕关键词提取 ≤120 B 的 UTF-8 安全片段。未传 `fields` 时默认带片段，显式投影时只在选了 `hit` 后返回。仅元数据命中可无 `hit`。
3. 正文和会话过滤均在写锁外按需读取，同一候选一次读取复用。每请求最多读 128 份笔记、累计 4 MiB，软时间预算 100 ms；任一预算、页容量或 `limit` 先到即停。单份超过 4 MiB、缺失或损坏计入累计 `skipped`；仅本次剩余预算不足则留到下页。深搜与普通读取使用相同的严格 UTF-8 JSON 解码，不接受 BOM。系统读取故障（如 `EMFILE`、`EIO`）中止整页，保留原游标供恢复后重试，不计为坏笔记。扫描未完只报累计处理候选数 `scanned`，末页才报已确认命中数 `matched`。即使 `items:[]` 也可能有下一页。
4. 按 `Buffer.byteLength(JSON.stringify(payload),"utf8") <= 8000` 逐条装页，预留游标、扫描状态与 `lockReleased:false/lockRecovery/retryable:false/lockError`。当前页放不下的命中留给下页，正常翻页不标 `truncated`。只有单条独占一页仍超限才裁减长字段并对该条标 `truncated:true`，最少交付 `{ref,truncated:true}`，保证游标前进。
5. 续页传 `cursor`（上一页的 `nextCursor`），只可另传 `vaultDir`、`toolSummary` 和新的 `limit`（省略则沿用上页），不得改查其他库或重传筛选。游标单向、一次有效，每页换发新游标，`nextCursor:null` 表示结束。
6. 进程内快照最多 5 份、总预算 32 MiB，按最近最少使用淘汰。行数据独立分配，不引用共享 Buffer 池；按整块底层 `ArrayBuffer` 容量记账，另预留行对象、查询和待返回片段开销。单份超出预算报 `SNAPSHOT_TOO_LARGE`，须缩小查询范围。`deleteGen` 变化、游标已消费、快照空闲 10 分钟、被淘汰或进程重启后报 `CURSOR_EXPIRED`，须显式重新查询，不自动从头输出。

### 4.0.1 `iris_sheet`

**输入**：`grid` 可选 `auto`（默认）、`2x2`、`3x4`、`4x4`、`5x5` 或 `pack`。固定网格的默认数量与上限均为格数。`auto` 和 `pack` 默认 12、上限 25；`auto` 按实际非空页选择最小可容纳的网格，12 张对应 `3x4`。超过容量报参数错误，不拆成多次请求。

* **指定引用**：`refs` 为 1–25 个本库已有的 SHA 或唯一前缀（8–64 位十六进制），保留重复和顺序。只查索引，不接受路径、不自动入库；引用歧义报参数错误，未找到报 `IMAGE_NOT_FOUND`。与筛选项、`limit`、`cursor` 互斥。
* **筛选浏览**：省略 `refs`。复用 §4.0 的 `query,project,tag,client,conversationId,noteStatus,since,until,sortBy,includeObservations`，可传正整数 `limit`。不接受 `stats` 或 `fields`，不生成观察片段。深搜沿用每次 128 份笔记、4 MiB、100 ms 软时间预算。深搜未完时只报累计 `scanned` 和非零的 `skipped`，末页才报 `matched`；空页不取渲染锁、不生成 PNG，仍须检查 `nextCursor`。
* **续页**：传 `cursor`，可另传 `grid,limit,vaultDir,toolSummary`。`grid` 和 `limit` 都省略时沿用上页设置；显式传 `grid` 而省略 `limit` 时采用该网格默认数量。快照与 `iris_index` 隔离，绑定同一物理库和 `deleteGen`，最多 5 份、共 32 MiB，空闲 10 分钟失效。游标在等待解锁前独占，渲染成功后换发，失败释放；并发重复、已用、过期或删除代数变化返回 `CURSOR_EXPIRED`。
* **CLI**：`sheet --refs r1,r2,...` 或省略 `--refs` 后按 `--query`、`--project`、`--tag`、`--client`、`--conversation-id`、`--status`、`--since`、`--until`、`--sort-by`、`--include-observations`、`--limit` 浏览。两者都接受 `--grid` 和 `--vault`。无 `--cursor`，浏览只报 `hasMore`，不返回进程内游标。

**回执**：`mode` 为 `refs` 或 `browse`，`count` 按本页原图出现次数计，非 `sheets.length`。MCP 浏览返回 `nextCursor`，为 null 才结束。单页 8000 UTF-8 字节不足时，依次省略标题（`titlesOmitted`）、改用库相对路径（`relativeToVault:true`、`cropsDir:"crops"` 加 `file`，独立项为相对 `blobPath`）、省略日期、尺寸、笔记状态、原因和有编号的 `dst`（`detailsOmitted`）。保留唯一 `ref`，优先保留极窄无编号项的 `dst`。仍超限时可省略其余 `dst` 并精简外层字段（`truncated:true`），保留各输出、分页和恢复状态。

**交付**：缓存检查只复核受管 `outputPath`，不把 `blobPath` 当作切片。缺失输出报 `OUTPUT_EXPIRED`，不附单图 `retryBy:"sha256"`。消费与已发历史见 §4.5，与核验凭据分开判定。仅在 MCP 确认成功且无需恢复、删除代数未变时，对 `pack` 中非独立、`pixelExact:true` 且 `fitsLosslessReadFile:true` 的图逐一复核原件身份，按 SHA 去重登记全幅覆盖。对话只认宿主 `_meta["antigravity.google/conversation_id"]`，不取筛选字段。等大网格和独立项不产生凭据。操作日志用 `event:"sheet"`、`strategy:"sheet"` 和 `source:"mcp"`、`"cli"` 或 `"prewarm"`，只按受管输出判断缓存命中，不记录图片引用、标题或路径。

### 4.1 MCP Apps

仅 `2025-11-25` 且 `capabilities.extensions["io.modelcontextprotocol/ui"].mimeTypes` 含 `text/html;profile=mcp-app` 时提供资源和以下 15 个 `visibility:["app"]` 工具（合计 21 个）。其他客户端只能列出和调用 6 个模型工具。资源只有 `ui://iris/app.html`，通过 `resources/read` 读取打包 HTML。仅额外声明 `com.google.antigravity/ui` 时为 open 添加辅栏、全页两个入口。

App 工具都使用 `iris_app_` 前缀。参数不继承模型工具的路径、资料库或会话选项；只有 consumption、settings 允许传递 vaultDir。除 open 外可带正整数 `vaultEpoch` 保护身份，prewarm 和 manage 必填。成功结果是 `{content:[],structuredContent:{ok:true,data}}`，可额外携带结果 `_meta`；业务失败为 `isError:true`、`structuredContent.ok:false` 和 `structuredContent.error.code`。所有工具原样回传合法 JSON-RPC id。list、detail、logs、health、consumption 和删除预览的响应上限为 256 KiB，image 为 768 KiB，均含外壳。治理写入、上传、设置与定位回执不因长 id 隐藏已完成操作。

| 后缀 | 约定 |
| --- | --- |
| `open` | APP_TOOLS 首项。输入声明为 type:object、properties:{}，不接受额外参数。data 仅含 version、appProtocol:1、surfaceHints、conversationId、vaultEpoch、settingsRevision、capabilities:{settings:true}，不返回路径。structuredContent ≤512 B，结果另带 `_meta` 中的 `agy-iris/prewarm:1`、`agy-iris/prewarm-result:1`、`agy-iris/governance`（§4.1.5）、可读时的 `agy-iris/delete-gen`（含 0）及非零的 `agy-iris/crop-gen`，合法请求 id 按原值回传。 |
| `settings` | 读取偏好、只读预览路径或按版本保存。先于普通 IrisVault 构造执行，当前目录不可用时仍可打开设置，详见 §4.1.3。 |
| `consumption` | 必填 `items`（0..8 个 `{sha256,region}`）及可选 `vaultDir`、布尔值 `checkRecords` 和 `includeHistory`。摘要为 64 位十六进制；region 必须是 null 或原图整数框 `{x,y,w,h}`，x/y 非负、w/h 正，不受 1800 分片限制。不接受额外字段。返回 `{epoch,seq,consumed}`；consumed 按输入顺序逐项返回 startedSeq 或 null。启用记录复核时另回 `deleteGen,recordIds`；仅在 `includeHistory:true` 且宿主会话有效时另回 `history`，见 §4.5。 |
| `list` | 唯一目录、排序与搜索接口。默认 `scope:"conversation",view:"images"`，仅精确匹配宿主 `params._meta["antigravity.google/conversation_id"]`；空 ID 返回空页且 conversationScoped:false。仅显式 `scope:"all"` 可进入历史目录，详见 §4.1.1。 |
| `detail` | 完整小写 sha256，可带 obsOffset/obsLimit。返回 recordId、noteRev、image、blobPath、blobUri、来源 sources、核验会话 verificationConversationIds、对应 verificationAliases、aliasRevision、observations、obsOffset 及 nextObsOffset。v0.4.3 增加可选的溯源节点（§4.1.1），不增加工具。超大行或集合会标记 truncated；metadataTruncated 分字段提示不可直接覆盖的截断值。 |
| `image` | sha256、tier、可选 offset/maxBytes；按 nextOffset 续取至 eof。每片原始字节 ≤512 KiB，base64 仅一份，响应 ≤768 KiB。thumb 长边 ≤320、preview ≤2000，region 需原图 0-based 的 {x,y,w,h}、不超过 1800×1800。三者无标尺，返回 scale、renderedSize、exifOrientation。original 按原件字节读，≤4 MiB、≤8 MP 的 WebP/BMP/GIF/交错 PNG 可原生预览。`tier:"model"` 不接受 region，返回 `modelView` 路由信息，只有单图或折叠概览附 PNG 分片（§4.3）。 |
| `ingest_begin` | originalName、bytes、via（app-drop/app-paste/app-picker）、可选 expectedSha256 和 lastModified。后者为 0..4102444799999 的整数毫秒时间戳，首次归档写入 fileMtime，缺失用当前时间。`iris_app_ingest_begin` 的成功 data 为封闭投影：`{uploadId,offset:0,chunkBytes:524288,maxChunkBytes:1048576,minChunkBytes:65536}`，仅可另附下述上传恢复字段。配置解锁失败时保留上传编号与 `lockReleased:false,lockRecovery:"offline-lock-recovery",retryable:false`，不透传内部路径、`lockError` 或异常正文。单文件 ≤100 MiB；每库最多 4 会话、预留 ≤256 MiB。 |
| `ingest_chunk` | uploadId、offset、chunkSha256、base64。原始分片默认 512 KiB，非末片至少 64 KiB，末片至少 1 B，所有分片至多 1 MiB。最多 1600 片，ACK 按 offset 记录 length 和 chunkSha256，session.json 上限 1 MiB。按序写入并返回 nextOffset；重复 ACK 还要求 payload.part 仍覆盖 offset + length，否则报 UPLOAD_TRUNCATED。 |
| `ingest_commit` | uploadId、可选 expectedSha256。在资料库锁外流式生成独立快照，逐片复核 ACK，不依赖 WebCrypto。来源取 begin 时的会话，path:null，只保留逻辑原名。回传 beginConversationId；仅前后会话均存在且相同才有 attachAllowed:true。完成回执重试需重新核对 expectedSha256、会话、原件与 note 中的 uploadCommits 凭证。已删除或重导入而无本次凭证时返回 UPLOAD_RECEIPT_STALE，不重放或挂载。 |
| `ingest_cancel` | uploadId，仅取消未封存上传。空闲 10 分钟或满 60 分钟过期，完成回执保留 10 分钟。清理跳过活跃提交，仅回收物理安全且确认为空的遗留 UUID 目录；已确认内容被截短时健康检查报警。 |
| `reveal` | 用 locate 按完整 sha256 查规范原件，只允许普通文件且 nlink === 1，不能确认则拒绝。统一 shell:false、stdio:"ignore"。Windows 用 explorer.exe 和单参数 /select,&lt;blobPath&gt;，接受 0/1 或启动后 350 ms 仍常驻；macOS 用 /usr/bin/open 及两个参数 -R、blobPath，两者回 mode:"select"。Linux 等 POSIX 用 xdg-open 打开父目录，回 mode:"folder"。POSIX 有界等待，只接受退出 0。启动错误、异常退出、信号、POSIX 超时均为 REVEAL_FAILED，界面提示复制路径。常驻进程 unref，结算后解绑请求监听器，迟到 error 由独立函数处理。 |
| `health` | 默认 summary 汇总索引、缓存占用与 cachePolicy、活动上传、锁、pending 和日志丢弃数；verify 显式互斥审计，不触发恢复或清理。摘要对可选目录的异常给出警告。 |
| `logs` | 首次传 limit（默认 100、最多 200），后续传 cursor=上页 nextCursor；null 表示结束。旧 offset 参数仅供兼容，不与 cursor 混用。 |
| `prewarm` | `readOnlyHint:false`。用 `{vaultEpoch,paneId,revision,items,waitForResult?}` 替换该面板的待预热集合（单项可带 `attempt`）；空数组撤销。请求含 JSON-RPC 外壳 ≤4 KiB；旧调用及空撤销立即返回 `{ok:true,data:{accepted:true}}`，协商 `agy-iris/prewarm-result` 且 `waitForResult:true` 时单次等待终态并返回同序 `states`（`ready\|cold\|direct\|skip`，`structuredContent ≤256 B`），不返回图像、路径、文件名或笔记。见 §4.1.4。 |
| `manage` | `readOnlyHint:false, destructiveHint:true`。必填 `action,vaultEpoch`；仅 `setAlias`、`patchMetadata`、`previewDelete`、`confirmDelete`、`clearCache`、`clearHistory` 六个封闭分支。见 §4.1.5。 |

**上传恢复**：封存前持久化独立的 operationId，交给 CAS 前再绑定已核验的 SHA。该 ID 与上传凭据不同，关联既有 create/reindex 意图和权威 note 的可选 `uploadCommits[operationId]=seenCount`，不进索引、App 详情或模型读笔记回包。即使同一来源日后又投递同一原件，仍可识别本次计次。启动、begin、重试 commit 或清理时先区分存活的提交租约与已中断事务。按操作标识核对权威笔记、已发布原件、意图及投影，补回执不重放 edit；未发布则可退回可续传状态。已有原件与匹配的建档草案但遗留资料库锁时，释放上传预留，明确报告笔记未完成与离线恢复要求，绝不抢占 `.vault.lock`。

成功回执 data 与失败 error 均按实际状态保留 code、sha256、blobPublished、archiveCommitted、noteCommitted、pendingRecovery、indexUpdated、recovery、lockReleased、lockRecovery、retryable、receiptCheckable，不透传底层异常文本或堆栈。首次或连续补写回执失败均返回 `UPLOAD_RECEIPT_FAILED` 并保留已确认的提交事实。恢复时若重写 `committing` 就失败，只读核对权威笔记中的本次操作凭证，不重放入库或应用待恢复意图。

回执写入失败不改变原事务的 `retryable:false`。笔记已提交、仅需索引恢复时，`receiptCheckable:true` 表示仍可点击「核对入库状态」，只按**同一 uploadId** 和原可选摘要重调 commit，不重新 begin 或传片，仍按原会话和代数检查挂载资格。`lockReleased:false` 或 `lockRecovery:"offline-lock-recovery"` 优先：先离线恢复，不提供核对按钮，也不自动挂载。

上传持有的资料库锁使用独立操作 UUID 标识所有权。其他写者的活锁或归属不明的锁仅使核对暂缓（`VAULT_BUSY`），不写成永久离线恢复状态。清理会话时先检查并移除可回收的空提交租约，再移除载荷和会话文件。仅剩物理安全空 `.commit.lock/` 的 UUID 目录可回收；活跃租约、非空目录、链接不递归删除。

扫描时先独立验证 session.json，再验证载荷和租约。即使载荷损坏，只要 committing 会话仍有 operationId、合法的 `.commit.lock/` 和存活的所有者，仍计入活动上传、提交及预留字节，另计一次异常。仅有确定性损坏的会话而无活动或不可读上传时，不因此阻止切库。

App 图像读取、旧元数据探测及预热共用一个按需启动的 Worker，空闲 30 秒退出；同一图片的并发缩略图请求合并。`iris_app_image` 仅将 thumb 落盘，按 `AGY_IRIS_MAX_THUMBS`（500）及 `AGY_IRIS_MAX_THUMB_BYTES`（134217728，含摘要）双限 LRU；缩略图缓存与模型 `crops/` 隔离，model 层只读复用概览。`.uploads/.upload.lock/`、`thumbs/.cache.lock/`、`logs/.writer.lock/` 分别保护各自目录的写操作，不跨 Worker 持锁。

**缩略图热命中**：命中时不获取 `thumbs/.cache.lock`，不扫描 `thumbs/`、不淘汰，也不启动渲染任务。通过同一只读文件描述符读取 PNG，核验普通单链接文件、尺寸、文件名绑定摘要、读前后身份与时间戳、原件身份及 `thumbGen`、`deleteGen`，并流式校验原件 SHA。仅在 PNG 的 mtime 已超过 60 秒时，用 bigint `lstat` 再确认路径仍是同设备、同 inode、单链接的普通文件，才用 `utimesSync` 和当前墙钟时间刷新；路径消失或暂时不可写时跳过刷新。任一缩略图上限为 0 时绕过热读。冷写入仍持缩略图锁、复核代数，成功发布后按最新双限淘汰。

日志记录独立事件 UUID、时间、操作名、成功标记、错误码、耗时及可得的字节数，不记录调用参数或异常正文。单行 ≤1024 B，两代各 ≤1 MiB。争用或失败记入进程内 droppedEvents。首次分页按两代正文创建脱敏只读快照，后续以「快照 ID + 最后事件 ID」为锚点，新增和轮转不影响续页。进程最多缓存 5 份快照，闲置 10 分钟、被淘汰、跨库或重启后返回 LOG_CURSOR_EXPIRED，需显式刷新。CLI verify 不写日志；App 只读审计事件暂存于内存（最多 32 条），同库下次正常写日志时落盘。校验时仅忽略枚举后消失的临时文件。pending 恢复结果独立记录，不被后续业务成败覆盖。

#### 4.1.1 `iris_app_list` 图片与虚拟目录

* 参数均可选，拒绝未知字段。保留 `project/client/tag/noteStatus/query`、`view:images|folders`、`nodeId`、`order:asc|desc`、`searchIn:metadata|all`、`snapshotId`、布尔 `refresh` 等。项目名精确匹配，来源端和标签忽略大小写。不接受客户端指定宿主身份或库路径。兼容可选 `groupBy`（§4.1.2），省略时沿用 v0.2.4 行为，包括下述图片排序和完整目录行。
* `scope:all` 时省略节点等价于 `root`。其他节点为服务端按物理库签发的不透明 ID，不能当作文件路径、项目或会话 ID 自行构造。返回 `breadcrumbs:[{nodeId,name,kind}]`。根与项目可列文件夹，也可直接列图；会话、未关联入口只列图。不相容的视图、节点、排序、快照上下文等参数错误为 `-32602`。
* 设 P 为索引去重非空项目集合，C 为权威笔记中 sources、observations 的去重非空会话集合。根目录仅出现非空的 `projects`、`conversations`（P 空）、`unlinked`（P、C 都空）。项目下按 P 与 C 的交集分会话，另列该项目下 C 为空的图片。每个节点按完整 SHA 去重，归属可重叠。若项目内会话的全库图片更多，返回筛选前的 `conversationTotal` 和全会话 `conversationNodeId`。
* **详情溯源**：`iris_app_detail` 的 `sources[i].nodeId`、`observations[i].nodeId` 是服务端为有效 `conversationId` 签发的 24 字符不透明标识，指向跨项目的完整会话，观察首屏与续页一致。仅当整张图的 C 为空时，才返回 `detail.unlinkedNodeId`，指向根目录（P 空）或项目下的未关联文件夹。判定取全部来源和观察的并集，不能只看单行、当前页或截断后的记录。
* 文件夹项含 `kind/group/nodeId/name/count/activity/covers`，会话项另含 `conversationId/shortId/current`。对话别名优先，返回可用的 `alias` 和页面 `aliasRevision`；无别名时取最近活跃代表图的有效用户标题、AI 标题、非默认文件名（按此优先级跨图选择），否则按最近活跃日推导“某月某日的对话”。短 ID 从 8 位起，按全库冲突延长。封面按代表图、最近活跃图及其余活跃图确定，最多 4 个不同 SHA；只含格式、尺寸、字节、朝向、解码与原生预览资格等轻量信息，不带路径和图像字节。节点只标识归属，自动名称不写回。目录名和面包屑按当前版本中该节点的完整成员推导，不受筛选子集、其他项目或打开顺序影响；数量和封面只取筛选后成员。
* `sortBy`：图片支持 `firstSeenAt/lastSeenAt/fileMtime/bytes/name/pixels/conversationActivity`，最后一项仅限会话、取该会话来源或观察的最大 recordedAt。文件夹支持 `activity/count/name`。默认分别为 lastSeenAt、activity，默认降序。普通根目录与项目内先按 projects → conversations → unlinked 分组，组内按指定键排序，再统一分页。混合搜索不按组重排。名称用 zh-CN 数字自然排序，时间按毫秒、缺失或非法值总在末尾，同值按完整 SHA 升序（目录取最小成员 SHA，再按节点身份）。图片项返回 firstSeenAt。
* 所有 `view:folders` 响应含 `groupCounts:{projects,conversations,unlinked}`，按筛选、匹配后的完整目录行统计，空组为 0；同一快照跨页复用。它统计文件夹数，不是组内图片数或当页行数。普通浏览在跨页组首重复组头和全组计数，混搜保留文件夹全局顺序，文件夹和图片分别维护游标。
* `searchIn:metadata` 为默认。App 搜索沿用 §4.0 的空白分词、AND 与相关性分层。图片按 SHA、标题、摘要、文件名、项目和标签检索。根和项目搜索分别请求 folders 与 images；文件夹匹配项目名、会话显示名（含系统生成目录名的中英文显示别名）或部分/完整 ID，根搜索可直达跨项目的完整会话。图片 `searchIn:all` 需非空 query，包含元数据命中和笔记正文命中；会话范围只查该会话 ID 完全一致的观察。每图最多一段 `hit:{id,text,cropEvidence?}`，text ≤120 UTF-8 字节。
* `offset` 从 0 开始，`limit` 为 1–100，默认目录 24、图片 48；按实际帧预算截页，极端单行可投影并标记 truncated。返回 `items,total,offset,nextOffset,snapshotId,scanned,totalCandidates,scanComplete,skipped`。后续使用相同范围、排序和查询，加 snapshotId 与服务端给出的 nextOffset，允许重读旧页。深搜 offset 是候选位置，total 是累计命中数；空页且 nextOffset 非 null 必须继续，不能判定无结果。仅保留扫描决定及独立复制的 hit.id、hit.text，不保留指向正文的切片。最多 32 份进程内快照，空闲 5 分钟过期；淘汰、重启或未扫描部分遇到版本变化时返回 SNAPSHOT_EXPIRED，须重开查询。手动刷新用 `refresh:true`，不沿用快照。每次新的强制重建递增库内 `catalogRev`，即使仅笔记变化，旧快照也只能重读已扫描部分。物理库状态按 8 库 LRU 淘汰，同库快照随节点表一起失效。
* 续页提交前复核快照表中的对象身份，并在 retain 时核对物理库状态；同库 LRU 淘汰、过期清理或物理库重开后，迟到的续页返回 `SNAPSHOT_EXPIRED`，不得重新插入旧快照。普通元数据编辑不使已冻结的普通分页失效；别名文件身份变化或 `deleteGen` 变化使过期页面返回 `SNAPSHOT_EXPIRED`。删除使目录数据与查询快照失效，保留已签发的导航标识，以便重新核验成员并沿 `nodeMissing` 回到仍存在的上级目录。
* `src/app-catalog.mjs` 按 physicalKey 隔离，复用 `loadIndexRaw()` 的只读投影，绝不触发 `loadIndex()` 的写锁恢复。文件身份、大小、纳秒 mtime/ctime 与 pending 状态在构建前后复核，冲突时重试，持续变动报 CATALOG_CHANGED。同进程连续单 SHA 提交只重读变更笔记，外部更换索引或强制刷新重建。并发订阅共享构建，最后一个订阅者取消才中止。冷目录与深搜分批异步读取，单批最多 128 份、4 MiB，100 ms 软预算；只缓存会话归属与时间。损坏、缺失、过大或有 create/reindex 意图的笔记计入目录 unresolvedCount，深搜计入 skipped，不归入未关联入口，图片仍可在「总览」中找到。笔记与索引的格式、MIME、大小、宽高和双方都有的位深、朝向、交错、JPEG 支持标志及解码预算必须一致；旧 v1 缺少可选字段不视为冲突，不补写、不解码。遇删除意图整次读取返回 `DELETE_PENDING`。普通全库图片元数据查询无需冷扫笔记。
* list、detail、reveal、image 共用只读索引。仅 App 读取时将非法或缺失的 firstSeenAt、lastSeenAt、fileMtime 规范为 null；其他字段及普通读写仍严格校验。补探测不修改共享对象。每次重新检查规范原件路径和大小；即使缩略图命中缓存，也在缓存锁外流式校验原件 SHA。目录查询不会生成缩略图或修改 v1 文档。

#### 4.1.2 `iris_app_list` 总览投影

仅允许 `scope:"all",view:"images"` 且不传 `nodeId`。非法分组、排序、方向或不相容组合返回 `-32602`。`groupBy` 参与快照身份，连 `"none"` 也不能与省略混用。复用 §4.1.1 的 32 份、5 分钟快照、续页提交复核和 256 KiB 帧预算。所有模式都先对全体候选项排序再分页，默认每页 48 项，同一组内排序值相同以完整 SHA 升序破平。

| `groupBy` | 排序和分组规则 |
| --- | --- |
| `date` | 默认 `firstSeenAt desc`，可用 `fileMtime`、升序或降序。按时间戳毫秒值排序，非法或缺失的时间始终放最后。`sortMs` 为数字毫秒或 null。浏览器按本地年、月、日定键，标题为「今天」「昨天」「YYYY年M月D日」或「未记录日期」。「昨天」按本地日历减一天，不减固定的 24 小时。若本页首个日期键与上一页末项相同，组头加「（续）」。 |
| `project` | 默认或显式 `project asc`，按 `Intl.Collator("zh-CN", { numeric:true })` 自然升序。无项目是独立的末尾桶，与真名为「未标记项目」的桶键不同。组内按 `firstSeenAt desc`。每个不同项目各生成一条独立展示行，同一 SHA 可跨组出现。 |
| `size` | 默认 `bytes desc`，可升序。按字节数排序：大图 ≥ 2,000,000，中图 ≥ 500,000 且 < 2,000,000，小图 < 500,000。组序与组内排序同向。 |
| `none` | 无分组标题。默认 `firstSeenAt desc`，也支持 `lastSeenAt/fileMtime/bytes/pixels/name` 及升降序。 |

* 仅下发 `brief(row)` 的轻量字段，加 `title/pillNameHint/groupKey/groupLabel/sortMs` 及按需返回的 `hit`。不重复携带摘要、项目、来源端、文件名等集合。超长行降级仍保留分组键、标题与预览资格。普通、精简、超长降级及总览图片行都从 `brief(row)` 透传 `item.seenCount`，不以当前分组内的出现次数代替。
* `total` 按命中的展示项计数，`offset/nextOffset` 对应全局展开的展示序列，深搜沿用候选位置续扫。按项目深搜在同一快照内按 SHA 共享匹配决定，每份笔记最多读取一次，`skipped` 按唯一 SHA 计数。只留匹配决定和有界独立复制的命中片段，不让多归属行共享可变展示对象。
* 项目深搜若在最后一片完整读回后收到取消，仍先解析这份笔记并缓存有界匹配决定，再中止本批，不推进游标及统计。立即重试同一快照时等待该决定，不再读盘；尚未读完则在下一片前停止。

#### 4.1.3 `iris_app_settings` 与切库事务

* `{action:"get"}` 读取当前状态；`{action:"preview",vaultDir}` 只读验证绝对路径，返回规范 `vaultDir`、`kind`（existing/empty/missing）、`needsCreate`，不创建目录。拒绝符号链接、联接、无关的非空目录及与插件、配置或另一在用资料库相交的目录。只读 `resolveConfig()` 仅校验实际选中的规范物理根边界（及已验证安全目录的损坏旧库候选），写入路径在任何 `mkdir` 前继续执行完整边界预检。
* `{action:"update",expectedRevision,vaultDir?,createIfMissing?,locale?,hoverDwellMs?,gridSizeGlobal?,gridSizeAux?,showSeconds?,onboardingDismissed?}` 至少提交一项偏好。createIfMissing 仅与 vaultDir 同传；目录缺失须显式为 true。在配置锁内复核当前版本、覆盖状态、目录、配置/锁/代数边界重叠和活动任务（含进程内 App 校验互斥与不可读上传会话防护），用临时文件实际测试 `fs.linkSync` 并立即清理。无索引且仅含空子目录或混杂无关文件的目录不视为现有资料库；确定损坏的受管子节点报告 `VAULT_INVALID` 并允许通过设置恢复切换。配置锁释放或目录同步异常不覆盖已提交的业务回执，而是附带恢复诊断。确认可用后才持久化新路径。切换不移动或复制档案。切库与 ingest_begin 在同一配置锁下协调，活动上传、提交或本进程 App 校验期间拒绝切库；同一上传的分片、封存、取消和回执核对必须属于原库。
* get 与 update 返回 `{revision,vaultEpoch,vaultDir,vaultSource,vaultOverridden,locale,hoverDwellMs,gridSizeGlobal,gridSizeAux,showSeconds,onboardingDismissed,reloadRequired,cachePolicy}`；当前库不可用时可额外报告 vaultError。未知字段、类型错误、非法组合为 `-32602`。保留 `CONFIG_INVALID`、`CONFIG_CONFLICT`、`VAULT_OVERRIDDEN`、`VAULT_INVALID`、`VAULT_UNWRITABLE`、`VAULT_BUSY` 和 `VAULT_CHANGED`。目录受环境覆盖时仍可保存界面偏好；显式传 `vaultDir` 的消费查询不因损坏的默认库阻断。
* **首次使用引导（v0.4.8）**：仅在设置明确返回 `onboardingDismissed:false`、图库首个列表成功且为空、无未解析项时考虑自动弹出。辅栏还须用 `list({scope:"all",view:"images",limit:1})` 确认全库 `total === 0`；当前对话无图不等于空库。页面已切换、图库修订已变、已有模态框或无法确认空库时不自动打开。
* 引导明确说明整图与选区在辅栏投递，Tab / Shift+Tab 只在弹窗内可用按钮间循环。关闭自动弹出的引导时以当前 `expectedRevision` 提交 `onboardingDismissed:true`；冲突不重试，不阻塞导航。此偏好存于库外的 `config.json` v1，非逐库标记。「设置 → 界面与显示 → 重新查看使用引导」可随时重开，手动查看和关闭均不改变偏好。
* 「界面与显示」的下拉框提交偏好时若持有焦点，保存结束后仅在页面仍可见、控件可用且焦点未移至其他控件时原位恢复焦点，不滚动页面。
* 服务端按请求绑定物理库，不保留共享可变 IrisVault。排队 list/image 及日志回退沿用请求接收时的库。索引游标继续核对所属物理库；目录快照、节点引用、图像工作任务和消费水印不能跨库复用。切库递增独立于 revision 的 `vaultEpoch`，即使另一进程完成 A → B → A，排队或在途的旧代请求也会在启动与发布前复核持久化代数并作废。旧代订阅取消或作废，不将原库中的写入重定向至新库。

#### 4.1.4 `iris_app_prewarm` 后台预热

* **能力与请求**：仅在 `iris_app_open` 结果满足 `_meta["agy-iris/prewarm"] === 1` 时启用，不按版本号推断；连接 v0.3.0 等旧服务不发调用。参数只接受正安全整数 vaultEpoch 和 revision、UUID 字符串 paneId、0–8 个 `{sha256,region,attempt?}` 组成的 items，以及可选布尔 `waitForResult`。sha256 为 64 位小写十六进制，region 为 null 或 consumption 所用原图整数框，attempt 为用于显式重试订阅重建的正整数；不接收 vaultDir、conversationId、路径、文件名、maxSide 或自定义布局。同一面板仅采纳更新的 revision。旧调用及空集合撤销立即返回 `{accepted:true}`，不等 Worker，不占 stdio 的四个 App 读取槽。仅当双端协商 `_meta["agy-iris/prewarm-result"] === 1` 且请求携带 `waitForResult:true` 时，服务端在单次请求中等待本批终态并返回与输入等长同序的 `states`（`ready|cold|direct|skip`，`structuredContent ≤ 256 B`，不含 SHA/路径/文件名）；每面板最多 1 个等待者且全局等待上限受控（超限平滑回退为立即 ACK），新 revision 与 `notifications/cancelled` 立即结算旧等待者，不阻塞其他 App/模型请求。`AGY_IRIS_PREWARM=0` 时接受合法请求但不预热，终态返回 `cold`，不增设配置项。
* **触发与撤销**：辅栏只从 PillSet 的只读快照选取本代挂载已获 ACK 且已绑定消费基线的项。无活动上传、无未决回执时，新增项约 200 ms 防抖。移除、清空、静默整理、切换会话或库、销毁面板时更新或撤销意向；仅打开详情不撤销。切回旧会话不重用旧代挂载。前端桥接优先级为 open → 普通调用 → prewarm；同一时刻最多一条预热请求在途，新快照替换未发出的旧快照。预热失败（含 VAULT_CHANGED）不触发重载、提示、队列失败或忙碌状态，不禁用设置。
* **分组与重试**：`PillSet.geometry(instanceId)` 返回冻结的 `{width,height,pixelOpsSupported}` 或 null。前端在完整候选队列上按 §4.4 分组并计算 `packSignature`，再排除 `cold` 独立项及含 `cold` 的整组。对剩余项重算，剔除分组键变化的项。显式重试时带上同组所有成员并一起更新 `attempt`；无关项保持原状态和 `attempt`。仅移动独立项不重发。组内顺序或成员变化时丢弃受影响项的旧状态；回写终态须匹配当前请求、实例、SHA、区域、`serverEpoch` 和分组键。
* **服务端复算**：按小写 SHA 和规范区域去重，保留首次顺序与最大 `attempt`。只读索引提供尺寸和像素处理资格，旧版待探测记录不参与分组。订阅键含物理库、代数和 `single`、`crop-pack` 或 `sheet-pack` 的有序参数；组内重试标记按成员顺序组合，不进入缓存键。逐成员复核，按原输入位置（含重复项）返回终态。分组键、尺寸与像素资格均不在请求中传输。
* **独立整图**：与 `{layout:"auto",mode:"auto",ruler:true}` 相同，按 §3 读取 `AGY_IRIS_OVERVIEW_MAX_SIDE`，不显式传 overlap。跳过 `fitsReadFileSize`、`fitsLosslessReadFile` 或 `noteStatus:"verified-1:1"` 的整图。
* **选区与整图拼排**：单框或同图多框共用 `iris_crop` 默认参数（`autoTile:true,maxTileSide:1800,overlap:60,pack:true`）及 `pk2` 拼图键。按完整选区分片，不用查看器中心预览。跨图组复用 `iris_sheet` 的 `grid:"pack"` 布局和 `sheet_sh1_<hash16>.png` 键。均遵守 §3 解码预算，不因原件较小或已核验而跳过；命中时不刷新 mtime。
* **调度**：每面板最多 8 项，进程最多 16 个待预热意向，未完成意向 60 秒失效，失败不自动重试。单 Worker 串行冷解码，优先级 P0（模型已加入）→ P1（交互预览、区域、探测）→ P2（缩略图）→ P3（纯预热）。排队项无订阅即可移除；交互可抢占执行中的纯预热，终止后等 exit 再启动替代 Worker。按 `{workerGeneration,jobId,jobType}` 核对响应。切库时同步撤销旧库的纯预热，不因此报告 VAULT_BUSY；输入 EOF 或输出关闭时停止接收并中止纯预热。
* **计算与发布**：启动和发布前均检查活动上传、待恢复意图及异常库状态。Worker 在配置锁和库锁外检查受管路径、原件身份、SHA、图像头及预算，并完成解码与编码。同源多片只解码一次；跨图拼排逐页、逐图解码并复制，逐页传递和发布 PNG。仅发布时按配置锁 → 库锁顺序零等待尝试，复核物理库、持久化代数（含 A → B → A）、全部参与原件及笔记身份、缓存有效性及容量。只在 `count < maxCrops` 且剩余字节预算足够容纳 PNG 与 64 字节摘要时写入，绝不驱逐已有输出；临时 PNG 在原子重命名前设冷 mtime（当前时间减 60 秒），并配套写入摘要。前台可立即淘汰未使用的预热项，首次真实命中才按正常交付刷新保护时间。
* **合并与交付**：现代 MCP 单请求的 `iris_inspect`、`iris_overview`、`iris_crop`、`iris_sheet`（`grid:"pack"`）完成参数验证、一次性路径解析与必要入库后，按物理库键、库代数、规范文件名、预期宽高及原件身份（跨图页取有序 SHA 和源文件身份摘要）匹配在途工作。精确命中才提升为 P0，在锁外异步等待；面板撤销订阅不取消已加入的模型请求。跨图请求等待期间保护全部源图和受管页，之后在锁内复核代数、原件及所有页面，按最新缺失清单补渲染。失败或未命中仍走正常前台渲染，不重复入库、不重选默认库。保持 CLI、旧协议批次及同步 `executeTool()` 契约。模型仍须正常复核缓存，经 OutputBatch 和 stdout 成功交付后才确认消费。
* **写入边界**：预热只产生可重建的 `crops/` 缓存，不直接写入 `logs/`、原件、笔记、索引、来源、计数、时间戳记录、观察、上传会话或消费水印。预热终态诊断通过独立有界内存队列延后记录操作日志（`source:"prewarm"`，复用 `overview`/`crop`/`sheet` 事件，`sheet` 不含 `ref`），由同一物理库下一次常规日志写入顺带落盘。不向 §4.4 的挂载文本添加路径，预热完成不调用 `updateModelContext()`。
* **跨层失效**：预热与缩略图在 Worker 返回后、发布锁内核对源文件身份和 `deleteGen`，并分别复核 `cropGen` 或 `thumbGen`；模型渲染即使命中缓存也在锁内复查原件与删除代数。复用 `ready/direct/skip` 终态前检查待删除意图和 `deleteGen`，失败降为 `cold`，即使同一 SHA 已重新导入、attempt 未变也不复用旧状态。

#### 4.1.5 `iris_app_manage`：仅 App 可用的治理操作

`iris_app_open` 的结果 `_meta["agy-iris/governance"]` 在全部治理操作可用时为 `{aliases: 1, metadata: 1, delete: 1, cacheClear: 1, historyClear: 1}`。仅对应值严格等于数字 `1` 时显示控件；删除须预览和确认均可用，历史清空与缓存清理独立协商。旧服务缺项视为关闭。`IRIS_APP_HTML` 覆盖启用时全部为 0，服务端拒绝治理请求（`GOVERNANCE_DISABLED`）。不得根据版本号推测能力，不向模型暴露此工具。

每次请求必填 `action`、正整数 `vaultEpoch` 和对应分支字段，拒绝跨分支字段、额外路径及调用方指定的会话身份。仅操作当前选定的物理库。涉及图片的 `sha256` 和 `expectedRev` 均为 64 位小写十六进制，不解析前缀或文件路径。

| action | 其他参数 | 行为 |
| --- | --- | --- |
| `setAlias` | `nodeId,expectedAliasRevision,label` | 使用本库签发的会话节点，锁内复查成员和版本；空标签恢复自动命名，无变化不升版。返回 `nodeId,label,aliasRevision,changed`。冲突为 `ALIAS_CONFLICT`，无效节点为 `INVALID_ALIAS_NODE`。 |
| `patchMetadata` | `sha256,expectedRev,patch` | 按 §2.3 替换指定字段，不计作再次看图。冲突为 `NOTE_CONFLICT`；无变化回 `changed:false,noteRev`。写入沿用 reindex 事务，保留 `noteCommitted,indexUpdated` 等提交事实。 |
| `clearCache` | `target` 为 `crops`、`thumbs` 或 `both` | 先递增所选类别代数再清理；不触发索引恢复，不动原件和笔记。每类返回 `cleared,bytesCleared,skippedProtected,skippedActive,skippedUnsafe,failed`。部分完成保留各类统计并标记 `partial:true,code:"CACHE_CLEAR_PARTIAL"`。缩略图锁释放失败时，成功或部分完成的回执与失败诊断均保留 `lockReleased:false,lockRecovery:"offline-lock-recovery",retryable:false`；即使已清理部分条目也须先离线恢复锁。 |
| `clearHistory` | `scope` 为 `"current"` 或 `"all"` | 仅清空宿主当前对话或本库全部对话的已发历史；不删除图片、笔记、别名或宿主聊天记录，不清空待发送队列、消费水印或切片凭据。 |
| `previewDelete` | `paneId,sha256` | 严格只读，无日志、意图、修复或配置采纳；核验原件与权威 note，生成完整预览及一次性令牌。 |
| `confirmDelete` | `paneId,sha256,expectedRev,confirmToken,forceProtectedCrops?` | 仅有效令牌和匹配的原件、笔记允许进入 §2.1 删除事务。可选布尔字段 `forceProtectedCrops` 仅为兼容旧请求而接受，服务端忽略其值，新 App 不发送。 |

**缓存控制。** Settings 与 Health summary 的 `cachePolicy` 以 `{limit,source}` 分别报告 `crops`、`cropBytes`、`thumbs`、`thumbBytes`；各自按 `explicit` → `env` → `default` 取值，默认 120 项、268435456 字节、500 项、134217728 字节。显示为只读，不新增配置字段。全页「健康与日志」提供显式清理。先撤销相应纯预热，跳过前台占用、近 5 秒、未知或不安全条目。此操作不接受强制参数。

**已发历史清空。** `scope:"current"` 只认宿主 `_meta["antigravity.google/conversation_id"]`，缺失或无效报 `CONVERSATION_REQUIRED`；`scope:"all"` 无需对话。先持配置锁核对选库，再持库锁原子更新历史。成功返回 `{ok:true,action:"clearHistory",scope,changed:true,clearedConversations,clearedEntries,revision}`。计数分别为移除的磁盘对话行数与整图、选区指针数，并非去重后的图片数。即使文件缺失或两项计数均为 0，也须写入新的清空代数和版本，阻止旧交付回填。解锁失败时保留提交事实并附 `lockReleased:false` 等恢复字段（§4）。

* 内容损坏时清空当前对话报 `HISTORY_INVALID`，只有显式清空全部才可重置损坏的普通文件；读失败（`HISTORY_UNREADABLE`）或不安全条目（`UNSAFE_VAULT_ENTRY`）均不得覆盖。
* 发布失败报 `HISTORY_WRITE_FAILED`；若已替换文件但目录同步失败，保留 `committed:true,dirSyncFailed:true,retryable:false`。仅在已提交后隐藏对应的进程内历史，不撤销消费水印。
* 全页「健康与日志」在 `historyClear: 1` 时提供「清空全部已发历史」，使用 `scope:"all"`。该操作与缓存清理、校验等维护任务互斥，展示结果及计数或错误，随后刷新摘要和操作日志。辅栏仅提供当前对话入口（§4.4）。两处均按请求范围核对成功回执、变更标记和计数；`lockReleased:false` 时优先提示离线恢复，已提交但目录同步失败须明确区分于未提交。

**删除预览。** 返回 `ok:true,action:"previewDelete",sha256,recordId,shortId,confirmShortId,bytes,width,height,userTitle,aiTitle,originalNames,projects,conversationIds,conversationAliases,sourceCount,observationCount,noteStatus,protectedCropCount,protectedCropRetryAfterMs,noteRev,confirmToken,expiresInMs`。`recordId` 与列表、详情使用同一原件身份（§4.5），用于核对批量选择，不作为确认参数。对话 ID 取 `sources ∪ observations` 的完整非空去重集合，不复用仅含核验会话的字段；别名按同一顺序返回，无别名为 null。`noteStatus` 取自经过核验的索引项，用于分级确认；兼容字段 `protectedCropCount` 和 `protectedCropRetryAfterMs` 均为 0。含实际 RPC id 的完整帧超过 256 KiB 时返回 `DELETE_PREVIEW_TOO_LARGE`，不截断、不发令牌。令牌为 256 位随机值，按单调时钟 120 秒失效，每 MCP 会话最多 64 个，只存内存，绑定物理库、库代数、面板 UUID、SHA、noteRev 和原件身份。

**确认与收据。** 等待异步解锁完成后，一次性消费令牌；匹配令牌尝试失败也不可重用。无效、过期或记录变化分别报 `DELETE_TOKEN_INVALID`、`DELETE_TOKEN_EXPIRED`、`DELETE_CONFLICT`。撤销该 SHA 的纯预热，检查前台工作和上传；依次持配置锁（`adopt:false`，不采纳首次选库结果） → `.vault.lock` → 同步尝试 `thumbs/.cache.lock`，持锁期间不 await。复查物理库、持久化 epoch、任务、上传、原件身份与内容、noteRev、索引投影及目录、分片、叶节点。拒绝链接、特殊节点和多硬链接文件（`UNSAFE_VAULT_ENTRY`）。

明确删除记录时，目标 SHA 的受管缓存、全部多图拼图缓存及其摘要不按文件年龄过滤；日常清理和 LRU 淘汰的近期保护策略不变。删除绝不豁免 P0 前台工作、活动上传、待提交、上传状态不明或文件安全检查。成功收据含 `{ok:true,action:"confirmDelete",sha256,deleteGen,deleteCommitted,indexUpdated,noteRemoved,cacheCleared,pendingRecovery,retryable}`。`deleteGen` 为本次在库锁内持久递增后的值；递增后即便后续失败也保留，不能据此推断删除成功，须以 `deleteCommitted` 为准。部分完成时保留恢复和锁状态，即使 RPC id 超长也不截掉提交事实；`deleteCommitted:true` 后不得重删，若 `pendingRecovery:true` 则离线执行 `rebuild-index`。

治理日志只使用 `alias.set`、`metadata.patch`、`cache.clear`、`history.clear`、`record.delete`，来源为 `app`；除公共事件字段外仅按事件允许可信短 ref 和字节数。`history.clear`（「清理已发历史」）不含 ref、字节数、清空范围或计数。无预览日志，不记录令牌、路径、会话 ID、标题、标签、别名、来源明细、正文或原始错误消息。

### 4.2 双视图与文件交付

#### v0.4.3 工作区与返回语义

* **文件夹操作**：地址栏 `#nav-refresh` 仅以 `list` 重读当前范围第一页，混合搜索仅首个请求强制刷新；不额外请求 open、settings、consumption 或调用 updateModelContext。保留路径、排序、筛选与未提交的深搜草稿。支持悬停时，会话文件夹网格与面包屑的重命名铅笔分别在卡片、地址栏悬停或焦点进入时显示；其余时间只调低透明度至 0、禁用指针事件，保留占位和 Tab 焦点。触摸设备和列表文件夹行常驻。
* **名称**：图库、详情、队列、悬停和输入框共用来源判定。明确的用户或 AI 标题即使形似占位文件名也原样保留，文件名优先选有语义的一项。总览、压缩列表行和省略文件名的详情用 `pillNameHint:{nameKind,title,filenameTitle?}` 携带截断前的选择，种类为 `name|clipboard|screenshot|sha`。仅选中真实文件名作标题时，App 投影附 `filenameTitle:true`；显式标题不带此标记，不改 Vault v1、模型结果或日志字段。占位名本地化显示来源，首选有效的 `firstSeenAt`，再取 `fileMtime`，按本地时间显示 `MM-DD HH:mm:ss`（`showSeconds:false` 时为 `MM-DD HH:mm`），无时间则省略。
* **展示与投递分离**：`imageTitle` 通过 `formatPlaceholder(item,{showDimensions:false})` 生成图库和详情标题，不追加像素尺寸。仅在有文件名来源、后缀与真实格式大小写无关地匹配（JPEG 接受 `.jpg` 和 `.jpeg`）且去掉后仍有非空主名时，展示标题省略后缀。PNG 原件 `011.png` 显示「011」，错名 `wrong.jpg` 和显式标题 `image.png` 保持原样。格式标签不写入查看器标题或图片替代文本。队列和输入框保留文件名后缀，占位名默认追加整图或选区尺寸（§4.4）。
* **页面控制**：每次挂载独立维护 `gallery | viewer | health | settings`、内存返回栈及 `pageRevision`。重复入口不入栈，访问栈中页面直接回退到该帧；文件夹前进、后退另计。用 `body[data-page]` 排版。启动与切库期间禁用顶栏操作；健康、设置用 `aria-current="page"` 标明当前页，禁用图库刷新。全局刷新预检或剪贴板失败时若已换页，迟到结果不能重开详情或弹出复制框。
* **离开与恢复**：离开图库时记录焦点、滚动锚点，取消悬停，隐藏图库和辅栏投递区。返回时先恢复可见性，再恢复原分页、快照和焦点，不自动刷新。详情转到设置或健康时暂停，保留解码图、Blob URL、缩放、平移、观察、选区、编辑草稿及滚动位置。挂起或尺寸为零时不布局，初始选区延迟到首次有效布局才居中。退出详情才释放资源；删除或切换宿主会话使旧详情及其返回目标作废，不能让图库盖住其他页面。
* **快捷键**：Esc / Alt+← 忽略输入法合成、已处理事件和重复按键。优先收起悬停预览，其次交由打开的原生 dialog 处理，再依次取消画布选区、关闭图库筛选、处理图库 Esc（见下）、返回上一工作页，最后仅 Alt+← 回退文件夹历史。一次最多处理一层。
* **健康与操作日志**：仅全页创建。与设置页一样，以视口高度扣除顶栏及更新提示的自然高度分配剩余空间。左栏宽 `clamp(340px,32%,460px)`，统计、缓存策略、清理与报告独立滚动。右栏固定筛选、计数与加载更多，日志独立滚动且表头吸顶。宽度 ≤830px 或高度 ≤480px 上下排列，≤550px 宽用日志卡片。往返设置保留筛选、游标与滚动位置；同一时间只执行一项维护任务，隐藏时不得抢焦点或滚动。
* **设置**：全页左栏宽 200–240px，按「资料库 / 缓存与存储 / 界面与显示」切换右侧内容（最大 840px）。「前往健康与日志 →」只聚焦缓存维护区。辅栏单列分组，仅提示在完整版清理缓存。打开健康页时保留目录草稿、分类、滚动位置和 `expectedRevision`，取消 350ms 防抖与在途预览，作废目录确认和新建勾选。返回不重读配置；真正退出后再次进入须重新读取。页面读取或保存期间禁止返回与跳转。

#### v0.4.7 图库选择与桌面操作

* **单击选择，双击打开**：全页（`global`）和辅栏（`aux`）一致。单击 `.tile-open` 立即令该卡片 `data-selected="true"`，不等待计时器，不调用 `detail` 或 `updateModelContext`。双击图片打开查看器，双击文件夹进入节点。触摸或粗指针在同一卡片上约 350 ms、20 CSS px 内的第二次轻点补偿缺失的 `dblclick`，与原生双击去重。详情、定位原件、快捷删除、播放 GIF、重命名铅笔及队列按钮仍为独立的单击命令。
* **按展示项选择**：图库内存状态包含选择集合、活动项、范围锚点、修订号和菜单。文件夹键为 `nodeId`，图片为完整 `sha256` 或 `groupKey + "\0" + sha256`。单击替换，Ctrl/Cmd+单击切换，Shift+单击按当前渲染顺序从锚点连续选择，Ctrl/Cmd+Shift+单击取并集。点空白处清空，从空白处拖动可框选。框选预览只改变高亮，提交后才展开标题；总览在单选时叠加可点击的标题标签，不增加固定信息栏或移动网格。
* **生命周期**：网格与列表互切保留选择；排序、翻页、搜索、筛选、分组、进出文件夹、换标签页、切换宿主会话或销毁时清空并关闭菜单。临时离开图库关闭菜单，保留选择。缩略图淘汰、预热和队列 ACK 不触碰选择。选择不写入导航快照或待发送草稿。
* **多选栏与目标**：选中至少两项时，`.selection-bar` 在滚动区域底部居中吸附，显示项数、可用的图片命令与取消选择。显示或隐藏多选栏不推动卡片；Toast 位于栏上方。批量投递、加标签和永久删除只计算图片，排除文件夹及其内容，按完整 SHA 去重。标签与图片改名要求 `metadata:1`，删除要求 `delete:1`；投递仅限可挂载的辅栏会话。
* **右键菜单**：每个图库至多一个 `role="menu"`，以文本节点构造，位置限制在视口内。右键已选卡片保留多选，未选卡片先改为单选。单图可打开、加入或移出队列、重命名、添加标签、定位和永久删除；多选只提供可用的批量图片命令。单个文件夹可打开，仅服务端签发的会话节点在 `aliases:1` 时可重命名。空白处提供全选、取消已有选择、刷新当前视图。↑/↓ 循环，Enter 执行，Esc 关闭并还原焦点。滚动时菜单固定在视口中，保留操作目标；点外部、窗口失焦、调整大小或导航时关闭。
* **键盘**：仅图库生效，不接管表单、可编辑区域、行内改名和打开的 dialog，显式操作按钮保留原生 Enter/空格。方向键按卡片实际矩形移动，跳过分组标题、空态和分页；Shift+方向键扩选。Ctrl/Cmd+A 全选当页，Enter 打开活动项，空格在全页切换活动项选择、在辅栏切换整图队列。F2 为单图或单个会话文件夹改名；`Delete` 或 `Cmd+Backspace` 按去重后的图片数进入单张或批量确认。文件夹中，`Alt+←/→/↑` 或 `Cmd+[`、`Cmd+]`、`Cmd+↑` 后退、前进、上一级；`/` 聚焦搜索，`Ctrl+F` / `Cmd+F` 同时选中查询文本。悬停预览与筛选面板仍优先处理 Esc；图库依次关闭菜单、取消手势、取消行内改名、清空选择。
* **行内改名与批量标签**：单选后稍停，再用鼠标点标题或总览标题标签，380 ms 内未双击或中断则进入改名。会话复用别名编辑与 `aliasRevision`；图片只改用户标题，不改原文件名。没有用户标题时预填当前展示标题并选中，原样提交不创建自定义标题。保存后按滚动锚点及仍存在的展示项身份恢复位置、选择与焦点；失焦保存时尊重新点击的选择。添加标签保留已有标签，逐图按 §4.1.5 的修订号检查后提交并汇总结果；冲突不覆盖。图库与查看器共用保存后刷新逻辑，有新记录时同步队列标题。已保存但刷新失败须与写入失败区分。

#### 宿主、图库与交付

* 单文件：`npm run build:app` 从 `app/app.mjs`、`app/style.css` 及 HTML 模板生成 `assets/app.html`。仅一个内联脚本和一个内联样式，SVG 图标内联，无外部 URL、CDN、远程字体、CSS `@import`、source map、`localStorage` 或 `IndexedDB`。保留 CSP、来源和内联检查。主题从初始 hostContext 及 `onhostcontextchanged` 更新，仅接收宿主配色和 `--font-sans`，缺省使用明暗回退。
* **自有代码压缩**：构建时把静态 `t("…")`、`msg("…")`、间接引用的 `key("…")`、错误回退文案和错误码映射编译为双语表的整数索引；源码仍使用可读中文。保留动态字符串查表、`msg` 延迟求值、`WeakMap` 绑定刷新与占位符替换，不翻译用户标题、路径或笔记。只移除 HTML 外壳和健康页静态模板中安全的标签间缩进，保留文字间距及 SVG 属性。CSS 仅缩短内部自定义属性名，排除 `--color-*`、`--font-*` 和 JS 读写的属性（如 `--room`），校验 `var()` 引用。
* **构建时裁剪**：esbuild 插件仅在打包浏览器 App 时转换锁定的依赖源码，不改写磁盘上的 `node_modules/`、依赖版本或服务端协议。核对 ext-apps 实际导出的 `LATEST_PROTOCOL_VERSION` 为 `2026-01-26`，仅移除 117 处纯字符串字面量 `.describe()`。将 MCP client 未使用的 `buildSchemas2026`（`2026-07-28`）及 Zod v4 两个模块中的 JSON Schema 转换器替换为调用时抛错的桩，保留运行时校验、Standard Schema 校验和 `aggregateChecks`。协议、导出、函数结构或转换命中数不符时构建失败。压缩时去除 `debugger` 和无用的 `console.debug/log/warn` 调用，保留错误日志。
* **体积预算**：按最终 HTML 的 UTF-8 字节数计，`npm test` 发布回归上限为 **≤ 436 KiB（446,464 B）**，并要求 `Other vendor: 0 B`。通用构建门槛不变：从 480 KiB（491,520 B）起警告，超过 512 KiB（524,288 B）失败。`npm run build:app -- --check` 只在内存中构建，要求逐字节相同且严格 `< 480 KiB`，不改写产物或另存分析文件。
* **字节归因**：从 esbuild `metafile.outputs[*].inputs[*].bytesInOutput` 汇总 App JS、Shared JS、MCP Apps SDK、Zod、Other vendor、App CSS；加上打包器开销（输出减输入贡献）、HTML 外壳（除占位符）与内联转换差额，合计必须等于最终文件长度。另列 JS 前 5 与 CSS 前 3 个输入，按贡献字节降序、同值按仓库相对路径升序，统一用 `/`，不含时间戳或绝对路径。Ubuntu Node 22 的 CI 步骤复用同一次检查输出生成摘要。
* **验证范围**：`npm test` 按文件名排序枚举 `test/*.test.mjs`，清除继承的 `AGY_IRIS_*` 后交给当前 Node 的 `--test`。CI 缺少历史升级所需的 Git 提交对象必须失败；仅本地非 Git 源码导出允许降级。离线 Edge 测试需另行运行 `test/browser/delete-governance.mjs`、`test/browser/edge-gallery.mjs`、`test/browser/edge-pointer.mjs` 和 `test/browser/edge-ux-check.mjs`，通过模拟宿主检查实际交付的 `assets/app.html`。其中图库脚本须在无 HTTP 请求、无浏览器存储的条件下验证历史原位切换、按图合并与整图再次加入，辅栏清空本对话、健康页清空全部的请求、回执及日志，模型视角提示与选区定位，引导、显示设置的键盘焦点及英文日志表格宽度。
* 热升级：每次非过期的成功 open 在同会话提前返回之前比较 server version 与编译时 IRIS_APP_VERSION；缺失、非字符串或不相等均展示可关闭的双语重启提示，按版本对在内存记住关闭状态。通信失败不视为版本不匹配。仅在 `capabilities.settings === true` 时显示 ⚙ 并调用设置工具。旧服务缺少引导字段时不自动弹窗；拒绝 `includeHistory` 时不影响待发送队列。
* 语言：`app.connect()` 后先按宿主 locale 选择语言，随后加载偏好。仅 auto 跟随宿主切换，`/^zh/i` 为 zh，其余为 en。根元素 lang 同步为 zh-CN 或 en。静态控件、动态信息、无障碍标签及结构化错误码均在客户端本地化。目录生成名用 `nameKey`（library/unlinked/untitled/dated）及可选 `nameMs` 表示，大小或未分配项目用 `groupKey` 标记；保留稳定的回退文字与固定的 zh-CN 数字自然排序，界面语言不改变快照身份。保留中文默认文件名识别规则。真实项目名、用户或 AI 标题、文件名及笔记不翻译。
* 独立设置页提供资料库目录、语言、悬停延迟、全页和辅栏各自的网格尺寸、时间精度及只读缓存上限。显示选项即时生效，保存失败恢复已保存的值。预览和保存前均检查非空草稿、上传、待发送或清空操作及未决回执。切库成功（reloadRequired）或另一界面在 open 或受保护操作发现代数改变时，即使会话相同也重新绑定：取消旧请求、关闭悬停，先将 active 置空再关闭详情，丢弃图库快照、导航栈、滚动恢复、健康页状态、队列票据和消费查询结果；不把旧草稿挂到新库。只改界面偏好不重置草稿。改延迟即调用 dismissPreview；0 禁用且不启动定时器。
* 仅当 `app.connect()` 后有 `getHostCapabilities().updateModelContext`，启用辅栏。单独声明 message 不启用聊天控件。两种入口均只有「文件夹」「总览」两个标签页，默认「文件夹」。全页从根「资料库」开始；辅栏从虚拟叶节点 `CURRENT = {kind:"current",name:"当前对话"}` 开始。浏览节点 `browseNode` 与宿主发送目标 `hostConversationId` 分离，进入任意历史目录不切换队列、不改水印。
* 按 `node.kind`（root/current/issued）判别浏览节点，不依赖对象引用。CURRENT 请求 `scope:"conversation",view:"images"`，不下发虚拟 nodeId，忽略响应中的根面包屑。路径固定为「资料库 › 当前对话」，上一级始终为资料库，不推断项目。有效会话无图显示「当前对话还没有图片 · 拖入图片或粘贴截图即可添加」；无会话显示「尚未关联对话 · 可返回资料库浏览历史图片」，提供显式入口，不自动展开全库。经项目 P 进入对话 C 即使标有 `current:true`，仍保留签发节点 P ∩ C，上一级为 P。
* 两个入口均在启动、宿主上下文通知、工具结果通知、恢复可见与聚焦时通过 `iris_app_open` 复核身份。连续通知立即发起核查，不等上一轮返回。按请求序号决定当前身份，另记触发最近一次重绑的请求序号，不能用 `hostEpoch` 丢弃迟到的切换证据。若 B 的序号尚未被更晚的重绑覆盖，即使更新的 A 先返回，迟到的 B 仍须作废浏览状态和发送票据，且不得将目标改回 B。续用快照及发送前等待在途核查完成；身份一直为空不重载。
* 真实切换宿主会话时取消旧请求、作废两页快照、两栈、详情返回目标和待执行的滚动，辅栏回到新 CURRENT，全页回到 root。标签页和目录间不重建 PillSet、缩略图调度器、Viewer、HoverPreview。
* 仅图库态使用 `body.fixed[data-page=gallery]` 锁定结果视口。顶栏、辅栏投递区、工具栏和面包屑不随结果滚动；`#gallery-scroll` 包含归属提示、跨项目对话入口、卡片、空态及分页。视口低于 540px 或可用高度不足 150px 时恢复整页自然滚动；用 ResizeObserver 测量，空间不足后须恢复至 174px 才重新锁定。窄屏详情沿文档滚动，宽屏画布和右侧信息分开；展开队列在自己的 dialog 内滚动。
* 文件夹搜索框下方的 `#trail` 采用 Win11 风格：透明无边框的后退、前进、上一级线性图标，悬停显示浅色圆角底；仅有效会话的辅栏显示回当前对话的小屋。浅灰圆角地址栏按「›」分隔可点击路径。Alt+←、Alt+→、Alt+↑ 分别对应后退、前进、上一级；/ 聚焦搜索。目录内可保留关键词切换到全库。「总览」隐藏整个 `#trail` 但保留 DOM 供 ResizeObserver 持续观察。
* 文件夹独立维护当前快照、布局和双向历史栈，各栈最多 50 份。进入子节点、上一级、点路径或回当前对话时，当前快照入后退栈并清空前进栈；后退与前进时从对应栈弹出并将当前快照压入另一栈。点击当前节点无操作；切标签页、翻页、排序、切布局均不写历史、不清空前进栈。
* **详情跳转**：复核宿主后，仅辅栏的目标会话与非空宿主会话 ID 完全相等时进入 CURRENT；其他会话、全页及未关联入口都用服务端签发节点。复核过程中若查看器已关闭、请求中止、页面或宿主已切换，则放弃跳转。跳转只改变浏览位置，不切换发送目标，不改队列或草稿，不调用 `updateModelContext`。
* **跳转与历史**：以离开图库时保存的位置回填原快照，原目录或 `{returnTab:"overview",overview,priorFolder}` 入后退栈并清空前进栈。后退可直接回到总览；编辑元数据和删除记录同样使这类快照中的旧结果失效。已在同一干净目录时不重复入栈，有筛选、搜索或已翻页则保留为独立返回点。图库恢复可见前用原布局准备无筛选、无搜索的目标首页，不把旧滚动位置套到目标上。按服务端面包屑补齐项目上级。`nodeMissing:true` 时逐级回到可用上级并提示；新跳转所用标识未知或已淘汰时提示并仅回退根目录一次，不将其他 `-32602` 一概当成节点失效。
* 每份目录快照含浏览节点、路径、已提交词、草稿、深搜开关与停止状态、筛选、排序字段与方向、布局、分页栈与 snapshotId、备用搜索范围及滚动位置。总览独立保存分组、日期字段、方向、已提交词、草稿、深搜与停止状态、筛选、分页和位置。切回不提交深搜草稿或继续已停止的检查。快照不保存 DOM 或 Blob URL。
* 手动停止递增图库修订号，早于停止操作发起的顶部刷新预检即使迟到也不能重开扫描。上传完成只刷新未停止的活动范围；若备用范围已停止，保留其进度、快照和未消费的偏移。
* 历史、搜索范围、未完成请求、详情返回统一保存 `{scrollTop,anchorId,anchorOffset,anchorHeight}`。卡片变矮时限制负偏移，保留至少 16px 可见；同高时保留原偏移；完成渲染、移除占位并可见后，在下一动画帧校验导航代数，按首个可见项的相对位置恢复，缺失则回退像素值。恢复焦点不滚动；翻页回顶。IntersectionObserver 使用默认视口根，兼容两种滚动模式。
* `#scope`（文件夹 / 总览）始终在 `#gallery` 内，不进入顶栏。工具栏 ≥930px 标准单行；640–929px 紧凑单行，压缩排序控件、隐藏装饰图标，英文双下拉框下搜索输入仍留约 100px，深搜提交提示需要空间时允许排序组换行。620–639px 首行放范围和搜索、次行放筛选和排序。<620px 范围单独一行，排序、方向及网格/列表收进 ⇅。筛选与「同时搜索详细笔记」用不占布局高度、可内部滚动的浮层承载。点外部或 Esc 收起并恢复按钮焦点。仅筛选项或深搜激活时显示 6px 圆点，辅助标签说明数量及深搜状态。
* 「总览」只查全库图片，不混搜文件夹。可切换按日期、按项目、按大小、不分组；日期可选入库时间或修改时间，并切换排序方向。筛选仅核验精度、标签、同时搜索详细笔记。固定 `data-layout="album"`，不显示列表切换。瓷砖为 1:1、圆角 5–6px、图片 cover，无文字底栏。辅栏宽 88–96px、间距 4px；全页宽 110–128px、间距 6px。
* 总览瓷砖用描边指示选中；辅栏左上角横排队列按钮与选区数（`left: 25px; top: 5px`），与右上角操作区分开；底部留给选中后的临时标题浮条。右上按钮各 24×24px，图标 14px，间隔 2px；无选区数且仅两键时横排，出现三键（启用快捷删除）或存在选区数时在右侧纵排为 24×76px，GIF 用居中播放图标，即使 88px 方块也互不遮挡。不可预览时保留紧凑格式占位，GIF 不自动加载，不设原生 title。
* 卡片与滚动锚点用分组键及完整 SHA 的无歧义复合身份，项目 B 的同图返回时不误定位到项目 A。队列只按完整 SHA 及整图/区域键去重，同图所有出现位置共用整图队列序号和选区数，不共用图库选择。缩略图按完整 SHA 及 tier 共享请求与缓存，最后一个订阅者离屏才释放。
* 元数据输入防抖 240ms，中文组词期间不触发。无有效关键词时禁用深搜。开启后区分草稿和已提交词，改词须按 Enter 或点击右侧「按 Enter 搜索」按钮提交；排序和筛选不提交草稿。检查中显示 28px 进度行、已检查数和停止按钮；停止保留已确认进度与继续入口，完成后收起。条件变化立即废弃旧请求并禁用翻页。混搜归属异常数取两路有效计数最大值。
* 无常驻发送提示或结果总标题。底部分页条仅当 `hasPrevious || nextOffset !== null` 显示，普通分页标注当前区间和总量，深搜未完成标注累计命中数与「继续检查」。不从满页推测下一页。
* **静态网格（Grid）**：同一入口的文件夹和图片共用 S/M/L 固定列宽，全页为 168/200/248px，辅栏为 156/184/220px，默认均为 M。间距 12px，按容器宽度自动填列并居中（`justify-content: center`），不足一列时收至 100%。不影响列表或总览。切换布局只改变 `data-layout`，共用卡片 DOM 和缩略图，不因切换重建 Blob URL，按滚动锚点恢复位置。仅文件夹采用双层折耳与 16:10 内嵌拼贴。
* **图片四角**：网格 4:3 封面左上横排辅栏队列按钮和选区数（如「2区」/「2R」），右上为 30×30px 操作按钮（辅栏 S 档为 24×24px），左下为「✓ 1:1」或「概览」，右下为原图宽×高。`noteStatus:"none"` 不显示徽标、不占元数据行，卡片无障碍名称也不追加「无记录」；筛选项和详情规格保留。GIF 仅显式加载，按钮相对封面居中。封面衬底混入 8% 前景色，并加 1px、16% 前景色内描边，以区分白底截图；不加图片滤镜，不改变缩放方式或 EXIF 校正。
* **图片信息**：标题与独立格式标签横排，未选中时长标题省略；网格和列表选中后在原位展开，长串允许断行。格式取原件头部核验的 `format`（`jpeg` 显示 JPG，其他大写），不从扩展名推断。统计栏左侧为本地时间（同年 `MM/DD HH:mm:ss`，跨年加 `YYYY/` 前缀，关闭秒数后为 `MM/DD HH:mm` 或 `YYYY/MM/DD HH:mm`，缺失或无效为「—」）；入库、文件修改、对话最近记录排序用相应时间，按大小排序用 `formatBytes(item.bytes)`，其余用最近更新时间。右侧仅在 `seenCount` 为正安全整数时显示「引用 n 次」/「Used n×」。两端不加前缀或间隔点。命中正文时另保留 `tile-hit` 片段。
* 列表按结果容器宽度排列列项，行距 0、含分隔线的文件夹行 52px、图片行基准 46px（展开标题时允许增高）。会话列用后端 conversationId，窄列省略，不用 nodeId 替代。图片行沿用标题旁的格式标签，不在尺寸前重复标注格式；结果宽度不足 520px 时优先展示命中片段而非尺寸。窄列表（List，结果宽度 `<320px`）用 32px 缩略图和两列布局，隐藏尺寸、核验徽标及首个以外的快捷按钮；260px 视口也须为标题保留可见宽度。
* 仅在 `hover:hover` 设备上默认隐藏网格和相册的快捷按钮，进入卡片或焦点落入时立即显示；无悬停能力时按钮常驻，可直接点按。列表操作列常驻。图片和队列共用 `app/hover-preview.mjs`，只在主按钮计时，距本轮起点超过 3 CSS px 按所选延迟重新计时（默认 400 ms），到期以 elementFromPoint 复核；键盘只响应 focus-visible，触控不自动预览。复用已解码图片，以 imageMatrix 校正方向，绘制最大 320×240 Canvas，队列不重复旋转或裁剪。不发新请求或新建 Blob URL。标题最多显示两行。浮层高度不超过 `100dvh - 12px`，图片区可收缩，优先保留底部尺寸、大小或选区坐标。
* 预览使用固定定位，不接收指针事件；展开队列时挂到 dialog 内。离开、按下、取消、滚动、滚轮、失焦、隐藏、调整窗口、导航、切换布局或打开模态时撤销，离屏只撤销对应实例。Esc 优先关闭已显示的预览，不连带关闭底层。预览不延迟单击。
* 文件夹双击进入，只参与图库选择，不加入队列。1/2/3/4 张分别满铺、左右、左大右二、2×2；只请求 thumb，不触发原件或动画回退。可见主封面优先，同 SHA 同层级共享请求。按可见订阅者动态重算优先级，纯补图最多占两个槽，降级超额的请求中止后重排。
* 图片快捷操作为「查看详情」（仅辅栏）、「打开原图位置」及「快捷删除」（仅 `delete:1`，见 §4.3）；文件夹没有删除操作。复制路径只在详情中提供。
* **工具请求并发调度**：同一视图所有工具请求共用 4 个并发槽。生产图库缩略图同时最多 3 项，不能占满全部槽位。桥接层维护两个可取消的 FIFO，`open` 身份核查优先，其他请求按普通队列派发；全满时等首个空槽，不抢占在途请求、不合并、不防抖、不额外串行化。正常完成立即补位；在途请求取消后用 `queueMicrotask(pump)` 补位，让 SDK 先发取消通知。
* 宿主上下文变化、窗口聚焦、恢复可见和工具结果通知共用外部身份核查计数 `pendingHostChecks`。任一外部通知的 `open` 因四槽已满而排队，且完成前又收到任一外部通知，即使两次都读到 A 也不能证明期间未切换。此类采样缺口或外部核查失败均保守作废旧代浏览状态与发送票据。加图、移除和清空先保留点击时的票据，等待在途核查结束并复核票据后才改动草稿。单次同 ID 通知成功不重置图库；发送前自检等内部请求仍参与身份确认，但不算新的外部通知。
* 作废旧代不等于确认宿主。外部核查失败且未被更新的成功样本覆盖时，置 `hostUnconfirmed`，解绑但保留原会话草稿，禁止加图、移除、清空及新建或续用快照。后续浏览可发起一次身份复核；重叠读取共享在途复核，失败不循环重试。仅覆盖失败序号的最新有效 `open` 可恢复绑定，即使返回的是原 ID。显式 `conversationId:null` 表示确认无会话，缺少身份字段不算确认成功。
* `list(snapshotId)` 在桥接层实际派发前再次受身份核查约束。所有排队和在途的 `open` 均须先应用核查结果；切换会话时旧续页随浏览状态取消，同一会话可按原游标继续，最近一次核查失败时不派发旧续页。
* IntersectionObserver 仅派发可见卡片；页面隐藏、打开查看器或切页时取消防抖，并传 AbortSignal 到 SDK 取消列表和缩略图。恢复可见后，仅对未完成的查询从最后确认的游标续查。服务端按会话内精确 requestId 处理 `notifications/cancelled`，撤销旧列表、笔记扫描、未启动的图片读取和冷解码；共享任务仅在最后一位订阅者取消时撤回，已启动的解码不强杀，丢弃迟到结果。卡片 Blob URL 缓存上限 64 MiB，离屏、淘汰和销毁主动 revoke。查看器与局部弹窗独立持有 URL，关闭时释放。
* 列表和详情提供 `pixelOpsSupported`、`browserPreviewEligible`（保留 `nativePreviewEligible`）。旧 v1 列表缺少判据时前者可为 null，交给工作线程补探测。若 IMAGE_UNSUPPORTED 回传已核验的交错 PNG 格式和回退资格，卡片自动改读 original 一次。常规图片取 thumb / preview；符合浏览器回退预算的原件按分片校验 offset、总长、身份和 MIME 后组装 Blob。GIF 卡片须显式点击加载动画。无法预览仍可复制原图路径及定位文件。
* 辅栏「打开原图」仅使用 detail 返回的 blobUri，经 [Antigravity 文件视图扩展](https://antigravity.google/docs/mcp-apps/) 调用 `app.request`，参数为 `{tabType:"fileView",uri:blobUri}`。使用轻量 Standard Schema 校验响应；不支持时处理 -32601，提示改用系统文件管理器。全页不显示该入口。
* 全页首次进入「健康与日志」才请求 summary 和最近 100 条日志；summary 与 logs 强制 `adopt:false` 保持严格零写入，summary 单次遍历同步回报 `cropsBytes` 与 `cropSlots`（`used/limit/protected/graceMs`，按受管普通 PNG 文件及 `< 5000 ms` 保护窗统计）。操作日志严格白名单新增 4 个零隐私可选字段：`ref`（可信 8 位小写十六进制摘要）、`source`（`mcp|cli|app|prewarm`）、`cached`（布尔，直读原件省略）、`strategy`（`single|fold|pages|crop|sheet`）；事件及结果筛选作用于已加载页，续取沿用服务端游标。App 手动 `iris_app_health({mode:"verify"})` 改为严格零写入的一致性审计（保留进程内互斥与审计前后物理库身份/epoch/索引/锁状态复核，漂移或并发变更返回 `VAULT_CHANGED`/`VERIFY_BUSY`，不创建配置锁、校验租约或 `.vault.lock`；CLI `verify` 同样不创建锁）；关闭再打开不重启校验，成功、警告与失败分开显示。

### 4.3 画布、观察与选区

**模型视角**：在详情查看器中首次打开「模型视角」时才调用 `iris_app_image({sha256,tier:"model"})`。同一详情内再次切换复用已取得的结果。路由摘要显示 `modelView.strategy`、输出尺寸、精度上限，概览另标出缓存命中或按需渲染。查看本身不计消费，不产生切片证据。

| `modelView.strategy` | 图像返回与画布行为 |
| --- | --- |
| `direct` | 原图直读。沿用原图画布，可在模型视角下直接框选。 |
| `single` | 返回单图概览 PNG，按 PNG 自身尺寸平移和缩放。 |
| `fold` | 返回折叠概览 PNG，摘要标明段数 `strips`。 |
| `unsupported` | 不支持像素处理，保留原有浏览器预览或路径与元数据提示，不开放像素裁切。 |

* `direct` 和 `unsupported` 仅返回元数据（`offset:0,totalBytes:0,bytes:0,nextOffset:0,eof:true,base64:""`），不重复传图。`single` 和 `fold` 复用概览规划与编码；仅只读复用校验通过的缓存，未命中由 Worker 在内存中渲染，App 接收总量上限 20 MiB。该层对 `crops/` **零写入**，不修复缓存、不刷新保护时间，不返回缓存路径。
* 概览中的标尺或折叠分段已经是 PNG 像素，不再套用原图 EXIF 与坐标变换。显示概览期间隐藏原图标记和框线，禁用框选、方向切换和「1:1 局部」，Shift 拖动也只平移。退出时恢复原图画布变换、操作模式与标记显示，仍按原图坐标使用选区。
* 可折叠的等宽文本区显示标签和 §4.4 的独立项正文，随当前选区或选中的局部观察实时更新；无局部目标时使用整图正文。已入队选区的标签复用当前草稿中的区域编号，未入队不显示编号。切换观察无需重新渲染概览。「复制文本」只复制正文，不含标签；剪贴板拒绝时提供手动复制，不自动加入队列。
* 进入模型视角时，若窗口高度 ≤560px 或画布高度 <160px，默认收起提示。`pre` 最大高度 `calc(5.6em + 15px)`，为水平滚动条预留空间；展开或更新提示时重置横纵滚动位置。原图画布重新布局后，若框选区域完全移出视野，平移使其重新可见。没有可用预览时隐藏观察框。

**原图与记录操作**

* **会话控件**：「投递会话」和「核验会话」共用规则。有 ID 与节点时以别名或 ID 为文件夹按钮，旁边独立复制准确 ID；旧服务未给节点时只显示准确 ID 并保留复制。没有 ID 时，仅凭 `unlinkedNodeId` 提供「未关联对话」入口，无来源行也须提供入口；否则显示不可点击的「未绑定」。观察的跳转、复制按钮均在观察选择按钮之外，不触发选中。
* **观察分页**：仅接受同一查看器详情、请求未中止、`obsOffset` 符合请求且 `nextObsOffset` 为空或严格递增的响应。切图或刷新后丢弃迟到结果。权威 `noteRev` 或 `aliasRevision` 改变时，即使条数相同也须从偏移 0 重建来源与观察控件，保留缩放、选区和已解码位图。
* **图片锚点**：始终显示 64 位 SHA-256。「复制短 ID」取 `shortId = sha256.slice(0, 12)`，不保证全库唯一；「复制 ref=」取字面量 `ref=` 加完整 SHA-256，不是 §4.0 的变长前缀。路径、会话 ID、短 ID 和完整锚点各自有本地化复制提示，剪贴板拒绝时提供可手动复制的文本。
* 单矩形 preview 不折叠、不带标尺。图片强制 `image-orientation:none`，`app/coords.mjs` 在未旋转矩阵上先做有理数面积采样映射，再执行 EXIF 1–8 旋转/镜像、缩放和平移；原始矩阵模式仅将方向切为 1。指针和观察框统一使用画布局部 CSS 像素，不叠加设备像素比。
* 对原长 N、采样比 p/q，输出长 M=ceil(Np/q)。末块以前按 p/q 映射；将最后的 [(M−1)q/p, N] 映射到 [M−1, M]，不能对整轴简单使用 M/N。逆映射先撤销平移、缩放、EXIF 和采样，裁至原件，再对起点 floor、终点 ceil，得到原图 0-based 半开区间，拒绝空交集。
* 已核验为绿框，概览为蓝框。悬停或点击框与记录双向联动；来源投递和对话核验分列，仅启用治理时允许人工编辑指定元数据。辅栏与全页默认 pan，滚轮缩放、中键平移、Shift 临时框选。框选本身不投递，辅栏仅对支持像素处理的图片提供「加入选区」。100% 为原图坐标单位与 CSS 像素等大，缩放预览不会恢复细节。「1:1 局部」从原件重新取 region，优先选区、所选观察，最后为可见区域。超过单块限制时取中心最多 1800×1800，原始矩阵显示，不改变待发送选区。
* **分级删除**：网格、列表、总览的「快捷删除」和详情的「删除记录」共用每次挂载唯一的确认对话框。仅在完整、匹配目标的只读预览到达后开放确认；展示尺寸、字节、原文件名、项目、对话 ID 与别名、来源数和观察数，明确永久删除的是全库共用记录，不是单个对话关联。`confirmShortId` 只作核对展示。各步默认聚焦「取消」；取消后焦点回到仍有效的入口。
* **普通记录**核对后可点「永久删除」。以下任一条件触发**二次确认**：`observationCount > 0`、`noteStatus !== "none"`（含旧服务漏传）、至少两个对话、至少两个项目或非空白自定义标题。首步另展示双标题，点「继续删除」后显示标题及项目、对话、观察数摘要，可返回上一步，须另点「确认永久删除」。AI 标题本身不触发升级；双击「继续删除」不提交。
* 同次预览至多提交一次；令牌无效、过期、提交遇忙或记录冲突后须重新预览，不自动重试。入口失效或能力撤销时关闭预览；已派发确认的提交回执仍对原挂载生效，不得作用于新库。提交后的队列与跨面板处理见 §4.5。
* **批量删除**：按画面顺序以完整 SHA 去重，保留选中时的 `recordId`。先逐条预览，跳过不完整或返回的 `recordId` 与所选记录不符的目标。用户确认后串行提交各自的一次性令牌，汇总已删除、失败、跳过和待恢复数，不视为全有或全无的事务。逐条按 `deleteCommitted:true` 移除待发送项并同步队列，不重放；部分失败不会撤销已提交的删除。
* **批次代数复核**：以开始时的 `deleteGen` 为基准，对照宿主采样和确认回执，仅按已提交数解释增长，不按尝试次数推算；采样与确认并发时可暂计一条在途请求，回执到达后再核实。检测到外部跳代时，预览阶段取消批次，提交阶段停止派发余项；批次结束后如有提交或观察到外部删除，刷新图库。恢复要求或锁释放失败也会停止派发。

### 4.4 投递和待发送图片

* **本对话已发**：有历史且队列为空时，按钮始终位于 44px 上传条旁，点击原位展开或收起（▾ / ▴），同步 `aria-expanded`，不显示「待发送 (0)」。在投递区按 Esc 收起并聚焦按钮。仅在队列非空且有历史时显示「待发送」与「本对话已发」切换标签。刷新时按 SHA 和操作恢复历史卡片焦点；焦点目标消失时回到可用的历史按钮、已发标签或上传入口。
* **清空本对话**：展开历史时显示「按对话保存在本地资料库，跨重启保留」。仅在有宿主会话、历史非空并协商 `historyClear: 1` 时提供「清空本对话」。点击调用 `manage({action:"clearHistory",scope:"current"})`（App 补充 `vaultEpoch`），收到有效成功回执或确认写入已提交后立即清空并收起历史，丢弃迟到的历史查询。即使并发刷新已清空列表，仍须收起并通知选择状态更新；不提交新的模型上下文。
* **历史卡片**：对 §4.5 返回的记录按完整 SHA 分组，以每组最新记录的时间和元数据倒序展示。原图框按 `x,y,w,h` 去重。没有选区时只显示图数；有选区时显示图数与选区总数，如「本对话已发 (1图·2选区)」，卡片显示「2选区」。仅有单个选区且无整图记录时，点击缩略图定位该框；其他情况打开整图。「↺ 再次加入」始终以 `region:null` 加入整图，遵循去重与容量检查。仅切换视图不重新挂载，也不更改发送目标。
* **整图按钮**：仅辅栏图片卡片有独立的 `.tile-queue` 按钮，与 `.tile-open` 同级，不占 `.tile-actions` 的三个位置。不可挂载时隐藏或禁用。支持悬停时，网格与总览中未排队的「＋」仅在卡片悬停或焦点进入时显示，隐藏时不拦截指针；触摸设备及列表常显。已加入时常显发送序号 1–8，`aria-pressed` 反映整图排队状态。单击只切换该整图，不改变选区；按钮使用 `touch-action:none` 允许触屏从按钮起拖。
* **批量与拖动**：空格或批量队列命令在所有目标整图均已排队时移出这些整图，否则只补缺项；拖图入队不反选。容量不足时汇总实际结果，原有选区仍计入 8 项上限。拖动队列项改变发送顺序，保留实例身份与区域编号。内部拖动不作为外部文件上传处理。
* 辅栏接受本地多选、拖入或面板内 Ctrl+V 粘贴。文件按投递顺序串行提交；超过 100 MiB 提示按本地路径归档。可用 WebCrypto 时计算整件 expectedSha256，受限环境仍逐片计算 SHA-256，整件由服务端核验。提交前可取消；`ingest_commit` 一旦派发，所有非终态传输异常均保留原提交参数进入回执核对并阻止切库，绝不自动取消；提交后的挂载重试不调用上传接口。
* 辅栏有图库卡片或已发历史、队列为空、历史收起且无上传或提示时，`#capture` 收为 44px 单行。内部拖图只高亮，首批放下入队后才展开，拖动中不改变图库位置。空队列展开历史时，卡片在上传条下方展示，上传条仍为 44px。图库与历史均为空或已有排队项时，完整上传区基准高度 216px（视口高度 <600px 时为 194px）。非空队列的托盘至少占其中 160px，切换已发历史时总高度保持稳定。外部文件放下后才上传，任务进度另占空间。窄栏切回旧对话时，待重新添加的队列标题与状态单行省略，舞台高度保持不变。详情打开时收起工作区并暂停文档级粘贴与拖放上传，返回图库后恢复。
* `PillSet` 是唯一的待发送队列状态，与图库选择独立，按宿主会话隔离，纯内存保存。完整 SHA + `full` 或 `roi:x,y,w,h` 去重，最多 8 项。按 instanceId 增量更新 DOM，移除后发送序号重排，选区编号不变。重复上传和重复加入选区不取消选择。标签由统一格式化入口生成，优先采用用户标题、AI 标题、有语义文件名，通用占位文件名（如 `image.png`、`pasted.png`、系统截图）按「剪贴板 / 截图 + 本地时间 · 整图或选区宽×高」显示，无名称时回退 12 位 SHA；过滤控制字符并限制为 **60 个 Unicode 码点**，整图以「🖼 」开头，区域以「▣ 」开头并追加「 · 区域N」。标签通过 `{type:"text",text,_meta:{"com.google.antigravity/ui":{label}}}` 发送，不进入模型正文。预热瞬态状态（预热中/就绪/冷回退/直读）归属 `capture.mjs` 内存映射，不进入 `PillSet` 草稿，卡片左下角原地刷新并在冷回退时提供独立「重试预热」。
* 胶片带单行横向滚动，宽栏 136×96、窄栏 120×90，新项滚入视野，不接管纵向滚轮。停稳预览与图库复用同一控制器，见 §4.2。「展开全部」采用 4 列或 2 列浮层，点击外部或 Esc 收起。点击缩略图直接进详情，选区自动居中高亮。
* 两处队列同步显示预热状态。冷回退时隐藏状态徽标，左下角原位显示「冷回退 ↻」/「Cold ↻」，按钮与打开详情的按钮同级，标题与无障碍名称为「重试预热」/「Retry prewarm」。重试按钮高 24px，离左、下边缘各 6px，不遮挡中心或右下角区域号。仅未暂停时可由当前 `instanceId` 的冷回退按钮触发单项或整组重试；禁用或隐藏前将按钮焦点移回缩略图。不重发输入框上下文。
* 每个实例独立持有、释放小型 Blob URL，不引用图库 URL。优先取已有位图或预算内的本地 File，其次按原预览资格取 thumb 或 original。选区按 §4.3 在预览位图上用 Canvas 裁切，输出最多 272×192；任一轴不足 24 个采样像素则展示整图及定位框。定位框按映射后的两端向外取整，贴边时也必须包含整个选区。不调用模型裁切工具，不提升核验精度。
* 上传在排队时保存 conversationId 和 generation；切换对话、清空或手动移除最后一项都会使旧代失效。仅当排队会话、服务端返回的 beginConversationId、发送前重新确认的宿主会话三者非空且相同、commit 明确 attachAllowed 且代数未变时才自动挂载。清空或切换不撤销 CAS 入库。
* 上下文按快照通过跨切库重载的会话级队列串行调用 `updateModelContext({content})`，新代发送必须等待旧代在途提交结算并复核身份，每次变更递增 revision，实际发送前跳过已被取代的快照。清空发送空数组，切回旧对话不自动重挂。
* 仅 `detail.pixelOpsSupported === true` 才能框选、读取 1:1 局部或挂载区域。浏览器回退图片仅可挂载整图。逆变换直接取两个原始端点的最小和最大值，先裁剪再取整，不通过宽高重建终点。
* **分组规则**：`src/pack-grouping.mjs` 的 `planQueuePacking` 仅考虑 `pixelOpsSupported:true` 的项。整图按 SHA 去重，选区按 SHA 与整数框去重，各取首次出现。整图与同一 SHA 的选区可分别入组。
  * **整图**：按 2000×2000 上限、20 px 标题和 4 px 最小间距计算保序分行和分页，每页至少两张。能这样排下全部候选图时只建一组；否则从有序子序列中选互不重叠的组，优先最少总页数（含独立项），再选更少组、更多覆盖和更早的队列位置。推荐的每个组都无需独立页。
  * **选区**：同图至少两个不同框，按 1800 px 边长和 60 px 重叠自动分片后总计不超过 32 片，才合为一组。超限时保持独立。
* **发送格式**：`formatModelContext` 按实际发送顺序为每项保留一个 text 块和原标签。组首按组内顺序建议一次 `iris_sheet refs=[…] grid="pack"` 或 `iris_crop ref=… boxes=[…]`，明确略过已移除项。`Packed sheet group` 与 `Packed crop group` 分别从 1 编号，每个成员都带组内位置、自己的 `ref=` 和原图尺寸或 `box=`，即使首项不在也可识别。`makePill()` 和冻结的 `PillSet.snapshot()` 不携带分组状态。
* 独立整图与独立选区的精确正文如下。**携带图片发送后若宿主弹出草稿恢复提示属正常现象，消息已送达。**

```text
[agy-iris] Original image ${w}×${h}.
ref=${sha256}
Use iris_inspect; use layout:"pages" for full reading.
```

```text
[agy-iris] Original 0-based unrotated pixels.
ref=${sha256}
iris_crop boxes=[{"x":${x},"y":${y},"w":${w},"h":${h}}]
```

### 4.5 已发历史、消费水印与静默整理

* **已发历史**：记录计入消费的模型工具成功交付，不是上传列表、输入框 ACK 或宿主聊天记录。服务进程先记消费水印，再尽力将已发指针写入本地库，重启后仍可查看。每次交付按物理库合并写入，等待本进程解锁后尝试获取库锁（超时 50 ms），锁内重验待删除状态、`deleteGen`、原件身份与清空代数。写入失败不撤销已交付结果或消费水印，未落盘记录只能在当前进程内暂存。
* **清空与在途交付**：模型调用记录当时的有效清空代数，即 `max(clearAllEpoch, 本对话 clearEpoch)`。清空本对话更新其单独标记，清空全部则更新全局代数并移除单独标记。旧代交付不再追加历史，当前进程还用清空时的启动序号隐藏旧记录；迟到的成功交付仍可计入队列消费。磁盘历史不恢复消费水印、待发草稿或切片凭据。
* **历史查询**：`iris_app_consumption({items:[],includeHistory:true})` 按物理库和宿主会话只读查询。以有效磁盘映射为准，仅合并尚未落盘、原件身份仍有效且未被清空代数排除的内存记录；不从内存恢复已落盘后被清空或淘汰的项。文件内容损坏时回退到当前进程内的有效历史，不覆盖损坏文件。按完整 SHA 和区域键保留最新一项，按 `consumedAt` 降序最多取 64 项，再由前端按图合并。
* 有效会话无记录时返回 `history:[]`；未启用或会话无效时省略该字段。每行含 `sha256,region,consumedAt`（毫秒时间戳）及当前索引中的展示信息，包括标题、至多三个原名、尺寸、格式和预览资格，不返回原件路径。跳过索引缺失的图片；与 `checkRecords:true` 并用时共享只读索引快照及删除代数复核。展开、消费整理后及主动刷新时可重查历史，切换会话或删除时丢弃失效结果。
* 每次启动生成 UUID epoch，进程内使用单调序号。在可能计入消费的模型工具执行前分配 startedSeq，按物理库键、会话 ID、完整 SHA、区域键索引。有效会话取自 `params._meta["antigravity.google/conversation_id"]`；仅非 `iris_sheet` 工具在该字段缺失且工具本身接受有效 conversationId 时才回退。缺失或无效时不记录。水印不写入 Vault 或日志，不改变任何磁盘格式；最多 4096 条 LRU，自交付起 45 分钟过期，查询不延长有效期。
* 仅在 OutputBatch 复核、stdout 写回调及必要的 drain 全部成功后提交。inspect 逐项计成功 SHA，overview 计整图，crop 只计用户 boxes 经原图截断取整后的各框，不计自动分片或 grid。失败、过期、需恢复、传输失败、note、index 和所有 App 调用均不记消费。倒序完成只保留较大的 startedSeq。`OutputBatch` 的待复核输出和消费请求都绑定渲染前的 `deleteGen`；交付前复核缓存时及交付确认时再次核对待删除状态与代数。旧代交付不得刷新缓存、补记消费或补记切片证据。
* **`iris_sheet`** 仅在显式指定 `refs` 和 `grid:"pack"` 且宿主对话有效时参与消费；`conversationId` 只作筛选。逐页检查 `pixelExact:true` 且 `fitsLosslessReadFile:true`，按完整 SHA 去重登记整图（`region:null`）及已发历史。合成页取 `packedRegions`，独立项取原件 SHA，纯独立批次也须复核原件。超尺寸或非无损项、筛选浏览（含 `pack`）、等大网格及 CLI 均不计消费或历史。
* 查询只认有效宿主会话；无会话返回 epoch:null、seq:0 和同长全 null 数组。响应 `_meta` 携带实际会话 ID 及 `agy-iris/vault`（物理库键的 SHA-256，不返回路径）。先核对宿主会话并提交上下文，只有收到成功 ACK 后，才以独立的空数组查询为新实例采样 attachedSeq、serverEpoch 和库标识。基线覆盖采样前已开始的所有调用。若采样失败则保留未绑定项、允许重试；切换对话或替换实例后丢弃旧响应。增删其他项不重置基线。
* 添加、重新提交前检查旧项。重复或满队列添加若在等待期间遇到同键手动移除，旧请求失效；静默消费不影响主动重选。轮询、预检和主动检查按会话 ID、generation 与待查实例集合共享在途非空查询，成功或失败即释放。
* 仅当图库投递区可见且队列非空时每 4 秒轮询，失败退避至最多 60 秒。focus、恢复可见、宿主上下文变化及从详情返回时主动检查。详情中暂停轮询，不影响主动加入图片所需的提交前检查和 ACK 后采样。
* 仅当 epoch、库、会话、generation、实例和区域键全部匹配，且 consumedSeq 严格大于 attachedSeq，才由 `pruneConsumed` 在本地移除并刷新队列标记，不改图库选择。此操作不提交上下文、不改变 generation、revision 或未确认上传的保护状态。尚未发送的快照不得重放已移除项。手动移除与清空的意图单独保留至成功 ACK；即使预检后没有剩余项，也必须提交空数组，失败后保留清空重试入口。
* **已删除记录不是已消费项**。`deleteCommitted:true` 后移除所有会话草稿中该 SHA 的整图与选区，不能调用静默 `pruneConsumed`。仅当前绑定对话串行提交一次剩余队列（可为空），失败保留同步重试；其他草稿只改内存、不自动重挂。撤销待添加、上传挂载和预热状态，忽略旧 ACK，释放卡片、悬停、订阅和 Blob URL，关闭详情，刷新图库并在目录消失时回到可用祖先。
* **跨面板复核**：`list` 图像行和 `detail` 提供 `recordId`，即绑定物理库、SHA 与原件文件身份的 64 位十六进制摘要，不暴露 inode。`open`、恢复可见和发送前检查删除代数及队列记录身份。`consumption({items,checkRecords:true})` 返回 `deleteGen` 和逐项对应的 `recordIds`，缺失为 null。核验暂时失败不视为删除，也不允许重发未核验的选择。元数据编辑不改变此身份；删除后重导入同一 SHA 也不继承旧选择、消费水印和凭据。

## 5. 部署与迁移

1. 规范化物理目标，Windows 统一小写。拒绝与配置目录、已保存或实际生效的资料库相交的目标，未作首次选择时也保护旧库路径。目标父目录独占创建 `.agy-iris-deploy-<SHA256(目标键)>.lock/`，用 UUID 核验所有权；覆盖检查、备份、替换、回滚与清理，不按时间或 PID 抢锁。
2. 同卷 staging 按清单只复制运行模块（含 `src/pill-source.mjs`、`src/timestamp.mjs`、`src/governance.mjs`、`src/conversation-aliases.mjs`、`src/conversation-history.mjs`、`src/crop-evidence.mjs`、`src/verified-scope.mjs`、`src/cache-maintenance.mjs`、`src/canvas-pack.mjs`、`src/sheet.mjs`、`src/pack-grouping.mjs`）、插件配置、规则、logo、App HTML 和两个生产包。隔离子进程核对版本，解码固定 2×1 JPEG/PNG 并比对尺寸和 RGBA，再修改 PNG 像素、编码、回读校验。另运行 CLI `--help`，普通客户端握手验证六个模型工具、旧批次与拒绝 App 访问，App 握手验证 6+15、`iris_app_manage` 仅 App 可见、`agy-iris/governance` 五项能力均为 1（含 `historyClear`）、入口、预热与预热终态能力（`agy-iris/prewarm` 与 `agy-iris/prewarm-result`）、资源 MIME 和 HTML 摘要。通过后生成 `.agy-iris-manifest.json`：`{schemaVersion:1,plugin:"agy-iris",version:"0.5.5",files:{...}}`。files 是规范 POSIX 相对路径到 SHA-256 的映射，覆盖依赖，不含清单自身。已有合法清单的 v0.1.3、v0.2.0–v0.2.5、v0.3.0–v0.3.2、v0.4.0–v0.4.8 和 v0.5.0–v0.5.4 按各自旧文件集核验，允许原位或替换升级。升级测试使用历史写入器创建的 Vault v1。v0.5.4（`043594b`）已有 `src/sheet.mjs`，升级后补齐 `src/pack-grouping.mjs` 并核对全部 6 个模型和 15 个 App 工具输入 schema 不变。更早版本核对原有工具并验证新增工具可用；另覆盖治理后校验与重建、升级回滚重试及中断恢复。
3. 受管文件缺失可补齐。拒绝绝对/逃逸/重复路径、大小写冲突、损坏清单、本地修改和清单外文件。递归拒绝链接、源码 checkout、资料库（含 `.pending/`、`.iris-generations.json`、`conversation-aliases.json` 或 `conversation-history.json`）和锁。无清单的非空目录仅迁移合法 v0.1.2（按旧版 5 个模型工具核验）；在插件扫描目录同级 `.agy-iris-backups/` 完整备份并核对文件和目录，永久保留并返回 `backupPath`，不从旧目标推导所有权。

### 5.1 双重命名事务

先在目标父目录检查 `.agy-iris-deploy-<SHA256(目标键)>.tx.json`。**仅无事务且目标不存在**时，首次安装将 `next` 一次重命名为目标，随后在平台支持时同步目标父目录。已有目录一律按替换处理，包括以实际空树摘要和目录身份记录的空目录。两次重命名各自原子，中间允许目标短暂不存在，不是单次交换。

事务记录 `mode:"atomic"`、`transactionId`、`canonicalTarget`、`phase`、`parentIdentity`、`stagingIdentity`、`oldDirectoryIdentity`、`newDirectoryIdentity`、`oldManifestDigest`、`newManifestDigest`、`oldTreeDigest`、`newTreeDigest`，迁移时另有 `migrationBackupId`。身份为 BigInt 读出的 `dev:ino` 字符串。核实物理目标、父目录及事务 ID 后，只从父目录下的 `.agy-iris-staging-<transactionId>/` 推导 `next`、`previous` 和独立的 `.agy-iris-manifest.json`，不接受任意还原路径。

1. 核验暂存副本、原目标和适用的永久迁移备份，留存独立计划清单。在 `next` 写入清单后**重新遍历整树**计算 `newTreeDigest`，不在旧快照末尾追加清单。目录树摘要包含空目录。
2. 独占、持久写入 `prepared`。此后各次转换都复核锁所有权、事务原始字节和目录身份。
3. 将目标重命名为 `previous`，同步涉及的父目录，再持久写入 `previous-moved`。
4. 复核 `previous` 且目标不存在，将 `next` 重命名为目标，同步父目录，再持久写入 `published`。
5. 按计划清单与新树摘要核验新目标，持久写入 `cleanup`。移除暂存区后才移除事务文件并同步父目录。目录同步在平台支持时执行。

发布前失败时，仅在 `previous` 经核验且目标不存在时回滚；无法安全回滚则保留现场。发布后失败绝不回滚。事务、暂存清理或解锁失败时，CLI 在标准输出保留 JSON 回执，非零退出。查看 `published:true, mode, targetDir, version, cleanupCompleted:false, lockReleased, retryable:false, recovery:"offline-deployment-recovery"` 以及存在的 `backupPath/stagingPath/transactionPath/lockPath` 和错误信息。

### 5.2 Windows 原位回退

仅第一次 `rename(target, previous)` 抛出 `EBUSY` 或 `EPERM`，且旧目标仍完整、`previous` 不存在、本次 `prepared` 事务核验并成功移除，才可回退。写事务失败或移动已生效均不可回退。先核验完整备份再原位同步。删除仅限旧清单中确认未修改的文件。无清单 v0.1.2 唯一例外：完整永久备份复核通过后，可清理身份、依赖版本和原摘要均核验通过的 npm 生成文件 `node_modules/.package-lock.json`。其他旧独有文件仍阻止原位迁移。清单最后提交；失败时撤销本次新增项并恢复旧文件，回滚失败保留备份并报告路径。

原位写入前持久化同名事务文件，记录 `transactionId/canonicalTarget/backupPath/backupDigest/oldManifestDigest/newManifestDigest/phase`。`backupDigest` 覆盖原树文件及空目录；暂存区另留新清单。阶段从 `applying` 到 `committed`，确认发布后清除事务。兼容缺少 `mode` 的旧原位事务，始终独立推导并核验备份位置。

### 5.3 离线诊断

确认所有安装器已退出，保留现场并离线处理残留部署锁。再以同一目标运行安装器，遇遗留事务只诊断、非零退出，不重放。对双重命名，目录身份和内容优先于事务阶段：硬退出可使阶段落后一次重命名。即使重装同一版本、新旧摘要相同，仍以目录身份区分原树与新树。

| 目标 | `previous` | `next` | 诊断与离线处理 |
| --- | --- | --- | --- |
| 原树 | 无 | 新树 | `unchanged`：旧版未变，核对后清理残留再重试。 |
| 无 | 原树 | 新树 | `partial`：仅从核验通过的 `backupPath` 还原旧版，再处理残留。 |
| 新树 | 原树 | 无 | `committed`：已发布，仅清理。 |
| 新树 | 已部分清理或无 | 无 | 仅在可信的 `cleanup` 阶段判为 `committed`，不把残缺备份作为 `backupPath`。 |

其他组合、阶段矛盾、目录被第三方占用、清单不可信或暂存区被改动均报 `conflict` 或 `invalid`，保留现场人工核对。原位事务沿用相同诊断名称，`partial` 表示部分同步。永久迁移备份不随暂存清理。

## 6. 明确不做什么

* **不做**自动修复意外硬链接、通过检索恢复写入、抢占残留锁或重放部署事务。保持 Vault v1，不持久化图库选择，不因分组建议或后台预热自动调用模型工具。

* **不做**模型或 CLI 删除工具、自动删除或删除重放、只删某一对话关联、宿主对话改名、宿主私有接口接入及客户端注入。治理能力不改变模型的 6 个工具边界。
* **不做**原生目录选择器、缓存配额滑杆、聊天气泡缩略图替换或下载链接。
* **不做**后台守护进程、后台剪贴板监听、每步阻塞 Hook、自定义 Agent、云端同步或外部 OCR/模型计费调用。
