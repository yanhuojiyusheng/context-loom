# Pi Integration, Offline Replay & History Sync

**English** | [简体中文](zh-CN/pi-integration.md)

This document covers Context Loom's Pi extension installation, proxy takeover with direct-connection fallback on failure, offline spool replay, and read-only sync of Pi local historical sessions.

Related docs: [Pi Current & Historical Request Reconstruction](pi-current.md) · [Session Reliability & Read Isolation](session-reliability.md)

## Installation and Uninstallation

- **Install**: `loom install pi` writes a managed entry file to `~/.pi/agent/extensions/context-loom.ts` (first line marker `// Managed by Context Loom`), which only re-exports `extensions/pi.ts` from a source checkout (or `dist/extensions/pi.js` from an npm package).
  - First install creates the entry exclusively; updates only accept a regular file whose first line exactly matches the management marker, rejecting symlinks and entries replaced during inspection.
  - Installation preserves Pi's `settings.json`; set `PI_CODING_AGENT_DIR` to install into another config directory.
  - Before scheduling sync it checks whether `capabilities` in `/api/status` include `pi-session-sync-v1`; reusing an old server that does not support sync fails and prompts to run `loom restart` first. The command only confirms that sync is "scheduled"; importing happens in the background.
- **Uninstall**: `loom uninstall pi` only deletes a `context-loom.ts` entry carrying the management marker; it exits normally when not installed, and refuses to delete a non-managed file with the same name.
  - Uninstalling preserves other extensions, Pi settings and history, and does not start or stop the Loom service.
  - Running Pi instances require `/reload` or a restart to unload the extension; on exit the extension revokes the proxy address and cancels unfinished network replay, while unconfirmed spool files are retained for retry on the next load.

## Service Reuse and Direct-Connection Fallback

- On each Pi startup, the extension briefly probes `/api/status` during `session_start` and directly reuses an already-ready service; when a start is needed, multiple Pi processes share a single background start via a coordination lock in the data directory and a child-process identity record.
- Once the service is ready, the extension proxies Pi provider model requests for `openai-completions`, `openai-responses`, `anthropic-messages` and `google-interactions` (including cache warmup, compaction summaries and standalone calls for unselected models). Other protocols and HTTP requests issued directly by extensions must be integrated separately.
- **Fallback when Loom is unavailable**:
  - When Loom is not ready, Pi uses the original provider, original upstream address and auth config directly, while service recovery proceeds in the background.
  - A ready service is probed for at most 1500 milliseconds before each request. If the service is found down, the four built-in protocols above switch back to the original upstream before sending and drop the `x-loom-*` headers; if a local connection refusal occurs after a successful probe, they can also fall back to a direct connection.
  - Providers that send network traffic themselves and bypass the global `fetch` likewise fall back to the original config for requests after the service is confirmed down.
  - Connection resets, HTTP errors already returned, explicit cancellation, or unknown outcomes keep the original error to avoid calling upstream twice.
  - After Loom recovery is confirmed in the background, the next request automatically resumes going through the proxy.

## Request Correlation and Original Request Copies

- The extension generates a per-call ID (`x-loom-request-id`) for each supported provider call to correlate the request, the original copy and the final answer; the proxy generates a separate record ID for every actual HTTP request it receives (response header `x-loom-record-id`) and keeps the correlation via `piRequestId`, so failed, successful and interrupted retry attempts are stored separately.
- Special call-source markers are preserved in proxy records and offline replay alike:
  - Ordinary requests under `pi --no-session` are marked as an in-memory session.
  - Requests that cannot be tied to a conversation turn, such as cache warmup and summaries, are marked as "Pi standalone call" and recorded separately from the conversation.
- **Original request copies (`/api/pi/payload`)**:
  - Before a request enters `fetch`, the extension uploads the original copy so it can be compared against what the proxy received after other extensions (e.g. ACP/bili) rewrote it (`piRequest` on `/api/requests/:id`).
  - The proxy correlates copies within the last 2 minutes by session and call ID (older extensions still match by model and user messages). Copies reference a shared body object by content hash, keep the latest 200 copies, and remain compatible with legacy `pi-payloads/` files; uploads wait at most 1 second, and forwarding continues if a copy is missing.

## Offline Spool and Background Replay

- Requests and answers are written to the local `pi-pending/` directory, and the spool file is deleted only after background replay receives a server-side persistence acknowledgment (ACK).
- Each replay round processes at most 16 spool files; unacknowledged entries are kept for the next round, and the next round resumes from the previous cursor so that earlier unacknowledged entries do not repeatedly consume the quota and starve later spool files.
- When a call ends—whether it succeeded, its Promise rejected, no assistant message was produced, or writing the response failed—the extension writes a terminal marker: the first two cases write a response file, and the latter two record the reason (plus any reply already obtained) in `pi-pending/<call ID>.terminal.json`.
- The scanner skips a call as "still in progress" only when the reply file is missing, the owning process is still alive and there is no terminal marker, so long-lived Pi processes do not block replay while calls still in progress are not collected prematurely.
- The extension acknowledges spool files with the final reply ID and submits the full spool only when it cannot confirm; the server merges an offline copy only when the reply ID or already-recorded content is confirmed to match, and never treats "there was a failed attempt" as persistence confirmation of the final reply.

## Read-Only Sync of Pi Historical Sessions

Installing the Pi extension also enables read-only sync on the server, so Pi conversations that did not go through the proxy are viewable in the web UI as well.

### Scheduling and Directory Scope

- A scan runs at startup, then by default every 6 hours over `~/.pi/agent/sessions` (affected by `PI_CODING_AGENT_DIR`).
- Additional directories are configured via `LOOM_PI_SESSION_DIRS` (multiple directories use the platform path separator: `:` on Linux/macOS, `;` on Windows), read at server startup.
- On receiving a model request the synchronizer checks that session first: with a single root and no same-ID conflict confirmed, that session can be synced alone; with multiple roots it performs a full scan to confirm conflicts. The web UI can also trigger a full scan at any time.
- The synchronizer is always **read-only**: it never rewrites, moves or deletes source JSONL; it skips the `subagent-artifacts` helper directory.
- After an unclean power loss or crash, if the source file retains lines consisting entirely of `0x00` (NUL) as a crash hole after the session header (pi repairs the newline and keeps appending when resuming the session), the parser skips such all-NUL lines and, on first import or when file contents change, reports the line number via a server warning (unchanged, already-synced files are not warned again on periodic rechecks or restarts); other malformed JSON lines that are not all-NUL still fail strictly.
- Scale limits: the default per-file limit is 2 GiB (adjustable via the `LOOM_PI_MAX_FILE_BYTES` environment variable, in bytes); each root allows at most 10000 session files and 10000 directories (including the root). Exceeding a limit reports a sync failure (explicitly distinguishing exceeding the size limit from being outside the sync roots), still imports discovered files, but does not guarantee order and does not mark undiscovered old sources as missing.

### Unified Storage, Reconstruction and Incrementality

- Each Pi assistant response is reconstructed as a request from the context of the branch its parent node belongs to, and written into the unified requests, diff snapshots and shared content store, with no extra Pi history body copies; actual proxy captures take precedence, and missing calls are filled in as reconstructed requests (`source="pi-history"`, labeled "Pi record reconstruction" in the UI).
- Each request is reconstructed from its own response's parent node, applying the compaction and context editing in effect on that branch at the time; the current response and later unsent input are not mixed into this request.
- Model and usage come from the response record; missing usage stays unknown rather than being zero-filled; tools, system prompts and provider parameters not recorded in the file are not fabricated.
- File identity, prefix, hashes and integrity checks are retained; sources that are unchanged and already converted are skipped automatically; request IDs are stable, appends and retries do not create duplicates, and equal-length rewrites update the corresponding request. Legacy Pi bodies are cleaned up in batches only after conversion succeeds.
- **Title and directory recognition**:
  - Prefer the `session_info` name; after the home page opens, the background reads the first usable user message for sessions lacking a title, ignoring state blocks injected by plugins (on `[STEWARD ACTIVE …]` / `[STEWARD WRAPPING UP]`, only the goal text is taken).
  - The home page shows the working directory (`cwd`) directly after the session title (no separate "Pi temp directory" badge is stacked any more).
  - Proxy sessions that match no sync root are labeled "No Pi history"; the corresponding directory can be added to `LOOM_PI_SESSION_DIRS`.

### Source Disappearance, Confirmed Cleanup and Hidden Recovery

- **Source disappearance and confirmed cleanup**:
  - Only a complete, identity-valid root scan can mark a bound source as `missing` (data is retained with a notice). If a root is replaced, the first complete scan rebinds and keeps the old source state, and the next complete scan marks the old source that no longer exists as `missing`; when an inode is reused by a new session, a separate source is allocated.
  - The confirmed cleanup endpoint `POST /api/pi/sessions/:id/delete-missing` (requires `{"confirm":true}`) waits for in-progress requests to be persisted and rescans. The delete transaction rechecks the root binding, directory and JSONL file and watches for path changes during recheck; if a change is detected before commit, a watch cannot be established, a new request starts uploading, or a record changes, it returns a retryable refusal and keeps the data.
- **Hiding and recovery**:
  - Hiding only removes the session from the list and deletes no data. If the file watermark cannot be confirmed when hiding, the page prompts for manual recovery; when the watermark is reliable, only genuinely new activity entries after the watermark trigger automatic recovery.

### Failure Diagnostics and Per-Item Retry

- The web UI keeps the root, file path, error reason (parse failures include diagnostic code and line number), failure time and last attempt time for each failed source. A new scan does not clear old failures; they are removed only after the corresponding source syncs successfully.
- Supports retrying all failed sources or a single item (`POST /api/pi/sync`, `{"mode":"failed","root":"...","path":"..."}`; omit `path` for a root failure). The request body limit is 4096 bytes, accumulated by byte count and decoded as UTF-8 as a whole, supporting multi-byte paths arriving across chunks.
- Import batches and sync-state writes retry a limited number of times on transient SQLite write locks; if an in-progress state remains after a restart, the retry entry point is restored automatically.
- When the session page refreshes sources every 2 seconds, filtering, conflict statistics and hidden baselines are paged inside SQLite via the `pi_sources(session_id, id)` index (20 per page; cleaned-up sources are excluded).
