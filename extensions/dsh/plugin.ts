import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DiagnosticLog, directoryKey } from '../../src/diagnostic-log.ts';
import { localFetch } from '../../src/local-fetch.ts';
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
import {
  installFetchInterceptor,
  isConnectionRefusedError,
  matchProxyEndpoint,
} from '../shared/proxy-transport.ts';
import { createDshLoomCommand } from './command.ts';
import { type DshLoomConfig, validateDshLoomConfig } from './config.ts';
import type { DshCordisContext, DshGenerateOptions } from './types.ts';

export { type DshLoomConfig, validateDshLoomConfig } from './config.ts';
export const name = 'context-loom';
export const inject = ['llm'] as const;

type BypassReason = 'connection_refused' | 'service_not_ready';

interface DshCallContext {
  readonly sessionId: string;
  readonly provider?: string;
  readonly cwd?: string;
  readonly sessionName?: string;
  readonly purpose?: string;
  readonly origin?: string;
  readonly parentSession?: string;
}

type ResolvedDshServiceConfig = ServiceOptions & { cliPath: string };

const LIVENESS_TTL_MS = 2_000;
const REQUEST_PROBE_TIMEOUT_MS = 150;
const INITIAL_PROBE_TIMEOUT_MS = 1_500;
const INITIAL_PROBE_WAIT_MS = 200;

export interface DshProxyPluginDeps {
  ensure?: (options: ResolvedDshServiceConfig) => Promise<unknown>;
  find?: (baseUrl: string, timeoutMs?: number) => Promise<ServiceInfo | null>;
  stop?: (options: ResolvedDshServiceConfig) => Promise<StoppedService | null>;
  openUrl?: (url: string) => Promise<void>;
  localFetch?: typeof fetch;
}

function cleanHeaderValue(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.replace(/[\r\n\t]+/gu, ' ').trim();
  return normalized.length > 0 ? normalized : undefined;
}

function encodeHeaderValue(value: string | undefined): string | undefined {
  const cleaned = cleanHeaderValue(value);
  return cleaned === undefined ? undefined : encodeURIComponent(cleaned);
}

function sanitizePurpose(value: string | undefined): string | undefined {
  const cleaned = cleanHeaderValue(value);
  return cleaned && /^[a-z0-9][a-z0-9._:-]{0,63}$/iu.test(cleaned) ? cleaned : undefined;
}

function sanitizeOrigin(value: string | undefined): string | undefined {
  const cleaned = cleanHeaderValue(value)?.toLowerCase();
  return cleaned === 'subagent' || cleaned === 'side' || cleaned === 'rewind' ? cleaned : undefined;
}

function resolveServiceConfig(config: DshLoomConfig): ResolvedDshServiceConfig {
  const defaults = serviceOptions();
  return {
    baseUrl: config.baseUrl ?? defaults.baseUrl,
    dataDir: config.dataDir ? resolve(config.dataDir) : defaults.dataDir,
    cliPath: defaults.cliPath,
  };
}

function bindAsyncIterable<T>(
  als: AsyncLocalStorage<DshCallContext>,
  call: DshCallContext,
  downstream: AsyncIterable<T>,
): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]() {
      const iterator = als.run(call, () => downstream[Symbol.asyncIterator]());
      return {
        next(...args) {
          return als.run(call, () =>
            args.length > 0 ? iterator.next(args[0] as never) : iterator.next(),
          );
        },
        return(value) {
          return als.run(call, () =>
            iterator.return
              ? iterator.return(value)
              : Promise.resolve({ done: true as const, value: value as never }),
          );
        },
        throw(error) {
          return als.run(call, () =>
            iterator.throw ? iterator.throw(error) : Promise.reject(error),
          );
        },
      };
    },
  };
}

function resolveCallContext(ctx: DshCordisContext, options: DshGenerateOptions): DshCallContext {
  const rawSessionId = cleanHeaderValue(
    options.sessionId === undefined ? undefined : String(options.sessionId),
  );
  const provider = cleanHeaderValue(options.provider);
  const purpose = sanitizePurpose(options.purpose);
  const session = rawSessionId ? ctx.get('sessions')?.get(rawSessionId) : undefined;
  const header = session?.header;
  const cwd = cleanHeaderValue(header?.cwd);
  const origin = sanitizeOrigin(header?.origin);
  const parentSession = cleanHeaderValue(header?.parentSession);
  let sessionName: string | undefined;
  if (session) {
    try {
      sessionName = cleanHeaderValue(ctx.get('sessionTitle')?.get(session)?.title);
    } catch {
      // Session title projection may not be mounted or initialized yet.
    }
  }
  const sessionId =
    rawSessionId ??
    `dsh-standalone-${createHash('sha256')
      .update(JSON.stringify([provider ?? '', options.model ?? '', purpose ?? '', randomUUID()]))
      .digest('hex')
      .slice(0, 24)}`;
  return {
    sessionId,
    ...(provider ? { provider } : {}),
    ...(cwd ? { cwd } : {}),
    ...(sessionName ? { sessionName } : {}),
    ...(purpose ? { purpose } : {}),
    ...(origin ? { origin } : {}),
    ...(parentSession ? { parentSession } : {}),
  };
}

export function createDshProxyPlugin(deps: DshProxyPluginDeps = {}) {
  const ensureFn = deps.ensure ?? ((options: ResolvedDshServiceConfig) => ensureService(options));
  const findFn =
    deps.find ?? ((baseUrl: string, timeoutMs = 1_500) => findService(baseUrl, timeoutMs));
  const stopFn = deps.stop ?? ((options: ResolvedDshServiceConfig) => stopService(options));
  const fetcher = deps.localFetch ?? localFetch;

  return function applyDshProxy(ctx: DshCordisContext, rawConfig?: Partial<DshLoomConfig>): void {
    const validated = validateDshLoomConfig(rawConfig);
    if ('issues' in validated) {
      throw new Error(validated.issues.map((issue) => issue.message).join('; '));
    }
    const pluginConfig = validated.value;
    let serviceConfig: ResolvedDshServiceConfig;
    try {
      serviceConfig = resolveServiceConfig(pluginConfig);
    } catch (error) {
      void reportStartupConfigurationError(error);
      throw error;
    }

    const als = new AsyncLocalStorage<DshCallContext>();
    const diagnostics = new DiagnosticLog(
      join(serviceConfig.dataDir, 'startup.jsonl'),
      join(homedir(), '.context-loom-startup.jsonl'),
    );
    const proxyPrefix = `${serviceConfig.baseUrl}/proxy/`;

    let ready = false;
    let lastReadyCheckAt = 0;
    let stopped = false;
    let recovering = false;
    let retryAt = 0;
    let initialProbe: Promise<void> | undefined;

    const reportBypass = (requestId: string, reason: BypassReason): void => {
      diagnostics.writeDiagnostic({
        event: 'request_bypassed',
        reason,
        piRequestId: requestId,
        directoryKey: directoryKey(serviceConfig.dataDir),
      });
      console.error(
        reason === 'connection_refused'
          ? '[context-loom] Local connection refused; this DSH request was sent directly to the original upstream. Records may be missing.'
          : '[context-loom] Loom is not ready; this DSH request was sent directly to the original upstream. Records may be missing.',
      );
    };

    const setReady = (next: boolean): void => {
      if (stopped) return;
      ready = next;
      lastReadyCheckAt = next ? performance.now() : 0;
    };

    const recoverService = (): void => {
      if (stopped || !pluginConfig.enabled || !pluginConfig.autoStart) return;
      if (recovering || performance.now() < retryAt) return;
      recovering = true;
      void Promise.resolve()
        .then(() => ensureFn(serviceConfig))
        .then(() => {
          setReady(true);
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
        if (info && resolve(info.dataDir) === resolve(serviceConfig.dataDir)) {
          setReady(true);
          return true;
        }
        setReady(false);
        if (!info && pluginConfig.autoStart) recoverService();
        return false;
      } catch {
        setReady(false);
        if (!stopped && pluginConfig.autoStart) recoverService();
        return false;
      }
    };

    const probeService = (): void => {
      if (stopped || !pluginConfig.enabled) return;
      const task = verifyLiveness(INITIAL_PROBE_TIMEOUT_MS)
        .then(() => undefined)
        .finally(() => {
          if (initialProbe === task) initialProbe = undefined;
        });
      initialProbe = task;
    };

    const ensureLiveForRequest = async (): Promise<boolean> => {
      if (stopped || !pluginConfig.enabled) return false;
      // Wait briefly for the fast loopback startup probe so an already-running Loom captures
      // the very first request in short-lived profiles such as `dsh --profile headless`.
      if (!ready && initialProbe) {
        await Promise.race([
          initialProbe,
          new Promise<void>((resolveWait) => setTimeout(resolveWait, INITIAL_PROBE_WAIT_MS)),
        ]);
      }
      if (ready && performance.now() - lastReadyCheckAt < LIVENESS_TTL_MS) return true;
      return verifyLiveness(REQUEST_PROBE_TIMEOUT_MS);
    };

    // Keep fetch interception and lifecycle teardown inside one effect so disposal unwinds in order.
    ctx.effect(() => {
      let removeFetch: (() => void) | undefined;
      let removeStreamListener: (() => void) | undefined;

      if (pluginConfig.enabled) {
        removeFetch = installFetchInterceptor((input, init, passthrough) => {
          if (stopped) return undefined;
          const call = als.getStore();
          if (!call) return undefined;

          const rawUrl = input instanceof Request ? input.url : String(input);
          if (rawUrl.startsWith(proxyPrefix)) return undefined;
          const method = (
            init?.method ?? (input instanceof Request ? input.method : 'GET')
          ).toUpperCase();
          if (method !== 'POST') return undefined;

          let parsed: URL;
          try {
            parsed = new URL(rawUrl);
          } catch {
            return undefined;
          }
          if (
            (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
            parsed.username ||
            parsed.password ||
            parsed.search !== '' ||
            parsed.hash !== ''
          ) {
            return undefined;
          }
          const endpoint = matchProxyEndpoint(parsed.pathname);
          if (!endpoint) return undefined;

          const requestId = randomUUID();
          const upstreamBase = `${parsed.origin}${parsed.pathname.slice(0, -endpoint.length)}`;
          const proxiedUrl = `${serviceConfig.baseUrl}/proxy/${encodeURIComponent(upstreamBase)}${endpoint}`;

          return (async () => {
            const live = await ensureLiveForRequest();
            if (!live || stopped) {
              reportBypass(requestId, 'service_not_ready');
              recoverService();
              return await passthrough(input, init);
            }

            const original = new Request(input, init);
            const backup = original.clone();
            const proxied = new Request(proxiedUrl, original);
            proxied.headers.set('x-loom-client', 'dsh');
            proxied.headers.set('x-loom-session', call.sessionId);
            proxied.headers.set('x-loom-request-id', requestId);
            const encodedProvider = encodeHeaderValue(call.provider);
            if (encodedProvider) proxied.headers.set('x-loom-provider', encodedProvider);
            const encodedCwd = encodeHeaderValue(call.cwd);
            if (encodedCwd) proxied.headers.set('x-loom-cwd', encodedCwd);
            const encodedName = encodeHeaderValue(call.sessionName);
            if (encodedName) proxied.headers.set('x-loom-session-name', encodedName);
            if (call.purpose) proxied.headers.set('x-loom-purpose', call.purpose);
            if (call.origin) proxied.headers.set('x-loom-origin', call.origin);
            if (call.parentSession)
              proxied.headers.set('x-loom-parent-session', call.parentSession);

            let backupUsed = false;
            try {
              return await fetcher(proxied);
            } catch (error) {
              if (!original.signal.aborted && isConnectionRefusedError(error)) {
                ready = false;
                reportBypass(requestId, 'connection_refused');
                recoverService();
                backupUsed = true;
                return await passthrough(backup);
              }
              throw error;
            } finally {
              if (!backupUsed) void backup.body?.cancel().catch(() => undefined);
            }
          })();
        });

        removeStreamListener = ctx.on(
          'llm/stream',
          (options, next) => {
            if (stopped) return next();
            if (!pluginConfig.includeAuxiliary && options.purpose !== undefined) {
              return next();
            }
            const call = resolveCallContext(ctx, options);
            const downstream = als.run(call, () => next());
            return bindAsyncIterable(als, call, downstream);
          },
          { global: true },
        );

        probeService();
      }

      return () => {
        stopped = true;
        ready = false;
        removeStreamListener?.();
        removeFetch?.();
      };
    }, 'context-loom: dsh proxy lifecycle');

    ctx.inject(['commands'], (child) => {
      const commands = child.commands ?? child.get('commands');
      if (!commands) return;
      commands.register(
        createDshLoomCommand({
          baseUrl: serviceConfig.baseUrl,
          dataDir: serviceConfig.dataDir,
          enabled: pluginConfig.enabled,
          isReady: () => ready,
          setReady: (value) => {
            setReady(value);
          },
          find: () => findFn(serviceConfig.baseUrl, 1_500),
          ensure: () => ensureFn(serviceConfig),
          stop: () => stopFn(serviceConfig),
          openUrl: deps.openUrl,
        }),
      );
    });
  };
}

export const apply = createDshProxyPlugin();
export default { name, inject, apply };
