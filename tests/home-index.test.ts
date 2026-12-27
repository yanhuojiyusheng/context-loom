import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { type HomeSessionSort, Storage } from '../src/storage.ts';
import { ContentStore } from '../src/storage-content.ts';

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

test('home titles recover old synthetic previews once and keep the result across writes and reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-home-titles-'));
  const path = join(dir, 'loom.sqlite');
  let store = new Storage(path);
  try {
    const wrappers =
      'The conversation history before this point was compacted into the following summary: old task';
    store.create({
      id: 'goal',
      sessionId: 'goal-session',
      createdAt: '2026-01-01',
      summary: { firstUser: wrappers },
      request: {
        messages: [
          { role: 'user', content: wrappers },
          {
            role: 'user',
            content:
              '[PI GOAL ACTIVE goalId=g]\n<untrusted_objective>\n在 /home/user/project 完成游戏原生 arm64 移植\n</untrusted_objective>',
          },
        ],
      },
    });
    store.create({
      id: 'real',
      sessionId: 'real-session',
      createdAt: '2026-01-01',
      summary: { firstUser: '优化上下文存储' },
      request: { messages: [{ role: 'user', content: '优化上下文存储' }] },
    });
    store.create({
      id: 'compacted',
      sessionId: 'real-session',
      createdAt: '2026-01-02',
      summary: { firstUser: wrappers },
      request: { messages: [{ role: 'user', content: wrappers }] },
    });
    store.create({
      id: 'unvisited',
      sessionId: 'unvisited',
      createdAt: '2025-01-01',
      summary: { firstUser: wrappers },
      request: { messages: [{ role: 'user', content: 'Do not read this unvisited history' }] },
    });
    const saved = store.get('goal');
    const originalRead = ContentStore.prototype.read;
    let initialReads = 0;
    ContentStore.prototype.read = function (id) {
      initialReads++;
      return originalRead.call(this, id);
    };
    try {
      store.homeSummaryPage(0, 2);
      drain(store);
      assert.equal(initialReads, 0, 'index rebuilding must use metadata only');
    } finally {
      ContentStore.prototype.read = originalRead;
    }
    store.homeSummaryPage(0, 2); // Only viewed rows are eligible for a bounded repair.
    drain(store);
    const rows = store.homeSummaryPage(0, 2).rows;
    assert.equal(
      rows.find((row) => row.sessionId === 'goal-session')?.firstUser,
      '完成游戏原生 arm64 移植',
    );
    assert.equal(rows.find((row) => row.sessionId === 'real-session')?.firstUser, '优化上下文存储');
    assert.deepEqual(store.get('goal'), saved);
    store.close();
    store = new Storage(path);
    store.create({
      id: 'later',
      sessionId: 'goal-session',
      createdAt: '2026-01-03',
      summary: { firstUser: wrappers },
      request: { messages: [{ role: 'user', content: 'a different later question' }] },
    });
    const original = ContentStore.prototype.read;
    let reads = 0;
    ContentStore.prototype.read = function (id) {
      reads++;
      return original.call(this, id);
    };
    try {
      drain(store);
      assert.equal(
        store.homeSummaryPage(0, 2).rows.find((row) => row.sessionId === 'goal-session')?.firstUser,
        '完成游戏原生 arm64 移植',
      );
      assert.equal(
        reads,
        0,
        'refreshing an already titled session must not reread any context body',
      );
    } finally {
      ContentStore.prototype.read = original;
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('old cached reminder titles are invalidated and resolved from the original request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-home-reminder-title-'));
  const path = join(dir, 'loom.sqlite');
  let store = new Storage(path);
  try {
    const hint = 'This is an efficiency nudge to compress early and keep context lean';
    const title = '目前本地分支的修改和远程重复了，你可以看看';
    store.create({
      id: 'original',
      sessionId: 'session',
      createdAt: '2026-01-01',
      summary: { firstUser: hint },
      request: {
        messages: [
          { role: 'user', content: hint },
          { role: 'user', content: title },
        ],
      },
    });
    const saved = store.get('original');
    drain(store);
    const db = new DatabaseSync(path);
    try {
      db.exec(
        "UPDATE home_session_rows SET summary=json_set(summary,'$.firstUser','This is an efficiency nudge to compress early','$.titleResolved',json('true'))",
      );
      db.exec(
        "UPDATE home_cache_state SET version=replace(version,'session-title-v4','session-title-v3')",
      );
    } finally {
      db.close();
    }
    store.close();
    store = new Storage(path);
    drain(store);
    store.homeSummaryPage(0, 1);
    drain(store);
    assert.equal(store.homeSummaryPage(0, 1).rows[0]?.firstUser, title);
    assert.deepEqual(store.get('original'), saved, 'repair must not modify original records');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('old cached subagent notices are repaired without changing the original records', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-home-notice-title-'));
  const path = join(dir, 'loom.sqlite');
  let store = new Storage(path);
  try {
    const notice = '<pi_subagents_notice type="subagent_control_notice" origin="…';
    const title = '目前有很多失败错误你分析一下原因';
    store.create({
      id: 'original',
      sessionId: 'session',
      createdAt: '2026-01-01',
      summary: { firstUser: notice },
      request: {
        messages: [
          { role: 'user', content: notice },
          { role: 'user', content: title },
        ],
      },
    });
    const saved = store.get('original');
    drain(store);
    const db = new DatabaseSync(path);
    try {
      db.prepare(
        "UPDATE home_session_rows SET summary=json_set(summary,'$.firstUser',?,'$.titleResolved',json('true'))",
      ).run(notice);
      db.exec(
        "UPDATE home_cache_state SET version=replace(version,'session-title-v4','session-title-v3')",
      );
    } finally {
      db.close();
    }
    store.close();
    store = new Storage(path);
    drain(store);
    store.homeSummaryPage(0, 1);
    drain(store);
    assert.equal(store.homeSummaryPage(0, 1).rows[0]?.firstUser, title);
    assert.deepEqual(store.get('original'), saved);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('visible title repairs run ahead of an existing metadata rebuild queue', () => {
  fixture((store) => {
    const wrappers =
      'The conversation history before this point was compacted into the following summary:';
    for (let n = 0; n < 8; n++)
      store.create({
        id: `queued-${n}`,
        sessionId: `queued-${n}`,
        createdAt: `2026-01-0${n + 1}`,
        summary: { firstUser: wrappers },
        request: { messages: [{ role: 'user', content: `Task ${n}` }] },
      });
    store.homeSummaryPage(0, 1);
    drain(store);
    for (let n = 0; n < 7; n++)
      store.create({
        id: `later-${n}`,
        sessionId: `queued-${n}`,
        createdAt: '2026-02-01',
        summary: { firstUser: wrappers },
        request: { messages: [] },
      });
    // Requeue the viewed session last, behind the older metadata updates.
    store.requestHomeTitles(['queued-7']);
    store.refreshHomeCache(1);
    const title = store
      .homeSummaryPage(0, 20)
      .rows.find((row) => row.sessionId === 'queued-7')?.firstUser;
    assert.equal(title, 'Task 7');
  });
});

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

test('home rows identify a temporary workspace from the Pi header rather than the filename', () => {
  fixture((store) => {
    const sources = [
      { id: 'temporary', path: '/sessions/arbitrary/session.jsonl', cwd: '/tmp/workspace' },
      { id: 'regular', path: '/sessions/--tmp-other--/session.jsonl', cwd: '/tmp-other' },
      { id: 'unknown', path: '/sessions/--tmp-legacy--/session.jsonl' },
    ];
    for (const { id, path, cwd } of sources) {
      store.putPiSource({
        id,
        path,
        sessionId: id,
        root: '/sessions',
        identity: id,
        status: 'available',
      });
      const generation = store.beginPiGeneration(id);
      store.commitPiBatch({
        sourceId: id,
        generation,
        expectedOffset: 0,
        offset: 1,
        entries: [],
        checkpoint: { hash: 'test', requestOnly: true, header: { type: 'session', id, cwd } },
      });
      store.activatePiGeneration(id, generation);
    }
    drain(store);
    const rows = store.homeSummaryPage(0, 20).rows;
    assert.equal(rows.length, 3);
    assert.equal(rows.find((row) => row.sessionId === 'temporary')?.source?.temporaryWorkspace, 1);
    assert.equal(rows.find((row) => row.sessionId === 'regular')?.source?.temporaryWorkspace, 0);
    assert.equal(rows.find((row) => row.sessionId === 'unknown')?.source?.temporaryWorkspace, 0);
    assert.deepEqual(
      store.listPiSources().map((source) => [source.id, source.temporaryWorkspace]),
      [
        ['regular', 0],
        ['temporary', 1],
        ['unknown', 0],
      ],
    );
  });
});

test('active and Loom trash rows keep independent visibility after new records arrive', () => {
  fixture((store) => {
    add(store, 'a', 1);
    drain(store);
    assert.equal(store.sessionRecordPage('a', 10).firstUser, 'Title a');
    store.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    add(store, 'a', 2);
    drain(store);
    assert.equal(store.sessionRecordPage('a', 10).firstUser, 'Title a');
    const active = store.homeSummaryPage(0, 20);
    assert.equal(active.total, 1);
    assert.equal(active.rows[0]?.key, 'session:a');
    assert.equal(active.rows[0]?.requests, 1);
    assert.equal(active.rows[0]?.loomDeleted, undefined);
    const trash = store.homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash');
    assert.equal(trash.total, 1);
    assert.equal(trash.rows[0]?.key, 'session:a');
    assert.equal(trash.rows[0]?.trashKind, 'loom');
    assert.equal(trash.rows[0]?.requests, 1);
    assert.equal(store.restoreTrashedSession('session:a'), true);
    drain(store);
    assert.equal(store.homeSummaryPage(0, 20).rows[0]?.requests, 2);
    assert.equal(store.homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash').total, 0);
    assert.equal(store.sessionRecordPage('a', 10).firstUser, 'Title a');
  });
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

test('deleting captured requests keeps remaining conflicting Pi sources active', () => {
  fixture((store) => {
    add(store, 'a', 1);
    const source = (id: string) =>
      store.putPiSource({
        id,
        sessionId: 'a',
        path: `/${id}`,
        root: '/',
        identity: id,
        status: 'available',
      });
    source('one');
    source('two');
    drain(store);
    assert.equal(store.homeSummaryPage(0, 20).total, 3);
    store.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain(store);
    assert.deepEqual(
      store
        .homeSummaryPage(0, 20)
        .rows.map((row) => row.key)
        .sort(),
      ['source:one', 'source:two'],
    );
    store.deleteHomeSessions([{ sessionId: 'a', sourceId: 'one', key: 'source:one' }]);
    drain(store);
    const active = store.homeSummaryPage(0, 20);
    assert.equal(active.total, 1);
    assert.equal(active.rows[0]?.key, 'session:a');
    assert.equal(active.rows[0]?.sourceId, 'two');
    assert.equal(active.rows[0]?.loomDeleted, undefined);
    const trash = store.homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash');
    const byKey = new Map(trash.rows.map((row) => [row.key, row]));
    assert.equal(byKey.get('captured:a')?.trashKind, 'loom');
    assert.equal(byKey.get('captured:a')?.requests, 1);
    assert.equal(byKey.get('source:one')?.trashKind, 'pi');
    const blockedPurge = store.purgeTrashedSessions([{ sessionId: 'a', key: 'captured:a' }]);
    drain(store);
    assert.deepEqual(blockedPurge.blocked, ['a']);
    assert.deepEqual(blockedPurge.activeBlocked, ['a']);
    assert.deepEqual(blockedPurge.purged, []);
    const afterPurge = store.homeSummaryPage(0, 20);
    assert.equal(afterPurge.total, 1);
    assert.equal(afterPurge.rows[0]?.sourceId, 'two');
    assert.equal(store.list(['a']).length, 1);
  });
});

test('purging captured trash without active Pi sources removes records', () => {
  fixture((store) => {
    add(store, 'a', 1);
    for (const id of ['one', 'two']) {
      store.putPiSource({
        id,
        sessionId: 'a',
        path: `/${id}`,
        root: '/',
        identity: id,
        status: 'available',
      });
    }
    drain(store);
    store.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    store.deleteHomeSessions([{ sessionId: 'a', sourceId: 'one', key: 'source:one' }]);
    store.deleteHomeSessions([{ sessionId: 'a', sourceId: 'two', key: 'session:a' }]);
    drain(store);
    const purged = store.purgeTrashedSessions([{ sessionId: 'a', key: 'captured:a' }]);
    drain(store);
    assert.deepEqual(purged.purged, ['captured:a']);
    assert.deepEqual(purged.blocked, []);
    assert.equal(store.list(['a']).length, 0);
  });
});

test('captured trash keeps overview cost totals stable across source deletion and restore', () => {
  fixture((store) => {
    const summed = () => {
      const totals = store.listSessionCostTotals();
      return {
        count: totals.reduce((n, item) => n + item.count, 0),
        totalCount: totals.reduce((n, item) => n + item.totalCount, 0),
        inputTokens: totals.reduce((n, item) => n + item.inputTokens, 0),
        amount: totals.reduce((n, item) => n + item.amount, 0),
      };
    };
    add(store, 'a', 1);
    for (const id of ['one', 'two']) {
      store.putPiSource({
        id,
        sessionId: 'a',
        path: `/${id}`,
        root: '/',
        identity: id,
        status: 'available',
      });
    }
    drain(store);
    const before = summed();
    assert.equal(before.count, 1);
    store.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain(store);
    assert.deepEqual(summed(), before);
    store.deleteHomeSessions([{ sessionId: 'a', sourceId: 'one', key: 'source:one' }]);
    store.deleteHomeSessions([{ sessionId: 'a', sourceId: 'two', key: 'session:a' }]);
    drain(store);
    assert.deepEqual(summed(), before);
    assert.equal(store.restoreTrashedSession('captured:a'), true);
    drain(store);
    assert.deepEqual(summed(), before);
    for (const row of store.homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash').rows) {
      if (row.trashKind === 'pi') store.purgeTrashedSessions([{ sessionId: 'a', key: row.key }]);
    }
    drain(store);
    assert.deepEqual(summed(), before);
    assert.equal(store.list(['a']).length, 1);
  });
});

test('captured trash plus one remaining Pi source keeps both costs in overview totals', () => {
  fixture((store) => {
    const timestamp = '2026-11-14T00:00:00.000Z';
    const addPi = (id: string, input: number) => {
      store.putPiSource({
        id,
        sessionId: 'a',
        path: `/${id}`,
        root: '/',
        identity: id,
        status: 'available',
      });
      store.commitPiBatch({
        sourceId: id,
        generation: 0,
        expectedOffset: 0,
        offset: 1,
        entries: [
          {
            id: `entry-${id}`,
            parentId: null,
            type: 'message',
            timestamp,
            offset: 0,
            raw: {
              type: 'message',
              message: {
                role: 'assistant',
                model: 'workbuddy/deepseek-v4.1-flash',
                usage: { input, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
            },
          },
        ],
      });
    };
    add(store, 'a', 1);
    addPi('one', 1_000_000);
    addPi('two', 2_000_000);
    drain(store);
    const amount = () => store.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0);
    const before = amount();
    assert.ok(before > 0);
    store.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain(store);
    assert.ok(Math.abs(amount() - before) < 1e-9);
    store.deleteHomeSessions([{ sessionId: 'a', sourceId: 'one', key: 'source:one' }]);
    drain(store);
    assert.equal(store.list(['a']).length, 1);
    assert.ok(Math.abs(amount() - before) < 1e-9);
  });
});

test('expired trash purge skips blocked rows and reaches later entries', () => {
  fixture((store, path) => {
    for (const session of ['a', 'b']) {
      add(store, session, 1);
      for (const suffix of ['one', 'two']) {
        store.putPiSource({
          id: `source-${session}-${suffix}`,
          sessionId: session,
          path: `/${session}-${suffix}`,
          root: '/',
          identity: `${session}-${suffix}`,
          status: 'available',
        });
      }
      store.deleteHomeSessions([{ sessionId: session, key: `session:${session}` }]);
    }
    add(store, 'c', 1);
    store.deleteHomeSessions([{ sessionId: 'c', key: 'session:c' }]);
    drain(store);
    const db = new DatabaseSync(path);
    try {
      db.prepare('UPDATE session_trash SET expires_at = ?').run('2026-01-01T00:00:00.000Z');
    } finally {
      db.close();
    }
    const result = store.purgeExpiredTrash('2030-01-01T00:00:00.000Z', 2);
    drain(store);
    assert.equal(result.purged, 1);
    assert.equal(result.remaining, 2);
    assert.equal(store.list(['c']).length, 0);
    assert.equal(store.list(['a']).length, 1);
    assert.equal(store.list(['b']).length, 1);
  });
});

test('deleting the last Pi source preserves records held by captured trash', () => {
  fixture((store) => {
    add(store, 'a', 1);
    const source = (id: string) =>
      store.putPiSource({
        id,
        sessionId: 'a',
        path: `/${id}`,
        root: '/',
        identity: id,
        status: 'available',
      });
    source('one');
    source('two');
    drain(store);
    store.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    store.deleteHomeSessions([{ sessionId: 'a', sourceId: 'one', key: 'source:one' }]);
    drain(store);
    const active = store.homeSummaryPage(0, 20);
    assert.equal(active.rows[0]?.key, 'session:a');
    assert.equal(active.rows[0]?.sourceId, 'two');
    store.deleteHomeSessions([{ sessionId: 'a', sourceId: 'two', key: 'session:a' }]);
    drain(store);
    assert.equal(store.list(['a']).length, 1);
    assert.equal(store.restoreTrashedSession('captured:a'), true);
    drain(store);
    const restored = store.homeSummaryPage(0, 20);
    assert.equal(restored.rows.find((row) => row.key === 'session:a')?.requests, 1);
    assert.equal(store.list(['a']).length, 1);
  });
});

test('batch deleting a conflict session keeps captured records regardless of target order', () => {
  for (const sourceFirst of [true, false]) {
    fixture((store) => {
      add(store, 'a', 1);
      for (const id of ['one', 'two']) {
        store.putPiSource({
          id,
          sessionId: 'a',
          path: `/${id}`,
          root: '/',
          identity: id,
          status: 'available',
        });
      }
      drain(store);
      const targets = [
        { sessionId: 'a', sourceId: 'one', key: 'source:one' },
        { sessionId: 'a', sourceId: 'two', key: 'source:two' },
        { sessionId: 'a', key: 'session:a' },
      ];
      store.deleteHomeSessions(sourceFirst ? targets : [...targets].reverse());
      drain(store);
      const trashKeys = store
        .homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash')
        .rows.map((row) => row.key)
        .sort();
      assert.deepEqual(trashKeys, ['captured:a', 'source:one', 'source:two']);
      assert.equal(store.list(['a']).length, 1);
      assert.equal(store.restoreTrashedSession('captured:a'), true);
      drain(store);
      assert.equal(
        store.homeSummaryPage(0, 20).rows.find((row) => row.key === 'session:a')?.requests,
        1,
      );
      assert.equal(store.list(['a']).length, 1);
    });
  }
});

test('restoring captured trash disambiguates colliding pi keys and allows re-delete', () => {
  fixture((store) => {
    add(store, 'a', 1);
    const source = (id: string) =>
      store.putPiSource({
        id,
        sessionId: 'a',
        path: `/${id}`,
        root: '/',
        identity: id,
        status: 'available',
      });
    source('one');
    source('two');
    drain(store);
    store.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    store.deleteHomeSessions([{ sessionId: 'a', sourceId: 'one', key: 'source:one' }]);
    store.deleteHomeSessions([{ sessionId: 'a', sourceId: 'two', key: 'session:a' }]);
    drain(store);
    assert.equal(store.restoreTrashedSession('captured:a'), true);
    drain(store);
    const trashKeys = store
      .homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash')
      .rows.map((row) => row.key)
      .sort();
    assert.deepEqual(trashKeys, ['source:one', 'source:two']);
    assert.equal(store.homeSummaryPage(0, 20).rows[0]?.key, 'session:a');
    assert.equal(
      store.homeSessionPage(0, 20).rows.some((row) => row.sessionId === 'a'),
      true,
    );
    const deleted = store.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    assert.deepEqual(deleted.deleted, ['a']);
    drain(store);
    assert.equal(
      store.homeSessionPage(0, 20).rows.some((row) => row.sessionId === 'a'),
      false,
    );
    assert.deepEqual(
      store
        .homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash')
        .rows.map((row) => row.key)
        .sort(),
      ['session:a', 'source:one', 'source:two'],
    );
    assert.equal(store.restoreTrashedSession('session:a'), true);
    drain(store);
    assert.equal(
      store.homeSessionPage(0, 20).rows.some((row) => row.sessionId === 'a'),
      true,
    );
  });
});

test('non-summary home pages order and count post-snapshot captures instead of whole trashed sessions', () => {
  fixture((store) => {
    const record = (id: string, sessionId: string, createdAt: string, promptTokens: number) => {
      store.create({
        id,
        sessionId,
        createdAt,
        request: { messages: [{ role: 'user', content: `Title ${sessionId}` }] },
        summary: { firstUser: `Title ${sessionId}`, model: 'route' },
      });
      const usage = {
        prompt_tokens: promptTokens,
        completion_tokens: 0,
        prompt_tokens_details: { cached_tokens: 0 },
      };
      store.complete(id, {
        status: 'complete',
        rawResponse: 'raw',
        response: {
          model: 'deepseek-flash',
          usage,
          messages: [{ role: 'assistant', content: 'response' }],
        },
        summary: { responseModel: 'deepseek-flash', usage, complete: true },
      });
    };
    record('s-old', 's', '2026-11-15T00:00:00.000Z', 10_000);
    for (const id of ['one', 'two'])
      store.putPiSource({
        id,
        sessionId: 's',
        path: `/${id}`,
        root: '/',
        identity: id,
        status: 'available',
      });
    drain(store);
    store.deleteHomeSessions([{ sessionId: 's', key: 'session:s' }]);
    store.deleteHomeSessions([{ sessionId: 's', sourceId: 'one', key: 'source:one' }]);
    drain(store);
    record('s-new-1', 's', '2026-11-17T00:00:00.000Z', 100);
    record('s-new-2', 's', '2026-11-18T00:00:00.000Z', 104);
    record('other-1', 'other', '2026-11-16T00:00:00.000Z', 500);
    drain(store);
    const expected: Record<string, string[]> = {
      updated: ['s', 'other'],
      requests: ['s', 'other'],
      tokens: ['other', 's'],
    };
    for (const sort of ['updated', 'requests', 'tokens'] as const) {
      assert.deepEqual(
        store.homeSummaryPage(0, 20, sort, 'desc').rows.map((row) => row.sessionId),
        expected[sort],
        `summary ${sort}`,
      );
      const page = store.homeSessionPage(0, 20, sort, 'desc');
      assert.deepEqual(
        page.rows.map((row) => row.sessionId),
        expected[sort],
        `plain ${sort}`,
      );
      assert.equal(page.total, 2);
    }
    const plainUpdated = store.homeSessionPage(0, 20, 'updated', 'desc');
    assert.equal(plainUpdated.rows[0]?.updated, '2026-11-18T00:00:00.000Z');
  });
});

test('non-summary home model sorting ignores captured-trash records', () => {
  fixture((store) => {
    const record = (
      id: string,
      sessionId: string,
      createdAt: string,
      model: string,
      responseModel?: string,
    ) => {
      store.create({
        id,
        sessionId,
        createdAt,
        request: { messages: [{ role: 'user', content: `Title ${sessionId}` }] },
        summary: { firstUser: `Title ${sessionId}`, model },
      });
      store.complete(id, {
        status: 'complete',
        rawResponse: 'raw',
        response: {
          model: responseModel ?? model,
          messages: [{ role: 'assistant', content: 'response' }],
        },
        summary: {
          ...(responseModel ? { responseModel } : {}),
          complete: true,
        },
      });
    };
    record('s-old', 's', '2026-11-15T00:00:00.000Z', 'alpha-old', 'alpha-old');
    for (const id of ['one', 'two'])
      store.putPiSource({
        id,
        sessionId: 's',
        path: `/${id}`,
        root: '/',
        identity: id,
        status: 'available',
      });
    drain(store);
    store.deleteHomeSessions([{ sessionId: 's', key: 'session:s' }]);
    store.deleteHomeSessions([{ sessionId: 's', sourceId: 'one', key: 'source:one' }]);
    drain(store);
    record('s-new', 's', '2026-11-17T00:00:00.000Z', 'zeta-new');
    record('other-1', 'other', '2026-11-16T00:00:00.000Z', 'middle', 'middle');
    drain(store);
    const keyOf = (row: { sessionId: string; sourceId: string | null; conflict: number }) =>
      row.conflict === 1 ? `source:${String(row.sourceId)}` : `session:${row.sessionId}`;
    for (const direction of ['desc', 'asc'] as const) {
      const summary = store.homeSummaryPage(0, 20, 'model', direction).rows.map((row) => row.key);
      const plain = store.homeSessionPage(0, 20, 'model', direction).rows.map(keyOf);
      assert.deepEqual(plain, summary, `plain model ${direction}`);
    }
  });
});

test('non-summary home cost fallback ignores captured-trash records', () => {
  const timestamp = '2026-11-01T00:00:00Z';
  const model = 'workbuddy/deepseek-v4.1-flash';
  const usage = (tokens: number) => ({
    prompt_tokens: tokens,
    completion_tokens: 0,
    prompt_tokens_details: { cached_tokens: 0 },
  });
  const raw = {
    type: 'message',
    message: {
      role: 'assistant',
      model,
      usage: {
        input: 1_000_000,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1_000_000,
      },
    },
  };
  const capture = (
    store: Storage,
    id: string,
    sessionId: string,
    createdAt: string,
    tokens: number,
  ) => {
    const recordUsage = usage(tokens);
    store.create({
      id,
      sessionId,
      createdAt,
      request: { messages: [{ role: 'user', content: id }] },
      summary: { firstUser: id, model },
    });
    store.complete(id, {
      status: 'complete',
      rawResponse: 'raw',
      response: { model, usage: recordUsage, messages: [{ role: 'assistant', content: 'reply' }] },
      summary: { responseModel: model, usage: recordUsage, complete: true },
    });
  };
  const source = (store: Storage, id: string, sessionId: string) => {
    store.putPiSource({
      id,
      sessionId,
      path: `/${id}`,
      root: '/',
      identity: id,
      status: 'available',
    });
    store.commitPiBatch({
      sourceId: id,
      generation: 0,
      expectedOffset: 0,
      offset: 1,
      entries: [{ id: `e-${id}`, parentId: null, type: 'message', timestamp, offset: 0, raw }],
    });
  };
  const keyOf = (row: { sessionId: string; sourceId: string | null; conflict: number }) =>
    row.conflict === 1 ? `source:${String(row.sourceId)}` : `session:${row.sessionId}`;
  // Multi-source session row (sourceId=null) and single-source session row (sourceId!=null)
  // both fall back to snapshot cost when the cached totals row is absent.
  fixture((store) => {
    capture(store, 'm-old', 'm', timestamp, 1_000_000);
    source(store, 'm-one', 'm');
    source(store, 'm-two', 'm');
    drain(store);
    store.deleteHomeSessions([{ sessionId: 'm', key: 'session:m' }]);
    drain(store);
    capture(store, 'm-new', 'm', '2026-11-02T00:00:00Z', 1_000_000);
    capture(store, 'z-multi', 'z-multi', '2026-11-02T00:00:00Z', 1_500_000);
    drain(store);
    for (const direction of ['desc', 'asc'] as const) {
      const summary = store.homeSummaryPage(0, 20, 'cost', direction).rows.map((row) => row.key);
      const plain = store.homeSessionPage(0, 20, 'cost', direction).rows.map(keyOf);
      assert.deepEqual(plain, summary, `multi-source plain cost ${direction}`);
    }
  });
  fixture((store) => {
    capture(store, 's-old', 's', timestamp, 1_000_000);
    source(store, 's-one', 's');
    source(store, 's-two', 's');
    drain(store);
    store.deleteHomeSessions([{ sessionId: 's', key: 'session:s' }]);
    drain(store);
    capture(store, 's-new', 's', '2026-11-02T00:00:00Z', 1_000_000);
    store.deleteHomeSessions([{ sessionId: 's', sourceId: 's-one', key: 'source:s-one' }]);
    capture(store, 'z-single', 'z-single', '2026-11-02T00:00:00Z', 2_500_000);
    drain(store);
    for (const direction of ['desc', 'asc'] as const) {
      const summary = store.homeSummaryPage(0, 20, 'cost', direction).rows.map((row) => row.key);
      const plain = store.homeSessionPage(0, 20, 'cost', direction).rows.map(keyOf);
      assert.deepEqual(plain, summary, `single-source plain cost ${direction}`);
    }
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

test('homeSummaryPage availableAgents lists only agent categories present in the database per view', () => {
  fixture((store) => {
    drain(store);
    assert.deepEqual(store.homeSummaryPage(0, 20).availableAgents, []);

    const finish = (id: string, model: string) =>
      store.complete(id, {
        status: 'complete',
        rawResponse: 'raw',
        response: { model, messages: [{ role: 'assistant', content: 'ok' }] },
        summary: { responseModel: model, complete: true },
      });
    store.create({
      id: 'dsh-1',
      sessionId: 'sess-dsh',
      createdAt: '2026-12-27T01:00:00Z',
      request: { messages: [{ role: 'user', content: 'Shared Title' }] },
      summary: { client: 'dsh', firstUser: 'Shared Title', model: 'deepseek-chat' },
    });
    finish('dsh-1', 'deepseek-chat');
    store.putPiSource({
      id: 'pi-src-1',
      sessionId: 'sess-pi',
      path: '/pi/sess-pi.jsonl',
      root: '/pi',
      identity: 'pi-id-1',
      status: 'available',
    });
    store.create({
      id: 'pi-1',
      sessionId: 'sess-pi',
      createdAt: '2026-12-27T01:30:00Z',
      request: { messages: [{ role: 'user', content: 'Shared Title' }] },
      summary: { firstUser: 'Shared Title', model: 'claude-sonnet-4-6' },
    });
    finish('pi-1', 'claude-sonnet-4-6');
    store.create({
      id: 'codex-1',
      sessionId: 'sess-codex',
      createdAt: '2026-12-27T02:00:00Z',
      request: { messages: [{ role: 'user', content: 'Codex Task' }] },
      summary: { client: 'codex', firstUser: 'Codex Task', model: 'gpt-5.3-codex' },
    });
    finish('codex-1', 'gpt-5.3-codex');
    drain(store);

    // Fast path, agent-filtered path, and duplicate-group path all report the view's present agents.
    assert.deepEqual(store.homeSummaryPage(0, 20).availableAgents, ['pi', 'dsh', 'codex']);
    assert.deepEqual(
      store.homeSummaryPage(0, 20, 'updated', 'desc', '', 'active', '', '', '', '', 'dsh')
        .availableAgents,
      ['pi', 'dsh', 'codex'],
    );
    assert.deepEqual(
      store.homeSummaryPage(0, 20, 'updated', 'desc', '', 'active', '', '', '', 'duplicates')
        .availableAgents,
      ['pi', 'dsh', 'codex'],
    );
    assert.deepEqual(
      store.homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash').availableAgents,
      [],
    );

    // Moving the Codex session to Trash updates both active and trash agent lists.
    store.deleteHomeSessions([{ sessionId: 'sess-codex', key: 'session:sess-codex' }]);
    drain(store);
    assert.deepEqual(store.homeSummaryPage(0, 20).availableAgents, ['pi', 'dsh']);
    assert.deepEqual(store.homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash').availableAgents, [
      'codex',
    ]);
  });
});
