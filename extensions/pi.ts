import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DiagnosticLog, directoryKey } from '../src/diagnostic-log.ts';
import {
  PiJournalReplayError,
  type PiReplayRecord,
  PiRequestJournal,
} from '../src/pi-request-journal.ts';
import { ensureService, reportStartupConfigurationError, serviceOptions } from '../src/service.ts';
import { PiCurrentReporter } from './pi-current.ts';
import { installPiProxyTransport } from './pi-transport.ts';

export interface PiExtensionModel {
  id?: string;
  provider: string;
  api: string;
  baseUrl: string;
}

export interface PiExtensionContext {
  model?: PiExtensionModel;
  getSystemPrompt?(): string;
  isIdle?(): boolean;
  modelRegistry: {
    getModelsOfType(
      type: 'chat' | 'image' | 'classifier',
      provider: string,
    ): readonly PiExtensionModel[];
  };
  sessionManager: {
    getSessionId(): string;
    getLeafId(): string | null;
    getSessionName?(): string | undefined;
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
  registerProvider(provider: string, config: { models: PiExtensionModel[] }): void;
  on(
    event:
      | 'session_start'
      | 'model_select'
      | 'before_provider_request'
      | 'before_provider_headers'
      | 'input'
      | 'session_shutdown'
      | 'message_end'
      | 'agent_settled'
      | 'before_agent_start'
      | 'session_tree'
      | 'session_compact'
      | 'thinking_level_select',
    handler: (event: unknown, ctx: PiExtensionContext) => unknown,
  ): void;
}

function supportedApi(api: string | undefined): boolean {
  return api === 'openai-completions' || api === 'openai-responses' || api === 'anthropic-messages';
}

export function loomUrl(): string {
  return serviceOptions().baseUrl;
}

export function getPiProxyBaseUrl(upstreamBaseUrl: string, base = loomUrl()): string {
  return `${base}/proxy/${encodeURIComponent(upstreamBaseUrl)}`;
}

export function createPiProxyExtension(
  pi: PiExtensionApi,
  ensure: () => Promise<unknown> = () => ensureService(),
  options: { journal?: PiRequestJournal | false } = {},
): void {
  let config: ReturnType<typeof serviceOptions>;
  try {
    config = serviceOptions();
  } catch (error) {
    void reportStartupConfigurationError(error);
    throw error;
  }
  let ready = false;
  // One long-lived writer for this Pi process: transport events share the startup diagnostic
  // stream so `loom logs` shows them together, and batching avoids a file write per request.
  const diagnostics = new DiagnosticLog(
    join(config.dataDir, 'startup.jsonl'),
    join(homedir(), '.context-loom-startup.jsonl'),
  );
  const replayAbort = new AbortController();
  const journalWarnings = new Map<string, { count: number; reportedAt: number }>();
  const warnJournal = (kind: string, text: string) => {
    const now = Date.now();
    const state = journalWarnings.get(kind);
    const count = state ? state.count + 1 : 1;
    if (state && now - state.reportedAt < 30_000) {
      state.count = count;
      return;
    }
    journalWarnings.set(kind, { count, reportedAt: now });
    console.error(`[context-loom] ${text}${count > 1 ? `（30 秒内累计 ${count} 次）` : ''}`);
  };
  const reasonOf = (error: unknown) => {
    if (error instanceof Error && error.name === 'TimeoutError')
      return '补录确认等待超时（服务繁忙时也可能发生）';
    return error instanceof Error ? error.message : String(error);
  };
  const reportJournalError = (error: unknown) => {
    const cancelled = (cause: unknown) =>
      replayAbort.signal.aborted && cause instanceof Error && cause.name === 'AbortError';
    // The replay pass reports one failure per operation, so the terminal hint stays truthful.
    const failures = error instanceof PiJournalReplayError ? error.failures : [];
    if (!failures.length) {
      if (cancelled(error)) return;
      const reason = reasonOf(error);
      warnJournal(`pass|${reason}`, `临时存档尚未补录，文件已保留：${reason}`);
      return;
    }
    for (const failure of failures) {
      if (cancelled(failure.cause)) continue;
      const reason = reasonOf(failure.cause);
      const text =
        failure.stage === 'cleanup'
          ? `补录已确认，临时文件清理失败，将在下次扫描重试：${reason}`
          : failure.stage === 'send'
            ? `临时存档确认未取得，文件已保留：${reason}`
            : failure.stage === 'directory'
              ? `临时存档目录读取失败，文件已保留：${reason}`
              : `临时存档读取失败，文件已保留：${reason}`;
      warnJournal(`${failure.stage}|${reason}`, text);
    }
  };
  const reportJournalWriteError = (error: unknown) => {
    const reason = reasonOf(error);
    warnJournal(`write|${reason}`, `临时存档写入失败：${reason}`);
  };
  const journal =
    options.journal === false
      ? undefined
      : (options.journal ??
        new PiRequestJournal(join(config.dataDir, 'pi-pending'), async (record) => {
          if (!ready) return false;
          const response = await fetch(`${loomUrl()}/api/pi/replay`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(record),
            signal: AbortSignal.any([
              replayAbort.signal,
              AbortSignal.timeout(record.request === undefined ? 5_000 : 30_000),
            ]),
          });
          return (
            response.ok && ((await response.json()) as { persisted?: boolean }).persisted === true
          );
        }));
  const replay = () => {
    if (!ready) return;
    void journal?.replay().catch(reportJournalError);
  };
  let replayTimer: ReturnType<typeof setInterval> | undefined;
  let attempt: PiReplayRecord | undefined;
  const journaled = new Set<string>();
  const current = new PiCurrentReporter(pi, config.baseUrl);
  let bypassed: string | undefined;
  const stopTransport = installPiProxyTransport({
    baseUrl: config.baseUrl,
    owns: (id) => id !== '' && id === attempt?.id,
    ready: () => ready,
    bypass: ({ piRequestId, reason }) => {
      ready = false;
      current.stop();
      // The event says "at least one attempt went direct" even when the terminal hint is deduped.
      diagnostics.writeDiagnostic({
        event: 'request_bypassed',
        reason,
        piRequestId,
        directoryKey: directoryKey(config.dataDir),
      });
      if (bypassed === attempt?.id) return;
      bypassed = attempt?.id;
      console.error(
        reason === 'connection_refused'
          ? '[context-loom] 本地连接被拒绝，本次请求已直连原始上游，未经过 Loom，记录可能缺失。'
          : '[context-loom] Loom 未就绪，本次请求已直连原始上游，记录可能缺失。',
      );
    },
  });
  const setReady = (value: boolean, ctx: PiExtensionContext) => {
    if (ready === value) return;
    ready = value;
    if (!ready) current.stop();
    else if (ctx.sessionManager.buildSessionProjection && ctx.getSystemPrompt) current.start(ctx);
  };
  pi.on('session_shutdown', async (_event, ctx) => {
    setReady(false, ctx);
    stopTransport();
    if (replayTimer) clearInterval(replayTimer);
    replayAbort.abort();
    // Flush queued transport events before the process loses its only writer.
    const flushed = diagnostics.flush(500);
    const stopped = journal?.stop().catch(reportJournalError);
    // pi keeps provider overrides across reloads, including when Loom was uninstalled.
    const prefix = `${loomUrl()}/proxy/`;
    for (const provider of routedProviders) {
      const models = (['chat', 'image', 'classifier'] as const).flatMap((type) =>
        ctx.modelRegistry
          .getModelsOfType(type, provider)
          .map((model) =>
            type === 'chat' && supportedApi(model.api) && model.baseUrl.startsWith(prefix)
              ? { ...model, baseUrl: decodeURIComponent(model.baseUrl.slice(prefix.length)) }
              : model,
          ),
      );
      pi.registerProvider(provider, { models });
    }
    routedProviders.clear();
    await stopped;
    await flushed;
  });
  pi.on('message_end', async (event, ctx) => {
    current.update(ctx);
    const message = (event as { message?: Record<string, unknown> }).message;
    if (
      message?.role !== 'assistant' ||
      !attempt ||
      attempt.sessionId !== ctx.sessionManager.getSessionId() ||
      !journaled.has(attempt.id)
    )
      return;
    const id = attempt.id;
    journaled.delete(id);
    await journal?.finish(id, message, { replay: false }).catch(reportJournalWriteError);
    replay();
  });
  for (const event of [
    'agent_settled',
    'before_agent_start',
    'session_tree',
    'session_compact',
    'thinking_level_select',
  ] as const)
    pi.on(event, (_event, ctx) => current.update(ctx));
  // Startup failure leaves the original provider usable; never consume the user's input.
  pi.on('input', async (_event, ctx) => {
    if (ready || !supportedApi(ctx.model?.api)) return;
    try {
      await ensure();
      setReady(true, ctx);
      routeModel(ctx.model, ctx);
    } catch {
      console.error('[context-loom] Local service is unavailable; continuing without capture.');
    }
  });
  const routedProviders = new Set<string>();
  const routeModel = (model: PiExtensionModel | undefined, ctx: PiExtensionContext): void => {
    if (!ready || !model || !supportedApi(model.api) || routedProviders.has(model.provider)) return;
    // Provider-level baseUrl overrides every API and loses per-model upstreams.
    const models = (['chat', 'image', 'classifier'] as const).flatMap((type) =>
      ctx.modelRegistry.getModelsOfType(type, model.provider).map((candidate) => {
        if (type !== 'chat' || !supportedApi(candidate.api)) return candidate;
        const prefix = `${loomUrl()}/proxy/`;
        return {
          ...candidate,
          baseUrl: candidate.baseUrl.startsWith(prefix)
            ? candidate.baseUrl
            : getPiProxyBaseUrl(candidate.baseUrl),
        };
      }),
    );
    pi.registerProvider(model.provider, { models });
    routedProviders.add(model.provider);
  };

  pi.on('session_start', async (_event, ctx) => {
    try {
      setReady(false, ctx);
      await ensure();
      setReady(true, ctx);
    } catch (error) {
      console.error(`[context-loom] ${error instanceof Error ? error.message : String(error)}`);
    }
    routeModel(ctx.model, ctx);
    if (journal && !replayTimer) replayTimer = setInterval(replay, 5_000).unref();
    replay();
  });
  pi.on('model_select', (event, ctx) => {
    current.update(ctx);
    routeModel((event as { model?: PiExtensionModel }).model ?? ctx.model, ctx);
  });
  // bili（ACP）会在 pi 进程内拦截 fetch 并重建请求体，代理收到的是改写后的版本；
  // 这里在改写之前把原始请求送给 loom 一份，用来对照「pi 原本要发什么」。
  pi.on('before_provider_request', async (event, ctx) => {
    if (!supportedApi(ctx.model?.api)) return;
    const payload = (event as { payload?: unknown }).payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    attempt ??= {
      id: randomUUID(),
      sessionId: ctx.sessionManager.getSessionId(),
      branchId: ctx.sessionManager.getLeafId(),
      createdAt: new Date().toISOString(),
    };
    if (journal) {
      try {
        await journal.begin({ ...attempt, request: payload as Record<string, unknown> });
        journaled.add(attempt.id);
      } catch (error) {
        reportJournalWriteError(error);
      }
    }
    if (!ready) return;
    try {
      const response = await fetch(`${loomUrl()}/api/pi/payload`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: ctx.sessionManager.getSessionId(), payload }),
        signal: AbortSignal.timeout(1000),
      });
      await response.body?.cancel();
    } catch {
      // 记录失败不能拖住转发：代理拿不到原始请求时只是少了对照，不影响请求本身。
    }
  });
  pi.on('before_provider_headers', async (event, ctx) => {
    if (!supportedApi(ctx.model?.api)) return;
    attempt = {
      id: randomUUID(),
      sessionId: ctx.sessionManager.getSessionId(),
      branchId: ctx.sessionManager.getLeafId(),
      sessionName: ctx.sessionManager.getSessionName?.() ?? null,
      createdAt: new Date().toISOString(),
    };
    try {
      await ensure();
      setReady(true, ctx);
    } catch (error) {
      setReady(false, ctx);
      console.error(
        `[context-loom] Local service is unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (ctx.model?.baseUrl.startsWith(`${loomUrl()}/proxy/`))
      routedProviders.add(ctx.model.provider);
    if (!ready && !routedProviders.has(ctx.model?.provider ?? '')) {
      console.error('[context-loom] 本次请求使用原始上游地址，未经过 Loom，记录可能缺失。');
      return;
    }
    const headers = (event as { headers: Record<string, string | null> }).headers;
    headers['x-loom-session'] = ctx.sessionManager.getSessionId();
    headers['x-loom-request-id'] = attempt.id;
    const leafId = ctx.sessionManager.getLeafId();
    if (leafId) headers['x-loom-branch'] = leafId;
    else delete headers['x-loom-branch'];
    // 会话可随时在 pi 里重命名，所以每次请求都带上当时的名字。HTTP 头只接受
    // Latin-1 字节，中文标题要百分号编码后再发。
    const name = ctx.sessionManager
      .getSessionName?.()
      ?.replace(/[\r\n\t]+/g, ' ')
      .trim();
    if (name) headers['x-loom-session-name'] = encodeURIComponent(name);
    else delete headers['x-loom-session-name'];
  });
}

export default function piExtension(pi: PiExtensionApi): void {
  createPiProxyExtension(pi);
}
