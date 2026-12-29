import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  BlockSelectUnit,
  ContextEditPreviewItem,
  LoomSettings,
  LoomSettingsResponse,
  SessionContextEditResponse,
} from '../web/types.ts';
import { loadWebAppSource, runWebApp } from './load-web-app.ts';

class FakeElement {
  textContent = '';
  className = '';
  disabled = false;
  hidden = false;
  type = '';
  value = '';
  checked = false;
  id = '';
  name = '';
  maxLength = 0;
  style: Record<string, string> = {};
  children: FakeElement[] = [];
  private attrs = new Map<string, string>();
  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  replaceChildren(...children: FakeElement[]) {
    this.children = children;
    this.textContent = '';
  }
  addEventListener(name: string, listener: () => unknown) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
  }
  append(...children: (FakeElement | string)[]) {
    for (const child of children) {
      if (typeof child !== 'string') {
        this.children.push(child);
        continue;
      }
      const text = new FakeElement();
      text.textContent = child;
      this.children.push(text);
    }
  }
  click() {
    if (this.disabled) return;
    this.fire('click');
  }
  fire(name: string) {
    for (const listener of this.listeners.get(name) ?? []) void listener();
  }
  findById(id: string): FakeElement | undefined {
    if (this.id === id) return this;
    for (const child of this.children) {
      const found = child.findById(id);
      if (found) return found;
    }
    return undefined;
  }
  private listeners = new Map<string, Array<() => unknown>>();
  text(): string {
    return this.textContent + this.children.map((child) => child.text()).join('');
  }
  findByText(text: string): FakeElement | undefined {
    if (this.textContent.includes(text)) return this;
    for (const child of this.children) {
      const found = child.findByText(text);
      if (found) return found;
    }
    return undefined;
  }
}

const settings: LoomSettings = {
  edit: { defaultApplyMode: 'manual', toolPlaceholderTemplate: '' },
  pi: { writebackEnabled: false, writebackMode: 'export-branch' },
};

function previewItem(index: number, role: string, content: string): ContextEditPreviewItem {
  return {
    index,
    anchor: { kind: 'message', role, contentHash: `hash-${index}`, occurrence: 0 },
    role,
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: content,
    effectiveText: content,
    originalTokens: 3,
    effectiveTokens: 3,
    status: 'unchanged',
  };
}

function editResponse(
  sessionId: string,
  items: ContextEditPreviewItem[] = [],
): SessionContextEditResponse {
  const tokens = items.reduce((sum, item) => sum + item.originalTokens, 0);
  return {
    state: {
      sessionId,
      enabled: false,
      draft: { ops: [], presetIds: [] },
      active: { ops: [], presetIds: [] },
      draftRevision: 0,
      activeRevision: 0,
      updatedAt: null,
      appliedAt: null,
    },
    settings,
    presets: [],
    preview: {
      baselineSource: 'pi-current',
      totalOriginalTokens: tokens,
      totalEffectiveTokens: tokens,
      tokenDelta: 0,
      earliestChangedIndex: null,
      changedCount: 0,
      deletedCount: 0,
      modifiedCount: 0,
      placeholderCount: 0,
      strippedReasoningCount: 0,
      unmatchedOps: 0,
      items,
    },
  };
}

type FetchInit = {
  method?: string;
  body?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
};
type FetchStub = (input: string, init?: FetchInit) => Promise<unknown>;

async function loadEditor() {
  const source = await loadWebAppSource(new URL('../web/editor.ts', import.meta.url));
  const toastRegion = new FakeElement();
  const requests: Array<{ input: string; init?: FetchInit | undefined }> = [];
  let fetchStub: FetchStub = async () => editResponse('session');
  const sandbox: Record<string, unknown> = {
    AbortSignal,
    document: {
      getElementById: (id: string) => (id === 'toast-region' ? toastRegion : null),
      createElement: () => new FakeElement(),
    },
    fetch: (input: string, init?: FetchInit) => {
      requests.push({ input, init });
      return fetchStub(input, init);
    },
  };
  runWebApp(`${source}\nglobalThis.__editor = __exports;`, sandbox);
  const editor = sandbox.__editor as typeof import('../web/editor.ts');
  return {
    editor,
    toastRegion,
    requests,
    setFetch(stub: FetchStub) {
      fetchStub = stub;
    },
  };
}

const ok = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('切换会话后加载失败：清空旧会话编辑态并提示', async () => {
  const { editor, toastRegion, setFetch } = await loadEditor();
  setFetch(async () => ok(editResponse('session-a')));
  await editor.loadSessionEditState('session-a', { silent: true, redraw: false });
  assert.equal(editor.getSessionEditData()?.state.sessionId, 'session-a');

  setFetch(async () => {
    throw new Error('boom');
  });
  await editor.loadSessionEditState('session-b', { silent: true, redraw: false });

  assert.equal(editor.getSessionEditData(), null);
  assert.match(toastRegion.children[0]?.textContent ?? '', /boom/);
});

test('返回状态会话不匹配：拒绝落盘并提示', async () => {
  const { editor, toastRegion, setFetch } = await loadEditor();
  setFetch(async () => ok(editResponse('session-a')));

  await editor.loadSessionEditState('session-b', { silent: true, redraw: false });

  assert.equal(editor.getSessionEditData(), null);
  assert.match(toastRegion.children[0]?.textContent ?? '', /与当前会话不一致/);
});

test('慢请求在切换会话后才返回：旧会话状态不得落地', async () => {
  const { editor, setFetch } = await loadEditor();
  let resolveA: ((body: unknown) => void) | undefined;
  setFetch(
    async () =>
      new Promise((resolveLog) => {
        resolveA = resolveLog;
      }),
  );
  const pendingA = editor.loadSessionEditState('session-a', { silent: true, redraw: false });
  setFetch(async () => {
    throw new Error('boom');
  });
  await editor.loadSessionEditState('session-b', { silent: true, redraw: false });
  resolveA?.(ok(editResponse('session-a')));
  await pendingA;

  assert.equal(editor.getSessionEditData(), null);
});

test('预览条数与展示消息不一致：禁用勾选并拒绝删除写入', async () => {
  const { editor, toastRegion, requests, setFetch } = await loadEditor();
  setFetch(async () =>
    ok(
      editResponse('session-a', [
        previewItem(0, 'user', 'hello'),
        previewItem(1, 'assistant', 'world'),
      ]),
    ),
  );
  await editor.loadSessionEditState('session-a', { silent: true, redraw: false });
  const messages = [{ role: 'user', content: 'hello' }];
  const hooks = editor.createContextEditRenderHooks(messages);
  const panel = editor.buildPiCurrentEditPanel() as unknown as FakeElement | null;
  assert.ok(hooks);
  assert.ok(panel);
  assert.equal(hooks.itemsByIndex.size, 0);
  assert.ok(panel.findByText('展示消息与编辑基线不一致'));

  const units = editor.getSelectableUnitsForIndexes([0]);
  assert.equal(units.length, 0);
  hooks.toggleUnits(
    [
      {
        id: 'm:0:whole',
        kind: 'message',
        messageIndex: 0,
        label: '消息',
        tokens: 3,
      } satisfies BlockSelectUnit,
    ],
    true,
  );
  const deleteBtn = panel.findByText('删除所选');
  assert.ok(deleteBtn);
  deleteBtn.click();
  await settle();

  assert.match(toastRegion.children[0]?.textContent ?? '', /已禁用勾选和删除操作/);
  assert.equal(
    requests.filter((request) => request.init?.method === 'PUT').length,
    0,
    '不应发出草稿写入',
  );
});

test('存在未匹配编辑操作时显示警告，全部匹配时不显示', async () => {
  const { editor, setFetch } = await loadEditor();
  const unmatched = editResponse('session-a', [previewItem(0, 'user', 'hello')]);
  unmatched.preview.unmatchedOps = 2;
  setFetch(async () => ok(unmatched));
  await editor.loadSessionEditState('session-a', { silent: true, redraw: false });
  const panel = editor.buildPiCurrentEditPanel() as unknown as FakeElement | null;
  assert.ok(panel);
  const warning = panel.findByText('当前预览有 2 条编辑操作未匹配当前基线，不会生效');
  assert.ok(warning);
  assert.equal(warning.className, 'editor-pill is-warn');

  setFetch(async () => ok(editResponse('session-a', [previewItem(0, 'user', 'hello')])));
  await editor.loadSessionEditState('session-a', { silent: true, redraw: false });
  const matchedPanel = editor.buildPiCurrentEditPanel() as unknown as FakeElement | null;
  assert.ok(matchedPanel);
  assert.equal(matchedPanel.findByText('未匹配当前基线'), undefined);
});

test('预览与展示消息角色错位：同样禁用索引写入', async () => {
  const { editor, setFetch } = await loadEditor();
  setFetch(async () => ok(editResponse('session-a', [previewItem(0, 'assistant', 'hi')])));
  await editor.loadSessionEditState('session-a', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks([{ role: 'user', content: 'hi' }]);
  assert.ok(hooks);
  assert.equal(hooks.itemsByIndex.size, 0);
});

test('对齐时勾选整个消息可正常写入删除草稿', async () => {
  const { editor, requests, setFetch } = await loadEditor();
  const response = editResponse('session-a', [previewItem(0, 'user', 'hello')]);
  setFetch(async () => ok(response));
  await editor.loadSessionEditState('session-a', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks([{ role: 'user', content: 'hello' }]);
  const panel = editor.buildPiCurrentEditPanel() as unknown as FakeElement | null;
  assert.ok(hooks);
  assert.ok(panel);
  assert.equal(hooks.itemsByIndex.size, 1);

  const units = editor.getSelectableUnitsForIndexes([0]);
  assert.equal(units.length, 1);
  const unit = units[0];
  assert.ok(unit);
  hooks.toggleUnits([unit], true);
  const deleteBtn = panel.findByText('删除所选');
  assert.ok(deleteBtn);
  assert.notEqual(deleteBtn.disabled, true);
  deleteBtn.click();
  await settle();

  const put = requests.filter((request) => request.init?.method === 'PUT');
  assert.equal(put.length, 1);
  const body = JSON.parse(String(put[0]?.init?.body)) as {
    plan: { ops: Array<{ op: string }> };
  };
  assert.equal(body.plan.ops[0]?.op, 'delete');
});

type ElementById = {
  getElementById(id: string): FakeElement;
  createElement(): FakeElement;
  createElementNS(): FakeElement;
  visibilityState: 'visible';
};

async function loadPiViews() {
  const source = await loadWebAppSource(new URL('../web/pi-views.ts', import.meta.url));
  const requests: string[] = [];
  const elements = new Map<string, FakeElement>();
  let fetchStub: FetchStub = async () => editResponse('session');
  const documentStub: ElementById = {
    getElementById(id: string) {
      let element = elements.get(id);
      if (!element) {
        element = new FakeElement();
        elements.set(id, element);
      }
      return element;
    },
    createElement: () => new FakeElement(),
    createElementNS: () => new FakeElement(),
    visibilityState: 'visible',
  };
  const sandbox: Record<string, unknown> = {
    AbortSignal,
    AbortController,
    URLSearchParams,
    document: documentStub,
    fetch: (input: string, init?: FetchInit) => {
      requests.push(input);
      return fetchStub(input, init);
    },
  };
  runWebApp(
    `${source}\nglobalThis.__piViews = __exports;\nglobalThis.__require = __require;`,
    sandbox,
  );
  const piViews = sandbox.__piViews as typeof import('../web/pi-views.ts');
  const editor = sandbox.__require as (id: string) => typeof import('../web/editor.ts');
  const editorPath = fileURLToPath(new URL('../web/editor.ts', import.meta.url));
  return {
    piViews,
    editorPath,
    getEditor: () => editor(editorPath),
    requests,
    setFetch(stub: FetchStub) {
      fetchStub = stub;
    },
  };
}

test('行内编辑期间快照变化不重载编辑状态（避免重建 DOM）', async () => {
  const { piViews, getEditor, requests, setFetch } = await loadPiViews();
  const editor = getEditor();
  const response = editResponse('session-s', [previewItem(0, 'user', 'hello')]);
  const snapshotId = 'snap-new';
  setFetch(async (input) => {
    if (input.startsWith('/api/pi/current')) {
      return ok({
        state: 'ready',
        instances: [],
        snapshotId,
        snapshot: {
          capturedAt: '2026-01-01T00:00:00Z',
          branchId: null,
          systemPrompt: '',
          messages: [],
          tools: [],
          model: null,
          thinkingLevel: null,
        },
      });
    }
    return ok(response);
  });

  await editor.loadSessionEditState('session-s', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks([{ role: 'user', content: 'hello' }]);
  assert.ok(hooks);
  const units = editor.getSelectableUnitsForIndexes([0]);
  const unit = units[0];
  assert.ok(unit);
  hooks.toggleUnits([unit], true);
  assert.equal(editor.isInlineEditing(), true);

  Object.assign(piViews.piEnv, {
    getSessionId: () => 'session-s',
    getMode: () => 'pi-current',
    isPageSuspended: () => false,
  });
  piViews.piState.currentSnapshotId = 'snap-old';
  piViews.piState.currentView = undefined;

  await piViews.renderPiCurrent(true);

  assert.equal(piViews.piState.currentSnapshotId, snapshotId);
  assert.equal(piViews.piState.pendingEditReload, 'session-s');
  assert.equal(
    requests.filter((input) => input.includes('/context-edit')).length,
    1,
    '仅初始加载，不应在编辑期间再次读取编辑状态',
  );
});

function settingsResponse(value: LoomSettings = settings): LoomSettingsResponse {
  return { settings: { edit: { ...value.edit }, pi: { ...value.pi } } };
}

async function loadSettingsPageModule() {
  const source = await loadWebAppSource(new URL('../web/settings.ts', import.meta.url));
  const elements = new Map<string, FakeElement>();
  let request = 0;
  let fetchStub: FetchStub = async () => ok(settingsResponse());
  const documentStub = {
    getElementById(id: string) {
      let element = elements.get(id);
      if (!element) {
        element = new FakeElement();
        elements.set(id, element);
      }
      return element;
    },
    createElement: () => new FakeElement(),
    createElementNS: () => new FakeElement(),
    visibilityState: 'visible',
  };
  const sandbox: Record<string, unknown> = {
    AbortSignal,
    AbortController,
    URLSearchParams,
    document: documentStub,
    fetch: (input: string, init?: FetchInit) => {
      request += 1;
      return fetchStub(input, init);
    },
  };
  runWebApp(`${source}\nglobalThis.__settings = __exports;`, sandbox);
  const settingsModule = sandbox.__settings as typeof import('../web/settings.ts');
  return {
    settingsModule,
    elements,
    get request() {
      return request;
    },
    setFetch(stub: FetchStub) {
      fetchStub = stub;
    },
  };
}

test('PUT 请求默认携带超时信号', async () => {
  const source = await loadWebAppSource(new URL('../web/dom.ts', import.meta.url));
  let captured: FetchInit | undefined;
  const sandbox: Record<string, unknown> = {
    AbortSignal,
    AbortController,
    fetch: async (_input: string, init?: FetchInit) => {
      captured = init;
      return ok({});
    },
  };
  runWebApp(`${source}\nglobalThis.__dom = __exports;`, sandbox);
  const dom = sandbox.__dom as typeof import('../web/dom.ts');
  await dom.api('/api/settings', { method: 'PUT', body: '{}' });
  assert.ok(captured?.signal, '事件写请求（PUT）必须带 AbortSignal 超时');
  assert.equal(captured.signal?.aborted, false);
});

test('设置保存并发：立即提示并回滚未保存的控件值', async () => {
  const { settingsModule, elements, setFetch } = await loadSettingsPageModule();
  let releaseFirst!: (value: unknown) => void;
  setFetch((_input, init) => {
    if (init?.method === 'PUT') {
      return new Promise((resolve) => {
        releaseFirst = resolve;
      });
    }
    return Promise.resolve(ok(settingsResponse()));
  });
  await settingsModule.openSettingsPage();
  const page = elements.get('settings-page');
  assert.ok(page);

  const applySelect = page.findById('setting-default-apply-mode');
  const templateInput = page.findById('setting-placeholder-template');
  assert.ok(applySelect && templateInput);
  applySelect.value = 'auto';
  applySelect.fire('change');

  templateInput.value = '新模板';
  const saveTemplate = page.findByText('保存模板');
  assert.ok(saveTemplate);
  saveTemplate.click();
  await settle();
  assert.match(elements.get('toast-region')?.text() ?? '', /正在保存上一项设置/);
  assert.ok(page.findById('setting-default-apply-mode')?.value === 'manual');

  releaseFirst(
    ok(
      settingsResponse({
        edit: { defaultApplyMode: 'auto', toolPlaceholderTemplate: '' },
        pi: settings.pi,
      }),
    ),
  );
  await settle();
  await settle();
  assert.equal(settingsModule.getCachedSettings()?.edit.defaultApplyMode, 'auto');
  assert.equal(settingsModule.getCachedSettings()?.edit.toolPlaceholderTemplate, '');
  assert.equal(page.findById('setting-default-apply-mode')?.value, 'auto');
});

test('设置保存失败：提示并回滚控件', async () => {
  const { settingsModule, elements, setFetch } = await loadSettingsPageModule();
  setFetch((_input, init) => {
    if (init?.method === 'PUT') return Promise.reject(new Error('disk full'));
    return Promise.resolve(ok(settingsResponse()));
  });
  await settingsModule.openSettingsPage();
  const page = elements.get('settings-page');
  assert.ok(page);
  const applySelect = page.findById('setting-default-apply-mode');
  assert.ok(applySelect);
  applySelect.value = 'auto';
  applySelect.fire('change');
  await settle();
  await settle();

  assert.match(elements.get('toast-region')?.text() ?? '', /保存失败.*disk full/);
  assert.equal(settingsModule.getCachedSettings()?.edit.defaultApplyMode, 'manual');
  assert.equal(page.findById('setting-default-apply-mode')?.value, 'manual');
});

test('保存中的重复编辑操作：给出提示而不是静默丢弃', async () => {
  const { editor, toastRegion, setFetch } = await loadEditor();
  let release!: (value: unknown) => void;
  let putCount = 0;
  setFetch((_input, init) => {
    if (init?.method === 'PUT') {
      putCount += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    }
    return Promise.resolve(ok(editResponse('session-s', [previewItem(0, 'user', 'hello')])));
  });
  await editor.loadSessionEditState('session-s', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks([{ role: 'user', content: 'hello' }]);
  assert.ok(hooks);

  const first = hooks.onAction({ kind: 'revert_message', messageIndex: 0 });
  await settle();
  const second = hooks.onAction({ kind: 'revert_message', messageIndex: 0 });
  await settle();
  assert.match(toastRegion.text(), /正在保存上一次编辑操作/);
  assert.equal(await second, false);

  release(ok(editResponse('session-s', [previewItem(0, 'user', 'hello')])));
  assert.equal(await first, true);
  assert.equal(putCount, 1);
});

test('设置保存失败：保留模板输入框中未保存的文本', async () => {
  const { settingsModule, elements, setFetch } = await loadSettingsPageModule();
  setFetch((_input, init) => {
    if (init?.method === 'PUT') return Promise.reject(new Error('disk full'));
    return Promise.resolve(ok(settingsResponse()));
  });
  await settingsModule.openSettingsPage();
  const page = elements.get('settings-page');
  assert.ok(page);
  const templateInput = page.findById('setting-placeholder-template');
  const saveTemplate = page.findByText('保存模板');
  assert.ok(templateInput && saveTemplate);
  templateInput.value = '自定义占位 {name}';
  saveTemplate.click();
  await settle();
  await settle();
  assert.match(elements.get('toast-region')?.text() ?? '', /保存失败.*disk full/);
  assert.equal(page.findById('setting-placeholder-template')?.value, '自定义占位 {name}');
});

test('模板保存返回前继续输入：保留后续输入且不覆盖草稿', async () => {
  const { settingsModule, elements, setFetch } = await loadSettingsPageModule();
  let release!: (value: unknown) => void;
  setFetch((_input, init) => {
    if (init?.method === 'PUT') {
      return new Promise((resolve) => {
        release = resolve;
      });
    }
    return Promise.resolve(ok(settingsResponse()));
  });
  await settingsModule.openSettingsPage();
  const page = elements.get('settings-page');
  assert.ok(page);
  const templateInput = page.findById('setting-placeholder-template');
  const saveTemplate = page.findByText('保存模板');
  assert.ok(templateInput && saveTemplate);
  templateInput.value = '模板 A {name}';
  saveTemplate.click();
  await settle();
  templateInput.value = '模板 B {tokens}';
  templateInput.fire('input');
  release(
    ok({
      settings: {
        edit: { defaultApplyMode: 'manual', toolPlaceholderTemplate: '模板 A {name}' },
        pi: settings.pi,
      },
    }),
  );
  await settle();
  await settle();
  assert.equal(settingsModule.getCachedSettings()?.edit.toolPlaceholderTemplate, '模板 A {name}');
  assert.equal(page.findById('setting-placeholder-template')?.value, '模板 B {tokens}');
});

test('切换草稿生效方式不会清空未保存的占位模板草稿', async () => {
  const { settingsModule, elements, setFetch } = await loadSettingsPageModule();
  setFetch((_input, init) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as { edit: typeof settings.edit };
      return Promise.resolve(ok({ settings: { edit: body.edit, pi: settings.pi } }));
    }
    return Promise.resolve(ok(settingsResponse()));
  });
  await settingsModule.openSettingsPage();
  const page = elements.get('settings-page');
  assert.ok(page);
  const templateInput = page.findById('setting-placeholder-template');
  const applySelect = page.findById('setting-default-apply-mode');
  assert.ok(templateInput && applySelect);
  templateInput.value = '未保存草稿 {name}';
  templateInput.fire('input');
  applySelect.value = 'auto';
  applySelect.fire('change');
  await settle();
  await settle();
  assert.equal(settingsModule.getCachedSettings()?.edit.defaultApplyMode, 'auto');
  assert.equal(page.findById('setting-placeholder-template')?.value, '未保存草稿 {name}');
});

test('设置页展示真实服务与存储信息、代理地址生成器且不含开发占位文案', async () => {
  const { settingsModule, elements, setFetch } = await loadSettingsPageModule();
  setFetch(() =>
    Promise.resolve(
      ok({
        ...settingsResponse(),
        info: {
          version: '0.1.1',
          pid: 24680,
          dataDir: '/tmp/loom-data',
          diagnosticLog: '/tmp/loom-data/recording.jsonl',
          piRoots: ['/tmp/.pi/agent/sessions'],
          dshRoots: ['/tmp/.dsh/sessions'],
          proxyBase: 'http://127.0.0.1:18900/proxy/',
          storage: {
            databaseBytes: 2 * 1024 * 1024,
            walBytes: 512 * 1024,
            backupBytes: 1024 * 1024,
            logBytes: 64 * 1024,
            otherBytes: 0,
            totalBytes: 3 * 1024 * 1024 + 576 * 1024,
            backupCount: 2,
          },
        },
      }),
    ),
  );
  await settingsModule.openSettingsPage();
  const page = elements.get('settings-page');
  assert.ok(page);
  const fullText = page.text();
  assert.match(fullText, /v0\.1\.1/);
  assert.match(fullText, /PID 24680/);
  assert.match(fullText, /2\.00 MiB/);
  assert.match(fullText, /2 份备份/);
  assert.match(fullText, /DSH 同步目录/);
  assert.match(fullText, /\/tmp\/\.dsh\/sessions/);
  assert.doesNotMatch(fullText, /下一里程碑|Hermes/);
  assert.equal(page.findById('setting-pi-writeback-enabled'), undefined);
  assert.ok(page.findById('setting-language'));
  assert.ok(page.findById('setting-theme'));

  // Proxy URL builder reacts to preset chip click and invalid input
  const anthropicChip = page.findById('setting-proxy-preset-anthropic');
  const upstreamInput = page.findById('setting-proxy-upstream');
  assert.ok(anthropicChip && upstreamInput);
  anthropicChip.click();
  assert.equal(upstreamInput.value, 'https://api.anthropic.com');
  assert.match(
    page.text(),
    /http:\/\/127\.0\.0\.1:18900\/proxy\/https%3A%2F%2Fapi\.anthropic\.com/,
  );

  upstreamInput.value = 'not-a-url';
  upstreamInput.fire('input');
  assert.match(page.text(), /请输入有效的 http:\/\/ 或 https:\/\/ 上游地址/);
});

test('设置页自动检测 Agent 安装状态并支持一键接入/断开与重新检测', async () => {
  const { settingsModule, elements, setFetch } = await loadSettingsPageModule();
  let piConnected = false;
  let dshWebConnected = false;
  let agentGetCount = 0;
  const toggleCalls: Array<Record<string, unknown>> = [];

  const buildAgentsPayload = () => ({
    detectedAt: '2026-12-26T00:00:00.000Z',
    agents: [
      {
        id: 'pi',
        name: 'Pi',
        installed: true,
        binaryPath: '/usr/local/bin/pi',
        configDir: '/tmp/.pi/agent',
        configDirExists: true,
        connected: piConnected,
        connectionKind: piConnected ? 'managed-shim' : 'none',
        canToggle: true,
        installCommand: 'pi install npm:context-loom',
        uninstallCommand: 'pi remove npm:context-loom',
      },
      {
        id: 'dsh',
        name: 'DeepSeek Harness (DSH)',
        installed: true,
        binaryPath: '/usr/local/bin/dsh',
        configDir: '/tmp/.dsh',
        configDirExists: true,
        connected: dshWebConnected,
        connectionKind: dshWebConnected ? 'dsh-bundle' : 'none',
        canToggle: true,
        installCommand: 'dsh plugin --profile web add context-loom',
        uninstallCommand: 'dsh plugin --profile web remove context-loom',
        profiles: [
          {
            name: 'web',
            dir: '/tmp/.dsh/profiles/web',
            initialized: true,
            connected: dshWebConnected,
            installedDependency: dshWebConnected,
          },
          {
            name: 'desktop',
            dir: '/tmp/.dsh/profiles/desktop',
            initialized: false,
            connected: false,
            installedDependency: false,
            desktopManaged: true,
          },
        ],
      },
    ],
  });

  setFetch((input, init) => {
    if (input === '/api/agents') {
      agentGetCount += 1;
      return Promise.resolve(ok(buildAgentsPayload()));
    }
    if (input === '/api/agents/toggle' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as {
        agent: string;
        enabled: boolean;
        profile?: string;
      };
      toggleCalls.push(body);
      if (body.agent === 'pi') piConnected = body.enabled;
      if (body.agent === 'dsh' && body.profile === 'web') dshWebConnected = body.enabled;
      const payload = buildAgentsPayload();
      const target = payload.agents.find((item) => item.id === body.agent);
      return Promise.resolve(ok({ agent: target, agents: payload.agents, message: 'ok' }));
    }
    return Promise.resolve(ok(settingsResponse()));
  });

  await settingsModule.openSettingsPage();
  const page = elements.get('settings-page');
  assert.ok(page);
  assert.equal(agentGetCount, 1);
  const agentsCard = page.findById('settings-agent-integrations');
  assert.ok(agentsCard);
  const shell = page.children[0];
  assert.equal(shell?.children[1], agentsCard, 'Agent 接入卡片应位于设置页最顶端');
  assert.match(page.text(), /已检测 2 个 · 已接入 0 个/);

  // Agent Integrations section starts collapsed by default and expands on toggle.
  const agentsBody = page.findById('settings-agent-integrations-body');
  const agentsToggle = page.findById('setting-agents-toggle');
  assert.ok(agentsBody && agentsToggle);
  assert.equal(agentsBody.hidden, true, 'Agent 接入默认应收起');
  assert.equal(agentsToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(agentsToggle.text(), '展开');
  agentsToggle.click();
  assert.equal(page.findById('settings-agent-integrations-body')?.hidden, false);
  assert.equal(page.findById('setting-agents-toggle')?.getAttribute('aria-expanded'), 'true');
  assert.equal(page.findById('setting-agents-toggle')?.text(), '收起');

  assert.match(page.text(), /\/usr\/local\/bin\/pi/);
  assert.match(page.text(), /\/usr\/local\/bin\/dsh/);

  // Preserve unsaved placeholder template draft across agent toggles
  const templateInput = page.findById('setting-placeholder-template');
  assert.ok(templateInput);
  templateInput.value = '保留草稿 {name}';
  templateInput.fire('input');

  // Connect Pi
  const piBtn = page.findById('agent-toggle-pi');
  assert.ok(piBtn);
  assert.equal(piBtn.text(), '一键接入');
  piBtn.click();
  await settle();
  await settle();
  assert.deepEqual(toggleCalls[0], { agent: 'pi', enabled: true });
  assert.equal(page.findById('agent-toggle-pi')?.text(), '断开接入');
  assert.match(elements.get('toast-region')?.text() ?? '', /已接入 Pi/);
  assert.equal(page.findById('setting-placeholder-template')?.value, '保留草稿 {name}');

  // Uninitialized DSH desktop profile button is disabled; web profile is clickable
  const dshDesktopBtn = page.findById('agent-toggle-dsh-desktop');
  const dshWebBtn = page.findById('agent-toggle-dsh-web');
  assert.ok(dshDesktopBtn && dshWebBtn);
  assert.equal(dshDesktopBtn.disabled, true);
  assert.equal(dshWebBtn.disabled, false);

  dshWebBtn.click();
  await settle();
  await settle();
  assert.deepEqual(toggleCalls[1], { agent: 'dsh', enabled: true, profile: 'web' });
  assert.equal(page.findById('agent-toggle-dsh-web')?.text(), '断开接入');
  assert.match(page.text(), /已检测 2 个 · 已接入 2 个/);
  assert.match(elements.get('toast-region')?.text() ?? '', /已接入 DSH（web）/);

  // Re-detect button triggers a fresh GET /api/agents
  const redetectBtn = page.findById('setting-agents-redetect');
  assert.ok(redetectBtn);
  redetectBtn.click();
  await settle();
  await settle();
  assert.equal(agentGetCount, 2);
  assert.match(elements.get('toast-region')?.text() ?? '', /已重新检测本机 Agent/);
});

test('设置页服务与存储概览默认只展示统计数据，展开后显示路径与维护说明', async () => {
  const { settingsModule, elements, setFetch } = await loadSettingsPageModule();
  setFetch((input) => {
    if (input === '/api/agents') {
      return Promise.resolve(ok({ detectedAt: '2026-12-29T00:00:00.000Z', agents: [] }));
    }
    return Promise.resolve(
      ok({
        ...settingsResponse(),
        info: {
          version: '0.2.0',
          pid: 12345,
          dataDir: '/tmp/.context-loom',
          diagnosticLog: '/tmp/.context-loom/loom.log',
          piRoots: ['/tmp/.pi/agent/sessions'],
          dshRoots: [],
          proxyBase: 'http://127.0.0.1:18900',
          storage: {
            databaseBytes: 10 * 1024 * 1024,
            walBytes: 0,
            logBytes: 4096,
            backupBytes: 0,
            backupCount: 0,
            otherBytes: 0,
            totalBytes: 10 * 1024 * 1024 + 4096,
          },
        },
      }),
    );
  });

  await settingsModule.openSettingsPage();
  const page = elements.get('settings-page');
  assert.ok(page);

  const statsGrid = page.findById('settings-service-stats');
  const detailsBody = page.findById('settings-service-details-body');
  const detailsToggle = page.findById('setting-service-details-toggle');
  assert.ok(statsGrid && detailsBody && detailsToggle);
  assert.equal(statsGrid.hidden, false, '统计数据卡片应始终显示');
  assert.match(statsGrid.text(), /v0\.2\.0/);
  assert.match(statsGrid.text(), /PID 12345/);
  assert.equal(detailsBody.hidden, true, '服务与存储概览下半部分默认应收起');
  assert.equal(detailsToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(detailsToggle.getAttribute('aria-controls'), 'settings-service-details-body');
  assert.equal(detailsToggle.text(), '展开详情');

  // Preserve unsaved placeholder template draft across details toggle
  const templateInput = page.findById('setting-placeholder-template');
  assert.ok(templateInput);
  templateInput.value = '保留草稿 {tokens}';
  templateInput.fire('input');

  detailsToggle.click();
  const expandedBody = page.findById('settings-service-details-body');
  const expandedToggle = page.findById('setting-service-details-toggle');
  assert.ok(expandedBody && expandedToggle);
  assert.equal(expandedBody.hidden, false);
  assert.equal(expandedToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(expandedToggle.text(), '收起详情');
  assert.match(expandedBody.text(), /\/tmp\/\.context-loom/);
  assert.match(expandedBody.text(), /loom storage report/);
  assert.equal(page.findById('setting-placeholder-template')?.value, '保留草稿 {tokens}');

  // Re-opening Settings resets the details section back to collapsed
  await settingsModule.openSettingsPage();
  assert.equal(page.findById('settings-service-details-body')?.hidden, true);
  assert.equal(
    page.findById('setting-service-details-toggle')?.getAttribute('aria-expanded'),
    'false',
  );
});

test('勾选消息后点击仅看保留内容与打开行内编辑时点击应用均能触发重绘', async () => {
  const { editor, setFetch } = await loadEditor();
  let redraws = 0;
  const forceFlags: boolean[] = [];
  editor.editorEnv.onRedraw = (options) => {
    redraws += 1;
    forceFlags.push(options?.force === true);
  };
  const dirty = editResponse('session-r', [previewItem(0, 'user', 'hello')]);
  dirty.state.draft.ops = [
    { id: 'op-1', op: 'delete', anchor: previewItem(0, 'user', 'hello').anchor },
  ];
  setFetch((_input, init) => {
    if (init?.method === 'POST') {
      return Promise.resolve(ok(editResponse('session-r', [previewItem(0, 'user', 'hello')])));
    }
    return Promise.resolve(ok(dirty));
  });
  await editor.loadSessionEditState('session-r', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks([{ role: 'user', content: 'hello' }]);
  assert.ok(hooks);

  const panel = editor.buildPiCurrentEditPanel() as unknown as FakeElement | null;
  assert.ok(panel);
  const unit = editor.getSelectableUnitsForIndexes([0])[0];
  assert.ok(unit);
  hooks.toggleUnits([unit], true);
  assert.equal(editor.isInlineEditing(), true);
  assert.equal(editor.hasActiveInlineEditor(), false);

  const filterBtn = panel.findByText('仅看保留内容');
  assert.ok(filterBtn);
  filterBtn.click();
  assert.equal(redraws, 1);
  assert.equal(forceFlags[0], true);

  hooks.setInlineEditing(true);
  assert.equal(editor.hasActiveInlineEditor(), true);
  const applyBtn = panel.findByText('应用到下一次请求');
  assert.ok(applyBtn);
  applyBtn.click();
  await settle();
  await settle();
  assert.equal(editor.hasActiveInlineEditor(), false);
  assert.equal(redraws, 2);
  assert.equal(forceFlags[1], true);
});

test('编辑子块工具调用写入 block 锚点，仅删除选中的并行调用', async () => {
  const { editor, requests, setFetch } = await loadEditor();
  const messages: Record<string, unknown>[] = [
    { role: 'user', content: 'go' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'a', type: 'function', function: { name: 'f', arguments: '{}' } },
        { id: 'b', type: 'function', function: { name: 'g', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'a', content: 'A' },
    { role: 'tool', tool_call_id: 'b', content: 'B' },
  ];
  const items: ContextEditPreviewItem[] = [
    previewItem(0, 'user', 'go'),
    {
      index: 1,
      anchor: { kind: 'tool_call', callId: 'a', toolName: 'f' },
      role: 'assistant',
      hasReasoning: false,
      hasToolCalls: true,
      isToolResult: false,
      originalText: '',
      effectiveText: '',
      originalTokens: 10,
      effectiveTokens: 10,
      status: 'unchanged',
    },
    {
      index: 2,
      anchor: { kind: 'tool_result', callId: 'a', toolName: 'f' },
      role: 'tool',
      callId: 'a',
      toolName: 'f',
      hasReasoning: false,
      hasToolCalls: false,
      isToolResult: true,
      originalText: 'A',
      effectiveText: 'A',
      originalTokens: 1,
      effectiveTokens: 1,
      status: 'unchanged',
    },
    {
      index: 3,
      anchor: { kind: 'tool_result', callId: 'b', toolName: 'g' },
      role: 'tool',
      callId: 'b',
      toolName: 'g',
      hasReasoning: false,
      hasToolCalls: false,
      isToolResult: true,
      originalText: 'B',
      effectiveText: 'B',
      originalTokens: 1,
      effectiveTokens: 1,
      status: 'unchanged',
    },
  ];
  setFetch(async () => ok(editResponse('session-a', items)));
  await editor.loadSessionEditState('session-a', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks(messages);
  const panel = editor.buildPiCurrentEditPanel() as unknown as FakeElement | null;
  assert.ok(hooks);
  assert.ok(panel);
  const units = editor.getSelectableUnitsForIndexes([1]);
  const callA = units.find((unit) => unit.kind === 'call' && unit.callId === 'a');
  assert.ok(callA);
  hooks.toggleUnits([callA], true);
  const deleteBtn = panel.findByText('删除所选');
  assert.ok(deleteBtn);
  deleteBtn.click();
  await settle();

  const put = requests.filter((request) => request.init?.method === 'PUT');
  assert.equal(put.length, 1);
  const body = JSON.parse(String(put[0]?.init?.body)) as {
    plan: { ops: Array<{ op: string; anchor: Record<string, unknown> }> };
  };
  assert.equal(body.plan.ops[0]?.op, 'delete');
  assert.deepEqual(body.plan.ops[0]?.anchor, {
    kind: 'tool_call',
    callId: 'a',
    block: true,
  });
});

test('从联动删除的结果卡片撤销时同时移除父消息的删除操作', async () => {
  const { editor, requests, setFetch } = await loadEditor();
  const parentAnchor = {
    kind: 'message' as const,
    role: 'assistant',
    contentHash: 'parent-hash',
    occurrence: 0,
  };
  const messages: Record<string, unknown>[] = [
    { role: 'user', content: 'go' },
    {
      role: 'assistant',
      content: 'intro',
      tool_calls: [{ id: 'a', type: 'function', function: { name: 'f', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'a', content: 'A' },
  ];
  const items: ContextEditPreviewItem[] = [
    previewItem(0, 'user', 'go'),
    {
      index: 1,
      anchor: parentAnchor,
      role: 'assistant',
      hasReasoning: false,
      hasToolCalls: true,
      isToolResult: false,
      originalText: 'intro',
      effectiveText: '',
      originalTokens: 10,
      effectiveTokens: 0,
      status: 'deleted',
      opId: 'del-parent',
      pairedWithCallIds: ['a'],
    },
    {
      index: 2,
      anchor: { kind: 'tool_result', callId: 'a', toolName: 'f' },
      role: 'tool',
      callId: 'a',
      toolName: 'f',
      hasReasoning: false,
      hasToolCalls: false,
      isToolResult: true,
      originalText: 'A',
      effectiveText: '',
      originalTokens: 1,
      effectiveTokens: 0,
      status: 'paired-deleted',
    },
  ];
  const response = editResponse('session-a', items);
  response.state.draft.ops = [{ id: 'del-parent', op: 'delete', anchor: parentAnchor }];
  response.state.draftRevision = 1;
  setFetch(async () => ok(response));
  await editor.loadSessionEditState('session-a', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks(messages);
  assert.ok(hooks);

  const reverted = await hooks.onAction({ kind: 'revert_message', messageIndex: 2 });
  await settle();
  assert.equal(reverted, true);
  const put = requests.filter((request) => request.init?.method === 'PUT');
  assert.equal(put.length, 1);
  const body = JSON.parse(String(put[0]?.init?.body)) as { plan: { ops: unknown[] } };
  assert.deepEqual(body.plan.ops, []);
});

function multiToolResultFixture() {
  const assistantAnchor = {
    kind: 'message' as const,
    role: 'assistant',
    contentHash: 'assistant-hash',
    occurrence: 0,
  };
  const resultAnchor = { kind: 'tool_result' as const, callId: 'a', toolName: 'f' };
  const messages: Record<string, unknown>[] = [
    { role: 'user', content: 'go' },
    {
      role: 'assistant',
      content: 'intro',
      tool_calls: [
        { id: 'a', type: 'function', function: { name: 'f', arguments: '{}' } },
        { id: 'b', type: 'function', function: { name: 'g', arguments: '{}' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'a', content: 'A' },
        { type: 'tool_result', tool_use_id: 'b', content: 'B' },
      ],
    },
  ];
  const items: ContextEditPreviewItem[] = [
    previewItem(0, 'user', 'go'),
    {
      index: 1,
      anchor: assistantAnchor,
      role: 'assistant',
      hasReasoning: false,
      hasToolCalls: true,
      isToolResult: false,
      originalText: 'intro',
      effectiveText: '',
      originalTokens: 10,
      effectiveTokens: 0,
      status: 'paired-deleted',
      opId: 'del-a',
      pairedWithCallIds: ['a', 'b'],
    },
    {
      index: 2,
      anchor: resultAnchor,
      role: 'user',
      callId: 'a',
      toolName: 'f',
      hasReasoning: false,
      hasToolCalls: false,
      isToolResult: true,
      originalText: 'A\nB',
      effectiveText: '',
      originalTokens: 2,
      effectiveTokens: 0,
      status: 'paired-deleted',
      opId: 'del-a',
      pairedWithCallIds: ['a', 'b'],
    },
  ];
  const response = editResponse('session-a', items);
  response.state.draft.ops = [
    { id: 'del-a', op: 'delete', anchor: { kind: 'tool_call', callId: 'a', block: true } },
    { id: 'del-b', op: 'delete', anchor: { kind: 'tool_call', callId: 'b', block: true } },
    {
      id: 'ins-a',
      op: 'insert_after',
      anchor: { kind: 'tool_result', callId: 'a' },
      role: 'user',
      text: 'note after result a',
    },
  ];
  response.state.draftRevision = 1;
  return { messages, items, response };
}

test('多块 tool_result 联动删除卡片撤销时移除全部相关删除操作', async () => {
  const { editor, requests, setFetch } = await loadEditor();
  const { messages, response } = multiToolResultFixture();
  setFetch(async () => ok(response));
  await editor.loadSessionEditState('session-a', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks(messages);
  assert.ok(hooks);

  const reverted = await hooks.onAction({ kind: 'revert_message', messageIndex: 2 });
  await settle();
  assert.equal(reverted, true);
  const put = requests.filter((request) => request.init?.method === 'PUT');
  assert.equal(put.length, 1);
  const body = JSON.parse(String(put[0]?.init?.body)) as { plan: { ops: unknown[] } };
  assert.deepEqual(body.plan.ops, []);
});

test('多块 tool_result 联动删除时点击 tool_call 单块撤销移除对应的父消息删除操作', async () => {
  const { editor, requests, setFetch } = await loadEditor();
  const { messages, response } = multiToolResultFixture();
  // Simulate deleting the multi-block user message (kind: 'message', opId: 'del-multi-user')
  // which marks the assistant's tool_use call_a as paired-deleted.
  response.state.draft.ops = [
    {
      id: 'del-multi-user',
      op: 'delete',
      anchor: { kind: 'message', role: 'user', contentHash: 'h-multi', occurrence: 0 },
    },
  ];
  response.preview.items[2] = {
    ...response.preview.items[2]!,
    anchor: { kind: 'message', role: 'user', contentHash: 'h-multi', occurrence: 0 },
    status: 'deleted',
    opId: 'del-multi-user',
    pairedWithCallIds: ['call_a', 'call_b'],
  };
  setFetch(async () => ok(response));
  await editor.loadSessionEditState('session-a', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks(messages);
  assert.ok(hooks);

  const reverted = await hooks.onAction({ kind: 'revert_call', messageIndex: 1, callId: 'call_a' });
  await settle();
  assert.equal(reverted, true);
  const put = requests.filter((request) => request.init?.method === 'PUT');
  assert.equal(put.length, 1);
  const body = JSON.parse(String(put[0]?.init?.body)) as { plan: { ops: unknown[] } };
  assert.deepEqual(body.plan.ops, []);
});

test('多块 tool_result 联动删除轮次撤销时移除全部相关删除操作', async () => {
  const { editor, requests, setFetch } = await loadEditor();
  const { messages, response } = multiToolResultFixture();
  setFetch(async () => ok(response));
  await editor.loadSessionEditState('session-a', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks(messages);
  assert.ok(hooks);

  const reverted = await hooks.onAction({ kind: 'revert_round', messageIndexes: [1, 2] });
  await settle();
  assert.equal(reverted, true);
  const put = requests.filter((request) => request.init?.method === 'PUT');
  assert.equal(put.length, 1);
  const body = JSON.parse(String(put[0]?.init?.body)) as { plan: { ops: unknown[] } };
  assert.deepEqual(body.plan.ops, []);
});

test('轮次撤销移除锚定在该轮工具结果上的插入操作但保留 tail 插入', async () => {
  const { editor, requests, setFetch } = await loadEditor();
  const { messages, response } = multiToolResultFixture();
  response.state.draft.ops = [
    ...response.state.draft.ops,
    {
      id: 'ins-tail',
      op: 'insert_after',
      anchor: { kind: 'tail' },
      role: 'user',
      text: 'tail note',
    },
  ];
  setFetch(async () => ok(response));
  await editor.loadSessionEditState('session-a', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks(messages);
  assert.ok(hooks);

  const reverted = await hooks.onAction({ kind: 'revert_round', messageIndexes: [1, 2] });
  await settle();
  assert.equal(reverted, true);
  const put = requests.filter((request) => request.init?.method === 'PUT');
  assert.equal(put.length, 1);
  const body = JSON.parse(String(put[0]?.init?.body)) as { plan: { ops: unknown[] } };
  assert.deepEqual(body.plan.ops, [
    {
      id: 'ins-tail',
      op: 'insert_after',
      anchor: { kind: 'tail' },
      role: 'user',
      text: 'tail note',
    },
  ]);
});

function multiPartSystemFixture() {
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
  const response = editResponse('session-sys', [item]);
  response.state.draft.ops = [
    { id: 'legacy-op', op: 'replace_text', anchor: { kind: 'system' }, text: 'edited' },
  ];
  response.state.draftRevision = 1;
  const messages: Record<string, unknown>[] = [
    {
      role: 'system',
      content: [
        { type: 'text', text: 'part0' },
        { type: 'text', text: 'part1' },
      ],
    },
  ];
  return { messages, response };
}

test('多段 system 旧无 partIndex 操作可恢复 part0', async () => {
  const { editor, requests, setFetch } = await loadEditor();
  const { messages, response } = multiPartSystemFixture();
  setFetch(async () => ok(response));
  await editor.loadSessionEditState('session-sys', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks(messages);
  assert.ok(hooks);

  const reverted = await hooks.onAction({ kind: 'revert_text', messageIndex: 0, partIndex: 0 });
  await settle();
  assert.equal(reverted, true);
  const put = requests.filter((request) => request.init?.method === 'PUT');
  assert.equal(put.length, 1);
  const body = JSON.parse(String(put[0]?.init?.body)) as { plan: { ops: unknown[] } };
  assert.deepEqual(body.plan.ops, []);
});

function mixedToolResultTextFixture() {
  const anchor = {
    kind: 'message' as const,
    role: 'user',
    contentHash: 'mixed-hash',
    occurrence: 0,
  };
  const messages: Record<string, unknown>[] = [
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
  ];
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor,
    role: 'user',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'A\nnote',
    effectiveText: 'note edited',
    originalTokens: 5,
    effectiveTokens: 5,
    status: 'modified',
  };
  const response = editResponse('session-mixed', [item]);
  response.state.draft.ops = [{ id: 'mixed-op', op: 'replace_text', anchor, text: 'note edited' }];
  response.state.draftRevision = 1;
  return { messages, response };
}

test('混合 tool_result 与文本消息改回顶层原值时移除 replace_text', async () => {
  const { editor, requests, setFetch } = await loadEditor();
  const { messages, response } = mixedToolResultTextFixture();
  setFetch(async () => ok(response));
  await editor.loadSessionEditState('session-mixed', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks(messages);
  assert.ok(hooks);

  const reverted = await hooks.onAction({ kind: 'replace_text', messageIndex: 0, text: 'note' });
  await settle();
  assert.equal(reverted, true);
  const put = requests.filter((request) => request.init?.method === 'PUT');
  assert.equal(put.length, 1);
  const body = JSON.parse(String(put[0]?.init?.body)) as { plan: { ops: unknown[] } };
  assert.deepEqual(body.plan.ops, []);
});

test('普通多文本消息改回原值仍移除 replace_text', async () => {
  const { editor, requests, setFetch } = await loadEditor();
  const anchor = {
    kind: 'message' as const,
    role: 'user',
    contentHash: 'multi-text-hash',
    occurrence: 0,
  };
  const messages: Record<string, unknown>[] = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'alpha' },
        { type: 'text', text: 'beta' },
      ],
    },
  ];
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor,
    role: 'user',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'alpha\nbeta',
    effectiveText: 'alpha edited\nbeta',
    originalTokens: 3,
    effectiveTokens: 3,
    status: 'modified',
  };
  const response = editResponse('session-multi', [item]);
  response.state.draft.ops = [
    { id: 'multi-op', op: 'replace_text', anchor, text: 'alpha edited\nbeta' },
  ];
  response.state.draftRevision = 1;
  setFetch(async () => ok(response));
  await editor.loadSessionEditState('session-multi', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks(messages);
  assert.ok(hooks);

  const reverted = await hooks.onAction({
    kind: 'replace_text',
    messageIndex: 0,
    text: 'alpha\nbeta',
  });
  await settle();
  assert.equal(reverted, true);
  const put = requests.filter((request) => request.init?.method === 'PUT');
  assert.equal(put.length, 1);
  const body = JSON.parse(String(put[0]?.init?.body)) as { plan: { ops: unknown[] } };
  assert.deepEqual(body.plan.ops, []);
});

test('多段 system 再编辑 part0 会移除旧无 partIndex 操作', async () => {
  const { editor, requests, setFetch } = await loadEditor();
  const { messages, response } = multiPartSystemFixture();
  setFetch(async () => ok(response));
  await editor.loadSessionEditState('session-sys', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks(messages);
  assert.ok(hooks);

  const replaced = await hooks.onAction({
    kind: 'replace_text',
    messageIndex: 0,
    partIndex: 0,
    text: 'updated',
  });
  await settle();
  assert.equal(replaced, true);
  const put = requests.filter((request) => request.init?.method === 'PUT');
  assert.equal(put.length, 1);
  const body = JSON.parse(String(put[0]?.init?.body)) as {
    plan: {
      ops: Array<{ id: string; op: string; anchor: unknown; text: string; partIndex?: number }>;
    };
  };
  assert.equal(body.plan.ops.length, 1);
  const op = body.plan.ops[0];
  assert.ok(op);
  assert.notEqual(op.id, 'legacy-op');
  assert.equal(op.op, 'replace_text');
  assert.equal(op.text, 'updated');
  assert.equal(op.partIndex, 0);
  assert.deepEqual(op.anchor, { kind: 'system' });
});

test('多段 system partIndex 编辑改回原 part 原值时移除 replace_text', async () => {
  const { editor, requests, setFetch } = await loadEditor();
  const { messages, response } = multiPartSystemFixture();
  response.state.draft.ops = [
    {
      id: 'part0-op',
      op: 'replace_text',
      anchor: { kind: 'system' },
      text: 'edited',
      partIndex: 0,
    },
  ];
  response.state.draftRevision = 1;
  setFetch(async () => ok(response));
  await editor.loadSessionEditState('session-sys', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks(messages);
  assert.ok(hooks);

  const reverted = await hooks.onAction({
    kind: 'replace_text',
    messageIndex: 0,
    partIndex: 0,
    text: 'part0',
  });
  await settle();
  assert.equal(reverted, true);
  const put = requests.filter((request) => request.init?.method === 'PUT');
  assert.equal(put.length, 1);
  const body = JSON.parse(String(put[0]?.init?.body)) as { plan: { ops: unknown[] } };
  assert.deepEqual(body.plan.ops, []);
});

test('纯字符串 content 数组改回原值时移除 replace_text', async () => {
  const { editor, requests, setFetch } = await loadEditor();
  const anchor = {
    kind: 'message' as const,
    role: 'user',
    contentHash: 'string-array-hash',
    occurrence: 0,
  };
  const messages: Record<string, unknown>[] = [{ role: 'user', content: ['alpha', 'beta'] }];
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor,
    role: 'user',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'alpha\nbeta',
    effectiveText: 'alpha edited\nbeta',
    originalTokens: 3,
    effectiveTokens: 3,
    status: 'modified',
  };
  const response = editResponse('session-string-array', [item]);
  response.state.draft.ops = [
    { id: 'string-array-op', op: 'replace_text', anchor, text: 'alpha edited\nbeta' },
  ];
  response.state.draftRevision = 1;
  setFetch(async () => ok(response));
  await editor.loadSessionEditState('session-string-array', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks(messages);
  assert.ok(hooks);

  const reverted = await hooks.onAction({
    kind: 'replace_text',
    messageIndex: 0,
    text: 'alpha\nbeta',
  });
  await settle();
  assert.equal(reverted, true);
  const put = requests.filter((request) => request.init?.method === 'PUT');
  assert.equal(put.length, 1);
  const body = JSON.parse(String(put[0]?.init?.body)) as { plan: { ops: unknown[] } };
  assert.deepEqual(body.plan.ops, []);
});

test('system 纯字符串数组 partIndex 改回原值移除 replace_text', async () => {
  const { editor, requests, setFetch } = await loadEditor();
  const anchor = { kind: 'system' as const };
  const messages: Record<string, unknown>[] = [{ role: 'system', content: ['first', 'second'] }];
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor,
    role: 'system',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'first\nsecond',
    effectiveText: 'FIRST\nsecond',
    effectiveContent: ['FIRST', 'second'],
    originalTokens: 4,
    effectiveTokens: 4,
    status: 'modified',
  };
  const response = editResponse('session-sys-string', [item]);
  response.state.draft.ops = [
    {
      id: 'sys-string-op',
      op: 'replace_text',
      anchor,
      text: 'FIRST',
      partIndex: 0,
    },
  ];
  response.state.draftRevision = 1;
  setFetch(async () => ok(response));
  await editor.loadSessionEditState('session-sys-string', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks(messages);
  assert.ok(hooks);

  const reverted = await hooks.onAction({
    kind: 'replace_text',
    messageIndex: 0,
    partIndex: 0,
    text: 'first',
  });
  await settle();
  assert.equal(reverted, true);
  const put = requests.filter((request) => request.init?.method === 'PUT');
  assert.equal(put.length, 1);
  const body = JSON.parse(String(put[0]?.init?.body)) as { plan: { ops: unknown[] } };
  assert.deepEqual(body.plan.ops, []);
});

test('placeholder 动作写入 placeholder op 而非 replace_text', async () => {
  const { editor, requests, setFetch } = await loadEditor();
  const anchor = {
    kind: 'message' as const,
    role: 'user',
    contentHash: 'placeholder-hash',
    occurrence: 0,
  };
  const messages: Record<string, unknown>[] = [
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tu_a', content: 'alpha result' },
        { type: 'tool_result', tool_use_id: 'tu_b', content: 'beta result' },
      ],
    },
  ];
  const item: ContextEditPreviewItem = {
    index: 0,
    anchor,
    role: 'user',
    hasReasoning: false,
    hasToolCalls: false,
    isToolResult: false,
    originalText: 'alpha result\nbeta result',
    effectiveText: '[Tool output omitted]\n[Tool output omitted]',
    originalTokens: 4,
    effectiveTokens: 4,
    status: 'placeholder',
    source: 'preset',
  };
  const response = editResponse('session-placeholder', [item]);
  setFetch(async () => ok(response));
  await editor.loadSessionEditState('session-placeholder', { silent: true, redraw: false });
  const hooks = editor.createContextEditRenderHooks(messages);
  assert.ok(hooks);

  const saved = await hooks.onAction({
    kind: 'placeholder',
    messageIndex: 0,
    text: '[my custom note]',
  });
  await settle();
  assert.equal(saved, true);
  const put = requests.filter((request) => request.init?.method === 'PUT');
  assert.equal(put.length, 1);
  const body = JSON.parse(String(put[0]?.init?.body)) as {
    plan: {
      ops: Array<{ id: string; op: string; anchor: unknown; text: string; partIndex?: number }>;
    };
  };
  assert.equal(body.plan.ops.length, 1);
  const op = body.plan.ops[0];
  assert.ok(op);
  assert.equal(op.op, 'placeholder');
  assert.equal(op.text, '[my custom note]');
  assert.equal(op.partIndex, undefined);
  assert.deepEqual(op.anchor, anchor);
});

test('changed:false 且无错误/跳过原因时隐藏应用差异横幅', async () => {
  const { editor } = await loadEditor();
  const base = {
    appliedRevision: 1,
    protocol: 'openai-chat' as const,
    changed: false,
    matchedOps: 0,
    unmatchedOps: 0,
    deletedCount: 0,
    modifiedCount: 0,
    placeholderCount: 0,
    strippedReasoningCount: 0,
    insertedCount: 0,
    earliestChangedIndex: null,
    presetIds: [],
  };
  assert.equal(editor.buildAppliedEditBanner('r1', true, base), null);
  assert.ok(editor.buildAppliedEditBanner('r1', true, { ...base, changed: true }));
  assert.ok(editor.buildAppliedEditBanner('r1', true, { ...base, skippedReason: 'no match' }));
  assert.ok(editor.buildAppliedEditBanner('r1', true, { ...base, error: 'boom' }));
  assert.ok(editor.buildAppliedEditBanner('r1', false, base));
  assert.equal(editor.buildAppliedEditBanner('r1', false, base, false), null);
  assert.equal(editor.buildAppliedEditBanner('r1', false, { ...base, changed: true }, false), null);
});

test('首页同步进度横幅在 Pi 或任意 Agent 同步时实时展示进度，完成后自动收起并触发刷新', async () => {
  const source = await loadWebAppSource(new URL('../web/pi-views.ts', import.meta.url));
  const elements = new Map<string, FakeElement>();
  const documentStub = {
    getElementById(id: string) {
      let element = elements.get(id);
      if (!element) {
        element = new FakeElement();
        elements.set(id, element);
      }
      return element;
    },
    createElement: () => new FakeElement(),
    createElementNS: () => new FakeElement(),
    visibilityState: 'visible',
  };
  const sandbox: Record<string, unknown> = {
    AbortSignal,
    AbortController,
    URLSearchParams,
    document: documentStub,
    fetch: async () => ok({}),
  };
  runWebApp(`${source}\nglobalThis.__piViews = __exports;`, sandbox);
  const piViews = sandbox.__piViews as typeof import('../web/pi-views.ts');

  let refreshes = 0;
  let costRefreshes = 0;
  piViews.piEnv.getSessionId = () => null;
  piViews.piEnv.getHomeHiddenSources = () => [];
  piViews.piEnv.onRefresh = async () => {
    refreshes += 1;
  };
  piViews.piEnv.onRefreshHomeCosts = () => {
    costRefreshes += 1;
  };

  // Multi-agent determinate progress
  piViews.renderPiSync({
    phase: 'idle',
    completed: 0,
    failed: 0,
    error: null,
    agents: {
      hermes: { phase: 'scanning', completed: 10, total: 40, failed: 0, error: null },
      antigravity: { phase: 'scanning', completed: 5, total: 10, failed: 0, error: null },
    },
  });
  const banner = elements.get('home-sync-progress');
  const syncBox = elements.get('pi-sync');
  assert.ok(banner && syncBox);
  assert.equal(banner.hidden, false);
  assert.match(banner.text(), /Hermes/);
  assert.match(banner.text(), /Antigravity/);
  assert.match(banner.text(), /15 \/ 50/);
  assert.match(banner.text(), /30%/);
  assert.equal(syncBox.children[0]?.text(), '同步中…');
  assert.equal(syncBox.children[0]?.disabled, true);

  // Indeterminate discovery state (total === 0)
  piViews.renderPiSync({
    phase: 'scanning',
    completed: 0,
    total: 0,
    failed: 0,
    error: null,
    agents: {},
  });
  assert.equal(banner.hidden, false);
  assert.match(banner.text(), /正在扫描本地历史会话/);

  // Transition back to idle hides banner and triggers one Home refresh
  piViews.renderPiSync({
    phase: 'idle',
    completed: 50,
    failed: 0,
    error: null,
    agents: {
      hermes: { phase: 'idle', completed: 40, failed: 0, error: null },
      antigravity: { phase: 'idle', completed: 10, failed: 0, error: null },
    },
  });
  assert.equal(banner.hidden, true);
  assert.equal(syncBox.children[0]?.text(), '立即同步');
  assert.equal(syncBox.children[0]?.disabled, false);
  assert.equal(refreshes, 1);
  assert.equal(costRefreshes, 1);
});

test('会话详情页的会话总览标题右侧展示完整工作目录路径', async () => {
  const source = await loadWebAppSource(new URL('../web/charts.ts', import.meta.url));
  const elements = new Map<string, FakeElement>();
  const documentStub = {
    getElementById(id: string) {
      let element = elements.get(id);
      if (!element) {
        element = new FakeElement();
        elements.set(id, element);
      }
      return element;
    },
    createElement: () => new FakeElement(),
    createElementNS: () => new FakeElement(),
    visibilityState: 'visible',
  };
  const sandbox: Record<string, unknown> = {
    AbortSignal,
    AbortController,
    URLSearchParams,
    document: documentStub,
    fetch: async () => ok({}),
  };
  runWebApp(`${source}\nglobalThis.__charts = __exports;`, sandbox);
  const charts = sandbox.__charts as typeof import('../web/charts.ts');

  const fullPath = '/home/wxy/project/myproject/ordon-very-long-workspace-path';
  charts.chartEnv.getSessionContext = () => ({
    sessionId: 'sess-1',
    selected: null,
    records: [],
    piSource: undefined,
    piChart: undefined,
    agentUsage: null,
    cwd: fullPath,
    editing: false,
  });

  charts.renderOverview([], [], false);
  const overview = elements.get('session-overview');
  assert.ok(overview);
  const head = overview.children[0];
  assert.ok(head);
  assert.equal(head.children[0]?.text(), '会话总览');
  const cwdEl = overview.findById('session-overview-cwd');
  assert.ok(cwdEl);
  assert.equal(cwdEl.text(), fullPath);

  // Without cwd, no path badge is rendered
  charts.chartEnv.getSessionContext = () => ({
    sessionId: 'sess-2',
    selected: null,
    records: [],
    piSource: undefined,
    piChart: undefined,
    agentUsage: null,
    cwd: null,
    editing: false,
  });
  charts.renderOverview([], [], false);
  assert.equal(overview.findById('session-overview-cwd'), undefined);
});

test('首页总览标题随 Agent 筛选与工作目录筛选同步变化', async () => {
  const source = await loadWebAppSource(new URL('../web/charts.ts', import.meta.url));
  const elements = new Map<string, FakeElement>();
  const documentStub = {
    getElementById(id: string) {
      let element = elements.get(id);
      if (!element) {
        element = new FakeElement();
        elements.set(id, element);
      }
      return element;
    },
    createElement: () => new FakeElement(),
    createElementNS: () => new FakeElement(),
    visibilityState: 'visible',
  };
  const sandbox: Record<string, unknown> = {
    AbortSignal,
    AbortController,
    URLSearchParams,
    document: documentStub,
    fetch: async () => ok({}),
  };
  runWebApp(`${source}\nglobalThis.__charts = __exports;`, sandbox);
  const charts = sandbox.__charts as typeof import('../web/charts.ts');
  const homeOverview = documentStub.getElementById('home-overview') as FakeElement & {
    clientWidth?: number;
  };
  homeOverview.clientWidth = 1000;

  let state = {
    totals: [],
    error: false,
    stale: false,
    generatedAt: null as string | null,
    visibleHistoryCount: 0,
    workspace: '',
    workspaceLabel: '',
    agent: 'hermes',
    agentLabel: 'Hermes',
  };
  charts.chartEnv.getHomeCostState = () => state;
  charts.renderOverview([], [], true);
  assert.equal(homeOverview.children[0]?.children[0]?.text(), 'Agent 总览 · Hermes');

  state = {
    ...state,
    workspace: '/work/alpha',
    workspaceLabel: '/work/alpha',
  };
  charts.renderOverview([], [], true);
  assert.equal(homeOverview.children[0]?.children[0]?.text(), '筛选总览 · Hermes · /work/alpha');
});
