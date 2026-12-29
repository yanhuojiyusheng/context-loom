import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AsyncStorage } from '../src/async-storage.ts';
import { createLoomServer } from '../src/server.ts';
import { Storage } from '../src/storage.ts';
import { compactStorage, previewCompactStorage } from '../src/storage-compact.ts';
import { ContentStore, isZstdBlob } from '../src/storage-content.ts';

function makeSseStream(id: string, tokens: number): string {
  const lines: string[] = [];
  for (let i = 0; i < tokens; i++) {
    lines.push(
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created: 1767000000,
        model: 'gpt-4o',
        choices: [{ index: 0, delta: { content: `tok-${i} ` }, finish_reason: null }],
      })}\n`,
    );
  }
  lines.push('data: [DONE]\n');
  return lines.join('\n');
}

test('ContentStore stores non-chunked large payloads as whole zstd blobs and reads both deflate and zstd losslessly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-content-zstd-'));
  try {
    const dbPath = join(dir, 'loom.sqlite');
    const storage = new Storage(dbPath);
    storage.close();

    const db = new DatabaseSync(dbPath);
    try {
      const store = new ContentStore(db);
      const sse = makeSseStream('chatcmpl-test-1', 400);
      assert.ok(Buffer.byteLength(sse, 'utf8') > 60_000);

      const wholeId = store.put(sse, { chunk: false });
      const row = db
        .prepare('SELECT body, raw_size FROM content_objects WHERE id = ?')
        .get(wholeId) as { body: Uint8Array | null; raw_size: number };
      assert.ok(row.body instanceof Uint8Array, 'whole object should store compressed blob inline');
      assert.equal(isZstdBlob(row.body), true, 'large whole object should use zstd');
      const parts = db
        .prepare('SELECT COUNT(*) AS n FROM content_parts WHERE object_id = ?')
        .get(wholeId) as { n: number };
      assert.equal(parts.n, 0, 'non-chunked object should create zero content_parts');
      assert.equal(store.read(wholeId), sse, 'zstd object must round-trip byte-identically');

      // Compare size against chunked deflate on a distinct SSE stream of equal shape.
      const sse2 = makeSseStream('chatcmpl-test-2', 400);
      const chunkedId = store.put(sse2);
      const chunkBytes = db
        .prepare(
          'SELECT SUM(LENGTH(c.body)) AS total, COUNT(*) AS n FROM content_parts p JOIN content_chunks c ON c.id = p.chunk_id WHERE p.object_id = ?',
        )
        .get(chunkedId) as { total: number; n: number };
      assert.ok(chunkBytes.n > 1, 'default chunked put should split large objects');
      assert.ok(
        row.body.length < chunkBytes.total * 0.75,
        `expected whole zstd (${row.body.length} B) to beat chunked deflate (${chunkBytes.total} B)`,
      );
      assert.equal(store.read(chunkedId), sse2, 'chunked deflate object must round-trip');

      // Small payloads (<8 KiB) remain deflate-compressed and round-trip cleanly.
      const small = JSON.stringify({ role: 'user', content: 'hello world' });
      const smallId = store.put(small, { chunk: false });
      const smallRow = db.prepare('SELECT body FROM content_objects WHERE id = ?').get(smallId) as {
        body: Uint8Array;
      };
      assert.equal(isZstdBlob(smallRow.body), false, 'small inline payload should keep deflate');
      assert.equal(store.read(smallId), small);
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('new records store responses as whole zstd, deduplicate summary.usage, and omit redundant records_session index', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-record-compact-write-'));
  try {
    const dbPath = join(dir, 'loom.sqlite');
    const storage = new Storage(dbPath);
    try {
      const usage = {
        prompt_tokens: 1200,
        completion_tokens: 340,
        total_tokens: 1540,
        prompt_tokens_details: { cached_tokens: 900 },
      };
      const raw = makeSseStream('chatcmpl-write-1', 350);
      const response = {
        complete: true,
        model: 'gpt-4o',
        responseId: 'resp-1',
        messages: [{ role: 'assistant', content: 'Final answer' }],
        usage,
        raw,
      };
      storage.create({
        id: '11111111-1111-4111-8111-111111111111',
        sessionId: 'sess-write',
        createdAt: '2026-12-29T00:00:00.000Z',
        request: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] },
        summary: { model: 'gpt-4o', firstUser: 'hi' },
      });
      storage.complete('11111111-1111-4111-8111-111111111111', {
        status: 'complete',
        rawResponse: raw,
        response,
        summary: { responseModel: 'gpt-4o', usage, complete: true },
      });

      // All read paths transparently restore summary.usage and full response.
      const listed = storage.list(['sess-write']);
      assert.equal(listed.length, 1);
      assert.deepEqual(listed[0]?.summary.usage, usage);

      const detail = storage.getDetail('11111111-1111-4111-8111-111111111111');
      assert.deepEqual(detail?.summary.usage, usage);
      assert.deepEqual(detail?.response, response);

      const full = storage.get('11111111-1111-4111-8111-111111111111');
      assert.deepEqual(full?.summary.usage, usage);
      assert.equal(full?.rawResponse, raw);

      storage.refreshHomeCache(10);
      const summaryPage = storage.homeSummaryPage(0, 20, 'tokens', 'desc');
      assert.equal(summaryPage.rows[0]?.tokens, 1540);
      const tokenSorted = storage.homeSessionPage(0, 20, 'tokens', 'desc');
      assert.equal(tokenSorted.rows[0]?.sessionId, 'sess-write');
    } finally {
      storage.close();
    }

    // Verify on-disk representation: whole zstd response, no duplicate usage in summary, no records_session index.
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rec = db
        .prepare('SELECT summary, response, response_usage FROM records WHERE id = ?')
        .get('11111111-1111-4111-8111-111111111111') as {
        summary: string;
        response: number;
        response_usage: string;
      };
      assert.equal(Object.hasOwn(JSON.parse(rec.summary), 'usage'), false);
      assert.ok(rec.response_usage.includes('"prompt_tokens":1200'));
      const obj = db.prepare('SELECT body FROM content_objects WHERE id = ?').get(rec.response) as {
        body: Uint8Array | null;
      };
      assert.ok(obj.body instanceof Uint8Array);
      assert.equal(isZstdBlob(obj.body), true);
      assert.equal(
        db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='records_session'")
          .get(),
        undefined,
      );
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('compactStorage and loom compact losslessly recompress legacy chunked responses, deduplicate summaries, and shrink DB', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-offline-compact-'));
  try {
    const dbPath = join(dir, 'loom.sqlite');
    const storage = new Storage(dbPath);
    const sharedLargeMsg = `Shared prefix ${'A'.repeat(24_000)}`;
    const expectedResponses = new Map<string, Record<string, unknown>>();
    const usage = {
      prompt_tokens: 5000,
      completion_tokens: 800,
      total_tokens: 5800,
      prompt_tokens_details: { cached_tokens: 4500 },
    };

    try {
      // Seed 12 records with large SSE responses and a shared large message unit.
      for (let i = 0; i < 12; i++) {
        const id = `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`;
        const raw = makeSseStream(`chatcmpl-legacy-${i}`, 320);
        const response = {
          complete: true,
          model: 'gpt-4o',
          responseId: `resp-${i}`,
          messages: [{ role: 'assistant', content: `Reply ${i}` }],
          usage,
          raw,
        };
        expectedResponses.set(id, response);
        storage.create({
          id,
          sessionId: 'sess-legacy',
          createdAt: `2026-12-29T01:${String(i).padStart(2, '0')}:00.000Z`,
          request: {
            model: 'gpt-4o',
            messages: [
              { role: 'system', content: sharedLargeMsg },
              { role: 'user', content: `Turn ${i}` },
            ],
          },
          summary: { model: 'gpt-4o', firstUser: `Turn ${i}` },
        });
        storage.complete(id, {
          status: 'complete',
          rawResponse: raw,
          response,
          summary: { responseModel: 'gpt-4o', usage, complete: true },
        });
      }
    } finally {
      storage.close();
    }

    // Re-encode those 12 responses in the legacy chunked-deflate layout + duplicate summary.usage + legacy index.
    const legacyDb = new DatabaseSync(dbPath);
    try {
      const store = new ContentStore(legacyDb);
      legacyDb.exec(
        'CREATE INDEX IF NOT EXISTS records_session ON records(session_id, created_at DESC)',
      );
      legacyDb.exec('BEGIN IMMEDIATE');
      const rows = legacyDb
        .prepare('SELECT id, summary, response, response_usage FROM records ORDER BY id')
        .all() as Array<{ id: string; summary: string; response: number; response_usage: string }>;
      for (const row of rows) {
        const text = store.read(row.response);
        // Delete whole-object row temporarily and re-insert as legacy chunked object.
        legacyDb.prepare('UPDATE records SET response = NULL WHERE id = ?').run(row.id);
        store.release([row.response]);
        const chunkedId = store.put(text, { chunk: true });
        const summaryWithUsage = {
          ...(JSON.parse(row.summary) as Record<string, unknown>),
          usage: JSON.parse(row.response_usage),
        };
        legacyDb
          .prepare('UPDATE records SET response = ?, summary = ? WHERE id = ?')
          .run(chunkedId, JSON.stringify(summaryWithUsage), row.id);
      }
      legacyDb.exec('COMMIT');
      legacyDb.exec('VACUUM');
    } finally {
      legacyDb.close();
    }

    // 1. Preview reports all pending optimizations without mutating the DB.
    const preview = previewCompactStorage(dbPath);
    assert.equal(preview.chunkedResponseObjects, 12);
    assert.ok(preview.chunkedResponseParts > 12);
    assert.equal(preview.duplicateSummaryUsageRows, 12);
    assert.deepEqual(preview.redundantIndexes, ['records_session']);

    // 2. CLI preview (`loom compact` without --confirm) succeeds read-only.
    const cliEnv = { ...process.env, LOOM_DATA_DIR: dir, LOOM_PORT: '18997' };
    const cliPreview = JSON.parse(
      execFileSync(process.execPath, ['src/cli.ts', 'compact'], {
        env: cliEnv,
        encoding: 'utf8',
      }),
    ) as { chunkedResponseObjects: number; note: string };
    assert.equal(cliPreview.chunkedResponseObjects, 12);
    assert.match(cliPreview.note, /--confirm/);

    // 3. CLI apply (`loom compact --confirm`) recompresses, deduplicates, drops index, and shrinks file.
    const cliResult = JSON.parse(
      execFileSync(process.execPath, ['src/cli.ts', 'compact', '--confirm'], {
        env: cliEnv,
        encoding: 'utf8',
      }),
    ) as ReturnType<typeof compactStorage>;
    assert.equal(cliResult.recompressedResponses, 12);
    assert.ok(cliResult.removedChunks > 12);
    assert.equal(cliResult.deduplicatedSummaries, 12);
    assert.deepEqual(cliResult.droppedIndexes, ['records_session']);
    assert.equal(cliResult.vacuumed, true);
    assert.ok(
      cliResult.afterBytes < cliResult.beforeBytes,
      `expected DB to shrink (${cliResult.beforeBytes} -> ${cliResult.afterBytes})`,
    );

    // 4. Verify 100% lossless read-back of EVERY record, response, rawResponse, request, and usage!
    const reopened = new Storage(dbPath);
    try {
      const listed = reopened.list(['sess-legacy']);
      assert.equal(listed.length, 12);
      for (const item of listed) {
        assert.deepEqual(item.summary.usage, usage);
        const full = reopened.get(item.id);
        const expected = expectedResponses.get(item.id);
        assert.deepEqual(full?.response, expected);
        assert.equal(full?.rawResponse, expected?.raw);
        const req = (full?.request ?? {}) as { messages?: Array<{ content?: string }> };
        assert.equal(req.messages?.[0]?.content ?? '', sharedLargeMsg);
      }
    } finally {
      reopened.close();
    }

    // 5. Second run is an idempotent no-op, and VACUUM enabled incremental auto-vacuum (2).
    const second = compactStorage(dbPath, { vacuum: false });
    assert.equal(second.recompressedResponses, 0);
    assert.equal(second.removedChunks, 0);
    assert.equal(second.deduplicatedSummaries, 0);
    assert.deepEqual(second.droppedIndexes, []);

    const verifyVacuumDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const autoVac = Number(
        (verifyVacuumDb.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: unknown })
          .auto_vacuum ?? 0,
      );
      assert.equal(autoVac, 2, 'VACUUM in compactStorage should enable INCREMENTAL auto_vacuum');
    } finally {
      verifyVacuumDb.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('automatic background online compaction converts legacy chunked responses and enables incremental auto_vacuum on fresh DBs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-auto-compact-'));
  try {
    const dbPath = join(dir, 'loom.sqlite');
    const storage = new Storage(dbPath);
    const usage = { prompt_tokens: 3000, completion_tokens: 400, total_tokens: 3400 };
    const expectedResponses = new Map<string, Record<string, unknown>>();
    try {
      // Fresh DB starts with PRAGMA auto_vacuum = INCREMENTAL (2).
      assert.equal(storage.maintenance().autoVacuum, 2);
      for (let i = 0; i < 6; i++) {
        const id = `33333333-3333-4333-8333-${String(i).padStart(12, '0')}`;
        const raw = makeSseStream(`chatcmpl-auto-${i}`, 260);
        const response = {
          complete: true,
          model: 'gpt-4o',
          responseId: `auto-resp-${i}`,
          messages: [{ role: 'assistant', content: `Auto reply ${i}` }],
          usage,
          raw,
        };
        expectedResponses.set(id, response);
        storage.create({
          id,
          sessionId: 'sess-auto',
          createdAt: `2026-12-29T02:${String(i).padStart(2, '0')}:00.000Z`,
          request: { model: 'gpt-4o', messages: [{ role: 'user', content: `Hello ${i}` }] },
          summary: { model: 'gpt-4o', firstUser: `Hello ${i}` },
        });
        storage.complete(id, {
          status: 'complete',
          rawResponse: raw,
          response,
          summary: { responseModel: 'gpt-4o', usage, complete: true },
        });
      }
    } finally {
      storage.close();
    }

    // Rewrite rows into legacy chunked format + duplicate summary.usage + legacy index.
    const rawDb = new DatabaseSync(dbPath);
    try {
      const store = new ContentStore(rawDb);
      rawDb.exec(
        'CREATE INDEX IF NOT EXISTS records_session ON records(session_id, created_at DESC)',
      );
      rawDb.exec('BEGIN IMMEDIATE');
      const rows = rawDb
        .prepare('SELECT id, summary, response, response_usage FROM records')
        .all() as Array<{ id: string; summary: string; response: number; response_usage: string }>;
      for (const row of rows) {
        const text = store.read(row.response);
        rawDb.prepare('UPDATE records SET response = NULL WHERE id = ?').run(row.id);
        store.release([row.response]);
        const chunkedId = store.put(text, { chunk: true });
        const summaryWithUsage = {
          ...(JSON.parse(row.summary) as Record<string, unknown>),
          usage: JSON.parse(row.response_usage),
        };
        rawDb
          .prepare('UPDATE records SET response = ?, summary = ? WHERE id = ?')
          .run(chunkedId, JSON.stringify(summaryWithUsage), row.id);
      }
      rawDb.exec('COMMIT');
    } finally {
      rawDb.close();
    }

    assert.equal(previewCompactStorage(dbPath).chunkedResponseObjects, 6);

    // Boot server and enable automatic background compaction with short test delays.
    const asyncStorage = new AsyncStorage(dbPath);
    const server = createLoomServer({
      dataDir: dir,
      storage: asyncStorage,
      piRoots: [],
      dshRoots: [],
      hermesRoots: [],
      opencodeRoots: [],
      codexRoots: [],
      openclawRoots: [],
      antigravityRoots: [],
      autoCompactDelayMs: 20,
      autoCompactIntervalMs: 20,
    });
    try {
      await server.ready();
      server.startAutoCompact();
      const deadline = performance.now() + 10_000;
      for (;;) {
        const p = previewCompactStorage(dbPath);
        if (
          p.chunkedResponseObjects === 0 &&
          p.duplicateSummaryUsageRows === 0 &&
          p.redundantIndexes.length === 0
        ) {
          break;
        }
        assert.ok(
          performance.now() < deadline,
          `auto-compact did not finish: ${JSON.stringify(p)}`,
        );
        await delay(50);
      }
      // Verify every record still reads back 100% losslessly while serving.
      for (const [id, expected] of expectedResponses) {
        const full = await asyncStorage.get(id);
        assert.deepEqual(full?.response, expected);
        assert.deepEqual(full?.summary.usage, usage);
      }
    } finally {
      await server.shutdown();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
