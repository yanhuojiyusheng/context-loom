import { localFetch, localFetchPassthrough } from '../src/local-fetch.ts';

/** Why a request went straight to the upstream without passing through Loom. */
export type BypassReason = 'connection_refused' | 'service_not_ready';

type TransportHandler = {
  prefix: string;
  owns(id: string): boolean;
  ready(id: string): boolean;
  bypass(event: { piRequestId: string; reason: BypassReason }): void;
};

type DispatcherState = {
  previous: typeof fetch;
  dispatcher: typeof fetch;
  handlers: Set<TransportHandler>;
};

const dispatcherKey = Symbol.for('context-loom.pi.transport-dispatcher');

/**
 * Route only requests owned by this extension. Other fetch wrappers and requests pass through.
 * A shared dispatcher keeps handlers in a Set so unloading any session releases its closure even
 * when another wrapper sits above fetch.
 */
export function installPiProxyTransport(options: {
  baseUrl: string;
  owns(id: string): boolean;
  ready(id: string): boolean;
  /** Called only when this request will actually be sent to the upstream directly. */
  bypass(event: { piRequestId: string; reason: BypassReason }): void;
}): () => void {
  const handler: TransportHandler = {
    prefix: `${options.baseUrl}/proxy/`,
    owns: options.owns,
    ready: options.ready,
    bypass: options.bypass,
  };
  const globalRecord = globalThis as Record<symbol, DispatcherState | undefined>;
  let state = globalRecord[dispatcherKey];
  if (!state || globalThis.fetch !== state.dispatcher) {
    const previous = globalThis.fetch;
    const handlers = new Set<TransportHandler>();
    const dispatcher: typeof fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (handlers.size === 0) return previous(input, init);
        const url = input instanceof Request ? input.url : String(input);
        let matched: TransportHandler | undefined;
        let id = '';
        for (const candidate of handlers) {
          if (!url.startsWith(candidate.prefix)) continue;
          // Constructing a Request can consume its body. Leave requests owned by another layer intact.
          if (!id) {
            const headers =
              init?.headers === undefined && input instanceof Request
                ? input.headers
                : new Headers(init?.headers);
            id = headers.get('x-loom-request-id') ?? '';
          }
          if (id && candidate.owns(id)) {
            matched = candidate;
            break;
          }
        }
        if (!matched) return previous(input, init);
        let target: URL;
        let upstream: string;
        let path: string;
        let slash: number;
        try {
          target = new URL(url);
          path = target.pathname.slice('/proxy/'.length);
          slash = path.indexOf('/');
          if (slash < 0) return previous(input, init);
          upstream = decodeURIComponent(path.slice(0, slash)).replace(/\/$/, '');
        } catch {
          return previous(input, init);
        }
        const request = new Request(input, init);
        const direct = async (body: Request, reason: BypassReason) => {
          const forwarded = new Request(`${upstream}${path.slice(slash)}${target.search}`, body);
          for (const name of [...forwarded.headers.keys()])
            if (name.startsWith('x-loom-') || name === 'host') forwarded.headers.delete(name);
          matched.bypass({ piRequestId: id, reason });
          return await previous(forwarded);
        };
        if (!matched.ready(id)) return await direct(request, 'service_not_ready');
        // Keep a replayable body only for a refused local TCP connection, before any request was accepted.
        const backup = request.clone();
        let backupUsed = false;
        try {
          return await localFetch(request, undefined, previous);
        } catch (error) {
          const cause = error instanceof Error ? error.cause : undefined;
          if (
            !request.signal.aborted &&
            cause &&
            typeof cause === 'object' &&
            'code' in cause &&
            cause.code === 'ECONNREFUSED'
          ) {
            backupUsed = true;
            return await direct(backup, 'connection_refused');
          }
          throw error;
        } finally {
          if (!backupUsed) void backup.body?.cancel().catch(() => undefined);
        }
      },
      { [localFetchPassthrough]: previous },
    );
    state = { previous, dispatcher, handlers };
    globalRecord[dispatcherKey] = state;
    globalThis.fetch = dispatcher;
  }
  const activeState = state;
  activeState.handlers.add(handler);
  return () => {
    activeState.handlers.delete(handler);
    if (activeState.handlers.size === 0 && globalThis.fetch === activeState.dispatcher) {
      globalThis.fetch = activeState.previous;
      if (globalRecord[dispatcherKey] === activeState) globalRecord[dispatcherKey] = undefined;
    }
  };
}
