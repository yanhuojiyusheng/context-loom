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
    for (let index = 0; index < 1200; index++)
      log.writeDiagnostic({ event: 'write_failed', stage: 'request', requestBytes: index });
    await log.flush(2000);
    assert.deepEqual(await readFile(`${path}.1`), previous);
    const records = (await readFile(path, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const failures = records.filter(({ event }) => event === 'write_failed');
    assert.deepEqual(
      failures.map(({ requestBytes }) => requestBytes),
      Array.from({ length: 1024 }, (_, index) => index),
    );
    const dropped = records.find(({ event }) => event === 'log_dropped');
    assert.equal(dropped?.count, 176);
    assert.equal(dropped?.version, 1);
    assert.equal(dropped?.level, 'warn');
    assert.equal(dropped?.source, 'recording');
    assert((await stat(path)).size < previous.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('structured diagnostics keep only whitelisted fields for the event', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-diagnostic-safe-'));
  try {
    const path = join(dir, 'startup.jsonl');
    const log = new DiagnosticLog(path);
    const secret = 'sk-live-fixture-marker';
    log.writeDiagnostic({
      event: 'startup_failed',
      reason: 'port_occupied',
      stage: 'bind',
      port: 18900,
      childPid: 1728,
      elapsedMs: 41,
      error: Object.assign(new Error(`boom ${secret}`), { code: 'EADDRINUSE' }),
      // Fields that do not belong to this event, or are not safe, must be dropped.
      recordId: '11111111-1111-4111-8111-111111111111',
      piRequestId: 'nor-this',
      limit: 'items',
      requestBytes: secret.length,
      count: -1,
    } as never);
    log.writeDiagnostic({ event: 'write_failed', reason: 'made_up_reason', stage: 'nowhere' });
    await log.flush(2000);
    const [failure, unknown] = (await readFile(path, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(failure?.event, 'startup_failed');
    assert.equal(failure?.version, 1);
    assert.equal(failure?.level, 'error');
    assert.equal(failure?.source, 'startup');
    assert.equal(failure?.reason, 'port_occupied');
    assert.equal(failure?.stage, 'bind');
    assert.equal(failure?.port, 18900);
    assert.equal(failure?.childPid, 1728);
    assert.equal(failure?.elapsedMs, 41);
    assert.deepEqual(failure?.error, { code: 'EADDRINUSE' });
    assert.equal(failure?.recordId, undefined);
    assert.equal(failure?.piRequestId, undefined);
    assert.equal(failure?.requestBytes, undefined);
    assert.equal(failure?.limit, undefined);
    assert.equal(failure?.count, undefined);
    assert.doesNotMatch(JSON.stringify(failure), new RegExp(secret));
    // An unrecognised reason or stage is dropped rather than passed through.
    assert.equal(unknown?.event, 'write_failed');
    assert.equal(unknown?.reason, undefined);
    assert.equal(unknown?.stage, undefined);
    assert.equal(unknown?.source, 'recording');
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
    log.writeDiagnostic({ event: 'startup_failed', stage: 'data_directory' });
    await log.flush(2000);
    const entry = JSON.parse((await readFile(fallback, 'utf8')).trim());
    assert.equal(entry.stage, 'data_directory');
    assert.equal(entry.pid, process.pid);
    assert(Number.isFinite(Date.parse(entry.time)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failed diagnostic write reports only the safe error and dropped count', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-diagnostic-stderr-'));
  const stderr = t.mock.method(console, 'error', () => {});
  try {
    const blocked = join(dir, 'blocked');
    await writeFile(blocked, 'file occupying data directory');
    const log = new DiagnosticLog(join(blocked, 'primary'), join(blocked, 'fallback'));
    const recordId = '11111111-1111-4111-8111-111111111111';
    log.writeDiagnostic({ event: 'write_failed', recordId, stage: 'request' });
    await log.flush(2000);
    assert.equal(stderr.mock.callCount(), 1);
    const output = String(stderr.mock.calls[0]?.arguments[0]);
    assert.match(output, /EEXIST.*dropped 1 entries/u);
    assert.doesNotMatch(output, /11111111|write_failed|recordId/u);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('slow_storage_job keeps only whitelisted method, priority, reason, and elapsedMs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-diagnostic-slow-'));
  try {
    const path = join(dir, 'recording.jsonl');
    const log = new DiagnosticLog(path);
    log.writeDiagnostic({
      event: 'slow_storage_job',
      reason: 'complete',
      method: 'importAgentRequests',
      priority: 'background',
      elapsedMs: 6420,
      recordId: '11111111-1111-4111-8111-111111111111',
    });
    log.writeDiagnostic({
      event: 'slow_storage_job',
      reason: 'bogus',
      method: '../etc/passwd',
      priority: 'urgent' as never,
      elapsedMs: -5,
    });
    await log.flush(2000);
    const [valid, invalid] = (await readFile(path, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(valid?.event, 'slow_storage_job');
    assert.equal(valid?.level, 'warn');
    assert.equal(valid?.source, 'recording');
    assert.equal(valid?.reason, 'complete');
    assert.equal(valid?.method, 'importAgentRequests');
    assert.equal(valid?.priority, 'background');
    assert.equal(valid?.elapsedMs, 6420);
    assert.equal(valid?.recordId, undefined);
    assert.equal(invalid?.event, 'slow_storage_job');
    assert.equal(invalid?.reason, undefined);
    assert.equal(invalid?.method, undefined);
    assert.equal(invalid?.priority, undefined);
    assert.equal(invalid?.elapsedMs, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
