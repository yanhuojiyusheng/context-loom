import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createLoomServer } from '../src/server.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Sec-Fetch-Site and /proxy browser SSRF guards', () => {
  it('blocks cross-site and browser navigation/subresource requests to /api/* and /proxy/*', async () => {
    const dir = makeTempDir('loom-sec-fetch-');
    let upstreamHits = 0;
    const upstream = createHttpServer((_req, res) => {
      upstreamHits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const upAddr = upstream.address();
    assert.ok(upAddr && typeof upAddr === 'object');
    const upstreamUrl = `http://127.0.0.1:${upAddr.port}`;

    const server = createLoomServer({
      dataDir: join(dir, 'data'),
      piRoots: [join(dir, 'pi')],
      dshRoots: [join(dir, 'dsh')],
      hermesRoots: [join(dir, 'hermes')],
      opencodeRoots: [join(dir, 'opencode')],
      codexRoots: [join(dir, 'codex')],
      openclawRoots: [join(dir, 'openclaw')],
      antigravityRoots: [join(dir, 'antigravity')],
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const proxyModelsPath = `/proxy/@codex/${encodeURIComponent(upstreamUrl)}/v1/models`;

    try {
      await server.ready();

      // 1. Cross-site <img src> / fetch without Origin header to /api/* and /proxy/* -> 403
      const crossApi = await fetch(`${baseUrl}/api/status`, {
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      assert.equal(crossApi.status, 403);

      const sameSiteApi = await fetch(`${baseUrl}/api/status`, {
        headers: { 'sec-fetch-site': 'same-site' },
      });
      assert.equal(sameSiteApi.status, 403);

      const crossProxyImg = await fetch(`${baseUrl}${proxyModelsPath}`, {
        headers: {
          'sec-fetch-site': 'cross-site',
          'sec-fetch-mode': 'no-cors',
          'sec-fetch-dest': 'image',
        },
      });
      assert.equal(crossProxyImg.status, 403);

      // 2. Top-level browser window.open() navigation to /proxy/* even with sec-fetch-site: none -> 403
      const navProxy = await fetch(`${baseUrl}${proxyModelsPath}`, {
        headers: {
          'sec-fetch-site': 'none',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-dest': 'document',
        },
      });
      assert.equal(navProxy.status, 403);
      assert.equal(upstreamHits, 0, 'Blocked browser proxy requests must never reach upstream');

      // 3. Same-origin Web UI fetch to /api/* still succeeds.
      const sameOriginApi = await fetch(`${baseUrl}/api/status`, {
        headers: { 'sec-fetch-site': 'same-origin' },
      });
      assert.equal(sameOriginApi.status, 200);

      // 4. Non-browser agent SDK request (no Sec-Fetch-* headers) to /proxy/* succeeds.
      const sdkProxy = await fetch(`${baseUrl}${proxyModelsPath}`);
      assert.equal(sdkProxy.status, 200);
      assert.equal(upstreamHits, 1);

      // 5. Normal top-level link to dashboard `/` still succeeds.
      const rootNav = await fetch(`${baseUrl}/`, {
        headers: {
          'sec-fetch-site': 'cross-site',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-dest': 'document',
        },
      });
      assert.equal(rootNav.status, 200);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await server.shutdown();
      upstream.closeAllConnections();
      await new Promise<void>((r) => upstream.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces opt-in global bearer auth across sensitive local APIs when apiAuthToken is configured', async () => {
    const dir = makeTempDir('loom-api-auth-');
    const token = 'test-global-loom-token-0123456789';
    const server = createLoomServer({
      dataDir: join(dir, 'data'),
      apiAuthToken: token,
      piRoots: [join(dir, 'pi')],
      dshRoots: [join(dir, 'dsh')],
      hermesRoots: [join(dir, 'hermes')],
      opencodeRoots: [join(dir, 'opencode')],
      codexRoots: [join(dir, 'codex')],
      openclawRoots: [join(dir, 'openclaw')],
      antigravityRoots: [join(dir, 'antigravity')],
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      await server.ready();

      // Readiness probe remains accessible.
      const statusRes = await fetch(`${baseUrl}/api/status`);
      assert.equal(statusRes.status, 200);

      // Sensitive endpoints reject unauthenticated or wrong-token local processes with 401.
      for (const [method, url, body] of [
        ['GET', '/api/settings', undefined],
        ['POST', '/api/agents/toggle', JSON.stringify({ agent: 'codex', enabled: true })],
        ['POST', '/api/agents/openclaw/rewrite', JSON.stringify({ sessionId: 's1' })],
        ['GET', '/api/sessions/s1/context-edit', undefined],
      ] as const) {
        const unauth = await fetch(`${baseUrl}${url}`, {
          method,
          ...(body ? { headers: { 'content-type': 'application/json' }, body } : {}),
        });
        assert.equal(unauth.status, 401, `Expected 401 for unauthenticated ${method} ${url}`);

        const wrong = await fetch(`${baseUrl}${url}`, {
          method,
          headers: {
            authorization: 'Bearer wrong-token',
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          ...(body ? { body } : {}),
        });
        assert.equal(wrong.status, 401, `Expected 401 for wrong token on ${method} ${url}`);
      }

      // Valid Authorization: Bearer or X-Loom-Auth-Token succeeds.
      const okBearer = await fetch(`${baseUrl}/api/settings`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(okBearer.status, 200);

      const okHeader = await fetch(`${baseUrl}/api/settings`, {
        headers: { 'x-loom-auth-token': token },
      });
      assert.equal(okHeader.status, 200);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await server.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
