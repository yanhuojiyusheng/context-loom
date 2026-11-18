import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DetailService } from '../src/detail-service.ts';
import type { PiNativeContext } from '../src/pi-current.ts';
import { piCurrentRequest } from '../src/pi-current-context.ts';
import { parsePiHistory, piHistorySystemPrompt } from '../src/pi-history.ts';
import { reconstructPiRequests } from '../src/pi-reconstructed.ts';

const systems = [
  {
    role: 'system',
    content: 'base system',
    sections: { rules: 'obsolete rule', skills: 'skill text' },
    toolsAdded: [{ name: 'read', parameters: { type: 'object' } }],
  },
  { role: 'system', content: 'additional system', sections: { rules: 'effective rule' } },
];
const snapshot: PiNativeContext = {
  capturedAt: '2026-01-01T00:00:00Z',
  branchId: 'leaf',
  systemPrompt: piHistorySystemPrompt(systems),
  messages: [
    ...systems,
    { role: 'user', content: 'first user\0🙂' },
    {
      role: 'assistant',
      model: 'local',
      content: [
        { type: 'thinking', thinking: 'reasoning', thinkingSignature: 'signature' },
        { type: 'toolCall', id: 'call', name: 'read', arguments: { path: 'a' } },
      ],
    },
    {
      role: 'toolResult',
      toolCallId: 'call',
      toolName: 'read',
      content: [{ type: 'text', text: 'tool result' }],
    },
  ],
  tools: [{ name: 'read', parameters: { type: 'object' } }],
  model: { provider: 'local', id: 'local', api: 'openai-completions' },
  thinkingLevel: 'high',
};

test('Pi current adapts to the same ordinary request format with one effective system instruction', () => {
  const request = piCurrentRequest(snapshot);
  const messages = request.messages as Record<string, unknown>[];
  assert.equal(messages.filter((message) => message.role === 'system').length, 1);
  assert.equal(messages[0]?.content, snapshot.systemPrompt);
  assert.doesNotMatch(String(messages[0]?.content), /obsolete rule/);
  assert.equal(messages[1]?.content, 'first user\0🙂');
  assert.equal(messages[2]?.reasoning_content, 'reasoning');
  assert.equal(messages[3]?.role, 'tool');
  assert.equal(messages[3]?.tool_call_id, 'call');
  assert.deepEqual(request.tools, [{ type: 'function', function: snapshot.tools[0] }]);

  const entries = [
    { type: 'session', version: 3, id: 'session' },
    ...snapshot.messages.map((message, index) => ({
      type: 'message',
      id: `e${index}`,
      parentId: index ? `e${index - 1}` : null,
      message,
    })),
    {
      type: 'message',
      id: 'reply',
      parentId: `e${snapshot.messages.length - 1}`,
      message: { role: 'assistant', model: 'local', content: 'reply', timestamp: 1 },
    },
  ];
  const parsed = parsePiHistory(
    Buffer.from(`${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`),
  );
  const calls = [...reconstructPiRequests({ id: 'source', sessionId: 'session' }, parsed.entries)];
  assert.deepEqual(
    request,
    calls.at(-1)?.request,
    'file-current and history reconstruction use the same conversion',
  );
});

test('current tokens follow unified request paths, deduplicate system messages, and cache without retaining another request body', async () => {
  const service = new DetailService();
  try {
    const request = piCurrentRequest(snapshot);
    const result = await service.currentTokens('current-1', request, 'local').promise;
    assert(result.estimated > 0);
    assert(result.units.tools && result.units['tools[0]']);
    assert(result.units['messages[0].content.sections[0]']);
    assert(result.units['messages[1].content']);
    assert(result.units['messages[2].reasoning_content']);
    assert(result.units['messages[2].tool_calls[0]']);
    assert(result.units['messages[3].content[0]']);
    assert.equal(result.units['messages[4].content'], undefined);
    const inaccessible = Object.defineProperty({}, 'messages', {
      get() {
        throw new Error('cached current token estimates must not read the body again');
      },
    });
    assert.deepEqual(
      await service.currentTokens('current-1', inaccessible, 'local').promise,
      result,
    );
    const changed = await service.currentTokens(
      'current-2',
      { messages: [{ role: 'user', content: 'tiny' }] },
      null,
    ).promise;
    assert(changed.estimated < result.estimated);
  } finally {
    await service.close();
  }
});

test('Pi adapters keep actual context and exclude record envelopes, including already normalized snapshots', () => {
  const envelope = {
    api: 'openai-completions',
    provider: 'magpie',
    model: 'group/submit',
    usage: { input: 123, output: 456 },
    stopReason: 'toolUse',
    timestamp: 1234,
    responseId: 'response',
    responseModel: 'actual',
    rawStopReason: 'tool_calls',
    durationMs: 567,
    thinkingLevel: 'high',
    diagnostics: [{ message: 'runtime only' }],
  };
  const native = {
    ...snapshot,
    messages: [
      { role: 'user', content: '{"usage":{"this":"is actual user text"}}', timestamp: 1 },
      {
        ...envelope,
        role: 'assistant',
        content: [
          { type: 'text', text: 'actual answer', textSignature: 'not prompt text' },
          { type: 'thinking', thinking: 'actual reasoning', thinkingSignature: 'signature' },
          { type: 'toolCall', id: 'call', name: 'read', arguments: { nested: { usage: 12 } } },
        ],
      },
      {
        ...envelope,
        role: 'toolResult',
        toolName: 'read',
        toolCallId: 'call',
        isError: false,
        details: { nestedCalls: 'runtime only' },
        content: [{ type: 'text', text: '{"api":"actual tool JSON"}' }],
      },
    ],
  };
  const request = piCurrentRequest(native);
  const messages = request.messages as Record<string, unknown>[];
  assert.equal(messages[1]?.content, '{"usage":{"this":"is actual user text"}}');
  assert.deepEqual(messages[2]?.content, [{ type: 'text', text: 'actual answer' }]);
  assert.equal(messages[2]?.reasoning_content, 'actual reasoning');
  assert.deepEqual(
    messages[2]?.reasoning_details,
    [{ type: 'reasoning.signature', signature: 'signature' }],
    'Pi signatures retain unknown-state evidence without becoming readable text',
  );
  assert.deepEqual(messages[3], {
    role: 'tool',
    name: 'read',
    tool_call_id: 'call',
    content: [{ type: 'text', text: '{"api":"actual tool JSON"}' }],
  });
  for (const message of messages)
    for (const key of Object.keys(envelope)) assert.equal(Object.hasOwn(message, key), false, key);
  const legacy = {
    ...native,
    contextFormat: 'request' as const,
    messages: messages.map((message) => ({
      ...message,
      ...envelope,
      ...(message.role === 'assistant'
        ? { reasoning_details: [{ type: 'thinking', thinkingSignature: 'signature' }] }
        : {}),
    })),
    tools: request.tools,
  };
  assert.deepEqual(piCurrentRequest(legacy), request, 'old canonical envelopes are removed too');
  assert.equal(
    (native.messages[1] as Record<string, unknown>).usage,
    envelope.usage,
    'the source record remains intact',
  );
});
