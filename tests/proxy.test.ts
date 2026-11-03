import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { decodeResponse } from '../src/protocol.ts';
import { createLoomServer } from '../src/server.ts';

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if ('shutdown' in server && typeof server.shutdown === 'function') await server.shutdown();
}
type RecordDetail = {
  error: string | null;
  response: { complete: boolean; raw: string; messages: Array<{ content?: string }> };
};
// 记录在响应结束后才落盘，这里轮询列表直到它出现，再取详情。
async function latestRecord(base: string): Promise<RecordDetail> {
  for (let i = 0; i < 100; i++) {
    const list = (await (await fetch(`${base}/api/requests`)).json()) as Array<{ id: string }>;
    if (list[0])
      return (await (await fetch(`${base}/api/requests/${list[0].id}`)).json()) as RecordDetail;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('no record was saved');
}

test('streams upstream bytes and persists request plus latest response without credentials', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-test-'));
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const upstream = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers['x-loom-session'], undefined);
    assert.equal(req.headers['x-loom-session-name'], undefined);
    assert.equal(req.headers.authorization, 'Bearer test-only-secret');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      'data: {"model":"deepseek-flash","choices":[{"delta":{"role":"assistant","content":"你好"}}]}\n\n',
    );
    await gate;
    res.end(
      'data: {"choices":[{"delta":{"content":"世界"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  try {
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /上下文/);
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    const body = { model: 'test', messages: [{ role: 'user', content: '你好' }], stream: true };
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(`${upstreamUrl}/v1`)}/chat/completions`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer test-only-secret',
          'x-loom-session': 'session-one',
          'x-loom-session-name': encodeURIComponent('  我的 会话  '),
        },
        body: JSON.stringify(body),
      },
    );
    const reader = response.body?.getReader();
    assert(reader);
    const first = await reader.read();
    assert.match(new TextDecoder().decode(first.value), /你好/);
    const inProgress = await (await fetch(`${base}/api/requests`)).json();
    assert.equal(inProgress[0]?.state, 'in_progress');
    assert.deepEqual((await (await fetch(`${base}/api/status`)).json()).storage, {
      pending: 0,
      pendingBytes: 0,
      error: null,
      missing: 0,
    });
    release?.();
    while (!(await reader.read()).done) {
      /* drain */
    }
    let records: Array<{ id: string; sessionName?: string | null; firstUser?: string | null }> = [];
    for (let i = 0; i < 50; i++) {
      records = await (await fetch(`${base}/api/requests`)).json();
      if (records.length) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(records.length, 1);
    assert.equal(records[0]?.sessionName, '我的 会话');
    assert.equal(records[0]?.firstUser, '你好');
    const record = await (await fetch(`${base}/api/requests/${records[0]?.id}`)).json();
    assert.equal(record.sessionName, '我的 会话');
    assert.deepEqual(record.request, body);
    assert.equal(record.sessionId, 'session-one');
    assert.equal(record.response.messages[0].content, '你好世界');
    assert.equal(record.response.complete, true);
    assert.equal(record.status, 200);
    // The response model is the real backend; the detail endpoint estimates per-block tokens for it.
    assert.equal(record.response.model, 'deepseek-flash');
    assert.equal(record.tokens.backend, 'deepseek-flash');
    assert.deepEqual(record.tokens.scale, { hidden: 30, messages: 1.038, tools: 1.18 });
    assert.equal(record.tokens.units['messages[0].content'], 1);
    assert.equal(record.tokens.estimated, 1);
    for (const name of await readdir(dir)) {
      assert.doesNotMatch(await readFile(join(dir, name), 'utf8'), /test-only-secret/);
    }
    const restarted = createLoomServer({ dataDir: dir });
    const restartedBase = await listen(restarted);
    try {
      assert.equal((await (await fetch(`${restartedBase}/api/requests`)).json()).length, 1);
      assert.equal(
        (await fetch(`${restartedBase}/api/requests/${record.id}`, { method: 'DELETE' })).status,
        204,
      );
      assert.deepEqual(await (await fetch(`${restartedBase}/api/requests`)).json(), []);
    } finally {
      await close(restarted);
    }
  } finally {
    release?.();
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

for (const queueOptions of [{ maxItems: 0 }, { maxBytes: 0 }]) {
  test(`configured queue limit ${JSON.stringify(queueOptions)} rejects storage while still forwarding the response`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-queue-limit-'));
    const upstream = createServer((_req, res) => res.end('{"choices":[]}'));
    const upstreamUrl = await listen(upstream);
    const loom = createLoomServer({ dataDir: dir, queueOptions });
    const base = await listen(loom);
    try {
      const response = await fetch(
        `${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`,
        {
          method: 'POST',
          body: JSON.stringify({ model: 'test', messages: [] }),
        },
      );
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { choices: [] });
      const status = await (await fetch(`${base}/api/status`)).json();
      assert.equal(status.storage.missing, 1);
      assert.match(status.warnings.join(' '), /记录失败/);
      assert.deepEqual(await (await fetch(`${base}/api/requests`)).json(), []);
    } finally {
      await close(loom);
      await close(upstream);
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('write failure does not interrupt successful upstream response and is visible', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-failure-'));
  const blocked = join(dir, 'file');
  await writeFile(blocked, 'not a directory');
  const upstream = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: blocked });
  const base = await listen(loom);
  try {
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`,
      {
        method: 'POST',
        body: JSON.stringify({ messages: [], model: 'test' }),
      },
    );
    assert.equal(response.status, 200);
    assert.equal((await response.json()).choices[0].message.content, 'ok');
    let status: { warnings: string[] } = { warnings: [] };
    for (let i = 0; i < 50; i++) {
      status = await (await fetch(`${base}/api/status`)).json();
      if (status.warnings.length) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.match(status.warnings.join(' '), /记录失败/);
    const storageStatus = (await (await fetch(`${base}/api/status`)).json()).storage;
    assert.equal(storageStatus.missing, 1);
    assert.ok(storageStatus.error);
    assert.equal(
      (await fetch(`${base}/api/requests`, { headers: { origin: 'https://evil.example' } })).status,
      403,
    );
    assert.equal((await fetch(`${base}/api/requests/no-such-id`)).status, 400);
  } finally {
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('preserves upstream errors and marks interrupted responses as incomplete', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-interrupted-'));
  let fail = true;
  const upstream = createServer((_req, res) => {
    if (fail) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '5' });
      res.end('{"error":{"message":"rate limited"}}');
    } else {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
      setTimeout(() => res.destroy(), 30);
    }
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  const send = () =>
    fetch(`${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ messages: [], model: 'test', stream: true }),
    });
  try {
    const error = await send();
    assert.equal(error.status, 429);
    assert.equal(error.headers.get('retry-after'), '5');
    assert.match(await error.text(), /rate limited/);
    fail = false;
    const partial = await send();
    await assert.rejects(partial.text());
    let list: Array<{ id: string; complete: boolean }> = [];
    for (let i = 0; i < 50; i++) {
      list = await (await fetch(`${base}/api/requests`)).json();
      if (list.length === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(list.length, 2);
    assert(list.every((record) => record.complete === false));
    const details = await Promise.all(
      list.map(async (record) => (await fetch(`${base}/api/requests/${record.id}`)).json()),
    );
    assert(
      details.some(
        (record) =>
          record.error === 'Upstream response interrupted' &&
          record.response.raw.includes('partial'),
      ),
    );
  } finally {
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('persists HTTP 200 stream errors as incomplete while preserving upstream bytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-stream-error-'));
  const raw =
    'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n' +
    'data: {"error":{"message":"generation failed"}}\n\n' +
    'data: [DONE]\n\n';
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(raw);
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  try {
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`,
      { method: 'POST', body: JSON.stringify({ messages: [], stream: true }) },
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), raw);
    let list: Array<{ id: string; complete: boolean; error: string }> = [];
    for (let i = 0; i < 50; i++) {
      list = await (await fetch(`${base}/api/requests`)).json();
      if (list.length) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(list.length, 1);
    assert.equal(list[0]?.complete, false);
    assert.match(list[0]?.error ?? '', /generation failed/);
    const record = await (await fetch(`${base}/api/requests/${list[0]?.id}`)).json();
    assert.equal(record.response.raw, raw);
    assert.equal(record.response.messages[0].content, 'partial');
    assert.equal(record.response.parseError, false);
    assert.match(record.error, /generation failed/);
  } finally {
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('error finish reasons keep streaming and non-streaming partial messages incomplete', () => {
  for (const streaming of [true, false]) {
    const chunk = {
      choices: [
        {
          index: 0,
          [streaming ? 'delta' : 'message']: { role: 'assistant', content: 'partial' },
          finish_reason: 'error',
        },
      ],
    };
    const raw = streaming
      ? `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`
      : JSON.stringify(chunk);
    const decoded = decodeResponse(raw, streaming);
    assert.equal(decoded.complete, false);
    assert.equal(decoded.parseError, false);
    assert.equal(decoded.messages[0]?.content, 'partial');
    assert.match(decoded.upstreamError ?? '', /finish_reason.*error/);
  }
});

test('top-level errors remain distinct from malformed JSON for both response formats', () => {
  for (const streaming of [true, false]) {
    for (const error of [{ message: 'generation failed' }, 'generation failed', { code: 500 }]) {
      const chunk = {
        error,
        choices: [{ message: { role: 'assistant', content: 'partial' } }],
      };
      const raw = streaming
        ? `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`
        : JSON.stringify(chunk);
      const decoded = decodeResponse(raw, streaming);
      assert.equal(decoded.complete, false);
      assert.equal(decoded.parseError, false);
      assert.match(decoded.upstreamError ?? '', /generation failed|500/);
    }
    const success = {
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      error: null,
    };
    const raw = streaming
      ? `data: ${JSON.stringify(success)}\n\ndata: [DONE]\n\n`
      : JSON.stringify(success);
    assert.equal(decodeResponse(raw, streaming).complete, true);
    assert.equal(decodeResponse(raw, streaming).upstreamError, null);
    const malformed = decodeResponse(
      streaming ? 'data: {broken\n\ndata: [DONE]\n\n' : '{broken',
      streaming,
    );
    assert.equal(malformed.complete, false);
    assert.equal(malformed.parseError, true);
    assert.equal(malformed.upstreamError, null);
  }
});

test('streamed reasoning keeps generation order and skips empty placeholders', () => {
  const chunks = [
    { choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] },
    { choices: [{ index: 0, delta: { reasoning_content: 'think-' } }] },
    { choices: [{ index: 0, delta: { reasoning_content: 'first' } }] },
    { choices: [{ index: 0, delta: { content: 'answer' } }] },
    {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read', arguments: '{}' } }],
          },
        },
      ],
    },
  ];
  const raw = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('');
  const message = decodeResponse(raw, true).messages[0] ?? {};
  // The empty `content` opener is an upstream placeholder, and reasoning arrives before the answer.
  assert.deepEqual(Object.keys(message), ['role', 'reasoning_content', 'content', 'tool_calls']);
  assert.equal(message.reasoning_content, 'think-first');
  assert.equal(message.content, 'answer');

  const reasoningOnly = decodeResponse(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: 'only thinking' } }] })}\n\n`,
    true,
  ).messages[0];
  assert.deepEqual(Object.keys(reasoningOnly ?? {}), ['role', 'reasoning_content']);
});

test('reconstructs split tool calls and marks a stream without DONE as incomplete', () => {
  const raw = [
    {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read', arguments: '{"pa' } }],
          },
        },
      ],
    },
    {
      choices: [
        { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a"}' } }] } },
      ],
    },
  ]
    .map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`)
    .join('');
  const decoded = decodeResponse(raw, true);
  assert.equal(decoded.complete, false);
  assert.deepEqual(decoded.messages[0]?.tool_calls, [
    { id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } },
  ]);
  assert.equal(decodeResponse(`${raw}data: [DONE]\n\n`, true).complete, true);
});

// pi 收到 [DONE] 就挂断，而本地网关在 [DONE] 之后还开着连接；这种「客户端先关」不是中断。
test('a client hanging up after the terminal chunk still records a complete response', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-test-'));
  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"你好"}}]}\n\n');
    res.write(
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
    // 故意不 end：模拟上游在 [DONE] 之后继续保持连接。
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  try {
    const controller = new AbortController();
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(`${upstreamUrl}/v1`)}/chat/completions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'test',
          messages: [{ role: 'user', content: '你好' }],
          stream: true,
        }),
        signal: controller.signal,
      },
    );
    const reader = response.body?.getReader();
    assert(reader);
    let text = '';
    while (!text.includes('[DONE]')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    controller.abort();
    const record = await latestRecord(base);
    assert.equal(record.error, null);
    assert.equal(record.response.complete, true);
    assert.equal(record.response.messages[0]?.content, '你好');
  } finally {
    await close(upstream);
    await close(loom);
    await rm(dir, { recursive: true, force: true });
  }
});

test('a client hanging up mid-stream still records an interrupted response', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-test-'));
  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"index":0,"delta":{"content":"前半"}}]}\n\n');
    // 不再发送 finish_reason 与 [DONE]：请求确实被打断。
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  try {
    const controller = new AbortController();
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(`${upstreamUrl}/v1`)}/chat/completions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'test',
          messages: [{ role: 'user', content: '你好' }],
          stream: true,
        }),
        signal: controller.signal,
      },
    );
    const reader = response.body?.getReader();
    assert(reader);
    await reader.read();
    controller.abort();
    const record = await latestRecord(base);
    assert.equal(record.error, 'Client disconnected');
    assert.equal(record.response.complete, false);
    assert.match(record.response.raw, /前半/);
  } finally {
    await close(upstream);
    await close(loom);
    await rm(dir, { recursive: true, force: true });
  }
});

test('a stalled request write does not block upstream and is reported', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-stalled-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  await storage.waitUntilReady();
  const originalCreate = storage.create.bind(storage);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  storage.create = async (input) => {
    await gate;
    await originalCreate(input);
  };
  const upstream = createServer((_req, res) => res.end('{"choices":[]}'));
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir, storage, writeWaitMs: 20 });
  const base = await listen(loom);
  try {
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`,
      {
        method: 'POST',
        body: JSON.stringify({ messages: [] }),
        signal: AbortSignal.timeout(1000),
      },
    );
    assert.equal(response.status, 200);
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.storage.missing, 1);
    assert.match(status.warnings.join(' '), /记录/);
  } finally {
    release();
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('failed response persistence is shown as missing rather than in progress', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-response-failure-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  await storage.waitUntilReady();
  storage.complete = async () => {
    throw new Error('disk full');
  };
  const upstream = createServer((_req, res) => res.end('{"choices":[]}'));
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir, storage });
  const base = await listen(loom);
  try {
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`,
      {
        method: 'POST',
        body: JSON.stringify({ messages: [] }),
      },
    );
    assert.equal(response.status, 200);
    await response.text();
    let status: { storage: { missing: number } } = { storage: { missing: 0 } };
    for (let i = 0; i < 100; i++) {
      status = await (await fetch(`${base}/api/status`)).json();
      if (status.storage.missing) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(status.storage.missing, 1);
    const list = await (await fetch(`${base}/api/requests`)).json();
    assert.equal(list[0].state, 'interrupted');
    assert.match(list[0].error, /记录|落盘/);
    const detail = await (await fetch(`${base}/api/requests/${list[0].id}`)).json();
    assert.equal(detail.state, 'interrupted');
    assert.match(detail.error, /记录|落盘/);
  } finally {
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});
