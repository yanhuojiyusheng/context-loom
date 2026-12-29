import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { directoryKey } from '../src/diagnostic-log.ts';
import { shortLine } from '../src/diagnostic-view.ts';
import { findService, stopService } from '../src/service.ts';
import { processAlive } from '../src/service-startup.ts';
import { Storage, verifyBackup } from '../src/storage.ts';
import { schema10Ddl } from './storage-migration-fixture.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const LAUNCHER = fileURLToPath(new URL('../bin/loom.js', import.meta.url));

test('launcher propagates a child terminated by a signal', {
  skip: process.platform === 'win32',
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-launcher-'));
  try {
    const preload = join(dir, 'signal.mjs');
    await writeFile(
      preload,
      `if (process.argv[1]?.endsWith('/src/cli.ts')) process.kill(process.pid, 'SIGTERM');\n`,
    );
    const child = spawn(process.execPath, [LAUNCHER, 'status'], {
      env: { ...process.env, NODE_OPTIONS: `--import=${preload}` },
      stdio: 'ignore',
    });
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      },
    );
    assert.deepEqual(result, { code: null, signal: 'SIGTERM' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('launcher forwards a signal sent only to its parent PID and waits for graceful shutdown', {
  skip: process.platform === 'win32',
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-launcher-signal-'));
  const base = `http://127.0.0.1:${await freePort()}`;
  const child = spawn(process.execPath, [LAUNCHER, 'serve'], {
    env: { ...process.env, HOME: dir, LOOM_URL: base, LOOM_DATA_DIR: dir },
    stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  const token = join(dir, '.shutdown-token');
  let servicePid: number | undefined;
  try {
    const tokenDeadline = Date.now() + 15000;
    while (!existsSync(token) && Date.now() < tokenDeadline)
      await new Promise((resolve) => setTimeout(resolve, 25));
    assert.ok(existsSync(token));
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.dataDir, dir);
    assert.notEqual(status.pid, child.pid);
    servicePid = Number(status.pid);
    child.kill('SIGTERM');
    assert.deepEqual(await exited, [0, null]);
    assert.equal(await readFile(join(dir, `.shutdown-${servicePid}`), 'utf8'), 'ok');
    await assert.rejects(fetch(`${base}/api/status`));
    assert.throws(() => process.kill(servicePid as number, 0), { code: 'ESRCH' });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
    if (servicePid !== undefined)
      await stopService({ baseUrl: base, dataDir: dir, expectedPid: servicePid });
    await rm(dir, { recursive: true, force: true });
  }
});

test('logs --raw follows configured and fallback logs through creation and rotation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-logs-'));
  const dataDir = join(dir, 'custom data');
  const recording = join(dataDir, 'recording.jsonl');
  await mkdir(dataDir);
  await writeFile(recording, `older-than-window\n${'previous-record\n'.repeat(19)}latest-record\n`);
  await writeFile(join(dataDir, 'service.log'), 'service-output\n');
  await writeFile(join(dir, '.context-loom-startup.jsonl'), 'fallback-startup\n');
  const child = spawn(process.execPath, [CLI, 'logs', '--raw'], {
    env: {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      LOOM_DATA_DIR: dataDir,
      LOOM_URL: 'invalid-url',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 12000,
  });
  const closed = once(child, 'close');
  const chunks = child.stdout[Symbol.asyncIterator]();
  let output = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const waitFor = async (line: string) => {
    while (!output.includes(`${line}\n`)) {
      const chunk = await chunks.next();
      assert.ok(!chunk.done, `logs exited before ${line}: ${stderr}`);
      output += chunk.value;
    }
  };
  try {
    await waitFor('fallback-startup');
    assert.match(output, /latest-record\n/);
    assert.match(output, /service-output\n/);
    assert.doesNotMatch(output, /older-than-window/);
    await appendFile(recording, 'live-record\n');
    await waitFor('live-record');
    await writeFile(join(dataDir, 'startup.jsonl'), 'created-startup\n');
    await waitFor('created-startup');
    await rename(recording, `${recording}.1`);
    await writeFile(recording, `${'rotated-record\n'.repeat(40)}rotation-end\n`);
    await waitFor('rotation-end');
    assert.equal(output.match(/rotated-record\n/g)?.length, 40);
    assert.equal(output.match(/live-record\n/g)?.length, 1);
    await writeFile(recording, 'truncated-record\n');
    await waitFor('truncated-record');
  } finally {
    child.kill();
    await closed;
    await rm(dir, { recursive: true, force: true });
  }
});

/** Reads newline-delimited diagnostic events from a log file, tolerating a missing file. */
async function readEvents(path: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(path, 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function assertNoReadyEvent(dataDir: string): Promise<void> {
  for (const path of [
    join(dataDir, 'startup.jsonl'),
    join(dataDir, '.context-loom-startup.jsonl'),
  ]) {
    const events = await readEvents(path).catch(() => []);
    assert.equal(
      events.filter((event) => event.event === 'startup_ready').length,
      0,
      `unexpected startup_ready in ${path}`,
    );
  }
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

async function reserveUnavailablePort() {
  const server = createServer((_req, res) => res.destroy());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

function run(
  port: number,
  dataDir: string,
  ...args: string[]
): Promise<{ code: number | null; output: string }> {
  return runWithHome(port, dataDir, undefined, ...args);
}

function runWithHome(
  port: number,
  dataDir: string,
  home: string | undefined,
  ...rest: Array<string | Record<string, string>>
): Promise<{ code: number | null; output: string }> {
  // A trailing object overrides the generated environment (invalid port/address fixtures).
  const override = typeof rest.at(-1) === 'object' ? (rest.pop() as Record<string, string>) : {};
  const args = rest as string[];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: {
        ...process.env,
        ...(home === undefined ? {} : { HOME: home, USERPROFILE: home }),
        LOOM_PORT: String(port),
        LOOM_DATA_DIR: dataDir,
        LOOM_URL: `http://127.0.0.1:${port}`,
        ...override,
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

async function stopTestService(port: number, dir: string, expectedPid?: number): Promise<void> {
  if (expectedPid !== undefined)
    await stopService({ baseUrl: `http://127.0.0.1:${port}`, dataDir: dir, expectedPid });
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
    assert.equal(processAlive(pid as number), false, 'stopped service process must not stay alive');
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
    await stopTestService(port, dir, pid);
    await rm(dir, { recursive: true, force: true });
  }
});

test('a migrated database can be browsed and rolled back by the CLI', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-rollback-cli-'));
  const port = await freePort();
  const path = join(dir, 'loom.sqlite');
  const base = `http://127.0.0.1:${port}`;
  let pid: number | undefined;
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(schema10Ddl);
    legacy.exec(`PRAGMA user_version=10;
      INSERT INTO records(id, session_id, created_at, status, summary, request, forwarded_request, response)
      VALUES ('old', 'old-session', '2026-11-01', 'complete', '{}', '[]', '[]', '{"answer":"original"}'),
             ('00000000-0000-4000-8000-000000000002', 'old-session', '2026-11-02', 'in_progress', '{}', '[]', '[]', NULL);`);
    legacy.close();
    const migrate = await run(port, dir, 'storage', 'migrate', '--confirm');
    assert.equal(migrate.code, 0, migrate.output);
    const started = await run(port, dir, 'start');
    assert.equal(started.code, 0, started.output);
    pid = pidOf(started.output);
    const detail = await fetch(`${base}/api/requests/00000000-0000-4000-8000-000000000002`, {
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(detail.status, 200);
    const interrupted = await detail.json();
    assert.equal(interrupted.state, 'interrupted');
    assert.equal(interrupted.error, 'Interrupted by restart');
    const deadline = Date.now() + 10_000;
    for (;;) {
      const response = await fetch(`${base}/api/home/sessions?format=summary`, {
        signal: AbortSignal.timeout(3000),
      });
      assert.equal(response.status, 200);
      const result = (await response.json()) as { rows: { sessionId: string }[] };
      if (result.rows.some((row) => row.sessionId === 'old-session')) break;
      assert.ok(Date.now() < deadline, 'the homepage never indexed the migrated session');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const stopped = await run(port, dir, 'stop');
    assert.equal(stopped.code, 0, stopped.output);
    assert.match(stopped.output, new RegExp(`stopped · pid ${pid} · port ${port}`));
    pid = undefined;
    await assert.rejects(fetch(`${base}/api/status`, { signal: AbortSignal.timeout(500) }));
    const rollback = await run(port, dir, 'storage', 'rollback', '--confirm');
    assert.equal(rollback.code, 0, rollback.output);
    const restored = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(restored.prepare('PRAGMA user_version').get()?.user_version, 10);
      assert.equal(
        restored.prepare("SELECT response FROM records WHERE id='old'").get()?.response,
        '{"answer":"original"}',
      );
      const unfinished = restored
        .prepare(
          "SELECT status, error, response FROM records WHERE id='00000000-0000-4000-8000-000000000002'",
        )
        .get();
      assert.deepEqual({ ...unfinished }, { status: 'in_progress', error: null, response: null });
    } finally {
      restored.close();
    }
  } finally {
    await stopTestService(port, dir, pid);
    await rm(dir, { recursive: true, force: true });
  }
});

for (const change of ['new write', 'database damage'] as const) {
  test(`CLI refuses rollback after ${change} and preserves both databases`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-rollback-refused-'));
    const port = await freePort();
    const path = join(dir, 'loom.sqlite');
    try {
      {
        using legacy = new DatabaseSync(path);
        legacy.exec(schema10Ddl);
        legacy.exec(`PRAGMA user_version=10;
          INSERT INTO records(id, created_at, status, summary, request, forwarded_request)
          VALUES ('old', '2026-11-01', 'complete', '{}', '[]', '[]');`);
      }
      const migrate = await runWithHome(port, dir, dir, 'storage', 'migrate', '--confirm');
      assert.equal(migrate.code, 0, migrate.output);
      const receiptPath = join(dir, '.loom-migration-last.json');
      const receipt = await readFile(receiptPath, 'utf8');
      const backupPath = join(dir, (JSON.parse(receipt) as { backup: string }).backup);
      const backup = await readFile(backupPath);
      if (change === 'new write') {
        const storage = new Storage(path);
        try {
          storage.create({ id: 'new-write', createdAt: '2026-11-03', request: { messages: [] } });
        } finally {
          storage.close();
        }
      } else {
        const bytes = await readFile(path);
        bytes[100] = 0; // Invalidate the first btree page, after the SQLite header.
        await writeFile(path, bytes);
      }
      const active = await readFile(path);
      const refused = await runWithHome(port, dir, dir, 'storage', 'rollback', '--confirm');
      assert.equal(refused.code, 1, refused.output);
      assert.match(
        refused.output,
        change === 'new write' ? /changed.*new writes/i : /malformed|integrity|corrupt/i,
      );
      assert.deepEqual(await readFile(path), active);
      assert.deepEqual(await readFile(backupPath), backup);
      assert.equal(await readFile(receiptPath, 'utf8'), receipt);
      if (change === 'new write') {
        using kept = new DatabaseSync(path, { readOnly: true });
        assert.equal(
          kept.prepare("SELECT id FROM records WHERE id='new-write'").get()?.id,
          'new-write',
        );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('restart stops the old process before starting a new one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-cmd-'));
  const port = await freePort();
  let pid: number | undefined;
  try {
    const started = await run(port, dir, 'start');
    assert.equal(started.code, 0, started.output);
    const first = pidOf(started.output);
    pid = first;

    const restarted = await run(port, dir, 'restart');
    assert.equal(restarted.code, 0, restarted.output);
    pid = pidOf(restarted.output);
    assert.match(restarted.output, new RegExp(`stopped · pid ${first} · port ${port}`));
    assert.match(restarted.output, /restarted/);
    assert.notEqual(pid, first);
    assert.equal(processAlive(first), false, 'previous service process must not stay alive');
    assert.equal(await responds(port), true);
  } finally {
    await stopTestService(port, dir, pid);
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI fixture cleanup refuses a managed replacement already on the same port and directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-cleanup-replaced-'));
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let expectedPid: number | undefined;
  try {
    const original = await run(port, dir, 'start');
    assert.equal(original.code, 0, original.output);
    const originalPid = pidOf(original.output);
    expectedPid = originalPid;
    assert.equal((await stopService({ baseUrl, dataDir: dir, expectedPid }))?.pid, originalPid);

    const replacement = await run(port, dir, 'start');
    assert.equal(replacement.code, 0, replacement.output);
    const replacementPid = pidOf(replacement.output);
    expectedPid = replacementPid;
    assert.notEqual(replacementPid, originalPid);
    await assert.rejects(stopTestService(port, dir, originalPid), /expected pid/i);
    assert.equal((await findService(baseUrl))?.pid, replacementPid);
  } finally {
    if (expectedPid !== undefined) await stopService({ baseUrl, dataDir: dir, expectedPid });
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI stop authenticates an independently launched foreground service', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-stop-foreground-'));
  const port = await freePort();
  const child = spawn(process.execPath, [CLI, 'serve'], {
    env: {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      LOOM_URL: `http://127.0.0.1:${port}`,
      LOOM_DATA_DIR: dir,
    },
    stdio: 'ignore',
  });
  const exited = once(child, 'exit');
  try {
    // A loaded machine can take seconds to boot the child; wait for both the listener and
    // its token instead of a fixed budget, and fail fast only if it actually exited.
    const token = join(dir, '.shutdown-token');
    for (let attempt = 0; attempt < 3000 && !existsSync(token); attempt++) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(
      existsSync(token),
      `serve did not publish its shutdown token (exit ${child.exitCode})`,
    );
    assert.equal(existsSync(join(dir, '.service-start.sqlite')), false);
    const stopped = await run(port, dir, 'stop');
    assert.equal(stopped.code, 0, stopped.output);
    assert.match(stopped.output, new RegExp(`stopped · pid ${child.pid} · port ${port}`));
    assert.doesNotMatch(stopped.output, /receipt unavailable/);
    assert.deepEqual(await exited, [0, null]);
    assert.equal(await responds(port), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI stop falls back to a signal only for the recorded live managed identity', {
  skip: process.platform !== 'linux',
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-stop-owned-'));
  const port = await freePort();
  let expectedPid: number | undefined;
  try {
    const started = await run(port, dir, 'start');
    assert.equal(started.code, 0, started.output);
    const pid = pidOf(started.output);
    expectedPid = pid;
    await rm(join(dir, '.shutdown-token'));
    using starts = new DatabaseSync(join(dir, '.service-start.sqlite'));
    const original = starts.prepare('SELECT process_start FROM starts WHERE pid = ?').get(pid);
    assert.equal(typeof original?.process_start, 'string');
    const update = starts.prepare('UPDATE starts SET process_start = ? WHERE pid = ?');
    update.run('wrong-start-time', pid);
    try {
      const refused = await run(port, dir, 'stop');
      assert.equal(refused.code, 1, refused.output);
      assert.match(refused.output, /cannot verify shutdown identity/);
      assert.equal(await responds(port), true);
    } finally {
      update.run(original?.process_start ?? null, pid);
    }
    const stopped = await run(port, dir, 'stop');
    assert.equal(stopped.code, 0, stopped.output);
    assert.match(stopped.output, new RegExp(`stopped · pid ${pid} · port ${port}`));
    assert.doesNotMatch(stopped.output, /receipt unavailable/);
    assert.equal(await responds(port), false);
    assert.equal(
      starts.prepare('SELECT started_at FROM starts WHERE pid = ?').get(pid)?.started_at,
      0,
    );
    expectedPid = undefined;
  } finally {
    await stopTestService(port, dir, expectedPid);
    await rm(dir, { recursive: true, force: true });
  }
});

test('status reports a stopped service without starting one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-cmd-'));
  const reserved = await reserveUnavailablePort();
  const { port } = reserved;
  try {
    const status = await run(port, dir, 'status');
    assert.equal(status.code, 0, status.output);
    assert.match(status.output, new RegExp(`not running · port ${port}`));
    assert.equal(await responds(port), false, 'status must not start a service');
  } finally {
    await reserved.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('status reports data directory file sizes even when stopped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-size-'));
  const reserved = await reserveUnavailablePort();
  const { port } = reserved;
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
    await reserved.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('status reports unknown size when the data directory is missing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-size-missing-'));
  const reserved = await reserveUnavailablePort();
  const { port } = reserved;
  try {
    const status = await run(port, join(dir, 'missing'), 'status');
    assert.equal(status.code, 0, status.output);
    assert.match(status.output, /data size: unknown/);
  } finally {
    await reserved.close();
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

// 离线命令直接操作 record 数据库：每条记录必须有稳定的 id 与创建时间。
async function seedOffline(dataDir: string): Promise<void> {
  const storage = new Storage(join(dataDir, 'loom.sqlite'));
  const request = { model: 'test', messages: [{ role: 'user', content: 'hi' }] };
  const response = {
    complete: true,
    messages: [],
    usage: { prompt_tokens: 5, completion_tokens: 1 },
  };
  const summary = { complete: true, usage: { prompt_tokens: 5, completion_tokens: 1 } };
  const dates = ['2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', '2026-01-03T00:00:00Z'];
  const ids = ['old', 'new', 'pending'];
  for (const [index, id] of ids.entries()) {
    storage.create({
      id,
      sessionId: 'session',
      createdAt: dates[index] ?? '',
      request,
      summary: {},
    });
    if (id !== 'pending')
      storage.complete(id, { status: 'complete', response, rawResponse: '', summary });
  }
  storage.putPiSource({
    id: 'source',
    sessionId: 'session',
    path: join(dataDir, 'source.jsonl'),
    root: dataDir,
    identity: 'synthetic',
    status: 'available',
  });
  // 触发一次会话成本汇总，让清空快照这件事可验证。
  storage.listSessionCostTotals();
  storage.close();
}

test('prune previews the deletion count without rewriting the database and rejects invalid dates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-prune-'));
  const port = await freePort();
  try {
    await seedOffline(dir);
    const path = join(dir, 'loom.sqlite');
    {
      using db = new DatabaseSync(path);
      db.exec('DROP TABLE deleted_requests');
    }
    const before = await readFile(path);
    const preview = await run(port, dir, 'prune', '--keep', '1');
    assert.equal(preview.code, 0);
    assert.match(preview.output, /would delete 1 record\(s\).*1 in-progress retained.*--confirm/i);
    assert.match(preview.output, /0 existing deletion markers retained.*prevent.*reappearing/i);
    const datePreview = await run(port, dir, 'prune', '--before', '2026-01-02');
    assert.equal(datePreview.code, 0);
    assert.match(datePreview.output, /would delete 1 record\(s\)/i);
    for (const date of ['2024', '2023-02-29', '2024-02-31', '2024-02-29T24:00:00Z']) {
      const invalid = await run(port, dir, 'prune', '--before', date, '--confirm');
      assert.equal(invalid.code, 1);
      assert.match(invalid.output, /invalid date/i);
    }
    assert.deepEqual(await readFile(path), before);
    const both = await run(
      port,
      dir,
      'prune',
      '--keep',
      '1',
      '--before',
      '2026-01-02',
      '--confirm',
    );
    assert.equal(both.code, 1);
    assert.match(both.output, /exactly one/);
    const storage = new Storage(join(dir, 'loom.sqlite'));
    assert.equal(storage.list().length, 3);
    assert.equal(storage.listPiSources().length, 1);
    storage.close();
    const pruned = await run(port, dir, 'prune', '--keep', '1', '--confirm');
    assert.equal(pruned.code, 0);
    assert.match(pruned.output, /deleted 1 record\(s\).*1 in-progress retained/);
    assert.match(pruned.output, /1 deletion marker\(s\) retained.*prevent.*reappearing/i);
    const after = await readFile(path);
    const next = await run(port, dir, 'prune', '--keep', '0');
    assert.equal(next.code, 0);
    assert.match(next.output, /1 existing deletion markers retained/i);
    assert.deepEqual(await readFile(path), after);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('prune preview refuses an interrupted migration like the confirm path', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-prune-migration-'));
  const port = await freePort();
  try {
    await seedOffline(dir);
    const marker = join(dir, '.loom-migration.json');
    await writeFile(marker, '{}');
    const preview = await run(port, dir, 'prune', '--keep', '1');
    assert.equal(preview.code, 1, preview.output);
    assert.match(preview.output, /Incomplete storage migration.*storage recover/i);
    const confirmed = await run(port, dir, 'prune', '--keep', '1', '--confirm');
    assert.equal(confirmed.code, 1, confirmed.output);
    assert.match(confirmed.output, /Incomplete storage migration.*storage recover/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('prune keeps the newest and unfinished records, pi sources and fresh cost caches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-prune-ok-'));
  const port = await freePort();
  try {
    await seedOffline(dir);
    const storage = new Storage(join(dir, 'loom.sqlite'));
    const snapshot = storage.lastSessionCostTotals();
    assert.ok(snapshot, 'the seeded run leaves a cost snapshot');
    storage.close();
    const pruned = await run(port, dir, 'prune', '--keep', '1', '--confirm');
    assert.equal(pruned.code, 0);
    assert.match(pruned.output, /deleted 1 record\(s\).*1 in-progress retained/);
    const reopened = new Storage(join(dir, 'loom.sqlite'));
    assert.deepEqual(
      reopened
        .list()
        .map((record) => record.id)
        .sort(),
      ['new', 'pending'],
    );
    assert.equal(reopened.listPiSources().length, 1);
    // 删除后仍显示有时间标记的上次汇总，由后台更新其过期状态。
    assert.deepEqual(reopened.lastSessionCostTotals(), snapshot);
    assert.equal(reopened.homeOverviewSnapshot().stale, true);
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('prune --before removes only finished records older than the date', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-prune-before-'));
  const port = await freePort();
  try {
    await seedOffline(dir);
    const pruned = await run(port, dir, 'prune', '--before', '2026-01-02T00:00:00Z', '--confirm');
    assert.equal(pruned.code, 0);
    const storage = new Storage(join(dir, 'loom.sqlite'));
    assert.deepEqual(
      storage
        .list()
        .map((record) => record.id)
        .sort(),
      ['new', 'pending'],
    );
    storage.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('backup failure does not remove a target created while checking the service', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-backup-race-'));
  const target = join(dir, 'backup.sqlite');
  const database = new Storage(join(dir, 'loom.sqlite'));
  database.close();
  const server = createServer((_req, res) => {
    void writeFile(target, 'another process').then(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ service: 'context-loom', protocolVersion: 1, pid: 123, dataDir: dir }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  try {
    const result = await run(address.port, dir, 'backup', target);
    assert.equal(result.code, 1);
    assert.equal(await readFile(target, 'utf8'), 'another process');
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(dir, { recursive: true, force: true });
  }
});

test('backup writes a verifiable copy and refuses to overwrite it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-backup-'));
  const port = await freePort();
  const target = join(dir, 'backup.sqlite');
  try {
    await seedOffline(dir);
    const backup = await run(port, dir, 'backup', target);
    assert.equal(backup.code, 0);
    assert.match(backup.output, /integrity ok/);
    assert.equal(verifyBackup(target).integrity, 'ok');
    const copy = new Storage(target);
    assert.equal(copy.list().length, 3);
    assert.equal(copy.listPiSources().length, 1);
    copy.close();
    const again = await run(port, dir, 'backup', target);
    assert.equal(again.code, 1);
    assert.match(again.output, /already exists/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('offline commands refuse to touch a database owned by a running service', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-backup-live-'));
  const port = await freePort();
  let pid: number | undefined;
  try {
    await seedOffline(dir);
    const started = await run(port, dir, 'start');
    assert.equal(started.code, 0, started.output);
    pid = pidOf(started.output);
    const pruned = await run(port, dir, 'prune', '--keep', '1', '--confirm');
    assert.equal(pruned.code, 1);
    assert.match(pruned.output, /loom stop/);
    const backup = await run(port, dir, 'backup', join(dir, 'live.sqlite'));
    assert.equal(backup.code, 1);
    assert.match(backup.output, /loom stop/);
  } finally {
    await stopTestService(port, dir, pid);
    await rm(dir, { recursive: true, force: true });
  }
});

interface LogRun {
  output: string;
  stderr: string;
  done: () => Promise<number | null>;
}

/** Runs `loom logs` with an unusable LOOM_URL, so the command must work without any service. */
async function watchLogs(
  dir: string,
  dataDir: string,
  args: string[],
  until: (output: string) => boolean,
): Promise<LogRun> {
  const child = spawn(process.execPath, [CLI, 'logs', ...args], {
    env: {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      LOOM_DATA_DIR: dataDir,
      LOOM_URL: 'not-a-url',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const done = once(child, 'close').then(([code]) => code as number | null);
  const timer = setTimeout(() => child.kill(), 10_000);
  try {
    for await (const chunk of child.stdout) {
      output += chunk;
      if (until(output)) break;
    }
    assert(until(output), `loom logs did not produce the expected output: ${output}${stderr}`);
  } catch (error) {
    child.kill();
    await done;
    throw error;
  } finally {
    clearTimeout(timer);
  }
  return {
    get output() {
      return output;
    },
    get stderr() {
      return stderr;
    },
    done: async () => {
      child.kill();
      return done;
    },
  };
}

function countLines(output: string): number {
  return output === '' ? 0 : output.trimEnd().split('\n').length;
}

function diagnosticLines(count: number, start = 0): string {
  return Array.from({ length: count }, (_, index) => {
    const second = String(start + index).padStart(2, '0');
    return `${JSON.stringify({
      time: `2026-11-20T00:43:${second}.000Z`,
      event: 'write_failed',
      stage: 'request',
      reason: 'queue_max_items',
    })}\n`;
  }).join('');
}

test('logs shows the newest 20 diagnostics across files without a service', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-logs-view-'));
  const dataDir = join(dir, 'data');
  await mkdir(dataDir);
  try {
    await writeFile(join(dataDir, 'recording.jsonl'), diagnosticLines(25));
    await writeFile(
      join(dataDir, 'startup.jsonl'),
      `${JSON.stringify({ time: '2026-11-20T00:43:06.500Z', event: 'startup_failed', stage: 'probe', reason: 'port_occupied', port: 18900 })}\n`,
    );
    await writeFile(
      join(dir, '.context-loom-startup.jsonl'),
      `${JSON.stringify({ time: '2026-11-20T00:43:06.400Z', event: 'startup_ready' })}\n`,
    );
    const run = await watchLogs(dir, dataDir, [], (output) => countLines(output) >= 20);
    const code = await run.done();
    assert.equal(code, null);
    const lines = run.output.trimEnd().split('\n');
    assert.equal(lines.length, 20);
    // 27 candidates, newest 20 kept: both 06.x startup records survive, recording 00-06 does not.
    // The fallback file mixes data directories: without a directory key the line says so.
    assert.match(
      lines[0] ?? '',
      /startup {2}Local service ready {2}fallback log, data directory unknown$/u,
    );
    assert.match(
      lines[1] ?? '',
      /startup {2}Port 18900 is occupied by another service; Loom did not start \[probe\]$/u,
    );
    assert.doesNotMatch(run.output, /:43:0[0-6] WARN/u);
    assert.equal(run.output.match(/Write queue reached item limit/gu)?.length, 18);
    assert.match(run.stderr, /Following Loom diagnostics/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('logs --dir reads the selected directory and only its attributed fallback events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-logs-directory-'));
  const selected = join(dir, 'selected data');
  const configured = join(dir, 'configured');
  try {
    await mkdir(selected);
    await mkdir(configured);
    const event = (day: number, port: number, key?: string) =>
      `${JSON.stringify({
        time: new Date(2026, 10, day, 12).toISOString(),
        event: 'startup_failed',
        stage: 'probe',
        reason: 'port_occupied',
        port,
        directoryKey: key,
      })}\n`;
    await writeFile(join(selected, 'startup.jsonl'), event(19, 19901));
    await writeFile(join(configured, 'startup.jsonl'), event(19, 19902));
    await writeFile(
      join(dir, '.context-loom-startup.jsonl'),
      event(20, 19903, directoryKey(configured)) +
        event(20, 19904) +
        event(21, 19905, directoryKey(selected)),
    );
    const run = await watchLogs(dir, configured, ['--dir', '~/selected data'], (output) =>
      output.includes('Port 19905'),
    );
    await run.done();
    const lines = run.output.trimEnd().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0] ?? '', /^2026-11-19 12:00:00 .*Port 19901.*\[probe\]$/u);
    assert.match(lines[1] ?? '', /^2026-11-21 12:00:00 .*Port 19905.*\[probe\]$/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('logs filters by source, id and since before applying the default limit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-logs-filter-'));
  const dataDir = join(dir, 'data');
  await mkdir(dataDir);
  const record = '8c2ebcf2-264c-484b-9576-897ff5066629';
  const pi = '7fa1cb92-cc85-459a-a8b5-b8e8786f6c97';
  const now = Date.now();
  const at = (secondsAgo: number) => new Date(now - secondsAgo * 1000).toISOString();
  try {
    await writeFile(
      join(dataDir, 'recording.jsonl'),
      Array.from({ length: 31 }, (_, index) =>
        JSON.stringify({
          time: at(index === 30 ? 48 * 3600 : 60 - index),
          event: 'write_failed',
          stage: 'request',
          reason: 'queue_max_items',
          ...(index === 3 ? { recordId: record } : {}),
          ...(index === 4 ? { piRequestId: pi } : {}),
        }),
      )
        .map((line) => `${line}\n`)
        .join(''),
    );
    await writeFile(
      join(dataDir, 'startup.jsonl'),
      `${JSON.stringify({ time: at(55), event: 'startup_failed', stage: 'bind', reason: 'port_occupied', port: 18900 })}\n`,
    );
    const bySource = await watchLogs(dir, dataDir, ['--source', 'startup'], (output) =>
      output.includes('Port 18900 is occupied by another service'),
    );
    await bySource.done();
    assert.equal(bySource.output.trimEnd().split('\n').length, 1);
    assert.match(
      bySource.output,
      /startup {2}Port 18900 is occupied by another service; Loom did not start \[bind\]/u,
    );

    const recording = await watchLogs(
      dir,
      dataDir,
      ['--source', 'recording'],
      (output) => countLines(output) >= 20,
    );
    await recording.done();
    assert.equal(countLines(recording.output), 20);

    for (const id of [record, pi]) {
      const byId = await watchLogs(dir, dataDir, ['--id', id], (output) => output.includes(id));
      await byId.done();
      assert.equal(byId.output.trimEnd().split('\n').length, 1);
      assert.match(
        byId.output.trimEnd(),
        new RegExp(`${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'u'),
      );
    }

    // --since keeps every match inside the window, not just the default 20.
    const since = await watchLogs(
      dir,
      dataDir,
      ['--since', '1d'],
      (output) => countLines(output) >= 31,
    );
    await since.done();
    assert.equal(countLines(since.output), 31);

    const json = await watchLogs(dir, dataDir, ['--json', '--source', 'startup'], (output) =>
      output.includes('"startup_failed"'),
    );
    await json.done();
    const parsed = JSON.parse(json.output.trim()) as Record<string, unknown>;
    assert.equal(parsed.event, 'startup_failed');
    assert.equal(parsed.stage, 'bind');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('logs folds repeated live warnings and prints the window count once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-logs-summary-'));
  const dataDir = join(dir, 'data');
  await mkdir(dataDir);
  const recording = join(dataDir, 'recording.jsonl');
  let child: ReturnType<typeof spawn> | undefined;
  let closed: Promise<unknown> | undefined;
  try {
    await writeFile(recording, diagnosticLines(1));
    // A separate reader keeps collecting: the shared helper stops reading as soon as `until` matches.
    child = spawn(process.execPath, [CLI, 'logs'], {
      env: { ...process.env, HOME: dir, USERPROFILE: dir, LOOM_DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    closed = once(child, 'close');
    let output = '';
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    const stdout = child.stdout;
    assert.ok(stdout);
    const reader = (async () => {
      for await (const chunk of stdout) {
        output += chunk;
        if (/6 more records within 30s/u.test(output)) break;
      }
    })();
    const deadline = Date.now() + 60_000;
    while (!output.includes('Write queue reached item limit')) {
      assert(Date.now() < deadline, `no history line: ${output}${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const burst = Array.from({ length: 7 }, (_, round) =>
      JSON.stringify({
        time: `2026-11-20T00:44:0${round}.000Z`,
        event: 'write_failed',
        stage: 'request',
        reason: 'queue_max_items',
      }),
    ).join('\n');
    await appendFile(recording, `${burst}\n`);
    // One line shows at once, the other six fold into the window, and 30 seconds of silence must
    // still produce the count with no newer event to wake the reader.
    await reader;
    child.kill();
    await closed;
    assert.match(output, /6 more records within 30s/u, output);
    // History line plus the one live line; the summary carries the remaining six.
    assert.equal(output.match(/Write queue reached item limit/gu)?.length, 3, output);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await closed?.catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test('every CLI entrypoint reports an unstartable configuration or foreign listener', async () => {
  const cases: Array<{
    name: string;
    args: string[];
    env: Record<string, string>;
    reason: string;
    stage: string;
    code: string;
    foreign?: boolean;
  }> = [
    {
      name: 'start 与无效端口',
      args: ['start'],
      env: { LOOM_PORT: 'invalid', LOOM_URL: '' },
      reason: 'invalid_port',
      stage: 'configuration',
      code: 'LOOM_INVALID_PORT',
    },
    {
      name: '默认命令与无效地址',
      args: [],
      env: { LOOM_URL: 'not-a-url' },
      reason: 'invalid_address',
      stage: 'configuration',
      code: 'ERR_INVALID_URL',
    },
    {
      name: 'install pi 与无效端口',
      args: ['install', 'pi'],
      env: { LOOM_PORT: 'invalid', LOOM_URL: '' },
      reason: 'invalid_port',
      stage: 'configuration',
      code: 'LOOM_INVALID_PORT',
    },
  ];
  for (const scenario of cases) {
    const dir = await mkdtemp(join(tmpdir(), 'loom-startup-config-'));
    const dataDir = join(dir, 'data');
    try {
      const result = await runWithHome(0, dataDir, dir, ...scenario.args, {
        ...scenario.env,
        // Keep pi's install targets inside the fixture home.
        HOME: dir,
        USERPROFILE: dir,
      });
      assert.notEqual(result.code, 0, `${scenario.name}: ${result.output}`);
      const lines = await readEvents(join(dataDir, 'startup.jsonl'));
      assert.equal(lines.length, 1, `${scenario.name}: ${JSON.stringify(lines)}`);
      const [event] = lines;
      assert.equal(event?.event, 'startup_failed', scenario.name);
      assert.equal(event?.reason, scenario.reason, `${scenario.name}: ${JSON.stringify(event)}`);
      assert.equal(event?.stage, scenario.stage, scenario.name);
      assert.equal((event?.error as { code?: string } | undefined)?.code, scenario.code);
      assert.equal(typeof event?.directoryKey, 'string', scenario.name);
      assert.match(
        shortLine(event as Record<string, unknown>, 1),
        /Loom did not start/u,
        scenario.name,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Port 0 is only for the foreground command: `start` must know the address before spawning.
  {
    const dir = await mkdtemp(join(tmpdir(), 'loom-startup-port-zero-'));
    const dataDir = join(dir, 'data');
    try {
      const result = await runWithHome(0, dataDir, dir, 'start', {
        LOOM_PORT: '0',
        LOOM_URL: '',
        HOME: dir,
        USERPROFILE: dir,
      });
      assert.notEqual(result.code, 0, result.output);
      const lines = await readEvents(join(dataDir, 'startup.jsonl'));
      assert.equal(lines.length, 1, JSON.stringify(lines));
      assert.equal(lines[0]?.reason, 'invalid_port');
      assert.equal(lines[0]?.stage, 'configuration');
      assert.equal((lines[0]?.error as { code?: string } | undefined)?.code, 'LOOM_INVALID_PORT');
      assert.match(shortLine(lines[0] as Record<string, unknown>, 1), /Loom did not start/u);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // restart probes before stopping: a foreign listener there is a startup-class failure too.
  const dir = await mkdtemp(join(tmpdir(), 'loom-startup-restart-'));
  const dataDir = join(dir, 'data');
  const foreign = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ service: 'something-else' }));
  });
  await new Promise<void>((resolve) => foreign.listen(0, '127.0.0.1', resolve));
  const address = foreign.address();
  assert(address && typeof address !== 'string');
  try {
    const result = await run(address.port, dataDir, 'restart');
    assert.notEqual(result.code, 0, result.output);
    const lines = await readEvents(join(dataDir, 'startup.jsonl'));
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.equal(lines[0]?.reason, 'port_occupied');
    assert.equal(lines[0]?.stage, 'probe');
    assert.equal((lines[0]?.error as { code?: string } | undefined)?.code, 'LOOM_PORT_OCCUPIED');
  } finally {
    foreign.closeAllConnections();
    await new Promise<void>((resolve) => foreign.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('port occupied by a foreign listener is logged once by start and by serve', async () => {
  for (const command of ['start', 'serve'] as const) {
    const dir = await mkdtemp(join(tmpdir(), 'loom-port-occupied-'));
    const dataDir = join(dir, 'data');
    const foreign = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ service: 'something-else' }));
    });
    await new Promise<void>((resolve) => foreign.listen(0, '127.0.0.1', resolve));
    const address = foreign.address();
    assert(address && typeof address !== 'string');
    const port = address.port;
    try {
      const result = await run(port, dataDir, command);
      assert.notEqual(result.code, 0, `${command} must fail: ${result.output}`);
      // serve fails on bind without opening storage; start fails on the status probe.
      assert.equal(existsSync(join(dataDir, 'loom.sqlite')), false);
      const lines = await readEvents(join(dataDir, 'startup.jsonl'));
      assert.equal(lines.length, 1, `${command}: ${JSON.stringify(lines)}`);
      const [event] = lines;
      assert.equal(event?.event, 'startup_failed');
      assert.equal(event?.reason, 'port_occupied');
      assert.equal(event?.stage, command === 'serve' ? 'bind' : 'probe');
      assert.equal(event?.port, port);
      assert.equal(typeof event?.directoryKey, 'string');
      assert.equal(event?.version, 1);
      assert.equal(event?.level, 'error');
      assert.equal(event?.source, 'startup');
      // The raw system error is preserved for the terminal, not just the mapped reason.
      if (command === 'serve') assert.deepEqual(event?.error, { code: 'EADDRINUSE' });
      await assertNoReadyEvent(dataDir);
      // The reader maps this reason to a stable short line, so the timeline stays readable.
      assert.match(
        shortLine(lines[0] ?? {}),
        /Port \d+ is occupied by another service; Loom did not start/u,
      );
    } finally {
      foreign.closeAllConnections();
      await new Promise<void>((resolve) => foreign.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('a foreground serve reports a held data directory lock and leaves the port reusable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-dir-locked-'));
  const dataDir = join(dir, 'data');
  const port = await freePort();
  // The fixture holds the same lock a running service or offline command takes.
  const holder = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import {lockDataDirectory} from ${JSON.stringify(new URL('../src/data-directory-lock.ts', import.meta.url).href)};
       const release = lockDataDirectory(process.env.LOOM_DATA_DIR);
       console.log('locked');
       process.on('SIGTERM', () => { release(); process.exit(0); });
       setInterval(() => {}, 1000);`,
    ],
    { env: { ...process.env, LOOM_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  try {
    await once(holder.stdout, 'data');
    const result = await run(port, dataDir, 'serve');
    assert.notEqual(result.code, 0, result.output);
    assert.equal(existsSync(join(dataDir, 'loom.sqlite')), false);
    const lines = await readEvents(join(dataDir, 'startup.jsonl'));
    assert.equal(lines.length, 1, JSON.stringify(lines));
    const [event] = lines;
    assert.equal(event?.event, 'startup_failed');
    assert.equal(event?.stage, 'directory_locked');
    assert.equal(event?.reason, 'directory_locked');
    assert.deepEqual(event?.error, { code: 'LOOM_DIRECTORY_LOCKED' });
    await assertNoReadyEvent(dataDir);
    // The listener was released, so the port can be bound again immediately.
    const again = createServer();
    await new Promise<void>((resolve) => again.listen(port, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => again.close(() => resolve()));
    assert.match(shortLine(lines[0] ?? {}), /Data directory is still locked/u);
  } finally {
    holder.kill('SIGTERM');
    await once(holder, 'exit').catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test('a regular file at the data directory path is not reported as a lock conflict', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-blocked-dir-'));
  const dataDir = join(dir, 'data');
  await writeFile(dataDir, 'not a directory');
  const port = await freePort();
  try {
    const result = await runWithHome(port, dataDir, dir, 'serve');
    assert.notEqual(result.code, 0, result.output);
    // The data directory cannot hold the log, so the shared fallback carries the event.
    const lines = await readEvents(join(dir, '.context-loom-startup.jsonl'));
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.equal(lines[0]?.event, 'startup_failed');
    assert.notEqual(lines[0]?.reason, 'directory_locked');
    const error = lines[0]?.error as { code?: string } | undefined;
    assert.notEqual(error?.code, 'LOOM_DIRECTORY_LOCKED');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('logs rejects invalid options and unsafe raw combinations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-logs-args-'));
  try {
    for (const args of [
      ['--json', '--raw'],
      ['--source', 'bogus'],
      ['--since', '5'],
      ['--id', 'nope'],
      ['--unknown'],
    ]) {
      const run = await watchLogs(dir, join(dir, 'data'), args, () => true);
      await run.done();
      assert.match(
        run.stderr,
        /(Unknown option|Unknown source|Invalid|Use at most one)/u,
        args.join(' '),
      );
      assert.equal(run.output, '');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('start and install refuse a running service in a different data directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-dir-mismatch-'));
  const dataDir = join(dir, 'data');
  const otherDataDir = join(dir, 'other');
  let syncs = 0;
  const server = createServer((req, res) => {
    if (req.url === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          service: 'context-loom',
          protocolVersion: 1,
          pid: process.pid,
          dataDir: otherDataDir,
          capabilities: ['pi-session-sync-v1'],
        }),
      );
      return;
    }
    if (req.url === '/api/pi/sync' && req.method === 'POST') syncs++;
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  try {
    for (const args of [['start'], ['install', 'pi']]) {
      const result = await runWithHome(address.port, dataDir, dir, ...args, {
        HOME: dir,
        USERPROFILE: dir,
      });
      assert.notEqual(result.code, 0, `${args.join(' ')}: ${result.output}`);
      assert.match(result.output, /different data directory/i, args.join(' '));
    }
    assert.equal(
      syncs,
      0,
      'install must not schedule sync on a service from another data directory',
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('status reports a starting service separately from a stopped one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-status-starting-'));
  const server = createServer((req, res) => {
    if (req.url === '/api/status') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          service: 'context-loom',
          protocolVersion: 1,
          starting: true,
          pid: process.pid,
          dataDir: dir,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  try {
    const result = await run(address.port, dir, 'status');
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /service: starting ·/);
    assert.match(result.output, new RegExp(`pid ${process.pid}`));
    assert.doesNotMatch(result.output, /not running/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('port 0 is rejected for non-serve entrypoints even through LOOM_URL', async () => {
  for (const args of [['start'], ['status'], ['restart']]) {
    const dir = await mkdtemp(join(tmpdir(), 'loom-port-zero-url-'));
    const dataDir = join(dir, 'data');
    try {
      const result = await runWithHome(0, dataDir, dir, ...args, {
        LOOM_URL: 'http://127.0.0.1:0',
        LOOM_PORT: '',
        HOME: dir,
        USERPROFILE: dir,
      });
      assert.notEqual(result.code, 0, `${args.join(' ')}: ${result.output}`);
      const lines = await readEvents(join(dataDir, 'startup.jsonl'));
      assert.equal(lines.length, 1, `${args.join(' ')}: ${JSON.stringify(lines)}`);
      assert.equal(lines[0]?.reason, 'invalid_port');
      assert.equal(lines[0]?.stage, 'configuration');
      assert.equal((lines[0]?.error as { code?: string } | undefined)?.code, 'LOOM_INVALID_PORT');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('managed storage startup failure produces one child_exited event', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-storage-failure-'));
  const dataDir = join(dir, 'data');
  await mkdir(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'loom.sqlite'));
  db.exec('PRAGMA user_version = 999');
  db.close();
  const port = await freePort();
  try {
    const result = await runWithHome(port, dataDir, dir, 'start', {
      HOME: dir,
      USERPROFILE: dir,
    });
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /Unsupported database version 999/);
    const lines = await readEvents(join(dataDir, 'startup.jsonl'));
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.equal(lines[0]?.event, 'startup_failed');
    assert.equal(lines[0]?.stage, 'child_exited');
    assert.equal(lines[0]?.reason, 'child_exited');
    assert.equal(JSON.stringify(lines).includes('configuration'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('install pi and serve reject extra arguments', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-extra-args-'));
  const dataDir = join(dir, 'data');
  const port = await freePort();
  try {
    const install = await runWithHome(port, dataDir, dir, 'install', 'pi', 'extra', {
      HOME: dir,
      USERPROFILE: dir,
    });
    assert.equal(install.code, 1, install.output);
    assert.match(install.output, /Usage: loom install pi/);
    const serve = await runWithHome(port, dataDir, dir, 'serve', 'extra', {
      HOME: dir,
      USERPROFILE: dir,
    });
    assert.equal(serve.code, 1, serve.output);
    assert.match(serve.output, /Usage: loom serve/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a child that exits before listening still yields startup diagnostics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-child-exit-'));
  const dataDir = join(dir, 'data');
  const port = await freePort();
  try {
    const result = await runWithHome(port, dataDir, dir, 'start', {
      LOOM_QUEUE_MAX_ITEMS: 'x',
      HOME: dir,
      USERPROFILE: dir,
    });
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /LOOM_QUEUE_MAX_ITEMS/);
    const lines = await readEvents(join(dataDir, 'startup.jsonl'));
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.equal(lines[0]?.event, 'startup_failed');
    assert.equal(lines[0]?.stage, 'child_exited');
    assert.equal(lines[0]?.reason, 'child_exited');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
