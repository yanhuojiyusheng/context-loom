import {
  createPiProxyExtension,
  type PiExtensionApi,
  type PiExtensionContext,
  type PiExtensionModel,
  type PiProvider,
} from '../extensions/pi.ts';

export function piProviderFixture(
  options: {
    context?: PiExtensionContext;
    providerState?: { current?: PiProvider };
    ensure?: Parameters<typeof createPiProxyExtension>[1];
    check?: () => Promise<boolean>;
    journal?: Parameters<typeof createPiProxyExtension>[2];
    send?: (
      model: PiExtensionModel,
      payload: unknown,
      headers: Parameters<PiProvider['streamSimple']>[2],
    ) => Promise<unknown>;
    api?: Partial<PiExtensionApi>;
  } = {},
) {
  const model = options.context?.model ?? {
    provider: 'test',
    api: 'openai-completions',
    baseUrl: 'https://example.com/v1',
  };
  const signal = new AbortController().signal;
  const handlers = new Map<string, Parameters<PiExtensionApi['on']>[1]>();
  const ctx: PiExtensionContext = {
    sessionManager: { getSessionId: () => 'session', getLeafId: () => null },
    ...options.context,
    model,
    signal,
    modelRegistry: { getProvider: () => getProvider() },
  };
  const original: PiProvider = {
    id: model.provider,
    streamSimple(target, value, callOptions) {
      const { payload, assistant } = value as {
        payload: Record<string, unknown>;
        assistant: Record<string, unknown>;
      };
      const result = (async () => {
        const forwarded = (await callOptions?.onPayload?.(payload, target)) ?? payload;
        await options.send?.(target, forwarded, callOptions);
        return assistant;
      })();
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'done', message: await result };
        },
        result: () => result,
      };
    },
  };
  const providerState = options.providerState ?? {};
  const getProvider = () => providerState.current ?? original;
  const replace = (value: PiProvider) => {
    providerState.current = value;
  };
  createPiProxyExtension(
    {
      ...options.api,
      registerProvider: replace,
      on: (event, handler) => {
        handlers.set(event, handler);
      },
    },
    options.ensure ?? (async () => {}),
    {
      ...(options.journal ?? { journal: false }),
      check:
        options.check ??
        (async () => {
          await options.ensure?.();
          return true;
        }),
    },
  );
  return {
    ctx,
    handlers,
    original,
    provider: getProvider,
    replace,
    start: () => handlers.get('session_start')?.({}, ctx),
    shutdown: () => handlers.get('session_shutdown')?.({}, ctx),
    request(
      payload: Record<string, unknown> = { messages: [] },
      assistant: Record<string, unknown> = { role: 'assistant', content: [] },
      headers?: Record<string, string>,
    ) {
      return getProvider()
        .streamSimple(
          ctx.model!,
          { payload, assistant },
          {
            sessionId: ctx.sessionManager.getSessionId(),
            signal,
            ...(headers ? { headers } : {}),
          },
        )
        .result();
    },
  };
}
