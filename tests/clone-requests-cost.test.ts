import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { createLoomServer } from '../src/server.ts';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type OverviewTotals = Array<{
  amount?: number;
  count?: number;
  totalTokens?: number;
  cwd?: string | null;
}>;

async function listen(server: ReturnType<typeof createLoomServer>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

function userMessage(id: string, parentId: string | null, text: string, timestamp: string) {
  return {
    type: 'message',
    id,
    parentId,
    timestamp,
    message: { role: 'user', content: [{ type: 'text', text }] },
  };
}

function assistantMessage(
  id: string,
  parentId: string,
  responseId: string,
  text: string,
  timestamp: string,
  inputTokens: number,
) {
  return {
    type: 'message',
    id,
    parentId,
    timestamp,
    message: {
      role: 'assistant',
      model: 'workbuddy/deepseek-v4.1-flash',
      provider: 'workbuddy',
      responseId,
      content: [{ type: 'text', text }],
      stopReason: 'stop',
      usage: {
        input: inputTokens,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: inputTokens,
      },
    },
  };
}

const totalCount = (totals: OverviewTotals) =>
  totals.reduce((sum, item) => sum + Number(item.count ?? 0), 0);
const totalAmount = (totals: OverviewTotals) =>
  totals.reduce((sum, item) => sum + Number(item.amount ?? 0), 0);

async function addRequest(
  storage: AsyncStorage,
  id: string,
  sessionId: string,
  cwd: string,
  createdAt: string,
  promptTokens: number,
) {
  await storage.create({
    id,
    sessionId,
    createdAt,
    summary: { cwd },
    request: { model: 'gpt-4o', messages: [{ role: 'user', content: id }] },
  });
  const usage = {
    prompt_tokens: promptTokens,
    completion_tokens: 0,
    prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  };
  await storage.complete(id, {
    status: 'complete',
    response: { model: 'gpt-4o', usage },
    summary: { cwd, responseModel: 'gpt-4o', usage },
    rawResponse: '',
  });
}

test('requests-format cloned Pi history is counted once in workspace and global overviews', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-clone-requests-cost-')));
  const root = join(dir, 'pi-sessions');
  const dataDir = join(dir, 'data');
  await mkdir(root, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const cwd = '/work/clone-requests-cost';
  const parentPath = join(root, 'parent-session.jsonl');
  const parentHeader = {
    type: 'session',
    version: 3,
    id: 'parent-session',
    cwd,
  };
  const childHeader = {
    type: 'session',
    version: 3,
    id: 'child-session',
    cwd,
    parentSession: parentPath,
  };
  const sharedUser = userMessage('u-shared', null, 'shared question', '2026-11-20T00:00:00Z');
  const sharedAssistant = assistantMessage(
    'a-shared',
    'u-shared',
    'resp-shared',
    'shared answer',
    '2026-11-20T00:00:02Z',
    1_000_000,
  );
  const parentOnlyUser = userMessage(
    'u-parent',
    'a-shared',
    'parent question',
    '2026-11-20T00:00:03Z',
  );
  const parentOnlyAssistant = assistantMessage(
    'a-parent',
    'u-parent',
    'resp-parent',
    'parent answer',
    '2026-11-20T00:00:04Z',
    2_000_000,
  );
  const childOnlyUser = userMessage(
    'u-child',
    'a-shared',
    'child question',
    '2026-11-20T00:00:05Z',
  );
  const childOnlyAssistant = assistantMessage(
    'a-child',
    'u-child',
    'resp-child',
    'child answer',
    '2026-11-20T00:00:06Z',
    3_000_000,
  );
  await writeFile(
    parentPath,
    `${[parentHeader, sharedUser, sharedAssistant, parentOnlyUser, parentOnlyAssistant]
      .map((line) => JSON.stringify(line))
      .join('\n')}\n`,
  );
  await writeFile(
    join(root, 'child-session.jsonl'),
    `${[childHeader, sharedUser, sharedAssistant, childOnlyUser, childOnlyAssistant]
      .map((line) => JSON.stringify(line))
      .join('\n')}\n`,
  );

  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const server = createLoomServer({ dataDir, storage, piRoots: [root] });
  try {
    await storage.waitUntilReady();
    await server.ready();
    const base = await listen(server);

    const syncRes = await fetch(`${base}/api/pi/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'all' }),
    });
    assert.ok(syncRes.status === 200 || syncRes.status === 202);

    const deadline = Date.now() + 15_000;
    for (;;) {
      const records = await storage.list();
      const state = await storage.getPiSyncState();
      if (records.length === 4 && state?.phase === 'idle' && state.failed === 0) break;
      if (Date.now() >= deadline) {
        assert.fail(
          `Pi sync did not finish: records=${records.length}, state=${JSON.stringify(state)}`,
        );
      }
      await delay(30);
    }
    assert.equal(
      (await storage.list()).filter((record) => record.summary.source === 'pi-history').length,
      4,
    );
    const source = (await storage.listPiSourceRefs())[0];
    assert.ok(source);
    const active = (await storage.listPiGenerations(String(source.id))).find(
      (generation) => generation.active,
    );
    assert.equal(active?.checkpoint?.requestFormat, 'requests');
    assert.deepEqual(await storage.listPiEntries(String(source.id)), []);

    const workspaceRes = await fetch(`${base}/api/home/overview?cwd=${encodeURIComponent(cwd)}`);
    assert.equal(workspaceRes.status, 200);
    const workspace = (await workspaceRes.json()) as {
      totals?: OverviewTotals;
      stale?: boolean;
      cwd?: string;
    };
    assert.equal(workspace.stale, false);
    assert.equal(workspace.cwd, cwd);
    assert.ok(workspace.totals);
    assert.equal(totalCount(workspace.totals), 3, 'shared history counted once in workspace');
    assert.ok(
      Math.abs(totalAmount(workspace.totals) - 0.9) < 1e-9,
      `workspace amount: ${totalAmount(workspace.totals)}`,
    );
    assert.ok(workspace.totals.every((item) => item.cwd === cwd));

    let globalTotals: OverviewTotals = [];
    const overviewDeadline = Date.now() + 15_000;
    for (;;) {
      const res = await fetch(`${base}/api/home/overview`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        totals?: OverviewTotals;
        stale?: boolean;
        refreshing?: boolean;
        error?: string | null;
      };
      assert.equal(body.error ?? null, null);
      if (!body.stale && !body.refreshing) {
        globalTotals = body.totals ?? [];
        break;
      }
      if (Date.now() >= overviewDeadline) {
        assert.fail(`overview stayed stale: ${JSON.stringify(body)}`);
      }
      await delay(30);
    }
    assert.equal(totalCount(globalTotals), 3, 'shared history counted once globally');
    assert.ok(
      Math.abs(totalAmount(globalTotals) - 0.9) < 1e-9,
      `global amount: ${totalAmount(globalTotals)}`,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('requests-format clone dedup merges captured shared reply with reconstructed history', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-clone-requests-mixed-cost-')));
  const root = join(dir, 'pi-sessions');
  const dataDir = join(dir, 'data');
  await mkdir(root, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const cwd = '/work/clone-requests-mixed-cost';
  const parentPath = join(root, 'mixed-parent.jsonl');
  const parentHeader = { type: 'session', version: 3, id: 'mixed-parent', cwd };
  const childHeader = {
    type: 'session',
    version: 3,
    id: 'mixed-child',
    cwd,
    parentSession: parentPath,
  };
  const sharedUser = userMessage('u-mixed-shared', null, 'shared question', '2026-11-22T00:00:00Z');
  const sharedAssistant = assistantMessage(
    'a-mixed-shared',
    'u-mixed-shared',
    'resp-mixed-shared',
    'shared answer',
    '2026-11-22T00:00:02Z',
    1_000_000,
  );
  const parentOnlyUser = userMessage(
    'u-mixed-parent',
    'a-mixed-shared',
    'parent question',
    '2026-11-22T00:00:03Z',
  );
  const parentOnlyAssistant = assistantMessage(
    'a-mixed-parent',
    'u-mixed-parent',
    'resp-mixed-parent',
    'parent answer',
    '2026-11-22T00:00:04Z',
    2_000_000,
  );
  const childOnlyUser = userMessage(
    'u-mixed-child',
    'a-mixed-shared',
    'child question',
    '2026-11-22T00:00:05Z',
  );
  const childOnlyAssistant = assistantMessage(
    'a-mixed-child',
    'u-mixed-child',
    'resp-mixed-child',
    'child answer',
    '2026-11-22T00:00:06Z',
    3_000_000,
  );
  await writeFile(
    parentPath,
    `${[parentHeader, sharedUser, sharedAssistant, parentOnlyUser, parentOnlyAssistant]
      .map((line) => JSON.stringify(line))
      .join('\n')}\n`,
  );
  await writeFile(
    join(root, 'mixed-child.jsonl'),
    `${[childHeader, sharedUser, sharedAssistant, childOnlyUser, childOnlyAssistant]
      .map((line) => JSON.stringify(line))
      .join('\n')}\n`,
  );

  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const server = createLoomServer({ dataDir, storage, piRoots: [root] });
  try {
    await storage.waitUntilReady();
    await server.ready();
    const base = await listen(server);
    await storage.create({
      id: 'captured-mixed-shared',
      sessionId: 'mixed-parent',
      createdAt: '2026-11-22T00:00:02Z',
      summary: { cwd },
      request: {
        model: 'workbuddy/deepseek-v4.1-flash',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'shared question' }] }],
      },
    });
    const capturedUsage = {
      prompt_tokens: 1_000_000,
      completion_tokens: 0,
      total_tokens: 1_000_000,
      prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    };
    await storage.complete('captured-mixed-shared', {
      status: 'complete',
      response: {
        model: 'workbuddy/deepseek-v4.1-flash',
        responseId: 'resp-mixed-shared',
        usage: capturedUsage,
        complete: true,
      },
      summary: {
        cwd,
        responseId: 'resp-mixed-shared',
        responseModel: 'workbuddy/deepseek-v4.1-flash',
        usage: capturedUsage,
        complete: true,
      },
      rawResponse: '',
    });

    const syncRes = await fetch(`${base}/api/pi/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'all' }),
    });
    assert.ok(syncRes.status === 200 || syncRes.status === 202);

    const deadline = Date.now() + 15_000;
    for (;;) {
      const records = await storage.list();
      const state = await storage.getPiSyncState();
      if (records.length === 4 && state?.phase === 'idle' && state.failed === 0) break;
      if (Date.now() >= deadline) {
        assert.fail(
          `Pi sync did not finish: records=${records.length}, state=${JSON.stringify(state)}`,
        );
      }
      await delay(30);
    }
    const records = await storage.list();
    assert.equal(records.filter((record) => record.id === 'captured-mixed-shared').length, 1);
    assert.equal(records.filter((record) => record.summary.source === 'pi-history').length, 3);

    const workspaceRes = await fetch(`${base}/api/home/overview?cwd=${encodeURIComponent(cwd)}`);
    assert.equal(workspaceRes.status, 200);
    const workspace = (await workspaceRes.json()) as {
      totals?: OverviewTotals;
      stale?: boolean;
      cwd?: string;
    };
    assert.equal(workspace.stale, false);
    assert.equal(workspace.cwd, cwd);
    assert.ok(workspace.totals);
    assert.equal(
      totalCount(workspace.totals),
      3,
      'captured and reconstructed shared reply counted once',
    );
    assert.ok(
      Math.abs(totalAmount(workspace.totals) - 0.9) < 1e-9,
      `workspace amount: ${totalAmount(workspace.totals)}`,
    );

    let globalTotals: OverviewTotals = [];
    const overviewDeadline = Date.now() + 15_000;
    for (;;) {
      const res = await fetch(`${base}/api/home/overview`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        totals?: OverviewTotals;
        stale?: boolean;
        refreshing?: boolean;
        error?: string | null;
      };
      assert.equal(body.error ?? null, null);
      if (!body.stale && !body.refreshing) {
        globalTotals = body.totals ?? [];
        break;
      }
      if (Date.now() >= overviewDeadline) {
        assert.fail(`overview stayed stale: ${JSON.stringify(body)}`);
      }
      await delay(30);
    }
    assert.equal(
      totalCount(globalTotals),
      3,
      'captured and reconstructed shared reply counted once globally',
    );
    assert.ok(
      Math.abs(totalAmount(globalTotals) - 0.9) < 1e-9,
      `global amount: ${totalAmount(globalTotals)}`,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('workspace overview reports stale for a new dirty session and HTTP keeps that stale flag', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-workspace-pending-')));
  const dataDir = join(dir, 'data');
  await mkdir(dataDir, { recursive: true });
  const cwd = '/work/workspace-pending';
  const existingSession = 'pending-existing-session';
  const newSession = 'pending-new-session';
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  let server: ReturnType<typeof createLoomServer> | undefined;
  try {
    await storage.waitUntilReady();
    const addRequest = async (
      id: string,
      sessionId: string,
      createdAt: string,
      promptTokens: number,
    ) => {
      await storage.create({
        id,
        sessionId,
        createdAt,
        summary: { cwd },
        request: { model: 'gpt-4o', messages: [{ role: 'user', content: id }] },
      });
      const usage = {
        prompt_tokens: promptTokens,
        completion_tokens: 0,
        prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      };
      await storage.complete(id, {
        status: 'complete',
        response: { model: 'gpt-4o', usage },
        summary: { cwd, responseModel: 'gpt-4o', usage },
        rawResponse: '',
      });
    };

    await addRequest('existing-1', existingSession, '2026-11-21T00:00:00Z', 100_000);
    await storage.refreshHomeSessions([existingSession]);
    const baseline = await storage.homeOverviewSnapshot(cwd);
    assert.equal(baseline.stale, false);
    assert.ok(baseline.totals);
    assert.equal(totalCount(baseline.totals), 1);
    assert.equal(baseline.totals[0]?.totalTokens, 100_000);

    await addRequest('new-1', newSession, '2026-11-21T00:01:00Z', 200_000);
    const pending = await storage.homeOverviewSnapshot(cwd);
    assert.equal(pending.stale, true, 'unindexed same-workspace session must mark stale');
    assert.ok(pending.totals);
    assert.equal(totalCount(pending.totals), 1, 'indexed rows still contain only existing session');

    const activeServer = createLoomServer({ dataDir, storage, piRoots: [] });
    server = activeServer;
    const base = await listen(activeServer);
    const pendingRes = await fetch(`${base}/api/home/overview?cwd=${encodeURIComponent(cwd)}`);
    assert.equal(pendingRes.status, 200);
    const pendingBody = (await pendingRes.json()) as {
      totals?: OverviewTotals;
      stale?: boolean;
      refreshing?: boolean;
      cwd?: string;
    };
    assert.equal(pendingBody.cwd, cwd);
    assert.equal(pendingBody.stale, true, 'HTTP workspace overview must not force stale:false');
    assert.equal(pendingBody.refreshing, false);
    assert.ok(pendingBody.totals);
    assert.equal(totalCount(pendingBody.totals), 1);

    await storage.refreshHomeSessions([newSession]);
    const refreshed = await storage.homeOverviewSnapshot(cwd);
    assert.equal(refreshed.stale, false);
    assert.ok(refreshed.totals);
    assert.equal(totalCount(refreshed.totals), 2);
    assert.equal(
      refreshed.totals.reduce((sum, item) => sum + Number(item.totalTokens ?? 0), 0),
      300_000,
    );

    const refreshedRes = await fetch(`${base}/api/home/overview?cwd=${encodeURIComponent(cwd)}`);
    assert.equal(refreshedRes.status, 200);
    const refreshedBody = (await refreshedRes.json()) as {
      totals?: OverviewTotals;
      stale?: boolean;
    };
    assert.equal(refreshedBody.stale, false);
    assert.ok(refreshedBody.totals);
    assert.equal(totalCount(refreshedBody.totals), 2);
  } finally {
    const active = server;
    if (active) {
      active.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        active.close((error) => (error ? reject(error) : resolve())),
      );
      await active.shutdown();
    } else {
      await storage.close();
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('cached full overview fast paths stay stale for an unindexed dirty session until refresh', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-overview-fast-path-')));
  const dataDir = join(dir, 'data');
  await mkdir(dataDir, { recursive: true });
  const cwd = '/work/overview-fast-path';
  const existingSession = 'fast-path-existing-session';
  const newSession = 'fast-path-new-session';
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  let server: ReturnType<typeof createLoomServer> | undefined;
  try {
    await storage.waitUntilReady();
    await addRequest(
      storage,
      'fast-existing-1',
      existingSession,
      cwd,
      '2026-11-24T00:00:00Z',
      100_000,
    );
    await storage.refreshHomeSessions([existingSession]);
    await storage.listSessionCostTotals();

    const activeServer = createLoomServer({ dataDir, storage, piRoots: [] });
    server = activeServer;
    const base = await listen(activeServer);

    // Warm the server's in-memory no-cwd overview snapshot with a fresh full snapshot.
    let warmBody: { totals?: OverviewTotals | null; stale?: boolean; refreshing?: boolean } = {};
    const warmDeadline = Date.now() + 5_000;
    while (Date.now() < warmDeadline) {
      const warmRes = await fetch(`${base}/api/home/overview`);
      assert.equal(warmRes.status, 200);
      warmBody = (await warmRes.json()) as typeof warmBody;
      if (
        warmBody.stale === false &&
        warmBody.refreshing === false &&
        warmBody.totals &&
        totalCount(warmBody.totals) === 1
      ) {
        break;
      }
      await delay(20);
    }
    assert.equal(warmBody.stale, false);
    assert.equal(warmBody.refreshing, false);
    assert.ok(warmBody.totals);
    assert.equal(totalCount(warmBody.totals), 1);

    // Direct storage writes leave a dirty session; both snapshot and HTTP cwd views must stay stale.
    await addRequest(storage, 'fast-new-1', newSession, cwd, '2026-11-24T00:01:00Z', 200_000);
    const pending = await storage.homeOverviewSnapshot(cwd);
    assert.equal(pending.stale, true);
    assert.ok(pending.totals);
    assert.equal(totalCount(pending.totals), 1, 'stale overview keeps only indexed totals');

    const pendingRes = await fetch(`${base}/api/home/overview?cwd=${encodeURIComponent(cwd)}`);
    assert.equal(pendingRes.status, 200);
    const pendingBody = (await pendingRes.json()) as {
      totals?: OverviewTotals;
      stale?: boolean;
      refreshing?: boolean;
      error?: string | null;
      cwd?: string;
    };
    assert.equal(pendingBody.cwd, cwd);
    assert.equal(pendingBody.stale, true, 'HTTP must not bypass DB pending state');
    assert.equal(pendingBody.refreshing, false);
    assert.equal(pendingBody.error, null);
    assert.ok(pendingBody.totals);
    assert.equal(totalCount(pendingBody.totals), 1);

    // A fresh full snapshot generated while dirty must still defer to indexed pending detection.
    await storage.listSessionCostTotals();
    const snapshotFastPath = await storage.homeOverviewSnapshot(cwd);
    assert.equal(snapshotFastPath.stale, true, 'full snapshot fast path must check dirty sessions');
    assert.ok(snapshotFastPath.totals);
    assert.equal(totalCount(snapshotFastPath.totals), 1);

    const snapshotHttpRes = await fetch(`${base}/api/home/overview?cwd=${encodeURIComponent(cwd)}`);
    assert.equal(snapshotHttpRes.status, 200);
    const snapshotHttpBody = (await snapshotHttpRes.json()) as {
      totals?: OverviewTotals;
      stale?: boolean;
    };
    assert.equal(snapshotHttpBody.stale, true);
    assert.ok(snapshotHttpBody.totals);
    assert.equal(totalCount(snapshotHttpBody.totals), 1);

    await storage.refreshHomeSessions([newSession]);
    const refreshed = await storage.homeOverviewSnapshot(cwd);
    assert.equal(refreshed.stale, false);
    assert.ok(refreshed.totals);
    assert.equal(totalCount(refreshed.totals), 2);
    assert.equal(
      refreshed.totals.reduce((sum, item) => sum + Number(item.totalTokens ?? 0), 0),
      300_000,
    );

    const refreshedRes = await fetch(`${base}/api/home/overview?cwd=${encodeURIComponent(cwd)}`);
    assert.equal(refreshedRes.status, 200);
    const refreshedBody = (await refreshedRes.json()) as {
      totals?: OverviewTotals;
      stale?: boolean;
    };
    assert.equal(refreshedBody.stale, false);
    assert.ok(refreshedBody.totals);
    assert.equal(totalCount(refreshedBody.totals), 2);

    // A brand-new workspace with no indexed rows must still detect its dirty session once
    // other workspaces have rows and a fresh full snapshot exists.
    const brandNewCwd = '/work/overview-fast-path-brand-new';
    const brandNewSession = 'fast-path-brand-new-session';
    await addRequest(
      storage,
      'fast-brand-new-1',
      brandNewSession,
      brandNewCwd,
      '2026-11-24T00:02:00Z',
      50_000,
    );
    await storage.listSessionCostTotals();
    const brandNewPending = await storage.homeOverviewSnapshot(brandNewCwd);
    assert.equal(brandNewPending.stale, true, 'new workspace must not skip pending detection');
    assert.ok(brandNewPending.totals);
    assert.equal(
      totalCount(brandNewPending.totals),
      0,
      'unindexed workspace keeps only indexed totals',
    );

    const brandNewRes = await fetch(
      `${base}/api/home/overview?cwd=${encodeURIComponent(brandNewCwd)}`,
    );
    assert.equal(brandNewRes.status, 200);
    const brandNewBody = (await brandNewRes.json()) as {
      totals?: OverviewTotals;
      stale?: boolean;
    };
    assert.equal(brandNewBody.stale, true);
    assert.ok(brandNewBody.totals);
    assert.equal(totalCount(brandNewBody.totals), 0);

    await storage.refreshHomeSessions([brandNewSession]);
    const brandNewRefreshed = await storage.homeOverviewSnapshot(brandNewCwd);
    assert.equal(brandNewRefreshed.stale, false);
    assert.ok(brandNewRefreshed.totals);
    assert.equal(totalCount(brandNewRefreshed.totals), 1);
    assert.equal(
      brandNewRefreshed.totals.reduce((sum, item) => sum + Number(item.totalTokens ?? 0), 0),
      50_000,
    );
  } finally {
    const active = server;
    if (active) {
      active.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        active.close((error) => (error ? reject(error) : resolve())),
      );
      await active.shutdown();
    } else {
      await storage.close();
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('fresh database without indexed rows reports stale workspace overview until refresh', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-fresh-unindexed-')));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const cwd = '/work/fresh-unindexed';
  try {
    await storage.waitUntilReady();
    await addRequest(
      storage,
      'fresh-unindexed-1',
      'fresh-unindexed-session',
      cwd,
      '2026-11-24T00:00:00Z',
      60_000,
    );
    const full = await storage.listSessionCostTotals();
    assert.equal(totalCount(full as OverviewTotals), 1);

    const pending = await storage.homeOverviewSnapshot(cwd);
    assert.equal(pending.stale, true, 'dirty session must mark fresh DB workspace overview stale');
    assert.equal(totalCount((pending.totals ?? []) as OverviewTotals), 1);

    // Regenerating the full snapshot must not bypass pending detection before first index.
    await storage.listSessionCostTotals();
    const stillPending = await storage.homeOverviewSnapshot(cwd);
    assert.equal(stillPending.stale, true);
    assert.equal(totalCount((stillPending.totals ?? []) as OverviewTotals), 1);

    await storage.refreshHomeSessions(['fresh-unindexed-session']);
    const refreshed = await storage.homeOverviewSnapshot(cwd);
    assert.equal(refreshed.stale, false);
    assert.equal(totalCount((refreshed.totals ?? []) as OverviewTotals), 1);
    assert.equal(
      (refreshed.totals ?? []).reduce((sum, item) => sum + Number(item.totalTokens ?? 0), 0),
      60_000,
    );
  } finally {
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('clone workspace keeps pending migration stale and excludes migrated session until refresh', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-clone-workspace-migrate-')));
  const root = join(dir, 'pi-sessions');
  const dataDir = join(dir, 'data');
  await mkdir(root, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const oldCwd = '/work/clone-workspace-migrate-old';
  const newCwd = '/work/clone-workspace-migrate-new';
  const migratedSession = 'clone-workspace-migrate-session';
  const parentPath = join(root, 'clone-migrate-parent.jsonl');
  const parentHeader = { type: 'session', version: 3, id: 'clone-migrate-parent', cwd: oldCwd };
  const childHeader = {
    type: 'session',
    version: 3,
    id: 'clone-migrate-child',
    cwd: oldCwd,
    parentSession: parentPath,
  };
  const sharedUser = userMessage(
    'u-clone-migrate-shared',
    null,
    'shared clone question',
    '2026-11-25T00:00:00Z',
  );
  const sharedAssistant = assistantMessage(
    'a-clone-migrate-shared',
    'u-clone-migrate-shared',
    'resp-clone-migrate-shared',
    'shared clone answer',
    '2026-11-25T00:00:02Z',
    1_000_000,
  );
  const parentUser = userMessage(
    'u-clone-migrate-parent',
    'a-clone-migrate-shared',
    'parent clone question',
    '2026-11-25T00:00:03Z',
  );
  const parentAssistant = assistantMessage(
    'a-clone-migrate-parent',
    'u-clone-migrate-parent',
    'resp-clone-migrate-parent',
    'parent clone answer',
    '2026-11-25T00:00:04Z',
    2_000_000,
  );
  const childUser = userMessage(
    'u-clone-migrate-child',
    'a-clone-migrate-shared',
    'child clone question',
    '2026-11-25T00:00:05Z',
  );
  const childAssistant = assistantMessage(
    'a-clone-migrate-child',
    'u-clone-migrate-child',
    'resp-clone-migrate-child',
    'child clone answer',
    '2026-11-25T00:00:06Z',
    3_000_000,
  );
  await writeFile(
    parentPath,
    `${[parentHeader, sharedUser, sharedAssistant, parentUser, parentAssistant]
      .map((line) => JSON.stringify(line))
      .join('\n')}\n`,
  );
  await writeFile(
    join(root, 'clone-migrate-child.jsonl'),
    `${[childHeader, sharedUser, sharedAssistant, childUser, childAssistant]
      .map((line) => JSON.stringify(line))
      .join('\n')}\n`,
  );

  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  let server: ReturnType<typeof createLoomServer> | undefined;
  try {
    await storage.waitUntilReady();
    await addRequest(
      storage,
      'clone-migrate-before',
      migratedSession,
      oldCwd,
      '2026-11-25T00:00:00Z',
      100_000,
    );
    const activeServer = createLoomServer({ dataDir, storage, piRoots: [root] });
    server = activeServer;
    const base = await listen(activeServer);
    await activeServer.ready();

    const syncRes = await fetch(`${base}/api/pi/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'all' }),
    });
    assert.ok(syncRes.status === 200 || syncRes.status === 202);
    const syncDeadline = Date.now() + 15_000;
    for (;;) {
      const piRecords = (await storage.list()).filter(
        (record) => record.summary.source === 'pi-history',
      );
      const state = await storage.getPiSyncState();
      if (piRecords.length === 4 && state?.phase === 'idle' && state.failed === 0) break;
      if (Date.now() >= syncDeadline) {
        assert.fail(
          `Pi sync did not finish: piRecords=${piRecords.length}, state=${JSON.stringify(state)}`,
        );
      }
      await delay(30);
    }
    const piSessions = (await storage.listPiSourceRefs()).map((source) => source.sessionId).sort();
    assert.deepEqual(piSessions, ['clone-migrate-child', 'clone-migrate-parent']);
    await storage.refreshHomeSessions([...piSessions, migratedSession]);
    await storage.listSessionCostTotals();

    const baseline = await storage.homeOverviewSnapshot(oldCwd);
    assert.equal(baseline.stale, false);
    assert.ok(baseline.totals);
    assert.equal(totalCount(baseline.totals), 4, 'clone costs plus indexed migrated session');

    await addRequest(
      storage,
      'clone-migrate-after',
      migratedSession,
      newCwd,
      '2026-11-25T00:01:00Z',
      200_000,
    );
    await storage.listSessionCostTotals();

    const oldPending = await storage.homeOverviewSnapshot(oldCwd);
    assert.equal(oldPending.stale, true, 'clone workspace must stale on migrated dirty session');
    assert.ok(oldPending.totals);
    assert.equal(totalCount(oldPending.totals), 3, 'old workspace excludes migrated session');
    assert.ok(Math.abs(totalAmount(oldPending.totals) - 0.9) < 1e-9);
    assert.equal(
      oldPending.totals.reduce((sum, item) => sum + Number(item.totalTokens ?? 0), 0),
      6_000_000,
    );
    const newPending = await storage.homeOverviewSnapshot(newCwd);
    assert.equal(newPending.stale, true, 'new workspace is stale before indexing');
    assert.ok(newPending.totals);
    assert.equal(totalCount(newPending.totals), 0, 'new workspace keeps indexed-only totals');

    for (const cwd of [oldCwd, newCwd]) {
      const res = await fetch(`${base}/api/home/overview?cwd=${encodeURIComponent(cwd)}`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { stale?: boolean; totals?: OverviewTotals };
      assert.equal(body.stale, true, `HTTP stale for pending clone workspace ${cwd}`);
      assert.equal(totalCount(body.totals ?? []), cwd === oldCwd ? 3 : 0);
    }

    await storage.refreshHomeSessions([migratedSession]);
    const oldRefreshed = await storage.homeOverviewSnapshot(oldCwd);
    assert.equal(oldRefreshed.stale, false);
    assert.ok(oldRefreshed.totals);
    assert.equal(totalCount(oldRefreshed.totals), 3, 'old workspace keeps only clone costs');
    assert.ok(Math.abs(totalAmount(oldRefreshed.totals) - 0.9) < 1e-9);
    const newRefreshed = await storage.homeOverviewSnapshot(newCwd);
    assert.equal(newRefreshed.stale, false);
    assert.ok(newRefreshed.totals);
    assert.equal(
      totalCount(newRefreshed.totals),
      2,
      'new workspace includes both session requests',
    );
    assert.equal(
      newRefreshed.totals.reduce((sum, item) => sum + Number(item.totalTokens ?? 0), 0),
      300_000,
    );

    for (const [cwd, expected] of [
      [oldCwd, 3],
      [newCwd, 2],
    ] as const) {
      const res = await fetch(`${base}/api/home/overview?cwd=${encodeURIComponent(cwd)}`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { stale?: boolean; totals?: OverviewTotals };
      assert.equal(body.stale, false, `HTTP fresh for refreshed clone workspace ${cwd}`);
      assert.equal(totalCount(body.totals ?? []), expected);
    }
  } finally {
    const active = server;
    if (active) {
      active.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        active.close((error) => (error ? reject(error) : resolve())),
      );
      await active.shutdown();
    } else {
      await storage.close();
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('workspace overview marks old workspace stale after a session migrates', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-workspace-migrate-')));
  const dataDir = join(dir, 'data');
  await mkdir(dataDir, { recursive: true });
  const oldCwd = '/work/workspace-migrate-old';
  const newCwd = '/work/workspace-migrate-new';
  const sessionId = 'migrated-session';
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  let server: ReturnType<typeof createLoomServer> | undefined;
  try {
    await storage.waitUntilReady();
    await addRequest(storage, 'migrate-before', sessionId, oldCwd, '2026-11-23T00:00:00Z', 100_000);
    await storage.refreshHomeSessions([sessionId]);
    const baseline = await storage.homeOverviewSnapshot(oldCwd);
    assert.equal(baseline.stale, false);
    assert.equal(totalCount(baseline.totals ?? []), 1);

    await addRequest(storage, 'migrate-after', sessionId, newCwd, '2026-11-23T00:01:00Z', 200_000);
    const oldPending = await storage.homeOverviewSnapshot(oldCwd);
    assert.equal(oldPending.stale, true, 'migrated session must stale old workspace');
    assert.ok(oldPending.totals);
    assert.equal(totalCount(oldPending.totals), 0, 'old workspace excludes migrated session cost');
    assert.equal(
      oldPending.totals.reduce((sum, item) => sum + Number(item.totalTokens ?? 0), 0),
      0,
    );
    const newPending = await storage.homeOverviewSnapshot(newCwd);
    assert.equal(newPending.stale, true, 'new workspace is stale until the row is refreshed');
    assert.ok(newPending.totals);
    assert.equal(totalCount(newPending.totals), 0);

    const activeServer = createLoomServer({ dataDir, storage, piRoots: [] });
    server = activeServer;
    const base = await listen(activeServer);
    for (const cwd of [oldCwd, newCwd]) {
      const res = await fetch(`${base}/api/home/overview?cwd=${encodeURIComponent(cwd)}`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { stale?: boolean; totals?: OverviewTotals };
      assert.equal(body.stale, true, `HTTP stale for migrated workspace ${cwd}`);
      assert.equal(totalCount(body.totals ?? []), 0);
    }

    await storage.refreshHomeSessions([sessionId]);
    const oldRefreshed = await storage.homeOverviewSnapshot(oldCwd);
    assert.equal(oldRefreshed.stale, false);
    assert.equal(totalCount(oldRefreshed.totals ?? []), 0);
    const newRefreshed = await storage.homeOverviewSnapshot(newCwd);
    assert.equal(newRefreshed.stale, false);
    assert.ok(newRefreshed.totals);
    assert.equal(totalCount(newRefreshed.totals), 2);
    assert.equal(
      newRefreshed.totals.reduce((sum, item) => sum + Number(item.totalTokens ?? 0), 0),
      300_000,
    );
    const refreshedRes = await fetch(`${base}/api/home/overview?cwd=${encodeURIComponent(newCwd)}`);
    assert.equal(refreshedRes.status, 200);
    const refreshedBody = (await refreshedRes.json()) as {
      stale?: boolean;
      totals?: OverviewTotals;
    };
    assert.equal(refreshedBody.stale, false);
    assert.ok(refreshedBody.totals);
    assert.equal(totalCount(refreshedBody.totals), 2);
  } finally {
    const active = server;
    if (active) {
      active.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        active.close((error) => (error ? reject(error) : resolve())),
      );
      await active.shutdown();
    } else {
      await storage.close();
    }
    await rm(dir, { recursive: true, force: true });
  }
});
