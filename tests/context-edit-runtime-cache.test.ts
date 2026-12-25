import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AsyncStorage } from '../src/async-storage.ts';
import { type CachedProxyEdit, ContextEditRuntimeCache } from '../src/server-edit-routes.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fakeEdit(label: string): CachedProxyEdit {
  return { label } as unknown as CachedProxyEdit;
}

test('ContextEditRuntimeCache drops a stale in-flight read after session invalidation', async () => {
  const pending = deferred<CachedProxyEdit | undefined>();
  const fresh = fakeEdit('fresh');
  let calls = 0;
  const storage = {
    getActiveContextEditForProxy: async () => {
      calls++;
      return calls === 1 ? pending.promise : fresh;
    },
  } as unknown as AsyncStorage;
  const cache = new ContextEditRuntimeCache(storage);
  const staleRead = cache.getForProxy('session-1');
  cache.invalidateSession('session-1');
  pending.resolve(fakeEdit('stale'));
  assert.equal(await staleRead, undefined);
  assert.equal(calls, 1);
  assert.equal(await cache.getForProxy('session-1'), fresh);
  assert.equal(calls, 2);
  assert.equal(await cache.getForProxy('session-1'), fresh);
  assert.equal(calls, 2);
});

test('ContextEditRuntimeCache keeps an in-flight read when another session is invalidated', async () => {
  const pending = deferred<CachedProxyEdit | undefined>();
  const fresh = fakeEdit('fresh');
  let calls = 0;
  const storage = {
    getActiveContextEditForProxy: async () => {
      calls++;
      return calls === 1 ? pending.promise : fresh;
    },
  } as unknown as AsyncStorage;
  const cache = new ContextEditRuntimeCache(storage);
  const inFlight = cache.getForProxy('session-2');
  cache.invalidateSession('session-1');
  pending.resolve(fresh);
  assert.equal(await inFlight, fresh);
  assert.equal(await cache.getForProxy('session-2'), fresh);
  assert.equal(calls, 1);
});

test('ContextEditRuntimeCache drops an in-flight read after invalidateAll', async () => {
  const pending = deferred<CachedProxyEdit | undefined>();
  const afterAll = fakeEdit('after-all');
  let calls = 0;
  const storage = {
    getActiveContextEditForProxy: async () => {
      calls++;
      return calls === 1 ? pending.promise : afterAll;
    },
  } as unknown as AsyncStorage;
  const cache = new ContextEditRuntimeCache(storage);
  const staleRead = cache.getForProxy('session-2');
  cache.invalidateAll();
  pending.resolve(fakeEdit('stale'));
  assert.equal(await staleRead, undefined);
  assert.equal(await cache.getForProxy('session-2'), afterAll);
});
