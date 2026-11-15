import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { type HomeSessionSort, Storage } from '../src/storage.ts';

function fixture(run: (store: Storage, path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'loom-home-index-'));
  const path = join(dir, 'loom.sqlite');
  const store = new Storage(path);
  try {
    run(store, path);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
function add(store: Storage, session: string, n: number, model = 'deepseek-flash') {
  const id = `${session}-${n}`;
  store.create({
    id,
    sessionId: session,
    createdAt: `2026-11-14T00:00:${String(n).padStart(2, '0')}Z`,
    request: { messages: [{ role: 'user', content: 'keep the original' }] },
    summary: { firstUser: `Title ${session}`, model: 'route' },
  });
  store.complete(id, {
    status: 'complete',
    rawResponse: 'original raw',
    response: {
      model,
      usage: {
        prompt_tokens: 100,
        completion_tokens: n,
        prompt_tokens_details: { cached_tokens: 80 },
      },
      messages: [{ role: 'assistant', content: 'response' }],
    },
    summary: {
      responseModel: model,
      usage: {
        prompt_tokens: 100,
        completion_tokens: n,
        prompt_tokens_details: { cached_tokens: 80 },
      },
      complete: true,
    },
  });
  return id;
}
function drain(store: Storage) {
  for (let i = 0; i < 100; i++) if (!store.refreshHomeCache(10).pending) return;
  assert.fail('home cache did not drain');
}

test('home rankings persist compact rows and use an index for all ten orderings', () => {
  fixture((store, path) => {
    add(store, 'b', 1, 'deepseek-flash');
    add(store, 'a', 2, 'deepseek-chat');
    add(store, 'a', 3, 'deepseek-chat');
    store.create({
      id: 'unknown',
      sessionId: 'z',
      createdAt: '2026-11-01',
      request: {},
      summary: {},
    });
    store.homeSummaryPage(0, 20);
    drain(store);
    const page = store.homeSummaryPage(0, 1, 'requests', 'desc');
    assert.equal(page.total, 3);
    assert.equal(page.rows.length, 1);
    assert.equal(page.rows[0]?.sessionId, 'a');
    assert.equal(page.rows[0]?.requests, 2);
    assert.equal(page.rows[0]?.model, 'deepseek-chat');
    assert.equal(page.rows[0]?.tokens, 205);
    assert.ok(!JSON.stringify(page).includes('keep the original'));
    assert.equal(store.homeSummaryPage(1, 1, 'requests', 'desc').rows[0]?.sessionId, 'b');
    assert.equal(store.homeSummaryPage(0, 10, 'cost', 'asc').rows.at(-1)?.sessionId, 'z');
    const db = new DatabaseSync(path);
    try {
      for (const field of ['updated', 'requests', 'tokens', 'cost', 'model'] as HomeSessionSort[]) {
        for (const dir of ['asc', 'desc'] as const) {
          const column = field === 'cost' ? 'amount' : field;
          const plan = db
            .prepare(`EXPLAIN QUERY PLAN SELECT summary FROM home_session_rows
            ORDER BY (${column} IS NULL), ${column} ${dir}, updated DESC, key LIMIT 20`)
            .all();
          assert.ok(
            plan.some((row) => String(row.detail).includes(`home_rank_${field}_${dir}`)),
            JSON.stringify(plan),
          );
          assert.ok(
            !plan.some((row) => String(row.detail).includes('TEMP B-TREE')),
            JSON.stringify(plan),
          );
        }
      }
      assert.equal(Number(db.prepare('PRAGMA user_version').get()?.user_version), 12);
    } finally {
      db.close();
    }
  });
});

test('home cache refresh touches dirty sessions only and never loses a completion or deletion', () => {
  fixture((store) => {
    store.homeSummaryPage(0, 20);
    const a = add(store, 'a', 1);
    add(store, 'b', 2);
    drain(store);
    const saved = store.get(a);
    const original = store.list.bind(store);
    const loaded: string[][] = [];
    store.list = (sessions, persist, limit) => {
      if (sessions) loaded.push(sessions);
      return original(sessions, persist, limit);
    };
    add(store, 'a', 4);
    drain(store);
    assert.ok(loaded.length > 0);
    assert.ok(loaded.every((ids) => ids.length === 1 && ids[0] === 'a'));
    assert.equal(store.homeSummaryPage(0, 20, 'requests').rows[0]?.requests, 2);
    assert.deepEqual(store.get(a), saved);
    store.delete(a);
    drain(store);
    assert.equal(
      store.homeSummaryPage(0, 20).rows.find((row) => row.sessionId === 'a')?.requests,
      1,
    );
    store.delete('a-4');
    drain(store);
    assert.equal(store.homeSummaryPage(0, 20).total, 1);
  });
});

test('a warmed ranking survives reopening and a new write marks only its session stale', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-home-reopen-'));
  const path = join(dir, 'loom.sqlite');
  let store = new Storage(path);
  try {
    add(store, 'a', 1);
    store.homeSummaryPage(0, 20);
    drain(store);
    const before = store.homeSummaryPage(0, 20);
    store.close();
    store = new Storage(path);
    assert.deepEqual(store.homeSummaryPage(0, 20).rows, before.rows);
    assert.equal(store.refreshHomeCache(10).updated, 0);
    const revision = store.sessionRecordPage('a', 100).revision;
    assert.equal(store.sessionRecordPage('a', 100, revision).unchanged, true);
    add(store, 'a', 2);
    assert.notEqual(store.sessionRecordPage('a', 100, revision).revision, revision);
    assert.equal(store.homeSummaryPage(0, 20).stale, true);
    drain(store);
    assert.equal(store.homeSummaryPage(0, 20).rows[0]?.requests, 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hidden sessions and conflicting Pi sources retain their original row semantics', () => {
  fixture((store) => {
    add(store, 'a', 1);
    const source = (id: string) =>
      store.putPiSource({
        id,
        sessionId: 'a',
        path: `/${id}`,
        root: '/',
        identity: id,
        status: 'ready',
      });
    source('one');
    store.homeSummaryPage(0, 20);
    drain(store);
    assert.equal(store.homeSummaryPage(0, 20).total, 1);
    store.hidePiSession('a');
    drain(store);
    assert.equal(store.homeSummaryPage(0, 20).total, 0);
    store.restorePiSession('a');
    drain(store);
    assert.equal(store.homeSummaryPage(0, 20).total, 1);
    source('two');
    drain(store);
    const page = store.homeSummaryPage(0, 20);
    assert.equal(page.total, 3);
    assert.equal(page.rows.filter((row) => row.conflict).length, 2);
  });
});

test('session summary pages are bounded and preserve old full-list reads', () => {
  fixture((store) => {
    for (let n = 0; n < 8; n++) add(store, 'a', n);
    const page = store.sessionRecordPage('a', 3);
    assert.equal(page.records.length, 3);
    assert.equal(page.total, 8);
    assert.equal(page.limited, true);
    assert.equal(page.records[0]?.id, 'a-7');
    assert.equal(store.sessionRecordPage('a', 0).records.length, 8);
    assert.equal(store.list(['a']).length, 8);
  });
});

test('the last good overview remains available after writes, deletes, and restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-home-overview-'));
  const path = join(dir, 'loom.sqlite');
  let store = new Storage(path);
  try {
    add(store, 'a', 1);
    const totals = store.listSessionCostTotals();
    assert.ok(store.homeOverviewSnapshot().generatedAt);
    add(store, 'a', 2);
    store.delete('a-1');
    assert.deepEqual(store.homeOverviewSnapshot().totals, totals);
    assert.equal(store.homeOverviewSnapshot().stale, true);
    store.close();
    store = new Storage(path);
    assert.deepEqual(store.homeOverviewSnapshot().totals, totals);
    assert.equal(store.homeOverviewSnapshot().stale, true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
