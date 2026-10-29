import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

// Only the DOM surface used by app.ts; all selection/render/delete logic is real.
class Element {
  textContent = '';
  className = '';
  open = false;
  tagName = '';
  value = '';
  disabled = false;
  hidden = false;
  dataset: Record<string, string> = {};
  children: Element[] = [];
  classList = { toggle: (_name: string, _enabled: boolean) => {} };
  listeners = new Map<string, (() => unknown)[]>();

  append(...children: Element[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: Element[]) {
    this.children = children;
    this.textContent = '';
    this.value = children[0]?.value ?? '';
  }
  setAttribute(_name: string, _value: string) {}
  querySelectorAll(_selector: string) {
    return this.children;
  }
  addEventListener(name: string, listener: () => unknown) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
  }
  async click() {
    if (this.disabled) return;
    await Promise.all((this.listeners.get('click') ?? []).map((listener) => listener()));
  }
  text(): string {
    return this.textContent + this.children.map((child) => child.text()).join('');
  }
}

function record(id: string) {
  return {
    id,
    sessionId: 'session',
    createdAt: '2026-01-01T00:00:00Z',
    complete: true,
    status: 200,
    branchId: null,
    error: null,
    request: { messages: [{ role: 'user', content: `message-${id}` }] },
    forwardedRequest: {},
    response: { complete: true, messages: [], raw: `response-${id}`, usage: null },
  };
}

const source = stripTypeScriptTypes(
  await readFile(new URL('../web/app.ts', import.meta.url), 'utf8'),
);
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

async function page(target = 'B') {
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    let result = elements.get(id);
    if (!result) {
      result = new Element();
      elements.set(id, result);
    }
    return result;
  };
  const pending = Promise.withResolvers<Response>();
  const deleted: string[] = [];
  let confirmations = 0;
  let loadedA = false;
  runInNewContext(source, {
    location: { search: '?session=session' },
    URLSearchParams,
    document: {
      getElementById: element,
      createElement: (tag: string) => Object.assign(new Element(), { tagName: tag }),
    },
    confirm: () => {
      confirmations++;
      return true;
    },
    setTimeout: () => {},
    fetch: async (path: string, options?: { method?: string }) => {
      if (options?.method === 'DELETE') {
        deleted.push(path);
        return new Response(null, { status: 204 });
      }
      if (path === '/api/requests') return Response.json([record('A'), record('B')]);
      if (path === '/api/status') return Response.json({ warnings: [] });
      if (path === '/api/requests/A' && !loadedA) {
        loadedA = true;
        return Response.json(record('A'));
      }
      if (path === `/api/requests/${target}`) return pending.promise;
      throw new Error(`Unexpected request: ${path}`);
    },
  });
  await settle();
  assert.match(element('content').text(), /message-A/);
  assert.equal(element('delete').disabled, false);
  const button = element('requests').children.find((item) => item.dataset.id === target);
  assert(button);
  await button.click();
  return { element, pending, deleted, confirmations: () => confirmations };
}

for (const outcome of ['pending', 'failed'] as const) {
  test(`mode switches cannot delete an unseen record while its detail is ${outcome}`, async () => {
    const { element, pending, deleted, confirmations } = await page();
    if (outcome === 'failed') {
      pending.resolve(new Response(null, { status: 500 }));
      await settle();
      assert.equal(element('warning').hidden, false);
    }
    for (const mode of ['raw', 'conversation']) {
      await element(mode).click();
      await element('delete').click();
      assert.deepEqual(deleted, [], 'must not delete B while B has never been displayed');
      assert.equal(confirmations(), 0);
      assert.equal(element('delete').disabled, true);
    }
    pending.resolve(Response.json(record('B')));
    await settle();
  });
}

test('mode switches preserve loading protection when reselecting the displayed record', async () => {
  const { element, pending, deleted } = await page('A');
  await element('raw').click();
  await element('delete').click();
  assert.deepEqual(deleted, []);
  assert.equal(element('delete').disabled, true);
  pending.resolve(Response.json(record('A')));
  await settle();
  assert.equal(element('delete').disabled, false);
});

test('delete handler rejects a selection whose detail has not loaded', async () => {
  const { element, pending, deleted, confirmations } = await page();
  for (const listener of element('delete').listeners.get('click') ?? []) await listener();
  assert.deepEqual(deleted, []);
  assert.equal(confirmations(), 0);
  pending.resolve(Response.json(record('B')));
  await settle();
});

test('successful selection allows deleting the displayed record', async () => {
  const { element, pending, deleted, confirmations } = await page();
  pending.resolve(Response.json(record('B')));
  await settle();
  assert.match(element('content').text(), /message-B/);
  assert.doesNotMatch(element('content').text(), /message-A/);
  assert.equal(element('delete').disabled, false);
  await element('delete').click();
  assert.deepEqual(deleted, ['/api/requests/B']);
  assert.equal(confirmations(), 1);
});

test('usage shows reported tokens and cache rate in both views, with unknown for missing fields', async () => {
  const cases = [
    {
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 75 },
      },
      expected: ['输入 token：100', '输出 token：20', '缓存命中率：75.0%'],
    },
    {
      usage: {
        prompt_tokens: 100,
        completion_tokens: 0,
        prompt_tokens_details: { cached_tokens: 0 },
      },
      expected: ['输出 token：0', '缓存命中率：0.0%'],
    },
    { usage: null, expected: ['输入 token：未知', '输出 token：未知', '缓存命中率：未知'] },
    { usage: { prompt_tokens: 100, completion_tokens: 2 }, expected: ['缓存命中率：未知'] },
    {
      usage: { prompt_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } },
      expected: ['输入 token：0', '缓存命中率：未知'],
    },
    {
      usage: {
        prompt_tokens: -1,
        completion_tokens: '20',
        prompt_tokens_details: { cached_tokens: 200 },
      },
      expected: ['输入 token：未知', '输出 token：未知', '缓存命中率：未知'],
    },
    {
      usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 200 } },
      expected: ['缓存命中率：未知'],
    },
  ];
  for (const { usage, expected } of cases) {
    const { element, pending } = await page();
    const value = record('B');
    pending.resolve(Response.json({ ...value, response: { ...value.response, usage } }));
    await settle();
    for (const mode of ['conversation', 'raw']) {
      await element(mode).click();
      for (const text of expected) assert.ok(element('content').text().includes(text), text);
    }
  }
});

test('blocks render Markdown and independently toggle exact raw text on double click', async () => {
  const { element, pending } = await page();
  const source =
    '# Title\n**bold** and `code`\n```ts\nconst x = 1;\n```\n<script>unsafe()</script>';
  pending.resolve(
    Response.json({
      ...record('B'),
      request: {
        messages: [
          { role: 'user', content: source },
          { role: 'assistant', content: 'other' },
        ],
      },
    }),
  );
  await settle();
  const bodies = descendants(element('content')).filter((item) => item.className === 'block-body');
  const boxes = descendants(element('content')).filter((item) =>
    item.className.startsWith('content-block'),
  );
  const flags = descendants(element('content')).filter((item) => item.className === 'view-flag');
  const body = bodies[0];
  assert(body);
  assert.equal(body.dataset.view, 'rendered');
  assert.equal(boxes[0]?.dataset.view, 'rendered');
  assert.equal(flags[0]?.textContent, '');
  assert.ok(descendants(body).some((item) => item.tagName === 'h4'));
  assert.ok(descendants(body).some((item) => item.tagName === 'strong'));
  assert.ok(descendants(body).some((item) => item.tagName === 'code'));
  assert.equal(
    descendants(body).some((item) => item.tagName === 'script'),
    false,
  );
  for (const toggle of body.listeners.get('dblclick') ?? []) toggle();
  assert.equal(body.dataset.view, 'raw');
  assert.equal(boxes[0]?.dataset.view, 'raw');
  assert.equal(flags[0]?.textContent, '当前为上下文的原文');
  assert.equal(body.text(), source);
  assert.equal(bodies[1]?.dataset.view, 'rendered');
  assert.equal(boxes[1]?.dataset.view, 'rendered');
  for (const toggle of body.listeners.get('dblclick') ?? []) toggle();
  assert.equal(body.dataset.view, 'rendered');
  assert.equal(boxes[0]?.dataset.view, 'rendered');
  assert.doesNotMatch(element('content').text(), /当前为上下文的原文/);
  assert.doesNotMatch(element('content').text(), /消息原文/);
});

function descendants(element: Element): Element[] {
  return [element, ...element.children.flatMap(descendants)];
}

test('raw view keeps structured content exactly as received, including part envelopes', async () => {
  const { element, pending } = await page();
  const parts = [
    { type: 'text', text: '你好（括号）' },
    { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
  ];
  pending.resolve(
    Response.json({
      ...record('B'),
      request: { messages: [{ role: 'user', content: parts }] },
    }),
  );
  await settle();
  const bodies = descendants(element('content')).filter((item) => item.className === 'block-body');
  assert.equal(bodies.length, 2);
  for (const [index, body] of bodies.entries()) {
    for (const toggle of body?.listeners.get('dblclick') ?? []) toggle();
    assert.equal(body?.dataset.view, 'raw');
    assert.equal(body?.text(), JSON.stringify(parts[index], null, 2));
  }
  for (const body of bodies) {
    for (const toggle of body?.listeners.get('dblclick') ?? []) toggle();
  }
  const text = element('content').text();
  assert.match(text, /你好（括号）/);
  assert.doesNotMatch(text, /"type": "text"/);
});

test('context renders ordered typed blocks and separates tool metadata and this response', async () => {
  const { element, pending } = await page();
  const messages = [
    { role: 'system', content: 'system-first' },
    { role: 'developer', content: 'developer-second' },
    {
      role: 'assistant',
      reasoning_content: 'think-third',
      content: [
        { type: 'text', text: 'text-fourth' },
        { type: 'image_url', image_url: { url: 'https://example.invalid/private.png' } },
        { type: 'future_type', payload: 'unknown-fifth' },
      ],
      tool_calls: [
        { id: 'call-1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } },
      ],
    },
    { role: 'user', content: 'between-call-and-result' },
    { role: 'tool', tool_call_id: 'call-1', content: 'result-last' },
  ];
  const fixture = {
    ...record('B'),
    request: {
      messages,
      tools: [{ type: 'function', function: { name: 'read', parameters: {} } }],
    },
    response: {
      ...record('B').response,
      messages: [{ role: 'assistant', content: 'response-only' }],
    },
  };
  pending.resolve(Response.json(fixture));
  await settle();
  const all = descendants(element('content'));
  const articles = all.filter((item) => item.className.split(' ').includes('message'));
  assert.equal(articles.length, 6);
  assert.match(articles[0]?.text() ?? '', /系统指令.*system-first/s);
  assert.match(articles[1]?.text() ?? '', /开发者指令.*developer-second/s);
  assert.match(
    articles[2]?.text() ?? '',
    /思考.*think-third.*文本.*text-fourth.*图片.*未知内容.*unknown-fifth.*工具调用.*read.*call-1/s,
  );
  assert.match(articles[3]?.text() ?? '', /between-call-and-result/);
  assert.match(articles[4]?.text() ?? '', /工具结果.*read.*call-1.*result-last/s);
  assert.equal(
    articles[4]?.children.some((item) => item.className.includes('block-unknown')),
    false,
    'tool_call_id and name belong in the heading, not as unknown content',
  );
  assert.match(
    element('content').text(),
    /请求元数据.*本次可用工具.*请求上下文.*本次响应.*response-only/s,
  );
  assert.equal(
    all.some((item) => item.tagName === 'img'),
    false,
    'image URLs must not be fetched automatically',
  );
  await element('raw').click();
  assert(
    element('content')
      .text()
      .includes(JSON.stringify(fixture.request, null, 2)),
  );
});

test('system sections distinguish Skills, MCP and plugin messages without losing order or text', async () => {
  const { element, pending } = await page();
  const prompt =
    'core rules\n<skills>skill list</skills>\n<mcp_servers>server tools</mcp_servers>\n<plugin_reference name="demo">plugin rules</plugin_reference>\nMCP and plugins mentioned in ordinary prose';
  pending.resolve(
    Response.json({ ...record('B'), request: { messages: [{ role: 'system', content: prompt }] } }),
  );
  await settle();
  const article = descendants(element('content')).find((item) => item.className === 'message');
  assert(article);
  const blocks = article.children.filter((item) => item.className.includes('content-block'));
  assert.deepEqual(
    blocks.map((item) => item.className),
    [
      'content-block block-system',
      'content-block block-skills',
      'content-block block-system',
      'content-block block-mcp',
      'content-block block-system',
      'content-block block-plugin',
      'content-block block-system',
    ],
  );
  for (const item of blocks)
    for (const toggle of item.children[1]?.listeners.get('dblclick') ?? []) toggle();
  assert.equal(blocks.map((item) => item.children[1]?.text()).join(''), prompt);
  assert.ok(blocks[0]?.text().includes('系统提示词'));
  assert.ok(blocks[3]?.text().includes('MCP'));
  assert.ok(blocks[5]?.text().includes('插件消息'));
});

test('pi markers split instructions in place without classifying ordinary chat or losing text', async () => {
  const { element, pending } = await page();
  const prompt =
    'prefix\n<skills>\n<available_skills>skill-list</available_skills>\n</skills>\nmiddle\n<project_context>\n<project_instructions path="/a/AGENTS.md">rules</project_instructions>\n</project_context>\nsuffix';
  const long = `<script>alert(1)</script>${'long-text '.repeat(100)}`;
  pending.resolve(
    Response.json({
      ...record('B'),
      request: {
        messages: [
          { role: 'system', content: prompt },
          { role: 'user', content: prompt },
          { role: 'developer', content: 'skills memory AGENTS.md are ordinary words' },
          { role: 'assistant', content: long },
        ],
      },
    }),
  );
  await settle();
  const articles = descendants(element('content')).filter((item) => item.className === 'message');
  const blocks = (item: Element | undefined) => {
    assert(item);
    return item.children.filter((child) => child.className.includes('content-block'));
  };
  assert.deepEqual(
    blocks(articles[0]).map((item) => item.className),
    [
      'content-block block-system',
      'content-block block-skills',
      'content-block block-system',
      'content-block block-memory',
      'content-block block-system',
    ],
  );
  for (const item of blocks(articles[0]))
    for (const toggle of item.children[1]?.listeners.get('dblclick') ?? []) toggle();
  assert.equal(
    blocks(articles[0])
      .map((item) => item.children[1]?.text())
      .join(''),
    prompt,
  );
  assert.equal(blocks(articles[1]).length, 1);
  assert.equal(blocks(articles[1])[0]?.className, 'content-block block-text');
  assert.equal(blocks(articles[2])[0]?.className, 'content-block block-system');
  const folded = blocks(articles[3])[0];
  assert(folded);
  assert.equal(folded.open, false);
  assert.match(folded.children[0]?.text() ?? '', /字符.*long-text/s);
  assert.equal(folded.children[1]?.text(), long);
  assert.equal(
    descendants(element('content')).some((item) => item.tagName === 'script'),
    false,
  );
});
