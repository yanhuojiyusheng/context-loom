# CLI 运维、启停生命周期与诊断日志

[English](../operations-and-diagnostics.md) | **简体中文**

本文说明 `loom` 命令行工具的启停协调、数据维护命令（`backup` / `prune` / `status`）以及 `loom logs` 诊断日志系统。

## 启停与停机排空

- `loom` 启动器保留 CLI 子进程退出码；子进程被信号终止时，启动器以相同信号退出。
- `loom stop` 和 `loom restart` 会先核对配置的数据目录，通过回环地址向服务发送该目录的 `.shutdown-token` 和目标 PID；端口被其他程序占用时拒绝操作。每个进程使用独立令牌（仅当前用户可读）；HTTP 停机不可用时，仅 Linux 上确认一致的托管实例可走信号回退。
- **停机排空流程**：
  - 停止接收新请求与后台同步，给在途响应最多 **30 秒**自然结束；到期未结束的响应会被断开，已收到的内容与中断原因进入存储队列并在退出前排空。
  - 停机总期限 **60 秒**，超时会指明卡在连接排空还是存储／后台收尾，并提示记录可能丢失。
  - CLI 最多等待约 **65 秒**确认原实例退出（即使端口已被其他进程接管），并检查原实例留下的 `.shutdown-<pid>` 回执；回执缺失时告警，回执失败时报错并中止 `restart`。

## 数据维护命令

- **`loom status`**：递归统计记录目录内普通文件大小合计（含 SQLite 数据库、WAL 和日志，不跟随符号链接），服务未运行时使用当前配置目录，不可读时显示 `unknown`。
- **`loom backup <file>`**：服务停止时使用 `VACUUM INTO` 复制整库。目标文件必须尚不存在；先在同目录创建临时文件并只读运行 `PRAGMA integrity_check`，通过后通过硬链接原子发布并打印 schema 版本（要求目标文件系统支持硬链接），失败时仅清理自身临时文件。
- **`loom prune --before <ISO 日期>` / `loom prune --keep <n>`**：
  - 默认以只读预览符合条件的记录数、保留的未完成记录数及现有删除标记数（日期支持 `YYYY-MM-DD` 与带 `Z` 的 UTC 时间）。
  - 加 `--confirm` 后删除已结束记录（保留未完成记录与 Pi 历史），受影响费用汇总在下次刷新时重算。预览和删除均要求服务已停止并持有数据目录锁。
- **持久删除标记（`deleted_requests`）**：
  - 手动删除、prune 和确认清理消失来源会在同一事务中留下持久请求 ID 标记（不保留正文），防止延迟写入、插件补录和历史重建回填已删记录；补录仍获 ACK 以清理临时存档。
  - 标记长期保留，现有 schema 12 数据库启动时自动补建该表，无需离线迁移。

## 诊断日志与 `loom logs`

运行 `loom logs` 先展示最近 20 条诊断事件，再持续跟踪新事件（默认跟踪数据目录日志和备用启动日志 `~/.context-loom-startup.jsonl`，支持文件后续创建与轮换，按 `Ctrl+C` 退出）。

默认摘要使用英文。例如，端口被占用时会显示 `Port 18900 is occupied by another service; Loom did not start [probe]`。使用 `--json` 可按结构化字段筛选和处理事件。

### 常用参数

| 参数                                             | 说明                                                                      |
| ------------------------------------------------ | ------------------------------------------------------------------------- |
| `--source startup\|recording\|transport\|replay` | 按来源筛选后再取最近 20 条                                                |
| `--since 30m`                                    | 按时间窗口筛选（支持 `s` / `m` / `h` / `d`），显示初始快照中全部匹配项    |
| `--id <UUID>`                                    | 精确匹配代理记录 ID 或 Pi 请求 ID（含无时间旧事件），显示快照中全部匹配项 |
| `--dir <路径>`                                   | 指定数据目录，备用启动日志中仅显示归属该目录的事件                        |
| `--json`                                         | 每行输出原始 JSON 事件，可与筛选组合，不做汇总                            |
| `--raw`                                          | 跟踪原始字节（各文件末尾 20 行起），不可与筛选、`--dir` 或 `--json` 同用  |
- 实时阶段对重复事件按「来源 + 事件 + 阶段 + 原因」（启动和直连额外含数据目录与端口）开 30 秒单调时钟窗口汇总：首条立即显示，窗口结束补汇总行（`startup_ready`、`replay_saved`、`log_dropped` 始终逐条显示；超过 128 个活动窗口时退回逐条）。
- 每次初始快照每文件最多读末尾 4 MiB；损坏残缺行会跳过并在 stderr 提示。

### 日志文件说明

- **`recording.jsonl`**：记录请求入库、响应落盘、Pi 原始请求副本及服务端补录（`replay_saved`、`replay_pass_failed / journal_cleanup_failed`、`journal_read_failed`、`write_failed / storage_failed`、`queue_max_items` / `queue_max_bytes` 等）。
- **`startup.jsonl`**：记录每次拉起 Loom 的启动阶段诊断，以及托管子进程 `pid` 与 `service.log` 的 `outputOffset`；数据目录不可写时回退写入 `~/.context-loom-startup.jsonl`。
- **轮转与脱敏**：JSONL 日志异步批量追加，约 2 MiB 轮转并保留 `.1`；积压超限时优先保证代理转发并用 `log_dropped` 报告丢弃数。仅记录固定白名单元数据，不保存正文、认证头、完整上游地址或原始堆栈。
- **`service.log`**：保存托管子进程原始输出；每次启动前在 POSIX 系统收紧权限为 `0600`，达到 2 MiB 轮转为 `service.log.1`（分享前请自行检查是否含本地路径或堆栈）。

### 启动失败与直连诊断阶段

- 启动失败只记一条可核实原因的事件：前置探针遇到外来服务记 `stage=probe / reason=port_occupied`；绑定失败记 `stage=bind / reason=port_occupied`；目录锁占用记 `stage=directory_locked / reason=directory_locked`（错误码 `LOOM_DIRECTORY_LOCKED`）；读取 `LOOM_PORT`/`LOOM_URL` 非法记 `stage=configuration`（`invalid_port` / `invalid_address`）。
- 托管子进程通过独立 IPC 仅报告绑定和目录锁失败；回环 TCP 探测超时时仍允许子进程尝试实际绑定，失败记录附带 `listenProbe`。
- Pi 扩展因服务未就绪或本地连接被拒绝改走直连时，写一条 `request_bypassed`（`source=transport`，带 `piRequestId` 与原因）并在终端即时提示。
- 网页保留最近 20 种告警及淘汰计数，支持在顶部警告横幅手动「清空提示」（清空当前累积告警而不影响 `service.log` 和仍在进行中的存储状态告警）；记录可能缺失时提示 `loom logs` 命令与日志路径。
