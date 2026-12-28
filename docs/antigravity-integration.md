# Google Antigravity Integration

**English** | [简体中文](zh-CN/antigravity-integration.md)

This document describes Context Loom's integration with **Google Antigravity** (CLI `agy`, Antigravity App 2.0, and Antigravity IDE extensions): read-only local transcript synchronization across all three surfaces, native lifecycle hooks (`extensions/antigravity/`), token and prompt-cache tracking, compaction boundaries, subagent lineage, and scope boundaries.

Related docs: [Pi Integration, Offline Replay & History Sync](pi-integration.md) · [Hermes Agent Integration](hermes-integration.md) · [OpenClaw Integration](openclaw-integration.md) · [Proxy Protocols, HTTP API & Security Boundaries](proxy-and-storage.md)

## Installation and Uninstallation

Context Loom ships a zero-dependency native Antigravity plugin under `extensions/antigravity/` (`plugin.json`, `hooks.json`, `hook.mjs`, `assets/logo.svg`, and `README.md`, verified with `agy plugin validate --strict`).

- **One-click connect from the Web UI (recommended)**:
  1. Start Context Loom locally (`loom` or `npx context-loom`).
  2. Open **Settings → Agent Integrations** and click **Connect** on the **Antigravity** card.
  3. Context Loom installs the managed plugin into `~/.gemini/config/plugins/context-loom/` (with a `.context-loom-managed` marker so unmanaged user plugins are never overwritten). Antigravity discovers newly installed plugins on the next turn (or after restarting Antigravity).
- **Install via Antigravity CLI (`agy`)**:

  ```sh
  agy plugin install https://github.com/yanhuojiyusheng/context-loom/tree/main/extensions/antigravity
  ```

- **Uninstall**: click **Disconnect** in **Settings → Agent Integrations** (removes only Loom-managed plugin copies), run `agy plugin uninstall context-loom`, or delete `~/.gemini/config/plugins/context-loom/`. Your recorded history in `~/.context-loom/` and Antigravity's local brain directories remain untouched.

## Read-Only Multi-Surface History Sync

Context Loom discovers and parses Antigravity's local JSONL transcripts strictly in read-only mode across all three official surfaces:

- **Antigravity CLI (`agy`)**: `~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/`
- **Antigravity App (2.0)**: `~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/`
- **Antigravity IDE Extensions**: `~/.gemini/antigravity-ide/brain/<conversationId>/.system_generated/logs/`
- **Custom directories**: override the default discovery root with `ANTIGRAVITY_BRAIN_DIR`, or append additional roots via `LOOM_ANTIGRAVITY_SESSION_DIRS` (path-delimiter separated).

For each conversation directory, Context Loom prefers `transcript_full.jsonl` and falls back to `transcript.jsonl`:

- **Exact per-turn tokens and prompt-cache hits**: `PLANNER_RESPONSE` and `CHECKPOINT` records include uncached `input_tokens`, `cache_read_tokens`, and `output_tokens`, which Context Loom normalizes into OpenAI-compatible `prompt_tokens = input_tokens + cache_read_tokens` so cache hit rates and workspace charts stay accurate.
- **Full conversation and tool visibility**: reconstructs `<USER_REQUEST>` user prompts, `SYSTEM_MESSAGE` steps, assistant replies, full `thinking` reasoning blocks, `tool_calls`, correlated `GENERIC` tool outputs (with exit codes and errors), and `ERROR_MESSAGE` failures.
- **Compaction checkpoints**: `CHECKPOINT` entries reset the reconstructed context window to the compacted summary while preserving the compaction call's token usage.
- **Subagent lineage**: reads `.system_generated/subagents/*.json` to link child subagent conversations to their `parentSession`, attach subagent role labels, and infer workspace `cwd` from `workspaceUris`.

## Near Real-Time Lifecycle Hooks (`hooks.json`)

The bundled Antigravity plugin registers three lightweight, fail-open `command` hooks at the plugin root (`hooks.json`):

- **`SessionStart`**: reports `conversationId`, `cwd`, `workspacePaths`, `transcriptPath`, and `modelName` to `POST http://127.0.0.1:<port>/api/agents/antigravity/hook`. Context Loom caches the session's workspace `cwd` (`antigravity-meta.json`) so workspace filtering works across restarts.
- **`PostInvocation`** and **`Stop`**: trigger a debounced targeted incremental sync of that conversation's transcript so the Web UI refreshes shortly after each model step finishes.
- **Strict fail-open and loopback-only**: `hook.mjs` only communicates with `http://127.0.0.1:<port>` or `http://localhost:<port>` (honoring loopback `LOOM_URL`), enforces a 1.2s timeout, always writes `{}` to `stdout`, and exits `0` when Context Loom is offline.

## Capabilities and Boundaries

- **Supported**: unified Home session listing, workspace-scoped overview charts, exact per-turn input/output/cache-read token accounting, thinking and tool-call inspection, turn-to-turn diffs, compaction boundaries, subagent lineage, and unified 7-day Trash deletion for Antigravity CLI sessions.
- **Deferred 7-day Trash cleanup (`agy conversations clean`)**: Moving an Antigravity CLI session to Context Loom Trash never modifies `~/.gemini/antigravity-cli/` immediately—restoring from Trash within 7 days is instant and lossless. When you permanently purge a Trash entry (or the 7-day retention window expires), Context Loom invokes the official CLI:

  ```sh
  agy conversations clean --yes <conversationId>
  ```

  Already-deleted conversations are treated as idempotent success; if `agy` is unavailable or returns an error, the session remains safely in Trash with the error surfaced. Antigravity App 2.0 (`~/.gemini/antigravity/`) and IDE (`~/.gemini/antigravity-ide/`) sessions are not managed by `agy conversations clean` and remain read-only on disk (move to Loom Trash without local deletion or delete inside Antigravity).
- **Not supported for official managed models**: Google Antigravity's managed models (Gemini Neon, Helium, Carbon, Hydrogen, etc.) do not route through a local HTTP proxy or expose request-rewriting middleware, so Context Loom does **not** perform proxy-side context editing on Antigravity sessions and does **not** capture hidden built-in system instructions or full tool JSON schemas.
