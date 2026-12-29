import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { loadWebAppSource } from './load-web-app.ts';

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
  style: Record<string, string> = {};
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
const source = await loadWebAppSource();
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
  blockedRequests = false,
  blockedSources = false,
  blockedNextPage = false,
  blockedDetail = false,
  blockedCosts = false,
  snapshot: object[] | null = null,
  holdSessionPage: (pageIndex: number, requestIndex: number) => boolean = () => false,
) {
  let sessionRequestIndex = 0;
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
  let timer: (() => void) | undefined;
  let visibilityState: 'visible' | 'hidden' = 'visible';
  const documentListeners = new Map<string, (() => unknown)[]>();
  const doc = {
    title: '',
    getElementById: el,
    createElement: () => new Element(),
    createElementNS: (_ns: string, tag: string) => Object.assign(new Element(), { tagName: tag }),
    get visibilityState() {
      return visibilityState;
    },
    addEventListener: (name: string, listener: () => unknown) => {
      documentListeners.set(name, [...(documentListeners.get(name) ?? []), listener]);
    },
  };
  runInNewContext(source, {
    AbortSignal,
    location: { search },
    URLSearchParams,
    document: doc,
    setTimeout: (callback: () => void) => {
      timer = callback;
    },
    fetch: async (path: string) => {
      requested.push(path);
      if (path === '/api/home/overview') return new Response(null, { status: 404 });
      if (path === '/api/cost-totals/snapshot') return Response.json(snapshot);
      if (path === '/api/cost-totals') {
        if (blockedCosts) return new Promise<Response>(() => {});
        return Response.json(totals);
      }
      if (path === '/api/requests' || path.startsWith('/api/requests?session=')) {
        if (blockedRequests) return new Promise<Response>(() => {});
        const session = new URL(path, 'http://localhost').searchParams.get('session');
        return Response.json(
          session === null ? records : records.filter((record) => record.sessionId === session),
        );
      }
      if (path.startsWith('/api/home/sessions?')) {
        if (blockedRequests || blockedSources) return new Promise<Response>(() => {});
        const params = new URLSearchParams(path.split('?')[1]);
        const pageIndex = Number(params.get('page'));
        if (holdSessionPage(pageIndex, sessionRequestIndex++))
          return new Promise<Response>(() => {});
        const limit = Number(params.get('limit'));
        const ids = [
          ...new Set([
            ...records.map((record) => record.sessionId),
            ...sources.map((source) => (source as { sessionId: string }).sessionId),
          ]),
        ];
        const selected = ids.slice(pageIndex * limit, (pageIndex + 1) * limit);
        return Response.json({
          total: ids.length,
          sources: sources.filter((source) =>
            selected.includes((source as { sessionId: string }).sessionId),
          ),
          records: records.filter((record) => selected.includes(record.sessionId)),
          hidden: [],
        });
      }
      if (path === '/api/status') return Response.json(status);
      if (path.startsWith('/api/pi/sessions?session=')) {
        const session = decodeURIComponent(path.split('=')[1] ?? '');
        return Response.json({
          sources: sources.filter(
            (source) => (source as { sessionId?: string }).sessionId === session,
          ),
          next: null,
        });
      }
      if (path === '/api/pi/sessions?after=') {
        if (blockedSources) return new Promise<Response>(() => {});
        return Response.json({ sources, next: blockedNextPage ? 'next' : null });
      }
      if (path === '/api/pi/sessions?after=next' && blockedNextPage)
        return new Promise<Response>(() => {});
      if (path.endsWith('/preview'))
        return Response.json({
          entries: [{ id: 'e', type: 'message', timestamp: null, text: '历史预览内容' }],
        });
      if (path.startsWith('/api/pi/sessions/') && blockedDetail)
        return new Promise<Response>(() => {});
      if (path.startsWith('/api/pi/sessions/'))
        return Response.json({
          projection: { path: [], messages: [], projectedEntries: [] },
          leaves: [],
        });
      if (path === '/api/pi/sync')
        return Response.json({ phase: 'idle', completed: 0, failed: 0, error: null });
      const item = records.find((record) => path === `/api/requests/${record.id}`);
      assert(item, `Unexpected fetch ${path}`);
      return Response.json(item);
    },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const setVisibility = (state: 'visible' | 'hidden') => {
    visibilityState = state;
    if (state === 'hidden') return;
    for (const listener of documentListeners.get('visibilitychange') ?? []) listener();
  };
  return { el, requested, doc, tick: () => timer?.(), setVisibility };
}

test('polling pauses while the page is hidden and resumes when visible', async () => {
  const { requested, tick, setVisibility } = await page('');
  await new Promise((resolve) => setImmediate(resolve));
  const before = requested.length;
  assert.ok(before > 0, 'the initial render loads data');
  setVisibility('hidden');
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requested.length, before, 'a hidden page issues no polling requests');
  setVisibility('visible');
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(requested.length > before, 'becoming visible refreshes right away');
  const resumed = requested.length;
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(requested.length > resumed, 'the timer keeps polling after resume');
});

test('shows the last overview while fresh totals are still loading', async () => {
  const totals = [{ count: 1, covered: 1, inputTokens: 123, inputCount: 1, modelUsage: [] }];
  const { el } = await page(
    '',
    [],
    { warnings: [] },
    [],
    [],
    false,
    false,
    false,
    false,
    true,
    totals,
  );
  assert.match(el('home-overview').text(), /显示上次汇总，待更新/);
  assert.match(el('home-overview').text(), /123/);
});

test('polling does not start another cost request while the first is pending', async () => {
  const { requested, tick } = await page(
    '',
    [],
    { warnings: [] },
    [],
    [],
    false,
    false,
    false,
    false,
    true,
  );
  tick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  tick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(requested.filter((path) => path === '/api/cost-totals').length, 1);
  assert.ok(requested.filter((path) => path === '/api/status').length >= 3);
});

test('polling continues while historical sources are blocked', async () => {
  const { requested, tick } = await page('', [], { warnings: [] }, [], [], false, true);
  const count = (path: string) => requested.filter((item) => item === path).length;
  const before = [
    count('/api/home/sessions?page=0&limit=20'),
    count('/api/status'),
    count('/api/pi/sync'),
  ];
  tick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(count('/api/home/sessions?page=0&limit=20'), before[0]);
  assert.ok(count('/api/status') > before[1]!);
  assert.ok(count('/api/pi/sync') > before[2]!);
  assert.equal(count('/api/pi/sessions?after='), 0);
});

test('connection status is visible while the request list is still loading', async () => {
  const { el } = await page('', [], { warnings: ['存储繁忙'] }, [], [], true);
  assert.match(el('connection').textContent, /本地已连接/u);
  assert.match(el('warning').text(), /存储繁忙/u);
});

test('sync button appears while requests and historical sources are loading', async () => {
  const { el } = await page('', [], { warnings: [] }, [], [], true, true);
  assert.match(el('pi-sync').text(), /立即同步/u);
});

test('home loads only the requested session page', async () => {
  const { el, requested } = await page(
    '',
    [],
    { warnings: [] },
    [{ id: 's1', sessionId: 'visible' }],
    [],
    false,
    false,
    true,
  );
  assert.match(el('sessions').text(), /visible/u);
  assert.equal(requested.filter((path) => path.startsWith('/api/home/sessions?')).length, 1);
  assert.equal(
    requested.some((path) => path.startsWith('/api/pi/sessions?after=')),
    false,
  );
});

test('selected history starts loading while the full source list is blocked', async () => {
  const { requested } = await page(
    '?session=selected',
    [],
    { warnings: [] },
    [{ id: 'source-id', sessionId: 'selected' }],
    [],
    false,
    true,
  );
  assert.ok(requested.includes('/api/pi/sessions/source-id?compact=1'));
});

test('session preview is visibly incomplete while full history loads', async () => {
  const { el } = await page(
    '?session=selected',
    [],
    { warnings: [] },
    [{ id: 'source-id', sessionId: 'selected' }],
    [],
    false,
    true,
    false,
    true,
  );
  assert.match(el('content').text(), /历史预览内容/u);
  assert.match(el('content').text(), /未按分支投影/u);
  assert.match(el('content').text(), /完整上下文仍在加载/u);
});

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
  assert.match(overview, /共 3 次请求/u);
  assert.match(el('session-overview').children.at(-1)?.title ?? '', /历史上下文会重复计入/u);
});

test('home lists linked sessions without loading request details', async () => {
  const { el, requested } = await page('');
  assert.equal(el('home').hidden, false);
  assert.equal(el('session-page').hidden, true);
  assert.equal(el('sessions').children.length, 2);
  assert.deepEqual(
    requested.filter((path) => !path.startsWith('/api/pi/')),
    [
      '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary',
      '/api/status',
      '/api/home/overview',
      '/api/cost-totals/snapshot',
      '/api/cost-totals',
    ],
  );
  const link = el('sessions').children[1]?.children[1]?.children[0];
  assert(link);
  assert.equal(link.href, `/?session=${encodeURIComponent('会话 &/?#+')}`);
  const opened = await page(new URL(link.href, 'http://localhost').search);
  assert.equal(opened.el('home').hidden, true);
  assert.equal(opened.el('session-page').hidden, false);
  assert.equal(opened.el('session-title').textContent, '会话 &/?#+');
  assert.deepEqual(
    opened.requested.filter((path) => !path.startsWith('/api/pi/')),
    [
      `/api/requests?session=${encodeURIComponent('会话 &/?#+')}&view=page&limit=100`,
      '/api/status',
      '/api/requests/B',
    ],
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
  assert.equal(el('sessions').children[0]?.children[3]?.textContent, '1');
  let controls = el('session-pagination').children;
  assert.equal(controls[0]?.disabled, true);
  assert.equal(controls[1]?.disabled, true);
  assert.equal(controls[2]?.textContent, '第 1 / 3 页');
  controls[3]?.listeners.click?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(el('sessions').children[0]?.children[1]?.children[0]?.textContent, 's20');
  controls = el('session-pagination').children;
  controls[3]?.listeners.click?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(el('sessions').children.length, 1);
  assert.equal(el('sessions').children[0]?.children[1]?.children[0]?.href, '/?session=s40');
  controls = el('session-pagination').children;
  assert.equal(controls[3]?.disabled, true);
  assert.equal(controls[4]?.disabled, true);
  controls[1]?.listeners.click?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(el('session-pagination').children[2]?.textContent, '第 2 / 3 页');
});

test('home pagination jumps to first, last and a specified page', async () => {
  const items = Array.from({ length: 61 }, (_, index) => record(`r${index}`, `s${index}`));
  const { el } = await page('', items);
  const controls = () => el('session-pagination').children;
  const firstTitle = () => el('sessions').children[0]?.children[1]?.children[0]?.textContent;
  controls()[4]?.listeners.click?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(firstTitle(), 's60');
  controls()[0]?.listeners.click?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(firstTitle(), 's0');
  let input = controls()[5]?.children[0];
  assert(input);
  input.value = '3';
  controls()[6]?.listeners.click?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(firstTitle(), 's40');
  input = controls()[5]?.children[0];
  assert(input);
  input.value = '5';
  controls()[6]?.listeners.click?.();
  assert.equal(firstTitle(), 's40');
  assert.match(controls()[7]?.textContent ?? '', /1.*4/);
});

test('home pagination clamps and ignores repeated previous clicks while pending', async () => {
  const items = Array.from({ length: 61 }, (_, index) => record(`r${index}`, `s${index}`));
  const { el, requested } = await page(
    '',
    items,
    { warnings: [] },
    [],
    [],
    false,
    false,
    false,
    false,
    false,
    null,
    (pageIndex, requestIndex) => pageIndex === 0 && requestIndex > 0,
  );
  const controls = () => el('session-pagination').children;
  const sessionPages = () =>
    requested
      .filter((path) => path.startsWith('/api/home/sessions?'))
      .map((path) => new URL(path, 'http://localhost').searchParams.get('page'));
  assert.deepEqual(sessionPages(), ['0']);
  controls()[3]?.listeners.click?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(sessionPages(), ['0', '1']);
  controls()[1]?.listeners.click?.();
  controls()[1]?.listeners.click?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(sessionPages(), ['0', '1', '0']);
});

test('home pagination ignores repeated next clicks while pending', async () => {
  const items = Array.from({ length: 61 }, (_, index) => record(`r${index}`, `s${index}`));
  const { el, requested } = await page(
    '',
    items,
    { warnings: [] },
    [],
    [],
    false,
    false,
    false,
    false,
    false,
    null,
    (pageIndex) => pageIndex > 0,
  );
  const controls = () => el('session-pagination').children;
  const sessionPages = () =>
    requested
      .filter((path) => path.startsWith('/api/home/sessions?'))
      .map((path) => new URL(path, 'http://localhost').searchParams.get('page'));
  controls()[3]?.listeners.click?.();
  controls()[3]?.listeners.click?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(sessionPages(), ['0', '1']);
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
  assert.match(overview, /总 token2,200输入 token2,000 · 输出 token20020\/21 条记录有数据/u);
  assert.match(overview, /总缓存命中率50\.0%缓存命中 1,000 · 20\/21 条有数据/u);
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
  const partial = rows[0]?.children[4];
  assert.equal(partial?.text(), '1,025（1/2）');
  assert.match(partial?.title ?? '', /1\/2 次请求有完整用量/);
  assert.equal(rows[1]?.children[4]?.text(), '0');
  assert.equal(rows[2]?.children[4]?.text(), '未知');
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(html, /Token 使用总数/);
  assert.match(html, /<th scope="col" class="session-agent-col"><select id="session-agent-filter"/);
});

test('session titles use the pi name, then the first user message, then the id', async () => {
  const named = { ...record('C', 'named-session', '改一下图表'), sessionName: '重构缓存图' };
  const first = record('D', 'first-session', '帮我审一下分支');
  const bare = record('E', 'bare-session');
  const { el } = await page('', [named, first, bare]);
  const cards = el('sessions').children;
  assert.deepEqual(
    cards.map((card) => card.children[1]?.children[0]?.textContent),
    ['重构缓存图', '帮我审一下分支', 'bare-session'],
  );
  assert.deepEqual(
    cards.map((card) => card.children[1]?.children[0]?.title),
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
      [`/api/requests${search}&view=page&limit=100`, '/api/status'],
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
    warningsOmitted: 3,
    diagnostics: { path: '/tmp/loom data/recording.jsonl' },
    storage: { pending: 2, pendingBytes: 2048, error: '磁盘写入失败', missing: 1 },
  });
  assert.match(el('warning').text(), /原有警告/);
  assert.match(el('warning').text(), /省略 3 次较早的警告/u);
  assert.match(el('warning').text(), /loom logs.*\/tmp\/loom data\/recording\.jsonl/u);
  assert.match(el('warning').text(), /待写入.*2.*2048/);
  assert.match(el('warning').text(), /磁盘写入失败/);
  assert.match(el('warning').text(), /缺失.*1/);
  assert.match(el('cache-chart').text(), /1 条记录（捕获 1 次）/u);
  assert.match(el('content').text(), /进行中/);
  assert.doesNotMatch(el('content').text(), /记录不完整/);
});

test('storage queue counters explain retries and dropped writes', async () => {
  const { el } = await page('?session=first', [], {
    warnings: [],
    storage: {
      pending: 0,
      pendingBytes: 0,
      error: null,
      missing: 2,
      retrying: 1,
      timedOut: 3,
      failed: 4,
      rejectedFull: 5,
    },
  });
  const text = el('warning').text();
  assert.match(text, /正在重试写入：1 条/);
  assert.match(text, /写入超时放弃：3 条/);
  assert.match(text, /写入失败：4 条/);
  assert.match(text, /队列已满未写入：5 条/);
  assert.match(text, /记录可能缺失：2 条/u);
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
    AbortSignal,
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
      if (path.startsWith('/api/requests?session=')) return Response.json([current]);
      if (path === '/api/requests/A') return Response.json(current);
      if (path.startsWith('/api/pi/sessions?session='))
        return Response.json({ sources: [], next: null });
      if (path === '/api/pi/sessions?after=') return Response.json({ sources: [], next: null });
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

test('warning banner can clear server warnings while keeping live storage notices', async () => {
  const elements = new Map<string, Element>();
  const el = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id) as Element;
  };
  let status: {
    warnings: string[];
    warningsOmitted: number;
    storage: { pending: number; pendingBytes: number; error: string | null; missing: number };
  } = {
    warnings: ['2026-12-20T04:31:47.213Z 跳过全 NUL 空洞行'],
    warningsOmitted: 0,
    storage: { pending: 0, pendingBytes: 0, error: null, missing: 0 },
  };
  const requests: Array<{ path: string; method: string }> = [];
  let poll: (() => void) | undefined;
  runInNewContext(source, {
    AbortSignal,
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
    fetch: async (path: string, init?: { method?: string }) => {
      const method = init?.method ?? 'GET';
      requests.push({ path, method });
      if (path === '/api/status') return Response.json(status);
      if (path === '/api/status/warnings/clear' && method === 'POST') {
        status = { ...status, warnings: [], warningsOmitted: 0 };
        return Response.json({ cleared: true });
      }
      if (path.startsWith('/api/requests?session=')) return Response.json([]);
      if (path.startsWith('/api/pi/sessions?session='))
        return Response.json({ sources: [], next: null });
      if (path === '/api/pi/sessions?after=') return Response.json({ sources: [], next: null });
      if (path === '/api/pi/sync')
        return Response.json({ phase: 'idle', completed: 0, failed: 0, error: null });
      throw new Error(`Unexpected fetch ${method} ${path}`);
    },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(el('warning').hidden, false);
  assert.match(el('warning').text(), /跳过全 NUL 空洞行/u);
  const clearButton = el('warning').children.find((child) => child.className === 'warning-clear');
  assert(clearButton, 'expected a clear button for server warnings');
  clearButton.listeners.click?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(
    requests.some((req) => req.path === '/api/status/warnings/clear' && req.method === 'POST'),
  );
  assert.equal(el('warning').hidden, true);
  assert.equal(el('warning').text(), '');

  status = {
    warnings: [],
    warningsOmitted: 0,
    storage: { pending: 2, pendingBytes: 512, error: null, missing: 0 },
  };
  assert(poll);
  poll();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(el('warning').hidden, false);
  assert.match(el('warning').text(), /待写入：2 条/u);
  assert.equal(
    el('warning').children.find((child) => child.className === 'warning-clear'),
    undefined,
    'live-only storage warnings should not show a clear button',
  );
});

test('session detail renders agentUsage overview and per-model breakdown charts when per-turn usage is absent', async () => {
  const elements = new Map<string, Element>();
  const el = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id) as Element;
  };
  const historyRecords = [
    {
      ...record('h-2', 'hermes-hist-1', 'Analyze history'),
      source: 'hermes-history',
      usage: null,
      cost: null,
    },
    {
      ...record('h-1', 'hermes-hist-1', 'Analyze history'),
      source: 'hermes-history',
      usage: null,
      cost: null,
    },
  ];
  const agentUsage = {
    agent: 'hermes',
    sourceId: 'hermes_src_1',
    backend: 'sqlite',
    replies: 2,
    inputTokens: 1_000_000,
    outputTokens: 20_000,
    cachedTokens: 900_000,
    cacheWriteTokens: 0,
    totalTokens: 1_020_000,
    cacheHitRate: 90,
    cost: { amount: 1.2345, covered: 1, count: 2 },
    models: [
      {
        model: 'group/sol',
        provider: 'custom',
        inputTokens: 600_000,
        outputTokens: 10_000,
        cachedTokens: 540_000,
        cacheWriteTokens: 0,
        totalTokens: 610_000,
        cacheHitRate: 90,
        calls: 12,
        cost: null,
        updatedAt: '2026-11-06T06:00:00Z',
      },
      {
        model: 'deepseek/deepseek-flash',
        provider: 'deepseek',
        inputTokens: 400_000,
        outputTokens: 10_000,
        cachedTokens: 360_000,
        cacheWriteTokens: 0,
        totalTokens: 410_000,
        cacheHitRate: 90,
        calls: 8,
        cost: 1.2345,
        updatedAt: '2026-11-05T06:00:00Z',
      },
    ],
  };

  runInNewContext(source, {
    AbortSignal,
    location: { search: '?session=hermes-hist-1' },
    URLSearchParams,
    document: {
      getElementById: el,
      createElement: () => new Element(),
      createElementNS: (_ns: string, tag: string) => Object.assign(new Element(), { tagName: tag }),
    },
    setTimeout: () => {},
    fetch: async (path: string) => {
      if (path === '/api/status') return Response.json({ warnings: [] });
      if (path.startsWith('/api/requests?session=hermes-hist-1&view=page')) {
        return Response.json({
          records: historyRecords,
          revision: 'rev-1',
          limited: false,
          unchanged: false,
          firstUser: 'Analyze history',
          agentUsage,
        });
      }
      if (path.startsWith('/api/requests/')) {
        const id = path.slice('/api/requests/'.length);
        return Response.json(historyRecords.find((item) => item.id === id) ?? historyRecords[0]);
      }
      if (path.startsWith('/api/pi/sessions?session='))
        return Response.json({ sources: [], next: null });
      if (path === '/api/pi/sessions?after=') return Response.json({ sources: [], next: null });
      if (path === '/api/pi/sync')
        return Response.json({ phase: 'idle', completed: 0, failed: 0, error: null });
      throw new Error(`Unexpected fetch ${path}`);
    },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));

  const overview = el('session-overview').text();
  assert.match(overview, /输入 token1,000,000Hermes 会话汇总 · 2 个模型/u);
  assert.match(overview, /输出 token20,000Hermes 会话汇总 · 2 个模型/u);
  assert.match(overview, /总 token1,020,000Hermes 会话汇总 · 2 个模型/u);
  assert.match(overview, /缓存命中 token900,000Hermes 会话汇总 · 2 个模型/u);
  assert.match(overview, /总缓存命中率90\.0%Hermes 会话汇总 · 2 个模型/u);
  assert.match(overview, /估算费用（美元）\$1\.23451\/2 个模型有费用/u);
  assert.doesNotMatch(overview, /0\/2 条记录有数据/u);

  const cacheSection = el('cache-chart');
  assert.equal(
    cacheSection.children.find((child) => child.tagName === 'svg'),
    undefined,
    'should not render an empty SVG line chart when falling back to per-model cache hit bars',
  );
  assert.match(cacheSection.text(), /上一条请求/u);
  assert.match(cacheSection.text(), /下一条请求/u);
  assert.match(cacheSection.text(), /Hermes Agent 本地历史数据库仅记录会话与模型级累计用量/u);
  assert.match(cacheSection.text(), /group\/sol/u);
  assert.match(cacheSection.text(), /deepseek-flash/u);
  assert.match(cacheSection.text(), /90\.0%/u);

  const contextSection = el('context-chart');
  assert.equal(
    contextSection.children.find((child) => child.tagName === 'svg'),
    undefined,
    'should not render an empty SVG context chart when falling back to per-model token breakdown',
  );
  assert.match(contextSection.text(), /Hermes Agent 本地历史数据库不含单轮输入 token 明细/u);
  assert.match(contextSection.text(), /610,000 token/u);
  assert.match(contextSection.text(), /未计费/u);
  assert.match(contextSection.text(), /\$1\.2345/u);
});

test('resumed Hermes sessions omit usage-less hermes-history points from trend charts and show a notice', async () => {
  const history = Array.from({ length: 12 }, (_, idx) => ({
    ...record(`hist-${idx + 1}`, 'hermes-mixed', 'Old history'),
    source: 'hermes-history',
    createdAt: `2026-12-28T10:${String(idx).padStart(2, '0')}:00Z`,
    usage: null,
    cost: null,
  }));
  const live = [
    {
      ...record('live-1', 'hermes-mixed', 'Old history'),
      source: 'hermes-sdk',
      createdAt: '2026-12-29T15:40:00Z',
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 100,
        prompt_tokens_details: { cached_tokens: 0 },
      },
    },
    {
      ...record('live-2', 'hermes-mixed', 'Old history'),
      source: 'hermes-sdk',
      createdAt: '2026-12-29T15:44:00Z',
      usage: {
        prompt_tokens: 1200,
        completion_tokens: 120,
        prompt_tokens_details: { cached_tokens: 1080 },
      },
    },
  ];
  // API returns newest-first.
  const { el } = await page('?session=hermes-mixed', [
    ...live.slice().reverse(),
    ...history.slice().reverse(),
  ]);

  const cacheSection = el('cache-chart');
  const contextSection = el('context-chart');
  assert.equal(countDots(cacheSection), 2, 'only the 2 live turns should be plotted as dots');
  assert.equal(
    countDots(contextSection),
    2,
    'only the 2 live turns should be plotted on context chart',
  );
  assert.match(cacheSection.text(), /2 条可绘制记录（共 14 条）/u);
  assert.match(cacheSection.text(), /已隐藏 12 条不含单轮用量的 Hermes 历史记录/u);
  assert.match(contextSection.text(), /已隐藏 12 条不含单轮用量的 Hermes 历史记录/u);
  // Real session indices (#13, #14) are preserved on the axis/tooltips.
  assert.match(cacheSection.text(), /13\./u);
  assert.match(cacheSection.text(), /14\./u);
  assert.doesNotMatch(el('session-overview').text(), /仅包含所选 pi 分支/u);

  // Pure hermes-history session without agentUsage hides the empty SVG chart and shows a one-line notice.
  const pure = await page(
    '?session=hermes-pure-empty',
    history.map((item) => ({ ...item, sessionId: 'hermes-pure-empty' })).reverse(),
  );
  assert.equal(
    pure.el('cache-chart').children.find((child) => child.tagName === 'svg'),
    undefined,
    'pure unmeasured hermes-history session should not draw an empty SVG',
  );
  assert.match(
    pure.el('cache-chart').text(),
    /12 条 Hermes 历史记录不含单轮用量数据，暂不显示折线图/u,
  );
  assert.equal(
    pure.el('context-chart').children.find((child) => child.tagName === 'svg'),
    undefined,
  );
});
