# OpenCode 接入说明

[English](../opencode-integration.md) | **简体中文**

本文介绍 Context Loom 的原生 OpenCode V2 服务端插件（`extensions/opencode/`，通过 `context-loom/server` 子导出提供）、基于 `session.hook("model.request")` 的流式代理捕获与非破坏性上下文编辑、只读 SQLite 历史会话同步（兼容 V2 `session_v2` 与旧版 V1 `session` 双表结构），以及回收站 7 天延迟联动 `opencode session delete --standalone` 清理机制。

相关文档：[Pi 接入、离线补录与历史同步](pi-integration.md) · [DeepSeek Harness（DSH）接入说明](dsh-integration.md) · [Hermes Agent 接入说明](hermes-integration.md) · [代理协议、API 与存储安全边界](proxy-and-storage.md)

## 安装与卸载

Context Loom 通过 `package.json` 的 `./server` 子导出（`extensions/opencode.js`）提供零外部依赖的 OpenCode V2 服务端插件，与 Pi（`pi.extensions`）及 DeepSeek Harness（根导出 `.`）完全隔离、互不冲突。

- **通过 OpenCode CLI 安装**（发版后推荐）：

  ```sh
  opencode plugin add context-loom
  ```

  或在 `~/.config/opencode/opencode.jsonc` 的 `plugins` 中手动添加 `"context-loom"`：

  ```jsonc
  {
    "plugins": ["context-loom"]
  }
  ```

- **在网页设置页一键接入**：启动 Context Loom（`loom`），打开 **设置 → Agent 接入**，在 **OpenCode** 卡片点击 **一键接入**。Loom 会在 `~/.config/opencode/plugins/context-loom.js` 写入受管入口文件（不修改 `opencode.jsonc`），OpenCode 会自动监听并热重载 `plugins/` 目录。
- **卸载**：

  ```sh
  opencode plugin remove context-loom
  ```

  若通过 **设置 → Agent 接入** 接入，点击 **断开接入** 仅删除 `~/.config/opencode/plugins/context-loom.js` 受管文件（不会改动 `opencode.jsonc` 或未受管文件）。`~/.context-loom/` 中的历史记录均会保留。

## 实时捕获与非破坏性上下文编辑

- **原生 `model.request` 路由**：插件注册 `ctx.session.hook("model.request")`（零请求体拷贝，完整保留流式输出），将 `event.baseURL` 改写为 `http://127.0.0.1:<port>/proxy/@opencode/<encodeURIComponent(原 baseURL)>`，并附加 `x-loom-client: opencode`、`x-loom-session`、`x-loom-provider`、`x-loom-cwd`、`x-loom-session-name`、`x-loom-purpose`（用于 `compaction`、`title`、`generate`）及子代理血缘头 `x-loom-origin: subagent` / `x-loom-parent-session`。
- **完整代理侧上下文编辑**：OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 与 Google Interactions 请求均直走 Context Loom 本地 HTTP 代理，开箱支持草稿编辑、原版/改写版 Diff 与缓存影响预览，且绝不写回 OpenCode 的 `opencode.db`。其余端点（如 `/models` 或 Gemini `generateContent`）由代理透明透传。
- **WebSocket 自动回退**：OpenCode 中默认尝试 WebSocket 长连接的路线在指向本地 HTTP 代理时，会自动回退至 HTTP SSE，确保每轮请求均能被完整捕获和编辑。
- **严格 fail-open 与 Bun 兼容自动拉起**：每次改写 `event.baseURL` 前，插件都会基于短 TTL 缓存校验本地 Loom 存活状态；Loom 未启动或停止时直接放行直连上游，绝不阻断 OpenCode 对话。在 OpenCode 的 Bun 运行时内开启 `autoStart` 时，Loom 会自动定位 `PATH` 上的 `node` 来启动后台服务。

## 命令与插件配置

- **`/loom [status|open|start|stop|restart|help]`**：通过 `ctx.command.transform` 注册，可在会话内查看状态、启停本地服务或打开当前会话面板，并以 `resume: false` 写入提示消息，不触发多余的模型回复。

可在 `opencode.jsonc` 中使用对象写法按需调整插件选项：

```jsonc
{
  "plugins": [
    {
      "package": "context-loom",
      "options": {
        "enabled": true,
        "autoStart": true,
        "includeAuxiliary": true,
        "baseUrl": "http://127.0.0.1:18900"
      }
    }
  ]
}
```

| 配置项             | 默认值                   | 说明                                                                      |
| ------------------ | ------------------------ | ------------------------------------------------------------------------- |
| `enabled`          | `true`                   | 是否启用 `model.request` 代理路由改写                                     |
| `autoStart`        | `true`                   | 本地 Context Loom 服务未运行时是否自动后台拉起                            |
| `includeAuxiliary` | `true`                   | 是否同时捕获 OpenCode 辅助模型请求（`compaction`、`title`、`generate`）   |
| `baseUrl`          | `http://127.0.0.1:18900` | 本地回环 HTTP 地址（仅允许 `127.0.0.1` 或 `localhost`，忽略一切远程地址） |
| `dataDir`          | `~/.context-loom`        | 覆盖探活与自动拉起时校验的 Context Loom 数据目录                          |

## 只读历史同步与统一回收站

- **V2 与 V1 双 Schema 只读 SQLite 同步**：Context Loom 以严格只读模式（`{ readOnly: true }`）读取 `$XDG_DATA_HOME/opencode/opencode.db`（默认 `~/.local/share/opencode/opencode.db`）、同目录 channel 数据库（`opencode-*.db`）、`OPENCODE_DB` 以及 `LOOM_OPENCODE_SESSION_DIRS` 指定的额外目录。同时支持 OpenCode V2（`session_v2`、`session_message`、`session_part`）与旧版 V1（`session`、`message`、`part`）表结构，同库共存时自动以 `session_v2` 去重。
- **轮次还原**：历史会话会完整还原按时间顺序的用户/助手/工具轮次、分表存储的 `session_part` 推理块与工具调用/结果、压缩边界、子代理血缘（`parent_id`）及 OpenCode Token 汇总（`input`、`output`、`reasoning`、`cache.read`、`cache.write`）。单会话独立指纹保证其他会话写入不会触发重解析或误唤醒回收站中的会话。
- **统一回收站与延迟 CLI 删除**：
  - 在首页删除 OpenCode 会话时**未勾选**同步清理本地历史：仅移入 Loom 7 天回收站，即使永久清空回收站也不会影响 `opencode.db`。
  - **勾选**同步清理本地历史：移入 Loom 7 天回收站并标记为延迟删除（`localFileArchived.kind = "deferred"`），7 天内双击恢复无损且不改动 OpenCode。
  - 在回收站中执行**永久清空**（单条、批量或 7 天自动到期）时，调用官方命令 `OPENCODE_DB=<dbPath> opencode session delete <sessionId> --standalone` 彻底删除 OpenCode 会话；若删除失败，Loom 会保留回收站条目并提示原因；若已在 OpenCode 中删除，则按幂等成功处理。
