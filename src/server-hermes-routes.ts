import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type AppliedContextEditSummary, rewriteRequestPayload } from './context-edit.ts';
import type { DiagnosticLog } from './diagnostic-log.ts';
import {
  parseDshOrigin,
  parseLoomParentSession,
  parseLoomPurpose,
  sanitizeRequestForStorage,
} from './dsh-wire.ts';
import {
  HERMES_AUTH_NONCE_HEADER,
  HERMES_AUTH_SIGNATURE_HEADER,
  isValidHermesNonce,
  sendSignedHermesJson,
  signHermesHandshake,
  verifyHermesRequest,
} from './hermes-auth.ts';
import { normalizeResponseMessages, object, requestContext } from './protocol.ts';
import type { ContextEditRuntimeCache } from './server-edit-routes.ts';
import {
  firstUserText,
  json,
  LIMIT,
  type RequestBodyReader,
  writeFailureReason,
} from './server-http.ts';
import type { WriteQueue, WriteResult } from './write-queue.ts';

export type HermesRoutesDeps = {
  queue: WriteQueue;
  contextEdits?: ContextEditRuntimeCache;
  hermesAuthToken: string;
  log: DiagnosticLog;
  failed: (id: string, error: unknown) => void;
  warnError: (message: string, error: unknown) => void;
  isShuttingDown: () => boolean;
};

const HANDSHAKE_BODY_LIMIT = 4096;

const ACTIVE_REQUEST_TTL_MS = 120_000;
const MAX_ACTIVE_SESSIONS = 256;

function safeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.trunc(value);
}

function trimString(value: unknown, maxLen = 512): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  return trimmed;
}

/**
 * Deterministic UUID v5-shaped identifier for idempotent Hermes ingest retries when the plugin
 * supplies `sessionId` + `apiRequestId`. Falls back to a fresh random UUID otherwise.
 */
export function hermesRecordId(sessionId: string, apiRequestId?: string): string {
  if (!apiRequestId) return randomUUID();
  const hex = createHash('sha256')
    .update(`hermes-ingest:v1:${sessionId}:${apiRequestId}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Convert Hermes usage objects (`CanonicalUsage` / provider SDK dicts) into Context Loom's
 * OpenAI-canonical usage shape where `prompt_tokens` includes cache reads and cache writes.
 */
export function normalizeHermesUsage(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  const promptDetails = object(data.prompt_tokens_details);
  const inputDetails = object(data.input_tokens_details);
  const completionDetails = object(data.completion_tokens_details);
  const outputDetails = object(data.output_tokens_details);

  const cacheRead =
    safeInt(data.cache_read_tokens) ??
    safeInt(data.cache_read_input_tokens) ??
    safeInt(promptDetails.cached_tokens) ??
    safeInt(inputDetails.cached_tokens) ??
    safeInt(data.cached_tokens);
  const cacheWrite =
    safeInt(data.cache_write_tokens) ??
    safeInt(data.cache_creation_input_tokens) ??
    safeInt(promptDetails.cache_write_tokens) ??
    safeInt(inputDetails.cache_write_tokens);
  const uncachedInput = safeInt(data.input_tokens);
  const rawPrompt = safeInt(data.prompt_tokens);
  const promptTokens =
    rawPrompt ??
    (uncachedInput !== undefined
      ? uncachedInput + (cacheRead ?? 0) + (cacheWrite ?? 0)
      : undefined);
  const completionTokens = safeInt(data.completion_tokens) ?? safeInt(data.output_tokens);
  const totalTokens =
    safeInt(data.total_tokens) ??
    (promptTokens !== undefined && completionTokens !== undefined
      ? promptTokens + completionTokens
      : undefined);
  const reasoningTokens =
    safeInt(data.reasoning_tokens) ??
    safeInt(completionDetails.reasoning_tokens) ??
    safeInt(outputDetails.reasoning_tokens);

  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    totalTokens === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined &&
    reasoningTokens === undefined
  ) {
    return null;
  }

  return {
    ...(promptTokens !== undefined ? { prompt_tokens: promptTokens } : {}),
    ...(completionTokens !== undefined ? { completion_tokens: completionTokens } : {}),
    ...(totalTokens !== undefined ? { total_tokens: totalTokens } : {}),
    ...(cacheRead !== undefined || cacheWrite !== undefined
      ? {
          prompt_tokens_details: {
            ...(cacheRead !== undefined ? { cached_tokens: cacheRead } : {}),
            ...(cacheWrite !== undefined ? { cache_write_tokens: cacheWrite } : {}),
          },
        }
      : {}),
    ...(cacheRead !== undefined ? { cached_tokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cache_write_tokens: cacheWrite } : {}),
    ...(reasoningTokens !== undefined
      ? { completion_tokens_details: { reasoning_tokens: reasoningTokens } }
      : {}),
  };
}

function normalizeHermesRequestProtocol(
  apiMode: string | undefined,
  request: Record<string, unknown>,
): 'anthropic' | 'responses' | 'google-interactions' | undefined {
  const normalized = apiMode?.trim().toLowerCase() ?? '';
  if (normalized === 'anthropic_messages' || normalized === 'anthropic') return 'anthropic';
  if (normalized === 'codex_responses' || normalized === 'responses') return 'responses';
  if (normalized === 'google_interactions') return 'google-interactions';
  if (Array.isArray(request.input) || typeof request.input === 'string') return 'responses';
  return undefined;
}

function normalizeHermesAssistantMessages(rawMessages: unknown): Record<string, unknown>[] {
  if (!Array.isArray(rawMessages)) return [];
  const normalized = normalizeResponseMessages(
    rawMessages
      .filter((entry): entry is Record<string, unknown> =>
        Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)),
      )
      .map((entry) => {
        const msg: Record<string, unknown> = { ...entry };
        if (typeof msg.role !== 'string' || !msg.role.trim()) msg.role = 'assistant';
        if (
          typeof msg.reasoning === 'string' &&
          msg.reasoning &&
          typeof msg.reasoning_content !== 'string'
        ) {
          msg.reasoning_content = msg.reasoning;
        }
        return msg;
      }),
  );
  return Array.isArray(normalized)
    ? normalized.filter((entry): entry is Record<string, unknown> =>
        Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)),
      )
    : [];
}

const HERMES_STRIPPED_REQUEST_KEYS = new Set([
  'extra_headers',
  'headers',
  'api_key',
  'authorization',
  'auth',
]);

function sanitizeHermesRequestForStorage(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const base = sanitizeRequestForStorage(payload);
  let stripped = false;
  for (const key of Object.keys(base)) {
    if (HERMES_STRIPPED_REQUEST_KEYS.has(key.toLowerCase())) {
      stripped = true;
      break;
    }
  }
  if (!stripped) return base;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(base)) {
    if (!HERMES_STRIPPED_REQUEST_KEYS.has(key.toLowerCase())) cleaned[key] = value;
  }
  return cleaned;
}

function isValidHermesRequestPayload(payload: Record<string, unknown>): boolean {
  return (
    Array.isArray(payload.messages) ||
    Array.isArray(payload.input) ||
    typeof payload.input === 'string'
  );
}

export function createHermesRoutes(deps: HermesRoutesDeps) {
  const { queue, contextEdits, hermesAuthToken, log, failed, warnError, isShuttingDown } = deps;
  const headerValue = (req: IncomingMessage, name: string): string | undefined => {
    const raw = req.headers[name];
    return typeof raw === 'string' ? raw.trim() : undefined;
  };
  // sessionId -> Map<requestKey, expiresAtMs>
  const activeRequests = new Map<string, Map<string, number>>();

  const pruneActive = (now = Date.now()) => {
    for (const [sessionId, entries] of activeRequests) {
      for (const [reqKey, expiresAt] of entries) {
        if (expiresAt <= now) entries.delete(reqKey);
      }
      if (entries.size === 0) activeRequests.delete(sessionId);
    }
  };

  const markActive = (sessionId: string, requestKey: string) => {
    const now = Date.now();
    pruneActive(now);
    let entries = activeRequests.get(sessionId);
    if (!entries) {
      entries = new Map();
      activeRequests.set(sessionId, entries);
      while (activeRequests.size > MAX_ACTIVE_SESSIONS) {
        const oldest = activeRequests.keys().next().value;
        if (oldest === undefined) break;
        activeRequests.delete(oldest);
      }
    }
    entries.set(requestKey, now + ACTIVE_REQUEST_TTL_MS);
  };

  const clearActive = (sessionId: string, requestKey?: string) => {
    const entries = activeRequests.get(sessionId);
    if (!entries) return;
    if (requestKey) {
      entries.delete(requestKey);
      if (entries.size === 0) activeRequests.delete(sessionId);
    } else {
      activeRequests.delete(sessionId);
    }
  };

  const isHermesSessionActive = (sessionId: string): boolean => {
    const entries = activeRequests.get(sessionId);
    if (!entries) return false;
    const now = Date.now();
    for (const [reqKey, expiresAt] of entries) {
      if (expiresAt <= now) entries.delete(reqKey);
    }
    if (entries.size === 0) {
      activeRequests.delete(sessionId);
      return false;
    }
    return true;
  };

  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    readRequestBody: RequestBodyReader,
  ): Promise<boolean> => {
    if (path === '/api/agents/hermes/handshake') {
      if (req.method !== 'POST') {
        json(res, 405, { error: 'Method not allowed' });
        return true;
      }
      if (isShuttingDown()) {
        json(res, 503, { error: 'Context Loom is stopping', retry: true });
        return true;
      }
      const rawBody = await readRequestBody(
        req,
        res,
        HANDSHAKE_BODY_LIMIT,
        'Handshake payload too large',
      );
      if (!rawBody) return true;
      let body: Record<string, unknown>;
      try {
        body = object(JSON.parse(rawBody.toString('utf8')));
      } catch {
        json(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      const clientNonce = trimString(body.clientNonce, 128);
      if (!isValidHermesNonce(clientNonce)) {
        json(res, 400, { error: 'Invalid or missing clientNonce' });
        return true;
      }
      const serverNonce = randomBytes(16).toString('hex');
      const proof = signHermesHandshake(hermesAuthToken, clientNonce, serverNonce);
      json(res, 200, {
        service: 'context-loom',
        protocolVersion: 1,
        capabilities: ['hermes-ingest-v1', 'hermes-auth-v1'],
        serverNonce,
        proof,
      });
      return true;
    }

    if (path === '/api/agents/hermes/rewrite' && req.method === 'POST') {
      if (isShuttingDown()) {
        json(res, 503, { error: 'Context Loom is stopping', retry: true });
        return true;
      }
      const rawBody = await readRequestBody(req, res, LIMIT, 'Request exceeds 32 MiB', true);
      if (!rawBody) return true;
      const nonce = headerValue(req, HERMES_AUTH_NONCE_HEADER);
      const signature = headerValue(req, HERMES_AUTH_SIGNATURE_HEADER);
      if (
        !nonce ||
        !verifyHermesRequest(hermesAuthToken, 'POST', path, nonce, rawBody, signature)
      ) {
        json(res, 401, { error: 'Hermes paired-service authentication required' });
        return true;
      }
      const replyAuth = { secret: hermesAuthToken, path, nonce };
      let body: Record<string, unknown>;
      try {
        body = object(JSON.parse(rawBody.toString('utf8')));
      } catch {
        sendSignedHermesJson(res, 400, { error: 'Invalid JSON body' }, replyAuth);
        return true;
      }
      const sessionId = trimString(body.sessionId, 512);
      const apiRequestId = trimString(body.apiRequestId, 256);
      const request =
        body.request && typeof body.request === 'object' && !Array.isArray(body.request)
          ? (body.request as Record<string, unknown>)
          : undefined;
      if (!sessionId || !request || !isValidHermesRequestPayload(request)) {
        sendSignedHermesJson(
          res,
          400,
          { error: 'Expected { sessionId, request } with messages or input' },
          replyAuth,
        );
        return true;
      }
      markActive(sessionId, apiRequestId ?? 'pending');
      if (!contextEdits) {
        sendSignedHermesJson(res, 200, { changed: false }, replyAuth);
        return true;
      }
      const lookup = await contextEdits.lookupForProxy(sessionId);
      if (lookup.kind === 'skipped') {
        const summary: AppliedContextEditSummary = {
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
        sendSignedHermesJson(res, 200, { changed: false, summary }, replyAuth);
        return true;
      }
      const cached = lookup.cached;
      if (
        !cached?.state.enabled ||
        (cached.state.active.ops.length === 0 && cached.state.active.presetIds.length === 0)
      ) {
        sendSignedHermesJson(res, 200, { changed: false }, replyAuth);
        return true;
      }
      try {
        const rewritten = rewriteRequestPayload(request, cached.state.active, {
          appliedRevision: cached.state.activeRevision,
          settings: cached.settings,
          presets: cached.presets,
        });
        sendSignedHermesJson(
          res,
          200,
          {
            changed: rewritten.changed,
            ...(rewritten.changed ? { request: rewritten.payload } : {}),
            summary: rewritten.summary,
          },
          replyAuth,
        );
      } catch (error) {
        warnError(
          `Hermes context edit failed to apply; keeping original request (${sessionId})`,
          error,
        );
        const summary: AppliedContextEditSummary = {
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
        sendSignedHermesJson(res, 200, { changed: false, summary }, replyAuth);
      }
      return true;
    }

    if (path === '/api/agents/hermes/ingest' && req.method === 'POST') {
      if (isShuttingDown()) {
        json(res, 503, { error: 'Context Loom is stopping', retry: true });
        return true;
      }
      const rawBody = await readRequestBody(req, res, LIMIT, 'Request exceeds 32 MiB', true);
      if (!rawBody) return true;
      const nonce = headerValue(req, HERMES_AUTH_NONCE_HEADER);
      const signature = headerValue(req, HERMES_AUTH_SIGNATURE_HEADER);
      if (
        !nonce ||
        !verifyHermesRequest(hermesAuthToken, 'POST', path, nonce, rawBody, signature)
      ) {
        json(res, 401, { error: 'Hermes paired-service authentication required' });
        return true;
      }
      const replyAuth = { secret: hermesAuthToken, path, nonce };
      let body: Record<string, unknown>;
      try {
        body = object(JSON.parse(rawBody.toString('utf8')));
      } catch {
        sendSignedHermesJson(res, 400, { error: 'Invalid JSON body' }, replyAuth);
        return true;
      }
      const sessionId = trimString(body.sessionId, 512);
      const request =
        body.request && typeof body.request === 'object' && !Array.isArray(body.request)
          ? (body.request as Record<string, unknown>)
          : undefined;
      if (!sessionId || !request || !isValidHermesRequestPayload(request)) {
        sendSignedHermesJson(
          res,
          400,
          { error: 'Expected { sessionId, request } with messages or input' },
          replyAuth,
        );
        return true;
      }
      const forwardedRequest =
        body.forwardedRequest &&
        typeof body.forwardedRequest === 'object' &&
        !Array.isArray(body.forwardedRequest) &&
        isValidHermesRequestPayload(body.forwardedRequest as Record<string, unknown>)
          ? (body.forwardedRequest as Record<string, unknown>)
          : request;

      const apiRequestId = trimString(body.apiRequestId, 256);
      const id = hermesRecordId(sessionId, apiRequestId);
      clearActive(sessionId, apiRequestId ?? 'pending');

      const rawCreatedAt = trimString(body.createdAt, 64);
      const createdAt =
        rawCreatedAt && Number.isFinite(Date.parse(rawCreatedAt))
          ? new Date(Date.parse(rawCreatedAt)).toISOString()
          : new Date().toISOString();

      const apiMode = trimString(body.apiMode, 64);
      const provider = trimString(body.provider, 128);
      const cwd = trimString(body.cwd, 1024);
      const sessionName = trimString(body.sessionName, 256);
      const purpose = parseLoomPurpose(body.purpose);
      const origin = parseDshOrigin(body.origin);
      const parentSession = parseLoomParentSession(body.parentSession);
      const requestProtocol = normalizeHermesRequestProtocol(apiMode, request);
      const context = requestContext(request);

      const responseInput = object(body.response);
      const normalizedMessages = normalizeHermesAssistantMessages(responseInput.messages);
      const normalizedUsage = normalizeHermesUsage(responseInput.usage);
      const responseModel =
        trimString(body.responseModel, 256) ??
        trimString(responseInput.model, 256) ??
        trimString(body.model, 256) ??
        trimString(request.model, 256) ??
        null;
      const responseId = trimString(responseInput.responseId, 256) ?? null;
      const upstreamError =
        trimString(responseInput.upstreamError, 4096) ?? trimString(body.error, 4096) ?? null;
      const rawStatus = trimString(body.status, 32);
      const status: 'complete' | 'error' | 'interrupted' =
        rawStatus === 'error' || rawStatus === 'interrupted'
          ? rawStatus
          : upstreamError
            ? 'error'
            : 'complete';
      const complete =
        typeof responseInput.complete === 'boolean'
          ? responseInput.complete && status === 'complete'
          : status === 'complete';
      const httpStatus = safeInt(body.httpStatus) ?? (status === 'error' ? 500 : 200);
      const appliedContextEdit =
        body.contextEdit && typeof body.contextEdit === 'object' && !Array.isArray(body.contextEdit)
          ? (body.contextEdit as AppliedContextEditSummary)
          : undefined;
      const upstreamLabel =
        trimString(body.upstream, 512) ?? (provider ? `hermes://${provider}` : 'hermes://sdk');

      const summary: Record<string, unknown> = {
        upstream: upstreamLabel,
        ...(sessionName ? { sessionName } : {}),
        client: 'hermes',
        source: 'hermes-sdk',
        ...(purpose ? { purpose } : {}),
        ...(origin ? { origin } : {}),
        ...(parentSession ? { parentSession } : {}),
        ...(provider ? { provider } : {}),
        ...(cwd ? { cwd } : {}),
        ...(apiRequestId ? { hermesRequestId: apiRequestId } : {}),
        model: trimString(body.model, 256) ?? trimString(request.model, 256) ?? responseModel,
        firstUser: firstUserText(context.messages),
        status: httpStatus,
        complete,
        usage: normalizedUsage,
        ...(responseModel ? { responseModel } : {}),
        ...(responseId ? { responseId } : {}),
        ...(appliedContextEdit ? { contextEdit: appliedContextEdit } : {}),
        ...(requestProtocol ? { requestProtocol } : {}),
      };

      const storedResponse = {
        raw: '',
        messages: normalizedMessages,
        model: responseModel,
        responseId,
        usage: normalizedUsage,
        complete,
        parseError: false,
        upstreamError,
      };

      const storedRequest = sanitizeHermesRequestForStorage(request);
      const storedForwardedRequest =
        forwardedRequest === request
          ? storedRequest
          : sanitizeHermesRequestForStorage(forwardedRequest);

      const requestTicket = queue.create({
        id,
        sessionId,
        branchId: null,
        createdAt,
        request: storedRequest,
        forwardedRequest: storedForwardedRequest,
        summary,
        question: null,
      });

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
          ...('error' in result ? { error: result.error } : {}),
        });
      };

      void requestTicket.done.then((result) => {
        if (!result.ok) reportFailure('request', result);
      });

      if (requestTicket.accepted) {
        const completionTicket = requestTicket.complete({
          status,
          response: storedResponse,
          rawResponse: '',
          error: upstreamError,
          summary: {
            status: httpStatus,
            complete,
            usage: normalizedUsage,
            ...(responseModel ? { responseModel } : {}),
            ...(responseId ? { responseId } : {}),
          },
        });
        void Promise.all([requestTicket.done, completionTicket.done]).then(([, result]) => {
          if (!result.ok && result.reason !== 'dependency') reportFailure('response', result);
        });
      }

      sendSignedHermesJson(
        res,
        202,
        {
          ok: true,
          id,
          accepted: requestTicket.accepted,
        },
        replyAuth,
      );
      return true;
    }

    return false;
  };

  return {
    handle,
    isHermesSessionActive,
  };
}
