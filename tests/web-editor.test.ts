import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionContextEditResponse } from '../web/types.ts';
import { loadWebAppSource, runWebApp } from './load-web-app.ts';

class FakeElement {
  textContent = '';
  className = '';
  children: FakeElement[] = [];
  replaceChildren(...children: FakeElement[]) {
    this.children = children;
    this.textContent = '';
  }
  addEventListener(_name: string, _listener: () => unknown) {}
}

function editResponse(sessionId: string): SessionContextEditResponse {
  return {
    state: {
      sessionId,
      enabled: false,
      draft: { ops: [], presetIds: [] },
      active: { ops: [], presetIds: [] },
      draftRevision: 0,
    },
  } as unknown as SessionContextEditResponse;
}

type FetchStub = (input: string) => Promise<unknown>;

async function loadEditor() {
  const source = await loadWebAppSource(new URL('../web/editor.ts', import.meta.url));
  const toastRegion = new FakeElement();
  let fetchStub: FetchStub = async () => editResponse('session');
  const sandbox: Record<string, unknown> = {
    AbortSignal,
    document: {
      getElementById: (id: string) => (id === 'toast-region' ? toastRegion : null),
      createElement: () => new FakeElement(),
    },
    fetch: (input: string) => fetchStub(input),
  };
  runWebApp(`${source}\nglobalThis.__editor = __exports;`, sandbox);
  const editor = sandbox.__editor as typeof import('../web/editor.ts');
  return {
    editor,
    toastRegion,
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
