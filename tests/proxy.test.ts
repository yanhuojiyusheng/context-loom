import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { AsyncStorage } from '../src/async-storage.ts';
import { decodeResponse, restoreReasoning } from '../src/protocol.ts';
import { createLoomServer } from '../src/server.ts';
import { createProxyHandler, type ProxyHandlerDeps } from '../src/server-proxy.ts';
import { defaultWriteQueueLimits } from '../src/write-queue.ts';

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
  state: string;
  error: string | null;
  sessionName?: string | null;
  firstUser?: string | null;
  sessionId?: string;
  piRequest?: string | null;
  status?: number;
  request?: unknown;
  tokens: {
    backend: string | null;
    scale: unknown;
    units: Record<string, number>;
    estimated: number;
  };
  response: {
    complete: boolean;
    raw: string;
    model?: string | null;
    parseError?: boolean;
    usage?: unknown;
    messages: Array<{ content?: string }>;
  };
};
// 响应流结束后还要解码并落盘，这里等到目标条数都进入终态（不是 in_progress）。
async function waitForRecords(
  base: string,
  count: number,
): Promise<Array<RecordDetail & { id: string }>> {
  for (let i = 0; i < 200; i++) {
    const list = (await (await fetch(`${base}/api/requests`)).json()) as Array<{
      id: string;
      state: string;
    }>;
    if (list.length >= count && list.every((record) => record.state !== 'in_progress'))
      return Promise.all(
        list.slice(0, count).map(async (record) => {
          const detail = (await (
            await fetch(`${base}/api/requests/${record.id}`)
          ).json()) as RecordDetail;
          return { ...detail, id: record.id };
        }),
      );
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`expected ${count} finished records`);
}
// 响应流结束后还要解码并落盘，这里轮询到记录进入终态（不是 in_progress）再返回。
async function latestRecord(base: string, expectedState?: string): Promise<RecordDetail> {
  for (let i = 0; i < 200; i++) {
    const list = (await (await fetch(`${base}/api/requests`)).json()) as Array<{ id: string }>;
    if (list[0]) {
      const detail = (await (
        await fetch(`${base}/api/requests/${list[0].id}`)
      ).json()) as RecordDetail;
      if (expectedState ? detail.state === expectedState : detail.state !== 'in_progress')
        return detail;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('no record was saved');
}

test('proxy accepts the 32 MiB boundary for parsing and rejects larger requests with 413', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-request-limit-'));
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  const endpoint = `${base}/proxy/${encodeURIComponent('http://127.0.0.1:1/v1')}/chat/completions`;
  try {
    const bytes = Buffer.alloc(32 * 1024 * 1024 + 1, 0x20);
    const atLimit = await fetch(endpoint, { method: 'POST', body: bytes.subarray(0, -1) });
    assert.equal(atLimit.status, 400);
    await atLimit.arrayBuffer();
    const overLimit = await fetch(endpoint, { method: 'POST', body: bytes });
    assert.equal(overLimit.status, 413);
    await overLimit.arrayBuffer();
    assert.deepEqual(await (await fetch(`${base}/api/requests`)).json(), []);
  } finally {
    await close(loom);
    await rm(dir, { recursive: true, force: true });
  }
});

test('a 413 response does not consume the pending original request for a valid retry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-payload-413-'));
  const upstream = createServer((req, res) => {
    req.resume();
    res.end('{"choices":[]}');
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  const proxy = `${base}/proxy/${encodeURIComponent(`${upstreamUrl}/v1`)}/chat/completions`;
  const sessionId = 'payload-retry';
  const payload = { model: 'test', messages: [{ role: 'user', content: '超限后重试' }] };
  try {
    const saved = await fetch(`${base}/api/pi/payload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, payload }),
    });
    assert.equal(saved.status, 200);
    const { key } = (await saved.json()) as { key: string };
    const headers = { 'content-type': 'application/json', 'x-loom-session': sessionId };
    const oversized = await fetch(proxy, {
      method: 'POST',
      headers,
      body: Buffer.alloc(32 * 1024 * 1024 + 1, 0x20),
    });
    assert.equal(oversized.status, 413);
    await oversized.arrayBuffer();
    assert.deepEqual(await (await fetch(`${base}/api/requests`)).json(), []);
    const retry = await fetch(proxy, { method: 'POST', headers, body: JSON.stringify(payload) });
    assert.equal(retry.status, 200);
    await retry.arrayBuffer();
    const [record] = await waitForRecords(base, 1);
    assert.equal(record?.piRequest, key);
  } finally {
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('interleaved Pi calls attach only the copy saved under their own request ID', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-payload-identity-'));
  const upstream = createServer((req, res) => {
    req.resume();
    res.end('{"choices":[]}');
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  const proxy = `${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`;
  const sessionId = 'same-session';
  const payload = { model: 'test', messages: [{ role: 'user', content: 'same question' }] };
  const ids = [
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333',
  ];
  try {
    const keys = new Map<string, string>();
    for (const [index, piRequestId] of [...ids.slice(0, 2), undefined].entries()) {
      const saved = await fetch(`${base}/api/pi/payload`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, piRequestId, payload: { ...payload, original: index } }),
      });
      assert.equal(saved.status, 200);
      const { key } = (await saved.json()) as { key: string };
      if (piRequestId) keys.set(piRequestId, key);
    }
    const records = new Map<string, string>();
    for (const piRequestId of ids) {
      const sent = await fetch(proxy, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-loom-session': sessionId,
          'x-loom-request-id': piRequestId,
          'x-loom-payload-id': piRequestId,
        },
        body: JSON.stringify(payload),
      });
      assert.equal(sent.status, 200);
      const recordId = sent.headers.get('x-loom-record-id');
      assert(recordId);
      records.set(recordId, piRequestId);
      await sent.arrayBuffer();
    }
    for (const record of await waitForRecords(base, 3)) {
      const piRequestId = records.get(record.id);
      assert(piRequestId);
      assert.equal(record.piRequest, keys.get(piRequestId) ?? null);
    }
  } finally {
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('a raw payload copy that cannot be stored is reported without blocking the proxy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-payload-fail-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  await storage.waitUntilReady();
  // Storage writes go through the worker: fail only the raw-copy call so the record path stays real.
  const original = storage.putPiPayload.bind(storage);
  storage.putPiPayload = async () => {
    // EIO-shaped codes survive the diagnostic whitelist; arbitrary text does not.
    throw Object.assign(new Error('injected payload store failure'), { code: 'EIO' });
  };
  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'raw-copy',
        model: 'test',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      }),
    );
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir, storage });
  await loom.ready();
  const base = await listen(loom);
  const proxy = `${base}/proxy/${encodeURIComponent(`${upstreamUrl}/v1`)}/chat/completions`;
  const sessionId = 'payload-store-failure';
  const payload = { model: 'test', messages: [{ role: 'user', content: '保存副本失败' }] };
  try {
    const saved = await fetch(`${base}/api/pi/payload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, payload }),
    });
    assert.equal(saved.status, 500);
    const forwarded = await fetch(proxy, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loom-session': sessionId },
      body: JSON.stringify(payload),
    });
    assert.equal(forwarded.status, 200);
    await forwarded.arrayBuffer();
    const [record] = await waitForRecords(base, 1);
    // The copy failed, so the proxy record simply has no raw payload to attach.
    assert.equal(record?.piRequest ?? null, null);
    const text = await readFile(join(dir, 'recording.jsonl'), 'utf8').catch(() => '');
    const events = text
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(
      events.map((event) => [event.event, event.stage, event.reason]),
      [['write_failed', 'pi_payload', 'payload_store_failed']],
    );
    assert.deepEqual(events[0]?.error, { code: 'EIO' });
  } finally {
    storage.putPiPayload = original;
    await close(loom);
    await close(upstream);
    await storage.close?.();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a stalled proxy request body receives 408 and releases the connection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-test-'));
  const loom = createLoomServer({ dataDir: dir, requestBodyTimeoutMs: 30 });
  await loom.ready();
  const base = await listen(loom);
  try {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(
        `${base}/proxy/${encodeURIComponent('http://127.0.0.1:1/v1')}/chat/completions`,
        {
          method: 'POST',
          headers: { 'content-length': '100' },
        },
        (response) => {
          response.resume();
          response.on('end', () => resolve(response.statusCode));
        },
      );
      request.on('error', reject);
      request.write('{');
    });
    assert.equal(status, 408);
    assert.deepEqual(await (await fetch(`${base}/api/requests`)).json(), []);
  } finally {
    await close(loom);
    await rm(dir, { recursive: true, force: true });
  }
});

test('clients dropping a partial POST body do not cause storage warnings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-body-abort-'));
  let upstreamRequests = 0;
  const upstream = createServer((_req, res) => {
    upstreamRequests++;
    res.end('{"choices":[]}');
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  try {
    for (const path of [
      `/proxy/${encodeURIComponent(`${upstreamUrl}/v1`)}/chat/completions`,
      '/api/pi/payload',
    ]) {
      const request = httpRequest(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-length': '100' },
      });
      request.on('error', () => {});
      const closed = new Promise<void>((resolve) => {
        loom.once('request', (incoming) => {
          incoming.once('data', () => request.destroy());
          incoming.once('close', resolve);
        });
      });
      request.write('{');
      await closed;
    }
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.deepEqual(status.warnings, []);
    assert.equal(upstreamRequests, 0);
    assert.deepEqual(await (await fetch(`${base}/api/requests`)).json(), []);
  } finally {
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('proxy forwards the exact original request bytes, including whitespace and UTF-8', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-test-'));
  let received = Buffer.alloc(0);
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    received = Buffer.concat(chunks);
    res.end('{"choices":[]}');
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  try {
    const original = Buffer.from(' { "messages" : [{ "role":"user", "content":"你好" }] }\n');
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(`${upstreamUrl}/v1`)}/chat/completions`,
      { method: 'POST', body: original },
    );
    await response.text();
    assert.deepEqual(received, original);
  } finally {
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('malformed upstream response headers produce a 502 and an incomplete record', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-test-'));
  const upstream = createTcpServer((socket) => {
    socket.once('data', () =>
      socket.end('HTTP/1.1 200 OK\r\nBad Header: x\r\nContent-Length: 0\r\n\r\n'),
    );
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  try {
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(`http://127.0.0.1:${address.port}/v1`)}/chat/completions`,
      { method: 'POST', body: JSON.stringify({ messages: [] }) },
    );
    assert.equal(response.status, 502);
    const record = await latestRecord(base, 'error');
    assert.equal(record.response.complete, false);
    assert.match(record.error ?? '', /Upstream/);
  } finally {
    await close(loom);
    await new Promise<void>((resolve, reject) =>
      upstream.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(dir, { recursive: true, force: true });
  }
});

test('a short upstream content-length response is marked incomplete', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-short-response-'));
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-length': '100', 'content-type': 'application/json' });
    res.end('{"choices":[]}', () => res.socket?.destroy());
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  try {
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(`${upstreamUrl}/v1`)}/chat/completions`,
      {
        method: 'POST',
        body: JSON.stringify({ messages: [] }),
      },
    );
    await assert.rejects(response.text());
    const record = await latestRecord(base, 'error');
    assert.equal(record.response.complete, false);
    assert.match(record.error ?? '', /interrupted/i);
  } finally {
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('forwards a compressed upstream response but marks its undecoded capture incomplete', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-encoded-'));
  const compressed = gzipSync(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
    }),
  );
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': compressed.length });
    res.end(compressed);
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  try {
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(`${upstreamUrl}/v1`)}/chat/completions`,
      {
        method: 'POST',
        body: JSON.stringify({ messages: [] }),
      },
    );
    assert.match(await response.text(), /hello/);
    // The read can briefly see a missing completion while the batched write becomes visible.
    const record = await latestRecord(base, 'error');
    assert.equal(record.response.complete, false);
    assert.match(record.error ?? '', /encoding/i);
  } finally {
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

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
    const { maintenance, maintenanceError, ...queueStatus } = (
      await (await fetch(`${base}/api/status`)).json()
    ).storage;
    assert.equal(maintenance?.journalMode, 'wal');
    assert.equal(maintenance?.synchronous, 2);
    assert.ok(Number.isFinite(Date.parse(maintenance.sampledAt)));
    assert.equal(maintenanceError, null);
    assert.deepEqual(queueStatus, {
      pending: 0,
      pendingBytes: 0,
      accepted: 1,
      succeeded: 1,
      failed: 0,
      timedOut: 0,
      dependencyFailed: 0,
      rejectedFull: 0,
      retrying: 0,
      error: null,
      missing: 0,
    });
    release?.();
    while (!(await reader.read()).done) {
      /* drain */
    }
    const [record] = await waitForRecords(base, 1);
    assert(record);
    assert.equal(record.sessionName, '我的 会话');
    assert.equal(record.firstUser, '你好');
    assert.equal(record.sessionName, '我的 会话');
    assert.deepEqual(record.request, body);
    assert.equal(record.sessionId, 'session-one');
    assert.equal(record.response.messages[0]?.content, '你好世界');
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
  test(`configured queue limit ${JSON.stringify(queueOptions)} rejects storage while still forwarding the response`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-queue-limit-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const upstream = createServer((_req, res) => res.end('{"choices":[]}'));
    const upstreamUrl = await listen(upstream);
    const loom = createLoomServer({ dataDir: dir, queueOptions });
    const base = await listen(loom);
    let recordId: string | null;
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
      assert.match(status.warnings.join(' '), /Record failed/);
      assert.deepEqual(await (await fetch(`${base}/api/requests`)).json(), []);
      recordId = response.headers.get('x-loom-record-id');
      assert(recordId);
    } finally {
      await close(loom);
      await close(upstream);
    }
    const log = JSON.parse((await readFile(join(dir, 'recording.jsonl'), 'utf8')).trim());
    assert.equal(log.event, 'write_failed');
    assert.equal(log.source, 'recording');
    assert.equal(log.level, 'warn');
    assert.equal(log.version, 1);
    assert.equal(log.stage, 'request');
    // The rejection names the limit that fired and the counters seen at that moment.
    const limit = 'maxItems' in queueOptions ? 'items' : 'bytes';
    assert.equal(log.reason, limit === 'items' ? 'queue_max_items' : 'queue_max_bytes');
    assert.equal(log.limit, limit);
    assert.equal(log.limitItems, queueOptions.maxItems ?? defaultWriteQueueLimits.maxItems);
    assert.equal(log.limitBytes, queueOptions.maxBytes ?? defaultWriteQueueLimits.maxBytes);
    assert.equal(log.pendingItems, 0);
    assert.equal(log.pendingBytes, 0);
    assert(log.writeBytes > 0);
    assert.equal(log.recordId, recordId);
    assert.equal('queue' in log, false);
  });
}

test('status exposes omitted warnings while durable diagnostics preserve each attempt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-warning-window-'));
  const upstream = createServer((_req, res) => res.end('{"choices":[]}'));
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir, queueOptions: { maxItems: 0 } });
  const base = await listen(loom);
  const logPath = join(dir, 'recording.jsonl');
  let firstId: string | null = null;
  try {
    for (let index = 0; index < 21; index++) {
      const response = await fetch(
        `${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`,
        {
          method: 'POST',
          body: JSON.stringify({ model: 'test', messages: [] }),
        },
      );
      assert.equal(response.status, 200);
      firstId ??= response.headers.get('x-loom-record-id');
      await response.json();
    }
    assert(firstId);
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.storage.missing, 21);
    assert.equal(status.warnings.length, 20);
    assert.equal(status.warningsOmitted, 1);
    assert.deepEqual(status.diagnostics, { path: logPath });
    assert(!status.warnings.join(' ').includes(firstId));
    await close(loom);
    const events = (await readFile(logPath, 'utf8')).trim().split('\n');
    assert.equal(events.length, 21);
    assert.equal(JSON.parse(events[0] ?? '{}').recordId, firstId);
  } finally {
    if (loom.listening) await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/status/warnings/clear clears accumulated warnings without clearing live storage status', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-warning-clear-'));
  const upstream = createServer((_req, res) => res.end('{"choices":[]}'));
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir, queueOptions: { maxItems: 0 } });
  const base = await listen(loom);
  try {
    for (let index = 0; index < 21; index++) {
      const response = await fetch(
        `${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`,
        {
          method: 'POST',
          body: JSON.stringify({ model: 'test', messages: [] }),
        },
      );
      assert.equal(response.status, 200);
      await response.json();
    }
    const before = await (await fetch(`${base}/api/status`)).json();
    assert.equal(before.warnings.length, 20);
    assert.equal(before.warningsOmitted, 1);
    assert.equal(before.storage.missing, 21);

    const rejected = await fetch(`${base}/api/status/warnings/clear`, {
      method: 'POST',
      headers: { Origin: 'http://evil.example' },
    });
    assert.equal(rejected.status, 403);

    const cleared = await fetch(`${base}/api/status/warnings/clear`, { method: 'POST' });
    assert.equal(cleared.status, 200);
    assert.deepEqual(await cleared.json(), { cleared: true });

    const after = await (await fetch(`${base}/api/status`)).json();
    assert.deepEqual(after.warnings, []);
    assert.equal(after.warningsOmitted, 0);
    assert.equal(after.storage.missing, 21);
  } finally {
    if (loom.listening) await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('storage read failure keeps its reason in status and only a safe code on stderr', async (t) => {
  const stderr = t.mock.method(console, 'error', () => {});
  const dir = await mkdtemp(join(tmpdir(), 'loom-reason-'));
  const blocked = join(dir, 'private-error-marker');
  await writeFile(blocked, 'not a directory');
  const loom = createLoomServer({ dataDir: blocked });
  const base = await listen(loom);
  try {
    const response = await fetch(`${base}/api/requests`);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: 'Local request or storage failure' });
    const status = await (await fetch(`${base}/api/status`)).json();
    // 对外仍是通用错误，但进程内警告必须带上失败原因，否则无法定位。
    const warning = status.warnings.join(' ');
    assert.match(warning, /Request handling or storage read failed:/);
    assert.match(warning, /EEXIST/);
    assert.doesNotMatch(warning, /failed: ;/);
    const messages = stderr.mock.calls.map(({ arguments: args }) => args.join(' ')).join(' ');
    assert.match(messages, /Request handling or storage read failed.*EEXIST/u);
    assert.doesNotMatch(messages, /private-error-marker/u);
  } finally {
    await close(loom);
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
    for (let i = 0; i < 200; i++) {
      status = await (await fetch(`${base}/api/status`)).json();
      if (status.warnings.some((w) => w.includes('Record failed'))) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.match(status.warnings.join(' '), /Record failed/);
    const storageStatus = (await (await fetch(`${base}/api/status`)).json()).storage;
    assert.equal(storageStatus.missing, 1);
    assert.equal(
      storageStatus.failed,
      1,
      'the UI can tell a permanent failure apart from a backlog',
    );
    assert.equal(storageStatus.succeeded, 0);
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

test('proxy responses carry only model bytes and Loom-owned browser policy headers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-proxy-headers-'));
  const upstream = createServer(async (req, res) => {
    for await (const _part of req);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-language': 'en',
      'set-cookie': ['session=upstream', 'other=1'],
      location: 'https://example.invalid/steal',
      refresh: '0;url=https://example.invalid/steal',
      'content-security-policy': "default-src * 'unsafe-inline'",
      'access-control-allow-origin': '*',
      'x-frame-options': 'ALLOWALL',
      'cache-control': 'public, max-age=3600',
      'x-upstream-header': 'opaque',
    });
    res.end(JSON.stringify({ choices: [] }));
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  try {
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(`${upstreamUrl}/v1`)}/chat/completions`,
      { method: 'POST', body: JSON.stringify({ messages: [] }) },
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '{"choices":[]}');
    for (const name of [
      'set-cookie',
      'location',
      'refresh',
      'access-control-allow-origin',
      'x-frame-options',
      'x-upstream-header',
    ])
      assert.equal(response.headers.get(name), null, `${name} must not reach the page`);
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(response.headers.get('content-language'), 'en');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const policy = response.headers.get('content-security-policy') ?? '';
    assert.match(policy, /default-src 'none'/);
    assert.match(policy, /sandbox/);
    assert.doesNotMatch(policy, /unsafe-inline/);
    const recordId = response.headers.get('x-loom-record-id');
    assert.ok(recordId);
    const record = await latestRecord(base);
    assert.ok(record);
  } finally {
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('upstream redirects become a failed record instead of navigating the Loom page', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-proxy-redirect-'));
  const upstream = createServer((_req, res) => {
    res.writeHead(302, { location: 'https://example.invalid/elsewhere' });
    res.end();
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  try {
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(`${upstreamUrl}/v1`)}/chat/completions`,
      { method: 'POST', body: JSON.stringify({ messages: [] }), redirect: 'manual' },
    );
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('location'), null);
    assert.match(await response.text(), /redirected with HTTP 302/i);
    const record = await latestRecord(base, 'error');
    assert.equal(record.status, 502);
    assert.match(record.error ?? '', /redirected with HTTP 302/i);
  } finally {
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('unknown upstream media never becomes a document under the Loom origin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-proxy-document-'));
  const upstream = createServer(async (req, res) => {
    for await (const _part of req);
    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'page=1' });
    setTimeout(() => res.end('<script>fetch("/api/status").then((r) => r.text())</script>'), 30);
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  try {
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(`${upstreamUrl}/v1`)}/chat/completions`,
      { method: 'POST', body: JSON.stringify({ messages: [] }) },
    );
    // Streaming rules out re-encoding the body, so the bytes pass through as inert text instead.
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.match(await response.text(), /<script>/);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'none'/);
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
    const details = await waitForRecords(base, 2);
    assert(details.every((record) => record.response.complete === false));
    assert(details.some((record) => record.error === 'Upstream error: rate limited'));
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
    const [record] = await waitForRecords(base, 1);
    assert(record);
    assert.equal(record.response.complete, false);
    assert.match(record.error ?? '', /generation failed/);
    assert.equal(record.response.raw, raw);
    assert.equal(record.response.messages[0]?.content, 'partial');
    assert.equal(record.response.parseError, false);
    assert.match(record.error ?? '', /generation failed/);
  } finally {
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('single CR SSE line endings are forwarded byte for byte and still decode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-cr-stream-'));
  const chunk = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    choices: [{ index: 0, delta }],
    ...extra,
  });
  const raw = [
    JSON.stringify(chunk({ role: 'assistant', content: '你好' }, { model: 'backend-2' })),
    JSON.stringify(chunk({ content: '世界' })),
    JSON.stringify(chunk({}, { usage: { prompt_tokens: 5, completion_tokens: 2 } })),
    JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    '[DONE]',
  ]
    .map((event) => `data: ${event}\r\r`)
    .join('');
  const upstream = createServer((req, res) => {
    req.resume();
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
    assert.equal(await response.text(), raw, 'upstream bytes pass through unchanged');
    const [record] = await waitForRecords(base, 1);
    assert(record);
    assert.equal(record.response.raw, raw, 'the capture keeps the original CR line endings');
    assert.equal(record.response.parseError, false);
    assert.equal(record.response.complete, true, 'lone CR still terminates the stream');
    assert.equal(record.response.messages[0]?.content, '你好世界');
    assert.deepEqual(record.response.usage, { prompt_tokens: 5, completion_tokens: 2 });
    assert.equal(record.response.model, 'backend-2');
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

test('keeps reasoning from upstreams that send the reasoning field', () => {
  const chunks = [
    { choices: [{ index: 0, delta: { reasoning: 'think-' } }] },
    { choices: [{ index: 0, delta: { reasoning: 'first' } }] },
    { choices: [{ index: 0, delta: { content: 'answer' } }] },
  ];
  const raw = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('');
  const message = decodeResponse(raw, true).messages[0] ?? {};
  assert.deepEqual(Object.keys(message), ['role', 'reasoning', 'content']);
  assert.equal(message.reasoning, 'think-first');
  assert.equal(message.content, 'answer');
});

test('restores reasoning missing from older captures without changing stored text', () => {
  const raw = [
    { choices: [{ index: 0, delta: { reasoning: 'think-' } }] },
    { choices: [{ index: 0, delta: { reasoning: 'first' } }] },
    { choices: [{ index: 0, delta: { content: 'answer' } }] },
  ]
    .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
    .join('');
  const messages = [{ role: 'assistant', content: 'answer' }];
  assert.deepEqual(restoreReasoning(messages, raw), [
    { role: 'assistant', reasoning: 'think-first', content: 'answer' },
  ]);
  assert.equal(
    restoreReasoning([{ role: 'assistant', reasoning: 'kept', content: 'answer' }], raw),
    undefined,
  );
  assert.equal(restoreReasoning(messages, 'not a stream'), undefined);
});

test('keeps and restores reasoning_text aliases from Chat SSE streams', () => {
  const raw = [
    { choices: [{ index: 0, delta: { reasoning_text: 'think-' } }] },
    { choices: [{ index: 0, delta: { reasoning_text: 'second' } }] },
    { choices: [{ index: 0, delta: { content: 'answer' } }] },
  ]
    .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
    .join('');
  const message = decodeResponse(raw, true).messages[0] ?? {};
  assert.deepEqual(Object.keys(message), ['role', 'reasoning_text', 'content']);
  assert.equal(message.reasoning_text, 'think-second');
  assert.equal(message.content, 'answer');
  assert.deepEqual(restoreReasoning([{ role: 'assistant', content: 'answer' }], raw), [
    { role: 'assistant', reasoning_text: 'think-second', content: 'answer' },
  ]);
});

test('decodeResponse deduplicates identical reasoning and reasoning_content aliases while preserving distinct values', () => {
  const streamedMirrored = [
    {
      choices: [
        {
          index: 0,
          delta: { reasoning: 'Let me ', reasoning_content: 'Let me ' },
        },
      ],
    },
    {
      choices: [
        {
          index: 0,
          delta: { reasoning: 'check.', reasoning_content: 'check.' },
        },
      ],
    },
    { choices: [{ index: 0, delta: { content: 'Done' } }] },
  ]
    .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
    .join('');
  const streamedMessage = decodeResponse(streamedMirrored, true).messages[0] ?? {};
  assert.deepEqual(Object.keys(streamedMessage), ['role', 'reasoning_content', 'content']);
  assert.equal(streamedMessage.reasoning_content, 'Let me check.');
  assert.equal(streamedMessage.content, 'Done');

  const nonStreamedMirrored = JSON.stringify({
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          reasoning: 'same thought',
          reasoning_content: 'same thought',
          content: 'answer',
        },
      },
    ],
  });
  const jsonMessage = decodeResponse(nonStreamedMirrored, false).messages[0] ?? {};
  assert.deepEqual(Object.keys(jsonMessage), ['role', 'reasoning_content', 'content']);
  assert.equal(jsonMessage.reasoning_content, 'same thought');

  const distinct = [
    { choices: [{ index: 0, delta: { reasoning: 'summary', reasoning_content: 'full chain' } }] },
    { choices: [{ index: 0, delta: { content: 'answer' } }] },
  ]
    .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
    .join('');
  const distinctMessage = decodeResponse(distinct, true).messages[0] ?? {};
  assert.equal(distinctMessage.reasoning, 'summary');
  assert.equal(distinctMessage.reasoning_content, 'full chain');
});

test('GET /api/requests/:id deduplicates mirrored reasoning fields in previously stored responses while keeping raw untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-dedupe-stored-reasoning-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const loom = createLoomServer({ dataDir: dir, storage });
  const base = await listen(loom);
  try {
    const id = 'd4fbf05a-7b76-477e-93b7-62dec34320f6';
    const raw = `data: ${JSON.stringify({
      choices: [{ index: 0, delta: { reasoning: 'same', reasoning_content: 'same' } }],
    })}\n\n`;
    await storage.create({
      id,
      sessionId: 'session-1',
      branchId: 'branch-1',
      createdAt: '2026-12-20T01:47:14.318Z',
      request: { messages: [{ role: 'user', content: 'hi' }] },
      forwardedRequest: { messages: [{ role: 'user', content: 'hi' }] },
      summary: { model: 'group/general', provider: 'magpie' },
    });
    await storage.complete(id, {
      status: 'complete',
      response: {
        raw,
        messages: [
          {
            role: 'assistant',
            reasoning: 'same',
            reasoning_content: 'same',
            content: 'ok',
          },
        ],
        complete: true,
        parseError: false,
        upstreamError: null,
        usage: null,
        model: 'opendesign/deepseek-v4.1-flash-1214',
        responseId: 'chatcmpl-1',
      },
    });
    const response = await fetch(`${base}/api/requests/${id}`);
    assert.equal(response.status, 200);
    const detail = await response.json();
    assert.deepEqual(Object.keys(detail.response.messages[0]), [
      'role',
      'reasoning_content',
      'content',
    ]);
    assert.equal(detail.response.messages[0].reasoning_content, 'same');
    assert.equal(detail.response.raw, raw);
  } finally {
    await close(loom);
    await rm(dir, { recursive: true, force: true });
  }
});

test('LF, CRLF, single CR and mixed SSE line endings decode identically', () => {
  const chunk = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    choices: [{ index: 0, delta }],
    ...extra,
  });
  const events = [
    JSON.stringify(chunk({ role: 'assistant', content: 'he' }, { model: 'backend-1', id: 'r1' })),
    JSON.stringify(
      chunk({
        content: 'llo',
        tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read', arguments: '{"p' } }],
      }),
    ),
    JSON.stringify(
      chunk(
        { tool_calls: [{ index: 0, function: { arguments: 'ath":"a"}' } }] },
        { usage: { prompt_tokens: 7, completion_tokens: 3 } },
      ),
    ),
    JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    '[DONE]',
  ];
  const render = (eol: string) => events.map((event) => `data: ${event}${eol}${eol}`).join('');
  const lf = render('\n');
  const crlf = render('\r\n');
  const cr = render('\r');
  // A mixed stream is legal too: each line may end with CRLF, LF or CR, and the blank line ending
  // an event may use a different one. CR immediately followed by LF is a single CRLF, so the pairs
  // below never place those two bytes next to each other by accident.
  const endings: ReadonlyArray<readonly [string, string]> = [
    ['\r', '\r'],
    ['\n', '\n'],
    ['\r\n', '\r\n'],
    ['\r', '\r\n'],
    ['\n', '\r\n'],
    ['\r\n', '\r'],
  ];
  const mixed = events
    .map((event, index) => {
      const [line, blank] = endings[index % endings.length] ?? ['\n', '\n'];
      return `data: ${event}${line}${blank}`;
    })
    .join('');
  const expected = {
    messages: [
      {
        role: 'assistant',
        content: 'hello',
        tool_calls: [
          { type: 'function', function: { name: 'read', arguments: '{"path":"a"}' }, id: 'call_1' },
        ],
      },
    ],
    complete: true,
    parseError: false,
    upstreamError: null,
    usage: { prompt_tokens: 7, completion_tokens: 3 },
    model: 'backend-1',
    responseId: 'r1',
  };
  for (const [name, raw] of [
    ['LF', lf],
    ['CRLF', crlf],
    ['CR', cr],
    ['mixed', mixed],
  ] as const) {
    const decoded = decodeResponse(raw, true);
    assert.deepEqual(decoded, expected, `${name} line endings decode the same`);
    // Decoding never rewrites the captured bytes; the caller stores `raw` verbatim.
    assert.equal(raw, raw.normalize('NFC'), `${name} capture stays byte-identical`);
  }
  assert.equal(decodeResponse(lf, true).complete, true);
  assert.equal(decodeResponse(crlf.replace('data: [DONE]\r\n\r\n', ''), true).complete, false);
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

test('reconstructs legacy Chat Completions function_call deltas', () => {
  const raw = [
    {
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', function_call: { name: 'weather', arguments: '' } },
        },
      ],
    },
    { choices: [{ index: 0, delta: { function_call: { arguments: '{"city":"Paris"}' } } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'function_call' }] },
  ]
    .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
    .join('')
    .concat('data: [DONE]\n\n');
  const decoded = decodeResponse(raw, true);
  assert.equal(decoded.complete, true);
  assert.equal(decoded.parseError, false);
  assert.equal(decoded.upstreamError, null);
  assert.deepEqual(decoded.messages, [
    { role: 'assistant', function_call: { name: 'weather', arguments: '{"city":"Paris"}' } },
  ]);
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
    // The detail can briefly appear interrupted between the disconnect and the queued write.
    const record = await latestRecord(base, 'complete');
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
    const record = await latestRecord(base, 'error');
    assert.equal(record.error, 'Client disconnected');
    assert.equal(record.response.complete, false);
    assert.match(record.response.raw, /前半/);
  } finally {
    await close(upstream);
    await close(loom);
    await rm(dir, { recursive: true, force: true });
  }
});

test('a blocked request write delays neither upstream nor the stream, then lands complete', async () => {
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
  let upstreamArrived = -1;
  const started = performance.now();
  const upstream = createServer((_req, res) => {
    upstreamArrived = performance.now() - started;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"前半"}}]}\n\n');
    res.end(
      'data: {"choices":[{"delta":{"content":"后半"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir, storage });
  const base = await listen(loom);
  try {
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-loom-session': 'gated' },
        body: JSON.stringify({ messages: [], stream: true }),
        signal: AbortSignal.timeout(2000),
      },
    );
    assert.equal(response.status, 200);
    // The write is still gated, so upstream must already have been contacted and the stream
    // must reach its terminal chunk without the record being on disk.
    assert.ok(upstreamArrived >= 0, 'upstream was never contacted while storage was blocked');
    assert.ok(
      upstreamArrived < 200,
      `upstream waited ${Math.round(upstreamArrived)} ms for storage`,
    );
    assert.match(await response.text(), /\[DONE\]/);
    let status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.storage.missing, 0, 'a slow write is not a missing record');
    assert.equal(status.storage.error, null);
    assert.deepEqual(status.warnings, []);
    assert.ok(status.storage.pending >= 1, 'the blocked write is still reported as pending');

    release();
    const detail = await latestRecord(base, 'complete');
    assert.equal(detail.error, null);
    assert.equal(detail.response.complete, true);
    assert.equal(detail.response.messages[0]?.content, '前半后半');
    status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.storage.missing, 0);
    assert.deepEqual(status.warnings, []);
  } finally {
    release();
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('failed response persistence is shown as missing rather than in progress', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-response-failure-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  await storage.waitUntilReady();
  storage.complete = async () => {
    throw Object.assign(new Error('disk full; private-message-fragment'), {
      code: 'ERR_SQLITE_ERROR',
      errcode: 13,
    });
  };
  const upstream = createServer((_req, res) => res.end('{"choices":[]}'));
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir, storage });
  const base = await listen(loom);
  let recordId: string | null;
  try {
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`,
      {
        method: 'POST',
        body: JSON.stringify({ messages: [] }),
      },
    );
    assert.equal(response.status, 200);
    recordId = response.headers.get('x-loom-record-id');
    assert(recordId);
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
    assert.match(list[0].error, /Response record/);
    const detail = await (await fetch(`${base}/api/requests/${list[0].id}`)).json();
    assert.equal(detail.state, 'interrupted');
    assert.match(detail.error, /Response record/);
  } finally {
    await close(loom);
    await close(upstream);
  }
  const text = await readFile(join(dir, 'recording.jsonl'), 'utf8');
  const log = JSON.parse(text.trim());
  assert.equal(log.stage, 'response');
  assert.equal(log.reason, 'storage_failed');
  assert.equal(log.recordId, recordId);
  assert.deepEqual(log.error, { code: 'ERR_SQLITE_ERROR', sqliteCode: 13 });
  assert.doesNotMatch(text, /private-message-fragment/);
});

test('proxy loop detection parses ports from IPv6 Host headers', async () => {
  const handler = createProxyHandler({
    readRequestBody: async () => null,
  } as unknown as ProxyHandlerDeps);
  try {
    let status = 0;
    let body = '';
    const res = {
      destroyed: false,
      writableEnded: false,
      writeHead(code: number) {
        status = code;
      },
      end(chunk?: string) {
        body = chunk ?? '';
      },
    } as unknown as ServerResponse;
    const req = { method: 'POST', headers: {} } as unknown as IncomingMessage;
    await handler.handle(
      req,
      res,
      '[::1]:4321',
      `/proxy/${encodeURIComponent('http://127.0.0.1:4321/proxy/inner')}/chat/completions`,
    );
    assert.equal(status, 508);
    assert.match(body, /Proxy loop detected/);
  } finally {
    handler.destroyAgents();
  }
});

test('proxy blocks self-loops, link-local metadata hosts, and strips ambient browser headers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-security-'));
  let seenHeaders: Record<string, string | string[] | undefined> = {};
  const upstream = createServer((req, res) => {
    seenHeaders = req.headers;
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json+html' });
    res.end('{"choices":[]}');
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const base = await listen(loom);
  const body = JSON.stringify({ model: 'test', messages: [{ role: 'user', content: 'hi' }] });
  try {
    // 1. Self-proxy loop returns 508.
    const selfLoop = await fetch(
      `${base}/proxy/${encodeURIComponent(`${base}/proxy/${encodeURIComponent(upstreamUrl)}`)}/chat/completions`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body },
    );
    assert.equal(selfLoop.status, 508);
    // 2. Cloud metadata & unspecified IPs return 403.
    for (const blocked of [
      'http://169.254.169.254/latest/meta-data',
      'http://0.0.0.0:1234/v1',
      'http://metadata.google.internal/v1',
      'http://[fe80::1]:8080/v1',
    ]) {
      const res = await fetch(`${base}/proxy/${encodeURIComponent(blocked)}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      assert.equal(res.status, 403, `expected 403 for ${blocked}`);
    }
    // 3. Cookie / Referer / Sec-Fetch-* are stripped and application/json+html becomes inert.
    const ok = await fetch(`${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'secret=1',
        referer: `${base}/`,
        'sec-fetch-site': 'same-origin',
      },
      body,
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(seenHeaders.cookie, undefined);
    assert.equal(seenHeaders.referer, undefined);
    assert.equal(seenHeaders['sec-fetch-site'], undefined);
  } finally {
    await close(loom);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('slow storage writer jobs are logged to recording.jsonl', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-slow-job-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  await storage.waitUntilReady();
  const upstream = createServer((_req, res) => res.end('{"choices":[]}'));
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir, storage, slowStorageJobMs: 0 });
  const base = await listen(loom);
  try {
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'test', messages: [{ role: 'user', content: 'hi' }] }),
      },
    );
    assert.equal(response.status, 200);
    await response.text();
    await latestRecord(base, 'complete');
  } finally {
    await close(loom);
    await close(upstream);
  }
  const entries = (await readFile(join(dir, 'recording.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const slowCreate = entries.find(
    (entry) => entry.event === 'slow_storage_job' && entry.method === 'create',
  );
  assert.ok(slowCreate, 'expected slow_storage_job entry for create');
  assert.equal(slowCreate.level, 'warn');
  assert.equal(slowCreate.source, 'recording');
  assert.equal(slowCreate.priority, 'live');
  assert.equal(slowCreate.reason, 'complete');
  assert.equal(typeof slowCreate.elapsedMs, 'number');
  assert.ok((slowCreate.elapsedMs as number) >= 0);
});

test('Pi replay reconciles missing record count and warning for failed live writes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-replay-reconcile-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  await storage.waitUntilReady();
  const originalCreate = storage.create.bind(storage);
  let failCreates = true;
  storage.create = async (...args) => {
    if (failCreates) {
      throw Object.assign(new Error('Storage write deadline expired before dispatch'), {
        name: 'StorageDeadlineError',
      });
    }
    return originalCreate(...args);
  };
  const upstream = createServer((_req, res) => res.end('{"choices":[]}'));
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  const base = await listen(loom);
  const piId1 = randomUUID();
  const piId2 = randomUUID();
  const sessionId = 'replay-reconcile-session';
  const reqBody = { model: 'test', messages: [{ role: 'user', content: 'hi' }] };
  const waitMissing = async (expected: number) => {
    let status: {
      warnings: string[];
      storage: { missing: number; error: string | null; timedOut: number };
    } = { warnings: [], storage: { missing: -1, error: null, timedOut: 0 } };
    for (let i = 0; i < 100; i++) {
      status = await (await fetch(`${base}/api/status`)).json();
      if (status.storage.missing === expected) return status;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return status;
  };
  try {
    // 1. Two live requests fail: one with a Pi request ID, one without.
    const r1 = await fetch(`${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-loom-session': sessionId,
        'x-loom-request-id': piId1,
      },
      body: JSON.stringify(reqBody),
    });
    assert.equal(r1.status, 200);
    await r1.text();
    const r2 = await fetch(`${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(reqBody),
    });
    assert.equal(r2.status, 200);
    await r2.text();

    let status = await waitMissing(2);
    assert.equal(status.storage.missing, 2);
    assert.equal(status.storage.error, 'write_timeout');
    assert.equal(status.warnings.filter((w) => w.includes('Record failed:')).length, 2);

    // 2. Replaying piId1 reconciles only that missing count and its Record failed warning.
    const replay1 = await fetch(`${base}/api/pi/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: piId1,
        sessionId,
        createdAt: new Date().toISOString(),
        request: reqBody,
        assistant: {
          role: 'assistant',
          content: [{ type: 'text', text: 'recovered' }],
          model: 'test',
          stopReason: 'stop',
        },
      }),
    });
    assert.equal(replay1.status, 200);
    assert.deepEqual(await replay1.json(), { persisted: true });

    status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.storage.missing, 1);
    assert.equal(status.storage.error, 'write_timeout');
    assert.equal(status.warnings.filter((w) => w.includes('Record failed:')).length, 1);

    // 3. Replaying piId2 BEFORE a delayed live write failure also prevents false missing counts.
    const replay2 = await fetch(`${base}/api/pi/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: piId2,
        sessionId,
        createdAt: new Date().toISOString(),
        request: reqBody,
        assistant: {
          role: 'assistant',
          content: [{ type: 'text', text: 'already replayed' }],
          model: 'test',
          stopReason: 'stop',
        },
      }),
    });
    assert.equal(replay2.status, 200);
    const r3 = await fetch(`${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-loom-session': sessionId,
        'x-loom-request-id': piId2,
      },
      body: JSON.stringify(reqBody),
    });
    assert.equal(r3.status, 200);
    await r3.text();
    // Wait until the third timedOut write finishes through WriteQueue.
    for (let i = 0; i < 100; i++) {
      status = await (await fetch(`${base}/api/status`)).json();
      if (status.storage.timedOut >= 3) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(status.storage.timedOut, 3);
    assert.equal(status.storage.missing, 1);
    assert.equal(status.warnings.filter((w) => w.includes('Record failed:')).length, 1);
    failCreates = false;
  } finally {
    await close(loom);
    await close(upstream);
  }
});

test('reconciling the last missing Pi record clears storage.missing and storage.error', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-replay-reconcile-zero-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  await storage.waitUntilReady();
  storage.create = async () => {
    throw Object.assign(new Error('Storage write deadline expired before dispatch'), {
      name: 'StorageDeadlineError',
    });
  };
  const upstream = createServer((_req, res) => res.end('{"choices":[]}'));
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  const base = await listen(loom);
  const piId = randomUUID();
  const sessionId = 'replay-reconcile-zero-session';
  const reqBody = { model: 'test', messages: [{ role: 'user', content: 'hi' }] };
  try {
    const res = await fetch(`${base}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-loom-session': sessionId,
        'x-loom-request-id': piId,
      },
      body: JSON.stringify(reqBody),
    });
    assert.equal(res.status, 200);
    await res.text();
    let status: {
      warnings: string[];
      storage: { missing: number; error: string | null };
    } = { warnings: [], storage: { missing: 0, error: null } };
    for (let i = 0; i < 100; i++) {
      status = await (await fetch(`${base}/api/status`)).json();
      if (status.storage.missing === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(status.storage.missing, 1);
    assert.equal(status.storage.error, 'write_timeout');
    assert.equal(status.warnings.length, 1);

    const replay = await fetch(`${base}/api/pi/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: piId,
        sessionId,
        createdAt: new Date().toISOString(),
        request: reqBody,
        assistant: {
          role: 'assistant',
          content: [{ type: 'text', text: 'recovered' }],
          model: 'test',
          stopReason: 'stop',
        },
      }),
    });
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { persisted: true });

    status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.storage.missing, 0);
    assert.equal(status.storage.error, null);
    assert.deepEqual(status.warnings, []);
  } finally {
    await close(loom);
    await close(upstream);
  }
});
