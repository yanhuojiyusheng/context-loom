export type FetchInput = Parameters<typeof fetch>[0];
export type FetchInit = Parameters<typeof fetch>[1];

/**
 * Intercept a matching fetch call. Returning `undefined` declines ownership so the
 * next interceptor or original fetch receives the untouched arguments and body.
 */
export type FetchInterceptor = (
  input: FetchInput,
  init: FetchInit,
  passthrough: typeof fetch,
) => Promise<Response> | undefined;

type DispatcherState = {
  previous: typeof fetch;
  dispatcher: typeof fetch;
  interceptors: Set<FetchInterceptor>;
};

const dispatcherKey = Symbol.for('context-loom.fetch-dispatcher');

export const PROXY_ENDPOINTS = [
  '/chat/completions',
  '/responses',
  '/messages',
  '/interactions:createPerUserQuota',
  '/interactions',
] as const;

export type ProxyEndpoint = (typeof PROXY_ENDPOINTS)[number];

export function matchProxyEndpoint(pathname: string): ProxyEndpoint | null {
  for (const endpoint of PROXY_ENDPOINTS) {
    if (pathname.endsWith(endpoint)) return endpoint;
  }
  return null;
}

export function isConnectionRefusedError(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return Boolean(
    cause && typeof cause === 'object' && 'code' in cause && cause.code === 'ECONNREFUSED',
  );
}

export function stripLoomHeaders(headers: Headers): void {
  for (const name of [...headers.keys()]) {
    if (name.startsWith('x-loom-') || name === 'host') headers.delete(name);
  }
}

/**
 * Register a fetch interceptor on a single process-shared dispatcher so Pi and DSH
 * extensions can coexist, reload via HMR, and release closures cleanly on teardown.
 */
export function installFetchInterceptor(interceptor: FetchInterceptor): () => void {
  const globalRecord = globalThis as Record<symbol, DispatcherState | undefined>;
  let state = globalRecord[dispatcherKey];
  if (!state || globalThis.fetch !== state.dispatcher) {
    const previous = globalThis.fetch;
    const interceptors = new Set<FetchInterceptor>();
    const dispatcher: typeof fetch = (input, init) => {
      if (interceptors.size === 0) return previous(input, init);
      for (const candidate of interceptors) {
        const handled = candidate(input, init, previous);
        if (handled !== undefined) return handled;
      }
      return previous(input, init);
    };
    state = { previous, dispatcher, interceptors };
    globalRecord[dispatcherKey] = state;
    globalThis.fetch = dispatcher;
  }
  const activeState = state;
  activeState.interceptors.add(interceptor);
  return () => {
    activeState.interceptors.delete(interceptor);
    if (activeState.interceptors.size === 0 && globalThis.fetch === activeState.dispatcher) {
      globalThis.fetch = activeState.previous;
      if (globalRecord[dispatcherKey] === activeState) globalRecord[dispatcherKey] = undefined;
    }
  };
}
