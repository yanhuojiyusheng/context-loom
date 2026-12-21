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
  if (name === 'write_failed' || name === 'queue_drain_failed') return 'recording';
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
  const port = typeof event.port === 'number' ? `${event.port} ` : '';
  switch (resolved) {
    case 'invalid_address':
      return '监听地址无效，Loom 未启动';
    case 'invalid_port':
      return '端口配置无效，Loom 未启动';
    case 'port_occupied':
      return `${port}端口被其他服务占用，Loom 未启动`;
    case 'directory_locked':
      return '数据目录仍被占用，Loom 未启动';
    case 'directory_mismatch':
      return '其他服务正在使用该数据目录，Loom 未启动';
    case 'probe_failed':
      return '服务报告启动失败，Loom 未启动';
    case 'child_exited':
      return '服务进程提前退出，Loom 未启动';
    case 'ready_timeout':
      return '等待服务就绪超时，Loom 未启动';
    case 'launch_failed':
      return '无法拉起本地服务';
    case 'configuration':
      return '启动配置无效，Loom 未启动';
    default:
      return 'Loom 启动失败';
  }
}

function writeMessage(event: Record<string, unknown>, reason: string | undefined): string {
  if (reason === 'full') return '写入队列已满，记录未入库';
  if (reason === 'queue_max_items') return '写入队列达到条数上限，记录未入库';
  if (reason === 'queue_max_bytes') return '写入队列达到字节上限，记录未入库';
  if (reason === 'queue_closed') return '写入队列已关闭，记录未入库';
  if (reason === 'write_timeout') return '写入超时，记录可能缺失';
  const stage = text(event.stage);
  if (stage === 'request') return '请求记录未入库';
  if (stage === 'response') return '回复未落盘';
  if (stage === 'pi_payload') return '原始请求副本保存失败';
  if (stage === 'replay') return '补录记录保存失败';
  return '记录写入失败';
}

function replayPassMessage(reason: string | undefined): string {
  if (reason === 'journal_read_failed') return '补录存档读取失败';
  if (reason === 'journal_cleanup_failed') return '补录已确认，临时文件清理失败';
  if (reason === 'replay_pass_error') return '补录扫描失败';
  return '补录临时存档处理失败';
}

function replaySavedMessage(event: Record<string, unknown>): string {
  const status = text(event.status) ?? text(event.reason);
  if (status === 'error') return '已补录错误记录';
  if (status === 'interrupted') return '已补录中断记录';
  return '已补录请求及完整回复';
}

function bypassMessage(reason: string | undefined): string {
  return reason === 'connection_refused'
    ? '本地连接被拒绝，此次已尝试直连上游'
    : '本地服务未就绪，此次已尝试直连上游';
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
  if (name === 'startup_ready') return { source, level, message: '本地服务已就绪' };
  if (name === 'write_failed') return { source, level, message: writeMessage(event, reason) };
  if (name === 'queue_drain_failed')
    return { source, level, message: '停机时写入队列未排空，记录可能缺失' };
  if (name === 'replay_pass_failed') return { source, level, message: replayPassMessage(reason) };
  if (name === 'replay_saved') return { source, level, message: replaySavedMessage(event) };
  if (name === 'request_bypassed') return { source, level, message: bypassMessage(reason) };
  if (name === 'log_dropped') {
    const count = typeof event.count === 'number' ? event.count : 0;
    return { source, level, message: `诊断日志丢弃 ${count} 条记录` };
  }
  return { source, level, message: '原因未知' };
}

const labels: Record<DiagnosticSource, string> = {
  startup: '启动',
  recording: '保存',
  transport: '直连',
  replay: '补录',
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
  const time = Number.isFinite(parsed) ? localDateTime.format(parsed) : '时间未知';
  const record = idOf(event, 'recordId');
  const pi = idOf(event, 'piRequestId');
  const ids = `${record ? `  record=${record}` : ''}${pi ? `  pi=${pi}` : ''}`;
  // The fallback file mixes data directories, so an event without a directory key cannot be
  // attributed to the instance in front of you. Say so instead of implying it belongs there.
  const dirless = order === 2 && !text(event.directoryKey);
  const note = dirless ? '  备用日志，数据目录未知' : '';
  const stage = diagnosticStage(event.stage);
  const probe =
    event.event === 'startup_failed' && event.listenProbe === 'timeout' ? '  TCP 探测超时' : '';
  return `${time} ${level.toUpperCase().padEnd(5)} ${labels[source]}  ${message}${stage ? ` [${stage}]` : ''}${probe}${ids}${note}`;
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
  console.error(`[loom] 日志读取缺口：${message}`);
}

function toEvent(line: Buffer, order: number, offset: number): DiagnosticEvent | undefined {
  const body = line.toString('utf8').trim();
  if (!body) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    noteGap(`无法解析第 ${offset} 字节的记录，已跳过`);
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    noteGap(`第 ${offset} 字节的记录不是对象，已跳过`);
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
      data = data.subarray(skip + 1);
      cursor.discarding = false;
      cursor.partial = Buffer.alloc(0);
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
          noteGap(`跳过超过 ${maxLineBytes} 字节的过长记录`);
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
        noteGap(`跳过超过 ${maxLineBytes} 字节的过长记录`);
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
        noteGap(`${stream.path} 只读取末尾 ${snapshotBytes / (1024 * 1024)} MiB`);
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
  for (const [identity, cursor] of stream.cursors) {
    // A handle no path points at can never receive more bytes, so reclaim it once drained;
    // a still-named file must keep its cursor or its whole content would be re-read next poll.
    if (alive.has(identity)) continue;
    if (cursor.offset < (await cursor.handle.stat()).size) continue;
    await cursor.handle.close();
    stream.cursors.delete(identity);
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
      const unit = source === 'recording' ? '条' : '次';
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
        if (open.count > 1)
          lines.push(`${open.line}（${windowMs / 1000} 秒内另有 ${open.count - 1} ${open.unit}）`);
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
