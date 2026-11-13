import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { decodeJson } from '../src/storage-codec.ts';
import { type LegacyRecordRow, migrateRecordRow } from '../src/storage-migration-records.ts';

function legacyRow(patch: Partial<LegacyRecordRow> = {}): LegacyRecordRow {
  return {
    id: 'r1',
    session_id: 's1',
    branch_id: 'b1',
    created_at: '2026-11-01T01:02:03.000Z',
    status: 'complete',
    error: null,
    summary: '{"title":"会话","unknownSummaryField":1}',
    request: '{"model":"gpt-test","messages":[]}',
    forwarded_request: '{"model":"gpt-test","messages":[{"a":1}]}',
    response: null,
    raw_response: null,
    question: '{"turn":3}',
    ...patch,
  };
}

test('旧响应文本按原样压缩，不重新序列化空格与字段顺序', () => {
  const text =
    '{ "zeta" : 1,\n  "raw" : "data: [DONE]\\n\\n",\n  "alpha": {"second": true, "first": false}\n}';
  const row = migrateRecordRow(
    legacyRow({
      response: text,
      raw_response: deflateSync('data: [DONE]\n\n'),
    }),
  );
  assert.ok(row.response instanceof Uint8Array);
  assert.equal(decodeJson(row.response), text);
  assert.equal(row.raw_shared, 1);
  assert.equal(row.raw_response, null);
});

test('任意 JSON 响应（null/数组/字符串/自定义字段）都能迁移并保持原文', () => {
  const texts = [
    'null',
    '[]',
    '[1, "two", {"three": 3}]',
    '"plain string"',
    '42',
    'true',
    '{}',
    '{"0":"numeric key first","b":1,"a":2}',
  ];
  for (const text of texts) {
    const row = migrateRecordRow(legacyRow({ response: text }));
    assert.ok(row.response instanceof Uint8Array);
    assert.equal(decodeJson(row.response), text);
    assert.equal(row.raw_shared, 0);
    assert.equal(row.raw_response, null);
    assert.equal(row.response_model, null);
    assert.equal(row.response_usage, null);
  }
});

test('未知字段顺序与非字符串 raw 不触发共享，原始流单独保留', () => {
  const text = '{"raw":null,"zzz":[1,2],"aaa":{"deep":true}}';
  const stream = '{"value":1}';
  const row = migrateRecordRow(legacyRow({ response: text, raw_response: deflateSync(stream) }));
  assert.equal(decodeJson(row.response!), text);
  assert.equal(row.raw_shared, 0);
  assert.equal(decodeJson(row.raw_response!), stream);
});

test('字符级不同的 raw 与 response.raw 两份都保留', () => {
  const response = { raw: 'trimmed capture', model: 'test-model' };
  const stream = 'data: {"delta":"full"}\n\ndata: [DONE]\n\n';
  const row = migrateRecordRow(
    legacyRow({ response: JSON.stringify(response), raw_response: deflateSync(stream) }),
  );
  assert.equal(row.raw_shared, 0);
  assert.equal(decodeJson(row.response!), JSON.stringify(response));
  assert.equal(decodeJson(row.raw_response!), stream);
});

test('response 为 NULL 的未完成记录保留原始流，不变成空串', () => {
  const stream = 'data: {"delta":"partial"}';
  const row = migrateRecordRow(legacyRow({ response: null, raw_response: deflateSync(stream) }));
  assert.equal(row.response, null);
  assert.equal(row.raw_shared, 0);
  assert.equal(decodeJson(row.raw_response!), stream);
  assert.equal(row.response_model, null);
  assert.equal(row.response_usage, null);
});

test('缺少原始流的响应保持 raw_response 为 NULL', () => {
  const row = migrateRecordRow(legacyRow({ response: '{"model":"m","raw":""}' }));
  assert.equal(row.raw_shared, 0);
  assert.equal(row.raw_response, null);
  assert.equal(decodeJson(row.response!), '{"model":"m","raw":""}');
});

test('空字符串原始流按逐字相同折叠，缺失原始流仍为 NULL', () => {
  const empty = migrateRecordRow(
    legacyRow({ response: '{"raw":"","other":1}', raw_response: deflateSync('') }),
  );
  assert.equal(empty.raw_shared, 1);
  assert.equal(empty.raw_response, null);
  assert.equal(decodeJson(empty.response!), '{"raw":"","other":1}');

  const missing = migrateRecordRow(legacyRow({ response: '{"raw":"","other":1}' }));
  assert.equal(missing.raw_shared, 0);
  assert.equal(missing.raw_response, null);
  assert.equal(decodeJson(missing.response!), '{"raw":"","other":1}');
});

test('model 与 usage 投影保留原值类型和缺失语义', () => {
  const text =
    '{"model":"deepseek-flash","usage":{"prompt_tokens":10,"completion_tokens":2,"nested":{"z":1,"a":2}}}';
  const row = migrateRecordRow(legacyRow({ response: text }));
  assert.equal(row.response_model, '"deepseek-flash"');
  assert.equal(
    row.response_usage,
    '{"prompt_tokens":10,"completion_tokens":2,"nested":{"z":1,"a":2}}',
  );

  const missing = migrateRecordRow(legacyRow({ response: '{"raw":""}' }));
  assert.equal(missing.response_model, null);
  assert.equal(missing.response_usage, null);

  const explicitNull = migrateRecordRow(legacyRow({ response: '{"model":null,"usage":null}' }));
  assert.equal(explicitNull.response_model, 'null');
  assert.equal(explicitNull.response_usage, 'null');
});

test('非对象的响应没有 model/usage 投影', () => {
  const row = migrateRecordRow(legacyRow({ response: '[{"model":"m","usage":{}}]' }));
  assert.equal(row.response_model, null);
  assert.equal(row.response_usage, null);
});

test('其余列逐字段原样保持，缺 question 的旧行迁移为 NULL', () => {
  const source = legacyRow({ response: '{"raw":"x"}', raw_response: deflateSync('x') });
  const row = migrateRecordRow(source);
  for (const field of [
    'id',
    'session_id',
    'branch_id',
    'created_at',
    'status',
    'error',
    'summary',
    'request',
    'forwarded_request',
    'question',
  ] as const) {
    assert.equal(row[field], source[field], field);
  }

  const withoutQuestion = legacyRow({ response: '{"raw":"x"}' });
  delete withoutQuestion.question;
  assert.equal(migrateRecordRow(withoutQuestion).question, null);
});

test('无效 JSON 响应与损坏的原始流直接报错', () => {
  assert.throws(() => migrateRecordRow(legacyRow({ response: '{"broken":' })));
  assert.throws(() =>
    migrateRecordRow(
      legacyRow({ response: '{"raw":""}', raw_response: new Uint8Array([1, 2, 3]) }),
    ),
  );
});
