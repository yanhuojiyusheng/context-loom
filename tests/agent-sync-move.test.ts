import './isolate-pi.ts';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCodexHistoryAdapter } from '../src/adapters/codex-adapter.ts';
import { AgentSyncManager } from '../src/agent-sync.ts';
import { AsyncStorage } from '../src/async-storage.ts';

const SESSION_ID = '019c1234-5678-7890-8abc-def012345678';

function tempDir(prefix: string): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

function rolloutPath(root: string): string {
  return join(root, 'sessions', '2026', '12', `rollout-2026-12-28T00-00-00-${SESSION_ID}.jsonl`);
}

function rolloutContent(): string {
  return `${[
    {
      timestamp: '2026-12-28T00:00:00.000Z',
      type: 'session_meta',
      payload: { id: SESSION_ID, cwd: '/workspace/demo', model_provider: 'openai' },
    },
    {
      timestamp: '2026-12-28T00:00:01.000Z',
      type: 'turn_context',
      payload: { cwd: '/workspace/demo', model: 'gpt-5.3-codex' },
    },
    {
      timestamp: '2026-12-28T00:00:02.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Move this Codex session' }],
      },
    },
    {
      timestamp: '2026-12-28T00:00:03.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Session moved.' }],
      },
    },
  ]
    .map((line) => JSON.stringify(line))
    .join('\n')}\n`;
}

function writeSession(root: string, content = rolloutContent()): string {
  const path = rolloutPath(root);
  mkdirSync(join(root, 'sessions', '2026', '12'), { recursive: true });
  writeFileSync(path, content, 'utf8');
  return path;
}

async function scanCodex(storage: AsyncStorage, roots: readonly string[]): Promise<void> {
  const manager = new AgentSyncManager(storage, {
    adapters: [createCodexHistoryAdapter({ roots })],
    intervalMs: 0,
  });
  try {
    await manager.scanAgent('codex');
  } finally {
    await manager.stop();
  }
}

async function sessionRequestCount(storage: AsyncStorage): Promise<number> {
  return (await storage.list([SESSION_ID])).length;
}

test('agent-sync reuses the source ID when a Codex session moves roots and deletion targets the new root', async () => {
  const dir = tempDir('loom-agent-move-');
  const rootA = join(dir, 'codex-a');
  const rootB = join(dir, 'codex-b');
  const dataDir = join(dir, 'loom-data');
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));

  try {
    await storage.waitUntilReady();
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    const resolvedA = await realpath(rootA);
    const resolvedB = await realpath(rootB);
    const pathA = writeSession(rootA);

    await scanCodex(storage, [rootA, rootB]);
    let sources = await storage.listAgentSources({ agent: 'codex', includeCleaned: true });
    const original = sources.find((source) => source.sessionId === SESSION_ID);
    assert.ok(original);
    assert.equal(original.path, pathA);
    assert.equal(original.root, resolvedA);
    assert.equal(await sessionRequestCount(storage), 1);

    const pathB = rolloutPath(rootB);
    mkdirSync(join(rootB, 'sessions', '2026', '12'), { recursive: true });
    renameSync(pathA, pathB);

    await scanCodex(storage, [rootA, rootB]);
    sources = await storage.listAgentSources({ agent: 'codex', includeCleaned: true });
    assert.equal(sources.length, 1);
    const moved = sources[0];
    assert.ok(moved);
    assert.equal(moved.id, original.id);
    assert.equal(moved.path, pathB);
    assert.equal(moved.root, resolvedB);
    assert.equal(moved.status, 'available');
    assert.equal(await sessionRequestCount(storage), 1);

    // Old root A is removed from configuration; the moved source stays linked and current.
    await scanCodex(storage, [rootB]);
    sources = await storage.listAgentSources({ agent: 'codex', includeCleaned: true });
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.id, original.id);
    assert.equal(sources[0]?.path, pathB);
    assert.equal(sources[0]?.root, resolvedB);
    assert.equal(sources[0]?.status, 'available');
    assert.equal(await sessionRequestCount(storage), 1);

    const candidates = await storage.resolveHomeDeleteAgentSources([{ sessionId: SESSION_ID }]);
    assert.equal(candidates.length, 1);
    const candidate = candidates[0];
    assert.ok(candidate);
    assert.equal(candidate.path, pathB);
    assert.equal(candidate.root, resolvedB);
    assert.equal(candidate.sourceId, original.id);

    const adapterB = createCodexHistoryAdapter({ roots: [rootB] });
    assert.ok(adapterB.archiveLocal);
    const archived = await adapterB.archiveLocal({
      dataDir,
      resolvedRoot: candidate.root,
      targetPath: candidate.path,
      artifactKind: candidate.artifactKind,
      sessionId: SESSION_ID,
      expectedFilePath: candidate.path,
      expectedIdentity: candidate.identity,
    });
    assert.equal(archived.kind, 'deferred');
    assert.equal(existsSync(pathB), true);
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agent-sync does not merge two simultaneously existing copies and leaves unconfigured roots untouched', async () => {
  const dir = tempDir('loom-agent-copies-');
  const rootA = join(dir, 'codex-a');
  const rootB = join(dir, 'codex-b');
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));

  try {
    await storage.waitUntilReady();
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    const resolvedA = await realpath(rootA);
    const resolvedB = await realpath(rootB);
    const content = rolloutContent();
    const pathA = writeSession(rootA, content);

    await scanCodex(storage, [rootA, rootB]);
    const pathB = writeSession(rootB, content);

    await scanCodex(storage, [rootA, rootB]);
    let sources = await storage.listAgentSources({ agent: 'codex', includeCleaned: true });
    assert.equal(sources.length, 2);
    const sourceA = sources.find((source) => source.path === pathA);
    const sourceB = sources.find((source) => source.path === pathB);
    assert.ok(sourceA);
    assert.ok(sourceB);
    assert.notEqual(sourceA.id, sourceB.id);
    assert.equal(sourceA.root, resolvedA);
    assert.equal(sourceB.root, resolvedB);

    // Removing A from configuration must not merge the still-existing A copy or touch its file.
    await scanCodex(storage, [rootB]);
    sources = await storage.listAgentSources({ agent: 'codex', includeCleaned: true });
    assert.equal(sources.length, 2);
    assert.equal(sources.find((source) => source.path === pathA)?.status, 'available');
    assert.equal(sources.find((source) => source.path === pathB)?.status, 'available');
    assert.equal(existsSync(pathA), true);
    assert.equal(readFileSync(pathA, 'utf8'), content);
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agent-sync allocates a distinct source row when the old root reappears after a move', async () => {
  const dir = tempDir('loom-agent-reappear-');
  const rootA = join(dir, 'codex-a');
  const rootB = join(dir, 'codex-b');
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));

  try {
    await storage.waitUntilReady();
    const content = rolloutContent();
    const pathA = writeSession(rootA, content);
    await scanCodex(storage, [rootA, rootB]);
    let sources = await storage.listAgentSources({ agent: 'codex', includeCleaned: true });
    const original = sources.find((source) => source.sessionId === SESSION_ID);
    assert.ok(original);

    const pathB = rolloutPath(rootB);
    mkdirSync(join(rootB, 'sessions', '2026', '12'), { recursive: true });
    renameSync(pathA, pathB);
    await scanCodex(storage, [rootA, rootB]);
    sources = await storage.listAgentSources({ agent: 'codex', includeCleaned: true });
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.id, original.id);
    assert.equal(sources[0]?.path, pathB);

    // A reappears while B remains: the original deterministic ID is already bound to B.
    writeSession(rootA, content);
    await scanCodex(storage, [rootA, rootB]);
    sources = await storage.listAgentSources({ agent: 'codex', includeCleaned: true });
    assert.equal(sources.length, 2);
    const moved = sources.find((source) => source.path === pathB);
    const reappeared = sources.find((source) => source.path === pathA);
    assert.ok(moved);
    assert.ok(reappeared);
    assert.equal(moved.id, original.id);
    assert.notEqual(reappeared.id, original.id);
    assert.equal(moved.status, 'available');
    assert.equal(reappeared.status, 'available');

    // A repeat scan keeps both location bindings stable without creating more rows.
    await scanCodex(storage, [rootA, rootB]);
    sources = await storage.listAgentSources({ agent: 'codex', includeCleaned: true });
    assert.equal(sources.length, 2);
    assert.equal(sources.find((source) => source.path === pathB)?.id, original.id);
    assert.equal(sources.find((source) => source.path === pathA)?.id, reappeared.id);
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
