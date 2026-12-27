# Codex CLI Integration

**English** | [简体中文](zh-CN/codex-integration.md)

Context Loom integrates with **OpenAI Codex CLI** (`openai/codex`) through local HTTP proxy routing (`~/.codex/config.toml` or `loom wrap codex`), a managed fail-open `SessionStart` hook, read-only local history sync, and unified 7-day Trash cleanup.

## Connection Modes

Codex CLI does not provide a blocking in-process model-request plugin hook (`PreModelRequest` and `PostModelRequest` are async observer-only hooks). Context Loom therefore provides two clean proxy-routing modes:

### Option 1: One-Click Connect in Settings (Persistent)

1. Start Context Loom (`loom` or `npx context-loom`) and open **Settings → Agent Integrations**.
2. Context Loom automatically detects `codex` on `PATH` and `$CODEX_HOME` (default `~/.codex`).
3. Click **Connect** on the **Codex CLI** card.

When connected, Context Loom:

- Detects your active upstream without reading or storing secret tokens:
  - **ChatGPT login (`auth.json` OAuth)**: routes through `http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Fchatgpt.com/backend-api/codex` (preserving the trailing `/backend-api/codex` suffix required by Codex backend routing).
  - **OpenAI API key**: routes through `http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Fapi.openai.com%2Fv1`.
  - **Custom `model_provider` in `config.toml`**: wraps `[model_providers.<id>].base_url` and sets `supports_websockets = false`.
- Sets `[features] responses_websockets = false` and `responses_websockets_v2 = false` so Codex uses standard HTTP SSE `/responses` instead of incremental WebSockets, avoiding fallback delays and enabling full proxy capture and non-destructive context editing.
- Installs a managed fail-open `SessionStart` command hook in `$CODEX_HOME/hooks.json` (preserving any existing user hooks) so launching `codex` automatically ensures the local Context Loom service is running.
- Saves non-secret rollback state in `$CODEX_HOME/.context-loom-codex.json`. Clicking **Disconnect** restores your exact original `config.toml` keys and removes only the managed Context Loom hook entry.

> [!NOTE]
> If your `config.toml` already points to Context Loom manually without `.context-loom-codex.json`, Settings marks it as **Manual Codex config** and never overwrites or removes it.

### Option 2: Zero-Config Wrapper (`loom wrap codex`)

To capture a single Codex session without touching `~/.codex/config.toml` or `hooks.json`:

```sh
loom wrap codex
loom wrap codex exec "summarize the test failures"
loom wrap --upstream https://relay.example.com/v1 codex
```

`loom wrap codex` starts Context Loom if needed, detects your upstream (or uses `--upstream`), and prepends Codex CLI `-c` overrides (`-c openai_base_url="..." -c features.responses_websockets=false -c features.responses_websockets_v2=false`, or `model_providers.<id>.base_url` for custom providers) while also injecting `OPENAI_BASE_URL` for older builds. Use `--no-start` to run `codex` directly without proxy capture if Context Loom is stopped.

## Wire Compatibility & Attribution

- **Compressed request bodies**: Codex CLI compresses HTTP `/responses` request bodies with `Content-Encoding: zstd` (or `gzip`). Context Loom decompresses incoming `zstd`, `gzip`, `deflate`, and `br` request bodies using Node 24's built-in `node:zlib` (with a 32 MiB decompressed cap), forwards original compressed bytes untouched when unmodified, and forwards plain UTF-8 JSON (removing `content-encoding`) when a proxy-side context edit rewrites the request.
- **Native session & subagent attribution**: Context Loom extracts Codex's native `session_id`, `x-codex-turn-metadata`, `x-codex-parent-thread-id`, `x-openai-subagent`, and `prompt_cache_key` fields so live proxy captures merge seamlessly with synced local history and display subagent lineage.
- **Privacy boundary**: Authorization headers and ChatGPT/API tokens are forwarded upstream without ever being persisted to SQLite.

## Read-Only History Sync & Unified Trash

Context Loom syncs local Codex CLI sessions read-only from `$CODEX_HOME` (default `~/.codex`) plus any extra roots listed in `LOOM_CODEX_SESSION_DIRS`:

- **Rollout JSONL (`sessions/**/rollout-*.jsonl` and `archived_sessions/rollout-*.jsonl`)**: Parses `session_meta`, `turn_context`, `response_item` (`message`, `reasoning`, `function_call`, `function_call_output`, `custom_tool_call`, `custom_tool_call_output`, `local_shell_call`), `token_count`, `token_usage_record`, and `compacted` entries.
- **SQLite enrichment & paginated history**: Reads `$CODEX_HOME/state_5.sqlite` (`threads` and `thread_spawn_edges`) read-only for custom thread names, titles, archive status, and subagent edges, and falls back to `$CODEX_HOME/thread_history_1.sqlite` (`thread_items`) for migrated sessions without a rollout JSONL file (automatically deduplicated).
- **Deferred 7-day Trash cleanup**: Moving a Codex session to Context Loom Trash never deletes rollout files directly (which would leave broken `rollout_path` references in `state_5.sqlite`). Restoring from Trash is instant and lossless. Permanently purging from Trash—or letting the 7-day retention window expire—invokes the official CLI:

```sh
CODEX_HOME=<codex-home> codex delete --force <session-id>
```

If Codex has already deleted the session, Context Loom treats it as idempotent success; if the CLI fails or `codex` is missing from `PATH`, the item remains safely in Trash with the error surfaced.

## Known Limitations

- **Enterprise managed policies**: If Codex is locked down by managed `requirements.toml` that forbids local `openai_base_url` or `model_providers` overrides, Codex itself ignores local proxy routing.
- **Custom endpoint behavior in Codex**: When `openai_base_url` points to a non-default loopback address, Codex may disable certain built-in automatic approval reviewers (such as Guardian auto-review) and fall back to standard user approval prompts.
