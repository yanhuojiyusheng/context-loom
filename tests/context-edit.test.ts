import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  builtinContextPresets,
  type ContextAnchor,
  type ContextEditPlan,
  defaultLoomSettings,
  extractVisibleText,
  hashCanonicalText,
  previewContextEdit,
  rewriteRequestPayload,
} from '../src/context-edit.ts';
import { requestContext, restoreResponsesMessageSemantics } from '../src/protocol.ts';
import { isResponsesReasoningMessage, responsesRequest } from '../src/responses.ts';
import { createLoomServer } from '../src/server.ts';

async function listen(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  return `http://127.0.0.1:${address.port}`;
}

function anthropicMessages(payload: Record<string, unknown>): Record<string, unknown>[] {
  return requestContext(payload).messages as Record<string, unknown>[];
}

function assertCountsMatch(
  preview: {
    deletedCount: number;
    modifiedCount: number;
    placeholderCount: number;
    strippedReasoningCount: number;
  },
  summary: {
    deletedCount: number;
    modifiedCount: number;
    placeholderCount: number;
    strippedReasoningCount: number;
  },
) {
  assert.equal(preview.deletedCount, summary.deletedCount);
  assert.equal(preview.modifiedCount, summary.modifiedCount);
  assert.equal(preview.placeholderCount, summary.placeholderCount);
  assert.equal(preview.strippedReasoningCount, summary.strippedReasoningCount);
}

test('builtin presets and the default placeholder use English labels', () => {
  assert.equal(
    defaultLoomSettings().edit.toolPlaceholderTemplate,
    '[Tool output omitted by Context Loom: {name}, ~{tokens} tokens]',
  );
  const presets = builtinContextPresets();
  assert.equal(presets[0]?.name, 'Slim old tool outputs');
  assert.match(presets[0]?.description ?? '', /Replace tool outputs older than the last 2 turns/);
  assert.equal(presets[1]?.name, 'Strip old reasoning blocks');
  assert.match(
    presets[1]?.description ?? '',
    /Remove assistant reasoning outside the most recent turn/,
  );
});

test('OpenAI Chat Completions rewriter handles placeholder, paired tool deletion, replace, strip reasoning, insert and preset keep', () => {
  const bigOutput = 'error stack trace line '.repeat(450);
  const payload = {
    model: 'gpt-test',
    messages: [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Run tests' },
      {
        role: 'assistant',
        reasoning_content: 'Let me run bash.',
        content: '',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'bash', arguments: '{"cmd":"test"}' },
          },
          { id: 'call_2', type: 'function', function: { name: 'read', arguments: '{"p":"a.ts"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', name: 'bash', content: bigOutput },
      { role: 'tool', tool_call_id: 'call_2', name: 'read', content: 'short file' },
      { role: 'user', content: 'Turn 2 question' },
      { role: 'assistant', content: 'Turn 2 answer' },
      { role: 'user', content: 'Turn 3 question' },
    ],
  };

  // 1. Preset slims old large tool output, while manual `keep` on call_1 can exempt it.
  const presetOnly = rewriteRequestPayload(
    payload,
    { ops: [], presetIds: ['builtin-slim-old-tools', 'builtin-strip-old-reasoning'] },
    { appliedRevision: 1, settings: defaultLoomSettings(), presets: builtinContextPresets() },
  );
  assert.equal(presetOnly.changed, true);
  assert.equal(presetOnly.summary.placeholderCount, 1);
  assert.equal(presetOnly.summary.strippedReasoningCount, 1);
  const presetMsgs = presetOnly.payload.messages as Record<string, unknown>[];
  assert.match(
    String(presetMsgs[3]?.content),
    /\[Tool output omitted by Context Loom: bash, ~[\d,]+ tokens\]/,
  );
  assert.equal(presetMsgs[4]?.content, 'short file');
  assert.equal(presetMsgs[2]?.reasoning_content, undefined);

  // Manual `keep` overrides preset on call_1.
  const withKeep = rewriteRequestPayload(
    payload,
    {
      ops: [{ id: 'k1', op: 'keep', anchor: { kind: 'tool_result', callId: 'call_1' } }],
      presetIds: ['builtin-slim-old-tools'],
    },
    { appliedRevision: 2 },
  );
  assert.equal(withKeep.changed, false);

  // 2. Deleting tool_result call_2 removes ONLY call_2 from assistant.tool_calls (preserving call_1!),
  // replacing user text, and appending a tail note.
  const plan: ContextEditPlan = {
    ops: [
      { id: 'd1', op: 'delete', anchor: { kind: 'tool_result', callId: 'call_2' } },
      {
        id: 'r1',
        op: 'replace_text',
        anchor: {
          kind: 'message',
          role: 'user',
          contentHash: hashCanonicalText('Turn 2 question'),
          occurrence: 0,
        },
        text: 'Turn 2 refined',
      },
      {
        id: 'i1',
        op: 'insert_after',
        anchor: { kind: 'tail' },
        role: 'user',
        text: 'Remember: do not edit schema',
      },
    ],
    presetIds: [],
  };
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 3 });
  assert.equal(rewritten.changed, true);
  const msgs = rewritten.payload.messages as Record<string, unknown>[];
  assert.equal(msgs.length, 8); // 8 original - 1 deleted tool_result + 1 inserted tail
  const assistantCalls = msgs[2]?.tool_calls as Array<{ id: string }>;
  assert.deepEqual(
    assistantCalls.map((c) => c.id),
    ['call_1'],
  );
  assert.equal(msgs[4]?.content, 'Turn 2 refined');
  assert.equal(msgs.at(-1)?.content, 'Remember: do not edit schema');

  // 3. Deleting the assistant tool-call message removes BOTH paired tool outputs.
  const dropAll = rewriteRequestPayload(
    payload,
    {
      ops: [{ id: 'd2', op: 'delete', anchor: { kind: 'tool_call', callId: 'call_1' } }],
      presetIds: [],
    },
    { appliedRevision: 4 },
  );
  const dropMsgs = dropAll.payload.messages as Record<string, unknown>[];
  assert.equal(
    dropMsgs.some((m) => m.role === 'tool'),
    false,
    'deleting tool_call assistant must remove all paired tool results',
  );

  // 4. Sub-block deletion: deleting ONLY a tool_call inside an assistant message that ALSO has text
  // removes that tool_call and its paired tool output while preserving the assistant's visible text.
  const mixedPayload = {
    model: 'gpt-test',
    messages: [
      { role: 'user', content: 'Check it' },
      {
        role: 'assistant',
        content: 'Checking now',
        reasoning_content: 'hidden thought',
        tool_calls: [
          { id: 'c_only', type: 'function', function: { name: 'bash', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'c_only', name: 'bash', content: 'tool out' },
    ],
  };
  const subBlockPlan: ContextEditPlan = {
    ops: [{ id: 'tc1', op: 'delete', anchor: { kind: 'tool_call', callId: 'c_only' } }],
    presetIds: [],
  };
  const subPreview = previewContextEdit(mixedPayload.messages, subBlockPlan, {
    baselineSource: 'latest-request',
  });
  assert.deepEqual(subPreview.items[1]?.deletedCallIds, ['c_only']);
  assert.equal(subPreview.items[2]?.status, 'paired-deleted');
  const subRewritten = rewriteRequestPayload(mixedPayload, subBlockPlan, { appliedRevision: 5 });
  assert.equal(subRewritten.changed, true);
  const subMsgs = subRewritten.payload.messages as Record<string, unknown>[];
  assert.equal(subMsgs.length, 2);
  assert.equal(subMsgs[1]?.content, 'Checking now');
  assert.equal(subMsgs[1]?.tool_calls, undefined);
});

test('Anthropic Messages rewriter handles block-level tool_result, thinking strip, paired cleanup, and adjacent role merging', () => {
  const payload = {
    model: 'claude-test',
    system: 'Original system',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'First user' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'secret thought', signature: 'sig' },
          { type: 'text', text: 'Calling tool' },
          { type: 'tool_use', id: 'toolu_1', name: 'read', input: { path: 'x.ts' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'huge output' }],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Middle assistant' }] },
      { role: 'user', content: [{ type: 'text', text: 'Second user' }] },
    ],
  };

  const plan: ContextEditPlan = {
    ops: [
      { id: 's1', op: 'replace_text', anchor: { kind: 'system' }, text: 'Updated system' },
      {
        id: 'p1',
        op: 'placeholder',
        anchor: { kind: 'tool_result', callId: 'toolu_1' },
        text: '[slimmed]',
      },
      {
        id: 't1',
        op: 'strip_reasoning',
        anchor: {
          kind: 'message',
          role: 'assistant',
          contentHash: hashCanonicalText('Calling tool'),
          occurrence: 0,
        },
      },
      {
        id: 'd1',
        op: 'delete',
        anchor: {
          kind: 'message',
          role: 'assistant',
          contentHash: hashCanonicalText('Middle assistant'),
          occurrence: 0,
        },
      },
    ],
    presetIds: [],
  };

  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assert.equal(rewritten.changed, true);
  assert.equal(rewritten.summary.protocol, 'anthropic');
  assert.equal(rewritten.payload.system, 'Updated system');
  const msgs = rewritten.payload.messages as Array<{
    role: string;
    content: Array<Record<string, unknown>>;
  }>;
  // Messages 2 (user tool_result) and 4 (user Second user) were adjacent after deleting message 3,
  // so they must be merged into a single user message for Anthropic compliance!
  assert.equal(msgs.length, 3);
  assert.deepEqual(
    msgs.map((m) => m.role),
    ['user', 'assistant', 'user'],
  );
  assert.equal(
    msgs[1]?.content.some((b) => b.type === 'thinking'),
    false,
  );
  assert.equal(msgs[2]?.content[0]?.content, '[slimmed]');
  assert.equal(msgs[2]?.content[1]?.text, 'Second user');
});

test('Anthropic strip-old-reasoning preview matches rewrite when tool-only user messages are present', () => {
  const buildPayload = (withLaterUserTurn: boolean) => ({
    model: 'claude-test',
    system: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Run read' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'secret thought', signature: 'sig' },
          { type: 'tool_use', id: 'toolu_1', name: 'read', input: { path: 'x.ts' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'output' }],
      },
      ...(withLaterUserTurn
        ? [
            { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
            { role: 'user', content: [{ type: 'text', text: 'Next turn' }] },
          ]
        : []),
    ],
  });
  const plan: ContextEditPlan = { ops: [], presetIds: ['builtin-strip-old-reasoning'] };

  // Tool-only user message must not count as a new user turn in preview or apply.
  const latestPayload = buildPayload(false);
  const latestPreview = previewContextEdit(
    requestContext(latestPayload).messages as Record<string, unknown>[],
    plan,
    { baselineSource: 'latest-request' },
  );
  const latestRewrite = rewriteRequestPayload(latestPayload, plan, { appliedRevision: 1 });
  assert.equal(latestPreview.strippedReasoningCount, 0);
  assert.equal(latestPreview.changedCount, 0);
  assert.equal(latestRewrite.changed, false);
  assert.equal(latestRewrite.summary.strippedReasoningCount, 0);

  // Older reasoning is still stripped consistently when a later real user turn exists.
  const olderPayload = buildPayload(true);
  const olderPreview = previewContextEdit(
    requestContext(olderPayload).messages as Record<string, unknown>[],
    plan,
    { baselineSource: 'latest-request' },
  );
  const olderRewrite = rewriteRequestPayload(olderPayload, plan, { appliedRevision: 1 });
  assert.equal(olderPreview.strippedReasoningCount, 1);
  assert.equal(olderRewrite.changed, true);
  assert.equal(olderRewrite.summary.strippedReasoningCount, 1);
  assert.equal(olderPreview.strippedReasoningCount, olderRewrite.summary.strippedReasoningCount);
});

test('Anthropic empty system values do not shift earliestChangedIndex between preview and apply', () => {
  const plan: ContextEditPlan = {
    ops: [
      {
        id: 'r1',
        op: 'replace_text',
        anchor: {
          kind: 'message',
          role: 'user',
          contentHash: hashCanonicalText('Hello'),
          occurrence: 0,
        },
        text: 'Edited',
      },
    ],
    presetIds: [],
  };

  for (const system of ['', [] as unknown[]]) {
    const payload = {
      model: 'claude-test',
      system,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Reply' }] },
      ],
    };
    const preview = previewContextEdit(
      requestContext(payload).messages as Record<string, unknown>[],
      plan,
      { baselineSource: 'latest-request' },
    );
    const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
    assert.equal(preview.earliestChangedIndex, 0);
    assert.equal(rewritten.changed, true);
    assert.equal(rewritten.summary.earliestChangedIndex, preview.earliestChangedIndex);
  }
});

test('OpenAI Responses rewriter handles function_call pairing and skips stateful previous_response_id', () => {
  const stateful = rewriteRequestPayload(
    {
      model: 'gpt-5',
      previous_response_id: 'resp_prev_1',
      input: [{ type: 'message', role: 'user', content: 'hi' }],
    },
    {
      ops: [
        {
          id: 'd1',
          op: 'delete',
          anchor: {
            kind: 'message',
            role: 'user',
            contentHash: hashCanonicalText('hi'),
            occurrence: 0,
          },
        },
      ],
      presetIds: [],
    },
    { appliedRevision: 1 },
  );
  assert.equal(stateful.changed, false);
  assert.match(stateful.summary.skippedReason ?? '', /previous_response_id/);

  const payload = {
    model: 'gpt-5',
    instructions: 'Old instructions',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Inspect file' }] },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking...' }] },
      { type: 'function_call', call_id: 'fc_1', name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: 'fc_1', output: 'very long output' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Now fix it' }] },
    ],
  };

  const rewritten = rewriteRequestPayload(
    payload,
    {
      ops: [{ id: 'd1', op: 'delete', anchor: { kind: 'tool_result', callId: 'fc_1' } }],
      presetIds: ['builtin-strip-old-reasoning'],
    },
    { appliedRevision: 2 },
  );
  assert.equal(rewritten.changed, true);
  const input = rewritten.payload.input as Array<Record<string, unknown>>;
  assert.equal(input.length, 2);
  assert.equal(
    input.some(
      (i) =>
        i.type === 'function_call' || i.type === 'function_call_output' || i.type === 'reasoning',
    ),
    false,
  );
});

test('Responses reasoning anchor matches preview when summary and content are both present', () => {
  const payload = {
    model: 'gpt-5',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'question' }] },
      {
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: 'sum' }],
        content: [{ type: 'reasoning_text', text: 'detail' }],
      },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] },
    ],
  };
  const baseline = responsesRequest(payload).messages as Record<string, unknown>[];
  const preview = previewContextEdit(
    baseline,
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const anchor = preview.items[1]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'd1', op: 'delete', anchor }],
  };
  const previewAfter = previewContextEdit(baseline, plan, { baselineSource: 'latest-request' });
  assert.equal(previewAfter.unmatchedOps, 0);
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assert.equal(rewritten.changed, true);
  assert.equal(rewritten.summary.matchedOps, 1);
  assert.equal(rewritten.summary.unmatchedOps, 0);
  assert.equal(
    (rewritten.payload.input as Record<string, unknown>[]).some((i) => i.type === 'reasoning'),
    false,
  );
});

test('placeholder ops apply on system and message anchors across Anthropic and Responses', () => {
  const anthropic = {
    model: 'claude-test',
    system: 'Original system',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Hello there' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Reply text' }] },
    ],
  };
  const anthropicPlan: ContextEditPlan = {
    presetIds: [],
    ops: [
      { id: 'ps', op: 'placeholder', anchor: { kind: 'system' }, text: '[sys omitted]' },
      {
        id: 'pm',
        op: 'placeholder',
        anchor: {
          kind: 'message',
          role: 'user',
          contentHash: hashCanonicalText('Hello there'),
          occurrence: 0,
        },
        text: '[msg omitted]',
      },
    ],
  };
  const anthropicRes = rewriteRequestPayload(anthropic, anthropicPlan, { appliedRevision: 1 });
  assert.equal(anthropicRes.changed, true);
  assert.equal(anthropicRes.summary.placeholderCount, 2);
  assert.equal(anthropicRes.summary.matchedOps, 2);
  assert.equal(anthropicRes.summary.unmatchedOps, 0);
  assert.equal(anthropicRes.payload.system, '[sys omitted]');
  const anthropicMsgs = anthropicRes.payload.messages as Array<{
    content: Array<{ type: string; text: string }>;
  }>;
  assert.equal(anthropicMsgs[0]?.content[0]?.text, '[msg omitted]');

  const responses = {
    model: 'gpt-5',
    instructions: 'Rules',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reply' }] },
    ],
  };
  const responsesPlan: ContextEditPlan = {
    presetIds: [],
    ops: [
      { id: 'ps2', op: 'placeholder', anchor: { kind: 'system' }, text: '[resp sys]' },
      {
        id: 'pm2',
        op: 'placeholder',
        anchor: {
          kind: 'message',
          role: 'user',
          contentHash: hashCanonicalText('Hello'),
          occurrence: 0,
        },
        text: '[resp msg]',
      },
    ],
  };
  const responsesRes = rewriteRequestPayload(responses, responsesPlan, { appliedRevision: 1 });
  assert.equal(responsesRes.changed, true);
  assert.equal(responsesRes.summary.placeholderCount, 2);
  assert.equal(responsesRes.summary.matchedOps, 2);
  assert.equal(responsesRes.summary.unmatchedOps, 0);
  assert.equal(responsesRes.payload.instructions, '[resp sys]');
  const responsesInput = responsesRes.payload.input as Array<{
    content: Array<{ type: string; text: string }>;
  }>;
  assert.equal(responsesInput[0]?.content[0]?.text, '[resp msg]');
});

test('preview strip_reasoning ignores messages without reasoning', () => {
  const messages = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'plain reply' },
  ];
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      {
        id: 's1',
        op: 'strip_reasoning',
        anchor: {
          kind: 'message',
          role: 'assistant',
          contentHash: hashCanonicalText('plain reply'),
          occurrence: 0,
        },
      },
    ],
  };
  const preview = previewContextEdit(messages, plan, { baselineSource: 'latest-request' });
  assert.equal(preview.strippedReasoningCount, 0);
  assert.equal(preview.changedCount, 0);
  assert.equal(preview.items[1]?.status, 'unchanged');
  assert.equal(preview.items[1]?.reasoningStripped, undefined);
  assert.equal(preview.earliestChangedIndex, null);
  assert.equal(preview.cacheImpact.status, 'no-change');
  const rewritten = rewriteRequestPayload({ model: 'gpt-test', messages }, plan, {
    appliedRevision: 1,
  });
  assert.equal(rewritten.changed, false);
});

test('preview unmatchedOps counts unmatched insert_after and matched inserts as matched', () => {
  const messages = [{ role: 'user', content: 'hi' }];
  const matchedAnchor: ContextAnchor = {
    kind: 'message',
    role: 'user',
    contentHash: hashCanonicalText('hi'),
    occurrence: 0,
  };
  const matchedPlan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'i1', op: 'insert_after', anchor: matchedAnchor, role: 'user', text: 'extra' }],
  };
  const matchedPreview = previewContextEdit(messages, matchedPlan, {
    baselineSource: 'latest-request',
  });
  assert.equal(matchedPreview.unmatchedOps, 0);
  assert.equal(matchedPreview.totalEffectiveTokens > matchedPreview.totalOriginalTokens, true);

  const unmatchedPlan: ContextEditPlan = {
    presetIds: [],
    ops: [
      {
        id: 'i2',
        op: 'insert_after',
        anchor: {
          kind: 'message',
          role: 'user',
          contentHash: 'missing-hash',
          occurrence: 0,
        },
        role: 'user',
        text: 'never inserted',
      },
    ],
  };
  const unmatchedPreview = previewContextEdit(messages, unmatchedPlan, {
    baselineSource: 'latest-request',
  });
  assert.equal(unmatchedPreview.unmatchedOps, 1);
  const rewritten = rewriteRequestPayload({ model: 'gpt-test', messages }, unmatchedPlan, {
    appliedRevision: 1,
  });
  assert.equal(rewritten.summary.unmatchedOps, 1);
});

test('preview placeholder keeps reasoning and tool call tokens', () => {
  const messages = [
    { role: 'user', content: 'question' },
    {
      role: 'assistant',
      content: 'Visible answer',
      reasoning_content: 'R'.repeat(120),
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"src/context-edit.ts"}' },
        },
      ],
    },
  ];
  const baseline = previewContextEdit(
    messages,
    { ops: [], presetIds: [] },
    {
      baselineSource: 'latest-request',
    },
  );
  const anchor = baseline.items[1]?.anchor;
  assert(anchor);
  const placeholderPlan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'p1', op: 'placeholder', anchor, text: '[omitted]' }],
  };
  const placeholderPreview = previewContextEdit(messages, placeholderPlan, {
    baselineSource: 'latest-request',
  });
  const replacePreview = previewContextEdit(
    messages,
    {
      presetIds: [],
      ops: [{ id: 'r1', op: 'replace_text', anchor, text: '[omitted]' }],
    },
    { baselineSource: 'latest-request' },
  );
  const placeholderItem = placeholderPreview.items[1];
  assert(placeholderItem);
  assert.equal(placeholderItem.status, 'placeholder');
  assert.equal(placeholderItem.effectiveText, '[omitted]');
  assert.equal(placeholderItem.effectiveTokens, replacePreview.items[1]?.effectiveTokens);
  assert.equal(placeholderPreview.totalEffectiveTokens, replacePreview.totalEffectiveTokens);
});

test('End-to-end settings, draft/apply lifecycle, proxy rewriting, and original-vs-forwarded edit diff', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-context-edit-'));
  const receivedBodies: Record<string, unknown>[] = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      receivedBodies.push(parsed);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `chatcmpl-${receivedBodies.length}`,
          model: 'test-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: `reply-${receivedBodies.length}` },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        }),
      );
    });
  });

  const piDir = await realpath(await mkdtemp(join(tmpdir(), 'loom-context-edit-pi-')));
  const sessionId = 'sess-edit-e2e';
  const piJsonl = (...items: unknown[]) =>
    `${items.map((item) => JSON.stringify(item)).join('\n')}\n`;
  await writeFile(
    join(piDir, `${sessionId}.jsonl`),
    piJsonl(
      { type: 'session', version: 3, id: sessionId },
      {
        type: 'message',
        id: 'u',
        parentId: null,
        message: { role: 'user', content: 'Pi current user' },
      },
      {
        type: 'message',
        id: 'a',
        parentId: 'u',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Pi current reply' }] },
      },
    ),
  );

  const loom = createLoomServer({ dataDir: dir, piRoots: [piDir] });
  try {
    await loom.ready();
    const upstreamBase = await listen(upstream);
    const loomBase = await listen(loom);

    // 1. Settings default & update (Pi writeback defaults to false)
    const initialSettingsRes = await fetch(`${loomBase}/api/settings`);
    assert.equal(initialSettingsRes.status, 200);
    const initialSettings = (await initialSettingsRes.json()) as {
      settings: { edit: { defaultApplyMode: string }; pi: { writebackEnabled: boolean } };
      info: {
        version: string;
        pid: number;
        dataDir: string;
        diagnosticLog: string;
        storage?: { databaseBytes: number; totalBytes: number; backupCount: number };
      };
    };
    assert.equal(initialSettings.settings.edit.defaultApplyMode, 'manual');
    assert.equal(initialSettings.settings.pi.writebackEnabled, false);
    assert.match(initialSettings.info.version, /^\d+\.\d+\.\d+/);
    assert.equal(initialSettings.info.pid, process.pid);
    assert.ok(initialSettings.info.diagnosticLog.endsWith('recording.jsonl'));
    assert.ok(
      initialSettings.info.storage && initialSettings.info.storage.totalBytes >= 0,
      'settings info should include storage summary',
    );

    const updatedSettingsRes = await fetch(`${loomBase}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pi: { writebackEnabled: true, writebackMode: 'export-branch' } }),
    });
    assert.equal(updatedSettingsRes.status, 200);
    const updatedSettings = (await updatedSettingsRes.json()) as {
      settings: { pi: { writebackEnabled: boolean; writebackMode: string } };
    };
    assert.equal(updatedSettings.settings.pi.writebackEnabled, true);

    const proxyUrl = `${loomBase}/proxy/${encodeURIComponent(upstreamBase)}/chat/completions`;
    const sendTurn = async (messages: Record<string, unknown>[]) => {
      const res = await fetch(proxyUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-loom-session': sessionId,
        },
        body: JSON.stringify({ model: 'test-model', stream: false, messages }),
      });
      assert.equal(res.status, 200);
      await res.json();
      return res.headers.get('x-loom-record-id') ?? '';
    };

    const baseMessages = [
      { role: 'system', content: 'Sys prompt' },
      { role: 'user', content: 'Check logs' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'c_log', type: 'function', function: { name: 'bash', arguments: '{}' } },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'c_log',
        name: 'bash',
        content: 'HUGE LOG OUTPUT '.repeat(100),
      },
    ];

    // Turn 1: unmodified baseline
    const r1 = await sendTurn(baseMessages);
    assert.ok(r1);
    const waitRecord = async (recordId: string) => {
      for (let i = 0; i < 200; i++) {
        const res = await fetch(`${loomBase}/api/requests/${recordId}`);
        if (res.status === 200) {
          const data = (await res.json()) as Record<string, unknown>;
          if (data.complete === true) return data;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for record ${recordId}`);
    };
    await waitRecord(r1);

    // 2. Fetch edit state -> latest baseline should synthesize Turn 1 request + reply-1
    const editGetRes = await fetch(
      `${loomBase}/api/sessions/${sessionId}/context-edit?source=latest`,
    );
    assert.equal(editGetRes.status, 200);
    const editGet = (await editGetRes.json()) as {
      state: { draft: { baselineSource?: string }; active: { baselineSource?: string } };
      preview: {
        baselineSource: string;
        items: Array<{ anchor: { kind: string; callId?: string } }>;
      };
    };
    assert.equal(editGet.preview.baselineSource, 'latest-request');
    assert.equal(editGet.preview.items.length, 5); // 4 request messages + 1 assistant reply
    assert.equal(editGet.state.draft.baselineSource, undefined);
    assert.equal(editGet.state.active.baselineSource, undefined);

    // 3. Save draft ONLY (manual mode -> NOT active yet!)
    const draftPlan: ContextEditPlan = {
      ops: [
        {
          id: 'op-p',
          op: 'placeholder',
          anchor: { kind: 'tool_result', callId: 'c_log' },
          text: '[log omitted]',
        },
        {
          id: 'op-r',
          op: 'replace_text',
          anchor: {
            kind: 'message',
            role: 'user',
            contentHash: hashCanonicalText('Check logs'),
            occurrence: 0,
          },
          text: 'Check logs concisely',
        },
      ],
      presetIds: [],
    };
    const saveDraftRes = await fetch(
      `${loomBase}/api/sessions/${sessionId}/context-edit?source=latest`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ plan: draftPlan }),
      },
    );
    assert.equal(saveDraftRes.status, 200);
    const saveDraftBody = (await saveDraftRes.json()) as {
      state: {
        enabled: boolean;
        draft: { baselineSource?: string };
        active: { baselineSource?: string };
      };
      preview: { placeholderCount: number; modifiedCount: number; tokenDelta: number };
    };
    assert.equal(saveDraftBody.state.enabled, false);
    assert.equal(saveDraftBody.state.draft.baselineSource, 'latest-request');
    assert.equal(saveDraftBody.state.active.baselineSource, undefined);
    assert.equal(saveDraftBody.preview.placeholderCount, 1);
    assert.equal(saveDraftBody.preview.modifiedCount, 1);
    assert.ok(saveDraftBody.preview.tokenDelta < 0);

    // Invalid PUT bodies must be rejected rather than clearing the draft/active plan.
    for (const body of ['[]', '{"plan":null,"apply":true}', '{"plan":"invalid"}']) {
      const invalidRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body,
      });
      assert.equal(invalidRes.status, 400);
    }
    const afterInvalidRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit`);
    assert.equal(afterInvalidRes.status, 200);
    const afterInvalid = (await afterInvalidRes.json()) as {
      state: {
        enabled: boolean;
        draft: { ops: unknown[] };
        active: { ops: unknown[] };
      };
    };
    assert.equal(afterInvalid.state.draft.ops.length, 2);
    assert.equal(afterInvalid.state.active.ops.length, 0);
    assert.equal(afterInvalid.state.enabled, false);

    // Viewing another baseline source must not mutate draft/active plans or applied forwarding.
    const piViewRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit`);
    assert.equal(piViewRes.status, 200);
    const piView = (await piViewRes.json()) as {
      state: {
        draft: { baselineSource?: string; ops: unknown[] };
        active: { baselineSource?: string; ops: unknown[] };
      };
      preview: { baselineSource: string };
    };
    assert.equal(piView.preview.baselineSource, 'pi-current');
    assert.equal(piView.state.draft.baselineSource, 'latest-request');
    assert.equal(piView.state.draft.ops.length, 2);
    assert.equal(piView.state.active.baselineSource, undefined);
    assert.equal(piView.state.active.ops.length, 0);
    const latestViewRes = await fetch(
      `${loomBase}/api/sessions/${sessionId}/context-edit?source=latest`,
    );
    assert.equal(latestViewRes.status, 200);
    const latestView = (await latestViewRes.json()) as {
      state: { draft: { baselineSource?: string }; active: { baselineSource?: string } };
      preview: { baselineSource: string };
    };
    assert.equal(latestView.preview.baselineSource, 'latest-request');
    assert.equal(latestView.state.draft.baselineSource, 'latest-request');
    assert.equal(latestView.state.active.baselineSource, undefined);

    // Saving a plan whose op anchors explicitly declare latest-request must keep baselineSource
    // aligned with those anchors even when pi-current is available and ?source=latest is omitted.
    const latestBaselinePlan = {
      presetIds: [],
      ops: draftPlan.ops.map((op) => ({
        ...op,
        anchor: { ...op.anchor, baseline: 'latest-request' as const },
      })),
    };
    const preserveBaselineRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ plan: latestBaselinePlan }),
    });
    assert.equal(preserveBaselineRes.status, 200);
    const preserveBaselineBody = (await preserveBaselineRes.json()) as {
      state: { draft: { baselineSource?: string } };
      preview: { baselineSource: string };
    };
    assert.equal(preserveBaselineBody.preview.baselineSource, 'pi-current');
    assert.equal(preserveBaselineBody.state.draft.baselineSource, 'latest-request');

    // Turn 2 BEFORE apply: must still be sent unmodified!
    await sendTurn([...baseMessages, { role: 'user', content: 'Follow-up before apply' }]);
    const upstreamTurn2Msgs = receivedBodies[1]?.messages as Record<string, unknown>[];
    assert.equal(upstreamTurn2Msgs[1]?.content, 'Check logs');
    assert.match(String(upstreamTurn2Msgs[3]?.content), /HUGE LOG OUTPUT/);

    // 4. Apply edits -> Turn 3 MUST be rewritten before reaching upstream!
    const applyRes = await fetch(
      `${loomBase}/api/sessions/${sessionId}/context-edit/apply?source=latest`,
      { method: 'POST' },
    );
    assert.equal(applyRes.status, 200);
    const applyBody = (await applyRes.json()) as {
      state: { draft: { baselineSource?: string }; active: { baselineSource?: string } };
    };
    assert.equal(applyBody.state.draft.baselineSource, 'latest-request');
    assert.equal(applyBody.state.active.baselineSource, 'latest-request');

    const r3 = await sendTurn([
      ...baseMessages,
      { role: 'user', content: 'Follow-up after apply' },
    ]);
    const upstreamTurn3Msgs = receivedBodies[2]?.messages as Record<string, unknown>[];
    assert.equal(upstreamTurn3Msgs[1]?.content, 'Check logs concisely');
    assert.equal(upstreamTurn3Msgs[3]?.content, '[log omitted]');

    // Verify stored record preserves BOTH original and forwarded versions + edit diff API works!
    const detail = (await waitRecord(r3)) as {
      forwardedSame: boolean;
      request: { messages: Record<string, unknown>[] };
      forwardedRequest: { messages: Record<string, unknown>[] };
      contextEdit: { appliedRevision: number; placeholderCount: number; modifiedCount: number };
    };
    assert.equal(detail.forwardedSame, false);
    assert.equal(detail.request.messages[1]?.content, 'Check logs');
    assert.equal(detail.forwardedRequest.messages[1]?.content, 'Check logs concisely');
    assert.equal(detail.forwardedRequest.messages[3]?.content, '[log omitted]');
    assert.equal(detail.contextEdit.appliedRevision, 1);
    assert.equal(detail.contextEdit.placeholderCount, 1);
    assert.equal(detail.contextEdit.modifiedCount, 1);

    const diffRes = await fetch(`${loomBase}/api/requests/${r3}/edit-diff`);
    assert.equal(diffRes.status, 200);
    const diff = (await diffRes.json()) as { changed: boolean; changes: unknown[] };
    assert.equal(diff.changed, true);
    assert.ok(diff.changes.length >= 2);

    // 5. Pause edits -> Turn 4 goes back to original unmodified!
    const toggleRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(toggleRes.status, 200);

    await sendTurn([...baseMessages, { role: 'user', content: 'After pause' }]);
    const upstreamTurn4Msgs = receivedBodies[3]?.messages as Record<string, unknown>[];
    assert.equal(upstreamTurn4Msgs[1]?.content, 'Check logs');
    assert.match(String(upstreamTurn4Msgs[3]?.content), /HUGE LOG OUTPUT/);

    // An empty plan must not retain a baseline source, otherwise draft and active never compare equal.
    const emptyPlan: ContextEditPlan = { ops: [], presetIds: [] };
    const putPlan = async (plan: unknown, source: '' | '?source=latest', apply = false) => {
      const res = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit${source}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(apply ? { plan, apply: true } : { plan }),
      });
      assert.equal(res.status, 200);
      return (await res.json()) as {
        state: { enabled: boolean; draft: ContextEditPlan; active: ContextEditPlan };
      };
    };
    const resetEdits = async (target: 'active' | 'empty') => {
      const res = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit/reset`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target }),
      });
      assert.equal(res.status, 200);
      return (await res.json()) as {
        state: { enabled: boolean; draft: ContextEditPlan; active: ContextEditPlan };
      };
    };
    const assertCleanEmpty = (state: { draft: ContextEditPlan; active: ContextEditPlan }) => {
      assert.deepEqual(state.draft, emptyPlan);
      assert.deepEqual(state.active, emptyPlan);
      assert.equal('baselineSource' in state.draft, false);
      assert.equal('baselineSource' in state.active, false);
      assert.deepEqual(state.draft, state.active);
    };

    // Clearing an applied plan through the latest-request view must stay clean.
    const cleared = await putPlan(emptyPlan, '?source=latest', true);
    assert.equal(cleared.state.enabled, false);
    assertCleanEmpty(cleared.state);

    // Saving empty plans under either baseline view keeps draft and active equal.
    assertCleanEmpty((await putPlan(emptyPlan, '?source=latest')).state);
    assertCleanEmpty((await putPlan(emptyPlan, '')).state);

    // Switching baseline views must not mutate the clean empty draft/active state.
    for (const source of ['', '?source=latest']) {
      const res = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit${source}`);
      assert.equal(res.status, 200);
      assertCleanEmpty(
        ((await res.json()) as { state: { draft: ContextEditPlan; active: ContextEditPlan } })
          .state,
      );
    }

    // Resetting a non-empty draft to the empty active plan stays clean.
    await putPlan(draftPlan, '?source=latest');
    const resetActive = await resetEdits('active');
    assert.equal(resetActive.state.enabled, false);
    assertCleanEmpty(resetActive.state);

    // Resetting to empty clears both plans even after applying a latest-request baseline.
    await putPlan(draftPlan, '?source=latest', true);
    const resetEmpty = await resetEdits('empty');
    assert.equal(resetEmpty.state.enabled, false);
    assertCleanEmpty(resetEmpty.state);

    // Preview sanity check
    const preview = previewContextEdit(baseMessages, draftPlan, {
      baselineSource: 'latest-request',
    });
    assert.equal(preview.earliestChangedIndex, 1);
  } finally {
    loom.closeAllConnections();
    await new Promise<void>((resolve) => loom.close(() => resolve()));
    await loom.shutdown(5000);
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
    await rm(piDir, { recursive: true, force: true });
  }
});

test('OpenAI Responses unknown item replace_text is a no-op through the real proxy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-responses-unknown-'));
  const receivedBodies: Record<string, unknown>[] = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      receivedBodies.push(parsed);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `resp-${receivedBodies.length}`,
          object: 'response',
          model: 'test-model',
          status: 'completed',
          output: [
            {
              type: 'message',
              id: `msg-${receivedBodies.length}`,
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'ok', annotations: [] }],
            },
          ],
          usage: { input_tokens: 100, output_tokens: 2, total_tokens: 102 },
        }),
      );
    });
  });
  const loom = createLoomServer({ dataDir: dir });
  try {
    await loom.ready();
    const upstreamBase = await listen(upstream);
    const loomBase = await listen(loom);
    const sessionId = 'context-edit-unknown-item';
    const payload = {
      model: 'test-model',
      stream: false,
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
        { type: 'web_search_call', id: 'ws_1', status: 'completed' },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a1' }] },
      ],
    };
    const proxyUrl = `${loomBase}/proxy/${encodeURIComponent(upstreamBase)}/responses`;
    const send = async () => {
      const res = await fetch(proxyUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-loom-session': sessionId },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 200);
      await res.json();
      const id = res.headers.get('x-loom-record-id') ?? '';
      assert.ok(id);
      return id;
    };
    const waitRecord = async (recordId: string) => {
      for (let i = 0; i < 200; i++) {
        const res = await fetch(`${loomBase}/api/requests/${recordId}`);
        if (res.status === 200) {
          const data = (await res.json()) as Record<string, unknown>;
          if (data.complete === true) return data;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for record ${recordId}`);
    };

    const baselineRecord = await send();
    await waitRecord(baselineRecord);
    assert.equal(receivedBodies.length, 1);
    assert.deepEqual(receivedBodies[0]?.input, payload.input);

    const editRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit?source=latest`);
    assert.equal(editRes.status, 200);
    const edit = (await editRes.json()) as {
      preview: {
        baselineSource: string;
        items: Array<{ anchor: ContextAnchor; originalText: string }>;
      };
    };
    assert.equal(edit.preview.baselineSource, 'latest-request');
    assert.equal(edit.preview.items[1]?.originalText, '');
    const anchor = edit.preview.items[1]?.anchor;
    assert(anchor);

    let expectedBodies = 1;
    for (const text of ['', 'REPLACED']) {
      const plan: ContextEditPlan = {
        presetIds: [],
        ops: [
          {
            id: `replace-unknown-${text ? 'text' : 'empty'}`,
            op: 'replace_text',
            anchor,
            text,
          },
        ],
      };
      const putRes = await fetch(
        `${loomBase}/api/sessions/${sessionId}/context-edit?source=latest`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ plan, apply: true }),
        },
      );
      assert.equal(putRes.status, 200);
      const putBody = (await putRes.json()) as {
        preview: {
          changedCount: number;
          deletedCount: number;
          modifiedCount: number;
          placeholderCount: number;
          strippedReasoningCount: number;
          earliestChangedIndex: number | null;
        };
      };
      assert.equal(putBody.preview.changedCount, 0);
      assert.equal(putBody.preview.deletedCount, 0);
      assert.equal(putBody.preview.modifiedCount, 0);
      assert.equal(putBody.preview.placeholderCount, 0);
      assert.equal(putBody.preview.strippedReasoningCount, 0);
      assert.equal(putBody.preview.earliestChangedIndex, null);

      const recordId = await send();
      expectedBodies++;
      const detail = (await waitRecord(recordId)) as {
        forwardedSame: boolean;
        contextEdit: {
          changed: boolean;
          matchedOps: number;
          unmatchedOps: number;
          deletedCount: number;
          modifiedCount: number;
          placeholderCount: number;
          strippedReasoningCount: number;
          insertedCount: number;
          earliestChangedIndex: number | null;
        };
      };
      assert.equal(receivedBodies.length, expectedBodies);
      const forwardedInput = receivedBodies[expectedBodies - 1]?.input;
      assert.deepEqual(forwardedInput, payload.input);
      assert.equal(detail.forwardedSame, true);
      const nativeRes = await fetch(`${loomBase}/api/requests/${recordId}?native=1`);
      assert.equal(nativeRes.status, 200);
      const native = (await nativeRes.json()) as {
        request: { input: unknown };
        forwardedRequest: { input: unknown };
      };
      assert.deepEqual(native.request.input, payload.input);
      assert.deepEqual(native.forwardedRequest.input, payload.input);
      assert.equal(detail.contextEdit.changed, false);
      assert.equal(detail.contextEdit.matchedOps, 1);
      assert.equal(detail.contextEdit.unmatchedOps, 0);
      assert.equal(detail.contextEdit.deletedCount, 0);
      assert.equal(detail.contextEdit.modifiedCount, 0);
      assert.equal(detail.contextEdit.placeholderCount, 0);
      assert.equal(detail.contextEdit.strippedReasoningCount, 0);
      assert.equal(detail.contextEdit.insertedCount, 0);
      assert.equal(detail.contextEdit.earliestChangedIndex, null);
    }
  } finally {
    loom.closeAllConnections();
    await new Promise<void>((resolve) => loom.close(() => resolve()));
    await loom.shutdown(5000);
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Anthropic replace_text preserves images in tool_result and drops empty text alongside tool_use', () => {
  const payload = {
    model: 'claude-sonnet-4-5',
    system: 'rules',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'inspect screen' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me capture it' },
          { type: 'tool_use', id: 'tu_1', name: 'screenshot', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_1',
            content: [
              { type: 'text', text: 'verbose metadata log' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } },
            ],
          },
        ],
      },
    ],
  };

  const assistantHash = previewContextEdit(
    [
      { role: 'system', content: 'rules' },
      { role: 'user', content: 'inspect screen' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me capture it' },
          { type: 'tool_use', id: 'tu_1', name: 'screenshot', input: {} },
        ],
      },
    ],
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  ).items[2]?.anchor;
  assert(assistantHash);

  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      { id: 'op-clear-text', op: 'replace_text', anchor: assistantHash, text: '' },
      {
        id: 'op-edit-tr',
        op: 'replace_text',
        anchor: { kind: 'tool_result', callId: 'tu_1' },
        text: 'short caption',
      },
    ],
  };

  const res = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assert.equal(res.changed, true);
  const msgs = res.payload.messages as Record<string, unknown>[];
  const assistantBlocks = msgs[1]?.content as Record<string, unknown>[];
  assert.equal(assistantBlocks.length, 1);
  assert.equal(assistantBlocks[0]?.type, 'tool_use');
  const toolResultBlock = (msgs[2]?.content as Record<string, unknown>[] | undefined)?.[0];
  const toolResultParts = toolResultBlock?.content as Record<string, unknown>[];
  assert.equal(toolResultParts.length, 2);
  assert.deepEqual(toolResultParts[0], { type: 'text', text: 'short caption' });
  assert.equal(toolResultParts[1]?.type, 'image');
});

test('Anthropic message-level text insertion keeps leading tool_result blocks first', () => {
  const payload = {
    model: 'claude-sonnet-4-5',
    messages: [
      { role: 'user', content: 'check tools' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu_a', name: 'a', input: {} },
          { type: 'tool_use', id: 'tu_b', name: 'b', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_a', content: 'result a' },
          { type: 'tool_result', tool_use_id: 'tu_b', content: 'result b' },
        ],
      },
    ],
  };
  const anchor: ContextAnchor = {
    kind: 'message',
    role: 'user',
    contentHash: hashCanonicalText('result a\nresult b'),
    occurrence: 0,
  };
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'op-tr', op: 'replace_text', anchor, text: 'summarized results' }],
  };
  const res = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assert.equal(res.changed, true);
  const msgs = res.payload.messages as Record<string, unknown>[];
  const blocks = msgs[2]?.content as Record<string, unknown>[];
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0]?.type, 'tool_result');
  assert.equal(blocks[0]?.tool_use_id, 'tu_a');
  assert.equal(blocks[1]?.type, 'tool_result');
  assert.equal(blocks[1]?.tool_use_id, 'tu_b');
  assert.deepEqual(blocks[2], { type: 'text', text: 'summarized results' });
});

test('Anthropic message-level text insertion keeps leading thinking blocks first', () => {
  const payload = {
    model: 'claude-sonnet-4-5',
    messages: [
      { role: 'user', content: 'question' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'reasoning trace', signature: 'sig' },
          { type: 'redacted_thinking', data: 'opaque' },
        ],
      },
    ],
  };
  const anchor: ContextAnchor = {
    kind: 'message',
    role: 'assistant',
    contentHash: hashCanonicalText('reasoning trace'),
    occurrence: 0,
  };
  for (const op of ['replace_text', 'placeholder'] as const) {
    const plan: ContextEditPlan = {
      presetIds: [],
      ops: [{ id: `op-${op}`, op, anchor, text: 'edited answer' }],
    };
    const res = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
    assert.equal(res.changed, true);
    const msgs = res.payload.messages as Record<string, unknown>[];
    const blocks = msgs[1]?.content as Record<string, unknown>[];
    assert.equal(blocks.length, 3);
    assert.equal(blocks[0]?.type, 'thinking');
    assert.equal(blocks[1]?.type, 'redacted_thinking');
    assert.deepEqual(blocks[2], { type: 'text', text: 'edited answer' });
  }
});

test('previewContextEdit computes prompt cache invalidation and break-even turns accurately', () => {
  const words = (count: number, word: string) => ` ${word}`.repeat(count);
  const messages: Record<string, unknown>[] = [
    { role: 'system', content: words(1000, 'system') }, // exact 1000 BPE tokens
    { role: 'user', content: words(1000, 'alpha') }, // exact 1000 BPE tokens
    { role: 'assistant', content: words(2000, 'beta') }, // exact 2000 BPE tokens
    { role: 'user', content: words(1000, 'gamma') }, // exact 1000 BPE tokens
    { role: 'assistant', content: words(2000, 'delta') }, // exact 2000 BPE tokens
  ];
  const basePreview = previewContextEdit(
    messages,
    { ops: [], presetIds: [] },
    {
      baselineSource: 'pi-current',
      modelCandidates: ['anthropic/claude-fable-5'],
      timestamp: '2026-12-15T10:00:00Z',
    },
  );
  assert.equal(basePreview.cacheImpact.status, 'no-change');
  assert.equal(basePreview.cacheImpact.pricingSource, 'model');
  assert.equal(basePreview.cacheImpact.rebuildToReadRatio, 12.5);
  const tok = basePreview.items.map((item) => item.originalTokens);

  // 1. Delete middle message (index 2) on Anthropic (ratio 12.5x):
  const midAnchor = basePreview.items[2]?.anchor;
  assert(midAnchor);
  const midPreview = previewContextEdit(
    messages,
    { ops: [{ id: 'del-mid', op: 'delete', anchor: midAnchor }], presetIds: [] },
    {
      baselineSource: 'pi-current',
      modelCandidates: ['anthropic/claude-fable-5'],
      timestamp: '2026-12-15T10:00:00Z',
    },
  );
  const midImpact = midPreview.cacheImpact;
  const expectedPrefix = (tok[0] ?? 0) + (tok[1] ?? 0);
  const expectedInvalidated = (tok[3] ?? 0) + (tok[4] ?? 0);
  const expectedSaved = tok[2] ?? 0;
  assert.equal(midImpact.status, 'payback');
  assert.equal(midImpact.preservedPrefixTokens, expectedPrefix);
  assert.equal(midImpact.invalidatedTokens, expectedInvalidated);
  assert.equal(midImpact.savedTokensPerTurn, expectedSaved);
  assert.equal(midImpact.breakEvenTurns, Math.ceil((expectedInvalidated * 11.5) / expectedSaved));
  assert(midImpact.nextTurnNetExtraUsd !== null && midImpact.nextTurnNetExtraUsd > 0);
  assert(midImpact.savingPerTurnUsd !== null && midImpact.savingPerTurnUsd > 0);

  // 2. Delete very last message (index 4) -> zero cache invalidation, saves immediately (0 turns).
  const tailAnchor = basePreview.items[4]?.anchor;
  assert(tailAnchor);
  const tailPreview = previewContextEdit(
    messages,
    { ops: [{ id: 'del-tail', op: 'delete', anchor: tailAnchor }], presetIds: [] },
    {
      baselineSource: 'pi-current',
      modelCandidates: ['anthropic/claude-fable-5'],
      timestamp: '2026-12-15T10:00:00Z',
    },
  );
  assert.equal(tailPreview.cacheImpact.status, 'no-cache-loss');
  assert.equal(tailPreview.cacheImpact.invalidatedTokens, 0);
  assert.equal(tailPreview.cacheImpact.breakEvenTurns, 0);

  // 3. Delete huge message near end with tiny suffix -> instant gain on Turn 1 (1 turn).
  const instantMessages: Record<string, unknown>[] = [
    { role: 'system', content: words(1000, 'system') },
    { role: 'user', content: words(10000, 'alpha') },
    { role: 'assistant', content: words(100, 'beta') },
  ];
  const instantAnchor = previewContextEdit(
    instantMessages,
    { ops: [], presetIds: [] },
    { baselineSource: 'pi-current' },
  ).items[1]?.anchor;
  assert(instantAnchor);
  const instantPreview = previewContextEdit(
    instantMessages,
    { ops: [{ id: 'del-big', op: 'delete', anchor: instantAnchor }], presetIds: [] },
    {
      baselineSource: 'pi-current',
      modelCandidates: ['anthropic/claude-fable-5'],
      timestamp: '2026-12-15T10:00:00Z',
    },
  );
  assert.equal(instantPreview.cacheImpact.status, 'instant-gain');
  assert.equal(instantPreview.cacheImpact.breakEvenTurns, 1);
  assert(
    instantPreview.cacheImpact.nextTurnNetExtraUsd !== null &&
      instantPreview.cacheImpact.nextTurnNetExtraUsd < 0,
  );

  // 4. DeepSeek peak vs off-peak: off-peak halves USD costs while keeping the same 50x ratio.
  const dsPeak = previewContextEdit(
    messages,
    { ops: [{ id: 'del-mid', op: 'delete', anchor: midAnchor }], presetIds: [] },
    {
      baselineSource: 'pi-current',
      modelCandidates: ['deepseek/deepseek-flash'],
      timestamp: '2026-12-15T02:00:00Z', // 10:00 Beijing Tuesday (peak)
    },
  ).cacheImpact;
  const dsOffPeak = previewContextEdit(
    messages,
    { ops: [{ id: 'del-mid', op: 'delete', anchor: midAnchor }], presetIds: [] },
    {
      baselineSource: 'pi-current',
      modelCandidates: ['deepseek/deepseek-flash'],
      timestamp: '2026-12-15T15:00:00Z', // 23:00 Beijing Tuesday (off-peak)
    },
  ).cacheImpact;
  assert.equal(dsPeak.period, 'peak');
  assert.equal(dsOffPeak.period, 'off-peak');
  assert.equal(dsPeak.rebuildToReadRatio, 50);
  assert.equal(dsPeak.breakEvenTurns, dsOffPeak.breakEvenTurns);
  assert.equal(dsPeak.breakEvenTurns, Math.ceil((expectedInvalidated * 49) / expectedSaved));
  assert(
    dsPeak.cacheMissPenaltyUsd !== null &&
      dsOffPeak.cacheMissPenaltyUsd !== null &&
      Math.abs(dsPeak.cacheMissPenaltyUsd / 2 - dsOffPeak.cacheMissPenaltyUsd) < 1e-9,
  );

  // 5. Known non-caching model (gpt-4, cacheRead = 0) -> no cache invalidation penalty.
  const noCacheImpact = previewContextEdit(
    messages,
    { ops: [{ id: 'del-mid', op: 'delete', anchor: midAnchor }], presetIds: [] },
    {
      baselineSource: 'pi-current',
      modelCandidates: ['openai/gpt-4'],
      timestamp: '2026-12-15T10:00:00Z',
    },
  ).cacheImpact;
  assert.equal(noCacheImpact.status, 'no-cache-loss');
  assert.equal(noCacheImpact.invalidatedTokens, 0);
  assert.equal(noCacheImpact.breakEvenTurns, 0);

  // 6. Unknown model falls back to assumed 90% discount (10x ratio) without fake USD prices.
  const assumedImpact = previewContextEdit(
    messages,
    { ops: [{ id: 'del-mid', op: 'delete', anchor: midAnchor }], presetIds: [] },
    {
      baselineSource: 'pi-current',
      modelCandidates: ['custom/unknown-model'],
      timestamp: '2026-12-15T10:00:00Z',
    },
  ).cacheImpact;
  assert.equal(assumedImpact.pricingSource, 'assumed');
  assert.equal(assumedImpact.rebuildToReadRatio, 10);
  assert.equal(assumedImpact.cacheMissPenaltyUsd, null);
  assert.equal(assumedImpact.breakEvenTurns, Math.ceil((expectedInvalidated * 9) / expectedSaved));

  // 7. Growing text cannot pay back via subsequent turns -> status 'never'.
  const growImpact = previewContextEdit(
    messages,
    {
      ops: [{ id: 'grow-mid', op: 'replace_text', anchor: midAnchor, text: words(3000, 'zeta') }],
      presetIds: [],
    },
    {
      baselineSource: 'pi-current',
      modelCandidates: ['anthropic/claude-fable-5'],
      timestamp: '2026-12-15T10:00:00Z',
    },
  ).cacheImpact;
  assert.equal(growImpact.status, 'never');
  assert.equal(growImpact.breakEvenTurns, null);

  // 8. Editing only the tail of system prompt preserves the unchanged prefix tokens.
  const sysPrefix = words(800, 'prefix');
  const sysTail = words(200, 'suffix');
  const sysMessages: Record<string, unknown>[] = [
    { role: 'system', content: `${sysPrefix}${sysTail}` },
    { role: 'user', content: words(100, 'user') },
  ];
  const sysBase = previewContextEdit(
    sysMessages,
    { ops: [], presetIds: [] },
    { baselineSource: 'pi-current' },
  );
  const sysTailEdit = previewContextEdit(
    sysMessages,
    {
      ops: [{ id: 'trim-sys', op: 'replace_text', anchor: { kind: 'system' }, text: sysPrefix }],
      presetIds: [],
    },
    {
      baselineSource: 'pi-current',
      modelCandidates: ['anthropic/claude-fable-5'],
      timestamp: '2026-12-15T10:00:00Z',
    },
  ).cacheImpact;
  const userTok = sysBase.items[1]?.originalTokens ?? 0;
  assert.equal(sysTailEdit.preservedPrefixTokens, 800);
  assert.equal(sysTailEdit.invalidatedTokens, userTok);
});

test('Anthropic multi-tool_result preset placeholder matches preview and rewrite', () => {
  const bigA = 'alpha tool output line '.repeat(500);
  const bigB = 'beta tool output line '.repeat(500);
  const payload = {
    model: 'claude-test',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Run both' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu_a', name: 'read', input: {} },
          { type: 'tool_use', id: 'tu_b', name: 'grep', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_a', content: bigA },
          { type: 'tool_result', tool_use_id: 'tu_b', content: bigB },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
      { role: 'user', content: [{ type: 'text', text: 'Turn 2' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Answer 2' }] },
      { role: 'user', content: [{ type: 'text', text: 'Turn 3' }] },
    ],
  };
  const canonical = anthropicMessages(payload);
  const plan: ContextEditPlan = { ops: [], presetIds: ['builtin-slim-old-tools'] };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assert.equal(rewritten.changed, true);
  assert.equal(rewritten.summary.placeholderCount, 2);
  assert.equal(preview.placeholderCount, 2);
  assert.equal(preview.modifiedCount, rewritten.summary.modifiedCount);
  assert.equal(preview.strippedReasoningCount, rewritten.summary.strippedReasoningCount);
  assert.equal(preview.unmatchedOps, rewritten.summary.unmatchedOps);
  assert.equal(preview.earliestChangedIndex, rewritten.summary.earliestChangedIndex);
  const item = preview.items[2];
  assert(item);
  assert.equal(item.anchor.kind, 'message');
  assert.equal(item.status, 'placeholder');
  const msgs = rewritten.payload.messages as Array<{ content: Array<Record<string, unknown>> }>;
  assert.equal(msgs[2]?.content.length, 2);
  assert.equal(item.effectiveText, extractVisibleText(msgs[2]?.content));
  assert.match(
    String(msgs[2]?.content[0]?.content),
    /\[Tool output omitted by Context Loom: read, ~[\d,]+ tokens\]/,
  );
  assert.match(
    String(msgs[2]?.content[1]?.content),
    /\[Tool output omitted by Context Loom: grep, ~[\d,]+ tokens\]/,
  );

  const keepPlan: ContextEditPlan = {
    ops: [{ id: 'keep-msg', op: 'keep', anchor: item.anchor }],
    presetIds: ['builtin-slim-old-tools'],
  };
  const keepPreview = previewContextEdit(canonical, keepPlan, { baselineSource: 'latest-request' });
  const keepRewrite = rewriteRequestPayload(payload, keepPlan, { appliedRevision: 2 });
  assert.equal(keepPreview.placeholderCount, 0);
  assert.equal(keepPreview.changedCount, 0);
  assert.equal(keepPreview.unmatchedOps, 0);
  assert.equal(keepRewrite.changed, false);
  assert.equal(keepRewrite.summary.placeholderCount, 0);
  assert.equal(keepRewrite.summary.matchedOps, 1);
  assert.equal(keepRewrite.summary.unmatchedOps, 0);
});

test('Anthropic message-level placeholder and replace_text on tool_result messages match preview and rewrite', () => {
  const bigA = 'alpha tool output line '.repeat(500);
  const bigB = 'beta tool output line '.repeat(500);
  const buildPayload = (mixed: boolean) => ({
    model: 'claude-test',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Run both' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu_a', name: 'read', input: {} },
          { type: 'tool_use', id: 'tu_b', name: 'grep', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_a', content: bigA },
          { type: 'tool_result', tool_use_id: 'tu_b', content: bigB },
          ...(mixed ? [{ type: 'text', text: 'see results' }] : []),
        ],
      },
    ],
  });
  for (const mixed of [false, true]) {
    const payload = buildPayload(mixed);
    const canonical = anthropicMessages(payload);
    const baseline = previewContextEdit(
      canonical,
      { ops: [], presetIds: [] },
      { baselineSource: 'latest-request' },
    );
    const anchor = baseline.items[2]?.anchor;
    assert(anchor);
    assert.equal(anchor.kind, 'message');

    const placeholderPlan: ContextEditPlan = {
      presetIds: [],
      ops: [{ id: 'ph', op: 'placeholder', anchor, text: '[omitted]' }],
    };
    const placeholderPreview = previewContextEdit(canonical, placeholderPlan, {
      baselineSource: 'latest-request',
    });
    const placeholderRewrite = rewriteRequestPayload(payload, placeholderPlan, {
      appliedRevision: 1,
    });
    const placeholderBlocks =
      (placeholderRewrite.payload.messages as Array<{ content: Array<Record<string, unknown>> }>)[2]
        ?.content ?? [];
    assert.deepEqual(
      placeholderBlocks.map((b) => b.type),
      ['tool_result', 'tool_result'],
    );
    assert.deepEqual(
      placeholderBlocks.map((b) => b.tool_use_id),
      ['tu_a', 'tu_b'],
    );
    assert.deepEqual(
      placeholderBlocks.map((b) => b.content),
      ['[omitted]', '[omitted]'],
    );
    const placeholderItem = placeholderPreview.items[2];
    assert(placeholderItem);
    assert.equal(placeholderItem.status, 'placeholder');
    assert.equal(placeholderItem.effectiveText, extractVisibleText(placeholderBlocks));
    assert.equal(placeholderPreview.placeholderCount, 2);
    assert.equal(placeholderRewrite.summary.placeholderCount, 2);
    assert.equal(placeholderPreview.modifiedCount, placeholderRewrite.summary.modifiedCount);
    assert.equal(placeholderPreview.unmatchedOps, placeholderRewrite.summary.unmatchedOps);
    assert.equal(
      placeholderPreview.earliestChangedIndex,
      placeholderRewrite.summary.earliestChangedIndex,
    );

    const replacePlan: ContextEditPlan = {
      presetIds: [],
      ops: [{ id: 'rt', op: 'replace_text', anchor, text: 'summarized results' }],
    };
    const replacePreview = previewContextEdit(canonical, replacePlan, {
      baselineSource: 'latest-request',
    });
    const replaceRewrite = rewriteRequestPayload(payload, replacePlan, { appliedRevision: 2 });
    const replaceBlocks =
      (replaceRewrite.payload.messages as Array<{ content: Array<Record<string, unknown>> }>)[2]
        ?.content ?? [];
    const replaceItem = replacePreview.items[2];
    assert(replaceItem);
    assert.equal(replaceItem.status, 'modified');
    assert.equal(replaceItem.effectiveText, extractVisibleText(replaceBlocks));
    assert.equal(replacePreview.modifiedCount, replaceRewrite.summary.modifiedCount);
    assert.equal(replacePreview.placeholderCount, 0);
    assert.equal(replaceRewrite.summary.placeholderCount, 0);
    assert.equal(replacePreview.unmatchedOps, replaceRewrite.summary.unmatchedOps);
    assert.equal(replacePreview.earliestChangedIndex, replaceRewrite.summary.earliestChangedIndex);
    assert.equal(replaceBlocks.length, 3);
    assert.equal(replaceBlocks[0]?.type, 'tool_result');
    assert.equal(replaceBlocks[0]?.content, bigA);
    assert.equal(replaceBlocks[1]?.type, 'tool_result');
    assert.equal(replaceBlocks[1]?.content, bigB);
    assert.equal(replaceBlocks.at(-1)?.type, 'text');
    assert.equal(replaceBlocks.at(-1)?.text, 'summarized results');
  }
});

test('Anthropic preset 占位加自定义 placeholder 覆盖时替换全部 tool_result 内容', () => {
  const bigA = 'alpha tool output line '.repeat(500);
  const bigB = 'beta tool output line '.repeat(500);
  const payload = {
    model: 'claude-test',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Run both' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu_a', name: 'read', input: {} },
          { type: 'tool_use', id: 'tu_b', name: 'grep', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_a', content: bigA },
          { type: 'tool_result', tool_use_id: 'tu_b', content: bigB },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
    ],
  };
  const canonical = anthropicMessages(payload);
  const baseline = previewContextEdit(
    canonical,
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const anchor = baseline.items[2]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: ['builtin-slim-old-tools'],
    ops: [{ id: 'custom-ph', op: 'placeholder', anchor, text: '[my custom note]' }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  const msgs = rewritten.payload.messages as Array<{ content: Array<Record<string, unknown>> }>;
  const blocks = msgs[2]?.content ?? [];
  assert.deepEqual(
    blocks.map((b) => b.type),
    ['tool_result', 'tool_result'],
  );
  assert.deepEqual(
    blocks.map((b) => b.tool_use_id),
    ['tu_a', 'tu_b'],
  );
  assert.deepEqual(
    blocks.map((b) => b.content),
    ['[my custom note]', '[my custom note]'],
  );
  assert.equal(JSON.stringify(rewritten.payload).includes('alpha tool output line'), false);
  assert.equal(JSON.stringify(rewritten.payload).includes('beta tool output line'), false);
  const assistantBlocks = (msgs[1]?.content ?? []) as Array<Record<string, unknown>>;
  assert.deepEqual(
    assistantBlocks.filter((b) => b.type === 'tool_use').map((b) => b.id),
    ['tu_a', 'tu_b'],
  );
  const item = preview.items[2];
  assert(item);
  assert.equal(item.status, 'placeholder');
  assert.equal(item.effectiveText, extractVisibleText(blocks));
  assert.equal(preview.placeholderCount, 2);
  assert.equal(rewritten.summary.placeholderCount, 2);
  assert.equal(rewritten.summary.matchedOps, 1);
  assert.equal(preview.unmatchedOps, 0);
  assert.equal(rewritten.summary.unmatchedOps, 0);
});

test('Anthropic deleting multi-tool_result user message removes paired assistant tool_use', () => {
  const payload = {
    model: 'claude-test',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Run both' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu_a', name: 'read', input: {} },
          { type: 'tool_use', id: 'tu_b', name: 'grep', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_a', content: 'result a' },
          { type: 'tool_result', tool_use_id: 'tu_b', content: 'result b' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
    ],
  };
  const canonical = anthropicMessages(payload);
  const baseline = previewContextEdit(
    canonical,
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const msgAnchor = baseline.items[2]?.anchor;
  assert(msgAnchor);
  assert.equal(msgAnchor.kind, 'message');
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'del', op: 'delete', anchor: msgAnchor }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assert.equal(rewritten.changed, true);
  assert.equal(rewritten.summary.matchedOps, 1);
  assert.equal(rewritten.summary.unmatchedOps, 0);
  const msgs = rewritten.payload.messages as Array<{ content: unknown }>;
  const serialized = JSON.stringify(msgs);
  assert.equal(serialized.includes('"type":"tool_use"'), false);
  assert.equal(serialized.includes('"type":"tool_result"'), false);
  assert.equal(msgs.length, 2);
  assert.equal(preview.items[1]?.status, 'paired-deleted');
  assert.equal(preview.items[2]?.status, 'deleted');
  assert.equal(preview.earliestChangedIndex, rewritten.summary.earliestChangedIndex);
  assert.equal(preview.unmatchedOps, rewritten.summary.unmatchedOps);
  assert.equal(preview.placeholderCount, rewritten.summary.placeholderCount);
});

test('Anthropic deleting one tool_use removes paired tool_result from multi-block message', () => {
  const payload = {
    model: 'claude-test',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Run both' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Calling tools' },
          { type: 'tool_use', id: 'tu_a', name: 'read', input: {} },
          { type: 'tool_use', id: 'tu_b', name: 'grep', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_a', content: 'result a' },
          { type: 'tool_result', tool_use_id: 'tu_b', content: 'result b' },
          { type: 'text', text: 'see results' },
        ],
      },
    ],
  };
  const canonical = anthropicMessages(payload);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'del-call', op: 'delete', anchor: { kind: 'tool_call', callId: 'tu_a' } }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assert.equal(rewritten.changed, true);
  const msgs = rewritten.payload.messages as Array<{
    content: Array<Record<string, unknown>>;
  }>;
  const assistantBlocks = msgs[1]?.content ?? [];
  const userBlocks = msgs[2]?.content ?? [];
  assert.deepEqual(
    assistantBlocks.map((b) => b.type),
    ['text', 'tool_use'],
  );
  assert.equal(assistantBlocks[1]?.id, 'tu_b');
  assert.equal(
    userBlocks.some((b) => b.type === 'tool_result' && b.tool_use_id === 'tu_a'),
    false,
  );
  assert.equal(
    userBlocks.some((b) => b.type === 'tool_result' && b.tool_use_id === 'tu_b'),
    true,
  );
  assert.equal(userBlocks.at(-1)?.type, 'text');
  const assistantItem = preview.items[1];
  const userItem = preview.items[2];
  assert(assistantItem);
  assert(userItem);
  assert.equal(assistantItem.status, 'modified');
  assert.equal(userItem.status, 'modified');
  assert.equal(assistantItem.effectiveText, extractVisibleText(assistantBlocks));
  assert.equal(userItem.effectiveText, extractVisibleText(userBlocks));
  assert.equal(preview.modifiedCount, rewritten.summary.modifiedCount);
  assert.equal(preview.placeholderCount, rewritten.summary.placeholderCount);
  assert.equal(preview.unmatchedOps, rewritten.summary.unmatchedOps);
  assert.equal(preview.earliestChangedIndex, rewritten.summary.earliestChangedIndex);
});

test('Anthropic 并行 tool_use 全部删除时多块 tool_result 预览带出撤销所需锚点', () => {
  const payload = {
    model: 'claude-test',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Run both' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu_a', name: 'read', input: {} },
          { type: 'tool_use', id: 'tu_b', name: 'grep', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_a', content: 'result a' },
          { type: 'tool_result', tool_use_id: 'tu_b', content: 'result b' },
        ],
      },
    ],
  };
  const canonical = anthropicMessages(payload);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      { id: 'del-a', op: 'delete', anchor: { kind: 'tool_call', callId: 'tu_a', block: true } },
      { id: 'del-b', op: 'delete', anchor: { kind: 'tool_call', callId: 'tu_b', block: true } },
    ],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assert.equal(preview.items[1]?.status, 'paired-deleted');
  assert.equal(preview.items[2]?.status, 'paired-deleted');
  assert.deepEqual(preview.items[2]?.pairedWithCallIds, ['tu_a', 'tu_b']);
  assert.equal(preview.items[2]?.opId, 'del-a');
  const msgs = rewritten.payload.messages as Array<{ role: string }>;
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]?.role, 'user');
  assertCountsMatch(preview, rewritten.summary);
});

test('清空单文本消息在 Chat/Anthropic/Responses 预览与转发中均删除消息', () => {
  const chatPayload = {
    model: 'gpt-test',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
    ],
  };
  const chatMessages = requestContext(chatPayload).messages as Record<string, unknown>[];
  const chatAnchor = previewContextEdit(
    chatMessages,
    { ops: [], presetIds: [] },
    {
      baselineSource: 'latest-request',
    },
  ).items[0]?.anchor;
  assert(chatAnchor);
  const chatPlan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'clear', op: 'replace_text', anchor: chatAnchor, text: '' }],
  };
  const chatPreview = previewContextEdit(chatMessages, chatPlan, {
    baselineSource: 'latest-request',
  });
  const chatRewrite = rewriteRequestPayload(chatPayload, chatPlan, { appliedRevision: 1 });
  assert.equal(chatPreview.items[0]?.status, 'deleted');
  const chatMessagesOut = chatRewrite.payload.messages as Array<{ role: string }>;
  assert.equal(chatMessagesOut.length, 1);
  assert.equal(chatMessagesOut[0]?.role, 'assistant');
  assertCountsMatch(chatPreview, chatRewrite.summary);

  const anthropicPayload = {
    model: 'claude-test',
    system: 'rules',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
    ],
  };
  const anthropicCanonical = anthropicMessages(anthropicPayload);
  const anthropicUser = previewContextEdit(
    anthropicCanonical,
    { ops: [], presetIds: [] },
    {
      baselineSource: 'latest-request',
    },
  ).items.find((item) => item.role === 'user');
  assert(anthropicUser);
  const anthropicPlan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'clear', op: 'replace_text', anchor: anthropicUser.anchor, text: '' }],
  };
  const anthropicPreview = previewContextEdit(anthropicCanonical, anthropicPlan, {
    baselineSource: 'latest-request',
  });
  const anthropicRewrite = rewriteRequestPayload(anthropicPayload, anthropicPlan, {
    appliedRevision: 1,
  });
  assert.equal(anthropicPreview.items[anthropicUser.index]?.status, 'deleted');
  const anthropicMessagesOut = anthropicRewrite.payload.messages as Array<{ role: string }>;
  assert.equal(anthropicMessagesOut.length, 1);
  assert.equal(anthropicMessagesOut[0]?.role, 'assistant');
  assertCountsMatch(anthropicPreview, anthropicRewrite.summary);

  const responsesPayload = {
    model: 'gpt-test',
    instructions: 'rules',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi' }] },
    ],
  };
  const responsesCanonical = requestContext(responsesPayload).messages as Record<string, unknown>[];
  const responsesUser = previewContextEdit(
    responsesCanonical,
    { ops: [], presetIds: [] },
    {
      baselineSource: 'latest-request',
    },
  ).items.find((item) => item.role === 'user');
  assert(responsesUser);
  const responsesPlan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'clear', op: 'replace_text', anchor: responsesUser.anchor, text: '' }],
  };
  const responsesPreview = previewContextEdit(responsesCanonical, responsesPlan, {
    baselineSource: 'latest-request',
  });
  const responsesRewrite = rewriteRequestPayload(responsesPayload, responsesPlan, {
    appliedRevision: 1,
  });
  assert.equal(responsesPreview.items[responsesUser.index]?.status, 'deleted');
  const responsesInput = responsesRewrite.payload.input as Array<{ role?: string }>;
  assert.equal(responsesInput.length, 1);
  assert.equal(responsesInput[0]?.role, 'assistant');
  assertCountsMatch(responsesPreview, responsesRewrite.summary);
});

test('清空工具结果与带 tool_calls 消息时联动清理配对，预览与转发一致', () => {
  // Chat: clearing a tool result drops its assistant tool_call as well.
  const chatToolPayload = {
    model: 'gpt-test',
    messages: [
      { role: 'user', content: 'run' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'f', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_a', content: 'result' },
    ],
  };
  const chatToolMessages = requestContext(chatToolPayload).messages as Record<string, unknown>[];
  const chatToolBase = previewContextEdit(
    chatToolMessages,
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const chatResultAnchor = chatToolBase.items.find(
    (item) => item.anchor.kind === 'tool_result',
  )?.anchor;
  assert(chatResultAnchor);
  const chatToolPlan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'clear-result', op: 'replace_text', anchor: chatResultAnchor, text: '' }],
  };
  const chatToolPreview = previewContextEdit(chatToolMessages, chatToolPlan, {
    baselineSource: 'latest-request',
  });
  const chatToolRewrite = rewriteRequestPayload(chatToolPayload, chatToolPlan, {
    appliedRevision: 1,
  });
  assert.equal(chatToolPreview.items[1]?.status, 'paired-deleted');
  assert.equal(chatToolPreview.items[2]?.status, 'deleted');
  assertCountsMatch(chatToolPreview, chatToolRewrite.summary);
  const chatToolOut = chatToolRewrite.payload.messages as Array<Record<string, unknown>>;
  assert.equal(chatToolOut.length, 1);
  assert.equal(chatToolOut[0]?.role, 'user');

  // Chat: clearing assistant text alongside tool_calls keeps calls and tool results.
  const chatAssistantPayload = {
    model: 'gpt-test',
    messages: [
      { role: 'user', content: 'run' },
      {
        role: 'assistant',
        content: 'checking',
        tool_calls: [{ id: 'call_b', type: 'function', function: { name: 'g', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_b', content: 'result' },
    ],
  };
  const chatAssistantMessages = requestContext(chatAssistantPayload).messages as Record<
    string,
    unknown
  >[];
  const chatAssistantBase = previewContextEdit(
    chatAssistantMessages,
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const chatAssistantAnchor = chatAssistantBase.items[1]?.anchor;
  assert(chatAssistantAnchor);
  const chatAssistantPlan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'clear-assistant', op: 'replace_text', anchor: chatAssistantAnchor, text: '' }],
  };
  const chatAssistantPreview = previewContextEdit(chatAssistantMessages, chatAssistantPlan, {
    baselineSource: 'latest-request',
  });
  const chatAssistantRewrite = rewriteRequestPayload(chatAssistantPayload, chatAssistantPlan, {
    appliedRevision: 1,
  });
  assert.equal(chatAssistantPreview.items[1]?.status, 'modified');
  assert.equal(chatAssistantPreview.items[1]?.effectiveText, '');
  assert.equal(chatAssistantPreview.items[2]?.status, 'unchanged');
  assert.equal(chatAssistantPreview.deletedCount, 0);
  assert.equal(chatAssistantPreview.modifiedCount, 1);
  assertCountsMatch(chatAssistantPreview, chatAssistantRewrite.summary);
  const chatAssistantOut = chatAssistantRewrite.payload.messages as Array<Record<string, unknown>>;
  assert.equal(chatAssistantOut.length, 3);
  assert.equal(chatAssistantOut[0]?.role, 'user');
  assert.equal(chatAssistantOut[1]?.content, '');
  const chatAssistantCalls = chatAssistantOut[1]?.tool_calls;
  assert.ok(Array.isArray(chatAssistantCalls));
  assert.equal(chatAssistantCalls.length, 1);
  assert.equal(chatAssistantOut[2]?.role, 'tool');
  assert.equal(chatAssistantOut[2]?.tool_call_id, 'call_b');

  // Responses: clearing function_call_output removes the paired function_call.
  const responsesPayload = {
    model: 'gpt-test',
    instructions: 'base',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      { type: 'function_call', call_id: 'fc_1', name: 'f', arguments: '{}' },
      { type: 'function_call_output', call_id: 'fc_1', output: 'result' },
    ],
  };
  const responsesMessages = requestContext(responsesPayload).messages as Record<string, unknown>[];
  const responsesBase = previewContextEdit(
    responsesMessages,
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const responsesResultItem = responsesBase.items.find(
    (item) => item.anchor.kind === 'tool_result',
  );
  const responsesAssistantIndex = responsesBase.items.find((item) => item.hasToolCalls)?.index;
  assert(responsesResultItem?.anchor);
  assert(responsesAssistantIndex !== undefined);
  const responsesPlan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'clear-output', op: 'replace_text', anchor: responsesResultItem.anchor, text: '' }],
  };
  const responsesPreview = previewContextEdit(responsesMessages, responsesPlan, {
    baselineSource: 'latest-request',
  });
  const responsesRewrite = rewriteRequestPayload(responsesPayload, responsesPlan, {
    appliedRevision: 1,
  });
  assert.equal(responsesPreview.items[responsesAssistantIndex]?.status, 'paired-deleted');
  assert.equal(responsesPreview.items[responsesResultItem.index]?.status, 'deleted');
  assertCountsMatch(responsesPreview, responsesRewrite.summary);
  const responsesOut = responsesRewrite.payload.input as Array<Record<string, unknown>>;
  assert.equal(responsesOut.length, 1);
  assert.equal(responsesOut[0]?.role, 'user');
});

test('Responses pi-current 清空 assistant 文本时保留 reasoning 与 tool call，且预览与转发一致', () => {
  const canonical = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'running' }],
      reasoning_content: 'plan',
      tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'bash', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_a', name: 'bash', content: 'out a' },
  ];
  const payload = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'plan' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'running' }] },
      { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'bash', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'out a' },
    ],
  };
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    {
      baselineSource: 'pi-current',
    },
  );
  const anchor = baseline.items[2]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'clear', op: 'replace_text', anchor, text: '' }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  assert.equal(preview.items[2]?.status, 'modified');
  assert.equal(preview.items[2]?.effectiveText, '');
  assert.equal(preview.items[2]?.textCleared, true);
  assert.equal(preview.deletedCount, 0);
  assert.equal(preview.modifiedCount, 1);
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertCountsMatch(preview, rewritten.summary);
  const input = rewritten.payload.input as Array<Record<string, unknown>>;
  assert.equal(input.length, 4);
  assert.equal(input.filter((item) => item.type === 'reasoning').length, 1);
  assert.equal(input.filter((item) => item.type === 'function_call').length, 1);
  assert.equal(input.filter((item) => item.type === 'function_call_output').length, 1);
  assert.equal(
    input.filter((item) => item.type === 'message' && item.role === 'assistant').length,
    0,
  );
});

test('Responses pi-current 分组路径清空 instructions 时预览与转发一致', () => {
  const canonical = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
  ];
  const payload = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
  };
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  );
  const anchor = baseline.items[0]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'clear-sys', op: 'replace_text', anchor, text: '' }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  assert.equal(preview.deletedCount, 1);
  assert.equal(preview.modifiedCount, 0);
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assert.equal(rewritten.changed, true);
  assert.equal(rewritten.payload.instructions, undefined);
  assert.equal(rewritten.summary.deletedCount, 1);
  assert.equal(rewritten.summary.modifiedCount, 0);
  assertCountsMatch(preview, rewritten.summary);
});

test('Anthropic pi-current 删除含多个 tool_use 的 assistant 消息时计数与预览一致', () => {
  const canonical = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'running' },
        { type: 'tool_use', id: 'tu_a', name: 'bash', input: {} },
        { type: 'tool_use', id: 'tu_b', name: 'read', input: {} },
      ],
    },
    { role: 'tool', tool_call_id: 'tu_a', content: 'out a' },
    { role: 'tool', tool_call_id: 'tu_b', content: 'out b' },
  ];
  const payload = {
    model: 'claude-test',
    system: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'running' },
          { type: 'tool_use', id: 'tu_a', name: 'bash', input: {} },
          { type: 'tool_use', id: 'tu_b', name: 'read', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_a', content: 'out a' },
          { type: 'tool_result', tool_use_id: 'tu_b', content: 'out b' },
        ],
      },
    ],
  };
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    {
      baselineSource: 'pi-current',
    },
  );
  const anchor = baseline.items[2]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'del', op: 'delete', anchor }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  assert.deepEqual(
    preview.items.map((item) => item.status),
    ['unchanged', 'unchanged', 'deleted', 'paired-deleted', 'paired-deleted'],
  );
  assert.equal(preview.deletedCount, 3);
  assert.equal(preview.modifiedCount, 0);
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertCountsMatch(preview, rewritten.summary);
  const messages = rewritten.payload.messages as Array<Record<string, unknown>>;
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.role, 'user');
});

test('system-anchored insert_after is unmatched in preview and all rewriters', () => {
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      { id: 'ins', op: 'insert_after', anchor: { kind: 'system' }, role: 'user', text: 'extra' },
    ],
  };
  const anthropic = {
    model: 'claude-test',
    system: 'Rules',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] },
    ],
  };
  const aPreview = previewContextEdit(anthropicMessages(anthropic), plan, {
    baselineSource: 'latest-request',
  });
  const aRewrite = rewriteRequestPayload(anthropic, plan, { appliedRevision: 1 });
  assert.equal(aPreview.unmatchedOps, 1);
  assert.equal(aPreview.changedCount, 0);
  assert.equal(aPreview.earliestChangedIndex, null);
  assert.equal(aRewrite.changed, false);
  assert.equal(aRewrite.summary.matchedOps, 0);
  assert.equal(aRewrite.summary.unmatchedOps, 1);
  assert.equal(aRewrite.summary.insertedCount, 0);
  assert.equal(aRewrite.summary.earliestChangedIndex, null);

  const chat = {
    model: 'gpt-test',
    messages: [
      { role: 'system', content: 'Rules' },
      { role: 'user', content: 'Hi' },
    ],
  };
  const cPreview = previewContextEdit(chat.messages, plan, { baselineSource: 'latest-request' });
  const cRewrite = rewriteRequestPayload(chat, plan, { appliedRevision: 2 });
  assert.equal(cPreview.unmatchedOps, 1);
  assert.equal(cPreview.changedCount, 0);
  assert.equal(cRewrite.changed, false);
  assert.equal(cRewrite.summary.unmatchedOps, 1);
});

test('preview earliestChangedIndex matches rewrite for after-message and tail inserts', () => {
  const anthropic = {
    model: 'claude-test',
    system: 'Rules',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Reply' }] },
    ],
  };
  const canonical = anthropicMessages(anthropic);
  const baseline = previewContextEdit(
    canonical,
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const userAnchor = baseline.items[1]?.anchor;
  assert(userAnchor);
  const afterPlan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'a1', op: 'insert_after', anchor: userAnchor, role: 'user', text: 'extra' }],
  };
  const afterPreview = previewContextEdit(canonical, afterPlan, {
    baselineSource: 'latest-request',
  });
  const afterRewrite = rewriteRequestPayload(anthropic, afterPlan, { appliedRevision: 1 });
  assert.equal(afterPreview.unmatchedOps, 0);
  // Inserting after message 1 leaves messages 0 and 1 intact; invalidation starts at index 2.
  assert.equal(afterPreview.earliestChangedIndex, 2);
  assert.equal(afterRewrite.summary.earliestChangedIndex, afterPreview.earliestChangedIndex);
  assert.equal(afterRewrite.summary.unmatchedOps, 0);
  assert.equal(
    afterPreview.cacheImpact.preservedPrefixTokens,
    (afterPreview.items[0]?.originalTokens ?? 0) + (afterPreview.items[1]?.originalTokens ?? 0),
  );

  // Inserting after the last message has the same cache impact as tail insertion (no prefix loss).
  const lastAnchor = baseline.items[2]?.anchor;
  assert(lastAnchor);
  const afterLastPlan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'a2', op: 'insert_after', anchor: lastAnchor, role: 'user', text: 'tail' }],
  };
  const afterLastPreview = previewContextEdit(canonical, afterLastPlan, {
    baselineSource: 'latest-request',
  });
  const afterLastRewrite = rewriteRequestPayload(anthropic, afterLastPlan, { appliedRevision: 2 });
  assert.equal(afterLastPreview.earliestChangedIndex, 3);
  assert.equal(afterLastRewrite.summary.earliestChangedIndex, 3);
  assert.equal(afterLastPreview.cacheImpact.invalidatedTokens, 0);

  const tailPlan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 't1', op: 'insert_after', anchor: { kind: 'tail' }, role: 'user', text: 'tail' }],
  };
  const tailPreview = previewContextEdit(canonical, tailPlan, {
    baselineSource: 'latest-request',
  });
  const tailRewrite = rewriteRequestPayload(anthropic, tailPlan, { appliedRevision: 2 });
  assert.equal(tailPreview.earliestChangedIndex, 3);
  assert.equal(tailRewrite.summary.earliestChangedIndex, tailPreview.earliestChangedIndex);
  assert.equal(tailPreview.cacheImpact.invalidatedTokens, 0);
});

test('preview accumulates strippedReasoningCount alongside placeholder and replace_text', () => {
  const buildPayload = () => ({
    model: 'claude-test',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Start' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'old thought', signature: 'sig' },
          { type: 'text', text: 'answer' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'Turn 2' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'answer 2' }] },
      { role: 'user', content: [{ type: 'text', text: 'Turn 3' }] },
    ],
  });
  for (const op of ['placeholder', 'replace_text'] as const) {
    const payload = buildPayload();
    const canonical = anthropicMessages(payload);
    const anchor: ContextAnchor = {
      kind: 'message',
      role: 'assistant',
      contentHash: hashCanonicalText('answer'),
      occurrence: 0,
    };
    const plan: ContextEditPlan = {
      presetIds: ['builtin-strip-old-reasoning'],
      ops: [{ id: 'm1', op, anchor, text: 'edited' }],
    };
    const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
    const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
    assert.equal(rewritten.changed, true);
    assert.equal(rewritten.summary.strippedReasoningCount, 1);
    assert.equal(preview.strippedReasoningCount, rewritten.summary.strippedReasoningCount);
    assert.equal(preview.placeholderCount, rewritten.summary.placeholderCount);
    assert.equal(preview.modifiedCount, rewritten.summary.modifiedCount);
    assert.equal(preview.earliestChangedIndex, rewritten.summary.earliestChangedIndex);
    assert.equal(preview.items[1]?.reasoningStripped, true);
    const msgs = rewritten.payload.messages as Array<{
      content: Array<Record<string, unknown>>;
    }>;
    assert.equal(
      msgs[1]?.content.some((b) => b.type === 'thinking'),
      false,
    );
    assert.equal(preview.items[1]?.effectiveText, extractVisibleText(msgs[1]?.content));
  }
});

test('Anthropic block delete on a multi-block message refreshes preview effective text and tokens', () => {
  const bigA = 'alpha tool output line '.repeat(300);
  const bigB = 'beta tool output line '.repeat(300);
  const payload = {
    model: 'claude-test',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Run both' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu_a', name: 'read', input: {} },
          { type: 'tool_use', id: 'tu_b', name: 'grep', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_a', content: bigA },
          { type: 'tool_result', tool_use_id: 'tu_b', content: bigB },
          { type: 'text', text: 'see results' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
    ],
  };
  const canonical = anthropicMessages(payload);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'del-a', op: 'delete', anchor: { kind: 'tool_result', callId: 'tu_a' } }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  const msgs = rewritten.payload.messages as Array<{ content: Array<Record<string, unknown>> }>;
  const userBlocks = msgs[2]?.content ?? [];
  const userItem = preview.items[2];
  assert(userItem);
  assert.equal(userItem.effectiveText, extractVisibleText(userBlocks));
  assert.match(userItem.effectiveText, /beta tool output line/);
  assert.match(userItem.effectiveText, /see results/);
  assert.equal(userItem.effectiveText.includes('alpha tool output line'), false);
  assert.equal(userItem.textCleared, undefined);
  assert.equal(userItem.effectiveTokens > 0, true);
  assert.equal(userItem.effectiveTokens < userItem.originalTokens, true);
  const sumOriginal = preview.items.reduce((sum, item) => sum + item.originalTokens, 0);
  const sumEffective = preview.items.reduce((sum, item) => sum + item.effectiveTokens, 0);
  assert.equal(preview.totalOriginalTokens, sumOriginal);
  assert.equal(preview.totalEffectiveTokens, sumEffective);
  assert.equal(preview.tokenDelta, sumEffective - sumOriginal);
  assert.equal(preview.tokenDelta < 0, true);
  assert.equal(preview.cacheImpact.savedTokensPerTurn, sumOriginal - sumEffective);
  const earliest = preview.earliestChangedIndex;
  assert.notEqual(earliest, null);
  const expectedInvalidated = preview.items
    .slice(earliest as number)
    .reduce((sum, item) => sum + item.effectiveTokens, 0);
  assert.equal(preview.cacheImpact.invalidatedTokens, expectedInvalidated);
  assert.equal(preview.cacheImpact.status === 'no-change', false);
  assertCountsMatch(preview, rewritten.summary);
  assert.equal(preview.modifiedCount, 2);
  assert.equal(preview.deletedCount, 0);
  assert.equal(preview.placeholderCount, 0);
  assert.equal(preview.strippedReasoningCount, 0);
});

test('Anthropic block-level delete/replace with preset or message-level placeholder keep preview and rewrite counts aligned', () => {
  const bigA = 'alpha tool output line '.repeat(500);
  const bigB = 'beta tool output line '.repeat(500);
  const buildPayload = () => ({
    model: 'claude-test',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Run both' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu_a', name: 'read', input: {} },
          { type: 'tool_use', id: 'tu_b', name: 'grep', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_a', content: bigA },
          { type: 'tool_result', tool_use_id: 'tu_b', content: bigB },
          { type: 'text', text: 'see results' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
      { role: 'user', content: [{ type: 'text', text: 'Turn 2' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Answer 2' }] },
      { role: 'user', content: [{ type: 'text', text: 'Turn 3' }] },
    ],
  });
  const baselinePayload = buildPayload();
  const baseline = previewContextEdit(
    anthropicMessages(baselinePayload),
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const targetAnchor = baseline.items[2]?.anchor;
  assert(targetAnchor);
  const cases: Array<{
    name: string;
    plan: ContextEditPlan;
    expected: { modified: number; placeholder: number; deleted: number; stripped: number };
  }> = [
    {
      name: 'preset + block delete',
      plan: {
        presetIds: ['builtin-slim-old-tools'],
        ops: [{ id: 'del-a', op: 'delete', anchor: { kind: 'tool_result', callId: 'tu_a' } }],
      },
      expected: { modified: 2, placeholder: 1, deleted: 0, stripped: 0 },
    },
    {
      name: 'block delete + block placeholder',
      plan: {
        presetIds: [],
        ops: [
          { id: 'del-a', op: 'delete', anchor: { kind: 'tool_result', callId: 'tu_a' } },
          {
            id: 'ph-b',
            op: 'placeholder',
            anchor: { kind: 'tool_result', callId: 'tu_b' },
            text: '[gone]',
          },
        ],
      },
      expected: { modified: 2, placeholder: 1, deleted: 0, stripped: 0 },
    },
    {
      name: 'preset + block replace_text',
      plan: {
        presetIds: ['builtin-slim-old-tools'],
        ops: [
          {
            id: 'rt-a',
            op: 'replace_text',
            anchor: { kind: 'tool_result', callId: 'tu_a' },
            text: 'R',
          },
        ],
      },
      expected: { modified: 1, placeholder: 1, deleted: 0, stripped: 0 },
    },
    {
      name: 'block delete + message placeholder',
      plan: {
        presetIds: [],
        ops: [
          { id: 'del-a', op: 'delete', anchor: { kind: 'tool_result', callId: 'tu_a' } },
          { id: 'ph-msg', op: 'placeholder', anchor: targetAnchor, text: '[msg gone]' },
        ],
      },
      expected: { modified: 2, placeholder: 1, deleted: 0, stripped: 0 },
    },
  ];
  for (const item of cases) {
    const payload = buildPayload();
    const canonical = anthropicMessages(payload);
    const preview = previewContextEdit(canonical, item.plan, { baselineSource: 'latest-request' });
    const rewritten = rewriteRequestPayload(payload, item.plan, { appliedRevision: 1 });
    assertCountsMatch(preview, rewritten.summary);
    assert.equal(preview.modifiedCount, item.expected.modified, item.name);
    assert.equal(preview.placeholderCount, item.expected.placeholder, item.name);
    assert.equal(preview.deletedCount, item.expected.deleted, item.name);
    assert.equal(preview.strippedReasoningCount, item.expected.stripped, item.name);
    assert.equal(preview.unmatchedOps, rewritten.summary.unmatchedOps, item.name);
    assert.equal(preview.earliestChangedIndex, rewritten.summary.earliestChangedIndex, item.name);
  }
});

test('OpenAI Chat removing one call from assistant.tool_calls matches preview counts', () => {
  const buildPayload = (singleCall: boolean) => ({
    model: 'gpt-test',
    messages: [
      { role: 'user', content: 'Run' },
      {
        role: 'assistant',
        content: 'Checking now',
        tool_calls: singleCall
          ? [
              {
                id: 'call_a',
                type: 'function',
                function: { name: 'read', arguments: '{}' },
              },
            ]
          : [
              {
                id: 'call_a',
                type: 'function',
                function: { name: 'read', arguments: '{}' },
              },
              {
                id: 'call_b',
                type: 'function',
                function: { name: 'grep', arguments: '{}' },
              },
            ],
      },
      { role: 'tool', tool_call_id: 'call_a', name: 'read', content: 'a' },
      ...(singleCall ? [] : [{ role: 'tool', tool_call_id: 'call_b', name: 'grep', content: 'b' }]),
    ],
  });
  for (const singleCall of [true, false]) {
    const payload = buildPayload(singleCall);
    const plan: ContextEditPlan = {
      presetIds: [],
      ops: [{ id: 'del-a', op: 'delete', anchor: { kind: 'tool_result', callId: 'call_a' } }],
    };
    const preview = previewContextEdit(payload.messages, plan, {
      baselineSource: 'latest-request',
    });
    const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
    assertCountsMatch(preview, rewritten.summary);
    assert.equal(preview.deletedCount, 1);
    assert.equal(preview.modifiedCount, 1);
    assert.equal(preview.placeholderCount, 0);
    assert.equal(preview.strippedReasoningCount, 0);
    const assistant = preview.items[1];
    assert(assistant);
    assert.equal(assistant.status, 'modified');
    assert.equal(assistant.effectiveText, 'Checking now');
    const rewrittenMessages = rewritten.payload.messages as Array<Record<string, unknown>>;
    const rewrittenAssistant = rewrittenMessages[1];
    assert(rewrittenAssistant);
    if (singleCall) {
      assert.equal(rewrittenAssistant.tool_calls, undefined);
    } else {
      assert.equal((rewrittenAssistant.tool_calls as Array<{ id: string }>).length, 1);
      assert.equal((rewrittenAssistant.tool_calls as Array<{ id: string }>)[0]?.id, 'call_b');
    }
  }
});

test('Anthropic thinking-only assistant with paired tool_use deletion is dropped cleanly in preview and rewrite', () => {
  const payload = {
    model: 'claude-test',
    system: 'Rules',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Run read' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Need to read file', signature: 'sig_1' },
          { type: 'tool_use', id: 'tu_1', name: 'read', input: {} },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'contents' }],
      },
    ],
  };
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'd1', op: 'delete', anchor: { kind: 'tool_result', callId: 'tu_1' } }],
  };
  const preview = previewContextEdit(anthropicMessages(payload), plan, {
    baselineSource: 'latest-request',
  });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertCountsMatch(preview, rewritten.summary);
  assert.equal(preview.deletedCount, 2);
  assert.equal(preview.modifiedCount, 0);
  const msgs = rewritten.payload.messages as Array<{ role: string; content: unknown[] }>;
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]?.role, 'user');
});

test('system-anchored ops stay unmatched when Anthropic system or Responses instructions are absent', () => {
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'sys-p', op: 'placeholder', anchor: { kind: 'system' }, text: '[sys]' }],
  };
  const anthropic = {
    model: 'claude-test',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
  };
  const anthropicPreview = previewContextEdit(anthropicMessages(anthropic), plan, {
    baselineSource: 'latest-request',
  });
  const anthropicRewritten = rewriteRequestPayload(anthropic, plan, { appliedRevision: 1 });
  assertCountsMatch(anthropicPreview, anthropicRewritten.summary);
  assert.equal(anthropicRewritten.changed, false);
  assert.equal(anthropicRewritten.payload.system, undefined);
  assert.equal(anthropicRewritten.summary.unmatchedOps, 1);

  const responses = {
    model: 'gpt-test',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hi' }] }],
  };
  const responsesPreview = previewContextEdit(
    requestContext(responses).messages as Record<string, unknown>[],
    plan,
    { baselineSource: 'latest-request' },
  );
  const responsesRewritten = rewriteRequestPayload(responses, plan, { appliedRevision: 1 });
  assertCountsMatch(responsesPreview, responsesRewritten.summary);
  assert.equal(responsesRewritten.changed, false);
  assert.equal(responsesRewritten.payload.instructions, undefined);
  assert.equal(responsesRewritten.summary.unmatchedOps, 1);

  // When instructions is absent and input[0] is a developer message, system anchor edits input[0].
  const responsesWithDev = {
    model: 'gpt-test',
    input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Rules' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hi' }] },
    ],
  };
  const devPreview = previewContextEdit(
    requestContext(responsesWithDev).messages as Record<string, unknown>[],
    plan,
    { baselineSource: 'latest-request' },
  );
  const devRewritten = rewriteRequestPayload(responsesWithDev, plan, { appliedRevision: 1 });
  assertCountsMatch(devPreview, devRewritten.summary);
  assert.equal(devRewritten.payload.instructions, undefined);
  assert.equal(
    (devRewritten.payload.input as Array<{ content: Array<{ text: string }> }>)[0]?.content[0]
      ?.text,
    '[sys]',
  );
});

test('Responses reasoning placeholder survives strip_reasoning and replace_text emits valid message', () => {
  const payload = {
    model: 'gpt-test',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Q1' }] },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Deep thought' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Q2' }] },
    ],
  };
  const canonical = requestContext(payload).messages as Record<string, unknown>[];
  const base = previewContextEdit(
    canonical,
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const reasoningAnchor = base.items[1]?.anchor;
  assert(reasoningAnchor);
  const plan: ContextEditPlan = {
    presetIds: ['builtin-strip-old-reasoning'],
    ops: [{ id: 'p1', op: 'placeholder', anchor: reasoningAnchor, text: '[kept note]' }],
  };
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assert.equal(rewritten.summary.placeholderCount, 1);
  assert.equal(rewritten.summary.strippedReasoningCount, 1);
  const input = rewritten.payload.input as Array<Record<string, unknown>>;
  assert.equal(
    input.some((item) => item.type === 'reasoning'),
    false,
  );
  assert.equal(
    input.some((item) => item.type === 'message' && item.content === '[kept note]'),
    true,
  );
});

test('Anthropic block-delete emptying a multi-tool_result message skips message-level ops and drops stale preset placeholder counts', () => {
  const big = 'output '.repeat(400);
  const payload = {
    model: 'claude-test',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Turn 1' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Running tools' },
          { type: 'tool_use', id: 'tu_a', name: 'bash', input: {} },
          { type: 'tool_use', id: 'tu_b', name: 'read', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_a', content: big },
          { type: 'tool_result', tool_use_id: 'tu_b', content: 'small' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Done 1' }] },
      { role: 'user', content: [{ type: 'text', text: 'Turn 2' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Done 2' }] },
      { role: 'user', content: [{ type: 'text', text: 'Turn 3' }] },
    ],
  };
  const canonical = anthropicMessages(payload);

  // Deleting tool_call tu_a triggers paired deletion of preset-placeholdered tu_a without leaking placeholderCount.
  const pairedPlan: ContextEditPlan = {
    presetIds: ['builtin-slim-old-tools'],
    ops: [{ id: 'del-call', op: 'delete', anchor: { kind: 'tool_call', callId: 'tu_a' } }],
  };
  const pairedPreview = previewContextEdit(canonical, pairedPlan, {
    baselineSource: 'latest-request',
  });
  const pairedRewrite = rewriteRequestPayload(payload, pairedPlan, { appliedRevision: 1 });
  assertCountsMatch(pairedPreview, pairedRewrite.summary);
  assert.equal(pairedPreview.placeholderCount, 0);
  assert.equal(pairedPreview.items[2]?.status, 'modified');

  // Deleting both blocks plus a message-level op must keep the message deleted in both preview and rewrite.
  const base = previewContextEdit(
    canonical,
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const msgAnchor = base.items[2]?.anchor;
  assert(msgAnchor);
  const emptyPlan: ContextEditPlan = {
    presetIds: [],
    ops: [
      { id: 'd-a', op: 'delete', anchor: { kind: 'tool_result', callId: 'tu_a' } },
      { id: 'd-b', op: 'delete', anchor: { kind: 'tool_result', callId: 'tu_b' } },
      { id: 'm-r', op: 'replace_text', anchor: msgAnchor, text: 'revive' },
    ],
  };
  const emptyPreview = previewContextEdit(canonical, emptyPlan, {
    baselineSource: 'latest-request',
  });
  const emptyRewrite = rewriteRequestPayload(payload, emptyPlan, { appliedRevision: 1 });
  assertCountsMatch(emptyPreview, emptyRewrite.summary);
  assert.equal(emptyPreview.items[2]?.status, 'deleted');
});

test('Anthropic adjacent merge keeps leading thinking and tool_result blocks first and Chat placeholder preserves images', () => {
  const anthropic = {
    model: 'claude-test',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Ask' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_1', name: 'read', input: {} }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'result' }],
      },
    ],
  };
  const canonical = anthropicMessages(anthropic);
  const base = previewContextEdit(
    canonical,
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const assistantAnchor = base.items[1]?.anchor;
  assert(assistantAnchor);
  const mergePlan: ContextEditPlan = {
    presetIds: [],
    ops: [
      {
        id: 'ins',
        op: 'insert_after',
        anchor: assistantAnchor,
        role: 'user',
        text: 'Extra note',
      },
    ],
  };
  const merged = rewriteRequestPayload(anthropic, mergePlan, { appliedRevision: 1 });
  const mergedUser = (
    merged.payload.messages as Array<{ role: string; content: Array<{ type: string }> }>
  )[2];
  assert.equal(mergedUser?.role, 'user');
  assert.deepEqual(
    mergedUser?.content.map((b) => b.type),
    ['tool_result', 'text'],
  );

  // OpenAI Chat multimodal placeholder keeps image_url blocks.
  const chat = {
    model: 'gpt-test',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this image' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
        ],
      },
    ],
  };
  const chatBase = previewContextEdit(
    chat.messages,
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const imgAnchor = chatBase.items[0]?.anchor;
  assert(imgAnchor);
  const chatRewrite = rewriteRequestPayload(
    chat,
    {
      presetIds: [],
      ops: [{ id: 'p-img', op: 'placeholder', anchor: imgAnchor, text: '[omitted]' }],
    },
    { appliedRevision: 1 },
  );
  const parts = (
    chatRewrite.payload.messages as Array<{ content: Array<{ type: string; text?: string }> }>
  )[0]?.content;
  assert.equal(Array.isArray(parts), true);
  assert.deepEqual(
    parts?.map((p) => p.type),
    ['text', 'image_url'],
  );
  assert.equal(parts?.[0]?.text, '[omitted]');
});

test('仅删除并行工具调用中的一个块时保留同消息的其它调用及结果', () => {
  const chat = {
    model: 'gpt-test',
    messages: [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'a', type: 'function', function: { name: 'f', arguments: '{}' } },
          { id: 'b', type: 'function', function: { name: 'g', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'a', content: 'A' },
      { role: 'tool', tool_call_id: 'b', content: 'B' },
    ],
  };
  const chatMessages = requestContext(chat).messages as Record<string, unknown>[];
  const chatPlan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'del-a', op: 'delete', anchor: { kind: 'tool_call', callId: 'a', block: true } }],
  };
  const chatPreview = previewContextEdit(chatMessages, chatPlan, {
    baselineSource: 'latest-request',
  });
  assert.equal(chatPreview.items[1]?.status, 'modified');
  assert.deepEqual(chatPreview.items[1]?.deletedCallIds, ['a']);
  assert.equal(chatPreview.items[2]?.status, 'paired-deleted');
  assert.equal(chatPreview.items[3]?.status, 'unchanged');
  const chatRewritten = rewriteRequestPayload(chat, chatPlan, { appliedRevision: 1 });
  const rewrittenChatMessages = chatRewritten.payload.messages as Record<string, unknown>[];
  assert.deepEqual(
    rewrittenChatMessages.map((m) => m.role),
    ['user', 'assistant', 'tool'],
  );
  const secondAssistant = rewrittenChatMessages[1] as {
    tool_calls?: Array<{ id: string }>;
  };
  assert.deepEqual(
    (secondAssistant.tool_calls ?? []).map((c) => c.id),
    ['b'],
  );
  assert.equal(rewrittenChatMessages[2]?.tool_call_id, 'b');

  const anthropic = {
    model: 'claude-test',
    max_tokens: 16,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'a', name: 'f', input: {} },
          { type: 'tool_use', id: 'b', name: 'g', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'a', content: 'A' },
          { type: 'tool_result', tool_use_id: 'b', content: 'B' },
        ],
      },
    ],
  };
  const anthropicPreview = previewContextEdit(
    requestContext(anthropic).messages as Record<string, unknown>[],
    chatPlan,
    { baselineSource: 'latest-request' },
  );
  assert.equal(anthropicPreview.items[1]?.status, 'modified');
  assert.deepEqual(anthropicPreview.items[1]?.deletedCallIds, ['a']);
  const anthropicRewritten = rewriteRequestPayload(anthropic, chatPlan, { appliedRevision: 1 });
  const anthropicMessagesOut = anthropicRewritten.payload.messages as Array<{
    role: string;
    content: Array<{ type: string; id?: string; tool_use_id?: string }>;
  }>;
  assert.deepEqual(
    anthropicMessagesOut[1]?.content.map((b) => b.id),
    ['b'],
  );
  assert.deepEqual(
    anthropicMessagesOut[2]?.content.map((b) => b.tool_use_id),
    ['b'],
  );
});

test('Responses 系统指令删除与 developer 锚点一致，且保留 system 以外消息', () => {
  const payload = {
    model: 'gpt-test',
    instructions: 'base',
    input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'policy' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
    ],
  };
  const messages = requestContext(payload).messages as Record<string, unknown>[];
  const base = previewContextEdit(
    messages,
    { ops: [], presetIds: [] },
    {
      baselineSource: 'latest-request',
    },
  );
  assert.equal(base.items[0]?.anchor.kind, 'system');
  assert.equal(base.items[1]?.anchor.kind, 'message');
  assert.equal(base.items[1]?.anchor.role, 'developer');
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'del-sys', op: 'delete', anchor: base.items[0]!.anchor }],
  };
  const preview = previewContextEdit(messages, plan, { baselineSource: 'latest-request' });
  assert.equal(preview.items[0]?.status, 'deleted');
  assert.equal(preview.items[1]?.status, 'unchanged');
  assert.equal(preview.items[2]?.status, 'unchanged');
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assert.equal(rewritten.payload.instructions, undefined);
  const input = rewritten.payload.input as Array<{
    role?: string;
    content?: Array<{ text?: string }>;
  }>;
  assert.equal(input.length, 2);
  assert.equal(input[0]?.role, 'developer');
  assert.equal(input[0]?.content?.[0]?.text, 'policy');
  assert.equal(input[1]?.role, 'user');
});

test('Responses function_call_output 替换文本时保留图片块', () => {
  const payload = {
    model: 'gpt-test',
    instructions: 'base',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
      {
        type: 'function_call_output',
        call_id: 'c1',
        output: [
          { type: 'input_text', text: 'old' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAA' },
        ],
      },
    ],
  };
  const messages = requestContext(payload).messages as Record<string, unknown>[];
  const base = previewContextEdit(
    messages,
    { ops: [], presetIds: [] },
    {
      baselineSource: 'latest-request',
    },
  );
  const resultAnchor = base.items.find((item) => item.anchor.kind === 'tool_result')?.anchor;
  assert(resultAnchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'rep', op: 'replace_text', anchor: resultAnchor, text: 'new' }],
  };
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  const input = rewritten.payload.input as Array<{ type: string; output?: unknown[] }>;
  const outputItem = input.find((item) => item.type === 'function_call_output');
  assert.deepEqual(outputItem?.output, [
    { type: 'input_text', text: 'new' },
    { type: 'input_image', image_url: 'data:image/png;base64,AAA' },
  ]);
});

test('Chat 插入到发起工具调用的 assistant 之后时落在所有结果之后，预览同步', () => {
  const payload = {
    model: 'gpt-test',
    messages: [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'a', type: 'function', function: { name: 'f', arguments: '{}' } },
          { id: 'b', type: 'function', function: { name: 'g', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'a', content: 'A' },
      { role: 'tool', tool_call_id: 'b', content: 'B' },
    ],
  };
  const messages = requestContext(payload).messages as Record<string, unknown>[];
  const base = previewContextEdit(
    messages,
    { ops: [], presetIds: [] },
    {
      baselineSource: 'latest-request',
    },
  );
  const callAnchor = base.items[1]?.anchor;
  assert(callAnchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'ins', op: 'insert_after', anchor: callAnchor, role: 'user', text: 'note' }],
  };
  const preview = previewContextEdit(messages, plan, { baselineSource: 'latest-request' });
  assert.equal(preview.earliestChangedIndex, 4);
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  const output = rewritten.payload.messages as Array<{ role: string; content: unknown }>;
  assert.deepEqual(
    output.map((m) => m.role),
    ['user', 'assistant', 'tool', 'tool', 'user'],
  );
  assert.equal(output[4]?.content, 'note');

  // 插入到并行工具结果中的非末条结果之后，也必须落到整组结果之后。
  const firstResultAnchor = base.items[2]?.anchor;
  assert(firstResultAnchor);
  const resultPlan: ContextEditPlan = {
    presetIds: [],
    ops: [
      {
        id: 'ins-result',
        op: 'insert_after',
        anchor: firstResultAnchor,
        role: 'user',
        text: 'after',
      },
    ],
  };
  const resultPreview = previewContextEdit(messages, resultPlan, {
    baselineSource: 'latest-request',
  });
  assert.equal(resultPreview.earliestChangedIndex, 4);
  const resultRewritten = rewriteRequestPayload(payload, resultPlan, { appliedRevision: 1 });
  const resultOutput = resultRewritten.payload.messages as Array<{
    role: string;
    content: unknown;
  }>;
  assert.deepEqual(
    resultOutput.map((m) => m.role),
    ['user', 'assistant', 'tool', 'tool', 'user'],
  );
  assert.equal(resultOutput[4]?.content, 'after');
});

test('Responses 仅 developer 无 instructions 时系统锚点预览与转发一致', () => {
  const payload = {
    model: 'gpt-test',
    input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'policy' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
    ],
  };
  const messages = requestContext(payload).messages as Record<string, unknown>[];
  const base = previewContextEdit(
    messages,
    { ops: [], presetIds: [] },
    {
      baselineSource: 'latest-request',
    },
  );
  assert.equal(base.items[0]?.anchor.kind, 'system');
  assert.equal(base.items[1]?.anchor.kind, 'message');
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'del-sys', op: 'delete', anchor: base.items[0]!.anchor }],
  };
  const preview = previewContextEdit(messages, plan, { baselineSource: 'latest-request' });
  assert.equal(preview.items[0]?.status, 'deleted');
  assert.equal(preview.items[1]?.status, 'unchanged');
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  const input = rewritten.payload.input as Array<{ role?: string }>;
  assert.equal(input.length, 1);
  assert.equal(input[0]?.role, 'user');
});

test('Chat strip_reasoning 同时清理 reasoning 与 reasoning_text 别名', () => {
  const payload = {
    model: 'gpt-test',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', reasoning: 'abc', reasoning_text: 'abc', content: 'answer' },
    ],
  };
  const messages = requestContext(payload).messages as Record<string, unknown>[];
  const base = previewContextEdit(
    messages,
    { ops: [], presetIds: [] },
    {
      baselineSource: 'latest-request',
    },
  );
  assert.equal(base.items[1]?.hasReasoning, true);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'strip', op: 'strip_reasoning', anchor: base.items[1]!.anchor }],
  };
  const preview = previewContextEdit(messages, plan, { baselineSource: 'latest-request' });
  assert.equal(preview.items[1]?.status, 'reasoning-stripped');
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  const output = rewritten.payload.messages as Array<Record<string, unknown>>;
  assert.equal('reasoning' in output[1]!, false);
  assert.equal('reasoning_text' in output[1]!, false);
  assert.equal(output[1]?.content, 'answer');
});

test('纯字符串 content 数组 replace_text 保持字符串数组结构并局部替换', () => {
  const payload = {
    model: 'gpt-test',
    messages: [{ role: 'user', content: ['alpha', 'beta'] }],
  };
  const messages = requestContext(payload).messages as Record<string, unknown>[];
  const base = previewContextEdit(
    messages,
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const anchor = base.items[0]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      {
        id: 'str-array',
        op: 'replace_text',
        anchor,
        text: 'alpha edited\nbeta',
      },
    ],
  };
  const preview = previewContextEdit(messages, plan, { baselineSource: 'latest-request' });
  assert.equal(preview.items[0]?.status, 'modified');
  assert.deepEqual(preview.items[0]?.effectiveContent, ['alpha edited\nbeta']);
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assert.equal(rewritten.changed, true);
  const output = rewritten.payload.messages as Array<{ content: unknown }>;
  assert.deepEqual(output[0]?.content, ['alpha edited\nbeta']);
});

test('system 纯字符串 content 数组按 partIndex 局部替换保持数组结构', () => {
  const payload = {
    model: 'gpt-test',
    messages: [
      { role: 'system', content: ['first', 'second'] },
      { role: 'user', content: 'hi' },
    ],
  };
  const messages = requestContext(payload).messages as Record<string, unknown>[];
  const base = previewContextEdit(
    messages,
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const anchor = base.items[0]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      { id: 'part0', op: 'replace_text', anchor, text: 'FIRST', partIndex: 0 },
      { id: 'part1', op: 'replace_text', anchor, text: 'SECOND', partIndex: 1 },
    ],
  };
  const preview = previewContextEdit(messages, plan, { baselineSource: 'latest-request' });
  assert.equal(preview.items[0]?.status, 'modified');
  assert.deepEqual(preview.items[0]?.effectiveContent, ['FIRST', 'SECOND']);
  assert.equal(preview.items[0]?.effectiveText, 'FIRST\nSECOND');
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assert.equal(rewritten.changed, true);
  const output = rewritten.payload.messages as Array<{ content: unknown }>;
  assert.deepEqual(output[0]?.content, ['FIRST', 'SECOND']);
  assert.equal(rewritten.summary.unmatchedOps, 0);
});

test('system 纯字符串 content 数组清空一项后转发不再保留空字符串元素', () => {
  const payload = {
    model: 'gpt-test',
    messages: [
      { role: 'system', content: ['first', 'second'] },
      { role: 'user', content: 'hi' },
    ],
  };
  const messages = requestContext(payload).messages as Record<string, unknown>[];
  const base = previewContextEdit(
    messages,
    { ops: [], presetIds: [] },
    { baselineSource: 'latest-request' },
  );
  const anchor = base.items[0]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'clear-part0', op: 'replace_text', anchor, text: '', partIndex: 0 }],
  };
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assert.equal(rewritten.changed, true);
  const output = rewritten.payload.messages as Array<{ content: unknown }>;
  assert.deepEqual(output[0]?.content, ['second']);
});

test('restoreResponsesMessageSemantics 兼容旧库持久化的无 reasoning 字段的加密思考项', () => {
  const raw = JSON.stringify({
    id: 'resp_legacy_enc',
    object: 'response',
    model: 'o3',
    output: [
      { id: 'rs_1', type: 'reasoning', summary: [], encrypted_content: 'enc_blob_123' },
      {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'final answer' }],
      },
    ],
  });
  // Legacy persisted response messages omitted `reasoning: ''` for encrypted-only reasoning items.
  const legacyStored = [
    {
      role: 'assistant',
      reasoning_details: [{ type: 'reasoning.encrypted', data: 'enc_blob_123' }],
    },
    { role: 'assistant', content: 'final answer' },
  ];
  const restored = restoreResponsesMessageSemantics(legacyStored, raw, {
    model: 'o3',
    input: [{ role: 'user', content: 'hello' }],
  });
  assert(Array.isArray(restored));
  assert.equal(isResponsesReasoningMessage(restored[0]), true);
});

test('Responses 分组转发将省略 type 的 assistant EasyInputMessage 归入同一助手轮次', () => {
  const payload = {
    model: 'gpt-5',
    input: [
      { role: 'user', content: 'run tool' },
      { id: 'rs_1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'plan' }] },
      { role: 'assistant', content: 'running now' },
      { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'bash', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    ],
  };
  const anchor: ContextAnchor = {
    kind: 'message',
    role: 'assistant',
    contentHash: hashCanonicalText('running now'),
    occurrence: 0,
    baseline: 'pi-current',
  };
  const plan: ContextEditPlan = {
    baselineSource: 'pi-current',
    presetIds: [],
    ops: [
      { id: 'strip-1', op: 'strip_reasoning', anchor },
      { id: 'edit-1', op: 'replace_text', anchor, text: 'updated text' },
    ],
  };
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assert.equal(rewritten.changed, true);
  assert.equal(rewritten.summary.unmatchedOps, 0);
  const input = rewritten.payload.input as Array<Record<string, unknown>>;
  assert.equal(
    input.some((item) => item.type === 'reasoning'),
    false,
  );
  const assistantMsg = input.find((item) => item.role === 'assistant');
  assert.ok(assistantMsg);
  assert.equal(extractVisibleText(assistantMsg.content), 'updated text');
});
