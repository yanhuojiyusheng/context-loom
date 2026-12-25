import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import { configuredDataDir, ensureService, serviceOptions } from '../src/service.ts';

test('rejects non-local or ambiguous service URLs before probing', async () => {
  const saved = process.env.LOOM_URL;
  try {
    for (const value of [
      'https://127.0.0.1:18900',
      'http://example.com:18900',
      'http://127.0.0.1:18900/path',
      'http://user:pass@127.0.0.1:18900',
      'http://127.0.0.1:18900?x=1',
    ]) {
      process.env.LOOM_URL = value;
      assert.throws(() => serviceOptions(), /local HTTP/);
    }
    process.env.LOOM_URL = 'http://127.0.0.1:80';
    assert.equal(serviceOptions().baseUrl, 'http://127.0.0.1');
  } finally {
    if (saved === undefined) delete process.env.LOOM_URL;
    else process.env.LOOM_URL = saved;
  }
  await assert.rejects(
    ensureService({ baseUrl: 'https://example.com', cliPath: 'missing' }),
    /local HTTP/,
  );
});

test('empty LOOM_DATA_DIR and LOOM_PORT values fall back to defaults', () => {
  const saved = {
    url: process.env.LOOM_URL,
    port: process.env.LOOM_PORT,
    dataDir: process.env.LOOM_DATA_DIR,
  };
  try {
    process.env.LOOM_URL = '';
    process.env.LOOM_PORT = '';
    process.env.LOOM_DATA_DIR = '';
    const options = serviceOptions();
    assert.equal(options.baseUrl, 'http://127.0.0.1:18900');
    assert.equal(options.dataDir, resolve(join(homedir(), '.context-loom')));
    assert.equal(configuredDataDir(), options.dataDir);

    process.env.LOOM_PORT = '  ';
    process.env.LOOM_DATA_DIR = '  ';
    assert.equal(serviceOptions().baseUrl, 'http://127.0.0.1:18900');
    assert.equal(configuredDataDir(), options.dataDir);
  } finally {
    if (saved.url === undefined) delete process.env.LOOM_URL;
    else process.env.LOOM_URL = saved.url;
    if (saved.port === undefined) delete process.env.LOOM_PORT;
    else process.env.LOOM_PORT = saved.port;
    if (saved.dataDir === undefined) delete process.env.LOOM_DATA_DIR;
    else process.env.LOOM_DATA_DIR = saved.dataDir;
  }
});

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
