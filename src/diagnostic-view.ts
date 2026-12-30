import { type FileHandle, open } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { diagnosticStage, directoryKey } from './diagnostic-log.ts';

const pollMs = 250;
const readBytes = 64 * 1024;
const maxLineBytes = 64 * 1024;
const snapshotBytes = 4 * 1024 * 1024;
const initialEvents = 20;

export type DiagnosticMode = 'short' | 'json' | 'raw';
export type DiagnosticSource = 'startup' | 'recording' | 'transport' | 'replay';

export interface DiagnosticViewOptions {
  mode: DiagnosticMode;
  source?: DiagnosticSource;
  sinceMs?: number;
  id?: string;
  directory?: string;
}

const sources: DiagnosticSource[] = ['startup', 'recording', 'transport', 'replay'];
const sinceUnits: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export function parseDiagnosticViewArgs(args: string[]): DiagnosticViewOptions {
  const options: DiagnosticViewOptions = { mode: 'short' };
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const argument = args[index] ?? '';
    if (argument === '--json' || argument === '--raw') {
      if (seen.has('--json') || seen.has('--raw'))
        throw new Error('Use at most one of --json or --raw');
      seen.add(argument);
      options.mode = argument === '--json' ? 'json' : 'raw';
      continue;
    }
    if (
      argument !== '--source' &&
      argument !== '--since' &&
      argument !== '--id' &&
      argument !== '--dir'
    )
      throw new Error(`Unknown option: ${argument || '<missing>'}`);
    if (seen.has(argument)) throw new Error(`Duplicate option: ${argument}`);
    seen.add(argument);
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${argument}`);
    if (argument === '--dir') {
      options.directory = value;
      continue;
    }
    if (argument === '--source') {
      if (!sources.includes(value as DiagnosticSource))
        throw new Error(`Unknown source: ${value} (expected ${sources.join(', ')})`);
      options.source = value as DiagnosticSource;
      continue;
    }
    if (argument === '--id') {
      if (!UUID.test(value)) throw new Error(`Invalid id: ${value}`);
      options.id = value;
      continue;
    }
    const match = /^([1-9]\d*)([smhd])$/.exec(value);
    const unit = match?.[2];
    const amount = match ? Number(match[1]) : 0;
    const scale = unit ? sinceUnits[unit] : undefined;
    if (!scale || !Number.isSafeInteger(amount * scale))
      throw new Error(`Invalid duration: ${value} (expected e.g. 30m or 2h)`);
    options.sinceMs = amount * scale;
  }
  if (
    options.mode === 'raw' &&
    (options.source || options.id || options.directory || options.sinceMs !== undefined)
  )
    throw new Error('--raw cannot be combined with --source, --since, --id or --dir');
  return options;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STORAGE_METHOD = /^[a-z][a-zA-Z0-9]{1,47}$/;
const STORAGE_PRIORITIES = new Set(['live', 'payload', 'interactive', 'background', 'overview']);

interface DiagnosticEvent {
  raw: Record<string, unknown>;
  time?: number;
  order: number;
  offset: number;
}

interface Cursor {
  handle: FileHandle;
  offset: number;
  partial: Buffer;
  partialStart: number;
  discarding: boolean;
}

interface Stream {
  path: string;
  order: number;
  cursors: Map<string, Cursor>;
  error: string;
  gap: boolean;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function code(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  return text((value as { code?: unknown }).code);
}

function idOf(raw: Record<string, unknown>, key: string): string | undefined {
  const value = text(raw[key]);
  return value && UUID.test(value) ? value : undefined;
}

export function diagnosticSource(event: Record<string, unknown>, order: number): DiagnosticSource {
  const explicit = text(event.source);
  if (sources.includes(explicit as DiagnosticSource)) return explicit as DiagnosticSource;
  const name = text(event.event);
  if (name === 'startup_failed' || name === 'startup_ready') return 'startup';
  if (name === 'replay_saved' || name === 'replay_pass_failed') return 'replay';
  if (name === 'request_bypassed') return 'transport';
  if (name === 'write_failed' && text(event.stage) === 'replay') return 'replay';
  if (name === 'write_failed' || name === 'slow_storage_job' || name === 'queue_drain_failed')
    return 'recording';
  // `log_dropped` and unknown events follow the file that carried them.
  return order === 0 ? 'recording' : 'startup';
}

function levelOf(
  event: Record<string, unknown>,
  name: string | undefined,
): 'info' | 'warn' | 'error' {
  const explicit = text(event.level);
  if (explicit === 'info' || explicit === 'warn' || explicit === 'error') return explicit;
  if (name === 'startup_failed' || name === 'queue_drain_failed') return 'error';
  if (
    name === 'write_failed' ||
    name === 'slow_storage_job' ||
    name === 'replay_pass_failed' ||
    name === 'request_bypassed' ||
    name === 'log_dropped'
  )
    return 'warn';
  return 'info';
}

function startupMessage(event: Record<string, unknown>, reason: string | undefined): string {
  const stage = text(event.stage);
  const errorCode = code(event.error);
  const resolved =
    reason ??
    (stage === 'directory_locked'
      ? 'directory_locked'
      : errorCode === 'LOOM_PORT_OCCUPIED'
        ? 'port_occupied'
        : errorCode === 'LOOM_STARTUP_REPORTED_FAILURE'
          ? 'probe_failed'
          : stage === 'configuration'
            ? 'configuration'
            : undefined);
  const port = typeof event.port === 'number' ? `Port ${event.port}` : 'Port';
  switch (resolved) {
    case 'invalid_address':
      return 'Invalid listen address; Loom did not start';
    case 'invalid_port':
      return 'Invalid port configuration; Loom did not start';
    case 'port_occupied':
      return `${port} is occupied by another service; Loom did not start`;
    case 'directory_locked':
      return 'Data directory is still locked; Loom did not start';
    case 'directory_mismatch':
      return 'Another service is using this data directory; Loom did not start';
    case 'probe_failed':
      return 'Service reported startup failure; Loom did not start';
    case 'child_exited':
      return 'Service process exited early; Loom did not start';
    case 'ready_timeout':
      return 'Timed out waiting for service readiness; Loom did not start';
    case 'launch_failed':
      return 'Unable to launch local service';
    case 'configuration':
      return 'Invalid startup configuration; Loom did not start';
    default:
      return 'Loom failed to start';
  }
}

function writeMessage(event: Record<string, unknown>, reason: string | undefined): string {
  if (reason === 'full') return 'Write queue is full; record not stored';
  if (reason === 'queue_max_items') return 'Write queue reached item limit; record not stored';
  if (reason === 'queue_max_bytes') return 'Write queue reached byte limit; record not stored';
  if (reason === 'queue_closed') return 'Write queue is closed; record not stored';
  if (reason === 'write_timeout') return 'Write timed out; record may be missing';
  const stage = text(event.stage);
  if (stage === 'request') return 'Request record not stored';
  if (stage === 'response') return 'Failed to write response to disk';
  if (stage === 'pi_payload') return 'Failed to save original request copy';
  if (stage === 'replay') return 'Failed to save replay record';
  return 'Failed to write record';
}

function replayPassMessage(reason: string | undefined): string {
  if (reason === 'replay_timeout') return 'Replay confirmation timed out; offline spool file kept';
  if (reason === 'send_failed') return 'Offline spool confirmation not received; file kept';
  if (reason === 'journal_write_failed') return 'Failed to write offline spool';
  if (reason === 'journal_read_failed') return 'Failed to read replay spool';
  if (reason === 'journal_cleanup_failed')
    return 'Replay confirmed; failed to clean up temporary file';
  if (reason === 'replay_pass_error') return 'Replay scan failed';
  return 'Failed to process temporary replay spool';
}

function replaySavedMessage(event: Record<string, unknown>): string {
  const status = text(event.status) ?? text(event.reason);
  if (status === 'error') return 'Replayed error record';
  if (status === 'interrupted') return 'Replayed interrupted record';
  return 'Replayed request and complete response';
}

function slowStorageJobMessage(event: Record<string, unknown>, reason: string | undefined): string {
  const rawMethod = text(event.method);
  const method = rawMethod && STORAGE_METHOD.test(rawMethod) ? rawMethod : undefined;
  const rawPriority = text(event.priority);
  const priority = rawPriority && STORAGE_PRIORITIES.has(rawPriority) ? rawPriority : undefined;
  const elapsedMs =
    typeof event.elapsedMs === 'number' &&
    Number.isSafeInteger(event.elapsedMs) &&
    event.elapsedMs >= 0
      ? event.elapsedMs
      : undefined;
  const prefix =
    reason === 'timeout'
      ? 'Slow storage job timed out'
      : reason === 'failed'
        ? 'Slow storage job failed'
        : 'Slow storage job';
  const details = [priority, elapsedMs !== undefined ? `${elapsedMs}ms` : undefined].filter(
    Boolean,
  );
  const suffix = details.length ? ` (${details.join(', ')})` : '';
  return method ? `${prefix}: ${method}${suffix}` : `${prefix}${suffix}`;
}

function bypassMessage(reason: string | undefined): string {
  return reason === 'connection_refused'
    ? 'Local connection refused; attempted direct upstream connection'
    : 'Local service not ready; attempted direct upstream connection';
}

function describe(
  event: Record<string, unknown>,
  order: number,
): { source: DiagnosticSource; level: 'info' | 'warn' | 'error'; message: string } {
  const name = text(event.event);
  const reason = text(event.reason);
  const source = diagnosticSource(event, order);
  const level = levelOf(event, name);
  if (name === 'startup_failed') return { source, level, message: startupMessage(event, reason) };
  if (name === 'startup_ready') return { source, level, message: 'Local service ready' };
  if (name === 'write_failed') return { source, level, message: writeMessage(event, reason) };
  if (name === 'slow_storage_job')
    return { source, level, message: slowStorageJobMessage(event, reason) };
  if (name === 'queue_drain_failed')
    return {
      source,
      level,
      message: 'Write queue not drained on shutdown; records may be missing',
    };
  if (name === 'replay_pass_failed') return { source, level, message: replayPassMessage(reason) };
  if (name === 'replay_saved') return { source, level, message: replaySavedMessage(event) };
  if (name === 'request_bypassed') return { source, level, message: bypassMessage(reason) };
  if (name === 'log_dropped') {
    const count = typeof event.count === 'number' ? event.count : 0;
    return {
      source,
      level,
      message: `Dropped ${count} diagnostic log ${count === 1 ? 'record' : 'records'}`,
    };
  }
  return { source, level, message: 'Unknown reason' };
}

const labels: Record<DiagnosticSource, string> = {
  startup: 'startup',
  recording: 'recording',
  transport: 'direct',
  replay: 'replay',
};

const localDateTime = new Intl.DateTimeFormat('sv-SE', {
  dateStyle: 'short',
  timeStyle: 'medium',
  hourCycle: 'h23',
});

export function shortLine(event: Record<string, unknown>, order = 0): string {
  const { source, level, message } = describe(event, order);
  const rawTime = text(event.time);
  const parsed = rawTime ? Date.parse(rawTime) : Number.NaN;
  const time = Number.isFinite(parsed) ? localDateTime.format(parsed) : 'unknown time';
  const record = idOf(event, 'recordId');
  const pi = idOf(event, 'piRequestId');
  const ids = `${record ? `  record=${record}` : ''}${pi ? `  pi=${pi}` : ''}`;
  // The fallback file mixes data directories, so an event without a directory key cannot be
  // attributed to the instance in front of you. Say so instead of implying it belongs there.
  const dirless = order === 2 && !text(event.directoryKey);
  const note = dirless ? '  fallback log, data directory unknown' : '';
  const stage = diagnosticStage(event.stage);
  const repeat =
    event.event === 'replay_pass_failed' &&
    typeof event.count === 'number' &&
    Number.isSafeInteger(event.count) &&
    event.count > 1
      ? ` (${event.count} times in 30s)`
      : '';
  const probe =
    event.event === 'startup_failed' && event.listenProbe === 'timeout'
      ? '  TCP probe timed out'
      : '';
  return `${time} ${level.toUpperCase().padEnd(5)} ${labels[source]}  ${message}${stage ? ` [${stage}]` : ''}${repeat}${probe}${ids}${note}`;
}

export function matchesFilters(
  event: Record<string, unknown>,
  order: number,
  options: DiagnosticViewOptions,
  since: number | undefined,
): boolean {
  if (options.source && diagnosticSource(event, order) !== options.source) return false;
  if (options.id) {
    const ids = [idOf(event, 'recordId'), idOf(event, 'piRequestId')];
    if (!ids.includes(options.id)) return false;
  }
  if (since !== undefined) {
    const rawTime = text(event.time);
    const parsed = rawTime ? Date.parse(rawTime) : Number.NaN;
    if (!Number.isFinite(parsed) || parsed < since) return false;
  }
  return true;
}

export interface DiagnosticSink {
  write(data: string): Promise<void> | void;
  signal?: AbortSignal;
}

function stdoutSink(): DiagnosticSink {
  return {
    write: (data) =>
      new Promise<void>((resolve, reject) => {
        process.stdout.write(data, (error) => (error ? reject(error) : resolve()));
      }),
  };
}

function noteGap(message: string): void {
  console.error(`[loom] diagnostic log read gap: ${message}`);
}

function toEvent(line: Buffer, order: number, offset: number): DiagnosticEvent | undefined {
  const body = line.toString('utf8').trim();
  if (!body) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    noteGap(`Cannot parse record at byte ${offset}; skipped`);
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    noteGap(`Record at byte ${offset} is not an object; skipped`);
    return undefined;
  }
  const raw = parsed as Record<string, unknown>;
  const rawTime = text(raw.time);
  const parsedTime = rawTime ? Date.parse(rawTime) : Number.NaN;
  return { raw, ...(Number.isFinite(parsedTime) ? { time: parsedTime } : {}), order, offset };
}

async function alignStart(handle: FileHandle, size: number): Promise<number> {
  let start = size > snapshotBytes ? size - snapshotBytes : 0;
  if (!start) return 0;
  const buffer = Buffer.alloc(4096);
  while (start < size) {
    const { bytesRead } = await handle.read(
      buffer,
      0,
      Math.min(buffer.length, size - start),
      start,
    );
    if (!bytesRead) return size;
    const index = buffer.subarray(0, bytesRead).indexOf(10);
    if (index >= 0) return start + index + 1;
    start += bytesRead;
  }
  return size;
}

function consume(
  cursor: Cursor,
  chunk: Buffer,
  absolute: number,
  order: number,
  events: DiagnosticEvent[],
  reported: { corrupt: boolean },
): void {
  let data = chunk;
  while (data.length) {
    if (cursor.discarding) {
      const skip = data.indexOf(10);
      if (skip < 0) return;
      absolute += skip + 1;
      data = data.subarray(skip + 1);
      cursor.discarding = false;
      cursor.partial = Buffer.alloc(0);
      cursor.partialStart = absolute;
      continue;
    }
    const index = data.indexOf(10);
    if (index < 0) {
      if (!cursor.partial.length) cursor.partialStart = absolute;
      cursor.partial = Buffer.concat([cursor.partial, data]);
      if (cursor.partial.length > maxLineBytes) {
        cursor.partial = Buffer.alloc(0);
        cursor.discarding = true;
        if (!reported.corrupt) {
          reported.corrupt = true;
          noteGap(`Skipping oversized record (> ${maxLineBytes} bytes)`);
        }
      }
      return;
    }
    const lineStart = cursor.partial.length ? cursor.partialStart : absolute;
    const lineLength = cursor.partial.length + index;
    const line = cursor.partial.length
      ? Buffer.concat([cursor.partial, data.subarray(0, index)])
      : data.subarray(0, index);
    cursor.partial = Buffer.alloc(0);
    absolute += index + 1;
    data = data.subarray(index + 1);
    cursor.partialStart = absolute;
    if (lineLength > maxLineBytes) {
      if (!reported.corrupt) {
        reported.corrupt = true;
        noteGap(`Skipping oversized record (> ${maxLineBytes} bytes)`);
      }
      continue;
    }
    const event = toEvent(line, order, lineStart);
    if (event) events.push(event);
  }
}

async function advance(stream: Stream, initial: boolean): Promise<DiagnosticEvent[]> {
  const found = new Map<string, { handle: FileHandle; size: number }>();
  let error = '';
  for (const path of [`${stream.path}.1`, stream.path]) {
    try {
      const handle = await open(path, 'r');
      try {
        const stat = await handle.stat();
        if (!stat.isFile())
          throw Object.assign(new Error('Expected a log file'), { code: 'EISDIR' });
        const identity = `${stat.dev}:${stat.ino}`;
        const duplicate = found.get(identity);
        if (duplicate) await handle.close();
        else found.set(identity, { handle, size: stat.size });
      } catch (failure) {
        await handle.close();
        throw failure;
      }
    } catch (failure) {
      const reason = (failure as NodeJS.ErrnoException).code ?? '';
      if (reason === 'ENOENT') continue;
      if (!['ENOTDIR', 'EISDIR', 'EACCES', 'EPERM', 'EBUSY'].includes(reason)) throw failure;
      error = reason;
      if (stream.error !== reason) console.error(`Unable to read ${path} (${reason}), retrying`);
    }
  }
  stream.error = error;

  // Identities still reachable by name; `found` is consumed below, the cursor prune must not use it.
  const alive = new Set(
    [...found.keys(), ...stream.cursors.keys()].filter((identity) => found.has(identity)),
  );
  const queue: Array<{ identity: string; handle: FileHandle; size: number; reused: boolean }> = [];
  for (const [identity, cursor] of stream.cursors) {
    const entry = found.get(identity);
    if (entry) {
      await entry.handle.close();
      found.delete(identity);
      queue.push({ identity, handle: cursor.handle, size: entry.size, reused: true });
      continue;
    }
    const stat = await cursor.handle.stat();
    queue.push({ identity, handle: cursor.handle, size: stat.size, reused: true });
  }
  for (const [identity, entry] of found)
    queue.push({ identity, handle: entry.handle, size: entry.size, reused: false });

  const events: DiagnosticEvent[] = [];
  const reported = { corrupt: false };
  for (const item of queue) {
    let cursor = stream.cursors.get(item.identity);
    if (!cursor) {
      const start = initial ? await alignStart(item.handle, item.size) : 0;
      if (initial && start > 0 && !stream.gap) {
        stream.gap = true;
        noteGap(`${stream.path}: reading only the last ${snapshotBytes / (1024 * 1024)} MiB`);
      }
      cursor = {
        handle: item.handle,
        offset: start,
        partial: Buffer.alloc(0),
        partialStart: start,
        discarding: false,
      };
      stream.cursors.set(item.identity, cursor);
    }
    cursor.handle = item.handle;
    if (item.size < cursor.offset) {
      cursor.offset = 0;
      cursor.partial = Buffer.alloc(0);
      cursor.partialStart = 0;
      cursor.discarding = false;
    }
    const buffer = Buffer.alloc(readBytes);
    while (cursor.offset < item.size) {
      const length = Math.min(buffer.length, item.size - cursor.offset);
      const { bytesRead } = await cursor.handle.read(buffer, 0, length, cursor.offset);
      if (!bytesRead) break;
      const absolute = cursor.offset;
      cursor.offset += bytesRead;
      consume(cursor, buffer.subarray(0, bytesRead), absolute, stream.order, events, reported);
    }
  }
  // A retryable open error hides a named file's identity for this round. Reclaiming its drained
  // cursor then would make the next successful poll restart at offset 0 and replay all history.
  if (!error) {
    for (const [identity, cursor] of stream.cursors) {
      // A handle no path points at can never receive more bytes, so reclaim it once drained;
      // a still-named file must keep its cursor or its whole content would be re-read next poll.
      if (alive.has(identity)) continue;
      if (cursor.offset < (await cursor.handle.stat()).size) continue;
      await cursor.handle.close();
      stream.cursors.delete(identity);
    }
  }
  return events;
}

export const summaryWindowMs = 30_000;
const summaryKeys = 128;

export interface DiagnosticSummary {
  /**
   * Returns the line to print now, or undefined when the event joined an open window.
   * The first event of a key always prints, so its wording stays authoritative.
   */
  add(key: string, line: string, source: DiagnosticSource): string | undefined;
  /** Lines for windows that reached 30 seconds with more than one event. */
  expire(): string[];
}

export function summaryKey(raw: Record<string, unknown>, source: DiagnosticSource): string {
  const name = text(raw.event) ?? '';
  const target =
    source === 'startup' || source === 'transport'
      ? `${text(raw.directoryKey) ?? ''}|${typeof raw.port === 'number' ? raw.port : ''}`
      : name === 'slow_storage_job'
        ? `${text(raw.method) ?? ''}|${text(raw.priority) ?? ''}`
        : '';
  return [source, name, text(raw.stage) ?? '', text(raw.reason) ?? '', target].join('|');
}

// A recovery or dropped-log line must never hide inside a window: a warning that later cleared
// looks identical to one that never happened.
const directEvents = new Set(['startup_ready', 'replay_saved', 'log_dropped']);

export function isDirectEvent(raw: Record<string, unknown>): boolean {
  return directEvents.has(text(raw.event) ?? '');
}

export function createDiagnosticSummary(
  now: () => number,
  windowMs = summaryWindowMs,
): DiagnosticSummary {
  const active = new Map<string, { line: string; unit: string; count: number; deadline: number }>();
  return {
    add(key, line, source) {
      const open = active.get(key);
      if (open) {
        open.count++;
        return undefined;
      }
      const unit = source === 'recording' ? 'record' : 'time';
      if (active.size >= summaryKeys) return line;
      active.set(key, { line, unit, count: 1, deadline: now() + windowMs });
      return line;
    },
    expire() {
      const lines: string[] = [];
      for (const [key, open] of active) {
        if (open.deadline > now()) continue;
        active.delete(key);
        // The first occurrence already printed its own line, so report only the rest.
        if (open.count > 1) {
          const remaining = open.count - 1;
          lines.push(
            `${open.line} (${remaining} more ${open.unit}${remaining === 1 ? '' : 's'} within ${windowMs / 1000}s)`,
          );
        }
      }
      return lines;
    },
  };
}

function byTime(a: DiagnosticEvent, b: DiagnosticEvent): number {
  return (a.time ?? 0) - (b.time ?? 0) || a.order - b.order || a.offset - b.offset;
}

async function render(
  event: DiagnosticEvent,
  options: DiagnosticViewOptions,
  sink: DiagnosticSink,
): Promise<void> {
  if (options.mode === 'json') {
    await sink.write(`${JSON.stringify(event.raw)}\n`);
    return;
  }
  await sink.write(`${shortLine(event.raw, event.order)}\n`);
}

export async function followDiagnostics(
  dataDir: string,
  fallbackPath: string,
  options: DiagnosticViewOptions,
  sink: DiagnosticSink = stdoutSink(),
  windowMs = summaryWindowMs,
): Promise<void> {
  const streams: Stream[] = [
    { path: join(dataDir, 'recording.jsonl'), order: 0 },
    { path: join(dataDir, 'startup.jsonl'), order: 1 },
    { path: fallbackPath, order: 2 },
  ].map((stream) => ({ ...stream, cursors: new Map(), error: '', gap: false }));
  const since = options.sinceMs === undefined ? undefined : Date.now() - options.sinceMs;
  const wholeWindow = options.sinceMs !== undefined || options.id !== undefined;
  const selectedDirectoryKey = options.directory === undefined ? undefined : directoryKey(dataDir);
  const matches = ({ raw, order }: DiagnosticEvent) =>
    (selectedDirectoryKey === undefined ||
      order !== 2 ||
      raw.directoryKey === selectedDirectoryKey) &&
    matchesFilters(raw, order, options, since);

  // Windows only collapse the live tail; history is already a bounded, numbered sample and
  // --id/--json must stay one line per event.
  const summary =
    options.mode === 'short' && options.id === undefined
      ? createDiagnosticSummary(() => performance.now(), windowMs)
      : undefined;
  try {
    const snapshot: DiagnosticEvent[] = [];
    for (const stream of streams) snapshot.push(...(await advance(stream, true)));
    const initial = snapshot.filter(matches).sort(byTime);
    // --id can include untimed legacy records. --since requires a valid time.
    const shown = wholeWindow
      ? initial
      : initial.filter((event) => event.time !== undefined).slice(-initialEvents);
    for (const event of shown) await render(event, options, sink);

    for (;;) {
      if (sink.signal?.aborted) throw sink.signal.reason;
      await delay(pollMs);
      const batch: DiagnosticEvent[] = [];
      for (const stream of streams) batch.push(...(await advance(stream, false)));
      batch.sort(byTime);
      for (const event of batch) {
        if (!matches(event)) continue;
        if (!summary || isDirectEvent(event.raw)) {
          await render(event, options, sink);
          continue;
        }
        const source = diagnosticSource(event.raw, event.order);
        const key = summaryKey(event.raw, source);
        const line = summary.add(key, shortLine(event.raw, event.order), source);
        if (line) await sink.write(`${line}\n`);
      }
      // Expiry cannot wait for the next event: silence is exactly when the count matters.
      if (summary) for (const line of summary.expire()) await sink.write(`${line}\n`);
    }
  } finally {
    // Abort is how the command exits, so open handles must be released here rather than at exit.
    for (const stream of streams)
      for (const cursor of stream.cursors.values()) await cursor.handle.close().catch(() => {});
  }
}
