<div align="center">

<img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/icon.svg" width="64" height="64" alt="Context Loom">

# Context Loom

[English](https://github.com/yanhuojiyusheng/context-loom/blob/main/README.md) | **简体中文**

**看清 AI Agent 的上下文，决定下一次请求保留什么。**

用 Context Loom 查看 Pi、DeepSeek Harness（DSH）、Hermes Agent、OpenCode、Codex CLI、OpenClaw 和 Google Antigravity 发给模型的请求，追踪 Token 消耗和缓存命中率，裁剪冗长的工具输出。

Status: **v0.2.2**

[![npm version](https://img.shields.io/npm/v/context-loom.svg?style=flat-square)](https://www.npmjs.com/package/context-loom)
[![Node.js >=24](https://img.shields.io/badge/node-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red?style=flat-square)](https://github.com/yanhuojiyusheng/context-loom/blob/main/LICENSE)
[![GitHub](https://img.shields.io/badge/GitHub-yanhuojiyusheng%2Fcontext--loom-181717?style=flat-square&logo=github)](https://github.com/yanhuojiyusheng/context-loom)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/yanhuojiyusheng/context-loom)

<p align="center">
<a href="https://pi.dev/packages/context-loom" title="Pi 插件市场中的 Context Loom"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-pi.svg" width="28" height="28" alt="Pi"></a>&nbsp;&nbsp;&nbsp;&nbsp;
<a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/dsh-integration.md" title="Context Loom — DeepSeek Harness（DSH）接入指南"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-dsh.svg" width="28" height="28" alt="DeepSeek Harness (DSH)"></a>&nbsp;&nbsp;&nbsp;&nbsp;
<a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/hermes-integration.md" title="Context Loom — Hermes Agent 接入指南"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-hermes.svg" width="28" height="28" alt="Hermes Agent"></a>&nbsp;&nbsp;&nbsp;&nbsp;
<a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/opencode-integration.md" title="Context Loom — OpenCode 接入指南"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-opencode.svg" width="28" height="28" alt="OpenCode"></a>&nbsp;&nbsp;&nbsp;&nbsp;
<a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/codex-integration.md" title="Context Loom — Codex CLI 接入指南"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-codex.svg" width="28" height="28" alt="Codex CLI"></a>&nbsp;&nbsp;&nbsp;&nbsp;
<a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/openclaw-integration.md" title="Context Loom — OpenClaw 接入指南"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-openclaw.svg" width="28" height="28" alt="OpenClaw"></a>&nbsp;&nbsp;&nbsp;&nbsp;
<a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/antigravity-integration.md" title="Context Loom — Google Antigravity 接入指南"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-antigravity.svg" width="28" height="28" alt="Antigravity"></a>
</p>

<sub>支持的 Agent：<a href="https://pi.dev/packages/context-loom">Pi</a> · <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/dsh-integration.md">DeepSeek Harness（DSH）</a> · <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/hermes-integration.md">Hermes Agent</a> · <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/opencode-integration.md">OpenCode</a> · <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/codex-integration.md">Codex CLI</a> · <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/openclaw-integration.md">OpenClaw</a> · <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/antigravity-integration.md">Antigravity</a> &nbsp;|&nbsp; 协议支持：OpenAI Chat / Responses · Anthropic Messages · Google Interactions</sub>

</div>

## 快速开始

需要 **Node.js 24+**。根据你使用的 Agent 选择一种安装方式。

### <a href="https://pi.dev/packages/context-loom" title="Pi 插件市场中的 Context Loom"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-pi.svg" width="28" height="28" alt="Pi"></a> Pi

```sh
pi install npm:context-loom
```

新开一个 Pi 会话，或在当前会话中输入 `/reload`。只想试用一次？跳过安装，运行 `pi -e npm:context-loom`。

### <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/dsh-integration.md" title="Context Loom — DeepSeek Harness（DSH）接入指南"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-dsh.svg" width="28" height="28" alt="DeepSeek Harness (DSH)"></a> DeepSeek Harness（DSH）

```sh
dsh plugin --profile web add context-loom
```

重启 `dsh web`。如果使用其他 profile，请把命令中的 `web` 换成对应名称，再启动该 profile。

### <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/hermes-integration.md" title="Context Loom — Hermes Agent 接入指南"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-hermes.svg" width="28" height="28" alt="Hermes Agent"></a> Hermes Agent

```sh
loom                                       # 启动本地 Context Loom 服务（或使用 npx context-loom）
hermes plugins install context-loom --enable
```

新开一个 Hermes 会话（或在 **设置 → Agent 接入** 中一键接入）。在 Hermes 会话内输入 `/loom` 或在终端运行 `hermes loom` 即可查看连接状态并打开面板。

### <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/opencode-integration.md" title="Context Loom — OpenCode 接入指南"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-opencode.svg" width="28" height="28" alt="OpenCode"></a> OpenCode

```sh
opencode plugin add context-loom
```

也可以在 **设置 → Agent 接入** 中一键接入（在 `~/.config/opencode/plugins/context-loom.js` 写入受管入口，不改动 `opencode.jsonc`）。在 OpenCode 中运行 `/loom open` 即可打开面板。

### <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/codex-integration.md" title="Context Loom — Codex CLI 接入指南"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-codex.svg" width="28" height="28" alt="Codex CLI"></a> Codex CLI

```sh
loom wrap codex
```

也可以在 **设置 → Agent 接入** 中一键持久接入（无损备份/还原 `~/.codex/config.toml` 并在 `~/.codex/hooks.json` 写入 fail-open 的 `SessionStart` 自动拉起钩子，同时支持 ChatGPT 账号登录、OpenAI API Key 与自定义 `model_provider`）。

### <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/openclaw-integration.md" title="Context Loom — OpenClaw 接入指南"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-openclaw.svg" width="28" height="28" alt="OpenClaw"></a> OpenClaw

```sh
openclaw plugins install npm:context-loom --force --accept-capabilities
```

也可以在 **设置 → Agent 接入** 中一键接入（更新 `~/.openclaw/openclaw.json` 并开启 `allowConversationAccess` 与 `allowModelRequest`，通过 `before_model_request` 实现原始请求体实时捕获与无损上下文编辑）。在 OpenClaw 聊天中输入 `/loom` 即可查看连接状态。

### <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/antigravity-integration.md" title="Context Loom — Google Antigravity 接入指南"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-antigravity.svg" width="28" height="28" alt="Antigravity"></a> Antigravity

```sh
agy plugin install https://github.com/yanhuojiyusheng/context-loom/tree/main/extensions/antigravity
```

也可以在 **设置 → Agent 接入** 中点击 **Antigravity** 卡片的 **一键接入**（将受管生命周期钩子插件安装到 `~/.gemini/config/plugins/context-loom/`）。Context Loom 会以只读方式同步 Antigravity CLI（`agy`）、App 2.0 与 IDE 扩展三端的 `transcript_full.jsonl`，展示精确的逐轮 Token、缓存命中率、Thinking、工具调用、压缩边界与子代理谱系。

### 查看第一条请求

1. 在 Pi、DSH 或 OpenCode 会话里输入 **`/loom open`**，在 Hermes 或 OpenClaw 里输入 **`/loom`**，或在 Codex CLI 与 Antigravity 中直接访问 [http://127.0.0.1:18900](http://127.0.0.1:18900) 打开面板。
2. 让 Agent 读取一个文件，等它回复后在面板中打开当前会话。
3. 选择工具返回结果后的那次模型请求，查看文件内容占用了多少 Token。

在 **设置 → Agent 接入** 中可以管理 Pi、各个 DSH profile、Hermes Agent、OpenCode、Codex CLI、OpenClaw 和 Antigravity。

![Context Loom 首页总览与用量分布](https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/preview-home.png)

<details>
<summary>卸载与数据保留</summary>

Pi 用户运行 `pi remove npm:context-loom` 后执行 `/reload`。DSH 用户运行 `dsh plugin --profile web remove context-loom` 后重启对应 profile。Hermes 用户运行 `hermes plugins remove context-loom`。OpenCode 用户运行 `opencode plugin remove context-loom`。Codex CLI 用户可在 **设置 → Agent 接入** 中点击 **断开接入**（自动还原 `~/.codex/config.toml` 与 `~/.codex/hooks.json`）。OpenClaw 用户运行 `openclaw plugins uninstall context-loom` 或在 **设置 → Agent 接入** 中点击 **断开接入**。Antigravity 用户运行 `agy plugin uninstall context-loom` 或在 **设置 → Agent 接入** 中点击 **断开接入**。所有方式都会保留 `~/.context-loom/` 下的记录。

</details>

## 从一次请求看懂上下文成本

### 哪些内容占用了最多 Token？

在首页按 Agent 或项目目录筛选会话，按估算费用排序。打开会话后，从连续对话切换到单次请求，用分布树图比较系统指令、工具定义和历史消息的大小。

### 缓存命中率为什么突然下降？

在趋势图里找到命中率下降的那次请求，打开它与上一次请求的差异对比。检查最早发生变化的位置，看看是否有工具定义或早期消息打断了可复用的前缀。

![会话统计与缓存命中率走势](https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/preview-session.png)

### 删掉旧日志，能省多少？

假设一次测试留下了几千行日志，后续请求还在反复发送它。

1. 在**编辑模式**中将这段工具输出替换为占位符，修改会自动保存为草稿。
2. 对照预计节省的 Token、可能失效的缓存前缀和预计回本轮数。如果会话即将结束，保留缓存可能更划算。
3. 点击应用后，编辑从下一次请求开始生效。对比代理收到的原始请求与实际转发的版本，确认改动。

![编辑模式与缓存影响预览](https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/preview-editor.png)

你也可以删除成对的工具调用与结果、移除旧推理块或插入指令。编辑只影响代理转发的内容，已发送的请求和本地会话文件保持不变。

## 工作原理

Pi 扩展、DSH 插件、OpenCode V2 插件以及 Codex CLI 路由（`config.toml` 或 `loom wrap codex`）通过本地 HTTP 代理转发模型请求，保留流式响应（含 `zstd`/`gzip` 压缩请求体解压）；Hermes `hermes_sdk` 插件与 OpenClaw 原生插件（`before_model_request` + `llm_input`/`llm_output`）则通过本地回环 HTTP 捕获请求并执行非破坏性上下文编辑；Antigravity 生命周期钩子插件通过本地回环 HTTP 通知 Loom 只读同步 `transcript_full.jsonl`。面板从本机 SQLite 数据库读取记录，也能只读同步已有的 Pi、DSH、Hermes、OpenCode、Codex、OpenClaw 和 Antigravity 会话。

如果本地服务不可用，Pi、DSH、Hermes、OpenCode、OpenClaw 和 Antigravity 都会继续正常工作不中断对话（Antigravity 钩子严格 fail-open 且不触碰官方模型请求），Codex CLI 可通过受管 `SessionStart` 钩子自动拉起 Loom（或用 `loom wrap --no-start codex` 无代理直连）。离线期间代理/中间件编辑不生效。Pi 还会在本地暂存离线记录，待服务恢复后补录。

### 协议支持

| 协议                    | 代理转发与流式 SSE | 上下文查看与 Token 估算 | 代理侧上下文编辑 |
| ----------------------- | ------------------ | ----------------------- | ---------------- |
| OpenAI Chat Completions | 支持               | 支持                    | 支持             |
| OpenAI Responses        | 支持               | 支持                    | 支持             |
| Anthropic Messages      | 支持               | 支持                    | 支持             |
| Google Interactions     | 支持               | 支持                    | 不支持           |

其他 HTTP 客户端可在 **设置 → 本地代理地址生成器** 中生成代理 Base URL。

## 隐私与数据保留

- 代理**只监听本机地址** `127.0.0.1`。模型请求仍会发送给你配置的上游服务。
- 认证请求头仅用于转发，不会落盘。**请求和响应正文会保存在本机**，其中可能包含代码、文件内容或粘贴的密钥。请保护好数据目录（默认 `~/.context-loom/`）及其备份。
- 历史会话默认**只读同步**。删除会话时，只有显式勾选联动清理，Loom 才会将 Pi 会话文件或 DSH 会话目录归档进回收站（7 天内可恢复），或标记 Hermes / OpenCode / Codex / OpenClaw / Antigravity 会话在彻底清空回收站时通过 `hermes sessions delete` / `opencode session delete` / `codex delete --force` / `openclaw sessions delete` / `agy conversations clean` 同步删除。

## 平台支持

| 平台                         | 状态                                                                     |
| ---------------------------- | ------------------------------------------------------------------------ |
| Linux x86_64 / ARM64         | 支持（CI 覆盖 `ubuntu-latest` 与 `ubuntu-24.04-arm`）                    |
| Windows x64 / ARM64          | 支持（CI 覆盖 `windows-latest`；需 NTFS，FAT/exFAT 上 `dev:ino` 不可靠） |
| macOS x86_64 / Apple Silicon | 支持（CI 覆盖 `macos-latest`）                                           |

## 详细技术文档

- [CLI 安装、源码构建、命令与环境变量](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/cli.md)
- **接入与视图**
  - [Pi 接入、离线补录与历史同步](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/pi-integration.md)
  - [DeepSeek Harness（DSH）接入说明](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/dsh-integration.md)
  - [Hermes Agent 接入说明](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/hermes-integration.md)
  - [OpenCode 接入说明](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/opencode-integration.md)
  - [Codex CLI 接入说明](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/codex-integration.md)
  - [OpenClaw 接入说明](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/openclaw-integration.md)
  - [Google Antigravity 接入说明](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/antigravity-integration.md)
  - [Pi 当前与历史请求还原](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/pi-current.md)
  - [网页视图、Token 估算与费用计算](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/web-ui-and-metrics.md)
  - [上下文模型与缓存影响](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/context-model.md)
- **代理、运维与存储架构**
  - [代理协议、API 与存储安全边界](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/proxy-and-storage.md)
  - [CLI 运维、启停生命周期与诊断日志](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/operations-and-diagnostics.md)
  - [会话读取、标题和 Pi 临时存档](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/session-reliability.md)
  - [首页与会话加载性能设计](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/home-performance.md)
  - [增量上下文存储（schema 12）](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/storage-incremental.md) · [SQLite 日志模式（WAL + FULL）](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/storage-journaling.md) · [存储升级与恢复](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/zh-CN/storage-migration.md)

## 参与开发

开发需要 Node.js 24+ 和 pnpm 11。构建、测试和提交说明见[贡献指南](https://github.com/yanhuojiyusheng/context-loom/blob/main/CONTRIBUTING.md)（英文）。

## 许可证

本项目采用 **MIT + NO CLAUDE License (`MITNC-1.0`)**（`LicenseRef-MITNC-1.0`，source-available，基于 MIT 条款但排除 Anthropic, PBC 及其关联方），完整条款见 [LICENSE](https://github.com/yanhuojiyusheng/context-loom/blob/main/LICENSE)。价格表上游数据保留其原始 MIT 许可，见 [src/PI-PRICE-LICENSE.txt](https://github.com/yanhuojiyusheng/context-loom/blob/main/src/PI-PRICE-LICENSE.txt)。

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
