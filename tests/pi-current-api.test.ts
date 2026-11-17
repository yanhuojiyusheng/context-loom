import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { createLoomServer } from '../src/server.ts';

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
    const demand = (await (await post('poll', hello)).json()) as {
      wanted: boolean;
      requestId: string;
    };
    assert.equal(demand.wanted, true);
    assert.ok(demand.requestId);
    const snapshot = {
      capturedAt: new Date().toISOString(),
      branchId: 'leaf',
      systemPrompt: 'system\0🙂',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'runtime only\0🙂' }] },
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
    assert.deepEqual(view.snapshot, {
      ...snapshot,
      contextFormat: 'request',
      messages: [
        { role: 'system', content: snapshot.systemPrompt },
        snapshot.messages[0],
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
    assert.deepEqual(await (await post('poll', hello)).json(), { wanted: false });
    const changed = { ...hello, revision: 2, branchId: 'compacted-leaf' };
    assert.equal(
      ((await (await post('poll', changed)).json()) as { wanted: boolean }).wanted,
      true,
    );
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
