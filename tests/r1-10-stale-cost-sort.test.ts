import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Storage } from '../src/storage.ts';

const model = 'workbuddy/deepseek-v4.1-flash';
const usage = (tokens: number) => ({
  prompt_tokens: tokens,
  completion_tokens: 0,
  prompt_tokens_details: { cached_tokens: 0 },
});

function capture(storage: Storage, id: string, sessionId: string, tokens: number) {
  const recordUsage = usage(tokens);
  storage.create({
    id,
    sessionId,
    createdAt: '2026-11-01T00:00:00Z',
    request: { messages: [{ role: 'user', content: id }] },
    summary: { firstUser: id, model },
  });
  storage.complete(id, {
    status: 'complete',
    rawResponse: 'raw',
    response: {
      model,
      usage: {
        input: tokens,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: tokens,
      },
      messages: [{ role: 'assistant', content: 'reply' }],
    },
    summary: { responseModel: model, usage: recordUsage, complete: true },
  });
}

test('legacy cost sort recomputes stale cached rows after a session gains a request', () => {
  const storage = new Storage(':memory:');
  try {
    const drain = () => {
      for (let i = 0; i < 100; i++) if (!storage.refreshHomeCache(10).pending) return;
      assert.fail('home cache did not drain');
    };
    capture(storage, 'a-1', 'a', 500_000);
    capture(storage, 'b-1', 'b', 1_000_000);
    drain();
    storage.listSessionCostTotals();
    capture(storage, 'a-2', 'a', 5_000_000);
    drain();
    for (const direction of ['desc', 'asc'] as const) {
      const summary = storage
        .homeSummaryPage(0, 20, 'cost', direction)
        .rows.map((row) => row.sessionId);
      const plain = storage
        .homeSessionPage(0, 20, 'cost', direction)
        .rows.map((row) => row.sessionId);
      assert.deepEqual(plain, summary, `plain cost ${direction}`);
    }
  } finally {
    storage.close();
  }
});
