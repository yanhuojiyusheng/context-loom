import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCodexHistoryAdapter } from '../src/adapters/codex-adapter.ts';
import { AgentSyncManager } from '../src/agent-sync.ts';
import { AsyncStorage } from '../src/async-storage.ts';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function linkDir(target: string, linkPath: string): void {
  symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

async function seedAvailableSource(storage: AsyncStorage, id: string, root: string): Promise<void> {
  await storage.upsertAgentSource({
    id,
    agent: 'codex',
    sessionId: 'seed',
    path: join(root, `${id}.jsonl`),
    dir: root,
    root,
    backend: 'jsonl',
    artifactKind: 'file',
    identity: `test:${id}`,
    size: 1,
    mtimeMs: 1,
    cwd: null,
    sessionName: null,
    firstUser: null,
    origin: null,
    parentSession: null,
    lastModel: null,
    lastProvider: null,
    updatedAt: new Date(0).toISOString(),
    replies: 0,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    totalTokens: null,
    truncated: false,
    warnings: [],
  });
}

for (const rootLinkKind of ['root', 'parent'] as const) {
  test(`agent-sync marks the last disappeared session under a ${rootLinkKind}-symlinked root missing without touching other roots`, async () => {
    const dir = tempDir('loom-agent-sync-roots-');
    const sessionId = '019c0001-1111-7111-8111-111111111111';
    const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
    const realParent = join(dir, 'real-parent');
    const actualRoot = join(realParent, 'codex-home');
    const configuredRoot =
      rootLinkKind === 'root'
        ? join(dir, 'codex-home-link')
        : join(dir, 'link-parent', 'codex-home');
    const missingConfiguredRoot = join(dir, 'missing-configured-root');
    const unconfiguredRoot = join(dir, 'unconfigured-root');
    mkdirSync(actualRoot, { recursive: true });
    mkdirSync(unconfiguredRoot, { recursive: true });
    if (rootLinkKind === 'root') {
      linkDir(actualRoot, configuredRoot);
    } else {
      linkDir(realParent, join(dir, 'link-parent'));
    }
    const rolloutPath = join(
      actualRoot,
      'sessions',
      `rollout-2026-12-28T00-00-00-${sessionId}.jsonl`,
    );
    mkdirSync(join(actualRoot, 'sessions'), { recursive: true });
    writeFileSync(
      rolloutPath,
      `${JSON.stringify({
        timestamp: '2026-12-28T00:00:00.000Z',
        type: 'session_meta',
        payload: { id: sessionId, cwd: '/workspace/demo', model_provider: 'openai' },
      })}\n`,
      'utf8',
    );
    const resolvedRoot = await realpath(configuredRoot);
    assert.notEqual(resolvedRoot, configuredRoot);

    const manager = new AgentSyncManager(storage, {
      adapters: [createCodexHistoryAdapter({ roots: [configuredRoot, missingConfiguredRoot] })],
      intervalMs: 0,
    });

    try {
      await storage.waitUntilReady();
      await seedAvailableSource(storage, 'missing-root-source', missingConfiguredRoot);
      await seedAvailableSource(storage, 'unconfigured-root-source', unconfiguredRoot);

      // Initial full scan records the session under the resolved root.
      await manager.scanAgent('codex');
      let sources = await storage.listAgentSources({ agent: 'codex', includeCleaned: true });
      const synced = sources.find((source) => source.sessionId === sessionId);
      assert.ok(synced);
      assert.equal(synced.status, 'available');
      assert.equal(synced.root, resolvedRoot);

      // Targeted scans must not mark missing, even after the last session disappears.
      rmSync(rolloutPath);
      await manager.scanAgent('codex', { sessionId });
      sources = await storage.listAgentSources({ agent: 'codex', includeCleaned: true });
      assert.equal(sources.find((source) => source.id === synced.id)?.status, 'available');

      // Full scan marks only the disappeared session missing.
      await manager.scanAgent('codex');
      sources = await storage.listAgentSources({ agent: 'codex', includeCleaned: true });
      assert.equal(sources.find((source) => source.id === synced.id)?.status, 'missing');
      assert.equal(
        sources.find((source) => source.id === 'missing-root-source')?.status,
        'available',
      );
      assert.equal(
        sources.find((source) => source.id === 'unconfigured-root-source')?.status,
        'available',
      );
    } finally {
      await manager.stop();
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
