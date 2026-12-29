import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dataDirectoryLocked } from '../src/data-directory-lock.ts';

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

/**
 * Start a service on a free port and wait until it reports its records directory.
 * Ports freed by `freePort()` can be claimed by another test file before the child binds
 * them, so an EADDRINUSE startup is retried on a new port instead of failing the test.
 */
async function startReady(dir: string): Promise<{ child: ChildProcess; port: number }> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = await freePort();
    const child = start(port, dir);
    const exited = once(child, 'exit').catch(() => undefined);
    let output = '';
    const collect = (chunk: Buffer) => {
      output += chunk.toString();
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    const outcome = await new Promise<
      { ok: true } | { ok: false; reason: 'exit' | 'timeout'; code: number | null }
    >((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, reason: 'timeout', code: null }), 20000);
      const settle = (result: { ok: false; reason: 'exit'; code: number | null }) => {
        clearTimeout(timer);
        resolve(result);
      };
      child.stdout?.on('data', () => {
        if (!output.includes('Records:')) return;
        clearTimeout(timer);
        resolve({ ok: true });
      });
      child.once('exit', (code) => settle({ ok: false, reason: 'exit', code }));
    });
    if (outcome.ok) return { child, port };
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    // A port stolen between listen() checks is the only retryable failure.
    if (outcome.reason === 'exit' && output.includes('EADDRINUSE')) continue;
    throw new Error(
      outcome.reason === 'timeout'
        ? `startup timed out: ${output}`
        : `startup exited ${outcome.code}: ${output}`,
    );
  }
  throw new Error('no free port could be bound');
}

test('a corrupt lock file is preserved and startup recovers in place', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-lock-corrupt-'));
  const corrupt = Buffer.from('not a sqlite database');
  let owner: ChildProcess | undefined;
  try {
    await writeFile(join(dir, '.loom-lock.sqlite'), corrupt);
    const started = await startReady(dir);
    owner = started.child;
    const backups = (await readdir(dir)).filter((name) =>
      name.startsWith('.loom-lock.sqlite.corrupt-'),
    );
    assert.equal(backups.length, 1);
    assert.deepEqual(await readFile(join(dir, backups[0] ?? '')), corrupt);
  } finally {
    if (owner && owner.exitCode === null && owner.signalCode === null) {
      const exited = once(owner, 'exit');
      owner.kill('SIGKILL');
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('different ports cannot share a data directory and a crash releases its lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-lock-'));
  let owner: ChildProcess | undefined;
  let replacement: ChildProcess | undefined;
  let contender: ChildProcess | undefined;
  try {
    const started = await startReady(dir);
    owner = started.child;
    // The contender must lose the data-directory lock. Its port can also be stolen by a
    // parallel test file, which would fail for an unrelated reason, so retry that case.
    let errorOutput = '';
    let result: number | null = 0;
    for (let attempt = 0; attempt < 5; attempt++) {
      contender = start(await freePort(), dir);
      errorOutput = '';
      contender.stderr?.on('data', (chunk) => {
        errorOutput += chunk;
      });
      // The contender must fail fast, but spawning Node and failing storage can take seconds
      // when every other test file is running in parallel. 3s was not enough on CI.
      result = await Promise.race([
        once(contender, 'exit').then(([code]) => code),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('contender did not exit')), 15000),
        ),
      ]);
      if (!errorOutput.includes('EADDRINUSE')) break;
    }
    assert.notEqual(result, 0);
    assert.match(errorOutput, /Data directory is already in use/);
    assert.equal(owner.exitCode, null);
    const exited = once(owner, 'exit');
    owner.kill('SIGKILL');
    await exited;
    const restarted = await startReady(dir);
    replacement = restarted.child;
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

test('concurrent startups racing on a corrupt lock file preserve one backup and do not truncate the live lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-lock-corrupt-race-'));
  const corrupt = Buffer.from('not a sqlite database');
  const children: ChildProcess[] = [];
  try {
    await writeFile(join(dir, '.loom-lock.sqlite'), corrupt);
    const [portA, portB] = [await freePort(), await freePort()];
    const launch = (port: number) => {
      const child = start(port, dir);
      children.push(child);
      let out = '';
      let err = '';
      child.stdout?.on('data', (chunk) => {
        out += String(chunk);
      });
      child.stderr?.on('data', (chunk) => {
        err += String(chunk);
      });
      return new Promise<{
        kind: 'ready' | 'exit';
        code: number | null;
        out: string;
        err: string;
      }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out: ${out}\n${err}`)), 20000);
        child.stdout?.on('data', () => {
          if (out.includes('Records:')) {
            clearTimeout(timer);
            resolve({ kind: 'ready', code: null, out, err });
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve({ kind: 'exit', code, out, err });
        });
      });
    };
    const outcomes = await Promise.all([launch(portA), launch(portB)]);
    const ready = outcomes.filter((item) => item.kind === 'ready');
    const exited = outcomes.filter((item) => item.kind === 'exit');
    assert.equal(ready.length, 1, JSON.stringify(outcomes));
    assert.equal(exited.length, 1, JSON.stringify(outcomes));
    assert.match(exited[0]?.err ?? '', /Data directory is already in use/);
    const backups = (await readdir(dir)).filter((name) =>
      name.startsWith('.loom-lock.sqlite.corrupt-'),
    );
    assert.equal(backups.length, 1);
    assert.deepEqual(await readFile(join(dir, backups[0] ?? '')), corrupt);
    assert.equal(dataDirectoryLocked(dir), true, 'winner must still hold the directory lock');
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
});
