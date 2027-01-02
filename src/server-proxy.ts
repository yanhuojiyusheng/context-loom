import { randomUUID } from 'node:crypto';
import {
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { brotliDecompress, gunzip, inflate, zstdDecompress } from 'node:zlib';
import type { AsyncStorage } from './async-storage.ts';
import { auditFingerprint, auditInfo, auditSessionId } from './audit-turns.ts';
import { type AppliedContextEditSummary, rewriteRequestPayload } from './context-edit.ts';
import type { DetailService } from './detail-service.ts';
import type { DiagnosticLog } from './diagnostic-log.ts';
import {
  type LoomClient,
  parseDshOrigin,
  parseLoomClient,
  parseLoomParentSession,
  parseLoomPurpose,
  sanitizeRequestForStorage,
} from './dsh-wire.ts';
import type { PiPayloadStore } from './pi-payload.ts';
import { isPiCapture, validPiRequestId } from './pi-request-journal.ts';
import type { PiSync } from './pi-sync.ts';
import { decodeResponse, object, requestContext } from './protocol.ts';
import type { ContextEditRuntimeCache } from './server-edit-routes.ts';
import {
  firstUserText,
  headersWithoutHop,
  headerText,
  inertMedia,
  isBlockedUpstreamHost,
  isLoopbackHost,
  json,
  LIMIT,
  type RequestBodyReader,
  responseHeadersForProxy,
  safeUpstreamLookup,
  writeFailureReason,
} from './server-http.ts';
import type { CleanupActivity } from './server-pi-routes.ts';
import type { WriteQueue, WriteResult } from './write-queue.ts';

export type ProxyHandlerDeps = {
  storage: AsyncStorage;
  sync: PiSync;
  queue: WriteQueue;
  details: DetailService;
  payloads: PiPayloadStore;
  contextEdits?: ContextEditRuntimeCache;
  log: DiagnosticLog;
  active: Set<string>;
  sessionRequests: Map<string, number>;
  readRequestBody: RequestBodyReader;
  failed: (id: string, error: unknown, piRequestId?: string) => void;
  warnError: (message: string, error: unknown) => void;
  getCleanupActivity: () => CleanupActivity | undefined;
  isShuttingDown: () => boolean;
};

type InferenceEndpoint =
  | '/chat/completions'
  | '/responses'
  | '/messages'
  | '/interactions:createPerUserQuota'
  | '/interactions';

type ParsedProxyRoute =
  | {
      ok: true;
      routeClient?: LoomClient;
      endpoint: InferenceEndpoint | null;
      passthrough: boolean;
      /** Canonical upstream URL without query string (persisted in SQLite). */
      upstream: URL;
      /** Actual upstream URL sent over HTTP (includes req.url query string if present). */
      upstreamRequestUrl: URL;
    }
  | {
      ok: false;
      status: 400 | 404;
      error: string;
    };

function matchInferenceEndpoint(pathname: string): InferenceEndpoint | null {
  if (pathname.endsWith('/chat/completions')) return '/chat/completions';
  if (pathname.endsWith('/responses')) return '/responses';
  if (pathname.endsWith('/messages')) return '/messages';
  if (pathname.endsWith('/interactions:createPerUserQuota'))
    return '/interactions:createPerUserQuota';
  if (pathname.endsWith('/interactions')) return '/interactions';
  return null;
}

function extractRequestQuery(rawUrl: string | undefined): string {
  if (!rawUrl) return '';
  const queryStart = rawUrl.indexOf('?');
  if (queryStart < 0) return '';
  const hashStart = rawUrl.indexOf('#', queryStart);
  return hashStart >= 0 ? rawUrl.slice(queryStart, hashStart) : rawUrl.slice(queryStart);
}

function validateBaseUpstreamUrl(decodedBase: string): URL {
  const parsed = new URL(decodedBase);
  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error('Invalid URL');
  }
  return parsed;
}

function hasPathTraversal(subpath: string): boolean {
  if (!subpath.startsWith('/')) return true;
  for (const segment of subpath.split('/')) {
    if (segment === '..' || segment === '.') return true;
    try {
      const decoded = decodeURIComponent(segment);
      if (decoded === '..' || decoded === '.' || decoded.includes('/') || decoded.includes('\\')) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

export function parseProxyRoute(
  method: string | undefined,
  path: string,
  rawUrl: string | undefined,
): ParsedProxyRoute {
  if (!path.startsWith('/proxy/')) return { ok: false, status: 404, error: 'Not found' };
  const afterProxy = path.slice('/proxy/'.length);
  const requestQuery = extractRequestQuery(rawUrl);

  if (afterProxy.startsWith('@')) {
    const slashAfterAgent = afterProxy.indexOf('/');
    if (slashAfterAgent < 0) {
      return { ok: false, status: 400, error: 'Invalid upstream base URL' };
    }
    const rawAgent = afterProxy.slice(1, slashAfterAgent);
    const routeClient = parseLoomClient(rawAgent);
    if (!routeClient) {
      return { ok: false, status: 400, error: 'Unknown agent in proxy route' };
    }
    const remainder = afterProxy.slice(slashAfterAgent + 1);
    if (!remainder) {
      return { ok: false, status: 400, error: 'Invalid upstream base URL' };
    }
    const firstSlash = remainder.indexOf('/');
    const encodedBase = firstSlash >= 0 ? remainder.slice(0, firstSlash) : remainder;
    const subpath = firstSlash >= 0 ? remainder.slice(firstSlash) : '';
    let upstream: URL;
    try {
      const decodedBase = decodeURIComponent(encodedBase);
      const baseUrl = validateBaseUpstreamUrl(decodedBase);
      if (subpath && hasPathTraversal(subpath)) throw new Error('Path traversal');
      const fullPath = `${baseUrl.pathname.replace(/\/$/, '')}${subpath}` || '/';
      upstream = new URL(fullPath, baseUrl.origin);
      if (
        upstream.origin !== baseUrl.origin ||
        upstream.username ||
        upstream.password ||
        upstream.search ||
        upstream.hash
      ) {
        throw new Error('Invalid URL');
      }
    } catch {
      return { ok: false, status: 400, error: 'Invalid upstream base URL' };
    }
    const endpoint = method === 'POST' ? matchInferenceEndpoint(upstream.pathname) : null;
    const upstreamRequestUrl = new URL(upstream.toString());
    if (requestQuery) upstreamRequestUrl.search = requestQuery;
    return {
      ok: true,
      routeClient,
      endpoint,
      passthrough: endpoint === null,
      upstream,
      upstreamRequestUrl,
    };
  }

  const endpoint = matchInferenceEndpoint(path);
  if (method !== 'POST' || !endpoint) {
    return { ok: false, status: 404, error: 'Not found' };
  }
  let upstream: URL;
  try {
    const base = decodeURIComponent(path.slice('/proxy/'.length, -endpoint.length));
    upstream = validateBaseUpstreamUrl(`${base.replace(/\/$/, '')}${endpoint}`);
  } catch {
    return { ok: false, status: 400, error: 'Invalid upstream base URL' };
  }
  const upstreamRequestUrl = new URL(upstream.toString());
  if (requestQuery) upstreamRequestUrl.search = requestQuery;
  return {
    ok: true,
    endpoint,
    passthrough: false,
    upstream,
    upstreamRequestUrl,
  };
}

type DecompressResult =
  | { ok: true; buffer: Buffer; compressed: boolean }
  | { ok: false; status: 400 | 413 | 415; error: string };

const MAX_CODEX_TURN_METADATA_BYTES = 16 * 1024;
const CODEX_SESSION_ID_RE = /^[^\s\r\n]{1,128}$/u;

const zstdDecompressAsync = promisify(zstdDecompress);
const gunzipAsync = promisify(gunzip);
const inflateAsync = promisify(inflate);
const brotliDecompressAsync = promisify(brotliDecompress);

export async function decompressRequestBody(
  body: Buffer,
  contentEncodingHeader: string | string[] | undefined,
  maxBytes: number,
): Promise<DecompressResult> {
  const rawHeader = Array.isArray(contentEncodingHeader)
    ? contentEncodingHeader.join(',')
    : (contentEncodingHeader ?? '');
  const encodings = rawHeader
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0 && part !== 'identity');
  if (encodings.length === 0) {
    return { ok: true, buffer: body, compressed: false };
  }
  if (encodings.length > 4) {
    return { ok: false, status: 415, error: 'Too many Content-Encoding layers' };
  }
  let current = body;
  for (let i = encodings.length - 1; i >= 0; i--) {
    const enc = encodings[i];
    try {
      if (enc === 'zstd') {
        current = await zstdDecompressAsync(current, { maxOutputLength: maxBytes });
      } else if (enc === 'gzip' || enc === 'x-gzip') {
        current = await gunzipAsync(current, { maxOutputLength: maxBytes });
      } else if (enc === 'deflate') {
        current = await inflateAsync(current, { maxOutputLength: maxBytes });
      } else if (enc === 'br') {
        current = await brotliDecompressAsync(current, { maxOutputLength: maxBytes });
      } else {
        return { ok: false, status: 415, error: `Unsupported Content-Encoding: ${enc}` };
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        return { ok: false, status: 413, error: 'Decompressed request exceeds 32 MiB' };
      }
      return { ok: false, status: 400, error: `Invalid ${enc}-compressed request body` };
    }
    if (current.length > maxBytes) {
      return { ok: false, status: 413, error: 'Decompressed request exceeds 32 MiB' };
    }
  }
  return { ok: true, buffer: current, compressed: true };
}

function validCodexSessionId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return CODEX_SESSION_ID_RE.test(trimmed) ? trimmed : undefined;
}

function parseCodexTurnMetadata(
  header: string | string[] | undefined,
): Record<string, unknown> | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_CODEX_TURN_METADATA_BYTES) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function extractCodexHeaderAttribution(headers: IncomingMessage['headers']): {
  sessionId?: string;
  parentSession?: string;
  origin?: 'subagent';
  purpose?: string;
} {
  const turnMeta = parseCodexTurnMetadata(headers['x-codex-turn-metadata']);
  const sessionId =
    validCodexSessionId(headerText(headers.session_id)) ??
    validCodexSessionId(turnMeta?.thread_id) ??
    validCodexSessionId(turnMeta?.session_id);
  const parentSession =
    parseLoomParentSession(headers['x-codex-parent-thread-id']) ??
    parseLoomParentSession(turnMeta?.parent_thread_id);
  const subagentHeader = headerText(headers['x-openai-subagent']);
  const subagentKind =
    typeof turnMeta?.subagent_kind === 'string' ? turnMeta.subagent_kind.trim() : undefined;
  const hasCompaction =
    turnMeta?.compaction !== undefined &&
    turnMeta.compaction !== null &&
    turnMeta.compaction !== false;
  const purpose =
    (hasCompaction ? 'compaction' : undefined) ??
    parseLoomPurpose(subagentHeader) ??
    parseLoomPurpose(subagentKind);
  const origin = subagentHeader || subagentKind || parentSession ? 'subagent' : undefined;
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(parentSession ? { parentSession } : {}),
    ...(origin ? { origin } : {}),
    ...(purpose ? { purpose } : {}),
  };
}

export function createProxyHandler(deps: ProxyHandlerDeps) {
  const {
    storage,
    sync,
    queue,
    details,
    payloads,
    contextEdits,
    log,
    active,
    sessionRequests,
    readRequestBody,
    failed,
    warnError,
    getCleanupActivity,
    isShuttingDown,
  } = deps;

  const proxyLoopId = randomUUID();
  const upstreamHttpAgent = new HttpAgent({ keepAlive: true, maxSockets: 64 });
  const upstreamHttpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 64 });
  // Decodes still owed a completion write; shutdown drains these before closing the queue.
  const pendingFinishes = new Set<Promise<void>>();
  const activeResponses = new Set<() => void>();

  const forwardPassthrough = async (
    req: IncomingMessage,
    res: ServerResponse,
    upstream: URL,
    upstreamRequestUrl: URL,
    hopHeader: string | string[] | undefined,
  ): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const hasBody =
      method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
    let body: Buffer | undefined;
    if (hasBody) {
      const read = await readRequestBody(req, res, LIMIT, 'Request exceeds 32 MiB', true);
      if (!read) return;
      body = read;
    }
    const headers = headersWithoutHop(req.headers);
    for (const key of Object.keys(headers)) {
      if (
        key.startsWith('x-loom-') ||
        key.startsWith('x-context-loom-') ||
        key === 'x-hermes-request-id' ||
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
    headers['accept-encoding'] = 'identity';
    if (body !== undefined) headers['content-length'] = String(body.length);
    else delete headers['content-length'];

    await new Promise<void>((resolveDone) => {
      let settled = false;
      let incoming: IncomingMessage | undefined;
      let interrupt: (() => void) | undefined;
      const done = () => {
        if (settled) return;
        settled = true;
        if (interrupt) activeResponses.delete(interrupt);
        resolveDone();
      };
      let outgoing: ReturnType<typeof httpRequest>;
      try {
        outgoing = (upstreamRequestUrl.protocol === 'https:' ? httpsRequest : httpRequest)(
          upstreamRequestUrl,
          {
            method,
            headers,
            lookup: safeUpstreamLookup,
            agent:
              upstreamRequestUrl.protocol === 'https:' ? upstreamHttpsAgent : upstreamHttpAgent,
          },
          (upstreamRes) => {
            incoming = upstreamRes;
            const status = upstreamRes.statusCode ?? 502;
            if (status >= 300 && status < 400) {
              upstreamRes.destroy();
              if (!res.headersSent)
                json(res, 502, { error: `Upstream redirected with HTTP ${status}` });
              else res.destroy();
              done();
              return;
            }
            if (!upstreamRes.headers['content-type']?.trim())
              upstreamRes.headers['content-type'] = 'application/octet-stream';
            try {
              res.writeHead(status, {
                ...responseHeadersForProxy(upstreamRes.headers),
                'content-type': inertMedia(
                  String(upstreamRes.headers['content-type'] ?? 'application/octet-stream'),
                ),
              });
            } catch {
              upstreamRes.destroy();
              if (!res.headersSent) json(res, 502, { error: 'Invalid upstream response headers' });
              else res.destroy();
              done();
              return;
            }
            upstreamRes.on('end', done);
            upstreamRes.on('close', () => {
              if (!upstreamRes.complete && !res.writableEnded) res.destroy();
              done();
            });
            upstreamRes.on('error', () => {
              if (!res.writableEnded) res.destroy();
              done();
            });
            upstreamRes.pipe(res);
          },
        );
      } catch {
        if (!res.headersSent) json(res, 502, { error: 'Upstream connection failed or timed out' });
        else res.destroy();
        done();
        return;
      }
      outgoing.setTimeout(300_000, () => outgoing.destroy(new Error('Upstream idle timeout')));
      outgoing.on('error', () => {
        if (!res.headersSent) json(res, 502, { error: 'Upstream connection failed or timed out' });
        else res.destroy();
        done();
      });
      const disconnect = () => {
        incoming?.destroy();
        outgoing.destroy();
        done();
      };
      interrupt = disconnect;
      activeResponses.add(interrupt);
      res.on('close', () => {
        if (!res.writableFinished) disconnect();
      });
      res.on('error', () => {
        if (!res.writableFinished) disconnect();
      });
      if (body !== undefined) outgoing.end(body);
      else outgoing.end();
    });
  };

  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    host: string,
    path: string,
  ): Promise<void> => {
    let releaseRequest = () => {};
    let responseOwnsRequest = false;
    try {
      const route = parseProxyRoute(req.method, path, req.url);
      if (!route.ok) {
        json(res, route.status, { error: route.error });
        return;
      }
      const { upstream, upstreamRequestUrl, endpoint, routeClient, passthrough } = route;
      if (isBlockedUpstreamHost(upstream.hostname)) {
        json(res, 403, { error: 'Blocked upstream host' });
        return;
      }
      let reqPort = 80;
      try {
        const port = new URL(`http://${host}`).port;
        if (port) reqPort = Number(port);
      } catch {
        // Malformed Host header: keep the default port.
      }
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
      if (passthrough || !endpoint) {
        await forwardPassthrough(req, res, upstream, upstreamRequestUrl, hopHeader);
        return;
      }
      const client =
        parseLoomClient(req.headers['x-loom-client']) ??
        parseLoomClient(req.headers['x-context-loom-client']) ??
        routeClient;
      const codexHeaderAttr =
        client === 'codex' ? extractCodexHeaderAttribution(req.headers) : undefined;
      let sessionHeader =
        req.headers['x-loom-session'] ??
        req.headers['x-loom-session-id'] ??
        req.headers['x-context-loom-session'] ??
        req.headers['x-context-loom-session-id'] ??
        codexHeaderAttr?.sessionId;
      const isPiClient = !client || client === 'pi';
      const purpose = parseLoomPurpose(req.headers['x-loom-purpose']) ?? codexHeaderAttr?.purpose;
      const origin = parseDshOrigin(req.headers['x-loom-origin']) ?? codexHeaderAttr?.origin;
      const parentSession =
        parseLoomParentSession(req.headers['x-loom-parent-session']) ??
        codexHeaderAttr?.parentSession;
      const captureHeader = req.headers['x-loom-pi-capture'];
      const requestId = req.headers['x-loom-request-id'];
      const piRequestId =
        isPiClient && typeof sessionHeader === 'string' && validPiRequestId(requestId)
          ? requestId
          : undefined;
      const piCapture = piRequestId && isPiCapture(captureHeader) ? captureHeader : undefined;
      const trackSessionActivity = (sid: string) => {
        // A cleanup that is already running must give way to this request; the cleanup re-checks
        // activity before it removes anything and retains the data if the session is busy.
        const cleanupActivity = getCleanupActivity();
        if (cleanupActivity?.session === sid)
          Atomics.compareExchange(cleanupActivity.state, 0, 0, 1);
        if (!piCapture && isPiClient) sync.prioritizeSession(sid);
        sessionRequests.set(sid, (sessionRequests.get(sid) ?? 0) + 1);
        let released = false;
        releaseRequest = () => {
          if (released) return;
          released = true;
          const count = (sessionRequests.get(sid) ?? 1) - 1;
          if (count === 0) sessionRequests.delete(sid);
          else sessionRequests.set(sid, count);
        };
      };
      if (typeof sessionHeader === 'string') {
        trackSessionActivity(sessionHeader);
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
      const decompressed = await decompressRequestBody(
        body,
        req.headers['content-encoding'],
        LIMIT,
      );
      if (!decompressed.ok) {
        json(res, decompressed.status, { error: decompressed.error });
        return;
      }
      let payload: Record<string, unknown> | undefined;
      try {
        payload = object(JSON.parse(decompressed.buffer.toString('utf8')));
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
      if (typeof sessionHeader !== 'string' && client === 'codex') {
        const promptCacheKey = validCodexSessionId(payload.prompt_cache_key);
        if (promptCacheKey) {
          sessionHeader = promptCacheKey;
          trackSessionActivity(promptCacheKey);
        }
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
          warnError(`Audit branch attribution missing; forwarding request anyway (${id})`, error);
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
      let forwardedPayload: Record<string, unknown> | undefined = payload;
      let forwardedBody: Buffer | undefined = body;
      let forwardedBytes = requestBytes;
      let forwardedBodyRewritten = false;
      let appliedContextEdit: AppliedContextEditSummary | undefined;
      if (contextEdits && !sessionId.startsWith('unassigned-')) {
        const lookup = await contextEdits.lookupForProxy(sessionId);
        if (lookup.kind === 'skipped') {
          appliedContextEdit = {
            appliedRevision: 0,
            protocol: 'unsupported',
            changed: false,
            matchedOps: 0,
            unmatchedOps: 0,
            deletedCount: 0,
            modifiedCount: 0,
            placeholderCount: 0,
            strippedReasoningCount: 0,
            insertedCount: 0,
            earliestChangedIndex: null,
            presetIds: [],
            ...(lookup.skippedReason ? { skippedReason: lookup.skippedReason } : {}),
            ...(lookup.error ? { error: lookup.error } : {}),
          };
        }
        const cached = lookup.kind === 'ok' ? lookup.cached : undefined;
        if (
          cached?.state.enabled &&
          (cached.state.active.ops.length > 0 || cached.state.active.presetIds.length > 0)
        ) {
          try {
            const rewritten = rewriteRequestPayload(payload, cached.state.active, {
              appliedRevision: cached.state.activeRevision,
              settings: cached.settings,
              presets: cached.presets,
            });
            appliedContextEdit = rewritten.summary;
            if (rewritten.changed) {
              forwardedPayload = rewritten.payload;
              forwardedBody = Buffer.from(JSON.stringify(rewritten.payload), 'utf8');
              forwardedBytes = forwardedBody.length;
              forwardedBodyRewritten = true;
            }
          } catch (error) {
            warnError(
              `Context edit failed to apply; forwarded original request instead (${id})`,
              error,
            );
            appliedContextEdit = {
              appliedRevision: cached.state.activeRevision,
              protocol: 'unsupported',
              changed: false,
              matchedOps: 0,
              unmatchedOps: 0,
              deletedCount: 0,
              modifiedCount: 0,
              placeholderCount: 0,
              strippedReasoningCount: 0,
              insertedCount: 0,
              earliestChangedIndex: null,
              presetIds: [...cached.state.active.presetIds],
              error: error instanceof Error ? error.message : String(error),
            };
          }
        }
      }
      if (res.destroyed) return;
      const providerHeader = headerText(req.headers['x-loom-provider']);
      const cwdHeader = headerText(req.headers['x-loom-cwd']);
      const hermesRequestIdHeader =
        headerText(req.headers['x-loom-hermes-request-id']) ??
        headerText(req.headers['x-context-loom-request-id']) ??
        headerText(req.headers['x-hermes-request-id']);
      const summary = {
        upstream: record.upstream,
        sessionName: record.sessionName,
        ...(client ? { client } : {}),
        ...(purpose ? { purpose } : {}),
        ...(origin ? { origin } : {}),
        ...(parentSession ? { parentSession } : {}),
        ...(providerHeader ? { provider: providerHeader } : {}),
        ...(cwdHeader ? { cwd: cwdHeader } : {}),
        ...(hermesRequestIdHeader ? { hermesRequestId: hermesRequestIdHeader } : {}),
        model: payload.model,
        firstUser: firstUserText(context.messages),
        status: 0,
        complete: false,
        usage: null,
        piRequest: piRequestKey ?? null,
        ...(piRequestId ? { piRequestId } : {}),
        ...(piCapture ? { piCapture } : {}),
        ...(auditBranchMissing ? { auditBranchMissing: true } : {}),
        ...(appliedContextEdit ? { contextEdit: appliedContextEdit } : {}),
        ...(endpoint === '/messages'
          ? { requestProtocol: 'anthropic' }
          : endpoint === '/interactions' || endpoint === '/interactions:createPerUserQuota'
            ? { requestProtocol: 'google-interactions' }
            : {}),
      };
      const storedRequest = sanitizeRequestForStorage(payload);
      const storedForwardedRequest =
        forwardedPayload === payload ? storedRequest : sanitizeRequestForStorage(forwardedPayload);
      const requestTicket = queue.create({
        id,
        sessionId: record.sessionId,
        branchId: record.branchId,
        createdAt: record.createdAt,
        request: storedRequest,
        forwardedRequest: storedForwardedRequest,
        summary,
        question,
      });
      // Allow the parsed request object graph (up to ~120 MiB) to be GC'd while streaming.
      payload = undefined;
      forwardedPayload = undefined;
      body = undefined;
      active.add(id);
      let reported = false;
      const reportFailure = (
        stage: 'request' | 'response',
        result: Extract<WriteResult, { ok: false }>,
      ) => {
        if (reported) return;
        reported = true;
        const reason = writeFailureReason(result);
        failed(id, 'error' in result && result.error ? result.error : reason, piRequestId);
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
          key.startsWith('x-context-loom-') ||
          key === 'x-hermes-request-id' ||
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
      if (forwardedBodyRewritten) {
        delete headers['content-encoding'];
      }
      headers['content-length'] = String(forwardedBytes);
      headers['accept-encoding'] = 'identity';
      // Warm the dedicated decode worker while upstream runs so the first response (or a tight
      // shutdown interrupt) does not pay worker cold-boot latency.
      details.warmDecode();
      let finished = false;
      let incoming: IncomingMessage | undefined;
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
          isShuttingDown() && !details.isDecodeReady()
            ? Promise.resolve().then(() => decodeResponse(raw, streamingResponse))
            : details
                .decode(raw, streamingResponse)
                .catch(() => decodeResponse(raw, streamingResponse));
        const pending = decodedResponse
          .then((decoded) => persist(raw, decoded, error, disconnected))
          .catch((failure) => {
            active.delete(id);
            releaseRequest();
            warnError('Failed to persist proxy response', failure);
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
        outgoing = (upstreamRequestUrl.protocol === 'https:' ? httpsRequest : httpRequest)(
          upstreamRequestUrl,
          {
            method: 'POST',
            headers,
            lookup: safeUpstreamLookup,
            agent:
              upstreamRequestUrl.protocol === 'https:' ? upstreamHttpsAgent : upstreamHttpAgent,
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
      outgoing.end(forwardedBody);
      forwardedBody = undefined;
    } finally {
      if (!responseOwnsRequest) releaseRequest();
    }
  };

  return {
    handle,
    pendingFinishes,
    interruptResponses: () => {
      // Register the completion writes before the HTTP server closes the sockets.
      for (const interrupt of activeResponses) interrupt();
    },
    destroyAgents: () => {
      upstreamHttpAgent.destroy();
      upstreamHttpsAgent.destroy();
    },
  };
}
