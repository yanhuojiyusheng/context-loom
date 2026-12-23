# Incremental storage benchmark: 2026-11-13

**English** | [简体中文](../zh-CN/benchmarks/storage-incremental-2026-11-13.md)

This report compares schema 11 with the schema 12 incremental implementation. Tests use the same deterministic input and run in separate processes and separate temporary directories; no live database is read. The new version has completed the user-approved [live rollout](storage-incremental-live-2026-11-13.md); the synthetic comparison in this report still comes from independent temporary directories.

## Workload and integrity

One session sends 1,000 consecutive requests, adding one 512-byte-scale message each time. The initial message contains an image encoded from 96 KiB of entropy data and 64 KiB of long text; a modification is inserted into the long text every 32 requests. The original and forwarded requests differ in model fields and include NUL, Unicode, and unknown fields. Responses, raw streams, two copies of Pi history, and the most recent 200 raw JSON request cache entries are also stored.

Both versions use the same input SHA-256 `44be440f54ce5d1a7d28c4a5dc531fbe8b15c68f336cc1c9ccd10e67a1e26e1b`, with 986,208,720 bytes of cumulative input. The script verifies that sampled historical requests, forwarded requests, responses, raw streams, Pi history, and the last cache entry can all be restored exactly.

## Size

| Metric                                               |     schema 11 |    schema 12 |
| ---------------------------------------------------- | ------------: | -----------: |
| Database                                             |  44,056,576 B | 19,554,304 B |
| Standalone raw request cache files                   | 147,950,600 B |          0 B |
| Total size, including DB, cache, and companion files | 192,039,944 B | 19,587,072 B |
| Message/tool units                                   |         1,033 |        1,033 |
| Unit reference rows                                  |       502,500 |       60,320 |
| Pi history entries                                   |         2,002 |        2,002 |

The database shrinks by about **55.6%**, total size including the recent cache by about **89.8%**, and reference rows by about **88.0%**. Message unit and Pi entry counts are unchanged; no space was gained by discarding history.

The new database contains 2,000 request snapshots with a maximum patch depth of 16; 5,175 content objects reuse 306 content chunks, and the cache still keeps the most recent 200 entries. A large part of the total-size gain comes from raw request cache entries moving into the shared content store, so the roughly 90% figure must not be taken directly as the expected reduction for an existing live database.

## Time and memory

Times are in milliseconds. Writes and cache writes each use 1,000 samples, random reads use 24 samples, and comparison uses 30 samples.

| Metric                                                                        | schema 11 p95 | schema 12 p95 |
| ----------------------------------------------------------------------------- | ------------: | ------------: |
| Create and complete request                                                   |         84.04 |         49.15 |
| Raw request cache write                                                       |         22.88 |         41.80 |
| Random read of a full request                                                 |         40.81 |         26.10 |
| Comparison: legacy loads two requests and checks equality / new manifest diff |         74.37 |          2.41 |

The new comparison reads snapshots and unit hashes directly and returns ordered added/removed ranges without decompressing message bodies. The old version has no corresponding API; its baseline only loads two full requests and checks whether they are equal, without computing a line-level text diff, so this row is not a strict comparison of two identically named APIs.

Raw request cache writes are slower because chunking, indexing, and SQLite transaction costs are added. Peak process RSS rises from 329,097,216 B (about 313.9 MiB) to 423,591,936 B (about 404.0 MiB); this is an observed cost. The peak covers input construction and the whole test process and must not be read as per-request memory overhead.

Full details still restore complete content, and memory grows with context size. Within one detail read, the original and forwarded requests share temporary source text to avoid repeated decompression but are parsed separately, so a caller modifying one version cannot affect the other; decompressed results are not cached across calls.

## Reproduce

Requires Node 24. The old implementation uses `ba9c48b` from before this round, and the new implementation uses the incremental worktree. The two runs must specify different output files that do not already exist.

```bash
node scripts/storage-incremental-benchmark.ts \
  --storage /path/to/schema11/src/storage.ts \
  --requests 1000 --output /tmp/storage-incremental-old.json

node scripts/storage-incremental-benchmark.ts \
  --storage /path/to/incremental/src/storage.ts \
  --requests 1000 --output /tmp/storage-incremental-new.json
```

Raw results: [legacy](storage-incremental-2026-11-13-old.json), [incremental](storage-incremental-2026-11-13-new.json).

This is a synthetic long-session sample with a warm filesystem cache. The old cache uses the original file backend; the new cache uses a synchronous adapter over the same storage implementation. HTTP and worker scheduling are excluded. Pi batching has only two samples, so it does not support conclusions about bulk import performance. Numbers depend on machine, disk, and GC, and do not represent improvements for existing history or model output quality.

## Migration validation

Automated tests cover schema 0–11 migration, body and projection tampering, branching, reference reclamation, and crash recovery. Pi verification for schema 11 reads each row body once and binds it to an independent SQL projection check, avoiding repeated decompression per projection field after SQLite expands the subquery. For a single 234,083-byte sample, verification decompression calls drop from 38 to 1, with all body, hash, type, and summary checks retained; this structural check is not a promise of a timing multiplier.

The final full test run passed **609 tests, 0 failures** (64.69 seconds); server and web type checks, builds, Biome, and `git diff --check` all passed. Tests include a race between background cache cleanup and re-capture within the same millisecond: cleanup may only delete entries not refreshed after the manifest was read.

Full offline acceptance has been completed on a consistent copy of the current schema 11 database; raw data is in the [acceptance JSON](storage-incremental-corpus-2026-11-13.json). The copy was created with SQLite online backup from a read-only WAL snapshot, allowing live writes to continue during backup; migration and analysis ran on the copy, the primary database was not switched, and existing backups were not deleted.

| Actual copy metric |                    schema 11 |                   schema 12 |
| ------------------ | ---------------------------: | --------------------------: |
| Database size      |              4,636,979,200 B |             2,983,677,952 B |
| Request records    |                       16,468 |                      16,468 |
| Units              |                       44,329 |                      44,329 |
| Pi history entries |                      281,888 |                     281,888 |
| References         | 3,159,654 logical references | 226,422 physical references |

The copy's database shrinks by **35.7%**, saving about 1.65 GB. Copying took about 263.8 seconds, independent full verification about 215.0 seconds, and 485.5 seconds in total including online backup. Verbatim bodies, metadata, projections, hashes, logical references, integrity, and foreign-key checks all passed, and the read-only copy remained unchanged. The derived cost cache was cleared and rebuilt with the original logic; stored cost snapshots were retained.

The copy timestamp is `2026-11-13T13:32:01.744Z`. Requests received live after that time are not in the copy, so acceptance artifacts are for validation only and cannot directly replace a newer primary database. A real switch requires draining after shutdown and migrating again from the primary database at that time; this timing must not be used to guarantee downtime. Existing full-database backups and old raw request caches are excluded from the database size comparison above.
