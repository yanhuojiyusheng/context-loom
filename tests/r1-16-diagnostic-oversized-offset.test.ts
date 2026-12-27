import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type DiagnosticSink, followDiagnostics } from '../src/diagnostic-view.ts';

function event(fields: Record<string, unknown>): string {
  return `${JSON.stringify({ time: '2026-11-20T00:43:07.000Z', pid: 1728, ...fields })}\n`;
}

test('R1-16: a bad record after a cross-chunk oversized line reports its true byte offset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-r1-16-'));
  const dataDir = join(dir, 'data');
  await mkdir(dataDir);
  const path = join(dataDir, 'startup.jsonl');
  const oversized = 'x'.repeat(140 * 1024);
  const badLine = 'not-json';
  const badOffset = Buffer.byteLength(`${oversized}\n`);
  await writeFile(path, `${oversized}\n${badLine}\n${event({ event: 'startup_ready' })}`);
  const lines: string[] = [];
  const errors: string[] = [];
  const controller = new AbortController();
  const stopped = new Error('fixture stopped');
  const sink: DiagnosticSink = {
    signal: controller.signal,
    write(data) {
      lines.push(data);
    },
  };
  const previousError = console.error;
  console.error = (...values: unknown[]) => {
    errors.push(values.map(String).join(' '));
  };
  let settled: unknown;
  const running = followDiagnostics(
    dataDir,
    join(dir, 'fallback.jsonl'),
    { mode: 'short' },
    sink,
  ).catch((failure) => {
    settled = failure;
  });
  try {
    const deadline = Date.now() + 5000;
    while (lines.length < 1 && Date.now() <= deadline)
      await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort(stopped);
    await running;
    assert.equal(settled, stopped);
    assert.match(lines.join(''), /Local service ready/u);
    assert.equal(
      errors.filter((message) => message.includes('Cannot parse record at byte')).length,
      1,
    );
    assert.ok(
      errors.some((message) => message.includes(`Cannot parse record at byte ${badOffset}`)),
      `expected byte ${badOffset}, got: ${errors.join(' | ')}`,
    );
  } finally {
    console.error = previousError;
    await rm(dir, { force: true, recursive: true });
  }
});
