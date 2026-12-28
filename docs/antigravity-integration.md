# Google Antigravity Integration

**English** | [简体中文](zh-CN/antigravity-integration.md)

This document describes Context Loom's integration with **Google Antigravity** (CLI `agy`, Antigravity App 2.0, and Antigravity IDE extensions): read-only local transcript synchronization across all three surfaces, native lifecycle hooks (`extensions/antigravity/`), token and prompt-cache tracking, compaction boundaries, subagent lineage, and scope boundaries.

Related docs: [Pi Integration, Offline Replay & History Sync](pi-integration.md) · [Hermes Agent Integration](hermes-integration.md) · [OpenClaw Integration](openclaw-integration.md) · [Proxy Protocols, HTTP API & Security Boundaries](proxy-and-storage.md)

## Installation and Uninstallation

Context Loom ships a zero-dependency native Antigravity plugin under `extensions/antigravity/` (`plugin.json`, `hooks.json`, `hook.mjs`, `loom.mjs`, `README.md`, and standalone global skill `skills/loom/SKILL.md`).

- **One-click connect from the Web UI (recommended)**:
  1. Start Context Loom locally (`loom` or `npx context-loom`).
  2. Open **Settings → Agent Integrations** and click **Connect** on the **Antigravity** card.
  3. Context Loom installs the managed plugin into `~/.gemini/config/plugins/context-loom/` and the unprefixed standalone `/loom` skill into `~/.gemini/config/skills/loom/` (both protected with `.context-loom-managed` markers so unmanaged user plugins or skills are never overwritten). Antigravity discovers newly installed plugins on the next turn (or after restarting Antigravity).
- **Manual installation**:

  ```sh
  mkdir -p ~/.gemini/config/plugins/context-loom ~/.gemini/config/skills/loom
  cp extensions/antigravity/{plugin.json,hooks.json,hook.mjs,loom.mjs,README.md} ~/.gemini/config/plugins/context-loom/
  cp extensions/antigravity/skills/loom/SKILL.md ~/.gemini/config/skills/loom/
  ```

- **Uninstall**: click **Disconnect** in **Settings → Agent Integrations** (removes only Loom-managed plugin and skill copies) or delete `~/.gemini/config/plugins/context-loom/` and `~/.gemini/config/skills/loom/`. Your recorded history in `~/.context-loom/` and Antigravity's local brain directories remain untouched.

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

The bundled Antigravity plugin registers four lightweight, fail-open `command` hooks at the plugin root (`hooks.json`):

- **`PreInvocation`**: on `invocationNum === 0`, intercepts `/loom` commands locally before any model call, prints the output inline via `metadata.user_markdown`, and returns `terminationBehavior: "terminate"` so no LLM turn or tokens are consumed. Normal prompts immediately return `{}`.
- **`SessionStart`**: reports `conversationId`, `cwd`, `workspacePaths`, `transcriptPath`, and `modelName` to `POST http://127.0.0.1:<port>/api/agents/antigravity/hook`. Context Loom caches the session's workspace `cwd` (`antigravity-meta.json`) so workspace filtering works across restarts.
- **`PostInvocation`** and **`Stop`**: trigger a debounced targeted incremental sync of that conversation's transcript so the Web UI refreshes shortly after each model step finishes.
- **Strict fail-open and loopback-only**: `hook.mjs` only communicates with `http://127.0.0.1:<port>` or `http://localhost:<port>` (honoring loopback `LOOM_URL`), enforces a 1.2s timeout, always writes `{}` to `stdout`, and exits `0` when Context Loom is offline.

## Slash Command (`/loom`)

One-click Connect installs `~/.gemini/config/skills/loom/SKILL.md` so `/loom` appears directly in the `/` menu without a plugin prefix, while `PreInvocation` executes it locally with zero LLM calls:

- **`/loom`** or **`/loom status`**: checks local Context Loom server health, syncs the current conversation, and prints the direct session dashboard URL (`http://127.0.0.1:18900/?session=<conversationId>`).
- **`/loom open`**: syncs the current conversation and opens it in your browser (or prints the direct URL).
- **`/loom sync`**: triggers an immediate Antigravity transcript sync.
- **`/loom start`** / **`/loom stop`** / **`/loom restart`**: manages the local Context Loom background service via the `loom` CLI.
- **`/loom help`**: shows available `/loom` subcommands.

## Capabilities and Boundaries

- **Supported**: unified Home session listing, workspace-scoped overview charts, exact per-turn input/output/cache-read token accounting, thinking and tool-call inspection, turn-to-turn diffs, compaction boundaries, subagent lineage, and read-only Trash hiding inside Context Loom.
- **Not supported for official managed models**: Google Antigravity's managed models (Gemini Neon, Helium, Carbon, Hydrogen, etc.) do not route through a local HTTP proxy or expose request-rewriting middleware, so Context Loom does **not** perform proxy-side context editing on Antigravity sessions, does **not** capture hidden built-in system instructions or full tool JSON schemas, and never mutates `~/.gemini/antigravity*` files.
