# Home and Detail Performance Acceptance (2026-11-14)

**English** | [简体中文](../zh-CN/benchmarks/home-performance-live-2026-11-14.md)

[Benchmark data (JSON)](home-performance-live-2026-11-14.json)

The implementation uses session summary rows in the database and ten sort indexes. The home page reads 20 rows per page and only marks affected sessions as needing updates on write. The global overview keeps the last successful database snapshot, attempts a background refresh every 30 seconds, and labels the timestamp and stale state in the UI. Details return the full body first and then append token and thinking statistics; session summaries fetch the latest 100 entries first and backfill the rest in the background. The shared context header for requests and Pi Current now includes the image count.

## Verification and Data

- The full suite of 676 tests passed with 0 failures and 0 skips; server and web type checks, web build, Biome, and diff checks passed.
- After taking a consistent copy of the live database, tests ran on an isolated copy: 124,920 records across 1,583 sessions. Historical bodies were not scanned on the live database.
- Before and after building the derived cache and updating the overview, the row-by-row SHA of the main tables was identical; integrity checks passed and foreign-key checks reported no errors. Request bodies and the original record format were not migrated.

## Home Sorting

| Sort        | Previous approach (page prep) | New approach (warm-cache median) |   Response payload size |
| ----------- | ----------------------------: | -------------------------------: | ----------------------: |
| Recent time |                     173.01 ms |                         0.321 ms |  7,440,306 B → 38,058 B |
| Requests    |                    1015.49 ms |                         0.262 ms | 60,453,150 B → 28,179 B |
| Token       |                    1173.84 ms |                         0.214 ms | 58,901,551 B → 28,514 B |
| Model       |                      75.02 ms |                         0.163 ms |  2,827,127 B → 28,818 B |
| Cost        |                  Not measured |                         0.168 ms |                28,144 B |

The previous approach read the sort results and then fetched request summaries for all sessions on the page; the new approach reads only summary rows. The previous approach was measured once per sort, while the new approach was warmed up and then measured 15 times to take the median. The data-preparation scope differs, matching the work each interface actually performs; this is not a micro-optimization of identical SQL, nor is it an HTTP latency guarantee. New-approach timings include JSON serialization.

Building all index summaries offline in one batch took 48.98 seconds. Online, index building runs in scheduled background batches; sessions appear progressively during the initial build, and actual duration depends on write and interaction load. Afterwards, only changed sessions are recomputed.

## Overview and Details

- Full overview update: 4856.00 ms; reading the saved database snapshot: 3.73 ms.
- Live acceptance found that background aggregation blocks snapshot reads on the same storage worker thread, with one measured wait of 3174.85 ms. The final version uses a single in-memory service mirror of the latest successful database result; while a refresh was running, five consecutive reads took 12.97, 10.68, 10.92, 11.31, and 14.02 ms respectively. A new regression test covering a blocked worker thread also verifies reads from the old mirror and publication of a new snapshot.
- For the same real request containing 7,843 messages, the old JSON endpoint waited for statistics and returned everything in 4384.25 ms; the new segmented endpoint returned the full body in 1200.76 ms. At that point the latter did not yet include token statistics.
- Each detail mode was measured once with a fresh service instance, without clearing the operating-system file cache. Large bodies still require reading, decompression, transfer, and JSON parsing.
- The live build verified ascending and descending order for all five sorts, snapshot reads, latest-100 summaries and version checks, and responses where the body arrives first; detailed numbers are in the JSON file of the same name. New process PID: 681231.
- After the final restart, the first sort query took 648.58 ms and the next nine took 2.40–18.58 ms, mostly around 2–3 ms. Post-start warmup and the storage queue still affect timing, so offline warm-cache numbers do not represent per-click latency.

## Update Log

The original directory lock was held while applying code changes, and a temporary safety copy was kept; the database file SHA was identical before and after applying the code. Following acceptance, the temporary copy was verified and deleted, while the existing latest rollback database of 4,636,979,200 bytes was retained. The database was not overwritten with a test copy or an old backup.

When the old service was first stopped, an in-flight upstream request exceeded the 60-second shutdown limit, one request was marked interrupted, and the original request record was preserved. Afterwards it shut down normally while idle. The acceptance script also corrected the wrong premise that an overview snapshot must already exist before upgrade; when no snapshot exists at first, the UI shows "preparing" and generates it in the background, while an existing snapshot is shown immediately. The rollback procedure restored only code and kept data written in the meantime.
