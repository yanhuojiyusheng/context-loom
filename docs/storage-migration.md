# Schema 12 storage upgrade and recovery

**English** | [简体中文](zh-CN/storage-migration.md)

Schema 12 adds bounded-depth request diffs and body chunk reuse on top of the existing lightweight projections; Pi history, proxy responses, and the new raw request cache reference the same object store through foreign keys. Original content, field order, arbitrary additional JSON fields, branches, old generations, hidden state, and effective cost snapshots are preserved. Listing, global sorting, clone detection, and cost recalculation read summaries and original-text hashes without decompressing bodies. Automatic upgrades and automatic full-database backup generation have been removed. See [Incremental context storage](storage-incremental.md) for storage methods and the request comparison API.

This operation does not modify pi's own session files. Storage compression and future model context compression are two different things; model requests are not trimmed because of this upgrade.

## Check usage first

```sh
loom storage report
loom storage backups
```

Both commands only read file sizes and do not connect to SQLite, so they can be used while the service is running. Results list the main database, WAL/SHM/journal, recognized backups, and other files respectively. Symbolic links are skipped; the sum of file sizes does not equal actual allocated disk blocks.

Rollback files left by old automatic backups and migrations are not deleted automatically. Preview with one full filename from the list, then confirm explicitly:

```sh
loom storage delete-backup loom.sqlite.backup-<UUID>
loom storage delete-backup loom.sqlite.backup-<UUID> --confirm
```

Deletion requires the service to be stopped and holds the directory lock. The command refuses paths, the main database, symbolic links, and hard links, and deletes only the specified file. Deleting this migration's `rollback-<UUID>` file makes automatic rollback unavailable.

If migration is forcibly terminated before the switch marker is written, `loom storage report`'s `migrationArtifacts` lists the leftover working copy, candidate database, and corresponding companion files. After stopping the service, preview each with `loom storage delete-artifact <full filename>` and delete them one by one after adding `--confirm`. The command keeps these files when the main database is missing or a pending switch marker exists.

## Offline migration

Ensure the new CLI is used with the same `LOOM_DATA_DIR`, and suspend pi model requests that would trigger Loom auto-start. Running only `loom stop` while continuing to send requests will restart the service via the extension.

```sh
loom storage migrate             # preview, does not stop service, does not write database
loom stop
loom storage migrate --confirm
loom start
```

When running from source, replace `loom` with `node src/cli.ts`; run `pnpm build` first for web assets. If the service is still running from an old code directory, switch to the new code before performing the final start step.

Safety checks and flow of migration:

1. Acquire the same data directory lock as the service. Reject an existing migration marker, unknown versions, symbolic/hard links, and abnormal companion files.
2. Check free space first, conservatively requiring 2x the total size of the current main database and companion files plus 64 MiB; schemas 0–9 need a legacy-structure working copy and require 3x plus 64 MiB. This is **additional free space**, not a final size prediction.
3. Before opening SQLite, validate the page size, frame structure, salt, and cumulative checksum of a non-empty WAL, to avoid SQLite ignoring a corrupted journal and losing the verification basis. Recover its journal via SQLite, complete a TRUNCATE checkpoint, switch to DELETE, and close, obtaining a main database that can be renamed independently. Readers blocking or an unconfirmable companion state aborts; abnormal trailing frames are also conservatively rejected. Do not manually delete `-wal`/`-shm`.
4. Schemas 0–9 are upgraded to 10 only on the working copy; schemas 10 and 11 are copied directly in batches to a new schema 12 in the same directory. Each batch has at most 4,096 rows and stops fetching rows once 8 MiB is accumulated; a single oversized record is still processed in full, avoiding a sync every 128 rows for millions of small refs. Normal startup always rejects old databases and never upgrades silently.
5. Restore and verify every body's original text, summary, hash, metadata, snapshot scope, and logical references; check row counts of tables whose structure did not change; run `integrity_check` and `foreign_key_check`. Tables with unchanged structure are compared value by value in copy order, so source databases with rowid holes can still be verified without many random primary-key lookups. Summaries count Unicode characters; text after a NUL also participates in verification. Offline connections use a 64 MiB page cache; a new database that received no writes after verification only gets journal normalization, without repeating the same full checks. Effective cost snapshots are retained; derived views and aggregate caches are rebuilt. New `refs` hold units incrementally per snapshot and their actual row count may decrease; the migration report separately provides the new database's actual ref count and the verified old database's logical ref count.
6. Sync files and directories, write `.loom-migration.json`, rename the old database to `loom.sqlite.rollback-<UUID>`, then publish the new database. No second complete copy of the old database is made. Progress is printed to the terminal; the main database is not replaced until all verification completes.

Before and after migration, the original database may change physical bytes due to SQLite's own journal recovery and checkpointing; committed data is restored by SQLite. This is not copying a `.sqlite` file while the service is running. Large databases need multiple sequential passes for reading, compression, verification, and hashing; time depends on bodies and disk, and instant completion is not promised. Total disk usage after a successful migration still includes the rollback file and older backups; that space is freed only after backups that are no longer needed are explicitly deleted.

## Recovery after interruption

If the migration process is terminated, normal startup checks `.loom-migration.json` before opening SQLite and refuses to mistakenly create an empty database. Run:

```sh
loom storage recover
```

Recovery runs under the directory lock and determines how far the two renames progressed based on full file hashes, device and inode, and size, completing the switch that was already verified. It can be run repeatedly. If files were modified, identities conflict, or unknown companion files appear, files and the marker are kept and an error is reported; do not bypass the marker, guess file names, or delete journals.

## Rollback limits

```sh
loom stop
loom storage rollback             # preview
loom storage rollback --confirm
```

Automatic rollback requires the post-migration persistent data, database structure, and rollback backup to still pass verification. New-version migration receipts allow the home page to be opened before shutdown and rebuildable indexes, cost aggregates, and sync status caches to be generated. Receipts generated by this version also verify the expected result of startup recovery: records still in progress at migration time may be uniformly marked `interrupted`, and the error message must be `Interrupted by restart`. New requests or Pi history, modified bodies or other persistent fields, frozen cost snapshots, or updated Pi root bindings will prevent automatic rollback. Existing receipts follow the verification rules from when they were generated. If persistent data or structure changes, integrity anomalies, or a non-empty WAL/rollback journal are detected, the command refuses rollback. If you confirm there are no persistent writes such as sync or replay, SQLite can clean up leftover journals via a normal start and stop. Rollback uses the same marker and recoverable rename flow and keeps the replaced new database as `loom.sqlite.pre-rollback-<UUID>`.

After the old database is restored, the old code is required; normal startup of schema 12 explicitly rejects schema 0–11 old databases. Ordinary independent backups still use `loom backup <nonexistent path>`, which includes the committed WAL state via `VACUUM INTO` instead of copying an active main database file directly.

## Locks and WAL while running

The file database uses WAL + FULL, internally still a single write worker and a bounded write queue. Only BUSY/LOCKED is retried; by default at most 30 seconds from enqueue, including waiting for the worker and backoff, and genuine non-retryable errors are reported immediately. Expired tasks not yet dispatched are not executed; tasks already handed to SQLite must get a real result and are not falsely reported failed by a timer.

Automatic checkpoint every 1,000 pages; when the worker is completely idle, a zero-lock-wait TRUNCATE is attempted every 30 seconds, with one bounded attempt on shutdown. Long read transactions may make the WAL grow continuously; a fixed size cap cannot be guaranteed while arbitrary external readers exist.

`GET /api/status` returns queue status and the most recent maintenance sample (`sampledAt`, WAL size, checkpoint busy, maintenance errors) without extra database queries for polling. The page reports retries, timeouts, queue-full, and WAL blocked by readers. The sample is not a real-time size; absence of a new sample must not be read as the current WAL being zero. This fix cannot recover records already lost before it.

This round's size, read/write cost, and full verification of the real copy are in [incremental validation](benchmarks/storage-incremental-2026-11-13.md). The previous schema 10→11 results are stored separately in the [old benchmark report](benchmarks/storage-refactor-2026-11-13.md).
