import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { AsyncStorage } from '../src/async-storage.ts';
import { PiPayloadStore } from '../src/pi-payload.ts';

test('数据库原始请求缓存逐字恢复，并兼容旧文件，不为新请求写完整 JSON 文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-payload-objects-'));
  const storage = new AsyncStorage(':memory:');
  try {
    const payloads = new PiPayloadStore(dir, storage);
    const old = 'a'.repeat(16);
    await writeFile(join(dir, `${old}.json`), 'old raw\0text');
    assert.equal(await payloads.read(old), 'old raw\0text');
    const body = '{ "messages": [{"role":"user","content":"你好\\u0000😀"}], "custom": [2,1] }';
    const key = await payloads.put('s', body);
    assert.equal(await payloads.read(key), body);
    assert.equal(await storage.readPiPayload(key), body);
    assert.equal(payloads.take('s', JSON.parse(body)), key);
    assert.deepEqual(await readdir(dir), [`${old}.json`]);
  } finally {
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('新旧缓存合并限制为最近 200 份，旧内容的最后引用释放后可回收', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-payload-retention-'));
  const storage = new AsyncStorage(':memory:');
  try {
    const old = 'b'.repeat(16);
    await writeFile(join(dir, `${old}.json`), 'old raw');
    const payloads = new PiPayloadStore(dir, storage);
    let first = '';
    let last = '';
    for (let i = 0; i < 220; i++) {
      last = await payloads.put(
        's',
        JSON.stringify({
          model: 'test',
          messages: [{ role: 'user', content: 'shared'.repeat(2000) + i }],
        }),
      );
      if (!first) first = last;
    }
    for (let i = 0; i < 100; i++) {
      if ((await storage.listPiPayloads()).length <= 200 && (await readdir(dir)).length === 0)
        break;
      await setTimeout(5);
    }
    assert.equal((await storage.listPiPayloads()).length, 200);
    assert.equal(await payloads.read(first), undefined);
    assert.equal(await payloads.read(old), undefined);
    assert.ok(await payloads.read(last));
  } finally {
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('后台清理保留仍待认领的 live 缓存', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-payload-live-'));
  const storage = new AsyncStorage(':memory:');
  try {
    const payloads = new PiPayloadStore(dir, storage);
    const liveBody = JSON.stringify({
      model: 'live-model',
      messages: [{ role: 'user', content: 'live request' }],
    });
    const liveKey = await payloads.put('live', liveBody);
    const base = Date.now() + 60_000;
    const seedKey = (index: number) => (0xa000 + index).toString(16).padStart(16, '0');
    for (let i = 0; i < 220; i++) await storage.putPiPayload(seedKey(i), `seed ${i}`, base + i);
    for (let i = 1; i < 20; i++)
      await payloads.put(
        `dummy-${i}`,
        JSON.stringify({ messages: [{ role: 'user', content: `d${i}` }] }),
      );
    for (let i = 0; i < 200; i++) {
      if ((await storage.readPiPayload(seedKey(0))) === undefined) break;
      await setTimeout(5);
    }
    assert.equal(await storage.readPiPayload(seedKey(0)), undefined);
    assert.equal(await payloads.read(liveKey), liveBody);
    assert.equal(payloads.take('live', JSON.parse(liveBody)), liveKey);
  } finally {
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('后台清理不能删除清单读取后重新捕获的缓存，包含同毫秒时间戳', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-payload-refresh-'));
  const storage = new AsyncStorage(':memory:');
  let announce = () => {};
  let release = () => {};
  let complete = () => {};
  const deleting = new Promise<void>((resolve) => {
    announce = resolve;
  });
  const allowed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const deleted = new Promise<void>((resolve) => {
    complete = resolve;
  });
  try {
    const body = JSON.stringify({
      model: 'test',
      messages: [{ role: 'user', content: 'old request' }],
    });
    const key = createHash('sha256').update('s\n').update(body).digest('hex').slice(0, 16);
    await storage.putPiPayload(key, body, 0);
    for (let i = 1; i <= 200; i++)
      await storage.putPiPayload(i.toString(16).padStart(16, '0'), `seed ${i}`, i);
    const payloads = new PiPayloadStore(dir, {
      // Repeated timestamps must not make a fresh write look like the previous revision.
      putPiPayload(key, body) {
        return storage.putPiPayload(key, body, 0);
      },
      readPiPayload(key) {
        return storage.readPiPayload(key);
      },
      listPiPayloads() {
        return storage.listPiPayloads();
      },
      async deletePiPayloads(entries) {
        announce();
        await allowed;
        try {
          await storage.deletePiPayloads(entries);
        } finally {
          complete();
        }
      },
    });
    for (let i = 0; i < 20; i++)
      await payloads.put('s', JSON.stringify({ messages: [], custom: i }));
    await Promise.race([
      deleting,
      setTimeout(3000, undefined, { ref: false }).then(() => {
        throw new Error('Prune did not start');
      }),
    ]);
    await payloads.put('s', body);
    release();
    await deleted;
    assert.equal(await payloads.read(key), body);
  } finally {
    release();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
