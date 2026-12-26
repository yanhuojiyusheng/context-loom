<div align="center">

<img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/icon.svg" width="64" height="64" alt="Context Loom">

# Context Loom

**English** | [简体中文](https://github.com/yanhuojiyusheng/context-loom/blob/main/README.zh-CN.md)

**Local HTTP proxy, real-time context inspector & proxy-side context editor** — _see and edit everything sent to the model._

Status: **v0.1.5** · 100% local on `127.0.0.1` · real-time token & prompt-cache analytics · proxy-side context editing · zero session rewrite

<p align="center">
<a href="https://www.npmjs.com/package/context-loom"><img src="https://img.shields.io/npm/v/context-loom.svg?style=flat-square" alt="npm version"></a>
<a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >=24"></a>
<a href="https://github.com/yanhuojiyusheng/context-loom/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.0-red?style=flat-square" alt="License: MITNC-1.0"></a>
<a href="https://github.com/yanhuojiyusheng/context-loom"><img src="https://img.shields.io/badge/GitHub-yanhuojiyusheng%2Fcontext--loom-181717?style=flat-square&logo=github" alt="GitHub"></a>
</p>

<p align="center">
<code>pi install npm:context-loom</code> &nbsp;·&nbsp; <code>dsh plugin --profile web add context-loom</code>
</p>

<p align="center">
<a href="https://pi.dev" title="Pi Coding Agent"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-pi.svg" width="28" height="28" alt="Pi"></a>&nbsp;&nbsp;&nbsp;&nbsp;
<a href="https://github.com/deepseek-ai/deepseek-harness" title="DeepSeek Harness (DSH)"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-dsh.svg" width="28" height="28" alt="DeepSeek Harness (DSH)"></a>
</p>

<sub>Supported Agents: <a href="#supported-agents">Pi</a> · <a href="#supported-agents">DeepSeek Harness (DSH)</a> &nbsp;|&nbsp; Protocols: OpenAI Chat / Responses · Anthropic Messages · Google Interactions</sub>

</div>

---

> **Local & non-destructive by design:** binds strictly to `127.0.0.1`, strips auth secrets before persistence, preserves SSE streaming, and applies context edits strictly on the proxy layer — **never modifying your Pi or DSH local session files**.

![Context Loom Overview Dashboard](https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/preview-home.png)

---

## Supported Agents

| Agent                                                                                                                                                                                                                                                  | Install                                          | Integration & Capabilities                                                                                                                                                                                 | Guide                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| <a href="https://pi.dev"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-pi.svg" width="18" height="18" alt="Pi"></a> **Pi**                                                                           | `pi install npm:context-loom`                    | Native extension, `/loom` command, auto-start & direct failover, offline replay, read-only JSONL history sync, 7-day Trash, **Settings UI auto-detect & toggle**                                           | [Pi Integration](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/pi-integration.md)     |
| <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/agent-dsh.svg" width="18" height="18" alt="DeepSeek Harness (DSH)"></a> **DeepSeek Harness (DSH)** | `dsh plugin --profile web add context-loom`      | Native Cordis bundle (`dsh.bundle`), `/loom` command, transparent `llm/stream` capture, read-only JSONL/Zstd & SQLite history sync, 7-day Trash with active-lock guard, **Settings UI per-profile toggle** | [DSH Integration](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/dsh-integration.md)   |
| **Any HTTP Client** _(Generic Proxy)_                                                                                                                                                                                                                  | `http://127.0.0.1:18900/proxy/<encodedUpstream>` | Direct Base URL forwarding via **Settings → Local Proxy URL Builder** (OpenAI Chat Completions / Responses, Anthropic Messages, Google Interactions)                                                       | [Proxy & Storage](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/proxy-and-storage.md) |

> Open **Settings → Agent Integrations** in the web UI (`http://127.0.0.1:18900`) to automatically detect installed agents on your machine and connect or disconnect Pi and DSH profiles in one click.

---

## Why Context Loom?

When working with an AI coding agent, the context window is usually a black box: system prompts, tool schemas, verbose tool outputs, and reasoning blocks pile up silently, prompt-cache hit rates drop without warning, and trimming noisy output normally forces a session reset.

Context Loom solves three concrete problems locally:

1. **See everything sent to the model**: Inspect system prompts, tool definitions, multi-turn messages, tool calls/results, and reasoning blocks with continuous conversation view, per-request/response view, turn-over-turn diff highlighting, and an interactive token distribution treemap.
2. **Diagnose cache drops and spend**: Track prompt-cache hit rate dips and context growth per request, calibrate token estimates against backend tokenizers, and break down estimated cost across providers, models, and dates.
3. **Edit context safely before the next turn**: Delete noisy messages or individual tool calls/results (with automatic `tool_use` / `tool_result` pair cleanup), collapse huge tool outputs into placeholders, strip old reasoning, or inject steering notes — previewing **token savings and prompt-cache break-even turns** before applying on the proxy layer only.

---

## Screenshots

### Session Metrics & Prompt-Cache Hit Rate Tracking

![Session Overview and Cache Hit Rate Chart](https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/preview-session.png)

### Proxy-Side Context Editing with Cache Break-Even Preview

![Context Edit Mode and Cache Impact Preview](https://raw.githubusercontent.com/yanhuojiyusheng/context-loom/main/docs/assets/preview-editor.png)

---

## How It Works

```text
  Pi / DeepSeek Harness (native extension / Cordis bundle, default 127.0.0.1:18900)
     │
     ├── Service healthy ──► Context Loom Local Proxy ──► Upstream Model API (SSE streaming preserved)
     │                           │    ▲
     │                           │    └── Optional proxy-side context edit draft (never rewrites local sessions)
     │                           ▼
     │                     Local SQLite (~/.context-loom/loom.sqlite)
     │                           ▲
     │                     Read-only sync of ~/.pi/agent/sessions & ~/.dsh/sessions (Pi / DSH)
     │                           │
     │                           ▼
     │                    Web UI at http://127.0.0.1:18900
     │
     └── Service down ───► Direct upstream failover (+ offline archive & replay for Pi)
```

---

## Quick Start

### Prerequisites

- **Node.js 24+** (check with `node -v`, must be `>= v24.0.0`)
- [Pi](https://pi.dev) or [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) installed

### Option 1: Install as a Pi Package (Recommended)

```sh
pi install npm:context-loom
```

Or try it for a single Pi session without changing your Pi settings:

```sh
pi -e npm:context-loom
```

**What happens next:**

1. **Activate the extension**: Start a new `pi` session (or run `/reload` in an already running Pi session).
2. **Automatic service startup**: The extension automatically reuses or launches the local background service on `session_start` — no manual daemon setup needed.
3. **Open the web UI**: Run **`/loom open`** inside Pi, or visit **`http://127.0.0.1:18900`** in your browser.
   - Your existing `~/.pi/agent/sessions` history is synced read-only automatically.
   - Send any message in Pi to see live captured requests, token breakdown, cache hit-rate charts, and cost analytics.
   - Use **`/loom`** inside Pi anytime to manage the service: `/loom` (or `/loom status`), `/loom open`, `/loom start`, `/loom stop`, `/loom restart`, `/loom help`.

> **Uninstall**: Run `pi remove npm:context-loom` and restart Pi (or `/reload`). Your recorded history in `~/.context-loom/` is preserved.

### Option 2: Install as a DeepSeek Harness (DSH) Bundle

Install the same `context-loom` package directly into any DSH profile (e.g. `web`):

```sh
dsh plugin --profile web add context-loom
```

Restart `dsh web` (or launch `dsh --profile web`). Context Loom transparently intercepts model calls across `deepseek-official`, `deepseek-account`, and `dsh-llm-pi-ai` without modifying your DSH `baseURL`, registers **`/loom`** in DSH, and fails over directly to upstream if Loom is stopped. See [DeepSeek Harness (DSH) Integration](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/dsh-integration.md) for `cordis.patch.yml` options and details.

> **Uninstall**: Run `dsh plugin --profile web remove context-loom`. Your recorded history in `~/.context-loom/` is preserved.

### Option 3: Use the `loom` Terminal CLI (Optional)

For routine use, `/loom` inside Pi covers status, opening the web UI, and restarting. If you also want terminal maintenance commands (`loom status`, `loom logs`, `loom backup`, `loom prune`, `loom storage ...`), choose one of the following:

- **Reuse the copy already installed by `pi install` (Recommended — no duplicate install, stays in sync with `pi update`)**:
  `pi install npm:context-loom` already places the `loom` binary under `~/.pi/agent/npm/node_modules/.bin` (or `$PI_CODING_AGENT_DIR/npm/node_modules/.bin`). Add it to your `PATH` (or symlink just `loom`):

  ```sh
  # macOS / Linux — add to ~/.zshrc or ~/.bashrc:
  export PATH="$HOME/.pi/agent/npm/node_modules/.bin:$PATH"

  # Or symlink only `loom` into ~/.local/bin (ensure ~/.local/bin is in PATH):
  mkdir -p ~/.local/bin
  ln -sf "$HOME/.pi/agent/npm/node_modules/.bin/loom" "$HOME/.local/bin/loom"
  ```

  ```powershell
  # Windows (PowerShell) — add to user Path (reopen terminal to take effect):
  $bin = "$env:USERPROFILE\.pi\agent\npm\node_modules\.bin"
  $p = [Environment]::GetEnvironmentVariable("Path", "User")
  if ($p -notlike "*$bin*") { [Environment]::SetEnvironmentVariable("Path", "$p;$bin", "User") }
  ```

- **One-off without changing `PATH`**:

  ```sh
  npx context-loom status
  ```

- **Standalone global install**:

  ```sh
  npm install -g context-loom
  # or: pnpm add -g context-loom
  ```

  > Note: Installing globally alongside `pi install` keeps two separate copies on disk; update both (`pi update` and `npm install -g context-loom@latest`) to keep versions aligned.
### Option 4: Install from Source (Development)

Requires **Node.js 24+** and **pnpm 11** (with pnpm's global bin directory in `PATH`):

```sh
git clone https://github.com/yanhuojiyusheng/context-loom.git
cd context-loom
pnpm install --frozen-lockfile
pnpm build            # Compile server/extension JS, browser assets and runtime resources into dist/
pnpm add --global .   # Expose the `loom` CLI in PATH
loom install pi       # Register managed Pi extension, start service, schedule history sync
```

Restart any running Pi session and open `http://127.0.0.1:18900`. To remove the managed extension entry, run `loom uninstall pi`.

---

## Key Features

### Context Inspection & Analytics

- **Multiple views**: Switch between **Conversation view**, **Per-request/response view**, and **Diff view** with quick jump navigation across added/edited blocks.
- **Token treemap & cache charts**: Visualizes token share by system instructions, tool definitions (expandable by folder hierarchy), turns, and reasoning blocks, paired with per-request cache hit-rate and context-size trend lines.
- **Cost attribution**: Built-in pricing catalog with daily, per-model, and per-provider breakdowns, clone-aware deduplication, and cost-sorted session lists.
- **Read-only Pi & DSH history sync & safe session cleanup**: Reconstructs historical Pi JSONL and DSH JSONL/Zstd & SQLite sessions without touching source files by default; optionally archive and remove old local Pi `.jsonl` files or DSH session directories into Context Loom's 7-day recycle bin with active-process/lock protection and lossless in-place restore.

### Proxy-Side Context Editing

Switch to **Edit Mode** inside any session to curate the context sent on upcoming requests:

1. **Draft edits without side effects**: Delete messages or individual tool calls/results (automatically cleaning up paired `tool_use` / `tool_result` blocks to avoid upstream 400 errors), replace large tool outputs with placeholders, strip old reasoning, or insert steering notes. Built-in cleanup presets are available through the HTTP API rather than web UI toggles: `GET /api/context-presets` lists them (such as `builtin-slim-old-tools` and `builtin-strip-old-reasoning`), and `PUT /api/sessions/<sessionId>/context-edit` accepts `{"ops":[],"presetIds":["builtin-slim-old-tools"],"apply":true}` (omit `apply` to keep a draft, then `POST /api/sessions/<sessionId>/context-edit/apply`).
2. **Preview token & cache impact**: See estimated token reduction, prompt-cache invalidation boundary, and **break-even turns** before applying.
3. **Apply on demand**: Drafts take effect starting from the **next model request** once applied; already sent requests remain untouched.
4. **Original vs. forwarded diff**: Every rewritten request stores both the original payload received by the proxy and the actual forwarded payload for side-by-side verification.

### Protocol Support

| Protocol                | Streaming Proxy & Capture | Context View & Token Breakdown | Proxy-Side Context Editing |
| ----------------------- | ------------------------- | ------------------------------ | -------------------------- |
| OpenAI Chat Completions | Supported                 | Supported                      | Supported                  |
| OpenAI Responses        | Supported                 | Supported                      | Supported                  |
| Anthropic Messages      | Supported                 | Supported                      | Supported                  |
| Google Interactions     | Supported                 | Supported                      | —                          |

---

## Security & Reliability Guarantees

- **Localhost only**: Binds strictly to `127.0.0.1` with zero telemetry and zero third-party uploads.
- **No credential persistence**: Upstream auth headers are forwarded in memory only and stripped before storage or UI rendering — API keys are never written to SQLite or logs.
- **Automatic failover & offline replay**: If Loom is unavailable or fails its 1.5 s pre-flight check (or refuses connection), Pi seamlessly falls back to the direct upstream endpoint and archives requests locally under `pi-pending/` for automatic background replay once Loom recovers. Recording errors never block model streaming.
- **Non-destructive by design**: Pi and DSH session sync is read-only by default and context edits live exclusively in the proxy layer. Only when you explicitly opt in while deleting sessions from the Home UI does Context Loom archive local Pi `.jsonl` files or DSH session directories into its 7-day recycle bin (blocking sessions active in a running Pi or DSH process) with lossless in-place restore.

---

## CLI Commands

Available when `loom` is installed globally (offline database commands require `loom stop` first):

| Command                                                 | Description                                                                                                         |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `loom` / `loom start`                                   | Start the background service (or reuse an existing one) and print the panel URL                                     |
| `loom status`                                           | Show running service status, data directory, and disk usage (never starts the service)                              |
| `loom stop`                                             | Verify service identity and gracefully drain in-flight responses and writes before stopping                         |
| `loom restart`                                          | Gracefully stop and restart the service                                                                             |
| `loom serve`                                            | Run the service in the foreground (supports `LOOM_PORT=0`)                                                          |
| `loom wrap [--agent <id>] [--upstream <url>] <cmd>`     | Launch an agent (`claude`, `codex`, `opencode`, `gemini`) with proxy env vars injected without editing config files |
| `loom logs`                                             | Stream startup, write, failover, and replay diagnostics (`--source`, `--since`, `--id`, `--dir`, `--json`, `--raw`) |
| `loom backup <file>`                                    | Offline `VACUUM INTO` snapshot with integrity verification and atomic publish                                       |
| `loom prune --before <date> \| --keep <n>`              | Offline preview or deletion (`--confirm`) of older finished records                                                 |
| `loom storage report \| backups \| migrate \| rollback` | Inspect storage footprint, manage backups, and run offline schema migrations/rollbacks                              |
| `loom install pi` / `loom uninstall pi`                 | Install or remove the managed Pi extension entry (source installs)                                                  |

---

## Environment Variables

| Variable                 | Default                  | Description                                                                       |
| ------------------------ | ------------------------ | --------------------------------------------------------------------------------- |
| `LOOM_PORT`              | `18900`                  | Loopback listen port (`loom serve` also accepts `0`)                              |
| `LOOM_URL`               | `http://127.0.0.1:18900` | Overrides `LOOM_PORT`; must be `http://127.0.0.1:<port>` with no path/credentials |
| `LOOM_DATA_DIR`          | `~/.context-loom`        | Directory for SQLite database, diagnostic logs, and offline archives              |
| `PI_CODING_AGENT_DIR`    | `~/.pi/agent`            | Pi config directory (controls extension install target and default session sync)  |
| `LOOM_PI_SESSION_DIRS`   | —                        | Additional Pi session sync roots separated by platform delimiter (`:` or `;`)     |
| `DSH_HOME`               | `~/.dsh`                 | DSH home directory (controls profile detection and default DSH session sync)      |
| `LOOM_DSH_SESSION_DIRS`  | —                        | Additional DSH session sync roots separated by platform delimiter (`:` or `;`)    |
| `LOOM_PI_MAX_FILE_BYTES` | `2147483648` (2 GiB)     | Maximum single Pi JSONL file size synced (bytes)                                  |
| `LOOM_PI_TEMP_DIR`       | OS temp dir              | Custom temporary workspace path prefix                                            |
| `LOOM_QUEUE_MAX_BYTES`   | `268435456` (256 MiB)    | In-memory write queue byte limit (non-negative integer, applies on restart)       |
| `LOOM_QUEUE_MAX_ITEMS`   | `1024`                   | In-memory write queue item limit (non-negative integer, applies on restart)       |

---

## Platform Support

| Platform                     | Status                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| Linux x86_64 / ARM64         | Supported (CI covers `ubuntu-latest` and `ubuntu-24.04-arm`)                        |
| Windows x64 / ARM64          | Supported (CI covers `windows-latest`; NTFS required for stable `dev:ino` identity) |
| macOS x86_64 / Apple Silicon | Supported (CI covers `macos-latest`)                                                |

---

## Development & Testing

Everything (server, browser UI, Pi extension, and tests) is written in TypeScript with zero web or backend frameworks and only two runtime dependencies (`gpt-tokenizer` and `image-size`). Run `pnpm build` after editing server, extension, or `web/` sources. Source checkouts run the TypeScript CLI directly, while npm packages ship compiled JavaScript under `dist/`.

```sh
pnpm start         # Build web assets and start the service
pnpm typecheck     # Type-check server + browser TypeScript
pnpm lint          # Biome lint and formatting check
pnpm docs:check    # Check bilingual documentation, links, and language switches
pnpm version:show  # Show package.json version and check README sync
pnpm version:sync  # Sync package.json version into README.md and README.zh-CN.md
pnpm version patch # Bump patch version, sync READMEs, commit, and tag (minor/major also supported)
pnpm test          # Run the full test suite in parallel (pass `-- -v` for verbose output)
pnpm test:pi       # End-to-end check against real Pi CLI
```

Regular tests run against local mock upstreams and require no real models or API keys. See [CONTRIBUTING.md](https://github.com/yanhuojiyusheng/context-loom/blob/main/CONTRIBUTING.md) for contribution guidelines.

---

## Documentation

Detailed technical docs (English primary, with Simplified Chinese translations under [`docs/zh-CN/`](https://github.com/yanhuojiyusheng/context-loom/tree/main/docs/zh-CN)):

- **Integration & UI**
  - [Pi Integration, Offline Replay & History Sync](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/pi-integration.md)
  - [DeepSeek Harness (DSH) Integration](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/dsh-integration.md)
  - [Pi Current & Historical Request Reconstruction](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/pi-current.md)
  - [Web UI, Token Estimation & Cost Accounting](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/web-ui-and-metrics.md)
  - [Context Model & Cache Impact](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/context-model.md)
- **Proxy, Operations & Storage Architecture**
  - [Proxy Protocols, HTTP API & Security Boundaries](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/proxy-and-storage.md)
  - [CLI Operations, Lifecycle & Diagnostic Logs](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/operations-and-diagnostics.md)
  - [Session Reliability & Read Isolation](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/session-reliability.md)
  - [Home Summary Index Performance](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/home-performance.md)
  - [Incremental Storage (schema 12)](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/storage-incremental.md) · [SQLite Journaling (WAL + FULL)](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/storage-journaling.md) · [Storage Migration & Recovery](https://github.com/yanhuojiyusheng/context-loom/blob/main/docs/storage-migration.md)

---

## License

Licensed under the **MIT + NO CLAUDE License (`MITNC-1.0`)** (`LicenseRef-MITNC-1.0`, source-available: MIT-style permissive terms excluding Anthropic, PBC and its affiliates). See [LICENSE](https://github.com/yanhuojiyusheng/context-loom/blob/main/LICENSE). Upstream pricing catalog data retains its original MIT license in [src/PI-PRICE-LICENSE.txt](https://github.com/yanhuojiyusheng/context-loom/blob/main/src/PI-PRICE-LICENSE.txt).

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.
