# Codex CLI 接入说明

[English](../codex-integration.md) | **简体中文**

Context Loom 通过本地 HTTP 代理路由（`~/.codex/config.toml` 或 `loom wrap codex`）、受管的 fail-open `SessionStart` 钩子、只读本地历史同步以及统一 7 天回收站机制接入 **OpenAI Codex CLI**（`openai/codex`）。

## 接入方式

Codex CLI 目前没有支持阻塞改写模型请求的进程内插件钩子（`PreModelRequest` 与 `PostModelRequest` 均为异步只读观察钩子），因此 Context Loom 提供两种清晰的代理路由接入方式：

### 方式一：设置页一键接入（持久生效）

1. 启动 Context Loom（`loom` 或 `npx context-loom`），打开 **设置 → Agent 接入**。
2. Context Loom 会自动检测 `PATH` 中的 `codex` 以及 `$CODEX_HOME`（默认 `~/.codex`）。
3. 点击 **Codex CLI** 卡片上的 **一键接入**。

接入后，Context Loom 会执行以下操作：

- 在不读取、不保存任何密钥或 Token 内容的前提下自动识别上游地址：
  - **ChatGPT 账号登录（`auth.json` OAuth）**：路由至 `http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Fchatgpt.com/backend-api/codex`（保留末尾 `/backend-api/codex` 路径以满足 Codex 后端路由校验）。
  - **OpenAI API Key**：路由至 `http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Fapi.openai.com%2Fv1`。
  - **自定义 `model_provider`**：改写 `[model_providers.<id>].base_url` 并设置 `supports_websockets = false`。
- 在 `[features]` 下设置 `responses_websockets = false` 与 `responses_websockets_v2 = false`，强制走标准 HTTP SSE `/responses`，避免 WebSocket 失败回退延迟，并确保完整捕获与代理侧无损上下文编辑可用。
- 在 `$CODEX_HOME/hooks.json` 写入一条受管的 fail-open `SessionStart` 命令钩子（保留你原有的所有自定义钩子），启动 `codex` 时自动拉起本地 Context Loom 服务。
- 将不含密钥的回滚状态写入 `$CODEX_HOME/.context-loom-codex.json`；点击 **断开接入** 会无痕还原原有 `config.toml` 配置项并仅移除受管的 Context Loom 钩子条目。

> [!NOTE]
> 如果你的 `config.toml` 已经手动指向 Context Loom（且不存在 `.context-loom-codex.json`），设置页会标记为 **Codex 手动配置**，绝不覆盖或删除你的自定义配置。

### 方式二：零侵入启动包裹（`loom wrap codex`）

如果只想单次抓取某个 Codex 会话，不想改动 `~/.codex/config.toml` 或 `hooks.json`：

```sh
loom wrap codex
loom wrap codex exec "summarize the test failures"
loom wrap --upstream https://relay.example.com/v1 codex
```

`loom wrap codex` 会自动拉起 Context Loom、识别当前上游（或使用 `--upstream` 指定的地址），并在启动 `codex` 时自动前置注入 `-c` 参数（`-c openai_base_url="..." -c features.responses_websockets=false -c features.responses_websockets_v2=false`，自定义 provider 则注入 `model_providers.<id>.base_url`），同时注入 `OPENAI_BASE_URL` 兼容旧版。加上 `--no-start` 可在 Loom 未运行时直接无代理运行 `codex`。

## 协议兼容与会话归属

- **压缩请求体解压**：Codex CLI 默认对 HTTP `/responses` 请求体启用 `Content-Encoding: zstd`（或 `gzip`）压缩。Context Loom 使用 Node 24 内置 `node:zlib` 解压 `zstd`、`gzip`、`deflate` 与 `br` 请求体（带 32 MiB 解压体积上限保护）；未启用上下文编辑时原样透传原始压缩字节，应用编辑改写后则移除 `content-encoding` 并转发改写后的 UTF-8 JSON。
- **原生会话与子代理关联**：代理层会自动提取 Codex 原生的 `session_id`、`x-codex-turn-metadata`、`x-codex-parent-thread-id`、`x-openai-subagent` 与 `prompt_cache_key`，让实时抓包记录与本地磁盘历史无缝归并到同一会话并标注子代理来源。
- **隐私边界**：鉴权请求头与 ChatGPT/API Token 仅原样转发给上游，绝不落盘到 SQLite。

## 只读历史同步与统一回收站

Context Loom 会以只读方式同步 `$CODEX_HOME`（默认 `~/.codex`）以及 `LOOM_CODEX_SESSION_DIRS` 中额外配置的目录：

- **Rollout JSONL（`sessions/**/rollout-*.jsonl` 与 `archived_sessions/rollout-*.jsonl`）**：解析 `session_meta`、`turn_context`、`response_item`（`message`、`reasoning`、`function_call`、`function_call_output`、`custom_tool_call`、`custom_tool_call_output`、`local_shell_call`）、`token_count`、`token_usage_record` 与 `compacted` 记录。
- **SQLite 元数据增强与分页历史**：只读读取 `$CODEX_HOME/state_5.sqlite`（`threads` 与 `thread_spawn_edges`）补充自定义会话名、标题、归档状态和子代理关系；若会话已迁移为无 JSONL 的分页存储，则自动回退读取 `$CODEX_HOME/thread_history_1.sqlite`（`thread_items`）并自动去重。
- **延迟 7 天回收站清理**：将 Codex 会话移入 Loom 回收站时绝不直接删除 rollout 文件（避免 `state_5.sqlite` 残留失效路径导致 Codex 报错），回收站内恢复即时且无损；彻底清空回收站或 7 天到期时调用官方命令清理：

```sh
CODEX_HOME=<codex-home> codex delete --force <session-id>
```

若该会话已在 Codex 中提前删除，Loom 会按幂等成功处理；若 CLI 执行失败或 `PATH` 中找不到 `codex`，条目会保留在回收站中并展示具体错误。

## 已知限制

- **企业管控策略**：若 Codex 受企业 `requirements.toml` 管控并锁定了 `openai_base_url` 或 `model_providers`，Codex 会忽略本地代理覆盖。
- **自定义端点下的内置特性**：当 `openai_base_url` 指向本地回环代理而非默认官方地址时，Codex 的部分自动审批评审特性（如 Guardian 自动评审）可能退回到常规人工审批提示。
