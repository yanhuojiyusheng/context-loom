import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { buildTaggedProxyUrl, getAgentDescriptor, unwrapProxyUrl } from '../src/agent-registry.ts';
import {
  CODEX_API_DEFAULT_UPSTREAM,
  CODEX_CHATGPT_DEFAULT_UPSTREAM,
  detectCodexDefaultUpstream,
  parseCodexConfigRouting,
} from '../src/codex-config.ts';
import { createLoomServer } from '../src/server.ts';
import { decompressRequestBody, parseProxyRoute } from '../src/server-proxy.ts';
import { buildWrapCommandArgs, buildWrapEnv, runWrapCommand } from '../src/wrap.ts';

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

test('buildTaggedProxyUrl preserves /backend-api/codex suffix for Codex ChatGPT backend routes', () => {
  const built = buildTaggedProxyUrl(
    'http://127.0.0.1:18900',
    'codex',
    'https://chatgpt.com/backend-api/codex',
  );
  assert.equal(
    built,
    'http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Fchatgpt.com/backend-api/codex',
  );
  assert.ok(built.endsWith('/backend-api/codex'));

  // Re-wrapping stays idempotent and unwraps to the exact ChatGPT backend URL.
  assert.equal(buildTaggedProxyUrl('http://127.0.0.1:18900', 'codex', built), built);
  assert.deepEqual(unwrapProxyUrl(built), {
    agentId: 'codex',
    upstream: 'https://chatgpt.com/backend-api/codex',
  });

  const route = parseProxyRoute(
    'POST',
    '/proxy/@codex/https%3A%2F%2Fchatgpt.com/backend-api/codex/responses',
    '/proxy/@codex/https%3A%2F%2Fchatgpt.com/backend-api/codex/responses',
  );
  assert.equal(route.ok, true);
  if (route.ok) {
    assert.equal(route.routeClient, 'codex');
    assert.equal(route.endpoint, '/responses');
    assert.equal(route.passthrough, false);
    assert.equal(route.upstream.toString(), 'https://chatgpt.com/backend-api/codex/responses');
  }
});

test('decompressRequestBody supports zstd, gzip, deflate, br and rejects oversized or invalid bodies', async () => {
  const raw = Buffer.from(JSON.stringify({ model: 'gpt-5.3-codex', input: 'hello' }), 'utf8');

  const identity = await decompressRequestBody(raw, undefined, 1024);
  assert.equal(identity.ok, true);
  if (identity.ok) {
    assert.equal(identity.compressed, false);
    assert.equal(identity.buffer.toString('utf8'), raw.toString('utf8'));
  }

  for (const [encoding, compressed] of [
    ['zstd', zstdCompressSync(raw)],
    ['gzip', gzipSync(raw)],
    ['deflate', deflateSync(raw)],
    ['br', brotliCompressSync(raw)],
  ] as const) {
    const result = await decompressRequestBody(compressed, encoding, 1024);
    assert.equal(result.ok, true, `expected ${encoding} decompression to succeed`);
    if (result.ok) {
      assert.equal(result.compressed, true);
      assert.equal(result.buffer.toString('utf8'), raw.toString('utf8'));
    }
  }

  const tooBig = await decompressRequestBody(zstdCompressSync(Buffer.alloc(4096, 65)), 'zstd', 128);
  assert.deepEqual(tooBig, {
    ok: false,
    status: 413,
    error: 'Decompressed request exceeds 32 MiB',
  });

  const unsupported = await decompressRequestBody(raw, 'lz4', 1024);
  assert.deepEqual(unsupported, {
    ok: false,
    status: 415,
    error: 'Unsupported Content-Encoding: lz4',
  });

  const corrupt = await decompressRequestBody(Buffer.from('not-zstd-bytes'), 'zstd', 1024);
  assert.equal(corrupt.ok, false);
  if (!corrupt.ok) {
    assert.equal(corrupt.status, 400);
  }
});

test('parseCodexConfigRouting and detectCodexDefaultUpstream detect API, ChatGPT OAuth, and custom providers', () => {
  const dir = tempDir('loom-codex-cfg-');
  try {
    // 1. Default empty CODEX_HOME -> API default
    const emptyHome = join(dir, 'empty');
    mkdirSync(emptyHome, { recursive: true });
    const detectedEmpty = detectCodexDefaultUpstream({
      codexHome: emptyHome,
      env: { CODEX_HOME: emptyHome },
    });
    assert.equal(detectedEmpty.upstream, CODEX_API_DEFAULT_UPSTREAM);
    assert.equal(detectedEmpty.source, 'default-api');

    // 2. ChatGPT OAuth auth.json -> ChatGPT backend default (without touching token values)
    const chatgptHome = join(dir, 'chatgpt');
    mkdirSync(chatgptHome, { recursive: true });
    writeFileSync(
      join(chatgptHome, 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'never-read-value' } }),
    );
    const detectedChatgpt = detectCodexDefaultUpstream({
      codexHome: chatgptHome,
      env: { CODEX_HOME: chatgptHome },
    });
    assert.equal(detectedChatgpt.upstream, CODEX_CHATGPT_DEFAULT_UPSTREAM);
    assert.equal(detectedChatgpt.authMode, 'chatgpt');
    assert.equal(detectedChatgpt.source, 'auth-chatgpt');

    // 3. Explicit openai_base_url in config.toml overrides auth.json and unwraps existing Loom URL
    const configHome = join(dir, 'config-override');
    mkdirSync(configHome, { recursive: true });
    writeFileSync(
      join(configHome, 'config.toml'),
      [
        '# Codex config',
        'openai_base_url = "http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Fchatgpt.com/backend-api/codex"',
        'forced_login_method = "chatgpt"',
        '[features]',
        'responses_websockets = false',
        'responses_websockets_v2 = false',
      ].join('\n'),
    );
    const parsed = parseCodexConfigRouting(
      [
        'model_provider = "my_relay"',
        '[model_providers.my_relay]',
        'base_url = "https://relay.example.com/v1" # inline comment',
        '[features]',
        'responses_websockets = false',
      ].join('\n'),
    );
    assert.equal(parsed.modelProvider, 'my_relay');
    assert.equal(parsed.providerBaseUrls.my_relay, 'https://relay.example.com/v1');
    assert.equal(parsed.features.responsesWebsockets, false);

    const detectedConfig = detectCodexDefaultUpstream({
      codexHome: configHome,
      env: { CODEX_HOME: configHome },
    });
    assert.equal(detectedConfig.upstream, CODEX_CHATGPT_DEFAULT_UPSTREAM);
    assert.equal(detectedConfig.source, 'config-openai-base-url');

    // 4. Custom model_provider in config.toml
    const customHome = join(dir, 'custom-provider');
    mkdirSync(customHome, { recursive: true });
    writeFileSync(
      join(customHome, 'config.toml'),
      [
        'model_provider = "my_relay"',
        '',
        '[model_providers.my_relay]',
        'name = "My Relay"',
        'base_url = "https://relay.example.com/openai/v1"',
        'wire_api = "responses"',
      ].join('\n'),
    );
    const detectedCustom = detectCodexDefaultUpstream({
      codexHome: customHome,
      env: { CODEX_HOME: customHome },
    });
    assert.equal(detectedCustom.upstream, 'https://relay.example.com/openai/v1');
    assert.equal(detectedCustom.source, 'config-provider');
    assert.equal(detectedCustom.modelProvider, 'my_relay');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loom wrap codex injects -c openai_base_url, disables WebSockets, and supports ChatGPT OAuth and custom providers', async () => {
  const dir = tempDir('loom-codex-wrap-');
  try {
    const codexDesc = getAgentDescriptor('codex');

    // 1. ChatGPT OAuth home -> wraps https://chatgpt.com/backend-api/codex with preserved suffix.
    const chatgptHome = join(dir, 'chatgpt');
    mkdirSync(chatgptHome, { recursive: true });
    writeFileSync(
      join(chatgptHome, 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { refresh_token: 'redacted' } }),
    );
    const builtChatgpt = buildWrapEnv({
      loomBaseUrl: 'http://127.0.0.1:18900',
      descriptor: codexDesc,
      baseEnv: { CODEX_HOME: chatgptHome, PATH: '/usr/bin' },
    });
    assert.equal(
      builtChatgpt.env.OPENAI_BASE_URL,
      'http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Fchatgpt.com/backend-api/codex',
    );
    const argsChatgpt = buildWrapCommandArgs({
      descriptor: codexDesc,
      command: 'codex',
      commandArgs: ['exec', 'fix tests'],
      injected: builtChatgpt.injected,
    });
    assert.deepEqual(argsChatgpt, [
      '-c',
      'openai_base_url="http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Fchatgpt.com/backend-api/codex"',
      '-c',
      'features.responses_websockets=false',
      '-c',
      'features.responses_websockets_v2=false',
      'exec',
      'fix tests',
    ]);

    // 2. Metadata flags (--version / --help) are not prefixed with -c flags.
    assert.deepEqual(
      buildWrapCommandArgs({
        descriptor: codexDesc,
        command: 'codex',
        commandArgs: ['--version'],
        injected: builtChatgpt.injected,
      }),
      ['--version'],
    );

    // 3. Non-codex executable invoked via `--agent codex` does not receive codex-specific -c flags.
    assert.deepEqual(
      buildWrapCommandArgs({
        descriptor: codexDesc,
        command: process.execPath,
        commandArgs: ['-e', 'process.exit(0)'],
        injected: builtChatgpt.injected,
      }),
      ['-e', 'process.exit(0)'],
    );

    // 4. Custom model_provider injects model_providers.<id>.base_url and supports_websockets=false.
    const customHome = join(dir, 'custom');
    mkdirSync(customHome, { recursive: true });
    writeFileSync(
      join(customHome, 'config.toml'),
      [
        'model_provider = "corp_gw"',
        '[model_providers.corp_gw]',
        'base_url = "https://gw.corp.example/v1"',
      ].join('\n'),
    );
    let capturedArgs: readonly string[] = [];
    const exitCode = await runWrapCommand(
      ['--no-start', 'codex', 'resume', '--last'],
      { baseUrl: 'http://127.0.0.1:18900', dataDir: dir, cliPath: '' },
      {
        baseEnv: { CODEX_HOME: customHome, PATH: '/usr/bin' },
        findRunning: async () => ({
          service: 'context-loom',
          protocolVersion: 1,
          pid: 123,
          version: '0.1.7',
          dataDir: dir,
        }),
        spawnProcess: async (_cmd, args) => {
          capturedArgs = args;
          return 0;
        },
      },
    );
    assert.equal(exitCode, 0);
    assert.deepEqual(capturedArgs, [
      '-c',
      'model_providers.corp_gw.base_url="http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Fgw.corp.example%2Fv1"',
      '-c',
      'model_providers.corp_gw.supports_websockets=false',
      '-c',
      'features.responses_websockets=false',
      '-c',
      'features.responses_websockets_v2=false',
      'resume',
      '--last',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('proxy decompresses Codex zstd /responses requests, correlates session headers, and rewrites edited payloads uncompressed', async () => {
  const dir = tempDir('loom-codex-proxy-');
  const seenUpstream: Array<{
    url: string;
    contentEncoding: string | undefined;
    sessionHeader: string | undefined;
    rawBody: Buffer;
  }> = [];

  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seenUpstream.push({
        url: req.url ?? '',
        contentEncoding:
          typeof req.headers['content-encoding'] === 'string'
            ? req.headers['content-encoding']
            : undefined,
        sessionHeader:
          typeof req.headers.session_id === 'string' ? req.headers.session_id : undefined,
        rawBody: Buffer.concat(chunks),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `resp_codex_${seenUpstream.length}`,
          object: 'response',
          status: 'completed',
          model: 'gpt-5.3-codex',
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'Codex response ok' }],
            },
          ],
          usage: {
            input_tokens: 40,
            input_tokens_details: { cached_tokens: 16 },
            output_tokens: 12,
            total_tokens: 52,
          },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamBase = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const loomServer = createLoomServer({ dataDir: dir });
  await loomServer.ready();
  await new Promise<void>((resolve) => loomServer.listen(0, '127.0.0.1', resolve));
  const loomUrl = `http://127.0.0.1:${(loomServer.address() as AddressInfo).port}`;

  try {
    const proxyBase = buildTaggedProxyUrl(loomUrl, 'codex', `${upstreamBase}/backend-api/codex`);
    const threadId = '019c1111-2222-7333-8444-555566667777';
    const subagentThreadId = '019c9999-8888-7777-8666-555544443333';

    // 1. Send a zstd-compressed Codex /backend-api/codex/responses request (unmodified passthrough bytes).
    const firstPayload = {
      model: 'gpt-5.3-codex',
      instructions: 'You are Codex.',
      prompt_cache_key: threadId,
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Inspect zstd payload' }],
        },
      ],
    };
    const firstZstd = zstdCompressSync(Buffer.from(JSON.stringify(firstPayload), 'utf8'));
    const res1 = await fetch(`${proxyBase}/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'zstd',
        session_id: threadId,
      },
      body: firstZstd,
    });
    assert.equal(res1.status, 200);
    const rec1Id = res1.headers.get('x-loom-record-id');
    assert.ok(rec1Id);
    assert.equal(seenUpstream[0]?.url, '/backend-api/codex/responses');
    assert.equal(seenUpstream[0]?.contentEncoding, 'zstd');
    assert.equal(seenUpstream[0]?.sessionHeader, threadId);
    assert.deepEqual(seenUpstream[0]?.rawBody, firstZstd);

    // 2. Send a subagent request identified via x-codex-turn-metadata + x-codex-parent-thread-id + x-openai-subagent.
    const subPayload = {
      model: 'gpt-5.3-codex',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Review changes' }],
        },
      ],
    };
    const res2 = await fetch(`${proxyBase}/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'x-codex-parent-thread-id': threadId,
        'x-openai-subagent': 'review',
        'x-codex-turn-metadata': JSON.stringify({
          thread_id: subagentThreadId,
          parent_thread_id: threadId,
          subagent_kind: 'review',
        }),
      },
      body: gzipSync(Buffer.from(JSON.stringify(subPayload), 'utf8')),
    });
    assert.equal(res2.status, 200);
    const rec2Id = res2.headers.get('x-loom-record-id');
    assert.ok(rec2Id);

    // 3. Apply a proxy-side context edit to threadId, then send another zstd request:
    //    Loom must rewrite the payload and drop Content-Encoding when forwarding plain JSON.
    const editRes = await fetch(
      `${loomUrl}/api/sessions/${encodeURIComponent(threadId)}/context-edit`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ops: [],
          presetIds: ['builtin-strip-old-reasoning'],
        }),
      },
    );
    assert.equal(editRes.status, 200);
    const applyRes = await fetch(
      `${loomUrl}/api/sessions/${encodeURIComponent(threadId)}/context-edit/apply`,
      { method: 'POST' },
    );
    assert.equal(applyRes.status, 200);

    const thirdPayload = {
      model: 'gpt-5.3-codex',
      prompt_cache_key: threadId,
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'First question' }],
        },
        {
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'Old reasoning trace to strip' }],
        },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'First answer' }],
        },
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Follow-up question' }],
        },
      ],
    };
    const res3 = await fetch(`${proxyBase}/responses`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'zstd',
        session_id: threadId,
      },
      body: zstdCompressSync(Buffer.from(JSON.stringify(thirdPayload), 'utf8')),
    });
    assert.equal(res3.status, 200);
    const rec3Id = res3.headers.get('x-loom-record-id');
    assert.ok(rec3Id);
    assert.equal(seenUpstream[2]?.contentEncoding, undefined);
    const forwardedJson = JSON.parse(seenUpstream[2]?.rawBody.toString('utf8') ?? '{}') as {
      input?: Array<{ type?: string }>;
    };
    assert.equal(
      forwardedJson.input?.some((item) => item.type === 'reasoning'),
      false,
    );

    // Verify all 3 persisted records & attribution.
    const list = await waitFor(async () => {
      const res = await fetch(`${loomUrl}/api/requests`);
      const items = (await res.json()) as Array<{
        id: string;
        sessionId: string;
        client?: string;
        origin?: string;
        purpose?: string;
        parentSession?: string;
        complete?: boolean;
        contextEdit?: { changed: boolean };
      }>;
      if (items.length === 3 && items.every((item) => item.complete)) return items;
      return undefined;
    });

    const item1 = list.find((item) => item.id === rec1Id);
    const item2 = list.find((item) => item.id === rec2Id);
    const item3 = list.find((item) => item.id === rec3Id);
    assert.equal(item1?.sessionId, threadId);
    assert.equal(item1?.client, 'codex');
    assert.equal(item2?.sessionId, subagentThreadId);
    assert.equal(item2?.client, 'codex');
    assert.equal(item2?.origin, 'subagent');
    assert.equal(item2?.purpose, 'review');
    assert.equal(item2?.parentSession, threadId);
    assert.equal(item3?.sessionId, threadId);
    assert.equal(item3?.contextEdit?.changed, true);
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
