# Context Loom for Hermes Agent

Inspect every Hermes Agent LLM request, prompt cache hit/miss, token breakdown, turn-to-turn diff, and cost in [Context Loom](https://github.com/yanhuojiyusheng/context-loom) — and optionally apply non-destructive session context edits without mutating Hermes's `state.db`.

## Features

- **Authenticated loopback capture across all Hermes providers**: Works with OpenRouter, Anthropic, OpenAI, DeepSeek, Codex OAuth, Nous Portal, Bedrock, Ollama, and custom providers via the official `hermes_sdk` hooks and middleware. Before sending any conversation data or accepting edits, the plugin authenticates the local Context Loom server with an HMAC-SHA256 challenge-response handshake using `LOOM_AUTH_TOKEN`.
- **Opt-in non-destructive context editing (disabled by default)**: When explicitly enabled (`enable_context_edit: true`), `middleware.llm_request` queries the verified local Context Loom server and may return a `ReplaceRequest` that **replaces outgoing model request fields including messages, system instructions (`system`/`instructions`), `model`, and `tools`/`tool_choice`** while leaving Hermes's `state.db` untouched.
- **Auxiliary & subagent visibility**: Captures auxiliary model calls (`title_generation`, `compression`, `vision`, etc.) and links delegated subagent sessions to their parent session.
- **Loopback proxy interoperability**: When Hermes is launched via `loom wrap hermes` or routed through Context Loom's `/proxy/@hermes/...` endpoint and the paired server verifies cleanly, attaches only Hermes-allowlisted local attribution headers (`x-context-loom-client`, `x-context-loom-session-id`, `x-context-loom-turn-id`, `x-context-loom-request-id`, `x-hermes-request-id`) and skips duplicate SDK ingestion.
- **Fail-open and fail-closed on unverified listeners**: If `LOOM_AUTH_TOKEN` is unset, Context Loom is offline, or service verification fails, the plugin skips both capture and editing and leaves the original model request intact.

## Installation & Pairing

### 1. Install from the Hermes Plugin Catalog

```bash
hermes plugins install context-loom --enable
```

### 2. Start Context Loom locally

Context Loom runs as a local Node.js (>= 24) server on `http://127.0.0.1:18900`:

```bash
npx context-loom
# or install globally: npm install -g context-loom && loom
```

### 3. Pair Hermes with your local Context Loom server

Print your local pairing command from Context Loom and save it into Hermes's secret store:

```bash
loom pair hermes
# prints: hermes loom --pair <token>
hermes loom --pair <token>
```

(If you connect Hermes from Context Loom's Web UI under **Settings → Agent Integrations**, Context Loom pairs automatically.)

Verify the connection inside Hermes chat with `/loom` or from the terminal with `hermes loom`.

### 4. Opt in to context editing (optional)

Context editing is **disabled by default**. To enable it after pairing:

```bash
hermes loom --context-edit on
# or set plugins.entries.context-loom.settings.enable_context_edit: true in ~/.hermes/config.yaml
```

> **Note**: When `enable_context_edit` is enabled, the paired Context Loom server can replace outgoing request fields — including **messages, system instructions (`system`/`instructions`), `model`, and `tools`/`tool_choice`** — before each request is sent to the provider. Hermes's local `state.db` is never modified.

## Configuration

Configure under `plugins.entries.context-loom.settings` in `~/.hermes/config.yaml`:

| Setting               | Type   | Default                  | Description                                                                                                                                                    |
| --------------------- | ------ | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loom_url`            | `str`  | `http://127.0.0.1:18900` | Local Context Loom loopback HTTP URL (only `127.0.0.1` and `localhost` are accepted).                                                                          |
| `enable_context_edit` | `bool` | `false`                  | **Opt-in**: query the paired, verified Context Loom server for active session context edits (can replace messages, system instructions, `model`, and `tools`). |
| `capture_auxiliary`   | `bool` | `true`                   | Report auxiliary model calls (titling, compression, vision, MoA) to the verified local Context Loom server.                                                    |
| `rewrite_timeout_ms`  | `int`  | `1000`                   | Maximum milliseconds to wait for context-edit rewrites before failing open.                                                                                    |

Optional environment variables (read exclusively via `services.secrets.get`, declared under `optional_env`):

- `LOOM_AUTH_TOKEN`: Shared pairing secret used to mutually authenticate the local Context Loom service before sending conversation data or accepting edits.
- `LOOM_URL`: Override when Context Loom listens on a custom loopback port.

## Security & Privacy Disclosure

- **Paired-service authentication before capture or editing**: Before sending any conversation data (`POST /api/agents/hermes/ingest`, `POST /api/agents/hermes/rewrite`) or attaching proxy routing headers, the plugin authenticates the local Context Loom listener on the same TCP connection via `POST /api/agents/hermes/handshake` (HMAC-SHA256 challenge-response over `LOOM_AUTH_TOKEN`). Every authenticated request and response is additionally MAC-verified (`X-Loom-Hermes-Auth` / `X-Loom-Hermes-Response-Auth`). If `LOOM_AUTH_TOKEN` is missing or verification fails, both capture and editing are skipped and the original model request is left intact.
- **Opt-in request rewriting scope**: Context editing (`enable_context_edit`) is **off by default**. When explicitly enabled by the user, verified `ReplaceRequest` responses can replace outgoing `messages`/`input`, system instructions (`system`/`instructions`), `model`, and `tools`/`tool_choice` (restricted to Hermes's allowed model input fields). Hermes's local `state.db` is never modified.
- **Loopback-only local network calls**: Communicates exclusively with a locally running Context Loom HTTP server on `127.0.0.1` or `localhost`. Non-loopback URLs are refused. No data is sent to any remote server.
- **Local storage of conversation payloads**: Only after pairing and successful service verification, outgoing model request bodies (system prompt, tool schemas, messages), responses, usage counters, auxiliary calls, and subagent links are sent over loopback to Context Loom and stored in Context Loom's local SQLite database (`~/.context-loom/loom.sqlite` by default). Authentication headers and provider API keys are stripped and never forwarded.
- **Background worker thread**: Uses a single bounded daemon worker thread inside the plugin process to deliver authenticated ingest payloads asynchronously so Hermes turns are not delayed; the thread stops cleanly on plugin unload.
- **No external binaries, no self-update, no direct file/credential reads**: Uses only Python's standard library and public `hermes_sdk` APIs. Reads only its declared `optional_env` values (`LOOM_URL`, `LOOM_AUTH_TOKEN`) via `services.secrets.get`, never reads `.env` / `auth.json` / disk token files directly, runs no shell commands, and never modifies Hermes core files or `state.db`.
- **License**: `MITNC-1.0` (matching the repository `LICENSE`).
