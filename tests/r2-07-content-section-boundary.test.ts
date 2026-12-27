import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareContextText, type RequestTextChange } from '../src/request-diff.ts';
import { loadWebAppSource, runWebApp } from './load-web-app.ts';

class FakeNode {
  tagName: string;
  children: FakeNode[] = [];
  listeners = new Map<string, Array<(event?: unknown) => void>>();
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attributes: Record<string, string> = {};
  className = '';
  value = '';
  title = '';
  hidden = false;
  disabled = false;
  checked = false;
  open = false;
  tabIndex = -1;
  private text = '';
  classList = {
    add: () => {},
    remove: () => {},
    toggle: () => {},
    contains: () => false,
  };
  constructor(tag = '') {
    this.tagName = tag;
  }
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join('');
  }
  set textContent(value: string) {
    this.text = value;
  }
  private toNode(item: FakeNode | string): FakeNode {
    if (typeof item !== 'string') return item;
    const node = new FakeNode('text');
    node.textContent = item;
    return node;
  }
  append(...items: (FakeNode | string)[]) {
    this.children.push(...items.map((item) => this.toNode(item)));
  }
  replaceChildren(...items: (FakeNode | string)[]) {
    this.children = items.map((item) => this.toNode(item));
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  addEventListener(name: string, listener: (event?: unknown) => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
  }
  fire(name: string, event: Record<string, unknown> = {}) {
    for (const listener of this.listeners.get(name) ?? []) listener(event);
  }
  focus() {}
}

function descendants(root: FakeNode, out: FakeNode[] = []): FakeNode[] {
  out.push(root);
  for (const child of root.children) descendants(child, out);
  return out;
}

function classesOf(node: FakeNode): string[] {
  return node.className.split(' ').filter(Boolean);
}

async function loadMessages() {
  const source = await loadWebAppSource(new URL('../web/messages.ts', import.meta.url));
  const contentRenderPath = fileURLToPath(new URL('../web/content-render.ts', import.meta.url));
  const documentStub = {
    getElementById: () => new FakeNode('div'),
    createElement: (tag: string) => new FakeNode(tag),
    createElementNS: (_ns: string, tag: string) => new FakeNode(tag),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const sandbox: Record<string, unknown> = {
    document: documentStub,
    window: {
      addEventListener: () => {},
      removeEventListener: () => {},
      innerWidth: 1200,
      scrollY: 0,
      scrollTo: () => {},
      location: { href: '', search: '' },
    },
    location: { search: '', href: '' },
    URLSearchParams,
    AbortController,
    AbortSignal,
    requestAnimationFrame: (callback: () => void) => callback(),
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    setTimeout,
    clearTimeout,
  };
  runWebApp(
    `${source}\nglobalThis.__messages = __exports;\nglobalThis.__content = __require(${JSON.stringify(contentRenderPath)});`,
    sandbox,
  );
  return {
    messages: sandbox.__messages as typeof import('../web/messages.ts'),
    content: sandbox.__content as typeof import('../web/content-render.ts'),
  };
}

function renderSystemMessage(
  loaded: Awaited<ReturnType<typeof loadMessages>>,
  before: string,
  after: string,
): { blocks: FakeNode[]; changes: RequestTextChange[] } {
  const changes = compareContextText(
    { messages: [{ role: 'system', content: before }] },
    { messages: [{ role: 'system', content: after }] },
  );
  const diff = loaded.content.buildContextDiff({
    status: 'compared',
    previousId: 'previous',
    previousCreatedAt: '2026-01-01T00:00:00Z',
    changes,
    contextChanges: changes,
  } as never);
  const root = loaded.messages.renderMessage(
    { role: 'system', content: after },
    0,
    new Map(),
    true,
    false,
    diff,
    false,
    false,
  ) as unknown as FakeNode;
  const blocks = descendants(root).filter((node) => classesOf(node).includes('content-block'));
  for (const block of blocks) {
    block.open = true;
    block.fire('toggle');
  }
  return { blocks, changes };
}

function delTexts(block: FakeNode): string[] {
  return descendants(block)
    .filter((node) => node.tagName === 'del' || classesOf(node).includes('context-diff-del'))
    .map((node) => node.textContent);
}

test('去掉 base 段末尾换行时只归左 section，不重复渲染删除也不误标 skills 块', async () => {
  const loaded = await loadMessages();
  const before = 'You are helpful.\n<skills>skill list</skills>';
  const after = 'You are helpful.<skills>skill list</skills>';
  const { blocks, changes } = renderSystemMessage(loaded, before, after);
  assert.deepEqual(
    changes.map((change) => change.range),
    [{ start: 16, end: 16 }],
  );
  assert.deepEqual(
    blocks.map((block) => block.dataset.blockKind),
    ['system', 'skills'],
  );
  assert.deepEqual(delTexts(blocks[0]!), ['\n']);
  assert.deepEqual(delTexts(blocks[1]!), []);
  assert(classesOf(blocks[0]!).includes('diff-has-edit'));
  assert(!classesOf(blocks[1]!).includes('diff-has-edit'));
  assert(!classesOf(blocks[1]!).includes('diff-has-new'));
});

test('重写 base 段且去掉末尾换行时边界零宽删除只归 section0', async () => {
  const loaded = await loadMessages();
  const before = 'You are helpful.\nOld line.\n<skills>skill list</skills>';
  const after = 'You are helpful.\nNew line.<skills>skill list</skills>';
  const { blocks, changes } = renderSystemMessage(loaded, before, after);
  assert.deepEqual(
    changes.map((change) => change.range),
    [
      { start: 17, end: 20 },
      { start: 26, end: 26 },
    ],
  );
  assert.deepEqual(
    blocks.map((block) => block.dataset.blockKind),
    ['system', 'skills'],
  );
  assert.deepEqual(delTexts(blocks[0]!), ['Old', '\n']);
  assert.deepEqual(delTexts(blocks[1]!), []);
  assert(classesOf(blocks[0]!).includes('diff-has-edit'));
  assert(!classesOf(blocks[1]!).includes('diff-has-edit'));
  assert(!classesOf(blocks[1]!).includes('diff-has-new'));
});

test('在 skills 块后追加行且 start 等于 section1.end 时不误标 skills 块', async () => {
  const loaded = await loadMessages();
  const before = 'You are helpful.\n<skills>skill list</skills>';
  const after = `${before}\nappended line`;
  const { blocks, changes } = renderSystemMessage(loaded, before, after);
  const append = changes.find((change) => change.kind === 'append');
  assert(append?.range);
  const skillsBlock = blocks[1]!;
  assert.equal(skillsBlock.dataset.blockKind, 'skills');
  assert.equal(Number(skillsBlock.dataset.sectionEnd), append.range.start);
  assert.deepEqual(delTexts(skillsBlock), []);
  assert(!classesOf(skillsBlock).includes('diff-has-edit'));
  assert(!classesOf(skillsBlock).includes('diff-has-new'));
});
