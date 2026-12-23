# CLI operations, lifecycle, and diagnostic logs

**English** | [简体中文](zh-CN/operations-and-diagnostics.md)

This document describes the `loom` CLI's start/stop coordination, data maintenance commands (`backup` / `prune` / `status`), and the `loom logs` diagnostic log system.

## Start/stop and shutdown drain

- The `loom` launcher preserves the CLI subprocess exit code; when the subprocess is terminated by a signal, the launcher exits with the same signal.
- `loom stop` and `loom restart` first verify the configured data directory, then send that directory's `.shutdown-token` and the target PID to the service over loopback; they refuse to act when the port is occupied by another program. Each process uses an independent token (readable only by the current user); when HTTP shutdown is unavailable, only a managed instance on Linux whose identity matches may fall back to a signal.
- **Shutdown drain procedure**:
  - Stop accepting new requests and background syncs, and give in-flight responses up to **30 seconds** to finish naturally; responses still running at the deadline are disconnected, and the content received so far plus the interruption reason enter the storage queue and are drained before exit.
  - The total shutdown deadline is **60 seconds**; on timeout the message indicates whether the service is stuck draining connections or finishing storage/background work, and warns that records may be lost.
  - The CLI waits up to about **65 seconds** for the original instance to exit (even if the port has been taken over by another process), and checks the `.shutdown-<pid>` receipt left by the original instance; a missing receipt produces a warning, and a failed receipt produces an error and aborts `restart`.

## Data maintenance commands

- **`loom status`**: recursively sums the sizes of regular files in the record directory (including the SQLite database, WAL, and logs; does not follow symlinks). When the service is not running it uses the current configured directory; unreadable paths display `unknown`.
- **`loom backup <file>`**: when the service is stopped, copies the whole database with `VACUUM INTO`. The target file must not exist yet; a temporary file is first created in the same directory and `PRAGMA integrity_check` is run read-only on it, then the file is published atomically via a hard link and the schema version is printed (requires the target filesystem to support hard links); on failure only its own temporary file is cleaned up.
- **`loom prune --before <ISO date>` / `loom prune --keep <n>`**:
  - By default, shows a read-only preview of the number of matching records, the number of retained unfinished records, and the number of existing deletion markers (dates accept `YYYY-MM-DD` and UTC times ending in `Z`).
  - With `--confirm`, deletes finished records (retaining unfinished records and Pi history); affected cost summaries are recalculated on the next refresh. Both preview and deletion require the service to be stopped and the data directory lock to be held.
- **Persistent deletion markers (`deleted_requests`)**:
  - Manual deletion, prune, and confirmed cleanup of vanished sources leave persistent request ID markers in the same transaction (without retaining message bodies), preventing delayed writes, plugin replays, and history reconstruction from backfilling deleted records; replays still receive an ACK so temporary spools can be cleaned up.
  - Markers are retained long-term; existing schema 12 databases automatically create this table on startup, with no offline migration required.

## Diagnostic logs and `loom logs`

Running `loom logs` first shows the 20 most recent diagnostic events, then follows new events (by default it tails the data directory log and the fallback startup log `~/.context-loom-startup.jsonl`, supports later file creation and rotation, and exits with `Ctrl+C`).

The default summary uses English. For example, a failed port probe shows `Port 18900 is occupied by another service; Loom did not start [probe]`. Use `--json` to process structured event fields.

### Common options

| Option                                           | Description                                                                                                                    |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `--source startup\|recording\|transport\|replay` | Filter by source before taking the 20 most recent events                                                                       |
| `--since 30m`                                    | Filter by time window (supports `s` / `m` / `h` / `d`), showing all matches in the initial snapshot                            |
| `--id <UUID>`                                    | Match exactly a proxy record ID or Pi request ID (including old events without a timestamp); shows all matches in the snapshot |
| `--dir <path>`                                   | Specify the data directory; the fallback startup log shows only events belonging to that directory                             |
| `--json`                                         | Print raw JSON events, one per line; combinable with filters, no aggregation                                                   |
| `--raw`                                          | Tail raw bytes (starting from the last 20 lines of each file); cannot be combined with filters, `--dir`, or `--json`           |
- During the live phase, duplicate events are aggregated over a 30-second monotonic clock window keyed by "source + event + stage + reason" (startup and bypass also include data directory and port): the first occurrence is shown immediately and a summary line is emitted when the window ends (`startup_ready`, `replay_saved`, and `log_dropped` are always shown individually; when more than 128 active windows exist, it falls back to individual lines).
- Each initial snapshot reads at most the last 4 MiB per file; corrupted partial lines are skipped with a notice on stderr.

### Log files

- **`recording.jsonl`**: records request ingestion, response persistence, Pi original request copies, and server-side replays (`replay_saved`, `replay_pass_failed / journal_cleanup_failed`, `journal_read_failed`, `write_failed / storage_failed`, `queue_max_items` / `queue_max_bytes`, etc.).
- **`startup.jsonl`**: records startup-phase diagnostics for each Loom launch, plus the managed subprocess `pid` and the `service.log` `outputOffset`; when the data directory is not writable it falls back to `~/.context-loom-startup.jsonl`.
- **Rotation and redaction**: JSONL logs are appended asynchronously in batches, rotate at about 2 MiB and keep `.1`; when the backlog exceeds its limit, proxy forwarding takes priority and dropped counts are reported via `log_dropped`. Only fixed allowlisted metadata is recorded: no message bodies, auth headers, full upstream URLs, or raw stack traces.
- **`service.log`**: stores the raw output of the managed subprocess; before each start its permissions are tightened to `0600` on POSIX systems, and at 2 MiB it rotates to `service.log.1` (check it for local paths or stack traces before sharing).

### Startup failure and bypass diagnostic stages

- A startup failure records exactly one event with a verifiable reason: a pre-start probe that finds a foreign service records `stage=probe / reason=port_occupied`; a bind failure records `stage=bind / reason=port_occupied`; a directory lock conflict records `stage=directory_locked / reason=directory_locked` (error code `LOOM_DIRECTORY_LOCKED`); an invalid `LOOM_PORT`/`LOOM_URL` records `stage=configuration` (`invalid_port` / `invalid_address`).
- The managed subprocess reports bind and directory-lock failures only via a dedicated IPC channel; when the loopback TCP probe times out, the subprocess is still allowed to attempt the actual bind, and the failure record includes `listenProbe`.
- When the Pi extension bypasses to a direct connection because the service is not ready or the local connection is refused, it writes one `request_bypassed` event (`source=transport`, with `piRequestId` and reason) and immediately shows a notice in the terminal.
- The web UI keeps the 20 most recent warning kinds and an eviction count, and supports manually clearing them from the top warning banner ("Clear Warnings"), which clears currently accumulated notices without affecting `service.log` or ongoing storage-state warnings; when records may be missing, it shows the `loom logs` command and log paths.
