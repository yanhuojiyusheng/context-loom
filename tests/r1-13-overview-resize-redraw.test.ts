import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { loadWebAppSource } from './load-web-app.ts';

class Element {
  textContent = '';
  className = '';
  tagName = '';
  id = '';
  title = '';
  type = '';
  value = '';
  hidden = false;
  scrollTop = 0;
  scrollLeft = 0;
  clientWidth = 800;
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  children: Element[] = [];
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
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }
  addEventListener() {}
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };
  }
  querySelectorAll() {
    return [] as Element[];
  }
}

function descendants(root: Element): Element[] {
  return root.children.flatMap((child) => [child, ...descendants(child)]);
}

type HomeCostState = {
  totals: Array<{
    amount: number;
    covered: number;
    count: number;
    modelUsage: Array<{
      day: string;
      provider: string;
      model: string;
      tokens: number;
      tokenCount: number;
      amount: number;
      costCount: number;
      count: number;
    }>;
  }> | null;
  error: boolean;
  stale: boolean;
  generatedAt: string | null;
  visibleHistoryCount: number;
};

test('home overview redraws its model chart when the container width changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-r1-13-'));
  try {
    const chartsPath = fileURLToPath(new URL('../web/charts.ts', import.meta.url));
    const importPath = relative(dirname(join(dir, 'harness.ts')), chartsPath)
      .split(sep)
      .join('/');
    const harnessPath = join(dir, 'harness.ts');
    await writeFile(
      harnessPath,
      `import { chartEnv, renderOverview } from '${importPath}';\nglobalThis.__r1_13 = { chartEnv, renderOverview };\n`,
    );
    const source = await loadWebAppSource(harnessPath);

    const section = new Element();
    section.id = 'home-overview';
    section.clientWidth = 800;
    const sandbox: Record<string, unknown> = {
      document: {
        getElementById: (id: string) => (id === 'home-overview' ? section : new Element()),
        createElement: (tag = 'div') => Object.assign(new Element(), { tagName: tag }),
        createElementNS: (_ns: string, tag: string) =>
          Object.assign(new Element(), { tagName: tag }),
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      window: {
        innerWidth: 1200,
        innerHeight: 800,
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    };
    runInNewContext(source, sandbox);
    const { chartEnv, renderOverview } = sandbox.__r1_13 as {
      chartEnv: { getHomeCostState: () => HomeCostState };
      renderOverview: (
        items: unknown[],
        stats: unknown[],
        home?: boolean,
        costItems?: unknown[],
        capturedCount?: number,
      ) => void;
    };
    const today = new Date().toISOString().slice(0, 10);
    chartEnv.getHomeCostState = () => ({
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
      error: false,
      stale: false,
      generatedAt: null,
      visibleHistoryCount: 0,
    });

    renderOverview([], [], true, [], 0);
    const firstChart = descendants(section).find((item) => item.tagName === 'svg');
    assert(firstChart);
    assert.equal(firstChart.attributes.viewBox, '0 0 600 240');

    section.clientWidth = 1400;
    renderOverview([], [], true, [], 0);
    const secondChart = descendants(section).find((item) => item.tagName === 'svg');
    assert(secondChart);
    assert.equal(secondChart.attributes.viewBox, '0 0 1036 240');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
