import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('interleaved provider calls keep the original request, branch and terminal reply together', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-provider-calls-'));
  const originalFetch = globalThis.fetch;
  const originalLocalFetch = localTransport.fetch;
  const previousDir = process.env.LOOM_DATA_DIR;
  process.env.LOOM_DATA_DIR = dir;
  const model = {
    id: 'fixture',
    provider: 'test',
    api: 'openai-completions',
    baseUrl: 'http://example.test/v1',
  };
  let sessionId = 'session-a';
  let signal = new AbortController().signal;
  let available = true;
  const wire: { body: unknown; headers: Headers; url: string }[] = [];
  const payloads: Record<string, unknown>[] = [];
  const captureFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.endsWith('/api/pi/payload'))
      payloads.push((await request.json()) as Record<string, unknown>);
    else wire.push({ body: await request.json(), headers: request.headers, url: request.url });
    return new Response('{}');
  };
  globalThis.fetch = captureFetch;
  localTransport.fetch = captureFetch;
  const firstPrepared = deferred<void>();
  const releaseFirst = deferred<void>();
  const alreadySent = new Map<string, ReturnType<typeof deferred<void>>>();
  const replies = new Map<string, ReturnType<typeof deferred<Record<string, unknown>>>>();
  const original: Parameters<PiExtensionApi['registerProvider']>[0] = {
    id: model.provider,
    streamSimple(target, context, options) {
      const label = String(context);
      const sent = alreadySent.get(label)!;
      const reply = replies.get(label)!;
      const done = (async () => {
        const payload = {
          model: model.id,
          messages: [{ role: 'user', content: 'same text' }],
          fixture: label,
        };
        await options?.onPayload?.(payload, target);
        if (label === 'first') {
          firstPrepared.resolve();
          await releaseFirst.promise;
        }
        await fetch(`${target.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: options?.headers as HeadersInit,
          body: JSON.stringify(payload),
        });
        sent.resolve();
        return reply.promise;
      })();
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'done', message: await done };
        },
        result: () => done,
      };
    },
  };
  const secondary = { ...model, provider: 'secondary' };
  const originalSecondary = {
    ...original,
    id: secondary.provider,
    stream: original.streamSimple,
  };
  const providers = new Map([
    [model.provider, original],
    [secondary.provider, originalSecondary],
  ]);
  const handlers = new Map<string, Parameters<PiExtensionApi['on']>[1]>();
  const context: PiExtensionContext = {
    model,
    get signal() {
      return signal;
    },
    modelRegistry: { getAll: () => [model, secondary], getProvider: (id) => providers.get(id) },
    sessionManager: {
      getSessionId: () => sessionId,
      getLeafId: () => `${sessionId}-leaf`,
      isPersisted: () => sessionId !== 'session-a',
    },
  };
  const journal = new PiRequestJournal(join(dir, 'pending'), async () => false);
  const invoke = (label: string, id = sessionId, callSignal = signal) => {
    const sent = deferred<void>();
    const response = deferred<Record<string, unknown>>();
    alreadySent.set(label, sent);
    replies.set(label, response);
    const options = { sessionId: id, signal: callSignal };
    const stream =
      label === 'summary'
        ? (providers.get(secondary.provider) as typeof originalSecondary).stream(
            secondary,
            label,
            options,
          )
        : providers.get(model.provider)!.streamSimple(model, label, options);
    return {
      sent: sent.promise,
      finish: async () => {
        response.resolve({ role: 'assistant', responseId: label, content: [], stopReason: 'stop' });
        for await (const event of stream) assert.equal((event as { type: string }).type, 'done');
        await stream.result();
      },
    };
  };
  try {
    createPiProxyExtension(
      {
        registerProvider: (value) => {
          providers.set(value.id, value);
        },
        on: (name, handler) => {
          handlers.set(name, handler);
        },
      },
      async () => {
        if (!available) throw new Error('fixture offline');
      },
      { journal, check: async () => available },
    );
    await handlers.get('session_start')?.({}, context);
    const first = invoke('first');
    await firstPrepared.promise;
    assert.equal(wire.length, 0);
    const warm = invoke('warm', sessionId, new AbortController().signal);
    const compact = invoke('summary', 'compact-id', new AbortController().signal);
    await Promise.all([warm.sent, compact.sent]);
    sessionId = 'session-b';
    signal = new AbortController().signal;
    available = false;
    const second = invoke('second');
    await second.sent;
    releaseFirst.resolve();
    await first.sent;
    await second.finish();
    await first.finish();
    await Promise.all([warm.finish(), compact.finish()]);
    const files = await readdir(join(dir, 'pending'));
    assert.equal(files.length, 8);
    const records = await Promise.all(
      files
        .filter((file) => file.endsWith('.request.json'))
        .map(async (file) => JSON.parse(await readFile(join(dir, 'pending', file), 'utf8'))),
    );
    for (const [name, expectedSession] of [
      ['first', 'session-a'],
      ['second', 'session-b'],
    ]) {
      const request = records.find((record) => record.request.fixture === name);
      assert(request);
      assert.equal(request.sessionId, expectedSession);
      assert.equal(request.branchId, `${expectedSession}-leaf`);
      assert.equal(request.piCapture, name === 'first' ? 'memory' : undefined);
      const reply = JSON.parse(
        await readFile(join(dir, 'pending', `${request.id}.response.json`), 'utf8'),
      );
      assert.equal(reply.responseId, name);
      const actual = wire.find((item) => (item.body as { fixture: string }).fixture === name)!;
      if (name === 'first') {
        assert.equal(actual.headers.get('x-loom-request-id'), request.id);
        assert.equal(actual.headers.get('x-loom-payload-id'), request.id);
        assert.equal(actual.headers.get('x-loom-pi-capture'), 'memory');
        assert.equal(payloads[0]?.piRequestId, request.id);
      } else {
        assert.equal(actual.url, 'http://example.test/v1/chat/completions');
        assert.equal(actual.headers.get('x-loom-request-id'), null);
      }
    }
    assert.equal(payloads.length, 3);
    for (const name of ['warm', 'summary']) {
      const request = records.find((record) => record.request.fixture === name);
      assert(request);
      assert.match(request.sessionId, /^pi-standalone-[0-9a-f]{64}$/);
      assert.equal(request.branchId, null);
      assert.equal(request.piCapture, 'standalone');
      const actual = wire.find((item) => (item.body as { fixture: string }).fixture === name)!;
      assert.match(actual.url, /\/proxy\//);
      assert.equal(actual.headers.get('x-loom-request-id'), request.id);
      assert.equal(actual.headers.get('x-loom-pi-capture'), 'standalone');
    }
    await handlers.get('session_shutdown')?.({}, context);
    assert.equal(providers.get(model.provider), original);
    assert.equal(providers.get(secondary.provider), originalSecondary);
    assert.equal((await readdir(join(dir, 'pending'))).length, 8);
  } finally {
    await handlers.get('session_shutdown')?.({}, context);
    globalThis.fetch = originalFetch;
    localTransport.fetch = originalLocalFetch;
    if (previousDir === undefined) delete process.env.LOOM_DATA_DIR;
    else process.env.LOOM_DATA_DIR = previousDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test('standalone calls group by target session across callers and stay separate without a target', async () => {
  let caller = 'caller-a';
  const groups: string[] = [];
  const fixture = piProviderFixture({
    context: {
      modelRegistry: {},
      sessionManager: { getSessionId: () => caller, getLeafId: () => null },
    },
    async send(_model, _payload, options) {
      assert.equal(options?.headers?.['x-loom-pi-capture'], 'standalone');
      const group = options?.headers?.['x-loom-session'];
      assert.ok(group);
      groups.push(group);
    },
  });
  const invoke = (sessionId?: string) =>
    fixture
      .provider()
      .streamSimple(
        fixture.ctx.model!,
        { payload: null, assistant: { role: 'assistant', content: [] } },
        sessionId === undefined ? undefined : { sessionId },
      )
      .result();
  try {
    await fixture.start();
    await invoke('target');
    caller = 'caller-b';
    await invoke('target');
    await invoke();
    await invoke();
    assert.equal(groups.length, 4);
    assert.equal(groups[0], groups[1]);
    assert.equal(new Set(groups.slice(1)).size, 3);
  } finally {
    await fixture.shutdown();
  }
});

test('sessions sharing a provider use the active turn even after the latest session is disposed', async () => {
  const providerState: { current?: PiProvider } = {};
  const sent: (Record<string, string | null> | undefined)[] = [];
  const session = (id: string): PiExtensionContext => ({
    sessionManager: {
      getSessionId: () => id,
      getLeafId: () => `${id}-leaf`,
      getSessionName: () => id,
      isPersisted: () => id !== 'earlier',
    },
    modelRegistry: {},
  });
  const earlier = piProviderFixture({
    providerState,
    context: session('earlier'),
    async send(_model, _payload, options) {
      sent.push(options?.headers);
    },
  });
  const latest = piProviderFixture({ providerState, context: session('latest') });
  const latestSession = latest.ctx.sessionManager;
  let disposed = false;
  Object.defineProperty(latest.ctx, 'sessionManager', {
    get() {
      if (disposed) throw new Error('Pi extension context is stale');
      return latestSession;
    },
  });
  const invoke = (fixture: typeof earlier, signal = fixture.ctx.signal) => {
    assert.ok(signal);
    return fixture
      .provider()
      .streamSimple(
        fixture.ctx.model!,
        { payload: null, assistant: { role: 'assistant', content: [] } },
        { sessionId: fixture.ctx.sessionManager.getSessionId(), signal },
      )
      .result();
  };
  const identity = (headers: (typeof sent)[number]) => [
    headers?.['x-loom-session'],
    headers?.['x-loom-branch'],
    headers?.['x-loom-session-name'],
    headers?.['x-loom-pi-capture'],
  ];
  try {
    await earlier.start();
    await latest.start();
    await earlier.handlers.get('context')?.({}, earlier.ctx);
    await latest.handlers.get('context')?.({}, latest.ctx);
    await invoke(earlier);
    await invoke(latest);
    await invoke(earlier, new AbortController().signal);
    assert.deepEqual(identity(sent[0]), ['earlier', 'earlier-leaf', 'earlier', 'memory']);
    assert.deepEqual(identity(sent[1]), ['latest', 'latest-leaf', 'latest', null]);
    assert.match(sent[2]?.['x-loom-session'] ?? '', /^pi-standalone-[0-9a-f]{64}$/);
    assert.deepEqual(identity(sent[2]).slice(1), [null, null, 'standalone']);

    // Pi's SDK can dispose a session without emitting session_shutdown.
    disposed = true;
    await invoke(earlier);
    assert.deepEqual(identity(sent[3]), identity(sent[0]));
    assert.equal(new Set(sent.map((headers) => headers?.['x-loom-request-id'])).size, 4);
  } finally {
    await latest.shutdown();
    await earlier.shutdown();
  }
});

test('an inherited provider captures the child call once with the child session and branch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-provider-inherit-'));
  const pending = join(dir, 'pending');
  const previousDir = process.env.LOOM_DATA_DIR;
  const originalFetch = globalThis.fetch;
  const originalLocalFetch = localTransport.fetch;
  process.env.LOOM_DATA_DIR = dir;
  const wire: Request[] = [];
  const payloads: unknown[] = [];
  const captureFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.endsWith('/api/pi/payload')) payloads.push(await request.json());
    else wire.push(request);
    return new Response('{}');
  };
  globalThis.fetch = captureFetch;
  localTransport.fetch = captureFetch;
  const parent = piProviderFixture({
    journal: { journal: new PiRequestJournal(pending, async () => false) },
    async send(model, payload, options) {
      await fetch(`${model.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: options?.headers as HeadersInit,
        body: JSON.stringify(payload),
      });
    },
  });
  const child = piProviderFixture({
    journal: { journal: new PiRequestJournal(pending, async () => false) },
    context: {
      ...parent.ctx,
      sessionManager: { getSessionId: () => 'child', getLeafId: () => 'child-leaf' },
    },
  });
  const assistant = { role: 'assistant', content: [], responseId: 'child-reply' };
  try {
    await parent.start();
    // Pi can compose the inherited native provider behind another stream function.
    const inherited = parent.provider();
    child.replace({
      ...inherited,
      streamSimple: (model, context, options) => inherited.streamSimple(model, context, options),
    });
    await child.start();
    assert.equal(await child.request({ messages: [] }, assistant), assistant);
    assert.equal(wire.length, 1);
    const [sent] = wire;
    assert.ok(sent);
    assert.deepEqual(await sent.json(), { messages: [] });
    const files = await readdir(pending);
    assert.equal(files.length, 2);
    const id = sent.headers.get('x-loom-request-id');
    assert.ok(id);
    assert.deepEqual(files.sort(), [`${id}.request.json`, `${id}.response.json`]);
    assert.equal(sent.headers.get('x-loom-session'), 'child');
    assert.equal(sent.headers.get('x-loom-branch'), 'child-leaf');
    const archived = JSON.parse(await readFile(join(pending, `${id}.request.json`), 'utf8'));
    assert.equal(archived.sessionId, 'child');
    assert.equal(archived.branchId, 'child-leaf');
    assert.deepEqual(payloads, [
      { sessionId: 'child', piRequestId: id, payload: { messages: [] } },
    ]);
  } finally {
    await child.shutdown();
    await parent.shutdown();
    globalThis.fetch = originalFetch;
    localTransport.fetch = originalLocalFetch;
    if (previousDir === undefined) delete process.env.LOOM_DATA_DIR;
    else process.env.LOOM_DATA_DIR = previousDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test('multiple default Pi extensions in one process share a single request journal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-shared-journal-'));
  const previousDir = process.env.LOOM_DATA_DIR;
  const previousUrl = process.env.LOOM_URL;
  const originalLocalFetch = localTransport.fetch;
  process.env.LOOM_DATA_DIR = dir;
  process.env.LOOM_URL = 'http://127.0.0.1:19876';
  const replayBodies: Array<{ id: string; responseId?: string; request?: unknown }> = [];
  localTransport.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith('/api/status')) {
      return new Response(
        JSON.stringify({ service: 'context-loom', protocolVersion: 1, pid: 1, dataDir: dir }),
      );
    }
    if (url.endsWith('/api/pi/replay')) {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        id: string;
        responseId?: string;
        request?: unknown;
      };
      replayBodies.push(parsed);
      return new Response(JSON.stringify({ persisted: parsed.responseId !== undefined }));
    }
    return new Response('{}');
  };
  const makeSession = (sessionId: string) => {
    const handlers = new Map<string, Parameters<PiExtensionApi['on']>[1]>();
    let currentProvider: PiProvider = {
      id: 'shared',
      streamSimple(target, value, callOptions) {
        const { payload, assistant } = value as {
          payload: Record<string, unknown>;
          assistant: Record<string, unknown>;
        };
        const result = (async () => {
          await callOptions?.onPayload?.(payload, target);
          return assistant;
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
      model: { provider: 'shared', api: 'openai-completions', baseUrl: 'https://example.com/v1' },
      signal,
      sessionManager: { getSessionId: () => sessionId, getLeafId: () => null },
      modelRegistry: { getProvider: () => currentProvider },
    };
    createPiProxyExtension({
      registerProvider: (next) => {
        currentProvider = next;
      },
      on: (event, handler) => {
        handlers.set(event, handler);
      },
    });
    return {
      start: () => handlers.get('session_start')?.({}, ctx),
      shutdown: () => handlers.get('session_shutdown')?.({}, ctx),
      run: (replyId: string) =>
        currentProvider
          .streamSimple(
            ctx.model!,
            {
              payload: { messages: [{ role: 'user', content: sessionId }] },
              assistant: {
                role: 'assistant',
                content: [{ type: 'text', text: replyId }],
                stopReason: 'stop',
                responseId: replyId,
              },
            },
            { sessionId, signal },
          )
          .result(),
    };
  };
  const first = makeSession('sess-1');
  const second = makeSession('sess-2');
  try {
    await first.start();
    await second.start();
    await first.run('reply-1');
    // Shutting down one session must leave the shared journal working for its active sibling.
    await first.shutdown();
    await second.run('reply-2');
    for (let n = 0; n < 200 && replayBodies.length < 2; n++)
      await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(
      replayBodies.map((body) => ({
        responseId: body.responseId,
        hasRequest: body.request !== undefined,
      })),
      [
        { responseId: 'reply-1', hasRequest: false },
        { responseId: 'reply-2', hasRequest: false },
      ],
      'both sessions confirm via metadata probe on the shared journal without full uploads',
    );
  } finally {
    await second.shutdown();
    await first.shutdown();
    localTransport.fetch = originalLocalFetch;
    if (previousDir === undefined) delete process.env.LOOM_DATA_DIR;
    else process.env.LOOM_DATA_DIR = previousDir;
    if (previousUrl === undefined) delete process.env.LOOM_URL;
    else process.env.LOOM_URL = previousUrl;
    await rm(dir, { recursive: true, force: true });
  }
});
