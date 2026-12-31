import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createCodexHistoryAdapter } from '../src/adapters/codex-adapter.ts';
import { createOpenClawHistoryAdapter } from '../src/adapters/openclaw-adapter.ts';
import type { AgentHistoryAdapter } from '../src/agent-history.ts';
import { AgentSyncManager } from '../src/agent-sync.ts';
import { AsyncStorage } from '../src/async-storage.ts';
import { classifyAgentTrashOwnedRecords } from '../src/storage-requests.ts';

function tempDir(prefix: string): string {
  // Use `.native` so Windows 8.3 short paths (e.g. RUNNER~1) expand to match fs/promises realpath.
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

let mtimeBump = 0;
function bumpMtime(path: string): void {
  mtimeBump += 1;
  const time = new Date(1_766_900_000_000 + mtimeBump * 1_000);
  utimesSync(path, time, time);
}

function writeRollout(
  root: string,
  sessionId: string,
  turns: ReadonlyArray<{ q: string; a: string }>,
): string {
  const path = join(
    root,
    'sessions',
    '2026',
    '12',
    '30',
    `rollout-2026-12-30T00-00-00-${sessionId}.jsonl`,
  );
  mkdirSync(join(path, '..'), { recursive: true });
  const lines: Array<Record<string, unknown>> = [
    {
      timestamp: '2026-12-30T00:00:00.000Z',
      type: 'session_meta',
      payload: { id: sessionId, cwd: '/workspace/codex-trash', model_provider: 'openai' },
    },
    {
      timestamp: '2026-12-30T00:00:01.000Z',
      type: 'turn_context',
      payload: { model: 'gpt-5.3-codex', cwd: '/workspace/codex-trash' },
    },
  ];
  let second = 2;
  for (const turn of turns) {
    const timestamp = (offset: number) =>
      new Date(Date.UTC(2026, 11, 30, 0, 0, offset)).toISOString();
    lines.push(
      {
        timestamp: timestamp(second++),
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: turn.q }],
        },
      },
      {
        timestamp: timestamp(second++),
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: turn.a }],
        },
      },
      {
        timestamp: timestamp(second++),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 1_000,
              cached_input_tokens: 0,
              output_tokens: 500,
              reasoning_output_tokens: 0,
              total_tokens: 1_500,
            },
          },
        },
      },
    );
  }
  writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8');
  bumpMtime(path);
  return path;
}

function writeOpenClawSession(
  stateDir: string,
  sessionId: string,
  turns: ReadonlyArray<{ tag: string; q: string; a: string }>,
): string {
  const sessionsDir = join(stateDir, 'agents', 'main', 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(
    join(sessionsDir, 'sessions.json'),
    JSON.stringify({
      [`agent:main:${sessionId}`]: {
        sessionId,
        updatedAt: 1_766_900_000_000 + mtimeBump * 1_000,
        label: 'OpenClaw Trash Session',
        modelProvider: 'openai',
        model: 'gpt-5.3-codex',
        execCwd: '/workspace/openclaw-trash',
      },
    }),
    'utf8',
  );
  const lines: Array<Record<string, unknown>> = [
    {
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp: '2026-12-30T00:00:00.000Z',
      cwd: '/workspace/openclaw-trash',
    },
  ];
  for (const [index, turn] of turns.entries()) {
    lines.push(
      {
        type: 'message',
        id: `${turn.tag}-u${index}`,
        timestamp: new Date(Date.UTC(2026, 11, 30, 0, 0, index * 4 + 1)).toISOString(),
        message: { role: 'user', content: turn.q },
      },
      {
        type: 'message',
        id: `${turn.tag}-r${index}`,
        timestamp: new Date(Date.UTC(2026, 11, 30, 0, 0, index * 4 + 3)).toISOString(),
        message: {
          role: 'assistant',
          provider: 'openai',
          model: 'gpt-5.3-codex',
          content: [{ type: 'text', text: turn.a }],
          usage: { input: 1_000, output: 500, cacheRead: 0, cacheWrite: 0, total: 1_500 },
        },
      },
    );
  }
  const path = join(sessionsDir, `${sessionId}.jsonl`);
  writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8');
  bumpMtime(path);
  return path;
}

type RawRecord = {
  id: string;
  summary: string;
  source_id: string | null;
  root: string | null;
  source_status: string | null;
};

function rawRecords(dbPath: string, sessionId: string): RawRecord[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return (
      db
        .prepare(
          `SELECT r.id AS id, r.summary AS summary, s.id AS source_id, s.root AS root,
                  s.status AS source_status
             FROM records r
             LEFT JOIN agent_sources s
               ON s.session_id = r.session_id
              AND s.id = COALESCE(
                json_extract(r.summary, '$.codexHistory.sourceId'),
                json_extract(r.summary, '$.openclawHistory.sourceId'),
                json_extract(r.summary, '$.antigravitySourceId'),
                json_extract(r.summary, '$.sourceId')
              )
            WHERE r.session_id = ?
            ORDER BY r.id`,
        )
        .all(sessionId) as RawRecord[]
    ).map((row) => ({
      id: String(row.id),
      summary: String(row.summary),
      source_id: row.source_id == null ? null : String(row.source_id),
      root: row.root == null ? null : String(row.root),
      source_status: row.source_status == null ? null : String(row.source_status),
    }));
  } finally {
    db.close();
  }
}

function sourceRows(
  dbPath: string,
  agent: 'codex' | 'openclaw',
  sessionId: string,
): Array<{ id: string; status: string; root: string }> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        'SELECT id, status, root FROM agent_sources WHERE agent = ? AND session_id = ? ORDER BY id',
      )
      .all(agent, sessionId) as Array<{ id: string; status: string; root: string }>;
  } finally {
    db.close();
  }
}

function stripMarkers(dbPath: string, sessionId: string, sourceId?: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    if (sourceId === undefined) {
      db.prepare(
        `UPDATE records
            SET summary = json_remove(summary, '$.codexHistory', '$.openclawHistory')
          WHERE session_id = ?`,
      ).run(sessionId);
    } else {
      db.prepare(
        `UPDATE records
            SET summary = json_remove(summary, '$.codexHistory', '$.openclawHistory')
          WHERE session_id = ?
            AND COALESCE(
              json_extract(summary, '$.codexHistory.sourceId'),
              json_extract(summary, '$.openclawHistory.sourceId')
            ) = ?`,
      ).run(sessionId, sourceId);
    }
  } finally {
    db.close();
  }
}

function setSourceStatus(
  dbPath: string,
  agent: 'codex' | 'openclaw',
  sessionId: string,
  status: string,
): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('UPDATE agent_sources SET status = ? WHERE agent = ? AND session_id = ?').run(
      status,
      agent,
      sessionId,
    );
  } finally {
    db.close();
  }
}

function setSourceStatusById(dbPath: string, sourceId: string, status: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('UPDATE agent_sources SET status = ? WHERE id = ?').run(status, sourceId);
  } finally {
    db.close();
  }
}

function visibility(storage: AsyncStorage, dbPath: string, sessionId: string) {
  const activeRow = async () => {
    await storage.refreshHomeSessions([sessionId]);
    const page = await storage.homeSummaryPage(0, 50, 'updated', 'desc', '', 'active');
    return page.rows.find((row) => row.sessionId === sessionId);
  };
  const sessionCost = async () => {
    const totals = await storage.listSessionCostTotals();
    return {
      count: totals.reduce((sum, item) => sum + item.count, 0),
      amount: totals.reduce((sum, item) => sum + item.amount, 0),
      totalTokens: totals.reduce((sum, item) => sum + item.totalTokens, 0),
    };
  };
  return { activeRow, sessionCost, records: () => rawRecords(dbPath, sessionId) };
}

async function createCapturedTurn(
  storage: AsyncStorage,
  input: {
    id: string;
    sessionId: string;
    createdAt: string;
    source?: string;
  },
): Promise<void> {
  const model = 'gpt-5.3-codex';
  const responseId = `captured-${input.id}`;
  const summary = {
    client: 'openai',
    provider: 'openai',
    model,
    ...(input.source ? { source: input.source } : {}),
  };
  await storage.create({
    id: input.id,
    sessionId: input.sessionId,
    createdAt: input.createdAt,
    request: {
      model,
      messages: [{ role: 'user', content: `Captured ${input.id}` }],
    },
    summary,
  });
  await storage.complete(input.id, {
    status: 'complete',
    response: {
      model,
      messages: [{ role: 'assistant', content: `Captured reply ${input.id}` }],
      responseId,
      complete: true,
      usage: {
        prompt_tokens: 1_000,
        completion_tokens: 500,
        total_tokens: 1_500,
      },
    },
    rawResponse: JSON.stringify({ captured: input.id }),
    summary: {
      ...summary,
      responseId,
      complete: true,
    },
  });
}

test('Codex multi-root trash revive keeps only the available root through Home, cost, and purge', async () => {
  const root = tempDir('loom-codex-trash-root-');
  const rootA = join(root, 'codex-a');
  const rootB = join(root, 'codex-b');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = '019c9001-1111-7111-8111-111111111111';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createCodexHistoryAdapter({ roots: [rootA, rootB] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    writeRollout(rootA, sessionId, [
      { q: 'A1 question', a: 'A1 answer' },
      { q: 'A2 question', a: 'A2 answer' },
    ]);
    writeRollout(rootB, sessionId, [
      { q: 'B1 question', a: 'B1 answer' },
      { q: 'B2 question', a: 'B2 answer' },
    ]);
    await manager.scanAgent('codex');
    const initial = rawRecords(dbPath, sessionId);
    assert.equal(initial.length, 4);
    const state = visibility(storage, dbPath, sessionId);
    assert.equal((await state.activeRow())?.requests, 4);

    const key = `session:${sessionId}`;
    assert.deepEqual((await storage.deleteHomeSessions([{ sessionId, key }])).deleted, [sessionId]);
    assert.equal((await storage.getTrashedSession({ key }))?.kind, 'agent');

    rmSync(rootA, { recursive: true, force: true });
    writeRollout(rootB, sessionId, [
      { q: 'B3 question', a: 'B3 answer' },
      { q: 'B4 question', a: 'B4 answer' },
    ]);
    await manager.scanAgent('codex');

    const visible = await storage.list([sessionId]);
    assert.equal(visible.length, 2, 'only revived root B projections may be visible');
    assert.equal((await state.activeRow())?.requests, 2);
    const revivedCost = await state.sessionCost();
    assert.equal(revivedCost.count, 2);
    assert.equal(revivedCost.totalTokens, 3_000);

    const afterRevive = rawRecords(dbPath, sessionId);
    assert.equal(afterRevive.length, 4, 'hidden cleaned-root rows stay retained before purge');
    const visibleRoots = sourceRows(dbPath, 'codex', sessionId);
    assert.equal(visibleRoots.filter((row) => row.status === 'available').length, 1);
    assert.equal(visibleRoots.find((row) => row.status === 'available')?.root, rootB);
    assert.ok(
      afterRevive.every((row) => row.source_id !== null),
      'new Codex projections carry an explicit source marker',
    );
    assert.equal(afterRevive.filter((row) => row.root === rootB).length, 2);

    const purged = await storage.purgeTrashedSessions([{ sessionId, key }]);
    assert(purged.purged.includes(key));
    assert.equal(await storage.getTrashedSession({ key }), undefined);
    const afterPurge = rawRecords(dbPath, sessionId);
    assert.equal(afterPurge.length, 2);
    assert.deepEqual(afterPurge.map((row) => row.id).sort(), visible.map((row) => row.id).sort());
    assert.ok(afterPurge.every((row) => row.root === rootB));
    assert.equal((await state.activeRow())?.requests, 2);
    assert.equal((await state.sessionCost()).count, 2);
  } finally {
    await manager.stop();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('OpenClaw multi-root trash revive keeps only the available root through Home, cost, and purge', async () => {
  const root = tempDir('loom-openclaw-trash-root-');
  const stateA = join(root, 'state-a');
  const stateB = join(root, 'state-b');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'oc-trash-multi';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createOpenClawHistoryAdapter({ roots: [stateA, stateB] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    writeOpenClawSession(stateA, sessionId, [
      { tag: 'a1', q: 'A1 question', a: 'A1 answer' },
      { tag: 'a2', q: 'A2 question', a: 'A2 answer' },
    ]);
    writeOpenClawSession(stateB, sessionId, [
      { tag: 'b1', q: 'B1 question', a: 'B1 answer' },
      { tag: 'b2', q: 'B2 question', a: 'B2 answer' },
    ]);
    await manager.scanAgent('openclaw');
    const initial = rawRecords(dbPath, sessionId);
    assert.equal(initial.length, 4);
    const state = visibility(storage, dbPath, sessionId);
    assert.equal((await state.activeRow())?.requests, 4);

    const key = `session:${sessionId}`;
    assert.deepEqual((await storage.deleteHomeSessions([{ sessionId, key }])).deleted, [sessionId]);
    assert.equal((await storage.getTrashedSession({ key }))?.kind, 'agent');

    rmSync(stateA, { recursive: true, force: true });
    writeOpenClawSession(stateB, sessionId, [
      { tag: 'b3', q: 'B3 question', a: 'B3 answer' },
      { tag: 'b4', q: 'B4 question', a: 'B4 answer' },
    ]);
    await manager.scanAgent('openclaw');

    const visible = await storage.list([sessionId]);
    assert.equal(visible.length, 2, 'only revived root B projections may be visible');
    assert.equal((await state.activeRow())?.requests, 2);
    const revivedCost = await state.sessionCost();
    assert.equal(revivedCost.count, 2);
    assert.equal(revivedCost.totalTokens, 3_000);

    const afterRevive = rawRecords(dbPath, sessionId);
    assert.equal(afterRevive.length, 4, 'hidden cleaned-root rows stay retained before purge');
    assert.ok(
      afterRevive.every((row) => row.source_id !== null),
      'new OpenClaw projections carry an explicit source marker',
    );
    assert.equal(afterRevive.filter((row) => row.root === stateB).length, 2);
    const sources = sourceRows(dbPath, 'openclaw', sessionId);
    assert.equal(sources.filter((row) => row.status === 'available').length, 1);
    assert.equal(sources.find((row) => row.status === 'available')?.root, stateB);

    const purged = await storage.purgeTrashedSessions([{ sessionId, key }]);
    assert(purged.purged.includes(key));
    const afterPurge = rawRecords(dbPath, sessionId);
    assert.equal(afterPurge.length, 2);
    assert.deepEqual(afterPurge.map((row) => row.id).sort(), visible.map((row) => row.id).sort());
    assert.ok(afterPurge.every((row) => row.root === stateB));
    assert.equal((await state.activeRow())?.requests, 2);
    assert.equal((await state.sessionCost()).count, 2);
  } finally {
    await manager.stop();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex single-root trash rewrite replaces stale projections instead of reviving them', async () => {
  const root = tempDir('loom-codex-rewrite-');
  const codexHome = join(root, 'codex');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = '019c9002-2222-7222-8222-222222222222';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createCodexHistoryAdapter({ roots: [codexHome] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    writeRollout(codexHome, sessionId, [
      { q: 'Old 1', a: 'Old reply 1' },
      { q: 'Old 2', a: 'Old reply 2' },
    ]);
    await manager.scanAgent('codex');
    const old = rawRecords(dbPath, sessionId);
    assert.equal(old.length, 2);
    const key = `session:${sessionId}`;
    await storage.deleteHomeSessions([{ sessionId, key }]);

    writeRollout(codexHome, sessionId, [{ q: 'New only', a: 'New reply' }]);
    await manager.scanAgent('codex');

    const visible = await storage.list([sessionId]);
    assert.equal(visible.length, 1);
    const after = rawRecords(dbPath, sessionId);
    assert.equal(after.length, 1);
    const state = visibility(storage, dbPath, sessionId);
    assert.equal((await state.activeRow())?.requests, 1);
    assert.equal((await state.sessionCost()).count, 1);

    await storage.purgeTrashedSessions([{ sessionId, key }]);
    assert.equal(rawRecords(dbPath, sessionId).length, 1);
    assert.equal((await state.activeRow())?.requests, 1);
  } finally {
    await manager.stop();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('OpenClaw single-root trash rewrite replaces stale projections instead of reviving them', async () => {
  const root = tempDir('loom-openclaw-rewrite-');
  const stateDir = join(root, 'state');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'oc-trash-rewrite';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createOpenClawHistoryAdapter({ roots: [stateDir] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    writeOpenClawSession(stateDir, sessionId, [
      { tag: 'old1', q: 'Old 1', a: 'Old reply 1' },
      { tag: 'old2', q: 'Old 2', a: 'Old reply 2' },
    ]);
    await manager.scanAgent('openclaw');
    const old = rawRecords(dbPath, sessionId);
    assert.equal(old.length, 2);
    const key = `session:${sessionId}`;
    await storage.deleteHomeSessions([{ sessionId, key }]);

    writeOpenClawSession(stateDir, sessionId, [{ tag: 'new1', q: 'New only', a: 'New reply' }]);
    await manager.scanAgent('openclaw');

    const visible = await storage.list([sessionId]);
    assert.equal(visible.length, 1);
    const after = rawRecords(dbPath, sessionId);
    assert.equal(after.length, 1);
    const state = visibility(storage, dbPath, sessionId);
    assert.equal((await state.activeRow())?.requests, 1);
    assert.equal((await state.sessionCost()).count, 1);

    await storage.purgeTrashedSessions([{ sessionId, key }]);
    assert.equal(rawRecords(dbPath, sessionId).length, 1);
    assert.equal((await state.activeRow())?.requests, 1);
  } finally {
    await manager.stop();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('legacy unmarked Codex trash records keep row-level compatibility when no marked replacement exists', async () => {
  const root = tempDir('loom-codex-legacy-');
  const codexHome = join(root, 'codex');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = '019c9003-3333-7333-8333-333333333333';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createCodexHistoryAdapter({ roots: [codexHome] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    writeRollout(codexHome, sessionId, [
      { q: 'Legacy 1', a: 'Legacy reply 1' },
      { q: 'Legacy 2', a: 'Legacy reply 2' },
    ]);
    await manager.scanAgent('codex');
    stripMarkers(dbPath, sessionId);
    const key = `session:${sessionId}`;
    await storage.deleteHomeSessions([{ sessionId, key }]);
    assert.equal((await storage.list([sessionId])).length, 0);

    setSourceStatus(dbPath, 'codex', sessionId, 'available');
    const visible = await storage.list([sessionId]);
    assert.equal(visible.length, 2, 'legacy records revive through row-level source status');
    assert.equal(rawRecords(dbPath, sessionId).length, 2);
  } finally {
    await manager.stop();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex legacy unmarked stale projections stay hidden and are purged after shortened rewrite', async () => {
  const root = tempDir('loom-codex-legacy-rewrite-');
  const codexHome = join(root, 'codex');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'session-codex-legacy-rewrite';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createCodexHistoryAdapter({ roots: [codexHome] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    writeRollout(codexHome, sessionId, [
      { q: 'Legacy 1', a: 'Legacy reply 1' },
      { q: 'Legacy 2', a: 'Legacy reply 2' },
    ]);
    await manager.scanAgent('codex');
    stripMarkers(dbPath, sessionId);
    assert.equal(rawRecords(dbPath, sessionId).length, 2);
    const key = `session:${sessionId}`;
    await storage.deleteHomeSessions([{ sessionId, key }]);

    writeRollout(codexHome, sessionId, [{ q: 'New only', a: 'New reply' }]);
    await manager.scanAgent('codex');

    const visible = await storage.list([sessionId]);
    assert.equal(
      visible.length,
      1,
      'stale legacy turn must stay hidden behind the marked replacement',
    );
    assert.equal(rawRecords(dbPath, sessionId).length, 2, 'stale legacy row remains until purge');
    const state = visibility(storage, dbPath, sessionId);
    assert.equal((await state.activeRow())?.requests, 1);
    assert.equal((await state.sessionCost()).count, 1);

    await storage.purgeTrashedSessions([{ sessionId, key }]);
    const afterPurge = rawRecords(dbPath, sessionId);
    assert.equal(afterPurge.length, 1);
    assert.deepEqual(afterPurge.map((row) => row.id).sort(), visible.map((row) => row.id).sort());
    assert.equal((await state.activeRow())?.requests, 1);
    assert.equal((await state.sessionCost()).count, 1);
  } finally {
    await manager.stop();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('OpenClaw legacy unmarked trash projections stay hidden once marked replacements exist', async () => {
  const root = tempDir('loom-openclaw-legacy-');
  const stateDir = join(root, 'state');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'oc-trash-legacy';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createOpenClawHistoryAdapter({ roots: [stateDir] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    writeOpenClawSession(stateDir, sessionId, [
      { tag: 'old1', q: 'Legacy 1', a: 'Legacy reply 1' },
      { tag: 'old2', q: 'Legacy 2', a: 'Legacy reply 2' },
    ]);
    await manager.scanAgent('openclaw');
    stripMarkers(dbPath, sessionId);
    const old = rawRecords(dbPath, sessionId);
    assert.equal(old.length, 2);
    const key = `session:${sessionId}`;
    await storage.deleteHomeSessions([{ sessionId, key }]);

    writeOpenClawSession(stateDir, sessionId, [
      { tag: 'new1', q: 'New 1', a: 'New reply 1' },
      { tag: 'new2', q: 'New 2', a: 'New reply 2' },
    ]);
    await manager.scanAgent('openclaw');

    const visible = await storage.list([sessionId]);
    assert.equal(visible.length, 2, 'only marked replacement projections are visible');
    const after = rawRecords(dbPath, sessionId);
    assert.equal(after.length, 4, 'legacy rows remain retained until purge');
    const state = visibility(storage, dbPath, sessionId);
    assert.equal((await state.activeRow())?.requests, 2);
    assert.equal((await state.sessionCost()).count, 2);

    const purged = await storage.purgeTrashedSessions([{ sessionId, key }]);
    assert(purged.purged.includes(key));
    const afterPurge = rawRecords(dbPath, sessionId);
    assert.equal(afterPurge.length, 2);
    assert.deepEqual(afterPurge.map((row) => row.id).sort(), visible.map((row) => row.id).sort());
  } finally {
    await manager.stop();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('OpenClaw legacy unmarked plus marked projections in one trash row do not leak on same-id rewrite revive', async () => {
  const root = tempDir('loom-openclaw-legacy-mixed-');
  const stateA = join(root, 'state-a');
  const stateB = join(root, 'state-b');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'oc-legacy-mixed';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createOpenClawHistoryAdapter({ roots: [stateA, stateB] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    writeOpenClawSession(stateA, sessionId, [
      { tag: 'legacy1', q: 'Legacy 1', a: 'Legacy reply 1' },
      { tag: 'legacy2', q: 'Legacy 2', a: 'Legacy reply 2' },
    ]);
    writeOpenClawSession(stateB, sessionId, [
      { tag: 'b1', q: 'B1 question', a: 'B1 answer' },
      { tag: 'b2', q: 'B2 question', a: 'B2 answer' },
    ]);
    await manager.scanAgent('openclaw');
    const sources = sourceRows(dbPath, 'openclaw', sessionId);
    assert.equal(sources.length, 2);
    const sourceA = sources.find((row) => row.root === stateA);
    const sourceB = sources.find((row) => row.root === stateB);
    assert.ok(sourceA);
    assert.ok(sourceB);
    stripMarkers(dbPath, sessionId, sourceA.id);
    const beforeDelete = rawRecords(dbPath, sessionId);
    assert.equal(beforeDelete.length, 4);
    assert.equal(beforeDelete.filter((row) => row.source_id === null).length, 2);
    assert.equal(beforeDelete.filter((row) => row.source_id === sourceB.id).length, 2);

    const key = `session:${sessionId}`;
    await storage.deleteHomeSessions([{ sessionId, key }]);
    assert.equal((await storage.getTrashedSession({ key }))?.kind, 'agent');

    rmSync(stateA, { recursive: true, force: true });
    writeOpenClawSession(stateB, sessionId, [
      { tag: 'b1', q: 'B1 rewritten', a: 'B1 answer rewritten' },
      { tag: 'b2', q: 'B2 rewritten', a: 'B2 answer rewritten' },
    ]);
    await manager.scanAgent('openclaw');

    const state = visibility(storage, dbPath, sessionId);
    const visible = await storage.list([sessionId]);
    const homeRequests = (await state.activeRow())?.requests ?? 0;
    const cost = await state.sessionCost();
    const rawBeforePurge = rawRecords(dbPath, sessionId).length;
    const purged = await storage.purgeTrashedSessions([{ sessionId, key }]);
    const visibleAfterPurge = (await storage.list([sessionId])).length;
    const rawAfterPurge = rawRecords(dbPath, sessionId).length;

    assert.deepEqual(
      {
        list: visible.length,
        homeRequests,
        costCount: cost.count,
        costTokens: cost.totalTokens,
        rawBeforePurge,
        purged: purged.purged.includes(key),
        rawAfterPurge,
        listAfterPurge: visibleAfterPurge,
      },
      {
        list: 2,
        homeRequests: 2,
        costCount: 2,
        costTokens: 3_000,
        rawBeforePurge: 4,
        purged: true,
        rawAfterPurge: 2,
        listAfterPurge: 2,
      },
    );
  } finally {
    await manager.stop();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex zero-reply rebuild and OpenClaw partial-root scan preserve prior projections', async () => {
  const root = tempDir('loom-agent-trash-guards-');
  const codexHome = join(root, 'codex');
  const openclawState = join(root, 'openclaw');
  const dbPath = join(root, 'loom.sqlite');
  const codexSession = '019c9004-4444-7444-8444-444444444444';
  const openclawSession = 'oc-trash-guard';
  const storage = new AsyncStorage(dbPath);
  const openclawBase = createOpenClawHistoryAdapter({ roots: [openclawState] });
  const openclawPartial: AgentHistoryAdapter = {
    ...openclawBase,
    discover: async (options) => {
      const result = await openclawBase.discover(options);
      return { ...result, partialRoots: [openclawState] };
    },
  };
  const manager = new AgentSyncManager(storage, {
    adapters: [createCodexHistoryAdapter({ roots: [codexHome] }), openclawPartial],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    writeRollout(codexHome, codexSession, [
      { q: 'Codex old 1', a: 'Codex reply 1' },
      { q: 'Codex old 2', a: 'Codex reply 2' },
    ]);
    writeOpenClawSession(openclawState, openclawSession, [
      { tag: 'old1', q: 'OpenClaw old 1', a: 'OpenClaw reply 1' },
      { tag: 'old2', q: 'OpenClaw old 2', a: 'OpenClaw reply 2' },
    ]);
    await manager.scanAgent('codex');
    await manager.scanAgent('openclaw');
    const codexBefore = rawRecords(dbPath, codexSession).map((row) => row.id);
    const openclawBefore = rawRecords(dbPath, openclawSession).map((row) => row.id);
    assert.equal(codexBefore.length, 2);
    assert.equal(openclawBefore.length, 2);

    writeRollout(codexHome, codexSession, []);
    writeOpenClawSession(openclawState, openclawSession, [
      { tag: 'partial', q: 'Partial rewrite', a: 'Partial reply' },
    ]);
    await manager.scanAgent('codex');
    await manager.scanAgent('openclaw');

    assert.deepEqual(
      rawRecords(dbPath, codexSession).map((row) => row.id),
      codexBefore,
      'zero-reply rebuild must not prune previous Codex projections',
    );
    const openclawAfter = rawRecords(dbPath, openclawSession);
    assert.equal(openclawAfter.length, 3);
    for (const id of openclawBefore) {
      assert.ok(openclawAfter.some((row) => row.id === id));
    }
  } finally {
    await manager.stop();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex marked history revive preserves unmarked captured and unrelated records', async () => {
  const root = tempDir('loom-codex-captured-preserve-');
  const codexHome = join(root, 'codex');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = '019c9005-5555-7555-8555-555555555555';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createCodexHistoryAdapter({ roots: [codexHome] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    writeRollout(codexHome, sessionId, [
      { q: 'History 1', a: 'History reply 1' },
      { q: 'History 2', a: 'History reply 2' },
    ]);
    await manager.scanAgent('codex');
    const sourceId = sourceRows(dbPath, 'codex', sessionId)[0]?.id;
    assert.ok(sourceId);

    const capturedId = 'captured-codex-live';
    const sameShapeCapturedId = `${sourceId}_turn_99`;
    const unrelatedId = 'unrelated-other-source-live';
    await createCapturedTurn(storage, {
      id: capturedId,
      sessionId,
      createdAt: '2026-12-30T00:10:00.000Z',
    });
    await createCapturedTurn(storage, {
      id: sameShapeCapturedId,
      sessionId,
      createdAt: '2026-12-30T00:11:00.000Z',
    });
    await createCapturedTurn(storage, {
      id: unrelatedId,
      sessionId,
      createdAt: '2026-12-30T00:12:00.000Z',
      source: 'other-capture',
    });

    const key = `session:${sessionId}`;
    await storage.deleteHomeSessions([{ sessionId, key }]);
    assert.equal((await storage.getTrashedSession({ key }))?.kind, 'agent');

    writeRollout(codexHome, sessionId, [
      { q: 'History 1', a: 'History reply 1' },
      { q: 'History 2', a: 'History reply 2' },
      { q: 'History 3', a: 'History reply 3' },
    ]);
    await manager.scanAgent('codex');

    const state = visibility(storage, dbPath, sessionId);
    const visible = await storage.list([sessionId]);
    const homeRequests = (await state.activeRow())?.requests ?? 0;
    const cost = await state.sessionCost();
    const rawBeforePurge = rawRecords(dbPath, sessionId);
    assert.deepEqual(
      {
        list: visible.length,
        homeRequests,
        costCount: cost.count,
        costTokens: cost.totalTokens,
        rawBeforePurge: rawBeforePurge.length,
      },
      {
        list: 6,
        homeRequests: 6,
        costCount: 6,
        costTokens: 9_000,
        rawBeforePurge: 6,
      },
    );
    for (const id of [capturedId, sameShapeCapturedId, unrelatedId]) {
      const row = rawBeforePurge.find((record) => record.id === id);
      assert.ok(row, `captured record ${id} must remain retained`);
      assert.equal(
        Object.hasOwn(JSON.parse(row.summary) as Record<string, unknown>, 'codexHistory'),
        false,
        `captured record ${id} must not be marked as Codex history`,
      );
    }

    const purged = await storage.purgeTrashedSessions([{ sessionId, key }]);
    assert(purged.purged.includes(key));
    const afterPurge = rawRecords(dbPath, sessionId);
    assert.equal(afterPurge.length, 6);
    for (const id of [capturedId, sameShapeCapturedId, unrelatedId]) {
      assert.ok(afterPurge.some((record) => record.id === id));
    }
    assert.equal((await storage.list([sessionId])).length, 6);
    assert.equal((await state.activeRow())?.requests, 6);
    assert.equal((await state.sessionCost()).count, 6);
  } finally {
    await manager.stop();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('OpenClaw append-only rescan preserves unmarked captured records', async () => {
  const root = tempDir('loom-openclaw-captured-append-');
  const stateDir = join(root, 'state');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'oc-captured-append';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createOpenClawHistoryAdapter({ roots: [stateDir] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    writeOpenClawSession(stateDir, sessionId, [
      { tag: 'old1', q: 'Legacy 1', a: 'Legacy reply 1' },
      { tag: 'old2', q: 'Legacy 2', a: 'Legacy reply 2' },
    ]);
    await manager.scanAgent('openclaw');
    const sourceId = sourceRows(dbPath, 'openclaw', sessionId)[0]?.id;
    assert.ok(sourceId);
    stripMarkers(dbPath, sessionId, sourceId);
    const legacy = rawRecords(dbPath, sessionId);
    assert.equal(legacy.length, 2);
    assert.ok(legacy.every((row) => row.source_id === null));

    const capturedId = 'captured-openclaw-live';
    await createCapturedTurn(storage, {
      id: capturedId,
      sessionId,
      createdAt: '2026-12-30T00:10:00.000Z',
    });

    const key = `session:${sessionId}`;
    await storage.deleteHomeSessions([{ sessionId, key }]);
    assert.equal((await storage.getTrashedSession({ key }))?.kind, 'agent');

    writeOpenClawSession(stateDir, sessionId, [
      { tag: 'old1', q: 'Legacy 1', a: 'Legacy reply 1' },
      { tag: 'old2', q: 'Legacy 2', a: 'Legacy reply 2' },
      { tag: 'new3', q: 'Appended 3', a: 'Appended reply 3' },
    ]);
    await manager.scanAgent('openclaw');

    const state = visibility(storage, dbPath, sessionId);
    const visible = await storage.list([sessionId]);
    const homeRequests = (await state.activeRow())?.requests ?? 0;
    const cost = await state.sessionCost();
    const rawBeforePurge = rawRecords(dbPath, sessionId);
    assert.deepEqual(
      {
        list: visible.length,
        homeRequests,
        costCount: cost.count,
        costTokens: cost.totalTokens,
        rawBeforePurge: rawBeforePurge.length,
      },
      {
        list: 4,
        homeRequests: 4,
        costCount: 4,
        costTokens: 6_000,
        rawBeforePurge: 4,
      },
    );

    const purged = await storage.purgeTrashedSessions([{ sessionId, key }]);
    assert(purged.purged.includes(key));
    const afterPurge = rawRecords(dbPath, sessionId);
    assert.equal(afterPurge.length, 4);
    assert.ok(afterPurge.some((row) => row.id === capturedId));
    assert.equal((await storage.list([sessionId])).length, 4);
    assert.equal((await state.activeRow())?.requests, 4);
    assert.equal((await state.sessionCost()).count, 4);
  } finally {
    await manager.stop();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('non-Codex unmarked captured records stay visible beside marked projections in one trash row', () => {
  const db = new DatabaseSync(':memory:');
  const sessionId = 'non-codex-shared-trash-session';
  try {
    db.exec(`
      CREATE TABLE agent_sources(id TEXT PRIMARY KEY, agent TEXT NOT NULL, session_id TEXT NOT NULL, status TEXT NOT NULL);
      CREATE TABLE records(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, summary TEXT NOT NULL);
    `);
    db.prepare('INSERT INTO agent_sources(id, agent, session_id, status) VALUES(?, ?, ?, ?)').run(
      'dsh-source',
      'dsh',
      sessionId,
      'available',
    );
    const insert = db.prepare('INSERT INTO records(id, session_id, summary) VALUES(?, ?, ?)');
    insert.run('captured-unmarked', sessionId, JSON.stringify({ client: 'openai' }));
    insert.run(
      'marked-history',
      sessionId,
      JSON.stringify({
        source: 'dsh-history',
        dshHistory: { sourceId: 'dsh-source' },
      }),
    );

    const attribution = classifyAgentTrashOwnedRecords(db, {
      session_id: sessionId,
      source_id: 'dsh-source',
      record_ids: JSON.stringify(['captured-unmarked', 'marked-history']),
    });
    assert.deepEqual(attribution.hidden, []);
    assert.deepEqual(attribution.revived.sort(), ['captured-unmarked', 'marked-history']);
  } finally {
    db.close();
  }
});

test('Codex legacy dual-root projections stay hidden when their inferred root is cleaned or missing beside a marked sibling', async () => {
  for (const blockedStatus of ['cleaned', 'missing'] as const) {
    const root = tempDir(`loom-codex-legacy-blocked-${blockedStatus}-`);
    const rootA = join(root, 'codex-a');
    const rootB = join(root, 'codex-b');
    const dbPath = join(root, 'loom.sqlite');
    const sessionId = `codex-blocked-${blockedStatus}`;
    const storage = new AsyncStorage(dbPath);
    const manager = new AgentSyncManager(storage, {
      adapters: [createCodexHistoryAdapter({ roots: [rootA, rootB] })],
      intervalMs: 0,
    });

    try {
      await storage.waitUntilReady();
      writeRollout(rootA, sessionId, [
        { q: 'A1 question', a: 'A1 answer' },
        { q: 'A2 question', a: 'A2 answer' },
      ]);
      writeRollout(rootB, sessionId, [
        { q: 'B1 question', a: 'B1 answer' },
        { q: 'B2 question', a: 'B2 answer' },
      ]);
      await manager.scanAgent('codex');
      const sources = sourceRows(dbPath, 'codex', sessionId);
      const sourceA = sources.find((row) => row.root === rootA);
      const sourceB = sources.find((row) => row.root === rootB);
      assert.ok(sourceA);
      assert.ok(sourceB);
      stripMarkers(dbPath, sessionId, sourceA.id);
      const beforeDelete = rawRecords(dbPath, sessionId);
      assert.equal(beforeDelete.length, 4);
      const legacyAIds = beforeDelete.filter((row) => row.source_id === null).map((row) => row.id);
      assert.equal(legacyAIds.length, 2);
      const bIds = beforeDelete.filter((row) => row.source_id === sourceB.id).map((row) => row.id);
      assert.equal(bIds.length, 2);

      const key = `session:${sessionId}`;
      await storage.deleteHomeSessions([{ sessionId, key }]);
      assert.equal((await storage.getTrashedSession({ key }))?.kind, 'agent');
      writeRollout(rootB, sessionId, [
        { q: 'B1 question', a: 'B1 answer' },
        { q: 'B2 question', a: 'B2 answer' },
      ]);
      await manager.scanAgent('codex');
      setSourceStatusById(dbPath, sourceA.id, blockedStatus);

      const state = visibility(storage, dbPath, sessionId);
      const visible = await storage.list([sessionId]);
      assert.deepEqual(
        visible.map((row) => row.id).sort(),
        [...bIds].sort(),
        `stale legacy root A must stay hidden when A is ${blockedStatus} and B is available`,
      );
      assert.equal(rawRecords(dbPath, sessionId).length, 4);
      assert.equal((await state.activeRow())?.requests, 2);
      const cost = await state.sessionCost();
      assert.equal(cost.count, 2);
      assert.equal(cost.totalTokens, 3_000);

      const purged = await storage.purgeTrashedSessions([{ sessionId, key }]);
      assert(purged.purged.includes(key));
      assert.deepEqual(
        rawRecords(dbPath, sessionId)
          .map((row) => row.id)
          .sort(),
        [...bIds].sort(),
      );
      assert.equal((await storage.list([sessionId])).length, 2);
      assert.equal((await state.activeRow())?.requests, 2);
      assert.equal((await state.sessionCost()).count, 2);
    } finally {
      await manager.stop();
      await storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('OpenClaw append-only dual-root legacy data stays visible through revive and purge', async () => {
  const root = tempDir('loom-openclaw-append-dual-root-');
  const stateA = join(root, 'state-a');
  const stateB = join(root, 'state-b');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'openclaw-append-dual-root';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createOpenClawHistoryAdapter({ roots: [stateA, stateB] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    writeOpenClawSession(stateA, sessionId, [
      { tag: 'a1', q: 'A1 question', a: 'A1 answer' },
      { tag: 'a2', q: 'A2 question', a: 'A2 answer' },
    ]);
    writeOpenClawSession(stateB, sessionId, [
      { tag: 'b1', q: 'B1 question', a: 'B1 answer' },
      { tag: 'b2', q: 'B2 question', a: 'B2 answer' },
    ]);
    await manager.scanAgent('openclaw');
    const sources = sourceRows(dbPath, 'openclaw', sessionId);
    const sourceA = sources.find((row) => row.root === stateA);
    const sourceB = sources.find((row) => row.root === stateB);
    assert.ok(sourceA);
    assert.ok(sourceB);
    stripMarkers(dbPath, sessionId);
    const beforeDelete = rawRecords(dbPath, sessionId);
    assert.equal(beforeDelete.length, 4);
    assert.ok(beforeDelete.every((row) => row.source_id === null));
    const legacyIds = beforeDelete.map((row) => row.id).sort();

    const key = `session:${sessionId}`;
    await storage.deleteHomeSessions([{ sessionId, key }]);
    assert.equal((await storage.getTrashedSession({ key }))?.kind, 'agent');

    writeOpenClawSession(stateB, sessionId, [
      { tag: 'b1', q: 'B1 question', a: 'B1 answer' },
      { tag: 'b2', q: 'B2 question', a: 'B2 answer' },
      { tag: 'new1', q: 'Appended 3', a: 'Appended reply 3' },
    ]);
    await manager.scanAgent('openclaw');
    setSourceStatusById(dbPath, sourceA.id, 'available');

    const state = visibility(storage, dbPath, sessionId);
    const visible = await storage.list([sessionId]);
    const rawBeforePurge = rawRecords(dbPath, sessionId);
    assert.equal(rawBeforePurge.length, 5);
    assert.equal(rawBeforePurge.filter((row) => row.source_id === null).length, 2);
    assert.equal(visible.length, 5, 'unmarked old root A records must remain visible');
    assert.ok(legacyIds.every((id) => visible.some((row) => row.id === id)));
    assert.equal((await state.activeRow())?.requests, 5);
    const cost = await state.sessionCost();
    assert.equal(cost.count, 5);
    assert.equal(cost.totalTokens, 7_500);

    const purged = await storage.purgeTrashedSessions([{ sessionId, key }]);
    assert(purged.purged.includes(key));
    assert.equal(rawRecords(dbPath, sessionId).length, 5);
    assert.equal((await storage.list([sessionId])).length, 5);
    assert.equal((await state.activeRow())?.requests, 5);
    assert.equal((await state.sessionCost()).count, 5);
  } finally {
    await manager.stop();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Codex append-only dual-root legacy data stays visible through revive and purge', async () => {
  const root = tempDir('loom-codex-append-dual-root-');
  const rootA = join(root, 'codex-a');
  const rootB = join(root, 'codex-b');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'codex-append-dual-root';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createCodexHistoryAdapter({ roots: [rootA, rootB] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    writeRollout(rootA, sessionId, [
      { q: 'A1 question', a: 'A1 answer' },
      { q: 'A2 question', a: 'A2 answer' },
    ]);
    writeRollout(rootB, sessionId, [
      { q: 'B1 question', a: 'B1 answer' },
      { q: 'B2 question', a: 'B2 answer' },
    ]);
    await manager.scanAgent('codex');
    const sources = sourceRows(dbPath, 'codex', sessionId);
    assert.equal(sources.length, 2);
    const sourceA = sources.find((row) => row.root === rootA);
    assert.ok(sourceA);
    stripMarkers(dbPath, sessionId);
    const beforeDelete = rawRecords(dbPath, sessionId);
    assert.equal(beforeDelete.length, 4);
    assert.ok(beforeDelete.every((row) => row.source_id === null));
    const legacyIds = beforeDelete.map((row) => row.id).sort();

    const key = `session:${sessionId}`;
    await storage.deleteHomeSessions([{ sessionId, key }]);
    assert.equal((await storage.getTrashedSession({ key }))?.kind, 'agent');

    writeRollout(rootB, sessionId, [
      { q: 'B1 question', a: 'B1 answer' },
      { q: 'B2 question', a: 'B2 answer' },
      { q: 'Appended 3', a: 'Appended reply 3' },
    ]);
    await manager.scanAgent('codex');
    setSourceStatusById(dbPath, sourceA.id, 'available');

    const state = visibility(storage, dbPath, sessionId);
    const visible = await storage.list([sessionId]);
    const rawBeforePurge = rawRecords(dbPath, sessionId);
    assert.equal(rawBeforePurge.length, 5);
    assert.equal(rawBeforePurge.filter((row) => row.source_id === null).length, 2);
    assert.equal(visible.length, 5, 'unmarked old root A records must remain visible');
    assert.ok(legacyIds.every((id) => visible.some((row) => row.id === id)));
    assert.equal((await state.activeRow())?.requests, 5);
    const cost = await state.sessionCost();
    assert.equal(cost.count, 5);
    assert.equal(cost.totalTokens, 7_500);

    const purged = await storage.purgeTrashedSessions([{ sessionId, key }]);
    assert(purged.purged.includes(key));
    assert.equal(rawRecords(dbPath, sessionId).length, 5);
    assert.equal((await storage.list([sessionId])).length, 5);
    assert.equal((await state.activeRow())?.requests, 5);
    assert.equal((await state.sessionCost()).count, 5);
  } finally {
    await manager.stop();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('purging replaced legacy Codex turns after shortened revival does not block future turns', async () => {
  const root = tempDir('loom-codex-legacy-short-purge-');
  const rootA = join(root, 'codex-a');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'codex-legacy-short-purge';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createCodexHistoryAdapter({ roots: [rootA] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    writeRollout(rootA, sessionId, [
      { q: 'Old 1', a: 'Old reply 1' },
      { q: 'Old 2', a: 'Old reply 2' },
    ]);
    await manager.scanAgent('codex');
    stripMarkers(dbPath, sessionId);
    assert.equal(rawRecords(dbPath, sessionId).length, 2);

    const key = `session:${sessionId}`;
    await storage.deleteHomeSessions([{ sessionId, key }]);

    // Revive the same Codex source with shortened history (1 turn), then purge Trash.
    writeRollout(rootA, sessionId, [{ q: 'Revived 1', a: 'Revived reply 1' }]);
    await manager.scanAgent('codex');
    assert.equal((await storage.list([sessionId])).length, 1);

    const purged = await storage.purgeTrashedSessions([{ sessionId, key }]);
    assert(purged.purged.includes(key));
    assert.equal(rawRecords(dbPath, sessionId).length, 1);

    // Adding a new turn 2 later must not be blocked by deleted_requests.
    writeRollout(rootA, sessionId, [
      { q: 'Revived 1', a: 'Revived reply 1' },
      { q: 'New 2', a: 'New reply 2' },
    ]);
    await manager.scanAgent('codex');
    const finalList = await storage.list([sessionId]);
    assert.equal(finalList.length, 2, 'future turn 2 must import cleanly after purging stale turn');
  } finally {
    await manager.stop();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});
