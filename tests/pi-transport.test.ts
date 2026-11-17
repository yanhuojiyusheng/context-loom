import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installPiProxyTransport } from '../extensions/pi-transport.ts';

const baseUrl = 'http://127.0.0.1:18900';
const proxy = `${baseUrl}/proxy/${encodeURIComponent('https://upstream.test/v1')}/responses`;

test('ambiguous network failures and upstream HTTP errors never trigger a direct resend', async () => {
  const saved = globalThis.fetch;
  try {
    for (const result of ['ECONNRESET', 'UND_ERR_SOCKET', 503] as const) {
      let calls = 0;
      let bypasses = 0;
      globalThis.fetch = async () => {
        calls++;
        if (typeof result === 'number') return new Response('upstream failure', { status: result });
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error(result), { code: result }),
        });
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
