import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createOpenClawPlugin,
  normalizeLoopbackBaseUrl,
  OPENCLAW_PLUGIN_ID,
  parseOpenClawLoomConfig,
} from '../extensions/openclaw/plugin.ts';
import type {
  OpenClawCommandDefinition,
  OpenClawHookContext,
  OpenClawPluginApi,
} from '../extensions/openclaw/types.ts';
import { createLoomServer } from '../src/server.ts';
import {
  hasImmutableOpenClawFieldDrift,
  normalizeOpenClawAssistantMessages,
  normalizeOpenClawUsage,
  openclawRecordId,
} from '../src/server-openclaw-routes.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn();
  }
});

function createMockApi(pluginConfig?: Record<string, unknown>) {
  const hooks = new Map<string, Array<(event: unknown, ctx?: OpenClawHookContext) => unknown>>();
  const commands = new Map<string, OpenClawCommandDefinition>();
  const warnings: string[] = [];

  const api: OpenClawPluginApi = {
    id: OPENCLAW_PLUGIN_ID,
    ...(pluginConfig ? { pluginConfig } : {}),
    logger: {
      warn: (msg) => warnings.push(msg),
    },
    on(hookName, handler) {
      const list = hooks.get(hookName) ?? [];
      list.push(handler);
      hooks.set(hookName, list);
    },
    registerCommand(command) {
      commands.set(command.name, command);
    },
  };

  async function emit(hookName: string, event: unknown, ctx?: OpenClawHookContext) {
    const handlers = hooks.get(hookName) ?? [];
    let lastResult: unknown;
    for (const handler of handlers) {
      lastResult = await handler(event, ctx);
    }
    return lastResult;
  }

  return { api, hooks, commands, warnings, emit };
}

async function startLoomTestServer() {
  const dataDir = mkdtempSync(join(tmpdir(), 'loom-openclaw-plugin-'));
  const loom = createLoomServer({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    codexRoots: [],
    openclawRoots: [],
  });
  await new Promise<void>((resolve) => loom.listen(0, '127.0.0.1', resolve));
  const addr = loom.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  cleanup.push(async () => {
    loom.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      loom.close((error) => (error ? reject(error) : resolve())),
    );
    await loom.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { loom, baseUrl, dataDir };
}

async function waitForRecords(
  baseUrl: string,
  sessionId: string,
  expectedCount: number,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/requests?session=${encodeURIComponent(sessionId)}`);
    const rows = (await res.json()) as Array<Record<string, unknown>>;
    if (
      rows.length >= expectedCount &&
      rows.every((row) => row.state === 'complete' || row.state === 'error')
    ) {
      return rows;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const finalRes = await fetch(`${baseUrl}/api/requests?session=${encodeURIComponent(sessionId)}`);
  return (await finalRes.json()) as Array<Record<string, unknown>>;
}

test('openclaw.plugin.json and package.json openclaw metadata stay valid and consistent', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'openclaw.plugin.json'), 'utf8')) as {
    id: string;
    version: string;
    contracts?: { conversationAccess?: string[] };
    activation?: { onStartup?: boolean };
    configSchema?: { type?: string; additionalProperties?: boolean };
  };
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    version: string;
    openclaw?: { extensions?: string[] };
    files?: string[];
  };
  assert.equal(manifest.id, OPENCLAW_PLUGIN_ID);
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.activation?.onStartup, true);
  assert.deepEqual(manifest.contracts?.conversationAccess, ['read']);
  assert.equal(manifest.configSchema?.type, 'object');
  assert.equal(manifest.configSchema?.additionalProperties, false);
  assert.deepEqual(pkg.openclaw?.extensions, ['./dist/extensions/openclaw/plugin.js']);
  assert.ok(pkg.files?.includes('openclaw.plugin.json'));
  assert.ok(pkg.files?.includes('extensions/openclaw.js'));
});

test('parseOpenClawLoomConfig enforces loopback-only baseUrl and clamps timeouts', () => {
  assert.equal(normalizeLoopbackBaseUrl('http://127.0.0.1:18900'), 'http://127.0.0.1:18900');
  assert.equal(normalizeLoopbackBaseUrl('http://localhost:18900/'), 'http://127.0.0.1:18900');
  assert.equal(normalizeLoopbackBaseUrl('http://[::1]:18900'), null);
  assert.equal(normalizeLoopbackBaseUrl('https://127.0.0.1:18900'), null);
  assert.equal(normalizeLoopbackBaseUrl('http://example.com:18900'), null);
  assert.equal(normalizeLoopbackBaseUrl('http://127.0.0.1:18900/path'), null);

  const parsed = parseOpenClawLoomConfig(
    {
      baseUrl: 'http://evil.example:18900',
      rewriteTimeoutMs: 50,
      ingestTimeoutMs: 99999,
      autoStart: false,
    },
    {},
  );
  assert.equal(parsed.config.baseUrl, undefined);
  assert.equal(parsed.config.autoStart, false);
  assert.equal(parsed.config.rewriteTimeoutMs, 100);
  assert.equal(parsed.config.ingestTimeoutMs, 10000);
  assert.ok(parsed.warnings.some((w) => w.includes('non-loopback')));
});

test('OpenClaw plugin register() fails open on invalid LOOM_URL/LOOM_PORT and defaults to port 18900', () => {
  const prevUrl = process.env.LOOM_URL;
  const prevPort = process.env.LOOM_PORT;
  process.env.LOOM_URL = 'http://localhost:18900';
  process.env.LOOM_PORT = 'not-a-port';
  try {
    const warnings: string[] = [];
    let registeredHooks = 0;
    const plugin = createOpenClawPlugin({
      env: {},
      find: async () => null,
      ensure: async () => null,
    });
    assert.doesNotThrow(() => {
      plugin.register({
        pluginConfig: { autoStart: false },
        logger: { warn: (msg: string) => warnings.push(msg) },
        on: () => {
          registeredHooks++;
        },
        registerCommand: () => {},
      });
    });
    assert.ok(registeredHooks > 0);
    assert.ok(warnings.some((w) => w.includes('18900')));
  } finally {
    if (prevUrl === undefined) delete process.env.LOOM_URL;
    else process.env.LOOM_URL = prevUrl;
    if (prevPort === undefined) delete process.env.LOOM_PORT;
    else process.env.LOOM_PORT = prevPort;
  }
});

test('OpenClaw route helpers normalize usage, AgentMessage blocks, record IDs, and immutable guards', () => {
  const usage = normalizeOpenClawUsage({
    input: 200,
    output: 50,
    cacheRead: 800,
    cacheWrite: 100,
    total: 1150,
  });
  assert.deepEqual(usage, {
    prompt_tokens: 1100,
    completion_tokens: 50,
    total_tokens: 1150,
    prompt_tokens_details: {
      cached_tokens: 800,
      cache_write_tokens: 100,
    },
    cached_tokens: 800,
    cache_write_tokens: 100,
  });

  const messages = normalizeOpenClawAssistantMessages({
    lastAssistant: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'Checking repository layout' },
        { type: 'text', text: 'Let me run a tool.' },
        { type: 'toolCall', id: 'tc-1', name: 'read_file', arguments: { path: 'README.md' } },
      ],
    },
  });
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.role, 'assistant');
  assert.equal(messages[0]?.content, 'Let me run a tool.');
  assert.equal(messages[0]?.reasoning_content, 'Checking repository layout');
  assert.equal((messages[0]?.tool_calls as Array<{ id: string }>)?.[0]?.id, 'tc-1');

  assert.equal(openclawRecordId('sess-1', 'req-1'), openclawRecordId('sess-1', 'req-1'));
  assert.notEqual(openclawRecordId('sess-1', 'req-1'), openclawRecordId('sess-1', 'req-2'));

  const orig = {
    model: 'gpt-5.4',
    tools: [{ type: 'function', function: { name: 'exec' } }],
    tool_choice: 'auto',
    messages: [{ role: 'user', content: 'hi' }],
  };
  assert.equal(
    hasImmutableOpenClawFieldDrift(orig, {
      ...orig,
      messages: [{ role: 'user', content: 'edited' }],
    }),
    false,
  );
  assert.equal(hasImmutableOpenClawFieldDrift(orig, { ...orig, model: 'other-model' }), true);
  assert.equal(hasImmutableOpenClawFieldDrift(orig, { ...orig, tool_choice: 'none' }), true);
  assert.equal(
    hasImmutableOpenClawFieldDrift(
      { ...orig, generation_config: { tool_choice: 'auto' } },
      { ...orig, generation_config: { tool_choice: 'required' } },
    ),
    true,
  );
});

test('before_model_request rewrites non-destructively and llm_output ingests original + forwarded records', async () => {
  const { baseUrl } = await startLoomTestServer();
  const sessionId = 'oc-session-edit-1';

  // Seed a first captured turn so we can create an active context edit draft on that session.
  const plugin = createOpenClawPlugin({ env: {} });
  const { api, emit } = createMockApi({ baseUrl, autoStart: false });
  plugin.register(api);

  const ctx: OpenClawHookContext = {
    runId: 'run-1',
    agentId: 'main',
    sessionKey: 'agent:main:main',
    sessionId,
    workspaceDir: '/tmp/openclaw-workspace',
    modelProviderId: 'openai',
    modelId: 'gpt-5.4',
  };

  const payload1 = {
    model: 'gpt-5.4',
    tools: [{ type: 'function', function: { name: 'bash' } }],
    tool_choice: 'auto',
    messages: [
      { role: 'system', content: 'You are OpenClaw.' },
      { role: 'user', content: 'First message to modify' },
    ],
    headers: { authorization: 'Bearer super-secret-key' },
  };

  const firstRewrite = await emit(
    'before_model_request',
    {
      runtime: 'embedded',
      requestKind: 'turn',
      provider: 'openai',
      model: 'gpt-5.4',
      payload: payload1,
    },
    ctx,
  );
  assert.equal(firstRewrite, undefined);

  await emit(
    'model_call_started',
    {
      runId: 'run-1',
      callId: 'call-1',
      sessionId,
      provider: 'openai',
      model: 'gpt-5.4',
      api: 'openai-completions',
    },
    ctx,
  );
  await emit(
    'model_call_ended',
    {
      runId: 'run-1',
      callId: 'call-1',
      sessionId,
      provider: 'openai',
      model: 'gpt-5.4',
      durationMs: 420,
      timeToFirstByteMs: 110,
      outcome: 'completed',
    },
    ctx,
  );
  await emit(
    'llm_output',
    {
      runId: 'run-1',
      sessionId,
      provider: 'openai',
      model: 'gpt-5.4',
      assistantTexts: ['First reply'],
      usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 10, total: 180 },
    },
    ctx,
  );

  const rows1 = await waitForRecords(baseUrl, sessionId, 1);
  assert.equal(rows1.length, 1);
  assert.equal(rows1[0]?.client, 'openclaw');
  assert.equal(rows1[0]?.source, 'openclaw-plugin');
  assert.equal(rows1[0]?.cwd, '/tmp/openclaw-workspace');
  assert.equal(rows1[0]?.durationMs, 420);
  assert.equal(rows1[0]?.timeToFirstByteMs, 110);

  // Verify auth headers were stripped from stored request.
  const detail1Res = await fetch(`${baseUrl}/api/requests/${rows1[0]?.id}`);
  const detail1 = (await detail1Res.json()) as Record<string, unknown>;
  assert.equal(JSON.stringify(detail1).includes('super-secret-key'), false);

  // Inspect session context edit state and apply an active edit modifying the first user message.
  const editStateRes = await fetch(
    `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/context-edit`,
  );
  const editState = (await editStateRes.json()) as {
    preview: { items: Array<{ role: string; anchor: Record<string, unknown> }> };
  };
  const userItem = editState.preview.items.find((item) => item.role === 'user');
  assert.ok(userItem);

  const saveDraftRes = await fetch(
    `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/context-edit`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        plan: {
          ops: [
            {
              id: 'op-1',
              op: 'replace_text',
              anchor: userItem.anchor,
              text: 'Rewritten prompt via Context Loom',
            },
          ],
          presetIds: [],
        },
        apply: true,
      }),
    },
  );
  assert.equal(saveDraftRes.status, 200);

  // Run second turn: before_model_request must return rewritten payload while preserving tools/model.
  const ctx2: OpenClawHookContext = { ...ctx, runId: 'run-2' };
  const payload2 = {
    model: 'gpt-5.4',
    tools: [{ type: 'function', function: { name: 'bash' } }],
    tool_choice: 'auto',
    messages: [
      { role: 'system', content: 'You are OpenClaw.' },
      { role: 'user', content: 'First message to modify' },
      { role: 'assistant', content: 'First reply' },
      { role: 'user', content: 'Second turn question' },
    ],
  };

  const rewriteResult = (await emit(
    'before_model_request',
    {
      runtime: 'embedded',
      requestKind: 'turn',
      provider: 'openai',
      model: 'gpt-5.4',
      payload: payload2,
    },
    ctx2,
  )) as
    | {
        payload?: {
          model?: string;
          tools?: unknown[];
          tool_choice?: string;
          messages?: Array<{ content: string }>;
        };
      }
    | undefined;

  assert.ok(rewriteResult?.payload);
  assert.equal(rewriteResult.payload.model, 'gpt-5.4');
  assert.equal(rewriteResult.payload.tool_choice, 'auto');
  assert.deepEqual(rewriteResult.payload.tools, payload2.tools);
  assert.equal(rewriteResult.payload.messages?.[1]?.content, 'Rewritten prompt via Context Loom');
  // Original payload object was NOT mutated in place.
  assert.equal(payload2.messages[1]?.content, 'First message to modify');

  await emit(
    'llm_output',
    {
      runId: 'run-2',
      sessionId,
      provider: 'openai',
      model: 'gpt-5.4',
      assistantTexts: ['Second reply'],
      usage: { input: 120, output: 30, cacheRead: 60, total: 210 },
    },
    ctx2,
  );

  const rows2 = await waitForRecords(baseUrl, sessionId, 2);
  assert.equal(rows2.length, 2);
  const secondRow = rows2.find((r) => r.id !== rows1[0]?.id);
  assert.ok(secondRow);
  const detail2Res = await fetch(`${baseUrl}/api/requests/${secondRow.id}`);
  const detail2 = (await detail2Res.json()) as {
    forwardedSame: boolean;
    request: { messages: Array<{ content: string }> };
    forwardedRequest: { messages: Array<{ content: string }> };
  };
  assert.equal(detail2.forwardedSame, false);
  assert.equal(detail2.request.messages[1]?.content, 'First message to modify');
  assert.equal(detail2.forwardedRequest.messages[1]?.content, 'Rewritten prompt via Context Loom');
});

test('observation-only fallback (llm_input + llm_output), subagent attribution, incognito skip, and error capture', async () => {
  const { baseUrl } = await startLoomTestServer();
  const plugin = createOpenClawPlugin({ env: {} });
  const { api, emit, commands } = createMockApi({ baseUrl, autoStart: false });
  plugin.register(api);

  // Subagent spawned attribution
  await emit('subagent_spawned', {
    childSessionId: 'oc-child-1',
    parentSessionId: 'oc-parent-1',
  });

  // Observation-only turn without before_model_request
  await emit(
    'llm_input',
    {
      runId: 'obs-run-1',
      sessionId: 'oc-child-1',
      provider: 'anthropic',
      model: 'claude-sonnet',
      systemPrompt: 'System guidance',
      prompt: 'Inspect subagent task',
      historyMessages: [],
    },
    { runId: 'obs-run-1', sessionId: 'oc-child-1', agentId: 'worker', workspaceDir: '/tmp/sub' },
  );
  await emit(
    'llm_output',
    {
      runId: 'obs-run-1',
      sessionId: 'oc-child-1',
      provider: 'anthropic',
      model: 'claude-sonnet',
      assistantTexts: ['Subagent done'],
      usage: { input: 40, output: 15, total: 55 },
    },
    { runId: 'obs-run-1', sessionId: 'oc-child-1', agentId: 'worker' },
  );

  const childRows = await waitForRecords(baseUrl, 'oc-child-1', 1);
  assert.equal(childRows.length, 1);
  assert.equal(childRows[0]?.parentSession, 'oc-parent-1');
  assert.equal(childRows[0]?.origin, 'subagent');

  // Model call error outcome is recorded immediately without waiting for llm_output
  await emit(
    'before_model_request',
    {
      provider: 'openai',
      model: 'gpt-5.4',
      payload: { model: 'gpt-5.4', messages: [{ role: 'user', content: 'Trigger error' }] },
    },
    { runId: 'err-run-1', sessionId: 'oc-err-1' },
  );
  await emit(
    'model_call_ended',
    {
      runId: 'err-run-1',
      callId: 'call-err-1',
      sessionId: 'oc-err-1',
      provider: 'openai',
      model: 'gpt-5.4',
      durationMs: 250,
      outcome: 'error',
      errorCategory: 'rate_limit',
    },
    { runId: 'err-run-1', sessionId: 'oc-err-1' },
  );
  const errRows = await waitForRecords(baseUrl, 'oc-err-1', 1);
  assert.equal(errRows.length, 1);
  assert.equal(errRows[0]?.state, 'error');
  assert.equal(errRows[0]?.error, 'rate_limit');

  // Incognito session is strictly skipped
  await emit(
    'before_model_request',
    {
      incognito: true,
      payload: { model: 'gpt-5.4', messages: [{ role: 'user', content: 'Secret' }] },
    },
    { runId: 'incog-1', sessionId: 'oc-incog-1', sessionKey: 'agent:main:incognito:1' },
  );
  await emit(
    'llm_output',
    {
      runId: 'incog-1',
      sessionId: 'oc-incog-1',
      provider: 'openai',
      model: 'gpt-5.4',
      assistantTexts: ['Secret reply'],
    },
    { runId: 'incog-1', sessionId: 'oc-incog-1', sessionKey: 'agent:main:incognito:1' },
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  const incogRes = await fetch(`${baseUrl}/api/requests?session=oc-incog-1`);
  assert.deepEqual(await incogRes.json(), []);

  // /loom command returns live status and URL
  const loomCmd = commands.get('loom');
  assert.ok(loomCmd);
  const urlReply = await loomCmd.handler({ args: 'url' });
  assert.equal(urlReply.text, baseUrl);
  const statusReply = await loomCmd.handler({ args: 'status' });
  assert.match(statusReply.text, /Context Loom is running/);
});

test('before_model_request fails open when Loom server is unreachable or times out', async () => {
  const hangingFetch: typeof globalThis.fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });

  const plugin = createOpenClawPlugin({
    fetch: hangingFetch,
    env: {},
  });
  const { api, emit } = createMockApi({
    baseUrl: 'http://127.0.0.1:43999',
    autoStart: false,
    rewriteTimeoutMs: 100,
  });
  plugin.register(api);

  const startedAt = Date.now();
  const result = await emit(
    'before_model_request',
    {
      provider: 'openai',
      model: 'gpt-5.4',
      payload: { model: 'gpt-5.4', messages: [{ role: 'user', content: 'Hello' }] },
    },
    { runId: 'timeout-run', sessionId: 'oc-timeout-1' },
  );
  const elapsed = Date.now() - startedAt;
  assert.equal(result, undefined);
  assert.ok(elapsed < 1000, `expected fast fail-open timeout, got ${elapsed}ms`);
});
