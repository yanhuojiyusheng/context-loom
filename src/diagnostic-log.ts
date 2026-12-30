import { createHash } from 'node:crypto';
import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const maxFileBytes = 2 * 1024 * 1024;
const maxPending = 1024;
const batchSize = 128;
const retryMs = 5000;

// Worker errors carry codes separately. Messages and stacks can embed request content.
export function diagnosticError(error: unknown) {
  const { code, errcode, name } = (error ?? {}) as {
    code?: unknown;
    errcode?: unknown;
    name?: unknown;
  };
  const safeCode =
    typeof code === 'string' && /^(?:E[A-Z0-9_]{1,47}|LOOM_[A-Z_]{1,42})$/.test(code);
  return {
    ...(safeCode ? { code } : {}),
    ...(!safeCode &&
    typeof name === 'string' &&
    /^(?:Error|TypeError|RangeError|SyntaxError|AbortError|TimeoutError)$/.test(name)
      ? { type: name }
      : {}),
    ...(typeof errcode === 'number' && Number.isSafeInteger(errcode)
      ? { sqliteCode: errcode }
      : {}),
  };
}

/**
 * Stable, non-reversible marker for a data directory. The fallback log is shared by every data
 * directory on the machine, so startup and transport events carry this key instead of a path.
 */
export function directoryKey(dataDir: string): string {
  return createHash('sha256').update(resolve(dataDir)).digest('hex');
}

export type DiagnosticSource = 'startup' | 'recording' | 'transport' | 'replay';
export type DiagnosticLevel = 'info' | 'warn' | 'error';
/** Event names the writer knows how to sanitize; anything else is refused, not passed through. */
export type DiagnosticEventName =
  | 'startup_failed'
  | 'startup_ready'
  | 'write_failed'
  | 'slow_storage_job'
  | 'queue_drain_failed'
  | 'request_bypassed'
  | 'replay_pass_failed'
  | 'replay_saved'
  | 'log_dropped';

const eventSources: Record<DiagnosticEventName, DiagnosticSource> = {
  startup_failed: 'startup',
  startup_ready: 'startup',
  write_failed: 'recording',
  slow_storage_job: 'recording',
  queue_drain_failed: 'recording',
  request_bypassed: 'transport',
  replay_pass_failed: 'replay',
  replay_saved: 'replay',
  log_dropped: 'recording',
};
const eventLevels: Record<DiagnosticEventName, DiagnosticLevel> = {
  startup_failed: 'error',
  startup_ready: 'info',
  write_failed: 'warn',
  slow_storage_job: 'warn',
  queue_drain_failed: 'error',
  request_bypassed: 'warn',
  replay_pass_failed: 'warn',
  replay_saved: 'info',
  log_dropped: 'warn',
};
const eventReasons: Record<DiagnosticEventName, ReadonlySet<string>> = {
  startup_failed: new Set([
    'invalid_address',
    'invalid_port',
    'port_occupied',
    'directory_locked',
    'directory_mismatch',
    'probe_failed',
    'child_exited',
    'ready_timeout',
    'launch_failed',
  ]),
  startup_ready: new Set(['probe_ready']),
  write_failed: new Set([
    'queue_max_items',
    'queue_max_bytes',
    'queue_closed',
    'write_timeout',
    'storage_failed',
    'payload_store_failed',
  ]),
  slow_storage_job: new Set(['complete', 'failed', 'timeout']),
  queue_drain_failed: new Set(['write_timeout']),
  request_bypassed: new Set(['service_not_ready', 'connection_refused']),
  replay_pass_failed: new Set([
    'storage_failed',
    'journal_read_failed',
    'journal_write_failed',
    'journal_cleanup_failed',
    'replay_timeout',
    'send_failed',
    'replay_pass_error',
  ]),
  replay_saved: new Set(['complete', 'error', 'interrupted']),
  log_dropped: new Set(),
};
const stages: ReadonlySet<string> = new Set([
  'configuration',
  'probe',
  'bind',
  'data_directory',
  'coordinate_launch',
  'cli_access',
  'open_output',
  'spawn',
  'await_ready',
  'directory_locked',
  'directory_mismatch',
  'child_exited',
  'ready_timeout',
  'request',
  'response',
  'replay',
  'pi_payload',
  'directory',
  'read',
  'write',
  'terminal',
  'send',
  'cleanup',
]);
export function diagnosticStage(value: unknown): string | undefined {
  return typeof value === 'string' && stages.has(value) ? value : undefined;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const storageMethod = /^[a-z][a-zA-Z0-9]{1,47}$/;
const storagePriorities: ReadonlySet<string> = new Set([
  'live',
  'payload',
  'interactive',
  'background',
  'overview',
]);

/** Per-event field allowlist: an event can never carry a field it has no business reporting. */
const eventFields: Record<DiagnosticEventName, ReadonlySet<keyof DiagnosticEvent>> = {
  startup_failed: new Set([
    'reason',
    'stage',
    'port',
    'directoryKey',
    'childPid',
    'listenProbe',
    'outputOffset',
    'exitCode',
    'signal',
    'elapsedMs',
    'output',
    'error',
  ]),
  startup_ready: new Set(['reason', 'port', 'directoryKey', 'elapsedMs']),
  write_failed: new Set([
    'reason',
    'stage',
    'recordId',
    'piRequestId',
    'requestBytes',
    'limit',
    'pendingItems',
    'pendingBytes',
    'limitItems',
    'limitBytes',
    'writeBytes',
    'error',
  ]),
  slow_storage_job: new Set(['reason', 'method', 'priority', 'elapsedMs']),
  queue_drain_failed: new Set(['reason', 'error']),
  request_bypassed: new Set(['reason', 'piRequestId', 'directoryKey']),
  replay_pass_failed: new Set([
    'reason',
    'stage',
    'recordId',
    'piRequestId',
    'directoryKey',
    'count',
    'error',
  ]),
  replay_saved: new Set(['reason', 'recordId', 'piRequestId']),
  log_dropped: new Set(['count']),
};

/**
 * A structured diagnostic. `time`, `pid`, `version`, `event`, `source` and `level` are owned by
 * the writer; every other field must pass a per-field whitelist, so request text, headers and
 * raw exception messages can never be logged by accident.
 */
export interface DiagnosticEvent {
  event: DiagnosticEventName;
  reason?: string;
  stage?: string;
  port?: number;
  directoryKey?: string;
  childPid?: number;
  listenProbe?: 'connected' | 'refused' | 'timeout' | 'error';
  outputOffset?: number;
  exitCode?: number;
  signal?: string;
  elapsedMs?: number;
  method?: string;
  priority?: 'live' | 'payload' | 'interactive' | 'background' | 'overview';
  recordId?: string;
  piRequestId?: string;
  requestBytes?: number;
  limit?: 'items' | 'bytes';
  pendingItems?: number;
  pendingBytes?: number;
  limitItems?: number;
  limitBytes?: number;
  writeBytes?: number;
  count?: number;
  /** Fixed file name for the child's raw output; never a path chosen by the caller. */
  output?: 'service.log';
  error?: unknown;
}

function count(value: unknown, max = Number.MAX_SAFE_INTEGER): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max
    ? value
    : undefined;
}

function safeFields(event: DiagnosticEventName, entry: DiagnosticEvent): Record<string, unknown> {
  const allowed = eventFields[event];
  const reasons = eventReasons[event];
  const fields: Record<string, unknown> = {};
  if (allowed.has('reason') && entry.reason !== undefined && reasons.has(entry.reason))
    fields.reason = entry.reason;
  const stage = diagnosticStage(entry.stage);
  if (allowed.has('stage') && stage !== undefined) fields.stage = stage;
  const port = count(entry.port, 65535);
  if (allowed.has('port') && port !== undefined && port > 0) fields.port = port;
  if (allowed.has('listenProbe')) {
    const probe = entry.listenProbe;
    if (probe === 'connected' || probe === 'refused' || probe === 'timeout' || probe === 'error')
      fields.listenProbe = probe;
  }
  if (
    allowed.has('directoryKey') &&
    typeof entry.directoryKey === 'string' &&
    /^[0-9a-f]{64}$/.test(entry.directoryKey)
  )
    fields.directoryKey = entry.directoryKey;
  for (const [key, max] of [
    ['childPid', 2 ** 31],
    ['outputOffset', Number.MAX_SAFE_INTEGER],
    ['exitCode', 255],
    ['elapsedMs', 24 * 60 * 60 * 1000],
    ['requestBytes', Number.MAX_SAFE_INTEGER],
    ['pendingItems', Number.MAX_SAFE_INTEGER],
    ['pendingBytes', Number.MAX_SAFE_INTEGER],
    ['limitItems', Number.MAX_SAFE_INTEGER],
    ['limitBytes', Number.MAX_SAFE_INTEGER],
    ['writeBytes', Number.MAX_SAFE_INTEGER],
    ['count', Number.MAX_SAFE_INTEGER],
  ] as const) {
    if (!allowed.has(key)) continue;
    const value = count(entry[key], max);
    if (value !== undefined) fields[key] = value;
  }
  if (allowed.has('limit') && (entry.limit === 'items' || entry.limit === 'bytes'))
    fields.limit = entry.limit;
  if (allowed.has('method') && typeof entry.method === 'string' && storageMethod.test(entry.method))
    fields.method = entry.method;
  if (
    allowed.has('priority') &&
    typeof entry.priority === 'string' &&
    storagePriorities.has(entry.priority)
  )
    fields.priority = entry.priority;
  if (
    allowed.has('signal') &&
    typeof entry.signal === 'string' &&
    /^SIG[A-Z0-9]{1,10}$/.test(entry.signal)
  )
    fields.signal = entry.signal;
  if (allowed.has('output') && entry.output === 'service.log') fields.output = 'service.log';
  if (allowed.has('recordId') && typeof entry.recordId === 'string' && uuid.test(entry.recordId))
    fields.recordId = entry.recordId;
  if (
    allowed.has('piRequestId') &&
    typeof entry.piRequestId === 'string' &&
    uuid.test(entry.piRequestId)
  )
    fields.piRequestId = entry.piRequestId;
  if (allowed.has('error')) {
    const error = diagnosticError(entry.error);
    if (Object.keys(error).length) fields.error = error;
  }
  return fields;
}

async function append(path: string, data: string): Promise<void> {
  try {
    if ((await stat(path)).size + Buffer.byteLength(data) > maxFileBytes)
      await rename(path, `${path}.1`);
  } catch (error) {
    // A different launcher may have just rotated the startup log.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await appendFile(path, data, { mode: 0o600 });
}

/** Bounded, best-effort diagnostics. Callers supply only approved metadata. */
export class DiagnosticLog {
  private readonly lines: string[] = [];
  private pending: Promise<void> | undefined;
  private dropped = 0;
  private retryAt = 0;

  private readonly path: string;
  private readonly fallbackPath: string | undefined;

  constructor(path: string, fallbackPath?: string) {
    this.path = path;
    this.fallbackPath = fallbackPath;
  }

  private line(event: string, fields: Record<string, unknown>): string {
    return `${JSON.stringify({ time: new Date().toISOString(), pid: process.pid, event, ...fields })}\n`;
  }

  private write(event: DiagnosticEventName, fields: Record<string, unknown>): void {
    if (this.lines.length >= maxPending || Date.now() < this.retryAt) {
      this.dropped++;
      return;
    }
    this.lines.push(this.line(event, fields));
    this.pending ??= new Promise<void>((resolve) => setImmediate(resolve)).then(() => this.drain());
  }

  /**
   * Structured entry point: the event name, source and level come from fixed tables and every
   * detail passes a whitelist, so a diagnostic can never carry request content or a raw message.
   */
  writeDiagnostic(entry: DiagnosticEvent): void {
    this.write(entry.event, {
      version: 1,
      level: eventLevels[entry.event],
      source:
        entry.event === 'write_failed' && entry.stage === 'replay'
          ? 'replay'
          : eventSources[entry.event],
      ...safeFields(entry.event, entry),
    });
  }

  private async drain(): Promise<void> {
    try {
      while (this.lines.length) {
        const batch = this.lines.splice(0, batchSize);
        const dropped = this.dropped;
        this.dropped = 0;
        const data =
          batch.join('') +
          (dropped
            ? this.line('log_dropped', {
                version: 1,
                level: 'warn',
                source: 'recording',
                count: dropped,
              })
            : '');
        try {
          await mkdir(dirname(this.path), { recursive: true });
          await append(this.path, data);
        } catch (error) {
          if (this.fallbackPath) {
            try {
              await mkdir(dirname(this.fallbackPath), { recursive: true });
              await append(this.fallbackPath, data);
              continue;
            } catch {
              // Both files are unavailable. Report one safe sample below.
            }
          }
          this.dropped += dropped + batch.length + this.lines.length;
          this.lines.length = 0;
          this.retryAt = Date.now() + retryMs;
          console.error(
            `[loom] Diagnostic log unavailable (${JSON.stringify(diagnosticError(error))}), dropped ${this.dropped} entries.`,
          );
        }
      }
    } finally {
      this.pending = undefined;
    }
  }

  async flush(timeoutMs = 500): Promise<void> {
    if (!this.pending && this.dropped > 0 && Date.now() >= this.retryAt) {
      const dropped = this.dropped;
      this.dropped = 0;
      this.lines.push(
        this.line('log_dropped', {
          version: 1,
          level: 'warn',
          source: 'recording',
          count: dropped,
        }),
      );
      this.pending = this.drain();
    }
    if (!this.pending) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
