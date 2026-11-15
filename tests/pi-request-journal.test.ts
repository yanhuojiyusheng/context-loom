import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type PiReplayRecord, PiRequestJournal } from '../src/pi-request-journal.ts';
import { Storage } from '../src/storage.ts';

const input = (): PiReplayRecord => ({
  id: randomUUID(),
  sessionId: 'offline-session',
  branchId: 'branch',
  createdAt: '2026-11-15T08:00:00.000Z',
  request: { model: 'route', messages: [{ role: 'user', content: 'Recover this request' }] },
});
const assistant = {
  role: 'assistant',
  content: [{ type: 'text', text: 'Recovered reply' }],
  model: 'actual-model',
  stopReason: 'stop',
  usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
};

test('offline journal survives a new instance, keeps unacknowledged files and deletes only after durable ACK', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-offline-'));
  try {
    const saved = input();
    const first = new PiRequestJournal(dir, async () => false);
    await first.begin(saved);
    await first.finish(saved.id, assistant);
    const files = await readdir(dir);
    assert.equal(files.filter((name) => name.endsWith('.json')).length, 2);
    for (const file of files) assert.equal((await stat(join(dir, file))).mode & 0o777, 0o600);
    assert.ok(
      (await readFile(join(dir, `${saved.id}.request.json`), 'utf8')).includes(
        'Recover this request',
      ),
    );
    const storage = new Storage(join(dir, 'test.sqlite'));
    try {
      const second = new PiRequestJournal(dir, async (value) => storage.replayPiRequest(value));
      await second.replay();
      assert.equal((await readdir(dir)).filter((name) => name.endsWith('.json')).length, 0);
      const row = storage.get(saved.id);
      assert.ok(row);
      assert.equal(row.status, 'complete');
      assert.equal(row.summary.source, 'pi-offline');
      assert.deepEqual(row.request, saved.request);
      assert.equal(
        (row.response as { messages: Array<{ content: Array<{ text: string }> }> }).messages[0]
          ?.content[0]?.text,
        'Recovered reply',
      );
      assert.equal(storage.list().length, 1);
      assert.equal(storage.replayPiRequest({ ...saved, assistant }), true);
      assert.equal(storage.list().length, 1, 'retry never duplicates a request');
    } finally {
      storage.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('offline replay preserves an existing captured response and refuses an in-progress capture or wrong session', () => {
  const storage = new Storage(':memory:');
  try {
    const saved = input();
    assert.ok(saved.request && saved.createdAt);
    storage.create({ ...saved, request: saved.request, createdAt: saved.createdAt });
    assert.equal(storage.replayPiRequest({ ...saved, assistant }), false);
    storage.complete(saved.id, {
      status: 'complete',
      rawResponse: 'exact captured SSE',
      response: { messages: [{ role: 'assistant', content: 'actual wire reply' }], usage: null },
    });
    const before = storage.get(saved.id);
    assert.equal(storage.replayPiRequest({ ...saved, assistant }), true);
    assert.deepEqual(storage.get(saved.id), before);
    assert.equal(storage.replayPiRequest({ id: saved.id, sessionId: 'different-session' }), false);
    const unfinished = input();
    assert.equal(storage.replayPiRequest(unfinished), true);
    assert.equal(
      storage.get(unfinished.id)?.status,
      'interrupted',
      'an orphan request never becomes a fake success',
    );
  } finally {
    storage.close();
  }
});

test('replay repairs a shutdown-interrupted capture with no response while preserving its original request bytes', () => {
  const storage = new Storage(':memory:');
  try {
    const saved = input();
    assert.ok(saved.createdAt);
    const request = {
      messages: [{ role: 'user', content: 'actual proxy input' }],
      untouched: true,
    };
    storage.create({
      id: saved.id,
      sessionId: saved.sessionId,
      createdAt: saved.createdAt,
      request,
      forwardedRequest: { ...request, actualForwarded: true },
    });
    storage.recover();
    assert.equal(
      storage.replayPiRequest({ id: saved.id, sessionId: saved.sessionId }),
      false,
      'a probe must not discard the only recoverable reply',
    );
    assert.equal(storage.replayPiRequest({ ...saved, assistant }), true);
    const row = storage.get(saved.id);
    assert.deepEqual(row?.request, request);
    assert.deepEqual(row?.forwardedRequest, { ...request, actualForwarded: true });
    assert.equal(row?.status, 'complete');
    assert.equal(row?.summary.piOffline, true);
    assert.equal(storage.list().length, 1);
  } finally {
    storage.close();
  }
});

test('stopping a replay finishes its accepted write and leaves the remaining archives for the next service', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-offline-stop-'));
  try {
    const seed = new PiRequestJournal(dir, async () => false);
    for (let n = 0; n < 2; n++) {
      const saved = input();
      await seed.begin(saved);
      await seed.finish(saved.id, assistant);
    }
    let release!: () => void;
    let entered!: () => void;
    let calls = 0;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const replay = new PiRequestJournal(dir, async () => {
      calls++;
      entered();
      await gate;
      return true;
    });
    const pending = replay.replay();
    await started;
    const stopping = replay.stop();
    release();
    await Promise.all([pending, stopping]);
    assert.equal(calls, 1);
    assert.equal(
      (await readdir(dir)).length,
      2,
      'the other request and reply must survive shutdown',
    );
    await new PiRequestJournal(dir, async () => true).replay();
    assert.equal((await readdir(dir)).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a journal never publishes or removes a still-running request before its assistant ends', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-offline-active-'));
  let sends = 0;
  try {
    const journal = new PiRequestJournal(dir, async () => {
      sends++;
      return true;
    });
    const saved = input();
    await journal.begin(saved);
    await new PiRequestJournal(dir, async () => {
      sends++;
      return true;
    }).replay();
    assert.equal(sends, 0);
    assert.equal((await readdir(dir)).length, 1);
    await journal.finish(saved.id, assistant);
    assert.equal(
      sends,
      1,
      'an existing durable capture is acknowledged without retransmitting the full payload',
    );
    assert.equal((await readdir(dir)).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
