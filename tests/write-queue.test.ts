import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WriteQueue } from '../src/write-queue.ts';

const record = (id: string) => ({ id, createdAt: '2026-01-01', request: { messages: [] } });
const completion = { status: 'complete' as const, response: {}, rawResponse: '' };

test('writes a request before its completion, including after a retry', async () => {
  const calls: string[] = [];
  let attempts = 0;
  const queue = new WriteQueue(
    {
      create(input) {
        calls.push(`create:${input.id}`);
        if (++attempts === 1) throw new Error('busy');
      },
      complete(id) {
        calls.push(`complete:${id}`);
      },
    },
    { retryDelayMs: 0 },
  );
  const request = queue.create(record('a'));
  const end = request.complete(completion);
  assert.equal((await request.done).ok, true);
  assert.equal((await end.done).ok, true);
  assert.deepEqual(calls, ['create:a', 'create:a', 'complete:a']);
  assert.equal(await queue.close(), true);
});

test('capacity includes active writes and uses UTF-8 bytes', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const input = record('中文');
  const size = Buffer.byteLength(JSON.stringify(input));
  const queue = new WriteQueue(
    { create: () => gate, complete() {} },
    { maxItems: 1, maxBytes: size },
  );
  const first = queue.create(input);
  assert.equal(first.accepted, true);
  assert.deepEqual(queue.pending, { items: 1, bytes: size });
  assert.deepEqual(await queue.create(record('b')).done, { ok: false, reason: 'full' });
  release();
  assert.equal((await first.done).ok, true);
  assert.deepEqual(queue.pending, { items: 0, bytes: 0 });
  assert.equal(await queue.close(), true);
  const limited = new WriteQueue({ create() {}, complete() {} }, { maxBytes: size - 1 });
  assert.deepEqual(await limited.create(input).done, { ok: false, reason: 'full' });
});

test('a request repeated as forwardedRequest is serialized once', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const payload = { messages: [{ role: 'user', content: '重复'.repeat(1000) }] };
  const input = {
    id: 'same',
    createdAt: '2026-01-01',
    request: payload,
    forwardedRequest: payload,
  };
  const once = Buffer.byteLength(JSON.stringify({ ...input, forwardedRequest: undefined }));
  let seen: unknown;
  const queue = new WriteQueue(
    {
      create(value) {
        seen = value;
        return gate;
      },
      complete() {},
    },
    { maxBytes: once },
  );
  const ticket = queue.create(input);
  assert.equal(ticket.accepted, true, 'the duplicated payload must not double the queued bytes');
  assert.deepEqual(queue.pending, { items: 1, bytes: once });
  release();
  assert.equal((await ticket.done).ok, true);
  // Storage falls back to `request`, so dropping the identical copy keeps the saved version.
  assert.equal((seen as { forwardedRequest?: unknown }).forwardedRequest, undefined);
  assert.deepEqual((seen as { request: unknown }).request, payload);
  assert.equal(await queue.close(), true);
});

test('a failed creation prevents its response write', async () => {
  let attempts = 0;
  let completions = 0;
  const queue = new WriteQueue(
    {
      create() {
        attempts++;
        throw new Error('disk');
      },
      complete() {
        completions++;
      },
    },
    { maxAttempts: 2, retryDelayMs: 0 },
  );
  const request = queue.create(record('a'));
  const end = request.complete(completion);
  assert.equal((await request.done).ok, false);
  assert.deepEqual(await end.done, { ok: false, reason: 'dependency' });
  assert.equal(attempts, 2);
  assert.equal(completions, 0);
  assert.equal(await queue.close(), true);
});

test('closing drains accepted writes and rejects new writes', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queue = new WriteQueue({ create: () => gate, complete() {} });
  const first = queue.create(record('a'));
  const closing = queue.close(1000);
  assert.deepEqual(await queue.create(record('b')).done, { ok: false, reason: 'closed' });
  release();
  assert.equal(await closing, true);
  assert.equal((await first.done).ok, true);
});

test('timeout discards waiting jobs and reports active write separately', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queue = new WriteQueue({ create: () => gate, complete() {} });
  const first = queue.create(record('a'));
  const second = queue.create(record('b'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await queue.close(1), false);
  assert.deepEqual(await second.done, { ok: false, reason: 'timeout' });
  assert.equal(queue.pending.items, 1);
  release();
  assert.equal((await first.done).ok, true);
  assert.equal(await queue.close(), false);
});

test('queued data and record identifier are isolated from caller mutations', async () => {
  let seenId = '';
  const queue = new WriteQueue({
    create() {},
    complete(id) {
      seenId = id;
    },
  });
  const input = record('original');
  const request = queue.create(input);
  input.id = 'changed';
  const end = request.complete(completion);
  await end.done;
  assert.equal(seenId, 'original');
});
