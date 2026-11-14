import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { piCurrentMaxBytes } from '../src/pi-current-limits.ts';
import { createLoomServer } from '../src/server.ts';

type Fixture = { base: string; roots: string; storage: AsyncStorage };
async function fixture(run: (value: Fixture) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'loom-current-file-api-'));
  const roots = join(dir, 'sessions');
  await mkdir(roots);
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [roots] });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    await run({ base: `http://127.0.0.1:${address.port}`, roots, storage });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
}

test('HTTP current view reads offline Pi records without imported history, captures, or runtime heartbeats', async () => {
  await fixture(async ({ base, roots, storage }) => {
    const path = join(roots, 'offline.jsonl');
    await writeFile(
      path,
      `${[
        { type: 'session', version: 3, id: 'offline' },
        {
          type: 'message',
          id: 's',
          parentId: null,
          message: {
            role: 'system',
            content: 'system',
            sections: { rules: 'obsolete system rule' },
            toolsAdded: [{ name: 'read', parameters: { type: 'object' } }],
          },
        },
        {
          type: 'message',
          id: 's2',
          parentId: 's',
          message: {
            role: 'system',
            content: 'additional instructions',
            sections: { rules: 'effective system rule' },
          },
        },
        {
          type: 'message',
          id: 'u',
          parentId: 's2',
          message: { role: 'user', content: 'from file\0🙂' },
        },
      ]
        .map((value) => JSON.stringify(value))
        .join('\n')}\n`,
    );
    const response = await fetch(`${base}/api/pi/current?session=offline`);
    assert.equal(response.status, 200);
    const view = (await response.json()) as {
      state: string;
      snapshotId: string;
      snapshot: {
        source: string;
        sourcePath: string;
        contextFormat: string;
        messages: Record<string, unknown>[];
      };
      tokens: { estimated: number; units: Record<string, number>; backend: string | null };
    };
    assert.equal(view.state, 'ready');
    assert.equal(view.snapshot.source, 'session-file');
    assert.equal(view.snapshot.sourcePath, path);
    assert.equal(view.snapshot.messages.at(-1)?.content, 'from file\0🙂');
    assert.equal(view.snapshot.contextFormat, 'request');
    assert.equal(view.snapshot.messages.filter((message) => message.role === 'system').length, 1);
    assert.match(String(view.snapshot.messages[0]?.content), /effective system rule/);
    assert.doesNotMatch(String(view.snapshot.messages[0]?.content), /obsolete system rule/);
    assert.equal(view.snapshot.messages[1]?.role, 'user');
    assert(view.tokens.estimated > 0);
    assert(view.tokens.units['messages[1].content']);
    assert.equal(view.tokens.backend, null);
    const next = (await (
      await fetch(`${base}/api/pi/current?session=offline&since=${view.snapshotId}`)
    ).json()) as Record<string, unknown>;
    assert.equal(next.unchanged, true);
    assert.equal(next.snapshot, undefined);
    assert.deepEqual(await storage.list(), []);
    assert.deepEqual(await storage.listPiSourceRefs(), []);
    assert.deepEqual(await storage.listPiPayloads(), []);
    await writeFile(path, '{malformed}\n', { flag: 'a' });
    const broken = (await (
      await fetch(`${base}/api/pi/current?session=offline&refresh=1`)
    ).json()) as { state: string; error: string };
    assert.equal(broken.state, 'error');
    assert.match(broken.error, /记录损坏|invalid_json/);
    assert.deepEqual(await storage.list(), []);
  });
});

test('current-context HTTP upload accepts more than 32 MiB under the explicit 512 MiB cap', async () => {
  assert.equal(piCurrentMaxBytes, 512 * 1024 * 1024);
  await fixture(async ({ base, storage }) => {
    const post = (route: string, body: unknown) =>
      fetch(`${base}/api/pi/current/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const hello = {
      sessionId: 'large',
      instanceId: 'instance',
      revision: 1,
      branchId: 'leaf',
      supported: true,
    };
    await post('poll', hello);
    await fetch(`${base}/api/pi/current?session=large`);
    const demand = (await (await post('poll', hello)).json()) as { requestId: string };
    const snapshot = {
      capturedAt: new Date().toISOString(),
      branchId: 'leaf',
      systemPrompt: '',
      messages: [{ role: 'user', content: 'x'.repeat(33 * 1024 * 1024) }],
      tools: [],
      model: null,
      thinkingLevel: null,
    };
    assert.equal(
      (await post('publish', { ...hello, requestId: demand.requestId, snapshot })).status,
      200,
    );
    assert.deepEqual(await storage.list(), []);
    assert.deepEqual(await storage.listPiPayloads(), []);
  });
});
