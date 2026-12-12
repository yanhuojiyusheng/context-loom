import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installPiProxyTransport } from '../extensions/pi-transport.ts';
import { localTransport } from '../src/local-fetch.ts';

const baseUrl = 'http://127.0.0.1:18900';
const proxy = `${baseUrl}/proxy/${encodeURIComponent('https://upstream.test/v1')}/responses`;

test('ambiguous network failures and upstream HTTP errors never trigger a direct resend', async () => {
  const saved = globalThis.fetch;
  const savedLocal = localTransport.fetch;
  try {
    for (const result of ['ECONNRESET', 'UND_ERR_SOCKET', 503] as const) {
      let calls = 0;
      let bypasses = 0;
      const failLocal: typeof fetch = async () => {
        calls++;
        if (typeof result === 'number') return new Response('upstream failure', { status: result });
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error(result), { code: result }),
        });
      };
      localTransport.fetch = failLocal;
      globalThis.fetch = async () => {
        calls++;
        throw new Error('must not resend directly');
      };
      const stop = installPiProxyTransport({
        baseUrl,
        owns: (id) => id === 'owned',
        ready: () => true,
        bypass: () => {
          bypasses++;
        },
      });
      try {
        const sent = fetch(proxy, {
          method: 'POST',
          headers: { 'x-loom-request-id': 'owned' },
          body: '{}',
        });
        if (typeof result === 'number') assert.equal((await sent).status, result);
        else await assert.rejects(sent, /fetch failed/);
        assert.equal(calls, 1);
        assert.equal(bypasses, 0);
      } finally {
        stop();
      }
    }
  } finally {
    localTransport.fetch = savedLocal;
    globalThis.fetch = saved;
  }
});

test('transport reports the direct branch only, with the owning request id and reason', async () => {
  const saved = globalThis.fetch;
  const savedLocal = localTransport.fetch;
  const urls: string[] = [];
  const events: Array<{ piRequestId: string; reason: string }> = [];
  let stop: (() => void) | undefined;
  try {
    // Not ready: the request is sent upstream and reported once as service_not_ready.
    globalThis.fetch = async (input) => {
      urls.push(input instanceof Request ? input.url : String(input));
      return new Response('ok');
    };
    stop = installPiProxyTransport({
      baseUrl,
      owns: (id) => id === 'owned',
      ready: () => false,
      bypass: (event) => {
        events.push(event);
      },
    });
    await fetch(proxy, { headers: { 'x-loom-request-id': 'owned' } });
    assert.deepEqual(events, [{ piRequestId: 'owned', reason: 'service_not_ready' }]);
    events.length = 0;
    // A request this extension does not own never reports a bypass.
    await fetch(proxy, { headers: { 'x-loom-request-id': 'other' } });
    assert.deepEqual(events, [] as typeof events);
    stop();

    // A refused local connection resends the same body upstream and reports connection_refused.
    const bodies: string[] = [];
    localTransport.fetch = async (input, init) => {
      const request = new Request(input, init);
      bodies.push(await request.clone().text());
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      });
    };
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      bodies.push(await request.clone().text());
      urls.push(request.url);
      return new Response('direct reply');
    };
    stop = installPiProxyTransport({
      baseUrl,
      owns: (id) => id === 'owned',
      ready: () => true,
      bypass: (event) => {
        events.push(event);
      },
    });
    const reply = await fetch(proxy, {
      method: 'POST',
      headers: { 'x-loom-request-id': 'owned' },
      body: '{"fixture":true}',
    });
    assert.equal(await reply.text(), 'direct reply');
    assert.deepEqual(bodies, ['{"fixture":true}', '{"fixture":true}']);
    assert.deepEqual(events, [{ piRequestId: 'owned', reason: 'connection_refused' }]);
    assert.equal(urls.at(-1), 'https://upstream.test/v1/responses');
  } finally {
    stop?.();
    localTransport.fetch = savedLocal;
    globalThis.fetch = saved;
  }
});

test('transport scopes ownership and preserves wrappers installed after it on reload', async () => {
  const saved = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return new Response('ok');
  };
  const stop = installPiProxyTransport({
    baseUrl,
    owns: (id) => id === 'owned',
    ready: () => false,
    bypass: () => {},
  });
  const loom = globalThis.fetch;
  const later: typeof fetch = (input, init) => loom(input, init);
  globalThis.fetch = later;
  try {
    await fetch(proxy, { headers: { 'x-loom-request-id': 'other-session' } });
    await fetch(proxy, { headers: { 'x-loom-request-id': 'owned' } });
    assert.deepEqual(urls, [proxy, 'https://upstream.test/v1/responses']);
    stop();
    assert.equal(globalThis.fetch, later);
    await fetch(proxy, { headers: { 'x-loom-request-id': 'owned' } });
    assert.equal(urls[2], proxy, 'an unloaded layer becomes a no-op');
  } finally {
    stop();
    globalThis.fetch = saved;
  }
});

test('multiple sessions share one dispatcher and malformed proxy URLs pass through safely', async () => {
  const saved = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return new Response('ok');
  };
  const stopA = installPiProxyTransport({
    baseUrl,
    owns: (id) => id === 'a',
    ready: () => false,
    bypass: () => {},
  });
  const shared = globalThis.fetch;
  const stopB = installPiProxyTransport({
    baseUrl,
    owns: (id) => id === 'b',
    ready: () => false,
    bypass: () => {},
  });
  try {
    assert.equal(globalThis.fetch, shared, 'sibling sessions reuse one fetch dispatcher');
    stopA();
    assert.equal(globalThis.fetch, shared);
    await fetch(`${baseUrl}/proxy/%E0%A4%A/responses`, {
      headers: { 'x-loom-request-id': 'b' },
    });
    assert.equal(urls[0], `${baseUrl}/proxy/%E0%A4%A/responses`);
    stopB();
    assert.notEqual(globalThis.fetch, shared, 'unloading all sessions restores original fetch');
  } finally {
    stopA();
    stopB();
    globalThis.fetch = saved;
  }
});
