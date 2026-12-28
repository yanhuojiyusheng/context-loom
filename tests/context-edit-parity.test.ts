import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type ContextAnchor,
  type ContextEditPlan,
  previewContextEdit,
  rewriteRequestPayload,
} from '../src/context-edit.ts';
import { type ContextEditOp, validateContextEditPlan } from '../src/context-edit-types.ts';
import type { PiNativeContext } from '../src/pi-current.ts';
import { piCurrentRequest } from '../src/pi-current-context.ts';
import { requestContext } from '../src/protocol.ts';

function snapshotOf(systemPrompt: string, messages: unknown[]): PiNativeContext {
  return {
    capturedAt: '2026-01-01T00:00:00Z',
    branchId: null,
    systemPrompt,
    messages,
    tools: [],
    model: null,
    thinkingLevel: null,
  };
}

function canonicalOf(snapshot: PiNativeContext): Record<string, unknown>[] {
  return piCurrentRequest(snapshot).messages as Record<string, unknown>[];
}

function anthropicMessages(payload: Record<string, unknown>): Record<string, unknown>[] {
  return requestContext(payload).messages as Record<string, unknown>[];
}

function assertParity(
  preview: ReturnType<typeof previewContextEdit>,
  rewritten: ReturnType<typeof rewriteRequestPayload>,
) {
  if (!rewritten.changed) {
    assert.equal(preview.changedCount, 0);
  }
  assert.equal(preview.deletedCount, rewritten.summary.deletedCount);
  assert.equal(preview.modifiedCount, rewritten.summary.modifiedCount);
  assert.equal(preview.placeholderCount, rewritten.summary.placeholderCount);
  assert.equal(preview.strippedReasoningCount, rewritten.summary.strippedReasoningCount);
  assert.equal(preview.unmatchedOps, rewritten.summary.unmatchedOps);
  assert.equal(preview.earliestChangedIndex, rewritten.summary.earliestChangedIndex);
}

function withoutBaseline(anchor: ContextAnchor): ContextAnchor {
  const legacy = { ...anchor } as Record<string, unknown>;
  delete legacy.baseline;
  return legacy as unknown as ContextAnchor;
}

function thinkingAssistantFixture() {
  const snapshot = snapshotOf('sys', [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'plan', thinkingSignature: 'sig' },
        { type: 'text', text: 'answer' },
      ],
    },
  ]);
  return {
    canonical: canonicalOf(snapshot),
    anthropic: {
      model: 'claude-test',
      system: 'sys',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'plan', signature: 'sig' },
            { type: 'text', text: 'answer' },
          ],
        },
      ],
    },
    chat: {
      model: 'gpt-test',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'answer' }],
          reasoning_content: 'plan',
        },
      ],
    },
    responses: {
      model: 'gpt-test',
      instructions: 'sys',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
        { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'plan' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] },
      ],
    },
  };
}

test('Bug1: clearing thinking+text assistant keeps preview/rewrite parity and drops the empty turn on all protocols', () => {
  const { canonical, anthropic, chat, responses } = thinkingAssistantFixture();
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  );
  const anchor = baseline.items[2]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'clear', op: 'replace_text', anchor, text: '' }],
  };

  const anthropicPreview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  const anthropicRewrite = rewriteRequestPayload(anthropic, plan, { appliedRevision: 1 });
  assertParity(anthropicPreview, anthropicRewrite);
  assert.equal(anthropicPreview.items[2]?.status, 'deleted');
  assert.equal(anthropicPreview.deletedCount, 1);
  assert.equal(anthropicPreview.modifiedCount, 0);
  assert.equal(anthropicRewrite.changed, true);
  const anthropicMessagesOut = anthropicRewrite.payload.messages as Array<Record<string, unknown>>;
  assert.equal(anthropicMessagesOut.length, 1);
  assert.equal(anthropicMessagesOut[0]?.role, 'user');
  assert.equal(
    anthropicMessagesOut.some(
      (message) =>
        Array.isArray(message.content) &&
        message.content.some((block) => (block as Record<string, unknown>).type === 'thinking'),
    ),
    false,
  );

  const chatPreview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  const chatRewrite = rewriteRequestPayload(chat, plan, { appliedRevision: 1 });
  assertParity(chatPreview, chatRewrite);
  assert.equal(chatPreview.items[2]?.status, 'deleted');
  assert.equal(chatRewrite.summary.deletedCount, 1);
  const chatMessages = chatRewrite.payload.messages as Array<Record<string, unknown>>;
  assert.equal(chatMessages.length, 2);
  assert.equal(
    chatMessages.some((message) => message.role === 'assistant'),
    false,
  );

  const responsesPreview = previewContextEdit(canonical, plan, {
    baselineSource: 'pi-current',
  });
  const responsesRewrite = rewriteRequestPayload(responses, plan, { appliedRevision: 1 });
  assertParity(responsesPreview, responsesRewrite);
  assert.equal(responsesPreview.items[2]?.status, 'deleted');
  assert.equal(responsesRewrite.summary.deletedCount, 1);
  const input = responsesRewrite.payload.input as Array<Record<string, unknown>>;
  assert.deepEqual(input, [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
  ]);
});

test('Bug1 adjacent: clearing assistant text keeps thinking and tool_use blocks', () => {
  const snapshot = snapshotOf('sys', [
    { role: 'user', content: [{ type: 'text', text: 'run' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'plan', thinkingSignature: 'sig' },
        { type: 'text', text: 'answer' },
        { type: 'toolCall', id: 'call_a', name: 'bash', arguments: { command: 'ls' } },
      ],
    },
    {
      role: 'toolResult',
      toolCallId: 'call_a',
      toolName: 'bash',
      content: [{ type: 'text', text: 'out a' }],
    },
  ]);
  const canonical = canonicalOf(snapshot);
  const payload = {
    model: 'claude-test',
    system: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'run' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'plan', signature: 'sig' },
          { type: 'text', text: 'answer' },
          { type: 'tool_use', id: 'call_a', name: 'bash', input: { command: 'ls' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_a', content: 'out a' }],
      },
    ],
  };
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  );
  const anchor = baseline.items[2]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'clear', op: 'replace_text', anchor, text: '' }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertParity(preview, rewritten);
  assert.equal(preview.items[2]?.status, 'modified');
  assert.equal(preview.deletedCount, 0);
  assert.equal(preview.modifiedCount, 1);
  const messages = rewritten.payload.messages as Array<{
    role: string;
    content: Array<Record<string, unknown>>;
  }>;
  const assistant = messages.find((message) => message.role === 'assistant');
  assert(assistant);
  assert.deepEqual(
    assistant.content.map((block) => block.type),
    ['thinking', 'tool_use'],
  );
  assert.equal(assistant.content[1]?.id, 'call_a');
});

function responsesToolFixture() {
  const snapshot = snapshotOf('sys', [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'plan', thinkingSignature: 'sig' },
        { type: 'text', text: 'running' },
        { type: 'toolCall', id: 'call_a', name: 'bash', arguments: {} },
        { type: 'toolCall', id: 'call_b', name: 'read', arguments: {} },
      ],
    },
    {
      role: 'toolResult',
      toolCallId: 'call_a',
      toolName: 'bash',
      content: [{ type: 'text', text: 'out a' }],
    },
    {
      role: 'toolResult',
      toolCallId: 'call_b',
      toolName: 'read',
      content: [{ type: 'text', text: 'out b' }],
    },
  ]);
  return {
    canonical: canonicalOf(snapshot),
    payload: {
      model: 'gpt-test',
      instructions: 'sys',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
        { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'plan' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'running' }] },
        { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'bash', arguments: '{}' },
        { type: 'function_call', id: 'fc_b', call_id: 'call_b', name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_a', output: 'out a' },
        { type: 'function_call_output', call_id: 'call_b', output: 'out b' },
      ],
    },
  };
}

test('Bug2: Responses pi-current legacy draft without baseline metadata deletes the whole grouped assistant turn', () => {
  const { canonical, payload } = responsesToolFixture();
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  );
  const anchor = baseline.items[2]?.anchor;
  assert(anchor);
  const legacyAnchor = withoutBaseline(anchor);
  assert.equal('baseline' in (legacyAnchor as Record<string, unknown>), false);
  const plan: ContextEditPlan = {
    presetIds: [],
    baselineSource: 'pi-current',
    ops: [{ id: 'del-assistant', op: 'delete', anchor: legacyAnchor }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertParity(preview, rewritten);
  assert.equal(preview.deletedCount, 3);
  assert.equal(preview.modifiedCount, 0);
  assert.equal(preview.unmatchedOps, 0);
  assert.equal(rewritten.summary.deletedCount, 3);
  assert.equal(rewritten.summary.unmatchedOps, 0);
  assert.deepEqual(rewritten.payload.input, [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
  ]);
});

test('Bug2: Responses pi-current legacy draft strip_reasoning removes the reasoning item', () => {
  const { canonical, payload } = responsesToolFixture();
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  );
  const anchor = baseline.items[2]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    baselineSource: 'pi-current',
    ops: [{ id: 'strip', op: 'strip_reasoning', anchor: withoutBaseline(anchor) }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertParity(preview, rewritten);
  assert.equal(preview.strippedReasoningCount, 1);
  assert.equal(preview.deletedCount, 0);
  assert.equal(preview.modifiedCount, 0);
  assert.equal(preview.unmatchedOps, 0);
  assert.equal(rewritten.summary.strippedReasoningCount, 1);
  const input = rewritten.payload.input as Array<Record<string, unknown>>;
  assert.equal(input.filter((item) => item.type === 'reasoning').length, 0);
  assert.equal(input.filter((item) => item.type === 'function_call').length, 2);
  assert.equal(input.filter((item) => item.type === 'function_call_output').length, 2);
  assert.equal(
    input.filter((item) => item.type === 'message' && item.role === 'assistant').length,
    1,
  );
});

test('legacy composite anchor grouped rewrite distinguishes strip-only from explicit delete', () => {
  const payload = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'plan' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u2' }] },
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'bash', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'out' },
    ],
  };
  const latestCanonical = requestContext(payload).messages as Record<string, unknown>[];
  const piCanonical = canonicalOf(
    snapshotOf('sys', [
      { role: 'user', content: [{ type: 'text', text: 'u1' }] },
      {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'plan', thinkingSignature: 'sig' }],
      },
      { role: 'user', content: [{ type: 'text', text: 'u2' }] },
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call_1|fc_1', name: 'bash', arguments: {} }],
      },
      {
        role: 'toolResult',
        toolCallId: 'call_1|fc_1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'out' }],
      },
    ]),
  );
  const compositeKeep: ContextEditOp = {
    id: 'keep-call',
    op: 'keep',
    anchor: { kind: 'tool_call', callId: 'call_1|fc_1' },
  };
  const expectedInputTypes = ['message', 'message', 'function_call', 'function_call_output'];
  for (const baselineSource of ['latest-request', 'pi-current'] as const) {
    const canonical = baselineSource === 'latest-request' ? latestCanonical : piCanonical;
    const baseline = previewContextEdit(canonical, { presetIds: [], ops: [] }, { baselineSource });
    const reasoningAnchor = baseline.items[2]?.anchor;
    assert(reasoningAnchor, `${baselineSource} reasoning anchor`);
    const legacyAnchor = withoutBaseline(reasoningAnchor);
    const cases: Array<{ op: ContextEditOp; stripped: number; deleted: number }> = [
      {
        op: { id: 'strip-reasoning', op: 'strip_reasoning', anchor: legacyAnchor },
        stripped: 1,
        deleted: 0,
      },
      {
        op: { id: 'delete-reasoning', op: 'delete', anchor: legacyAnchor },
        stripped: 0,
        deleted: 1,
      },
      {
        op: { id: 'clear-reasoning', op: 'replace_text', anchor: legacyAnchor, text: '' },
        stripped: 0,
        deleted: 1,
      },
    ];
    for (const testCase of cases) {
      const plan: ContextEditPlan = { presetIds: [], ops: [testCase.op, compositeKeep] };
      const preview = previewContextEdit(canonical, plan, { baselineSource });
      const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
      if (baselineSource === 'pi-current') {
        assertParity(preview, rewritten);
        assert.equal(preview.unmatchedOps, 0);
      } else {
        assert.equal(preview.deletedCount, rewritten.summary.deletedCount);
        assert.equal(preview.strippedReasoningCount, rewritten.summary.strippedReasoningCount);
        assert.equal(preview.modifiedCount, rewritten.summary.modifiedCount);
        assert.equal(preview.earliestChangedIndex, rewritten.summary.earliestChangedIndex);
      }
      assert.equal(preview.deletedCount, testCase.deleted, `${baselineSource} preview deleted`);
      assert.equal(
        preview.strippedReasoningCount,
        testCase.stripped,
        `${baselineSource} preview stripped`,
      );
      assert.equal(preview.modifiedCount, 0);
      assert.equal(rewritten.changed, true);
      assert.equal(rewritten.summary.deletedCount, testCase.deleted);
      assert.equal(rewritten.summary.strippedReasoningCount, testCase.stripped);
      assert.equal(rewritten.summary.modifiedCount, 0);
      assert.equal(rewritten.summary.matchedOps, 2);
      assert.equal(rewritten.summary.unmatchedOps, 0);
      const outInput = rewritten.payload.input as Array<Record<string, unknown>>;
      assert.deepEqual(
        outInput.map((item) => item.type ?? item.role),
        expectedInputTypes,
      );
    }
  }
});

test('Bug2 adjacent: Responses pi-current legacy block tool_call delete keeps sibling call and reasoning', () => {
  const { canonical, payload } = responsesToolFixture();
  const plan: ContextEditPlan = {
    presetIds: [],
    baselineSource: 'pi-current',
    ops: [
      {
        id: 'del-call-b',
        op: 'delete',
        anchor: { kind: 'tool_call', callId: 'call_b', block: true },
      },
    ],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertParity(preview, rewritten);
  assert.equal(preview.unmatchedOps, 0);
  const input = rewritten.payload.input as Array<Record<string, unknown>>;
  const callIds = input.filter((item) => item.type === 'function_call').map((item) => item.call_id);
  const outputIds = input
    .filter((item) => item.type === 'function_call_output')
    .map((item) => item.call_id);
  assert.deepEqual(callIds, ['call_a']);
  assert.deepEqual(outputIds, ['call_a']);
  assert.equal(input.filter((item) => item.type === 'reasoning').length, 1);
  assert.equal(
    input.filter((item) => item.type === 'message' && item.role === 'assistant').length,
    1,
  );
});

test('Bug3: Anthropic strip-old-reasoning preset plus clearing assistant text deletes the empty message in preview and rewrite', () => {
  const payload = {
    model: 'claude-test',
    system: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'plan', signature: 'sig' },
          { type: 'text', text: 'answer' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'next' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    ],
  };
  const canonical = anthropicMessages(payload);
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'latest-request' },
  );
  const anchor = baseline.items[2]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: ['builtin-strip-old-reasoning'],
    ops: [{ id: 'clear', op: 'replace_text', anchor, text: '' }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertParity(preview, rewritten);
  assert.equal(preview.items[2]?.status, 'deleted');
  assert.equal(preview.deletedCount, 1);
  assert.equal(preview.modifiedCount, 0);
  assert.equal(preview.strippedReasoningCount, 0);
  assert.equal(rewritten.summary.deletedCount, 1);
  assert.equal(rewritten.summary.modifiedCount, 0);
  assert.equal(rewritten.summary.strippedReasoningCount, 0);
  const messages = rewritten.payload.messages as Array<{
    role: string;
    content: Array<Record<string, unknown>>;
  }>;
  assert.equal(messages.length, 2);
  assert.deepEqual(
    messages.map((message) => message.role),
    ['user', 'assistant'],
  );
  assert.equal(
    messages.some((message) => message.content.some((block) => block.type === 'thinking')),
    false,
  );
});

test('Bug3 adjacent: Anthropic strip-old-reasoning plus clearing assistant text keeps remaining tool_use', () => {
  const payload = {
    model: 'claude-test',
    system: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'plan', signature: 'sig' },
          { type: 'text', text: 'running' },
          { type: 'tool_use', id: 'tu_a', name: 'bash', input: {} },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_a', content: 'out a' }],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      { role: 'user', content: [{ type: 'text', text: 'next' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    ],
  };
  const canonical = anthropicMessages(payload);
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'latest-request' },
  );
  const anchor = baseline.items[2]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: ['builtin-strip-old-reasoning'],
    ops: [{ id: 'clear', op: 'replace_text', anchor, text: '' }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertParity(preview, rewritten);
  assert.equal(preview.items[2]?.status, 'modified');
  assert.equal(preview.deletedCount, 0);
  assert.equal(preview.modifiedCount, 1);
  assert.equal(preview.strippedReasoningCount, 1);
  const messages = rewritten.payload.messages as Array<{
    role: string;
    content: Array<Record<string, unknown>>;
  }>;
  const assistant = messages.find(
    (message) =>
      message.role === 'assistant' && message.content.some((block) => block.type === 'tool_use'),
  );
  assert(assistant);
  assert.deepEqual(
    assistant.content.map((block) => block.type),
    ['tool_use'],
  );
  assert.equal(assistant.content[0]?.id, 'tu_a');
});

function anthropicPiToolFixture(withFinalAssistant: boolean) {
  const snapshot = snapshotOf('sys', [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'running' },
        { type: 'toolCall', id: 'tu_a', name: 'bash', arguments: {} },
        { type: 'toolCall', id: 'tu_b', name: 'read', arguments: {} },
      ],
    },
    {
      role: 'toolResult',
      toolCallId: 'tu_a',
      toolName: 'bash',
      content: [{ type: 'text', text: 'out a' }],
    },
    {
      role: 'toolResult',
      toolCallId: 'tu_b',
      toolName: 'read',
      content: [{ type: 'text', text: 'out b' }],
    },
    ...(withFinalAssistant
      ? [{ role: 'assistant', content: [{ type: 'text', text: 'final' }] }]
      : []),
  ]);
  const messages: Array<Record<string, unknown>> = [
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
    ...(withFinalAssistant
      ? [
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'final' }],
          },
        ]
      : []),
  ];
  return {
    canonical: canonicalOf(snapshot),
    payload: { model: 'claude-test', system: 'sys', messages },
  };
}

test('Bug4: Anthropic pi-current legacy draft deleting assistant with parallel calls matches preview counts and payload', () => {
  const { canonical, payload } = anthropicPiToolFixture(false);
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  );
  const anchor = baseline.items[2]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'del', op: 'delete', anchor: withoutBaseline(anchor) }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  const rewritten = rewriteRequestPayload(payload, plan, {
    appliedRevision: 1,
    baselineSource: 'pi-current',
  });
  assertParity(preview, rewritten);
  assert.equal(preview.deletedCount, 3);
  assert.equal(preview.modifiedCount, 0);
  assert.equal(rewritten.summary.deletedCount, 3);
  const messages = rewritten.payload.messages as Array<Record<string, unknown>>;
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.role, 'user');
});

test('Bug4: Anthropic pi-current legacy draft deleting one merged tool_result keeps sibling call and matches counts', () => {
  const { canonical, payload } = anthropicPiToolFixture(false);
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  );
  const anchor = baseline.items[3]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'del-a', op: 'delete', anchor: withoutBaseline(anchor) }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  const rewritten = rewriteRequestPayload(payload, plan, {
    appliedRevision: 1,
    baselineSource: 'pi-current',
  });
  assertParity(preview, rewritten);
  assert.equal(preview.unmatchedOps, 0);
  assert.equal(preview.deletedCount + preview.modifiedCount, 2);
  const messages = rewritten.payload.messages as Array<{
    role: string;
    content: Array<Record<string, unknown>>;
  }>;
  assert.equal(messages.length, 3);
  const assistant = messages[1];
  assert(assistant);
  assert.deepEqual(
    assistant.content.filter((block) => block.type === 'tool_use').map((block) => block.id),
    ['tu_b'],
  );
  const results = messages[2]?.content.filter((block) => block.type === 'tool_result') ?? [];
  assert.deepEqual(
    results.map((block) => block.tool_use_id),
    ['tu_b'],
  );
});

test('Bug4: Anthropic pi-current legacy draft editing a later message keeps earliestChangedIndex aligned', () => {
  const { canonical, payload } = anthropicPiToolFixture(true);
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  );
  const anchor = baseline.items[5]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      { id: 'edit-final', op: 'replace_text', anchor: withoutBaseline(anchor), text: 'changed' },
    ],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  const rewritten = rewriteRequestPayload(payload, plan, {
    appliedRevision: 1,
    baselineSource: 'pi-current',
  });
  assertParity(preview, rewritten);
  assert.equal(preview.earliestChangedIndex, rewritten.summary.earliestChangedIndex);
  const messages = rewritten.payload.messages as Array<{
    role: string;
    content: Array<Record<string, unknown>>;
  }>;
  const finalAssistant = messages.at(-1);
  assert(finalAssistant);
  assert.equal(finalAssistant.role, 'assistant');
  assert.equal(
    finalAssistant.content.some((block) => block.text === 'changed'),
    true,
  );
});

test('Responses latest-request clearing a reasoning item deletes it from preview and forwarded input', () => {
  const payload = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'plan' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] },
    ],
  };
  const canonical = requestContext(payload).messages as Record<string, unknown>[];
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'latest-request' },
  );
  const reasoningAnchor = baseline.items[2]?.anchor;
  assert(reasoningAnchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'clear-reasoning', op: 'replace_text', anchor: reasoningAnchor, text: '' }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertParity(preview, rewritten);
  assert.equal(preview.items[2]?.status, 'deleted');
  assert.equal(preview.deletedCount, 1);
  assert.equal(preview.modifiedCount, 0);
  const input = rewritten.payload.input as Array<Record<string, unknown>>;
  assert.equal(
    input.some((item) => item.type === 'reasoning'),
    false,
  );
  assert.equal(
    input.some((item) => item.type === 'message' && item.role === 'assistant'),
    true,
  );
});

test('Responses pi-current clearing a reasoning-only assistant deletes it in preview and rewrite', () => {
  const snapshot = snapshotOf('sys', [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'plan', thinkingSignature: 'sig' }],
    },
  ]);
  const canonical = canonicalOf(snapshot);
  const payload = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'plan' }] },
    ],
  };
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  );
  const anchor = baseline.items[2]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'clear-reasoning', op: 'replace_text', anchor, text: '' }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  const rewritten = rewriteRequestPayload(payload, plan, {
    appliedRevision: 1,
    baselineSource: 'pi-current',
  });
  assertParity(preview, rewritten);
  assert.equal(preview.deletedCount, 1);
  assert.equal(preview.modifiedCount, 0);
  const input = rewritten.payload.input as Array<Record<string, unknown>>;
  assert.equal(
    input.some(
      (item) => item.type === 'reasoning' || (item.type === 'message' && item.role === 'assistant'),
    ),
    false,
  );
});

test('Anthropic pi-current inserts after merged tool_result history keep earliestChangedIndex aligned', () => {
  const { canonical, payload } = anthropicPiToolFixture(true);
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  );
  const finalAssistant = baseline.items[5]?.anchor;
  const mergedToolResult = baseline.items[4]?.anchor;
  assert(finalAssistant);
  assert(mergedToolResult);
  for (const anchor of [finalAssistant, mergedToolResult]) {
    const plan: ContextEditPlan = {
      presetIds: [],
      ops: [{ id: 'insert', op: 'insert_after', anchor, role: 'user', text: 'inserted' }],
    };
    const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
    const rewritten = rewriteRequestPayload(payload, plan, {
      appliedRevision: 1,
      baselineSource: 'pi-current',
    });
    assertParity(preview, rewritten);
    assert.equal(JSON.stringify(rewritten.payload).includes('inserted'), true);
  }
  const tailPlan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'tail', op: 'insert_after', anchor: { kind: 'tail' }, role: 'user', text: 'tail' }],
  };
  const tailPreview = previewContextEdit(canonical, tailPlan, { baselineSource: 'pi-current' });
  const tailRewrite = rewriteRequestPayload(payload, tailPlan, {
    appliedRevision: 1,
    baselineSource: 'pi-current',
  });
  assertParity(tailPreview, tailRewrite);
  const tailMessages = tailRewrite.payload.messages as Array<Record<string, unknown>>;
  assert.equal(tailMessages.at(-1)?.content, 'tail');
});

test('Legacy ambiguous Responses latest-request draft stays on per-item path and avoids over-delete', () => {
  const { payload } = responsesToolFixture();
  const latestCanonical = requestContext(payload).messages as Record<string, unknown>[];
  const baseline = previewContextEdit(
    latestCanonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'latest-request' },
  );
  const anchor = baseline.items.filter(
    (item) => item.anchor.kind === 'message' && item.anchor.role === 'assistant',
  )[1]?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'del-assistant', op: 'delete', anchor: withoutBaseline(anchor) }],
  };
  const preview = previewContextEdit(latestCanonical, plan, { baselineSource: 'latest-request' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertParity(preview, rewritten);
  assert.equal(preview.deletedCount, 1);
  assert.equal(preview.modifiedCount, 0);
  const input = rewritten.payload.input as Array<Record<string, unknown>>;
  assert.equal(input.filter((item) => item.type === 'reasoning').length, 1);
  assert.equal(input.filter((item) => item.type === 'function_call').length, 2);
  assert.equal(input.filter((item) => item.type === 'function_call_output').length, 2);
  assert.equal(
    input.filter((item) => item.type === 'message' && item.role === 'assistant').length,
    0,
  );
});

test('Legacy ambiguous Anthropic latest-request clear-text keeps thinking-only message and matches preview', () => {
  const { anthropic } = thinkingAssistantFixture();
  const latestCanonical = anthropicMessages(anthropic);
  const baseline = previewContextEdit(
    latestCanonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'latest-request' },
  );
  const anchor = baseline.items.find(
    (item) => item.anchor.kind === 'message' && item.anchor.role === 'assistant',
  )?.anchor;
  assert(anchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'clear', op: 'replace_text', anchor: withoutBaseline(anchor), text: '' }],
  };
  const preview = previewContextEdit(latestCanonical, plan, { baselineSource: 'latest-request' });
  const rewritten = rewriteRequestPayload(anthropic, plan, { appliedRevision: 1 });
  assertParity(preview, rewritten);
  assert.equal(preview.deletedCount, 0);
  assert.equal(preview.modifiedCount, 1);
  assert.equal(preview.unmatchedOps, 0);
  const messages = rewritten.payload.messages as Array<{
    role: string;
    content: Array<Record<string, unknown>>;
  }>;
  assert.equal(messages.length, 2);
  assert.equal(
    messages[1]?.content.some((block) => block.type === 'thinking'),
    true,
  );
  assert.equal(
    messages[1]?.content.some((block) => block.type === 'text'),
    false,
  );
});

test('Anthropic strip_reasoning + clear_text compound ops delete the empty assistant on both baselines in both orders', () => {
  const { canonical, anthropic } = thinkingAssistantFixture();
  for (const baselineSource of ['latest-request', 'pi-current'] as const) {
    const canonicalMessages =
      baselineSource === 'latest-request' ? anthropicMessages(anthropic) : canonical;
    const baseline = previewContextEdit(
      canonicalMessages,
      { presetIds: [], ops: [] },
      { baselineSource },
    );
    const anchor = baseline.items.find(
      (item) => item.anchor.kind === 'message' && item.anchor.role === 'assistant',
    )?.anchor;
    assert(anchor);
    for (const ops of [
      [
        { id: 'strip', op: 'strip_reasoning' as const, anchor },
        { id: 'clear', op: 'replace_text' as const, anchor, text: '' },
      ],
      [
        { id: 'clear', op: 'replace_text' as const, anchor, text: '' },
        { id: 'strip', op: 'strip_reasoning' as const, anchor },
      ],
    ]) {
      const plan: ContextEditPlan = { presetIds: [], ops };
      const preview = previewContextEdit(canonicalMessages, plan, { baselineSource });
      const rewritten = rewriteRequestPayload(anthropic, plan, {
        appliedRevision: 1,
        baselineSource,
      });
      assertParity(preview, rewritten);
      assert.equal(preview.deletedCount, 1);
      assert.equal(preview.modifiedCount, 0);
      assert.equal(preview.strippedReasoningCount, 0);
      assert.equal(preview.unmatchedOps, 0);
      const messages = rewritten.payload.messages as Array<Record<string, unknown>>;
      assert.equal(messages.length, 1);
      assert.equal(messages[0]?.role, 'user');
    }
  }
});

test('strip_reasoning on a reasoning-only assistant deletes the empty turn consistently on both baselines', () => {
  const snapshot = snapshotOf('sys', [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'plan', thinkingSignature: 'sig' }],
    },
  ]);
  const anthropic = {
    model: 'claude-test',
    system: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'plan', signature: 'sig' }],
      },
    ],
  };
  const chat = {
    model: 'gpt-test',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: '', reasoning_content: 'plan' },
    ],
  };
  const responses = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'plan' }] },
    ],
  };
  for (const baselineSource of ['latest-request', 'pi-current'] as const) {
    for (const [payload, expectedDeleted] of [
      [anthropic, 1],
      [chat, 1],
      [responses, baselineSource === 'pi-current' ? 1 : 0],
    ] as const) {
      const canonicalMessages =
        baselineSource === 'latest-request'
          ? (requestContext(payload).messages as Record<string, unknown>[])
          : canonicalOf(snapshot);
      const baseline = previewContextEdit(
        canonicalMessages,
        { presetIds: [], ops: [] },
        { baselineSource },
      );
      const anchor = baseline.items.find(
        (item) => item.anchor.kind === 'message' && item.anchor.role === 'assistant',
      )?.anchor;
      assert(anchor);
      const plan: ContextEditPlan = {
        presetIds: [],
        ops: [{ id: 'strip', op: 'strip_reasoning', anchor }],
      };
      const preview = previewContextEdit(canonicalMessages, plan, { baselineSource });
      const rewritten = rewriteRequestPayload(payload, plan, {
        appliedRevision: 1,
        baselineSource,
      });
      assertParity(preview, rewritten);
      assert.equal(preview.deletedCount, expectedDeleted);
      assert.equal(preview.strippedReasoningCount, 1 - expectedDeleted);
      assert.equal(preview.unmatchedOps, 0);
    }
  }
});

test('Anthropic delete tool_result block + insert_after same anchor inserts after surviving results on both baselines', () => {
  const snapshot = snapshotOf('sys', [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'plan', thinkingSignature: 'sig' },
        { type: 'toolCall', id: 'call_1', name: 'read', arguments: {} },
        { type: 'toolCall', id: 'call_2', name: 'bash', arguments: {} },
      ],
    },
    {
      role: 'toolResult',
      toolCallId: 'call_1',
      toolName: 'read',
      content: [{ type: 'text', text: 'out 1' }],
    },
    {
      role: 'toolResult',
      toolCallId: 'call_2',
      toolName: 'bash',
      content: [{ type: 'text', text: 'out 2' }],
    },
    { role: 'assistant', content: [{ type: 'text', text: 'final' }] },
  ]);
  const anthropic = {
    model: 'claude-test',
    system: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'plan', signature: 'sig' },
          { type: 'tool_use', id: 'call_1', name: 'read', input: {} },
          { type: 'tool_use', id: 'call_2', name: 'bash', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: 'out 1' },
          { type: 'tool_result', tool_use_id: 'call_2', content: 'out 2' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'final' }] },
    ],
  };
  for (const baselineSource of ['latest-request', 'pi-current'] as const) {
    const canonicalMessages =
      baselineSource === 'latest-request' ? anthropicMessages(anthropic) : canonicalOf(snapshot);
    const plan: ContextEditPlan = {
      presetIds: [],
      ops: [
        { id: 'del', op: 'delete', anchor: { kind: 'tool_result', callId: 'call_1' } },
        {
          id: 'ins',
          op: 'insert_after',
          anchor: { kind: 'tool_result', callId: 'call_1' },
          role: 'user',
          text: 'INSERTED',
        },
      ],
    };
    const preview = previewContextEdit(canonicalMessages, plan, { baselineSource });
    const rewritten = rewriteRequestPayload(anthropic, plan, {
      appliedRevision: 1,
      baselineSource,
    });
    assertParity(preview, rewritten);
    assert.equal(preview.unmatchedOps, 0);
    assert.equal(rewritten.summary.insertedCount, 1);
    assert.equal(rewritten.summary.unmatchedOps, 0);
    const messages = rewritten.payload.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    assert.equal(messages.length, 4);
    assert.deepEqual(
      messages[1]?.content.map((block) => block.id ?? block.type),
      ['thinking', 'call_2'],
    );
    assert.deepEqual(messages[2]?.content, [
      { type: 'tool_result', tool_use_id: 'call_2', content: 'out 2' },
      { type: 'text', text: 'INSERTED' },
    ]);
    assert.equal(JSON.stringify(rewritten.payload).includes('call_1'), false);
  }
});

test('strip_reasoning followed by content-adding ops keeps reasoning-only assistant across protocols and baselines', () => {
  const snapshot = snapshotOf('sys', [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'plan', thinkingSignature: 'sig' }],
    },
    { role: 'user', content: [{ type: 'text', text: 'next' }] },
  ]);
  const anthropic = {
    model: 'claude-test',
    system: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'plan', signature: 'sig' }],
      },
      { role: 'user', content: [{ type: 'text', text: 'next' }] },
    ],
  };
  const chat = {
    model: 'gpt-test',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: '', reasoning_content: 'plan' },
      { role: 'user', content: 'next' },
    ],
  };
  const responses = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'plan' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] },
    ],
  };
  const payloads = [anthropic, chat, responses] as const;
  for (const baselineSource of ['latest-request', 'pi-current'] as const) {
    for (const payload of payloads) {
      const canonicalMessages =
        baselineSource === 'latest-request'
          ? (requestContext(payload).messages as Record<string, unknown>[])
          : canonicalOf(snapshot);
      const baseline = previewContextEdit(
        canonicalMessages,
        { presetIds: [], ops: [] },
        { baselineSource },
      );
      const anchor = baseline.items.find(
        (item) => item.anchor.kind === 'message' && item.anchor.role === 'assistant',
      )?.anchor;
      assert(anchor);
      const strip = { id: 'strip', op: 'strip_reasoning' as const, anchor };
      const plans: Array<{
        name: string;
        plan: ContextEditPlan;
        expect: 'modified' | 'placeholder';
      }> = [
        {
          name: 'strip+replace',
          plan: {
            presetIds: [],
            ops: [strip, { id: 'edit', op: 'replace_text', anchor, text: 'X' }],
          },
          expect: 'modified',
        },
        {
          name: 'replace+strip',
          plan: {
            presetIds: [],
            ops: [{ id: 'edit', op: 'replace_text', anchor, text: 'X' }, strip],
          },
          expect: 'modified',
        },
        {
          name: 'strip+placeholder',
          plan: {
            presetIds: [],
            ops: [strip, { id: 'ph', op: 'placeholder', anchor, text: 'X' }],
          },
          expect: 'placeholder',
        },
        {
          name: 'placeholder+strip',
          plan: {
            presetIds: [],
            ops: [{ id: 'ph', op: 'placeholder', anchor, text: 'X' }, strip],
          },
          expect: 'placeholder',
        },
        {
          name: 'preset strip+replace',
          plan: {
            presetIds: ['builtin-strip-old-reasoning'],
            ops: [{ id: 'edit', op: 'replace_text', anchor, text: 'X' }],
          },
          expect: 'modified',
        },
        {
          name: 'preset strip+placeholder',
          plan: {
            presetIds: ['builtin-strip-old-reasoning'],
            ops: [{ id: 'ph', op: 'placeholder', anchor, text: 'X' }],
          },
          expect: 'placeholder',
        },
      ];
      for (const { name, plan, expect } of plans) {
        const preview = previewContextEdit(canonicalMessages, plan, { baselineSource });
        const rewritten = rewriteRequestPayload(payload, plan, {
          appliedRevision: 1,
          baselineSource,
        });
        assertParity(preview, rewritten);
        assert.equal(preview.deletedCount, 0, `${name} deleted`);
        assert.equal(preview.strippedReasoningCount, 1, `${name} stripped`);
        assert.equal(preview.modifiedCount, expect === 'modified' ? 1 : 0, `${name} modified`);
        assert.equal(
          preview.placeholderCount,
          expect === 'placeholder' ? 1 : 0,
          `${name} placeholder`,
        );
        assert.equal(preview.unmatchedOps, 0, `${name} unmatched`);
        const out = JSON.stringify(rewritten.payload);
        assert.equal(out.includes('plan'), false, `${name} reasoning remains`);
        assert.equal(out.includes('X'), true, `${name} edited text missing`);
      }
    }
  }
});

test('OpenAI Responses grouped rewrite strips encrypted-only reasoning items consistently with preview', () => {
  const payload = {
    model: 'o3',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'turn 1' }] },
      {
        type: 'reasoning',
        id: 'rs_1',
        summary: [],
        encrypted_content: 'opaque-encrypted-blob',
      },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'answer 1' }],
      },
      { role: 'user', content: [{ type: 'input_text', text: 'turn 2' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'turn 3' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'turn 4' }] },
    ],
  };
  const canonicalMessages: Record<string, unknown>[] = [
    { role: 'user', content: 'turn 1' },
    {
      role: 'assistant',
      content: 'answer 1',
      reasoning_details: [{ type: 'reasoning.encrypted', data: 'opaque-encrypted-blob' }],
    },
    { role: 'user', content: 'turn 2' },
    { role: 'user', content: 'turn 3' },
    { role: 'user', content: 'turn 4' },
  ];
  const anchor = previewContextEdit(
    canonicalMessages,
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  ).items[1]?.anchor as ContextAnchor;

  for (const plan of [
    {
      presetIds: [],
      ops: [{ id: 'strip-enc', op: 'strip_reasoning' as const, anchor }],
    },
    {
      presetIds: ['builtin-strip-old-reasoning'],
      ops: [],
    },
  ]) {
    const preview = previewContextEdit(canonicalMessages, plan, { baselineSource: 'pi-current' });
    const rewritten = rewriteRequestPayload(payload, plan, {
      appliedRevision: 1,
      baselineSource: 'pi-current',
    });
    assertParity(preview, rewritten);
    assert.equal(preview.strippedReasoningCount, 1);
    assert.equal(preview.unmatchedOps, 0);
    const outInput = (rewritten.payload as { input: Array<Record<string, unknown>> }).input;
    assert.equal(
      outInput.some((item) => item.type === 'reasoning'),
      false,
    );
    assert.equal(JSON.stringify(rewritten.payload).includes('opaque-encrypted-blob'), false);
  }
});

test('OpenAI Chat deletes reasoning-only assistant messages with null or omitted content', () => {
  for (const contentVariant of [{ content: null }, {}]) {
    const payload = {
      model: 'deepseek-reasoner',
      messages: [
        { role: 'user', content: 'turn 1' },
        { role: 'assistant', ...contentVariant, reasoning_content: 'secret thoughts' },
        { role: 'user', content: 'turn 2' },
        { role: 'user', content: 'turn 3' },
        { role: 'user', content: 'turn 4' },
      ],
    };
    const canonicalMessages = requestContext(payload).messages as Record<string, unknown>[];
    const anchor = previewContextEdit(
      canonicalMessages,
      { presetIds: [], ops: [] },
      { baselineSource: 'latest-request' },
    ).items[1]?.anchor as ContextAnchor;

    for (const plan of [
      {
        presetIds: [],
        ops: [{ id: 'strip-null', op: 'strip_reasoning' as const, anchor }],
      },
      {
        presetIds: ['builtin-strip-old-reasoning'],
        ops: [],
      },
    ]) {
      const preview = previewContextEdit(canonicalMessages, plan, {
        baselineSource: 'latest-request',
      });
      const rewritten = rewriteRequestPayload(payload, plan, {
        appliedRevision: 1,
        baselineSource: 'latest-request',
      });
      assertParity(preview, rewritten);
      assert.equal(preview.deletedCount, 1);
      assert.equal(preview.strippedReasoningCount, 0);
      assert.equal(preview.earliestChangedIndex, 1);
      assert.equal(preview.items[1]?.status, 'deleted');
      assert.equal(preview.items[1]?.hasReasoning, true);
      const outMessages = (rewritten.payload as { messages: Array<Record<string, unknown>> })
        .messages;
      assert.equal(outMessages.length, 4);
      assert.equal(
        outMessages.some((msg) => msg.role === 'assistant'),
        false,
      );
    }
  }
});

test('OpenAI Chat empty-string reasoning fields are no-ops for strip preset and manual strip', () => {
  const payload = {
    model: 'gpt-test',
    messages: [
      { role: 'user', content: 'turn 1' },
      {
        role: 'assistant',
        content: 'answer',
        reasoning: '',
        reasoning_content: '',
        reasoning_text: '',
      },
      { role: 'user', content: 'turn 2' },
    ],
  };
  const canonical = requestContext(payload).messages as Record<string, unknown>[];
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'latest-request' },
  );
  assert.equal(baseline.items[1]?.hasReasoning, false);
  const anchor = baseline.items[1]?.anchor as ContextAnchor;
  assert(anchor);

  for (const plan of [
    { presetIds: ['builtin-strip-old-reasoning'], ops: [] },
    {
      presetIds: [],
      ops: [{ id: 'strip-empty-fields', op: 'strip_reasoning' as const, anchor }],
    },
  ]) {
    const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
    const rewritten = rewriteRequestPayload(payload, plan, {
      appliedRevision: 1,
      baselineSource: 'latest-request',
    });
    assertParity(preview, rewritten);
    assert.equal(rewritten.changed, false);
    assert.equal(preview.changedCount, 0);
    assert.equal(preview.deletedCount, 0);
    assert.equal(preview.modifiedCount, 0);
    assert.equal(preview.strippedReasoningCount, 0);
    assert.equal(preview.earliestChangedIndex, null);
    assert.equal(preview.items[1]?.status, 'unchanged');
    assert.equal(preview.items[1]?.hasReasoning, false);
    assert.equal(preview.cacheImpact.status, 'no-change');
  }
});

test('OpenAI Responses empty-summary reasoning items strip consistently with preview', () => {
  const payload = {
    model: 'gpt-4o-mini',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
      { type: 'reasoning', id: 'rs_empty', summary: [{ type: 'summary_text', text: '' }] },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'answer 1' }],
      },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u2' }] },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'answer 2' }],
      },
    ],
  };
  const canonical = requestContext(payload).messages as Record<string, unknown>[];
  assert.equal(canonical[2]?.reasoning, '');
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'latest-request' },
  );
  assert.equal(baseline.items[2]?.hasReasoning, true);
  const anchor = baseline.items[2]?.anchor as ContextAnchor;

  for (const plan of [
    {
      presetIds: [],
      ops: [{ id: 'strip-empty-summary', op: 'strip_reasoning' as const, anchor }],
    },
    {
      presetIds: ['builtin-strip-old-reasoning'],
      ops: [],
    },
  ]) {
    const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
    const rewritten = rewriteRequestPayload(payload, plan, {
      appliedRevision: 1,
      baselineSource: 'latest-request',
    });
    assertParity(preview, rewritten);
    assert.equal(preview.deletedCount, 0);
    assert.equal(preview.strippedReasoningCount, 1);
    assert.equal(preview.earliestChangedIndex, 2);
    assert.equal(preview.items[2]?.status, 'reasoning-stripped');
    assert.equal(preview.items[2]?.hasReasoning, true);
    const outInput = (rewritten.payload as { input: Array<Record<string, unknown>> }).input;
    assert.equal(outInput.length, 4);
    assert.equal(
      outInput.some((item) => item.type === 'reasoning'),
      false,
    );
  }
});

test('OpenAI Responses function_call replace_text with paired tool_result delete matches preview', () => {
  const payload = {
    model: 'gpt-test',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] },
      { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'bash', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'out a' },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'done' }],
      },
    ],
  };
  const canonical = requestContext(payload).messages as Record<string, unknown>[];
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'latest-request' },
  );
  const callAnchor = baseline.items[1]?.anchor as ContextAnchor;
  const resultAnchor = baseline.items[2]?.anchor as ContextAnchor;
  assert(callAnchor);
  assert(resultAnchor);
  assert.equal(baseline.items[1]?.hasToolCalls, true);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      { id: 'replace-call', op: 'replace_text', anchor: callAnchor, text: 'replacement' },
      { id: 'delete-result', op: 'delete', anchor: resultAnchor },
    ],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  const rewritten = rewriteRequestPayload(payload, plan, {
    appliedRevision: 1,
    baselineSource: 'latest-request',
  });
  assertParity(preview, rewritten);
  assert.equal(preview.deletedCount, 1);
  assert.equal(preview.modifiedCount, 2);
  assert.equal(preview.earliestChangedIndex, 1);
  assert.equal(preview.items[1]?.status, 'modified');
  assert.equal(preview.items[1]?.effectiveText, 'replacement');
  assert.deepEqual(preview.items[1]?.deletedCallIds, ['call_a']);
  assert.equal(preview.items[2]?.status, 'deleted');
  const input = (rewritten.payload as { input: Array<Record<string, unknown>> }).input;
  assert.equal(input.length, 3);
  assert.equal(
    input.some((item) => item.type === 'function_call' || item.type === 'function_call_output'),
    false,
  );
  assert.equal(
    input.some(
      (item) =>
        item.type === 'message' && item.role === 'assistant' && item.content === 'replacement',
    ),
    true,
  );
});

function anthropicStripPayload(assistant: Record<string, unknown>) {
  return {
    model: 'claude-test',
    system: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'u1' }] },
      { role: 'assistant', ...assistant },
      { role: 'user', content: 'u2' },
      { role: 'assistant', content: 'answer 2' },
    ],
  };
}

function anthropicStripPlans(canonical: Record<string, unknown>[]) {
  const base = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'latest-request' },
  );
  const anchor = base.items[2]?.anchor as ContextAnchor;
  assert(anchor);
  assert.equal(base.items[2]?.hasReasoning, true);
  const plans: ContextEditPlan[] = [
    { presetIds: ['builtin-strip-old-reasoning'], ops: [] },
    { presetIds: [], ops: [{ id: 'strip', op: 'strip_reasoning', anchor }] },
  ];
  return plans;
}

const anthropicReasoningKeys = [
  'reasoning',
  'reasoning_content',
  'reasoning_text',
  'reasoning_details',
] as const;

test('Anthropic strip-old-reasoning and manual strip_reasoning drop message-level fields and thinking blocks', () => {
  const payload = anthropicStripPayload({
    content: [
      { type: 'thinking', thinking: 'plan', signature: 'sig' },
      { type: 'text', text: 'answer 1' },
    ],
    reasoning: 'field reasoning',
    reasoning_content: 'field reasoning content',
    reasoning_text: 'field reasoning text',
    reasoning_details: [{ type: 'reasoning.text', text: 'field detail' }],
  });
  const canonical = anthropicMessages(payload);
  for (const plan of anthropicStripPlans(canonical)) {
    const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
    const rewritten = rewriteRequestPayload(payload, plan, {
      appliedRevision: 1,
      baselineSource: 'latest-request',
    });
    assertParity(preview, rewritten);
    assert.equal(preview.deletedCount, 0);
    assert.equal(preview.strippedReasoningCount, 1);
    assert.equal(preview.items[2]?.status, 'reasoning-stripped');
    const outMessages = rewritten.payload.messages as Array<Record<string, unknown>>;
    assert.equal(outMessages.length, 4);
    const assistant = outMessages[1] as Record<string, unknown>;
    assert.deepEqual(assistant.content, [{ type: 'text', text: 'answer 1' }]);
    for (const key of anthropicReasoningKeys) {
      assert.equal(Object.hasOwn(assistant, key), false, `${key} should be removed`);
    }
  }
});

test('Anthropic strip_reasoning drops message-level fields on string content for preset and manual ops', () => {
  const payload = anthropicStripPayload({
    content: 'answer 1',
    reasoning: 'field reasoning',
    reasoning_content: 'field reasoning content',
    reasoning_text: 'field reasoning text',
    reasoning_details: [{ type: 'reasoning.text', text: 'field detail' }],
  });
  const canonical = anthropicMessages(payload);
  for (const plan of anthropicStripPlans(canonical)) {
    const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
    const rewritten = rewriteRequestPayload(payload, plan, {
      appliedRevision: 1,
      baselineSource: 'latest-request',
    });
    assertParity(preview, rewritten);
    assert.equal(preview.deletedCount, 0);
    assert.equal(preview.strippedReasoningCount, 1);
    assert.equal(preview.items[2]?.status, 'reasoning-stripped');
    const outMessages = rewritten.payload.messages as Array<Record<string, unknown>>;
    const assistant = outMessages[1] as Record<string, unknown>;
    assert.equal(assistant.content, 'answer 1');
    for (const key of anthropicReasoningKeys) {
      assert.equal(Object.hasOwn(assistant, key), false, `${key} should be removed`);
    }
  }
});

test('Anthropic reasoning-only assistant messages with missing, null, or empty content are deleted consistently', () => {
  for (const contentVariant of [{}, { content: null }, { content: '' }, { content: [] }]) {
    const payload = anthropicStripPayload({ ...contentVariant, reasoning: 'secret thoughts' });
    const canonical = anthropicMessages(payload);
    for (const plan of anthropicStripPlans(canonical)) {
      const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
      const rewritten = rewriteRequestPayload(payload, plan, {
        appliedRevision: 1,
        baselineSource: 'latest-request',
      });
      assertParity(preview, rewritten);
      assert.equal(preview.deletedCount, 1);
      assert.equal(preview.strippedReasoningCount, 0);
      assert.equal(preview.items[2]?.status, 'deleted');
      const outMessages = rewritten.payload.messages as Array<Record<string, unknown>>;
      const assistants = outMessages.filter((message) => message.role === 'assistant');
      assert.equal(assistants.length, 1);
      assert.equal(assistants[0]?.content, 'answer 2');
      assert.equal(
        outMessages.some((message) => Object.hasOwn(message, 'reasoning')),
        false,
      );
    }
  }
});

test('Anthropic strip_reasoning keeps tool_use messages while dropping message-level fields', () => {
  const payload = {
    model: 'claude-test',
    system: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'run' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'bash', input: { command: 'ls' } }],
        reasoning: 'need tool',
        reasoning_content: 'need tool content',
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'follow up' },
      { role: 'assistant', content: 'final' },
    ],
  };
  const canonical = anthropicMessages(payload);
  for (const plan of anthropicStripPlans(canonical)) {
    const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
    const rewritten = rewriteRequestPayload(payload, plan, {
      appliedRevision: 1,
      baselineSource: 'latest-request',
    });
    assertParity(preview, rewritten);
    assert.equal(preview.deletedCount, 0);
    assert.equal(preview.strippedReasoningCount, 1);
    assert.equal(preview.items[2]?.status, 'reasoning-stripped');
    const outMessages = rewritten.payload.messages as Array<Record<string, unknown>>;
    assert.equal(outMessages.length, 6);
    const assistant = outMessages[1] as Record<string, unknown>;
    const content = assistant.content as Array<Record<string, unknown>>;
    assert.equal(
      content.some((block) => block.type === 'tool_use'),
      true,
    );
    for (const key of anthropicReasoningKeys) {
      assert.equal(Object.hasOwn(assistant, key), false, `${key} should be removed`);
    }
  }
});

test('OpenAI Responses unknown raw item replace_text is a no-op in preview and rewrite', () => {
  const payload = {
    model: 'gpt-test',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
      { type: 'web_search_call', id: 'ws_1', status: 'completed' },
      { type: 'summary_text', id: 'sum_1', text: 'old-whitelist-type' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a1' }] },
    ],
  };
  const canonical = requestContext(payload).messages as Record<string, unknown>[];
  for (const baselineSource of ['latest-request', 'pi-current'] as const) {
    const baseline = previewContextEdit(canonical, { presetIds: [], ops: [] }, { baselineSource });
    for (const index of [1, 2]) {
      const anchor = baseline.items[index]?.anchor as ContextAnchor;
      assert(anchor);
      for (const text of ['', 'REPLACED']) {
        const plan: ContextEditPlan = {
          presetIds: [],
          ops: [
            {
              id: `replace-unknown-${baselineSource}-${index}-${text ? 'text' : 'empty'}`,
              op: 'replace_text',
              anchor,
              text,
            },
          ],
        };
        assert.doesNotThrow(() => validateContextEditPlan(plan));
        const preview = previewContextEdit(canonical, plan, { baselineSource });
        const rewritten = rewriteRequestPayload(payload, plan, {
          appliedRevision: 1,
          baselineSource,
        });
        assertParity(preview, rewritten);
        assert.equal(preview.changedCount, 0);
        assert.equal(preview.deletedCount, 0);
        assert.equal(preview.modifiedCount, 0);
        assert.equal(preview.placeholderCount, 0);
        assert.equal(preview.strippedReasoningCount, 0);
        assert.equal(preview.earliestChangedIndex, null);
        assert.equal(preview.items[index]?.status, 'unchanged');
        assert.equal(rewritten.changed, false);
        assert.equal(rewritten.summary.matchedOps, 1);
        assert.equal(rewritten.summary.unmatchedOps, 0);
        assert.equal(rewritten.summary.deletedCount, 0);
        assert.equal(rewritten.summary.modifiedCount, 0);
        assert.equal(rewritten.summary.placeholderCount, 0);
        assert.equal(rewritten.summary.strippedReasoningCount, 0);
        assert.equal(rewritten.summary.insertedCount, 0);
        assert.equal(rewritten.summary.earliestChangedIndex, null);
        assert.deepEqual(rewritten.payload, payload);
      }
    }
  }
});

test('OpenAI Responses unknown raw item placeholder is a no-op in preview and rewrite', () => {
  const payload = {
    model: 'gpt-test',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
      { type: 'web_search_call', id: 'ws_1', status: 'completed' },
      { type: 'summary_text', id: 'sum_1', text: 'old-whitelist-type' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a1' }] },
    ],
  };
  const canonical = requestContext(payload).messages as Record<string, unknown>[];
  for (const baselineSource of ['latest-request', 'pi-current'] as const) {
    const baseline = previewContextEdit(canonical, { presetIds: [], ops: [] }, { baselineSource });
    for (const index of [1, 2]) {
      const anchor = baseline.items[index]?.anchor as ContextAnchor;
      assert(anchor);
      for (const text of [undefined, 'REPLACED'] as const) {
        const plan: ContextEditPlan = {
          presetIds: [],
          ops: [
            {
              id: `placeholder-unknown-${baselineSource}-${index}-${text === undefined ? 'default' : 'text'}`,
              op: 'placeholder',
              anchor,
              ...(text !== undefined ? { text } : {}),
            },
          ],
        };
        assert.doesNotThrow(() => validateContextEditPlan(plan));
        const preview = previewContextEdit(canonical, plan, { baselineSource });
        const rewritten = rewriteRequestPayload(payload, plan, {
          appliedRevision: 1,
          baselineSource,
        });
        assertParity(preview, rewritten);
        assert.equal(preview.changedCount, 0);
        assert.equal(preview.deletedCount, 0);
        assert.equal(preview.modifiedCount, 0);
        assert.equal(preview.placeholderCount, 0);
        assert.equal(preview.strippedReasoningCount, 0);
        assert.equal(preview.earliestChangedIndex, null);
        assert.equal(preview.items[index]?.status, 'unchanged');
        assert.equal(rewritten.changed, false);
        assert.equal(rewritten.summary.matchedOps, 1);
        assert.equal(rewritten.summary.unmatchedOps, 0);
        assert.equal(rewritten.summary.deletedCount, 0);
        assert.equal(rewritten.summary.modifiedCount, 0);
        assert.equal(rewritten.summary.placeholderCount, 0);
        assert.equal(rewritten.summary.strippedReasoningCount, 0);
        assert.equal(rewritten.summary.insertedCount, 0);
        assert.equal(rewritten.summary.earliestChangedIndex, null);
        assert.deepEqual(rewritten.payload, payload);
      }
    }
  }
});

test('OpenAI Responses ordinary assistant message blocks stay editable with preview/rewrite parity', () => {
  const payload = {
    model: 'gpt-test',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a1' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u2' }] },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'web_search_call', id: 'ws_msg_1', status: 'completed' }],
      },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u3' }] },
    ],
  };
  const canonical = requestContext(payload).messages as Record<string, unknown>[];
  for (const baselineSource of ['latest-request', 'pi-current'] as const) {
    const baseline = previewContextEdit(canonical, { presetIds: [], ops: [] }, { baselineSource });
    for (const index of [1, 3]) {
      const anchor = baseline.items[index]?.anchor as ContextAnchor;
      assert(anchor);
      const plan: ContextEditPlan = {
        presetIds: [],
        ops: [
          {
            id: `edit-assistant-${baselineSource}-${index}`,
            op: 'replace_text',
            anchor,
            text: 'REPLACED',
          },
        ],
      };
      const preview = previewContextEdit(canonical, plan, { baselineSource });
      const rewritten = rewriteRequestPayload(payload, plan, {
        appliedRevision: 1,
        baselineSource,
      });
      assertParity(preview, rewritten);
      assert.equal(preview.changedCount, 1);
      assert.equal(preview.modifiedCount, 1);
      assert.equal(preview.items[index]?.status, 'modified');
      assert.equal(rewritten.changed, true);
      assert.equal(rewritten.summary.modifiedCount, 1);
      assert.equal(rewritten.summary.unmatchedOps, 0);
    }
  }
});
