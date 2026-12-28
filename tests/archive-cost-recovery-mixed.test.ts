import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { createLoomServer } from '../src/server.ts';

const SESSION_ID = 'mixed-archive-cost-recovery';
const MODEL = 'workbuddy/deepseek-v4.1-flash';
const SINGLE_COST = 0.15;

type SummaryRow = {
  key: string;
  sessionId: string;
  sourceId: string | null;
  requests?: number;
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
        model: MODEL,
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

const CONVERGE_TIMEOUT_MS = 15_000;

const matchesFinalCost = (row: SummaryRow | undefined, requests: number) =>
  Boolean(row) &&
  row?.requests === requests &&
  typeof row?.cost?.amount === 'number' &&
  Math.abs(row.cost.amount - 2 * SINGLE_COST) < 1e-9 &&
  row.cost.covered === 2 &&
  row.cost.count === 2;

test('archiving and restoring a mixed capture + Pi session keeps the retained capture cost', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-archive-cost-mixed-')));
  const dataDir = join(dir, 'data');
  const root = join(dir, 'pi-sessions');
  await mkdir(dataDir, { recursive: true });
  await mkdir(root, { recursive: true });
  const file = join(root, `${SESSION_ID}.jsonl`);
  await writeFile(file, `${pricedPiSessionJsonl(SESSION_ID, '/repo/test')}\n`, 'utf8');

  const storage = new AsyncStorage(join(dataDir, 'loom.sqlite'), false);
  storage.create({
    id: 'captured-mixed',
    sessionId: SESSION_ID,
    createdAt: '2026-11-01T00:00:03.000Z',
    request: { messages: [{ role: 'user', content: 'captured request' }] },
    summary: { firstUser: 'captured request', model: MODEL },
  });
  storage.complete('captured-mixed', {
    status: 'complete',
    rawResponse: 'raw',
    response: {
      model: MODEL,
      usage: {
        prompt_tokens: 1_000_000,
        completion_tokens: 0,
        prompt_tokens_details: { cached_tokens: 0 },
      },
      messages: [{ role: 'assistant', content: 'captured reply' }],
    },
    summary: {
      responseModel: MODEL,
      usage: {
        prompt_tokens: 1_000_000,
        completion_tokens: 0,
        prompt_tokens_details: { cached_tokens: 0 },
      },
      complete: true,
    },
  });

  const server = createLoomServer({ dataDir, piRoots: [root], storage });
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
      const deadline = Date.now() + CONVERGE_TIMEOUT_MS;
      let row: SummaryRow | undefined;
      for (;;) {
        row = (await summaryRows(view)).find((item) => item.sessionId === SESSION_ID);
        if (row && ready(row)) return row;
        if (Date.now() >= deadline) {
          assert.fail(`${label} did not converge: last=${JSON.stringify(row)}`);
        }
        await delay(30);
      }
    };

    const waitForOverviewTotal = async (
      label: string,
      expected: number,
    ): Promise<OverviewTotals> => {
      const deadline = Date.now() + CONVERGE_TIMEOUT_MS;
      let last: {
        totals?: OverviewTotals;
        stale?: boolean;
        refreshing?: boolean;
        error?: string | null;
      } = {};
      for (;;) {
        const res = await fetch(`${base}/api/home/overview`);
        assert.equal(res.status, 200);
        last = (await res.json()) as typeof last;
        const totals = last.totals ?? [];
        if (
          !last.error &&
          !last.stale &&
          !last.refreshing &&
          Math.abs(totalAmount(totals) - expected) < 1e-9
        )
          return totals;
        if (Date.now() >= deadline) {
          assert.fail(
            `${label} did not converge to ${expected}: last=${JSON.stringify({ amount: totalAmount(totals), ...last })}`,
          );
        }
        await delay(30);
      }
    };

    const listTotal = async (view?: 'trash') =>
      (await summaryRows(view))
        .filter((row) => row.sessionId === SESSION_ID)
        .reduce((sum, row) => sum + Number(row.cost?.amount ?? 0), 0);

    const deleteArchived = async (row: SummaryRow): Promise<void> => {
      const res = await fetch(`${base}/api/home/sessions/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessions: [{ key: row.key, sessionId: SESSION_ID, sourceId: row.sourceId }],
          archivePiFiles: true,
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        archivedPiCount?: number;
        piFileErrors?: unknown[];
      };
      assert.equal(body.archivedPiCount, 1);
      assert.equal(body.piFileErrors?.length ?? 0, 0);
      assert.equal(existsSync(file), false, 'archive delete removes the Pi session file');
    };

    const restoreArchived = async (row: SummaryRow): Promise<void> => {
      const res = await fetch(`${base}/api/home/sessions/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: row.key, sessionId: SESSION_ID, sourceId: row.sourceId }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok?: boolean; piFileRestored?: boolean };
      assert.equal(body.ok, true);
      assert.equal(body.piFileRestored, true);
      assert.equal(existsSync(file), true, 'archive restore recreates the Pi session file');
      const syncRes = await fetch(`${base}/api/pi/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'all' }),
      });
      assert.ok(syncRes.status === 200 || syncRes.status === 202);
    };

    const syncRes = await fetch(`${base}/api/pi/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'all' }),
    });
    assert.ok(syncRes.status === 200 || syncRes.status === 202);

    const activeRow = await waitForRow(
      'mixed active row',
      undefined,
      (row) => Boolean(row?.sourceId) && matchesFinalCost(row, 2),
    );
    near(Number(activeRow.cost?.amount), 2 * SINGLE_COST, 'initial mixed active row cost');
    assert.equal(activeRow.cost?.covered, 2);
    assert.equal(activeRow.cost?.count, 2);
    await waitForOverviewTotal('initial mixed overview total', 2 * SINGLE_COST);

    await deleteArchived(activeRow);

    const trashedRow = await waitForRow(
      'mixed trashed row',
      'trash',
      (row) => Boolean(row?.piFileArchived?.archiveName) && matchesFinalCost(row, 2),
    );
    near(Number(trashedRow.cost?.amount), 2 * SINGLE_COST, 'trashed mixed row cost');
    near(await listTotal('trash'), 2 * SINGLE_COST, 'trashed mixed list total');
    await waitForOverviewTotal('trashed mixed overview total', 2 * SINGLE_COST);

    await restoreArchived(trashedRow);

    let restoredRow = await waitForRow(
      'restored mixed active row',
      undefined,
      (row) => Boolean(row?.sourceId) && matchesFinalCost(row, 1),
    );
    near(Number(restoredRow.cost?.amount), 2 * SINGLE_COST, 'restored mixed active row cost');
    // The captured request record was permanently removed; only the rescanned Pi reply remains.
    assert.equal(restoredRow.requests, 1);
    assert.equal(restoredRow.cost?.covered, 2);
    assert.equal(restoredRow.cost?.count, 2);
    near(await listTotal(), 2 * SINGLE_COST, 'restored mixed list total');
    await waitForOverviewTotal('restored mixed overview total', 2 * SINGLE_COST);

    // Repeated archive delete/restore switches the trash/residual key to source:<id> with a
    // null source_id; the retained capture cost must still be attributed to the active row.
    for (const cycle of [2, 3]) {
      await deleteArchived(restoredRow);
      const trashedCycle = await waitForRow(
        `cycle ${cycle} trashed mixed row`,
        'trash',
        (row) => Boolean(row?.piFileArchived?.archiveName) && matchesFinalCost(row, 1),
      );
      near(
        Number(trashedCycle.cost?.amount),
        2 * SINGLE_COST,
        `cycle ${cycle} trashed mixed row cost`,
      );
      near(await listTotal('trash'), 2 * SINGLE_COST, `cycle ${cycle} trashed list total`);
      await waitForOverviewTotal(`cycle ${cycle} trashed overview total`, 2 * SINGLE_COST);

      await restoreArchived(trashedCycle);
      restoredRow = await waitForRow(
        `cycle ${cycle} restored mixed active row`,
        undefined,
        (row) => Boolean(row?.sourceId) && matchesFinalCost(row, 1),
      );
      near(
        Number(restoredRow.cost?.amount),
        2 * SINGLE_COST,
        `cycle ${cycle} restored mixed active row cost`,
      );
      assert.equal(restoredRow.requests, 1);
      assert.equal(restoredRow.cost?.covered, 2);
      assert.equal(restoredRow.cost?.count, 2);
      near(await listTotal(), 2 * SINGLE_COST, `cycle ${cycle} restored list total`);
      await waitForOverviewTotal(`cycle ${cycle} restored overview total`, 2 * SINGLE_COST);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
