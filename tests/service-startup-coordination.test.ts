import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ensureService } from '../src/service.ts';

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test('a slow bound service is awaited without launching another process', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-slow-start-'));
  const server = createServer((_req, res) => {
    setTimeout(() => {
      if (!res.destroyed)
        res.end(
          JSON.stringify({
            service: 'context-loom',
            protocolVersion: 1,
            pid: process.pid,
            dataDir: dir,
          }),
        );
    }, 1000).unref();
  });
  const baseUrl = await listen(server);
  try {
    const info = await ensureService({
      baseUrl,
      dataDir: dir,
      cliPath: join(dir, 'must-not-be-launched.mjs'),
    });
    assert.equal(info.pid, process.pid);
  } finally {
    await close(server);
    await rm(dir, { recursive: true, force: true });
  }
});

test('independent pi processes share one service startup, including its not-ready interval', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-concurrent-start-'));
  const reservation = createServer();
  const baseUrl = await listen(reservation);
  const cliPath = join(dir, 'fixture.mjs');
  const launches = join(dir, 'launches.jsonl');
  await writeFile(
    cliPath,
    `
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
appendFileSync(${JSON.stringify(launches)}, JSON.stringify({pid:process.pid})+'\\n');
let ready = false;
const server = createServer((req,res) => {
  if(req.url === '/stop') { res.end('ok'); server.closeAllConnections(); server.close(()=>process.exit(0)); return; }
  res.writeHead(ready ? 200 : 503, {'content-type':'application/json'});
  res.end(JSON.stringify({service:'context-loom', protocolVersion:1, pid:process.pid, dataDir:process.env.LOOM_DATA_DIR, ...(!ready && {starting:true})}));
});
server.on('error',error=>{ console.error(error); process.exit(1); });
setTimeout(()=>server.listen(Number(new URL(process.env.LOOM_URL).port),'127.0.0.1'),200);
setTimeout(()=>{ready=true;},1000);
`,
  );
  const moduleUrl = pathToFileURL(join(import.meta.dirname, '..', 'src', 'service.ts')).href;
  const script = `import {ensureService} from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(await ensureService(${JSON.stringify({ baseUrl, dataDir: dir, cliPath })})));`;
  await close(reservation);
  try {
    const results = await Promise.all(
      Array.from(
        { length: 6 },
        () =>
          new Promise<number>((resolve, reject) => {
            const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            let output = '';
            let errors = '';
            child.stdout.on('data', (part) => {
              output += part;
            });
            child.stderr.on('data', (part) => {
              errors += part;
            });
            child.on('error', reject);
            child.on('exit', (code) => {
              if (code !== 0) reject(new Error(errors));
              else resolve((JSON.parse(output) as { pid: number }).pid);
            });
          }),
      ),
    );
    assert.equal(new Set(results).size, 1);
    const started = (await readFile(launches, 'utf8')).trim().split('\n');
    assert.equal(
      started.length,
      1,
      'only the owner of the startup coordination may launch a process',
    );
  } finally {
    await fetch(`${baseUrl}/stop`, { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
    const lines = await readFile(launches, 'utf8').catch(() => '');
    for (const line of lines.trim().split('\n').filter(Boolean)) {
      try {
        process.kill((JSON.parse(line) as { pid: number }).pid, 'SIGTERM');
      } catch {}
    }
    await rm(dir, { recursive: true, force: true });
  }
});
