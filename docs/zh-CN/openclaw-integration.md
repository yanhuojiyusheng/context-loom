# OpenClaw 接入说明

[English](../openclaw-integration.md) | **简体中文**

Context Loom 通过零运行时依赖的原生 ESM 插件（`openclaw.plugin.json` + `dist/extensions/openclaw/plugin.js`）、本地回环改写与采集接口、只读历史同步（兼容 `sessions.json`、`.jsonl` 与 `openclaw-agent.sqlite`）以及统一的 7 天回收站机制接入 **OpenClaw**（`openclaw/openclaw`）。

## 安装与接入方式

### 方式一：在设置页一键接入（推荐）

1. 启动 Context Loom（`loom` 或 `npx context-loom`），打开 **设置 → Agent 接入**。
2. Context Loom 会自动检测 `PATH` 中的 `openclaw` 命令以及 `$OPENCLAW_STATE_DIR`（默认 `~/.openclaw`）。
3. 在 **OpenClaw** 卡片中点击 **一键接入**。

一键接入会更新 `~/.openclaw/openclaw.json`：

- 将 Context Loom 包根目录加入 `plugins.load.paths`（保留你已有的其他路径）。
- 启用 `plugins.entries["context-loom"]`，同时开启 `hooks.allowConversationAccess: true` 与 `hooks.allowModelRequest: true`，并写入本地回环地址 `config.baseUrl` 与 `config.autoStart: true`。
- 在 `~/.openclaw/.context-loom-managed.json` 记录不含密钥的回滚元数据。点击 **断开接入** 会干净移除受管路径和条目，不影响其他 OpenClaw 配置。

接入或断开后，请重载或重启 OpenClaw Gateway（`openclaw plugins reload context-loom`）使其生效。

> [!NOTE]
> 如果 `~/.openclaw/openclaw.json` 使用了 JSON5 注释/尾逗号，或插件是通过 `openclaw plugins install`（ClawHub 或 npm）手动安装的，设置页会保护现有配置，不会自动覆盖。

### 方式二：通过 OpenClaw CLI 安装（npm 或 ClawHub）

直接从 npm 安装（上架 ClawHub 后也可直接按包名安装）：

```sh
openclaw plugins install npm:context-loom --force --accept-capabilities
```

如需启用基于 `before_model_request` 的非破坏性代理侧上下文编辑，请在 `~/.openclaw/openclaw.json` 中显式授权：

```json
{
  "plugins": {
    "entries": {
      "context-loom": {
        "enabled": true,
        "hooks": {
          "allowConversationAccess": true,
          "allowModelRequest": true
        },
        "config": {
          "enabled": true,
          "baseUrl": "http://127.0.0.1:18900",
          "autoStart": true
        }
      }
    }
  }
}
```

本地源码开发联调时可使用软链安装：

```sh
openclaw plugins install --link /path/to/context-loom --force --accept-capabilities
```

## 捕获、编辑与安全边界

- **原生 `before_model_request` 改写与捕获**：开启 `hooks.allowModelRequest` 后，插件会拦截每一次嵌入式模型请求（含多轮工具循环），向本机 `POST /api/agents/openclaw/rewrite` 发送脱敏副本；仅当会话存在生效中的 Context Loom 上下文编辑时返回 `{ payload }`，不修改 OpenClaw 本地会话记录。
- **不可变字段保护**：OpenClaw 禁止在 `before_model_request` 中改动 `tools`、`tool_choice`、`toolConfig`、`functions`、`function_call`、`model`、`access_programs`、`toolChoice` 和 `generation_config.tool_choice`。Context Loom 服务端与 OpenClaw 插件双端都会在返回前校验这些字段，一旦发现变动立即拦截并原样放行。
- **只读观测兜底**：即使未开启 `allowModelRequest`，插件仍可通过 `llm_input`、`llm_output`、`model_call_started`、`model_call_ended` 以及 `subagent_spawned`/`subagent_ended` 捕获对话内容、Token 与缓存统计（`input`、`output`、`cacheRead`、`cacheWrite`、`total`）、耗时（`durationMs`、`timeToFirstByteMs`）、错误与子代理归属。
- **严格 fail-open**：所有本地回环请求均配置短超时（`rewriteTimeoutMs` 默认 `1000 ms`，`ingestTimeoutMs` 默认 `2000 ms`）、全量 `try/catch` 以及服务离线时 5 秒退避，绝不抛错或阻断 OpenClaw 正常对话。
- **回环与隐私边界**：`baseUrl` 仅允许本机回环 HTTP（`http://127.0.0.1`、`http://localhost`、`http://[::1]`）；认证请求头和密钥在落盘前自动剥离；OpenClaw 无痕（incognito）会话不会被捕获或同步。
- **原生 `/loom` 命令**：在 OpenClaw 聊天中输入 `/loom`、`/loom status` 或 `/loom url`，即可直接查看 Context Loom 连接状态与面板地址，不触发模型调用。

## 只读历史同步与统一回收站

Context Loom 会从 `$OPENCLAW_STATE_DIR`（默认 `~/.openclaw`）及环境变量 `LOOM_OPENCLAW_SESSION_DIRS` 指定的目录只读同步 OpenClaw 历史会话：

- **会话索引（`agents/<agentId>/sessions/sessions.json`）**：读取标题（`label`、`autoLabel`、`displayName`）、工作目录、模型/厂商、Token 统计与子代理父子关系（`parentSessionId`、`spawnedBy`），自动跳过 `incognito: true` 的无痕条目。
- **双后端记录读取**：同时支持新版每 Agent SQLite（`agents/<agentId>/agent/openclaw-agent.sqlite` 的 `transcript_events` 表，严格忽略 `incognito-openclaw-agent.sqlite`）与 JSONL 会话文件（`agents/<agentId>/sessions/<sessionId>.jsonl`），并按 `(agentId, sessionId)` 自动去重。
- **7 天回收站延迟清理**：将 OpenClaw 会话移入回收站时不会直接修改 `~/.openclaw` 文件，期间可随时无损恢复；仅在永久清空回收站或 7 天保留期到期时调用官方 CLI 同步删除：

```sh
OPENCLAW_STATE_DIR=<state-dir> openclaw sessions delete <session-key> --agent <agent-id> --yes --json
```

若该会话已在 OpenClaw 侧被删除，Context Loom 视为幂等成功；若 `openclaw` 未在 `PATH` 中、Gateway 未运行或目标为受保护的 main session，条目会安全保留在回收站并提示具体错误原因。

## ClawHub 发布检查清单

将新版 `context-loom` 发布到 ClawHub 时执行：

```sh
pnpm prepublishOnly
clawhub package publish <org>/context-loom --dry-run
clawhub package publish <org>/context-loom
```

`openclaw.plugin.json` 的版本号通过 `pnpm version:check` 与 `scripts/sync-version.ts` 自动与 `package.json` 保持一致，`package.json` 中的 `"openclaw": { "extensions": ["./dist/extensions/openclaw/plugin.js"] }` 指向编译后的标准 ESM 入口文件。
