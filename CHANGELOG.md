# Changelog

## [Unreleased]

### Added

- JSON viewer now supports level-based folding/expanding (`−`, quick level buttons `1`/`2`/`3`, `All`, `+`) plus per-line gutter fold toggles and clickable collapsed summary chips (`… N items }`), preserving original line numbers and clean JSON copy-paste.
- Writer worker jobs taking 5 seconds or longer now emit a structured `slow_storage_job` diagnostic in `recording.jsonl` (method, priority, elapsed time, and outcome) and render in `loom logs`, making it straightforward to pinpoint which task blocked the storage writer during a write timeout.

### Changed

- Tool definitions in Session Detail now present their opening description in a framed documentation card with Markdown rendering (inline code pills, bold, lists, headings, code blocks) and styled callout strips for prefixed notes such as `Codemode:`, while keeping the raw JSON Schema viewer directly underneath with matching framing.
- JSON viewer's word-wrap toggle now persists its state in `localStorage` (`loom-json-wrap`) and syncs across JSON blocks, requests, and page reloads.
- Pi extension offline spool retry/cleanup failures (such as `Replay confirmation timed out`) are now written as structured `replay_pass_failed` events to the diagnostic log (`loom logs --source replay`) instead of printing `[context-loom] Offline spool ...` lines to Pi's terminal UI.
- Visual polish across the web UI: Home session titles use a lighter weight so the table reads less heavy, dark-theme context token map tiles are brighter with subtle category outlines, Request Usage cards drop the trailing colon from their labels (plain text and screen readers still read "Input Tokens: 100"), and stray font sizes, corner radii, and transition timings now follow the shared design tokens.

### Fixed

- Antigravity recycle-bin revives across roots and in multi-root sessions now attribute each trashed projection to its own source id, so stale cleaned or unavailable-root records stay hidden and are purged without leaking into active views or persisted cost totals, while non-revived roots remain stored for restore until purge and unmarked legacy records, zero-reply/partial scans, and unchanged trash protections are preserved.
- CLI offline storage commands (`loom compact`, `loom storage compact`, `loom prune --confirm`, and `loom backup`) now report an incomplete storage migration and direct users to `loom storage recover` when a pending marker remains with a missing database, instead of misleadingly reporting a missing record database or creating files.
- Mixed `responseId` forms (missing, empty string, or populated) of the same complete Pi reply now count once across session cost totals, charts, and trash snapshots: empty-string IDs normalize to missing at capture and reconstruction time, mixed offline/history copies pair only when a matching Pi history record confirms the reply and pairing stays uniquely reciprocal, while raw records are preserved and different branches, providers, requests, or ambiguous candidates remain separate.
- Stabilized Home index warming deadline coverage so full-suite concurrency no longer turns cold worker startup into false consecutive-timeout warnings, and added deterministic checks for per-batch yielding and the three-timeout warning threshold.
- `loom storage compact [--confirm]` and its `loom compact` alias now refuse a pending migration marker or a non-current schema version before modifying the database, preserving interrupted-migration recovery instead of corrupting it or reporting raw SQLite errors.
- `loom status`, `loom stop`, and `loom restart` now retry briefly when a default service probe times out during a transient startup block (such as the first history sync), instead of falsely reporting a running service as absent or failing with a port-occupied error and bogus startup diagnostics; retries happen only when a local listener is present, while refused connections, unresponsive ports without a listener, and clear foreign listeners resolve without retrying, and instance identity checks remain unchanged.
- Antigravity history reconstruction now preserves all unanswered `USER_INPUT` messages in order across `CHECKPOINT` compactions without duplicating them across consecutive checkpoints or reinjecting answered inputs. Force rescanning a rewritten transcript now replaces stale turns for the same session/source after a complete parse, including projections left under a previous root after a transcript moves back and forth across roots (reusing the migrated source instead of duplicating it) and switching between `transcript_full.jsonl` and `transcript.jsonl`; malformed, truncated, partial-root, and zero-reply scans preserve earlier history, while coexisting roots, missing locations, still-trashed records, and unmarked legacy records remain intact. A soft-deleted Antigravity session that is restored and then rewritten now replaces its stale pre-trash projections in active views and cost totals, including across full/compact switches and step renumbering, while the archived trash snapshot remains restorable and purge behavior is unchanged.
- Storage CLI `report`, `backups`, `migrate`, and `rollback` previews now clearly report missing data directories, missing record databases, and non-directory data paths without printing the `--confirm` hint first, and skip nested directories deleted during scanning.
- Write queue completions for a create that was dispatched but timed out with an unknown outcome now run as status-guarded completions for the same record ID instead of being dropped, recovering records whose create committed before a worker restart while still skipping definite failures and never replaying creates or dispatched batches; jobs still queued when the watchdog restarts the writer are rejected as not dispatched, so they never trigger guarded completions for creates that never reached storage.
- Pi sync, trash archiving, and cleanup verification now read file/root `dev:ino` identities with `bigint: true` stats, preventing 64-bit NTFS file reference numbers (> 2^53) on Windows from losing precision and falsely colliding adjacent session files.
- Storage CLI `migrate`, `rollback`, `recover`, `delete-backup`, and `delete-artifact` now report missing data directories without creating files or `.loom-lock.sqlite`, reject non-directory data paths clearly instead of EEXIST, and report missing deletion targets as `Backup`/`Migration artifact not found` instead of raw ENOENT.
- Storage CLI `rollback` preview and `--confirm` now run a shared lightweight preflight that reports a missing or corrupt migration receipt and a missing or non-regular backup file with actionable messages instead of raw ENOENT or an executable preview, while the confirmed path still performs all strict content and journal checks under the data directory lock.
- Reconcile `storage.missing`, `storage.error`, and per-record failure warnings when a Pi offline replay later saves (or confirms complete) the same `piRequestId`, so recovered write timeouts no longer leave false "Potentially missing records" alerts in the UI.
- Complete `pi-offline` and `pi-history` copies of the same Pi reply now collapse into one record preferring the captured `pi-offline` archive in both session cost totals and charts regardless of write order: same-response-ID copies pair directly, while missing-response-ID copies pair only when both are complete on the same branch with identical full token usage, compatible timestamps, intersecting known model candidates (including `model`/`responseModel` aliases such as routed request vs upstream response models), and no conflicting explicit provider (pricing-only `cost.provider` does not override a missing provider); incomplete copies, different branches or requests, conflicting metadata, missing fields, ambiguous multi-candidate matches, and independent non-Pi duplicates stay distinct; persisted Home session summaries and cost caches are invalidated via the bumped cost cache version so previously aggregated totals recompute, while archived recycle-bin cost snapshots remain frozen at their deletion-time values; Session Detail overview and chart request counts also use this paired deduplication for captured records without adding history entries, while raw records and usage hydration stay unchanged.
- Repeatedly trashing a Loom session containing a deduplicated `pi-offline`/`pi-history` pair now carries forward only history entries left unmatched by the retained records, so newly appended Pi replies continue to count in archived costs, trash statistics, and coverage instead of being dropped by length arithmetic.
- Session Detail's sticky request toolbar and diff jump bar are now opaque and seamlessly stacked, so scrolled message content no longer shows through them or peeks out through the gap between the two bars.
- The Home usage breakdown chart now fits 30 days without a horizontal scrollbar at 1280px+ desktop widths, and the last date label no longer overlaps the preceding axis tick.
- Applying a legacy context-edit draft without baseline metadata on a Pi-current Responses session now resolves the Pi-current baseline at apply time, keeping preview counts and forwarded requests consistent without reclassifying explicit latest-request or composite-anchor drafts.
- Active legacy context-edit drafts without baseline metadata on a Pi-current Responses session now preview the same conservative per-item deletions that forwarding applies (including after re-apply), keep preview items aligned with the Pi-current message view, flag uncertain protocol detection in the editor, and leave confirmed non-Responses sessions ungrouped.
- Disabled or re-applied active legacy context-edit drafts without baseline metadata now keep the conservative Pi-current Responses preview semantics, protocol detection prefers the Pi-current snapshot `model.api` before falling back to the latest captured request, and single or parallel `tool_call` anchors pair their tool results in preview counts so preview matches per-item forwarding.
- Legacy context-edit plans without baseline metadata on Pi-current Responses sessions now preview the exact per-item result that forwarding applies when deleting assistant text or tool calls: remaining reasoning and tool calls stay visible with matching token totals and status, including disabled drafts and re-apply.
- Reasoning-only strip in legacy context-edit plans without baseline metadata on Pi-current Responses sessions now previews and records as stripped rather than deleted, matching per-item forwarding.
- JSON viewer's one-level fold/expand buttons (`−`/`+`) now operate only on currently visible nodes, never expand existing folded branches on `−` or collapse existing branches on `+`, preserve manual fold state across sibling branches, and keep disabled and ARIA states accurate in mixed fold states.
- Multiline JSON folding now keeps nested regions that open on the same line foldable with matching summaries and counts, preserves sibling properties or other trailing text on a folded closing line instead of hiding or duplicating it, and keeps closing separators that are separated by whitespace (for example `] ,`) in the folded summary so no stray comma is left behind.
- Folded JSON now clips only the folded region's columns on start and end rows, so sibling blocks or same-line content stay visible and level folding matches the configured depth.
- Audit requests arriving concurrently before their first record is persisted now derive the initial branch ID from the prompt fingerprint instead of the millisecond timestamp, so one audit turn stays in one branch while different fingerprints no longer collide; existing branches and fingerprint-less legacy behavior stay unchanged.
- `loom storage migrate` previews now reject an already-current schema or a newer unsupported database version with a clear read-only error instead of suggesting `--confirm`, while leaving confirmed migration behavior and database files unchanged.
- `loom backup` now fails clearly on an existing zero-byte record database without initializing or modifying the source file or creating a backup, while preserving the normal recovery of an interrupted empty database opened by the service.
- Offline migration preview and confirmed `--confirm` now reject an empty or corrupt version 0 schema with a clear non-migratable error instead of suggesting `--confirm`, and `loom storage compact` no longer directs those databases to migrate, while genuine legacy version 0 EAV databases remain migratable.
- `loom backup` now rejects a missing target parent directory and a dangling symbolic-link target with clear errors instead of raw `ENOENT`/`EEXIST`, exiting nonzero without creating the target or leaving temporary `.tmp` files.

## [0.2.1] - 2026-12-29

### New Features

- **Google Antigravity integration (CLI / App 2.0 / IDE)**: Context Loom now supports read-only local transcript sync (`transcript_full.jsonl` / `transcript.jsonl`) across `~/.gemini/antigravity-cli/brain`, `~/.gemini/antigravity/brain`, and `~/.gemini/antigravity-ide/brain`, deferred 7-day Trash cleanup for Antigravity CLI sessions via `agy conversations clean --yes <id>`, plus a zero-dependency native Antigravity lifecycle-hook plugin (`extensions/antigravity/` registering fail-open `SessionStart`, `PostInvocation`, and `Stop` hooks) installable in one click via **Settings → Agent Integrations**. Reconstructs per-turn tokens and `cache_read_tokens`, thinking blocks, tool calls and results, `CHECKPOINT` compaction boundaries, and `.system_generated/subagents/*.json` parent/child lineage.

### Added

- Selecting an **Agent** filter on the Home page now updates the overview cards and daily model/provider breakdown charts to match that Agent (and combines seamlessly with the workspace directory filter via `/api/home/overview?agent=...&cwd=...`).
- Session Detail now displays the full workspace path (`cwd`) next to the **Session Overview** heading so long directories abbreviated on the Home table can be read and copied verbatim.
- Automatic background lossless storage compaction on server startup (low-priority online slices; opt out with `LOOM_AUTO_COMPACT=0`): upgraded databases automatically recompress legacy chunked responses into whole-object zstd blobs (with SHA-256 + round-trip verification), deduplicate `records.summary.usage`, drop the redundant `records_session` index, and run `PRAGMA incremental_vacuum` when enabled. Fresh databases enable `PRAGMA auto_vacuum = INCREMENTAL` automatically, and Settings → Storage surfaces reclaimable freelist space on legacy databases.
- `loom compact [--confirm]` (and `loom storage compact [--confirm]`): offline SQLite compaction that finishes any remaining lossless recompression, switches legacy databases to `PRAGMA auto_vacuum = INCREMENTAL`, and runs `VACUUM` to return freed space to the OS.

### Changed

- First-time and incremental history sync now imports sessions newest-first, eliminates $O(N^2)$ per-turn live-capture dedup scans with a dedicated non-history partial index (`records_live_session`), flushes each synced session directly into the Home index as soon as it finishes, and displays a live sync progress banner on the Home page while Pi or any Agent adapter is syncing.
- Settings page now collapses **Agent Integrations** and the path/CLI details section of **Service & Storage** by default (showing the summary badges and storage metric tiles at a glance), with header toggles to expand them on demand.
- New response payloads (`records.response` / `raw_response`) >= 8 KiB are now stored as whole zstd-compressed objects instead of 2–32 KiB CDC chunks (improving SSE stream compression by ~40% while avoiding per-chunk index bloat), `records.summary` no longer duplicates `usage` already stored in `records.response_usage` (transparently restored on read), and the redundant `records_session` prefix index is removed.

### Fixed

- Antigravity transcript reconstruction now emits `CHECKPOINT` compaction summaries as `user` turns (instead of `system` prompts) and preserves any unanswered `USER_INPUT` immediately preceding a checkpoint, preventing post-compaction assistant/tool messages from rendering ungrouped ahead of Round 1.
- Background Home index warming now yields cleanly before approaching the read deadline on large databases (avoiding mid-batch worker aborts), and transient background `ReadDeadlineError` retries in Home index/overview refresh recover silently unless 3 consecutive timeouts occur.
- Session Detail now displays session-level token, cache-hit, and estimated cost totals plus per-model cache-hit and token breakdown bar charts for synced agent history sessions that lack per-turn usage (such as Hermes `state.db`), and omits usage-less `hermes-history` points from trend line charts (with a one-line notice) so resumed live Hermes sessions plot cleanly without a long row of unknown markers.
- Hermes SQLite history sync now deduplicates repeated `message_uid` rows, assigns per-turn models from `session_model_usage` time windows (and `display_metadata.error_surface.model` for failed turns) instead of labeling every turn with the final `sessions.model`, and estimates partial session costs per model while keeping virtual routing groups (`group/*`) unpriced.
- Cost estimation now maps reasoning-effort model suffixes (`-minimal`, `-low`, `-medium`, `-high`, `-xhigh`) such as Antigravity's `gemini-4-neon-high` and `gemini-helium-xhigh` to their canonical catalog pricing (preserving Google time-windowed rates and cross-provider boundaries) and refreshes cached request costs automatically.
- Context editing fallback previews for grouped/Pi-current drafts now keep preview item anchors aligned with the draft's logical baseline, so appending edits from the web editor no longer pins grouped drafts to latest-request or restores deleted reasoning and tool calls.
- Antigravity hook metadata updates that only change the working directory no longer resurrect a session deleted to Trash with deferred native cleanup or clear its cleaned-history fence. Active sessions still pick up cwd updates, and real transcript changes remain protected from deletion.
- Context editing now shares Responses tool-call alias resolution between grouped forwarding and latest-request fallback previews, so mixed composite, short, and parallel tool-call anchors normalize consistently without mutating the saved draft.
- Context editing now projects Pi-current and legacy combined-anchor drafts onto the grouped canonical shape only when the latest-request fallback is an OpenAI Responses request, keeping previews aligned with grouped forwarding without changing Chat, Anthropic, normal latest-request, or Pi-current drafts. Reasoning-only and projected empty-summary drafts now report matching deleted/stripped counts in previews and forwarding, and the edit panel warns when operations do not match the current preview baseline and will not apply.
- Context editing now treats custom placeholders on unsupported Responses items as safe no-ops without modifying the item or forwarded payload, and counts strip-only removal of legacy grouped reasoning messages as stripped rather than deleted.
- Context editing now restores Responses reasoning and unsupported-item semantics from persisted response output for latest-request baselines, keeping previews aligned with forwarded requests after storage reloads.
- Context editing now strips message-level reasoning fields (`reasoning`, `reasoning_content`, `reasoning_text`, and `reasoning_details`) on Anthropic requests in both the strip-old-reasoning preset and manual `strip_reasoning` edits, keeping previews and forwarded requests aligned. Text edits on raw unsupported Responses items such as `web_search_call` are safe no-ops in previews and forwarded requests, preserving the original item without reporting a modification.
- Context editing ignores empty Chat reasoning fields. Previews match forwarded requests when stripping reasoning from Chat messages with no body or Responses items with empty summaries. Removing a paired tool result now preserves replacement text for the corresponding Responses function call.
- Inline cache estimates account for the full message when editing system text or mixed tool results. The editor hides payback estimates when the remaining text or cached prefix is uncertain.
- Editing a custom placeholder for tool results now replaces each tool_result content instead of keeping the original output and appending text. Inline edits to system string-array items now edit and revert each part without duplication or misalignment.
- Home now refreshes workspace totals after new requests, flags pending workspace changes, and retains costs for purged sessions without a workspace. Global and workspace totals count shared Pi history only once across cloned sessions, including history imported as requests.
- Reopening an archived session no longer counts the same history twice in cost totals. Home marks workspace totals as pending while the first index is being built.
- Offline Pi requests with no saved forwarded body no longer show a rewrite warning. Restoring the original text of a system block or a message that includes tool results now clears the text edit. Inline edits also work for arrays of strings.
- Deleting or permanently purging an Agent session whose local history file is already missing no longer leaves an unremovable 0-request row in Home.
- Clearing or expiring a Trash entry preserves the records and local files of a reopened session. If local history changed before sync or the session’s location cannot be verified, the entry stays in Trash for retry.
- OpenClaw and Codex sessions that share a local SQLite database no longer reappear as active after Trash cleanup when other sessions write to that database. Session identity, size, and modification time now use per-session history fields, while changes to the session itself remain detectable and deferred native deletion is preserved.
- Captured requests no longer clear an Agent session’s cleaned-history fence, preventing native deletion after a reopened session has unsynced local changes. Missing original identity evidence or local artifacts are conservatively kept in Trash, and expiration cleanup only purges keys verified in the current page, continuing past skipped entries.
- Moving a session between sync roots, including a DSH JSONL session, no longer duplicates its history. Deleting the moved session with local archiving enabled now targets the new location.
- For sessions with multiple local copies, deleting and purging the session leaves the extra copies intact. Scanning unchanged copies again no longer leaves an empty session in Home.
- Restoring a session no longer stalls behind a paused full scan. Pausing sync now waits for active targeted scans to finish before file changes begin.
- Codex now discovers sessions under linked home directories. History sync also detects when the last session disappears from a linked directory or a nested Antigravity `brain` directory.
- Antigravity now detects transcripts that exceed the read limit at exact buffer boundaries and keeps complete records ending at the limit. Home flags truncated history for imported sessions.

## [0.2.0] - 2026-12-28

### New Features

- **OpenClaw native plugin, JSONL/SQLite history sync & unified Trash**: Context Loom now ships a zero-dependency native OpenClaw ESM plugin (`openclaw.plugin.json` + `dist/extensions/openclaw/plugin.js`, installable via `openclaw plugins install npm:context-loom --force --accept-capabilities`, ClawHub, or one-click **Settings → Agent Integrations**). It captures exact embedded provider payloads and applies non-destructive context edits via `before_model_request` (with immutable field guards and strict fail-open), falls back to observation-only capture via `llm_input`/`llm_output`/`model_call_ended`, syncs both per-agent SQLite (`openclaw-agent.sqlite`) and JSONL transcripts read-only into Home (skipping incognito sessions), and supports deferred native deletion via `openclaw sessions delete` upon permanent Trash purge or 7-day expiry.

### Added

- Added Hermes paired-service authentication (`src/hermes-auth.ts`, `POST /api/agents/hermes/handshake`, `loom pair hermes`, `hermes loom --pair <token>`, `hermes loom --context-edit on|off`) and **Settings → Agent Integrations** pairing and opt-in context-editing controls for Hermes Agent (`POST /api/agents/hermes/config`).
- Added workspace-scoped Home overview statistics and charts: selecting a workspace directory on the Home page now synchronizes the overview heading, KPI cards (total/input/output tokens, cache hit rate, estimated cost), and daily model/provider chart with the filtered session table; `GET /api/home/overview` now attaches `cwd` per session total and accepts an optional `?cwd=` query parameter (preserving `cwd` on archived/purged session costs).
- Added `extensions/openclaw/*`, `extensions/openclaw.js`, `openclaw.plugin.json`, and `package.json` `openclaw` metadata (kept in version sync by `scripts/sync-version.ts`), registering `before_model_request`, `llm_input`, `llm_output`, `model_call_started`, `model_call_ended`, `subagent_spawned`/`subagent_ended`, `gateway_stop`, and the native `/loom` slash command.
- Added `/api/agents/openclaw/rewrite` and `/api/agents/openclaw/ingest` loopback routes (`src/server-openclaw-routes.ts`) normalizing OpenClaw camelCase token usage, AgentMessage content blocks, and enforcing OpenClaw's immutable payload-field contract.
- Added read-only OpenClaw history sync (`src/openclaw-history.ts`, `src/adapters/openclaw-adapter.ts`, supporting `$OPENCLAW_STATE_DIR` and `LOOM_OPENCLAW_SESSION_DIRS`), **OpenClaw** Settings detection/toggle (`~/.openclaw/openclaw.json`), official OpenClaw vector icon (`docs/assets/agent-openclaw.svg`), Web UI badges/filters/delete copy, and bilingual integration docs (`docs/openclaw-integration.md` and `docs/zh-CN/openclaw-integration.md`).

### Changed

- **Hermes plugin security hardening**: the `extensions/hermes` loopback client now authenticates the paired Context Loom server via HMAC-SHA256 challenge-response (`LOOM_AUTH_TOKEN`, read strictly via `services.secrets`) and verifies request/response MACs before sending conversation data or accepting edits, skipping both capture and editing when verification fails; `enable_context_edit` is now opt-in (`default: false`) and explicitly documents that enabling it can replace outgoing messages, system instructions, `model`, and `tools`.

## [0.1.9] - 2026-12-27

### Fixed

- Exempted `/proxy/` passthrough requests from the local HTTP read deadline so slow upstream streaming responses are not cut off prematurely.
- Improved context-edit lookup reliability on both HTTP proxy and Hermes middleware routes by routing lookups through the read pool, recording skipped/invalidated lookup summaries, and raising Hermes's default `rewrite_timeout_ms` to `1000 ms`.
- Fixed Codex CLI managed `config.toml` updates to treat `[[array-of-tables]]` headers as table boundaries, roll back `config.toml` and state files if `hooks.json` installation fails, and warn instead of claiming restoration when managed state is missing or unreadable on disconnect.
- Fixed DSH proxy liveness probing to re-probe Context Loom with a short TTL when `autoStart` is disabled, and fixed Hermes `/loom` session links to emit URL-encoded `?session=` query parameters.
- Hardened agent and Pi history sync (`agent-sync` / `pi-sync`) by queueing concurrent scans instead of merging them, releasing queued scan counts on rejection, rolling back source identity so interrupted turn imports are retried, and preventing reconciled or deleted DSH/agent captures from resurrecting or leaking out of Trash.
- Fixed Home session cost sorting for legacy cached rows, prevented stale explicit trash keys from matching unrelated rows of the same session, and fixed foreign-listener handling in `loom wrap --no-start` and offline CLI commands.
- Fixed diagnostic log tailing to retain drained cursors across transient open errors and advance byte offsets after discarding cross-chunk oversized lines.
- Fixed Web UI home overview redraws on container resize and Settings close, assigned zero-width boundary content edits to a single section, and populated the Home table's Agent filter dropdown dynamically with only the agent categories present in the database.

## [0.1.8] - 2026-12-27

### New Features

- **Codex CLI integration, compressed `/responses` proxy support, local history sync & unified Trash**: Context Loom now supports OpenAI Codex CLI (`openai/codex`) with automatic ChatGPT OAuth (`/backend-api/codex`), OpenAI API key, and custom `model_provider` routing via one-click **Settings → Agent Integrations** (managed `~/.codex/config.toml` + fail-open `SessionStart` auto-start hook in `~/.codex/hooks.json` with lossless rollback) or zero-config `loom wrap codex`. The proxy now decompresses incoming `zstd`/`gzip`/`deflate`/`br` request bodies and correlates Codex's native session/subagent headers, while read-only sync imports rollout JSONL, `state_5.sqlite`, and `thread_history_1.sqlite` history with deferred native deletion via `codex delete --force <id>` upon permanent Trash purge or 7-day expiry.
- **OpenCode V2 native server plugin, SQLite history sync & unified Trash**: Context Loom now ships a zero-dependency OpenCode V2 server plugin (`extensions/opencode/`, exported at `context-loom/server`) installable via `opencode plugin add context-loom` or one-click connect in Settings. It routes OpenCode `model.request` calls through Context Loom's local HTTP proxy for streaming capture and non-destructive context editing with strict fail-open, syncs both V2 (`session_v2`) and legacy V1 (`session`) OpenCode SQLite history read-only into Home, and supports deferred native deletion via `opencode session delete <id> --standalone` upon permanent Trash purge or 7-day expiry.

### Added

- Added incoming request body decompression (`zstd`, `gzip`, `deflate`, `br` via Node 24 `node:zlib` with 32 MiB cap) and native Codex session/subagent header attribution (`session_id`, `x-codex-turn-metadata`, `x-codex-parent-thread-id`, `x-openai-subagent`, `prompt_cache_key`) in the local proxy, plus `/backend-api/codex` suffix preservation for ChatGPT OAuth routing and `-c openai_base_url=...` / WebSocket-disable CLI flag injection in `loom wrap codex`.
- Added read-only Codex CLI history sync (`$CODEX_HOME/sessions/**/rollout-*.jsonl`, `archived_sessions/`, `state_5.sqlite` metadata & spawn edges, `thread_history_1.sqlite` fallback, and `LOOM_CODEX_SESSION_DIRS`) and deferred native deletion via `codex delete --force <id>`.
- Added **Codex CLI** auto-detection and one-click managed `config.toml` + `hooks.json` (`SessionStart`) connect/disconnect in **Settings → Agent Integrations** (protecting manual `config.toml` entries and existing user hooks), Codex icons/badges and delete-modal copy in the Web UI, and bilingual integration docs (`docs/codex-integration.md` and `docs/zh-CN/codex-integration.md`).

- Added `context-loom/server` (`extensions/opencode.js` + `extensions/opencode/*`) registering `ctx.session.hook("model.request")` and `/loom [status|open|start|stop|restart|help]`, plus Bun-safe `node` discovery in `src/service.ts` so OpenCode's Bun runtime can auto-start the local Context Loom service.
- Added read-only OpenCode SQLite history sync (`$XDG_DATA_HOME/opencode/opencode.db`, channel databases `opencode-*.db`, `OPENCODE_DB`, and `LOOM_OPENCODE_SESSION_DIRS`) reconstructing V2 and V1 turns, split `session_part` reasoning/tool calls, compaction boundaries, subagent lineage, and token usage with per-session identity fingerprints.
- Added **OpenCode** auto-detection and one-click managed shim connect/disconnect (`~/.config/opencode/plugins/context-loom.js`) in **Settings → Agent Integrations** (protecting `opencode.json(c)` entries and unmanaged files), an OpenCode geometric icon in Settings and Home badges, and bilingual integration docs (`docs/opencode-integration.md` and `docs/zh-CN/opencode-integration.md`).

### Fixed

- **Hermes loopback-proxy routing headers & manifest license**: restricted the `extensions/hermes` loopback-proxy `ReplaceRequest` to Hermes-allowlisted model fields and owned local routing tags (`x-context-loom-client`, `x-context-loom-session-id`, `x-context-loom-turn-id`, `x-context-loom-request-id`, and `x-hermes-request-id`) so Hermes `_routing_headers` accepts the attribution headers without falling back to an unmodified request; added `x-context-loom-request-id` extraction in the Context Loom proxy and aligned `extensions/hermes/plugin.yaml` `license` to `MITNC-1.0`.

## [0.1.7] - 2026-12-27

### New Features

- **Hermes Agent native plugin, SQLite history sync & unified Trash**: Context Loom now ships a zero-dependency `hermes_sdk` Python plugin under `extensions/hermes/` (passing `hermes plugins validate --require-sdk` with `security scan: safe`) that captures Hermes LLM turns, auxiliary calls, errors, and subagent lineage over loopback HTTP, applies non-destructive Context Loom edits via `middleware.llm_request` without touching `state.db`, syncs multi-profile Hermes SQLite history read-only into Home, and supports deferred native deletion via `hermes sessions delete <id> --yes` upon permanent Trash purge or 7-day expiry.

### Added

- Added `POST /api/agents/hermes/rewrite` and `POST /api/agents/hermes/ingest` local endpoints (advertised as `hermes-ingest-v1` in `/api/status`) with Hermes `CanonicalUsage` normalization (`input_tokens + cache_read_tokens + cache_write_tokens`) and live-session activity tracking.
- Added `extensions/hermes/` (`plugin.yaml`, `__init__.py`, `_client.py`, `_state.py`, `README.md`) providing `/loom` slash command, `hermes loom` CLI command, strict loopback-only HTTP with 5s offline backoff, and automatic `/proxy/@hermes/...` header tagging with duplicate-ingest suppression.
- Added read-only multi-profile Hermes SQLite history sync (`$HERMES_HOME/state.db`, `$HERMES_HOME/profiles/*/state.db`, `LOOM_HERMES_SESSION_DIRS`) reconstructing system prompts, tool calls, reasoning blocks, compaction boundaries, and subagent lineage with per-session identity fingerprints.
- Added **Hermes Agent** auto-detection and one-click connect/disconnect in **Settings → Agent Integrations** (protecting Marketplace/unmanaged installs), a **Hermes** badge and filter option in Home, and bilingual integration docs (`docs/hermes-integration.md` and `docs/zh-CN/hermes-integration.md`).

## [0.1.6] - 2026-12-26

### New Features

- **Multi-agent compatibility foundation & `loom wrap` CLI**: introduced a unified agent registry (`pi`, `dsh`, `claude-code`, `codex`, `opencode`, `gemini-cli`), agent-tagged proxy routes (`/proxy/@<agentId>/<encodedUpstream>` with query-string preservation and non-inference passthrough), a reusable `AgentHistoryAdapter` / `AgentSyncManager` / `AgentTrash` layer with unassigned proxy capture reconciliation, unified Home/Trash/Settings multi-agent support, and the `loom wrap [--agent <id>] [--upstream <url>] [--no-start] [--] <command> [args...]` launcher for non-plugin agents without modifying their config files.
- **DeepSeek Harness (DSH) bundle support**: the `context-loom` package now ships a zero-dependency Cordis bundle (`dsh.bundle` + `cordis.patch.yml`, `locale/{en,zh}.json`, `icon.svg`) alongside the Pi extension, installable via `dsh plugin --profile <name> add context-loom`.
- **Full DSH session history sync & 7-day Trash**: Context Loom now performs read-only disk sync of DSH sessions under `$DSH_HOME/sessions/` (supporting both concatenated Zstandard JSONL generations and read-only SQLite `.segments/sessions.sqlite` stores via Node 24 built-in `node:zlib`), reconstructs conversation turns with disjoint token/cost accounting and compaction surface folds, deduplicates against live proxy captures, and supports opt-in 7-day Trash archiving and lossless in-place restore of DSH session directories with active `session.lock` protection.
- **Settings Agent Integrations & auto-detection**: the Settings page now automatically detects locally installed supported agents (Pi and DeepSeek Harness), displays their CLI paths, config directories, and connection status, and provides one-click connect/disconnect controls (including per-profile toggles for DSH) with a live Re-detect action.

### Added

- Added `loom wrap` CLI command, `/proxy/@<agentId>/<encodedUpstream>` tagged proxy routes (with query forwarding and non-inference passthrough), unified `GET /api/sync` and `POST /api/sync` endpoints, `archiveLocalFiles` support on `POST /api/home/sessions/delete`, `agentRoots` in `GET /api/settings`, and expanded Home Agent column badges and filter options (`Claude Code`, `Codex`, `OpenCode`, `Gemini CLI`).
- Added `GET /api/dsh/sync` and `POST /api/dsh/sync` endpoints, `LOOM_DSH_SESSION_DIRS` extra sync root configuration, `dshRoots` display in Settings, and `archiveDshFiles` opt-in local DSH directory archiving/in-place restore on Home Trash routes.
- Added `GET /api/agents` and `POST /api/agents/toggle` endpoints for detecting installed Pi / DSH runtimes and managing local integrations safely without overwriting unmanaged extension files or running Pi packages.
- Added a dedicated **Agent** column with an inline header dropdown filter (`Agent` / `Pi` / `DSH` / `Proxy`) to the Home sessions table (backed by `agent` query/batch-action filtering on `/api/home/sessions*`), and stamped `x-loom-client: pi` from the Pi extension.

- Added transparent `llm/stream` + `AsyncLocalStorage` proxy capture for DSH (`deepseek-official`, `deepseek-account`, and `dsh-llm-pi-ai` routes) with automatic direct-upstream failover on `ECONNREFUSED` or unavailable Loom service and clean HMR teardown.
- Added the `/loom` slash command (`status`, `open`, `start`, `stop`, `restart`, `help`) inside DSH when the `commands` service is mounted, plus per-profile configuration options in `cordis.patch.yml` (`enabled`, `autoStart`, `includeAuxiliary`, `baseUrl`, `dataDir`).
- Added DSH wire compatibility in the proxy and Web UI: forwarding DeepSeek diagnostic response headers (`x-ds-trace-id`, `x-ds-request-id`, `x-deepseek-request-id`, `x-request-id`, `request-id`), preserving upstream `dsh_session_log` bytes while storing compact metadata stubs in SQLite, ignoring non-model wire extensions in request diffs, rendering `tool_addition`/`tool_removal` and Files API `file_id` image blocks, and displaying `DSH` session badges without triggering Pi disk-history scans.
- Added bilingual DeepSeek Harness integration documentation (`docs/dsh-integration.md` and `docs/zh-CN/dsh-integration.md`).

### Fixed

- Fixed targeted `PiSync` scans (`allowCleanedSession`, failed-file retries, and canonical request promotion) skipping matching files on Windows 8.3 short paths (`RUNNER~1` vs `runneradmin`), macOS `/var` aliases, and symlinked session roots by canonicalizing target paths with `realpath`.

## [0.1.5] - 2026-12-26

### Added

- Documented `loom logs --dir` for inspecting diagnostic logs from a custom data directory.

### Fixed

- **Service lifecycle & lock handling**: hardened startup, shutdown, slow-start stop/restart authentication, port occupancy checks, and concurrent recovery of corrupt data-directory lock files.
- **npm packaging & runtime build**: shipped compiled `dist` output for npm installs, loaded the compiled Pi extension via `extensions/pi.js`, and cleaned stale web build artifacts.
- **Pi sync, Pi Current & archived file recovery**: stabilized concurrent and failed sync handling, scoped Pi Current requests per session and instance, persisted absent-file failure diagnostics across partial multi-root scans, hardened post-unlink rollback and Trash preservation for archived Pi files, and preserved hidden Pi session state during Trash purge.
- **Recycle bin, session recovery & cost accounting**: reconciled active and recycled sessions across repeated deletes, restores, purges, and post-snapshot requests without double counting or losing retained costs; guarded read-only session pages and pre-migration schemas against readonly writes and missing columns; and fixed excluded-record fencing and cost cache fingerprint alignment.
- **Context editing preview & forwarding parity**: aligned preview and request rewriting across OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages for reasoning stripping (including encrypted-only Responses items and null-content Chat turns), combined reasoning/text/placeholder edits, parallel tool calls, merged `tool_result` insertions, multi-part system prompts, and anchor-baseline preservation on draft save.
- **Web UI editor, navigation & settings**: kept single-block undo controls visible for cleared text and stripped thinking blocks, fixed tool-call undo for paired multi-block deletes, preserved unsaved placeholder template drafts when toggling apply mode, cleared stale chart highlights on Pi history jumps and disabled chart navigation in edit mode, and kept Home optimistic deletes, duplicate-title counts, >100-item batch deletes, and purge-blocked messages consistent.
- **Billing, protocols & write queue**: fixed Anthropic and Responses cache-write accounting, legacy Chat function-call streams, upstream error completion, Google Interactions input and streaming, windowed model pricing, write-queue deadline handling, and shutdown worker cleanup.

## [0.1.4] - 2026-12-24

### Added

- Added an English contribution guide and a complete Simplified Chinese mirror of the technical documentation and benchmark reports.
- Added `pnpm docs:check` to verify document pairs, language links, heading counts, and local links.

### Changed

- Technical documentation and contributor instructions now open in English. Use the link below each title to switch languages.
- API errors, Pi extension notifications, `loom logs` diagnostics, and built-in editing presets now use English. The web UI continues to support English and Simplified Chinese.

### Fixed

- Fixed cost estimation for dated DeepSeek V4.1 Flash snapshots (such as `opendesign/deepseek-v4.1-flash-1214`), Xiaomi MiMo V2.6 (`xiaomi/mimo-v2.6-flash` / `mimo-v2.6-pro`), and Google Gemini replies that omit `cached_tokens` on zero-cache turns; also prevented gateway-prefixed dynamic Pi price entries (such as `magpie/xiaomi/...` or `magpie/opendesign/...`) from shadowing or colliding with built-in canonical provider pricing rules.
- Fixed Home page session rows and top overview costs failing to refresh after Pi model-price sync or session mutations: `setPiModelPrices` now unconditionally invalidates `HomeIndex` and awaits read-worker catalog updates, read-only workers load persisted Pi model prices on startup, bulk dirty seeding prioritizes newest sessions first, and `nextTotalsBatch` / `warmHomeCache` no longer leave the freshly computed overview stuck in a 30-second `stale` state.

## [0.1.3] - 2026-12-23

### New Features

- **Automatic Pi model-pricing sync & Pi recorded-cost support**: updated built-in `prices.json` from `@earendil-works/pi-ai` 1.11.0 (adding `claude-sonnet-5-6`, `claude-opus-5-6`, `claude-fable-5-2`, `gpt-6.3-astra`, `gemini-4-neon`, `gemini-helium`, `glm-5.4`, `MiniMax-M4`, `mistral-5-flash`, etc.), added runtime model-price sync from the Pi extension (`POST /api/pi/model-prices`, persisted in SQLite and hot-applied across workers), and taught `snapshotPiReply` to honor provider-billed `usage.cost` (`totalFromProvider`) and fall back to Pi's recorded `usage.cost` when a model is unlisted.
- **Duplicate-title quick cleanup filter**: added a quick-filter bar above the Home session list with **Duplicate Titles** grouping, showing duplicate counts, expandable per-title groups, per-group "Keep latest, select N" selection, and a global "Select older duplicates, keep latest" batch action across all duplicate groups.
- **7-day recycle bin for Pi session files**: deleting Pi-history sessions from the Home UI now offers an opt-in checkbox to archive original `.jsonl` files (gzip-compressed with SHA-256 verification) into `~/.context-loom/pi-trash/` and remove them from Pi's session directory, with lossless in-place restore for 7 days and automatic blocking of sessions currently active in a running Pi process.
- **Redesigned release-ready Settings page**: replaced placeholder development controls with live service & storage metrics (version, PID, SQLite/WAL/log/backup footprint, copyable paths), synced language and theme pickers, and an interactive Local Proxy URL Builder.

### Added

- Added the **Missing / Temp Dir** (`dead_workspace`) quick cleanup filter to surface sessions whose working directory no longer exists on disk or resides in a temporary directory, with `Missing dir` / `Temp dir` badges and cross-page batch deletion support.
- Added the **Empty / Interrupted** (`empty_failed`) quick cleanup filter to surface sessions with zero assistant replies or interrupted/failed requests for one-click batch cleanup.
- Added the **Subagent / Auto** (`subagent`) quick cleanup filter to isolate Pi subagent and goal-audit sessions for bulk cleanup.
- Added **> 30d Old** (`stale_30d`) and **> 90d Old** (`stale_90d`) quick cleanup filters with cross-page batch deletion support to clean up stale history by age threshold.
- Added batch restore in Trash view (`Restore Selected` / `Restore All Matching`) backed by `POST /api/home/sessions/restore` (`sessions[]` and `allMatching: true`), supporting mixed Loom-only and archived Pi `.jsonl` sessions with overwrite protection and per-session error reporting.
- Added `archivePiFiles` support to `POST /api/home/sessions/delete`, in-place `.jsonl` restoration with overwrite protection in `POST /api/home/sessions/restore`, and automatic archive cleanup on Trash purge and 7-day expiration.
- Added live Pi process detection (`PiCurrentBroker.hasLiveClient`) so sessions open in a running Pi process are blocked with a clear warning instead of deleted.
- Added service version, PID, diagnostic log path, and non-scanning `storageReport` metrics to `GET /api/settings`.

### Changed

- Removed the unimplemented Pi local writeback gate toggle and internal development copy from the Settings UI and Edit Mode bar while preserving backend API compatibility.
- Updated `Check` CI triggers to skip duplicate tag runs and pure documentation edits, enable branch concurrency cancellation, and run coverage on demand via `workflow_dispatch`.

### Fixed

- Fixed repeated `Pi session was cleaned` write errors and offline replay retry loops when resuming a Pi session that was previously deleted and purged from Loom while its `.jsonl` file remained on disk: pre-cleanup late writes/replays are now silently suppressed (`suppressed`), while post-cleanup new requests automatically lift the cleaned tombstone and resume tracking.

## [0.1.2] - 2026-12-23

### New Features

- **In-Pi `/loom` slash command**: manage Context Loom directly inside Pi with argument autocomplete (`/loom`, `/loom status`, `/loom open`, `/loom start`, `/loom stop`, `/loom restart`, `/loom help`) without switching to a separate terminal.

### Added

- Documented how to reuse the `loom` CLI already installed by `pi install npm:context-loom` via `PATH` (macOS, Linux, Windows PowerShell) or `npx context-loom`.

### Fixed

- Fixed a concurrency race where `/proxy/` requests awaited unrelated route handlers before setting the active-session cleanup guard, prioritizing synchronous proxy dispatch in `src/server.ts`.
- Fixed Windows CI module path resolution in `tests/web-editor.test.ts` (`fileURLToPath`) and widened `tests/storage-cli.test.ts` subprocess timeout to prevent slow-runner kills.
- Normalized `repository.url` in `package.json` to eliminate `npm publish` warnings.

## [0.1.1] - 2026-12-21

### New Features

- **Bilingual Web UI (English / Simplified Chinese)**: added a top-right language toggle with browser-language auto-detection, `localStorage` persistence, and instant in-place re-rendering across all views (Home, Charts, Token Map, Messages, Edit Mode, and Settings).

### Added

- Added single-source version management (`pnpm version:show`, `pnpm version:sync`, `pnpm version:check`) hooked into `npm version`.
- Added automated npm OIDC Trusted Publishing and GitHub Release workflow (`.github/workflows/release.yml`).

### Changed

- Replaced README preview screenshots with English dark-theme captures and removed early internal draft notes.

## [0.1.0] - 2026-12-21

### New Features

- **Local HTTP proxy for Pi**: supports OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Interactions while preserving streaming responses and never persisting API keys.
- **Automatic Pi extension integration**: auto-starts the local service, fails over directly to upstream on outages, and archives/replays offline requests automatically.
- **Context inspection & analytics**: read-only Pi history sync, live Pi Current view, per-turn diff highlighting, prompt-cache hit-rate charts, interactive token treemap, and cost breakdowns.
- **Proxy-side context editing**: draft/apply editing with paired tool call/result cleanup, placeholder replacement, reasoning stripping, and prompt-cache break-even preview.
- **Durable local storage & CLI**: SQLite (WAL + FULL) with incremental snapshots, `loom backup`, `loom prune`, `loom storage`, and `loom logs`.
