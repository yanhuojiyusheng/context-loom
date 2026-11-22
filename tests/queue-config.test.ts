import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { storageQueueOptions } from '../src/service.ts';

test('storage queue environment uses defaults and accepts decimal integer limits', () => {
  assert.deepEqual(storageQueueOptions({}), { maxBytes: 256 * 1024 * 1024, maxItems: 1024 });
  assert.deepEqual(
    storageQueueOptions({ LOOM_QUEUE_MAX_BYTES: '2048', LOOM_QUEUE_MAX_ITEMS: '3' }),
    {
      maxBytes: 2048,
      maxItems: 3,
    },
  );
  assert.deepEqual(storageQueueOptions({ LOOM_QUEUE_MAX_BYTES: '0', LOOM_QUEUE_MAX_ITEMS: '0' }), {
    maxBytes: 0,
    maxItems: 0,
  });
});

test('storage queue environment rejects malformed, negative and unsafe values', () => {
  for (const name of ['LOOM_QUEUE_MAX_BYTES', 'LOOM_QUEUE_MAX_ITEMS']) {
    for (const value of ['', ' ', '-1', '1.5', '1e3', '0x10', 'Infinity', '9007199254740992']) {
      assert.throws(() => storageQueueOptions({ [name]: value }), new RegExp(name));
    }
  }
});

test('service startup applies queue limits from its environment', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-config-'));
  const upstream = createServer((_req, res) => res.end('{"choices":[]}'));
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamAddress = upstream.address();
  assert(upstreamAddress && typeof upstreamAddress !== 'string');
  // 临时监听只用来挑一个空闲端口；释放后到子进程绑定之间，其他并行测试文件可能抢先占用。
  // 这不是产品失败，所以换端口重试几次，而不是把环境噪声当成断言失败。
  let child: ChildProcess | null = null;
  let base = '';
  let output = '';
  let exited = Promise.resolve();
  for (let attempt = 0; attempt < 5; attempt++) {
    const reservation = createServer();
    await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve));
    const address = reservation.address();
    assert(address && typeof address !== 'string');
    base = `http://127.0.0.1:${address.port}`;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    output = '';
    const started = spawn(
      process.execPath,
      [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'serve'],
      {
        env: {
          ...process.env,
          LOOM_URL: base,
          LOOM_DATA_DIR: dir,
          LOOM_QUEUE_MAX_ITEMS: '0',
          LOOM_QUEUE_MAX_BYTES: '10000',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    child = started;
    started.stdout.on('data', (data) => {
      output += data;
    });
    started.stderr.on('data', (data) => {
      output += data;
    });
    exited = new Promise<void>((resolve) => started.once('exit', () => resolve()));
    const deadline = Date.now() + 10_000;
    while (!output.includes('Context Loom:') && Date.now() < deadline && started.exitCode === null)
      await new Promise((resolve) => setTimeout(resolve, 20));
    if (output.includes('Context Loom:')) break;
    if (!output.includes('EADDRINUSE')) break;
    if (started.exitCode === null) started.kill('SIGTERM');
    await exited;
  }
  assert(child, 'service never started');
  try {
    assert.match(output, /Context Loom:/);
    const upstreamUrl = `http://127.0.0.1:${upstreamAddress.port}`;
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`,
      {
        method: 'POST',
        body: JSON.stringify({ model: 'test', messages: [] }),
      },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { choices: [] });
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.storage.missing, 1);
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await exited;
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
