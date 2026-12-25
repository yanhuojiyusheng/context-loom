import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StorageDeadlineError } from '../src/storage-errors.ts';
import { defaultWriteQueueLimits, WriteQueue } from '../src/write-queue.ts';

const record = (id: string) => ({ id, createdAt: '2026-01-01', request: { messages: [] } });
const completion = { status: 'complete' as const, response: {}, rawResponse: '' };
/** Shaped like the error node:sqlite throws when another connection holds the write lock. */
const locked = () =>
  Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });

test('writes a request before its completion, including after a retry', async () => {
  const calls: string[] = [];
  let attempts = 0;
  const queue = new WriteQueue(
    {
      create(input) {
        calls.push(`create:${input.id}`);
        if (++attempts === 1) throw locked();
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

test('transient locks use the deadline budget rather than stopping at three attempts', async () => {
  let attempts = 0;
  const queue = new WriteQueue(
    {
      create() {
        if (++attempts <= 4) throw locked();
      },
      complete() {},
    },
    { deadlineMs: 2000, retryDelayMs: 1 },
  );
  assert.deepEqual(await queue.create(record('eventually-unlocked')).done, { ok: true });
  assert.equal(attempts, 5);
  assert.equal(queue.stats.failed, 0);
  await queue.close();
});

test('capacity includes active writes and reports the limit that rejected the item', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const input = record('中文');
  const size = Buffer.byteLength(JSON.stringify(input));
  const rejected = record('b');
  const rejectedSize = Buffer.byteLength(JSON.stringify(rejected));
  const queue = new WriteQueue(
    { create: () => gate, complete() {} },
    { maxItems: 1, maxBytes: size + rejectedSize },
  );
  const first = queue.create(input);
  assert.equal(first.accepted, true);
  assert.deepEqual(queue.pending, { items: 1, bytes: size });
  // The item limit fires even though the bytes would have fit.
  assert.deepEqual(await queue.create(rejected).done, {
    ok: false,
    reason: 'full',
    limit: 'items',
    pendingItems: 1,
    pendingBytes: size,
    limitItems: 1,
    limitBytes: size + rejectedSize,
    writeBytes: rejectedSize,
  });
  release();
  assert.equal((await first.done).ok, true);
  assert.deepEqual(queue.pending, { items: 0, bytes: 0 });
  assert.equal(await queue.close(), true);

  const tight = new WriteQueue({ create() {}, complete() {} }, { maxBytes: size - 1 });
  assert.deepEqual(await tight.create(input).done, {
    ok: false,
    reason: 'full',
    limit: 'bytes',
    pendingItems: 0,
    pendingBytes: 0,
    limitItems: defaultWriteQueueLimits.maxItems,
    limitBytes: size - 1,
    writeBytes: size,
  });
  // Items are checked first when both limits are exceeded.
  const both = new WriteQueue({ create() {}, complete() {} }, { maxItems: 0, maxBytes: 0 });
  assert.equal(((await both.create(record('c')).done) as { limit?: string }).limit, 'items');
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

test('a completion whose rawResponse matches response.raw is serialized once', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const raw = 'data: {"delta":"重复"}\n\n'.repeat(500);
  const input = {
    status: 'complete' as const,
    response: { raw, messages: [{ role: 'assistant', content: 'ok' }] },
    rawResponse: raw,
  };
  const once = Buffer.byteLength(JSON.stringify({ ...input, rawResponse: undefined }));
  let seen: unknown;
  const queue = new WriteQueue(
    {
      create() {},
      complete(_id, value) {
        seen = value;
        return gate;
      },
    },
    { maxBytes: once },
  );
  const ticket = queue.complete('same', input);
  assert.equal(ticket.accepted, true, 'identical rawResponse must not double queued bytes');
  assert.deepEqual(queue.pending, { items: 1, bytes: once });
  release();
  assert.equal((await ticket.done).ok, true);
  assert.equal((seen as { rawResponse?: unknown }).rawResponse, undefined);
  assert.equal((seen as { response: { raw: string } }).response.raw, raw);
  assert.equal(await queue.close(), true);
});

test('a failed creation prevents its response write', async () => {
  let attempts = 0;
  let completions = 0;
  const queue = new WriteQueue(
    {
      create() {
        attempts++;
        throw locked();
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
  assert.equal(
    queue.stats.dependencyFailed,
    1,
    'the skipped response is counted apart from failures',
  );
  assert.equal(await queue.close(), true);
});

test('a permanent failure is reported at once and never retried', async () => {
  let attempts = 0;
  const queue = new WriteQueue(
    {
      create() {
        attempts++;
        throw new Error('database or disk is full');
      },
      complete() {},
    },
    { maxAttempts: 5, retryDelayMs: 0 },
  );
  const result = await queue.create(record('a')).done;
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'failed');
  assert.equal(attempts, 1, 'retrying a permanent error only delays the report');
  assert.equal(queue.stats.failed, 1);
  assert.equal(queue.stats.timedOut, 0);
  assert.equal(queue.stats.retrying, 0);
  await queue.close();
});

test('time spent queued counts against the write budget', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: string[] = [];
  const queue = new WriteQueue(
    {
      create(input) {
        calls.push(input.id);
        return input.id === 'blocking' ? gate : undefined;
      },
      complete() {},
    },
    { deadlineMs: 80 },
  );
  const first = queue.create(record('blocking'));
  const second = queue.create(record('queued'));
  await new Promise((resolve) => setTimeout(resolve, 150));
  release();
  // The first write began before its deadline; its real result still decides.
  assert.equal((await first.done).ok, true);
  assert.deepEqual(await second.done, { ok: false, reason: 'timeout' });
  assert.deepEqual(calls, ['blocking'], 'an expired job never reaches storage');
  assert.equal(queue.stats.timedOut, 1);
  assert.equal(await queue.close(), true);
});

test('the budget covers retries and bounds the lock wait handed to storage', async () => {
  const budgets: number[] = [];
  const queue = new WriteQueue(
    {
      create(_input, budgetMs) {
        budgets.push(budgetMs ?? -1);
        throw locked();
      },
      complete() {},
    },
    { deadlineMs: 120, maxAttempts: 100, retryDelayMs: 40, maxRetryDelayMs: 40 },
  );
  const started = performance.now();
  const result = await queue.create(record('a')).done;
  const elapsed = performance.now() - started;
  assert.equal(result.ok, false);
  assert.equal((result as { reason: string }).reason, 'timeout');
  assert.ok(elapsed >= 120 && elapsed < 2000, `budget ended after ${Math.round(elapsed)} ms`);
  assert.ok(budgets.length >= 2, 'the lock was actually retried');
  const first = budgets[0] ?? 0;
  assert.ok(first > 0 && first <= 120, `first lock wait ${first} ms`);
  assert.ok(
    budgets.every((value, index) => index === 0 || value <= (budgets[index - 1] ?? 0)),
    `the remaining budget must shrink: ${budgets.join(', ')}`,
  );
  assert.equal(queue.stats.timedOut, 1);
  assert.equal(queue.stats.failed, 0);
  await queue.close();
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

test('a batch that expired before dispatch still writes later jobs within their own budget', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: string[] = [];
  const queue = new WriteQueue(
    {
      create(input) {
        calls.push(input.id);
        return input.id === 'hold' ? gate : undefined;
      },
      complete() {},
      async writeRecordBatch() {
        calls.push('batch');
        throw new StorageDeadlineError();
      },
    },
    { deadlineMs: 500 },
  );
  const hold = queue.create(record('hold'));
  await new Promise((resolve) => setImmediate(resolve));
  const old = queue.create(record('old'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const young = queue.create(record('young'));
  release();
  assert.equal((await hold.done).ok, true);
  assert.deepEqual(await old.done, { ok: true });
  assert.deepEqual(await young.done, { ok: true });
  assert.deepEqual(calls, ['hold', 'batch', 'old', 'young']);
  assert.equal(queue.stats.timedOut, 0);
  assert.equal(await queue.close(), true);
});

test('a near-expired head does not batch fresh jobs into a dispatched timeout', async (t) => {
  let now = 10_000;
  const clock = t.mock.method(performance, 'now', () => now);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const batches: string[][] = [];
  const calls: string[] = [];
  const queue = new WriteQueue(
    {
      create(input) {
        calls.push(input.id);
        return input.id === 'hold' ? gate : undefined;
      },
      complete() {},
      async writeRecordBatch(writes) {
        batches.push(
          writes.map((write) => (write.method === 'create' ? write.input.id : write.id)),
        );
        throw new StorageDeadlineError(true);
      },
    },
    { deadlineMs: 1500 },
  );
  try {
    const hold = queue.create(record('hold'));
    await new Promise((resolve) => setImmediate(resolve));
    const old = queue.create(record('old'));
    now += 1400;
    const fresh = queue.create(record('fresh'));
    release();
    assert.equal((await hold.done).ok, true);
    assert.equal((await old.done).ok, true);
    assert.deepEqual(await fresh.done, { ok: true });
    assert.deepEqual(batches, [], 'a fresh job must not join the near-expired head batch');
    assert.deepEqual(calls, ['hold', 'old', 'fresh']);
  } finally {
    release();
    clock.mock.restore();
    await queue.close();
  }
});

test('a batch that timed out after dispatch is not replayed individually', async () => {
  const calls: string[] = [];
  const queue = new WriteQueue(
    {
      create(input) {
        calls.push(input.id);
      },
      complete() {},
      async writeRecordBatch() {
        throw new StorageDeadlineError(true);
      },
    },
    { deadlineMs: 500 },
  );
  const first = queue.create(record('a'));
  const second = queue.create(record('b'));
  assert.deepEqual(await first.done, { ok: false, reason: 'timeout' });
  assert.deepEqual(await second.done, { ok: false, reason: 'timeout' });
  assert.deepEqual(calls, [], 'a dispatched batch must not be replayed after an unknown result');
  assert.equal(queue.stats.timedOut, 2);
  assert.equal(await queue.close(), true);
});

test('batch retries obey maxAttempts and never restart individual attempt budgets', async () => {
  let batches = 0;
  let creates = 0;
  const queue = new WriteQueue(
    {
      create() {
        creates++;
        throw locked();
      },
      complete() {},
      async writeRecordBatch() {
        batches++;
        throw locked();
      },
    },
    { maxAttempts: 2, retryDelayMs: 0, maxRetryDelayMs: 0 },
  );
  const first = queue.create(record('a'));
  const second = queue.create(record('b'));
  const [firstResult, secondResult] = await Promise.all([first.done, second.done]);
  assert.equal(firstResult.ok, false);
  assert.equal(secondResult.ok, false);
  assert.equal(batches, 2);
  assert.equal(creates, 0, 'the shared attempt budget was not reset for individual retries');
  assert.equal(queue.stats.failed, 2);
  assert.equal(await queue.close(), true);
});

test('batch retry waits respect maxRetryDelayMs and count as retrying', async () => {
  let batches = 0;
  const queue = new WriteQueue(
    {
      create() {},
      complete() {},
      async writeRecordBatch() {
        batches++;
        if (batches < 3) throw locked();
      },
    },
    { maxAttempts: 4, retryDelayMs: 1000, maxRetryDelayMs: 60, deadlineMs: 2000 },
  );
  const started = performance.now();
  const first = queue.create(record('a'));
  const second = queue.create(record('b'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(queue.stats.retrying, 1, 'a batch backoff wait is reported as retrying');
  assert.equal((await first.done).ok, true);
  assert.equal((await second.done).ok, true);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 500, `batch backoff ignored maxRetryDelayMs (${Math.round(elapsed)} ms)`);
  assert.equal(batches, 3);
  assert.equal(queue.stats.retrying, 0);
  assert.equal(await queue.close(), true);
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
