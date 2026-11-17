import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { createLoomServer } from '../src/server.ts';

async function fixture(
  run: (storage: AsyncStorage, base: string, endpoint: string) => Promise<void>,
  interruptFirst = false,
) {
  const dir = await mkdtemp(join(tmpdir(), 'loom-wire-attempts-'));
  let calls = 0;
  const upstream = createServer(async (req, res) => {
    for await (const _part of req) {
    }
    calls++;
    if (calls === 1 && interruptFirst) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"id":"partial-reply","choices":[{"delta":{"content":"partial"}}]}\n\n');
    } else if (calls === 1) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'retry-this-attempt' } }));
    } else {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-loom-record-id': 'upstream-must-not-replace-local-record',
      });
      res.end(
        JSON.stringify({
          id: 'final-reply',
          model: 'actual',
          choices: [
            { message: { role: 'assistant', content: 'final answer' }, finish_reason: 'stop' },
          ],
        }),
      );
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = upstream.address();
  assert(port && typeof port !== 'string');
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  try {
    await storage.waitUntilReady();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    await run(
      storage,
      base,
      `${base}/proxy/${encodeURIComponent(`http://127.0.0.1:${port.port}`)}/chat/completions`,
    );
    assert.equal(calls, 2, 'replay must not resend any request to the upstream');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await server.shutdown();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}

async function records(storage: AsyncStorage, count: number, expectedId?: string) {
  let rows = await storage.list();
  for (
    let n = 0;
    n < 200 &&
    (rows.length < count ||
      rows.some((row) => row.status === 'in_progress') ||
      (expectedId !== undefined && !rows.some((row) => row.id === expectedId)));
    n++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    rows = await storage.list();
  }
  if (expectedId !== undefined)
    assert.ok(
      rows.some((row) => row.id === expectedId),
      'the expected capture must be persisted',
    );
  return rows;
}

for (const archivedFirst of [false, true])
  test(`retries with one Pi ID keep both upstream attempts${archivedFirst ? ' when offline replay wins the race' : ''}`, async () => {
    await fixture(async (storage, base, endpoint) => {
      const id = randomUUID();
      const request = {
        model: 'route',
        messages: [{ role: 'user', content: 'keep both attempts' }],
      };
      const archive = {
        id,
        sessionId: 'retry-session',
        createdAt: new Date().toISOString(),
        request,
        assistant: {
          role: 'assistant',
          responseId: 'final-reply',
          model: 'actual',
          stopReason: 'stop',
          content: [{ type: 'text', text: 'final answer' }],
        },
      };
      const replay = (input: unknown) =>
        fetch(`${base}/api/pi/replay`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        }).then((res) => res.json());
      if (archivedFirst) assert.deepEqual(await replay(archive), { persisted: true });
      for (const status of [503, 200]) {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-loom-session': archive.sessionId,
            'x-loom-request-id': id,
          },
          body: JSON.stringify(request),
        });
        assert.equal(response.status, status);
        await response.text();
      }
      const rows = await records(storage, 2);
      assert.equal(rows.length, 2, 'each actual upstream request needs its own record');
      assert.equal(new Set(rows.map((row) => row.id)).size, 2);
      assert(rows.every((row) => row.id !== id && row.summary.piRequestId === id));
      const first = rows.find((row) => row.summary.status === 503);
      const second = rows.find((row) => row.summary.status === 200);
      assert.equal(first?.status, 'error');
      assert.equal(second?.status, 'complete');
      assert.match(JSON.stringify((await storage.get(first!.id))?.response), /retry-this-attempt/);
      assert.match(JSON.stringify((await storage.get(second!.id))?.response), /final answer/);
      if (!archivedFirst)
        assert.deepEqual(
          await replay({ id, sessionId: archive.sessionId, responseId: 'another-attempt' }),
          { persisted: false },
        );
      assert.deepEqual(
        await replay({ id, sessionId: archive.sessionId, responseId: 'final-reply' }),
        { persisted: true },
      );
      assert.deepEqual(await replay(archive), { persisted: true });
      assert.deepEqual(
        (await storage.list()).map((row) => row.id).sort(),
        rows.map((row) => row.id).sort(),
      );
      const state = await (await fetch(`${base}/api/status`)).json();
      assert.deepEqual(state.warnings, []);
    });
  });

test('an interrupted attempt cannot ACK a later reply and replay racing the retry preserves both captures', async () => {
  await fixture(async (storage, base, endpoint) => {
    const id = randomUUID();
    const request = {
      model: 'route',
      messages: [{ role: 'user', content: 'interrupt, then retry' }],
    };
    const headers = {
      'content-type': 'application/json',
      'x-loom-session': 'interrupted-session',
      'x-loom-request-id': id,
    };
    const first = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(request) });
    const reader = first.body!.getReader();
    await reader.read();
    await reader.cancel();
    const interrupted = await records(storage, 1);
    assert.equal(interrupted.length, 1);
    assert.notEqual(interrupted[0]?.status, 'complete');
    assert.match(JSON.stringify((await storage.get(interrupted[0]!.id))?.response), /partial/);
    assert.equal(first.headers.get('x-loom-record-id'), interrupted[0]?.id);
    const replay = (input: unknown) =>
      fetch(`${base}/api/pi/replay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      }).then((res) => res.json());
    assert.deepEqual(await replay({ id, sessionId: headers['x-loom-session'] }), {
      persisted: false,
    });
    assert.deepEqual(
      await replay({ id, sessionId: headers['x-loom-session'], responseId: 'partial-reply' }),
      { persisted: false },
      'a partial response ID is not evidence that a final archive has been saved',
    );
    const archive = {
      id,
      sessionId: headers['x-loom-session'],
      request,
      createdAt: new Date().toISOString(),
      assistant: {
        role: 'assistant',
        responseId: 'final-reply',
        stopReason: 'stop',
        model: 'actual',
        content: [{ type: 'text', text: 'final answer' }],
      },
    };
    assert.deepEqual(await replay(archive), { persisted: true });
    assert.equal((await storage.get(id))?.summary.source, 'pi-offline');
    const second = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(request),
    });
    await second.text();
    const captureId = second.headers.get('x-loom-record-id');
    assert.ok(captureId);
    const rows = await records(storage, 2, captureId);
    assert.equal(rows.length, 2);
    assert.equal(await storage.get(id), undefined, 'only the confirmed archive copy is merged');
    assert.equal(rows.find((row) => row.id === interrupted[0]?.id)?.status, interrupted[0]?.status);
    assert.equal(
      rows.find((row) => row.id === second.headers.get('x-loom-record-id'))?.status,
      'complete',
    );
    assert(rows.every((row) => row.summary.piRequestId === id));
    assert.deepEqual(await replay(archive), { persisted: true });
  }, true);
});
