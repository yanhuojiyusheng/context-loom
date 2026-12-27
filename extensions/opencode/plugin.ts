import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildTaggedProxyUrl, unwrapProxyUrl } from '../../src/agent-registry.ts';
import { DiagnosticLog, directoryKey } from '../../src/diagnostic-log.ts';
import {
  ensureService,
  findService,
  reportStartupConfigurationError,
  type ServiceInfo,
  type ServiceOptions,
  type StoppedService,
  serviceOptions,
  stopService,
} from '../../src/service.ts';
import { createOpenCodeLoomCommand } from './command.ts';
import { type OpenCodeLoomConfig, parseOpenCodeLoomConfig } from './config.ts';
import type {
  OpenCodeModelRequestEvent,
  OpenCodePluginContext,
  OpenCodePluginDefinition,
  OpenCodeSessionInfo,
} from './types.ts';

export { type OpenCodeLoomConfig, parseOpenCodeLoomConfig } from './config.ts';
export const OPENCODE_PLUGIN_ID = 'context-loom';

type ResolvedServiceConfig = ServiceOptions & { cliPath: string };

interface CachedSessionMeta {
  cwd?: string;
  title?: string;
  parentID?: string;
  fetchedAt: number;
}

export interface OpenCodePluginDeps {
  ensure?: (options: ResolvedServiceConfig) => Promise<unknown>;
  find?: (baseUrl: string, timeoutMs?: number) => Promise<ServiceInfo | null>;
  stop?: (options: ResolvedServiceConfig) => Promise<StoppedService | null>;
  openUrl?: (url: string) => Promise<void>;
  /** Liveness cache TTL in milliseconds before re-probing Loom on model.request (default 2000). */
  livenessTtlMs?: number;
  /** Per-request liveness probe timeout in milliseconds (default 150). */
  probeTimeoutMs?: number;
}

const SESSION_META_MAX = 256;
const SESSION_META_TTL_MS = 30_000;
const SESSION_FETCH_TIMEOUT_MS = 150;

function cleanHeaderValue(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.replace(/[\r\n\t]+/gu, ' ').trim();
  return normalized.length > 0 ? normalized : undefined;
}

function encodeHeaderValue(value: string | undefined): string | undefined {
  const cleaned = cleanHeaderValue(value);
  return cleaned === undefined ? undefined : encodeURIComponent(cleaned);
}

function sanitizeParentSession(value: string | undefined): string | undefined {
  const cleaned = cleanHeaderValue(value);
  if (!cleaned || cleaned.length > 256) return undefined;
  return cleaned;
}

function resolveServiceConfig(config: OpenCodeLoomConfig): ResolvedServiceConfig {
  const defaults = serviceOptions();
  return {
    baseUrl: config.baseUrl ?? defaults.baseUrl,
    dataDir: config.dataDir ? resolve(config.dataDir) : defaults.dataDir,
    cliPath: defaults.cliPath,
  };
}

function isHttpUpstream(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash
    );
  } catch {
    return false;
  }
}

function extractSessionMetaFromEvent(
  eventData: Record<string, unknown> | undefined,
): { sessionID: string; meta: Omit<CachedSessionMeta, 'fetchedAt'> } | null {
  if (!eventData) return null;
  const info =
    eventData.info && typeof eventData.info === 'object' && !Array.isArray(eventData.info)
      ? (eventData.info as Record<string, unknown>)
      : eventData;
  const sessionID = cleanHeaderValue(
    typeof info.id === 'string'
      ? info.id
      : typeof eventData.sessionID === 'string'
        ? eventData.sessionID
        : undefined,
  );
  if (!sessionID) return null;
  const location =
    info.location && typeof info.location === 'object' && !Array.isArray(info.location)
      ? (info.location as Record<string, unknown>)
      : undefined;
  const cwd = cleanHeaderValue(
    typeof location?.directory === 'string'
      ? location.directory
      : typeof info.directory === 'string'
        ? info.directory
        : undefined,
  );
  const title = cleanHeaderValue(typeof info.title === 'string' ? info.title : undefined);
  const parentID = sanitizeParentSession(
    typeof info.parentID === 'string' ? info.parentID : undefined,
  );
  return {
    sessionID,
    meta: {
      ...(cwd ? { cwd } : {}),
      ...(title ? { title } : {}),
      ...(parentID ? { parentID } : {}),
    },
  };
}

export function createOpenCodePlugin(deps: OpenCodePluginDeps = {}): OpenCodePluginDefinition {
  const ensureFn = deps.ensure ?? ((options: ResolvedServiceConfig) => ensureService(options));
  const findFn =
    deps.find ?? ((baseUrl: string, timeoutMs = 1_500) => findService(baseUrl, timeoutMs));
  const stopFn = deps.stop ?? ((options: ResolvedServiceConfig) => stopService(options));
  const livenessTtlMs = deps.livenessTtlMs ?? 2_000;
  const probeTimeoutMs = deps.probeTimeoutMs ?? 150;

  return {
    id: OPENCODE_PLUGIN_ID,
    async setup(ctx: OpenCodePluginContext) {
      const { config: pluginConfig, warnings } = parseOpenCodeLoomConfig(ctx.options);
      for (const warning of warnings) {
        console.error(`[context-loom] ${warning}`);
      }

      let serviceConfig: ResolvedServiceConfig;
      try {
        serviceConfig = resolveServiceConfig(pluginConfig);
      } catch (error) {
        void reportStartupConfigurationError(error);
        console.error(
          `[context-loom] Invalid Context Loom configuration; OpenCode requests will bypass Loom: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }

      const diagnostics = new DiagnosticLog(
        join(serviceConfig.dataDir, 'startup.jsonl'),
        join(homedir(), '.context-loom-startup.jsonl'),
      );
      const proxyPrefix = `${serviceConfig.baseUrl}/proxy/`;
      const expectedDataDir = resolve(serviceConfig.dataDir);
      const sessionMetaCache = new Map<string, CachedSessionMeta>();
      const eventAbort = new AbortController();

      let ready = false;
      let lastReadyCheckAt = 0;
      let stopped = false;
      let recovering = false;
      let retryAt = 0;
      let initialProbe: Promise<void> | undefined;

      const setReadyState = (next: boolean): void => {
        if (stopped) return;
        ready = next;
        lastReadyCheckAt = next ? performance.now() : 0;
      };

      const rememberSessionMeta = (
        sessionID: string,
        meta: Omit<CachedSessionMeta, 'fetchedAt'>,
      ): void => {
        if (!sessionID) return;
        sessionMetaCache.delete(sessionID);
        sessionMetaCache.set(sessionID, { ...meta, fetchedAt: performance.now() });
        while (sessionMetaCache.size > SESSION_META_MAX) {
          const oldest = sessionMetaCache.keys().next().value;
          if (oldest === undefined) break;
          sessionMetaCache.delete(oldest);
        }
      };

      const loadSessionMeta = async (
        sessionID: string,
      ): Promise<Omit<CachedSessionMeta, 'fetchedAt'>> => {
        const cached = sessionMetaCache.get(sessionID);
        if (cached && performance.now() - cached.fetchedAt < SESSION_META_TTL_MS) {
          return cached;
        }
        const fallbackCwd = cleanHeaderValue(ctx.location?.directory);
        if (typeof ctx.session?.get !== 'function') {
          return fallbackCwd ? { cwd: fallbackCwd } : {};
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), SESSION_FETCH_TIMEOUT_MS);
        timer.unref?.();
        try {
          const info: OpenCodeSessionInfo | undefined = await ctx.session.get(
            { sessionID },
            { signal: controller.signal },
          );
          if (!info) return fallbackCwd ? { cwd: fallbackCwd } : {};
          const cwd = cleanHeaderValue(info.location?.directory ?? fallbackCwd);
          const title = cleanHeaderValue(info.title);
          const parentID = sanitizeParentSession(info.parentID);
          const meta: Omit<CachedSessionMeta, 'fetchedAt'> = {
            ...(cwd ? { cwd } : {}),
            ...(title ? { title } : {}),
            ...(parentID ? { parentID } : {}),
          };
          rememberSessionMeta(sessionID, meta);
          return meta;
        } catch {
          return cached ?? (fallbackCwd ? { cwd: fallbackCwd } : {});
        } finally {
          clearTimeout(timer);
        }
      };

      const reportBypass = (reason: 'service_not_ready' | 'invalid_upstream'): void => {
        diagnostics.writeDiagnostic({
          event: 'request_bypassed',
          reason,
          piRequestId: randomUUID(),
          directoryKey: directoryKey(serviceConfig.dataDir),
        });
      };

      const recoverService = (): void => {
        if (stopped || !pluginConfig.enabled || !pluginConfig.autoStart) return;
        if (recovering || performance.now() < retryAt) return;
        recovering = true;
        void Promise.resolve()
          .then(() => ensureFn(serviceConfig))
          .then(() => {
            setReadyState(true);
          })
          .catch(() => {
            retryAt = performance.now() + 5_000;
          })
          .finally(() => {
            recovering = false;
          });
      };

      const verifyLiveness = async (timeoutMs: number): Promise<boolean> => {
        if (stopped || !pluginConfig.enabled) return false;
        try {
          const info = await findFn(serviceConfig.baseUrl, timeoutMs);
          if (stopped) return false;
          if (info && resolve(info.dataDir) === expectedDataDir) {
            setReadyState(true);
            return true;
          }
          setReadyState(false);
          if (!info && pluginConfig.autoStart) recoverService();
          return false;
        } catch {
          setReadyState(false);
          if (!stopped && pluginConfig.autoStart) recoverService();
          return false;
        }
      };

      const ensureLiveForRequest = async (): Promise<boolean> => {
        if (stopped || !pluginConfig.enabled) return false;
        if (!ready && initialProbe) {
          await Promise.race([
            initialProbe,
            new Promise<void>((resolveWait) => setTimeout(resolveWait, probeTimeoutMs)),
          ]);
        }
        if (ready && performance.now() - lastReadyCheckAt < livenessTtlMs) {
          return true;
        }
        return verifyLiveness(probeTimeoutMs);
      };

      if (pluginConfig.enabled) {
        const task = verifyLiveness(1_500).then(() => undefined);
        initialProbe = task;
        void task.finally(() => {
          if (initialProbe === task) initialProbe = undefined;
        });

        await ctx.session.hook('model.request', async (event: OpenCodeModelRequestEvent) => {
          try {
            if (stopped || !pluginConfig.enabled) return;
            if (!pluginConfig.includeAuxiliary && event.kind !== 'primary') return;
            const rawBaseUrl = typeof event.baseURL === 'string' ? event.baseURL.trim() : '';
            if (!rawBaseUrl) return;
            // Avoid double-wrapping if already pointed at this Loom proxy.
            if (rawBaseUrl.startsWith(proxyPrefix) || unwrapProxyUrl(rawBaseUrl) !== null) {
              return;
            }
            if (!isHttpUpstream(rawBaseUrl)) {
              reportBypass('invalid_upstream');
              return;
            }
            const live = await ensureLiveForRequest();
            if (!live || stopped) {
              reportBypass('service_not_ready');
              return;
            }

            const proxiedBaseUrl = buildTaggedProxyUrl(
              serviceConfig.baseUrl,
              'opencode',
              rawBaseUrl,
            );
            const meta = await loadSessionMeta(event.sessionID);

            event.baseURL = proxiedBaseUrl;
            event.headers['x-loom-client'] = 'opencode';
            event.headers['x-loom-session'] = event.sessionID;
            const encodedProvider = encodeHeaderValue(event.model?.providerID);
            if (encodedProvider) event.headers['x-loom-provider'] = encodedProvider;
            if (event.kind && event.kind !== 'primary') {
              event.headers['x-loom-purpose'] = event.kind;
            }
            const encodedCwd = encodeHeaderValue(meta.cwd ?? ctx.location?.directory);
            if (encodedCwd) event.headers['x-loom-cwd'] = encodedCwd;
            const encodedTitle = encodeHeaderValue(meta.title);
            if (encodedTitle) event.headers['x-loom-session-name'] = encodedTitle;
            if (meta.parentID) {
              event.headers['x-loom-origin'] = 'subagent';
              event.headers['x-loom-parent-session'] = meta.parentID;
            }
          } catch {
            // Strict fail-open: never disrupt OpenCode model calls.
          }
        });

        const eventApi = ctx.event;
        if (typeof eventApi?.subscribe === 'function') {
          void (async () => {
            try {
              const stream = eventApi.subscribe({
                types: ['session.created', 'session.updated', 'session.deleted'],
                signal: eventAbort.signal,
              });
              for await (const item of stream) {
                if (stopped) break;
                if (item.type === 'session.deleted') {
                  const id = cleanHeaderValue(
                    typeof item.data?.sessionID === 'string' ? item.data.sessionID : undefined,
                  );
                  if (id) sessionMetaCache.delete(id);
                  continue;
                }
                const extracted = extractSessionMetaFromEvent(item.data);
                if (extracted) rememberSessionMeta(extracted.sessionID, extracted.meta);
              }
            } catch {
              // Event subscription cancellation or unsupported event stream stays silent.
            }
          })();
        }
      }

      if (typeof ctx.command?.transform === 'function') {
        await ctx.command.transform((editor) => {
          editor.add(
            createOpenCodeLoomCommand({
              baseUrl: serviceConfig.baseUrl,
              dataDir: serviceConfig.dataDir,
              enabled: pluginConfig.enabled,
              isReady: () => ready,
              setReady: (value) => setReadyState(value),
              find: () => findFn(serviceConfig.baseUrl, 1_500),
              ensure: () => ensureFn(serviceConfig),
              stop: () => stopFn(serviceConfig),
              openUrl: deps.openUrl,
              report: async (sessionID, text) => {
                if (typeof ctx.session?.synthetic === 'function' && sessionID.trim()) {
                  try {
                    await ctx.session.synthetic({
                      sessionID,
                      text,
                      description: text,
                      resume: false,
                    });
                    return;
                  } catch {
                    // Fall back to server log when session is unavailable.
                  }
                }
                console.log(`[context-loom] ${text}`);
              },
            }),
          );
        });
      }

      return async () => {
        stopped = true;
        ready = false;
        eventAbort.abort();
        sessionMetaCache.clear();
        await diagnostics.flush(150).catch(() => undefined);
      };
    },
  };
}

export default createOpenCodePlugin();
