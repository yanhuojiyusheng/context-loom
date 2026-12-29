import './isolate-pi.ts';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { realpath } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { constants, zstdCompressSync } from 'node:zlib';
import { createDshHistoryAdapter } from '../src/adapters/dsh-adapter.ts';
import type { AgentHistoryAdapter } from '../src/agent-history.ts';
import { AgentSyncManager } from '../src/agent-sync.ts';
import { AsyncStorage } from '../src/async-storage.ts';
import { createLoomServer } from '../src/server.ts';

const SESSION_ID = 'dsh-move-1';
const OTHER_SESSION_ID = 'dsh-other-session';
const PROJECT_KEY = '--workspace-dsh-app--';

function tempDir(prefix: string): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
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

function writeDshGeneration(
  root: string,
  sessionId: string,
  options: { version: number; fileName: string; userText: string; assistantText: string },
): string {
  const sessionDir = join(root, PROJECT_KEY, sessionId);
  mkdirSync(sessionDir, { recursive: true });
  const header = {
    type: 'session',
    version: options.version,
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
      content: [{ type: 'text', text: options.userText }],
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
        content: [{ type: 'text', text: options.assistantText }],
      },
      stream: [],
      usage: { inputTokens: 10, outputTokens: 5 },
    },
  };
  const filePath = join(sessionDir, options.fileName);
  writeFileSync(
    filePath,
    Buffer.concat([
      zstdFrame(`${JSON.stringify(header)}\n`),
      zstdFrame(`${JSON.stringify(user)}\n${JSON.stringify(assistant)}\n`),
    ]),
  );
  return filePath;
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

async function fetchHomeRows(
  base: string,
  query: string,
  expected: number,
): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + 15_000;
  let rows: Array<Record<string, unknown>> = [];
  while (Date.now() < deadline) {
    const res = await fetch(`${base}/api/home/sessions?format=summary&${query}`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { rows: Array<Record<string, unknown>> };
    rows = body.rows;
    if (rows.length === expected) return rows;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return rows;
}

test('DSH JSONL generation switch in the same session directory updates the existing source in place', async () => {
  const dir = tempDir('loom-dsh-generation-');
  const root = join(dir, 'dsh-root');
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));

  try {
    await storage.waitUntilReady();
    mkdirSync(root, { recursive: true });
    const resolvedRoot = await realpath(root);
    const pathV4 = writeDshSession(root);
    const manager = new AgentSyncManager(storage, {
      adapters: [createDshHistoryAdapter({ roots: [root] })],
      intervalMs: 0,
    });
    try {
      await manager.scanAgent('dsh');
      let sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources.length, 1);
      const original = sources[0];
      assert.ok(original);
      assert.equal(original.path, pathV4);
      assert.equal(original.root, resolvedRoot);
      assert.equal(original.firstUser, 'Move this DSH JSONL session');
      assert.equal(await sessionRequestCount(storage), 1);

      rmSync(pathV4);
      const pathV5 = writeDshGeneration(root, SESSION_ID, {
        version: 5,
        fileName: 'session.v5.jsonl.zstd',
        userText: 'DSH generation five question',
        assistantText: 'DSH generation five answer.',
      });
      await manager.scanAgent('dsh');
      sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources.length, 1);
      const updated = sources[0];
      assert.ok(updated);
      assert.equal(updated.id, original.id);
      assert.equal(updated.path, pathV5);
      assert.equal(updated.dir, original.dir);
      assert.equal(updated.root, resolvedRoot);
      assert.equal(updated.status, 'available');
      assert.equal(updated.firstUser, 'DSH generation five question');
      assert.equal(await sessionRequestCount(storage), 1);
      const records = await storage.list([SESSION_ID]);
      assert.equal(records.length, 1);
      const dshHistory = records[0]?.summary.dshHistory as { sourceId?: string } | undefined;
      assert.equal(dshHistory?.sourceId, original.id);

      await manager.scanAgent('dsh');
      sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources.length, 1);
      assert.equal(sources[0]?.id, original.id);
      assert.equal(sources[0]?.path, pathV5);
      assert.equal(await sessionRequestCount(storage), 1);
    } finally {
      await manager.stop();
    }
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH generation switch survives archive delete, restore, and a second delete', async () => {
  const dir = tempDir('loom-dsh-generation-trash-');
  const dataDir = join(dir, 'loom-data');
  const piRoot = join(dir, 'pi-sessions');
  const root = join(dir, 'dsh-root');
  mkdirSync(piRoot, { recursive: true });
  mkdirSync(root, { recursive: true });
  const pathV4 = writeDshSession(root);
  const loom = createLoomServer({ dataDir, piRoots: [piRoot], dshRoots: [root] });
  await loom.ready();
  await new Promise<void>((resolve) => loom.listen(0, '127.0.0.1', resolve));
  const { port } = loom.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  const deleteBody = {
    sessions: [{ sessionId: SESSION_ID, key: `session:${SESSION_ID}` }],
    archiveDshFiles: true,
  };

  try {
    let syncRes = await fetch(`${base}/api/dsh/sync`, { method: 'POST' });
    assert.equal(syncRes.status, 200);
    const firstSync = (await syncRes.json()) as { completed: number; failed: number };
    assert.equal(firstSync.completed, 1);
    assert.equal(firstSync.failed, 0);
    assert.equal(existsSync(pathV4), true);

    rmSync(pathV4);
    const pathV5 = writeDshGeneration(root, SESSION_ID, {
      version: 5,
      fileName: 'session.v5.jsonl.zstd',
      userText: 'Switched DSH generation question',
      assistantText: 'Switched DSH generation answer.',
    });
    const originalBytes = readFileSync(pathV5);
    syncRes = await fetch(`${base}/api/dsh/sync`, { method: 'POST' });
    assert.equal(syncRes.status, 200);
    const switchedSync = (await syncRes.json()) as { completed: number; failed: number };
    assert.equal(switchedSync.completed, 1);
    assert.equal(switchedSync.failed, 0);
    assert.equal((await fetchHomeRows(base, 'agent=dsh', 1)).length, 1);
    const switchedRequests = (await (
      await fetch(`${base}/api/requests?session=${encodeURIComponent(SESSION_ID)}`)
    ).json()) as Array<{ id: string }>;
    assert.equal(switchedRequests.length, 1);
    const switchedDetail = (await (
      await fetch(`${base}/api/requests/${switchedRequests[0]!.id}`)
    ).json()) as unknown;
    assert.match(JSON.stringify(switchedDetail), /Switched DSH generation question/);

    const firstDelete = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(deleteBody),
    });
    const firstDeleteText = await firstDelete.text();
    assert.equal(firstDelete.status, 200, firstDeleteText);
    assert.equal((JSON.parse(firstDeleteText) as { archivedDshCount: number }).archivedDshCount, 1);
    assert.equal(existsSync(pathV5), false);

    const restoreRes = await fetch(`${base}/api/home/sessions/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ key: `session:${SESSION_ID}`, sessionId: SESSION_ID }],
      }),
    });
    const restoreText = await restoreRes.text();
    assert.equal(restoreRes.status, 200, restoreText);
    assert.equal(
      (JSON.parse(restoreText) as { restoredFromArchiveCount: number }).restoredFromArchiveCount,
      1,
    );
    assert.deepEqual(readFileSync(pathV5), originalBytes);
    assert.equal((await fetchHomeRows(base, 'agent=dsh', 1)).length, 1);
    const restoredRequests = (await (
      await fetch(`${base}/api/requests?session=${encodeURIComponent(SESSION_ID)}`)
    ).json()) as Array<{ id: string }>;
    assert.equal(restoredRequests.length, 1);

    const secondDelete = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(deleteBody),
    });
    const secondDeleteText = await secondDelete.text();
    assert.equal(secondDelete.status, 200, secondDeleteText);
    assert.equal(
      (JSON.parse(secondDeleteText) as { archivedDshCount: number }).archivedDshCount,
      1,
    );
    assert.equal(existsSync(pathV5), false);
    const trashRows = await fetchHomeRows(base, 'view=trash&agent=dsh', 1);
    assert.equal(trashRows.length, 1);
    assert.ok((trashRows[0]?.dshFileArchived as { archiveName?: string } | undefined)?.archiveName);
    assert.equal((await fetchHomeRows(base, 'agent=dsh', 0)).length, 0);
    const finalRequests = (await (
      await fetch(`${base}/api/requests?session=${encodeURIComponent(SESSION_ID)}`)
    ).json()) as Array<{ id: string }>;
    assert.equal(finalRequests.length, 0);
  } finally {
    loom.closeAllConnections();
    await new Promise<void>((resolve) => loom.close(() => resolve()));
    await loom.shutdown(5000);
    rmSync(dir, { recursive: true, force: true });
  }
});

function appendDshTurn(
  filePath: string,
  seq: number,
  userText: string,
  assistantText: string,
): void {
  const baseTime = Date.parse('2026-12-28T00:01:00.000Z');
  const turn = Math.floor(seq / 2);
  const user = {
    seq,
    type: 'user/message',
    time: baseTime + seq * 1000,
    surfaceOp: 'append',
    data: {
      id: `u${seq}`,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: userText }],
    },
  };
  const assistant = {
    seq: seq + 1,
    type: 'assistant/message',
    time: baseTime + (seq + 1) * 1000,
    surfaceOp: 'append',
    data: {
      turn,
      step: 0,
      message: {
        id: `a${seq + 1}`,
        role: 'assistant',
        source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4-pro' },
        content: [{ type: 'text', text: assistantText }],
      },
      stream: [],
      usage: { inputTokens: 10, outputTokens: 5 },
    },
  };
  appendFileSync(filePath, zstdFrame(`${JSON.stringify(user)}\n${JSON.stringify(assistant)}\n`));
}

test('DSH missing source returns unchanged after trash purge and accepts a third turn', async () => {
  const dir = tempDir('loom-dsh-purge-revive-');
  const root = join(dir, 'dsh-root');
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const sessionDir = join(root, PROJECT_KEY, SESSION_ID);
  const parkedDir = join(dir, 'parked-dsh-session');
  const upsertOutcomes: string[] = [];

  try {
    await storage.waitUntilReady();
    mkdirSync(root, { recursive: true });
    const filePath = writeDshSession(root);
    const originalUpsert = storage.upsertAgentSource.bind(storage);
    storage.upsertAgentSource = async (input) => {
      const outcome = await originalUpsert(input);
      upsertOutcomes.push(outcome);
      return outcome;
    };
    const manager = new AgentSyncManager(storage, {
      adapters: [createDshHistoryAdapter({ roots: [root] })],
      intervalMs: 0,
    });
    const activeHomeRow = async () => {
      await storage.refreshHomeSessions([SESSION_ID]);
      const page = await storage.homeSummaryPage(0, 50);
      return page.rows.find((row) => row.sessionId === SESSION_ID);
    };

    try {
      await manager.scanAgent('dsh');
      assert.deepEqual(upsertOutcomes, ['ready']);
      let sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources.length, 1);
      assert.equal(sources[0]?.status, 'available');
      assert.equal(await sessionRequestCount(storage), 1);
      let active = await activeHomeRow();
      assert.ok(active, 'initial active home row missing');
      assert.equal(active.agentSource?.status, 'available');

      const key = `session:${SESSION_ID}`;
      const deleted = await storage.deleteHomeSessions([{ sessionId: SESSION_ID, key }]);
      assert.deepEqual(deleted.deleted, [SESSION_ID]);
      assert.equal(existsSync(filePath), true);
      assert.equal((await storage.getTrashedSession({ key }))?.kind, 'dsh');

      appendDshTurn(filePath, 2, 'Second DSH question', 'Second DSH answer.');
      await manager.scanAgent('dsh');
      sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources.length, 1);
      assert.equal(sources[0]?.status, 'available');
      assert.equal(await sessionRequestCount(storage), 2);
      active = await activeHomeRow();
      assert.ok(active, 'revived active home row missing after append');
      assert.equal(active.agentSource?.status, 'available');
      assert.equal(active.requests, 2);

      const contentBeforeReturn = readFileSync(filePath);
      const statBeforeReturn = statSync(filePath);
      renameSync(sessionDir, parkedDir);
      await manager.scanAgent('dsh');
      sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources.length, 1);
      assert.equal(sources[0]?.status, 'missing');

      const purged = await storage.purgeTrashedSessions([{ sessionId: SESSION_ID, key }]);
      assert.ok(purged.purged.includes(key));
      sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources[0]?.status, 'missing');

      renameSync(parkedDir, sessionDir);
      assert.deepEqual(readFileSync(filePath), contentBeforeReturn);
      const statAfterReturn = statSync(filePath);
      assert.equal(statAfterReturn.ino, statBeforeReturn.ino);
      assert.equal(statAfterReturn.mtimeMs, statBeforeReturn.mtimeMs);
      assert.equal(statAfterReturn.size, statBeforeReturn.size);

      upsertOutcomes.length = 0;
      await manager.scanAgent('dsh');
      assert.deepEqual(
        upsertOutcomes,
        ['ready'],
        `expected upsert to return ready after unchanged directory returned, got ${JSON.stringify(upsertOutcomes)}`,
      );
      sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources.length, 1);
      assert.equal(sources[0]?.status, 'available');
      assert.equal(await sessionRequestCount(storage), 2);
      active = await activeHomeRow();
      assert.ok(active, 'active home row missing after unchanged directory returned');
      assert.equal(active.agentSource?.status, 'available');
      assert.equal(active.requests, 2);

      appendDshTurn(filePath, 4, 'Third DSH question', 'Third DSH answer.');
      await manager.scanAgent('dsh');
      sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources[0]?.status, 'available');
      assert.equal(await sessionRequestCount(storage), 3);
      active = await activeHomeRow();
      assert.ok(active, 'active home row missing after third turn');
      assert.equal(active.agentSource?.status, 'available');
      assert.equal(active.requests, 3);
    } finally {
      await manager.stop();
    }
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH purging old trash after revival preserves the first active request', async () => {
  const dir = tempDir('loom-dsh-purge-revived-');
  const root = join(dir, 'dsh-root');
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));

  try {
    await storage.waitUntilReady();
    mkdirSync(root, { recursive: true });
    const pathV4 = writeDshSession(root);
    const manager = new AgentSyncManager(storage, {
      adapters: [createDshHistoryAdapter({ roots: [root] })],
      intervalMs: 0,
    });
    const activeHomeRow = async () => {
      await storage.refreshHomeSessions([SESSION_ID]);
      const page = await storage.homeSummaryPage(0, 50);
      return page.rows.find((row) => row.sessionId === SESSION_ID);
    };

    try {
      await manager.scanAgent('dsh');
      assert.equal(await sessionRequestCount(storage), 1);
      let active = await activeHomeRow();
      assert.ok(active, 'initial active home row missing');
      assert.equal(active.requests, 1);

      const key = `session:${SESSION_ID}`;
      const deleted = await storage.deleteHomeSessions([{ sessionId: SESSION_ID, key }]);
      assert.deepEqual(deleted.deleted, [SESSION_ID]);
      const trashed = await storage.getTrashedSession({ key });
      assert.equal(trashed?.kind, 'dsh');
      assert.equal(trashed?.summary.requests, 1);

      rmSync(pathV4);
      const pathV5 = writeDshGeneration(root, SESSION_ID, {
        version: 5,
        fileName: 'session.v5.jsonl.zstd',
        userText: 'Move this DSH JSONL session',
        assistantText: 'DSH session moved.',
      });
      appendDshTurn(pathV5, 2, 'Second DSH question', 'Second DSH answer.');
      await manager.scanAgent('dsh');
      assert.equal(await sessionRequestCount(storage), 2);
      let sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources.length, 1);
      assert.equal(sources[0]?.status, 'available');

      const purged = await storage.purgeTrashedSessions([{ sessionId: SESSION_ID, key }]);
      assert.ok(purged.purged.includes(key));
      assert.equal(
        await sessionRequestCount(storage),
        2,
        'first active request should survive purging the old trash snapshot',
      );
      sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources[0]?.status, 'available');
      active = await activeHomeRow();
      assert.ok(active, 'active home row missing after purge');
      assert.equal(active.agentSource?.status, 'available');
      assert.equal(active.requests, 2);

      await manager.scanAgent('dsh');
      assert.equal(await sessionRequestCount(storage), 2);

      appendDshTurn(pathV5, 4, 'Third DSH question', 'Third DSH answer.');
      await manager.scanAgent('dsh');
      assert.equal(await sessionRequestCount(storage), 3);
      active = await activeHomeRow();
      assert.ok(active, 'active home row missing after third turn');
      assert.equal(active.agentSource?.status, 'available');
      assert.equal(active.requests, 3);
    } finally {
      await manager.stop();
    }
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH JSONL log rotation in an existing directory keeps a single source without duplicating', async () => {
  const dir = tempDir('loom-dsh-rotate-dir-');
  const root = join(dir, 'dsh-root');
  const dbPath = join(dir, 'loom.sqlite');
  const storage = new AsyncStorage(dbPath);
  try {
    const pathV4 = writeDshGeneration(root, SESSION_ID, {
      version: 4,
      fileName: 'session.v4.jsonl.zstd',
      userText: 'Initial turn before rotation',
      assistantText: 'Initial reply.',
    });
    const manager = new AgentSyncManager(storage, {
      adapters: [createDshHistoryAdapter({ roots: [root] })],
      intervalMs: 0,
    });
    try {
      await manager.scanAgent('dsh');
      let sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources.length, 1);
      const originalId = sources[0]!.id;

      // Rotate log file inside the same session directory (remove v4, write v5).
      rmSync(pathV4);
      const pathV5 = writeDshGeneration(root, SESSION_ID, {
        version: 5,
        fileName: 'session.v5.jsonl.zstd',
        userText: 'Initial turn before rotation',
        assistantText: 'Initial reply.',
      });
      appendDshTurn(pathV5, 2, 'Turn after rotation', 'Reply after rotation.');

      await manager.scanAgent('dsh');
      sources = await storage.listAgentSources({ agent: 'dsh', includeCleaned: true });
      assert.equal(sources.length, 1);
      assert.equal(sources[0]!.id, originalId);
      assert.equal(sources[0]!.status, 'available');
      assert.equal(sources[0]!.path, pathV5);
    } finally {
      await manager.stop();
    }
  } finally {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
