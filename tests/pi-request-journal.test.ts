import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  PiJournalReplayError,
  type PiReplayRecord,
  PiRequestJournal,
} from '../src/pi-request-journal.ts';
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
    if (process.platform !== 'win32')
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

test('a request larger than 64 MiB survives restart and is replayed only after its assistant ends', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-offline-large-'));
  try {
    const text = 'x'.repeat(64 * 1024 * 1024);
    const saved = { ...input(), request: { messages: [{ role: 'user', content: text }] } };
    const seed = new PiRequestJournal(dir, async () => false);
    await seed.begin(saved);
    assert.ok((await stat(join(dir, `${saved.id}.request.json`))).size > 64 * 1024 * 1024);
    let sends = 0;
    const resumed = new PiRequestJournal(dir, async (record) => {
      sends++;
      if (!record.request) return false;
      assert.deepEqual(record.request, saved.request);
      assert.deepEqual(record.assistant, assistant);
      return true;
    });
    await resumed.replay();
    assert.equal(sends, 0, 'an active large request must not be treated as an invalid archive');
    await seed.finish(saved.id, assistant);
    assert.equal((await readdir(dir)).length, 2);
    await resumed.replay();
    assert.equal(sends, 2, 'probe persistence first, then resend the missing archive once');
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a restarted journal acknowledges a durable capture without parsing the archived context', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-offline-probe-'));
  try {
    const saved = input();
    const owner = { pid: process.pid };
    const path = join(dir, `${saved.id}.request.json`);
    // Legacy envelopes put owner after the payload. A durable capture must not depend on parsing it.
    await writeFile(
      path,
      `${JSON.stringify({ id: saved.id, sessionId: saved.sessionId }).slice(0, -1)},"request":not-json,"owner":${JSON.stringify(owner)}}`,
    );
    let probes = 0;
    const resumed = new PiRequestJournal(dir, async (record) => {
      probes++;
      assert.deepEqual(record, { id: saved.id, sessionId: saved.sessionId });
      return true;
    });
    await resumed.replay();
    assert.equal(probes, 0, 'legacy ownership also protects an unfinished request');
    await writeFile(join(dir, `${saved.id}.response.json`), JSON.stringify(assistant));
    await resumed.replay();
    assert.equal(probes, 1);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an over-limit archive is retained and reports its size limit explicitly', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-offline-limit-'));
  try {
    const id = randomUUID();
    const path = join(dir, `${id}.request.json`);
    await writeFile(path, '{}');
    await truncate(path, 512 * 1024 * 1024 + 1);
    await assert.rejects(new PiRequestJournal(dir, async () => true).replay(), /exceeds 512 MiB/);
    assert.equal((await stat(path)).size, 512 * 1024 * 1024 + 1);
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

test('journal confirmation identifies the final reply without uploading the archived context', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-final-reply-'));
  const saved = input();
  const sent: PiReplayRecord[] = [];
  const journal = new PiRequestJournal(dir, async (record) => {
    sent.push(record);
    return record.responseId === 'final-reply';
  });
  try {
    await journal.begin(saved);
    await journal.finish(saved.id, { ...assistant, responseId: 'final-reply' }, { replay: false });
    await writeFile(join(dir, `${saved.id}.request.json`), 'full request must not be read');
    await journal.replay();
    assert.deepEqual(sent, [
      { id: saved.id, sessionId: saved.sessionId, responseId: 'final-reply' },
    ]);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await journal.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a directory that is not readable fails the pass with the directory stage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-directory-'));
  try {
    // A regular file where the journal directory belongs makes readdir() fail with ENOTDIR.
    await rm(dir, { recursive: true, force: true });
    await writeFile(dir, 'not a directory');
    const journal = new PiRequestJournal(dir, async () => true);
    await assert.rejects(journal.replay(), (error: unknown) => {
      assert.ok(error instanceof PiJournalReplayError);
      assert.equal(error.stage, 'directory');
      assert.equal(error.failures.length, 1);
      const [failure] = error.failures;
      assert.ok(failure?.cause instanceof Error);
      assert.equal((failure.cause as NodeJS.ErrnoException).code, 'ENOTDIR');
      return true;
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an ended call without a reply does not wait for its still-running owner', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-terminal-'));
  const record = input();
  const sent: PiReplayRecord[] = [];
  const journal = new PiRequestJournal(dir, async (value) => {
    sent.push(value);
    // The small probe is not an ACK here: the reply has to travel from the archive itself.
    return value.request !== undefined;
  });
  try {
    // `begin` stamps the live owner of this test process, exactly like a live Pi session.
    await journal.begin(record);
    await journal.replay();
    assert.equal(sent.length, 0, 'a running call keeps its request body out of the way');
    await journal.abandon(record.id, 'provider rejected the call', { replay: false });
    assert.deepEqual(
      (await readdir(dir)).sort(),
      [`${record.id}.request.json`, `${record.id}.terminal.json`],
      'the request body stays until persistence is confirmed',
    );
    await journal.replay();
    assert.equal(sent.length, 2, 'probe followed by one archived-request replay');
    assert.deepEqual(sent[1]?.request, record.request);
    assert.equal(sent[1]?.failure, 'provider rejected the call');
    assert.equal(sent[1]?.assistant, undefined);
    assert.deepEqual(await readdir(dir), [], 'confirmed archives are removed with the marker');
  } finally {
    journal.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a reply that could not be written travels with the terminal marker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-terminal-reply-'));
  const record = input();
  const sent: PiReplayRecord[] = [];
  const journal = new PiRequestJournal(dir, async (value) => {
    sent.push(value);
    return false;
  });
  try {
    await journal.begin(record);
    await journal.abandon(record.id, 'reply file was not written', { assistant, replay: false });
    assert.deepEqual(
      (await readdir(dir)).sort(),
      [`${record.id}.request.json`, `${record.id}.terminal.json`],
      'no separate reply file is required',
    );
    await journal.replay();
    assert.equal(sent.length, 2, 'probe followed by one archive carrying its reply');
    assert.deepEqual(sent[1]?.assistant, assistant);
    assert.equal(sent[1]?.failure, 'reply file was not written');
  } finally {
    journal.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an archive from an exited owner is retried without a marker', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-terminal-old-'));
  const record = input();
  const sent: PiReplayRecord[] = [];
  const journal = new PiRequestJournal(dir, async (value) => {
    sent.push(value);
    return value.request !== undefined;
  });
  try {
    await journal.begin(record);
    // An old archive whose owner is gone has no marker: it is still offered for persistence.
    const file = join(dir, `${record.id}.request.json`);
    const envelope = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...envelope, owner: { pid: 2 ** 22 + 7 } }));
    await journal.replay();
    assert.equal(sent.length, 2, 'probe followed by one archived-request replay');
    assert.deepEqual(sent[1]?.request, record.request);
    assert.equal(sent[1]?.failure, undefined);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    journal.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('unacknowledged archives cannot starve the rest in an unordered directory', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-fair-'));
  const records = Array.from({ length: 48 }, (_, index) => ({
    ...input(),
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
  }));
  // A directory may repeatedly return the middle range first, followed by lower and higher IDs.
  const order = [...records.slice(16, 32), ...records.slice(0, 16), ...records.slice(32)];
  const files = order.flatMap(({ id }) => [`${id}.request.json`, `${id}.response.json`]);
  const attempts = new Map<string, number>();
  const journal = new PiRequestJournal(dir, async (record) => {
    attempts.set(record.id, (attempts.get(record.id) ?? 0) + 1);
    return false;
  });
  try {
    for (const record of records) {
      await journal.begin(record);
      await journal.finish(record.id, assistant, { replay: false });
    }
    const listing = t.mock.method(fs, 'readdir', async () => files);
    syncBuiltinESMExports();
    try {
      for (let pass = 0; pass < 3; pass++) await journal.replay();
    } finally {
      listing.mock.restore();
      syncBuiltinESMExports();
    }
    const untouched = records.filter((record) => !attempts.has(record.id));
    assert.deepEqual(
      untouched.map((record) => record.id),
      [],
      'every archive was offered for persistence at least once',
    );
    assert.equal(
      (await readdir(dir)).length,
      records.length * 2,
      'nothing is deleted unacknowledged',
    );
  } finally {
    journal.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a pass still stops at its quota and only confirmed archives are deleted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-quota-'));
  const records = Array.from({ length: 20 }, () => input());
  const journal = new PiRequestJournal(dir, async () => true);
  try {
    for (const record of records) {
      await journal.begin(record);
      await journal.finish(record.id, assistant, { replay: false });
    }
    await journal.replay();
    assert.equal(
      (await readdir(dir)).length,
      (records.length - 16) * 2,
      'one pass persists at most sixteen archives',
    );
    for (let pass = 0; pass < 4 && (await readdir(dir)).length; pass++) await journal.replay();
    assert.deepEqual(await readdir(dir), [], 'the rest are persisted by later passes');
  } finally {
    journal.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an unreadable archive is reported as read while other archives still replay', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-read-'));
  const good = input();
  const broken = input();
  const unavailable = input();
  const storageError = Object.assign(new Error('storage unavailable'), { code: 'ENOENT' });
  const sent: string[] = [];
  const journal = new PiRequestJournal(dir, async (record) => {
    if (record.id === unavailable.id) throw storageError;
    // Only the healthy archive is already durable; the broken one needs a full upload, which
    // must fail while reading its malformed reply.
    if (record.id !== good.id) return false;
    sent.push(record.id);
    return true;
  });
  try {
    await journal.begin(good);
    await journal.finish(good.id, assistant, { replay: false });
    await journal.begin(broken);
    // A malformed reply fails parsing, which is a read failure rather than a send failure.
    await writeFile(join(dir, `${broken.id}.response.json`), '{"role":');
    await journal.begin(unavailable);
    await journal.finish(unavailable.id, assistant, { replay: false });
    await assert.rejects(journal.replay(), (error: unknown) => {
      assert.ok(error instanceof PiJournalReplayError);
      const read = error.failures.find((failure) => failure.stage === 'read');
      assert.ok(read, 'the malformed archive is attributed to reading');
      assert.equal(read.piRequestId, broken.id);
      assert.ok(read.cause instanceof SyntaxError);
      const send = error.failures.find((failure) => failure.stage === 'send');
      assert.equal(send?.piRequestId, unavailable.id);
      assert.equal(send?.cause, storageError);
      return true;
    });
    assert.deepEqual(sent, [good.id], 'the healthy archive still persisted');
    assert.deepEqual(
      (await readdir(dir)).sort(),
      [
        `${broken.id}.request.json`,
        `${broken.id}.response.json`,
        `${unavailable.id}.request.json`,
        `${unavailable.id}.response.json`,
      ].sort(),
    );
  } finally {
    await journal.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('every failure in the same stage is reported instead of only the first', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-failures-'));
  const first = input();
  const second = input();
  const journal = new PiRequestJournal(dir, async () => false);
  try {
    await journal.begin(first);
    await journal.finish(first.id, assistant, { replay: false });
    await journal.begin(second);
    await journal.finish(second.id, assistant, { replay: false });
    await writeFile(join(dir, `${first.id}.response.json`), '{"role":');
    await writeFile(join(dir, `${second.id}.response.json`), '{"role":');
    await assert.rejects(journal.replay(), (error: unknown) => {
      assert.ok(error instanceof PiJournalReplayError);
      const read = error.failures.filter((failure) => failure.stage === 'read');
      assert.deepEqual(
        read.map((failure) => failure.piRequestId).sort(),
        [first.id, second.id].sort(),
      );
      assert.ok(read.every((failure) => failure.cause instanceof SyntaxError));
      return true;
    });
  } finally {
    await journal.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a full archive whose storage write fails is reported as send and kept for a retry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-send-'));
  const saved = input();
  let attempts = 0;
  const journal = new PiRequestJournal(dir, async (record) => {
    attempts++;
    // The metadata probe cannot confirm; the full upload then hits a failed database write.
    if (record.request === undefined) return false;
    throw new Error('storage failed');
  });
  try {
    await journal.begin(saved);
    await journal.finish(saved.id, assistant, { replay: false });
    await assert.rejects(journal.replay(), (error: unknown) => {
      assert.ok(error instanceof PiJournalReplayError);
      assert.equal(error.failures.length, 1);
      assert.equal(error.stage, 'send');
      assert.equal(error.failures[0]?.piRequestId, saved.id);
      assert.match(String(error.failures[0]?.cause), /storage failed/);
      return true;
    });
    assert.equal(attempts, 2, 'the metadata probe and the full upload are distinct attempts');
    assert.equal((await readdir(dir)).length, 2, 'both archive files survive a storage failure');
  } finally {
    await journal.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a response whose deletion fails is retried without another upload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-cleanup-'));
  const saved = input();
  const sends: string[] = [];
  const journal = new PiRequestJournal(dir, async (record) => {
    sends.push(record.request === undefined ? 'metadata' : 'full');
    return true;
  });
  try {
    await journal.begin(saved);
    // Keep the request file and turn the response path into a directory so its rm() fails.
    await journal.finish(saved.id, assistant, { replay: false });
    await writeFile(join(dir, `${saved.id}.response.json.keep`), 'x');
    await rm(join(dir, `${saved.id}.response.json`));
    await mkdir(join(dir, `${saved.id}.response.json`));
    await assert.rejects(journal.replay(), (error: unknown) => {
      assert.ok(error instanceof PiJournalReplayError);
      assert.equal(error.failures.length, 1);
      assert.equal(error.stage, 'cleanup');
      assert.equal(error.failures[0]?.piRequestId, saved.id);
      return true;
    });
    assert.deepEqual(sends, ['metadata'], 'the ACK is not sent again');
    // The request envelope is removed first so no other scanner can see an orphan request file
    // without its reply while response cleanup is retrying.
    assert.deepEqual((await readdir(dir)).sort(), [
      `${saved.id}.response.json`,
      `${saved.id}.response.json.keep`,
    ]);
    // Fix the file system and let the next pass finish the cleanup without any send.
    await rm(join(dir, `${saved.id}.response.json`), { recursive: true, force: true });
    await journal.replay();
    assert.deepEqual(sends, ['metadata'], 'cleanup retry never re-sends');
    assert.deepEqual(await readdir(dir), [`${saved.id}.response.json.keep`]);
  } finally {
    await journal.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a full cleanup set defers new confirmations and keeps every archive', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-budget-'));
  const sends: string[] = [];
  const journal = new PiRequestJournal(dir, async (record) => {
    sends.push(record.id);
    return true;
  });
  try {
    // 20 complete archives: at most 16 confirmations per pass.
    const ids: string[] = [];
    for (let index = 0; index < 20; index++) {
      const saved = input();
      ids.push(saved.id);
      await journal.begin(saved);
      await journal.finish(saved.id, assistant, { replay: false });
    }
    await journal.replay();
    assert.equal(sends.length, 16, 'one pass confirms at most 16 archives');
    assert.equal(
      (await readdir(dir)).filter((name) => name.endsWith('.request.json')).length,
      4,
      'the remaining archives stay intact',
    );
    sends.length = 0;
    await journal.replay();
    assert.equal(sends.length, 4, 'the next pass continues with the leftovers');
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.endsWith('.json')),
      [],
      'all archives are cleared once the budget catches up',
    );
    assert.equal(new Set(ids).size, 20);
  } finally {
    await journal.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('drain reads response and terminal files written after its initial directory snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-race-'));
  const uploaded: Array<{
    id: string;
    failure: string | undefined;
    assistant: Record<string, unknown> | undefined;
  }> = [];
  const first = input();
  const second = input();
  // Ensure `first` sorts before `second` so drain processes `first` before inspecting `second`.
  first.id = `00000000-0000-4000-8000-${first.id.slice(-12)}`;
  second.id = `ffffffff-ffff-4fff-8fff-${second.id.slice(-12)}`;
  let abandonedSecond = false;
  const journal = new PiRequestJournal(dir, async (record) => {
    if (record.id === first.id && !abandonedSecond) {
      abandonedSecond = true;
      // Write `second`'s terminal file and mark it ended AFTER drain()'s initial readdir().
      await journal.abandon(second.id, 'abandoned mid-drain', { assistant, replay: false });
      return true;
    }
    if (!record.request) return false;
    uploaded.push({ id: record.id, failure: record.failure, assistant: record.assistant });
    return true;
  });
  try {
    await journal.begin(first);
    await journal.finish(first.id, assistant, { replay: false });
    await journal.begin(second);
    await journal.replay();
    assert.equal(uploaded.length, 1);
    assert.equal(uploaded[0]?.id, second.id);
    assert.equal(uploaded[0]?.failure, 'abandoned mid-drain');
    assert.deepEqual(uploaded[0]?.assistant, assistant);
  } finally {
    await journal.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('drain prunes in-memory metadata and ended markers for externally cleaned archives', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-prune-mem-'));
  const journal = new PiRequestJournal(dir, async () => false);
  try {
    const saved = input();
    await journal.begin(saved);
    await journal.abandon(saved.id, 'done', { replay: false });
    // Simulate another process (e.g. server offlineJournal) cleaning up the archive on disk.
    await rm(join(dir, `${saved.id}.request.json`), { force: true });
    await rm(join(dir, `${saved.id}.terminal.json`), { force: true });
    await journal.replay();
    const internal = journal as unknown as { metadata: Map<string, unknown>; ended: Set<string> };
    assert.equal(internal.metadata.size, 0);
    assert.equal(internal.ended.size, 0);
  } finally {
    await journal.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('concurrent cleanup between probe and full read never replays an empty interrupted record', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-concurrent-cleanup-'));
  const saved = input();
  const fullUploads: PiReplayRecord[] = [];
  const owner = new PiRequestJournal(dir, async () => false);
  const scanner = new PiRequestJournal(dir, async (record) => {
    if (record.request === undefined) {
      // Simulate the owner finishing its fast ACK probe and deleting the archive files right
      // after this scanner saw `.response.json` in readdir(), leaving `.request.json` briefly
      // readable before `.response.json` vanishes (or removing all files mid-read).
      await rm(join(dir, `${saved.id}.response.json`), { force: true });
      return false;
    }
    fullUploads.push(record);
    return true;
  });
  try {
    await owner.begin(saved);
    await owner.finish(saved.id, assistant, { replay: false });
    await scanner.replay();
    assert.deepEqual(
      fullUploads,
      [],
      'disappearing response file must be skipped instead of uploaded as an empty crash',
    );
  } finally {
    await owner.stop();
    await scanner.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('concurrent cleanup of a terminal archive mid-drain never replays an empty interrupted record', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-concurrent-terminal-'));
  const saved = input();
  const fullUploads: PiReplayRecord[] = [];
  const owner = new PiRequestJournal(dir, async () => false);
  const scanner = new PiRequestJournal(dir, async (record) => {
    if (record.request === undefined) {
      await rm(join(dir, `${saved.id}.terminal.json`), { force: true });
      return false;
    }
    fullUploads.push(record);
    return true;
  });
  try {
    await owner.begin(saved);
    await owner.abandon(saved.id, 'aborted', { replay: false });
    await scanner.replay();
    assert.deepEqual(fullUploads, []);
  } finally {
    await owner.stop();
    await scanner.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
