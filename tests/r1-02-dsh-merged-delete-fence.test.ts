import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  };
  const frames = [
    zstdFrame(`${JSON.stringify(header)}\n`),
    ...(events.length ? [zstdFrame(`${events.map((e) => JSON.stringify(e)).join('\n')}\n`)] : []),
  ];
  const filePath = join(sessionDir, 'session.v4.jsonl.zstd');
  await writeFile(filePath, Buffer.concat(frames));
  return filePath;
}

describe('R1-02 DSH merged history deletion fence', () => {
  it('keeps a merged DSH history record deleted after its capture is deleted and the file is rescanned', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-r1-02-'));
    const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
    const dshRoot = join(dir, 'dsh-sessions');
    const sync = new DshSync(storage, { roots: [dshRoot], intervalMs: 0 });
    const sessionId = 'r1-02-dsh';
    try {
      await storage.waitUntilReady();
      const turnTime = Date.parse('2026-12-21T08:00:05.000Z');
      const turn1 = [
        {
          seq: 0,
          type: 'request/header',
          time: Date.parse('2026-12-21T08:00:01.000Z'),
          data: {
            reason: 'initial',
            header: { config: { provider: 'deepseek', model: 'deepseek-v4-pro' } },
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
          time: turnTime,
          surfaceOp: 'append',
          data: {
            turn: 0,
            step: 0,
            message: {
              id: 'a1',
              role: 'assistant',
              source: {
                kind: 'model',
                provider: 'deepseek',
                model: 'deepseek-v4-pro',
                replayState: { response: { id: 'dsh-resp-1' } },
              },
              content: [{ type: 'text', text: 'First answer from DSH' }],
            },
            stream: [],
            usage: { inputTokens: 100, cacheReadTokens: 200, outputTokens: 50 },
          },
        },
      ];
      const filePath = await writeDshZstdSession(
        dshRoot,
        '--workspace-dsh-app--',
        sessionId,
        turn1,
      );

      await sync.scan();
      const imported = await storage.list([sessionId]);
      assert.equal(imported.length, 1);
      assert.equal(String(imported[0]?.summary.source), 'dsh-history');
      const historyId = String(imported[0]?.id);

      // A live capture completes with the same responseId, merging the DSH history record.
      const liveId = '22222222-2222-4222-8222-222222222222';
      await storage.create({
        id: liveId,
        sessionId,
        createdAt: new Date(turnTime - 1000).toISOString(),
        request: {
          model: 'deepseek-v4-pro',
          messages: [{ role: 'user', content: 'First question' }],
        },
        summary: { client: 'dsh', provider: 'deepseek', model: 'deepseek-v4-pro' },
      });
      await storage.complete(liveId, {
        status: 'complete',
        response: {
          model: 'deepseek-v4-pro',
          messages: [{ role: 'assistant', content: 'First answer from DSH' }],
          responseId: 'dsh-resp-1',
          complete: true,
        },
        summary: { client: 'dsh', responseId: 'dsh-resp-1', complete: true },
      });
      const afterMerge = await storage.list([sessionId]);
      assert.equal(afterMerge.length, 1);
      assert.equal(String(afterMerge[0]?.id), liveId);
      assert.deepEqual(afterMerge[0]?.summary.dshMergedHistoryIds, [historyId]);
      assert.equal(await storage.get(historyId), undefined);

      // Deleting the capture must fence the merged DSH history ID against replay.
      assert.equal(await storage.delete(liveId), true);
      assert.equal((await storage.list([sessionId])).length, 0);

      // Append a new turn so the file's size/mtime changes and forces a re-scan.
      const turn2Event = {
        seq: 4,
        type: 'assistant/message',
        time: Date.parse('2026-12-21T08:02:05.000Z'),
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
      };
      await appendFile(filePath, zstdFrame(`${JSON.stringify(turn2Event)}\n`));
      await sync.scan();

      const rescanned = await storage.list([sessionId]);
      assert.equal(rescanned.length, 1);
      assert.notEqual(String(rescanned[0]?.id), historyId);
      assert.equal(await storage.get(historyId), undefined);
    } finally {
      await sync.stop();
      await storage.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
