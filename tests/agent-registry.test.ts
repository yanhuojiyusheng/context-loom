import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  AGENT_DESCRIPTORS,
  buildTaggedProxyUrl,
  getAgentDescriptor,
  isKnownAgentId,
  parseAgentId,
  resolveWrapAgentForCommand,
  unwrapProxyUrl,
} from '../src/agent-registry.ts';
import { parseLoomClient } from '../src/dsh-wire.ts';
import { createLoomServer } from '../src/server.ts';
import { parseProxyRoute } from '../src/server-proxy.ts';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}

test('agent-registry resolves canonical IDs, CLI aliases, and proxy URL helpers', () => {
  assert.ok(AGENT_DESCRIPTORS.length >= 7);
  assert.equal(isKnownAgentId('hermes'), true);
  assert.equal(isKnownAgentId('claude-code'), true);
  assert.equal(isKnownAgentId('codex'), true);
  assert.equal(isKnownAgentId('unknown-agent'), false);

  assert.equal(parseAgentId('hermes'), 'hermes');
  assert.equal(parseAgentId('claude-code'), 'claude-code');
  assert.equal(parseAgentId('CLAUDE'), undefined);
  assert.equal(parseAgentId('CLAUDE', { allowAliases: true }), 'claude-code');
  assert.equal(parseAgentId('gemini', { allowAliases: true }), 'gemini-cli');
  assert.equal(parseLoomClient('hermes'), 'hermes');
  assert.equal(parseLoomClient('claude-code'), 'claude-code');
  assert.equal(parseLoomClient('codex'), 'codex');
  assert.equal(parseLoomClient('claude'), undefined);

  assert.equal(getAgentDescriptor('hermes').displayName, 'Hermes Agent');
  assert.equal(resolveWrapAgentForCommand('hermes')?.id, 'hermes');
  assert.equal(getAgentDescriptor('claude-code').displayName, 'Claude Code');
  assert.equal(resolveWrapAgentForCommand('claude')?.id, 'claude-code');
  assert.equal(resolveWrapAgentForCommand('/usr/local/bin/claude')?.id, 'claude-code');
  assert.equal(resolveWrapAgentForCommand('C:\\Tools\\codex.cmd')?.id, 'codex');
  assert.equal(resolveWrapAgentForCommand('pi'), undefined);
  assert.equal(resolveWrapAgentForCommand('curl'), undefined);

  const built = buildTaggedProxyUrl(
    'http://127.0.0.1:18900/',
    'claude-code',
    'https://api.anthropic.com/',
  );
  assert.equal(built, 'http://127.0.0.1:18900/proxy/@claude-code/https%3A%2F%2Fapi.anthropic.com');

  // Re-wrapping an already tagged Loom proxy URL unwraps it cleanly instead of nesting loops.
  const rewrapped = buildTaggedProxyUrl('http://127.0.0.1:18900', 'claude-code', built);
  assert.equal(rewrapped, built);
  assert.deepEqual(unwrapProxyUrl(built), {
    agentId: 'claude-code',
    upstream: 'https://api.anthropic.com',
  });
  assert.deepEqual(
    unwrapProxyUrl('http://127.0.0.1:18900/proxy/https%3A%2F%2Fapi.openai.com%2Fv1'),
    { upstream: 'https://api.openai.com/v1' },
  );
  assert.throws(() =>
    buildTaggedProxyUrl('http://127.0.0.1:18900', 'codex', 'https://user:pass@api.openai.com/v1'),
  );
});

test('parseProxyRoute distinguishes tagged agent routes, query strings, passthrough, and rejections', () => {
  const anthropic = parseProxyRoute(
    'POST',
    '/proxy/@claude-code/https%3A%2F%2Fapi.anthropic.com/v1/messages',
    '/proxy/@claude-code/https%3A%2F%2Fapi.anthropic.com/v1/messages?beta=true',
  );
  assert.equal(anthropic.ok, true);
  if (anthropic.ok) {
    assert.equal(anthropic.routeClient, 'claude-code');
    assert.equal(anthropic.endpoint, '/messages');
    assert.equal(anthropic.passthrough, false);
    assert.equal(anthropic.upstream.toString(), 'https://api.anthropic.com/v1/messages');
    assert.equal(
      anthropic.upstreamRequestUrl.toString(),
      'https://api.anthropic.com/v1/messages?beta=true',
    );
  }

  const countTokens = parseProxyRoute(
    'POST',
    '/proxy/@claude-code/https%3A%2F%2Fapi.anthropic.com/v1/messages/count_tokens',
    '/proxy/@claude-code/https%3A%2F%2Fapi.anthropic.com/v1/messages/count_tokens?beta=true',
  );
  assert.equal(countTokens.ok, true);
  if (countTokens.ok) {
    assert.equal(countTokens.routeClient, 'claude-code');
    assert.equal(countTokens.endpoint, null);
    assert.equal(countTokens.passthrough, true);
    assert.equal(
      countTokens.upstreamRequestUrl.toString(),
      'https://api.anthropic.com/v1/messages/count_tokens?beta=true',
    );
  }

  const unknownAgent = parseProxyRoute(
    'POST',
    '/proxy/@mystery/https%3A%2F%2Fapi.anthropic.com/v1/messages',
    '/proxy/@mystery/https%3A%2F%2Fapi.anthropic.com/v1/messages',
  );
  assert.deepEqual(unknownAgent, {
    ok: false,
    status: 400,
    error: 'Unknown agent in proxy route',
  });

  const traversal = parseProxyRoute(
    'POST',
    '/proxy/@claude-code/https%3A%2F%2Fapi.anthropic.com/v1/../../secret',
    '/proxy/@claude-code/https%3A%2F%2Fapi.anthropic.com/v1/../../secret',
  );
  assert.deepEqual(traversal, {
    ok: false,
    status: 400,
    error: 'Invalid upstream base URL',
  });

  const untaggedGet = parseProxyRoute(
    'GET',
    '/proxy/https%3A%2F%2Fapi.openai.com%2Fv1/models',
    '/proxy/https%3A%2F%2Fapi.openai.com%2Fv1/models',
  );
  assert.deepEqual(untaggedGet, {
    ok: false,
    status: 404,
    error: 'Not found',
  });
});

test('proxy tagged /proxy/@<agentId>/ route attributes records, preserves query strings, and passes through non-inference endpoints', async () => {
  const dir = tempDir('loom-tagged-proxy-');
  const seenRequests: Array<{ method: string; url: string; body: string }> = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seenRequests.push({ method: req.method ?? '', url: req.url ?? '', body });
      if (req.url === '/v1/messages?beta=true') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_claude_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [{ type: 'text', text: 'Hello from Claude upstream' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 12, output_tokens: 6 },
          }),
        );
        return;
      }
      if (req.url === '/v1/messages/count_tokens?beta=true') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 42 }));
        return;
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'gpt-5-codex' }] }));
        return;
      }
      if (req.url === '/v1/responses') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'resp_codex_1',
            object: 'response',
            status: 'completed',
            model: 'gpt-5-codex',
            output: [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'Codex reply' }],
              },
            ],
            usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
          }),
        );
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unexpected upstream path', url: req.url }));
    });
  });

  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstream.address() as AddressInfo).port;
  const upstreamBase = `http://127.0.0.1:${upstreamPort}`;
  const loomServer = createLoomServer({ dataDir: dir });
  await loomServer.ready();
  await new Promise<void>((resolve) => loomServer.listen(0, '127.0.0.1', resolve));
  const loomUrl = `http://127.0.0.1:${(loomServer.address() as AddressInfo).port}`;

  try {
    const claudeProxyBase = buildTaggedProxyUrl(loomUrl, 'claude-code', upstreamBase);
    const codexProxyBase = buildTaggedProxyUrl(loomUrl, 'codex', `${upstreamBase}/v1`);

    // 1. Inference request with ?beta=true query string gets recorded with client='claude-code'
    //    and stores query-free upstream URL.
    const msgRes = await fetch(`${claudeProxyBase}/v1/messages?beta=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'Say hi' }],
      }),
    });
    assert.equal(msgRes.status, 200);
    const claudeRecordId = msgRes.headers.get('x-loom-record-id');
    assert.ok(claudeRecordId);
    const msgBody = (await msgRes.json()) as { id: string };
    assert.equal(msgBody.id, 'msg_claude_1');

    // 2. Non-inference POST (/v1/messages/count_tokens?beta=true) passes through without recording.
    const countRes = await fetch(`${claudeProxyBase}/v1/messages/count_tokens?beta=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        messages: [{ role: 'user', content: 'Count me' }],
      }),
    });
    assert.equal(countRes.status, 200);
    assert.equal(countRes.headers.get('x-loom-record-id'), null);
    assert.deepEqual(await countRes.json(), { input_tokens: 42 });

    // 3. Non-inference GET (/models) passes through without recording.
    const modelsRes = await fetch(`${codexProxyBase}/models`);
    assert.equal(modelsRes.status, 200);
    assert.equal(modelsRes.headers.get('x-loom-record-id'), null);
    assert.deepEqual(await modelsRes.json(), { data: [{ id: 'gpt-5-codex' }] });

    // 4. Codex Responses inference request records client='codex'.
    const codexRes = await fetch(`${codexProxyBase}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5-codex',
        input: 'Ping codex',
      }),
    });
    assert.equal(codexRes.status, 200);
    const codexRecordId = codexRes.headers.get('x-loom-record-id');
    assert.ok(codexRecordId);

    // 5. Security checks still hold on tagged routes (unknown agent, blocked host, loop).
    const unknownRes = await fetch(
      `${loomUrl}/proxy/@not-a-real-agent/${encodeURIComponent(upstreamBase)}/v1/messages`,
      { method: 'POST', body: '{}' },
    );
    assert.equal(unknownRes.status, 400);

    const blockedRes = await fetch(
      `${loomUrl}/proxy/@claude-code/${encodeURIComponent('http://169.254.169.254')}/latest/meta-data`,
    );
    assert.equal(blockedRes.status, 403);

    const loopRes = await fetch(
      `${loomUrl}/proxy/@codex/${encodeURIComponent(`${loomUrl}/proxy/@codex/${encodeURIComponent(upstreamBase)}`)}/models`,
    );
    assert.equal(loopRes.status, 508);

    // 6. Verify recorded requests: exactly 2 records (no passthrough calls recorded).
    const list = await waitFor(async () => {
      const res = await fetch(`${loomUrl}/api/requests`);
      const items = (await res.json()) as Array<{
        id: string;
        client?: string;
        upstream?: string;
        requestProtocol?: string;
        complete?: boolean;
      }>;
      if (items.length === 2 && items.every((item) => item.complete)) return items;
      return undefined;
    });

    const claudeItem = list.find((item) => item.id === claudeRecordId);
    const codexItem = list.find((item) => item.id === codexRecordId);
    assert.ok(claudeItem);
    assert.equal(claudeItem.client, 'claude-code');
    assert.equal(claudeItem.requestProtocol, 'anthropic');
    assert.equal(claudeItem.upstream, `${upstreamBase}/v1/messages`);

    assert.ok(codexItem);
    assert.equal(codexItem.client, 'codex');
    assert.equal(codexItem.upstream, `${upstreamBase}/v1/responses`);

    assert.deepEqual(
      seenRequests.map((entry) => `${entry.method} ${entry.url}`),
      [
        'POST /v1/messages?beta=true',
        'POST /v1/messages/count_tokens?beta=true',
        'GET /v1/models',
        'POST /v1/responses',
      ],
    );
  } finally {
    loomServer.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      loomServer.close((err) => (err ? reject(err) : resolve())),
    );
    await loomServer.shutdown();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
