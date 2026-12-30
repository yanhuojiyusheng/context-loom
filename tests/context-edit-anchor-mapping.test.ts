import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type ContextAnchor,
  type ContextEditPlan,
  previewContextEdit,
  rewriteRequestPayload,
} from '../src/context-edit.ts';
import { requestContext } from '../src/protocol.ts';

function assertPreviewMatchesRewrite(
  preview: ReturnType<typeof previewContextEdit>,
  rewritten: ReturnType<typeof rewriteRequestPayload>,
) {
  assert.equal(preview.deletedCount, rewritten.summary.deletedCount);
  assert.equal(preview.modifiedCount, rewritten.summary.modifiedCount);
  assert.equal(preview.placeholderCount, rewritten.summary.placeholderCount);
  assert.equal(preview.strippedReasoningCount, rewritten.summary.strippedReasoningCount);
  assert.equal(preview.unmatchedOps, rewritten.summary.unmatchedOps);
  assert.equal(preview.earliestChangedIndex, rewritten.summary.earliestChangedIndex);
}

function assertLegacyPreviewMatchesRewrite(
  preview: ReturnType<typeof previewContextEdit>,
  rewritten: ReturnType<typeof rewriteRequestPayload>,
) {
  assert.equal(preview.deletedCount, rewritten.summary.deletedCount);
  assert.equal(preview.modifiedCount, rewritten.summary.modifiedCount);
  assert.equal(preview.placeholderCount, rewritten.summary.placeholderCount);
  assert.equal(preview.strippedReasoningCount, rewritten.summary.strippedReasoningCount);
  assert.equal(preview.unmatchedOps, rewritten.summary.unmatchedOps);
}

test('Responses Pi current grouped rewrite applies multi-op edits to split reasoning/text/function_call items', () => {
  const canonical: Record<string, unknown>[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'running' }],
      reasoning_content: 'plan',
      tool_calls: [
        {
          id: 'call_a',
          type: 'function',
          function: { name: 'bash', arguments: '{"command":"a"}' },
        },
        { id: 'call_b', type: 'function', function: { name: 'read', arguments: '{"path":"b"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_a', name: 'bash', content: 'out a' },
    { role: 'tool', tool_call_id: 'call_b', name: 'read', content: 'out b' },
  ];
  const payload = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'plan' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'running' }] },
      {
        type: 'function_call',
        id: 'fc_a',
        call_id: 'call_a',
        name: 'bash',
        arguments: '{"command":"a"}',
      },
      {
        type: 'function_call',
        id: 'fc_b',
        call_id: 'call_b',
        name: 'read',
        arguments: '{"path":"b"}',
      },
      { type: 'function_call_output', call_id: 'call_a', output: 'out a' },
      { type: 'function_call_output', call_id: 'call_b', output: 'out b' },
    ],
  };
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    {
      baselineSource: 'pi-current',
    },
  );
  assert.deepEqual(
    baseline.items.map((item) => item.anchor.baseline),
    ['pi-current', 'pi-current', 'pi-current', 'pi-current', 'pi-current'],
  );
  const userAnchor = baseline.items[1]!.anchor;
  const assistantAnchor = baseline.items[2]!.anchor;
  const resultAAnchor = baseline.items[3]!.anchor;
  const blockCallB = {
    kind: 'tool_call' as const,
    callId: 'call_b',
    block: true,
    baseline: 'pi-current' as const,
  };
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      {
        id: 'replace-assistant',
        op: 'replace_text',
        anchor: assistantAnchor,
        text: 'edited answer',
      },
      { id: 'placeholder-a', op: 'placeholder', anchor: resultAAnchor, text: 'PH a' },
      { id: 'strip-reasoning', op: 'strip_reasoning', anchor: assistantAnchor },
      {
        id: 'insert-after-user',
        op: 'insert_after',
        anchor: userAnchor,
        role: 'user',
        text: 'after user',
      },
      { id: 'delete-call-b', op: 'delete', anchor: blockCallB },
    ],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertPreviewMatchesRewrite(preview, rewritten);
  assert.equal(rewritten.changed, true);
  assert.equal(rewritten.summary.matchedOps, 5);
  assert.deepEqual(
    preview.items.map((item) => item.status),
    ['unchanged', 'unchanged', 'modified', 'placeholder', 'paired-deleted'],
  );
  assert.equal(rewritten.payload.instructions, 'sys');
  const input = rewritten.payload.input as Array<Record<string, unknown>>;
  assert.deepEqual(
    input.map((item) =>
      item.type === 'function_call' ? `call:${String(item.call_id)}` : item.type,
    ),
    ['message', 'message', 'message', 'call:call_a', 'function_call_output'],
  );
  const inserted = input[1] as { role?: string; content?: unknown };
  assert.equal(inserted.role, 'user');
  assert.equal(inserted.content, 'after user');
  const assistantMessage = input[2] as { content?: Array<{ text?: string }> };
  assert.equal(assistantMessage.content?.[0]?.text, 'edited answer');
  const callA = input[3] as { id?: string; call_id?: string };
  assert.equal(callA.id, 'fc_a');
  assert.equal(callA.call_id, 'call_a');
  const outputA = input[4] as { call_id?: string; output?: unknown };
  assert.equal(outputA.call_id, 'call_a');
  assert.equal(outputA.output, 'PH a');
});

test('Responses Pi current block delete removes a text-less assistant call and its output', () => {
  const canonical: Record<string, unknown>[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [],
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
      {
        type: 'function_call',
        id: 'fc_a',
        call_id: 'call_a',
        name: 'bash',
        arguments: '{}',
      },
      { type: 'function_call_output', call_id: 'call_a', output: 'out a' },
    ],
  };
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      {
        id: 'delete-call-a',
        op: 'delete',
        anchor: { kind: 'tool_call', callId: 'call_a', block: true, baseline: 'pi-current' },
      },
    ],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertPreviewMatchesRewrite(preview, rewritten);
  assert.deepEqual(
    preview.items.map((item) => item.status),
    ['unchanged', 'unchanged', 'paired-deleted', 'paired-deleted'],
  );
  assert.deepEqual(rewritten.payload.input, [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
  ]);
  assert.equal(rewritten.payload.instructions, 'sys');
});

test('Responses legacy per-item single tool_call anchor pairs its tool result in preview and rewrite', () => {
  const canonical: Record<string, unknown>[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [],
      tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'bash', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_a', name: 'bash', content: 'out a' },
  ];
  const payload = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'bash', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'out a' },
    ],
  };
  const legacyPlan: ContextEditPlan = {
    presetIds: [],
    ops: [
      {
        id: 'delete-a',
        op: 'delete',
        anchor: {
          kind: 'tool_call',
          callId: 'call_a',
          baseline: undefined,
        } as unknown as ContextAnchor,
      },
    ],
  };
  const preview = previewContextEdit(canonical, legacyPlan, {
    baselineSource: 'pi-current',
    legacyResponsesPerItem: true,
  });
  const rewritten = rewriteRequestPayload(payload, legacyPlan, { appliedRevision: 1 });
  assert.equal(preview.deletedCount, 2);
  assert.equal(preview.modifiedCount, 0);
  assert.equal(preview.deletedCount, rewritten.summary.deletedCount);
  assert.equal(preview.modifiedCount, rewritten.summary.modifiedCount);
  assert.equal(preview.unmatchedOps, 0);
  assert.deepEqual(
    preview.items.map((item) => item.status),
    ['unchanged', 'unchanged', 'paired-deleted', 'paired-deleted'],
  );
  assert.deepEqual(rewritten.payload.input, [payload.input[0]]);
});

test('Responses legacy per-item tool_call anchors pair single and parallel tool results in preview', () => {
  const canonical: Record<string, unknown>[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [],
      tool_calls: [
        { id: 'call_a', type: 'function', function: { name: 'bash', arguments: '{}' } },
        { id: 'call_b', type: 'function', function: { name: 'read', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_a', name: 'bash', content: 'out a' },
    { role: 'tool', tool_call_id: 'call_b', name: 'read', content: 'out b' },
  ];
  const payload = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      {
        type: 'function_call',
        id: 'fc_a',
        call_id: 'call_a',
        name: 'bash',
        arguments: '{}',
      },
      {
        type: 'function_call',
        id: 'fc_b',
        call_id: 'call_b',
        name: 'read',
        arguments: '{}',
      },
      { type: 'function_call_output', call_id: 'call_a', output: 'out a' },
      { type: 'function_call_output', call_id: 'call_b', output: 'out b' },
    ],
  };
  const cases: Array<{
    name: string;
    ops: ContextEditPlan['ops'];
    statuses: string[];
    expectedDeleted: number;
    expectedModified: number;
    expectedInput: string[];
  }> = [
    {
      name: 'parallel first call',
      ops: [
        {
          id: 'delete-a',
          op: 'delete',
          anchor: { kind: 'tool_call', callId: 'call_a', baseline: 'pi-current' },
        },
      ],
      statuses: ['unchanged', 'unchanged', 'modified', 'paired-deleted', 'unchanged'],
      expectedDeleted: 2,
      expectedModified: 0,
      expectedInput: ['message:user', 'function_call:call_b', 'function_call_output:call_b'],
    },
    {
      name: 'parallel call',
      ops: [
        {
          id: 'delete-b',
          op: 'delete',
          anchor: { kind: 'tool_call', callId: 'call_b', baseline: 'pi-current' },
        },
      ],
      statuses: ['unchanged', 'unchanged', 'modified', 'unchanged', 'paired-deleted'],
      expectedDeleted: 2,
      expectedModified: 0,
      expectedInput: ['message:user', 'function_call:call_a', 'function_call_output:call_a'],
    },
    {
      name: 'all parallel calls',
      ops: [
        {
          id: 'delete-a',
          op: 'delete',
          anchor: { kind: 'tool_call', callId: 'call_a', baseline: 'pi-current' },
        },
        {
          id: 'delete-b',
          op: 'delete',
          anchor: { kind: 'tool_call', callId: 'call_b', baseline: 'pi-current' },
        },
      ],
      statuses: ['unchanged', 'unchanged', 'paired-deleted', 'paired-deleted', 'paired-deleted'],
      expectedDeleted: 4,
      expectedModified: 0,
      expectedInput: ['message:user'],
    },
  ];
  for (const testCase of cases) {
    const legacyPlan: ContextEditPlan = {
      presetIds: [],
      ops: testCase.ops.map((op) => ({
        ...op,
        anchor: { ...op.anchor, baseline: undefined },
      })) as ContextEditPlan['ops'],
    };
    const preview = previewContextEdit(canonical, legacyPlan, {
      baselineSource: 'pi-current',
      legacyResponsesPerItem: true,
    });
    const rewritten = rewriteRequestPayload(payload, legacyPlan, { appliedRevision: 1 });
    assert.equal(preview.deletedCount, testCase.expectedDeleted, testCase.name);
    assert.equal(preview.modifiedCount, testCase.expectedModified, testCase.name);
    assert.equal(preview.deletedCount, rewritten.summary.deletedCount, testCase.name);
    assert.equal(preview.modifiedCount, rewritten.summary.modifiedCount, testCase.name);
    assert.equal(preview.unmatchedOps, rewritten.summary.unmatchedOps, testCase.name);
    assert.deepEqual(
      preview.items.map((item) => item.status),
      testCase.statuses,
      testCase.name,
    );
    const input = rewritten.payload.input as Array<Record<string, unknown>>;
    assert.deepEqual(
      input.map((item) =>
        item.type === 'function_call' || item.type === 'function_call_output'
          ? `${String(item.type)}:${String(item.call_id)}`
          : `${String(item.type)}:${String(item.role)}`,
      ),
      testCase.expectedInput,
      testCase.name,
    );
  }
});

test('Anthropic Pi current merged parallel tool_result preview and rewrite agree across block deletes and edits', () => {
  const canonical: Record<string, unknown>[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'running' },
        { type: 'thinking', thinking: 'hmm' },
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
          { type: 'thinking', thinking: 'hmm' },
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
  assert.equal(baseline.items[1]!.anchor.kind, 'message');
  assert.equal(baseline.items[2]!.anchor.kind, 'message');
  assert.deepEqual(
    baseline.items.slice(3).map((item) => item.anchor),
    [
      { kind: 'tool_result', callId: 'tu_a', toolName: 'bash', baseline: 'pi-current' },
      { kind: 'tool_result', callId: 'tu_b', toolName: 'read', baseline: 'pi-current' },
    ],
  );
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      { id: 'replace-user', op: 'replace_text', anchor: baseline.items[1]!.anchor, text: 'hi' },
      { id: 'placeholder-b', op: 'placeholder', anchor: baseline.items[4]!.anchor, text: 'PH b' },
      { id: 'strip-reasoning', op: 'strip_reasoning', anchor: baseline.items[2]!.anchor },
      {
        id: 'delete-call-a',
        op: 'delete',
        anchor: { kind: 'tool_call', callId: 'tu_a', block: true, baseline: 'pi-current' },
      },
      {
        id: 'insert-after-assistant',
        op: 'insert_after',
        anchor: baseline.items[2]!.anchor,
        role: 'user',
        text: 'after assistant',
      },
    ],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertPreviewMatchesRewrite(preview, rewritten);
  assert.equal(rewritten.changed, true);
  assert.equal(rewritten.summary.matchedOps, 5);
  assert.deepEqual(
    preview.items.map((item) => item.status),
    ['unchanged', 'modified', 'reasoning-stripped', 'paired-deleted', 'placeholder'],
  );
  const messages = rewritten.payload.messages as Array<{
    role: string;
    content: Array<Record<string, unknown>>;
  }>;
  assert.equal(messages.length, 3);
  assert.deepEqual(messages[0]?.content, [{ type: 'text', text: 'hi' }]);
  assert.deepEqual(
    messages[1]?.content.map((block) => block.id ?? block.type),
    ['text', 'tu_b'],
  );
  assert.deepEqual(messages[2]?.content, [
    { type: 'tool_result', tool_use_id: 'tu_b', content: 'PH b' },
    { type: 'text', text: 'after assistant' },
  ]);
});

test('Anthropic Pi current block delete collapses a merged parallel tool_result message when all results are removed', () => {
  const canonical: Record<string, unknown>[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [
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
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      {
        id: 'delete-call-a',
        op: 'delete',
        anchor: { kind: 'tool_call', callId: 'tu_a', block: true, baseline: 'pi-current' },
      },
      {
        id: 'delete-call-b',
        op: 'delete',
        anchor: { kind: 'tool_call', callId: 'tu_b', block: true, baseline: 'pi-current' },
      },
    ],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertPreviewMatchesRewrite(preview, rewritten);
  assert.deepEqual(
    preview.items.map((item) => item.status),
    ['unchanged', 'unchanged', 'paired-deleted', 'paired-deleted', 'paired-deleted'],
  );
  assert.deepEqual(rewritten.payload.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
  ]);
});

test('Responses Pi current grouped rewrite matches composite Pi call ids when wire function_call omits id', () => {
  const canonical: Record<string, unknown>[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'running' }],
      tool_calls: [
        {
          id: 'call_a|fc_a',
          type: 'function',
          function: { name: 'bash', arguments: '{}' },
        },
        { id: 'call_b|fc_b', type: 'function', function: { name: 'read', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'call_a|fc_a', name: 'bash', content: 'out a' },
    { role: 'tool', tool_call_id: 'call_b|fc_b', name: 'read', content: 'out b' },
  ];
  const payload = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'running' }] },
      { type: 'function_call', call_id: 'call_a', name: 'bash', arguments: '{}' },
      { type: 'function_call', call_id: 'call_b', name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'out a' },
      { type: 'function_call_output', call_id: 'call_b', output: 'out b' },
    ],
  };
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  );
  const resultAAnchor = baseline.items[3]!.anchor;
  assert.equal(resultAAnchor.kind, 'tool_result');
  assert.equal(resultAAnchor.callId, 'call_a|fc_a');
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      { id: 'placeholder-a', op: 'placeholder', anchor: resultAAnchor, text: 'PH a' },
      {
        id: 'delete-call-b',
        op: 'delete',
        anchor: {
          kind: 'tool_call',
          callId: 'call_b|fc_b',
          block: true,
          baseline: 'pi-current',
        },
      },
    ],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertPreviewMatchesRewrite(preview, rewritten);
  assert.equal(rewritten.summary.matchedOps, 2);
  assert.equal(rewritten.summary.unmatchedOps, 0);
  const input = rewritten.payload.input as Array<Record<string, unknown>>;
  assert.deepEqual(
    input.map((item) =>
      item.type === 'function_call' || item.type === 'function_call_output'
        ? `${String(item.type)}:${String(item.call_id)}`
        : `${String(item.type)}:${String(item.role)}`,
    ),
    ['message:user', 'message:assistant', 'function_call:call_a', 'function_call_output:call_a'],
  );
  const outputA = input.find((item) => item.type === 'function_call_output') as {
    output?: unknown;
  };
  assert.equal(outputA.output, 'PH a');
});

test('Anthropic Pi current parallel tool_result insert_after reports canonical earliestChangedIndex', () => {
  const canonical: Record<string, unknown>[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [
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
    { baselineSource: 'pi-current' },
  );
  for (const [name, index] of [
    ['assistant', 2],
    ['first tool_result', 3],
  ] as const) {
    const plan: ContextEditPlan = {
      presetIds: [],
      ops: [
        {
          id: `insert-after-${name}`,
          op: 'insert_after',
          anchor: baseline.items[index]!.anchor,
          role: 'user',
          text: `after ${name}`,
        },
      ],
    };
    const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
    const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
    assertPreviewMatchesRewrite(preview, rewritten);
    assert.equal(preview.earliestChangedIndex, 5, name);
    assert.equal(rewritten.summary.matchedOps, 1);
  }
});

test('Anthropic latest-request merged tool_result insert_after matches preview and rewrite', () => {
  const payload = {
    model: 'claude-test',
    system: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      {
        role: 'assistant',
        content: [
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
  const canonical = requestContext(payload).messages as Record<string, unknown>[];
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      {
        id: 'insert-after-merged-tool-result',
        op: 'insert_after',
        anchor: { kind: 'tool_result', callId: 'tu_a' },
        role: 'user',
        text: 'note after merged result',
      },
    ],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertPreviewMatchesRewrite(preview, rewritten);
  assert.equal(preview.unmatchedOps, 0);
  assert.equal(rewritten.summary.matchedOps, 1);
  assert.equal(rewritten.summary.unmatchedOps, 0);
  assert.equal(rewritten.summary.insertedCount, 1);
  assert.equal(preview.earliestChangedIndex, 4);
  assert.ok(preview.totalEffectiveTokens > preview.totalOriginalTokens);
  const messages = rewritten.payload.messages as Array<Record<string, unknown>>;
  const merged = messages[2]?.content as Array<Record<string, unknown>>;
  assert.equal(merged.at(-1)?.type, 'text');
  assert.equal(merged.at(-1)?.text, 'note after merged result');
});

test('Anthropic latest-request merged tool_result insert_after before trailing assistant invalidates suffix cache', () => {
  const payload = {
    model: 'claude-test',
    system: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      {
        role: 'assistant',
        content: [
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
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'trailing assistant reply '.repeat(40) }],
      },
    ],
  };
  const canonical = requestContext(payload).messages as Record<string, unknown>[];
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      {
        id: 'insert-after-merged-tool-result-mid',
        op: 'insert_after',
        anchor: { kind: 'tool_result', callId: 'tu_a', baseline: 'latest-request' },
        role: 'user',
        text: 'mid-conversation inserted instruction',
      },
    ],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  const rewritten = rewriteRequestPayload(payload, plan, {
    appliedRevision: 1,
    baselineSource: 'latest-request',
  });
  assertPreviewMatchesRewrite(preview, rewritten);
  assert.equal(preview.earliestChangedIndex, 4);
  assert.ok(preview.earliestChangedIndex! < canonical.length);
  assert.ok(preview.cacheImpact.invalidatedTokens > 0);
});

test('Responses latest-request per-item deletes match preview and rewrite for reasoning, text, call, and output', () => {
  const payload = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'plan' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'running' }] },
      { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'bash', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'out a' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] },
    ],
  };
  const canonical = requestContext(payload).messages as Record<string, unknown>[];
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'latest-request' },
  );
  assert.deepEqual(
    baseline.items.map((item) => item.anchor.kind),
    ['system', 'message', 'message', 'message', 'tool_call', 'tool_result', 'message'],
  );
  const reasoningAnchor = baseline.items.find((item) => item.hasReasoning)?.anchor;
  const assistantTextAnchor = baseline.items.find(
    (item) => item.role === 'assistant' && !item.hasReasoning && !item.hasToolCalls,
  )?.anchor;
  const callAnchor = baseline.items.find((item) => item.anchor.kind === 'tool_call')?.anchor;
  const resultAnchor = baseline.items.find((item) => item.anchor.kind === 'tool_result')?.anchor;
  assert(reasoningAnchor);
  assert(assistantTextAnchor);
  assert(callAnchor);
  assert(resultAnchor);

  const cases = [
    {
      name: 'reasoning',
      anchor: reasoningAnchor,
      deletedCount: 1,
      expectedTypes: ['message', 'message', 'function_call', 'function_call_output', 'message'],
    },
    {
      name: 'assistant text',
      anchor: assistantTextAnchor,
      deletedCount: 1,
      expectedTypes: ['message', 'reasoning', 'function_call', 'function_call_output', 'message'],
    },
    {
      name: 'function_call',
      anchor: callAnchor,
      deletedCount: 2,
      expectedTypes: ['message', 'reasoning', 'message', 'message'],
    },
    {
      name: 'function_call block',
      anchor: { kind: 'tool_call', callId: 'call_a', block: true } as const,
      deletedCount: 2,
      expectedTypes: ['message', 'reasoning', 'message', 'message'],
    },
    {
      name: 'function_call_output',
      anchor: resultAnchor,
      deletedCount: 2,
      expectedTypes: ['message', 'reasoning', 'message', 'message'],
    },
  ] as const;
  for (const testCase of cases) {
    const plan: ContextEditPlan = {
      presetIds: [],
      ops: [{ id: `delete-${testCase.name}`, op: 'delete', anchor: testCase.anchor }],
    };
    const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
    const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
    assertPreviewMatchesRewrite(preview, rewritten);
    assert.equal(rewritten.changed, true, testCase.name);
    assert.equal(rewritten.summary.matchedOps, 1, testCase.name);
    assert.equal(rewritten.summary.unmatchedOps, 0, testCase.name);
    assert.equal(preview.deletedCount, testCase.deletedCount, testCase.name);
    assert.equal(rewritten.summary.deletedCount, testCase.deletedCount, testCase.name);
    const input = rewritten.payload.input as Array<Record<string, unknown>>;
    assert.deepEqual(
      input.map((item) => String(item.type)),
      testCase.expectedTypes,
      testCase.name,
    );
  }
});

test('Responses latest-request multi-op edits match preview and rewrite across split items', () => {
  const payload = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'plan' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'running' }] },
      { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'bash', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'out a' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] },
    ],
  };
  const canonical = requestContext(payload).messages as Record<string, unknown>[];
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'latest-request' },
  );
  const userAnchor = baseline.items.find((item) => item.role === 'user')?.anchor;
  const reasoningAnchor = baseline.items.find((item) => item.hasReasoning)?.anchor;
  const assistantTextAnchor = baseline.items.find(
    (item) => item.role === 'assistant' && !item.hasReasoning && !item.hasToolCalls,
  )?.anchor;
  const resultAnchor = baseline.items.find((item) => item.anchor.kind === 'tool_result')?.anchor;
  assert(userAnchor);
  assert(reasoningAnchor);
  assert(assistantTextAnchor);
  assert(resultAnchor);
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      { id: 'replace-assistant', op: 'replace_text', anchor: assistantTextAnchor, text: 'edited' },
      { id: 'placeholder-result', op: 'placeholder', anchor: resultAnchor, text: 'PH a' },
      { id: 'strip-reasoning', op: 'strip_reasoning', anchor: reasoningAnchor },
      {
        id: 'insert-after-user',
        op: 'insert_after',
        anchor: userAnchor,
        role: 'user',
        text: 'after user',
      },
    ],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertPreviewMatchesRewrite(preview, rewritten);
  assert.equal(rewritten.changed, true);
  assert.equal(rewritten.summary.matchedOps, 4);
  assert.equal(rewritten.summary.unmatchedOps, 0);
  assert.deepEqual(
    preview.items.map((item) => item.status),
    [
      'unchanged',
      'unchanged',
      'reasoning-stripped',
      'modified',
      'unchanged',
      'placeholder',
      'unchanged',
    ],
  );
  assert.equal(rewritten.payload.instructions, 'sys');
  const input = rewritten.payload.input as Array<Record<string, unknown>>;
  assert.deepEqual(
    input.map((item) => String(item.type)),
    ['message', 'message', 'message', 'function_call', 'function_call_output', 'message'],
  );
  assert.equal(input[1]?.content, 'after user');
  const assistant = input[2] as { content?: Array<{ text?: string }> };
  assert.equal(assistant.content?.[0]?.text, 'edited');
  const output = input[4] as { output?: unknown };
  assert.equal(output.output, 'PH a');
});

test('Responses latest-request preset-only still matches preview when items carry ids', () => {
  const payload = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'old' }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'plan' }] },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'old answer' }],
      },
      { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'bash', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'out a' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'latest' }] },
    ],
  };
  const canonical = requestContext(payload).messages as Record<string, unknown>[];
  const plan: ContextEditPlan = {
    presetIds: ['builtin-strip-old-reasoning'],
    ops: [],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'latest-request' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertPreviewMatchesRewrite(preview, rewritten);
  assert.equal(preview.strippedReasoningCount, 1);
  assert.equal(rewritten.summary.strippedReasoningCount, 1);
  const input = rewritten.payload.input as Array<Record<string, unknown>>;
  assert.equal(
    input.some((item) => item.type === 'reasoning'),
    false,
  );
  assert.deepEqual(
    input.map((item) => String(item.type)),
    ['message', 'message', 'function_call', 'function_call_output', 'message'],
  );
});

test('Responses Pi current baseline still groups split items for a single merged-anchor edit', () => {
  const canonical: Record<string, unknown>[] = [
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
    { baselineSource: 'pi-current' },
  );
  const assistantAnchor = baseline.items[2]!.anchor;
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [{ id: 'replace-assistant', op: 'replace_text', anchor: assistantAnchor, text: 'edited' }],
  };
  const preview = previewContextEdit(canonical, plan, { baselineSource: 'pi-current' });
  const rewritten = rewriteRequestPayload(payload, plan, { appliedRevision: 1 });
  assertPreviewMatchesRewrite(preview, rewritten);
  assert.equal(preview.modifiedCount, 1);
  assert.equal(rewritten.summary.modifiedCount, 1);
  assert.equal(rewritten.summary.matchedOps, 1);
  const input = rewritten.payload.input as Array<Record<string, unknown>>;
  assert.deepEqual(
    input.map((item) => String(item.type)),
    ['message', 'reasoning', 'message', 'function_call', 'function_call_output'],
  );
  const assistant = input[2] as { content?: Array<{ text?: string }> };
  assert.equal(assistant.content?.[0]?.text, 'edited');
});

test('Responses legacy per-item deleting a tool_call keeps retained reasoning in preview', () => {
  const canonical: Record<string, unknown>[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [],
      reasoning_content: 'secret plan',
      tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'bash', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_a', name: 'bash', content: 'out a' },
  ];
  const payload = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'secret plan' }] },
      { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'bash', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'out a' },
    ],
  };
  const legacyPlan: ContextEditPlan = {
    presetIds: [],
    ops: [
      {
        id: 'delete-a',
        op: 'delete',
        anchor: { kind: 'tool_call', callId: 'call_a' } as unknown as ContextAnchor,
      },
    ],
  };
  const preview = previewContextEdit(canonical, legacyPlan, {
    baselineSource: 'pi-current',
    legacyResponsesPerItem: true,
  });
  const rewritten = rewriteRequestPayload(payload, legacyPlan, { appliedRevision: 1 });
  assertLegacyPreviewMatchesRewrite(preview, rewritten);
  const assistant = preview.items[2]!;
  assert.equal(assistant.status, 'modified');
  assert.ok(assistant.effectiveTokens > 0);
  assert.deepEqual(assistant.deletedCallIds, ['call_a']);
  assert.deepEqual(
    (rewritten.payload.input as Array<Record<string, unknown>>).map((item) => String(item.type)),
    ['message', 'reasoning'],
  );
});

test('Responses legacy per-item deleting an assistant message keeps remaining reasoning and tool calls', () => {
  const canonical: Record<string, unknown>[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'hi' }],
      reasoning_content: 'secret plan',
      tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'bash', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_a', name: 'bash', content: 'out a' },
  ];
  const payload = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'secret plan' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi' }] },
      { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'bash', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'out a' },
    ],
  };
  const legacyPlan: ContextEditPlan = {
    presetIds: [],
    ops: [
      {
        id: 'delete-message',
        op: 'delete',
        anchor: { kind: 'message', role: 'assistant', contentHash: 'hash', occurrence: 0 },
      },
    ],
  };
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  );
  const assistantAnchor = { ...baseline.items[2]!.anchor } as Record<string, unknown>;
  delete assistantAnchor.baseline;
  legacyPlan.ops = [
    { id: 'delete-message', op: 'delete', anchor: assistantAnchor as unknown as ContextAnchor },
  ];
  const preview = previewContextEdit(canonical, legacyPlan, {
    baselineSource: 'pi-current',
    legacyResponsesPerItem: true,
  });
  const rewritten = rewriteRequestPayload(payload, legacyPlan, { appliedRevision: 1 });
  assertLegacyPreviewMatchesRewrite(preview, rewritten);
  const assistant = preview.items[2]!;
  assert.equal(assistant.status, 'modified');
  assert.equal(assistant.textCleared, true);
  assert.equal(assistant.effectiveText, '');
  assert.ok(assistant.effectiveTokens > 0);
  assert.equal(preview.items[3]!.status, 'unchanged');
  assert.deepEqual(
    (rewritten.payload.input as Array<Record<string, unknown>>).map((item) => String(item.type)),
    ['message', 'reasoning', 'function_call', 'function_call_output'],
  );
});

test('Responses legacy per-item deleting assistant text keeps reasoning when no tool calls exist', () => {
  const canonical: Record<string, unknown>[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'hi' }],
      reasoning_content: 'secret plan',
    },
  ];
  const payload = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'secret plan' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi' }] },
    ],
  };
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  );
  const assistantAnchor = { ...baseline.items[2]!.anchor } as Record<string, unknown>;
  delete assistantAnchor.baseline;
  const legacyPlan: ContextEditPlan = {
    presetIds: [],
    ops: [
      { id: 'delete-message', op: 'delete', anchor: assistantAnchor as unknown as ContextAnchor },
    ],
  };
  const preview = previewContextEdit(canonical, legacyPlan, {
    baselineSource: 'pi-current',
    legacyResponsesPerItem: true,
  });
  const rewritten = rewriteRequestPayload(payload, legacyPlan, { appliedRevision: 1 });
  assertLegacyPreviewMatchesRewrite(preview, rewritten);
  const assistant = preview.items[2]!;
  assert.equal(assistant.status, 'modified');
  assert.equal(assistant.textCleared, true);
  assert.ok(assistant.effectiveTokens > 0);
  assert.deepEqual(
    (rewritten.payload.input as Array<Record<string, unknown>>).map((item) => String(item.type)),
    ['message', 'reasoning'],
  );
});

test('Responses legacy per-item strip reasoning counts stripped instead of deleted for manual and preset paths', () => {
  const canonical: Record<string, unknown>[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'assistant', content: [], reasoning_content: 'secret thoughts' },
  ];
  const payload = {
    model: 'gpt-test',
    instructions: 'sys',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      {
        type: 'reasoning',
        id: 'rs_1',
        summary: [{ type: 'summary_text', text: 'secret thoughts' }],
      },
    ],
  };
  const baseline = previewContextEdit(
    canonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  );
  const reasoningAnchor = { ...baseline.items[2]!.anchor } as Record<string, unknown>;
  delete reasoningAnchor.baseline;
  const manualPlan: ContextEditPlan = {
    presetIds: [],
    ops: [
      {
        id: 'strip-reasoning',
        op: 'strip_reasoning',
        anchor: reasoningAnchor as unknown as ContextAnchor,
      },
    ],
  };
  const manualPreview = previewContextEdit(canonical, manualPlan, {
    baselineSource: 'pi-current',
    legacyResponsesPerItem: true,
  });
  const manualRewritten = rewriteRequestPayload(payload, manualPlan, { appliedRevision: 1 });
  assertLegacyPreviewMatchesRewrite(manualPreview, manualRewritten);
  assert.equal(manualPreview.strippedReasoningCount, 1);
  assert.equal(manualPreview.deletedCount, 0);
  assert.equal(manualPreview.items[2]!.status, 'reasoning-stripped');
  assert.equal(manualPreview.items[2]!.effectiveTokens, 0);

  const presetCanonical: Record<string, unknown>[] = [
    ...canonical,
    { role: 'user', content: [{ type: 'text', text: 'next' }] },
  ];
  const presetPayload = {
    ...payload,
    input: [
      ...payload.input,
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] },
    ],
  };
  const presetPlan: ContextEditPlan = {
    presetIds: ['builtin-strip-old-reasoning'],
    ops: [],
  };
  const presetPreview = previewContextEdit(presetCanonical, presetPlan, {
    baselineSource: 'pi-current',
    legacyResponsesPerItem: true,
  });
  const presetRewritten = rewriteRequestPayload(presetPayload, presetPlan, { appliedRevision: 1 });
  assertLegacyPreviewMatchesRewrite(presetPreview, presetRewritten);
  assert.equal(presetPreview.strippedReasoningCount, 1);
  assert.equal(presetPreview.deletedCount, 0);
  assert.equal(presetPreview.items[2]!.status, 'reasoning-stripped');
  assert.equal(presetPreview.items[2]!.effectiveTokens, 0);
});
