import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

// This harness runs the real page script with an in-memory DOM and a closed fake API.
// The fixtures assume the list contains PiSource fields and the detail includes
// leaves, selectedLeaf and a projection containing messages.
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
  attributes: Record<string, string> = {};
  listeners: Record<string, () => void> = {};
  classList = { toggle: () => {} };
  append(...children: Element[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: Element[]) {
    this.children = children;
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  addEventListener(name: string, listener: () => void) {
    this.listeners[name] = listener;
  }
  querySelectorAll() {
    return this.children;
  }
  text(): string {
    return this.textContent + this.children.map((child) => child.text()).join('');
  }
}
const source = stripTypeScriptTypes(
  await readFile(new URL('../web/app.ts', import.meta.url), 'utf8'),
);
const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
const staticElements = new Map(
  [...html.matchAll(/<([\w-]+)\b[^>]*\bid="([^"]+)"[^>]*>([^<]*)/g)].map((match) => [
    match[2] ?? '',
    { tagName: match[1] ?? '', textContent: (match[3] ?? '').trim() },
  ]),
);
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const piSource = {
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
  response: { complete: true, messages: [], usage: null },
  usage: { prompt_tokens: 10, completion_tokens: 5, cached_tokens: 5 },
};
const detail = {
  source: piSource,
  leaves: ['branch-a', 'branch-b'],
  selectedLeaf: 'branch-b',
  projection: {
    messages: [{ role: 'assistant', content: '历史分支 B', usage: { input: 999999 } }],
    diagnostics: [],
  },
};
async function page(search = '', records: unknown[] = [request]) {
  const elements = new Map<string, Element>();
  const el = (id: string) => {
    let item = elements.get(id);
    if (!item) {
      item = Object.assign(new Element(), staticElements.get(id));
      elements.set(id, item);
    }
    return item;
  };
  let sessions = [piSource];
  let sync = { phase: 'idle', completed: 1, failed: 0, error: null as string | null };
  let projection = detail;
  let poll: (() => void) | undefined;
  let confirmation = true;
  const prompts: string[] = [];
  const navigations: string[] = [];
  const calls: { path: string; method: string; body?: string }[] = [];
  const document = {
    title: '',
    getElementById: el,
    createElement: (tag: string) => Object.assign(new Element(), { tagName: tag }),
    createElementNS: (_ns: string, tag: string) => Object.assign(new Element(), { tagName: tag }),
  };
  runInNewContext(source, {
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
    document,
    setTimeout: (callback: () => void) => {
      poll = callback;
    },
    confirm: (message: string) => {
      prompts.push(message);
      return confirmation;
    },
    fetch: async (path: string, options?: { method?: string; body?: string }) => {
      const method = options?.method ?? 'GET';
      calls.push({ path, method, ...(options?.body === undefined ? {} : { body: options.body }) });
      if (path === '/api/requests') return Response.json(records);
      if (path === '/api/status') return Response.json({ warnings: [] });
      if (path === '/api/requests/request-1') return Response.json(request);
      if (path === '/api/pi/sessions' && method === 'GET') return Response.json(sessions);
      if (path === '/api/pi/sync' && method === 'GET') return Response.json(sync);
      if (path === '/api/pi/sync' && method === 'POST') return Response.json({});
      if (path.startsWith(`/api/pi/sessions/${encodeURIComponent(piSource.id)}`)) {
        if (method === 'POST') {
          if (path.endsWith('/delete-missing')) {
            sessions = [];
            records = [];
          }
          return Response.json({});
        }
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
  });
  await tick();
  return {
    el,
    elements,
    calls,
    prompts,
    navigations,
    setConfirmation: (next: boolean) => {
      confirmation = next;
    },
    setSessions: (next: typeof sessions) => {
      sessions = next;
    },
    setSync: (next: typeof sync) => {
      sync = next;
    },
    setProjection: (next: typeof projection) => {
      projection = next;
    },
    poll: async () => {
      assert(poll);
      poll();
      await tick();
    },
  };
}
function dots(element: Element): number {
  return element.children.reduce(
    (n, child) => n + Number(child.tagName === 'circle') + dots(child),
    0,
  );
}

test('pure pi history is listed without manufacturing proxy requests or usage', async () => {
  const view = await page('', []);
  assert.match(view.el('sessions').text(), /session/);
  assert.match(view.el('home-overview').text(), /0 次请求/);
  assert.doesNotMatch(view.el('home-overview').text(), /999,?999/);
  assert.equal(view.calls.filter((call) => call.path.startsWith('/api/requests/')).length, 0);
});

test('pi history never changes actual request count, usage or chart', async () => {
  const view = await page('?session=session');
  const visible = [...view.elements.values()].map((element) => element.text()).join(' ');
  assert.match(visible, /历史分支 B/);
  assert.match(view.el('session-overview').text(), /共 1 次请求/);
  assert.match(view.el('session-overview').text(), /输入 token10/);
  assert.doesNotMatch(view.el('session-overview').text(), /999,?999/);
  assert.equal(dots(view.el('cache-chart')), 1);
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
  const view = await page('?session=session');
  const selector = descendants(view.elements.values()).find(
    (element) => element.tagName === 'select',
  );
  assert(selector, 'branch selector is missing');
  selector.value = 'branch-a';
  assert(selector.listeners.change, 'branch selector cannot be changed');
  selector.listeners.change();
  await tick();
  assert(
    view.calls.some(
      (call) => call.path === `/api/pi/sessions/${encodeURIComponent(piSource.id)}?leaf=branch-a`,
    ),
  );
  const text = descendants(view.elements.values())
    .map((element) => element.text())
    .join(' ');
  assert.match(text, /历史分支 A/);
  assert.doesNotMatch(text, /历史分支 B/);
});

test('manual sync and retry send the requested mode', async () => {
  const view = await page();
  const buttons = descendants(view.elements.values()).filter(
    (element) => element.tagName === 'button',
  );
  const sync = buttons.find((button) => /立即同步/.test(button.text()));
  const retry = buttons.find((button) => /重试/.test(button.text()));
  assert(sync?.listeners.click, 'sync button is missing');
  assert(retry?.listeners.click, 'retry button is missing');
  sync.listeners.click();
  await tick();
  retry.listeners.click();
  await tick();
  const modes = view.calls
    .filter((call) => call.path === '/api/pi/sync' && call.method === 'POST')
    .map((call) => JSON.parse(call.body ?? '{}').mode);
  assert.deepEqual(modes, ['all', 'failed']);
});

test('conflicting sources stay separate from uncertain proxy requests', async () => {
  const view = await page(`?session=session&source=${encodeURIComponent(piSource.id)}`);
  view.setSessions([piSource, { ...piSource, id: 'other-source', path: '/fake/other.jsonl' }]);
  await view.poll();
  assert.match(view.el('pi-history').text(), /冲突/);
  assert.match(view.el('session-overview').text(), /共 0 次请求/);
  assert.doesNotMatch(view.el('request-list').text(), /未知模型/);
});

test('missing source deletion explains its scope and requires confirmation', async () => {
  const view = await page('?session=session');
  view.setSessions([{ ...piSource, status: 'missing' }]);
  await view.poll();
  const button = descendants(view.elements.values()).find(
    (item) => item.tagName === 'button' && /确认清理/.test(item.text()),
  );
  assert(button?.listeners.click);
  view.setConfirmation(false);
  button.listeners.click();
  await tick();
  assert.match(view.prompts[0] ?? '', /导入历史.*实际请求.*pi 源文件/);
  assert(!view.calls.some((call) => call.path.endsWith('/delete-missing')));
  view.setConfirmation(true);
  button.listeners.click();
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
  const restore = descendants(view.elements.values()).find(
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
