import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { installPiProxyTransport } from '../extensions/pi-transport.ts';
import { localFetch, localHttpFetch, localTransport } from '../src/local-fetch.ts';
import { findService } from '../src/service.ts';

const runNode = promisify(execFile);

async function listen(server: Server): Promise<{ port: number; baseUrl: string }> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return { port: address.port, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test('localHttpFetch streams SSE incrementally and forwards headers, body, errors and aborts', async () => {
  let sendSecondChunk: (() => void) | undefined;
  const server = createServer(async (req, res) => {
    if (req.url === '/stream') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      assert.equal(req.method, 'POST');
      assert.equal(req.headers['x-loom-request-id'], 'req-1');
      assert.equal(Buffer.concat(chunks).toString('utf8'), '{"hello":"loom"}');
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-multi': ['a', 'b'],
      });
      res.write('data: first\n\n');
      await new Promise<void>((resolve) => {
        sendSecondChunk = resolve;
      });
      res.end('data: second\n\n');
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'http://127.0.0.1:1/other' });
      res.end();
      return;
    }
    if (req.url === '/hang') {
      return;
    }
    if (req.url === '/no-content') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === '/not-modified') {
      res.writeHead(304, { etag: '"v1"' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const { baseUrl } = await listen(server);
  try {
    // Streaming request via Web Request (same shape pi-transport passes) + incremental SSE read.
    const request = new Request(`${baseUrl}/stream`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-loom-request-id': 'req-1',
      },
      body: '{"hello":"loom"}',
    });
    const response = await localHttpFetch(request);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-multi'), 'a, b');
    assert.ok(response.body);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    assert.equal(first.done, false);
    assert.equal(decoder.decode(first.value), 'data: first\n\n');
    assert.ok(sendSecondChunk, 'first SSE chunk must arrive before the server finishes');
    sendSecondChunk();
    const second = await reader.read();
    assert.equal(second.done, false);
    assert.equal(decoder.decode(second.value), 'data: second\n\n');
    assert.equal((await reader.read()).done, true);

    // 204 and 304 return a null body without throwing or being rejected as redirects.
    const empty = await localHttpFetch(`${baseUrl}/no-content`);
    assert.equal(empty.status, 204);
    assert.equal(await empty.text(), '');

    const notModified = await localHttpFetch(`${baseUrl}/not-modified`);
    assert.equal(notModified.status, 304);
    assert.equal(notModified.headers.get('etag'), '"v1"');
    assert.equal(await notModified.text(), '');

    // redirect: 'error' rejects on 3xx responses.
    await assert.rejects(
      localHttpFetch(`${baseUrl}/redirect`, { redirect: 'error' }),
      /fetch failed/,
    );

    // AbortSignal.timeout preserves TimeoutError name.
    await assert.rejects(
      localHttpFetch(`${baseUrl}/hang`, { signal: AbortSignal.timeout(80) }),
      (error: unknown) => error instanceof Error && error.name === 'TimeoutError',
    );
  } finally {
    sendSecondChunk?.();
    await closeServer(server);
  }

  // Closed loopback port produces TypeError('fetch failed', { cause }) with the socket error code
  // (ECONNREFUSED on native OSes; WSL2 mirrored loopback relay can also emit ECONNRESET).
  const closed = createServer();
  const { baseUrl: closedBase } = await listen(closed);
  await closeServer(closed);
  await assert.rejects(localHttpFetch(`${closedBase}/api/status`), (error: unknown) => {
    assert.ok(error instanceof TypeError);
    assert.equal(error.message, 'fetch failed');
    const cause = error.cause as { code?: string } | undefined;
    assert.ok(cause?.code === 'ECONNREFUSED' || cause?.code === 'ECONNRESET');
    return true;
  });
});

test('localHttpFetch rejects redirect follow instead of returning 3xx and returns manual responses', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(302, { location: '/final' });
    res.end('redirect');
  });
  const { baseUrl } = await listen(server);
  try {
    await assert.rejects(localHttpFetch(`${baseUrl}/redirect`), (error: unknown) => {
      assert.ok(error instanceof TypeError);
      assert.equal(error.message, 'fetch failed');
      assert.match(String((error.cause as Error | undefined)?.message), /follow is not supported/);
      return true;
    });
    await assert.rejects(
      localHttpFetch(`${baseUrl}/redirect`, { redirect: 'follow' }),
      /fetch failed/,
    );
    const manual = await localHttpFetch(`${baseUrl}/redirect`, { redirect: 'manual' });
    assert.equal(manual.status, 302);
    assert.equal(manual.headers.get('location'), '/final');
    assert.equal(await manual.text(), 'redirect');
  } finally {
    await closeServer(server);
  }
});

test('localFetch and findService bypass HTTP_PROXY when NO_PROXY uses Windows-style 127.* wildcard', async () => {
  let proxyHits = 0;
  const badProxy = createServer((_req, res) => {
    proxyHits++;
    res.writeHead(502);
    res.end();
  });
  badProxy.on('connect', (_req, socket) => {
    proxyHits++;
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  let loomProxyHits = 0;
  const loom = createServer((req, res) => {
    if (req.url === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          service: 'context-loom',
          protocolVersion: 1,
          pid: process.pid,
          dataDir: '/tmp/loom-proxy-test',
        }),
      );
      return;
    }
    if (req.url?.startsWith('/proxy/')) {
      loomProxyHits++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"ok":true}\n\n');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const { baseUrl: proxyUrl } = await listen(badProxy);
  const { baseUrl: loomUrl } = await listen(loom);
  const serviceModule = new URL('../src/service.ts', import.meta.url).href;
  const transportModule = new URL('../extensions/pi-transport.ts', import.meta.url).href;
  try {
    // Run a child Node 24 process with NODE_USE_ENV_PROXY=1 and NO_PROXY=127.*,localhost
    // (the exact WSL/Windows proxy shape that breaks undici for 127.0.0.1).
    const script = `
      import assert from 'node:assert/strict';
      import { findService } from ${JSON.stringify(serviceModule)};
      import { installPiProxyTransport } from ${JSON.stringify(transportModule)};

      const loomUrl = ${JSON.stringify(loomUrl)};
      // Confirm bare Node fetch DOES hit the broken proxy with NO_PROXY=127.* (either CONNECT
      // tunnel rejection or direct 502 proxy response).
      const rawStatus = await fetch(loomUrl + '/api/status').then(
        (res) => res.status,
        () => 0,
      );
      assert.notEqual(rawStatus, 200);

      // Install Loom's transport dispatcher first (matching Pi's extension lifecycle).
      const stop = installPiProxyTransport({
        baseUrl: loomUrl,
        owns: (id) => id === 'req-proxy-1',
        ready: () => true,
        bypass: () => { throw new Error('must not bypass healthy local Loom'); },
      });
      try {
        // findService must unwrap Loom's dispatcher and still reach 127.0.0.1 directly.
        const info = await findService(loomUrl, 1500);
        assert.equal(info?.service, 'context-loom');
        assert.equal(info?.dataDir, '/tmp/loom-proxy-test');

        // Proxied model request through pi-transport must also bypass HTTP_PROXY.
        const streamed = await fetch(
          loomUrl + '/proxy/' + encodeURIComponent('https://upstream.invalid/v1') + '/responses',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-loom-request-id': 'req-proxy-1' },
            body: '{"input":"hi"}',
          },
        );
        assert.equal(streamed.status, 200);
        assert.equal(await streamed.text(), 'data: {"ok":true}\\n\\n');
      } finally {
        stop();
      }
    `;
    await runNode(process.execPath, ['--input-type=module', '-e', script], {
      env: {
        ...process.env,
        NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        https_proxy: proxyUrl,
        NO_PROXY: '127.*,localhost,<local>',
        no_proxy: '127.*,localhost,<local>',
      },
      timeout: 10_000,
    });
    assert.equal(proxyHits, 1, 'only the control bare fetch should have touched HTTP_PROXY');
    assert.equal(loomProxyHits, 1, 'proxied request should have reached local Loom directly');
  } finally {
    await closeServer(badProxy);
    await closeServer(loom);
  }
});

test('localFetch bypasses third-party globalThis.fetch wrappers while pi-transport keeps them for upstream', async (t) => {
  const loom = createServer((req, res) => {
    if (req.url === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          service: 'context-loom',
          protocolVersion: 1,
          pid: process.pid,
          dataDir: '/tmp/loom-wrapper-test',
        }),
      );
      return;
    }
    if (req.url?.startsWith('/proxy/')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('from-local-loom');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const { baseUrl: loomUrl } = await listen(loom);

  // Explicit localTransport.fetch mocks are honored by tests.
  const stub = t.mock.method(localTransport, 'fetch', async () => new Response('from-stub'));
  const stubRes = await localFetch(`${loomUrl}/api/status`);
  assert.equal(await stubRes.text(), 'from-stub');
  assert.equal(stub.mock.callCount(), 1);
  stub.mock.restore();

  // Simulate both Pi's proxying fetch underneath and a third-party plugin (like billion-context)
  // installing a guarded getter/setter accessor on globalThis.fetch on top of Loom's dispatcher.
  const originalDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const upstreamUrls: string[] = [];
  const bypasses: Array<{ piRequestId: string; reason: string }> = [];
  const underlyingProxyFetch: typeof fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith('http://127.0.0.1:')) {
      throw new Error('third-party/proxy fetch must not be called for local 127.0.0.1 Loom');
    }
    upstreamUrls.push(url);
    return new Response('direct-upstream-ok');
  };
  globalThis.fetch = underlyingProxyFetch;
  let ready = true;
  const stop = installPiProxyTransport({
    baseUrl: loomUrl,
    owns: (id) => id === 'req-route',
    ready: () => ready,
    bypass: (event) => bypasses.push(event),
  });
  const loomDispatcher = globalThis.fetch;
  const thirdPartyWrapper: typeof fetch = (input, init) => loomDispatcher(input, init);
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    enumerable: true,
    get: () => thirdPartyWrapper,
    set: () => {},
  });
  try {
    // findService must bypass the third-party globalThis.fetch accessor and hit 127.0.0.1 directly.
    const info = await findService(loomUrl, 1500);
    assert.equal(info?.service, 'context-loom');
    assert.equal(info?.dataDir, '/tmp/loom-wrapper-test');

    // When ready, local /proxy/ traffic also bypasses the underlying proxying fetch.
    const proxied = await fetch(
      `${loomUrl}/proxy/${encodeURIComponent('https://upstream.example/v1')}/responses`,
      {
        method: 'POST',
        headers: { 'x-loom-request-id': 'req-route' },
        body: '{"ok":true}',
      },
    );
    assert.equal(await proxied.text(), 'from-local-loom');
    assert.deepEqual(upstreamUrls, []);
    assert.deepEqual(bypasses, []);

    // When not ready, direct upstream fallback still uses the underlying fetch (preserving proxy).
    ready = false;
    const direct = await fetch(
      `${loomUrl}/proxy/${encodeURIComponent('https://upstream.example/v1')}/responses`,
      {
        method: 'POST',
        headers: { 'x-loom-request-id': 'req-route' },
        body: '{"ok":true}',
      },
    );
    assert.equal(await direct.text(), 'direct-upstream-ok');
    assert.deepEqual(upstreamUrls, ['https://upstream.example/v1/responses']);
    assert.deepEqual(bypasses, [{ piRequestId: 'req-route', reason: 'service_not_ready' }]);
  } finally {
    if (originalDesc) Object.defineProperty(globalThis, 'fetch', originalDesc);
    stop();
    await closeServer(loom);
  }
});

test('localHttpFetch cancels an unread upload stream when the server answers early', async () => {
  let cancelled = false;
  const server = createServer((req, res) => {
    req.once('data', () => {
      res.writeHead(413, { connection: 'close' });
      res.end('too large');
    });
  });
  const { baseUrl } = await listen(server);
  try {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls++ === 0) controller.enqueue(new TextEncoder().encode('first chunk'));
        else return new Promise<void>(() => {});
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = await localHttpFetch(`${baseUrl}/upload`, { method: 'POST', body });
    assert.equal(response.status, 413);
    assert.equal(await response.text(), 'too large');
    for (let attempt = 0; attempt < 100 && !cancelled; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(cancelled, true, 'server rejection must cancel the unread upload source');
  } finally {
    await closeServer(server);
  }
});
