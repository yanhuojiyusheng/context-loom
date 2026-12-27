import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { OpenCodeCliRunner } from '../src/adapters/opencode-adapter.ts';
import { AsyncStorage } from '../src/async-storage.ts';
import {
  configuredOpenCodeRoots,
  discoverOpenCodeSessionArtifacts,
  getOpenCodeConfigDir,
  getOpenCodeDataDir,
  OPENCODE_DB_FILENAME,
  readOpenCodeSqliteSession,
  reconstructOpenCodeSession,
} from '../src/opencode-history.ts';
import { createLoomServer } from '../src/server.ts';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if ('shutdown' in server && typeof server.shutdown === 'function') await server.shutdown();
}

async function waitFor<T>(fn: () => Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function createV2OpenCodeDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_v2 (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      parent_id TEXT,
      slug TEXT NOT NULL,
      directory TEXT NOT NULL,
      title TEXT,
      version TEXT NOT NULL,
      cost REAL DEFAULT 0 NOT NULL,
      tokens_input INTEGER DEFAULT 0 NOT NULL,
      tokens_output INTEGER DEFAULT 0 NOT NULL,
      tokens_reasoning INTEGER DEFAULT 0 NOT NULL,
      tokens_cache_read INTEGER DEFAULT 0 NOT NULL,
      tokens_cache_write INTEGER DEFAULT 0 NOT NULL,
      agent TEXT,
      model TEXT,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_archived INTEGER
    );
    CREATE TABLE IF NOT EXISTS session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_part (
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      call_id TEXT,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (message_id, ordinal)
    );
  `);
  return db;
}

function createV1OpenCodeTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      parent_id TEXT,
      slug TEXT NOT NULL,
      directory TEXT NOT NULL,
      title TEXT,
      version TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_archived INTEGER
    );
    CREATE TABLE IF NOT EXISTS message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS part (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
}

test('getOpenCodeDataDir, getOpenCodeConfigDir, and configuredOpenCodeRoots resolve XDG and overrides', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-opencode-roots-'));
  try {
    const xdgData = join(dir, 'xdg-data');
    const xdgConfig = join(dir, 'xdg-config');
    const customConfig = join(dir, 'custom-config');
    const extraDir = join(dir, 'extra-opencode');
    const customDbDir = join(dir, 'custom-db');

    assert.equal(getOpenCodeDataDir({ XDG_DATA_HOME: xdgData }), join(xdgData, 'opencode'));
    assert.equal(getOpenCodeConfigDir({ XDG_CONFIG_HOME: xdgConfig }), join(xdgConfig, 'opencode'));
    assert.equal(
      getOpenCodeConfigDir({ XDG_CONFIG_HOME: xdgConfig, OPENCODE_CONFIG_DIR: customConfig }),
      customConfig,
    );

    const roots = configuredOpenCodeRoots({
      XDG_DATA_HOME: xdgData,
      OPENCODE_DB: join(customDbDir, 'custom.db'),
      LOOM_OPENCODE_SESSION_DIRS: `${extraDir}${delimiter}${join(xdgData, 'opencode')}`,
    });
    assert.deepEqual(roots, [join(xdgData, 'opencode'), customDbDir, extraDir]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('OpenCode SQLite reader supports V2, V1, deduplication, tools, compaction, and per-session identity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-opencode-sqlite-'));
  const dbPath = join(dir, OPENCODE_DB_FILENAME);

  try {
    const db = createV2OpenCodeDb(dbPath);
    createV1OpenCodeTables(db);
    const t0 = 1_760_000_000_000;

    // V2 parent session with user, assistant + reasoning + tool call/result, compaction, and second turn.
    db.prepare(
      `INSERT INTO session_v2 (
        id, project_id, parent_id, slug, directory, title, version, cost,
        tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
        agent, model, time_created, time_updated
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'ses_v2_main',
      'proj_1',
      null,
      'main-slug',
      '/workspace/opencode-repo',
      'Refactor parser',
      '2.6.7',
      0.012,
      1200,
      300,
      150,
      4000,
      200,
      'build',
      JSON.stringify({ id: 'claude-sonnet-4-5', providerID: 'anthropic' }),
      t0,
      t0 + 5_000,
    );

    db.prepare(
      `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'msg_1',
      'ses_v2_main',
      'user',
      1,
      t0 + 100,
      t0 + 100,
      JSON.stringify({ text: 'Inspect src/parser.ts', time: { created: t0 + 100 } }),
    );
    db.prepare(
      `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'msg_2',
      'ses_v2_main',
      'assistant',
      2,
      t0 + 500,
      t0 + 1_000,
      JSON.stringify({
        agent: 'build',
        model: { id: 'claude-sonnet-4-5', providerID: 'anthropic' },
        content: [],
        finish: 'tool-calls',
        tokens: { input: 500, output: 120, reasoning: 80, cache: { read: 2000, write: 100 } },
        time: { created: t0 + 500, completed: t0 + 1_000 },
      }),
    );
    db.prepare(
      `INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'msg_2',
      'ses_v2_main',
      0,
      'reasoning',
      null,
      t0 + 510,
      t0 + 520,
      JSON.stringify({ type: 'reasoning', text: 'Let me read src/parser.ts first.' }),
    );
    db.prepare(
      `INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'msg_2',
      'ses_v2_main',
      1,
      'tool',
      'call_read_1',
      t0 + 600,
      t0 + 900,
      JSON.stringify({
        type: 'tool',
        id: 'call_read_1',
        name: 'read',
        state: {
          status: 'completed',
          input: { filePath: 'src/parser.ts' },
          content: [{ type: 'text', text: 'export function parse() { return 42; }' }],
        },
        time: { created: t0 + 600, completed: t0 + 900 },
      }),
    );

    // Compaction boundary followed by post-compaction assistant turn.
    db.prepare(
      `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'msg_3',
      'ses_v2_main',
      'compaction',
      3,
      t0 + 2_000,
      t0 + 2_100,
      JSON.stringify({
        status: 'completed',
        reason: 'auto',
        summary: 'Summary: parser.ts returns 42.',
        time: { created: t0 + 2_000 },
      }),
    );
    db.prepare(
      `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'msg_4',
      'ses_v2_main',
      'assistant',
      4,
      t0 + 3_000,
      t0 + 4_000,
      JSON.stringify({
        agent: 'build',
        model: { id: 'claude-sonnet-4-5', providerID: 'anthropic' },
        content: [{ type: 'text', text: 'The parser looks clean.' }],
        finish: 'stop',
        tokens: { input: 700, output: 180, reasoning: 70, cache: { read: 2000, write: 100 } },
        time: { created: t0 + 3_000, completed: t0 + 4_000 },
      }),
    );

    // V2 child subagent session.
    db.prepare(
      `INSERT INTO session_v2 (
        id, project_id, parent_id, slug, directory, title, version, cost,
        tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
        time_created, time_updated
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'ses_v2_child',
      'proj_1',
      'ses_v2_main',
      'child-slug',
      '/workspace/opencode-repo',
      'Subagent check',
      '2.6.7',
      0,
      100,
      50,
      0,
      0,
      0,
      t0 + 1_500,
      t0 + 2_500,
    );

    // Duplicate of ses_v2_main in V1 `session` table (must be deduplicated in favor of V2!)
    // plus an unmigrated V1-only session.
    db.prepare(
      `INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'ses_v2_main',
      'proj_1',
      null,
      'main-slug',
      '/workspace/opencode-repo',
      'Old V1 copy',
      '1.18.0',
      t0,
      t0 + 1_000,
    );
    db.prepare(
      `INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'ses_v1_legacy',
      'proj_1',
      null,
      'legacy-slug',
      '/workspace/legacy-repo',
      'Legacy V1 task',
      '1.18.0',
      t0 - 10_000,
      t0 - 5_000,
    );
    db.prepare(
      `INSERT INTO message (id, session_id, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      'msg_v1_1',
      'ses_v1_legacy',
      t0 - 9_000,
      t0 - 9_000,
      JSON.stringify({
        role: 'user',
        system: 'You are OpenCode V1.',
        time: { created: t0 - 9_000 },
      }),
    );
    db.prepare(
      `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'prt_v1_1',
      'msg_v1_1',
      'ses_v1_legacy',
      t0 - 9_000,
      t0 - 9_000,
      JSON.stringify({ type: 'text', text: 'Check legacy build' }),
    );
    db.prepare(
      `INSERT INTO message (id, session_id, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      'msg_v1_2',
      'ses_v1_legacy',
      t0 - 8_000,
      t0 - 7_000,
      JSON.stringify({
        role: 'assistant',
        modelID: 'gpt-4o',
        providerID: 'openai',
        cost: 0.004,
        finish: 'stop',
        tokens: { input: 200, output: 60, reasoning: 0, cache: { read: 50, write: 0 } },
        time: { created: t0 - 8_000, completed: t0 - 7_000 },
      }),
    );
    db.prepare(
      `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'prt_v1_2',
      'msg_v1_2',
      'ses_v1_legacy',
      t0 - 8_000,
      t0 - 7_000,
      JSON.stringify({ type: 'text', text: 'Legacy build passed.' }),
    );
    db.close();

    const firstDiscover = await discoverOpenCodeSessionArtifacts([dir]);
    assert.equal(firstDiscover.missingRoots.length, 0);
    assert.equal(firstDiscover.artifacts.length, 3);
    const mainArt = firstDiscover.artifacts.find((a) => a.sessionId === 'ses_v2_main');
    const childArt = firstDiscover.artifacts.find((a) => a.sessionId === 'ses_v2_child');
    const v1Art = firstDiscover.artifacts.find((a) => a.sessionId === 'ses_v1_legacy');
    assert.ok(mainArt && mainArt.schema === 'v2');
    assert.ok(childArt && childArt.schema === 'v2');
    assert.ok(v1Art && v1Art.schema === 'v1');

    // Parse & reconstruct V2 main session.
    const parsedMain = readOpenCodeSqliteSession(mainArt.path, mainArt.sessionId, 'v2');
    assert.ok(parsedMain);
    const reconMain = reconstructOpenCodeSession(parsedMain, 'opencode_main');
    assert.equal(reconMain.sessionName, 'Refactor parser');
    assert.equal(reconMain.firstUser, 'Inspect src/parser.ts');
    assert.equal(reconMain.cwd, '/workspace/opencode-repo');
    assert.equal(reconMain.lastModel, 'claude-sonnet-4-5');
    assert.equal(reconMain.lastProvider, 'anthropic');
    assert.equal(reconMain.replies, 2);
    assert.equal(reconMain.inputTokens, 1200);
    assert.equal(reconMain.outputTokens, 450); // output 300 + reasoning 150
    assert.equal(reconMain.cacheReadTokens, 4000);
    assert.equal(reconMain.cacheWriteTokens, 200);
    assert.equal(reconMain.totalTokens, 5850);

    // Turn 1 includes reasoning + tool call; Turn 2 resets context at compaction boundary.
    const turn1 = reconMain.turns[0];
    const turn2 = reconMain.turns[1];
    assert.ok(turn1 && turn2);
    const turn1Msg = turn1.response.messages[0] as Record<string, unknown>;
    assert.equal(turn1Msg.reasoning_content, 'Let me read src/parser.ts first.');
    assert.equal(Array.isArray(turn1Msg.tool_calls), true);
    assert.equal(
      (turn1.response.usage as Record<string, unknown>)?.prompt_tokens,
      500 + 2000 + 100,
    );
    const turn2ReqMsgs = turn2.request.messages as Array<{ role?: string; content?: string }>;
    assert.equal(turn2ReqMsgs.length, 1);
    assert.equal(turn2ReqMsgs[0]?.content, 'Summary: parser.ts returns 42.');

    // Parse & reconstruct V2 child session (subagent lineage).
    const parsedChild = readOpenCodeSqliteSession(childArt.path, childArt.sessionId, 'v2');
    assert.ok(parsedChild);
    const reconChild = reconstructOpenCodeSession(parsedChild, 'opencode_child');
    assert.equal(reconChild.origin, 'subagent');
    assert.equal(reconChild.parentSession, 'ses_v2_main');

    // Parse & reconstruct V1 legacy session.
    const parsedV1 = readOpenCodeSqliteSession(v1Art.path, v1Art.sessionId, 'v1');
    assert.ok(parsedV1);
    const reconV1 = reconstructOpenCodeSession(parsedV1, 'opencode_v1');
    assert.equal(reconV1.sessionName, 'Legacy V1 task');
    assert.equal(reconV1.firstUser, 'Check legacy build');
    assert.equal(reconV1.replies, 1);
    assert.equal(reconV1.lastModel, 'gpt-4o');
    assert.equal(reconV1.lastProvider, 'openai');
    assert.equal(reconV1.totalTokens, 310);

    // Mutate only ses_v2_child in opencode.db and verify ses_v2_main's identity/mtime/size stay identical!
    const db2 = new DatabaseSync(dbPath);
    db2
      .prepare('UPDATE session_v2 SET title = ?, time_updated = ? WHERE id = ?')
      .run('Updated child title', t0 + 9_999, 'ses_v2_child');
    db2.close();

    const secondDiscover = await discoverOpenCodeSessionArtifacts([dir]);
    const mainArtAfter = secondDiscover.artifacts.find((a) => a.sessionId === 'ses_v2_main');
    const childArtAfter = secondDiscover.artifacts.find((a) => a.sessionId === 'ses_v2_child');
    assert.equal(mainArtAfter?.identity, mainArt.identity);
    assert.equal(mainArtAfter?.mtimeMs, mainArt.mtimeMs);
    assert.equal(mainArtAfter?.size, mainArt.size);
    assert.notEqual(childArtAfter?.identity, childArt.identity);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('OpenCode sync, Trash restore, and deferred CLI purge enforce unified delete semantics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-opencode-trash-'));
  const dataDir = join(dir, 'loom-data');
  const opencodeRoot = join(dir, 'opencode-data');
  await mkdir(opencodeRoot, { recursive: true });
  const dbPath = join(opencodeRoot, OPENCODE_DB_FILENAME);
  const canonicalDbPath = await realpath(opencodeRoot).then((p) => join(p, OPENCODE_DB_FILENAME));

  const db = createV2OpenCodeDb(dbPath);
  const t0 = 1_760_100_000_000;
  for (const id of ['ses_oc_1', 'ses_oc_2']) {
    db.prepare(
      `INSERT INTO session_v2 (
        id, project_id, slug, directory, title, version,
        tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
        time_created, time_updated
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      'proj_1',
      id,
      '/workspace/app',
      `Title ${id}`,
      '2.6.7',
      100,
      40,
      0,
      0,
      0,
      t0,
      t0 + 1000,
    );
    db.prepare(
      `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(`${id}_u1`, id, 'user', 1, t0 + 100, t0 + 100, JSON.stringify({ text: `Prompt ${id}` }));
    db.prepare(
      `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `${id}_a1`,
      id,
      'assistant',
      2,
      t0 + 200,
      t0 + 300,
      JSON.stringify({
        agent: 'build',
        model: { id: 'gpt-4o', providerID: 'openai' },
        content: [{ type: 'text', text: `Reply ${id}` }],
        finish: 'stop',
        tokens: { input: 100, output: 40, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: t0 + 200, completed: t0 + 300 },
      }),
    );
  }
  db.close();

  const cliCalls: Array<{ args: readonly string[]; dbPath: string }> = [];
  let failNextCli = false;
  let reportNotFound = false;

  const mockCliRunner: OpenCodeCliRunner = async (args, options) => {
    cliCalls.push({ args, dbPath: options.dbPath });
    if (failNextCli) {
      failNextCli = false;
      return { exitCode: 1, stdout: '', stderr: 'Session is currently busy' };
    }
    if (reportNotFound) {
      reportNotFound = false;
      return { exitCode: 1, stdout: '', stderr: 'Session not found: ses_oc_2' };
    }
    const targetId = args[2];
    const wdb = new DatabaseSync(options.dbPath);
    try {
      wdb.prepare('DELETE FROM session_message WHERE session_id = ?').run(targetId ?? '');
      wdb.prepare('DELETE FROM session_v2 WHERE id = ?').run(targetId ?? '');
    } finally {
      wdb.close();
    }
    return { exitCode: 0, stdout: `Session ${targetId} deleted\n`, stderr: '' };
  };

  const storage = new AsyncStorage(join(dataDir, 'loom.sqlite'));
  const loom = createLoomServer({
    storage,
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [opencodeRoot],
    opencodeCliRunner: mockCliRunner,
  });

  try {
    await storage.waitUntilReady();
    const base = await listen(loom);

    // 1. Trigger OpenCode sync & verify Settings exposes agentRoots.opencode.
    const syncRes = await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'opencode' }),
    });
    assert.equal(syncRes.status, 200);

    const settingsRes = await fetch(`${base}/api/settings`);
    assert.equal(settingsRes.status, 200);
    const settingsBody = (await settingsRes.json()) as {
      info?: { agentRoots?: Record<string, string[]> };
    };
    assert.deepEqual(settingsBody.info?.agentRoots?.opencode, [opencodeRoot]);

    const homeRows = await waitFor(async () => {
      const homeRes = await fetch(`${base}/api/home/sessions?format=summary&agent=opencode`);
      assert.equal(homeRes.status, 200);
      const homeBody = (await homeRes.json()) as {
        rows: Array<{ sessionId: string; client?: string }>;
      };
      return homeBody.rows.length === 2 ? homeBody.rows : undefined;
    }, 'both OpenCode sessions on Home');
    assert.ok(homeRows.every((item) => item.client === 'opencode'));

    // 2. Soft-delete ses_oc_1 WITH local cleanup checked -> moves to Trash deferred, does NOT touch opencode.db!
    const delRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ sessionId: 'ses_oc_1' }],
        archiveLocalFiles: true,
      }),
    });
    assert.equal(delRes.status, 200);
    assert.equal(cliCalls.length, 0);

    // Verify ses_oc_1 still exists in opencode.db and Trash entry is deferred.
    const trashRes = await fetch(
      `${base}/api/home/sessions?format=summary&view=trash&agent=opencode`,
    );
    assert.equal(trashRes.status, 200);
    const trashBody = (await trashRes.json()) as {
      rows: Array<{
        sessionId: string;
        localFileArchived?: { kind?: string };
      }>;
    };
    const item1 = trashBody.rows.find((i) => i.sessionId === 'ses_oc_1');
    assert.ok(item1);
    assert.equal(item1.localFileArchived?.kind, 'deferred');

    // 3. Rescanning OpenCode while ses_oc_1 is in Trash must NOT resurrect it.
    await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'opencode' }),
    });
    const activeWhileTrashed = (await (
      await fetch(`${base}/api/home/sessions?format=summary&agent=opencode`)
    ).json()) as { rows: Array<{ sessionId: string }> };
    assert.deepEqual(
      activeWhileTrashed.rows.map((r) => r.sessionId),
      ['ses_oc_2'],
    );

    // 4. Restore from Trash -> instant, lossless, CLI still not called.
    const restoreRes = await fetch(`${base}/api/home/sessions/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'ses_oc_1' }),
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(cliCalls.length, 0);

    // 5. Soft-delete again, test purge failure retains Trash item (409), then purge succeeds via CLI!
    await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: 'ses_oc_1' }], archiveLocalFiles: true }),
    });

    failNextCli = true;
    const failedPurgeRes = await fetch(`${base}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: 'ses_oc_1' }] }),
    });
    assert.equal(failedPurgeRes.status, 409);
    const failedPurge = (await failedPurgeRes.json()) as {
      error?: string;
      blocked?: string[];
    };
    assert.match(failedPurge.error ?? '', /currently busy/);
    assert.deepEqual(failedPurge.blocked, ['ses_oc_1']);

    const okPurgeRes = await fetch(`${base}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: 'ses_oc_1' }] }),
    });
    assert.equal(okPurgeRes.status, 200);
    const lastCall = cliCalls.at(-1);
    assert.deepEqual(lastCall?.args, ['session', 'delete', 'ses_oc_1', '--standalone']);
    assert.equal(lastCall?.dbPath, canonicalDbPath);

    // 6. Idempotent purge when OpenCode already deleted ses_oc_2 ("Session not found").
    await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: 'ses_oc_2' }], archiveLocalFiles: true }),
    });
    reportNotFound = true;
    const idempotentPurgeRes = await fetch(`${base}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: 'ses_oc_2' }] }),
    });
    assert.equal(idempotentPurgeRes.status, 200);
    const trashEnd = (await (
      await fetch(`${base}/api/home/sessions?format=summary&view=trash&agent=opencode`)
    ).json()) as { rows: unknown[] };
    assert.equal(trashEnd.rows.length, 0);
  } finally {
    await close(loom);
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('OpenCode live proxy capture deduplicates cleanly against SQLite history sync', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-opencode-dedup-'));
  const dataDir = join(dir, 'loom-data');
  const opencodeRoot = join(dir, 'opencode-data');
  await mkdir(opencodeRoot, { recursive: true });
  const dbPath = join(opencodeRoot, OPENCODE_DB_FILENAME);

  const upstream = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-oc-live',
          object: 'chat.completion',
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Live reply' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 60, completion_tokens: 20, total_tokens: 80 },
        }),
      );
    });
  });

  const db = createV2OpenCodeDb(dbPath);
  const now = Date.now();
  db.prepare(
    `INSERT INTO session_v2 (
      id, project_id, slug, directory, title, version,
      tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
      time_created, time_updated
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'ses_oc_live',
    'proj_1',
    'live',
    '/workspace/live',
    'Live session',
    '2.6.7',
    60,
    20,
    0,
    0,
    0,
    now,
    now + 500,
  );
  db.prepare(
    `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run('m1', 'ses_oc_live', 'user', 1, now + 10, now + 10, JSON.stringify({ text: 'Hello live' }));
  db.prepare(
    `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'm2',
    'ses_oc_live',
    'assistant',
    2,
    now + 100,
    now + 200,
    JSON.stringify({
      agent: 'build',
      model: { id: 'gpt-4o', providerID: 'openai' },
      content: [{ type: 'text', text: 'Live reply' }],
      finish: 'stop',
      tokens: { input: 60, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: now + 100, completed: now + 200 },
    }),
  );
  db.close();

  const storage = new AsyncStorage(join(dataDir, 'loom.sqlite'));
  const loom = createLoomServer({
    storage,
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [opencodeRoot],
  });

  try {
    await storage.waitUntilReady();
    const upstreamBase = await listen(upstream);
    const base = await listen(loom);

    // 1. Live proxy request arrives for ses_oc_live.
    const proxyRes = await fetch(
      `${base}/proxy/@opencode/${encodeURIComponent(`${upstreamBase}/v1`)}/chat/completions`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-loom-client': 'opencode',
          'x-loom-session': 'ses_oc_live',
        },
        body: JSON.stringify({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'Hello live' }],
        }),
      },
    );
    assert.equal(proxyRes.status, 200);
    await proxyRes.text();

    // Wait for live capture to finish writing.
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const list = (await (
        await fetch(`${base}/api/requests?session=ses_oc_live`)
      ).json()) as Array<{
        state?: string;
      }>;
      if (list.length === 1 && list[0]?.state === 'complete') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    // 2. Run OpenCode SQLite history sync -> live session must keep only 1 live record (no duplicate).
    await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'opencode' }),
    });

    const reqs = (await (await fetch(`${base}/api/requests?session=ses_oc_live`)).json()) as Array<{
      id: string;
      client?: string;
    }>;
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0]?.client, 'opencode');
  } finally {
    await close(loom);
    await close(upstream);
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
