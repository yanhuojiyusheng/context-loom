import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const { port } = address;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function run(
  port: number,
  dataDir: string,
  ...args: string[]
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: {
        ...process.env,
        LOOM_PORT: String(port),
        LOOM_DATA_DIR: dataDir,
        LOOM_URL: `http://127.0.0.1:${port}`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (data) => {
      output += data;
    });
    child.stderr.on('data', (data) => {
      output += data;
    });
    child.on('close', (code) => resolve({ code, output }));
  });
}

function pidOf(output: string): number {
  // restart 先打印被停掉的 pid，再打印新进程，取最后一个是当前服务。
  const matches = [...output.matchAll(/pid (\d+)/g)];
  const last = matches.at(-1);
  assert(last, `expected a pid in: ${output}`);
  return Number(last[1]);
}

async function responds(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/status`, {
      signal: AbortSignal.timeout(500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

test('start, status, stop and restart manage one service process', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-cmd-'));
  const port = await freePort();
  let pid: number | undefined;
  try {
    const started = await run(port, dir, 'start');
    assert.equal(started.code, 0, started.output);
    assert.match(started.output, new RegExp(`pid \\d+ · port ${port} · started`));
    pid = pidOf(started.output);

    const again = await run(port, dir, 'start');
    assert.equal(again.code, 0, again.output);
    assert.match(again.output, new RegExp(`pid ${pid} · port ${port} · already running`));

    const status = await run(port, dir, 'status');
    assert.equal(status.code, 0, status.output);
    assert.match(status.output, new RegExp(`pid ${pid} · port ${port} · running`));
    assert.match(status.output, /data size: .* \(\d+ bytes\)/);

    const stopped = await run(port, dir, 'stop');
    assert.equal(stopped.code, 0, stopped.output);
    assert.match(stopped.output, new RegExp(`stopped · pid ${pid} · port ${port}`));
    assert.equal(await responds(port), false, 'service must stop listening');
    assert.throws(() => process.kill(pid as number, 0), /ESRCH/);
    pid = undefined;

    const stoppedAgain = await run(port, dir, 'stop');
    assert.equal(stoppedAgain.code, 0, stoppedAgain.output);
    assert.match(stoppedAgain.output, new RegExp(`not running · port ${port}`));

    const restarted = await run(port, dir, 'restart');
    assert.equal(restarted.code, 0, restarted.output);
    assert.match(restarted.output, new RegExp(`pid \\d+ · port ${port} · started`));
    pid = pidOf(restarted.output);
    assert.equal(await responds(port), true);

    const stoppedLast = await run(port, dir, 'stop');
    assert.equal(stoppedLast.code, 0, stoppedLast.output);
    pid = undefined;
  } finally {
    if (pid) await run(port, dir, 'stop');
    await rm(dir, { recursive: true, force: true });
  }
});

test('restart stops the old process before starting a new one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-cmd-'));
  const port = await freePort();
  let pid: number | undefined;
  try {
    const started = await run(port, dir, 'start');
    assert.equal(started.code, 0, started.output);
    const first = pidOf(started.output);

    const restarted = await run(port, dir, 'restart');
    assert.equal(restarted.code, 0, restarted.output);
    assert.match(restarted.output, new RegExp(`stopped · pid ${first} · port ${port}`));
    assert.match(restarted.output, /restarted/);
    pid = pidOf(restarted.output);
    assert.notEqual(pid, first);
    assert.throws(() => process.kill(first, 0), /ESRCH/);
    assert.equal(await responds(port), true);
  } finally {
    if (pid) await run(port, dir, 'stop');
    await rm(dir, { recursive: true, force: true });
  }
});

test('status reports a stopped service without starting one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-cmd-'));
  const port = await freePort();
  try {
    const status = await run(port, dir, 'status');
    assert.equal(status.code, 0, status.output);
    assert.match(status.output, new RegExp(`not running · port ${port}`));
    assert.equal(await responds(port), false, 'status must not start a service');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('status reports data directory file sizes even when stopped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-size-'));
  const port = await freePort();
  try {
    await mkdir(join(dir, 'nested'));
    await writeFile(join(dir, 'loom.sqlite'), Buffer.alloc(1024));
    await writeFile(join(dir, 'nested', 'service.log'), Buffer.alloc(512));
    const status = await run(port, dir, 'status');
    assert.equal(status.code, 0, status.output);
    assert.match(status.output, /data size: 1\.5 KiB \(1536 bytes\)/);
    assert.ok(status.output.includes(dir));
    assert.equal(await responds(port), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('status reports unknown size when the data directory is missing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-size-missing-'));
  const port = await freePort();
  try {
    const status = await run(port, join(dir, 'missing'), 'status');
    assert.equal(status.code, 0, status.output);
    assert.match(status.output, /data size: unknown/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('stop refuses an unrelated listener and leaves it running', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-cmd-'));
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ service: 'some-other-service' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  try {
    const stopped = await run(address.port, dir, 'stop');
    assert.notEqual(stopped.code, 0, stopped.output);
    assert.match(stopped.output, /incompatible|occupied/i);
    assert.equal(await responds(address.port), true, 'foreign listener must stay up');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

for (const scenario of ['old-service', 'schedule-error', 'supported', 'stalled'] as const) {
  test(`install pi verifies sync support and scheduling: ${scenario}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-install-sync-'));
    let scheduled = 0;
    const server = createServer(async (req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/status') {
        res.end(
          JSON.stringify({
            service: 'context-loom',
            protocolVersion: 1,
            pid: process.pid,
            dataDir: dir,
            ...(scenario !== 'old-service' && { capabilities: ['pi-session-sync-v1'] }),
          }),
        );
        return;
      }
      if (req.url === '/api/pi/sync' && req.method === 'POST') {
        scheduled++;
        let body = '';
        for await (const chunk of req) body += chunk;
        assert.deepEqual(JSON.parse(body), { mode: 'all' });
        if (scenario === 'stalled') return;
        res.statusCode = scenario === 'schedule-error' ? 503 : 202;
        res.end(JSON.stringify({ scheduled: scenario !== 'schedule-error' }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    try {
      const result = await run(address.port, dir, 'install', 'pi');
      assert.match(result.output, /pi extension:/);
      if (scenario === 'supported') {
        assert.equal(result.code, 0, result.output);
        assert.match(result.output, /pi history sync scheduled/i);
      } else {
        assert.notEqual(result.code, 0, result.output);
        assert.doesNotMatch(result.output, /pi history sync scheduled/i);
        assert.match(
          result.output,
          scenario === 'old-service' ? /restart/i : /unable to schedule pi history sync/i,
        );
      }
      assert.equal(scheduled, scenario === 'old-service' ? 0 : 1);
      assert.equal(
        await responds(address.port),
        true,
        'install must leave the existing service running',
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('shutdown waits for active responses and storage before completing', async () => {
  const { shutdownServer } = await import('../src/server-listen.ts');
  let finishResponse!: () => void;
  let finishStorage!: () => void;
  const storage = new Promise<void>((resolve) => {
    finishStorage = resolve;
  });
  const server = Object.assign(
    createServer((_req, res) => {
      finishResponse = () => res.end('done');
    }),
    { shutdown: () => storage },
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const response = fetch(`http://127.0.0.1:${address.port}/`);
  while (!finishResponse) await new Promise((resolve) => setTimeout(resolve, 5));
  let stopped = false;
  const closing = shutdownServer(server, 1000).then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stopped, false);
  finishResponse();
  assert.equal(await (await response).text(), 'done');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stopped, false);
  finishStorage();
  await closing;
});

test('shutdown reports timeout when storage cannot drain', async () => {
  const { shutdownServer } = await import('../src/server-listen.ts');
  const server = Object.assign(createServer(), { shutdown: () => new Promise<void>(() => {}) });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  await assert.rejects(shutdownServer(server, 25), /timed out.*records may be lost/i);
});
