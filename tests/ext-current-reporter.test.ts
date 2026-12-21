import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PiExtensionApi, PiExtensionContext } from '../extensions/pi.ts';
import { PiCurrentReporter } from '../extensions/pi-current.ts';

function runtime(withActiveTools: boolean) {
  const pi: PiExtensionApi = {
    registerProvider: () => {},
    on: () => {},
    ...(withActiveTools ? { getActiveTools: () => ['read'] } : {}),
    getAllTools: () => [
      { name: 'read', description: 'Read', parameters: { type: 'object' } },
      { name: 'unused', description: 'Hidden', parameters: {} },
    ],
    getThinkingLevel: () => 'high',
  };
  const ctx: PiExtensionContext = {
    model: {
      provider: 'custom',
      id: 'current-model',
      api: 'openai-completions',
      baseUrl: 'https://example.com',
    },
    getSystemPrompt: () => 'prompt',
    isIdle: () => true,
    modelRegistry: {},
    sessionManager: {
      getSessionId: () => 'runtime-session',
      getLeafId: () => 'branch',
      buildSessionProjection: () => ({
        messages: [],
        thinkingLevel: 'high',
        model: { provider: 'custom', modelId: 'current-model' },
      }),
    },
  };
  return { pi, ctx };
}

test('restarting the current reporter does not reuse the stale in-flight poll', async () => {
  const { pi, ctx } = runtime(true);
  const responses: Array<(response: Response) => void> = [];
  let calls = 0;
  const fetcher: typeof fetch = () => {
    calls++;
    return new Promise<Response>((resolve) => {
      responses.push(resolve);
    });
  };
  const reporter = new PiCurrentReporter(pi, 'http://loom.test', {
    fetcher,
    intervalMs: 60_000,
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  try {
    reporter.start(ctx);
    await tick();
    assert.equal(calls, 1);
    reporter.stop();
    reporter.start(ctx);
    await tick();
    assert.equal(calls, 2, 'new session should poll even while the old poll is stuck');
    responses[0]?.(new Response('{}'));
    await tick();
    const next = reporter.poll();
    await tick();
    assert.equal(calls, 2, 'settling the old poll must not clear the new in-flight poll');
    responses[1]?.(new Response('{}'));
    await next;
  } finally {
    reporter.stop();
  }
});
