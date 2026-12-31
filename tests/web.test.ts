import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { loadWebAppSource } from './load-web-app.ts';

// Only the DOM surface used by app.ts; all selection/render/delete logic is real.
class Element {
  textContent = '';
  className = '';
  open = false;
  tagName = '';
  value = '';
  title = '';
  disabled = false;
  hidden = false;
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attributes: Record<string, string> = {};
  clientWidth = 0;
  children: Element[] = [];
  classList = { toggle: (_name: string, _enabled: boolean) => {} };
  listeners = new Map<string, (() => unknown)[]>();

  // 真实 DOM 的 append 也接受字符串，这里同样包成文本节点。
  append(...children: (Element | string)[]) {
    for (const child of children) {
      if (typeof child !== 'string') {
        this.children.push(child);
        continue;
      }
      const text = new Element();
      text.textContent = child;
      this.children.push(text);
    }
  }
  replaceChildren(...children: Element[]) {
    this.children = children;
    this.textContent = '';
    this.value = children[0]?.value ?? '';
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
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
    response: { complete: true, messages: [], raw: `response-${id}`, usage: null },
    usage: {
      prompt_tokens: 100,
      completion_tokens: 10,
      prompt_tokens_details: { cached_tokens: 50 },
    },
  };
}

// The request list is gone: navigation lives in the cache chart, so tests click its dots.
function findById(element: Element, id: string): Element | undefined {
  if (element.dataset.id === id) return element;
  for (const child of element.children) {
    const found = findById(child, id);
    if (found) return found;
  }
  return undefined;
}

function findClass(element: Element, className: string): Element | undefined {
  if (element.className.split(' ').includes(className)) return element;
  for (const child of element.children) {
    const found = findClass(child, className);
    if (found) return found;
  }
  return undefined;
}

const source = await loadWebAppSource();
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

async function page(
  target = 'B',
  status?: Promise<Response>,
  readFirstUser?: () => string | null,
  comparison?: () => Promise<Response> | Response,
  extraFetch?: (path: string) => Promise<Response> | Response | undefined,
  storage?: Map<string, string>,
) {
  let refresh: (() => void) | undefined;
  let listLoaded = false;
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
  let detailPayload: Promise<{ status: number; text: string; json?: unknown }> | undefined;
  const deleted: string[] = [];
  let confirmations = 0;
  let loadedA = false;
  runInNewContext(source, {
    AbortSignal,
    location: { search: '?session=session' },
    URLSearchParams,
    ...(storage
      ? {
          localStorage: {
            getItem: (key: string) => storage.get(key) ?? null,
            setItem: (key: string, value: string) => {
              storage.set(key, String(value));
            },
            removeItem: (key: string) => {
              storage.delete(key);
            },
          },
        }
      : {}),
    document: {
      getElementById: element,
      createElement: (tag: string) => Object.assign(new Element(), { tagName: tag }),
      createElementNS: (_ns: string, tag: string) => Object.assign(new Element(), { tagName: tag }),
    },
    confirm: () => {
      confirmations++;
      return true;
    },
    setTimeout: (callback: () => void) => {
      refresh = callback;
      return 1;
    },
    fetch: async (path: string, options?: { method?: string }) => {
      if (options?.method === 'DELETE') {
        deleted.push(path);
        return new Response(null, { status: 204 });
      }
      if (path.startsWith('/api/requests?session=')) {
        const records = [record('A'), record('B')];
        if (!readFirstUser) return Response.json(records);
        const unchanged = listLoaded;
        listLoaded = true;
        return Response.json({
          records,
          unchanged,
          revision: 'revision',
          firstUser: readFirstUser(),
        });
      }
      if (path === '/api/status') return status ?? Response.json({ warnings: [] });
      if (path === '/api/requests/A' && !loadedA) {
        loadedA = true;
        return Response.json(record('A'));
      }
      if (path === `/api/requests/${target}?compare=previous` && comparison) return comparison();
      if (path === `/api/requests/${target}`) {
        detailPayload ??= pending.promise.then(async (response) => {
          const text = await response.text();
          let json: unknown;
          try {
            json = JSON.parse(text);
          } catch {
            json = undefined;
          }
          return { status: response.status, text, ...(json === undefined ? {} : { json }) };
        });
        const payload = await detailPayload;
        return payload.json === undefined
          ? new Response(payload.text, { status: payload.status })
          : Response.json(payload.json, { status: payload.status });
      }
      const extra = extraFetch?.(path);
      if (extra) return extra;
      throw new Error(`Unexpected request: ${path}`);
    },
  });
  await settle();
  assert.match(element('content').text(), /message-A/);
  assert.equal(element('delete').disabled, false);
  const dot = findById(element('cache-chart'), target);
  assert(dot);
  await dot.click();
  return {
    element,
    pending,
    deleted,
    confirmations: () => confirmations,
    refresh: () => refresh?.(),
  };
}

test('polling only updates the title when its normalized first user text changes', async () => {
  let firstUser: string | null = '  First\n   message  ';
  const { element, refresh } = await page('B', undefined, () => firstUser);
  const heading = element('session-title');
  assert.equal(heading.textContent, 'First message');
  const previousCode = heading.children[0];
  refresh();
  await settle();
  assert.equal(heading.children[0], previousCode);

  firstUser = ' \n ';
  refresh();
  await settle();
  assert.equal(heading.textContent, 'session');
  const emptyChildren = heading.children;
  firstUser = null;
  refresh();
  await settle();
  assert.equal(heading.children, emptyChildren);
});

test('Anthropic blocks reuse the context view and raw view links to native evidence', async () => {
  const { element, pending } = await page();
  const value = record('B');
  const request = {
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'System guidance' }] },
      { role: 'user', content: 'Read file' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call-1', name: 'read', input: { path: 'a' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'File contents' }],
      },
    ],
  };
  pending.resolve(
    Response.json({
      ...value,
      requestProtocol: 'anthropic',
      request,
      forwardedRequest: request,
      response: {
        ...value.response,
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Check the file', signature: 'signed' },
              { type: 'text', text: 'Read complete' },
            ],
          },
        ],
      },
    }),
  );
  await settle();
  revealGroups(element('content'));
  for (const kind of ['system', 'call', 'result', 'thinking'])
    assert(findClass(element('content'), `block-${kind}`), kind);
  assert.match(element('content').text(), /Read complete/);
  await element('raw').click();
  const native = element('content').children.find((child) => child.tagName === 'a');
  assert.equal(native?.textContent, '查看收到和转发的 Anthropic Messages 原生 JSON');
  assert.equal(native?.attributes.href, '/api/requests/B?native=1');
  assert.match(element('content').text(), /收到的请求（显示转换）/);
});

test('opening the context comparison highlights edits, deletions and appends in the forwarded request', async () => {
  let comparisons = 0;
  const { element, pending } = await page('B', undefined, undefined, () => {
    comparisons++;
    return Response.json({
      status: 'compared',
      previousId: 'A',
      previousCreatedAt: '2026-01-01T00:00:00Z',
      changes: [
        { path: 'messages[0].content', kind: 'edit', before: 'old text', after: 'edited text' },
        { path: 'messages[1]', kind: 'edit', before: 'deleted text' },
        { path: 'messages[3]', kind: 'append', after: 'appended text' },
      ],
    });
  });
  const value = record('B');
  pending.resolve(
    Response.json({
      ...value,
      forwardedSame: true,
      response: { ...value.response, messages: [{ role: 'assistant', content: 'current reply' }] },
    }),
  );
  await settle();
  // 进入上下文视图后自动加载对比，展开折叠块直接复用缓存不重复请求。
  assert.equal(comparisons, 1);
  const content = element('content');
  const comparison = findClass(content, 'request-comparison');
  assert(comparison);
  comparison.open = true;
  for (const toggle of comparison.listeners.get('toggle') ?? []) await toggle();
  assert.equal(comparisons, 1);
  const descendants = (item: Element): Element[] => [item, ...item.children.flatMap(descendants)];
  const highlights = descendants(comparison)
    .filter((item) => item.tagName === 'pre')
    .flatMap((item) => item.children);
  assert.deepEqual(
    highlights.filter((item) => item.className === 'request-diff-edit').map((item) => item.text()),
    ['old text', 'edited text', 'deleted text'],
  );
  assert.equal(
    highlights.find((item) => item.className === 'request-diff-append')?.text(),
    'appended text',
  );
  assert.doesNotMatch(comparison.text(), /current reply/);
});

test('context view highlights new sent/received messages in green, earlier edits in red, and jumps via swatches', async () => {
  const { element, pending } = await page('B', undefined, undefined, () =>
    Response.json({
      status: 'compared',
      previousId: 'A',
      previousCreatedAt: '2026-01-01T00:00:00Z',
      changes: [
        {
          path: 'messages[0].content',
          kind: 'edit',
          before: 'fast',
          after: 'slow',
          range: { start: 3, end: 7 },
        },
        {
          path: 'messages[2]',
          kind: 'append',
          after: '{"role":"user","content":"latest question"}',
        },
      ],
      contextChanges: [
        {
          path: 'messages[0].content',
          kind: 'edit',
          before: 'fast',
          after: 'slow',
          range: { start: 3, end: 7 },
        },
        {
          path: 'messages[2]',
          kind: 'append',
          after: '{"role":"user","content":"latest question"}',
        },
      ],
    }),
  );
  const value = record('B');
  pending.resolve(
    Response.json({
      ...value,
      forwardedSame: true,
      request: {
        messages: [
          { role: 'user', content: 'be slow please' },
          { role: 'assistant', content: 'earlier reply' },
          { role: 'user', content: 'latest question' },
        ],
      },
      response: {
        ...value.response,
        messages: [{ role: 'assistant', content: 'latest reply' }],
      },
    }),
  );
  await settle();
  const content = element('content');
  const descendants = (item: Element): Element[] => [item, ...item.children.flatMap(descendants)];
  const jumpBar = findClass(content, 'diff-jump-bar');
  assert(jumpBar);
  const newBtn = findClass(jumpBar, 'diff-jump-new');
  const editBtn = findClass(jumpBar, 'diff-jump-edit');
  assert(newBtn && editBtn);
  assert.match(newBtn.text(), /最新收发 \(2\)/);
  assert.match(editBtn.text(), /前文差异 \(1\)/);

  // 第 1 轮默认折叠但带有前文差异红标；点击红色色块应自动展开并精准标红文本片段。
  const rounds = descendants(content).filter((item) => item.className.includes('block-round'));
  assert.equal(rounds.length, 2);
  assert.equal(rounds[0]?.open, false);
  assert(rounds[0]?.className.includes('diff-has-edit'));
  assert(rounds[1]?.className.includes('diff-has-new'));

  await editBtn.click();
  assert.equal(rounds[0]?.open, true);
  assert.match(editBtn.text(), /前文差异 1\/1/);
  const delNode = findClass(rounds[0]!, 'context-diff-del');
  const editMark = findClass(rounds[0]!, 'context-diff-edit');
  assert.equal(delNode?.text(), 'fast');
  assert.equal(editMark?.text(), 'slow');
  assert(
    delNode?.className.includes('diff-jump-focus') ||
      editMark?.className.includes('diff-jump-focus'),
  );

  // 点击绿色色块依次在「最新发送」和「最新回复」之间循环跳转。
  const greenMessages = descendants(rounds[1]!).filter((item) =>
    item.className.includes('message-diff-new'),
  );
  assert.equal(greenMessages.length, 2);
  await newBtn.click();
  assert.match(newBtn.text(), /最新收发 1\/2/);
  assert(greenMessages[0]?.className.includes('diff-jump-focus'));
  await newBtn.click();
  assert.match(newBtn.text(), /最新收发 2\/2/);
  assert(greenMessages[1]?.className.includes('diff-jump-focus'));

  // 同一请求重绘后保留两个跳转游标，下一次点击继续按序遍历而不是从 1 开始。
  const dotB = findById(element('cache-chart'), 'B');
  assert(dotB);
  await dotB.click();
  await settle();
  const rerenderedBar = findClass(element('content'), 'diff-jump-bar');
  const rerenderedNew = rerenderedBar && findClass(rerenderedBar, 'diff-jump-new');
  const rerenderedEdit = rerenderedBar && findClass(rerenderedBar, 'diff-jump-edit');
  assert(rerenderedNew && rerenderedEdit);
  assert.match(rerenderedNew.text(), /最新收发 2\/2/);
  assert.match(rerenderedEdit.text(), /前文差异 1\/1/);
  await rerenderedNew.click();
  assert.match(rerenderedNew.text(), /最新收发 1\/2/);
});

test('deleted history messages render as formatted message blocks instead of raw JSON', async () => {
  const deletedJson = JSON.stringify(
    {
      role: 'user',
      content: '[TEAM]\n- 陈宁(manager)\n[NOW]\n继续处理',
    },
    null,
    2,
  );
  const { element, pending } = await page('B', undefined, undefined, () =>
    Response.json({
      status: 'compared',
      previousId: 'A',
      previousCreatedAt: '2026-01-01T00:00:00Z',
      changes: [{ path: 'messages[1]', kind: 'edit', before: deletedJson }],
      contextChanges: [{ path: 'messages[1]', kind: 'edit', before: deletedJson }],
    }),
  );
  const value = record('B');
  pending.resolve(
    Response.json({
      ...value,
      forwardedSame: true,
      request: {
        messages: [
          { role: 'user', content: 'first' },
          { role: 'user', content: 'second' },
        ],
      },
      response: { ...value.response, messages: [] },
    }),
  );
  await settle();
  const content = element('content');
  const jumpBar = findClass(content, 'diff-jump-bar');
  const editBtn = findClass(jumpBar!, 'diff-jump-edit');
  assert(editBtn);
  await editBtn.click();
  const deletedCard = findClass(content, 'message-diff-deleted');
  assert(deletedCard);
  assert.match(deletedCard.text(), /已删除 · 02\s+user/);
  assert.match(deletedCard.text(), /陈宁\(manager\)/);
  assert.doesNotMatch(deletedCard.text(), /"role":\s*"user"/);
  assert(findClass(deletedCard, 'content-block'));
});

test('deleted message shifted by earlier removals stays in its previous-request turn', async () => {
  const deletedJson = JSON.stringify(
    { role: 'assistant', content: 'removed assistant reply' },
    null,
    2,
  );
  const { element, pending } = await page('B', undefined, undefined, () =>
    Response.json({
      status: 'compared',
      previousId: 'A',
      previousCreatedAt: '2026-01-01T00:00:00Z',
      changes: [{ path: 'messages[2]', kind: 'edit', before: deletedJson }],
      contextChanges: [{ path: 'messages[2]', kind: 'edit', before: deletedJson }],
    }),
  );
  const value = record('B');
  pending.resolve(
    Response.json({
      ...value,
      forwardedSame: true,
      request: {
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'user-one' },
          { role: 'user', content: 'user-two' },
          { role: 'assistant', content: 'assistant-two' },
        ],
      },
      response: { ...value.response, messages: [] },
    }),
  );
  await settle();
  const content = element('content');
  revealGroups(content);
  const roundBlocks: Element[] = [];
  const visit = (item: Element) => {
    if (item.className.split(' ').includes('block-round')) roundBlocks.push(item);
    item.children.forEach(visit);
  };
  visit(content);
  assert.equal(roundBlocks.length, 2);
  assert(findClass(roundBlocks[0]!, 'message-diff-deleted'));
  assert.equal(findClass(roundBlocks[1]!, 'message-diff-deleted'), undefined);
  assert.match(
    findClass(roundBlocks[0]!, 'message-diff-deleted')!.text(),
    /removed assistant reply/,
  );
});

test('assistant tool-call message with removed hidden field shows exact unclaimed diff in card', async () => {
  const { element, pending } = await page('B', undefined, undefined, () =>
    Response.json({
      status: 'compared',
      previousId: 'A',
      previousCreatedAt: '2026-01-01T00:00:00Z',
      changes: [
        {
          path: 'messages[1].reasoning_content',
          kind: 'edit',
          before: 'let me wait 60 seconds',
        },
      ],
      contextChanges: [
        {
          path: 'messages[1].reasoning_content',
          kind: 'edit',
          before: 'let me wait 60 seconds',
        },
      ],
    }),
  );
  const value = record('B');
  pending.resolve(
    Response.json({
      ...value,
      forwardedSame: true,
      request: {
        messages: [
          { role: 'user', content: 'start' },
          {
            role: 'assistant',
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'wait', arguments: '{"seconds":60}' },
              },
            ],
          },
        ],
      },
      response: { ...value.response, messages: [] },
    }),
  );
  await settle();
  const content = element('content');
  const unclaimed = findClass(content, 'context-diff-unclaimed');
  assert(unclaimed);
  assert.match(unclaimed.text(), /已删除字段：reasoning_content/);
  assert.match(unclaimed.text(), /let me wait 60 seconds/);
  assert(findClass(unclaimed, 'context-diff-del'));
});

test('added tool_calls field highlights the tool-call block in green without duplicating raw JSON', async () => {
  const { element, pending } = await page('B', undefined, undefined, () =>
    Response.json({
      status: 'compared',
      previousId: 'A',
      previousCreatedAt: '2026-01-01T00:00:00Z',
      changes: [
        {
          path: 'messages[1].tool_calls',
          kind: 'edit',
          after:
            '[{"id":"call_1","type":"function","function":{"name":"wait","arguments":"{\\"seconds\\":300}"}}]',
        },
      ],
      contextChanges: [
        {
          path: 'messages[1].tool_calls',
          kind: 'edit',
          after:
            '[{"id":"call_1","type":"function","function":{"name":"wait","arguments":"{\\"seconds\\":300}"}}]',
        },
      ],
    }),
  );
  const value = record('B');
  pending.resolve(
    Response.json({
      ...value,
      forwardedSame: true,
      request: {
        messages: [
          { role: 'user', content: 'start' },
          {
            role: 'assistant',
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'wait', arguments: '{"seconds":300}' },
              },
            ],
          },
        ],
      },
      response: { ...value.response, messages: [] },
    }),
  );
  await settle();
  const content = element('content');
  assert.equal(findClass(content, 'context-diff-unclaimed'), undefined);
  const callBlock = findClass(content, 'block-call');
  assert(callBlock);
  assert(callBlock.className.includes('diff-has-new'));
  assert(!callBlock.className.includes('diff-has-edit'));
  assert.match(callBlock.text(), /新增/);
});

test('a successful status poll does not erase a detail loading error', async () => {
  const status = Promise.withResolvers<Response>();
  const { element, pending } = await page('B', status.promise);
  pending.resolve(new Response(null, { status: 500 }));
  await settle();
  assert.equal(element('warning').hidden, false);
  status.resolve(Response.json({ warnings: [] }));
  await settle();
  assert.equal(element('warning').hidden, false);
  assert.match(element('warning').text(), /读取失败/);
});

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
      assert.equal(element('confirm-modal').hidden, true);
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
  assert.equal(element('confirm-modal').hidden, true);
  pending.resolve(Response.json(record('B')));
  await settle();
});

test('successful selection allows deleting the displayed record', async () => {
  const { element, pending, deleted } = await page();
  pending.resolve(Response.json(record('B')));
  await settle();
  assert.match(element('content').text(), /message-B/);
  assert.doesNotMatch(element('content').text(), /message-A/);
  assert.equal(element('delete').disabled, false);
  const deletion = element('delete').click();
  assert.equal(element('confirm-modal').hidden, false);
  await element('confirm-modal-ok').click();
  await deletion;
  assert.deepEqual(deleted, ['/api/requests/B']);
  assert.equal(element('confirm-modal').hidden, true);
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
    const { element, pending } = await page('A');
    const value = record('A');
    pending.resolve(Response.json({ ...value, response: { ...value.response, usage } }));
    await settle();
    for (const mode of ['conversation', 'raw']) {
      await element(mode).click();
      for (const text of expected) assert.ok(element('content').text().includes(text), text);
    }
  }
});

test('request body size follows cache rate in both views and distinguishes reconstructed bodies', async () => {
  const cases = [
    { requestBodyBytes: 512, source: undefined, expected: '512 B' },
    { requestBodyBytes: 1_536, source: undefined, expected: '1.50 KiB' },
    { requestBodyBytes: 2_097_152, source: undefined, expected: '2.00 MiB' },
    { requestBodyBytes: undefined, source: undefined, expected: '未知' },
    { requestBodyBytes: 1_536, source: 'pi-history', expected: '1.50 KiB（还原体）' },
    { requestBodyBytes: 1_536, source: 'pi-offline', expected: '1.50 KiB（插件存档）' },
  ];
  for (const { requestBodyBytes, source, expected } of cases) {
    const { element, pending } = await page('A');
    const value = record('A');
    pending.resolve(
      Response.json({
        ...value,
        requestBodyBytes,
        source,
        response: { ...value.response, usage: value.usage },
      }),
    );
    await settle();
    for (const mode of ['conversation', 'raw']) {
      await element(mode).click();
      const stats = findClass(element('content'), 'request-metadata');
      assert.ok(stats, 'request usage section is present');
      assert.ok(
        stats.text().includes(`缓存命中率：50.0% · 本次请求体大小：${expected}`),
        `${mode}, ${source ?? 'proxy'}: ${stats.text()}`,
      );
      if (requestBodyBytes !== undefined) {
        const size = stats.children
          .flatMap((child) => child.children)
          .find((child) => child.text().startsWith('本次请求体大小：'));
        assert.ok(size?.title.includes(`${requestBodyBytes.toLocaleString('en-US')} 字节`));
        assert.match(size?.title ?? '', /UTF-8/);
      }
    }
  }
});

test('blocks render Markdown and ignore double click in normal mode', async () => {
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
  const boxes = leafBlocks(element('content'));
  const body = bodies[0];
  assert(body);
  assert.equal(body.dataset.view, 'rendered');
  assert.equal(boxes[0]?.dataset.view, 'rendered');
  assert.ok(descendants(body).some((item) => item.tagName === 'h4'));
  assert.ok(descendants(body).some((item) => item.tagName === 'strong'));
  assert.ok(descendants(body).some((item) => item.tagName === 'code'));
  assert.equal(
    descendants(body).some((item) => item.tagName === 'script'),
    false,
  );
  assert.equal(body.listeners.get('dblclick')?.length ?? 0, 0);
  assert.equal(boxes[0]?.children[0]?.listeners.get('dblclick')?.length ?? 0, 0);
  assert.equal(body.dataset.view, 'rendered');
  assert.equal(boxes[0]?.dataset.view, 'rendered');
  assert.doesNotMatch(element('content').text(), /当前为上下文的原文/);
  assert.doesNotMatch(element('content').text(), /消息原文/);
});

function descendants(element: Element): Element[] {
  return [element, ...element.children.flatMap(descendants)];
}

// 折叠组只建标题：测试按真实展开路径先打开组，再检查里面的消息。
// 只展开组（没有 dataset.view 的 details），里面的块仍保持折叠，便于断言默认状态。
function revealGroups(element: Element) {
  for (;;) {
    const closed = descendants(element).filter(
      (item) =>
        item.tagName === 'details' &&
        !item.open &&
        /block-round|block-instructions/.test(item.className),
    );
    if (!closed.length) return;
    for (const item of closed) openBlock(item);
  }
}

// 折叠块只建标题：正文在第一次展开（真实点击）时才构造，测试也走同一条路径。
function openBlock(block: Element | undefined) {
  assert(block);
  block.open = true;
  for (const listener of block.listeners.get('toggle') ?? []) listener();
}

// Content blocks that hold content themselves; the round/instruction groups only wrap them, so they
// carry no raw/rendered view of their own.
function leafBlocks(element: Element): Element[] {
  return descendants(element).filter(
    (item) => item.className.startsWith('content-block') && item.dataset.view !== undefined,
  );
}

test('JSON content blocks are highlighted and pretty-printed in rendered view', async () => {
  const { element, pending } = await page();
  const raw = '{"alpha":1,"nested":{"ok":true,"none":null},"items":["x",2]}';
  pending.resolve(
    Response.json({
      ...record('B'),
      request: { messages: [{ role: 'user', content: raw }] },
    }),
  );
  await settle();
  const body = descendants(element('content')).find((item) => item.className === 'block-body');
  assert(body);
  const view = descendants(body).find((item) => item.className === 'json-view');
  assert(view);
  const pretty = JSON.stringify(JSON.parse(raw), null, 2);
  assert.equal(view.text(), pretty);
  const lines = descendants(view).filter((item) => item.className === 'json-line');
  assert.equal(lines.length, pretty.split('\n').length);
  assert.equal(lines[0]?.dataset.line, '1');
  for (const className of [
    'json-key',
    'json-string',
    'json-number',
    'json-boolean',
    'json-null',
    'json-punctuation',
  ])
    assert.ok(
      descendants(view).some((item) => item.className === className),
      className,
    );
  assert.equal(body.dataset.view, 'rendered');
  assert.equal(body.listeners.get('dblclick')?.length ?? 0, 0);
});

test('JSON blocks toggle automatic wrapping without leaving the rendered view', async () => {
  const { element, pending } = await page();
  const raw = '{"alpha":1,"nested":{"ok":true}}';
  pending.resolve(
    Response.json({
      ...record('B'),
      request: {
        messages: [
          { role: 'user', content: raw },
          { role: 'assistant', content: '普通文本不显示换行按钮' },
        ],
      },
    }),
  );
  await settle();
  const bodies = descendants(element('content')).filter((item) => item.className === 'block-body');
  const body = bodies[0];
  assert(body);
  const wrap = descendants(body).find((item) => item.className === 'json-view-wrap');
  const view = descendants(body).find((item) => item.className === 'json-view');
  const button = descendants(body).find((item) => item.className === 'json-wrap');
  assert(wrap && view && button);
  assert.equal(button.attributes['aria-pressed'], 'false');
  assert.equal(view.dataset.wrap, 'false');
  await button.click();
  assert.equal(button.attributes['aria-pressed'], 'true');
  assert.equal(button.title, '取消自动换行');
  assert.equal(view.dataset.wrap, 'true');
  assert.equal(body.dataset.view, 'rendered');
  await button.click();
  assert.equal(button.attributes['aria-pressed'], 'false');
  assert.equal(view.dataset.wrap, 'false');
  assert.equal(
    descendants(bodies[1] as Element).some((item) => item.className === 'json-wrap'),
    false,
  );
});

test('JSON blocks remember word wrap across blocks and page reloads via localStorage', async () => {
  const storage = new Map<string, string>();
  const firstPage = await page('B', undefined, undefined, undefined, undefined, storage);
  firstPage.pending.resolve(
    Response.json({
      ...record('B'),
      request: {
        messages: [
          { role: 'user', content: '{"first":1}' },
          { role: 'assistant', content: '{"second":2}' },
        ],
      },
    }),
  );
  await settle();
  for (const box of descendants(firstPage.element('content')).filter(
    (item) => item.tagName === 'details',
  )) {
    openBlock(box);
  }
  const views1 = descendants(firstPage.element('content')).filter(
    (item) => item.className === 'json-view',
  );
  const buttons1 = descendants(firstPage.element('content')).filter(
    (item) => item.className === 'json-wrap',
  );
  assert.equal(views1.length, 2);
  assert.equal(buttons1.length, 2);
  assert.equal(views1[0]?.dataset.wrap, 'false');
  assert.equal(views1[1]?.dataset.wrap, 'false');
  await buttons1[0]?.click();
  assert.equal(storage.get('loom-json-wrap'), 'true');
  assert.equal(views1[0]?.dataset.wrap, 'true');
  assert.equal(views1[1]?.dataset.wrap, 'true', 'other mounted JSON blocks sync immediately');
  assert.equal(buttons1[1]?.attributes['aria-pressed'], 'true');

  // Reloading the page with the persisted localStorage starts wrapped automatically.
  const secondPage = await page('B', undefined, undefined, undefined, undefined, storage);
  secondPage.pending.resolve(
    Response.json({
      ...record('B'),
      request: {
        messages: [{ role: 'user', content: '{"reloaded":true}' }],
      },
    }),
  );
  await settle();
  const reloadedView = descendants(secondPage.element('content')).find(
    (item) => item.className === 'json-view',
  );
  const reloadedBtn = descendants(secondPage.element('content')).find(
    (item) => item.className === 'json-wrap',
  );
  assert.equal(reloadedView?.dataset.wrap, 'true');
  assert.equal(reloadedBtn?.attributes['aria-pressed'], 'true');
  await reloadedBtn?.click();
  assert.equal(storage.get('loom-json-wrap'), 'false');
  assert.equal(reloadedView?.dataset.wrap, 'false');
});

test('JSON blocks support folding and expanding by nesting level and individual nodes', async () => {
  const { element, pending } = await page();
  const payload = {
    model: 'demo',
    nested: {
      items: [{ id: 1, meta: { ok: true } }],
    },
  };
  const raw = JSON.stringify(payload);
  const pretty = JSON.stringify(payload, null, 2);
  pending.resolve(
    Response.json({
      ...record('B'),
      request: { messages: [{ role: 'user', content: raw }] },
    }),
  );
  await settle();
  const body = descendants(element('content')).find((item) => item.className === 'block-body');
  assert(body);
  const view = descendants(body).find((item) => item.className === 'json-view');
  assert(view);
  assert.equal(view.text(), pretty, 'fold controls never pollute copied JSON text');
  const lines = descendants(view).filter((item) => item.className === 'json-line');
  const controls = descendants(body).find((item) => item.className === 'json-level-controls');
  assert(controls);
  const levelBtns = descendants(controls).filter((item) =>
    item.className.includes('json-level-btn'),
  );
  const collapseBtn = levelBtns.find((item) => item.dataset.action === 'collapse');
  const expandBtn = levelBtns.find((item) => item.dataset.action === 'expand');
  const level1Btn = levelBtns.find((item) => item.dataset.level === '1');
  const allBtn = levelBtns.find((item) => item.dataset.level === 'all');
  assert(collapseBtn && expandBtn && level1Btn && allBtn);
  assert.equal(allBtn.attributes['aria-pressed'], 'true');
  assert.equal(expandBtn.disabled, true);
  assert.equal(collapseBtn.disabled, false);

  // Fold to level 1: root stays open, "nested" (depth 2) and deeper regions are folded.
  await level1Btn.click();
  assert.equal(level1Btn.attributes['aria-pressed'], 'true');
  assert.equal(allBtn.attributes['aria-pressed'], 'false');
  const nestedLine = lines.find((line) => line.text().includes('"nested"'));
  const itemsLine = lines.find((line) => line.text().includes('"items"'));
  const metaLine = lines.find((line) => line.text().includes('"meta"'));
  assert(nestedLine && itemsLine && metaLine);
  assert.equal(nestedLine.dataset.folded, 'true');
  assert.equal(itemsLine.dataset.foldHidden, 'true');
  assert.equal(metaLine.dataset.foldHidden, 'true');

  // Clicking the summary chip on "nested" expands only "nested", keeping "items" folded.
  const nestedSummary = descendants(nestedLine).find(
    (item) => item.className === 'json-fold-summary',
  );
  assert(nestedSummary);
  await nestedSummary.click();
  assert.equal(nestedLine.dataset.folded, undefined);
  assert.equal(itemsLine.dataset.foldHidden, undefined);
  assert.equal(itemsLine.dataset.folded, 'true');
  assert.equal(metaLine.dataset.foldHidden, 'true');

  // Stepping collapse down reaches level 0 (root folded).
  await level1Btn.click();
  await collapseBtn.click();
  assert.equal(lines[0]?.dataset.folded, 'true');
  assert.equal(lines[1]?.dataset.foldHidden, 'true');
  assert.equal(collapseBtn.disabled, true);
  assert.equal(expandBtn.disabled, false);

  // Stepping expand up opens level 1 again, and All expands every line.
  await expandBtn.click();
  assert.equal(lines[0]?.dataset.folded, undefined);
  assert.equal(nestedLine.dataset.folded, 'true');
  await allBtn.click();
  assert.equal(allBtn.attributes['aria-pressed'], 'true');
  assert.equal(expandBtn.disabled, true);
  assert.equal(
    lines.some((line) => line.dataset.foldHidden === 'true' || line.dataset.folded === 'true'),
    false,
  );
});

test('JSON one-level step controls keep manually folded branches monotonic', async () => {
  const { element, pending } = await page();
  const payload = { a: { b: { c: { d: 1 } }, e: 2 }, f: 3 };
  const pretty = JSON.stringify(payload, null, 2);
  pending.resolve(
    Response.json({
      ...record('B'),
      request: { messages: [{ role: 'user', content: pretty }] },
    }),
  );
  await settle();
  const body = descendants(element('content')).find((item) => item.className === 'block-body');
  assert(body);
  const view = descendants(body).find((item) => item.className === 'json-view');
  assert(view);
  const lines = descendants(view).filter((item) => item.className === 'json-line');
  const visibleCount = () => lines.filter((line) => line.dataset.foldHidden !== 'true').length;
  assert.equal(visibleCount(), 11);
  const controls = descendants(body).find((item) => item.className === 'json-level-controls');
  assert(controls);
  const levelBtns = descendants(controls).filter((item) =>
    item.className.includes('json-level-btn'),
  );
  const collapseBtn = levelBtns.find((item) => item.dataset.action === 'collapse');
  const expandBtn = levelBtns.find((item) => item.dataset.action === 'expand');
  assert(collapseBtn && expandBtn);
  const aLine = lines.find((line) => line.text().includes('"a"'));
  assert(aLine);
  const aToggle = descendants(aLine).find((item) => item.className === 'json-fold-toggle');
  assert(aToggle);
  const rootLine = lines[0];
  assert(rootLine);
  const rootToggle = descendants(rootLine).find((item) => item.className === 'json-fold-toggle');
  assert(rootToggle);

  // Manually fold branch a first; only its descendants become hidden.
  await aToggle.click();
  assert.equal(visibleCount(), 4);
  assert.equal(aLine.dataset.folded, 'true');
  assert.equal(aToggle.attributes['aria-expanded'], 'false');
  assert.equal(aToggle.title, '展开');
  assert.equal(aToggle.attributes['aria-label'], '展开');
  assert.equal(collapseBtn.disabled, false);
  assert.equal(expandBtn.disabled, false);

  // − folds the only remaining visible level (root) and never expands branch a.
  await collapseBtn.click();
  assert.equal(visibleCount(), 1);
  assert.equal(rootLine.dataset.folded, 'true');
  assert.equal(rootToggle.attributes['aria-expanded'], 'false');
  assert.equal(aLine.dataset.folded, 'true', '− must not expand the manually folded branch');
  assert.equal(aLine.dataset.foldHidden, 'true');
  assert.equal(collapseBtn.disabled, true);
  assert.equal(expandBtn.disabled, false);

  // + opens one visible level at a time and keeps branch a folded.
  await expandBtn.click();
  assert.equal(visibleCount(), 4);
  assert.equal(rootLine.dataset.folded, undefined);
  assert.equal(rootToggle.attributes['aria-expanded'], 'true');
  assert.equal(aLine.dataset.folded, 'true', '+ must not collapse branch a');
  assert.equal(aToggle.attributes['aria-expanded'], 'false');
  assert.equal(expandBtn.disabled, false);
  await expandBtn.click();
  assert.equal(visibleCount(), 11);
  assert.equal(aLine.dataset.folded, undefined);
  assert.equal(aToggle.attributes['aria-expanded'], 'true');
  assert.equal(aToggle.title, '折叠');
  assert.equal(aToggle.attributes['aria-label'], '折叠');
  assert.equal(expandBtn.disabled, true);
});

async function renderJsonView(text: string) {
  const { element, pending } = await page();
  pending.resolve(
    Response.json({ ...record('B'), request: { messages: [{ role: 'user', content: text }] } }),
  );
  await settle();
  const body = findClass(element('content'), 'block-body');
  assert(body);
  const view = findClass(body, 'json-view');
  assert(view);
  const lines = descendants(view).filter((item) => item.className === 'json-line');
  const controls = findClass(body, 'json-level-controls');
  const buttons = controls
    ? descendants(controls).filter((item) => item.className.includes('json-level-btn'))
    : [];
  const lineAt = (index: number) => {
    const line = lines[index];
    assert(line);
    return line;
  };
  const summaries = (line: Element) =>
    descendants(line).filter((item) => item.className === 'json-fold-summary');
  const toggles = (line: Element) =>
    descendants(line).filter((item) => item.className === 'json-fold-toggle');
  const button = (key: 'level' | 'action', value: string) => {
    const target = buttons.find((item) => item.dataset[key] === value);
    assert(target, `missing control ${key}=${value}`);
    return target;
  };
  return { view, lines, lineAt, summaries, toggles, button };
}

test('JSON folding keeps untouched whitespace-only lines visible', async () => {
  const text = '{\n  "a": [\n    1\n  ],\n  \n  "b": [\n    2\n  ]\n}';
  const { view, lines, lineAt, toggles } = await renderJsonView(text);
  assert.equal(view.text(), text);
  for (const [index, line] of lines.entries()) assert.equal(line.dataset.line, String(index + 1));
  assert.equal(lineAt(4).dataset.foldHidden, undefined);
  assert.equal(lineAt(4).text(), '  ');

  const toggle = toggles(lineAt(1))[0];
  assert(toggle);
  await toggle.click();
  assert.equal(lineAt(2).dataset.foldHidden, 'true');
  assert.equal(lineAt(4).dataset.foldHidden, undefined);
  assert.equal(lineAt(4).text(), '  ');

  await toggle.click();
  assert.equal(view.text(), text);
});

test('JSON folding handles multiple open brackets on one line without mismatched summaries', async () => {
  const text = '{"arr": [\n  1,\n  2\n]}';
  const { view, lineAt, summaries, toggles } = await renderJsonView(text);
  assert.equal(view.text(), text);
  const rootLine = lineAt(0);
  const rootSummaries = summaries(rootLine);
  const rootToggles = toggles(rootLine);
  assert.equal(rootSummaries.length, 2);
  assert.equal(rootToggles.length, 2);
  const rootSummary = rootSummaries.find((item) => (item.dataset.summary ?? '').includes('}'));
  const arraySummary = rootSummaries.find((item) => (item.dataset.summary ?? '').includes(']'));
  assert(rootSummary && arraySummary);
  assert.match(rootSummary.dataset.summary ?? '', /1 (key|项)/);
  assert.match(arraySummary.dataset.summary ?? '', /2 (items|项)/);
  const arrayToggle = rootToggles.find((item) => item.dataset.depth === '2');
  const rootToggle = rootToggles.find((item) => item.dataset.depth === '1');
  assert(arrayToggle && rootToggle);

  await arrayToggle.click();
  assert.equal(arrayToggle.attributes['aria-expanded'], 'false');
  assert.equal(rootToggle.attributes['aria-expanded'], 'true');
  assert.equal(rootLine.text(), '{"arr": [');
  assert.equal(lineAt(1).dataset.foldHidden, 'true');
  assert.equal(lineAt(2).dataset.foldHidden, 'true');
  assert.equal(lineAt(3).text(), '}');
  assert.equal(arraySummary.hidden, false);
  assert.equal(rootSummary.hidden, true);

  await arraySummary.click();
  assert.equal(arrayToggle.attributes['aria-expanded'], 'true');
  assert.equal(rootLine.text(), text.split('\n')[0]);
  assert.equal(view.text(), text);
});

test('JSON folding preserves sibling properties on a closing line', async () => {
  const text = '{\n  "a": [\n    1\n  ], "b": 2\n}';
  const { view, lineAt, summaries, toggles } = await renderJsonView(text);
  assert.equal(view.text(), text);
  const arrayLine = lineAt(1);
  const closingLine = lineAt(3);
  const summary = summaries(arrayLine)[0];
  const toggle = toggles(arrayLine)[0];
  assert(summary && toggle);
  assert.match(summary.dataset.summary ?? '', /1 (item|项)/);

  await toggle.click();
  assert.equal(arrayLine.text(), '  "a": [');
  assert.equal(lineAt(2).dataset.foldHidden, 'true');
  assert.equal(closingLine.dataset.foldHidden, undefined);
  assert.equal(closingLine.text(), ' "b": 2');
  assert.equal(summary.hidden, false);

  await summary.click();
  assert.equal(closingLine.text(), '  ], "b": 2');
  assert.equal(summary.hidden, true);
  assert.equal(view.text(), text);
});

test('JSON folding keeps separators with folded closing brackets separated by whitespace', async () => {
  const multiline = '{\n  "a": [\n    1\n  ] ,\n  "b": 2\n}';
  const { view, lines, lineAt, summaries, toggles } = await renderJsonView(multiline);
  assert.equal(view.text(), multiline);
  const arrayLine = lineAt(1);
  const closingLine = lineAt(3);
  const summary = summaries(arrayLine)[0];
  const toggle = toggles(arrayLine)[0];
  assert(summary && toggle);
  await toggle.click();
  assert.equal(lineAt(2).dataset.foldHidden, 'true');
  assert.equal(closingLine.dataset.foldHidden, 'true');
  assert.equal(summary.hidden, false);
  assert.match(summary.dataset.summary ?? '', /\] ,$/);
  assert.equal(
    lines
      .filter((line) => line.dataset.foldHidden !== 'true')
      .map((line) => line.text())
      .join('\n'),
    '{\n  "a": [\n  "b": 2\n}',
  );
  await summary.click();
  assert.equal(view.text(), multiline);

  const sibling = '{\n  "a": [\n    1\n  ] , "b": 2\n}';
  const siblingView = await renderJsonView(sibling);
  const siblingSummary = siblingView.summaries(siblingView.lineAt(1))[0];
  const siblingToggle = siblingView.toggles(siblingView.lineAt(1))[0];
  assert(siblingSummary && siblingToggle);
  await siblingToggle.click();
  assert.equal(siblingView.lineAt(2).dataset.foldHidden, 'true');
  assert.equal(siblingView.lineAt(3).dataset.foldHidden, undefined);
  assert.equal(siblingView.lineAt(3).text(), ' "b": 2');
  assert.match(siblingSummary.dataset.summary ?? '', /\] ,$/);
  await siblingSummary.click();
  assert.equal(siblingView.lineAt(3).text(), '  ] , "b": 2');
  assert.equal(siblingView.view.text(), sibling);
});

test('JSON level folding clips same-line opening/closing siblings without losing summaries or tails', async () => {
  const text = '{\n"a":[\n1\n], "b":[\n2\n], "c":3\n}';
  const { view, lines, lineAt, summaries, button } = await renderJsonView(text);
  for (const [index, line] of lines.entries()) assert.equal(line.dataset.line, String(index + 1));
  await button('level', '1').click();
  for (const [index, value] of [
    [0, '{'],
    [1, '"a":['],
    [3, ' "b":['],
    [5, ' "c":3'],
    [6, '}'],
  ] as const) {
    assert.equal(lineAt(index).text(), value);
  }
  assert.equal(lineAt(0).dataset.folded, undefined);
  assert.equal(
    [2, 4].every((index) => lineAt(index).dataset.foldHidden === 'true'),
    true,
  );
  assert.equal(lines.filter((line) => line.dataset.foldHidden !== 'true').length, 5);
  for (const index of [1, 3]) {
    assert.equal(lineAt(index).dataset.folded, 'true');
    const visible = summaries(lineAt(index)).filter((item) => !item.hidden);
    assert.equal(visible.length, 1);
    assert.match(visible[0]?.dataset.summary ?? '', /1 (item|项)/);
  }

  await button('level', 'all').click();
  assert.equal(view.text(), text);
  assert.equal(
    lines.some((line) => line.dataset.foldHidden === 'true' || line.dataset.folded === 'true'),
    false,
  );
});

test('JSON folding clips content after the opening bracket on the start line', async () => {
  const text = '{\n"a":[1,\n2\n]\n}';
  const { view, lines, lineAt, summaries, button } = await renderJsonView(text);
  await button('level', '1').click();
  assert.equal(lineAt(0).text(), '{');
  assert.equal(lineAt(1).text(), '"a":[');
  assert.equal(lineAt(2).dataset.foldHidden, 'true');
  assert.equal(lineAt(3).dataset.foldHidden, 'true');
  assert.equal(lineAt(4).text(), '}');
  assert.equal(lines.filter((line) => line.dataset.foldHidden !== 'true').length, 3);
  const summary = summaries(lineAt(1))[0];
  assert(summary && !summary.hidden);
  assert.match(summary.dataset.summary ?? '', /2 (items|项)/);

  await button('level', 'all').click();
  assert.equal(lineAt(1).text(), '"a":[1,');
  assert.equal(view.text(), text);
});

test('JSON folding tracks outer and inner regions that start on the same line independently', async () => {
  const text = '{"a":[\n1\n]}';
  const { view, lines, lineAt, summaries, toggles, button } = await renderJsonView(text);
  const rootLine = lineAt(0);
  assert.equal(toggles(rootLine).length, 2);
  const rootSummaries = summaries(rootLine);
  assert.equal(rootSummaries.length, 2);
  const rootSummary = rootSummaries.find((item) => (item.dataset.summary ?? '').includes('}'));
  const arraySummary = rootSummaries.find((item) => (item.dataset.summary ?? '').includes(']'));
  assert(rootSummary && arraySummary);
  assert.match(rootSummary.dataset.summary ?? '', /1 (key|项)/);
  assert.match(arraySummary.dataset.summary ?? '', /1 (item|项)/);
  const collapseBtn = button('action', 'collapse');
  const expandBtn = button('action', 'expand');

  await button('level', '1').click();
  assert.equal(rootLine.text(), '{"a":[');
  assert.equal(lineAt(1).dataset.foldHidden, 'true');
  assert.equal(lineAt(2).text(), '}');
  assert.equal(arraySummary.hidden, false);
  assert.equal(rootSummary.hidden, true);

  await collapseBtn.click();
  assert.equal(rootLine.text(), '{');
  assert.equal(lineAt(1).dataset.foldHidden, 'true');
  assert.equal(lineAt(2).dataset.foldHidden, 'true');
  assert.equal(rootSummary.hidden, false);
  assert.equal(arraySummary.hidden, true);
  assert.equal(collapseBtn.disabled, true);
  assert.equal(expandBtn.disabled, false);

  await expandBtn.click();
  assert.equal(rootLine.text(), '{"a":[');
  assert.equal(lineAt(2).text(), '}');
  assert.equal(arraySummary.hidden, false);
  assert.equal(rootSummary.hidden, true);

  await arraySummary.click();
  assert.equal(
    lines.some((line) => line.dataset.foldHidden === 'true' || line.dataset.folded === 'true'),
    false,
  );
  assert.equal(arraySummary.hidden, true);
  assert.equal(view.text(), text);
});

test('JSON folding does not swallow CRLF or non-comma trailing spaces into closingText', async () => {
  const crlf = '{\r\n  "a": [\r\n    1\r\n  ]\r\n}';
  const { lineAt, summaries, button } = await renderJsonView(crlf);
  await button('level', '1').click();
  const arraySummary = summaries(lineAt(1))[0];
  assert(arraySummary && !arraySummary.hidden);
  assert.equal(arraySummary.dataset.summary?.includes('\r'), false);
  assert.ok(arraySummary.dataset.summary?.endsWith(']'));

  const spaced = '{"a":[\n1\n] }';
  const view2 = await renderJsonView(spaced);
  await view2.button('level', '1').click();
  const innerSummary = view2
    .summaries(view2.lineAt(0))
    .find((item) => (item.dataset.summary ?? '').includes(']'));
  assert(innerSummary && !innerSummary.hidden);
  assert.ok(innerSummary.dataset.summary?.endsWith(']'));
  assert.equal(view2.lineAt(2).text(), ' }');
});

test('image blocks preview image data and URLs with remote load guard', async () => {
  const { element, pending } = await page();
  const parts = [
    { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
    { type: 'image', data: 'aGVsbG8=', mimeType: 'image/jpeg' },
    { type: 'input_image', image_url: 'https://example.com/image.png' },
    { type: 'image', data: 'invalid' },
  ];
  pending.resolve(
    Response.json({ ...record('B'), request: { messages: [{ role: 'user', content: parts }] } }),
  );
  await settle();
  const bodies = descendants(element('content')).filter((item) => item.className === 'block-body');
  for (const [index, url] of [
    'data:image/png;base64,aGVsbG8=',
    'data:image/jpeg;base64,aGVsbG8=',
    'https://example.com/image.png',
  ].entries()) {
    const body = bodies[index];
    assert(body);
    if (index === 2) {
      assert.equal(
        descendants(body).some((item) => item.tagName === 'img'),
        false,
      );
      const load = descendants(body).find((item) => item.tagName === 'button');
      assert(load);
      await load.click();
    }
    const image = descendants(body).find((item) => item.tagName === 'img');
    assert(image);
    assert.equal(image.attributes.src, url);
    assert.equal(image.attributes.referrerpolicy, 'no-referrer');
    assert.equal(body.listeners.get('dblclick')?.length ?? 0, 0);
  }
  assert.equal(bodies[3]?.text(), JSON.stringify(parts[3], null, 2));
});

test('rendered view shows text content without its part envelope and guards remote images', async () => {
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
  for (const body of bodies) {
    assert.equal(body?.dataset.view, 'rendered');
    assert.equal(body?.listeners.get('dblclick')?.length ?? 0, 0);
  }
  const text = element('content').text();
  assert.match(text, /你好（括号）/);
  assert.doesNotMatch(text, /"type": "text"/);
  assert.match(bodies[1]?.text() ?? '', /加载外部图片/);
});

test('conversation blocks show the actual forwarded request while raw mode preserves both versions', async () => {
  const { element, pending } = await page();
  const received = {
    model: 'received-model',
    messages: [{ role: 'user', content: 'received text' }],
    tools: [{ type: 'function', function: { name: 'received-tool' } }],
  };
  const forwarded = {
    model: 'forwarded-model',
    messages: [{ role: 'user', content: 'forwarded text\n  unchanged' }],
    tools: [{ type: 'function', function: { name: 'forwarded-tool' } }],
  };
  pending.resolve(
    Response.json({ ...record('B'), request: received, forwardedRequest: forwarded }),
  );
  await settle();
  assert.match(element('content').text(), /forwarded-tool/);
  assert.doesNotMatch(element('content').text(), /received-tool|received text/);
  assert.match(element('meta').text(), /forwarded-model/);
  const body = descendants(element('content')).find((item) => item.className === 'block-body');
  assert(body);
  assert.match(body.text(), /forwarded text/);
  assert.match(body.text(), /unchanged/);
  await element('raw').click();
  assert.match(element('content').text(), /收到的原始请求/);
  assert.match(element('content').text(), /实际转发的请求/);
  const rawDumps = descendants(element('content')).filter((item) => item.tagName === 'details');
  assert.equal(
    descendants(element('content')).filter((item) => item.tagName === 'pre').length,
    0,
    'collapsed raw sections must not build their full JSON before expansion',
  );
  for (const rawDump of rawDumps) {
    rawDump.open = true;
    for (const toggle of rawDump.listeners.get('toggle') ?? []) toggle();
  }
  assert.ok(
    element('content')
      .text()
      .includes(JSON.stringify(received, null, 2)),
  );
  assert.ok(
    element('content')
      .text()
      .includes(JSON.stringify(forwarded, null, 2)),
  );
});

test('a shared forwarded body reuses the received request', async () => {
  const { element, pending } = await page();
  const request = {
    model: 'shared-model',
    messages: [{ role: 'user', content: 'shared text' }],
  };
  pending.resolve(Response.json({ ...record('B'), request, forwardedSame: true }));
  await settle();
  assert.match(element('content').text(), /shared text/);
  assert.doesNotMatch(element('content').text(), /未保存实际转发请求/);
  assert.match(element('meta').text(), /shared-model/);
  await element('raw').click();
  assert.match(element('content').text(), /实际转发的请求/);
});

test('missing forwarded request is identified and an empty forwarded object is never replaced', async () => {
  const legacy = await page();
  legacy.pending.resolve(Response.json(record('B')));
  await settle();
  assert.match(legacy.element('content').text(), /未保存实际转发请求/);
  assert.match(legacy.element('content').text(), /message-B/);

  const empty = await page();
  empty.pending.resolve(Response.json({ ...record('B'), forwardedRequest: {} }));
  await settle();
  assert.doesNotMatch(empty.element('content').text(), /message-B/);
  assert.match(empty.element('content').text(), /0 条消息/);
});

test('pi-offline recorded requests hide the rewrite banner and diff entry', async () => {
  const { element, pending } = await page();
  const base = record('B');
  pending.resolve(
    Response.json({
      ...base,
      source: 'pi-offline',
      forwardedSame: false,
      forwardedRequest: null,
      contextEdit: {
        appliedRevision: 1,
        protocol: 'openai-chat',
        changed: true,
        matchedOps: 1,
        unmatchedOps: 0,
        deletedCount: 0,
        modifiedCount: 1,
        placeholderCount: 0,
        strippedReasoningCount: 0,
        insertedCount: 0,
        earliestChangedIndex: 0,
        presetIds: [],
      },
    }),
  );
  await settle();
  assert.equal(findClass(element('content'), 'applied-edit-banner'), undefined);
  assert.doesNotMatch(element('content').text(), /查看原版 vs 转发版差异|转发内容已被改写/);
});

test('rewritten requests with an actual forwarded body still show the rewrite banner and diff entry', async () => {
  const { element, pending } = await page();
  const base = record('B');
  const forwardedRequest = {
    messages: [{ role: 'user', content: 'message-B edited' }],
  };
  pending.resolve(
    Response.json({
      ...base,
      forwardedSame: false,
      forwardedRequest,
      contextEdit: {
        appliedRevision: 1,
        protocol: 'openai-chat',
        changed: true,
        matchedOps: 1,
        unmatchedOps: 0,
        deletedCount: 0,
        modifiedCount: 1,
        placeholderCount: 0,
        strippedReasoningCount: 0,
        insertedCount: 0,
        earliestChangedIndex: 0,
        presetIds: [],
      },
    }),
  );
  await settle();
  const banner = findClass(element('content'), 'applied-edit-banner');
  assert.ok(banner, 'rewrite banner is shown');
  assert.match(banner.text(), /已应用上下文编辑 v1/);
  assert.match(banner.text(), /查看原版 vs 转发版差异/);
});

test('structured instruction parts show original text without their JSON envelopes', async () => {
  const { element, pending } = await page();
  const system = {
    type: 'text',
    text: 'first\n<skills>skill list</skills>\nlast',
    cache_control: { type: 'ephemeral' },
  };
  const developer = { type: 'text', text: 'developer instruction', extra: 'kept' };
  const user = { type: 'text', text: 'question', extra: 'user metadata' };
  const forwardedRequest = {
    messages: [
      { role: 'system', content: [system] },
      { role: 'developer', content: [developer] },
      { role: 'user', content: [user] },
    ],
  };
  pending.resolve(
    Response.json({
      ...record('B'),
      forwardedRequest,
      tokens: {
        estimated: 12,
        units: {
          'messages[0].content[0]': 7,
          'messages[1].content[0]': 3,
          'messages[2].content[0]': 2,
        },
        scale: 1,
      },
    }),
  );
  await settle();
  revealGroups(element('content'));
  const blocks = leafBlocks(element('content'));
  assert.equal(blocks.length, 3);
  assert.match(blocks[0]?.text() ?? '', /7 token/);
  for (const [index, part] of [system, developer, user].entries()) {
    openBlock(blocks[index]);
    const body = blocks[index]?.children[1];
    assert(body);
    assert.doesNotMatch(body.text(), /"type": "text"/);
    assert.ok(body.text().includes(part.text.split('\n')[0] ?? part.text));
  }
  await element('raw').click();
  for (const section of element('content').children.filter((item) => item.tagName === 'details'))
    openBlock(section);
  assert.ok(
    element('content')
      .text()
      .includes(JSON.stringify(forwardedRequest, null, 2)),
  );
});

test('empty text placeholders do not create blocks, but whitespace and JSON text remain visible', async () => {
  const { element, pending } = await page();
  const forwardedRequest = {
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '' },
          { type: 'text', text: '  ' },
          { type: 'text', text: '{"a":1}' },
        ],
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: '',
        tool_calls: [
          { id: 'call-1', type: 'function', function: { name: 'read', arguments: '{"x":1}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call-1', content: '' },
    ],
  };
  pending.resolve(Response.json({ ...record('B'), forwardedRequest }));
  await settle();
  const blocks = leafBlocks(element('content'));
  assert.equal(blocks.length, 3);
  assert.match(blocks[0]?.text() ?? '', /空白字符/);
  for (const [index, expected] of ['  ', '{\n  "a": 1\n}'].entries()) {
    const body = blocks[index]?.children[1];
    assert(body);
    assert.equal(body.text(), expected);
  }
  assert.match(blocks[2]?.text() ?? '', /工具调用.*read/s);
  assert.doesNotMatch(blocks[2]?.text() ?? '', /call-1/);
  await element('raw').click();
  for (const section of element('content').children.filter((item) => item.tagName === 'details'))
    openBlock(section);
  assert.ok(
    element('content')
      .text()
      .includes(JSON.stringify(forwardedRequest, null, 2)),
  );
});

test('structured thinking in a captured request renders text and preserves the original object', async () => {
  const { element, pending } = await page();
  const thinking = { type: 'thinking', thinking: '**think first**', signature: 'saved' };
  const reasoning = { type: 'reasoning', text: '**think next**', extra: 'saved' };
  const redacted = { type: 'redacted_thinking', data: 'opaque' };
  pending.resolve(
    Response.json({
      ...record('B'),
      forwardedRequest: {
        messages: [{ role: 'assistant', content: [thinking, reasoning, redacted] }],
      },
      tokens: {
        units: { 'messages[0].content[0]': 21, 'messages[0].content[1]': 8 },
        estimated: 29,
        scale: 1,
      },
    }),
  );
  await settle();
  const blocks = leafBlocks(element('content'));
  assert.equal(blocks.length, 3);
  for (const block of blocks) openBlock(block);
  for (const [index] of [thinking, reasoning].entries()) {
    const body = blocks[index]?.children[1];
    assert(body);
    assert.equal(body.dataset.view, 'rendered');
    assert.ok(descendants(body).some((item) => item.tagName === 'strong'));
    assert.equal(body.text(), index === 0 ? 'think first' : 'think next');
    assert.equal(body.listeners.get('dblclick')?.length ?? 0, 0);
  }
  assert.match(blocks[0]?.children[0]?.text() ?? '', /21 token/);
  const hidden = blocks[2]?.children[1];
  assert.equal(hidden?.text(), '未提供可读思考文本。');
  assert(hidden);
  assert.equal(hidden.listeners.get('dblclick')?.length ?? 0, 0);
});

test('context displays typed blocks in page order: tools, instructions, then messages', async () => {
  const { element, pending } = await page();
  const messages = [
    { role: 'system', content: 'system-first' },
    { role: 'developer', content: 'developer-second' },
    {
      role: 'assistant',
      // Upstreams often serialize the answer before the reasoning; the view still shows reasoning first.
      content: [
        { type: 'text', text: 'text-fourth' },
        { type: 'image_url', image_url: { url: 'https://example.invalid/private.png' } },
        { type: 'future_type', payload: 'unknown-fifth' },
      ],
      reasoning_content: 'think-third',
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
  revealGroups(element('content'));
  const all = descendants(element('content'));
  const articles = all.filter((item) => item.className.split(' ').includes('message'));
  assert.equal(articles.length, 6);
  assert.match(articles[0]?.text() ?? '', /01 {2}system.*system-first/s);
  // pi's developer role is shown as system.
  assert.match(articles[1]?.text() ?? '', /02 {2}system.*developer-second/s);
  assert.match(
    articles[2]?.text() ?? '',
    /思考.*think-third.*文本.*text-fourth.*图片.*未知内容.*unknown-fifth.*工具调用.*read/s,
  );
  assert.match(articles[3]?.text() ?? '', /between-call-and-result/);
  assert.match(articles[4]?.text() ?? '', /工具结果.*read.*result-last/s);
  assert.doesNotMatch(articles[4]?.text() ?? '', /call-1/);
  assert.equal(
    articles[4]?.children.some((item) => item.className.includes('block-unknown')),
    false,
    'tool_call_id and name belong in the heading, not as unknown content',
  );
  assert.match(
    element('content').text(),
    /请求上下文.*工具定义.*1 个工具.*01 {2}system.*system-first.*03 {2}assistant.*本次响应.*response-only/s,
  );
  const sections = all.filter((item) => item.className === 'message-section');
  assert.equal(sections.length, 1, 'the reply lives inside the newest turn, not a second section');
  assert.equal(
    sections[0]?.text().includes('工具定义'),
    true,
    'tool definitions stay inside the request section, not a separate section',
  );
  assert.equal(
    all.some((item) => item.tagName === 'img'),
    false,
    'image URLs must not be fetched automatically',
  );
  await element('raw').click();
  for (const section of element('content').children.filter((item) => item.tagName === 'details'))
    openBlock(section);
  assert(
    element('content')
      .text()
      .includes(JSON.stringify(fixture.request, null, 2)),
  );
});

test('tool call headings preview parsed commands instead of raw JSON', async () => {
  const { element, pending } = await page();
  const command = `git add README.md tests/web.test.ts web/app.ts web/style.css && git commit -m "feat(web): JSON 块支持自动换行"`;
  const call = {
    id: 'call-bash',
    type: 'function',
    function: { name: 'bash', arguments: JSON.stringify({ command }) },
  };
  pending.resolve(
    Response.json({
      ...record('B'),
      request: {
        messages: [{ role: 'assistant', content: null, tool_calls: [call] }],
      },
    }),
  );
  await settle();
  revealGroups(element('content'));
  const block = findClass(element('content'), 'block-call');
  assert(block);
  const title = block.children[0]?.text() ?? '';
  assert.match(title, /工具调用.*bash/s);
  assert.doesNotMatch(title, /call-bash/);
  assert.match(title, /git add README\.md tests\/web\.test\.ts/);
  assert.doesNotMatch(title, /"arguments"|\\"command\\"|"function"/);
  const preview = block.children[0]?.children.find((item) =>
    item.className.includes('call-command'),
  );
  assert.equal(preview?.title, command, 'hovering exposes the full command');
});

test('request fields that never become context are chips and tools still precede messages', async () => {
  const { element, pending } = await page();
  const promptKey = 'k'.repeat(64);
  pending.resolve(
    Response.json({
      ...record('B'),
      request: {
        model: 'demo-model',
        messages: [{ role: 'user', content: 'ordered-body' }],
        stream: true,
        max_completion_tokens: 32000,
        prompt_cache_key: promptKey,
        response_format: { type: 'json_object' },
        tools: [{ type: 'function', function: { name: 'read', parameters: {} } }],
      },
    }),
  );
  await settle();
  const all = descendants(element('content'));
  const chips = all.filter((item) => item.className === 'chip');
  assert.deepEqual(
    chips.map((chip) => [chip.children[0]?.textContent, chip.children[1]?.textContent]),
    [
      ['stream', 'true'],
      ['max_completion_tokens', '32000'],
      ['prompt_cache_key', `${'k'.repeat(24)}…`],
      ['response_format', '{"type":"json_object"}'],
    ],
  );
  const badges = all
    .filter((item) => item.className.startsWith('badge'))
    .map((item) => item.textContent);
  assert.deepEqual(
    badges,
    ['工具定义', '第 1 轮', '文本'],
    'tools render before the turns; a turn carries its messages inside one block',
  );
  const sections = all.filter((item) => item.className === 'message-section');
  assert.equal(sections.length, 1);
  assert.match(sections[0]?.text() ?? '', /工具定义.*ordered-body/s);
  const header = all.findIndex((item) => item.className === 'request-meta');
  const context = all.findIndex((item) => item.className === 'message-section');
  const usage = all.findIndex((item) => item.className === 'request-metadata');
  assert.equal(header >= 0 && usage > header && context > usage, true, 'chips sit above usage');
});

test('tool definitions render one entry per tool in request order without normal-mode dblclick', async () => {
  const { element, pending } = await page();
  const read = {
    type: 'function',
    function: { name: 'read', description: 'Read a file', parameters: { path: 'string' } },
  };
  const write = {
    type: 'function',
    function: { name: 'write', description: 'Write a `file`', parameters: { body: 'string' } },
  };
  pending.resolve(
    Response.json({
      ...record('B'),
      request: { messages: [{ role: 'user', content: 'ctx' }], tools: [read, write] },
    }),
  );
  await settle();
  const box = descendants(element('content')).find((item) =>
    item.className.includes('block-tools'),
  );
  assert(box);
  assert.equal(box.open, false);
  assert.deepEqual(
    descendants(box)
      .filter((item) => item.className === 'tool-name')
      .map((item) => item.textContent),
    ['read', 'write'],
  );
  const bodies = descendants(box).filter((item) => item.className === 'tool-body');
  assert.equal(bodies.length, 2);
  const items = descendants(box).filter((item) => item.className === 'tool-item');
  assert.deepEqual(
    items.map((item) => item.open),
    [false, false],
  );
  // 参数和描述在条目展开后才序列化，折叠时正文是空的。
  assert.equal(bodies[0]?.text(), '');
  openBlock(items[0]);
  assert.match(bodies[0]?.text() ?? '', /Read a file.*"path": "string"/s);
  assert.equal(bodies[0]?.dataset.view, 'rendered');
  assert.equal(bodies[0]?.listeners.get('dblclick')?.length ?? 0, 0);
  assert.equal(items[0]?.children[0]?.listeners.get('dblclick')?.length ?? 0, 0);
});

test('tool descriptions render markdown inline code, bold, and lists without blank-line gaps', async () => {
  const { element, pending } = await page();
  pending.resolve(
    Response.json({
      ...record('B'),
      request: {
        messages: [{ role: 'user', content: 'hi' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'read',
              description:
                'Read a file.\n\nCodemode: `tools.read(args)` resolves to **text**.\n- supports `utf-8`',
              parameters: { type: 'object', properties: { path: { type: 'string' } } },
            },
          },
        ],
      },
    }),
  );
  await settle();
  const item = descendants(element('content')).find((el) => el.className === 'tool-item');
  assert(item);
  openBlock(item);
  const body = findClass(item, 'tool-body');
  assert(body);
  const desc = findClass(body, 'tool-description');
  assert(desc);
  assert.deepEqual(
    descendants(desc)
      .filter((el) => el.tagName === 'code')
      .map((el) => el.textContent),
    ['tools.read(args)', 'utf-8'],
  );
  assert.ok(descendants(desc).some((el) => el.tagName === 'strong' && el.textContent === 'text'));
  assert.equal(
    descendants(desc).some((el) => el.tagName === 'p' && el.text().trim() === ''),
    false,
  );
  // Raw JSON parameters view remains directly rendered below the description.
  assert.ok(findClass(body, 'json-view'));
});

test('skills list shows named entries in order and retains the exact raw section', async () => {
  const { element, pending } = await page();
  const value = record('B');
  const skills =
    '<skills>guide\n<available_skills>\n  <skill><name>alpha &amp; beta</name><description>first</description><location>/a</location></skill>\n  <skill><name>second</name><description>second description</description><location>/b</location></skill>\n</available_skills>\n</skills>';
  pending.resolve(
    Response.json({
      ...value,
      request: { messages: [{ role: 'system', content: skills }] },
      tokens: {
        backend: null,
        scale: 1,
        estimated: 40,
        units: {
          'messages[0].content.sections[0]': 40,
          'messages[0].content.sections[0].skills[0]': 12,
          'messages[0].content.sections[0].skills[1]': 15,
        },
      },
      response: { ...value.response, usage: { prompt_tokens: 100 } },
    }),
  );
  await settle();
  revealGroups(element('content'));
  const box = findClass(element('content'), 'block-skills');
  assert(box);
  openBlock(box);
  const list = findClass(box, 'skill-list');
  assert(list);
  const entries = list.children.filter((child) => child.className === 'tool-item');
  assert.deepEqual(
    entries.map((entry) => findClass(entry, 'tool-name')?.textContent),
    ['alpha & beta', 'second'],
  );
  assert.ok(entries.every((entry) => !entry.open));
  assert.deepEqual(
    entries.map((entry) => findClass(entry, 'block-tokens')?.textContent),
    ['12 token', '15 token'],
  );
  assert.equal(findClass(entries[0] as Element, 'block-share')?.textContent, '12.0%');
  assert.ok(!list.children.some((child) => child.tagName === 'pre' && !child.textContent.trim()));
  assert.equal(
    findClass(element('content'), 'block-instructions') &&
      findClass(findClass(element('content'), 'block-instructions') as Element, 'block-tokens')
        ?.textContent,
    '40 token',
  );
  assert.ok(list.text().includes('guide'));
  assert.ok(entries[0]?.text().includes('first'));
  const first = entries[0];
  assert(first);
  assert.equal(first.dataset.view, 'rendered');
  assert.equal(first.listeners.get('dblclick')?.length ?? 0, 0);
  assert.equal(first.children[0]?.listeners.get('dblclick')?.length ?? 0, 0);
  assert.equal(first.children[1]?.listeners.get('dblclick')?.length ?? 0, 0);
  assert.equal(box.dataset.view, 'rendered');
  assert.equal(entries[1]?.dataset.view, 'rendered');
  const body = findClass(box, 'block-body');
  assert(body);
  assert.equal(body.listeners.get('dblclick')?.length ?? 0, 0);
  assert.match(first.children[1]?.text() ?? '', /first.*\/a/s);
});

test('collapsed content and tool headings ignore double click in normal mode', async () => {
  const { element, pending } = await page();
  const value = record('B');
  pending.resolve(
    Response.json({
      ...value,
      request: {
        messages: [{ role: 'system', content: 'hello' }],
        tools: [{ type: 'function', function: { name: 'read' } }],
      },
    }),
  );
  await settle();
  revealGroups(element('content'));
  const system = findClass(element('content'), 'block-system');
  const tool = findClass(element('content'), 'tool-item');
  assert(system && tool);
  for (const item of [system, tool]) {
    assert.equal(item.open, false);
    assert.equal(item.dataset.view, 'rendered');
    assert.equal(item.children[0]?.listeners.get('dblclick')?.length ?? 0, 0);
    assert.equal(item.children[1]?.listeners.get('dblclick')?.length ?? 0, 0);
  }
});

test('system sections distinguish Skills, MCP and plugin messages and skip whitespace-only gaps', async () => {
  const { element, pending } = await page();
  const prompt =
    'core rules\n<skills>skill list</skills>\n\n<mcp_servers>server tools</mcp_servers>\n<plugin_reference name="demo">plugin rules</plugin_reference>\nMCP and plugins mentioned in ordinary prose';
  pending.resolve(
    Response.json({ ...record('B'), request: { messages: [{ role: 'system', content: prompt }] } }),
  );
  await settle();
  revealGroups(element('content'));
  const article = descendants(element('content')).find((item) => item.className === 'message');
  assert(article);
  const blocks = article.children.filter((item) => item.className.includes('content-block'));
  assert.deepEqual(
    blocks.map((item) => item.className),
    [
      'content-block block-system',
      'content-block block-skills',
      'content-block block-mcp',
      'content-block block-plugin',
      'content-block block-system',
    ],
  );
  for (const item of blocks) openBlock(item);
  assert.deepEqual(
    blocks.map((item) => item.children[1]?.text()),
    [
      'core rules',
      '<skills>skill list</skills>',
      '<mcp_servers>server tools</mcp_servers>',
      '<plugin_reference name="demo">plugin rules</plugin_reference>',
      'MCP and plugins mentioned in ordinary prose',
    ],
  );
  assert.ok(blocks[0]?.text().includes('系统提示词'));
  assert.ok(blocks[2]?.text().includes('MCP'));
  assert.ok(blocks[3]?.text().includes('插件消息'));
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
  revealGroups(element('content'));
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
  for (const item of blocks(articles[0])) openBlock(item);
  assert.deepEqual(
    blocks(articles[0]).map((item) => item.children[1]?.text()),
    [
      'prefix',
      '<skills><available_skills>skill-list</available_skills></skills>',
      'middle',
      '<project_context><project_instructions path="/a/AGENTS.md">rules</project_instructions></project_context>',
      'suffix',
    ],
  );
  assert.equal(blocks(articles[1]).length, 1);
  assert.equal(blocks(articles[1])[0]?.className, 'content-block block-text');
  assert.equal(blocks(articles[2])[0]?.className, 'content-block block-system');
  const folded = blocks(articles[3])[0];
  assert(folded);
  assert.equal(folded.open, false);
  // 折叠标题先显示缩略内容，字符数跟在内容之后。
  assert.match(folded.children[0]?.text() ?? '', /long-text.*字符/s);
  openBlock(folded);
  assert.equal(folded.children[1]?.text(), long);
  assert.equal(
    descendants(element('content')).some((item) => item.tagName === 'script'),
    false,
  );
});

test('only the newest answered turn opens by default', async () => {
  const { element, pending } = await page();
  pending.resolve(
    Response.json({
      ...record('B'),
      request: {
        messages: [
          { role: 'system', content: 'system-prompt' },
          { role: 'user', content: 'older-question' },
          { role: 'assistant', content: 'older-answer' },
          { role: 'user', content: 'newest-question' },
        ],
        tools: [{ type: 'function', function: { name: 'read', parameters: {} } }],
      },
      response: {
        ...record('B').response,
        messages: [{ role: 'assistant', content: 'newest-answer' }],
      },
    }),
  );
  await settle();
  const rounds = descendants(element('content')).filter((item) =>
    item.className.includes('block-round'),
  );
  assert.deepEqual(
    rounds.map((round) => round.open),
    [false, true],
    'older turns start folded',
  );
  revealGroups(element('content'));
  const articles = descendants(element('content')).filter((item) =>
    item.className.split(' ').includes('message'),
  );
  assert.equal(articles.length, 5);
  assert.deepEqual(
    articles.map((article) =>
      article.children
        .filter((child) => child.className.includes('content-block'))
        .map((box) => box.open),
    ),
    [[false], [false], [false], [true], [true]],
  );
  const tools = descendants(element('content')).find((item) =>
    item.className.includes('block-tools'),
  );
  assert(tools);
  assert.equal(tools.open, false);
  assert.equal(
    descendants(tools)
      .filter((item) => item.className === 'tool-item')
      .every((item) => item.open === false),
    true,
  );
});

test('each user message starts a turn that keeps the tool loop inside it', async () => {
  const { element, pending } = await page();
  pending.resolve(
    Response.json({
      ...record('B'),
      request: {
        messages: [
          { role: 'system', content: 'system-prompt' },
          { role: 'user', content: 'first-question' },
          {
            role: 'assistant',
            content: 'calling-read',
            tool_calls: [
              {
                id: 'call-1',
                type: 'function',
                function: { name: 'read', arguments: '{"path":"a"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call-1', content: 'file-body' },
          { role: 'assistant', content: 'first-answer' },
          { role: 'user', content: '<acp tokens="1" type="text">m00006</acp>second-question' },
        ],
        tools: [{ type: 'function', function: { name: 'read', parameters: {} } }],
      },
      response: {
        ...record('B').response,
        messages: [{ role: 'assistant', content: 'second-answer' }],
      },
    }),
  );
  await settle();
  const groups = descendants(element('content')).filter((item) =>
    item.className.includes('block-round'),
  );
  const label = (item: Element) =>
    item.children
      .find((child) => child.tagName === 'summary')
      ?.children.filter((child) => child.className !== 'block-share')
      .map((child) => child.textContent)
      .join('|') ?? '';
  assert.equal(groups.length, 2);
  assert.deepEqual(
    groups.map((group) => group.open),
    [false, true],
    'only the newest turn opens by default',
  );
  assert.match(label(groups[0] as Element), /^第 1 轮\|first-question · 4 条消息 · \d+ 字符/);
  assert.match(label(groups[1] as Element), /^第 2 轮\|second-question · 1 条消息 · \d+ 字符/);
  revealGroups(element('content'));
  // The tool call and its result belong to the turn that issued them, in the order they were sent.
  const heads = (group: Element) =>
    descendants(group)
      .filter((item) => item.tagName === 'h3')
      .map((item) => item.textContent ?? '');
  assert.deepEqual(heads(groups[0] as Element), [
    '02  user',
    '03  assistant',
    '04  tool read',
    '05  assistant',
  ]);
  assert.deepEqual(heads(groups[1] as Element), ['06  user', '07  assistant']);
  // The reply sits inside the newest turn, marked as not yet part of this request's context.
  const replies = descendants(element('content')).filter(
    (item) => item.className === 'turn-response',
  );
  assert.equal(replies.length, 1, 'only the newest turn carries the reply');
  assert.match(replies[0]?.textContent ?? '', /^本次响应 · 1 条消息（下一次请求才进入上下文）$/u);
  assert.equal(descendants(groups[1] as Element).includes(replies[0] as Element), true);
  assert.match((groups[1] as Element).text(), /second-answer/u);
  const header = descendants(element('content')).find(
    (item) => item.tagName === 'h2' && (item.textContent ?? '').startsWith('请求上下文'),
  );
  assert.match(header?.textContent ?? '', /1 个工具 · 6 条消息 · 0 张图片 · 2 轮对话/u);
});

test('图片按 token 计数，轮次标题不再被 base64 撑大，并说明张数', async () => {
  const { element, pending } = await page();
  const base64 = 'A'.repeat(80_000);
  pending.resolve(
    Response.json({
      ...record('B'),
      request: {
        messages: [
          { role: 'user', content: 'look at this' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read' } }],
          },
          {
            role: 'tool',
            tool_call_id: 'call-1',
            content: [
              { type: 'text', text: 'Attached image(s) from tool result:' },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${base64}` } },
            ],
          },
        ],
      },
    }),
  );
  await settle();
  const round = descendants(element('content')).find((item) =>
    item.className.includes('block-round'),
  );
  const summary = round?.children.find((child) => child.tagName === 'summary')?.text() ?? '';
  // 一条文本（38 字符）+ 图片块自身的少量字段，base64 不计；图片张数排在字符数之前。
  assert.match(summary, /3 条消息 · 1 张图片 · \d+ 字符/);
  // 张数那一段单独成节点，颜色来自样式表里的主题绿色。
  const images = descendants(element('content')).find((item) => item.className === 'round-images');
  assert.equal(images?.text(), ' · 1 张图片');
  const css = await readFile('web/style.css', 'utf8');
  assert.match(css, /\.round-images \{[^}]*color: #[0-9a-f]{6}/);
  assert.match(css, /\.round-images \{[^}]*font-weight: 600/);
  const chars = Number(/· (\d+) 字符/.exec(summary)?.[1] ?? 'NaN');
  assert.ok(chars > 0 && chars < 500, `字符数应只计文本，实际 ${chars}`);
});

test('a system message outside the leading run keeps its original position', async () => {
  const { element, pending } = await page();
  pending.resolve(
    Response.json({
      ...record('B'),
      request: {
        messages: [
          { role: 'system', content: 'leading-system' },
          { role: 'user', content: 'first-user' },
          { role: 'system', content: 'late-system' },
          { role: 'assistant', content: 'after-late' },
        ],
        tools: [{ type: 'function', function: { name: 'read', parameters: {} } }],
      },
    }),
  );
  await settle();
  const section = descendants(element('content')).find(
    (item) => item.className === 'message-section',
  );
  assert(section);
  const label = (item: Element) =>
    item.className.includes('block-tools')
      ? 'tools'
      : item.className.includes('block-instructions')
        ? 'instructions'
        : item.className.includes('block-round')
          ? 'round'
          : (descendants(item).find((child) => child.tagName === 'h3')?.textContent ?? '');
  assert.deepEqual(section.children.slice(1).map(label), ['tools', 'instructions', 'round']);
  // Inside the turn the late system message keeps the slot the request gave it.
  const group = section.children.find((item) => item.className.includes('block-round'));
  assert(group);
  const list = group.children.find((item) => item.className === 'fold-list');
  assert(list);
  assert.deepEqual(
    list.children.map(
      (item) => descendants(item).find((child) => child.tagName === 'h3')?.textContent ?? '',
    ),
    ['02  user', '03  system', '04  assistant'],
  );
});

test('leading instruction messages fold into one block', async () => {
  const { element, pending } = await page();
  pending.resolve(
    Response.json({
      ...record('B'),
      request: {
        messages: [
          { role: 'system', content: 'leading-system' },
          { role: 'developer', content: 'developer-part' },
          { role: 'user', content: 'question' },
        ],
        tools: [{ type: 'function', function: { name: 'read', parameters: {} } }],
      },
    }),
  );
  await settle();
  const all = descendants(element('content'));
  const group = all.find((item) => item.className.includes('block-instructions'));
  assert(group, 'the leading instructions render as one outer block');
  assert.equal(group.open, false, 'the whole instruction prefix starts folded');
  const summary = group.children.find((child) => child.tagName === 'summary');
  assert.match(summary?.text() ?? '', /系统指令.*2 条消息 · \d+ 字符/s);
  revealGroups(element('content'));
  // The messages inside keep their own headings and their own content blocks.
  const inner = descendants(group).filter((item) => item.className.split(' ').includes('message'));
  assert.deepEqual(
    inner.map(
      (item) => descendants(item).find((child) => child.tagName === 'h3')?.textContent ?? '',
    ),
    ['01  system', '02  system'],
  );
  assert.deepEqual(
    inner.map((item) =>
      item.children
        .filter((child) => child.className.includes('content-block'))
        .map((box) => box.open),
    ),
    [[false], [false]],
  );
  assert.match(inner[0]?.text() ?? '', /系统提示词.*leading-system/s);
  assert.match(inner[1]?.text() ?? '', /系统提示词.*developer-part/s);
});

test('cache hit tokens fall back to upstream-specific usage fields', async () => {
  for (const [field, value] of [
    ['prompt_cache_hit_tokens', 640],
    ['cached_read_tokens', 320],
  ] as const) {
    const { element, pending } = await page();
    pending.resolve(
      Response.json({
        ...record('B'),
        response: {
          ...record('B').response,
          usage: { prompt_tokens: 1000, completion_tokens: 10, [field]: value },
        },
      }),
    );
    await settle();
    const text = element('content').text();
    assert.match(text, new RegExp(`缓存命中 token：${value} `), field);
    assert.match(text, new RegExp(`缓存命中率：${((value / 1000) * 100).toFixed(1)}%`), field);
  }
});

test('cache chart plots requests oldest first and switches the view when a dot is clicked', async () => {
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    let result = elements.get(id);
    if (!result) {
      result = new Element();
      elements.set(id, result);
    }
    return result;
  };
  // The list endpoint answers newest first; the chart has to read oldest first.
  const list = [
    {
      ...record('C'),
      createdAt: '2026-01-01T03:00:00Z',
      complete: false,
      usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80 } },
    },
    {
      ...record('B'),
      createdAt: '2026-01-01T02:00:00Z',
      usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 50 } },
    },
    { ...record('A'), createdAt: '2026-01-01T01:00:00Z', usage: null },
  ];
  // The chart spans the column it is measured in, not a fixed 640px.
  element('cache-chart').clientWidth = 900;
  runInNewContext(source, {
    AbortSignal,
    location: { search: '?session=session' },
    URLSearchParams,
    document: {
      getElementById: element,
      createElement: (tag: string) => Object.assign(new Element(), { tagName: tag }),
      createElementNS: (_ns: string, tag: string) => Object.assign(new Element(), { tagName: tag }),
    },
    setTimeout: () => {},
    fetch: async (path: string) => {
      if (path.startsWith('/api/requests?session=')) return Response.json(list);
      if (path === '/api/status') return Response.json({ warnings: [] });
      const found = list.find((item) => path === `/api/requests/${item.id}`);
      if (!found) throw new Error(`Unexpected request: ${path}`);
      return Response.json(found);
    },
  });
  await settle();
  const svg = () =>
    element('cache-chart').children.find((child) => child.tagName === 'svg') as Element;
  const dots = () => svg().children.filter((child) => child.tagName === 'circle');
  assert.equal(
    element('cache-chart').children[0]?.textContent,
    '缓存命中率走势 · 3 条记录（捕获 3 次）',
  );
  // A carries no usage, so it renders as an unknown dot; B (50%) sits left and lower than C (80%).
  assert.deepEqual(
    dots().map((dot) => dot.dataset.id),
    ['A', 'B', 'C'],
  );
  const [unknown, first, second] = dots();
  assert(unknown && first && second);
  assert.equal(unknown.attributes.class, 'chart-dot unknown');
  assert.match(unknown.text(), /命中率 未知 · 输入 未知 · 缓存 未知/);
  assert(Number(first.attributes.cx) < Number(second.attributes.cx));
  assert(Number(first.attributes.cy) > Number(second.attributes.cy));
  // The plot stretches to the measured width; the newest request sits at the right edge.
  assert.equal(svg().attributes.viewBox, '0 0 900 280');
  assert.equal(second.attributes.cx, '886');
  // Five reference lines; the two measured requests are joined by one line and no dip marker.
  assert.equal(svg().children.filter((child) => child.tagName === 'line').length, 5);
  const polylines = svg().children.filter((child) => child.tagName === 'polyline');
  assert.equal(polylines.length, 1);
  assert.equal(polylines[0]?.attributes.points?.split(' ').length, 2);
  // The incomplete record keeps a dashed marker and says so in its tooltip.
  assert.match(second.attributes.class ?? '', /incomplete/);
  const tip = second.children.find((child) => child.tagName === 'title');
  assert.match(tip?.textContent ?? '', /记录残缺/);
  await first.click();
  await settle();
  const marks = new Map(dots().map((dot) => [dot.dataset.id, dot.attributes.class]));
  assert.equal(marks.get('A'), 'chart-dot unknown');
  assert.equal(marks.get('B'), 'chart-dot selected');
  assert.equal(marks.get('C'), 'chart-dot incomplete');
  assert.match(element('content').text(), /message-B/);
  // Every request gets a tick number; the session's time span is labelled at both ends.
  const svgText = svg()
    .children.filter((child) => child.tagName === 'text')
    .map((child) => child.textContent);
  assert(svgText.includes('命中率'));
  assert(!svgText.includes('请求次数'));
  assert.deepEqual(
    svgText.filter((label) => /^\d+$/.test(label)),
    ['1', '2', '3'],
  );
  assert.equal(svgText.filter((label) => /^\d{2}-\d{2} \d{2}:\d{2}$/.test(label)).length, 2);
});

test('cache chart marks a hit-rate drop with an orange dot on a dashed stem', async () => {
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    let result = elements.get(id);
    if (!result) {
      result = new Element();
      elements.set(id, result);
    }
    return result;
  };
  const rates = [90, 60, 92];
  const list = ['C', 'B', 'A'].map((id, order) => ({
    ...record(id),
    createdAt: `2026-01-01T0${3 - order}:00:00Z`,
    usage: {
      prompt_tokens: 100,
      prompt_tokens_details: { cached_tokens: rates[2 - order] },
    },
  }));
  element('cache-chart').clientWidth = 900;
  runInNewContext(source, {
    AbortSignal,
    location: { search: '?session=session' },
    URLSearchParams,
    document: {
      getElementById: element,
      createElement: (tag: string) => Object.assign(new Element(), { tagName: tag }),
      createElementNS: (_ns: string, tag: string) => Object.assign(new Element(), { tagName: tag }),
    },
    setTimeout: () => {},
    fetch: async (path: string) => {
      if (path.startsWith('/api/requests?session=')) return Response.json(list);
      if (path === '/api/status') return Response.json({ warnings: [] });
      const found = list.find((item) => path === `/api/requests/${item.id}`);
      if (!found) throw new Error(`Unexpected request: ${path}`);
      return Response.json(found);
    },
  });
  await settle();
  const svg = () =>
    element('cache-chart').children.find((child) => child.tagName === 'svg') as Element;
  const dots = svg().children.filter((child) => child.tagName === 'circle');
  assert.deepEqual(
    dots.map((dot) => dot.dataset.id),
    ['A', 'B', 'C'],
  );
  // 90% -> 60% is a drop of 30 points; 60% -> 92% is a recovery.
  assert.equal(dots[0]?.attributes.r, '2.5');
  assert.match(dots[1]?.attributes.class ?? '', /dip/);
  assert.equal(dots[1]?.attributes.r, '3.5');
  assert.doesNotMatch(dots[2]?.attributes.class ?? '', /dip/);
  const drops = svg().children.filter((child) => child.attributes.class === 'chart-drop');
  assert.equal(drops.length, 1);
  assert.equal(drops[0]?.attributes.x1, '466');
  assert.equal(drops[0]?.attributes.y1, '111.2');
  assert.equal(drops[0]?.attributes.y2, '236');
  // All three points are consecutive, so one unbroken line joins them.
  const polylines = svg().children.filter((child) => child.tagName === 'polyline');
  assert.equal(polylines.length, 1);
  assert.equal(polylines[0]?.attributes.points?.split(' ').length, 3);
  const tip = dots[1]?.children.find((child) => child.tagName === 'title');
  assert.match(tip?.textContent ?? '', /掉点/);
});

test('cache chart reads usage from request details when the list omits it', async () => {
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    let result = elements.get(id);
    if (!result) {
      result = new Element();
      elements.set(id, result);
    }
    return result;
  };
  const bare = (id: string, createdAt: string, cached: number) => {
    const base = record(id);
    const item = {
      ...base,
      createdAt,
      response: {
        ...base.response,
        usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: cached } },
      },
    };
    delete (item as { usage?: unknown }).usage;
    return item;
  };
  // An older server answers the list without usage; the details still carry it.
  const list = [bare('C', '2026-01-01T03:00:00Z', 80), bare('B', '2026-01-01T02:00:00Z', 50)];
  runInNewContext(source, {
    AbortSignal,
    location: { search: '?session=session' },
    URLSearchParams,
    document: {
      getElementById: element,
      createElement: (tag: string) => Object.assign(new Element(), { tagName: tag }),
      createElementNS: (_ns: string, tag: string) => Object.assign(new Element(), { tagName: tag }),
    },
    setTimeout: () => {},
    fetch: async (path: string) => {
      if (path.startsWith('/api/requests?session=')) return Response.json(list);
      if (path === '/api/status') return Response.json({ warnings: [] });
      const found = list.find((item) => path === `/api/requests/${item.id}`);
      if (!found) throw new Error(`Unexpected request: ${path}`);
      return Response.json(found);
    },
  });
  await settle();
  await settle();
  const dots = () =>
    element('cache-chart')
      .children.find((child) => child.tagName === 'svg')
      ?.children.filter((child) => child.tagName === 'circle') ?? [];
  assert.deepEqual(
    dots().map((dot) => dot.dataset.id),
    ['B', 'C'],
  );
});

test('blocks report estimated tokens and their share of measured input', async () => {
  const { element, pending } = await page();
  const value = record('B');
  const request = {
    model: 'group/sol',
    messages: [
      { role: 'system', content: 'head<skills>skills text</skills>tail' },
      { role: 'user', content: 'message-B' },
    ],
    tools: [{ type: 'function', function: { name: 'read' } }],
  };
  const tokens = {
    backend: 'gpt-6.1-terra',
    // 口径系数与基线估算值用明显的值钉住「页面会按路径分别乘上去、并单列基线估算值」这件事。
    scale: { hidden: 100, messages: 0.5, tools: 0.5 },
    units: {
      tools: 1000,
      'tools[0]': 1000,
      'messages[0].content.sections[0]': 10,
      'messages[0].content.sections[1]': 20,
      'messages[0].content.sections[2]': 30,
      'messages[1].content': 6,
    },
    estimated: 1066,
  };
  pending.resolve(
    Response.json({
      ...value,
      request,
      tokens,
      response: {
        ...value.response,
        usage: { prompt_tokens: 700, completion_tokens: 10 },
        messages: [{ role: 'assistant', content: 'answer-B' }],
      },
    }),
  );
  await settle();
  revealGroups(element('content'));
  const content = element('content');
  const counters = (className: string) => {
    const box = findClass(content, className);
    assert(box, className);
    return findClass(box, 'block-tokens')?.textContent;
  };
  // Each percentage uses its own estimated tokens divided by measured input tokens.
  assert.equal(counters('block-tools'), '500 token');
  assert.equal(counters('block-instructions'), '30 token');
  assert.equal(counters('block-round'), '3 token');
  for (const [name, expected] of [
    ['block-tools', '71.4%'],
    ['block-instructions', '4.3%'],
    ['block-round', '0.4%'],
  ] as const) {
    const box = findClass(content, name);
    assert(box);
    assert.equal(findClass(box, 'block-share')?.textContent, expected);
  }
  // Individual instruction sections keep their own numbers inside the folded group.
  const sections = findClass(content, 'block-instructions');
  assert(sections);
  const leaves: Element[] = [];
  const walk = (element: Element) => {
    // Leaf blocks carry both the content-block class and a raw/rendered view; groups have no view.
    if (element.dataset.view !== undefined && element.className.includes('content-block'))
      leaves.push(element);
    for (const child of element.children) walk(child);
  };
  walk(sections);
  assert.deepEqual(
    leaves.map((leaf) => findClass(leaf, 'block-tokens')?.textContent),
    ['5 token', '10 token', '15 token'],
  );
  assert.deepEqual(
    leaves.map((leaf) => findClass(leaf, 'block-share')?.textContent),
    ['0.7%', '1.4%', '2.1%'],
  );
  const text = content.text();
  assert.ok(
    text.includes(
      '分块估算合计 ≈533 token · 基线估算值 ≈100 token · 实测输入 700 token · 残差 +67 token',
    ),
    text,
  );
  assert.ok(
    text.includes(
      '换算 = 本地分词器计数 × 该后端口径（消息 × 0.5、工具定义 × 0.5） + 基线估算值 100',
    ),
    text,
  );
  assert.ok(text.includes('只含一句「hi」时 gpt-6.1-terra 报告 101 个输入 token'), text);
  assert.ok(text.includes('上游实际后端：gpt-6.1-terra（请求里写的是 group/sol）'), text);
  // The reply is not part of the request yet, so it carries no estimate.
  const answer = findClass(content, 'turn-response');
  assert(answer);
});

test('an unfinished request keeps showing shares against the estimated total', async () => {
  const { element, pending } = await page();
  const value = record('B');
  pending.resolve(
    Response.json({
      ...value,
      // 请求还在进行：没有 usage，只有分块估算。
      state: 'in_progress',
      request: {
        model: 'group/sol',
        messages: [
          { role: 'system', content: 'head' },
          { role: 'user', content: 'message-B' },
        ],
        tools: [{ type: 'function', function: { name: 'read' } }],
      },
      tokens: {
        backend: 'gpt-6.1-terra',
        scale: { hidden: 0, messages: 1, tools: 1 },
        units: { tools: 75, 'tools[0]': 75, 'messages[0].content': 20, 'messages[1].content': 5 },
        estimated: 100,
      },
      response: { ...value.response, usage: null, messages: [] },
    }),
  );
  await settle();
  revealGroups(element('content'));
  const content = element('content');
  // 占比按分块估算合计（100）算，不至于整片空白。
  const share = (className: string) => {
    const box = findClass(content, className);
    assert(box, className);
    return findClass(box, 'block-share')?.textContent;
  };
  assert.equal(share('block-tools'), '75.0%');
  assert.equal(share('block-round'), '5.0%');
  assert.ok(content.text().includes('收到响应 usage 后自动更新本次请求'), content.text());
});

test('a legacy numeric scale still renders numbers instead of NaN', async () => {
  const { element, pending } = await page();
  const value = record('B');
  const request = {
    model: 'group/sol',
    messages: [
      { role: 'system', content: 'head' },
      { role: 'user', content: 'message-B' },
    ],
    tools: [{ type: 'function', function: { name: 'read' } }],
  };
  // 旧服务只返回一个数：新页面不能把它当成 { hidden, messages, tools }，否则系数是 undefined、整页 NaN。
  const tokens = {
    backend: 'deepseek-flash',
    scale: 2,
    units: {
      tools: 100,
      'tools[0]': 100,
      'messages[0].content.sections[0]': 10,
      'messages[1].content': 5,
    },
    estimated: 115,
  };
  pending.resolve(
    Response.json({
      ...value,
      request,
      tokens,
      response: {
        ...value.response,
        usage: { prompt_tokens: 400, completion_tokens: 10 },
        messages: [{ role: 'assistant', content: 'answer-B' }],
      },
    }),
  );
  await settle();
  const text = element('content').text();
  assert.ok(!text.includes('NaN'), text);
  assert.ok(text.includes('分块估算合计 ≈230 token'), text);
  assert.ok(text.includes('实测输入 400 token'), text);
  assert.ok(text.includes('Loom 服务还在用旧的估算口径'), text);
});

test('blocks omit percentages when measured input is missing or zero', async () => {
  for (const usage of [null, { prompt_tokens: 0 }]) {
    const { element, pending } = await page();
    const value = record('B');
    pending.resolve(
      Response.json({
        ...value,
        tokens: { backend: null, scale: 1, units: { 'messages[0].content': 5 }, estimated: 5 },
        response: { ...value.response, usage },
      }),
    );
    await settle();
    const text = element('content').text();
    assert.equal(findClass(element('content'), 'block-tokens')?.textContent, '5 token');
    assert.equal(findClass(element('content'), 'block-share')?.textContent, '');
    assert.ok(!text.includes('NaN'), text);
    assert.ok(!text.includes('Infinity'), text);
  }
});

test('a record without an estimate shows no token numbers and no header line', async () => {
  const { element, pending } = await page();
  pending.resolve(Response.json(record('B')));
  await settle();
  const content = element('content');
  assert.ok(!content.text().includes('≈'));
  assert.ok(!content.text().includes('分块估算合计'));
  assert.ok(!content.text().includes('上游实际后端'));
});

test('closed turns and their long messages are only built when opened', async () => {
  const { element, pending } = await page();
  const long = '很长的历史正文 '.repeat(400);
  pending.resolve(
    Response.json({
      ...record('B'),
      request: {
        messages: [
          { role: 'user', content: 'first-question' },
          { role: 'assistant', content: long },
          { role: 'user', content: 'second-question' },
        ],
      },
    }),
  );
  await settle();
  const rounds = descendants(element('content')).filter((item) =>
    item.className.includes('block-round'),
  );
  assert.equal(rounds.length, 2);
  const messages = (round: Element) =>
    descendants(round).filter((item) => item.className.split(' ').includes('message'));
  // 折叠的旧轮次只有标题：轮次、条数和字符数都能读，但消息和正文都还没构造。
  assert.match(rounds[0]?.text() ?? '', /第 1 轮.*first-question.*2 条消息.*\d+ 字符/s);
  assert.equal(messages(rounds[0] as Element).length, 0);
  assert.equal(messages(rounds[1] as Element).length, 1);
  openBlock(rounds[0]);
  assert.equal(messages(rounds[0] as Element).length, 2);
  // 消息里的正文块同样是展开时才建：折叠块的标题带预览，但正文还没有进 DOM。
  const text = descendants(rounds[0] as Element)
    .filter((item) => item.className.includes('block-text'))
    .at(-1);
  assert(text);
  assert.equal(text.children[1]?.text(), '', 'a collapsed block keeps its body empty');
  openBlock(text);
  assert.match(text.children[1]?.text() ?? '', /很长的历史正文 很长的历史正文/);
});

test('pi 侧有、请求没带的思考按普通思考块补在原位，并显示自己的 token 与占比', async () => {
  const { element, pending } = await page();
  pending.resolve(
    Response.json({
      ...record('B'),
      request: {
        messages: [
          { role: 'user', content: 'go' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'read' } }],
          },
        ],
      },
      tokens: {
        backend: null,
        scale: 1,
        units: { 'messages[0].content': 50, 'messages[1].tool_calls[0]': 10 },
        estimated: 60,
        backfilled: { 1: 40 },
      },
      piThinking: { 1: '  pi 当时想过这件事' },
      piThinkingSource: 'pi-history',
      piRequest: 'a1b2c3d4e5f60718',
      response: {
        complete: true,
        messages: [],
        raw: '',
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      },
    }),
  );
  await settle();
  revealGroups(element('content'));
  const content = element('content');
  const text = content.text();
  assert.match(text, /pi 当时想过这件事/);
  // 不再有「未随请求发送」之类的额外说明，块和普通思考一致。
  assert.doesNotMatch(text, /未随请求发送/);
  assert.doesNotMatch(text, /条消息的思考/);
  // 补显示的思考不是请求的一部分，但也要有自己的 token 与占比（40 / 实测输入 100）。
  const thinking = findClass(content, 'block-thinking');
  assert(thinking);
  assert.equal(findClass(thinking, 'block-tokens')?.textContent, '40 token');
  assert.equal(findClass(thinking, 'block-share')?.textContent, '40.0%');
  // 悬停说明这段思考没进请求，避免读者把占比当成实际发送的成本。
  assert.match(findClass(thinking, 'block-share')?.title ?? '', /没随本次请求发送/);
  // 有原始请求 key 时给出折叠入口，但内容只在展开时才请求。
  assert.match(text, /pi 原始请求（bili 改写前）/);
});

test('pi 原始请求加载失败后可重新展开重试，且 key 经过 URL 编码', async () => {
  let attempts = 0;
  const requestedUrls: string[] = [];
  const { element, pending } = await page('B', undefined, undefined, undefined, (url) => {
    if (url.startsWith('/api/pi/payload/')) {
      requestedUrls.push(url);
      attempts += 1;
      if (attempts === 1) return Promise.resolve(new Response('boom', { status: 500 }));
      return Promise.resolve(Response.json({ payload: { model: 'pi-orig' } }));
    }
    return undefined;
  });
  pending.resolve(
    Response.json({
      ...record('B'),
      request: { messages: [{ role: 'user', content: 'hello' }] },
      piRequest: 'key/with?special&chars',
    }),
  );
  await settle();
  const block = descendants(element('content')).find(
    (item) => item.tagName === 'details' && item.text().includes('pi 原始请求（bili 改写前）'),
  );
  assert(block, 'pi original request block should exist');
  openBlock(block);
  await settle();
  assert.equal(requestedUrls[0], '/api/pi/payload/key%2Fwith%3Fspecial%26chars');
  assert.match(block.text(), /原始请求读取失败/);
  // 收起后再展开，应当重新发起请求而不是卡在已加载状态。
  block.open = false;
  openBlock(block);
  await settle();
  assert.equal(attempts, 2);
  assert.match(block.text(), /pi-orig/);
});

test('请求差异异步加载后新增 diff 高亮类不丢失用户已展开的轮次状态', async () => {
  const comparison = Promise.withResolvers<Response>();
  const { element, pending } = await page('B', undefined, undefined, () => comparison.promise);
  pending.resolve(
    Response.json({
      ...record('B'),
      forwardedSame: true,
      request: {
        messages: [
          { role: 'user', content: 'turn-1' },
          { role: 'assistant', content: 'reply-1' },
          { role: 'user', content: 'turn-2' },
        ],
      },
    }),
  );
  await settle();
  const roundsBefore = descendants(element('content')).filter((item) =>
    item.className.includes('block-round'),
  );
  assert.equal(roundsBefore.length, 2);
  assert.equal(roundsBefore[0]?.open, false);
  openBlock(roundsBefore[0]);
  assert.equal(roundsBefore[0]?.open, true);
  comparison.resolve(
    Response.json({
      status: 'compared',
      previousId: 'A',
      previousCreatedAt: '2026-01-01T00:00:00Z',
      changes: [
        {
          path: 'messages[0].content',
          kind: 'edit',
          before: 'old-turn-1',
          after: 'turn-1',
          range: { start: 0, end: 6 },
        },
      ],
      contextChanges: [
        {
          path: 'messages[0].content',
          kind: 'edit',
          before: 'old-turn-1',
          after: 'turn-1',
          range: { start: 0, end: 6 },
        },
      ],
    }),
  );
  await settle();
  const roundsAfter = descendants(element('content')).filter((item) =>
    item.className.includes('block-round'),
  );
  assert.equal(roundsAfter.length, 2);
  assert.match(roundsAfter[0]?.className ?? '', /diff-has-edit/);
  assert.equal(roundsAfter[0]?.open, true, 'expanded round should remain open after diff loads');
});

test('reply view deduplicates identical reasoning and reasoning_content blocks while keeping distinct ones', async () => {
  const { element, pending } = await page();
  pending.resolve(
    Response.json({
      ...record('B'),
      request: { messages: [{ role: 'user', content: 'check commits' }] },
      response: {
        ...record('B').response,
        messages: [
          {
            role: 'assistant',
            reasoning: 'Let me check the commits.',
            reasoning_content: 'Let me check the commits.',
            content: 'Checked.',
          },
        ],
      },
    }),
  );
  await settle();
  revealGroups(element('content'));
  const thinkingBlocks = descendants(element('content')).filter(
    (item) => item.dataset.blockKind === 'thinking',
  );
  assert.equal(thinkingBlocks.length, 1);
  assert.match(thinkingBlocks[0]?.text() ?? '', /reasoning_content.*Let me check the commits\./s);

  const distinctPage = await page();
  distinctPage.pending.resolve(
    Response.json({
      ...record('B'),
      request: { messages: [{ role: 'user', content: 'check commits' }] },
      response: {
        ...record('B').response,
        messages: [
          {
            role: 'assistant',
            reasoning: 'Short summary',
            reasoning_content: 'Detailed chain of thought',
            content: 'Checked.',
          },
        ],
      },
    }),
  );
  await settle();
  revealGroups(distinctPage.element('content'));
  const distinctThinking = descendants(distinctPage.element('content')).filter(
    (item) => item.dataset.blockKind === 'thinking',
  );
  assert.equal(distinctThinking.length, 2);
});
