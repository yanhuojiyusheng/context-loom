import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stopService } from '../src/service.ts';
import { Storage } from '../src/storage.ts';

// Real cross-process race: several pi launches call ensureService at once.
// Only one may bind the port; the others must reuse it instead of failing.
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const { port } = address;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function run(port: number, dataDir: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'start'],
      {
        env: {
          ...process.env,
          LOOM_PORT: String(port),
          LOOM_DATA_DIR: dataDir,
          LOOM_URL: `http://127.0.0.1:${port}`,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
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

test('failed port contender cannot recover an active record', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-race-'));
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const address = blocker.address();
  assert(address && typeof address !== 'string');
  const storage = new Storage(join(dir, 'loom.sqlite'));
  const id = 'b7c2c39b-918a-46a4-9abb-c25c97d91790';
  storage.create({ id, createdAt: new Date().toISOString(), request: { messages: [] } });
  try {
    const result = await new Promise<number | null>((resolve) => {
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'serve'],
        {
          env: { ...process.env, LOOM_URL: `http://127.0.0.1:${address.port}`, LOOM_DATA_DIR: dir },
          stdio: 'ignore',
        },
      );
      child.on('close', resolve);
    });
    assert.notEqual(result, 0);
    assert.equal(storage.get(id)?.status, 'in_progress');
    const unusedDir = join(dir, 'unused');
    const other = await new Promise<number | null>((resolve) => {
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'serve'],
        {
          env: {
            ...process.env,
            LOOM_URL: `http://127.0.0.1:${address.port}`,
            LOOM_DATA_DIR: unusedDir,
          },
          stdio: 'ignore',
        },
      );
      child.on('close', resolve);
    });
    assert.notEqual(other, 0);
    // A bind failure is reported into that data directory, so it may exist. Storage must not:
    // neither the database nor its lock file is created by a failed startup.
    assert.equal(existsSync(join(unusedDir, 'loom.sqlite')), false);
    assert.equal(existsSync(join(unusedDir, '.loom-lock.sqlite')), false);
  } finally {
    storage.close();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('concurrent starts converge on one service process', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-race-'));
  const port = await freePort();
  let pid: number | undefined;
  try {
    const results = await Promise.all(Array.from({ length: 5 }, () => run(port, dir)));
    for (const result of results) {
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /pid \d+/);
    }
    const pids = new Set(
      results.map((result) => /pid (\d+)/.exec(result.output)?.[1]).filter(Boolean),
    );
    assert.equal(pids.size, 1, `expected one shared pid, got ${[...pids].join(', ')}`);
    pid = Number([...pids][0]);
    const status = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
    assert.equal(status.pid, pid);
    assert.equal(status.dataDir, dir);
    const events = (await readFile(join(dir, 'startup.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(
      events.filter((event) => event.event === 'startup_ready').length,
      1,
      JSON.stringify(events),
    );
  } finally {
    // The pid every contender reported must match the listener, or stopService refuses it.
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      if (pid !== undefined)
        await stopService({ baseUrl, dataDir: dir, expectedPid: pid }).catch(() => undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
