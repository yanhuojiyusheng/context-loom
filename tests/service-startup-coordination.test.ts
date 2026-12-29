import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { localTransport } from '../src/local-fetch.ts';
import { ensureService } from '../src/service.ts';
import {
  coordinateServiceStart,
  parseLinuxProcStat,
  processAlive,
  processStart,
  sameAliveProcess,
} from '../src/service-startup.ts';

test('parseLinuxProcStat extracts state and start time even with spaces and parens in comm', () => {
  const fields = (state: string, start: string) =>
    [state, ...Array.from({ length: 18 }, (_, i) => String(i + 1)), start, '999'].join(' ');
  assert.deepEqual(parseLinuxProcStat(`42 (node (loom worker)) ${fields('S', '123456')}`), {
    state: 'S',
    start: '123456',
  });
  assert.deepEqual(parseLinuxProcStat(`42 (loom) ${fields('Z', '7890')}`), {
    state: 'Z',
    start: '7890',
  });
  assert.deepEqual(parseLinuxProcStat(`42 (loom) ${fields('X', '7890')}`), {
    state: 'X',
    start: '7890',
  });
  assert.equal(parseLinuxProcStat('malformed'), undefined);
  assert.equal(parseLinuxProcStat('42 (loom) S 1 2 3'), undefined);
});

test('processAlive and sameAliveProcess track live and invalid PIDs accurately', () => {
  assert.equal(processAlive(process.pid), true);
  assert.equal(processAlive(0), false);
  assert.equal(processAlive(-1), false);
  assert.equal(processAlive(1.5), false);
  assert.equal(processAlive(Number.NaN), false);
  if (process.platform === 'linux') {
    const start = processStart(process.pid);
    assert.ok(start);
    assert.equal(sameAliveProcess(process.pid, start), true);
    assert.equal(sameAliveProcess(process.pid, `${start}-different`), false);
  }
});

test('startup coordination yields for SQLite extended busy and locked errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-startup-busy-'));
  const baseUrl = 'http://127.0.0.1:1234';
  try {
    for (const error of [
      Object.assign(new Error('snapshot busy'), { errcode: 517 }),
      Object.assign(new Error('shared cache locked'), { errcode: 262 }),
      new Error('SQLITE_BUSY: another launcher'),
    ]) {
      assert.equal(
        await coordinateServiceStart(dir, baseUrl, async () => {
          throw error;
        }),
        undefined,
      );
    }
    const fatal = Object.assign(new Error('disk error'), { errcode: 10 });
    await assert.rejects(
      coordinateServiceStart(dir, baseUrl, async () => {
        throw fatal;
      }),
      (error) => error === fatal,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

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

test('independent pi processes share one service startup, including its not-ready interval', async (t) => {
  const fetch = localTransport.fetch;
  const expectNoPortShutdown = t.mock.method(
    localTransport,
    'fetch',
    (input: RequestInfo | URL, init?: RequestInit) => {
      assert(!String(input).endsWith('/stop'), 'cleanup must not stop a process by port');
      return fetch(input, init);
    },
  );
  const kill = process.kill;
  const expectNoSignal = t.mock.method(
    process,
    'kill',
    (pid: number, signal?: NodeJS.Signals | number) => {
      assert.equal(signal, 0, 'cleanup must not signal a PID recorded by the fixture');
      return kill(pid, signal);
    },
  );
  const dir = await mkdtemp(join(tmpdir(), 'loom-concurrent-start-'));
  const reservation = createServer();
  const baseUrl = await listen(reservation);
  const cliPath = join(dir, 'fixture.mjs');
  const launches = join(dir, 'launches.jsonl');
  await writeFile(
    cliPath,
    `
import { appendFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
setInterval(() => { if (!existsSync(${JSON.stringify(dir)})) process.exit(0); }, 50).unref();
appendFileSync(${JSON.stringify(launches)}, JSON.stringify({pid:process.pid})+'\\n');
let ready = false;
const server = createServer((_req,res) => {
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
  let fixturePid: number | undefined;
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
    fixturePid = results[0];
    const started = (await readFile(launches, 'utf8')).trim().split('\n');
    assert.equal(
      started.length,
      1,
      'only the owner of the startup coordination may launch a process',
    );
  } finally {
    // The detached fixture watches its own temporary directory and exits when it is removed.
    await rm(dir, { recursive: true, force: true });
    assert.equal(expectNoPortShutdown.mock.callCount(), 0);
    assert.equal(expectNoSignal.mock.callCount(), 0);
    expectNoSignal.mock.restore();
    if (fixturePid && Number.isSafeInteger(fixturePid) && fixturePid > 0) {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && processAlive(fixturePid)) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  }
});

/** A managed child that waits for a gate, then runs the real foreground server. */
async function gatedServerFixture(
  dir: string,
): Promise<{ cliPath: string; spawned: string; go: string }> {
  const cliPath = join(dir, 'gated-serve.mjs');
  const spawned = join(dir, 'spawned');
  const go = join(dir, 'go');
  const main = new URL('../src/server-main.ts', import.meta.url).href;
  await writeFile(
    cliPath,
    `import { writeFileSync, existsSync } from 'node:fs';
setInterval(() => { if (!existsSync(${JSON.stringify(cliPath)})) process.exit(0); }, 50).unref();
writeFileSync(${JSON.stringify(spawned)}, String(process.pid));
while (!existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 20));
await import(${JSON.stringify(main)});
`,
  );
  return { cliPath, spawned, go };
}

async function waitForFile(path: string): Promise<string> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      return await readFile(path, 'utf8');
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error(`timed out waiting for ${path}`);
}

async function waitForExit(pid: number | undefined): Promise<void> {
  if (!pid || !Number.isSafeInteger(pid) || pid < 1) return;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && processAlive(pid)) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (processAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already exited */
    }
    const killDeadline = Date.now() + 1000;
    while (Date.now() < killDeadline && processAlive(pid)) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

const maxPortRaceAttempts = 5;

function isAddressInUse(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'EADDRINUSE';
}

test('a managed child that loses the bind race reports bind, not a generic probe failure', async () => {
  for (let attempt = 1; ; attempt += 1) {
    const dir = await mkdtemp(join(tmpdir(), 'loom-ipc-bind-'));
    const dataDir = join(dir, 'data');
    const { cliPath, spawned, go } = await gatedServerFixture(dir);
    let foreign: Server | undefined;
    let childPid: number | undefined;
    let pending: ReturnType<typeof ensureService> | undefined;
    try {
      const port = await freePortPort();
      pending = ensureService({ baseUrl: `http://127.0.0.1:${port}`, dataDir, cliPath });
      void pending.catch(() => undefined);
      childPid = Number((await waitForFile(spawned)).trim());
      // The child passed its own pre-checks; only now does another program take the port. Its probe
      // will therefore see a foreign identity, while the child knows the real EADDRINUSE.
      foreign = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ service: 'something-else' }));
      });
      await listenOn(foreign, port);
      await writeFile(go, 'go');
      await assert.rejects(pending, /did not become ready/u);
      const events = (await readFile(join(dataDir, 'startup.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.equal(events.length, 1, JSON.stringify(events));
      const [event] = events;
      assert.equal(event?.event, 'startup_failed');
      assert.equal(event?.stage, 'bind');
      assert.equal(event?.reason, 'port_occupied');
      assert.equal(event?.childPid, childPid);
      assert.equal(typeof event?.outputOffset, 'number');
      assert.deepEqual(event?.error, { code: 'EADDRINUSE' });
      // The child never got as far as storage; the startup coordinator may have left its own file.
      assert.equal(existsSync(join(dataDir, 'loom.sqlite')), false);
      assert.equal(existsSync(join(dataDir, '.loom-lock.sqlite')), false);
      return;
    } catch (error) {
      // The port returned by freePortPort can be claimed by a concurrent test before listenOn.
      if (attempt < maxPortRaceAttempts && isAddressInUse(error)) continue;
      throw error;
    } finally {
      // End the lifetime of this fixture before releasing the contested port.
      await rm(cliPath, { force: true });
      await pending?.catch(() => undefined);
      await waitForExit(childPid);
      if (foreign?.listening) await close(foreign);
      await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  }
});

test('a healthy matching listener that wins the race is reused without a spawned-ready event', async () => {
  for (let attempt = 1; ; attempt += 1) {
    const dir = await mkdtemp(join(tmpdir(), 'loom-ipc-reuse-'));
    const dataDir = join(dir, 'data');
    const { cliPath, spawned, go } = await gatedServerFixture(dir);
    let winner: Server | undefined;
    let childPid: number | undefined;
    let pending: ReturnType<typeof ensureService> | undefined;
    try {
      const port = await freePortPort();
      pending = ensureService({ baseUrl: `http://127.0.0.1:${port}`, dataDir, cliPath });
      void pending.catch(() => undefined);
      childPid = Number((await waitForFile(spawned)).trim());
      winner = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ service: 'context-loom', protocolVersion: 1, pid: 4242, dataDir }),
        );
      });
      await listenOn(winner, port);
      await writeFile(go, 'go');
      const info = await pending;
      assert.equal(info.pid, 4242);
      // The winner is not the child this call spawned, so it must not be claimed as our ready.
      const log = join(dataDir, 'startup.jsonl');
      const events = existsSync(log)
        ? (await readFile(log, 'utf8'))
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
        : [];
      assert.equal(
        events.filter((event) => event.event === 'startup_ready').length,
        0,
        JSON.stringify(events),
      );
      return;
    } catch (error) {
      if (attempt < maxPortRaceAttempts && isAddressInUse(error)) continue;
      throw error;
    } finally {
      await rm(cliPath, { force: true });
      await pending?.catch(() => undefined);
      await waitForExit(childPid);
      if (winner?.listening) await close(winner);
      await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  }
});

async function freePortPort(): Promise<number> {
  const probe = createServer();
  const base = await listen(probe);
  const port = Number(new URL(base).port);
  await close(probe);
  return port;
}

test('startup coordination ignores a future started_at timestamp after a backward clock step', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-startup-clock-back-'));
  const baseUrl = 'http://127.0.0.1:18999';
  const realNow = Date.now;
  try {
    // Record a dead PID with a started_at timestamp 60s in the future.
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dir, '.service-start.sqlite'));
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS starts (
          base_url TEXT PRIMARY KEY, pid INTEGER NOT NULL, process_start TEXT,
          started_at INTEGER NOT NULL, log_start INTEGER NOT NULL
        );
      `);
      db.prepare('INSERT INTO starts VALUES (?, ?, ?, ?, ?)').run(
        baseUrl,
        999999999,
        null,
        realNow() + 60_000,
        0,
      );
    } finally {
      db.close();
    }
    let launched = false;
    const result = await coordinateServiceStart(dir, baseUrl, async () => {
      launched = true;
      return { pid: process.pid, logStart: 42 };
    });
    assert.equal(launched, true);
    assert.deepEqual(result, { pid: process.pid, logStart: 42 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function listenOn(server: Server, port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
}
