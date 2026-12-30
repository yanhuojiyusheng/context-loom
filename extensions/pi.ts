import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DiagnosticLog, directoryKey } from '../src/diagnostic-log.ts';
import { localFetch } from '../src/local-fetch.ts';
import {
  PiJournalReplayError,
  type PiReplayRecord,
  PiRequestJournal,
} from '../src/pi-request-journal.ts';
import {
  ensureService,
  findService,
  reportStartupConfigurationError,
  type ServiceInfo,
  type StoppedService,
  serviceOptions,
  stopService,
} from '../src/service.ts';
import { createLoomCommand, type PiCommandDefinition, type PiNotifyLevel } from './pi-command.ts';
import { PiCurrentReporter } from './pi-current.ts';
import { type BypassReason, installPiProxyTransport } from './pi-transport.ts';

export interface PiExtensionModelCost {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  tiers?: Array<{
    inputTokensAbove?: number;
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  }>;
}

export interface PiExtensionModel {
  id?: string;
  provider: string;
  api: string;
  baseUrl: string;
  cost?: PiExtensionModelCost;
}

const capturedCall = Symbol.for('context-loom.pi.captured-call');
const wrappedOrigin = Symbol.for('context-loom.pi.wrapped-origin');

type PiProviderOptions = {
  [capturedCall]?: true;
  sessionId?: string;
  signal?: AbortSignal;
  reasoning?: string;
  headers?: Record<string, string | null>;
  onPayload?(payload: unknown, model: PiExtensionModel): unknown;
};

interface PiProviderStream extends AsyncIterable<unknown> {
  result(): Promise<Record<string, unknown>>;
}

type PiProviderCall = (
  model: PiExtensionModel,
  context: unknown,
  options?: PiProviderOptions,
) => PiProviderStream;

type CaptureTurn = (
  call: PiProviderCall,
  ...args: Parameters<PiProviderCall>
) => PiProviderStream | undefined;

// Pi can load this extension separately for sessions using the same provider runtime.
const turnOwnersKey = Symbol.for('context-loom.pi.turn-owners');
const serviceCoordKey = Symbol.for('context-loom.pi.service-coord');
const sharedJournalsKey = Symbol.for('context-loom.pi.shared-journals');
type SharedCoordMember = {
  setReady(value: boolean): void;
};
type ServiceCoordState = {
  probing: Promise<boolean> | undefined;
  recovering: boolean;
  retryAt: number;
  members: Set<SharedCoordMember>;
};
type SharedJournalMember = {
  ready(): boolean;
  reportError(error: unknown): void;
};
type SharedJournalState = {
  journal: PiRequestJournal;
  abort: AbortController;
  timer: ReturnType<typeof setInterval> | undefined;
  members: Set<SharedJournalMember>;
};
const processGlobals = globalThis as typeof globalThis & {
  [turnOwnersKey]?: WeakMap<AbortSignal, CaptureTurn>;
  [serviceCoordKey]?: Map<string, ServiceCoordState>;
  [sharedJournalsKey]?: Map<string, SharedJournalState>;
};
processGlobals[turnOwnersKey] ??= new WeakMap();
processGlobals[serviceCoordKey] ??= new Map();
processGlobals[sharedJournalsKey] ??= new Map();
const turnOwners = processGlobals[turnOwnersKey];
const serviceCoords = processGlobals[serviceCoordKey];
const sharedJournals = processGlobals[sharedJournalsKey];

export interface PiProvider {
  id: string;
  streamSimple: PiProviderCall;
  stream?: PiProviderCall;
}

type LegacyProviderConfig = {
  api?: string;
  streamSimple?: PiProvider['streamSimple'];
};

export interface PiExtensionContext {
  model?: PiExtensionModel;
  cwd?: string;
  readonly signal?: AbortSignal;
  getSystemPrompt?(): string;
  isIdle?(): boolean;
  modelRegistry: {
    getAll?(): PiExtensionModel[];
    getProvider?(provider: string): PiProvider | undefined;
    getRegisteredNativeProvider?(provider: string): PiProvider | undefined;
    getRegisteredProviderConfig?(provider: string): LegacyProviderConfig | undefined;
    registerProvider?(provider: string, config: LegacyProviderConfig): void;
    unregisterProvider?(provider: string): void;
  };
  ui?: {
    notify?(message: string, type?: PiNotifyLevel): void;
  };
  sessionManager: {
    getSessionId(): string;
    getLeafId(): string | null;
    getSessionName?(): string | undefined;
    getCwd?(): string | undefined;
    isPersisted?(): boolean;
    buildSessionProjection?(): {
      messages: unknown[];
      thinkingLevel: string;
      model: { provider: string; modelId: string } | null;
    };
  };
}

export interface PiExtensionApi {
  getActiveTools?(): string[];
  getAllTools?(): readonly {
    name: string;
    description: string;
    parameters: unknown;
    exposure?: unknown;
    namespace?: unknown;
  }[];
  getThinkingLevel?(): string;
  registerCommand?(name: string, command: PiCommandDefinition): void;
  registerProvider(provider: PiProvider): void;
  on(
    event:
      | 'session_start'
      | 'model_select'
      | 'input'
      | 'session_shutdown'
      | 'message_end'
      | 'agent_settled'
      | 'before_agent_start'
      | 'context'
      | 'session_tree'
      | 'session_compact'
      | 'thinking_level_select',
    handler: (event: unknown, ctx: PiExtensionContext) => unknown,
  ): void;
}

function providerContext(ctx: PiExtensionContext, options: PiProviderOptions | undefined) {
  try {
    const session = ctx.sessionManager;
    // Warming may reuse the session ID, but runs with its own signal.
    const active = options?.signal !== undefined && options.signal === ctx.signal;
    return {
      session:
        active && options.sessionId && options.sessionId === session.getSessionId()
          ? session
          : undefined,
    };
  } catch {
    // SDK disposal can invalidate the context while its provider is still registered.
    return undefined;
  }
}

function supportedApi(api: string | undefined): boolean {
  return (
    api === 'openai-completions' ||
    api === 'openai-responses' ||
    api === 'anthropic-messages' ||
    api === 'google-interactions'
  );
}

export function loomUrl(): string {
  return serviceOptions().baseUrl;
}

export function getPiProxyBaseUrl(upstreamBaseUrl: string, base = loomUrl()): string {
  return `${base}/proxy/${encodeURIComponent(upstreamBaseUrl)}`;
}

export function createPiProxyExtension(
  pi: PiExtensionApi,
  ensure?: () => Promise<unknown>,
  options: {
    journal?: PiRequestJournal | false;
    check?: () => Promise<boolean>;
    command?: {
      find?: () => Promise<ServiceInfo | null>;
      stop?: () => Promise<StoppedService | null>;
      openUrl?: (url: string) => Promise<void>;
      agentDir?: () => string;
    };
  } = {},
): void {
  const customEnsure = ensure !== undefined;
  const ensureFn = ensure ?? (() => ensureService());
  let config: ReturnType<typeof serviceOptions>;
  try {
    config = serviceOptions();
  } catch (error) {
    void reportStartupConfigurationError(error);
    throw error;
  }
  let ready = false;
  let stopped = false;
  const coordKey = `${config.baseUrl}\0${config.dataDir}`;
  // One long-lived writer for this Pi process: transport events share the startup diagnostic
  // stream so `loom logs` shows them together, and batching avoids a file write per request.
  const diagnostics = new DiagnosticLog(
    join(config.dataDir, 'startup.jsonl'),
    join(homedir(), '.context-loom-startup.jsonl'),
  );
  const useSharedJournal = options.journal === undefined && !options.check && !customEnsure;
  let sharedJournal: SharedJournalState | undefined;
  if (useSharedJournal) {
    sharedJournal = sharedJournals.get(coordKey);
    if (!sharedJournal) {
      const abort = new AbortController();
      const members = new Set<SharedJournalMember>();
      const instance = new PiRequestJournal(join(config.dataDir, 'pi-pending'), async (record) => {
        if (![...members].some((member) => member.ready())) return false;
        const response = await localFetch(`${config.baseUrl}/api/pi/replay`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(record),
          signal: AbortSignal.any([
            abort.signal,
            AbortSignal.timeout(record.request === undefined ? 5_000 : 30_000),
          ]),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`HTTP ${response.status}`);
        }
        return ((await response.json()) as { persisted?: boolean }).persisted === true;
      });
      sharedJournal = { journal: instance, abort, timer: undefined, members };
      sharedJournals.set(coordKey, sharedJournal);
    }
  }
  const replayAbort = sharedJournal ? sharedJournal.abort : new AbortController();
  const journalWarnings = new Map<string, { count: number; reportedAt: number }>();
  const isTimeoutError = (error: unknown) =>
    error instanceof Error && error.name === 'TimeoutError';
  // Keep offline spool retries out of Pi's terminal UI; record structured events in the
  // diagnostic log (`loom logs --source replay`) with the same 30s burst collapsing.
  const recordJournalDiagnostic = (
    kind: string,
    entry: {
      reason: string;
      stage?: string;
      piRequestId?: string;
      error?: unknown;
    },
  ) => {
    const now = Date.now();
    const state = journalWarnings.get(kind);
    const count = state ? state.count + 1 : 1;
    if (state && now - state.reportedAt < 30_000) {
      state.count = count;
      return;
    }
    journalWarnings.delete(kind);
    journalWarnings.set(kind, { count: 1, reportedAt: now });
    while (journalWarnings.size > 64) {
      const oldest = journalWarnings.keys().next().value;
      if (oldest === undefined) break;
      journalWarnings.delete(oldest);
    }
    diagnostics.writeDiagnostic({
      event: 'replay_pass_failed',
      reason: entry.reason,
      ...(entry.stage ? { stage: entry.stage } : {}),
      ...(entry.piRequestId ? { piRequestId: entry.piRequestId } : {}),
      directoryKey: directoryKey(config.dataDir),
      ...(count > 1 ? { count } : {}),
      ...(entry.error !== undefined ? { error: entry.error } : {}),
    });
  };
  const reasonOf = (error: unknown) => {
    if (isTimeoutError(error))
      return 'Replay confirmation timed out (this can also happen when the service is busy)';
    return error instanceof Error ? error.message : String(error);
  };
  const reportJournalError = (error: unknown) => {
    const cancelled = (cause: unknown) =>
      replayAbort.signal.aborted && cause instanceof Error && cause.name === 'AbortError';
    // The replay pass reports one failure per operation, so diagnostics stay truthful.
    const failures = error instanceof PiJournalReplayError ? error.failures : [];
    if (!failures.length) {
      if (cancelled(error)) return;
      const reason = isTimeoutError(error) ? 'replay_timeout' : 'replay_pass_error';
      recordJournalDiagnostic(`pass|${reason}`, { reason, error });
      return;
    }
    const seen = new Set<string>();
    for (const failure of failures) {
      if (cancelled(failure.cause)) continue;
      const reason =
        failure.stage === 'cleanup'
          ? 'journal_cleanup_failed'
          : failure.stage === 'send'
            ? isTimeoutError(failure.cause)
              ? 'replay_timeout'
              : 'send_failed'
            : 'journal_read_failed';
      const kind = `${failure.stage}|${reason}`;
      // One replay reports every failing archive; count each kind once per replay.
      if (seen.has(kind)) continue;
      seen.add(kind);
      recordJournalDiagnostic(kind, {
        reason,
        stage: failure.stage,
        ...(failure.piRequestId ? { piRequestId: failure.piRequestId } : {}),
        error: failure.cause,
      });
    }
  };
  const reportJournalWriteError = (error: unknown) => {
    recordJournalDiagnostic('write|journal_write_failed', {
      reason: 'journal_write_failed',
      stage: 'write',
      error,
    });
  };
  // Used when only the terminal marker could not be written: the archive stays and the next scan
  // still sees a live owner, so the failure must stay visible in diagnostics.
  const reportAbandonError = (error: unknown) => {
    recordJournalDiagnostic('terminal|journal_write_failed', {
      reason: 'journal_write_failed',
      stage: 'terminal',
      error,
    });
  };
  const sharedMember: SharedJournalMember | undefined = sharedJournal
    ? { ready: () => ready && !stopped, reportError: reportJournalError }
    : undefined;
  if (sharedJournal && sharedMember) sharedJournal.members.add(sharedMember);
  const journal =
    options.journal === false
      ? undefined
      : (options.journal ??
        sharedJournal?.journal ??
        new PiRequestJournal(join(config.dataDir, 'pi-pending'), async (record) => {
          if (!ready) return false;
          const response = await localFetch(`${config.baseUrl}/api/pi/replay`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(record),
            signal: AbortSignal.any([
              replayAbort.signal,
              AbortSignal.timeout(record.request === undefined ? 5_000 : 30_000),
            ]),
          });
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new Error(`HTTP ${response.status}`);
          }
          return ((await response.json()) as { persisted?: boolean }).persisted === true;
        }));
  const replay = () => {
    if (!ready) return;
    void journal?.replay().catch(reportJournalError);
  };
  const abandon = async (id: string, reason: string, assistant?: Record<string, unknown>) => {
    try {
      await journal?.abandon(id, reason, { replay: false, ...(assistant ? { assistant } : {}) });
    } catch (error) {
      reportAbandonError(error);
    }
    replay();
  };
  // A reply that cannot be written on its own must still end the call for the scanner, and the
  // reply travels with the terminal marker so a later replay does not lose it.
  const finishAttempt = async (id: string, assistant: Record<string, unknown>) => {
    try {
      await journal?.finish(id, assistant, { replay: false });
    } catch (error) {
      const reason = reasonOf(error);
      await abandon(id, `reply write failed: ${reason}`, assistant);
      return;
    }
    replay();
  };
  let replayTimer: ReturnType<typeof setInterval> | undefined;
  const current = new PiCurrentReporter(pi, config.baseUrl);
  const providers = new Map<
    string,
    { owned(): boolean; restore(): void; deactivate?: () => void }
  >();
  const attempts = new Map<string, { ready: boolean; bypassed: boolean }>();
  const reportBypass = (piRequestId: string, reason: BypassReason) => {
    const attempt = attempts.get(piRequestId);
    if (!attempt || attempt.bypassed) return;
    attempt.bypassed = true;
    diagnostics.writeDiagnostic({
      event: 'request_bypassed',
      reason,
      piRequestId,
      directoryKey: directoryKey(config.dataDir),
    });
    console.error(
      reason === 'connection_refused'
        ? '[context-loom] Local connection refused; this request was sent directly to the original upstream. Records may be missing.'
        : '[context-loom] Loom is not ready; this request was sent directly to the original upstream. Records may be missing.',
    );
  };
  let lastCtx: PiExtensionContext | undefined;
  const stopTransport = installPiProxyTransport({
    baseUrl: config.baseUrl,
    owns: (id) => attempts.has(id),
    ready: (id) => attempts.get(id)?.ready === true,
    bypass: ({ piRequestId, reason }) => {
      if (lastCtx) setReady(false, lastCtx);
      else {
        ready = false;
        current.stop();
        for (const member of coord.members) if (member !== selfMember) member.setReady(false);
      }
      const attempt = attempts.get(piRequestId);
      if (attempt) attempt.ready = false;
      reportBypass(piRequestId, reason);
      if (reason === 'connection_refused' && lastCtx) recoverService(lastCtx);
    },
  });
  const applyReady = (value: boolean, ctx: PiExtensionContext) => {
    if (stopped || ready === value) return;
    ready = value;
    if (!ready) current.stop();
    else {
      try {
        if (ctx.sessionManager.buildSessionProjection && ctx.getSystemPrompt) current.start(ctx);
      } catch {
        // The session can be disposed while service availability is being checked.
      }
    }
  };
  const selfMember: SharedCoordMember = {
    setReady: (value) => {
      if (lastCtx) applyReady(value, lastCtx);
    },
  };
  const setReady = (value: boolean, ctx: PiExtensionContext) => {
    applyReady(value, ctx);
    for (const member of coord.members) if (member !== selfMember) member.setReady(value);
  };
  const getSharedCoord = (): ServiceCoordState => {
    let entry = serviceCoords.get(coordKey);
    if (!entry) {
      entry = { probing: undefined, recovering: false, retryAt: 0, members: new Set() };
      serviceCoords.set(coordKey, entry);
    }
    return entry;
  };
  const coord: ServiceCoordState =
    options.check || customEnsure
      ? { probing: undefined, recovering: false, retryAt: 0, members: new Set() }
      : getSharedCoord();
  coord.members.add(selfMember);
  const probe =
    options.check ??
    (async () => {
      const info = await findService(config.baseUrl, 1_500);
      return !!info && resolve(info.dataDir) === config.dataDir;
    });
  const checkService = async (ctx: PiExtensionContext) => {
    let pending = coord.probing;
    if (!pending) {
      pending = probe()
        .catch(() => false)
        .finally(() => {
          coord.probing = undefined;
        });
      coord.probing = pending;
    }
    const available = await pending;
    setReady(available, ctx);
    return available && !stopped;
  };
  const recoverService = (ctx: PiExtensionContext) => {
    if (stopped || coord.recovering || performance.now() < coord.retryAt) return;
    coord.recovering = true;
    void Promise.resolve()
      .then(ensureFn)
      .then(() => {
        setReady(true, ctx);
        syncModelPrices(ctx);
        replay();
      })
      .catch(() => {
        // ensureService records the cause. Avoid a fresh startup on every offline message.
        coord.retryAt = performance.now() + 5_000;
      })
      .finally(() => {
        coord.recovering = false;
      });
  };
  const prefix = `${config.baseUrl}/proxy/`;
  const upstreamModel = (model: PiExtensionModel): PiExtensionModel =>
    model.baseUrl.startsWith(prefix)
      ? { ...model, baseUrl: decodeURIComponent(model.baseUrl.slice(prefix.length)) }
      : model;
  const capture = (
    call: PiProviderCall,
    ctx: PiExtensionContext,
    session: PiExtensionContext['sessionManager'] | undefined,
    model: PiExtensionModel,
    context: unknown,
    options?: PiProviderOptions,
  ): PiProviderStream => {
    const upstream = upstreamModel(model);
    const id = randomUUID();
    const routing = JSON.stringify([model.provider, options?.sessionId || id]);
    const sessionId =
      session?.getSessionId() ??
      `pi-standalone-${createHash('sha256').update(routing).digest('hex')}`;
    const rawCwd = session?.getCwd?.() ?? ctx.cwd;
    const cwd = typeof rawCwd === 'string' && rawCwd.trim() ? rawCwd.trim() : null;
    const request: PiReplayRecord = {
      id,
      sessionId,
      branchId: session?.getLeafId() ?? null,
      sessionName: session?.getSessionName?.() ?? null,
      ...(cwd ? { cwd } : {}),
      ...(model.provider?.trim() ? { provider: model.provider.trim() } : {}),
      ...(!session
        ? { piCapture: 'standalone' }
        : session.isPersisted?.() === false
          ? { piCapture: 'memory' }
          : {}),
      createdAt: new Date().toISOString(),
    };
    const direct = !ready;
    if (direct) recoverService(ctx);
    // Treat a request as ready up front when the service was reachable at capture time:
    // providers that never call onPayload would otherwise always fall back to direct.
    const state = { ready: !direct, bypassed: false };
    attempts.set(request.id, state);
    if (direct && !stopped) reportBypass(request.id, 'service_not_ready');
    const headers = {
      ...options?.headers,
      'x-loom-client': 'pi',
      'x-loom-session': sessionId,
      'x-loom-request-id': request.id,
      'x-loom-payload-id': request.id,
      'x-loom-pi-capture': request.piCapture ?? null,
      'x-loom-branch': request.branchId ?? null,
      'x-loom-provider': model.provider?.trim()
        ? encodeURIComponent(model.provider.replace(/[\r\n\t]+/g, ' ').trim())
        : null,
      'x-loom-session-name': request.sessionName
        ? encodeURIComponent(request.sessionName.replace(/[\r\n\t]+/g, ' ').trim())
        : null,
      'x-loom-cwd': cwd ? encodeURIComponent(cwd.replace(/[\r\n\t]+/g, ' ').trim()) : null,
    };
    const settleAttempt = () => {
      attempts.delete(request.id);
      if (stopped && attempts.size === 0) stopTransport();
    };
    let journaled = false;
    let callSettled = false;
    let journalBegin: Promise<void> | undefined;
    let stream: PiProviderStream;
    let providerResult: ReturnType<PiProviderStream['result']>;
    lastCtx = ctx;
    try {
      stream = call(
        direct
          ? upstream
          : { ...upstream, baseUrl: getPiProxyBaseUrl(upstream.baseUrl, config.baseUrl) },
        context,
        {
          ...options,
          [capturedCall]: true,
          ...(direct ? {} : { headers }),
          async onPayload(payload, target) {
            if (!stopped && !callSettled) {
              if (!direct) {
                state.ready = await checkService(ctx);
                if (!state.ready) recoverService(ctx);
              }
              if (
                !stopped &&
                !callSettled &&
                payload &&
                typeof payload === 'object' &&
                !Array.isArray(payload)
              ) {
                if (journal && !journaled) {
                  journalBegin = (async () => {
                    try {
                      await journal.begin({
                        ...request,
                        request: payload as Record<string, unknown>,
                      });
                      journaled = true;
                    } catch (error) {
                      reportJournalWriteError(error);
                    }
                  })();
                  await journalBegin;
                }
                if (state.ready && !stopped && !callSettled) {
                  try {
                    const response = await localFetch(`${config.baseUrl}/api/pi/payload`, {
                      method: 'POST',
                      headers: { 'content-type': 'application/json' },
                      body: JSON.stringify({ sessionId, piRequestId: request.id, payload }),
                      signal: AbortSignal.timeout(1000),
                    });
                    await response.body?.cancel();
                  } catch {
                    // The original copy is optional and must not block the provider on failure.
                  }
                }
              }
            }
            const forwarded = await options?.onPayload?.(payload, {
              ...target,
              baseUrl: upstream.baseUrl,
            });
            if (direct && !stopped) reportBypass(request.id, 'service_not_ready');
            return forwarded;
          },
        },
      );
      providerResult = stream.result();
    } catch (error) {
      callSettled = true;
      // The call never returned a stream, so no reply file will ever appear for this archive.
      void Promise.resolve(journalBegin).finally(() => {
        if (journaled) void abandon(request.id, reasonOf(error));
        settleAttempt();
      });
      throw error;
    }
    const result = providerResult.then(
      async (assistant) => {
        callSettled = true;
        await journalBegin;
        if (journaled) {
          if (assistant?.role === 'assistant') {
            await finishAttempt(request.id, {
              thinkingLevel: options?.reasoning ?? 'off',
              ...assistant,
            });
          } else {
            // A settled call without an assistant message is finished too: waiting for the
            // owner to exit would keep its request body in the temp archive indefinitely.
            await abandon(request.id, 'no assistant message');
          }
        }
        return assistant;
      },
      async (error: unknown) => {
        callSettled = true;
        await journalBegin;
        if (journaled) await abandon(request.id, reasonOf(error));
        throw error;
      },
    );
    const settled = result.finally(settleAttempt);
    // Pi observes errors through the original stream; this handler keeps early rejection safe.
    void settled.catch(() => {});
    return {
      async *[Symbol.asyncIterator]() {
        let terminal: unknown;
        for await (const event of stream) {
          if (
            event &&
            typeof event === 'object' &&
            'type' in event &&
            (event.type === 'done' || event.type === 'error')
          )
            terminal = event;
          else yield event;
        }
        // Pi's outer stream can settle as soon as it sees the terminal event.
        await settled;
        if (terminal !== undefined) yield terminal;
      },
      result: () => settled,
    };
  };
  const routeModel = (model: PiExtensionModel | undefined, ctx: PiExtensionContext): void => {
    if (stopped || !model || !supportedApi(model.api)) return;
    const { modelRegistry } = ctx;
    const id = model.provider;
    const provider = modelRegistry.getProvider?.(id);
    if (!provider || providers.get(id)?.owned()) return;
    const legacy = modelRegistry.getRegisteredProviderConfig?.(id);
    // Native registration would discard legacy request-time headers and credentials.
    if (
      legacy &&
      (!modelRegistry.registerProvider ||
        !modelRegistry.unregisterProvider ||
        (legacy.api !== undefined && legacy.api !== model.api))
    )
      return;
    const wrap = (method: PiProviderCall): PiProviderCall => {
      const call = method.bind(provider);
      return (model, context, options) => {
        // Nested wrappers must preserve the outer request and its capture.
        if (options?.[capturedCall]) return call(model, context, options);
        if (supportedApi(model.api)) {
          const owner = options?.signal && turnOwners.get(options.signal);
          const captured = owner?.(call, model, context, options);
          if (captured) return captured;
          const local = !stopped && providerContext(ctx, options);
          if (local) return capture(call, ctx, local.session, model, context, options);
        }
        return call(upstreamModel(model), context, options);
      };
    };
    const streamSimple = wrap(provider.streamSimple);
    if (legacy) {
      const wrappedMeta = { active: true, original: legacy };
      const wrappedConfig = Object.assign(
        { ...legacy, api: model.api, streamSimple },
        { [wrappedOrigin]: wrappedMeta },
      );
      modelRegistry.registerProvider?.(id, wrappedConfig);
      const installed = modelRegistry.getRegisteredProviderConfig?.(id);
      providers.set(id, {
        owned: () => modelRegistry.getRegisteredProviderConfig?.(id) === installed,
        deactivate: () => {
          wrappedMeta.active = false;
        },
        restore: () => {
          wrappedMeta.active = false;
          let target: LegacyProviderConfig | undefined = legacy;
          while (target && typeof target === 'object' && wrappedOrigin in target) {
            const meta:
              | { active: boolean; original: LegacyProviderConfig | undefined }
              | undefined = (
              target as Record<
                symbol,
                { active: boolean; original: LegacyProviderConfig | undefined } | undefined
              >
            )[wrappedOrigin];
            if (!meta || meta.active) break;
            target = meta.original;
          }
          modelRegistry.unregisterProvider?.(id);
          if (target) modelRegistry.registerProvider?.(id, target);
        },
      });
      return;
    }
    const original = modelRegistry.getRegisteredNativeProvider?.(id);
    const wrappedMeta = { active: true, original };
    const installed = Object.assign(
      {
        ...provider,
        streamSimple,
        ...(provider.stream ? { stream: wrap(provider.stream) } : {}),
      },
      { [wrappedOrigin]: wrappedMeta },
    );
    pi.registerProvider(installed);
    providers.set(id, {
      owned: () =>
        (modelRegistry.getRegisteredNativeProvider
          ? modelRegistry.getRegisteredNativeProvider(id)
          : modelRegistry.getProvider?.(id)) === installed,
      deactivate: () => {
        wrappedMeta.active = false;
      },
      restore: () => {
        wrappedMeta.active = false;
        let target = original;
        while (target && typeof target === 'object' && wrappedOrigin in target) {
          const meta = (
            target as Record<symbol, { active: boolean; original: typeof original } | undefined>
          )[wrappedOrigin];
          if (!meta || meta.active) break;
          target = meta.original;
        }
        if (target) pi.registerProvider(target);
        else if (modelRegistry.unregisterProvider) modelRegistry.unregisterProvider(id);
        else pi.registerProvider(provider);
      },
    });
  };
  let lastModelPricesHash = '';
  let modelPricesSyncPending = false;
  const syncModelPrices = (ctx: PiExtensionContext | undefined): void => {
    if (stopped || !ready || !ctx || modelPricesSyncPending) return;
    const allModels = ctx.modelRegistry.getAll?.() ?? [];
    const priced: Array<{ provider: string; id: string; cost: PiExtensionModelCost }> = [];
    for (const model of allModels) {
      const id = typeof model.id === 'string' ? model.id.trim() : '';
      const provider = typeof model.provider === 'string' ? model.provider.trim() : '';
      const cost = model.cost;
      if (!id || !provider || !cost) continue;
      if (
        typeof cost.input !== 'number' ||
        typeof cost.output !== 'number' ||
        typeof cost.cacheRead !== 'number' ||
        typeof cost.cacheWrite !== 'number'
      )
        continue;
      if (cost.input <= 0 && cost.output <= 0 && cost.cacheRead <= 0 && cost.cacheWrite <= 0)
        continue;
      priced.push({ provider, id, cost });
    }
    if (!priced.length) return;
    priced.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
    const payload = JSON.stringify({ models: priced });
    const hash = createHash('sha256')
      .update(config.baseUrl)
      .update('\0')
      .update(payload)
      .digest('hex');
    if (hash === lastModelPricesHash) return;
    modelPricesSyncPending = true;
    void localFetch(`${config.baseUrl}/api/pi/model-prices`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
      signal: AbortSignal.timeout(3_000),
    })
      .then((res) => {
        if (res.ok) lastModelPricesHash = hash;
      })
      .catch(() => {})
      .finally(() => {
        modelPricesSyncPending = false;
      });
  };
  const routeModels = (ctx: PiExtensionContext, currentModel = ctx.model) => {
    routeModel(currentModel, ctx);
    for (const model of ctx.modelRegistry.getAll?.() ?? []) routeModel(model, ctx);
  };
  pi.on('session_shutdown', async (_event, ctx) => {
    if (stopped) return;
    applyReady(false, ctx);
    stopped = true;
    coord.members.delete(selfMember);
    if (attempts.size === 0) stopTransport();
    for (const state of attempts.values()) state.ready = false;
    let stopJournal: Promise<void> | undefined;
    if (sharedJournal && sharedMember) {
      sharedJournal.members.delete(sharedMember);
      if (sharedJournal.members.size === 0) {
        if (sharedJournal.timer) clearInterval(sharedJournal.timer);
        sharedJournal.timer = undefined;
        if (sharedJournals.get(coordKey) === sharedJournal) sharedJournals.delete(coordKey);
        sharedJournal.abort.abort();
        stopJournal = sharedJournal.journal.stop().catch(reportJournalError);
      }
    } else {
      if (replayTimer) clearInterval(replayTimer);
      replayAbort.abort();
      stopJournal = journal?.stop().catch(reportJournalError);
    }
    for (const registration of providers.values()) {
      if (registration.owned()) registration.restore();
      else registration.deactivate?.();
    }
    providers.clear();
    await stopJournal;
    await diagnostics.flush(500);
  });
  for (const event of [
    'message_end',
    'agent_settled',
    'before_agent_start',
    'session_tree',
    'session_compact',
    'thinking_level_select',
  ] as const)
    pi.on(event, (_event, ctx) => current.update(ctx));
  // Pi emits context before a conversation request reaches the shared provider.
  pi.on('context', (_event, ctx) => {
    const signal = ctx.signal;
    if (stopped || !signal) return;
    turnOwners.set(signal, (call, model, context, options) => {
      if (stopped) return undefined;
      const session = providerContext(ctx, options)?.session;
      return session ? capture(call, ctx, session, model, context, options) : undefined;
    });
  });
  pi.on('session_start', async (_event, ctx) => {
    lastCtx = ctx;
    routeModels(ctx);
    const available = await checkService(ctx);
    if (!available) recoverService(ctx);
    else {
      current.update(ctx);
      syncModelPrices(ctx);
    }
    if (stopped) return;
    if (sharedJournal) {
      const activeShared = sharedJournal;
      activeShared.timer ??= setInterval(() => {
        if (![...activeShared.members].some((member) => member.ready())) return;
        void activeShared.journal.replay().catch((error) => {
          const reporter = activeShared.members.values().next().value;
          reporter?.reportError(error);
        });
      }, 5_000).unref();
    } else if (journal && !replayTimer) {
      replayTimer = setInterval(replay, 5_000).unref();
    }
    replay();
  });
  pi.on('model_select', (event, ctx) => {
    current.update(ctx);
    routeModels(ctx, (event as { model?: PiExtensionModel }).model ?? ctx.model);
    syncModelPrices(ctx);
  });
  pi.registerCommand?.(
    'loom',
    createLoomCommand<PiExtensionContext>({
      baseUrl: config.baseUrl,
      dataDir: config.dataDir,
      isReady: () => ready && !stopped,
      setReady: (value, ctx) => {
        lastCtx = ctx;
        setReady(value, ctx);
      },
      find: options.command?.find ?? (() => findService(config.baseUrl, 1_500)),
      ensure: ensureFn,
      stop: options.command?.stop ?? (() => stopService(config)),
      onStarted: (ctx) => {
        current.update(ctx);
        syncModelPrices(ctx);
        replay();
      },
      openUrl: options.command?.openUrl,
      agentDir: options.command?.agentDir,
    }),
  );
}

export default function piExtension(pi: PiExtensionApi): void {
  createPiProxyExtension(pi);
}
