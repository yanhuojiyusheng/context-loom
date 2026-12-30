import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { localTransport } from '../src/local-fetch.ts';
import { PiRequestJournal } from '../src/pi-request-journal.ts';
import { createLoomServer } from '../src/server.ts';
import { Storage } from '../src/storage.ts';

import { piProviderFixture } from './pi-provider-fixture.ts';

function completeAttempt(fixture: ReturnType<typeof piProviderFixture>) {
  return fixture.request(
    { messages: [{ role: 'user', content: 'Preserve this request' }] },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'Answer' }],
      stopReason: 'stop',
    },
  );
}

test('a healthy HTTP service confirms committed archives while its writer is blocked', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-ack-'));
  const path = join(dir, 'loom.sqlite');
  const id = randomUUID();
  const seed = new Storage(path);
  seed.create({ id, sessionId: 'session', createdAt: '2026-01-01', request: { messages: [] } });
  seed.complete(id, {
    status: 'complete',
    rawResponse: 'Original bytes',
    response: { messages: [{ role: 'assistant', content: 'Recorded reply' }], complete: true },
  });
  seed.close();
  const storage = new AsyncStorage(path);
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  await server.ready();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const probeArchive = (input: { id: string; sessionId: string }) =>
    fetch(`${base}/api/pi/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(10_000),
    });
  const lock = new DatabaseSync(path);
  let writing: Promise<void> | undefined;
  try {
    // Open the read worker before testing independence from the blocked writer.
    assert.deepEqual(await (await probeArchive({ id, sessionId: 'session' })).json(), {
      persisted: true,
    });
    lock.exec('BEGIN IMMEDIATE');
    let settled = false;
    writing = storage
      .create(
        { id: randomUUID(), sessionId: 'session', createdAt: '2026-01-02', request: {} },
        5000,
      )
      .finally(() => {
        settled = true;
      });
    void writing.catch(() => {});
    assert.equal((await fetch(`${base}/api/status`)).status, 200);
    for (const [probe, persisted] of [
      [{ id, sessionId: 'session' }, true],
      [{ id, sessionId: 'wrong-session' }, false],
      [{ id: randomUUID(), sessionId: 'session' }, false],
    ] as const) {
      const response = await probeArchive(probe);
      assert.deepEqual(await response.json(), { persisted });
    }
    assert.equal(settled, false, 'ACK probes must not wait for the queued write');
  } finally {
    if (lock.isTransaction) lock.exec('ROLLBACK');
    lock.close();
    try {
      await writing;
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await server.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('Pi logs repeated confirmation timeouts to diagnostics without printing to stderr', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-warning-'));
  const savedDir = process.env.LOOM_DATA_DIR;
  const fetch = localTransport.fetch;
  const error = console.error;
  const clock = Date.now;
  let now = 100_000;
  const warnings: string[] = [];
  process.env.LOOM_DATA_DIR = dir;
  localTransport.fetch = async () => new Response('{}');
  console.error = (...args) => {
    warnings.push(args.join(' '));
  };
  Date.now = () => now;
  const journal = new PiRequestJournal(dir, async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  });
  const readReplayEvents = async () =>
    (await readFile(join(dir, 'startup.jsonl'), 'utf8').catch(() => ''))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === 'replay_pass_failed');
  const waitForEvents = async (expected: number) => {
    for (let n = 0; n < 200; n++) {
      const events = await readReplayEvents();
      if (events.length >= expected) return events;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return readReplayEvents();
  };
  const fixture = piProviderFixture({ journal: { journal } });
  try {
    await fixture.start();
    for (let n = 0; n < 3; n++) {
      await completeAttempt(fixture);
      await journal.replay().catch(() => undefined);
    }
    let events = await waitForEvents(1);
    assert.equal(warnings.length, 0, 'offline spool retries must not print to Pi stderr');
    assert.equal(events.length, 1, 'identical retries must not log a line every time');
    assert.equal(events[0]?.reason, 'replay_timeout');
    assert.equal(events[0]?.stage, 'send');
    assert.equal(events[0]?.count, undefined);
    now += 30_001;
    await completeAttempt(fixture);
    await journal.replay().catch(() => undefined);
    events = await waitForEvents(2);
    assert.equal(warnings.length, 0);
    assert.equal(events.length, 2);
    assert.equal(events[1]?.reason, 'replay_timeout');
    assert.equal(events[1]?.count, 4);
    assert.equal((await readdir(dir)).filter((name) => name.endsWith('.json')).length, 8);
  } finally {
    await fixture.shutdown();
    if (savedDir === undefined) delete process.env.LOOM_DATA_DIR;
    else process.env.LOOM_DATA_DIR = savedDir;
    localTransport.fetch = fetch;
    console.error = error;
    Date.now = clock;
    await rm(dir, { recursive: true, force: true });
  }
});

test('Pi allows a full archived-context upload more time than a metadata ACK probe', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-upload-'));
  const savedDir = process.env.LOOM_DATA_DIR;
  const fetch = localTransport.fetch;
  const timeout = AbortSignal.timeout;
  const deadlines: number[] = [];
  let uploaded!: () => void;
  const upload = new Promise<void>((resolve) => {
    uploaded = resolve;
  });
  process.env.LOOM_DATA_DIR = dir;
  AbortSignal.timeout = (milliseconds) => {
    deadlines.push(milliseconds);
    return timeout(milliseconds);
  };
  localTransport.fetch = async (input, init) => {
    const replay = String(input).endsWith('/api/pi/replay');
    const record = JSON.parse(String(init?.body ?? '{}'));
    if (replay && record.request) uploaded();
    return new Response(JSON.stringify(replay ? { persisted: !!record.request } : {}));
  };
  const fixture = piProviderFixture({ journal: {} });
  try {
    await fixture.start();
    await completeAttempt(fixture);
    await upload;
    await fixture.shutdown();
    assert.deepEqual(deadlines, [1000, 5_000, 30_000]);
    assert.deepEqual(await readdir(join(dir, 'pi-pending')), []);
  } finally {
    await fixture.shutdown();
    if (savedDir === undefined) delete process.env.LOOM_DATA_DIR;
    else process.env.LOOM_DATA_DIR = savedDir;
    localTransport.fetch = fetch;
    AbortSignal.timeout = timeout;
    await rm(dir, { recursive: true, force: true });
  }
});

test('Pi reports a confirmed archive whose cleanup failed and finishes it on the next scan', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-pi-cleanup-'));
  const savedDir = process.env.LOOM_DATA_DIR;
  const fetch = localTransport.fetch;
  const error = console.error;
  process.env.LOOM_DATA_DIR = dir;
  const pending = join(dir, 'pi-pending');
  const stash = join(dir, 'stashed-request.json');
  const warnings: string[] = [];
  console.error = (...args) => {
    warnings.push(args.join(' '));
  };
  let replayCalls = 0;
  let confirmed: string | undefined;
  localTransport.fetch = async (input, init) => {
    if (!String(input).endsWith('/api/pi/replay')) return new Response('{}');
    replayCalls++;
    const record = JSON.parse(String(init?.body ?? '{}')) as { id: string; request?: unknown };
    // The metadata ACK is answered, then the request file is hidden behind a directory so its
    // deletion fails first and leaves the reply file untouched until cleanup retries.
    if (record.request === undefined && confirmed === undefined) {
      confirmed = record.id;
      await rename(join(pending, `${record.id}.request.json`), stash);
      await mkdir(join(pending, `${record.id}.request.json`));
    }
    return new Response(JSON.stringify({ persisted: true }));
  };
  const fixture = piProviderFixture({ journal: {} });
  const readCleanupEvents = async () =>
    (await readFile(join(dir, 'startup.jsonl'), 'utf8').catch(() => ''))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === 'replay_pass_failed');
  const settle = async (ready: () => Promise<boolean>) => {
    for (let n = 0; n < 300 && !(await ready()); n++) await new Promise((r) => setTimeout(r, 10));
  };
  try {
    await fixture.start();
    await completeAttempt(fixture);
    await settle(async () => (await readCleanupEvents()).length > 0);
    const events = await readCleanupEvents();
    assert.equal(warnings.length, 0, 'cleanup failure must stay in diagnostic log, not Pi stderr');
    assert.equal(events.length, 1, 'one operation logs one diagnostic');
    assert.equal(events[0]?.reason, 'journal_cleanup_failed');
    assert.equal(events[0]?.stage, 'cleanup');
    assert.equal(replayCalls, 1, 'the archive was confirmed once');
    assert.ok(confirmed, 'the fixture must observe the ACK');
    assert.deepEqual((await readdir(pending)).sort(), [
      `${confirmed}.request.json`,
      `${confirmed}.response.json`,
    ]);
    // Repair the file system; the same Pi instance rescans and finishes the cleanup.
    await rm(join(pending, `${confirmed}.request.json`), { recursive: true, force: true });
    await rename(stash, join(pending, `${confirmed}.request.json`));
    await fixture.start();
    await settle(async () => (await readdir(pending)).length === 0);
    assert.deepEqual(await readdir(pending), []);
    assert.equal(replayCalls, 1, 'cleanup retry never re-sends the archive');
    assert.equal((await readCleanupEvents()).length, 1, 'a repaired cleanup is silent');
    assert.equal(warnings.length, 0);
  } finally {
    await fixture.shutdown();
    if (savedDir === undefined) delete process.env.LOOM_DATA_DIR;
    else process.env.LOOM_DATA_DIR = savedDir;
    localTransport.fetch = fetch;
    console.error = error;
    await rm(dir, { recursive: true, force: true });
  }
});
