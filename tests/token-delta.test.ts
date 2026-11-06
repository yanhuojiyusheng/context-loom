import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inferPiUserTokenDeltas, inferUserTokenDelta } from '../src/token-delta.ts';

const first = { role: 'user', content: 'first' };
const reply = { role: 'assistant', content: 'hello' };
const next = { role: 'user', content: 'next' };
const previous = {
  sessionId: 's',
  request: { model: 'route', messages: [first], tools: [] },
  response: { model: 'unknown', complete: true, messages: [reply], usage: { prompt_tokens: 100 } },
};
const current = {
  sessionId: 's',
  request: { model: 'route', messages: [first, reply, next], tools: [] },
  response: { model: 'unknown', complete: true, messages: [], usage: { prompt_tokens: 131 } },
};
test('pi deltas require contiguous messages, matching model, and complete usage', () => {
  const entry = (message: Record<string, unknown>) => ({
    sourceEntry: { type: 'message' },
    messages: [message],
  });
  const before = entry({
    role: 'assistant',
    model: 'unknown',
    content: 'hello',
    usage: { input: 10, cacheRead: 90, cacheWrite: 0 },
  });
  const user = entry({ role: 'user', content: 'next' });
  const after = entry({
    role: 'assistant',
    model: 'unknown',
    content: 'answer',
    usage: { input: 41, cacheRead: 90, cacheWrite: 0 },
  });
  assert.deepEqual(inferPiUserTokenDeltas([before, user, after]), { 1: 30 });
  assert.deepEqual(
    inferPiUserTokenDeltas([
      before,
      { sourceEntry: { type: 'compaction' }, messages: [] },
      user,
      after,
    ]),
    {},
  );
  assert.deepEqual(
    inferPiUserTokenDeltas([before, user, entry({ ...after.messages[0], model: 'other' })]),
    {},
  );
  assert.deepEqual(
    inferPiUserTokenDeltas([before, user, entry({ ...after.messages[0], usage: { input: 41 } })]),
    {},
  );
});

test('inferred deltas compare forwarded requests rather than received requests', () => {
  const forwardedPrevious = {
    ...previous,
    forwardedRequest: {
      ...previous.request,
      messages: [first, { role: 'assistant', content: 'edited' }],
    },
  };
  const forwardedCurrent = { ...current, forwardedRequest: current.request };
  assert.equal(inferUserTokenDelta(forwardedPrevious, forwardedCurrent), undefined);
  assert.deepEqual(
    inferUserTokenDelta(
      {
        ...previous,
        request: { ...previous.request, messages: [] },
        forwardedRequest: previous.request,
      },
      {
        ...current,
        request: { ...current.request, messages: [] },
        forwardedRequest: current.request,
      },
    ),
    { index: 2, tokens: 30 },
  );
});

test('infer new user tokens only from aligned captured requests', () => {
  assert.deepEqual(inferUserTokenDelta(previous, current), { index: 2, tokens: 30 });
  assert.equal(
    inferUserTokenDelta(previous, {
      ...current,
      response: { ...current.response, model: 'different' },
    }),
    undefined,
  );
  assert.equal(
    inferUserTokenDelta(previous, {
      ...current,
      request: { ...current.request, tools: ['changed'] },
    }),
    undefined,
  );
  assert.equal(
    inferUserTokenDelta(previous, {
      ...current,
      request: { ...current.request, messages: [first, next] },
    }),
    undefined,
  );
  assert.equal(
    inferUserTokenDelta(previous, {
      ...current,
      response: { ...current.response, usage: { prompt_tokens: 1 } },
    }),
    undefined,
  );
});
