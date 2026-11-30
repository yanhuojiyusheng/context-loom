/** Why a request went straight to the upstream without passing through Loom. */
export type BypassReason = 'connection_refused' | 'service_not_ready';

/**
 * Route only requests owned by this extension. Other fetch wrappers and requests pass through.
 * The diagnostic is written only on the branch that actually calls the upstream directly, so a
 * header-only configuration change or an unrelated proxy error never reports a bypass.
 */
export function installPiProxyTransport(options: {
  baseUrl: string;
  owns(id: string): boolean;
  ready(id: string): boolean;
  /** Called only when this request will actually be sent to the upstream directly. */
  bypass(event: { piRequestId: string; reason: BypassReason }): void;
}): () => void {
  const previous = globalThis.fetch;
  const prefix = `${options.baseUrl}/proxy/`;
  let active = true;
  const wrapped: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!active || !url.startsWith(prefix)) return previous(input, init);
    // Constructing a Request can consume its body. Leave requests owned by another layer intact.
    const headers =
      init?.headers === undefined && input instanceof Request
        ? input.headers
        : new Headers(init?.headers);
    const id = headers.get('x-loom-request-id') ?? '';
    if (!options.owns(id)) return previous(input, init);
    const target = new URL(url);
    const path = target.pathname.slice('/proxy/'.length);
    const slash = path.indexOf('/');
    if (slash < 0) return previous(input, init);
    const upstream = decodeURIComponent(path.slice(0, slash)).replace(/\/$/, '');
    const request = new Request(input, init);
    const direct = async (body: Request, reason: BypassReason) => {
      const forwarded = new Request(`${upstream}${path.slice(slash)}${target.search}`, body);
      for (const name of [...forwarded.headers.keys()])
        if (name.startsWith('x-loom-') || name === 'host') forwarded.headers.delete(name);
      options.bypass({ piRequestId: id, reason });
      return previous(forwarded);
    };
    if (!options.ready(id)) return direct(request, 'service_not_ready');
    // Keep a replayable body only for a refused local TCP connection, before any request was accepted.
    const backup = request.clone();
    try {
      return await previous(request);
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      if (
        !request.signal.aborted &&
        cause &&
        typeof cause === 'object' &&
        'code' in cause &&
        cause.code === 'ECONNREFUSED'
      )
        return direct(backup, 'connection_refused');
      throw error;
    } finally {
      void backup.body?.cancel().catch(() => undefined);
    }
  };
  globalThis.fetch = wrapped;
  return () => {
    active = false;
    // A later extension may wrap fetch too; leave its chain intact and make this layer a no-op.
    if (globalThis.fetch === wrapped) globalThis.fetch = previous;
  };
}
