# OpenClaw Integration

**English** | [简体中文](zh-CN/openclaw-integration.md)

Context Loom integrates with **OpenClaw** (`openclaw/openclaw`) via a native zero-dependency ESM plugin (`openclaw.plugin.json` + `dist/extensions/openclaw/plugin.js`), loopback HTTP rewrite/ingest endpoints, read-only local history sync (`sessions.json`, `.jsonl`, and `openclaw-agent.sqlite`), and unified 7-day Trash cleanup.

## Installation & Connection Modes

### Option 1: One-Click Connect in Settings (Recommended)

1. Start Context Loom (`loom` or `npx context-loom`) and open **Settings → Agent Integrations**.
2. Context Loom detects `openclaw` on `PATH` and `$OPENCLAW_STATE_DIR` (default `~/.openclaw`).
3. Click **Connect** on the **OpenClaw** card.

When connected, Context Loom updates `~/.openclaw/openclaw.json`:

- Adds Context Loom's package root to `plugins.load.paths` (preserving any existing load paths).
- Enables `plugins.entries["context-loom"]` with `hooks.allowConversationAccess: true` and `hooks.allowModelRequest: true`, plus loopback `config.baseUrl` and `config.autoStart: true`.
- Stores non-secret rollback metadata in `~/.openclaw/.context-loom-managed.json`. Clicking **Disconnect** removes the managed path and entry while preserving all unrelated OpenClaw settings.

Reload or restart the OpenClaw Gateway (`openclaw plugins reload context-loom`) for changes to take effect.

> [!NOTE]
> If `~/.openclaw/openclaw.json` uses JSON5 comments/trailing commas or Context Loom was installed via `openclaw plugins install` (ClawHub or npm), Settings protects your configuration and never overwrites it automatically.

### Option 2: OpenClaw CLI (npm or ClawHub)

Install directly from npm (or from ClawHub once published):

```sh
openclaw plugins install npm:context-loom --force --accept-capabilities
```

To enable non-destructive proxy-side context editing via `before_model_request`, explicitly opt in under `~/.openclaw/openclaw.json`:

```json
{
  "plugins": {
    "entries": {
      "context-loom": {
        "enabled": true,
        "hooks": {
          "allowConversationAccess": true,
          "allowModelRequest": true
        },
        "config": {
          "enabled": true,
          "baseUrl": "http://127.0.0.1:18900",
          "autoStart": true
        }
      }
    }
  }
}
```

To install a local checkout during development:

```sh
openclaw plugins install --link /path/to/context-loom --force --accept-capabilities
```

## Capture, Editing & Safety Boundaries

- **Native `before_model_request` rewrite + capture**: When `hooks.allowModelRequest` is enabled, the plugin intercepts every embedded provider request (including multi-step tool loops), POSTs a sanitized copy to `POST /api/agents/openclaw/rewrite` on localhost, and returns `{ payload }` only when an active Context Loom edit modifies messages or system instructions.
- **Immutable field protection**: OpenClaw forbids mutating `tools`, `tool_choice`, `toolConfig`, `functions`, `function_call`, `model`, `access_programs`, `toolChoice`, and `generation_config.tool_choice` inside `before_model_request`. Both the Context Loom server and the OpenClaw plugin verify these fields before returning a rewritten payload; any drift is blocked and the original payload is sent untouched.
- **Observation-only fallback**: When `allowModelRequest` is disabled, the plugin still captures turns, token/cache usage (`input`, `output`, `cacheRead`, `cacheWrite`, `total`), latency (`durationMs`, `timeToFirstByteMs`), errors, and subagent lineage via `llm_input`, `llm_output`, `model_call_started`, `model_call_ended`, and `subagent_spawned`/`subagent_ended`.
- **Strict fail-open**: All loopback requests enforce a short timeout (`rewriteTimeoutMs` default `1000 ms`, `ingestTimeoutMs` default `2000 ms`) with `try/catch` and a 5-second backoff when Context Loom is offline. Hook errors never throw or block OpenClaw turns.
- **Loopback & privacy boundaries**: `baseUrl` is restricted to loopback HTTP (`http://127.0.0.1`, `http://localhost`, `http://[::1]`). Authorization headers/keys are stripped before storage, and OpenClaw incognito sessions are never captured or synced.
- **Native `/loom` command**: Run `/loom`, `/loom status`, or `/loom url` inside OpenClaw chat to inspect Context Loom connectivity without invoking a model turn.

## Read-Only History Sync & Unified Trash

Context Loom syncs local OpenClaw sessions read-only from `$OPENCLAW_STATE_DIR` (default `~/.openclaw`) plus any extra roots listed in `LOOM_OPENCLAW_SESSION_DIRS`:

- **Session metadata (`agents/<agentId>/sessions/sessions.json`)**: Reads titles (`label`, `autoLabel`, `displayName`), workspace/cwd, provider/model, token counters, and subagent parent relationships (`parentSessionId`, `spawnedBy`), skipping entries marked `incognito: true`.
- **Dual transcript backends**: Reads both per-agent SQLite (`agents/<agentId>/agent/openclaw-agent.sqlite` `transcript_events`, strictly ignoring `incognito-openclaw-agent.sqlite`) and JSONL transcripts (`agents/<agentId>/sessions/<sessionId>.jsonl`), automatically deduplicating by `(agentId, sessionId)`.
- **Deferred 7-day Trash cleanup**: Moving an OpenClaw session to Context Loom Trash never mutates `~/.openclaw` files directly; restoring from Trash is instant and lossless. Permanently purging from Trash—or letting the 7-day retention window expire—invokes the official CLI:

```sh
OPENCLAW_STATE_DIR=<state-dir> openclaw sessions delete <session-key> --agent <agent-id> --yes --json
```

If OpenClaw has already removed the session, Context Loom treats it as idempotent success. If `openclaw` is missing from `PATH`, the Gateway is offline, or the target is a protected main session, the item remains safely in Trash with the error surfaced.

## ClawHub Publishing Checklist

When publishing a new release of `context-loom` to ClawHub:

```sh
pnpm prepublishOnly
clawhub package publish <org>/context-loom --dry-run
clawhub package publish <org>/context-loom
```

`openclaw.plugin.json` is kept in version lockstep with `package.json` by `pnpm version:check` / `scripts/sync-version.ts`, and `package.json` declares `"openclaw": { "extensions": ["./dist/extensions/openclaw/plugin.js"] }` pointing at the compiled ESM entrypoint.
