import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { createLoomServer } from '../src/server.ts';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

test('a blocked storage write does not block the server event loop', {
  timeout: 30_000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-isolation-'));
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}');
  });
  const loom = createLoomServer({ dataDir: dir, piRoots: [], readTimeoutMs: 30_000 });
  let locker: Worker | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    await loom.ready();
    const upstreamUrl = await listen(upstream);
    const base = await listen(loom);
    assert.equal((await fetch(`${base}/api/requests`)).status, 200);
    // SQLite lock contention makes the real write slow even if storage moves to a worker.
    locker = new Worker(
      `
      const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(workerData);
      db.exec('BEGIN IMMEDIATE');
      parentPort.postMessage('locked');
      setTimeout(() => {
        db.exec('COMMIT');
        db.close();
        parentPort.postMessage('released');
      }, 180);
    `,
      { eval: true, workerData: join(dir, 'loom.sqlite') },
    );
    const worker = locker;
    let onLocked!: () => void;
    let onReleased!: () => void;
    let onError!: (error: Error) => void;
    const locked = new Promise<void>((resolve, reject) => {
      onLocked = resolve;
      onError = reject;
    });
    const released = new Promise<void>((resolve, reject) => {
      onReleased = resolve;
      worker.once('error', reject);
    });
    worker.on('message', (message: string) => {
      if (message === 'locked') onLocked();
      if (message === 'released') onReleased();
    });
    worker.once('error', onError);
    await locked;

    let last = performance.now();
    let maxGap = 0;
    let ticks = 0;
    timer = setInterval(() => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
      ticks++;
    }, 20);
    const responsePromise = fetch(
      `${base}/proxy/${encodeURIComponent(`${upstreamUrl}/v1`)}/chat/completions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'synthetic', messages: [{ role: 'user', content: 'test' }] }),
      },
    );
    await released;
    const response = await responsePromise;
    assert.equal(response.status, 200);
    await response.text();
    // Let a delayed timer run before inspecting the largest scheduling gap.
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The lock is held for 180 ms, so a blocking implementation stops the timer entirely:
    // counting ticks is far more robust than a gap threshold, which parallel test workers
    // can trip on scheduler noise alone.
    assert.ok(
      ticks >= 4,
      `event loop ran only ${ticks} timer ticks while storage was locked for 180 ms`,
    );
    assert.ok(
      maxGap < 300,
      `event loop stalled for ${maxGap.toFixed(0)} ms during a locked storage write`,
    );
    let records: Array<{ id: string }> = [];
    for (let i = 0; i < 100 && !records.length; i++) {
      records = await (await fetch(`${base}/api/requests`)).json();
      if (!records.length) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(records.length, 1, 'the synthetic request was persisted');
  } finally {
    if (timer) clearInterval(timer);
    await locker?.terminate();
    await close(loom);
    await loom.shutdown();
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});
