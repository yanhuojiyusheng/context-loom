import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { sanitizeRequestForStorage } from '../src/dsh-wire.ts';
import { requestContext } from '../src/protocol.ts';
import { compareRequestText } from '../src/request-diff.ts';
import { createLoomServer } from '../src/server.ts';
import { requestTokens } from '../src/tokens.ts';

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

async function waitForRecordState(
  base: string,
  id: string,
  expectedState = 'complete',
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus: number | undefined;
  let lastState: unknown;
  while (Date.now() < deadline) {
    const res = await fetch(`${base}/api/requests/${id}`);
    lastStatus = res.status;
    if (res.ok) {
      const detail = (await res.json()) as Record<string, unknown>;
      lastState = detail.state;
      if (detail.state === expectedState) return detail;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `Record ${id} did not reach state ${expectedState} within ${timeoutMs}ms (last status=${lastStatus}, state=${String(lastState)})`,
  );
}

type HomeRow = {
  sessionId: string;
  client?: string;
  origin?: string;
  parentSession?: string | null;
};

async function waitForHomeSummary<T>(
  url: string,
  match: (body: { rows: HomeRow[]; pending?: number; total?: number }) => T | undefined,
  description: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastBody: { rows?: HomeRow[]; pending?: number; total?: number } | undefined;
  while (Date.now() < deadline) {
    const res = await fetch(url);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { rows: HomeRow[]; pending?: number; total?: number };
    lastBody = body;
    const matched = match(body);
    if (matched !== undefined) return matched;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${description} (rows=${JSON.stringify(
      lastBody?.rows?.map((entry) => entry.sessionId) ?? [],
    )}, pending=${String(lastBody?.pending)})`,
  );
}

test('DSH proxy forwards diagnostic headers, preserves wire dsh_session_log, and stores compact stub', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-dsh-compat-'));
  let receivedBody: Record<string, unknown> | undefined;
  let receivedHeaders: Record<string, string | string[] | undefined> | undefined;

  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    receivedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    receivedHeaders = { ...req.headers };
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'x-ds-trace-id': 'trace-abc-123',
      'x-ds-request-id': 'req-xyz-456',
      'x-deepseek-request-id': 'ds-req-789',
      'x-request-id': 'gw-req-000',
      'request-id': 'std-req-111',
      'set-cookie': 'session=should-be-dropped',
    });
    res.end(
      [
        'event: message_start',
        'data: {"type":"message_start","message":{"id":"msg_dsh_1","type":"message","role":"assistant","model":"deepseek-flash","content":[],"usage":{"input_tokens":120,"output_tokens":0,"cache_read_input_tokens":80}}}',
        '',
        'event: content_block_start',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello from DSH"}}',
        '',
        'event: content_block_stop',
        'data: {"type":"content_block_stop","index":0}',
        '',
        'event: message_delta',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}',
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
      ].join('\n'),
    );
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

    const largeEvents = Array.from({ length: 40 }, (_, seq) => ({
      type: 'user/message',
      seq,
      time: 1780000000000 + seq,
      data: { text: `event-${seq}-${'x'.repeat(256)}` },
    }));
    const dshPayload = {
      model: 'deepseek-flash',
      max_tokens: 4096,
      stream: true,
      system: 'You are DSH.',
      tools: [
        {
          name: 'bash',
          description: 'Run shell commands',
          defer_loading: true,
          input_schema: { type: 'object', properties: { command: { type: 'string' } } },
        },
      ],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect this image' },
            { type: 'image', source: { type: 'file', file_id: 'file_dsh_01' } },
          ],
        },
        {
          role: 'system',
          content: [
            { type: 'tool_addition', name: 'bash' },
            { type: 'tool_removal', name: 'legacy_tool' },
          ],
        },
      ],
      dsh_plugin_packages: {
        version: 1,
        packages: [{ name: 'context-loom', version: '0.1.5' }],
      },
      dsh_session_log: {
        version: 1,
        sessionFormatVersion: 2,
        session: { version: 2, id: 'dsh-sess-1', createdAt: 1780000000000 },
        afterSeq: -1,
        throughSeq: 39,
        events: largeEvents,
      },
    };

    const proxyUrl = `${loomBase}/proxy/${encodeURIComponent(`${upstreamBase}/anthropic/v1`)}/messages`;
    const response = await fetch(proxyUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-dsh-auth-token': 'secret-account-token',
        'x-deepseek-harness-session-id': 'dsh-sess-1',
        'x-deepseek-harness-user-id': 'anon-user-1',
        'x-loom-client': 'dsh',
        'x-loom-session': 'dsh-sess-1',
        'x-loom-provider': 'deepseek-account',
        'x-loom-cwd': encodeURIComponent('/tmp/dsh-workspace'),
        'x-loom-session-name': encodeURIComponent('DSH test session'),
        'x-loom-purpose': 'compaction',
        'x-loom-origin': 'subagent',
        'x-loom-parent-session': 'dsh-parent-0',
      },
      body: JSON.stringify(dshPayload),
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-ds-trace-id'), 'trace-abc-123');
    assert.equal(response.headers.get('x-ds-request-id'), 'req-xyz-456');
    assert.equal(response.headers.get('x-deepseek-request-id'), 'ds-req-789');
    assert.equal(response.headers.get('x-request-id'), 'gw-req-000');
    assert.equal(response.headers.get('request-id'), 'std-req-111');
    assert.equal(response.headers.get('set-cookie'), null);

    const recordId = response.headers.get('x-loom-record-id');
    assert.ok(recordId);
    const sseText = await response.text();
    assert.match(sseText, /Hello from DSH/);

    // Upstream received exact unmodified dsh_session_log, auth headers, and DSH headers, without x-loom-* headers.
    assert.ok(receivedBody);
    assert.deepEqual(receivedBody.dsh_session_log, dshPayload.dsh_session_log);
    assert.deepEqual(receivedBody.dsh_plugin_packages, dshPayload.dsh_plugin_packages);
    assert.equal(receivedHeaders?.['x-dsh-auth-token'], 'secret-account-token');
    assert.equal(receivedHeaders?.['x-deepseek-harness-session-id'], 'dsh-sess-1');
    assert.equal(receivedHeaders?.['x-loom-client'], undefined);
    assert.equal(receivedHeaders?.['x-loom-session'], undefined);

    // Stored record keeps metadata and compacts dsh_session_log into a lightweight stub.
    const detail = await waitForRecordState(loomBase, recordId);
    assert.equal(detail.client, 'dsh');
    assert.equal(detail.purpose, 'compaction');
    assert.equal(detail.origin, 'subagent');
    assert.equal(detail.parentSession, 'dsh-parent-0');
    assert.equal(detail.sessionName, 'DSH test session');
    const storedRequest = detail.request as Record<string, unknown>;
    const logStub = storedRequest.dsh_session_log as Record<string, unknown>;
    assert.equal(logStub.__loomOmitted, 'dsh_session_log');
    assert.equal(logStub.afterSeq, -1);
    assert.equal(logStub.throughSeq, 39);
    assert.equal(logStub.eventCount, 40);
    assert.equal(typeof logStub.approxBytes, 'number');
    assert.ok((logStub.approxBytes as number) > 10_000);
    assert.equal('events' in logStub, false);

    // Home index carries client/origin and matches subagent quick filter once warmed.
    const row = await waitForHomeSummary(
      `${loomBase}/api/home/sessions?format=summary&filter=subagent`,
      (home) => home.rows.find((entry) => entry.sessionId === 'dsh-sess-1'),
      'DSH subagent session under subagent quick filter',
    );
    assert.equal(row.client, 'dsh');
    assert.equal(row.origin, 'subagent');
    assert.equal(row.parentSession, 'dsh-parent-0');

    // Session records endpoint does not ask PiSync to prioritize a DSH session.
    const sessionState = await storage.sessionRecordPage('dsh-sess-1');
    assert.equal(sessionState.prioritizeHistory, false);

    // Send a Pi request and a generic proxy request to verify backend agent filtering & scoped delete.
    const piRes = await fetch(`${loomBase}/proxy/${encodeURIComponent(upstreamBase)}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-loom-session': 'pi-sess-1',
        'x-loom-client': 'pi',
      },
      body: JSON.stringify({
        model: 'deepseek-flash',
        max_tokens: 16,
        stream: true,
        messages: [{ role: 'user', content: 'Hello from Pi' }],
      }),
    });
    assert.equal(piRes.status, 200);
    const piRecordId = piRes.headers.get('x-loom-record-id');
    assert.ok(piRecordId);
    await piRes.text();

    const proxyRes = await fetch(
      `${loomBase}/proxy/${encodeURIComponent(upstreamBase)}/v1/messages`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-loom-session': 'proxy-sess-1',
        },
        body: JSON.stringify({
          model: 'deepseek-flash',
          max_tokens: 16,
          stream: true,
          messages: [{ role: 'user', content: 'Hello from curl' }],
        }),
      },
    );
    assert.equal(proxyRes.status, 200);
    const proxyRecordId = proxyRes.headers.get('x-loom-record-id');
    assert.ok(proxyRecordId);
    await proxyRes.text();

    // Wait for both proxy writes to commit before polling Home cache warming, avoiding
    // unnecessary SQLITE_BUSY backoff between main writes and the background home worker.
    await waitForRecordState(loomBase, piRecordId);
    await waitForRecordState(loomBase, proxyRecordId);

    await waitForHomeSummary(
      `${loomBase}/api/home/sessions?format=summary`,
      (all) =>
        all.rows.some((r) => r.sessionId === 'pi-sess-1') &&
        all.rows.some((r) => r.sessionId === 'proxy-sess-1')
          ? true
          : undefined,
      'pi-sess-1 and proxy-sess-1 in Home summary',
    );

    const dshOnly = (await (
      await fetch(`${loomBase}/api/home/sessions?format=summary&agent=dsh`)
    ).json()) as { rows: HomeRow[]; total: number };
    assert.deepEqual(
      dshOnly.rows.map((r) => r.sessionId),
      ['dsh-sess-1'],
    );
    const piOnly = (await (
      await fetch(`${loomBase}/api/home/sessions?format=summary&agent=pi`)
    ).json()) as { rows: HomeRow[]; total: number };
    assert.deepEqual(
      piOnly.rows.map((r) => r.sessionId),
      ['pi-sess-1'],
    );
    const proxyOnly = (await (
      await fetch(`${loomBase}/api/home/sessions?format=summary&agent=proxy`)
    ).json()) as { rows: HomeRow[]; total: number };
    assert.deepEqual(
      proxyOnly.rows.map((r) => r.sessionId),
      ['proxy-sess-1'],
    );

    const invalidAgentRes = await fetch(`${loomBase}/api/home/sessions?format=summary&agent=bogus`);
    assert.equal(invalidAgentRes.status, 400);

    // Scoped allMatching delete with agent=dsh removes only DSH sessions.
    const deleteDshRes = await fetch(`${loomBase}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allMatching: true, agent: 'dsh' }),
    });
    assert.equal(deleteDshRes.status, 200);
    const remaining = (await (
      await fetch(`${loomBase}/api/home/sessions?format=summary`)
    ).json()) as { rows: HomeRow[] };
    assert.deepEqual(remaining.rows.map((r) => r.sessionId).sort(), ['pi-sess-1', 'proxy-sess-1']);
  } finally {
    await close(loom);
    await close(upstream);
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('DSH wire extension stripping, request diff filtering, and Anthropic block handling', () => {
  const plain = { model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(sanitizeRequestForStorage(plain), plain);

  const changes = compareRequestText(
    [
      ['model', 'value', 'deepseek-flash'],
      ['dsh_session_log', 'value', { afterSeq: -1, throughSeq: 1 }],
      ['dsh_plugin_packages', 'value', { version: 1, packages: [{ name: 'a' }] }],
      ['messages', 'value', [{ role: 'user', content: 'hi' }]],
    ],
    [
      ['model', 'value', 'deepseek-flash'],
      ['dsh_session_log', 'value', { afterSeq: 1, throughSeq: 5 }],
      ['dsh_plugin_packages', 'value', { version: 1, packages: [{ name: 'b' }] }],
      ['messages', 'value', [{ role: 'user', content: 'hi' }]],
    ],
    () => undefined,
  );
  assert.deepEqual(changes, []);

  const normalized = requestContext({
    model: 'deepseek-flash',
    system: 'Base system',
    tools: [
      {
        name: 'bash',
        description: 'Run shell',
        defer_loading: true,
        input_schema: { type: 'object', properties: {} },
      },
    ],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Look at this' },
          { type: 'image', source: { type: 'file', file_id: 'file_01' } },
        ],
      },
      {
        role: 'system',
        content: [
          { type: 'tool_addition', name: 'bash' },
          { type: 'tool_removal', name: 'old_tool' },
        ],
      },
    ],
  });
  const tokens = requestTokens(normalized, 'deepseek-flash');
  assert.ok(tokens.estimated > 0);
  assert.deepEqual(tokens.unknownImages, ['messages[1].content[1]']);
  const tools = normalized.tools as Array<{ function?: { defer_loading?: boolean } }>;
  assert.equal(tools[0]?.function?.defer_loading, true);
});
