import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { createLoomServer } from '../src/server.ts';

test('Pi uploads share a byte budget and release it when the request ends', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-upload-budget-'));
  const server = createLoomServer({ dataDir: dir, piRoots: [], piUploadMaxBytes: 128 });
  try {
    await server.ready();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const hold = request(`${base}/api/pi/current/publish`, {
      method: 'POST',
      headers: { 'content-length': 102 },
    });
    const arrived = once(server, 'request');
    const ended = once(hold, 'response');
    hold.flushHeaders();
    await arrived;
    const probe = { id: '41f737ff-2cf2-4acd-9ffe-dbad1dff052a', sessionId: 'session' };
    const replay = () =>
      fetch(`${base}/api/pi/replay`, {
        method: 'POST',
        body: JSON.stringify(probe),
      });
    try {
      const refused = await replay();
      assert.equal(refused.status, 503);
      assert.equal(refused.headers.get('retry-after'), '1');
      const streaming = request(`${base}/api/pi/replay`, { method: 'POST' });
      const result = once(streaming, 'response');
      streaming.write(JSON.stringify(probe));
      streaming.end();
      const [response] = await result;
      assert.equal(response.statusCode, 503);
      response.resume();
    } finally {
      hold.end(`{}${' '.repeat(100)}`);
      const [response] = await ended;
      response.resume();
    }
    assert.deepEqual(await (await replay()).json(), { persisted: false });
    const poll = await fetch(`${base}/api/pi/current/poll`, {
      method: 'POST',
      body: JSON.stringify({ ignored: 'a'.repeat(65_536) }),
    });
    assert.equal(poll.status, 413);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('stalled or disconnected Pi uploads release the shared body budget', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-upload-stalled-'));
  const server = createLoomServer({
    dataDir: dir,
    piRoots: [],
    piUploadMaxBytes: 128,
    requestBodyTimeoutMs: 250,
  });
  try {
    await server.ready();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}/api/pi/replay`;
    for (const disconnect of [false, true]) {
      const arrived = once(server, 'request');
      const hold = request(url, { method: 'POST', headers: { 'content-length': 128 } });
      hold.on('error', () => {});
      const result = disconnect ? undefined : once(hold, 'response');
      hold.flushHeaders();
      const [incoming] = await arrived;
      const closed = new Promise<void>((resolve) => incoming.once('close', resolve));
      if (disconnect) hold.destroy();
      else {
        assert(result);
        const [response] = await result;
        assert.equal(response.statusCode, 408);
        response.resume();
      }
      await closed;
      const resumed = await fetch(url, {
        method: 'POST',
        body: JSON.stringify({ id: '41f737ff-2cf2-4acd-9ffe-dbad1dff052a', sessionId: 'session' }),
      });
      assert.deepEqual(await resumed.json(), { persisted: false });
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('live Pi current HTTP exchange uses runtime demand and leaves request history untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-current-api-'));
  const roots = join(dir, 'sessions');
  await mkdir(roots);
  const names = ['PI_CODING_AGENT_DIR', 'LOOM_PI_SESSION_DIRS', 'HOME'] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.LOOM_PI_SESSION_DIRS = roots;
  process.env.HOME = dir;
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const server = createLoomServer({ dataDir: dir, storage });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const post = (route: string, body: unknown) =>
      fetch(`${base}/api/pi/current/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    assert.equal((await fetch(`${base}/api/pi/current`)).status, 400);
    const hello = {
      sessionId: 'session',
      instanceId: 'instance',
      revision: 1,
      branchId: 'leaf',
      supported: true,
    };
    assert.deepEqual(await (await post('poll', hello)).json(), { wanted: false });
    assert.equal(
      ((await (await fetch(`${base}/api/pi/current?session=session`)).json()) as { state: string })
        .state,
      'waiting',
    );
    assert.equal(
      (
        (await (await fetch(`${base}/api/pi/current?session=session&instance=`)).json()) as {
          state: string;
        }
      ).state,
      'waiting',
    );
    const demand = (await (await post('poll', hello)).json()) as {
      wanted: boolean;
      requestId: string;
    };
    assert.equal(demand.wanted, true);
    assert.ok(demand.requestId);
    const image =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const snapshot = {
      capturedAt: new Date().toISOString(),
      branchId: 'leaf',
      systemPrompt: 'system\0🙂',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'runtime only\0🙂' },
            { type: 'image', data: image, mimeType: 'image/png' },
          ],
        },
        {
          role: 'custom',
          customType: 'pi-goal-live-context',
          content: 'Goal context',
          display: false,
        },
      ],
      tools: [{ name: 'read', parameters: { type: 'object' } }],
      model: { provider: 'native', id: 'model', api: 'openai-completions' },
      thinkingLevel: 'high',
    };
    assert.equal(
      (await post('publish', { ...hello, requestId: demand.requestId, snapshot })).status,
      200,
    );
    const view = (await (await fetch(`${base}/api/pi/current?session=session`)).json()) as {
      state: string;
      snapshot: unknown;
      snapshotId: string;
    };
    assert.equal(view.state, 'ready');
    const emptyInstance = (await (
      await fetch(`${base}/api/pi/current?session=session&instance=`)
    ).json()) as { state: string; snapshotId: string };
    assert.equal(emptyInstance.state, 'ready');
    assert.equal(emptyInstance.snapshotId, view.snapshotId);
    assert.deepEqual(view.snapshot, {
      ...snapshot,
      contextFormat: 'request',
      messages: [
        { role: 'system', content: snapshot.systemPrompt },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'runtime only\0🙂' },
            {
              type: 'image_url',
              image_url: { url: `data:image/png;base64,${image}` },
            },
          ],
        },
        { role: 'user', content: 'Goal context' },
      ],
      messageOrigins: { 2: { role: 'custom', customType: 'pi-goal-live-context' } },
      tools: snapshot.tools.map((tool) => ({ type: 'function', function: tool })),
    });
    const unchanged = (await (
      await fetch(`${base}/api/pi/current?session=session&since=${view.snapshotId}`)
    ).json()) as Record<string, unknown>;
    assert.equal(unchanged.unchanged, true);
    assert.equal(unchanged.snapshot, undefined);
    const compact = (await (
      await fetch(`${base}/api/pi/current?session=session&compact=1`)
    ).json()) as {
      snapshot: { omitted: { images: number; bytes: number }; messages: Record<string, unknown>[] };
      tokens: { imageUnits: Record<string, number> };
    };
    assert.deepEqual(compact.snapshot.omitted, {
      images: 1,
      bytes: Buffer.byteLength(image, 'base64'),
    });
    const compactContent = compact.snapshot.messages[1]?.content;
    assert.ok(Array.isArray(compactContent));
    assert.deepEqual(object(compactContent[1]).image_url, { url: '' });
    assert.equal(object(object(compactContent[1]).loom).ref, 'messages[1].content[1]');
    assert((compact.tokens.imageUnits['messages[1].content[1]'] ?? 0) > 0);
    const contentUrl = `${base}/api/pi/current/content?session=session&snapshot=${view.snapshotId}&path=messages[1].content[1]`;
    const content = (await (await fetch(contentUrl)).json()) as {
      value: { image_url: { url: string } };
    };
    assert.equal(content.value.image_url.url, `data:image/png;base64,${image}`);
    const editUrl = `${base}/api/sessions/session/context-edit`;
    const baseline = (await (await fetch(editUrl)).json()) as {
      preview: { baselineSource: string };
    };
    assert.equal(baseline.preview.baselineSource, 'pi-current');
    // Refresh demand before polling revision changes so slow CI runners never expire the 5s window.
    await fetch(`${base}/api/pi/current?session=session&since=${view.snapshotId}`);
    assert.deepEqual(await (await post('poll', hello)).json(), { wanted: false });
    const changed = { ...hello, revision: 2, branchId: 'compacted-leaf' };
    assert.equal(
      ((await (await post('poll', changed)).json()) as { wanted: boolean }).wanted,
      true,
    );
    const staleBaseline = (await (await fetch(editUrl)).json()) as {
      preview: { baselineSource: string };
    };
    assert.notEqual(staleBaseline.preview.baselineSource, 'pi-current');
    const historical = (await (await fetch(contentUrl)).json()) as {
      value: { image_url: { url: string } };
    };
    assert.equal(historical.value.image_url.url, `data:image/png;base64,${image}`);
    assert.equal(
      (await post('publish', { ...hello, requestId: demand.requestId, snapshot })).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${base}/api/pi/current/poll`, {
          method: 'POST',
          headers: { origin: 'https://untrusted.example', 'content-type': 'application/json' },
          body: JSON.stringify(hello),
        })
      ).status,
      403,
    );
    assert.deepEqual(await storage.list(), []);
    assert.deepEqual(await storage.listPiPayloads(), []);
    assert.deepEqual(await storage.listPiSourceRefs(), []);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    await rm(dir, { recursive: true, force: true });
  }
});

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}
