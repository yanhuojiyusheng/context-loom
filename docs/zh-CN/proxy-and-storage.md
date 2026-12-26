# 代理协议、API 与存储安全边界

[English](../proxy-and-storage.md) | **简体中文**

本文说明本地 HTTP 代理协议约定、对外 HTTP API、SQLite 存储与写入队列行为，以及安全与容量限制。

相关文档：[增量上下文存储（schema 12）](storage-incremental.md) · [schema 12 迁移与恢复](storage-migration.md) · [SQLite 日志模式（WAL + FULL）](storage-journaling.md)

## 代理入口与协议支持

- **入口格式**：`/proxy/<encodeURIComponent(上游 base URL)>` 或带 Agent 标识的 `/proxy/@<agentId>/<encodeURIComponent(上游 base URL)>`，按协议追加 `/chat/completions`、`/responses`、`/messages` 或 `/interactions`。
  - 上游 base URL 包含原本的 `/v1` 等路径前缀，不含接口后缀；编码后的 base URL 内拒绝带凭据、查询参数或 fragment。请求本身的查询参数（如 `?beta=true`）会透传到上游，但不会持久化到 SQLite。
  - 带标识的 `/proxy/@<agentId>/...` 路由在未携带 `x-loom-client` 请求头时自动将推理请求归属到 `<agentId>`（供 `loom wrap` 使用），并对非推理接口（如 `GET /v1/models`、`POST /v1/messages/count_tokens`）做透明透传且不落盘记录。
- **支持协议**：OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 与 Google Interactions 的 JSON/SSE 流式与非流式响应；不支持 WebSocket 或压缩编码响应。
  - 代理请求上游时声明不接受压缩编码；若上游仍返回压缩内容，字节照常转发，但本地记录标为残缺并提示不支持的编码。
  - 截获响应按 UTF-8 增量解码；SSE 解析兼容 CRLF、LF、单 CR 及其混用，转发与存档保持上游原始字节。
  - Responses 与 Anthropic 请求仅在查看和分词时转换展示，存储与转发保留原生请求；Anthropic 输入用量计为 `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`，缓存命中取读取用量。
- **自定义关联头**（不会转发给上游）：
  - `x-loom-session`：关联会话；无会话标识的请求默认独立记录。
  - `x-loom-branch`：记录 Pi 分支位置。
  - `x-loom-session-name`：同步会话名称；`x-loom-request-id`：关联同一次 Pi 调用。
  - 无 `x-loom-session` 的 `pi-goal` 完成审核请求，按提示词中的 `Goal id:` 归到 `audit:<goalId>` 会话，并按提示词指纹（跳过压缩提示、压缩结果与 ACP 引用标记）写入 `branch_id` 区分审核轮次。

## HTTP API 概览

- `GET /api/status`：返回服务状态、能力列表与 `storage` 写入队列计数（待写入、重试中、超时放弃、永久失败、队列满拒绝）及最近 WAL 维护采样。
- `GET /api/requests` / `GET /api/requests/:id` / `DELETE /api/requests/:id`：列出、查看与手动删除请求（删除单条请求不清除其他请求快照中复用的共享文本）。
- `GET /api/requests/diff?before=<UUID>&after=<UUID>&version=original|forwarded`：比较同会话两次请求的消息、工具引用和参数，不解压正文。
- `POST /api/pi/payload` / `GET /api/pi/payload/:key`：接收（上限 32 MiB）并读取 Pi 原始请求副本；`key` 仅接受 16 位十六进制内容哈希。
- `GET /api/sync` / `POST /api/sync`：查询 Pi 与所有已注册本地历史适配器（如 DSH）的统一同步状态，并触发全量或指定 Agent 扫描（`{"agent":"all"|"pi"|"dsh"|...}`）。
- `GET /api/pi/sync` / `POST /api/pi/sync`：查询同步状态、触发全量同步或按失败来源重试。
- `GET /api/context-presets`、`GET|PUT /api/sessions/:id/context-edit` 与 `POST /api/sessions/:id/context-edit/apply`：列出内置／自定义预设并管理上下文编辑方案。内置预设目前仅通过 API 切换（网页无切换入口）；`PUT` 接受 `{"ops":[],"presetIds":["builtin-slim-old-tools"],"apply":true}`（`apply` 可省略；省略时仅保存草稿，需再调用 `/apply` 应用）。

## 存储、队列与读取预算

- **SQLite 存储（schema 12）**：
  - 数据保存在记录目录的 `loom.sqlite` 中，使用有限深度差分快照与正文分块复用，主库及 `-wal`/`-shm` 仅当前用户可读写。
  - 使用 `WAL + FULL` 模式；每 1000 页自动 checkpoint，worker 空闲每 30 秒尝试回收 WAL，关闭时做一次有上限回收。
  - 旧 schema 0–11 必须显式离线升级：`loom storage report` / `loom storage backups` 可在线查看，`loom storage migrate` 预览后停服加 `--confirm` 完整核验并可回退升级（详见 [迁移说明](storage-migration.md)）。
- **异步写入队列**：
  - 请求开始和结束分别排队写入，转发上游不等待入库；响应解析与详情分词在后台 worker 执行。
  - 默认上限 **256 MiB**（`LOOM_QUEUE_MAX_BYTES`）与 **1024 项**（`LOOM_QUEUE_MAX_ITEMS`），均为非负十进制安全整数（设 0 拒绝所有写入，启动前生效）。
  - 仅对 SQLite `BUSY/LOCKED` 重试，入队起默认 30 秒总预算；超时、永久失败或队列满时继续转发，并在页面及 `/api/status` 按类别告警（不将未落盘写入标为已保存）。队列存于内存，强杀、断电或停机超时可能丢失尚未落盘的内容。
- **网页 API 读取预算**：
  - 默认共用 10 秒读取期限，超时返回可重试 `503`；大响应使用递归分片 JSON 编码，每片让出事件循环并检查期限。
  - Pi 历史与只读查询在独立只读 worker 执行，超时回收阻塞 worker 并取消未派发补写；首页索引重建使用独立连接，超时直接终止，不阻塞写入队列。

## 安全与容量边界

- **本地信任与认证隔离**：
  - 仅监听回环地址 `127.0.0.1`，Host 与 Origin 校验限制浏览器跨源访问；多用户主机需在系统层隔离端口。
  - 认证请求头仅用于转发，**不落盘**；消息正文与响应原文会落盘，正文中的敏感信息也会随之保存。
- **大小与超时限制**：
  - 单次请求最大 **32 MiB**，超限返回 `413`（且不消耗待认领的 Pi 原始副本）。
  - 请求体须在 **120 秒**内读完，否则返回 `408` 且不转发；上游闲置超时为 **5 分钟**。
  - 响应保持完整转发，但本地最多捕获前 **32 MiB**（超限标为残缺）；上游响应头无效时返回 `502` 并标残缺。
- **同源响应头隔离**：
  - 代理响应与网页同源，仅透传正文相关头（媒体类型、编码、长度、语言、`Retry-After`、下载文件名），统一附带 `nosniff`、`no-store` 与沙箱 CSP；`Set-Cookie`、`Location`、`Refresh`、CORS 及自定义头不会透传；非模型媒体（如 `text/html`）改标为 `text/plain`。
- **尚未实现的边界**：压缩策略和其他 agent 接入留待后续；记录已分别保留 `request` 与 `forwardedRequest`，覆盖模型请求内容但不捕获 Pi 本地 UI 操作。
