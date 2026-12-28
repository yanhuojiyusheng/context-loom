import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { PiSync } from '../src/pi-sync.ts';

test('a rejected queued scan releases the queued count and allows priority scans again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-r2-03-queued-scan-'));
  const storage = new AsyncStorage(join(dir, 'store.sqlite'));
  const sync = new PiSync(storage, { roots: [dir] });
  const internal = sync as unknown as { queuedScans: number; running?: Promise<void> };
  const originalGetState = storage.getPiSyncState.bind(storage);
  let failReads = true;
  let stateReads = 0;
  storage.getPiSyncState = async () => {
    if (failReads) throw new Error('fatal sync state read failure');
    stateReads++;
    return originalGetState();
  };
  try {
    await storage.waitUntilReady();
    sync.start(false);
    const first = sync.scan();
    const queued = sync.scan('all', { root: dir });
    await assert.rejects(first, /fatal sync state read failure/);
    await assert.rejects(queued, /fatal sync state read failure/);
    assert.equal(internal.queuedScans, 0);

    failReads = false;
    sync.prioritizeSession('a');
    assert.ok(internal.running, 'prioritizeSession should start a scan once queued scans settle');
    await internal.running;
    assert.ok(stateReads > 0, 'the priority scan should run after queued scans reject');
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
