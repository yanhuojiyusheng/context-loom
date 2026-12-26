import { localFetch } from '../src/local-fetch.ts';
import {
  installFetchInterceptor,
  isConnectionRefusedError,
  stripLoomHeaders,
} from './shared/proxy-transport.ts';

/** Why a request went straight to the upstream without passing through Loom. */
export type BypassReason = 'connection_refused' | 'service_not_ready';

/**
 * Route only requests owned by this extension. Other fetch wrappers and requests pass through.
 * Uses the shared dispatcher so unloading any session releases its closure even when another
 * wrapper sits above fetch.
 */
export function installPiProxyTransport(options: {
  baseUrl: string;
  owns(id: string): boolean;
  ready(id: string): boolean;
  /** Called only when this request will actually be sent to the upstream directly. */
  bypass(event: { piRequestId: string; reason: BypassReason }): void;
}): () => void {
  const prefix = `${options.baseUrl}/proxy/`;
  return installFetchInterceptor((input, init, previous) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(prefix)) return undefined;
    // Constructing a Request can consume its body. Leave requests owned by another layer intact.
    const headers =
      init?.headers === undefined && input instanceof Request
        ? input.headers
        : new Headers(init?.headers);
    const id = headers.get('x-loom-request-id') ?? '';
    if (!id || !options.owns(id)) return undefined;
    let target: URL;
    let upstream: string;
    let path: string;
    let slash: number;
    try {
      target = new URL(url);
      path = target.pathname.slice('/proxy/'.length);
      slash = path.indexOf('/');
      if (slash < 0) return undefined;
      upstream = decodeURIComponent(path.slice(0, slash)).replace(/\/$/, '');
    } catch {
      return undefined;
    }
    return (async () => {
      const request = new Request(input, init);
      const direct = async (body: Request, reason: BypassReason) => {
        const forwarded = new Request(`${upstream}${path.slice(slash)}${target.search}`, body);
        stripLoomHeaders(forwarded.headers);
        options.bypass({ piRequestId: id, reason });
        return await previous(forwarded);
      };
      if (!options.ready(id)) return await direct(request, 'service_not_ready');
      // Keep a replayable body only for a refused local TCP connection, before any request was accepted.
      const backup = request.clone();
      let backupUsed = false;
      try {
        return await localFetch(request);
      } catch (error) {
        if (!request.signal.aborted && isConnectionRefusedError(error)) {
          backupUsed = true;
          return await direct(backup, 'connection_refused');
        }
        throw error;
      } finally {
        if (!backupUsed) void backup.body?.cancel().catch(() => undefined);
      }
    })();
  });
}
