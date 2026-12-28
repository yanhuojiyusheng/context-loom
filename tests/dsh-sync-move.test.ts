import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { constants, zstdCompressSync } from 'node:zlib';
import { createDshHistoryAdapter } from '../src/adapters/dsh-adapter.ts';
import type { AgentHistoryAdapter } from '../src/agent-history.ts';
import { AgentSyncManager } from '../src/agent-sync.ts';
import { AsyncStorage } from '../src/async-storage.ts';

const SESSION_ID = 'dsh-move-1';
const OTHER_SESSION_ID = 'dsh-other-session';
const PROJECT_KEY = '--workspace-dsh-app--';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function zstdFrame(text: string): Buffer {
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  });
}

function writeDshSession(root: string, sessionId = SESSION_ID): string {
  const sessionDir = join(root, PROJECT_KEY, sessionId);
  mkdirSync(sessionDir, { recursive: true });
  const header = {
    type: 'session',
    version: 4,
    id: sessionId,
    createdAt: Date.parse('2026-12-28T00:00:00.000Z'),
    cwd: '/workspace/dsh-app',
    isSeeded: false,
    delegationDepth: 0,
  };
  const user = {
    seq: 0,
    type: 'user/message',
    time: Date.parse('2026-12-28T00:00:01.000Z'),
    surfaceOp: 'append',
    data: {
      id: 'u1',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Move this DSH JSONL session' }],
    },
  };
  const assistant = {
    seq: 1,
    type: 'assistant/message',
    time: Date.parse('2026-12-28T00:00:02.000Z'),
    surfaceOp: 'append',
    data: {
      turn: 0,
      step: 0,
      message: {
        id: 'a1',
        role: 'assistant',
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4-pro' },
        content: [{ type: 'text', text: 'DSH session moved.' }],
      },
      stream: [],
      usage: { inputTokens: 10, outputTokens: 5 },
    },
  };
  const filePath = join(sessionDir, 'session.v4.jsonl.zstd');
  writeFileSync(
    filePath,
    Buffer.concat([
      zstdFrame(`${JSON.stringify(header)}\n`),
      zstdFrame(`${JSON.stringify(user)}\n${JSON.stringify(assistant)}\n`),
    ]),
  );
  return filePath;
}

function moveSessionDir(rootA: string, rootB: string, sessionId = SESSION_ID): void {
  mkdirSync(join(rootB, PROJECT_KEY), { recursive: true });
  renameSync(join(rootA, PROJECT_KEY, sessionId), join(rootB, PROJECT_KEY, sessionId));
}

function countingAdapter(roots: readonly string[]): {
  adapter: ReturnType<typeof createDshHistoryAdapter>;
  parseCount: () => number;
} {
  const base = createDshHistoryAdapter({ roots });
  let parses = 0;
  return {
    adapter: {
      ...base,
      async parse(artifact) {
        parses++;
        return base.parse(artifact);
      },
    },
    parseCount: () => parses,
  };
}

async function sessionRequestCount(storage: AsyncStorage): Promise<number> {
  return (await storage.list([SESSION_ID])).length;
}

test('DSH JSONL move reuses the original source ID, stays idempotent, and deletion targets the new root', async () => {
  const dir = tempDir('loom-dsh-move-');
  const rootA = join(dir, 'dsh-a');
  const rootB = join(dir, 'dsh-b');
  const dataDir = join(dir, 'loom-data');
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));

  try {
    await storage.waitUntilReady();
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    const resolvedA = await realpath(rootA);
    const resolvedB = await realpath(rootB);
    const pathA = writeDshSession(rootA);

    const first = countingAdapter([rootA]);
    const managerA = new AgentSyncManager(storage, {
      adapters: [first.adapter],
      intervalMs: 0,
    });
    try {
      await managerA.scanAgent('dsh');
    } finally {
      await managerA.stop();
    }
    let sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
    const original = sources.find((source) => source.sessionId === SESSION_ID);
    assert.ok(original);
    assert.equal(original.path, pathA);
    assert.equal(original.root, resolvedA);
    assert.equal(await sessionRequestCount(storage), 1);

    moveSessionDir(rootA, rootB);
    const pathB = join(rootB, PROJECT_KEY, SESSION_ID, 'session.v4.jsonl.zstd');
    const second = countingAdapter([rootB]);
    const managerB = new AgentSyncManager(storage, {
      adapters: [second.adapter],
      intervalMs: 0,
    });
    try {
      await managerB.scanAgent('dsh');
      assert.equal(second.parseCount(), 1);
      sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources.length, 1);
      const moved = sources[0];
      assert.ok(moved);
      assert.equal(moved.id, original.id);
      assert.equal(moved.path, pathB);
      assert.equal(moved.root, resolvedB);
      assert.equal(moved.status, 'available');
      assert.equal(await sessionRequestCount(storage), 1);
      const records = await storage.list([SESSION_ID]);
      assert.equal(records.length, 1);
      const dshHistory = records[0]?.summary.dshHistory as { sourceId?: string } | undefined;
      assert.equal(dshHistory?.sourceId, original.id);

      await managerB.scanAgent('dsh');
      assert.equal(second.parseCount(), 1);
      sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources.length, 1);
      assert.equal(sources[0]?.id, original.id);
      assert.equal(sources[0]?.path, pathB);
      assert.equal(sources[0]?.root, resolvedB);
      assert.equal(await sessionRequestCount(storage), 1);
    } finally {
      await managerB.stop();
    }

    const candidates = await storage.resolveHomeDeleteAgentSources([{ sessionId: SESSION_ID }]);
    assert.equal(candidates.length, 1);
    const candidate = candidates[0];
    assert.ok(candidate);
    assert.equal(candidate.path, pathB);
    assert.equal(candidate.root, resolvedB);
    assert.equal(candidate.sourceId, original.id);

    const adapterB = createDshHistoryAdapter({ roots: [rootB] });
    assert.ok(adapterB.archiveLocal);
    const archived = await adapterB.archiveLocal({
      dataDir,
      resolvedRoot: candidate.root,
      targetPath: candidate.dir,
      artifactKind: candidate.artifactKind,
      sessionId: SESSION_ID,
      expectedFilePath: candidate.path,
      expectedIdentity: candidate.identity,
    });
    assert.equal(archived.kind, 'dir');
    assert.equal(existsSync(pathB), false);
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH JSONL keeps two simultaneously existing copies independent and untouched', async () => {
  const dir = tempDir('loom-dsh-copies-');
  const rootA = join(dir, 'dsh-a');
  const rootB = join(dir, 'dsh-b');
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));

  try {
    await storage.waitUntilReady();
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    const pathA = writeDshSession(rootA);
    const pathB = writeDshSession(rootB);

    const counting = countingAdapter([rootA, rootB]);
    const manager = new AgentSyncManager(storage, {
      adapters: [counting.adapter],
      intervalMs: 0,
    });
    try {
      await manager.scanAgent('dsh');
      assert.equal(counting.parseCount(), 2);
      let sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources.length, 2);
      assert.equal(sources.filter((source) => source.status === 'available').length, 2);
      assert.notEqual(
        sources.find((source) => source.path === pathA)?.id,
        sources.find((source) => source.path === pathB)?.id,
      );

      await manager.scanAgent('dsh');
      assert.equal(counting.parseCount(), 2);
      sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources.length, 2);
    } finally {
      await manager.stop();
    }

    // Removing A from configuration must not merge or touch the still-existing A copy.
    const bOnly = countingAdapter([rootB]);
    const managerB = new AgentSyncManager(storage, {
      adapters: [bOnly.adapter],
      intervalMs: 0,
    });
    try {
      await managerB.scanAgent('dsh');
    } finally {
      await managerB.stop();
    }
    const sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
    assert.equal(sources.length, 2);
    assert.equal(sources.find((source) => source.path === pathA)?.status, 'available');
    assert.equal(sources.find((source) => source.path === pathB)?.status, 'available');
    assert.equal(existsSync(pathA), true);
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH scan marks legacy duplicate rows with vanished paths missing and keeps one available row', async () => {
  const dir = tempDir('loom-dsh-legacy-');
  const rootA = join(dir, 'dsh-a');
  const rootB = join(dir, 'dsh-b');
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));

  try {
    await storage.waitUntilReady();
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    const resolvedA = await realpath(rootA);
    const resolvedB = await realpath(rootB);
    const pathA = writeDshSession(rootA);
    const managerA = new AgentSyncManager(storage, {
      adapters: [createDshHistoryAdapter({ roots: [rootA] })],
      intervalMs: 0,
    });
    try {
      await managerA.scanAgent('dsh');
    } finally {
      await managerA.stop();
    }
    const old = (await storage.listAgentSources({ agent: 'dsh', includeCleaned: true }))[0];
    assert.ok(old);
    assert.equal(old.path, pathA);
    assert.equal(old.root, resolvedA);

    moveSessionDir(rootA, rootB);
    const pathB = join(rootB, PROJECT_KEY, SESSION_ID, 'session.v4.jsonl.zstd');
    const legacyAdapter = createDshHistoryAdapter({ roots: [rootB] });
    const discovered = await legacyAdapter.discover();
    const artifact = discovered.artifacts.find((item) => item.path === pathB);
    assert.ok(artifact);
    const parsed = await legacyAdapter.parse(artifact);
    assert.ok(parsed);
    // Simulate the row left by the previous buggy scan: new location + deterministic B ID.
    await storage.upsertAgentSource({
      ...parsed,
      id: artifact.sourceId,
    });
    let sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
    assert.equal(sources.length, 2);
    assert.equal(sources.filter((source) => source.status === 'available').length, 2);

    const counting = countingAdapter([rootB]);
    const managerB = new AgentSyncManager(storage, {
      adapters: [counting.adapter],
      intervalMs: 0,
    });
    try {
      await managerB.scanAgent('dsh');
      assert.equal(counting.parseCount(), 0);
      await managerB.scanAgent('dsh');
      assert.equal(counting.parseCount(), 0);
    } finally {
      await managerB.stop();
    }

    sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
    assert.equal(sources.length, 2);
    assert.equal(sources.find((source) => source.id === old.id)?.status, 'missing');
    const available = sources.filter((source) => source.status === 'available');
    assert.equal(available.length, 1);
    assert.equal(available[0]?.path, pathB);
    assert.equal(available[0]?.root, resolvedB);
    const candidates = await storage.resolveHomeDeleteAgentSources([{ sessionId: SESSION_ID }]);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]?.path, pathB);
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH A→B→A copy collision keeps the B row bound and allocates a distinct A source', async () => {
  const dir = tempDir('loom-dsh-reappear-');
  const rootA = join(dir, 'dsh-a');
  const rootB = join(dir, 'dsh-b');
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));

  try {
    await storage.waitUntilReady();
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    const resolvedB = await realpath(rootB);
    const pathA = writeDshSession(rootA);

    const managerA = new AgentSyncManager(storage, {
      adapters: [createDshHistoryAdapter({ roots: [rootA] })],
      intervalMs: 0,
    });
    try {
      await managerA.scanAgent('dsh');
    } finally {
      await managerA.stop();
    }
    const original = (await storage.listAgentSources({ agent: 'dsh', includeCleaned: true }))[0];
    assert.ok(original);
    assert.equal(original.path, pathA);

    moveSessionDir(rootA, rootB);
    const pathB = join(rootB, PROJECT_KEY, SESSION_ID, 'session.v4.jsonl.zstd');
    const managerB = new AgentSyncManager(storage, {
      adapters: [createDshHistoryAdapter({ roots: [rootB] })],
      intervalMs: 0,
    });
    try {
      await managerB.scanAgent('dsh');
    } finally {
      await managerB.stop();
    }
    let sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.id, original.id);
    assert.equal(sources[0]?.path, pathB);

    // Recreate A while B still exists: the deterministic A ID collides with the moved row.
    writeDshSession(rootA);
    const collision = countingAdapter([rootA, rootB]);
    const managerBoth = new AgentSyncManager(storage, {
      adapters: [collision.adapter],
      intervalMs: 0,
    });
    try {
      await managerBoth.scanAgent('dsh');
      const parsesAfterCollision = collision.parseCount();
      await managerBoth.scanAgent('dsh');
      assert.equal(collision.parseCount(), parsesAfterCollision);
    } finally {
      await managerBoth.stop();
    }

    sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
    assert.equal(sources.length, 2);
    assert.equal(sources.filter((source) => source.status === 'available').length, 2);
    const rowB = sources.find((source) => source.path === pathB);
    const rowA = sources.find((source) => source.path === pathA);
    assert.ok(rowB);
    assert.ok(rowA);
    assert.equal(rowB.id, original.id);
    assert.equal(rowB.root, resolvedB);
    assert.notEqual(rowA.id, original.id);
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH stale legacy cleanup leaves unobserved sessions under the same old root available', async () => {
  const dir = tempDir('loom-dsh-stale-siblings-');
  const rootA = join(dir, 'dsh-a');
  const rootB = join(dir, 'dsh-b');
  const rootC = join(dir, 'dsh-c');
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));

  try {
    await storage.waitUntilReady();
    mkdirSync(rootA, { recursive: true });
    mkdirSync(rootB, { recursive: true });
    mkdirSync(rootC, { recursive: true });
    const resolvedA = await realpath(rootA);
    writeDshSession(rootA, SESSION_ID);
    const pathOtherA = writeDshSession(rootA, OTHER_SESSION_ID);

    const managerA = new AgentSyncManager(storage, {
      adapters: [createDshHistoryAdapter({ roots: [rootA] })],
      intervalMs: 0,
    });
    try {
      await managerA.scanAgent('dsh');
    } finally {
      await managerA.stop();
    }
    let sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
    assert.equal(sources.length, 2);
    const other = sources.find((source) => source.sessionId === OTHER_SESSION_ID);
    assert.ok(other);
    assert.equal(other.path, pathOtherA);
    assert.equal(other.root, resolvedA);

    // Simulate a legacy duplicate row for SESSION_ID at B while its old A row still exists.
    moveSessionDir(rootA, rootB);
    moveSessionDir(rootA, rootC, OTHER_SESSION_ID);
    const pathB = join(rootB, PROJECT_KEY, SESSION_ID, 'session.v4.jsonl.zstd');
    const legacyAdapter = createDshHistoryAdapter({ roots: [rootB] });
    const artifact = (await legacyAdapter.discover()).artifacts.find((item) => item.path === pathB);
    assert.ok(artifact);
    const parsed = await legacyAdapter.parse(artifact);
    assert.ok(parsed);
    await storage.upsertAgentSource({ ...parsed, id: artifact.sourceId });

    const managerB = new AgentSyncManager(storage, {
      adapters: [createDshHistoryAdapter({ roots: [rootB] })],
      intervalMs: 0,
    });
    try {
      await managerB.scanAgent('dsh');
    } finally {
      await managerB.stop();
    }

    sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
    const observedOld = sources.find(
      (source) => source.sessionId === SESSION_ID && source.root === resolvedA,
    );
    assert.ok(observedOld);
    assert.equal(observedOld.status, 'missing');
    const unobserved = sources.find((source) => source.id === other.id);
    assert.ok(unobserved);
    assert.equal(unobserved.status, 'available');
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH shared SQLite path resolves many artifacts with linear sessionId lookups', async () => {
  const dir = tempDir('loom-dsh-shared-sqlite-');
  const root = join(dir, 'dsh-sqlite');
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const artifactCount = 80;

  try {
    await storage.waitUntilReady();
    mkdirSync(root, { recursive: true });
    const resolvedRoot = await realpath(root);
    const dbPath = join(root, 'state.db');
    writeFileSync(dbPath, 'sqlite-placeholder\n');
    const artifacts = Array.from({ length: artifactCount }, (_, index) => {
      const sessionId = `shared-session-${String(index).padStart(3, '0')}`;
      return {
        agent: 'dsh' as const,
        sourceId: `dsh_shared_${index}`,
        backend: 'sqlite',
        artifactKind: 'file' as const,
        root,
        resolvedRoot,
        path: dbPath,
        dir: root,
        sessionId,
        identity: 'shared:1',
        size: 1,
        mtimeMs: 1,
      };
    });
    let parseCount = 0;
    const adapter: AgentHistoryAdapter = {
      agent: 'dsh',
      sourceTag: 'dsh-history',
      roots: [root],
      async discover() {
        return { artifacts, missingRoots: [] };
      },
      async parse(artifact) {
        parseCount++;
        return {
          agent: 'dsh',
          sourceId: artifact.sourceId,
          sessionId: artifact.sessionId ?? '',
          backend: artifact.backend,
          artifactKind: artifact.artifactKind,
          path: artifact.path,
          dir: artifact.dir,
          root: artifact.resolvedRoot,
          identity: artifact.identity,
          size: artifact.size,
          mtimeMs: artifact.mtimeMs,
          cwd: null,
          sessionName: null,
          firstUser: null,
          origin: null,
          parentSession: null,
          lastModel: null,
          lastProvider: null,
          updatedAt: '2026-12-28T00:00:00.000Z',
          replies: 0,
          inputTokens: null,
          outputTokens: null,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          totalTokens: null,
          turns: [],
          truncated: false,
          warnings: [],
        };
      },
    };

    let sessionIdReads = 0;
    const originalList = storage.listAgentSources.bind(storage);
    storage.listAgentSources = async (...args: Parameters<AsyncStorage['listAgentSources']>) => {
      const rows = await originalList(...args);
      return rows.map(
        (row) =>
          new Proxy(row, {
            get(target, property, receiver) {
              if (property === 'sessionId') sessionIdReads++;
              return Reflect.get(target, property, receiver);
            },
          }),
      );
    };

    const manager = new AgentSyncManager(storage, {
      adapters: [adapter],
      intervalMs: 0,
    });
    try {
      await manager.scanAgent('dsh');
      assert.equal(parseCount, artifactCount);
      sessionIdReads = 0;
      await manager.scanAgent('dsh');
      assert.equal(parseCount, artifactCount);
    } finally {
      await manager.stop();
    }

    const sources = await originalList({ agent: 'dsh', includeCleaned: true });
    assert.equal(sources.length, artifactCount);
    for (const artifact of artifacts) {
      const row = sources.find((source) => source.sessionId === artifact.sessionId);
      assert.ok(row);
      assert.equal(row.id, artifact.sourceId);
      assert.equal(row.path, dbPath);
      assert.equal(row.root, resolvedRoot);
      assert.equal(row.status, 'available');
    }
    assert.ok(
      sessionIdReads < artifactCount * 6,
      `expected linear sessionId reads, got ${sessionIdReads}`,
    );
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
