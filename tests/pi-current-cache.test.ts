import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DetailService } from '../src/detail-service.ts';
import { PiCurrentFiles } from '../src/pi-current-files.ts';

const source = (id: string, text: string) =>
  `${JSON.stringify({ type: 'session', version: 3, id })}\n${JSON.stringify({
    type: 'message',
    id: 'input',
    parentId: null,
    message: { role: 'user', content: text },
  })}\n`;

async function files(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'loom-current-cache-'));
  try {
    for (const id of ['a', 'b', 'c', 'd'])
      await writeFile(join(dir, `${id}.jsonl`), source(id, `上下文 ${id}🙂`));
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('current file cache retains three sessions across idle time and evicts FIFO, including refreshed sessions', async () => {
  await files(async (dir) => {
    let now = 0;
    const reader = new PiCurrentFiles([dir], { now: () => now });
    const a = await reader.view('a');
    const b = await reader.view('b');
    const c = await reader.view('c');
    now += 60_000;
    assert.equal(
      (await reader.view('a'))?.snapshot,
      a?.snapshot,
      'idle time and other pages preserve the body',
    );
    await writeFile(join(dir, 'a.jsonl'), source('a', '更新的上下文'));
    const updated = await reader.view('a');
    assert.notEqual(updated?.snapshot, a?.snapshot, 'file changes invalidate only that page');
    await reader.view('d');
    assert.equal(
      (await reader.view('b'))?.snapshot,
      b?.snapshot,
      'reading and updating a do not move it behind b',
    );
    assert.equal((await reader.view('c'))?.snapshot, c?.snapshot);
    assert.notEqual((await reader.view('a'))?.snapshot, updated?.snapshot, 'fourth page evicted a');
  });
});

test('current file cache bounds aggregate UTF-8 bytes and still reads a body larger than the cache budget', async () => {
  await files(async (dir) => {
    const probe = new PiCurrentFiles([dir]);
    const a = await probe.view('a');
    const b = await probe.view('b');
    const bytes = (view: typeof a) => Buffer.byteLength(JSON.stringify(view?.snapshot));
    const reader = new PiCurrentFiles([dir], { cacheMaxBytes: bytes(a) + bytes(b) - 1 });
    const first = await reader.view('a');
    const second = await reader.view('b');
    assert.equal((await reader.view('b'))?.snapshot, second?.snapshot);
    assert.notEqual(
      (await reader.view('a'))?.snapshot,
      first?.snapshot,
      'UTF-8 byte budget evicts oldest',
    );
    const uncached = new PiCurrentFiles([dir], { cacheMaxBytes: 1 });
    const large = await uncached.view('a');
    assert.equal(large?.state, 'ready', 'cache budget does not truncate or reject valid contexts');
    assert.notEqual((await uncached.view('a'))?.snapshot, large?.snapshot);
  });
});

test('abandoned current file reads stop without invalidating completed caches', async () => {
  await files(async (dir) => {
    const reader = new PiCurrentFiles([dir]);
    const first = await reader.view('a');
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(reader.view('a', undefined, false, abort.signal), { name: 'AbortError' });
    assert.equal((await reader.view('a'))?.snapshot, first?.snapshot);
  });
});

test('current token results retain three session slots FIFO and replace a session version in place', async () => {
  const service = new DetailService();
  const request = { messages: [{ role: 'user', content: '真实的上下文' }] };
  const inaccessible = Object.defineProperty({}, 'messages', {
    enumerable: true,
    get() {
      throw new Error('cached token result must not read the body');
    },
  });
  try {
    const a = await service.currentTokens('a-1', request, null, 'a').promise;
    const b = await service.currentTokens('b-1', request, null, 'b').promise;
    const c = await service.currentTokens('c-1', request, null, 'c').promise;
    assert.deepEqual(await service.currentTokens('a-1', inaccessible, null, 'a').promise, a);
    await service.currentTokens(
      'a-2',
      { messages: [{ role: 'user', content: '更新内容' }] },
      null,
      'a',
    ).promise;
    await service.currentTokens('d-1', request, null, 'd').promise;
    assert.deepEqual(await service.currentTokens('b-1', inaccessible, null, 'b').promise, b);
    assert.deepEqual(await service.currentTokens('c-1', inaccessible, null, 'c').promise, c);
    await assert.rejects(
      service.currentTokens('a-2', inaccessible, null, 'a').promise,
      /cached token result must not read the body/,
    );
  } finally {
    await service.close();
  }
});
