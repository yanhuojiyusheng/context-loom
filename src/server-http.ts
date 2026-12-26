import { lookup as dnsLookup } from 'node:dns';
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  RequestOptions,
  ServerResponse,
} from 'node:http';
import { isDetailBusyError } from './detail-service.ts';
import { type EncodeOptions, encodeJson, encodeJsonParts } from './json-encode.ts';
import { object, requestContext } from './protocol.ts';
import {
  checkReadDeadline,
  ReadDeadlineError,
  ReadWorkerRetiredError,
  readScope,
} from './read-deadline.ts';
import { firstUserTitle } from './session-title.ts';
import type { WriteResult } from './write-queue.ts';

export const LIMIT = 32 * 1024 * 1024;
export const ID = /^[a-f0-9-]{36}$/;
export const defaultOverviewTimeoutMs = 120_000;
export const proxyBodyMaxBytes = 256 * 1024 * 1024;

export function isRetryableReadError(error: unknown): error is Error {
  return (
    error instanceof ReadDeadlineError ||
    error instanceof ReadWorkerRetiredError ||
    isDetailBusyError(error)
  );
}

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

export function headersWithoutHop(headers: IncomingHttpHeaders) {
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
  'x-ds-trace-id',
  'x-ds-request-id',
  'x-deepseek-request-id',
  'x-request-id',
  'request-id',
]);

export function responseHeadersForProxy(
  headers: IncomingHttpHeaders,
): Record<string, string | string[]> {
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
export function inertMedia(contentType: string): string {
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

export function isBlockedUpstreamHost(hostname: string): boolean {
  const host = stripBrackets(hostname).toLowerCase().replace(/\.$/, '');
  if (BLOCKED_UPSTREAM_HOSTNAMES.has(host)) return true;
  return isBlockedUpstreamIp(host);
}

export function isLoopbackHost(hostname: string): boolean {
  const host = stripBrackets(hostname).toLowerCase().replace(/\.$/, '');
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

export const safeUpstreamLookup: NonNullable<RequestOptions['lookup']> = (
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
export function headerText(value: string | string[] | undefined): string | null {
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
export function requestMessages(value: unknown): unknown[] {
  const messages = requestContext(object(value)).messages;
  return Array.isArray(messages) ? messages : [];
}

export function firstUserText(messages: unknown): string | null {
  return firstUserTitle(messages);
}

// 告警要留下原因，否则只剩一句通用提示，无法定位是哪个存储或同步调用失败。
export function errorReason(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? `: ${error.cause.message}` : '';
    return `${error.message}${cause}`;
  }
  return String(error);
}

export async function serializeDetailFrame(
  value: unknown,
  encode?: EncodeOptions,
): Promise<Uint8Array> {
  const bytes = await encodeJson(value, encode);
  checkReadDeadline();
  const frame = new Uint8Array(bytes.byteLength + 1);
  frame.set(bytes, 0);
  frame[bytes.byteLength] = 0x0a;
  return frame;
}

export async function writeDetailFrame(res: ServerResponse, frame: Uint8Array): Promise<boolean> {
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

export function json(res: ServerResponse, status: number, value: unknown) {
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
export async function jsonRead(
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
export function writeFailureReason(result: Extract<WriteResult, { ok: false }>): string {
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

export function destroyReqAfterRes(req: IncomingMessage, res: ServerResponse) {
  if (res.destroyed || res.writableEnded) {
    if (!req.destroyed) req.destroy();
    return;
  }
  const destroyReq = () => {
    if (!req.destroyed) req.destroy();
  };
  res.once('finish', destroyReq);
  res.once('close', destroyReq);
}

export function drainAndReject(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  error: string,
) {
  return new Promise<void>((resolveReject) => {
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
}

export type RequestBodyReader = (
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number,
  tooLargeMessage: string,
  enforceBudget?: boolean,
) => Promise<Buffer | null>;

export function createRequestBodyReader(
  requestBodyTimeoutMs: number,
  maxBudgetBytes = proxyBodyMaxBytes,
): RequestBodyReader {
  let proxyBodyBytes = 0;
  return async (req, res, maxBytes, tooLargeMessage, enforceBudget = false) => {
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
      if (contentLength > maxBudgetBytes - proxyBodyBytes) {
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
            if (buf.length > maxBudgetBytes - proxyBodyBytes) {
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
}
