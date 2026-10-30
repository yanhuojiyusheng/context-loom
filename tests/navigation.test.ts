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
  addEventListener() {}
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
async function page(search: string, records = [record('A', 'first'), record('B', '会话 &/?#+')]) {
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
      if (path === '/api/requests') return Response.json(records);
      if (path === '/api/status') return Response.json({ warnings: [] });
      const item = records.find((record) => path === `/api/requests/${record.id}`);
      assert(item, `Unexpected fetch ${path}`);
      return Response.json(item);
    },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  return { el, requested, doc };
}

test('home lists linked sessions without loading request details', async () => {
  const { el, requested } = await page('');
  assert.equal(el('home').hidden, false);
  assert.equal(el('session-page').hidden, true);
  assert.equal(el('sessions').children.length, 2);
  assert.deepEqual(requested, ['/api/requests', '/api/status']);
  const link = el('sessions').children[1];
  assert(link);
  assert.equal(link.href, `/?session=${encodeURIComponent('会话 &/?#+')}`);
  const opened = await page(new URL(link.href, 'http://localhost').search);
  assert.equal(opened.el('home').hidden, true);
  assert.equal(opened.el('session-page').hidden, false);
  assert.equal(opened.el('session-title').textContent, '会话 &/?#+');
  assert.deepEqual(opened.requested, ['/api/requests', '/api/status', '/api/requests/B']);
  assert.equal(countDots(opened.el('cache-chart')), 1);
  const reloaded = await page(new URL(link.href, 'http://localhost').search);
  assert.deepEqual(reloaded.requested, opened.requested);
});

test('session titles use the pi name, then the first user message, then the id', async () => {
  const named = { ...record('C', 'named-session', '改一下图表'), sessionName: '重构缓存图' };
  const first = record('D', 'first-session', '帮我审一下分支');
  const bare = record('E', 'bare-session');
  const { el } = await page('', [named, first, bare]);
  const cards = el('sessions').children;
  assert.deepEqual(
    cards.map((card) => card.children[0]?.textContent),
    ['重构缓存图', '帮我审一下分支', 'bare-session'],
  );
  assert.deepEqual(
    cards.map((card) => card.title),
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
    assert.deepEqual(requested, ['/api/requests', '/api/status']);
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
