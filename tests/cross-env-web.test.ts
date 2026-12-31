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
  remove() {}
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
  }
  removeEventListener(event: string, callback: (event?: unknown) => unknown) {
    this.listenerMap.set(
      event,
      (this.listenerMap.get(event) ?? []).filter((item) => item !== callback),
    );
  }
  click() {
    if (this.disabled) return;
    for (const listener of this.listenerMap.get('click') ?? []) listener({ target: this });
  }
  focus() {}
  blur() {}
  scrollIntoView() {}
  querySelectorAll() {
    return [];
  }
  querySelector() {
    return null;
  }
  closest() {
    return null;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 0, bottom: 0, width: 800, height: 600 };
  }
}

function descendants(root: Element): Element[] {
  const out: Element[] = [];
  const stack = [...root.children];
  while (stack.length) {
    const cur = stack.shift()!;
    out.push(cur);
    stack.unshift(...cur.children);
  }
  return out;
}

function findById(root: Element, id: string): Element | undefined {
  return descendants(root).find((node) => node.id === id);
}

const settle = async () => {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
};

test('Settings Cross-Environment panel detects on demand and toggles history and live capture', async () => {
  const elements = new Map<string, Element>();
  const el = (id: string) => {
    let found = elements.get(id);
    if (!found) {
      found = new Element();
      found.id = id;
      elements.set(id, found);
    }
    return found;
  };
  el('home').hidden = false;
  el('session-page').hidden = true;
  el('settings-page').hidden = true;

  const storage = new Map<string, string>();
  const fetchCalls: Array<{ path: string; method: string; body?: unknown }> = [];

  let historyEnabled = false;
  let liveConnected = false;

  const currentCrossEnvPayload = () => ({
    hostKind: 'wsl',
    hostDistro: 'Ubuntu',
    supported: true,
    detectedAt: '2026-12-31T00:00:00.000Z',
    environments: [
      {
        id: 'windows:alice',
        kind: 'windows',
        label: 'Windows (alice)',
        username: 'alice',
        homeDir: '/mnt/c/Users/alice',
        agents: [
          {
            id: 'codex',
            name: 'Codex',
            installed: true,
            configDir: '/mnt/c/Users/alice/.codex',
            sessionRoots: ['/mnt/c/Users/alice/.codex'],
            existingSessionRoots: ['/mnt/c/Users/alice/.codex'],
            canHistorySync: true,
            historySyncEnabled: historyEnabled,
            canLiveConnect: true,
            liveConnected,
            liveConnectionKind: liveConnected ? 'managed' : 'none',
          },
        ],
      },
    ],
  });

  const document = {
    documentElement: new Element(),
    body: new Element(),
    hidden: false,
    title: 'Context Loom',
    getElementById: (id: string) => el(id),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: (tag: string) => {
      const node = new Element();
      node.tagName = tag;
      return node;
    },
    createElementNS: (_ns: string, tag: string) => {
      const node = new Element();
      node.tagName = tag;
      return node;
    },
    createTextNode: (text: string) => {
      const node = new Element();
      node.textContent = text;
      return node;
    },
  };

  const windowObj = {
    location: { href: 'http://127.0.0.1:18900/', pathname: '/', search: '', hash: '' },
    history: { pushState: () => {}, replaceState: () => {} },
    innerHeight: 900,
    innerWidth: 1200,
    scrollY: 0,
    scrollTo: () => {},
    addEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
  };

  runInNewContext(await loadWebAppSource(), {
    window: windowObj,
    document,
    navigator: { language: 'en-US' },
    location: windowObj.location,
    history: windowObj.history,
    localStorage: windowObj.localStorage,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    Response,
    Headers,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: (cb: () => void) => cb(),
    console,
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      const parsedBody = init?.body ? JSON.parse(init.body) : undefined;
      fetchCalls.push({
        path: url,
        method,
        ...(parsedBody !== undefined ? { body: parsedBody } : {}),
      });

      if (url === '/api/settings') {
        return Response.json({
          settings: {
            edit: { defaultApplyMode: 'manual', toolPlaceholderTemplate: '' },
            pi: { writebackEnabled: false, writebackMode: 'export-branch' },
            crossEnv: {
              extraRoots: historyEnabled ? { codex: ['/mnt/c/Users/alice/.codex'] } : {},
            },
          },
          info: {
            dataDir: '/tmp/loom',
            piRoots: [],
            proxyBase: 'http://127.0.0.1:18900/proxy/',
          },
        });
      }
      if (url === '/api/agents') {
        return Response.json({ agents: [], detectedAt: '2026-12-31T00:00:00.000Z' });
      }
      if (url === '/api/settings/cross-env') {
        return Response.json(currentCrossEnvPayload());
      }
      if (url === '/api/settings/cross-env/toggle' && method === 'POST') {
        const req = parsedBody as { mode: 'history' | 'live'; enabled: boolean };
        if (req.mode === 'history') historyEnabled = req.enabled;
        if (req.mode === 'live') liveConnected = req.enabled;
        return Response.json({
          result: currentCrossEnvPayload(),
          settings: {
            edit: { defaultApplyMode: 'manual', toolPlaceholderTemplate: '' },
            pi: { writebackEnabled: false, writebackMode: 'export-branch' },
            crossEnv: {
              extraRoots: historyEnabled ? { codex: ['/mnt/c/Users/alice/.codex'] } : {},
            },
          },
          message: 'ok',
        });
      }
      if (url.startsWith('/api/home/overview')) {
        return Response.json({
          days: 30,
          buckets: [],
          generatedAt: '2026-12-31T00:00:00.000Z',
          stale: false,
          error: null,
        });
      }
      if (url === '/api/cost-totals/snapshot') return Response.json(null);
      if (url === '/api/cost-totals') return Response.json([]);
      if (url === '/api/status') return Response.json({ warnings: [] });
      if (url === '/api/pi/sync')
        return Response.json({ phase: 'idle', completed: 0, failed: 0, error: null });
      if (url.startsWith('/api/pi/sessions')) return Response.json({ sources: [], next: null });
      if (url.startsWith('/api/pi/current'))
        return Response.json({ state: 'offline', sessionId: null, instances: [] });
      if (url.startsWith('/api/home/sessions')) {
        return Response.json({
          format: 'summary',
          total: 0,
          activeTotal: 0,
          trashTotal: 0,
          rows: [],
          groups: [],
          workspaces: [],
          hidden: [],
          stale: false,
          pending: 0,
        });
      }
      return new Response(null, { status: 404 });
    },
  });

  await settle();
  // Open Settings page.
  el('settings-btn').click();
  await settle();
  await settle();

  // Opening Settings must NOT eagerly call /api/settings/cross-env.
  assert.equal(
    fetchCalls.some((c) => c.path === '/api/settings/cross-env'),
    false,
    'Opening Settings must not eagerly trigger cross-env detection',
  );

  const settingsPage = el('settings-page');
  const body = findById(settingsPage, 'settings-cross-env-body');
  assert.ok(body);
  assert.equal(body.hidden, true, 'Cross-Environment section should be collapsed by default');

  // Click Detect -> expands section and calls GET /api/settings/cross-env.
  const detectBtn = findById(settingsPage, 'setting-cross-env-detect');
  assert.ok(detectBtn);
  detectBtn.click();
  await settle();
  await settle();

  assert.equal(
    fetchCalls.filter((c) => c.path === '/api/settings/cross-env').length,
    1,
    'Clicking Detect should invoke GET /api/settings/cross-env once',
  );
  const bodyAfterDetect = findById(settingsPage, 'settings-cross-env-body');
  assert.ok(bodyAfterDetect);
  assert.equal(bodyAfterDetect.hidden, false);

  // Click Enable History on Windows Codex.
  const histBtn = findById(settingsPage, 'cross-env-history-windows_alice-codex');
  assert.ok(histBtn);
  histBtn.click();
  await settle();
  await settle();

  const histCall = fetchCalls.find(
    (c) =>
      c.path === '/api/settings/cross-env/toggle' &&
      (c.body as { mode?: string })?.mode === 'history',
  );
  assert.deepEqual(histCall?.body, {
    environmentId: 'windows:alice',
    agent: 'codex',
    mode: 'history',
    enabled: true,
  });

  // Click Connect Live on Windows Codex.
  const liveBtn = findById(settingsPage, 'cross-env-live-windows_alice-codex');
  assert.ok(liveBtn);
  liveBtn.click();
  await settle();
  await settle();

  const liveCall = fetchCalls.find(
    (c) =>
      c.path === '/api/settings/cross-env/toggle' && (c.body as { mode?: string })?.mode === 'live',
  );
  assert.deepEqual(liveCall?.body, {
    environmentId: 'windows:alice',
    agent: 'codex',
    mode: 'live',
    enabled: true,
  });
});

test('Home session list distinguishes Windows/WSL inside the Agent column pills and selector', async () => {
  const elements = new Map<string, Element>();
  const el = (id: string) => {
    let found = elements.get(id);
    if (!found) {
      found = new Element();
      found.id = id;
      elements.set(id, found);
    }
    return found;
  };
  el('home').hidden = false;
  el('session-page').hidden = true;
  el('settings-page').hidden = true;

  const storage = new Map<string, string>();
  const requestedUrls: string[] = [];

  const rows = [
    {
      key: 'session:win-1',
      sessionId: 'win-1',
      sourceId: null,
      conflict: false,
      cwd: 'C:\\Users\\alice\\app',
      sessionName: 'Windows Codex Session',
      firstUser: 'Windows Codex Session',
      question: null,
      client: 'codex',
      requests: 3,
      interrupted: 0,
      tokens: 1200,
      tokenCount: 3,
      model: 'gpt-5.3-codex',
      updated: '2026-12-31T02:00:00.000Z',
      cost: { amount: 0.01, covered: 3, count: 3 },
      env: 'windows',
    },
    {
      key: 'session:wsl-1',
      sessionId: 'wsl-1',
      sourceId: null,
      conflict: false,
      cwd: '/home/wxy/context-loom',
      sessionName: 'WSL Codex Session',
      firstUser: 'WSL Codex Session',
      question: null,
      client: 'codex',
      requests: 5,
      interrupted: 0,
      tokens: 2400,
      tokenCount: 5,
      model: 'gpt-5.3-codex',
      updated: '2026-12-31T01:00:00.000Z',
      cost: { amount: 0.02, covered: 5, count: 5 },
      env: 'wsl',
      envDistro: 'Ubuntu',
    },
  ];

  const document = {
    documentElement: new Element(),
    body: new Element(),
    hidden: false,
    title: 'Context Loom',
    getElementById: (id: string) => el(id),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: (tag: string) => {
      const node = new Element();
      node.tagName = tag;
      return node;
    },
    createElementNS: (_ns: string, tag: string) => {
      const node = new Element();
      node.tagName = tag;
      return node;
    },
    createTextNode: (text: string) => {
      const node = new Element();
      node.textContent = text;
      return node;
    },
  };

  const windowObj = {
    location: { href: 'http://127.0.0.1:18900/', pathname: '/', search: '', hash: '' },
    history: { pushState: () => {}, replaceState: () => {} },
    innerHeight: 900,
    innerWidth: 1200,
    scrollY: 0,
    scrollTo: () => {},
    addEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
  };

  runInNewContext(await loadWebAppSource(), {
    window: windowObj,
    document,
    navigator: { language: 'en-US' },
    location: windowObj.location,
    history: windowObj.history,
    localStorage: windowObj.localStorage,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    Response,
    Headers,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: (cb: () => void) => cb(),
    console,
    fetch: async (url: string) => {
      requestedUrls.push(url);
      if (url.startsWith('/api/home/sessions')) {
        const parsed = new URL(url, 'http://127.0.0.1:18900');
        const agentFilter = parsed.searchParams.get('agent');
        const envFilter = parsed.searchParams.get('env');
        const filteredRows = rows.filter(
          (r) => (!agentFilter || r.client === agentFilter) && (!envFilter || r.env === envFilter),
        );
        return Response.json({
          format: 'summary',
          total: filteredRows.length,
          activeTotal: filteredRows.length,
          trashTotal: 0,
          rows: filteredRows,
          groups: [],
          workspaces: [],
          availableAgents: ['codex'],
          availableEnvs: ['windows', 'wsl'],
          availableAgentEnvs: { codex: ['windows', 'wsl'] },
          hostEnv: 'wsl',
          hidden: [],
          stale: false,
          pending: 0,
        });
      }
      if (url.startsWith('/api/home/overview')) {
        return Response.json({
          days: 30,
          buckets: [],
          generatedAt: '2026-12-31T00:00:00.000Z',
          stale: false,
          error: null,
        });
      }
      if (url === '/api/cost-totals/snapshot') return Response.json(null);
      if (url === '/api/cost-totals') return Response.json([]);
      if (url === '/api/status') return Response.json({ warnings: [] });
      if (url === '/api/pi/sync')
        return Response.json({ phase: 'idle', completed: 0, failed: 0, error: null });
      if (url.startsWith('/api/pi/sessions')) return Response.json({ sources: [], next: null });
      if (url.startsWith('/api/pi/current'))
        return Response.json({ state: 'offline', sessionId: null, instances: [] });
      return new Response(null, { status: 404 });
    },
  });

  await settle();
  await settle();

  // Agent column selector includes system variants directly (no separate toolbar env dropdown).
  const agentSelect = el('session-agent-filter');
  assert.deepEqual(
    agentSelect.children.map((opt) => ({ value: opt.value, text: opt.textContent })),
    [
      { value: '', text: 'Agent' },
      { value: 'env:windows', text: 'Windows' },
      { value: 'env:wsl', text: 'WSL' },
      { value: 'codex', text: 'Codex' },
      { value: 'codex@windows', text: 'Codex · Win' },
      { value: 'codex@wsl', text: 'Codex · WSL' },
    ],
  );

  // Environment suffix renders inside the Agent pill itself, NOT as an extra badge in the title column.
  const allNodes = descendants(el('sessions'));
  assert.equal(
    allNodes.some((node) => node.className.includes('session-env-badge')),
    false,
  );
  const envSuffixes = allNodes.filter((node) => node.className.includes('session-agent-env'));
  assert.deepEqual(
    envSuffixes.map((s) => s.textContent),
    ['Win', 'WSL'],
  );
  const agentPills = allNodes.filter((node) => node.className.includes('session-agent-pill'));
  assert.match(agentPills[0]?.title ?? '', /Windows/u);
  assert.match(agentPills[1]?.title ?? '', /Ubuntu/u);

  // Selecting 'codex@windows' queries both &agent=codex and &env=windows.
  agentSelect.value = 'codex@windows';
  for (const listener of (
    agentSelect as unknown as {
      listenerMap: Map<string, Array<(event?: unknown) => unknown>>;
    }
  ).listenerMap.get('change') ?? []) {
    listener({ target: agentSelect });
  }
  await settle();
  await settle();

  assert.ok(
    requestedUrls.some(
      (u) =>
        u.startsWith('/api/home/sessions') &&
        u.includes('&agent=codex') &&
        u.includes('&env=windows'),
    ),
    'Selecting codex@windows should request &agent=codex&env=windows',
  );
  const filteredSuffixes = descendants(el('sessions')).filter((node) =>
    node.className.includes('session-agent-env'),
  );
  assert.deepEqual(
    filteredSuffixes.map((s) => s.textContent),
    ['Win'],
  );
});

test('Settings Cross-Environment panel shows chained @codex proxy helper when external local proxy is detected', async () => {
  const elements = new Map<string, Element>();
  const el = (id: string) => {
    let found = elements.get(id);
    if (!found) {
      found = new Element();
      found.id = id;
      elements.set(id, found);
    }
    return found;
  };
  el('home').hidden = false;
  el('session-page').hidden = true;
  el('settings-page').hidden = true;

  const storage = new Map<string, string>();

  const document = {
    documentElement: new Element(),
    body: new Element(),
    hidden: false,
    title: 'Context Loom',
    getElementById: (id: string) => el(id),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: (tag: string) => {
      const node = new Element();
      node.tagName = tag;
      return node;
    },
    createElementNS: (_ns: string, tag: string) => {
      const node = new Element();
      node.tagName = tag;
      return node;
    },
    createTextNode: (text: string) => {
      const node = new Element();
      node.textContent = text;
      return node;
    },
  };

  const windowObj = {
    location: { href: 'http://127.0.0.1:18900/', pathname: '/', search: '', hash: '' },
    history: { pushState: () => {}, replaceState: () => {} },
    innerHeight: 900,
    innerWidth: 1200,
    scrollY: 0,
    scrollTo: () => {},
    addEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
  };

  runInNewContext(await loadWebAppSource(), {
    window: windowObj,
    document,
    navigator: { language: 'en-US' },
    location: windowObj.location,
    history: windowObj.history,
    localStorage: windowObj.localStorage,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    Response,
    Headers,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: (cb: () => void) => cb(),
    console,
    fetch: async (url: string) => {
      if (url === '/api/settings') {
        return Response.json({
          settings: {
            edit: { defaultApplyMode: 'manual', toolPlaceholderTemplate: '' },
            pi: { writebackEnabled: false, writebackMode: 'export-branch' },
            crossEnv: { extraRoots: {} },
          },
          info: {
            dataDir: '/tmp/loom',
            piRoots: [],
            proxyBase: 'http://127.0.0.1:18900/proxy/',
          },
        });
      }
      if (url === '/api/agents') {
        return Response.json({ agents: [], detectedAt: '2026-12-31T00:00:00.000Z' });
      }
      if (url === '/api/settings/cross-env') {
        return Response.json({
          hostKind: 'wsl',
          hostDistro: 'Ubuntu',
          supported: true,
          detectedAt: '2026-12-31T00:00:00.000Z',
          environments: [
            {
              id: 'windows:alice',
              kind: 'windows',
              label: 'Windows (alice)',
              username: 'alice',
              homeDir: '/mnt/c/Users/alice',
              agents: [
                {
                  id: 'codex',
                  name: 'Codex',
                  installed: true,
                  configDir: '/mnt/c/Users/alice/.codex',
                  sessionRoots: ['/mnt/c/Users/alice/.codex'],
                  existingSessionRoots: ['/mnt/c/Users/alice/.codex'],
                  canHistorySync: true,
                  historySyncEnabled: false,
                  canLiveConnect: false,
                  liveConnected: false,
                  liveConnectionKind: 'none',
                  externalProxy: {
                    url: 'http://127.0.0.1:3425/backend-api/codex',
                    host: '127.0.0.1:3425',
                    source: 'openai-base-url',
                  },
                },
              ],
            },
          ],
        });
      }
      if (url.startsWith('/api/home/overview')) {
        return Response.json({
          days: 30,
          buckets: [],
          generatedAt: '2026-12-31T00:00:00.000Z',
          stale: false,
          error: null,
        });
      }
      if (url === '/api/cost-totals/snapshot') return Response.json(null);
      if (url === '/api/cost-totals') return Response.json([]);
      if (url === '/api/status') return Response.json({ warnings: [] });
      if (url === '/api/pi/sync')
        return Response.json({ phase: 'idle', completed: 0, failed: 0, error: null });
      if (url.startsWith('/api/pi/sessions')) return Response.json({ sources: [], next: null });
      if (url.startsWith('/api/pi/current'))
        return Response.json({ state: 'offline', sessionId: null, instances: [] });
      if (url.startsWith('/api/home/sessions')) {
        return Response.json({
          format: 'summary',
          total: 0,
          activeTotal: 0,
          trashTotal: 0,
          rows: [],
          groups: [],
          workspaces: [],
          hidden: [],
          stale: false,
          pending: 0,
        });
      }
      return new Response(null, { status: 404 });
    },
  });

  await settle();
  el('settings-btn').click();
  await settle();
  await settle();

  const settingsPage = el('settings-page');
  const detectBtn = findById(settingsPage, 'setting-cross-env-detect');
  assert.ok(detectBtn);
  detectBtn.click();
  await settle();
  await settle();

  // Live connect button is hidden/disabled when external loopback proxy owns config.toml,
  // while History Sync button and @codex chained proxy URL helper are available.
  assert.equal(findById(settingsPage, 'cross-env-live-windows_alice-codex'), undefined);
  const histBtn = findById(settingsPage, 'cross-env-history-windows_alice-codex');
  assert.ok(histBtn);
  assert.equal(histBtn.disabled, false);

  const chainOutput = findById(settingsPage, 'cross-env-windows_alice-codex-chain-output');
  assert.ok(chainOutput);
  assert.equal(
    chainOutput.textContent,
    'http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Fapi.openai.com%2Fv1',
  );
});
