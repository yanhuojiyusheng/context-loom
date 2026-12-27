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

const source = await loadWebAppSource();

async function settle() {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function page() {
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
  const visibleWidth = { value: 1000 };
  const windowListeners = new Map<string, Array<() => void>>();
  const doc = {
    title: '',
    getElementById: el,
    createElement: (tag = 'div') => Object.assign(new Element(), { tagName: tag }),
    createElementNS: (_ns: string, tag: string) => Object.assign(new Element(), { tagName: tag }),
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const win = {
    scrollX: 0,
    scrollY: 0,
    scrollTo: () => {},
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener: (event: string, callback: () => void) => {
      windowListeners.set(event, [...(windowListeners.get(event) ?? []), callback]);
    },
    removeEventListener: () => {},
  };
  const today = new Date().toISOString().slice(0, 10);
  runInNewContext(source, {
    AbortSignal,
    location: { search: '' },
    URLSearchParams,
    document: doc,
    window: win,
    setTimeout: () => 0,
    clearTimeout: () => {},
    fetch: async (path: string) => {
      if (path === '/api/home/overview') {
        return Response.json({
          totals: [
            {
              amount: 1,
              covered: 1,
              count: 1,
              modelUsage: [
                {
                  day: today,
                  provider: 'openai',
                  model: 'gpt-test',
                  tokens: 100,
                  tokenCount: 1,
                  amount: 1,
                  costCount: 1,
                  count: 1,
                },
              ],
            },
          ],
          generatedAt: '2026-01-01T00:00:00.000Z',
          stale: false,
          error: null,
        });
      }
      if (path === '/api/cost-totals/snapshot') return Response.json(null);
      if (path === '/api/cost-totals') return Response.json([]);
      if (path === '/api/status') return Response.json({ warnings: [] });
      if (path === '/api/pi/sync')
        return Response.json({ phase: 'idle', completed: 0, failed: 0, error: null });
      if (path === '/api/pi/sessions?after=') return Response.json({ sources: [], next: null });
      if (path.startsWith('/api/pi/current?'))
        return Response.json({ state: 'offline', sessionId: null, instances: [] });
      if (path.startsWith('/api/home/sessions?')) {
        return Response.json({
          format: 'summary',
          total: 0,
          activeTotal: 0,
          trashTotal: 0,
          selectableTotal: 0,
          selectablePiTotal: 0,
          selectableLoomTotal: 0,
          duplicateGroupTotal: 0,
          duplicateSessionTotal: 0,
          olderDuplicateTotal: 0,
          olderDuplicatePiTotal: 0,
          olderDuplicateLoomTotal: 0,
          groups: [],
          workspaces: [],
          hidden: [],
          rows: [],
          stale: false,
          pending: 0,
        });
      }
      if (path === '/api/settings') {
        return Response.json({
          settings: {
            edit: { defaultApplyMode: 'manual', toolPlaceholderTemplate: '' },
            pi: { writebackEnabled: true, writebackMode: 'export-branch' },
          },
        });
      }
      if (path === '/api/agents')
        return Response.json({ agents: [], detectedAt: '2026-01-01T00:00:00.000Z' });
      return new Response(null, { status: 404 });
    },
  });
  const homeOverview = el('home-overview');
  Object.defineProperty(homeOverview, 'clientWidth', {
    get: () => (el('home').hidden ? 0 : visibleWidth.value),
  });
  await settle();
  await settle();
  return {
    el,
    visibleWidth,
    fireResize: () => {
      for (const listener of windowListeners.get('resize') ?? []) listener();
    },
  };
}

function overviewSvg(view: Awaited<ReturnType<typeof page>>): Element {
  const svg = descendants(view.el('home-overview')).find((item) => item.tagName === 'svg');
  assert(svg);
  return svg;
}

test('closing settings redraws the home overview at its restored width', async () => {
  const view = await page();
  assert.equal(view.el('home').hidden, false);
  assert.equal(overviewSvg(view).attributes.viewBox, '0 0 636 240');

  view.el('settings-btn').click();
  await settle();
  assert.equal(view.el('home').hidden, true);

  view.fireResize();
  assert.equal(overviewSvg(view).attributes.viewBox, '0 0 636 240');

  view.visibleWidth.value = 1400;
  view.el('settings-btn').click();
  assert.equal(view.el('home').hidden, false);
  assert.equal(overviewSvg(view).attributes.viewBox, '0 0 1036 240');
});
