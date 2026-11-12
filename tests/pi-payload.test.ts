import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PiPayloadStore } from '../src/pi-payload.ts';

test('认领只匹配同一会话和模型，且过期捕获不能认领', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-payload-'));
  try {
    const store = new PiPayloadStore(dir);
    const body = { model: 'model-a', messages: [{ role: 'user', content: [{ text: 'hello' }] }] };
    const key = await store.put('session-a', JSON.stringify(body));
    assert.equal(await store.read(key), JSON.stringify(body));
    assert.equal(await store.read('../invalid'), undefined);
    assert.equal(store.take('session-b', body), undefined);
    assert.equal(store.take('session-a', { ...body, model: 'model-b' }), undefined);
    await store.put('session-a', JSON.stringify(body));
    assert.equal(store.take('session-a', body, Date.now() + 120_001), undefined);
    assert.equal(store.take('session-a', body), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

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
