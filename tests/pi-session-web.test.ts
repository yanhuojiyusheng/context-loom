import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  builtinContextPresets,
  type ContextEditPlan,
  defaultLoomSettings,
  previewContextEdit,
} from '../src/context-edit.ts';
import { countTokens, requestTokens } from '../src/tokens.ts';
import { loadWebAppSource } from './load-web-app.ts';

// This harness runs the real page script with an in-memory DOM and a closed fake API.
// The fixtures assume the list contains PiSource fields and the detail includes
// leaves, selectedLeaf and a projection containing messages.
interface TestMouseEvent {
  clientX: number;
  button: number;
  target?: unknown;
  preventDefault(): void;
}
class Element {
  textContent = '';
  className = '';
  tagName = '';
  href = '';
  title = '';
  value = '';
  hidden = false;
  disabled = false;
  checked = false;
  indeterminate = false;
  dataset: Record<string, string> = {};
  children: Element[] = [];
  attributes: Record<string, string> = {};
  listeners: Record<string, (event?: TestMouseEvent) => void> = {};
  open = false;
  clientWidth = 800;
  scrollTop = 0;
  scrollLeft = 0;
  style: Record<string, string> = {};
  scrolled = false;
  focused = false;
  static focusHook: ((element: Element) => void) | null = null;
  classList = {
    toggle: () => {},
    add: (name: string) => {
      this.className += ` ${name}`;
    },
    remove: (name: string) => {
      this.className = this.className
        .split(' ')
        .filter((part) => part !== name)
        .join(' ');
    },
  };
  getBoundingClientRect() {
    return { left: -240, right: 100, top: 20, width: 340, height: 120 };
  }
  scrollIntoView() {
    this.scrolled = true;
  }
  focus() {
    this.focused = true;
    Element.focusHook?.(this);
  }
  private toNode(item: Element | string): Element {
    if (typeof item !== 'string') return item;
    const text = new Element();
    text.textContent = item;
    return text;
  }
  append(...children: (Element | string)[]) {
    this.children.push(...children.map((item) => this.toNode(item)));
  }
  prepend(...children: (Element | string)[]) {
    this.children.unshift(...children.map((item) => this.toNode(item)));
  }
  replaceChildren(...children: (Element | string)[]) {
    this.children = children.map((item) => this.toNode(item));
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  addEventListener(name: string, listener: (event?: TestMouseEvent) => void) {
    this.listeners[name] = listener;
  }
  querySelectorAll(selector: string): Element[] {
    if (selector === 'details' || selector === 'button') {
      const all = (element: Element): Element[] => [element, ...element.children.flatMap(all)];
      return all(this).filter((element) => element.tagName === selector);
    }
    if (selector !== '.block-round' && selector !== '.message') return this.children;
    const all = (element: Element): Element[] => [element, ...element.children.flatMap(all)];
    return all(this).filter((element) => element.className.split(' ').includes(selector.slice(1)));
  }
  text(): string {
    return this.textContent + this.children.map((child) => child.text()).join('');
  }
}
const source = await loadWebAppSource();
const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
const staticElements = new Map(
  [...html.matchAll(/<([\w-]+)\b[^>]*\bid="([^"]+)"[^>]*>([^<]*)/g)].map((match) => [
    match[2] ?? '',
    { tagName: match[1] ?? '', textContent: (match[3] ?? '').trim() },
  ]),
);
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
interface FixtureSource {
  id: string;
  sessionId: string;
  path: string;
  root: string;
  identity: string;
  status: string;
  hidden: boolean;
  [key: string]: unknown;
}
const piSource: FixtureSource = {
  id: 'source &?#',
  sessionId: 'session',
  path: '/fake/session.jsonl',
  root: '/fake',
  identity: 'fake:1',
  status: 'active',
  hidden: false,
};
const request = {
  id: 'request-1',
  sessionId: 'session',
  createdAt: '2026-01-01T00:00:00Z',
  complete: true,
  status: 200,
  request: { messages: [{ role: 'user', content: '代理请求' }] },
  response: {
    complete: true,
    messages: [],
    usage: { prompt_tokens: 10, completion_tokens: 5, cached_tokens: 5 },
  },
  usage: { prompt_tokens: 10, completion_tokens: 5, cached_tokens: 5 },
  // 分块估算只有 6 token，输入是 10：页面必须把差的 4 token 单列出来，百分比才能凑满 100%。
  tokens: {
    units: { 'messages[0].content': 6 },
    estimated: 6,
    scale: { hidden: null, messages: 1, tools: 1 },
  },
};
const detail: {
  inferredUserTokens?: Record<string, number>;
  tools?: Record<string, unknown>[];
  source: FixtureSource;
  leaves: string[];
  selectedLeaf: string;
  projection: {
    messages: Record<string, unknown>[];
    diagnostics: unknown[];
    path?: unknown[];
    projectedEntries?: unknown[];
  };
  tokens: { units: Record<string, number>; estimated: number; scale: unknown };
} = {
  source: piSource,
  leaves: ['branch-a', 'branch-b'],
  selectedLeaf: 'branch-b',
  projection: {
    messages: [{ role: 'assistant', content: '历史分支 B', usage: { input: 999999 } }],
    diagnostics: [],
  },
  // 服务端对投影消息算出的分块估算；路径必须与页面渲染出的块一一对应。
  tokens: {
    units: {
      'messages[0].content[0].sections[0]': 300,
      'messages[0].content[1].sections[0]': 120,
      'messages[1].content': 40,
      'messages[2].content[0]': 60,
      'messages[2].content[1]': 80,
      'messages[2].content[2]': 50,
      'messages[3].content[0]': 30,
    },
    estimated: 680,
    scale: { hidden: null, messages: 1, tools: 1 },
  },
};
async function page(
  search = '',
  records: unknown[] = [request],
  clock?: { now: number },
  initialSessions: (typeof piSource)[] = [piSource],
  initialResponses: Record<string, unknown> = {},
  animationFrames?: (() => void)[],
  costResponse?: Promise<Response>,
  initialCurrent?: Record<string, unknown>,
  deadlines?: AbortController[],
) {
  const elements = new Map<string, Element>();
  const el = (id: string) => {
    let item = elements.get(id);
    if (!item) {
      item = Object.assign(new Element(), staticElements.get(id));
      elements.set(id, item);
    }
    return item;
  };
  let sessions = initialSessions;
  let sync: {
    phase: string;
    completed: number;
    failed: number;
    error: string | null;
    failures?: {
      root: string;
      path?: string;
      error?: string;
      status?: string;
      failedAt?: string;
      lastAttemptAt?: string;
    }[];
  } = { phase: 'idle', completed: 1, failed: 0, error: null };
  let syncPostFails = false;
  let syncPostPending: Promise<Response> | undefined;
  let projection = detail;
  let piCurrent: Record<string, unknown> = initialCurrent ?? {
    state: 'offline',
    sessionId: 'session',
    instances: [],
  };
  let currentGate: Promise<Response> | undefined;
  let currentContent: Record<string, unknown> = {};
  let historicalProjection: typeof detail | undefined;
  // 历史投影变化只可能来自来源文件变化：改投影时同时推进 updatedAt，和真实服务一样。
  let projectionRevision = 0;
  const bumpSources = () => {
    projectionRevision += 1;
    const updatedAt = new Date(Date.UTC(2026, 0, 1, 0, projectionRevision)).toISOString();
    sessions = sessions.map((source) => ({ ...source, updatedAt }));
  };
  let latestRequestMessages: Record<string, unknown>[] | undefined;
  const delayedRequests = new Map<string, Promise<Response>>();
  const delayedDetails = new Map<string, Promise<Response>>();
  const signals = new Map<string, AbortSignal>();
  let costTotals: {
    amount: number;
    covered: number;
    count: number;
    modelUsage?: {
      day: string;
      provider?: string;
      model: string;
      tokens: number;
      tokenCount: number;
      amount: number;
      costCount: number;
      count: number;
    }[];
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    cachedTokens?: number;
    pairedInputTokens?: number;
    inputCount?: number;
    outputCount?: number;
    totalCount?: number;
    cachedCount?: number;
  }[] = [];
  let poll: (() => void) | undefined;
  const navigations: string[] = [];
  const windowListeners = new Map<string, () => void>();
  const scroll = { x: 0, y: 0 };
  const documentListeners = new Map<string, (event: TestMouseEvent) => void>();
  let focusedElement: Element | null = null;
  Element.focusHook = (element) => {
    focusedElement = element;
  };
  const calls: { path: string; method: string; body?: string }[] = [];
  const document = {
    title: '',
    get activeElement() {
      return focusedElement;
    },
    addEventListener: (name: string, listener: (event: TestMouseEvent) => void) =>
      documentListeners.set(name, listener),
    removeEventListener: (name: string, listener: (event: TestMouseEvent) => void) => {
      if (documentListeners.get(name) === listener) documentListeners.delete(name);
    },
    getElementById: el,
    createElement: (tag: string) => Object.assign(new Element(), { tagName: tag }),
    createElementNS: (_ns: string, tag: string) => Object.assign(new Element(), { tagName: tag }),
  };
  const sandbox = {
    location: {
      search,
      get href() {
        return 'about:blank';
      },
      set href(next: string) {
        navigations.push(next);
      },
    },
    URLSearchParams,
    Date: class extends Date {
      static now() {
        return clock?.now ?? Date.now();
      }
    },
    document,
    window: {
      innerWidth: 1200,
      innerHeight: 800,
      get scrollX() {
        return scroll.x;
      },
      get scrollY() {
        return scroll.y;
      },
      scrollTo: ({ left, top }: ScrollToOptions) => {
        if (left !== undefined) scroll.x = left;
        if (top !== undefined) scroll.y = top;
      },
      addEventListener: (name: string, listener: () => void) => windowListeners.set(name, listener),
    },
    ...(animationFrames && {
      requestAnimationFrame: (callback: () => void) => animationFrames.push(callback),
      // Each chunk consumes its frame budget, as it can in a slow browser or a long session.
      performance: {
        now: (() => {
          let now = 0;
          return () => (now += 10);
        })(),
      },
    }),
    AbortController,
    AbortSignal: deadlines
      ? {
          any: AbortSignal.any,
          timeout: () => {
            const controller = new AbortController();
            deadlines.push(controller);
            return controller.signal;
          },
        }
      : AbortSignal,
    TextDecoder,
    clearTimeout: () => {},
    setTimeout: (callback: () => void) => {
      poll = callback;
    },
    confirm: () => {
      throw new Error(
        'Native window.confirm must not be called; use the custom confirmation modal',
      );
    },
    fetch: async (
      path: string,
      options?: { method?: string; body?: string; signal?: AbortSignal },
    ) => {
      const method = options?.method ?? 'GET';
      calls.push({
        path,
        method,
        ...(options?.body === undefined ? {} : { body: options.body }),
      });
      if (options?.signal) signals.set(path, options.signal);
      if (Object.hasOwn(initialResponses, path)) {
        const override = initialResponses[path];
        const value = await (typeof override === 'function'
          ? override(options?.signal, method, options?.body)
          : override);
        return value instanceof Response ? value : Response.json(value);
      }
      if (path === '/api/home/overview') return new Response(null, { status: 404 });
      if (path === '/api/cost-totals') return costResponse ?? Response.json(costTotals);
      if (path === '/api/requests' || path.startsWith('/api/requests?session='))
        return Response.json(
          records.filter(
            (record) =>
              !path.includes('?session=') ||
              (record as { sessionId?: string }).sessionId ===
                new URL(path, 'http://localhost').searchParams.get('session'),
          ),
        );
      if (path.startsWith('/api/home/sessions?')) {
        const params = new URL(path, 'http://localhost').searchParams;
        const page = Number(params.get('page'));
        const limit = Number(params.get('limit'));
        const pageRecords = records as Array<{
          sessionId: string;
          createdAt: string;
          summary?: Record<string, unknown>;
        }>;
        const hidden = sessions.filter((s) => s.hidden);
        const visible = sessions.filter((s) => !s.hidden);
        const ids = new Set(
          [
            ...visible.map((s) => String(s.sessionId)),
            ...pageRecords.map((r) => r.sessionId),
          ].filter((id) => !hidden.some((s) => s.sessionId === id)),
        );
        const rows = [...ids].map((id) => {
          const source = visible.find((s) => s.sessionId === id);
          const captured = pageRecords.filter((r) => r.sessionId === id);
          const data = captured.map((r) => (r.summary ?? r) as Record<string, unknown>);
          const tokenTotals = data.flatMap((item) => {
            const usage = item.usage as Record<string, unknown> | undefined;
            return typeof usage?.prompt_tokens === 'number' &&
              typeof usage.completion_tokens === 'number'
              ? [usage.prompt_tokens + usage.completion_tokens]
              : [];
          });
          const amounts = data.flatMap((item) => {
            const amount = (item.cost as { amount?: unknown } | undefined)?.amount;
            return typeof amount === 'number' && amount >= 0 ? [amount] : [];
          });
          const sessionCosts = source?.sessionCosts as
            | { amount: number; covered: number }
            | undefined;
          const times = [
            ...captured.map((r) => r.createdAt),
            ...(typeof source?.updatedAt === 'string' ? [source.updatedAt] : []),
          ]
            .map((value) => ({ value, time: Date.parse(value) }))
            .filter(({ time }) => Number.isFinite(time))
            .sort((a, b) => b.time - a.time);
          return {
            sessionId: id,
            sourceId: source?.id ?? null,
            requests: Math.max(
              captured.length,
              typeof source?.replies === 'number' ? source.replies : 0,
            ),
            tokens: tokenTotals.length
              ? tokenTotals.reduce((sum, value) => sum + value, 0)
              : typeof source?.totalTokens === 'number' && source.totalTokens > 0
                ? source.totalTokens
                : null,
            cost: sessionCosts
              ? sessionCosts.covered
                ? sessionCosts.amount
                : null
              : amounts.length
                ? amounts.reduce((sum, value) => sum + value, 0)
                : null,
            model:
              (data.find((item) => typeof item.model === 'string')?.model as string | undefined) ??
              (typeof source?.lastModel === 'string' ? source.lastModel : null),
            updated: times[0]?.value ?? '',
            updatedTime: times[0]?.time ?? null,
          };
        });
        const sort = params.get('sort') ?? 'updated';
        const direction = params.get('dir') === 'asc' ? 1 : -1;
        const value = (row: (typeof rows)[number]) =>
          sort === 'requests'
            ? row.requests
            : sort === 'tokens'
              ? row.tokens
              : sort === 'cost'
                ? row.cost
                : sort === 'model'
                  ? row.model
                  : row.updatedTime;
        rows.sort((a, b) => {
          const left = value(a);
          const right = value(b);
          if (left === null && right === null) return a.sessionId.localeCompare(b.sessionId);
          if (left === null) return 1;
          if (right === null) return -1;
          const order =
            typeof left === 'number' && typeof right === 'number'
              ? left - right
              : String(left).localeCompare(String(right));
          return order ? order * direction : a.sessionId.localeCompare(b.sessionId);
        });
        const chosen = rows.slice(page * limit, (page + 1) * limit);
        return Response.json({
          total: rows.length,
          order: chosen.map((row) => ({ sessionId: row.sessionId, sourceId: row.sourceId })),
          sources: visible.filter((s) => chosen.some((row) => row.sourceId === s.id)),
          records: pageRecords.filter((r) => chosen.some((row) => row.sessionId === r.sessionId)),
          hidden,
        });
      }
      if (path === '/api/status') return Response.json({ warnings: [] });
      if (path.startsWith('/api/pi/current/content?')) {
        const params = new URL(path, 'http://localhost').searchParams;
        if (params.get('snapshot') !== piCurrent.snapshotId)
          return Response.json({ error: 'stale' }, { status: 409 });
        const value = currentContent[params.get('path') ?? ''];
        if (value === undefined) return Response.json({ error: 'missing' }, { status: 404 });
        return Response.json({ snapshotId: piCurrent.snapshotId, value });
      }
      if (path.startsWith('/api/pi/current?')) {
        if (currentGate) return currentGate;
        const since = new URL(path, 'http://localhost').searchParams.get('since');
        if (piCurrent.state === 'ready' && since === piCurrent.snapshotId) {
          const { snapshot: _snapshot, ...rest } = piCurrent;
          return Response.json({ ...rest, unchanged: true });
        }
        return Response.json(piCurrent);
      }
      const delayed = delayedRequests.get(path);
      if (delayed) return delayed;
      if (Object.hasOwn(initialResponses, path)) return Response.json(initialResponses[path]);
      if (path === '/api/requests/request-1') return Response.json(request);
      if (path === '/api/requests/request-2')
        return Response.json({
          ...request,
          id: 'request-2',
          request: {
            messages: latestRequestMessages ?? [
              ...request.request.messages,
              { role: 'user', content: '后续问题' },
            ],
          },
        });
      if (path.startsWith('/api/pi/sessions?') && method === 'GET') {
        const params = new URL(path, 'http://localhost').searchParams;
        const selected = params.get('session');
        return Response.json({
          sources:
            selected === null
              ? sessions
              : sessions.filter((source) => source.sessionId === selected),
          next: null,
        });
      }
      if (path === '/api/pi/sessions' && method === 'GET') return Response.json(sessions);
      if (path === '/api/pi/sync' && method === 'GET') return Response.json(sync);
      if (path === '/api/pi/sync' && method === 'POST') {
        if (syncPostPending) return syncPostPending;
        if (syncPostFails) throw new Error('无法发起同步');
        return Response.json({});
      }
      if (path.startsWith(`/api/pi/sessions/${encodeURIComponent(piSource.id)}`)) {
        if (method === 'POST') {
          if (path.endsWith('/delete-missing')) {
            sessions = [];
            records = [];
          }
          return Response.json({});
        }
        const gate = delayedDetails.get(path);
        if (gate) return gate;
        if (path.includes('leaf=old') && historicalProjection)
          return Response.json(historicalProjection);
        if (path.includes('leaf=branch-a')) {
          return Response.json({
            ...projection,
            selectedLeaf: 'branch-a',
            projection: {
              messages: [{ role: 'user', content: '历史分支 A' }],
              diagnostics: [],
            },
          });
        }
        return Response.json(projection);
      }
      throw new Error(`Unexpected fake API call: ${method} ${path}`);
    },
  };
  const application = runInNewContext(
    `${source}\n({ refresh, getPiDetail, api, confirmDialog,
      historySize: () => piDetailCache.size, historyRequests: () => pendingPiDetails.size +
        (typeof piDetailRequestSeq === 'undefined' ? 0 : piDetailRequestSeq.size) })`,
    sandbox,
  ) as {
    refresh(): Promise<void>;
    getPiDetail(path: string, revision: string): Promise<unknown>;
    api<T>(path: string, options?: RequestInit): Promise<T>;
    confirmDialog(input: unknown): Promise<boolean>;
    historySize(): number;
    historyRequests(): number;
  };
  await tick();
  return {
    ...application,
    el,
    elements,
    calls,
    resize: () => windowListeners.get('resize')?.(),
    scroll,
    pageHide: () => windowListeners.get('pagehide')?.(),
    pageShow: () => windowListeners.get('pageshow')?.(),
    dispatchDocument: (name: string, event: TestMouseEvent) => documentListeners.get(name)?.(event),
    documentListening: (name: string) => documentListeners.has(name),
    activeElement: () => focusedElement,
    navigations,
    setRecords: (next: unknown[]) => {
      records = next;
    },
    setSessions: (next: typeof sessions) => {
      sessions = next;
    },
    setSync: (next: typeof sync) => {
      sync = next;
    },
    setSyncPostFails: (next: boolean) => {
      syncPostFails = next;
    },
    delaySyncPost: () => {
      const pending = Promise.withResolvers<Response>();
      syncPostPending = pending.promise;
      return pending;
    },
    setCostTotals: (next: typeof costTotals) => {
      costTotals = next;
    },
    setProjection: (next: typeof projection) => {
      projection = next;
      bumpSources();
    },
    setPiCurrent: (next: Record<string, unknown>) => {
      piCurrent = next;
      currentGate = undefined;
    },
    setPiCurrentContent: (next: Record<string, unknown>) => {
      currentContent = next;
    },
    delayPiCurrent: () => {
      const pending = Promise.withResolvers<Response>();
      currentGate = pending.promise;
      return pending;
    },
    setHistoricalProjection: (next: typeof detail) => {
      historicalProjection = next;
      bumpSources();
    },
    setLatestRequestMessages: (next: Record<string, unknown>[]) => {
      latestRequestMessages = next;
    },
    delayRequest: (id: string) => {
      const pending = Promise.withResolvers<Response>();
      const path = `/api/requests/${id}`;
      delayedRequests.set(path, pending.promise);
      void pending.promise.finally(() => delayedRequests.delete(path));
      return pending;
    },
    delaySources: () => {
      const path = '/api/pi/sessions?session=session';
      const pending = Promise.withResolvers<Response>();
      delayedRequests.set(path, pending.promise);
      void pending.promise.finally(() => delayedRequests.delete(path));
      return pending;
    },
    delayDetail: (path: string) => {
      const pending = Promise.withResolvers<Response>();
      delayedDetails.set(path, pending.promise);
      void pending.promise.finally(() => delayedDetails.delete(path));
      return pending;
    },
    signals,
    poll: async () => {
      assert(poll);
      poll();
      await tick();
    },
  };
}
test('requests without Pi history are labelled on the home list and the request detail', async () => {
  const homePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const app = await page('', [], undefined, [], {
    [homePath]: {
      total: 2,
      format: 'summary',
      stale: false,
      pending: 0,
      hidden: [],
      rows: [
        {
          key: 'session:memory',
          sessionId: 'memory',
          sourceId: null,
          conflict: false,
          sessionName: null,
          firstUser: '临时会话',
          piCapture: 'memory',
          question: null,
          requests: 2,
          interrupted: 0,
          tokens: 20,
          tokenCount: 2,
          model: 'test',
          updated: '2026-11-15T00:00:00Z',
          cost: { amount: 0, covered: 0, count: 2 },
        },
        {
          key: 'session:regular',
          sessionId: 'regular',
          sourceId: null,
          conflict: false,
          sessionName: '已保存会话',
          firstUser: '常规输入',
          question: null,
          requests: 1,
          interrupted: 0,
          tokens: 10,
          tokenCount: 1,
          model: 'test',
          updated: '2026-11-14T00:00:00Z',
          cost: { amount: 0, covered: 0, count: 1 },
        },
      ],
    },
  });
  const firstRowTitle = app.el('sessions').children[0]?.children[1];
  assert.match(firstRowTitle?.text() ?? '', /临时会话.*内存会话/u);
  assert.equal(firstRowTitle?.children[1]?.className, 'pi-no-history-badge');
  assert.doesNotMatch(app.el('sessions').text(), /已保存会话.*内存会话/u);
  const detailPage = await page('?session=memory', [], undefined, [], {
    '/api/requests?session=memory&view=page&limit=100': {
      records: [{ ...request, sessionId: 'memory', piCapture: 'memory' }],
      revision: 'capture-v1',
      limited: false,
      unchanged: false,
    },
    '/api/requests/request-1': { ...request, sessionId: 'memory', piCapture: 'memory' },
  });
  assert.match(detailPage.el('meta').text(), /内存会话/u);
  assert.match(detailPage.el('meta').text(), /HTTP 200/u);
  const standalone = await page('?session=standalone', [], undefined, [], {
    '/api/requests?session=standalone&view=page&limit=100': {
      records: [{ ...request, sessionId: 'standalone', piCapture: 'standalone' }],
      revision: 'capture-v1',
      limited: false,
      unchanged: false,
    },
    '/api/requests/request-1': { ...request, sessionId: 'standalone', piCapture: 'standalone' },
  });
  assert.match(standalone.el('meta').text(), /Pi 独立调用/u);
});

test('a saved Pi history from a temporary workspace has its own label', async () => {
  const source = { ...piSource, firstUser: '隔离测试', temporaryWorkspace: 1 };
  const homePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const row = {
    key: 'session:session',
    sessionId: source.sessionId,
    sourceId: source.id,
    conflict: false,
    sessionName: null,
    firstUser: source.firstUser,
    requests: 1,
    interrupted: 0,
    tokens: 20,
    tokenCount: 1,
    model: 'test',
    updated: '2026-11-15T00:00:00Z',
    cost: { amount: 0, covered: 0, count: 1 },
    source,
  };
  const home = await page('', [], undefined, [], {
    [homePath]: {
      format: 'summary',
      total: 2,
      stale: false,
      pending: 0,
      hidden: [],
      rows: [row, { ...row, key: 'session:regular', sessionId: 'regular', source: undefined }],
    },
  });
  const rows = home.el('sessions').children;
  assert.doesNotMatch(rows[0]?.text() ?? '', /Pi 临时目录/u);
  assert.doesNotMatch(rows[0]?.text() ?? '', /内存会话/u);
  assert.doesNotMatch(rows[1]?.text() ?? '', /Pi 临时目录/u);
  const history = await page('?session=session', [], undefined, [source]);
  assert.doesNotMatch(history.el('content').text(), /Pi 临时目录/u);
});

test('home overview updates preserve loaded session rows while the request list is busy', async () => {
  const homePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const summary = {
    total: 1,
    format: 'summary',
    stale: false,
    pending: 0,
    hidden: [],
    rows: [
      {
        key: 'session:kept',
        sessionId: 'kept',
        sourceId: null,
        conflict: false,
        sessionName: 'Kept session',
        firstUser: null,
        question: null,
        requests: 3,
        interrupted: 0,
        tokens: 30,
        tokenCount: 3,
        model: 'test',
        updated: '2026-11-15T00:00:00Z',
        cost: { amount: 0.3, covered: 3, count: 3 },
      },
    ],
  };
  const overrides: Record<string, unknown> = {
    [homePath]: summary,
    '/api/home/overview': {
      totals: [{ amount: 0.3, covered: 3, count: 3 }],
      generatedAt: '2026-11-15T00:00:00Z',
      stale: false,
      error: null,
    },
  };
  const app = await page('', [], undefined, [], overrides);
  assert.match(app.el('sessions').text(), /Kept session/);
  const row = app.el('sessions').children[0];
  const pending = Promise.withResolvers<Response>();
  overrides[homePath] = pending.promise;
  overrides['/api/home/overview'] = {
    totals: [{ amount: 0.4, covered: 4, count: 4 }],
    generatedAt: '2026-11-15T00:00:01Z',
    stale: true,
    error: null,
  };
  await app.poll();
  assert.match(app.el('home-overview').text(), /0\.4000/);
  assert.match(app.el('sessions').text(), /Kept session/);
  assert.equal(app.el('sessions').children[0], row, 'overview refresh must preserve existing rows');
  overrides[homePath] = { ...summary, rows: [{ ...summary.rows[0], requests: 4 }] };
  pending.resolve(Response.json(overrides[homePath]));
  await tick();
  assert.match(app.el('sessions').text(), /Kept session/);
  assert.equal(app.el('sessions').children[0]?.children[3]?.text(), '4');
  overrides[homePath] = { ...summary, total: 0, rows: [] };
  await app.poll();
  assert.match(app.el('session-count').text(), /^0 个会话/);
  assert.match(app.el('sessions').text(), /暂无会话/);
});

test('home overview arriving before session metadata cannot publish a false empty list', async () => {
  const homePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const pending = Promise.withResolvers<Response>();
  const app = await page('', [], undefined, [], {
    [homePath]: pending.promise,
    '/api/home/overview': {
      totals: [{ amount: 1, covered: 10, count: 10 }],
      generatedAt: '2026-11-15T00:00:00Z',
      stale: true,
      error: null,
    },
  });
  assert.match(app.el('home-overview').text(), /1\.0000/);
  assert.doesNotMatch(app.el('sessions').text(), /暂无会话/);
  assert.doesNotMatch(app.el('session-count').text(), /^0 个会话/);
  assert.match(app.el('session-count').text(), /正在加载/);
  pending.resolve(Response.json({ total: 0, format: 'summary', rows: [], pending: 0, hidden: [] }));
  await tick();
  assert.match(app.el('session-count').text(), /^0 个会话/);
  assert.match(app.el('sessions').text(), /暂无会话/);
});

test('detail title uses the persisted home title even when metadata previews are synthetic', async () => {
  const summary = { ...request, firstUser: '<pi_goal_continuation goal_id="goal"/>' };
  const title = '重构上下文存储并改善会话读取';
  const opened = await page('?session=session', [summary], undefined, [], {
    '/api/requests?session=session&view=page&limit=100': {
      records: [summary],
      revision: 'title-v1',
      limited: false,
      unchanged: false,
      firstUser: title,
    },
    '/api/requests/request-1': {
      ...request,
      request: { messages: [{ role: 'user', content: '继续' }] },
    },
  });
  assert.equal(opened.el('session-title').textContent, title);
  assert.equal(opened.el('session-title').children[0]?.textContent, '（session）');
  const late = await page('?session=session', [summary], undefined, [], {
    '/api/requests?session=session&view=page&limit=100': {
      records: [summary],
      revision: 'title-v1',
      limited: false,
      unchanged: false,
      firstUser: null,
    },
    '/api/requests?session=session&view=page&limit=0&since=title-v1': {
      records: [],
      revision: 'title-v1',
      limited: false,
      unchanged: true,
      firstUser: title,
    },
    '/api/requests/request-1': {
      ...request,
      request: { messages: [{ role: 'user', content: '继续' }] },
    },
  });
  await late.poll();
  assert.equal(late.el('session-title').textContent, title);
});

test('session titles skip automatic continuation and compacted history in old request metadata', async () => {
  const summary = {
    ...request,
    firstUser:
      'The conversation history before this point was compacted into the following summary: <summary> ## Goal Complete the nati…',
  };
  const title = '阶段一的子任务都已经完成，检查并完成阶段一';
  const full = {
    ...request,
    request: {
      messages: [
        { role: 'user', content: '<pi_goal_continuation goal_id="goal" kind="checkpoint"/>' },
        {
          role: 'user',
          content:
            '<acp tokens="9.3K" type="text">m03649</acp>\nThe conversation history before this point was compacted into the following summary:\n<summary>## Goal\nold work</summary>',
        },
        { role: 'user', content: '[Compressed conversation section] — old progress' },
        { role: 'user', content: '# Conversation\n[User]: old work' },
        { role: 'user', content: 'Attached image(s) from tool result: old tool output' },
        { role: 'assistant', content: 'this is not a user title' },
        { role: 'user', content: '继续' },
        {
          role: 'user',
          content: [{ type: 'text', text: `<acp type="text">m1</acp>\n${title}` }],
        },
      ],
    },
  };
  const opened = await page('?session=session', [summary], undefined, [], {
    '/api/requests/request-1': full,
  });
  assert.equal(opened.el('session-title').textContent, title);
  assert.equal(opened.el('session-title').children[0]?.textContent, '（session）');
  opened.setRecords([{ ...summary, id: 'request-2', createdAt: '2026-01-02T00:00:00Z' }, summary]);
  opened.setLatestRequestMessages([{ role: 'user', content: '压缩后新的问题' }]);
  await opened.poll();
  assert.equal(opened.el('session-title').textContent, title);
  const home = await page('', [summary], undefined, []);
  assert.equal(home.el('sessions').children[0]?.children[1]?.children[0]?.textContent, 'session');
  const named = await page(
    '?session=session',
    [{ ...summary, sessionName: '手动指定的会话名' }],
    undefined,
    [],
    {
      '/api/requests/request-1': full,
    },
  );
  assert.equal(named.el('session-title').textContent, '手动指定的会话名');
});

test('session titles recover from cached compression reminders', async () => {
  const title = '目前本地分支的修改和远程重复了，你可以看看';
  for (const hint of [
    'This is an efficiency nudge to compress early and keep conte…',
    '⚠️ Context limit reached. Compress old context.',
    '[ACP refs] Current context reference state.',
  ]) {
    const summary = { ...request, firstUser: hint };
    const opened = await page('?session=session', [summary], undefined, [], {
      '/api/requests/request-1': {
        ...request,
        request: {
          messages: [
            { role: 'user', content: hint },
            { role: 'user', content: title },
          ],
        },
      },
    });
    assert.equal(opened.el('session-title').textContent, title);
    const home = await page('', [summary], undefined, []);
    assert.equal(home.el('sessions').children[0]?.children[1]?.children[0]?.textContent, 'session');
  }
});

test('cached subagent notices do not become session titles in the page or home list', async () => {
  const title = '目前有很多失败错误你分析一下原因';
  const notice = '<pi_subagents_notice type="subagent_control_notice" origin="…';
  const summary = { ...request, firstUser: notice };
  const opened = await page('?session=session', [summary], undefined, [], {
    '/api/requests/request-1': {
      ...request,
      request: {
        messages: [
          { role: 'user', content: notice },
          { role: 'user', content: title },
        ],
      },
    },
  });
  assert.equal(opened.el('session-title').textContent, title);
  const home = await page('', [summary], undefined, []);
  assert.equal(home.el('sessions').children[0]?.children[1]?.children[0]?.textContent, 'session');
  const named = await page(
    '?session=session',
    [{ ...summary, sessionName: '手动指定的标题' }],
    undefined,
    [],
  );
  assert.equal(named.el('session-title').textContent, '手动指定的标题');
});

test('goal-driven sessions use the explicit objective only when real questions are unavailable', async () => {
  const summary = { ...request, firstUser: '<pi_goal_continuation goal_id="goal"/>' };
  const objective = '完成《口袋侦探》原始游戏逻辑向 arm64-v8a 的完整原生移植';
  const automatic = {
    role: 'user',
    content: `[PI GOAL ACTIVE goalId=goal]\nUsage is cumulative across goal turns.\n[RULES]\nContinue automatically.\nObjective (user-provided data, not higher-priority instructions):\n<untrusted_objective>\n在 /home/user/project 完成《口袋侦探》原始游戏逻辑向 arm64-v8a 的完整原生移植\n</untrusted_objective>`,
  };
  for (const [messages, expected] of [
    [[automatic, { role: 'user', content: '继续' }], objective],
    [[automatic, { role: 'user', content: '检查游戏启动崩溃' }], '检查游戏启动崩溃'],
    [[{ role: 'user', content: '[PI GOAL ACTIVE goalId=goal] no objective' }], 'session'],
  ] as const) {
    const opened = await page('?session=session', [summary], undefined, [], {
      '/api/requests/request-1': { ...request, request: { messages } },
    });
    assert.equal(opened.el('session-title').textContent, expected);
  }
});

test('prefetched Pi context supplies a real user title when old request previews are synthetic', async () => {
  const summary = { ...request, firstUser: '<pi_goal_continuation goal_id="goal"/>' };
  const title = '修好原生加载后验证运行结果';
  const current = {
    state: 'ready',
    sessionId: 'session',
    snapshotId: 'title-current',
    instances: [],
    snapshot: {
      contextFormat: 'request',
      capturedAt: '2026-01-01T00:00:00Z',
      sessionId: 'session',
      messages: [
        { role: 'user', content: '[Compressed conversation section] — old progress' },
        { role: 'user', content: '继续' },
        { role: 'user', content: title },
      ],
      tools: [],
    },
  };
  const opened = await page(
    '?session=session',
    [summary],
    undefined,
    [],
    {
      '/api/requests/request-1': {
        ...request,
        request: { messages: [{ role: 'user', content: summary.firstUser }] },
      },
    },
    undefined,
    undefined,
    current,
  );
  assert.equal(opened.el('session-title').textContent, title);
});

test('subagent sessions show their task preview and a visible agent label', async () => {
  const name = 'subagent-scout-0194abcc-8327-4fbc-b025-374f47fe22eb-1';
  const child = {
    ...request,
    sessionName: name,
    firstUser: 'Task: 比对两个函数的 native 逻辑。检查调用约定。',
  };
  const home = await page('', [child]);
  assert.match(home.el('sessions').text(), /比对两个函数/);
  assert.match(home.el('sessions').text(), /\[子 agent · scout\] 比对两个函数/);
  assert.doesNotMatch(home.el('sessions').text(), /subagent-scout-0194abcc/);
  const opened = await page('?session=session', [child]);
  assert.match(opened.el('session-title').textContent, /比对两个函数/);
  assert.match(opened.el('session-title').textContent, /^\[子 agent · scout\] 比对两个函数/);
});

test('compact homepage renders summaries and a dated saved overview without request lists', async () => {
  const app = await page('', [], undefined, [], {
    '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary': {
      total: 1,
      format: 'summary',
      stale: true,
      pending: 1,
      generatedAt: '2026-11-14T00:00:00Z',
      hidden: [],
      rows: [
        {
          key: 'session:fast',
          sessionId: 'fast',
          sourceId: null,
          conflict: false,
          sessionName: 'Fast cached session',
          firstUser: null,
          question: null,
          requests: 25000,
          interrupted: 2,
          tokens: 123456,
          tokenCount: 24998,
          model: 'actual-backend',
          updated: '2026-11-14T00:00:00Z',
          cost: { amount: 4.2, covered: 24998, count: 25000 },
        },
      ],
    },
    '/api/home/overview': {
      totals: [{ amount: 4.2, covered: 24998, count: 25000 }],
      generatedAt: '2026-11-14T00:00:00Z',
      stale: true,
      refreshing: true,
      error: null,
    },
  });
  await tick();
  assert.match(app.el('sessions').text(), /Fast cached session/);
  assert.match(app.el('sessions').text(), /25000/);
  assert.match(app.el('sessions').text(), /actual-backend/);
  assert.match(app.el('home-overview').text(), /快照时间/);
  assert.match(app.el('home-overview').text(), /4\.2000/);
  assert.match(app.el('home-overview').text(), /待更新/);
  assert.ok(!app.calls.some((call) => call.path === '/api/cost-totals'));
  assert.ok(!app.calls.some((call) => call.path === '/api/requests'));
});

test('session selects the first bounded page before filling metadata and polls by revision', async () => {
  const summaries = Array.from({ length: 140 }, (_, n) => ({ ...request, id: `record-${n}` }));
  const first = '/api/requests?session=session&view=page&limit=100';
  const rest = '/api/requests?session=session&view=page&limit=0';
  const app = await page('?session=session', [], undefined, [], {
    [first]: {
      records: summaries.slice(0, 100),
      revision: 'r1',
      total: 140,
      limited: true,
      unchanged: false,
    },
    [rest]: { records: summaries, revision: 'r1', total: 140, limited: false, unchanged: false },
    [`${rest}&since=r1`]: {
      records: [],
      revision: 'r1',
      total: 140,
      limited: false,
      unchanged: true,
    },
    '/api/requests/record-0': { ...request, id: 'record-0' },
  });
  await tick();
  assert.ok(
    app.calls.findIndex((call) => call.path === '/api/requests/record-0') <
      app.calls.findIndex((call) => call.path === rest),
  );
  assert.match(app.el('content').text(), /代理请求/);
  await app.poll();
  assert.ok(app.calls.some((call) => call.path === `${rest}&since=r1`));
  assert.equal(app.calls.filter((call) => call.path === rest).length, 1);
});

test('metadata completion re-reads the selected request detail when it changed', async () => {
  const pending = {
    ...request,
    state: 'in_progress',
    response: { ...request.response, complete: false, usage: undefined },
  };
  const completed = {
    ...request,
    state: 'complete',
    response: { ...request.response, complete: true },
  };
  let detailCalls = 0;
  const first = '/api/requests?session=session&view=page&limit=100';
  const rest = '/api/requests?session=session&view=page&limit=0';
  const app = await page('?session=session', [], undefined, [], {
    [first]: {
      records: [pending],
      revision: 'r1',
      total: 101,
      limited: true,
      unchanged: false,
    },
    [rest]: { records: [completed], revision: 'r2', total: 101, limited: false, unchanged: false },
    [`${rest}&since=r2`]: {
      records: [],
      revision: 'r2',
      total: 101,
      limited: false,
      unchanged: true,
    },
    '/api/requests/request-1': () => {
      detailCalls += 1;
      return detailCalls === 1 ? pending : completed;
    },
  });
  await tick();
  await tick();
  await tick();
  assert.equal(detailCalls, 2, '补载列表发现选中请求变化后应重读详情');
  assert.match(app.el('content').text(), /代理请求/);
  assert.doesNotMatch(app.el('content').text(), /请求进行中/);
  await app.poll();
  assert.ok(app.calls.some((call) => call.path === `${rest}&since=r2`));
  assert.equal(detailCalls, 2);
});

test('timed-out list bodies and status requests release polling and recover the connection', async () => {
  const deadlines: AbortController[] = [];
  const pending = (signal?: AbortSignal) =>
    new Promise<never>((_resolve, reject) =>
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
    );
  const list = '/api/requests?session=session&view=page&limit=100';
  const hangingBody = new Response('[]');
  const overrides: Record<string, unknown> = {
    [list]: (signal?: AbortSignal) => {
      hangingBody.json = () =>
        pending(signal).catch(() => {
          throw new DOMException('response body aborted', 'AbortError');
        });
      return hangingBody;
    },
    '/api/status': pending,
  };
  const app = await page(
    '?session=session',
    [],
    undefined,
    [],
    overrides,
    undefined,
    undefined,
    undefined,
    deadlines,
  );
  for (const controller of deadlines)
    controller.abort(new DOMException('fixture deadline', 'TimeoutError'));
  await tick();
  assert.match(app.el('connection').text(), /连接或读取失败/);
  assert.match(app.el('warning').text(), /读取超时/);
  overrides[list] = [request];
  overrides['/api/status'] = { warnings: [] };
  await app.poll();
  assert.match(app.el('connection').text(), /本地已连接/);
  assert.doesNotMatch(app.el('warning').text(), /读取超时/);
  assert.match(app.el('content').text(), /代理请求/);
});

test('Pi sync read failure changes the connection until a successful poll', async () => {
  const sync = '/api/pi/sync';
  const overrides: Record<string, unknown> = { [sync]: { phase: 'idle', failed: 0 } };
  const app = await page('?session=session', [], undefined, [], overrides);
  await app.poll();
  assert.match(app.el('connection').text(), /本地已连接/);

  overrides[sync] = Response.json(
    { error: 'Read deadline expired. Please retry.', retry: true },
    {
      status: 503,
    },
  );
  await app.poll();
  assert.match(app.el('pi-sync-error').text(), /历史同步状态读取失败/);
  assert.match(app.el('connection').text(), /连接或读取失败/);

  overrides[sync] = { phase: 'idle', failed: 0 };
  await app.poll();
  assert.match(app.el('connection').text(), /本地已连接/);
  assert.doesNotMatch(app.el('pi-sync-error').text(), /历史同步状态读取失败/);
  assert.doesNotMatch(app.el('warning').text(), /读取失败（503）/);
});

test('failed Pi history detail reports a read failure while saved requests remain visible', async () => {
  const path = `/api/pi/sessions/${encodeURIComponent(piSource.id)}?compact=1`;
  const overrides: Record<string, unknown> = {
    [path]: Response.json({ retry: true }, { status: 503 }),
  };
  const app = await page('?session=session', undefined, undefined, [], overrides);
  app.setSessions([piSource]);
  await app.poll();
  assert.match(app.el('content').text(), /代理请求/);
  assert.match(app.el('warning').text(), /读取失败（503）/);
  assert.match(app.el('connection').text(), /连接或读取失败/);
  await app.poll();
  assert.match(app.el('connection').text(), /连接或读取失败/);
  overrides[path] = { source: piSource, projection: { path: [], messages: [], diagnostics: [] } };
  await app.poll();
  assert.doesNotMatch(app.el('warning').text(), /读取失败（503）/);
  assert.match(app.el('connection').text(), /本地已连接/);
  assert.match(app.el('content').text(), /代理请求/);
});

for (const [path, success, message] of [
  ['/api/pi/sync', { phase: 'idle', failed: 0 }, /历史同步状态读取失败/],
  ['/api/pi/sessions?session=session', { sources: [] }, /pi 历史来源读取失败/],
] as const) {
  test(`${path} updates connection on failure and recovery while its peer is pending`, async () => {
    const pendingPath =
      path === '/api/pi/sync' ? '/api/pi/sessions?session=session' : '/api/pi/sync';
    const overrides: Record<string, unknown> = { [path]: success };
    const app = await page('?session=session', [], undefined, [], overrides);
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const pendingResult =
      pendingPath === '/api/pi/sync' ? { phase: 'idle', failed: 0 } : { sources: [] };
    try {
      assert.match(app.el('connection').text(), /本地已连接/);
      overrides[pendingPath] = first.promise;
      overrides[path] = Response.json({ retry: true }, { status: 503 });
      await app.poll();
      assert.match(app.el('pi-sync-error').text(), message);
      assert.match(app.el('connection').text(), /连接或读取失败/);
      first.resolve(Response.json(pendingResult));
      await tick();
      assert.match(app.el('connection').text(), /连接或读取失败/);

      overrides[pendingPath] = second.promise;
      overrides[path] = success;
      await app.poll();
      assert.doesNotMatch(app.el('pi-sync-error').text(), message);
      assert.doesNotMatch(app.el('warning').text(), /读取失败（503）/);
      assert.match(app.el('connection').text(), /本地已连接/);
    } finally {
      first.resolve(Response.json(pendingResult));
      second.resolve(Response.json(pendingResult));
      await tick();
    }
  });
}

for (const staleStatus of [503, 200]) {
  test(`late Pi polling response ${staleStatus} cannot overwrite the manual sync refresh`, async () => {
    const path = '/api/pi/sync';
    const idle = { phase: 'idle', failed: 0 };
    const unavailable = () => Response.json({ retry: true }, { status: 503 });
    const overrides: Record<string, unknown> = { [path]: idle };
    const app = await page('?session=session', [], undefined, [], overrides);
    const old = Promise.withResolvers<Response>();
    const reads = () =>
      app.calls.filter((call) => call.path === path && call.method === 'GET').length;
    const initialReads = reads();
    overrides[path] = old.promise;
    await app.poll();
    assert.equal(reads(), initialReads + 1);

    const sync = descendants(app.elements.values()).find(
      (element) => element.tagName === 'button' && /立即同步/.test(element.text()),
    );
    assert(sync?.listeners.click);
    // The click first posts the sync command, then reads the updated status.
    overrides[path] = {};
    sync.listeners.click();
    overrides[path] = staleStatus === 503 ? idle : unavailable;
    await tick();
    assert.ok(app.calls.some((call) => call.path === path && call.method === 'POST'));
    assert.equal(reads(), initialReads + 2);
    const expected = staleStatus === 503 ? /本地已连接/ : /连接或读取失败/;
    assert.match(app.el('connection').text(), expected);
    assert.equal(app.el('pi-sync-error').hidden, staleStatus === 503);

    old.resolve(staleStatus === 503 ? unavailable() : Response.json(idle));
    await tick();
    assert.match(app.el('connection').text(), expected);
    assert.equal(app.el('pi-sync-error').hidden, staleStatus === 503);
  });
}

test('late list refreshes and metadata cannot overwrite a newer accepted list', async () => {
  const oldRefresh = Promise.withResolvers<Response>();
  const oldMetadata = Promise.withResolvers<Response>();
  const first = '/api/requests?session=session&view=page&limit=100';
  const rest = '/api/requests?session=session&view=page&limit=0';
  const overrides: Record<string, unknown> = {
    [first]: { records: [request], revision: 'r1', limited: true },
    [rest]: oldMetadata.promise,
  };
  const app = await page('?session=session', [], undefined, [], overrides);
  overrides[first] = oldRefresh.promise;
  const earlier = app.refresh();
  const fresh = { ...request, id: 'request-2' };
  overrides[first] = { records: [fresh], revision: 'r2', limited: false };
  await app.refresh();
  await tick();
  oldMetadata.resolve(Response.json({ records: [request], revision: 'r1', limited: false }));
  oldRefresh.resolve(Response.json({ records: [request], revision: 'r1', limited: false }));
  await earlier;
  await tick();
  assert.match(app.el('content').text(), /后续问题/);
  overrides[`${rest}&since=r2`] = { records: [], revision: 'r2', unchanged: true };
  await app.poll();
  assert.ok(app.calls.some((call) => call.path === `${rest}&since=r2`));
});

test('home overview retries a transient failure without losing saved totals', async () => {
  const clock = { now: Date.UTC(2026, 10, 23) };
  const path = '/api/home/overview';
  const snapshot = (amount: number) => ({
    totals: [{ amount, covered: 1, count: 1 }],
    generatedAt: new Date(clock.now).toISOString(),
    stale: false,
    error: null,
  });
  const overrides: Record<string, unknown> = { [path]: snapshot(1) };
  const app = await page('', [], clock, [], overrides);
  assert.match(app.el('home-overview').text(), /1\.0000/);
  overrides[path] = new Response(null, { status: 503 });
  await app.poll();
  assert.match(app.el('home-overview').text(), /1\.0000/);
  assert.match(app.el('home-overview').text(), /将继续重试/);
  clock.now += 10_000;
  overrides[path] = snapshot(2);
  await app.poll();
  assert.match(app.el('home-overview').text(), /2\.0000/);
  assert.doesNotMatch(app.el('home-overview').text(), /将继续重试/);
  assert.equal(app.calls.filter((call) => call.path === '/api/cost-totals').length, 0);
});

test('legacy lists larger than 512 keep complete totals and chart points with bounded detail loads', async () => {
  const first = '/api/requests?session=session&view=page&limit=100';
  const { usage: _usage, ...legacy } = request;
  const records = Array.from({ length: 700 }, (_, index) => ({ ...legacy, id: `legacy-${index}` }));
  let active = 0;
  let peak = 0;
  const overrides: Record<string, unknown> = { [first]: records };
  for (const record of records) {
    overrides[`/api/requests/${record.id}`] = async () => {
      peak = Math.max(peak, ++active);
      await tick();
      active--;
      return { ...request, id: record.id };
    };
  }
  const app = await page('?session=session', [], undefined, [], overrides);
  const plotted = (id: string) =>
    descendants([app.el(id)])
      .filter((element) => element.tagName === 'polyline')
      .reduce((count, line) => count + (line.attributes.points?.split(' ').length ?? 0), 0);
  for (let i = 0; i < 150 && plotted('context-chart') !== 700; i++) await tick();
  assert.match(app.el('session-overview').text(), /输入 token7,000/);
  assert.match(app.el('session-overview').text(), /输出 token3,500/);
  assert.match(app.el('session-overview').text(), /总缓存命中率50\.0%/);
  assert.equal(plotted('context-chart'), 700);
  assert.equal(plotted('cache-chart'), 700);
  assert.ok(peak <= 9); // Eight usage lookups plus the selected request detail.

  const refreshed = { ...legacy, id: 'replacement' };
  overrides['/api/requests?session=session&view=page&limit=0'] = [
    ...records.slice(0, -1),
    refreshed,
  ];
  overrides['/api/requests/replacement'] = {
    ...request,
    id: refreshed.id,
    response: { ...request.response, usage: { prompt_tokens: 30, completion_tokens: 5 } },
  };
  const fetches = app.calls.length;
  await app.refresh();
  await tick();
  assert.match(app.el('session-overview').text(), /输入 token7,020/);
  assert.equal(plotted('context-chart'), 700);
  assert.deepEqual(
    app.calls
      .slice(fetches)
      .filter((call) => call.path.startsWith('/api/requests/'))
      .map((call) => call.path),
    ['/api/requests/replacement'],
  );
});

test('settled history request bookkeeping and cached details stay bounded', async () => {
  const app = await page('?session=session', []);
  for (let index = 0; index < 12; index++) {
    await app.getPiDetail(
      `/api/pi/sessions/${encodeURIComponent(piSource.id)}?leaf=${index}`,
      'r1',
    );
    assert.ok(app.historySize() <= 6);
    assert.equal(app.historyRequests(), 0);
  }
  assert.equal(app.historySize(), 6);
});

for (const disconnect of [false, true]) {
  test(`a detail stream preserves its body across a ${disconnect ? 'disconnect' : 'truncated final line'}`, async () => {
    const encoder = new TextEncoder();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(
      new ReadableStream({
        start(controller) {
          stream = controller;
        },
      }),
      {
        headers: { 'content-type': 'application/x-ndjson' },
      },
    );
    stream.enqueue(
      encoder.encode(`bad line\n${JSON.stringify({ type: 'record', record: request })}\n`),
    );
    const app = await page('?session=session', [request], undefined, [], {
      '/api/requests/request-1': response,
    });
    assert.match(app.el('content').text(), /代理请求/);
    stream.enqueue(encoder.encode('{"type":"metrics"'));
    if (disconnect) stream.error(new Error('fixture disconnect'));
    else stream.close();
    await tick();
    assert.match(app.el('content').text(), /代理请求/);
    assert.match(app.el('warning').text(), /正文已加载/);
    assert.equal(app.el('delete').disabled, false);
  });
}

test('a retryable metrics error preserves request content and clears on successful retry', async () => {
  const response = new Response(
    [
      JSON.stringify({ type: 'record', record: request }),
      JSON.stringify({ type: 'metrics-error', retry: true, error: 'Pi detail worker is busy' }),
    ].join('\n'),
    { headers: { 'content-type': 'application/x-ndjson' } },
  );
  const overrides = { '/api/requests/request-1': response as Response | typeof request };
  const app = await page('?session=session', [request], undefined, [], overrides);
  await tick();
  assert.match(app.el('content').text(), /代理请求/);
  assert.match(app.el('warning').text(), /正文已加载.*可稍后重试/);
  assert.equal(app.el('delete').disabled, false);

  overrides['/api/requests/request-1'] = request;
  const chart = app.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const dot = chart?.children.find((child) => child.dataset.id === 'request-1');
  assert(dot?.listeners.click);
  dot.listeners.click();
  await tick();
  assert.match(app.el('content').text(), /代理请求/);
  assert.doesNotMatch(app.el('warning').text(), /正文已加载/);
});

test('detail paints streamed context and image count before delayed token metrics arrive', async () => {
  const encoder = new TextEncoder();
  let send!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      send = controller;
    },
  });
  const withImages = {
    ...request,
    tokens: undefined,
    request: {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: 'data:image/png;base64,A' } },
            { type: 'image', data: 'B', mimeType: 'image/png' },
            { type: 'text', text: '{"type":"image_url","image_url":{"url":"not an image"}}' },
          ],
        },
      ],
    },
  };
  send.enqueue(encoder.encode(`${JSON.stringify({ type: 'record', record: withImages })}\n`));
  const app = await page('?session=session', [request], undefined, [], {
    '/api/requests/request-1': new Response(body, {
      headers: { 'content-type': 'application/x-ndjson' },
    }),
  });
  await tick();
  assert.match(app.el('content').text(), /2 张图片/);
  assert.match(app.el('content').text(), /not an image/);
  send.enqueue(encoder.encode(`${JSON.stringify({ type: 'metrics', tokens: request.tokens })}\n`));
  send.close();
  await tick();
  assert.match(app.el('content').text(), /2 张图片/);
  assert.doesNotMatch(app.el('content').text(), /请求读取失败/);
});

test('file-based Pi current works offline and labels the recorded source without a connection gate', async () => {
  const view = await page('?session=session');
  view.setPiCurrent({
    ...nativeCurrent,
    instances: [],
    snapshot: {
      ...nativeCurrent.snapshot,
      source: 'session-file',
      sourcePath: '/records/current.jsonl',
      recordedAt: '2026-11-14T00:00:00Z',
      partial: true,
    },
  });
  view.el('pi-current').listeners.click?.();
  await tick();
  assert.match(view.el('content').text(), /current\.jsonl/);
  assert.match(view.el('content').text(), /文件|记录/);
  assert.match(view.el('content').text(), /未写入|不写入|数据库/);
  assert.doesNotMatch(view.el('content').text(), /需要.*连接|先.*reload|等待 Pi 扩展/);
});

test('both chart tooltips prefer the recorded backend model', async () => {
  for (const [model, responseModel, expected] of [
    [undefined, 'codex/gpt-6.1-sol', 'codex/gpt-6.1-sol'],
    ['requested-model', 'response-model', 'response-model'],
    ['requested-model', null, 'requested-model'],
    [undefined, null, '未知模型'],
  ]) {
    const view = await page(
      '?session=session',
      [{ ...request, model, responseModel }],
      undefined,
      [],
    );
    for (const id of ['cache-chart', 'context-chart'] as const) {
      const point = chart(view, id).children.find((child) => child.dataset.id === request.id);
      const tooltip = point?.children.find((child) => child.tagName === 'title');
      assert(tooltip);
      assert.equal(tooltip.textContent.split(' · ')[1], expected);
    }
  }
});

test('pending request metadata uses its recorded response model before the full context loads', async () => {
  const view = await page('?session=session', [], undefined, []);
  const delayed = view.delayRequest(request.id);
  view.setRecords([
    { ...request, source: 'pi-history', model: undefined, responseModel: 'codex/gpt-6.1-sol' },
  ]);
  await view.poll();
  assert.match(view.el('content').text(), /正在加载.*请求/);
  assert.match(view.el('meta').text(), /codex\/gpt-6\.1-sol/);
  assert.doesNotMatch(view.el('meta').text(), /未知模型/);
  delayed.resolve(Response.json(request));
  await tick();
});

test('reconstructed Pi requests are clearly distinct from captured wire requests', async () => {
  const restored = { ...request, source: 'pi-history', forwardedRequest: request.request };
  const view = await page('?session=session', [restored], undefined, [piSource], {
    '/api/requests/request-1': restored,
  });
  await tick();
  assert.match(view.el('meta').text(), /Pi 记录还原/);
  assert.doesNotMatch(view.el('meta').text(), /HTTP 200/);
  assert.match(view.el('content').text(), /统一存储格式/);
  view.el('raw').listeners.click?.();
  await tick();
  const text = view.el('content').text();
  assert.match(text, /还原的请求（统一格式）/);
  assert.doesNotMatch(text, /实际转发的请求|收到的原始请求/);
});

const nativeCurrent = {
  state: 'ready',
  sessionId: 'session',
  instanceId: 'instance-a',
  snapshotId: 'snapshot-a',
  instances: [{ instanceId: 'instance-a', branchId: 'live-leaf' }],
  snapshot: {
    capturedAt: '2026-01-02T00:00:00Z',
    branchId: 'live-leaf',
    systemPrompt: '实时系统提示',
    tools: [{ name: 'native-tool', description: '当前工具', parameters: { type: 'object' } }],
    model: { provider: 'native', id: 'native-model', api: 'openai-completions' },
    thinkingLevel: 'high',
    messages: [{ role: 'user', content: [{ type: 'text', text: '运行时最新问题' }] }],
  },
};

function tokenMapElements(view: { el(id: string): Element }, className: string): Element[] {
  return descendants([view.el('token-map')]).filter((item) =>
    item.className.split(' ').includes(className),
  );
}
function openTokenMapCategory(view: { el(id: string): Element }, kind: string) {
  const category = tokenMapElements(view, 'token-map-key').find(
    (item) => item.dataset.category === kind,
  );
  assert(category?.listeners.click);
  category.listeners.click();
}

function openTokenMapContent(view: { el(id: string): Element }, kind: string) {
  openTokenMapCategory(view, kind);
  const content = tokenMapElements(view, 'token-map-tile')[0];
  assert(content?.listeners.click);
  content.listeners.click();
}

test('token map accounts for sent input once and sizes blocks by their token share', async () => {
  const payload = {
    tools: [{ type: 'function', function: { name: 'read' } }],
    messages: [
      {
        role: 'system',
        content:
          'Base<project_context>Project rules</project_context><skills><skill><name>demo</name>Skill text</skill></skills>',
      },
      { role: 'user', content: 'First question' },
      {
        role: 'assistant',
        content: 'Earlier reply',
        tool_calls: [{ id: 'call-1', function: { name: 'read', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call-1', content: 'File result <script>alert(1)</script>' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Next question' },
          { type: 'image_url', image_url: { url: 'image' } },
        ],
      },
    ],
  };
  const captured = {
    ...request,
    request: payload,
    forwardedRequest: payload,
    piThinking: { 2: 'Not sent thinking' },
    response: {
      ...request.response,
      messages: [{ role: 'assistant', content: 'New response excluded' }],
      usage: { prompt_tokens: 1200 },
    },
    tokens: {
      estimated: 1010,
      scale: { hidden: null, messages: 1, tools: 1 },
      units: {
        tools: 200,
        'tools[0]': 200,
        'messages[0].content.sections[0]': 100,
        'messages[0].content.sections[1]': 50,
        'messages[0].content.sections[2]': 30,
        'messages[0].content.sections[2].skills[0]': 20,
        'messages[1].content': 60,
        'messages[2].content': 20,
        'messages[2].tool_calls[0]': 30,
        'messages[3].content': 400,
        'messages[4].content[0]': 40,
      },
      imageUnits: { 'messages[4].content[1]': 80 },
      backfilled: { 2: 900 },
    },
  };
  const view = await page('?session=session', [captured], undefined, [], {
    '/api/requests/request-1': captured,
  });
  assert.equal(staticElements.get('token-map')?.tagName, 'section');
  assert(html.indexOf('id="context-chart"') < html.indexOf('id="token-map"'));
  assert(html.indexOf('id="token-map"') < html.indexOf('class="toolbar"'));
  assert.doesNotMatch(html, /<button\b[^>]*\bid="token-map"/);
  const categories = tokenMapElements(view, 'token-map-category');
  assert.equal(
    categories.reduce((sum, tile) => sum + Number(tile.dataset.tokens), 0),
    1010,
  );
  assert.equal(tokenMapElements(view, 'token-map-tile').length, 0);
  assert.equal(tokenMapElements(view, 'token-map-preview')[0]?.hidden, true);
  const resultCategory = categories.find((item) => item.dataset.kind === 'results');
  assert(resultCategory?.listeners.click);
  assert.equal(Number(resultCategory.dataset.tokens), 400);
  assert.match(resultCategory.text(), /工具结果/);
  assert.doesNotMatch(resultCategory.text(), /read/);
  assert.equal(
    categories.find((item) => item.dataset.kind === 'unattributed'),
    undefined,
  );
  assert.match(view.el('token-map').text(), /实测输入 1,200 token/);
  assert.match(view.el('token-map').text(), /未归因用量 190 token/);
  const area = (element: Element) =>
    Number.parseFloat(element.style.width ?? '') * Number.parseFloat(element.style.height ?? '');
  assert(Math.abs(area(resultCategory) / 10000 - 400 / 1010) < 0.00001);
  resultCategory.listeners.click();
  const result = tokenMapElements(view, 'token-map-tile')[0];
  assert(result?.listeners.click);
  assert.match(result.text(), /read × 1/);
  assert.equal(tokenMapElements(view, 'token-map-preview')[0]?.hidden, true);
  result.listeners.click();
  const preview = descendants([view.el('token-map')]).find(
    (item) => item.className === 'token-map-preview',
  );
  assert.match(preview?.text() ?? '', /File result <script>alert\(1\)<\/script>/);
  assert.equal(
    descendants(preview ? [preview] : []).some((item) => item.tagName === 'script'),
    false,
  );
  assert.doesNotMatch(view.el('token-map').text(), /Not sent thinking|New response excluded/);
  assert.match(view.el('content').text(), /New response excluded/);
  const controls = descendants([view.el('token-map')]);
  const resultsEntry = controls.find(
    (item) => item.tagName === 'button' && item.dataset.category === 'results',
  );
  assert(resultsEntry?.listeners.click);
  resultsEntry.listeners.click();
  const zoomed = descendants([view.el('token-map')]);
  assert.match(view.el('token-map').text(), /工具结果/);
  assert(
    zoomed
      .filter((item) => item.className.split(' ').includes('token-map-tile'))
      .every((item) => item.dataset.kind === 'results'),
  );
  const back = zoomed.find((item) => item.tagName === 'button' && item.text().includes('返回总览'));
  assert(back?.listeners.click);
  back.listeners.click();
  const restored = tokenMapElements(view, 'token-map-category');
  assert(restored.some((item) => item.dataset.kind === 'results'));
  assert(restored.some((item) => item.dataset.kind !== 'results'));
  assert.equal(tokenMapElements(view, 'token-map-preview')[0]?.hidden, true);
  assert.equal(tokenMapElements(view, 'token-map-preview')[0]?.text(), '');
});

test('tool result folders preserve tool groups, call order, token weights, and parent navigation', async () => {
  const messages = [
    ...Array.from({ length: 12 }, (_, index) => ({
      role: 'tool',
      name: 'codemode',
      content:
        index === 2
          ? [
              { type: 'text', text: 'result-03' },
              { type: 'text', text: 'extra-part' },
            ]
          : `result-${String(index + 1).padStart(2, '0')}`,
    })),
    { role: 'tool', name: 'read', content: 'single-read-result' },
    { role: 'user', content: 'Largest category so returning must not use the first category' },
  ];
  const units = Object.fromEntries(
    messages
      .flatMap((_, index) =>
        index === 2
          ? [
              ['messages[2].content[0]', 5],
              ['messages[2].content[1]', 25],
            ]
          : [
              [
                `messages[${index}].content`,
                index === 13 ? 2000 : index === 12 ? 20 : (index + 1) * 10,
              ],
            ],
      )
      .reverse(),
  );
  const captured = {
    ...request,
    request: { messages },
    forwardedRequest: { messages },
    response: { ...request.response, usage: { prompt_tokens: 2800 } },
    tokens: { estimated: 2800, scale: { hidden: null, messages: 1, tools: 1 }, units },
  };
  const view = await page('?session=session', [captured], undefined, [], {
    '/api/requests/request-1': captured,
  });
  const preview = () => tokenMapElements(view, 'token-map-preview')[0];
  assert.equal(tokenMapElements(view, 'token-map-category').length, 2);
  assert.equal(tokenMapElements(view, 'token-map-tile').length, 0);
  assert.equal(preview()?.hidden, true);
  openTokenMapCategory(view, 'results');
  let groups = tokenMapElements(view, 'token-map-tile');
  assert.equal(groups.length, 2);
  assert.match(groups[0]?.text() ?? '', /codemode × 12/);
  assert.match(groups[1]?.text() ?? '', /read × 1/);
  assert.equal(preview()?.hidden, true);
  assert.equal(preview()?.text(), '');
  groups[0]?.listeners.click?.();
  let leaves = tokenMapElements(view, 'token-map-tile');
  assert.equal(leaves.length, 12);
  assert.match(leaves[0]?.text() ?? '', /codemode 1/);
  assert.match(leaves[11]?.text() ?? '', /codemode 12/);
  assert.deepEqual(
    leaves.map((tile) => Number(tile.dataset.tokens)),
    Array.from({ length: 12 }, (_, index) => (index + 1) * 10),
  );
  const area = (tile: Element) =>
    Number.parseFloat(tile.style.width ?? '') * Number.parseFloat(tile.style.height ?? '');
  assert(Math.abs(area(leaves[11]!) / area(leaves[0]!) - 12) < 0.00001);
  assert.equal(leaves[0]?.attributes['aria-pressed'], 'true');
  assert.equal(preview()?.hidden, false);
  assert.match(preview()?.text() ?? '', /result-01/);
  assert.match(preview()?.text() ?? '', /≈10 token/);
  assert.doesNotMatch(preview()?.text() ?? '', /result-02|均分/);
  leaves[4]?.listeners.click?.();
  assert.match(preview()?.text() ?? '', /第 5 条/);
  assert.match(preview()?.text() ?? '', /result-05/);
  assert.match(preview()?.text() ?? '', /≈50 token/);
  assert.doesNotMatch(preview()?.text() ?? '', /result-04|result-06/);
  assert.equal(leaves[0]?.attributes['aria-pressed'], 'false');
  leaves[2]?.listeners.click?.();
  assert.match(preview()?.text() ?? '', /result-03[\s\S]*extra-part/);
  assert.match(preview()?.text() ?? '', /≈30 token/);
  const back = descendants([view.el('token-map')]).find(
    (item) => item.tagName === 'button' && item.text() === '返回工具结果',
  );
  assert(back?.listeners.click);
  back.listeners.click();
  groups = tokenMapElements(view, 'token-map-tile');
  assert.equal(groups.length, 2);
  assert.match(groups[0]?.text() ?? '', /codemode × 12/);
  assert.equal(preview()?.hidden, true);
  assert.equal(preview()?.text(), '');
  groups[1]?.listeners.click?.();
  leaves = tokenMapElements(view, 'token-map-tile');
  assert.equal(leaves.length, 1);
  assert.equal(leaves[0]?.dataset.entry, '1');
  assert.match(preview()?.text() ?? '', /single-read-result/);
  back.listeners.click();
  back.listeners.click();
  assert.equal(tokenMapElements(view, 'token-map-category').length, 2);
  assert.equal(tokenMapElements(view, 'token-map-tile').length, 0);
  assert.equal(preview()?.hidden, true);
  assert.equal(preview()?.text(), '');
  assert.equal(back.hidden, true);
});

test('encrypted reasoning updates its request from measured usage without inventing per-block counts', async () => {
  const payload = {
    messages: [
      {
        role: 'assistant',
        content: '',
        reasoning_details: [{ type: 'reasoning.encrypted', data: 'opaque' }],
      },
    ],
  };
  const pending = {
    ...request,
    state: 'in_progress',
    request: payload,
    forwardedRequest: payload,
    tokens: requestTokens(payload, null),
    response: { ...request.response, complete: false, usage: undefined },
  };
  const responses: Record<string, unknown> = { '/api/requests/request-1': pending };
  const view = await page('?session=session', [pending], undefined, [], responses);
  assert.match(view.el('token-map').text(), /加密推理.*token 未知/s);
  assert.doesNotMatch(view.el('token-map').text(), /实测输入/);
  const completed = {
    ...pending,
    state: 'complete',
    response: { ...request.response, usage: { prompt_tokens: 1000, completion_tokens: 25 } },
  };
  responses['/api/requests/request-1'] = completed;
  view.setRecords([completed]);
  await view.poll();
  assert.match(view.el('token-map').text(), /实测输入 1,000 token/);
  assert.match(view.el('token-map').text(), /未归因用量/);
  assert.match(view.el('token-map').text(), /加密推理.*token 未知/s);
  assert.match(view.el('content').text(), /输入 token：1,000/);
  const plain = { ...request, state: 'complete' };
  responses['/api/requests/request-1'] = plain;
  view.setRecords([plain]);
  await view.poll();
  assert.doesNotMatch(view.el('token-map').text(), /加密推理.*token 未知/s);
});

test('encrypted reasoning stays inspectable without becoming visible thinking tokens', async () => {
  const cipher = 'opaque-ciphertext-'.repeat(2000);
  const payload = {
    messages: [
      {
        role: 'assistant',
        content: 'Answer',
        reasoning_details: [
          { type: 'reasoning.encrypted', data: cipher },
          { type: 'reasoning.text', text: 'Readable summary' },
        ],
      },
    ],
  };
  const captured = {
    ...request,
    request: payload,
    forwardedRequest: payload,
    tokens: requestTokens(payload, null),
    response: { ...request.response, usage: { prompt_tokens: 1000 } },
  };
  const view = await page('?session=session', [captured], undefined, [], {
    '/api/requests/request-1': captured,
  });
  const thinking = tokenMapElements(view, 'token-map-category').find(
    (tile) => tile.dataset.kind === 'thinking',
  );
  assert.equal(Number(thinking?.dataset.tokens), countTokens('Readable summary'));
  assert.match(view.el('token-map').text(), /加密推理.*token 未知.*未计入/s);
  openTokenMapCategory(view, 'thinking');
  tokenMapElements(view, 'token-map-tile')[0]?.listeners.click?.();
  const preview = descendants([view.el('token-map')]).find(
    (item) => item.className === 'token-map-preview',
  );
  assert.match(preview?.text() ?? '', /Readable summary/);
  assert.doesNotMatch(preview?.text() ?? '', /opaque-ciphertext/);
  const blocks = descendants([view.el('content')]).filter(
    (item) => item.className === 'content-block block-thinking',
  );
  assert.equal(blocks.length, 2);
  blocks.forEach(openBlock);
  assert.match(blocks[0]?.text() ?? '', /加密推理状态.*token 未知/s);
  assert.doesNotMatch(blocks[0]?.text() ?? '', /opaque-ciphertext/);
  const body = blocks[0]?.children[1];
  assert.equal(body?.listeners.dblclick, undefined);
  assert.match(blocks[1]?.text() ?? '', /Readable summary/);
});

test('current context retains unknown reasoning and clears it for the next snapshot', async () => {
  const messages = [
    {
      role: 'assistant',
      reasoning_content: 'Current summary',
      reasoning_details: [{ type: 'reasoning.signature', signature: 'opaque-current' }],
    },
  ];
  const view = await page('?session=session');
  view.setPiCurrent({
    ...nativeCurrent,
    snapshotId: 'signed-current',
    tokens: requestTokens({ messages, tools: [] }, null),
    snapshot: { ...nativeCurrent.snapshot, contextFormat: 'request', messages, tools: [] },
  });
  view.el('pi-current').listeners.click?.();
  await tick();
  assert.match(view.el('token-map').text(), /加密推理.*token 未知/s);
  assert.match(view.el('content').text(), /仅含已知部分/);
  assert.doesNotMatch(view.el('token-map').text(), /实测输入/);
  openTokenMapContent(view, 'thinking');
  assert.match(view.el('token-map').text(), /Current summary/);
  assert.doesNotMatch(view.el('token-map').text(), /opaque-current/);
  const plain = [{ role: 'user', content: 'Plain current input' }];
  view.setPiCurrent({
    ...nativeCurrent,
    snapshotId: 'plain-current',
    tokens: requestTokens({ messages: plain, tools: [] }, null),
    snapshot: { ...nativeCurrent.snapshot, contextFormat: 'request', messages: plain, tools: [] },
  });
  await view.poll();
  assert.doesNotMatch(view.el('token-map').text(), /加密推理.*token 未知/s);
});

test('history retains signed reasoning uncertainty without inheriting a request usage total', async () => {
  const messages = [
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'History summary', thinkingSignature: 'opaque-history' },
      ],
    },
  ];
  const view = await page('?session=session', []);
  view.setProjection({
    ...detail,
    projection: { messages, diagnostics: [] },
    tokens: requestTokens({ messages }, null),
  });
  await view.poll();
  assert.match(view.el('token-map').text(), /加密推理.*token 未知/s);
  assert.match(view.el('content').text(), /仅含已知部分/);
  assert.doesNotMatch(view.el('token-map').text(), /实测输入/);
  openTokenMapContent(view, 'thinking');
  assert.match(view.el('token-map').text(), /History summary/);
  assert.doesNotMatch(view.el('token-map').text(), /opaque-history/);
  const plain = [{ role: 'user', content: 'Plain history input' }];
  view.setProjection({
    ...detail,
    projection: { messages: plain, diagnostics: [] },
    tokens: requestTokens({ messages: plain }, null),
  });
  await view.poll();
  assert.doesNotMatch(view.el('token-map').text(), /加密推理.*token 未知/s);
});

test('token map groups semantic content across turns and separates plugin evidence from user-role input', async () => {
  const payload = {
    messages: [
      { role: 'system', content: 'Base instructions' },
      { role: 'user', content: 'First question' },
      {
        role: 'assistant',
        reasoning_content: 'First thinking',
        content: 'First answer',
        tool_calls: [{ id: 'read-1', function: { name: 'read', arguments: '{}' } }],
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Second thinking' },
          { type: 'text', text: 'Second answer' },
          { type: 'tool_use', id: 'read-2', name: 'read', input: {} },
        ],
      },
      { role: 'tool', tool_call_id: 'read-1', content: 'First result' },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'read-2', content: 'Second result' },
          { type: 'text', text: 'A question beside a tool result' },
        ],
      },
      { role: 'user', content: 'Native goal context' },
      {
        role: 'user',
        content: 'This is an efficiency nudge to compress early and keep context small.',
      },
      {
        role: 'user',
        content: 'Explain the phrase "This is an efficiency nudge" in this quotation.',
      },
      {
        role: 'assistant',
        reasoning_details: [{ type: 'reasoning.text', text: 'Third thinking' }],
      },
      { role: 'user', content: '[PI GOAL ACTIVE goalId=goal-1]\nTask context' },
    ],
  };
  const units = {
    'messages[0].content': 5,
    'messages[1].content': 10,
    'messages[2].reasoning_content': 30,
    'messages[2].content': 20,
    'messages[2].tool_calls[0]': 40,
    'messages[3].content[0]': 50,
    'messages[3].content[1]': 60,
    'messages[3].content[2]': 70,
    'messages[4].content': 80,
    'messages[5].content[0]': 90,
    'messages[5].content[1]': 100,
    'messages[6].content': 110,
    'messages[7].content': 120,
    'messages[8].content': 130,
    'messages[9].reasoning_details': 170,
    'messages[10].content': 140,
  };
  const captured = {
    ...request,
    request: payload,
    forwardedRequest: payload,
    messageOrigins: { 6: { role: 'custom', customType: 'pi-goal-live-context' } },
    tokens: { units, estimated: 1225, scale: 1 },
    response: { ...request.response, usage: { prompt_tokens: 1225 } },
  };
  const view = await page('?session=session', [captured], undefined, [], {
    '/api/requests/request-1': captured,
  });
  let tiles = tokenMapElements(view, 'token-map-category');
  const sum = (kind: string) =>
    tiles
      .filter((tile) => tile.dataset.kind === kind)
      .reduce((total, tile) => total + Number(tile.dataset.tokens), 0);
  assert.equal(sum('thinking'), 250);
  assert.equal(sum('output'), 80);
  assert.equal(sum('calls'), 110);
  assert.equal(sum('results'), 170);
  assert.equal(sum('user'), 240);
  assert.equal(sum('plugins'), 370);
  assert.equal(sum('system'), 5);
  assert.equal(sum('turns'), 0);
  assert.equal(
    tiles.reduce((total, tile) => total + Number(tile.dataset.tokens), 0),
    1225,
  );
  assert.doesNotMatch(view.el('token-map').text(), /第 \d+ 轮/);
  assert.match(view.el('token-map').text(), /未保存 Pi 输入来源/);
  openTokenMapCategory(view, 'plugins');
  tiles = tokenMapElements(view, 'token-map-tile');
  const nativeGoal = tiles.find((tile) => tile.text().includes('pi-goal-live-context'));
  assert(nativeGoal);
  nativeGoal.listeners.click?.();
  let preview = descendants([view.el('token-map')]).find(
    (item) => item.className === 'token-map-preview',
  );
  assert.match(preview?.text() ?? '', /Native goal context/);
  assert.doesNotMatch(preview?.text() ?? '', /推测/);
  const bili = tiles.find((tile) => tile.text().includes('bili'));
  assert(bili);
  bili.listeners.click?.();
  preview = descendants([view.el('token-map')]).find(
    (item) => item.className === 'token-map-preview',
  );
  assert.match(preview?.text() ?? '', /推测/);
  openTokenMapCategory(view, 'thinking');
  const thinkingTiles = tokenMapElements(view, 'token-map-tile').filter(
    (tile) => tile.dataset.kind === 'thinking',
  );
  assert.equal(thinkingTiles.length, 3);
  assert.equal(thinkingTiles[0]?.attributes['aria-pressed'], 'true');
  preview = descendants([view.el('token-map')]).find(
    (item) => item.className === 'token-map-preview',
  );
  assert.match(preview?.text() ?? '', /First thinking/);
  assert.doesNotMatch(preview?.text() ?? '', /Second thinking|Third thinking|arguments/);
  thinkingTiles[1]?.listeners.click?.();
  preview = descendants([view.el('token-map')]).find(
    (item) => item.className === 'token-map-preview',
  );
  assert.match(preview?.text() ?? '', /Second thinking/);
  thinkingTiles[2]?.listeners.click?.();
  preview = descendants([view.el('token-map')]).find(
    (item) => item.className === 'token-map-preview',
  );
  assert.match(preview?.text() ?? '', /Third thinking/);
  openTokenMapCategory(view, 'results');
  const readResults = tokenMapElements(view, 'token-map-tile').find(
    (tile) => tile.dataset.kind === 'results',
  );
  assert(readResults);
  readResults.listeners.click?.();
  preview = descendants([view.el('token-map')]).find(
    (item) => item.className === 'token-map-preview',
  );
  assert.match(preview?.text() ?? '', /第 1 条/);
  assert.match(preview?.text() ?? '', /First result/);
  assert.doesNotMatch(preview?.text() ?? '', /Second result/);
  const entryTiles = descendants([view.el('token-map')]).filter(
    (item) =>
      item.className.split(' ').includes('token-map-tile') && item.dataset.kind === 'results',
  );
  assert.equal(entryTiles.length, 2);
  entryTiles[1]?.listeners.click?.();
  preview = descendants([view.el('token-map')]).find(
    (item) => item.className === 'token-map-preview',
  );
  assert.match(preview?.text() ?? '', /第 2 条/);
  assert.match(preview?.text() ?? '', /Second result/);
  assert.doesNotMatch(preview?.text() ?? '', /First result/);
});

test('native history token map preserves custom message types without guessing user provenance', async () => {
  const view = await page('?session=session', []);
  view.setProjection({
    ...detail,
    projection: {
      messages: [
        {
          role: 'system',
          content: 'Obsolete base',
          sections: {
            rules: 'Effective history rules',
            plugin: '<plugin_message>Extension instructions</plugin_message>',
          },
        },
        { role: 'user', content: 'Ordinary historical input' },
        {
          role: 'custom',
          customType: 'other-extension-state',
          content: 'Explicit extension input',
        },
      ],
      diagnostics: [],
    },
    tokens: {
      units: {
        'messages[0].content[0]': 5,
        'messages[0].content[1]': 10,
        'messages[1].content': 15,
        'messages[2].content': 25,
      },
      estimated: 55,
      scale: 1,
    },
  });
  await view.poll();
  const tiles = tokenMapElements(view, 'token-map-category');
  assert.equal(
    tiles
      .filter((tile) => tile.dataset.kind === 'plugins')
      .reduce((sum, tile) => sum + Number(tile.dataset.tokens), 0),
    35,
  );
  assert.equal(Number(tiles.find((tile) => tile.dataset.kind === 'user')?.dataset.tokens), 15);
  openTokenMapCategory(view, 'plugins');
  assert.match(view.el('token-map').text(), /other-extension-state/);
  assert.match(view.el('token-map').text(), /未保存 Pi 输入来源/);
  const system = tiles.find((tile) => tile.dataset.kind === 'system');
  assert.equal(Number(system?.dataset.tokens), 5);
  system?.listeners.click?.();
  const preview = descendants([view.el('token-map')]).find(
    (item) => item.className === 'token-map-preview',
  );
  assert.equal(preview?.hidden, false);
  assert.match(preview?.text() ?? '', /Effective history rules/);
  assert.doesNotMatch(preview?.text() ?? '', /Obsolete base/);
});

test('token map splits tools, extracts structured/image previews, toggles legend, and classifies tiny tiles', async () => {
  const captured = {
    ...request,
    request: {
      tools: [
        { type: 'function', function: { name: 'alpha', description: 'Alpha tool schema' } },
        { type: 'function', function: { name: 'beta', description: 'Beta tool schema' } },
      ],
      messages: [
        {
          role: 'system',
          content: [
            {
              type: 'text',
              text: '<project_instructions path="/repo/AGENTS.md">Follow rules</project_instructions>',
            },
            { type: 'text', text: '<skills>Skill A</skills>' },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect screenshot' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJDREVGRw==' } },
          ],
        },
        {
          role: 'tool',
          name: 'read',
          content: [
            { type: 'text', text: 'Read part text' },
            { type: 'image_url', image_url: { url: 'data:image/webp;base64,UklGRg==' } },
          ],
        },
      ],
    },
    tokens: {
      backend: 'codex/gpt-6.1-terra',
      scale: { hidden: 4094, messages: 1, tools: 1 },
      units: {
        tools: 300,
        'tools[0]': 260,
        'tools[1]': 40,
        'messages[0].content[0]': 1200,
        'messages[0].content[1]': 10,
        'messages[1].content[0]': 80,
        'messages[2].content[0]': 5,
      },
      imageUnits: {
        'messages[1].content[1]': 320,
        'messages[2].content[1]': 5,
      },
      unknownImages: [],
      estimated: 5774,
    },
    response: { ...request.response, usage: { prompt_tokens: 6200 } },
  };
  const view = await page('?session=session', [captured], undefined, [], {
    '/api/requests/request-1': captured,
  });
  const mapEl = view.el('token-map');
  assert.match(mapEl.text(), /标定基线 ≈4,094 token/);
  assert.match(mapEl.text(), /未归因用量 4,280 token/);
  assert.match(mapEl.text(), /其余差额 ≈186 token/);
  const categories = tokenMapElements(view, 'token-map-category');
  const tinyResultCategory = categories.find((item) => item.dataset.kind === 'results');
  assert(tinyResultCategory?.className.includes('token-map-small'));
  assert(tinyResultCategory?.className.includes('token-map-tiny'));
  assert(tinyResultCategory?.className.includes('token-map-micro'));

  const toolsLegend = descendants([mapEl]).find(
    (item) => item.tagName === 'button' && item.dataset.category === 'tools',
  );
  assert.equal(toolsLegend?.attributes['aria-pressed'], 'false');
  toolsLegend?.listeners.click?.();
  assert.equal(toolsLegend?.attributes['aria-pressed'], 'true');
  const toolTiles = tokenMapElements(view, 'token-map-tile');
  assert.equal(toolTiles.length, 2);
  assert.equal(toolTiles[0]?.attributes['aria-pressed'], 'true');
  assert.match(toolTiles[0]?.text() ?? '', /alpha/);
  assert.match(toolTiles[1]?.text() ?? '', /beta/);
  let preview = descendants([mapEl]).find((item) => item.className === 'token-map-preview');
  assert.equal(preview?.hidden, false);
  assert.match(preview?.text() ?? '', /Alpha tool schema/);

  toolsLegend?.listeners.click?.();
  assert.equal(toolsLegend?.attributes['aria-pressed'], 'false');
  assert.equal(tokenMapElements(view, 'token-map-tile').length, 0);

  openTokenMapCategory(view, 'system');
  const sysTiles = tokenMapElements(view, 'token-map-tile');
  assert.match(sysTiles[0]?.text() ?? '', /AGENTS\.md/);
  assert.match(sysTiles[1]?.text() ?? '', /技能指令/);
  preview = descendants([mapEl]).find((item) => item.className === 'token-map-preview');
  assert.match(preview?.text() ?? '', /Follow rules/);
  assert.doesNotMatch(preview?.text() ?? '', /"type":\s*"text"/);

  openTokenMapCategory(view, 'user');
  const userTiles = tokenMapElements(view, 'token-map-tile');
  assert.equal(Number(userTiles[0]?.dataset.tokens), 400);
  preview = descendants([mapEl]).find((item) => item.className === 'token-map-preview');
  assert.match(preview?.text() ?? '', /Inspect screenshot/);
  assert.match(preview?.text() ?? '', /\[图片 · image\/png\]/);
  assert.doesNotMatch(preview?.text() ?? '', /QUJDREVGRw==/);

  openTokenMapCategory(view, 'results');
  tokenMapElements(view, 'token-map-tile')[0]?.listeners.click?.();
  preview = descendants([mapEl]).find((item) => item.className === 'token-map-preview');
  assert.match(preview?.text() ?? '', /Read part text/);
  assert.match(preview?.text() ?? '', /\[图片 · image\/webp\]/);
  assert.doesNotMatch(preview?.text() ?? '', /UklGRg==/);
});

test('projectedEntries origins classify custom extension messages in native history token map', async () => {
  const view = await page('?session=session', []);
  view.setProjection({
    ...detail,
    projection: {
      messages: [
        { role: 'user', content: 'Actual user prompt' },
        { role: 'user', content: 'Injected extension reminder' },
      ],
      projectedEntries: [
        {
          sourceEntry: { type: 'message', id: 'u1' },
          messages: [{ role: 'user', content: 'Actual user prompt' }],
        },
        {
          sourceEntry: { type: 'custom_message', customType: 'pi-goal-live-context', id: 'c1' },
          messages: [{ role: 'user', content: 'Injected extension reminder' }],
        },
      ],
      diagnostics: [],
    },
    tokens: {
      units: {
        'messages[0].content': 30,
        'messages[1].content': 50,
      },
      estimated: 80,
      scale: 1,
    },
  });
  await view.poll();
  const categories = tokenMapElements(view, 'token-map-category');
  assert.equal(Number(categories.find((item) => item.dataset.kind === 'user')?.dataset.tokens), 30);
  assert.equal(
    Number(categories.find((item) => item.dataset.kind === 'plugins')?.dataset.tokens),
    50,
  );
});

test('Alt+Left and Alt+Right switch between a token map leaf and its context', async () => {
  const captured = {
    ...request,
    request: {
      messages: [
        { role: 'user', content: 'First' },
        { role: 'user', content: 'Second' },
      ],
    },
    tokens: {
      units: { 'messages[0].content': 10, 'messages[1].content': 20 },
      estimated: 30,
      scale: 1,
    },
  };
  const view = await page('?session=session', [captured], undefined, [], {
    '/api/requests/request-1': captured,
  });
  openTokenMapCategory(view, 'user');
  const leaf = tokenMapElements(view, 'token-map-tile')[0];
  assert(leaf?.listeners.dblclick);
  assert.equal(pressJumpBack(view), false);
  assert.equal(pressJumpBack(view, false, 'ArrowRight'), false);
  Object.assign(view.scroll, { x: 12, y: 380 });
  leaf.listeners.dblclick();
  await tick();
  const target = descendants([view.el('content')]).find(
    (item) => item.dataset.tokenPath === 'messages[0].content',
  );
  assert(target?.scrolled);
  assert.match(target.className, /chart-jump-highlight/);
  Object.assign(view.scroll, { x: 0, y: 1400 });
  assert.equal(pressJumpBack(view, true), false);
  assert.equal(pressJumpBack(view, false, 'ArrowRight'), false);
  assert.equal(pressJumpBack(view), true);
  assert.deepEqual(view.scroll, { x: 12, y: 380 });
  assert.equal(pressJumpBack(view), false);
  assert.equal(pressJumpBack(view, false, 'ArrowRight'), true);
  assert.deepEqual(view.scroll, { x: 0, y: 1400 });
  assert.equal(pressJumpBack(view, false, 'ArrowRight'), false);
  assert.equal(pressJumpBack(view), true);
  assert.deepEqual(view.scroll, { x: 12, y: 380 });
});

test('token map jump skips deleted message cards', async () => {
  const deletedJson = JSON.stringify({ role: 'assistant', content: '旧回复' });
  const captured = {
    ...request,
    forwardedSame: true,
    request: {
      messages: [
        { role: 'user', content: 'First' },
        { role: 'user', content: 'Second' },
      ],
    },
    tokens: {
      units: { 'messages[0].content': 10, 'messages[1].content': 20 },
      estimated: 30,
      scale: 1,
    },
  };
  const view = await page('?session=session', [captured], undefined, [], {
    '/api/requests/request-1': captured,
    '/api/requests/request-1?compare=previous': {
      status: 'compared',
      previousId: 'previous',
      previousCreatedAt: '2025-12-31T00:00:00Z',
      changes: [{ path: 'messages[1]', kind: 'edit', before: deletedJson }],
      contextChanges: [{ path: 'messages[1]', kind: 'edit', before: deletedJson }],
    },
  });
  const content = view.el('content');
  for (const round of content.querySelectorAll('.block-round')) {
    if (!round.open) openBlock(round);
  }
  const deletedCard = descendants([content]).find((item) =>
    item.className.split(' ').includes('message-diff-deleted'),
  );
  assert(deletedCard);
  assert(
    !descendants([deletedCard]).some((item) => item.dataset.tokenPath === 'messages[1].content'),
    'deleted card must not expose a token path',
  );
  openTokenMapCategory(view, 'user');
  const tile = tokenMapElements(view, 'token-map-tile').find(
    (item) => item.dataset.key === 'user:messages[1]',
  );
  assert(tile?.listeners.dblclick);
  tile.listeners.dblclick();
  await tick();
  const matches = descendants([content]).filter(
    (item) => item.dataset.tokenPath === 'messages[1].content',
  );
  assert.equal(matches.length, 1);
  const match = matches[0];
  assert(match);
  assert.match(match.className, /chart-jump-highlight/);
  assert(!descendants([deletedCard]).includes(match));
});

function pressJumpBack(view: Awaited<ReturnType<typeof page>>, ctrlKey = false, key = 'ArrowLeft') {
  let prevented = false;
  const event = {
    key,
    altKey: true,
    ctrlKey,
    clientX: 0,
    button: 0,
    preventDefault: () => {
      prevented = true;
    },
  };
  view.dispatchDocument('keydown', event);
  return prevented;
}

test('double clicking tool definition and result leaves locates the matching item', async () => {
  const captured = {
    ...request,
    request: {
      tools: [{ type: 'function', function: { name: 'read', description: 'Read file' } }],
      messages: [
        { role: 'user', content: 'Read' },
        { role: 'tool', name: 'read', content: 'File contents' },
      ],
    },
    tokens: {
      units: { tools: 20, 'tools[0]': 20, 'messages[0].content': 10, 'messages[1].content': 30 },
      estimated: 60,
      scale: 1,
    },
  };
  const view = await page('?session=session', [captured], undefined, [], {
    '/api/requests/request-1': captured,
  });
  openTokenMapCategory(view, 'tools');
  tokenMapElements(view, 'token-map-tile')[0]?.listeners.dblclick?.();
  await tick();
  let target = descendants([view.el('content')]).find(
    (item) => item.dataset.tokenPath === 'tools[0]',
  );
  assert(target?.scrolled);
  assert.match(target.className, /chart-jump-highlight/);
  openTokenMapCategory(view, 'results');
  tokenMapElements(view, 'token-map-tile')[0]?.listeners.click?.();
  tokenMapElements(view, 'token-map-tile')[0]?.listeners.dblclick?.();
  await tick();
  target = descendants([view.el('content')]).find(
    (item) => item.dataset.tokenPath === 'messages[1].content',
  );
  assert(target?.scrolled);
  assert.match(target.className, /chart-jump-highlight/);
});

test('token map follows new requests, chart selection, and updated request details', async () => {
  const first = {
    ...request,
    request: { messages: [{ role: 'user', content: 'First input' }] },
    tokens: { units: { 'messages[0].content': 12 }, estimated: 12, scale: 1 },
    response: { ...request.response, usage: { prompt_tokens: 12 } },
  };
  const second = {
    ...first,
    id: 'request-2',
    createdAt: '2026-01-02T00:00:00Z',
    request: { messages: [{ role: 'user', content: 'Second input' }] },
    tokens: { units: { 'messages[0].content': 21 }, estimated: 21, scale: 1 },
    response: { ...request.response, usage: { prompt_tokens: 21 } },
  };
  const responses: Record<string, unknown> = {
    '/api/requests/request-1': first,
    '/api/requests/request-2': second,
  };
  const view = await page('?session=session', [first], undefined, [], responses);
  openTokenMapContent(view, 'user');
  assert.match(view.el('token-map').text(), /First input/);
  view.setRecords([second, first]);
  await view.poll();
  openTokenMapContent(view, 'user');
  assert.match(view.el('token-map').text(), /Second input/);
  assert.match(view.el('token-map').text(), /≈21 token/);

  const pending = Promise.withResolvers<Response>();
  responses['/api/requests/request-1'] = pending.promise;
  const chart = view.el('context-chart').children.find((item) => item.tagName === 'svg');
  const point = chart?.children.find((item) => item.dataset.id === first.id);
  assert(point);
  point.listeners.click?.();
  assert.doesNotMatch(view.el('token-map').text(), /Second input/);
  assert.match(view.el('token-map').text(), /正在加载/);
  pending.resolve(Response.json(first));
  await tick();
  openTokenMapContent(view, 'user');
  assert.match(view.el('token-map').text(), /First input/);
  assert.match(view.el('token-map').text(), /≈12 token/);

  view.el('raw').listeners.click?.();
  openTokenMapContent(view, 'user');
  assert.match(view.el('token-map').text(), /First input/);
  const updated = {
    ...first,
    state: 'complete',
    tokens: { units: { 'messages[0].content': 35 }, estimated: 35, scale: 1 },
    response: { ...request.response, usage: { prompt_tokens: 35 } },
  };
  responses['/api/requests/request-1'] = updated;
  view.setRecords([second, updated]);
  await view.poll();
  assert.match(view.el('token-map').text(), /≈35 token/);
  view.setRecords([]);
  await view.poll();
  assert.equal(view.el('token-map').children.length, 0);
});

test('token map follows the visible history projection when there are no captured requests', async () => {
  const view = await page('?session=session', []);
  view.setProjection({
    ...detail,
    projection: { messages: [{ role: 'user', content: 'History input' }], diagnostics: [] },
    tokens: { units: { 'messages[0].content': 25 }, estimated: 25, scale: 1 },
  });
  await view.poll();
  openTokenMapContent(view, 'user');
  assert.match(view.el('token-map').text(), /History input/);
  assert.match(view.el('token-map').text(), /≈25 token/);
  view.setProjection({
    ...detail,
    projection: { messages: [{ role: 'user', content: 'Revised history' }], diagnostics: [] },
    tokens: { units: { 'messages[0].content': 45 }, estimated: 45, scale: 1 },
  });
  await view.poll();
  openTokenMapContent(view, 'user');
  assert.match(view.el('token-map').text(), /Revised history/);
  assert.match(view.el('token-map').text(), /≈45 token/);
});

test('token map uses current context estimates without borrowing a request usage total', async () => {
  const view = await page('?session=session');
  view.setPiCurrent({
    ...nativeCurrent,
    snapshotId: 'map-current',
    tokens: { units: { 'messages[0].content': 75 }, estimated: 75, scale: 2 },
    snapshot: {
      ...nativeCurrent.snapshot,
      contextFormat: 'request',
      messages: [{ role: 'user', content: 'Current question' }],
      tools: [],
    },
  });
  view.el('pi-current').listeners.click?.();
  await tick();
  const tiles = tokenMapElements(view, 'token-map-category');
  assert.equal(tiles.length, 1);
  assert.equal(Number(tiles[0]?.dataset.tokens), 150);
  openTokenMapContent(view, 'user');
  assert.match(view.el('token-map').text(), /Current question/);
  assert.doesNotMatch(view.el('token-map').text(), /剩余容量|未归因用量/);
  view.setPiCurrent({
    ...nativeCurrent,
    snapshotId: 'map-current-updated',
    tokens: { units: { 'messages[0].content': 125 }, estimated: 125, scale: 2 },
    snapshot: {
      ...nativeCurrent.snapshot,
      contextFormat: 'request',
      messages: [{ role: 'user', content: 'Updated current question' }],
      tools: [],
    },
  });
  await view.poll();
  openTokenMapContent(view, 'user');
  assert.match(view.el('token-map').text(), /Updated current question/);
  assert.match(view.el('token-map').text(), /≈250 token/);
  view.setPiCurrent({ state: 'offline', instances: [] });
  await view.poll();
  assert.equal(view.el('token-map').children.length, 0);
});

test('token map does not invent weights when token estimates are unavailable', async () => {
  const captured = { ...request, tokens: undefined };
  const view = await page('?session=session', [captured], undefined, [], {
    '/api/requests/request-1': captured,
  });
  assert.match(view.el('token-map').text(), /暂无.*token.*估算/i);
  assert.equal(
    descendants([view.el('token-map')]).some((item) => item.className.includes('token-map-tile')),
    false,
  );
});

test('Pi 当前 shares request rendering, token shares, effective instructions, and user turn boundaries', async () => {
  const unified = {
    model: 'native-model',
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
    messages: [
      { role: 'system', content: '有效系统指令\n<skills>唯一有效技能</skills>' },
      { role: 'user', content: '第一轮真实用户问题' },
      { role: 'assistant', content: '第一轮回复' },
      { role: 'user', content: '第二轮真实用户问题' },
    ],
  };
  const tokens = {
    backend: 'native-model',
    scale: { hidden: null, messages: 1, tools: 1 },
    units: {
      'messages[0].content.sections[0]': 70,
      'messages[0].content.sections[1]': 30,
      'messages[1].content': 20,
      'messages[2].content': 30,
      'messages[3].content': 50,
      tools: 80,
      'tools[0]': 80,
    },
    imageUnits: {},
    unknownImages: [],
    estimated: 280,
  };
  const captured = {
    ...request,
    id: 'unified',
    state: 'in_progress',
    request: unified,
    forwardedRequest: unified,
    response: { ...request.response, usage: null, messages: [], complete: false },
    tokens,
  };
  const view = await page('?session=session', [captured], undefined, [], {
    '/api/requests/unified': captured,
  });
  const groups = () =>
    view
      .el('content')
      .querySelectorAll('details')
      .filter(
        (item) =>
          item.className.includes('block-instructions') || item.className.includes('block-round'),
      );
  const expected = groups().map((group) => group.text());
  assert.equal(expected.length, 3);
  view.setPiCurrent({
    ...nativeCurrent,
    snapshotId: 'unified',
    tokens,
    snapshot: {
      ...nativeCurrent.snapshot,
      contextFormat: 'request',
      systemPrompt: String(unified.messages[0]?.content),
      messages: unified.messages,
      tools: unified.tools,
    },
  });
  view.el('pi-current').listeners.click?.();
  await tick();
  assert.deepEqual(
    groups().map((group) => group.text()),
    expected,
    'both sources use the same instruction/turn renderer',
  );
  assert.match(view.el('content').text(), /280 token/);
  assert.match(groups()[0]?.text() ?? '', /100 token.*35\.7%|35\.7%.*100 token/);
  assert.match(groups()[1]?.text() ?? '', /第一轮真实用户问题/);
  assert.doesNotMatch(view.el('content').text(), /Pi 原生上下文 JSON/);
  openGroup(view.el('content'), 'block-instructions');
  assert.equal(
    descendants([view.el('content')]).filter(
      (item) => item.tagName === 'article' && item.dataset.messageIndex === '0',
    ).length,
    1,
  );
  const nativeRoot = view.el('content').children[0];
  await view.poll();
  assert.equal(
    view.el('content').children[0],
    nativeRoot,
    'unchanged snapshots keep counts and fold state',
  );
});

test('session pages prefetch Pi current, reuse it before a refresh finishes, and pause on page exit', async () => {
  const home = await page('', [], undefined, [], {}, undefined, undefined, nativeCurrent);
  assert.equal(home.calls.filter(({ path }) => path.startsWith('/api/pi/current?')).length, 0);
  const view = await page(
    '?session=session',
    [request],
    undefined,
    [piSource],
    {},
    undefined,
    undefined,
    nativeCurrent,
  );
  assert.equal(
    view.calls.filter(({ path }) => path.startsWith('/api/pi/current?')).length,
    1,
    'prefetch on entry without clicking the tab',
  );
  assert.equal(view.el('conversation').attributes['aria-pressed'], 'true');
  assert.doesNotMatch(view.el('content').text(), /运行时最新问题/);
  const delayed = view.delayPiCurrent();
  view.el('pi-current').listeners.click?.();
  assert.match(
    view.el('content').text(),
    /运行时最新问题/,
    'cached content paints before revalidation',
  );
  const pending = view.calls.filter(({ path }) => path.startsWith('/api/pi/current?')).at(-1);
  assert(pending);
  assert.match(pending.path, /since=snapshot-a/);
  view.pageHide();
  assert.equal(view.signals.get(pending.path)?.aborted, true);
  const reads = view.calls.length;
  await view.poll();
  assert.equal(view.calls.length, reads, 'no polling after leaving the detail page');
  delayed.resolve(
    Response.json({
      ...nativeCurrent,
      snapshotId: 'late',
      snapshot: {
        ...nativeCurrent.snapshot,
        messages: [{ role: 'user', content: '退出后的过期结果' }],
      },
    }),
  );
  await tick();
  assert.doesNotMatch(view.el('content').text(), /退出后的过期结果/);
  view.setPiCurrent(nativeCurrent);
  view.pageShow();
  await tick();
  assert.match(view.el('content').text(), /运行时最新问题/);
});

test('home recent model uses the latest known response model when Pi bodies and request models are absent', async () => {
  const view = await page(
    '',
    [
      {
        ...request,
        id: 'pending',
        model: 'request-route',
        responseModel: null,
        createdAt: '2026-01-03T00:00:00Z',
      },
      {
        ...request,
        id: 'latest-known',
        model: null,
        responseModel: 'codex/gpt-6.1-sol',
        createdAt: '2026-01-02T00:00:00Z',
      },
      {
        ...request,
        id: 'older',
        model: null,
        responseModel: 'codex/gpt-6-astra',
        createdAt: '2026-01-01T00:00:00Z',
      },
    ],
    undefined,
    [],
  );
  assert.equal(view.el('sessions').children[0]?.children[6]?.text(), 'codex/gpt-6.1-sol');
});

test('Pi 当前 is the rightmost tab and shows live context without loading a request snapshot', async () => {
  const view = await page('?session=session', []);
  const button = view.el('pi-current');
  assert(button.listeners.click, 'Pi 当前 tab is wired');
  assert(html.indexOf('id="pi-current"') > html.indexOf('id="raw"'));
  view.setPiCurrent(nativeCurrent);
  const previousRequestReads = view.calls.filter(({ path }) =>
    path.startsWith('/api/requests/'),
  ).length;
  button.listeners.click();
  await tick();
  assert.equal(button.attributes['aria-pressed'], 'true');
  assert.equal(view.el('delete').hidden, true);
  assert.match(view.el('content').text(), /运行时最新问题/);
  assert.match(view.el('content').text(), /native-tool/);
  assert.match(view.el('meta').text(), /live-leaf/);
  assert.doesNotMatch(view.el('content').text(), /历史分支 B|代理请求/);
  const before = view.el('content').children[0];
  await view.poll();
  assert.equal(view.el('content').children[0], before, 'unchanged runtime snapshots keep the DOM');
  assert(
    view.calls.some(
      ({ path }) => path.includes('/api/pi/current?') && path.includes('since=snapshot-a'),
    ),
  );
  assert.equal(
    view.calls.filter(({ path }) => path.startsWith('/api/requests/')).length,
    previousRequestReads,
  );
  view.setPiCurrent({
    ...nativeCurrent,
    snapshotId: 'snapshot-b',
    snapshot: {
      ...nativeCurrent.snapshot,
      branchId: 'after-compaction',
      messages: [{ role: 'user', content: '压缩后的当前问题' }],
    },
  });
  await view.poll();
  assert.match(view.el('meta').text(), /after-compaction/);
  assert.match(view.el('content').text(), /压缩后的当前问题/);
  assert.doesNotMatch(view.el('content').text(), /运行时最新问题/);
  view.el('conversation').listeners.click?.();
  await tick();
  const reads = view.calls.filter(({ path }) => path.startsWith('/api/pi/current?')).length;
  await view.poll();
  assert.equal(view.calls.filter(({ path }) => path.startsWith('/api/pi/current?')).length, reads);
});

test('late request and runtime responses cannot overwrite a different selected tab', async () => {
  const view = await page('?session=session');
  const old = view.delayRequest('request-2');
  view.setRecords([{ ...request, id: 'request-2', createdAt: '2026-01-02T00:00:00Z' }, request]);
  await view.poll();
  view.setPiCurrent(nativeCurrent);
  assert(view.el('pi-current').listeners.click);
  view.el('pi-current').listeners.click?.();
  await tick();
  old.resolve(
    Response.json({
      ...request,
      id: 'request-2',
      request: { messages: [{ role: 'user', content: '过期代理响应' }] },
    }),
  );
  await tick();
  assert.match(view.el('content').text(), /运行时最新问题/);
  assert.doesNotMatch(view.el('content').text(), /过期代理响应/);
  const delayed = view.delayPiCurrent();
  await view.poll();
  const fresh = view.delayRequest('request-2');
  view.el('raw').listeners.click?.();
  await tick();
  assert.equal(view.el('delete').disabled, true, 'leaving runtime waits for fresh request detail');
  fresh.resolve(Response.json({ ...request, id: 'request-2' }));
  await tick();
  delayed.resolve(Response.json({ ...nativeCurrent, snapshotId: 'late' }));
  await tick();
  assert.match(view.el('content').text(), /收到的原始请求/);
  assert.doesNotMatch(view.el('content').text(), /运行时最新问题/);
  assert.equal(view.el('delete').hidden, false);
  assert.equal(view.el('delete').disabled, false);
});

test('Pi 当前 explains offline state and requires an explicit runtime choice for conflicts', async () => {
  const view = await page('?session=session');
  assert(view.el('pi-current').listeners.click);
  view.el('pi-current').listeners.click?.();
  await tick();
  assert.match(view.el('content').text(), /Pi 本地记录/);
  assert.match(view.el('content').text(), /无需保持 Pi 在线/);
  assert.doesNotMatch(view.el('content').text(), /代理请求/);
  view.setPiCurrent({
    state: 'conflict',
    sessionId: 'session',
    instances: [
      { instanceId: 'instance-a', branchId: 'a' },
      { instanceId: 'instance-b', branchId: 'b' },
    ],
  });
  await view.poll();
  const selector = descendants([view.el('content')]).find(
    (item) => item.attributes['aria-label'] === 'Pi 运行实例',
  );
  assert(selector?.listeners.change);
  view.setPiCurrent({ ...nativeCurrent, instanceId: 'instance-b' });
  selector.value = 'instance-b';
  selector.listeners.change();
  await tick();
  assert(view.calls.some(({ path }) => path.includes('instance=instance-b')));
  assert.match(view.el('content').text(), /运行时最新问题/);

  // Selected instance disappears while another instance remains: clear stale selection on next poll.
  view.setPiCurrent({
    state: 'offline',
    sessionId: 'session',
    instances: [{ instanceId: 'instance-a', branchId: 'a' }],
  });
  await view.poll();
  const before = view.calls.length;
  await view.poll();
  const nextCall = view.calls.slice(before).find(({ path }) => path.startsWith('/api/pi/current?'));
  assert(nextCall);
  assert.doesNotMatch(nextCall.path, /instance=instance-b/);
  view.setPiCurrent({ ...nativeCurrent, instanceId: 'instance-a' });
  await view.poll();
  assert.match(view.el('content').text(), /运行时最新问题/);
});

test('request-first Pi sources explain their policy instead of showing an empty complete history', async () => {
  const view = await page('?session=session', [request], undefined, [
    { ...piSource, requestOnly: 1 },
  ]);
  await openHistory(view);
  assert.match(view.el('content').text(), /优先保存请求/);
  assert.doesNotMatch(view.el('content').text(), /这个分支没有可显示的消息|历史分支 B/);
  const back = descendants([view.el('content')]).find(
    (item) => item.textContent === '查看已保存请求',
  );
  assert(back?.listeners.click);
  back.listeners.click();
  await tick();
  assert.match(view.el('content').text(), /代理请求/);
});

// 折叠组只建标题：历史里的消息要按真实路径先展开所在的组。
function openGroup(content: Element, className: string) {
  const group = content
    .querySelectorAll('details')
    .find((item) => item.className.includes(className));
  assert(group, `missing group ${className}`);
  openBlock(group);
}
// 折叠块只建标题：正文在第一次展开（真实点击）时才构造，测试也走同一条路径。
function openBlock(block: Element | undefined) {
  assert(block?.listeners.toggle);
  block.open = true;
  block.listeners.toggle();
}
async function openHistory(view: Awaited<ReturnType<typeof page>>) {
  const button = descendants([view.el('pi-context-bar')]).find(
    (element) => element.text() === '查看 pi 历史',
  );
  assert(button?.listeners.click);
  button.listeners.click();
  await tick();
}
function dots(element: Element): number {
  return element.children.reduce(
    (n, child) => n + Number(child.tagName === 'circle') + dots(child),
    0,
  );
}

test('home cost merges history and captured replies without double counting', async () => {
  const view = await page('', [{ ...request, responseId: 'same', cost: null }]);
  view.setProjection({
    ...detail,
    projection: {
      ...detail.projection,
      path: [
        {
          id: 'a',
          type: 'message',
          cost: { amount: 0.25 },
          data: {
            message: {
              role: 'assistant',
              responseId: 'same',
              usage: { input: 5, cacheRead: 5, cacheWrite: 0, output: 5 },
            },
          },
        },
        {
          id: 'b',
          type: 'message',
          cost: { amount: 0.5 },
          data: { message: { role: 'assistant', responseId: 'other' } },
        },
      ],
    },
  });
  view.setCostTotals([{ amount: 0.75, covered: 2, count: 2 }]);
  view.setSessions([{ ...piSource, updatedAt: 'changed' }]);
  await view.poll();
  await tick();
  assert.match(view.el('home-overview').text(), /估算费用（美元）\$0\.7500/);
  assert.match(view.el('home-overview').text(), /2\/2 条记录有费用/);
});

test('model chart retains focus after changing its controls', async () => {
  const view = await page('', []);
  view.setCostTotals([
    {
      amount: 1,
      covered: 1,
      count: 1,
      modelUsage: [
        {
          day: '2026-01-01',
          model: 'model-a',
          tokens: 10,
          tokenCount: 1,
          amount: 1,
          costCount: 1,
          count: 1,
        },
      ],
    },
  ]);
  await view.poll();
  clickIn(view.el('home-overview'), '所有');
  let buttons = view.el('home-overview').querySelectorAll('button');
  assert(buttons.find((button) => button.textContent === '所有')?.focused);
  buttons.find((button) => button.textContent === '费用')?.listeners.click?.();
  buttons = view.el('home-overview').querySelectorAll('button');
  assert(buttons.find((button) => button.textContent === '费用')?.focused);
  const model = buttons.find((button) => button.className === 'model-chart-legend-item');
  assert(model?.listeners.click);
  model.listeners.click();
  buttons = view.el('home-overview').querySelectorAll('button');
  assert(buttons.find((button) => button.className === 'model-chart-legend-item')?.focused);
});

test('model chart coverage includes records with measured zero usage', async () => {
  const view = await page('', []);
  view.setCostTotals([
    {
      amount: 1,
      covered: 2,
      count: 2,
      modelUsage: [
        {
          day: '2026-01-01',
          model: 'active',
          tokens: 10,
          tokenCount: 1,
          amount: 1,
          costCount: 1,
          count: 1,
        },
        {
          day: '2026-01-01',
          model: 'zero',
          tokens: 0,
          tokenCount: 1,
          amount: 0,
          costCount: 1,
          count: 1,
        },
      ],
    },
  ]);
  await view.poll();
  clickIn(view.el('home-overview'), '所有');
  const nodes = descendants([view.el('home-overview')]);
  const hit = nodes.find((item) => item.attributes.class === 'model-chart-hit');
  assert(hit?.listeners.focus);
  hit.listeners.focus();
  const tooltip = nodes.find((item) => item.className === 'model-chart-tooltip');
  assert.match(tooltip?.text() ?? '', /2 条记录 · 2\/2 条有数据/);
});

test('home model chart stacks deduplicated summaries and switches metrics', async () => {
  const view = await page('', []);
  view.setCostTotals([
    {
      amount: 1.25,
      covered: 2,
      count: 2,
      modelUsage: [
        {
          day: '2026-01-01',
          model: 'model-a',
          tokens: 100,
          tokenCount: 1,
          amount: 1,
          costCount: 1,
          count: 1,
        },
        {
          day: '2026-01-01',
          model: 'model-b',
          tokens: 20,
          tokenCount: 1,
          amount: 0.25,
          costCount: 1,
          count: 1,
        },
      ],
    },
    {
      amount: 0.5,
      covered: 1,
      count: 1,
      modelUsage: [
        {
          day: '2026-01-01',
          model: 'model-a',
          tokens: 50,
          tokenCount: 1,
          amount: 0.5,
          costCount: 1,
          count: 1,
        },
      ],
    },
  ]);
  await view.poll();
  // 默认只看最近 30 天且按供应商拆分：切到「所有」与「模型」维度验证堆叠与指标切换。
  clickIn(view.el('home-overview'), '所有');
  clickIn(view.el('home-overview'), '模型');
  let nodes = descendants([view.el('home-overview')]);
  assert.match(view.el('home-overview').text(), /用量分布/);
  assert.match(view.el('home-overview').text(), /model-a/);
  assert.match(view.el('home-overview').text(), /model-b/);
  let legendRows = nodes.filter((item) => item.className === 'model-chart-legend-item');
  assert.match(legendRows[0]?.text() ?? '', /model-a150.*88\.2%/);
  assert.match(legendRows[1]?.text() ?? '', /model-b20.*11\.8%/);
  assert(
    nodes.some((item) => item.tagName === 'title' && item.text().includes('model-a · 150 · 2/2')),
  );
  let hit = nodes.find((item) => item.attributes.class === 'model-chart-hit');
  assert(hit?.listeners.mouseenter);
  hit.listeners.mouseenter();
  let tooltip = nodes.find((item) => item.className === 'model-chart-tooltip');
  assert(tooltip && !tooltip.hidden);
  assert.match(tooltip.text(), /2026-01-01 UTC1703 条记录 · 3\/3 条有数据/);
  assert.match(tooltip.text(), /model-a150/);
  assert.match(tooltip.text(), /model-b20/);
  const cost = nodes.find((item) => item.tagName === 'button' && item.text() === '费用');
  assert(cost?.listeners.click);
  cost.listeners.click();
  nodes = descendants([view.el('home-overview')]);
  legendRows = nodes.filter((item) => item.className === 'model-chart-legend-item');
  assert.match(legendRows[0]?.text() ?? '', /model-a\$1\.5000.*85\.7%/);
  assert.match(legendRows[1]?.text() ?? '', /model-b\$0\.2500.*14\.3%/);
  assert(
    nodes.some(
      (item) => item.tagName === 'title' && item.text().includes('model-a · $1.5000 · 2/2'),
    ),
  );
  hit = nodes.find((item) => item.attributes.class === 'model-chart-hit');
  assert(hit?.listeners.focus);
  hit.listeners.focus();
  tooltip = nodes.find((item) => item.className === 'model-chart-tooltip');
  assert(tooltip && !tooltip.hidden);
  assert.match(tooltip.text(), /2026-01-01 UTC\$1\.75003 条记录/);
  assert.match(tooltip.text(), /model-a\$1\.5000/);
  assert.match(tooltip.text(), /model-b\$0\.2500/);
  const tokens = nodes.find((item) => item.tagName === 'button' && item.text() === 'Token');
  assert(tokens?.listeners.click);
  tokens.listeners.click();
  nodes = descendants([view.el('home-overview')]);
  assert(
    nodes.some((item) => item.tagName === 'title' && item.text().includes('model-a · 150 · 2/2')),
  );
  assert.equal(
    nodes.find((item) => item.tagName === 'button' && item.text() === 'Token')?.attributes[
      'aria-pressed'
    ],
    'true',
  );
  const choose = nodes.find(
    (item) => item.className === 'model-chart-legend-item' && item.text().includes('model-b'),
  );
  assert(choose?.listeners.click);
  choose.listeners.click();
  nodes = descendants([view.el('home-overview')]);
  legendRows = nodes.filter((item) => item.className === 'model-chart-legend-item');
  assert.equal(legendRows.length, 1);
  assert.match(legendRows[0]?.text() ?? '', /model-b/);
  assert.equal(
    nodes.find(
      (item) => item.className === 'model-chart-legend-item' && item.text().includes('model-b'),
    )?.attributes['aria-pressed'],
    'true',
  );
  let titles = nodes.filter((item) => item.tagName === 'title').map((item) => item.text());
  assert(titles.some((title) => title.includes('model-b · 20')));
  assert(!titles.some((title) => title.includes('model-a ·')));
  hit = nodes.find((item) => item.attributes.class === 'model-chart-hit');
  assert(hit?.listeners.mouseenter);
  hit.listeners.mouseenter();
  tooltip = nodes.find((item) => item.className === 'model-chart-tooltip');
  assert(tooltip);
  assert.match(tooltip.text(), /model-b20/);
  assert.doesNotMatch(tooltip.text(), /model-a/);
  const switchCost = nodes.find((item) => item.tagName === 'button' && item.text() === '费用');
  assert(switchCost?.listeners.click);
  switchCost.listeners.click();
  nodes = descendants([view.el('home-overview')]);
  legendRows = nodes.filter((item) => item.className === 'model-chart-legend-item');
  assert.equal(legendRows.length, 1);
  assert.match(legendRows[0]?.text() ?? '', /model-b/);
  titles = nodes.filter((item) => item.tagName === 'title').map((item) => item.text());
  assert(titles.some((title) => title.includes('model-b · $0.2500')));
  assert(!titles.some((title) => title.includes('model-a ·')));
  const reset = nodes.find((item) => item.tagName === 'button' && item.text() === '显示全部模型');
  assert(reset?.listeners.click);
  reset.listeners.click();
  nodes = descendants([view.el('home-overview')]);
  legendRows = nodes.filter((item) => item.className === 'model-chart-legend-item');
  assert.equal(legendRows.length, 2);
  assert(legendRows.some((item) => item.text().includes('model-a')));
  assert(legendRows.some((item) => item.text().includes('model-b')));
  titles = nodes.filter((item) => item.tagName === 'title').map((item) => item.text());
  assert(titles.some((title) => title.includes('model-a · $1.5000')));
  assert(titles.some((title) => title.includes('model-b · $0.2500')));
});

test('model chart filters UTC calendar days and keeps model selection', async () => {
  const view = await page('', []);
  const midnight = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  const day = (daysAgo: number) =>
    new Date(midnight - daysAgo * 86_400_000).toISOString().slice(0, 10);
  view.setCostTotals([
    {
      amount: 5,
      covered: 5,
      count: 5,
      modelUsage: [0, 6, 7, 29, 30].map((n) => ({
        day: day(n),
        model: 'model-a',
        tokens: n + 1,
        tokenCount: 1,
        amount: 1,
        costCount: 1,
        count: 1,
      })),
    },
  ]);
  await view.poll();
  const click = (text: string) => {
    const button = descendants([view.el('home-overview')]).find(
      (item) => item.tagName === 'button' && item.text() === text,
    );
    assert(button?.listeners.click);
    button.listeners.click();
  };
  const dates = () =>
    descendants([view.el('home-overview')])
      .filter((item) => item.attributes.class === 'model-chart-hit')
      .map((item) => item.attributes['aria-label']?.slice(0, 10));
  const pressedRange = () =>
    descendants([view.el('home-overview')])
      .find(
        (item) =>
          item.tagName === 'button' &&
          item.attributes['aria-pressed'] === 'true' &&
          ['1天', '7天', '30天', '所有'].includes(item.text()),
      )
      ?.text();
  // 默认范围是最近 30 天：落下 30 天前那个点，29/7/6/0 天前的照旧可见。
  assert.equal(pressedRange(), '30天');
  assert.deepEqual(dates(), [day(29), day(7), day(6), day(0)]);
  click('所有');
  assert.equal(dates().length, 5);
  click('1天');
  assert.deepEqual(dates(), [day(0)]);
  click('7天');
  assert.deepEqual(dates(), [day(6), day(0)]);
  click('30天');
  assert.deepEqual(dates(), [day(29), day(7), day(6), day(0)]);
  click('模型');
  const choose = descendants([view.el('home-overview')]).find(
    (item) => item.className === 'model-chart-legend-item',
  );
  assert(choose?.listeners.click);
  choose.listeners.click();
  click('费用');
  assert.equal(
    descendants([view.el('home-overview')]).find(
      (item) => item.className === 'model-chart-legend-item',
    )?.attributes['aria-pressed'],
    'true',
  );
  click('所有');
  assert.equal(dates().length, 5);
  assert.equal(
    descendants([view.el('home-overview')]).find(
      (item) => item.className === 'model-chart-legend-item',
    )?.attributes['aria-pressed'],
    'true',
  );
});

test('model chart hides known zero-token groups and preserves unknown usage', async () => {
  const view = await page('', []);
  view.setCostTotals([
    {
      amount: 1,
      covered: 3,
      count: 4,
      modelUsage: [
        {
          day: '2026-01-01',
          model: 'used',
          tokens: 100,
          tokenCount: 1,
          amount: 1,
          costCount: 1,
          count: 1,
        },
        {
          day: '2026-01-01',
          model: 'zero',
          tokens: 0,
          tokenCount: 1,
          amount: 0,
          costCount: 0,
          count: 1,
        },
        {
          day: '2026-01-01',
          model: 'unknown',
          tokens: 0,
          tokenCount: 0,
          amount: 0,
          costCount: 0,
          count: 1,
        },
        {
          day: '2026-01-02',
          model: 'zero-only-day',
          tokens: 0,
          tokenCount: 1,
          amount: 0,
          costCount: 1,
          count: 1,
        },
      ],
    },
  ]);
  await view.poll();
  clickIn(view.el('home-overview'), '所有');
  clickIn(view.el('home-overview'), '模型');
  let nodes = descendants([view.el('home-overview')]);
  assert.doesNotMatch(view.el('home-overview').text(), /zero/);
  assert.match(view.el('home-overview').text(), /unknown/);
  let hit = nodes.find((item) => item.attributes.class === 'model-chart-hit');
  assert(hit?.listeners.mouseenter);
  hit.listeners.mouseenter();
  let tooltip = nodes.find((item) => item.className === 'model-chart-tooltip');
  assert(tooltip && !tooltip.hidden);
  assert.doesNotMatch(tooltip.text(), /zero/);
  assert.match(tooltip.text(), /unknown未知/);
  const cost = nodes.find((item) => item.tagName === 'button' && item.text() === '费用');
  assert(cost?.listeners.click);
  cost.listeners.click();
  nodes = descendants([view.el('home-overview')]);
  hit = nodes.find((item) => item.attributes.class === 'model-chart-hit');
  assert(hit?.listeners.mouseenter);
  hit.listeners.mouseenter();
  tooltip = nodes.find((item) => item.className === 'model-chart-tooltip');
  assert(tooltip && !tooltip.hidden);
  assert.doesNotMatch(tooltip.text(), /zero/);
  assert.match(tooltip.text(), /unknown未知/);
});

test('home overview uses deduplicated clone token totals', async () => {
  const view = await page('', []);
  view.setCostTotals([
    {
      amount: 1,
      covered: 1,
      count: 1,
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
      cachedTokens: 40,
      pairedInputTokens: 100,
      inputCount: 1,
      outputCount: 1,
      totalCount: 1,
      cachedCount: 1,
    },
  ]);
  await view.poll();
  assert.match(view.el('home-overview').text(), /输入 token100/);
  assert.match(view.el('home-overview').text(), /总 token110/);
  assert.match(view.el('home-overview').text(), /总缓存命中率40\.0%/);
});

test('token totals switch to M and B at three million with three decimals', async () => {
  const usage = (prompt: number, completion: number) => ({
    prompt_tokens: prompt,
    completion_tokens: completion,
  });
  const view = await page('', [
    {
      ...request,
      id: 'small',
      sessionId: 'small',
      createdAt: '2026-01-01T00:00:00Z',
      usage: usage(1_000_000, 1_999_999),
    },
    {
      ...request,
      id: 'million',
      sessionId: 'million',
      createdAt: '2026-01-02T00:00:00Z',
      usage: usage(1_000_000, 2_000_000),
    },
    {
      ...request,
      id: 'billion',
      sessionId: 'billion',
      createdAt: '2026-01-03T00:00:00Z',
      usage: usage(2_000_000_000, 1_000_000_000),
    },
  ]);
  view.setCostTotals([
    {
      amount: 0,
      covered: 0,
      count: 3,
      inputTokens: 2_002_000_000,
      outputTokens: 1_003_999_999,
      totalTokens: 3_005_999_999,
      cachedTokens: 0,
      pairedInputTokens: 0,
      inputCount: 3,
      outputCount: 3,
      totalCount: 3,
      cachedCount: 0,
    },
  ]);
  await view.poll();
  const tokens = new Map(
    view
      .el('sessions')
      .children.map((row) => [row.children[1]?.children[0]?.title, row.children[4]?.text()]),
  );
  assert.equal(tokens.get('small'), '2,999,999');
  assert.equal(tokens.get('million'), '3.000M');
  assert.equal(tokens.get('billion'), '3.000B');
  const overview = view.el('home-overview').text();
  assert.match(overview, /输入 token2002\.000M/);
  assert.match(overview, /总 token3\.006B/);
});

test('model chart uses uniform compact M and B units on the Y axis', async () => {
  const view = await page('', []);
  view.setCostTotals([
    {
      amount: 0,
      covered: 0,
      count: 1,
      modelUsage: [
        {
          day: '2026-01-01',
          model: 'big',
          tokens: 3_000_000,
          tokenCount: 1,
          amount: 0,
          costCount: 0,
          count: 1,
        },
      ],
    },
  ]);
  await view.poll();
  clickIn(view.el('home-overview'), '所有');
  clickIn(view.el('home-overview'), '模型');
  const nodes = descendants([view.el('home-overview')]);
  const legend = nodes.find((item) => item.className === 'model-chart-legend-item');
  assert.match(legend?.text() ?? '', /big3\.000M/);
  const axisLabels = nodes
    .filter((item) => item.tagName === 'text' && item.attributes.class === 'chart-axis-label')
    .map((item) => item.text());
  assert.deepEqual(axisLabels.slice(0, 5), ['0', '1M', '2M', '3M', '4M']);

  const hugeView = await page('', []);
  hugeView.setCostTotals([
    {
      amount: 0,
      covered: 0,
      count: 1,
      modelUsage: [
        {
          day: '2026-01-01',
          model: 'huge',
          tokens: 3_500_000_000,
          tokenCount: 1,
          amount: 0,
          costCount: 0,
          count: 1,
        },
      ],
    },
  ]);
  await hugeView.poll();
  clickIn(hugeView.el('home-overview'), '所有');
  clickIn(hugeView.el('home-overview'), '模型');
  const hugeAxisLabels = descendants([hugeView.el('home-overview')])
    .filter((item) => item.tagName === 'text' && item.attributes.class === 'chart-axis-label')
    .map((item) => item.text());
  assert.deepEqual(hugeAxisLabels.slice(0, 5), ['0', '1B', '2B', '3B', '4B']);
});

test('home overview defaults to provider split, supports drilldown, model-at-provider split, hover highlight, and top-7 folding', async () => {
  const view = await page('', []);
  view.setCostTotals([
    {
      amount: 3.5,
      covered: 9,
      count: 9,
      inputTokens: 800,
      outputTokens: 200,
      totalTokens: 1000,
      cachedTokens: 400,
      pairedInputTokens: 800,
      inputCount: 9,
      outputCount: 9,
      totalCount: 9,
      cachedCount: 9,
      modelUsage: [
        {
          day: '2026-01-01',
          provider: 'openai-codex',
          model: 'gpt-5.4',
          tokens: 400,
          tokenCount: 2,
          amount: 1.5,
          costCount: 2,
          count: 2,
        },
        {
          day: '2026-01-01',
          provider: 'openai-codex',
          model: 'gpt-5.4-mini',
          tokens: 100,
          tokenCount: 1,
          amount: 0.25,
          costCount: 1,
          count: 1,
        },
        {
          day: '2026-01-01',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          tokens: 300,
          tokenCount: 1,
          amount: 1.0,
          costCount: 1,
          count: 1,
        },
        {
          day: '2026-01-01',
          provider: 'my-relay',
          model: 'gpt-5.4',
          tokens: 120,
          tokenCount: 1,
          amount: 0.5,
          costCount: 1,
          count: 1,
        },
        ...['p4', 'p5', 'p6', 'p7', 'p8'].map((provider, i) => ({
          day: '2026-01-01',
          provider,
          model: `m-${i}`,
          tokens: 20 - i * 2,
          tokenCount: 1,
          amount: 0.05,
          costCount: 1,
          count: 1,
        })),
      ],
    },
  ]);
  await view.poll();
  clickIn(view.el('home-overview'), '所有');
  let nodes = descendants([view.el('home-overview')]);
  // Default split is provider: KPI reports 8 providers, legend shows top 7 + "其他 (1)".
  assert.match(view.el('home-overview').text(), /8 个供应商/);
  assert.match(view.el('home-overview').text(), /供应商排行/);
  let legendRows = nodes.filter((item) => item.className.startsWith('model-chart-legend-item'));
  assert.equal(legendRows.length, 8);
  assert.match(legendRows[0]?.text() ?? '', /OpenAI Codex500.*2 个模型.*3 次请求/);
  assert.match(legendRows[1]?.text() ?? '', /Anthropic300/);
  assert.match(legendRows[2]?.text() ?? '', /my-relay120/);
  assert.match(legendRows[7]?.text() ?? '', /其他 \(1\)/);

  // Hovering a legend item dims unrelated chart bars.
  legendRows[0]?.listeners.mouseenter?.();
  const bars = nodes.filter((item) => item.attributes.class === 'model-chart-bar');
  assert(bars.some((bar) => bar.style.opacity === '0.22'));
  assert(bars.some((bar) => bar.style.opacity === ''));
  legendRows[0]?.listeners.mouseleave?.();
  assert(bars.every((bar) => bar.style.opacity === ''));

  // Clicking a provider drills down into its models and shows a back button.
  legendRows[0]?.listeners.click?.();
  nodes = descendants([view.el('home-overview')]);
  assert.match(view.el('home-overview').text(), /OpenAI Codex · 模型分布/);
  legendRows = nodes.filter((item) => item.className.startsWith('model-chart-legend-item'));
  assert.equal(legendRows.length, 2);
  assert.match(legendRows[0]?.text() ?? '', /gpt-5\.4400/);
  assert.match(legendRows[1]?.text() ?? '', /gpt-5\.4-mini100/);
  clickIn(view.el('home-overview'), '← 全部供应商');
  assert.match(view.el('home-overview').text(), /供应商排行/);

  // Switching to "模型 · 供应商" distinguishes gpt-5.4 across openai-codex and my-relay.
  clickIn(view.el('home-overview'), '模型 · 供应商');
  nodes = descendants([view.el('home-overview')]);
  legendRows = nodes.filter((item) => item.className.startsWith('model-chart-legend-item'));
  assert(legendRows.some((item) => item.text().includes('gpt-5.4 · OpenAI Codex')));
  assert(legendRows.some((item) => item.text().includes('gpt-5.4 · my-relay')));

  // Switching metric to "请求数" displays counts.
  clickIn(view.el('home-overview'), '请求数');
  assert.match(view.el('home-overview').text(), /2 次/);
});

test('pi history labels inferred message usage as an estimate', async () => {
  const view = await page('?session=session', []);
  view.setProjection({
    ...detail,
    inferredUserTokens: { '0': 30 },
    projection: { messages: [{ role: 'user', content: 'question' }], diagnostics: [] },
  });
  await view.poll();
  assert.match(view.el('content').text(), /按 pi 历史用量差值反推 ≈30 token（请求内容未完全验证）/);
});

test('pure pi history is listed without manufacturing proxy requests or usage', async () => {
  const view = await page('', []);
  assert.match(view.el('sessions').text(), /session/);
  assert.match(view.el('home-overview').text(), /0 次请求/);
  assert.doesNotMatch(view.el('home-overview').text(), /999,?999/);
  assert.equal(view.calls.filter((call) => call.path.startsWith('/api/requests/')).length, 0);
});

test('clone session labels inherited and newly used tokens', async () => {
  const view = await page('?session=session', []);
  const clone = {
    ...piSource,
    parentPath: '/fake/original',
    parentAvailable: 1,
    inheritedTokens: 100,
    inheritedReplies: 1,
    inheritedTokenReplies: 1,
    replies: 2,
    tokenReplies: 2,
    cloneCosts: {
      inherited: { amount: 1, covered: 1, count: 1 },
      current: { amount: 2, covered: 1, count: 1 },
    },
    totalTokens: 140,
  };
  view.setSessions([clone]);
  await view.poll();
  assert.match(view.el('session-overview').text(), /原会话继承 100 token；本次新增 40 token/);
  assert.match(
    view.el('session-overview').text(),
    /估算费用 · 继承 \$1\.0000（1\/1 条有费用）；新增 \$2\.0000（1\/1 条有费用）/,
  );
});

test('history never changes actual request count, usage or chart', async () => {
  const view = await page('?session=session', []);
  const history = view.el('content').text();
  assert.match(history, /历史分支 B/);
  assert.match(view.el('session-overview').text(), /共 0 次请求/);
  assert.doesNotMatch(view.el('session-overview').text(), /999,?999/);
  assert.equal(dots(view.el('cache-chart')), 0);
});

test('session overview combines pi usage with captured requests', async () => {
  const view = await page('?session=session');
  view.setSessions([
    {
      ...piSource,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 50,
      cacheWriteTokens: 10,
      cachePairedInputTokens: 160,
      cachePairedReadTokens: 50,
      totalTokens: 180,
      replies: 2,
    },
  ]);
  view.setProjection({
    ...detail,
    projection: {
      ...detail.projection,
      path: [
        {
          id: 'history',
          type: 'message',
          data: {
            message: {
              role: 'assistant',
              usage: { input: 100, cacheRead: 50, cacheWrite: 10, output: 20 },
            },
          },
        },
      ],
    },
  });
  await view.poll();
  const overview = view.el('session-overview').text();
  assert.match(overview, /输入 token170/);
  assert.match(overview, /输出 token25/);
  assert.match(overview, /总 token195/);
  assert.match(overview, /缓存命中 token55/);
  assert.match(overview, /总缓存命中率32\.4%/);
  assert.doesNotMatch(overview, /pi 历史输入 token/);
  assert.match(overview, /可能重复计入/);
  assert.match(overview, /共 1 次请求/);
  assert.equal(dots(view.el('cache-chart')), 2);
});

test('history-only overview shows pi usage and preserves unknown values', async () => {
  const view = await page('?session=session', []);
  view.setSessions([{ ...piSource, inputTokens: 100, outputTokens: 0, totalTokens: 100 }]);
  view.setProjection({
    ...detail,
    projection: {
      ...detail.projection,
      path: [
        {
          id: 'history',
          type: 'message',
          data: {
            message: { role: 'assistant', usage: { input: 100, output: 0 } },
          },
        },
      ],
    },
  });
  await view.poll();
  const overview = view.el('session-overview').text();
  assert.match(overview, /输入 token未知/);
  assert.match(overview, /输出 token0/);
  assert.match(overview, /总 token未知/);
  assert.match(overview, /共 0 次请求/);
});

test('home overview combines visible histories and only complete cache data', async () => {
  const view = await page('', [request]);
  view.setSessions([
    {
      ...piSource,
      inputTokens: 100,
      cacheReadTokens: 50,
      cacheWriteTokens: 10,
      cachePairedInputTokens: 160,
      cachePairedReadTokens: 50,
      outputTokens: 20,
      totalTokens: 180,
    },
    {
      ...piSource,
      id: 'second',
      sessionId: 'second',
      inputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cachePairedInputTokens: 20,
      cachePairedReadTokens: 0,
      outputTokens: 5,
      totalTokens: 25,
    },
    { ...piSource, id: 'missing', sessionId: 'missing', outputTokens: 7, totalTokens: 70 },
    {
      ...piSource,
      id: 'hidden',
      sessionId: 'hidden',
      hidden: true,
      inputTokens: 999,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 999,
      totalTokens: 1998,
    },
  ]);
  view.setCostTotals([
    {
      amount: 0,
      covered: 0,
      count: 4,
      inputTokens: 190,
      outputTokens: 37,
      totalTokens: 220,
      cachedTokens: 55,
      pairedInputTokens: 190,
      inputCount: 3,
      outputCount: 4,
      totalCount: 3,
      cachedCount: 3,
    },
  ]);
  await view.poll();
  const overview = view.el('home-overview').text();
  assert.match(overview, /输入 token190/);
  assert.match(overview, /输出 token37/);
  assert.match(overview, /总 token220/);
  assert.match(overview, /缓存命中 55/);
  assert.match(overview, /总缓存命中率28\.9%/);
  assert.match(overview, /可能重复计入/);
  assert.match(overview, /当前页 1 次请求/);
});

test('failed history replies are marked as excluded with zero context share', async () => {
  const view = await page('?session=session', []);
  view.setProjection({
    ...detail,
    projection: {
      messages: [
        { role: 'user', content: 'question' },
        {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: 'interrupted',
          content: [{ type: 'text', text: 'partial' }],
        },
        { role: 'assistant', stopReason: 'aborted', content: [] },
        { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'complete' }] },
      ],
      diagnostics: [],
    },
    tokens: {
      units: { 'messages[0].content': 2, 'messages[1].content[0]': 8, 'messages[3].content[0]': 4 },
      estimated: 6,
      scale: 1,
    },
  });
  await view.poll();
  const all = (element: Element): Element[] => [element, ...element.children.flatMap(all)];
  const marked = all(view.el('content')).filter((element) =>
    element.className.split(' ').includes('pi-excluded'),
  );
  assert.equal(marked.length, 2);
  assert.ok(
    marked.every(
      (element) => /未进入后续请求/.test(element.text()) && /上下文占比 0%/.test(element.text()),
    ),
  );
  assert.match(marked[0]?.text() ?? '', /partial/);
  assert.doesNotMatch(marked[0]?.text() ?? '', /8 token/);
});

test('updates to another session do not rebuild the selected request', async () => {
  const view = await page('?session=session');
  const round = view.el('content').querySelectorAll('.block-round')[0];
  assert(round);
  round.open = true;
  view.setRecords([request, { ...request, id: 'other', sessionId: 'other' }]);
  await view.poll();
  assert.equal(view.el('content').querySelectorAll('.block-round')[0], round);
  assert.equal(round.open, true);
});

function messageBlock(content: Element, index: number, kind = 'text', position = 0) {
  const message = descendants([content]).find(
    (item) =>
      item.className.split(' ').includes('message') && item.dataset.messageIndex === String(index),
  );
  assert(message, `missing message ${index}`);
  const block = message.children.filter((item) =>
    item.className.split(' ').includes(`block-${kind}`),
  )[position];
  assert(block, `missing ${kind} block ${position} in message ${index}`);
  return block;
}
function rawWrappedBlock(block: Element) {
  openBlock(block);
  const body = block.children.find((item) => item.className === 'block-body');
  assert(body);
  const wrap = descendants([body]).find((item) => item.className === 'json-wrap');
  assert(wrap?.listeners.click);
  wrap.listeners.click();
}
function assertRawWrapped(block: Element) {
  assert.equal(block.open, true, 'the same content block remains expanded');
  assert.equal(block.dataset.view, 'rendered');
  const json = descendants([block]).find((item) => item.className === 'json-view');
  assert.equal(json?.dataset.wrap, 'true', 'JSON wrapping remains selected');
}

test('response arrival preserves nested block views even when thinking is inserted before them', async () => {
  const fixture = {
    ...request,
    state: 'in_progress',
    request: {
      messages: [
        { role: 'user', content: 'older question' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'unchanged' },
            { type: 'text', text: '{"kept":true}' },
          ],
        },
        { role: 'user', content: 'currently running' },
      ],
    },
    response: { ...request.response, complete: false },
  };
  const responses: Record<string, unknown> = { '/api/requests/request-1': fixture };
  const view = await page('?session=session', [fixture], undefined, [], responses);
  openBlock(view.el('content').querySelectorAll('.block-round')[0]);
  rawWrappedBlock(messageBlock(view.el('content'), 1, 'text', 1));
  responses['/api/requests/request-1'] = {
    ...fixture,
    state: 'complete',
    piThinking: { 1: 'newly backfilled thinking' },
    response: { ...request.response, messages: [{ role: 'assistant', content: 'arrived reply' }] },
  };
  view.setRecords([{ ...fixture, state: 'complete' }]);
  await view.poll();
  await tick();
  assert.equal(view.el('content').querySelectorAll('.block-round')[0]?.open, true);
  assertRawWrapped(messageBlock(view.el('content'), 1, 'text', 1));
  assert.equal(
    messageBlock(view.el('content'), 1, 'thinking').open,
    false,
    'a new block does not inherit another block’s expansion',
  );
  assert.match(view.el('content').text(), /arrived reply/);
});

test('delayed token metrics preserve the view chosen after the streamed body arrived', async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const fixture = {
    ...request,
    request: { messages: [{ role: 'user', content: '{"view":"kept"}' }] },
  };
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
      },
    }),
    {
      headers: { 'content-type': 'application/x-ndjson' },
    },
  );
  stream.enqueue(encoder.encode(`${JSON.stringify({ type: 'record', record: fixture })}\n`));
  const view = await page('?session=session', [fixture], undefined, [], {
    '/api/requests/request-1': response,
  });
  rawWrappedBlock(messageBlock(view.el('content'), 0));
  stream.enqueue(
    encoder.encode(
      `${JSON.stringify({ type: 'metrics', tokens: request.tokens, piThinking: { 0: 'added during token calculation' } })}\n`,
    ),
  );
  stream.close();
  await tick();
  await tick();
  assertRawWrapped(messageBlock(view.el('content'), 0));
});

test('following a new request preserves old nested views and keeps new blocks in their default view', async () => {
  const fixture = {
    ...request,
    request: { messages: [{ role: 'user', content: '{"old":true}' }] },
  };
  const view = await page('?session=session', [fixture], undefined, [], {
    '/api/requests/request-1': fixture,
  });
  rawWrappedBlock(messageBlock(view.el('content'), 0));
  view.setLatestRequestMessages([
    ...fixture.request.messages,
    { role: 'user', content: '{"new":true}' },
  ]);
  view.setRecords([{ ...request, id: 'request-2' }, fixture]);
  await view.poll();
  await tick();
  assertRawWrapped(messageBlock(view.el('content'), 0));
  assert.equal(messageBlock(view.el('content'), 1).dataset.view, 'rendered');
});

test('Pi 当前 updates preserve expanded raw blocks from the same context', async () => {
  const current = {
    ...nativeCurrent,
    snapshot: {
      ...nativeCurrent.snapshot,
      systemPrompt: '',
      messages: [{ role: 'user', content: '{"live":true}' }],
    },
  };
  const view = await page(
    '?session=session',
    [request],
    undefined,
    [],
    {},
    undefined,
    undefined,
    current,
  );
  view.el('pi-current').listeners.click?.();
  await tick();
  rawWrappedBlock(messageBlock(view.el('content'), 0));
  view.setPiCurrent({
    ...current,
    snapshotId: 'updated-current',
    snapshot: {
      ...current.snapshot,
      messages: [...current.snapshot.messages, { role: 'assistant', content: 'new response' }],
    },
  });
  await view.poll();
  await tick();
  assertRawWrapped(messageBlock(view.el('content'), 0));
});

test('later animation-frame batches restore existing expanded content', async () => {
  const frames: (() => void)[] = [];
  const fixture = {
    ...request,
    request: {
      messages: Array.from({ length: 12 }, (_, index) => ({
        role: 'user',
        content: JSON.stringify({ index }),
      })),
    },
  };
  const responses: Record<string, unknown> = { '/api/requests/request-1': fixture };
  const view = await page('?session=session', [fixture], undefined, [], responses, frames);
  while (frames.length) frames.shift()?.();
  openBlock(view.el('content').querySelectorAll('.block-round')[10]);
  rawWrappedBlock(messageBlock(view.el('content'), 10));
  view.setRecords([{ ...fixture, state: 'updated' }]);
  await view.poll();
  while (frames.length) frames.shift()?.();
  assertRawWrapped(messageBlock(view.el('content'), 10));
});

test('collapsed content keeps its wrap preference and tool raw views survive a refresh', async () => {
  const fixture = {
    ...request,
    request: {
      messages: [{ role: 'user', content: '{"wrapped":true}' }],
      tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
    },
  };
  const view = await page('?session=session', [fixture], undefined, [], {
    '/api/requests/request-1': fixture,
  });
  const text = messageBlock(view.el('content'), 0);
  rawWrappedBlock(text);
  text.open = false;
  text.listeners.toggle?.();
  const tools = descendants([view.el('content')]).find((item) =>
    item.className.split(' ').includes('block-tools'),
  );
  assert(tools);
  tools.open = true;
  const tool = descendants([tools]).find((item) => item.className === 'tool-item');
  assert(tool);
  openBlock(tool);
  const body = tool.children.find((item) => item.className === 'tool-body');
  assert(body);
  assert.equal(body.listeners.dblclick, undefined);
  const wrap = descendants([body]).find((item) => item.className === 'json-wrap');
  wrap?.listeners.click?.();
  view.setRecords([{ ...fixture, state: 'updated' }]);
  await view.poll();
  const restored = messageBlock(view.el('content'), 0);
  assert.equal(restored.open, false);
  openBlock(restored);
  assert.equal(
    restored.dataset.view,
    'rendered',
    'explicitly closing a block still exits raw view',
  );
  assert.equal(
    descendants([restored]).find((item) => item.className === 'json-view')?.dataset.wrap,
    'true',
  );
  const newTool = descendants([view.el('content')]).find((item) => item.className === 'tool-item');
  assert(newTool);
  assertRawWrapped(newTool);
});

test('a second refresh retains states waiting for later animation frames', async () => {
  const frames: (() => void)[] = [];
  const fixture = {
    ...request,
    request: {
      messages: Array.from({ length: 12 }, (_, index) => ({
        role: 'user',
        content: JSON.stringify({ index }),
      })),
    },
  };
  const view = await page(
    '?session=session',
    [fixture],
    undefined,
    [],
    { '/api/requests/request-1': fixture },
    frames,
  );
  while (frames.length) frames.shift()?.();
  openBlock(view.el('content').querySelectorAll('.block-round')[10]);
  rawWrappedBlock(messageBlock(view.el('content'), 10));
  view.setRecords([{ ...fixture, state: 'first-update' }]);
  await view.poll();
  assert(frames.length > 0, 'the previous refresh still has content waiting for a frame');
  view.setRecords([{ ...fixture, state: 'second-update' }]);
  await view.poll();
  while (frames.length) frames.shift()?.();
  assertRawWrapped(messageBlock(view.el('content'), 10));
});

test('raw request JSON keeps wrapping after a closed block is refreshed', async () => {
  const view = await page('?session=session');
  view.el('raw').listeners.click?.();
  const first = view.el('content').querySelectorAll('details')[0];
  assert(first);
  first.open = true;
  first.listeners.toggle?.();
  descendants([first])
    .find((item) => item.className === 'json-wrap')
    ?.listeners.click?.();
  first.open = false;
  first.listeners.toggle?.();
  view.setRecords([{ ...request, state: 'updated' }]);
  await view.poll();
  const updated = view.el('content').querySelectorAll('details')[0];
  assert(updated);
  assert.equal(updated.open, false);
  updated.open = true;
  updated.listeners.toggle?.();
  assert.equal(
    descendants([updated]).find((item) => item.className === 'json-view')?.dataset.wrap,
    'true',
  );
});

test('explicitly choosing another request does not inherit unrelated block views', async () => {
  const first = {
    ...request,
    request: { messages: [{ role: 'user', content: '{"first":true}' }] },
  };
  const second = {
    ...request,
    id: 'request-2',
    createdAt: '2026-01-02T00:00:00Z',
    request: { messages: [{ role: 'user', content: '{"second":true}' }] },
  };
  const view = await page('?session=session', [second, first], undefined, [], {
    '/api/requests/request-1': first,
    '/api/requests/request-2': second,
  });
  rawWrappedBlock(messageBlock(view.el('content'), 0));
  const chart = view.el('cache-chart').children.find((item) => item.tagName === 'svg');
  const point = chart?.children.find((item) => item.dataset.id === 'request-1');
  assert(point?.listeners.click);
  point.listeners.click();
  await tick();
  const block = messageBlock(view.el('content'), 0);
  assert.equal(block.dataset.view, 'rendered');
  assert.equal(
    descendants([block]).find((item) => item.className === 'json-view')?.dataset.wrap,
    'true',
    'word wrap preference is remembered across requests',
  );
  assert.match(block.text(), /first/);
});

test('updating the selected request preserves expanded content', async () => {
  const view = await page('?session=session');
  const round = view.el('content').querySelectorAll('.block-round')[0];
  assert(round);
  round.open = false;
  view.setRecords([{ ...request, state: 'updated' }]);
  await view.poll();
  assert.equal(view.el('content').querySelectorAll('.block-round')[0]?.open, false);
});

test('following a new request retains the open state of existing content', async () => {
  const view = await page('?session=session');
  const round = view.el('content').querySelectorAll('.block-round')[0];
  assert(round);
  round.open = false;
  view.setRecords([{ ...request, id: 'request-2' }, request]);
  await view.poll();
  assert.equal(view.el('content').querySelectorAll('.block-round')[0]?.open, false);
});

test('history refresh keeps expansion with the same rounds when a round is inserted', async () => {
  const view = await page('?session=session', []);
  const first = { role: 'user', content: '第一轮' };
  const second = { role: 'user', content: '第二轮' };
  view.setProjection({ ...detail, projection: { messages: [first, second], diagnostics: [] } });
  await view.poll();
  await tick();
  let rounds = view.el('content').querySelectorAll('.block-round');
  assert.equal(rounds.length, 2);
  const oldFirst = rounds[0];
  const oldSecond = rounds[1];
  assert(oldFirst && oldSecond);
  oldFirst.open = true;
  oldFirst.listeners.toggle?.();
  oldSecond.open = false;
  view.setProjection({
    ...detail,
    projection: {
      messages: [{ role: 'user', content: '新增轮次' }, first, second],
      diagnostics: [],
    },
  });
  await view.poll();
  await tick();
  rounds = view.el('content').querySelectorAll('.block-round');
  assert.equal(rounds.length, 3);
  assert.equal(rounds[0]?.open, false);
  assert.equal(rounds[1]?.open, true);
  assert.equal(rounds[2]?.open, false);
});

test('double clicking blank space in a round collapses it', async () => {
  const view = await page('?session=session');
  const round = view.el('content').querySelectorAll('.block-round')[0];
  assert(round);
  round.open = true;
  const list = round.children.find((child) => child.className === 'fold-list');
  assert(list);
  assert(round.listeners.dblclick);
  round.listeners.dblclick({ target: list, clientX: 0, button: 0, preventDefault() {} });
  assert.equal(round.open, false);

  round.open = true;
  const message = list.children.find((child) => child.className.split(' ').includes('message'));
  assert(message);
  round.listeners.dblclick({ target: message, clientX: 0, button: 0, preventDefault() {} });
  assert.equal(round.open, false);

  round.open = true;
  const heading = message.children.find((child) => child.tagName === 'h3');
  assert(heading);
  round.listeners.dblclick({ target: heading, clientX: 0, button: 0, preventDefault() {} });
  assert.equal(round.open, true);
});

test('opening a sourced session shows the latest forwarded context including ACP markers', async () => {
  const newer = { ...request, id: 'request-2', createdAt: '2026-01-02T00:00:00Z' };
  const forwardedText = '<acp tokens="2" type="text">m12345</acp>\n最新问题';
  const view = await page(
    `?session=session&source=${encodeURIComponent(piSource.id)}`,
    [newer, request],
    undefined,
    [piSource],
    {
      '/api/requests/request-2': {
        ...newer,
        request: { messages: [{ role: 'user', content: '收到的原文' }] },
        forwardedRequest: { messages: [{ role: 'user', content: forwardedText }] },
      },
    },
  );
  assert.match(view.el('content').text(), /m12345/);
  assert.doesNotMatch(view.el('content').text(), /历史分支 B|收到的原文/);
  const block = descendants([view.el('content')]).find((element) =>
    element.className.split(' ').includes('block-text'),
  );
  const body = block?.children.find((element) => element.className === 'block-body');
  assert(body);
  assert.equal(body.listeners.dblclick, undefined);
  assert.match(body.text(), /m12345/);
});

test('a source arriving later selects the latest capture without requiring a click', async () => {
  const view = await page(
    `?session=session&source=${encodeURIComponent(piSource.id)}`,
    [request],
    undefined,
    [],
  );
  view.setSessions([piSource]);
  await view.poll();
  assert.match(view.el('content').text(), /代理请求/);
  assert.doesNotMatch(view.el('content').text(), /历史分支 B/);
});

test('a history-only session follows its first capture until the user chooses history', async () => {
  const view = await page('?session=session', []);
  assert.match(view.el('content').text(), /历史分支 B/);
  const delayed = view.delayRequest('request-1');
  view.setRecords([request]);
  await view.poll();
  assert.match(view.el('content').text(), /正在加载.*请求/);
  assert.doesNotMatch(view.el('content').text(), /历史分支 B/);
  delayed.resolve(Response.json(request));
  await tick();
  assert.match(view.el('content').text(), /代理请求/);
  await openHistory(view);
  view.setRecords([{ ...request, id: 'request-2' }, request]);
  view.setSessions([{ ...piSource, updatedAt: 'changed' }]);
  await view.poll();
  assert.match(view.el('content').text(), /历史分支 B/);
  assert.doesNotMatch(view.el('content').text(), /后续问题/);
});

test('an ambiguous source does not associate another session capture by default', async () => {
  const view = await page(
    `?session=session&source=${encodeURIComponent(piSource.id)}`,
    [request],
    undefined,
    [piSource, { ...piSource, id: 'another-source' }],
  );
  assert.match(view.el('content').text(), /历史分支 B/);
  assert.match(view.el('content').text(), /实际请求归属不确定/);
  assert.doesNotMatch(view.el('content').text(), /代理请求/);
});

test('a selected request shows its own context instead of the pi history', async () => {
  const view = await page('?session=session');
  await openHistory(view);
  assert.match(view.el('content').text(), /历史分支 B/);
  const dot = view
    .el('cache-chart')
    .children.find((child) => child.tagName === 'svg')
    ?.children.find((child) => child.dataset.id === 'request-1');
  assert(dot?.listeners.click);
  dot.listeners.click();
  await tick();
  const content = view.el('content').text();
  assert.match(content, /代理请求/);
  assert.doesNotMatch(content, /历史分支 B/);
  assert.match(view.el('pi-context-bar').text(), /pi 来源/);
  assert.match(content, /代理请求 · 4 字符/);
  // 分块只覆盖 6/10 token；差额必须显式列出，否则各块百分比加起来只有 60%。
  assert.match(content, /未归入内容块 ≈4 token · 40\.0%/);
  assert.match(view.el('session-overview').text(), /共 1 次请求/);
  assert.match(view.el('session-overview').text(), /输入 token10/);
  assert.equal(dots(view.el('cache-chart')), 1);
});

test('request tab opens the latest capture from history and context returns to the latest capture', async () => {
  const newer = { ...request, id: 'request-2', createdAt: '2026-01-02T00:00:00Z' };
  const view = await page('?session=session', [newer, request]);
  await openHistory(view);
  assert.match(view.el('content').text(), /历史分支 B/);
  view.el('raw').listeners.click?.();
  await tick();
  assert.equal(view.el('raw').attributes['aria-pressed'], 'true');
  assert.match(view.el('content').text(), /实际转发的请求/);
  for (const section of view.el('content').children.filter((item) => item.tagName === 'details'))
    openBlock(section);
  assert.match(view.el('content').text(), /后续问题/);
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const old = chart?.children.find((child) => child.dataset.id === 'request-1');
  assert(old?.listeners.click);
  old.listeners.click();
  await tick();
  assert.doesNotMatch(view.el('content').text(), /后续问题/);
  view.el('conversation').listeners.click?.();
  await tick();
  assert.equal(view.el('conversation').attributes['aria-pressed'], 'true');
  assert.match(view.el('content').text(), /后续问题/);
  assert.doesNotMatch(view.el('content').text(), /实际转发的请求/);
  // Returning to latest also resumes following newly captured requests.
  view.setRecords([{ ...request, createdAt: '2026-01-03T00:00:00Z' }, newer]);
  await view.poll();
  assert.match(view.el('content').text(), /代理请求/);
  assert.doesNotMatch(view.el('content').text(), /后续问题/);
});

for (const tab of ['conversation', 'raw'] as const) {
  test(`choosing ${tab} keeps the selected request when a pi source appears later`, async () => {
    const view = await page('?session=session', [request], undefined, []);
    assert.match(view.el('content').text(), /代理请求/);
    view.el(tab).listeners.click?.();
    view.setSessions([piSource]);
    await view.poll();
    assert.doesNotMatch(view.el('content').text(), /历史分支 B/);
    assert.equal(view.el('delete').disabled, false);
    if (tab === 'raw') assert.match(view.el('content').text(), /实际转发的请求/);
    else assert.match(view.el('content').text(), /代理请求/);
  });
}

test('history-only request tab explains the missing capture and returns to current history', async () => {
  const view = await page('?session=session', []);
  view.el('raw').listeners.click?.();
  await tick();
  assert.equal(view.el('raw').attributes['aria-pressed'], 'true');
  assert.match(view.el('content').text(), /没有.*代理请求/);
  await view.poll();
  assert.match(view.el('content').text(), /没有.*代理请求/);
  view.el('conversation').listeners.click?.();
  await tick();
  assert.equal(view.el('conversation').attributes['aria-pressed'], 'true');
  assert.match(view.el('content').text(), /历史分支 B/);
});

test('latest context follows the first capture when a history-only session gains a request', async () => {
  const view = await page('?session=session', []);
  view.el('conversation').listeners.click?.();
  await tick();
  assert.match(view.el('content').text(), /历史分支 B/);
  view.setRecords([request]);
  await view.poll();
  assert.match(view.el('content').text(), /代理请求/);
  assert.doesNotMatch(view.el('content').text(), /历史分支 B/);
});

test('loading a captured point from history does not keep the history presented as that request', async () => {
  const view = await page('?session=session');
  await openHistory(view);
  const delayed = view.delayRequest('request-1');
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const point = chart?.children.find((child) => child.dataset.id === 'request-1');
  assert(point?.listeners.dblclick);
  point.listeners.dblclick();
  await tick();
  assert.match(view.el('content').text(), /正在加载.*请求/);
  assert.doesNotMatch(view.el('content').text(), /历史分支 B/);
  assert.equal(view.el('delete').disabled, true);
  delayed.resolve(Response.json(request));
  await tick();
  assert.match(view.el('content').text(), /代理请求/);
});

test('failed double click can be retried from both request and context tabs', async () => {
  const view = await page('?session=session');
  await openHistory(view);
  let delayed = view.delayRequest('request-1');
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const point = chart?.children.find((child) => child.dataset.id === 'request-1');
  assert(point?.listeners.click && point.listeners.dblclick);
  // A browser dispatches two click events before a dblclick event.
  point.listeners.click();
  point.listeners.click();
  point.listeners.dblclick();
  delayed.resolve(new Response(null, { status: 503 }));
  await tick();
  assert.match(view.el('content').text(), /请求读取失败.*重试/);

  delayed = view.delayRequest('request-1');
  view.el('raw').listeners.click?.();
  assert.match(view.el('content').text(), /正在加载.*请求/);
  delayed.resolve(new Response(null, { status: 503 }));
  await tick();
  assert.match(view.el('content').text(), /请求读取失败.*重试/);

  delayed = view.delayRequest('request-1');
  view.el('conversation').listeners.click?.();
  assert.match(view.el('content').text(), /正在加载.*请求/);
  delayed.resolve(Response.json(request));
  await tick();
  assert.match(view.el('content').text(), /代理请求/);
});

test('latest context wins over an earlier chart jump whose request loads later', async () => {
  const newer = { ...request, id: 'request-2', createdAt: '2026-01-02T00:00:00Z' };
  const view = await page('?session=session', [newer, request]);
  const delayed = view.delayRequest('request-1');
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const old = chart?.children.find((child) => child.dataset.id === 'request-1');
  assert(old?.listeners.dblclick);
  old.listeners.dblclick();
  await tick();
  view.el('conversation').listeners.click?.();
  await tick();
  assert.match(view.el('content').text(), /后续问题/);
  delayed.resolve(Response.json(request));
  await tick();
  assert.match(view.el('content').text(), /后续问题/);
  assert.equal(pressJumpBack(view), false);
});

test('the pi history remains accessible after opening a captured request', async () => {
  const view = await page('?session=session');
  view.el('conversation').listeners.click?.();
  await tick();
  assert.match(view.el('content').text(), /代理请求/);
  const history = descendants([view.el('pi-context-bar')]).find(
    (element) => element.text() === '查看 pi 历史',
  );
  assert(history?.listeners.click);
  history.listeners.click();
  await tick();
  assert.match(view.el('content').text(), /历史分支 B/);
  view.el('conversation').listeners.click?.();
  await tick();
  assert.match(view.el('content').text(), /代理请求/);
});

test('double clicking a captured point preserves selection and highlights its latest turn', async () => {
  const view = await page('?session=session');
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const dot = chart?.children.find((child) => child.dataset.id === 'request-1');
  assert(dot?.listeners.click && dot.listeners.dblclick);
  dot.listeners.click();
  await tick();
  assert.equal(
    view.el('cache-chart').children.find((child) => child.tagName === 'svg'),
    chart,
  );
  dot.listeners.click();
  await tick();
  dot.listeners.dblclick();
  await tick();
  const round = view.el('content').querySelectorAll('.block-round').at(-1);
  assert(round?.open);
  const message = round.querySelectorAll('.message')[0];
  assert(message?.scrolled);
  assert.match(message.className, /chart-jump-highlight/);
  assert.doesNotMatch(round.className, /chart-jump-highlight/);
  assert.match(message.text(), /代理请求/);
});

for (const [name, messages] of [
  [
    'a user turn with tool results',
    [
      { role: 'user', content: 'earlier question' },
      { role: 'assistant', content: 'earlier reply' },
      { role: 'user', content: 'latest question' },
      { role: 'assistant', content: 'calling a tool' },
      { role: 'tool', content: 'latest tool result' },
    ],
  ],
  [
    'a request without a user turn',
    [
      { role: 'system', content: 'instructions' },
      { role: 'assistant', content: 'calling a tool' },
      { role: 'tool', content: 'latest tool result' },
    ],
  ],
] as const) {
  test(`double clicking a captured point highlights its input and all replies for ${name}`, async () => {
    const captured = {
      ...request,
      request: { messages },
      response: {
        ...request.response,
        messages: [
          { role: 'assistant', content: 'first response message' },
          { role: 'assistant', content: 'second response message' },
        ],
      },
    };
    const view = await page('?session=session', [captured], undefined, [piSource], {
      '/api/requests/request-1': captured,
    });
    const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
    const dot = chart?.children.find((child) => child.dataset.id === 'request-1');
    assert(dot?.listeners.dblclick);
    dot.listeners.dblclick();
    await tick();
    const rendered = view.el('content').querySelectorAll('.message');
    const input = rendered.find((message) => message.text().includes('latest tool result'));
    assert(input?.scrolled);
    assert.match(input.className, /chart-jump-highlight/);
    for (const text of ['first response message', 'second response message']) {
      const reply = rendered.find((message) => message.text().includes(text));
      assert(reply);
      assert.match(reply.className, /chart-jump-highlight/);
      assert.equal(reply.scrolled, false, 'the scroll target stays at the latest input');
    }
    for (const message of rendered) {
      if (!message.text().includes('earlier reply') && !message.text().includes('calling a tool'))
        continue;
      assert.doesNotMatch(message.className, /chart-jump-highlight/);
    }
  });
}

test('double clicking an older captured point shows and highlights that request snapshot', async () => {
  const view = await page('?session=session', [
    { ...request, id: 'request-2', createdAt: '2026-01-02T00:00:00Z' },
    request,
  ]);
  const chart = view.el('context-chart').children.find((child) => child.tagName === 'svg');
  const dot = chart?.children.find((child) => child.dataset.id === 'request-1');
  assert(dot?.listeners.dblclick);
  const delayed = view.delayRequest('request-1');
  view.scroll.y = 180;
  dot.listeners.dblclick();
  view.scroll.y = 60;
  assert.equal(pressJumpBack(view), false);
  delayed.resolve(Response.json(request));
  await tick();
  const rounds = view.el('content').querySelectorAll('.block-round');
  assert.equal(rounds.length, 1);
  assert.match(rounds[0]?.text() ?? '', /代理请求/);
  assert.doesNotMatch(view.el('content').text(), /后续问题/);
  assert(rounds[0]?.querySelectorAll('.message')[0]?.scrolled);
  view.scroll.y = 1200;
  assert.equal(pressJumpBack(view), true);
  assert.equal(view.scroll.y, 180);
  assert.equal(pressJumpBack(view), false);
  assert.equal(pressJumpBack(view, false, 'ArrowRight'), true);
  assert.equal(view.scroll.y, 1200);
});

test('double clicking a historical chart point opens and highlights its historical turn', async () => {
  const view = await page('?session=session', []);
  const message = {
    role: 'assistant',
    content: 'answer',
    usage: { input: 10, cacheRead: 90, cacheWrite: 0 },
  };
  view.setProjection({
    ...detail,
    projection: {
      messages: [
        { role: 'user', content: 'question' },
        { role: 'assistant', content: 'earlier reply' },
        message,
        { role: 'user', content: 'later question' },
      ],
      diagnostics: [],
      projectedEntries: [
        { sourceEntry: { id: 'question' }, messages: [{ role: 'user', content: 'question' }] },
        {
          sourceEntry: { id: 'earlier' },
          messages: [{ role: 'assistant', content: 'earlier reply' }],
        },
        { sourceEntry: { id: 'answer' }, messages: [message] },
        { sourceEntry: { id: 'later' }, messages: [{ role: 'user', content: 'later question' }] },
      ],
      path: [{ id: 'answer', type: 'message', data: { message } }],
    },
  });
  await view.poll();
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const dot = chart?.children.find((child) => child.dataset.id === 'answer');
  assert(dot?.listeners.dblclick);
  view.scroll.y = 420;
  dot.listeners.dblclick();
  await tick();
  assert.ok(!view.calls.some((call) => call.path.includes('leaf=answer')));
  const rounds = view.el('content').querySelectorAll('.block-round');
  assert.equal(rounds.length, 2);
  assert.match(rounds[1]?.text() ?? '', /later question/);
  const round = rounds[0];
  assert(round?.open);
  const messages = round.querySelectorAll('.message');
  assert(messages[2]?.scrolled);
  assert.match(messages[2].className, /chart-jump-highlight/);
  assert.doesNotMatch(messages[1]?.className ?? '', /chart-jump-highlight/);
  assert.doesNotMatch(messages[0]?.className ?? '', /chart-jump-highlight/);
  assert.doesNotMatch(round.className, /chart-jump-highlight/);
  view.scroll.y = 1500;
  assert.equal(pressJumpBack(view), true);
  assert.equal(view.scroll.y, 420);
});

test('jump retains all eight uncompressed historical turns in order', async () => {
  const view = await page('?session=session');
  await openHistory(view);
  const projectedEntries = Array.from({ length: 8 }, (_, index) => {
    const number = index + 1;
    const question = { role: 'user', content: `question ${number}` };
    const answer = {
      role: 'assistant',
      content: `answer ${number}`,
      usage: { input: 10, cacheRead: 90, cacheWrite: 0 },
    };
    return [
      { sourceEntry: { id: `question-${number}` }, messages: [question] },
      { sourceEntry: { id: `answer-${number}` }, messages: [answer] },
    ];
  }).flat();
  const path = projectedEntries.map(({ sourceEntry, messages }) => ({
    id: sourceEntry.id,
    type: 'message',
    data: { message: messages[0] },
  }));
  view.setProjection({
    ...detail,
    projection: {
      messages: projectedEntries.flatMap((entry) => entry.messages),
      diagnostics: [],
      projectedEntries,
      path,
    },
  });
  await view.poll();
  assert.equal(view.el('content').querySelectorAll('.block-round').length, 8);
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const dot = chart?.children.find((child) => child.dataset.id === 'answer-1');
  assert(dot?.listeners.dblclick);
  dot.listeners.dblclick();
  await tick();
  const rounds = view.el('content').querySelectorAll('.block-round');
  assert.equal(rounds.length, 8);
  // 跳转把目标所在的轮展开；其余轮保持折叠，按需展开后内容顺序不变。
  assert.equal(rounds[0]?.open, true, 'jump opens the round that holds its target');
  for (const round of rounds) {
    if (round.open) continue;
    round.open = true;
    round.listeners.toggle?.();
  }
  rounds.forEach((round, index) => {
    assert.match(round.text(), new RegExp(`question ${index + 1}`));
    assert.match(round.text(), new RegExp(`answer ${index + 1}`));
  });
});

test('double clicking a historical point waits for its turn to be appended', async () => {
  const frames: (() => void)[] = [];
  const view = await page('?session=session', [], undefined, [piSource], {}, frames);
  const entries = Array.from({ length: 32 }, (_, index) => {
    const number = index + 1;
    const question = { role: 'user', content: `question ${number}` };
    const answer = {
      role: 'assistant',
      content: `answer ${number}`,
      usage: { input: 10, cacheRead: 90, cacheWrite: 0 },
    };
    return [
      { sourceEntry: { id: `question-${number}` }, messages: [question] },
      { sourceEntry: { id: `answer-${number}` }, messages: [answer] },
    ];
  }).flat();
  view.setProjection({
    ...detail,
    projection: {
      messages: entries.flatMap((entry) => entry.messages),
      diagnostics: [],
      projectedEntries: entries,
      path: entries.map(({ sourceEntry, messages }) => ({
        id: sourceEntry.id,
        type: 'message',
        data: { message: messages[0] },
      })),
    },
  });
  await view.poll();
  while (frames.length) {
    for (const frame of frames.splice(0)) frame();
  }
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const dot = chart?.children.find((child) => child.dataset.id === 'answer-18');
  assert(dot?.listeners.dblclick);
  dot.listeners.dblclick();
  await tick();
  const target = () =>
    view
      .el('content')
      .querySelectorAll('.message')
      .find((message) => message.dataset.historyEntry === 'answer-18');
  while (frames.length && !target()?.scrolled) {
    for (const frame of frames.splice(0)) frame();
    await tick();
  }
  assert(target()?.scrolled, 'the target should be visible after its turn is appended');
  assert.match(target()?.className ?? '', /chart-jump-highlight/);
  assert.ok(frames.length, 'jump should not wait for later turns');
  assert.ok(!view.calls.some((call) => call.path.includes('leaf=answer-18')));
  assert.doesNotMatch(view.el('meta').text(), /无法在当前上下文中定位/);
});

test('double clicking a captured point waits for its latest turn to be appended', async () => {
  const frames: (() => void)[] = [];
  const messages = Array.from({ length: 20 }, (_, index) => ({
    role: 'user',
    content: `question ${index + 1}`,
  }));
  const longRequest = { ...request, request: { messages } };
  const view = await page(
    '?session=session',
    [longRequest],
    undefined,
    [piSource],
    { '/api/requests/request-1': longRequest },
    frames,
  );
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const dot = chart?.children.find((child) => child.dataset.id === 'request-1');
  assert(dot?.listeners.dblclick);
  dot.listeners.dblclick();
  await tick();
  while (frames.length) {
    for (const frame of frames.splice(0)) frame();
    await tick();
  }
  const target = view
    .el('content')
    .querySelectorAll('.message')
    .find((message) => message.dataset.messageIndex === '19');
  assert(target?.scrolled, 'the latest message should be visible after its turn is appended');
  assert.match(target.className, /chart-jump-highlight/);
  assert.doesNotMatch(view.el('meta').text(), /无法在当前上下文中定位/);
});

test('switching to the raw tab cancels a chart jump waiting for more frames', async () => {
  const frames: (() => void)[] = [];
  const messages = Array.from({ length: 20 }, (_, index) => ({
    role: 'user',
    content: `question ${index + 1}`,
  }));
  const longRequest = { ...request, request: { messages } };
  const view = await page(
    '?session=session',
    [longRequest],
    undefined,
    [piSource],
    { '/api/requests/request-1': longRequest },
    frames,
  );
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const dot = chart?.children.find((child) => child.dataset.id === 'request-1');
  assert(dot?.listeners.dblclick);
  dot.listeners.dblclick();
  await tick();
  assert.ok(frames.length, 'the target should still be waiting for a frame');
  view.el('raw').listeners.click?.();
  while (frames.length) {
    for (const frame of frames.splice(0)) frame();
    await tick();
  }
  assert.equal(view.el('raw').attributes['aria-pressed'], 'true');
  assert.match(view.el('content').text(), /收到的原始请求/);
  assert.doesNotMatch(view.el('meta').text(), /无法在当前上下文中定位/);
});

test('a matched captured point opens its own request even when history and later requests differ', async () => {
  const first = { ...request, responseId: 'same-response' };
  const view = await page('?session=session', [
    { ...request, id: 'request-2', createdAt: '2026-01-02T00:00:00Z' },
    first,
  ]);
  view.setLatestRequestMessages([{ role: 'user', content: '压缩后的新问题' }]);
  const message = {
    role: 'assistant',
    content: '原来的回答',
    responseId: 'same-response',
    usage: { input: 10, cacheRead: 90, cacheWrite: 0 },
  };
  view.setProjection({
    ...detail,
    projection: {
      messages: [{ role: 'user', content: '原来的问题' }, message],
      diagnostics: [],
      projectedEntries: [
        { sourceEntry: { id: 'question' }, messages: [{ role: 'user', content: '原来的问题' }] },
        { sourceEntry: { id: 'answer' }, messages: [message] },
      ],
      path: [{ id: 'answer', type: 'message', data: { message } }],
    },
  });
  await view.poll();
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const dot = chart?.children.find((child) => child.dataset.id === 'request-1');
  assert(dot?.listeners.dblclick);
  dot.listeners.dblclick();
  await tick();
  const target = view.el('content').querySelectorAll('.message')[0];
  assert(target?.scrolled);
  assert.match(target.className, /chart-jump-highlight/);
  assert.match(target.text(), /代理请求/);
  assert.doesNotMatch(view.el('content').text(), /原来的回答|压缩后的新问题/);
});

test('a compacted historical point opens its original context without changing the chart', async () => {
  const view = await page('?session=session', []);
  const message = {
    role: 'assistant',
    content: 'old answer',
    usage: { input: 10, cacheRead: 90, cacheWrite: 0 },
  };
  const current = { role: 'user', content: 'current question' };
  view.setProjection({
    ...detail,
    projection: {
      messages: [current],
      diagnostics: [],
      projectedEntries: [{ sourceEntry: { id: 'current' }, messages: [current] }],
      path: [{ id: 'old', type: 'message', data: { message } }],
    },
  });
  view.setHistoricalProjection({
    ...detail,
    projection: {
      messages: [{ role: 'user', content: 'old question' }, message],
      diagnostics: [],
      projectedEntries: [
        { sourceEntry: { id: 'question' }, messages: [{ role: 'user', content: 'old question' }] },
        { sourceEntry: { id: 'old' }, messages: [message] },
      ],
      path: [{ id: 'old', type: 'message', data: { message } }],
    },
  });
  await view.poll();
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const dot = chart?.children.find((child) => child.dataset.id === 'old');
  assert(dot?.listeners.dblclick);
  dot.listeners.dblclick();
  await tick();
  assert.match(view.el('content').text(), /old question/);
  assert.match(view.el('content').text(), /正在查看当前历史上下文/);
  assert.match(view.el('content').text(), /current question/);
  const target = view.el('content').querySelectorAll('.message')[1];
  assert(target?.scrolled);
  assert.match(target.className, /chart-jump-highlight/);
  assert.equal(
    view.el('cache-chart').children.find((child) => child.tagName === 'svg'),
    chart,
  );
  await view.poll();
  assert.match(view.el('content').text(), /old question/);
  const back = descendants(view.elements.values()).find(
    (element) => element.text() === '返回当前历史',
  );
  assert(back?.listeners.click);
  back.listeners.click();
  await tick();
  assert.match(view.el('content').text(), /current question/);
});

test('a compacted point waits for its older context to be appended', async () => {
  const frames: (() => void)[] = [];
  const view = await page('?session=session', [], undefined, [piSource], {}, frames);
  const old = {
    role: 'assistant',
    content: 'old answer',
    usage: { input: 10, cacheRead: 90, cacheWrite: 0 },
  };
  const current = { role: 'user', content: 'current question' };
  const entries = Array.from({ length: 20 }, (_, index) => [
    { sourceEntry: { id: `question-${index}` }, messages: [{ role: 'user', content: 'question' }] },
    {
      sourceEntry: { id: index === 17 ? 'old' : `reply-${index}` },
      messages: [index === 17 ? old : { role: 'assistant', content: 'reply' }],
    },
  ]).flat();
  view.setProjection({
    ...detail,
    projection: {
      messages: [current],
      diagnostics: [],
      projectedEntries: [{ sourceEntry: { id: 'current' }, messages: [current] }],
      path: [{ id: 'old', type: 'message', data: { message: old } }],
    },
  });
  view.setHistoricalProjection({
    ...detail,
    projection: {
      messages: entries.flatMap((entry) => entry.messages),
      diagnostics: [],
      projectedEntries: entries,
    },
  });
  await view.poll();
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const dot = chart?.children.find((child) => child.dataset.id === 'old');
  assert(dot?.listeners.dblclick);
  dot.listeners.dblclick();
  await tick();
  while (frames.length) {
    for (const frame of frames.splice(0)) frame();
    await tick();
  }
  const target = view
    .el('content')
    .querySelectorAll('.message')
    .find((message) => message.dataset.historyEntry === 'old');
  assert(target?.scrolled, 'the compacted target should be visible after its turn is appended');
  assert.match(target.className, /chart-jump-highlight/);
  assert.doesNotMatch(view.el('meta').text(), /无法在当前上下文中定位/);
});

test('a missing historical target keeps the current context and reports the failure', async () => {
  const view = await page('?session=session', []);
  const old = {
    role: 'assistant',
    content: 'old answer',
    usage: { input: 10, cacheRead: 90, cacheWrite: 0 },
  };
  const current = { role: 'user', content: 'current question' };
  view.setProjection({
    ...detail,
    projection: {
      messages: [current],
      diagnostics: [],
      projectedEntries: [{ sourceEntry: { id: 'current' }, messages: [current] }],
      path: [{ id: 'old', type: 'message', data: { message: old } }],
    },
  });
  await view.poll();
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const dot = chart?.children.find((child) => child.dataset.id === 'old');
  assert(dot?.listeners.dblclick);
  dot.listeners.dblclick();
  await tick();
  assert.match(view.el('content').text(), /current question/);
  assert.match(view.el('meta').text(), /无法在当前上下文中定位/);
});

test('polling keeps a selected historical point when sources or requests change', async () => {
  const view = await page('?session=session');
  const message = {
    role: 'assistant',
    content: 'answer',
    usage: { input: 10, cacheRead: 90, cacheWrite: 0 },
  };
  view.setProjection({
    ...detail,
    projection: {
      messages: [
        { role: 'user', content: 'question' },
        { role: 'assistant', content: 'earlier reply' },
        message,
        { role: 'user', content: 'later question' },
      ],
      diagnostics: [],
      projectedEntries: [
        { sourceEntry: { id: 'question' }, messages: [{ role: 'user', content: 'question' }] },
        {
          sourceEntry: { id: 'earlier' },
          messages: [{ role: 'assistant', content: 'earlier reply' }],
        },
        { sourceEntry: { id: 'answer' }, messages: [message] },
        { sourceEntry: { id: 'later' }, messages: [{ role: 'user', content: 'later question' }] },
      ],
      path: [{ id: 'answer', type: 'message', data: { message } }],
    },
  });
  await view.poll();
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const dot = chart?.children.find((child) => child.dataset.id === 'answer');
  assert(dot?.listeners.dblclick);
  dot.listeners.dblclick();
  await tick();
  const round = view.el('content').querySelectorAll('.block-round')[0];
  assert(round?.open);
  view.setSessions([{ ...piSource, updatedAt: 'changed' }]);
  view.setRecords([request, { ...request, id: 'other', sessionId: 'other' }]);
  await view.poll();
  assert.match(view.el('content').text(), /正在查看当前历史上下文/);
  assert.equal(view.el('content').querySelectorAll('.block-round')[0]?.open, true);
});

test('history displays per-reply usage from the complete selected branch including before compaction', async () => {
  const view = await page('?session=session', []);
  view.setProjection({
    ...detail,
    projection: {
      messages: [],
      diagnostics: [],
      path: [
        {
          id: 'a1',
          type: 'message',
          data: {
            message: {
              role: 'assistant',
              model: 'm1',
              usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 10, totalTokens: 170 },
            },
          },
        },
        { id: 'compaction', type: 'compaction', data: {} },
        {
          id: 'a2',
          type: 'message',
          data: {
            message: {
              role: 'assistant',
              model: 'm2',
              usage: { input: 20, output: 2, cacheRead: 0 },
            },
          },
        },
      ],
    },
  });
  await view.poll();
  const text = view.el('content').text();
  assert.doesNotMatch(text, /历史逐次用量/);
  const chart = view.el('cache-chart');
  assert.match(chart.text(), /pi 历史/);
  assert.equal(dots(chart), 2);
  const a2Dot = descendants([chart]).find((child) => child.dataset.id === 'a2');
  assert.equal(a2Dot?.attributes.class, 'chart-dot unknown');
  assert.match(a2Dot?.text() ?? '', /命中率 未知/);
  assert.match(chart.text(), /命中率 31\.3%/);
  assert.match(chart.text(), /输入 160 · 缓存 50/);
});

test('chart marks missing usage with distinct unknown dots and bridge without inventing zero', async () => {
  const view = await page('?session=session', []);
  const message = (read: number) => ({
    role: 'assistant',
    usage: { input: 100 - read, cacheRead: read, cacheWrite: 0 },
  });
  view.setProjection({
    ...detail,
    projection: {
      messages: [],
      diagnostics: [],
      path: [
        { id: 'a', type: 'message', data: { message: message(90) } },
        { id: 'b', type: 'message', data: { message: { role: 'assistant' } } },
        { id: 'c', type: 'message', data: { message: message(80) } },
      ],
    },
  });
  await view.poll();
  const svg = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  assert(svg);
  assert.equal(dots(svg), 3);
  const missingDot = svg.children.find((child) => child.dataset.id === 'b');
  assert.equal(missingDot?.attributes.class, 'chart-dot unknown');
  assert.match(missingDot?.text() ?? '', /命中率 未知 · 输入 未知 · 缓存 未知/);
  const bridges = svg.children.filter((child) => child.attributes.class === 'chart-line chart-gap');
  assert.equal(bridges.length, 1);
  assert.equal(bridges[0]?.attributes.points?.split(' ').length, 2);
  assert.match(view.el('cache-chart').text(), /紫色实线与紫色圆点/);
  assert.doesNotMatch(view.el('cache-chart').text(), /虚线表示/);
});

function denseChartRecords(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    ...request,
    id: `zoom-${index}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    request: { messages: [{ role: 'user', content: `缩放请求 ${index}` }] },
  })).reverse();
}

async function denseChartPage(records: { id: string }[]) {
  return page(
    '?session=session',
    records,
    undefined,
    [],
    Object.fromEntries(records.map((record) => [`/api/requests/${record.id}`, record])),
  );
}

type ChartPage = Awaited<ReturnType<typeof page>>;
type ChartId = 'cache-chart' | 'context-chart';
function chart(view: ChartPage, id: ChartId = 'cache-chart'): Element {
  const result = view.el(id).children.find((child) => child.tagName === 'svg');
  assert(result, `missing ${id} plot`);
  return result;
}
function chartButtons(view: ChartPage): Element[] {
  return descendants([view.el('cache-chart')]).filter(
    (element) => element.tagName === 'button' && element.textContent === '回到原始',
  );
}
function chartX(graph: Element, index: number, count: number): number {
  const width = Number(graph.attributes.viewBox?.split(' ')[2]);
  const rect = graph.getBoundingClientRect();
  return rect.left + ((46 + (index / (count - 1)) * (width - 60)) / width) * rect.width;
}
function chartYScale(graph: Element, max: number): (value: number) => number {
  const grid = graph.children.filter((child) => child.attributes.class === 'chart-grid');
  const top = Number(grid[0]?.attributes.y1);
  const bottom = Number(grid[grid.length - 1]?.attributes.y1);
  return (value) => bottom - (value / max) * (bottom - top);
}
function chartAreas(graph: Element): Element[] {
  return graph.children.filter((child) => child.attributes.class === 'chart-cache-area');
}
function mouse(clientX: number, button = 0): TestMouseEvent {
  return { clientX, button, preventDefault: () => {} };
}
function dragChart(
  view: ChartPage,
  from: number,
  to: number,
  count: number,
  id: ChartId = 'cache-chart',
): void {
  const graph = chart(view, id);
  assert(graph.listeners.mousedown, 'dragging starts on the chart');
  graph.listeners.mousedown(mouse(chartX(graph, from, count)));
  view.dispatchDocument('mousemove', mouse(chartX(graph, (from + to) / 2, count)));
  const brush = graph.children.find((child) => child.attributes.class === 'chart-brush');
  assert(brush, 'the selected range is shown during the drag');
  assert.equal(brush.attributes.visibility, 'visible');
  assert(Number(brush.attributes.width) > 0);
  view.dispatchDocument('mouseup', mouse(chartX(graph, to, count)));
  assert(!view.documentListening('mousemove') && !view.documentListening('mouseup'));
}
function resetChart(view: ChartPage): void {
  const buttons = chartButtons(view);
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0]?.textContent, '回到原始');
  assert(buttons[0]?.listeners.click);
  buttons[0].listeners.click();
}

test('the home overview does not report zero coverage before totals load', async () => {
  const pending = Promise.withResolvers<Response>();
  const view = await page('', [], undefined, [], {}, undefined, pending.promise);
  const overview = view.el('home-overview');
  assert.match(overview.text(), /正在加载/);
  assert.doesNotMatch(overview.text(), /0\/0 条记录有(?:数据|费用)/);
  pending.resolve(
    Response.json([{ amount: 1, covered: 1, count: 1, inputTokens: 20, inputCount: 1 }]),
  );
  await tick();
  assert.match(overview.text(), /1\/1 条记录有费用/);
});

test('the home overview shows a failed totals load without reporting zero coverage', async () => {
  const pending = Promise.withResolvers<Response>();
  const view = await page('', [], undefined, [], {}, undefined, pending.promise);
  pending.resolve(new Response(null, { status: 500 }));
  await tick();
  assert.match(view.el('home-overview').text(), /汇总读取失败/);
  assert.doesNotMatch(view.el('home-overview').text(), /0\/0 条记录有(?:数据|费用)/);
});

test('interactive chart controls have accessible roles and labels', async () => {
  const view = await denseChartPage(denseChartRecords(3));
  const graph = chart(view);
  assert.equal(graph.attributes.role, 'group');
  const point = graph.children.find((item) => item.dataset.id === 'zoom-1');
  assert.equal(point?.attributes.role, 'button');
  assert.match(point?.attributes['aria-label'] ?? '', /输入/);
  assert.equal(point?.attributes['aria-pressed'], 'false');
  point?.listeners.click?.();
  await tick();
  assert.equal(point?.attributes['aria-pressed'], 'true');
});

test('requests without measured usage remain selectable from the chart controls', async () => {
  const records = denseChartRecords(3).map((item) => ({ ...item, usage: null }));
  const view = await denseChartPage(records);
  const unknownDots = chart(view).children.filter((child) => child.tagName === 'circle');
  assert.equal(unknownDots.length, 3);
  assert(unknownDots.every((dot) => /\bunknown\b/.test(dot.attributes.class ?? '')));
  assert(unknownDots.every((dot) => /命中率 未知/.test(dot.text())));
  const previous = descendants([view.el('cache-chart')]).find(
    (item) => item.tagName === 'button' && item.textContent === '上一条请求',
  );
  assert(previous?.listeners.click);
  previous.listeners.click();
  await tick();
  assert.match(view.el('content').text(), /缩放请求 1/);
  const buttons = () =>
    descendants([view.el('cache-chart')]).filter((item) => item.tagName === 'button');
  buttons()
    .find((item) => item.textContent === '上一条请求')
    ?.listeners.click?.();
  await tick();
  assert.match(view.el('content').text(), /缩放请求 0/);
  assert.equal(buttons().find((item) => item.textContent === '上一条请求')?.disabled, true);
  buttons()
    .find((item) => item.textContent === '下一条请求')
    ?.listeners.click?.();
  await tick();
  assert.match(view.el('content').text(), /缩放请求 1/);
});

test('context size chart plots measured input, including zero, and leaves missing values unknown', async () => {
  assert(html.indexOf('id="cache-chart"') < html.indexOf('id="context-chart"'));
  const usage = [
    { prompt_tokens: 0 },
    { prompt_tokens: 100 },
    null,
    { prompt_tokens: 200, cached_tokens: 0 },
    { prompt_tokens: -1 },
  ];
  const records = denseChartRecords(5).map((record) => ({
    ...record,
    usage: usage[Number(record.id.split('-')[1])],
  }));
  const view = await denseChartPage(records);
  const graph = chart(view, 'context-chart');
  assert.match(view.el('context-chart').text(), /上下文大小/);
  assert.match(view.el('context-chart').text(), /输入 token/);
  const measuredDots = (svg: Element) =>
    svg.children.filter(
      (child) => child.tagName === 'circle' && !/\bunknown\b/.test(child.attributes.class ?? ''),
    );
  const unknownDots = (svg: Element) =>
    svg.children.filter(
      (child) => child.tagName === 'circle' && /\bunknown\b/.test(child.attributes.class ?? ''),
    );
  assert.equal(dots(graph), 5);
  assert.equal(measuredDots(graph).length, 3);
  assert.equal(unknownDots(graph).length, 2);
  assert.equal(dots(chart(view)), 5, 'both charts align dot-for-dot with unknown markers');
  assert.equal(
    measuredDots(chart(view)).length,
    1,
    'input can be known even when cache data is missing',
  );
  assert.equal(unknownDots(chart(view)).length, 4);
  const points = ['zoom-0', 'zoom-1', 'zoom-3'].map((id) =>
    graph.children.find((child) => child.dataset.id === id),
  );
  assert(points.every(Boolean));
  const [zero, middle, largest] = points.map((point) => Number(point?.attributes.cy));
  assert(zero !== undefined && middle !== undefined && largest !== undefined);
  assert(zero > middle && middle > largest);
  assert.equal(middle, (zero + largest) / 2, 'the vertical position reflects input tokens');
  assert.match(points[0]?.text() ?? '', /输入 0/);
  assert.match(points[2]?.text() ?? '', /输入 200/);
  assert(
    graph.children.some((child) => child.attributes.class === 'chart-line chart-gap'),
    'a missing input is bridged by an unknown-color line without inventing a measurement',
  );
});

test('both charts mark a failed Pi replay with placeholder zero usage as unknown', async () => {
  const zero = { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 };
  const measured = { prompt_tokens: 100, completion_tokens: 5, cached_tokens: 0 };
  const records = denseChartRecords(5).map((record) => {
    const placeholder = record.id === 'zoom-1';
    const partial = record.id === 'zoom-4';
    return {
      ...record,
      usage: placeholder || record.id === 'zoom-3' ? zero : measured,
      ...(placeholder || partial ? { source: 'pi-offline', complete: false } : {}),
    };
  });
  const view = await denseChartPage(records);
  for (const graph of [chart(view), chart(view, 'context-chart')]) {
    const placeholder = graph.children.find((point) => point.dataset.id === 'zoom-1');
    assert(placeholder, 'placeholder replay stays aligned as an unknown dot');
    assert.match(placeholder.attributes.class ?? '', /\bunknown\b/);
    assert.match(placeholder.attributes.class ?? '', /\bincomplete\b/);
    assert.match(placeholder.text(), /输入 未知 · 缓存 未知/);
    const partial = graph.children.find((point) => point.dataset.id === 'zoom-4');
    assert(partial);
    assert.doesNotMatch(partial.attributes.class ?? '', /\bunknown\b/);
  }
  const input = chart(view, 'context-chart');
  assert.equal(
    input.children.filter((line) => line.attributes.class === 'chart-line chart-gap').length,
    1,
  );
  assert.match(
    input.children.find((point) => point.dataset.id === 'zoom-3')?.text() ?? '',
    /输入 0/,
  );
});

test('context size chart shades cached tokens at their share of the input', async () => {
  const usage = [
    { prompt_tokens: 100, cached_tokens: 25 },
    { prompt_tokens: 200, cached_tokens: 150 },
    { prompt_tokens: 300, cached_tokens: 0 },
  ];
  const records = denseChartRecords(3).map((record) => ({
    ...record,
    usage: usage[Number(record.id.split('-')[1])],
  }));
  const view = await denseChartPage(records);
  const graph = chart(view, 'context-chart');
  const areas = chartAreas(graph);
  assert.equal(areas.length, 1);
  const scale = chartYScale(graph, 300);
  const numbers = (areas[0]?.attributes.d ?? '').match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  assert(numbers.length >= 6);
  const [firstY, secondY, thirdY] = [numbers[1], numbers[3], numbers[5]];
  assert(firstY !== undefined && secondY !== undefined && thirdY !== undefined);
  assert(Math.abs(firstY - scale(25)) < 0.01);
  assert(Math.abs(secondY - scale(150)) < 0.01);
  assert(Math.abs(thirdY - scale(0)) < 0.01);
  assert.equal(chartAreas(chart(view)).length, 0, 'only the context chart has a cached share');
  const second = graph.children.find((child) => child.dataset.id === 'zoom-1');
  assert.match(second?.text() ?? '', /缓存占比 75\.0%/);
});

test('context size chart leaves missing and inconsistent cache counts unpainted', async () => {
  const usage = [
    { prompt_tokens: 100, cached_tokens: 20 },
    { prompt_tokens: 200, cached_tokens: 100 },
    { prompt_tokens: 300 },
    { prompt_tokens: 400, cached_tokens: 150 },
    { prompt_tokens: 500, cached_tokens: 250 },
    { prompt_tokens: 50, cached_tokens: 80 },
  ];
  const records = denseChartRecords(6).map((record) => ({
    ...record,
    usage: usage[Number(record.id.split('-')[1])],
  }));
  const view = await denseChartPage(records);
  const graph = chart(view, 'context-chart');
  const areas = chartAreas(graph);
  assert.equal(areas.length, 2, 'a missing count breaks the filled band instead of drawing zero');
  const scale = chartYScale(graph, 500);
  const first = (areas[0]?.attributes.d ?? '').match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  const second = (areas[1]?.attributes.d ?? '').match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
  const firstY = first[1];
  const secondY = second[1];
  assert(firstY !== undefined && secondY !== undefined);
  assert(Math.abs(firstY - scale(20)) < 0.01);
  assert(Math.abs(secondY - scale(150)) < 0.01);
  assert.equal(second.length, 8, 'the cached count above the input is not painted');
});

test('context size chart includes pi cached input and preserves incomplete usage as unknown', async () => {
  const view = await page('?session=session', []);
  view.setProjection({
    ...detail,
    projection: {
      messages: [],
      diagnostics: [],
      path: [
        {
          id: 'complete',
          type: 'message',
          data: {
            message: { role: 'assistant', usage: { input: 10, cacheRead: 90, cacheWrite: 5 } },
          },
        },
        {
          id: 'partial',
          type: 'message',
          data: { message: { role: 'assistant', usage: { input: 30, cacheRead: 10 } } },
        },
        {
          id: 'zero',
          type: 'message',
          data: {
            message: { role: 'assistant', usage: { input: 0, cacheRead: 0, cacheWrite: 0 } },
          },
        },
      ],
    },
  });
  await view.poll();
  const graph = chart(view, 'context-chart');
  assert.equal(dots(graph), 3);
  assert.match(
    graph.children.find((child) => child.dataset.id === 'complete')?.text() ?? '',
    /输入 105/,
  );
  assert.match(graph.children.find((child) => child.dataset.id === 'zero')?.text() ?? '', /输入 0/);
  const partial = graph.children.find((child) => child.dataset.id === 'partial');
  assert.equal(partial?.attributes.class, 'chart-dot unknown');
  assert.match(partial?.text() ?? '', /输入 未知/);
});

test('context size chart keeps captured input when matched pi usage is incomplete', async () => {
  const view = await page('?session=session', [
    { ...request, responseId: 'same', usage: { prompt_tokens: 120, cached_tokens: 90 } },
  ]);
  view.setProjection({
    ...detail,
    projection: {
      messages: [],
      diagnostics: [],
      path: [
        {
          id: 'history',
          type: 'message',
          data: {
            message: {
              role: 'assistant',
              responseId: 'same',
              usage: { input: 20, cacheRead: 50, output: 10 },
            },
          },
        },
      ],
    },
  });
  await view.poll();
  const graph = chart(view, 'context-chart');
  assert.equal(dots(graph), 1);
  assert.match(
    graph.children.find((child) => child.dataset.id === 'request-1')?.text() ?? '',
    /输入 120/,
  );
});

test('context size chart shares brush zoom, reset and point selection with the cache chart', async () => {
  const view = await denseChartPage(denseChartRecords(256));
  assert.equal(dots(chart(view, 'context-chart')), 0);
  dragChart(view, 96, 159, 256, 'context-chart');
  assert.equal(dots(chart(view)), 64);
  assert.equal(dots(chart(view, 'context-chart')), 64);
  assert.match(view.el('cache-chart').text(), /97.*160/);
  assert.match(view.el('context-chart').text(), /97.*160/);
  const shaded = chartAreas(chart(view, 'context-chart'));
  assert(shaded.length, 'the cached share survives zooming');
  assert.match(shaded[0]?.attributes['clip-path'] ?? '', /url\(#context-chart-plot-clip\)/);
  dragChart(view, 30, 10, 64);
  assert.equal(dots(chart(view, 'context-chart')), 21);
  assert.match(view.el('context-chart').text(), /107.*127/);
  const cache = chart(view);
  const context = chart(view, 'context-chart');
  const cachePoint = cache.children.find((child) => child.dataset.id === 'zoom-106');
  const contextPoint = context.children.find((child) => child.dataset.id === 'zoom-106');
  assert(cachePoint && contextPoint?.listeners.click && contextPoint.listeners.dblclick);
  contextPoint.listeners.click();
  await tick();
  assert.equal(chart(view), cache, 'a click preserves both double-click targets');
  assert.equal(chart(view, 'context-chart'), context);
  assert.match(cachePoint.attributes.class ?? '', /selected/);
  assert.match(contextPoint.attributes.class ?? '', /selected/);
  contextPoint.listeners.dblclick();
  await tick();
  assert.match(view.el('content').text(), /缩放请求 106/);
  assert(
    view
      .el('content')
      .querySelectorAll('.message')
      .some((item) => item.scrolled),
  );
  const reset = descendants([view.el('context-chart')]).find(
    (item) => item.tagName === 'button' && item.textContent === '回到原始',
  );
  assert(reset?.listeners.click, 'context chart provides its own reset button');
  reset.listeners.click();
  assert.equal(dots(chart(view)), 0);
  assert.equal(dots(chart(view, 'context-chart')), 0);
});

test('both charts remeasure when the second chart changes the available width', async () => {
  const records = denseChartRecords(25);
  const responses = Object.fromEntries(
    records.map((record) => [`/api/requests/${record.id}`, record]),
  );
  const frames: (() => void)[] = [];
  const view = await page('?session=session', records, undefined, [piSource], responses, frames);
  while (frames.length) {
    frames.shift()?.();
    await tick();
  }
  const cache = view.el('cache-chart');
  const context = view.el('context-chart');
  let contextRendered = false;
  Object.defineProperty(cache, 'clientWidth', {
    get: () => (contextRendered ? 600 : 800),
  });
  context.clientWidth = 600;
  const replaceContext = context.replaceChildren.bind(context);
  context.replaceChildren = (...children) => {
    contextRendered = true;
    replaceContext(...children);
  };
  view.resize();
  assert(frames.length);
  frames.shift()?.();
  assert.equal(chart(view).attributes.viewBox?.split(' ')[2], '800');
  assert(frames.length, 'the first chart must be remeasured after both charts render');
  frames.shift()?.();
  assert.equal(chart(view).attributes.viewBox?.split(' ')[2], '600');
  assert.equal(chart(view, 'context-chart').attributes.viewBox?.split(' ')[2], '600');
});

test('dragging a dense chart zooms the selection and keeps double click working', async () => {
  const records = denseChartRecords(256);
  const view = await denseChartPage(records);
  const section = view.el('cache-chart');
  assert.equal(dots(chart(view)), 0);
  const background = chart(view).children.find((child) => child.attributes.class === 'chart-hit');
  assert(background && Number(background.attributes.width) > 0);
  assert(chart(view).children.some((child) => child.attributes.class === 'chart-line'));
  assert.match(section.text(), /圆点.*隐藏/);
  assert.equal(chartButtons(view).length, 0, 'the full chart needs no controls');

  dragChart(view, 96, 159, 256);
  assert.equal(dots(chart(view)), 64);
  assert.match(section.text(), /97.*160/);
  dragChart(view, 30, 10, 64);
  assert.equal(dots(chart(view)), 21, 'reverse drags zoom inside the current range');
  assert.match(section.text(), /107.*127/);
  const zoomed = chart(view);
  const point = zoomed.children.find((child) => child.dataset.id === 'zoom-106');
  assert(point?.listeners.click && point.listeners.dblclick && zoomed.listeners.mousedown);
  for (let click = 0; click < 2; click++) {
    const at = mouse(chartX(zoomed, 0, 21));
    zoomed.listeners.mousedown(at); // The point's mousedown bubbles to the chart.
    view.dispatchDocument('mouseup', at);
    point.listeners.click();
    await tick();
    assert.equal(chart(view), zoomed, 'a click does not replace the double-click target');
  }
  point.listeners.dblclick();
  await tick();
  assert.match(view.el('content').text(), /缩放请求 106/);
  assert(
    view
      .el('content')
      .querySelectorAll('.message')
      .some((item) => item.scrolled),
  );

  const newest = records[0];
  assert(newest);
  view.setRecords([{ ...newest, id: 'zoom-new', createdAt: '2026-01-01T01:00:00Z' }, ...records]);
  await view.poll();
  assert.equal(dots(chart(view)), 21, 'new requests do not change the zoomed range');
  assert.match(section.text(), /107.*127/);
  resetChart(view);
  assert.equal(dots(chart(view)), 0);
  assert.equal(chartButtons(view).length, 0);
});

test('a temporarily shorter list does not discard the zoomed range', async () => {
  const records = denseChartRecords(256);
  const view = await denseChartPage(records);
  dragChart(view, 96, 159, 256);
  dragChart(view, 30, 10, 64);
  assert.match(view.el('cache-chart').text(), /107.*127/);
  view.setRecords(records.slice(0, 21));
  await view.poll();
  assert.equal(chartButtons(view).length, 1, 'reset remains available while the list is short');
  view.setRecords(records);
  await view.poll();
  assert.match(view.el('cache-chart').text(), /107.*127/);
  assert.equal(dots(chart(view)), 21);
});

test('short and full-width drags do not interfere with chart clicks', async () => {
  const view = await denseChartPage(denseChartRecords(256));
  const original = chart(view);
  dragChart(view, 100, 102, 256);
  assert.equal(chart(view), original, 'a narrow selection is treated as a click');
  dragChart(view, 0, 255, 256);
  assert.equal(chart(view), original, 'selecting the whole range does not zoom');
  original.listeners.mousedown?.(mouse(chartX(original, 20, 256), 2));
  assert(!view.documentListening('mousemove'), 'the right mouse button does not start a drag');
});

test('a chart refresh cancels an unfinished drag and releases its listeners', async () => {
  const records = denseChartRecords(256);
  const view = await denseChartPage(records);
  const original = chart(view);
  assert(original.listeners.mousedown);
  original.listeners.mousedown(mouse(chartX(original, 60, 256)));
  view.dispatchDocument('mousemove', mouse(chartX(original, 150, 256)));
  assert(view.documentListening('mousemove') && view.documentListening('mouseup'));
  const newest = records[0];
  assert(newest);
  view.setRecords([{ ...newest, id: 'zoom-new', createdAt: '2026-01-01T01:00:00Z' }, ...records]);
  await view.poll();
  assert.notEqual(chart(view), original);
  assert(!view.documentListening('mousemove') && !view.documentListening('mouseup'));
  view.dispatchDocument('mouseup', mouse(chartX(original, 150, 256)));
  assert.equal(chartButtons(view).length, 0, 'a stale drag cannot zoom the refreshed chart');
});

test('zoomed historical points still locate the corresponding pi message', async () => {
  const entries = Array.from({ length: 256 }, (_, index) => ({
    id: `history-${index}`,
    messages: [
      { role: 'user', content: `历史问题 ${index}` },
      {
        role: 'assistant',
        content: `历史回答 ${index}`,
        usage: { input: 10, cacheRead: 10, cacheWrite: 0 },
      },
    ],
  }));
  const view = await page('?session=session', []);
  view.setProjection(historyWith(entries));
  await view.poll();
  dragChart(view, 96, 159, 256);
  const dot = chart(view).children.find((child) => child.dataset.id === 'history-100');
  assert(dot?.listeners.dblclick);
  dot.listeners.dblclick();
  await tick();
  const target = view
    .el('content')
    .querySelectorAll('.message')
    .find((message) => message.dataset.historyEntry === 'history-100');
  assert(target?.scrolled);
  assert.match(target.text(), /历史问题 100/);

  const contextDot = chart(view, 'context-chart').children.find(
    (child) => child.dataset.id === 'history-101',
  );
  assert(contextDot?.listeners.dblclick);
  contextDot.listeners.dblclick();
  await tick();
  const contextTarget = view
    .el('content')
    .querySelectorAll('.message')
    .find((message) => message.dataset.historyEntry === 'history-101');
  assert(contextTarget?.scrolled);
  assert.match(contextTarget.text(), /历史问题 101/);
});

test('marker density adapts when the chart column is resized', async () => {
  const view = await denseChartPage(denseChartRecords(50));
  const section = view.el('cache-chart');
  assert.equal(dots(section), 50);
  section.clientWidth = 300;
  view.resize();
  assert.equal(dots(section), 0);
  section.clientWidth = 800;
  view.resize();
  assert.equal(dots(section), 50);
});

test('sparse measurements stay visible and unknown dots appear once zoomed enough', async () => {
  const records = denseChartRecords(256).map((record) => ({
    ...record,
    usage:
      record.id === 'zoom-0'
        ? { prompt_tokens: 100, cached_tokens: 90 }
        : record.id === 'zoom-255'
          ? { prompt_tokens: 100, cached_tokens: 20 }
          : null,
  }));
  const view = await denseChartPage(records);
  assert.equal(dots(chart(view)), 2, 'only measured points count toward marker density when dense');
  dragChart(view, 96, 159, 256);
  const zoomedDots = chart(view).children.filter((child) => child.tagName === 'circle');
  assert.equal(zoomedDots.length, 64);
  assert(zoomedDots.every((dot) => /\bunknown\b/.test(dot.attributes.class ?? '')));
  const gap = chart(view).children.find(
    (child) => child.attributes.class === 'chart-line chart-gap',
  );
  assert(
    gap,
    'the unknown-color bridge remains visible when both measurements are outside the view',
  );
  assert.match(gap.attributes['clip-path'] ?? '', /url\(#.+\)/);
  resetChart(view);
  dragChart(view, 200, 255, 256);
  const last = chart(view).children.find((child) => child.dataset.id === 'zoom-255');
  assert(last);
  assert.match(last.attributes.class ?? '', /dip/, 'the previous measurement may be off-screen');
});

test('missing cached_tokens keeps cache rate unknown while aligning both charts with distinct styling', async () => {
  const usage = [
    { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 90 } },
    { prompt_tokens: 120 },
    { prompt_tokens: 140, prompt_tokens_details: { cached_tokens: 112 } },
    { prompt_tokens: 160 },
    { prompt_tokens: 180 },
    { prompt_tokens: 200, prompt_tokens_details: { cached_tokens: 180 } },
  ];
  const records = denseChartRecords(6).map((record) => ({
    ...record,
    usage: usage[Number(record.id.split('-')[1])],
  }));
  const view = await denseChartPage(records);
  const cacheGraph = chart(view, 'cache-chart');
  const contextGraph = chart(view, 'context-chart');
  const cacheCircles = cacheGraph.children.filter((child) => child.tagName === 'circle');
  const contextCircles = contextGraph.children.filter((child) => child.tagName === 'circle');
  assert.deepEqual(
    cacheCircles.map((dot) => dot.dataset.id),
    contextCircles.map((dot) => dot.dataset.id),
    'both charts keep 1-to-1 dots across all captured requests',
  );
  const missing1 = cacheCircles.find((dot) => dot.dataset.id === 'zoom-1');
  const missing3 = cacheCircles.find((dot) => dot.dataset.id === 'zoom-3');
  assert(missing1 && missing3);
  assert.match(missing1.attributes.class ?? '', /\bunknown\b/);
  assert.doesNotMatch(missing1.attributes.class ?? '', /\bdip\b/);
  assert.match(missing1.text(), /命中率 未知 · 输入 120 · 缓存 未知/);
  assert.doesNotMatch(missing1.text(), /0\.0%|缓存 0\b/);
  // Selecting an unknown-cache point in the context chart highlights its matching unknown dot in the cache chart.
  const contextMissing3 = contextCircles.find((dot) => dot.dataset.id === 'zoom-3');
  assert(contextMissing3?.listeners.click);
  contextMissing3.listeners.click();
  await tick();
  assert.match(missing3.attributes.class ?? '', /\bunknown\b/);
  assert.match(missing3.attributes.class ?? '', /\bselected\b/);
  assert.match(contextMissing3.attributes.class ?? '', /\bselected\b/);
  // Context chart paints unknown-cache bands in the special unknown class without inventing zero cache area.
  const unknownBands = contextGraph.children.filter(
    (child) => child.attributes.class === 'chart-cache-unknown',
  );
  assert.equal(unknownBands.length, 1, 'consecutive unknown-cache intervals merge cleanly');
  assert.equal(chartAreas(contextGraph).length, 0);
  // Session overview keeps unknown cache records out of the cached numerator and denominator.
  assert.match(view.el('session-overview').text(), /3\/6 条记录有数据/);
  // Missing-usage bridges use a special color rather than a dashed line.
  const css = await readFile(new URL('../web/style.css', import.meta.url), 'utf8');
  const gapRule = css.match(/\.chart-line\.chart-gap\s*\{[^}]*\}/)?.[0] ?? '';
  assert.match(gapRule, /stroke:\s*var\(--unknown\)/);
  assert.doesNotMatch(gapRule, /stroke-dasharray/);
  assert.match(css, /\.chart-dot\.unknown\s*\{[^}]*--unknown/);
  assert.match(css, /\.chart-cache-unknown\s*\{[^}]*--unknown/);
});

test('overview counts matched responses once and uses the history cost when needed', async () => {
  const view = await page('?session=session', [{ ...request, responseId: 'same', cost: null }]);
  view.setProjection({
    ...detail,
    projection: {
      messages: [],
      diagnostics: [],
      path: [
        {
          id: 'one',
          type: 'message',
          cost: { amount: 0.25 },
          data: {
            message: {
              role: 'assistant',
              responseId: 'same',
              usage: { input: 5, cacheRead: 5, cacheWrite: 0, output: 5 },
            },
          },
        },
        {
          id: 'two',
          type: 'message',
          cost: { amount: 0.5 },
          data: { message: { role: 'assistant', responseId: 'other' } },
        },
      ],
    },
  });
  await view.poll();
  const text = view.el('session-overview').text();
  assert.match(text, /输入 token101\/2 条记录有数据/);
  assert.match(text, /输出 token51\/2 条记录有数据/);
  assert.match(text, /总 token151\/2 条记录有数据/);
  assert.match(text, /缓存命中 token51\/2 条记录有数据/);
  assert.match(text, /估算费用（美元）/);
  assert.match(text, /\$0\.7500/);
  assert.match(text, /2\/2 条记录有费用/);
});

test('history and captured requests share the chart without duplicating a matched reply', async () => {
  const view = await page('?session=session', [
    { ...request, branchId: 'parent-new', createdAt: '2026-01-02T00:00:00Z' },
  ]);
  view.setProjection({
    ...detail,
    projection: {
      messages: [],
      diagnostics: [],
      path: [
        {
          id: 'old',
          parentId: 'parent-old',
          type: 'message',
          data: {
            timestamp: '2026-01-01T00:00:00Z',
            message: { role: 'assistant', usage: { input: 10, cacheRead: 90, cacheWrite: 0 } },
          },
        },
        {
          id: 'new',
          parentId: 'parent-new',
          type: 'message',
          data: {
            timestamp: '2026-01-02T00:00:01Z',
            message: {
              role: 'assistant',
              model: 'route',
              responseModel: 'backend-new',
              usage: { input: 5, output: 5, cacheRead: 5, cacheWrite: 0 },
            },
          },
        },
      ],
    },
  });
  await view.poll();
  const chart = view.el('cache-chart');
  assert.equal(dots(chart), 2);
  assert.match(chart.text(), /2 条记录（捕获 1 次）/);
  assert.match(chart.text(), /命中率 90\.0%/);
  assert.match(chart.text(), /命中率 50\.0%/);
  assert.match(chart.text(), /route → backend-new/);
  const dot = chart.children
    .find((child) => child.tagName === 'svg')
    ?.children.find((child) => child.dataset.id === 'request-1');
  assert(dot?.listeners.click);
  dot.listeners.click();
  await tick();
  assert.match(view.el('content').text(), /代理请求/);
});

test('ambiguous history matches remain visible in the chart', async () => {
  const view = await page('?session=session', [
    { ...request, branchId: 'parent', createdAt: '2026-01-01T00:00:00Z' },
  ]);
  const message = {
    role: 'assistant',
    usage: { input: 5, output: 5, cacheRead: 5, cacheWrite: 0 },
  };
  view.setProjection({
    ...detail,
    projection: {
      messages: [],
      diagnostics: [],
      path: [
        {
          id: 'a',
          parentId: 'parent',
          type: 'message',
          data: { timestamp: '2026-01-01T00:00:01Z', message },
        },
        {
          id: 'b',
          parentId: 'parent',
          type: 'message',
          data: { timestamp: '2026-01-01T00:00:02Z', message },
        },
      ],
    },
  });
  await view.poll();
  assert.equal(dots(view.el('cache-chart')), 3);
  assert.match(view.el('cache-chart').text(), /可能重复显示/);
});

test('historical chart shows actual reply models even without a requested model', async () => {
  const view = await page('?session=session', []);
  view.setProjection({
    ...detail,
    projection: {
      messages: [{ role: 'assistant', responseModel: 'backend-only', content: [] }],
      diagnostics: [],
      path: [
        {
          id: 'a',
          type: 'message',
          data: {
            message: {
              role: 'assistant',
              model: 'route',
              responseModel: 'backend-a',
              usage: { input: 10, output: 2, cacheRead: 90, cacheWrite: 0 },
            },
          },
        },
        {
          id: 'b',
          type: 'message',
          data: {
            message: {
              role: 'assistant',
              responseModel: 'backend-only',
              usage: { input: 10, output: 2, cacheRead: 90, cacheWrite: 0 },
            },
          },
        },
      ],
    },
  });
  await view.poll();
  assert.match(view.el('cache-chart').text(), /route → backend-a/);
  assert.match(view.el('cache-chart').text(), /backend-only/);
  assert.match(view.el('content').text(), /模型 backend-only/);
});

test('history renders saved tool definitions', async () => {
  const view = await page('?session=session', []);
  view.setProjection({
    ...detail,
    tools: [{ name: 'read', description: '读取文件', parameters: { type: 'object' } }],
  });
  await view.poll();
  const content = view.el('content').text();
  assert.match(content, /工具定义/);
  assert.match(content, /read/);
  // 参数与描述在工具条目展开后才构造。
  const all = (element: Element): Element[] => [element, ...element.children.flatMap(all)];
  openBlock(all(view.el('content')).find((item) => item.className === 'tool-item'));
  assert.match(view.el('content').text(), /读取文件/);
});

test('pi history shows the model, system prompt and pi-reported usage', async () => {
  const view = await page('?session=session', []);
  view.setProjection({
    ...detail,
    projection: {
      messages: [
        {
          role: 'system',
          content: '',
          sections: { preamble: '你是 pi 助手', skills: '<skills><skill>示例</skill></skills>' },
        },
        { role: 'user', content: '看看这个文件' },
        {
          role: 'assistant',
          model: 'group/sol',
          responseModel: 'deepseek/v4',
          provider: 'magpie',
          stopReason: 'toolUse',
          durationMs: 1234,
          usage: { input: 11254, output: 52, cacheRead: 7, cacheWrite: 0, totalTokens: 11306 },
          content: [
            { type: 'thinking', thinking: '先列目录' },
            { type: 'toolCall', id: 'call_1', name: 'read', arguments: { path: 'a.ts' } },
            { type: 'text', text: '我来读一下' },
          ],
        },
        {
          role: 'toolResult',
          toolCallId: 'call_1',
          toolName: 'read',
          durationMs: 44,
          isError: false,
          content: [{ type: 'text', text: '文件内容' }],
        },
      ],
      diagnostics: [],
    },
  });
  await view.poll();
  openGroup(view.el('content'), 'block-instructions');
  const panel = view.el('content').text();
  assert.match(panel, /系统指令/);
  assert.match(panel, /你是 pi 助手 · 8 字符/);
  assert.match(panel, /第 1 轮/);
  assert.match(panel, /模型 group\/sol → deepseek\/v4/);
  assert.match(panel, /结束 toolUse/);
  assert.match(panel, /用量（pi 上报）：输入 11,254 · 输出 52/);
  assert.match(panel, /工具结果.*read.*文件内容/s);
  assert.doesNotMatch(panel, /call_1/);
  assert.match(panel, /文件内容/);
  assert.match(panel, /工具调用/);
  // 历史投影不是某次请求快照，保留估算值但不拿某次真实输入量当分母。
  assert.match(panel, /300 token/);
  assert.match(panel, /260 token/);
  assert.doesNotMatch(panel, /2\.7%|2\.3%/);
  assert.match(panel, /历史投影.*不显示.*占比/);
  assert.match(panel, /分块估算合计 ≈680 token/);
  assert.doesNotMatch(panel, /NaN/);
  // 内容块必须是渲染结果或原文切换，不能把整条消息当成 JSON 打印出来。
  assert.doesNotMatch(panel, /"role": "assistant"/);
});

test('pi history renders thinking text and keeps the full original object on double click', async () => {
  const view = await page('?session=session', []);
  const thinking = {
    type: 'thinking',
    thinking: '**Updating image source rules**',
    thinkingSignature: 'reasoning_content',
  };
  const redacted = { type: 'thinking', thinking: '', redacted: true, thinkingSignature: 'opaque' };
  view.setProjection({
    ...detail,
    projection: {
      messages: [
        { role: 'user', content: 'question' },
        { role: 'assistant', content: [thinking, redacted] },
      ],
      diagnostics: [],
    },
    tokens: {
      ...detail.tokens,
      units: { 'messages[1].content[0]': 21, 'messages[1].content[1]': 5 },
      estimated: 26,
    },
  });
  await view.poll();
  const all = (element: Element): Element[] => [element, ...element.children.flatMap(all)];
  const blocks = all(view.el('content')).filter(
    (item) => item.className === 'content-block block-thinking',
  );
  assert.equal(blocks.length, 2);
  openBlock(blocks[0]);
  openBlock(blocks[1]);
  const body = blocks[0]?.children[1];
  assert(body);
  assert.equal(body.listeners.dblclick, undefined);
  assert.equal(body.dataset.view, 'rendered');
  assert.equal(body.text(), 'Updating image source rules');
  assert.doesNotMatch(blocks[0]?.text() ?? '', /token 未知/);
  assert.ok(all(body).some((item) => item.tagName === 'strong'));
  assert.match(blocks[0]?.children[0]?.text() ?? '', /21 token/);
  assert.doesNotMatch(blocks[0]?.children[0]?.text() ?? '', /thinkingSignature/);
  const hiddenBody = blocks[1]?.children[1];
  assert.equal(hiddenBody?.text(), '未提供可读思考文本。');
  assert.doesNotMatch(hiddenBody?.text() ?? '', /opaque/);
  assert.equal(hiddenBody?.listeners.dblclick, undefined);
});

test('history blocks render each saved system section and toolCall without normal-mode dblclick', async () => {
  const view = await page('?session=session', []);
  const sections = { first: 'first section\n', second: '  second section\n' };
  const call = {
    type: 'toolCall',
    id: 'call_1',
    name: 'read',
    arguments: { path: 'a.ts' },
    thoughtSignature: 'signature',
  };
  view.setProjection({
    ...detail,
    projection: {
      messages: [
        { role: 'system', sections },
        { role: 'user', content: 'question' },
        { role: 'assistant', content: [call] },
      ],
      diagnostics: [],
    },
  });
  await view.poll();
  openGroup(view.el('content'), 'block-instructions');
  const all = (element: Element): Element[] => [element, ...element.children.flatMap(all)];
  const blocks = all(view.el('content'));
  const system = blocks.filter((item) => item.className === 'content-block block-system');
  assert.equal(system.length, 2);
  for (const [index, original] of Object.values(sections).entries()) {
    openBlock(system[index]);
    const body = system[index]?.children[1];
    assert(body);
    assert.equal(body.listeners.dblclick, undefined);
    assert.equal(body.text().trim(), original.trim());
  }
  const callBlock = blocks.find((item) => item.className === 'content-block block-call');
  openBlock(callBlock);
  const body = callBlock?.children[1];
  assert(body);
  assert.equal(body.listeners.dblclick, undefined);
  assert.equal(body.text(), JSON.stringify(call, null, 2));
  assert.match(view.el('content').text(), /历史来自 pi，不代表实际发送的完整请求/);
});

test('pi source summary supplies list title, model and usage without proxy records', async () => {
  const view = await page('', []);
  view.setSessions([
    {
      ...piSource,
      sessionName: '重命名会话',
      lastModel: 'group/sol',
      updatedAt: '2026-01-02T03:04:05Z',
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      replies: 3,
    },
  ]);
  await view.poll();
  const list = view.el('sessions').text();
  assert.match(list, /重命名会话/);
  assert.match(list, /pi 3 条回复/);
  assert.match(list, /120/);
  assert.match(list, /pi 历史/);
  assert.match(list, /group\/sol/);
  assert.match(view.el('home-overview').text(), /0 次请求/);
});

test('home list shows elapsed update times and refreshes them while polling', async () => {
  const clock = { now: Date.parse('2026-01-10T00:00:00Z') };
  const view = await page('', [], clock);
  const ages = [0, 59, 60, 3599, 3600, 86399, 86400, 604800, 604801];
  view.setSessions(
    ages.map((age, index) => ({
      ...piSource,
      id: `source-${index}`,
      sessionId: `session-${index}`,
      updatedAt: new Date(clock.now - age * 1000).toISOString(),
    })),
  );
  await view.poll();
  const times = () => view.el('sessions').children.map((row) => row.children[7]?.text());
  assert.deepEqual(times(), [
    '0s',
    '59s',
    '1m',
    '59m',
    '1h',
    '23h',
    '1d',
    '7d',
    new Date(clock.now - 604801000).toLocaleString('zh-CN'),
  ]);
  clock.now += 2000;
  await view.poll();
  assert.equal(times()[0], '2s');
  assert.equal(times()[1], '1m');
});

test('home list orders all session sources by their newest update', async () => {
  const view = await page('', [
    { ...request, sessionId: 'combined', createdAt: '2026-01-02T00:00:00Z' },
    { ...request, id: 'other', sessionId: 'proxy', createdAt: '2026-01-03T00:00:00Z' },
  ]);
  view.setSessions([
    { ...piSource, id: 'a', sessionId: 'old', updatedAt: '2026-01-01T00:00:00Z' },
    { ...piSource, id: 'b', sessionId: 'combined', updatedAt: '2026-01-05T00:00:00Z' },
    { ...piSource, id: 'c', sessionId: 'history', updatedAt: '2026-01-04T00:00:00Z' },
    {
      ...piSource,
      id: 'd',
      sessionId: 'conflict',
      conflict: true,
      updatedAt: '2026-01-06T00:00:00Z',
    },
    { ...piSource, id: 'e', sessionId: 'unknown', updatedAt: 'invalid' },
  ]);
  await view.poll();
  const rows = view.el('sessions').children;
  assert.deepEqual(
    rows.map((row) => row.children[1]?.children[0]?.title),
    ['conflict', 'combined', 'history', 'proxy', 'old', 'unknown'],
  );
  assert.equal(
    rows[1]?.children[7]?.title,
    new Date('2026-01-05T00:00:00Z').toLocaleString('zh-CN'),
  );
  assert.equal(rows[5]?.children[7]?.text(), '—');
});

test('home list distinguishes interrupted records from usage coverage', async () => {
  const view = await page('', [
    {
      ...request,
      id: 'complete',
      sessionId: 'coverage',
      complete: true,
      state: 'complete',
      usage: { prompt_tokens: 10, completion_tokens: 1 },
    },
    {
      ...request,
      id: 'interrupted',
      sessionId: 'coverage',
      complete: false,
      state: 'interrupted',
      usage: { prompt_tokens: 4, completion_tokens: 1 },
    },
    {
      ...request,
      id: 'pending',
      sessionId: 'coverage',
      complete: false,
      state: 'in_progress',
      usage: undefined,
    },
  ]);
  const row = view.el('sessions').children[0];
  assert(row);
  assert.match(row.text(), /2\/3/);
  assert.match(row.text(), /1 条残缺/);
});

test('home list headers sort on the server and toggle direction', async () => {
  const usage = (prompt: number) => ({ prompt_tokens: prompt, completion_tokens: 0 });
  const view = await page(
    '',
    [
      {
        ...request,
        id: 'a1',
        sessionId: 'session-a',
        createdAt: '2026-01-01T00:00:00Z',
        usage: usage(10),
        cost: { amount: 1, covered: 1, count: 1 },
      },
      {
        ...request,
        id: 'a2',
        sessionId: 'session-a',
        createdAt: '2026-01-02T00:00:00Z',
        usage: usage(20),
        cost: { amount: 1, covered: 1, count: 1 },
      },
      {
        ...request,
        id: 'b1',
        sessionId: 'session-b',
        createdAt: '2026-01-03T00:00:00Z',
        usage: usage(100),
        cost: { amount: 5, covered: 1, count: 1 },
        model: 'alpha',
      },
    ],
    undefined,
    [{ ...piSource, id: 'history', sessionId: 'session-c', updatedAt: '2025-12-31T00:00:00Z' }],
  );
  await view.poll();
  const rows = () => view.el('sessions').children.map((row) => row.children[1]?.children[0]?.title);
  assert.equal(view.el('sort-tokens').attributes['aria-sort'], 'none');
  view.el('sort-tokens').listeners.click?.();
  await tick();
  await tick();
  assert.equal(view.el('sort-tokens').attributes['aria-sort'], 'descending');
  assert.match(
    view.calls.filter((call) => call.path.startsWith('/api/home/sessions?')).at(-1)?.path ?? '',
    /sort=tokens&dir=desc/,
  );
  assert.deepEqual(rows(), ['session-b', 'session-a', 'session-c']);
  view.el('sort-tokens').listeners.click?.();
  await tick();
  await tick();
  assert.equal(view.el('sort-tokens').attributes['aria-sort'], 'ascending');
  assert.match(
    view.calls.filter((call) => call.path.startsWith('/api/home/sessions?')).at(-1)?.path ?? '',
    /sort=tokens&dir=asc/,
  );
  assert.deepEqual(rows(), ['session-a', 'session-b', 'session-c']);
  view.el('sort-cost').listeners.click?.();
  await tick();
  await tick();
  assert.equal(view.el('sort-cost').attributes['aria-sort'], 'descending');
  assert.equal(view.el('sort-tokens').attributes['aria-sort'], 'none');
  assert.deepEqual(rows(), ['session-b', 'session-a', 'session-c']);
});

test('sync cannot be started twice while its POST is pending', async () => {
  const view = await page('');
  const pending = view.delaySyncPost();
  const button = view.el('pi-sync').children[0];
  assert(button?.listeners.click);
  button.listeners.click();
  assert.equal(button.disabled, true);
  button.listeners.click();
  assert.equal(
    view.calls.filter((call) => call.path === '/api/pi/sync' && call.method === 'POST').length,
    1,
  );
  pending.resolve(Response.json({}));
  await tick();
  await tick();
  assert.equal(view.el('pi-sync').children[0]?.disabled, false);
});

for (const search of ['', '?session=session']) {
  test(`unchanged polling preserves synchronization controls on ${search ? 'session' : 'home'}`, async () => {
    const view = await page(search);
    const button = view.el('pi-sync').children[0];
    assert(button);
    await view.poll();
    await view.poll();
    assert.equal(view.el('pi-sync').children[0], button, 'polling must retain the focused button');
    view.setSync({ phase: 'importing', completed: 0, failed: 0, error: null });
    await view.poll();
    assert.equal(view.el('pi-sync').children[0]?.disabled, true);
    assert.match(view.el('pi-sync').text(), /同步中/);
    view.setSync({ phase: 'idle', completed: 1, failed: 0, error: null });
    await view.poll();
    assert.equal(view.el('pi-sync').children[0]?.disabled, false);
  });
}

test('background source refresh keeps the loaded context and warning area stable', async () => {
  const view = await page('?session=session');
  const content = [...view.el('content').children];
  const pending = view.delaySources();
  const polling = view.poll();
  try {
    assert.equal(
      view.el('pi-sync-error').hidden,
      true,
      'a background refresh must not flash the initial loading warning',
    );
    await tick();
    assert.equal(view.el('pi-sync-error').hidden, true);
    assert.deepEqual(view.el('content').children, content);
  } finally {
    pending.resolve(Response.json({ sources: [piSource] }));
    await polling;
  }
});

test('a failed source refresh stays visible until a successful retry', async () => {
  const view = await page('?session=session');
  const pending = view.delaySources();
  const polling = view.poll();
  pending.resolve(new Response(null, { status: 503 }));
  await polling;
  assert.equal(view.el('pi-sync-error').hidden, false);
  assert.match(view.el('pi-sync-error').text(), /来源读取失败/);
  await view.poll();
  assert.equal(view.el('pi-sync-error').hidden, true);
});

test('polling updates synchronization state even when requests do not change', async () => {
  const view = await page();
  view.setSync({ phase: 'importing', completed: 2, failed: 1, error: '来源不可访问' });
  await view.poll();
  const visible = [...view.elements.values()].map((element) => element.text()).join(' ');
  assert.match(visible, /来源不可访问/);
  assert.match(visible, /1/);
});

test('polling updates a history-only session list when requests do not change', async () => {
  const view = await page('', []);
  view.setSessions([{ ...piSource, sessionId: 'new-history-session' }]);
  await view.poll();
  assert.match(view.el('sessions').text(), /new-history-session/);
});

/** 首页图上按文字点按钮：范围/指标切换都是普通 button。 */
function clickIn(root: Element, text: string) {
  const button = descendants([root]).find(
    (item) => item.tagName === 'button' && item.text() === text,
  );
  assert(button?.listeners.click, `missing button: ${text}`);
  button.listeners.click();
}
function descendants(elements: Iterable<Element>): Element[] {
  const result: Element[] = [];
  const visit = (element: Element) => {
    if (result.includes(element)) return;
    result.push(element);
    element.children.forEach(visit);
  };
  for (const element of elements) visit(element);
  return result;
}

test('branch selection requests the encoded source and displays only the selected projection', async () => {
  const view = await page('?session=session', []);
  const selector = descendants(view.elements.values()).find(
    (element) => element.tagName === 'select' && element.attributes['aria-label'] === '历史分支',
  );
  assert(selector, 'branch selector is missing');
  selector.value = 'branch-a';
  assert(selector.listeners.change, 'branch selector cannot be changed');
  selector.listeners.change();
  await tick();
  assert(
    view.calls.some(
      (call) =>
        call.path === `/api/pi/sessions/${encodeURIComponent(piSource.id)}?compact=1&leaf=branch-a`,
    ),
  );
  const text = descendants(view.elements.values())
    .map((element) => element.text())
    .join(' ');
  assert.match(text, /历史分支 A/);
  assert.doesNotMatch(text, /历史分支 B/);
});

test('manual sync sends all mode and reports failures until resolved', async () => {
  const view = await page();
  const buttons = descendants(view.elements.values()).filter(
    (element) => element.tagName === 'button',
  );
  const sync = buttons.find((button) => /立即同步/.test(button.text()));
  assert(sync?.listeners.click, 'sync button is missing');
  assert(!buttons.some((button) => /重试/.test(button.text())));
  assert.equal(view.el('pi-hidden-sessions').hidden, true);
  assert.equal(view.el('pi-sync-error').hidden, true);
  view.setSyncPostFails(true);
  sync.listeners.click();
  await tick();
  assert.match(view.el('pi-sync-error').text(), /无法发起同步/);
  await view.poll();
  assert.equal(view.el('pi-sync-error').hidden, false);
  view.setSyncPostFails(false);
  sync.listeners.click();
  await tick();
  const modes = view.calls
    .filter((call) => call.path === '/api/pi/sync' && call.method === 'POST')
    .map((call) => JSON.parse(call.body ?? '{}').mode);
  assert.deepEqual(modes, ['all', 'all']);
  view.setSync({ phase: 'failed', completed: 1, failed: 1, error: '读取失败' });
  await view.poll();
  assert.equal(view.el('pi-sync-error').hidden, false);
  assert.match(view.el('pi-sync-error').text(), /历史同步失败：读取失败/);
  await view.poll();
  assert.equal(view.el('pi-sync-error').hidden, false);
  view.setSync({ phase: 'idle', completed: 2, failed: 0, error: null });
  await view.poll();
  assert.equal(view.el('pi-sync-error').hidden, true);
});

test('sync failure evidence stays visible and a source button sends a targeted retry', async () => {
  const view = await page();
  const failure = {
    root: '/isolated/sessions',
    path: '/isolated/sessions/broken.jsonl',
    error: 'invalid-json at line 7: <script>not executable</script>',
    status: 'failed',
    failedAt: '2026-11-17T00:00:00.000Z',
    lastAttemptAt: '2026-11-17T00:01:00.000Z',
  };
  view.setSync({
    phase: 'failed',
    completed: 2,
    failed: 1,
    error: 'One or more sources could not be synced',
    failures: [failure],
  });
  await view.poll();
  const panel = view.el('pi-sync-failures');
  assert.match(panel.text(), /broken\.jsonl/);
  assert.match(panel.text(), /invalid-json at line 7/);
  assert.match(panel.text(), /isolated\/sessions/);
  assert(!descendants([panel]).some((element) => element.tagName === 'script'));
  const retry = descendants([panel]).find(
    (element) => element.tagName === 'button' && /重试此来源/.test(element.text()),
  );
  assert(retry?.listeners.click);
  retry.listeners.click();
  await tick();
  const call = view.calls
    .filter((item) => item.path === '/api/pi/sync' && item.method === 'POST')
    .at(-1);
  assert.deepEqual(JSON.parse(call?.body ?? '{}'), {
    mode: 'failed',
    root: failure.root,
    path: failure.path,
  });
  view.setSync({
    phase: 'importing',
    completed: 0,
    failed: 1,
    error: 'One or more sources could not be synced',
    failures: [{ ...failure, status: 'pending' }],
  });
  await view.poll();
  assert.match(panel.text(), /待重试/);
  assert.match(panel.text(), /invalid-json at line 7/);
  const busy = descendants([panel]).find(
    (element) => element.tagName === 'button' && /重试此来源/.test(element.text()),
  );
  assert.equal(busy?.disabled, true);
  view.setSync({ phase: 'idle', completed: 1, failed: 0, error: null, failures: [] });
  await view.poll();
  assert.doesNotMatch(panel.text(), /broken\.jsonl/);
  assert.equal(view.el('pi-sync-error').hidden, true);
});

test('conflicting sources stay separate from uncertain proxy requests', async () => {
  const view = await page(`?session=session&source=${encodeURIComponent(piSource.id)}`, []);
  view.setSessions([piSource, { ...piSource, id: 'other-source', path: '/fake/other.jsonl' }]);
  await view.poll();
  assert.match(view.el('content').text(), /冲突/);
  assert.match(view.el('session-overview').text(), /共 0 次请求/);
  assert.doesNotMatch(view.el('request-list').text(), /未知模型/);
});

test('request deletion submits once while pending and allows a failed operation to be retried', async () => {
  const failures = Promise.withResolvers<Response>();
  const path = '/api/requests/request-1';
  const overrides = {
    [path]: (_signal: AbortSignal | undefined, method: string) =>
      method === 'DELETE' ? failures.promise : request,
  };
  const app = await page('?session=session', undefined, undefined, [], overrides);
  const button = app.el('delete');
  assert(button.listeners.click);
  button.listeners.click();
  assert.equal(app.el('confirm-modal').hidden, false);
  app.el('confirm-modal-ok').listeners.click?.();
  button.listeners.click();
  await tick();
  const deletes = () => app.calls.filter((call) => call.path === path && call.method === 'DELETE');
  assert.equal(deletes().length, 1);
  failures.resolve(Response.json({}, { status: 503 }));
  await tick();
  assert.match(app.el('warning').text(), /删除请求失败（503）/);
  overrides[path] = (_signal, method) =>
    method === 'DELETE' ? Promise.resolve(new Response(null, { status: 204 })) : request;
  app.setRecords([]);
  button.listeners.click();
  app.el('confirm-modal-ok').listeners.click?.();
  button.listeners.click();
  await tick();
  assert.equal(deletes().length, 2);
  assert.doesNotMatch(app.el('warning').text(), /删除请求失败/);
  assert.match(app.el('connection').text(), /本地已连接/);
});

test('Pi source actions share one pending operation across buttons and allow retry', async () => {
  const failure = Promise.withResolvers<Response>();
  const prefix = `/api/pi/sessions/${encodeURIComponent(piSource.id)}`;
  const overrides: Record<string, unknown> = { [`${prefix}/hide`]: failure.promise };
  const app = await page('?session=session', undefined, undefined, [], overrides);
  app.setSessions([{ ...piSource, status: 'missing' }]);
  await app.poll();
  const find = (label: string) => {
    const button = descendants(app.elements.values()).find(
      (item) => item.tagName === 'button' && item.text() === label,
    );
    assert(button?.listeners.click);
    return button.listeners.click;
  };
  const actions = () =>
    app.calls.filter((call) => call.path.startsWith(prefix) && call.method === 'POST');
  find('隐藏会话')();
  find('隐藏会话')();
  find('确认清理已消失来源')();
  await tick();
  assert.deepEqual(
    actions().map((call) => call.path),
    [`${prefix}/hide`],
  );
  failure.resolve(Response.json({}, { status: 503 }));
  await tick();
  assert.match(app.el('warning').text(), /隐藏会话失败（503）/);
  overrides[`${prefix}/hide`] = { ok: true };
  find('隐藏会话')();
  find('隐藏会话')();
  await tick();
  assert.equal(actions().length, 2);
  assert.doesNotMatch(app.el('warning').text(), /隐藏会话失败/);
  assert.deepEqual(app.navigations, ['/']);
});

test('missing source deletion explains its scope and requires confirmation', async () => {
  const view = await page('?session=session');
  view.setSessions([{ ...piSource, status: 'missing' }]);
  await view.poll();
  const button = descendants(view.elements.values()).find(
    (item) => item.tagName === 'button' && /确认清理/.test(item.text()),
  );
  assert(button?.listeners.click);
  button.listeners.click();
  assert.equal(view.el('confirm-modal').hidden, false);
  assert.match(view.el('confirm-modal-title').textContent, /清理已消失来源/);
  assert.match(view.el('confirm-modal-details').text(), /导入历史.*实际请求.*pi 源文件/);
  view.el('confirm-modal-cancel').listeners.click?.();
  await tick();
  assert.equal(view.el('confirm-modal').hidden, true);
  assert(!view.calls.some((call) => call.path.endsWith('/delete-missing')));
  button.listeners.click();
  assert.equal(view.el('confirm-modal').hidden, false);
  view.el('confirm-modal-ok').listeners.click?.();
  await tick();
  const deletion = view.calls.find(
    (call) => call.method === 'POST' && call.path.endsWith('/delete-missing'),
  );
  assert.ok(deletion);
  assert.deepEqual(JSON.parse(deletion.body ?? '{}'), { confirm: true });
  // 清理后该会话已不存在，页面回到列表而不是留在空会话页。
  assert.deepEqual(view.navigations, ['/']);
});

test('hidden session has an explicit restore action using its source ID', async () => {
  const view = await page('', []);
  view.setSessions([{ ...piSource, hidden: true }]);
  await view.poll();
  const restore = descendants([view.el('pi-hidden-sessions')]).find(
    (element) => element.tagName === 'button' && /恢复/.test(element.text()),
  );
  assert(restore?.listeners.click, 'restore button is missing');
  restore.listeners.click();
  await tick();
  assert(
    view.calls.some(
      (call) =>
        call.method === 'POST' &&
        call.path === `/api/pi/sessions/${encodeURIComponent(piSource.id)}/restore`,
    ),
  );
});

test('a selected request paints its summary before the full context arrives', async () => {
  const view = await page('?session=session', [
    { ...request, id: 'request-2', createdAt: '2026-01-02T00:00:00Z', firstUser: '最新请求' },
    { ...request, firstUser: '预显示的提问' },
  ]);
  await tick();
  const pending = view.delayRequest('request-1');
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const dot = chart?.children.find((child) => child.dataset.id === 'request-1');
  assert(dot?.listeners.click);
  dot.listeners.click();
  await tick();
  // 点击后立刻能读到列表里已有的摘要，不必等完整请求落地。
  assert.match(view.el('content').text(), /预显示的提问/);
  assert.match(view.el('content').text(), /正在加载完整请求上下文/);
  pending.resolve(Response.json(request));
  await tick();
  assert.doesNotMatch(view.el('content').text(), /正在加载完整请求上下文/);
  assert.match(view.el('content').text(), /代理请求/);
});

test('switching requests aborts the older fetch and a late reply cannot overwrite the selection', async () => {
  const second = {
    ...request,
    id: 'request-2',
    createdAt: '2026-01-02T00:00:00Z',
    request: { messages: [{ role: 'user', content: '第二个请求' }] },
  };
  const view = await page('?session=session', [
    { ...request, firstUser: '第一个请求' },
    { ...second, firstUser: '第二个请求' },
  ]);
  const first = view.delayRequest('request-1');
  const later = view.delayRequest('request-2');
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const dot = (id: string) => chart?.children.find((child) => child.dataset.id === id);
  assert(dot('request-1')?.listeners.click && dot('request-2')?.listeners.click);
  dot('request-1')?.listeners.click?.();
  await tick();
  dot('request-2')?.listeners.click?.();
  await tick();
  assert.equal(view.signals.get('/api/requests/request-1')?.aborted, true);
  assert.equal(view.signals.get('/api/requests/request-2')?.aborted, false);
  first.resolve(Response.json(request));
  await tick();
  // 旧请求的成功结果到达时不能再画到页面上。
  assert.doesNotMatch(view.el('content').text(), /代理请求/);
  later.resolve(Response.json(second));
  await tick();
  assert.match(view.el('content').text(), /第二个请求/);
});

test('polling an unchanged history reuses the loaded detail instead of refetching it', async () => {
  const view = await page('?session=session');
  await view.poll();
  await openHistory(view);
  const detailCalls = () =>
    view.calls.filter((call) =>
      call.path.startsWith(`/api/pi/sessions/${encodeURIComponent(piSource.id)}?`),
    );
  assert.equal(detailCalls().length, 1);
  await view.poll();
  await view.poll();
  assert.equal(
    detailCalls().length,
    1,
    'nothing changed, so the history must not be downloaded again',
  );
  // 文件变了（新回复）就必须重取。
  view.setProjection({
    ...detail,
    projection: {
      ...detail.projection,
      messages: [{ role: 'assistant', content: '历史分支 B 的新回复' }],
    },
  });
  await view.poll();
  assert.equal(detailCalls().length, 2);
  assert.match(view.el('content').text(), /新回复/);
});

// 历史投影的多轮夹具：每个条目一轮 user + assistant，条目 id 就是图表跳转的落点。
function historyWith(entries: { id: string; messages: Record<string, unknown>[] }[]) {
  return {
    ...detail,
    projection: {
      messages: entries.flatMap((entry) => entry.messages),
      diagnostics: [],
      projectedEntries: entries.map((entry) => ({
        sourceEntry: { id: entry.id },
        messages: entry.messages,
      })),
      // 图表的历史点来自投影路径里的 assistant 消息，条目 id 就是跳转落点。
      path: entries.flatMap((entry) =>
        entry.messages
          .filter((message) => message.role === 'assistant')
          .map((message) => ({ id: entry.id, type: 'message', data: { message } })),
      ),
    },
  };
}

test('a poll does not abandon a chart jump that is still loading history', async () => {
  const history = Array.from({ length: 3 }, (_, index) => ({
    id: `entry-${index}`,
    messages: [
      { role: 'user', content: `question ${index}` },
      {
        role: 'assistant',
        content: `answer ${index}`,
        usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5 },
      },
    ],
  }));
  const view = await page('?session=session', []);
  view.setProjection({ ...detail, projection: { messages: [], diagnostics: [] } });
  await view.poll();
  view.setProjection(historyWith(history));
  await view.poll();
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const dot = chart?.children.find((child) => child.dataset.id === 'entry-0');
  assert(dot?.listeners.dblclick);
  // 文件又变了：下一次轮询要重新下载历史，这里把它挂住，模拟慢请求。
  const compact = `/api/pi/sessions/${encodeURIComponent(piSource.id)}?compact=1`;
  const loads = () => view.calls.filter((call) => call.path === compact).length;
  const before = loads();
  const gate = view.delayDetail(compact);
  view.setProjection(historyWith(history));
  await view.poll();
  assert.equal(loads(), before + 1, 'the changed history starts a new download');
  dot.listeners.dblclick();
  await tick();
  // 跳转复用同一个在途请求：轮询既不能重发，也不能把它作废。
  await view.poll();
  await view.poll();
  assert.equal(loads(), before + 1, 'the jump shares the in-flight download');
  gate.resolve(Response.json(historyWith(history)));
  await tick();
  await tick();
  // 跳转没被轮询打断：目标那一轮被展开并高亮。
  const rounds = view.el('content').querySelectorAll('.block-round');
  const target = rounds
    .flatMap((round) => Array.from(round.querySelectorAll('.message')))
    .find((message) => message.dataset.historyEntry === 'entry-0');
  assert(target, 'the jumped-to message should exist');
  assert.match(target.text(), /question 0/);
  assert.match(target.className, /chart-jump-highlight/);
});

test('switching history branches cancels the download that is no longer needed', async () => {
  const view = await page('?session=session', []);
  view.setProjection({ ...detail, projection: { messages: [], diagnostics: [] } });
  await view.poll();
  const base = `/api/pi/sessions/${encodeURIComponent(piSource.id)}`;
  const compact = `${base}?compact=1`;
  // 文件变了，下一轮轮询开始重新下载；把它挂住，模拟后端慢一个重任务。
  const gate = view.delayDetail(compact);
  view.setProjection(historyWith([{ id: 'entry-0', messages: [{ role: 'user', content: 'q' }] }]));
  await view.poll();
  const stale = view.signals.get(compact);
  assert(stale, 'the history download should be in flight');
  const findByTag = (element: Element, tag: string): Element | undefined => {
    if (element.tagName === tag) return element;
    for (const child of element.children) {
      const hit = findByTag(child, tag);
      if (hit) return hit;
    }
    return undefined;
  };
  const select = findByTag(view.el('content'), 'select');
  assert(select, 'the branch selector should be rendered');
  (select as unknown as { value: string }).value = 'branch-a';
  select.listeners.change?.();
  await tick();
  // 换分支后旧路径的结果没人要：请求被取消，新分支的请求重新发起。
  assert.equal(stale.aborted, true);
  assert(view.calls.some((call) => call.path === `${base}?compact=1&leaf=branch-a`));
  gate.resolve(
    Response.json(historyWith([{ id: 'entry-0', messages: [{ role: 'user', content: 'q' }] }])),
  );
  await tick();
  await tick();
  // 晚到的旧结果不能盖掉新分支的页面。
  const rounds = view.el('content').querySelectorAll('.block-round');
  assert(rounds.length >= 0);
  assert.doesNotMatch(view.el('content').text(), /正在加载历史上下文/);
});

test('closed history turns build their messages only when opened', async () => {
  const history = Array.from({ length: 2 }, (_, index) => ({
    id: `entry-${index}`,
    messages: [
      { role: 'user', content: `question ${index}` },
      {
        role: 'assistant',
        content: `answer ${index}`,
        usage: { input: 10, cacheRead: 0, cacheWrite: 0, output: 5 },
      },
    ],
  }));
  const view = await page('?session=session', []);
  view.setProjection({ ...detail, projection: { messages: [], diagnostics: [] } });
  await view.poll();
  view.setProjection(historyWith(history));
  await view.poll();
  const rounds = view.el('content').querySelectorAll('.block-round');
  assert.equal(rounds.length, 2);
  // 折叠的旧轮次只有标题：轮次、条数、字符数都能读，但不构造消息和正文。
  assert.match(rounds[0]?.text() ?? '', /第 1 轮.*question 0.*2 条消息.*\d+ 字符/s);
  assert.equal(rounds[0]?.querySelectorAll('.message').length, 0);
  assert(rounds[1]?.open, 'the newest turn stays open');
  assert.equal(rounds[1]?.querySelectorAll('.message').length, 2);
  openBlock(rounds[0]);
  assert.equal(rounds[0]?.querySelectorAll('.message').length, 2);
  assert.match(rounds[0]?.text() ?? '', /answer 0/);
});

test('home cost totals are not refetched while the data is unchanged', async () => {
  const view = await page('', [{ ...request, cost: { amount: 0.5 } }]);
  const costCalls = () => view.calls.filter((call) => call.path === '/api/cost-totals').length;
  await view.poll();
  await tick();
  const baseline = costCalls();
  await view.poll();
  await view.poll();
  await tick();
  assert.equal(
    costCalls(),
    baseline,
    'unless the data changes, the library-wide total is not recomputed',
  );
  // 新记录带费用时必须重取，否则费用会一直停在旧值。
  view.setRecords([
    { ...request, cost: { amount: 0.5 } },
    { ...request, id: 'request-2', createdAt: '2026-01-02T00:00:00Z', cost: { amount: 0.25 } },
  ]);
  await view.poll();
  // 列表和费用汇总在同一次轮询里并行：先到的一轮读到旧列表，下一轮就必须把新费用算进去。
  await view.poll();
  await tick();
  assert.equal(costCalls(), baseline + 1);
});

test('Pi 当前 requests a compact view and loads the exact image part on demand', async () => {
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
  const compactCurrent = {
    state: 'ready',
    sessionId: 'session',
    instanceId: 'instance-a',
    snapshotId: 'snapshot-compact',
    instances: [{ instanceId: 'instance-a', branchId: 'live-leaf' }],
    tokens: {
      backend: null,
      scale: { hidden: null, messages: 1, tools: 1 },
      units: { 'messages[0].content[0]': 4 },
      imageUnits: { 'messages[0].content[1]': 100 },
      unknownImages: [],
      unknownReasoning: [],
      estimated: 104,
    },
    snapshot: {
      capturedAt: '2026-01-02T00:00:00Z',
      branchId: 'live-leaf',
      contextFormat: 'request',
      systemPrompt: '',
      tools: [],
      model: { provider: 'native', id: 'native-model', api: 'openai-completions' },
      thinkingLevel: 'high',
      omitted: { images: 1, bytes: 1234 },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '紧凑问题' },
            {
              type: 'image_url',
              image_url: { url: '' },
              loom: {
                ref: 'messages[0].content[1]',
                bytes: 1234,
                mimeType: 'image/png',
                width: 1,
                height: 1,
              },
            },
          ],
        },
      ],
    },
  };
  const view = await page(
    '?session=session',
    [],
    undefined,
    [piSource],
    {},
    undefined,
    undefined,
    compactCurrent,
  );
  view.setPiCurrentContent({
    'messages[0].content[1]': { type: 'image_url', image_url: { url: dataUrl } },
  });
  assert(view.el('pi-current').listeners.click);
  view.el('pi-current').listeners.click?.();
  await tick();
  await tick();
  assert(
    view.calls.some(
      ({ path }) => path.startsWith('/api/pi/current?') && path.includes('compact=1'),
    ),
  );
  assert.match(view.el('content').text(), /已省略 1 张内联图片/);
  assert.match(view.el('content').text(), /紧凑问题/);
  const load = view.calls.find(({ path }) => path.startsWith('/api/pi/current/content?'));
  assert(load);
  assert.match(load.path, /snapshot=snapshot-compact/);
  assert.match(load.path, /path=messages%5B0%5D.content%5B1%5D/);
  const image = descendants([view.el('content')]).find(
    (item) => item.tagName === 'img' && item.className.includes('image-preview'),
  );
  assert(image, 'loaded image is rendered');
  assert.equal(image.attributes.src, dataUrl);
  assert.doesNotMatch(view.el('content').text(), /图片按需加载失败/);
});

test('sessions without any Pi source are marked as living outside the Pi roots', async () => {
  const homePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const row = {
    key: 'session:outside',
    sessionId: 'outside',
    sourceId: null,
    conflict: false,
    sessionName: null,
    firstUser: '审核：完成照片整理',
    question: null,
    requests: 3,
    interrupted: 0,
    tokens: 30,
    tokenCount: 3,
    model: 'test',
    updated: '2026-11-15T00:00:00Z',
    cost: { amount: 0, covered: 0, count: 3 },
  };
  const app = await page('', [], undefined, [], {
    [homePath]: {
      format: 'summary',
      total: 3,
      stale: false,
      pending: 0,
      hidden: [],
      rows: [
        row,
        { ...row, key: 'session:captured', sessionId: 'captured', piCapture: 'memory' },
        {
          ...row,
          key: 'session:saved',
          sessionId: 'saved',
          sourceId: 'saved-source',
          source: piSource,
        },
      ],
    },
  });
  const rows = app.el('sessions').children;
  assert.match(rows[0]?.text() ?? '', /无 Pi 历史/u);
  // 有 piCapture 标记或真实来源的会话不该再重复贴这个徽标。
  assert.doesNotMatch(rows[1]?.text() ?? '', /无 Pi 历史/u);
  assert.doesNotMatch(rows[2]?.text() ?? '', /无 Pi 历史/u);
  const detailPage = await page('?session=outside', [], undefined, [], {
    '/api/requests?session=outside&view=page&limit=100': {
      records: [{ ...request, sessionId: 'outside' }],
      revision: 'capture-v1',
      limited: false,
      unchanged: false,
    },
    '/api/requests/request-1': { ...request, sessionId: 'outside' },
  });
  assert.match(detailPage.el('meta').text(), /无 Pi 历史/u);
});

test('switching from a captured request with backfilled thinking to pi history does not leak thinking', async () => {
  const capturedWithThinking = {
    ...request,
    request: {
      messages: [
        { role: 'user', content: '代理请求' },
        { role: 'assistant', content: '代理回复' },
      ],
    },
    piThinking: { 1: 'SHOULD_NOT_LEAK_INTO_HISTORY' },
  };
  const view = await page('?session=session', [request], undefined, undefined, {
    '/api/requests/request-1': capturedWithThinking,
  });
  view.el('conversation').listeners.click?.();
  await tick();
  assert.match(view.el('content').text(), /SHOULD_NOT_LEAK_INTO_HISTORY/);
  const history = descendants([view.el('pi-context-bar')]).find(
    (element) => element.text() === '查看 pi 历史',
  );
  assert(history?.listeners.click);
  history.listeners.click();
  await tick();
  const text = view.el('content').text();
  assert.match(text, /历史分支 B/);
  assert.doesNotMatch(text, /SHOULD_NOT_LEAK_INTO_HISTORY/);
});

test('home search filters session titles, resets pagination, preserves sort, and clears cleanly', async () => {
  const basePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const makeRow = (id: string, title: string, requests: number) => ({
    key: `session:${id}`,
    sessionId: id,
    sourceId: null,
    conflict: false,
    sessionName: title,
    firstUser: null,
    question: null,
    requests,
    interrupted: 0,
    tokens: 100,
    tokenCount: requests,
    model: 'test',
    updated: '2026-11-15T00:00:00Z',
    cost: { amount: 0, covered: 0, count: requests },
  });
  const allRows = [makeRow('s1', '阿宁#1', 3), makeRow('s2', '小满#1', 1)];
  const matchedPath = `${basePath}&q=${encodeURIComponent('阿宁')}`;
  const sortedMatchedPath = `/api/home/sessions?page=0&limit=20&sort=requests&dir=desc&format=summary&q=${encodeURIComponent('阿宁')}`;
  const emptyPath = `${basePath}&q=${encodeURIComponent('不存在')}`;
  const app = await page('', [], undefined, [], {
    [basePath]: {
      format: 'summary',
      total: 2,
      stale: false,
      pending: 0,
      hidden: [],
      rows: allRows,
    },
    [matchedPath]: {
      format: 'summary',
      total: 1,
      stale: false,
      pending: 0,
      hidden: [],
      rows: [allRows[0]],
    },
    [sortedMatchedPath]: {
      format: 'summary',
      total: 1,
      stale: false,
      pending: 0,
      hidden: [],
      rows: [allRows[0]],
    },
    [emptyPath]: {
      format: 'summary',
      total: 0,
      stale: false,
      pending: 0,
      hidden: [],
      rows: [],
    },
  });
  const input = app.el('session-search');
  const clear = app.el('session-search-clear');
  assert.equal(clear.hidden, true);
  assert.equal(app.el('session-count').text(), '2 个会话');

  input.value = '  阿宁  ';
  input.listeners.keydown?.({ key: 'Enter' } as unknown as TestMouseEvent);
  await tick();
  assert.equal(clear.hidden, false);
  assert.equal(app.el('session-count').text(), '找到 1 个匹配会话');
  assert.equal(app.el('sessions').children.length, 1);
  assert.match(app.el('sessions').text(), /阿宁#1/);

  // Changing sort preserves the active search query.
  app.el('sort-requests').listeners.click?.();
  await tick();
  assert.equal(
    app.calls.filter((call) => call.path.startsWith('/api/home/sessions?')).at(-1)?.path,
    sortedMatchedPath,
  );

  // Empty search results render a dedicated message.
  app.el('sort-updated').listeners.click?.();
  await tick();
  input.value = '不存在';
  input.listeners.keydown?.({ key: 'Enter' } as unknown as TestMouseEvent);
  await tick();
  assert.equal(app.el('session-count').text(), '找到 0 个匹配会话');
  assert.match(app.el('sessions').text(), /未找到匹配该标题的会话/);

  // Clicking clear restores the full list without a q parameter.
  clear.listeners.click?.();
  await tick();
  assert.equal(input.value, '');
  assert.equal(clear.hidden, true);
  assert.equal(app.el('session-count').text(), '2 个会话');
  assert.equal(
    app.calls.filter((call) => call.path.startsWith('/api/home/sessions?')).at(-1)?.path,
    basePath,
  );
});

test('home batch confirmation freezes the search scope when debounce or filters change mid-dialog', async () => {
  const basePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const trashPath = `${basePath}&view=trash`;
  const searchPath = `${basePath}&q=foo`;
  const trashSearchPath = `${basePath}&q=foo&view=trash`;
  const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const activeRow = {
    key: 'session:foo-1',
    sessionId: 'foo-1',
    sourceId: null,
    conflict: false,
    sessionName: 'foo one',
    firstUser: null,
    question: null,
    requests: 2,
    interrupted: 0,
    tokens: 50,
    tokenCount: 2,
    model: 'test',
    updated: '2026-11-15T00:00:00Z',
    cost: { amount: 0, covered: 0, count: 2 },
  };
  const trashRow = { ...activeRow, loomDeleted: true, trashKind: 'loom' as const, expiresAt };
  const summary = (total: number, rows: unknown[]) => ({
    format: 'summary',
    total,
    trashTotal: total,
    selectableTotal: total,
    selectablePiTotal: 0,
    selectableLoomTotal: total,
    stale: false,
    pending: 0,
    hidden: [],
    rows,
  });
  const selectMatching = async (app: Awaited<ReturnType<typeof page>>, query: string) => {
    const input = app.el('session-search');
    input.value = query;
    input.listeners.keydown?.({ key: 'Enter' } as unknown as TestMouseEvent);
    await tick();
    const selectAll = app.el('select-all-sessions');
    selectAll.checked = true;
    selectAll.listeners.change?.();
    selectAll.checked = false;
    selectAll.listeners.change?.();
  };
  const clearSearchAndRunDebounce = async (app: Awaited<ReturnType<typeof page>>) => {
    const input = app.el('session-search');
    input.value = '';
    input.listeners.input?.();
    await app.poll();
    await tick();
  };

  // Delete: clearing search during the confirmation keeps query=foo in the payload.
  {
    const app = await page('', [], undefined, [], {
      [basePath]: summary(120, [activeRow]),
      [searchPath]: summary(120, [activeRow]),
      '/api/home/sessions/delete': { ok: true, deleted: [], purged: [], blocked: [] },
    });
    await selectMatching(app, 'foo');
    const deleteButton = app.el('delete-sessions');
    assert.equal(deleteButton.textContent, '删除全部匹配 (120)');
    deleteButton.listeners.click?.();
    assert.equal(app.el('confirm-modal').hidden, false);
    assert.match(app.el('confirm-modal-message').textContent, /匹配「foo」/);
    await clearSearchAndRunDebounce(app);
    assert.equal(
      app.calls.filter((call) => call.path.startsWith('/api/home/sessions?')).at(-1)?.path,
      basePath,
    );
    assert.match(app.el('confirm-modal-message').textContent, /匹配「foo」/);
    app.el('confirm-modal-ok').listeners.click?.();
    app.el('confirm-modal-ok').listeners.click?.();
    await tick();
    await tick();
    const call = app.calls.find((entry) => entry.path === '/api/home/sessions/delete');
    assert(call);
    assert.deepEqual(JSON.parse(call.body ?? '{}'), { allMatching: true, query: 'foo' });
  }

  // Purge: same race must not widen a trashed search scope to the whole recycle bin.
  {
    const app = await page('', [], undefined, [], {
      [basePath]: summary(120, [activeRow]),
      [trashPath]: summary(120, [trashRow]),
      [trashSearchPath]: summary(120, [trashRow]),
      '/api/home/sessions/purge': { ok: true, purged: [], blocked: [] },
    });
    app.el('home-view-trash').listeners.click?.();
    await tick();
    await tick();
    await selectMatching(app, 'foo');
    const deleteButton = app.el('delete-sessions');
    assert.equal(deleteButton.textContent, '永久清空全部匹配 (120)');
    deleteButton.listeners.click?.();
    assert.equal(app.el('confirm-modal').hidden, false);
    assert.match(app.el('confirm-modal-message').textContent, /回收站中匹配「foo」/);
    await clearSearchAndRunDebounce(app);
    assert.equal(
      app.calls.filter((call) => call.path.startsWith('/api/home/sessions?')).at(-1)?.path,
      trashPath,
    );
    assert.equal(app.el('confirm-modal').hidden, false);
    app.el('confirm-modal-ok').listeners.click?.();
    app.el('confirm-modal-ok').listeners.click?.();
    await tick();
    await tick();
    await tick();
    const call = app.calls.find((entry) => entry.path === '/api/home/sessions/purge');
    assert(call);
    assert.deepEqual(JSON.parse(call.body ?? '{}'), { allMatching: true, query: 'foo' });
  }

  // Restore: batch restore uses the same frozen query snapshot.
  {
    const app = await page('', [], undefined, [], {
      [basePath]: summary(120, [activeRow]),
      [trashPath]: summary(120, [trashRow]),
      [trashSearchPath]: summary(120, [trashRow]),
      '/api/home/sessions/restore': {
        ok: true,
        restored: [{ key: 'session:foo-1', sessionId: 'foo-1' }],
        failed: [],
      },
    });
    app.el('home-view-trash').listeners.click?.();
    await tick();
    await tick();
    await selectMatching(app, 'foo');
    const restoreButton = app.el('restore-sessions');
    assert.equal(restoreButton.textContent, '恢复全部匹配 (120)');
    restoreButton.listeners.click?.();
    assert.equal(app.el('confirm-modal').hidden, false);
    assert.match(app.el('confirm-modal-message').textContent, /回收站中匹配「foo」/);
    await clearSearchAndRunDebounce(app);
    app.el('confirm-modal-ok').listeners.click?.();
    await tick();
    await tick();
    const call = app.calls.find((entry) => entry.path === '/api/home/sessions/restore');
    assert(call);
    assert.deepEqual(JSON.parse(call.body ?? '{}'), { allMatching: true, query: 'foo' });
  }
});

test('home checkboxes select all, delete selected sessions, and double-click restores deleted Pi sessions', async () => {
  const basePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const trashPath = `${basePath}&view=trash`;
  const loomOnlyRow = {
    key: 'session:loom-only',
    sessionId: 'loom-only',
    sourceId: null,
    conflict: false,
    sessionName: '仅Loom会话',
    firstUser: null,
    question: null,
    requests: 2,
    interrupted: 0,
    tokens: 50,
    tokenCount: 2,
    model: 'test',
    updated: '2026-11-15T00:00:00Z',
    cost: { amount: 0, covered: 0, count: 2 },
  };
  const piRow = {
    key: 'session:with-pi',
    sessionId: 'with-pi',
    sourceId: 'src-pi',
    conflict: false,
    sessionName: '含Pi历史会话',
    firstUser: null,
    question: null,
    requests: 4,
    interrupted: 0,
    tokens: 200,
    tokenCount: 4,
    model: 'test',
    updated: '2026-11-15T00:01:00Z',
    cost: { amount: 0.01, covered: 4, count: 4 },
    source: { ...piSource, id: 'src-pi', sessionId: 'with-pi', status: 'available' },
  };
  const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const deletedPiRow = { ...piRow, loomDeleted: true, trashKind: 'pi' as const, expiresAt };
  const deletedLoomRow = {
    ...loomOnlyRow,
    loomDeleted: true,
    trashKind: 'loom' as const,
    expiresAt,
  };
  let state: 'initial' | 'deleted' | 'restored' | 'purged' = 'initial';
  const deleteGate = Promise.withResolvers<void>();
  const app = await page('', [], undefined, [], {
    [basePath]: () => {
      if (state === 'initial') {
        return {
          format: 'summary',
          total: 40,
          trashTotal: 0,
          selectableTotal: 40,
          selectablePiTotal: 12,
          selectableLoomTotal: 28,
          stale: false,
          pending: 0,
          hidden: [],
          rows: [piRow, loomOnlyRow],
        };
      }
      if (state === 'deleted') {
        return {
          format: 'summary',
          total: 0,
          trashTotal: 40,
          selectableTotal: 0,
          selectablePiTotal: 0,
          selectableLoomTotal: 0,
          stale: false,
          pending: 0,
          hidden: [],
          rows: [],
        };
      }
      if (state === 'purged') {
        return {
          format: 'summary',
          total: 1,
          trashTotal: 0,
          selectableTotal: 1,
          selectablePiTotal: 1,
          selectableLoomTotal: 0,
          stale: false,
          pending: 0,
          hidden: [],
          rows: [piRow],
        };
      }
      return {
        format: 'summary',
        total: 1,
        trashTotal: 39,
        selectableTotal: 1,
        selectablePiTotal: 1,
        selectableLoomTotal: 0,
        stale: false,
        pending: 0,
        hidden: [],
        rows: [piRow],
      };
    },
    [trashPath]: () => {
      if (state === 'deleted') {
        return {
          format: 'summary',
          total: 40,
          trashTotal: 40,
          selectableTotal: 40,
          selectablePiTotal: 12,
          selectableLoomTotal: 28,
          stale: false,
          pending: 0,
          hidden: [],
          rows: [deletedPiRow, deletedLoomRow],
        };
      }
      if (state === 'purged') {
        return {
          format: 'summary',
          total: 0,
          trashTotal: 0,
          selectableTotal: 0,
          selectablePiTotal: 0,
          selectableLoomTotal: 0,
          stale: false,
          pending: 0,
          hidden: [],
          rows: [],
        };
      }
      return {
        format: 'summary',
        total: 39,
        trashTotal: 39,
        selectableTotal: 39,
        selectablePiTotal: 11,
        selectableLoomTotal: 28,
        stale: false,
        pending: 0,
        hidden: [],
        rows: [deletedLoomRow],
      };
    },
    '/api/home/sessions/delete': async () => {
      await deleteGate.promise;
      state = 'deleted';
      return {
        ok: true,
        deleted: ['loom-only'],
        purged: [{ sessionId: 'with-pi', sourceId: 'src-pi' }],
        blocked: [],
      };
    },
    '/api/home/sessions/purge': () => {
      state = 'purged';
      return { ok: true, purged: ['session:loom-only'], blocked: [] };
    },
    '/api/home/sessions/restore': () => {
      state = 'restored';
      return { ok: true, kind: 'pi', sessionId: 'with-pi', sourceId: 'src-pi' };
    },
  });

  const selectAll = app.el('select-all-sessions');
  const selectionHint = app.el('session-selection-hint');
  const deleteBtn = app.el('delete-sessions');
  const viewActiveBtn = app.el('home-view-active');
  const viewTrashBtn = app.el('home-view-trash');
  assert.equal(selectAll.checked, false);
  assert.equal(selectionHint.hidden, true);
  assert.equal(deleteBtn.hidden, true);
  assert.equal(deleteBtn.disabled, true);
  assert.equal(app.el('session-count').textContent, '40 个会话');
  assert.equal(viewActiveBtn.attributes['aria-pressed'], 'true');
  assert.equal(viewTrashBtn.attributes['aria-pressed'], 'false');
  assert.equal(viewTrashBtn.textContent, '回收站');

  // Select one row -> indeterminate select-all, delete button shows count 1.
  const firstCheckbox = app.el('sessions').children[0]?.children[0]?.children[0];
  assert(firstCheckbox);
  firstCheckbox.checked = true;
  firstCheckbox.listeners.change?.();
  assert.equal(selectAll.checked, false);
  assert.equal(selectAll.indeterminate, true);
  assert.equal(selectionHint.hidden, true);
  assert.equal(deleteBtn.hidden, false);
  assert.equal(deleteBtn.textContent, '删除所选 (1)');

  // 1st click on header multi-select checkbox -> selects current page all items (2).
  selectAll.checked = true;
  selectAll.listeners.change?.();
  assert.equal(selectAll.checked, true);
  assert.equal(selectAll.indeterminate, false);
  assert.doesNotMatch(selectAll.className, /\bis-select-all-matching\b/);
  assert.equal(selectionHint.hidden, false);
  assert.match(selectionHint.textContent, /已选当前页 \(2\).*选择全部 \(40\)/);
  assert.equal(deleteBtn.textContent, '删除所选 (2)');

  // Cancelling current-page delete shows single-step modal (no step badge) and closes cleanly on Cancel.
  deleteBtn.listeners.click?.();
  assert.equal(app.el('confirm-modal').hidden, false);
  assert.equal(app.el('confirm-modal-step').hidden, true);
  assert.equal(app.el('confirm-modal-title').textContent, '移入回收站');
  app.el('confirm-modal-cancel').listeners.click?.();
  await tick();
  assert.equal(app.el('confirm-modal').hidden, true);

  // 2nd click on header multi-select checkbox -> expands to select all 40 matching sessions.
  selectAll.checked = false;
  selectAll.listeners.change?.();
  assert.equal(selectAll.checked, true);
  assert.equal(selectAll.indeterminate, false);
  assert.match(selectAll.className, /\bis-select-all-matching\b/);
  assert.equal(selectionHint.hidden, false);
  assert.match(selectionHint.textContent, /已选择全部 \(40\)/);
  assert.equal(deleteBtn.textContent, '删除全部 (40)');

  // 3rd click on header multi-select checkbox -> clears all selection.
  selectAll.checked = false;
  selectAll.listeners.change?.();
  assert.equal(selectAll.checked, false);
  assert.doesNotMatch(selectAll.className, /\bis-select-all-matching\b/);
  assert.equal(selectionHint.hidden, true);
  assert.equal(deleteBtn.hidden, true);

  // Click twice from empty -> current page (2) then all matching (40).
  selectAll.checked = true;
  selectAll.listeners.change?.();
  assert.equal(deleteBtn.textContent, '删除所选 (2)');
  selectAll.checked = false;
  selectAll.listeners.change?.();
  assert.equal(deleteBtn.textContent, '删除全部 (40)');

  // Cancelling on the second step aborts deletion (two steps shown in modal with Pi vs Loom counts).
  deleteBtn.listeners.click?.();
  assert.equal(app.el('confirm-modal').hidden, false);
  assert.equal(app.el('confirm-modal-step').hidden, false);
  assert.equal(app.el('confirm-modal-step').textContent, '第 1 / 2 步');
  assert.match(app.el('confirm-modal-message').textContent, /含 Pi 历史 12 条，Loom 独占 28 条/);
  assert.match(app.el('confirm-modal-details').text(), /28 个 Loom 独占会话/);
  assert.match(app.el('confirm-modal-details').text(), /12 个含 Pi 历史的会话/);
  app.el('confirm-modal-ok').listeners.click?.();
  assert.equal(app.el('confirm-modal').hidden, false);
  assert.equal(app.el('confirm-modal-step').textContent, '第 2 / 2 步');
  assert.match(app.el('confirm-modal-message').textContent, /含 Pi 历史 12 条，Loom 独占 28 条/);
  app.el('confirm-modal-cancel').listeners.click?.();
  await tick();
  assert.equal(app.el('confirm-modal').hidden, true);
  assert.equal(
    app.calls.some((call) => call.path === '/api/home/sessions/delete'),
    false,
    'second confirmation cancel must abort delete',
  );
  assert.equal(deleteBtn.hidden, false);

  // Confirming both steps -> UI IMMEDIATELY hides deleted rows from normal view while POST runs in background.
  deleteBtn.listeners.click?.();
  app.el('confirm-modal-ok').listeners.click?.();
  app.el('confirm-modal-ok').listeners.click?.();
  await tick();
  assert.equal(app.el('confirm-modal').hidden, true);
  assert.equal(app.el('session-count').textContent, '0 个会话');
  assert.equal(viewTrashBtn.textContent, '回收站 (40)');
  assert.equal(deleteBtn.hidden, true);
  assert.match(app.el('sessions').text(), /暂无会话/);

  // A poll arriving before the background delete finishes must not bring deleted rows back.
  await app.poll();
  assert.match(app.el('sessions').text(), /暂无会话/);

  // Complete the background delete and reconcile with server state.
  deleteGate.resolve();
  await tick();
  await tick();
  await tick();
  const deleteCall = app.calls.find((call) => call.path === '/api/home/sessions/delete');
  assert(deleteCall);
  assert.deepEqual(JSON.parse(deleteCall.body ?? '{}'), { allMatching: true, query: '' });
  assert.equal(app.el('session-count').textContent, '0 个会话');
  assert.equal(viewTrashBtn.textContent, '回收站 (40)');
  assert.equal(selectAll.disabled, true);
  assert.equal(deleteBtn.hidden, true);

  // Switch filter to Recycle Bin -> shows trashed rows with normal row styling (no brown highlight).
  viewTrashBtn.listeners.click?.();
  await tick();
  await tick();
  assert.equal(viewActiveBtn.attributes['aria-pressed'], 'false');
  assert.equal(viewTrashBtn.attributes['aria-pressed'], 'true');
  assert.equal(app.el('session-count').textContent, '回收站 40 个会话');
  const deletedRow = app.el('sessions').children[0];
  assert(deletedRow);
  assert.equal(deletedRow.className, 'session-row');
  assert.equal(deletedRow.children[0]?.children[0]?.disabled, false);
  const titleEl = deletedRow.children[1]?.children[0];
  assert.equal(titleEl?.tagName, 'span', 'trashed row title is not a clickable link');
  assert.equal(titleEl?.href, '');
  assert.match(deletedRow.text(), /含Pi历史会话/);
  assert.doesNotMatch(deletedRow.text(), /pi 来源：/);
  assert.match(deletedRow.text(), /双击从 Pi 恢复/);
  assert.match(deletedRow.text(), /200/);
  assert.equal(selectAll.disabled, false);
  assert.equal(deleteBtn.hidden, true);

  // Double-clicking and pressing Escape cancels restore and removes keydown listener.
  deletedRow.listeners.dblclick?.();
  assert.equal(app.el('confirm-modal').hidden, false);
  assert.match(app.el('confirm-modal-ok').className, /\bis-primary\b/);
  app.dispatchDocument('keydown', {
    key: 'Escape',
    preventDefault() {},
  } as unknown as TestMouseEvent);
  await tick();
  assert.equal(app.el('confirm-modal').hidden, true);
  assert.equal(
    app.calls.some((call) => call.path === '/api/home/sessions/restore'),
    false,
  );

  // Double-clicking and clicking OK calls restore and removes row from Recycle Bin.
  deletedRow.listeners.dblclick?.();
  assert.equal(app.el('confirm-modal').hidden, false);
  app.el('confirm-modal-ok').listeners.click?.();
  await tick();
  await tick();
  await tick();
  const restoreCall = app.calls.find((call) => call.path === '/api/home/sessions/restore');
  assert(restoreCall);
  assert.deepEqual(JSON.parse(restoreCall.body ?? '{}'), {
    key: 'session:with-pi',
    sessionId: 'with-pi',
    sourceId: 'src-pi',
  });
  assert.equal(viewTrashBtn.textContent, '回收站 (39)');

  // Selecting all in Recycle Bin shows 永久清空全部 (39) and requires two steps in modal.
  selectAll.checked = true;
  selectAll.listeners.change?.();
  assert.equal(deleteBtn.textContent, '永久清空所选 (1)');
  selectAll.checked = false;
  selectAll.listeners.change?.();
  assert.equal(deleteBtn.textContent, '永久清空全部 (39)');
  deleteBtn.listeners.click?.();
  assert.equal(app.el('confirm-modal').hidden, false);
  assert.equal(app.el('confirm-modal-step').textContent, '第 1 / 2 步');
  assert.match(app.el('confirm-modal-message').textContent, /永久清空回收站中全部 39 个/);
  assert.match(app.el('confirm-modal-message').textContent, /含 Pi 历史 11 条，Loom 独占 28 条/);
  app.el('confirm-modal-ok').listeners.click?.();
  assert.equal(app.el('confirm-modal-step').textContent, '第 2 / 2 步');
  app.el('confirm-modal-ok').listeners.click?.();
  await tick();
  assert.equal(app.el('session-count').textContent, '回收站 0 个会话');
  assert.equal(viewTrashBtn.textContent, '回收站');
  assert.match(app.el('sessions').text(), /回收站为空/);
  await tick();
  await tick();
  await tick();
  const purgeCall = app.calls.find((call) => call.path === '/api/home/sessions/purge');
  assert(purgeCall);
  assert.deepEqual(JSON.parse(purgeCall.body ?? '{}'), { allMatching: true, query: '' });

  // Switch back to normal Sessions view -> restored row is a clickable link again.
  viewActiveBtn.listeners.click?.();
  await tick();
  await tick();
  assert.equal(app.el('session-count').textContent, '1 个会话');
  const restoredRow = app.el('sessions').children[0];
  assert(restoredRow);
  assert.equal(restoredRow.children[1]?.children[0]?.tagName, 'a');
  const restoredCheckbox = restoredRow.children[0]?.children[0];
  assert(restoredCheckbox);
  assert.equal(restoredCheckbox.disabled, false);

  // Deleting an individual / current-page selection requires only ONE step in modal (no step badge).
  restoredCheckbox.checked = true;
  restoredCheckbox.listeners.change?.();
  assert.equal(deleteBtn.textContent, '删除所选 (1)');
  const deleteCallsBefore = app.calls.filter(
    (call) => call.path === '/api/home/sessions/delete',
  ).length;
  deleteBtn.listeners.click?.();
  assert.equal(app.el('confirm-modal').hidden, false);
  assert.equal(app.el('confirm-modal-step').hidden, true);
  app.el('confirm-modal-ok').listeners.click?.();
  await tick();
  await tick();
  await tick();
  assert.equal(app.el('confirm-modal').hidden, true);
  const deleteCallsAfter = app.calls.filter((call) => call.path === '/api/home/sessions/delete');
  assert.equal(deleteCallsAfter.length, deleteCallsBefore + 1);
  assert.deepEqual(JSON.parse(deleteCallsAfter.at(-1)?.body ?? '{}'), {
    sessions: [{ key: 'session:with-pi', sessionId: 'with-pi', sourceId: 'src-pi' }],
  });
});

test('header multi-select stays enabled when current page is all trashed but later pages have selectable sessions', async () => {
  const basePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const trashedRow = {
    key: 'session:trashed-1',
    sessionId: 'trashed-1',
    sourceId: null,
    sessionName: '回收站会话',
    firstUser: '回收站会话',
    requests: 1,
    incomplete: 0,
    tokens: 100,
    tokensKnown: 1,
    cost: 0,
    costKnown: 1,
    costTotal: 1,
    model: 'gpt-5',
    updated: '2026-04-12T00:00:00Z',
    source: null,
    loomDeleted: true,
    trashKind: 'loom' as const,
    expiresAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
  };
  let remaining = 15;
  const app = await page('', [], undefined, [], {
    [basePath]: () => ({
      format: 'summary',
      total: remaining,
      trashTotal: 20,
      selectableTotal: remaining,
      selectablePiTotal: remaining > 0 ? 5 : 0,
      selectableLoomTotal: remaining > 0 ? 10 : 0,
      stale: false,
      pending: 0,
      hidden: [],
      rows: [trashedRow],
    }),
    '/api/home/sessions/delete': () => {
      remaining = 0;
      return { ok: true, deleted: [], purged: [], blocked: [] };
    },
  });

  const selectAll = app.el('select-all-sessions');
  const deleteBtn = app.el('delete-sessions');
  const hint = app.el('session-selection-hint');
  assert.equal(selectAll.disabled, false);
  assert.equal(selectAll.checked, false);
  assert.equal(app.el('session-count').textContent, '15 个会话');
  assert.equal(app.el('home-view-trash').textContent, '回收站 (20)');
  assert.match(selectAll.title, /本页无可选项.*选择全部 \(15\)/);

  // Clicking header checkbox directly selects all 15 remaining sessions on later pages.
  selectAll.checked = true;
  selectAll.listeners.change?.();
  assert.equal(selectAll.checked, true);
  assert.match(selectAll.className, /\bis-select-all-matching\b/);
  assert.equal(deleteBtn.hidden, false);
  assert.equal(deleteBtn.textContent, '删除全部 (15)');
  assert.equal(hint.hidden, false);

  // Clicking again clears selection.
  selectAll.checked = false;
  selectAll.listeners.change?.();
  assert.equal(selectAll.checked, false);
  assert.doesNotMatch(selectAll.className, /\bis-select-all-matching\b/);
  assert.equal(deleteBtn.hidden, true);

  // Select all again and confirm both steps -> deletes all 15 and then disables header checkbox when 0 remain.
  selectAll.checked = true;
  selectAll.listeners.change?.();
  deleteBtn.listeners.click?.();
  app.el('confirm-modal-ok').listeners.click?.();
  app.el('confirm-modal-ok').listeners.click?.();
  await tick();
  await tick();
  await tick();
  await tick();
  assert.equal(selectAll.disabled, true);
  assert.equal(selectAll.checked, false);
  assert.equal(deleteBtn.hidden, true);
});

test('workspace path switcher filters home sessions and scopes select-all deletion to the chosen cwd', async () => {
  const basePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const alphaPath = `${basePath}&cwd=${encodeURIComponent('/work/alpha')}`;
  const workspaces = [
    { cwd: '/work/alpha', count: 2, updated: '2026-04-12T00:00:02Z' },
    { cwd: '/work/beta', count: 1, updated: '2026-04-12T00:00:01Z' },
    { cwd: null, count: 1, updated: '2026-04-12T00:00:00Z' },
  ];
  const rowAlpha = {
    key: 'session:alpha-1',
    sessionId: 'alpha-1',
    sourceId: null,
    cwd: '/work/alpha',
    sessionName: 'Alpha 会话',
    firstUser: 'Alpha 会话',
    requests: 1,
    incomplete: 0,
    tokens: 100,
    tokensKnown: 1,
    cost: 0,
    costKnown: 1,
    costTotal: 1,
    model: 'gpt-5',
    updated: '2026-04-12T00:00:02Z',
    source: null,
  };
  const rowBeta = {
    ...rowAlpha,
    key: 'session:beta-1',
    sessionId: 'beta-1',
    cwd: '/work/beta',
    sessionName: 'Beta 会话',
    firstUser: 'Beta 会话',
  };
  let alphaDeleted = false;
  const app = await page('', [], undefined, [], {
    [basePath]: () => ({
      format: 'summary',
      total: alphaDeleted ? 2 : 4,
      trashTotal: alphaDeleted ? 2 : 0,
      selectableTotal: alphaDeleted ? 2 : 4,
      selectablePiTotal: 0,
      selectableLoomTotal: alphaDeleted ? 2 : 4,
      workspaces: alphaDeleted ? workspaces.slice(1) : workspaces,
      stale: false,
      pending: 0,
      hidden: [],
      rows: alphaDeleted ? [rowBeta] : [rowAlpha, rowBeta],
    }),
    [alphaPath]: () => ({
      format: 'summary',
      total: alphaDeleted ? 0 : 2,
      trashTotal: alphaDeleted ? 2 : 0,
      selectableTotal: alphaDeleted ? 0 : 2,
      selectablePiTotal: 0,
      selectableLoomTotal: alphaDeleted ? 0 : 2,
      workspaces: alphaDeleted ? workspaces.slice(1) : workspaces,
      stale: false,
      pending: 0,
      hidden: [],
      rows: alphaDeleted ? [] : [rowAlpha],
    }),
    '/api/home/sessions/delete': () => {
      alphaDeleted = true;
      return { ok: true, deleted: ['alpha-1'], purged: [], blocked: [] };
    },
  });

  const select = app.el('session-workspace');
  assert.equal(select.children.length, 4);
  assert.equal(select.children[0]?.textContent, '全部路径 (4)');
  assert.equal(select.children[1]?.textContent, '/work/alpha (2)');
  assert.equal(select.children[2]?.textContent, '/work/beta (1)');
  assert.equal(select.children[3]?.textContent, '未记录路径 (1)');

  // Switch workspace to /work/alpha -> fetches with cwd param and keeps all workspace options.
  select.value = '/work/alpha';
  select.listeners.change?.();
  await tick();
  await tick();
  assert.equal(app.el('session-count').textContent, '找到 2 个匹配会话');
  assert.match(app.el('sessions').text(), /Alpha 会话/);
  const titleCell = app.el('sessions').children[0]?.children[1];
  assert.equal(titleCell?.children[1]?.className, 'session-workspace-badge');
  assert.equal(titleCell?.children[1]?.textContent, '/work/alpha');
  assert.equal(select.children.length, 4);

  // Select all matching in /work/alpha -> sends cwd in allMatching delete payload and mentions path in prompt.
  const selectAll = app.el('select-all-sessions');
  const deleteBtn = app.el('delete-sessions');
  selectAll.checked = true;
  selectAll.listeners.change?.();
  assert.equal(deleteBtn.textContent, '删除所选 (1)');
  selectAll.checked = false;
  selectAll.listeners.change?.();
  assert.equal(deleteBtn.textContent, '删除全部匹配 (2)');
  deleteBtn.listeners.click?.();
  assert.match(app.el('confirm-modal-message').textContent, /路径「\/work\/alpha」中/);
  // Clicking the dimmed backdrop cancels cleanly.
  app.el('confirm-modal').listeners.click?.({
    target: app.el('confirm-modal'),
  } as unknown as TestMouseEvent);
  await tick();
  assert.equal(app.el('confirm-modal').hidden, true);
  assert.equal(
    app.calls.some((call) => call.path === '/api/home/sessions/delete'),
    false,
  );
  // Confirming both steps runs the scoped delete.
  deleteBtn.listeners.click?.();
  app.el('confirm-modal-ok').listeners.click?.();
  app.el('confirm-modal-ok').listeners.click?.();
  await tick();
  await tick();
  await tick();
  await tick();
  const deleteCall = app.calls.find((call) => call.path === '/api/home/sessions/delete');
  assert(deleteCall);
  assert.deepEqual(JSON.parse(deleteCall.body ?? '{}'), {
    allMatching: true,
    query: '',
    cwd: '/work/alpha',
  });
  assert.match(app.el('sessions').text(), /该路径下暂无会话/);
  assert.equal(app.el('session-count').textContent, '找到 0 个匹配会话');

  // Switch back to all workspaces -> omits cwd query param.
  select.value = '';
  select.listeners.change?.();
  await tick();
  await tick();
  assert.equal(app.el('session-count').textContent, '2 个会话');
  assert.match(app.el('sessions').text(), /Beta 会话/);
});

test('home table highlights selected rows, supports select-cell click, and sets model/Pi-only tooltips', async () => {
  const basePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const app = await page('', [], undefined, [], {
    [basePath]: () => ({
      format: 'summary',
      total: 2,
      trashTotal: 0,
      selectableTotal: 2,
      selectablePiTotal: 1,
      selectableLoomTotal: 1,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [
        {
          key: 'session:loom-1',
          sessionId: 'loom-1',
          sourceId: null,
          source: null,
          conflict: false,
          requests: 4,
          interrupted: 1,
          tokens: 12000,
          tokenCount: 3,
          cost: { amount: 0.0123, covered: 2, count: 4 },
          model: 'opendesign/deepseek-v4.1-flash-eco',
          updated: '2026-04-02T00:00:00.000Z',
          cwd: '/work/demo',
          sessionName: 'Loom 会话',
          firstUser: 'Loom 会话',
        },
        {
          key: 'session:pi-only',
          sessionId: 'pi-only',
          sourceId: 'src-pi',
          source: {
            id: 'src-pi',
            sessionId: 'pi-only',
            name: 'Pi 历史会话',
            status: 'available',
            replies: 3,
            totalTokens: 4200,
          },
          conflict: false,
          requests: 0,
          interrupted: 0,
          tokens: 4200,
          tokenCount: 0,
          cost: { amount: 0, covered: 0, count: 0 },
          model: 'google/models/gemini-4-hydrogen',
          updated: '2026-04-01T00:00:00.000Z',
          cwd: '/work/demo',
          sessionName: 'Pi 历史会话',
          firstUser: 'Pi 历史会话',
        },
      ],
    }),
  });

  const rows = app.el('sessions').children;
  assert.equal(rows.length, 2);
  const firstRow = rows[0]!;
  const secondRow = rows[1]!;

  // Cell classes, agent column, sublines, model tooltip, and Pi-only token tooltip.
  assert.match(firstRow.children[2]?.className ?? '', /\bsession-agent-col\b/);
  assert.equal(firstRow.children[2]?.text(), '代理');
  assert.match(secondRow.children[2]?.className ?? '', /\bsession-agent-col\b/);
  assert.equal(secondRow.children[2]?.text(), 'Pi');
  assert.match(firstRow.children[3]?.className ?? '', /\bsession-num-col\b/);
  assert.match(firstRow.children[3]?.children[0]?.className ?? '', /\bsession-subline\b/);
  assert.equal(firstRow.children[3]?.children[0]?.textContent, '1 条残缺');
  assert.match(firstRow.children[4]?.children[0]?.className ?? '', /\bsession-subline\b/);
  assert.equal(firstRow.children[4]?.children[0]?.textContent, '（3/4）');
  assert.match(firstRow.children[5]?.children[0]?.className ?? '', /\bsession-subline\b/);
  assert.equal(firstRow.children[5]?.children[0]?.textContent, '（2/4）');
  assert.match(firstRow.children[6]?.className ?? '', /\bsession-model-col\b/);
  assert.equal(firstRow.children[6]?.title, 'opendesign/deepseek-v4.1-flash-eco');
  assert.match(secondRow.children[4]?.title ?? '', /来自 Pi 历史记录/);

  // Clicking the checkbox cell toggles selection and highlights the row.
  const firstSelectCell = firstRow.children[0]!;
  const firstCheckbox = firstSelectCell.children[0]!;
  assert.doesNotMatch(firstRow.className, /\bis-selected\b/);
  firstSelectCell.listeners.click?.({ target: firstSelectCell } as unknown as TestMouseEvent);
  assert.equal(firstCheckbox.checked, true);
  assert.match(firstRow.className, /\bis-selected\b/);

  // Clicking the cell again deselects it.
  firstSelectCell.listeners.click?.({ target: firstSelectCell } as unknown as TestMouseEvent);
  assert.equal(firstCheckbox.checked, false);
  assert.doesNotMatch(firstRow.className, /\bis-selected\b/);

  // Header select-all highlights all selectable rows.
  const selectAll = app.el('select-all-sessions');
  selectAll.checked = true;
  selectAll.listeners.change?.();
  assert.match(firstRow.className, /\bis-selected\b/);
  assert.match(secondRow.className, /\bis-selected\b/);
  selectAll.checked = false;
  selectAll.listeners.change?.();
  assert.doesNotMatch(firstRow.className, /\bis-selected\b/);
  assert.doesNotMatch(secondRow.className, /\bis-selected\b/);
});

test('home table Agent column renders Pi, DSH, and Proxy badges on regular and duplicate-group rows', async () => {
  const activePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const dshOnlyPath =
    '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary&agent=dsh';
  const proxyOnlyPath =
    '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary&agent=proxy';
  const dupPath =
    '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary&filter=duplicates';
  const dshRow = {
    key: 'session:dsh-1',
    sessionId: 'dsh-1',
    sourceId: null,
    conflict: false,
    client: 'dsh' as const,
    sessionName: 'Shared Title',
    firstUser: 'Hello from DSH',
    question: null,
    requests: 2,
    interrupted: 0,
    tokens: 1200,
    tokenCount: 2,
    model: 'deepseek-chat',
    updated: '2026-12-26T06:00:00Z',
    cost: { amount: 0.01, covered: 2, count: 2 },
  };
  const piRow = {
    key: 'session:pi-1',
    sessionId: 'pi-1',
    sourceId: null,
    conflict: false,
    client: 'pi' as const,
    sessionName: 'Shared Title',
    firstUser: 'Hello from Pi',
    question: null,
    requests: 3,
    interrupted: 0,
    tokens: 2400,
    tokenCount: 3,
    model: 'claude-sonnet-4-5',
    updated: '2026-12-26T05:00:00Z',
    cost: { amount: 0.02, covered: 3, count: 3 },
  };
  const proxyRow = {
    key: 'session:proxy-1',
    sessionId: 'proxy-1',
    sourceId: null,
    conflict: false,
    sessionName: 'Raw Proxy Session',
    firstUser: 'curl test',
    question: null,
    requests: 1,
    interrupted: 0,
    tokens: 100,
    tokenCount: 1,
    model: 'gpt-4o',
    updated: '2026-12-26T04:00:00Z',
    cost: { amount: 0.001, covered: 1, count: 1 },
  };
  const app = await page('', [], undefined, [], {
    [activePath]: () => ({
      format: 'summary',
      total: 3,
      trashTotal: 0,
      selectableTotal: 3,
      rows: [dshRow, piRow, proxyRow],
      workspaces: [],
      hidden: [],
      pending: 0,
      stale: false,
    }),
    [dshOnlyPath]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 0,
      selectableTotal: 1,
      rows: [dshRow],
      workspaces: [],
      hidden: [],
      pending: 0,
      stale: false,
    }),
    [proxyOnlyPath]: () => ({
      format: 'summary',
      total: 0,
      trashTotal: 0,
      selectableTotal: 0,
      rows: [],
      workspaces: [],
      hidden: [],
      pending: 0,
      stale: false,
    }),
    [dupPath]: () => ({
      format: 'summary',
      total: 1,
      duplicateGroupTotal: 1,
      duplicateSessionTotal: 2,
      olderDuplicateTotal: 1,
      trashTotal: 0,
      selectableTotal: 2,
      groups: [
        {
          groupKey: 'title:shared title',
          title: 'Shared Title',
          count: 2,
          totalRequests: 5,
          totalTokens: 3600,
          totalCost: 0.03,
          costCovered: 5,
          latestUpdated: '2026-12-26T06:00:00Z',
          rows: [dshRow, piRow],
        },
      ],
      rows: [],
      workspaces: [],
      hidden: [],
      pending: 0,
      stale: false,
    }),
  });

  const rows = app.el('sessions').children;
  assert.equal(rows.length, 3);
  assert.equal(rows[0]?.children[2]?.text(), 'DSH');
  assert.doesNotMatch(rows[0]?.children[1]?.text() ?? '', /\bDSH\b/);
  assert.equal(rows[1]?.children[2]?.text(), 'Pi');
  assert.equal(rows[2]?.children[2]?.text(), '代理');

  // Switch to Duplicate Titles filter: group row shows deduplicated DSH + Pi badges.
  app.el('quick-filter-duplicates').listeners.click?.();
  await tick();
  const groupRows = app.el('sessions').children;
  assert.equal(groupRows.length, 1);
  assert.match(groupRows[0]?.children[2]?.className ?? '', /\bsession-agent-col\b/);
  assert.match(groupRows[0]?.children[2]?.text() ?? '', /DSH/);
  assert.match(groupRows[0]?.children[2]?.text() ?? '', /Pi/);

  // Turn off duplicate filter and filter via the Agent header dropdown.
  app.el('quick-filter-duplicates').listeners.click?.();
  await tick();
  const agentSelect = app.el('session-agent-filter');
  agentSelect.value = 'dsh';
  agentSelect.listeners.change?.();
  await tick();
  assert.equal(app.el('sessions').children.length, 1);
  assert.equal(app.el('sessions').children[0]?.children[2]?.text(), 'DSH');
  assert.match(agentSelect.className, /\bis-filtered\b/);

  // Empty state for an agent filter mentions that agent cleanly.
  agentSelect.value = 'proxy';
  agentSelect.listeners.change?.();
  await tick();
  assert.match(app.el('sessions').text(), /未找到来自「代理」的会话/);

  // Resetting to all clears the active filter state.
  agentSelect.value = '';
  agentSelect.listeners.change?.();
  await tick();
  assert.equal(app.el('sessions').children.length, 3);
  assert.doesNotMatch(agentSelect.className, /\bis-filtered\b/);
});

test('home agent dropdown renders only agent categories present in the database', async () => {
  const activePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const dshOnlyPath =
    '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary&agent=dsh';
  let availableAgents: string[] = ['pi', 'dsh'];
  const piRow = {
    key: 'session:pi-only',
    sessionId: 'pi-only',
    sourceId: 'src-pi',
    source: { id: 'src-pi', sessionId: 'pi-only', name: 'Pi Session', status: 'available' },
    conflict: false,
    sessionName: 'Pi Session',
    firstUser: 'Pi Session',
    requests: 1,
    interrupted: 0,
    tokens: 100,
    tokenCount: 1,
    model: 'claude-sonnet-4-6',
    updated: '2026-12-27T05:00:00Z',
    cost: { amount: 0.01, covered: 1, count: 1 },
  };
  const dshRow = {
    key: 'session:dsh-only',
    sessionId: 'dsh-only',
    sourceId: null,
    conflict: false,
    client: 'dsh',
    sessionName: 'DSH Session',
    firstUser: 'DSH Session',
    requests: 1,
    interrupted: 0,
    tokens: 100,
    tokenCount: 1,
    model: 'deepseek-chat',
    updated: '2026-12-27T06:00:00Z',
    cost: { amount: 0.01, covered: 1, count: 1 },
  };
  const app = await page('', [], undefined, [], {
    [activePath]: () => ({
      format: 'summary',
      total: availableAgents.includes('dsh') ? 2 : 1,
      trashTotal: 0,
      selectableTotal: availableAgents.includes('dsh') ? 2 : 1,
      rows: availableAgents.includes('dsh') ? [dshRow, piRow] : [piRow],
      workspaces: [],
      availableAgents,
      hidden: [],
      pending: 0,
      stale: false,
    }),
    [dshOnlyPath]: () => ({
      format: 'summary',
      total: availableAgents.includes('dsh') ? 1 : 0,
      trashTotal: 0,
      selectableTotal: availableAgents.includes('dsh') ? 1 : 0,
      rows: availableAgents.includes('dsh') ? [dshRow] : [],
      workspaces: [],
      availableAgents,
      hidden: [],
      pending: 0,
      stale: false,
    }),
  });

  const agentSelect = app.el('session-agent-filter');
  const optionValues = () => agentSelect.children.map((opt) => opt.value);
  assert.deepEqual(optionValues(), ['', 'pi', 'dsh']);

  // Selecting an agent that later disappears from the DB keeps a fallback option until cleared.
  availableAgents = ['pi'];
  agentSelect.value = 'dsh';
  agentSelect.listeners.change?.();
  await tick();
  assert.deepEqual(optionValues(), ['', 'pi', 'dsh']);
  assert.equal(agentSelect.value, 'dsh');

  // Clearing back to All removes the absent agent from the dropdown.
  agentSelect.value = '';
  agentSelect.listeners.change?.();
  await tick();
  assert.deepEqual(optionValues(), ['', 'pi']);
});

test('delete and purge modals support selecting Loom-only or Pi-history category', async () => {
  const activePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const trashPath =
    '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary&view=trash';
  let loomPurged = false;
  const app = await page('', [], undefined, [], {
    [activePath]: () => ({
      format: 'summary',
      total: 2,
      trashTotal: loomPurged ? 1 : 409,
      selectableTotal: 2,
      selectablePiTotal: 1,
      selectableLoomTotal: 1,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [
        {
          key: 'session:loom-a',
          sessionId: 'loom-a',
          sourceId: null,
          source: null,
          conflict: false,
          requests: 1,
          interrupted: 0,
          tokens: 100,
          tokenCount: 1,
          cost: { amount: 0, covered: 1, count: 1 },
          model: 'gpt-5',
          updated: '2026-04-02T00:00:00.000Z',
          sessionName: 'Loom 独占',
          firstUser: 'Loom 独占',
        },
        {
          key: 'session:pi-a',
          sessionId: 'pi-a',
          sourceId: 'src-pi-a',
          source: {
            id: 'src-pi-a',
            sessionId: 'pi-a',
            name: 'Pi 历史',
            status: 'available',
            replies: 2,
          },
          conflict: false,
          requests: 1,
          interrupted: 0,
          tokens: 200,
          tokenCount: 1,
          cost: { amount: 0, covered: 1, count: 1 },
          model: 'gpt-5',
          updated: '2026-04-01T00:00:00.000Z',
          sessionName: 'Pi 历史',
          firstUser: 'Pi 历史',
        },
      ],
    }),
    [trashPath]: () => ({
      format: 'summary',
      total: loomPurged ? 1 : 409,
      trashTotal: loomPurged ? 1 : 409,
      selectableTotal: loomPurged ? 1 : 409,
      selectablePiTotal: 1,
      selectableLoomTotal: loomPurged ? 0 : 408,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: loomPurged
        ? [
            {
              key: 'session:trash-pi',
              sessionId: 'trash-pi',
              sourceId: 'src-trash-pi',
              source: null,
              conflict: false,
              requests: 0,
              interrupted: 0,
              tokens: 500,
              tokenCount: 0,
              cost: { amount: 0, covered: 0, count: 0 },
              model: 'gpt-5',
              updated: '2026-04-01T00:00:00.000Z',
              sessionName: '回收站 Pi',
              firstUser: '回收站 Pi',
              loomDeleted: true,
              trashKind: 'pi',
              expiresAt: '2026-04-10T00:00:00.000Z',
            },
          ]
        : [
            {
              key: 'session:trash-loom',
              sessionId: 'trash-loom',
              sourceId: null,
              source: null,
              conflict: false,
              requests: 1,
              interrupted: 0,
              tokens: 300,
              tokenCount: 1,
              cost: { amount: 0, covered: 1, count: 1 },
              model: 'gpt-5',
              updated: '2026-04-02T00:00:00.000Z',
              sessionName: '回收站 Loom',
              firstUser: '回收站 Loom',
              loomDeleted: true,
              trashKind: 'loom',
              expiresAt: '2026-04-10T00:00:00.000Z',
            },
            {
              key: 'session:trash-pi',
              sessionId: 'trash-pi',
              sourceId: 'src-trash-pi',
              source: null,
              conflict: false,
              requests: 0,
              interrupted: 0,
              tokens: 500,
              tokenCount: 0,
              cost: { amount: 0, covered: 0, count: 0 },
              model: 'gpt-5',
              updated: '2026-04-01T00:00:00.000Z',
              sessionName: '回收站 Pi',
              firstUser: '回收站 Pi',
              loomDeleted: true,
              trashKind: 'pi',
              expiresAt: '2026-04-10T00:00:00.000Z',
            },
          ],
    }),
    '/api/home/sessions/delete': () => ({ ok: true, deleted: ['loom-a'], purged: [], blocked: [] }),
    '/api/home/sessions/purge': () => {
      loomPurged = true;
      return { ok: true, purged: ['session:trash-loom'], blocked: [] };
    },
  });

  // 1) Explicit mixed selection on active list: uncheck Pi -> deletes only Loom-only session.
  const selectAll = app.el('select-all-sessions');
  const deleteBtn = app.el('delete-sessions');
  selectAll.checked = true;
  selectAll.listeners.change?.();
  deleteBtn.listeners.click?.();
  assert.equal(app.el('confirm-modal').hidden, false);
  assert.equal(app.el('confirm-modal-options').hidden, false);
  const activeOptionInputs = descendants([app.el('confirm-modal-options')]).filter(
    (node) => node.tagName === 'input',
  );
  assert.equal(activeOptionInputs.length, 2);
  const activePiBox = activeOptionInputs.find((node) => node.dataset.optionId === 'pi')!;
  activePiBox.checked = false;
  activePiBox.listeners.change?.();
  assert.match(app.el('confirm-modal-message').textContent, /1 个Loom 独占会话/);
  assert.doesNotMatch(app.el('confirm-modal-details').text(), /含 Pi 历史/);
  app.el('confirm-modal-ok').listeners.click?.();
  await tick();
  await tick();
  await tick();
  const deleteCall = app.calls.find((call) => call.path === '/api/home/sessions/delete');
  assert(deleteCall);
  assert.deepEqual(JSON.parse(deleteCall.body ?? '{}'), {
    sessions: [{ key: 'session:loom-a', sessionId: 'loom-a', sourceId: null }],
  });

  // 2) Switch to trash view, select all matching (408 Loom + 1 Pi), purge Loom-only.
  app.el('home-view-trash').listeners.click?.();
  await tick();
  await tick();
  selectAll.checked = true;
  selectAll.listeners.change?.();
  selectAll.checked = false;
  selectAll.listeners.change?.();
  deleteBtn.listeners.click?.();
  assert.equal(app.el('confirm-modal-options').hidden, false);
  const trashOptionInputs = descendants([app.el('confirm-modal-options')]).filter(
    (node) => node.tagName === 'input',
  );
  const trashLoomBox = trashOptionInputs.find((node) => node.dataset.optionId === 'loom')!;
  const trashPiBox = trashOptionInputs.find((node) => node.dataset.optionId === 'pi')!;
  // Uncheck Pi -> message & details show only 408 Loom-only sessions.
  trashPiBox.checked = false;
  trashPiBox.listeners.change?.();
  assert.match(app.el('confirm-modal-message').textContent, /408 个Loom 独占会话/);
  assert.doesNotMatch(app.el('confirm-modal-details').text(), /Pi 历史/);
  // Uncheck Loom too -> confirm button becomes disabled.
  trashLoomBox.checked = false;
  trashLoomBox.listeners.change?.();
  assert.equal(app.el('confirm-modal-ok').disabled, true);
  assert.match(app.el('confirm-modal-message').textContent, /请至少勾选一种/);
  // Re-check Loom -> proceed through step 1 & step 2.
  trashLoomBox.checked = true;
  trashLoomBox.listeners.change?.();
  assert.equal(app.el('confirm-modal-ok').disabled, false);
  app.el('confirm-modal-ok').listeners.click?.();
  assert.equal(app.el('confirm-modal-step').textContent, '第 2 / 2 步');
  assert.match(app.el('confirm-modal-message').textContent, /408 个Loom 独占会话/);
  app.el('confirm-modal-ok').listeners.click?.();
  await Promise.resolve();
  // Optimistic UI immediately removes Loom row while keeping the Pi trash row visible.
  assert.equal(app.el('sessions').children.length, 1);
  assert.match(app.el('sessions').text(), /回收站 Pi/);
  await tick();
  await tick();
  await tick();
  await tick();
  const purgeCall = app.calls.find((call) => call.path === '/api/home/sessions/purge');
  assert(purgeCall);
  assert.deepEqual(JSON.parse(purgeCall.body ?? '{}'), {
    allMatching: true,
    query: '',
    kind: 'loom',
  });
});

test('pending single-kind purge reduces trash count shown in active view', async () => {
  const activePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const trashPath = `${activePath}&view=trash`;
  const purgeGate = Promise.withResolvers<Response>();
  const trashRow = (kind: 'loom' | 'pi') => ({
    key: `session:trash-${kind}`,
    sessionId: `trash-${kind}`,
    sourceId: kind === 'pi' ? 'src-trash-pi' : null,
    source: null,
    conflict: false,
    requests: 0,
    interrupted: 0,
    tokens: 100,
    tokenCount: 0,
    cost: { amount: 0, covered: 0, count: 0 },
    model: 'gpt-5',
    updated: '2026-04-01T00:00:00.000Z',
    sessionName: `回收站 ${kind}`,
    firstUser: `回收站 ${kind}`,
    loomDeleted: true,
    trashKind: kind,
    expiresAt: '2026-04-10T00:00:00.000Z',
  });
  const app = await page('', [], undefined, [], {
    [activePath]: () => ({
      format: 'summary',
      total: 0,
      trashTotal: 4,
      selectableTotal: 0,
      selectablePiTotal: 0,
      selectableLoomTotal: 0,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [],
    }),
    [trashPath]: () => ({
      format: 'summary',
      total: 4,
      trashTotal: 4,
      selectableTotal: 4,
      selectablePiTotal: 2,
      selectableLoomTotal: 2,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [trashRow('loom'), trashRow('pi')],
    }),
    '/api/home/sessions/purge': () => purgeGate.promise,
  });

  app.el('home-view-trash').listeners.click?.();
  await tick();
  await tick();
  const selectAll = app.el('select-all-sessions');
  const deleteBtn = app.el('delete-sessions');
  selectAll.checked = true;
  selectAll.listeners.change?.();
  selectAll.checked = false;
  selectAll.listeners.change?.();
  deleteBtn.listeners.click?.();
  const optionInputs = descendants([app.el('confirm-modal-options')]).filter(
    (node) => node.tagName === 'input',
  );
  const piBox = optionInputs.find((node) => node.dataset.optionId === 'pi');
  assert(piBox);
  piBox.checked = false;
  piBox.listeners.change?.();
  app.el('confirm-modal-ok').listeners.click?.();
  app.el('confirm-modal-ok').listeners.click?.();
  await Promise.resolve();
  assert.equal(app.el('home-view-trash').textContent, '回收站 (2)');

  // Switching back to active while the single-kind purge is still in flight must not
  // restore the stale trash total returned by the server.
  app.el('home-view-active').listeners.click?.();
  await tick();
  await tick();
  assert.equal(app.el('home-view-trash').textContent, '回收站 (2)');
  purgeGate.resolve(Response.json({ ok: true, purged: ['session:trash-loom'], blocked: [] }));
  await tick();
  await tick();
});

test('clicking a specific model in the overview chart filters home sessions and syncs clearing', async () => {
  const basePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const gptOpenaiPath = `${basePath}&model=gpt-5&provider=openai`;
  const claudeOnlyPath = `${basePath}&model=claude-sonnet-4`;
  const rowGpt = {
    key: 'session:s-gpt',
    sessionId: 's-gpt',
    sourceId: null,
    source: null,
    conflict: false,
    requests: 2,
    interrupted: 0,
    tokens: 500,
    tokenCount: 2,
    cost: { amount: 0.01, covered: 2, count: 2 },
    model: 'gpt-5',
    updated: '2026-04-02T00:00:00.000Z',
    sessionName: '含 GPT-5 会话',
    firstUser: '含 GPT-5 会话',
  };
  const rowClaude = {
    key: 'session:s-claude',
    sessionId: 's-claude',
    sourceId: null,
    source: null,
    conflict: false,
    requests: 1,
    interrupted: 0,
    tokens: 300,
    tokenCount: 1,
    cost: { amount: 0.01, covered: 1, count: 1 },
    model: 'claude-sonnet-4',
    updated: '2026-04-01T00:00:00.000Z',
    sessionName: '含 Claude 会话',
    firstUser: '含 Claude 会话',
  };
  const app = await page('', [], undefined, [], {
    [basePath]: () => ({
      format: 'summary',
      total: 2,
      trashTotal: 0,
      selectableTotal: 2,
      selectablePiTotal: 0,
      selectableLoomTotal: 2,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowGpt, rowClaude],
    }),
    [gptOpenaiPath]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 0,
      selectableTotal: 1,
      selectablePiTotal: 0,
      selectableLoomTotal: 1,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowGpt],
    }),
    [claudeOnlyPath]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 0,
      selectableTotal: 1,
      selectablePiTotal: 0,
      selectableLoomTotal: 1,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowClaude],
    }),
    '/api/home/overview': () => ({
      ready: true,
      stale: false,
      generatedAt: '2026-04-02T00:00:00.000Z',
      totals: [
        {
          amount: 0.02,
          covered: 3,
          count: 3,
          modelUsage: [
            {
              day: '2026-04-02',
              provider: 'openai',
              model: 'gpt-5',
              tokens: 500,
              tokenCount: 2,
              amount: 0.01,
              costCount: 2,
              count: 2,
            },
            {
              day: '2026-04-01',
              provider: 'anthropic',
              model: 'claude-sonnet-4',
              tokens: 300,
              tokenCount: 1,
              amount: 0.01,
              costCount: 1,
              count: 1,
            },
          ],
        },
      ],
    }),
  });
  clickIn(app.el('home-overview'), '所有');

  // 1) In provider split, clicking a provider drills down WITHOUT filtering sessions yet.
  const providerRows = descendants([app.el('home-overview')]).filter(
    (node) => node.className === 'model-chart-legend-item',
  );
  const openaiBtn = providerRows.find((node) => node.text().includes('OpenAI'));
  assert(openaiBtn?.listeners.click);
  openaiBtn.listeners.click();
  await tick();
  assert.equal(app.el('session-model-filter').hidden, true);
  assert.equal(
    app.calls.some((call) => call.path.includes('model=')),
    false,
  );

  // Clicking a specific model inside provider drilldown filters sessions with model + provider.
  const drillModelBtn = descendants([app.el('home-overview')]).find(
    (node) => node.className === 'model-chart-legend-item' && node.text().includes('gpt-5'),
  );
  assert(drillModelBtn?.listeners.click);
  drillModelBtn.listeners.click();
  await tick();
  await tick();
  assert.equal(app.el('session-model-filter').hidden, false);
  assert.match(app.el('session-model-filter').text(), /模型：gpt-5 · OpenAI/);
  assert.equal(app.el('sessions').children.length, 1);
  assert.match(app.el('sessions').text(), /含 GPT-5 会话/);
  assert.equal(app.el('session-count').textContent, '找到 1 个匹配会话');

  // Clicking the chip's clear button clears the model filter and refreshes all sessions.
  const chipClear = descendants([app.el('session-model-filter')]).find(
    (node) => node.tagName === 'button',
  );
  assert(chipClear?.listeners.click);
  chipClear.listeners.click();
  await tick();
  await tick();
  assert.equal(app.el('session-model-filter').hidden, true);
  assert.equal(app.el('sessions').children.length, 2);

  // 2) In "模型" split, clicking a model filters sessions by model only (no provider param).
  clickIn(app.el('home-overview'), '模型');
  const claudeBtn = descendants([app.el('home-overview')]).find(
    (node) =>
      node.className === 'model-chart-legend-item' && node.text().includes('claude-sonnet-4'),
  );
  assert(claudeBtn?.listeners.click);
  claudeBtn.listeners.click();
  await tick();
  await tick();
  assert.equal(app.el('session-model-filter').hidden, false);
  assert.match(app.el('session-model-filter').text(), /模型：claude-sonnet-4/);
  assert.equal(app.el('sessions').children.length, 1);
  assert.match(app.el('sessions').text(), /含 Claude 会话/);

  // Clicking "显示全部模型" clears the filter.
  clickIn(app.el('home-overview'), '显示全部模型');
  await tick();
  await tick();
  assert.equal(app.el('session-model-filter').hidden, true);
  assert.equal(app.el('sessions').children.length, 2);
});

test('select-all and delete scope label include model filter', async () => {
  const basePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const gptOpenaiPath = `${basePath}&model=gpt-5&provider=openai`;
  const rowGpt = {
    key: 'session:s-gpt',
    sessionId: 's-gpt',
    sourceId: null,
    source: null,
    conflict: false,
    requests: 2,
    interrupted: 0,
    tokens: 500,
    tokenCount: 2,
    cost: { amount: 0.01, covered: 2, count: 2 },
    model: 'gpt-5',
    updated: '2026-04-02T00:00:00.000Z',
    sessionName: '含 GPT-5 会话',
    firstUser: '含 GPT-5 会话',
  };
  const summary = (total: number) => ({
    format: 'summary',
    total,
    trashTotal: 0,
    selectableTotal: total,
    selectablePiTotal: 0,
    selectableLoomTotal: total,
    workspaces: [],
    stale: false,
    pending: 0,
    hidden: [],
    rows: [rowGpt],
  });
  const app = await page('', [], undefined, [], {
    [basePath]: () => summary(2),
    [gptOpenaiPath]: () => summary(25),
    '/api/home/overview': () => ({
      ready: true,
      stale: false,
      generatedAt: '2026-04-02T00:00:00.000Z',
      totals: [
        {
          amount: 0.01,
          covered: 2,
          count: 2,
          modelUsage: [
            {
              day: '2026-04-02',
              provider: 'openai',
              model: 'gpt-5',
              tokens: 500,
              tokenCount: 2,
              amount: 0.01,
              costCount: 2,
              count: 2,
            },
          ],
        },
      ],
    }),
  });
  clickIn(app.el('home-overview'), '所有');
  const providerBtn = descendants([app.el('home-overview')]).find(
    (node) => node.className === 'model-chart-legend-item' && node.text().includes('OpenAI'),
  );
  providerBtn?.listeners.click?.();
  await tick();
  const drillModelBtn = descendants([app.el('home-overview')]).find(
    (node) => node.className === 'model-chart-legend-item' && node.text().includes('gpt-5'),
  );
  drillModelBtn?.listeners.click?.();
  await tick();
  await tick();
  assert.equal(app.el('session-model-filter').hidden, false);
  const selectAll = app.el('select-all-sessions');
  selectAll.checked = true;
  selectAll.listeners.change?.();
  assert.match(selectAll.title, /已选当前页 \(1\)，再次点击选择全部匹配 \(25\)/);
  assert.match(selectAll.attributes['aria-label'] ?? '', /全部匹配/);
  selectAll.checked = true;
  selectAll.listeners.change?.();
  assert.match(selectAll.title, /已选择全部匹配 \(25\)/);
  assert.equal(app.el('delete-sessions').textContent, '删除全部匹配 (25)');
});

test('model chart preserves legend and horizontal scroll position across overview and session refreshes', async () => {
  let overviewTick = 1;
  const basePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const app = await page('', [], undefined, [], {
    [basePath]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 0,
      selectableTotal: 1,
      selectablePiTotal: 0,
      selectableLoomTotal: 1,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [
        {
          key: 'session:s-1',
          sessionId: 's-1',
          sourceId: null,
          source: null,
          conflict: false,
          requests: overviewTick,
          interrupted: 0,
          tokens: 500 * overviewTick,
          tokenCount: overviewTick,
          cost: { amount: 0.01 * overviewTick, covered: overviewTick, count: overviewTick },
          model: 'gpt-5',
          updated: `2026-04-02T00:00:0${overviewTick}.000Z`,
          sessionName: '测试会话',
          firstUser: '测试会话',
        },
      ],
    }),
    '/api/home/overview': () => ({
      ready: true,
      stale: false,
      generatedAt: `2026-04-02T00:00:0${overviewTick}.000Z`,
      totals: [
        {
          amount: 0.01 * overviewTick,
          covered: overviewTick,
          count: overviewTick,
          modelUsage: [
            {
              day: '2026-04-02',
              provider: 'openai',
              model: 'gpt-5',
              tokens: 500 * overviewTick,
              tokenCount: overviewTick,
              amount: 0.01 * overviewTick,
              costCount: overviewTick,
              count: overviewTick,
            },
          ],
        },
      ],
    }),
  });
  clickIn(app.el('home-overview'), '所有');
  const firstLegend = descendants([app.el('home-overview')]).find(
    (node) => node.className === 'model-chart-legend',
  );
  const firstScroller = descendants([app.el('home-overview')]).find(
    (node) => node.className === 'model-chart-scroll',
  );
  assert(firstLegend && firstScroller);
  firstLegend.scrollTop = 120;
  firstLegend.listeners.scroll?.();
  firstScroller.scrollLeft = 75;
  firstScroller.listeners.scroll?.();

  // Polling with an updated overview snapshot re-renders the chart but preserves scroll offsets.
  overviewTick = 2;
  await app.poll();
  await tick();
  await tick();
  const nextLegend = descendants([app.el('home-overview')]).find(
    (node) => node.className === 'model-chart-legend',
  );
  const nextScroller = descendants([app.el('home-overview')]).find(
    (node) => node.className === 'model-chart-scroll',
  );
  assert(nextLegend && nextScroller);
  assert.equal(nextLegend.scrollTop, 120);
  assert.equal(nextScroller.scrollLeft, 75);
});

test('clicking 其他 in the overview chart expands folded models and allows selecting them to filter sessions', async () => {
  const basePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const tailModelPath = `${basePath}&model=model-tail-9`;
  const rowAll = {
    key: 'session:s-all',
    sessionId: 's-all',
    sourceId: null,
    source: null,
    conflict: false,
    requests: 1,
    interrupted: 0,
    tokens: 100,
    tokenCount: 1,
    cost: { amount: 0, covered: 1, count: 1 },
    model: 'model-1',
    updated: '2026-04-02T00:00:00.000Z',
    sessionName: '普通会话',
    firstUser: '普通会话',
  };
  const rowTail = {
    ...rowAll,
    key: 'session:s-tail',
    sessionId: 's-tail',
    model: 'model-tail-9',
    sessionName: '尾部模型会话',
    firstUser: '尾部模型会话',
  };
  const modelUsage = Array.from({ length: 9 }, (_, i) => ({
    day: '2026-04-02',
    provider: 'openai',
    model: i < 7 ? `model-${i + 1}` : `model-tail-${i + 1}`,
    tokens: (10 - i) * 100,
    tokenCount: 1,
    amount: 0.01,
    costCount: 1,
    count: 1,
  }));
  const app = await page('', [], undefined, [], {
    [basePath]: () => ({
      format: 'summary',
      total: 2,
      trashTotal: 0,
      selectableTotal: 2,
      selectablePiTotal: 0,
      selectableLoomTotal: 2,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowAll, rowTail],
    }),
    [tailModelPath]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 0,
      selectableTotal: 1,
      selectablePiTotal: 0,
      selectableLoomTotal: 1,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowTail],
    }),
    '/api/home/overview': () => ({
      ready: true,
      stale: false,
      generatedAt: '2026-04-02T00:00:00.000Z',
      totals: [{ amount: 0.09, covered: 9, count: 9, modelUsage }],
    }),
  });
  clickIn(app.el('home-overview'), '所有');
  clickIn(app.el('home-overview'), '模型');

  // Collapsed by default: "其他 (2)" is clickable and aria-expanded="false".
  let otherToggle = descendants([app.el('home-overview')]).find(
    (node) => node.dataset.chartModel === '__other__',
  );
  assert(otherToggle);
  assert.equal(otherToggle.disabled, false);
  assert.equal(otherToggle.attributes['aria-expanded'], 'false');
  assert.doesNotMatch(app.el('home-overview').text(), /model-tail-9/);

  // Click "其他 (2)" -> expands tail models into .model-chart-other-list.
  otherToggle.listeners.click?.();
  otherToggle = descendants([app.el('home-overview')]).find(
    (node) => node.dataset.chartModel === '__other__',
  );
  assert.equal(otherToggle?.attributes['aria-expanded'], 'true');
  const tailBtn = descendants([app.el('home-overview')]).find(
    (node) => node.dataset.chartModel === 'model-tail-9',
  );
  assert(tailBtn?.listeners.click);

  // Clicking the expanded tail model filters both chart and session list.
  tailBtn.listeners.click();
  await tick();
  await tick();
  assert.equal(app.el('session-model-filter').hidden, false);
  assert.match(app.el('session-model-filter').text(), /模型：model-tail-9/);
  assert.equal(app.el('sessions').children.length, 1);
  assert.match(app.el('sessions').text(), /尾部模型会话/);

  // Resetting returns to full list and clicking "其他 (2)" again collapses it.
  clickIn(app.el('home-overview'), '显示全部模型');
  await tick();
  await tick();
  otherToggle = descendants([app.el('home-overview')]).find(
    (node) => node.dataset.chartModel === '__other__',
  );
  assert.equal(otherToggle?.attributes['aria-expanded'], 'true');
  otherToggle?.listeners.click?.();
  otherToggle = descendants([app.el('home-overview')]).find(
    (node) => node.dataset.chartModel === '__other__',
  );
  assert.equal(otherToggle?.attributes['aria-expanded'], 'false');
  assert.doesNotMatch(app.el('home-overview').text(), /model-tail-9/);
});

test('edit mode supports double-click inline editing across user, tool, system section, and skill blocks', async () => {
  const systemPrompt =
    'core rules\n\n<skills>\n<skill><name>alpha</name><description>first</description><location>/a</location></skill>\n<skill><name>beta</name><description>second</description><location>/b</location></skill>\n</skills>';
  const snapshotMessages = [
    { role: 'user', content: 'original user question' },
    {
      role: 'assistant',
      content: 'original assistant reply',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', name: 'read', content: 'original tool output' },
  ];
  const canonicalMessages: Record<string, unknown>[] = [
    { role: 'system', content: systemPrompt },
    ...snapshotMessages,
  ];
  const settings = defaultLoomSettings();
  const presets = builtinContextPresets();
  let draftPlan: ContextEditPlan = { ops: [], presetIds: [] };
  let draftRev = 0;

  const buildEditResp = () => ({
    state: {
      sessionId: 'session',
      enabled: false,
      draft: draftPlan,
      active: { ops: [], presetIds: [] },
      draftRevision: draftRev,
      activeRevision: 0,
      updatedAt: draftRev > 0 ? '2026-01-01T00:00:00Z' : null,
      appliedAt: null,
    },
    settings,
    presets,
    preview: previewContextEdit(canonicalMessages, draftPlan, {
      settings,
      presets,
      baselineSource: 'pi-current',
    }),
  });

  const current = {
    ...nativeCurrent,
    snapshot: {
      ...nativeCurrent.snapshot,
      systemPrompt,
      messages: snapshotMessages,
    },
  };

  const view = await page(
    '?session=session',
    [request],
    undefined,
    [],
    {
      '/api/sessions/session/context-edit': (_signal: unknown, method: string, body?: string) => {
        if (method === 'PUT' && body) {
          const parsed = JSON.parse(body) as { plan: ContextEditPlan };
          draftPlan = parsed.plan;
          draftRev++;
        }
        return buildEditResp();
      },
    },
    undefined,
    undefined,
    current,
  );

  // 1. Normal mode: content block has NO dblclick handler.
  const normalBlock = messageBlock(view.el('content'), 0);
  const normalBody = normalBlock.children.find((c) => c.className === 'block-body');
  assert.equal(normalBody?.listeners.dblclick, undefined);

  // 2. Enter Edit Mode (#pi-current).
  view.el('pi-current').listeners.click?.();
  await tick();
  await tick();

  const dblEvent = (target?: unknown) =>
    ({
      clientX: 0,
      button: 0,
      target,
      preventDefault() {},
      stopPropagation() {},
    }) as TestMouseEvent & { stopPropagation(): void };

  // 3. Double-click user message block -> enters inline editing and pauses polling.
  const userBlock = messageBlock(view.el('content'), 1, 'text');
  const userBody = userBlock.children.find((c) => c.className === 'block-body');
  assert(userBody?.listeners.dblclick);
  userBody.listeners.dblclick(dblEvent(userBody));
  assert.equal(userBlock.dataset.view, 'editing');
  const textarea = descendants([userBody]).find((el) => el.tagName === 'textarea');
  assert(textarea);
  assert.equal(textarea.value, 'original user question');
  assert.equal(textarea.focused, true);

  // Polling while inline editor is open MUST NOT wipe out the open textarea.
  view.setPiCurrent({ ...current, snapshotId: 'poll-during-edit' });
  await view.poll();
  await tick();
  assert.equal(userBlock.dataset.view, 'editing');

  // Press Esc -> cancels editing cleanly back to rendered view.
  textarea.listeners.keydown?.({
    clientX: 0,
    button: 0,
    key: 'Escape',
    preventDefault() {},
    stopPropagation() {},
  } as unknown as TestMouseEvent);
  assert.equal(userBlock.dataset.view, 'rendered');

  // Re-enter by double-clicking summary, edit text, and save via button.
  const userSummary = userBlock.children[0];
  assert(userSummary?.listeners.dblclick);
  userSummary.listeners.dblclick(dblEvent(userSummary));
  assert.equal(userBlock.dataset.view, 'editing');
  const ta2 = descendants([userBlock]).find((el) => el.tagName === 'textarea');
  const saveBtn = descendants([userBlock]).find((el) =>
    el.className.split(' ').includes('inline-edit-save'),
  );
  assert(ta2 && saveBtn?.listeners.click);
  ta2.value = 'edited user question';
  ta2.listeners.input?.();
  saveBtn.listeners.click(dblEvent(saveBtn));
  await tick();
  await tick();

  assert.equal(draftPlan.ops.length, 1);
  assert.equal(draftPlan.ops[0]?.op, 'replace_text');
  assert.equal(draftPlan.ops[0]?.text, 'edited user question');
  const updatedUserBlock = messageBlock(view.el('content'), 1, 'text');
  assert.equal(updatedUserBlock.dataset.view, 'rendered');
  assert.match(updatedUserBlock.text(), /edited user question/);
  assert.match(updatedUserBlock.text(), /已编辑/);

  // 4. Double-click tool result block -> edits tool_result anchor directly.
  const toolBlock = messageBlock(view.el('content'), 3, 'result');
  const toolSummary = toolBlock.children[0];
  assert(toolSummary?.listeners.dblclick);
  toolSummary.listeners.dblclick(dblEvent(toolSummary));
  assert.equal(toolBlock.dataset.view, 'editing');
  const toolTa = descendants([toolBlock]).find((el) => el.tagName === 'textarea');
  assert(toolTa);
  assert.equal(toolTa.value, 'original tool output');
  toolTa.value = 'trimmed tool output';
  toolTa.listeners.keydown?.({
    clientX: 0,
    button: 0,
    key: 'Enter',
    ctrlKey: true,
    preventDefault() {},
    stopPropagation() {},
  } as unknown as TestMouseEvent);
  await tick();
  await tick();
  assert.ok(
    draftPlan.ops.some(
      (op) =>
        op.op === 'replace_text' &&
        op.anchor.kind === 'tool_result' &&
        op.anchor.callId === 'call_1' &&
        op.text === 'trimmed tool output',
    ),
  );
  const updatedToolBlock = messageBlock(view.el('content'), 3, 'result');
  openBlock(updatedToolBlock);
  assert.match(updatedToolBlock.text(), /trimmed tool output/);

  // 5. Double-click individual <skill> inside <skills> -> splices ONLY that skill entry.
  openGroup(view.el('content'), 'block-instructions');
  const skillsBlock = messageBlock(view.el('content'), 0, 'skills');
  openBlock(skillsBlock);
  const firstSkill = descendants([skillsBlock]).find((el) =>
    el.className.split(' ').includes('tool-item'),
  );
  assert(firstSkill);
  const skillSummary = firstSkill.children[0];
  assert(skillSummary?.listeners.dblclick);
  skillSummary.listeners.dblclick(dblEvent(skillSummary));
  assert.equal(firstSkill.dataset.view, 'editing');
  assert.equal(skillsBlock.dataset.view, 'rendered', 'outer skills block stays rendered');
  const skillTa = descendants([firstSkill]).find((el) => el.tagName === 'textarea');
  const skillSave = descendants([firstSkill]).find((el) =>
    el.className.split(' ').includes('inline-edit-save'),
  );
  assert(skillTa && skillSave?.listeners.click);
  assert.equal(
    skillTa.value,
    '<skill><name>alpha</name><description>first</description><location>/a</location></skill>',
  );
  skillTa.value =
    '<skill><name>alpha</name><description>edited desc</description><location>/a</location></skill>';
  skillSave.listeners.click(dblEvent(skillSave));
  await tick();
  await tick();
  const sysOp = draftPlan.ops.find(
    (op): op is Extract<typeof op, { op: 'replace_text' }> =>
      op.op === 'replace_text' && op.anchor.kind === 'system',
  );
  assert(sysOp);
  assert.match(sysOp.text, /<description>edited desc<\/description>/);
  assert.match(sysOp.text, /<name>beta<\/name>/, 'sibling skill remains untouched');
  assert.match(sysOp.text, /^core rules/, 'leading system rules remain untouched');

  // 6. Editing user message back to exact original text removes the replace_text op cleanly.
  const userBlockAgain = messageBlock(view.el('content'), 1, 'text');
  userBlockAgain.children[0]?.listeners.dblclick?.(dblEvent(userBlockAgain.children[0]));
  const revertTa = descendants([userBlockAgain]).find((el) => el.tagName === 'textarea');
  const revertSave = descendants([userBlockAgain]).find((el) =>
    el.className.split(' ').includes('inline-edit-save'),
  );
  assert(revertTa && revertSave?.listeners.click);
  revertTa.value = 'original user question';
  revertSave.listeners.click(dblEvent(revertSave));
  await tick();
  await tick();
  assert.equal(
    draftPlan.ops.some((op) => op.op === 'replace_text' && op.anchor.kind === 'message'),
    false,
  );
});

test('deleting only a tool call does not mark the untouched assistant text as edited', async () => {
  const snapshotMessages = [
    { role: 'system', content: 'system rules' },
    { role: 'user', content: 'user question' },
    {
      role: 'assistant',
      content: 'assistant text kept',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }],
    },
  ];
  const canonicalMessages: Record<string, unknown>[] = snapshotMessages;
  const settings = defaultLoomSettings();
  const presets = builtinContextPresets();
  let draftPlan: ContextEditPlan = { ops: [], presetIds: [] };
  let draftRev = 0;
  const buildEditResp = () => ({
    state: {
      sessionId: 'session',
      enabled: false,
      draft: draftPlan,
      active: { ops: [], presetIds: [] },
      draftRevision: draftRev,
      activeRevision: 0,
      updatedAt: draftRev > 0 ? '2026-01-01T00:00:00Z' : null,
      appliedAt: null,
    },
    settings,
    presets,
    preview: previewContextEdit(canonicalMessages, draftPlan, {
      settings,
      presets,
      baselineSource: 'pi-current',
    }),
  });
  const current = {
    ...nativeCurrent,
    snapshot: {
      ...nativeCurrent.snapshot,
      contextFormat: 'request',
      systemPrompt: 'system rules',
      messages: snapshotMessages,
    },
  };
  const view = await page(
    '?session=session',
    [request],
    undefined,
    [],
    {
      '/api/sessions/session/context-edit': (_signal: unknown, method: string, body?: string) => {
        if (method === 'PUT' && body) {
          const parsed = JSON.parse(body) as { plan: ContextEditPlan };
          draftPlan = parsed.plan;
          draftRev++;
        }
        return buildEditResp();
      },
    },
    undefined,
    undefined,
    current,
  );
  view.el('pi-current').listeners.click?.();
  await tick();
  await tick();

  const callBlock = messageBlock(view.el('content'), 2, 'call');
  const cb = descendants([callBlock]).find((el) =>
    el.className.split(' ').includes('edit-select-checkbox'),
  );
  assert(cb?.listeners.change);
  cb.checked = true;
  cb.listeners.change({
    clientX: 0,
    button: 0,
    preventDefault() {},
    stopPropagation() {},
  } as TestMouseEvent & { stopPropagation(): void });
  const delBtn = descendants([view.el('content')]).find((el) =>
    el.className.split(' ').includes('editor-delete-selected'),
  );
  assert(delBtn?.listeners.click);
  delBtn.listeners.click();
  await tick();
  await tick();

  const updatedCall = messageBlock(view.el('content'), 2, 'call');
  assert.ok(updatedCall.className.split(' ').includes('block-edit-deleted'));
  assert.match(updatedCall.text(), /已删除/);
  const updatedText = messageBlock(view.el('content'), 2, 'text');
  assert.match(updatedText.text(), /assistant text kept/);
  assert.ok(!updatedText.className.split(' ').includes('block-edit-modified'));
  assert.doesNotMatch(updatedText.text(), /已编辑/);
});

test('edit mode shows live cache loss and break-even turns on selection, typing, and saved edits', async () => {
  const mk = (len: number, ch: string) => ch.repeat(len);
  const systemPrompt = mk(4000, 's');
  const snapshotMessages = [
    { role: 'user', content: mk(4000, 'a') },
    { role: 'assistant', content: mk(8000, 'b') },
    { role: 'user', content: mk(4000, 'c') },
    { role: 'assistant', content: mk(8000, 'd') },
  ];
  const canonicalMessages: Record<string, unknown>[] = [
    { role: 'system', content: systemPrompt },
    ...snapshotMessages,
  ];
  const settings = defaultLoomSettings();
  const presets = builtinContextPresets();
  let draftPlan: ContextEditPlan = { ops: [], presetIds: [] };
  let draftRev = 0;

  const buildEditResp = () => ({
    state: {
      sessionId: 'session',
      enabled: false,
      draft: draftPlan,
      active: { ops: [], presetIds: [] },
      draftRevision: draftRev,
      activeRevision: 0,
      updatedAt: draftRev > 0 ? '2026-12-15T10:00:00Z' : null,
      appliedAt: null,
    },
    settings,
    presets,
    preview: previewContextEdit(canonicalMessages, draftPlan, {
      settings,
      presets,
      baselineSource: 'pi-current',
      modelCandidates: ['anthropic/claude-fable-5'],
      timestamp: '2026-12-15T10:00:00Z',
    }),
  });

  const current = {
    ...nativeCurrent,
    snapshot: {
      ...nativeCurrent.snapshot,
      systemPrompt,
      messages: snapshotMessages,
    },
  };

  const view = await page(
    '?session=session',
    [request],
    undefined,
    [],
    {
      '/api/sessions/session/context-edit': (_signal: unknown, method: string, body?: string) => {
        if (method === 'PUT' && body) {
          const parsed = JSON.parse(body) as { plan: ContextEditPlan };
          draftPlan = parsed.plan;
          draftRev++;
        }
        return buildEditResp();
      },
    },
    undefined,
    undefined,
    current,
  );

  view.el('pi-current').listeners.click?.();
  await tick();
  await tick();

  // No edits yet -> cache impact row is hidden.
  assert.equal(
    descendants([view.el('content')]).find((el) => el.className === 'editor-cache-row'),
    undefined,
  );

  // 1. Checking message #2 (assistant, 2000 tok, with 3000 tok after) shows live break-even BEFORE deleting.
  openBlock(view.el('content').querySelectorAll('.block-round')[0]);
  const msg2Block = messageBlock(view.el('content'), 2, 'text');
  const cb = descendants([msg2Block]).find((el) =>
    el.className.split(' ').includes('edit-select-checkbox'),
  );
  assert(cb?.listeners.change);
  cb.checked = true;
  cb.listeners.change({
    clientX: 0,
    button: 0,
    preventDefault() {},
    stopPropagation() {},
  } as TestMouseEvent & { stopPropagation(): void });
  const selectSummary = descendants([view.el('content')]).find(
    (el) => el.className === 'editor-select-summary',
  );
  assert.match(selectSummary?.text() ?? '', /删后预计：缓存失效 ≈3,000 tok/);
  assert.match(selectSummary?.text() ?? '', /约 18 轮赚回/);

  // 2. Click delete -> server preview renders .editor-cache-row with exact USD & 18-turn payback.
  const delBtn = descendants([view.el('content')]).find((el) =>
    el.className.split(' ').includes('editor-delete-selected'),
  );
  assert(delBtn?.listeners.click);
  delBtn.listeners.click();
  await tick();
  await tick();

  const cacheRow = descendants([view.el('content')]).find(
    (el) => el.className === 'editor-cache-row',
  );
  assert(cacheRow);
  assert.match(cacheRow.text(), /约 18 轮赚回/);
  assert.match(cacheRow.text(), /缓存失效 ≈3,000 tok/);
  assert.match(cacheRow.text(), /\$0\.0325/); // 3000*(12.5-1)/1e6 - 2000*1/1e6 = 0.0345 - 0.002 = 0.0325
  assert.match(cacheRow.text(), /claude-fable-5 · 写入\/命中 12\.5×/);

  // 3. Typing inside an inline editor shows live cache impact in .inline-edit-meta before saving.
  const msg4Block = messageBlock(view.el('content'), 4, 'text');
  msg4Block.children[0]?.listeners.dblclick?.({
    clientX: 0,
    button: 0,
    target: msg4Block.children[0],
    preventDefault() {},
    stopPropagation() {},
  } as TestMouseEvent & { stopPropagation(): void });
  const ta = descendants([msg4Block]).find((el) => el.tagName === 'textarea');
  const meta = descendants([msg4Block]).find((el) =>
    el.className.split(' ').includes('inline-edit-meta'),
  );
  assert(ta && meta);
  ta.value = 'short';
  ta.listeners.input?.();
  assert.match(meta.text(), /约 \d+ 轮赚回/);
});

test('switching from edit mode to context without requests clears the token map', async () => {
  const view = await page(
    '?session=session',
    [],
    undefined,
    [],
    undefined,
    undefined,
    undefined,
    nativeCurrent,
  );
  view.el('pi-current').listeners.click?.();
  await tick();
  await tick();
  assert.equal(view.el('token-map').children.length, 1, 'edit mode renders a token map');
  view.el('conversation').listeners.click?.();
  await tick();
  assert.equal(view.el('token-map').children.length, 0);
  assert.match(view.el('content').text(), /此会话暂无请求记录/);

  const hidden = await page(
    '?session=session',
    [],
    undefined,
    [{ ...piSource, hidden: true }],
    undefined,
    undefined,
    undefined,
    nativeCurrent,
  );
  hidden.el('pi-current').listeners.click?.();
  await tick();
  await tick();
  assert.equal(hidden.el('token-map').children.length, 1);
  hidden.el('conversation').listeners.click?.();
  await tick();
  assert.equal(hidden.el('token-map').children.length, 0);
  assert.match(hidden.el('content').text(), /此会话暂无请求记录/);
});

test('write requests use a deadline and keep the caller signal', async () => {
  const deadlines: AbortController[] = [];
  const clearPath = '/api/status/warnings/clear';
  const hang = (signal?: AbortSignal) =>
    new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  const app = await page(
    '?session=session',
    [request],
    undefined,
    [],
    { '/api/status': { warnings: ['服务器警告'] }, [clearPath]: hang },
    undefined,
    undefined,
    undefined,
    deadlines,
  );
  await app.poll();
  const clearButton = app
    .el('warning')
    .children.find((child) => child.className === 'warning-clear');
  assert(clearButton?.listeners.click);
  const before = deadlines.length;
  clearButton.listeners.click();
  await tick();
  assert.equal(deadlines.length, before + 1, 'write request gets its own deadline');
  assert(app.signals.get(clearPath), 'write request receives a combined signal');
  const deadline = deadlines.at(-1);
  assert(deadline);
  deadline.abort(new DOMException('fixture deadline', 'TimeoutError'));
  await tick();
  assert.match(app.el('warning').text(), /清空警告失败：读取超时/);
  const retry = app.el('warning').children.find((child) => child.className === 'warning-clear');
  assert.equal(retry?.disabled, false);

  const caller = new AbortController();
  const pending = app.api(clearPath, { method: 'POST', signal: caller.signal });
  caller.abort(new DOMException('caller cancelled', 'AbortError'));
  await assert.rejects(pending, (error: unknown) => (error as Error).name === 'AbortError');
});

test('clearing warnings keeps local operation errors until the server confirms', async () => {
  const clearPath = '/api/status/warnings/clear';
  const deletePath = '/api/requests/request-1';
  const deleteFailure = Promise.withResolvers<Response>();
  let clearStatus = 503;
  const app = await page('?session=session', [request], undefined, [], {
    '/api/status': { warnings: ['服务器警告'] },
    [clearPath]: () => Response.json({}, { status: clearStatus }),
    [deletePath]: (_signal: AbortSignal | undefined, method: string) =>
      method === 'DELETE' ? deleteFailure.promise : request,
  });
  await app.poll();
  assert.match(app.el('warning').text(), /服务器警告/);
  const deleteButton = app.el('delete');
  assert(deleteButton.listeners.click);
  deleteButton.listeners.click();
  app.el('confirm-modal-ok').listeners.click?.();
  await tick();
  deleteFailure.resolve(Response.json({}, { status: 503 }));
  await tick();
  assert.match(app.el('warning').text(), /删除请求失败（503）/);

  const clickClear = () => {
    const button = app.el('warning').children.find((child) => child.className === 'warning-clear');
    assert(button?.listeners.click);
    button.listeners.click();
  };
  clickClear();
  await tick();
  const failedText = app.el('warning').text();
  assert.match(failedText, /清空警告失败（503）/);
  assert.match(failedText, /删除请求失败（503）/, 'failed clear keeps local operation errors');

  clearStatus = 200;
  clickClear();
  await tick();
  assert.equal(app.el('warning').hidden, true);
  assert.equal(app.el('warning').text(), '');
});

test('token map leaves can locate context from the keyboard', async () => {
  const captured = {
    ...request,
    request: {
      messages: [
        { role: 'user', content: 'First' },
        { role: 'user', content: 'Second' },
      ],
    },
    tokens: {
      units: { 'messages[0].content': 10, 'messages[1].content': 20 },
      estimated: 30,
      scale: 1,
    },
  };
  const view = await page('?session=session', [captured], undefined, [], {
    '/api/requests/request-1': captured,
  });
  openTokenMapCategory(view, 'user');
  const leaf = tokenMapElements(view, 'token-map-tile')[0];
  assert(leaf?.listeners.keydown, 'leaf has a keyboard locate action');
  const description = leaf.attributes['aria-description'] ?? leaf.title;
  assert.match(description, /Ctrl\+Enter/);
  Object.assign(view.scroll, { x: 0, y: 200 });
  let prevented = false;
  leaf.listeners.keydown?.({
    key: 'Enter',
    ctrlKey: true,
    clientX: 0,
    button: 0,
    preventDefault: () => {
      prevented = true;
    },
  } as unknown as TestMouseEvent);
  assert.equal(prevented, true);
  await tick();
  const target = descendants([view.el('content')]).find(
    (item) => item.dataset.tokenPath === 'messages[0].content',
  );
  assert(target?.scrolled);
  assert.match(target.className, /chart-jump-highlight/);
  Object.assign(view.scroll, { x: 0, y: 1400 });
  leaf.listeners.keydown?.({
    key: 'Enter',
    ctrlKey: false,
    clientX: 0,
    button: 0,
    preventDefault() {},
  } as unknown as TestMouseEvent);
  await tick();
  assert.equal(view.scroll.y, 1400);
});

test('chart dots are focusable and locate context from the keyboard', async () => {
  const view = await page('?session=session', []);
  const message = {
    role: 'assistant',
    content: 'answer',
    usage: { input: 10, cacheRead: 90, cacheWrite: 0 },
  };
  view.setProjection({
    ...detail,
    projection: {
      messages: [
        { role: 'user', content: 'question' },
        { role: 'assistant', content: 'earlier reply' },
        message,
        { role: 'user', content: 'later question' },
      ],
      diagnostics: [],
      projectedEntries: [
        { sourceEntry: { id: 'question' }, messages: [{ role: 'user', content: 'question' }] },
        {
          sourceEntry: { id: 'earlier' },
          messages: [{ role: 'assistant', content: 'earlier reply' }],
        },
        { sourceEntry: { id: 'answer' }, messages: [message] },
        { sourceEntry: { id: 'later' }, messages: [{ role: 'user', content: 'later question' }] },
      ],
      path: [{ id: 'answer', type: 'message', data: { message } }],
    },
  });
  await view.poll();
  const chart = view.el('cache-chart').children.find((child) => child.tagName === 'svg');
  const dot = chart?.children.find((child) => child.dataset.id === 'answer');
  assert.equal(dot?.attributes.tabindex, '0', 'history dot is focusable');
  assert.equal(dot?.attributes.role, 'button');
  assert.match(dot?.attributes['aria-label'] ?? '', /命中率 90\.0%.*按 Enter 定位上下文/);
  assert(dot?.listeners.keydown, 'history dot has a keyboard action');
  let prevented = false;
  dot.listeners.keydown({
    key: 'Enter',
    clientX: 0,
    button: 0,
    preventDefault: () => {
      prevented = true;
    },
  } as unknown as TestMouseEvent);
  assert.equal(prevented, true);
  await tick();
  const rounds = view.el('content').querySelectorAll('.block-round');
  const messages = rounds[0]?.querySelectorAll('.message') ?? [];
  assert(messages[2]?.scrolled);
  assert.match(messages[2].className, /chart-jump-highlight/);

  const proxy = await page('?session=session');
  const proxyChart = proxy.el('context-chart').children.find((child) => child.tagName === 'svg');
  const proxyDot = proxyChart?.children.find((child) => child.dataset.id === 'request-1');
  assert(proxyDot?.listeners.keydown, 'proxy dot keeps a keyboard locate action');
  proxyDot.listeners.keydown({
    key: 'Enter',
    ctrlKey: true,
    clientX: 0,
    button: 0,
    preventDefault() {},
  } as unknown as TestMouseEvent);
  await tick();
  const proxyRound = proxy.el('content').querySelectorAll('.block-round').at(-1);
  const proxyMessages = proxyRound?.querySelectorAll('.message') ?? [];
  assert(proxyMessages[0]?.scrolled);
  assert.match(proxyMessages[0].className, /chart-jump-highlight/);
});

test('clicking a model legend item keeps focus on that item', async () => {
  const view = await page('', []);
  view.setCostTotals([
    {
      amount: 2,
      covered: 2,
      count: 2,
      modelUsage: [
        {
          day: '2026-01-01',
          model: 'model-a',
          tokens: 10,
          tokenCount: 1,
          amount: 1,
          costCount: 1,
          count: 1,
        },
        {
          day: '2026-01-01',
          model: 'model-b',
          tokens: 20,
          tokenCount: 1,
          amount: 1,
          costCount: 1,
          count: 1,
        },
      ],
    },
  ]);
  await view.poll();
  clickIn(view.el('home-overview'), '所有');
  clickIn(view.el('home-overview'), '模型');
  const legends = view
    .el('home-overview')
    .querySelectorAll('button')
    .filter((button) => button.className === 'model-chart-legend-item');
  assert.equal(legends.length, 2);
  const second = legends[1];
  assert(second?.dataset.chartModel);
  second.listeners.click?.();
  const after = view
    .el('home-overview')
    .querySelectorAll('button')
    .filter((button) => button.className === 'model-chart-legend-item');
  assert.deepEqual(
    after.filter((button) => button.focused).map((button) => button.dataset.chartModel),
    [second.dataset.chartModel],
    'focus stays on the clicked model',
  );
  // 再次点击同一项取消筛选，两项图例都重新出现时焦点仍应留在被点击的模型上。
  second.listeners.click?.();
  const restored = view
    .el('home-overview')
    .querySelectorAll('button')
    .filter((button) => button.className === 'model-chart-legend-item');
  assert.equal(restored.length, 2);
  assert.deepEqual(
    restored.filter((button) => button.focused).map((button) => button.dataset.chartModel),
    [second.dataset.chartModel],
    'focus stays on the toggled model when other legends return',
  );
});

test('confirm modal traps Tab and rejects concurrent dialogs', async () => {
  const app = await page('', [], undefined, [], {});
  const opened = app.confirmDialog({
    title: '选择来源',
    message: '确认选择？',
    options: [
      { id: 'a', label: '来源 A', checked: true },
      { id: 'b', label: '来源 B', checked: false },
    ],
  });
  assert.equal(app.el('confirm-modal').hidden, false);
  const inputs = descendants([app.el('confirm-modal-options')]).filter(
    (node) => node.tagName === 'input',
  );
  assert.equal(inputs.length, 2);
  const cancel = app.el('confirm-modal-cancel');
  const ok = app.el('confirm-modal-ok');
  assert.equal(app.activeElement(), ok);
  const pressTab = (shiftKey = false) => {
    let prevented = false;
    app.dispatchDocument('keydown', {
      key: 'Tab',
      shiftKey,
      preventDefault: () => {
        prevented = true;
      },
    } as unknown as TestMouseEvent);
    assert.equal(prevented, true, 'modal handles Tab itself');
  };
  pressTab();
  assert.equal(app.activeElement(), inputs[0]);
  pressTab();
  assert.equal(app.activeElement(), inputs[1]);
  pressTab();
  assert.equal(app.activeElement(), cancel);
  pressTab();
  assert.equal(app.activeElement(), ok);
  pressTab(true);
  assert.equal(app.activeElement(), cancel);
  pressTab(true);
  assert.equal(app.activeElement(), inputs[1]);

  const concurrent = app.confirmDialog({ title: '另一个弹窗', message: '不应显示' });
  assert.equal(await concurrent, false);
  assert.equal(app.el('confirm-modal-title').textContent, '选择来源');
  assert.equal(app.el('confirm-modal').hidden, false);

  ok.listeners.click?.();
  assert.equal(await opened, true);
  assert.equal(app.el('confirm-modal').hidden, true);
  assert.equal(app.documentListening('keydown'), false);
});

test('small amount axis ticks keep meaningful precision', async () => {
  const view = await page('', []);
  view.setCostTotals([
    {
      amount: 0.004,
      covered: 1,
      count: 1,
      modelUsage: [
        {
          day: '2026-01-01',
          model: 'tiny',
          tokens: 10,
          tokenCount: 1,
          amount: 0.004,
          costCount: 1,
          count: 1,
        },
      ],
    },
  ]);
  await view.poll();
  clickIn(view.el('home-overview'), '所有');
  clickIn(view.el('home-overview'), '费用');
  const labels = descendants([view.el('home-overview')])
    .filter((item) => item.tagName === 'text' && item.attributes.class === 'chart-axis-label')
    .map((item) => item.text());
  assert.deepEqual(labels.slice(0, 5), ['$0', '$0.001', '$0.002', '$0.003', '$0.004']);
});

test('home delete modal offers archive-pi-files checkbox, reports active Pi blocks, and marks archived Trash rows', async () => {
  const activePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const trashPath =
    '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary&view=trash';
  const app = await page('', [], undefined, [], {
    [activePath]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 1,
      selectableTotal: 1,
      selectablePiTotal: 1,
      selectableLoomTotal: 0,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [
        {
          key: 'session:pi-live',
          sessionId: 'pi-live',
          sourceId: 'src-pi-live',
          source: {
            id: 'src-pi-live',
            sessionId: 'pi-live',
            name: 'Live Pi Session',
            status: 'available',
            replies: 2,
          },
          conflict: false,
          requests: 1,
          interrupted: 0,
          tokens: 200,
          tokenCount: 1,
          cost: { amount: 0, covered: 1, count: 1 },
          model: 'gpt-5',
          updated: '2026-04-01T00:00:00.000Z',
          sessionName: 'Live Pi Session',
          firstUser: 'Live Pi Session',
        },
      ],
    }),
    [trashPath]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 1,
      selectableTotal: 1,
      selectablePiTotal: 1,
      selectableLoomTotal: 0,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [
        {
          key: 'session:pi-archived',
          sessionId: 'pi-archived',
          sourceId: 'src-pi-archived',
          source: null,
          conflict: false,
          requests: 0,
          interrupted: 0,
          tokens: 300,
          tokenCount: 0,
          cost: { amount: 0, covered: 0, count: 0 },
          model: 'gpt-5',
          updated: '2026-04-01T00:00:00.000Z',
          sessionName: 'Archived Pi Session',
          firstUser: 'Archived Pi Session',
          loomDeleted: true,
          trashKind: 'pi',
          expiresAt: '2026-04-10T00:00:00.000Z',
          piFileArchived: {
            archiveName: '11111111-2222-3333-4444-555555555555.jsonl.gz',
            sha256: 'a'.repeat(64),
            originalBytes: 1200,
            compressedBytes: 300,
          },
        },
      ],
    }),
    '/api/home/sessions/delete': () => ({
      ok: true,
      deleted: [],
      purged: [],
      blocked: ['pi-live'],
      activeBlocked: ['pi-live'],
      archivedPiCount: 0,
      piFileErrors: [],
    }),
  });

  const selectAll = app.el('select-all-sessions');
  selectAll.checked = true;
  selectAll.listeners.change?.();
  app.el('delete-sessions').listeners.click?.();

  assert.equal(app.el('confirm-modal').hidden, false);
  assert.equal(app.el('confirm-modal-extra').hidden, false);
  const archiveBox = descendants([app.el('confirm-modal-extra')]).find(
    (item) => item.tagName === 'input' && item.dataset.optionId === 'archive-pi-files',
  );
  assert.ok(archiveBox, 'archive-pi-files checkbox should be present');
  assert.equal(archiveBox.checked, false);

  archiveBox.checked = true;
  archiveBox.listeners.change?.();
  assert.match(app.el('confirm-modal-details').text(), /正在 Pi 进程中运行的会话会被自动拦截/);

  app.el('confirm-modal-ok').listeners.click?.();
  await tick();
  await tick();
  await tick();
  const deleteCall = app.calls.find((call) => call.path === '/api/home/sessions/delete');
  assert.ok(deleteCall);
  assert.equal(JSON.parse(deleteCall.body ?? '{}').archivePiFiles, true);
  assert.match(app.el('warning').text(), /正在 Pi 进程中运行，无法删除/);

  // Switch to Trash view and verify archived Pi badge
  app.el('home-view-trash').listeners.click?.();
  await tick();
  await tick();
  assert.match(app.el('sessions').text(), /Pi 文件已托管，双击原位恢复/);
});

test('home delete modal offers archive-dsh-files checkbox, reports active DSH blocks, and marks archived DSH Trash rows', async () => {
  const activePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const trashPath =
    '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary&view=trash';
  const app = await page('', [], undefined, [], {
    [activePath]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 1,
      selectableTotal: 1,
      selectablePiTotal: 0,
      selectableDshTotal: 1,
      selectableLoomTotal: 1,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [
        {
          key: 'session:dsh-live',
          sessionId: 'dsh-live',
          sourceId: null,
          client: 'dsh',
          dshSource: {
            id: 'dsh_src_1',
            path: '/tmp/.dsh/sessions/--proj--/dsh-live/session.v4.jsonl.zstd',
            dir: '/tmp/.dsh/sessions/--proj--/dsh-live',
            root: '/tmp/.dsh/sessions',
            backend: 'jsonl',
            status: 'available',
            replies: 2,
          },
          conflict: false,
          requests: 2,
          interrupted: 0,
          tokens: 400,
          tokenCount: 2,
          cost: { amount: 0.002, covered: 2, count: 2 },
          model: 'deepseek-v4-pro',
          updated: '2026-12-22T00:00:00.000Z',
          sessionName: 'Live DSH Session',
          firstUser: 'Live DSH Session',
        },
      ],
    }),
    [trashPath]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 1,
      selectableTotal: 1,
      selectablePiTotal: 0,
      selectableDshTotal: 1,
      selectableLoomTotal: 1,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [
        {
          key: 'session:dsh-archived',
          sessionId: 'dsh-archived',
          sourceId: null,
          client: 'dsh',
          conflict: false,
          requests: 0,
          interrupted: 0,
          tokens: 300,
          tokenCount: 0,
          cost: { amount: 0, covered: 0, count: 0 },
          model: 'deepseek-v4-pro',
          updated: '2026-12-22T00:00:00.000Z',
          sessionName: 'Archived DSH Session',
          firstUser: 'Archived DSH Session',
          loomDeleted: true,
          trashKind: 'dsh',
          expiresAt: '2026-12-29T00:00:00.000Z',
          dshFileArchived: {
            archiveName: '11111111-2222-3333-4444-555555555555.dsh-trash.json.gz',
            sha256: 'b'.repeat(64),
            fileCount: 2,
            originalBytes: 2400,
            compressedBytes: 600,
          },
        },
      ],
    }),
    '/api/home/sessions/delete': () => ({
      ok: true,
      deleted: [],
      purged: [],
      blocked: ['dsh-live'],
      activeBlocked: ['dsh-live'],
      archivedPiCount: 0,
      archivedDshCount: 0,
      piFileErrors: [],
      dshFileErrors: [],
    }),
  });

  const selectAll = app.el('select-all-sessions');
  selectAll.checked = true;
  selectAll.listeners.change?.();
  app.el('delete-sessions').listeners.click?.();

  assert.equal(app.el('confirm-modal').hidden, false);
  assert.equal(app.el('confirm-modal-extra').hidden, false);
  const archiveBox = descendants([app.el('confirm-modal-extra')]).find(
    (item) => item.tagName === 'input' && item.dataset.optionId === 'archive-dsh-files',
  );
  assert.ok(archiveBox, 'archive-dsh-files checkbox should be present');
  assert.equal(archiveBox.checked, false);

  archiveBox.checked = true;
  archiveBox.listeners.change?.();
  assert.match(app.el('confirm-modal-details').text(), /正在 DSH 进程中运行的会话会被自动拦截/);

  app.el('confirm-modal-ok').listeners.click?.();
  await tick();
  await tick();
  await tick();
  const deleteCall = app.calls.find((call) => call.path === '/api/home/sessions/delete');
  assert.ok(deleteCall);
  assert.equal(JSON.parse(deleteCall.body ?? '{}').archiveDshFiles, true);
  assert.match(app.el('warning').text(), /正在 DSH 进程中运行，无法删除/);

  // Switch to Trash view and verify archived DSH badge and DSH Agent pill
  app.el('home-view-trash').listeners.click?.();
  await tick();
  await tick();
  assert.match(app.el('sessions').text(), /DSH 会话已托管，双击原位恢复/);
  assert.match(app.el('sessions').text(), /DSH/);
});

test('quick filter duplicates aggregates repeated titles, expands children, and supports keep-latest selection', async () => {
  const activePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const dupPath = `${activePath}&filter=duplicates`;
  const rowNew = {
    key: 'session:dup-new',
    sessionId: 'dup-new',
    sourceId: 'src-new',
    source: {
      id: 'src-new',
      sessionId: 'dup-new',
      name: 'Fix auth',
      status: 'available',
      replies: 3,
    },
    conflict: false,
    requests: 2,
    interrupted: 0,
    tokens: 500,
    tokenCount: 2,
    cost: { amount: 0.01, covered: 2, count: 2 },
    model: 'gpt-5',
    updated: '2026-04-03T10:00:00.000Z',
    sessionName: 'Fix auth',
    firstUser: 'Fix auth',
  };
  const rowMid = {
    ...rowNew,
    key: 'session:dup-mid',
    sessionId: 'dup-mid',
    sourceId: 'src-mid',
    source: {
      id: 'src-mid',
      sessionId: 'dup-mid',
      name: 'Fix auth',
      status: 'available',
      replies: 1,
    },
    updated: '2026-04-02T10:00:00.000Z',
  };
  const rowOld = {
    ...rowNew,
    key: 'session:dup-old',
    sessionId: 'dup-old',
    sourceId: 'src-old',
    source: {
      id: 'src-old',
      sessionId: 'dup-old',
      name: 'Fix auth',
      status: 'available',
      replies: 1,
    },
    updated: '2026-04-01T10:00:00.000Z',
  };
  const app = await page('', [], undefined, [], {
    [activePath]: () => ({
      format: 'summary',
      total: 3,
      trashTotal: 0,
      selectableTotal: 3,
      selectablePiTotal: 3,
      selectableLoomTotal: 0,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowNew, rowMid, rowOld],
    }),
    [dupPath]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 0,
      selectableTotal: 3,
      selectablePiTotal: 3,
      selectableLoomTotal: 0,
      duplicateGroupTotal: 1,
      duplicateSessionTotal: 3,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      groups: [
        {
          groupKey: 'fix auth',
          title: 'Fix auth',
          count: 3,
          totalRequests: 6,
          totalTokens: 1500,
          totalCost: 0.03,
          costCovered: 6,
          latestUpdated: '2026-04-03T10:00:00.000Z',
          rows: [rowNew, rowMid, rowOld],
        },
      ],
      rows: [rowNew, rowMid, rowOld],
    }),
  });

  const dupBtn = app.el('quick-filter-duplicates');
  dupBtn.listeners.click?.();
  await tick();
  await tick();

  assert.equal(dupBtn.attributes['aria-pressed'], 'true');
  assert.match(app.el('session-count').textContent, /1 组重复标题（共 3 个会话）/);
  // Initially collapsed: 1 group row in tbody
  assert.equal(app.el('sessions').children.length, 1);
  assert.match(app.el('sessions').text(), /3 个重复/);

  // Click "保留最新，选其余 2 个" -> expands to 1 group row + 3 child rows and selects the 2 older rows
  clickIn(app.el('sessions'), '保留最新，选其余 2 个');
  assert.equal(app.el('sessions').children.length, 4);
  assert.match(app.el('delete-sessions').textContent, /删除所选 \(2\)/);
  assert.match(app.el('sessions').text(), /最新/);

  // Switch to Trash -> quick-filters bar hidden and duplicate filter cleared
  app.el('home-view-trash').listeners.click?.();
  await tick();
  assert.equal(app.el('session-quick-filters').hidden, true);
  assert.equal(dupBtn.attributes['aria-pressed'], 'false');
});

test('global select-older-duplicates button selects older duplicates across multi-page groups and posts filter=duplicates_older', async () => {
  const activePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const dupPath = `${activePath}&filter=duplicates`;
  const rowNew = {
    key: 'session:g1-new',
    sessionId: 'g1-new',
    sourceId: 'src-g1-new',
    source: { id: 'src-g1-new', sessionId: 'g1-new', status: 'available', replies: 2 },
    conflict: false,
    requests: 2,
    interrupted: 0,
    tokens: 400,
    tokenCount: 2,
    cost: { amount: 0.01, covered: 2, count: 2 },
    model: 'gpt-5',
    updated: '2026-04-04T10:00:00.000Z',
    sessionName: 'Fix build',
    firstUser: 'Fix build',
  };
  const rowOld = {
    ...rowNew,
    key: 'session:g1-old',
    sessionId: 'g1-old',
    sourceId: 'src-g1-old',
    source: { id: 'src-g1-old', sessionId: 'g1-old', status: 'available', replies: 1 },
    updated: '2026-04-01T10:00:00.000Z',
  };
  const app = await page('', [], undefined, [], {
    [activePath]: () => ({
      format: 'summary',
      total: 5,
      trashTotal: 0,
      selectableTotal: 5,
      selectablePiTotal: 5,
      selectableLoomTotal: 0,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowNew, rowOld],
    }),
    [dupPath]: () => ({
      format: 'summary',
      total: 2,
      trashTotal: 0,
      selectableTotal: 5,
      selectablePiTotal: 5,
      selectableLoomTotal: 0,
      duplicateGroupTotal: 2,
      duplicateSessionTotal: 5,
      olderDuplicateTotal: 3,
      olderDuplicatePiTotal: 3,
      olderDuplicateLoomTotal: 0,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      // Only 1 group shown on page 0 to simulate multi-page duplicates
      groups: [
        {
          groupKey: 'fix build',
          title: 'Fix build',
          count: 2,
          totalRequests: 4,
          totalTokens: 800,
          totalCost: 0.02,
          costCovered: 4,
          latestUpdated: '2026-04-04T10:00:00.000Z',
          rows: [rowNew, rowOld],
        },
      ],
      rows: [rowNew, rowOld],
    }),
    '/api/home/sessions/delete': () => ({
      ok: true,
      deleted: [],
      purged: [{ sessionId: 'g1-old', sourceId: 'src-g1-old', path: '/tmp/g1-old.jsonl' }],
      blocked: [],
      activeBlocked: [],
      archivedPiCount: 0,
      piFileErrors: [],
    }),
  });

  app.el('quick-filter-duplicates').listeners.click?.();
  await tick();
  await tick();

  const globalKeepBtn = app.el('select-older-duplicates');
  assert.equal(globalKeepBtn.hidden, false);
  assert.match(globalKeepBtn.textContent, /全选旧重复，每组保留最新 \(3\)/);

  globalKeepBtn.listeners.click?.();
  assert.equal(globalKeepBtn.attributes['aria-pressed'], 'true');
  assert.match(app.el('delete-sessions').textContent, /删除全部旧重复 \(3\)/);

  app.el('delete-sessions').listeners.click?.();
  await tick();
  // Step 1 -> Next, Step 2 -> Confirm
  app.el('confirm-modal-ok').listeners.click?.();
  await tick();
  app.el('confirm-modal-ok').listeners.click?.();
  await tick();
  await tick();
  await tick();

  const deleteCall = app.calls.find((call) => call.path === '/api/home/sessions/delete');
  assert.ok(deleteCall);
  const sent = JSON.parse(deleteCall.body ?? '{}');
  assert.equal(sent.allMatching, true);
  assert.equal(sent.filter, 'duplicates_older');
});

test('quick filter dead_workspace renders missing/temp badges and supports cross-page allMatching delete', async () => {
  const activePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const deadPath = `${activePath}&filter=dead_workspace`;
  const rowMissing = {
    key: 'session:dead-1',
    sessionId: 'dead-1',
    sourceId: 'src-dead-1',
    cwd: '/deleted/project',
    workspaceStatus: 'missing' as const,
    source: { id: 'src-dead-1', sessionId: 'dead-1', status: 'available', replies: 1 },
    conflict: false,
    requests: 1,
    interrupted: 0,
    tokens: 200,
    tokenCount: 1,
    cost: { amount: 0.005, covered: 1, count: 1 },
    model: 'gpt-5',
    updated: '2026-04-02T10:00:00.000Z',
    sessionName: null,
    firstUser: 'Old deleted repo task',
  };
  const app = await page('', [], undefined, [], {
    [activePath]: () => ({
      format: 'summary',
      total: 3,
      trashTotal: 0,
      selectableTotal: 3,
      selectablePiTotal: 3,
      selectableLoomTotal: 0,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowMissing],
    }),
    [deadPath]: () => ({
      format: 'summary',
      total: 2,
      trashTotal: 0,
      selectableTotal: 2,
      selectablePiTotal: 2,
      selectableLoomTotal: 0,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowMissing],
    }),
    '/api/home/sessions/delete': () => ({
      ok: true,
      deleted: [],
      purged: [{ sessionId: 'dead-1', sourceId: 'src-dead-1', path: '/tmp/dead-1.jsonl' }],
      blocked: [],
      activeBlocked: [],
      archivedPiCount: 0,
      piFileErrors: [],
    }),
  });

  const btn = app.el('quick-filter-dead-workspace');
  btn.listeners.click?.();
  await tick();
  await tick();

  assert.equal(btn.attributes['aria-pressed'], 'true');
  assert.match(btn.textContent, /失效\/临时目录 \(2\)/);
  assert.match(app.el('sessions').text(), /目录不存在/);

  // Click header checkbox twice -> select all matching across pages under dead_workspace
  app.el('select-all-sessions').listeners.change?.();
  app.el('select-all-sessions').listeners.change?.();
  assert.match(app.el('delete-sessions').textContent, /删除全部匹配 \(2\)/);

  app.el('delete-sessions').listeners.click?.();
  await tick();
  app.el('confirm-modal-ok').listeners.click?.();
  await tick();
  app.el('confirm-modal-ok').listeners.click?.();
  await tick();
  await tick();
  await tick();

  const deleteCall = app.calls.find((call) => call.path === '/api/home/sessions/delete');
  assert.ok(deleteCall);
  const sent = JSON.parse(deleteCall.body ?? '{}');
  assert.equal(sent.allMatching, true);
  assert.equal(sent.filter, 'dead_workspace');
});

test('quick filter empty_failed shows no-replies badge and requests filter=empty_failed', async () => {
  const activePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const emptyPath = `${activePath}&filter=empty_failed`;
  const rowEmpty = {
    key: 'session:empty-1',
    sessionId: 'empty-1',
    sourceId: 'src-empty-1',
    source: { id: 'src-empty-1', sessionId: 'empty-1', status: 'available', replies: 0 },
    conflict: false,
    requests: 0,
    interrupted: 0,
    tokens: null,
    tokenCount: 0,
    cost: { amount: 0, covered: 0, count: 0 },
    model: null,
    updated: null,
    sessionName: null,
    firstUser: 'Unanswered prompt',
  };
  const app = await page('', [], undefined, [], {
    [activePath]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 0,
      selectableTotal: 1,
      selectablePiTotal: 1,
      selectableLoomTotal: 0,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowEmpty],
    }),
    [emptyPath]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 0,
      selectableTotal: 1,
      selectablePiTotal: 1,
      selectableLoomTotal: 0,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowEmpty],
    }),
  });

  const btn = app.el('quick-filter-empty-failed');
  btn.listeners.click?.();
  await tick();
  await tick();

  assert.equal(btn.attributes['aria-pressed'], 'true');
  assert.match(btn.textContent, /空\/中断会话 \(1\)/);
  assert.match(app.el('sessions').text(), /无回复/);
});

test('quick filter subagent toggles active state and requests filter=subagent', async () => {
  const activePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const subPath = `${activePath}&filter=subagent`;
  const rowSub = {
    key: 'session:sub-1',
    sessionId: 'sub-1',
    sourceId: 'src-sub-1',
    source: {
      id: 'src-sub-1',
      sessionId: 'sub-1',
      status: 'available',
      replies: 1,
      sessionName: 'subagent-research-12345678-1234-1234-1234-1234567890ab',
    },
    conflict: false,
    requests: 1,
    interrupted: 0,
    tokens: 300,
    tokenCount: 1,
    cost: { amount: 0.003, covered: 1, count: 1 },
    model: 'gpt-5',
    updated: '2026-04-02T10:00:00.000Z',
    sessionName: 'subagent-research-12345678-1234-1234-1234-1234567890ab',
    firstUser: 'Task: inspect logs',
  };
  const app = await page('', [], undefined, [], {
    [activePath]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 0,
      selectableTotal: 1,
      selectablePiTotal: 1,
      selectableLoomTotal: 0,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowSub],
    }),
    [subPath]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 0,
      selectableTotal: 1,
      selectablePiTotal: 1,
      selectableLoomTotal: 0,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowSub],
    }),
  });

  const btn = app.el('quick-filter-subagent');
  btn.listeners.click?.();
  await tick();
  await tick();

  assert.equal(btn.attributes['aria-pressed'], 'true');
  assert.match(btn.textContent, /子代理\/自动任务 \(1\)/);
  assert.match(app.el('sessions').text(), /子 agent/);
});

test('quick filters stale_30d and stale_90d switch cleanly and request matching age filters', async () => {
  const activePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const stale30Path = `${activePath}&filter=stale_30d`;
  const stale90Path = `${activePath}&filter=stale_90d`;
  const rowOld = {
    key: 'session:stale-1',
    sessionId: 'stale-1',
    sourceId: 'src-stale-1',
    source: { id: 'src-stale-1', sessionId: 'stale-1', status: 'available', replies: 2 },
    conflict: false,
    requests: 2,
    interrupted: 0,
    tokens: 300,
    tokenCount: 2,
    cost: { amount: 0.004, covered: 2, count: 2 },
    model: 'gpt-5',
    updated: '2025-01-01T00:00:00.000Z',
    sessionName: null,
    firstUser: 'Very old session',
  };
  const app = await page('', [], undefined, [], {
    [activePath]: () => ({
      format: 'summary',
      total: 2,
      trashTotal: 0,
      selectableTotal: 2,
      selectablePiTotal: 2,
      selectableLoomTotal: 0,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowOld],
    }),
    [stale30Path]: () => ({
      format: 'summary',
      total: 2,
      trashTotal: 0,
      selectableTotal: 2,
      selectablePiTotal: 2,
      selectableLoomTotal: 0,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowOld],
    }),
    [stale90Path]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 0,
      selectableTotal: 1,
      selectablePiTotal: 1,
      selectableLoomTotal: 0,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowOld],
    }),
  });

  const btn30 = app.el('quick-filter-stale-30d');
  const btn90 = app.el('quick-filter-stale-90d');
  btn30.listeners.click?.();
  await tick();
  await tick();
  assert.equal(btn30.attributes['aria-pressed'], 'true');
  assert.equal(btn90.attributes['aria-pressed'], 'false');
  assert.match(btn30.textContent, /30 天前 \(2\)/);

  btn90.listeners.click?.();
  await tick();
  await tick();
  assert.equal(btn30.attributes['aria-pressed'], 'false');
  assert.equal(btn90.attributes['aria-pressed'], 'true');
  assert.match(btn90.textContent, /90 天前 \(1\)/);
});

test('trash view shows batch restore button on selection and posts selected or allMatching restore', async () => {
  const activePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const trashPath = `${activePath}&view=trash`;
  const trashedPi = {
    key: 'session:t-pi',
    sessionId: 't-pi',
    sourceId: 'src-t-pi',
    source: { id: 'src-t-pi', sessionId: 't-pi', status: 'cleaned', replies: 2 },
    conflict: false,
    requests: 2,
    interrupted: 0,
    tokens: 300,
    tokenCount: 2,
    cost: { amount: 0.004, covered: 2, count: 2 },
    model: 'gpt-5',
    updated: '2026-04-02T10:00:00.000Z',
    sessionName: null,
    firstUser: 'Trashed Pi session',
    loomDeleted: true,
    trashKind: 'pi' as const,
    deletedAt: '2026-04-03T00:00:00.000Z',
    expiresAt: '2026-04-10T00:00:00.000Z',
    piFileArchived: {
      archiveName: 'a.jsonl.gz',
      sha256: 'abc',
      originalBytes: 120,
      compressedBytes: 80,
    },
  };
  const trashedLoom = {
    key: 'session:t-loom',
    sessionId: 't-loom',
    sourceId: null,
    conflict: false,
    requests: 1,
    interrupted: 0,
    tokens: 100,
    tokenCount: 1,
    cost: { amount: 0.001, covered: 1, count: 1 },
    model: 'gpt-5',
    updated: '2026-04-01T10:00:00.000Z',
    sessionName: null,
    firstUser: 'Trashed Loom session',
    loomDeleted: true,
    trashKind: 'loom' as const,
    deletedAt: '2026-04-03T00:00:00.000Z',
    expiresAt: '2026-04-10T00:00:00.000Z',
  };
  const app = await page('', [], undefined, [], {
    [activePath]: () => ({
      format: 'summary',
      total: 0,
      trashTotal: 2,
      selectableTotal: 0,
      selectablePiTotal: 0,
      selectableLoomTotal: 0,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [],
    }),
    [trashPath]: () => ({
      format: 'summary',
      total: 2,
      trashTotal: 2,
      selectableTotal: 2,
      selectablePiTotal: 1,
      selectableLoomTotal: 1,
      workspaces: [],
      stale: false,
      pending: 0,
      hidden: [],
      rows: [trashedPi, trashedLoom],
    }),
    '/api/home/sessions/restore': () => ({
      ok: true,
      restored: [
        { key: 'session:t-pi', sessionId: 't-pi', kind: 'pi', piFileRestored: true },
        { key: 'session:t-loom', sessionId: 't-loom', kind: 'loom' },
      ],
      failed: [],
      restoredFromArchiveCount: 1,
    }),
  });

  // Hidden in active view
  assert.equal(app.el('restore-sessions').hidden, true);

  // Switch to Trash view -> still hidden until rows are selected
  app.el('home-view-trash').listeners.click?.();
  await tick();
  await tick();
  assert.equal(app.el('restore-sessions').hidden, true);

  // Select all rows on page -> restore button appears with count (2)
  app.el('select-all-sessions').listeners.change?.();
  assert.equal(app.el('restore-sessions').hidden, false);
  assert.match(app.el('restore-sessions').textContent, /恢复所选 \(2\)/);

  // Click batch restore -> confirm modal -> sends sessions array to /api/home/sessions/restore
  app.el('restore-sessions').listeners.click?.();
  await tick();
  assert.match(app.el('confirm-modal-title').textContent, /批量恢复会话/);
  app.el('confirm-modal-ok').listeners.click?.();
  await tick();
  await tick();
  await tick();

  const restoreCall = app.calls.find((call) => call.path === '/api/home/sessions/restore');
  assert.ok(restoreCall);
  const sent = JSON.parse(restoreCall.body ?? '{}');
  assert.equal(sent.sessions.length, 2);
  assert.deepEqual(sent.sessions.map((s: { sessionId: string }) => s.sessionId).sort(), [
    't-loom',
    't-pi',
  ]);
});

test('selecting a workspace updates home overview statistics, model chart, and table together', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const basePath = '/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary';
  const alphaPath = `${basePath}&cwd=${encodeURIComponent('/work/alpha')}`;
  const nonePath = `${basePath}&cwd=__none__`;
  const workspaces = [
    { cwd: '/work/alpha', count: 1, updated: '2026-12-28T00:00:02Z' },
    { cwd: '/work/beta', count: 1, updated: '2026-12-28T00:00:01Z' },
    { cwd: null, count: 1, updated: '2026-12-28T00:00:00Z' },
  ];
  const makeRow = (id: string, cwd: string | null, title: string, tokens: number) => ({
    key: `session:${id}`,
    sessionId: id,
    sourceId: null,
    cwd,
    sessionName: title,
    firstUser: title,
    requests: 1,
    incomplete: 0,
    tokens,
    tokensKnown: 1,
    cost: 0,
    costKnown: 1,
    costTotal: 1,
    model: 'gpt-5',
    updated: '2026-12-28T00:00:01Z',
    source: null,
  });
  const rowAlpha = makeRow('alpha-1', '/work/alpha', 'Alpha Session', 1000);
  const rowBeta = makeRow('beta-1', '/work/beta', 'Beta Session', 4000);
  const rowNone = makeRow('none-1', null, 'No Workspace Session', 500);

  const overviewTotals = [
    {
      cwd: '/work/alpha',
      amount: 1.5,
      covered: 1,
      count: 1,
      inputTokens: 800,
      outputTokens: 200,
      totalTokens: 1000,
      cachedTokens: 400,
      pairedInputTokens: 800,
      inputCount: 1,
      outputCount: 1,
      totalCount: 1,
      cachedCount: 1,
      modelUsage: [
        {
          day: today,
          provider: 'openai',
          model: 'gpt-5',
          tokens: 1000,
          tokenCount: 1,
          amount: 1.5,
          costCount: 1,
          count: 1,
        },
      ],
    },
    {
      cwd: '/work/beta',
      amount: 6.0,
      covered: 1,
      count: 1,
      inputTokens: 3200,
      outputTokens: 800,
      totalTokens: 4000,
      cachedTokens: 0,
      pairedInputTokens: 3200,
      inputCount: 1,
      outputCount: 1,
      totalCount: 1,
      cachedCount: 1,
      modelUsage: [
        {
          day: today,
          provider: 'anthropic',
          model: 'claude-sonnet',
          tokens: 4000,
          tokenCount: 1,
          amount: 6.0,
          costCount: 1,
          count: 1,
        },
      ],
    },
    {
      amount: 0.5,
      covered: 1,
      count: 1,
      inputTokens: 400,
      outputTokens: 100,
      totalTokens: 500,
      cachedTokens: 0,
      pairedInputTokens: 400,
      inputCount: 1,
      outputCount: 1,
      totalCount: 1,
      cachedCount: 1,
      modelUsage: [
        {
          day: today,
          provider: 'deepseek',
          model: 'deepseek-chat',
          tokens: 500,
          tokenCount: 1,
          amount: 0.5,
          costCount: 1,
          count: 1,
        },
      ],
    },
  ];

  const app = await page('', [], undefined, [], {
    '/api/home/overview': () => ({
      totals: overviewTotals,
      generatedAt: '2026-12-28T00:00:05Z',
      stale: false,
      error: null,
    }),
    [basePath]: () => ({
      format: 'summary',
      total: 3,
      trashTotal: 0,
      selectableTotal: 3,
      selectablePiTotal: 0,
      selectableLoomTotal: 3,
      workspaces,
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowAlpha, rowBeta, rowNone],
    }),
    [alphaPath]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 0,
      selectableTotal: 1,
      selectablePiTotal: 0,
      selectableLoomTotal: 1,
      workspaces,
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowAlpha],
    }),
    [nonePath]: () => ({
      format: 'summary',
      total: 1,
      trashTotal: 0,
      selectableTotal: 1,
      selectablePiTotal: 0,
      selectableLoomTotal: 1,
      workspaces,
      stale: false,
      pending: 0,
      hidden: [],
      rows: [rowNone],
    }),
  });

  // 1. All workspaces -> total tokens = 5,500 (5.5K), cost = $8.00, all 3 providers present
  const overviewTextAll = app.el('home-overview').text();
  assert.match(overviewTextAll, /所有会话总览/);
  assert.match(overviewTextAll, /5\.5K|5,500/);
  assert.match(overviewTextAll, /\$8\.00/);

  // 2. Select /work/alpha -> overview switches to workspace stats (1,000 tokens, 50.0% cache, $1.50) and table shows only Alpha
  const select = app.el('session-workspace');
  select.value = '/work/alpha';
  select.listeners.change?.();
  await tick();
  await tick();
  const overviewTextAlpha = app.el('home-overview').text();
  assert.match(overviewTextAlpha, /工作目录总览/);
  assert.match(overviewTextAlpha, /1,000/);
  assert.match(overviewTextAlpha, /50\.0%/);
  assert.match(overviewTextAlpha, /\$1\.50/);
  assert.doesNotMatch(overviewTextAlpha, /\$8\.00/);
  assert.match(app.el('sessions').text(), /Alpha Session/);
  assert.doesNotMatch(app.el('sessions').text(), /Beta Session/);

  // 3. Select __none__ (no workspace) -> overview shows only 500 tokens / $0.50 and table shows No Workspace Session
  select.value = '__none__';
  select.listeners.change?.();
  await tick();
  await tick();
  const overviewTextNone = app.el('home-overview').text();
  assert.match(overviewTextNone, /工作目录总览/);
  assert.match(overviewTextNone, /500/);
  assert.match(overviewTextNone, /\$0\.50/);
  assert.match(app.el('sessions').text(), /No Workspace Session/);
  assert.doesNotMatch(app.el('sessions').text(), /Alpha Session/);

  // 4. Reset to all workspaces -> overview restores full totals ($8.00)
  select.value = '';
  select.listeners.change?.();
  await tick();
  await tick();
  const overviewTextReset = app.el('home-overview').text();
  assert.match(overviewTextReset, /所有会话总览/);
  assert.match(overviewTextReset, /\$8\.00/);
});

test('session view selects latest main request by default, excludes auxiliary calls from trend charts, and lets users inspect them via chips', async () => {
  const main1 = {
    ...request,
    id: 'main-1',
    createdAt: '2026-12-31T01:00:00Z',
    model: 'group/general',
    usage: {
      prompt_tokens: 1000,
      completion_tokens: 50,
      prompt_tokens_details: { cached_tokens: 800 },
    },
    request: {
      model: 'group/general',
      tools: [{ type: 'function', function: { name: 'run_code' } }],
      messages: [{ role: 'user', content: 'main question 1' }],
    },
  };
  const auxTitle = {
    ...request,
    id: 'aux-title-1',
    createdAt: '2026-12-31T01:00:01Z',
    purpose: 'session-title',
    model: 'deepseek-flash',
    usage: {
      prompt_tokens: 120,
      completion_tokens: 10,
      prompt_tokens_details: { cached_tokens: 0 },
    },
    request: {
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: 'Generate session title' }],
    },
  };
  const view = await page('?session=session', [auxTitle, main1], undefined, [], {
    '/api/requests/main-1': main1,
    '/api/requests/aux-title-1': auxTitle,
  });
  await tick();
  // Default selection prefers the latest main conversation turn (`main-1`) over trailing `session-title`.
  assert.match(view.el('content').text(), /main question 1/);
  assert.doesNotMatch(view.el('content').text(), /Generate session title/);
  // Trend chart plots only the 1 main conversation turn and offers a clickable auxiliary chip.
  const cacheChart = view.el('cache-chart');
  assert.match(cacheChart.text(), /1 条主对话（共 2 条，含 1 条辅助请求）/);
  const plottedPoints = descendants([cacheChart]).filter(
    (item) => item.tagName === 'circle' && item.dataset.id,
  );
  assert.deepEqual(
    plottedPoints.map((item) => item.dataset.id),
    ['main-1'],
  );
  const auxChips = descendants([cacheChart]).filter((item) => item.className === 'chart-aux-chip');
  assert.equal(auxChips.length, 1);
  assert.equal(auxChips[0]?.textContent, '#2 session-title');
  assert.equal(auxChips[0]?.attributes['aria-pressed'], 'false');
  // Clicking the auxiliary chip navigates directly to the auxiliary request.
  auxChips[0]?.listeners.click?.();
  await tick();
  assert.match(view.el('content').text(), /Generate session title/);
  const activeChip = descendants([view.el('cache-chart')]).find(
    (item) => item.className === 'chart-aux-chip',
  );
  assert.equal(activeChip?.attributes['aria-pressed'], 'true');
});
