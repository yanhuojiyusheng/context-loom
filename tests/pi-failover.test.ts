import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import {
  createPiProxyExtension,
  type PiExtensionApi,
  type PiExtensionContext,
  type PiExtensionModel,
} from '../extensions/pi.ts';

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

for (const stage of ['probe failure', 'connection refused after probe'] as const)
  test(`the current resolved request goes direct on ${stage}, without Loom headers`, async () => {
    const seen: { path: string; headers: Record<string, unknown>; body: string }[] = [];
    const upstream = createServer(async (req, res) => {
      let body = '';
      for await (const part of req) body += part;
      seen.push({ path: req.url ?? '', headers: req.headers, body });
      res.end('direct reply');
    });
    const upstreamUrl = await listen(upstream);
    const loom = createServer((_req, res) => res.end('{}'));
    const loomUrl = await listen(loom);
    // Match a real successful service probe before the service disappears.
    await (await fetch(loomUrl)).arrayBuffer();
    const saved = process.env.LOOM_URL;
    process.env.LOOM_URL = loomUrl;
    let available = true;
    let models: PiExtensionModel[] = [
      { id: 'chat', provider: 'test', api: 'openai-completions', baseUrl: `${upstreamUrl}/v1` },
    ];
    const handlers = new Map<string, Parameters<PiExtensionApi['on']>[1]>();
    const previousFetch = globalThis.fetch;
    let closed = false;
    if (stage === 'connection refused after probe')
      globalThis.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (closed && url.startsWith(`${loomUrl}/proxy/`))
          throw new TypeError('fetch failed', {
            cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
          });
        return previousFetch(input, init);
      };
    const ctx: PiExtensionContext = {
      model: models[0]!,
      modelRegistry: { getModelsOfType: (type) => (type === 'chat' ? models : []) },
      sessionManager: { getSessionId: () => 'failover-session', getLeafId: () => null },
    };
    createPiProxyExtension(
      {
        registerProvider: (_provider, config) => {
          models = config.models;
          ctx.model = models[0]!;
        },
        on: (event, handler) => handlers.set(event, handler),
      },
      async () => {
        if (!available) throw new Error('service unavailable');
      },
      { journal: false },
    );
    const warnings: string[] = [];
    const previousError = console.error;
    console.error = (...values: unknown[]) => {
      warnings.push(values.join(' '));
    };
    try {
      await handlers.get('session_start')?.({}, ctx);
      assert(ctx.model?.baseUrl.startsWith(loomUrl));
      // Pi resolves auth/baseUrl before before_provider_headers; registry changes are too late.
      const resolved = { ...ctx.model! };
      if (stage === 'probe failure') {
        available = false;
        await close(loom);
        closed = true;
      }
      const headers: Record<string, string | null> = { authorization: 'Bearer fixture-key' };
      await handlers.get('before_provider_headers')?.({ headers }, ctx);
      if (!closed) {
        await close(loom);
        closed = true;
      }
      const body = JSON.stringify({
        model: 'chat',
        messages: [{ role: 'user', content: 'Keep this body 中文' }],
      });
      const response = await fetch(`${resolved.baseUrl}/chat/completions?fixture=yes`, {
        method: 'POST',
        headers: headers as Record<string, string>,
        body,
      });
      assert.equal(await response.text(), 'direct reply');
      assert.equal(seen.length, 1);
      assert.equal(seen[0]?.path, '/v1/chat/completions?fixture=yes');
      assert.equal(seen[0]?.body, body);
      assert.equal(seen[0]?.headers.authorization, 'Bearer fixture-key');
      assert(!Object.keys(seen[0]!.headers).some((name) => name.startsWith('x-loom-')));
      assert(
        warnings.some((value) => /直连/.test(value) && /记录可能缺失/.test(value)),
        'the bypass must be visible',
      );
    } finally {
      await handlers.get('session_shutdown')?.({}, ctx);
      globalThis.fetch = previousFetch;
      console.error = previousError;
      if (!closed) await close(loom);
      await close(upstream);
      if (saved === undefined) delete process.env.LOOM_URL;
      else process.env.LOOM_URL = saved;
    }
  });
