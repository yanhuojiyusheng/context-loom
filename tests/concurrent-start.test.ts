import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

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
      [new URL('../src/cli.ts', import.meta.url).pathname, 'status'],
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

test('concurrent starts converge on one service process', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-race-'));
  const port = await freePort();
  let pid: number | undefined;
  try {
    const results = await Promise.all([run(port, dir), run(port, dir), run(port, dir)]);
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
  } finally {
    if (pid) process.kill(pid, 'SIGTERM');
    await rm(dir, { recursive: true, force: true });
  }
});
