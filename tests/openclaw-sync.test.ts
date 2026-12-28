import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, test } from 'node:test';
import { createOpenClawHistoryAdapter } from '../src/adapters/openclaw-adapter.ts';
import {
  configuredOpenClawRoots,
  discoverOpenClawSessionArtifacts,
  OPENCLAW_AGENT_DB_FILENAME,
  OPENCLAW_INCOGNITO_DB_FILENAME,
} from '../src/openclaw-history.ts';
import { createLoomServer } from '../src/server.ts';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeOpenClawJsonlFixture(stateDir: string) {
  const sessionsDir = join(stateDir, 'agents', 'main', 'sessions');
  mkdirSync(sessionsDir, { recursive: true });

  writeFileSync(
    join(sessionsDir, 'sessions.json'),
    JSON.stringify(
      {
        'agent:main:project-1': {
          sessionId: 'oc-jsonl-1',
          updatedAt: 1766800000000,
          label: 'OpenClaw Refactor Session',
          modelProvider: 'openai',
          model: 'gpt-5.4',
          execCwd: '/workspace/openclaw-demo',
        },
        'agent:main:subagent:child-1': {
          sessionId: 'oc-sub-1',
          updatedAt: 1766800100000,
          parentSessionId: 'oc-jsonl-1',
          spawnDepth: 1,
          modelProvider: 'anthropic',
          model: 'claude-sonnet',
        },
        'agent:main:incognito:secret': {
          sessionId: 'oc-secret-1',
          updatedAt: 1766800200000,
          incognito: true,
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  const lines = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: 'oc-jsonl-1',
      timestamp: '2026-12-27T10:00:00.000Z',
      cwd: '/workspace/openclaw-demo',
    }),
    JSON.stringify({
      type: 'message',
      id: 'm1',
      timestamp: '2026-12-27T10:00:01.000Z',
      message: { role: 'user', content: 'Inspect README.md and summarize' },
    }),
    JSON.stringify({
      type: 'message',
      id: 'm2',
      parentId: 'm1',
      timestamp: '2026-12-27T10:00:03.000Z',
      message: {
        role: 'assistant',
        provider: 'openai',
        model: 'gpt-5.4',
        content: [
          { type: 'thinking', thinking: 'I should read README.md first.' },
          { type: 'toolCall', id: 'tc-1', name: 'read_file', arguments: { path: 'README.md' } },
        ],
        usage: { input: 200, output: 40, cacheRead: 100, cacheWrite: 20, total: 360 },
      },
    }),
    JSON.stringify({
      type: 'message',
      id: 'm3',
      parentId: 'm2',
      timestamp: '2026-12-27T10:00:04.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'tc-1',
        toolName: 'read_file',
        content: '# Context Loom\nREADME body',
      },
    }),
    JSON.stringify({
      type: 'message',
      id: 'm4',
      parentId: 'm3',
      timestamp: '2026-12-27T10:00:06.000Z',
      message: {
        role: 'assistant',
        provider: 'openai',
        model: 'gpt-5.4',
        content: [{ type: 'text', text: 'Context Loom is a local context inspector.' }],
        usage: { input: 300, output: 60, cacheRead: 250, total: 610 },
      },
    }),
  ];
  writeFileSync(join(sessionsDir, 'oc-jsonl-1.jsonl'), `${lines.join('\n')}\n`, 'utf8');

  writeFileSync(
    join(sessionsDir, 'oc-sub-1.jsonl'),
    `${[
      JSON.stringify({ type: 'session', id: 'oc-sub-1', timestamp: '2026-12-27T10:01:00.000Z' }),
      JSON.stringify({
        type: 'message',
        id: 'sm1',
        timestamp: '2026-12-27T10:01:01.000Z',
        message: { role: 'user', content: 'Subagent task' },
      }),
      JSON.stringify({
        type: 'message',
        id: 'sm2',
        timestamp: '2026-12-27T10:01:02.000Z',
        message: {
          role: 'assistant',
          content: 'Subagent result',
          usage: { input: 50, output: 10, total: 60 },
        },
      }),
    ].join('\n')}\n`,
    'utf8',
  );

  writeFileSync(
    join(sessionsDir, 'oc-secret-1.jsonl'),
    `${JSON.stringify({
      type: 'message',
      id: 'sec1',
      message: { role: 'user', content: 'Do not sync incognito' },
    })}\n`,
    'utf8',
  );
}

function writeOpenClawSqliteFixture(stateDir: string) {
  const agentDir = join(stateDir, 'agents', 'sqlite-agent', 'agent');
  const sessionsDir = join(stateDir, 'agents', 'sqlite-agent', 'sessions');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });

  writeFileSync(
    join(sessionsDir, 'sessions.json'),
    JSON.stringify({
      'agent:sqlite-agent:main': {
        sessionId: 'oc-sqlite-1',
        updatedAt: 1766800500000,
        displayName: 'SQLite OpenClaw Session',
        modelProvider: 'deepseek',
        model: 'deepseek-chat',
      },
    }),
    'utf8',
  );

  const db = new DatabaseSync(join(agentDir, OPENCLAW_AGENT_DB_FILENAME));
  db.exec(`
    CREATE TABLE transcript_events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, seq)
    ) STRICT;
  `);
  const insert = db.prepare(
    'INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)',
  );
  insert.run(
    'oc-sqlite-1',
    1,
    JSON.stringify({ type: 'session', id: 'oc-sqlite-1', cwd: '/workspace/sqlite-proj' }),
    1766800490000,
  );
  insert.run(
    'oc-sqlite-1',
    2,
    JSON.stringify({
      type: 'message',
      id: 'q1',
      message: { role: 'user', content: 'Hello SQLite' },
    }),
    1766800495000,
  );
  insert.run(
    'oc-sqlite-1',
    3,
    JSON.stringify({
      type: 'message',
      id: 'a1',
      message: {
        role: 'assistant',
        provider: 'deepseek',
        model: 'deepseek-chat',
        content: [{ type: 'text', text: 'SQLite transcript reply!' }],
        usage: { input: 80, output: 20, cacheRead: 40, total: 140 },
      },
    }),
    1766800500000,
  );
  db.close();

  // Also create an incognito sqlite DB to verify it is never read.
  const incogDb = new DatabaseSync(join(agentDir, OPENCLAW_INCOGNITO_DB_FILENAME));
  incogDb.exec(`
    CREATE TABLE transcript_events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, seq)
    ) STRICT;
  `);
  incogDb
    .prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?)')
    .run('oc-incog-db', 1, JSON.stringify({ role: 'user', content: 'hidden' }), 1766800600000);
  incogDb.close();
}

function writeOpenClawSharedSqliteFixture(stateDir: string): string {
  const agentDir = join(stateDir, 'agents', 'sqlite-agent', 'agent');
  const sessionsDir = join(stateDir, 'agents', 'sqlite-agent', 'sessions');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(
    join(sessionsDir, 'sessions.json'),
    JSON.stringify({
      'agent:sqlite-agent:a': {
        sessionId: 'oc-a',
        updatedAt: 1766800500000,
        displayName: 'OpenClaw Shared A',
      },
      'agent:sqlite-agent:b': {
        sessionId: 'oc-b',
        updatedAt: 1766800610000,
        displayName: 'OpenClaw Shared B',
      },
    }),
    'utf8',
  );
  const dbPath = join(agentDir, OPENCLAW_AGENT_DB_FILENAME);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE transcript_events (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        event_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, seq)
      ) STRICT;
    `);
    const insert = db.prepare(
      'INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)',
    );
    insert.run(
      'oc-a',
      1,
      JSON.stringify({ type: 'session', id: 'oc-a', cwd: '/workspace/a' }),
      1766800490000,
    );
    insert.run(
      'oc-a',
      2,
      JSON.stringify({ type: 'message', id: 'a-u1', message: { role: 'user', content: 'A' } }),
      1766800495000,
    );
    insert.run(
      'oc-a',
      3,
      JSON.stringify({
        type: 'message',
        id: 'a-r1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'A reply' }] },
      }),
      1766800500000,
    );
    insert.run(
      'oc-b',
      1,
      JSON.stringify({ type: 'session', id: 'oc-b', cwd: '/workspace/b' }),
      1766800600000,
    );
    insert.run(
      'oc-b',
      2,
      JSON.stringify({ type: 'message', id: 'b-u1', message: { role: 'user', content: 'B' } }),
      1766800610000,
    );
  } finally {
    db.close();
  }
  return dbPath;
}

test('configuredOpenClawRoots respects OPENCLAW_STATE_DIR and LOOM_OPENCLAW_SESSION_DIRS', () => {
  const sep = process.platform === 'win32' ? ';' : ':';
  const roots = configuredOpenClawRoots({
    OPENCLAW_STATE_DIR: '/tmp/oc-state',
    LOOM_OPENCLAW_SESSION_DIRS: `/tmp/oc-extra-1${sep}/tmp/oc-extra-2`,
  });
  assert.equal(roots.length, 3);
  assert.ok(roots.some((r) => r.endsWith('oc-state')));
  assert.ok(roots.some((r) => r.endsWith('oc-extra-1')));
  assert.ok(roots.some((r) => r.endsWith('oc-extra-2')));
});

test('OpenClaw adapter discovers and parses both JSONL and SQLite transcripts while skipping incognito', async () => {
  const stateDir = makeTempDir('loom-openclaw-state-');
  writeOpenClawJsonlFixture(stateDir);
  writeOpenClawSqliteFixture(stateDir);

  const discovered = await discoverOpenClawSessionArtifacts([stateDir]);
  const ids = discovered.artifacts.map((a) => a.sessionId).sort();
  assert.deepEqual(ids, ['oc-jsonl-1', 'oc-sqlite-1', 'oc-sub-1']);

  const adapter = createOpenClawHistoryAdapter({ roots: [stateDir] });
  const { artifacts } = await adapter.discover();
  assert.equal(artifacts.length, 3);

  const jsonlArt = artifacts.find((a) => a.sessionId === 'oc-jsonl-1');
  assert.ok(jsonlArt);
  const jsonlSession = await adapter.parse(jsonlArt);
  assert.ok(jsonlSession);
  assert.equal(jsonlSession.agent, 'openclaw');
  assert.equal(jsonlSession.sessionName, 'OpenClaw Refactor Session');
  assert.equal(jsonlSession.cwd, '/workspace/openclaw-demo');
  assert.equal(jsonlSession.replies, 2);
  assert.equal(jsonlSession.lastModel, 'gpt-5.4');
  assert.equal(jsonlSession.lastProvider, 'openai');
  // Turn 1: prompt=200+100+20=320, output=40; Turn 2: prompt=300+250=550, output=60
  assert.equal(jsonlSession.inputTokens, 870);
  assert.equal(jsonlSession.outputTokens, 100);
  assert.equal(jsonlSession.cacheReadTokens, 350);
  assert.equal(jsonlSession.cacheWriteTokens, 20);
  assert.equal(
    jsonlSession.turns[0]?.response.messages[0]?.reasoning_content,
    'I should read README.md first.',
  );
  assert.equal((jsonlSession.turns[1]?.request.messages as unknown[] | undefined)?.length, 3);

  const subArt = artifacts.find((a) => a.sessionId === 'oc-sub-1');
  assert.ok(subArt);
  const subSession = await adapter.parse(subArt);
  assert.equal(subSession?.parentSession, 'oc-jsonl-1');
  assert.equal(subSession?.origin, 'subagent');

  const sqliteArt = artifacts.find((a) => a.sessionId === 'oc-sqlite-1');
  assert.ok(sqliteArt);
  const sqliteSession = await adapter.parse(sqliteArt);
  assert.ok(sqliteSession);
  assert.equal(sqliteSession.sessionName, 'SQLite OpenClaw Session');
  assert.equal(sqliteSession.cwd, '/workspace/sqlite-proj');
  assert.equal(sqliteSession.replies, 1);
  assert.equal(sqliteSession.lastModel, 'deepseek-chat');
  assert.equal(sqliteSession.inputTokens, 120);
  assert.equal(sqliteSession.outputTokens, 20);
});

test('OpenClaw sync integrates with Loom server and defers native CLI deletion until Trash purge', async () => {
  const stateDir = makeTempDir('loom-openclaw-srv-state-');
  const dataDir = makeTempDir('loom-openclaw-srv-data-');
  writeOpenClawJsonlFixture(stateDir);

  let cliMode: 'ok' | 'error' = 'ok';
  const cliCalls: Array<{ args: readonly string[]; stateDir: string }> = [];
  const loom = createLoomServer({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    codexRoots: [],
    openclawRoots: [stateDir],
    openclawCliRunner: async (args, opts) => {
      cliCalls.push({ args, stateDir: opts.stateDir });
      if (cliMode === 'error') {
        return { exitCode: 1, stdout: '', stderr: 'Cannot delete the main session' };
      }
      return { exitCode: 0, stdout: '{"ok":true}', stderr: '' };
    },
  });
  await new Promise<void>((resolve) => loom.listen(0, '127.0.0.1', resolve));
  const addr = loom.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  cleanup.push(async () => {
    loom.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      loom.close((error) => (error ? reject(error) : resolve())),
    );
    await loom.shutdown();
  });

  // Trigger OpenClaw history sync via /api/sync
  const syncRes = await fetch(`${baseUrl}/api/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'openclaw', force: true }),
  });
  assert.equal(syncRes.status, 200);

  // Verify synced sessions appear in home list under agent === 'openclaw'
  const deadline = Date.now() + 3_000;
  let home: {
    rows: Array<{ sessionId: string; client: string }>;
    availableAgents?: string[];
  } = { rows: [] };
  while (Date.now() < deadline) {
    const homeRes = await fetch(`${baseUrl}/api/home/sessions?format=summary&agent=openclaw`);
    home = (await homeRes.json()) as {
      rows: Array<{ sessionId: string; client: string }>;
      availableAgents?: string[];
    };
    if (home.rows.length >= 2) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(home.rows.length, 2, `Unexpected home response: ${JSON.stringify(home)}`);
  assert.ok(home.rows.every((r) => r.client === 'openclaw'));
  assert.ok(home.availableAgents?.includes('openclaw'));

  // Soft-delete (move to Trash): must NOT call `openclaw sessions delete` yet!
  const sessionId = 'oc-jsonl-1';
  const softDeleteRes = await fetch(`${baseUrl}/api/home/sessions/delete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessions: [{ sessionId }], archiveLocalFiles: true }),
  });
  assert.equal(softDeleteRes.status, 200);
  assert.equal(cliCalls.length, 0);

  const trashRes = await fetch(
    `${baseUrl}/api/home/sessions?format=summary&view=trash&agent=openclaw`,
  );
  const trashBody = (await trashRes.json()) as {
    rows?: Array<{ sessionId: string; localFileArchived?: { kind?: string } }>;
  };
  const trashItem = trashBody.rows?.find((item) => item.sessionId === sessionId);
  assert.ok(trashItem);
  assert.equal(trashItem.localFileArchived?.kind, 'deferred');

  // Restore from Trash brings session back cleanly without invoking CLI
  const restoreRes = await fetch(`${baseUrl}/api/home/sessions/restore`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  });
  assert.equal(restoreRes.status, 200);
  assert.equal(cliCalls.length, 0);

  // Soft-delete again, test purge failure keeps item in Trash (409), then succeed on purge.
  const delAgainRes = await fetch(`${baseUrl}/api/home/sessions/delete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessions: [{ sessionId }], archiveLocalFiles: true }),
  });
  assert.equal(delAgainRes.status, 200);

  cliMode = 'error';
  const purgeFailRes = await fetch(`${baseUrl}/api/home/sessions/purge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessions: [{ sessionId }] }),
  });
  assert.equal(purgeFailRes.status, 409);
  assert.equal(cliCalls.length, 1);

  cliMode = 'ok';
  const purgeRes = await fetch(`${baseUrl}/api/home/sessions/purge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessions: [{ sessionId }] }),
  });
  assert.equal(purgeRes.status, 200);
  assert.equal(cliCalls.length, 2);
  assert.deepEqual(cliCalls[1]?.args, [
    'sessions',
    'delete',
    'agent:main:project-1',
    '--agent',
    'main',
    '--yes',
    '--json',
  ]);
});

test('OpenClaw SQLite artifact identity ignores unrelated session writes', async () => {
  const stateDir = makeTempDir('loom-openclaw-shared-identity-');
  const dbPath = writeOpenClawSharedSqliteFixture(stateDir);
  const before = (await discoverOpenClawSessionArtifacts([stateDir])).artifacts.find(
    (artifact) => artifact.sessionId === 'oc-a',
  );
  assert.ok(before);

  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      'INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)',
    ).run(
      'oc-b',
      3,
      JSON.stringify({ type: 'message', id: 'b-u2', message: { role: 'user', content: 'B2' } }),
      1766800800000,
    );
  } finally {
    db.close();
  }
  utimesSync(dbPath, new Date(1766800800000), new Date(1766800800000));
  const afterUnrelated = (await discoverOpenClawSessionArtifacts([stateDir])).artifacts.find(
    (artifact) => artifact.sessionId === 'oc-a',
  );
  assert.ok(afterUnrelated);
  assert.equal(afterUnrelated.identity, before.identity);
  assert.equal(afterUnrelated.size, before.size);
  assert.equal(afterUnrelated.mtimeMs, before.mtimeMs);

  const db2 = new DatabaseSync(dbPath);
  try {
    db2
      .prepare(
        'INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(
        'oc-a',
        4,
        JSON.stringify({ type: 'message', id: 'a-u2', message: { role: 'user', content: 'A2' } }),
        1766800900000,
      );
  } finally {
    db2.close();
  }
  const afterTarget = (await discoverOpenClawSessionArtifacts([stateDir])).artifacts.find(
    (artifact) => artifact.sessionId === 'oc-a',
  );
  assert.ok(afterTarget);
  assert.notEqual(afterTarget.identity, before.identity);
  assert.notEqual(afterTarget.size, before.size);
  assert.notEqual(afterTarget.mtimeMs, before.mtimeMs);
});

test('OpenClaw deferred delete survives unrelated shared SQLite writes and purges via CLI', async () => {
  const stateDir = makeTempDir('loom-openclaw-shared-srv-state-');
  const dataDir = makeTempDir('loom-openclaw-shared-srv-data-');
  const dbPath = writeOpenClawSharedSqliteFixture(stateDir);
  const cliCalls: Array<{ args: readonly string[]; stateDir: string }> = [];
  const loom = createLoomServer({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    codexRoots: [],
    openclawRoots: [stateDir],
    openclawCliRunner: async (args, opts) => {
      cliCalls.push({ args, stateDir: opts.stateDir });
      return { exitCode: 0, stdout: '{"ok":true}', stderr: '' };
    },
  });
  await new Promise<void>((resolve) => loom.listen(0, '127.0.0.1', resolve));
  const addr = loom.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  cleanup.push(async () => {
    loom.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      loom.close((error) => (error ? reject(error) : resolve())),
    );
    await loom.shutdown();
  });

  const homeRows = async (view: 'active' | 'trash') => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const res = await fetch(
        `${baseUrl}/api/home/sessions?format=summary&agent=openclaw&view=${view}`,
      );
      const body = (await res.json()) as {
        rows?: Array<{ sessionId: string; localFileArchived?: { kind?: string } }>;
        pending?: number;
        stale?: boolean;
      };
      if ((body.pending ?? 0) === 0 && !body.stale) return body.rows ?? [];
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for ${view} home rows`);
  };

  let res = await fetch(`${baseUrl}/api/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'openclaw', force: true }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual((await homeRows('active')).map((row) => row.sessionId).sort(), ['oc-a', 'oc-b']);

  res = await fetch(`${baseUrl}/api/home/sessions/delete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessions: [{ sessionId: 'oc-a' }], archiveLocalFiles: true }),
  });
  assert.equal(res.status, 200);
  assert.equal(cliCalls.length, 0);
  assert.equal(
    (await homeRows('trash')).find((row) => row.sessionId === 'oc-a')?.localFileArchived?.kind,
    'deferred',
  );

  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      'INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)',
    ).run(
      'oc-b',
      3,
      JSON.stringify({ type: 'message', id: 'b-u2', message: { role: 'user', content: 'B2' } }),
      1766800800000,
    );
  } finally {
    db.close();
  }
  utimesSync(dbPath, new Date(1766800800000), new Date(1766800800000));

  res = await fetch(`${baseUrl}/api/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'openclaw', force: true }),
  });
  assert.equal(res.status, 200);
  assert.equal(
    (await homeRows('active')).some((row) => row.sessionId === 'oc-a'),
    false,
  );
  const trashed = (await homeRows('trash')).find((row) => row.sessionId === 'oc-a');
  assert.ok(trashed);
  assert.equal(trashed.localFileArchived?.kind, 'deferred');
  const loomDb = new DatabaseSync(join(dataDir, 'loom.sqlite'), { readOnly: true });
  try {
    const cleaned = loomDb
      .prepare(
        "SELECT COUNT(*) AS n FROM agent_cleaned_sessions WHERE agent = 'openclaw' AND session_id = 'oc-a'",
      )
      .get() as { n?: number };
    assert.equal(Number(cleaned.n), 1);
    const source = loomDb
      .prepare(
        "SELECT COUNT(*) AS n FROM agent_sources WHERE agent = 'openclaw' AND session_id = 'oc-a' AND status = 'cleaned'",
      )
      .get() as { n?: number };
    assert.equal(Number(source.n), 1);
  } finally {
    loomDb.close();
  }
  assert.equal(cliCalls.length, 0);

  res = await fetch(`${baseUrl}/api/home/sessions/purge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessions: [{ sessionId: 'oc-a' }] }),
  });
  assert.equal(res.status, 200);
  assert.equal(cliCalls.length, 1);
  assert.deepEqual(cliCalls[0]?.args, [
    'sessions',
    'delete',
    'agent:sqlite-agent:a',
    '--agent',
    'sqlite-agent',
    '--yes',
    '--json',
  ]);
  assert.equal(
    (await homeRows('trash')).some((row) => row.sessionId === 'oc-a'),
    false,
  );
});
