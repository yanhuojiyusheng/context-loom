import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { isGoogleInteractionsRequest } from '../src/google-interactions.ts';
import { localTransport } from '../src/local-fetch.ts';
import { decodeResponse, object, requestContext } from '../src/protocol.ts';
import { createLoomServer } from '../src/server.ts';
import { piProviderFixture } from './pi-provider-fixture.ts';

const sampleRequest = {
  model: 'gemini-4-hydrogen',
  store: false,
  stream: true,
  system_instruction: 'Be concise and verify facts.',
  tools: [
    {
      type: 'function',
      name: 'read',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
  ],
  generation_config: {
    thinking_level: 'high',
    thinking_summaries: 'auto',
    max_output_tokens: 65536,
  },
  input: [
    {
      type: 'user_input',
      content: [
        { type: 'text', text: 'Check this screenshot and file' },
        { type: 'image', mime_type: 'image/png', data: 'iVBORw0KGgo=' },
      ],
    },
    {
      type: 'thought',
      signature: 'sig-turn-1',
      summary: [{ type: 'text', text: 'Inspecting file first' }],
    },
    {
      type: 'function_call',
      id: 'call_1',
      name: 'read',
      arguments: { path: 'src/app.ts' },
    },
    {
      type: 'function_result',
      call_id: 'call_1',
      name: 'read',
      result: 'export const ok = true;',
    },
    {
      type: 'model_output',
      content: [{ type: 'text', text: 'Done reading.' }],
    },
    {
      type: 'user_input',
      content: [{ type: 'text', text: 'Now summarize' }],
    },
  ],
};

const sampleEvents = [
  {
    event_type: 'step.start',
    index: 0,
    step: { type: 'thought' },
  },
  {
    event_type: 'step.delta',
    index: 0,
    delta: {
      type: 'thought_summary',
      content: { type: 'text', text: 'Drafting summary' },
    },
  },
  {
    event_type: 'step.delta',
    index: 0,
    delta: { type: 'thought_signature', signature: 'sig-part-1' },
  },
  {
    event_type: 'step.delta',
    index: 0,
    delta: { type: 'thought_signature', signature: '-part-2' },
  },
  { event_type: 'step.stop', index: 0 },
  {
    event_type: 'step.start',
    index: 1,
    step: { type: 'model_output' },
  },
  {
    event_type: 'step.delta',
    index: 1,
    delta: { type: 'text', text: 'Summary: ' },
  },
  {
    event_type: 'step.delta',
    index: 1,
    delta: { type: 'text', text: 'all green.' },
  },
  { event_type: 'step.stop', index: 1 },
  {
    event_type: 'step.start',
    index: 2,
    step: { type: 'function_call', id: 'call_2', name: 'read' },
  },
  {
    event_type: 'step.delta',
    index: 2,
    delta: { type: 'arguments_delta', arguments: '{"path":' },
  },
  {
    event_type: 'step.delta',
    index: 2,
    delta: { type: 'arguments_delta', arguments: '"README.md"}' },
  },
  { event_type: 'step.stop', index: 2 },
  {
    event_type: 'interaction.completed',
    interaction: {
      id: 'inter-123',
      model: 'gemini-4-hydrogen',
      status: 'requires_action',
      usage: {
        total_input_tokens: 20007,
        total_cached_tokens: 17296,
        total_output_tokens: 99,
        total_thought_tokens: 111,
        total_tokens: 20217,
      },
    },
  },
];

const sse = (items: unknown[], done = true) =>
  `${items.map((x) => `data: ${JSON.stringify(x)}\n\n`).join('')}${done ? 'data: [DONE]\n\n' : ''}`;

test('Google Interactions request converts steps, images, thoughts and tools without misclassifying OpenAI Responses', () => {
  assert.equal(isGoogleInteractionsRequest(sampleRequest), true);
  const view = requestContext(sampleRequest);
  assert.equal(view.model, 'gemini-4-hydrogen');
  assert.deepEqual(view.generation_config, sampleRequest.generation_config);
  assert.deepEqual(view.tools, [
    {
      type: 'function',
      function: {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      },
    },
  ]);
  assert.deepEqual(view.messages, [
    { role: 'system', content: 'Be concise and verify facts.' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Check this screenshot and file' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
      ],
    },
    {
      role: 'assistant',
      reasoning: 'Inspecting file first',
      reasoning_details: [{ type: 'reasoning.encrypted', data: 'sig-turn-1' }],
    },
    {
      role: 'assistant',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'read', arguments: '{"path":"src/app.ts"}' },
        },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'call_1',
      name: 'read',
      content: 'export const ok = true;',
    },
    { role: 'assistant', content: 'Done reading.' },
    { role: 'user', content: 'Now summarize' },
  ]);

  // Google Interactions string input still carries its system instruction.
  const googleString = {
    model: 'gemini-4-hydrogen',
    input: 'hi',
    system_instruction: 'Be concise.',
  };
  assert.equal(isGoogleInteractionsRequest(googleString), true);
  assert.deepEqual(requestContext(googleString).messages, [
    { role: 'system', content: 'Be concise.' },
    { role: 'user', content: 'hi' },
  ]);
  assert.equal(
    isGoogleInteractionsRequest({ model: 'gpt-5', input: 'hi', instructions: 'Follow rules' }),
    false,
  );

  // OpenAI Responses input must not be intercepted by Google Interactions detection.
  const openAiResponses = {
    model: 'gpt-5',
    instructions: 'Follow rules',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'function_call', call_id: 'fc_1', name: 'bash', arguments: '{"cmd":"ls"}' },
      { type: 'function_call_output', call_id: 'fc_1', output: 'ok' },
    ],
  };
  assert.equal(isGoogleInteractionsRequest(openAiResponses), false);
  const responsesView = requestContext(openAiResponses);
  assert.deepEqual(responsesView.messages, [
    { role: 'system', content: 'Follow rules' },
    { role: 'user', content: 'hello' },
    {
      role: 'assistant',
      tool_calls: [
        { id: 'fc_1', type: 'function', function: { name: 'bash', arguments: '{"cmd":"ls"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'fc_1', content: 'ok' },
  ]);
});

test('Google Interactions SSE and JSON decode thoughts, text, tool calls, usage and terminal errors', () => {
  const decoded = decodeResponse(sse(sampleEvents), true);
  assert.equal(decoded.complete, true);
  assert.equal(decoded.parseError, false);
  assert.equal(decoded.upstreamError, null);
  assert.equal(decoded.model, 'gemini-4-hydrogen');
  assert.equal(decoded.responseId, 'inter-123');
  assert.deepEqual(decoded.messages, [
    {
      role: 'assistant',
      reasoning: 'Drafting summary',
      reasoning_details: [{ type: 'reasoning.encrypted', data: 'sig-part-1-part-2' }],
      content: 'Summary: all green.',
      tool_calls: [
        {
          id: 'call_2',
          type: 'function',
          function: { name: 'read', arguments: '{"path":"README.md"}' },
        },
      ],
    },
  ]);
  assert.deepEqual(decoded.usage, {
    total_input_tokens: 20007,
    total_cached_tokens: 17296,
    total_output_tokens: 99,
    total_thought_tokens: 111,
    total_tokens: 20217,
    prompt_tokens: 20007,
    completion_tokens: 210,
    prompt_tokens_details: { cached_tokens: 17296 },
    completion_tokens_details: { reasoning_tokens: 111 },
    cache_write_tokens: 0,
  });

  // Non-streaming JSON response
  const nonStream = decodeResponse(
    JSON.stringify({
      id: 'inter-json',
      model: 'gemini-4-hydrogen',
      status: 'completed',
      outputs: [
        { type: 'thought', summary: [{ type: 'text', text: 'Thinking' }], signature: 'sig' },
        { type: 'model_output', content: [{ type: 'text', text: 'Answer' }] },
      ],
      usage: {
        total_input_tokens: 100,
        total_cached_tokens: 40,
        total_output_tokens: 15,
        total_thought_tokens: 5,
        total_tokens: 120,
      },
    }),
    false,
  );
  assert.equal(nonStream.complete, true);
  assert.equal(nonStream.responseId, 'inter-json');
  assert.equal(object(nonStream.usage).prompt_tokens, 100);
  assert.equal(object(nonStream.usage).completion_tokens, 20);
  assert.deepEqual(nonStream.messages, [
    {
      role: 'assistant',
      reasoning: 'Thinking',
      reasoning_details: [{ type: 'reasoning.encrypted', data: 'sig' }],
      content: 'Answer',
    },
  ]);

  // Truncated stream without interaction.completed is marked incomplete.
  const truncated = decodeResponse(sse(sampleEvents.slice(0, 8), false), true);
  assert.equal(truncated.complete, false);
  assert.equal(truncated.upstreamError, null);

  // Stream error or failed interaction status records upstreamError and complete=false.
  const failed = decodeResponse(
    sse([
      { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
      { event_type: 'error', error: { message: 'quota exhausted' } },
    ]),
    true,
  );
  assert.equal(failed.complete, false);
  assert.match(failed.upstreamError ?? '', /quota exhausted/);

  const failedStatus = decodeResponse(
    sse([
      {
        event_type: 'interaction.completed',
        interaction: { id: 'inter-fail', status: 'failed', error: { message: 'backend failed' } },
      },
    ]),
    true,
  );
  assert.equal(failedStatus.complete, false);
  assert.match(failedStatus.upstreamError ?? '', /backend failed/);
});

test('Google Interactions incomplete status is not marked complete', () => {
  for (const [body, streaming] of [
    [
      sse([
        {
          event_type: 'interaction.completed',
          interaction: { id: 'inter-incomplete', status: 'incomplete' },
        },
      ]),
      true,
    ],
    [JSON.stringify({ id: 'inter-incomplete', status: 'incomplete', outputs: [] }), false],
  ] as const) {
    const decoded = decodeResponse(body, streaming);
    assert.equal(decoded.complete, false);
    assert.match(decoded.upstreamError ?? '', /incomplete/);
  }
  const requiresAction = decodeResponse(
    sse([
      {
        event_type: 'interaction.completed',
        interaction: { id: 'inter-action', status: 'requires_action' },
      },
    ]),
    true,
  );
  assert.equal(requiresAction.complete, true);
});

test('Google Interactions treats placeholder initial arguments as empty before deltas', () => {
  const placeholder = decodeResponse(
    sse([
      {
        event_type: 'step.start',
        index: 0,
        step: { type: 'function_call', id: 'call_3', name: 'read', arguments: {} },
      },
      {
        event_type: 'step.delta',
        index: 0,
        delta: { type: 'arguments_delta', arguments: '{"path":"a"}' },
      },
      {
        event_type: 'interaction.completed',
        interaction: { id: 'inter-placeholder', status: 'completed' },
      },
    ]),
    true,
  );
  const placeholderArgs = placeholder.messages[0]?.tool_calls;
  assert.ok(Array.isArray(placeholderArgs));
  const firstPlaceholder = object(placeholderArgs[0]);
  assert.equal(object(firstPlaceholder.function).arguments, '{"path":"a"}');
  assert.deepEqual(JSON.parse(String(object(firstPlaceholder.function).arguments)), {
    path: 'a',
  });

  const noArguments = decodeResponse(
    sse([
      {
        event_type: 'step.start',
        index: 0,
        step: { type: 'function_call', id: 'call_4', name: 'read' },
      },
      {
        event_type: 'step.delta',
        index: 0,
        delta: { type: 'arguments_delta', arguments: '{"path":"b"}' },
      },
      {
        event_type: 'interaction.completed',
        interaction: { id: 'inter-noargs', status: 'completed' },
      },
    ]),
    true,
  );
  assert.deepEqual(noArguments.messages, [
    {
      role: 'assistant',
      tool_calls: [
        {
          id: 'call_4',
          type: 'function',
          function: { name: 'read', arguments: '{"path":"b"}' },
        },
      ],
    },
  ]);

  const partialInitial = decodeResponse(
    sse([
      {
        event_type: 'step.start',
        index: 0,
        step: {
          type: 'function_call',
          id: 'call_5',
          name: 'read',
          arguments: '{"a":',
        },
      },
      { event_type: 'step.delta', index: 0, delta: { type: 'arguments_delta', arguments: '1}' } },
      {
        event_type: 'interaction.completed',
        interaction: { id: 'inter-partial', status: 'completed' },
      },
    ]),
    true,
  );
  assert.deepEqual(partialInitial.messages, [
    {
      role: 'assistant',
      tool_calls: [
        {
          id: 'call_5',
          type: 'function',
          function: { name: 'read', arguments: '{"a":1}' },
        },
      ],
    },
  ]);
});

test('Google Interactions keeps argument deltas without step.start and accepts call_id', () => {
  const orphan = decodeResponse(
    sse([
      {
        event_type: 'step.delta',
        index: 0,
        delta: { type: 'arguments_delta', arguments: '{"a":' },
      },
      { event_type: 'step.delta', index: 0, delta: { type: 'arguments_delta', arguments: '1}' } },
      {
        event_type: 'interaction.completed',
        interaction: { id: 'inter-orphan', status: 'completed' },
      },
    ]),
    true,
  );
  assert.deepEqual(orphan.messages, [
    {
      role: 'assistant',
      tool_calls: [{ id: '', type: 'function', function: { name: '', arguments: '{"a":1}' } }],
    },
  ]);

  const callId = decodeResponse(
    sse([
      {
        event_type: 'step.start',
        index: 0,
        step: { type: 'function_call', call_id: 'call_9', name: 'read' },
      },
      { event_type: 'step.delta', index: 0, delta: { type: 'arguments_delta', arguments: '{}' } },
      {
        event_type: 'interaction.completed',
        interaction: { id: 'inter-call', status: 'completed' },
      },
    ]),
    true,
  );
  assert.deepEqual(callId.messages, [
    {
      role: 'assistant',
      tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'read', arguments: '{}' } }],
    },
  ]);
});

test('Google Interactions merges terminal output metadata into streamed tool calls', () => {
  const metadata = decodeResponse(
    sse([
      {
        event_type: 'step.delta',
        index: 0,
        delta: { type: 'arguments_delta', arguments: '{"x":1}' },
      },
      {
        event_type: 'interaction.completed',
        interaction: {
          status: 'requires_action',
          outputs: [{ type: 'function_call', id: 'a', name: 'f', arguments: { x: 1 } }],
        },
      },
    ]),
    true,
  );
  assert.equal(metadata.complete, true);
  assert.deepEqual(metadata.messages, [
    {
      role: 'assistant',
      tool_calls: [{ id: 'a', type: 'function', function: { name: 'f', arguments: '{"x":1}' } }],
    },
  ]);

  const placeholder = decodeResponse(
    sse([
      {
        event_type: 'step.delta',
        index: 0,
        delta: { type: 'arguments_delta', arguments: '{"x":1}' },
      },
      {
        event_type: 'interaction.completed',
        interaction: {
          status: 'requires_action',
          outputs: [{ type: 'function_call', id: 'b', name: 'g', arguments: {} }],
        },
      },
    ]),
    true,
  );
  assert.deepEqual(placeholder.messages, [
    {
      role: 'assistant',
      tool_calls: [{ id: 'b', type: 'function', function: { name: 'g', arguments: '{"x":1}' } }],
    },
  ]);
});

test('pi routes Google Interactions calls through Loom proxy while leaving unsupported APIs untouched', async (t) => {
  t.mock.method(localTransport, 'fetch', async () => new Response('{}'));
  const model = {
    id: 'gemini-4-hydrogen',
    api: 'google-interactions',
    provider: 'google-ai-ultra',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  };
  const sent: {
    baseUrl: string;
    session: string | null | undefined;
    provider: string | null | undefined;
  }[] = [];
  const fixture = piProviderFixture({
    context: {
      model,
      modelRegistry: {},
      sessionManager: { getSessionId: () => 'mgr-session', getLeafId: () => null },
    },
    send: async (target, _payload, options) => {
      sent.push({
        baseUrl: target.baseUrl,
        session: options?.headers?.['x-loom-session'],
        provider: options?.headers?.['x-loom-provider'],
      });
    },
  });
  try {
    await fixture.start();
    await fixture.request();
    assert.match(sent[0]?.baseUrl ?? '', /\/proxy\//);
    assert.equal(sent[0]?.session, 'mgr-session');
    assert.equal(sent[0]?.provider, 'google-ai-ultra');
    assert.equal(model.baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
    fixture.ctx.model = { ...model, api: 'google-generative-ai' };
    await fixture.request();
    assert.deepEqual(sent[1], {
      baseUrl: model.baseUrl,
      session: undefined,
      provider: undefined,
    });
  } finally {
    await fixture.shutdown();
  }
});

test('Google Interactions proxy forwards bytes and OAuth header, streams SSE, stores native evidence and serves context view', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-google-interactions-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const wire = sse(sampleEvents);
  let seenBody = '';
  let seenPath = '';
  let seenAuth: string | string[] | undefined;
  const upstream = createServer(async (req, res) => {
    seenPath = req.url ?? '';
    seenAuth = req.headers.authorization;
    for await (const part of req) seenBody += part.toString();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(wire);
  });
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  try {
    await storage.waitUntilReady();
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const up = upstream.address();
    const address = server.address();
    assert.ok(up && address && typeof up !== 'string' && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const payload = JSON.stringify(sampleRequest);
    const upstreamBase = `http://127.0.0.1:${up.port}/v1beta`;
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(upstreamBase)}/interactions:createPerUserQuota`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer secret-oauth-token',
          'x-loom-session': 'mgr-session-1',
          'x-loom-provider': 'google-ai-ultra',
          'x-loom-session-name': encodeURIComponent('周修#1'),
        },
        body: payload,
      },
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), wire);
    assert.equal(seenPath, '/v1beta/interactions:createPerUserQuota');
    assert.equal(seenAuth, 'Bearer secret-oauth-token');
    assert.equal(seenBody, payload);

    let rows = await storage.list(['mgr-session-1']);
    for (let n = 0; n < 100 && rows[0]?.status !== 'complete'; n++) {
      await new Promise((r) => setTimeout(r, 10));
      rows = await storage.list(['mgr-session-1']);
    }
    const row = rows[0];
    assert.ok(row);
    assert.equal(row.status, 'complete');
    assert.equal(row.summary.model, 'gemini-4-hydrogen');
    assert.equal(row.summary.responseModel, 'gemini-4-hydrogen');
    assert.equal(row.summary.provider, 'google-ai-ultra');
    assert.equal(row.summary.sessionName, '周修#1');

    const saved = await storage.get(row.id);
    assert.deepEqual(saved?.request, sampleRequest);
    assert.equal(object(saved?.response).raw, wire);
    assert.equal(JSON.stringify(saved).includes('secret-oauth-token'), false);

    const detail = object(await (await fetch(`${base}/api/requests/${row.id}`)).json());
    assert.equal(detail.requestProtocol, 'google-interactions');
    assert.equal(JSON.stringify(detail).includes('secret-oauth-token'), false);
    assert.equal(object(detail.response).complete, true);
    assert.equal(object(object(detail.response).usage).prompt_tokens, 20007);
    assert.equal(object(object(detail.response).usage).completion_tokens, 210);
    assert.equal(
      object(object(object(detail.response).usage).prompt_tokens_details).cached_tokens,
      17296,
    );

    const native = await (await fetch(`${base}/api/requests/${row.id}?native=1`)).json();
    assert.deepEqual(native, { request: sampleRequest, forwardedRequest: sampleRequest });
  } finally {
    server.closeAllConnections();
    upstream.closeAllConnections();
    await Promise.all([
      new Promise<void>((r) => server.close(() => r())),
      new Promise<void>((r) => upstream.close(() => r())),
    ]);
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
