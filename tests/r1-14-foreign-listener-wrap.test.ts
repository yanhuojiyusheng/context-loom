import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { findService, findServiceForOffline } from '../src/service.ts';
import { runWrapCommand } from '../src/wrap.ts';

async function withForeignListener(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('not loom');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run(baseUrl);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('R1-14: --no-start runs the child directly when the port is occupied by a foreign HTTP service', async () => {
  await withForeignListener(async (baseUrl) => {
    let spawned = false;
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '',
      OPENAI_BASE_URL: 'https://keep.me/v1',
    };
    const exitCode = await runWrapCommand(
      ['--agent', 'codex', '--no-start', '--', 'codex', '--version'],
      { baseUrl, dataDir: '/tmp/unused', cliPath: '' },
      {
        baseEnv,
        spawnProcess: async (_cmd, _args, env) => {
          spawned = true;
          capturedEnv = env;
          return 0;
        },
      },
    );
    assert.equal(exitCode, 0);
    assert.equal(spawned, true);
    assert.equal(capturedEnv?.OPENAI_BASE_URL, 'https://keep.me/v1');
    assert.equal(capturedEnv?.LOOM_WRAPPED_AGENT, undefined);
  });
});

test('R1-14: offline lookup treats a foreign HTTP listener as no running Loom', async () => {
  await withForeignListener(async (baseUrl) => {
    await assert.rejects(
      () => findService(baseUrl),
      (error: unknown) => (error as { code?: string }).code === 'LOOM_PORT_OCCUPIED',
    );
    assert.equal(await findServiceForOffline(baseUrl), null);
  });
});
