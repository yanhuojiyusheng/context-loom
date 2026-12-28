# Hermes Agent Integration

**English** | [简体中文](zh-CN/hermes-integration.md)

This document describes Context Loom's native `hermes_sdk` Python plugin (`extensions/hermes/`), paired-service HMAC-SHA256 authentication, opt-in non-destructive context editing through `middleware.llm_request`, read-only SQLite session history sync, unified 7-day Trash with deferred `hermes sessions delete`, and Hermes Marketplace packaging.

Related docs: [Pi Integration, Offline Replay & History Sync](pi-integration.md) · [DeepSeek Harness (DSH) Integration](dsh-integration.md) · [Proxy Protocols, HTTP API & Security Boundaries](proxy-and-storage.md)

## Installation, Pairing, and Uninstallation

Context Loom ships a zero-dependency `hermes_sdk` Python plugin under `extensions/hermes/` alongside the local Context Loom server (`loom`).

- **Install from Hermes Marketplace and pair** (recommended once published):

  ```sh
  hermes plugins install context-loom --enable
  loom pair hermes
  hermes loom --pair <token>
  ```

- **Connect from the Web UI**: start Context Loom (`loom`), open **Settings → Agent Integrations**, and click **Connect** on the **Hermes Agent** card. Loom copies the managed plugin files into `~/.hermes/plugins/context-loom`, runs `hermes plugins enable context-loom`, and automatically pairs `LOOM_AUTH_TOKEN` via `hermes loom --pair <token>`. You can also re-pair or toggle opt-in context editing directly from the Hermes card in Settings.
- **Verify plugin health and pairing in Hermes**:

  ```sh
  hermes plugins validate extensions/hermes --require-sdk
  hermes loom
  ```

- **Uninstall**:

  ```sh
  hermes plugins remove context-loom
  ```

  If you connected from **Settings → Agent Integrations**, clicking **Disconnect** disables the plugin and removes only Loom-managed plugin copies (never deleting a Marketplace or manual install). Your recorded history in `~/.context-loom/` is preserved.

## Live Capture, Paired-Service Authentication, and Opt-In Context Editing

- **Mutual HMAC-SHA256 paired-service authentication**: Context Loom generates a local pairing secret (`~/.context-loom/.hermes-auth-token`, mode `0600`, overridable via `LOOM_AUTH_TOKEN`). The Hermes plugin reads `LOOM_AUTH_TOKEN` exclusively through Hermes's `services.secrets.get("LOOM_AUTH_TOKEN")` (declared under `optional_env`, never reading `.env` or disk files directly). Before sending any conversation data or accepting any request edits, the plugin authenticates the local Context Loom listener on the same TCP connection via `POST /api/agents/hermes/handshake` and verifies HMAC-SHA256 request/response signatures (`X-Loom-Hermes-Auth` / `X-Loom-Hermes-Response-Auth`). When `LOOM_AUTH_TOKEN` is unset or verification fails, both capture and editing are skipped and the original model request is left intact.
- **SDK middleware + hooks**: the plugin registers `middleware.llm_request` plus six observer hooks (`post_api_request`, `api_request_error`, `pre_auxiliary_call`, `post_auxiliary_call`, `subagent_start`, and `on_session_finalize`). Because capture runs inside Hermes's SDK lifecycle, it works across every Hermes model provider (including OAuth, custom gateways, and Bedrock) without changing provider credentials or base URLs.
- **Opt-in non-destructive context editing (disabled by default)**: `enable_context_edit` defaults to `false`. When explicitly enabled (`hermes loom --context-edit on`, Settings → Agent Integrations → Hermes Agent, or `enable_context_edit: true` in `~/.hermes/config.yaml`), `middleware.llm_request` calls `POST http://127.0.0.1:<port>/api/agents/hermes/rewrite` after verifying the paired service (default timeout `1000 ms`). When a verified Context Loom edit applies to the current session, the plugin returns a `ReplaceRequest` that **can replace outgoing request fields including messages, system instructions (`system`/`instructions`), `model`, and `tools`/`tool_choice`** (within Hermes's allowed model input fields) while keeping `state.db` untouched. Both the original and forwarded requests are stored in Loom so diffs stay verifiable.
- **Strict fail-open and loopback-only transport**: the Python client uses Python's standard library `http.client` strictly over `http://127.0.0.1:<port>` or `http://localhost:<port>` and refuses all remote URLs. If Context Loom is offline, unverified, or times out, a 5-second circuit-breaker backoff keeps Hermes model turns unaffected with near-zero overhead.
- **Proxy deduplication**: if you also launch Hermes through `loom wrap hermes` or point a provider base URL at `/proxy/@hermes/<encodedUpstream>`, `middleware.llm_request` verifies the paired service first, then attaches Hermes-allowlisted owned local routing tags (`x-context-loom-client`, `x-context-loom-session-id`, `x-context-loom-turn-id`, `x-context-loom-request-id`, and `x-hermes-request-id`) and skips duplicate SDK ingest.
- **Usage normalization**: Hermes reports uncached `input_tokens` separately from `cache_read_tokens` and `cache_write_tokens`. Context Loom normalizes them into OpenAI-compatible total `prompt_tokens = input_tokens + cache_read_tokens + cache_write_tokens` so cache hit rates and cost estimates stay accurate.

## Commands and Plugin Settings

- **`/loom`** (in-session slash command): probes the local Context Loom server, verifies pairing status, displays opt-in context-editing and auxiliary-capture settings, and prints a direct link to the active session in the Loom dashboard.
- **`hermes loom [--url <url>] [--pair <token>] [--context-edit on|off]`** (CLI command): checks local Context Loom status and pairing, stores `LOOM_AUTH_TOKEN` via Hermes's `services.secrets.set`, or toggles opt-in `enable_context_edit` via `services.settings.set`.
- **`loom pair hermes`** (Context Loom CLI): prints the local `hermes loom --pair <token>` command for the current data directory.

Optional settings under `plugins.entries.context-loom.settings` in `~/.hermes/config.yaml`:

| Setting               | Default                  | Meaning                                                                                                                                            |
| --------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loom_url`            | `http://127.0.0.1:18900` | Loopback HTTP URL of the local Context Loom server (also honors `LOOM_URL`)                                                                        |
| `enable_context_edit` | `false`                  | **Opt-in**: apply active Context Loom session edits via `middleware.llm_request` (can replace messages, system instructions, `model`, and `tools`) |
| `capture_auxiliary`   | `true`                   | Capture auxiliary model calls (`context_compression`, `title_generation`, and more) when paired and verified                                       |
| `rewrite_timeout_ms`  | `1000`                   | Synchronous rewrite timeout in milliseconds (`50`–`2000`, strict fail-open)                                                                        |

## Read-Only History Sync and Unified Trash

- **Multi-profile SQLite sync**: Context Loom opens `$HERMES_HOME/state.db` (default `~/.hermes/state.db`, or `%LOCALAPPDATA%/hermes/state.db` on Windows), every profile under `$HERMES_HOME/profiles/*/state.db`, and any extra directories listed in `LOOM_HERMES_SESSION_DIRS` strictly in read-only mode (`{ readOnly: true }`). Context Loom never writes to or deletes rows in `state.db` directly.
- **Turn reconstruction**: historical sessions reconstruct system prompts (`system_prompts` hash lookup), chronological user/assistant/tool turns, `tool_calls`, reasoning blocks, in-place compaction boundaries (`compacted` / `_compressed_summary`), subagent lineage (`parent_session_id` / `_delegate_from`), and per-session token totals. Per-session identity fingerprints ensure activity in one Hermes session never triggers re-parsing or Trash resurrection for unrelated sessions.
- **Unified Trash and deferred CLI deletion**:
  - Deleting a Hermes session from Home **without** checking local cleanup moves it into Loom's 7-day Trash only; Hermes's `state.db` is untouched even after permanent purge.
  - Deleting a Hermes session **with** local cleanup checked moves it into Loom's 7-day Trash marked as deferred (`localFileArchived.kind = "deferred"`). Restoring from Trash within 7 days is instant and lossless without touching Hermes.
  - Permanently purging that Trash entry (single, batch, or 7-day expiry) runs Hermes's official CLI `HERMES_HOME=<profileDir> hermes sessions delete <sessionId> --yes`. If Hermes reports an active/busy turn or refuses deletion, Context Loom keeps the item in Trash and surfaces the CLI error.
