import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { localTransport } from '../src/local-fetch.ts';
import {
  findService,
  findServiceForOffline,
  shutdownTokenPath,
  stopService,
} from '../src/service.ts';

const blockedStatusDelayMs = 1200;

async function withDelayedService(
  respond: (res: import('node:http').ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const readyAt = performance.now() + blockedStatusDelayMs;
  const server = createServer((_req, res) => {
    const wait = Math.max(0, readyAt - performance.now());
    setTimeout(() => respond(res), wait);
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

test('a timed-out status probe retries briefly instead of reporting a running service as absent', async () => {
  await withDelayedService(
    (res) => {
      const dataDir = join(tmpdir(), 'fixture-data');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          service: 'context-loom',
          protocolVersion: 1,
          pid: process.pid,
          dataDir,
        }),
      );
    },
    async (baseUrl) => {
      const info = await findService(baseUrl);
      assert.equal(info?.service, 'context-loom');
      assert.equal(info?.pid, process.pid);
      assert.equal(await findServiceForOffline(baseUrl).then((found) => found?.pid), process.pid);
    },
  );
});

test('a delayed probe still rejects a foreign listener after retrying', async () => {
  await withDelayedService(
    (res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ service: 'other' }));
    },
    async (baseUrl) => {
      await assert.rejects(
        () => findService(baseUrl),
        (error: unknown) => (error as { code?: string }).code === 'LOOM_PORT_OCCUPIED',
      );
      assert.equal(await findServiceForOffline(baseUrl), null);
    },
  );
});

test('stopService retries a timed-out status probe and stops the running service', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-probe-timeout-stop-'));
  const token = 'fixture-token';
  await writeFile(shutdownTokenPath(dir), token);
  const script = `
    const http = require('node:http');
    const fs = require('node:fs');
    const path = require('node:path');
    const [dataDir, token] = process.argv.slice(1);
    const readyAt = Date.now() + ${blockedStatusDelayMs};
    const server = http.createServer((req, res) => {
      if (req.url === '/api/shutdown') {
        const accepted = req.headers['x-loom-shutdown'] === token &&
          req.headers['x-loom-pid'] === String(process.pid);
        if (!accepted) {
          res.writeHead(403);
          res.end();
          return;
        }
        res.writeHead(200);
        res.end('ok', () => {
          fs.writeFileSync(path.join(dataDir, '.shutdown-' + process.pid), 'ok');
          server.close(() => process.exit(0));
        });
        return;
      }
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ service: 'context-loom', protocolVersion: 1,
          pid: process.pid, dataDir }));
      }, Math.max(0, readyAt - Date.now()));
    });
    server.listen(0, '127.0.0.1', () => process.send(server.address().port));
  `;
  const child = spawn(process.execPath, ['-e', script, dir, token], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  try {
    const [port] = await Promise.race([
      once(child, 'message'),
      exited.then(() => assert.fail('fixture listener exited before binding')),
    ]);
    assert.equal(typeof port, 'number');
    const baseUrl = `http://127.0.0.1:${port}`;
    const stopped = await stopService({ baseUrl, dataDir: dir });
    assert.equal(stopped?.pid, child.pid);
    assert.deepEqual(stopped?.receipt, { status: 'confirmed' });
    assert.deepEqual(await exited, [0, null]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited.catch(() => undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('fast paths stay immediate: refused port and clear foreign listener are not retried', async () => {
  const reservation = createServer();
  await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));

  const started = performance.now();
  assert.equal(await findService(`http://127.0.0.1:${port}`), null);
  assert.ok(performance.now() - started < 500, 'a refused connection must not wait for retries');

  const foreign = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ service: 'other' }));
  });
  await new Promise<void>((resolve) => foreign.listen(0, '127.0.0.1', resolve));
  const foreignUrl = `http://127.0.0.1:${(foreign.address() as AddressInfo).port}`;
  try {
    const probeStarted = performance.now();
    await assert.rejects(
      () => findService(foreignUrl),
      (error: unknown) => (error as { code?: string }).code === 'LOOM_PORT_OCCUPIED',
    );
    assert.ok(
      performance.now() - probeStarted < 500,
      'an explicit foreign listener must not wait for retries',
    );
  } finally {
    foreign.closeAllConnections();
    await new Promise<void>((resolve) => foreign.close(() => resolve()));
  }
});

test('a timed-out status probe without a local listener is not retried', async (t) => {
  const reservation = createServer();
  await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));

  let calls = 0;
  t.mock.method(localTransport, 'fetch', (_input: string | URL | Request, init?: RequestInit) => {
    calls++;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener(
        'abort',
        () => reject(init.signal?.reason ?? new Error('aborted')),
        { once: true },
      );
    });
  });

  assert.equal(await findService(`http://127.0.0.1:${port}`), null);
  assert.equal(calls, 1, 'a port with no listener must not be retried after a timeout');
});

test('an explicit probe timeout is honored without retrying', async () => {
  const server = createServer(() => {
    /* never respond */
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const started = performance.now();
    assert.equal(await findService(baseUrl, 150), null);
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= 100 && elapsed < 800, `explicit timeout took ${Math.round(elapsed)}ms`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
