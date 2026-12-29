import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { HermesCliRunner } from '../src/adapters/hermes-adapter.ts';
import { AsyncStorage } from '../src/async-storage.ts';
import {
  HERMES_AUTH_NONCE_HEADER,
  HERMES_AUTH_SIGNATURE_HEADER,
  signHermesRequest,
} from '../src/hermes-auth.ts';
import {
  configuredHermesRoots,
  discoverHermesSessionArtifacts,
  getHermesHomeDir,
  HERMES_STATE_DB_FILENAME,
  readHermesSqliteSession,
  reconstructHermesSession,
} from '../src/hermes-history.ts';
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

async function waitFor<T>(
  fn: () => Promise<T | undefined>,
  description: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result !== undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function createHermesStateDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS system_prompts (
      hash TEXT PRIMARY KEY,
      prompt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      model TEXT,
      model_config TEXT,
      system_prompt TEXT,
      system_prompt_hash TEXT,
      parent_session_id TEXT,
      started_at REAL NOT NULL,
      ended_at REAL,
      end_reason TEXT,
      message_count INTEGER DEFAULT 0,
      api_call_count INTEGER DEFAULT 0,
      input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0,
      cache_read_tokens INTEGER DEFAULT 0,
      cache_write_tokens INTEGER DEFAULT 0,
      reasoning_tokens INTEGER DEFAULT 0,
      cwd TEXT,
      billing_provider TEXT,
      title TEXT,
      last_activity_at REAL,
      archived INTEGER NOT NULL DEFAULT 0,
      hidden INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT,
      tool_call_id TEXT,
      tool_calls TEXT,
      tool_name TEXT,
      timestamp REAL NOT NULL,
      token_count INTEGER,
      finish_reason TEXT,
      reasoning TEXT,
      reasoning_content TEXT,
      reasoning_details TEXT,
      _compressed_summary INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      compacted INTEGER NOT NULL DEFAULT 0,
      display_order INTEGER
    );
    CREATE TABLE IF NOT EXISTS session_model_usage (
      session_id TEXT NOT NULL,
      model TEXT NOT NULL,
      billing_provider TEXT NOT NULL DEFAULT '',
      task TEXT NOT NULL DEFAULT '',
      api_call_count INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      last_seen REAL
    );
  `);
  return db;
}

test('getHermesHomeDir and configuredHermesRoots discover primary, profile, and extra roots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loom-hermes-roots-'));
  try {
    const primary = join(root, 'hermes-home');
    const profileA = join(primary, 'profiles', 'work');
    const profileEmpty = join(primary, 'profiles', 'empty');
    const extra = join(root, 'extra-hermes');
    await mkdir(profileA, { recursive: true });
    await mkdir(profileEmpty, { recursive: true });
    await mkdir(extra, { recursive: true });
    createHermesStateDb(join(profileA, HERMES_STATE_DB_FILENAME)).close();

    assert.equal(getHermesHomeDir({ HERMES_HOME: primary }, 'linux'), primary);
    assert.equal(
      getHermesHomeDir({ LOCALAPPDATA: join(root, 'LocalAppData') }, 'win32'),
      join(root, 'LocalAppData', 'hermes'),
    );

    const roots = configuredHermesRoots({
      HERMES_HOME: primary,
      LOOM_HERMES_SESSION_DIRS: `${extra}${delimiter}${primary}`,
    });
    assert.deepEqual(roots, [primary, profileA, extra]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Hermes SQLite discovery and reconstruction handle compaction, tools, reasoning, subagents, and per-session identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loom-hermes-parse-'));
  try {
    const dbPath = join(root, HERMES_STATE_DB_FILENAME);
    const db = createHermesStateDb(dbPath);
    try {
      db.prepare('INSERT INTO system_prompts(hash, prompt) VALUES (?, ?)').run(
        'hash-sys-1',
        'You are Hermes Agent.',
      );
      db.prepare(
        `INSERT INTO sessions(
          id, source, model, model_config, system_prompt_hash, started_at, last_activity_at,
          message_count, api_call_count, input_tokens, output_tokens, cache_read_tokens,
          cache_write_tokens, reasoning_tokens, cwd, billing_provider, title, hidden
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'hermes-main-1',
        'cli',
        'deepseek/deepseek-chat',
        JSON.stringify({}),
        'hash-sys-1',
        1770000000,
        1770000060,
        6,
        3,
        1000,
        250,
        4000,
        500,
        80,
        '/workspace/demo',
        'openrouter',
        'Refactor storage layer',
        0,
      );
      // Hidden session must be excluded from discovery.
      db.prepare(
        `INSERT INTO sessions(id, source, started_at, hidden) VALUES (?, 'cli', ?, 1)`,
      ).run('hermes-hidden-1', 1770000010);
      // Subagent session with _delegate_from + session_model_usage fallback.
      db.prepare(
        `INSERT INTO sessions(
          id, source, model, model_config, parent_session_id, started_at, last_activity_at,
          message_count, api_call_count, cwd, title, hidden
        ) VALUES (?, 'subagent', NULL, ?, ?, ?, ?, 2, 1, '/workspace/demo', 'Audit tests', 0)`,
      ).run(
        'hermes-sub-1',
        JSON.stringify({ _delegate_from: 'hermes-main-1' }),
        'hermes-main-1',
        1770000020,
        1770000030,
      );
      db.prepare(
        `INSERT INTO session_model_usage(
          session_id, model, billing_provider, task, api_call_count,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, last_seen
        ) VALUES (?, 'claude-sonnet-4-5', 'anthropic', '', 1, 300, 100, 200, 0, 0, ?)`,
      ).run('hermes-sub-1', 1770000030);

      const insertMsg = db.prepare(
        `INSERT INTO messages(
          session_id, role, content, tool_call_id, tool_calls, tool_name, timestamp,
          finish_reason, reasoning, reasoning_content, _compressed_summary, active, compacted
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      // Pre-compaction turn (compacted=1, active=0)
      insertMsg.run(
        'hermes-main-1',
        'user',
        'Inspect package.json',
        null,
        null,
        null,
        1770000001,
        null,
        null,
        null,
        0,
        0,
        1,
      );
      insertMsg.run(
        'hermes-main-1',
        'assistant',
        '',
        null,
        JSON.stringify([
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"package.json"}' },
          },
        ]),
        null,
        1770000005,
        'tool_calls',
        'Let me inspect package.json',
        'Let me inspect package.json',
        0,
        0,
        1,
      );
      insertMsg.run(
        'hermes-main-1',
        'tool',
        '{"name":"demo"}',
        'call_1',
        null,
        'read_file',
        1770000006,
        null,
        null,
        null,
        0,
        0,
        1,
      );
      // Rewound/discarded message (active=0, compacted=0) must be omitted.
      insertMsg.run(
        'hermes-main-1',
        'assistant',
        'Rewound draft reply',
        null,
        null,
        null,
        1770000008,
        'stop',
        null,
        null,
        0,
        0,
        0,
      );
      // Compaction summary resets active context window for subsequent turns.
      insertMsg.run(
        'hermes-main-1',
        'user',
        '[Compacted summary: inspected package.json]',
        null,
        null,
        null,
        1770000020,
        null,
        null,
        null,
        1,
        1,
        0,
      );
      insertMsg.run(
        'hermes-main-1',
        'user',
        'Summarize findings',
        null,
        null,
        null,
        1770000050,
        null,
        null,
        null,
        0,
        1,
        0,
      );
      insertMsg.run(
        'hermes-main-1',
        'assistant',
        'Package name is demo.',
        null,
        null,
        null,
        1770000060,
        'stop',
        null,
        'Formulating summary',
        0,
        1,
        0,
      );

      // Subagent messages
      insertMsg.run(
        'hermes-sub-1',
        'user',
        'Audit test coverage',
        null,
        null,
        null,
        1770000021,
        null,
        null,
        null,
        0,
        1,
        0,
      );
      insertMsg.run(
        'hermes-sub-1',
        'assistant',
        'All tests covered.',
        null,
        null,
        null,
        1770000030,
        'stop',
        null,
        null,
        0,
        1,
        0,
      );
    } finally {
      db.close();
    }

    const discovered = await discoverHermesSessionArtifacts([root]);
    assert.deepEqual(discovered.missingRoots, []);
    assert.deepEqual(
      discovered.artifacts.map((a) => a.sessionId),
      ['hermes-main-1', 'hermes-sub-1'],
    );
    const mainArtifactBefore = discovered.artifacts[0];
    assert(mainArtifactBefore);

    // Mutating a different session in the same state.db must NOT change hermes-main-1's identity/size/mtimeMs.
    const db2 = new DatabaseSync(dbPath);
    try {
      db2
        .prepare(
          'UPDATE sessions SET message_count = 9, last_activity_at = 1770000999 WHERE id = ?',
        )
        .run('hermes-sub-1');
    } finally {
      db2.close();
    }
    const rediscovered = await discoverHermesSessionArtifacts([root]);
    const mainArtifactAfter = rediscovered.artifacts.find((a) => a.sessionId === 'hermes-main-1');
    assert(mainArtifactAfter);
    assert.equal(mainArtifactAfter.identity, mainArtifactBefore.identity);
    assert.equal(mainArtifactAfter.size, mainArtifactBefore.size);
    assert.equal(mainArtifactAfter.mtimeMs, mainArtifactBefore.mtimeMs);

    const parsedMain = readHermesSqliteSession(dbPath, 'hermes-main-1');
    assert(parsedMain);
    const mainSession = reconstructHermesSession(parsedMain, 'hermes_test_main');
    assert.equal(mainSession.sessionName, 'Refactor storage layer');
    assert.equal(mainSession.firstUser, 'Inspect package.json');
    assert.equal(mainSession.cwd, '/workspace/demo');
    assert.equal(mainSession.lastModel, 'deepseek/deepseek-chat');
    assert.equal(mainSession.lastProvider, 'openrouter');
    // 1000 uncached + 4000 cache_read + 500 cache_write + 250 output = 5750 total tokens.
    assert.equal(mainSession.totalTokens, 5750);
    assert.equal(mainSession.replies, 2);
    // Turn 1 had system + first user message, assistant replied with tool_calls + reasoning_content.
    const turn1 = mainSession.turns[0];
    const turn2 = mainSession.turns[1];
    assert(turn1 && turn2);
    assert.equal((turn1.request.messages as Array<{ role: string }>).length, 2);
    assert.equal(turn1.response.messages[0]?.reasoning_content, 'Let me inspect package.json');
    assert.equal(Array.isArray(turn1.response.messages[0]?.tool_calls), true);
    // Turn 2 saw the post-compaction window: system + compacted summary + new user message.
    const turn2Msgs = turn2.request.messages as Array<{ role: string; content: string }>;
    assert.equal(turn2Msgs.length, 3);
    assert.equal(turn2Msgs[0]?.role, 'system');
    assert.match(turn2Msgs[1]?.content ?? '', /Compacted summary/);
    assert.equal(turn2Msgs[2]?.content, 'Summarize findings');

    const parsedSub = readHermesSqliteSession(dbPath, 'hermes-sub-1');
    assert(parsedSub);
    const subSession = reconstructHermesSession(parsedSub, 'hermes_test_sub');
    assert.equal(subSession.origin, 'subagent');
    assert.equal(subSession.parentSession, 'hermes-main-1');
    assert.equal(subSession.lastModel, 'claude-sonnet-4-5');
    assert.equal(subSession.lastProvider, 'anthropic');
    assert.equal(subSession.totalTokens, 600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Hermes sync, Trash restore, and deferred CLI purge enforce unified delete semantics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-hermes-e2e-'));
  const hermesHome = join(dir, 'hermes-home');
  const hermesProfile = join(hermesHome, 'profiles', 'work');
  await mkdir(hermesProfile, { recursive: true });

  const primaryDbPath = join(hermesHome, HERMES_STATE_DB_FILENAME);
  const profileDbPath = join(hermesProfile, HERMES_STATE_DB_FILENAME);

  const seedSession = (dbPath: string, id: string, prompt: string, ts: number) => {
    const db = createHermesStateDb(dbPath);
    try {
      db.prepare(
        `INSERT INTO sessions(
          id, source, model, started_at, last_activity_at, message_count, api_call_count,
          input_tokens, output_tokens, cache_read_tokens, cwd, billing_provider, title
        ) VALUES (?, 'cli', 'gpt-5.4', ?, ?, 2, 1, 200, 50, 100, '/repo', 'openai', ?)`,
      ).run(id, ts, ts + 5, `Title for ${id}`);
      db.prepare(
        `INSERT INTO messages(session_id, role, content, timestamp, active, compacted) VALUES (?, 'user', ?, ?, 1, 0)`,
      ).run(id, prompt, ts + 1);
      db.prepare(
        `INSERT INTO messages(session_id, role, content, timestamp, finish_reason, active, compacted) VALUES (?, 'assistant', ?, ?, 'stop', 1, 0)`,
      ).run(id, `Reply for ${id}`, ts + 5);
    } finally {
      db.close();
    }
  };

  seedSession(primaryDbPath, 'hermes-primary-1', 'Primary prompt', 1770001000);
  seedSession(profileDbPath, 'hermes-work-1', 'Work profile prompt', 1770002000);

  const cliCalls: Array<{ args: string[]; hermesHome: string }> = [];
  let cliMode: 'ok' | 'busy' | 'not-found' = 'ok';
  const mockCliRunner: HermesCliRunner = async (args, opts) => {
    cliCalls.push({ args: [...args], hermesHome: opts.hermesHome });
    if (cliMode === 'busy') {
      return {
        exitCode: 1,
        stdout: `Cannot delete session '${args[2]}': it has a queued or running turn.`,
        stderr: '',
      };
    }
    if (cliMode === 'not-found') {
      return {
        exitCode: 1,
        stdout: `No session '${args[2]}'. Run: hermes sessions list to find the id.`,
        stderr: '',
      };
    }
    // Simulate real `hermes sessions delete` removing rows from that profile's state.db.
    const targetDb = new DatabaseSync(join(opts.hermesHome, HERMES_STATE_DB_FILENAME));
    try {
      targetDb.prepare('DELETE FROM messages WHERE session_id = ?').run(String(args[2]));
      targetDb
        .prepare('DELETE FROM sessions WHERE session_id = ?'.replace('session_id', 'id'))
        .run(String(args[2]));
    } finally {
      targetDb.close();
    }
    return { exitCode: 0, stdout: `Deleted session '${args[2]}'.\n`, stderr: '' };
  };

  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const loom = createLoomServer({
    storage,
    dataDir: dir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [hermesHome, hermesProfile],
    hermesCliRunner: mockCliRunner,
  });

  try {
    await storage.waitUntilReady();
    const loomBase = await listen(loom);

    // 1. Trigger Hermes sync and verify both primary + profile sessions appear on Home under agent=hermes.
    const syncRes = await fetch(`${loomBase}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'hermes' }),
    });
    assert.equal(syncRes.status, 200);

    const activeRows = await waitFor(async () => {
      const res = await fetch(`${loomBase}/api/home/sessions?format=summary&agent=hermes`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        rows: Array<{ sessionId: string; client?: string; tokens?: number | null }>;
      };
      return body.rows.length === 2 ? body.rows : undefined;
    }, 'both Hermes sessions on Home');
    assert.deepEqual(activeRows.map((r) => r.sessionId).sort(), [
      'hermes-primary-1',
      'hermes-work-1',
    ]);
    assert.ok(activeRows.every((r) => r.client === 'hermes' && r.tokens === 350));

    // 2. Soft-delete hermes-primary-1 WITHOUT archiveLocalFiles -> Trash only; purge does NOT call CLI.
    const softDelRes = await fetch(`${loomBase}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: 'hermes-primary-1' }] }),
    });
    assert.equal(softDelRes.status, 200);
    assert.equal(cliCalls.length, 0);

    const softPurgeRes = await fetch(`${loomBase}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: 'hermes-primary-1' }] }),
    });
    assert.equal(softPurgeRes.status, 200);
    assert.equal(cliCalls.length, 0, 'Loom-only purge must never delete Hermes state.db session');

    // 3. Delete hermes-work-1 WITH archiveLocalFiles: true -> deferred marker in Trash, CLI NOT called yet.
    const deferredDelRes = await fetch(`${loomBase}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ sessionId: 'hermes-work-1' }],
        archiveLocalFiles: true,
      }),
    });
    assert.equal(deferredDelRes.status, 200);
    assert.equal(cliCalls.length, 0, 'Moving to Trash must defer Hermes CLI deletion until purge');

    const trashRes = await fetch(
      `${loomBase}/api/home/sessions?format=summary&view=trash&agent=hermes`,
    );
    assert.equal(trashRes.status, 200);
    const trashBody = (await trashRes.json()) as {
      rows: Array<{ sessionId: string; localFileArchived?: { kind?: string } }>;
    };
    assert.equal(trashBody.rows.length, 1);
    assert.equal(trashBody.rows[0]?.sessionId, 'hermes-work-1');
    assert.equal(trashBody.rows[0]?.localFileArchived?.kind, 'deferred');

    // 4. Rescanning Hermes while hermes-work-1 is in Trash must NOT resurrect it.
    await fetch(`${loomBase}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'hermes' }),
    });
    const activeAfterTrashRes = await fetch(
      `${loomBase}/api/home/sessions?format=summary&agent=hermes`,
    );
    const activeAfterTrash = (await activeAfterTrashRes.json()) as { rows: unknown[] };
    assert.equal(activeAfterTrash.rows.length, 0);

    // 5. Restore hermes-work-1 from Trash -> instant restore, CLI never called.
    const restoreRes = await fetch(`${loomBase}/api/home/sessions/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'hermes-work-1' }),
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(cliCalls.length, 0);
    const activeAfterRestore = await waitFor(async () => {
      const res = await fetch(`${loomBase}/api/home/sessions?format=summary&agent=hermes`);
      const body = (await res.json()) as { rows: Array<{ sessionId: string }> };
      return body.rows.length === 1 ? body.rows : undefined;
    }, 'restored Hermes session on Home');
    assert.equal(activeAfterRestore[0]?.sessionId, 'hermes-work-1');

    // 6. Delete hermes-work-1 WITH archiveLocalFiles: true again, then attempt purge while busy -> 409 + stays in Trash!
    const delAgainRes = await fetch(`${loomBase}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ sessionId: 'hermes-work-1' }],
        archiveLocalFiles: true,
      }),
    });
    assert.equal(delAgainRes.status, 200);

    cliMode = 'busy';
    const busyPurgeRes = await fetch(`${loomBase}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: 'hermes-work-1' }] }),
    });
    assert.equal(busyPurgeRes.status, 409);
    const busyBody = (await busyPurgeRes.json()) as { error?: string; blocked?: string[] };
    assert.match(busyBody.error ?? '', /queued or running turn/i);
    assert.deepEqual(busyBody.blocked, ['hermes-work-1']);
    assert.equal(cliCalls.length, 1);
    assert.deepEqual(cliCalls[0]?.args, ['sessions', 'delete', 'hermes-work-1', '--yes']);

    // Trash row must still be intact after busy refusal.
    const trashAfterBusy = (await (
      await fetch(`${loomBase}/api/home/sessions?format=summary&view=trash&agent=hermes`)
    ).json()) as { rows: Array<{ sessionId: string }> };
    assert.equal(trashAfterBusy.rows.length, 1);

    // 7. Retry purge when Hermes is idle -> invokes `hermes sessions delete hermes-work-1 --yes`
    //    with HERMES_HOME=<work profile dir> and clears Trash!
    cliMode = 'ok';
    const okPurgeRes = await fetch(`${loomBase}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: 'hermes-work-1' }] }),
    });
    assert.equal(okPurgeRes.status, 200);
    assert.equal(cliCalls.length, 2);
    assert.equal(cliCalls[1]?.hermesHome, await realpath(hermesProfile));

    const trashAfterPurge = (await (
      await fetch(`${loomBase}/api/home/sessions?format=summary&view=trash&agent=hermes`)
    ).json()) as { rows: unknown[] };
    assert.equal(trashAfterPurge.rows.length, 0);

    // Verify Hermes profile state.db actually had the session removed by the CLI.
    const checkDb = new DatabaseSync(profileDbPath, { readOnly: true });
    try {
      const remaining = checkDb
        .prepare('SELECT COUNT(*) AS n FROM sessions WHERE id = ?')
        .get('hermes-work-1') as { n: number };
      assert.equal(remaining.n, 0);
    } finally {
      checkDb.close();
    }

    // 8. Idempotent purge when Hermes session was already deleted outside Loom ("No session '...'").
    seedSession(profileDbPath, 'hermes-gone-1', 'Already gone', 1770003000);
    await fetch(`${loomBase}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'hermes' }),
    });
    await waitFor(async () => {
      const res = await fetch(`${loomBase}/api/home/sessions?format=summary&agent=hermes`);
      const body = (await res.json()) as { rows: Array<{ sessionId: string }> };
      return body.rows.some((r) => r.sessionId === 'hermes-gone-1') ? true : undefined;
    }, 'hermes-gone-1 synced');
    await fetch(`${loomBase}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ sessionId: 'hermes-gone-1' }],
        archiveLocalFiles: true,
      }),
    });
    cliMode = 'not-found';
    const idempotentPurge = await fetch(`${loomBase}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: 'hermes-gone-1' }] }),
    });
    assert.equal(idempotentPurge.status, 200);
  } finally {
    await close(loom);
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Hermes live SDK capture deduplicates against slow SQLite history turns and pure history populates selectable totals & overview', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-hermes-dedupe-'));
  const hermesHome = join(dir, 'hermes-home');
  await mkdir(hermesHome, { recursive: true });
  const dbPath = join(hermesHome, HERMES_STATE_DB_FILENAME);

  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const loom = createLoomServer({
    storage,
    dataDir: dir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [hermesHome],
  });

  try {
    await storage.waitUntilReady();
    const loomBase = await listen(loom);

    // 1. Live SDK capture arrives at t=1770010000 with dated responseModel + spaced JSON tool args.
    const startedSec = 1770010000;
    const finishedSec = startedSec + 95; // > 30s reasoning/streaming duration
    const ingestPayload = JSON.stringify({
      sessionId: 'hermes-dedupe-1',
      apiRequestId: 'live-req-1',
      createdAt: new Date(startedSec * 1000).toISOString(),
      provider: 'openai',
      apiMode: 'chat_completions',
      model: 'gpt-4o',
      responseModel: 'gpt-4o-2024-08-06',
      request: {
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Check workspace status' }],
      },
      response: {
        model: 'gpt-4o-2024-08-06',
        messages: [
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'call_status_1',
                type: 'function',
                function: {
                  name: 'terminal',
                  arguments: '{"cmd": "git status", "cwd": "/repo"}',
                },
              },
            ],
          },
        ],
        usage: {
          input_tokens: 1000,
          output_tokens: 150,
          cache_read_tokens: 500,
          cache_write_tokens: 0,
        },
        complete: true,
      },
    });
    const ingestNonce = randomBytes(16).toString('hex');
    const ingestRes = await fetch(`${loomBase}/api/agents/hermes/ingest`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [HERMES_AUTH_NONCE_HEADER]: ingestNonce,
        [HERMES_AUTH_SIGNATURE_HEADER]: signHermesRequest(
          loom.hermesAuthToken,
          'POST',
          '/api/agents/hermes/ingest',
          ingestNonce,
          ingestPayload,
        ),
      },
      body: ingestPayload,
    });
    assert.equal(ingestRes.status, 202);
    const ingestBody = (await ingestRes.json()) as { id: string };
    await waitFor(async () => {
      const res = await fetch(`${loomBase}/api/requests/${ingestBody.id}`);
      if (!res.ok) return undefined;
      const body = (await res.json()) as { state?: string };
      return body.state === 'complete' ? body : undefined;
    }, 'live Hermes capture persisted');

    // 2. Write matching turn into Hermes state.db with session-level model ('gpt-4o'),
    //    completion timestamp (+95s), and compact JSON tool args, plus two pure-history sessions
    //    sharing the same title to test selectableHermesTotal & olderDuplicateHermesTotal & overview.
    const db = createHermesStateDb(dbPath);
    try {
      db.prepare(
        `INSERT INTO sessions(
          id, source, model, started_at, last_activity_at, message_count, api_call_count,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cwd, billing_provider, title
        ) VALUES (?, 'cli', 'gpt-4o', ?, ?, 2, 1, 1000, 150, 500, 0, '/repo', 'openai', 'Live Dedupe Session')`,
      ).run('hermes-dedupe-1', startedSec, finishedSec);
      db.prepare(
        `INSERT INTO messages(session_id, role, content, timestamp, active, compacted)
         VALUES ('hermes-dedupe-1', 'user', 'Check workspace status', ?, 1, 0)`,
      ).run(startedSec);
      db.prepare(
        `INSERT INTO messages(session_id, role, content, tool_calls, timestamp, finish_reason, active, compacted)
         VALUES ('hermes-dedupe-1', 'assistant', '', ?, ?, 'tool_calls', 1, 0)`,
      ).run(
        JSON.stringify([
          {
            id: 'call_status_1',
            type: 'function',
            function: { name: 'terminal', arguments: '{"cwd":"/repo","cmd":"git status"}' },
          },
        ]),
        finishedSec,
      );

      for (const [id, ts] of [
        ['hermes-hist-dup-old', 1770020000],
        ['hermes-hist-dup-new', 1770021000],
      ] as const) {
        db.prepare(
          `INSERT INTO sessions(
            id, source, model, started_at, last_activity_at, message_count, api_call_count,
            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cwd, billing_provider, title
          ) VALUES (?, 'cli', 'gpt-4o', ?, ?, 2, 1, 2000, 400, 1000, 0, '/repo', 'openai', 'Duplicate Hermes Title')`,
        ).run(id, ts, ts + 5);
        db.prepare(
          `INSERT INTO messages(session_id, role, content, timestamp, active, compacted) VALUES (?, 'user', 'Run check', ?, 1, 0)`,
        ).run(id, ts + 1);
        db.prepare(
          `INSERT INTO messages(session_id, role, content, timestamp, finish_reason, active, compacted) VALUES (?, 'assistant', 'Done.', ?, 'stop', 1, 0)`,
        ).run(id, ts + 5);
      }
    } finally {
      db.close();
    }

    const syncRes = await fetch(`${loomBase}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'hermes' }),
    });
    assert.equal(syncRes.status, 200);

    // 3. hermes-dedupe-1 must still have exactly 1 record (no duplicate hermes-history turn).
    const dedupeReqsRes = await fetch(`${loomBase}/api/requests?session=hermes-dedupe-1`);
    assert.equal(dedupeReqsRes.status, 200);
    const dedupeReqs = (await dedupeReqsRes.json()) as Array<{ source?: string }>;
    assert.equal(dedupeReqs.length, 1);
    assert.equal(dedupeReqs[0]?.source, 'hermes-sdk');

    // 4. Home summary reports selectableHermesTotal (unfiltered, filtered, and duplicate mode)
    //    and non-zero estimated cost on pure-history Hermes rows.
    const unfiltered = await waitFor(async () => {
      const res = await fetch(`${loomBase}/api/home/sessions?format=summary`);
      const body = (await res.json()) as {
        selectableHermesTotal?: number;
        selectableDshTotal?: number;
        rows: Array<{
          sessionId: string;
          tokens?: number | null;
          cost?: { amount: number; covered: number };
        }>;
      };
      return body.rows.length === 3 ? body : undefined;
    }, 'all three Hermes sessions in unfiltered Home summary');
    assert.equal(unfiltered.selectableHermesTotal, 3);
    assert.equal(unfiltered.selectableDshTotal, 0);
    const pureHistRow = unfiltered.rows.find((r) => r.sessionId === 'hermes-hist-dup-new');
    assert(pureHistRow);
    assert.equal(pureHistRow.tokens, 3400);
    assert.ok((pureHistRow.cost?.covered ?? 0) > 0);
    assert.ok((pureHistRow.cost?.amount ?? 0) > 0);

    const filteredRes = await fetch(`${loomBase}/api/home/sessions?format=summary&agent=hermes`);
    const filtered = (await filteredRes.json()) as { selectableHermesTotal?: number };
    assert.equal(filtered.selectableHermesTotal, 3);

    const dupRes = await fetch(`${loomBase}/api/home/sessions?format=summary&filter=duplicates`);
    const dup = (await dupRes.json()) as {
      selectableHermesTotal?: number;
      olderDuplicateHermesTotal?: number;
    };
    assert.equal(dup.selectableHermesTotal, 2);
    assert.equal(dup.olderDuplicateHermesTotal, 1);

    // 5. Home overview totals include both live Hermes session (1650 tokens) and the two
    //    pure-history Hermes sessions (3400 * 2 = 6800 tokens) = 8450 total tokens without double counting.
    const totals = await storage.listSessionCostTotals();
    const totalTokens = totals.reduce((sum, item) => sum + item.totalTokens, 0);
    const totalAmount = totals.reduce((sum, item) => sum + item.amount, 0);
    assert.equal(totalTokens, 1650 + 3400 * 2);
    assert.ok(totalAmount > 0);
  } finally {
    await close(loom);
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Hermes history deduplicates message_uid, maps per-window models, and computes multi-model partial costs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-hermes-multimodel-'));
  const hermesHome = join(dir, 'hermes-home');
  await mkdir(hermesHome, { recursive: true });
  const dbPath = join(hermesHome, HERMES_STATE_DB_FILENAME);
  const sid = 'hermes-multi-1';

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        model TEXT,
        model_config TEXT,
        system_prompt TEXT,
        started_at REAL NOT NULL,
        ended_at REAL,
        last_activity_at REAL,
        message_count INTEGER DEFAULT 0,
        api_call_count INTEGER DEFAULT 0,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0,
        cache_write_tokens INTEGER DEFAULT 0,
        reasoning_tokens INTEGER DEFAULT 0,
        cwd TEXT,
        billing_provider TEXT,
        title TEXT,
        hidden INTEGER DEFAULT 0
      );
      CREATE TABLE session_model_usage (
        session_id TEXT NOT NULL,
        model TEXT NOT NULL,
        billing_provider TEXT,
        task TEXT DEFAULT '',
        api_call_count INTEGER DEFAULT 0,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0,
        cache_write_tokens INTEGER DEFAULT 0,
        reasoning_tokens INTEGER DEFAULT 0,
        first_seen REAL,
        last_seen REAL
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        tool_call_id TEXT,
        tool_calls TEXT,
        tool_name TEXT,
        timestamp REAL NOT NULL,
        finish_reason TEXT,
        reasoning TEXT,
        reasoning_content TEXT,
        reasoning_details TEXT,
        _compressed_summary INTEGER DEFAULT 0,
        active INTEGER DEFAULT 1,
        compacted INTEGER DEFAULT 0,
        display_order INTEGER,
        message_uid TEXT,
        display_metadata TEXT
      );
    `);

    const t0 = Date.parse('2026-11-02T01:00:00Z') / 1000;
    db.prepare(
      `INSERT INTO sessions (
        id, source, model, started_at, last_activity_at, message_count, api_call_count,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cwd, billing_provider, title
      ) VALUES (?, 'cli', 'group/sol', ?, ?, 8, 4, 250000, 10000, 1000000, 0, ?, 'custom', 'Multi-model Hermes')`,
    ).run(sid, t0, t0 + 1000, dir);

    const insertUsage = db.prepare(
      `INSERT INTO session_model_usage (
        session_id, model, billing_provider, task, api_call_count,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, first_seen, last_seen
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    );
    // Primary model windows: early deepseek, wide group/sol wrapping a nested gpt-6.1-terra window,
    // plus a side-task approval row that must not steal primary turn attribution.
    insertUsage.run(
      sid,
      'deepseek/deepseek-flash',
      'custom',
      '',
      1,
      100000,
      5000,
      500000,
      t0,
      t0 + 50,
    );
    insertUsage.run(sid, 'group/sol', 'custom', '', 2, 100000, 3000, 400000, t0 + 100, t0 + 1000);
    insertUsage.run(
      sid,
      'codex/gpt-6.1-terra',
      'custom',
      '',
      1,
      50000,
      2000,
      100000,
      t0 + 400,
      t0 + 500,
    );
    insertUsage.run(
      sid,
      'approval-side-model',
      'custom',
      'approval',
      1,
      1000,
      100,
      0,
      t0 + 100,
      t0 + 1000,
    );

    const insertMsg = db.prepare(
      `INSERT INTO messages (
        session_id, role, content, timestamp, finish_reason, active, compacted, display_order, message_uid, display_metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // Turn 1 (early deepseek window) + duplicate compacted row sharing message_uid.
    insertMsg.run(sid, 'user', 'Step 1', t0 + 5, null, 0, 1, 1, 'uid-u1', null);
    insertMsg.run(sid, 'assistant', 'Answer 1', t0 + 10, 'stop', 0, 1, 2, 'uid-a1', null);
    insertMsg.run(sid, 'assistant', 'Answer 1', t0 + 10, 'stop', 0, 1, 2, 'uid-a1', null);
    // Turn 2 (broad group/sol window)
    insertMsg.run(sid, 'user', 'Step 2', t0 + 200, null, 1, 0, 3, 'uid-u2', null);
    insertMsg.run(sid, 'assistant', 'Answer 2', t0 + 210, 'stop', 1, 0, 4, 'uid-a2', null);
    // Turn 3 (nested codex/gpt-6.1-terra window inside group/sol)
    insertMsg.run(sid, 'user', 'Step 3', t0 + 420, null, 1, 0, 5, 'uid-u3', null);
    insertMsg.run(sid, 'assistant', 'Answer 3', t0 + 450, 'stop', 1, 0, 6, 'uid-a3', null);
    // Turn 4 (failed turn carrying explicit display_metadata.error_surface.model)
    insertMsg.run(sid, 'user', 'Step 4', t0 + 800, null, 1, 0, 7, 'uid-u4', null);
    insertMsg.run(
      sid,
      'assistant',
      'Failed turn',
      t0 + 810,
      'interrupted',
      1,
      0,
      8,
      'uid-a4',
      JSON.stringify({ error_surface: { model: 'group/aster' } }),
    );
  } finally {
    db.close();
  }

  const parsed = readHermesSqliteSession(dbPath, sid);
  assert.ok(parsed);
  const reconstructed = reconstructHermesSession(parsed, 'hermes_multi_src');
  // Duplicate uid-a1 collapsed -> 4 turns instead of 5.
  assert.equal(reconstructed.replies, 4);
  assert.deepEqual(
    reconstructed.turns.map((turn) => turn.summary.responseModel),
    ['deepseek/deepseek-flash', 'group/sol', 'codex/gpt-6.1-terra', 'group/aster'],
  );
  assert.equal(reconstructed.modelUsage.length, 3);

  // End-to-end sync verifies Home row multi-model display + partial fallback cost (priced models
  // contribute cost while group/sol remains uncovered) and legacy NULL model_usage auto-upgrade.
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const loom = createLoomServer({
    storage,
    dataDir: dir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [hermesHome],
  });
  try {
    await storage.waitUntilReady();
    const loomBase = await listen(loom);
    const syncRes = await fetch(`${loomBase}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'hermes' }),
    });
    assert.equal(syncRes.status, 200);

    const homeRow = await waitFor(async () => {
      const res = await fetch(`${loomBase}/api/home/sessions?format=summary&agent=hermes`);
      const body = (await res.json()) as {
        rows: Array<{
          sessionId: string;
          usedModels?: Array<{ model: string }>;
          cost?: { amount: number; covered: number; count: number };
        }>;
      };
      return body.rows.find((row) => row.sessionId === sid);
    }, 'multi-model Hermes row on Home');

    const modelNames = (homeRow.usedModels ?? []).map((entry) => entry.model);
    assert.ok(modelNames.includes('deepseek-flash'), JSON.stringify(modelNames));
    assert.ok(modelNames.includes('gpt-6.1-terra'), JSON.stringify(modelNames));
    assert.ok(modelNames.includes('group/sol'), JSON.stringify(modelNames));
    assert.ok(modelNames.includes('group/aster'), JSON.stringify(modelNames));
    assert.equal(homeRow.cost?.count, 3);
    assert.equal(homeRow.cost?.covered, 2);
    assert.ok((homeRow.cost?.amount ?? 0) > 0);

    const overview = await storage.homeOverviewSnapshot(dir);
    assert.ok(overview.totals && overview.totals.length === 1);
    assert.equal(overview.totals[0]?.count, 3);
    assert.equal(overview.totals[0]?.covered, 2);
    assert.ok((overview.totals[0]?.amount ?? 0) > 0);

    // Session Detail page endpoint exposes session-level & per-model fallback usage so the
    // overview cards and model breakdown charts do not show "Unknown" or empty SVG canvases.
    const pageRes = await fetch(
      `${loomBase}/api/requests?session=${encodeURIComponent(sid)}&view=page&limit=100`,
    );
    assert.equal(pageRes.status, 200);
    const pageBody = (await pageRes.json()) as {
      revision: string;
      records: Array<{ usage?: unknown }>;
      agentUsage?: {
        agent: string;
        inputTokens: number | null;
        outputTokens: number | null;
        cachedTokens: number | null;
        totalTokens: number | null;
        cacheHitRate: number | null;
        cost: { amount: number; covered: number; count: number };
        models: Array<{
          model: string;
          inputTokens: number;
          outputTokens: number;
          cachedTokens: number;
          totalTokens: number;
          cacheHitRate: number | null;
          calls: number | null;
          cost: number | null;
        }>;
      } | null;
    };
    assert.equal(pageBody.records.length, 4);
    assert.ok(pageBody.agentUsage);
    assert.equal(pageBody.agentUsage.agent, 'hermes');
    assert.equal(pageBody.agentUsage.inputTokens, 1_250_000);
    assert.equal(pageBody.agentUsage.outputTokens, 10_000);
    assert.equal(pageBody.agentUsage.cachedTokens, 1_000_000);
    assert.equal(pageBody.agentUsage.totalTokens, 1_260_000);
    assert.equal(pageBody.agentUsage.cacheHitRate, 80);
    assert.equal(pageBody.agentUsage.cost.count, 3);
    assert.equal(pageBody.agentUsage.cost.covered, 2);
    assert.ok(pageBody.agentUsage.cost.amount > 0);
    assert.deepEqual(
      pageBody.agentUsage.models.map((m) => m.model),
      ['deepseek/deepseek-flash', 'group/sol', 'codex/gpt-6.1-terra'],
    );
    assert.equal(pageBody.agentUsage.models[0]?.calls, 1);
    assert.equal(pageBody.agentUsage.models[1]?.cost, null);
    assert.ok((pageBody.agentUsage.models[2]?.cost ?? 0) > 0);

    // Unchanged polls omit agentUsage so 2s polling avoids redundant lookups.
    const unchangedRes = await fetch(
      `${loomBase}/api/requests?session=${encodeURIComponent(sid)}&view=page&limit=0&since=${encodeURIComponent(pageBody.revision)}`,
    );
    const unchangedBody = (await unchangedRes.json()) as {
      unchanged: boolean;
      agentUsage?: unknown;
    };
    assert.equal(unchangedBody.unchanged, true);
    assert.equal(unchangedBody.agentUsage, undefined);
  } finally {
    await close(loom);
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
