import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createPiProxyExtension,
  getPiProxyBaseUrl,
  type PiExtensionApi,
} from '../extensions/pi.ts';
import { PiRequestJournal } from '../src/pi-request-journal.ts';

test('builds the local route from the upstream base URL including /v1', () => {
  assert.equal(
    getPiProxyBaseUrl('https://api.example.com/v1', 'http://127.0.0.1:18900'),
    `http://127.0.0.1:18900/proxy/${encodeURIComponent('https://api.example.com/v1')}`,
  );
});

test('honours LOOM_URL when no base is passed', () => {
  const saved = process.env.LOOM_URL;
  process.env.LOOM_URL = 'http://127.0.0.1:18999/';
  try {
    assert.equal(
      getPiProxyBaseUrl('https://api.example.com/v1'),
      `http://127.0.0.1:18999/proxy/${encodeURIComponent('https://api.example.com/v1')}`,
    );
  } finally {
    if (saved === undefined) delete process.env.LOOM_URL;
    else process.env.LOOM_URL = saved;
  }
});

test('preserves input and never routes models after service startup fails', async () => {
  const registrations: unknown[] = [];
  const handlers = new Map<string, Parameters<PiExtensionApi['on']>[1]>();
  createPiProxyExtension(
    {
      registerProvider: (...args) => {
        registrations.push(args);
      },
      on: (event, handler) => {
        handlers.set(event, handler);
      },
    },
    async () => {
      throw new Error('foreign service');
    },
    { journal: false },
  );
  const ctx = {
    model: { provider: 'custom', api: 'openai-completions', baseUrl: 'https://example.com/v1' },
    modelRegistry: { getModelsOfType: () => [] },
    sessionManager: { getSessionId: () => 'session', getLeafId: () => null },
  };
  const sessionStart = handlers.get('session_start');
  const modelSelect = handlers.get('model_select');
  assert(sessionStart && modelSelect);
  await sessionStart({}, ctx);
  await modelSelect({}, ctx);
  assert.deepEqual(registrations, []);
  for (const api of ['openai-completions', 'openai-responses', 'anthropic-messages']) {
    assert.deepEqual(
      await handlers.get('input')?.({}, { ...ctx, model: { ...ctx.model, api } }),
      undefined,
      `${api} input must reach the original provider when Loom fails`,
    );
  }
  assert.equal(
    await handlers.get('input')?.(
      {},
      {
        ...ctx,
        model: { ...ctx.model, api: 'google-generative-ai' },
      },
    ),
    undefined,
    'unsupported APIs must remain usable when Loom fails',
  );
});

test('checks the service again before every provider request', async () => {
  const handlers = new Map<string, Parameters<PiExtensionApi['on']>[1]>();
  let checks = 0;
  createPiProxyExtension(
    { registerProvider: () => {}, on: (event, handler) => handlers.set(event, handler) },
    async () => {
      checks++;
    },
    { journal: false },
  );
  const ctx = {
    model: { provider: 'custom', api: 'openai-completions', baseUrl: 'https://example.com/v1' },
    modelRegistry: { getModelsOfType: () => [] },
    sessionManager: { getSessionId: () => 'session', getLeafId: () => null },
  };
  await handlers.get('session_start')?.({}, ctx);
  await handlers.get('before_provider_headers')?.({ headers: {} }, ctx);
  await handlers.get('before_provider_headers')?.({ headers: {} }, ctx);
  assert.equal(checks, 3);
});

test('routes supported chat models and updates session and branch headers per request', async () => {
  const registrations: Array<[string, Parameters<PiExtensionApi['registerProvider']>[1]]> = [];
  const handlers = new Map<
    string,
    (event: unknown, ctx: Parameters<Parameters<PiExtensionApi['on']>[1]>[1]) => unknown
  >();
  const api: PiExtensionApi = {
    registerProvider: (provider, config) => registrations.push([provider, config]),
    on: (event, handler) => handlers.set(event, handler),
  };
  let ensured = 0;
  createPiProxyExtension(
    api,
    async () => {
      ensured++;
    },
    { journal: false },
  );

  const sessionStart = handlers.get('session_start');
  const modelSelect = handlers.get('model_select');
  const beforeHeaders = handlers.get('before_provider_headers');
  assert(sessionStart && modelSelect && beforeHeaders);

  const upstream = 'https://api.example.com/v1';
  const model = { id: 'chat', provider: 'custom', api: 'openai-completions', baseUrl: upstream };
  const other = {
    ...model,
    id: 'responses',
    api: 'openai-responses',
    baseUrl: 'https://other.example/v2',
  };
  const second = { ...model, id: 'chat-2', baseUrl: 'https://second.example/v1' };
  const models = [model, other, second];
  const context = (
    sessionId: string,
    leafId: string | null,
    currentModel = model,
    name?: string,
  ) => ({
    model: currentModel,
    modelRegistry: { getModelsOfType: (type: string) => (type === 'chat' ? models : []) },
    sessionManager: {
      getSessionId: () => sessionId,
      getLeafId: () => leafId,
      getSessionName: () => name,
    },
  });
  await sessionStart({}, context('session-a', 'leaf-1'));
  assert.equal(ensured, 1);
  assert.deepEqual(registrations, [
    [
      'custom',
      {
        models: [
          { ...model, baseUrl: getPiProxyBaseUrl(upstream) },
          { ...other, baseUrl: getPiProxyBaseUrl(other.baseUrl) },
          { ...second, baseUrl: getPiProxyBaseUrl(second.baseUrl) },
        ],
      },
    ],
  ]);

  const headers: Record<string, string> = {};
  await beforeHeaders({ headers }, context('session-a', 'leaf-1'));
  assert.equal(headers['x-loom-session'], 'session-a');
  assert.equal(headers['x-loom-branch'], 'leaf-1');
  await beforeHeaders({ headers }, context('session-b', 'leaf-2'));
  assert.equal(headers['x-loom-session'], 'session-b');
  assert.equal(headers['x-loom-branch'], 'leaf-2');
  await beforeHeaders({ headers }, context('session-c', null));
  assert.equal(headers['x-loom-session'], 'session-c');
  assert.equal(headers['x-loom-branch'], undefined);
  assert.equal(headers['x-loom-session-name'], undefined, 'unnamed sessions send no title');

  await beforeHeaders({ headers }, context('session-e', 'leaf-4', model, '重构缓存图'));
  assert.equal(decodeURIComponent(headers['x-loom-session-name'] ?? ''), '重构缓存图');
  await beforeHeaders({ headers }, context('session-e', 'leaf-4', model, '重命名\n过的'));
  assert.equal(decodeURIComponent(headers['x-loom-session-name'] ?? ''), '重命名 过的');
  await beforeHeaders({ headers }, context('session-e', 'leaf-4'));
  assert.equal(headers['x-loom-session-name'], undefined, 'clearing the name drops the header');

  modelSelect(
    { model: { ...model, api: 'anthropic-messages' } },
    context('session-d', 'leaf-3', { ...model, api: 'anthropic-messages' }),
  );
  assert.equal(registrations.length, 1);
});

test('provider hooks journal the attempt during an outage, share its proxy ID, and retain it until restart ACK', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-plugin-offline-'));
  const handlers = new Map<string, Parameters<PiExtensionApi['on']>[1]>();
  const journal = new PiRequestJournal(dir, async () => false);
  let checks = 0;
  const ctx = {
    model: { provider: 'test', api: 'openai-completions', baseUrl: 'https://example.com/v1' },
    modelRegistry: { getModelsOfType: () => [] },
    sessionManager: {
      getSessionId: () => 'offline-session',
      getLeafId: () => 'branch',
      getSessionName: () => '中文任务',
    },
  };
  createPiProxyExtension(
    {
      registerProvider: () => {},
      on: (event, handler) => {
        handlers.set(event, handler);
      },
    },
    async () => {
      if (checks++ === 0) return;
      throw new Error('test service stopped');
    },
    { journal },
  );
  try {
    await handlers.get('session_start')?.({}, ctx);
    const headers: Record<string, string | null> = { authorization: 'Bearer must-not-be-archived' };
    await handlers.get('before_provider_headers')?.({ headers }, ctx);
    const id = headers['x-loom-request-id'];
    assert.match(String(id), /^[0-9a-f-]{36}$/i);
    const payload = { messages: [{ role: 'user', content: 'Recover the user request' }] };
    await handlers.get('before_provider_request')?.({ payload }, ctx);
    await handlers.get('message_end')?.(
      { message: { role: 'user', content: 'not an assistant' } },
      ctx,
    );
    assert.equal((await readdir(dir)).length, 1);
    await handlers.get('message_end')?.(
      {
        message: {
          role: 'assistant',
          model: 'actual',
          stopReason: 'error',
          content: [],
          errorMessage: 'service stopped',
        },
      },
      ctx,
    );
    assert.equal((await readdir(dir)).length, 2);
    const archive = await readFile(join(dir, `${id}.request.json`), 'utf8');
    assert.ok(!archive.includes('must-not-be-archived'));
    assert.deepEqual(JSON.parse(archive).request, payload);
    let imported = 0;
    await new PiRequestJournal(dir, async (record) => {
      imported++;
      return !!record.request;
    }).replay();
    assert.equal(imported, 2, 'probe followed by one archived-request replay');
    assert.equal((await readdir(dir)).length, 0);
  } finally {
    await handlers.get('session_shutdown')?.({}, ctx);
    await rm(dir, { recursive: true, force: true });
  }
});
