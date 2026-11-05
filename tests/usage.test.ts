import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeResponse } from '../src/protocol.ts';

test('response model and ID are extracted from streaming and JSON responses', () => {
  for (const streaming of [false, true]) {
    const payload = JSON.stringify({ id: 'response-123', model: 'actual-model', choices: [] });
    const result = decodeResponse(
      streaming ? `data: ${payload}\n\ndata: [DONE]\n\n` : payload,
      streaming,
    );
    assert.equal(result.responseId, 'response-123');
    assert.equal(result.model, 'actual-model');
  }
});

test('response usage is preserved from a final choices-empty stream event and JSON response', () => {
  const usage = {
    prompt_tokens: 100,
    completion_tokens: 20,
    prompt_tokens_details: { cached_tokens: 75 },
  };
  const raw = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hello' } }], usage: null })}`,
    `data: ${JSON.stringify({ choices: [], usage })}`,
    'data: [DONE]',
    '',
  ].join('\n\n');
  const streamed = decodeResponse(raw, true);
  assert.equal(streamed.complete, true);
  assert.deepEqual(streamed.usage, usage);
  const json = decodeResponse(
    JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hello' } }], usage }),
    false,
  );
  assert.deepEqual(json.usage, usage);
  assert.equal(decodeResponse('data: [DONE]\n\n', true).usage, null);
});
