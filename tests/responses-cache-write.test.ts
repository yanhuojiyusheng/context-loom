import assert from 'node:assert/strict';
import { test } from 'node:test';
import { snapshotCapturedReply } from '../src/cost.ts';
import { decodeResponse } from '../src/protocol.ts';

const response = {
  object: 'response',
  id: 'resp-cache-write',
  model: 'claude-haiku-4-5',
  status: 'completed',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
  usage: {
    input_tokens: 100,
    output_tokens: 10,
    input_tokens_details: { cached_tokens: 20, cache_write_tokens: 30 },
  },
};

function assertUsage(decoded: ReturnType<typeof decodeResponse>, label: string): void {
  const usage = decoded.usage as Record<string, unknown>;
  assert.equal(usage.prompt_tokens, 100, label);
  assert.equal(usage.completion_tokens, 10, label);
  assert.equal(usage.cache_write_tokens, 30, label);
  assert.deepEqual(
    usage.prompt_tokens_details,
    { cached_tokens: 20, cache_write_tokens: 30 },
    label,
  );
  const snapshot = snapshotCapturedReply('claude-haiku-4-5', decoded.usage, '2026-12-24T01:00:00Z');
  assert.ok(snapshot, label);
  assert.equal(snapshot.provider, 'anthropic', label);
  assert.equal(snapshot.amount, 0.0001395, label);
}

test('Responses cache write usage is preserved for JSON and completed/incomplete SSE', () => {
  assertUsage(decodeResponse(JSON.stringify(response), false), 'JSON');

  const completed = `event: response.completed\ndata: ${JSON.stringify({
    type: 'response.completed',
    response,
  })}\n\n`;
  assertUsage(decodeResponse(completed, true), 'response.completed SSE');

  const incomplete = `event: response.incomplete\ndata: ${JSON.stringify({
    type: 'response.incomplete',
    response: {
      ...response,
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
    },
  })}\n\n`;
  assertUsage(decodeResponse(incomplete, true), 'response.incomplete SSE');
});

test('Responses cache write prefers input_tokens_details and keeps fallback behavior', () => {
  const decodeUsage = (usage: Record<string, unknown>) =>
    decodeResponse(JSON.stringify({ ...response, usage }), false).usage as Record<string, unknown>;

  const detailOnly = decodeUsage({
    input_tokens: 100,
    output_tokens: 10,
    input_tokens_details: { cache_write_tokens: 30 },
  });
  assert.equal(detailOnly.cache_write_tokens, 30);
  assert.deepEqual(detailOnly.prompt_tokens_details, { cache_write_tokens: 30 });

  const detailPriority = decodeUsage({
    input_tokens: 100,
    output_tokens: 10,
    input_tokens_details: { cached_tokens: 20, cache_write_tokens: 30 },
    cache_write_tokens: 7,
    cache_creation_input_tokens: 9,
  });
  assert.equal(detailPriority.cache_write_tokens, 30);
  assert.deepEqual(detailPriority.prompt_tokens_details, {
    cached_tokens: 20,
    cache_write_tokens: 30,
  });

  const topLevelFallback = decodeUsage({
    input_tokens: 100,
    output_tokens: 10,
    input_tokens_details: { cached_tokens: 20 },
    cache_write_tokens: 7,
    cache_creation_input_tokens: 9,
  });
  assert.equal(topLevelFallback.cache_write_tokens, 9);
  assert.deepEqual(topLevelFallback.prompt_tokens_details, { cached_tokens: 20 });
  const topLevelCost = snapshotCapturedReply(
    'claude-haiku-4-5',
    topLevelFallback,
    '2026-12-24T01:00:00Z',
  );
  assert.ok(topLevelCost);
  assert.equal(topLevelCost.provider, 'anthropic');
  assert.equal(topLevelCost.amount, 0.00013425);

  const writeOnlyFallback = decodeUsage({
    input_tokens: 100,
    output_tokens: 10,
    input_tokens_details: { cached_tokens: 20 },
    cache_write_tokens: 7,
  });
  assert.equal(writeOnlyFallback.cache_write_tokens, 7);
  assert.deepEqual(writeOnlyFallback.prompt_tokens_details, { cached_tokens: 20 });
  const writeOnlyCost = snapshotCapturedReply(
    'claude-haiku-4-5',
    writeOnlyFallback,
    '2026-12-24T01:00:00Z',
  );
  assert.ok(writeOnlyCost);
  assert.equal(writeOnlyCost.provider, 'anthropic');
  assert.equal(writeOnlyCost.amount, 0.00013375);

  const creationFallback = decodeUsage({
    input_tokens: 100,
    output_tokens: 10,
    cache_creation_input_tokens: 9,
  });
  assert.equal(creationFallback.cache_write_tokens, 9);
  assert.equal(creationFallback.prompt_tokens_details, undefined);

  const explicitZero = decodeUsage({
    input_tokens: 100,
    output_tokens: 10,
    input_tokens_details: { cached_tokens: 20, cache_write_tokens: 0 },
  });
  assert.equal(explicitZero.cache_write_tokens, 0);
  assert.deepEqual(explicitZero.prompt_tokens_details, {
    cached_tokens: 20,
    cache_write_tokens: 0,
  });
});

test('Responses missing cache_write_tokens stays unknown for JSON and SSE pricing', () => {
  const missingResponse = {
    ...response,
    model: 'gpt-6.2-sol',
    usage: {
      input_tokens: 1_000,
      output_tokens: 10,
      input_tokens_details: { cached_tokens: 400 },
    },
  };
  const assertMissing = (decoded: ReturnType<typeof decodeResponse>, label: string) => {
    const usage = decoded.usage as Record<string, unknown>;
    assert.equal(Object.hasOwn(usage, 'cache_write_tokens'), false, label);
    assert.deepEqual(usage.prompt_tokens_details, { cached_tokens: 400 }, label);
    assert.equal(
      snapshotCapturedReply('gpt-6.2-sol', decoded.usage, '2026-12-24T01:00:00Z'),
      null,
      label,
    );
  };
  assertMissing(decodeResponse(JSON.stringify(missingResponse), false), 'JSON');
  assertMissing(
    decodeResponse(
      `event: response.completed\ndata: ${JSON.stringify({
        type: 'response.completed',
        response: missingResponse,
      })}\n\n`,
      true,
    ),
    'response.completed SSE',
  );
  assertMissing(
    decodeResponse(
      `event: response.incomplete\ndata: ${JSON.stringify({
        type: 'response.incomplete',
        response: {
          ...missingResponse,
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
        },
      })}\n\n`,
      true,
    ),
    'response.incomplete SSE',
  );
});
