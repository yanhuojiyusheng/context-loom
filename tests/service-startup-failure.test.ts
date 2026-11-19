import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { ensureService, findService } from '../src/service.ts';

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
  await writeFile(join(dir, 'service.log'), 'old unrelated failure must not appear\n');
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
    assert.doesNotMatch(text, /old unrelated failure|Database schema needs offline migration/);
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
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
