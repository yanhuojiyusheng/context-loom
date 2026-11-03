import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { lockDataDirectory } from '../src/data-directory-lock.ts';
import { listen, shutdownServer } from '../src/server-listen.ts';

test('storage upgrade failure rejects startup and releases port and directory lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-startup-'));
  const db = new DatabaseSync(join(dir, 'loom.sqlite'));
  db.exec('PRAGMA user_version = 999');
  db.close();
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  let started: Awaited<ReturnType<typeof listen>> | undefined;
  try {
    await assert.rejects(async () => {
      started = await listen({
        baseUrl: `http://127.0.0.1:${address.port}`,
        port: address.port,
        dataDir: dir,
      });
    }, /Unsupported database version 999/);
    const release = lockDataDirectory(dir);
    release();
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(address.port, '127.0.0.1', resolve);
    });
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  } finally {
    if (started) await shutdownServer(started);
    await rm(dir, { recursive: true, force: true });
  }
});
