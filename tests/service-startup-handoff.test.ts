import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { localTransport } from '../src/local-fetch.ts';
import { ensureService, stopService } from '../src/service.ts';

async function reserveNonEphemeralPort(): Promise<ReturnType<typeof createServer>> {
  // Pick a free port below OS ephemeral ranges (Linux 32768+, Windows/macOS 49152+)
  // so sibling parallel test workers calling listen(0) cannot steal it after close().
  for (let attempt = 0; attempt < 24; attempt++) {
    const candidate = 20000 + Math.floor(Math.random() * 10000);
    const server = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(candidate, '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolve();
        });
      });
      return server;
    } catch {
      server.close();
    }
  }
  const fallback = createServer();
  await new Promise<void>((resolve) => fallback.listen(0, '127.0.0.1', resolve));
  return fallback;
}

async function fixture(
  run: (options: {
    baseUrl: string;
    dataDir: string;
    cliPath: string;
    launches: string;
    holder: ChildProcess;
  }) => Promise<void>,
) {
  const dataDir = await mkdtemp(join(tmpdir(), 'loom-start-handoff-'));
  const reservation = await reserveNonEphemeralPort();
  const address = reservation.address();
  assert(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const cliPath = join(dataDir, 'serve.mjs');
  const launches = join(dataDir, 'launches');
  const launchedPid = join(dataDir, 'launched-pid');
  await writeFile(
    cliPath,
    `
import { appendFileSync, writeFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(launches)}, 'launch\\n');
writeFileSync(${JSON.stringify(launchedPid)}, String(process.pid));
await import(${JSON.stringify(new URL('../src/server-main.ts', import.meta.url).href)});
`,
  );
  // A separate process owns the real lock after its HTTP listener has closed.
  const holder = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
import { lockDataDirectory } from ${JSON.stringify(new URL('../src/data-directory-lock.ts', import.meta.url).href)};
const release = lockDataDirectory(${JSON.stringify(dataDir)});
process.on('message', () => { release(); process.disconnect(); });
process.send('locked');
`,
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  const exited = once(holder, 'exit');
  try {
    await Promise.race([
      once(holder, 'message'),
      exited.then(() => {
        throw new Error('lock holder exited before acquiring the lock');
      }),
    ]);
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    await run({ baseUrl, dataDir, cliPath, launches, holder });
  } finally {
    if (holder.connected) holder.send('release');
    await exited;
    if (reservation.listening)
      await new Promise<void>((resolve) => reservation.close(() => resolve()));
    try {
      // Only the process this fixture launched may be stopped; a replacement is refused.
      const expectedPid = Number(await readFile(launchedPid, 'utf8').catch(() => NaN));
      if (Number.isSafeInteger(expectedPid))
        await stopService({ baseUrl, dataDir, expectedPid }).catch(() => undefined);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }
}

test('a start waits for a draining service to release the data directory', async (t) => {
  await fixture(async (options) => {
    const fetch = localTransport.fetch;
    let probes = 0;
    const mock = t.mock.method(
      localTransport,
      'fetch',
      async (...args: Parameters<typeof fetch>) => {
        if (String(args[0]) === `${options.baseUrl}/api/status` && ++probes === 3) {
          // Initial discovery, then two loop probes. The lock must prevent the first launch.
          await assert.rejects(readFile(options.launches), { code: 'ENOENT' });
          const exited = once(options.holder, 'exit');
          options.holder.send('release');
          await exited;
        }
        return fetch(...args);
      },
    );
    try {
      const info = await ensureService(options);
      assert(probes >= 3);
      assert.equal(info.dataDir, options.dataDir);
      assert.equal(await readFile(options.launches, 'utf8'), 'launch\n');
    } finally {
      mock.mock.restore();
    }
  });
});

test('an occupied directory times out without launching a process or removing the lock', async () => {
  await fixture(async (options) => {
    await assert.rejects(ensureService(options), /Data directory is still in use/);
    await assert.rejects(readFile(options.launches), { code: 'ENOENT' });
    assert.equal(options.holder.exitCode, null);
    await readFile(join(options.dataDir, '.loom-lock.sqlite'));
  });
});
