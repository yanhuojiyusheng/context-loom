# OpenCode Integration

**English** | [简体中文](zh-CN/opencode-integration.md)

This document describes Context Loom's native OpenCode V2 server plugin (`extensions/opencode/`, exported at `context-loom/server`), streaming proxy capture and non-destructive context editing via `session.hook("model.request")`, read-only SQLite session history sync (both V2 `session_v2` and legacy V1 `session` schemas), and unified 7-day Trash with deferred `opencode session delete --standalone`.

Related docs: [Pi Integration, Offline Replay & History Sync](pi-integration.md) · [DeepSeek Harness (DSH) Integration](dsh-integration.md) · [Hermes Agent Integration](hermes-integration.md) · [Proxy Protocols, HTTP API & Security Boundaries](proxy-and-storage.md)

## Installation and Uninstallation

Context Loom exports its zero-dependency OpenCode V2 server plugin from `./server` (`extensions/opencode.js`) without conflicting with Pi (`pi.extensions`) or DeepSeek Harness (root `.` export).

- **Install via OpenCode CLI** (recommended once published):

  ```sh
  opencode plugin add context-loom
  ```

  Or add `"context-loom"` to `plugins` in `~/.config/opencode/opencode.jsonc`:

  ```jsonc
  {
    "plugins": ["context-loom"]
  }
  ```

- **Connect from the Web UI**: start Context Loom (`loom`), open **Settings → Agent Integrations**, and click **Connect** on the **OpenCode** card. Loom writes a managed plugin shim at `~/.config/opencode/plugins/context-loom.js` (leaving `opencode.jsonc` untouched); OpenCode watches `plugins/` and hot-reloads automatically.
- **Uninstall**:

  ```sh
  opencode plugin remove context-loom
  ```

  If you connected from **Settings → Agent Integrations**, clicking **Disconnect** removes only the Loom-managed shim under `~/.config/opencode/plugins/context-loom.js` (never touching `opencode.jsonc` entries or unmanaged files). Your recorded history in `~/.context-loom/` is preserved.

## Live Capture and Non-Destructive Context Editing

- **Native `model.request` routing**: the plugin registers `ctx.session.hook("model.request")` (zero body cloning, full streaming preserved) and rewrites `event.baseURL` to `http://127.0.0.1:<port>/proxy/@opencode/<encodeURIComponent(upstreamBaseUrl)>` while attaching `x-loom-client: opencode`, `x-loom-session`, `x-loom-provider`, `x-loom-cwd`, `x-loom-session-name`, `x-loom-purpose` (for `compaction`, `title`, `generate`), and `x-loom-origin: subagent` / `x-loom-parent-session` when applicable.
- **Full proxy-side context editing**: OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Interactions requests go directly through Context Loom's local HTTP proxy so drafts, diffs, and cache-impact previews work out of the box without touching OpenCode's `opencode.db`. Other endpoints (such as `/models` or Gemini `generateContent`) pass through transparently.
- **WebSocket fallback**: OpenCode routes that attempt session WebSocket pooling automatically fall back to HTTP SSE when pointed at the local HTTP proxy, ensuring turns remain captured and editable.
- **Strict fail-open and Bun-safe auto-start**: before rewriting `event.baseURL`, the plugin verifies local Loom liveness over loopback (cached with a short TTL). If Context Loom is offline or stopped, `event.baseURL` stays untouched so OpenCode talks directly to its configured provider. When `autoStart` is enabled inside OpenCode's Bun runtime, Context Loom locates `node` on `PATH` to launch the background server.

## Commands and Plugin Settings

- **`/loom [status|open|start|stop|restart|help]`**: registered via `ctx.command.transform`. Prints connection status, manages the local service, and opens the active session in the dashboard without triggering a model turn (`resume: false`).

Optional settings in `opencode.jsonc` using the object form:

```jsonc
{
  "plugins": [
    {
      "package": "context-loom",
      "options": {
        "enabled": true,
        "autoStart": true,
        "includeAuxiliary": true,
        "baseUrl": "http://127.0.0.1:18900"
      }
    }
  ]
}
```

| Option             | Default                  | Meaning                                                                            |
| ------------------ | ------------------------ | ---------------------------------------------------------------------------------- |
| `enabled`          | `true`                   | Enable or disable proxy routing in `model.request`                                 |
| `autoStart`        | `true`                   | Automatically start the local Context Loom service when it is not yet running      |
| `includeAuxiliary` | `true`                   | Also capture auxiliary OpenCode requests (`compaction`, `title`, `generate`)       |
| `baseUrl`          | `http://127.0.0.1:18900` | Local loopback HTTP URL (`127.0.0.1` or `localhost` only; remote URLs are ignored) |
| `dataDir`          | `~/.context-loom`        | Override the Context Loom data directory checked during liveness and auto-start    |

## Read-Only History Sync and Unified Trash

- **V2 & V1 read-only SQLite sync**: Context Loom opens `$XDG_DATA_HOME/opencode/opencode.db` (default `~/.local/share/opencode/opencode.db`), any channel databases (`opencode-*.db`), `OPENCODE_DB`, and extra directories listed in `LOOM_OPENCODE_SESSION_DIRS` strictly in read-only mode (`{ readOnly: true }`). Both OpenCode V2 (`session_v2`, `session_message`, `session_part`) and legacy V1 (`session`, `message`, `part`) tables are supported, deduplicating migrated sessions in favor of `session_v2`.
- **Turn reconstruction**: historical sessions reconstruct chronological user/assistant/tool turns, split `session_part` reasoning and tool call/result blocks, compaction boundaries, subagent lineage (`parent_id`), and OpenCode token totals (`input`, `output`, `reasoning`, `cache.read`, `cache.write`). Per-session identity fingerprints ensure activity in one session never invalidates or resurrects unrelated sessions.
- **Unified Trash and deferred CLI deletion**:
  - Deleting an OpenCode session from Home **without** checking local cleanup moves it into Loom's 7-day Trash only; `opencode.db` is untouched even after permanent purge.
  - Deleting an OpenCode session **with** local cleanup checked marks it as deferred (`localFileArchived.kind = "deferred"`). Restoring from Trash within 7 days is instant and lossless without touching OpenCode.
  - Permanently purging that Trash entry (single, batch, or 7-day expiry) runs OpenCode's official CLI `OPENCODE_DB=<dbPath> opencode session delete <sessionId> --standalone`. If the CLI fails, Context Loom keeps the item in Trash and surfaces the error; if the session was already removed in OpenCode, purge succeeds idempotently.
