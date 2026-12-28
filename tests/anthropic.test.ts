import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { localTransport } from '../src/local-fetch.ts';
import { decodeResponse, object, requestContext } from '../src/protocol.ts';
import { createLoomServer } from '../src/server.ts';
import { piProviderFixture } from './pi-provider-fixture.ts';

const input = {
  model: 'claude-route',
  max_tokens: 100,
  stream: true,
  system: [{ type: 'text', text: 'Be precise', cache_control: { type: 'ephemeral' } }],
  messages: [
    { role: 'user', content: 'Read this file' },
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'call-1', name: 'read', input: { path: 'a' } }],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call-1', content: '{"real":"tool JSON"}' }],
    },
  ],
  tools: [{ name: 'read', description: 'Read', input_schema: { type: 'object' } }],
};
const result = {
  type: 'message',
  role: 'assistant',
  id: 'msg-final',
  model: 'claude-actual',
  content: [
    { type: 'thinking', thinking: 'Check ✓', signature: 'signed' },
    { type: 'text', text: 'Reading ✓' },
    { type: 'tool_use', id: 'call-2', name: 'read', input: { path: 'b' } },
  ],
  stop_reason: 'tool_use',
  usage: {
    input_tokens: 10,
    output_tokens: 12,
    cache_read_input_tokens: 80,
    cache_creation_input_tokens: 10,
  },
};
const events = [
  {
    type: 'message_start',
    message: {
      ...result,
      content: [],
      stop_reason: null,
      usage: { ...result.usage, output_tokens: 0 },
    },
  },
  { type: 'ping' },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Check ✓' } },
  {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'signature_delta', signature: 'signed' },
  },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Reading ✓' } },
  { type: 'content_block_stop', index: 1 },
  {
    type: 'content_block_start',
    index: 2,
    content_block: { type: 'tool_use', id: 'call-2', name: 'read', input: {} },
  },
  {
    type: 'content_block_delta',
    index: 2,
    delta: { type: 'input_json_delta', partial_json: '{"path":' },
  },
  {
    type: 'content_block_delta',
    index: 2,
    delta: { type: 'input_json_delta', partial_json: '"b"}' },
  },
  { type: 'content_block_stop', index: 2 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } },
  { type: 'message_stop' },
];
const sse = (items: unknown[]) => items.map((x) => `data: ${JSON.stringify(x)}\n\n`).join('');
const wire = sse(events);

test('Anthropic JSON and SSE retain ordered blocks, signatures, tool input and merged usage', () => {
  for (const [body, streaming] of [
    [JSON.stringify(result), false],
    [wire, true],
  ] as const) {
    const decoded = decodeResponse(body, streaming);
    assert.equal(decoded.complete, true);
    assert.equal(decoded.model, 'claude-actual');
    assert.equal(decoded.responseId, 'msg-final');
    assert.deepEqual(decoded.messages, [{ role: 'assistant', content: result.content }]);
    assert.deepEqual(decoded.usage, {
      ...result.usage,
      prompt_tokens: 100,
      completion_tokens: 12,
      prompt_tokens_details: { cached_tokens: 80 },
      cache_write_tokens: 10,
    });
  }
  const noCache = decodeResponse(
    JSON.stringify({ ...result, usage: { input_tokens: 7, output_tokens: 2 } }),
    false,
  );
  assert.equal(object(noCache.usage).prompt_tokens, 7);
});

test('Anthropic SSE decodes CRLF, lone CR and mixed line endings like LF', () => {
  const expected = decodeResponse(wire, true);
  assert.equal(expected.complete, true);
  // SSE permits CRLF, LF and lone CR; a single CR immediately followed by LF is one CRLF, so the
  // pairs below never place those bytes next to each other by accident.
  const endings: ReadonlyArray<readonly [string, string]> = [
    ['\r\n', '\r\n'],
    ['\r', '\r'],
    ['\r', '\r\n'],
    ['\r\n', '\r'],
    ['\n', '\r\n'],
  ];
  for (const [line, blank] of endings) {
    const raw = events
      .map((x) => `event: ${x.type}${line}data: ${JSON.stringify(x)}${line}${blank}`)
      .join('');
    assert.deepEqual(
      decodeResponse(raw, true),
      expected,
      `${JSON.stringify(line)}+${JSON.stringify(blank)} decodes like LF`,
    );
  }
});

test('Anthropic incomplete, invalid and error streams retain partial output without claiming completion', () => {
  const partial = decodeResponse(sse(events.slice(0, 11)), true);
  assert.equal(partial.complete, false);
  assert.equal(
    object(((partial.messages[0]?.content ?? []) as unknown[])[2]).partial_json,
    '{"path":',
  );
  for (const suffix of [
    'data: {broken}\n\n',
    sse([{ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]),
  ]) {
    const decoded = decodeResponse(wire + suffix, true);
    assert.equal(decoded.complete, false);
    assert.equal(decoded.messages.length, 1);
    if (suffix.includes('Overloaded')) assert.match(decoded.upstreamError ?? '', /Overloaded/);
    else assert.equal(decoded.parseError, true);
  }
  assert.equal(
    decodeResponse(JSON.stringify({ ...result, stop_reason: null }), false).complete,
    false,
  );
});

test('Anthropic request view includes system and tools without changing captured blocks or native JSON', () => {
  const before = JSON.stringify(input);
  const view = requestContext(input);
  assert.equal(JSON.stringify(input), before);
  assert.equal(Object.hasOwn(view, 'system'), false);
  assert.deepEqual(view.messages, [{ role: 'system', content: input.system }, ...input.messages]);
  assert.deepEqual(view.tools, [
    {
      type: 'function',
      function: { name: 'read', description: 'Read', parameters: { type: 'object' } },
    },
  ]);
  assert.deepEqual(
    (requestContext({ ...input, system: 'String system' }).messages as unknown[])[0],
    { role: 'system', content: 'String system' },
  );
});

test('pi routes Anthropic chat calls while leaving other APIs untouched', async (t) => {
  t.mock.method(localTransport, 'fetch', async () => new Response('{}'));
  const model = {
    id: 'fixture',
    api: 'anthropic-messages',
    provider: 'p',
    baseUrl: 'https://upstream.invalid/v1',
  };
  const sent: { baseUrl: string; session: string | null | undefined }[] = [];
  const fixture = piProviderFixture({
    context: {
      model,
      modelRegistry: {},
      sessionManager: { getSessionId: () => 'session', getLeafId: () => null },
    },
    send: async (target, _payload, options) => {
      sent.push({ baseUrl: target.baseUrl, session: options?.headers?.['x-loom-session'] });
    },
  });
  try {
    await fixture.start();
    await fixture.request();
    assert.match(sent[0]?.baseUrl ?? '', /\/proxy\//);
    assert.equal(sent[0]?.session, 'session');
    assert.equal(model.baseUrl, 'https://upstream.invalid/v1');
    fixture.ctx.model = { ...model, api: 'google-generative-ai' };
    await fixture.request();
    assert.deepEqual(sent[1], { baseUrl: model.baseUrl, session: undefined });
  } finally {
    await fixture.shutdown();
  }
});

for (const streaming of [true, false]) {
  test(`Anthropic ${streaming ? 'SSE' : 'JSON'} proxy forwards bytes and auth, stores native evidence and serves a context view`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-anthropic-'));
    const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
    const responseBody = streaming ? wire : JSON.stringify(result);
    let body = '';
    let seenPath = '';
    let headers: Record<string, string | string[] | undefined> = {};
    const upstream = createServer(async (req, res) => {
      seenPath = req.url ?? '';
      headers = req.headers;
      for await (const part of req) body += part.toString();
      res.writeHead(200, { 'content-type': streaming ? 'text/event-stream' : 'application/json' });
      res.end(responseBody);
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
      const nativeInput = { ...input, stream: streaming };
      const payload = JSON.stringify(nativeInput, null, 2);
      const response = await fetch(
        `${base}/proxy/${encodeURIComponent(`http://127.0.0.1:${up.port}/v1`)}/messages`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-loom-session': 'anthropic-session',
            'x-api-key': 'secret-test-key',
            'anthropic-version': '2023-06-01',
            'anthropic-beta': 'test-beta',
          },
          body: payload,
        },
      );
      assert.equal(response.status, 200);
      assert.equal(await response.text(), responseBody);
      assert.equal(body, payload);
      assert.equal(seenPath, '/v1/messages');
      assert.equal(headers['x-api-key'], 'secret-test-key');
      assert.equal(headers['anthropic-version'], '2023-06-01');
      assert.equal(headers['anthropic-beta'], 'test-beta');
      assert.equal(headers['x-loom-session'], undefined);
      let rows = await storage.list(['anthropic-session']);
      for (let n = 0; n < 100 && rows[0]?.status !== 'complete'; n++) {
        await new Promise((r) => setTimeout(r, 10));
        rows = await storage.list(['anthropic-session']);
      }
      const row = rows[0];
      assert.ok(row);
      assert.equal(row.status, 'complete');
      const saved = await storage.get(row.id);
      assert.deepEqual(saved?.request, nativeInput);
      assert.equal(object(saved?.response).raw, responseBody);
      assert.ok(!JSON.stringify(saved).includes('secret-test-key'));
      const detail = (await (await fetch(`${base}/api/requests/${row.id}`)).json()) as Record<
        string,
        unknown
      >;
      assert.equal(detail.requestProtocol, 'anthropic');
      assert.equal(detail.requestBodyBytes, Buffer.byteLength(JSON.stringify(nativeInput), 'utf8'));
      assert.notEqual(
        detail.requestBodyBytes,
        Buffer.byteLength(payload, 'utf8'),
        'stored JSON excludes wire whitespace',
      );
      assert.deepEqual(object(detail.request).messages, [
        { role: 'system', content: input.system },
        ...input.messages,
      ]);
      assert.deepEqual(object(detail.response).messages, [
        { role: 'assistant', content: result.content },
      ]);
      const native = await (await fetch(`${base}/api/requests/${row.id}?native=1`)).json();
      assert.deepEqual(native, { request: nativeInput, forwardedRequest: nativeInput });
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
}

test('Anthropic empty input_json_delta, null delta usage and empty system stay valid', () => {
  const zeroArgStream = sse([
    {
      type: 'message_start',
      message: {
        id: 'msg-zero',
        model: 'claude-actual',
        content: [],
        stop_reason: null,
        usage: { input_tokens: 42, output_tokens: 0, cache_read_input_tokens: 10 },
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'call-0', name: 'ping', input: {} },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '' },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use' },
      usage: { input_tokens: null, output_tokens: 5 },
    },
    { type: 'message_stop' },
  ]);
  const decoded = decodeResponse(zeroArgStream, true);
  assert.equal(decoded.complete, true);
  assert.equal(decoded.parseError, false);
  assert.deepEqual(decoded.messages, [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call-0', name: 'ping', input: {} }] },
  ]);
  assert.equal(object(decoded.usage).prompt_tokens, 52);
  assert.equal(object(decoded.usage).completion_tokens, 5);

  const emptySystem = requestContext({
    model: 'claude-route',
    system: '',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(emptySystem.messages, [{ role: 'user', content: 'hi' }]);
});
