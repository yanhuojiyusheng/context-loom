import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

class Element {
  textContent = '';
  className = '';
  tagName = '';
  href = '';
  title = '';
  value = '';
  hidden = false;
  disabled = false;
  dataset: Record<string, string> = {};
  children: Element[] = [];
  classList = { toggle: () => {} };
  append(...children: Element[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: Element[]) {
    this.children = children;
  }
  attributes: Record<string, string> = {};
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  listeners: Record<string, () => void> = {};
  addEventListener(event: string, callback: () => void) {
    this.listeners[event] = callback;
  }
  querySelectorAll() {
    return this.children;
  }
  text(): string {
    return this.textContent + this.children.map((item) => item.text()).join('');
  }
}
const source = stripTypeScriptTypes(
  await readFile(new URL('../web/app.ts', import.meta.url), 'utf8'),
);
const record = (id: string, sessionId: string, firstUser?: string) => ({
  id,
  sessionId,
  createdAt: '2026-01-01T00:00:00Z',
  complete: true,
  status: 200,
  firstUser: firstUser ?? null,
  request: { messages: [{ role: 'user', content: id }] },
  response: { complete: true, messages: [], usage: null },
  usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 5 } },
});
function countDots(element: Element): number {
  return element.children.reduce(
    (total, child) => total + (child.tagName === 'circle' ? 1 : 0) + countDots(child),
    0,
  );
}
async function page(
  search: string,
  records: Array<Omit<ReturnType<typeof record>, 'usage'> & { usage?: unknown }> = [
    record('A', 'first'),
    record('B', '会话 &/?#+'),
  ],
  status: object = { warnings: [] },
  sources: object[] = [],
  totals: object[] = [],
) {
  const elements = new Map<string, Element>();
  const el = (id: string) => {
    let item = elements.get(id);
    if (!item) {
      item = new Element();
      elements.set(id, item);
    }
    return item;
  };
  const requested: string[] = [];
  const doc = {
    title: '',
    getElementById: el,
    createElement: () => new Element(),
    createElementNS: (_ns: string, tag: string) => Object.assign(new Element(), { tagName: tag }),
  };
  runInNewContext(source, {
    location: { search },
    URLSearchParams,
    document: doc,
    setTimeout: () => {},
    fetch: async (path: string) => {
      requested.push(path);
      if (path === '/api/cost-totals') return Response.json(totals);
      if (path === '/api/requests') return Response.json(records);
      if (path === '/api/status') return Response.json(status);
      if (path === '/api/pi/sessions') return Response.json(sources);
      if (path === '/api/pi/sync')
        return Response.json({ phase: 'idle', completed: 0, failed: 0, error: null });
      const item = records.find((record) => path === `/api/requests/${record.id}`);
      assert(item, `Unexpected fetch ${path}`);
      return Response.json(item);
    },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  return { el, requested, doc };
}

test('session overview aggregates reported usage with weighted cache coverage', async () => {
  const items = [
    {
      ...record('A', 'first'),
      usage: {
        prompt_tokens: 100,
        completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 90 },
      },
    },
    {
      ...record('B', 'first'),
      usage: {
        prompt_tokens: 900,
        completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 0 },
      },
    },
    {
      ...record('C', 'first'),
      usage: {
        prompt_tokens: 50,
        completion_tokens: undefined,
        prompt_tokens_details: { cached_tokens: 100 },
      },
    },
  ];
  const { el } = await page('?session=first', items);
  const overview = el('session-overview').text();
  assert.match(overview, /输入 token1,0503\/3 条记录有数据/u);
  assert.match(overview, /输出 token302\/3 条记录有数据/u);
  assert.match(overview, /总 token1,0302\/3 条记录有数据/u);
  assert.match(overview, /缓存命中 token902\/3 条记录有数据/u);
  assert.match(overview, /总缓存命中率9\.0%2\/3 条记录有数据/u);
  assert.match(overview, /历史上下文会重复计入/u);
});

test('home lists linked sessions without loading request details', async () => {
  const { el, requested } = await page('');
  assert.equal(el('home').hidden, false);
  assert.equal(el('session-page').hidden, true);
  assert.equal(el('sessions').children.length, 2);
  assert.deepEqual(
    requested.filter((path) => !path.startsWith('/api/pi/')),
    ['/api/requests', '/api/status', '/api/cost-totals'],
  );
  const link = el('sessions').children[1]?.children[0]?.children[0];
  assert(link);
  assert.equal(link.href, `/?session=${encodeURIComponent('会话 &/?#+')}`);
  const opened = await page(new URL(link.href, 'http://localhost').search);
  assert.equal(opened.el('home').hidden, true);
  assert.equal(opened.el('session-page').hidden, false);
  assert.equal(opened.el('session-title').textContent, '会话 &/?#+');
  assert.deepEqual(
    opened.requested.filter((path) => !path.startsWith('/api/pi/')),
    ['/api/requests', '/api/status', '/api/requests/B'],
  );
  assert.equal(countDots(opened.el('cache-chart')), 1);
  const reloaded = await page(new URL(link.href, 'http://localhost').search);
  assert.deepEqual(reloaded.requested, opened.requested);
});

test('home shows per-session estimated costs and incomplete coverage', async () => {
  const items = [
    { ...record('A', 'actual'), cost: { amount: 0.25 } },
    record('B', 'actual'),
    record('C', 'unknown'),
  ];
  const sources = [
    { id: 'clone', sessionId: 'clone', sessionCosts: { amount: 2, covered: 1, count: 1 } },
    { id: 'mixed', sessionId: 'actual', sessionCosts: { amount: 1.25, covered: 2, count: 3 } },
  ];
  const { el } = await page('', items, { warnings: [] }, sources);
  const rows = el('sessions').children;
  assert.match(rows[0]!.text(), /\$1\.2500.*2\/3/);
  assert.match(rows[1]!.text(), /未知/);
  assert.match(rows[2]!.text(), /\$2\.0000/);
});

test('home paginates sessions and retains links', async () => {
  const items = Array.from({ length: 41 }, (_, index) => record(`r${index}`, `s${index}`));
  const { el } = await page('', items);
  assert.equal(el('sessions').children.length, 20);
  assert.equal(el('sessions').children[0]?.children[1]?.textContent, '1');
  let controls = el('session-pagination').children;
  assert.equal(controls[0]?.disabled, true);
  assert.equal(controls[1]?.disabled, true);
  assert.equal(controls[2]?.textContent, '第 1 / 3 页');
  controls[3]?.listeners.click?.();
  assert.equal(el('sessions').children[0]?.children[0]?.children[0]?.textContent, 's20');
  controls = el('session-pagination').children;
  controls[3]?.listeners.click?.();
  assert.equal(el('sessions').children.length, 1);
  assert.equal(el('sessions').children[0]?.children[0]?.children[0]?.href, '/?session=s40');
  controls = el('session-pagination').children;
  assert.equal(controls[3]?.disabled, true);
  assert.equal(controls[4]?.disabled, true);
  controls[1]?.listeners.click?.();
  assert.equal(el('session-pagination').children[2]?.textContent, '第 2 / 3 页');
});

test('home pagination jumps to first, last and a specified page', async () => {
  const items = Array.from({ length: 61 }, (_, index) => record(`r${index}`, `s${index}`));
  const { el } = await page('', items);
  const controls = () => el('session-pagination').children;
  const firstTitle = () => el('sessions').children[0]?.children[0]?.children[0]?.textContent;
  controls()[4]?.listeners.click?.();
  assert.equal(firstTitle(), 's60');
  controls()[0]?.listeners.click?.();
  assert.equal(firstTitle(), 's0');
  let input = controls()[5]?.children[0];
  assert(input);
  input.value = '3';
  controls()[6]?.listeners.click?.();
  assert.equal(firstTitle(), 's40');
  input = controls()[5]?.children[0];
  assert(input);
  input.value = '5';
  controls()[6]?.listeners.click?.();
  assert.equal(firstTitle(), 's40');
  assert.match(controls()[7]?.textContent ?? '', /1.*4/);
});

test('home overview includes all sessions across pages and reports partial usage', async () => {
  const items = Array.from({ length: 21 }, (_, index) => ({
    ...record(`r${index}`, `s${index}`),
    usage: index === 20 ? null : { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 50 },
  }));
  const { el } = await page(
    '',
    items,
    undefined,
    [],
    [
      {
        amount: 0,
        covered: 0,
        count: 21,
        inputTokens: 2000,
        outputTokens: 200,
        totalTokens: 2200,
        cachedTokens: 1000,
        pairedInputTokens: 2000,
        inputCount: 20,
        outputCount: 20,
        totalCount: 20,
        cachedCount: 20,
      },
    ],
  );
  const overview = el('home-overview').text();
  assert.match(overview, /所有会话总览/u);
  assert.match(overview, /输入 token2,00020\/21 条记录有数据/u);
  assert.match(overview, /总 token2,20020\/21 条记录有数据/u);
  assert.match(overview, /总缓存命中率50\.0%20\/21 条记录有数据/u);
  el('session-pagination').children[3]?.listeners.click?.();
  assert.equal(el('home-overview').text(), overview);
});

test('home token totals count complete usage and identify missing data', async () => {
  const items = [
    { ...record('A', 'partial'), usage: { prompt_tokens: 1000, completion_tokens: 25 } },
    { ...record('B', 'partial'), usage: { prompt_tokens: 10 } },
    { ...record('C', 'zero'), usage: { prompt_tokens: 0, completion_tokens: 0 } },
    { ...record('D', 'unknown'), usage: null },
  ];
  const { el } = await page('', items);
  const rows = el('sessions').children;
  const partial = rows[0]?.children[2];
  assert.equal(partial?.text(), '1,025（1/2）');
  assert.match(partial?.title ?? '', /1\/2 次请求有完整用量/);
  assert.equal(rows[1]?.children[2]?.text(), '0');
  assert.equal(rows[2]?.children[2]?.text(), '未知');
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /Token 使用总数/);
  assert.doesNotMatch(html, /<th scope="col">Agent<\/th>/);
});

test('session titles use the pi name, then the first user message, then the id', async () => {
  const named = { ...record('C', 'named-session', '改一下图表'), sessionName: '重构缓存图' };
  const first = record('D', 'first-session', '帮我审一下分支');
  const bare = record('E', 'bare-session');
  const { el } = await page('', [named, first, bare]);
  const cards = el('sessions').children;
  assert.deepEqual(
    cards.map((card) => card.children[0]?.children[0]?.textContent),
    ['重构缓存图', '帮我审一下分支', 'bare-session'],
  );
  assert.deepEqual(
    cards.map((card) => card.children[0]?.children[0]?.title),
    ['named-session', 'first-session', 'bare-session'],
  );
  const opened = await page('?session=first-session', [first]);
  assert.equal(opened.el('session-title').textContent, '帮我审一下分支');
  const code = opened.el('session-title').children[0];
  assert.equal(code?.className, 'session-code');
  assert.equal(code?.textContent, '（first-session）');
  assert.equal(opened.doc.title, '帮我审一下分支 · Context Loom');
  const renamed = await page('?session=named-session', [named]);
  assert.equal(renamed.el('session-title').textContent, '重构缓存图');
  assert.equal(renamed.el('session-title').children[0]?.textContent, '（named-session）');
  // 没有名字也没有首条消息时标题本身就是 ID，不再重复一次。
  const barePage = await page('?session=bare-session', [bare]);
  assert.equal(barePage.el('session-title').textContent, 'bare-session');
  assert.equal(barePage.el('session-title').children.length, 0);
});

test('unknown or empty session stays on its page without selecting another session', async () => {
  for (const search of ['?session=missing', '?session=']) {
    const { el, requested } = await page(search);
    assert.equal(el('session-page').hidden, false);
    assert.match(el('content').text(), /此会话暂无请求记录/);
    assert.equal(el('delete').disabled, true);
    assert.deepEqual(
      requested.filter((path) => !path.startsWith('/api/pi/')),
      ['/api/requests', '/api/status'],
    );
  }
  const { el } = await page('', []);
  assert.match(el('sessions').text(), /暂无会话/);
});

test('session page provides a home link and context label', async () => {
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /href="\/">← 返回会话列表/);
  assert.match(html, /id="conversation"[^>]*>上下文</);
  assert.doesNotMatch(html, /连续对话/);
});

test('storage warnings and in-progress records are visible without usage data', async () => {
  const active = {
    ...record('A', 'first'),
    state: 'in_progress',
    complete: false,
    usage: null,
    response: { ...record('A', 'first').response, complete: false },
  };
  const { el } = await page('?session=first', [active], {
    warnings: ['原有警告'],
    storage: { pending: 2, pendingBytes: 2048, error: '磁盘写入失败', missing: 1 },
  });
  assert.match(el('warning').text(), /原有警告/);
  assert.match(el('warning').text(), /待写入.*2.*2048/);
  assert.match(el('warning').text(), /磁盘写入失败/);
  assert.match(el('warning').text(), /缺失.*1/);
  assert.match(el('cache-chart').text(), /1 条记录（捕获 1 次）/u);
  assert.match(el('content').text(), /进行中/);
  assert.doesNotMatch(el('content').text(), /记录不完整/);
});

test('polling clears pending warnings and reloads completed request', async () => {
  const elements = new Map<string, Element>();
  const el = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id) as Element;
  };
  let current = {
    ...record('A', 'first'),
    state: 'in_progress',
    complete: false,
    response: { ...record('A', 'first').response, complete: false },
  };
  let storage = { pending: 1, pendingBytes: 10, error: null, missing: 0 };
  let poll: (() => void) | undefined;
  runInNewContext(source, {
    location: { search: '?session=first' },
    URLSearchParams,
    document: {
      getElementById: el,
      createElement: () => new Element(),
      createElementNS: (_ns: string, tag: string) => Object.assign(new Element(), { tagName: tag }),
    },
    setTimeout: (callback: () => void) => {
      poll = callback;
    },
    fetch: async (path: string) => {
      if (path === '/api/status') return Response.json({ warnings: [], storage });
      if (path === '/api/requests') return Response.json([current]);
      if (path === '/api/requests/A') return Response.json(current);
      if (path === '/api/pi/sessions') return Response.json([]);
      if (path === '/api/pi/sync')
        return Response.json({ phase: 'idle', completed: 0, failed: 0, error: null });
      throw new Error(`Unexpected fetch ${path}`);
    },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.match(el('warning').text(), /待写入/);
  assert.match(el('content').text(), /进行中/);
  current = {
    ...current,
    state: 'complete',
    complete: true,
    response: { ...current.response, complete: true },
  };
  storage = { ...storage, pending: 0, pendingBytes: 0 };
  assert(poll);
  poll();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(el('warning').hidden, true);
  assert.match(el('cache-chart').text(), /1 条记录（捕获 1 次）/u);
  assert.doesNotMatch(el('content').text(), /进行中/);
});

test('interrupted and legacy incomplete requests are identified as incomplete', async () => {
  const interrupted = {
    ...record('A', 'first'),
    state: 'interrupted',
    complete: false,
    response: { ...record('A', 'first').response, complete: false },
  };
  const { el } = await page('?session=first', [interrupted]);
  assert.match(el('content').text(), /记录不完整/);
  const legacy = {
    ...record('B', 'first'),
    complete: false,
    response: { ...record('B', 'first').response, complete: false },
  };
  const old = await page('?session=first', [legacy]);
  assert.match(old.el('content').text(), /记录不完整/);
});
