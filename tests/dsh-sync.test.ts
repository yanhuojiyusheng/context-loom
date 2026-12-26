import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { constants, zstdCompressSync } from 'node:zlib';
import { AsyncStorage } from '../src/async-storage.ts';
import { DshSync } from '../src/dsh-sync.ts';

function zstdFrame(text: string): Buffer {
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  });
}

async function writeDshZstdSession(
  root: string,
  projectKey: string,
  sessionId: string,
  events: unknown[],
  extraHeader: Record<string, unknown> = {},
): Promise<string> {
  const sessionDir = join(root, projectKey, sessionId);
  await mkdir(sessionDir, { recursive: true });
  const header = {
    type: 'session',
    version: 4,
    id: sessionId,
    createdAt: Date.parse('2026-12-21T08:00:00.000Z'),
    cwd: '/workspace/dsh-app',
    isSeeded: false,
    delegationDepth: 0,
    ...extraHeader,
  };
  const frames = [
    zstdFrame(`${JSON.stringify(header)}\n`),
    ...(events.length ? [zstdFrame(`${events.map((e) => JSON.stringify(e)).join('\n')}\n`)] : []),
  ];
  const filePath = join(sessionDir, 'session.v4.jsonl.zstd');
  await writeFile(filePath, Buffer.concat(frames));
  return filePath;
}

describe('DshSync and storage-dsh', () => {
  it('syncs DSH JSONL zstd sessions, deduplicates against live proxy captures, and tracks missing files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-dsh-sync-'));
    const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
    const dshRoot = join(dir, 'dsh-sessions');
    const sync = new DshSync(storage, { roots: [dshRoot], intervalMs: 0 });
    try {
      await storage.waitUntilReady();

      const turn1Time = Date.parse('2026-12-21T08:00:05.000Z');
      const turn2Time = Date.parse('2026-12-21T08:01:05.000Z');
      const events = [
        {
          seq: 0,
          type: 'request/header',
          time: Date.parse('2026-12-21T08:00:01.000Z'),
          data: {
            reason: 'initial',
            header: {
              config: { provider: 'deepseek', model: 'deepseek-v4-pro' },
            },
          },
        },
        {
          seq: 1,
          type: 'user/message',
          time: Date.parse('2026-12-21T08:00:02.000Z'),
          surfaceOp: 'append',
          data: {
            id: 'u1',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'First question' }],
          },
        },
        {
          seq: 2,
          type: 'assistant/message',
          time: turn1Time,
          surfaceOp: 'append',
          data: {
            turn: 0,
            step: 0,
            message: {
              id: 'a1',
              role: 'assistant',
              source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4-pro' },
              content: [{ type: 'text', text: 'First answer from DSH' }],
            },
            stream: [],
            usage: { inputTokens: 100, cacheReadTokens: 200, outputTokens: 50 },
          },
        },
        {
          seq: 3,
          type: 'user/message',
          time: Date.parse('2026-12-21T08:01:00.000Z'),
          surfaceOp: 'append',
          data: {
            id: 'u2',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Second question' }],
          },
        },
        {
          seq: 4,
          type: 'assistant/message',
          time: turn2Time,
          surfaceOp: 'append',
          data: {
            turn: 1,
            step: 0,
            message: {
              id: 'a2',
              role: 'assistant',
              source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4-pro' },
              content: [{ type: 'text', text: 'Second answer from DSH' }],
            },
            stream: [],
            usage: { inputTokens: 120, cacheReadTokens: 300, outputTokens: 60 },
          },
        },
      ];

      // Pre-record Turn 1 as a live DSH proxy capture so DshSync must skip duplicating Turn 1
      // while still importing Turn 2 from disk!
      const liveId = '11111111-1111-4111-8111-111111111111';
      await storage.create({
        id: liveId,
        sessionId: 'dsh-sync-1',
        createdAt: new Date(turn1Time - 1000).toISOString(),
        request: {
          model: 'deepseek-v4-pro',
          messages: [{ role: 'user', content: 'First question' }],
        },
        summary: {
          client: 'dsh',
          provider: 'deepseek',
          model: 'deepseek-v4-pro',
        },
      });
      await storage.complete(liveId, {
        status: 'complete',
        response: {
          model: 'deepseek-v4-pro',
          messages: [{ role: 'assistant', content: 'First answer from DSH' }],
          usage: {
            prompt_tokens: 300,
            completion_tokens: 50,
            total_tokens: 350,
            prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 0 },
          },
          complete: true,
        },
        summary: {
          client: 'dsh',
          responseModel: 'deepseek-v4-pro',
          usage: {
            prompt_tokens: 300,
            completion_tokens: 50,
            total_tokens: 350,
            prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 0 },
          },
          complete: true,
        },
      });

      const filePath = await writeDshZstdSession(
        dshRoot,
        '--workspace-dsh-app--',
        'dsh-sync-1',
        events,
      );
      // Also write a 0-reply session to verify empty DSH sessions are indexed in dsh_sources.
      await writeDshZstdSession(dshRoot, '--workspace-dsh-app--', 'dsh-empty-1', [
        {
          seq: 0,
          type: 'user/message',
          time: Date.parse('2026-12-21T09:00:00.000Z'),
          surfaceOp: 'append',
          data: {
            id: 'u-empty',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'Draft prompt with no reply yet' }],
          },
        },
      ]);

      const state = await sync.scan();
      assert.equal(state.phase, 'idle');
      assert.equal(state.failed, 0);
      assert.equal(state.completed, 2);

      const sources = await storage.listDshSources();
      assert.equal(sources.length, 2);
      const src1 = sources.find((s) => s.sessionId === 'dsh-sync-1');
      const srcEmpty = sources.find((s) => s.sessionId === 'dsh-empty-1');
      assert.ok(src1);
      assert.equal(src1.status, 'available');
      assert.equal(src1.replies, 2);
      assert.equal(src1.cwd, '/workspace/dsh-app');
      assert.ok(srcEmpty);
      assert.equal(srcEmpty.replies, 0);
      assert.equal(srcEmpty.firstUser, 'Draft prompt with no reply yet');

      // Session dsh-sync-1 should have exactly 2 records: 1 live capture + 1 imported Turn 2 (NO duplicate Turn 1!).
      const records = await storage.list(['dsh-sync-1']);
      assert.equal(records.length, 2);
      const sourcesSet = new Set(records.map((r) => String(r.summary.source ?? 'proxy')));
      assert.deepEqual(sourcesSet, new Set(['proxy', 'dsh-history']));

      // Re-scanning unchanged files is idempotent and succeeds cleanly.
      const state2 = await sync.scan();
      assert.equal(state2.failed, 0);
      assert.equal(state2.completed, 2);
      assert.equal((await storage.list(['dsh-sync-1'])).length, 2);

      // Removing a session directory on disk marks its dsh_source as 'missing' while keeping imported records.
      await rm(join(dshRoot, '--workspace-dsh-app--', 'dsh-sync-1'), {
        recursive: true,
        force: true,
      });
      assert.ok(filePath);
      await sync.scan();
      const updatedSources = await storage.listDshSources();
      const missingSrc = updatedSources.find((s) => s.sessionId === 'dsh-sync-1');
      assert.equal(missingSrc?.status, 'missing');
      assert.equal((await storage.list(['dsh-sync-1'])).length, 2);
    } finally {
      await sync.stop();
      await storage.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
