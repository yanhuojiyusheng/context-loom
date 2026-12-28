import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { CodexCliResult } from '../src/adapters/codex-adapter.ts';
import {
  CODEX_STATE_DB_FILENAME,
  CODEX_THREAD_HISTORY_DB_FILENAME,
  configuredCodexRoots,
  discoverCodexSessionArtifacts,
  readCodexRolloutSession,
  readCodexSqliteSession,
  readCodexStateMetaMap,
  reconstructCodexSession,
} from '../src/codex-history.ts';
import { createLoomServer } from '../src/server.ts';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}

function writeRollout(path: string, lines: readonly Record<string, unknown>[]): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8');
}

function createStateDb(
  codexHome: string,
  threads: Array<{
    id: string;
    rolloutPath: string;
    title?: string;
    name?: string | null;
    firstUserMessage?: string | null;
    cwd?: string;
    modelProvider?: string;
    source?: string;
    archived?: number;
    tokensUsed?: number;
    updatedAt?: number;
  }>,
  spawnEdges: Array<{ parentId: string; childId: string }> = [],
): void {
  const db = new DatabaseSync(join(codexHome, CODEX_STATE_DB_FILENAME));
  try {
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        model_provider TEXT NOT NULL,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        name TEXT,
        first_user_message TEXT,
        sandbox_policy TEXT NOT NULL DEFAULT 'workspace-write',
        approval_mode TEXT NOT NULL DEFAULT 'on-request',
        tokens_used INTEGER NOT NULL DEFAULT 0,
        has_user_event INTEGER NOT NULL DEFAULT 1,
        archived INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE thread_spawn_edges (
        parent_thread_id TEXT NOT NULL,
        child_thread_id TEXT NOT NULL
      );
    `);
    const insertThread = db.prepare(`
      INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, name, first_user_message, tokens_used, archived)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const t of threads) {
      const ts = t.updatedAt ?? 1766810000000;
      insertThread.run(
        t.id,
        t.rolloutPath,
        ts - 10000,
        ts,
        t.source ?? 'cli',
        t.modelProvider ?? 'openai',
        t.cwd ?? '/workspace/codex-app',
        t.title ?? '',
        t.name ?? null,
        t.firstUserMessage ?? null,
        t.tokensUsed ?? 0,
        t.archived ?? 0,
      );
    }
    const insertEdge = db.prepare(
      'INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id) VALUES (?, ?)',
    );
    for (const edge of spawnEdges) {
      insertEdge.run(edge.parentId, edge.childId);
    }
  } finally {
    db.close();
  }
}

function createThreadHistoryDb(
  codexHome: string,
  items: Array<{
    threadId: string;
    turnId: string;
    itemId: string;
    ordinal: number;
    createdAtMs: number;
    item: Record<string, unknown>;
  }>,
): void {
  const db = new DatabaseSync(join(codexHome, CODEX_THREAD_HISTORY_DB_FILENAME));
  try {
    db.exec(`
      CREATE TABLE thread_items (
        thread_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        item_id TEXT NOT NULL,
        rollout_ordinal INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL,
        item_json TEXT NOT NULL,
        PRIMARY KEY (thread_id, turn_id, item_id)
      );
    `);
    const insert = db.prepare(`
      INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const entry of items) {
      insert.run(
        entry.threadId,
        entry.turnId,
        entry.itemId,
        entry.ordinal,
        entry.createdAtMs,
        JSON.stringify(entry.item),
      );
    }
  } finally {
    db.close();
  }
}

test('configuredCodexRoots includes CODEX_HOME and LOOM_CODEX_SESSION_DIRS without duplicates', () => {
  const codexHome = resolve(tmpdir(), 'codex-home');
  const codexExtra = resolve(tmpdir(), 'codex-extra');
  const roots = configuredCodexRoots({
    CODEX_HOME: codexHome,
    LOOM_CODEX_SESSION_DIRS: `${codexExtra}${delimiter}${codexHome}`,
  });
  assert.deepEqual(roots, [codexHome, codexExtra]);
});

test('discoverCodexSessionArtifacts parses rollout JSONL, enriches state_5.sqlite metadata, and deduplicates thread_history_1.sqlite', async () => {
  const dir = tempDir('loom-codex-history-');
  try {
    const mainId = '019c0001-1111-7111-8111-111111111111';
    const subId = '019c0002-2222-7222-8222-222222222222';
    const sqliteOnlyId = '019c0003-3333-7333-8333-333333333333';

    const mainRollout = join(
      dir,
      'sessions',
      '2026',
      '12',
      '27',
      `rollout-2026-12-27T06-00-00-${mainId}.jsonl`,
    );
    writeRollout(mainRollout, [
      {
        timestamp: '2026-12-27T06:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: mainId,
          cwd: '/workspace/demo',
          model_provider: 'openai',
          base_instructions: { text: 'You are Codex.' },
        },
      },
      {
        timestamp: '2026-12-27T06:00:01.000Z',
        type: 'turn_context',
        payload: { cwd: '/workspace/demo', model: 'gpt-5.3-codex' },
      },
      {
        timestamp: '2026-12-27T06:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Run tests and fix failures' }],
        },
      },
      {
        timestamp: '2026-12-27T06:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'Checking test suite first' }],
        },
      },
      {
        timestamp: '2026-12-27T06:00:04.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'exec_command',
          call_id: 'call_exec_1',
          arguments: '{"cmd":"pnpm test"}',
        },
      },
      {
        timestamp: '2026-12-27T06:00:05.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 200,
              cached_input_tokens: 80,
              output_tokens: 45,
              reasoning_output_tokens: 15,
              total_tokens: 245,
            },
          },
        },
      },
      {
        timestamp: '2026-12-27T06:00:06.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_exec_1',
          output: 'All 12 tests passed',
        },
      },
      {
        timestamp: '2026-12-27T06:00:07.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'All tests are passing now.' }],
        },
      },
      {
        timestamp: '2026-12-27T06:00:08.000Z',
        type: 'token_usage_record',
        payload: {
          info: {
            last_token_usage: {
              input_tokens: 260,
              cached_input_tokens: 180,
              output_tokens: 30,
              reasoning_output_tokens: 0,
              total_tokens: 290,
            },
          },
        },
      },
    ]);

    const archivedRollout = join(
      dir,
      'archived_sessions',
      `rollout-2026-12-27T05-00-00-${subId}.jsonl`,
    );
    writeRollout(archivedRollout, [
      {
        timestamp: '2026-12-27T05:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: subId,
          cwd: '/workspace/demo',
          source: { subagent: { thread_spawn: { parent_thread_id: mainId } } },
        },
      },
      {
        timestamp: '2026-12-27T05:00:01.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Audit diff' }],
        },
      },
      {
        timestamp: '2026-12-27T05:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Looks good.' }],
        },
      },
    ]);

    createStateDb(
      dir,
      [
        {
          id: mainId,
          rolloutPath: mainRollout,
          title: 'Fix test suite',
          name: 'Codex Test Repair',
          cwd: '/workspace/demo',
        },
        {
          id: subId,
          rolloutPath: archivedRollout,
          title: 'Subagent diff audit',
          cwd: '/workspace/demo',
          archived: 1,
        },
        {
          id: sqliteOnlyId,
          rolloutPath: '',
          title: 'Migrated Paginated Thread',
          cwd: '/workspace/migrated',
          tokensUsed: 512,
        },
      ],
      [{ parentId: mainId, childId: subId }],
    );

    createThreadHistoryDb(dir, [
      // Duplicate of mainId -> should be deduplicated in favor of rollout JSONL
      {
        threadId: mainId,
        turnId: 'turn-1',
        itemId: 'item-1',
        ordinal: 1,
        createdAtMs: 1766815202000,
        item: { type: 'UserMessage', text: 'Duplicate row' },
      },
      // SQLite-only thread -> should be discovered and parsed
      {
        threadId: sqliteOnlyId,
        turnId: 'turn-1',
        itemId: 'item-1',
        ordinal: 1,
        createdAtMs: 1766815201000,
        item: { type: 'UserMessage', text: 'Summarize paginated history' },
      },
      {
        threadId: sqliteOnlyId,
        turnId: 'turn-1',
        itemId: 'item-2',
        ordinal: 2,
        createdAtMs: 1766815205000,
        item: { type: 'AgentMessage', text: 'Paginated history summary ready.' },
      },
    ]);

    const { artifacts, missingRoots } = await discoverCodexSessionArtifacts([dir]);
    assert.deepEqual(missingRoots, []);
    assert.equal(artifacts.length, 3);

    const stateMeta = readCodexStateMetaMap(dir);
    const mainArtifact = artifacts.find((a) => a.sessionId === mainId);
    const subArtifact = artifacts.find((a) => a.sessionId === subId);
    const sqliteArtifact = artifacts.find((a) => a.sessionId === sqliteOnlyId);
    assert.equal(mainArtifact?.backend, 'jsonl');
    assert.equal(subArtifact?.backend, 'jsonl');
    assert.equal(sqliteArtifact?.backend, 'sqlite');

    const mainParsed = readCodexRolloutSession(mainRollout, mainId, stateMeta.get(mainId));
    assert.ok(mainParsed);
    const mainRec = reconstructCodexSession(mainParsed, 'codex_main');
    assert.equal(mainRec.sessionName, 'Codex Test Repair');
    assert.equal(mainRec.cwd, '/workspace/demo');
    assert.equal(mainRec.lastModel, 'gpt-5.3-codex');
    assert.equal(mainRec.replies, 2);
    assert.equal(mainRec.inputTokens, 460);
    assert.equal(mainRec.outputTokens, 75);
    assert.equal(mainRec.cacheReadTokens, 260);
    assert.equal(mainRec.turns[0]?.summary.stopReason, 'tool_calls');
    assert.equal(mainRec.turns[1]?.summary.stopReason, 'stop');

    const subParsed = readCodexRolloutSession(archivedRollout, subId, stateMeta.get(subId));
    assert.ok(subParsed);
    const subRec = reconstructCodexSession(subParsed, 'codex_sub');
    assert.equal(subRec.origin, 'subagent');
    assert.equal(subRec.parentSession, mainId);

    const sqliteParsed = readCodexSqliteSession(
      join(dir, CODEX_THREAD_HISTORY_DB_FILENAME),
      sqliteOnlyId,
      stateMeta.get(sqliteOnlyId),
    );
    assert.ok(sqliteParsed);
    const sqliteRec = reconstructCodexSession(sqliteParsed, 'codex_sqlite');
    assert.equal(sqliteRec.sessionName, 'Migrated Paginated Thread');
    assert.equal(sqliteRec.replies, 1);
    assert.equal(sqliteRec.totalTokens, 512);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server syncs Codex history into Home, defers Trash deletion, and invokes codex delete --force on permanent purge', async () => {
  const dataDir = tempDir('loom-codex-sync-data-');
  const codexHome = tempDir('loom-codex-sync-home-');
  const sessionId = '019c4444-5555-7666-8777-888888888888';
  const rolloutPath = join(
    codexHome,
    'sessions',
    '2026',
    '12',
    '27',
    `rollout-2026-12-27T07-00-00-${sessionId}.jsonl`,
  );

  writeRollout(rolloutPath, [
    {
      timestamp: '2026-12-27T07:00:00.000Z',
      type: 'session_meta',
      payload: { id: sessionId, cwd: '/workspace/codex-sync', model_provider: 'openai' },
    },
    {
      timestamp: '2026-12-27T07:00:01.000Z',
      type: 'turn_context',
      payload: { model: 'gpt-5.3-codex', cwd: '/workspace/codex-sync' },
    },
    {
      timestamp: '2026-12-27T07:00:02.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Inspect Codex sync pipeline' }],
      },
    },
    {
      timestamp: '2026-12-27T07:00:03.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Codex sync pipeline verified.' }],
      },
    },
  ]);

  const cliCalls: Array<{ args: readonly string[]; codexHome: string }> = [];
  let cliMode: 'ok' | 'not-found' | 'error' = 'ok';
  const codexCliRunner = async (
    args: readonly string[],
    options: { codexHome: string },
  ): Promise<CodexCliResult> => {
    cliCalls.push({ args, codexHome: options.codexHome });
    if (cliMode === 'error') {
      return { exitCode: 1, stdout: '', stderr: 'database is locked' };
    }
    if (cliMode === 'not-found') {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `No active or archived session found matching ${sessionId}`,
      };
    }
    rmSync(rolloutPath, { force: true });
    return { exitCode: 0, stdout: 'Deleted session', stderr: '' };
  };

  const server = createLoomServer({
    dataDir,
    codexRoots: [codexHome],
    codexCliRunner,
  });
  await server.ready();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 1. Trigger Codex sync & verify Settings exposes agentRoots.codex.
    const syncRes = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'codex' }),
    });
    assert.equal(syncRes.status, 200);

    const settingsBody = (await (await fetch(`${baseUrl}/api/settings`)).json()) as {
      info?: { agentRoots?: Record<string, string[]> };
    };
    assert.deepEqual(settingsBody.info?.agentRoots?.codex, [codexHome]);

    // Wait for Codex session to appear in Home index under agent=codex.
    const row = await waitFor(async () => {
      const res = await fetch(`${baseUrl}/api/home/sessions?format=summary&agent=codex`);
      if (res.status !== 200) return undefined;
      const body = (await res.json()) as {
        rows?: Array<{
          sessionId: string;
          client?: string;
          model?: string;
          requests?: number;
        }>;
      };
      return body.rows?.find((r) => r.sessionId === sessionId);
    });
    assert.equal(row.client, 'codex');
    assert.equal(row.model, 'gpt-5.3-codex');
    assert.equal(row.requests, 1);

    // 2. Soft-delete moves session to Trash deferred without calling `codex delete` or removing rollout file.
    const delRes = await fetch(`${baseUrl}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId }], archiveLocalFiles: true }),
    });
    assert.equal(delRes.status, 200);
    assert.equal(cliCalls.length, 0);
    assert.equal(existsSync(rolloutPath), true);

    const trashRes = await fetch(
      `${baseUrl}/api/home/sessions?format=summary&view=trash&agent=codex`,
    );
    assert.equal(trashRes.status, 200);
    const trashBody = (await trashRes.json()) as {
      rows?: Array<{ sessionId: string; client?: string; localFileArchived?: { kind?: string } }>;
    };
    const trashItem = trashBody.rows?.find((item) => item.sessionId === sessionId);
    assert.ok(trashItem);
    assert.equal(trashItem.client, 'codex');
    assert.equal(trashItem.localFileArchived?.kind, 'deferred');

    // 3. Restoring from Trash brings session back cleanly without invoking CLI.
    const restoreRes = await fetch(`${baseUrl}/api/home/sessions/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(cliCalls.length, 0);

    // 4. Soft-delete again, test purge failure keeps item in Trash (409), then succeed with `codex delete --force`.
    const delAgain = await fetch(`${baseUrl}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId }], archiveLocalFiles: true }),
    });
    assert.equal(delAgain.status, 200);

    cliMode = 'error';
    const purgeFail = await fetch(`${baseUrl}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId }] }),
    });
    assert.equal(purgeFail.status, 409);
    assert.equal(cliCalls.length, 1);
    assert.deepEqual(cliCalls[0]?.args, ['delete', '--force', sessionId]);
    assert.equal(existsSync(rolloutPath), true);

    cliMode = 'ok';
    const purgeOk = await fetch(`${baseUrl}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId }] }),
    });
    assert.equal(purgeOk.status, 200);
    assert.equal(cliCalls.length, 2);
    assert.deepEqual(cliCalls[1]?.args, ['delete', '--force', sessionId]);
    assert.equal(existsSync(rolloutPath), false);

    // 5. Idempotent purge when Codex already deleted the session ("No active or archived session found matching").
    const secondId = '019c7777-8888-7999-8aaa-bbbbbbbbbbbb';
    const secondRollout = join(
      codexHome,
      'sessions',
      '2026',
      '12',
      '27',
      `rollout-2026-12-27T08-00-00-${secondId}.jsonl`,
    );
    writeRollout(secondRollout, [
      {
        timestamp: '2026-12-27T08:00:00.000Z',
        type: 'session_meta',
        payload: { id: secondId, cwd: '/workspace/codex-sync' },
      },
      {
        timestamp: '2026-12-27T08:00:01.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Already gone on disk' }],
        },
      },
      {
        timestamp: '2026-12-27T08:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Done' }],
        },
      },
    ]);
    await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'codex' }),
    });
    await waitFor(async () => {
      const body = (await (
        await fetch(`${baseUrl}/api/home/sessions?format=summary&agent=codex`)
      ).json()) as { rows?: Array<{ sessionId: string }> };
      return body.rows?.find((r) => r.sessionId === secondId);
    });
    await fetch(`${baseUrl}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: secondId }], archiveLocalFiles: true }),
    });
    cliMode = 'not-found';
    const idempotentPurge = await fetch(`${baseUrl}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: secondId }] }),
    });
    assert.equal(idempotentPurge.status, 200);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
    await server.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(codexHome, { recursive: true, force: true });
  }
});

test('Codex SQLite artifact identity ignores unrelated thread writes', async () => {
  const dir = tempDir('loom-codex-shared-sqlite-');
  try {
    const targetId = '019c1001-1111-7111-8111-111111111111';
    const otherId = '019c1002-2222-7222-8222-222222222222';
    createStateDb(dir, [
      {
        id: targetId,
        rolloutPath: join(dir, 'missing-target.jsonl'),
        updatedAt: 1766810000000,
      },
      {
        id: otherId,
        rolloutPath: join(dir, 'missing-other.jsonl'),
        updatedAt: 1766810000000,
      },
    ]);
    const makeItem = (threadId: string, itemId: string, createdAtMs: number) => ({
      threadId,
      turnId: `turn-${itemId}`,
      itemId,
      ordinal: 1,
      createdAtMs,
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: `message ${itemId}` }],
      },
    });
    createThreadHistoryDb(dir, [
      makeItem(targetId, 'target-1', 1766810100000),
      makeItem(otherId, 'other-1', 1766810100000),
    ]);
    const historyPath = join(dir, CODEX_THREAD_HISTORY_DB_FILENAME);
    const before = (await discoverCodexSessionArtifacts([dir])).artifacts.find(
      (artifact) => artifact.sessionId === targetId,
    );
    assert.ok(before);

    const db = new DatabaseSync(historyPath);
    try {
      db.prepare(
        'INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        otherId,
        'turn-other-2',
        'other-2',
        2,
        1766811000000,
        JSON.stringify({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'other thread event' }],
        }),
      );
    } finally {
      db.close();
    }
    utimesSync(historyPath, new Date(1766811000000), new Date(1766811000000));
    const afterUnrelated = (await discoverCodexSessionArtifacts([dir])).artifacts.find(
      (artifact) => artifact.sessionId === targetId,
    );
    assert.ok(afterUnrelated);
    assert.equal(afterUnrelated.identity, before.identity);
    assert.equal(afterUnrelated.size, before.size);
    assert.equal(afterUnrelated.mtimeMs, before.mtimeMs);

    const db2 = new DatabaseSync(historyPath);
    try {
      db2
        .prepare(
          'INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms, item_json) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(
          targetId,
          'turn-target-2',
          'target-2',
          2,
          1766812000000,
          JSON.stringify({
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'target thread event' }],
          }),
        );
    } finally {
      db2.close();
    }
    const afterTarget = (await discoverCodexSessionArtifacts([dir])).artifacts.find(
      (artifact) => artifact.sessionId === targetId,
    );
    assert.ok(afterTarget);
    assert.notEqual(afterTarget.identity, before.identity);
    assert.notEqual(afterTarget.size, before.size);
    assert.notEqual(afterTarget.mtimeMs, before.mtimeMs);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
