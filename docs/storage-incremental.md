# Incremental context storage (schema 12)

**English** | [简体中文](zh-CN/storage-incremental.md)

Every request in a long session can be restored in full, without storing the same messages, long text segments, and snapshot manifests again and again. Storage optimization does not change what is actually sent to the model, nor does it modify pi's local session files.

## Storage layout

| Data                               | Storage method                                                                                              |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Original, forwarded request        | Each references a request snapshot; identical snapshots are reused within the same session                  |
| Request snapshot                   | Complete ordered manifest, or prefix/delete/insert patch on a base snapshot in the same scope               |
| Messages, tool definitions         | Unit identifiers remain session-scoped; bodies reference global content objects                             |
| Pi history, responses, raw streams | Reference the same content object store; Pi lists and costs still read the existing lightweight projections |
| Raw pi request cache               | New cache entries reference content objects through the storage worker, preserving raw JSON text            |

Snapshot patches are at most 16 levels deep. When a patch is not small enough or the base version already reaches the depth limit, a new complete manifest is stored. Original and forwarded requests are stored alternately, so the two most recent snapshots in the same scope are compared to choose the smaller patch. Field order, unknown parameters, message reordering, and truncation are all included in complete manifests and patches.

Bodies shorter than 8 KiB are deflated individually. Large bodies are split into content-defined chunks using a gear hash with boundary mask 8191; each chunk is at least 2 KiB and at most 32 KiB, and the actual average size depends on the content. Chunks are reused by the SHA-256 of their uncompressed bytes, each is compressed independently, and reading requires no replay of a body version chain. UTF-8 characters may span chunks: bytes are concatenated before decoding; reads verify the original length and hash of every chunk and of the whole object. JSON is never canonicalized; whitespace, NULs, and Unicode in existing original text are preserved.

The same image can reuse identical content chunks even when wrapped by different messages or Pi history. Small, independent content carries fixed object and index overhead, so not every kind of data is guaranteed to shrink; validate by the overall result over long sessions, repeated segments, and raw request caches.

## Deletion and failures

A complete snapshot holds all units in its manifest; a differential snapshot holds only the units added relative to its base version and keeps base content alive through the parent snapshot. Deleting a base request does not delete snapshots still referenced by descendants prematurely. After deleting a request, leaf snapshots referenced by neither records nor child snapshots are reclaimed first, then affected units are checked, and finally unreferenced body objects and chunks are cleaned up. Old orphaned units that did not participate in this deletion are not deleted opportunistically.

Bodies, snapshots, refs, and requests commit in the same SQLite transaction. SQL statements can be reused; within a single detail read, original text is staged so original/forwarded versions are not decompressed twice, though they are parsed into independent objects. Decompressed content and row IDs are not cached across calls, so stale content cannot be read through ID reuse after a rollback. Missing parent versions, cross-scope parent chains, missing chunks, and length or hash mismatches raise explicit errors.

WAL + FULL, the single write worker, the existing bounded write queue, and streaming forwarding behavior are all retained. New raw request cache writes also have a 30-second dispatch budget, and total pending raw text is limited to 128 MiB.

## Raw request cache

The production service writes new cache entries to the database instead of producing a complete `.json` file for every capture. Reading legacy `pi-payloads/<key>.json` files remains supported; database and legacy files are merged to compute the 200 most recent unique keys, and cleanup is triggered every 20 writes, so the count may temporarily exceed the limit between cleanups. Legacy cache entries are not deleted all at once on upgrade and rotate according to the existing retention rules. Database cleanup also checks each entry's time version when the manifest was read and deletes only entries that have not been refreshed; repeat captures in the same millisecond also advance the version, preventing background tasks from mistakenly deleting a just-recaptured request.

The raw request cache remains recent comparison data, not long-term history. Its key, claim heuristic, two-minute claim validity window, and 8 most recent unclaimed entries per session remain unchanged.

## Request-first and live context

Once a session has a request on disk, Pi history keeps only source and verification metadata, and duplicate bodies are cleaned up in batches by the synchronizer; Pi history is still kept when no request exists. After clearing requests, the next sync can re-import from original Pi files that still exist. Shared content counts by actual references: cleaning Pi history does not delete objects and chunks still used by requests.

"Pi Current" prefers reading Pi's JSONL file from the configured session directory, so even if Pi has exited or history has not been imported yet, you can view the context corresponding to the last complete record in the file. Only when no usable session file can be found does it query the runtime snapshot provided by the optional extension. If reading or parsing the selected file fails, the page reports that error. Viewing is read-only, and both file views and runtime snapshots are cached in memory only. [Pi Current notes](pi-current.md)

## Request comparison API

```http
GET /api/requests/diff?before=<requestUUID>&after=<requestUUID>&version=original
```

`version` can be `original` (default) or `forwarded`. Two different requests must belong to the same non-empty session; anonymous requests can only be compared with themselves.

Returns `equal`, `fieldOrderChanged`, field order, and `fields`. Message and tool fields return changes in the ref sequence: `beforeIndex`, `afterIndex`, `removed`, `added`, where identifiers are body hashes; other parameters return before/after values and presence. The outer level also carries the compared request IDs and version.

Sequence comparison uses hash anchors and a longest increasing subsequence, O(n log n); it constructs no n×m matrix and does not decompress message bodies. Moving a message may appear as a deletion and an insertion, and the result does not promise a minimum edit count. If a field value itself is very large, manifest reads and the response body may still be large. This API provides structural differences; no line-by-line text diff page was added this round.

Parameter errors or cross-session comparison return 400; a missing request returns 404. The full detail API still restores complete requests, at a cost proportional to history length.

## Migration and validation

Schemas 0–11 are upgraded through [explicit offline migration](storage-migration.md). Migration compares complete request manifests, responses, raw streams, Pi bodies, projections, and effective cost snapshots item by item, and verifies logical references and snapshot scopes. `copied.refs` is the actual number of ref rows in the new database, and `compared.refs` is the number of logical refs verified in the old database; the two may differ, so incremental ref correctness cannot be judged by table row counts matching. The original database and older backups are retained per existing rules.

Benchmark scripts:

```sh
node scripts/storage-incremental-benchmark.ts --storage /path/to/schema11/src/storage.ts --requests 1000 --output /tmp/old.json
node scripts/storage-incremental-benchmark.ts --storage /path/to/schema12/src/storage.ts --requests 1000 --output /tmp/new.json
```

They use separate processes and temporary databases, verify identical input hashes, and check restoration of original/forwarded requests, responses, raw streams, Pi bodies, and the raw cache. They record database and cache bytes, ref counts, write/random-read/compare timings, and process peak memory. The old-version comparison baseline only reads two complete requests and determines whether they differ, without line-by-line text diff; that delta must not be interpreted as end-to-end page speedup. The raw cache benchmark adapter calls storage methods directly and excludes HTTP or worker scheduling.

[Benchmark and real-copy validation](benchmarks/storage-incremental-2026-11-13.md) records old/new data on identical input, 609 tests, and full verification of a current schema 11 copy. The real copy dropped from 4,636,979,200 B to 2,983,677,952 B, and data and logical refs all passed verification; the user then confirmed a maintenance window, and the [live switch](benchmarks/storage-incremental-live-2026-11-13.md) was completed from the latest main database, without overwriting newly added production data with the validation copy.
