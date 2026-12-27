import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { type AppliedContextEditSummary, rewriteRequestPayload } from './context-edit.ts';
import type { DiagnosticLog } from './diagnostic-log.ts';
import {
  parseDshOrigin,
  parseLoomParentSession,
  parseLoomPurpose,
  sanitizeRequestForStorage,
} from './dsh-wire.ts';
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

export type OpenClawRoutesDeps = {
  queue: WriteQueue;
  contextEdits?: ContextEditRuntimeCache;
  log: DiagnosticLog;
  failed: (id: string, error: unknown) => void;
  warnError: (message: string, error: unknown) => void;
  isShuttingDown: () => boolean;
};

const ACTIVE_REQUEST_TTL_MS = 120_000;
const MAX_ACTIVE_SESSIONS = 256;

/**
 * Top-level fields that OpenClaw's `before_model_request` contract forbids modifying
 * on embedded provider payloads.
 */
export const OPENCLAW_IMMUTABLE_PAYLOAD_KEYS = [
  'tools',
  'tool_choice',
  'toolConfig',
  'functions',
  'function_call',
  'model',
  'access_programs',
  'toolChoice',
] as const;

const OPENCLAW_STRIPPED_REQUEST_KEYS = new Set([
  'extra_headers',
  'headers',
  'api_key',
  'apikey',
  'authorization',
  'auth',
]);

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
 * Deterministic UUID v5-shaped identifier for idempotent OpenClaw ingest retries when the plugin
 * supplies `sessionId` + `requestId`. Falls back to a fresh random UUID otherwise.
 */
export function openclawRecordId(sessionId: string, requestId?: string): string {
  if (!requestId) return randomUUID();
  const hex = createHash('sha256')
    .update(`openclaw-ingest:v1:${sessionId}:${requestId}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Verify that a rewritten payload did not alter any field forbidden by OpenClaw's
 * `before_model_request` embedded payload policy (including nested `generation_config.tool_choice`).
 */
export function hasImmutableOpenClawFieldDrift(
  original: Record<string, unknown>,
  candidate: Record<string, unknown>,
): boolean {
  for (const key of OPENCLAW_IMMUTABLE_PAYLOAD_KEYS) {
    const origHas = Object.hasOwn(original, key);
    const candHas = Object.hasOwn(candidate, key);
    if (origHas !== candHas) return true;
    if (origHas && !isDeepStrictEqual(original[key], candidate[key])) return true;
  }
  const origGen = object(original.generation_config);
  const candGen = object(candidate.generation_config);
  const origChoiceHas = Object.hasOwn(origGen, 'tool_choice');
  const candChoiceHas = Object.hasOwn(candGen, 'tool_choice');
  if (origChoiceHas !== candChoiceHas) return true;
  if (origChoiceHas && !isDeepStrictEqual(origGen.tool_choice, candGen.tool_choice)) return true;
  return false;
}

/**
 * Convert OpenClaw `PluginHookUsage` (`{ input, output, cacheRead, cacheWrite, total }`) or
 * provider usage dicts into Context Loom's OpenAI-canonical usage shape where `prompt_tokens`
 * includes cache reads and cache writes.
 */
export function normalizeOpenClawUsage(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  const promptDetails = object(data.prompt_tokens_details);
  const inputDetails = object(data.input_tokens_details);
  const completionDetails = object(data.completion_tokens_details);
  const outputDetails = object(data.output_tokens_details);

  const cacheRead =
    safeInt(data.cacheRead) ??
    safeInt(data.cache_read_tokens) ??
    safeInt(data.cache_read_input_tokens) ??
    safeInt(promptDetails.cached_tokens) ??
    safeInt(inputDetails.cached_tokens) ??
    safeInt(data.cached_tokens);
  const cacheWrite =
    safeInt(data.cacheWrite) ??
    safeInt(data.cache_write_tokens) ??
    safeInt(data.cache_creation_input_tokens) ??
    safeInt(promptDetails.cache_write_tokens) ??
    safeInt(inputDetails.cache_write_tokens);
  const uncachedInput = safeInt(data.input) ?? safeInt(data.input_tokens);
  const rawPrompt = safeInt(data.prompt_tokens);
  const promptTokens =
    rawPrompt ??
    (uncachedInput !== undefined
      ? uncachedInput + (cacheRead ?? 0) + (cacheWrite ?? 0)
      : undefined);
  const completionTokens =
    safeInt(data.output) ?? safeInt(data.completion_tokens) ?? safeInt(data.output_tokens);
  const totalTokens =
    safeInt(data.total) ??
    safeInt(data.total_tokens) ??
    (promptTokens !== undefined && completionTokens !== undefined
      ? promptTokens + completionTokens
      : undefined);
  const reasoningTokens =
    safeInt(data.reasoning) ??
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

function normalizeOpenClawProtocol(
  api: string | undefined,
  request: Record<string, unknown>,
): 'anthropic' | 'responses' | 'google-interactions' | undefined {
  const normalized = api?.trim().toLowerCase() ?? '';
  if (normalized.includes('anthropic')) return 'anthropic';
  if (normalized.includes('responses')) return 'responses';
  if (normalized.includes('google-interactions') || normalized.includes('google_interactions')) {
    return 'google-interactions';
  }
  if (Array.isArray(request.input) || typeof request.input === 'string') return 'responses';
  return undefined;
}

/**
 * Convert an OpenClaw `lastAssistant` AgentMessage (pi/agent-core block format) into
 * Context Loom's canonical OpenAI-style assistant message.
 */
export function normalizeOpenClawAgentMessage(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const msg = raw as Record<string, unknown>;
  const role = typeof msg.role === 'string' && msg.role.trim() ? msg.role.trim() : 'assistant';

  if (typeof msg.content === 'string') {
    const out: Record<string, unknown> = { ...msg, role };
    if (
      typeof out.reasoning === 'string' &&
      out.reasoning &&
      typeof out.reasoning_content !== 'string'
    ) {
      out.reasoning_content = out.reasoning;
    }
    return out;
  }

  if (!Array.isArray(msg.content)) {
    return { ...msg, role };
  }

  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const toolCalls: Record<string, unknown>[] = [];
  const passthroughBlocks: unknown[] = [];

  for (const item of msg.content) {
    if (typeof item === 'string') {
      if (item) textParts.push(item);
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const block = item as Record<string, unknown>;
    const type = typeof block.type === 'string' ? block.type : '';
    if (type === 'text' || type === 'output_text') {
      if (typeof block.text === 'string' && block.text) textParts.push(block.text);
    } else if (type === 'thinking') {
      const thought =
        typeof block.thinking === 'string'
          ? block.thinking
          : typeof block.text === 'string'
            ? block.text
            : '';
      if (thought) thinkingParts.push(thought);
    } else if (type === 'toolCall' || type === 'tool_use') {
      const name = typeof block.name === 'string' ? block.name : '';
      const callId = typeof block.id === 'string' ? block.id : randomUUID();
      const rawArgs = block.arguments ?? block.input ?? {};
      const serializedArgs = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {});
      toolCalls.push({
        id: callId,
        type: 'function',
        function: { name, arguments: serializedArgs },
      });
    } else {
      passthroughBlocks.push(block);
    }
  }

  const out: Record<string, unknown> = {
    role,
    content:
      passthroughBlocks.length > 0
        ? [
            ...(textParts.length > 0 ? [{ type: 'text', text: textParts.join('\n') }] : []),
            ...passthroughBlocks,
          ]
        : textParts.join('\n'),
  };
  if (thinkingParts.length > 0) {
    out.reasoning_content = thinkingParts.join('\n\n');
  } else if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
    out.reasoning_content = msg.reasoning_content;
  } else if (typeof msg.reasoning === 'string' && msg.reasoning) {
    out.reasoning_content = msg.reasoning;
  }
  if (toolCalls.length > 0) {
    out.tool_calls = toolCalls;
  } else if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    out.tool_calls = msg.tool_calls;
  }
  return out;
}

export function normalizeOpenClawAssistantMessages(
  responseInput: Record<string, unknown>,
): Record<string, unknown>[] {
  if (Array.isArray(responseInput.messages) && responseInput.messages.length > 0) {
    const mapped = responseInput.messages
      .map((entry) => normalizeOpenClawAgentMessage(entry))
      .filter((entry): entry is Record<string, unknown> => entry !== null);
    const normalized = normalizeResponseMessages(mapped);
    return Array.isArray(normalized)
      ? normalized.filter((entry): entry is Record<string, unknown> =>
          Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)),
        )
      : mapped;
  }
  if (responseInput.lastAssistant) {
    const converted = normalizeOpenClawAgentMessage(responseInput.lastAssistant);
    if (converted) {
      const normalized = normalizeResponseMessages([converted]);
      return Array.isArray(normalized)
        ? normalized.filter((entry): entry is Record<string, unknown> =>
            Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)),
          )
        : [converted];
    }
  }
  if (Array.isArray(responseInput.assistantTexts)) {
    const texts = responseInput.assistantTexts.filter(
      (part): part is string => typeof part === 'string' && part.length > 0,
    );
    if (texts.length > 0) {
      return [{ role: 'assistant', content: texts.join('\n\n') }];
    }
  }
  return [];
}

function sanitizeOpenClawRequestForStorage(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const base = sanitizeRequestForStorage(payload);
  let stripped = false;
  for (const key of Object.keys(base)) {
    if (OPENCLAW_STRIPPED_REQUEST_KEYS.has(key.toLowerCase())) {
      stripped = true;
      break;
    }
  }
  if (!stripped) return base;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(base)) {
    if (!OPENCLAW_STRIPPED_REQUEST_KEYS.has(key.toLowerCase())) cleaned[key] = value;
  }
  return cleaned;
}

function isValidOpenClawRequestPayload(payload: Record<string, unknown>): boolean {
  return (
    Array.isArray(payload.messages) ||
    Array.isArray(payload.input) ||
    typeof payload.input === 'string'
  );
}

export function createOpenClawRoutes(deps: OpenClawRoutesDeps) {
  const { queue, contextEdits, log, failed, warnError, isShuttingDown } = deps;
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

  const isOpenClawSessionActive = (sessionId: string): boolean => {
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
    if (path === '/api/agents/openclaw/rewrite' && req.method === 'POST') {
      if (isShuttingDown()) {
        json(res, 503, { error: 'Context Loom is stopping', retry: true });
        return true;
      }
      const rawBody = await readRequestBody(req, res, LIMIT, 'Request exceeds 32 MiB', true);
      if (!rawBody) return true;
      let body: Record<string, unknown>;
      try {
        body = object(JSON.parse(rawBody.toString('utf8')));
      } catch {
        json(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      const sessionId = trimString(body.sessionId, 512);
      const requestId = trimString(body.requestId, 256) ?? trimString(body.runId, 256);
      const request =
        body.request && typeof body.request === 'object' && !Array.isArray(body.request)
          ? (body.request as Record<string, unknown>)
          : undefined;
      if (!sessionId || !request || !isValidOpenClawRequestPayload(request)) {
        json(res, 400, {
          error: 'Expected { sessionId, request } with messages or input',
        });
        return true;
      }
      markActive(sessionId, requestId ?? 'pending');
      if (!contextEdits) {
        json(res, 200, { changed: false });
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
        json(res, 200, { changed: false, summary });
        return true;
      }
      const cached = lookup.cached;
      if (
        !cached?.state.enabled ||
        (cached.state.active.ops.length === 0 && cached.state.active.presetIds.length === 0)
      ) {
        json(res, 200, { changed: false });
        return true;
      }
      try {
        const rewritten = rewriteRequestPayload(request, cached.state.active, {
          appliedRevision: cached.state.activeRevision,
          settings: cached.settings,
          presets: cached.presets,
        });
        if (rewritten.changed && hasImmutableOpenClawFieldDrift(request, rewritten.payload)) {
          warnError(
            `OpenClaw context edit attempted to alter an immutable request field; keeping original request (${sessionId})`,
            new Error('Immutable OpenClaw before_model_request field drift detected'),
          );
          json(res, 200, {
            changed: false,
            summary: {
              ...rewritten.summary,
              changed: false,
              error: 'Blocked rewrite that would alter OpenClaw immutable request fields',
            },
          });
          return true;
        }
        json(res, 200, {
          changed: rewritten.changed,
          ...(rewritten.changed ? { request: rewritten.payload } : {}),
          summary: rewritten.summary,
        });
      } catch (error) {
        warnError(
          `OpenClaw context edit failed to apply; keeping original request (${sessionId})`,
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
        json(res, 200, { changed: false, summary });
      }
      return true;
    }

    if (path === '/api/agents/openclaw/ingest' && req.method === 'POST') {
      if (isShuttingDown()) {
        json(res, 503, { error: 'Context Loom is stopping', retry: true });
        return true;
      }
      const rawBody = await readRequestBody(req, res, LIMIT, 'Request exceeds 32 MiB', true);
      if (!rawBody) return true;
      let body: Record<string, unknown>;
      try {
        body = object(JSON.parse(rawBody.toString('utf8')));
      } catch {
        json(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      const sessionId = trimString(body.sessionId, 512);
      const request =
        body.request && typeof body.request === 'object' && !Array.isArray(body.request)
          ? (body.request as Record<string, unknown>)
          : undefined;
      if (!sessionId || !request || !isValidOpenClawRequestPayload(request)) {
        json(res, 400, {
          error: 'Expected { sessionId, request } with messages or input',
        });
        return true;
      }
      const forwardedRequest =
        body.forwardedRequest &&
        typeof body.forwardedRequest === 'object' &&
        !Array.isArray(body.forwardedRequest) &&
        isValidOpenClawRequestPayload(body.forwardedRequest as Record<string, unknown>)
          ? (body.forwardedRequest as Record<string, unknown>)
          : request;

      const requestId = trimString(body.requestId, 256);
      const runId = trimString(body.runId, 256);
      const callId = trimString(body.callId, 256);
      const id = openclawRecordId(sessionId, requestId ?? callId ?? runId);
      clearActive(sessionId, requestId ?? runId ?? 'pending');

      const rawCreatedAt = trimString(body.createdAt, 64);
      const createdAt =
        rawCreatedAt && Number.isFinite(Date.parse(rawCreatedAt))
          ? new Date(Date.parse(rawCreatedAt)).toISOString()
          : new Date().toISOString();

      const api = trimString(body.api, 128);
      const provider = trimString(body.provider, 128);
      const cwd = trimString(body.cwd, 1024);
      const sessionKey = trimString(body.sessionKey, 512);
      const agentId = trimString(body.agentId, 128);
      const sessionName = trimString(body.sessionName, 256);
      const purpose = parseLoomPurpose(body.purpose);
      const origin = parseDshOrigin(body.origin);
      const parentSession = parseLoomParentSession(body.parentSession);
      const requestProtocol = normalizeOpenClawProtocol(api, request);
      const context = requestContext(request);

      const responseInput = object(body.response);
      const normalizedMessages = normalizeOpenClawAssistantMessages(responseInput);
      const normalizedUsage = normalizeOpenClawUsage(responseInput.usage ?? body.usage);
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
      const durationMs = safeInt(body.durationMs);
      const timeToFirstByteMs = safeInt(body.timeToFirstByteMs);
      const appliedContextEdit =
        body.contextEdit && typeof body.contextEdit === 'object' && !Array.isArray(body.contextEdit)
          ? (body.contextEdit as AppliedContextEditSummary)
          : undefined;
      const upstreamLabel =
        trimString(body.upstream, 512) ??
        (provider ? `openclaw://${provider}` : 'openclaw://plugin');

      const summary: Record<string, unknown> = {
        upstream: upstreamLabel,
        ...(sessionName ? { sessionName } : {}),
        client: 'openclaw',
        source: 'openclaw-plugin',
        ...(purpose ? { purpose } : {}),
        ...(origin ? { origin } : {}),
        ...(parentSession ? { parentSession } : {}),
        ...(provider ? { provider } : {}),
        ...(cwd ? { cwd } : {}),
        ...(agentId ? { openclawAgentId: agentId } : {}),
        ...(sessionKey ? { openclawSessionKey: sessionKey } : {}),
        ...(requestId ? { openclawRequestId: requestId } : {}),
        ...(runId ? { openclawRunId: runId } : {}),
        ...(callId ? { openclawCallId: callId } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(timeToFirstByteMs !== undefined ? { timeToFirstByteMs } : {}),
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

      const storedRequest = sanitizeOpenClawRequestForStorage(request);
      const storedForwardedRequest =
        forwardedRequest === request
          ? storedRequest
          : sanitizeOpenClawRequestForStorage(forwardedRequest);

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

      json(res, 202, {
        ok: true,
        id,
        accepted: requestTicket.accepted,
      });
      return true;
    }

    return false;
  };

  return {
    handle,
    isOpenClawSessionActive,
  };
}
