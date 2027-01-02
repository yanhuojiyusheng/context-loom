import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  configuredDataDir,
  ensureService,
  findService,
  projectRoot,
  type ServiceInfo,
  type ServiceOptions,
  serviceOptions,
} from '../../src/service.ts';
import {
  normalizeLoopbackBaseUrl,
  OPENCLAW_PLUGIN_CONFIG_JSON_SCHEMA,
  type OpenClawLoomConfig,
  parseOpenClawLoomConfig,
} from './config.ts';
import type {
  OpenClawBeforeModelRequestEvent,
  OpenClawBeforeModelRequestResult,
  OpenClawCommandContext,
  OpenClawCommandResult,
  OpenClawHookContext,
  OpenClawLlmInputEvent,
  OpenClawLlmOutputEvent,
  OpenClawModelCallEndedEvent,
  OpenClawModelCallStartedEvent,
  OpenClawPluginApi,
  OpenClawPluginEntry,
  OpenClawSubagentEndedEvent,
  OpenClawSubagentSpawnedEvent,
} from './types.ts';

export {
  normalizeLoopbackBaseUrl,
  OPENCLAW_PLUGIN_CONFIG_JSON_SCHEMA,
  type OpenClawLoomConfig,
  parseOpenClawLoomConfig,
} from './config.ts';
export const OPENCLAW_PLUGIN_ID = 'context-loom';

type ResolvedServiceConfig = ServiceOptions & { cliPath: string };

export interface OpenClawPluginDeps {
  ensure?: (options: ResolvedServiceConfig) => Promise<unknown>;
  find?: (baseUrl: string, timeoutMs?: number) => Promise<ServiceInfo | null>;
  fetch?: typeof globalThis.fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

interface PendingCapture {
  requestId: string;
  sessionId: string;
  sessionKey?: string;
  agentId?: string;
  runId?: string;
  callId?: string;
  provider?: string;
  model?: string;
  api?: string;
  transport?: string;
  runtime?: string;
  requestKind?: string;
  cwd?: string;
  createdAt: string;
  createdAtMs: number;
  originalRequest: Record<string, unknown>;
  forwardedRequest: Record<string, unknown>;
  contextEdit?: Record<string, unknown>;
  durationMs?: number;
  timeToFirstByteMs?: number;
  callCompleted?: boolean;
  fromBeforeModelRequest: boolean;
}

const MAX_PENDING_CAPTURES = 256;
const PENDING_TTL_MS = 10 * 60_000;
const MAX_SUBAGENT_PARENTS = 512;
const BACKOFF_MS = 5_000;

const IMMUTABLE_PAYLOAD_KEYS = [
  'tools',
  'tool_choice',
  'toolConfig',
  'functions',
  'function_call',
  'model',
  'access_programs',
  'toolChoice',
] as const;

const STRIPPED_PAYLOAD_KEYS = new Set([
  'headers',
  'extra_headers',
  'api_key',
  'apikey',
  'authorization',
  'auth',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanString(value: unknown, maxLen = 512): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  return trimmed;
}

function isIncognitoSession(event?: { incognito?: unknown }, ctx?: OpenClawHookContext): boolean {
  if (event?.incognito === true || ctx?.incognito === true) return true;
  const sessionKey = ctx?.sessionKey?.toLowerCase() ?? '';
  if (sessionKey.includes(':incognito:') || sessionKey.endsWith(':incognito')) return true;
  return false;
}

function sanitizePayloadCopy(payload: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (!STRIPPED_PAYLOAD_KEYS.has(key.toLowerCase())) {
      copy[key] = value;
    }
  }
  return copy;
}

function hasImmutableFieldDrift(
  original: Record<string, unknown>,
  candidate: Record<string, unknown>,
): boolean {
  for (const key of IMMUTABLE_PAYLOAD_KEYS) {
    const origHas = Object.hasOwn(original, key);
    const candHas = Object.hasOwn(candidate, key);
    if (origHas !== candHas) return true;
    if (origHas && !isDeepStrictEqual(original[key], candidate[key])) return true;
  }
  const origGen = isPlainObject(original.generation_config)
    ? original.generation_config
    : undefined;
  const candGen = isPlainObject(candidate.generation_config)
    ? candidate.generation_config
    : undefined;
  const origChoiceHas = origGen ? Object.hasOwn(origGen, 'tool_choice') : false;
  const candChoiceHas = candGen ? Object.hasOwn(candGen, 'tool_choice') : false;
  if (origChoiceHas !== candChoiceHas) return true;
  if (origChoiceHas && !isDeepStrictEqual(origGen?.tool_choice, candGen?.tool_choice)) return true;
  return false;
}

function isSupportedPayloadShape(payload: Record<string, unknown>): boolean {
  return (
    Array.isArray(payload.messages) ||
    Array.isArray(payload.input) ||
    typeof payload.input === 'string'
  );
}

function synthesizeRequestFromLlmInput(event: OpenClawLlmInputEvent): Record<string, unknown> {
  const messages: Record<string, unknown>[] = [];
  if (typeof event.systemPrompt === 'string' && event.systemPrompt.trim()) {
    messages.push({ role: 'system', content: event.systemPrompt });
  }
  if (Array.isArray(event.historyMessages)) {
    for (const entry of event.historyMessages) {
      if (isPlainObject(entry)) {
        messages.push(entry);
      }
    }
  }
  if (typeof event.prompt === 'string' && event.prompt.length > 0) {
    const last = messages[messages.length - 1];
    const alreadyPresent =
      last?.role === 'user' && typeof last.content === 'string' && last.content === event.prompt;
    if (!alreadyPresent) {
      messages.push({ role: 'user', content: event.prompt });
    }
  }
  return {
    model: event.model,
    messages,
    ...(Array.isArray(event.tools) && event.tools.length > 0 ? { tools: event.tools } : {}),
  };
}

const DEFAULT_LOOM_BASE_URL = 'http://127.0.0.1:18900';

function resolveServiceConfig(
  config: OpenClawLoomConfig,
  logger?: OpenClawPluginApi['logger'],
): ResolvedServiceConfig {
  let defaultBaseUrl = DEFAULT_LOOM_BASE_URL;
  let defaultDataDir = configuredDataDir();
  let defaultCliPath = join(projectRoot, 'bin', 'loom.js');
  try {
    const defaults = serviceOptions();
    defaultBaseUrl = defaults.baseUrl;
    defaultDataDir = defaults.dataDir;
    defaultCliPath = defaults.cliPath;
  } catch (error) {
    logger?.warn?.(
      `[context-loom] Invalid LOOM_URL/LOOM_PORT in environment; falling back to ${DEFAULT_LOOM_BASE_URL}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const rawBaseUrl = config.baseUrl ?? defaultBaseUrl;
  const loopbackBaseUrl = normalizeLoopbackBaseUrl(rawBaseUrl) ?? DEFAULT_LOOM_BASE_URL;
  return {
    baseUrl: loopbackBaseUrl,
    dataDir: config.dataDir ? resolve(config.dataDir) : defaultDataDir,
    cliPath: defaultCliPath,
  };
}

export function createOpenClawPlugin(deps: OpenClawPluginDeps = {}): OpenClawPluginEntry {
  const ensureFn = deps.ensure ?? ((options: ResolvedServiceConfig) => ensureService(options));
  const findFn =
    deps.find ?? ((baseUrl: string, timeoutMs = 1_500) => findService(baseUrl, timeoutMs));
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const env = deps.env ?? process.env;
  const nowFn = deps.now ?? (() => Date.now());

  return {
    id: OPENCLAW_PLUGIN_ID,
    name: 'Context Loom',
    description:
      'Local context inspector and non-destructive context editor for OpenClaw — captures model requests and responses to localhost Context Loom without modifying transcripts.',
    configSchema: {
      jsonSchema: OPENCLAW_PLUGIN_CONFIG_JSON_SCHEMA,
    },
    register(api: OpenClawPluginApi) {
      const { config: pluginConfig, warnings } = parseOpenClawLoomConfig(api.pluginConfig, env);
      for (const warning of warnings) {
        api.logger?.warn?.(`[context-loom] ${warning}`);
      }

      const serviceConfig = resolveServiceConfig(pluginConfig, api.logger);
      const baseUrl = serviceConfig.baseUrl;

      let stopped = false;
      let recovering = false;
      let backoffUntil = 0;
      let sequence = 0;

      const pendingCaptures: PendingCapture[] = [];
      const subagentParents = new Map<string, string>();
      const inflightIngests = new Set<Promise<void>>();

      const prunePending = () => {
        const cutoff = nowFn() - PENDING_TTL_MS;
        while (pendingCaptures.length > 0) {
          const first = pendingCaptures[0];
          if (first && first.createdAtMs < cutoff) {
            pendingCaptures.shift();
          } else {
            break;
          }
        }
        while (pendingCaptures.length > MAX_PENDING_CAPTURES) {
          pendingCaptures.shift();
        }
      };

      const rememberSubagentParent = (childKey: string | undefined, parent: string | undefined) => {
        const key = cleanString(childKey, 512);
        const parentVal = cleanString(parent, 256);
        if (!key || !parentVal) return;
        subagentParents.delete(key);
        subagentParents.set(key, parentVal);
        while (subagentParents.size > MAX_SUBAGENT_PARENTS) {
          const oldest = subagentParents.keys().next().value;
          if (oldest === undefined) break;
          subagentParents.delete(oldest);
        }
      };

      const lookupParentSession = (
        sessionId: string | undefined,
        sessionKey: string | undefined,
      ): string | undefined => {
        if (sessionId && subagentParents.has(sessionId)) return subagentParents.get(sessionId);
        if (sessionKey && subagentParents.has(sessionKey)) return subagentParents.get(sessionKey);
        return undefined;
      };

      const recoverService = () => {
        if (stopped || !pluginConfig.enabled || !pluginConfig.autoStart) return;
        if (recovering || nowFn() < backoffUntil) return;
        recovering = true;
        void Promise.resolve()
          .then(() => ensureFn(serviceConfig))
          .catch(() => {
            backoffUntil = nowFn() + BACKOFF_MS;
          })
          .finally(() => {
            recovering = false;
          });
      };

      const postJson = async (
        path: string,
        body: Record<string, unknown>,
        timeoutMs: number,
      ): Promise<Record<string, unknown> | null> => {
        if (stopped || !pluginConfig.enabled) return null;
        if (nowFn() < backoffUntil) return null;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        timer.unref?.();
        try {
          const authToken = env.LOOM_AUTH_TOKEN?.trim();
          const response = await fetchFn(`${baseUrl}${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          });
          if (!response.ok) {
            if (response.status >= 500) backoffUntil = nowFn() + BACKOFF_MS;
            return null;
          }
          const parsed: unknown = await response.json();
          return isPlainObject(parsed) ? parsed : null;
        } catch {
          backoffUntil = nowFn() + BACKOFF_MS;
          recoverService();
          return null;
        } finally {
          clearTimeout(timer);
        }
      };

      const enqueueIngest = (payload: Record<string, unknown>) => {
        if (stopped || !pluginConfig.enabled) return;
        const task = postJson('/api/agents/openclaw/ingest', payload, pluginConfig.ingestTimeoutMs)
          .then(() => undefined)
          .catch(() => undefined);
        inflightIngests.add(task);
        void task.finally(() => {
          inflightIngests.delete(task);
        });
      };

      const buildIngestPayload = (
        capture: PendingCapture,
        extra: {
          response?: Record<string, unknown>;
          responseModel?: string;
          status?: 'complete' | 'error' | 'interrupted';
          httpStatus?: number;
          error?: string;
        } = {},
      ): Record<string, unknown> => {
        const parentSession = lookupParentSession(capture.sessionId, capture.sessionKey);
        return {
          sessionId: capture.sessionId,
          requestId: capture.requestId,
          ...(capture.runId ? { runId: capture.runId } : {}),
          ...(capture.callId ? { callId: capture.callId } : {}),
          ...(capture.agentId ? { agentId: capture.agentId } : {}),
          ...(capture.sessionKey ? { sessionKey: capture.sessionKey } : {}),
          ...(capture.provider ? { provider: capture.provider } : {}),
          ...(capture.model ? { model: capture.model } : {}),
          ...(extra.responseModel ? { responseModel: extra.responseModel } : {}),
          ...(capture.api ? { api: capture.api } : {}),
          ...(capture.transport ? { transport: capture.transport } : {}),
          ...(capture.runtime ? { runtime: capture.runtime } : {}),
          ...(capture.requestKind ? { requestKind: capture.requestKind } : {}),
          ...(capture.cwd ? { cwd: capture.cwd } : {}),
          ...(parentSession ? { parentSession, origin: 'subagent' } : {}),
          createdAt: capture.createdAt,
          ...(capture.durationMs !== undefined ? { durationMs: capture.durationMs } : {}),
          ...(capture.timeToFirstByteMs !== undefined
            ? { timeToFirstByteMs: capture.timeToFirstByteMs }
            : {}),
          ...(extra.status ? { status: extra.status } : {}),
          ...(extra.httpStatus !== undefined ? { httpStatus: extra.httpStatus } : {}),
          ...(extra.error ? { error: extra.error } : {}),
          request: capture.originalRequest,
          ...(capture.forwardedRequest !== capture.originalRequest
            ? { forwardedRequest: capture.forwardedRequest }
            : {}),
          ...(capture.contextEdit ? { contextEdit: capture.contextEdit } : {}),
          ...(extra.response ? { response: extra.response } : {}),
        };
      };

      const findPendingIndex = (
        sessionId: string | undefined,
        runId: string | undefined,
        callId?: string,
      ): number => {
        if (callId) {
          for (let i = pendingCaptures.length - 1; i >= 0; i--) {
            if (pendingCaptures[i]?.callId === callId) return i;
          }
        }
        if (runId) {
          for (let i = pendingCaptures.length - 1; i >= 0; i--) {
            const item = pendingCaptures[i];
            if (item && item.runId === runId && (!sessionId || item.sessionId === sessionId)) {
              return i;
            }
          }
        }
        if (sessionId) {
          for (let i = pendingCaptures.length - 1; i >= 0; i--) {
            if (pendingCaptures[i]?.sessionId === sessionId) return i;
          }
        }
        return -1;
      };

      const flushCompletedEarlierIterations = (sessionId: string, runId?: string) => {
        for (let i = 0; i < pendingCaptures.length; ) {
          const item = pendingCaptures[i];
          if (
            item?.callCompleted &&
            item.sessionId === sessionId &&
            (!runId || item.runId === runId)
          ) {
            pendingCaptures.splice(i, 1);
            enqueueIngest(
              buildIngestPayload(item, {
                status: 'complete',
                response: { complete: true },
              }),
            );
          } else {
            i++;
          }
        }
      };

      if (pluginConfig.enabled && pluginConfig.autoStart) {
        recoverService();
      }

      // 1. Primary modifying hook: captures exact provider HTTP payload & applies proxy-side edits.
      api.on(
        'before_model_request',
        async (
          rawEvent: unknown,
          ctx?: OpenClawHookContext,
        ): Promise<OpenClawBeforeModelRequestResult | undefined> => {
          try {
            if (stopped || !pluginConfig.enabled) return undefined;
            const event = isPlainObject(rawEvent)
              ? (rawEvent as unknown as OpenClawBeforeModelRequestEvent)
              : undefined;
            if (!event || !isPlainObject(event.payload)) return undefined;
            if (isIncognitoSession(event, ctx)) return undefined;

            const rawPayload = event.payload;
            if (!isSupportedPayloadShape(rawPayload)) return undefined;

            const sessionId =
              cleanString(ctx?.sessionId, 512) ??
              cleanString(ctx?.sessionKey, 512) ??
              `openclaw-${cleanString(ctx?.agentId, 64) ?? 'default'}`;
            const runId = cleanString(ctx?.runId, 256);
            const requestId = runId ? `${runId}:${++sequence}` : randomUUID();

            // Flush any previously completed tool-loop call from this run before queuing the next.
            flushCompletedEarlierIterations(sessionId, runId);

            const sanitizedOriginal = sanitizePayloadCopy(rawPayload);
            const provider = cleanString(event.provider ?? ctx?.modelProviderId, 128);
            const model = cleanString(
              event.model ?? ctx?.modelId ?? (rawPayload.model as string | undefined),
              256,
            );
            const sessionKey = cleanString(ctx?.sessionKey, 512);
            const agentId = cleanString(ctx?.agentId, 128);
            const cwd = cleanString(ctx?.workspaceDir, 1024);
            const runtime = cleanString(event.runtime, 64);
            const requestKind = cleanString(event.requestKind, 64);

            const nowMs = nowFn();
            const capture: PendingCapture = {
              requestId,
              sessionId,
              ...(sessionKey ? { sessionKey } : {}),
              ...(agentId ? { agentId } : {}),
              ...(runId ? { runId } : {}),
              ...(provider ? { provider } : {}),
              ...(model ? { model } : {}),
              ...(runtime ? { runtime } : {}),
              ...(requestKind ? { requestKind } : {}),
              ...(cwd ? { cwd } : {}),
              createdAt: new Date(nowMs).toISOString(),
              createdAtMs: nowMs,
              originalRequest: sanitizedOriginal,
              forwardedRequest: sanitizedOriginal,
              fromBeforeModelRequest: true,
            };
            prunePending();
            pendingCaptures.push(capture);

            const rewriteRes = await postJson(
              '/api/agents/openclaw/rewrite',
              {
                sessionId,
                requestId,
                ...(runId ? { runId } : {}),
                ...(provider ? { provider } : {}),
                ...(model ? { model } : {}),
                request: sanitizedOriginal,
              },
              pluginConfig.rewriteTimeoutMs,
            );

            if (rewriteRes && isPlainObject(rewriteRes.summary)) {
              capture.contextEdit = rewriteRes.summary;
            }
            if (rewriteRes?.changed === true && isPlainObject(rewriteRes.request)) {
              // Merge only non-immutable fields back onto a clone of the original payload so
              // stripped/host-private keys and immutable OpenClaw fields stay intact.
              const mergedPayload: Record<string, unknown> = {
                ...rawPayload,
                ...rewriteRes.request,
              };
              for (const key of IMMUTABLE_PAYLOAD_KEYS) {
                if (Object.hasOwn(rawPayload, key)) {
                  mergedPayload[key] = rawPayload[key];
                } else {
                  delete mergedPayload[key];
                }
              }
              if (hasImmutableFieldDrift(rawPayload, mergedPayload)) {
                api.logger?.warn?.(
                  '[context-loom] Skipping OpenClaw payload rewrite due to immutable field drift.',
                );
                return undefined;
              }
              capture.forwardedRequest = sanitizePayloadCopy(mergedPayload);
              return { payload: mergedPayload };
            }
            return undefined;
          } catch {
            // Strict fail-open: never block or fail an OpenClaw model turn.
            return undefined;
          }
        },
        { timeoutMs: Math.min(5000, pluginConfig.rewriteTimeoutMs + 500) },
      );

      // 2. Fallback observation hook when allowModelRequest is not enabled.
      api.on('llm_input', (rawEvent: unknown, ctx?: OpenClawHookContext) => {
        try {
          if (stopped || !pluginConfig.enabled) return;
          const event = isPlainObject(rawEvent)
            ? (rawEvent as unknown as OpenClawLlmInputEvent)
            : undefined;
          if (!event || isIncognitoSession(undefined, ctx)) return;
          const sessionId =
            cleanString(event.sessionId, 512) ??
            cleanString(ctx?.sessionId, 512) ??
            cleanString(ctx?.sessionKey, 512);
          if (!sessionId) return;
          const runId = cleanString(event.runId ?? ctx?.runId, 256);

          const existingIdx = findPendingIndex(sessionId, runId);
          if (existingIdx >= 0 && pendingCaptures[existingIdx]?.fromBeforeModelRequest) {
            const existing = pendingCaptures[existingIdx];
            if (existing) {
              if (!existing.provider && event.provider) existing.provider = event.provider;
              if (!existing.model && event.model) existing.model = event.model;
            }
            return;
          }

          const synthesized = sanitizePayloadCopy(synthesizeRequestFromLlmInput(event));
          const nowMs = nowFn();
          const sessionKey = cleanString(ctx?.sessionKey, 512);
          const agentId = cleanString(ctx?.agentId, 128);
          const cwd = cleanString(ctx?.workspaceDir, 1024);
          prunePending();
          pendingCaptures.push({
            requestId: runId ? `${runId}:obs:${++sequence}` : randomUUID(),
            sessionId,
            ...(sessionKey ? { sessionKey } : {}),
            ...(agentId ? { agentId } : {}),
            ...(runId ? { runId } : {}),
            ...(cleanString(event.provider, 128) ? { provider: event.provider } : {}),
            ...(cleanString(event.model, 256) ? { model: event.model } : {}),
            ...(cwd ? { cwd } : {}),
            createdAt: new Date(nowMs).toISOString(),
            createdAtMs: nowMs,
            originalRequest: synthesized,
            forwardedRequest: synthesized,
            fromBeforeModelRequest: false,
          });
        } catch {
          // Fail-open observation.
        }
      });

      // 3. Per-call telemetry hooks: attach callId, api, transport, durationMs, TTFB, and errors.
      api.on('model_call_started', (rawEvent: unknown, ctx?: OpenClawHookContext) => {
        try {
          if (stopped || !pluginConfig.enabled) return;
          const event = isPlainObject(rawEvent)
            ? (rawEvent as unknown as OpenClawModelCallStartedEvent)
            : undefined;
          if (!event || isIncognitoSession(undefined, ctx)) return;
          const sessionId =
            cleanString(event.sessionId ?? ctx?.sessionId, 512) ??
            cleanString(event.sessionKey ?? ctx?.sessionKey, 512);
          const runId = cleanString(event.runId ?? ctx?.runId, 256);
          const idx = findPendingIndex(sessionId, runId);
          if (idx < 0) return;
          const capture = pendingCaptures[idx];
          if (!capture) return;
          if (!capture.callId && event.callId) capture.callId = event.callId;
          if (!capture.api && event.api) capture.api = event.api;
          if (!capture.transport && event.transport) capture.transport = event.transport;
          if (!capture.provider && event.provider) capture.provider = event.provider;
          if (!capture.model && event.model) capture.model = event.model;
        } catch {
          // Fail-open observation.
        }
      });

      api.on('model_call_ended', (rawEvent: unknown, ctx?: OpenClawHookContext) => {
        try {
          if (stopped || !pluginConfig.enabled) return;
          const event = isPlainObject(rawEvent)
            ? (rawEvent as unknown as OpenClawModelCallEndedEvent)
            : undefined;
          if (!event || isIncognitoSession(undefined, ctx)) return;
          const sessionId =
            cleanString(event.sessionId ?? ctx?.sessionId, 512) ??
            cleanString(event.sessionKey ?? ctx?.sessionKey, 512);
          const runId = cleanString(event.runId ?? ctx?.runId, 256);
          const callId = cleanString(event.callId, 256);
          const idx = findPendingIndex(sessionId, runId, callId);
          if (idx < 0) return;
          const capture = pendingCaptures[idx];
          if (!capture) return;
          if (typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)) {
            capture.durationMs = Math.max(0, Math.trunc(event.durationMs));
          }
          if (
            typeof event.timeToFirstByteMs === 'number' &&
            Number.isFinite(event.timeToFirstByteMs)
          ) {
            capture.timeToFirstByteMs = Math.max(0, Math.trunc(event.timeToFirstByteMs));
          }
          if (!capture.api && event.api) capture.api = event.api;
          if (!capture.transport && event.transport) capture.transport = event.transport;

          if (event.outcome === 'error') {
            pendingCaptures.splice(idx, 1);
            const reason =
              cleanString(event.errorCategory, 256) ??
              cleanString(event.failureKind, 128) ??
              'OpenClaw model call failed';
            enqueueIngest(
              buildIngestPayload(capture, {
                status: event.failureKind === 'aborted' ? 'interrupted' : 'error',
                httpStatus: 500,
                error: reason,
                response: {
                  complete: false,
                  upstreamError: reason,
                },
              }),
            );
          } else {
            capture.callCompleted = true;
          }
        } catch {
          // Fail-open observation.
        }
      });

      // 4. Final output hook: pair assistant response & usage with captured request and ingest.
      api.on('llm_output', (rawEvent: unknown, ctx?: OpenClawHookContext) => {
        try {
          if (stopped || !pluginConfig.enabled) return;
          const event = isPlainObject(rawEvent)
            ? (rawEvent as unknown as OpenClawLlmOutputEvent)
            : undefined;
          if (!event || isIncognitoSession(undefined, ctx)) return;
          const sessionId =
            cleanString(event.sessionId ?? ctx?.sessionId, 512) ??
            cleanString(ctx?.sessionKey, 512);
          if (!sessionId) return;
          const runId = cleanString(event.runId ?? ctx?.runId, 256);

          const idx = findPendingIndex(sessionId, runId);
          const matched = idx >= 0 ? pendingCaptures.splice(idx, 1)[0] : undefined;
          let capture: PendingCapture;
          if (matched) {
            capture = matched;
            // Flush any earlier completed iterations from the same run that weren't individually output.
            flushCompletedEarlierIterations(sessionId, runId);
          } else {
            const nowMs = nowFn();
            const fallbackRequest: Record<string, unknown> = {
              model: event.model,
              messages:
                typeof event.prompt === 'string' && event.prompt.length > 0
                  ? [{ role: 'user', content: event.prompt }]
                  : [],
            };
            const fallbackSessionKey = cleanString(ctx?.sessionKey, 512);
            const fallbackAgentId = cleanString(ctx?.agentId, 128);
            const fallbackProvider = cleanString(event.provider, 128);
            const fallbackModel = cleanString(event.model, 256);
            const fallbackCwd = cleanString(ctx?.workspaceDir, 1024);
            capture = {
              requestId: runId ? `${runId}:out:${++sequence}` : randomUUID(),
              sessionId,
              ...(fallbackSessionKey ? { sessionKey: fallbackSessionKey } : {}),
              ...(fallbackAgentId ? { agentId: fallbackAgentId } : {}),
              ...(runId ? { runId } : {}),
              ...(fallbackProvider ? { provider: fallbackProvider } : {}),
              ...(fallbackModel ? { model: fallbackModel } : {}),
              ...(fallbackCwd ? { cwd: fallbackCwd } : {}),
              createdAt: new Date(nowMs).toISOString(),
              createdAtMs: nowMs,
              originalRequest: fallbackRequest,
              forwardedRequest: fallbackRequest,
              fromBeforeModelRequest: false,
            };
          }

          if (!capture.provider && event.provider) capture.provider = event.provider;
          if (!capture.model && event.model) capture.model = event.model;

          const responseModel = cleanString(event.resolvedRef ?? event.model, 256);
          enqueueIngest(
            buildIngestPayload(capture, {
              ...(responseModel ? { responseModel } : {}),
              status: 'complete',
              httpStatus: 200,
              response: {
                assistantTexts: Array.isArray(event.assistantTexts) ? event.assistantTexts : [],
                ...(event.lastAssistant !== undefined
                  ? { lastAssistant: event.lastAssistant }
                  : {}),
                ...(event.usage ? { usage: event.usage } : {}),
                ...(responseModel ? { model: responseModel } : {}),
                complete: true,
              },
            }),
          );
        } catch {
          // Fail-open observation.
        }
      });

      // 5. Subagent attribution hooks.
      api.on('subagent_spawned', (rawEvent: unknown, ctx?: OpenClawHookContext) => {
        try {
          if (!isPlainObject(rawEvent)) return;
          const event = rawEvent as OpenClawSubagentSpawnedEvent;
          const parent =
            cleanString(event.parentSessionId, 256) ??
            cleanString(event.parentSessionKey, 256) ??
            cleanString(ctx?.sessionId, 256) ??
            cleanString(ctx?.sessionKey, 256);
          if (!parent) return;
          rememberSubagentParent(event.childSessionId, parent);
          rememberSubagentParent(event.childSessionKey, parent);
        } catch {
          // Fail-open.
        }
      });

      api.on('subagent_ended', (rawEvent: unknown) => {
        try {
          if (!isPlainObject(rawEvent)) return;
          const event = rawEvent as OpenClawSubagentEndedEvent;
          if (event.childSessionId) subagentParents.delete(event.childSessionId);
          if (event.childSessionKey) subagentParents.delete(event.childSessionKey);
        } catch {
          // Fail-open.
        }
      });

      // 6. Clean shutdown on Gateway stop.
      api.on('gateway_stop', () => {
        stopped = true;
        pendingCaptures.length = 0;
        subagentParents.clear();
      });

      // 7. Native /loom slash command (no LLM invocation required).
      api.registerCommand?.({
        name: 'loom',
        description: 'Show Context Loom web UI URL and connection status',
        acceptsArgs: true,
        handler: async (cmdCtx: OpenClawCommandContext): Promise<OpenClawCommandResult> => {
          const arg = (cmdCtx.args ?? '').trim().toLowerCase();
          if (arg === 'url') {
            return { text: baseUrl };
          }
          if (!pluginConfig.enabled) {
            return {
              text: `Context Loom plugin is currently disabled in OpenClaw config (${baseUrl}).`,
            };
          }
          try {
            const info = await findFn(baseUrl, 1_500);
            if (info) {
              return {
                text: `Context Loom is running at ${baseUrl} (dataDir: ${info.dataDir ?? serviceConfig.dataDir}).`,
              };
            }
            return {
              text: `Context Loom is not reachable at ${baseUrl}. Start it with "loom" or enable autoStart in plugin config.`,
            };
          } catch {
            return {
              text: `Context Loom is not reachable at ${baseUrl}.`,
            };
          }
        },
      });
    },
  };
}

export default createOpenClawPlugin();
