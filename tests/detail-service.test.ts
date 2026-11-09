import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DetailService } from '../src/detail-service.ts';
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
