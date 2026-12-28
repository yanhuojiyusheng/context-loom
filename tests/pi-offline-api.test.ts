import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AsyncStorage } from '../src/async-storage.ts';
import { PiRequestJournal } from '../src/pi-request-journal.ts';
import { PiSync } from '../src/pi-sync.ts';
import { createLoomServer } from '../src/server.ts';
import { stopService } from '../src/service.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

async function fixture(run: (storage: AsyncStorage, base: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-offline-api-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  try {
    await storage.waitUntilReady();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await run(storage, `http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
}

test('replay ACK waits for database completion, retries deduplicate, and invalid IDs are rejected', async () => {
  await fixture(async (storage, base) => {
    const id = randomUUID();
    const record = {
      id,
      sessionId: 'offline',
      createdAt: '2026-11-15T00:00:00Z',
      request: { messages: [{ role: 'user', content: 'Replay me' }] },
      assistant: {
        role: 'assistant',
        model: 'actual',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Answer' }],
      },
    };
    const original = storage.replayPiRequestOutcome.bind(storage);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    storage.replayPiRequestOutcome = async (input) => {
      await gate;
      return original(input);
    };
    let done = false;
    const pending = fetch(`${base}/api/pi/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(record),
    }).then((value) => {
      done = true;
      return value;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(done, false, 'HTTP ACK cannot precede the database write');
      assert.equal((await storage.list()).length, 0);
    } finally {
      release();
    }
    const response = await pending;
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { persisted: true });
    const retry = await fetch(`${base}/api/pi/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(record),
    });
    assert.deepEqual(await retry.json(), { persisted: true });
    assert.equal((await storage.list()).length, 1);
    const bad = await fetch(`${base}/api/pi/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...record, id: '../../bad' }),
    });
    assert.equal(bad.status, 400);
  });
});

test('a deleted request stays absent when an unconfirmed archive is replayed', async () => {
  await fixture(async (storage, base) => {
    const id = randomUUID();
    const record = {
      id,
      sessionId: 'deleted-offline',
      createdAt: '2026-11-15T00:00:00Z',
      request: { messages: [{ role: 'user', content: 'delete me' }] },
      assistant: { role: 'assistant', stopReason: 'stop', content: 'reply' },
    };
    const replay = (input: unknown) =>
      fetch(`${base}/api/pi/replay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
    assert.deepEqual(await (await replay(record)).json(), { persisted: true });
    assert.equal((await fetch(`${base}/api/requests/${id}`, { method: 'DELETE' })).status, 204);
    for (const input of [{ id, sessionId: record.sessionId }, record]) {
      assert.deepEqual(await (await replay(input)).json(), { persisted: true });
      assert.equal((await fetch(`${base}/api/requests/${id}`)).status, 404);
    }
    assert.deepEqual(await storage.list(), []);
  });
});

test('deleting an active capture does not interrupt the response or restore the completed record', async () => {
  let finish = () => {};
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"choices":[');
    finish = () => {
      if (!res.writableEnded)
        res.end('{"message":{"role":"assistant","content":"finished"},"finish_reason":"stop"}]}');
    };
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  try {
    await fixture(async (storage, base) => {
      const id = randomUUID();
      const completed = Promise.withResolvers<void>();
      const complete = storage.complete.bind(storage);
      storage.complete = async (...args) => {
        await complete(...args);
        completed.resolve();
      };
      try {
        const response = await fetch(
          `${base}/proxy/${encodeURIComponent(`http://127.0.0.1:${address.port}`)}/chat/completions`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-loom-session': 'active-delete',
              'x-loom-request-id': id,
            },
            body: JSON.stringify({ messages: [{ role: 'user', content: 'keep forwarding' }] }),
          },
        );
        const recordId = response.headers.get('x-loom-record-id');
        assert.ok(recordId);
        for (let n = 0; n < 200 && !(await storage.get(recordId)); n++)
          await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(
          (await fetch(`${base}/api/requests/${recordId}`, { method: 'DELETE' })).status,
          204,
        );
        finish();
        assert.equal(response.status, 200);
        assert.equal((await response.json()).choices[0].message.content, 'finished');
        await completed.promise;
        assert.equal((await fetch(`${base}/api/requests/${recordId}`)).status, 404);
        const replay = await fetch(`${base}/api/pi/replay`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id, sessionId: 'active-delete' }),
        });
        assert.deepEqual(await replay.json(), { persisted: true });
        const status = await (await fetch(`${base}/api/status`)).json();
        assert.deepEqual(status.warnings, []);
      } finally {
        finish();
      }
    });
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test('the replay endpoint accepts a legitimate context larger than 64 MiB', async () => {
  await fixture(async (storage, base) => {
    let accepted = false;
    storage.replayPiRequestOutcome = async (record) => {
      const content = ((record.request?.messages ?? []) as { content: string }[])[0]?.content;
      assert.equal(content?.length, 64 * 1024 * 1024);
      accepted = true;
      return { kind: 'saved', recordId: record.id, status: 'complete' };
    };
    const response = await fetch(`${base}/api/pi/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: randomUUID(),
        sessionId: 'large-offline',
        request: { messages: [{ role: 'user', content: 'x'.repeat(64 * 1024 * 1024) }] },
      }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { persisted: true });
    assert.equal(accepted, true);
  });
});

test('identical background warnings occupy one entry and retain the total occurrence count', async () => {
  await fixture(async (storage, base) => {
    const original = storage.refreshHomeCache.bind(storage);
    let occurrences = 0;
    storage.refreshHomeCache = async (limit) => {
      if (occurrences < 3) {
        occurrences++;
        throw new Error('repeated fixture failure');
      }
      return original(limit);
    };
    await fetch(`${base}/api/home/sessions?format=summary`);
    let warnings: string[] = [];
    for (let n = 0; n < 100; n++) {
      const status = await fetch(`${base}/api/status`).then((r) => r.json());
      warnings = status.warnings.filter((value: string) =>
        value.includes('repeated fixture failure'),
      );
      if (occurrences === 3 && warnings.some((value) => value.includes('3 total'))) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(occurrences, 3);
    assert.equal(warnings.length, 1, 'the same error must not fill the entire warning list');
    assert.match(warnings[0] ?? '', /3 total/);
    assert.match(warnings[0] ?? '', /latest/);
  });
});

test('service startup replays completed and orphaned archives, then removes only confirmed files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-offline-startup-'));
  const pending = join(dir, 'pi-pending');
  const journal = new PiRequestJournal(pending, async () => false);
  const done = {
    id: randomUUID(),
    sessionId: 'completed-offline',
    createdAt: '2026-11-15T00:00:00Z',
    request: { messages: [{ role: 'user', content: 'done' }] },
  };
  const orphan = { ...done, id: randomUUID(), sessionId: 'orphan' };
  const active = { ...done, id: randomUUID(), sessionId: 'still-running' };
  await journal.begin(done);
  await journal.finish(done.id, {
    role: 'assistant',
    stopReason: 'stop',
    model: 'real',
    content: [{ type: 'text', text: 'saved reply' }],
  });
  await journal.begin(orphan);
  await journal.begin(active);
  const orphanPath = join(pending, `${orphan.id}.request.json`);
  const old = JSON.parse(await readFile(orphanPath, 'utf8'));
  old.owner = { pid: 2_000_000_000, start: 'dead' };
  await writeFile(orphanPath, JSON.stringify(old));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  try {
    await storage.waitUntilReady();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    for (let n = 0; n < 200 && (await readdir(pending)).length > 1; n++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await storage.get(done.id))?.status, 'complete');
    assert.equal((await storage.get(orphan.id))?.status, 'interrupted');
    assert.equal(await storage.get(active.id), undefined);
    assert.deepEqual(await readdir(pending), [`${active.id}.request.json`]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a live proxy capture retains the Pi correlation ID and confirmed replay never replaces raw bytes', async () => {
  let upstreamCalls = 0;
  const upstream = createServer((req, res) => {
    upstreamCalls++;
    assert.equal(req.headers['x-loom-pi-capture'], undefined);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'wire-reply',
        model: 'wire-model',
        choices: [
          { message: { role: 'assistant', content: 'wire answer' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      }),
    );
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  assert.ok(address && typeof address !== 'string');
  try {
    await fixture(async (storage, base) => {
      const id = randomUUID();
      const response = await fetch(
        `${base}/proxy/${encodeURIComponent(`http://127.0.0.1:${address.port}`)}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-loom-session': 'live',
            'x-loom-request-id': id,
            'x-loom-pi-capture': 'memory',
          },
          body: JSON.stringify({
            model: 'route',
            messages: [{ role: 'user', content: 'live input' }],
          }),
        },
      );
      assert.equal(response.status, 200);
      await response.text();
      const recordId = response.headers.get('x-loom-record-id');
      assert.ok(recordId);
      assert.notEqual(recordId, id);
      let before = await storage.get(recordId);
      for (let n = 0; n < 100 && before?.status !== 'complete'; n++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        before = await storage.get(recordId);
      }
      assert.equal(before?.status, 'complete');
      assert.equal(before?.summary.piRequestId, id);
      assert.equal(before?.summary.piCapture, 'memory');
      const replay = await fetch(`${base}/api/pi/replay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id,
          sessionId: 'live',
          request: { messages: [] },
          createdAt: '2026-11-15T00:00:00Z',
          assistant: { role: 'assistant', responseId: 'wire-reply', content: 'native alternative' },
        }),
      });
      assert.deepEqual(await replay.json(), { persisted: true });
      assert.deepEqual(await storage.get(recordId), before);
      assert.equal(await storage.get(id), undefined);
      assert.equal(upstreamCalls, 1);
    });
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test('only persisted Pi calls prioritize history while all capture types can be recorded and replayed', async (t) => {
  const prioritized: string[] = [];
  t.mock.method(PiSync.prototype, 'prioritizeSession', (session: string) => {
    prioritized.push(session);
  });
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'wire',
        choices: [{ message: { role: 'assistant', content: 'wire reply' }, finish_reason: 'stop' }],
      }),
    );
  });
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  try {
    await fixture(async (storage, base) => {
      for (const mode of ['memory', 'standalone', 'persisted'] as const) {
        const sessionId = `session-${mode}`;
        const request = { messages: [{ role: 'user', content: mode }] };
        const response: Response = await fetch(
          `${base}/proxy/${encodeURIComponent(`http://127.0.0.1:${address.port}`)}/chat/completions`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-loom-session': sessionId,
              'x-loom-request-id': randomUUID(),
              ...(mode === 'persisted' ? {} : { 'x-loom-pi-capture': mode }),
            },
            body: JSON.stringify(request),
          },
        );
        assert.equal(response.status, 200);
        await response.text();
        const id = response.headers.get('x-loom-record-id');
        assert(id);
        const replayId = randomUUID();
        const replay = await fetch(`${base}/api/pi/replay`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            id: replayId,
            sessionId,
            createdAt: new Date().toISOString(),
            request,
            ...(mode === 'persisted' ? {} : { piCapture: mode }),
            assistant: {
              role: 'assistant',
              responseId: 'offline',
              stopReason: 'stop',
              content: [{ type: 'text', text: 'offline reply' }],
            },
          }),
        });
        assert.deepEqual(await replay.json(), { persisted: true });
        const { records } = await (
          await fetch(`${base}/api/requests?view=page&session=${sessionId}&limit=0`)
        ).json();
        assert.deepEqual(
          new Set(records.map((row: { id: string }) => row.id)),
          new Set([id, replayId]),
        );
        for (const recordId of [id, replayId]) {
          const record = await storage.get(recordId);
          assert.equal(record?.sessionId, sessionId);
          assert.equal(record.summary.piCapture, mode === 'persisted' ? undefined : mode);
        }
      }
      assert.deepEqual(prioritized, ['session-persisted', 'session-persisted']);
    });
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>((done) => upstream.close(() => done()));
  }
});

test('a scan-time replay logs the real record id, and read/cleanup failures report their own stage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-offline-scan-'));
  const pending = join(dir, 'pi-pending');
  const journal = new PiRequestJournal(pending, async () => false);
  const saved = {
    id: randomUUID(),
    sessionId: 'scan-saved',
    piCapture: 'standalone' as const,
    createdAt: '2026-11-15T00:00:00Z',
    request: { messages: [{ role: 'user', content: 'scan me' }] },
  };
  await journal.begin(saved);
  await journal.finish(saved.id, {
    role: 'assistant',
    stopReason: 'stop',
    model: 'actual',
    content: [{ type: 'text', text: 'scan reply' }],
    usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 },
  });
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  const events = async () => {
    try {
      return (await readFile(join(dir, 'recording.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    } catch {
      return [];
    }
  };
  try {
    await storage.waitUntilReady();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const savedEvents = async () =>
      (await events()).filter((event) => event.event === 'replay_saved');
    for (let n = 0; n < 300 && (await savedEvents()).length === 0; n++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const [event] = await savedEvents();
    assert.ok(event, 'the periodic scan must report its own save');
    assert.equal(event.source, 'replay');
    assert.equal(event.level, 'info');
    assert.equal(event.reason, 'complete');
    assert.equal(event.piRequestId, saved.id);
    assert.equal(typeof event.recordId, 'string');
    // A recovered Pi request keeps the Pi ID as its record ID; verify the row really exists.
    assert.equal(event.recordId, saved.id, 'the reported record must be the one written');
    const record = await storage.get(String(event.recordId));
    assert.ok(record, 'the reported record must exist');
    assert.equal(record.status, 'complete');
    assert.equal(record.summary.piRequestId, saved.id);
    const detail = await fetch(
      `http://127.0.0.1:${(server.address() as { port: number }).port}/api/requests/${event.recordId}`,
    );
    assert.equal(detail.status, 200);
    const savedDetail = await detail.json();
    assert.equal(savedDetail.state, 'complete');
    assert.equal(savedDetail.piCapture, 'standalone');
    assert.deepEqual(await readdir(pending), [], 'confirmed archives are removed');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('cleanup failure after a durable save reports journal_cleanup_failed once and keeps the record', {
  skip: process.platform === 'win32',
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-offline-cleanup-'));
  const pending = join(dir, 'pi-pending');
  const journal = new PiRequestJournal(pending, async () => false);
  const saved = {
    id: randomUUID(),
    sessionId: 'cleanup-saved',
    createdAt: '2026-11-15T00:00:00Z',
    request: { messages: [{ role: 'user', content: 'cleanup me' }] },
  };
  await journal.begin(saved);
  await journal.finish(saved.id, {
    role: 'assistant',
    stopReason: 'stop',
    model: 'actual',
    content: [{ type: 'text', text: 'cleanup reply' }],
  });
  // Removing write permission from the directory keeps files readable but fails their deletion,
  // which is exactly a cleanup-only failure after the durable ACK.
  await chmod(pending, 0o500);
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  const readEvents = async () => {
    try {
      return (await readFile(join(dir, 'recording.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    } catch {
      return [];
    }
  };
  const matching = async () =>
    (await readEvents()).filter(
      (event) => event.piRequestId === saved.id && event.event === 'replay_pass_failed',
    );
  try {
    await storage.waitUntilReady();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    for (let n = 0; n < 300 && (await matching()).length === 0; n++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const failures = await matching();
    assert.equal(failures.length, 1);
    assert.equal(failures[0]?.reason, 'journal_cleanup_failed');
    assert.equal(failures[0]?.stage, 'cleanup');
    assert.equal(failures[0]?.source, 'replay');
    const saves = (await readEvents()).filter((event) => event.event === 'replay_saved');
    assert.equal(saves.length, 1, 'the durable save is reported once');
    const record = await storage.get(saved.id);
    assert.ok(record);
    assert.equal(record.status, 'complete');
    assert.deepEqual((await readdir(pending)).sort(), [
      `${saved.id}.request.json`,
      `${saved.id}.response.json`,
    ]);
    // Repair the file system: the next pass finishes the cleanup without a second save event.
    await chmod(pending, 0o700);
    for (let n = 0; n < 900 && (await readdir(pending)).length > 0; n++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(await readdir(pending), []);
    assert.equal(
      (await readEvents()).filter((event) => event.event === 'replay_saved').length,
      1,
      'cleanup never re-reports a save',
    );
    assert.equal((await storage.list()).length, 1);
  } finally {
    await chmod(pending, 0o700).catch(() => {});
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an unreadable archive reports journal_read_failed without a storage failure or a save', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-offline-read-'));
  const pending = join(dir, 'pi-pending');
  const journal = new PiRequestJournal(pending, async () => false);
  const broken = {
    id: randomUUID(),
    sessionId: 'read-broken',
    createdAt: '2026-11-15T00:00:00Z',
    request: { messages: [{ role: 'user', content: 'broken me' }] },
  };
  await journal.begin(broken);
  await writeFile(join(pending, `${broken.id}.response.json`), '{"role":');
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  const readEvents = async () => {
    try {
      return (await readFile(join(dir, 'recording.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    } catch {
      return [];
    }
  };
  try {
    await storage.waitUntilReady();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    for (
      let n = 0;
      n < 300 && !(await readEvents()).some((e) => e.event === 'replay_pass_failed');
      n++
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    const events = await readEvents();
    const failures = events.filter(
      (event) => event.event === 'replay_pass_failed' && event.piRequestId === broken.id,
    );
    assert.equal(failures.length, 1);
    assert.equal(failures[0]?.reason, 'journal_read_failed');
    assert.equal(failures[0]?.stage, 'read');
    assert.equal(
      events.some((event) => event.reason === 'storage_failed'),
      false,
      'a malformed archive is not a storage failure',
    );
    assert.equal(
      events.some((event) => event.event === 'replay_saved'),
      false,
    );
    assert.equal(await storage.get(broken.id), undefined);
    assert.deepEqual((await readdir(pending)).sort(), [
      `${broken.id}.request.json`,
      `${broken.id}.response.json`,
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a real serve reports a confirmed archive from its periodic scan and cleans it once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-offline-serve-'));
  const dataDir = join(dir, 'data');
  const pending = join(dataDir, 'pi-pending');
  // Pre-place one complete archive before the service ever starts.
  const journal = new PiRequestJournal(pending, async () => false);
  const saved = {
    id: randomUUID(),
    sessionId: 'serve-saved',
    createdAt: '2026-11-15T00:00:00Z',
    request: { messages: [{ role: 'user', content: 'replay on serve' }] },
  };
  await journal.begin(saved);
  await journal.finish(saved.id, {
    role: 'assistant',
    stopReason: 'stop',
    model: 'real',
    content: [{ type: 'text', text: 'serve reply' }],
    usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0 },
  });
  // The service binds its own dynamic port and reports it, so no other fixture can take the port
  // between a probe and this bind. An inherited LOOM_URL would override LOOM_PORT, so drop it.
  const env: NodeJS.ProcessEnv = { ...process.env, LOOM_PORT: '0', LOOM_DATA_DIR: dataDir };
  delete env.LOOM_URL;
  const child = spawn(process.execPath, [CLI, 'serve'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (data) => {
    output += data;
  });
  child.stderr.on('data', (data) => {
    output += data;
  });
  const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
  const events = async () => {
    const text = await readFile(join(dataDir, 'recording.jsonl'), 'utf8').catch(() => '');
    return text
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  };
  let base: string | undefined;
  try {
    let status: { service?: string; dataDir?: string; pid?: number } | undefined;
    for (let n = 0; n < 500 && !status; n++) {
      base ??= /Context Loom: (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
      if (base) {
        status = await fetch(`${base}/api/status`)
          .then((response) => (response.ok ? response.json() : undefined))
          .catch(() => undefined);
      }
      if (!status) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(status?.service, 'context-loom', `serve did not start: ${output}`);
    // A port reused by another fixture would answer on another identity: check this instance.
    assert.equal(status?.dataDir, dataDir);
    assert.equal(status?.pid, child.pid);
    assert.ok(base);
    const origin = base;
    // The periodic scan, not an explicit request, must save and report the archive.
    let saves: Record<string, unknown>[] = [];
    for (let n = 0; n < 700; n++) {
      saves = (await events()).filter((event) => event.event === 'replay_saved');
      if (saves.length) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(saves.length, 1, `expected one save event: ${output}`);
    const [event] = saves;
    assert.equal(event?.source, 'replay');
    assert.equal(event?.reason, 'complete');
    assert.equal(event?.piRequestId, saved.id);
    assert.equal(event?.recordId, saved.id, 'the reported record is the stored row');
    const detail = await fetch(`${origin}/api/requests/${event?.recordId}`);
    assert.equal(detail.status, 200);
    assert.equal(((await detail.json()) as { state?: string }).state, 'complete');
    for (let n = 0; n < 200 && (await readdir(pending)).length > 0; n++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(await readdir(pending), []);
    // A graceful stop keeps the recording within one save for the same archive.
    assert.ok(child.pid);
    const servicePid: number = child.pid;
    await stopService({ baseUrl: base, dataDir, expectedPid: servicePid });
    assert.equal(await exited, 0, output);
    assert.equal((await events()).filter((entry) => entry.event === 'replay_saved').length, 1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await exited.catch(() => undefined);
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('a replay pass with only a storage failure reports it once under replay', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-offline-storage-failure-'));
  const pending = join(dir, 'pi-pending');
  const journal = new PiRequestJournal(pending, async () => false);
  const id = randomUUID();
  await journal.begin({
    id,
    sessionId: 'storage-failure',
    createdAt: new Date().toISOString(),
    request: { messages: [{ role: 'user', content: 'retry later' }] },
  });
  await journal.finish(id, { role: 'assistant', stopReason: 'stop', content: 'reply' });
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const original = storage.replayPiRequestOutcome.bind(storage);
  let attempted!: () => void;
  const writeAttempt = new Promise<void>((resolve) => {
    attempted = resolve;
  });
  t.mock.method(storage, 'replayPiRequestOutcome', (record: Parameters<typeof original>[0]) => {
    if (record.request === undefined) return original(record);
    attempted();
    throw new Error('injected storage failure');
  });
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await storage.waitUntilReady();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    await Promise.race([
      writeAttempt,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('no replay write attempted')), 4000);
      }),
    ]);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await server.shutdown();
    const events = (await readFile(join(dir, 'recording.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(
      events.map(({ event, source, stage, reason, piRequestId }) => [
        event,
        source,
        stage,
        reason,
        piRequestId,
      ]),
      [['write_failed', 'replay', 'replay', 'storage_failed', id]],
    );
    assert.equal((await readdir(pending)).length, 2);
  } finally {
    clearTimeout(timer);
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('one round attributes a storage failure and a read failure to their own archive', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-offline-round-'));
  const pending = join(dir, 'pi-pending');
  const journal = new PiRequestJournal(pending, async () => false);
  const failing = {
    id: randomUUID(),
    sessionId: 'round-storage',
    createdAt: '2026-11-15T00:00:00Z',
    request: { messages: [{ role: 'user', content: 'fails to store' }] },
  };
  const broken = { ...failing, id: randomUUID(), sessionId: 'round-read' };
  await journal.begin(failing);
  await journal.finish(failing.id, {
    role: 'assistant',
    stopReason: 'stop',
    model: 'real',
    content: [{ type: 'text', text: 'stored later' }],
  });
  await journal.begin(broken);
  await writeFile(join(pending, `${broken.id}.response.json`), '{"role":');
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const original = AsyncStorage.prototype.replayPiRequestOutcome;
  let blockStorage = true;
  // Only the full archive write fails, exactly where a real storage error would surface.
  t.mock.method(
    AsyncStorage.prototype,
    'replayPiRequestOutcome',
    function (this: AsyncStorage, record: Parameters<typeof original>[0]) {
      if (blockStorage && record.id === failing.id) throw new Error('injected storage failure');
      return original.call(this, record);
    },
  );
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  const events = async () => {
    const text = await readFile(join(dir, 'recording.jsonl'), 'utf8').catch(() => '');
    return text
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  };
  try {
    await storage.waitUntilReady();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const failures = async (name: string) =>
      (await events()).filter((event) => event.event === name);
    for (let n = 0; n < 400 && (await failures('replay_pass_failed')).length === 0; n++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const all = await events();
    const stored = all.filter((event) => event.event === 'write_failed');
    assert.equal(stored.length, 1, JSON.stringify(all));
    assert.equal(stored[0]?.reason, 'storage_failed');
    assert.equal(stored[0]?.stage, 'replay');
    assert.equal(stored[0]?.piRequestId, failing.id);
    const read = all.filter((event) => event.event === 'replay_pass_failed');
    assert.equal(read.length, 1, JSON.stringify(read));
    assert.equal(read[0]?.reason, 'journal_read_failed');
    assert.equal(read[0]?.stage, 'read');
    assert.equal(read[0]?.piRequestId, broken.id);
    assert.equal(
      all.some((event) => event.event === 'replay_saved'),
      false,
    );
    // Both archives are intact: one awaits a retry, the other needs its file repaired.
    assert.deepEqual(
      (await readdir(pending)).sort(),
      [
        `${broken.id}.request.json`,
        `${broken.id}.response.json`,
        `${failing.id}.request.json`,
        `${failing.id}.response.json`,
      ].sort(),
    );
    // Repair both fixtures; the next scan stores the archive and reports it once.
    blockStorage = false;
    await rm(join(pending, `${broken.id}.response.json`), { force: true });
    for (let n = 0; n < 900; n++) {
      const saved = (await events()).filter(
        (event) => event.event === 'replay_saved' && event.piRequestId === failing.id,
      );
      if (saved.length) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const saved = (await events()).filter((event) => event.event === 'replay_saved');
    assert.equal(saved.length, 1, JSON.stringify(saved));
    const record = await storage.get(failing.id);
    assert.equal(record?.status, 'complete');
    assert.equal(
      await storage.get(broken.id),
      undefined,
      'a request without a reply stays interrupted only after a readable save',
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
