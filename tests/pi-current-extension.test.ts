import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PiExtensionApi, PiExtensionContext } from '../extensions/pi.ts';
import { nativePiContext, PiCurrentReporter } from '../extensions/pi-current.ts';
import { PiCurrentBroker } from '../src/pi-current.ts';
import { piProviderFixture } from './pi-provider-fixture.ts';

function runtime() {
  let leaf = 'branch-new';
  let messages: unknown[] = [{ role: 'user', content: '已编辑的当前分支\0🙂' }];
  const model = {
    id: 'current-model',
    provider: 'custom',
    api: 'openai-completions',
    baseUrl: 'https://example.com',
    apiKey: 'never-export-this',
  };
  const pi: PiExtensionApi = {
    registerProvider: () => {},
    on: () => {},
    getActiveTools: () => ['read'],
    getAllTools: () => [
      { name: 'read', description: 'Read', parameters: { type: 'object' } },
      { name: 'unused', description: 'Hidden', parameters: {} },
    ],
    getThinkingLevel: () => 'high',
  };
  const ctx: PiExtensionContext = {
    model,
    getSystemPrompt: () => '当前系统提示',
    isIdle: () => true,
    modelRegistry: {},
    sessionManager: {
      getSessionId: () => 'runtime-session',
      getLeafId: () => leaf,
      buildSessionProjection: () => ({
        messages,
        thinkingLevel: 'high',
        model: { provider: 'custom', modelId: 'current-model' },
      }),
    },
  };
  return {
    pi,
    ctx,
    change: () => {
      leaf = 'compacted-leaf';
      messages = [{ role: 'user', content: '压缩后当前上下文' }];
    },
  };
}

for (const event of ['input', 'provider request'] as const) {
  test(`context reporting starts after service recovery through ${event} and survives later outages`, async (t) => {
    const { pi, ctx } = runtime();
    const started = t.mock.method(PiCurrentReporter.prototype, 'start', () => {});
    const stopped = t.mock.method(PiCurrentReporter.prototype, 'stop', () => {});
    t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
    let available = false;
    const fixture = piProviderFixture({
      context: ctx,
      api: pi,
      ensure: async () => {
        if (!available) throw new Error('service unavailable');
      },
    });
    try {
      await fixture.start();
      assert.equal(started.mock.callCount(), 0);
      available = true;
      if (event === 'input') await fixture.handlers.get('input')?.({}, fixture.ctx);
      else await fixture.request();
      assert.equal(started.mock.callCount(), 1);
      await fixture.request();
      assert.equal(started.mock.callCount(), 1, 'healthy requests keep the existing reporter');
      available = false;
      await fixture.request();
      assert.equal(stopped.mock.callCount(), 1, 'unavailability stops stale reporting');
      available = true;
      await fixture.request();
      assert.equal(started.mock.callCount(), 2);
    } finally {
      await fixture.shutdown();
    }
  });
}

test('native current context uses the SDK projection and current tools, without exporting provider credentials', () => {
  const { pi, ctx, change } = runtime();
  const first = nativePiContext(pi, ctx);
  assert.equal(first.branchId, 'branch-new');
  assert.equal(first.systemPrompt, '当前系统提示');
  assert.deepEqual(first.messages, [{ role: 'user', content: '已编辑的当前分支\0🙂' }]);
  assert.deepEqual(first.tools, [
    { name: 'read', description: 'Read', parameters: { type: 'object' } },
  ]);
  assert.equal(JSON.stringify(first).includes('never-export-this'), false);
  change();
  const next = nativePiContext(pi, ctx);
  assert.equal(next.branchId, 'compacted-leaf');
  assert.deepEqual(next.messages, [{ role: 'user', content: '压缩后当前上下文' }]);
});

test('the runtime reporter publishes only on browser demand, observes branch changes and stops on shutdown', async () => {
  const { pi, ctx, change } = runtime();
  const broker = new PiCurrentBroker();
  let publications = 0;
  let polls = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const value = JSON.parse(String(init?.body)) as unknown;
    if (String(input).endsWith('/poll')) {
      polls++;
      return Response.json(broker.poll(value));
    }
    publications++;
    broker.publish(value);
    return Response.json({ ok: true });
  };
  const reporter = new PiCurrentReporter(pi, 'http://127.0.0.1:1', { fetcher, intervalMs: 60000 });
  try {
    reporter.start(ctx);
    await reporter.poll();
    assert.equal(publications, 0);
    assert.equal(broker.view('runtime-session').state, 'waiting');
    await reporter.poll();
    assert.equal(publications, 1);
    assert.equal(broker.view('runtime-session').snapshot?.branchId, 'branch-new');
    await reporter.poll();
    assert.equal(publications, 1, 'unchanged views do not send full context again');
    change();
    await reporter.poll();
    assert.equal(publications, 2);
    assert.equal(broker.view('runtime-session').snapshot?.branchId, 'compacted-leaf');
    reporter.stop();
    const stopped = polls;
    await reporter.poll();
    assert.equal(polls, stopped);
  } finally {
    reporter.stop();
  }
});
