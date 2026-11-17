import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';

test('a partial response ID cannot confirm a complete archive before the final capture is saved', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-partial-ack-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const id = randomUUID();
  const first = randomUUID();
  const second = randomUUID();
  const request = { model: 'test', messages: [{ role: 'user', content: 'retry' }] };
  const capture = (captureId: string) =>
    storage.create({
      id: captureId,
      sessionId: 'session',
      createdAt: new Date().toISOString(),
      request,
      summary: { piRequestId: id },
    });
  const finish = (captureId: string, complete: boolean) =>
    storage.complete(captureId, {
      status: complete ? 'complete' : 'error',
      rawResponse: '',
      response: {
        model: 'test',
        messages: [{ role: 'assistant', content: complete ? 'final' : 'partial' }],
        complete,
      },
      summary: { responseId: 'shared-upstream-id', complete },
    });
  const metadata = { id, sessionId: 'session', responseId: 'shared-upstream-id' };
  try {
    await capture(first);
    await finish(first, false);
    assert.equal(await storage.replayPiRequest(metadata), false, 'a partial reply is insufficient');
    await capture(second);
    assert.equal(await storage.replayPiRequest(metadata), false, 'an active retry is not saved');
    await finish(second, true);
    assert.equal(await storage.replayPiRequest(metadata), true);
    assert.equal((await storage.list()).length, 2, 'both actual attempts remain available');
  } finally {
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
