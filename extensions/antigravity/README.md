# Context Loom for Google Antigravity

Connect Google Antigravity (CLI `agy`, Antigravity App 2.0, and IDE extensions) to a locally running [Context Loom](https://github.com/yanhuojiyusheng/context-loom) dashboard for unified session inspection, token & prompt cache hit tracking, thinking/tool-call visibility, compaction boundaries, and subagent lineage.

## How It Works

- **Read-only local transcript sync**: Context Loom reads Antigravity's local `transcript_full.jsonl` / `transcript.jsonl` files under `~/.gemini/antigravity-cli/brain/`, `~/.gemini/antigravity/brain/`, and `~/.gemini/antigravity-ide/brain/` strictly in read-only mode, without ever modifying Antigravity files or reading credentials.
- **Near real-time lifecycle hooks (`hooks.json`)**: Registers lightweight fail-open hooks on `SessionStart`, `PreInvocation`, `PostInvocation`, and `Stop`:
  - `SessionStart`, `PostInvocation`, and `Stop` send only conversation metadata (`conversationId`, `cwd`, `workspacePaths`, `transcriptPath`, `modelName`, `hookEventName`) to `http://127.0.0.1:18900/api/agents/antigravity/hook` so Context Loom records exact workspace directories and incrementally refreshes the session after each turn.
  - `PreInvocation` (`invocationNum === 0`) intercepts `/loom` locally before any model call, renders the response inline via `metadata.user_markdown`, and returns `terminationBehavior: "terminate"` so `/loom` consumes zero LLM tokens.
- **Unprefixed `/loom` slash command**: One-click Connect installs the standalone global skill into `~/.gemini/config/skills/loom/SKILL.md` so `/loom` appears in the `/` menu without a plugin prefix (`/loom status`, `/loom open`, `/loom sync`, `/loom start`, `/loom stop`, `/loom restart`, `/loom help`).
- **Strict fail-open & loopback-only**: `hook.mjs` and `loom.mjs` only connect to `http://127.0.0.1:<port>` or `http://localhost:<port>`, fail open when Context Loom is offline (`hook.mjs` times out in 1.2s, always emits `{}` on stdout, and exits `0`).
- **Scope**: Supports full read-only observability (per-turn tokens, prompt cache reads, thinking, tool calls, checkpoints, subagents). Does not intercept official managed model HTTP traffic or perform proxy-side context editing.
