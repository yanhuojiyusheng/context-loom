import assert from 'node:assert/strict';
import { test } from 'node:test';
import { piCurrentRequest } from '../src/pi-current-context.ts';
import { canonicalPiMessage } from '../src/pi-reconstructed.ts';
import { hasReasoning, needsThinkingBackfill } from '../src/pi-thinking.ts';
import { inferPiUserTokenDeltas } from '../src/token-delta.ts';
import { countTokens, requestTokens } from '../src/tokens.ts';

const signature = JSON.stringify({
  type: 'reasoning',
  id: 'rs-1',
  encrypted_content: 'opaque'.repeat(1000),
});
const message = {
  role: 'assistant',
  content: [{ type: 'thinking', thinking: 'Readable summary', thinkingSignature: signature }],
};

test('native signed thinking keeps readable counts and unknown state', () => {
  const result = requestTokens({ messages: [message] }, null);
  assert.equal(result.estimated, countTokens('Readable summary'));
  assert.deepEqual(result.unknownReasoning, ['messages[0].content[0]']);
});

test('Pi current and reconstructed adapters retain signature uncertainty without counting it twice', () => {
  const original = JSON.stringify(message);
  const canonical = canonicalPiMessage(message);
  assert.deepEqual(canonicalPiMessage(canonical), canonical);
  const current = piCurrentRequest({
    capturedAt: '2026-01-01T00:00:00Z',
    systemPrompt: '',
    messages: [message],
    tools: [],
    branchId: 'leaf',
    model: null,
    thinkingLevel: null,
  });
  for (const request of [{ messages: [canonical], tools: [] }, current]) {
    const result = requestTokens(request, null);
    assert.equal(result.units['messages[0].reasoning_content'], countTokens('Readable summary'));
    assert.equal(result.estimated, countTokens('Readable summary') + countTokens('[]'));
    assert.deepEqual(result.unknownReasoning, ['messages[0].reasoning_details[0]']);
    assert.match(JSON.stringify(request), /opaque/);
  }
  assert.equal(JSON.stringify(message), original);
});

test('Pi plain reasoning field markers are metadata rather than unknown encrypted state', () => {
  for (const field of ['reasoning', 'reasoning_content', 'reasoning_text']) {
    const native = {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'Readable summary', thinkingSignature: field }],
    };
    for (const item of [native, canonicalPiMessage(native)]) {
      const result = requestTokens({ messages: [item] }, null);
      assert.equal(result.estimated, countTokens('Readable summary'));
      assert.equal(result.unknownReasoning, undefined);
    }
  }
});

test('captured encrypted state prevents a false missing-thinking backfill', () => {
  const captured = {
    role: 'assistant',
    reasoning_details: [{ type: 'reasoning.encrypted', data: 'opaque' }],
    tool_calls: [{ id: 'call-1' }],
  };
  assert.equal(hasReasoning(captured), true);
  assert.equal(needsThinkingBackfill([captured]), false);
});

test('native signed reasoning prevents assigning unexplained usage to the user', () => {
  const entry = (value: Record<string, unknown>) => ({
    sourceEntry: { type: 'message' },
    messages: [value],
  });
  const result = inferPiUserTokenDeltas([
    entry({ ...message, model: 'model', usage: { input: 100, cacheRead: 0, cacheWrite: 0 } }),
    entry({ role: 'user', content: 'next' }),
    entry({
      role: 'assistant',
      model: 'model',
      content: 'answer',
      usage: { input: 10000, cacheRead: 0, cacheWrite: 0 },
    }),
  ]);
  assert.deepEqual(result, {});
});
