import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { PiRequestJournal } from '../src/pi-request-journal.ts';
import { createLoomServer } from '../src/server.ts';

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
    const original = storage.replayPiRequest.bind(storage);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    storage.replayPiRequest = async (input) => {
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
    storage.replayPiRequest = async (record) => {
      const content = ((record.request?.messages ?? []) as { content: string }[])[0]?.content;
      assert.equal(content?.length, 64 * 1024 * 1024);
      accepted = true;
      return true;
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
      if (occurrences === 3 && warnings.some((value) => value.includes('累计 3 次'))) break;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.equal(occurrences, 3);
    assert.equal(warnings.length, 1, 'the same error must not fill the entire warning list');
    assert.match(warnings[0] ?? '', /累计 3 次/);
    assert.match(warnings[0] ?? '', /最近/);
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
  const upstream = createServer((_req, res) => {
    upstreamCalls++;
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
