import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import {
  HERMES_AUTH_NONCE_HEADER,
  HERMES_AUTH_SIGNATURE_HEADER,
  HERMES_RESPONSE_AUTH_HEADER,
  signHermesHandshake,
  signHermesRequest,
  signHermesResponse,
} from '../src/hermes-auth.ts';
import { createLoomServer } from '../src/server.ts';
import { hermesRecordId, normalizeHermesUsage } from '../src/server-hermes-routes.ts';

async function signedHermesPost(
  loomBase: string,
  path: '/api/agents/hermes/rewrite' | '/api/agents/hermes/ingest',
  token: string,
  payload: unknown,
): Promise<{ res: Response; raw: Buffer }> {
  const nonce = randomBytes(16).toString('hex');
  const body = JSON.stringify(payload);
  const sig = signHermesRequest(token, 'POST', path, nonce, body);
  const res = await fetch(`${loomBase}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [HERMES_AUTH_NONCE_HEADER]: nonce,
      [HERMES_AUTH_SIGNATURE_HEADER]: sig,
    },
    body,
  });
  const raw = Buffer.from(await res.arrayBuffer());
  const respSig = res.headers.get(HERMES_RESPONSE_AUTH_HEADER);
  if (res.status !== 401 && res.status !== 503) {
    assert.equal(respSig, signHermesResponse(token, path, nonce, raw));
  }
  return { res, raw };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if ('shutdown' in server && typeof server.shutdown === 'function') await server.shutdown();
}

async function waitFor<T>(
  fn: () => Promise<T | undefined>,
  description: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result !== undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

test('normalizeHermesUsage maps Hermes CanonicalUsage into OpenAI-compatible total prompt tokens', () => {
  const normalized = normalizeHermesUsage({
    input_tokens: 1_000,
    output_tokens: 250,
    cache_read_tokens: 4_000,
    cache_write_tokens: 500,
    reasoning_tokens: 120,
  });
  assert.deepEqual(normalized, {
    prompt_tokens: 5_500,
    completion_tokens: 250,
    total_tokens: 5_750,
    prompt_tokens_details: {
      cached_tokens: 4_000,
      cache_write_tokens: 500,
    },
    cached_tokens: 4_000,
    cache_write_tokens: 500,
    completion_tokens_details: {
      reasoning_tokens: 120,
    },
  });

  // Explicit prompt_tokens from provider/hook takes precedence without double-adding cache tokens.
  const withPrompt = normalizeHermesUsage({
    prompt_tokens: 5_500,
    input_tokens: 1_000,
    output_tokens: 250,
    cache_read_tokens: 4_000,
    cache_write_tokens: 500,
    total_tokens: 5_750,
  });
  assert.equal(withPrompt?.prompt_tokens, 5_500);
  assert.equal(withPrompt?.total_tokens, 5_750);
  assert.equal(normalizeHermesUsage(null), null);
  assert.equal(normalizeHermesUsage({}), null);

  assert.equal(hermesRecordId('sess-1', 'req-1'), hermesRecordId('sess-1', 'req-1'));
  assert.notEqual(hermesRecordId('sess-1', 'req-1'), hermesRecordId('sess-1', 'req-2'));
});

test('Hermes rewrite and ingest endpoints support context editing, subagent/aux attribution, and Home agent filtering', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-hermes-routes-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const loom = createLoomServer({
    storage,
    dataDir: dir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
  });

  try {
    await storage.waitUntilReady();
    const loomBase = await listen(loom);
    const token = loom.hermesAuthToken;

    // Status advertises hermes-ingest-v1 and hermes-auth-v1 capabilities.
    const statusRes = await fetch(`${loomBase}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as { capabilities: string[] };
    assert.ok(statusBody.capabilities.includes('hermes-ingest-v1'));
    assert.ok(statusBody.capabilities.includes('hermes-auth-v1'));

    // 0. Handshake proves possession of token; unauthenticated rewrite/ingest are rejected with 401.
    const clientNonce = randomBytes(16).toString('hex');
    const hsRes = await fetch(`${loomBase}/api/agents/hermes/handshake`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientNonce }),
    });
    assert.equal(hsRes.status, 200);
    const hsBody = (await hsRes.json()) as {
      service: string;
      protocolVersion: number;
      serverNonce: string;
      proof: string;
    };
    assert.equal(hsBody.service, 'context-loom');
    assert.equal(hsBody.protocolVersion, 1);
    assert.equal(hsBody.proof, signHermesHandshake(token, clientNonce, hsBody.serverNonce));

    const unauthRewrite = await fetch(`${loomBase}/api/agents/hermes/rewrite`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'hermes-unauth',
        request: { model: 'gpt-4o', messages: [{ role: 'user', content: 'blocked' }] },
      }),
    });
    assert.equal(unauthRewrite.status, 401);

    const unauthIngest = await fetch(`${loomBase}/api/agents/hermes/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'hermes-unauth',
        request: { model: 'gpt-4o', messages: [{ role: 'user', content: 'blocked' }] },
      }),
    });
    assert.equal(unauthIngest.status, 401);

    // 1. Rewrite returns unchanged when no edit rules are configured.
    const initialRequest = {
      model: 'deepseek/deepseek-chat',
      messages: [
        { role: 'system', content: 'You are Hermes.' },
        { role: 'user', content: 'First message' },
        { role: 'assistant', content: 'First answer', reasoning_content: 'old hidden thought' },
        { role: 'user', content: 'Second question' },
        { role: 'assistant', content: 'Second answer', reasoning_content: 'recent thought' },
        { role: 'user', content: 'Third question' },
      ],
    };
    const { res: rewriteNoop, raw: rewriteNoopRaw } = await signedHermesPost(
      loomBase,
      '/api/agents/hermes/rewrite',
      token,
      {
        sessionId: 'hermes-sess-1',
        apiRequestId: 'req-1',
        request: initialRequest,
      },
    );
    assert.equal(rewriteNoop.status, 200);
    assert.deepEqual(JSON.parse(rewriteNoopRaw.toString('utf8')), { changed: false });

    // 2. Ingest the first Hermes turn.
    const { res: ingest1Res, raw: ingest1Raw } = await signedHermesPost(
      loomBase,
      '/api/agents/hermes/ingest',
      token,
      {
        sessionId: 'hermes-sess-1',
        apiRequestId: 'req-1',
        provider: 'openrouter',
        apiMode: 'chat_completions',
        model: 'deepseek/deepseek-chat',
        cwd: '/tmp/hermes-workspace',
        sessionName: 'Hermes test session',
        request: initialRequest,
        response: {
          model: 'deepseek/deepseek-chat',
          responseId: 'resp-hermes-1',
          messages: [
            {
              role: 'assistant',
              content: 'Here is the answer.',
              reasoning: 'Step-by-step reasoning',
            },
          ],
          usage: {
            input_tokens: 1_200,
            output_tokens: 300,
            cache_read_tokens: 800,
            cache_write_tokens: 0,
            reasoning_tokens: 90,
          },
          complete: true,
        },
      },
    );
    assert.equal(ingest1Res.status, 202);
    const ingest1 = JSON.parse(ingest1Raw.toString('utf8')) as {
      ok: boolean;
      id: string;
      accepted: boolean;
    };
    assert.equal(ingest1.ok, true);
    assert.equal(ingest1.accepted, true);

    const detail1 = await waitFor(async () => {
      const res = await fetch(`${loomBase}/api/requests/${ingest1.id}`);
      if (!res.ok) return undefined;
      const body = (await res.json()) as Record<string, unknown>;
      return body.state === 'complete' ? body : undefined;
    }, 'first Hermes record completion');

    assert.equal(detail1.client, 'hermes');
    assert.equal(detail1.source, 'hermes-sdk');
    assert.equal(detail1.sessionName, 'Hermes test session');
    assert.equal(detail1.cwd, '/tmp/hermes-workspace');
    assert.equal(detail1.forwardedSame, true);
    const usage1 = detail1.usage as Record<string, unknown>;
    assert.equal(usage1.prompt_tokens, 2_000);
    assert.equal(usage1.completion_tokens, 300);
    assert.equal(usage1.cached_tokens, 800);
    const resp1 = detail1.response as { messages: Array<Record<string, unknown>> };
    assert.equal(resp1.messages[0]?.content, 'Here is the answer.');
    assert.equal(resp1.messages[0]?.reasoning_content, 'Step-by-step reasoning');

    // 3. Configure and apply a context edit (strip old reasoning preset) for hermes-sess-1.
    const editRes = await fetch(`${loomBase}/api/sessions/hermes-sess-1/context-edit`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ops: [],
        presetIds: ['builtin-strip-old-reasoning'],
      }),
    });
    assert.equal(editRes.status, 200);
    const applyRes = await fetch(`${loomBase}/api/sessions/hermes-sess-1/context-edit/apply`, {
      method: 'POST',
    });
    assert.equal(applyRes.status, 200);

    // 4. Rewrite now strips reasoning_content from the historical assistant turn without mutating originalRequest.
    const { res: rewriteAppliedRes, raw: rewriteAppliedRaw } = await signedHermesPost(
      loomBase,
      '/api/agents/hermes/rewrite',
      token,
      {
        sessionId: 'hermes-sess-1',
        apiRequestId: 'req-2',
        request: initialRequest,
      },
    );
    assert.equal(rewriteAppliedRes.status, 200);
    const rewriteApplied = JSON.parse(rewriteAppliedRaw.toString('utf8')) as {
      changed: boolean;
      request?: { messages: Array<Record<string, unknown>> };
      summary?: { strippedReasoningCount: number; changed: boolean };
    };
    assert.equal(rewriteApplied.changed, true);
    assert.equal(rewriteApplied.summary?.strippedReasoningCount, 2);
    assert.equal(rewriteApplied.request?.messages[2]?.reasoning_content, undefined);
    assert.equal(rewriteApplied.request?.messages[4]?.reasoning_content, undefined);

    // 5. Ingest edited turn preserving original vs forwarded diff, plus stripping sensitive transport keys.
    const { res: ingest2Res, raw: ingest2Raw } = await signedHermesPost(
      loomBase,
      '/api/agents/hermes/ingest',
      token,
      {
        sessionId: 'hermes-sess-1',
        apiRequestId: 'req-2',
        provider: 'openrouter',
        apiMode: 'chat_completions',
        model: 'deepseek/deepseek-chat',
        request: {
          ...initialRequest,
          extra_headers: { authorization: 'Bearer sk-should-never-be-stored' },
          api_key: 'sk-secret-key',
        },
        forwardedRequest: {
          ...rewriteApplied.request,
          headers: { 'x-api-key': 'sk-another-secret' },
        },
        contextEdit: rewriteApplied.summary,
        response: {
          model: 'deepseek/deepseek-chat',
          messages: [{ role: 'assistant', content: 'Edited turn reply' }],
          usage: { input_tokens: 900, output_tokens: 100 },
          complete: true,
        },
      },
    );
    assert.equal(ingest2Res.status, 202);
    const ingest2 = JSON.parse(ingest2Raw.toString('utf8')) as { id: string };

    const detail2 = await waitFor(async () => {
      const res = await fetch(`${loomBase}/api/requests/${ingest2.id}`);
      if (!res.ok) return undefined;
      const body = (await res.json()) as Record<string, unknown>;
      return body.state === 'complete' ? body : undefined;
    }, 'second Hermes record completion');
    assert.equal(detail2.forwardedSame, false);
    assert.equal(
      (detail2.contextEdit as { strippedReasoningCount?: number } | undefined)
        ?.strippedReasoningCount,
      2,
    );
    const detail2Text = JSON.stringify(detail2);
    assert.doesNotMatch(detail2Text, /sk-should-never-be-stored/);
    assert.doesNotMatch(detail2Text, /sk-secret-key/);
    assert.doesNotMatch(detail2Text, /sk-another-secret/);

    // Subagent record with origin/parentSession + auxiliary purpose.
    const { res: subagentIngestRes, raw: subagentIngestRaw } = await signedHermesPost(
      loomBase,
      '/api/agents/hermes/ingest',
      token,
      {
        sessionId: 'hermes-child-1',
        apiRequestId: 'req-sub-1',
        provider: 'anthropic',
        apiMode: 'anthropic_messages',
        model: 'claude-sonnet-4-5',
        origin: 'subagent',
        parentSession: 'hermes-sess-1',
        purpose: 'delegation',
        request: {
          model: 'claude-sonnet-4-5',
          system: 'Subagent system prompt',
          messages: [{ role: 'user', content: 'Audit storage module' }],
        },
        response: {
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'assistant', content: 'Audit complete.' }],
          usage: { input_tokens: 500, output_tokens: 120, cache_read_tokens: 100 },
          complete: true,
        },
      },
    );
    assert.equal(subagentIngestRes.status, 202);
    const subagentIngest = JSON.parse(subagentIngestRaw.toString('utf8')) as { id: string };
    await waitFor(async () => {
      const res = await fetch(`${loomBase}/api/requests/${subagentIngest.id}`);
      if (!res.ok) return undefined;
      const body = (await res.json()) as Record<string, unknown>;
      return body.state === 'complete' ? body : undefined;
    }, 'Hermes subagent record completion');

    // Home summary lists both under agent=hermes and finds child under filter=subagent.
    const hermesRows = await waitFor(async () => {
      const res = await fetch(`${loomBase}/api/home/sessions?format=summary&agent=hermes`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        rows: Array<{
          sessionId: string;
          client?: string;
          origin?: string;
          parentSession?: string | null;
        }>;
      };
      return body.rows.length === 2 ? body.rows : undefined;
    }, 'both Hermes sessions in Home summary');
    assert.deepEqual(hermesRows.map((row) => row.sessionId).sort(), [
      'hermes-child-1',
      'hermes-sess-1',
    ]);
    assert.ok(hermesRows.every((row) => row.client === 'hermes'));

    const subagentRes = await fetch(
      `${loomBase}/api/home/sessions?format=summary&agent=hermes&filter=subagent`,
    );
    assert.equal(subagentRes.status, 200);
    const subagentBody = (await subagentRes.json()) as {
      rows: Array<{ sessionId: string; parentSession?: string | null }>;
    };
    assert.deepEqual(
      subagentBody.rows.map((row) => row.sessionId),
      ['hermes-child-1'],
    );
    assert.equal(subagentBody.rows[0]?.parentSession, 'hermes-sess-1');

    // Session page does not ask PiSync to prioritize Hermes sessions.
    const page = await storage.sessionRecordPage('hermes-sess-1');
    assert.equal(page.prioritizeHistory, false);

    // Invalid payloads are rejected cleanly with 400.
    const { res: badRewrite } = await signedHermesPost(
      loomBase,
      '/api/agents/hermes/rewrite',
      token,
      { sessionId: '', request: {} },
    );
    assert.equal(badRewrite.status, 400);
  } finally {
    await close(loom);
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('proxy accepts Hermes SDK local routing headers (x-loom-session-id / x-context-loom-*) and strips them upstream', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-hermes-proxy-headers-'));
  let seenHeaders: Record<string, string | string[] | undefined> | undefined;
  const upstream = createServer((req, res) => {
    seenHeaders = { ...req.headers };
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-hermes-proxy',
          object: 'chat.completion',
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Proxied Hermes reply' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        }),
      );
    });
  });

  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const loom = createLoomServer({
    storage,
    dataDir: dir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
  });

  try {
    await storage.waitUntilReady();
    const upstreamBase = await listen(upstream);
    const loomBase = await listen(loom);

    const res = await fetch(
      `${loomBase}/proxy/@hermes/${encodeURIComponent(`${upstreamBase}/v1`)}/chat/completions`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-context-loom-client': 'hermes',
          'x-context-loom-session-id': 'hermes-proxied-sess',
          'x-context-loom-turn-id': 'turn-1',
          'x-context-loom-request-id': 'hermes-req-42',
          'x-hermes-request-id': 'hermes-req-42',
        },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'Hello via tagged proxy' }],
        }),
      },
    );
    assert.equal(res.status, 200);
    const recordId = res.headers.get('x-loom-record-id');
    assert.ok(recordId);
    await res.text();

    assert.equal(seenHeaders?.['x-context-loom-client'], undefined);
    assert.equal(seenHeaders?.['x-context-loom-session-id'], undefined);
    assert.equal(seenHeaders?.['x-context-loom-turn-id'], undefined);
    assert.equal(seenHeaders?.['x-context-loom-request-id'], undefined);
    assert.equal(seenHeaders?.['x-hermes-request-id'], undefined);

    const detail = await waitFor(async () => {
      const detailRes = await fetch(`${loomBase}/api/requests/${recordId}`);
      if (!detailRes.ok) return undefined;
      const body = (await detailRes.json()) as Record<string, unknown>;
      return body.state === 'complete' ? body : undefined;
    }, 'proxied Hermes record');
    assert.equal(detail.client, 'hermes');
    assert.equal(detail.sessionId, 'hermes-proxied-sess');
    assert.equal(detail.hermesRequestId, 'hermes-req-42');
  } finally {
    await close(loom);
    await close(upstream);
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
