import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createPiProxyExtension,
  type PiExtensionApi,
  type PiExtensionContext,
  type PiProvider,
} from '../extensions/pi.ts';
import { localTransport } from '../src/local-fetch.ts';
import { PiRequestJournal } from '../src/pi-request-journal.ts';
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
        warnings.some(
          (value) =>
            /directly to the original upstream/.test(value) && /Records may be missing/.test(value),
        ),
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
      modelRegistry: { getProvider: () => customProvider },
      sessionManager: { getSessionId: () => 'session', getLeafId: () => null },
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

test('a provider that never calls onPayload still reports one bypass when capture is direct', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-direct-no-onpayload-'));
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
  const customProvider: PiProvider = {
    id: 'test',
    streamSimple(target, _value, options) {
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
      modelRegistry: { getProvider: () => customProvider },
      sessionManager: { getSessionId: () => 'session', getLeafId: () => null },
    },
    providerState: { current: customProvider },
    check: async () => false,
    ensure: async () => {
      throw new Error('service unavailable');
    },
  });
  try {
    await fixture.start();
    await fixture.request({ messages: [] });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.url, 'https://upstream.example/v1/chat/completions');
    assert.equal(seen[0]?.headers.get('x-loom-request-id'), null);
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
    assert.equal(bypasses[0]?.reason, 'service_not_ready');
    assert.match(String(bypasses[0]?.piRequestId), /^[0-9a-f-]{36}$/u);
    assert.equal(bypasses[0]?.source, 'transport');
    assert.equal(bypasses[0]?.level, 'warn');
    assert.equal(typeof bypasses[0]?.directoryKey, 'string');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? '', /directly to the original upstream/);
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

test('shared recovery wakes sibling sessions in the same process', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-shared-recovery-'));
  const previousDir = process.env.LOOM_DATA_DIR;
  const previousUrl = process.env.LOOM_URL;
  const originalLocalFetch = localTransport.fetch;
  const originalFetch = globalThis.fetch;
  process.env.LOOM_DATA_DIR = dir;
  process.env.LOOM_URL = 'http://127.0.0.1:19877';
  let healthy = false;
  const directCalls: string[] = [];
  const proxyCalls: { url: string; session: string | null }[] = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    directCalls.push(request.url);
    return new Response('{}');
  };
  localTransport.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.endsWith('/api/status')) {
      return new Response(
        JSON.stringify(
          healthy
            ? { service: 'context-loom', protocolVersion: 1, pid: 1, dataDir: dir }
            : { service: 'context-loom', protocolVersion: 1, starting: true, dataDir: dir },
        ),
      );
    }
    if (request.url.includes('/proxy/')) {
      proxyCalls.push({ url: request.url, session: request.headers.get('x-loom-session') });
      return new Response('{}');
    }
    return new Response('{}');
  };
  const makeSession = (sessionId: string) => {
    const handlers = new Map<string, Parameters<PiExtensionApi['on']>[1]>();
    let currentProvider: PiProvider = {
      id: 'shared',
      streamSimple(target, _value, callOptions) {
        const result = (async () => {
          await fetch(`${target.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: callOptions?.headers as HeadersInit,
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
    const signal = new AbortController().signal;
    const ctx: PiExtensionContext = {
      model: { provider: 'shared', api: 'openai-completions', baseUrl: 'http://127.0.0.1:1/v1' },
      signal,
      sessionManager: { getSessionId: () => sessionId, getLeafId: () => null },
      modelRegistry: { getProvider: () => currentProvider },
    };
    createPiProxyExtension(
      {
        registerProvider: (next) => {
          currentProvider = next;
        },
        on: (event, handler) => {
          handlers.set(event, handler);
        },
      },
      undefined,
      { journal: false },
    );
    return {
      start: () => handlers.get('session_start')?.({}, ctx),
      shutdown: () => handlers.get('session_shutdown')?.({}, ctx),
      run: () =>
        currentProvider
          .streamSimple(
            ctx.model!,
            { payload: { messages: [] }, assistant: { role: 'assistant', content: [] } },
            { sessionId, signal },
          )
          .result(),
    };
  };
  const first = makeSession('sess-a');
  const second = makeSession('sess-b');
  try {
    await first.start();
    await second.start();
    healthy = true;
    let recovered = false;
    for (let n = 0; n < 200 && !recovered; n++) {
      await first.run();
      recovered = proxyCalls.some((call) => call.session === 'sess-a');
      if (!recovered) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(recovered, true, 'the triggering session should recover through the proxy');
    await second.run();
    assert.equal(
      proxyCalls.filter((call) => call.session === 'sess-b').length,
      1,
      'the sibling session must share the recovered readiness',
    );
    assert.ok(directCalls.length > 0, 'requests before recovery should go direct');
  } finally {
    await second.shutdown();
    await first.shutdown();
    globalThis.fetch = originalFetch;
    localTransport.fetch = originalLocalFetch;
    if (previousDir === undefined) delete process.env.LOOM_DATA_DIR;
    else process.env.LOOM_DATA_DIR = previousDir;
    if (previousUrl === undefined) delete process.env.LOOM_URL;
    else process.env.LOOM_URL = previousUrl;
    await rm(dir, { recursive: true, force: true });
  }
});

test('repeated journal warnings reset their count after each reporting window', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-warning-window-'));
  const savedDir = process.env.LOOM_DATA_DIR;
  const fetch = localTransport.fetch;
  const error = console.error;
  const clock = Date.now;
  let now = 200_000;
  const warnings: string[] = [];
  process.env.LOOM_DATA_DIR = dir;
  localTransport.fetch = async () => new Response('{}');
  console.error = (...args) => {
    warnings.push(args.join(' '));
  };
  Date.now = () => now;
  const journal = new PiRequestJournal(dir, async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  });
  const readReplayEvents = async () =>
    (await readFile(join(dir, 'startup.jsonl'), 'utf8').catch(() => ''))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === 'replay_pass_failed');
  const waitForEvents = async (expected: number) => {
    for (let n = 0; n < 200; n++) {
      const events = await readReplayEvents();
      if (events.length >= expected) return events;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return readReplayEvents();
  };
  const fixture = piProviderFixture({ journal: { journal } });
  const attempt = async () => {
    await fixture.request(
      { messages: [{ role: 'user', content: 'Preserve this request' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Answer' }], stopReason: 'stop' },
    );
    await journal.replay().catch(() => undefined);
  };
  try {
    await fixture.start();
    for (let n = 0; n < 3; n++) await attempt();
    let events = await waitForEvents(1);
    assert.equal(warnings.length, 0);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.count, undefined);
    now += 30_001;
    await attempt();
    events = await waitForEvents(2);
    assert.equal(events.length, 2);
    assert.equal(events[1]?.count, 4);
    now += 30_001;
    await attempt();
    events = await waitForEvents(3);
    assert.equal(events.length, 3);
    assert.equal(events[2]?.count, 2);
    assert.equal(warnings.length, 0);
  } finally {
    await fixture.shutdown();
    if (savedDir === undefined) delete process.env.LOOM_DATA_DIR;
    else process.env.LOOM_DATA_DIR = savedDir;
    localTransport.fetch = fetch;
    console.error = error;
    Date.now = clock;
    await rm(dir, { recursive: true, force: true });
  }
});
