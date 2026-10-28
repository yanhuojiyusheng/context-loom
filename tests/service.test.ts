import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

test('reuses a compatible service and rejects an unrelated listener', async () => {
  const modulePath = '../src/service.ts';
  const { ensureService } = await import(modulePath);
  let compatible = true;
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify(
        compatible
          ? { service: 'context-loom', protocolVersion: 1, pid: process.pid, dataDir: 'test' }
          : { service: 'some-other-service' },
      ),
    );
  });
  const baseUrl = await listen(server);
  try {
    const options = { baseUrl, cliPath: 'must-not-be-launched.js' };
    assert.equal((await ensureService(options)).pid, process.pid);
    compatible = false;
    await assert.rejects(ensureService(options), /occupied|incompatible/i);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
