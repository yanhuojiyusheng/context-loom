# Google Antigravity 接入说明

[English](../antigravity-integration.md) | **简体中文**

本文介绍 Context Loom 与 **Google Antigravity**（CLI `agy`、Antigravity App 2.0 及 IDE 扩展）的接入方式：覆盖三端的只读本地轨迹同步、原生生命周期钩子插件（`extensions/antigravity/`）、精确 Token 与缓存命中统计、压缩边界、子代理血缘关系，以及能力边界说明。

相关文档：[Pi 接入、离线补录与历史同步](pi-integration.md) · [Hermes Agent 接入说明](hermes-integration.md) · [OpenClaw 接入说明](openclaw-integration.md) · [代理协议、API 与存储安全边界](proxy-and-storage.md)

## 安装与卸载

Context Loom 在仓库 `extensions/antigravity/` 下提供零依赖的原生 Antigravity 插件（`plugin.json`、`hooks.json`、`hook.mjs`、`assets/logo.svg` 与 `README.md`，已通过 `agy plugin validate --strict` 严格校验）。

- **在网页设置页一键接入（推荐）**：
  1. 启动本地 Context Loom 服务（`loom` 或 `npx context-loom`）。
  2. 打开 **设置 → Agent 接入**，在 **Antigravity** 卡片点击 **一键接入**。
  3. Context Loom 会将受管插件安装到 `~/.gemini/config/plugins/context-loom/`（附带 `.context-loom-managed` 标记，绝不覆盖用户手动维护的同名插件）。Antigravity 会在下一轮对话（或重启后）自动加载该插件。
- **通过 Antigravity CLI（`agy`）直接安装**：

  ```sh
  agy plugin install https://github.com/yanhuojiyusheng/context-loom/tree/main/extensions/antigravity
  ```

- **卸载**：在 **设置 → Agent 接入** 中点击 **断开接入**（仅清理 Loom 受管目录）、运行 `agy plugin uninstall context-loom`，或手动删除 `~/.gemini/config/plugins/context-loom/`。`~/.context-loom/` 中的历史记录与 Antigravity 本地目录均不会被改动。

## 多端只读历史同步

Context Loom 以严格只读方式自动发现并解析 Antigravity 三端的本地 JSONL 会话轨迹：

- **Antigravity CLI（`agy`）**：`~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/`
- **Antigravity App（2.0）**：`~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/`
- **Antigravity IDE 扩展**：`~/.gemini/antigravity-ide/brain/<conversationId>/.system_generated/logs/`
- **自定义目录**：可通过 `ANTIGRAVITY_BRAIN_DIR` 指定覆盖目录，或通过 `LOOM_ANTIGRAVITY_SESSION_DIRS`（按系统路径分隔符分隔）追加额外扫描目录。

对于每个会话目录，Context Loom 优先读取 `transcript_full.jsonl`，不存在时自动回退至 `transcript.jsonl`：

- **逐轮精确 Token 与 Prompt Cache 命中统计**：`PLANNER_RESPONSE` 与 `CHECKPOINT` 记录了未命中缓存的 `input_tokens`、`cache_read_tokens` 和 `output_tokens`，Context Loom 会统一换算为 OpenAI 兼容总输入 `prompt_tokens = input_tokens + cache_read_tokens`，准确驱动缓存命中率与工作目录图表。
- **完整对话与工具轨迹还原**：提取 `<USER_REQUEST>` 中的干净用户输入，还原 `SYSTEM_MESSAGE`、模型回复、完整 `thinking` 推理过程、`tool_calls`、按序关联的 `GENERIC` 工具输出（含退出码与错误信息）以及 `ERROR_MESSAGE` 异常。
- **上下文压缩边界**：识别 `CHECKPOINT` 压缩节点，保留压缩调用的 Token 用量，并将后续轮次的上下文窗口重置为压缩摘要。
- **子代理血缘关系**：读取 `.system_generated/subagents/*.json`，将子代理会话关联到 `parentSession`，附带子代理角色名称，并从 `workspaceUris` 推断工作目录 `cwd`。

## 准实时生命周期钩子（`hooks.json`）

内置 Antigravity 插件在插件根目录的 `hooks.json` 中注册了三个轻量、严格 fail-open 的 `command` 钩子：

- **`SessionStart`**：向 `POST http://127.0.0.1:<port>/api/agents/antigravity/hook` 上报 `conversationId`、`cwd`、`workspacePaths`、`transcriptPath` 与 `modelName`。Context Loom 会持久化会话的工作目录映射（`antigravity-meta.json`），重启后依然支持精确工作目录筛选。
- **`PostInvocation`** 与 **`Stop`**：触发防抖的定向增量同步，每轮模型调用结束后很快刷新网页看板。
- **严格 fail-open 与仅限回环通信**：`hook.mjs` 仅允许访问 `http://127.0.0.1:<port>` 或 `http://localhost:<port>`（支持回环 `LOOM_URL`），超时 1.2 秒，任何异常下均输出 `{}` 并以状态码 `0` 退出，绝不影响 Antigravity 正常对话。

## 支持能力与边界

- **支持的能力**：首页统一汇总与 Agent 筛选、工作目录联动总览图表、逐轮精确输入/输出/缓存命中 Token 统计、完整 Thinking 与工具调用查看、逐轮 Diff、压缩边界、子代理谱系，以及 Antigravity CLI 会话的 7 天统一回收站联动删除。
- **7 天延迟回收站清理（`agy conversations clean`）**：将 Antigravity CLI 会话移入 Context Loom 回收站时不会立即修改 `~/.gemini/antigravity-cli/`，7 天内可在回收站随时无损恢复；只有在**彻底清空回收站**或 **7 天保留期到期**时，才会调用官方 CLI 同步删除本地会话：

  ```sh
  agy conversations clean --yes <conversationId>
  ```

  若该会话已在本地被删除，则按幂等成功处理；若 `agy` 不可用或执行失败，条目会安全留在回收站并展示错误原因。Antigravity App 2.0（`~/.gemini/antigravity/`）与 IDE（`~/.gemini/antigravity-ide/`）会话不受 `agy conversations clean` 管理，本地文件保持只读（可仅移入 Loom 回收站或在对应客户端内删除）。
- **官方托管模型的边界**：Google Antigravity 官方内置模型（Gemini Neon、Helium、Carbon、Hydrogen 等）不走本地 HTTP 代理也不提供请求重写中间件，因此 Context Loom **不支持**对 Antigravity 会话执行代理侧上下文编辑，也**无法**获取隐藏的内置系统提示词或全量工具 JSON Schema。
