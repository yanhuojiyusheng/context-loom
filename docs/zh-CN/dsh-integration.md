# DeepSeek Harness（DSH）接入说明

[English](../dsh-integration.md) | **简体中文**

本文说明 Context Loom 针对 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 提供的 Cordis 组合包（bundle），涵盖无需改动 DSH 端点配置的透明代理拦截、wire 扩展字段处理、配置项以及当前边界。

相关文档：[Pi 接入、离线补录与历史同步](pi-integration.md) · [代理协议、API 与存储安全边界](proxy-and-storage.md)

## 安装与卸载

Context Loom 在同一个 npm 包内同时提供 Pi 扩展与 DSH 组合包（通过 `dsh.bundle` 指向 `cordis.patch.yml`），不引入任何 `@deepseek-ai/*` 运行时依赖。

- **在网页端一键接入**：打开 **设置 → Agent 接入**，可自动检测本机已安装的 Pi 与 DSH，并按 DSH profile（`web`、自定义 profile 或已初始化的 `desktop`）一键接入或断开。

- **安装到 DSH profile**（以 `web` 或自定义 profile 为例）：

  ```sh
  dsh plugin --profile web add context-loom
  ```

- **从本地源码工作区安装**（开发调试）：

  ```sh
  pnpm build
  dsh plugin --profile web add link:/path/to/context-loom
  ```

- **核对组合后的配置层**：

  ```sh
  dsh --profile web --dump-config
  ```

- **卸载**：

  ```sh
  dsh plugin --profile web remove context-loom
  ```

  移除组合包不会删除 `~/.context-loom/` 中已经保存的历史记录。

## 透明代理拦截与直连回退

- Cordis 插件仅声明强依赖 `inject = ['llm']`，可在 `web`、`desktop`、`headless`、`acp`、`sdk` 及精简 profile 中直接激活。
- 插件以 `{ global: true }` 挂载 `llm/stream` waterfall 监听器，覆盖主会话、隔离的 Agent Preset 与子代理，并通过 `AsyncLocalStorage` 在异步迭代全过程中绑定本次调用的元信息（`sessionId`、`provider`、`cwd`、会话标题、`purpose`、`origin`、`parentSession`）。
- 插件不要求用户修改 `baseURL`（避免破坏 `deepseek-account` 的 origin 校验及 `dsh_session_log` 的目标域名校验），而是在 `globalThis.fetch` 层仅拦截匹配支持的推理 `POST` 端点（`/messages`、`/chat/completions`、`/responses`、`/interactions`、`/interactions:createPerUserQuota`，且不含 URL query 参数），将其透明重写为 `http://127.0.0.1:<端口>/proxy/<编码后的上游地址><端点>`。
- 非推理请求（`/v1/files` 图片上传、`/models` 模型发现、OAuth、遥测、`web_fetch`、MCP 及带 query 参数的端点）全部原样放行。
- **自动直连回退**：当 Loom 服务未启动、本机探活失败或发生 `ECONNREFUSED` 连接拒绝时，插件立即将未改动的原始请求（不含任何 `x-loom-*` 头）直发原上游，并在后台按 5 秒冷却间隔尝试恢复服务。
- **干净的 HMR 与卸载**：`fetch` 拦截器与 `llm/stream` 监听器收敛在同一个 `ctx.effect()` 处置器内，支持在 DSH 插件页随时关闭或通过 HMR 热重载且无残留。

## Wire 扩展、诊断响应头与界面元信息

- **透传诊断响应头**：代理层将 `x-ds-trace-id`、`x-ds-request-id`、`x-deepseek-request-id`、`x-request-id` 与 `request-id` 透传回 DSH，确保 DSH 日志完整保留服务商请求与追踪 ID。
- **`dsh_session_log` 与 `dsh_plugin_packages`**：发往上游的请求体始终保持字节级原样（即使启用了代理侧上下文编辑改写 `messages` 或 `tools`）。写入 SQLite 前，Context Loom 会把 `dsh_session_log` 替换为轻量摘要对象（`__loomOmitted`、`version`、`sessionFormatVersion`、`afterSeq`、`throughSeq`、`eventCount`、`approxBytes`），避免每次请求把数 MiB 的增量会话日志重复灌入数据库或污染 Diff。原始请求文本 Diff 也会自动忽略 `dsh_session_log` 与 `dsh_plugin_packages`。
- **Messages 扩展块支持**：网页端将 DSH 对话中段系统消息里的 `tool_addition` / `tool_removal` 渲染为「工具变更」块，清晰展示 Anthropic Files API 图片引用（`source.type = "file"`、`file_id`），并保留工具定义中的 `defer_loading` 标记。
- **会话归属标识**：来自 DSH 的请求带有 `client: "dsh"`（以及可选的 `purpose`、`origin`、`parentSession`）。首页会展示 `DSH` 角标、不再误标「无 Pi 历史」、在「子代理 / 自动」快捷筛选中识别 DSH 子代理会话，且不对 DSH 会话触发 Pi 磁盘历史扫描。

## 斜杠命令（`/loom`）

当 profile 挂载了 DSH 的 `commands` 服务时，插件会自动注册 `/loom` 命令：

- `/loom` 或 `/loom status`：查看本地 Loom 服务状态、代理状态与当前 DSH 会话的面板直达链接。
- `/loom open`：启动或复用 Loom 服务，并在浏览器打开当前会话页面。
- `/loom start` / `/loom stop` / `/loom restart`：启停或重启本地后台 Loom 服务。
- `/loom help`：查看命令用法。

## 在 `cordis.patch.yml` 中配置

插件默认读取 `LOOM_URL` / `LOOM_PORT` 与 `LOOM_DATA_DIR`（缺省为 `http://127.0.0.1:18900` 与 `~/.context-loom`）。如需按 DSH profile 单独覆盖，可在 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 中配置：

```yaml
- id: context-loom
  config:
    enabled: true
    autoStart: true
    includeAuxiliary: true
    baseUrl: http://127.0.0.1:18900
    dataDir: /path/to/custom-loom-data
```

| 字段               | 默认值                                | 说明                                                                |
| ------------------ | ------------------------------------- | ------------------------------------------------------------------- |
| `enabled`          | `true`                                | 开关透明代理捕获（关闭后 `/loom` 命令仍可用）                       |
| `autoStart`        | `true`                                | 服务不可达时自动在后台拉起 Loom 服务                                |
| `includeAuxiliary` | `true`                                | 是否捕获带 `purpose` 的辅助调用（如 `compaction`、`session-title`） |
| `baseUrl`          | `LOOM_URL` / `http://127.0.0.1:18900` | 本地回环地址，仅允许 `http://127.0.0.1:<端口>`                      |
| `dataDir`          | `LOOM_DATA_DIR` / `~/.context-loom`   | 校验服务身份与存放记录的数据目录                                    |

## 当前边界

- **实时请求前上下文预览**：DSH 当前使用已捕获请求作为对话、Diff 与上下文编辑基线；对标 Pi Current 的 DSH 请求前实时视图留待后续阶段实现。
- **协议覆盖**：支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages（含 `deepseek-official` 与 `deepseek-account`）以及 Google Interactions；`google-generative-ai`（`:streamGenerateContent`）与带 URL query 参数的端点当前自动直连原上游。
- **DSH 本地会话文件**：Context Loom 不会读取、同步或删除 `$DSH_HOME/sessions/` 下的文件；在 Loom 中删除 DSH 会话仅移除 Loom 自身记录的请求数据。
