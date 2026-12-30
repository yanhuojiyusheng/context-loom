import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reconcileSessionRecords, sumSessionCosts } from '../src/cost-summary.ts';
import type { PiSource, Summary } from '../web/types.ts';
import { loadWebAppSource, runWebApp } from './load-web-app.ts';

async function loadCharts(): Promise<typeof import('../web/charts.ts')> {
  const source = await loadWebAppSource(new URL('../web/charts.ts', import.meta.url));
  const sandbox: Record<string, unknown> = {
    AbortSignal,
    AbortController,
    URLSearchParams,
    document: {
      getElementById: () => ({}),
      createElement: () => ({}),
      createElementNS: () => ({}),
      visibilityState: 'visible',
    },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  };
  runWebApp(`${source}\nglobalThis.__charts = __exports;`, sandbox);
  return sandbox.__charts as typeof import('../web/charts.ts');
}

test('web chart collapses exact complete pi-offline/pi-history pairs in either order', async () => {
  const charts = await loadCharts();
  const base = {
    sessionId: '[REDACTED]',
    createdAt: '2026-11-14T00:00:10Z',
    complete: true,
    responseId: 'reply-1',
    branchId: 'user',
    model: 'deepseek-chat',
    usage: { prompt_tokens: 135, cached_tokens: 30, completion_tokens: 20 },
  };
  const history: Summary[] = [
    {
      ...base,
      id: 'history-1',
      history: true,
      historyParentId: 'user',
      cost: { amount: 9 },
    },
  ];
  for (const offlineCost of [5, 1]) {
    const offline: Summary = {
      ...base,
      id: 'a-off',
      source: 'pi-offline',
      cost: { amount: offlineCost },
    };
    const imported: Summary = {
      ...base,
      id: 'z-imp',
      source: 'pi-history',
      cost: { amount: offlineCost === 5 ? 1 : 5 },
    };
    for (const actual of [
      [offline, imported],
      [imported, offline],
    ]) {
      for (const historyItems of [history, []]) {
        const merged = charts.mergeCostRecords(actual, historyItems);
        assert.equal(merged.length, 1);
        const mergedRecord = merged[0];
        assert.ok(mergedRecord);
        assert.equal(mergedRecord.source, 'pi-offline');
        assert.deepEqual(mergedRecord.cost, { amount: offlineCost });
        const stats = charts.summaryCacheStats(mergedRecord);
        assert.equal(stats.input, 135);
        assert.equal(stats.output, 20);
        assert.equal(stats.cached, 30);
      }
      const backend = reconcileSessionRecords(history, actual);
      assert.equal(backend.length, 1);
      assert.deepEqual(backend[0]?.cost, { amount: offlineCost });
      assert.deepEqual(sumSessionCosts(history, actual), {
        amount: offlineCost,
        covered: 1,
        count: 1,
      });
    }
  }
  assert.equal(
    charts.mergeCostRecords(
      [
        { ...base, id: 'offline', source: 'pi-offline', cost: { amount: 1 } },
        { ...base, id: 'incomplete', source: 'pi-history', complete: false, cost: { amount: 1 } },
      ],
      [],
    ).length,
    2,
  );
  assert.equal(
    charts.mergeCostRecords(
      [
        { ...base, id: 'offline', source: 'pi-offline', cost: { amount: 1 } },
        { ...base, id: 'branch', source: 'pi-history', branchId: 'other', cost: { amount: 1 } },
      ],
      [],
    ).length,
    2,
  );
});

test('web chart preserves independent non-Pi complete replies and pi-history duplicates', async () => {
  const charts = await loadCharts();
  const proxy: Summary[] = [
    {
      id: 'proxy-1',
      sessionId: '[REDACTED]',
      createdAt: '2026-11-14T00:00:10Z',
      complete: true,
      responseId: 'chatcmpl-1',
      branchId: null,
      cost: { amount: 1 },
    },
    {
      id: 'proxy-2',
      sessionId: '[REDACTED]',
      createdAt: '2026-11-14T00:00:11Z',
      complete: true,
      responseId: 'chatcmpl-1',
      branchId: null,
      cost: { amount: 1 },
    },
  ];
  assert.equal(charts.mergeCostRecords(proxy, []).length, 2);
  assert.equal(reconcileSessionRecords([], proxy).length, 2);
  const twoHistory: Summary[] = [
    {
      id: 'h1',
      sessionId: '[REDACTED]',
      createdAt: '2026-11-14T00:00:10Z',
      complete: true,
      responseId: 'reply-1',
      branchId: 'user',
      source: 'pi-history',
    },
    {
      id: 'h2',
      sessionId: '[REDACTED]',
      createdAt: '2026-11-14T00:00:11Z',
      complete: true,
      responseId: 'reply-1',
      branchId: 'user',
      source: 'pi-history',
    },
  ];
  assert.equal(charts.mergeCostRecords(twoHistory, []).length, 2);
  assert.equal(reconcileSessionRecords([], twoHistory).length, 2);
});

test('web chart pairs missing responseId offline/history copies with matching tokens and time', async () => {
  const charts = await loadCharts();
  const base = {
    sessionId: '[REDACTED]',
    complete: true,
    branchId: 'u1',
    createdAt: '2026-11-14T00:00:10Z',
    model: 'deepseek-chat',
    provider: 'deepseek',
    usage: { prompt_tokens: 100, cached_tokens: 20, completion_tokens: 5 },
  };
  const offline = {
    ...base,
    id: 'off',
    source: 'pi-offline',
    cost: { amount: 3 },
  } as unknown as Summary;
  const imported = {
    ...base,
    id: 'imp',
    source: 'pi-history',
    createdAt: '2026-11-14T00:00:11Z',
    cost: { amount: 1 },
  } as unknown as Summary;
  for (const actual of [
    [offline, imported],
    [imported, offline],
  ]) {
    const merged = charts.mergeCostRecords(actual, []);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]?.source, 'pi-offline');
    assert.deepEqual(merged[0]?.cost, { amount: 3 });
    const backend = reconcileSessionRecords([], actual);
    assert.equal(backend.length, 1);
    assert.equal(backend[0]?.source, 'pi-offline');
    assert.deepEqual(backend[0]?.cost, { amount: 3 });
  }
  for (const conflict of [
    { ...imported, responseId: 'other' },
    { ...offline, responseId: 'known' },
    { ...imported, model: 'other-model' },
    { ...imported, provider: 'openrouter' },
    { ...imported, createdAt: '2026-11-14T00:00:09Z' },
    { ...imported, createdAt: 'bad' },
    { ...imported, complete: false },
    { ...imported, branchId: 'u2' },
    { ...imported, createdAt: undefined },
  ] as unknown as Summary[]) {
    assert.equal(charts.mergeCostRecords([offline, conflict], []).length, 2);
    assert.equal(reconcileSessionRecords([], [offline, conflict]).length, 2);
  }
  const emptyOffline = { ...offline, responseId: '' } as unknown as Summary;
  const emptyImported = { ...imported, responseId: '' } as unknown as Summary;
  for (const actual of [
    [emptyOffline, emptyImported],
    [emptyImported, emptyOffline],
  ]) {
    const merged = charts.mergeCostRecords(actual, []);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]?.source, 'pi-offline');
    assert.equal(reconcileSessionRecords([], actual).length, 1);
  }
  for (const conflict of [
    { ...emptyImported, createdAt: '2026-11-14T00:00:09Z' },
    { ...emptyImported, model: 'other-model' },
    { ...emptyImported, provider: 'openrouter' },
    { ...emptyImported, createdAt: 'bad' },
    { ...emptyImported, createdAt: undefined },
    { ...emptyImported, complete: false },
    { ...emptyImported, branchId: 'u2' },
  ] as unknown as Summary[]) {
    assert.equal(charts.mergeCostRecords([emptyOffline, conflict], []).length, 2);
    assert.equal(reconcileSessionRecords([], [emptyOffline, conflict]).length, 2);
  }
  const secondOffline = { ...offline, id: 'off-2' };
  assert.equal(charts.mergeCostRecords([offline, secondOffline, imported], []).length, 3);
  assert.equal(reconcileSessionRecords([], [offline, secondOffline, imported]).length, 3);
});

test('web chart allows missing responseId routing/response model aliases without pricing provider fallback', async () => {
  const charts = await loadCharts();
  const usage = { prompt_tokens: 100, cached_tokens: 20, completion_tokens: 5 };
  const offline = {
    sessionId: '[REDACTED]',
    complete: true,
    branchId: 'u1',
    createdAt: '2026-11-14T00:00:10Z',
    model: 'workbuddy/deepseek-v4.1-flash',
    responseModel: 'deepseek/deepseek-v4.1-flash',
    usage,
    id: 'off',
    source: 'pi-offline',
    cost: { amount: 3, provider: 'deepseek' },
  } as unknown as Summary;
  const imported = {
    sessionId: '[REDACTED]',
    complete: true,
    branchId: 'u1',
    createdAt: '2026-11-14T00:00:11Z',
    provider: 'workbuddy',
    responseModel: 'workbuddy/deepseek-v4.1-flash',
    usage,
    id: 'imp',
    source: 'pi-history',
    cost: { amount: 1 },
  } as unknown as Summary;
  for (const actual of [
    [offline, imported],
    [imported, offline],
  ]) {
    assert.equal(charts.mergeCostRecords(actual, []).length, 1);
    assert.equal(charts.mergeCostRecords(actual, [])[0]?.source, 'pi-offline');
    assert.equal(reconcileSessionRecords([], actual).length, 1);
  }
  const independent = {
    ...imported,
    id: 'imp-2',
    responseModel: 'other/model',
    provider: undefined,
  } as unknown as Summary;
  assert.equal(charts.mergeCostRecords([offline, independent], []).length, 2);
  assert.equal(reconcileSessionRecords([], [offline, independent]).length, 2);
  const providerConflict = {
    ...offline,
    id: 'off-2',
    provider: 'openrouter',
  } as unknown as Summary;
  assert.equal(charts.mergeCostRecords([providerConflict, imported], []).length, 2);
  assert.equal(reconcileSessionRecords([], [providerConflict, imported]).length, 2);
});

class ChartElement {
  textContent = '';
  className = '';
  tagName = '';
  id = '';
  title = '';
  hidden = false;
  disabled = false;
  checked = false;
  type = '';
  value = '';
  clientWidth = 800;
  scrollTop = 0;
  scrollLeft = 0;
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attributes: Record<string, string> = {};
  children: ChartElement[] = [];
  listeners: Record<string, (event?: unknown) => void> = {};
  append(...children: Array<ChartElement | string>) {
    for (const child of children) {
      if (typeof child === 'string') {
        const text = new ChartElement();
        text.textContent = child;
        this.children.push(text);
      } else this.children.push(child);
    }
  }
  replaceChildren(...children: Array<ChartElement | string>) {
    this.children = [];
    this.append(...children);
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }
  addEventListener(name: string, listener: (event?: unknown) => void) {
    this.listeners[name] = listener;
  }
  removeEventListener() {}
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };
  }
  querySelectorAll() {
    return [] as ChartElement[];
  }
  text(): string {
    return this.textContent + this.children.map((child) => child.text()).join('');
  }
}

async function loadRenderedCharts(): Promise<{
  charts: typeof import('../web/charts.ts');
  elements: Map<string, ChartElement>;
  requested: string[];
}> {
  const source = await loadWebAppSource(new URL('../web/charts.ts', import.meta.url));
  const elements = new Map<string, ChartElement>();
  const requested: string[] = [];
  const element = (id: string) => {
    let item = elements.get(id);
    if (!item) {
      item = new ChartElement();
      item.id = id;
      elements.set(id, item);
    }
    return item;
  };
  const sandbox: Record<string, unknown> = {
    AbortSignal,
    AbortController,
    URLSearchParams,
    document: {
      getElementById: element,
      createElement: (tag = 'div') => Object.assign(new ChartElement(), { tagName: tag }),
      createElementNS: (_ns: string, tag: string) =>
        Object.assign(new ChartElement(), { tagName: tag }),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    window: { innerWidth: 1200, innerHeight: 800, addEventListener: () => {} },
    fetch: async (path: string) => {
      requested.push(path);
      return {
        ok: true,
        json: async () => ({
          response: { usage: { prompt_tokens: 135, cached_tokens: 30, completion_tokens: 20 } },
        }),
      };
    },
  };
  runWebApp(`${source}\nglobalThis.__charts = __exports;`, sandbox);
  return { charts: sandbox.__charts as typeof import('../web/charts.ts'), elements, requested };
}

test('session overview and charts count paired Pi replies once without adding history', async () => {
  const { charts, elements, requested } = await loadRenderedCharts();
  const base = {
    sessionId: '[REDACTED]',
    createdAt: '2026-11-14T00:00:10Z',
    complete: true,
    responseId: 'reply-paired',
    branchId: 'user',
    model: 'deepseek-chat',
  };
  const offline: Summary = {
    ...base,
    id: 'offline',
    source: 'pi-offline',
    cost: { amount: 5 },
  };
  const imported: Summary = {
    ...base,
    id: 'imported',
    source: 'pi-history',
    cost: { amount: 1 },
  };
  const unmatchedHistory: Summary = {
    ...base,
    id: 'old-history',
    responseId: 'reply-old',
    createdAt: '2026-11-13T00:00:00Z',
    history: true,
    historyParentId: 'parent-old',
    source: 'pi-history',
    cost: { amount: 2 },
  };
  const piSource = { id: 'source-1', hidden: false } as unknown as PiSource;
  charts.chartEnv.getSessionContext = () => ({
    sessionId: '[REDACTED]',
    selected: null,
    records: [offline, imported],
    piSource,
    piChart: { sourceId: 'source-1', items: [unmatchedHistory] },
    agentUsage: null,
    cwd: null,
    editing: false,
  });
  charts.renderChart(false);
  assert.match(elements.get('cache-chart')?.text() ?? '', /2 条记录（捕获 1 次）/);
  assert.match(elements.get('context-chart')?.text() ?? '', /2 条记录（捕获 1 次）/);
  assert.match(elements.get('session-overview')?.text() ?? '', /共 1 次请求/);
  await new Promise((resolve) => setImmediate(resolve));
  // Usage hydration still reads both original rows even though the pair counts once.
  assert.deepEqual(requested.sort(), ['/api/requests/imported', '/api/requests/offline']);
  assert.match(elements.get('cache-chart')?.text() ?? '', /2 条记录（捕获 1 次）/);
});

test('web chart pairs mixed missing, empty and known responseId copies once', async () => {
  const charts = await loadCharts();
  const base = {
    sessionId: 'mixed-response-id-session',
    complete: true,
    branchId: 'u1',
    createdAt: '2026-11-14T00:00:10Z',
    model: 'deepseek-chat',
    provider: 'deepseek',
    usage: { prompt_tokens: 100, cached_tokens: 20, completion_tokens: 5 },
  };
  const withId = <T extends Record<string, unknown>>(record: T, responseId: string | undefined) =>
    responseId === undefined ? record : { ...record, responseId };
  const offline = (responseId: string | undefined) =>
    withId(
      {
        ...base,
        id: 'off',
        source: 'pi-offline',
        createdAt: '2026-11-14T00:00:10Z',
        cost: { amount: 3 },
      },
      responseId,
    ) as unknown as Summary;
  const imported = (responseId: string | undefined) =>
    withId(
      {
        ...base,
        id: 'imp',
        source: 'pi-history',
        createdAt: '2026-11-14T00:00:11Z',
        cost: { amount: 1 },
      },
      responseId,
    ) as unknown as Summary;
  const history = (responseId: string | undefined) =>
    withId(
      {
        ...base,
        id: 'hist',
        history: true,
        historyParentId: 'u1',
        createdAt: '2026-11-14T00:00:12Z',
        cost: { amount: 1 },
      },
      responseId,
    ) as unknown as Summary;
  for (const offlineId of [undefined, '', 'R1']) {
    for (const importedId of [undefined, '', 'R1']) {
      for (const historyId of [undefined, '', 'R1']) {
        const actual = [offline(offlineId), imported(importedId)];
        const historyItems = [history(historyId)];
        const merged = charts.mergeCostRecords(actual, historyItems);
        assert.equal(
          merged.length,
          1,
          `forms offline=${String(offlineId)} imported=${String(importedId)} history=${String(historyId)}`,
        );
        assert.equal(merged[0]?.source, 'pi-offline');
        assert.deepEqual(merged[0]?.cost, { amount: 3 });
        assert.equal(reconcileSessionRecords(historyItems, actual).length, 1);
      }
    }
  }
  assert.equal(
    charts.mergeCostRecords([offline(undefined), offline('R1'), imported('R1')], [history('R1')])
      .length,
    4,
  );
  assert.equal(
    charts.mergeCostRecords(
      [offline(undefined), { ...imported('R1'), branchId: 'u2' } as unknown as Summary],
      [history('R1')],
    ).length,
    3,
  );
});
