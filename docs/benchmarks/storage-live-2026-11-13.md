# Live storage migration results (2026-11-13)

**English** | [简体中文](../zh-CN/benchmarks/storage-live-2026-11-13.md)

The local primary database has been switched from schema 10 to schema 11, and the service restarted from the main project directory. The final shutdown, verification, publication, and health checks took about 715 seconds in total. The user subsequently asked for local commits split by feature; nothing was pushed remotely.

| Item                              |                            Result |
| --------------------------------- | --------------------------------: |
| Primary database before migration |        7,770,009,600 B (7.24 GiB) |
| New database after verification   |        4,460,716,032 B (4.15 GiB) |
| Reduction                         | 3,309,293,568 B (3.08 GiB, 42.6%) |
| Proxy records verified            |                    16,178 records |
| Pi history entries verified       |                   280,859 records |
| References verified               |                 3,077,939 records |

All bodies, summaries, hashes, references, and per-table row counts were verified item by item; the SQLite integrity check returned `ok`, and foreign keys showed no anomalies. 1,571 sources, 1,573 generations, and valid cost snapshots were retained; the derived cost cache was rebuilt. Migration verification also covered Windows output containing NUL, with summaries preserved as Unicode characters and bodies intact.

The service's web and status endpoints return HTTP 200, and maintenance status confirms WAL + FULL. During health checks, queue failure, timeout, rejection, and missing-record counts were all zero, and maintenance reported no errors. 587 automated tests passed, along with type checks, Biome, web build, and patch checks; the deployed code matched the code tested in the isolated worktree.

## Live endpoint sampling

The following are single observations of the first access after restart and subsequent warm-cache access, including HTTP and response processing; there is no comparison against an old live database, so these are not p95 values.

| Endpoint                         | First observation | Subsequent warm cache | Response size |
| -------------------------------- | ----------------: | --------------------: | ------------: |
| Home latest sort, 20 sessions    |       not sampled |                307 ms |       3.35 MB |
| Home token sort, 20 sessions     |          2,351 ms |                792 ms |       6.60 MB |
| Pi source pagination, 20 sources |       not sampled |                 89 ms |         43 KB |
| Pi all sources, 1,571 sources    |         24,518 ms |              1,869 ms |       3.59 MB |

The first access to the full compatibility endpoint is still slow; paginated endpoints are better suited to web interaction. The current home protocol includes proxy records for the selected session rather than returning only 20 names. Full details still return the entire history, decompression costs CPU, and total memory still grows with history length. For the synthetic benchmark comparison and these limitations, see the [benchmark report](storage-refactor-2026-11-13.md).

## Disk usage and retained backups

The 4,459,012,096 B temporary candidate database left by the first failed attempt, which belonged to this round's task, was deleted; no history or backup was deleted. Retained per the approved plan:

- Original backup `loom.sqlite.backup-04d05449-8dab-4e83-9b70-6f5bf6b9ecb9`: 6,544,519,168 B.
- Original database from this round `loom.sqlite.rollback-bddc9050-f392-4c61-a2e8-a3b6e1e8f9cb`: 7,770,009,600 B.

The two backups total about 13.33 GiB. A later runtime directory sample showed about 18.78 GiB total, with the primary database at about 4.23 GiB and other files at about 1.22 GiB; sizes continue to change after the service resumes syncing and writing. Compacting the primary database does not mean these retained files have been freed; backups must be explicitly selected before deletion. See [Migration and backup management](../storage-migration.md) for procedures.

## What storage actually contains

The main disk usage in the directory is the two standalone SQLite backups, about 71% combined; the primary database is about 22.5%; `pi-payloads` is about 6.5%. This is a file-size sample; no full table scan of the running database was performed again, so it is not an exact breakdown of tables in the new database.

- `loom.sqlite` is a schema 11 SQLite database. `pi_entries` stores queryable summaries, types, models, usage, and hashes; `pi_entry_bodies.body` stores full JSON compressed with deflate. Images are still stored as base64 inside the JSON. There is no global body deduplication across different sources or history generations.
- Proxy request `messages` and `tools` are written item by item into `units`, deduplicated by session scope, type, and SHA-256, with JSON compressed by deflate. `records.request` / `forwarded_request` store ordered reference structures and other fields, and `refs` records associations, so consecutive requests do not store the body of every already-seen message again.
- `records.response` / `raw_response` store compressed response JSON and raw streams; storage is shared only when two raw streams are byte-for-byte identical. Listings use separate model, usage, and summary fields. Compression is not encryption; the database as a whole is not an encrypted container.
- `pi-payloads/*.json` holds complete raw requests captured by the extension to compare what pi intended to send with what the proxy actually received; these are uncompressed JSON. The sample showed about 1.22 GiB across 212 files; cleanup to the most recent 200 happens only every 20 writes, so the count can temporarily exceed 200. Adjacent requests usually share a large amount of context, but this cache does not use the database's message-level reference deduplication, and it has no total byte budget.
- `-wal` is the commit log awaiting checkpoint, and `-shm` is the WAL coordination file, not another copy of full history; at this point the WAL is zero.

Tool output, long text, and images in bodies are still preserved in full. Text is usually easy to compress, while already-compressed image bytes are hard to shrink much further.

Raw metrics are in [this record](storage-live-2026-11-13.json). The record contains no history bodies, session names, or authentication information.
