import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { shutdownTokenPath, stopService } from '../src/service.ts';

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
      const stopping = stopService({ baseUrl: `http://127.0.0.1:${address.port}` });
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
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await writeResult;
      await rm(dir, { recursive: true, force: true });
    }
  });
}
