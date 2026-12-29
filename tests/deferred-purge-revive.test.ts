import './isolate-pi.ts';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createCodexHistoryAdapter } from '../src/adapters/codex-adapter.ts';
import { HERMES_STATE_DB_FILENAME } from '../src/hermes-history.ts';
import { createLoomServer } from '../src/server.ts';
import { Storage } from '../src/storage.ts';

interface HomeRow {
  sessionId: string;
  client?: string;
  requests?: number;
  agentSource?: { agent?: string; status?: string } | null;
}

interface TrashRow {
  sessionId: string;
  localFileArchived?: { kind?: string };
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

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

async function startLoom(options: Parameters<typeof createLoomServer>[0]): Promise<{
  server: ReturnType<typeof createLoomServer>;
  baseUrl: string;
}> {
  const server = createLoomServer(options);
  await server.ready();
  const baseUrl = await listen(server);
  return { server, baseUrl };
}

async function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function activeRows(baseUrl: string, agent: string, limit = 20): Promise<HomeRow[]> {
  const response = await fetch(
    `${baseUrl}/api/home/sessions?format=summary&agent=${agent}&limit=${limit}`,
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { rows?: HomeRow[] };
  return body.rows ?? [];
}

async function trashRows(baseUrl: string, agent: string, limit = 20): Promise<TrashRow[]> {
  const response = await fetch(
    `${baseUrl}/api/home/sessions?format=summary&view=trash&agent=${agent}&limit=${limit}`,
  );
  assert.equal(response.status, 200);
  const body = (await response.json()) as { rows?: TrashRow[] };
  return body.rows ?? [];
}

async function waitForActiveRow(
  baseUrl: string,
  agent: string,
  sessionId: string,
  requests?: number,
): Promise<HomeRow> {
  return waitFor(async () => {
    const row = (await activeRows(baseUrl, agent)).find((item) => item.sessionId === sessionId);
    if (!row) return undefined;
    if (requests !== undefined && row.requests !== requests) return undefined;
    return row;
  }, `active ${agent} row ${sessionId}`);
}

async function waitForTrashRow(
  baseUrl: string,
  agent: string,
  sessionId: string,
): Promise<TrashRow> {
  return waitFor(async () => {
    return (await trashRows(baseUrl, agent)).find((item) => item.sessionId === sessionId);
  }, `trash ${agent} row ${sessionId}`);
}

function codexRolloutPath(codexHome: string, sessionId: string): string {
  return join(
    codexHome,
    'sessions',
    '2026',
    '12',
    '28',
    `rollout-2026-12-28T10-00-00-${sessionId}.jsonl`,
  );
}

function codexTurnLines(
  turns: ReadonlyArray<readonly [string, string]>,
  secondOffset: number,
): string[] {
  const lines: string[] = [];
  for (let index = 0; index < turns.length; index += 1) {
    const [userText, assistantText] = turns[index] ?? ['', ''];
    const base = secondOffset + index * 2;
    const userTs = new Date(Date.UTC(2026, 11, 28, 10, 0, base)).toISOString();
    const assistantTs = new Date(Date.UTC(2026, 11, 28, 10, 0, base + 1)).toISOString();
    lines.push(
      JSON.stringify({
        timestamp: userTs,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: userText }],
        },
      }),
      JSON.stringify({
        timestamp: assistantTs,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: assistantText }],
        },
      }),
    );
  }
  return lines;
}

function writeCodexRollout(
  rolloutPath: string,
  sessionId: string,
  turns: ReadonlyArray<readonly [string, string]>,
): void {
  const header = [
    JSON.stringify({
      timestamp: '2026-12-28T10:00:00.000Z',
      type: 'session_meta',
      payload: { id: sessionId, cwd: '/workspace/deferred-purge', model_provider: 'openai' },
    }),
    JSON.stringify({
      timestamp: '2026-12-28T10:00:00.500Z',
      type: 'turn_context',
      payload: { model: 'gpt-5.3-codex', cwd: '/workspace/deferred-purge' },
    }),
  ];
  mkdirSync(dirname(rolloutPath), { recursive: true });
  writeFileSync(rolloutPath, `${[...header, ...codexTurnLines(turns, 2)].join('\n')}\n`, 'utf8');
}

function appendCodexTurn(
  rolloutPath: string,
  turns: ReadonlyArray<readonly [string, string]>,
): void {
  appendFileSync(rolloutPath, `${codexTurnLines(turns, 20).join('\n')}\n`, 'utf8');
}

function makeCodexCliStub(): {
  calls: Array<{ args: string[]; codexHome: string }>;
  rolloutPaths: Map<string, string>;
  runner: (
    args: readonly string[],
    options: { codexHome: string },
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
} {
  const calls: Array<{ args: string[]; codexHome: string }> = [];
  const rolloutPaths = new Map<string, string>();
  const runner = async (args: readonly string[], options: { codexHome: string }) => {
    calls.push({ args: [...args], codexHome: options.codexHome });
    const sessionId = args[2];
    const rolloutPath = sessionId ? rolloutPaths.get(sessionId) : undefined;
    if (rolloutPath) rmSync(rolloutPath, { force: true });
    return { exitCode: 0, stdout: `Deleted session ${sessionId ?? ''}`, stderr: '' };
  };
  return { calls, rolloutPaths, runner };
}

function openSqlite(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

function setTrashExpiresPast(dataDir: string, sessionId: string): void {
  const db = openSqlite(join(dataDir, 'loom.sqlite'));
  try {
    const result = db
      .prepare('UPDATE session_trash SET expires_at = ? WHERE session_id = ?')
      .run('2020-01-01T00:00:00.000Z', sessionId);
    assert.equal(Number(result.changes), 1);
  } finally {
    db.close();
  }
}

async function waitForExpiredTrashCleanup(
  server: ReturnType<typeof createLoomServer>,
  baseUrl: string,
  agent: string,
  sessionId: string,
): Promise<void> {
  await waitFor(async () => {
    server.startTrashCleanup();
    const rows = await trashRows(baseUrl, agent);
    return rows.some((row) => row.sessionId === sessionId) ? undefined : true;
  }, `expired trash cleanup for ${sessionId}`);
}

function deletedRequestCount(dataDir: string): number {
  const db = openSqlite(join(dataDir, 'loom.sqlite'));
  try {
    const row = db.prepare('SELECT COUNT(*) AS count FROM deleted_requests').get() as
      | { count?: number }
      | undefined;
    return Number(row?.count ?? 0);
  } finally {
    db.close();
  }
}

function createHermesStateDb(dbPath: string): DatabaseSync {
  const db = openSqlite(dbPath);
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

function seedHermesSession(
  dbPath: string,
  sessionId: string,
  prompt: string,
  reply: string,
  ts: number,
): void {
  const db = createHermesStateDb(dbPath);
  try {
    db.prepare(
      `INSERT INTO sessions(
        id, source, model, started_at, last_activity_at, message_count, api_call_count,
        input_tokens, output_tokens, cache_read_tokens, cwd, billing_provider, title
      ) VALUES (?, 'cli', 'gpt-5.4', ?, ?, 2, 1, 200, 50, 100, '/repo', 'openai', ?)`,
    ).run(sessionId, ts, ts + 5, `Title for ${sessionId}`);
    db.prepare(
      `INSERT INTO messages(session_id, role, content, timestamp, active, compacted) VALUES (?, 'user', ?, ?, 1, 0)`,
    ).run(sessionId, prompt, ts + 1);
    db.prepare(
      `INSERT INTO messages(session_id, role, content, timestamp, finish_reason, active, compacted) VALUES (?, 'assistant', ?, ?, 'stop', 1, 0)`,
    ).run(sessionId, reply, ts + 5);
  } finally {
    db.close();
  }
}

function appendHermesTurn(
  dbPath: string,
  sessionId: string,
  prompt: string,
  reply: string,
  ts: number,
): void {
  const db = openSqlite(dbPath);
  try {
    db.prepare(
      `INSERT INTO messages(session_id, role, content, timestamp, active, compacted) VALUES (?, 'user', ?, ?, 1, 0)`,
    ).run(sessionId, prompt, ts + 1);
    db.prepare(
      `INSERT INTO messages(session_id, role, content, timestamp, finish_reason, active, compacted) VALUES (?, 'assistant', ?, ?, 'stop', 1, 0)`,
    ).run(sessionId, reply, ts + 5);
    db.prepare(
      `UPDATE sessions
          SET message_count = message_count + 2,
              api_call_count = api_call_count + 1,
              input_tokens = input_tokens + 100,
              output_tokens = output_tokens + 20,
              last_activity_at = ?
        WHERE id = ?`,
    ).run(ts + 5, sessionId);
  } finally {
    db.close();
  }
}

function hermesMessageCount(dbPath: string, sessionId: string): number {
  const db = openSqlite(dbPath);
  try {
    const row = db
      .prepare('SELECT COUNT(*) AS count FROM messages WHERE session_id = ?')
      .get(sessionId) as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  } finally {
    db.close();
  }
}

test('manual purge skips deferred Codex CLI delete after the session is reopened and synced', async () => {
  const dir = tempDir('loom-deferred-codex-manual-');
  const dataDir = join(dir, 'data');
  const codexHome = join(dir, 'codex');
  const sessionId = '019c2001-1111-7111-8111-111111111111';
  const rolloutPath = codexRolloutPath(codexHome, sessionId);
  const cli = makeCodexCliStub();
  cli.rolloutPaths.set(sessionId, rolloutPath);
  writeCodexRollout(rolloutPath, sessionId, [['First prompt', 'First reply']]);
  const { server, baseUrl } = await startLoom({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    openclawRoots: [],
    antigravityRoots: [],
    codexRoots: [codexHome],
    codexCliRunner: cli.runner,
  });

  try {
    let response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    let row = await waitForActiveRow(baseUrl, 'codex', sessionId, 1);
    assert.equal(row.agentSource?.status, 'available');

    response = await postJson(`${baseUrl}/api/home/sessions/delete`, {
      sessions: [{ sessionId }],
      archiveLocalFiles: true,
    });
    assert.equal(response.status, 200);
    assert.equal(cli.calls.length, 0);
    assert.equal(existsSync(rolloutPath), true);
    const trash = await waitForTrashRow(baseUrl, 'codex', sessionId);
    assert.equal(trash.localFileArchived?.kind, 'deferred');

    appendCodexTurn(rolloutPath, [['Second prompt', 'Second reply']]);
    response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    row = await waitForActiveRow(baseUrl, 'codex', sessionId, 2);
    assert.equal(row.agentSource?.status, 'available');

    response = await postJson(`${baseUrl}/api/home/sessions/purge`, {
      sessions: [{ sessionId }],
    });
    assert.equal(response.status, 200);
    assert.equal(cli.calls.length, 0, 'revived Codex session must not invoke codex delete');
    assert.equal(existsSync(rolloutPath), true);
    assert.match(readFileSync(rolloutPath, 'utf8'), /Second reply/);

    row = await waitForActiveRow(baseUrl, 'codex', sessionId, 2);
    assert.equal(row.agentSource?.status, 'available');
    assert.equal(
      (await trashRows(baseUrl, 'codex')).some((item) => item.sessionId === sessionId),
      false,
    );
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expiry cleanup preserves a reopened Codex session and keeps it available', async () => {
  const dir = tempDir('loom-deferred-codex-expiry-');
  const dataDir = join(dir, 'data');
  const codexHome = join(dir, 'codex');
  const sessionId = '019c2002-2222-7222-8222-222222222222';
  const rolloutPath = codexRolloutPath(codexHome, sessionId);
  const cli = makeCodexCliStub();
  cli.rolloutPaths.set(sessionId, rolloutPath);
  writeCodexRollout(rolloutPath, sessionId, [['First prompt', 'First reply']]);
  const { server, baseUrl } = await startLoom({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    openclawRoots: [],
    antigravityRoots: [],
    codexRoots: [codexHome],
    codexCliRunner: cli.runner,
  });

  try {
    let response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    await waitForActiveRow(baseUrl, 'codex', sessionId, 1);

    response = await postJson(`${baseUrl}/api/home/sessions/delete`, {
      sessions: [{ sessionId }],
      archiveLocalFiles: true,
    });
    assert.equal(response.status, 200);
    const trash = await waitForTrashRow(baseUrl, 'codex', sessionId);
    assert.equal(trash.localFileArchived?.kind, 'deferred');

    appendCodexTurn(rolloutPath, [['Second prompt', 'Second reply']]);
    response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    let row = await waitForActiveRow(baseUrl, 'codex', sessionId, 2);
    assert.equal(row.agentSource?.status, 'available');

    setTrashExpiresPast(dataDir, sessionId);
    await waitForExpiredTrashCleanup(server, baseUrl, 'codex', sessionId);

    assert.equal(cli.calls.length, 0, 'expired revived Codex session must not invoke codex delete');
    assert.equal(existsSync(rolloutPath), true);
    assert.match(readFileSync(rolloutPath, 'utf8'), /Second reply/);

    response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    row = await waitForActiveRow(baseUrl, 'codex', sessionId, 2);
    assert.equal(row.agentSource?.status, 'available');
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual and expiry cleanup preserve unsynced local changes on deferred Codex sessions', async () => {
  const dir = tempDir('loom-deferred-codex-fence-');
  const dataDir = join(dir, 'data');
  const codexHome = join(dir, 'codex');
  const manualId = '019c2003-3333-7333-8333-333333333333';
  const expiryId = '019c2004-4444-7444-8444-444444444444';
  const manualPath = codexRolloutPath(codexHome, manualId);
  const expiryPath = codexRolloutPath(codexHome, expiryId);
  const cli = makeCodexCliStub();
  cli.rolloutPaths.set(manualId, manualPath);
  cli.rolloutPaths.set(expiryId, expiryPath);
  writeCodexRollout(manualPath, manualId, [['Manual first prompt', 'Manual first reply']]);
  writeCodexRollout(expiryPath, expiryId, [['Expiry first prompt', 'Expiry first reply']]);
  const { server, baseUrl } = await startLoom({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    openclawRoots: [],
    antigravityRoots: [],
    codexRoots: [codexHome],
    codexCliRunner: cli.runner,
  });

  try {
    let response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    await waitForActiveRow(baseUrl, 'codex', manualId, 1);
    await waitForActiveRow(baseUrl, 'codex', expiryId, 1);

    response = await postJson(`${baseUrl}/api/home/sessions/delete`, {
      sessions: [{ sessionId: manualId }, { sessionId: expiryId }],
      archiveLocalFiles: true,
    });
    assert.equal(response.status, 200);
    assert.equal(
      (await waitForTrashRow(baseUrl, 'codex', manualId)).localFileArchived?.kind,
      'deferred',
    );
    assert.equal(
      (await waitForTrashRow(baseUrl, 'codex', expiryId)).localFileArchived?.kind,
      'deferred',
    );

    appendCodexTurn(manualPath, [['Manual unsynced prompt', 'Manual unsynced reply']]);
    appendCodexTurn(expiryPath, [['Expiry unsynced prompt', 'Expiry unsynced reply']]);
    const manualContent = readFileSync(manualPath, 'utf8');
    const expiryContent = readFileSync(expiryPath, 'utf8');

    type PurgeBody = {
      error?: string;
      blocked?: string[];
      agentPurgeErrors?: Array<{ sessionId?: string; error?: string }>;
    };
    response = await postJson(`${baseUrl}/api/home/sessions/purge`, {
      sessions: [{ sessionId: manualId }],
    });
    assert.equal(response.status, 409);
    const purgeBody = (await response.json()) as PurgeBody;
    assert.match(purgeBody.error ?? '', /changed without syncing|kept in trash/i);
    assert.ok((purgeBody.blocked ?? []).includes(manualId));
    assert.ok((purgeBody.agentPurgeErrors ?? []).some((item) => item.sessionId === manualId));
    assert.equal(cli.calls.length, 0);
    assert.equal(deletedRequestCount(dataDir), 0);
    assert.equal((await trashRows(baseUrl, 'codex')).length, 2);

    setTrashExpiresPast(dataDir, expiryId);
    server.startTrashCleanup();
    await new Promise((resolve) => setTimeout(resolve, 200));

    assert.equal(
      cli.calls.length,
      0,
      'cleanup must not delete local files that changed beyond the cleaned fence without a sync',
    );
    assert.equal(existsSync(manualPath), true);
    assert.equal(existsSync(expiryPath), true);
    assert.equal(readFileSync(manualPath, 'utf8'), manualContent);
    assert.equal(readFileSync(expiryPath, 'utf8'), expiryContent);
    assert.equal(deletedRequestCount(dataDir), 0);
    assert.equal((await trashRows(baseUrl, 'codex')).length, 2);

    response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    let manualRow = await waitForActiveRow(baseUrl, 'codex', manualId);
    let expiryRow = await waitForActiveRow(baseUrl, 'codex', expiryId);
    assert.equal(manualRow.agentSource?.status, 'available');
    assert.equal(expiryRow.agentSource?.status, 'available');
    assert.ok((manualRow.requests ?? 0) >= 1);
    assert.ok((expiryRow.requests ?? 0) >= 1);

    response = await postJson(`${baseUrl}/api/home/sessions/purge`, {
      sessions: [{ sessionId: manualId }, { sessionId: expiryId }],
    });
    assert.equal(response.status, 200);
    assert.equal(cli.calls.length, 0);
    assert.equal(deletedRequestCount(dataDir), 0);
    assert.equal((await trashRows(baseUrl, 'codex')).length, 0);
    manualRow = await waitForActiveRow(baseUrl, 'codex', manualId);
    expiryRow = await waitForActiveRow(baseUrl, 'codex', expiryId);
    assert.equal(manualRow.agentSource?.status, 'available');
    assert.equal(expiryRow.agentSource?.status, 'available');
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual purge reports fence-mismatch in a partially successful batch', async () => {
  const dir = tempDir('loom-deferred-codex-batch-fence-');
  const dataDir = join(dir, 'data');
  const codexHome = join(dir, 'codex');
  const blockedId = '019c2009-9999-7999-8999-999999999999';
  const normalId = '019c2010-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
  const blockedPath = codexRolloutPath(codexHome, blockedId);
  const normalPath = codexRolloutPath(codexHome, normalId);
  const cli = makeCodexCliStub();
  cli.rolloutPaths.set(blockedId, blockedPath);
  cli.rolloutPaths.set(normalId, normalPath);
  writeCodexRollout(blockedPath, blockedId, [['Blocked prompt', 'Blocked reply']]);
  writeCodexRollout(normalPath, normalId, [['Normal prompt', 'Normal reply']]);
  const { server, baseUrl } = await startLoom({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    openclawRoots: [],
    antigravityRoots: [],
    codexRoots: [codexHome],
    codexCliRunner: cli.runner,
  });

  try {
    let response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    await waitForActiveRow(baseUrl, 'codex', blockedId, 1);
    await waitForActiveRow(baseUrl, 'codex', normalId, 1);

    response = await postJson(`${baseUrl}/api/home/sessions/delete`, {
      sessions: [{ sessionId: blockedId }, { sessionId: normalId }],
      archiveLocalFiles: true,
    });
    assert.equal(response.status, 200);
    await waitForTrashRow(baseUrl, 'codex', blockedId);
    await waitForTrashRow(baseUrl, 'codex', normalId);

    appendCodexTurn(blockedPath, [['Unsynced blocked prompt', 'Unsynced blocked reply']]);
    const blockedContent = readFileSync(blockedPath, 'utf8');

    response = await postJson(`${baseUrl}/api/home/sessions/purge`, {
      sessions: [{ sessionId: blockedId }, { sessionId: normalId }],
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      blocked?: string[];
      agentPurgeErrors?: Array<{ sessionId?: string; error?: string }>;
    };
    assert.ok((body.blocked ?? []).includes(blockedId));
    assert.ok((body.agentPurgeErrors ?? []).some((item) => item.sessionId === blockedId));
    assert.equal(cli.calls.length, 1);
    assert.deepEqual(cli.calls[0]?.args, ['delete', '--force', normalId]);
    assert.equal(existsSync(normalPath), false);
    assert.equal(readFileSync(blockedPath, 'utf8'), blockedContent);
    assert.equal((await trashRows(baseUrl, 'codex')).length, 1);

    response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    const active = await waitForActiveRow(baseUrl, 'codex', blockedId);
    assert.equal(active.agentSource?.status, 'available');
    response = await postJson(`${baseUrl}/api/home/sessions/purge`, {
      sessions: [{ sessionId: blockedId }],
    });
    assert.equal(response.status, 200);
    assert.equal(cli.calls.length, 1);
    assert.equal((await trashRows(baseUrl, 'codex')).length, 0);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unreopened deferred Codex sessions still invoke the CLI on manual purge and expiry', async () => {
  const dir = tempDir('loom-deferred-codex-normal-');
  const dataDir = join(dir, 'data');
  const codexHome = join(dir, 'codex');
  const manualId = '019c2005-5555-7555-8555-555555555555';
  const expiryId = '019c2006-6666-7666-8666-666666666666';
  const manualPath = codexRolloutPath(codexHome, manualId);
  const expiryPath = codexRolloutPath(codexHome, expiryId);
  const cli = makeCodexCliStub();
  cli.rolloutPaths.set(manualId, manualPath);
  cli.rolloutPaths.set(expiryId, expiryPath);
  writeCodexRollout(manualPath, manualId, [['Manual normal prompt', 'Manual normal reply']]);
  writeCodexRollout(expiryPath, expiryId, [['Expiry normal prompt', 'Expiry normal reply']]);
  const { server, baseUrl } = await startLoom({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    openclawRoots: [],
    antigravityRoots: [],
    codexRoots: [codexHome],
    codexCliRunner: cli.runner,
  });

  try {
    let response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    await waitForActiveRow(baseUrl, 'codex', manualId, 1);
    await waitForActiveRow(baseUrl, 'codex', expiryId, 1);

    response = await postJson(`${baseUrl}/api/home/sessions/delete`, {
      sessions: [{ sessionId: manualId }, { sessionId: expiryId }],
      archiveLocalFiles: true,
    });
    assert.equal(response.status, 200);
    await waitForTrashRow(baseUrl, 'codex', manualId);
    await waitForTrashRow(baseUrl, 'codex', expiryId);
    assert.equal(cli.calls.length, 0);

    response = await postJson(`${baseUrl}/api/home/sessions/purge`, {
      sessions: [{ sessionId: manualId }],
    });
    assert.equal(response.status, 200);
    assert.deepEqual(cli.calls[0]?.args, ['delete', '--force', manualId]);
    assert.equal(existsSync(manualPath), false);
    assert.equal(
      (await trashRows(baseUrl, 'codex')).some((item) => item.sessionId === manualId),
      false,
    );

    setTrashExpiresPast(dataDir, expiryId);
    await waitForExpiredTrashCleanup(server, baseUrl, 'codex', expiryId);
    assert.deepEqual(cli.calls[1]?.args, ['delete', '--force', expiryId]);
    assert.equal(cli.calls.length, 2);
    assert.equal(existsSync(expiryPath), false);
    assert.equal((await trashRows(baseUrl, 'codex')).length, 0);
    assert.equal((await activeRows(baseUrl, 'codex')).length, 0);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual purge skips deferred Hermes CLI delete after the session is reopened and synced', async () => {
  const dir = tempDir('loom-deferred-hermes-manual-');
  const dataDir = join(dir, 'data');
  const hermesHome = join(dir, 'hermes');
  const sessionId = 'hermes-revived-1';
  const dbPath = join(hermesHome, HERMES_STATE_DB_FILENAME);
  mkdirSync(hermesHome, { recursive: true });
  seedHermesSession(dbPath, sessionId, 'Hermes first prompt', 'Hermes first reply', 1770001000);
  const hermesCalls: Array<{ args: string[]; hermesHome: string }> = [];
  const hermesCliRunner = async (args: readonly string[], options: { hermesHome: string }) => {
    hermesCalls.push({ args: [...args], hermesHome: options.hermesHome });
    const db = openSqlite(join(options.hermesHome, HERMES_STATE_DB_FILENAME));
    try {
      db.prepare('DELETE FROM messages WHERE session_id = ?').run(String(args[2]));
      db.prepare('DELETE FROM sessions WHERE id = ?').run(String(args[2]));
    } finally {
      db.close();
    }
    return { exitCode: 0, stdout: `Deleted session '${args[2]}'.\n`, stderr: '' };
  };
  const { server, baseUrl } = await startLoom({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [hermesHome],
    opencodeRoots: [],
    codexRoots: [],
    openclawRoots: [],
    antigravityRoots: [],
    hermesCliRunner,
  });

  try {
    let response = await postJson(`${baseUrl}/api/sync`, { agent: 'hermes' });
    assert.equal(response.status, 200);
    let row = await waitForActiveRow(baseUrl, 'hermes', sessionId, 1);
    assert.equal(row.agentSource?.status, 'available');

    response = await postJson(`${baseUrl}/api/home/sessions/delete`, {
      sessions: [{ sessionId }],
      archiveLocalFiles: true,
    });
    assert.equal(response.status, 200);
    assert.equal(hermesCalls.length, 0);
    const trash = await waitForTrashRow(baseUrl, 'hermes', sessionId);
    assert.equal(trash.localFileArchived?.kind, 'deferred');

    appendHermesTurn(dbPath, sessionId, 'Hermes second prompt', 'Hermes second reply', 1770002000);
    response = await postJson(`${baseUrl}/api/sync`, { agent: 'hermes' });
    assert.equal(response.status, 200);
    row = await waitForActiveRow(baseUrl, 'hermes', sessionId, 2);
    assert.equal(row.agentSource?.status, 'available');

    response = await postJson(`${baseUrl}/api/home/sessions/purge`, {
      sessions: [{ sessionId }],
    });
    assert.equal(response.status, 200);
    assert.equal(hermesCalls.length, 0, 'revived Hermes session must not invoke hermes CLI');
    assert.equal(hermesMessageCount(dbPath, sessionId), 4);
    row = await waitForActiveRow(baseUrl, 'hermes', sessionId, 2);
    assert.equal(row.agentSource?.status, 'available');
    assert.equal(
      (await trashRows(baseUrl, 'hermes')).some((item) => item.sessionId === sessionId),
      false,
    );
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual purge reports a failure and keeps deferred Codex trash when discovery throws', async () => {
  const dir = tempDir('loom-deferred-codex-discover-fail-');
  const dataDir = join(dir, 'data');
  const codexHome = join(dir, 'codex');
  const sessionId = '019c2007-7777-7777-8777-777777777777';
  const rolloutPath = codexRolloutPath(codexHome, sessionId);
  const cli = makeCodexCliStub();
  cli.rolloutPaths.set(sessionId, rolloutPath);
  writeCodexRollout(rolloutPath, sessionId, [['Discover fail prompt', 'Discover fail reply']]);
  let failDiscover = false;
  const baseAdapter = createCodexHistoryAdapter({ roots: [codexHome], cliRunner: cli.runner });
  const flakyAdapter = {
    ...baseAdapter,
    async discover() {
      if (failDiscover) throw new Error('simulated discover failure');
      return baseAdapter.discover();
    },
  };
  const { server, baseUrl } = await startLoom({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    openclawRoots: [],
    antigravityRoots: [],
    codexRoots: [codexHome],
    codexCliRunner: cli.runner,
    agentAdapters: [flakyAdapter],
  });

  try {
    let response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    await waitForActiveRow(baseUrl, 'codex', sessionId, 1);

    response = await postJson(`${baseUrl}/api/home/sessions/delete`, {
      sessions: [{ sessionId }],
      archiveLocalFiles: true,
    });
    assert.equal(response.status, 200);
    assert.equal(
      (await waitForTrashRow(baseUrl, 'codex', sessionId)).localFileArchived?.kind,
      'deferred',
    );
    const originalContent = readFileSync(rolloutPath, 'utf8');

    failDiscover = true;
    response = await postJson(`${baseUrl}/api/home/sessions/purge`, {
      sessions: [{ sessionId }],
    });
    assert.equal(response.status, 409);
    const body = (await response.json()) as {
      error?: string;
      blocked?: string[];
      agentPurgeErrors?: Array<{ sessionId?: string }>;
    };
    assert.match(body.error ?? '', /discover/i);
    assert.ok((body.blocked ?? []).includes(sessionId));
    assert.ok((body.agentPurgeErrors ?? []).some((item) => item.sessionId === sessionId));
    assert.equal(cli.calls.length, 0);
    assert.equal(existsSync(rolloutPath), true);
    assert.equal(readFileSync(rolloutPath, 'utf8'), originalContent);
    assert.ok((await trashRows(baseUrl, 'codex')).some((row) => row.sessionId === sessionId));

    failDiscover = false;
    response = await postJson(`${baseUrl}/api/home/sessions/purge`, {
      sessions: [{ sessionId }],
    });
    assert.equal(response.status, 200);
    assert.equal(cli.calls.length, 1);
    assert.deepEqual(cli.calls[0]?.args, ['delete', '--force', sessionId]);
    assert.equal(existsSync(rolloutPath), false);
    assert.equal(
      (await trashRows(baseUrl, 'codex')).some((row) => row.sessionId === sessionId),
      false,
    );
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual purge treats an unreadable Codex sessions directory as a discovery failure', async (t) => {
  const dir = tempDir('loom-deferred-codex-scan-fail-');
  const dataDir = join(dir, 'data');
  const codexHome = join(dir, 'codex');
  const sessionId = '019c2008-8888-7888-8888-888888888888';
  const rolloutPath = codexRolloutPath(codexHome, sessionId);
  const cli = makeCodexCliStub();
  cli.rolloutPaths.set(sessionId, rolloutPath);
  writeCodexRollout(rolloutPath, sessionId, [['Scan fail prompt', 'Scan fail reply']]);
  const sessionsDir = dirname(rolloutPath);
  const { server, baseUrl } = await startLoom({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    openclawRoots: [],
    antigravityRoots: [],
    codexRoots: [codexHome],
    codexCliRunner: cli.runner,
  });

  try {
    let response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    await waitForActiveRow(baseUrl, 'codex', sessionId, 1);

    response = await postJson(`${baseUrl}/api/home/sessions/delete`, {
      sessions: [{ sessionId }],
      archiveLocalFiles: true,
    });
    assert.equal(response.status, 200);
    assert.equal(
      (await waitForTrashRow(baseUrl, 'codex', sessionId)).localFileArchived?.kind,
      'deferred',
    );
    const originalContent = readFileSync(rolloutPath, 'utf8');

    chmodSync(sessionsDir, 0o000);
    try {
      let stillReadable = false;
      try {
        const { readdirSync } = await import('node:fs');
        readdirSync(sessionsDir);
        stillReadable = true;
      } catch {
        // Expected on POSIX non-root environments.
      }
      if (stillReadable) {
        t.skip('chmod(0o000) does not restrict directory reads on this platform/user');
        return;
      }
      response = await postJson(`${baseUrl}/api/home/sessions/purge`, {
        sessions: [{ sessionId }],
      });
      assert.equal(response.status, 409);
      const body = (await response.json()) as {
        error?: string;
        blocked?: string[];
        agentPurgeErrors?: Array<{ sessionId?: string }>;
      };
      assert.match(body.error ?? '', /EACCES|permission denied|discover/i);
      assert.ok((body.blocked ?? []).includes(sessionId));
      assert.ok((body.agentPurgeErrors ?? []).some((item) => item.sessionId === sessionId));
      assert.equal(cli.calls.length, 0);
      assert.equal(deletedRequestCount(dataDir), 0);
      assert.ok((await trashRows(baseUrl, 'codex')).some((row) => row.sessionId === sessionId));
    } finally {
      chmodSync(sessionsDir, 0o755);
    }
    assert.equal(existsSync(rolloutPath), true);
    assert.equal(readFileSync(rolloutPath, 'utf8'), originalContent);

    response = await postJson(`${baseUrl}/api/home/sessions/purge`, {
      sessions: [{ sessionId }],
    });
    assert.equal(response.status, 200);
    assert.equal(cli.calls.length, 1);
    assert.deepEqual(cli.calls[0]?.args, ['delete', '--force', sessionId]);
    assert.equal(deletedRequestCount(dataDir), 1);
    assert.equal(
      (await trashRows(baseUrl, 'codex')).some((row) => row.sessionId === sessionId),
      false,
    );
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expiry cleanup keeps deferred Codex trash when only a sibling root can be scanned', async () => {
  const dir = tempDir('loom-deferred-codex-missing-root-');
  const dataDir = join(dir, 'data');
  const codexHome = join(dir, 'codex');
  const extraRoot = join(dir, 'codex-extra');
  mkdirSync(extraRoot, { recursive: true });
  const sessionId = '019c2008-8888-7888-8888-888888888888';
  const rolloutPath = codexRolloutPath(codexHome, sessionId);
  const cli = makeCodexCliStub();
  cli.rolloutPaths.set(sessionId, rolloutPath);
  writeCodexRollout(rolloutPath, sessionId, [['Root scan prompt', 'Root scan reply']]);
  const baseAdapter = createCodexHistoryAdapter({
    roots: [codexHome, extraRoot],
    cliRunner: cli.runner,
  });
  let discoverCalls = 0;
  const adapter = {
    ...baseAdapter,
    async discover() {
      discoverCalls += 1;
      return baseAdapter.discover();
    },
  };
  const { server, baseUrl } = await startLoom({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    openclawRoots: [],
    antigravityRoots: [],
    codexRoots: [codexHome, extraRoot],
    codexCliRunner: cli.runner,
    agentAdapters: [adapter],
  });

  try {
    let response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    await waitForActiveRow(baseUrl, 'codex', sessionId, 1);

    response = await postJson(`${baseUrl}/api/home/sessions/delete`, {
      sessions: [{ sessionId }],
      archiveLocalFiles: true,
    });
    assert.equal(response.status, 200);
    assert.equal(
      (await waitForTrashRow(baseUrl, 'codex', sessionId)).localFileArchived?.kind,
      'deferred',
    );
    assert.equal(cli.calls.length, 0);

    const movedHome = `${codexHome}-moved`;
    renameSync(codexHome, movedHome);
    const movedPath = codexRolloutPath(movedHome, sessionId);
    const movedContent = readFileSync(movedPath, 'utf8');
    setTrashExpiresPast(dataDir, sessionId);
    const discoverBefore = discoverCalls;
    server.startTrashCleanup();
    await waitFor(
      async () => (discoverCalls > discoverBefore ? true : undefined),
      'expired cleanup discovery attempt',
    );
    await new Promise((resolve) => setTimeout(resolve, 200));

    assert.equal(cli.calls.length, 0);
    assert.equal(existsSync(movedPath), true);
    assert.equal(readFileSync(movedPath, 'utf8'), movedContent);
    assert.equal(deletedRequestCount(dataDir), 0);
    assert.ok((await trashRows(baseUrl, 'codex')).some((row) => row.sessionId === sessionId));

    renameSync(movedHome, codexHome);
    response = await postJson(`${baseUrl}/api/home/sessions/purge`, {
      sessions: [{ sessionId }],
    });
    assert.equal(response.status, 200);
    assert.equal(cli.calls.length, 1);
    assert.equal(existsSync(rolloutPath), false);
    assert.equal(
      (await trashRows(baseUrl, 'codex')).some((row) => row.sessionId === sessionId),
      false,
    );
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

function cleanedFenceCount(dataDir: string, sessionId: string): number {
  const db = openSqlite(join(dataDir, 'loom.sqlite'));
  try {
    const row = db
      .prepare('SELECT COUNT(*) AS n FROM agent_cleaned_sessions WHERE session_id IN (?)')
      .get(sessionId) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  } finally {
    db.close();
  }
}

function expireAllTrash(dataDir: string): void {
  const db = openSqlite(join(dataDir, 'loom.sqlite'));
  try {
    db.prepare('UPDATE session_trash SET expires_at = ?').run('2020-01-01T00:00:00.000Z');
  } finally {
    db.close();
  }
}

function clearAgentCleanState(dataDir: string, sessionId: string): void {
  const db = openSqlite(join(dataDir, 'loom.sqlite'));
  try {
    db.prepare('DELETE FROM agent_cleaned_sessions WHERE session_id IN (?)').run(sessionId);
    db.prepare(
      "UPDATE agent_sources SET identity = '' WHERE agent = 'codex' AND session_id IN (?)",
    ).run(sessionId);
  } finally {
    db.close();
  }
}

function clearTrashLocation(dataDir: string, sessionId: string): void {
  const db = openSqlite(join(dataDir, 'loom.sqlite'));
  try {
    db.prepare("UPDATE session_trash SET root = '', path = '' WHERE session_id IN (?)").run(
      sessionId,
    );
  } finally {
    db.close();
  }
}

test('new captured request after deferred delete keeps fence and blocks purge', async () => {
  const dir = tempDir('loom-deferred-codex-captured-');
  const dataDir = join(dir, 'data');
  const codexHome = join(dir, 'codex');
  const sessionId = '019c2100-0000-7000-8000-000000000000';
  const rolloutPath = codexRolloutPath(codexHome, sessionId);
  const cli = makeCodexCliStub();
  cli.rolloutPaths.set(sessionId, rolloutPath);
  writeCodexRollout(rolloutPath, sessionId, [['Captured first prompt', 'Captured first reply']]);
  const { server, baseUrl } = await startLoom({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    openclawRoots: [],
    antigravityRoots: [],
    codexRoots: [codexHome],
    codexCliRunner: cli.runner,
  });

  try {
    let response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    await waitForActiveRow(baseUrl, 'codex', sessionId, 1);
    response = await postJson(`${baseUrl}/api/home/sessions/delete`, {
      sessions: [{ sessionId }],
      archiveLocalFiles: true,
    });
    assert.equal(response.status, 200);
    assert.equal(
      (await waitForTrashRow(baseUrl, 'codex', sessionId)).localFileArchived?.kind,
      'deferred',
    );

    appendCodexTurn(rolloutPath, [['Unsynced captured prompt', 'Unsynced captured reply']]);
    const unsyncedContent = readFileSync(rolloutPath, 'utf8');
    const store = new Storage(join(dataDir, 'loom.sqlite'));
    try {
      store.create({
        id: 'captured-after-deferred-delete',
        sessionId,
        createdAt: new Date().toISOString(),
        request: { messages: [{ role: 'user', content: 'captured after delete' }] },
        summary: { client: 'codex', firstUser: 'captured after delete' },
      });
    } finally {
      store.close();
    }
    assert.equal(cleanedFenceCount(dataDir, sessionId), 1);

    response = await postJson(`${baseUrl}/api/home/sessions/purge`, {
      sessions: [{ sessionId }],
    });
    assert.equal(response.status, 409);
    const body = (await response.json()) as {
      error?: string;
      blocked?: string[];
      agentPurgeErrors?: Array<{ sessionId?: string }>;
    };
    assert.match(body.error ?? '', /changed without syncing|kept in trash/i);
    assert.ok((body.blocked ?? []).includes(sessionId));
    assert.ok((body.agentPurgeErrors ?? []).some((item) => item.sessionId === sessionId));
    assert.equal(cli.calls.length, 0);
    assert.equal(existsSync(rolloutPath), true);
    assert.equal(readFileSync(rolloutPath, 'utf8'), unsyncedContent);
    assert.equal(cleanedFenceCount(dataDir, sessionId), 1);
    assert.ok((await trashRows(baseUrl, 'codex')).some((row) => row.sessionId === sessionId));

    setTrashExpiresPast(dataDir, sessionId);
    server.startTrashCleanup();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(cli.calls.length, 0);
    assert.equal(readFileSync(rolloutPath, 'utf8'), unsyncedContent);
    assert.equal(cleanedFenceCount(dataDir, sessionId), 1);
    assert.equal(deletedRequestCount(dataDir), 0);
    assert.ok((await trashRows(baseUrl, 'codex')).some((row) => row.sessionId === sessionId));
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual and expiry purge skip missing cleaned identity and incomplete metadata', async () => {
  const dir = tempDir('loom-deferred-codex-missing-credentials-');
  const dataDir = join(dir, 'data');
  const codexHome = join(dir, 'codex');
  const noFenceId = '019c2102-2222-7222-8222-222222222222';
  const noMetaId = '019c2103-3333-7333-8333-333333333333';
  const noFencePath = codexRolloutPath(codexHome, noFenceId);
  const noMetaPath = codexRolloutPath(codexHome, noMetaId);
  const cli = makeCodexCliStub();
  cli.rolloutPaths.set(noFenceId, noFencePath);
  cli.rolloutPaths.set(noMetaId, noMetaPath);
  writeCodexRollout(noFencePath, noFenceId, [['No fence prompt', 'No fence reply']]);
  writeCodexRollout(noMetaPath, noMetaId, [['No metadata prompt', 'No metadata reply']]);
  const { server, baseUrl } = await startLoom({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    openclawRoots: [],
    antigravityRoots: [],
    codexRoots: [codexHome],
    codexCliRunner: cli.runner,
  });

  try {
    let response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    await waitForActiveRow(baseUrl, 'codex', noFenceId, 1);
    await waitForActiveRow(baseUrl, 'codex', noMetaId, 1);
    response = await postJson(`${baseUrl}/api/home/sessions/delete`, {
      sessions: [{ sessionId: noFenceId }, { sessionId: noMetaId }],
      archiveLocalFiles: true,
    });
    assert.equal(response.status, 200);
    await waitForTrashRow(baseUrl, 'codex', noFenceId);
    await waitForTrashRow(baseUrl, 'codex', noMetaId);

    const noFenceContent = readFileSync(noFencePath, 'utf8');
    const noMetaContent = readFileSync(noMetaPath, 'utf8');
    clearAgentCleanState(dataDir, noFenceId);
    clearTrashLocation(dataDir, noMetaId);

    response = await postJson(`${baseUrl}/api/home/sessions/purge`, {
      sessions: [{ sessionId: noFenceId }, { sessionId: noMetaId }],
    });
    assert.equal(response.status, 409);
    const body = (await response.json()) as {
      blocked?: string[];
      agentPurgeErrors?: Array<{ sessionId?: string; error?: string }>;
    };
    assert.ok((body.blocked ?? []).includes(noFenceId));
    assert.ok((body.blocked ?? []).includes(noMetaId));
    const errors = body.agentPurgeErrors ?? [];
    assert.ok(
      errors.some((item) => item.sessionId === noFenceId && /identity/i.test(item.error ?? '')),
    );
    assert.ok(
      errors.some((item) => item.sessionId === noMetaId && /metadata/i.test(item.error ?? '')),
    );
    assert.equal(cli.calls.length, 0);
    assert.equal(readFileSync(noFencePath, 'utf8'), noFenceContent);
    assert.equal(readFileSync(noMetaPath, 'utf8'), noMetaContent);
    assert.equal((await trashRows(baseUrl, 'codex')).length, 2);

    expireAllTrash(dataDir);
    server.startTrashCleanup();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(cli.calls.length, 0);
    assert.equal(deletedRequestCount(dataDir), 0);
    assert.equal(readFileSync(noFencePath, 'utf8'), noFenceContent);
    assert.equal(readFileSync(noMetaPath, 'utf8'), noMetaContent);
    assert.equal((await trashRows(baseUrl, 'codex')).length, 2);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual and expiry purge keep trash when a deferred artifact is missing', async () => {
  const dir = tempDir('loom-deferred-codex-missing-artifact-');
  const dataDir = join(dir, 'data');
  const codexHome = join(dir, 'codex');
  const sessionId = '019c2104-4444-7444-8444-444444444444';
  const rolloutPath = codexRolloutPath(codexHome, sessionId);
  const cli = makeCodexCliStub();
  cli.rolloutPaths.set(sessionId, rolloutPath);
  writeCodexRollout(rolloutPath, sessionId, [['Missing prompt', 'Missing reply']]);
  const { server, baseUrl } = await startLoom({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    openclawRoots: [],
    antigravityRoots: [],
    codexRoots: [codexHome],
    codexCliRunner: cli.runner,
  });

  try {
    let response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    await waitForActiveRow(baseUrl, 'codex', sessionId, 1);
    response = await postJson(`${baseUrl}/api/home/sessions/delete`, {
      sessions: [{ sessionId }],
      archiveLocalFiles: true,
    });
    assert.equal(response.status, 200);
    await waitForTrashRow(baseUrl, 'codex', sessionId);
    rmSync(rolloutPath, { force: true });

    response = await postJson(`${baseUrl}/api/home/sessions/purge`, {
      sessions: [{ sessionId }],
    });
    assert.equal(response.status, 409);
    const body = (await response.json()) as {
      error?: string;
      blocked?: string[];
      agentPurgeErrors?: Array<{ sessionId?: string }>;
    };
    assert.match(body.error ?? '', /missing|could not be verified|kept in trash/i);
    assert.ok((body.blocked ?? []).includes(sessionId));
    assert.ok((body.agentPurgeErrors ?? []).some((item) => item.sessionId === sessionId));
    assert.equal(cli.calls.length, 0);
    assert.equal(existsSync(rolloutPath), false);
    assert.ok((await trashRows(baseUrl, 'codex')).some((row) => row.sessionId === sessionId));

    setTrashExpiresPast(dataDir, sessionId);
    server.startTrashCleanup();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(cli.calls.length, 0);
    assert.equal(deletedRequestCount(dataDir), 0);
    assert.ok((await trashRows(baseUrl, 'codex')).some((row) => row.sessionId === sessionId));
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expiry cleanup guards more than 50 deferred entries and advances past skipped rows', async () => {
  const dir = tempDir('loom-deferred-codex-paging-');
  const dataDir = join(dir, 'data');
  const codexHome = join(dir, 'codex');
  const skippedId = '019c0000-0000-7000-8000-000000000000';
  const normalIds = Array.from({ length: 51 }, (_, index) => {
    const part = (index + 1).toString(16).padStart(4, '0');
    return `019c1${part}-0000-7000-8000-000000000000`;
  });
  const ids = [skippedId, ...normalIds];
  const cli = makeCodexCliStub();
  const paths = new Map<string, string>();
  for (const id of ids) {
    const rolloutPath = codexRolloutPath(codexHome, id);
    cli.rolloutPaths.set(id, rolloutPath);
    paths.set(id, rolloutPath);
    writeCodexRollout(rolloutPath, id, [[`Prompt ${id}`, `Reply ${id}`]]);
  }
  const { server, baseUrl } = await startLoom({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    openclawRoots: [],
    antigravityRoots: [],
    codexRoots: [codexHome],
    codexCliRunner: cli.runner,
  });

  try {
    let response = await postJson(`${baseUrl}/api/sync`, { agent: 'codex' });
    assert.equal(response.status, 200);
    await waitFor(
      async () =>
        (await activeRows(baseUrl, 'codex', 100)).length === ids.length ? true : undefined,
      '52 active codex rows',
    );
    response = await postJson(`${baseUrl}/api/home/sessions/delete`, {
      sessions: ids.map((sessionId) => ({ sessionId })),
      archiveLocalFiles: true,
    });
    assert.equal(response.status, 200);
    await waitFor(
      async () =>
        (await trashRows(baseUrl, 'codex', 100)).length === ids.length ? true : undefined,
      '52 deferred trash rows',
    );

    const skippedPath = paths.get(skippedId)!;
    appendCodexTurn(skippedPath, [['Unsynced paging prompt', 'Unsynced paging reply']]);
    const skippedContent = readFileSync(skippedPath, 'utf8');
    expireAllTrash(dataDir);
    server.startTrashCleanup();
    await waitFor(
      async () => {
        const rows = await trashRows(baseUrl, 'codex');
        if (cli.calls.length !== normalIds.length || rows.length !== 1) return undefined;
        return rows[0]?.sessionId === skippedId ? true : undefined;
      },
      'cleanup across multiple expired pages',
      30_000,
    );

    assert.equal(cli.calls.length, normalIds.length);
    const calledIds = new Set(cli.calls.map((call) => call.args[2]));
    assert.equal(calledIds.size, normalIds.length);
    assert.equal(calledIds.has(skippedId), false);
    for (const id of normalIds) {
      assert.equal(calledIds.has(id), true);
      assert.equal(existsSync(paths.get(id)!), false);
    }
    assert.equal(existsSync(skippedPath), true);
    assert.equal(readFileSync(skippedPath, 'utf8'), skippedContent);
    assert.equal((await trashRows(baseUrl, 'codex')).length, 1);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});
