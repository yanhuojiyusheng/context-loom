# pi 历史会话同步实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 安装 pi 扩展后，后台安全同步 pi 会话树，并在网页中区分历史对话与真实代理请求。

**Architecture:** 服务负责发现只读 JSONL、在隔离工作线程解析并按小批次提交；数据库保存来源、代次、树与进度，与代理请求分离。通过明确来源身份关联会话；服务提供同步和会话 API，网页独立呈现历史、真实请求和完整性状态。

**Tech Stack:** Node.js >=24、TypeScript、现有 SQLite/storage worker、node:test、现有网页。

**Spec:** `docs/superpowers/specs/2026-11-02-pi-session-sync-design.md`；实施者须先完整阅读。

## 全局约束

- 默认 pi 会话目录下所有项目；与安装共用 `PI_CODING_AGENT_DIR` 和 `~` 解析，额外目录由 `LOOM_PI_SESSION_DIRS` 配置（平台路径分隔符分隔的会话根目录），服务启动时读取；默认 30 秒扫描一次。
- 只读 pi 文件；未知条目保留原始数据；历史绝不伪造真实请求或加入真实用量统计。
- 每批条目和字节进度原子提交；重扫使用独立代次，稳定验证后原子切换；失败保留旧代次。
- 同步不能阻塞主线程或填满实时写队列；失败不影响代理；状态与日志不得包含会话正文。
- 执行和测试仅使用临时目录、隔离数据库与隔离服务，禁止启动、停止、修改或连接现有真实服务；不写入真实 pi 目录。
- 项目默认需用户另行指示才提交；本计划不安排自动提交。

## 审查重点

1. 末尾半行和 UTF-8 跨读取边界：只能提交完整行且不得丢失追加（任务 2、3）。
2. 文件稳定性、目录整体移动与扫描失败：旧代次保留，不误报来源消失（任务 3、5）。
3. 同一文件多路径及同一会话 ID 多文件：去重与隔离并存，不误关联请求（任务 3、5、6）。
4. 隐藏时尚未导入的活动、不可读取和重写：可靠水位建立前不自动恢复（任务 5）。
5. 后台写入与进行中请求、关闭或清理竞争：实时写优先，已提交批次可恢复，不生成孤儿（任务 4、5、7）。

## 文件与依赖

- `src/pi-session-types.ts`：共享来源、条目、代次、状态及 API 类型；`src/pi-session-parser.ts`：只读 JSONL 解码和树投影。
- `src/pi-session-sync.ts`、`src/pi-session-worker.ts`：发现、身份验证、增量处理和同步调度；解析/扫描在线程中执行。
- `src/storage.ts`、`src/async-storage.ts`、`src/storage-worker.ts`：版本迁移、批次事务及异步存储接口。
- `src/server.ts`、`src/server-main.ts`、`src/service.ts`、`src/cli.ts`、`src/install.ts`：生命周期、能力探测、配置及 API。
- `web/app.ts`、`web/index.html`、`web/style.css`：会话、分支、同步和恢复界面。
- `tests/pi-session-*.test.ts` 和现有 `tests/storage.test.ts`、`tests/commands.test.ts`、`tests/navigation.test.ts`、`tests/web.test.ts` 等：各层回归；`scripts/e2e-pi.ts`：隔离真实 pi 端到端。

先完成任务 1、2；任务 3 依赖二者，任务 4 依赖任务 3，任务 5 依赖任务 3、4，任务 6 依赖任务 4、5，任务 7 验收全部任务。各任务先写失败测试，确认目标行为失败，再实现并重跑；涉及既有测试时保留现有行为。

### 任务 1：持久化和迁移

**文件：** 新建 `src/pi-session-types.ts`；修改 `src/storage.ts`、`src/async-storage.ts`、`src/storage-worker.ts`、`tests/storage.test.ts`、`tests/storage-isolation.test.ts`。

**接口：** 定义 `SourceId`、`GenerationId`、`PiEntry`（来源、代次、条目 ID、parentId、type、timestamp、原始 JSON、文件顺序）、`SyncCheckpoint`（文件身份、字节偏移、已验证内容指纹）；实现 `commitPiBatch(sourceId, generationId, entries, checkpoint): Promise<void>`、`activatePiGeneration(sourceId, generationId, checkpoint): Promise<void>` 和 `listPiSources(): Promise<PiSource[]>`，同步 `Storage` 方法与异步 worker 包装。以来源和代次作为条目身份的一部分，旧版缺 ID 用来源内稳定的文件位置身份。

- [x] 添加迁移测试：v1 数据保留、遵循现有备份规则和版本检查；重复提交同一批次不重复；注入事务中途异常后条目和检查点均回滚；关闭重开恢复已提交进度。
- [x] 扩展 schema，分别保存来源、活动与候选代次、条目、进度、隐藏水位和同步状态；来源 ID 为本地稳定 ID，不以裸 sessionId 唯一约束。
- [x] 执行 `node --test tests/storage.test.ts tests/storage-isolation.test.ts`，全部通过。

### 任务 2：解析与分支投影

**文件：** 新建 `src/pi-session-parser.ts`、`tests/pi-session-parser.test.ts`；使用任务 1 的类型。

**接口：** `parseCompleteLines(bytes: Uint8Array, startOffset: number): { entries: ParsedLine[]; nextOffset: number }`；`projectPiBranch(entries: PiEntry[], leafId?: string): PiProjection`，包含叶节点列表、选中叶节点和有来源标注的展示项。

- [x] 用合成 JSONL 测试多分支、默认最后出现的叶、显式切叶、压缩与上下文编辑、自定义消息、未知类型原始数据保留、缺 ID、损坏行、UTF-8 跨块及未结束行；断言不混合不同分支、不声称不确定项目进入模型上下文。
- [x] 查阅项目使用的实际 pi 版本的会话树、压缩和消息语义，以只读方式实现解析与投影；无法确认语义的原样标注，禁止调用会改写源文件的 pi 读取路径。损坏完整行使该来源失败且不越过其偏移。
- [x] 执行 `node --test tests/pi-session-parser.test.ts`，全部通过。

### 任务 3：发现、增量读取及代次切换

**文件：** 新建 `src/pi-session-sync.ts`、`src/pi-session-worker.ts`、`tests/pi-session-sync.test.ts`；修改安装目录解析所需的 `src/install.ts`。

**接口：** `resolvePiSessionRoots(env: NodeJS.ProcessEnv): string[]`；`scanPiSessions(roots: string[]): Promise<ScanResult>`；`syncPiSource(source: DiscoveredSource): Promise<SyncResult>`。扫描结果须区分根目录完整扫描、不可访问、身份异常和各文件解析失败；同步只调用任务 1 的事务接口。

- [x] 构造临时目录测试默认目录、额外目录、同文件多路径、重命名、相同 sessionId 的不同文件、追加与半行、重复导入、截断/替换/原位重写、正在重写和损坏文件；断言其他来源仍可继续，原文件字节未变化。
- [x] 基于文件身份和内容指纹验证检查点，候选代次读取前后核对身份及已读内容；允许追加，但截断、替换或已读前缀变化不得激活候选代次。每批限制字节及条数，持久化完整行边界；扫描线程不持有数据库。
- [x] 对旧版缺 ID 来源的重写重新建立投影，不跨代猜测身份；多个路径指向同一文件去重，同 sessionId 不同文件隔离并警告。
- [x] 执行 `node --test tests/pi-session-sync.test.ts`，全部通过。

### 任务 4：后台调度和服务生命周期

**文件：** 修改 `src/server.ts`、`src/server-main.ts`、`src/service.ts`、`src/cli.ts`、`src/write-queue.ts`；新增 `tests/pi-session-scheduler.test.ts`，扩展 `tests/commands.test.ts`。

**接口：** `PiSyncScheduler.start(): void`、`trigger(mode: 'all' | 'failed'): Promise<void>`（只请求调度，不等待全量完成）、`stop(deadlineMs: number): Promise<void>`、`status(): Promise<PiSyncStatus>`。状态包括 scanning/importing/idle、已提交进度、完成数、失败数及不含正文的错误。

- [x] 使用假时钟与隔离服务测试启动扫描、30 秒周期、手动触发合并、仅重试失败、安装后立即返回、关闭等待当前批次及超时后重启续传；安装复用旧服务时通过能力探测识别不兼容，明确提示或启动兼容服务，不能静默声称同步已触发。
- [x] 保证解析/目录遍历在独立线程；后台每次仅允许一个有限批次等待存储，批次间让实时写入优先。检查 `AsyncStorage` 的 worker 消息队列而非仅依赖现有 FIFO；停止新批次后有界等待当前批次。
- [x] 运行 `node --test tests/pi-session-scheduler.test.ts tests/commands.test.ts tests/write-queue.test.ts`，全部通过。

### 任务 5：隐藏、恢复与确认清理

**文件：** 修改 `src/storage.ts`、`src/async-storage.ts`、`src/storage-worker.ts`、`src/pi-session-sync.ts`、`src/server.ts`；新建 `tests/pi-session-lifecycle.test.ts`。

**接口：** `hidePiSession(sourceId: SourceId): Promise<HideResult>`、`restorePiSession(sourceId: SourceId): Promise<void>`、`confirmMissingPiSessionDeletion(sourceId: SourceId): Promise<DeleteResult>`。隐藏水位须覆盖源文件已有但未导入的完整活动；来源不可读或重写身份不可靠时设为待建立基线并保持隐藏。

- [x] 测试隐藏不删除历史、代理请求或源文件；重复扫描、元数据和重写不恢复；可靠基线后新增消息、压缩及上下文编辑按实际 pi 语义恢复；手动恢复有效。
- [x] 测试仅完整且根目录身份正常的扫描可判定已绑定来源消失；访问失败、整体移动、从未绑定、解析失败和身份冲突均保留并提示；重新发现清除提示。
- [x] 测试确认清理时重新检查来源身份及消失状态，阻止新请求进入该会话并等待正在处理和排队写入完成，再在同一事务删除该来源历史及可确定归属的真实请求；冲突时保留不确定请求。验证并发迟到写入不会产生孤儿。
- [x] 执行 `node --test tests/pi-session-lifecycle.test.ts`，全部通过。

### 任务 6：会话 API 与网页

**文件：** 修改 `src/server.ts`、`web/app.ts`、`web/index.html`、`web/style.css`、`tests/navigation.test.ts`、`tests/web.test.ts`；新增 `tests/pi-session-api.test.ts`。

**接口：** `GET /api/pi/sessions`（含纯历史、来源及隐藏状态）、`GET /api/pi/sessions/:sourceId?leaf=<id>`（树投影）、`GET /api/pi/sync`、`POST /api/pi/sync`（body `{mode:'all'|'failed'}`）、`POST /api/pi/sessions/:sourceId/hide`、`POST /api/pi/sessions/:sourceId/restore`、`POST /api/pi/sessions/:sourceId/delete-missing`。最后一个操作仅对已确认消失来源执行，界面先显示删除范围并要求明确确认。编码及校验路径参数，错误不回传正文。

- [x] 接口测试纯历史会话、分支参数、冲突来源隔离、未知来源、同步状态与重试、隐藏/恢复及拒绝不满足条件的清理；保留既有请求 API。
- [x] 页面首页以可靠关联合并同一会话，来源冲突明确分开；会话页分别展示历史对话与实际请求、来源、分支选择、同步扫描/导入/完成/失败与错误、手动同步和重试、隐藏列表与恢复，以及来源消失和确认清理。
- [x] 页面测试只改变历史或同步状态也刷新；历史 token 单独标注来自 pi，不计入实际请求数、图表或用量汇总；原有请求快照标签清晰区分历史对话。
- [x] 执行 `node --test tests/pi-session-api.test.ts tests/navigation.test.ts tests/web.test.ts` 与 `pnpm build`，全部通过。

### 任务 7：隔离端到端与性能验收

**文件：** 修改 `scripts/e2e-pi.ts`，必要时新增 `tests/pi-session-integration.test.ts` 和实现文档中的目录配置说明。

- [x] 用临时 HOME、临时 pi agent 目录、独立端口和隔离数据目录启动测试服务；运行真实 pi CLI 创建持久会话（现有 `--no-session` 场景不足），验证安装触发、增量追加、重启续传、隐藏/恢复；测试结束只清理由测试创建的进程及临时文件。若缺少 pi CLI 或模型凭据，报告实际阻塞，不伪造通过结果。
- [x] 使用真实浏览器检查来源、分支、同步状态、隐藏及恢复；全部指向隔离服务。覆盖来源消失确认和冲突提示。
- [x] 合成多个大文件并并发发送实际代理请求，记录文件数、条目数、字节数、批次设置、并发数、请求延迟分布、失败与环境；验证实时请求可完成、同步失败告警且转发继续。容量值不冒充延迟目标。
- [x] 执行 `pnpm test`、`pnpm typecheck`、`pnpm lint`、`pnpm build`；记录真实输出及任何未完成验证。

## 实施偏差记录

实际落地的文件名与上面「文件与依赖」的设想不同，其余结构一致：

- 解析与投影：`src/pi-history.ts`（`PiHistoryParser`、`projectPiBranch`），测试 `tests/pi-history.test.ts`；未拆出 `pi-session-types.ts` / `pi-session-parser.ts`，类型与解析器放在同一模块，接口名改为 `PiHistoryParser`（含检查点恢复与 `rawOnly` 流式模式）。
- 发现、解析与代次切换：`src/pi-sync.ts`（`PiSync`、`discoverFiles`、worker 分支 `piSyncDiscovery` / `piSyncSnapshot`），测试 `tests/pi-sync.test.ts`；未单独建 `pi-session-worker.ts`，worker 入口复用 `src/pi-sync.ts` 自身。
- 测试隔离：新增 `tests/isolate-pi.ts`，把 `PI_CODING_AGENT_DIR` 与 `LOOM_PI_SESSION_DIRS` 指向临时目录；凡会启动服务进程的既有测试都引入它，否则 `startSync()` 会扫描开发者真实 pi 目录。
- 数据库版本从 4 升到 6：v5 增加 `pi_hidden.baseline_hash`（隐藏水位的内容指纹），v6 增加 `pi_sync_state.failures`（失败位置，支撑「仅重试失败」）。
- 性能与并发验收落在 `tests/pi-session-integration.test.ts`（8+1 个合成大文件、12 路并发代理请求、1 个损坏来源），实测数字见该测试输出，不写入 README 当作延迟目标。
- 浏览器验收为人工执行（隔离服务 + 合成会话 + Windows Edge 无头 + CDP），未固化成自动化脚本；检查过历史面板、隐藏/恢复、来源 missing 提示与确认清理后的列表刷新。

## 风险与决策

- 当前 `AsyncStorage` 通过单 worker 消息串行处理，现有 `WriteQueue` 是有界 FIFO；优先级必须覆盖 worker 待处理消息，不能只限制单批大小。
- 现有请求按裸 sessionId 聚合，遇到来源冲突缺乏可靠归属证据；先隔离并保留记录，不能自动删除或合并。
- 安装时现有服务兼容探测只判断协议版本；必须增加同步能力识别，避免复用旧服务后丢失首次同步。
- pi 压缩、上下文编辑及活动分类依赖实际版本语义；实现时先查真实格式与行为，不能根据 JSONL 顺序猜测。
- 文件身份、重写时稳定性和目录移动在不同文件系统上有差异；无法证明稳定时保留旧数据并报告，不以时间戳单独判定内容未变。
