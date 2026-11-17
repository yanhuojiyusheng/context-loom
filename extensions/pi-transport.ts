/** Route only requests owned by this extension. Other fetch wrappers and requests pass through. */
export function installPiProxyTransport(options: {
  baseUrl: string;
  owns(id: string): boolean;
  ready(): boolean;
  bypass(): void;
}): () => void {
  const previous = globalThis.fetch;
  const prefix = `${options.baseUrl}/proxy/`;
  let active = true;
  const wrapped: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!active || !url.startsWith(prefix)) return previous(input, init);
    const request = new Request(input, init);
    if (!options.owns(request.headers.get('x-loom-request-id') ?? '')) return previous(input, init);
    const target = new URL(url);
    const path = target.pathname.slice('/proxy/'.length);
    const slash = path.indexOf('/');
    if (slash < 0) return previous(input, init);
    const upstream = decodeURIComponent(path.slice(0, slash)).replace(/\/$/, '');
    const direct = async (body: Request) => {
      const forwarded = new Request(`${upstream}${path.slice(slash)}${target.search}`, body);
      for (const name of [...forwarded.headers.keys()])
        if (name.startsWith('x-loom-') || name === 'host') forwarded.headers.delete(name);
      options.bypass();
      return previous(forwarded);
    };
    if (!options.ready()) return direct(request);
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
        return direct(backup);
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
