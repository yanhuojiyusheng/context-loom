import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import { parsePiHistory } from '../src/pi-history.ts';
import type { PiRequestImport } from '../src/pi-reconstructed.ts';
import { importPiFileRequests, runPiRequestImport } from '../src/pi-request-import.ts';
import { Storage } from '../src/storage.ts';

function job(sizes: readonly number[], content = 'input') {
  const parsed = parsePiHistory(
    Buffer.from(
      `${[
        { type: 'session', version: 3, id: 'session' },
        {
          type: 'message',
          id: 'user',
          parentId: null,
          message: { role: 'user', content },
        },
        ...sizes.map((size, index) => ({
          type: 'message',
          id: `response-${index}`,
          parentId: 'user',
          message: {
            role: 'assistant',
            model: 'model',
            content: [{ type: 'text', text: 'x'.repeat(size) }],
          },
        })),
      ]
        .map((value) => JSON.stringify(value))
        .join('\n')}\n`,
    ),
  );
  return {
    source: {
      id: 'source',
      sessionId: 'session',
      path: '/unused/session.jsonl',
      root: '/unused',
      identity: 'fixture',
      status: 'available',
    },
    offset: 0,
    hash: '',
    maxBytes: 512 * 1024 * 1024,
    entries: parsed.entries,
  };
}

function restoredInput(storage: Storage, id: string): unknown {
  const messages = storage.get(id)?.request.messages;
  assert.ok(Array.isArray(messages));
  const message: unknown = messages[0];
  assert.ok(message && typeof message === 'object');
  return (message as Record<string, unknown>).content;
}

test('canonical importer bounds batches by calls and serialized bytes, with one oversized call allowed', async () => {
  const batches: PiRequestImport[][] = [];
  const input = job([...Array.from({ length: 20 }, () => 128), 600000, 600000, 1100000]);
  const count = await importPiFileRequests(
    input,
    async () => {
      throw new Error('batch-capable backend must not receive individual callbacks');
    },
    new AbortController().signal,
    async (requests) => {
      batches.push([...requests]);
    },
  );
  assert.equal(count, 23);
  assert.equal(batches.flat().length, 23);
  assert.equal(new Set(batches.flat().map((value) => value.id)).size, 23);
  assert.ok(batches.some((batch) => batch.length === 16));
  assert.ok(batches.some((batch) => Buffer.byteLength(JSON.stringify(batch[0])) > 1024 * 1024));
  for (const batch of batches) {
    assert.ok(batch.length <= 16);
    const bytes = batch.reduce((sum, value) => sum + Buffer.byteLength(JSON.stringify(value)), 0);
    assert.ok(batch.length === 1 || bytes <= 1024 * 1024);
  }
});

test('stopping canonical import waits for an accepted batch and does not submit another one', async () => {
  const controller = new AbortController();
  let acknowledge!: () => void;
  const gate = new Promise<void>((resolve) => {
    acknowledge = resolve;
  });
  let notify!: () => void;
  const accepted = new Promise<void>((resolve) => {
    notify = resolve;
  });
  let calls = 0;
  let finished = false;
  const outcome = importPiFileRequests(
    job(Array.from({ length: 40 }, () => 128)),
    async () => {},
    controller.signal,
    async () => {
      calls++;
      notify();
      await gate;
    },
  ).finally(() => {
    finished = true;
  });
  void outcome.catch(() => {});
  await accepted;
  controller.abort();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(finished, false, 'an accepted storage transaction must settle before stop resolves');
  acknowledge();
  await assert.rejects(outcome, /Sync stopped/);
  assert.equal(calls, 1);
});

test('a disconnected import port waits for the accepted storage batch', async () => {
  const { port1, port2 } = new MessageChannel();
  const accepted = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  let settled = false;
  const outcome = importPiFileRequests(
    job(Array.from({ length: 40 }, () => 128)),
    async () => {},
    new AbortController().signal,
    async () => {
      calls++;
      accepted.resolve();
      await gate.promise;
    },
    (input, batch) => {
      runPiRequestImport(port2, input, batch);
      return port1;
    },
  ).finally(() => {
    settled = true;
  });
  const rejected = assert.rejects(outcome, /Pi request import worker disconnected/);
  try {
    await Promise.race([accepted.promise, outcome]);
    await new Promise<void>((resolve) => {
      port1.once('close', resolve);
      port2.close();
    });
    assert.equal(settled, false);
  } finally {
    gate.resolve();
    port1.close();
    port2.close();
  }
  await rejected;
  assert.equal(calls, 1);
});

test('acknowledged canonical units cross later worker batches as hashes while restored requests stay complete', async () => {
  const storage = new Storage(':memory:');
  const content = `共享原文\u0000🙂${'abcdefgh'.repeat(32768)}`;
  const input = job(
    Array.from({ length: 40 }, () => 128),
    content,
  );
  storage.putPiSource(input.source);
  let wireBytes = 0;
  let omitted = 0;
  let lastId = '';
  try {
    const count = await importPiFileRequests(
      input,
      async () => {},
      new AbortController().signal,
      async (requests) => {
        wireBytes += Buffer.byteLength(JSON.stringify(requests));
        for (const request of requests) {
          if (Array.isArray(request.request.messages) && request.request.messages[0] === undefined)
            omitted++;
          lastId = request.id;
        }
        storage.importPiRequests(requests);
      },
    );
    assert.equal(count, 40);
    assert.equal(storage.list().length, 40);
    assert.ok(
      omitted > 20,
      'already acknowledged input must not cross the worker boundary repeatedly',
    );
    assert.ok(wireBytes < Buffer.byteLength(content) * 10);
    assert.equal(restoredInput(storage, lastId), content);
  } finally {
    storage.close();
  }
});

test('canonical worker resends full units when concurrent request deletion collected an acknowledged unit', async () => {
  const storage = new Storage(':memory:');
  const content = `重发🙂${'abcdefgh'.repeat(32768)}`;
  const input = job(
    Array.from({ length: 40 }, () => 128),
    content,
  );
  storage.putPiSource(input.source);
  let removed = 0;
  let missing = 0;
  let lastId = '';
  try {
    const count = await importPiFileRequests(
      input,
      async () => {},
      new AbortController().signal,
      async (requests) => {
        lastId = requests.at(-1)?.id ?? '';
        try {
          storage.importPiRequests(requests);
        } catch (error) {
          if (error instanceof Error && error.name === 'PiImportUnitMissingError') missing++;
          throw error;
        }
        if (!removed) {
          const ids = storage.list().map((row) => row.id);
          removed = ids.length;
          for (const id of ids) storage.delete(id);
        }
      },
    );
    assert.equal(count, 40);
    assert.equal(missing, 1, 'a missing acknowledged unit must trigger one bounded full resend');
    assert.equal(storage.list().length, 40 - removed);
    assert.equal(restoredInput(storage, lastId), content);
  } finally {
    storage.close();
  }
});

test('importPiFileRequests surfaces the underlying worker crash reason reported by onDisconnect', async () => {
  const { port1, port2 } = new MessageChannel();
  const outcome = importPiFileRequests(
    job([128]),
    async () => {},
    new AbortController().signal,
    async () => {},
    () => port1,
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Error('Worker terminated due to reaching memory limit');
    },
  );
  port2.close();
  try {
    await assert.rejects(outcome, /Worker terminated due to reaching memory limit/);
  } finally {
    port1.close();
    port2.close();
  }
});
