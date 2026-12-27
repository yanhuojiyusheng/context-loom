import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDshProxyPlugin } from '../extensions/dsh/plugin.ts';
import type {
  DshCommandDefinition,
  DshCordisContext,
  DshEventListenerOptions,
  DshGenerateOptions,
} from '../extensions/dsh/types.ts';
import { AsyncStorage } from '../src/async-storage.ts';
import { createLoomServer } from '../src/server.ts';

async function listen(server: Server, port?: number): Promise<string> {
  await new Promise<void>((resolve) => server.listen(port ?? 0, '127.0.0.1', resolve));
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

function createMockCordis() {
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
  const getService = ((service: string): unknown => {
    if (service === 'sessions') return { get: () => undefined };
    if (service === 'sessionTitle') return undefined;
    if (service === 'commands') return commandRuntime;
    return undefined;
  }) as DshCordisContext['get'];
  const ctx: DshCordisContext = {
    commands: commandRuntime,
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
      if (services.includes('commands')) callback(ctx);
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

  return { ctx, listeners, runStream, dispose };
}

test('DSH plugin with autoStart:false re-probes and registers requests when Loom starts later', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-dsh-late-loom-'));
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) {
      // drain request body
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'msg_late',
        type: 'message',
        role: 'assistant',
        model: 'deepseek-flash',
        content: [{ type: 'text', text: 'late loom ok' }],
        usage: { input_tokens: 5, output_tokens: 3 },
      }),
    );
  });

  const originalFetch = globalThis.fetch;
  let loomPort: number | undefined;
  let loomServer: Server | undefined;
  let storage: AsyncStorage | undefined;
  let cordis: ReturnType<typeof createMockCordis> | undefined;

  try {
    const upstreamBase = await listen(upstream);
    const portProbe = createServer();
    const reservedBase = await listen(portProbe);
    loomPort = Number(new URL(reservedBase).port);
    await close(portProbe);

    let loomAvailable = false;
    let findCalls = 0;
    let ensureCalls = 0;
    cordis = createMockCordis();
    const applyPlugin = createDshProxyPlugin({
      find: async () => {
        findCalls++;
        if (!loomAvailable) return null;
        return {
          service: 'context-loom',
          protocolVersion: 1,
          pid: process.pid,
          dataDir: dir,
        };
      },
      ensure: async () => {
        ensureCalls++;
        throw new Error('autoStart is disabled');
      },
      stop: async () => null,
    });

    applyPlugin(cordis.ctx, {
      baseUrl: `http://127.0.0.1:${loomPort}`,
      dataDir: dir,
      autoStart: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(findCalls, 1, 'initial startup probe should run once');
    assert.equal(loomAvailable, false);

    // Start Context Loom only after the plugin's initial probe has completed.
    storage = new AsyncStorage(join(dir, 'loom.sqlite'));
    loomServer = createLoomServer({ storage, dataDir: dir });
    await storage.waitUntilReady();
    const loomBase = await listen(loomServer, loomPort);
    loomAvailable = true;

    let upstreamStatus = 0;
    const stream = cordis.runStream(
      { provider: 'deepseek-official', model: 'deepseek-flash', sessionId: 'sess-late' },
      async function* () {
        const res = await fetch(`${upstreamBase}/anthropic/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': 'sk-late' },
          body: JSON.stringify({
            model: 'deepseek-flash',
            messages: [{ role: 'user', content: 'hello late loom' }],
          }),
        });
        upstreamStatus = res.status;
        await res.text();
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    );
    for await (const _chunk of stream) {
      // drain
    }

    assert.equal(upstreamStatus, 200);
    assert.equal(ensureCalls, 0, 'autoStart:false must not call ensure');
    assert.ok(findCalls >= 2, 'request path should re-probe Loom after initial miss');

    let recorded: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      const listRes = await fetch(`${loomBase}/api/requests?limit=20`);
      const list = (await listRes.json()) as Array<Record<string, unknown>>;
      recorded = list.find((item) => item.sessionId === 'sess-late');
      if (recorded) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(recorded, 'request should be registered in Loom once it is running');
    assert.equal(recorded.client, 'dsh');
  } finally {
    globalThis.fetch = originalFetch;
    if (cordis) await cordis.dispose();
    if (loomServer) await close(loomServer);
    if (storage) await storage.close();
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});
