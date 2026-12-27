# Context Loom for Hermes Agent

Inspect every Hermes Agent LLM request, prompt cache hit/miss, token breakdown, turn-to-turn diff, and cost in [Context Loom](https://github.com/yanhuojiyusheng/context-loom) — and apply non-destructive session context edits without mutating Hermes's `state.db`.

## Features

- **Zero-config capture across all Hermes providers**: Works with OpenRouter, Anthropic, OpenAI, DeepSeek, Codex OAuth, Nous Portal, Bedrock, Ollama, and custom providers via the official `hermes_sdk` hooks and middleware.
- **Non-destructive context editing**: Draft and apply context edits (delete/edit turns, replace oversized tool outputs with placeholders, strip old reasoning blocks, presets) in Context Loom's Web UI; applied on outgoing model requests through `middleware.llm_request` while leaving Hermes's local session database untouched.
- **Auxiliary & subagent visibility**: Captures auxiliary model calls (`title_generation`, `compression`, `vision`, etc.) and links delegated subagent sessions to their parent session.
- **Loopback proxy interoperability**: When Hermes is launched via `loom wrap hermes` or routed through Context Loom's `/proxy/@hermes/...` endpoint, attaches Hermes-allowlisted local attribution headers (`x-context-loom-client`, `x-context-loom-session-id`, `x-context-loom-turn-id`, `x-context-loom-request-id`, `x-hermes-request-id`) and skips duplicate SDK ingestion.
- **Fail-open by design**: If Context Loom is not running locally, the plugin backs off and never blocks or fails Hermes turns.

## Installation

### From the Hermes Plugin Catalog

```bash
hermes plugins install context-loom --enable
```

### Start Context Loom locally

Context Loom runs as a local Node.js (>= 24) server on `http://127.0.0.1:18900`:

```bash
npx context-loom
# or install globally: npm install -g context-loom && loom
```

Verify the connection inside Hermes chat with `/loom` or from the terminal with `hermes loom`.

## Configuration

Configure under `plugins.entries.context-loom.settings` in `~/.hermes/config.yaml`:

| Setting               | Type   | Default                  | Description                                                                             |
| --------------------- | ------ | ------------------------ | --------------------------------------------------------------------------------------- |
| `loom_url`            | `str`  | `http://127.0.0.1:18900` | Local Context Loom loopback HTTP URL (only `127.0.0.1` and `localhost` are accepted).   |
| `enable_context_edit` | `bool` | `true`                   | Query Context Loom for active session context-edit rules before sending model requests. |
| `capture_auxiliary`   | `bool` | `true`                   | Report auxiliary model calls (titling, compression, vision, MoA) to Context Loom.       |
| `rewrite_timeout_ms`  | `int`  | `250`                    | Maximum milliseconds to wait for context-edit rewrites before failing open.             |

You can also pass `LOOM_URL` (declared under `optional_env`) when Context Loom listens on a custom loopback port.

## Security & Privacy Disclosure

- **Loopback-only local network calls**: This plugin communicates exclusively with a locally running Context Loom HTTP server on `127.0.0.1` or `localhost` (`GET /api/status`, `POST /api/agents/hermes/rewrite`, `POST /api/agents/hermes/ingest`). Non-loopback URLs are refused. No data is sent to any remote server.
- **Local storage of conversation payloads**: While Context Loom is running and this plugin is enabled, outgoing model request bodies (system prompt, tool schemas, messages), responses, usage counters, auxiliary calls, and subagent links are sent over loopback to Context Loom and stored in Context Loom's local SQLite database (`~/.context-loom/loom.sqlite` by default). Authentication headers and API keys are never collected or forwarded.
- **Background worker thread**: Uses a single bounded daemon worker thread inside the plugin process to deliver ingest payloads asynchronously so Hermes turns are not delayed; the thread stops cleanly on plugin unload.
- **No external binaries, no self-update, no credential access**: Uses only Python's standard library and public `hermes_sdk` APIs. Does not read `.env`, `auth.json`, or any credential store, does not run shell commands, and does not modify Hermes core files or `state.db`.
