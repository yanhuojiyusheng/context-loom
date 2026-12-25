import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

test('server-main reports the original startup error when cleanup also fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-server-main-startup-failure-'));
  const preload = join(dir, 'preload.mjs');
  const asyncStorageUrl = new URL('../src/async-storage.ts', import.meta.url).href;
  const piSyncUrl = new URL('../src/pi-sync.ts', import.meta.url).href;
  await writeFile(
    preload,
    [
      `import { AsyncStorage } from ${JSON.stringify(asyncStorageUrl)};`,
      `import { PiSync } from ${JSON.stringify(piSyncUrl)};`,
      "AsyncStorage.prototype.waitUntilReady = async () => { throw new Error('ORIGINAL startup failure'); };",
      "PiSync.prototype.stop = async () => { throw new Error('CLEANUP failure'); };",
    ].join('\n'),
  );
  const child = spawn(
    process.execPath,
    [
      '--import',
      pathToFileURL(preload).href,
      fileURLToPath(new URL('../src/server-main.ts', import.meta.url)),
    ],
    {
      env: { ...process.env, LOOM_PORT: '0', LOOM_URL: '', LOOM_DATA_DIR: dir },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let errors = '';
  child.stderr.on('data', (data) => {
    errors += String(data);
  });
  const exited = once(child, 'exit');
  try {
    const [code, signal] = await exited;
    assert.equal(signal, null);
    assert.equal(code, 1, errors);
    assert.match(errors, /ORIGINAL startup failure/);
    assert.match(errors, /CLEANUP failure/);
    const lines = (await readFile(join(dir, 'startup.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(lines.length, 1);
    const event = JSON.parse(lines[0] ?? '') as { event?: string; stage?: string };
    assert.equal(event.event, 'startup_failed');
    assert.equal(event.stage, 'configuration');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('server-main publishes its token and reports a graceful signal shutdown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-server-main-'));
  const reservation = createServer();
  await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const address = reservation.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../src/server-main.ts', import.meta.url))],
    {
      env: { ...process.env, LOOM_URL: `http://127.0.0.1:${address.port}`, LOOM_DATA_DIR: dir },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let errors = '';
  child.stderr.on('data', (data) => {
    errors += String(data);
  });
  const exited = once(child, 'exit');
  const tokenPath = join(dir, '.shutdown-token');
  try {
    let token = '';
    // Concurrent test runs can make TypeScript startup take several seconds; poll until the
    // deadline but stop immediately once the token appears or the child exits.
    const deadline = Date.now() + 15_000;
    while (
      !token &&
      child.exitCode === null &&
      child.signalCode === null &&
      Date.now() < deadline
    ) {
      token = await readFile(tokenPath, 'utf8').catch(() => '');
      if (!token) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.match(token, /^[0-9a-f-]{36}$/, errors);
    if (process.platform !== 'win32') assert.equal((await stat(tokenPath)).mode & 0o777, 0o600);
    if (process.platform === 'win32') {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/shutdown`, {
        method: 'POST',
        headers: { 'x-loom-shutdown': token, 'x-loom-pid': String(child.pid) },
      });
      assert.equal(response.ok, true, errors);
    } else {
      child.kill('SIGTERM');
    }
    const [code, signal] = await exited;
    assert.equal(code, 0, errors);
    assert.equal(signal, null);
    assert.equal(await readFile(join(dir, `.shutdown-${child.pid}`), 'utf8'), 'ok');
    await assert.rejects(stat(tokenPath), { code: 'ENOENT' });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  }
});
