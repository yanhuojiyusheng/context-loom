import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { localTransport } from '../src/local-fetch.ts';
import * as protocol from '../src/protocol.ts';
import { createLoomServer } from '../src/server.ts';
import { piProviderFixture } from './pi-provider-fixture.ts';

const input = {
  model: 'route',
  stream: true,
  instructions: 'Be precise',
  input: [
    {
      role: 'user',
      content: [
        { type: 'input_text', text: 'Compare two functions' },
        { type: 'input_image', image_url: 'data:image/png;base64,AA==' },
      ],
    },
    { type: 'function_call', call_id: 'call-1', name: 'read', arguments: '{"path":"a"}' },
    { type: 'function_call_output', call_id: 'call-1', output: '{"real":"tool JSON"}' },
  ],
  tools: [{ type: 'function', name: 'read', description: 'Read', parameters: { type: 'object' } }],
};
const result = {
  object: 'response',
  id: 'resp-final',
  model: 'actual',
  status: 'completed',
  output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Compared ✓' }] },
    { type: 'function_call', call_id: 'call-2', name: 'read', arguments: '{}' },
  ],
  usage: {
    input_tokens: 100,
    output_tokens: 12,
    total_tokens: 112,
    input_tokens_details: { cached_tokens: 80 },
  },
};
const events = [
  {
    type: 'response.created',
    response: { id: 'resp-final', model: 'actual', status: 'in_progress' },
  },
  {
    type: 'response.output_item.added',
    output_index: 0,
    item: { type: 'message', role: 'assistant', content: [] },
  },
  { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Compared ✓' },
  { type: 'response.completed', response: result },
];
const wire = events.map((x) => `event: ${x.type}\ndata: ${JSON.stringify(x)}\n\n`).join('');

test('Responses SSE decodes CRLF, lone CR and mixed line endings like LF', () => {
  const expected = protocol.decodeResponse(wire, true);
  assert.equal(expected.complete, true);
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
    const decoded = protocol.decodeResponse(raw, true);
    assert.deepEqual(decoded, expected, `${JSON.stringify(line)} decodes like LF`);
  }
});

test('Responses JSON and SSE produce the same complete reply, real usage, model and response ID', () => {
  for (const [body, streaming] of [
    [JSON.stringify(result), false],
    [wire, true],
  ] as const) {
    const decoded = protocol.decodeResponse(body, streaming);
    assert.equal(decoded.complete, true);
    assert.equal(decoded.responseId, 'resp-final');
    assert.equal(decoded.model, 'actual');
    assert.equal(decoded.messages[0]?.content, 'Compared ✓');
    assert.deepEqual(decoded.messages[1]?.tool_calls, [
      { id: 'call-2', type: 'function', function: { name: 'read', arguments: '{}' } },
    ]);
    assert.equal(protocol.object(decoded.usage).prompt_tokens, 100);
    assert.equal(
      protocol.object(protocol.object(decoded.usage).prompt_tokens_details).cached_tokens,
      80,
    );
  }
  const partial = protocol.decodeResponse(wire.split('event: response.completed')[0]!, true);
  assert.equal(partial.complete, false);
  assert.equal(partial.messages[0]?.content, 'Compared ✓');
  const failed = protocol.decodeResponse(
    `data: ${JSON.stringify({ type: 'response.failed', response: { ...result, status: 'failed', error: { message: 'Rate limited' } } })}\n\n`,
    true,
  );
  assert.equal(failed.complete, false);
  assert.match(failed.upstreamError ?? '', /Rate limited/);
});

test('Responses view conversion preserves native input, real tool JSON and encrypted reasoning', () => {
  const native = {
    ...input,
    input: [
      ...input.input,
      {
        type: 'reasoning',
        id: 'internal-envelope',
        encrypted_content: 'opaque-context',
        summary: [{ type: 'summary_text', text: 'Check both' }],
      },
    ],
  };
  const before = JSON.stringify(native);
  const view = protocol.requestContext(native);
  assert.equal(JSON.stringify(native), before);
  assert.equal(protocol.object((view.tools as unknown[])[0]).type, 'function');
  assert.equal(
    protocol.object(protocol.object((view.tools as unknown[])[0]).function).name,
    'read',
  );
  const reasoning = protocol.object((view.messages as unknown[]).at(-1));
  assert.equal(reasoning.reasoning, 'Check both');
  assert.equal(
    protocol.object((reasoning.reasoning_details as unknown[])[0]).data,
    'opaque-context',
  );
  assert.equal(reasoning.id, undefined);
  const full = protocol.requestContext({
    input: [
      {
        type: 'reasoning',
        summary: [],
        content: [{ type: 'reasoning_text', text: 'Full thought' }],
      },
    ],
  });
  assert.equal(protocol.object((full.messages as unknown[])[0]).reasoning, 'Full thought');
});

test('Responses partial tool arguments and reasoning remain available without a terminal event', () => {
  const items = [
    { type: 'response.created', response: { id: 'partial', model: 'actual' } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'reasoning', summary: [] },
    },
    {
      type: 'response.reasoning_summary_text.delta',
      output_index: 0,
      summary_index: 0,
      delta: 'Thinking ✓',
    },
    {
      type: 'response.output_item.added',
      output_index: 1,
      item: { type: 'function_call', call_id: 'call-partial', name: 'read', arguments: '' },
    },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"path":' },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '"a"}' },
  ];
  const decoded = protocol.decodeResponse(
    items.map((item) => `data: ${JSON.stringify(item)}\n\n`).join(''),
    true,
  );
  assert.equal(decoded.complete, false);
  assert.equal(decoded.messages[0]?.reasoning, 'Thinking ✓');
  assert.equal(
    protocol.object(
      protocol.object(((decoded.messages[1]?.tool_calls ?? []) as unknown[])[0]).function,
    ).arguments,
    '{"path":"a"}',
  );
  const incomplete = protocol.decodeResponse(
    JSON.stringify({
      ...result,
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
    }),
    false,
  );
  assert.equal(incomplete.complete, false);
  assert.match(incomplete.upstreamError ?? '', /max_output_tokens/);
});

test('Responses error frames are recorded before and after streaming starts', () => {
  const first = protocol.decodeResponse(
    `data: ${JSON.stringify({ type: 'error', code: 'server_error', message: 'failed', sequence_number: 0 })}\n\n`,
    true,
  );
  assert.equal(first.complete, false);
  assert.equal(first.parseError, false);
  assert.equal(first.upstreamError, 'failed');

  const mid = [
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'partial' },
    { error: { message: 'failed mid-stream' } },
    { type: 'response.completed', response: { id: 'resp-mid', status: 'completed', output: [] } },
  ]
    .map((item) => `data: ${JSON.stringify(item)}\n\n`)
    .join('');
  const decoded = protocol.decodeResponse(mid, true);
  assert.equal(decoded.complete, false);
  assert.equal(decoded.parseError, false);
  assert.match(decoded.upstreamError ?? '', /failed mid-stream/);
  assert.equal(decoded.messages[0]?.content, 'partial');
});

test('opening a session catches new native requests before the six-hour scan', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-active-session-'));
  const path = join(dir, 'session.jsonl');
  const entries: unknown[] = [
    { type: 'session', version: 3, id: 'active' },
    {
      type: 'message',
      id: 'u',
      parentId: null,
      message: { role: 'user', content: 'Track current conversation' },
    },
    {
      type: 'message',
      id: 'a',
      parentId: 'u',
      timestamp: '2026-11-15T09:51:00Z',
      message: {
        role: 'assistant',
        api: 'openai-responses',
        model: 'actual',
        responseId: 'first',
        content: [{ type: 'text', text: 'old' }],
        stopReason: 'stop',
      },
    },
  ];
  const save = () => writeFile(path, `${entries.map((x) => JSON.stringify(x)).join('\n')}\n`);
  await save();
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [dir] });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    server.startSync();
    for (
      let n = 0;
      n < 300 &&
      ((await storage.getPiSyncState())?.phase !== 'idle' ||
        (await storage.list(['active'])).length === 0);
      n++
    )
      await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      (await storage.list(['active'])).length,
      1,
      JSON.stringify({
        state: await storage.getPiSyncState(),
        sources: await storage.listPiSourceRefs(),
      }),
    );
    entries.push(
      {
        type: 'message',
        id: 'u2',
        parentId: 'a',
        message: { role: 'user', content: 'We are still talking' },
      },
      {
        type: 'message',
        id: 'a2',
        parentId: 'u2',
        timestamp: '2026-11-15T12:01:00Z',
        message: {
          role: 'assistant',
          api: 'openai-responses',
          model: 'actual',
          responseId: 'second',
          content: [{ type: 'text', text: 'new' }],
          stopReason: 'stop',
        },
      },
    );
    await save();
    assert.equal((await storage.list(['active'])).length, 1);
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const opened = await fetch(
      `http://127.0.0.1:${address.port}/api/requests?session=active&view=page&limit=100`,
    );
    assert.equal(opened.status, 200);
    for (let n = 0; n < 300 && (await storage.list(['active'])).length < 2; n++)
      await new Promise((r) => setTimeout(r, 10));
    const rows = await storage.list(['active']);
    assert.equal(
      rows.length,
      2,
      JSON.stringify({
        state: await storage.getPiSyncState(),
        sources: await storage.listPiSourceRefs(),
      }),
    );
    assert.equal(rows[0]?.createdAt, '2026-11-15T12:01:00.000Z');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('pi routes Responses chat calls while leaving other APIs untouched', async (t) => {
  t.mock.method(localTransport, 'fetch', async () => new Response('{}'));
  const model = {
    id: 'fixture',
    api: 'openai-responses',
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

test('Responses proxy preserves wire bytes, stores usage, renders context, and keeps captured evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-responses-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  let body = '';
  let calls = 0;
  let seenPath = '';
  const upstream = createServer(async (req, res) => {
    calls++;
    seenPath = req.url ?? '';
    for await (const part of req) body += part.toString();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(wire);
  });
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  try {
    await storage.waitUntilReady();
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const up = upstream.address();
    const address = server.address();
    assert.ok(up && address && typeof up !== 'string' && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const payload = JSON.stringify(input);
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(`http://127.0.0.1:${up.port}/v1`)}/responses`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-loom-session': 'responses-session' },
        body: payload,
      },
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), wire);
    assert.equal(body, payload);
    assert.equal(seenPath, '/v1/responses');
    assert.equal(calls, 1);
    let records = await storage.list(['responses-session']);
    for (let n = 0; n < 100 && records[0]?.status !== 'complete'; n++) {
      await new Promise((r) => setTimeout(r, 10));
      records = await storage.list(['responses-session']);
    }
    const row = records[0];
    assert.ok(row);
    assert.equal(row.status, 'complete');
    const saved = await storage.get(row.id);
    assert.deepEqual(saved?.request, input);
    assert.equal(protocol.object(saved?.response).raw, wire);
    const detail = (await (await fetch(`${base}/api/requests/${row.id}`)).json()) as {
      requestBodyBytes: number;
      request: { messages: Array<Record<string, unknown>> };
      response: { model: string };
    };
    assert.equal(detail.requestBodyBytes, Buffer.byteLength(payload, 'utf8'));
    assert.equal(detail.request.messages[0]?.content, 'Be precise');
    assert.equal(
      protocol.object(((detail.request.messages[1]?.content ?? []) as unknown[])[0]).text,
      'Compare two functions',
    );
    assert.equal(detail.request.messages[3]?.content, '{"real":"tool JSON"}');
    assert.equal(detail.response.model, 'actual');
    const native = await (await fetch(`${base}/api/requests/${row.id}?native=1`)).json();
    assert.deepEqual(native, { request: input, forwardedRequest: input });
    await storage.refreshHomeCache(10);
    const page = await storage.sessionRecordPage('responses-session', 100);
    assert.equal(page.firstUser, 'Compare two functions');
    const offlineId = randomUUID();
    const replay = await fetch(`${base}/api/pi/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: offlineId,
        sessionId: 'responses-offline',
        createdAt: '2026-11-15T12:00:00Z',
        request: input,
        assistant: {
          role: 'assistant',
          model: 'actual',
          stopReason: 'stop',
          content: [{ type: 'text', text: 'Restored' }],
        },
      }),
    });
    assert.deepEqual(await replay.json(), { persisted: true });
    assert.deepEqual((await storage.get(offlineId))?.request, input);
    assert.equal(calls, 1, 'offline replay must not issue another model request');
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

test('Responses preserves streamed output on empty terminal output and separates reasoning streams', () => {
  const raw = [
    {
      type: 'response.created',
      response: { id: 'resp-sep', model: 'actual', status: 'in_progress' },
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'reasoning', summary: [], content: [] },
    },
    {
      type: 'response.reasoning_summary_text.delta',
      output_index: 0,
      summary_index: 0,
      delta: 'Summary part',
    },
    {
      type: 'response.reasoning_text.delta',
      output_index: 0,
      content_index: 0,
      delta: 'Detailed chain',
    },
    {
      type: 'response.output_item.added',
      output_index: 1,
      item: { type: 'message', role: 'assistant', content: [] },
    },
    {
      type: 'response.output_text.delta',
      output_index: 1,
      content_index: 0,
      delta: 'Partial answer',
    },
    {
      type: 'response.failed',
      response: {
        id: 'resp-sep',
        status: 'failed',
        output: [],
        error: { message: 'aborted mid-stream' },
      },
    },
  ]
    .map((x) => `data: ${JSON.stringify(x)}\n\n`)
    .join('');
  const decoded = protocol.decodeResponse(raw, true);
  assert.equal(decoded.complete, false);
  assert.equal(decoded.upstreamError, 'aborted mid-stream');
  assert.equal(decoded.messages[0]?.reasoning, 'Summary part\nDetailed chain');
  assert.equal(decoded.messages[1]?.content, 'Partial answer');

  const bomStream = `\uFEFFdata: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\ndata: [DONE]\n\n`;
  const bomDecoded = protocol.decodeResponse(bomStream, true);
  assert.equal(bomDecoded.complete, true);
  assert.equal(bomDecoded.messages[0]?.content, 'ok');

  const parallelNoIndex = [
    {
      choices: [
        { delta: { tool_calls: [{ id: 'c1', function: { name: 'a', arguments: '{}' } }] } },
      ],
    },
    {
      choices: [
        { delta: { tool_calls: [{ id: 'c2', function: { name: 'b', arguments: '{}' } }] } },
      ],
    },
  ]
    .map((x) => `data: ${JSON.stringify(x)}\n\n`)
    .join('')
    .concat('data: [DONE]\n\n');
  const parallelDecoded = protocol.decodeResponse(parallelNoIndex, true);
  assert.equal((parallelDecoded.messages[0]?.tool_calls as unknown[] | undefined)?.length, 2);

  const nonStreamDataUri = JSON.stringify({
    choices: [
      {
        index: 0,
        message: { role: 'assistant', reasoning: 'think', content: 'data:image/png;base64,AA==' },
      },
    ],
  });
  const restored = protocol.restoreReasoning(
    [{ role: 'assistant', content: 'data:image/png;base64,AA==' }],
    nonStreamDataUri,
  );
  assert.equal(restored?.[0]?.reasoning, 'think');
});
