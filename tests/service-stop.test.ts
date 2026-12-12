import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { localTransport } from '../src/local-fetch.ts';
import { shutdownTokenPath, stopService } from '../src/service.ts';
import { coordinateServiceStart, releaseServiceStart } from '../src/service-startup.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const runCli = promisify(execFile);

async function startListener(dataDir: string, port = 0, token?: string, dropReply = false) {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
    const http = require('node:http');
    const [dataDir, port, token, dropReply] = process.argv.slice(1);
    const server = http.createServer((req, res) => {
      if (req.url === '/api/shutdown') {
        const accepted = token && req.headers['x-loom-shutdown'] === token &&
          req.headers['x-loom-pid'] === String(process.pid);
        if (accepted && dropReply === 'true') {
          req.socket.destroy();
          server.close(() => setTimeout(() => {
            require('node:fs').writeFileSync(require('node:path').join(dataDir, '.shutdown-' + process.pid), 'ok');
            process.exit(0);
          }, 150));
          return;
        }
        res.writeHead(accepted ? 200 : 403);
        res.end();
        if (accepted) finish();
      } else res.end(JSON.stringify({ service: 'context-loom', protocolVersion: 1,
        pid: process.pid, dataDir }));
    });
    function finish() { server.close(() => process.exit(0)); }
    process.on('message', finish);
    server.listen(Number(port), '127.0.0.1', () => process.send(server.address().port));
  `,
      dataDir,
      String(port),
      token ?? '',
      String(dropReply),
    ],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  const exited = once(child, 'exit');
  const [bound] = await Promise.race([
    once(child, 'message'),
    exited.then(() => assert.fail('fixture listener exited before binding')),
  ]);
  assert.equal(typeof bound, 'number');
  assert.ok(child.pid);
  const pid = child.pid;
  return {
    child,
    pid,
    port: bound as number,
    baseUrl: `http://127.0.0.1:${bound}`,
    exited,
    async close() {
      if (child.connected) child.send('close');
      await exited;
    },
  };
}

function forwardWithFreshTimeout(
  fetchImpl: typeof globalThis.fetch,
  args: Parameters<typeof globalThis.fetch>,
): ReturnType<typeof globalThis.fetch> {
  const [input, init] = args;
  // Swapping a fixture subprocess inside a fetch mock can exceed probeState's 700ms timeout
  // under CI/coverage load, so give the real request a fresh timeout after the swap finishes.
  return fetchImpl(input, init?.signal ? { ...init, signal: AbortSignal.timeout(5000) } : init);
}

function startRow(dir: string, baseUrl: string) {
  using db = new DatabaseSync(join(dir, '.service-start.sqlite'), { readOnly: true });
  return db.prepare('SELECT pid, started_at FROM starts WHERE base_url = ?').get(baseUrl);
}

test('CLI stop and restart refuse a mismatched directory or an unauthenticated listener', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-stop-unowned-'));
  const listener = await startListener(dir);
  const cliOptions = (dataDir: string) => ({
    env: {
      ...process.env,
      LOOM_URL: listener.baseUrl,
      LOOM_DATA_DIR: dataDir,
      HOME: dir,
      USERPROFILE: dir,
    },
    timeout: 5000,
  });
  try {
    for (const command of ['stop', 'restart']) {
      await assert.rejects(
        runCli(process.execPath, [cli, command], cliOptions(join(dir, 'other'))),
        /different data directory/,
      );
      assert.equal(listener.child.exitCode, null);
    }
    await assert.rejects(
      runCli(process.execPath, [cli, 'stop'], cliOptions(dir)),
      /verify.*shutdown identity/i,
    );
    const status = await fetch(`${listener.baseUrl}/api/status`);
    assert.equal((await status.json()).pid, listener.pid);
    assert.equal(listener.child.signalCode, null);
  } finally {
    await listener.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a port replacement between discovery and shutdown does not receive its own token or a signal', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-stop-replacement-'));
  const listener = await startListener(dir, 0, 'original-token');
  let replacement: Awaited<ReturnType<typeof startListener>> | undefined;
  try {
    await writeFile(shutdownTokenPath(dir), 'original-token');
    const fetch = localTransport.fetch;
    const swap = t.mock.method(
      localTransport,
      'fetch',
      async (...args: Parameters<typeof fetch>) => {
        if (String(args[0]) === `${listener.baseUrl}/api/shutdown` && !replacement) {
          await listener.close();
          replacement = await startListener(dir, listener.port, 'replacement-token');
          await writeFile(shutdownTokenPath(dir), 'replacement-token');
          return forwardWithFreshTimeout(fetch, args);
        }
        return fetch(...args);
      },
    );
    try {
      await assert.rejects(
        stopService({ baseUrl: listener.baseUrl, dataDir: dir, expectedPid: listener.pid }),
        /listener changed/i,
      );
      assert.ok(replacement);
      const response = await fetch(`${listener.baseUrl}/api/status`);
      assert.equal((await response.json()).pid, replacement.pid);
      assert.equal(replacement.child.signalCode, null);
    } finally {
      swap.mock.restore();
    }
  } finally {
    await replacement?.close();
    await listener.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('stop refuses a same-directory managed replacement before the first probe', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-stop-before-probe-'));
  const original = await startListener(dir, 0, 'original-token');
  let replacement: Awaited<ReturnType<typeof startListener>> | undefined;
  const kill = process.kill;
  const signals: number[] = [];
  const signal = t.mock.method(process, 'kill', (pid: number, name?: NodeJS.Signals | number) => {
    if (name === 'SIGTERM') {
      signals.push(pid);
      throw new Error('unexpected shutdown signal');
    }
    return kill(pid, name);
  });
  const fetch = localTransport.fetch;
  const swap = t.mock.method(localTransport, 'fetch', async (...args: Parameters<typeof fetch>) => {
    if (String(args[0]) === `${original.baseUrl}/api/status` && !replacement) {
      await original.close();
      releaseServiceStart(dir, original.baseUrl, original.pid);
      replacement = await startListener(dir, original.port, 'replacement-token');
      const pid = replacement.pid;
      await coordinateServiceStart(dir, original.baseUrl, async () => ({ pid, logStart: 0 }));
      await writeFile(shutdownTokenPath(dir), 'replacement-token');
      return forwardWithFreshTimeout(fetch, args);
    }
    return fetch(...args);
  });
  try {
    await writeFile(shutdownTokenPath(dir), 'original-token');
    await coordinateServiceStart(dir, original.baseUrl, async () => ({
      pid: original.pid,
      logStart: 0,
    }));
    // Like CLI stop and restart, the caller has no previously discovered PID.
    await assert.rejects(
      stopService({ baseUrl: original.baseUrl, dataDir: dir }),
      /listener changed/i,
    );
    assert.deepEqual(signals, []);
    assert.ok(replacement);
    const status = await fetch(`${original.baseUrl}/api/status`);
    assert.equal((await status.json()).pid, replacement.pid);
    assert.equal(replacement.child.exitCode, null);
    assert.equal(replacement.child.signalCode, null);
  } finally {
    swap.mock.restore();
    signal.mock.restore();
    await replacement?.close();
    await original.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI stop reports exit and receipt when the accepted shutdown loses its HTTP response', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-stop-lost-reply-'));
  const listener = await startListener(dir, 0, 'fixture-token', true);
  try {
    await writeFile(shutdownTokenPath(dir), 'fixture-token');
    await coordinateServiceStart(dir, listener.baseUrl, async () => ({
      pid: listener.pid,
      logStart: 0,
    }));
    const { stdout, stderr } = await runCli(process.execPath, [cli, 'stop'], {
      env: {
        ...process.env,
        LOOM_URL: listener.baseUrl,
        LOOM_DATA_DIR: dir,
        HOME: dir,
        USERPROFILE: dir,
      },
      timeout: 5000,
    });
    assert.deepEqual(await listener.exited, [0, null]);
    assert.match(stdout, new RegExp(`stopped · pid ${listener.pid}`));
    assert.doesNotMatch(stderr, /receipt unavailable/i);
    assert.equal(startRow(dir, listener.baseUrl)?.started_at, 0);
  } finally {
    await listener.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a lost shutdown response can be reconciled after another listener takes the port', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-stop-lost-reply-replacement-'));
  const listener = await startListener(dir, 0, 'original-token', true);
  let replacement: Awaited<ReturnType<typeof startListener>> | undefined;
  let probes = 0;
  const fetch = localTransport.fetch;
  const swap = t.mock.method(localTransport, 'fetch', async (...args: Parameters<typeof fetch>) => {
    if (String(args[0]) === `${listener.baseUrl}/api/status` && ++probes === 2) {
      assert.deepEqual(await listener.exited, [0, null]);
      releaseServiceStart(dir, listener.baseUrl, listener.pid);
      replacement = await startListener(dir, listener.port, 'replacement-token');
      const pid = replacement.pid;
      await coordinateServiceStart(dir, listener.baseUrl, async () => ({ pid, logStart: 0 }));
      await writeFile(shutdownTokenPath(dir), 'replacement-token');
      return forwardWithFreshTimeout(fetch, args);
    }
    return fetch(...args);
  });
  try {
    await writeFile(shutdownTokenPath(dir), 'original-token');
    await coordinateServiceStart(dir, listener.baseUrl, async () => ({
      pid: listener.pid,
      logStart: 0,
    }));
    const stopped = await stopService({ baseUrl: listener.baseUrl, dataDir: dir });
    assert.equal(stopped?.pid, listener.pid);
    assert.deepEqual(stopped.receipt, { status: 'confirmed' });
    assert.ok(replacement);
    assert.equal(replacement.child.exitCode, null);
    assert.equal(replacement.child.signalCode, null);
    assert.equal(startRow(dir, replacement.baseUrl)?.pid, replacement.pid);
    assert.notEqual(startRow(dir, replacement.baseUrl)?.started_at, 0);
  } finally {
    swap.mock.restore();
    await replacement?.close();
    await listener.close();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const result of ['late', 'missing', 'failed', 'locked cooldown'] as const) {
  test(`stop reports the shutdown result with ${result}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-stop-result-'));
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const server = createServer();
    let writeResult: Promise<void> | undefined;
    let cooldownLock: DatabaseSync | undefined;
    try {
      await once(child, 'exit');
      const pid = child.pid;
      assert.ok(pid);
      const resultPath = join(dir, `.shutdown-${pid}`);
      await writeFile(shutdownTokenPath(dir), 'fixture-token');
      server.on('request', async (req, res) => {
        if (req.url === '/api/shutdown') {
          assert.equal(req.headers['x-loom-shutdown'], 'fixture-token');
          if (result === 'late') {
            writeResult = new Promise<void>((resolve) => setTimeout(resolve, 125)).then(() =>
              writeFile(resultPath, 'ok'),
            );
          } else if (result === 'failed' || result === 'locked cooldown') {
            // The shim process is already gone, so the receipt must be complete before replying.
            writeResult = writeFile(resultPath, 'fixture flush failed');
            await writeResult;
          }
          res.end('ok');
          server.close();
          return;
        }
        res.end(JSON.stringify({ service: 'context-loom', protocolVersion: 1, pid, dataDir: dir }));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const baseUrl = `http://127.0.0.1:${address.port}`;
      await coordinateServiceStart(dir, baseUrl, async () => ({ pid, logStart: 0 }));
      if (result === 'locked cooldown') {
        cooldownLock = new DatabaseSync(join(dir, '.service-start.sqlite'));
        cooldownLock.exec('BEGIN IMMEDIATE');
      }
      if (result === 'late') {
        const stopped = await stopService({ baseUrl, dataDir: dir });
        assert.equal(stopped?.pid, pid);
        assert.deepEqual(stopped.receipt, { status: 'confirmed' });
      } else {
        const stopping = runCli(process.execPath, [cli, 'stop'], {
          env: {
            ...process.env,
            LOOM_URL: baseUrl,
            LOOM_DATA_DIR: dir,
            HOME: dir,
            USERPROFILE: dir,
          },
          timeout: 5000,
        });
        if (result === 'missing') {
          const { stdout, stderr } = await stopping;
          assert.match(stdout, new RegExp(`stopped · pid ${pid}`));
          assert.match(stderr, /receipt unavailable/);
        } else {
          await assert.rejects(
            stopping,
            (error: Error & { stdout?: string; stderr?: string; code?: number }) => {
              assert.equal(error.code, 1);
              assert.match(error.stdout ?? '', new RegExp(`stopped · pid ${pid}`));
              assert.match(error.stderr ?? '', /Loom shutdown failed: fixture flush failed/);
              if (result === 'locked cooldown') {
                assert.match(
                  error.stderr ?? '',
                  /Could not clear startup cooldown: database is locked/,
                );
              }
              return true;
            },
          );
        }
      }
      if (cooldownLock) {
        assert.ok(cooldownLock.prepare('SELECT started_at FROM starts').get()?.started_at);
        return;
      }
      const row = startRow(dir, baseUrl);
      assert.equal(row?.pid, pid);
      assert.equal(row?.started_at, 0);
      let launches = 0;
      await coordinateServiceStart(dir, baseUrl, async () => {
        launches++;
        return { pid: process.pid, logStart: 0 };
      });
      assert.equal(launches, 1, 'the next start must get to its launcher immediately');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await writeResult;
      cooldownLock?.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('stop preserves the cooldown until the child exits even if a listener stays on the port', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-stop-busy-port-'));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const exited = once(child, 'exit');
  const asked = Promise.withResolvers<void>();
  const pid = child.pid;
  assert(pid);
  const server = createServer((req, res) => {
    if (req.url === '/api/shutdown') {
      res.end('ok');
      asked.resolve();
    } else {
      res.end(
        JSON.stringify({
          service: 'context-loom',
          protocolVersion: 1,
          pid,
          dataDir: dir,
        }),
      );
    }
  });
  let stopping: ReturnType<typeof stopService> | undefined;
  try {
    await writeFile(shutdownTokenPath(dir), 'fixture-token');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    await coordinateServiceStart(dir, baseUrl, async () => ({ pid, logStart: 0 }));
    const original = startRow(dir, baseUrl);
    assert(original?.started_at);
    stopping = stopService({ baseUrl, dataDir: dir });
    void stopping.catch(() => {});
    await Promise.race([
      asked.promise,
      delay(2000, undefined, { ref: false }).then(() => assert.fail('shutdown was not requested')),
    ]);
    await delay(120);
    assert.deepEqual(startRow(dir, baseUrl), original, 'the process is still running');
    await writeFile(join(dir, `.shutdown-${pid}`), 'ok');
    child.kill();
    await exited;
    const stopped = await Promise.race([
      stopping,
      delay(2000, undefined, { ref: false }).then(() =>
        assert.fail('old process exit was not reported'),
      ),
    ]);
    assert.equal(stopped?.pid, pid);
    assert.deepEqual(stopped?.receipt, { status: 'confirmed' });
    assert.equal(server.listening, true);
    assert.equal(startRow(dir, baseUrl)?.started_at, 0);
  } finally {
    child.kill();
    await exited;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stopping?.catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});
