# DeepSeek Harness (DSH) Integration

**English** | [简体中文](zh-CN/dsh-integration.md)

This document describes Context Loom's Cordis bundle for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness), transparent request interception without changing DSH's configured endpoints, wire-extension handling, configuration options, and current boundaries.

Related docs: [Pi Integration, Offline Replay & History Sync](pi-integration.md) · [Proxy Protocols, HTTP API & Security Boundaries](proxy-and-storage.md)

## Installation and Uninstallation

Context Loom ships both a Pi extension and a DSH bundle (`dsh.bundle` pointing at `cordis.patch.yml`) in the same npm package with zero runtime dependencies on `@deepseek-ai/*`.

- **Connect from the Web UI**: open **Settings → Agent Integrations** to auto-detect locally installed Pi and DSH runtimes and connect or disconnect individual DSH profiles (`web`, custom profiles, or initialized `desktop` profiles) in one click.

- **Install into a DSH profile** (for example `web` or a custom profile):

  ```sh
  dsh plugin --profile web add context-loom
  ```

- **Install from a local checkout** (development):

  ```sh
  pnpm build
  dsh plugin --profile web add link:/path/to/context-loom
  ```

- **Verify the composed bundle layer**:

  ```sh
  dsh --profile web --dump-config
  ```

- **Uninstall**:

  ```sh
  dsh plugin --profile web remove context-loom
  ```

  Removing the bundle preserves your recorded history under `~/.context-loom/`.

## Transparent Proxy Interception and Failover

- The Cordis plugin declares `inject = ['llm']` only, so it activates across `web`, `desktop`, `headless`, `acp`, `sdk`, and minimal DSH profiles.
- It attaches a global `llm/stream` waterfall listener (`{ global: true }`) so main sessions, isolated agent presets, and subagents are all covered, binding per-call metadata (`sessionId`, `provider`, `cwd`, session title, `purpose`, `origin`, and `parentSession`) through `AsyncLocalStorage` across every async iteration step.
- Rather than asking you to rewrite `baseURL` (which would break `deepseek-account` origin checks and `dsh_session_log` hostname checks), the plugin intercepts matching `POST` inference requests inside `globalThis.fetch` for `/messages`, `/chat/completions`, `/responses`, `/interactions`, and `/interactions:createPerUserQuota` (without URL query strings) and rewrites only those calls to `http://127.0.0.1:<port>/proxy/<encodedUpstream><endpoint>`.
- Non-inference traffic (`/v1/files` uploads, `/models` discovery, OAuth, telemetry, `web_fetch`, MCP, and query-parameterized endpoints) passes straight through untouched.
- **Direct failover**: if Loom is not running, fails its loopback probe, or refuses the local connection (`ECONNREFUSED`), the plugin immediately forwards the untouched original request directly to upstream without `x-loom-*` headers and retries background service recovery after a 5-second cooldown.
- **Clean HMR and unload**: fetch interception and stream listeners live inside a single `ctx.effect()` disposer so toggling the bundle off or reloading configuration unwinds cleanly.

## Wire Extensions, Diagnostic Headers, and UI Metadata

- **Response diagnostic headers**: the proxy forwards `x-ds-trace-id`, `x-ds-request-id`, `x-deepseek-request-id`, `x-request-id`, and `request-id` back to DSH so attempt logs retain provider request and trace identifiers.
- **`dsh_session_log` and `dsh_plugin_packages`**: upstream always receives the exact unmodified wire body (including when proxy-side context editing rewrites `messages` or `tools`). Before persisting to SQLite, Context Loom replaces `dsh_session_log` with a compact metadata stub (`__loomOmitted`, `version`, `sessionFormatVersion`, `afterSeq`, `throughSeq`, `eventCount`, `approxBytes`) so multi-megabyte session-log uploads neither bloat local storage nor pollute request diffs. Both `dsh_session_log` and `dsh_plugin_packages` are excluded from raw request text diffs.
- **Messages block support**: the web UI renders DSH mid-conversation `tool_addition` / `tool_removal` blocks as tool-change blocks, displays Anthropic Files API `image` references (`source.type = "file"`, `file_id`), and preserves `defer_loading` flags on tool definitions.
- **Session attribution**: requests captured from DSH carry `client: "dsh"` (along with optional `purpose`, `origin`, and `parentSession`). The Home view shows a `DSH` badge without showing a "No Pi History" warning, matches DSH `subagent` sessions in the **Subagent / Auto** quick filter, and skips Pi disk-history scans for DSH sessions.

## Slash Command (`/loom`)

When a profile mounts DSH's `commands` service, the plugin automatically registers `/loom`:

- `/loom` or `/loom status`: show local service status, proxy state, and a direct link to the active DSH session in the Loom web UI.
- `/loom open`: start or reuse Loom and open the current session in your browser.
- `/loom start` / `/loom stop` / `/loom restart`: manage the local background Loom daemon.
- `/loom help`: show command usage.

## Configuration in `cordis.patch.yml`

By default the plugin reads `LOOM_URL` / `LOOM_PORT` and `LOOM_DATA_DIR` (falling back to `http://127.0.0.1:18900` and `~/.context-loom`). You can override behavior per DSH profile in `$DSH_HOME/profiles/<profile>/cordis.patch.yml`:

```yaml
- id: context-loom
  config:
    enabled: true
    autoStart: true
    includeAuxiliary: true
    baseUrl: http://127.0.0.1:18900
    dataDir: /path/to/custom-loom-data
```

| Field              | Default                               | Meaning                                                                                |
| ------------------ | ------------------------------------- | -------------------------------------------------------------------------------------- |
| `enabled`          | `true`                                | Toggle transparent proxy capture while keeping `/loom` available                       |
| `autoStart`        | `true`                                | Automatically start the background Loom service when unreachable                       |
| `includeAuxiliary` | `true`                                | Capture auxiliary calls carrying a `purpose` (such as `compaction` or `session-title`) |
| `baseUrl`          | `LOOM_URL` / `http://127.0.0.1:18900` | Loopback `http://127.0.0.1:<port>` address for the Loom server                         |
| `dataDir`          | `LOOM_DATA_DIR` / `~/.context-loom`   | Data directory used to verify service identity and store records                       |

## Current Boundaries

- **Real-time pre-request context preview**: DSH currently uses captured requests for conversation, diff, and context-edit baselines; a live DSH pre-request view (equivalent to Pi Current) is planned separately.
- **Protocols**: OpenAI Chat Completions, OpenAI Responses, Anthropic Messages (including `deepseek-official` and `deepseek-account`), and Google Interactions are captured. `google-generative-ai` (`:streamGenerateContent`) and query-parameterized endpoints currently pass directly to upstream.
- **DSH local session files**: Context Loom does not read, sync, or delete files under `$DSH_HOME/sessions/`; deleting a DSH session in Loom only removes Loom's own captured records.
