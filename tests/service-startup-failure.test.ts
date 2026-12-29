import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { shortLine } from '../src/diagnostic-view.ts';
import { ensureService, findService, stopService } from '../src/service.ts';
import { processAlive } from '../src/service-startup.ts';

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
  const path = join(dir, 'service.log');
  const previous = Buffer.alloc(2 * 1024 * 1024, 'x');
  previous.write('old unrelated failure must not appear\n');
  await writeFile(path, previous);
  if (process.platform !== 'win32') await chmod(path, 0o644);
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
    const text = await readFile(join(dir, 'startup.jsonl'), 'utf8');
    const log = JSON.parse(text.trim());
    assert.equal(log.event, 'startup_failed');
    assert.equal(log.stage, 'child_exited');
    assert.equal(log.port, address.port);
    assert(log.childPid > 0);
    assert.equal(log.exitCode, 1);
    assert.equal(log.output, 'service.log');
    assert.equal(log.outputOffset, 0);
    assert.deepEqual(await readFile(`${path}.1`), previous);
    if (process.platform !== 'win32') {
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.equal((await stat(`${path}.1`)).mode & 0o777, 0o600);
    }
    assert.doesNotMatch(text, /old unrelated failure|Database schema needs offline migration/);
    // The reason code is what `loom logs` renders, so it must survive the whitelist too.
    assert.equal(log.reason, 'child_exited');
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('an inconclusive TCP port probe still lets the child bind and report its own failure', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-port-timeout-'));
  const reservation = createServer();
  await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const address = reservation.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const cliPath = join(dir, 'bind.mjs');
  await writeFile(
    cliPath,
    `import { createServer } from 'node:net';
createServer().listen(Number(process.env.LOOM_PORT), '127.0.0.1', () => {
  console.error('fixture successfully bound the port');
  process.exit(1);
});`,
  );
  const connect = t.mock.method(net, 'createConnection', () => {
    const socket = new net.Socket();
    queueMicrotask(() => socket.emit('timeout'));
    return socket;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      ensureService({ baseUrl: `http://127.0.0.1:${address.port}`, cliPath, dataDir: dir }),
      /fixture successfully bound the port/,
    );
    const log = JSON.parse((await readFile(join(dir, 'startup.jsonl'), 'utf8')).trim());
    assert.equal(log.stage, 'child_exited');
    assert.equal(log.listenProbe, 'timeout');
    assert.match(shortLine(log), /TCP probe timed out/);
    assert(log.childPid > 0);
    assert.equal(log.outputOffset, 0);
  } finally {
    connect.mock.restore();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});

test('stopService treats a timed-out TCP probe on a free port as not running', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-stop-timeout-'));
  const reservation = createServer();
  await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const address = reservation.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const connect = t.mock.method(net, 'createConnection', () => {
    const socket = new net.Socket();
    queueMicrotask(() => socket.emit('timeout'));
    return socket;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(
      await stopService({ baseUrl: `http://127.0.0.1:${address.port}`, dataDir: dir }),
      null,
    );
  } finally {
    connect.mock.restore();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a non-HTTP TCP listener is reported as occupied, not ready_timeout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-raw-listener-'));
  const sockets = new Set<net.Socket>();
  const raw = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => raw.listen(0, '127.0.0.1', resolve));
  const address = raw.address();
  assert(address && typeof address !== 'string');
  try {
    await assert.rejects(
      ensureService({
        baseUrl: `http://127.0.0.1:${address.port}`,
        cliPath: join(dir, 'unused.mjs'),
        dataDir: dir,
        initialTimeoutMs: 1200,
      }),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, 'LOOM_PORT_OCCUPIED');
        assert.match(error.message, /non-HTTP|incompatible/i);
        return true;
      },
    );
    const lines = (await readFile(join(dir, 'startup.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(lines.length, 1, JSON.stringify(lines));
    const log = JSON.parse(lines[0] ?? '{}');
    assert.equal(log.event, 'startup_failed');
    assert.equal(log.stage, 'probe');
    assert.equal(log.reason, 'port_occupied');
    assert.equal(log.listenProbe, 'connected');
    assert.equal(log.error.code, 'LOOM_PORT_OCCUPIED');
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => raw.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('a starting service whose observed process exits is reported as child_exited', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-starting-exited-'));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const pid = child.pid;
  assert.ok(pid);
  const server = createServer((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        service: 'context-loom',
        protocolVersion: 1,
        starting: true,
        failed: false,
        pid,
        dataDir: dir,
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const timer = setTimeout(() => child.kill('SIGKILL'), 250);
  try {
    await assert.rejects(
      ensureService({
        baseUrl: `http://127.0.0.1:${address.port}`,
        cliPath: join(dir, 'unused.mjs'),
        dataDir: dir,
        initialTimeoutMs: 5000,
      }),
      (error: Error) => {
        assert.match(error.message, /exited before becoming ready/);
        assert.doesNotMatch(error.message, /still initializing storage/);
        return true;
      },
    );
    const log = JSON.parse((await readFile(join(dir, 'startup.jsonl'), 'utf8')).trim());
    assert.equal(log.event, 'startup_failed');
    assert.equal(log.stage, 'child_exited');
    assert.equal(log.reason, 'child_exited');
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('a child that never becomes ready is reported as a timeout with its launch evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-ready-timeout-'));
  const cliPath = join(dir, 'slow.mjs');
  // Stays alive past the readiness deadline without ever binding the port, exiting as soon as
  // the fixture file is removed or it receives a termination signal.
  await writeFile(
    cliPath,
    `import { existsSync } from 'node:fs';
setInterval(() => { if (!existsSync(${JSON.stringify(cliPath)})) process.exit(0); }, 50).unref();
setTimeout(() => process.exit(0), 30000);
`,
  );
  const server = createServer((_req, res) => {
    res.destroy();
    server.close();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const started = performance.now();
  let childPid: number | undefined;
  try {
    await assert.rejects(
      ensureService({
        baseUrl: `http://127.0.0.1:${address.port}`,
        cliPath,
        dataDir: dir,
        initialTimeoutMs: 1200,
      }),
      /did not become ready/,
    );
    assert.ok(performance.now() - started >= 1100, 'the readiness deadline must actually pass');
    const lines = (await readFile(join(dir, 'startup.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(lines.length, 1, `one event per attempt: ${lines.length}`);
    const log = JSON.parse(lines[0] ?? '{}');
    childPid = typeof log.childPid === 'number' ? log.childPid : undefined;
    assert.equal(log.event, 'startup_failed');
    assert.equal(log.stage, 'ready_timeout');
    assert.equal(log.reason, 'ready_timeout');
    assert.equal(log.port, address.port);
    assert(log.childPid > 0);
    assert.equal(log.exitCode, undefined);
    assert.equal(log.output, 'service.log');
    assert.equal(shortLine(log, 1).includes('Loom did not start'), true);
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await rm(cliPath, { force: true }).catch(() => undefined);
    if (childPid && Number.isSafeInteger(childPid) && childPid > 0) {
      try {
        process.kill(childPid, 'SIGTERM');
      } catch {
        /* already exited */
      }
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && processAlive(childPid)) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (processAlive(childPid)) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {
          /* already exited */
        }
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('Pi records a startup configuration failure before Loom can launch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-start-config-'));
  try {
    const blocked = join(dir, 'blocked');
    await writeFile(blocked, 'not a directory');
    const extension = new URL('../extensions/pi.ts', import.meta.url).href;
    const script = `import activate from ${JSON.stringify(extension)};
      try { activate({}); } catch (error) {
        if (error.code !== 'LOOM_INVALID_PORT') throw error;
        process.exitCode = 2;
      }`;
    await assert.rejects(
      promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
        env: {
          ...process.env,
          HOME: dir,
          USERPROFILE: dir,
          LOOM_DATA_DIR: blocked,
          LOOM_URL: '',
          LOOM_PORT: 'invalid',
        },
        timeout: 5000,
      }),
      { code: 2 },
    );
    const text = await readFile(join(dir, '.context-loom-startup.jsonl'), 'utf8');
    const log = JSON.parse(text.trim());
    assert.equal(log.event, 'startup_failed');
    assert.equal(log.stage, 'configuration');
    assert.equal(log.error.code, 'LOOM_INVALID_PORT');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a service actively answering starting: true past initial timeout still succeeds once ready', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-slow-storage-ready-'));
  let ready = false;
  const server = createServer((_req, res) => {
    if (!ready) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          service: 'context-loom',
          protocolVersion: 1,
          starting: true,
          failed: false,
          pid: process.pid,
          dataDir: dir,
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        service: 'context-loom',
        protocolVersion: 1,
        pid: process.pid,
        dataDir: dir,
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const timer = setTimeout(() => {
    ready = true;
  }, 1500);
  try {
    const info = await ensureService({
      baseUrl: `http://127.0.0.1:${address.port}`,
      cliPath: join(dir, 'unused.mjs'),
      dataDir: dir,
      initialTimeoutMs: 800,
    });
    assert.equal(info.pid, process.pid);
    assert.equal(info.dataDir, dir);
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('readiness deadline uses monotonic clock and ignores forward Date.now() jumps', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-clock-jump-'));
  let ready = false;
  const server = createServer((_req, res) => {
    if (!ready) {
      res.destroy();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        service: 'context-loom',
        protocolVersion: 1,
        pid: process.pid,
        dataDir: dir,
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const realNow = Date.now;
  let calls = 0;
  const mockNow = t.mock.method(Date, 'now', () => {
    calls++;
    // Simulate a sudden +120s NTP/WSL2 wall-clock step while waiting for startup.
    return realNow() + (calls > 1 ? 120_000 : 0);
  });
  const timer = setTimeout(() => {
    ready = true;
  }, 500);
  try {
    const info = await ensureService({
      baseUrl: `http://127.0.0.1:${address.port}`,
      cliPath: join(dir, 'unused.mjs'),
      dataDir: dir,
      initialTimeoutMs: 2500,
    });
    assert.equal(info.pid, process.pid);
    assert.equal(info.dataDir, dir);
  } finally {
    clearTimeout(timer);
    mockNow.mock.restore();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('ensureService rejects a port-0 base URL before probing or spawning', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-ensure-port-zero-'));
  try {
    await assert.rejects(
      ensureService({
        baseUrl: 'http://127.0.0.1:0',
        cliPath: join(dir, 'unused.mjs'),
        dataDir: dir,
      }),
      (error: { code?: string; message?: string }) => {
        assert.equal(error.code, 'LOOM_INVALID_PORT');
        assert.match(error.message ?? '', /port 0/i);
        return true;
      },
    );
    const log = JSON.parse((await readFile(join(dir, 'startup.jsonl'), 'utf8')).trim());
    assert.equal(log.reason, 'invalid_port');
    assert.equal(log.stage, 'configuration');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI prints a readable error without a raw stack trace on startup failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-cli-clean-err-'));
  const foreign = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ service: 'other' }));
  });
  await new Promise<void>((resolve) => foreign.listen(0, '127.0.0.1', resolve));
  const address = foreign.address();
  assert(address && typeof address !== 'string');
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  try {
    await assert.rejects(
      promisify(execFile)(process.execPath, [cli, 'start'], {
        env: {
          ...process.env,
          LOOM_DATA_DIR: dir,
          LOOM_URL: `http://127.0.0.1:${address.port}`,
          LOOM_DEBUG: '',
        },
        timeout: 15_000,
      }),
      (error: { code?: number; stderr?: string }) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr ?? '', /^loom: Port occupied by an incompatible service:/);
        assert.doesNotMatch(error.stderr ?? '', /at async main|Node\.js v/);
        return true;
      },
    );
  } finally {
    foreign.closeAllConnections();
    await new Promise<void>((resolve) => foreign.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
