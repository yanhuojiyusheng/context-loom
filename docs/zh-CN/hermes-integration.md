# Hermes Agent 接入说明

[English](../hermes-integration.md) | **简体中文**

本文介绍 Context Loom 的原生 `hermes_sdk` Python 插件（`extensions/hermes/`）、基于 `middleware.llm_request` 的非破坏性上下文编辑、只读 SQLite 历史会话同步、回收站 7 天延迟联动 `hermes sessions delete` 清理机制，以及 Hermes Marketplace 打包说明。

相关文档：[Pi 接入、离线补录与历史同步](pi-integration.md) · [DeepSeek Harness（DSH）接入说明](dsh-integration.md) · [代理协议、API 与存储安全边界](proxy-and-storage.md)

## 安装与卸载

Context Loom 在仓库 `extensions/hermes/` 中提供零第三方依赖的 `hermes_sdk` Python 插件，与本地 Context Loom 服务（`loom`）协同工作。

- **通过 Hermes Marketplace 安装**（上架后推荐）：

  ```sh
  hermes plugins install context-loom --enable
  ```

- **在网页设置页一键接入**：启动 Context Loom（`loom`），打开 **设置 → Agent 接入**，在 **Hermes Agent** 卡片点击 **一键接入**。Loom 会将受管插件文件复制到 `~/.hermes/plugins/context-loom` 并执行 `hermes plugins enable context-loom`。
- **在 Hermes 中校验插件状态**：

  ```sh
  hermes plugins validate extensions/hermes --require-sdk
  hermes loom
  ```

- **卸载**：

  ```sh
  hermes plugins remove context-loom
  ```

  若通过 **设置 → Agent 接入** 接入，点击 **断开接入** 会禁用插件并仅清理 Loom 受管目录（不会删除通过 Marketplace 或手动安装的插件目录）。`~/.context-loom/` 中的历史记录均会保留。

## 实时捕获与非破坏性上下文编辑

- **SDK 中间件 + 生命周期钩子**：插件注册 `middleware.llm_request` 与 6 个观察钩子（`post_api_request`、`api_request_error`、`pre_auxiliary_call`、`post_auxiliary_call`、`subagent_start`、`on_session_finalize`）。由于在 Hermes SDK 层捕获，天然兼容所有模型提供商（包括 OAuth、自定义网关和 Bedrock），无需修改上游凭证或 Base URL。
- **非破坏性上下文编辑**：每次直连模型请求发出前，`middleware.llm_request` 会以短超时（默认 `1000 ms`）调用 `POST http://127.0.0.1:<port>/api/agents/hermes/rewrite`。当当前会话应用了 Context Loom 编辑规则时，插件返回仅包含 Hermes 允许字段的 `ReplaceRequest`，不改动 `state.db`；原始请求与实际转发版本会同时落库以便对比。
- **严格 fail-open 与仅限回环通信**：Python 客户端仅使用标准库 `http.client`，严格限定 `http://127.0.0.1:<port>` 与 `http://localhost:<port>` 并拒绝一切远程地址。Context Loom 离线或超时时触发 5 秒熔断退避，不阻塞 Hermes 正常对话。
- **代理去重**：如果同时使用 `loom wrap hermes` 或将模型端点指向 `/proxy/@hermes/<encodedUpstream>`，`middleware.llm_request` 会识别回环 `/proxy/` 路由，附加 Hermes 路由白名单允许的插件归属头（`x-context-loom-client`、`x-context-loom-session-id`、`x-context-loom-turn-id`、`x-context-loom-request-id` 与 `x-hermes-request-id`），并跳过重复的 SDK 上报。
- **Token 口径对齐**：Hermes 上报的 `input_tokens` 仅包含未命中缓存的输入 Token，与 `cache_read_tokens`、`cache_write_tokens` 分列。Context Loom 会统一换算为 OpenAI 兼容总输入 `prompt_tokens = input_tokens + cache_read_tokens + cache_write_tokens`，保证缓存命中率与费用统计准确。

## 命令与插件配置

- **`/loom`**（会话内斜杠命令）：探测本地 Context Loom 服务状态，显示上下文编辑与辅助调用捕获开关，并给出当前会话的面板直达链接。
- **`hermes loom [--url <url>]`**（终端 CLI 命令）：在终端检查本地 Context Loom 连接状态。

可在 `~/.hermes/config.yaml` 的 `plugins.entries.context-loom.settings` 下按需调整以下选项：

| 配置项                | 默认值                   | 说明                                                                    |
| --------------------- | ------------------------ | ----------------------------------------------------------------------- |
| `loom_url`            | `http://127.0.0.1:18900` | 本地 Context Loom 的回环 HTTP 地址（也支持 `LOOM_URL` 环境变量）        |
| `enable_context_edit` | `true`                   | 是否在 `middleware.llm_request` 中应用 Context Loom 会话上下文编辑      |
| `capture_auxiliary`   | `true`                   | 是否捕获辅助模型调用（如 `context_compression`、`title_generation` 等） |
| `rewrite_timeout_ms`  | `1000`                   | 同步改写超时（毫秒，`50`–`2000`，超时自动跳过不影响模型请求）           |

## 只读历史同步与统一回收站

- **多 Profile 只读 SQLite 同步**：Context Loom 以严格只读模式（`{ readOnly: true }`）读取 `$HERMES_HOME/state.db`（默认 `~/.hermes/state.db`，Windows 默认 `%LOCALAPPDATA%/hermes/state.db`）、`$HERMES_HOME/profiles/*/state.db` 下所有 Profile 以及 `LOOM_HERMES_SESSION_DIRS` 指定的额外目录，绝不直接写入或删除 `state.db` 中的任何行。
- **轮次还原**：历史会话会完整还原系统提示词（支持 `system_prompts` 哈希反查）、按时间顺序的用户/助手/工具轮次、`tool_calls`、推理块、原地压缩边界（`compacted` / `_compressed_summary`）、子代理血缘（`parent_session_id` / `_delegate_from`）以及会话级 Token 汇总。每个会话使用独立的身份指纹，其他会话写入 `state.db` 不会触发重复解析或误唤醒回收站中的会话。
- **统一回收站与延迟 CLI 删除**：
  - 在首页删除 Hermes 会话时**未勾选**同步清理本地历史：仅移入 Loom 7 天回收站，即使永久清空回收站也不会影响 Hermes 的 `state.db`。
  - **勾选**同步清理本地历史：移入 Loom 7 天回收站并标记为延迟删除（`localFileArchived.kind = "deferred"`），7 天内双击恢复无损且不改动 Hermes。
  - 在回收站中执行**永久清空**（单条、批量或 7 天自动到期）时，立即调用官方命令 `HERMES_HOME=<profileDir> hermes sessions delete <sessionId> --yes` 同步删除 Hermes 会话；若 Hermes 提示会话正忙或拒绝删除，Loom 会保留回收站条目并明确提示错误原因。
