import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { parsePiHistory } from '../src/pi-history.ts';
import { reconstructPiRequests } from '../src/pi-reconstructed.ts';
import { Storage } from '../src/storage.ts';

const source = {
  id: 'source',
  sessionId: 'session',
  path: '/records/session.jsonl',
  root: '/records',
  identity: 'identity',
  status: 'available',
};
const reply = 'Complete original reply from Pi';
const historyRecord = () => {
  const parsed = parsePiHistory(
    Buffer.from(
      `${[
        { type: 'session', version: 3, id: 'session' },
        {
          type: 'message',
          id: 'user',
          parentId: null,
          message: { role: 'user', content: 'question' },
        },
        {
          type: 'message',
          id: 'answer',
          parentId: 'user',
          timestamp: '2026-11-14T00:00:00Z',
          message: {
            role: 'assistant',
            model: 'model',
            responseId: 'reply-1',
            stopReason: 'stop',
            content: [{ type: 'text', text: reply }],
          },
        },
      ]
        .map((value) => JSON.stringify(value))
        .join('\n')}\n`,
    ),
  );
  const [imported] = [...reconstructPiRequests(source, parsed.entries)];
  assert(imported);
  return imported;
};
const capture = (storage: Storage, id: string, createdAt = '2026-11-14T00:01:00Z') =>
  storage.create({
    id,
    sessionId: 'session',
    branchId: 'user',
    createdAt,
    request: { model: 'model', messages: [{ role: 'user', content: 'question' }] },
    summary: { piRequestId: 'pi-request' },
  });
/** A capture truncated at the 32 MiB limit keeps the response ID but is marked incomplete. */
const truncated = (storage: Storage, id: string, createdAt?: string) => {
  capture(storage, id, createdAt);
  storage.complete(id, {
    status: 'error',
    error: 'Response exceeds 32 MiB capture limit',
    rawResponse: '',
    response: {
      model: 'model',
      messages: [{ role: 'assistant', content: 'partial' }],
      responseId: 'reply-1',
      complete: false,
    },
    summary: { responseId: 'reply-1', complete: false },
  });
};
const archive = (storage: Storage) => {
  const input = historyRecord();
  storage.putPiSource(source);
  assert.equal(storage.importPiRequest(input), 'imported');
  return input;
};

// A complete copy may only be replaced after a complete wire capture commits; until then the
// truncated capture and the full history copy must both survive.
for (const order of ['capture-first', 'history-first'] as const)
  test(`a truncated capture arriving ${order} keeps the complete history copy`, () => {
    const storage = new Storage(':memory:');
    try {
      storage.putPiSource(source);
      const input = historyRecord();
      if (order === 'capture-first') {
        truncated(storage, 'wire');
        assert.equal(storage.importPiRequest(input), 'imported', 'history must not be swallowed');
      } else {
        assert.equal(storage.importPiRequest(input), 'imported');
        truncated(storage, 'wire');
        assert.ok(storage.get(input.id), 'an incomplete capture must not delete the history copy');
      }
      const rows = storage.list();
      assert.equal(rows.length, 2);
      assert.equal(rows.filter((row) => row.summary.source === 'pi-history').length, 1);
      const history = storage.get(input.id);
      assert.equal(history?.status, 'complete');
      assert.match(JSON.stringify(history?.response), new RegExp(reply));

      // A complete capture carrying the same reply is authoritative and may deduplicate.
      capture(storage, 'retry', '2026-11-14T00:01:01Z');
      storage.complete('retry', {
        status: 'complete',
        rawResponse: '',
        response: {
          model: 'model',
          messages: [{ role: 'assistant', content: reply }],
          responseId: 'reply-1',
          complete: true,
        },
        summary: { responseId: 'reply-1', complete: true },
      });
      assert.equal(storage.get(input.id), undefined, 'the complete wire capture replaces it');
      assert.equal(storage.list().length, 2);
      assert.equal(storage.get('wire')?.summary.complete, false, 'the truncated attempt remains');
      assert.equal(storage.get('retry')?.status, 'complete');
    } finally {
      storage.close();
    }
  });

test('a truncated capture does not confirm a complete offline archive', () => {
  const storage = new Storage(':memory:');
  try {
    truncated(storage, 'wire');
    const record = {
      id: randomUUID(),
      sessionId: 'session',
      createdAt: '2026-11-14T00:00:30Z',
      request: { model: 'model', messages: [{ role: 'user', content: 'question' }] },
      assistant: {
        role: 'assistant',
        model: 'model',
        responseId: 'reply-1',
        stopReason: 'stop',
        content: [{ type: 'text', text: reply }],
      },
    };
    // Server treats only pending as unconfirmed, so the journal drops the archive. The archive may
    // be written next to the truncated attempt, but it must never be reported as already saved.
    const outcome = storage.replayPiRequestOutcome(record);
    assert.notEqual(outcome.kind, 'existing');
    const stored = storage.list().find((row) => row.summary.source === 'pi-offline');
    assert.ok(stored, 'the complete archive must be durable before the file is dropped');
    assert.equal(stored.status, 'complete');
    assert.match(JSON.stringify(storage.get(stored.id)?.response), new RegExp(reply));
    assert.equal(
      storage.list().find((row) => row.id === 'wire')?.status,
      'error',
      'the truncated attempt stays visible',
    );
    // After a complete capture commits, the archive is redundant and can be dropped.
    const retryId = randomUUID();
    capture(storage, retryId, '2026-11-14T00:01:01Z');
    storage.complete(retryId, {
      status: 'complete',
      rawResponse: '',
      response: {
        model: 'model',
        messages: [{ role: 'assistant', content: reply }],
        responseId: 'reply-1',
        complete: true,
      },
      summary: { responseId: 'reply-1', complete: true },
    });
    assert.deepEqual(storage.replayPiRequestOutcome(record), {
      kind: 'existing',
      recordId: stored.id,
      complete: true,
    });
  } finally {
    storage.close();
  }
});

test('an offline archive of an incomplete reply cannot replace a complete history copy', () => {
  const storage = new Storage(':memory:');
  try {
    archive(storage);
    const record = {
      id: randomUUID(),
      sessionId: 'session',
      createdAt: '2026-11-14T00:00:30Z',
      request: { model: 'model', messages: [{ role: 'user', content: 'question' }] },
      assistant: {
        role: 'assistant',
        model: 'model',
        stopReason: 'aborted',
        content: [{ type: 'text', text: 'partial' }],
      },
    };
    // A complete history copy is not the right target for an incomplete archived call.
    assert.equal(storage.replayPiRequestOutcome(record).kind, 'saved');
    const rows = storage.list();
    const history = rows.find((row) => row.summary.source === 'pi-history');
    assert.equal(history?.status, 'complete');
    assert.match(JSON.stringify(storage.get(history!.id)?.response), new RegExp(reply));
  } finally {
    storage.close();
  }
});

test('deleting a truncated capture still suppresses restoring the complete history copy', () => {
  const storage = new Storage(':memory:');
  try {
    archive(storage);
    truncated(storage, 'wire');
    assert.equal(storage.list().length, 2);
    assert.equal(storage.delete('wire'), true);
    // The explicit deletion is a user decision; the shared tombstone prevents refill.
    const again = historyRecord();
    assert.equal(storage.importPiRequest(again), 'unchanged');
    assert.equal(storage.list().length, 1);
    assert.equal(
      storage.list().find((row) => row.summary.source === 'pi-history')?.status,
      'complete',
    );
  } finally {
    storage.close();
  }
});
