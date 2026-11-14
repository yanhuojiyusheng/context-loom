import { ensureService, serviceOptions } from '../src/service.ts';
import { PiCurrentReporter } from './pi-current.ts';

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

export function loomUrl(): string {
  return serviceOptions().baseUrl;
}

export function getPiProxyBaseUrl(upstreamBaseUrl: string, base = loomUrl()): string {
  return `${base}/proxy/${encodeURIComponent(upstreamBaseUrl)}`;
}

export function createPiProxyExtension(
  pi: PiExtensionApi,
  ensure: () => Promise<unknown> = () => ensureService(serviceOptions()),
): void {
  let ready = false;
  const current = new PiCurrentReporter(pi, loomUrl());
  pi.on('session_shutdown', () => current.stop());
  for (const event of [
    'message_end',
    'agent_settled',
    'before_agent_start',
    'session_tree',
    'session_compact',
    'thinking_level_select',
  ] as const)
    pi.on(event, (_event, ctx) => current.update(ctx));
  // pi catches event-handler errors; handled explicitly stops prompt dispatch.
  pi.on('input', async (_event, ctx) => {
    if (ready || ctx.model?.api !== 'openai-completions') return;
    try {
      await ensure();
      ready = true;
      routeModel(ctx.model, ctx);
    } catch {
      console.error('[context-loom] Request blocked: local service is unavailable.');
      return { action: 'handled' };
    }
  });
  const routedProviders = new Set<string>();
  const routeModel = (model: PiExtensionModel | undefined, ctx: PiExtensionContext): void => {
    if (!ready || model?.api !== 'openai-completions' || routedProviders.has(model.provider))
      return;
    // Provider-level baseUrl overrides every API and loses per-model upstreams.
    const models = (['chat', 'image', 'classifier'] as const).flatMap((type) =>
      ctx.modelRegistry.getModelsOfType(type, model.provider),
    );
    pi.registerProvider(model.provider, {
      models: models.map((candidate) => {
        if (candidate.api !== 'openai-completions') return candidate;
        const prefix = `${loomUrl()}/proxy/`;
        return {
          ...candidate,
          baseUrl: candidate.baseUrl.startsWith(prefix)
            ? candidate.baseUrl
            : getPiProxyBaseUrl(candidate.baseUrl),
        };
      }),
    });
    routedProviders.add(model.provider);
  };

  pi.on('session_start', async (_event, ctx) => {
    try {
      ready = false;
      await ensure();
      ready = true;
    } catch (error) {
      console.error(`[context-loom] ${error instanceof Error ? error.message : String(error)}`);
    }
    routeModel(ctx.model, ctx);
    if (ctx.sessionManager.buildSessionProjection && ctx.getSystemPrompt) current.start(ctx);
  });
  pi.on('model_select', (event, ctx) => {
    current.update(ctx);
    routeModel((event as { model?: PiExtensionModel }).model ?? ctx.model, ctx);
  });
  // bili（ACP）会在 pi 进程内拦截 fetch 并重建请求体，代理收到的是改写后的版本；
  // 这里在改写之前把原始请求送给 loom 一份，用来对照「pi 原本要发什么」。
  pi.on('before_provider_request', async (event, ctx) => {
    if (ctx.model?.api !== 'openai-completions') return;
    const payload = (event as { payload?: unknown }).payload;
    if (!payload || typeof payload !== 'object') return;
    try {
      await ensure();
      ready = true;
      await fetch(`${loomUrl()}/api/pi/payload`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: ctx.sessionManager.getSessionId(), payload }),
      });
    } catch {
      // 记录失败不能拖住转发：代理拿不到原始请求时只是少了对照，不影响请求本身。
    }
  });
  pi.on('before_provider_headers', async (event, ctx) => {
    if (ctx.model?.api !== 'openai-completions') return;
    try {
      await ensure();
      ready = true;
    } catch (error) {
      ready = false;
      console.error(
        `[context-loom] Local service is unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const headers = (event as { headers: Record<string, string | null> }).headers;
    headers['x-loom-session'] = ctx.sessionManager.getSessionId();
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
