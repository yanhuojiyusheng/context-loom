import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PiExtensionApi, PiExtensionContext } from '../extensions/pi.ts';
import { nativePiContext } from '../extensions/pi-current.ts';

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

test('native context keeps every tool when getActiveTools is unavailable', () => {
  const { pi, ctx } = runtime(false);
  const snapshot = nativePiContext(pi, ctx);
  assert.deepEqual(
    (snapshot.tools as Array<{ name: string }>).map((tool) => tool.name),
    ['read', 'unused'],
  );
});

test('native context still filters tools when getActiveTools is present', () => {
  const { pi, ctx } = runtime(true);
  const snapshot = nativePiContext(pi, ctx);
  assert.deepEqual(
    (snapshot.tools as Array<{ name: string }>).map((tool) => tool.name),
    ['read'],
  );
});
