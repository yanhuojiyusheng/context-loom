import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { validateDshLoomConfig } from '../extensions/dsh/config.ts';
import { createDshProxyPlugin, inject, name } from '../extensions/dsh/plugin.ts';
import type {
  DshCommandDefinition,
  DshCordisContext,
  DshEventListenerOptions,
  DshGenerateOptions,
  DshSession,
} from '../extensions/dsh/types.ts';
import { AsyncStorage } from '../src/async-storage.ts';
import { createLoomServer } from '../src/server.ts';
import type { ServiceInfo, StoppedService } from '../src/service.ts';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if ('shutdown' in server && typeof server.shutdown === 'function') await server.shutdown();
}

function createMockCordis(options: {
  sessions?: Map<string, DshSession>;
  titles?: Map<string, string>;
  withCommands?: boolean;
}) {
  const listeners: Array<{
    fn: (opts: DshGenerateOptions, next: () => AsyncIterable<unknown>) => AsyncIterable<unknown>;
    opts?: DshEventListenerOptions | undefined;
  }> = [];
  const effects: Array<() => void | Promise<void>> = [];
  const commands = new Map<string, DshCommandDefinition>();

  const commandRuntime = {
    register(definition: DshCommandDefinition) {
      commands.set(definition.name, definition);
      return () => {
        if (commands.get(definition.name) === definition) commands.delete(definition.name);
      };
    },
  };

  const sessions = options.sessions ?? new Map<string, DshSession>();
  const titles = options.titles ?? new Map<string, string>();

  const getService = ((service: string): unknown => {
    if (service === 'sessions') return { get: (id: string) => sessions.get(id) };
    if (service === 'sessionTitle') {
      return {
        get: (session: DshSession) => {
          const title = titles.get(session.id);
          return title === undefined ? undefined : { title };
        },
      };
    }
    if (service === 'commands') return options.withCommands !== false ? commandRuntime : undefined;
    return undefined;
  }) as DshCordisContext['get'];

  const ctx: DshCordisContext = {
    ...(options.withCommands !== false ? { commands: commandRuntime } : {}),
    get: getService,
    on(_event, listener, listenerOpts) {
      const entry = { fn: listener, opts: listenerOpts };
      listeners.push(entry);
      return () => {
        const index = listeners.indexOf(entry);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    effect(callback) {
      const disposer = callback();
      if (typeof disposer === 'function') effects.push(disposer);
      return () => {
        if (typeof disposer === 'function') {
          const index = effects.indexOf(disposer);
          if (index >= 0) effects.splice(index, 1);
          void disposer();
        }
      };
    },
    inject(services, callback) {
      if (services.includes('commands') && options.withCommands === false) return;
      callback(ctx);
    },
  };

  function runStream(
    genOptions: DshGenerateOptions,
    terminal: () => AsyncIterable<unknown>,
  ): AsyncIterable<unknown> {
    let chain = terminal;
    for (let i = listeners.length - 1; i >= 0; i--) {
      const listener = listeners[i];
      if (!listener) continue;
      const next = chain;
      chain = () => listener.fn(genOptions, next);
    }
    return chain();
  }

  async function dispose() {
    while (effects.length > 0) {
      const fn = effects.pop();
      await fn?.();
    }
  }

  return { ctx, listeners, commands, runStream, dispose };
}

test('DSH plugin entry module exports Cordis metadata and validates config options', async () => {
  const entry = (await import(
    pathToFileURL(join(process.cwd(), 'extensions', 'dsh.js')).href
  )) as Record<string, unknown>;
  assert.equal(entry.name, name);
  assert.deepEqual(entry.inject, inject);
  assert.equal(typeof entry.apply, 'function');
  assert.equal('Config' in entry, false);
  assert.ok(entry.default && typeof entry.default === 'object');

  const defaults = validateDshLoomConfig(undefined);
  assert.equal('issues' in defaults, false);
  assert.deepEqual('value' in defaults ? defaults.value : undefined, {
    enabled: true,
    autoStart: true,
    includeAuxiliary: true,
  });

  const validCustom = validateDshLoomConfig({
    enabled: false,
    autoStart: false,
    includeAuxiliary: false,
    baseUrl: 'http://127.0.0.1:19001/',
    dataDir: '/tmp/custom-loom',
  });
  assert.equal('issues' in validCustom, false);
  assert.deepEqual('value' in validCustom ? validCustom.value : undefined, {
    enabled: false,
    autoStart: false,
    includeAuxiliary: false,
    baseUrl: 'http://127.0.0.1:19001',
    dataDir: '/tmp/custom-loom',
  });

  const invalidHost = validateDshLoomConfig({ baseUrl: 'https://example.com' });
  assert.ok('issues' in invalidHost && invalidHost.issues.length > 0);

  const unknownKey = validateDshLoomConfig({ unknownOption: 123 });
  assert.ok('issues' in unknownKey && unknownKey.issues.length > 0);
});

test('DSH plugin isolates concurrent llm/stream calls, bypasses non-inference endpoints, and cleans up on dispose', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-dsh-plugin-'));
  const observedUpstreamRequests: Array<{
    path: string;
    auth?: string | undefined;
    dshSession?: string | undefined;
    loomClient?: string | undefined;
  }> = [];

  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    observedUpstreamRequests.push({
      path: req.url ?? '',
      auth:
        typeof req.headers['x-dsh-auth-token'] === 'string'
          ? req.headers['x-dsh-auth-token']
          : undefined,
      dshSession:
        typeof req.headers['x-deepseek-harness-session-id'] === 'string'
          ? req.headers['x-deepseek-harness-session-id']
          : undefined,
      loomClient:
        typeof req.headers['x-loom-client'] === 'string' ? req.headers['x-loom-client'] : undefined,
    });
    if (req.url === '/anthropic/v1/files' || req.url?.includes('api-version=')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'file_ok' }));
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'x-ds-trace-id': 'trace-live-1',
    });
    res.end(
      [
        'event: message_start',
        'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"deepseek-flash","content":[],"usage":{"input_tokens":10,"output_tokens":0}}}',
        '',
        'event: content_block_start',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
        '',
        'event: content_block_stop',
        'data: {"type":"content_block_stop","index":0}',
        '',
        'event: message_delta',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}',
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
      ].join('\n'),
    );
  });

  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const loom = createLoomServer({ storage, dataDir: dir });
  const originalFetch = globalThis.fetch;

  try {
    const upstreamBase = await listen(upstream);
    const loomBase = await listen(loom);

    const sessions = new Map<string, DshSession>([
      ['sess-alpha', { id: 'sess-alpha', header: { cwd: '/repo/alpha' } }],
      [
        'sess-beta',
        {
          id: 'sess-beta',
          header: { cwd: '/repo/beta', origin: 'subagent', parentSession: 'sess-alpha' },
        },
      ],
    ]);
    const titles = new Map<string, string>([
      ['sess-alpha', 'Alpha Session'],
      ['sess-beta', 'Beta Subagent'],
    ]);
    const cordis = createMockCordis({ sessions, titles });
    const applyPlugin = createDshProxyPlugin({
      find: async () => ({
        service: 'context-loom',
        protocolVersion: 1,
        pid: process.pid,
        dataDir: dir,
      }),
      ensure: async () => ({ pid: process.pid }),
      stop: async () => null,
    });

    applyPlugin(cordis.ctx, { baseUrl: loomBase, dataDir: dir, autoStart: false });
    assert.equal(cordis.listeners.length, 1);
    assert.equal(cordis.listeners[0]?.opts?.global, true);

    async function runAdapterCall(
      genOptions: DshGenerateOptions,
      delayMs: number,
    ): Promise<{ traceId: string | null; fileOk: boolean; queryBypassed: boolean }> {
      let traceId: string | null = null;
      let fileOk = false;
      let queryBypassed = false;
      const iterable = cordis.runStream(genOptions, async function* () {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        // Non-inference Files upload must bypass Loom proxy completely.
        const fileRes = await fetch(`${upstreamBase}/anthropic/v1/files`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-dsh-auth-token': 'tok' },
          body: JSON.stringify({ file: 'bytes' }),
        });
        fileOk = fileRes.ok;
        await fileRes.text();

        // Query-parameterized endpoint must bypass Loom proxy cleanly.
        const queryRes = await fetch(
          `${upstreamBase}/openai/deployments/x/chat/completions?api-version=2025-01-01`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'gpt', messages: [] }),
          },
        );
        queryBypassed = queryRes.ok;
        await queryRes.text();

        const msgRes = await fetch(`${upstreamBase}/anthropic/v1/messages`, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/json',
            'x-dsh-auth-token': 'dsh-secret-token',
            'x-deepseek-harness-session-id': genOptions.sessionId ?? '',
          },
          body: JSON.stringify({
            model: genOptions.model,
            stream: true,
            messages: [{ role: 'user', content: `hello ${genOptions.sessionId}` }],
          }),
        });
        assert.equal(msgRes.status, 200);
        traceId = msgRes.headers.get('x-ds-trace-id');
        await msgRes.text();
        yield { type: 'finish', reason: { kind: 'stop' } };
      });
      for await (const _chunk of iterable) {
        // drain
      }
      return { traceId, fileOk, queryBypassed };
    }

    const [alphaRes, betaRes] = await Promise.all([
      runAdapterCall(
        { provider: 'deepseek-account', model: 'deepseek-flash', sessionId: 'sess-alpha' },
        20,
      ),
      runAdapterCall(
        {
          provider: 'deepseek-official',
          model: 'deepseek-v4-pro',
          sessionId: 'sess-beta',
          purpose: 'compaction',
        },
        5,
      ),
    ]);

    assert.equal(alphaRes.traceId, 'trace-live-1');
    assert.equal(alphaRes.fileOk, true);
    assert.equal(alphaRes.queryBypassed, true);
    assert.equal(betaRes.traceId, 'trace-live-1');

    // Wait for both recorded requests to settle in Loom SQLite.
    let alphaSummary: Record<string, unknown> | undefined;
    let betaSummary: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      const listRes = await fetch(`${loomBase}/api/requests?limit=20`);
      const list = (await listRes.json()) as Array<Record<string, unknown>>;
      alphaSummary = list.find(
        (item) => item.sessionId === 'sess-alpha' && item.state === 'complete',
      );
      betaSummary = list.find(
        (item) => item.sessionId === 'sess-beta' && item.state === 'complete',
      );
      if (alphaSummary && betaSummary) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    assert.ok(alphaSummary, 'sess-alpha should be captured');
    assert.equal(alphaSummary.client, 'dsh');
    assert.equal(alphaSummary.provider, 'deepseek-account');
    assert.equal(alphaSummary.cwd, '/repo/alpha');
    assert.equal(alphaSummary.sessionName, 'Alpha Session');

    assert.ok(betaSummary, 'sess-beta should be captured');
    assert.equal(betaSummary.client, 'dsh');
    assert.equal(betaSummary.provider, 'deepseek-official');
    assert.equal(betaSummary.cwd, '/repo/beta');
    assert.equal(betaSummary.sessionName, 'Beta Subagent');
    assert.equal(betaSummary.purpose, 'compaction');
    assert.equal(betaSummary.origin, 'subagent');
    assert.equal(betaSummary.parentSession, 'sess-alpha');

    // Verify files & query requests never touched Loom (no x-loom-* headers, total 2 recorded requests).
    const listAfter = (await (
      await fetch(`${loomBase}/api/requests?limit=20`)
    ).json()) as unknown[];
    assert.equal(listAfter.length, 2);
    assert.equal(
      observedUpstreamRequests.filter((r) => r.path === '/anthropic/v1/files').length,
      2,
    );
    assert.equal(observedUpstreamRequests.filter((r) => r.path.includes('api-version=')).length, 2);

    // Disposing the Cordis fiber cleanly restores globalThis.fetch and removes listeners.
    await cordis.dispose();
    assert.equal(cordis.listeners.length, 0);
    assert.equal(globalThis.fetch, originalFetch);
  } finally {
    globalThis.fetch = originalFetch;
    await close(loom);
    await close(upstream);
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('DSH plugin falls back directly to upstream on ECONNREFUSED without leaking x-loom headers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-dsh-fallback-'));
  let directHeaders: Record<string, string | string[] | undefined> | undefined;
  let directBody = '';
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    directBody = Buffer.concat(chunks).toString('utf8');
    directHeaders = { ...req.headers };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const originalFetch = globalThis.fetch;

  try {
    const upstreamBase = await listen(upstream);
    // Reserve and immediately close a port so connections fail with ECONNREFUSED.
    const deadServer = createServer();
    const deadBase = await listen(deadServer);
    await close(deadServer);

    let recoverCalls = 0;
    const cordis = createMockCordis({ withCommands: false });
    const applyPlugin = createDshProxyPlugin({
      find: async () => ({
        service: 'context-loom',
        protocolVersion: 1,
        pid: process.pid,
        dataDir: dir,
      }),
      ensure: async () => {
        recoverCalls++;
        throw new Error('offline');
      },
      stop: async () => null,
    });

    applyPlugin(cordis.ctx, { baseUrl: deadBase, dataDir: dir, autoStart: true });
    // Let initial probe mark ready=true against the dead port so we exercise ECONNREFUSED fallback.
    await new Promise((resolve) => setTimeout(resolve, 20));

    const payload = JSON.stringify({
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: 'hi' }],
    });
    let status = 0;
    const stream = cordis.runStream(
      { provider: 'deepseek-official', model: 'deepseek-flash', sessionId: 'sess-fallback' },
      async function* () {
        const res = await fetch(`${upstreamBase}/anthropic/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': 'sk-keep' },
          body: payload,
        });
        status = res.status;
        await res.text();
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    );
    for await (const _chunk of stream) {
      // drain
    }

    assert.equal(status, 200);
    assert.equal(directBody, payload);
    assert.equal(directHeaders?.['x-api-key'], 'sk-keep');
    assert.equal(directHeaders?.['x-loom-client'], undefined);
    assert.equal(directHeaders?.['x-loom-session'], undefined);
    assert.equal(recoverCalls, 1);

    await cordis.dispose();
    assert.equal(globalThis.fetch, originalFetch);
  } finally {
    globalThis.fetch = originalFetch;
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('DSH /loom command manages service lifecycle and builds session deep links', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-dsh-cmd-'));
  try {
    let running: ServiceInfo | null = null;
    const opened: string[] = [];
    const cordis = createMockCordis({ withCommands: true });
    const applyPlugin = createDshProxyPlugin({
      find: async () => running,
      ensure: async () => {
        running = {
          service: 'context-loom',
          protocolVersion: 1,
          pid: 4242,
          dataDir: dir,
        };
        return running;
      },
      stop: async (): Promise<StoppedService | null> => {
        if (!running) return null;
        const previous = running;
        running = null;
        return { ...previous, receipt: { status: 'confirmed' } };
      },
      openUrl: async (url) => {
        opened.push(url);
      },
    });

    applyPlugin(cordis.ctx, {
      baseUrl: 'http://127.0.0.1:18999',
      dataDir: dir,
      autoStart: false,
    });

    const command = cordis.commands.get('loom');
    assert.ok(command, '/loom command should be registered');

    const invoke = (rawInput: string, sessionId = 'dsh-s1') =>
      command.handler({
        commandId: 'cmd-1',
        rawInput,
        agent: { session: { id: sessionId } },
      });

    const initialStatus = await invoke('');
    assert.equal(initialStatus.kind, 'success');
    assert.match(initialStatus.text ?? '', /not running/i);

    const started = await invoke(' start');
    assert.equal(started.kind, 'success');
    assert.match(started.text ?? '', /pid 4242/);
    assert.match(started.text ?? '', /http:\/\/127\.0\.0\.1:18999\/\?session=dsh-s1/);

    const openResult = await invoke(' open');
    assert.equal(openResult.kind, 'success');
    assert.deepEqual(opened, ['http://127.0.0.1:18999/?session=dsh-s1']);

    const runningStatus = await invoke(' status');
    assert.equal(runningStatus.kind, 'success');
    assert.match(runningStatus.text ?? '', /proxy active/);

    const stopped = await invoke(' stop');
    assert.equal(stopped.kind, 'success');
    assert.match(stopped.text ?? '', /stopped \(pid 4242\)/);

    const unknown = await invoke(' bogus');
    assert.equal(unknown.kind, 'error');
    assert.match(unknown.text, /Unknown subcommand/);

    const aborted = await command.handler({
      commandId: 'cmd-2',
      rawInput: 'status',
      signal: AbortSignal.abort(),
    });
    assert.equal(aborted.kind, 'error');
    assert.match(aborted.text, /aborted/i);

    await cordis.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('DSH plugin respects enabled=false and includeAuxiliary=false', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-dsh-flags-'));
  const originalFetch = globalThis.fetch;
  try {
    // 1) enabled: false installs no fetch hook and no llm/stream listener, but keeps /loom command.
    const disabledCordis = createMockCordis({ withCommands: true });
    const applyDisabled = createDshProxyPlugin({
      find: async () => null,
      ensure: async () => null,
      stop: async () => null,
    });
    applyDisabled(disabledCordis.ctx, { enabled: false, autoStart: false, dataDir: dir });
    assert.equal(disabledCordis.listeners.length, 0);
    assert.equal(globalThis.fetch, originalFetch);
    assert.ok(disabledCordis.commands.has('loom'));
    await disabledCordis.dispose();

    // 2) includeAuxiliary: false bypasses calls with options.purpose.
    const seenUrls: string[] = [];
    const upstream = createServer((req, res) => {
      seenUrls.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    const upstreamBase = await listen(upstream);
    try {
      const auxCordis = createMockCordis({ withCommands: false });
      const applyAux = createDshProxyPlugin({
        find: async () => ({
          service: 'context-loom',
          protocolVersion: 1,
          pid: process.pid,
          dataDir: dir,
        }),
        localFetch: async () => {
          throw new Error('localFetch must not be called for skipped auxiliary calls');
        },
      });
      applyAux(auxCordis.ctx, {
        baseUrl: 'http://127.0.0.1:18998',
        dataDir: dir,
        autoStart: false,
        includeAuxiliary: false,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const stream = auxCordis.runStream(
        {
          provider: 'deepseek-official',
          model: 'deepseek-flash',
          sessionId: 'sess-aux',
          purpose: 'session-title',
        },
        async function* () {
          const res = await fetch(`${upstreamBase}/anthropic/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'deepseek-flash', messages: [] }),
          });
          assert.equal(res.status, 200);
          await res.text();
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      );
      for await (const _chunk of stream) {
        // drain
      }
      assert.deepEqual(seenUrls, ['/anthropic/v1/messages']);
      await auxCordis.dispose();
    } finally {
      await close(upstream);
    }
  } finally {
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
  }
});
