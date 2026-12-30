import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import {
  HERMES_AUTH_NONCE_HEADER,
  HERMES_AUTH_SIGNATURE_HEADER,
  signHermesRequest,
} from '../src/hermes-auth.ts';
import { createLoomServer } from '../src/server.ts';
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

test('a dispatched create timeout still applies its guarded completion', async () => {
  const calls: string[] = [];
  let createAttempts = 0;
  const queue = new WriteQueue(
    {
      create(input) {
        createAttempts++;
        calls.push(`create:${input.id}`);
        throw new StorageDeadlineError(true);
      },
      complete(id) {
        calls.push(`complete:${id}`);
      },
    },
    { deadlineMs: 500 },
  );
  const request = queue.create(record('uncertain'));
  const end = request.complete(completion);
  assert.deepEqual(await request.done, { ok: false, reason: 'timeout' });
  assert.deepEqual(await end.done, { ok: true });
  assert.equal(createAttempts, 1, 'the dispatched create is never replayed');
  assert.deepEqual(calls, ['create:uncertain', 'complete:uncertain']);
  assert.equal(queue.stats.dependencyFailed, 0);
  assert.equal(queue.stats.timedOut, 1);
  assert.equal(await queue.close(), true);
});

test('a create that timed out before dispatch skips its completion', async () => {
  const calls: string[] = [];
  const queue = new WriteQueue(
    {
      create(input) {
        calls.push(`create:${input.id}`);
        throw new StorageDeadlineError();
      },
      complete(id) {
        calls.push(`complete:${id}`);
      },
    },
    { deadlineMs: 500 },
  );
  const request = queue.create(record('not-dispatched'));
  const end = request.complete(completion);
  assert.deepEqual(await request.done, { ok: false, reason: 'timeout' });
  assert.deepEqual(await end.done, { ok: false, reason: 'dependency' });
  assert.deepEqual(calls, ['create:not-dispatched']);
  assert.equal(queue.stats.dependencyFailed, 1);
  assert.equal(await queue.close(), true);
});

test('a completion whose create expired while queued is skipped', async () => {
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
      complete(id) {
        calls.push(`complete:${id}`);
      },
    },
    { deadlineMs: 80 },
  );
  const first = queue.create(record('blocking'));
  const second = queue.create(record('queued'));
  const end = second.complete(completion);
  await new Promise((resolve) => setTimeout(resolve, 150));
  release();
  assert.equal((await first.done).ok, true);
  assert.deepEqual(await second.done, { ok: false, reason: 'timeout' });
  assert.deepEqual(await end.done, { ok: false, reason: 'dependency' });
  assert.deepEqual(calls, ['blocking']);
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

test('a dispatched create batch timeout keeps guarded completions for every created id', async () => {
  const batches: string[][] = [];
  const calls: string[] = [];
  const queue = new WriteQueue(
    {
      create(input) {
        calls.push(`create:${input.id}`);
      },
      complete(id) {
        calls.push(`complete:${id}`);
      },
      async writeRecordBatch(writes) {
        batches.push(
          writes.map((write) =>
            write.method === 'create' ? `create:${write.input.id}` : `complete:${write.id}`,
          ),
        );
        if (writes.every((write) => write.method === 'create')) {
          throw new StorageDeadlineError(true);
        }
        for (const write of writes) {
          if (write.method === 'complete') calls.push(`complete:${write.id}`);
        }
      },
    },
    { deadlineMs: 500 },
  );
  const first = queue.create(record('a'));
  const second = queue.create(record('b'));
  const firstEnd = first.complete(completion);
  const secondEnd = second.complete(completion);
  assert.deepEqual(await first.done, { ok: false, reason: 'timeout' });
  assert.deepEqual(await second.done, { ok: false, reason: 'timeout' });
  assert.deepEqual(await firstEnd.done, { ok: true });
  assert.deepEqual(await secondEnd.done, { ok: true });
  assert.deepEqual(calls, ['complete:a', 'complete:b']);
  assert.deepEqual(
    batches,
    [
      ['create:a', 'create:b'],
      ['complete:a', 'complete:b'],
    ],
    'the dispatched create batch is not replayed',
  );
  assert.equal(queue.stats.dependencyFailed, 0);
  assert.equal(await queue.close(), true);
});

test('a create batch that failed before dispatch skips every completion', async () => {
  let batches = 0;
  const completions: string[] = [];
  const queue = new WriteQueue(
    {
      create(input) {
        throw new Error(`cannot store ${input.id}`);
      },
      complete(id) {
        completions.push(id);
      },
      async writeRecordBatch() {
        batches++;
        throw new StorageDeadlineError();
      },
    },
    { deadlineMs: 500 },
  );
  const first = queue.create(record('a'));
  const second = queue.create(record('b'));
  const firstEnd = first.complete(completion);
  const secondEnd = second.complete(completion);
  assert.equal((await first.done).ok, false);
  assert.equal((await second.done).ok, false);
  assert.deepEqual(await firstEnd.done, { ok: false, reason: 'dependency' });
  assert.deepEqual(await secondEnd.done, { ok: false, reason: 'dependency' });
  assert.equal(batches, 1);
  assert.deepEqual(completions, []);
  assert.equal(queue.stats.dependencyFailed, 2);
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

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if ('shutdown' in server && typeof server.shutdown === 'function') await server.shutdown();
}

for (const source of ['proxy', 'hermes', 'openclaw'] as const) {
  for (const completeFails of [false, true]) {
    test(`a dispatched create timeout through ${source} reports one failure when its guarded completion ${completeFails ? 'fails' : 'succeeds'}`, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), 'loom-dispatched-missing-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
      await storage.waitUntilReady();
      const create = storage.create.bind(storage);
      const complete = storage.complete.bind(storage);
      let completeCalls = 0;
      storage.create = async (input, budgetMs) => {
        await create(input, budgetMs);
        throw new StorageDeadlineError(true);
      };
      storage.complete = async (id, next, budgetMs) => {
        completeCalls++;
        if (completeFails) throw new Error('disk full');
        await complete(id, next, budgetMs);
      };

      const upstream = createServer((_req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end('{"choices":[]}');
      });
      const upstreamUrl = await listen(upstream);
      const loom = createLoomServer({
        dataDir: dir,
        storage,
        piRoots: [],
        dshRoots: [],
        hermesRoots: [],
        opencodeRoots: [],
        codexRoots: [],
        openclawRoots: [],
        antigravityRoots: [],
      });
      const base = await listen(loom);
      let loomClosed = false;
      try {
        let recordId: string | null;
        if (source === 'proxy') {
          const response = await fetch(
            `${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ model: 'test', messages: [] }),
            },
          );
          assert.equal(response.status, 200);
          recordId = response.headers.get('x-loom-record-id');
          await response.text();
        } else if (source === 'hermes') {
          const path = '/api/agents/hermes/ingest';
          const nonce = randomBytes(16).toString('hex');
          const body = JSON.stringify({
            sessionId: `session-${nonce}`,
            apiRequestId: 'req',
            request: { model: 'test', messages: [] },
            response: { messages: [] },
            status: 'complete',
            httpStatus: 200,
          });
          const response = await fetch(`${base}${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              [HERMES_AUTH_NONCE_HEADER]: nonce,
              [HERMES_AUTH_SIGNATURE_HEADER]: signHermesRequest(
                loom.hermesAuthToken,
                'POST',
                path,
                nonce,
                body,
              ),
            },
            body,
          });
          assert.equal(response.status, 202);
          recordId = ((await response.json()) as { id: string }).id;
        } else {
          const response = await fetch(`${base}/api/agents/openclaw/ingest`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              sessionId: 'session-openclaw',
              requestId: 'req',
              request: { model: 'test', messages: [] },
              response: { messages: [] },
              status: 'complete',
              httpStatus: 200,
            }),
          });
          assert.equal(response.status, 202);
          recordId = ((await response.json()) as { id: string }).id;
        }
        assert(recordId);

        const expectedState = completeFails ? 'interrupted' : 'complete';
        let list: { id: string; state: string }[] = [];
        for (let attempt = 0; attempt < 500; attempt++) {
          list = await (await fetch(`${base}/api/requests`)).json();
          if (list[0]?.state === expectedState && completeCalls === 1) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(completeCalls, 1, 'the dispatched create still runs its guarded completion');
        assert.equal(list[0]?.id, recordId);
        assert.equal(list[0]?.state, expectedState);
        const status = await (await fetch(`${base}/api/status`)).json();
        assert.equal(status.storage.missing, 1);
        assert.equal(
          status.warnings.filter((warning: string) => warning.includes('Record failed:')).length,
          1,
        );
        await closeServer(loom);
        loomClosed = true;
        await closeServer(upstream);
        const entries = (await readFile(join(dir, 'recording.jsonl'), 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { event: string; recordId?: string });
        const failures = entries.filter((entry) => entry.event === 'write_failed');
        assert.equal(failures.length, 1);
        assert.equal(failures[0]?.recordId, recordId);
      } finally {
        if (!loomClosed) await closeServer(loom).catch(() => {});
        await closeServer(upstream).catch(() => {});
      }
    });
  }
}

test('true failures report one missing record and one write_failed diagnostic', async (t) => {
  const modes = [
    'create-failed',
    'create-expired-before-dispatch',
    'complete-missing-record',
    'complete-non-in-progress',
  ] as const;
  for (const mode of modes) {
    const dir = await mkdtemp(join(tmpdir(), `loom-true-failure-${mode}-`));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
    await storage.waitUntilReady();
    const create = storage.create.bind(storage);
    const complete = storage.complete.bind(storage);
    let completeCalls = 0;
    storage.create = async (input, budgetMs) => {
      if (mode === 'create-failed') throw new Error('disk full');
      if (mode === 'create-expired-before-dispatch') throw new StorageDeadlineError();
      if (mode === 'complete-missing-record') return;
      await create(input, budgetMs);
      if (mode === 'complete-non-in-progress') await complete(input.id, completion, budgetMs);
    };
    storage.complete = async (id, next, budgetMs) => {
      completeCalls++;
      await complete(id, next, budgetMs);
    };

    const upstream = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('{"choices":[]}');
    });
    const upstreamUrl = await listen(upstream);
    const loom = createLoomServer({
      dataDir: dir,
      storage,
      piRoots: [],
      dshRoots: [],
      hermesRoots: [],
      opencodeRoots: [],
      codexRoots: [],
      openclawRoots: [],
      antigravityRoots: [],
    });
    const base = await listen(loom);
    let loomClosed = false;
    try {
      const response = await fetch(
        `${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'test', messages: [] }),
        },
      );
      assert.equal(response.status, 200);
      await response.text();
      const recordId = response.headers.get('x-loom-record-id');
      assert(recordId);
      const expectedCompleteCalls = mode.startsWith('complete-') ? 1 : 0;

      let status: { storage: { missing: number }; warnings: string[] } = {
        storage: { missing: 0 },
        warnings: [],
      };
      for (let attempt = 0; attempt < 500; attempt++) {
        status = await (await fetch(`${base}/api/status`)).json();
        const failedWarnings = status.warnings.filter((warning) =>
          warning.includes('Record failed:'),
        ).length;
        if (
          status.storage.missing === 1 &&
          failedWarnings === 1 &&
          completeCalls === expectedCompleteCalls
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(completeCalls, expectedCompleteCalls, mode);
      assert.equal(status.storage.missing, 1, mode);
      assert.equal(
        status.warnings.filter((warning) => warning.includes('Record failed:')).length,
        1,
        mode,
      );
      await closeServer(loom);
      loomClosed = true;
      await closeServer(upstream);
      const entries = (await readFile(join(dir, 'recording.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { event: string; stage?: string; recordId?: string });
      const failures = entries.filter((entry) => entry.event === 'write_failed');
      assert.equal(failures.length, 1, mode);
      assert.equal(failures[0]?.recordId, recordId, mode);
      assert.equal(failures[0]?.stage, mode.startsWith('complete-') ? 'response' : 'request', mode);
    } finally {
      if (!loomClosed) await closeServer(loom).catch(() => {});
      await closeServer(upstream).catch(() => {});
    }
  }
});
