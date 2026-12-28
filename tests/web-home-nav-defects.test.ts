import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { loadWebAppSource } from './load-web-app.ts';

class Element {
  textContent = '';
  className = '';
  tagName = '';
  id = '';
  href = '';
  title = '';
  value = '';
  type = '';
  name = '';
  checked = false;
  disabled = false;
  hidden = false;
  indeterminate = false;
  open = false;
  scrollTop = 0;
  scrollLeft = 0;
  clientWidth = 800;
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  children: Element[] = [];
  private classNames = new Set<string>();
  classList = {
    add: (...names: string[]) => {
      for (const name of names) this.classNames.add(name);
      this.className = [...this.classNames].join(' ');
    },
    remove: (...names: string[]) => {
      for (const name of names) this.classNames.delete(name);
      this.className = [...this.classNames].join(' ');
    },
    toggle: (name: string, force?: boolean) => {
      const next = force ?? !this.classNames.has(name);
      if (next) this.classNames.add(name);
      else this.classNames.delete(name);
      this.className = [...this.classNames].join(' ');
      return next;
    },
    contains: (name: string) => this.classNames.has(name),
  };
  private listenerMap = new Map<string, Array<(event?: unknown) => unknown>>();
  listeners: Record<string, ((event?: unknown) => unknown)[]> = {};
  append(...children: Array<Element | string>) {
    for (const child of children) {
      if (typeof child === 'string') {
        const text = new Element();
        text.textContent = child;
        this.children.push(text);
      } else this.children.push(child);
    }
  }
  replaceChildren(...children: Array<Element | string>) {
    this.children = [];
    this.append(...children);
  }
  remove() {
    // detached nodes are ignored by the test DOM
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  addEventListener(event: string, callback: (event?: unknown) => unknown) {
    this.listenerMap.set(event, [...(this.listenerMap.get(event) ?? []), callback]);
    this.listeners[event] = this.listenerMap.get(event)!;
  }
  removeEventListener(event: string, callback: (event?: unknown) => unknown) {
    const list = (this.listenerMap.get(event) ?? []).filter((item) => item !== callback);
    this.listenerMap.set(event, list);
    this.listeners[event] = list;
  }
  click() {
    if (this.disabled) return;
    for (const listener of this.listenerMap.get('click') ?? []) listener({ target: this });
  }
  fire(name: string, event: Record<string, unknown> = {}) {
    for (const listener of this.listenerMap.get(name) ?? [])
      listener({ target: this, preventDefault() {}, stopPropagation() {}, ...event });
  }
  focus() {}
  blur() {}
  select() {}
  scrollIntoView() {}
  setSelectionRange() {}
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };
  }
  querySelectorAll(selector: string) {
    const matches: Element[] = [];
    const walk = (node: Element) => {
      for (const child of node.children) {
        if (
          selector.startsWith('.')
            ? child.classList.contains(selector.slice(1))
            : child.tagName === selector
        )
          matches.push(child);
        walk(child);
      }
    };
    walk(this);
    return matches;
  }
  text(): string {
    return this.textContent + this.children.map((item) => item.text()).join('');
  }
}

function descendants(root: Element): Element[] {
  return root.children.flatMap((child) => [child, ...descendants(child)]);
}

function row(key: string, sessionId: string, requests: number, updated: string) {
  return {
    key,
    sessionId,
    sourceId: null,
    conflict: false,
    cwd: null,
    sessionName: `Session ${sessionId}`,
    firstUser: 'hello',
    question: null,
    requests,
    interrupted: 0,
    tokens: 100,
    tokenCount: requests,
    model: 'm',
    updated,
    cost: { amount: 0, covered: 0, count: 0 },
  };
}

function summaryPage(rows: object[], extra: Record<string, unknown> = {}) {
  return {
    format: 'summary',
    total: rows.length,
    activeTotal: rows.length,
    trashTotal: 0,
    selectableTotal: rows.length,
    selectablePiTotal: 0,
    selectableLoomTotal: rows.length,
    duplicateGroupTotal: 0,
    duplicateSessionTotal: 0,
    olderDuplicateTotal: 0,
    olderDuplicatePiTotal: 0,
    olderDuplicateLoomTotal: 0,
    groups: [],
    workspaces: [],
    hidden: [],
    rows,
    stale: false,
    pending: 0,
    ...extra,
  };
}

const source = await loadWebAppSource();

async function page(options: {
  search?: string;
  summary?: (params: URLSearchParams) => Record<string, unknown>;
  records?: Array<Record<string, unknown>>;
  sources?: Array<Record<string, unknown>>;
  piSessionDetail?: Record<string, unknown>;
  homeOverview?: (params: URLSearchParams) => Record<string, unknown>;
  holdDelete?: boolean;
}) {
  const elements = new Map<string, Element>();
  const el = (id: string) => {
    let item = elements.get(id);
    if (!item) {
      item = new Element();
      item.id = id;
      elements.set(id, item);
    }
    return item;
  };
  let timer: (() => void) | undefined;
  let resolveDelete: ((response: Response) => void) | undefined;
  const deletePayloads: Array<Record<string, unknown>> = [];
  const records = options.records ?? [];
  const sources = options.sources ?? [];
  const preset = (id: string, tag: string, text = '') => {
    const item = new Element();
    item.id = id;
    item.tagName = tag;
    item.textContent = text;
    elements.set(id, item);
  };
  preset('quick-filter-duplicates', 'button', '重复标题');
  preset('select-older-duplicates', 'button', '选择较早的重复项');
  preset('delete-sessions', 'button', '删除');
  preset('confirm-modal-ok', 'button', '确定');
  preset('session-quick-filters', 'div');
  const doc = {
    title: '',
    getElementById: el,
    createElement: (tag = 'div') => Object.assign(new Element(), { tagName: tag }),
    createElementNS: (_ns: string, tag: string) => Object.assign(new Element(), { tagName: tag }),
    visibilityState: 'visible',
    addEventListener: () => {},
  };
  runInNewContext(source, {
    AbortSignal,
    location: { search: options.search ?? '' },
    URLSearchParams,
    document: doc,
    window: {
      scrollX: 0,
      scrollY: 0,
      scrollTo: () => {},
      addEventListener: () => {},
      innerWidth: 1200,
      innerHeight: 800,
    },
    setTimeout: (callback: () => void) => {
      timer = callback;
    },
    clearTimeout: () => {},
    fetch: async (path: string, init?: { body?: string }) => {
      if (path.startsWith('/api/home/overview')) {
        if (!options.homeOverview) return new Response(null, { status: 404 });
        return Response.json(options.homeOverview(new URL(path, 'http://localhost').searchParams));
      }
      if (path === '/api/cost-totals/snapshot') return Response.json(null);
      if (path === '/api/cost-totals') return Response.json([]);
      if (path === '/api/status') return Response.json({ warnings: [] });
      if (path === '/api/pi/sync')
        return Response.json({ phase: 'idle', completed: 0, failed: 0, error: null });
      if (path === '/api/pi/sessions?after=') return Response.json({ sources, next: null });
      if (path.startsWith('/api/pi/sessions?session=')) {
        const session = decodeURIComponent(path.split('=')[1] ?? '');
        return Response.json({
          sources: sources.filter((item) => item.sessionId === session),
          next: null,
        });
      }
      if (path.startsWith('/api/pi/current?'))
        return Response.json({ state: 'offline', sessionId: 's1', instances: [] });
      if (path.startsWith('/api/pi/sessions/'))
        return Response.json(
          options.piSessionDetail ?? {
            source: sources[0],
            projection: { path: [], messages: [], projectedEntries: [] },
            leaves: [],
            selectedLeaf: '',
          },
        );
      if (path.startsWith('/api/sessions/') && path.includes('/context-edit'))
        return new Response(null, { status: 404 });
      if (path.startsWith('/api/home/sessions?')) {
        const params = new URLSearchParams(path.split('?')[1]);
        if (params.get('format') === 'summary') {
          if (options.summary) return Response.json(options.summary(params));
          return Response.json(
            summaryPage(
              records.map((record, index) =>
                row(
                  String(record.id),
                  String(record.sessionId),
                  1,
                  `2026-01-0${index + 1}T00:00:00Z`,
                ),
              ),
            ),
          );
        }
        return Response.json({
          total: records.length,
          sources,
          records,
          hidden: [],
        });
      }
      if (path === '/api/requests' || path.startsWith('/api/requests?session=')) {
        const session = new URL(path, 'http://localhost').searchParams.get('session');
        return Response.json(
          session === null ? records : records.filter((record) => record.sessionId === session),
        );
      }
      if (path === '/api/home/sessions/delete') {
        if (typeof init?.body === 'string') {
          try {
            deletePayloads.push(JSON.parse(init.body) as Record<string, unknown>);
          } catch {}
        }
        if (options.holdDelete)
          return new Promise<Response>((resolve) => {
            resolveDelete = resolve;
          });
        return Response.json({ ok: true, deleted: [] });
      }
      if (path.startsWith('/api/requests/')) {
        const item = records.find((record) => path === `/api/requests/${record.id}`);
        if (item) return Response.json(item);
      }
      return new Response(null, { status: 404 });
    },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  return {
    el,
    doc,
    deletePayloads,
    resolveDelete: (response = Response.json({ ok: true, deleted: [] })) =>
      resolveDelete?.(response),
    tick: () => timer?.(),
  };
}

async function settle() {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function buttonByText(root: Element, text: string): Element | undefined {
  return descendants(root).find((item) => item.tagName === 'button' && item.text().includes(text));
}

test('home summary overview reports the current page request count and Pi history overlap', async () => {
  const pageRows = [row('s1', 's1', 25, '2026-01-02T00:00:00Z')];
  const view = await page({
    summary: () =>
      summaryPage(pageRows, {
        total: 1,
        activeTotal: 1,
        selectablePiTotal: 1,
        selectableLoomTotal: 0,
      }),
  });
  await settle();
  const overview = view.el('home-overview').text();
  assert.match(overview, /当前页 25 次请求/);
  assert.match(overview, /可能重复计入/);
});

test('workspace overview cache preserves stale status until a fresh refresh arrives', async () => {
  const workspace = '/workspace/alpha';
  const generatedAt = '2026-01-02T00:00:00Z';
  const totals = [{ amount: 0, covered: 0, count: 1, cwd: workspace }];
  let workspaceStale = true;
  let fullStale = false;
  const workspaceRequests: string[] = [];
  const view = await page({
    summary: () =>
      summaryPage([{ ...row('s1', 's1', 1, '2026-01-02T00:00:00Z'), cwd: workspace }], {
        workspaces: [{ cwd: workspace, count: 1 }],
      }),
    homeOverview: (params) => {
      const cwd = params.get('cwd') ?? '';
      if (cwd) {
        workspaceRequests.push(cwd);
        return { totals, generatedAt, stale: workspaceStale, error: null };
      }
      return { totals, generatedAt, stale: fullStale, hasCwd: true, error: null };
    },
  });
  await settle();
  assert.doesNotMatch(view.el('home-overview').text(), /待更新/);

  const select = view.el('session-workspace');
  select.value = workspace;
  select.fire('change');
  await settle();
  assert.ok(workspaceRequests.includes(workspace));
  assert.match(view.el('home-overview').text(), /显示上次汇总，待更新/);

  workspaceStale = false;
  view.tick();
  await settle();
  assert.ok(workspaceRequests.length >= 2);
  assert.doesNotMatch(view.el('home-overview').text(), /待更新/);

  select.value = '';
  select.fire('change');
  fullStale = true;
  view.tick();
  await settle();
  assert.match(view.el('home-overview').text(), /显示上次汇总，待更新/);

  fullStale = false;
  view.tick();
  await settle();
  assert.doesNotMatch(view.el('home-overview').text(), /待更新/);
});

test('home summary overview keeps Pi history overlap hint when filter excludes Pi rows', async () => {
  const pageRows = [row('s1', 's1', 25, '2026-01-02T00:00:00Z')];
  const view = await page({
    summary: () =>
      summaryPage(pageRows, {
        total: 1,
        activeTotal: 1,
        selectableTotal: 1,
        selectablePiTotal: 0,
        selectableLoomTotal: 1,
        activePiTotal: 2,
        trashPiTotal: 0,
      }),
  });
  await settle();
  const overview = view.el('home-overview').text();
  assert.match(overview, /可能重复计入/);
});

test('home summary marks truncated agent and SQLite DSH history rows without affecting normal sessions', async () => {
  const view = await page({
    summary: () =>
      summaryPage([
        {
          ...row('s-agent', 's-agent', 1, '2026-01-02T00:00:00Z'),
          agentSource: {
            agent: 'antigravity',
            id: 'a1',
            path: '/tmp/a.jsonl',
            dir: '/tmp',
            root: '/tmp',
            backend: 'jsonl',
            artifactKind: 'file',
            status: 'available',
            replies: 1,
            truncated: true,
          },
        },
        {
          ...row('s-dsh', 's-dsh', 1, '2026-01-03T00:00:00Z'),
          dshSource: {
            id: 'd1',
            path: '/tmp/d.sqlite',
            dir: '/tmp',
            root: '/tmp',
            backend: 'sqlite',
            status: 'available',
            replies: 1,
            truncated: true,
          },
        },
        row('s-normal', 's-normal', 1, '2026-01-04T00:00:00Z'),
      ]),
  });
  await settle();
  const renderedRows = view.el('sessions').children;
  const rowBySession = (sessionId: string) =>
    renderedRows.find((item) => item.text().includes(`Session ${sessionId}`));
  const agentRow = rowBySession('s-agent');
  const dshRow = rowBySession('s-dsh');
  const normalRow = rowBySession('s-normal');
  assert.ok(agentRow && dshRow && normalRow);
  assert.match(agentRow.text(), /历史已截断/);
  assert.match(dshRow.text(), /历史已截断/);
  assert.doesNotMatch(normalRow.text(), /历史已截断/);
  const badgeByRow = (renderedRow: Element) =>
    descendants(renderedRow).find((item) =>
      item.className.split(' ').includes('session-quick-badge'),
    );
  const agentBadge = badgeByRow(agentRow);
  const dshBadge = badgeByRow(dshRow);
  assert.ok(agentBadge && dshBadge);
  assert.equal(agentBadge.title, '历史记录超过读取上限，这里仅显示已读取的部分。');
  assert.equal(dshBadge.title, '历史记录超过读取上限，这里仅显示已读取的部分。');
});

test('mixed delete failures show Pi file errors before active session blocks', async () => {
  const group = {
    groupKey: 'a',
    title: 'A',
    count: 2,
    totalRequests: 2,
    totalTokens: 100,
    totalCost: 0,
    costCovered: 0,
    latestUpdated: '2026-01-03T00:00:00Z',
    rows: [
      row('a-new', 'a-new', 1, '2026-01-03T00:00:00Z'),
      row('a-old', 'a-old', 1, '2026-01-01T00:00:00Z'),
    ],
  };
  const view = await page({
    holdDelete: true,
    summary: (params) => {
      if (params.get('filter') === 'duplicates') {
        return summaryPage(group.rows, {
          total: 1,
          activeTotal: 1,
          duplicateGroupTotal: 1,
          duplicateSessionTotal: 2,
          olderDuplicateTotal: 1,
          olderDuplicateLoomTotal: 1,
          selectableTotal: 2,
          selectableLoomTotal: 2,
          groups: [group],
        });
      }
      return summaryPage(group.rows, {
        total: 2,
        activeTotal: 2,
        selectableTotal: 2,
        selectableLoomTotal: 2,
      });
    },
  });
  await settle();
  view.el('quick-filter-duplicates').click();
  await settle();
  view.el('select-older-duplicates').click();
  await settle();
  view.el('delete-sessions').click();
  await settle();
  view.el('confirm-modal-ok').click();
  await settle();
  view.resolveDelete(
    Response.json({
      ok: true,
      deleted: [],
      purged: [],
      activeBlocked: ['a-old'],
      piFileErrors: [{ sessionId: 'a-old', error: 'EACCES' }],
    }),
  );
  await settle();
  assert.match(view.el('warning').text(), /未能移入回收站：EACCES/);
  assert.doesNotMatch(view.el('warning').text(), /正在 Pi 进程中运行/);
});

test('duplicate-title pending deletes update counts and remove rows optimistically', async () => {
  const groupA = {
    groupKey: 'a',
    title: 'A',
    count: 2,
    totalRequests: 2,
    totalTokens: 100,
    totalCost: 0,
    costCovered: 0,
    latestUpdated: '2026-01-03T00:00:00Z',
    rows: [
      row('a-new', 'a-new', 1, '2026-01-03T00:00:00Z'),
      row('a-old', 'a-old', 1, '2026-01-01T00:00:00Z'),
    ],
  };
  const groupB = {
    groupKey: 'b',
    title: 'B',
    count: 3,
    totalRequests: 3,
    totalTokens: 200,
    totalCost: 0,
    costCovered: 0,
    latestUpdated: '2026-01-04T00:00:00Z',
    rows: [
      row('b-new', 'b-new', 1, '2026-01-04T00:00:00Z'),
      row('b-old1', 'b-old1', 1, '2026-01-02T00:00:00Z'),
      row('b-old2', 'b-old2', 1, '2026-01-01T00:00:00Z'),
    ],
  };
  const view = await page({
    holdDelete: true,
    summary: (params) => {
      if (params.get('filter') === 'duplicates') {
        return summaryPage([...groupA.rows, ...groupB.rows], {
          total: 2,
          activeTotal: 2,
          duplicateGroupTotal: 2,
          duplicateSessionTotal: 5,
          olderDuplicateTotal: 3,
          olderDuplicateLoomTotal: 3,
          selectableTotal: 5,
          selectableLoomTotal: 5,
          groups: [groupA, groupB],
        });
      }
      return summaryPage([...groupA.rows, ...groupB.rows], {
        total: 5,
        activeTotal: 5,
        selectableTotal: 5,
        selectableLoomTotal: 5,
      });
    },
  });
  await settle();
  const duplicatesButton = view.el('quick-filter-duplicates');
  duplicatesButton.click();
  await settle();
  assert.match(view.el('session-count').text(), /找到 2 组重复标题（共 5 个会话）/);

  const selectOlder = view.el('select-older-duplicates');
  selectOlder.click();
  await settle();
  view.el('delete-sessions').click();
  await settle();
  view.el('confirm-modal-ok').click();
  await settle();
  assert.match(view.el('session-count').text(), /找到 0 组重复标题（共 0 个会话）/);
  assert.equal(
    descendants(view.el('sessions')).filter((item) => item.classList.contains('session-row'))
      .length,
    0,
  );
  view.resolveDelete();
  await settle();
});

function requestRecord(id: string, sessionId: string) {
  return {
    id,
    sessionId,
    createdAt: '2026-01-01T00:00:00Z',
    complete: true,
    status: 200,
    firstUser: id,
    request: { messages: [{ role: 'user', content: id }] },
    response: { complete: true, messages: [], usage: null },
    usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 5 } },
  };
}

function piSource(sessionId: string) {
  return {
    id: `src-${sessionId}`,
    sessionId,
    path: `/tmp/${sessionId}.jsonl`,
    status: 'available',
    hidden: false,
    conflict: false,
    activeGeneration: 1,
    activeOffset: 1,
    requestOnly: false,
    updatedAt: '2026-01-01T00:00:00Z',
    replies: 1,
    totalTokens: 100,
    sessionName: 'Session',
    lastModel: 'm',
  };
}

test('duplicate-title single pending delete updates group and session counts', async () => {
  const groupA = {
    groupKey: 'a',
    title: 'A',
    count: 2,
    totalRequests: 2,
    totalTokens: 100,
    totalCost: 0,
    costCovered: 0,
    latestUpdated: '2026-01-03T00:00:00Z',
    rows: [
      row('a-new', 'a-new', 1, '2026-01-03T00:00:00Z'),
      row('a-old', 'a-old', 1, '2026-01-01T00:00:00Z'),
    ],
  };
  const groupB = {
    groupKey: 'b',
    title: 'B',
    count: 3,
    totalRequests: 3,
    totalTokens: 200,
    totalCost: 0,
    costCovered: 0,
    latestUpdated: '2026-01-04T00:00:00Z',
    rows: [
      row('b-new', 'b-new', 1, '2026-01-04T00:00:00Z'),
      row('b-old1', 'b-old1', 1, '2026-01-02T00:00:00Z'),
      row('b-old2', 'b-old2', 1, '2026-01-01T00:00:00Z'),
    ],
  };
  const view = await page({
    holdDelete: true,
    summary: (params) => {
      if (params.get('filter') === 'duplicates') {
        return summaryPage([...groupA.rows, ...groupB.rows], {
          total: 2,
          activeTotal: 2,
          duplicateGroupTotal: 2,
          duplicateSessionTotal: 5,
          olderDuplicateTotal: 3,
          olderDuplicateLoomTotal: 3,
          selectableTotal: 5,
          selectableLoomTotal: 5,
          groups: [groupA, groupB],
        });
      }
      return summaryPage([...groupA.rows, ...groupB.rows], {
        total: 5,
        activeTotal: 5,
        selectableTotal: 5,
        selectableLoomTotal: 5,
      });
    },
  });
  await settle();
  view.el('quick-filter-duplicates').click();
  await settle();
  assert.match(view.el('session-count').text(), /找到 2 组重复标题（共 5 个会话）/);
  const expand = descendants(view.el('sessions')).find(
    (item) =>
      item.tagName === 'button' && item.getAttribute('aria-label')?.includes('展开重复组 B'),
  );
  assert(expand, 'duplicate group expand button exists');
  expand.click();
  await settle();
  const checkbox = descendants(view.el('sessions')).find(
    (item) => item.tagName === 'input' && item.getAttribute('aria-label')?.includes('b-old1'),
  );
  assert(checkbox, 'duplicate row checkbox exists');
  checkbox.checked = true;
  checkbox.fire('change');
  view.el('delete-sessions').click();
  await settle();
  view.el('confirm-modal-ok').click();
  await settle();
  assert.match(view.el('session-count').text(), /找到 2 组重复标题（共 4 个会话）/);
  view.resolveDelete();
  await settle();
});

test('duplicate-title all-older Loom-only pending delete uses global counts across pages', async () => {
  const piRow = (key: string, sessionId: string, updated: string) => ({
    ...row(key, sessionId, 1, updated),
    sourceId: `src-${sessionId}`,
    source: piSource(sessionId),
  });
  const groupA = {
    groupKey: 'a',
    title: 'A',
    count: 3,
    totalRequests: 3,
    totalTokens: 300,
    totalCost: 0,
    costCovered: 0,
    latestUpdated: '2026-01-03T00:00:00Z',
    rows: [
      piRow('a-new', 'a-new', '2026-01-03T00:00:00Z'),
      piRow('a-old', 'a-old', '2026-01-02T00:00:00Z'),
      row('a-loom', 'a-loom', 1, '2026-01-01T00:00:00Z'),
    ],
  };
  const groupB = {
    groupKey: 'b',
    title: 'B',
    count: 3,
    totalRequests: 3,
    totalTokens: 300,
    totalCost: 0,
    costCovered: 0,
    latestUpdated: '2026-01-03T00:00:00Z',
    rows: [
      piRow('b-new', 'b-new', '2026-01-03T00:00:00Z'),
      piRow('b-old', 'b-old', '2026-01-02T00:00:00Z'),
      row('b-loom', 'b-loom', 1, '2026-01-01T00:00:00Z'),
    ],
  };
  const view = await page({
    holdDelete: true,
    summary: (params) => {
      if (params.get('filter') === 'duplicates') {
        return summaryPage([...groupA.rows, ...groupB.rows], {
          total: 21,
          activeTotal: 21,
          duplicateGroupTotal: 21,
          duplicateSessionTotal: 63,
          olderDuplicateTotal: 42,
          olderDuplicatePiTotal: 21,
          olderDuplicateLoomTotal: 21,
          selectableTotal: 63,
          selectablePiTotal: 42,
          selectableLoomTotal: 21,
          groups: [groupA, groupB],
        });
      }
      return summaryPage([...groupA.rows, ...groupB.rows], {
        total: 63,
        activeTotal: 63,
        selectableTotal: 63,
        selectablePiTotal: 42,
        selectableLoomTotal: 21,
      });
    },
  });
  await settle();
  view.el('quick-filter-duplicates').click();
  await settle();
  assert.match(view.el('session-count').text(), /找到 21 组重复标题（共 63 个会话）/);
  view.el('select-older-duplicates').click();
  await settle();
  view.el('delete-sessions').click();
  await settle();
  const piOption = descendants(view.el('confirm-modal-options')).find(
    (item) => item.tagName === 'input' && item.value === 'pi',
  );
  assert(piOption, 'Pi history option exists');
  piOption.checked = false;
  piOption.fire('change');
  await settle();
  view.el('confirm-modal-ok').click();
  await settle();
  view.el('confirm-modal-ok').click();
  await settle();
  assert.match(view.el('session-count').text(), /找到 21 组重复标题（共 42 个会话）/);
  assert.match(view.el('home-view-trash').textContent, /回收站 \(21\)/);
  view.resolveDelete();
  await settle();
});

test('duplicate-title page pending delete that collapses the only group disables selection', async () => {
  const groupA = {
    groupKey: 'a',
    title: 'A',
    count: 2,
    totalRequests: 2,
    totalTokens: 100,
    totalCost: 0,
    costCovered: 0,
    latestUpdated: '2026-01-03T00:00:00Z',
    rows: [
      row('a-new', 'a-new', 1, '2026-01-03T00:00:00Z'),
      row('a-old', 'a-old', 1, '2026-01-01T00:00:00Z'),
    ],
  };
  const view = await page({
    holdDelete: true,
    summary: (params) => {
      if (params.get('filter') === 'duplicates') {
        return summaryPage(groupA.rows, {
          total: 1,
          activeTotal: 1,
          duplicateGroupTotal: 1,
          duplicateSessionTotal: 2,
          olderDuplicateTotal: 1,
          olderDuplicateLoomTotal: 1,
          selectableTotal: 2,
          selectableLoomTotal: 2,
          groups: [groupA],
        });
      }
      return summaryPage(groupA.rows, {
        total: 2,
        activeTotal: 2,
        selectableTotal: 2,
        selectableLoomTotal: 2,
      });
    },
  });
  await settle();
  view.el('quick-filter-duplicates').click();
  await settle();
  const expand = descendants(view.el('sessions')).find(
    (item) =>
      item.tagName === 'button' && item.getAttribute('aria-label')?.includes('展开重复组 A'),
  );
  assert(expand, 'duplicate group expand button exists');
  expand.click();
  await settle();
  const checkbox = descendants(view.el('sessions')).find(
    (item) => item.tagName === 'input' && item.getAttribute('aria-label')?.includes('a-old'),
  );
  assert(checkbox, 'duplicate row checkbox exists');
  checkbox.checked = true;
  checkbox.fire('change');
  view.el('delete-sessions').click();
  await settle();
  view.el('confirm-modal-ok').click();
  await settle();
  assert.match(view.el('session-count').text(), /找到 0 组重复标题（共 0 个会话）/);
  const selectAll = view.el('select-all-sessions') as unknown as HTMLInputElement;
  assert.equal(selectAll.disabled, true);
  assert.doesNotMatch(selectAll.title, /全部匹配 \(1\)/);
  assert.equal(view.el('delete-sessions').hidden, true);
  view.resolveDelete();
  await settle();
});

test('duplicate-title cross-page Loom-only pending delete accounts for collapsed groups', async () => {
  const piRow = (key: string, sessionId: string, updated: string) => ({
    ...row(key, sessionId, 1, updated),
    sourceId: `src-${sessionId}`,
    source: piSource(sessionId),
  });
  const groupA = {
    groupKey: 'a',
    title: 'A',
    count: 3,
    totalRequests: 3,
    totalTokens: 300,
    totalCost: 0,
    costCovered: 0,
    latestUpdated: '2026-01-03T00:00:00Z',
    rows: [
      piRow('a-new', 'a-new', '2026-01-03T00:00:00Z'),
      piRow('a-old', 'a-old', '2026-01-02T00:00:00Z'),
      row('a-loom', 'a-loom', 1, '2026-01-01T00:00:00Z'),
    ],
  };
  const groupB = {
    groupKey: 'b',
    title: 'B',
    count: 2,
    totalRequests: 2,
    totalTokens: 200,
    totalCost: 0,
    costCovered: 0,
    latestUpdated: '2026-01-03T00:00:00Z',
    rows: [
      piRow('b-new', 'b-new', '2026-01-03T00:00:00Z'),
      row('b-loom', 'b-loom', 1, '2026-01-01T00:00:00Z'),
    ],
  };
  const view = await page({
    holdDelete: true,
    summary: (params) => {
      if (params.get('filter') === 'duplicates') {
        return summaryPage([...groupA.rows, ...groupB.rows], {
          total: 21,
          activeTotal: 21,
          duplicateGroupTotal: 21,
          duplicateSessionTotal: 62,
          olderDuplicateTotal: 41,
          olderDuplicatePiTotal: 20,
          olderDuplicateLoomTotal: 21,
          olderDuplicatePiOnlyGroupTotal: 0,
          olderDuplicatePiOnlyNewestPiTotal: 0,
          olderDuplicateLoomOnlyGroupTotal: 1,
          olderDuplicateLoomOnlyNewestPiTotal: 1,
          selectableTotal: 62,
          selectablePiTotal: 41,
          selectableLoomTotal: 21,
          groups: [groupA, groupB],
        });
      }
      return summaryPage([...groupA.rows, ...groupB.rows], {
        total: 62,
        activeTotal: 62,
        selectableTotal: 62,
        selectablePiTotal: 41,
        selectableLoomTotal: 21,
      });
    },
  });
  await settle();
  view.el('quick-filter-duplicates').click();
  await settle();
  assert.match(view.el('session-count').text(), /找到 21 组重复标题（共 62 个会话）/);
  view.el('select-older-duplicates').click();
  await settle();
  view.el('delete-sessions').click();
  await settle();
  const piOption = descendants(view.el('confirm-modal-options')).find(
    (item) => item.tagName === 'input' && item.value === 'pi',
  );
  assert(piOption, 'Pi history option exists');
  piOption.checked = false;
  piOption.fire('change');
  await settle();
  view.el('confirm-modal-ok').click();
  await settle();
  view.el('confirm-modal-ok').click();
  await settle();
  assert.match(view.el('session-count').text(), /找到 20 组重复标题（共 40 个会话）/);
  assert.match(view.el('home-view-trash').textContent, /回收站 \(21\)/);
  const selectAll = view.el('select-all-sessions') as unknown as HTMLInputElement;
  assert.equal(selectAll.disabled, false);
  assert.doesNotMatch(selectAll.title, /全部匹配/);
  view.resolveDelete();
  await settle();
});

test('switching to pi history clears the chart dot selection', async () => {
  const view = await page({
    search: '?session=s1',
    records: [requestRecord('r1', 's1'), requestRecord('r2', 's1')],
    sources: [piSource('s1')],
  });
  await settle();
  view.el('conversation').click();
  await settle();
  const dots = descendants(view.el('cache-chart')).filter((item) => item.dataset.id);
  const selectedDot = dots.find((item) => item.getAttribute('aria-pressed') === 'true');
  assert(selectedDot, 'selected request dot exists');
  const selectedId = selectedDot.dataset.id;
  assert.equal(selectedDot.getAttribute('r'), '5');
  const history = buttonByText(view.el('pi-context-bar'), '查看 pi 历史');
  assert(history, 'history switch button exists');
  history.click();
  await settle();
  const afterDots = descendants(view.el('cache-chart')).filter((item) => item.dataset.id);
  const afterSelected = afterDots.find((item) => item.dataset.id === selectedId);
  assert(afterSelected, 'chart dot still exists after switching to history');
  assert.equal(
    afterDots.some((item) => item.getAttribute('aria-pressed') === 'true'),
    false,
  );
  assert.notEqual(afterSelected.getAttribute('r'), '5');
});

test('edit mode disables chart navigation controls and dots', async () => {
  const view = await page({
    search: '?session=s1',
    records: [requestRecord('r1', 's1'), requestRecord('r2', 's1')],
    sources: [piSource('s1')],
  });
  await settle();
  view.el('conversation').click();
  await settle();
  const prev = buttonByText(view.el('cache-chart'), '上一条请求');
  const next = buttonByText(view.el('cache-chart'), '下一条请求');
  assert(prev && next, 'request navigation buttons exist');
  assert.equal(prev.disabled && next.disabled, false);
  view.el('pi-current').click();
  await settle();
  const prevAfter = buttonByText(view.el('cache-chart'), '上一条请求');
  const nextAfter = buttonByText(view.el('cache-chart'), '下一条请求');
  assert(prevAfter && nextAfter, 'request navigation buttons still exist in edit mode');
  assert.equal(prevAfter.disabled, true);
  assert.equal(nextAfter.disabled, true);
  for (const dot of descendants(view.el('cache-chart')).filter((item) => item.dataset.id)) {
    assert.equal(dot.getAttribute('aria-disabled'), 'true');
    assert.equal(dot.getAttribute('tabindex'), '-1');
    assert.equal(dot.listeners.click, undefined);
  }
});

test('jumping from a chart history dot clears the previous proxy request dot highlight', async () => {
  const src = piSource('s1');
  const view = await page({
    search: '?session=s1',
    records: [requestRecord('r1', 's1')],
    sources: [src],
    piSessionDetail: {
      source: src,
      projection: {
        path: [
          {
            id: 'h1',
            type: 'message',
            parentId: null,
            data: {
              timestamp: '2026-12-20T00:00:00Z',
              message: {
                role: 'assistant',
                model: 'claude-3-7-sonnet',
                usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 20 },
              },
            },
          },
        ],
        messages: [{ role: 'assistant', content: 'hist reply' }],
        projectedEntries: [],
      },
      leaves: [{ id: 'h1', timestamp: '2026-12-20T00:00:00Z', label: 'h1' }],
      selectedLeaf: 'h1',
    },
  });
  await settle();
  view.el('conversation').click();
  await settle();
  const dots = descendants(view.el('cache-chart')).filter((item) => item.dataset.id);
  const proxyDot = dots.find((item) => item.dataset.id === 'r1');
  const historyDot = dots.find((item) => item.dataset.id === 'h1');
  assert(proxyDot && historyDot, 'both proxy and history dots exist on chart');
  assert.equal(proxyDot.getAttribute('aria-pressed'), 'true');
  assert.equal(proxyDot.getAttribute('r'), '5');
  historyDot.fire('dblclick');
  await settle();
  const afterDots = descendants(view.el('cache-chart')).filter((item) => item.dataset.id);
  const afterProxy = afterDots.find((item) => item.dataset.id === 'r1');
  assert(afterProxy, 'proxy dot still exists');
  assert.equal(
    afterDots.some((item) => item.getAttribute('aria-pressed') === 'true'),
    false,
  );
  assert.notEqual(afterProxy.getAttribute('r'), '5');
});

test('optimistic delete uses rendered filter state when search changes while confirmation modal is open', async () => {
  const allRows = Array.from({ length: 25 }, (_, i) =>
    row(`s${i}`, `s${i}`, 1, `2026-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`),
  );
  const fooRows = [
    row('foo-1', 'foo-1', 1, '2026-02-01T00:00:00Z'),
    row('foo-2', 'foo-2', 1, '2026-02-02T00:00:00Z'),
  ];
  const view = await page({
    holdDelete: true,
    summary: (params) => {
      const q = params.get('q') ?? '';
      if (q === 'foo') {
        return summaryPage(fooRows, {
          total: 25,
          activeTotal: 25,
          selectableTotal: 25,
          selectableLoomTotal: 25,
          selectablePiTotal: 0,
        });
      }
      return summaryPage(allRows.slice(0, 20), {
        total: 120,
        activeTotal: 120,
        selectableTotal: 120,
        selectableLoomTotal: 120,
        selectablePiTotal: 0,
      });
    },
  });
  await settle();
  const search = view.el('session-search');
  search.value = 'foo';
  search.fire('input');
  view.tick();
  await settle();

  // Select all on page, then toggle again to select all matching for q=foo, and open confirm modal
  const selectAll = view.el('select-all-sessions') as unknown as Element;
  selectAll.checked = true;
  selectAll.fire('change');
  await settle();
  selectAll.checked = true;
  selectAll.fire('change');
  await settle();
  view.el('delete-sessions').click();
  await settle();

  // While confirm modal is open, search clears and the list refreshes to unfiltered 120 rows
  search.value = '';
  search.fire('input');
  view.tick();
  await settle();

  // Confirm delete of q=foo (2-step modal for allMatching): optimistic update must NOT wipe out the rendered unfiltered 120 rows
  view.el('confirm-modal-ok').click();
  await settle();
  view.el('confirm-modal-ok').click();
  await settle();
  assert.match(view.el('session-count').text(), /120/);
  assert.equal(view.deletePayloads.length, 1);
  assert.equal(view.deletePayloads[0]?.allMatching, true);
  assert.equal(view.deletePayloads[0]?.query, 'foo');
  view.resolveDelete();
  await settle();
});

test('selecting more than 100 sessions on a single duplicate page chunks delete requests to <= 100 items', async () => {
  const groups = Array.from({ length: 12 }, (_, g) => {
    const groupRows = Array.from({ length: 10 }, (_, r) =>
      row(`g${g}-r${r}`, `g${g}-r${r}`, 1, `2026-01-${String(r + 1).padStart(2, '0')}T00:00:00Z`),
    );
    return {
      key: `dup-${g}`,
      title: `Duplicate ${g}`,
      count: groupRows.length,
      totalRequests: groupRows.length,
      totalTokens: 100,
      totalCost: 0,
      costCovered: 0,
      latestUpdated: '2026-01-10T00:00:00Z',
      rows: groupRows,
    };
  });
  const view = await page({
    summary: (params) => {
      if (params.get('filter') === 'duplicates') {
        return summaryPage(
          groups.flatMap((g) => g.rows),
          {
            total: groups.length,
            activeTotal: 120,
            duplicateGroupTotal: groups.length,
            duplicateSessionTotal: 120,
            olderDuplicateTotal: 108,
            olderDuplicatePiTotal: 0,
            olderDuplicateLoomTotal: 108,
            selectableTotal: 120,
            selectablePiTotal: 0,
            selectableLoomTotal: 120,
            groups,
          },
        );
      }
      return summaryPage([row('s1', 's1', 1, '2026-01-01T00:00:00Z')]);
    },
  });
  await settle();
  view.el('quick-filter-duplicates').click();
  await settle();
  view.el('select-older-duplicates').click();
  await settle();
  view.el('delete-sessions').click();
  await settle();
  view.el('confirm-modal-ok').click();
  await settle();
  await settle();
  assert.equal(view.deletePayloads.length, 2);
  const firstBatch = view.deletePayloads[0]?.sessions as unknown[];
  const secondBatch = view.deletePayloads[1]?.sessions as unknown[];
  assert.equal(firstBatch.length, 100);
  assert.equal(secondBatch.length, 8);
});
