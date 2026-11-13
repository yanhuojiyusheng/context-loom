import assert from 'node:assert/strict';
import { test } from 'node:test';
import { snapshotPiReply } from '../src/cost.ts';
import { projectedPiMessage, projectPiEntry } from '../src/pi-entry-projection.ts';

const timestamp = '2026-11-01T01:00:00Z';

function assistant(usage: unknown, extra: Record<string, unknown> = {}) {
  return {
    type: 'message',
    message: { role: 'assistant', model: 'deepseek-flash', usage, ...extra },
  };
}

/** The row values a SQLite bind would hand back: numbers stay numbers, null stays null. */
function projected(entry: unknown) {
  return projectedPiMessage(projectPiEntry(entry));
}

test('a numeric usage projects to the same cost as the original message', () => {
  const raw = assistant({
    input: 1_000_000,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 1_000_000,
  });
  const fields = projectPiEntry(raw);
  assert.equal(fields.role, 'assistant');
  assert.equal(fields.model, 'deepseek-flash');
  assert.equal(fields.input, 1_000_000);
  assert.equal(fields.output, 0);
  assert.equal(fields.cacheRead, 0);
  assert.equal(fields.cacheWrite, 0);
  assert.equal(fields.totalTokens, 1_000_000);
  assert.equal(fields.hasCacheWrite1h, 0);

  const original = snapshotPiReply(raw.message, timestamp);
  const rebuilt = snapshotPiReply(projected(raw), timestamp);
  assert.ok(original);
  assert.deepEqual(rebuilt, original);
  assert.equal(rebuilt?.amount, 0.15);
});

test('a valid cacheWrite1h survives the projection and keeps its price', () => {
  const raw = assistant({ input: 10, output: 2, cacheRead: 3, cacheWrite: 4, cacheWrite1h: 1 });
  const fields = projectPiEntry(raw);
  assert.equal(fields.cacheWrite1h, 1);
  assert.equal(fields.hasCacheWrite1h, 1);

  const message = projected(raw);
  assert.equal((message.usage as Record<string, unknown>).cacheWrite1h, 1);
  assert.deepEqual(snapshotPiReply(message, timestamp), snapshotPiReply(raw.message, timestamp));
});

test('a missing cacheWrite1h stays absent instead of becoming a rejected field', () => {
  const raw = assistant({ input: 10, output: 2, cacheRead: 3, cacheWrite: 4 });
  const fields = projectPiEntry(raw);
  assert.equal(fields.hasCacheWrite1h, 0);
  assert.equal(fields.cacheWrite1h, null);

  const usage = projected(raw).usage as Record<string, unknown>;
  assert.equal('cacheWrite1h' in usage, false);
  assert.deepEqual(
    snapshotPiReply(projected(raw), timestamp),
    snapshotPiReply(raw.message, timestamp),
  );
});

test('usage fields that are missing or null project to NULL and stay unpriced', () => {
  const missing = assistant({ input: 10, output: 2, cacheRead: 3 });
  const fields = projectPiEntry(missing);
  assert.equal(fields.cacheWrite, null);
  assert.equal(fields.input, 10);
  assert.equal(snapshotPiReply(projected(missing), timestamp), null);
  assert.equal(snapshotPiReply(missing.message, timestamp), null);

  const nulled = assistant({
    input: 10,
    output: 2,
    cacheRead: 3,
    cacheWrite: null,
    cacheWrite1h: null,
  });
  const nullFields = projectPiEntry(nulled);
  assert.equal(nullFields.cacheWrite, null);
  // Present-but-null is a present field: the flag is 1 and the NULL value must still be rejected.
  assert.equal(nullFields.hasCacheWrite1h, 1);
  assert.equal(nullFields.cacheWrite1h, null);
  assert.equal(snapshotPiReply(projected(nulled), timestamp), null);
  assert.equal(snapshotPiReply(nulled.message, timestamp), null);
});

test('boolean usage values keep their JSON type and are never priced as numbers', () => {
  const raw = assistant({ input: 10, output: 2, cacheRead: 3, cacheWrite: 4, cacheWrite1h: true });
  const fields = projectPiEntry(raw);
  // 'true' is TEXT, so `typeof(input_tokens) IN ('integer', 'real')` and the numeric cost check
  // both behave exactly like the original boolean value instead of turning it into 1.
  assert.equal(fields.cacheWrite1h, 'true');
  assert.equal(typeof fields.cacheWrite1h, 'string');
  assert.equal(fields.hasCacheWrite1h, 1);
  assert.equal(snapshotPiReply(projected(raw), timestamp), null);
  assert.equal(snapshotPiReply(raw.message, timestamp), null);

  const booleanInput = assistant({ input: true, output: 2, cacheRead: 3, cacheWrite: 4 });
  const inputFields = projectPiEntry(booleanInput);
  assert.equal(inputFields.input, 'true');
  assert.equal(snapshotPiReply(projected(booleanInput), timestamp), null);
  assert.equal(snapshotPiReply(booleanInput.message, timestamp), null);
});

test('string, array and object usage values keep the same rejection as the original', () => {
  const stringly = assistant({ input: '10', output: 2, cacheRead: 3, cacheWrite: 4 });
  assert.equal(projectPiEntry(stringly).input, '10');
  assert.equal(snapshotPiReply(projected(stringly), timestamp), null);
  assert.equal(snapshotPiReply(stringly.message, timestamp), null);

  const arrayUsage = assistant([10, 2, 3, 4]);
  const arrayFields = projectPiEntry(arrayUsage);
  assert.equal(arrayFields.input, null);
  assert.equal(arrayFields.hasCacheWrite1h, 0);
  assert.equal(snapshotPiReply(projected(arrayUsage), timestamp), null);
  assert.equal(snapshotPiReply(arrayUsage.message, timestamp), null);

  const objectUsage = { ...assistant({}) } as Record<string, unknown>;
  (objectUsage.message as Record<string, unknown>).usage = { input: 10 };
  const objectFields = projectPiEntry(objectUsage);
  assert.equal(objectFields.input, 10);
  assert.equal(objectFields.cacheWrite, null);

  const nested = assistant({ input: { tokens: 10 }, output: 2, cacheRead: 3, cacheWrite: 4 });
  const nestedFields = projectPiEntry(nested);
  assert.equal(nestedFields.input, '{"tokens":10}');
  assert.equal(typeof nestedFields.input, 'string');
  assert.equal(snapshotPiReply(projected(nested), timestamp), null);
  assert.equal(snapshotPiReply(nested.message, timestamp), null);
});

test('a message without usage projects all usage columns to NULL', () => {
  const fields = projectPiEntry({ type: 'message', message: { role: 'user', content: 'hi' } });
  assert.equal(fields.role, 'user');
  assert.equal(fields.input, null);
  assert.equal(fields.output, null);
  assert.equal(fields.cacheRead, null);
  assert.equal(fields.cacheWrite, null);
  assert.equal(fields.cacheWrite1h, null);
  assert.equal(fields.hasCacheWrite1h, 0);
  assert.equal(fields.totalTokens, null);
  assert.equal(fields.responseModel, null);
  assert.equal(fields.responseId, null);
  assert.equal(fields.name, null);
});

test('preview truncates by Unicode character and keeps SQLite substr semantics', () => {
  const long = '😀'.repeat(1001);
  const fields = projectPiEntry({ type: 'message', message: { role: 'user', content: long } });
  assert.equal(Array.from(fields.preview ?? '').length, 1000);
  assert.equal(fields.preview, '😀'.repeat(1000));

  const short = 'a😀b';
  assert.equal(projectPiEntry({ message: { content: short } }).preview, short);

  const text = `${'字'.repeat(999)}😀尾`;
  const fromBlock = projectPiEntry({ message: { content: [{ type: 'text', text }] } });
  assert.equal(fromBlock.preview, `${'字'.repeat(999)}😀`);
  assert.equal(Array.from(fromBlock.preview ?? '').length, 1000);
  assert.equal(fromBlock.firstText, `${'字'.repeat(999)}😀`);
});

test('firstText falls back to a string content and ignores non-text blocks', () => {
  assert.equal(projectPiEntry({ message: { content: 'plain title' } }).firstText, 'plain title');
  assert.equal(
    projectPiEntry({ message: { content: 'plan'.repeat(400) } }).firstText?.length,
    1000,
  );
  assert.equal(projectPiEntry({ message: { content: [{ type: 'image' }] } }).firstText, null);
  assert.equal(projectPiEntry({ message: { content: { text: 'x' } } }).firstText, null);
  assert.equal(projectPiEntry({ message: { content: ['x'] } }).firstText, null);
});

test('non-string roles and models are stored as JSON text, not dropped', () => {
  const raw = { type: 'message', message: { role: 7, model: true, responseId: { id: 'r1' } } };
  const fields = projectPiEntry(raw);
  assert.equal(fields.role, 7);
  assert.equal(fields.model, 'true');
  assert.equal(fields.responseId, '{"id":"r1"}');
  assert.equal(snapshotPiReply(projected(raw), timestamp), null);
});

test('non-string response metadata never becomes a price override or a matching identity', () => {
  const raw = assistant(
    { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
    { responseModel: { route: 'unknown' }, responseId: { id: 'r1' } },
  );
  assert.ok(snapshotPiReply(raw.message, timestamp));
  assert.deepEqual(
    snapshotPiReply(projected(raw), timestamp),
    snapshotPiReply(raw.message, timestamp),
  );
  assert.equal(projected(raw).responseId, null);
  const valid = assistant({}, { responseModel: 'deepseek-flash', responseId: '{"id":"r1"}' });
  assert.equal(projected(valid).responseId, '{"id":"r1"}');
});

test('a malformed entry projects to empty columns like json_extract on a wrong path', () => {
  for (const raw of [
    null,
    undefined,
    'text',
    42,
    [],
    { message: [] },
    { message: { usage: 'x' } },
  ]) {
    const fields = projectPiEntry(raw);
    assert.equal(fields.role, null);
    assert.equal(fields.firstText, null);
    assert.equal(fields.preview, null);
    assert.equal(fields.input, null);
    assert.equal(fields.hasCacheWrite1h, 0);
  }
});
