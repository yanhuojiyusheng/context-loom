import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createPiProxyExtension,
  type PiExtensionApi,
  type PiExtensionContext,
  type PiExtensionModel,
} from '../extensions/pi.ts';

test('shutdown restores each upstream while preserving other model changes', async () => {
  const handlers = new Map<string, Parameters<PiExtensionApi['on']>[1]>();
  let models: PiExtensionModel[] = [
    { id: 'chat', provider: 'custom', api: 'openai-completions', baseUrl: 'https://one.test/v1' },
    {
      id: 'responses',
      provider: 'custom',
      api: 'openai-responses',
      baseUrl: 'https://two.test/v2',
    },
    { id: 'claude', provider: 'custom', api: 'anthropic-messages', baseUrl: 'https://three.test' },
    { id: 'other', provider: 'custom', api: 'google-generative-ai', baseUrl: 'https://four.test' },
  ];
  const ctx: PiExtensionContext = {
    model: models[0]!,
    modelRegistry: { getModelsOfType: (type) => (type === 'chat' ? models : []) },
    sessionManager: { getSessionId: () => 'reload-session', getLeafId: () => null },
  };
  createPiProxyExtension(
    {
      registerProvider: (_provider, config) => {
        models = config.models;
      },
      on: (event, handler) => handlers.set(event, handler),
    },
    async () => {},
    { journal: false },
  );
  await handlers.get('session_start')?.({}, ctx);
  assert(models[0]?.baseUrl.includes('/proxy/'));
  // Another extension may update a model after Loom routes this provider.
  models[3] = { ...models[3]!, baseUrl: 'https://updated.test' };
  await handlers.get('session_shutdown')?.({}, ctx);
  assert.deepEqual(
    models.map((model) => model.baseUrl),
    ['https://one.test/v1', 'https://two.test/v2', 'https://three.test', 'https://updated.test'],
  );
});

test('reload aborts an unconfirmed replay and leaves its archive for the next instance', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-reload-abort-'));
  const savedUrl = process.env.LOOM_URL;
  const savedDir = process.env.LOOM_DATA_DIR;
  let arrived!: () => void;
  const uploadArrived = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body.request) {
      arrived();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ persisted: false }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  process.env.LOOM_URL = `http://127.0.0.1:${address.port}`;
  process.env.LOOM_DATA_DIR = dir;
  const handlers = new Map<string, Parameters<PiExtensionApi['on']>[1]>();
  const ctx: PiExtensionContext = {
    model: { provider: 'custom', api: 'openai-completions', baseUrl: 'https://one.test/v1' },
    modelRegistry: { getModelsOfType: () => [] },
    sessionManager: { getSessionId: () => 'reload-session', getLeafId: () => null },
  };
  createPiProxyExtension(
    { registerProvider: () => {}, on: (event, handler) => handlers.set(event, handler) },
    async () => {},
  );
  let shutdown: Promise<unknown> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await handlers.get('session_start')?.({}, ctx);
    await handlers.get('before_provider_headers')?.({ headers: {} }, ctx);
    await handlers.get('before_provider_request')?.({ payload: { messages: [] } }, ctx);
    await handlers.get('message_end')?.({ message: { role: 'assistant', content: [] } }, ctx);
    await uploadArrived;
    shutdown = Promise.resolve(handlers.get('session_shutdown')?.({}, ctx));
    const completed = await Promise.race([
      shutdown.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 2000);
      }),
    ]);
    assert.equal(completed, true, 'reload must cancel the network wait');
    assert.equal((await readdir(join(dir, 'pi-pending'))).length, 2);
  } finally {
    if (timer) clearTimeout(timer);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await shutdown;
    if (!shutdown) await handlers.get('session_shutdown')?.({}, ctx);
    if (savedUrl === undefined) delete process.env.LOOM_URL;
    else process.env.LOOM_URL = savedUrl;
    if (savedDir === undefined) delete process.env.LOOM_DATA_DIR;
    else process.env.LOOM_DATA_DIR = savedDir;
    await rm(dir, { recursive: true, force: true });
  }
});
