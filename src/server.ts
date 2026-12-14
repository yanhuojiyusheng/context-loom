import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import { readdir, readFile, stat } from 'node:fs/promises';
import {
  createServer,
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { AsyncStorage } from './async-storage.ts';
import { auditFingerprint, auditInfo, auditSessionId } from './audit-turns.ts';
import {
  DetailService,
  isDetailBusyError,
  isDetailCancelled,
  type PiDetailResult,
} from './detail-service.ts';
import { DiagnosticLog, diagnosticError } from './diagnostic-log.ts';
import { isGoogleInteractionsRequest } from './google-interactions.ts';
import type { HomeSessionView } from './home-index.ts';
import { type EncodeOptions, encodeJson, encodeJsonParts } from './json-encode.ts';
import { PiCurrentBroker } from './pi-current.ts';
import { compactPiCurrentRequest, piCurrentPathValue } from './pi-current-compact.ts';
import {
  piContextRequest,
  piCurrentMessageOrigins,
  piCurrentRequest,
} from './pi-current-context.ts';
import { PiCurrentFiles } from './pi-current-files.ts';
import { piCurrentMaxBytes } from './pi-current-limits.ts';
import type { PiRecord } from './pi-history.ts';
import { PiPayloadStore } from './pi-payload.ts';
import { canonicalPiMessage } from './pi-reconstructed.ts';
import {
  isPiCapture,
  PiJournalReplayError,
  type PiReplayRecord,
  PiRequestJournal,
  piRequestJournalMaxBytes,
  validPiRequestId,
} from './pi-request-journal.ts';
import { PiSync } from './pi-sync.ts';
import {
  missingThinking,
  needsThinkingBackfill,
  requestThinking,
  thinkingDigest,
} from './pi-thinking.ts';
import { decodeResponse, object, requestContext, restoreReasoning } from './protocol.ts';
import {
  checkReadDeadline,
  defaultReadTimeoutMs,
  ReadDeadlineError,
  ReadWorkerRetiredError,
  readScope,
  runRead,
  waitForRead,
} from './read-deadline.ts';
import { projectRoot } from './service.ts';
import { firstUserTitle } from './session-title.ts';
import type { HomeSessionSort, HomeSortDirection, PiEntryRow, PiReplayOutcome } from './storage.ts';
import {
  isPiEntryBodyMissingError,
  isPiRevisionMismatch,
  isSessionCostHistoryChanged,
  isTransientStorageError,
  PiRevisionMismatchError,
} from './storage-errors.ts';
import { WriteQueue, type WriteQueueOptions, type WriteResult } from './write-queue.ts';

function isRetryableReadError(error: unknown): error is Error {
  return (
    error instanceof ReadDeadlineError ||
    error instanceof ReadWorkerRetiredError ||
    isDetailBusyError(error)
  );
}

const LIMIT = 32 * 1024 * 1024;
const ID = /^[a-f0-9-]{36}$/;
const hopHeaders = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];
function headersWithoutHop(headers: IncomingHttpHeaders) {
  const copy = { ...headers };
  for (const name of [
    ...hopHeaders,
    ...(headers.connection ?? '').split(',').map((name) => name.trim().toLowerCase()),
  ])
    delete copy[name];
  return copy;
}

// The proxy shares an origin with the Loom UI. Only headers that describe the forwarded model
// response itself may cross over; anything that steers the browser's document state, caching,
// cookies or navigation is dropped and re-decided here.
const forwardedHeaders = new Set([
  'content-type',
  'content-encoding',
  'content-length',
  'content-language',
  'content-disposition',
  'retry-after',
]);
function responseHeadersForProxy(headers: IncomingHttpHeaders): Record<string, string | string[]> {
  const copy = headersWithoutHop(headers);
  const forwarded: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(copy))
    if (value !== undefined && forwardedHeaders.has(name)) forwarded[name] = value;
  return {
    ...forwarded,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'content-security-policy':
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; sandbox",
  };
}
// A response that the browser would render as a document is a same-origin page, so its content is
// never handed to the client as an active type. Model media keeps its type; everything else is
// re-labelled inert so an unknown upstream type cannot execute in the Loom tab.
function inertMedia(contentType: string): string {
  const media = contentType.split(';', 1)[0]?.trim().toLowerCase();
  if (media === 'text/event-stream' || media === 'application/x-ndjson') return contentType;
  if (media === 'text/plain' || media === 'application/json') return contentType;
  if (/^application\/[a-z0-9.+-]+\+json$/.test(media ?? '')) return contentType;
  return 'text/plain; charset=utf-8';
}

export function isLocalhostHost(host: string): boolean {
  const match = /^(?:127\.0\.0\.1|localhost)(?::(\d+))?$/.exec(host);
  if (!match) return false;
  if (match[1] === undefined) return true;
  if (match[1].startsWith('0')) return false;
  const port = Number(match[1]);
  return port >= 1 && port <= 65535;
}

const BLOCKED_UPSTREAM_HOSTNAMES = new Set(['metadata.google.internal', 'metadata.goog']);

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

function normalizeIpv4Mapped(address: string): string {
  const lower = address.toLowerCase();
  if (!lower.startsWith('::ffff:')) return lower;
  const tail = lower.slice(7);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(tail)) return tail;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
  if (hex) {
    const hi = Number.parseInt(hex[1] ?? '0', 16);
    const lo = Number.parseInt(hex[2] ?? '0', 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return lower;
}

function isBlockedUpstreamIp(raw: string): boolean {
  const ip = normalizeIpv4Mapped(stripBrackets(raw.split('%', 1)[0] ?? raw));
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  if (ip === '::' || ip === '0:0:0:0:0:0:0:0') return true;
  if (/^fe[89ab][0-9a-f]:/.test(ip)) return true;
  if (ip === 'fd00:ec2::254' || ip === 'fd00:0ec2:0000:0000:0000:0000:0000:0254') return true;
  return false;
}

function isBlockedUpstreamHost(hostname: string): boolean {
  const host = stripBrackets(hostname).toLowerCase().replace(/\.$/, '');
  if (BLOCKED_UPSTREAM_HOSTNAMES.has(host)) return true;
  return isBlockedUpstreamIp(host);
}

function isLoopbackHost(hostname: string): boolean {
  const host = stripBrackets(hostname).toLowerCase().replace(/\.$/, '');
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

const safeUpstreamLookup: NonNullable<import('node:http').RequestOptions['lookup']> = (
  hostname,
  options,
  callback,
) => {
  const cb = typeof options === 'function' ? options : callback;
  const opts = typeof options === 'function' ? {} : options;
  dnsLookup(hostname, opts, (error, address, family) => {
    if (error) {
      cb(error, '', 0);
      return;
    }
    if (Array.isArray(address)) {
      if (address.some((entry) => isBlockedUpstreamIp(entry.address))) {
        const blocked = new Error('Blocked upstream IP address');
        (blocked as NodeJS.ErrnoException).code = 'ERR_BLOCKED_UPSTREAM';
        cb(blocked, [], 0);
        return;
      }
      (cb as (err: null, addresses: typeof address) => void)(null, address);
      return;
    }
    if (isBlockedUpstreamIp(address)) {
      const blocked = new Error('Blocked upstream IP address');
      (blocked as NodeJS.ErrnoException).code = 'ERR_BLOCKED_UPSTREAM';
      cb(blocked, '', 0);
      return;
    }
    cb(null, address, family);
  });
};
// pi 的会话标题规则是「重命名后的名字，否则首条用户消息」，这里照同一规则取值。
function headerText(value: string | string[] | undefined): string | null {
  const text = Array.isArray(value) ? value[0] : value;
  if (!text) return null;
  let decoded = text;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    // 不是百分号编码时按原样使用，保留对旧记录的兼容。
  }
  const cleaned = decoded.replace(/[\r\n\t]+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 200) : null;
}
// 请求体的 messages 只在这里取一次：缺字段或格式不对时退回空数组，显示层不抛错。
function requestMessages(value: unknown): unknown[] {
  const messages = requestContext(object(value)).messages;
  return Array.isArray(messages) ? messages : [];
}
export function firstUserText(messages: unknown): string | null {
  return firstUserTitle(messages);
}
// 告警要留下原因，否则只剩一句通用提示，无法定位是哪个存储或同步调用失败。
function errorReason(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? `: ${error.cause.message}` : '';
    return `${error.message}${cause}`;
  }
  return String(error);
}
const staleBuildWarning = '网页资源比 web/*.ts 旧：请运行 pnpm build 后刷新页面。';
// 网页脚本是编译产物；缺失或过期时给页面一句能看懂的话，而不是空白页或 500。
async function webBuildState(root: string): Promise<'missing' | 'stale' | 'ready'> {
  let appBuiltAt: number;
  try {
    appBuiltAt = (await stat(join(root, 'dist/web/app.js'))).mtimeMs;
  } catch {
    return 'missing';
  }
  try {
    for (const name of await readdir(join(root, 'web'))) {
      if (!name.endsWith('.ts')) continue;
      const sourceAt = (await stat(join(root, 'web', name))).mtimeMs;
      const outPath = join(root, 'dist/web', `${name.slice(0, -3)}.js`);
      let outAt: number;
      try {
        outAt = (await stat(outPath)).mtimeMs;
      } catch {
        return 'stale';
      }
      if (sourceAt > outAt || (name === 'app.ts' && sourceAt > appBuiltAt)) return 'stale';
    }
    return 'ready';
  } catch {
    return 'ready';
  }
}
const missingBuildScript =
  "document.body.textContent = '网页资源尚未构建：请在项目目录运行 pnpm build 后刷新页面。';";
async function serializeDetailFrame(value: unknown, encode?: EncodeOptions): Promise<Uint8Array> {
  const bytes = await encodeJson(value, encode);
  checkReadDeadline();
  const frame = new Uint8Array(bytes.byteLength + 1);
  frame.set(bytes, 0);
  frame[bytes.byteLength] = 0x0a;
  return frame;
}
async function writeDetailFrame(res: ServerResponse, frame: Uint8Array): Promise<boolean> {
  const signal = readScope.getStore();
  checkReadDeadline();
  if (res.destroyed || res.writableEnded) return false;
  if (res.write(frame)) return true;
  return new Promise<boolean>((resolve) => {
    const finish = (ready: boolean) => {
      res.off('drain', drained);
      res.off('close', closed);
      res.off('error', closed);
      signal?.removeEventListener('abort', closed);
      resolve(ready);
    };
    const drained = () => finish(true);
    const closed = () => finish(false);
    res.once('drain', drained);
    res.once('close', closed);
    res.once('error', closed);
    signal?.addEventListener('abort', closed, { once: true });
  });
}
function json(res: ServerResponse, status: number, value: unknown) {
  checkReadDeadline();
  const body = JSON.stringify(value);
  checkReadDeadline();
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}
/**
 * Same contract as `json`, but the body is serialized in slices that hand the event loop back to
 * the deadline timer. A page of full records takes hundreds of milliseconds to stringify; doing it
 * in one call means the read deadline can only fire after all the work, so the caller would answer
 * 503 only once the whole body was already built. Slicing lets an expired read answer before that.
 */
async function jsonRead(
  res: ServerResponse,
  status: number,
  value: unknown,
  encode?: EncodeOptions,
) {
  checkReadDeadline();
  const { parts, total } = await encodeJsonParts(value, encode);
  checkReadDeadline();
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': total,
  });
  for (const part of parts) {
    if (!(await writeDetailFrame(res, part))) return;
  }
  if (!res.destroyed && !res.writableEnded) res.end();
}
/** Stable reason codes for a failed disk write; the queue limit decides items versus bytes. */
function writeFailureReason(result: Extract<WriteResult, { ok: false }>): string {
  switch (result.reason) {
    case 'full':
      return result.limit === 'items' ? 'queue_max_items' : 'queue_max_bytes';
    case 'closed':
      return 'queue_closed';
    case 'timeout':
      return 'write_timeout';
    default:
      return 'storage_failed';
  }
}

const defaultOverviewTimeoutMs = 120_000;

export function createLoomServer({
  dataDir,
  storage = new AsyncStorage(join(dataDir, 'loom.sqlite')),
  queueOptions,
  piRoots,
  piStorageFormat = 'requests',
  requestBodyTimeoutMs = 120_000,
  readTimeoutMs = defaultReadTimeoutMs,
  overviewTimeoutMs = defaultOverviewTimeoutMs,
  piUploadMaxBytes = Math.max(piCurrentMaxBytes, piRequestJournalMaxBytes),
  webRoot = projectRoot,
  encode,
}: {
  dataDir: string;
  storage?: AsyncStorage;
  queueOptions?: WriteQueueOptions;
  piRoots?: string[];
  /** Compatibility mode for legacy entry-level APIs; normal sync stores requests. */
  piStorageFormat?: 'requests' | 'entries';
  requestBodyTimeoutMs?: number;
  readTimeoutMs?: number;
  /** Independent deadline for background full-database overview refreshes. */
  overviewTimeoutMs?: number;
  piUploadMaxBytes?: number;
  webRoot?: string;
  /** Slice sizes for read-response encoding; tests inject a yield to observe hand-offs. */
  encode?: EncodeOptions;
}) {
  const agentDir = process.env.PI_CODING_AGENT_DIR
    ? resolve(process.env.PI_CODING_AGENT_DIR.replace(/^~(?=$|[\\/])/, homedir()))
    : join(homedir(), '.pi', 'agent');
  const roots = piRoots ?? [
    join(agentDir, 'sessions'),
    ...(process.env.LOOM_PI_SESSION_DIRS ?? '')
      .split(delimiter)
      .filter(Boolean)
      .map((root) => resolve(root.replace(/^~(?=$|[\\/])/, homedir()))),
  ];
  const sync = new PiSync(storage, { roots, storageFormat: piStorageFormat });
  const proxyLoopId = randomUUID();
  let piMutation = false;
  let costTotalsPending: ReturnType<AsyncStorage['listSessionCostTotals']> | undefined;
  let syncStarted = false;
  const sessionRequests = new Map<string, number>();
  // Shared with the storage worker: 0 accepts arrivals, 1 cancels cleanup, 2 seals commit.
  let cleanupActivity: { session: string; state: Int32Array<SharedArrayBuffer> } | undefined;
  const warnings = new Map<string, { count: number; firstAt: string; lastAt: string }>();
  let warningsOmitted = 0;
  const warn = (message: string, printedMessage: string | false = message) => {
    const now = new Date().toISOString();
    const previous = warnings.get(message);
    if (previous) {
      previous.count++;
      previous.lastAt = now;
      return;
    }
    warnings.set(message, { count: 1, firstAt: now, lastAt: now });
    if (warnings.size > 20) {
      const oldest = warnings.entries().next().value;
      if (oldest) {
        warningsOmitted += oldest[1].count;
        warnings.delete(oldest[0]);
      }
    }
    if (printedMessage !== false) console.error(`[loom] ${printedMessage}`);
  };
  const warnError = (message: string, error: unknown) => {
    const details = diagnosticError(error);
    const printed = Object.keys(details).length ? `${message} ${JSON.stringify(details)}` : message;
    warn(`${message}：${errorReason(error)}`, printed);
  };
  const active = new Set<string>();
  let shuttingDown = false;
  let homeCacheTimer: ReturnType<typeof setTimeout> | undefined;
  let homeCachePending: Promise<void> | undefined;
  let homeCacheRetryMs = 0;
  let overviewTimer: ReturnType<typeof setTimeout> | undefined;
  let overviewNextAt = 0;
  let overviewRetryMs = 1000;
  let overviewErrorRetryMs = 30_000;
  let overviewHistoryChanged = false;
  let overviewError: string | null = null;
  let overviewSnapshot: Awaited<ReturnType<AsyncStorage['homeOverviewSnapshot']>> | undefined;
  const homeController = new AbortController();
  const backgroundRead = <T>(work: () => Promise<T>) =>
    runRead(homeController.signal, work, readTimeoutMs);
  // 首页全量汇总跨越全库会话，不应被单次前台读的 10 秒预算掐断重来。
  const overviewRead = <T>(work: () => Promise<T>) =>
    runRead(homeController.signal, work, overviewTimeoutMs);
  let overviewSnapshotPending:
    | {
        promise: Promise<Awaited<ReturnType<AsyncStorage['homeOverviewSnapshot']>>>;
        waiters: number;
      }
    | undefined;
  const readHomeOverview = async () => {
    if (overviewSnapshot) return overviewSnapshot;
    const signal = readScope.getStore();
    let entry = overviewSnapshotPending;
    if (!entry) {
      const created = {
        waiters: 0,
        promise: Promise.resolve(
          undefined as unknown as Awaited<ReturnType<AsyncStorage['homeOverviewSnapshot']>>,
        ),
      };
      created.promise = storage
        .homeOverviewSnapshot()
        .then((snapshot) => {
          if (created.waiters > 0) overviewSnapshot ??= snapshot;
          return overviewSnapshot ?? snapshot;
        })
        .finally(() => {
          if (overviewSnapshotPending === created) overviewSnapshotPending = undefined;
        });
      overviewSnapshotPending = created;
      entry = created;
    }
    entry.waiters++;
    try {
      const snapshot = await (signal ? waitForRead(entry.promise, signal) : entry.promise);
      signal?.throwIfAborted();
      return snapshot;
    } finally {
      entry.waiters--;
      if (entry.waiters <= 0 && overviewSnapshotPending === entry) {
        overviewSnapshotPending = undefined;
      }
    }
  };
  const warmHomeCache = () => {
    if (shuttingDown || homeCachePending || homeCacheTimer) return;
    let hasMore = false;
    homeCachePending = backgroundRead(async () => {
      const signal = readScope.getStore();
      // Each session is a separate low-priority worker job: writes and clicks can run between them.
      for (let i = 0; i < 8 && !shuttingDown; i++) {
        const refreshed = await storage.refreshHomeCache(1);
        signal?.throwIfAborted();
        if (refreshed.updated && overviewSnapshot)
          overviewSnapshot = { ...overviewSnapshot, stale: true };
        hasMore = refreshed.pending > 0;
        if (!hasMore) break;
      }
      homeCacheRetryMs = 0;
    })
      .catch((error) => {
        if (shuttingDown) return;
        hasMore = true;
        if (isTransientStorageError(error)) {
          homeCacheRetryMs = Math.min(4000, Math.max(250, homeCacheRetryMs * 2));
        } else {
          homeCacheRetryMs = Math.min(30_000, Math.max(250, homeCacheRetryMs * 2));
          warnError('首页索引更新失败', error);
        }
      })
      .finally(() => {
        homeCachePending = undefined;
        if (!shuttingDown && hasMore) {
          homeCacheTimer = setTimeout(() => {
            homeCacheTimer = undefined;
            warmHomeCache();
          }, homeCacheRetryMs || 250).unref();
        }
      });
  };
  const scheduleHomeOverview = (delay: number) => {
    if (shuttingDown) return;
    if (overviewTimer) clearTimeout(overviewTimer);
    overviewTimer = setTimeout(() => {
      overviewTimer = undefined;
      refreshHomeOverview();
    }, delay).unref();
  };
  const refreshHomeOverview = () => {
    if (shuttingDown) return false;
    if (costTotalsPending) return true;
    const wait = overviewNextAt - Date.now();
    if (wait > 0) {
      if (!overviewTimer) scheduleHomeOverview(wait);
      return false;
    }
    costTotalsPending = overviewRead(async () => {
      const signal = readScope.getStore();
      const totals = await storage.listSessionCostTotals();
      signal?.throwIfAborted();
      const snapshot = await storage.homeOverviewSnapshot();
      signal?.throwIfAborted();
      overviewSnapshot = snapshot;
      overviewError = null;
      overviewRetryMs = 1000;
      overviewErrorRetryMs = 30_000;
      overviewHistoryChanged = false;
      overviewNextAt = Date.now() + 30_000;
      return totals;
    })
      .catch((error) => {
        if (shuttingDown) throw error;
        if (overviewSnapshot) overviewSnapshot = { ...overviewSnapshot, stale: true };
        overviewHistoryChanged = isSessionCostHistoryChanged(error);
        if (overviewHistoryChanged) {
          overviewNextAt = Date.now() + overviewRetryMs;
          overviewRetryMs = Math.min(30_000, overviewRetryMs * 2);
        } else {
          overviewError = errorReason(error);
          overviewNextAt = Date.now() + overviewErrorRetryMs;
          overviewErrorRetryMs = Math.min(300_000, overviewErrorRetryMs * 2);
          warnError('首页汇总更新失败', error);
        }
        throw error;
      })
      .finally(() => {
        costTotalsPending = undefined;
        if (overviewHistoryChanged || overviewError !== null || overviewSnapshot?.stale) {
          scheduleHomeOverview(Math.max(0, overviewNextAt - Date.now()));
        }
      });
    void costTotalsPending.catch(() => {});
    return true;
  };
  const readCostTotals = async (force = false) => {
    // Explicit legacy reads can retry a real error or refresh changed inputs, but
    // must not let polling bypass the backoff for concurrent history changes.
    if (force && !costTotalsPending && !overviewHistoryChanged) overviewNextAt = 0;
    refreshHomeOverview();
    try {
      const signal = readScope.getStore();
      if (costTotalsPending)
        return await (signal ? waitForRead(costTotalsPending, signal) : costTotalsPending);
    } catch (error) {
      if (!isSessionCostHistoryChanged(error)) throw error;
    }
    return storage.lastSessionCostTotals();
  };
  let buildWarning = false;
  let storageError: string | null = null;
  let missing = 0;
  const queue = new WriteQueue(storage, queueOptions);
  const diagnosticPath = join(resolve(dataDir), 'recording.jsonl');
  const log = new DiagnosticLog(diagnosticPath);
  const details = new DetailService();
  // 大响应在切片编码里让出事件循环，读取期限才能在中途生效。
  const sendJson = (res: ServerResponse, status: number, value: unknown) =>
    jsonRead(res, status, value, encode);
  const sendDetailFrame = (value: unknown) => serializeDetailFrame(value, encode);
  const replayRecord = async (record: PiReplayRecord) => {
    let outcome: PiReplayOutcome;
    try {
      outcome = await storage.replayPiRequestOutcome(record);
    } catch (error) {
      log.writeDiagnostic({
        event: 'write_failed',
        stage: 'replay',
        reason: 'storage_failed',
        piRequestId: record.id,
        error,
      });
      throw error;
    }
    // Only a row this call actually wrote is a save; existing captures and tombstones stay silent.
    if (outcome.kind === 'saved')
      log.writeDiagnostic({
        event: 'replay_saved',
        reason: outcome.status,
        recordId: outcome.recordId,
        piRequestId: record.id,
      });
    return outcome.kind !== 'pending';
  };
  const offlineJournal = new PiRequestJournal(join(dataDir, 'pi-pending'), replayRecord);
  let offlinePending: Promise<void> | undefined;
  const replayOffline = () => {
    offlinePending ??= offlineJournal
      .replay()
      .catch(async (error) => {
        // A failed database has its own capture warning; do not mask it with a spool error.
        try {
          await storage.waitUntilReady();
        } catch {
          return;
        }
        // Storage failures are logged by replayRecord. Report what the pass itself hit.
        const failures =
          error instanceof PiJournalReplayError
            ? error.failures.filter((failure) => failure.stage !== 'send')
            : [];
        for (const failure of failures)
          log.writeDiagnostic({
            event: 'replay_pass_failed',
            stage: failure.stage,
            reason: failure.stage === 'cleanup' ? 'journal_cleanup_failed' : 'journal_read_failed',
            ...(failure.piRequestId ? { piRequestId: failure.piRequestId } : {}),
            error: failure.cause,
          });
        if (!(error instanceof PiJournalReplayError))
          log.writeDiagnostic({ event: 'replay_pass_failed', reason: 'replay_pass_error', error });
        warnError('Pi 临时存档补录失败，文件已保留', error);
      })
      .finally(() => {
        offlinePending = undefined;
      });
    return offlinePending;
  };
  const offlineTimer = setInterval(() => {
    void replayOffline();
  }, 5_000).unref();
  // bili（ACP）在 pi 进程内重建请求体，代理只能看到改写后的版本；扩展会先把原始请求送到这里。
  // 早期版本把无会话头的请求逐条记成 unassigned-*；启动时补做一次归属（幂等）。
  const auditBackfill = (async () => {
    await storage.waitUntilReady();
    const changed = await storage.backfillAudit();
    if (changed > 0) console.error(`[loom] 已把 ${changed} 条无会话头的审核请求归入对应目标。`);
  })().catch((error) => {
    // 存储本身打不开时另有「记录失败」告警，这里只在存储正常时报告归属出错。
    void storage
      .waitUntilReady()
      .then(() => warnError('审核请求归属失败', error))
      .catch(() => {});
  });
  const payloads = new PiPayloadStore(join(dataDir, 'pi-payloads'), storage);
  const piCurrent = new PiCurrentBroker();
  let piUploadBytes = 0;
  let proxyBodyBytes = 0;
  const proxyBodyMaxBytes = 256 * 1024 * 1024;
  const upstreamHttpAgent = new HttpAgent({ keepAlive: true, maxSockets: 64 });
  const upstreamHttpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 64 });
  const piCurrentFiles = new PiCurrentFiles(roots);
  const thinkingIndex = new Map<string, { revision: string; map: Map<string, string> }>();
  const thinkingPending = new Map<
    string,
    {
      promise: Promise<Map<string, string> | undefined>;
      waiters: number;
      controller: AbortController;
    }
  >();
  const payloadMessages = new Map<string, PiRecord[]>();
  const payloadMessagesPending = new Map<
    string,
    { promise: Promise<PiRecord[] | undefined>; waiters: number; controller: AbortController }
  >();
  let activeRecordLoads = 0;
  const maxRecordLoads = 16;
  // Decodes still owed a completion write; shutdown drains these before closing the queue.
  const pendingFinishes = new Set<Promise<void>>();
  const activeResponses = new Set<() => void>();
  const failed = (id: string, error: unknown) => {
    missing++;
    storageError = String(error);
    warn(`记录失败：${id}（${errorReason(error)}）；模型通信继续，磁盘历史可能缺失。`, false);
  };
  const displayState = (id: string, state: string, error: string | null) =>
    state === 'in_progress' && !active.has(id)
      ? { state: 'interrupted', error: '响应记录尚未写入或已缺失' }
      : { state, error };
  const load = async (id: string) => {
    const row = await storage.getDetail(id);
    if (!row) return undefined;
    const response = object(row.response);
    const restored = restoreReasoning(response.messages, response.raw);
    const derived = row.summary.source === 'pi-history';
    const offline = row.summary.source === 'pi-offline';
    const messages = restored ?? response.messages;
    // 转发体与收到的请求逐字节相同时只转换一份；非流式响应仍照旧下发两份供原生查看。
    const shared = row.forwardedSame && !offline;
    const request = derived ? piContextRequest(row.request) : requestContext(row.request);
    return {
      id: row.id,
      sessionId: row.sessionId,
      branchId: row.branchId,
      createdAt: row.createdAt,
      question: row.question ?? null,
      ...row.summary,
      requestBodyBytes: row.requestBodyBytes,
      ...(row.summary.requestProtocol
        ? {}
        : isGoogleInteractionsRequest(row.request)
          ? { requestProtocol: 'google-interactions' as const }
          : Array.isArray(row.request.input) || typeof row.request.input === 'string'
            ? { requestProtocol: 'responses' as const }
            : {}),
      request,
      // 转发体与收到的请求逐字节相同时复用同一份转换结果；流式读取不再重复下发它。
      forwardedSame: shared,
      forwardedRequest: shared
        ? request
        : offline
          ? null
          : derived
            ? piContextRequest(row.forwardedRequest)
            : requestContext(row.forwardedRequest),
      ...displayState(row.id, row.status, row.error),
      response: row.response
        ? {
            ...response,
            ...(Array.isArray(messages)
              ? {
                  messages: derived
                    ? messages.map((message) => canonicalPiMessage(object(message)))
                    : messages,
                }
              : {}),
          }
        : { raw: '', ...decodeResponse('', true) },
    };
  };
  const payloadMessagesOf = async (key: string) => {
    const cached = payloadMessages.get(key);
    if (cached) return cached;
    const signal = readScope.getStore();
    let entry = payloadMessagesPending.get(key);
    if (!entry) {
      const controller = new AbortController();
      const created = {
        waiters: 0,
        controller,
        promise: Promise.resolve<PiRecord[] | undefined>(undefined),
      };
      created.promise = (async () => {
        const text = await payloads.read(key, controller.signal);
        if (controller.signal.aborted || created.waiters <= 0) return undefined;
        if (text === undefined) return undefined;
        let messages: Record<string, unknown>[];
        try {
          const captured = requestContext(object(object(JSON.parse(text)).payload)).messages;
          if (!Array.isArray(captured)) return undefined;
          messages = captured.map((item) => object(item) ?? {});
        } catch {
          return undefined;
        }
        if (controller.signal.aborted || created.waiters <= 0) return undefined;
        payloadMessages.set(key, messages);
        if (payloadMessages.size > 4)
          payloadMessages.delete(payloadMessages.keys().next().value ?? '');
        return messages;
      })().finally(() => {
        if (payloadMessagesPending.get(key) === created) payloadMessagesPending.delete(key);
      });
      payloadMessagesPending.set(key, created);
      entry = created;
    }
    entry.waiters++;
    try {
      const result = await (signal ? waitForRead(entry.promise, signal) : entry.promise);
      checkReadDeadline();
      return result;
    } finally {
      entry.waiters--;
      if (entry.waiters <= 0) {
        entry.controller.abort();
        if (payloadMessagesPending.get(key) === entry) payloadMessagesPending.delete(key);
      }
    }
  };
  // pi 历史里的思考按 tool_call id 建索引：会话很长时投影一次要几百毫秒，缓存一段时间。
  const piThinkingOf = async (sessionId: string, branchId: string | null) => {
    const source = (await storage.listPiSourceRefs()).find(
      (item) => String(item.sessionId) === sessionId && item.status !== 'cleaned',
    );
    if (!source) return undefined;
    const key = [String(source.id), branchId ?? ''].join('|');
    // 键用条目数与最后一个 offset：只追加时 offset 不变，而条目数会变；两者都没变才算历史没动过。
    // 不能只看 offset，也不能只看时间窗口，否则会拿旧投影当新内容用。
    const revision = await storage.piHistoryRevision(String(source.id));
    const cached = thinkingIndex.get(key);
    if (cached && cached.revision === revision) return cached.map;
    const inflightKey = `${key}|${revision}`;
    const signal = readScope.getStore();
    let entry = thinkingPending.get(inflightKey);
    if (!entry) {
      const controller = new AbortController();
      const created = {
        waiters: 0,
        controller,
        promise: Promise.resolve<Map<string, string> | undefined>(undefined),
      };
      created.promise = runRead(controller.signal, async () => {
        const rows = await storage.listPiEntries(String(source.id));
        checkReadDeadline();
        const work = details.historyThinking(rows, branchId, inflightKey);
        const map = await waitForRead(work.promise, controller.signal).finally(work.cancel);
        // A concurrent reader may already have cached the projection for a newer revision.
        const currentRevision = await storage.piHistoryRevision(String(source.id));
        checkReadDeadline();
        if (
          !controller.signal.aborted &&
          created.waiters > 0 &&
          currentRevision === revision &&
          thinkingIndex.get(key) === cached
        ) {
          thinkingIndex.set(key, { revision, map });
          if (thinkingIndex.size > 4) thinkingIndex.delete(thinkingIndex.keys().next().value ?? '');
        }
        return map;
      }).finally(() => {
        if (thinkingPending.get(inflightKey) === created) thinkingPending.delete(inflightKey);
      });
      thinkingPending.set(inflightKey, created);
      entry = created;
    }
    entry.waiters++;
    try {
      const result = await (signal ? waitForRead(entry.promise, signal) : entry.promise);
      checkReadDeadline();
      return result;
    } finally {
      entry.waiters--;
      if (entry.waiters <= 0) {
        entry.controller.abort();
        if (thinkingPending.get(inflightKey) === entry) thinkingPending.delete(inflightKey);
      }
    }
  };
  /**
   * 「pi 侧有思考、这次请求没带」的 assistant 消息，按请求里的下标返回。
   * 优先用扩展先一步送来的 pi 原始请求（bili 改写前），没存到才退回 pi 历史。
   */
  const piThinkingFor = async (record: {
    sessionId: string | null;
    branchId: string | null;
    request: unknown;
    piRequest?: unknown;
  }) => {
    const messages = requestMessages(record.request);
    if (!needsThinkingBackfill(messages)) return {};
    const key = typeof record.piRequest === 'string' ? record.piRequest : undefined;
    if (key) {
      const captured = await payloadMessagesOf(key);
      if (captured) {
        return {
          piThinking: missingThinking(requestThinking(captured), messages),
          piThinkingSource: 'pi-request',
          piMessages: { captured: captured.length, sent: messages.length },
        };
      }
    }
    const index = record.sessionId
      ? await piThinkingOf(record.sessionId, record.branchId)
      : undefined;
    if (!index) return {};
    return { piThinking: missingThinking(index, messages), piThinkingSource: 'pi-history' };
  };
  const destroyReqAfterRes = (req: IncomingMessage, res: ServerResponse) => {
    if (res.destroyed || res.writableEnded) {
      if (!req.destroyed) req.destroy();
      return;
    }
    const destroyReq = () => {
      if (!req.destroyed) req.destroy();
    };
    res.once('finish', destroyReq);
    res.once('close', destroyReq);
  };
  const drainAndReject = (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    error: string,
  ) =>
    new Promise<void>((resolveReject) => {
      let responded = false;
      const send = (destroyAfter = false) => {
        if (responded) return;
        responded = true;
        clearTimeout(drainTimer);
        req.off('end', onEnd);
        req.off('close', onClose);
        req.off('error', onError);
        if (!res.writableEnded && !res.destroyed) {
          if (destroyAfter) destroyReqAfterRes(req, res);
          res.setHeader('connection', 'close');
          if (status === 503) res.setHeader('retry-after', '1');
          json(res, status, { error });
        } else if (destroyAfter && !req.destroyed) {
          req.destroy();
        }
        resolveReject();
      };
      const onEnd = () => send(false);
      const onClose = () => send(false);
      const onError = () => send(false);
      const drainTimer = setTimeout(() => send(true), 5000).unref();
      if (req.readableEnded || req.destroyed) {
        send(false);
        return;
      }
      // Drain in-flight bytes without buffering before sending 413/503 + Connection: close.
      // Closing the socket while a client is still writing a large body causes Winsock
      // on Windows (and sometimes macOS) to reset the connection before the status is read.
      req.once('end', onEnd);
      req.once('close', onClose);
      req.once('error', onError);
      req.resume();
    });
  const readRequestBody = async (
    req: IncomingMessage,
    res: ServerResponse,
    maxBytes: number,
    tooLargeMessage: string,
    enforceBudget = false,
  ): Promise<Buffer | null> => {
    const contentLength = Number(req.headers['content-length']);
    const hasLength = Number.isFinite(contentLength) && contentLength >= 0;
    if (hasLength && contentLength > maxBytes) {
      await drainAndReject(req, res, 413, tooLargeMessage);
      return null;
    }
    let reserved = 0;
    const releaseReservation = () => {
      if (!reserved) return;
      proxyBodyBytes -= reserved;
      reserved = 0;
    };
    if (enforceBudget && hasLength) {
      if (contentLength > proxyBodyMaxBytes - proxyBodyBytes) {
        await drainAndReject(req, res, 503, 'Request body budget exhausted; please retry');
        return null;
      }
      proxyBodyBytes += contentLength;
      reserved = contentLength;
    }
    try {
      return await new Promise<Buffer | null>((resolveBody, rejectBody) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(bodyTimer);
          req.off('data', onData);
          req.off('end', onEnd);
          req.off('error', onError);
          req.off('close', onClose);
          fn();
        };
        const bodyTimer = setTimeout(() => {
          finish(() => {
            destroyReqAfterRes(req, res);
            json(res, 408, { error: 'Request body timed out' });
            resolveBody(null);
          });
        }, requestBodyTimeoutMs);
        const onData = (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buf.length;
          if (bytes > maxBytes) {
            chunks.length = 0;
            finish(() => {
              void drainAndReject(req, res, 413, tooLargeMessage).then(() => resolveBody(null));
            });
            return;
          }
          if (enforceBudget && !hasLength) {
            if (buf.length > proxyBodyMaxBytes - proxyBodyBytes) {
              chunks.length = 0;
              finish(() => {
                void drainAndReject(
                  req,
                  res,
                  503,
                  'Request body budget exhausted; please retry',
                ).then(() => resolveBody(null));
              });
              return;
            }
            proxyBodyBytes += buf.length;
            reserved += buf.length;
          }
          chunks.push(buf);
        };
        const onEnd = () => {
          finish(() => {
            resolveBody(res.destroyed ? null : Buffer.concat(chunks, bytes));
          });
        };
        const onError = (error: Error) => {
          finish(() => rejectBody(error));
        };
        const onClose = () => {
          if (!req.complete) {
            finish(() => {
              const error = Object.assign(new Error('Client closed request body early'), {
                code: 'ECONNRESET',
              });
              rejectBody(error);
            });
          }
        };
        req.on('data', onData);
        req.on('end', onEnd);
        req.on('error', onError);
        req.on('close', onClose);
      });
    } finally {
      releaseReservation();
    }
  };
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const signal = readScope.getStore();
    const wait = <T>(promise: Promise<T>): Promise<T> =>
      signal ? waitForRead(promise, signal) : promise;
    let releaseRequest = () => {};
    let responseOwnsRequest = false;
    try {
      const host = req.headers.host ?? '';
      if (
        !isLocalhostHost(host) ||
        (req.headers.origin && req.headers.origin !== `http://${host}`)
      ) {
        json(res, 403, { error: 'Only same-origin localhost access is allowed' });
        return;
      }
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      const scriptMatch = /^\/([a-z0-9-]+)\.js$/.exec(path);
      const asset: [string, string, boolean] | undefined =
        path === '/'
          ? ['index.html', 'text/html; charset=utf-8', false]
          : path === '/style.css'
            ? ['style.css', 'text/css; charset=utf-8', false]
            : scriptMatch
              ? [`${scriptMatch[1]}.js`, 'text/javascript; charset=utf-8', true]
              : undefined;
      if (req.method === 'GET' && asset) {
        const build = path === '/app.js' ? await webBuildState(webRoot) : null;
        readScope.getStore()?.throwIfAborted();
        if (build === 'missing') {
          res.writeHead(200, {
            'content-type': 'text/javascript; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'x-loom-build': build,
          });
          res.end(missingBuildScript);
          return;
        }
        if (build === 'stale' && !buildWarning) {
          buildWarning = true;
          warn(staleBuildWarning);
        } else if (build === 'ready' && buildWarning) {
          buildWarning = false;
          warnings.delete(staleBuildWarning);
        }
        let body: Buffer;
        try {
          body = await readFile(
            join(webRoot, asset[2] ? `dist/web/${asset[0]}` : `web/${asset[0]}`),
            { signal },
          );
        } catch (error) {
          if (asset[2] && error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            json(res, 404, { error: 'Not found' });
            return;
          }
          throw error;
        }
        readScope.getStore()?.throwIfAborted();
        res.writeHead(200, {
          'content-type': asset[1],
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          ...(build ? { 'x-loom-build': build } : {}),
          'content-security-policy':
            "default-src 'self'; img-src 'self' data: http: https:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
        });
        res.end(body);
        return;
      }
      if (req.method === 'GET' && path === '/api/status') {
        json(res, 200, {
          service: 'context-loom',
          protocolVersion: 1,
          capabilities: ['pi-session-sync-v1'],
          pid: process.pid,
          dataDir: resolve(dataDir),
          warnings: [...warnings].map(
            ([message, entry]) =>
              `${entry.firstAt} ${message}${entry.count > 1 ? `（累计 ${entry.count} 次；最近 ${entry.lastAt}）` : ''}`,
          ),
          warningsOmitted,
          diagnostics: { path: diagnosticPath },
          storage: {
            // 队列分类计数与积压同一来源，前端据此说明「正在重试」和「已丢弃」，不能只看 pending。
            ...queue.stats,
            maintenance: storage.maintenanceState,
            maintenanceError: storage.maintenanceError,
            error: storageError,
            missing,
          },
        });
        return;
      }
      if (path === '/api/pi/current' && req.method === 'GET') {
        const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once('close', cancel);
        try {
          const session = query.get('session') ?? '';
          const since = query.get('since') ?? undefined;
          const fileView = await piCurrentFiles.view(
            session,
            since,
            query.get('refresh') === '1',
            signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
          );
          signal?.throwIfAborted();
          controller.signal.throwIfAborted();
          const view =
            fileView ??
            piCurrent.view(
              session,
              query.get('instance') ?? undefined,
              since,
              query.get('refresh') === '1',
            );
          if (view.snapshot) {
            // The compact view drops only inline image payloads; token accounting keeps the same
            // part paths and exact dimensions, so the worker never receives the large snapshot.
            const compact = query.get('compact') === '1';
            const compacted = compact ? compactPiCurrentRequest(view.snapshot) : undefined;
            const request = compacted?.request ?? piCurrentRequest(view.snapshot);
            const origins = piCurrentMessageOrigins(view.snapshot);
            const estimate = details.currentTokens(
              `pi-current:${session}:${view.instanceId ?? 'file'}:${view.snapshotId}`,
              request,
              view.snapshot.model?.id ?? null,
              session,
            );
            res.once('close', estimate.cancel);
            try {
              const tokens = await wait(estimate.promise);
              if (res.destroyed) return;
              await sendJson(res, 200, {
                ...view,
                tokens,
                snapshot: {
                  ...view.snapshot,
                  contextFormat: 'request',
                  ...(Object.keys(origins).length ? { messageOrigins: origins } : {}),
                  messages: request.messages,
                  tools: request.tools,
                  ...(compacted ? { omitted: compacted.omitted } : {}),
                },
              });
            } finally {
              res.off('close', estimate.cancel);
              estimate.cancel();
            }
          } else await sendJson(res, 200, view);
        } catch (error) {
          if (controller.signal.aborted || res.destroyed || isDetailCancelled(error)) return;
          if (isDetailBusyError(error)) {
            json(res, 503, {
              error: 'Current context token estimation is busy; please retry',
              retry: true,
            });
            return;
          }
          if (isRetryableReadError(error)) {
            json(res, 503, { error: errorReason(error), retry: true });
            return;
          }
          const message = errorReason(error);
          if (message.includes('Invalid')) json(res, 400, { error: message });
          else
            await sendJson(res, 200, {
              state: 'error',
              sessionId: query.get('session'),
              instances: [],
              error: message,
            });
        } finally {
          res.off('close', cancel);
        }
        return;
      }
      if (path === '/api/pi/current/content' && req.method === 'GET') {
        const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once('close', cancel);
        try {
          const session = query.get('session') ?? '';
          const snapshotId = query.get('snapshot') ?? '';
          const ref = query.get('path') ?? '';
          if (!session || !snapshotId || !ref) {
            json(res, 400, { error: 'Invalid Pi current content request' });
            return;
          }
          const fileView = await piCurrentFiles.view(
            session,
            undefined,
            false,
            signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
          );
          const fileSnapshot =
            fileView?.snapshot && fileView.snapshotId
              ? { snapshotId: fileView.snapshotId, snapshot: fileView.snapshot }
              : undefined;
          const cached =
            fileSnapshot ?? piCurrent.cachedSnapshot(session, query.get('instance') ?? undefined);
          if (!cached) {
            json(res, 404, { error: 'Pi 当前上下文已不可用，请刷新后重试' });
            return;
          }
          if (cached.snapshotId !== snapshotId) {
            json(res, 409, {
              error: 'Pi 当前上下文已更新，请刷新后重试',
              snapshotId: cached.snapshotId,
            });
            return;
          }
          const value = piCurrentPathValue(piCurrentRequest(cached.snapshot), ref);
          if (value === undefined) {
            json(res, 404, { error: 'Pi 当前上下文没有这个内容' });
            return;
          }
          await sendJson(res, 200, { snapshotId, value });
        } catch (error) {
          if (controller.signal.aborted || res.destroyed || isDetailCancelled(error)) return;
          if (isRetryableReadError(error)) {
            json(res, 503, { error: errorReason(error), retry: true });
            return;
          }
          const message = errorReason(error);
          if (message.includes('Invalid')) json(res, 400, { error: message });
          else json(res, 404, { error: message });
        } finally {
          res.off('close', cancel);
        }
        return;
      }
      if (
        req.method === 'POST' &&
        (path === '/api/pi/current/poll' ||
          path === '/api/pi/current/publish' ||
          path === '/api/pi/replay')
      ) {
        const poll = path === '/api/pi/current/poll';
        const replay = path === '/api/pi/replay';
        const limit = poll ? 64 * 1024 : replay ? piRequestJournalMaxBytes : piCurrentMaxBytes;
        const oversized = `Pi upload exceeds ${limit} bytes`;
        const declared =
          req.headers['content-length'] === undefined
            ? undefined
            : Number(req.headers['content-length']);
        const rejectUpload = (status: number, error: string) => {
          res.setHeader('connection', 'close');
          if (status === 503) res.setHeader('retry-after', '1');
          json(res, status, { error });
        };
        if (declared !== undefined && declared > limit) {
          await drainAndReject(req, res, 413, oversized);
          return;
        }
        let reserved = declared ?? 0;
        if (reserved > piUploadMaxBytes - piUploadBytes) {
          await drainAndReject(req, res, 503, 'Pi upload budget exhausted; please retry');
          return;
        }
        piUploadBytes += reserved;
        try {
          let body: Buffer | undefined;
          const chunks: Buffer[] = [];
          let bytes = 0;
          let bodyTimedOut = false;
          const bodyTimer = setTimeout(() => {
            bodyTimedOut = true;
            destroyReqAfterRes(req, res);
            rejectUpload(408, 'Pi upload body timed out');
          }, requestBodyTimeoutMs);
          try {
            for await (const chunk of req.iterator({ destroyOnReturn: false })) {
              if (bodyTimedOut) return;
              if (chunk.length > limit - bytes) {
                chunks.length = 0;
                body = undefined;
                await drainAndReject(req, res, 413, oversized);
                return;
              }
              if (declared !== undefined) {
                body ??= Buffer.allocUnsafe(declared);
                chunk.copy(body, bytes);
              } else {
                if (chunk.length > piUploadMaxBytes - piUploadBytes) {
                  chunks.length = 0;
                  await drainAndReject(req, res, 503, 'Pi upload budget exhausted; please retry');
                  return;
                }
                piUploadBytes += chunk.length;
                reserved += chunk.length;
                chunks.push(chunk);
              }
              bytes += chunk.length;
            }
          } catch (error) {
            if (bodyTimedOut || req.aborted) return;
            throw error;
          } finally {
            clearTimeout(bodyTimer);
          }
          if (bodyTimedOut) return;
          let value: unknown;
          try {
            const buffered = body?.subarray(0, bytes) ?? Buffer.concat(chunks, bytes);
            chunks.length = 0;
            value = JSON.parse(buffered.toString('utf8'));
          } catch (error) {
            json(res, 400, { error: replay ? 'Invalid Pi replay record' : errorReason(error) });
            return;
          }
          if (!replay) {
            try {
              if (poll) json(res, 200, piCurrent.poll(value));
              else {
                piCurrent.publish(value);
                json(res, 200, { ok: true });
              }
            } catch (error) {
              const message = errorReason(error);
              json(res, message.includes('exceeds') ? 413 : 400, { error: message });
            }
            return;
          }
          try {
            const parsed = object(value);
            if (
              !validPiRequestId(parsed.id) ||
              typeof parsed.sessionId !== 'string' ||
              !parsed.sessionId ||
              (parsed.request !== undefined &&
                !Array.isArray(requestContext(object(parsed.request)).messages)) ||
              (parsed.assistant !== undefined && object(parsed.assistant).role !== 'assistant')
            )
              throw new Error();
          } catch {
            json(res, 400, { error: 'Invalid Pi replay record' });
            return;
          }
          const persisted = await replayRecord(value as PiReplayRecord);
          json(res, 200, { persisted });
        } finally {
          piUploadBytes -= reserved;
        }
        return;
      }
      // 原始副本在模型请求之前上传，支持按确切调用 ID 关联。
      if (path === '/api/pi/payload' && req.method === 'POST') {
        const rawBody = await readRequestBody(req, res, LIMIT, 'Request exceeds 32 MiB', true);
        if (!rawBody) return;
        const text = rawBody.toString('utf8');
        let parsed: Record<string, unknown>;
        try {
          parsed = object(JSON.parse(text));
          object(parsed.payload);
          if (typeof parsed.sessionId !== 'string' || !parsed.sessionId) throw new Error();
          if (parsed.piRequestId !== undefined && !validPiRequestId(parsed.piRequestId))
            throw new Error();
        } catch {
          json(res, 400, { error: 'Expected { sessionId, payload, piRequestId? }' });
          return;
        }
        const requestId = validPiRequestId(parsed.piRequestId) ? parsed.piRequestId : undefined;
        const sanitized = JSON.stringify({
          sessionId: parsed.sessionId,
          payload: parsed.payload,
          ...(requestId ? { piRequestId: requestId } : {}),
        });
        try {
          const key = await payloads.put(parsed.sessionId, sanitized, requestId);
          json(res, 200, { key });
        } catch (error) {
          log.writeDiagnostic({
            event: 'write_failed',
            stage: 'pi_payload',
            reason: 'payload_store_failed',
            error,
          });
          throw error;
        }
        return;
      }
      if (path.startsWith('/api/pi/payload/') && req.method === 'GET') {
        const key = path.slice('/api/pi/payload/'.length);
        const text = await payloads.read(key, signal);
        if (text === undefined) {
          json(res, 404, { error: 'Payload not found' });
          return;
        }
        let payload: unknown;
        try {
          payload = object(JSON.parse(text)).payload;
        } catch {
          json(res, 500, { error: 'Payload is not valid JSON' });
          return;
        }
        await sendJson(res, 200, payload);
        return;
      }
      if (path === '/api/pi/sync') {
        if (req.method === 'GET') {
          json(
            res,
            200,
            (await sync.status()) ?? {
              phase: 'idle',
              completed: 0,
              failed: 0,
              error: null,
            },
          );
          return;
        }
        if (req.method === 'POST') {
          const rawBody = await readRequestBody(req, res, 4096, 'Request too large');
          if (!rawBody) return;
          // Decode only after every byte arrived: chunk boundaries can fall inside a multi-byte
          // character, and decoding chunk by chunk would corrupt the retry target's path.
          const body = rawBody.toString('utf8');
          let mode: unknown;
          let target: { root: string; path?: string } | undefined;
          try {
            const parsed = object(JSON.parse(body));
            mode = parsed.mode;
            if (parsed.root !== undefined || parsed.path !== undefined) {
              if (
                mode !== 'failed' ||
                typeof parsed.root !== 'string' ||
                !parsed.root ||
                (parsed.path !== undefined && (typeof parsed.path !== 'string' || !parsed.path))
              )
                throw new Error('Invalid target');
              target = {
                root: parsed.root,
                ...(typeof parsed.path === 'string' ? { path: parsed.path } : {}),
              };
            }
          } catch {
            json(res, 400, { error: 'Invalid sync mode or target' });
            return;
          }
          if (mode !== 'all' && mode !== 'failed') {
            json(res, 400, { error: 'Invalid sync mode' });
            return;
          }
          if (target) {
            const requested = target;
            const known = (await storage.getPiSyncState())?.failures?.some(
              (failure) => failure.root === requested.root && failure.path === requested.path,
            );
            if (!known) {
              json(res, 400, { error: 'Unknown failed sync source' });
              return;
            }
          }
          if (piMutation) {
            json(res, 409, { error: 'Session operation in progress' });
            return;
          }
          if (shuttingDown) {
            json(res, 503, { error: 'Context Loom is stopping', retry: true });
            return;
          }
          void sync.scan(mode, target).catch((error) => warnError('pi 同步失败', error));
          json(res, 202, { accepted: true });
          return;
        }
      }
      if (path === '/api/home/sessions/delete' && req.method === 'POST') {
        const rawBody = await readRequestBody(req, res, 64 * 1024, 'Request too large');
        if (!rawBody) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody.toString('utf8'));
        } catch {
          json(res, 400, { error: 'Invalid JSON body' });
          return;
        }
        const body = object(parsed);
        const allMatching = body.allMatching === true;
        let deleteInput:
          | Array<{ sessionId: string; sourceId?: string | null; key?: string }>
          | {
              allMatching: true;
              query?: string;
              cwd?: string;
              kind?: 'all' | 'loom' | 'pi';
              model?: string;
              provider?: string;
            };
        let touchesPi = false;
        if (allMatching) {
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          if (query.length > 200) {
            json(res, 400, { error: 'Invalid query' });
            return;
          }
          const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
          if (cwd.length > 1000) {
            json(res, 400, { error: 'Invalid cwd' });
            return;
          }
          const model = typeof body.model === 'string' ? body.model.trim() : '';
          if (model.length > 200) {
            json(res, 400, { error: 'Invalid model' });
            return;
          }
          const provider = typeof body.provider === 'string' ? body.provider.trim() : '';
          if (provider.length > 200) {
            json(res, 400, { error: 'Invalid provider' });
            return;
          }
          const rawKind = body.kind;
          if (
            rawKind !== undefined &&
            rawKind !== 'all' &&
            rawKind !== 'loom' &&
            rawKind !== 'pi'
          ) {
            json(res, 400, { error: 'Invalid kind' });
            return;
          }
          const kind = rawKind ?? 'all';
          deleteInput = {
            allMatching: true,
            query,
            ...(cwd ? { cwd } : {}),
            ...(kind !== 'all' ? { kind } : {}),
            ...(model ? { model } : {}),
            ...(provider ? { provider } : {}),
          };
          touchesPi = kind !== 'loom';
        } else {
          const rawList = body.sessions;
          if (!Array.isArray(rawList) || rawList.length === 0 || rawList.length > 100) {
            json(res, 400, { error: 'Invalid sessions list' });
            return;
          }
          const targets: Array<{ sessionId: string; sourceId?: string | null; key?: string }> = [];
          for (const item of rawList) {
            const entry = object(item);
            if (typeof entry.sessionId !== 'string' || !entry.sessionId.trim()) {
              json(res, 400, { error: 'Invalid session entry' });
              return;
            }
            targets.push({
              sessionId: entry.sessionId,
              ...(typeof entry.sourceId === 'string'
                ? { sourceId: entry.sourceId }
                : entry.sourceId === null
                  ? { sourceId: null }
                  : {}),
              ...(typeof entry.key === 'string' ? { key: entry.key } : {}),
            });
          }
          deleteInput = targets;
          touchesPi = targets.some(
            (item) => typeof item.sourceId === 'string' && item.sourceId.length > 0,
          );
        }
        if (touchesPi && piMutation) {
          json(res, 409, { error: 'Session operation in progress' });
          return;
        }
        if (shuttingDown) {
          json(res, 503, { error: 'Context Loom is stopping', retry: true });
          return;
        }
        if (touchesPi) piMutation = true;
        try {
          if (touchesPi) {
            await sync.stop();
            if (shuttingDown) {
              json(res, 503, { error: 'Context Loom is stopping', retry: true });
              return;
            }
          }
          const result = await storage.deleteHomeSessions(deleteInput);
          for (const item of result.purged) sync.forgetSource(item.sourceId, item.path);
          if (!result.deleted.length && !result.purged.length && result.blocked.length) {
            json(res, 409, {
              error: '所选会话存在正在进行的请求，暂未删除。',
              ...result,
            });
            return;
          }
          json(res, 200, { ok: true, ...result });
        } finally {
          if (touchesPi) {
            piMutation = false;
            if (syncStarted) sync.start(false);
          }
        }
        return;
      }
      if (path === '/api/home/sessions/purge' && req.method === 'POST') {
        const rawBody = await readRequestBody(req, res, 64 * 1024, 'Request too large');
        if (!rawBody) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody.toString('utf8'));
        } catch {
          json(res, 400, { error: 'Invalid JSON body' });
          return;
        }
        const body = object(parsed);
        const allMatching = body.allMatching === true;
        let purgeInput:
          | Array<{ sessionId: string; sourceId?: string | null; key?: string }>
          | {
              allMatching: true;
              query?: string;
              cwd?: string;
              kind?: 'all' | 'loom' | 'pi';
              model?: string;
              provider?: string;
            };
        if (allMatching) {
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          if (query.length > 200) {
            json(res, 400, { error: 'Invalid query' });
            return;
          }
          const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
          if (cwd.length > 1000) {
            json(res, 400, { error: 'Invalid cwd' });
            return;
          }
          const model = typeof body.model === 'string' ? body.model.trim() : '';
          if (model.length > 200) {
            json(res, 400, { error: 'Invalid model' });
            return;
          }
          const provider = typeof body.provider === 'string' ? body.provider.trim() : '';
          if (provider.length > 200) {
            json(res, 400, { error: 'Invalid provider' });
            return;
          }
          const rawKind = body.kind;
          if (
            rawKind !== undefined &&
            rawKind !== 'all' &&
            rawKind !== 'loom' &&
            rawKind !== 'pi'
          ) {
            json(res, 400, { error: 'Invalid kind' });
            return;
          }
          const kind = rawKind ?? 'all';
          purgeInput = {
            allMatching: true,
            query,
            ...(cwd ? { cwd } : {}),
            ...(kind !== 'all' ? { kind } : {}),
            ...(model ? { model } : {}),
            ...(provider ? { provider } : {}),
          };
        } else {
          const list = Array.isArray(body.sessions) ? body.sessions : null;
          if (!list || list.length === 0 || list.length > 200) {
            json(res, 400, { error: 'Expected 1 to 200 sessions to purge' });
            return;
          }
          const targets: Array<{ sessionId: string; sourceId?: string | null; key?: string }> = [];
          for (const item of list) {
            const entry = object(item);
            if (typeof entry.sessionId !== 'string' || !entry.sessionId.trim()) {
              json(res, 400, { error: 'Each session entry requires a sessionId' });
              return;
            }
            const sourceId =
              typeof entry.sourceId === 'string' && entry.sourceId.trim()
                ? entry.sourceId.trim()
                : null;
            const key =
              typeof entry.key === 'string' && entry.key.trim() ? entry.key.trim() : undefined;
            targets.push({ sessionId: entry.sessionId.trim(), sourceId, ...(key ? { key } : {}) });
          }
          purgeInput = targets;
        }
        if (shuttingDown) {
          json(res, 503, { error: 'Context Loom is stopping', retry: true });
          return;
        }
        const result = await storage.purgeTrashedSessions(purgeInput);
        if (result.blocked.length > 0 && result.purged.length === 0) {
          json(res, 409, {
            error: '所选会话存在正在进行的请求，暂未清空。',
            ...result,
          });
          return;
        }
        json(res, 200, { ok: true, ...result });
        return;
      }
      if (path === '/api/home/sessions/restore' && req.method === 'POST') {
        const rawBody = await readRequestBody(req, res, 4096, 'Request too large');
        if (!rawBody) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody.toString('utf8'));
        } catch {
          json(res, 400, { error: 'Invalid JSON body' });
          return;
        }
        const body = object(parsed);
        const key = typeof body.key === 'string' && body.key.trim() ? body.key.trim() : undefined;
        const sessionId =
          typeof body.sessionId === 'string' && body.sessionId.trim()
            ? body.sessionId.trim()
            : undefined;
        const sourceId =
          typeof body.sourceId === 'string' && body.sourceId.trim()
            ? body.sourceId.trim()
            : undefined;
        if (!key && !sourceId && !sessionId) {
          json(res, 400, { error: 'Invalid restore target' });
          return;
        }
        if (shuttingDown) {
          json(res, 503, { error: 'Context Loom is stopping', retry: true });
          return;
        }
        const trashed = await storage.getTrashedSession({
          ...(key ? { key } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(sourceId ? { sourceId } : {}),
        });
        if (!trashed) {
          json(res, 404, { error: '未找到回收站中的会话记录。' });
          return;
        }
        if (trashed.kind === 'loom') {
          const restored = await storage.restoreTrashedSession(trashed.key);
          if (!restored) {
            json(res, 404, { error: '未找到回收站中的会话记录。' });
            return;
          }
          json(res, 200, { ok: true, kind: 'loom', sessionId: trashed.sessionId });
          return;
        }
        if (piMutation) {
          json(res, 409, { error: 'Session operation in progress' });
          return;
        }
        piMutation = true;
        try {
          if (!trashed.root || !trashed.path || !trashed.sourceId) {
            json(res, 409, { error: 'Pi 历史来源信息不完整，无法恢复。' });
            return;
          }
          const verified = await sync.verifyRestorableSource(trashed.root, trashed.path);
          if (!verified) {
            json(res, 409, {
              error: 'Pi 历史文件已不存在或不在已配置的 Pi 会话目录中，无法从 Pi 历史恢复。',
            });
            return;
          }
          await sync.stop();
          if (shuttingDown) {
            json(res, 503, { error: 'Context Loom is stopping', retry: true });
            return;
          }
          const restored = await storage.restoreTrashedSession(trashed.key, verified.identity);
          if (!restored) {
            json(res, 404, { error: '未找到回收站中的会话记录。' });
            return;
          }
          sync.forgetSource(trashed.sourceId, trashed.path);
          await sync.scan('all', { root: verified.configuredRoot, path: trashed.path });
          await storage.refreshHomeSessions([trashed.sessionId]);
          json(res, 200, {
            ok: true,
            kind: 'pi',
            sessionId: trashed.sessionId,
            sourceId: trashed.sourceId,
          });
        } finally {
          piMutation = false;
          if (syncStarted) sync.start(false);
        }
        return;
      }
      if (path === '/api/home/sessions' && req.method === 'GET') {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const page = Number(params.get('page') ?? '0');
        const limit = Number(params.get('limit') ?? '20');
        if (
          !Number.isSafeInteger(page) ||
          page < 0 ||
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          limit > 100
        ) {
          json(res, 400, { error: 'Invalid page' });
          return;
        }
        const sort = (params.get('sort') ?? 'updated') as HomeSessionSort;
        const direction = (params.get('dir') ?? 'desc') as HomeSortDirection;
        if (
          !['requests', 'tokens', 'cost', 'model', 'updated'].includes(sort) ||
          (direction !== 'asc' && direction !== 'desc')
        ) {
          json(res, 400, { error: 'Invalid sort' });
          return;
        }
        const query = (params.get('q') ?? '').trim();
        if (query.length > 200) {
          json(res, 400, { error: 'Invalid query' });
          return;
        }
        const view = (params.get('view') ?? 'active') as HomeSessionView;
        if (view !== 'active' && view !== 'trash') {
          json(res, 400, { error: 'Invalid view' });
          return;
        }
        const cwd = (params.get('cwd') ?? '').trim();
        if (cwd.length > 1000) {
          json(res, 400, { error: 'Invalid cwd' });
          return;
        }
        const model = (params.get('model') ?? '').trim();
        if (model.length > 200) {
          json(res, 400, { error: 'Invalid model' });
          return;
        }
        const provider = (params.get('provider') ?? '').trim();
        if (provider.length > 200) {
          json(res, 400, { error: 'Invalid provider' });
          return;
        }
        if (params.get('format') === 'summary') {
          const result = await storage.homeSummaryPage(
            page,
            limit,
            sort,
            direction,
            query,
            view,
            cwd,
            model,
            provider,
          );
          warmHomeCache();
          await sendJson(res, 200, {
            ...result,
            format: 'summary',
            hidden: await storage.listHiddenPiSessions(),
          });
          return;
        }
        // 费用排序需要全库汇总；已有首页总览时直接复用，避免每个分页都等待。
        if (sort === 'cost' && !(await storage.lastSessionCostTotals())) {
          await readCostTotals();
        }
        const result = await storage.homeSessionPage(page, limit, sort, direction);
        // 一页里的来源一次查完，逐行查询会让 20 行的页面等 20 次数据库往返。
        const pageSourceIds = result.rows
          .map((row) => row.sourceId)
          .filter((id): id is string => typeof id === 'string');
        const sourceById = new Map(
          (pageSourceIds.length ? await storage.listPiSources(pageSourceIds) : []).map((source) => [
            String(source.id),
            source,
          ]),
        );
        const sources = [];
        for (const row of result.rows) {
          if (typeof row.sourceId !== 'string') continue;
          const source = sourceById.get(row.sourceId);
          if (source)
            sources.push({
              ...source,
              updatedAt: row.updated || source.updatedAt || null,
              conflict: Boolean(row.conflict),
              hidden: false,
            });
        }
        const ids = result.rows.filter((row) => !row.conflict).map((row) => String(row.sessionId));
        const records = (await storage.list(ids)).map((row) => ({
          id: row.id,
          sessionId: row.sessionId,
          branchId: row.branchId,
          createdAt: row.createdAt,
          question: row.question ?? null,
          ...row.summary,
          ...displayState(row.id, row.status, row.error),
        }));
        await sendJson(res, 200, {
          total: result.total,
          order: result.rows.map((row) => ({
            sessionId: String(row.sessionId),
            sourceId: typeof row.sourceId === 'string' ? row.sourceId : null,
          })),
          sources,
          records,
          hidden: result.hidden.map((row) => ({
            ...row,
            hidden: true,
            hiddenBaselineEstablished: Boolean(row.hiddenBaselineEstablished),
          })),
        });
        return;
      }
      if (path === '/api/pi/sessions' && req.method === 'GET') {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
        if (params.has('after') || params.has('session')) {
          // 筛选、游标、冲突与隐藏基线都在 SQLite 侧完成：详情页每两秒轮询一次，不能再把
          // 全库来源引用和全部隐藏记录搬到应用层过滤。
          const { rows, next } = await storage.piSourcePage(
            params.get('after') ?? undefined,
            params.has('session') ? (params.get('session') ?? '') : undefined,
          );
          // 只把这一页的 ID 取整行，标题和用量仍由一次批量查询补上。
          const ids = rows.map((row) => row.id);
          const byId = new Map(
            (ids.length ? await storage.listPiSources(ids) : []).map((source) => [
              String(source.id),
              source,
            ]),
          );
          const sources = rows.flatMap((row) => {
            const source = byId.get(row.id);
            return source && source.status !== 'cleaned' ? [{ ...source, ...row }] : [];
          });
          await sendJson(res, 200, { sources, next });
          return;
        }
        const sources = (await storage.listPiSources()).filter(
          (source) => source.status !== 'cleaned',
        );
        const hidden = await storage.listHiddenPiSessions();
        const hiddenBySession = new Map(hidden.map((item) => [String(item.sessionId), item]));
        const peersBySession = new Map<string, number>();
        for (const source of sources) {
          const sessionId = String(source.sessionId);
          peersBySession.set(sessionId, (peersBySession.get(sessionId) ?? 0) + 1);
        }
        await sendJson(
          res,
          200,
          sources.map((source) => {
            const sessionId = String(source.sessionId);
            const hiddenItem = hiddenBySession.get(sessionId);
            const peers = peersBySession.get(sessionId) ?? 0;
            return {
              ...source,
              hidden: peers === 1 && hiddenItem !== undefined,
              hiddenBaselineEstablished:
                hiddenItem !== undefined && hiddenItem.baselineOffset !== null,
              conflict: peers > 1,
            };
          }),
        );
        return;
      }
      if (path.startsWith('/api/pi/sessions/')) {
        const parts = path.slice('/api/pi/sessions/'.length).split('/');
        let id: string;
        try {
          id = decodeURIComponent(parts[0] ?? '');
          if (!id || id.includes('/') || id.includes('\\')) throw new Error();
        } catch {
          json(res, 400, { error: 'Invalid source ID' });
          return;
        }
        // Existence and the stored version are read without the source listing or any entry
        // body, so a warm cache answers a detail request without touching history.
        const source = await storage.getPiSourceRef(id);
        if (!source || source.status === 'cleaned') {
          json(res, 404, { error: 'Source not found' });
          return;
        }
        if (req.method === 'GET' && parts.length === 2 && parts[1] === 'preview') {
          await sendJson(res, 200, { entries: await storage.listPiEntryPreview(id) });
          return;
        }
        if (req.method === 'GET' && parts.length === 1) {
          const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
          const leaf = params.get('leaf');
          const compact = params.has('compact');
          // The key names the exact stored version (generation, entry count, last offset), so an
          // appended or switched generation can never be answered from an older projection.
          const expectedRevision = await storage.piHistoryRevision(id);
          const key = [id, expectedRevision, leaf ?? '', compact ? 'compact' : 'full'].join('|');
          const detail = details.piDetail(key, async () => {
            const [fullSource] = await storage.listPiSources(id);
            if (!fullSource || fullSource.status === 'cleaned') return null;
            const header = (await storage.listPiGenerations(id)).find((item) => item.active)
              ?.checkpoint?.header;
            // Pages are read under one revision so an append or generation switch during the
            // read is reported instead of splicing two versions together. Every page still ends
            // up in one array: the response itself is not truncated, only its read is paged.
            const rows: PiEntryRow[] = [];
            let after = -1;
            for (;;) {
              const batch = await storage.listPiEntriesBatch(
                id,
                after,
                32,
                1024 * 1024,
                expectedRevision,
              );
              rows.push(...batch.rows);
              if (batch.done) break;
              if (batch.nextAfter <= after)
                throw new Error('Pi history paging did not advance; please retry');
              after = batch.nextAfter;
            }
            // The last page completed before this check, so a change after it is not covered by
            // the per-page revision guard; the loader refuses to hand back a mixed projection.
            const finalRevision = await storage.piHistoryRevision(id);
            if (finalRevision !== expectedRevision)
              throw new PiRevisionMismatchError(expectedRevision, finalRevision);
            return { rows, source: fullSource, header, leaf, compact };
          });
          // A browser that aborted while the projection is still queued frees its slot.
          res.once('close', detail.cancel);
          let result: PiDetailResult;
          try {
            result = await wait(detail.promise);
          } catch (error) {
            // The browser went away (or the projection was dropped because nobody waits for it):
            // nothing to answer, and not a storage failure.
            if (res.destroyed || isDetailCancelled(error)) return;
            if (isDetailBusyError(error)) {
              json(res, 503, { error: (error as Error).message, retry: true });
              return;
            }
            // History moved under the reader (an append or generation switch). Nothing was
            // cached; the browser can simply ask again for the new version.
            if (isPiRevisionMismatch(error)) {
              json(res, 409, { error: (error as Error).message, retry: true });
              return;
            }
            // A stored entry lost its body: say the history is incomplete rather than answering
            // with a shorter one that would look complete.
            if (isPiEntryBodyMissingError(error)) {
              json(res, 500, { error: (error as Error).message });
              return;
            }
            throw error;
          } finally {
            res.off('close', detail.cancel);
            detail.cancel();
          }
          checkReadDeadline();
          res.writeHead(result.status, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          });
          res.end(result.bytes);
          return;
        }
        if (
          req.method === 'POST' &&
          parts.length === 2 &&
          ['hide', 'restore', 'delete-missing'].includes(parts[1] ?? '')
        ) {
          // 会话操作仍读完整来源行：它比对 identity/path，不能拿精简引用替代。
          const [source] = await storage.listPiSources(id);
          if (!source || source.status === 'cleaned') {
            json(res, 404, { error: 'Source not found' });
            return;
          }
          const deleting = parts[1] === 'delete-missing';
          if (deleting) {
            const rawBody = await readRequestBody(req, res, 4096, 'Request too large');
            if (!rawBody) return;
            const body = rawBody.toString('utf8');
            let confirmed = false;
            try {
              confirmed = JSON.parse(body).confirm === true;
            } catch {}
            if (!confirmed) {
              json(res, 409, { error: 'Explicit cleanup confirmation is required' });
              return;
            }
          }
          if (piMutation) {
            json(res, 409, { error: 'Session operation in progress' });
            return;
          }
          piMutation = true;
          const session = String(source.sessionId);
          const activity = deleting
            ? {
                session,
                state: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
              }
            : undefined;
          cleanupActivity = activity;
          try {
            const revision = deleting ? await storage.piCleanupRevision(session) : undefined;
            await sync.stop();
            if (deleting) {
              const deadline = Date.now() + 500;
              while (sessionRequests.has(session) && Date.now() < deadline)
                await new Promise((resolve) => setTimeout(resolve, 10));
              if (sessionRequests.has(session)) {
                json(res, 409, {
                  error: 'Session requests are still arriving or pending; data retained',
                  retry: true,
                });
                return;
              }
            }
            if (shuttingDown) {
              json(res, 503, { error: 'Context Loom is stopping', retry: true });
              return;
            }
            const discovery = deleting
              ? await sync
                  .verifyMissingSource({
                    root: String(source.root),
                    identity: String(source.identity),
                    sessionId: session,
                  })
                  .catch(() => undefined)
              : undefined;
            if (!deleting) {
              await sync.scan();
              const state = await storage.getPiSyncState();
              if (state?.phase !== 'idle' || Number(state.failed) !== 0) {
                json(res, 409, { error: 'Sync incomplete or source conflict; operation refused' });
                return;
              }
            }
            const current = await storage.listPiSources();
            const matching = current.filter((item) => item.sessionId === source.sessionId);
            if (
              matching.length !== 1 ||
              matching[0]?.id !== source.id ||
              matching[0]?.identity !== source.identity
            ) {
              json(res, 409, {
                error: 'Source changed or session IDs conflict; operation refused',
                ...(deleting ? { retry: true } : {}),
              });
              return;
            }
            if (deleting) {
              if (!discovery || !activity || revision === undefined) {
                json(res, 409, {
                  error: 'Source absence or root identity cannot be verified; data retained',
                  retry: true,
                });
                return;
              }
              if (Atomics.load(activity.state, 0) !== 0 || sessionRequests.has(session)) {
                json(res, 409, {
                  error: 'Session requests arrived or are still pending; data retained',
                  retry: true,
                });
                return;
              }
              let cleaned = false;
              try {
                cleaned = await storage.cleanupMissingPiSource(
                  id,
                  String(source.identity),
                  Number(source.activeGeneration),
                  {
                    ...discovery,
                    sourcePath: String(source.path),
                    revision,
                    activity: activity.state,
                  },
                );
              } catch {
                // In-progress records or changed ownership must keep all data.
              }
              if (!cleaned) {
                json(res, 409, {
                  error: 'Source, root identity, or pending writes prevent cleanup; data retained',
                  retry: true,
                });
                return;
              }
              json(res, 200, { ok: true });
            } else if (parts[1] === 'hide') {
              await storage.hidePiSession(String(source.sessionId));
              const baselineEstablished = await sync.establishHideBaseline(id);
              json(res, 200, { ok: true, baselineEstablished });
            } else {
              await storage.restorePiSession(String(source.sessionId));
              json(res, 200, { ok: true });
            }
          } finally {
            cleanupActivity = undefined;
            piMutation = false;
            if (syncStarted) sync.start(!deleting);
          }
          return;
        }
      }
      if (req.method === 'GET' && path === '/api/home/overview') {
        const snapshot = await readHomeOverview();
        const refreshing = refreshHomeOverview();
        await sendJson(res, 200, {
          ...snapshot,
          stale: snapshot.stale || refreshing,
          refreshing,
          error: overviewError,
        });
        return;
      }
      if (req.method === 'GET' && path === '/api/cost-totals/snapshot') {
        await sendJson(res, 200, await storage.lastSessionCostTotals());
        return;
      }
      if (req.method === 'GET' && path === '/api/cost-totals') {
        const totals = await readCostTotals(true);
        await sendJson(res, totals === null ? 202 : 200, totals);
        return;
      }
      if (req.method === 'GET' && path === '/api/requests') {
        const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const session = params.get('session');
        if (params.get('view') === 'page' && session !== null) {
          const limit = Number(params.get('limit') ?? '100');
          if (!Number.isSafeInteger(limit) || limit < 0 || limit > 1000) {
            json(res, 400, { error: 'Invalid record page limit' });
            return;
          }
          const { prioritizeHistory, ...result } = await storage.sessionRecordPage(
            session,
            limit,
            params.get('since') ?? undefined,
          );
          if (prioritizeHistory) sync.prioritizeSession(session);
          await sendJson(res, 200, {
            ...result,
            records: result.records.map((row) => ({
              id: row.id,
              sessionId: row.sessionId,
              branchId: row.branchId,
              createdAt: row.createdAt,
              question: row.question ?? null,
              ...row.summary,
              ...displayState(row.id, row.status, row.error),
            })),
          });
          return;
        }
        const records = (await storage.list(session === null ? undefined : [session])).map(
          (row) => ({
            id: row.id,
            sessionId: row.sessionId,
            branchId: row.branchId,
            createdAt: row.createdAt,
            question: row.question ?? null,
            ...row.summary,
            ...displayState(row.id, row.status, row.error),
          }),
        );
        await sendJson(res, 200, records);
        return;
      }
      if (req.method === 'GET' && path === '/api/requests/diff') {
        const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const before = query.get('before'),
          after = query.get('after'),
          version = query.get('version') ?? 'original';
        if (
          !before ||
          !after ||
          !ID.test(before) ||
          !ID.test(after) ||
          (version !== 'original' && version !== 'forwarded')
        ) {
          json(res, 400, { error: 'Invalid comparison parameters' });
          return;
        }
        try {
          const diff = await storage.compareRequests(before, after, version);
          await sendJson(res, diff ? 200 : 404, diff ?? { error: 'Record not found' });
        } catch (error) {
          if ((error as Error).name !== 'RequestComparisonError') throw error;
          json(res, 400, { error: (error as Error).message });
        }
        return;
      }
      if (path.startsWith('/api/requests/')) {
        const id = path.slice('/api/requests/'.length);
        if (!ID.test(id)) {
          json(res, 400, { error: 'Invalid record ID' });
          return;
        }
        if (req.method === 'GET') {
          const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
          if (params.get('compare') === 'previous') {
            const comparison = await storage.comparePreviousRequest(id);
            await sendJson(
              res,
              comparison ? 200 : 404,
              comparison ?? { error: 'Record not found' },
            );
            return;
          }
          if (params.get('native') === '1') {
            const row = await storage.getDetail(id);
            await sendJson(
              res,
              row ? 200 : 404,
              row
                ? {
                    request: row.request,
                    forwardedRequest:
                      row.summary.source === 'pi-offline' ? null : row.forwardedRequest,
                  }
                : { error: 'Record not found' },
            );
            return;
          }
          const streaming =
            params.get('stream') === '1' ||
            req.headers.accept?.includes('application/x-ndjson') === true;
          if (activeRecordLoads >= maxRecordLoads) {
            json(res, 503, { error: 'Historical details are busy; please retry', retry: true });
            return;
          }
          activeRecordLoads++;
          let record: Awaited<ReturnType<typeof load>>;
          try {
            record = await load(id);
          } finally {
            activeRecordLoads--;
          }
          if (!record) {
            json(res, 404, { error: 'Record not found' });
            return;
          }
          checkReadDeadline();
          if (res.destroyed) return;
          if (streaming) {
            // 浏览器靠 forwardedSame 复用请求正文，逐字节相同的转发体不必再传一遍。
            const frame = await sendDetailFrame({
              type: 'record',
              record: record.forwardedSame ? { ...record, forwardedRequest: undefined } : record,
            });
            res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
            res.writeHead(200, {
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            });
            res.flushHeaders();
            if (!(await writeDetailFrame(res, frame))) return;
          }
          // 请求里缺的思考在 pi 侧还有；先拿到它，估算时才能把这些思考的 token 一并算上。
          const thinking = await piThinkingFor(record);
          const backfilled = thinking.piThinking
            ? new Map(
                Object.entries(thinking.piThinking).map(([index, text]) => [Number(index), text]),
              )
            : undefined;
          const previousId = await storage.previousRecordId(id);
          // A completion changes stored state in the same transaction as the response. Key
          // estimates on those stored states, including the predecessor used for token deltas;
          // only the status is read here, so a cache hit never loads the previous record.
          const previousStatus = previousId ? await storage.recordStatus(previousId) : undefined;
          // 补显示的思考会随 pi 会话增长而变，估算结果必须跟着变，所以把它的指纹也放进缓存键。
          const thinkingKey = thinking.piThinking
            ? [thinking.piThinkingSource ?? '', thinkingDigest(thinking.piThinking)].join('|')
            : '';
          const key = [id, record.state, previousId ?? '', previousStatus ?? '', thinkingKey].join(
            '|',
          );
          if (res.destroyed) return;
          checkReadDeadline();
          const estimate = details.recordDetail(key, async () => {
            const previous = previousId ? await load(previousId) : undefined;
            return {
              record: {
                sessionId: record.sessionId,
                request: record.request,
                forwardedRequest: record.forwardedRequest,
                response: record.response,
              },
              previous: previous
                ? {
                    sessionId: previous.sessionId,
                    request: previous.request,
                    forwardedRequest: previous.forwardedRequest,
                    response: previous.response,
                  }
                : undefined,
              backfilled,
            };
          });
          res.once('close', estimate.cancel);
          let estimated: Awaited<typeof estimate.promise>;
          try {
            estimated = await wait(estimate.promise);
          } catch (error) {
            // The browser went away (or the estimate was dropped because nobody waits for it).
            if (res.destroyed || isDetailCancelled(error)) return;
            if (isRetryableReadError(error)) throw error;
            if (streaming) {
              await writeDetailFrame(
                res,
                await sendDetailFrame({
                  type: 'metrics-error',
                  error: 'Token estimates are unavailable; request content is complete',
                }),
              );
              res.end();
              return;
            }
            throw error;
          } finally {
            res.off('close', estimate.cancel);
            estimate.cancel();
          }
          if (streaming) {
            await writeDetailFrame(
              res,
              await sendDetailFrame({
                type: 'metrics',
                ...thinking,
                tokens: estimated.tokens,
                inferredUserTokens: estimated.inferredUserTokens,
              }),
            );
            res.end();
            return;
          }
          await sendJson(res, 200, {
            ...record,
            ...thinking,
            tokens: estimated.tokens,
            inferredUserTokens: estimated.inferredUserTokens,
          });
          return;
        }
        if (req.method === 'DELETE') {
          if (!(await storage.delete(id))) {
            json(res, 404, { error: 'Record not found' });
            return;
          }
          res.writeHead(204);
          res.end();
          return;
        }
      }
      const endpoint = path.endsWith('/chat/completions')
        ? '/chat/completions'
        : path.endsWith('/responses')
          ? '/responses'
          : path.endsWith('/messages')
            ? '/messages'
            : path.endsWith('/interactions:createPerUserQuota')
              ? '/interactions:createPerUserQuota'
              : path.endsWith('/interactions')
                ? '/interactions'
                : null;
      if (req.method !== 'POST' || !path.startsWith('/proxy/') || !endpoint) {
        json(res, 404, { error: 'Not found' });
        return;
      }
      let upstream: URL;
      try {
        const base = decodeURIComponent(path.slice('/proxy/'.length, -endpoint.length));
        upstream = new URL(`${base.replace(/\/$/, '')}${endpoint}`);
        if (
          !['http:', 'https:'].includes(upstream.protocol) ||
          upstream.username ||
          upstream.password ||
          upstream.search ||
          upstream.hash
        )
          throw new Error('Invalid URL');
      } catch {
        json(res, 400, { error: 'Invalid upstream base URL' });
        return;
      }
      if (isBlockedUpstreamHost(upstream.hostname)) {
        json(res, 403, { error: 'Blocked upstream host' });
        return;
      }
      const reqPort = host.includes(':') ? Number(host.split(':')[1]) : 80;
      const upstreamPort = upstream.port
        ? Number(upstream.port)
        : upstream.protocol === 'https:'
          ? 443
          : 80;
      const hopHeader = req.headers['x-loom-hop'];
      const looped =
        (typeof hopHeader === 'string' && hopHeader.split(',').includes(proxyLoopId)) ||
        (upstream.protocol === 'http:' &&
          isLoopbackHost(upstream.hostname) &&
          upstreamPort === reqPort &&
          upstream.pathname.startsWith('/proxy/'));
      if (looped) {
        json(res, 508, { error: 'Proxy loop detected' });
        return;
      }
      const sessionHeader = req.headers['x-loom-session'];
      const captureHeader = req.headers['x-loom-pi-capture'];
      const requestId = req.headers['x-loom-request-id'];
      const piRequestId =
        typeof sessionHeader === 'string' && validPiRequestId(requestId) ? requestId : undefined;
      const piCapture = piRequestId && isPiCapture(captureHeader) ? captureHeader : undefined;
      if (typeof sessionHeader === 'string') {
        // A cleanup that is already running must give way to this request; the cleanup re-checks
        // activity before it removes anything and retains the data if the session is busy.
        if (cleanupActivity?.session === sessionHeader)
          Atomics.compareExchange(cleanupActivity.state, 0, 0, 1);
        if (!piCapture) sync.prioritizeSession(sessionHeader);
        sessionRequests.set(sessionHeader, (sessionRequests.get(sessionHeader) ?? 0) + 1);
        let released = false;
        releaseRequest = () => {
          if (released) return;
          released = true;
          const count = (sessionRequests.get(sessionHeader) ?? 1) - 1;
          if (count === 0) sessionRequests.delete(sessionHeader);
          else sessionRequests.set(sessionHeader, count);
        };
      }
      let body: Buffer | null | undefined = await readRequestBody(
        req,
        res,
        LIMIT,
        'Request exceeds 32 MiB',
        true,
      );
      if (!body) return;
      const requestBytes = body.length;
      let payload: Record<string, unknown> | undefined;
      try {
        payload = object(JSON.parse(body.toString('utf8')));
        if (
          !Array.isArray(payload.messages) &&
          !(
            (endpoint === '/responses' ||
              endpoint === '/interactions' ||
              endpoint === '/interactions:createPerUserQuota') &&
            (Array.isArray(payload.input) || typeof payload.input === 'string')
          )
        )
          throw new Error('Missing context');
      } catch {
        json(res, 400, {
          error:
            'Expected a Chat Completions/Anthropic messages, Responses, or Google Interactions input JSON request',
        });
        return;
      }
      const requestStream = payload.stream === true;
      // Provider retries share a Pi ID; every HTTP arrival is a separate upstream attempt.
      const id = randomUUID();
      res.setHeader('x-loom-record-id', id);
      // 旧扩展没有显式副本 ID。新版上传缺失时只少一份对照，无须猜测候选副本。
      const payloadId = req.headers['x-loom-payload-id'];
      const piRequestKey =
        typeof sessionHeader === 'string' && (payloadId === undefined || payloadId === piRequestId)
          ? payloads.take(
              sessionHeader,
              payload,
              Date.now(),
              piRequestId && payloadId === piRequestId ? piRequestId : undefined,
            )
          : undefined;
      const branchHeader = req.headers['x-loom-branch'];
      // pi-goal 的审核跑在隔离会话里，不带 x-loom-session；提示词里的 goal id 是它的身份。
      const context = requestContext(payload);
      const question = typeof sessionHeader === 'string' ? null : auditInfo(context.messages);
      if (question) question.fingerprint = auditFingerprint(context.messages) ?? undefined;
      const createdAt = new Date().toISOString();
      const sessionId =
        typeof sessionHeader === 'string'
          ? sessionHeader
          : question
            ? auditSessionId(question)
            : `unassigned-${id}`;
      // 审核没有分支头：同一次审核（同提示词指纹）复用同一个 branch，另一次审核另起。
      let auditBranch: string | null = null;
      let auditBranchMissing = false;
      if (typeof branchHeader !== 'string' && question) {
        try {
          auditBranch = await storage.auditBranchId(sessionId, question, createdAt);
        } catch (error) {
          auditBranchMissing = true;
          warnError(`审核分支归属缺失，请求继续转发（${id}）`, error);
        }
      }
      if (res.destroyed) return;
      const record = {
        id,
        createdAt,
        sessionId,
        sessionName: headerText(req.headers['x-loom-session-name']),
        // 审核没有分支头：同一次审核（同提示词指纹）复用同一个 branch，别的一次审核另起。
        branchId: typeof branchHeader === 'string' ? branchHeader : auditBranch,
        upstream: `${upstream.origin}${upstream.pathname}`,
        status: 0,
        response: { raw: '', ...decodeResponse('', true) },
        error: null as string | null,
      };
      const providerHeader = headerText(req.headers['x-loom-provider']);
      const cwdHeader = headerText(req.headers['x-loom-cwd']);
      const summary = {
        upstream: record.upstream,
        sessionName: record.sessionName,
        ...(providerHeader ? { provider: providerHeader } : {}),
        ...(cwdHeader ? { cwd: cwdHeader } : {}),
        model: payload.model,
        firstUser: firstUserText(context.messages),
        status: 0,
        complete: false,
        usage: null,
        piRequest: piRequestKey ?? null,
        ...(piRequestId ? { piRequestId } : {}),
        ...(piCapture ? { piCapture } : {}),
        ...(auditBranchMissing ? { auditBranchMissing: true } : {}),
        ...(endpoint === '/messages'
          ? { requestProtocol: 'anthropic' }
          : endpoint === '/interactions' || endpoint === '/interactions:createPerUserQuota'
            ? { requestProtocol: 'google-interactions' }
            : {}),
      };
      const requestTicket = queue.create({
        id,
        sessionId: record.sessionId,
        branchId: record.branchId,
        createdAt: record.createdAt,
        request: payload,
        forwardedRequest: payload,
        summary,
        question,
      });
      // Allow the parsed request object graph (up to ~120 MiB) to be GC'd while streaming.
      payload = undefined;
      active.add(id);
      let reported = false;
      const reportFailure = (
        stage: 'request' | 'response',
        result: Extract<WriteResult, { ok: false }>,
      ) => {
        if (reported) return;
        reported = true;
        const reason = writeFailureReason(result);
        failed(id, 'error' in result && result.error ? result.error : reason);
        log.writeDiagnostic({
          event: 'write_failed',
          stage,
          reason,
          recordId: id,
          ...(piRequestId ? { piRequestId } : {}),
          requestBytes,
          // A rejected payload names the limit that stopped it; other failures carry no counters.
          ...(result.reason === 'full'
            ? {
                limit: result.limit,
                pendingItems: result.pendingItems,
                pendingBytes: result.pendingBytes,
                limitItems: result.limitItems,
                limitBytes: result.limitBytes,
                writeBytes: result.writeBytes,
              }
            : {}),
          ...('error' in result ? { error: result.error } : {}),
        });
      };
      // Forwarding never waits for the disk. The queued create owns ordering: its completion
      // write depends on `requestTicket.done`, and a real failure is reported below.
      void requestTicket.done.then((result) => {
        if (!result.ok) reportFailure('request', result);
      });
      const headers = headersWithoutHop(req.headers);
      for (const key of Object.keys(headers)) {
        if (
          key.startsWith('x-loom-') ||
          key.startsWith('sec-fetch-') ||
          key === 'cookie' ||
          key === 'origin' ||
          key === 'referer'
        )
          delete headers[key];
      }
      if (isLoopbackHost(upstream.hostname)) {
        headers['x-loom-hop'] =
          typeof hopHeader === 'string' ? `${hopHeader},${proxyLoopId}` : proxyLoopId;
      }
      headers.host = upstream.host;
      headers['content-length'] = String(requestBytes);
      headers['accept-encoding'] = 'identity';
      // Warm the dedicated decode worker while upstream runs so the first response (or a tight
      // shutdown interrupt) does not pay worker cold-boot latency.
      details.warmDecode();
      let finished = false;
      let incoming: import('node:http').IncomingMessage | undefined;
      let interrupt: (() => void) | undefined;
      let responseMediaType = '';
      const captured: string[] = [];
      const decoder = new StringDecoder('utf8');
      let capturedBytes = 0;
      let truncated = false;
      let unsupportedEncoding = false;
      // A closed connection can already have delivered the terminal chunk.
      const finish = (error: string | null, disconnected = false) => {
        if (finished) return;
        finished = true;
        if (interrupt) activeResponses.delete(interrupt);
        const raw = unsupportedEncoding ? '' : captured.join('') + decoder.end();
        captured.length = 0;
        if (unsupportedEncoding) error = 'Unsupported upstream content encoding';
        const streamingResponse =
          responseMediaType === 'text/event-stream'
            ? true
            : responseMediaType === 'application/json' || responseMediaType.endsWith('+json')
              ? false
              : record.status >= 400
                ? raw.trimStart().startsWith('data:')
                : requestStream;
        // Parsing up to 32 MiB of SSE belongs in the worker; fall back inline on worker failure
        // or during shutdown if the decode worker has not finished booting yet.
        const decodedResponse =
          shuttingDown && !details.isDecodeReady()
            ? Promise.resolve().then(() => decodeResponse(raw, streamingResponse))
            : details
                .decode(raw, streamingResponse)
                .catch(() => decodeResponse(raw, streamingResponse));
        const pending = decodedResponse
          .then((decoded) => persist(raw, decoded, error, disconnected))
          .catch((failure) => {
            active.delete(id);
            releaseRequest();
            warnError('代理响应落盘失败', failure);
          });
        // Shutdown waits for this so the last response still reaches the queue before it closes.
        pendingFinishes.add(pending);
        void pending.then(
          () => pendingFinishes.delete(pending),
          () => pendingFinishes.delete(pending),
        );
      };
      const persist = (
        raw: string,
        decoded: ReturnType<typeof decodeResponse>,
        error: string | null,
        disconnected: boolean,
      ) => {
        record.response = { raw, ...decoded };
        record.error =
          (disconnected && decoded.complete ? null : error) ??
          (truncated ? 'Response exceeds 32 MiB capture limit' : record.response.upstreamError);
        if (record.error || record.status >= 400) record.response.complete = false;
        if (requestTicket.accepted) {
          const completion = {
            status: (record.error || record.status >= 400
              ? 'error'
              : record.response.complete
                ? 'complete'
                : 'interrupted') as 'error' | 'complete' | 'interrupted',
            response: record.response,
            rawResponse: raw,
            error: record.error,
            summary: {
              status: record.status,
              complete: record.response.complete,
              usage: record.response.usage,
              responseModel: record.response.model,
              responseId: record.response.responseId,
            },
          };
          const ticket = requestTicket.complete(completion);
          void Promise.all([requestTicket.done, ticket.done])
            .then(([, result]) => {
              if (!result.ok && result.reason !== 'dependency') reportFailure('response', result);
            })
            .finally(() => {
              // Stay "in progress" until the completion is actually on disk, otherwise a client
              // polling during the final write would be told the response is missing.
              active.delete(id);
              releaseRequest();
            });
        } else {
          void requestTicket.done.finally(() => {
            active.delete(id);
            releaseRequest();
          });
        }
      };
      let outgoing: ReturnType<typeof httpRequest>;
      try {
        outgoing = (upstream.protocol === 'https:' ? httpsRequest : httpRequest)(
          upstream,
          {
            method: 'POST',
            headers,
            lookup: safeUpstreamLookup,
            agent: upstream.protocol === 'https:' ? upstreamHttpsAgent : upstreamHttpAgent,
          },
          (upstreamRes) => {
            incoming = upstreamRes;
            const status = upstreamRes.statusCode ?? 502;
            // 3xx would send the Loom tab to an upstream-chosen URL: finish the record and report
            // it as a failed call instead of letting the browser follow it.
            if (status >= 300 && status < 400) {
              record.status = 502;
              finish(`Upstream redirected with HTTP ${status}`);
              upstreamRes.destroy();
              json(res, 502, { error: `Upstream redirected with HTTP ${status}` });
              return;
            }
            responseMediaType =
              upstreamRes.headers['content-type']?.split(';')[0]?.trim().toLowerCase() ?? '';
            if (!upstreamRes.headers['content-type']?.trim())
              upstreamRes.headers['content-type'] = 'application/octet-stream';
            record.status = status;
            const encoding = upstreamRes.headers['content-encoding']?.trim().toLowerCase();
            unsupportedEncoding = !!encoding && encoding !== 'identity';
            try {
              res.writeHead(record.status, {
                ...responseHeadersForProxy(upstreamRes.headers),
                'content-type': inertMedia(
                  String(upstreamRes.headers['content-type'] ?? 'application/octet-stream'),
                ),
                'x-loom-record-id': id,
              });
            } catch {
              finish('Invalid upstream response headers');
              upstreamRes.destroy();
              if (!res.headersSent) json(res, 502, { error: 'Invalid upstream response headers' });
              else res.destroy();
              return;
            }
            upstreamRes.on('data', (chunk: Buffer) => {
              const remaining = LIMIT - capturedBytes;
              if (remaining > 0 && !unsupportedEncoding) {
                captured.push(decoder.write(chunk.subarray(0, remaining)));
                capturedBytes += Math.min(remaining, chunk.length);
              }
              if (chunk.length > remaining) truncated = true;
            });
            upstreamRes.on('end', () => finish(null));
            upstreamRes.on('close', () => {
              if (!upstreamRes.complete) {
                finish('Upstream response interrupted');
                if (!res.writableEnded) res.destroy();
              }
            });
            upstreamRes.on('error', () => {
              finish('Upstream response interrupted');
              res.destroy();
            });
            upstreamRes.pipe(res);
          },
        );
      } catch {
        responseOwnsRequest = true;
        finish('Upstream connection failed or timed out');
        if (!res.headersSent) json(res, 502, { error: 'Upstream connection failed or timed out' });
        else res.destroy();
        return;
      }
      outgoing.setTimeout(300_000, () => outgoing.destroy(new Error('Upstream idle timeout')));
      outgoing.on('error', () => {
        finish('Upstream connection failed or timed out');
        if (!res.headersSent) json(res, 502, { error: 'Upstream connection failed or timed out' });
        else res.destroy();
      });
      const disconnect = (reason: string) => {
        finish(reason, true);
        incoming?.destroy();
        outgoing.destroy();
      };
      interrupt = () => disconnect('Server shutdown interrupted the upstream response');
      activeResponses.add(interrupt);
      res.on('close', () => {
        if (!res.writableFinished) disconnect('Client disconnected');
      });
      res.on('error', () => {
        if (!res.writableFinished) disconnect('Client disconnected');
      });
      responseOwnsRequest = true;
      outgoing.end(body);
      body = undefined;
    } catch (error) {
      // Node rejects the body iterator with ECONNRESET when the client disconnects mid-upload.
      if (!req.complete && req.aborted && (error as NodeJS.ErrnoException)?.code === 'ECONNRESET')
        return;
      checkReadDeadline();
      if (signal && isRetryableReadError(error)) throw error;
      warnError('请求处理或存储读取失败', error);
      if (!res.headersSent) json(res, 500, { error: 'Local request or storage failure' });
      else res.destroy();
    } finally {
      if (!responseOwnsRequest) releaseRequest();
    }
  };
  const server = createServer(async (req, res) => {
    if (req.method !== 'GET') {
      await handle(req, res);
      return;
    }
    const controller = new AbortController();
    const disconnected = () => controller.abort();
    res.once('close', disconnected);
    try {
      await runRead(controller.signal, () => handle(req, res), readTimeoutMs);
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (isRetryableReadError(error)) {
        const retry = { error: error.message, retry: true };
        if (!res.headersSent) json(res, 503, retry);
        else if (String(res.getHeader('content-type')).startsWith('application/x-ndjson'))
          res.end(`${JSON.stringify({ type: 'metrics-error', ...retry })}\n`);
        else res.destroy();
      } else res.destroy();
    } finally {
      res.off('close', disconnected);
    }
  });
  server.headersTimeout = 60_000;
  server.maxConnections = 256;
  let trashCleanupPending: Promise<void> | undefined;
  const runTrashCleanup = () => {
    if (shuttingDown || trashCleanupPending) return;
    trashCleanupPending = (async () => {
      try {
        while (!shuttingDown) {
          const result = await storage.purgeExpiredTrash(new Date().toISOString(), 50);
          if (!result.purged || !result.remaining) break;
        }
      } catch {
        // Ignore transient cleanup failures; the next hourly sweep will retry.
      }
    })().finally(() => {
      trashCleanupPending = undefined;
    });
  };
  const trashCleanupTimer = setInterval(runTrashCleanup, 60 * 60 * 1000);
  trashCleanupTimer.unref();
  server.once('listening', () => {
    void replayOffline();
    runTrashCleanup();
  });
  let backgroundStopped: Promise<PromiseSettledResult<unknown>[]> | undefined;
  const stopBackground = () => {
    if (backgroundStopped) return backgroundStopped;
    syncStarted = false;
    clearInterval(offlineTimer);
    clearInterval(trashCleanupTimer);
    shuttingDown = true;
    homeController.abort();
    if (homeCacheTimer) clearTimeout(homeCacheTimer);
    if (overviewTimer) clearTimeout(overviewTimer);
    backgroundStopped = Promise.allSettled([
      offlineJournal.stop(),
      offlinePending,
      trashCleanupPending,
      homeCachePending,
      costTotalsPending?.catch(() => {}),
      auditBackfill,
      sync.stop(),
    ]);
    return backgroundStopped;
  };
  return Object.assign(server, {
    ready: () => storage.waitUntilReady(),
    startSync: () => {
      syncStarted = true;
      sync.start();
    },
    startOfflineReplay: () => {
      void replayOffline();
    },
    beginShutdown: () => {
      void stopBackground();
    },
    interruptResponses: () => {
      // Register the completion writes before the HTTP server closes the sockets.
      for (const interrupt of activeResponses) interrupt();
    },
    async shutdown(timeoutMs = 60_000): Promise<void> {
      const deadline = performance.now() + Math.max(500, timeoutMs);
      const teardownReserve = Math.min(3000, Math.floor(timeoutMs / 4));
      const raceBudget = async <T>(work: Promise<T>, label: string): Promise<T | undefined> => {
        const remaining = Math.max(50, Math.floor(deadline - teardownReserve - performance.now()));
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            work,
            new Promise<undefined>((_, reject) => {
              timer = setTimeout(() => reject(new Error(`${label} timed out`)), remaining);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      };
      const errors: unknown[] = [];
      try {
        for (const result of (await raceBudget(stopBackground(), 'Background shutdown')) ?? []) {
          if (result.status === 'rejected') errors.push(result.reason);
        }
      } catch (error) {
        errors.push(error);
      }
      try {
        while (pendingFinishes.size) {
          await raceBudget(Promise.allSettled([...pendingFinishes]), 'Pending response decode');
        }
      } catch (error) {
        errors.push(error);
      }
      try {
        const queueBudget = Math.max(
          50,
          Math.floor(deadline - teardownReserve - performance.now()),
        );
        const drained = await queue?.close(queueBudget);
        if (drained === false) {
          log.writeDiagnostic({ event: 'queue_drain_failed', reason: 'write_timeout' });
          warn('存储队列排空超时，记录可能缺失。');
          throw new Error('Storage queue drain timed out');
        }
      } catch (error) {
        errors.push(error);
      }
      try {
        await details.close();
      } catch (error) {
        errors.push(error);
      }
      try {
        await storage.close();
      } catch (error) {
        errors.push(error);
      }
      upstreamHttpAgent.destroy();
      upstreamHttpsAgent.destroy();
      await log.flush();
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'Loom shutdown failed');
    },
  });
}
