import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { localTransport } from '../src/local-fetch.ts';
import { piProviderFixture } from './pi-provider-fixture.ts';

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

test('a stalled service restart leaves Pi on the original provider and capture resumes after recovery', async () => {
  let finishRecovery!: () => void;
  const recovery = new Promise<void>((resolve) => {
    finishRecovery = resolve;
  });
  let attempts = 0;
  let healthy = false;
  const dataDir = await mkdtemp(join(tmpdir(), 'loom-slow-recovery-'));
  const savedDataDir = process.env.LOOM_DATA_DIR;
  const savedUrl = process.env.LOOM_URL;
  const loom = createServer((_req, res) => res.end('{}'));
  process.env.LOOM_URL = await listen(loom);
  process.env.LOOM_DATA_DIR = dataDir;
  const sends: { url: string; headers: Record<string, string | null> }[] = [];
  const fixture = piProviderFixture({
    check: async () => healthy,
    ensure: async () => {
      attempts++;
      await recovery;
    },
    send: async (target, _payload, options) => {
      sends.push({ url: target.baseUrl, headers: options?.headers ?? {} });
    },
  });
  const first = async () => {
    await fixture.start();
    await fixture.request({ messages: [] }, undefined, { authorization: 'Bearer fixture' });
    await fixture.request();
    return true;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const active = first();
  try {
    const completed = await Promise.race([
      active,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 600);
      }),
    ]);
    assert.equal(completed, true, 'Pi startup and messages must not wait for Loom recovery');
    assert.equal(attempts, 1, 'an unfinished recovery is shared by all requests');
    const original = fixture.ctx.model!.baseUrl;
    assert.deepEqual(sends.slice(), [
      { url: original, headers: { authorization: 'Bearer fixture' } },
      { url: original, headers: {} },
    ]);
    healthy = true;
    finishRecovery();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await fixture.request();
    assert.match(sends[2]?.url ?? '', /\/proxy\//);
    assert.equal(sends[2]?.headers['x-loom-session'], 'session');
    await fixture.shutdown();
    const lines = (await readFile(join(dataDir, 'startup.jsonl'), 'utf8')).trim().split('\n');
    const events = lines.map((line) => JSON.parse(line));
    assert.equal(events.length, 2);
    assert(
      events.every(
        (event) => event.event === 'request_bypassed' && event.reason === 'service_not_ready',
      ),
    );
    assert.equal(new Set(events.map((event) => event.piRequestId)).size, 2);
  } finally {
    if (timer) clearTimeout(timer);
    finishRecovery();
    await active.catch(() => undefined);
    await fixture.shutdown();
    await close(loom);
    if (savedDataDir === undefined) delete process.env.LOOM_DATA_DIR;
    else process.env.LOOM_DATA_DIR = savedDataDir;
    if (savedUrl === undefined) delete process.env.LOOM_URL;
    else process.env.LOOM_URL = savedUrl;
    await rm(dataDir, { recursive: true, force: true });
  }
});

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
    const dir = await mkdtemp(join(tmpdir(), 'loom-failover-'));
    const savedDataDir = process.env.LOOM_DATA_DIR;
    process.env.LOOM_DATA_DIR = dir;
    let available = true;
    const previousFetch = localTransport.fetch;
    let closed = false;
    if (stage === 'connection refused after probe')
      localTransport.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (closed && url.startsWith(`${loomUrl}/proxy/`))
          throw new TypeError('fetch failed', {
            cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
          });
        return previousFetch(input, init);
      };
    const body = {
      model: 'chat',
      messages: [{ role: 'user', content: 'Keep this body 中文' }],
    };
    const fixture = piProviderFixture({
      context: {
        model: {
          id: 'chat',
          provider: 'test',
          api: 'openai-completions',
          baseUrl: `${upstreamUrl}/v1`,
        },
        modelRegistry: {},
        sessionManager: { getSessionId: () => 'failover-session', getLeafId: () => null },
      },
      ensure: async () => {
        if (!available) throw new Error('service unavailable');
      },
      send: async (target, payload, options) => {
        if (!closed) {
          await close(loom);
          closed = true;
        }
        const response = await fetch(`${target.baseUrl}/chat/completions?fixture=yes`, {
          method: 'POST',
          headers: options?.headers as HeadersInit,
          body: JSON.stringify(payload),
        });
        assert.equal(await response.text(), 'direct reply');
      },
    });
    const warnings: string[] = [];
    const previousError = console.error;
    console.error = (...values: unknown[]) => {
      warnings.push(values.join(' '));
    };
    try {
      await fixture.start();
      if (stage === 'probe failure') {
        available = false;
        await close(loom);
        closed = true;
      }
      await fixture.request(body, undefined, { authorization: 'Bearer fixture-key' });
      assert.equal(seen.length, 1);
      assert.equal(seen[0]?.path, '/v1/chat/completions?fixture=yes');
      assert.equal(seen[0]?.body, JSON.stringify(body));
      assert.equal(seen[0]?.headers.authorization, 'Bearer fixture-key');
      assert(!Object.keys(seen[0]!.headers).some((name) => name.startsWith('x-loom-')));
      assert(
        warnings.some((value) => /直连/.test(value) && /记录可能缺失/.test(value)),
        'the bypass must be visible',
      );
      // The terminal message is not the record: the same bypass is one structured event.
      // The writer batches asynchronously, so poll instead of assuming it landed already.
      const deadline = Date.now() + 5000;
      let events: Record<string, unknown>[] = [];
      while (Date.now() < deadline) {
        events = (await readFile(join(dir, 'startup.jsonl'), 'utf8').catch(() => ''))
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        if (events.some(({ event }) => event === 'request_bypassed')) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const bypasses = events.filter(({ event }) => event === 'request_bypassed');
      assert.equal(bypasses.length, 1, JSON.stringify(events));
      assert.equal(bypasses[0]?.source, 'transport');
      assert.equal(bypasses[0]?.level, 'warn');
      assert.equal(
        bypasses[0]?.reason,
        stage === 'probe failure' ? 'service_not_ready' : 'connection_refused',
      );
      assert.match(String(bypasses[0]?.piRequestId), /^[0-9a-f-]{36}$/u);
      assert.equal(typeof bypasses[0]?.directoryKey, 'string');
    } finally {
      await fixture.shutdown();
      localTransport.fetch = previousFetch;
      console.error = previousError;
      if (!closed) await close(loom);
      await close(upstream);
      if (saved === undefined) delete process.env.LOOM_URL;
      else process.env.LOOM_URL = saved;
      if (savedDataDir === undefined) delete process.env.LOOM_DATA_DIR;
      else process.env.LOOM_DATA_DIR = savedDataDir;
      await rm(dir, { recursive: true, force: true });
    }
  });

test('a provider that never calls onPayload still routes through the proxy when ready', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-no-onpayload-'));
  const savedDataDir = process.env.LOOM_DATA_DIR;
  process.env.LOOM_DATA_DIR = dir;
  const seen: { url: string; headers: Headers }[] = [];
  const captureFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    seen.push({ url: request.url, headers: request.headers });
    return new Response('{}');
  };
  const previousFetch = globalThis.fetch;
  const previousLocalFetch = localTransport.fetch;
  globalThis.fetch = captureFetch;
  localTransport.fetch = captureFetch;
  const customProvider = {
    id: 'test',
    streamSimple(target: { baseUrl: string }, _value: unknown, options?: { headers?: unknown }) {
      const result = (async () => {
        await fetch(`${target.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: options?.headers as HeadersInit,
          body: '{}',
        });
        return { role: 'assistant', content: [] };
      })();
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'done', message: await result };
        },
        result: () => result,
      };
    },
  };
  const warnings: string[] = [];
  const previousError = console.error;
  console.error = (...values: unknown[]) => {
    warnings.push(values.join(' '));
  };
  const fixture = piProviderFixture({
    context: {
      model: {
        id: 'chat',
        provider: 'test',
        api: 'openai-completions',
        baseUrl: 'https://upstream.example/v1',
      },
    },
    providerState: { current: customProvider },
    check: async () => true,
  });
  try {
    await fixture.start();
    await fixture.request({ messages: [] });
    assert.equal(seen.length, 1);
    assert.match(seen[0]?.url ?? '', /\/proxy\//);
    assert.equal(seen[0]?.headers.get('x-loom-session'), 'session');
    assert.deepEqual(warnings, []);
  } finally {
    await fixture.shutdown();
    globalThis.fetch = previousFetch;
    localTransport.fetch = previousLocalFetch;
    console.error = previousError;
    if (savedDataDir === undefined) delete process.env.LOOM_DATA_DIR;
    else process.env.LOOM_DATA_DIR = savedDataDir;
    await rm(dir, { recursive: true, force: true });
  }
});
