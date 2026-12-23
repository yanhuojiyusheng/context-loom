# Pi Current Unified Request Rendering and History Format Acceptance (2026-11-14)

**English** | [简体中文](../zh-CN/benchmarks/pi-current-rendering-live-2026-11-14.md)

[Benchmark data (JSON)](pi-current-rendering-live-2026-11-14.json)

Deployed. The request view and Pi Current share `renderContext` in `web/app.ts`, and Pi data enters the same rendering pipeline after conversion to unified messages and tools. No Git commit or push was created.

## Display Behavior

- Removed the full native context JSON at the bottom of Pi Current.
- System message content and section patches are replayed only once; merged system records no longer enter the first turn. Verification against real files showed 7 system records merged into 1 effective instruction group, with the first user message at index 1 of the unified messages array.
- Requests and Pi Current use the same implementation for instruction grouping, user turns, message chunking, tool display, folding, and token share. A real page regression test compares grouping results from both sources and requires them to match.
- Tokens use the existing background tokenizer worker. Pi Current has no actual request usage, so counts and shares are estimates; when an unknown image makes the total incomplete, shares are not shown for now. Only the latest estimate result is cached, up to 64 MiB, and the current request body is not stored separately.
- Pi Current still reads Pi session files directly in read-only mode, requires neither Pi to be online nor a reconnect, does not write to the Loom database, and keeps the 512 MiB limit in effect.

## Unified History Format

All 101,949 assistant response boundaries in the offline consistent copy were converted to regular request format, and standalone Pi bodies dropped from 236,898 to 0. The existing 17,201 captured requests and their associated bodies, snapshots, refs, costs, and caches had identical per-item SHA-256; integrity and foreign-key checks passed. Reconstructed calls are explicitly labeled as such and do not masquerade as actual network requests.

The converted copy grew from 2,819,416,064 to 3,161,010,176 bytes: per-request snapshots and indexes add metadata, so the unified format cannot be equated with an inevitable disk-space reduction. One metadata observation after converting existing data in the live system showed 17,437 actually captured records and 106,961 reconstructed records, with both `pi_entries` and `pi_entry_bodies` at 0; counts continue to change as new requests arrive.

## Verification and Deployment

All 650 tests passed (about 95.8 seconds), and server and browser type checks, build, Biome, and diff checks passed. Coverage included real HTTP file reads and runtime interfaces, system patch overrides, unified format conversion, shared rendering, the token path, caching, cancellation, and page-switch races.

This round's code deployment took about 36.4 seconds, and 12 changed files were checked. While the lock was held, the database file was 3,320,381,440 bytes both before and after the code update, with an identical SHA-256; the temporary safety copy was verified and then deleted, and the existing 4,636,979,200-byte rollback backup was retained. The live real-file interface returned the unified format, a single system instruction group, and token estimates, omitting bodies for unchanged snapshots. The service ran in WAL + FULL mode with 0 failures, timeouts, missing records, and queue rejections.
