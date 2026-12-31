import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect, createServer as createTcpServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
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
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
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
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('CLI stop refuses a raw TCP listener and stays idempotent on a free port', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-stop-raw-tcp-'));
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.resume();
  });
  const closeServer = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const env = {
      ...process.env,
      LOOM_URL: baseUrl,
      LOOM_DATA_DIR: dir,
      HOME: dir,
      USERPROFILE: dir,
    };
    await assert.rejects(
      runCli(process.execPath, [cli, 'stop'], { env, timeout: 15000 }),
      (error: Error & { code?: number; stdout?: string; stderr?: string }) => {
        assert.equal(error.code, 1);
        assert.match(`${error.stdout ?? ''}\n${error.stderr ?? ''}`, /occupied|incompatible/i);
        return true;
      },
    );
    assert.equal(server.listening, true, 'the foreign listener must be left running');
    const connected = await new Promise<boolean>((resolve) => {
      const socket = connect(address.port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    assert.equal(connected, true, 'the foreign listener must still accept connections');
    await closeServer();
    const stopped = await runCli(process.execPath, [cli, 'stop'], { env, timeout: 5000 });
    assert.match(stopped.stdout, /service: not running/);
  } finally {
    if (server.listening) await closeServer();
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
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
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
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
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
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
      await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const { port } = address;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function waitForFile(path: string): Promise<string> {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      try {
        const content = await readFile(path, 'utf8');
        if (content.trim().length > 0) return content;
      } catch {
        // Retry if the file is transiently unavailable during atomic rename.
      }
    }
    await delay(20);
  }
  throw new Error(`timed out waiting for ${path}`);
}

function spawnCli(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [cli, ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (data) => {
    output += data;
  });
  child.stderr.on('data', (data) => {
    output += data;
  });
  return {
    child,
    exited: once(child, 'exit').then(([code, signal]) => ({ code, signal, output })),
  };
}

test('CLI stop and restart can stop a managed service during startup', async () => {
  for (const command of ['stop', 'restart'] as const) {
    const dir = await mkdtemp(join(tmpdir(), `loom-${command}-starting-`));
    const dataDir = join(dir, 'data');
    const port = await freePort();
    const gate = join(dir, 'gate');
    const entered = join(dir, 'entered');
    const preload = join(dir, 'gate.mjs');
    const asyncStorage = pathToFileURL(
      join(import.meta.dirname, '..', 'src', 'async-storage.ts'),
    ).href;
    await writeFile(gate, '1');
    await writeFile(
      preload,
      `import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { AsyncStorage } from ${JSON.stringify(asyncStorage)};
const original = AsyncStorage.prototype.waitUntilReady;
AsyncStorage.prototype.waitUntilReady = async function (...args) {
  if (existsSync(${JSON.stringify(gate)})) {
    const tmp = ${JSON.stringify(entered)} + '.' + process.pid + '.tmp';
    writeFileSync(tmp, String(process.pid));
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        renameSync(tmp, ${JSON.stringify(entered)});
        break;
      } catch (err) {
        if (attempt === 19 || (err?.code !== 'EPERM' && err?.code !== 'EBUSY')) throw err;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }
    while (existsSync(${JSON.stringify(gate)})) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return original.apply(this, args);
};
`,
    );
    const env = {
      ...process.env,
      LOOM_URL: `http://127.0.0.1:${port}`,
      LOOM_PORT: String(port),
      LOOM_DATA_DIR: dataDir,
      HOME: dir,
      USERPROFILE: dir,
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    };
    let starter: ReturnType<typeof spawnCli> | undefined;
    let newPid: number | undefined;
    try {
      starter = spawnCli(['start'], env);
      const startingPid = Number((await waitForFile(entered)).trim());
      assert.ok(startingPid > 0);
      const status = await runCli(process.execPath, [cli, 'status'], { env, timeout: 5000 });
      assert.match(status.stdout, /service: starting/);
      const action = runCli(process.execPath, [cli, command], { env, timeout: 15000 });
      void action.catch(() => undefined);
      await delay(200);
      await rm(gate, { force: true });
      const result = await action;
      assert.match(result.stdout, new RegExp(`service: stopped · pid ${startingPid}`));
      if (command === 'stop') {
        const after = await runCli(process.execPath, [cli, 'status'], { env, timeout: 5000 });
        assert.match(after.stdout, /service: not running/);
      } else {
        assert.match(result.stdout, /restarted/);
        const after = await runCli(process.execPath, [cli, 'status'], { env, timeout: 5000 });
        assert.match(after.stdout, /running/);
        const pid = /pid (\d+)/.exec(after.stdout)?.[1];
        newPid = Number(pid);
        assert.notEqual(newPid, startingPid);
      }
      await starter.exited;
    } finally {
      await rm(gate, { force: true }).catch(() => undefined);
      if (starter && starter.child.exitCode === null && starter.child.signalCode === null)
        starter.child.kill('SIGKILL');
      await starter?.exited.catch(() => undefined);
      if (newPid !== undefined)
        await stopService({
          baseUrl: `http://127.0.0.1:${port}`,
          dataDir,
          expectedPid: newPid,
        }).catch(() => undefined);
      await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  }
});

test('CLI stop can stop a foreground serve during startup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-foreground-starting-'));
  const dataDir = join(dir, 'data');
  const port = await freePort();
  const gate = join(dir, 'gate');
  const entered = join(dir, 'entered');
  const preload = join(dir, 'gate.mjs');
  const asyncStorage = pathToFileURL(
    join(import.meta.dirname, '..', 'src', 'async-storage.ts'),
  ).href;
  await writeFile(gate, '1');
  await writeFile(
    preload,
    `import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { AsyncStorage } from ${JSON.stringify(asyncStorage)};
const original = AsyncStorage.prototype.waitUntilReady;
AsyncStorage.prototype.waitUntilReady = async function (...args) {
  if (existsSync(${JSON.stringify(gate)})) {
    const tmp = ${JSON.stringify(entered)} + '.' + process.pid + '.tmp';
    writeFileSync(tmp, String(process.pid));
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        renameSync(tmp, ${JSON.stringify(entered)});
        break;
      } catch (err) {
        if (attempt === 19 || (err?.code !== 'EPERM' && err?.code !== 'EBUSY')) throw err;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }
    while (existsSync(${JSON.stringify(gate)})) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return original.apply(this, args);
};
`,
  );
  const baseEnv = {
    ...process.env,
    LOOM_URL: `http://127.0.0.1:${port}`,
    LOOM_PORT: String(port),
    LOOM_DATA_DIR: dataDir,
    HOME: dir,
    USERPROFILE: dir,
  };
  const serveEnv = {
    ...baseEnv,
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  };
  let serve: ReturnType<typeof spawnCli> | undefined;
  try {
    serve = spawnCli(['serve'], serveEnv);
    const startingPid = Number((await waitForFile(entered)).trim());
    assert.ok(startingPid > 0);
    const status = await runCli(process.execPath, [cli, 'status'], {
      env: baseEnv,
      timeout: 10000,
    });
    assert.match(status.stdout, /service: starting/);
    assert.equal(existsSync(join(dataDir, '.shutdown-token')), true);
    const action = runCli(process.execPath, [cli, 'stop'], { env: baseEnv, timeout: 30000 });
    void action.catch(() => undefined);
    await delay(200);
    await rm(gate, { force: true });
    const result = await action;
    assert.match(result.stdout, new RegExp(`service: stopped · pid ${startingPid}`));
    const exited = await serve.exited;
    assert.equal(exited.code, 0);
    const after = await runCli(process.execPath, [cli, 'status'], { env: baseEnv, timeout: 10000 });
    assert.match(after.stdout, /service: not running/);
    assert.equal(existsSync(join(dataDir, '.shutdown-token')), false);
  } finally {
    await rm(gate, { force: true }).catch(() => undefined);
    if (serve && serve.child.exitCode === null && serve.child.signalCode === null)
      serve.child.kill('SIGKILL');
    await serve?.exited.catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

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
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
