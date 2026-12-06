import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DetailBusyError, DetailService } from '../src/detail-service.ts';
import type { PiDetailJob } from '../src/pi-detail-worker.ts';

const emptyHistory = (title: string): PiDetailJob => ({
  rows: [],
  source: { id: 'source', title },
  header: undefined,
  leaf: null,
  compact: true,
});

test('reopening a context after cancelling its storage read starts a fresh read', async () => {
  const details = new DetailService();
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let loads = 0;
  try {
    const first = details.piDetail('same-context', async () => {
      loads++;
      await gate;
      return emptyHistory('abandoned');
    });
    const cancelled = assert.rejects(first.promise, /Detail request cancelled/);
    first.cancel();
    first.cancel();
    const reopened = details.piDetail('same-context', async () => {
      loads++;
      return emptyHistory('reopened');
    });
    assert.equal(loads, 2, 'a new click must not attach to an abandoned read');
    release?.();
    const result = await reopened.promise;
    await cancelled;
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(new TextDecoder().decode(result.bytes)).source.title, 'reopened');
  } finally {
    release?.();
    await details.close();
  }
});

test('last waiter cancellation releases repeated blocked projection reservations', async () => {
  const details = new DetailService();
  const gate = Promise.withResolvers<void>();
  try {
    for (let i = 0; i < 12; i++) {
      const first = details.piDetail(String(i), async () => {
        await gate.promise;
        return emptyHistory('abandoned');
      });
      const second = details.piDetail(String(i), async () =>
        assert.fail('must share the active read'),
      );
      assert.equal(first.promise, second.promise);
      const rejected = assert.rejects(second.promise, /Detail request cancelled/);
      first.cancel();
      second.cancel();
      await rejected;
    }
    const reopened = details.piDetail('0', async () => emptyHistory('new'));
    assert.equal((await reopened.promise).status, 200);
  } finally {
    gate.resolve();
    await details.close();
  }
});

test('a failed worker message cannot prevent the next response from being decoded', async () => {
  const details = new DetailService();
  try {
    const invalid = details.recordDetail('uncloneable', async () => ({
      record: { request: { messages: [{ role: 'user', content: () => 'not JSON' }] } },
      previous: undefined,
    }));
    await assert.rejects(invalid.promise, /clone/i);
    const response = await details.decode(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'saved' }, finish_reason: 'stop' }],
      }),
      false,
    );
    assert.equal(response.complete, true);
    assert.equal(response.messages[0]?.content, 'saved');
  } finally {
    await details.close();
  }
});

test('recordDetail enforces a bounded concurrency limit and deduplicates keyed historyThinking', async () => {
  const details = new DetailService();
  const gate = Promise.withResolvers<void>();
  try {
    const jobs = Array.from({ length: 16 }, (_, index) =>
      details.recordDetail(`rec-${index}`, async () => {
        await gate.promise;
        return { record: { request: { messages: [] } }, previous: undefined };
      }),
    );
    const overflow = details.recordDetail('rec-overflow', async () => ({
      record: { request: { messages: [] } },
      previous: undefined,
    }));
    await assert.rejects(overflow.promise, DetailBusyError);
    for (const job of jobs) job.cancel();
    await Promise.allSettled(jobs.map((job) => job.promise));
    const first = details.historyThinking([], null, 'src|rev-1');
    const second = details.historyThinking([], null, 'src|rev-1');
    assert.equal(first.promise, second.promise);
    assert.deepEqual(await first.promise, new Map());
  } finally {
    gate.resolve();
    await details.close();
  }
});

test('warmDecode reports readiness once the dedicated decode worker boots and resets on close', async () => {
  const details = new DetailService();
  try {
    assert.equal(details.isDecodeReady(), false);
    details.warmDecode();
    const response = await details.decode(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'warm' }, finish_reason: 'stop' }],
      }),
      false,
    );
    assert.equal(response.complete, true);
    assert.equal(details.isDecodeReady(), true);
  } finally {
    await details.close();
  }
  assert.equal(details.isDecodeReady(), false);
});
