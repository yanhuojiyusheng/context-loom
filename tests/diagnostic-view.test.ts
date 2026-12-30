import assert from 'node:assert/strict';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createDiagnosticSummary,
  type DiagnosticSink,
  type DiagnosticViewOptions,
  followDiagnostics,
  matchesFilters,
  parseDiagnosticViewArgs,
  shortLine,
  summaryKey,
} from '../src/diagnostic-view.ts';

const record = '8c2ebcf2-264c-484b-9576-897ff5066629';
const pi = '7fa1cb92-cc85-459a-a8b5-b8e8786f6c97';

function event(fields: Record<string, unknown>): string {
  return `${JSON.stringify({ time: '2026-11-20T00:43:07.000Z', pid: 1728, ...fields })}\n`;
}

function hasControlCode(value: string): boolean {
  for (const character of value) {
    const point = character.codePointAt(0) ?? 0;
    if (point < 0x20 || point === 0x7f) return true;
  }
  return false;
}

function clockTime(iso: string): string {
  return new Date(iso).toLocaleString('sv-SE', { hourCycle: 'h23' });
}

/** Collects output and parks inside `write` for lines containing `marker`, so readers can be raced. */
function gatedSink(marker: string): DiagnosticSink & {
  lines: string[];
  reached: Promise<void>;
  release: () => void;
} {
  const lines: string[] = [];
  let released = false;
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  return {
    lines,
    reached: reached.promise,
    release: gate.resolve,
    write(data) {
      lines.push(data);
      // Gate only the first matching line; later matches must not block the follower forever.
      if (data.includes(marker) && !released) {
        released = true;
        reached.resolve();
        return gate.promise;
      }
    },
  };
}

async function directory(): Promise<{ dir: string; dataDir: string; fallback: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'loom-diagnostics-'));
  const dataDir = join(dir, 'data');
  await mkdir(dataDir);
  return { dir, dataDir, fallback: join(dir, '.context-loom-startup.jsonl') };
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Runs the follower with an abort handle and always tears the fixture down. */
async function follow(
  fixture: { dir: string; dataDir: string; fallback: string },
  options: DiagnosticViewOptions,
  sink: DiagnosticSink & { lines: string[] },
  body: (stop: (reason: Error) => void) => Promise<void>,
  windowMs?: number,
): Promise<void> {
  const controller = new AbortController();
  sink.signal = controller.signal;
  const stopped = new Error('fixture stopped');
  let settled: unknown;
  const running = followDiagnostics(
    fixture.dataDir,
    fixture.fallback,
    options,
    sink,
    windowMs,
  ).catch((failure) => {
    settled = failure;
  });
  const release = 'release' in sink ? (sink as { release: () => void }).release : () => {};
  try {
    await body(() => {
      release();
      controller.abort(stopped);
    });
  } finally {
    // A gated sink must be released or the follower can never notice the abort.
    release();
    controller.abort(stopped);
    await running;
    assert.equal(settled, stopped);
    await rm(fixture.dir, { force: true, recursive: true });
  }
}

test('parses diagnostic view options and rejects unsafe combinations', () => {
  assert.deepEqual(parseDiagnosticViewArgs([]), { mode: 'short' });
  assert.deepEqual(parseDiagnosticViewArgs(['--source', 'replay', '--since', '2h', '--json']), {
    mode: 'json',
    source: 'replay',
    sinceMs: 7_200_000,
  });
  assert.deepEqual(parseDiagnosticViewArgs(['--id', record]), { mode: 'short', id: record });
  assert.deepEqual(parseDiagnosticViewArgs(['--raw']), { mode: 'raw' });
  assert.deepEqual(parseDiagnosticViewArgs(['--dir', './data']), {
    mode: 'short',
    directory: './data',
  });
  for (const args of [
    ['--json', '--raw'],
    ['--source', 'unknown'],
    ['--since', '10'],
    ['--since', '0m'],
    ['--since', '99999999999999999999d'],
    ['--id', 'not-an-id'],
    ['--source'],
    ['--source', 'replay', '--source', 'startup'],
    ['--empty'],
    ['--raw', '--source', 'startup'],
    ['--raw', '--dir', './data'],
    ['--dir', '--json'],
    ['--since', '1h\n--raw'],
  ])
    assert.throws(() => parseDiagnosticViewArgs(args), Error, args.join(' '));
});

test('renders legacy and current events as bounded short lines with safe IDs', () => {
  assert.equal(
    shortLine({
      time: '2026-11-20T00:43:07.000Z',
      event: 'startup_failed',
      stage: 'probe',
      port: 18900,
      error: { code: 'LOOM_PORT_OCCUPIED' },
    }),
    `${clockTime('2026-11-20T00:43:07.000Z')} ERROR startup  Port 18900 is occupied by another service; Loom did not start [probe]`,
  );
  assert.equal(
    shortLine({ event: 'write_failed', stage: 'request', reason: 'full', recordId: record }),
    `unknown time WARN  recording  Write queue is full; record not stored [request]  record=${record}`,
  );
  assert.equal(
    shortLine({ event: 'request_bypassed', reason: 'connection_refused', piRequestId: pi }),
    `unknown time WARN  direct  Local connection refused; attempted direct upstream connection  pi=${pi}`,
  );
  assert.match(shortLine({ event: 'request_bypassed' }), /direct {2}Local service not ready/u);
  // Unknown identifiers, injected newlines and terminal escapes never reach the terminal.
  const hostile = shortLine({
    time: '2026-11-20T00:43:07.000Z',
    event: 'startup_ready',
    recordId: '../../etc/passwd',
    stage: 'x\u001b[31m\nINJECT',
    reason: 'x\u001b[31m\nINJECT',
  });
  assert.ok(!hasControlCode(hostile), hostile);
  assert.doesNotMatch(hostile, /passwd/);
  // Fallback-only events carry no directory key: the line must admit it cannot place them.
  assert.match(
    shortLine({ event: 'startup_failed', reason: 'port_occupied', port: 18900 }, 2),
    /fallback log, data directory unknown$/u,
  );
  assert.doesNotMatch(
    shortLine({ event: 'startup_failed', reason: 'port_occupied', directoryKey: 'abc' }, 2),
    /fallback log/u,
  );
  assert.doesNotMatch(
    shortLine({ event: 'startup_failed', reason: 'port_occupied' }, 0),
    /fallback log/u,
  );
  // Unknown events without an explicit source follow the file that carried them (order 0 = recording).
  assert.equal(shortLine({ event: 'unheard_of' }), 'unknown time INFO  recording  Unknown reason');
  assert.equal(shortLine({ event: 'unheard_of' }, 1), 'unknown time INFO  startup  Unknown reason');
  // Legacy reasons map to their documented wording.
  assert.match(shortLine({ event: 'log_dropped', count: 3 }), /Dropped 3 diagnostic log records/u);
  assert.match(
    shortLine({ event: 'queue_drain_failed', reason: 'timeout' }),
    /Write queue not drained/u,
  );
  assert.match(
    shortLine({ event: 'replay_pass_failed', reason: 'journal_read_failed' }),
    /Failed to read replay spool/u,
  );
  assert.match(
    shortLine({ event: 'replay_pass_failed', reason: 'journal_cleanup_failed' }),
    /Replay confirmed; failed to clean up temporary file/u,
  );
  assert.equal(
    shortLine({
      event: 'replay_pass_failed',
      reason: 'replay_timeout',
      stage: 'send',
      count: 4,
      piRequestId: pi,
    }),
    `unknown time WARN  replay  Replay confirmation timed out; offline spool file kept [send] (4 times in 30s)  pi=${pi}`,
  );
  assert.match(shortLine({ event: 'replay_saved', status: 'error' }), /Replayed error record/u);
  assert.match(
    shortLine({ event: 'replay_saved', reason: 'interrupted' }),
    /Replayed interrupted record/u,
  );
  assert.equal(
    shortLine({
      event: 'slow_storage_job',
      reason: 'complete',
      method: 'importAgentRequests',
      priority: 'background',
      elapsedMs: 6420,
    }),
    'unknown time WARN  recording  Slow storage job: importAgentRequests (background, 6420ms)',
  );
  assert.equal(
    shortLine({
      event: 'slow_storage_job',
      reason: 'timeout',
      method: 'create',
      priority: 'live',
      elapsedMs: 31000,
    }),
    'unknown time WARN  recording  Slow storage job timed out: create (live, 31000ms)',
  );
  assert.equal(
    shortLine({
      event: 'slow_storage_job',
      reason: 'failed',
      method: 'checkpoint',
      priority: 'interactive',
      elapsedMs: 8500,
    }),
    'unknown time WARN  recording  Slow storage job failed: checkpoint (interactive, 8500ms)',
  );
  const hostileSlow = shortLine({
    event: 'slow_storage_job',
    method: 'x\u001b[31m\nINJECT',
    priority: 'bad\npriority',
    elapsedMs: 5000,
  });
  assert.ok(!hasControlCode(hostileSlow), hostileSlow);
  assert.equal(hostileSlow, 'unknown time WARN  recording  Slow storage job (5000ms)');
  assert.notEqual(
    summaryKey(
      { event: 'slow_storage_job', method: 'checkpoint', priority: 'interactive' },
      'recording',
    ),
    summaryKey(
      { event: 'slow_storage_job', method: 'importAgentRequests', priority: 'background' },
      'recording',
    ),
  );
});

test('classifies sources from explicit fields and legacy event names', () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ event: 'startup_failed' }, 'startup'],
    [{ event: 'startup_ready' }, 'startup'],
    [{ event: 'write_failed', stage: 'request' }, 'recording'],
    [{ event: 'write_failed', stage: 'replay' }, 'replay'],
    [{ event: 'slow_storage_job', method: 'create' }, 'recording'],
    [{ event: 'queue_drain_failed' }, 'recording'],
    [{ event: 'request_bypassed' }, 'direct'],
    [{ event: 'replay_saved' }, 'replay'],
    [{ event: 'replay_pass_failed' }, 'replay'],
    [{ event: 'future_event', source: 'transport' }, 'direct'],
  ];
  for (const [fields, label] of cases) {
    const line = shortLine(fields);
    assert.match(
      line,
      new RegExp(`(?:ERROR|WARN |INFO ) {1,2}${label} {2}`, 'u'),
      JSON.stringify(fields),
    );
  }
});

test('filters by source, id and a fixed since boundary', () => {
  const options: DiagnosticViewOptions = { mode: 'short', source: 'recording' };
  assert.ok(matchesFilters({ event: 'write_failed' }, 0, options, undefined));
  assert.ok(!matchesFilters({ event: 'startup_failed' }, 1, options, undefined));
  const byId: DiagnosticViewOptions = { mode: 'short', id: record };
  assert.ok(matchesFilters({ event: 'write_failed', recordId: record }, 0, byId, undefined));
  assert.ok(matchesFilters({ event: 'write_failed', piRequestId: record }, 0, byId, undefined));
  assert.ok(!matchesFilters({ event: 'write_failed', recordId: pi }, 0, byId, undefined));
  const since = Date.parse('2026-11-20T00:43:07.000Z');
  assert.ok(matchesFilters({ time: '2026-11-20T00:43:07.000Z' }, 0, { mode: 'short' }, since));
  assert.ok(!matchesFilters({ time: '2026-11-20T00:43:06.999Z' }, 0, { mode: 'short' }, since));
  assert.ok(!matchesFilters({}, 0, { mode: 'short' }, since));
});

test('reads the newest events once, in time order, across files', async () => {
  const fixture = await directory();
  const lines = Array.from({ length: 25 }, (_, index) =>
    event({
      time: `2026-11-20T00:43:${String(index).padStart(2, '0')}.000Z`,
      event: 'write_failed',
      stage: 'request',
      reason: 'queue_max_items',
    }),
  );
  await writeFile(
    join(fixture.dataDir, 'recording.jsonl'),
    `${lines.slice(0, 20).join('')}corrupt line\n${lines.slice(20).join('')}`,
  );
  await writeFile(
    join(fixture.dataDir, 'startup.jsonl'),
    event({
      time: '2026-11-20T00:43:07.500Z',
      event: 'startup_failed',
      reason: 'port_occupied',
      port: 18900,
    }),
  );
  await writeFile(
    fixture.fallback,
    event({ time: '2026-11-20T00:43:07.600Z', event: 'startup_ready' }),
  );
  const sink = gatedSink('never-gated-in-this-test');
  await follow(fixture, { mode: 'short' }, sink, async (stop) => {
    await waitFor(() => sink.lines.length === 20, 'newest window');
    // 27 candidates newest-last: the window opens at 07, so 07 leads and 00-06 are dropped.
    assert.match(sink.lines[0] ?? '', /recording {2}Write queue reached item limit/u);
    assert.match(sink.lines[1] ?? '', /startup {2}Port 18900 is occupied/u);
    assert.match(sink.lines[2] ?? '', /startup {2}Local service ready/u);
    assert.equal(
      sink.lines.filter((line) => line.includes('Write queue reached item limit')).length,
      18,
    );
    assert.doesNotMatch(sink.lines.join(''), /corrupt/u);
    assert.doesNotMatch(sink.lines.join(''), /:(0[0-6])\./u);
    stop(new Error('fixture stopped'));
  });
});

test('keeps reading a rotated handle, a retained .1 and the current file exactly once', {
  skip: process.platform === 'win32',
}, async () => {
  const fixture = await directory();
  const path = join(fixture.dataDir, 'recording.jsonl');
  const ports: Record<string, number> = {};
  let next = 20001;
  const line = (marker: string) => {
    ports[marker] = next++;
    return event({
      event: 'startup_failed',
      reason: 'port_occupied',
      stage: 'probe',
      port: ports[marker],
    });
  };
  await writeFile(path, `${line('a-open')}${line('hold-one')}`);
  const sink = gatedSink(String(ports['hold-one']));
  await follow(fixture, { mode: 'short' }, sink, async (stop) => {
    await sink.reached;
    // A gains a tail record while the reader still holds it, then two rotations land.
    await appendFile(path, line('a-tail'));
    await rename(path, `${path}.1`);
    await writeFile(path, `${line('b-open')}${line('b-tail')}`);
    await rename(path, `${path}.1`);
    await writeFile(path, `${line('c-open')}${line('hold-two')}`);
    assert.match(await readFile(`${path}.1`, 'utf8'), new RegExp(String(ports['b-open']), 'u'));
    sink.release();
    const marker = String(ports['hold-two']);
    await waitFor(() => sink.lines.some((entry) => entry.includes(marker)), 'pending tail');
    const seen = sink.lines.join('');
    for (const [name, port] of Object.entries(ports))
      assert.equal(seen.split(String(port)).length - 1, 1, `${name} must appear once`);
    // Rotating a file that was already drained must not replay it.
    await rename(path, `${path}.1`);
    await writeFile(path, line('d-open'));
    await waitFor(
      () => sink.lines.some((entry) => entry.includes(String(ports['d-open']))),
      'new file',
    );
    const after = sink.lines.join('');
    assert.equal(after.split(String(ports['c-open'])).length - 1, 1);
    assert.equal(after.split(String(ports['hold-two'])).length - 1, 1);
    stop(new Error('fixture stopped'));
  });
});

test('handles missing-then-created files, truncated files, split UTF-8 and bad lines', async () => {
  const fixture = await directory();
  const path = join(fixture.dataDir, 'startup.jsonl');
  const sink = gatedSink('Local service ready');
  await follow(fixture, { mode: 'short' }, sink, async (stop) => {
    await writeFile(path, event({ event: 'startup_ready' }));
    await sink.reached;
    sink.release();
    // A multi-byte character split across two appends decodes once.
    const encoded = Buffer.from(
      event({ event: 'write_failed', stage: 'request', reason: '队列已满' }),
      'utf8',
    );
    const cut = encoded.indexOf(Buffer.from('列'));
    await appendFile(path, encoded.subarray(0, cut + 1));
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(sink.lines.length, 1);
    await appendFile(path, encoded.subarray(cut + 1));
    await waitFor(() => sink.lines.length === 2, 'second record');
    assert.match(sink.lines[1] ?? '', /Request record not stored/u);
    await appendFile(path, 'not json\n');
    await appendFile(
      path,
      event({ event: 'startup_failed', reason: 'ready_timeout', stage: 'await_ready' }),
    );
    await waitFor(() => sink.lines.length === 3, 'third record');
    assert.match(sink.lines[2] ?? '', /Timed out waiting for service readiness/u);
    // In-place truncation resets the cursor instead of waiting for the old size.
    await truncate(path, 0);
    await writeFile(path, event({ event: 'startup_ready', reason: 'again' }));
    await waitFor(() => sink.lines.length === 4, 'record after truncation');
    assert.match(sink.lines[3] ?? '', /Local service ready/u);
    stop(new Error('fixture stopped'));
  });
});

test('distinguishes two byte-identical events by file position', async () => {
  const fixture = await directory();
  const line = event({ event: 'startup_ready' });
  await writeFile(join(fixture.dataDir, 'startup.jsonl'), `${line}${line}`);
  const sink = gatedSink('never-gated-in-this-test');
  await follow(fixture, { mode: 'json' }, sink, async (stop) => {
    await waitFor(() => sink.lines.length === 2, 'both identical events');
    assert.equal(sink.lines[0], sink.lines[1]);
    stop(new Error('fixture stopped'));
  });
});

test('emits raw JSON lines for --json and respects the id filter', async () => {
  const fixture = await directory();
  await writeFile(
    join(fixture.dataDir, 'recording.jsonl'),
    event({ event: 'write_failed', stage: 'request', reason: 'queue_max_bytes', recordId: record }),
  );
  // A hostile reason reaches --json as an escaped string, never as raw terminal control bytes.
  await writeFile(
    join(fixture.dataDir, 'startup.jsonl'),
    event({ event: 'startup_ready', reason: '\u001b[31m\u0007' }),
  );
  const sink = gatedSink('queue_max_bytes');
  await follow(fixture, { mode: 'json', id: record }, sink, async (stop) => {
    await sink.reached;
    assert.equal(sink.lines.length, 1);
    // Only the record separator newline remains; ESC and BEL stay JSON-escaped.
    assert.ok(!hasControlCode((sink.lines[0] ?? '').trimEnd()));
    const parsed = JSON.parse(sink.lines[0] ?? '') as Record<string, unknown>;
    assert.equal(parsed.event, 'write_failed');
    assert.equal(parsed.recordId, record);
    // The same event without --id still emits the escaped reason as data.
    stop(new Error('fixture stopped'));
  });
});

test('skips an oversized line and keeps reading later records', async () => {
  const fixture = await directory();
  const path = join(fixture.dataDir, 'startup.jsonl');
  await writeFile(path, `${'x'.repeat(70 * 1024)}\n`);
  const sink = gatedSink('Local service ready');
  await follow(fixture, { mode: 'short' }, sink, async (stop) => {
    await waitFor(() => sink.lines.length === 0, 'oversized line skip');
    await appendFile(path, event({ event: 'startup_ready' }));
    await sink.reached;
    assert.equal(sink.lines.length, 1);
    stop(new Error('fixture stopped'));
  });
});

test('skips an oversized line whose newline arrives in a later read chunk', async () => {
  const fixture = await directory();
  const path = join(fixture.dataDir, 'startup.jsonl');
  const oversized = event({
    event: 'startup_failed',
    reason: 'port_occupied',
    port: 19999,
    padding: 'x'.repeat(70 * 1024),
  });
  await writeFile(path, `${oversized}${event({ event: 'startup_ready' })}`);
  const sink = gatedSink('Local service ready');
  await follow(fixture, { mode: 'short' }, sink, async (stop) => {
    await sink.reached;
    assert.equal(sink.lines.length, 1);
    assert.doesNotMatch(sink.lines[0] ?? '', /19999/u);
    stop(new Error('fixture stopped'));
  });
});

test('windowed summary folds repeats, splits on reason, and expires without new events', () => {
  const bypass = { event: 'request_bypassed', reason: 'service_not_ready' };
  assert.notEqual(
    summaryKey({ ...bypass, directoryKey: 'a'.repeat(64) }, 'transport'),
    summaryKey({ ...bypass, directoryKey: 'b'.repeat(64) }, 'transport'),
  );
  let now = 1_000;
  const summary = createDiagnosticSummary(() => now, 300);
  const line = '08:43:07 WARN  recording  Write queue is full; record not stored';
  // The first event of a key sets the wording and is printed immediately.
  assert.equal(summary.add('recording|write_failed||full', line, 'recording'), line);
  assert.equal(summary.add('recording|write_failed||full', line, 'recording'), undefined);
  assert.equal(summary.add('recording|write_failed||full', line, 'recording'), undefined);
  // A different reason is a different problem and must not be folded into the same count.
  assert.equal(summary.add('recording|write_failed||write_timeout', 'x', 'recording'), 'x');
  // Only recording events count records; everything else counts occurrences.
  assert.equal(summary.add('startup|startup_failed||port_occupied', 'y', 'startup'), 'y');
  assert.equal(summary.add('startup|startup_failed||port_occupied', 'y', 'startup'), undefined);
  // Nothing expires before the window closes, even when the files go quiet.
  now += 299;
  assert.deepEqual(summary.expire(), []);
  now += 1;
  assert.deepEqual(summary.expire(), [
    `${line} (2 more records within 0.3s)`,
    'y (1 more time within 0.3s)',
  ]);
  // An expired key starts a fresh window, and singletons never print a second line.
  assert.equal(summary.add('recording|write_failed||full', line, 'recording'), line);
  now += 400;
  assert.deepEqual(summary.expire(), []);
});

test('caps the number of live windows and keeps printing past the cap', () => {
  let now = 0;
  const summary = createDiagnosticSummary(() => now, 300);
  for (let index = 0; index < 128; index++)
    assert.equal(summary.add(`k${index}`, `line ${index}`, 'startup'), `line ${index}`);
  // 129th key cannot open a window, so it prints instead of being swallowed.
  assert.equal(summary.add('overflow', 'line overflow', 'startup'), 'line overflow');
  now += 300;
  assert.deepEqual(summary.expire(), []);
});

test('live summaries fold repeats but never recovery lines, json or id views', async () => {
  const fixture = await directory();
  const recording = join(fixture.dataDir, 'recording.jsonl');
  await writeFile(
    recording,
    event({ event: 'write_failed', stage: 'request', reason: 'queue_max_items' }),
  );
  const sink = gatedSink('never-gated-in-this-test');
  await follow(
    fixture,
    { mode: 'short' },
    sink,
    async (stop) => {
      await waitFor(() => sink.lines.length === 1, 'initial snapshot');
      await appendFile(
        recording,
        [
          event({ event: 'write_failed', stage: 'request', reason: 'queue_max_items' }),
          event({ event: 'write_failed', stage: 'request', reason: 'queue_max_items' }),
          event({ event: 'write_failed', stage: 'request', reason: 'write_timeout' }),
          event({ event: 'log_dropped', count: 2 }),
        ].join(''),
      );
      // The history line always prints; the first live repeat opens a window and prints too,
      // the second repeat folds into it, and the new reason plus the dropped-log line print.
      await waitFor(() => sink.lines.length === 4, 'live batch');
      assert.match(sink.lines[3] ?? '', /Dropped 2 diagnostic log records/u);
      assert.equal(
        sink.lines.filter((line) => line.includes('Write queue reached item limit')).length,
        2,
        sink.lines.join('|'),
      );
      // Silence must still expire the window, otherwise the count never reaches the terminal.
      await waitFor(() => sink.lines.length === 5, 'window expiry');
      assert.match(
        sink.lines[4] ?? '',
        /Write queue reached item limit; record not stored \[request\] \(1 more record within 1s\)/u,
      );
      stop(new Error('fixture stopped'));
    },
    1000,
  );
});

test('filtered-out events never open a window', async () => {
  const fixture = await directory();
  await writeFile(
    join(fixture.dataDir, 'recording.jsonl'),
    event({ event: 'write_failed', stage: 'request', reason: 'full' }),
  );
  const sink = gatedSink('never-gated-in-this-test');
  await follow(fixture, { mode: 'short', source: 'startup' }, sink, async (stop) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(sink.lines, []);
    stop(new Error('fixture stopped'));
  });
});

test('json and id views stay one line per event', async () => {
  for (const options of [{ mode: 'json' } as const, { mode: 'short', id: record } as const]) {
    const fixture = await directory();
    const recording = join(fixture.dataDir, 'recording.jsonl');
    await writeFile(recording, '');
    const sink = gatedSink('never-gated-in-this-test');
    await follow(fixture, options, sink, async (stop) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await appendFile(
        recording,
        [
          event({ event: 'write_failed', stage: 'request', reason: 'full', recordId: record }),
          event({ event: 'write_failed', stage: 'request', reason: 'full', recordId: record }),
        ].join(''),
      );
      await waitFor(() => sink.lines.length === 2, `two ${options.mode} lines`);
      assert.equal(sink.lines.length, 2, sink.lines.join('|'));
      stop(new Error('fixture stopped'));
    });
  }
});
