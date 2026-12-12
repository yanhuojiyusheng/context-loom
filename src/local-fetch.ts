import type { OutgoingHttpHeaders } from 'node:http';
import { Agent, request as httpRequest, type IncomingMessage } from 'node:http';

/**
 * Marker placed on Loom's own fetch dispatcher so `localFetch` can inspect the underlying fetch
 * function instead of treating Loom's wrapper as a user/test mock.
 */
export const localFetchPassthrough = Symbol.for('context-loom.local-fetch-passthrough');

// Dedicated non-proxy loopback agent: bypasses HTTP_PROXY/NO_PROXY (including Windows-style `127.*`
// entries that undici does not recognize) as well as Node 24's NODE_USE_ENV_PROXY=1.
const localAgent = new Agent({ keepAlive: false, maxSockets: 64 });
const initialFetch = globalThis.fetch;

type FetchWithMeta = typeof fetch & {
  [localFetchPassthrough]?: typeof fetch;
  mock?: unknown;
};

function unwrapFetch(fn: typeof fetch): FetchWithMeta {
  let current: FetchWithMeta = fn;
  for (let depth = 0; depth < 8; depth++) {
    const next = current[localFetchPassthrough];
    if (typeof next !== 'function' || next === current) break;
    current = next;
  }
  return current;
}

function isRuntimeFetch(fn: typeof fetch): boolean {
  const target = unwrapFetch(fn);
  if (typeof target.mock === 'object' && target.mock !== null) return false;
  if (target === initialFetch) return true;
  if (target.name !== 'fetch') return false;
  try {
    const source = Function.prototype.toString.call(target);
    return (
      source.includes('[native code]') || source.includes('fetchImpl') || source.includes('undici')
    );
  } catch {
    return false;
  }
}

function loopbackHttpUrl(input: string | URL | Request): URL | null {
  try {
    const raw = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
    const url = new URL(raw);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') return null;
    return url;
  } catch {
    return null;
  }
}

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  return new DOMException('The operation was aborted.', 'AbortError');
}

function isReadableStream(value: unknown): value is ReadableStream<Uint8Array> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'getReader' in value &&
    typeof (value as { getReader?: unknown }).getReader === 'function'
  );
}

async function normalizeBody(
  body: BodyInit | null | undefined,
  headers: Headers,
): Promise<{ buffer?: Buffer; stream?: ReadableStream<Uint8Array> }> {
  if (body === null || body === undefined) return {};
  if (typeof body === 'string') return { buffer: Buffer.from(body, 'utf8') };
  if (body instanceof Uint8Array) {
    return { buffer: Buffer.from(body.buffer, body.byteOffset, body.byteLength) };
  }
  if (body instanceof ArrayBuffer) return { buffer: Buffer.from(body) };
  if (ArrayBuffer.isView(body)) {
    return { buffer: Buffer.from(body.buffer, body.byteOffset, body.byteLength) };
  }
  if (body instanceof URLSearchParams) {
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
    }
    return { buffer: Buffer.from(body.toString(), 'utf8') };
  }
  if (body instanceof Blob) {
    if (!headers.has('content-type') && body.type) headers.set('content-type', body.type);
    return { buffer: Buffer.from(await body.arrayBuffer()) };
  }
  if (isReadableStream(body)) return { stream: body };
  // Fall back to Response for any other BodyInit (e.g. FormData).
  const serialized = new Response(body);
  if (!headers.has('content-type')) {
    const type = serialized.headers.get('content-type');
    if (type) headers.set('content-type', type);
  }
  return { buffer: Buffer.from(await serialized.arrayBuffer()) };
}

function responseBodyStream(
  res: IncomingMessage,
  signal: AbortSignal | null | undefined,
): ReadableStream<Uint8Array> {
  let closed = false;
  let onAbort: (() => void) | undefined;
  const detach = () => {
    if (onAbort && signal) signal.removeEventListener('abort', onAbort);
    onAbort = undefined;
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const close = () => {
        if (closed) return;
        closed = true;
        detach();
        try {
          controller.close();
        } catch {
          /* already closed or errored */
        }
      };
      const fail = (error: unknown) => {
        if (closed) return;
        closed = true;
        detach();
        try {
          controller.error(error);
        } catch {
          /* already closed or errored */
        }
      };
      onAbort = () => {
        const reason = signal ? abortReason(signal) : new DOMException('Aborted', 'AbortError');
        res.destroy();
        fail(reason);
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      res.on('data', (chunk: Buffer) => {
        if (closed) return;
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        if ((controller.desiredSize ?? 0) <= 0) res.pause();
      });
      res.on('end', close);
      res.on('close', () => {
        if (closed) return;
        if (res.complete) close();
        else fail(new TypeError('terminated'));
      });
      res.on('error', fail);
    },
    pull() {
      if (!closed) res.resume();
    },
    cancel() {
      closed = true;
      detach();
      res.destroy();
    },
  });
}

/**
 * Send an HTTP request directly to `http://127.0.0.1` over `node:http` without consulting any
 * `HTTP_PROXY` / `NO_PROXY` environment settings or global Undici proxy dispatcher.
 */
export async function localHttpFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const url = loopbackHttpUrl(input);
  if (!url) throw new TypeError('localHttpFetch only accepts http://127.0.0.1 URLs');

  const baseRequest = input instanceof Request ? input : undefined;
  const method = (init?.method ?? baseRequest?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers ?? baseRequest?.headers);
  const signal = init?.signal !== undefined ? init.signal : (baseRequest?.signal ?? null);
  const redirect = init?.redirect ?? baseRequest?.redirect ?? 'follow';
  const rawBody = init?.body !== undefined ? init.body : (baseRequest?.body ?? null);

  if (signal?.aborted) throw abortReason(signal);

  const normalized = await normalizeBody(rawBody, headers);
  if (signal?.aborted) {
    void normalized.stream?.cancel().catch(() => undefined);
    throw abortReason(signal);
  }

  const outHeaders: OutgoingHttpHeaders = {};
  headers.forEach((value, key) => {
    if (key.toLowerCase() === 'host') return;
    outHeaders[key] = value;
  });
  if (normalized.buffer !== undefined && !headers.has('content-length')) {
    outHeaders['content-length'] = String(normalized.buffer.byteLength);
  }

  return await new Promise<Response>((resolve, reject) => {
    let settled = false;
    let bodyReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const stopBody = () => {
      const reader = bodyReader;
      bodyReader = undefined;
      if (reader) void reader.cancel().catch(() => undefined);
    };
    const req = httpRequest(url, {
      method,
      headers: outHeaders,
      agent: localAgent,
    });
    const cleanupPreResponse = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const rejectOnce = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanupPreResponse();
      stopBody();
      reject(error);
    };
    const onAbort = () => {
      const error = signal ? abortReason(signal) : new DOMException('Aborted', 'AbortError');
      req.destroy();
      rejectOnce(error);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    req.on('error', (error) => {
      rejectOnce(
        signal?.aborted ? abortReason(signal) : new TypeError('fetch failed', { cause: error }),
      );
    });

    req.on('response', (res) => {
      if (settled) {
        res.destroy();
        return;
      }
      settled = true;
      cleanupPreResponse();
      const status = res.statusCode ?? 500;
      if (status >= 300 && status < 400 && redirect === 'error') {
        res.destroy();
        reject(new TypeError('fetch failed', { cause: new Error('unexpected redirect') }));
        return;
      }
      const responseHeaders = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2) {
        const name = res.rawHeaders[i];
        const value = res.rawHeaders[i + 1];
        if (name && value !== undefined) responseHeaders.append(name, value);
      }
      const statusText = res.statusMessage ?? '';
      if (method === 'HEAD' || status === 204 || status === 205 || status === 304) {
        res.resume();
        resolve(new Response(null, { status, statusText, headers: responseHeaders }));
        return;
      }
      resolve(
        new Response(responseBodyStream(res, signal), {
          status,
          statusText,
          headers: responseHeaders,
        }),
      );
    });

    if (normalized.buffer !== undefined) {
      req.end(normalized.buffer);
    } else if (normalized.stream) {
      const reader = normalized.stream.getReader();
      bodyReader = reader;
      void (async () => {
        try {
          while (!req.destroyed) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            if (req.destroyed) break;
            if (!req.write(value)) {
              await new Promise<void>((resolveDrain) => {
                const finish = () => {
                  req.off('drain', finish);
                  req.off('close', finish);
                  req.off('error', finish);
                  resolveDrain();
                };
                req.once('drain', finish);
                req.once('close', finish);
                req.once('error', finish);
              });
            }
          }
          bodyReader = undefined;
          if (!req.destroyed) req.end();
        } catch (error) {
          bodyReader = undefined;
          if (!req.destroyed) req.destroy();
          rejectOnce(
            signal?.aborted ? abortReason(signal) : new TypeError('fetch failed', { cause: error }),
          );
        }
      })();
    } else {
      req.end();
    }
  });
}

/**
 * Fetch helper for Context Loom's local `http://127.0.0.1` endpoints.
 * When `fallback` is the runtime's real `fetch` (Node built-in or Pi's undici `fetch`), sends
 * directly over `node:http` so an external `HTTP_PROXY` + `NO_PROXY=127.*` never intercepts
 * loopback traffic. When tests replace or mock `globalThis.fetch`, delegates to the mock.
 */
export function localFetch(
  input: string | URL | Request,
  init?: RequestInit,
  fallback: typeof fetch = globalThis.fetch,
): Promise<Response> {
  if (loopbackHttpUrl(input) && isRuntimeFetch(fallback)) {
    return localHttpFetch(input, init);
  }
  return fallback(input, init);
}
