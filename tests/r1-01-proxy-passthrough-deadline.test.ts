import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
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

test('GET /proxy/ passthrough is not interrupted by the local read deadline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-r1-01-'));
  const upstream = createServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"data":[{"id":"slow-model"}]}');
    }, 300);
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir, readTimeoutMs: 100 });
  await loom.ready();
  const base = await listen(loom);
  try {
    const response = await fetch(
      `${base}/proxy/@pi/${encodeURIComponent(`${upstreamUrl}/v1`)}/models`,
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { data: [{ id: 'slow-model' }] });
  } finally {
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});
