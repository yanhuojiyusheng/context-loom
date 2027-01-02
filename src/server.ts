import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import {
  type AntigravityCliRunner,
  createAntigravityHistoryAdapter,
} from './adapters/antigravity-adapter.ts';
import { type CodexCliRunner, createCodexHistoryAdapter } from './adapters/codex-adapter.ts';
import { createDshHistoryAdapter } from './adapters/dsh-adapter.ts';
import { createHermesHistoryAdapter, type HermesCliRunner } from './adapters/hermes-adapter.ts';
import {
  createOpenClawHistoryAdapter,
  type OpenClawCliRunner,
} from './adapters/openclaw-adapter.ts';
import {
  createOpenCodeHistoryAdapter,
  type OpenCodeCliRunner,
} from './adapters/opencode-adapter.ts';
import type { AgentHistoryAdapter } from './agent-history.ts';
import type { AgentDetectionOptions } from './agent-integrations.ts';
import { parseAgentId } from './agent-registry.ts';
import { AgentSyncManager } from './agent-sync.ts';
import { configuredAntigravityRoots } from './antigravity-history.ts';
import { AsyncStorage, defaultSlowStorageJobMs } from './async-storage.ts';
import { configuredCodexRoots } from './codex-history.ts';
import type { CrossEnvExtraRoots, CrossEnvRootAgent } from './context-edit-types.ts';
import { DetailService, isDetailCancelled } from './detail-service.ts';
import { DiagnosticLog, diagnosticError } from './diagnostic-log.ts';
import { configuredDshRoots } from './dsh-history.ts';
import { isGoogleInteractionsRequest } from './google-interactions.ts';
import { ensureHermesAuthToken } from './hermes-auth.ts';
import { configuredHermesRoots } from './hermes-history.ts';
import type { EncodeOptions } from './json-encode.ts';
import { configuredOpenClawRoots } from './openclaw-history.ts';
import { configuredOpenCodeRoots } from './opencode-history.ts';
import { piContextRequest } from './pi-current-context.ts';
import { configuredPiMaxFileBytes, piCurrentMaxBytes } from './pi-current-limits.ts';
import type { PiRecord } from './pi-history.ts';
import { PiPayloadStore } from './pi-payload.ts';
import { canonicalPiMessage } from './pi-reconstructed.ts';
import {
  PiJournalReplayError,
  type PiReplayRecord,
  PiRequestJournal,
  piRequestJournalMaxBytes,
} from './pi-request-journal.ts';
import { PiSync } from './pi-sync.ts';
import {
  missingThinking,
  needsThinkingBackfill,
  requestThinking,
  thinkingDigest,
} from './pi-thinking.ts';
import {
  decodeResponse,
  normalizeResponseMessages,
  object,
  requestContext,
  restoreReasoning,
} from './protocol.ts';
import {
  checkReadDeadline,
  defaultReadTimeoutMs,
  readScope,
  runRead,
  waitForRead,
  withoutReadDeadline,
} from './read-deadline.ts';
import { createAntigravityRoutes } from './server-antigravity-routes.ts';
import { createStaticAssetHandler } from './server-assets.ts';
import { ContextEditRuntimeCache, createEditRoutes } from './server-edit-routes.ts';
import { createHermesRoutes } from './server-hermes-routes.ts';
import { createHomeRoutes } from './server-home-routes.ts';
import {
  createRequestBodyReader,
  defaultOverviewTimeoutMs,
  errorReason,
  firstUserText,
  ID,
  isLocalhostHost,
  isRetryableReadError,
  json,
  jsonRead,
  requestMessages,
  serializeDetailFrame,
  writeDetailFrame,
} from './server-http.ts';
import { createOpenClawRoutes } from './server-openclaw-routes.ts';
import { type CleanupActivity, createPiRoutes } from './server-pi-routes.ts';
import { createProxyHandler } from './server-proxy.ts';
import { projectRoot } from './service.ts';
import type { PiReplayOutcome } from './storage.ts';
import { WriteQueue, type WriteQueueOptions } from './write-queue.ts';
import type { CrossEnvDetectionOptions } from './wsl-bridge.ts';

export { firstUserText, isLocalhostHost };

export function createLoomServer({
  dataDir,
  storage = new AsyncStorage(join(dataDir, 'loom.sqlite')),
  queueOptions,
  piRoots,
  dshRoots,
  hermesRoots,
  hermesCliRunner,
  opencodeRoots,
  opencodeCliRunner,
  codexRoots,
  codexCliRunner,
  openclawRoots,
  openclawCliRunner,
  antigravityRoots,
  antigravityCliRunner,
  agentAdapters,
  piStorageFormat = 'requests',
  requestBodyTimeoutMs = 120_000,
  readTimeoutMs = defaultReadTimeoutMs,
  overviewTimeoutMs = defaultOverviewTimeoutMs,
  piUploadMaxBytes = Math.max(piCurrentMaxBytes, piRequestJournalMaxBytes),
  piMaxFileBytes = configuredPiMaxFileBytes(),
  webRoot = projectRoot,
  encode,
  agentDetection,
  crossEnvDetection,
  hermesAuthToken,
  apiAuthToken,
  piCurrentNow,
  autoCompactDelayMs = 15_000,
  autoCompactIntervalMs = 400,
  slowStorageJobMs = defaultSlowStorageJobMs,
}: {
  dataDir: string;
  storage?: AsyncStorage;
  queueOptions?: WriteQueueOptions;
  piRoots?: string[];
  dshRoots?: string[];
  hermesRoots?: string[];
  /** Optional Hermes CLI runner override for deferred Trash purge (primarily for tests). */
  hermesCliRunner?: HermesCliRunner;
  opencodeRoots?: string[];
  /** Optional OpenCode CLI runner override for deferred Trash purge (primarily for tests). */
  opencodeCliRunner?: OpenCodeCliRunner;
  codexRoots?: string[];
  /** Optional Codex CLI runner override for deferred Trash purge (primarily for tests). */
  codexCliRunner?: CodexCliRunner;
  openclawRoots?: string[];
  /** Optional OpenClaw CLI runner override for deferred Trash purge (primarily for tests). */
  openclawCliRunner?: OpenClawCliRunner;
  antigravityRoots?: string[];
  /** Optional Antigravity CLI runner override for deferred Trash purge (primarily for tests). */
  antigravityCliRunner?: AntigravityCliRunner;
  /** Additional local history adapters registered alongside the built-in DSH/Hermes/OpenCode/Codex/OpenClaw/Antigravity adapters. */
  agentAdapters?: readonly AgentHistoryAdapter[];
  /** Compatibility mode for legacy entry-level APIs; normal sync stores requests. */
  piStorageFormat?: 'requests' | 'entries';
  requestBodyTimeoutMs?: number;
  readTimeoutMs?: number;
  /** Independent deadline for background full-database overview refreshes. */
  overviewTimeoutMs?: number;
  piUploadMaxBytes?: number;
  piMaxFileBytes?: number;
  webRoot?: string;
  /** Slice sizes for read-response encoding; tests inject a yield to observe hand-offs. */
  encode?: EncodeOptions;
  /** Optional overrides for host agent detection/toggling (primarily for tests). */
  agentDetection?: AgentDetectionOptions;
  /** Optional overrides for cross-environment (Windows / WSL) detection (primarily for tests). */
  crossEnvDetection?: CrossEnvDetectionOptions;
  /** Optional explicit Hermes pairing secret (defaults to `<dataDir>/.hermes-auth-token` or `LOOM_AUTH_TOKEN`). */
  hermesAuthToken?: string;
  /**
   * Optional opt-in global bearer token protecting local `/api/*` endpoints against untrusted
   * local processes (also enabled automatically when `LOOM_REQUIRE_AUTH=1` using `LOOM_AUTH_TOKEN`
   * or the persisted local auth token).
   */
  apiAuthToken?: string;
  /** Optional monotonic clock override for PiCurrentBroker (primarily for deterministic tests). */
  piCurrentNow?: () => number;
  /** Initial delay before automatic background lossless compaction starts (default 15s). */
  autoCompactDelayMs?: number;
  /** Yield interval between background compaction slices (default 400ms). */
  autoCompactIntervalMs?: number;
  /** Writer job duration (ms) above which a `slow_storage_job` diagnostic is logged (default 5s). */
  slowStorageJobMs?: number;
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
  const resolvedDshRoots = dshRoots ?? configuredDshRoots();
  const resolvedHermesRoots = hermesRoots ?? configuredHermesRoots();
  const resolvedOpenCodeRoots = opencodeRoots ?? configuredOpenCodeRoots();
  const resolvedCodexRoots = codexRoots ?? configuredCodexRoots();
  const resolvedOpenClawRoots = openclawRoots ?? configuredOpenClawRoots();
  const resolvedAntigravityRoots = antigravityRoots ?? configuredAntigravityRoots();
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
  const sync = new PiSync(storage, {
    roots,
    storageFormat: piStorageFormat,
    maxFileBytes: piMaxFileBytes,
    onWarning: (message) => warn(message),
  });
  let onAgentSynced: (() => void) | undefined;
  let shuttingDown = false;
  let onAntigravityHookSync: ((sessionId: string) => void) | undefined;
  const antigravityRoutes = createAntigravityRoutes({
    dataDir,
    onHookSync: (sessionId) => onAntigravityHookSync?.(sessionId),
    isShuttingDown: () => shuttingDown,
  });
  const adapters: AgentHistoryAdapter[] = [
    createDshHistoryAdapter({ roots: resolvedDshRoots }),
    createHermesHistoryAdapter({
      roots: resolvedHermesRoots,
      ...(hermesCliRunner ? { cliRunner: hermesCliRunner } : {}),
    }),
    createOpenCodeHistoryAdapter({
      roots: resolvedOpenCodeRoots,
      ...(opencodeCliRunner ? { cliRunner: opencodeCliRunner } : {}),
    }),
    createCodexHistoryAdapter({
      roots: resolvedCodexRoots,
      ...(codexCliRunner ? { cliRunner: codexCliRunner } : {}),
    }),
    createOpenClawHistoryAdapter({
      roots: resolvedOpenClawRoots,
      ...(openclawCliRunner ? { cliRunner: openclawCliRunner } : {}),
    }),
    createAntigravityHistoryAdapter({
      roots: resolvedAntigravityRoots,
      cwdLookup: antigravityRoutes.lookupCwd,
      ...(antigravityCliRunner ? { cliRunner: antigravityCliRunner } : {}),
    }),
    ...(agentAdapters ?? []),
  ];
  const agentSync = new AgentSyncManager(storage, {
    adapters,
    onWarning: (message) => warn(message),
    onSynced: () => onAgentSynced?.(),
  });
  const basePiRoots = [...roots];
  const baseAgentRoots: Record<Exclude<CrossEnvRootAgent, 'pi'>, string[]> = {
    dsh: [...resolvedDshRoots],
    codex: [...resolvedCodexRoots],
    openclaw: [...resolvedOpenClawRoots],
    antigravity: [...resolvedAntigravityRoots],
  };
  const mergeUniqueRoots = (base: readonly string[], extra: readonly string[] | undefined) => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const entry of [...base, ...(extra ?? [])]) {
      const normalized = entry.trim();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
    }
    return out;
  };
  const applyCrossEnvExtraRoots = (
    extraRoots: CrossEnvExtraRoots,
    options: { scanChanged?: boolean } = {},
  ): CrossEnvRootAgent[] => {
    const changed: CrossEnvRootAgent[] = [];
    const prevPi = sync.getRoots();
    const nextPi = mergeUniqueRoots(basePiRoots, extraRoots.pi);
    if (prevPi.length !== nextPi.length || prevPi.some((v, i) => v !== nextPi[i])) {
      sync.setRoots(nextPi);
      changed.push('pi');
    }
    for (const agent of ['dsh', 'codex', 'openclaw', 'antigravity'] as const) {
      const prev = agentSync.adapter(agent)?.roots ?? [];
      const next = mergeUniqueRoots(baseAgentRoots[agent], extraRoots[agent]);
      if (prev.length !== next.length || prev.some((v, i) => v !== next[i])) {
        agentSync.setAgentRoots(agent, next);
        if (agent === 'dsh') {
          resolvedDshRoots.splice(0, resolvedDshRoots.length, ...next);
        }
        changed.push(agent);
      }
    }
    if (options.scanChanged && syncStarted && !shuttingDown) {
      for (const agent of changed) {
        if (agent === 'pi') {
          void sync.scan().catch((error) => warnError('Pi cross-env sync failed', error));
        } else {
          void agentSync
            .scanAgent(agent)
            .catch((error) => warnError(`Cross-env sync (${agent}) failed`, error));
        }
      }
    }
    return changed;
  };
  const hydrateCrossEnvRoots = async (scanChanged: boolean): Promise<void> => {
    try {
      const settings = await storage.getLoomSettings();
      if (Object.keys(settings.crossEnv.extraRoots).length > 0) {
        applyCrossEnvExtraRoots(settings.crossEnv.extraRoots, { scanChanged });
      }
    } catch {
      // Non-fatal: startup continues with base roots if settings are temporarily unavailable.
    }
  };
  onAntigravityHookSync = (sessionId) => {
    void agentSync
      .scanAgent('antigravity', { sessionId, force: true })
      .catch((error) => warnError('Antigravity hook sync failed', error));
  };
  let piMutation = false;
  let syncStarted = false;
  const sessionRequests = new Map<string, number>();
  // Shared with the storage worker: 0 accepts arrivals, 1 cancels cleanup, 2 seals commit.
  let cleanupActivity: CleanupActivity | undefined;
  const warnError = (message: string, error: unknown) => {
    const details = diagnosticError(error);
    const printed = Object.keys(details).length ? `${message} ${JSON.stringify(details)}` : message;
    warn(`${message}: ${errorReason(error)}`, printed);
  };
  const active = new Set<string>();
  const serveStaticAsset = createStaticAssetHandler({
    webRoot,
    warn: (message) => warn(message),
    clearWarning: (message) => {
      warnings.delete(message);
    },
  });
  let storageError: string | null = null;
  let missing = 0;
  // Bounded correlation state for reconciling failed live Pi writes once offline replay saves them.
  const maxTrackedPiReplays = 4096;
  const missingPiRequests = new Map<string, { count: number; warnings: string[] }>();
  const replayedPiRequests = new Set<string>();
  const reconcilePiReplay = (piRequestId: string) => {
    if (!replayedPiRequests.has(piRequestId)) {
      if (replayedPiRequests.size >= maxTrackedPiReplays) {
        const oldest = replayedPiRequests.values().next().value;
        if (oldest !== undefined) replayedPiRequests.delete(oldest);
      }
      replayedPiRequests.add(piRequestId);
    }
    const tracked = missingPiRequests.get(piRequestId);
    if (!tracked) return;
    missingPiRequests.delete(piRequestId);
    missing = Math.max(0, missing - tracked.count);
    for (const message of tracked.warnings) warnings.delete(message);
    if (missing === 0) storageError = null;
  };
  const queue = new WriteQueue(storage, queueOptions);
  const diagnosticPath = join(resolve(dataDir), 'recording.jsonl');
  const log = new DiagnosticLog(diagnosticPath);
  storage.setSlowJobObserver?.((job) => {
    log.writeDiagnostic({
      event: 'slow_storage_job',
      reason: job.outcome,
      method: job.method,
      priority: job.priority,
      elapsedMs: job.elapsedMs,
    });
  }, slowStorageJobMs);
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
    if (outcome.kind === 'saved' || (outcome.kind === 'existing' && outcome.complete))
      reconcilePiReplay(record.id);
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
        warnError('Pi offline spool replay failed; files kept', error);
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
    if (changed > 0)
      console.error(
        `[loom] Backfilled ${changed} session-less audit request(s) into their target sessions.`,
      );
  })().catch((error) => {
    // 存储本身打不开时另有「记录失败」告警，这里只在存储正常时报告归属出错。
    void storage
      .waitUntilReady()
      .then(() => warnError('Audit request attribution failed', error))
      .catch(() => {});
  });
  const payloads = new PiPayloadStore(join(dataDir, 'pi-payloads'), storage);
  const readRequestBody = createRequestBodyReader(requestBodyTimeoutMs);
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
  const failed = (id: string, error: unknown, piRequestId?: string) => {
    if (piRequestId && replayedPiRequests.has(piRequestId)) return;
    missing++;
    storageError = String(error);
    const message = `Record failed: ${id} (${errorReason(error)}); model traffic continues, disk history may be missing.`;
    warn(message, false);
    if (piRequestId) {
      const existing = missingPiRequests.get(piRequestId);
      if (existing) {
        existing.count++;
        existing.warnings.push(message);
      } else {
        if (missingPiRequests.size >= maxTrackedPiReplays) {
          const oldest = missingPiRequests.keys().next().value;
          if (oldest !== undefined) missingPiRequests.delete(oldest);
        }
        missingPiRequests.set(piRequestId, { count: 1, warnings: [message] });
      }
    }
  };
  const displayState = (id: string, state: string, error: string | null) =>
    state === 'in_progress' && !active.has(id)
      ? { state: 'interrupted', error: 'Response record not yet written or missing' }
      : { state, error };
  const piRoutes = createPiRoutes({
    storage,
    sync,
    agentSync,
    details,
    payloads,
    log,
    roots,
    piUploadMaxBytes,
    piMaxFileBytes,
    ...(piCurrentNow ? { piCurrentNow } : {}),
    requestBodyTimeoutMs,
    readRequestBody,
    sendJson,
    warnError,
    replayRecord,
    sessionRequests,
    onModelPricesChanged: () => homeRoutes.invalidateHomeCosts(),
    setCleanupActivity: (activity) => {
      cleanupActivity = activity;
    },
    isShuttingDown: () => shuttingDown,
    isPiMutation: () => piMutation,
    setPiMutation: (next) => {
      piMutation = next;
    },
    isSyncStarted: () => syncStarted,
  });
  const contextEditCache = new ContextEditRuntimeCache(storage);
  let resolvedHermesAuthToken: string;
  if (hermesAuthToken) {
    resolvedHermesAuthToken = hermesAuthToken;
  } else {
    try {
      resolvedHermesAuthToken = ensureHermesAuthToken(dataDir);
    } catch {
      // Unwritable dataDir must never crash server creation or leak background workers;
      // fall back to an ephemeral in-memory secret (fail-closed for unpaired Hermes clients).
      resolvedHermesAuthToken = randomBytes(32).toString('hex');
    }
  }
  const requireGlobalAuth =
    process.env.LOOM_REQUIRE_AUTH === '1' ||
    process.env.LOOM_REQUIRE_AUTH?.toLowerCase() === 'true';
  const resolvedApiAuthToken =
    apiAuthToken?.trim() ||
    (requireGlobalAuth ? process.env.LOOM_AUTH_TOKEN?.trim() || resolvedHermesAuthToken : '');
  const expectedApiTokenDigest = resolvedApiAuthToken
    ? createHash('sha256').update(resolvedApiAuthToken).digest()
    : null;
  const hasValidApiAuth = (req: IncomingMessage): boolean => {
    if (!expectedApiTokenDigest) return true;
    const authHeader =
      typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const headerToken =
      typeof req.headers['x-loom-auth-token'] === 'string'
        ? req.headers['x-loom-auth-token'].trim()
        : '';
    const candidate = bearer || headerToken;
    if (!candidate) return false;
    const actualDigest = createHash('sha256').update(candidate).digest();
    return timingSafeEqual(actualDigest, expectedApiTokenDigest);
  };
  const hermesRoutes = createHermesRoutes({
    queue,
    contextEdits: contextEditCache,
    hermesAuthToken: resolvedHermesAuthToken,
    log,
    failed,
    warnError,
    isShuttingDown: () => shuttingDown,
  });
  const openclawRoutes = createOpenClawRoutes({
    queue,
    contextEdits: contextEditCache,
    log,
    failed,
    warnError,
    isShuttingDown: () => shuttingDown,
  });
  const homeRoutes = createHomeRoutes({
    storage,
    sync,
    agentSync,
    dataDir,
    roots,
    dshRoots: resolvedDshRoots,
    readTimeoutMs,
    overviewTimeoutMs,
    readRequestBody,
    sendJson,
    warnError,
    displayState,
    isPiSessionActive: (sessionId) =>
      sessionRequests.has(sessionId) || piRoutes.hasLivePiClient(sessionId),
    isDshSessionActive: (sessionId) => sessionRequests.has(sessionId),
    isAgentSessionActive: (sessionId) =>
      sessionRequests.has(sessionId) ||
      hermesRoutes.isHermesSessionActive(sessionId) ||
      openclawRoutes.isOpenClawSessionActive(sessionId) ||
      antigravityRoutes.isAntigravitySessionActive(sessionId),
    isShuttingDown: () => shuttingDown,
    isPiMutation: () => piMutation,
    setPiMutation: (next) => {
      piMutation = next;
    },
    isSyncStarted: () => syncStarted,
  });
  onAgentSynced = () => homeRoutes.invalidateHomeCosts();
  const resolvedAgentDetection: AgentDetectionOptions = {
    dataDir: resolve(dataDir),
    hermesAuthToken: resolvedHermesAuthToken,
    ...agentDetection,
  };
  const handleEditRoutes = createEditRoutes({
    storage,
    cache: contextEditCache,
    dataDir,
    roots,
    dshRoots: resolvedDshRoots,
    agentRoots: agentSync.rootsByAgent(),
    getRoots: () => sync.getRoots(),
    getDshRoots: () => [...(agentSync.adapter('dsh')?.roots ?? resolvedDshRoots)],
    getAgentRoots: () => agentSync.rootsByAgent(),
    onSettingsUpdated: (settings) => {
      applyCrossEnvExtraRoots(settings.crossEnv.extraRoots, { scanChanged: true });
    },
    readRequestBody,
    sendJson,
    readCurrentRequest: piRoutes.readCurrentRequest,
    agentDetection: resolvedAgentDetection,
    ...(crossEnvDetection ? { crossEnvDetection } : {}),
  });
  const proxyHandler = createProxyHandler({
    storage,
    sync,
    queue,
    details,
    payloads,
    contextEdits: contextEditCache,
    log,
    active,
    sessionRequests,
    readRequestBody,
    failed,
    warnError,
    getCleanupActivity: () => cleanupActivity,
    isShuttingDown: () => shuttingDown,
  });
  const load = async (id: string) => {
    const row = await storage.getDetail(id);
    if (!row) return undefined;
    const response = object(row.response);
    const restored = restoreReasoning(response.messages, response.raw);
    const derived = row.summary.source === 'pi-history';
    const offline = row.summary.source === 'pi-offline';
    const messages = normalizeResponseMessages(restored ?? response.messages);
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
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const signal = readScope.getStore();
    const wait = <T>(promise: Promise<T>): Promise<T> =>
      signal ? waitForRead(promise, signal) : promise;
    try {
      const host = req.headers.host ?? '';
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      const secFetchSite =
        typeof req.headers['sec-fetch-site'] === 'string'
          ? req.headers['sec-fetch-site'].trim().toLowerCase()
          : '';
      const secFetchMode =
        typeof req.headers['sec-fetch-mode'] === 'string'
          ? req.headers['sec-fetch-mode'].trim().toLowerCase()
          : '';
      const secFetchDest =
        typeof req.headers['sec-fetch-dest'] === 'string'
          ? req.headers['sec-fetch-dest'].trim().toLowerCase()
          : '';
      const isApiOrProxy = path.startsWith('/api/') || path.startsWith('/proxy/');
      const blockedBrowserCrossSite =
        isApiOrProxy &&
        secFetchSite !== '' &&
        secFetchSite !== 'same-origin' &&
        secFetchSite !== 'none';
      const blockedBrowserProxyFetch =
        path.startsWith('/proxy/') &&
        (secFetchMode === 'navigate' ||
          secFetchMode === 'no-cors' ||
          (secFetchDest !== '' && secFetchDest !== 'empty'));
      if (
        !isLocalhostHost(host) ||
        (req.headers.origin && req.headers.origin !== `http://${host}`) ||
        blockedBrowserCrossSite ||
        blockedBrowserProxyFetch
      ) {
        json(res, 403, { error: 'Only same-origin localhost access is allowed' });
        return;
      }
      if (path.startsWith('/proxy/')) {
        await proxyHandler.handle(req, res, host, path);
        return;
      }
      if (
        expectedApiTokenDigest &&
        path.startsWith('/api/') &&
        path !== '/api/status' &&
        path !== '/api/health' &&
        !path.startsWith('/api/agents/hermes/') &&
        !hasValidApiAuth(req)
      ) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="context-loom"');
        json(res, 401, { error: 'Authentication required' });
        return;
      }
      if (await serveStaticAsset(req, res, path, signal)) return;
      if (req.method === 'GET' && path === '/api/status') {
        json(res, 200, {
          service: 'context-loom',
          protocolVersion: 1,
          capabilities: [
            'pi-session-sync-v1',
            'dsh-session-sync-v1',
            'agent-session-sync-v1',
            'hermes-ingest-v1',
            'hermes-auth-v1',
            'openclaw-ingest-v1',
            'antigravity-hook-v1',
            'context-edit-v1',
          ],
          pid: process.pid,
          dataDir: resolve(dataDir),
          warnings: [...warnings].map(
            ([message, entry]) =>
              `${entry.firstAt} ${message}${entry.count > 1 ? ` (${entry.count} total; latest ${entry.lastAt})` : ''}`,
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
      if (req.method === 'POST' && path === '/api/status/warnings/clear') {
        warnings.clear();
        warningsOmitted = 0;
        json(res, 200, { cleared: true });
        return;
      }
      if (path === '/api/sync') {
        if (req.method === 'GET') {
          const piState = (await wait(storage.getPiSyncState())) ?? {
            phase: 'idle',
            completed: 0,
            failed: 0,
            error: null,
          };
          json(res, 200, {
            pi: piState,
            agents: agentSync.status().agents,
          });
          return;
        }
        if (req.method === 'POST') {
          if (shuttingDown) {
            json(res, 503, { error: 'Context Loom is stopping', retry: true });
            return;
          }
          const rawBody = await readRequestBody(req, res, 4096, 'Request too large');
          if (!rawBody) return;
          const text = rawBody.toString('utf8').trim();
          let requestedAgent: ReturnType<typeof parseAgentId> | 'all' = 'all';
          let sessionId: string | undefined;
          let force = true;
          if (text) {
            try {
              const parsed = object(JSON.parse(text));
              if (parsed.agent !== undefined) {
                if (parsed.agent === 'all') {
                  requestedAgent = 'all';
                } else {
                  const agent = parseAgentId(parsed.agent);
                  if (!agent) throw new Error('Unknown agent');
                  requestedAgent = agent;
                }
              }
              if (parsed.sessionId !== undefined) {
                if (typeof parsed.sessionId !== 'string' || !parsed.sessionId.trim()) {
                  throw new Error('Invalid sessionId');
                }
                sessionId = parsed.sessionId.trim();
              }
              if (typeof parsed.force === 'boolean') force = parsed.force;
            } catch {
              json(res, 400, { error: 'Invalid sync request' });
              return;
            }
          }
          if (requestedAgent === 'pi') {
            if (piMutation) {
              json(res, 409, { error: 'Session operation in progress' });
              return;
            }
            void sync.scan('all').catch((error) => warnError('Pi sync failed', error));
            json(res, 200, {
              ok: true,
              pi: (await wait(storage.getPiSyncState())) ?? { phase: 'scanning' },
            });
            return;
          }
          if (requestedAgent === 'all') {
            if (!piMutation) {
              void sync.scan('all').catch((error) => warnError('Pi sync failed', error));
            }
            const agents = await agentSync.scan({
              ...(sessionId !== undefined ? { sessionId } : {}),
              force,
            });
            json(res, 200, { ok: true, agents });
            return;
          }
          const state = await agentSync.scanAgent(requestedAgent, {
            ...(sessionId !== undefined ? { sessionId } : {}),
            force,
          });
          json(res, 200, {
            ok: true,
            agent: requestedAgent,
            state,
            agents: agentSync.status().agents,
          });
          return;
        }
        json(res, 405, { error: 'Method not allowed' });
        return;
      }
      if (path === '/api/dsh/sync') {
        if (req.method === 'GET') {
          json(res, 200, agentSync.statusFor('dsh'));
          return;
        }
        if (req.method === 'POST') {
          if (shuttingDown) {
            json(res, 503, { error: 'Context Loom is stopping', retry: true });
            return;
          }
          const state = await agentSync.scanAgent('dsh', { force: true });
          json(res, 200, { ok: true, ...state });
          return;
        }
        json(res, 405, { error: 'Method not allowed' });
        return;
      }
      if (await hermesRoutes.handle(req, res, path, readRequestBody)) return;
      if (await openclawRoutes.handle(req, res, path, readRequestBody)) return;
      if (await antigravityRoutes.handle(req, res, path, readRequestBody)) return;
      if (await piRoutes.handle(req, res, path, signal)) return;
      if (await handleEditRoutes(req, res, path, host, signal)) return;
      if (await homeRoutes.handle(req, res, path)) return;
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
        const records = (
          await storage.list(session === null ? undefined : [session], false, undefined, true)
        ).map((row) => ({
          id: row.id,
          sessionId: row.sessionId,
          branchId: row.branchId,
          createdAt: row.createdAt,
          question: row.question ?? null,
          ...row.summary,
          ...displayState(row.id, row.status, row.error),
        }));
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
      await proxyHandler.handle(req, res, host, path);
    } catch (error) {
      // Node rejects the body iterator with ECONNRESET when the client disconnects mid-upload.
      if (!req.complete && req.aborted && (error as NodeJS.ErrnoException)?.code === 'ECONNRESET')
        return;
      checkReadDeadline();
      if (signal && isRetryableReadError(error)) throw error;
      warnError('Request handling or storage read failed', error);
      if (!res.headersSent) json(res, 500, { error: 'Local request or storage failure' });
      else res.destroy();
    }
  };
  const server = createServer(async (req, res) => {
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    if (req.method !== 'GET' || pathname.startsWith('/proxy/')) {
      await withoutReadDeadline(() => handle(req, res));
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
  server.once('listening', () => {
    void replayOffline();
    homeRoutes.startTrashCleanup();
  });
  let autoCompactTimer: ReturnType<typeof setTimeout> | undefined;
  let autoCompactPending: Promise<void> | undefined;
  let autoCompactRunning = false;
  let autoCompactResponseObjectId = 0;
  let autoCompactSummaryRowId = 0;
  let autoCompactStats = {
    recompressedResponses: 0,
    removedChunks: 0,
    deduplicatedSummaries: 0,
    reclaimedPages: 0,
    droppedIndex: false,
  };
  const scheduleAutoCompact = (delayMs: number) => {
    if (shuttingDown || !autoCompactRunning || autoCompactTimer || autoCompactPending) return;
    autoCompactTimer = setTimeout(() => {
      autoCompactTimer = undefined;
      if (shuttingDown || !autoCompactRunning) return;
      // Yield immediately to active live proxy traffic so background compaction never competes
      // with concurrent model requests for the SQLite writer thread.
      if (active.size > 0) {
        scheduleAutoCompact(Math.max(2_000, autoCompactIntervalMs * 5));
        return;
      }
      let nextDelayMs: number | undefined;
      autoCompactPending = storage
        .compactStep({
          afterResponseObjectId: autoCompactResponseObjectId,
          afterSummaryRowId: autoCompactSummaryRowId,
        })
        .then((step) => {
          autoCompactResponseObjectId = step.nextResponseObjectId;
          autoCompactSummaryRowId = step.nextSummaryRowId;
          autoCompactStats.recompressedResponses += step.recompressedResponses;
          autoCompactStats.removedChunks += step.removedChunks;
          autoCompactStats.deduplicatedSummaries += step.deduplicatedSummaries;
          autoCompactStats.reclaimedPages += step.reclaimedPages;
          if (step.droppedIndex) autoCompactStats.droppedIndex = true;
          if (step.done) {
            autoCompactRunning = false;
            if (
              autoCompactStats.recompressedResponses > 0 ||
              autoCompactStats.deduplicatedSummaries > 0 ||
              autoCompactStats.reclaimedPages > 0 ||
              autoCompactStats.droppedIndex
            ) {
              console.log(
                `[loom] Background lossless compaction complete: ${autoCompactStats.recompressedResponses} responses recompressed (${autoCompactStats.removedChunks} chunks removed), ${autoCompactStats.deduplicatedSummaries} summaries deduplicated, ${autoCompactStats.reclaimedPages} pages reclaimed.`,
              );
            }
          } else {
            nextDelayMs = autoCompactIntervalMs;
          }
        })
        .catch(() => {
          // Transient busy lock or read-only/closing storage: back off quietly without affecting traffic.
          if (!shuttingDown && autoCompactRunning) {
            nextDelayMs = Math.max(5_000, autoCompactIntervalMs * 10);
          }
        })
        .finally(() => {
          autoCompactPending = undefined;
          if (nextDelayMs !== undefined) scheduleAutoCompact(nextDelayMs);
        });
    }, delayMs).unref();
  };

  let backgroundStopped: Promise<PromiseSettledResult<unknown>[]> | undefined;
  const stopBackground = () => {
    if (backgroundStopped) return backgroundStopped;
    syncStarted = false;
    clearInterval(offlineTimer);
    shuttingDown = true;
    autoCompactRunning = false;
    if (autoCompactTimer) {
      clearTimeout(autoCompactTimer);
      autoCompactTimer = undefined;
    }
    antigravityRoutes.stop();
    const homeStopped = homeRoutes.stop();
    backgroundStopped = Promise.allSettled([
      offlineJournal.stop(),
      offlinePending,
      autoCompactPending,
      ...homeStopped,
      auditBackfill,
      sync.stop(),
      agentSync.stop(),
    ]);
    return backgroundStopped;
  };
  return Object.assign(server, {
    hermesAuthToken: resolvedHermesAuthToken,
    ready: () => storage.waitUntilReady(),
    startSync: () => {
      syncStarted = true;
      sync.start();
      agentSync.start();
      void hydrateCrossEnvRoots(true);
    },
    startOfflineReplay: () => {
      void replayOffline();
    },
    startTrashCleanup: homeRoutes.startTrashCleanup,
    startAutoCompact: () => {
      if (process.env.LOOM_AUTO_COMPACT === '0' || shuttingDown || autoCompactRunning) return;
      autoCompactRunning = true;
      autoCompactResponseObjectId = 0;
      autoCompactSummaryRowId = 0;
      autoCompactStats = {
        recompressedResponses: 0,
        removedChunks: 0,
        deduplicatedSummaries: 0,
        reclaimedPages: 0,
        droppedIndex: false,
      };
      scheduleAutoCompact(autoCompactDelayMs);
    },
    beginShutdown: () => {
      void stopBackground();
    },
    interruptResponses: () => {
      proxyHandler.interruptResponses();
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
        while (proxyHandler.pendingFinishes.size) {
          await raceBudget(
            Promise.allSettled([...proxyHandler.pendingFinishes]),
            'Pending response decode',
          );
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
          warn('Storage queue drain timed out; records may be missing.');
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
      proxyHandler.destroyAgents();
      await log.flush();
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'Loom shutdown failed');
    },
  });
}
