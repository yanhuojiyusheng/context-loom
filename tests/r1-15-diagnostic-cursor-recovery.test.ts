import assert from 'node:assert/strict';
import { appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type DiagnosticSink, followDiagnostics } from '../src/diagnostic-view.ts';

function event(fields: Record<string, unknown>): string {
  return `${JSON.stringify({ time: '2026-11-20T00:43:07.000Z', pid: 1728, ...fields })}\n`;
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('R1-15: transient unreadable round keeps the cursor and does not replay history after recovery', {
  skip: process.platform === 'win32',
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-r1-15-'));
  const dataDir = join(dir, 'data');
  await mkdir(dataDir);
  const path = join(dataDir, 'recording.jsonl');
  await writeFile(path, event({ event: 'write_failed', stage: 'request', reason: 'full' }));
  const lines: string[] = [];
  const controller = new AbortController();
  const stopped = new Error('fixture stopped');
  const sink: DiagnosticSink = {
    signal: controller.signal,
    write(data) {
      lines.push(data);
    },
  };
  let settled: unknown;
  const running = followDiagnostics(
    dataDir,
    join(dir, 'fallback.jsonl'),
    { mode: 'json' },
    sink,
  ).catch((failure) => {
    settled = failure;
  });
  try {
    await waitFor(() => lines.length === 1, 'initial record');
    await chmod(path, 0o000);
    // Let at least one poll observe the retryable EACCES open error.
    await new Promise((resolve) => setTimeout(resolve, 600));
    await chmod(path, 0o644);
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(lines.length, 1, 'history must not replay after recovery');
    await appendFile(
      path,
      event({ event: 'write_failed', stage: 'request', reason: 'write_timeout' }),
    );
    await waitFor(() => lines.length === 2, 'new record after recovery');
    const reasons = lines.map((line) => (JSON.parse(line) as { reason?: string }).reason);
    assert.deepEqual(reasons, ['full', 'write_timeout']);
  } finally {
    await chmod(path, 0o644).catch(() => {});
    controller.abort(stopped);
    await running;
    assert.equal(settled, stopped);
    await rm(dir, { force: true, recursive: true });
  }
});
