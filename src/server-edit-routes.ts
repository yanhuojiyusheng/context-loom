import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  type AgentDetectionOptions,
  type AgentId,
  AgentToggleError,
  detectAgentIntegrations,
  pairHermesIntegration,
  setHermesContextEdit,
  type ToggleAgentRequest,
  toggleAgentIntegration,
} from './agent-integrations.ts';
import type { AsyncStorage } from './async-storage.ts';
import {
  type ContextEditPlan,
  type ContextPreset,
  createResponsesToolCallAliasResolver,
  type LoomSettings,
  needsApplyBaselineResolution,
  previewContextEdit,
  type ResponsesToolCallAliasResolver,
  resolveEditBaselineSource,
  type SessionContextEditState,
  usesGroupedResponsesDraft,
} from './context-edit.ts';
import {
  isOpenAiResponsesRequestPayload,
  object,
  requestContext,
  restoreResponsesMessageSemantics,
} from './protocol.ts';
import { compareContextText } from './request-diff.ts';
import { copyResponsesMessageKind, isResponsesUnknownInputMessage } from './responses.ts';
import { projectRoot } from './runtime-paths.ts';
import { ID, json, type RequestBodyReader } from './server-http.ts';
import { storageReport } from './storage-space.ts';
import {
  CROSS_ENV_AGENT_IDS,
  type CrossEnvAgentId,
  type CrossEnvDetectionOptions,
  detectCrossEnvIntegrations,
  toggleCrossEnvLiveIntegration,
} from './wsl-bridge.ts';

function readPackageVersion(): string {
  try {
    const raw = readFileSync(join(projectRoot, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim()
      ? parsed.version.trim()
      : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const packageVersion = readPackageVersion();

function safeStorageSummary(dataDir: string) {
  try {
    const report = storageReport(dataDir);
    return {
      databaseBytes: report.bytes.database,
      walBytes: report.bytes.companions,
      backupBytes: report.bytes.backups + report.bytes.migrationArtifacts,
      logBytes: report.bytes.logs,
      otherBytes: report.bytes.other,
      totalBytes: report.total,
      backupCount: report.backups.length,
    };
  } catch {
    return undefined;
  }
}

export type CachedProxyEdit = {
  state: SessionContextEditState;
  settings: LoomSettings;
  presets: ContextPreset[];
};

export type ProxyEditLookup =
  | { kind: 'ok'; cached?: CachedProxyEdit }
  | { kind: 'skipped'; skippedReason?: string; error?: string };

const lookupTimeout = Symbol('lookupTimeout');

/**
 * Lightweight in-memory cache of active context-edit state on the proxy hot path.
 * Bounded to 256 sessions and invalidated synchronously on any edit/settings mutation.
 */
export class ContextEditRuntimeCache {
  private readonly storage: AsyncStorage;
  private readonly sessions = new Map<string, CachedProxyEdit>();
  private readonly maxEntries = 256;
  private epoch = 0;
  private readonly sessionEpochs = new Map<string, number>();

  constructor(storage: AsyncStorage) {
    this.storage = storage;
  }

  async lookupForProxy(sessionId: string): Promise<ProxyEditLookup> {
    const cached = this.sessions.get(sessionId);
    if (cached) return { kind: 'ok', cached };
    const epoch = this.epoch;
    const sessionEpoch = this.sessionEpochs.get(sessionId) ?? 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const value = await Promise.race([
        this.storage.getActiveContextEditForProxy(sessionId),
        new Promise<typeof lookupTimeout>((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout(lookupTimeout), 500);
          timer.unref();
        }),
      ]);
      if (value === lookupTimeout) {
        return {
          kind: 'skipped',
          skippedReason: 'Context edit lookup timed out after 500ms',
        };
      }
      // Any invalidation of this session (or all sessions) while the storage read was in
      // flight makes its result stale; unrelated session invalidations must not drop it.
      if (epoch !== this.epoch || sessionEpoch !== (this.sessionEpochs.get(sessionId) ?? 0)) {
        return { kind: 'skipped', skippedReason: 'context edit changed during lookup' };
      }
      if (!value) return { kind: 'ok' };
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, value);
      while (this.sessions.size > this.maxEntries) {
        const oldest = this.sessions.keys().next().value;
        if (oldest === undefined) break;
        this.sessions.delete(oldest);
      }
      return { kind: 'ok', cached: value };
    } catch (error) {
      return {
        kind: 'skipped',
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async getForProxy(sessionId: string): Promise<CachedProxyEdit | undefined> {
    const result = await this.lookupForProxy(sessionId);
    return result.kind === 'ok' ? result.cached : undefined;
  }

  invalidateSession(sessionId: string): void {
    this.sessionEpochs.set(sessionId, (this.sessionEpochs.get(sessionId) ?? 0) + 1);
    this.sessions.delete(sessionId);
  }

  invalidateAll(): void {
    this.epoch++;
    this.sessionEpochs.clear();
    this.sessions.clear();
  }
}

export type EditRoutesDeps = {
  storage: AsyncStorage;
  cache: ContextEditRuntimeCache;
  dataDir: string;
  roots: string[];
  dshRoots: string[];
  agentRoots?: Record<string, string[]>;
  getRoots?: () => string[];
  getDshRoots?: () => string[];
  getAgentRoots?: () => Record<string, string[]>;
  onSettingsUpdated?: (settings: LoomSettings) => void;
  readRequestBody: RequestBodyReader;
  sendJson: (res: ServerResponse, status: number, value: unknown) => Promise<void>;
  readCurrentRequest: (
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<
    | {
        messages: Record<string, unknown>[];
        modelCandidates?: string[];
        modelApi?: string | null;
      }
    | undefined
  >;
  agentDetection?: AgentDetectionOptions;
  crossEnvDetection?: CrossEnvDetectionOptions;
};

const EDIT_BODY_LIMIT = 4 * 1024 * 1024;
const SMALL_BODY_LIMIT = 64 * 1024;

function decodeSessionSegment(raw: string): string | undefined {
  try {
    const decoded = decodeURIComponent(raw);
    if (!decoded || decoded.length > 512) return undefined;
    return decoded;
  } catch {
    return undefined;
  }
}

function withProjectedCallIds(
  message: Record<string, unknown>,
  aliases: ResponsesToolCallAliasResolver,
): Record<string, unknown> {
  let changed = false;
  const next = { ...message };
  if (Array.isArray(message.tool_calls)) {
    next.tool_calls = message.tool_calls.map((value) => {
      const call = object(value);
      const id = typeof call.id === 'string' ? aliases.resolveCallId(call.id) : undefined;
      if (!id || id === call.id) return value;
      changed = true;
      return { ...call, id };
    });
  }
  if (typeof message.tool_call_id === 'string') {
    const id = aliases.resolveCallId(message.tool_call_id);
    if (id !== message.tool_call_id) {
      next.tool_call_id = id;
      changed = true;
    }
  }
  return changed ? next : message;
}

function normalizePreviewDraftCallIds(
  plan: SessionContextEditState['draft'],
  aliases: ResponsesToolCallAliasResolver,
): ContextEditPlan {
  const cloned = structuredClone(plan);
  for (const op of cloned.ops) {
    const anchor = op.anchor;
    if (anchor.kind === 'tool_call' || anchor.kind === 'tool_result') {
      anchor.callId = aliases.resolveCallId(anchor.callId);
    }
  }
  return cloned;
}

/**
 * When a Pi-current/legacy-composite draft falls back to the latest request, project its
 * canonical messages into the merged Pi-current shape so preview reuses the grouped anchor
 * semantics used by forwarding. Normal latest-request drafts are untouched.
 */
function projectLatestBaselineForGroupedPreview(
  messages: readonly Record<string, unknown>[],
  aliases: ResponsesToolCallAliasResolver,
): Record<string, unknown>[] {
  const mergeable = (message: Record<string, unknown>) =>
    message.role === 'assistant' && !isResponsesUnknownInputMessage(message);
  const projected: Record<string, unknown>[] = [];
  for (let i = 0; i < messages.length; ) {
    const first = messages[i] as Record<string, unknown>;
    if (!mergeable(first)) {
      projected.push(withProjectedCallIds(first, aliases));
      i++;
      continue;
    }
    const run: Record<string, unknown>[] = [];
    while (i < messages.length && mergeable(messages[i] as Record<string, unknown>)) {
      run.push(messages[i] as Record<string, unknown>);
      i++;
    }
    if (run.length === 1) {
      const source = run[0] as Record<string, unknown>;
      const single = withProjectedCallIds(source, aliases);
      if (single !== source) copyResponsesMessageKind(source, single);
      projected.push(single);
      continue;
    }
    const content: unknown[] = [];
    const toolCalls: unknown[] = [];
    const reasoning: string[] = [];
    const reasoningDetails: unknown[] = [];
    const appendContent = (value: unknown) => {
      if (typeof value === 'string') {
        if (value) content.push({ type: 'text', text: value });
        return;
      }
      if (!Array.isArray(value)) return;
      for (const block of value) {
        if (typeof block === 'string') {
          if (block) content.push({ type: 'text', text: block });
          continue;
        }
        const part = object(block);
        const type = String(part.type ?? '');
        if (type === 'text' || type === 'input_text' || type === 'output_text') {
          if (typeof part.text === 'string' && part.text) {
            content.push({ type: 'text', text: part.text });
          }
        } else {
          content.push(block);
        }
      }
    };
    for (const message of run) {
      appendContent(message.content);
      for (const key of ['reasoning', 'reasoning_content', 'reasoning_text']) {
        const text = message[key];
        if (typeof text === 'string' && text) reasoning.push(text);
      }
      if (Array.isArray(message.reasoning_details)) {
        reasoningDetails.push(...message.reasoning_details);
      }
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          const mapped = withProjectedCallIds({ tool_calls: [call] }, aliases).tool_calls;
          if (Array.isArray(mapped)) toolCalls.push(...mapped);
        }
      }
    }
    const merged: Record<string, unknown> = { role: 'assistant', content };
    if (reasoning.length > 0) merged.reasoning_content = reasoning.join('\n');
    if (reasoningDetails.length > 0) merged.reasoning_details = reasoningDetails;
    if (toolCalls.length > 0) merged.tool_calls = toolCalls;
    for (const message of run) copyResponsesMessageKind(message, merged);
    projected.push(merged);
  }
  return projected;
}

type LegacyPreviewProtocol = 'responses' | 'other' | 'unknown';

function isActiveLegacyDraft(state: SessionContextEditState): boolean {
  return needsApplyBaselineResolution(state.draft) && isDeepStrictEqual(state.draft, state.active);
}

function previewProtocolOfModelApi(modelApi: string | null | undefined): LegacyPreviewProtocol {
  const api = typeof modelApi === 'string' ? modelApi.trim().toLowerCase() : '';
  if (!api) return 'unknown';
  return api.includes('responses') ? 'responses' : 'other';
}

export function createEditRoutes(deps: EditRoutesDeps) {
  const {
    storage,
    cache,
    dataDir,
    roots,
    dshRoots,
    agentRoots,
    getRoots,
    getDshRoots,
    getAgentRoots,
    onSettingsUpdated,
    readRequestBody,
    sendJson,
    readCurrentRequest,
    agentDetection,
    crossEnvDetection,
  } = deps;

  const loadBaseline = async (
    sessionId: string,
    preferredSource: string | null,
    signal?: AbortSignal,
  ): Promise<{
    baselineSource: 'pi-current' | 'latest-request' | 'none';
    protocol: 'openai-responses' | 'other' | 'none';
    baselineRecordId?: string;
    latestRecordId?: string;
    baselineModel?: string;
    baselineTools?: unknown[];
    modelCandidates: string[];
    messages: Record<string, unknown>[];
    modelApi?: string | null;
    rawInput?: unknown;
  }> => {
    const latestPage = await storage.sessionRecordPage(sessionId, 1);
    const latest = latestPage.records[0];
    const latestModels: string[] = [];
    const pushUnique = (list: string[], value: unknown) => {
      if (typeof value === 'string' && value.trim() && !list.includes(value.trim())) {
        list.push(value.trim());
      }
    };
    if (latest) {
      pushUnique(latestModels, latest.summary.responseModel);
      pushUnique(latestModels, latest.summary.model);
    }

    if (preferredSource !== 'latest') {
      try {
        const current = await readCurrentRequest(sessionId, signal);
        if (current && Array.isArray(current.messages) && current.messages.length > 0) {
          const modelCandidates = [...latestModels];
          for (const candidate of current.modelCandidates ?? []) {
            pushUnique(modelCandidates, candidate);
          }
          return {
            baselineSource: 'pi-current',
            protocol: 'other',
            ...(latest ? { latestRecordId: latest.id } : {}),
            modelCandidates,
            modelApi: current.modelApi ?? null,
            messages: current.messages,
          };
        }
      } catch {
        // Fall back to latest captured request if Pi current snapshot is unavailable.
      }
    }
    if (!latest) {
      return { baselineSource: 'none', protocol: 'none', modelCandidates: [], messages: [] };
    }
    const detail = await storage.getDetail(latest.id);
    if (!detail) {
      return {
        baselineSource: 'none',
        protocol: 'none',
        modelCandidates: latestModels,
        messages: [],
      };
    }
    const request = object(detail.request);
    const protocol = isOpenAiResponsesRequestPayload(request) ? 'openai-responses' : 'other';
    const normalized = requestContext(request);
    const reqMessages = Array.isArray(normalized.messages)
      ? normalized.messages.map((m) => object(m))
      : [];
    const responseObj = object(detail.response);
    const restoredRespMessages = restoreResponsesMessageSemantics(
      responseObj.messages,
      responseObj.raw,
      detail.request,
    );
    const respMessages = Array.isArray(restoredRespMessages)
      ? restoredRespMessages.map((m: unknown) => object(m))
      : Array.isArray(responseObj.messages)
        ? responseObj.messages.map((m: unknown) => object(m))
        : [];
    const modelCandidates = [...latestModels];
    pushUnique(modelCandidates, responseObj.model);
    pushUnique(modelCandidates, normalized.model);
    return {
      baselineSource: 'latest-request',
      protocol,
      baselineRecordId: latest.id,
      ...(typeof normalized.model === 'string' ? { baselineModel: normalized.model } : {}),
      ...(Array.isArray(normalized.tools) ? { baselineTools: normalized.tools } : {}),
      modelCandidates,
      messages: [...reqMessages, ...respMessages],
      ...(protocol === 'openai-responses' ? { rawInput: request.input } : {}),
    };
  };

  const resolveActiveLegacyProtocol = async (baseline: {
    latestRecordId?: string;
    modelApi?: string | null;
  }): Promise<LegacyPreviewProtocol> => {
    const fromModelApi = previewProtocolOfModelApi(baseline.modelApi);
    if (fromModelApi !== 'unknown') return fromModelApi;
    if (baseline.latestRecordId) {
      const latest = await storage.getDetail(baseline.latestRecordId);
      if (latest) {
        return isOpenAiResponsesRequestPayload(object(latest.request)) ? 'responses' : 'other';
      }
    }
    return 'unknown';
  };

  const buildEditPayload = async (
    sessionId: string,
    state: SessionContextEditState,
    preferredSource: string | null,
    signal?: AbortSignal,
  ) => {
    const [settings, presets, baseline] = await Promise.all([
      storage.getLoomSettings(),
      storage.listContextPresets(),
      loadBaseline(sessionId, preferredSource, signal),
    ]);
    let previewDraft = state.draft;
    let anchorBaselineSource: 'pi-current' | 'latest-request' | 'none' | undefined;
    let activeLegacyProtocol: LegacyPreviewProtocol = 'other';
    if (baseline.baselineSource === 'pi-current' && isActiveLegacyDraft(state)) {
      activeLegacyProtocol = await resolveActiveLegacyProtocol(baseline);
    } else if (
      baseline.baselineSource === 'latest-request' &&
      baseline.protocol === 'openai-responses' &&
      usesGroupedResponsesDraft(state.draft)
    ) {
      const aliases = createResponsesToolCallAliasResolver(state.draft, baseline.rawInput);
      baseline.messages = projectLatestBaselineForGroupedPreview(baseline.messages, aliases);
      previewDraft = normalizePreviewDraftCallIds(state.draft, aliases);
      anchorBaselineSource = resolveEditBaselineSource(state.draft) ?? 'none';
    }
    const preview = previewContextEdit(baseline.messages, previewDraft, {
      settings,
      presets,
      baselineSource: baseline.baselineSource,
      ...(anchorBaselineSource !== undefined ? { anchorBaselineSource } : {}),
      ...(baseline.baselineRecordId ? { baselineRecordId: baseline.baselineRecordId } : {}),
      ...(activeLegacyProtocol === 'responses' || activeLegacyProtocol === 'unknown'
        ? { legacyResponsesPerItem: true }
        : {}),
      modelCandidates: baseline.modelCandidates,
    });
    if (activeLegacyProtocol === 'unknown') preview.protocolUncertain = true;
    return {
      state,
      settings,
      presets,
      preview,
      ...(baseline.baselineSource === 'latest-request'
        ? {
            baselineMessages: baseline.messages,
            ...(baseline.baselineModel ? { baselineModel: baseline.baselineModel } : {}),
            ...(baseline.baselineTools ? { baselineTools: baseline.baselineTools } : {}),
          }
        : {}),
    };
  };

  return async (
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    host: string,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    // 1. Global settings
    if (path === '/api/settings') {
      if (req.method === 'GET') {
        const settings = await storage.getLoomSettings();
        const resolvedDir = resolve(dataDir);
        let storageSummary = safeStorageSummary(resolvedDir);
        if (storageSummary) {
          try {
            const maint = await storage.maintenance();
            const reclaimableBytes =
              typeof maint.freelistCount === 'number' && maint.freelistCount > 0
                ? maint.freelistCount * maint.pageSize
                : 0;
            storageSummary = {
              ...storageSummary,
              ...(reclaimableBytes > 0 ? { reclaimableBytes } : {}),
              ...(typeof maint.autoVacuum === 'number' ? { autoVacuum: maint.autoVacuum } : {}),
            };
          } catch {
            // Keep filesystem-only summary when maintenance probe is unavailable.
          }
        }
        const liveAgentRoots = getAgentRoots ? getAgentRoots() : agentRoots;
        await sendJson(res, 200, {
          settings,
          info: {
            version: packageVersion,
            pid: process.pid,
            dataDir: resolvedDir,
            diagnosticLog: join(resolvedDir, 'recording.jsonl'),
            piRoots: getRoots ? getRoots() : roots,
            dshRoots: getDshRoots ? getDshRoots() : dshRoots,
            ...(liveAgentRoots ? { agentRoots: liveAgentRoots } : {}),
            proxyBase: `http://${host || '127.0.0.1:18900'}/proxy/`,
            ...(storageSummary ? { storage: storageSummary } : {}),
          },
        });
        return true;
      }
      if (req.method === 'PUT') {
        const body = await readRequestBody(
          req,
          res,
          SMALL_BODY_LIMIT,
          'Settings payload too large',
        );
        if (!body) return true;
        let parsed: unknown;
        try {
          parsed = JSON.parse(body.toString('utf8'));
        } catch {
          json(res, 400, { error: 'Invalid JSON body' });
          return true;
        }
        try {
          const settings = await storage.updateLoomSettings(parsed);
          cache.invalidateAll();
          onSettingsUpdated?.(settings);
          await sendJson(res, 200, { settings });
        } catch (error) {
          json(res, 400, { error: error instanceof Error ? error.message : 'Invalid settings' });
        }
        return true;
      }
      json(res, 405, { error: 'Method not allowed' });
      return true;
    }

    // 1b. Agent integration auto-detection and toggles
    if (path === '/api/agents') {
      if (req.method === 'GET') {
        const agents = detectAgentIntegrations(agentDetection);
        await sendJson(res, 200, {
          agents,
          detectedAt: new Date().toISOString(),
        });
        return true;
      }
      json(res, 405, { error: 'Method not allowed' });
      return true;
    }

    // 1c. Cross-environment (Windows / WSL) detection and toggles
    if (path === '/api/settings/cross-env') {
      if (req.method === 'GET') {
        const settings = await storage.getLoomSettings();
        const result = await detectCrossEnvIntegrations({
          ...crossEnvDetection,
          extraRoots: settings.crossEnv.extraRoots,
        });
        await sendJson(res, 200, result);
        return true;
      }
      json(res, 405, { error: 'Method not allowed' });
      return true;
    }

    if (path === '/api/settings/cross-env/toggle') {
      if (req.method !== 'POST') {
        json(res, 405, { error: 'Method not allowed' });
        return true;
      }
      const body = await readRequestBody(
        req,
        res,
        SMALL_BODY_LIMIT,
        'Cross-environment toggle payload too large',
      );
      if (!body) return true;
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        json(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        json(res, 400, { error: 'Expected a JSON object payload' });
        return true;
      }
      const raw = parsed as Record<string, unknown>;
      const environmentId = typeof raw.environmentId === 'string' ? raw.environmentId.trim() : '';
      if (!environmentId) {
        json(res, 400, { error: 'Field "environmentId" must be a non-empty string' });
        return true;
      }
      const agent = raw.agent;
      if (
        typeof agent !== 'string' ||
        !(CROSS_ENV_AGENT_IDS as readonly string[]).includes(agent)
      ) {
        json(res, 400, {
          error: `Field "agent" must be one of: ${CROSS_ENV_AGENT_IDS.join(', ')}`,
        });
        return true;
      }
      const mode = raw.mode;
      if (mode !== 'history' && mode !== 'live') {
        json(res, 400, { error: 'Field "mode" must be "history" or "live"' });
        return true;
      }
      if (typeof raw.enabled !== 'boolean') {
        json(res, 400, { error: 'Field "enabled" must be a boolean' });
        return true;
      }

      const typedAgent = agent as CrossEnvAgentId;
      const normalizeKey = (p: string) => resolve(p).replace(/[\\/]+$/u, '');
      const updateAgentExtraRoots = async (
        currentSettings: LoomSettings,
        targetAgent: CrossEnvAgentId,
        targetRoots: readonly string[],
        add: boolean,
      ): Promise<LoomSettings> => {
        const nextMap: Record<string, string[]> = {};
        for (const [k, v] of Object.entries(currentSettings.crossEnv.extraRoots)) {
          if (Array.isArray(v) && v.length > 0) nextMap[k] = [...v];
        }
        const existing = nextMap[targetAgent] ?? [];
        if (add) {
          const seen = new Set(existing.map(normalizeKey));
          const merged = [...existing];
          for (const rootPath of targetRoots) {
            const key = normalizeKey(rootPath);
            if (!seen.has(key)) {
              seen.add(key);
              merged.push(rootPath);
            }
          }
          if (merged.length > 0) nextMap[targetAgent] = merged;
        } else {
          const removeKeys = new Set(targetRoots.map(normalizeKey));
          const remaining = existing.filter((entry) => !removeKeys.has(normalizeKey(entry)));
          if (remaining.length > 0) {
            nextMap[targetAgent] = remaining;
          } else {
            delete nextMap[targetAgent];
          }
        }
        const updated = await storage.updateLoomSettings({
          crossEnv: { extraRoots: nextMap },
        });
        cache.invalidateAll();
        onSettingsUpdated?.(updated);
        return updated;
      };

      try {
        let settings = await storage.getLoomSettings();
        if (mode === 'history') {
          const detected = await detectCrossEnvIntegrations({
            ...crossEnvDetection,
            extraRoots: settings.crossEnv.extraRoots,
          });
          if (!detected.supported) {
            throw new AgentToggleError(
              'Cross-environment history sync is only available on Windows and WSL.',
              400,
            );
          }
          const targetEnv = detected.environments.find((env) => env.id === environmentId);
          if (!targetEnv) {
            throw new AgentToggleError(`Peer environment not found: ${environmentId}`, 404);
          }
          const targetAgent = targetEnv.agents.find((entry) => entry.id === typedAgent);
          if (!targetAgent) {
            throw new AgentToggleError(`Agent not found: ${typedAgent}`, 404);
          }
          if (raw.enabled && !targetAgent.installed) {
            throw new AgentToggleError(
              `${targetAgent.name} was not detected in ${targetEnv.label}.`,
              400,
            );
          }
          settings = await updateAgentExtraRoots(
            settings,
            typedAgent,
            targetAgent.sessionRoots,
            raw.enabled,
          );
          const refreshed = await detectCrossEnvIntegrations({
            ...crossEnvDetection,
            extraRoots: settings.crossEnv.extraRoots,
          });
          const message = raw.enabled
            ? `Enabled cross-environment history sync for ${targetAgent.name} (${targetEnv.label}).`
            : `Disabled cross-environment history sync for ${targetAgent.name} (${targetEnv.label}).`;
          await sendJson(res, 200, {
            result: refreshed,
            settings,
            message,
          });
          return true;
        }

        const liveResult = await toggleCrossEnvLiveIntegration(
          {
            environmentId,
            agent: typedAgent,
            enabled: raw.enabled,
          },
          {
            loomBaseUrl: `http://${host || '127.0.0.1:18900'}`,
            ...crossEnvDetection,
            extraRoots: settings.crossEnv.extraRoots,
          },
        );
        // Antigravity hooks notify Loom to read the Windows transcript file; ensure its
        // brain roots are also synced when live capture is enabled.
        if (
          typedAgent === 'antigravity' &&
          raw.enabled &&
          !liveResult.agent.historySyncEnabled &&
          liveResult.agent.sessionRoots.length > 0
        ) {
          settings = await updateAgentExtraRoots(
            settings,
            'antigravity',
            liveResult.agent.sessionRoots,
            true,
          );
        }
        const refreshed = await detectCrossEnvIntegrations({
          ...crossEnvDetection,
          extraRoots: settings.crossEnv.extraRoots,
        });
        await sendJson(res, 200, {
          result: refreshed,
          settings,
          message: liveResult.message,
        });
      } catch (error) {
        const status = error instanceof AgentToggleError ? error.statusCode : 500;
        const message =
          error instanceof Error ? error.message : 'Failed to update cross-environment integration';
        json(res, status, { error: message });
      }
      return true;
    }

    if (path === '/api/agents/toggle') {
      if (req.method !== 'POST') {
        json(res, 405, { error: 'Method not allowed' });
        return true;
      }
      const body = await readRequestBody(
        req,
        res,
        SMALL_BODY_LIMIT,
        'Agent integration payload too large',
      );
      if (!body) return true;
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        json(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        json(res, 400, { error: 'Expected a JSON object payload' });
        return true;
      }
      const raw = parsed as Record<string, unknown>;
      if (
        raw.agent !== 'pi' &&
        raw.agent !== 'dsh' &&
        raw.agent !== 'hermes' &&
        raw.agent !== 'opencode' &&
        raw.agent !== 'codex' &&
        raw.agent !== 'openclaw' &&
        raw.agent !== 'antigravity'
      ) {
        json(res, 400, {
          error:
            'Field "agent" must be "pi", "dsh", "hermes", "opencode", "codex", "openclaw", or "antigravity"',
        });
        return true;
      }
      if (typeof raw.enabled !== 'boolean') {
        json(res, 400, { error: 'Field "enabled" must be a boolean' });
        return true;
      }
      if (raw.profile !== undefined && typeof raw.profile !== 'string') {
        json(res, 400, { error: 'Field "profile" must be a string' });
        return true;
      }
      const toggleRequest: ToggleAgentRequest = {
        agent: raw.agent as AgentId,
        enabled: raw.enabled,
        ...(typeof raw.profile === 'string' ? { profile: raw.profile } : {}),
      };
      try {
        const result = await toggleAgentIntegration(toggleRequest, {
          loomBaseUrl: `http://${host}`,
          ...agentDetection,
        });
        await sendJson(res, 200, {
          agent: result.agent,
          agents: detectAgentIntegrations(agentDetection),
          message: result.message,
          detectedAt: new Date().toISOString(),
        });
      } catch (error) {
        const status = error instanceof AgentToggleError ? error.statusCode : 500;
        const message =
          error instanceof Error ? error.message : 'Failed to update agent integration';
        json(res, status, { error: message });
      }
      return true;
    }

    if (path === '/api/agents/hermes/config') {
      if (req.method !== 'POST') {
        json(res, 405, { error: 'Method not allowed' });
        return true;
      }
      const body = await readRequestBody(
        req,
        res,
        SMALL_BODY_LIMIT,
        'Hermes configuration payload too large',
      );
      if (!body) return true;
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        json(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        json(res, 400, { error: 'Expected a JSON object payload' });
        return true;
      }
      const raw = parsed as Record<string, unknown>;
      const resolvedOptions: AgentDetectionOptions = {
        loomBaseUrl: `http://${host}`,
        ...agentDetection,
      };
      try {
        let result: Awaited<ReturnType<typeof pairHermesIntegration>>;
        if (raw.action === 'pair') {
          result = await pairHermesIntegration(resolvedOptions);
        } else if (raw.action === 'context-edit') {
          if (typeof raw.enabled !== 'boolean') {
            json(res, 400, { error: 'Field "enabled" must be a boolean' });
            return true;
          }
          result = await setHermesContextEdit(raw.enabled, resolvedOptions);
        } else {
          json(res, 400, { error: 'Field "action" must be "pair" or "context-edit"' });
          return true;
        }
        await sendJson(res, 200, {
          agent: result.agent,
          agents: detectAgentIntegrations(resolvedOptions),
          message: result.message,
          detectedAt: new Date().toISOString(),
        });
      } catch (error) {
        const status = error instanceof AgentToggleError ? error.statusCode : 500;
        const message =
          error instanceof Error ? error.message : 'Failed to update Hermes configuration';
        json(res, status, { error: message });
      }
      return true;
    }

    // 2. Context presets
    if (path === '/api/context-presets' && req.method === 'GET') {
      const presets = await storage.listContextPresets();
      await sendJson(res, 200, { presets });
      return true;
    }

    // 3. Single-record Original vs Forwarded Edit Diff
    const editDiffMatch = /^\/api\/requests\/([^/]+)\/edit-diff$/.exec(path);
    if (editDiffMatch && req.method === 'GET') {
      const id = editDiffMatch[1] ?? '';
      if (!ID.test(id)) {
        json(res, 400, { error: 'Invalid record ID' });
        return true;
      }
      const row = await storage.getDetail(id);
      if (!row) {
        json(res, 404, { error: 'Record not found' });
        return true;
      }
      const contextEdit = row.summary?.contextEdit ?? null;
      if (row.forwardedSame) {
        await sendJson(res, 200, { changed: false, changes: [], contextEdit });
        return true;
      }
      const before = requestContext(object(row.request));
      const after = requestContext(object(row.forwardedRequest));
      const changes = compareContextText(before, after);
      await sendJson(res, 200, { changed: true, changes, contextEdit });
      return true;
    }

    // 4. Session Context Edit endpoints
    const sessionEditMatch =
      /^\/api\/sessions\/([^/]+)\/context-edit(?:\/(apply|toggle|reset))?$/.exec(path);
    if (!sessionEditMatch) return false;

    const sessionId = decodeSessionSegment(sessionEditMatch[1] ?? '');
    const action = sessionEditMatch[2];
    if (!sessionId) {
      json(res, 400, { error: 'Invalid session ID' });
      return true;
    }
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const preferredSource = query.get('source');

    if (!action && req.method === 'GET') {
      const state = await storage.getSessionContextEdit(sessionId);
      const payload = await buildEditPayload(sessionId, state, preferredSource, signal);
      await sendJson(res, 200, payload);
      return true;
    }

    if (!action && req.method === 'PUT') {
      const body = await readRequestBody(req, res, EDIT_BODY_LIMIT, 'Edit plan exceeds 4 MiB');
      if (!body) return true;
      let raw: unknown;
      try {
        raw = JSON.parse(body.toString('utf8'));
      } catch {
        json(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        json(res, 400, { error: 'Expected a context edit plan object' });
        return true;
      }
      const parsed = raw as Record<string, unknown>;
      try {
        const hasPlan = Object.hasOwn(parsed, 'plan');
        let planInput: unknown = parsed;
        if (hasPlan) {
          if (!parsed.plan || typeof parsed.plan !== 'object' || Array.isArray(parsed.plan))
            throw new Error('plan must be a context edit plan object');
          planInput = parsed.plan;
        }
        const settings = await storage.getLoomSettings();
        const autoApply = parsed.apply === true || settings.edit.defaultApplyMode === 'auto';
        if (planInput && typeof planInput === 'object' && !Array.isArray(planInput)) {
          const { baselineSource: _ignored, ...planFields } = planInput as Record<string, unknown>;
          const opBaselines = new Set<'pi-current' | 'latest-request'>();
          if (Array.isArray(planFields.ops)) {
            for (const op of planFields.ops) {
              if (!op || typeof op !== 'object') continue;
              const anchor = (op as { anchor?: unknown }).anchor;
              if (!anchor || typeof anchor !== 'object') continue;
              const kind = (anchor as { kind?: unknown }).kind;
              const anchorBaseline = (anchor as { baseline?: unknown }).baseline;
              if (
                kind !== 'tail' &&
                (anchorBaseline === 'pi-current' || anchorBaseline === 'latest-request')
              ) {
                opBaselines.add(anchorBaseline);
              }
            }
          }
          const hasCompositePiAnchor = Array.isArray(planFields.ops)
            ? planFields.ops.some((op) => {
                if (!op || typeof op !== 'object') return false;
                const anchor = (op as { anchor?: unknown }).anchor;
                if (!anchor || typeof anchor !== 'object') return false;
                const entry = anchor as { kind?: unknown; callId?: unknown };
                return (
                  (entry.kind === 'tool_call' || entry.kind === 'tool_result') &&
                  typeof entry.callId === 'string' &&
                  entry.callId.includes('|')
                );
              })
            : false;
          let resolvedBaseline: 'pi-current' | 'latest-request' | 'none' | undefined;
          if (opBaselines.size === 1) {
            resolvedBaseline = [...opBaselines][0];
          } else {
            const baseline = await loadBaseline(sessionId, preferredSource, signal);
            resolvedBaseline =
              hasCompositePiAnchor && baseline.protocol === 'openai-responses'
                ? undefined
                : baseline.baselineSource;
          }
          planInput =
            resolvedBaseline === 'pi-current' || resolvedBaseline === 'latest-request'
              ? { ...planFields, baselineSource: resolvedBaseline }
              : planFields;
        }
        const state = await storage.saveSessionContextEditDraft(sessionId, planInput, {
          autoApply,
        });
        cache.invalidateSession(sessionId);
        const payload = await buildEditPayload(sessionId, state, preferredSource, signal);
        await sendJson(res, 200, payload);
      } catch (error) {
        json(res, 400, {
          error: error instanceof Error ? error.message : 'Invalid context edit plan',
        });
      }
      return true;
    }

    if (action === 'apply' && req.method === 'POST') {
      const current = await storage.getSessionContextEdit(sessionId);
      let baselineSource: 'pi-current' | undefined;
      if (!isActiveLegacyDraft(current) && needsApplyBaselineResolution(current.draft)) {
        const baseline = await loadBaseline(sessionId, preferredSource, signal);
        if (baseline.baselineSource === 'pi-current') baselineSource = 'pi-current';
      }
      const state = await storage.applySessionContextEdit(
        sessionId,
        baselineSource ? { baselineSource } : undefined,
      );
      cache.invalidateSession(sessionId);
      const payload = await buildEditPayload(sessionId, state, preferredSource, signal);
      await sendJson(res, 200, payload);
      return true;
    }

    if (action === 'toggle' && req.method === 'POST') {
      const body = await readRequestBody(req, res, SMALL_BODY_LIMIT, 'Payload too large');
      if (!body) return true;
      let parsed: Record<string, unknown>;
      try {
        parsed = object(JSON.parse(body.toString('utf8')));
      } catch {
        json(res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      if (typeof parsed.enabled !== 'boolean') {
        json(res, 400, { error: 'enabled must be a boolean' });
        return true;
      }
      const state = await storage.setSessionContextEditEnabled(sessionId, parsed.enabled);
      cache.invalidateSession(sessionId);
      const payload = await buildEditPayload(sessionId, state, preferredSource, signal);
      await sendJson(res, 200, payload);
      return true;
    }

    if (action === 'reset' && req.method === 'POST') {
      const body = await readRequestBody(req, res, SMALL_BODY_LIMIT, 'Payload too large');
      if (!body) return true;
      let target: 'active' | 'empty' = 'active';
      if (body.length > 0) {
        try {
          const parsed = object(JSON.parse(body.toString('utf8')));
          if (parsed.target === 'empty' || parsed.target === 'active') target = parsed.target;
        } catch {
          json(res, 400, { error: 'Invalid JSON body' });
          return true;
        }
      }
      const state = await storage.resetSessionContextEditDraft(sessionId, target);
      cache.invalidateSession(sessionId);
      const payload = await buildEditPayload(sessionId, state, preferredSource, signal);
      await sendJson(res, 200, payload);
      return true;
    }

    json(res, 405, { error: 'Method not allowed' });
    return true;
  };
}
