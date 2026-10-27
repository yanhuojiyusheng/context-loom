import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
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
    assert.equal(req.headers.authorization, 'Bearer test-only-secret');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"role":"assistant","content":"你好"}}]}\n\n');
    await gate;
    res.end(
      'data: {"choices":[{"delta":{"content":"世界"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir });
  const base = await listen(loom);
  try {
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /连续对话/);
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
        },
        body: JSON.stringify(body),
      },
    );
    const reader = response.body?.getReader();
    assert(reader);
    const first = await reader.read();
    assert.match(new TextDecoder().decode(first.value), /你好/);
    release?.();
    while (!(await reader.read()).done) {
      /* drain */
    }
    let records: Array<{ id: string }> = [];
    for (let i = 0; i < 50; i++) {
      records = await (await fetch(`${base}/api/requests`)).json();
      if (records.length) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(records.length, 1);
    const record = await (await fetch(`${base}/api/requests/${records[0]?.id}`)).json();
    assert.deepEqual(record.request, body);
    assert.equal(record.sessionId, 'session-one');
    assert.equal(record.response.messages[0].content, '你好世界');
    assert.equal(record.response.complete, true);
    assert.equal(record.status, 200);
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
