import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  type ContextAnchor,
  type ContextEditPlan,
  previewContextEdit,
  rewriteRequestPayload,
} from '../src/context-edit.ts';
import { requestContext } from '../src/protocol.ts';
import { createLoomServer } from '../src/server.ts';

function assertCountsMatch(
  preview: {
    deletedCount: number;
    modifiedCount: number;
    placeholderCount: number;
    strippedReasoningCount: number;
    unmatchedOps: number;
  },
  summary: {
    deletedCount: number;
    modifiedCount: number;
    placeholderCount: number;
    strippedReasoningCount: number;
    unmatchedOps: number;
  },
) {
  assert.equal(preview.deletedCount, summary.deletedCount);
  assert.equal(preview.modifiedCount, summary.modifiedCount);
  assert.equal(preview.placeholderCount, summary.placeholderCount);
  assert.equal(preview.strippedReasoningCount, summary.strippedReasoningCount);
  assert.equal(preview.unmatchedOps, summary.unmatchedOps);
}

function systemAnchor(messages: readonly Record<string, unknown>[]): ContextAnchor {
  const baseline = previewContextEdit(
    messages,
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const item = baseline.items.find((entry) => entry.anchor.kind === 'system');
  assert.ok(item, 'expected a system preview item');
  return item.anchor;
}

test('Chat clearing assistant text keeps tool_calls and matches preview', () => {
  const messages = [
    { role: 'system', content: 'You are helpful.' },
    { role: 'user', content: 'Run tests' },
    {
      role: 'assistant',
      content: 'I will run the tests.',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'bash', arguments: '{"cmd":"test"}' },
        },
        { id: 'call_2', type: 'function', function: { name: 'read', arguments: '{"p":"a.ts"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_1', name: 'bash', content: 'ok' },
    { role: 'tool', tool_call_id: 'call_2', name: 'read', content: 'short file' },
  ];
  const baseline = previewContextEdit(
    messages,
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const assistantAnchor = baseline.items[2]?.anchor;
  assert.ok(assistantAnchor);
  const plan: ContextEditPlan = {
    ops: [{ id: 'clear-text', op: 'replace_text', anchor: assistantAnchor, text: '' }],
    presetIds: [],
  };

  const preview = previewContextEdit(messages, plan, { baselineSource: 'latest-request' });
  const assistantItem = preview.items[2];
  assert.ok(assistantItem);
  assert.equal(assistantItem.status, 'modified');
  assert.equal(assistantItem.effectiveText, '');
  assert.equal(assistantItem.textCleared, true);
  assert.equal(assistantItem.hasToolCalls, true);
  assert.ok(assistantItem.effectiveTokens > 0);
  assert.equal(preview.items[3]?.status, 'unchanged');
  assert.equal(preview.items[4]?.status, 'unchanged');
  assert.equal(preview.deletedCount, 0);
  assert.equal(preview.modifiedCount, 1);

  const rewritten = rewriteRequestPayload({ model: 'gpt-test', messages }, plan, {
    appliedRevision: 1,
  });
  assert.equal(rewritten.changed, true);
  assertCountsMatch(preview, rewritten.summary);
  const forwarded = rewritten.payload.messages as Record<string, unknown>[];
  assert.equal(forwarded.length, messages.length);
  assert.equal(forwarded[2]?.role, 'assistant');
  assert.equal(forwarded[2]?.content, '');
  assert.equal((forwarded[2]?.tool_calls as unknown[] | undefined)?.length, 2);
  assert.equal(forwarded[3]?.role, 'tool');
  assert.equal(forwarded[3]?.tool_call_id, 'call_1');
  assert.equal(forwarded[4]?.role, 'tool');
  assert.equal(forwarded[4]?.tool_call_id, 'call_2');
});

test('Anthropic clearing system removes the field and matches preview', () => {
  const original = {
    model: 'claude-test',
    max_tokens: 100,
    system: [{ type: 'text', text: 'Be precise', cache_control: { type: 'ephemeral' } }],
    messages: [
      { role: 'user', content: 'Read this file' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking' },
          { type: 'tool_use', id: 'tu_1', name: 'read', input: { path: 'a' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'file body' }],
      },
    ],
  };
  const canonical = requestContext(original).messages as Record<string, unknown>[];
  const plan: ContextEditPlan = {
    ops: [{ id: 'clear-system', op: 'replace_text', anchor: systemAnchor(canonical), text: '' }],
    presetIds: [],
  };

  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  assert.equal(preview.items[0]?.anchor.kind, 'system');
  assert.equal(preview.items[0]?.status, 'deleted');
  assert.equal(preview.deletedCount, 1);
  assert.equal(preview.modifiedCount, 0);

  const rewritten = rewriteRequestPayload(original, plan, { appliedRevision: 1 });
  assert.equal(rewritten.changed, true);
  assertCountsMatch(preview, rewritten.summary);
  assert.equal('system' in rewritten.payload, false);
  assert.deepEqual(rewritten.payload.messages, original.messages);
  assert.notEqual(original.system, undefined, 'original payload must stay untouched');

  const deletePlan: ContextEditPlan = {
    ops: [{ id: 'delete-system', op: 'delete', anchor: systemAnchor(canonical) }],
    presetIds: [],
  };
  const deleted = rewriteRequestPayload(original, deletePlan, { appliedRevision: 1 });
  assert.equal('system' in deleted.payload, false);
  assertCountsMatch(preview, deleted.summary);
});

test('Anthropic multi-part system editing targets one part and keeps other parts and cache_control', () => {
  const original = {
    model: 'claude-test',
    max_tokens: 100,
    system: [
      { type: 'text', text: 'PART A', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'PART B' },
    ],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  };
  const canonical = requestContext(original).messages as Record<string, unknown>[];
  const anchor = systemAnchor(canonical);
  const plan: ContextEditPlan = {
    ops: [
      { id: 'part-0', op: 'replace_text', anchor, text: 'PART A2', partIndex: 0 },
      { id: 'part-1', op: 'replace_text', anchor, text: 'PART B2', partIndex: 1 },
    ],
    presetIds: [],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  assert.equal(preview.items[0]?.status, 'modified');
  assert.equal(preview.items[0]?.effectiveText, 'PART A2\nPART B2');
  assert.deepEqual(preview.items[0]?.effectiveContent, [
    { type: 'text', text: 'PART A2', cache_control: { type: 'ephemeral' } },
    { type: 'text', text: 'PART B2' },
  ]);
  const rewritten = rewriteRequestPayload(original, plan, { appliedRevision: 1 });
  assertCountsMatch(preview, rewritten.summary);
  assert.deepEqual(rewritten.payload.system, [
    { type: 'text', text: 'PART A2', cache_control: { type: 'ephemeral' } },
    { type: 'text', text: 'PART B2' },
  ]);

  const clearFirst: ContextEditPlan = {
    ops: [{ id: 'clear-part-0', op: 'replace_text', anchor, text: '', partIndex: 0 }],
    presetIds: [],
  };
  const clearPreview = previewContextEdit(canonical, clearFirst, {
    baselineSource: 'latest-request',
  });
  assert.equal(clearPreview.items[0]?.status, 'modified');
  assert.equal(clearPreview.items[0]?.effectiveText, 'PART B');
  const cleared = rewriteRequestPayload(original, clearFirst, { appliedRevision: 1 });
  assertCountsMatch(clearPreview, cleared.summary);
  assert.deepEqual(cleared.payload.system, [{ type: 'text', text: 'PART B' }]);
});

test('multi-part system/developer clear then edit keeps partIndex across Chat, Anthropic, and Responses', () => {
  const planFor = (anchor: ContextAnchor): ContextEditPlan => ({
    ops: [
      { id: 'clear-0', op: 'replace_text', anchor, text: '', partIndex: 0 },
      { id: 'edit-1', op: 'replace_text', anchor, text: 'PART B2', partIndex: 1 },
    ],
    presetIds: [],
  });
  const assertSystemRewrite = (
    original: Record<string, unknown>,
    canonical: Record<string, unknown>[],
    previewPartType: string,
    payloadPartType: string,
    payloadSystem: (payload: Record<string, unknown>) => unknown,
  ) => {
    const plan = planFor(systemAnchor(canonical));
    const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
    assert.equal(preview.items[0]?.status, 'modified');
    assert.equal(preview.items[0]?.effectiveText, 'PART B2');
    assert.deepEqual(preview.items[0]?.effectiveContent, [
      { type: previewPartType, text: '' },
      { type: previewPartType, text: 'PART B2' },
    ]);
    const rewritten = rewriteRequestPayload(original, plan, { appliedRevision: 1 });
    assertCountsMatch(preview, rewritten.summary);
    assert.deepEqual(payloadSystem(rewritten.payload), [
      { type: payloadPartType, text: 'PART B2' },
    ]);
  };

  const chat = {
    model: 'gpt-test',
    messages: [
      {
        role: 'system',
        content: [
          { type: 'text', text: 'PART A' },
          { type: 'text', text: 'PART B' },
        ],
      },
      { role: 'user', content: 'hello' },
    ],
  };
  assertSystemRewrite(
    chat,
    requestContext(chat).messages as Record<string, unknown>[],
    'text',
    'text',
    (payload) => (payload.messages as Record<string, unknown>[])[0]?.content,
  );

  const anthropic = {
    model: 'claude-test',
    max_tokens: 100,
    system: [
      { type: 'text', text: 'PART A' },
      { type: 'text', text: 'PART B' },
    ],
    messages: [{ role: 'user', content: 'hello' }],
  };
  assertSystemRewrite(
    anthropic,
    requestContext(anthropic).messages as Record<string, unknown>[],
    'text',
    'text',
    (payload) => payload.system,
  );

  const responses = {
    model: 'route',
    input: [
      {
        role: 'developer',
        content: [
          { type: 'input_text', text: 'PART A' },
          { type: 'input_text', text: 'PART B' },
        ],
      },
      { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    ],
  };
  assertSystemRewrite(
    responses,
    requestContext(responses).messages as Record<string, unknown>[],
    'text',
    'input_text',
    (payload) => (payload.input as Record<string, unknown>[])[0]?.content,
  );

  const grouped = {
    model: 'route',
    input: [
      {
        role: 'developer',
        content: [
          { type: 'input_text', text: 'PART A' },
          { type: 'input_text', text: 'PART B' },
        ],
      },
      { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Checking' }] },
      { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    ],
  };
  assertSystemRewrite(
    grouped,
    requestContext(grouped).messages as Record<string, unknown>[],
    'text',
    'input_text',
    (payload) => (payload.input as Record<string, unknown>[])[0]?.content,
  );
});

test('Responses clearing instructions removes the field and matches preview', () => {
  const original = {
    model: 'route',
    instructions: 'Be precise',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'Compare two functions' }] },
      { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{"path":"a"}' },
      { type: 'function_call_output', call_id: 'call_1', output: '{"real":"tool JSON"}' },
    ],
  };
  const canonical = requestContext(original).messages as Record<string, unknown>[];
  const plan: ContextEditPlan = {
    ops: [
      { id: 'clear-instructions', op: 'replace_text', anchor: systemAnchor(canonical), text: '' },
    ],
    presetIds: [],
  };

  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  assert.equal(preview.items[0]?.anchor.kind, 'system');
  assert.equal(preview.items[0]?.status, 'deleted');
  assert.equal(preview.deletedCount, 1);
  assert.equal(preview.modifiedCount, 0);

  const rewritten = rewriteRequestPayload(original, plan, { appliedRevision: 1 });
  assert.equal(rewritten.changed, true);
  assertCountsMatch(preview, rewritten.summary);
  assert.equal('instructions' in rewritten.payload, false);
  assert.deepEqual(rewritten.payload.input, original.input);
  assert.notEqual(original.instructions, undefined, 'original payload must stay untouched');

  const developerPayload = {
    model: 'route',
    input: [
      { role: 'developer', content: 'Follow rules' },
      { role: 'user', content: 'Hello' },
    ],
  };
  const developerMessages = [
    { role: 'system', content: 'Follow rules' },
    { role: 'user', content: 'Hello' },
  ];
  const developerPlan: ContextEditPlan = {
    ops: [
      {
        id: 'clear-developer',
        op: 'replace_text',
        anchor: systemAnchor(developerMessages),
        text: '',
      },
    ],
    presetIds: [],
  };
  const developerPreview = previewContextEdit(developerMessages, developerPlan, {
    baselineSource: 'latest-request',
  });
  const developerRewrite = rewriteRequestPayload(developerPayload, developerPlan, {
    appliedRevision: 1,
  });
  assertCountsMatch(developerPreview, developerRewrite.summary);
  assert.equal(developerRewrite.summary.deletedCount, 1);
  assert.deepEqual(developerRewrite.payload.input, [{ role: 'user', content: 'Hello' }]);
});

test('real proxy forwarding keeps Chat tool_calls and drops empty Anthropic/Responses system fields', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-context-edit-chat-system-'));
  const received = new Map<string, Record<string, unknown>[]>();
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = req.url ?? '';
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const list = received.get(path) ?? [];
      list.push(parsed);
      received.set(path, list);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (path.endsWith('/messages')) {
        res.end(
          JSON.stringify({
            type: 'message',
            role: 'assistant',
            id: 'msg-final',
            model: 'claude-actual',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 2 },
          }),
        );
      } else if (path.endsWith('/responses')) {
        res.end(
          JSON.stringify({
            object: 'response',
            id: 'resp-final',
            model: 'actual',
            status: 'completed',
            output: [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'ok' }],
              },
            ],
            usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion',
            model: 'test-model',
            choices: [
              { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 2 },
          }),
        );
      }
    });
  });
  const loom = createLoomServer({ dataDir: dir, piRoots: [] });
  try {
    await loom.ready();
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const upstreamAddress = upstream.address();
    if (!upstreamAddress || typeof upstreamAddress === 'string') throw new Error('Expected TCP');
    const upstreamBase = `http://127.0.0.1:${upstreamAddress.port}`;
    const loomBase = await new Promise<string>((resolve, reject) => {
      loom.listen(0, '127.0.0.1', () => {
        const address = loom.address();
        if (!address || typeof address === 'string') {
          reject(new Error('Expected TCP address'));
          return;
        }
        resolve(`http://127.0.0.1:${address.port}`);
      });
    });

    const waitRecord = async (recordId: string) => {
      for (let i = 0; i < 120; i++) {
        const res = await fetch(`${loomBase}/api/requests/${recordId}`);
        if (res.status === 200) {
          const data = (await res.json()) as Record<string, unknown>;
          if (data.complete === true) return data;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`Timed out waiting for record ${recordId}`);
    };

    const sendProxy = async (
      protocol: 'chat' | 'anthropic' | 'responses',
      sessionId: string,
      payload: Record<string, unknown>,
    ) => {
      const endpoint =
        protocol === 'chat'
          ? '/chat/completions'
          : protocol === 'anthropic'
            ? '/messages'
            : '/responses';
      const res = await fetch(
        `${loomBase}/proxy/${encodeURIComponent(`${upstreamBase}/v1`)}${endpoint}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-loom-session': sessionId },
          body: JSON.stringify(payload),
        },
      );
      assert.equal(res.status, 200);
      await res.text();
      return res.headers.get('x-loom-record-id') ?? '';
    };

    const editSession = async (
      sessionId: string,
      payload: Record<string, unknown>,
      pickAnchor: (
        items: Array<{ anchor: ContextAnchor; role?: string; originalText?: string }>,
      ) => ContextAnchor,
      expected: { deletedCount: number; modifiedCount: number },
    ) => {
      const recordId = await sendProxy(
        sessionId.startsWith('chat')
          ? 'chat'
          : sessionId.startsWith('anthropic')
            ? 'anthropic'
            : 'responses',
        sessionId,
        payload,
      );
      assert.ok(recordId);
      await waitRecord(recordId);
      const getRes = await fetch(
        `${loomBase}/api/sessions/${encodeURIComponent(sessionId)}/context-edit`,
      );
      assert.equal(getRes.status, 200);
      const getBody = (await getRes.json()) as {
        preview: { items: Array<{ anchor: ContextAnchor; role?: string; originalText?: string }> };
      };
      const anchor = pickAnchor(getBody.preview.items);
      const plan: ContextEditPlan = {
        ops: [{ id: 'op-clear', op: 'replace_text', anchor, text: '' }],
        presetIds: [],
      };
      const putRes = await fetch(
        `${loomBase}/api/sessions/${encodeURIComponent(sessionId)}/context-edit`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ plan }),
        },
      );
      assert.equal(putRes.status, 200);
      const putBody = (await putRes.json()) as {
        preview: {
          deletedCount: number;
          modifiedCount: number;
          placeholderCount: number;
          strippedReasoningCount: number;
          unmatchedOps: number;
        };
      };
      assert.equal(putBody.preview.deletedCount, expected.deletedCount);
      assert.equal(putBody.preview.modifiedCount, expected.modifiedCount);
      assert.equal(putBody.preview.unmatchedOps, 0);
      const applyRes = await fetch(
        `${loomBase}/api/sessions/${encodeURIComponent(sessionId)}/context-edit/apply`,
        { method: 'POST' },
      );
      assert.equal(applyRes.status, 200);
      return putBody.preview;
    };

    const proxyProtocol = (sessionId: string) =>
      sessionId.startsWith('chat')
        ? ('chat' as const)
        : sessionId.startsWith('anthropic')
          ? ('anthropic' as const)
          : ('responses' as const);

    // Chat: delete assistant text, keep independent tool_calls and tool pairing.
    const chatPayload = {
      model: 'test-model',
      stream: false,
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Run tests' },
        {
          role: 'assistant',
          content: 'I will run the tests.',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'bash', arguments: '{"cmd":"test"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', name: 'bash', content: 'ok' },
      ],
    };
    const chatSession = 'chat-edit-session';
    const chatPreview = await editSession(
      chatSession,
      chatPayload,
      (items) => {
        const item = items.find(
          (entry) => entry.role === 'assistant' && entry.originalText === 'I will run the tests.',
        );
        assert.ok(item);
        return item.anchor;
      },
      { deletedCount: 0, modifiedCount: 1 },
    );
    const chatRecordId = await sendProxy(proxyProtocol(chatSession), chatSession, chatPayload);
    await waitRecord(chatRecordId);
    const chatForwarded = (
      received.get('/v1/chat/completions')?.[1]?.messages as Record<string, unknown>[]
    )?.[2];
    assert.ok(chatForwarded);
    assert.equal(chatForwarded.content, '');
    assert.equal((chatForwarded.tool_calls as unknown[] | undefined)?.length, 1);
    const chatSent = received.get('/v1/chat/completions')?.[1]?.messages as Record<
      string,
      unknown
    >[];
    assert.equal(chatSent.length, 4);
    assert.equal(chatSent[3]?.role, 'tool');
    assert.equal(chatSent[3]?.tool_call_id, 'call_1');
    const chatDetail = (await waitRecord(chatRecordId)) as {
      forwardedSame: boolean;
      contextEdit: {
        deletedCount: number;
        modifiedCount: number;
        placeholderCount: number;
        strippedReasoningCount: number;
        unmatchedOps: number;
        changed: boolean;
      };
    };
    assert.equal(chatDetail.forwardedSame, false);
    assertCountsMatch(chatPreview, chatDetail.contextEdit);
    assert.equal(chatDetail.contextEdit.changed, true);

    // Anthropic: clear system via replace_text -> field removed, messages intact.
    const anthropicPayload = {
      model: 'claude-test',
      max_tokens: 100,
      system: 'Be precise',
      messages: [
        { role: 'user', content: 'Read this file' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_1', name: 'read', input: { path: 'a' } }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'file body' }],
        },
      ],
    };
    const anthropicSession = 'anthropic-edit-session';
    const anthropicPreview = await editSession(
      anthropicSession,
      anthropicPayload,
      (items) => {
        const item = items.find((entry) => entry.anchor.kind === 'system');
        assert.ok(item);
        return item.anchor;
      },
      { deletedCount: 1, modifiedCount: 0 },
    );
    const anthropicRecordId = await sendProxy(
      proxyProtocol(anthropicSession),
      anthropicSession,
      anthropicPayload,
    );
    await waitRecord(anthropicRecordId);
    const anthropicForwarded = received.get('/v1/messages')?.[1];
    assert.ok(anthropicForwarded);
    assert.equal('system' in anthropicForwarded, false);
    assert.deepEqual(anthropicForwarded.messages, anthropicPayload.messages);
    const anthropicDetail = (await waitRecord(anthropicRecordId)) as {
      forwardedSame: boolean;
      contextEdit: {
        deletedCount: number;
        modifiedCount: number;
        placeholderCount: number;
        strippedReasoningCount: number;
        unmatchedOps: number;
        changed: boolean;
      };
    };
    assert.equal(anthropicDetail.forwardedSame, false);
    assertCountsMatch(anthropicPreview, anthropicDetail.contextEdit);
    assert.equal(anthropicDetail.contextEdit.changed, true);

    // Responses: clear instructions via replace_text -> field removed, input items intact.
    const responsesPayload = {
      model: 'route',
      stream: false,
      instructions: 'Be precise',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'Compare two functions' }] },
        { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{"path":"a"}' },
        { type: 'function_call_output', call_id: 'call_1', output: '{"real":"tool JSON"}' },
      ],
    };
    const responsesSession = 'responses-edit-session';
    const responsesPreview = await editSession(
      responsesSession,
      responsesPayload,
      (items) => {
        const item = items.find((entry) => entry.anchor.kind === 'system');
        assert.ok(item);
        return item.anchor;
      },
      { deletedCount: 1, modifiedCount: 0 },
    );
    const responsesRecordId = await sendProxy(
      proxyProtocol(responsesSession),
      responsesSession,
      responsesPayload,
    );
    await waitRecord(responsesRecordId);
    const responsesForwarded = received.get('/v1/responses')?.[1];
    assert.ok(responsesForwarded);
    assert.equal('instructions' in responsesForwarded, false);
    assert.deepEqual(responsesForwarded.input, responsesPayload.input);
    const responsesDetail = (await waitRecord(responsesRecordId)) as {
      forwardedSame: boolean;
      contextEdit: {
        deletedCount: number;
        modifiedCount: number;
        placeholderCount: number;
        strippedReasoningCount: number;
        unmatchedOps: number;
        changed: boolean;
      };
    };
    assert.equal(responsesDetail.forwardedSame, false);
    assertCountsMatch(responsesPreview, responsesDetail.contextEdit);
    assert.equal(responsesDetail.contextEdit.changed, true);
  } finally {
    loom.closeAllConnections();
    await new Promise<void>((resolve) => loom.close(() => resolve()));
    await loom.shutdown(5000);
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
