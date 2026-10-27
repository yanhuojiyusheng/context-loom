# Context Loom

面向 AI agent 的本地上下文查看与管理工具，先支持 pi。当前实现 OpenAI Chat Completions HTTP 代理：保持流式转发，响应结束后保存请求、实际转发内容、原始响应及解析后的模型消息。

## 开发与运行

需要 Node.js 24+、pnpm 11。

```sh
pnpm install --frozen-lockfile
pnpm start
```

默认监听 `http://127.0.0.1:18900`，记录写入当前工作目录下 `.context-loom/`（已忽略）。可通过 `LOOM_PORT`、`LOOM_DATA_DIR` 改变端口和存储位置。

代理入口为 `/proxy/<encodeURIComponent(上游 base URL)>/chat/completions`。上游 base URL 包含原本的 `/v1` 等前缀，不包含 `/chat/completions`；不支持带凭据、查询参数或 fragment 的 URL。

`x-loom-session` 关联会话，`x-loom-branch` 记录 pi 分支位置；这两个头不会传给上游。没有会话标识的请求各自独立，不猜测归属。

## 存储与边界

- 认证请求头仅用于转发，不落盘。消息正文与响应原文会保存：用户或工具放进正文的敏感内容也会保留。
- 每个请求单独原子写入 JSON；写入失败不阻塞模型响应，`GET /api/status` 返回记录缺失警告。进程退出前仍在写入的记录可能丢失；警告只保留在当前进程内。
- `GET /api/requests` 列出请求，`GET /api/requests/:id` 查看，`DELETE /api/requests/:id` 手动删除。删除一条请求不会清除其他请求快照中重复出现的历史文本。
- 单次请求最大 32 MiB，超限返回 413；响应继续完整转发，但只捕获前 32 MiB，超限明确标记残缺。上游闲置超时为 5 分钟。
- 目前仅支持 Chat Completions JSON/SSE，不支持 Responses、Anthropic、WebSocket 或压缩编码响应。覆盖模型请求中的内容，不捕获 pi 的本地 UI 操作或未发送给模型的日志。
- 编辑、压缩和其他 agent 接入尚未实现。记录中保留 `request` 和 `forwardedRequest`，本阶段两者相同。

## 检查

```sh
pnpm typecheck
pnpm test
pnpm lint
```

测试使用本地模拟上游，不需要真实模型或密钥。
