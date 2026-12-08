import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PiReplayRecord } from '../src/pi-request-journal.ts';
import { Storage } from '../src/storage.ts';

const input = (overrides: Partial<PiReplayRecord> = {}): PiReplayRecord => ({
  id: randomUUID(),
  sessionId: 'replay-outcome',
  branchId: 'branch',
  createdAt: '2026-11-20T08:00:00.000Z',
  request: { model: 'route', messages: [{ role: 'user', content: 'Replay me' }] },
  ...overrides,
});
const assistant = {
  role: 'assistant',
  content: [{ type: 'text', text: 'Recovered reply' }],
  model: 'actual-model',
  stopReason: 'stop',
  usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
};

async function withStorage(run: (storage: Storage) => Promise<void> | void) {
  const dir = await mkdtemp(join(tmpdir(), 'loom-replay-outcome-'));
  const storage = new Storage(join(dir, 'test.sqlite'));
  try {
    await run(storage);
  } finally {
    storage.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('a fresh offline write reports saved with the record it actually wrote', async () => {
  await withStorage((storage) => {
    const record = input();
    const outcome = storage.replayPiRequestOutcome({ ...record, assistant });
    assert.deepEqual(outcome, { kind: 'saved', recordId: record.id, status: 'complete' });
    const row = storage.get(record.id);
    assert.ok(row, 'the reported record must exist');
    assert.equal(row.status, 'complete');
    assert.equal(row.summary.source, 'pi-offline');
    // The boolean API keeps its meaning for existing callers.
    assert.equal(storage.replayPiRequest({ ...record, assistant }), true);
    assert.equal(storage.list().length, 1);
  });
});

test('an error terminal state is reported as saved/error, not as a complete reply', async () => {
  await withStorage((storage) => {
    const record = input();
    const outcome = storage.replayPiRequestOutcome({
      ...record,
      assistant: { ...assistant, stopReason: 'error', errorMessage: 'upstream failed' },
    });
    assert.deepEqual(outcome, { kind: 'saved', recordId: record.id, status: 'error' });
    const row = storage.get(record.id);
    assert.ok(row);
    assert.equal(row.status, 'error');
    assert.equal(row.error, 'upstream failed');
    assert.equal(row.summary.complete, false);
  });
});

test('a missing assistant is an interrupted record and is saved once', async () => {
  await withStorage((storage) => {
    const record = input();
    assert.deepEqual(storage.replayPiRequestOutcome(record), {
      kind: 'saved',
      recordId: record.id,
      status: 'interrupted',
    });
    const row = storage.get(record.id);
    assert.ok(row);
    assert.equal(row.status, 'interrupted');
    assert.equal(row.response !== null, true);
    assert.deepEqual(storage.replayPiRequestOutcome(record), {
      kind: 'existing',
      recordId: record.id,
      complete: false,
    });
  });
});

test('an unconfirmed metadata probe is pending and writes nothing', async () => {
  await withStorage((storage) => {
    const record = input();
    // No request body and no matching capture: the caller must keep the archive.
    assert.deepEqual(
      storage.replayPiRequestOutcome({ id: record.id, sessionId: 'replay-outcome' }),
      {
        kind: 'pending',
      },
    );
    assert.equal(storage.list().length, 0);
    // A concurrent in-progress row for the same Pi ID is also not an ACK.
    storage.create({
      id: record.id,
      sessionId: 'replay-outcome',
      branchId: null,
      createdAt: record.createdAt ?? '',
      request: record.request ?? {},
      summary: { source: 'pi-offline' },
    });
    assert.deepEqual(storage.replayPiRequestOutcome({ ...record, assistant }).kind, 'saved');
    assert.equal(storage.list().length, 1, 'the interrupted row is completed in place');
  });
});

test('an existing wire capture is ACKed by its own record id and completeness', async () => {
  await withStorage((storage) => {
    const wire = randomUUID();
    const piId = randomUUID();
    storage.create({
      id: wire,
      sessionId: 'replay-outcome',
      branchId: null,
      createdAt: '2026-11-20T08:00:00.000Z',
      request: { messages: [{ role: 'user', content: 'Wire capture' }] },
      summary: { piRequestId: piId, source: 'proxy' },
    });
    storage.complete(wire, {
      status: 'complete',
      rawResponse: '',
      response: {
        model: 'actual-model',
        messages: [{ role: 'assistant', content: 'Wire reply' }],
        complete: true,
      },
      summary: { piRequestId: piId, responseId: 'reply-1', complete: true },
    });
    // Identity alone cannot prove which attempt completed the reply, so it stays pending.
    assert.deepEqual(storage.replayPiRequestOutcome({ id: piId, sessionId: 'replay-outcome' }), {
      kind: 'pending',
    });
    // The cached reply ID makes the probe a cheap ACK that names the real record.
    assert.deepEqual(
      storage.replayPiRequestOutcome({
        id: piId,
        sessionId: 'replay-outcome',
        responseId: 'reply-1',
        assistant: { ...assistant, responseId: 'reply-1' },
      }),
      { kind: 'existing', recordId: wire, complete: true },
    );
    assert.equal(storage.list().length, 1, 'confirming must not duplicate the capture');
  });
});

test('a partially preserved capture cannot confirm a complete offline reply', async () => {
  await withStorage((storage) => {
    const wire = randomUUID();
    const piId = randomUUID();
    storage.create({
      id: wire,
      sessionId: 'replay-outcome',
      branchId: null,
      createdAt: '2026-11-20T08:00:00.000Z',
      request: { messages: [{ role: 'user', content: 'Wire capture' }] },
      summary: { piRequestId: piId },
    });
    storage.complete(wire, {
      status: 'error',
      rawResponse: '',
      response: {
        model: 'actual-model',
        messages: [{ role: 'assistant', content: 'Wire reply' }],
        complete: false,
      },
      summary: { piRequestId: piId, responseId: 'reply-1', complete: false },
    });
    // The fast path requires a complete terminal record, so an incomplete one cannot confirm the
    // archive. The uploaded archive is saved next to the partial attempt instead of being dropped.
    const outcome = storage.replayPiRequestOutcome({
      id: piId,
      sessionId: 'replay-outcome',
      responseId: 'reply-1',
      createdAt: '2026-11-20T08:00:01.000Z',
      request: { messages: [{ role: 'user', content: 'Wire capture' }] },
      assistant: { ...assistant, responseId: 'reply-1' },
    });
    assert.notEqual(outcome.kind, 'existing');
    const joined = storage
      .list()
      .find((row) => row.summary.source === 'pi-offline' && row.status === 'complete');
    assert.ok(joined, 'the complete archive is kept as its own record');
    assert.notEqual(joined.id, wire);
    assert.equal(storage.get(wire)?.summary.complete, false, 'the partial attempt is untouched');
  });
});

test('a deleted request is suppressed and stays deleted', async () => {
  await withStorage((storage) => {
    const record = input();
    assert.equal(storage.replayPiRequestOutcome({ ...record, assistant }).kind, 'saved');
    storage.delete(record.id);
    assert.deepEqual(storage.replayPiRequestOutcome({ ...record, assistant }), {
      kind: 'suppressed',
    });
    assert.deepEqual(
      storage.replayPiRequestOutcome({ id: record.id, sessionId: 'replay-outcome' }),
      {
        kind: 'suppressed',
      },
    );
    assert.equal(storage.list().length, 0);
  });
});

test('a merged archive is confirmed by its surviving complete wire reply', async () => {
  await withStorage((storage) => {
    const record = input();
    // Archive first with the same final reply, then the wire reply arrives and merges it away.
    assert.equal(
      storage.replayPiRequestOutcome({
        ...record,
        assistant: { ...assistant, responseId: 'reply-1' },
      }).kind,
      'saved',
    );
    const wire = randomUUID();
    storage.create({
      id: wire,
      sessionId: 'replay-outcome',
      branchId: null,
      createdAt: '2026-11-20T08:00:01.000Z',
      request: { messages: [{ role: 'user', content: 'Wire capture' }] },
      summary: { piRequestId: record.id },
    });
    storage.complete(wire, {
      status: 'complete',
      rawResponse: '',
      response: {
        model: 'actual-model',
        messages: [{ role: 'assistant', content: 'Recovered reply' }],
        complete: true,
      },
      summary: {
        piRequestId: record.id,
        responseId: 'reply-1',
        complete: true,
        usage: assistant.usage,
      },
    });
    assert.equal(storage.get(record.id) == null, true, 'the archive copy was merged, not kept');
    assert.deepEqual(
      storage.replayPiRequestOutcome({
        ...record,
        assistant: { ...assistant, responseId: 'reply-1' },
      }),
      { kind: 'existing', recordId: wire, complete: true },
    );
    assert.deepEqual(
      storage.replayPiRequestOutcome({
        id: record.id,
        sessionId: record.sessionId,
        responseId: 'another-reply',
      }),
      { kind: 'pending' },
      'internal deduplication does not suppress a different archived reply',
    );
    assert.deepEqual(
      storage.list().map((row) => row.id),
      [wire],
      'the surviving record is the real wire capture',
    );
  });
});

test('concurrent attempts sharing one Pi ID keep both HTTP records and confirm only the final reply', async () => {
  await withStorage((storage) => {
    const piId = randomUUID();
    const first = randomUUID();
    const retry = randomUUID();
    for (const [id, responseId] of [
      [first, 'reply-1'],
      [retry, 'reply-2'],
    ] as const) {
      storage.create({
        id,
        sessionId: 'replay-outcome',
        branchId: null,
        createdAt: '2026-11-20T08:00:00.000Z',
        request: { messages: [{ role: 'user', content: 'Shared Pi id' }] },
        summary: { piRequestId: piId },
      });
      storage.complete(id, {
        status: responseId === 'reply-1' ? 'error' : 'complete',
        rawResponse: '',
        response: {
          model: 'actual-model',
          messages: [{ role: 'assistant', content: responseId }],
          complete: responseId === 'reply-2',
        },
        summary: { piRequestId: piId, responseId, complete: responseId === 'reply-2' },
      });
    }
    const outcome = storage.replayPiRequestOutcome({
      id: piId,
      sessionId: 'replay-outcome',
      responseId: 'reply-2',
      assistant: { ...assistant, responseId: 'reply-2' },
    });
    assert.deepEqual(outcome, { kind: 'existing', recordId: retry, complete: true });
    assert.equal(storage.list().length, 2, 'both attempts stay readable');
  });
});

test('replay probe reads stored response JSON when summary.complete is missing', async () => {
  await withStorage((storage) => {
    const id = randomUUID();
    storage.create({
      id,
      sessionId: 'replay-outcome',
      branchId: null,
      createdAt: '2026-11-20T08:00:00.000Z',
      request: { messages: [{ role: 'user', content: 'Legacy incomplete' }] },
      summary: { piRequestId: id },
    });
    storage.complete(id, {
      status: 'complete',
      rawResponse: '',
      response: { model: 'actual-model', messages: [], complete: false },
      summary: {},
    });
    const outcome = storage.replayPiRequestOutcome({ id, sessionId: 'replay-outcome' });
    assert.deepEqual(outcome, { kind: 'pending' });
  });
});

test('a replay without an assistant reply is ACKed by an existing complete wire capture', async () => {
  await withStorage((storage) => {
    const wire = randomUUID();
    const record = input();
    storage.create({
      id: wire,
      sessionId: record.sessionId,
      branchId: null,
      createdAt: '2026-11-20T08:00:01.000Z',
      request: record.request ?? {},
      summary: { piRequestId: record.id },
    });
    storage.complete(wire, {
      status: 'complete',
      rawResponse: '',
      response: {
        model: 'actual-model',
        messages: [{ role: 'assistant', content: 'Wire reply' }],
        complete: true,
      },
      summary: { piRequestId: record.id, responseId: 'reply-1', complete: true },
    });
    const outcome = storage.replayPiRequestOutcome(record);
    assert.deepEqual(outcome, { kind: 'existing', recordId: wire, complete: true });
    assert.deepEqual(
      storage.list().map((row) => row.id),
      [wire],
      'an empty replay must never duplicate a complete wire capture',
    );
  });
});

test('a completing wire capture merges away an earlier empty interrupted offline record', async () => {
  await withStorage((storage) => {
    const record = input();
    assert.deepEqual(storage.replayPiRequestOutcome(record), {
      kind: 'saved',
      recordId: record.id,
      status: 'interrupted',
    });
    const wire = randomUUID();
    storage.create({
      id: wire,
      sessionId: record.sessionId,
      branchId: null,
      createdAt: '2026-11-20T08:00:01.000Z',
      request: record.request ?? {},
      summary: { piRequestId: record.id },
    });
    storage.complete(wire, {
      status: 'complete',
      rawResponse: '',
      response: {
        model: 'actual-model',
        messages: [{ role: 'assistant', content: 'Wire reply' }],
        complete: true,
      },
      summary: { piRequestId: record.id, responseId: 'reply-1', complete: true },
    });
    assert.equal(storage.get(record.id), undefined, 'empty interrupted offline copy was merged');
    assert.deepEqual(
      storage.list().map((row) => row.id),
      [wire],
    );
    // Merging must not tombstone the Pi request ID in deleted_requests.
    assert.deepEqual(
      storage.replayPiRequestOutcome({
        ...record,
        assistant: { ...assistant, responseId: 'reply-1' },
      }),
      { kind: 'existing', recordId: wire, complete: true },
    );
  });
});
