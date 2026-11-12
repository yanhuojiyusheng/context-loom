import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PiPayloadStore } from '../src/pi-payload.ts';

test('较新的匹配请求不会被未到达代理的旧请求顶替', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-payload-'));
  try {
    const store = new PiPayloadStore(dir);
    const payload = (text: string) => ({
      model: 'model',
      messages: [{ role: 'user', content: text }],
    });
    await store.put('s', JSON.stringify(payload('旧请求')));
    const key = await store.put('s', JSON.stringify(payload('新请求')));
    assert.equal(store.take('s', payload('新请求')), key);
    assert.equal(store.take('s', payload('旧请求')), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
