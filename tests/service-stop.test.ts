import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { shutdownTokenPath, stopService } from '../src/service.ts';
import { coordinateServiceStart } from '../src/service-startup.ts';

function startRow(dir: string, baseUrl: string) {
  using db = new DatabaseSync(join(dir, '.service-start.sqlite'), { readOnly: true });
  return db.prepare('SELECT pid, started_at FROM starts WHERE base_url = ?').get(baseUrl);
}

for (const result of ['late', 'missing', 'failed'] as const) {
  test(`stop distinguishes a ${result} shutdown result`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-stop-result-'));
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const server = createServer();
    let writeResult: Promise<void> | undefined;
    try {
      await once(child, 'exit');
      const pid = child.pid;
      assert.ok(pid);
      const resultPath = join(dir, `.shutdown-${pid}`);
      await writeFile(shutdownTokenPath(dir), 'fixture-token');
      server.on('request', (req, res) => {
        if (req.url === '/api/shutdown') {
          assert.equal(req.headers['x-loom-shutdown'], 'fixture-token');
          if (result === 'late') {
            writeResult = new Promise<void>((resolve) => setTimeout(resolve, 125)).then(() =>
              writeFile(resultPath, 'ok'),
            );
          } else if (result === 'failed') {
            writeResult = writeFile(resultPath, 'fixture flush failed');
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
      const stopping = stopService({ baseUrl });
      if (result === 'late') {
        assert.equal((await stopping)?.pid, pid);
      } else if (result === 'missing') {
        await assert.rejects(stopping, (error: Error) => {
          assert.match(error.message, /stopped.*shutdown result.*unknown/i);
          assert.doesNotMatch(error.message, /records may be lost/i);
          return true;
        });
      } else {
        await assert.rejects(stopping, /Loom shutdown failed: fixture flush failed/);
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
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('stop preserves the cooldown until the child exits and the listener releases the port', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-stop-busy-port-'));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const exited = once(child, 'exit');
  const asked = Promise.withResolvers<void>();
  const checkedPort = Promise.withResolvers<void>();
  let portChecks = 0;
  let childExited = false;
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
          starting: childExited,
        }),
      );
    }
  });
  server.on('connection', () => {
    if (childExited && ++portChecks === 2) checkedPort.resolve();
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
    stopping = stopService({ baseUrl });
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
    childExited = true;
    await Promise.race([
      checkedPort.promise,
      delay(2000, undefined, { ref: false }).then(() =>
        assert.fail('stopped before confirming the port'),
      ),
    ]);
    assert.deepEqual(startRow(dir, baseUrl), original, 'a new listener still holds the port');
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    assert.equal((await stopping)?.pid, pid);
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
