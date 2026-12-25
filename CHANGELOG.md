# Changelog

## [Unreleased]

### Fixed

- Fixed service startup and shutdown: failures preserve errors and drain writes, locks recover safely, occupied ports and invalid listeners are rejected, timed-out TCP probes no longer report a free port as occupied, and status, serve, and startup cleanup behave consistently.
- Fixed stop/restart authentication during slow startup for foreground and managed launches, with the shutdown token published and cleaned under the data-directory lock.
- Fixed npm packaging: packed installs run compiled `dist` output from `node_modules`, the handwritten `extensions/pi.js` entry loads the compiled Pi extension, and builds clean stale `dist/web` outputs.
- Fixed Pi history sync and Pi Current: ambiguous, failed, and concurrent file changes are handled; Pi Current scopes demands per session/instance; delete and restore respect Pi locks and hidden state; hidden baselines use the verified active offset; hidden summaries retain source details and sessions without a verified baseline stay restorable; cleaned identity fences are scoped per session so reused inodes import under a separate source and `allowCleanedSession` targets are not blocked by unrelated identities.
- Fixed recycle-bin delete and restore: deleting a captured request row preserves remaining Pi sources; deleting the last Pi source preserves records held by captured trash; mixed batch restore restores archived Pi files before Loom trash so colliding keys and restored records survive; batch delete evaluates each session independently of target order; cleaned sibling sources no longer block hide baselines, restores, missing-source cleanup, or hidden activity; restored archived files can import under a new identity without being blocked by the cleaned session fence.
- Fixed recycle-bin snapshot accounting, rows, and cleanup: active and recycled rows keep independent visibility when requests arrive after a snapshot; captured trash keeps overview and active-row cost totals stable without duplicate snapshots; repeated deletion reuses one Loom snapshot key, isolates prewarmed cost caches, and refreshes snapshot metadata, costs, restore, and purge consistency; captured trash protects records from purge while active Pi sources remain, purging a recycled snapshot removes its trash row and owned records while preserving its archived cost in overview and keeping later requests visible, missing Pi sources with Loom snapshots keep repeated-delete and post-snapshot costs consistent without overwriting the Loom row; deleting a Pi source beside a Loom snapshot snapshots only its uncovered Pi history, retains hidden records and entries, transfers covered history cost on Loom restore without changing overview totals, and purges Pi-owned records with the Pi row while Loom repeats ignore Pi-owned records; and session details keep their first-user title while active and trash rows coexist.
- Fixed recycle-bin ownership and accounting edge cases: deleting the same key after a purge or while its trash row remains merges retained archived cost into the new Loom or Pi row, restoring a Loom row preserves any orphaned archived cost, restoring a Pi row keeps its archived cost while covered history reimported by sync is excluded from live totals so it cannot double count, active rows covered by a Loom snapshot are removed and match overview totals on deletion, repeat Pi deletion does not recount already archived history, deleting one Pi source no longer removes records owned by another trash row, legacy session pages hide Loom-trashed sessions, and Pi-owned records no longer double-count Pi history after a Loom purge; archived clone sources exclude inherited history from overview and snapshot costs; Pi row renames merge colliding archived costs instead of failing; purging a Pi row that still references a live source keeps its history; restoring legacy Loom rows without record ids no longer double counts their records; retained archived costs are attributed to restored active rows so listing and overview totals align without fabricating request records, while permanent purge keeps archived cost snapshots permanently in overview; restored orphan archived costs stay attributed to a single visible row when Pi sources enter conflict, deleting a conflict row that carried an attributed orphan cost does not double count it, restoring one of two deleted history-conflict sources attributes the remaining archived cost, restored conflict sources keep archived history attributed alongside new live history, deleting a row with a conflicting archived key no longer creates a ghost trash-row cost, archive restores under a new identity subtract covered history cost instead of double counting it, restored archived Pi files drop their archived snapshot before sync re-imports them, orphaned Pi archived costs re-key onto a new Pi row, and archive restores re-import archived request history even when the filesystem reuses the archived inode.
- Fixed active session details and ordering: records owned by Loom or captured trash are hidden from active requests and session ordering, while requests recorded after a trash snapshot remain visible and included; Loom-only trash records stay hidden until restored.
- Fixed Trash purge removing hidden state for sessions that still have an active Pi source across manual purge, retention cleanup, and 7-day expiry.
- Fixed context editing previews and rewrites: paired deletes, parallel tool calls, empty replacements, tool-call ordering, inline multi-block edits, Anthropic merged `tool_result` anchors, multi-part system prompts, `pi-current` empty-text edits and paired cleanup counts, multi-`tool_result` rendering, insert preview/card placement, and Responses grouped rewrites now preview and apply consistently.
- Fixed protocol-specific editing: clearing Responses `pi-current` instructions drops `instructions` in both grouped and ungrouped paths; multi-part system revert buttons only appear for edited parts; turn undo removes insertions anchored to that turn; the proxy edit cache invalidates per session so unrelated in-flight reads survive and cannot repopulate stale state after concurrent invalidation.
- Fixed reasoning and Anthropic preview parity: reasoning anchors, placeholders, and `strip_reasoning` edits preview and apply consistently; Anthropic clear-text preview and rewrite agree on keeping or dropping thinking-only messages for both baselines.
- Fixed legacy context-edit drafts and baseline drift: saving a draft binds the actual baseline source and applying carries the binding to the active plan; viewing edit state never mutates saved plans; ambiguous baseline-less drafts stay on the per-item rewrite path instead of assuming Pi-current and over-deleting Responses turns; empty drafts drop baseline metadata so draft and active plans stay equal after clearing or reset; preset-only latest-request Responses rewrites keep `earliestChangedIndex` aligned with preview.
- Fixed Home page counts and persistence: pending deletes, cross-page duplicate-title counts, overview counts, global Pi-history overlap hints, row persistence, session title and label semantics, and duplicate-group collapse counts stay consistent across refreshes.
- Fixed Home page deletion and selection feedback: confirmation scope, mixed delete failure reporting (Pi file errors before active-session blocks), and selection controls when pending deletes leave no selectable rows behave consistently.
- Fixed billing and protocol differences: Anthropic and Responses cache-write accounting (missing Responses `cache_write_tokens` stays unknown while explicit zero is preserved), legacy Chat Completions function-call streams, upstream error completion, Google Interactions input and streaming, windowed model pricing, and paths with spaces are handled correctly.
- Fixed storage and record queue behavior: batch heads, retry budgets, write deadlines, shutdown worker termination, Pi payload read transactions, and Pi history purge cost and cache cleanup are handled correctly.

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
