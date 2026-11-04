import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

function start(port: number, dir: string): ChildProcess {
  return spawn(
    process.execPath,
    [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'serve'],
    {
      env: { ...process.env, LOOM_URL: `http://127.0.0.1:${port}`, LOOM_DATA_DIR: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
}

async function ready(child: ChildProcess): Promise<void> {
  let output = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`startup timed out: ${output}`)), 20000);
    child.stdout?.on('data', (chunk) => {
      output += chunk;
      if (output.includes('Records:')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr?.on('data', (chunk) => {
      output += chunk;
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`startup exited ${code}: ${output}`));
    });
  });
}

test('different ports cannot share a data directory and a crash releases its lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-lock-'));
  const port1 = await freePort();
  let port2 = await freePort();
  while (port2 === port1) port2 = await freePort();
  let owner: ChildProcess | undefined;
  let replacement: ChildProcess | undefined;
  let contender: ChildProcess | undefined;
  try {
    owner = start(port1, dir);
    await ready(owner);
    contender = start(port2, dir);
    let errorOutput = '';
    contender.stderr?.on('data', (chunk) => {
      errorOutput += chunk;
    });
    // The contender must fail fast, but spawning Node and failing storage can take seconds
    // when every other test file is running in parallel. 3s was not enough on CI.
    const result = await Promise.race([
      once(contender, 'exit').then(([code]) => code),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('contender did not exit')), 15000),
      ),
    ]);
    assert.notEqual(result, 0);
    assert.match(errorOutput, /Data directory is already in use/);
    assert.equal(owner.exitCode, null);
    const exited = once(owner, 'exit');
    owner.kill('SIGKILL');
    await exited;
    replacement = start(port2, dir);
    await ready(replacement);
  } finally {
    for (const child of [owner, contender, replacement]) {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
});
