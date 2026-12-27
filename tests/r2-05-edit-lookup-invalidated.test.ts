import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AsyncStorage } from '../src/async-storage.ts';
import {
  type CachedProxyEdit,
  ContextEditRuntimeCache,
  type ProxyEditLookup,
} from '../src/server-edit-routes.ts';

function fakeEdit(label: string): CachedProxyEdit {
  return { label } as unknown as CachedProxyEdit;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('ContextEditRuntimeCache reports a skipped lookup when the session is invalidated mid-read', async () => {
  const pending = deferred<CachedProxyEdit | undefined>();
  const fresh = fakeEdit('fresh');
  let calls = 0;
  let invalidateSession = () => {};
  const storage = {
    getActiveContextEditForProxy: async () => {
      calls++;
      if (calls === 1) {
        invalidateSession();
        return pending.promise;
      }
      return fresh;
    },
  } as unknown as AsyncStorage;
  const cache = new ContextEditRuntimeCache(storage);
  invalidateSession = () => cache.invalidateSession('session-1');

  const staleLookup = cache.lookupForProxy('session-1');
  pending.resolve(fakeEdit('stale'));
  const result: ProxyEditLookup = await staleLookup;
  assert.equal(result.kind, 'skipped');
  assert.equal(
    result.kind === 'skipped' ? result.skippedReason : undefined,
    'context edit changed during lookup',
  );
  assert.equal(await cache.getForProxy('session-1'), fresh);
  assert.equal(calls, 2);
});

test('ContextEditRuntimeCache reports a skipped lookup when all sessions are invalidated mid-read', async () => {
  const pending = deferred<CachedProxyEdit | undefined>();
  let invalidateAll = () => {};
  const storage = {
    getActiveContextEditForProxy: async () => {
      invalidateAll();
      return pending.promise;
    },
  } as unknown as AsyncStorage;
  const cache = new ContextEditRuntimeCache(storage);
  invalidateAll = () => cache.invalidateAll();

  const lookup = cache.lookupForProxy('session-2');
  pending.resolve(fakeEdit('stale'));
  const result = await lookup;
  assert.equal(result.kind, 'skipped');
  assert.equal(
    result.kind === 'skipped' ? result.skippedReason : undefined,
    'context edit changed during lookup',
  );
});
