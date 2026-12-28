import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createLoomServer } from '../src/server.ts';

const SESSION_ID = 'session-restore-double-count';
const SINGLE_COST = 0.15;

type SummaryRow = {
  key: string;
  sessionId: string;
  sourceId: string | null;
  cost?: { amount?: number; covered?: number; count?: number };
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
      message: { role: 'user', content: [{ type: 'text', text: 'price this reply' }] },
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

test('restoring a Pi row deleted without archiving keeps requests-format cost single-counted', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-trash-restore-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  await mkdir(dataDir, { recursive: true });
  await mkdir(root, { recursive: true });
  const file = join(root, `${SESSION_ID}.jsonl`);
  await writeFile(file, `${pricedPiSessionJsonl(SESSION_ID, '/repo/test')}\n`, 'utf8');

  const server = createLoomServer({ dataDir, piRoots: [root] });
  let closed = false;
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
    assert.equal(initialTotals.filter((item) => Number(item.amount ?? 0) > 0).length, 1);

    const deleteRes = await fetch(`${base}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ key: activeRow.key, sessionId: SESSION_ID, sourceId: activeRow.sourceId }],
      }),
    });
    assert.equal(deleteRes.status, 200);

    const trashedRow = await waitForRow('trashed Pi row', 'trash', (row) => Boolean(row?.sourceId));
    near(Number(trashedRow.cost?.amount), SINGLE_COST, 'trashed row cost');
    const trashedTotals = await freshOverview();
    near(totalAmount(trashedTotals), SINGLE_COST, 'overview after delete');
    assert.equal(trashedTotals.filter((item) => Number(item.amount ?? 0) > 0).length, 1);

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
    assert.equal(((await restoreRes.json()) as { ok?: boolean }).ok, true);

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

    const resyncRes = await fetch(`${base}/api/pi/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'all' }),
    });
    assert.ok(resyncRes.status === 200 || resyncRes.status === 202);
    await delay(200);
    const rowsAfterResync = await waitForRow(
      'restored row after resync',
      undefined,
      (row) => Boolean(row?.sourceId) && row?.cost?.amount === SINGLE_COST,
    );
    near(Number(rowsAfterResync.cost?.amount), SINGLE_COST, 'resynced active row cost');
    const totalsAfterResync = await freshOverview();
    near(totalAmount(totalsAfterResync), SINGLE_COST, 'resynced overview total');
    assert.equal(totalsAfterResync.filter((item) => Number(item.amount ?? 0) > 0).length, 1);
    assert.equal(
      (await summaryRows('trash')).filter((row) => row.sessionId === SESSION_ID).length,
      0,
    );

    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    closed = true;
    using db = new DatabaseSync(join(dataDir, 'loom.sqlite'), { readOnly: true });
    const archived = db
      .prepare(
        'SELECT COUNT(*) AS n FROM deleted_session_costs WHERE session_id IN (SELECT value FROM json_each(?))',
      )
      .get(JSON.stringify([SESSION_ID])) as { n?: unknown };
    assert.equal(Number(archived.n ?? 0), 0, 'restored session leaves no archived duplicate cost');
  } finally {
    if (!closed) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await server.shutdown();
    }
    await rm(dir, { recursive: true, force: true });
  }
});
