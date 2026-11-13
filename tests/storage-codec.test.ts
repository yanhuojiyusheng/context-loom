import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import {
  decodeJson,
  decodePiEntry,
  decodeRecordResponse,
  encodeJson,
  encodePiEntry,
  encodeRecordResponse,
  jsonHash,
} from '../src/storage-codec.ts';

const piEntry = {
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

test('JSON text is deflated losslessly and hashed over the exact text', () => {
  const text = JSON.stringify(piEntry);
  const encoded = encodeJson(text);
  assert.equal(encoded.hash, createHash('sha256').update(text, 'utf8').digest('hex'));
  assert.equal(encoded.hash, jsonHash(text));
  assert.equal(decodeJson(encoded.body), text);
  assert.ok(encoded.body.length < text.length, 'repetitive text should shrink');
});

test('a pi entry round-trips with unknown fields, unicode and image payloads intact', () => {
  const text = JSON.stringify(piEntry);
  const encoded = encodePiEntry(piEntry);
  assert.equal(encoded.hash, createHash('sha256').update(text).digest('hex'));
  assert.equal(decodeJson(encoded.body), text);
  assert.deepEqual(decodePiEntry(encoded.body), piEntry);
});

test('a pi entry that is not JSON serializable is rejected', () => {
  assert.throws(() => encodePiEntry(undefined), TypeError);
});

test('record responses keep field order and unknown fields in the stored text', () => {
  const response = {
    zeta: 1,
    raw: 'data: [DONE]\n',
    alpha: { second: true, first: false },
    usage: { prompt_tokens: 3, completion_tokens: 4 },
  };
  const encoded = encodeRecordResponse(response, response.raw);
  assert.equal(decodeJson(encoded.response), JSON.stringify(response));
  const decoded = decodeRecordResponse(encoded);
  assert.equal(JSON.stringify(decoded.response), JSON.stringify(response));
});

test('arbitrary JSON responses round-trip, including null, arrays and strings', () => {
  const values: unknown[] = [
    null,
    [],
    [1, 'two', { three: 3 }],
    'plain string',
    'with "quotes" and \\ backslash',
    42,
    true,
    {},
    { '0': 'numeric key first', b: 1, a: 2 },
  ];
  for (const value of values) {
    const encoded = encodeRecordResponse(value, '');
    assert.equal(encoded.rawShared, false);
    assert.deepEqual(decodeRecordResponse(encoded).response, value);
  }
});

test('responses that are not JSON serializable are rejected', () => {
  assert.throws(() => encodeRecordResponse(undefined, ''), TypeError);
});

test('an image-heavy response survives the round trip byte for byte', () => {
  const data = Buffer.from('png-bytes-'.repeat(200_000)).toString('base64');
  const response = { raw: '', message: { content: [{ type: 'image', data }] } };
  const encoded = encodeRecordResponse(response, response.raw);
  assert.ok(encoded.response.length < data.length);
  assert.deepEqual(decodeRecordResponse(encoded).response, response);
});

test('an identical raw and response.raw are stored once and restored in place', () => {
  const raw = 'data: {"delta":"hi"}\n\ndata: [DONE]\n\n';
  const response = { raw, model: 'test-model', complete: true };
  const encoded = encodeRecordResponse(response, raw);
  assert.equal(encoded.rawShared, true);
  assert.equal(encoded.rawResponse, null);
  const decoded = decodeRecordResponse(encoded);
  assert.deepEqual(decoded.response, response);
  assert.equal(decoded.rawResponse, raw);
  assert.equal(JSON.stringify(decoded.response), JSON.stringify(response));
});

test('a differing response.raw and rawResponse are both kept exactly', () => {
  const response = { raw: 'trimmed capture', model: 'test-model' };
  const rawResponse = 'data: {"delta":"full"}\n\ndata: [DONE]\n\n';
  const encoded = encodeRecordResponse(response, rawResponse);
  assert.equal(encoded.rawShared, false);
  assert.ok(encoded.rawResponse instanceof Uint8Array);
  const decoded = decodeRecordResponse(encoded);
  assert.deepEqual(decoded.response, response);
  assert.equal(decoded.rawResponse, rawResponse);
});

test('a missing or non-string raw field never triggers sharing', () => {
  const rawResponse = '{"value":1}';
  const response = { raw: null, other: 'value' };
  const encoded = encodeRecordResponse(response, rawResponse);
  assert.equal(encoded.rawShared, false);
  assert.deepEqual(decodeRecordResponse(encoded), { response, rawResponse: rawResponse });
});

test('user fields that look like storage markers are not interpreted as markers', () => {
  const rawResponse = 'shared-candidate';
  const response = {
    rawShared: true,
    raw_response: null,
    __loom_raw_shared: true,
    raw: 'shared-candidate',
    unrelated: { rawShared: false },
  };
  const encoded = encodeRecordResponse(response, rawResponse);
  assert.equal(encoded.rawShared, true);
  assert.equal(JSON.stringify(decodeRecordResponse(encoded).response), JSON.stringify(response));
});

test('a shared marker without a raw field is reported instead of silently losing data', () => {
  const encoded = {
    response: deflateSync(JSON.stringify({ other: 1 })),
    rawResponse: null,
    rawShared: true,
  };
  assert.throws(() => decodeRecordResponse(encoded), /raw/);
});
