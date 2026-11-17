import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureService, findService } from '../src/service.ts';

test('a failed Loom startup reports its cause instead of an incompatible listener', async () => {
  const cause = 'Database schema version 10 requires an explicit offline migration to version 12';
  const server = createServer((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({ service: 'context-loom', protocolVersion: 1, failed: true, error: cause }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  try {
    await assert.rejects(findService(`http://127.0.0.1:${address.port}`), /offline migration/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a service that exits before answering includes fresh startup diagnostics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-start-failure-'));
  const cliPath = join(dir, 'fail.mjs');
  await writeFile(cliPath, 'throw new Error("Database schema needs offline migration");\n');
  await writeFile(join(dir, 'service.log'), 'old unrelated failure must not appear\n');
  // Release the reservation on the first probe: a bound listener must never trigger a launch.
  const server = createServer((_req, res) => {
    res.destroy();
    server.close();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  try {
    await assert.rejects(
      ensureService({ baseUrl: `http://127.0.0.1:${address.port}`, cliPath, dataDir: dir }),
      (error: Error) => {
        assert.match(error.message, /Database schema needs offline migration/);
        assert.ok(!error.message.includes('old unrelated failure'));
        assert.match(error.message, /service\.log/);
        return true;
      },
    );
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await rm(dir, { recursive: true, force: true });
  }
});
