# Storage refactor benchmark (2026-11-13)

**English** | [简体中文](../zh-CN/benchmarks/storage-refactor-2026-11-13.md)

On the same Linux x64 / Node v24.20.0 host, schema 10 (commit `96e2675`) and schema 11 are compared in separate processes with the same deterministic input. Everything is written to temporary directories; no real history database is read.

| Item                                         |          Old |          New | Change                  |
| -------------------------------------------- | -----------: | -----------: | ----------------------- |
| Database after close and checkpoint          | 93,151,232 B | 39,485,440 B | 57.6% smaller           |
| History source listing p95                   |    126.44 ms |     19.55 ms | ~6.5× faster            |
| Home global token sort pagination p95        |     39.08 ms |      5.87 ms | ~6.7× faster            |
| First cost summary (single run)              |  1,376.02 ms |    407.12 ms | ~3.4× faster            |
| Cached cost summary p95                      |      3.74 ms |      4.44 ms | +0.7 ms                 |
| Pi batch write p95                           |    110.08 ms |     97.72 ms | ~11% lower              |
| Proxy request start and completion write p95 |     68.07 ms |     17.02 ms | ~75% lower              |
| Single-source full history read p95          |      5.77 ms |     23.00 ms | decompression adds cost |
| Peak process RSS                             |     248.3 MB |     261.3 MB | ~5% higher              |

Raw results: [old](storage-2026-11-13-old-repeat.json), [new](storage-2026-11-13-new-final.json). This paired run met the goals of listings at least 3× faster and write p95 no more than 2× the old version. I/O jitter is significant; the first-round legacy Pi write p95 was 36.7 ms. A single run is not a guarantee for all machines and workloads.

## Data and measurement scope

- 48 sources with 64 active history entries each, 3,072 in total; 36 cloned sources reuse 75% of the parent source prefix; 6 old generations are also retained.
- 16 KiB of structured tool text; 192 image payloads generated from deterministic pseudorandom bytes, each 96 KiB before encoding, to avoid fake images that compress trivially to tiny files.
- 240 proxy requests whose responses include both parsed results and raw SSE, covering cases where raw streams can be shared exactly.
- The input hash must be identical: `e525fdabadcd838f9517ce48106d03dfcbb99fe72d7bbb884549d42e36163831`. The script verifies read-back raw entries, requests, responses, and raw SSE.
- Listings, home, and cached costs each sample 20 times; first cost computation runs once; full source details sample 8 times. Writes each cover 48 batches and 240 records.

This mainly measures SQLite and encoding/decoding with a warm cache, excluding HTTP, web rendering, and tokenization. RSS includes test-data generation and does not represent steady-state service memory. Footprint peaks are sampled only after some writes and are not absolute peaks. The text is synthetic, so the 57.6% size gain cannot be extrapolated directly to real multi-GB history.

Detail bodies are decompressed on demand, adding CPU cost. Server reads are batched at 32 rows / 1 MiB so live writes can interleave; a single oversized record may occupy a batch alone. The existing detail API still returns full history, and total memory used by the detail worker and final response still grows with source size; this round did not change that API contract.

## Verification record

The final code ran `node --test tests/*.test.ts`: 587 passed, 0 failed, 0 skipped, in about 65 seconds. `tsc --noEmit`, `tsc -p tsconfig.web.json --noEmit`, `biome check --error-on-warnings .`, `tsc -p tsconfig.web.json`, and `git diff --check` all passed, corresponding to the project's typecheck, lint, build, and patch checks. The test runner saved full logs in a temporary directory; after exceeding the tool's 60-second single-command limit, it ran as a background process and verified the exit code.

New regression tests cover BUSY retries beyond three attempts, no dispatch after queued expiry, immediate failure on permanent errors, structured SQLite errors, multi-session writes and Pi sync under long read transactions, reclamation after checkpoint busy, and summaries not affecting cost fallback or response ID matching. Migration tests cover schema 0–10, line-by-line source verification, insufficient disk/directory lock, anomalous companion files/symlinks, valid commits in a crash WAL and corrupt header/frame checksums, verification failure, real SIGKILL at each of the three rename windows for migration and rollback, refusal to recover from tampering, and refusal to roll back after new writes.

The synthetic benchmarks and regression checks above ran in an isolated worktree and do not depend on real history data. The real primary database has been migrated, with an actual size reduction of 42.6%; for shutdown duration, endpoint samples, and retained backups, see the [live migration results](storage-live-2026-11-13.md). The synthetic compression ratio is not a substitute.

## Large-table check for offline migration

A separate database with 10,000 synthetic requests, 300 units, and 3,000,000 references was added to validate large-table copying and full verification. With 4,096-row batches, copying took 43.46 seconds and value-by-value verification plus integrity checks took 12.56 seconds; all 3,000,000 references matched. The database is about 362 MB and contains no large Pi bodies, so this cannot be used to promise that migrating a multi-GB history completes in under a minute.

Raw results: [migration large-table check](storage-migration-2026-11-13.json). Reproduce with `node scripts/storage-migration-benchmark.ts /tmp/loom-migration-scale.json`; the output path must not already exist. The script only creates and cleans up its own temporary database.

## Reproduction

First create a separate read-only checkout at `96e2675` as the old implementation. Run the two commands in order; output files must not already exist:

```sh
node scripts/storage-refactor-benchmark.ts --storage /path/to/old-checkout/src/storage.ts --output /tmp/loom-old.json
node scripts/storage-refactor-benchmark.ts --storage src/storage.ts --output /tmp/loom-new.json
```

Use `--sources`, `--entries`, and `--records` to adjust scale. Both runs must use identical configuration and input hash. The script only creates and cleans up temporary directories it generates and does not migrate the real database.
