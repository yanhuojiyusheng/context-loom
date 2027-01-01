import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { compactSummaryForStorage } from './storage-codec.ts';
import { ContentStore, compressWholeContent, decompressContentBlob } from './storage-content.ts';
import { assertNoPendingMigration } from './storage-migration-state.ts';
import { assertCurrentStorageSchema, assertNonEmptyStorageSchema } from './storage-schema.ts';

export interface CompactPreview {
  databasePath: string;
  beforeBytes: number;
  freelistBytes: number;
  chunkedResponseObjects: number;
  chunkedResponseParts: number;
  duplicateSummaryUsageRows: number;
  redundantIndexes: string[];
}

export interface CompactResult {
  databasePath: string;
  beforeBytes: number;
  afterBytes: number;
  savedBytes: number;
  recompressedResponses: number;
  removedChunks: number;
  deduplicatedSummaries: number;
  droppedIndexes: string[];
  vacuumed: boolean;
}

export interface CompactStepOptions {
  maxResponses?: number;
  maxSummaries?: number;
  maxVacuumPages?: number;
  /** Cursor into `content_parts.object_id`; `-1` skips the response recompression phase. */
  afterResponseObjectId?: number;
  /** Cursor into `records.rowid`; `-1` skips the summary deduplication phase. */
  afterSummaryRowId?: number;
}

export interface CompactStepResult {
  done: boolean;
  droppedIndex: boolean;
  recompressedResponses: number;
  removedChunks: number;
  deduplicatedSummaries: number;
  nextResponseObjectId: number;
  nextSummaryRowId: number;
  reclaimedPages: number;
}

const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function assertCompactableStorageSchema(db: DatabaseSync, databasePath: string): void {
  assertNonEmptyStorageSchema(db, databasePath);
  assertCurrentStorageSchema(db);
}

function hasIndex(db: DatabaseSync, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = ?").get(name),
  );
}

const RESPONSE_ONLY_CHUNKED_CTE = `
  WITH chunked_ids AS (
    SELECT DISTINCT object_id AS id FROM content_parts
  ),
  response_only AS (
    SELECT o.id, o.hash, o.raw_size
    FROM chunked_ids cp
    JOIN content_objects o ON o.id = cp.id
    WHERE o.body IS NULL
      AND (
        EXISTS (SELECT 1 FROM records r WHERE r.response = o.id)
        OR EXISTS (SELECT 1 FROM records r WHERE r.raw_response = o.id)
      )
      AND NOT EXISTS (SELECT 1 FROM units u WHERE u.content = o.id)
      AND NOT EXISTS (SELECT 1 FROM request_snapshots s WHERE s.body = o.id)
      AND NOT EXISTS (SELECT 1 FROM pi_entry_bodies p WHERE p.body = o.id)
      AND NOT EXISTS (SELECT 1 FROM pi_payloads pp WHERE pp.body = o.id)
  )
`;

/**
 * Inspect how much lossless compaction work is available without mutating the database.
 */
export function previewCompactStorage(databasePath: string): CompactPreview {
  assertNoPendingMigration(databasePath);
  const beforeBytes = fileSize(databasePath);
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    assertCompactableStorageSchema(db, databasePath);
    const pageSize = Number(
      (db.prepare('PRAGMA page_size').get() as { page_size?: unknown } | undefined)?.page_size ?? 0,
    );
    const freelistCount = Number(
      (db.prepare('PRAGMA freelist_count').get() as { freelist_count?: unknown } | undefined)
        ?.freelist_count ?? 0,
    );
    const respCounts = db
      .prepare(
        `${RESPONSE_ONLY_CHUNKED_CTE}
         SELECT
           (SELECT COUNT(*) FROM response_only) AS objs,
           (SELECT COUNT(*) FROM content_parts p JOIN response_only ro ON ro.id = p.object_id) AS parts`,
      )
      .get() as { objs?: unknown; parts?: unknown } | undefined;
    const dupSummary = db
      .prepare(
        `SELECT COUNT(*) AS n FROM records
          WHERE response_usage IS NOT NULL AND summary LIKE '%"usage"%'`,
      )
      .get() as { n?: unknown } | undefined;
    const redundantIndexes = hasIndex(db, 'records_session') ? ['records_session'] : [];
    return {
      databasePath,
      beforeBytes,
      freelistBytes: pageSize * freelistCount,
      chunkedResponseObjects: Number(respCounts?.objs ?? 0),
      chunkedResponseParts: Number(respCounts?.parts ?? 0),
      duplicateSummaryUsageRows: Number(dupSummary?.n ?? 0),
      redundantIndexes,
    };
  } finally {
    db.close();
  }
}

/**
 * Losslessly compact a Context Loom SQLite database offline:
 * 1. Recompress chunked response-only content objects into single whole-object zstd blobs,
 *    verifying SHA-256 and round-trip byte equality on every object before replacing chunks.
 * 2. Strip duplicate `usage` copies from `records.summary` when `records.response_usage`
 *    already stores the exact same JSON.
 * 3. Drop the redundant `records_session` index (covered by `records_session_order`).
 * 4. Collect orphaned content rows and run `VACUUM` to return freed pages to the OS.
 */
export function compactStorage(
  databasePath: string,
  options: {
    onProgress?: (message: string) => void;
    vacuum?: boolean;
  } = {},
): CompactResult {
  assertNoPendingMigration(databasePath);
  const check = new DatabaseSync(databasePath, { readOnly: true });
  try {
    assertCompactableStorageSchema(check, databasePath);
  } finally {
    check.close();
  }
  const beforeBytes = fileSize(databasePath);
  const db = new DatabaseSync(databasePath);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');

    // Phase 1: Recompress response-only chunked content objects into whole-object zstd blobs.
    const candidates = db
      .prepare(
        `${RESPONSE_ONLY_CHUNKED_CTE} SELECT id, hash, raw_size FROM response_only ORDER BY id`,
      )
      .all() as Array<{ id: number; hash: string; raw_size: number }>;

    const readParts = db.prepare(
      `SELECT p.position, p.chunk_id, c.hash, c.raw_size, c.body
         FROM content_parts p
         JOIN content_chunks c ON c.id = p.chunk_id
        WHERE p.object_id = ?
        ORDER BY p.position`,
    );
    const updateObjectBody = db.prepare('UPDATE content_objects SET body = ? WHERE id = ?');
    const deleteObjectParts = db.prepare('DELETE FROM content_parts WHERE object_id = ?');
    const removeUnusedChunk = db.prepare(
      'DELETE FROM content_chunks WHERE id = ? AND NOT EXISTS (SELECT 1 FROM content_parts WHERE chunk_id = content_chunks.id)',
    );

    let recompressedResponses = 0;
    let removedChunks = 0;
    const responseBatchSize = 250;
    for (let offset = 0; offset < candidates.length; offset += responseBatchSize) {
      const batch = candidates.slice(offset, offset + responseBatchSize);
      db.exec('BEGIN IMMEDIATE');
      try {
        const touchedChunks = new Set<number>();
        for (const item of batch) {
          const objectId = Number(item.id);
          const expectedHash = String(item.hash);
          const expectedSize = Number(item.raw_size);
          const parts = readParts.all(objectId) as Array<{
            position: number;
            chunk_id: number;
            hash: string;
            raw_size: number;
            body: Uint8Array;
          }>;
          const buffers: Buffer[] = [];
          for (const [position, part] of parts.entries()) {
            if (Number(part.position) !== position || !(part.body instanceof Uint8Array)) {
              throw new Error(`Missing or corrupt content part ${objectId}/${position}`);
            }
            const chunk = decompressContentBlob(part.body);
            if (chunk.length !== Number(part.raw_size) || digest(chunk) !== String(part.hash)) {
              throw new Error(`Corrupt content chunk ${objectId}/${position}`);
            }
            buffers.push(chunk);
            touchedChunks.add(Number(part.chunk_id));
          }
          const raw = Buffer.concat(buffers);
          if (raw.length !== expectedSize || digest(raw) !== expectedHash) {
            throw new Error(`Corrupt content object ${objectId}: size or hash mismatch`);
          }
          const compressed = compressWholeContent(raw);
          const verified = decompressContentBlob(compressed);
          if (!verified.equals(raw)) {
            throw new Error(`Compression verification failed for content object ${objectId}`);
          }
          updateObjectBody.run(compressed, objectId);
          deleteObjectParts.run(objectId);
          recompressedResponses++;
        }
        for (const chunkId of touchedChunks) {
          removedChunks += Number(removeUnusedChunk.run(chunkId).changes ?? 0);
        }
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
      if (recompressedResponses % 2000 === 0 || recompressedResponses === candidates.length) {
        options.onProgress?.(
          `recompressed responses: ${recompressedResponses}/${candidates.length} (${removedChunks} chunks removed)`,
        );
      }
    }

    // Phase 2: Strip duplicate `usage` from `records.summary` where `response_usage` matches.
    let deduplicatedSummaries = 0;
    const selectSummaries = db.prepare(
      `SELECT rowid, summary, response_usage FROM records
        WHERE rowid > ? AND response_usage IS NOT NULL AND summary LIKE '%"usage"%'
        ORDER BY rowid LIMIT 2000`,
    );
    const updateSummary = db.prepare('UPDATE records SET summary = ? WHERE rowid = ?');
    let lastRowId = 0;
    for (;;) {
      const rows = selectSummaries.all(lastRowId) as Array<{
        rowid: number;
        summary: string;
        response_usage: string;
      }>;
      if (!rows.length) break;
      lastRowId = Number(rows[rows.length - 1]?.rowid ?? lastRowId);
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of rows) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(row.summary);
          } catch {
            continue;
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
          const next = compactSummaryForStorage(
            parsed as Record<string, unknown>,
            row.response_usage,
          );
          if (next.length < row.summary.length) {
            updateSummary.run(next, row.rowid);
            deduplicatedSummaries++;
          }
        }
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
      if (deduplicatedSummaries > 0 && deduplicatedSummaries % 20_000 === 0) {
        options.onProgress?.(`deduplicated record summaries: ${deduplicatedSummaries}`);
      }
    }
    if (deduplicatedSummaries > 0) {
      options.onProgress?.(`deduplicated record summaries: ${deduplicatedSummaries}`);
    }

    // Phase 3: Drop redundant prefix index `records_session`.
    const droppedIndexes: string[] = [];
    if (hasIndex(db, 'records_session')) {
      db.exec('DROP INDEX IF EXISTS records_session');
      droppedIndexes.push('records_session');
      options.onProgress?.('dropped redundant index: records_session');
    }

    // Phase 4: Collect orphans and optionally VACUUM to reclaim OS disk space.
    db.exec('BEGIN IMMEDIATE');
    try {
      new ContentStore(db).collect();
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }

    const vacuum = options.vacuum !== false;
    if (vacuum) {
      // Switch legacy databases to incremental auto-vacuum during VACUUM so future
      // online compaction and prunes can return freed pages to the OS without offline VACUUM.
      db.exec('PRAGMA auto_vacuum = INCREMENTAL');
      options.onProgress?.('running VACUUM to reclaim disk space...');
      db.exec('VACUUM');
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // Ignore checkpoint error when not in WAL mode.
      }
    }

    const afterBytes = fileSize(databasePath);
    return {
      databasePath,
      beforeBytes,
      afterBytes,
      savedBytes: Math.max(0, beforeBytes - afterBytes),
      recompressedResponses,
      removedChunks,
      deduplicatedSummaries,
      droppedIndexes,
      vacuumed: vacuum,
    };
  } finally {
    db.close();
  }
}

/**
 * Execute one tiny, non-blocking, crash-safe online compaction slice against an already-open
 * SQLite connection. Safe to run in the background while serving live requests:
 * - Drops redundant `records_session` index once;
 * - Recompresses up to `maxResponses` legacy chunked responses into whole-object zstd blobs
 *   with SHA-256 + round-trip verification;
 * - Deduplicates up to `maxSummaries` `records.summary.usage` entries using a monotonic rowid cursor;
 * - Runs bounded `PRAGMA incremental_vacuum` when `auto_vacuum = INCREMENTAL` (2).
 */
export function compactStorageStep(
  db: DatabaseSync,
  options: CompactStepOptions = {},
): CompactStepResult {
  const maxResponses = Math.max(1, Math.trunc(options.maxResponses ?? 16));
  const maxSummaries = Math.max(1, Math.trunc(options.maxSummaries ?? 200));
  const maxVacuumPages = Math.max(1, Math.trunc(options.maxVacuumPages ?? 128));
  const rawAfterResponseObjectId = Math.trunc(options.afterResponseObjectId ?? 0);
  const afterResponseObjectId = rawAfterResponseObjectId < 0 ? -1 : rawAfterResponseObjectId;
  const rawAfterSummaryRowId = Math.trunc(options.afterSummaryRowId ?? 0);
  const afterSummaryRowId = rawAfterSummaryRowId < 0 ? -1 : rawAfterSummaryRowId;

  // Step 1: Drop redundant prefix index once.
  if (hasIndex(db, 'records_session')) {
    db.exec('DROP INDEX IF EXISTS records_session');
    return {
      done: false,
      droppedIndex: true,
      recompressedResponses: 0,
      removedChunks: 0,
      deduplicatedSummaries: 0,
      nextResponseObjectId: afterResponseObjectId,
      nextSummaryRowId: afterSummaryRowId,
      reclaimedPages: 0,
    };
  }

  // Step 2: Recompress a strictly bounded cursor window over the `content_parts` covering index.
  // Never scans `content_objects` end-to-end (which can hold millions of multi-GB inline blobs).
  let nextResponseObjectId = afterResponseObjectId;
  if (afterResponseObjectId >= 0) {
    const scanWindow = Math.max(maxResponses * 16, 128);
    const partObjectRows = db
      .prepare(
        `SELECT DISTINCT object_id AS id
           FROM content_parts
          WHERE object_id > ?
          ORDER BY object_id
          LIMIT ?`,
      )
      .all(afterResponseObjectId, scanWindow) as Array<{ id: number }>;

    if (partObjectRows.length === 0) {
      nextResponseObjectId = -1;
    } else {
      const checkResponseOnly = db.prepare(
        `SELECT o.id, o.hash, o.raw_size
           FROM content_objects o
          WHERE o.id = ?
            AND o.body IS NULL
            AND (
              EXISTS (SELECT 1 FROM records r WHERE r.response = o.id)
              OR EXISTS (SELECT 1 FROM records r WHERE r.raw_response = o.id)
            )
            AND NOT EXISTS (SELECT 1 FROM units u WHERE u.content = o.id)
            AND NOT EXISTS (SELECT 1 FROM request_snapshots s WHERE s.body = o.id)
            AND NOT EXISTS (SELECT 1 FROM pi_entry_bodies p WHERE p.body = o.id)
            AND NOT EXISTS (SELECT 1 FROM pi_payloads pp WHERE pp.body = o.id)`,
      );
      const responseCandidates: Array<{ id: number; hash: string; raw_size: number }> = [];
      let lastScannedObjectId = afterResponseObjectId;
      let stoppedAtBatchCap = false;
      for (const row of partObjectRows) {
        const objectId = Number(row.id);
        lastScannedObjectId = objectId;
        const candidate = checkResponseOnly.get(objectId) as
          | { id: number; hash: string; raw_size: number }
          | undefined;
        if (candidate) {
          responseCandidates.push(candidate);
          if (responseCandidates.length >= maxResponses) {
            stoppedAtBatchCap = true;
            break;
          }
        }
      }
      nextResponseObjectId =
        !stoppedAtBatchCap && partObjectRows.length < scanWindow ? -1 : lastScannedObjectId;

      if (responseCandidates.length > 0) {
        const readParts = db.prepare(
          `SELECT p.position, p.chunk_id, c.hash, c.raw_size, c.body
             FROM content_parts p
             JOIN content_chunks c ON c.id = p.chunk_id
            WHERE p.object_id = ?
            ORDER BY p.position`,
        );
        const updateObjectBody = db.prepare('UPDATE content_objects SET body = ? WHERE id = ?');
        const deleteObjectParts = db.prepare('DELETE FROM content_parts WHERE object_id = ?');
        const removeUnusedChunk = db.prepare(
          'DELETE FROM content_chunks WHERE id = ? AND NOT EXISTS (SELECT 1 FROM content_parts WHERE chunk_id = content_chunks.id)',
        );
        let recompressedResponses = 0;
        let removedChunks = 0;
        db.exec('BEGIN IMMEDIATE');
        try {
          const touchedChunks = new Set<number>();
          for (const item of responseCandidates) {
            const objectId = Number(item.id);
            const expectedHash = String(item.hash);
            const expectedSize = Number(item.raw_size);
            const parts = readParts.all(objectId) as Array<{
              position: number;
              chunk_id: number;
              hash: string;
              raw_size: number;
              body: Uint8Array;
            }>;
            const buffers: Buffer[] = [];
            for (const [position, part] of parts.entries()) {
              if (Number(part.position) !== position || !(part.body instanceof Uint8Array)) {
                throw new Error(`Missing or corrupt content part ${objectId}/${position}`);
              }
              const chunk = decompressContentBlob(part.body);
              if (chunk.length !== Number(part.raw_size) || digest(chunk) !== String(part.hash)) {
                throw new Error(`Corrupt content chunk ${objectId}/${position}`);
              }
              buffers.push(chunk);
              touchedChunks.add(Number(part.chunk_id));
            }
            const raw = Buffer.concat(buffers);
            if (raw.length !== expectedSize || digest(raw) !== expectedHash) {
              throw new Error(`Corrupt content object ${objectId}: size or hash mismatch`);
            }
            const compressed = compressWholeContent(raw);
            if (!decompressContentBlob(compressed).equals(raw)) {
              throw new Error(`Compression verification failed for content object ${objectId}`);
            }
            updateObjectBody.run(compressed, objectId);
            deleteObjectParts.run(objectId);
            recompressedResponses++;
          }
          for (const chunkId of touchedChunks) {
            removedChunks += Number(removeUnusedChunk.run(chunkId).changes ?? 0);
          }
          db.exec('COMMIT');
        } catch (error) {
          if (db.isTransaction) db.exec('ROLLBACK');
          throw error;
        }
        return {
          done: false,
          droppedIndex: false,
          recompressedResponses,
          removedChunks,
          deduplicatedSummaries: 0,
          nextResponseObjectId,
          nextSummaryRowId: afterSummaryRowId,
          reclaimedPages: 0,
        };
      }

      // Yield between non-matching `content_parts` windows so live writes never wait behind a full scan.
      if (nextResponseObjectId >= 0) {
        return {
          done: false,
          droppedIndex: false,
          recompressedResponses: 0,
          removedChunks: 0,
          deduplicatedSummaries: 0,
          nextResponseObjectId,
          nextSummaryRowId: afterSummaryRowId,
          reclaimedPages: 0,
        };
      }
    }
  }

  // Step 3: Deduplicate a strictly bounded rowid window of `records` (never scans all records in one slice).
  let nextSummaryRowId = afterSummaryRowId;
  if (afterSummaryRowId >= 0) {
    const summaryRows = db
      .prepare(
        `SELECT rowid, summary, response_usage FROM records
          WHERE rowid > ?
          ORDER BY rowid LIMIT ?`,
      )
      .all(afterSummaryRowId, maxSummaries) as Array<{
      rowid: number;
      summary: string;
      response_usage: string | null;
    }>;

    if (summaryRows.length === 0) {
      nextSummaryRowId = -1;
    } else {
      const lastRowId = Number(summaryRows[summaryRows.length - 1]?.rowid ?? afterSummaryRowId);
      nextSummaryRowId = summaryRows.length < maxSummaries ? -1 : lastRowId;
      const pendingUpdates: Array<{ rowid: number; next: string }> = [];
      for (const row of summaryRows) {
        if (typeof row.response_usage !== 'string' || !row.summary.includes('"usage"')) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.summary);
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const next = compactSummaryForStorage(
          parsed as Record<string, unknown>,
          row.response_usage,
        );
        if (next.length < row.summary.length) {
          pendingUpdates.push({ rowid: row.rowid, next });
        }
      }

      if (pendingUpdates.length > 0) {
        const updateSummary = db.prepare('UPDATE records SET summary = ? WHERE rowid = ?');
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const item of pendingUpdates) {
            updateSummary.run(item.next, item.rowid);
          }
          db.exec('COMMIT');
        } catch (error) {
          if (db.isTransaction) db.exec('ROLLBACK');
          throw error;
        }
      }

      if (pendingUpdates.length > 0 || nextSummaryRowId >= 0) {
        return {
          done: false,
          droppedIndex: false,
          recompressedResponses: 0,
          removedChunks: 0,
          deduplicatedSummaries: pendingUpdates.length,
          nextResponseObjectId,
          nextSummaryRowId,
          reclaimedPages: 0,
        };
      }
    }
  }

  // Step 4: Online incremental_vacuum when enabled (bounded page count).
  // Unbounded orphan collection across `content_objects` is intentionally left to offline
  // `loom compact` because scanning millions of inline blob rows blocks the live writer thread;
  // online deletes/prunes already release touched objects incrementally.
  const autoVacuum = Number(
    (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: unknown } | undefined)
      ?.auto_vacuum ?? 0,
  );
  if (autoVacuum === 2) {
    const beforeFree = Number(
      (db.prepare('PRAGMA freelist_count').get() as { freelist_count?: unknown } | undefined)
        ?.freelist_count ?? 0,
    );
    if (beforeFree > 0) {
      db.exec(`PRAGMA incremental_vacuum(${maxVacuumPages})`);
      const afterFree = Number(
        (db.prepare('PRAGMA freelist_count').get() as { freelist_count?: unknown } | undefined)
          ?.freelist_count ?? 0,
      );
      const reclaimedPages = Math.max(0, beforeFree - afterFree);
      return {
        done: afterFree === 0 || reclaimedPages === 0,
        droppedIndex: false,
        recompressedResponses: 0,
        removedChunks: 0,
        deduplicatedSummaries: 0,
        nextResponseObjectId,
        nextSummaryRowId,
        reclaimedPages,
      };
    }
  }

  return {
    done: true,
    droppedIndex: false,
    recompressedResponses: 0,
    removedChunks: 0,
    deduplicatedSummaries: 0,
    nextResponseObjectId,
    nextSummaryRowId,
    reclaimedPages: 0,
  };
}
