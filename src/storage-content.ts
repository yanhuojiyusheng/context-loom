import { createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  deflateSync,
  inflateSync,
  constants as zlibConstants,
  zstdCompressSync,
  zstdDecompressSync,
} from 'node:zlib';

const inlineLimit = 8 * 1024;
const minChunk = 2 * 1024;
const maxChunk = 32 * 1024;
const boundaryBits = 13;
const boundaryMask = (1 << boundaryBits) - 1;
const ZSTD_WHOLE_LEVEL = 6;

export function isZstdBlob(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x28 &&
    bytes[1] === 0xb5 &&
    bytes[2] === 0x2f &&
    bytes[3] === 0xfd
  );
}

export function decompressContentBlob(bytes: Uint8Array): Buffer {
  return isZstdBlob(bytes) ? zstdDecompressSync(bytes) : inflateSync(bytes);
}

/**
 * Compress a whole (non-chunked) content object. Small (<8 KiB) blobs stay deflate-compressed
 * because zstd's frame header is slightly larger on tiny payloads; >=8 KiB objects use zstd
 * level 6, which compresses SSE response streams ~43% smaller than chunked deflate.
 */
export function compressWholeContent(bytes: Buffer): Buffer {
  if (bytes.length < inlineLimit) return deflateSync(bytes);
  return zstdCompressSync(bytes, {
    params: { [zlibConstants.ZSTD_c_compressionLevel]: ZSTD_WHOLE_LEVEL },
  });
}

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
// A deterministic gear hash forgets a changed prefix as it advances into unchanged bytes.
const gear = Uint32Array.from({ length: 256 }, (_, i) => {
  let n = (i + 1) * 0x9e3779b1;
  n = Math.imul(n ^ (n >>> 16), 0x85ebca6b);
  return (n ^ (n >>> 13)) >>> 0;
});

function* chunks(bytes: Buffer): Generator<Buffer> {
  const length = bytes.length;
  let start = 0;
  while (length - start >= minChunk) {
    const minimumEnd = start + minChunk;
    const limit = Math.min(start + maxChunk, length);
    let hash = 0;
    // Earlier bytes have shifted out of the low bits. Both scans stay inside the buffer,
    // and every byte indexes the 256-entry gear table.
    let end = minimumEnd - boundaryBits;
    for (; end < minimumEnd; end++) hash = (hash << 1) + (gear[bytes[end] as number] as number);
    while (end < limit && (hash & boundaryMask) !== 0) {
      hash = (hash << 1) + (gear[bytes[end] as number] as number);
      end++;
    }
    yield bytes.subarray(start, end);
    start = end;
  }
  if (start < length) yield bytes.subarray(start);
}

const unreferencedObject = (alias: string) =>
  `NOT EXISTS(SELECT 1 FROM units WHERE content=${alias}.id)
    AND NOT EXISTS(SELECT 1 FROM pi_entry_bodies WHERE body=${alias}.id)
    AND NOT EXISTS(SELECT 1 FROM records WHERE response=${alias}.id)
    AND NOT EXISTS(SELECT 1 FROM records WHERE raw_response=${alias}.id)
    AND NOT EXISTS(SELECT 1 FROM request_snapshots WHERE body=${alias}.id)
    AND NOT EXISTS(SELECT 1 FROM pi_payloads WHERE body=${alias}.id)`;

/** Immutable, lossless UTF-8 objects. Mutations belong to the caller's SQLite transaction. */
export class ContentStore {
  private readonly objectByHash: StatementSync;
  private readonly objectById: StatementSync;
  private readonly hashById: StatementSync;
  private readonly insertObject: StatementSync;
  private readonly chunkByHash: StatementSync;
  private readonly insertChunk: StatementSync;
  private readonly insertPart: StatementSync;
  private readonly parts: StatementSync;
  private readonly removeObject: StatementSync;
  private readonly partChunks: StatementSync;
  private readonly removeChunk: StatementSync;
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.objectByHash = db.prepare('SELECT id, raw_size FROM content_objects WHERE hash=?');
    this.objectById = db.prepare('SELECT hash, raw_size, body FROM content_objects WHERE id=?');
    this.hashById = db.prepare('SELECT hash FROM content_objects WHERE id=?');
    this.insertObject = db.prepare('INSERT INTO content_objects(hash,raw_size,body) VALUES(?,?,?)');
    this.chunkByHash = db.prepare('SELECT id,raw_size FROM content_chunks WHERE hash=?');
    this.insertChunk = db.prepare('INSERT INTO content_chunks(hash,raw_size,body) VALUES(?,?,?)');
    this.insertPart = db.prepare(
      'INSERT INTO content_parts(object_id,position,chunk_id) VALUES(?,?,?)',
    );
    this.parts = db.prepare(`SELECT p.position,c.hash,c.raw_size,c.body FROM content_parts p
      JOIN content_chunks c ON c.id=p.chunk_id WHERE p.object_id=? ORDER BY p.position`);
    this.removeObject = db.prepare(
      `DELETE FROM content_objects WHERE id=? AND ${unreferencedObject('content_objects')}`,
    );
    this.partChunks = db.prepare('SELECT chunk_id FROM content_parts WHERE object_id=?');
    this.removeChunk = db.prepare(
      'DELETE FROM content_chunks WHERE id=? AND NOT EXISTS(SELECT 1 FROM content_parts WHERE chunk_id=content_chunks.id)',
    );
  }

  put(text: string, options?: { chunk?: boolean }): number {
    const bytes = Buffer.from(text, 'utf8');
    const hash = digest(bytes);
    const existing = this.objectByHash.get(hash);
    if (existing) {
      if (Number(existing.raw_size) !== bytes.length)
        throw new Error(`Content hash collision or corrupt object ${existing.id}`);
      return Number(existing.id);
    }
    const storeWhole = options?.chunk === false || bytes.length < inlineLimit;
    const id = Number(
      this.insertObject.run(hash, bytes.length, storeWhole ? compressWholeContent(bytes) : null)
        .lastInsertRowid,
    );
    if (!storeWhole) {
      let position = 0;
      for (const chunk of chunks(bytes)) {
        const chunkHash = digest(chunk);
        const saved = this.chunkByHash.get(chunkHash);
        if (saved && Number(saved.raw_size) !== chunk.length)
          throw new Error(`Content chunk hash collision ${chunkHash}`);
        const chunkId = saved
          ? Number(saved.id)
          : Number(
              this.insertChunk.run(chunkHash, chunk.length, deflateSync(chunk)).lastInsertRowid,
            );
        this.insertPart.run(id, position++, chunkId);
      }
    }
    return id;
  }

  read(id: number): string {
    const row = this.objectById.get(id);
    if (!row) throw new Error(`Missing content object ${id}`);
    let bytes: Buffer;
    if (row.body instanceof Uint8Array) bytes = decompressContentBlob(row.body);
    else {
      const parts = this.parts.all(id);
      const buffers: Buffer[] = [];
      for (const [position, part] of parts.entries()) {
        if (Number(part.position) !== position || !(part.body instanceof Uint8Array))
          throw new Error(`Missing or corrupt content part ${id}/${position}`);
        const chunk = decompressContentBlob(part.body);
        if (chunk.length !== Number(part.raw_size) || digest(chunk) !== part.hash)
          throw new Error(`Corrupt content chunk ${id}/${position}: size or hash differs`);
        buffers.push(chunk);
      }
      bytes = Buffer.concat(buffers);
    }
    if (bytes.length !== Number(row.raw_size) || digest(bytes) !== row.hash)
      throw new Error(`Corrupt content object ${id}: size or hash differs`);
    return bytes.toString('utf8');
  }

  /** Match an already hashed message without inflating every unchanged message on every call. */
  matches(id: number, hash: string): boolean {
    return this.hashById.get(id)?.hash === hash;
  }

  /** Check only objects touched by a bounded prune, without scanning all history. */
  release(ids: readonly number[]): void {
    for (const id of new Set(ids)) {
      const rows = this.partChunks.all(id);
      if (Number(this.removeObject.run(id).changes) > 0)
        for (const row of rows) this.removeChunk.run(Number(row.chunk_id));
    }
  }

  /** Foreign keys and indexed roots keep chunks alive until their last owning object is gone. */
  collect(limit = -1): void {
    this.db
      .prepare(`DELETE FROM content_objects WHERE id IN (
      SELECT o.id FROM content_objects o
      WHERE ${unreferencedObject('o')} LIMIT ?
    )`)
      .run(limit);
    this.db
      .prepare(`DELETE FROM content_chunks WHERE id IN (
      SELECT c.id FROM content_chunks c
      WHERE NOT EXISTS(SELECT 1 FROM content_parts WHERE chunk_id=c.id) LIMIT ?
    )`)
      .run(limit);
  }
}
