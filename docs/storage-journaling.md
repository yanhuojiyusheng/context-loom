# SQLite journal mode: WAL + FULL

**English** | [简体中文](zh-CN/storage-journaling.md)

The file database uses `PRAGMA journal_mode = WAL` and `PRAGMA synchronous = FULL`. Regular read transactions can run in parallel with write commits, avoiding long read transactions blocking COMMIT under the legacy DELETE mode. FULL retains the synchronous flush-on-commit policy; disks and filesystems must still implement fsync correctly. WAL neither allows multiple write transactions to commit concurrently nor eliminates all BUSY/LOCKED errors.

The earlier comparison of DELETE + FULL / WAL + NORMAL based on a ~5 MB synthetic database was insufficient to explain the cost of queries over multi-GB bodies. This round refactored bodies and summaries, list queries, and maintenance together while keeping FULL; see the [full benchmark report](benchmarks/storage-refactor-2026-11-13.md) for measurements.

## Connections and queue

- When opening the file database, WAL is enabled explicitly and its return value checked; silent fallback is rejected; `:memory:` keeps its own journal mode.
- Writes still go through a single storage worker, and the same data directory is protected by the `.loom-lock.sqlite` process lock. WAL does not replace the directory lock.
- The initial `busy_timeout` is 5,000 ms, and the default after ready is 1,000 ms. Write transactions tighten it to the smaller of the remaining task budget and 5,000 ms, restoring the default afterwards.
- The write queue default total budget is 30 seconds from enqueue, including queuing, initialization, worker waits, and exponential backoff; only SQLite BUSY/LOCKED is retryable, and the transaction has already been rolled back before retrying. By default it no longer gives up early after three attempts.
- Expired writes not yet dispatched are never committed. Dispatched synchronous SQLite operations wait for the real result instead of being treated as cancelled at the deadline; a worker still running past the deadline and termination grace period is terminated, which can leave a dispatched create with an unknown outcome (see below). The deadline limits lock waiting and retries rather than directly interrupting synchronous work such as decompression, compression, or fsync.
- A complete dependent on a create that definitely failed, was not dispatched, or expired before dispatch will not be written. A create that was dispatched but timed out with an unknown outcome allows a guarded completion for the same record ID; a completion dependent on it runs only against an in-progress row. The missing-record counter and failure diagnostics are not incremented twice, whether that completion succeeds or fails. A record whose create succeeds but complete fails remains in a partial state.
- The queue limit is 256 MiB / 1024 items, including tasks currently executing. One model request can occupy both a request and a response slot at once; forwarding does not wait for writes. Failures, timeouts, retries, and queue-full are counted separately.
- When proxy records and Pi raw payloads are both waiting, the write thread dispatches at most two proxy records (single or batch) per Pi raw payload. Each class is processed in enqueue order internally and takes priority over background tasks.
- The async write thread merges consecutive same-class real-time writes at the head of the queue into one transaction, at most 32 items or 8 MiB per batch. During batch execution, other tasks using the write thread queue up and wait. A dependent complete write runs only after the create reports success, or after a dispatched create times out with an unknown outcome; in the latter case it updates only an in-progress row as described above. A batch failure rolls back and handles each item according to its own deadline. On shutdown, writes in a dispatched batch wait for the same commit result.
- When real-time records replace old records during Pi archive and history import, bodies and snapshots freed by those records are reclaimed in the same transaction. Content still referenced by other records or incremental snapshots is retained.

## checkpoint and status

`wal_autocheckpoint = 1000`. When the storage worker is completely idle, a `checkpoint('truncate', 0)` is initiated every 30 seconds without waiting for a database lock; maintenance tasks are not continuously added to a busy queue. Before shutdown, accepted tasks are drained first, then one TRUNCATE checkpoint with a lock wait limit of 100 ms is attempted. Shutting down the whole service waits at most 60 seconds.

`Storage.checkpoint('passive' | 'truncate', budgetMs?)` returns `{ busy, log, checkpointed }`; `Storage.maintenance()` returns journal mode, synchronous level, WAL size, page count, page size, the most recent checkpoint, and `sampledAt`. Async interfaces execute through the worker; the HTTP main thread holds no SQLite connection. PASSIVE may copy some pages while retaining the WAL; TRUNCATE reports busy when readers block it.

`GET /api/status` returns only the maintenance sample and errors cached by the worker, adding no database query to each web poll. The page flags busy readers and maintenance failures; the sample time is used to judge freshness and does not represent real-time WAL size. Long read transactions can make the WAL grow continuously; automatic checkpointing is not a fixed space cap. The actual I/O duration of a synchronous checkpoint is also not hard-limited by `busy_timeout`.

The main database, WAL, and SHM use 0600 permissions. Never manually delete companion files that may still be in use; use SQLite `VACUUM INTO` for ordinary backups to obtain an independent database containing the committed WAL.

## schema 12 and bodies

Version numbers are defined uniformly in `src/storage-schema.ts`. Normal startup checks the version and incomplete migration marker before setting the journal mode or changing the structure. Non-empty schema 0 and schemas 1–11 require offline migration; unknown future versions are refused.

- `pi_entries` stores list summaries, original-text hashes, a flag preserving the original string type, and cost fields. Complete JSON shares the content object store with proxy records through foreign-key references, and long bodies are chunked by content.
- Title candidates and previews are at most 1,000 Unicode characters; complete bodies are not truncated. Clone identity compares ID and original-text hash, while bodies still retain the original branch and all additional fields.
- Proxy records reference compressed response body and raw stream objects. `response.raw` and the raw stream share one copy when byte-identical; reads restore the original interface. See [Incremental context storage](storage-incremental.md) for storage methods and reuse rules.
- Response model and usage are summarized in the completion transaction; cost recalculation does not decompress bodies. Effective cost snapshots are retained; derived views and aggregates are invalidated and rebuilt by version.
- Home sorting computes all candidates before paginating, and filtering by source is pushed down to SQL. The clone list JOINs the unique parent source and the corresponding entry once each, avoiding rescanning the parent path and original text for every aggregate.
- History details first check the cache by generation/entry count/offset; on a cache miss, rows are read in 32-row / 1 MiB batches, with a single oversized record allowed to occupy a batch alone. A version change across batches raises an error and retries; missing bodies raise explicit errors instead of silently skipping rows. The final complete detail may still consume considerable memory.

See [operations notes](storage-migration.md) for offline migration, recovery, rollback limits, and backup deletion.

## When to re-measure

When changing disks, concurrent reader counts, queue budgets, checkpoint thresholds, or body sizes, re-compare p50/p95 under realistic load, main database and WAL sizes, queue backlog, and detail RSS. Benchmark scripts only operate on temporary data they generate themselves; do not run broad read-only statistics on an active multi-GB database.
