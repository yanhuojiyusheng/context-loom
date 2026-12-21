import assert from 'node:assert/strict';
import fsPromises, { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PiPayloadStore } from '../src/pi-payload.ts';

test('the legacy payload file read receives and propagates cancellation', async (t) => {
  const store = new PiPayloadStore('/fixture/legacy');
  const controller = new AbortController();
  const reason = new Error('fixture deadline');
  let readCalls = 0;
  const lstatMock = t.mock.method(fsPromises, 'lstat', async (path: unknown) => {
    assert.equal(path, join('/fixture/legacy', '0000000000000001.json'));
    return { isFile: () => true, dev: 1, ino: 1 } as unknown as Awaited<
      ReturnType<typeof fsPromises.lstat>
    >;
  });
  const openMock = t.mock.method(fsPromises, 'open', async (path: unknown) => {
    assert.equal(path, join('/fixture/legacy', '0000000000000001.json'));
    return {
      stat: async () => ({ isFile: () => true, dev: 1, ino: 1 }),
      readFile: async (options?: { signal?: AbortSignal } | string | null) => {
        readCalls++;
        assert.equal(typeof options === 'object' && options?.signal, controller.signal);
        controller.abort(reason);
        throw new DOMException('The operation was aborted', 'AbortError');
      },
      close: async () => {},
    } as unknown as Awaited<ReturnType<typeof fsPromises.open>>;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      store.read('0000000000000001', controller.signal),
      (error) => error === reason,
    );
    assert.equal(openMock.mock.callCount(), 1);
    assert.equal(readCalls, 1);
  } finally {
    lstatMock.mock.restore();
    openMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('legacy payload file read refuses symlinks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-payload-symlink-'));
  try {
    const secret = join(dir, 'secret.txt');
    await writeFile(secret, '{"payload":{"secret":true}}');
    await symlink(secret, join(dir, '0000000000000002.json'));
    const store = new PiPayloadStore(dir);
    assert.equal(await store.read('0000000000000002'), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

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

test('并行请求按调用 ID 认领原始副本，重试可以复用同一副本', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-payload-'));
  try {
    const store = new PiPayloadStore(dir);
    const payload = { model: 'same', messages: [{ role: 'user', content: 'same' }] };
    const first = await store.put('s', JSON.stringify({ ...payload, temperature: 0 }), 'first');
    const second = await store.put('s', JSON.stringify({ ...payload, temperature: 1 }), 'second');
    assert.notEqual(first, second);
    assert.equal(store.take('other', payload, Date.now(), 'first'), undefined);
    assert.equal(store.take('s', payload, Date.now(), 'missing'), undefined);
    assert.equal(store.take('s', payload, Date.now(), 'first'), first);
    assert.equal(store.take('s', payload, Date.now(), 'second'), second);
    assert.equal(store.take('s', payload, Date.now(), 'first'), first);
    assert.equal(store.take('s', payload), undefined);
    assert.equal(store.take('s', payload, Date.now() + 120_001, 'first'), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('不匹配的旧协议认领不会清空待认领队列', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-payload-'));
  try {
    const store = new PiPayloadStore(dir);
    const body = { model: 'model-a', messages: [{ role: 'user', content: '保留的请求' }] };
    const key = await store.put('session-a', JSON.stringify(body));
    assert.equal(store.take('session-a', { ...body, model: 'model-b' }), undefined);
    assert.equal(
      store.take('session-a', {
        model: 'model-a',
        messages: [{ role: 'user', content: '不相关的请求' }],
      }),
      undefined,
    );
    assert.equal(store.take('session-a', body), key);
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

test('外层 { sessionId, payload } 封包仍按内层模型和末条用户消息防错配', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-payload-'));
  try {
    const store = new PiPayloadStore(dir);
    const first = { model: 'model-a', messages: [{ role: 'user', content: 'first prompt' }] };
    const second = { model: 'model-b', messages: [{ role: 'user', content: 'second prompt' }] };
    await store.put('s', JSON.stringify({ sessionId: 's', payload: first }));
    await store.put('s', JSON.stringify({ sessionId: 's', payload: second }));
    assert.equal(
      store.take('s', { model: 'model-c', messages: [{ role: 'user', content: 'unrelated' }] }),
      undefined,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
