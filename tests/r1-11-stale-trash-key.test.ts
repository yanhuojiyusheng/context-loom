import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Storage } from '../src/storage.ts';

const sessionId = 'sess-dual';
const model = 'test-model';
const usage = {
  prompt_tokens: 1,
  completion_tokens: 0,
  prompt_tokens_details: { cached_tokens: 0 },
};

function fixture() {
  const storage = new Storage(':memory:');
  const drain = () => {
    for (let i = 0; i < 100; i++) if (!storage.refreshHomeCache(10).pending) return;
    assert.fail('home cache did not drain');
  };
  const trashKeys = () =>
    storage
      .homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash')
      .rows.map((row) => row.key)
      .sort();
  return { storage, drain, trashKeys };
}

test('stale explicit trash key does not fall back to another row of the same session', () => {
  const { storage, drain, trashKeys } = fixture();
  storage.create({
    id: 'req-1',
    sessionId,
    createdAt: '2026-11-01T00:00:00Z',
    request: { messages: [{ role: 'user', content: 'hello' }] },
    summary: { firstUser: 'hello', model },
  });
  storage.complete('req-1', {
    status: 'complete',
    rawResponse: 'raw',
    response: {
      model,
      usage: {
        input: 1,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1,
      },
      messages: [{ role: 'assistant', content: 'reply' }],
    },
    summary: { responseModel: model, usage, complete: true },
  });
  drain();
  storage.deleteHomeSessions([{ sessionId, key: `session:${sessionId}` }]);
  drain();
  storage.putPiSource({
    id: 'S1',
    sessionId,
    path: '/tmp/pi-s1',
    root: '/',
    identity: 'pi-s1',
    status: 'available',
  });
  drain();
  storage.deleteHomeSessions([{ sessionId, sourceId: 'S1', key: `session:${sessionId}` }]);
  drain();
  assert.deepEqual(trashKeys(), [`session:${sessionId}`, 'source:S1']);
  assert.deepEqual(storage.listTrashedSessions([{ sessionId }]), []);
  assert.equal(storage.getTrashedSession({ sessionId }), undefined);

  const staleTarget = { sessionId, sourceId: null, key: `session:${sessionId}` };
  assert.equal(storage.listTrashedSessions([staleTarget]).length, 1);
  const first = storage.purgeTrashedSessions([staleTarget]);
  drain();
  assert.deepEqual(first.purged, [`session:${sessionId}`]);
  assert.deepEqual(trashKeys(), ['source:S1']);

  const second = storage.purgeTrashedSessions([staleTarget]);
  drain();
  assert.deepEqual(second.purged, []);
  assert.deepEqual(trashKeys(), ['source:S1']);
  assert.equal(storage.listTrashedSessions([staleTarget]).length, 0);
  assert.equal(storage.getTrashedSession(staleTarget), undefined);
});
