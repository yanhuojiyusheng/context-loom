import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLoomServer } from '../src/server.ts';
import { Storage } from '../src/storage.ts';

function piSessionJsonl(
  sessionId: string,
  cwd: string,
  prompt: string,
  timestamp: string,
  options: { includeReply?: boolean; sessionName?: string } = {},
): string {
  const { includeReply = true, sessionName } = options;
  const lines = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp,
      cwd,
    }),
  ];
  if (sessionName) {
    lines.push(
      JSON.stringify({
        type: 'session_info',
        id: 'info1',
        parentId: null,
        timestamp,
        name: sessionName,
      }),
    );
  }
  lines.push(
    JSON.stringify({
      type: 'message',
      id: 'u1',
      parentId: null,
      timestamp,
      message: {
        role: 'user',
        content: [{ type: 'text', text: prompt }],
      },
    }),
  );
  if (includeReply) {
    lines.push(
      JSON.stringify({
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp,
        message: {
          role: 'assistant',
          model: 'gpt-5',
          provider: 'openai',
          timestamp: Date.parse(timestamp),
          content: [{ type: 'text', text: 'ok' }],
          usage: { input: 100, output: 10, totalTokens: 110 },
        },
      }),
    );
  }
  return `${lines.join('\n')}\n`;
}

async function listen(server: ReturnType<typeof createLoomServer>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

async function syncAndWait(base: string, expectedTotal: number): Promise<void> {
  const syncRes = await fetch(`${base}/api/pi/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'all' }),
  });
  assert.ok(syncRes.status === 200 || syncRes.status === 202);
  for (let i = 0; i < 80; i++) {
    const res = await fetch(`${base}/api/home/sessions?page=0&limit=50&format=summary`);
    const body = (await res.json()) as {
      total: number;
      stale?: boolean;
      rows: Array<{ firstUser?: string | null; sessionName?: string | null }>;
    };
    if (body.total >= expectedTotal && !body.stale) break;
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('GET /api/home/sessions?filter=dead_workspace matches missing and temporary workspaces and supports allMatching delete', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-qf-dead-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  const repoDir = join(root, 'repo');
  const aliveWorkspace = process.cwd();
  const missingWorkspace = join(process.cwd(), '__loom_missing_workspace_test__');
  const tempWorkspace = join(tmpdir(), 'loom-ephemeral-scratch');
  await mkdir(repoDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  await writeFile(
    join(repoDir, 'alive.jsonl'),
    piSessionJsonl('alive-1', aliveWorkspace, 'Alive project work', '2026-04-03T10:00:00.000Z'),
  );
  await writeFile(
    join(repoDir, 'missing.jsonl'),
    piSessionJsonl('missing-1', missingWorkspace, 'Deleted dir work', '2026-04-02T10:00:00.000Z'),
  );
  await writeFile(
    join(repoDir, 'temp.jsonl'),
    piSessionJsonl('temp-1', tempWorkspace, 'Tmp dir work', '2026-04-01T10:00:00.000Z'),
  );

  const server = createLoomServer({ dataDir, piRoots: [root] });
  try {
    await server.ready();
    const base = await listen(server);
    await syncAndWait(base, 3);

    const res = await fetch(
      `${base}/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary&filter=dead_workspace`,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      total: number;
      rows: Array<{ sessionId: string; workspaceStatus?: string }>;
    };
    assert.equal(body.total, 2);
    assert.deepEqual(body.rows.map((r) => r.sessionId).sort(), ['missing-1', 'temp-1']);
    const byId = new Map(body.rows.map((r) => [r.sessionId, r]));
    assert.equal(byId.get('temp-1')?.workspaceStatus, 'temporary');
    assert.equal(byId.get('missing-1')?.workspaceStatus, 'missing');

    // Cross-page allMatching delete scoped to dead_workspace removes only dead/temp sessions
    const delRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allMatching: true, filter: 'dead_workspace' }),
    });
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as { purged: Array<{ sessionId: string }> };
    assert.deepEqual(delBody.purged.map((p) => p.sessionId).sort(), ['missing-1', 'temp-1']);

    const afterRes = await fetch(`${base}/api/home/sessions?page=0&limit=20&format=summary`);
    const afterBody = (await afterRes.json()) as {
      total: number;
      rows: Array<{ sessionId: string }>;
    };
    assert.equal(afterBody.total, 1);
    assert.equal(afterBody.rows[0]?.sessionId, 'alive-1');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('GET /api/home/sessions?filter=empty_failed matches zero-reply and interrupted sessions and supports allMatching delete', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-qf-empty-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  const repoDir = join(root, 'repo');
  await mkdir(repoDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  await writeFile(
    join(repoDir, 'normal.jsonl'),
    piSessionJsonl('normal-1', process.cwd(), 'Normal answered chat', '2026-04-03T10:00:00.000Z'),
  );
  await writeFile(
    join(repoDir, 'empty.jsonl'),
    piSessionJsonl(
      'empty-1',
      process.cwd(),
      'User asked without reply',
      '2026-04-02T10:00:00.000Z',
      {
        includeReply: false,
      },
    ),
  );

  // Seed one Loom proxy session with an interrupted request
  const seed = new Storage(join(dataDir, 'loom.sqlite'));
  seed.create({
    id: 'req-int-1',
    sessionId: 'interrupted-1',
    createdAt: '2026-04-01T10:00:00.000Z',
    request: {
      protocol: 'openai',
      endpoint: '/v1/chat/completions',
      method: 'POST',
      url: 'https://example.test/v1/chat/completions',
      headers: {},
      body: { model: 'gpt-5', messages: [{ role: 'user', content: 'Aborted run' }] },
    },
    summary: { model: 'gpt-5', firstUser: 'Aborted run' },
  });
  seed.complete('req-int-1', { status: 'interrupted', response: null, error: 'upstream reset' });
  seed.close();

  const server = createLoomServer({ dataDir, piRoots: [root] });
  try {
    await server.ready();
    const base = await listen(server);
    await syncAndWait(base, 3);

    const res = await fetch(
      `${base}/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary&filter=empty_failed`,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { total: number; rows: Array<{ sessionId: string }> };
    assert.equal(body.total, 2);
    assert.deepEqual(body.rows.map((r) => r.sessionId).sort(), ['empty-1', 'interrupted-1']);

    const delRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allMatching: true, filter: 'empty_failed' }),
    });
    assert.equal(delRes.status, 200);

    const afterRes = await fetch(`${base}/api/home/sessions?page=0&limit=20&format=summary`);
    const afterBody = (await afterRes.json()) as {
      total: number;
      rows: Array<{ sessionId: string }>;
    };
    assert.equal(afterBody.total, 1);
    assert.equal(afterBody.rows[0]?.sessionId, 'normal-1');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('GET /api/home/sessions?filter=subagent matches subagent and goal-audit sessions and supports allMatching delete', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-qf-subagent-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  const repoDir = join(root, 'repo');
  await mkdir(repoDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  await writeFile(
    join(repoDir, 'normal.jsonl'),
    piSessionJsonl(
      'normal-1',
      process.cwd(),
      'Normal interactive chat',
      '2026-04-03T10:00:00.000Z',
    ),
  );
  await writeFile(
    join(repoDir, 'subagent.jsonl'),
    piSessionJsonl('sub-1', process.cwd(), 'Task: inspect logs', '2026-04-02T10:00:00.000Z', {
      sessionName: 'subagent-research-12345678-1234-1234-1234-1234567890ab',
    }),
  );

  // Seed a goal-audit automated session in Loom storage
  const seed = new Storage(join(dataDir, 'loom.sqlite'));
  seed.create({
    id: 'req-goal-1',
    sessionId: 'goal-audit-1',
    createdAt: '2026-04-01T10:00:00.000Z',
    request: {
      protocol: 'openai',
      endpoint: '/v1/chat/completions',
      method: 'POST',
      url: 'https://example.test/v1/chat/completions',
      headers: {},
      body: { model: 'gpt-5', messages: [{ role: 'user', content: 'Audit check' }] },
    },
    summary: { model: 'gpt-5', firstUser: 'Audit check' },
    question: { goalId: 'goal-42', objective: 'Nightly audit' },
  });
  seed.complete('req-goal-1', { status: 'complete', response: { ok: true } });
  seed.close();

  const server = createLoomServer({ dataDir, piRoots: [root] });
  try {
    await server.ready();
    const base = await listen(server);
    await syncAndWait(base, 3);

    const res = await fetch(
      `${base}/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary&filter=subagent`,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { total: number; rows: Array<{ sessionId: string }> };
    assert.equal(body.total, 2);
    assert.deepEqual(body.rows.map((r) => r.sessionId).sort(), ['goal-audit-1', 'sub-1']);

    const delRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allMatching: true, filter: 'subagent' }),
    });
    assert.equal(delRes.status, 200);

    const afterRes = await fetch(`${base}/api/home/sessions?page=0&limit=20&format=summary`);
    const afterBody = (await afterRes.json()) as {
      total: number;
      rows: Array<{ sessionId: string }>;
    };
    assert.equal(afterBody.total, 1);
    assert.equal(afterBody.rows[0]?.sessionId, 'normal-1');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('GET /api/home/sessions?filter=anomalous matches Loom-only, missing Pi file, and conflicting sessions', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-qf-anomalous-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  const repoDir = join(root, 'repo');
  await mkdir(repoDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  await writeFile(
    join(repoDir, 'healthy.jsonl'),
    piSessionJsonl('healthy-1', process.cwd(), 'Healthy Pi session', '2026-04-04T10:00:00.000Z'),
  );
  // Two files with the same sessionId create conflicting source rows
  await writeFile(
    join(repoDir, 'conflict-a.jsonl'),
    piSessionJsonl('conflict-1', process.cwd(), 'Conflict A', '2026-04-03T10:00:00.000Z'),
  );
  await writeFile(
    join(repoDir, 'conflict-b.jsonl'),
    piSessionJsonl('conflict-1', process.cwd(), 'Conflict B', '2026-04-02T10:00:00.000Z'),
  );

  // Seed one Loom-only session without any Pi source file
  const seed = new Storage(join(dataDir, 'loom.sqlite'));
  seed.create({
    id: 'req-loom-only',
    sessionId: 'loom-only-1',
    createdAt: '2026-04-01T10:00:00.000Z',
    request: {
      protocol: 'openai',
      endpoint: '/v1/chat/completions',
      method: 'POST',
      url: 'https://example.test/v1/chat/completions',
      headers: {},
      body: { model: 'gpt-5', messages: [{ role: 'user', content: 'Proxy only session' }] },
    },
    summary: { model: 'gpt-5', firstUser: 'Proxy only session' },
  });
  seed.complete('req-loom-only', { status: 'complete', response: { ok: true } });
  seed.close();

  const server = createLoomServer({ dataDir, piRoots: [root] });
  try {
    await server.ready();
    const base = await listen(server);
    // 1 healthy + 3 conflict-split rows + 1 loom-only = 5 rows
    await syncAndWait(base, 5);

    const res = await fetch(
      `${base}/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary&filter=anomalous`,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { total: number; rows: Array<{ sessionId: string }> };
    assert.equal(body.total, 4);
    assert.ok(!body.rows.some((r) => r.sessionId === 'healthy-1'));
    assert.ok(body.rows.some((r) => r.sessionId === 'loom-only-1'));
    assert.ok(body.rows.filter((r) => r.sessionId === 'conflict-1').length >= 2);

    const delRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allMatching: true, filter: 'anomalous' }),
    });
    assert.equal(delRes.status, 200);

    const afterRes = await fetch(`${base}/api/home/sessions?page=0&limit=20&format=summary`);
    const afterBody = (await afterRes.json()) as {
      total: number;
      rows: Array<{ sessionId: string }>;
    };
    assert.equal(afterBody.total, 1);
    assert.equal(afterBody.rows[0]?.sessionId, 'healthy-1');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('GET /api/home/sessions?filter=stale_30d|stale_90d filters by age threshold and supports allMatching delete', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-qf-stale-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  const repoDir = join(root, 'repo');
  await mkdir(repoDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const now = Date.now();
  const daysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString();

  await writeFile(
    join(repoDir, 'recent.jsonl'),
    piSessionJsonl('recent-5d', process.cwd(), 'Recent session', daysAgo(5)),
  );
  await writeFile(
    join(repoDir, 'mid.jsonl'),
    piSessionJsonl('stale-45d', process.cwd(), '45 days old session', daysAgo(45)),
  );
  await writeFile(
    join(repoDir, 'ancient.jsonl'),
    piSessionJsonl('stale-120d', process.cwd(), '120 days old session', daysAgo(120)),
  );

  const server = createLoomServer({ dataDir, piRoots: [root] });
  try {
    await server.ready();
    const base = await listen(server);
    await syncAndWait(base, 3);

    const res90 = await fetch(
      `${base}/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary&filter=stale_90d`,
    );
    assert.equal(res90.status, 200);
    const body90 = (await res90.json()) as { total: number; rows: Array<{ sessionId: string }> };
    assert.equal(body90.total, 1);
    assert.deepEqual(
      body90.rows.map((r) => r.sessionId),
      ['stale-120d'],
    );

    const res30 = await fetch(
      `${base}/api/home/sessions?page=0&limit=20&sort=updated&dir=desc&format=summary&filter=stale_30d`,
    );
    assert.equal(res30.status, 200);
    const body30 = (await res30.json()) as { total: number; rows: Array<{ sessionId: string }> };
    assert.equal(body30.total, 2);
    assert.deepEqual(body30.rows.map((r) => r.sessionId).sort(), ['stale-120d', 'stale-45d']);

    const delRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allMatching: true, filter: 'stale_30d' }),
    });
    assert.equal(delRes.status, 200);

    const afterRes = await fetch(`${base}/api/home/sessions?page=0&limit=20&format=summary`);
    const afterBody = (await afterRes.json()) as {
      total: number;
      rows: Array<{ sessionId: string }>;
    };
    assert.equal(afterBody.total, 1);
    assert.equal(afterBody.rows[0]?.sessionId, 'recent-5d');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
