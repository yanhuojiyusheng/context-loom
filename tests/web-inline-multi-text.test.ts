import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  ContextCacheImpact,
  ContextEditCardAction,
  ContextEditOp,
  ContextEditPreviewItem,
  ContextEditPreviewResult,
  ContextEditRenderHooks,
} from '../web/types.ts';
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
  fire(name: string, event: Record<string, unknown>) {
    for (const listener of this.listeners.get(name) ?? []) listener(event);
  }
  focus() {}
}

function descendants(root: FakeNode, out: FakeNode[] = []): FakeNode[] {
  out.push(root);
  for (const child of root.children) descendants(child, out);
  return out;
}

async function renderEditableMessage(
  message: Record<string, unknown>,
  item: ContextEditPreviewItem,
  draftOps: ContextEditOp[] = [],
  estimateInlineCacheHint?: ContextEditRenderHooks['estimateInlineCacheHint'],
  messageIndex?: number,
): Promise<{ root: FakeNode; actions: ContextEditCardAction[] }> {
  const renderedIndex = messageIndex ?? 0;
  const source = await loadWebAppSource(new URL('../web/messages.ts', import.meta.url));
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
  runWebApp(`${source}\nglobalThis.__messages = __exports;`, sandbox);
  const messages = sandbox.__messages as typeof import('../web/messages.ts');
  const actions: ContextEditCardAction[] = [];
  const hooks: ContextEditRenderHooks = {
    active: true,
    previewOnly: false,
    itemsByIndex: new Map([[renderedIndex, item]]),
    draftOps,
    isUnitSelected: () => false,
    toggleUnits: () => {},
    registerCheckbox: () => {},
    setInlineEditing: () => {},
    ...(estimateInlineCacheHint ? { estimateInlineCacheHint } : {}),
    onAction: async (action: ContextEditCardAction) => {
      actions.push(action);
      return true;
    },
  };
  const root = messages.renderMessage(
    message,
    renderedIndex,
    new Map(),
    true,
    false,
    undefined,
    false,
    false,
    hooks,
  ) as unknown as FakeNode;
  return { root, actions };
}

function previewItem(
  partial: Partial<ContextEditPreviewItem> &
    Pick<ContextEditPreviewItem, 'index' | 'role' | 'originalText' | 'originalTokens'>,
): ContextEditPreviewItem {
  return {
    anchor: {
      kind: 'message',
      role: partial.role,
      contentHash: `hash-${partial.index}`,
      occurrence: 0,
    },
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    effectiveText: partial.originalText,
    effectiveTokens: partial.originalTokens,
    status: 'unchanged',
    ...partial,
    index: partial.index,
    role: partial.role,
    originalText: partial.originalText,
    originalTokens: partial.originalTokens,
  };
}

function assumedCacheImpactFixture(): ContextCacheImpact {
  return {
    status: 'payback',
    preservedPrefixTokens: 0,
    invalidatedTokens: 3002,
    savedTokensPerTurn: 2000,
    pricingSource: 'assumed',
    model: null,
    provider: null,
    period: null,
    rates: null,
    rebuildToReadRatio: 10,
    cacheMissPenaltyUsd: null,
    nextTurnNetExtraUsd: null,
    savingPerTurnUsd: null,
    nextTurnExtraCacheReadEqTokens: 0,
    breakEvenTurns: 13,
  };
}

let inlineHintSessionCounter = 0;

async function loadEditorInlineHintHooks(input: {
  preview: ContextEditPreviewResult;
  messages: Record<string, unknown>[];
  draftOps?: ContextEditOp[];
  activeOps?: ContextEditOp[];
}) {
  const toast = new FakeNode('div');
  const sessionId = ['inline', 'hint', String(++inlineHintSessionCounter)].join('-');
  const editorSource = await loadWebAppSource(new URL('../web/editor.ts', import.meta.url));
  const editorSandbox: Record<string, unknown> = {
    AbortSignal,
    document: {
      getElementById: (id: string) => (id === 'toast-region' ? toast : new FakeNode('div')),
      createElement: (tag: string) => new FakeNode(tag),
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        state: {
          sessionId,
          enabled: false,
          draft: { ops: input.draftOps ?? [], presetIds: [] },
          active: { ops: input.activeOps ?? [], presetIds: [] },
          draftRevision: 0,
          activeRevision: 0,
          updatedAt: null,
          appliedAt: null,
        },
        settings: {
          edit: { defaultApplyMode: 'manual', toolPlaceholderTemplate: '' },
          pi: { writebackEnabled: false, writebackMode: 'export-branch' },
        },
        presets: [],
        preview: input.preview,
      }),
    }),
  };
  runWebApp(`${editorSource}\nglobalThis.__editor = __exports;`, editorSandbox);
  const editor = editorSandbox.__editor as typeof import('../web/editor.ts');
  await editor.loadSessionEditState(sessionId, { silent: true, redraw: false });
  const liveHooks = editor.createContextEditRenderHooks(input.messages);
  assert.ok(liveHooks?.estimateInlineCacheHint, toast.textContent);
  return liveHooks.estimateInlineCacheHint;
}

test('混合 tool_result 与 text 消息只以内联编辑器编辑顶层文本', async () => {
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor: { kind: 'message', role: 'user', contentHash: 'hash', occurrence: 0 },
    role: 'user',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'A\nnote',
    effectiveText: 'A\nnote',
    originalTokens: 4,
    effectiveTokens: 4,
    status: 'unchanged',
  };
  const { root, actions } = await renderEditableMessage(
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'call-1',
          content: [{ type: 'text', text: 'A' }],
        },
        { type: 'text', text: 'note' },
      ],
    },
    item,
  );
  const textBlocks = descendants(root).filter((node) => node.dataset.blockKind === 'text');
  assert.equal(textBlocks.length, 1);
  const body = textBlocks[0]?.children.find((child) => child.className === 'block-body');
  assert(body);
  body.fire('dblclick', {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: body,
  });

  const textarea = descendants(textBlocks[0]!).find((node) => node.tagName === 'textarea');
  assert(textarea);
  assert.equal(textarea.value, 'note');
  textarea.value = 'note edited';
  textarea.fire('keydown', {
    preventDefault: () => {},
    stopPropagation: () => {},
    ctrlKey: true,
    metaKey: false,
    key: 'Enter',
    target: textarea,
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(actions.length, 1);
  assert.equal(actions[0]?.kind, 'replace_text');
  assert.equal(actions[0]?.kind === 'replace_text' ? actions[0].text : undefined, 'note edited');
});

test('多文本块消息双击任一块时以内联编辑器展示合并文本并提交完整内容', async () => {
  const source = await loadWebAppSource(new URL('../web/messages.ts', import.meta.url));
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
  runWebApp(`${source}\nglobalThis.__messages = __exports;`, sandbox);
  const messages = sandbox.__messages as typeof import('../web/messages.ts');
  const message = {
    role: 'user',
    content: [
      { type: 'text', text: 'alpha' },
      { type: 'text', text: 'beta' },
    ],
  };
  const actions: ContextEditCardAction[] = [];
  const hooks = {
    active: true,
    previewOnly: false,
    itemsByIndex: new Map([
      [
        0,
        {
          index: 0,
          anchor: {
            kind: 'message' as const,
            role: 'user',
            contentHash: 'hash',
            occurrence: 0,
          },
          role: 'user',
          hasReasoning: false,
          hasToolCalls: false,
          isToolResult: false,
          originalText: 'alpha\nbeta',
          effectiveText: 'alpha\nbeta',
          originalTokens: 3,
          effectiveTokens: 3,
          status: 'unchanged' as const,
        },
      ],
    ]),
    draftOps: [],
    isUnitSelected: () => false,
    toggleUnits: () => {},
    registerCheckbox: () => {},
    setInlineEditing: () => {},
    onAction: async (action: ContextEditCardAction) => {
      actions.push(action);
      return true;
    },
  };
  const root = messages.renderMessage(
    message,
    0,
    new Map(),
    true,
    false,
    undefined,
    false,
    false,
    hooks as unknown as ContextEditRenderHooks,
  ) as unknown as FakeNode;
  const blocks = descendants(root).filter((node) => node.dataset.blockKind === 'text');
  assert.equal(blocks.length, 2);
  const secondBody = blocks[1]?.children.find((child) => child.className === 'block-body');
  assert(secondBody);
  secondBody.fire('dblclick', {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: secondBody,
  });

  const textarea = descendants(blocks[1]!).find((node) => node.tagName === 'textarea');
  assert(textarea);
  assert.equal(textarea.value, 'alpha\nbeta');
  textarea.value = 'alpha\nBETA';
  textarea.fire('keydown', {
    preventDefault: () => {},
    stopPropagation: () => {},
    ctrlKey: true,
    metaKey: false,
    key: 'Enter',
    target: textarea,
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(actions.length, 1);
  assert.equal(actions[0]?.kind, 'replace_text');
  assert.equal(actions[0]?.kind === 'replace_text' ? actions[0].text : undefined, 'alpha\nBETA');
});

test('混合消息修改后正文只显示顶层替换文本，不把工具结果文本并入正文', async () => {
  const anchor = {
    kind: 'message' as const,
    role: 'user',
    contentHash: 'hash',
    occurrence: 0,
  };
  const op: ContextEditOp = { id: 'rt', op: 'replace_text', anchor, text: 'note edited' };
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor,
    role: 'user',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'A\nnote',
    effectiveText: 'A\nnote edited',
    originalTokens: 4,
    effectiveTokens: 5,
    status: 'modified',
    opId: 'rt',
    source: 'manual',
  };
  const { root } = await renderEditableMessage(
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'call-1',
          content: [{ type: 'text', text: 'A' }],
        },
        { type: 'text', text: 'note' },
      ],
    },
    item,
    [op],
  );
  const textBlock = descendants(root).find((node) => node.dataset.blockKind === 'text');
  const body = textBlock?.children.find((child) => child.className === 'block-body');
  assert(body);
  assert.equal(body.textContent.trim(), 'note edited');
});

test('多 tool_result 消息块级修改按 effectiveContent 渲染且不产生幻影文本块', async () => {
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor: { kind: 'message', role: 'user', contentHash: 'hash', occurrence: 0 },
    role: 'user',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'RESULT-ONE\nRESULT-TWO',
    effectiveText: 'EDITED-ONE\nRESULT-TWO',
    effectiveContent: [
      { type: 'tool_result', tool_use_id: 'call-1', content: 'EDITED-ONE' },
      { type: 'tool_result', tool_use_id: 'call-2', content: 'RESULT-TWO' },
    ],
    originalTokens: 6,
    effectiveTokens: 6,
    status: 'modified',
  };
  const { root } = await renderEditableMessage(
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'call-1', content: 'RESULT-ONE' },
        { type: 'tool_result', tool_use_id: 'call-2', content: 'RESULT-TWO' },
      ],
    },
    item,
  );
  assert.equal(descendants(root).filter((node) => node.dataset.blockKind === 'text').length, 0);
  assert.equal(descendants(root).filter((node) => node.dataset.blockKind === 'result').length, 2);
  assert.match(root.textContent, /EDITED-ONE/);
  assert.match(root.textContent, /RESULT-TWO/);
  assert.doesNotMatch(root.textContent, /RESULT-ONE/);
});

test('多 tool_result 消息块级删除只渲染剩余块且不追加文本块', async () => {
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor: { kind: 'message', role: 'user', contentHash: 'hash', occurrence: 0 },
    role: 'user',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'RESULT-ONE\nRESULT-TWO',
    effectiveText: 'RESULT-TWO',
    effectiveContent: [{ type: 'tool_result', tool_use_id: 'call-2', content: 'RESULT-TWO' }],
    originalTokens: 6,
    effectiveTokens: 3,
    status: 'modified',
  };
  const { root } = await renderEditableMessage(
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'call-1', content: 'RESULT-ONE' },
        { type: 'tool_result', tool_use_id: 'call-2', content: 'RESULT-TWO' },
      ],
    },
    item,
  );
  assert.equal(descendants(root).filter((node) => node.dataset.blockKind === 'text').length, 0);
  assert.equal(descendants(root).filter((node) => node.dataset.blockKind === 'result').length, 1);
  assert.match(root.textContent, /RESULT-TWO/);
  assert.doesNotMatch(root.textContent, /RESULT-ONE/);
});

test('多段 system 只修改 part0 时仅该段显示恢复按钮', async () => {
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor: { kind: 'system' },
    role: 'system',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'part0\npart1',
    effectiveText: 'edited\npart1',
    effectiveContent: [
      { type: 'text', text: 'edited' },
      { type: 'text', text: 'part1' },
    ],
    originalTokens: 4,
    effectiveTokens: 4,
    status: 'modified',
  };
  const draftOps: ContextEditOp[] = [
    { id: 'op-1', op: 'replace_text', anchor: { kind: 'system' }, text: 'edited', partIndex: 0 },
  ];
  const { root } = await renderEditableMessage(
    {
      role: 'system',
      content: [
        { type: 'text', text: 'part0' },
        { type: 'text', text: 'part1' },
      ],
    },
    item,
    draftOps,
  );
  const blocks = descendants(root).filter((node) => node.dataset.blockKind === 'system');
  assert.equal(blocks.length, 2);
  const secondBody = blocks[1]?.children.find((child) => child.className === 'block-body');
  assert(secondBody);
  secondBody.fire('dblclick', {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: secondBody,
  });
  assert(
    !descendants(blocks[1]!).some(
      (node) => node.tagName === 'button' && /恢复原内容|Revert/.test(node.textContent),
    ),
  );
  const firstBody = blocks[0]?.children.find((child) => child.className === 'block-body');
  assert(firstBody);
  firstBody.fire('dblclick', {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: firstBody,
  });
  assert(
    descendants(blocks[0]!).some(
      (node) => node.tagName === 'button' && /恢复原内容|Revert/.test(node.textContent),
    ),
  );
});

test('预设来源消息隐藏单条恢复按钮并提示移除预设', async () => {
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor: { kind: 'message', role: 'user', contentHash: 'hash', occurrence: 0 },
    role: 'user',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'hello',
    effectiveText: 'edited',
    originalTokens: 3,
    effectiveTokens: 3,
    status: 'modified',
    opId: 'preset-op',
    source: 'preset',
  };
  const { root } = await renderEditableMessage({ role: 'user', content: 'hello' }, item);
  const buttons = descendants(root).filter((node) => node.tagName === 'button');
  assert(!buttons.some((button) => /恢复整条|撤销删除/.test(button.textContent)));
  assert.match(root.textContent, /由预设规则生成，请移除对应预设后恢复/);
});

test('预设整轮删除与手动+预设混合改动显示准确提示', async () => {
  const makeItem = (
    index: number,
    role: string,
    text: string,
    status: ContextEditPreviewItem['status'],
    source: 'manual' | 'preset',
  ): ContextEditPreviewItem => ({
    index,
    anchor: { kind: 'message', role, contentHash: `h${index}`, occurrence: 0 },
    role,
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: text,
    effectiveText: status === 'deleted' ? '' : `${text} edited`,
    originalTokens: 1,
    effectiveTokens: status === 'deleted' ? 0 : 2,
    status,
    opId: `${source}-${index}`,
    source,
  });
  const request = {
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
    ],
  };
  const presetDeletedRoot = await renderContextForTest(
    request,
    [
      makeItem(0, 'user', 'hello', 'deleted', 'preset'),
      makeItem(1, 'assistant', 'hi', 'deleted', 'preset'),
    ],
    [],
  );
  assert.match(presetDeletedRoot.textContent, /预设已删除整轮.*移除预设可恢复/);
  assert(
    !descendants(presetDeletedRoot).some(
      (node) => node.tagName === 'button' && /撤销/.test(node.textContent),
    ),
  );
  const mixedRoot = await renderContextForTest(
    request,
    [
      makeItem(0, 'user', 'hello', 'deleted', 'preset'),
      makeItem(1, 'assistant', 'hi', 'modified', 'manual'),
    ],
    [],
  );
  assert.match(mixedRoot.textContent, /已删改 2.*（含预设）/);
  assert(
    descendants(mixedRoot).some(
      (node) => node.tagName === 'button' && /撤销/.test(node.textContent),
    ),
  );
});

async function renderContextForTest(
  request: Record<string, unknown>,
  items: ContextEditPreviewItem[],
  draftOps: ContextEditOp[],
  options: { previewOnly?: boolean } = {},
): Promise<FakeNode> {
  const source = await loadWebAppSource(new URL('../web/messages.ts', import.meta.url));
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
  runWebApp(`${source}\nglobalThis.__messages = __exports;`, sandbox);
  const messages = sandbox.__messages as typeof import('../web/messages.ts');
  const root = new FakeNode('div');
  const hooks: ContextEditRenderHooks = {
    active: true,
    previewOnly: options.previewOnly ?? false,
    itemsByIndex: new Map(items.map((item) => [item.index, item])),
    draftOps,
    isUnitSelected: () => false,
    toggleUnits: () => {},
    registerCheckbox: () => {},
    setInlineEditing: () => {},
    onAction: async () => true,
  };
  messages.renderContext(root as unknown as HTMLElement, request, [], { edit: hooks });
  await new Promise((resolve) => setImmediate(resolve));
  return root;
}

test('Anthropic 合并 tool_result 消息的块锚点插入卡片渲染在消息之后', async () => {
  const items: ContextEditPreviewItem[] = [
    {
      index: 0,
      anchor: { kind: 'message', role: 'user', contentHash: 'h0', occurrence: 0 },
      role: 'user',
      hasReasoning: false,
      hasToolCalls: false,
      isToolResult: false,
      originalText: 'hello',
      effectiveText: 'hello',
      originalTokens: 1,
      effectiveTokens: 1,
      status: 'unchanged',
    },
    {
      index: 1,
      anchor: { kind: 'tool_call', callId: 'tu_a', toolName: 'bash' },
      role: 'assistant',
      hasReasoning: false,
      hasToolCalls: true,
      isToolResult: false,
      originalText: '',
      effectiveText: '',
      originalTokens: 2,
      effectiveTokens: 2,
      status: 'unchanged',
    },
    {
      index: 2,
      anchor: { kind: 'message', role: 'user', contentHash: 'h2', occurrence: 0 },
      role: 'user',
      hasReasoning: false,
      hasToolCalls: false,
      isToolResult: true,
      originalText: 'out a\nout b',
      effectiveText: 'out a\nout b',
      originalTokens: 4,
      effectiveTokens: 4,
      status: 'unchanged',
    },
  ];
  const root = await renderContextForTest(
    {
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu_a', name: 'bash', input: {} },
            { type: 'tool_use', id: 'tu_b', name: 'read', input: {} },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_a', content: 'out a' },
            { type: 'tool_result', tool_use_id: 'tu_b', content: 'out b' },
          ],
        },
      ],
    },
    items,
    [
      {
        id: 'ins-merged',
        op: 'insert_after',
        anchor: { kind: 'tool_result', callId: 'tu_a' },
        role: 'user',
        text: 'merged note',
      },
    ],
  );
  const articles = descendants(root).filter(
    (node) => node.tagName === 'article' && node.className.split(' ').includes('message'),
  );
  const inserted = articles.filter((node) => node.className.includes('message-edit-inserted'));
  assert.equal(inserted.length, 1);
  assert.match(inserted[0]?.textContent ?? '', /merged note/);
  assert.equal(articles.indexOf(inserted[0]!), articles.length - 1);
  const resultIndex = articles.findIndex((node) => node.textContent.includes('out a'));
  assert(resultIndex >= 0 && articles.indexOf(inserted[0]!) > resultIndex);
});

test('非 tail 的 insert_after 渲染在锚点之后并保留真实 role，仅 tail 渲染在末尾', async () => {
  const items: ContextEditPreviewItem[] = [
    {
      index: 0,
      anchor: { kind: 'message', role: 'user', contentHash: 'h0', occurrence: 0 },
      role: 'user',
      hasReasoning: false,
      hasToolCalls: false,
      isToolResult: false,
      originalText: 'hello',
      effectiveText: 'hello',
      originalTokens: 1,
      effectiveTokens: 1,
      status: 'unchanged',
    },
    {
      index: 1,
      anchor: { kind: 'message', role: 'assistant', contentHash: 'h1', occurrence: 0 },
      role: 'assistant',
      hasReasoning: false,
      hasToolCalls: false,
      isToolResult: false,
      originalText: 'hi',
      effectiveText: 'hi',
      originalTokens: 1,
      effectiveTokens: 1,
      status: 'unchanged',
    },
  ];
  const draftOps: ContextEditOp[] = [
    {
      id: 'ins-0',
      op: 'insert_after',
      anchor: { kind: 'message', role: 'user', contentHash: 'h0', occurrence: 0 },
      role: 'assistant',
      text: 'inserted note',
    },
    {
      id: 'ins-tail',
      op: 'insert_after',
      anchor: { kind: 'tail' },
      role: 'user',
      text: 'tail note',
    },
  ];
  const root = await renderContextForTest(
    {
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'hi' },
      ],
    },
    items,
    draftOps,
  );
  const articles = descendants(root).filter(
    (node) => node.tagName === 'article' && node.className.split(' ').includes('message'),
  );
  const inserted = articles.filter((node) => node.className.includes('message-edit-inserted'));
  assert.equal(inserted.length, 2);
  assert.equal(inserted[0]?.dataset.role, 'assistant');
  assert.match(inserted[0]?.textContent ?? '', /插入.*assistant.*备忘/);
  assert.doesNotMatch(inserted[0]?.textContent ?? '', /追加/);
  assert.equal(inserted[1]?.dataset.role, 'user');
  assert.match(inserted[1]?.textContent ?? '', /追加.*user.*备忘/);
  assert.doesNotMatch(inserted[1]?.textContent ?? '', /插入/);
  const helloIndex = articles.findIndex(
    (node) =>
      !node.className.includes('message-edit-inserted') && node.textContent.includes('hello'),
  );
  const hiIndex = articles.findIndex(
    (node) => !node.className.includes('message-edit-inserted') && node.textContent.includes('hi'),
  );
  assert(helloIndex >= 0 && hiIndex >= 0);
  const insertedIndex = articles.indexOf(inserted[0]!);
  const tailIndex = articles.indexOf(inserted[1]!);
  assert(insertedIndex > helloIndex && insertedIndex < hiIndex);
  assert.equal(tailIndex, articles.length - 1);
});

test('清空文本块与已剥离思考块在非 previewOnly 下保留删除态和单块撤销按钮', async () => {
  const items: ContextEditPreviewItem[] = [
    {
      index: 0,
      anchor: { kind: 'tool_call', callId: 'call_1', toolName: 'bash' },
      role: 'assistant',
      hasReasoning: true,
      hasToolCalls: true,
      isToolResult: false,
      originalText: 'planning text',
      effectiveText: '',
      effectiveContent: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: {} }],
      originalTokens: 10,
      effectiveTokens: 3,
      status: 'modified',
      textCleared: true,
      reasoningStripped: true,
    },
  ];
  const request = {
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'internal thoughts' },
          { type: 'text', text: 'planning text' },
          { type: 'tool_use', id: 'call_1', name: 'bash', input: {} },
        ],
      },
    ],
  };

  const fullRoot = await renderContextForTest(request, items, [], { previewOnly: false });
  const deletedBlocks = descendants(fullRoot).filter(
    (node) => node.tagName === 'details' && node.className.includes('block-edit-deleted'),
  );
  const deletedKinds = deletedBlocks.map((node) => node.dataset.blockKind);
  assert.equal(deletedKinds.includes('thinking'), true);
  assert.equal(deletedKinds.includes('text'), true);
  for (const block of deletedBlocks) {
    assert.match(block.textContent, /撤销|Undo/);
  }

  const previewRoot = await renderContextForTest(request, items, [], { previewOnly: true });
  const previewDeleted = descendants(previewRoot).filter(
    (node) => node.tagName === 'details' && node.className.includes('block-edit-deleted'),
  );
  assert.equal(previewDeleted.length, 0);
});

test('纯字符串 content 数组消息以内联编辑器展示合并文本并提交整段文本', async () => {
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor: { kind: 'message', role: 'user', contentHash: 'hash', occurrence: 0 },
    role: 'user',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'alpha\nbeta',
    effectiveText: 'alpha\nbeta',
    originalTokens: 3,
    effectiveTokens: 3,
    status: 'unchanged',
  };
  const { root, actions } = await renderEditableMessage(
    { role: 'user', content: ['alpha', 'beta'] },
    item,
  );
  const textBlocks = descendants(root).filter((node) => node.dataset.blockKind === 'text');
  assert.equal(textBlocks.length, 2);
  const body = textBlocks[0]?.children.find((child) => child.className === 'block-body');
  assert(body);
  body.fire('dblclick', {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: body,
  });
  const textarea = descendants(textBlocks[0]!).find((node) => node.tagName === 'textarea');
  assert(textarea);
  assert.equal(textarea.value, 'alpha\nbeta');
  textarea.value = 'alpha edited\nbeta';
  textarea.fire('keydown', {
    preventDefault: () => {},
    stopPropagation: () => {},
    ctrlKey: true,
    metaKey: false,
    key: 'Enter',
    target: textarea,
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(actions.length, 1);
  assert.equal(actions[0]?.kind, 'replace_text');
  assert.equal(
    actions[0]?.kind === 'replace_text' ? actions[0].text : undefined,
    'alpha edited\nbeta',
  );
  assert.equal(actions[0]?.kind === 'replace_text' ? actions[0].partIndex : undefined, undefined);
});

test('占位视图双击自定义文本提交 placeholder 动作而非 replace_text', async () => {
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor: { kind: 'message', role: 'user', contentHash: 'hash', occurrence: 0 },
    role: 'user',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'first\nsecond',
    effectiveText:
      '[Tool output omitted by Context Loom: read, ~10 tokens]\n[Tool output omitted by Context Loom: grep, ~10 tokens]',
    originalTokens: 10,
    effectiveTokens: 10,
    status: 'placeholder',
    source: 'preset',
  };
  const { root, actions } = await renderEditableMessage(
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tu_a', content: 'alpha result' },
        { type: 'tool_result', tool_use_id: 'tu_b', content: 'beta result' },
      ],
    },
    item,
  );
  const eff = descendants(root).find((node) => node.className.includes('message-edit-effective'));
  assert(eff);
  eff.fire('dblclick', {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: eff,
  });
  const textarea = descendants(eff).find((node) => node.tagName === 'textarea');
  assert(textarea);
  assert.equal(textarea.value, item.effectiveText);
  textarea.value = '[my custom note]';
  textarea.fire('keydown', {
    preventDefault: () => {},
    stopPropagation: () => {},
    ctrlKey: true,
    metaKey: false,
    key: 'Enter',
    target: textarea,
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(actions.length, 1);
  assert.equal(actions[0]?.kind, 'placeholder');
  assert.equal(
    actions[0]?.kind === 'placeholder' ? actions[0].text : undefined,
    '[my custom note]',
  );
});

test('system 纯字符串数组分段内联编辑携带 partIndex', async () => {
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor: { kind: 'system' },
    role: 'system',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'first\nsecond',
    effectiveText: 'first\nsecond',
    originalTokens: 4,
    effectiveTokens: 4,
    status: 'unchanged',
  };
  const { root, actions } = await renderEditableMessage(
    { role: 'system', content: ['first', 'second'] },
    item,
  );
  const blocks = descendants(root).filter((node) => node.dataset.blockKind === 'system');
  assert.equal(blocks.length, 2);
  const body = blocks[1]?.children.find((child) => child.className === 'block-body');
  assert(body);
  body.fire('dblclick', {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: body,
  });
  const textarea = descendants(blocks[1]!).find((node) => node.tagName === 'textarea');
  assert(textarea);
  assert.equal(textarea.value, 'second');
  textarea.value = 'SECOND';
  textarea.fire('keydown', {
    preventDefault: () => {},
    stopPropagation: () => {},
    ctrlKey: true,
    metaKey: false,
    key: 'Enter',
    target: textarea,
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(actions.length, 1);
  assert.equal(actions[0]?.kind, 'replace_text');
  assert.equal(actions[0]?.kind === 'replace_text' ? actions[0].text : undefined, 'SECOND');
  assert.equal(actions[0]?.kind === 'replace_text' ? actions[0].partIndex : undefined, 1);
});

test('system 纯字符串数组分段编辑的缓存提示按整条消息文本估算', async () => {
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor: { kind: 'system' },
    role: 'system',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'first\nsecond',
    effectiveText: 'first\nsecond',
    originalTokens: 4,
    effectiveTokens: 4,
    status: 'unchanged',
  };
  const toast = new FakeNode('div');
  const hintSessionId = ['session', 'cache', 'hint'].join('-');
  const editorSource = await loadWebAppSource(new URL('../web/editor.ts', import.meta.url));
  const editorSandbox: Record<string, unknown> = {
    AbortSignal,
    document: {
      getElementById: (id: string) => (id === 'toast-region' ? toast : new FakeNode('div')),
      createElement: (tag: string) => new FakeNode(tag),
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        state: {
          sessionId: hintSessionId,
          enabled: false,
          draft: { ops: [], presetIds: [] },
          active: { ops: [], presetIds: [] },
          draftRevision: 0,
          activeRevision: 0,
          updatedAt: null,
          appliedAt: null,
        },
        settings: {
          edit: { defaultApplyMode: 'manual', toolPlaceholderTemplate: '' },
          pi: { writebackEnabled: false, writebackMode: 'export-branch' },
        },
        presets: [],
        preview: {
          baselineSource: 'pi-current',
          totalOriginalTokens: 4,
          totalEffectiveTokens: 4,
          tokenDelta: 0,
          earliestChangedIndex: null,
          changedCount: 0,
          deletedCount: 0,
          modifiedCount: 0,
          placeholderCount: 0,
          strippedReasoningCount: 0,
          unmatchedOps: 0,
          items: [item],
        },
      }),
    }),
  };
  runWebApp(`${editorSource}\nglobalThis.__editor = __exports;`, editorSandbox);
  const editor = editorSandbox.__editor as typeof import('../web/editor.ts');
  await editor.loadSessionEditState(hintSessionId, { silent: true, redraw: false });
  const liveHooks = editor.createContextEditRenderHooks([
    { role: 'system', content: ['first', 'second'] },
  ]);
  assert.ok(liveHooks?.estimateInlineCacheHint, toast.textContent);

  const wholeTextHint = liveHooks.estimateInlineCacheHint(0, 'first\nSECOND');
  assert.match(wholeTextHint, /无法通过轮次回本/);
  assert.match(liveHooks.estimateInlineCacheHint(0, 'SECOND'), /赚回/);

  const { root } = await renderEditableMessage(
    { role: 'system', content: ['first', 'second'] },
    item,
    [],
    liveHooks.estimateInlineCacheHint,
  );
  const blocks = descendants(root).filter((node) => node.dataset.blockKind === 'system');
  assert.equal(blocks.length, 2);
  const body = blocks[1]?.children.find((child) => child.className === 'block-body');
  assert(body);
  body.fire('dblclick', {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: body,
  });
  const textarea = descendants(blocks[1]!).find((node) => node.tagName === 'textarea');
  assert(textarea);
  textarea.value = 'SECOND';
  textarea.fire('input', { target: textarea });

  const meta = descendants(blocks[1]!).find((node) => node.className.includes('inline-edit-meta'));
  assert(meta);
  assert.ok(meta.textContent.includes(wholeTextHint));
  assert.doesNotMatch(meta.textContent, /赚回/);
});

test('system 单字符串 section 编辑的缓存提示传入整条下一可见文本', async () => {
  const sourceText = 'preamble<skills>skill</skills>';
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor: { kind: 'system' },
    role: 'system',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: sourceText,
    effectiveText: sourceText,
    originalTokens: 8,
    effectiveTokens: 8,
    status: 'unchanged',
  };
  const hinted: string[] = [];
  const { root } = await renderEditableMessage(
    { role: 'system', content: sourceText },
    item,
    [],
    (_index, nextText) => {
      hinted.push(nextText);
      return 'hint';
    },
  );
  const preamble = descendants(root).find(
    (node) => node.dataset.blockKind === 'system' && node.dataset.sectionStart === '0',
  );
  assert(preamble);
  const body = preamble.children.find((child) => child.className === 'block-body');
  assert(body);
  body.fire('dblclick', {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: body,
  });
  const textarea = descendants(preamble).find((node) => node.tagName === 'textarea');
  assert(textarea);
  textarea.value = 'intro';
  textarea.fire('input', { target: textarea });

  assert.deepEqual(hinted, ['intro<skills>skill</skills>']);
});

test('混合 tool_result 与 text 行内编辑缓存提示按整条下一可见文本估算', async () => {
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor: { kind: 'message', role: 'user', contentHash: 'hash', occurrence: 0 },
    role: 'user',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'A\nnote',
    effectiveText: 'A\nnote',
    originalTokens: 3,
    effectiveTokens: 3,
    status: 'unchanged',
  };
  const toast = new FakeNode('div');
  const hintSessionId = ['session', 'cache', 'hint', 'mixed'].join('-');
  const editorSource = await loadWebAppSource(new URL('../web/editor.ts', import.meta.url));
  const editorSandbox: Record<string, unknown> = {
    AbortSignal,
    document: {
      getElementById: (id: string) => (id === 'toast-region' ? toast : new FakeNode('div')),
      createElement: (tag: string) => new FakeNode(tag),
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        state: {
          sessionId: hintSessionId,
          enabled: false,
          draft: { ops: [], presetIds: [] },
          active: { ops: [], presetIds: [] },
          draftRevision: 0,
          activeRevision: 0,
          updatedAt: null,
          appliedAt: null,
        },
        settings: {
          edit: { defaultApplyMode: 'manual', toolPlaceholderTemplate: '' },
          pi: { writebackEnabled: false, writebackMode: 'export-branch' },
        },
        presets: [],
        preview: {
          baselineSource: 'pi-current',
          totalOriginalTokens: 3,
          totalEffectiveTokens: 3,
          tokenDelta: 0,
          earliestChangedIndex: null,
          changedCount: 0,
          deletedCount: 0,
          modifiedCount: 0,
          placeholderCount: 0,
          strippedReasoningCount: 0,
          unmatchedOps: 0,
          items: [item],
        },
      }),
    }),
  };
  runWebApp(`${editorSource}\nglobalThis.__editor = __exports;`, editorSandbox);
  const editor = editorSandbox.__editor as typeof import('../web/editor.ts');
  await editor.loadSessionEditState(hintSessionId, { silent: true, redraw: false });
  const message = {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'call-1',
        content: [{ type: 'text', text: 'A' }],
      },
      { type: 'text', text: 'note' },
    ],
  };
  const liveHooks = editor.createContextEditRenderHooks([message]);
  assert.ok(liveHooks?.estimateInlineCacheHint, toast.textContent);

  const wholeTextHint = liveHooks.estimateInlineCacheHint(0, 'A\nnot!');
  assert.match(wholeTextHint, /无法通过轮次回本/);
  assert.match(liveHooks.estimateInlineCacheHint(0, 'not!'), /赚回/);

  const { root } = await renderEditableMessage(
    message,
    item,
    [],
    liveHooks.estimateInlineCacheHint,
  );
  const textBlocks = descendants(root).filter((node) => node.dataset.blockKind === 'text');
  assert.equal(textBlocks.length, 1);
  const body = textBlocks[0]?.children.find((child) => child.className === 'block-body');
  assert(body);
  body.fire('dblclick', {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: body,
  });
  const textarea = descendants(textBlocks[0]!).find((node) => node.tagName === 'textarea');
  assert(textarea);
  textarea.value = 'not!';
  textarea.fire('input', { target: textarea });

  const meta = descendants(textBlocks[0]!).find((node) =>
    node.className.includes('inline-edit-meta'),
  );
  assert(meta);
  assert.ok(meta.textContent.includes(wholeTextHint));
  assert.doesNotMatch(meta.textContent, /赚回/);
});

test('清空行内文本时不显示不可靠的缓存估算提示', async () => {
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor: { kind: 'message', role: 'user', contentHash: 'hash', occurrence: 0 },
    role: 'user',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'long text',
    effectiveText: 'long text',
    originalTokens: 4,
    effectiveTokens: 4,
    status: 'unchanged',
  };
  const estimatedTexts: string[] = [];
  const { root } = await renderEditableMessage(
    { role: 'user', content: 'long text' },
    item,
    [],
    (_index, nextText) => {
      estimatedTexts.push(nextText);
      return 'SHOULD NOT SHOW';
    },
  );
  const textBlocks = descendants(root).filter((node) => node.dataset.blockKind === 'text');
  assert.equal(textBlocks.length, 1);
  const body = textBlocks[0]?.children.find((child) => child.className === 'block-body');
  assert(body);
  body.fire('dblclick', {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: body,
  });
  const textarea = descendants(textBlocks[0]!).find((node) => node.tagName === 'textarea');
  assert(textarea);
  textarea.value = '';
  textarea.fire('input', { target: textarea });

  assert.deepEqual(estimatedTexts, []);
  const meta = descendants(textBlocks[0]!).find((node) =>
    node.className.includes('inline-edit-meta'),
  );
  assert(meta);
  assert.equal(meta.textContent.includes('SHOULD NOT SHOW'), false);
});

test('启用 builtin-strip-old-reasoning 等既有改动时隐藏内联缓存提示', async () => {
  const stripped: ContextEditPreviewItem = {
    index: 0,
    anchor: { kind: 'message', role: 'assistant', contentHash: 'a', occurrence: 0 },
    role: 'assistant',
    hasReasoning: true,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'thinking\nanswer',
    effectiveText: 'answer',
    originalTokens: 20,
    effectiveTokens: 4,
    status: 'reasoning-stripped',
    reasoningStripped: true,
    source: 'preset',
    opId: 'builtin-strip-old-reasoning',
  };
  const target: ContextEditPreviewItem = {
    index: 1,
    anchor: { kind: 'message', role: 'user', contentHash: 'b', occurrence: 0 },
    role: 'user',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'hello',
    effectiveText: 'hello',
    originalTokens: 2,
    effectiveTokens: 2,
    status: 'unchanged',
  };
  const toast = new FakeNode('div');
  const hintSessionId = ['session', 'preset', 'hint'].join('-');
  const editorSource = await loadWebAppSource(new URL('../web/editor.ts', import.meta.url));
  const editorSandbox: Record<string, unknown> = {
    AbortSignal,
    document: {
      getElementById: (id: string) => (id === 'toast-region' ? toast : new FakeNode('div')),
      createElement: (tag: string) => new FakeNode(tag),
    },
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        state: {
          sessionId: hintSessionId,
          enabled: false,
          draft: { ops: [], presetIds: ['builtin-strip-old-reasoning'] },
          active: { ops: [], presetIds: ['builtin-strip-old-reasoning'] },
          draftRevision: 0,
          activeRevision: 0,
          updatedAt: null,
          appliedAt: null,
        },
        settings: {
          edit: { defaultApplyMode: 'manual', toolPlaceholderTemplate: '' },
          pi: { writebackEnabled: false, writebackMode: 'export-branch' },
        },
        presets: [],
        preview: {
          baselineSource: 'pi-current',
          totalOriginalTokens: 22,
          totalEffectiveTokens: 6,
          tokenDelta: -16,
          earliestChangedIndex: 0,
          changedCount: 1,
          deletedCount: 0,
          modifiedCount: 0,
          placeholderCount: 0,
          strippedReasoningCount: 1,
          unmatchedOps: 0,
          cacheImpact: {
            status: 'payback',
            preservedPrefixTokens: 0,
            invalidatedTokens: 412,
            savedTokensPerTurn: 16,
            pricingSource: 'assumed',
            model: null,
            provider: null,
            period: null,
            rates: null,
            rebuildToReadRatio: 10,
            cacheMissPenaltyUsd: null,
            nextTurnNetExtraUsd: null,
            savingPerTurnUsd: null,
            nextTurnExtraCacheReadEqTokens: 0,
            breakEvenTurns: 26,
          },
          items: [stripped, target],
        },
      }),
    }),
  };
  runWebApp(`${editorSource}\nglobalThis.__editor = __exports;`, editorSandbox);
  const editor = editorSandbox.__editor as typeof import('../web/editor.ts');
  await editor.loadSessionEditState(hintSessionId, { silent: true, redraw: false });
  const messages = [
    { role: 'assistant', content: 'answer' },
    { role: 'user', content: 'hello' },
  ];
  const liveHooks = editor.createContextEditRenderHooks(messages);
  assert.ok(liveHooks?.estimateInlineCacheHint, toast.textContent);
  assert.equal(liveHooks.estimateInlineCacheHint(1, 'HELLO'), '');

  const { root } = await renderEditableMessage(
    messages[1]!,
    target,
    [],
    liveHooks.estimateInlineCacheHint,
    1,
  );
  const body = descendants(root).find((node) => node.className === 'block-body');
  assert(body);
  body.fire('dblclick', {
    preventDefault: () => {},
    stopPropagation: () => {},
    target: body,
  });
  const textarea = descendants(root).find((node) => node.tagName === 'textarea');
  assert(textarea);
  textarea.value = 'HELLO';
  textarea.fire('input', { target: textarea });
  const meta = descendants(root).find((node) => node.className.includes('inline-edit-meta'));
  assert(meta);
  assert.doesNotMatch(meta.textContent, /缓存失效|赚回|Cache miss|Breaks even/);
});

test('普通早期删除后编辑后续消息仍显示内联缓存赚回提示', async () => {
  const deleted = previewItem({
    index: 0,
    role: 'assistant',
    originalText: 'old',
    originalTokens: 2000,
    effectiveText: '',
    effectiveTokens: 0,
    status: 'deleted',
  });
  const target = previewItem({
    index: 1,
    role: 'user',
    originalText: 'hello',
    originalTokens: 2,
    effectiveText: 'hello',
    effectiveTokens: 2,
  });
  const tail = previewItem({
    index: 2,
    role: 'assistant',
    originalText: 'tail',
    originalTokens: 3000,
  });
  const estimateInlineCacheHint = await loadEditorInlineHintHooks({
    preview: {
      baselineSource: 'pi-current',
      totalOriginalTokens: 5002,
      totalEffectiveTokens: 3002,
      tokenDelta: -16,
      earliestChangedIndex: 0,
      changedCount: 1,
      deletedCount: 1,
      modifiedCount: 0,
      placeholderCount: 0,
      strippedReasoningCount: 0,
      unmatchedOps: 0,
      cacheImpact: assumedCacheImpactFixture(),
      items: [deleted, target, tail],
    },
    messages: [
      { role: 'assistant', content: 'old' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'tail' },
    ],
  });
  assert.match(estimateInlineCacheHint(1, 'short'), /约 \d+ 轮赚回/);
});

test('缩短较长英文普通消息文本时内联缓存提示为赚回而非净增体积', async () => {
  // Longer English prose fixture; shortening gives server payback.
  const original =
    'Filter sessions by agent or project directory and sort by estimated cost. Open a session, switch from the conversation to a single request, and use the treemap to compare system instructions, tool definitions, and message history.';
  const shortened = original.replace('and message history.', 'and history.');
  const target = previewItem({
    index: 0,
    role: 'user',
    originalText: original,
    originalTokens: 43,
  });
  const estimateInlineCacheHint = await loadEditorInlineHintHooks({
    preview: {
      baselineSource: 'pi-current',
      totalOriginalTokens: 43,
      totalEffectiveTokens: 43,
      tokenDelta: 0,
      earliestChangedIndex: null,
      changedCount: 0,
      deletedCount: 0,
      modifiedCount: 0,
      placeholderCount: 0,
      strippedReasoningCount: 0,
      unmatchedOps: 0,
      cacheImpact: assumedCacheImpactFixture(),
      items: [target],
    },
    messages: [{ role: 'user', content: original }],
  });
  const hint = estimateInlineCacheHint(0, shortened);
  assert.match(hint, /约 \d+ 轮赚回/);
  assert.doesNotMatch(hint, /净增体积|无法通过轮次回本/);
});

test('deletedCallIds 边界隐藏内联缓存提示', async () => {
  const modified = previewItem({
    index: 0,
    role: 'assistant',
    originalText: 'prefix answer',
    originalTokens: 50,
    effectiveText: 'prefix answer',
    effectiveTokens: 40,
    status: 'modified',
    deletedCallIds: ['call_1'],
  });
  const target = previewItem({
    index: 1,
    role: 'user',
    originalText: 'hello',
    originalTokens: 2,
  });
  const estimateInlineCacheHint = await loadEditorInlineHintHooks({
    preview: {
      baselineSource: 'pi-current',
      totalOriginalTokens: 52,
      totalEffectiveTokens: 42,
      tokenDelta: -16,
      earliestChangedIndex: 0,
      changedCount: 1,
      deletedCount: 0,
      modifiedCount: 1,
      placeholderCount: 0,
      strippedReasoningCount: 0,
      unmatchedOps: 0,
      cacheImpact: assumedCacheImpactFixture(),
      items: [modified, target],
    },
    messages: [
      { role: 'assistant', content: 'prefix answer' },
      { role: 'user', content: 'hello' },
    ],
    activeOps: [
      { id: 'delete-call', op: 'delete', anchor: { kind: 'tool_call', callId: 'call_1' } },
    ],
  });
  assert.equal(estimateInlineCacheHint(1, 'HELLO'), '');
});

test('存在未反映在 preview.items 的插入变更时隐藏内联缓存提示', async () => {
  const target = previewItem({
    index: 0,
    role: 'user',
    originalText: 'hello',
    originalTokens: 2,
  });
  const estimateInlineCacheHint = await loadEditorInlineHintHooks({
    preview: {
      baselineSource: 'pi-current',
      totalOriginalTokens: 2,
      totalEffectiveTokens: 2,
      tokenDelta: -16,
      earliestChangedIndex: null,
      changedCount: 0,
      deletedCount: 0,
      modifiedCount: 0,
      placeholderCount: 0,
      strippedReasoningCount: 0,
      unmatchedOps: 0,
      cacheImpact: { ...assumedCacheImpactFixture(), status: 'no-change' },
      items: [target],
    },
    messages: [{ role: 'user', content: 'hello' }],
    draftOps: [
      {
        id: 'insert-1',
        op: 'insert_after',
        anchor: { kind: 'tail' },
        role: 'user',
        text: 'inserted',
      },
    ],
  });
  assert.equal(estimateInlineCacheHint(0, 'HELLO'), '');
});

function inlineHintPreview(items: ContextEditPreviewItem[]): ContextEditPreviewResult {
  const totalOriginalTokens = items.reduce((sum, item) => sum + item.originalTokens, 0);
  const totalEffectiveTokens = items.reduce((sum, item) => sum + item.effectiveTokens, 0);
  return {
    baselineSource: 'pi-current',
    totalOriginalTokens,
    totalEffectiveTokens,
    tokenDelta: totalEffectiveTokens - totalOriginalTokens,
    earliestChangedIndex: null,
    changedCount: 0,
    deletedCount: 0,
    modifiedCount: 0,
    placeholderCount: 0,
    strippedReasoningCount: 0,
    unmatchedOps: 0,
    cacheImpact: assumedCacheImpactFixture(),
    items,
  };
}

test('早期删除含工具调用消息后编辑后续文本仍显示内联缓存提示', async () => {
  const deletedCallMessage = previewItem({
    index: 0,
    role: 'assistant',
    originalText: 'call old tool',
    originalTokens: 3000,
    effectiveText: '',
    effectiveTokens: 0,
    status: 'deleted',
    hasToolCalls: true,
  });
  const target = previewItem({
    index: 1,
    role: 'user',
    originalText: 'hello',
    originalTokens: 2,
  });
  const tail = previewItem({
    index: 2,
    role: 'assistant',
    originalText: 'tail',
    originalTokens: 4000,
  });
  const estimateInlineCacheHint = await loadEditorInlineHintHooks({
    preview: inlineHintPreview([deletedCallMessage, target, tail]),
    messages: [
      { role: 'assistant', content: 'call old tool' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'tail' },
    ],
  });
  const hint = estimateInlineCacheHint(1, 'short');
  assert.notEqual(hint, '');
  assert.match(hint, /缓存失效 ≈[\d,]+ tok/);
  assert.match(hint, /约 \d+ 轮赚回/);
});

test('带工具调用或思考的目标消息只改可见文本时仍显示内联缓存提示', async () => {
  const target = previewItem({
    index: 0,
    role: 'assistant',
    originalText: 'hello',
    originalTokens: 80,
    hasToolCalls: true,
    hasReasoning: true,
  });
  const estimateInlineCacheHint = await loadEditorInlineHintHooks({
    preview: inlineHintPreview([target]),
    messages: [{ role: 'assistant', content: 'hello' }],
  });
  const hint = estimateInlineCacheHint(0, 'hello, expanded visible text!');
  assert.notEqual(hint, '');
  assert.match(hint, /缓存失效 ≈\d+ tok/);
  assert.match(hint, /无法通过轮次回本/);
});

test('英文改写为更短中文跨密度时显示中性不确定缓存提示', async () => {
  const original =
    'Filter sessions by agent or project directory and sort by estimated cost. Open a session and inspect the request treemap view for context instructions and tools.';
  const chinese =
    '按代理或项目目录筛选会话，按预估成本排序，打开会话并查看请求矩形树图，比较系统指令、工具定义和消息历史。';
  const target = previewItem({
    index: 0,
    role: 'user',
    originalText: original,
    originalTokens: 25,
  });
  const estimateInlineCacheHint = await loadEditorInlineHintHooks({
    preview: inlineHintPreview([target]),
    messages: [{ role: 'user', content: original }],
  });
  const hint = estimateInlineCacheHint(0, chinese);
  assert.match(hint, /缓存失效 ≈\d+ tok/);
  assert.match(hint, /估算偏差较大，暂不判断回本/);
  assert.doesNotMatch(hint, /赚回|净增体积|无法通过轮次回本/);
});
