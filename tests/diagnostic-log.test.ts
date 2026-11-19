import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DiagnosticLog } from '../src/diagnostic-log.ts';

test('diagnostics rotate and bound a burst of records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-diagnostic-burst-'));
  try {
    const path = join(dir, 'recording.jsonl');
    const previous = Buffer.alloc(2 * 1024 * 1024, 'x');
    await writeFile(path, previous);
    const log = new DiagnosticLog(path);
    for (let index = 0; index < 1200; index++) log.write('write_failed', { index });
    await log.flush(2000);
    assert.deepEqual(await readFile(`${path}.1`), previous);
    const records = (await readFile(path, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const failures = records.filter(({ event }) => event === 'write_failed');
    assert.deepEqual(
      failures.map(({ index }) => index),
      Array.from({ length: 1024 }, (_, index) => index),
    );
    assert.equal(records.find(({ event }) => event === 'log_dropped')?.count, 176);
    assert((await stat(path)).size < previous.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('startup diagnostics survive an unusable data directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-diagnostic-fallback-'));
  try {
    const blocked = join(dir, 'blocked');
    await writeFile(blocked, 'file occupying data directory');
    const fallback = join(dir, 'startup-fallback.jsonl');
    const log = new DiagnosticLog(join(blocked, 'startup.jsonl'), fallback);
    log.write('startup_failed', { stage: 'data_directory' });
    await log.flush(2000);
    const entry = JSON.parse((await readFile(fallback, 'utf8')).trim());
    assert.equal(entry.stage, 'data_directory');
    assert.equal(entry.pid, process.pid);
    assert(Number.isFinite(Date.parse(entry.time)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
