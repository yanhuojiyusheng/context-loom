# Google Antigravity 接入说明

[English](../antigravity-integration.md) | **简体中文**

本文介绍 Context Loom 与 **Google Antigravity**（CLI `agy`、Antigravity App 2.0 及 IDE 扩展）的接入方式：覆盖三端的只读本地轨迹同步、原生生命周期钩子插件（`extensions/antigravity/`）、精确 Token 与缓存命中统计、压缩边界、子代理血缘关系，以及能力边界说明。

相关文档：[Pi 接入、离线补录与历史同步](pi-integration.md) · [Hermes Agent 接入说明](hermes-integration.md) · [OpenClaw 接入说明](openclaw-integration.md) · [代理协议、API 与存储安全边界](proxy-and-storage.md)

## 安装与卸载

Context Loom 在仓库 `extensions/antigravity/` 下提供零依赖的原生 Antigravity 插件（`plugin.json`、`hooks.json`、`hook.mjs`、`loom.mjs`、`README.md` 及全局独立命令 `skills/loom/SKILL.md`）。

- **在网页设置页一键接入（推荐）**：
  1. 启动本地 Context Loom 服务（`loom` 或 `npx context-loom`）。
  2. 打开 **设置 → Agent 接入**，在 **Antigravity** 卡片点击 **一键接入**。
  3. Context Loom 会将受管插件安装到 `~/.gemini/config/plugins/context-loom/`，并将无前缀的 `/loom` 独立命令安装到 `~/.gemini/config/skills/loom/`（两者均带 `.context-loom-managed` 标记，绝不覆盖用户手动维护的同名插件或 Skill）。Antigravity 会在下一轮对话（或重启后）自动加载该插件。
- **手动安装**：

  ```sh
  mkdir -p ~/.gemini/config/plugins/context-loom ~/.gemini/config/skills/loom
  cp extensions/antigravity/{plugin.json,hooks.json,hook.mjs,loom.mjs,README.md} ~/.gemini/config/plugins/context-loom/
  cp extensions/antigravity/skills/loom/SKILL.md ~/.gemini/config/skills/loom/
  ```

- **卸载**：在 **设置 → Agent 接入** 中点击 **断开接入**（仅清理 Loom 受管的插件与 Skill 目录），或手动删除 `~/.gemini/config/plugins/context-loom/` 与 `~/.gemini/config/skills/loom/`。`~/.context-loom/` 中的历史记录与 Antigravity 本地目录均不会被改动。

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

内置 Antigravity 插件在插件根目录的 `hooks.json` 中注册了四个轻量、严格 fail-open 的 `command` 钩子：

- **`PreInvocation`**：在每轮首调（`invocationNum === 0`）且用户输入 `/loom` 时，于调用模型前本地执行 `loom.mjs`，通过 `metadata.user_markdown` 直接内联展示结果并返回 `terminationBehavior: "terminate"`，**零模型调用、零 Token 消耗**；普通对话立即返回 `{}`。
- **`SessionStart`**：向 `POST http://127.0.0.1:<port>/api/agents/antigravity/hook` 上报 `conversationId`、`cwd`、`workspacePaths`、`transcriptPath` 与 `modelName`。Context Loom 会持久化会话的工作目录映射（`antigravity-meta.json`），重启后依然支持精确工作目录筛选。
- **`PostInvocation`** 与 **`Stop`**：触发防抖的定向增量同步，每轮模型调用结束后很快刷新网页看板。
- **严格 fail-open 与仅限回环通信**：`hook.mjs` 仅允许访问 `http://127.0.0.1:<port>` 或 `http://localhost:<port>`（支持回环 `LOOM_URL`），超时 1.2 秒，任何异常下均输出 `{}` 并以状态码 `0` 退出，绝不影响 Antigravity 正常对话。

## 斜杠命令（`/loom`）

一键接入会自动安装全局独立 Skill `~/.gemini/config/skills/loom/SKILL.md`，因此在 `/` 菜单中直接显示为无前缀的 `/loom`，同时由 `PreInvocation` 钩子在本地直接执行而不触发模型回复：

- **`/loom`** 或 **`/loom status`**：检查本地 Context Loom 服务状态、同步当前会话，并输出当前会话直达链接（`http://127.0.0.1:18900/?session=<conversationId>`）。
- **`/loom open`**：立即同步当前会话并在浏览器中打开（或输出直达链接）。
- **`/loom sync`**：立即触发一次 Antigravity 本地轨迹同步。
- **`/loom start`** / **`/loom stop`** / **`/loom restart`**：通过本地 `loom` CLI 启动、停止或重启后台服务。
- **`/loom help`**：显示 `/loom` 支持的子命令说明。

## 支持能力与边界

- **支持的能力**：首页统一汇总与 Agent 筛选、工作目录联动总览图表、逐轮精确输入/输出/缓存命中 Token 统计、完整 Thinking 与工具调用查看、逐轮 Diff、压缩边界、子代理谱系以及仅在 Context Loom 内部生效的只读回收站隐藏。
- **官方托管模型的边界**：Google Antigravity 官方内置模型（Gemini Neon、Helium、Carbon、Hydrogen 等）不走本地 HTTP 代理也不提供请求重写中间件，因此 Context Loom **不支持**对 Antigravity 会话执行代理侧上下文编辑，**无法**获取隐藏的内置系统提示词或全量工具 JSON Schema，且绝不会修改或删除 `~/.gemini/antigravity*` 下的本地文件。
