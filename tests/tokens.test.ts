import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  backendOf,
  countTokens,
  imageTokenEstimate,
  requestTokens,
  responseModel,
  sectionSpans,
} from '../src/tokens.ts';

// The numbers below come from the pinned tokenizer (gpt-tokenizer 4.1.0, o200k_base). They exist to
// catch an encoding swap, not to claim the upstream counts the same way: only usage.prompt_tokens is
// measured, everything per block is an estimate.
test('GPT-5.4 image estimate uses dimensions and detail, not base64 length', () => {
  assert.equal(imageTokenEstimate(1024, 1024, 'low'), 85);
  assert.equal(imageTokenEstimate(2048, 2048, 'low'), 85);
  assert.equal(imageTokenEstimate(1024, 1024, 'high'), 1229);
  assert.equal(imageTokenEstimate(2048, 2048, 'high'), 3000);
  assert.equal(imageTokenEstimate(2048, 2048, 'original'), 4916);
  assert.ok(
    (imageTokenEstimate(2048, 2048, 'low') ?? 0) < (imageTokenEstimate(2048, 2048, 'high') ?? 0),
  );
  assert.equal(imageTokenEstimate(0, 1024, 'high'), undefined);
});

test('image bytes are counted separately from text and URLs stay unknown', () => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
  const result = requestTokens(
    {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'hello' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } },
            { type: 'image_url', image_url: { url: 'https://example.test/image.png' } },
          ],
        },
      ],
    },
    null,
  );
  assert.equal(result.units['messages[0].content[0]'], 1);
  assert.equal(result.imageUnits['messages[0].content[1]'], 2);
  assert.deepEqual(result.unknownImages, ['messages[0].content[2]']);
  assert.equal(result.estimated, 3);

  // MIME-wrapped base64 containing CRLF line breaks still decodes cleanly.
  const wrappedPng = `${png.slice(0, 32)}\r\n${png.slice(32, 64)}\r\n${png.slice(64)}`;
  const wrapped = requestTokens(
    {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `data:image/png;base64,${wrappedPng}` } },
          ],
        },
      ],
    },
    null,
  );
  assert.equal(wrapped.imageUnits['messages[0].content[0]'], 2);
  assert.deepEqual(wrapped.unknownImages, []);
});

test('backfilled thinking is estimated separately, per message index', () => {
  const request = { messages: [{ role: 'user', content: 'hello world' }] };
  const plain = requestTokens(request, null);
  // 请求里没有这段思考：不传就不产生任何额外字段，老服务的行为不变。
  assert.equal(plain.backfilled, undefined);
  assert.equal(plain.estimated, 2);
  const withThinking = requestTokens(
    request,
    null,
    new Map([
      [1, '先对比分支再看差异'],
      [2, ''],
    ]),
  );
  assert.deepEqual(withThinking.backfilled, { 1: countTokens('先对比分支再看差异') });
  // 补显示的思考不计入 estimated：它不是请求的一部分，合计行不能把它算进去。
  assert.equal(withThinking.estimated, 2);
});

test('encrypted reasoning is retained as unknown rather than tokenized as ciphertext', () => {
  const payload = {
    messages: [
      {
        role: 'assistant',
        content: 'hello',
        reasoning_details: [
          { type: 'reasoning.encrypted', data: 'opaque-ciphertext-'.repeat(2000), id: 'rs-1' },
          { type: 'reasoning.text', text: 'visible thought', signature: 'metadata'.repeat(500) },
          { type: 'reasoning.summary', summary: 'A summary' },
        ],
      },
    ],
  };
  const before = JSON.stringify(payload);
  const result = requestTokens(payload, null);
  assert.deepEqual(result.unknownReasoning, ['messages[0].reasoning_details[0]']);
  assert.equal(result.units['messages[0].reasoning_details[0]'], undefined);
  assert.equal(result.units['messages[0].reasoning_details[1]'], countTokens('visible thought'));
  assert.equal(result.units['messages[0].reasoning_details[2]'], countTokens('A summary'));
  assert.equal(
    result.estimated,
    countTokens('hello') + countTokens('visible thought') + countTokens('A summary'),
  );
  assert.equal(JSON.stringify(payload), before);
});

test('native thinking signature fields are retained as unknown reasoning', () => {
  const result = requestTokens(
    {
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'readable thought', signature: 'opaque'.repeat(800) },
          ],
        },
      ],
    },
    null,
  );
  assert.equal(result.units['messages[0].content[0]'], countTokens('readable thought'));
  assert.deepEqual(result.unknownReasoning, ['messages[0].content[0]']);
});

test('thinking blocks count readable text without signatures and retain redacted uncertainty', () => {
  const result = requestTokens(
    {
      messages: [
        {
          role: 'assistant',
          content: [
            {
              type: 'thinking',
              thinking: 'readable thought',
              thinkingSignature: 'metadata'.repeat(500),
            },
            {
              type: 'reasoning',
              summary: [{ type: 'summary_text', text: 'A summary' }],
              encrypted_content: 'opaque',
            },
            { type: 'redacted_thinking', data: 'opaque'.repeat(1000) },
          ],
        },
      ],
    },
    null,
  );
  assert.equal(result.units['messages[0].content[0]'], countTokens('readable thought'));
  assert.equal(result.units['messages[0].content[1]'], countTokens('A summary'));
  assert.equal(result.units['messages[0].content[2]'], undefined);
  assert.deepEqual(result.unknownReasoning, [
    'messages[0].content[0]',
    'messages[0].content[1]',
    'messages[0].content[2]',
  ]);
  assert.equal(result.estimated, countTokens('readable thought') + countTokens('A summary'));
});

test('native protocol requests normalize before token estimation', () => {
  const system = 'Be precise';
  const user = 'hello';
  const expected = countTokens(system) + countTokens(user);
  const estimates = [
    requestTokens({ model: 'claude', system, messages: [{ role: 'user', content: user }] }, null),
    requestTokens(
      {
        model: 'gpt',
        instructions: system,
        input: [{ role: 'user', content: [{ type: 'input_text', text: user }] }],
      },
      null,
    ),
    requestTokens(
      {
        model: 'gemini',
        system_instruction: system,
        input: [{ type: 'user_input', content: [{ type: 'text', text: user }] }],
      },
      null,
    ),
  ];
  for (const estimate of estimates) {
    assert.equal(estimate.units['messages[0].content.sections[0]'], countTokens(system));
    assert.equal(estimate.units['messages[1].content'], countTokens(user));
    assert.equal(estimate.estimated, expected);
  }
});

test('reasoning_text aliases count as reasoning units', () => {
  const estimate = requestTokens(
    { messages: [{ role: 'assistant', content: 'answer', reasoning_text: 'hidden thought' }] },
    null,
  );
  assert.equal(estimate.units['messages[0].reasoning_text'], countTokens('hidden thought'));
});

test('the local tokenizer counts latin and CJK text', () => {
  assert.equal(countTokens(''), 0);
  assert.equal(countTokens('hello world'), 2);
  assert.equal(countTokens('你好，世界'), 3);
  assert.ok(countTokens('你好，世界') > countTokens('hello world'));
});

test('instruction sections split on the same delimiters the page uses', () => {
  const value = 'head<skills>a b</skills>tail';
  assert.deepEqual(sectionSpans(value), ['head', '<skills>a b</skills>', 'tail']);
  // A marker at the very start leaves no empty leading span, and empty text stays one span so the
  // page can still render (and edit) something.
  assert.deepEqual(sectionSpans('<mcp>m</mcp>tail'), ['<mcp>m</mcp>', 'tail']);
  assert.deepEqual(sectionSpans('<project_context>p</project_context>\n\n<skills>s</skills>\n'), [
    '<project_context>p</project_context>',
    '<skills>s</skills>',
  ]);
  assert.deepEqual(sectionSpans(''), ['']);
  assert.deepEqual(sectionSpans('  \n'), ['  \n']);
});

test('blocks are keyed by the JSON path the page renders', () => {
  const request = {
    model: 'group/sol',
    messages: [
      { role: 'system', content: 'head<skills>skills text</skills>tail' },
      { role: 'user', content: '[image]' },
      { role: 'user', content: [{ type: 'text', text: 'look at this' }, { type: 'image_url' }] },
      { role: 'assistant', content: '', reasoning_content: 'thinking', tool_calls: [{ id: 'c1' }] },
    ],
    tools: [{ type: 'function', function: { name: 'read' } }, { type: 'function' }],
  };
  const estimate = requestTokens(request, 'gpt-6.1-terra');
  assert.equal(estimate.backend, 'gpt-6.1-terra');
  // 实测标定：terra 的可见内容口径与 o200k 一致，但工具定义会多算 15%，另有 4094 token 的固定前缀。
  assert.deepEqual(estimate.scale, { hidden: 4094, messages: 1, tools: 0.85 });
  assert.deepEqual(estimate.unknownImages, ['messages[2].content[1]']);
  const keys = Object.keys(estimate.units).sort();
  assert.deepEqual(keys, [
    'messages[0].content.sections[0]',
    'messages[0].content.sections[1]',
    'messages[0].content.sections[2]',
    'messages[1].content',
    'messages[2].content[0]',
    'messages[3].reasoning_content',
    'messages[3].tool_calls[0]',
    'tools',
    'tools[0]',
    'tools[1]',
  ]);
  // `tools` is the rollup for the definitions block and `tools[i]` the per-tool rows, so only the
  // message units are expected to add up without overlap.
  const messages = Object.entries(estimate.units)
    .filter(([path]) => path.startsWith('messages['))
    .reduce((total, [, value]) => total + value, 0);
  assert.ok(estimate.estimated > messages);
  assert.ok(messages > 0);
});

test('structured instruction parts and saved history sections use their rendered block paths', () => {
  const text = 'head<skills>skills text</skills>tail';
  const estimate = requestTokens(
    {
      messages: [
        { role: 'system', content: [{ type: 'text', text, cache_control: { type: 'ephemeral' } }] },
        { role: 'system', content: ['first', '<skills>saved skills</skills>'] },
      ],
    },
    null,
  );
  assert.equal(estimate.units['messages[0].content[0]'], countTokens(text));
  assert.equal(estimate.units['messages[0].content[0].sections[0]'], undefined);
  assert.equal(estimate.units['messages[1].content[0].sections[0]'], countTokens('first'));
  assert.equal(
    estimate.units['messages[1].content[1].sections[0]'],
    countTokens('<skills>saved skills</skills>'),
  );
});

test('skill estimates do not add child counts to the section total', () => {
  const entry = '<skill><name>read</name><description>read files</description></skill>';
  const text = `<skills>\n${entry}\n${entry}\n</skills>`;
  const estimate = requestTokens({ messages: [{ role: 'system', content: text }] }, null);
  assert.equal(estimate.units['messages[0].content.sections[0].skills[0]'], countTokens(entry));
  assert.equal(estimate.units['messages[0].content.sections[0].skills[1]'], countTokens(entry));
  assert.equal(estimate.estimated, countTokens(text));
});

test('an unknown backend falls back to uncalibrated counts', () => {
  const estimate = requestTokens({ messages: [{ role: 'user', content: 'hello' }] }, 'mystery');
  // hidden 为 null 表示还没实测过，页面据此提示「按 1:1 估算」而不是「没有固定前缀」。
  assert.deepEqual(estimate.scale, { hidden: null, messages: 1, tools: 1 });
  assert.deepEqual(estimate.units, { 'messages[0].content': 1 });
  assert.equal(estimate.estimated, 1);
  assert.equal(requestTokens({}, null).scale.hidden, null);
  assert.deepEqual(requestTokens({}, null).units, {});
});

test('the backend is read from the response, not from the routed model name', () => {
  const streamed = [
    `data: ${JSON.stringify({ model: 'deepseek-flash', choices: [{ index: 0, delta: {} }] })}`,
    `data: ${JSON.stringify({ model: 'gpt-6.1-terra', choices: [{ index: 0, delta: {} }] })}`,
    `data: ${JSON.stringify({ model: 'gpt-6.1-terra', choices: [{ index: 0, delta: {} }] })}`,
    'data: [DONE]',
    '',
  ].join('\n\n');
  assert.equal(responseModel(streamed, true), 'gpt-6.1-terra');
  assert.equal(
    responseModel(JSON.stringify({ model: 'z-ai/glm-5.3-flash' }), false),
    'z-ai/glm-5.3-flash',
  );
  assert.equal(responseModel('not json', false), null);
  assert.equal(responseModel('data: {broken\n\n', true), null);
  // A stored model wins; old records are re-read from the raw response.
  assert.equal(backendOf({ response: { model: 'deepseek-flash', raw: '' } }), 'deepseek-flash');
  assert.equal(
    backendOf({ request: { stream: true }, response: { model: null, raw: streamed } }),
    'gpt-6.1-terra',
  );
});

test('backend calibration profiles match provider-prefixed backends like codex/gpt-6.1-terra', () => {
  const request = {
    messages: [{ role: 'user', content: 'hello' }],
    tools: [{ type: 'function', function: { name: 'read' } }],
  };
  const codexTerra = requestTokens(request, 'codex/gpt-6.1-terra');
  assert.equal(codexTerra.backend, 'codex/gpt-6.1-terra');
  assert.deepEqual(codexTerra.scale, { hidden: 4094, messages: 1, tools: 0.85 });

  const openaiTerra = requestTokens(request, 'openai-codex/gpt-6.1-terra');
  assert.deepEqual(openaiTerra.scale, { hidden: 4094, messages: 1, tools: 0.85 });

  const deepseekPrefixed = requestTokens(request, 'deepseek/deepseek-flash');
  assert.deepEqual(deepseekPrefixed.scale, { hidden: 30, messages: 1.038, tools: 1.18 });

  // Third-party relay prefixes must not blindly reuse another upstream's calibration.
  const thirdParty = requestTokens(request, 'opendesign/gpt-6.1-terra');
  assert.deepEqual(thirdParty.scale, { hidden: null, messages: 1, tools: 1 });
});

test('responseModel decodes CRLF/CR SSE streams and nested Responses/Anthropic models', () => {
  const responsesSse =
    'event: response.created\r\ndata: {"type":"response.created","response":{"model":"gpt-5.4"}}\r\n\r\n';
  const anthropicSse =
    'event: message_start\rdata: {"type":"message_start","message":{"model":"claude-sonnet-4-6"}}\r\r';
  assert.equal(responseModel(responsesSse, true), 'gpt-5.4');
  assert.equal(responseModel(anthropicSse, true), 'claude-sonnet-4-6');
  assert.equal(
    responseModel(JSON.stringify({ response: { model: 'gpt-5.4-mini' } }), false),
    'gpt-5.4-mini',
  );
  assert.equal(
    responseModel(JSON.stringify({ message: { model: 'claude-opus-4-6' } }), false),
    'claude-opus-4-6',
  );
  const googleSse = `data: ${JSON.stringify({ event_type: 'interaction.start', interaction: { id: 'inter-1', model: 'gemini-4-hydrogen' } })}\n\n`;
  assert.equal(responseModel(googleSse, true), 'gemini-4-hydrogen');
  assert.equal(
    responseModel(JSON.stringify({ interaction: { model: 'gemini-4-pro' } }), false),
    'gemini-4-pro',
  );
});
