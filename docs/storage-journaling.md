# SQLite 日志模式：WAL + FULL

文件库使用 `PRAGMA journal_mode = WAL` 和 `PRAGMA synchronous = FULL`。常规读事务可以与写提交并行，避免旧版 DELETE 模式下长读事务阻塞 COMMIT。FULL 保留提交时的同步落盘策略；磁盘、文件系统仍须正确实现 fsync。WAL 不允许多个写事务同时提交，也不能消除所有 BUSY/LOCKED。

此前基于约 5 MB 合成库的 DELETE + FULL / WAL + NORMAL 比较不足以解释多 GB 正文查询的开销。本轮同时重构正文和摘要、列表查询及维护方式，保持 FULL，测量见[完整基准报告](benchmarks/storage-refactor-2026-11-13.md)。

## 连接与队列

- 打开文件库时显式启用 WAL 并校验返回值，拒绝静默降级；`:memory:` 保持自己的日志模式。
- 仍由单个 storage worker 写入，同一数据目录受 `.loom-lock.sqlite` 进程锁保护。WAL 不替代目录锁。
- 初始化的 `busy_timeout` 为 5,000 ms，就绪后的默认值为 1,000 ms。写事务收紧到剩余任务预算与 5,000 ms 的较小值，完成后恢复默认值。
- 写队列默认总预算为从入队起 30 秒，包含排队、初始化、worker 等待和指数退避；只有 SQLite BUSY/LOCKED 可重试，且重试前事务已回滚。默认不再按三次尝试提前放弃。
- 尚未派发的过期写入不会提交；已派发的同步 SQLite 操作必须等真实结果，不假装取消。截止时刻限制锁等待与重试，不是对解压、压缩、fsync 等同步工作做强制中断。
- create 失败的依赖 complete 不会再写入，也不会重复增加记录缺失计数。create 成功而 complete 失败的记录保持残缺状态。
- 队列上限为 256 MiB / 1024 项，包含正在执行的任务。一个模型请求可同时占用请求和响应两个位置，转发无需等待写入。失败、超时、重试和队列满分别计数。
- 异步写线程将队首连续的同类实时写入合并为一个事务，每批最多 32 项、8 MiB。批次执行期间，其他使用写线程的任务排队等待。创建成功提交后才处理依赖它的完成写入。批次失败会回滚，并按各自的截止时间逐项处理。关闭时，一个已派发批次中的写入会等待同一次提交结果。
- 实时记录替换 Pi 归档和历史导入更新旧记录时，在同一事务内回收这些记录释放的正文和快照。仍被其他记录或增量快照引用的内容继续保留。

## checkpoint 与状态

`wal_autocheckpoint = 1000`。storage worker 完全空闲时，每 30 秒发起一次 `checkpoint('truncate', 0)`，不等待数据库锁；不会把维护任务不断加入繁忙队列。关闭前先排空已接受的任务，再尝试一次锁等待上限 100 ms 的 TRUNCATE checkpoint。关闭整个服务最多等待 60 秒。

`Storage.checkpoint('passive' | 'truncate', budgetMs?)` 返回 `{ busy, log, checkpointed }`；`Storage.maintenance()` 返回日志模式、同步等级、WAL 大小、页数、页大小、最近 checkpoint 及 `sampledAt`。异步接口通过 worker 执行，HTTP 主线程不持有 SQLite 连接。PASSIVE 可能复制部分页而保留 WAL；TRUNCATE 在读者阻塞时报告 busy。

`GET /api/status` 只返回 worker 缓存的维护采样和错误，不为每次网页轮询添加数据库查询。页面提示 busy 读者和维护失败；采样时间用于判断新旧，它不代表实时 WAL 大小。长读事务可能让 WAL 持续增长，自动 checkpoint 不是固定空间上限。同步 checkpoint 的实际 I/O 时长也不受 `busy_timeout` 硬限制。

主库、WAL 和 SHM 使用 0600 权限。任何时候都不手动删除仍可能在使用的伴随文件；普通备份使用 SQLite `VACUUM INTO` 获取包含已提交 WAL 的独立数据库。

## schema 11 与正文

版本号统一定义于 `src/storage-schema.ts`。普通启动先检查版本及未完成迁移标记，再设置日志模式或修改结构；非空 schema 0、schema 1–10 明确要求离线迁移，未知未来版本拒绝打开。不再在启动时自动升级并产生整库 `.backup-` 文件。

- `pi_entries` 保存列表摘要、原文哈希、保留原始字符串类型的标记和费用字段；完整 JSON 在 `pi_entry_bodies` 中 deflate 保存。外键级联维护正文的代次、归属和删除。
- 标题候选和预览至多 1,000 个 Unicode 字符，完整正文不被截断。克隆身份比较 ID 与原文哈希，正文仍保留原始分支和所有附加字段。
- `records.response` 是压缩后的完整 JSON。只有 `response.raw` 与原始流逐字相同才共用一份，读取时还原旧接口；空流、缺失流、任意 JSON 和字段顺序由编解码测试覆盖。
- 响应模型及 usage 在完成事务中保存摘要，费用重算不解压正文。有效费用快照保留；派生视图和汇总按版本失效重建。
- 首页排序先计算全部候选再分页，指定来源的过滤下推到 SQL。克隆列表将唯一父来源和对应条目各 JOIN 一次，避免每个聚合重复扫描父路径和原文。
- 历史详情先用代次/条目数/offset 检查缓存；缓存未命中按 32 行 / 1 MiB 读取，单条超大记录允许独占一批。跨批版本改变报错重试，缺正文明确报错，不静默漏行。最终完整详情仍可能占用较多内存。

离线迁移、恢复、回退限制及备份删除见[操作说明](storage-migration.md)。

## 何时复测

改变磁盘、并发读者数量、队列预算、checkpoint 阈值或正文大小时，重新比较真实负载下的 p50/p95、主库和 WAL 体积、队列积压及详情 RSS。性能脚本只操作它自己生成的临时数据，不要在活动多 GB 数据库上运行大范围只读统计。
