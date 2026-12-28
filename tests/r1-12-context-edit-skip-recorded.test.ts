import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { createLoomServer } from '../src/server.ts';

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if ('shutdown' in server && typeof server.shutdown === 'function') await server.shutdown();
}

async function waitRecord(base: string, recordId: string) {
  for (let i = 0; i < 200; i++) {
    const res = await fetch(`${base}/api/requests/${recordId}`);
    if (res.status === 200) {
      const data = (await res.json()) as {
        complete?: boolean;
        contextEdit?: { skippedReason?: string; error?: string };
      };
      if (data.complete === true) return data;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for record ${recordId}`);
}

test('proxy records a skipped context edit when the lookup times out', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-r1-12-skip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  await storage.waitUntilReady();
  storage.getActiveContextEditForProxy = () => new Promise(() => {});

  const upstream = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end('{"choices":[{"message":{"role":"assistant","content":"ok"}}]}');
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir, storage });
  const base = await listen(loom);
  try {
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-loom-session': 'skip-timeout-session' },
        body: JSON.stringify({
          model: 'test-model',
          stream: false,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      },
    );
    assert.equal(response.status, 200);
    const recordId = response.headers.get('x-loom-record-id');
    assert(recordId);
    await response.text();

    const detail = await waitRecord(base, recordId);
    assert.match(detail.contextEdit?.skippedReason ?? '', /timed out/i);
  } finally {
    await close(loom);
    await close(upstream);
  }
});

test('proxy records a skipped context edit when the lookup throws', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-r1-12-error-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  await storage.waitUntilReady();
  storage.getActiveContextEditForProxy = async () => {
    throw new Error('read pool unavailable');
  };

  const upstream = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end('{"choices":[{"message":{"role":"assistant","content":"ok"}}]}');
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir, storage });
  const base = await listen(loom);
  try {
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-loom-session': 'skip-error-session' },
        body: JSON.stringify({
          model: 'test-model',
          stream: false,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      },
    );
    assert.equal(response.status, 200);
    const recordId = response.headers.get('x-loom-record-id');
    assert(recordId);
    await response.text();

    const detail = await waitRecord(base, recordId);
    assert.match(detail.contextEdit?.error ?? '', /read pool unavailable/);
  } finally {
    await close(loom);
    await close(upstream);
  }
});
