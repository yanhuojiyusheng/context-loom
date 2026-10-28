import { ensureService, serviceOptions } from '../src/service.ts';

export interface PiExtensionModel {
  provider: string;
  api: string;
  baseUrl: string;
}

export interface PiExtensionContext {
  model?: PiExtensionModel;
  sessionManager: {
    getSessionId(): string;
    getLeafId(): string | null;
  };
}

export interface PiExtensionApi {
  registerProvider(provider: string, config: { baseUrl: string }): void;
  on(
    event: 'session_start' | 'model_select' | 'before_provider_headers',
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
  const upstreamByProvider = new Map<string, string>();

  const routeModel = (model: PiExtensionModel | undefined): void => {
    if (model?.api !== 'openai-completions') return;

    let upstreamBaseUrl = upstreamByProvider.get(model.provider);
    if (!upstreamBaseUrl) {
      const proxyPrefix = `${loomUrl()}/proxy/`;
      upstreamBaseUrl = model.baseUrl.startsWith(proxyPrefix)
        ? decodeURIComponent(model.baseUrl.slice(proxyPrefix.length))
        : model.baseUrl;
      upstreamByProvider.set(model.provider, upstreamBaseUrl);
    }
    pi.registerProvider(model.provider, { baseUrl: getPiProxyBaseUrl(upstreamBaseUrl) });
  };

  pi.on('session_start', async (_event, ctx) => {
    try {
      await ensure();
    } catch (error) {
      console.error(`[context-loom] ${error instanceof Error ? error.message : String(error)}`);
    }
    routeModel(ctx.model);
  });
  pi.on('model_select', (event, ctx) => {
    routeModel((event as { model?: PiExtensionModel }).model ?? ctx.model);
  });
  pi.on('before_provider_headers', (event, ctx) => {
    if (ctx.model?.api !== 'openai-completions') return;
    const headers = (event as { headers: Record<string, string | null> }).headers;
    headers['x-loom-session'] = ctx.sessionManager.getSessionId();
    const leafId = ctx.sessionManager.getLeafId();
    if (leafId) headers['x-loom-branch'] = leafId;
    else delete headers['x-loom-branch'];
  });
}

export default function piExtension(pi: PiExtensionApi): void {
  createPiProxyExtension(pi);
}
