<div align="center">

<img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/icon.svg" width="64" height="64" alt="Context Loom">

# Context Loom

**English** | [简体中文](https://github.com/yanhuojiyusheng/context-loom/blob/main/README.zh-CN.md)

**See what’s in your AI agent’s context and choose what to keep for the next request.**

Inspect requests from Pi, DeepSeek Harness (DSH), Hermes Agent, OpenCode, Codex CLI, OpenClaw, and Google Antigravity, track token usage and cache hits, and trim long tool outputs without restarting your session.

Status: **v0.2.2**

[![npm version](https://img.shields.io/npm/v/context-loom.svg?style=flat-square)](https://www.npmjs.com/package/context-loom)
[![Node.js >=24](https://img.shields.io/badge/node-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red?style=flat-square)](https://github.com/yanhuojiyusheng/context-loom/blob/main/LICENSE)
[![GitHub](https://img.shields.io/badge/GitHub-yanhuojiyusheng%2Fcontext--loom-181717?style=flat-square&logo=github)](https://github.com/yanhuojiyusheng/context-loom)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/yanhuojiyusheng/context-loom)

<p align="center">
<a href="https://pi.dev/packages/context-loom" title="Context Loom on Pi Packages"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-pi.svg" width="28" height="28" alt="Pi"></a>&nbsp;&nbsp;&nbsp;&nbsp;
<a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/dsh-integration.md" title="Context Loom for DeepSeek Harness (DSH)"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-dsh.svg" width="28" height="28" alt="DeepSeek Harness (DSH)"></a>&nbsp;&nbsp;&nbsp;&nbsp;
<a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/hermes-integration.md" title="Context Loom for Hermes Agent"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-hermes.svg" width="28" height="28" alt="Hermes Agent"></a>&nbsp;&nbsp;&nbsp;&nbsp;
<a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/opencode-integration.md" title="Context Loom for OpenCode"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-opencode.svg" width="28" height="28" alt="OpenCode"></a>&nbsp;&nbsp;&nbsp;&nbsp;
<a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/codex-integration.md" title="Context Loom for Codex CLI"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-codex.svg" width="28" height="28" alt="Codex CLI"></a>&nbsp;&nbsp;&nbsp;&nbsp;
<a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/openclaw-integration.md" title="Context Loom for OpenClaw"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-openclaw.svg" width="28" height="28" alt="OpenClaw"></a>&nbsp;&nbsp;&nbsp;&nbsp;
<a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/antigravity-integration.md" title="Context Loom for Google Antigravity"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-antigravity.svg" width="28" height="28" alt="Antigravity"></a>
</p>

<sub>Supported Agents: <a href="https://pi.dev/packages/context-loom">Pi</a> · <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/dsh-integration.md">DeepSeek Harness (DSH)</a> · <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/hermes-integration.md">Hermes Agent</a> · <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/opencode-integration.md">OpenCode</a> · <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/codex-integration.md">Codex CLI</a> · <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/openclaw-integration.md">OpenClaw</a> · <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/antigravity-integration.md">Antigravity</a> &nbsp;|&nbsp; Protocols: OpenAI Chat / Responses · Anthropic Messages · Google Interactions</sub>

</div>

## Quick start

Use **Node.js 24 or later** and follow the steps for your agent.

### <a href="https://pi.dev/packages/context-loom" title="Context Loom on Pi Packages"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-pi.svg" width="28" height="28" alt="Pi"></a> Pi

```sh
pi install npm:context-loom
```

Start a new Pi session or run `/reload` in your current one. To try it for a single session, skip installation and run `pi -e npm:context-loom`.

### <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/dsh-integration.md" title="Context Loom for DeepSeek Harness (DSH)"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-dsh.svg" width="28" height="28" alt="DeepSeek Harness (DSH)"></a> DeepSeek Harness (DSH)

```sh
dsh plugin --profile web add context-loom
```

Restart `dsh web`. For another profile, replace `web` in the command with its name and restart that profile.

### <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/hermes-integration.md" title="Context Loom for Hermes Agent"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-hermes.svg" width="28" height="28" alt="Hermes Agent"></a> Hermes Agent

```sh
loom                                       # Start Context Loom locally (or: npx context-loom)
hermes plugins install context-loom --enable
```

Start a new Hermes session (or connect in one click from **Settings → Agent Integrations**). Run `/loom` inside Hermes or `hermes loom` in a terminal to check status and open the dashboard.

### <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/opencode-integration.md" title="Context Loom for OpenCode"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-opencode.svg" width="28" height="28" alt="OpenCode"></a> OpenCode

```sh
opencode plugin add context-loom
```

Or connect in one click from **Settings → Agent Integrations** (writes a managed shim under `~/.config/opencode/plugins/context-loom.js` without editing `opencode.jsonc`). Run `/loom open` inside OpenCode to open the dashboard.

### <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/codex-integration.md" title="Context Loom for Codex CLI"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-codex.svg" width="28" height="28" alt="Codex CLI"></a> Codex CLI

```sh
loom wrap codex
```

Or connect permanently in one click from **Settings → Agent Integrations** (updates `~/.codex/config.toml` with lossless backup/restore and installs a fail-open `SessionStart` auto-start hook in `~/.codex/hooks.json`, supporting ChatGPT OAuth, OpenAI API keys, and custom `model_provider` setups).

### <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/openclaw-integration.md" title="Context Loom for OpenClaw"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-openclaw.svg" width="28" height="28" alt="OpenClaw"></a> OpenClaw

```sh
openclaw plugins install npm:context-loom --force --accept-capabilities
```

Or connect in one click from **Settings → Agent Integrations** (updates `~/.openclaw/openclaw.json` with `allowConversationAccess` and `allowModelRequest` enabled for live raw-payload capture and non-destructive context editing via `before_model_request`). Run `/loom` inside OpenClaw to check status.

### <a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/antigravity-integration.md" title="Context Loom for Google Antigravity"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-antigravity.svg" width="28" height="28" alt="Antigravity"></a> Antigravity

```sh
agy plugin install https://github.com/yanhuojiyusheng/context-loom/tree/main/extensions/antigravity
```

Or connect in one click from **Settings → Agent Integrations** (installs the managed lifecycle-hook plugin into `~/.gemini/config/plugins/context-loom/`). Context Loom syncs `transcript_full.jsonl` read-only across Antigravity CLI (`agy`), App 2.0, and IDE extensions for exact per-turn tokens, prompt cache hits, thinking, tool calls, compaction boundaries, and subagent lineage.

### Inspect your first request

1. Run **`/loom open`** in Pi, DSH, or OpenCode, **`/loom`** in Hermes or OpenClaw, or open [http://127.0.0.1:18900](http://127.0.0.1:18900) directly for Codex CLI and Antigravity.
2. Ask your agent to read a file. Once it replies, open the current session in the dashboard.
3. Select the model request after the tool returned its result to see how many tokens the file took up.

Use **Settings → Agent Integrations** to manage Pi, DSH profiles, Hermes Agent, OpenCode, Codex CLI, OpenClaw, and Antigravity.

![Context Loom Overview Dashboard](https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/preview-home.png)

<details>
<summary>Uninstall and data retention</summary>

For Pi, run `pi remove npm:context-loom` and then `/reload`. For DSH, run `dsh plugin --profile web remove context-loom` and restart the profile. For Hermes, run `hermes plugins remove context-loom`. For OpenCode, run `opencode plugin remove context-loom`. For Codex CLI, click **Disconnect** in **Settings → Agent Integrations** (restores `~/.codex/config.toml` and `~/.codex/hooks.json`). For OpenClaw, run `openclaw plugins uninstall context-loom` or click **Disconnect** in **Settings → Agent Integrations**. For Antigravity, run `agy plugin uninstall context-loom` or click **Disconnect** in **Settings → Agent Integrations**. All leave your records in `~/.context-loom/`.

</details>

## Explore the cost of a request

### What takes up the most tokens?

Filter sessions by agent or project directory and sort by estimated cost. Open a session, switch from the conversation to a single request, and use the treemap to compare system instructions, tool definitions, and message history.

### Why did the cache hit rate drop?

Find the drop on the chart and compare that request with the previous one. Look at the first difference to see whether a changed tool definition or an earlier message shortened the reusable prefix.

![Session Overview and Cache Hit Rate Chart](https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/preview-session.png)

### Is it worth trimming an old log?

Suppose a test run produced thousands of lines of output that your agent keeps sending with every request.

1. In **Edit mode**, replace the tool output with a placeholder. Loom saves the change as a draft.
2. Review the estimated token savings, the cached prefix at risk, and the estimated turns to break even. If the session is nearly over, keeping the cache may cost less.
3. Apply the edit starting with the next request. Compare the original request with the forwarded version to verify what changed.

![Context Edit Mode and Cache Impact Preview](https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/preview-editor.png)

You can also remove paired tool calls and results, strip earlier reasoning blocks, or insert instructions. Edits affect only what the proxy forwards. Earlier requests and local session files stay intact.

## How It Works

The Pi extension, DSH plugin, OpenCode V2 plugin, and Codex CLI routing (`config.toml` or `loom wrap codex`) send model requests through a local HTTP proxy that preserves streaming responses (including `zstd`/`gzip` request bodies), while the Hermes `hermes_sdk` plugin and native OpenClaw plugin (`before_model_request` + `llm_input`/`llm_output`) capture turns and apply non-destructive context edits over loopback HTTP, and the Antigravity lifecycle-hook plugin notifies Loom over loopback HTTP to sync `transcript_full.jsonl` read-only. The dashboard reads records from a local SQLite database and can also import Pi, DSH, Hermes, OpenCode, Codex, OpenClaw, and Antigravity history in read-only mode.

If Loom is unavailable, Pi, DSH, Hermes, OpenCode, OpenClaw, and Antigravity keep working without interruption (Antigravity hooks are strictly fail-open and never touch official model requests), while Codex CLI auto-starts Loom via its managed `SessionStart` hook (or runs directly with `loom wrap --no-start codex`). Proxy/middleware edits do not apply while Loom is offline. Pi also queues offline records locally and imports them when Loom recovers.

### Protocol support

| Protocol                | Streaming Proxy & Capture | Context View & Token Breakdown | Proxy-Side Context Editing |
| ----------------------- | ------------------------- | ------------------------------ | -------------------------- |
| OpenAI Chat Completions | Supported                 | Supported                      | Supported                  |
| OpenAI Responses        | Supported                 | Supported                      | Supported                  |
| Anthropic Messages      | Supported                 | Supported                      | Supported                  |
| Google Interactions     | Supported                 | Supported                      | Unsupported                |

For other HTTP clients, generate a proxy base URL under **Settings → Local Proxy URL Builder**.

## Privacy and data retention

- **Network.** The proxy listens only on `127.0.0.1`. Model requests still go to your configured provider.
- **Local records.** Authentication headers are forwarded without being saved. Request and response bodies are stored locally and may include code, file contents, or pasted secrets. Protect your data directory (default `~/.context-loom/`) and backups.
- **Deletion and recovery.** History sync is read-only by default. When deleting a session, you can explicitly archive a Pi session file or DSH session directory into Trash (restorable for seven days), or schedule a Hermes, OpenCode, Codex, OpenClaw, or Antigravity session for native deletion via `hermes sessions delete` / `opencode session delete` / `codex delete --force` / `openclaw sessions delete` / `agy conversations clean` when permanently purged from Trash.

## Platform Support

| Platform                     | Status                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| Linux x86_64 / ARM64         | Supported (CI covers `ubuntu-latest` and `ubuntu-24.04-arm`)                        |
| Windows x64 / ARM64          | Supported (CI covers `windows-latest`; NTFS required for stable `dev:ino` identity) |
| macOS x86_64 / Apple Silicon | Supported (CI covers `macos-latest`)                                                |

## Documentation

- [CLI installation, source builds, commands, and environment variables](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/cli.md)
- **Integration & UI**
  - [Pi Integration, Offline Replay & History Sync](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/pi-integration.md)
  - [DeepSeek Harness (DSH) Integration](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/dsh-integration.md)
  - [Hermes Agent Integration](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/hermes-integration.md)
  - [OpenCode Integration](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/opencode-integration.md)
  - [Codex CLI Integration](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/codex-integration.md)
  - [OpenClaw Integration](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/openclaw-integration.md)
  - [Google Antigravity Integration](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/antigravity-integration.md)
  - [Pi Current & Historical Request Reconstruction](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/pi-current.md)
  - [Web UI, Token Estimation & Cost Accounting](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/web-ui-and-metrics.md)
  - [Context Model & Cache Impact](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/context-model.md)
- **Proxy, Operations & Storage Architecture**
  - [Proxy Protocols, HTTP API & Security Boundaries](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/proxy-and-storage.md)
  - [CLI Operations, Lifecycle & Diagnostic Logs](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/operations-and-diagnostics.md)
  - [Session Reliability & Read Isolation](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/session-reliability.md)
  - [Home Summary Index Performance](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/home-performance.md)
  - [Incremental Storage (schema 12)](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/storage-incremental.md) · [SQLite Journaling (WAL + FULL)](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/storage-journaling.md) · [Storage Migration & Recovery](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/storage-migration.md)

## Contributing

Use Node.js 24+ and pnpm 11. See the [contributing guide](https://github.com/yanhuojiyusheng/context-loom/blob/main/CONTRIBUTING.md) for build, test, and submission instructions.

## License

Licensed under the **MIT + NO CLAUDE License (`MITNC-1.0`)** (`LicenseRef-MITNC-1.0`, source-available: MIT-style permissive terms excluding Anthropic, PBC and its affiliates). See [LICENSE](https://github.com/yanhuojiyusheng/context-loom/blob/main/LICENSE). Upstream pricing catalog data retains its original MIT license in [src/PI-PRICE-LICENSE.txt](https://github.com/yanhuojiyusheng/context-loom/blob/main/src/PI-PRICE-LICENSE.txt).

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.
