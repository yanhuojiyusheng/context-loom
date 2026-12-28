import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { link, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { PiSync } from '../src/pi-sync.ts';
import { archiveAndRemovePiFile } from '../src/pi-trash.ts';
import { createLoomServer } from '../src/server.ts';

const SESSION_ID = 'sess-archive-cost-recovery';
const SINGLE_COST = 0.15;

type SummaryRow = {
  key: string;
  sessionId: string;
  sourceId: string | null;
  cost?: { amount?: number; covered?: number; count?: number };
  piFileArchived?: { archiveName?: string };
};

type OverviewTotals = Array<{ amount?: number; covered?: number; count?: number }>;

function pricedPiSessionJsonl(sessionId: string, cwd: string): string {
  return [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp: '2026-11-01T00:00:00.000Z',
      cwd,
    }),
    JSON.stringify({
      type: 'message',
      id: 'u1',
      parentId: null,
      timestamp: '2026-11-01T00:00:01.000Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'price this reply' }],
      },
    }),
    JSON.stringify({
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp: '2026-11-01T00:00:02.000Z',
      message: {
        role: 'assistant',
        model: 'workbuddy/deepseek-v4.1-flash',
        provider: 'workbuddy',
        content: [{ type: 'text', text: 'priced reply' }],
        usage: {
          input: 1_000_000,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 1_000_000,
        },
      },
    }),
  ].join('\n');
}

async function listen(server: ReturnType<typeof createLoomServer>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const near = (actual: number, expected: number, label: string) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: expected ${expected}, got ${actual}`);

const totalAmount = (totals: OverviewTotals) =>
  totals.reduce((sum, item) => sum + Number(item.amount ?? 0), 0);

test('archiving and restoring a priced Pi session keeps its cost single-counted', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-archive-cost-recovery-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  await mkdir(dataDir, { recursive: true });
  await mkdir(root, { recursive: true });
  const file = join(root, `${SESSION_ID}.jsonl`);
  await writeFile(file, `${pricedPiSessionJsonl(SESSION_ID, '/repo/test')}\n`, 'utf8');

  const server = createLoomServer({ dataDir, piRoots: [root] });
  try {
    await server.ready();
    const base = await listen(server);

    const summaryRows = async (view?: 'trash'): Promise<SummaryRow[]> => {
      const url = `${base}/api/home/sessions?page=0&limit=20&format=summary${view ? `&view=${view}` : ''}`;
      const res = await fetch(url);
      assert.equal(res.status, 200);
      return ((await res.json()) as { rows: SummaryRow[] }).rows;
    };

    const waitForRow = async (
      label: string,
      view: 'trash' | undefined,
      ready: (row: SummaryRow | undefined) => boolean,
    ): Promise<SummaryRow> => {
      const deadline = Date.now() + 15_000;
      let row: SummaryRow | undefined;
      for (;;) {
        row = (await summaryRows(view)).find((item) => item.sessionId === SESSION_ID);
        if (row && ready(row)) return row;
        if (Date.now() >= deadline) {
          assert.fail(`${label} never appeared: ${JSON.stringify(row)}`);
        }
        await delay(30);
      }
    };

    const freshOverview = async (): Promise<OverviewTotals> => {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const res = await fetch(`${base}/api/home/overview`);
        assert.equal(res.status, 200);
        const snapshot = (await res.json()) as {
          totals?: OverviewTotals;
          stale?: boolean;
          refreshing?: boolean;
          error?: string | null;
        };
        assert.equal(snapshot.error ?? null, null);
        if (!snapshot.stale && !snapshot.refreshing) return snapshot.totals ?? [];
        if (Date.now() >= deadline) return snapshot.totals ?? [];
        await delay(30);
      }
    };

    const syncRes = await fetch(`${base}/api/pi/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'all' }),
    });
    assert.ok(syncRes.status === 200 || syncRes.status === 202);

    const activeRow = await waitForRow(
      'priced active row',
      undefined,
      (row) =>
        Boolean(row?.sourceId) && typeof row?.cost?.amount === 'number' && row.cost.amount > 0,
    );
    near(Number(activeRow.cost?.amount), SINGLE_COST, 'initial active row cost');
    assert.equal(activeRow.cost?.covered, 1);
    assert.equal(activeRow.cost?.count, 1);
    const initialTotals = await freshOverview();
    near(totalAmount(initialTotals), SINGLE_COST, 'initial overview total');
    assert.equal(
      initialTotals.filter((item) => Number(item.amount ?? 0) > 0).length,
      1,
      `initial overview entries: ${JSON.stringify(initialTotals)}`,
    );

    const deleteRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [
          {
            key: activeRow.key,
            sessionId: SESSION_ID,
            sourceId: activeRow.sourceId,
          },
        ],
        archivePiFiles: true,
      }),
    });
    assert.equal(deleteRes.status, 200);
    const deleteBody = (await deleteRes.json()) as {
      archivedPiCount?: number;
      piFileErrors?: unknown[];
    };
    assert.equal(deleteBody.archivedPiCount, 1);
    assert.equal(deleteBody.piFileErrors?.length ?? 0, 0);
    assert.equal(existsSync(file), false, 'archive delete removes the Pi session file');

    const trashedRow = await waitForRow('trashed Pi row', 'trash', (row) =>
      Boolean(row?.piFileArchived?.archiveName),
    );
    assert.equal(trashedRow.sessionId, SESSION_ID);

    const restoreRes = await fetch(`${base}/api/home/sessions/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        key: trashedRow.key,
        sessionId: SESSION_ID,
        sourceId: trashedRow.sourceId,
      }),
    });
    assert.equal(restoreRes.status, 200);
    const restoreBody = (await restoreRes.json()) as {
      ok?: boolean;
      piFileRestored?: boolean;
    };
    assert.equal(restoreBody.ok, true);
    assert.equal(restoreBody.piFileRestored, true);
    assert.equal(existsSync(file), true, 'archive restore recreates the Pi session file');

    const restoredRow = await waitForRow(
      'restored priced active row',
      undefined,
      (row) =>
        Boolean(row?.sourceId) && typeof row?.cost?.amount === 'number' && row.cost.amount > 0,
    );
    near(Number(restoredRow.cost?.amount), SINGLE_COST, 'restored active row cost');
    assert.equal(restoredRow.cost?.covered, 1);
    assert.equal(restoredRow.cost?.count, 1);

    const restoredTotals = await freshOverview();
    near(totalAmount(restoredTotals), SINGLE_COST, 'restored overview total');
    assert.equal(
      restoredTotals.filter((item) => Number(item.amount ?? 0) > 0).length,
      1,
      `restored overview entries: ${JSON.stringify(restoredTotals)}`,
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

test('archive restore re-imports requests when the restored file reuses the archived inode', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-archive-cost-reuse-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  await mkdir(dataDir, { recursive: true });
  await mkdir(root, { recursive: true });
  const file = join(root, `${SESSION_ID}.jsonl`);
  const backup = join(dir, 'inode-backup.jsonl');
  await writeFile(file, `${pricedPiSessionJsonl(SESSION_ID, '/repo/test')}\n`, 'utf8');
  // Keep the original inode alive so the restored file gets the same dev:ino, like filesystems
  // that hand the just-freed inode to the next file created in the same directory.
  await link(file, backup);

  const storage = new AsyncStorage(join(dataDir, 'loom.sqlite'));
  const sync = new PiSync(storage, { roots: [root] });
  try {
    await sync.scan('all');
    await storage.refreshHomeSessions([SESSION_ID]);
    const initial = (
      await storage.homeSummaryPage(0, 20, 'updated', 'desc', '', 'active')
    ).rows.find((row) => row.sessionId === SESSION_ID);
    assert.ok(initial?.sourceId, 'priced active row before archive');
    near(Number(initial.cost?.amount), SINGLE_COST, 'initial active row cost');
    const sourceId = initial.sourceId;
    const identity = String(initial.source?.identity ?? '');
    assert.ok(identity, 'source identity present');

    const archive = await archiveAndRemovePiFile({
      dataDir,
      roots: [root],
      resolvedRoot: root,
      filePath: file,
      expectedIdentity: identity,
    });
    const deleted = await storage.deleteHomeSessions(
      [{ key: initial.key, sessionId: SESSION_ID, sourceId }],
      { archivedPiFiles: { [sourceId]: archive } },
    );
    assert.equal(deleted.blocked.length, 0, JSON.stringify(deleted));
    assert.equal(existsSync(file), false, 'archive delete removes the Pi session file');

    await link(backup, file);
    const trashed = await storage.getTrashedSession({ sessionId: SESSION_ID });
    assert.ok(trashed?.key, 'trashed Pi row exists');
    assert.equal(await storage.restoreTrashedSession(trashed.key, identity), true);
    sync.forgetSource(sourceId, file);
    await sync.scan('all', { root, path: file, allowCleanedSession: true });
    await storage.refreshHomeSessions([SESSION_ID]);

    const restored = (
      await storage.homeSummaryPage(0, 20, 'updated', 'desc', '', 'active')
    ).rows.find((row) => row.sessionId === SESSION_ID);
    assert.ok(restored?.sourceId, 'restored priced active row');
    near(Number(restored.cost?.amount), SINGLE_COST, 'restored active row cost');
    assert.equal(restored.cost?.covered, 1);
    assert.equal(restored.cost?.count, 1);
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
