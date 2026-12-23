# Request-First and Pi Current Context: Deployment Acceptance

**English** | [简体中文](../zh-CN/benchmarks/request-first-pi-current-live-2026-11-14.md)

Date: 2026-11-14. The implementation has been deployed to the local service, keeps schema 12, and adds no new dependencies. Data and file sizes are snapshots from that time; after the service recovers, it continues recording requests and rebuilding derived caches.

## Completed Behavior

- Kept only the latest rollback backup of the original database; two older backups were deleted, freeing **14,314,528,768 bytes (13.33 GiB)**.
- When a session already has persisted requests, save requests and responses without saving its Pi history bodies again; sessions without requests continue to save Pi history. Identity, checksum, generation, and name metadata are retained, and Pi's own session files remain read-only.
- After all requests are deleted, history can be re-imported from Pi's original files as long as they remain readable; neither unchanged files nor a service restart will skip recovery.
- The third tab on the right is **Pi Current**. Its data comes from the running Pi's current branch projection, system prompt, active tools, model, and thinking level, and supports refresh, folding, and native JSON. Viewing does not initiate a model call; before actual sending, other extensions may still modify the context or provider request body.
- Current snapshots are transferred only on demand for viewing and kept in bounded memory; disconnected, outdated, multi-instance conflict, and stale states are all clearly displayed.

A running Pi needs one `/reload` or a restarted session to load the new extension, then a page refresh. Refreshing only the browser cannot update the Pi process. After deployment, the API and tab were verified available; an old Pi that has not yet loaded the new extension shows as not connected.

## Actual Maintenance and Retention Verification

After stopping the service under the directory lock and draining the write queue, removed **45,764** Pi entries that duplicated saved requests, then ran VACUUM offline:

| Item                                     |              Result |
| ---------------------------------------- | ------------------: |
| Main database before cleanup             | 3,096,186,880 bytes |
| Main database after cleanup              | 2,790,854,656 bytes |
| Requests retained during maintenance     |              16,624 |
| Request-free / cleaned-source Pi entries |             236,859 |
| Retained Pi source metadata              |               1,571 |

Full fingerprints were computed and compared before cleanup, after cleanup, and after VACUUM for requests, unit bodies, snapshots, refs, request costs, caches, source metadata, hidden status, Pi generations and bodies that must be kept, and the content objects and content blocks they depend on. All retained bytes were identical; SQLite integrity and foreign-key checks passed. The temporary safety copy was deleted after successful live verification, and the sole retained runtime rollback backup kept its original inode and size.

At sampling time, the data directory was about **8.22 GiB**, comprising about **2.60 GiB** main database, **4.32 GiB** sole rollback database, and about **1.30 GiB** of legacy raw request cache. Total directory size is also affected by normal request growth, natural cache rotation, and WAL, so the whole directory change cannot be attributed to body cleanup. The legacy request cache was not bulk-deleted.

## Verification

- **All 623 tests passed**; server and web type checks, build, Biome, and diff checks passed.
- Using the real Pi CLI with an isolated local mock model, verified that current native messages, the system prompt, and active tools are readable, and that model credentials do not enter snapshots. The test does not access paid models or real credentials.
- An isolated small database verified the offline deployment success path and byte-identical restoration of the original database when a simulated failure occurred after cleanup.
- 20 deployed files matched the verification workspace; the three page tabs' order, compiled artifacts, and current-context API were verified.
- After recovery, the service ran in WAL + FULL mode, with 0 write failures, timeouts, queue rejections, and missing counts at verification time.

For implementation and usage, see [Pi Current](../pi-current.md); for machine-readable samples, see [Acceptance Data](request-first-pi-current-live-2026-11-14.json). No Git commit or push was made in this round.
