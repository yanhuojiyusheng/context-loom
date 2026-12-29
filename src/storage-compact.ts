import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { compactSummaryForStorage } from './storage-codec.ts';
import { ContentStore, compressWholeContent, decompressContentBlob } from './storage-content.ts';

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

const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function hasIndex(db: DatabaseSync, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = ?").get(name),
  );
}

const RESPONSE_ONLY_CHUNKED_CTE = `
  WITH response_only AS (
    SELECT o.id, o.hash, o.raw_size
    FROM content_objects o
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
  const beforeBytes = fileSize(databasePath);
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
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
