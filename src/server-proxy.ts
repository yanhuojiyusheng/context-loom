import { randomUUID } from 'node:crypto';
import {
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { StringDecoder } from 'node:string_decoder';
import type { AsyncStorage } from './async-storage.ts';
import { auditFingerprint, auditInfo, auditSessionId } from './audit-turns.ts';
import { type AppliedContextEditSummary, rewriteRequestPayload } from './context-edit.ts';
import type { DetailService } from './detail-service.ts';
import type { DiagnosticLog } from './diagnostic-log.ts';
import {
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
  failed: (id: string, error: unknown) => void;
  warnError: (message: string, error: unknown) => void;
  getCleanupActivity: () => CleanupActivity | undefined;
  isShuttingDown: () => boolean;
};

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

  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    host: string,
    path: string,
  ): Promise<void> => {
    let releaseRequest = () => {};
    let responseOwnsRequest = false;
    try {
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
      const sessionHeader = req.headers['x-loom-session'];
      const client = parseLoomClient(req.headers['x-loom-client']);
      const purpose = parseLoomPurpose(req.headers['x-loom-purpose']);
      const origin = parseDshOrigin(req.headers['x-loom-origin']);
      const parentSession = parseLoomParentSession(req.headers['x-loom-parent-session']);
      const captureHeader = req.headers['x-loom-pi-capture'];
      const requestId = req.headers['x-loom-request-id'];
      const piRequestId =
        client !== 'dsh' && typeof sessionHeader === 'string' && validPiRequestId(requestId)
          ? requestId
          : undefined;
      const piCapture = piRequestId && isPiCapture(captureHeader) ? captureHeader : undefined;
      if (typeof sessionHeader === 'string') {
        // A cleanup that is already running must give way to this request; the cleanup re-checks
        // activity before it removes anything and retains the data if the session is busy.
        const cleanupActivity = getCleanupActivity();
        if (cleanupActivity?.session === sessionHeader)
          Atomics.compareExchange(cleanupActivity.state, 0, 0, 1);
        if (!piCapture && client !== 'dsh') sync.prioritizeSession(sessionHeader);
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
      let appliedContextEdit: AppliedContextEditSummary | undefined;
      if (contextEdits && !sessionId.startsWith('unassigned-')) {
        const cached = await contextEdits.getForProxy(sessionId);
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
      const summary = {
        upstream: record.upstream,
        sessionName: record.sessionName,
        ...(client ? { client } : {}),
        ...(purpose ? { purpose } : {}),
        ...(origin ? { origin } : {}),
        ...(parentSession ? { parentSession } : {}),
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
