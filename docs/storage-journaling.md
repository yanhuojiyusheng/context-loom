# SQLite 日志模式评估：保持 DELETE + FULL

结论：**不改**。现有 `PRAGMA journal_mode = DELETE` + 默认 `synchronous = FULL` 保持不变，也不启用 WAL。下面是一次实测的数据与取舍。

## 方法

```sh
node scripts/storage-benchmark.ts --target raw --size 8MiB
```

- 两种配置各跑 2 次，使用同一份确定性合成数据：536 条请求（高复用会话 + 独立会话各半），每条请求约 1 KiB 消息、1 KiB 响应与 1 KiB 原始响应。
- 测的是 `Storage.create()` + `Storage.complete()` 两个事务的**同步**耗时（服务里它们经写队列在 worker 中串行执行）。
- 机器：WSL2 / Linux x64，Intel Core Ultra 7 255H，Node v24.20.0。
- 对比配置为在构造函数里追加 `PRAGMA journal_mode = WAL` 与 `PRAGMA synchronous = NORMAL`，其余代码不变；测完已还原。

用 `--target raw` 而不是 `--target db`：`db` 目标按 `footprint()` 统计数据库与 `-wal`/`-journal` 附属文件，WAL 预分配的段文件会让「体积达标」提前发生，两种日志模式之间不可比。

## 数据

| 配置                  | p50            | p95            | p99          | 请求/秒     | 数据库及附属文件足迹 |
| --------------------- | -------------- | -------------- | ------------ | ----------- | -------------------- |
| DELETE + FULL（现状） | 0.59 / 0.62 ms | 1.39 / 1.67 ms | 5.3 / 5.6 ms | 1160 / 1174 | 4.98 MB              |
| WAL + NORMAL          | 0.53 / 0.54 ms | 1.26 / 1.44 ms | 5.1 / 5.1 ms | 1284 / 1290 | 8.90 MB              |

两次结果取整；p99 受个别 fsync 抖动影响，不能单独作为依据。

## 为什么不改

1. **收益在真实负载里不可见**。每次模型请求只产生两次短事务，日常是每秒 0–2 次；p50 从约 0.6 ms 降到约 0.5 ms，转发路径本就不等待落盘。写入高峰时 p95 的改善（约 15–20%）也不足以抵消下面的代价。
2. **代价明确**。`synchronous = NORMAL` 在掉电/内核崩溃时可能丢失最近已提交的事务——而「记录可能缺失」正是这个工具要尽量避免的；`FULL` 保留更强的持久性承诺。
3. **WAL 需要额外维护**。WAL 的 `-wal` 文件需要 checkpoint 与大小限制，否则足迹明显变大（上面的 4.98 → 8.90 MB 就包含未 checkpoint 的 WAL）；不引入这些维护就没有体积上的优势。
4. **并发优势用不上**。数据库访问集中在单个 storage worker 里串行执行，WAL 的读写并发没有对应场景。

## 何时复测

- 出现多 agent 并发写入，或写队列积压成为可观测瓶颈时；
- 换用机械盘、网络盘等 fsync 成本更高的存储时；
- 需要引入第二个并发读连接时（那才会体现 WAL 的收益）。

复测仍用 `--target raw`，并同时记录 `databaseBytes` 与 p50/p95，避免只看吞吐。
