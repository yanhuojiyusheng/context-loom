# Storage Refactor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Use the approved spec as authority; this plan does not request another approval.

**Goal:** 无损降低记录占用与列表成本，修复多会话写入锁冲突，并提供可验证的离线迁移。

**Architecture:** 保持 Node SQLite 单写 worker。轻量投影与 deflate 正文分离，WAL + FULL 支持并发读写；显式离线迁移校验后发布新库。

**Tech Stack:** Node >=24、TypeScript、node:sqlite、node:zlib；不增加服务依赖。

**Spec:** docs/superpowers/specs/2026-11-12-storage-refactor-design.md（用户已于 2026-11-12 批准实施）。

**交付状态（2026-11-13）：** Task 1–4 已实现并在隔离工作区验证。最终全量测试 587 项通过，typecheck、Biome lint、网页 build 及 diff 检查通过。基准和具体限制见 `docs/benchmarks/storage-refactor-2026-11-13.md`，迁移步骤见 `docs/storage-migration.md`。真实主库已完成停服迁移并启动 schema 11 / WAL + FULL 服务；主库由 7.24 GiB 降为 4.15 GiB（42.6%），全量数据校验及接口健康检查通过，详见 `docs/benchmarks/storage-live-2026-11-13.md`。备份未删；依用户随后指令按功能拆分本地提交，未远程推送。用户要求后续不再使用子代理，因此最终语义、并发、迁移检查改为自行复核。

## Global Constraints

- 不读取/扫描/迁移 ~/.context-loom 活动数据库，不停止服务，不删除真实备份；测试仅用临时目录、合成数据。
- 保留所有历史、未知字段、JSON 字段顺序、分支/克隆/隐藏/成本语义及流式代理行为；原始版不修改。
- 每个接受的写任务从入队起计时 30 秒，包含排队；关闭预算 60 秒；同步 I/O 不伪装成可取消。
- 单个 cwd 仅一个写手；允许继续拆分独立任务，但并行写手必须隔离 worktree。
- 本轮无 commit/push 授权。保留可审阅 diff，禁止自动提交、合并或更新运行服务。
- 各阶段先写关键回归测试并确认失败，再实现和验证；不要为了覆盖率添加镜像测试。

## Review Focus

- 任意 JSON 响应和 model/usage 类型：压缩/投影往返不能造成费用退化（Task 2）。
- 队列截止时刻与已提交的 in-flight 工作：不能把成功提交当作丢失（Task 1）。
- 长读 WAL 增长及 checkpoint busy：不能删活跃伴随文件（Task 1/3）。
- 主库 rename 的每个崩溃窗口和旧 WAL：明确拒绝模糊恢复，不污染新库（Task 3）。
- 克隆、隐藏、代切换之后费用缓存和全局分页：投影变更必须使缓存失效（Task 2/4）。

### Task 1: 并发写入可靠性

**Files:** src/storage.ts, src/storage-worker.ts, src/async-storage.ts, src/write-queue.ts, src/server.ts；tests/write-queue.test.ts, tests/async-storage.test.ts, tests/storage-isolation.test.ts, tests/proxy.test.ts；必要时新增 src/storage-errors.ts 和 tests/storage-concurrency.test.ts。
**Interfaces:** 保留 Storage/AsyncStorage 的业务方法、WriteTicket/RequestTicket 与 WriteResult；扩展 WriteQueueOptions 支持入队截止预算/退避，保留测试中显式旧参数的兼容或同步更新调用者；worker 异常保留 code/errcode。checkpoint/空间状态作为小型类型化维护接口，不暴露数据库连接到 HTTP 主线程。
- [x] 运行现有相关测试记录基线；增加永久错误不重试、BUSY短锁恢复、排队时间计入预算、create失败complete依赖失败、不误报已提交、关停上限的失败回归。
- [x] WAL + FULL 初始化验证，保留独立目录锁数据库的 DELETE + BEGIN EXCLUSIVE；自动checkpoint与空闲/关闭维护有界，提供 WAL bytes/busy 状态。
- [x] 实现结构化错误传递和暂时错误有界退避；事务整体回滚后才重试，保留幂等和真实状态/缺失计数。
- [x] 临时多连接测试：长读不阻塞提交、有限写锁恢复、超过预算失败、checkpoint busy 后释放可回收；代理 SSE 保持流式。
- [x] node --test tests/write-queue.test.ts tests/async-storage.test.ts tests/storage-isolation.test.ts tests/proxy.test.ts；pnpm typecheck。记录实际结果和已知失败，不提交。

### Task 2: 压缩正文与轻量查询

**Files:** src/storage.ts（可提取窄职责 src/storage-codec.ts, src/storage-schema.ts）, src/async-storage.ts, src/storage-worker.ts, src/server.ts, src/pi-detail-worker.ts；tests/storage.test.ts, tests/pi-history-storage.test.ts, tests/cost-storage.test.ts, tests/pi-session-api.test.ts, tests/storage-startup.test.ts。
**Interfaces:** 保留现有公开读写形状。新的 schema 版本在 storage-schema.ts 或 storage.ts 单点导出；新库直接建新格式，旧库正常服务打开拒绝并提示显式升级（迁移由 Task 3 完成）。迁移复用投影/codec函数，不重写第二套逻辑；完整文本精确往返。提供 source 元信息/版本查询与有界 entries 批次读接口，命名遵循现有类型方法。
- [x] 增加任意响应 JSON、raw等值/非等值、字段顺序、图片、缺失/非法usage、历史费用版本变更、代切换/克隆/隐藏失效的回归并确认旧实现不满足新格式或结构约束。
- [x] pi 条目元信息/投影与压缩正文分表；records 响应压缩并独立保存model/usage投影；raw仅精确一致时引用复用，否则独立保留。
- [x] 列表/排序/费用和克隆身份使用投影与内容hash，必要精确核验移至写入/迁移；正确全局排序后分页，事务性失效。
- [x] 详情缓存前仅查元信息；正文按行数和字节预算批次读取、让出worker，不截断原有API内容。
- [x] 用查询/解码计数证明列表和费用不访问正文；运行相关存储、费用、pi API测试及 typecheck。留清晰迁移接口说明给Task 3，不提交。

### Task 3: 离线迁移及空间管理

**Files:** 新增 src/storage-migration.ts（必要时 src/storage-maintenance.ts），修改 src/cli.ts, src/storage.ts, src/server-main.ts；新增 tests/storage-migration.test.ts，修改 tests/commands.test.ts, tests/storage-startup.test.ts；README.md, docs/storage-journaling.md。
**Interfaces:** CLI增加显式 migrate 和空间/备份报告及按明确路径确认删除命令，沿用现有CLI风格；导出的 migrateStorage(dataDir: string, options?: MigrationOptions): MigrationResult 返回可序列化迁移结果，具体结果字段在模块中统一定义。服务启动在Storage打开前检查迁移恢复标记。迁移使用Task 2的schema/codec；不以当前Storage自动升级原库。
- [x] 创建旧schema夹具和迁移失败注入：空间不足、锁冲突、验证失败、各rename窗口、未知WAL、回退后有新写入；回归先失败再实现。
- [x] 在目录锁内原库崩溃恢复/checkpoint并归一化独立文件；旧版本在工作副本升级，新库分批生成；原文逐条比较、完整性/FK/引用/摘要校验，阶段标记+fsync+rename发布，原库保留回退。
- [x] 拒绝未完成/模糊发布状态，提供确定恢复路径；回退有新写入默认拒绝。验证未知孤儿WAL/SHM保留报错，不手动删除活跃附属文件。
- [x] 空间报告分活动库/伴随/备份/其他；删除默认预览，仅删除明确确认的受限备份，不跟随symlink，不碰主库。
- [x] 命令和迁移测试通过；更新操作文档，不执行真实迁移、不提交。

### Task 4: 集成、性能与交付

**Files:** scripts/storage-benchmark.ts（或窄职责新增 scripts/storage-refactor-benchmark.ts），相关测试；docs/storage-journaling.md、README.md、本计划。
**Interfaces:** 基准旧版本96e26750f1cd31c2b785c325309d00284a3b528b与新版本使用同样合成输入，只在临时库上运行。结果明确标注版本、数据规模、字节数、p50/p95、RSS和冷热状态。
- [x] 用包含图片/工具长文本/克隆分支的代表性数据比较写入、列表、费用、详情与大小；列表p95目标>=3倍改善，写入p95<=2倍旧版本，未达标继续定位并如实记录。
- [x] 多会话代理+同步+读取集成，保留SSE，测试接受的任务完整写入和唯一性；不得用无限WAL换通过。
- [x] pnpm test、pnpm typecheck、pnpm lint、pnpm build；修复相关问题并记录实际输出，其他已有失败单独说明。
- [x] 按用户停止子代理的要求，自行复核存储语义、并发、迁移三部分；修复发现并核验关键原始 diff 和检查结果。
- [x] 向用户展示改动、测试、性能实测、未执行真实迁移和待提交范围。未经用户指示不commit/push，不自动停服切换。
