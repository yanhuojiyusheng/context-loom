import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import {
  decodeJson,
  encodeRecordResponseText,
  jsonHash,
  projectRecordResponse,
} from '../src/storage-codec.ts';

const samplePayload = {
  type: 'message',
  id: 'm1',
  parentId: null,
  timestamp: '2026-01-01T00:00:00.000Z',
  message: {
    role: 'assistant',
    model: 'test-model',
    content: [
      { type: 'text', text: '你好，世界 / hello — \u0000 \u001f' },
      {
        type: 'image',
        data: 'iVBORw0KGgoAAAANSUhEUgAA'.repeat(4096),
        mimeType: 'image/png',
      },
    ],
    usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3 },
  },
  customField: { nested: ['kept', { order: 'z-then-a' }] },
};

test('jsonHash and decodeJson preserve exact UTF-8 JSON text', () => {
  const text = JSON.stringify(samplePayload);
  assert.equal(jsonHash(text), createHash('sha256').update(text, 'utf8').digest('hex'));
  const deflated = deflateSync(text);
  assert.ok(deflated.length < text.length, 'repetitive text should shrink');
  assert.equal(decodeJson(deflated), text);
});

test('encodeRecordResponseText keeps field order, unknown fields, and arbitrary JSON values', () => {
  const response = {
    zeta: 1,
    raw: 'data: [DONE]\n',
    alpha: { second: true, first: false },
    usage: { prompt_tokens: 3, completion_tokens: 4 },
  };
  const encoded = encodeRecordResponseText(JSON.stringify(response), response.raw);
  assert.equal(encoded.rawShared, true);
  assert.equal(encoded.rawResponse, null);
  assert.equal(decodeJson(encoded.response), JSON.stringify(response));

  for (const value of [
    null,
    [],
    [1, 'two', { three: 3 }],
    'plain string',
    'with "quotes" and \\ backslash',
    42,
    true,
    {},
    { '0': 'numeric key first', b: 1, a: 2 },
  ]) {
    const text = JSON.stringify(value);
    const result = encodeRecordResponseText(text, '');
    assert.equal(result.rawShared, false);
    assert.equal(decodeJson(result.response), text);
    assert.equal(result.rawResponse ? decodeJson(result.rawResponse) : null, '');
  }
});

test('encodeRecordResponseText distinguishes shared, differing, null, and non-string raw fields', () => {
  const raw = 'data: {"delta":"hi"}\n\ndata: [DONE]\n\n';
  const shared = encodeRecordResponseText(
    JSON.stringify({ raw, model: 'test-model', complete: true }),
    raw,
  );
  assert.equal(shared.rawShared, true);
  assert.equal(shared.rawResponse, null);

  const differing = encodeRecordResponseText(
    JSON.stringify({ raw: 'trimmed capture', model: 'test-model' }),
    raw,
  );
  assert.equal(differing.rawShared, false);
  assert.equal(differing.rawResponse ? decodeJson(differing.rawResponse) : null, raw);

  const nonString = encodeRecordResponseText(JSON.stringify({ raw: null, other: 'value' }), '{}');
  assert.equal(nonString.rawShared, false);
  assert.equal(nonString.rawResponse ? decodeJson(nonString.rawResponse) : null, '{}');

  const absent = encodeRecordResponseText(JSON.stringify({ raw: '', other: 'value' }), null);
  assert.equal(absent.rawShared, false);
  assert.equal(absent.rawResponse, null);
});

test('projectRecordResponse extracts only model and usage JSON from plain objects', () => {
  assert.deepEqual(
    projectRecordResponse({ model: 'gpt-6.1-terra', usage: { prompt_tokens: 10 } }),
    { model: '"gpt-6.1-terra"', usage: '{"prompt_tokens":10}' },
  );
  assert.deepEqual(projectRecordResponse(null), { model: null, usage: null });
  assert.deepEqual(projectRecordResponse([1, 2]), { model: null, usage: null });
  assert.deepEqual(projectRecordResponse({}), { model: null, usage: null });
});
