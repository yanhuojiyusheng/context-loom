import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { costCacheVersion } from '../src/cost.ts';
import { parsePiHistory } from '../src/pi-history.ts';
import { reconstructPiRequests } from '../src/pi-reconstructed.ts';
import { Storage } from '../src/storage.ts';

/** Counts capture reads (the joined records query) without changing what the query returns. */
function countCaptureReads(storage: Storage): { count: () => number; reset: () => void } {
  const internal = storage as unknown as { db: DatabaseSync };
  const original = internal.db.prepare.bind(internal.db);
  let reads = 0;
  internal.db.prepare = ((sql: string) => {
    const statement = original(sql);
    if (!sql.includes('FROM records r LEFT JOIN request_costs')) return statement;
    return new Proxy(statement, {
      get(target, key) {
        if (key === 'all')
          return (...args: Parameters<typeof statement.all>) => {
            reads++;
            return statement.all(...args);
          };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }) as typeof internal.db.prepare;
  return {
    count: () => reads,
    reset: () => {
      reads = 0;
    },
  };
}

test('a previously unavailable 2027 DeepSeek cost is recomputed after the calendar update', () => {
  const storage = new Storage(':memory:');
  try {
    storage.create({ id: 'r2027', sessionId: 's', createdAt: '2027-11-01T01:00:00Z', request: {} });
    storage.complete('r2027', {
      status: 'complete',
      response: {
        model: 'deepseek-flash',
        usage: {
          prompt_tokens: 1_000_000,
          completion_tokens: 0,
          prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        },
      },
      rawResponse: '',
    });
    const { db } = storage as unknown as { db: DatabaseSync };
    const oldVersion = costCacheVersion.replace(
      'deepseek-calendar-2026-2027-v2',
      'deepseek-calendar-2026-v1',
    );
    assert.notEqual(oldVersion, costCacheVersion);
    db.prepare('INSERT INTO request_cost_unavailable (record_id, version) VALUES (?, ?)').run(
      'r2027',
      oldVersion,
    );
    const totals = storage.listSessionCostTotals();
    assert.equal(
      totals.reduce((sum, item) => sum + item.covered, 0),
      1,
    );
    assert.equal(
      totals.reduce((sum, item) => sum + item.amount, 0),
      0.3,
    );
  } finally {
    storage.close();
  }
});

test('old unavailable DeepSeek costs are recalculated from actual model projections without rewriting requests', () => {
  const storage = new Storage(':memory:');
  try {
    storage.create({
      id: 'opendesign',
      sessionId: 's',
      createdAt: '2026-11-14T11:48:34.553Z',
      request: { model: 'group/submit', messages: [{ role: 'user', content: 'hello' }] },
    });
    storage.complete('opendesign', {
      status: 'complete',
      response: {
        model: 'opendesign/deepseek-v4.1-flash',
        usage: {
          prompt_tokens: 203530,
          completion_tokens: 2454,
          prompt_tokens_details: { cached_tokens: 201856 },
        },
      },
      rawResponse: 'original upstream response',
    });
    const before = storage.get('opendesign');
    const { db } = storage as unknown as { db: DatabaseSync };
    const oldVersion = costCacheVersion.replace(':deepseek-cache-write-v1', '');
    assert.notEqual(oldVersion, costCacheVersion);
    db.prepare('INSERT INTO request_cost_unavailable(record_id,version) VALUES (?,?)').run(
      'opendesign',
      oldVersion,
    );
    const rows = storage.list(['s']);
    const cost = rows[0]?.summary.cost as { amount: number } | undefined;
    assert.ok(cost);
    assert.ok(Math.abs(cost.amount - 0.002329068) < 1e-12);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_costs').get()?.n, 0);
    const totals = storage.listSessionCostTotals();
    assert.equal(
      totals.reduce((sum, item) => sum + item.covered, 0),
      1,
    );
    assert.ok(Math.abs(totals.reduce((sum, item) => sum + item.amount, 0) - 0.002329068) < 1e-12);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM request_costs').get()?.n, 1);
    assert.deepEqual(storage.get('opendesign'), before);
    assert.deepEqual(storage.lastSessionCostTotals(), totals);
  } finally {
    storage.close();
  }
});

test('home sorting can use an assistant-only index for history timestamps', () => {
  const storage = new Storage(':memory:');
  try {
    const { db } = storage as unknown as { db: DatabaseSync };
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN SELECT MAX(timestamp) FROM pi_entries
      WHERE source_id = ? AND generation = ? AND type = 'message'
      AND role = 'assistant'`)
      .all('source', 0);
    assert(plan.some((row) => String(row.detail).includes('pi_entries_assistant_timestamp')));
  } finally {
    storage.close();
  }
});

test('failed session hide preserves the completed overview snapshot', () => {
  const storage = new Storage(':memory:');
  try {
    const totals = storage.listSessionCostTotals();
    assert.deepEqual(storage.lastSessionCostTotals(), totals);
    const { db } = storage as unknown as { db: DatabaseSync };
    db.exec(`CREATE TRIGGER fail_hide BEFORE INSERT ON pi_hidden
      BEGIN SELECT RAISE(ABORT, 'hide failed'); END`);
    assert.throws(() => storage.hidePiSession('session'), /hide failed/);
    assert.deepEqual(storage.lastSessionCostTotals(), totals);
    assert.deepEqual(storage.listHiddenPiSessions(), []);
  } finally {
    storage.close();
  }
});

test('refused cleanup of an ambiguous source preserves the overview snapshot', () => {
  const storage = new Storage(':memory:');
  try {
    for (const id of ['a', 'b']) {
      storage.putPiSource({
        id,
        sessionId: 'shared',
        path: `/${id}`,
        root: '/',
        identity: id,
        status: 'missing',
      });
    }
    const totals = storage.listSessionCostTotals();
    assert.deepEqual(storage.lastSessionCostTotals(), totals);
    assert.equal(storage.cleanupMissingPiSource('a', 'a', 0), false);
    assert.deepEqual(storage.lastSessionCostTotals(), totals);
  } finally {
    storage.close();
  }
});

test('persists the last completed overview across storage restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-overview-snapshot-'));
  const path = join(dir, 'db.sqlite');
  let storage = new Storage(path);
  try {
    assert.equal(storage.lastSessionCostTotals(), null);
    const expected = storage.listSessionCostTotals();
    storage.close();
    storage = new Storage(path);
    assert.deepEqual(storage.lastSessionCostTotals(), expected);
    storage.hidePiSession('hidden');
    assert.deepEqual(storage.lastSessionCostTotals(), expected);
    assert.equal(storage.homeOverviewSnapshot().stale, true);
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('batched cost preparation discards a source changed between batches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-cost-batch-'));
  const storage = new Storage(join(dir, 'db.sqlite'));
  try {
    storage.putPiSource({
      id: 'p',
      sessionId: 's',
      path: '/p',
      root: '/',
      identity: 'i',
      status: 'available',
    });
    const makeEntry = (n: number) => ({
      id: `e${n}`,
      parentId: n ? `e${n - 1}` : null,
      type: 'message',
      timestamp: '2026-01-01T00:00:00Z',
      offset: n,
      raw: {
        type: 'message',
        message: { role: 'assistant', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
      },
    });
    storage.commitPiBatch({
      sourceId: 'p',
      generation: 0,
      expectedOffset: 0,
      offset: 40,
      entries: Array.from({ length: 40 }, (_, n) => makeEntry(n)),
    });
    assert.equal(storage.prepareSessionCostBatch('old', 'p', false), false);
    storage.commitPiBatch({
      sourceId: 'p',
      generation: 0,
      expectedOffset: 40,
      offset: 41,
      entries: [makeEntry(40)],
    });
    assert.equal(storage.prepareSessionCostBatch('old', 'p', false), true);
    assert.equal(storage.listPreparedSessionCostTotals(), null);
    while (!storage.prepareSessionCostBatch('new', 'p', false)) {
      /* yield between batches in AsyncStorage */
    }
    assert.equal(storage.listPiCostRecords('p').length, 41);
    const expected = storage.listPreparedSessionCostTotals();
    assert.notEqual(expected, null);
    let step = storage.nextTotalsBatch('totals');
    assert.equal(step.done, false);
    while (!step.done) step = storage.nextTotalsBatch('totals');
    assert.deepEqual(step.result, expected);
    step = storage.nextTotalsBatch('changed');
    assert.equal(step.done, false);
    storage.commitPiBatch({
      sourceId: 'p',
      generation: 0,
      expectedOffset: 41,
      offset: 42,
      entries: [makeEntry(41)],
    });
    while (!step.done) step = storage.nextTotalsBatch('changed');
    assert.equal(step.result, null);
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cost backfill reads under the same write transaction as its cache updates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-cost-transaction-'));
  const path = join(dir, 'db.sqlite');
  const storage = new Storage(path);
  const other = new DatabaseSync(path);
  try {
    storage.create({ id: 'r', sessionId: 's', createdAt: '2026-01-01', request: {} });
    const internal = storage as unknown as { db: DatabaseSync };
    const original = internal.db.prepare.bind(internal.db);
    let checked = false;
    internal.db.prepare = ((sql: string) => {
      const statement = original(sql);
      if (!sql.includes('FROM records r LEFT JOIN request_costs')) return statement;
      return new Proxy(statement, {
        get(target, key) {
          if (key === 'all')
            return (...args: Parameters<typeof statement.all>) => {
              assert.throws(
                () => other.exec("UPDATE records SET status = 'error' WHERE id = 'r'"),
                /database is locked/,
              );
              checked = true;
              return statement.all(...args);
            };
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    }) as typeof internal.db.prepare;
    storage.list(undefined, true);
    assert.equal(checked, true);
  } finally {
    other.close();
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('batched overview publishes a dated snapshot during captured writes and marks it stale', () => {
  const storage = new Storage(':memory:');
  try {
    storage.create({ id: 'first', sessionId: 's', createdAt: '2026-01-01', request: {} });
    let step = storage.nextTotalsBatch('create');
    assert.equal(step.done, false);
    storage.create({ id: 'second', sessionId: 's', createdAt: '2026-01-02', request: {} });
    while (!step.done) step = storage.nextTotalsBatch('create');
    assert.ok(step.result);
    assert.equal(storage.homeOverviewSnapshot().stale, true);
    assert.deepEqual(storage.homeOverviewSnapshot().totals, step.result);
    step = storage.nextTotalsBatch('complete');
    assert.equal(step.done, false);
    storage.complete('first', { status: 'complete', response: {}, rawResponse: '', summary: {} });
    while (!step.done) step = storage.nextTotalsBatch('complete');
    assert.ok(step.result);
    assert.equal(storage.homeOverviewSnapshot().stale, true);
    step = storage.nextTotalsBatch('cost');
    assert.equal(step.done, false);
    storage.saveRequestCost('first', {
      model: 'model',
      provider: 'provider',
      timestamp: '2026-01-01',
      priceVersion: 'v1',
      rates: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      amount: 1,
      period: 'peak',
    });
    while (!step.done) step = storage.nextTotalsBatch('cost');
    assert.ok(step.result);
    assert.equal(storage.homeOverviewSnapshot().stale, true);
    storage.listSessionCostTotals();
    assert.equal(storage.homeOverviewSnapshot().stale, false);
  } finally {
    storage.close();
  }
});

test('unknown captured costs are cached per price version and never treated as zero', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-unknown-cost-'));
  const path = join(dir, 'db.sqlite');
  const storage = new Storage(path);
  try {
    storage.create({ id: 'r', createdAt: '2026-11-01T00:00:00Z', request: {} });
    storage.complete('r', {
      status: 'complete',
      response: { model: 'not-in-catalog', usage: { prompt_tokens: 1, completion_tokens: 1 } },
      rawResponse: '',
    });
    assert.equal(storage.list(undefined, true)[0]?.summary.cost, undefined);
    const check = new DatabaseSync(path);
    assert.equal(check.prepare('SELECT count(*) AS n FROM request_cost_unavailable').get()?.n, 1);
    // 读路径（persist 默认关闭）不写库，也不把未知费用当 0。
    assert.equal(storage.list()[0]?.summary.cost, undefined);
    assert.equal(check.prepare('SELECT count(*) AS n FROM request_cost_unavailable').get()?.n, 1);
    check.close();
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('old unknown cost caches are recalculated after model lookup changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-cost-version-'));
  const path = join(dir, 'db.sqlite');
  let storage = new Storage(path);
  try {
    const timestamp = '2026-11-01T01:00:00Z';
    storage.putPiSource({
      id: 'p',
      sessionId: 'history',
      path: '/fake/a',
      root: '/fake',
      identity: 'i',
      status: 'available',
    });
    storage.commitPiBatch({
      sourceId: 'p',
      generation: 0,
      expectedOffset: 0,
      offset: 1,
      entries: [
        {
          id: 'a',
          parentId: null,
          type: 'message',
          timestamp,
          offset: 0,
          raw: {
            type: 'message',
            message: {
              role: 'assistant',
              model: 'workbuddy/deepseek-v4.1-flash',
              usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          },
        },
      ],
    });
    storage.create({ id: 'r', sessionId: 'capture', createdAt: timestamp, request: {} });
    storage.complete('r', {
      status: 'complete',
      response: {
        model: 'deepseek/deepseek-v4.1-flash-1017',
        usage: {
          prompt_tokens: 1_000_000,
          completion_tokens: 0,
          prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        },
      },
      rawResponse: '',
    });
    storage.listSessionCostTotals();
    storage.close();
    const db = new DatabaseSync(path);
    try {
      db.exec(
        "DELETE FROM request_costs; DELETE FROM pi_costs; INSERT OR REPLACE INTO request_cost_unavailable (record_id,version) VALUES ('r','old'); UPDATE pi_cost_views SET version='old', records=json_set(records,'$[0].cost',null); UPDATE session_cost_totals SET fingerprint='old',summary='{\"amount\":0,\"covered\":0,\"count\":1}'",
      );
    } finally {
      db.close();
    }
    storage = new Storage(path);
    const totals = storage.listSessionCostTotals();
    assert.equal(
      totals.reduce((n, item) => n + item.count, 0),
      2,
    );
    assert.equal(
      totals.reduce((n, item) => n + item.covered, 0),
      2,
    );
    assert.equal(
      totals.reduce((n, item) => n + item.amount, 0),
      0.3,
    );
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('clone history is counted once in overall cost', () => {
  const storage = new Storage(':memory:');
  try {
    const timestamp = '2026-11-01T00:00:00Z';
    const message = {
      type: 'message',
      message: {
        role: 'assistant',
        model: 'codex/gpt-6.1-terra',
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
      },
    };
    for (const [id, path, parent] of [
      ['p', '/a', undefined],
      ['c', '/b', '/a'],
    ] as const) {
      storage.putPiSource({
        id,
        sessionId: id,
        path,
        root: '/',
        identity: id,
        status: 'available',
      });
      storage.commitPiBatch({
        sourceId: id,
        generation: 0,
        expectedOffset: 0,
        offset: 1,
        checkpoint: {
          hash: id,
          header: { type: 'session', id, version: 3, ...(parent ? { parentSession: parent } : {}) },
        },
        entries: [
          { id: 'shared', parentId: null, type: 'message', timestamp, offset: 0, raw: message },
        ],
      });
    }
    const sources = storage.listPiSources();
    const clone = sources.find((source) => source.id === 'c');
    assert.deepEqual(sources.find((source) => source.id === 'p')?.sessionCosts, {
      amount: 2,
      covered: 1,
      count: 1,
    });
    assert.deepEqual(clone?.sessionCosts, { amount: 2, covered: 1, count: 1 });
    assert.equal(clone?.parentPath, '/a');
    assert.equal(clone?.parentAvailable, 1);
    assert.equal(clone?.inheritedTokens, 1_000_000);
    assert.deepEqual(clone?.cloneCosts, {
      inherited: { amount: 2, covered: 1, count: 1 },
      current: { amount: 0, covered: 0, count: 0 },
    });
    assert.deepEqual(storage.listPiSources('c'), [clone]);
    assert.equal(storage.listPreparedSessionCostTotals(), null);
    const preparation = storage.sessionCostPreparation();
    assert.deepEqual(new Set(preparation.map((source) => source.id)), new Set(['c', 'p']));
    assert.ok(preparation.every((source) => source.identity));
    for (const source of preparation) {
      while (
        !storage.prepareSessionCostBatch(`initial-${source.id}`, source.id, source.identity)
      ) {}
    }
    const totals = storage.listPreparedSessionCostTotals()!;
    assert.notEqual(totals, null);
    assert.equal(
      totals.reduce((sum, item) => sum + item.amount, 0),
      2,
    );
    assert.equal(
      totals.reduce((sum, item) => sum + item.count, 0),
      1,
    );
    assert.equal(
      totals.flatMap((item) => item.modelUsage).reduce((sum, row) => sum + row.tokens, 0),
      1_000_000,
    );
    assert.equal(
      totals.flatMap((item) => item.modelUsage).reduce((sum, row) => sum + row.amount, 0),
      2,
    );
    assert.deepEqual(storage.listSessionCostTotals(), totals);
    assert.deepEqual(storage.sessionCostPreparation(), []);
    // 模拟 SQLite 改变未排序查询的行顺序：来源集合不变时仍应命中汇总缓存。
    const { db } = storage as unknown as { db: DatabaseSync };
    db.exec('PRAGMA reverse_unordered_selects = ON');
    assert.deepEqual(storage.sessionCostPreparation(), []);
    assert.deepEqual(storage.listPreparedSessionCostTotals(), totals);
    db.exec('PRAGMA reverse_unordered_selects = OFF');
    assert.equal(
      totals.reduce((sum, item) => sum + ('inputTokens' in item ? Number(item.inputTokens) : 0), 0),
      1_000_000,
    );
    assert.equal(
      totals.reduce((sum, item) => sum + ('totalTokens' in item ? Number(item.totalTokens) : 0), 0),
      1_000_000,
    );
    storage.commitPiBatch({
      sourceId: 'c',
      generation: 0,
      expectedOffset: 1,
      offset: 2,
      checkpoint: {
        hash: 'updated',
        header: { type: 'session', id: 'c', version: 3, parentSession: '/a' },
      },
      entries: [
        { id: 'new', parentId: 'shared', type: 'message', timestamp, offset: 1, raw: message },
      ],
    });
    assert.equal(storage.listPreparedSessionCostTotals(), null);
    for (const source of storage.sessionCostPreparation()) {
      while (
        !storage.prepareSessionCostBatch(`updated-${source.id}`, source.id, source.identity)
      ) {}
    }
    const updated = storage.listPreparedSessionCostTotals()!;
    assert.equal(
      updated.reduce((sum, item) => sum + item.count, 0),
      2,
    );
    assert.equal(
      updated.reduce((sum, item) => sum + item.amount, 0),
      4,
    );
    const updatedClone = storage.listPiSources().find((source) => source.id === 'c');
    assert.equal(updatedClone?.inheritedTokens, 1_000_000);
    assert.deepEqual(updatedClone?.cloneCosts, {
      inherited: { amount: 2, covered: 1, count: 1 },
      current: { amount: 2, covered: 1, count: 1 },
    });
    storage.hidePiSession('p');
    assert.equal(
      storage.listSessionCostTotals().reduce((sum, item) => sum + item.count, 0),
      2,
    );
    storage.restorePiSession('p');
    assert.equal(
      storage.listSessionCostTotals().reduce((sum, item) => sum + item.count, 0),
      2,
    );
  } finally {
    storage.close();
  }
});

test('clone overview reuses its global fingerprint without rereading captures', () => {
  const storage = new Storage(':memory:');
  try {
    const timestamp = '2026-11-01T00:00:00Z';
    const message = {
      type: 'message',
      message: {
        role: 'assistant',
        model: 'codex/gpt-6.1-terra',
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
      },
    };
    for (const [id, path, parent] of [
      ['p', '/a', undefined],
      ['c', '/b', '/a'],
    ] as const) {
      storage.putPiSource({
        id,
        sessionId: id,
        path,
        root: '/',
        identity: id,
        status: 'available',
      });
      storage.commitPiBatch({
        sourceId: id,
        generation: 0,
        expectedOffset: 0,
        offset: 1,
        checkpoint: {
          hash: id,
          header: { type: 'session', id, version: 3, ...(parent ? { parentSession: parent } : {}) },
        },
        entries: [
          { id: 'shared', parentId: null, type: 'message', timestamp, offset: 0, raw: message },
        ],
      });
    }
    storage.create({ id: 'r', sessionId: 'c', createdAt: '2026-11-02T00:00:00Z', request: {} });
    storage.complete('r', {
      status: 'complete',
      response: {
        model: 'deepseek-flash',
        usage: {
          prompt_tokens: 1_000_000,
          completion_tokens: 0,
          prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        },
      },
      rawResponse: '',
    });
    // Settle cost backfills so the measured passes are read-only.
    storage.list(undefined, true);
    const reads = countCaptureReads(storage);
    const preparation = storage.sessionCostPreparation();
    assert.deepEqual(new Set(preparation.map((source) => source.id)), new Set(['c', 'p']));
    assert.equal(reads.count(), 0, 'preparation derives the clone fingerprint without captures');
    for (const source of preparation) {
      while (
        !storage.prepareSessionCostBatch(`measured-${source.id}`, source.id, source.identity)
      ) {}
    }
    reads.reset();
    const totals = storage.listSessionCostTotals();
    assert.equal(reads.count(), 1, 'a clone pass reads its captures in one bounded batch');
    assert.deepEqual(storage.sessionCostPreparation(), []);
    reads.reset();
    assert.deepEqual(storage.listSessionCostTotals(), totals);
    assert.equal(reads.count(), 0, 'unchanged clone data is served from the global cache');
  } finally {
    storage.close();
  }
});

test('session totals reread only the session whose captures changed', () => {
  const storage = new Storage(':memory:');
  try {
    storage.create({ id: 'a1', sessionId: 'a', createdAt: '2026-01-01T00:00:00Z', request: {} });
    storage.create({ id: 'b1', sessionId: 'b', createdAt: '2026-01-02T00:00:00Z', request: {} });
    // Settle unavailable-cost rows so the measured passes are read-only.
    storage.list(undefined, true);
    const reads = countCaptureReads(storage);
    const first = storage.listSessionCostTotals();
    assert.equal(
      first.reduce((sum, item) => sum + item.count, 0),
      2,
    );
    assert.equal(reads.count(), 2);
    reads.reset();
    assert.deepEqual(storage.listSessionCostTotals(), first);
    assert.equal(reads.count(), 0, 'unchanged sessions are served from their scope cache');
    storage.create({ id: 'a2', sessionId: 'a', createdAt: '2026-01-03T00:00:00Z', request: {} });
    assert.equal(
      storage.listSessionCostTotals().reduce((sum, item) => sum + item.count, 0),
      3,
    );
    assert.equal(reads.count(), 1, 'only the changed session is read again');
  } finally {
    storage.close();
  }
});

test('session totals persist, deduplicate, refresh and respect hidden sources', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource({
      id: 'p',
      sessionId: 's',
      path: '/s',
      root: '/',
      identity: 'i',
      status: 'available',
    });
    const raw = {
      type: 'message',
      message: {
        role: 'assistant',
        responseId: 'r',
        model: 'codex/gpt-6.1-terra',
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    };
    storage.commitPiBatch({
      sourceId: 'p',
      generation: 0,
      expectedOffset: 0,
      offset: 1,
      entries: [
        {
          id: 'a',
          parentId: null,
          type: 'message',
          timestamp: '2026-11-01T00:00:00Z',
          offset: 0,
          raw,
        },
      ],
    });
    storage.create({ id: 'r', sessionId: 's', createdAt: '2026-11-01T00:00:00Z', request: {} });
    storage.complete('r', {
      status: 'complete',
      response: {},
      rawResponse: '',
      summary: { responseId: 'r', complete: true },
    });
    const expected = [
      {
        agent: 'pi',
        amount: 2,
        covered: 1,
        count: 1,
        inputTokens: 1_000_000,
        outputTokens: 0,
        totalTokens: 1_000_000,
        cachedTokens: 0,
        pairedInputTokens: 1_000_000,
        inputCount: 1,
        outputCount: 1,
        totalCount: 1,
        cachedCount: 1,
        modelUsage: [
          {
            day: '2026-11-01',
            provider: 'codex',
            model: 'gpt-6.1-terra',
            tokens: 1000000,
            tokenCount: 1,
            amount: 2,
            costCount: 1,
            count: 1,
          },
        ],
      },
    ];
    const totalsBeforeHide = storage.listSessionCostTotals();
    assert.equal(totalsBeforeHide[0]?.inputTokens, 1_000_000);
    assert.equal(totalsBeforeHide[0]?.outputTokens, 0);
    assert.equal(totalsBeforeHide[0]?.totalCount, 1);
    assert.deepEqual(storage.listSessionCostTotals(), totalsBeforeHide);
    storage.delete('r');
    assert.deepEqual(storage.listSessionCostTotals(), totalsBeforeHide);
    storage.hidePiSession('s');
    assert.deepEqual(storage.listSessionCostTotals(), []);
    storage.restorePiSession('s');
    assert.deepEqual(storage.listSessionCostTotals(), expected);
  } finally {
    storage.close();
  }
});

test('cost index follows latest branch when the active generation changes', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource({
      id: 'p',
      sessionId: 's',
      path: '/synthetic/a',
      root: '/synthetic',
      identity: 'i',
      status: 'available',
    });
    const raw = {
      type: 'message',
      message: {
        role: 'assistant',
        model: 'codex/gpt-6.1-terra',
        usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      },
    };
    storage.commitPiBatch({
      sourceId: 'p',
      generation: 0,
      expectedOffset: 0,
      offset: 2,
      entries: [
        {
          id: 'a',
          parentId: null,
          type: 'message',
          timestamp: '2026-11-01T00:00:00Z',
          offset: 0,
          raw,
        },
        {
          id: 'b',
          parentId: 'a',
          type: 'message',
          timestamp: '2026-11-01T00:00:00Z',
          offset: 1,
          raw,
        },
      ],
    });
    assert.deepEqual(
      storage.listPiCostRecords('p').map((row) => row.id),
      ['a', 'b'],
    );
    const generation = storage.beginPiGeneration('p');
    storage.commitPiBatch({
      sourceId: 'p',
      generation,
      expectedOffset: 0,
      offset: 2,
      entries: [
        {
          id: 'a',
          parentId: null,
          type: 'message',
          timestamp: '2026-11-01T00:00:00Z',
          offset: 0,
          raw,
        },
        {
          id: 'c',
          parentId: 'a',
          type: 'message',
          timestamp: '2026-11-01T00:00:00Z',
          offset: 1,
          raw,
        },
      ],
    });
    assert.deepEqual(
      storage.listPiCostRecords('p').map((row) => row.id),
      ['a', 'b'],
    );
    storage.activatePiGeneration('p', generation);
    assert.deepEqual(
      storage.listPiCostRecords('p').map((row) => row.id),
      ['a', 'c'],
    );
  } finally {
    storage.close();
  }
});

test('captured request list backfills and exposes previously saved response costs', () => {
  const storage = new Storage(':memory:');
  try {
    const usage = {
      prompt_tokens: 1_000_000,
      completion_tokens: 0,
      prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    };
    storage.create({ id: 'legacy', createdAt: '2026-11-01T01:00:00Z', request: {} });
    storage.complete('legacy', {
      status: 'complete',
      response: { model: 'deepseek-flash', usage },
      rawResponse: '',
    });
    const cost = storage.list()[0]?.summary.cost as { amount: number; priceVersion: string };
    assert.equal(cost.amount, 0.15);
    assert.ok(cost.priceVersion);
    assert.deepEqual(storage.list()[0]?.summary.cost, cost);
  } finally {
    storage.close();
  }
});

test('captured request completion saves a snapshot only for complete cost inputs', () => {
  const storage = new Storage(':memory:');
  try {
    storage.create({ id: 'r', createdAt: '2026-11-01T01:00:00Z', request: {} });
    storage.complete('r', {
      status: 'complete',
      response: {},
      rawResponse: '',
      summary: {
        responseModel: 'deepseek-flash',
        usage: {
          prompt_tokens: 1_000_000,
          completion_tokens: 0,
          prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        },
      },
    });
    const fallback = {
      model: 'bad',
      provider: 'bad',
      timestamp: 'bad',
      priceVersion: 'bad',
      rates: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      amount: 999,
      period: 'bad',
    };
    assert.equal(storage.saveRequestCost('r', fallback).amount, 0.15);
    storage.create({ id: 'missing', createdAt: '2026-11-01T01:00:00Z', request: {} });
    storage.complete('missing', {
      status: 'complete',
      response: {},
      rawResponse: '',
      summary: {
        responseModel: 'deepseek-flash',
        usage: { prompt_tokens: 1_000_000, completion_tokens: 0 },
      },
    });
    assert.equal(storage.saveRequestCost('missing', fallback).amount, 999);
  } finally {
    storage.close();
  }
});

test('previously imported pi replies are backfilled and remain frozen across restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-cost-backfill-'));
  const path = join(dir, 'db.sqlite');
  try {
    const storage = new Storage(path);
    storage.putPiSource({
      id: 'p',
      sessionId: 's',
      path: '/synthetic/a',
      root: '/synthetic',
      identity: 'id',
      status: 'available',
    });
    const raw = {
      type: 'message',
      message: {
        role: 'assistant',
        model: 'group/sol',
        responseModel: 'codex/gpt-6.1-terra',
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    };
    storage.commitPiBatch({
      sourceId: 'p',
      generation: 0,
      expectedOffset: 0,
      offset: 1,
      entries: [
        {
          id: 'a',
          parentId: null,
          type: 'message',
          timestamp: '2026-11-01T01:00:00Z',
          offset: 0,
          raw,
        },
      ],
    });
    storage.close();
    const db = new DatabaseSync(path);
    db.exec('DELETE FROM pi_costs');
    db.close();
    const migrated = new Storage(path);
    const page = migrated.preparePiHistoryRead(() => migrated.listPiEntriesBatch('p'));
    assert.deepEqual(page.backfill, { costs: [], views: [], totals: [] });
    const cost = page.result.rows[0]?.cost;
    using check = new DatabaseSync(path, { readOnly: true });
    assert.equal(check.prepare('SELECT count(*) AS n FROM pi_costs').get()?.n, 1);
    assert.deepEqual(
      migrated.preparePiHistoryRead(() => migrated.listPiEntriesBatch('p')),
      page,
    );
    assert.equal(check.prepare('SELECT count(*) AS n FROM pi_costs').get()?.n, 1);
    assert.equal(cost?.amount, 2);
    assert.equal(cost?.model, 'gpt-6.1-terra');
    const index = migrated.listPiCostRecords('p');
    assert.deepEqual(
      index.map((row) => row.cost),
      [cost],
    );
    assert.doesNotMatch(JSON.stringify(index), /group\/sol/);
    migrated.close();
    const reopened = new Storage(path);
    assert.deepEqual(reopened.listPiCostRecords('p'), index);
    reopened.commitPiBatch({
      sourceId: 'p',
      generation: 0,
      expectedOffset: 1,
      offset: 2,
      entries: [
        {
          id: 'b',
          parentId: 'a',
          type: 'message',
          timestamp: '2026-11-01T01:00:00Z',
          offset: 1,
          raw,
        },
      ],
    });
    assert.equal(reopened.listPiCostRecords('p').length, 2);
    assert.deepEqual(reopened.listPiEntries('p')[0]?.cost, cost);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pi synchronization saves a stable price snapshot for each valid reply', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource({
      id: 'p',
      sessionId: 's',
      path: '/synthetic/a',
      root: '/synthetic',
      identity: 'id',
      status: 'available',
    });
    const raw = {
      type: 'message',
      message: {
        role: 'assistant',
        model: 'gateway',
        responseModel: 'deepseek-flash',
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    };
    const hash = createHash('sha256').update(JSON.stringify(raw)).digest('hex');
    storage.commitPiBatch({
      sourceId: 'p',
      generation: 0,
      expectedOffset: 0,
      offset: 1,
      entries: [
        {
          id: 'a',
          parentId: null,
          type: 'message',
          timestamp: '2026-11-01T01:00:00Z',
          offset: 0,
          raw,
        },
      ],
    });
    const saved = storage.savePiCost('p', 'a', hash, {
      model: 'bad',
      provider: 'bad',
      timestamp: 'bad',
      priceVersion: 'bad',
      rates: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      amount: 999,
      period: 'bad',
    });
    assert.equal(saved.model, 'deepseek-flash');
    assert.equal(saved.amount, 0.15);
  } finally {
    storage.close();
  }
});

test('cost snapshots are immutable and deleted with their request', () => {
  const storage = new Storage(':memory:');
  try {
    storage.create({ id: 'r1', sessionId: 's', createdAt: '2026-11-02T01:00:00Z', request: {} });
    const snapshot = {
      model: 'model',
      provider: 'official',
      timestamp: '2026-11-02T01:00:00Z',
      priceVersion: 'v1',
      rates: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
      amount: 0.01,
      period: 'peak',
    };
    assert.deepEqual(storage.saveRequestCost('r1', snapshot), snapshot);
    assert.deepEqual(
      storage.saveRequestCost('r1', { ...snapshot, amount: 5, priceVersion: 'v2' }),
      snapshot,
    );
    assert.equal(storage.delete('r1'), true);
    storage.create({ id: 'r1', sessionId: 's', createdAt: '2026-11-02T01:00:00Z', request: {} });
    assert.equal(storage.get('r1'), undefined, 'deleted request IDs cannot be reused');
    assert.throws(() => storage.saveRequestCost('r1', snapshot));
    storage.create({ id: 'r2', sessionId: 's', createdAt: '2026-11-02T01:00:00Z', request: {} });
    assert.equal(
      storage.saveRequestCost('r2', { ...snapshot, priceVersion: 'v2' }).priceVersion,
      'v2',
    );
    assert.throws(() => storage.saveRequestCost('missing', snapshot));
  } finally {
    storage.close();
  }
});

test('worker preserves snapshots across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-cost-'));
  const path = join(dir, 'db.sqlite');
  let storage: AsyncStorage | undefined;
  try {
    new Storage(path).close();
    storage = new AsyncStorage(path);
    await storage.create({ id: 'r', createdAt: '2026-01-01', request: {} });
    await storage.putPiSource({
      id: 'p',
      sessionId: 's',
      path: '/synthetic/a',
      root: '/synthetic',
      identity: 'id',
      status: 'available',
    });
    const cost = {
      model: 'model',
      provider: 'official',
      timestamp: '2026-01-01',
      priceVersion: 'v1',
      rates: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      amount: 0.02,
      period: 'peak',
    };
    assert.deepEqual(await storage.saveRequestCost('r', cost), cost);
    assert.deepEqual(await storage.savePiCost('p', 'entry', 'hash', cost), cost);
    await storage.close();
    storage = new AsyncStorage(path);
    assert.equal(
      (await storage.saveRequestCost('r', { ...cost, priceVersion: 'v2' })).priceVersion,
      'v1',
    );
    assert.equal(
      (await storage.savePiCost('p', 'entry', 'hash', { ...cost, priceVersion: 'v2' }))
        .priceVersion,
      'v1',
    );
    assert.equal(
      (await storage.savePiCost('p', 'entry', 'different-hash', { ...cost, priceVersion: 'v2' }))
        .priceVersion,
      'v2',
    );
    // 重启后读到的仍是第一次写入的快照，不会重新计价。
    const check = new DatabaseSync(path, { readOnly: true });
    assert.equal(
      JSON.parse(
        String(
          check.prepare("SELECT snapshot FROM request_costs WHERE record_id = 'r'").get()?.snapshot,
        ),
      ).priceVersion,
      'v1',
    );
    check.close();
  } finally {
    await storage?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('captured usage that reports cached_tokens is priced instead of cached as unknown', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-cached-alias-'));
  const path = join(dir, 'db.sqlite');
  const storage = new Storage(path);
  try {
    storage.create({ id: 'r', createdAt: '2026-11-02T01:00:00Z', request: {} });
    storage.complete('r', {
      status: 'complete',
      response: {
        model: 'deepseek-flash',
        usage: {
          prompt_tokens: 1_000_000,
          completion_tokens: 0,
          cached_tokens: 400_000,
          cache_write_tokens: 0,
        },
      },
      rawResponse: '',
    });
    const cost = storage.list()[0]?.summary.cost as { amount: number } | undefined;
    assert.equal(cost?.amount, 0.1824);
    const check = new DatabaseSync(path);
    try {
      // 价格已知就不能留下「费用未知」的缓存行，否则页面会一直显示未知。
      assert.equal(check.prepare('SELECT count(*) AS n FROM request_cost_unavailable').get()?.n, 0);
    } finally {
      check.close();
    }
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('old unavailable Google costs are recalculated including turns that omit cached_tokens', () => {
  const storage = new Storage(':memory:');
  try {
    storage.create({
      id: 'g-complete',
      sessionId: 's',
      createdAt: '2026-11-18T07:16:29.000Z',
      request: {
        model: 'google/models/gemini-4-hydrogen',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    storage.complete('g-complete', {
      status: 'complete',
      response: {
        model: 'google/models/gemini-4-hydrogen',
        usage: {
          prompt_tokens: 126035,
          completion_tokens: 135,
          prompt_tokens_details: { cached_tokens: 123986 },
          total_tokens: 126214,
        },
      },
      rawResponse: 'original google response',
    });
    storage.create({
      id: 'g-missing-cache',
      sessionId: 's',
      createdAt: '2026-11-18T07:12:00.000Z',
      request: {
        model: 'google/models/gemini-4-hydrogen',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    storage.complete('g-missing-cache', {
      status: 'complete',
      response: {
        model: 'google/models/gemini-4-hydrogen',
        usage: {
          prompt_tokens: 11089,
          completion_tokens: 5,
          total_tokens: 11124,
        },
      },
      rawResponse: 'original google response 2',
    });
    const before = storage.get('g-complete');
    const { db } = storage as unknown as { db: DatabaseSync };
    const oldVersion = costCacheVersion.replace(':google-pricing-2026-11-18-v1', '');
    assert.notEqual(oldVersion, costCacheVersion);
    db.prepare('DELETE FROM request_costs').run();
    db.prepare(
      'INSERT OR REPLACE INTO request_cost_unavailable(record_id,version) VALUES (?,?)',
    ).run('g-complete', oldVersion);
    db.prepare(
      'INSERT OR REPLACE INTO request_cost_unavailable(record_id,version) VALUES (?,?)',
    ).run('g-missing-cache', oldVersion);
    const rows = storage.list(['s']);
    const pricedRow = rows.find((row) => row.id === 'g-complete');
    const noCacheRow = rows.find((row) => row.id === 'g-missing-cache');
    const expected = (2049 * 1.5 + 123986 * 0.075 + 135 * 7.5) / 1_000_000;
    const expectedNoCache = (11089 * 1.5 + 5 * 7.5) / 1_000_000;
    assert.ok(
      Math.abs(
        ((pricedRow?.summary.cost as { amount?: number } | undefined)?.amount ?? 0) - expected,
      ) < 1e-12,
    );
    assert.ok(
      Math.abs(
        ((noCacheRow?.summary.cost as { amount?: number } | undefined)?.amount ?? 0) -
          expectedNoCache,
      ) < 1e-12,
    );
    const totals = storage.listSessionCostTotals();
    assert.equal(
      totals.reduce((sum, item) => sum + item.covered, 0),
      2,
    );
    assert.ok(
      Math.abs(totals.reduce((sum, item) => sum + item.amount, 0) - (expected + expectedNoCache)) <
        1e-12,
    );
    assert.deepEqual(storage.get('g-complete'), before);
  } finally {
    storage.close();
  }
});

test('newer OpenAI costCacheVersion recalculates unavailable gpt-6.2-sol records', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-cost-openai-'));
  const storage = new Storage(join(dir, 'db.sqlite'));
  try {
    storage.create({
      id: 'o-complete',
      sessionId: 's',
      createdAt: '2026-11-18T08:00:00.000Z',
      request: {
        model: 'openai-codex/gpt-6.2-sol',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    storage.complete('o-complete', {
      status: 'complete',
      response: {
        model: 'openai-codex/gpt-6.2-sol',
        usage: {
          prompt_tokens: 10_000,
          completion_tokens: 1_000,
          prompt_tokens_details: { cached_tokens: 4_000, cache_write_tokens: 1_000 },
        },
      },
      rawResponse: 'original openai response',
    });
    const before = storage.get('o-complete');
    const { db } = storage as unknown as { db: DatabaseSync };
    const oldVersion = costCacheVersion.replace(':openai-pricing-2026-11-18-v1', '');
    assert.notEqual(oldVersion, costCacheVersion);
    db.prepare('DELETE FROM request_costs').run();
    db.prepare(
      'INSERT OR REPLACE INTO request_cost_unavailable(record_id,version) VALUES (?,?)',
    ).run('o-complete', oldVersion);
    const rows = storage.list(['s']);
    const row = rows.find((item) => item.id === 'o-complete');
    const expected = (5_000 * 2 + 1_000 * 10 + 4_000 * 0.1 + 1_000 * 2.5) / 1_000_000;
    assert.ok(
      Math.abs(((row?.summary.cost as { amount?: number } | undefined)?.amount ?? 0) - expected) <
        1e-12,
    );
    assert.deepEqual(storage.get('o-complete'), before);
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('newer DeepSeek Eco costCacheVersion recalculates previously unpriced flash-eco replies', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-cost-eco-'));
  const storage = new Storage(join(dir, 'db.sqlite'));
  try {
    storage.create({
      id: 'e-complete',
      sessionId: 's',
      createdAt: '2026-11-26T03:05:32.783Z',
      request: {
        model: 'opendesign/deepseek-v4.1-flash-eco',
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    storage.complete('e-complete', {
      status: 'complete',
      response: {
        model: 'opendesign/deepseek-v4.1-flash-eco',
        usage: {
          prompt_tokens: 10_000,
          completion_tokens: 1_000,
          prompt_tokens_details: { cached_tokens: 4_000, cache_write_tokens: 0 },
        },
      },
      rawResponse: 'original eco response',
    });
    const before = storage.get('e-complete');
    const { db } = storage as unknown as { db: DatabaseSync };
    const oldVersion = costCacheVersion.replace(':deepseek-flash-eco-v1', '');
    assert.notEqual(oldVersion, costCacheVersion);
    db.prepare('DELETE FROM request_costs').run();
    db.prepare(
      'INSERT OR REPLACE INTO request_cost_unavailable(record_id,version) VALUES (?,?)',
    ).run('e-complete', oldVersion);
    const rows = storage.list(['s']);
    const row = rows.find((item) => item.id === 'e-complete');
    // 2026-11-26 03:05Z 为北京时间工作日高峰，按 Flash 高峰价计。
    const expected = (6_000 * 0.3 + 4_000 * 0.006 + 1_000 * 1.2) / 1_000_000;
    assert.ok(
      Math.abs(((row?.summary.cost as { amount?: number } | undefined)?.amount ?? 0) - expected) <
        1e-12,
    );
    assert.deepEqual(storage.get('e-complete'), before);
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('regular session writes keep the clone overview cache valid and skip prepared sources', () => {
  const storage = new Storage(':memory:');
  try {
    const timestamp = '2026-11-01T00:00:00Z';
    const message = {
      type: 'message',
      message: {
        role: 'assistant',
        model: 'codex/gpt-6.1-terra',
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
      },
    };
    for (const [id, path, parent] of [
      ['p', '/a', undefined],
      ['c', '/b', '/a'],
      ['plain', '/plain', undefined],
    ] as const) {
      storage.putPiSource({
        id,
        sessionId: id,
        path,
        root: '/',
        identity: id,
        status: 'available',
      });
      storage.commitPiBatch({
        sourceId: id,
        generation: 0,
        expectedOffset: 0,
        offset: 1,
        checkpoint: {
          hash: id,
          header: { type: 'session', id, version: 3, ...(parent ? { parentSession: parent } : {}) },
        },
        entries: [
          {
            id: id === 'plain' ? 'plain-m1' : 'shared',
            parentId: null,
            type: 'message',
            timestamp,
            offset: 0,
            raw: message,
          },
        ],
      });
    }
    storage.create({
      id: 'r1',
      sessionId: 'reg-1',
      createdAt: '2026-11-02T00:00:00Z',
      request: {},
    });
    storage.create({
      id: 'r2',
      sessionId: 'reg-2',
      createdAt: '2026-11-02T00:01:00Z',
      request: {},
    });
    storage.list(undefined, true);
    for (const source of storage.sessionCostPreparation()) {
      while (!storage.prepareSessionCostBatch(`prep-${source.id}`, source.id, source.identity)) {}
    }
    const first = storage.listSessionCostTotals();
    assert.equal(
      first.reduce((sum, item) => sum + item.count, 0),
      4,
    );
    // 已准备的普通来源与已缓存的克隆组都无需再次准备。
    assert.deepEqual(storage.sessionCostPreparation(), []);

    // 新增一条普通会话写入，只应重读该会话本身，不触发克隆组和无关会话重算。
    storage.create({
      id: 'r3',
      sessionId: 'reg-1',
      createdAt: '2026-11-02T00:02:00Z',
      request: {},
    });
    assert.deepEqual(storage.sessionCostPreparation(), []);
    const reads = countCaptureReads(storage);
    const updated = storage.listSessionCostTotals();
    assert.equal(reads.count(), 1);
    assert.equal(
      updated.reduce((sum, item) => sum + item.count, 0),
      5,
    );
  } finally {
    storage.close();
  }
});

test('time-sliced totals batches advance multiple scopes per worker call', () => {
  const storage = new Storage(':memory:');
  try {
    for (let index = 0; index < 40; index++) {
      storage.create({
        id: `slice-${index}`,
        sessionId: `session-${index}`,
        createdAt: `2026-11-01T00:00:${String(index).padStart(2, '0')}Z`,
        request: {},
      });
    }
    storage.listSessionCostTotals();
    let calls = 0;
    let step = storage.nextTotalsBatch('sliced', 50);
    calls++;
    while (!step.done) {
      step = storage.nextTotalsBatch('sliced', 50);
      calls++;
    }
    assert.equal(step.result?.length, 40);
    assert.ok(calls < 10, `expected batched slicing to finish in few calls, got ${calls}`);
  } finally {
    storage.close();
  }
});

test('savePiCost preserves overview snapshot and unrelated session caches', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource({
      id: 'p',
      sessionId: 's-pi',
      path: '/p',
      root: '/',
      identity: 'p',
      status: 'available',
    });
    storage.create({
      id: 'other',
      sessionId: 's-other',
      createdAt: '2026-11-01T00:00:00Z',
      request: {},
    });
    storage.listSessionCostTotals();
    const { db } = storage as unknown as { db: DatabaseSync };
    storage.savePiCost('p', 'e1', 'h1', {
      model: 'deepseek-flash',
      provider: 'deepseek',
      timestamp: '2026-11-01T00:00:00Z',
      priceVersion: 'v1',
      rates: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
      amount: 0.5,
      period: 'off-peak',
    });
    assert.ok(
      db.prepare("SELECT 1 FROM session_cost_totals WHERE scope = 'overview:snapshot'").get(),
    );
    assert.ok(
      db.prepare("SELECT 1 FROM session_cost_totals WHERE scope = 'session:s-other'").get(),
    );
  } finally {
    storage.close();
  }
});

test('pi_entries projects provider, inherits model_change provider, and backfills NULL rows from bodies', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource({
      id: 'src-prov',
      sessionId: 'sess-prov',
      path: '/prov.jsonl',
      root: '/',
      identity: 'prov',
      status: 'available',
    });
    const generation = storage.beginPiGeneration('src-prov');
    storage.commitPiBatch({
      sourceId: 'src-prov',
      generation,
      expectedOffset: 0,
      offset: 300,
      entries: [
        {
          id: 'mc1',
          parentId: null,
          type: 'model_change',
          timestamp: '2026-11-01T00:00:00Z',
          offset: 0,
          raw: { type: 'model_change', provider: 'openai-codex', modelId: 'gpt-6.1-terra' },
        },
        {
          id: 'm1',
          parentId: 'mc1',
          type: 'message',
          timestamp: '2026-11-01T00:01:00Z',
          offset: 100,
          raw: {
            type: 'message',
            message: {
              role: 'assistant',
              model: 'gpt-6.1-terra',
              usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0 },
            },
          },
        },
        {
          id: 'm2',
          parentId: 'm1',
          type: 'message',
          timestamp: '2026-11-01T00:02:00Z',
          offset: 200,
          raw: {
            type: 'message',
            message: {
              role: 'assistant',
              provider: 'google-antigravity',
              model: 'gemini-3-flash',
              usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0 },
            },
          },
        },
      ],
    });
    storage.activatePiGeneration('src-prov', generation);

    const { db } = storage as unknown as { db: DatabaseSync };
    // Simulate a pre-existing v12 database where provider was NULL before backfill.
    db.exec('UPDATE pi_entries SET provider = NULL');
    db.exec('DELETE FROM pi_cost_views; DELETE FROM session_cost_totals;');

    const totals = storage.listSessionCostTotals();
    const usage = totals.flatMap((item) => item.modelUsage);
    assert.deepEqual(
      usage.map((row) => [row.provider, row.model, row.tokens]),
      [
        ['google-antigravity', 'gemini-3-flash', 250],
        ['openai-codex', 'gpt-6.1-terra', 600],
      ],
    );
    const persisted = db
      .prepare('SELECT id, provider FROM pi_entries WHERE source_id = ? ORDER BY offset')
      .all('src-prov');
    assert.deepEqual(
      persisted.map((row) => [row.id, row.provider]),
      [
        ['mc1', 'openai-codex'],
        ['m1', ''],
        ['m2', 'google-antigravity'],
      ],
    );
  } finally {
    storage.close();
  }
});

test('legacy home cost sorting orders clone participant sessions by their own cost', () => {
  const storage = new Storage(':memory:');
  try {
    const timestamp = '2026-11-01T00:00:00Z';
    const message = (input: number) => ({
      type: 'message',
      message: {
        role: 'assistant',
        model: 'codex/gpt-6.1-terra',
        usage: { input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input },
      },
    });
    for (const [id, path, parent, input, entryId] of [
      ['p', '/a', undefined, 2_000_000, 'parent-entry'],
      ['c', '/b', '/a', 1_000_000, 'child-entry'],
    ] as const) {
      storage.putPiSource({
        id,
        sessionId: id,
        path,
        root: '/',
        identity: id,
        status: 'available',
      });
      storage.commitPiBatch({
        sourceId: id,
        generation: 0,
        expectedOffset: 0,
        offset: 1,
        checkpoint: {
          hash: id,
          header: { type: 'session', id, version: 3, ...(parent ? { parentSession: parent } : {}) },
        },
        entries: [
          {
            id: entryId,
            parentId: null,
            type: 'message',
            timestamp,
            offset: 0,
            raw: message(input),
          },
        ],
      });
    }
    storage.listSessionCostTotals();
    const desc = storage.homeSessionPage(0, 10, 'cost', 'desc');
    assert.deepEqual(
      desc.rows.map((row) => row.sessionId),
      ['p', 'c'],
    );
    const asc = storage.homeSessionPage(0, 10, 'cost', 'asc');
    assert.deepEqual(
      asc.rows.map((row) => row.sessionId),
      ['c', 'p'],
    );
  } finally {
    storage.close();
  }
});

test('legacy home cost sorting keeps a parent session ranked after it becomes a clone parent', () => {
  const storage = new Storage(':memory:');
  try {
    const timestamp = '2026-11-01T00:00:00Z';
    const message = (input: number) => ({
      type: 'message',
      message: {
        role: 'assistant',
        model: 'codex/gpt-6.1-terra',
        usage: { input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input },
      },
    });
    // First index p and other as standalone sessions so p gets a cached source:p row.
    for (const [id, path, input] of [
      ['p', '/a', 1_000_000],
      ['other', '/o', 1_500_000],
    ] as const) {
      storage.putPiSource({
        id,
        sessionId: id,
        path,
        root: '/',
        identity: id,
        status: 'available',
      });
      storage.commitPiBatch({
        sourceId: id,
        generation: 0,
        expectedOffset: 0,
        offset: 1,
        checkpoint: { hash: id, header: { type: 'session', id, version: 3 } },
        entries: [
          {
            id: `${id}-1`,
            parentId: null,
            type: 'message',
            timestamp,
            offset: 0,
            raw: message(input),
          },
        ],
      });
    }
    storage.listSessionCostTotals();

    // Now clone p into c and append more usage to p so source:p becomes stale while totals track clones:group.
    storage.putPiSource({
      id: 'c',
      sessionId: 'c',
      path: '/b',
      root: '/',
      identity: 'c',
      status: 'available',
    });
    storage.commitPiBatch({
      sourceId: 'c',
      generation: 0,
      expectedOffset: 0,
      offset: 1,
      checkpoint: {
        hash: 'c',
        header: { type: 'session', id: 'c', version: 3, parentSession: '/a' },
      },
      entries: [
        { id: 'c-1', parentId: null, type: 'message', timestamp, offset: 0, raw: message(500_000) },
      ],
    });
    storage.commitPiBatch({
      sourceId: 'p',
      generation: 0,
      expectedOffset: 1,
      offset: 2,
      checkpoint: { hash: 'p2', header: { type: 'session', id: 'p', version: 3 } },
      entries: [
        {
          id: 'p-2',
          parentId: 'p-1',
          type: 'message',
          timestamp,
          offset: 1,
          raw: message(2_000_000),
        },
      ],
    });
    storage.listSessionCostTotals();

    const desc = storage.homeSessionPage(0, 10, 'cost', 'desc');
    assert.deepEqual(
      desc.rows.map((row) => row.sessionId),
      ['p', 'other', 'c'],
    );
  } finally {
    storage.close();
  }
});

test('partial Pi history purge removes leaves and keeps history reads valid', () => {
  const storage = new Storage(':memory:');
  try {
    const timestamp = '2026-11-01T00:00:00Z';
    const raw = {
      type: 'message',
      message: {
        role: 'assistant',
        model: 'codex/gpt-6.1-terra',
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
      },
    };
    storage.putPiSource({
      id: 'p',
      sessionId: 's',
      path: '/p',
      root: '/',
      identity: 'p',
      status: 'available',
    });
    storage.commitPiBatch({
      sourceId: 'p',
      generation: 0,
      expectedOffset: 0,
      offset: 300,
      entries: Array.from({ length: 300 }, (_, n) => ({
        id: `e${n}`,
        parentId: n === 0 ? null : `e${n - 1}`,
        type: 'message',
        timestamp,
        offset: n,
        raw,
      })),
    });
    storage.create({ id: 'capture', sessionId: 's', createdAt: timestamp, request: {} });
    let purged = 0;
    for (;;) {
      const count = storage.purgeCapturedPiHistory(32);
      if (!count) break;
      purged += count;
      const entries = storage.listPiEntries('p');
      const ids = new Set(entries.map((entry) => entry.id));
      for (const entry of entries) {
        if (entry.parentId !== null) assert.ok(ids.has(entry.parentId));
      }
      assert.doesNotThrow(() => storage.listPiSources('p'));
      assert.ok(storage.listSessionCostTotals().length > 0);
    }
    assert.equal(purged, 300);
    assert.equal(storage.listPiEntries('p').length, 0);
  } finally {
    storage.close();
  }
});

test('Pi history purge invalidates row and clone cost caches', () => {
  const storage = new Storage(':memory:');
  try {
    const timestamp = '2026-11-01T00:00:00Z';
    const raw = {
      type: 'message',
      message: {
        role: 'assistant',
        model: 'codex/gpt-6.1-terra',
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
      },
    };
    for (const [id, path, parent] of [
      ['p', '/a', undefined],
      ['c', '/b', '/a'],
    ] as const) {
      storage.putPiSource({
        id,
        sessionId: id,
        path,
        root: '/',
        identity: id,
        status: 'available',
      });
      storage.commitPiBatch({
        sourceId: id,
        generation: 0,
        expectedOffset: 0,
        offset: 1,
        checkpoint: {
          hash: id,
          header: { type: 'session', id, version: 3, ...(parent ? { parentSession: parent } : {}) },
        },
        entries: [{ id: 'shared', parentId: null, type: 'message', timestamp, offset: 0, raw }],
      });
    }
    const initial = storage.listPiSources(['p', 'c']);
    const parentCost = (initial.find((row) => row.id === 'p')?.sessionCosts as { amount?: number })
      ?.amount;
    const childClone = initial.find((row) => row.id === 'c')?.cloneCosts as
      | { inherited?: { amount?: number }; current?: { amount?: number } }
      | undefined;
    assert.ok((parentCost ?? 0) > 0);
    assert.ok((childClone?.inherited?.amount ?? 0) > 0);

    assert.equal(storage.purgeCapturedPiHistory(10, 'c'), 1);
    const afterChild = storage.listPiSources(['c'])[0];
    assert.equal(
      (afterChild?.cloneCosts as { inherited?: { amount?: number } } | undefined)?.inherited
        ?.amount ?? 0,
      0,
    );
    assert.equal((afterChild?.sessionCosts as { amount?: number } | undefined)?.amount ?? 0, 0);

    assert.equal(storage.purgeCapturedPiHistory(10, 'p'), 1);
    const afterParent = storage.listPiSources(['p'])[0];
    assert.equal((afterParent?.sessionCosts as { amount?: number } | undefined)?.amount ?? 0, 0);
    assert.equal(
      storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0),
      0,
    );
  } finally {
    storage.close();
  }
});

test('an in-flight totals batch does not publish pre-purge Pi costs', () => {
  const storage = new Storage(':memory:');
  try {
    const timestamp = '2026-11-01T00:00:00Z';
    const raw = {
      type: 'message',
      message: {
        role: 'assistant',
        model: 'codex/gpt-6.1-terra',
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
      },
    };
    storage.putPiSource({
      id: 'p',
      sessionId: 's',
      path: '/p',
      root: '/',
      identity: 'p',
      status: 'available',
    });
    storage.commitPiBatch({
      sourceId: 'p',
      generation: 0,
      expectedOffset: 0,
      offset: 1,
      entries: [{ id: 'e0', parentId: null, type: 'message', timestamp, offset: 0, raw }],
    });
    storage.create({ id: 'capture', sessionId: 's', createdAt: timestamp, request: {} });
    assert.ok(storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0) > 0);
    let step = storage.nextTotalsBatch('race');
    assert.equal(step.done, false);
    assert.equal(storage.purgeCapturedPiHistory(10), 1);
    while (!step.done) step = storage.nextTotalsBatch('race');
    assert.equal(step.result, null);
  } finally {
    storage.close();
  }
});

test('Pi history purge invalidates the standalone source cost cache', () => {
  const storage = new Storage(':memory:');
  try {
    const timestamp = '2026-11-01T00:00:00Z';
    const raw = {
      type: 'message',
      message: {
        role: 'assistant',
        model: 'codex/gpt-6.1-terra',
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
      },
    };
    storage.putPiSource({
      id: 'p',
      sessionId: 's',
      path: '/p',
      root: '/',
      identity: 'p',
      status: 'available',
    });
    storage.commitPiBatch({
      sourceId: 'p',
      generation: 0,
      expectedOffset: 0,
      offset: 1,
      entries: [{ id: 'e0', parentId: null, type: 'message', timestamp, offset: 0, raw }],
    });
    assert.ok(storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0) > 0);
    const { db } = storage as unknown as { db: DatabaseSync };
    assert.ok(db.prepare("SELECT 1 FROM session_cost_totals WHERE scope = 'source:p'").get());
    assert.equal(storage.purgeCapturedPiHistory(10, 'p'), 1);
    assert.equal(
      db.prepare("SELECT 1 FROM session_cost_totals WHERE scope = 'source:p'").get(),
      undefined,
    );
    assert.equal(
      storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0),
      0,
    );
  } finally {
    storage.close();
  }
});

test('captured trash keeps row display costs from double counting trashed captures', () => {
  const storage = new Storage(':memory:');
  try {
    const timestamp = '2026-11-01T00:00:00Z';
    const model = 'workbuddy/deepseek-v4.1-flash';
    const usage = {
      prompt_tokens: 1_000_000,
      completion_tokens: 0,
      prompt_tokens_details: { cached_tokens: 0 },
    };
    const raw = {
      type: 'message',
      message: {
        role: 'assistant',
        model,
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
      },
    };
    const drain = () => {
      for (let i = 0; i < 100; i++) if (!storage.refreshHomeCache(10).pending) return;
      assert.fail('home cache did not drain');
    };
    const rows = () => [
      ...storage.homeSummaryPage(0, 20).rows,
      ...storage.homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash').rows,
    ];
    const lineSum = () => rows().reduce((sum, row) => sum + Number(row.cost?.amount ?? 0), 0);
    const overview = () =>
      storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0);
    const costsByKey = () =>
      Object.fromEntries(rows().map((row) => [row.key, Number(row.cost?.amount ?? 0)]));
    const near = (actual: number, expected: number) =>
      assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
    const sourceCosts = (id: string) =>
      storage.listPiSources(id)[0]?.sessionCosts as
        | { amount: number; covered: number; count: number }
        | undefined;
    const single = 0.15;
    const total = 3 * single;
    storage.create({
      id: 'capture',
      sessionId: 'a',
      createdAt: timestamp,
      request: { messages: [{ role: 'user', content: 'hello' }] },
      summary: { firstUser: 'capture', model },
    });
    storage.complete('capture', {
      status: 'complete',
      rawResponse: 'raw',
      response: { model, usage, messages: [{ role: 'assistant', content: 'reply' }] },
      summary: { responseModel: model, usage, complete: true },
    });
    for (const id of ['one', 'two']) {
      storage.putPiSource({
        id,
        sessionId: 'a',
        path: `/${id}`,
        root: '/',
        identity: id,
        status: 'available',
      });
      storage.commitPiBatch({
        sourceId: id,
        generation: 0,
        expectedOffset: 0,
        offset: 1,
        entries: [{ id: `e-${id}`, parentId: null, type: 'message', timestamp, offset: 0, raw }],
      });
    }
    drain();
    near(overview(), total);
    near(lineSum(), overview());
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    near(overview(), total);
    near(lineSum(), overview());
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'one', key: 'source:one' }]);
    drain();
    near(overview(), total);
    near(lineSum(), overview());
    const trashed = costsByKey();
    near(trashed['session:a'] ?? -1, single);
    near(trashed['captured:a'] ?? -1, single);
    near(trashed['source:one'] ?? -1, single);
    near(sourceCosts('two')?.amount ?? -1, single);
    assert.equal(sourceCosts('two')?.covered, 1);
    assert.equal(sourceCosts('two')?.count, 1);
    assert.equal(storage.restoreTrashedSession('captured:a'), true);
    drain();
    near(overview(), total);
    near(lineSum(), overview());
    near(costsByKey()['session:a'] ?? -1, 2 * single);
    near(sourceCosts('two')?.amount ?? -1, 2 * single);
    assert.equal(sourceCosts('two')?.covered, 2);
    assert.equal(sourceCosts('two')?.count, 2);
  } finally {
    storage.close();
  }
});

test('captured trash keeps requests added after its snapshot in row and overview costs', () => {
  const storage = new Storage(':memory:');
  try {
    const timestamp = '2026-11-01T00:00:00Z';
    const later = '2026-11-02T00:00:00Z';
    const latest = '2026-11-03T00:00:00Z';
    const model = 'workbuddy/deepseek-v4.1-flash';
    const usage = {
      prompt_tokens: 1_000_000,
      completion_tokens: 0,
      prompt_tokens_details: { cached_tokens: 0 },
    };
    const raw = {
      type: 'message',
      message: {
        role: 'assistant',
        model,
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
      },
    };
    const drain = () => {
      for (let i = 0; i < 100; i++) if (!storage.refreshHomeCache(10).pending) return;
      assert.fail('home cache did not drain');
    };
    const rows = () => [
      ...storage.homeSummaryPage(0, 20).rows,
      ...storage.homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash').rows,
    ];
    const lineSum = () => rows().reduce((sum, row) => sum + Number(row.cost?.amount ?? 0), 0);
    const overview = () =>
      storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0);
    const costsByKey = () =>
      Object.fromEntries(rows().map((row) => [row.key, Number(row.cost?.amount ?? 0)]));
    const near = (actual: number, expected: number) =>
      assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
    const sourceCosts = (id: string) =>
      storage.listPiSources(id)[0]?.sessionCosts as
        | { amount: number; covered: number; count: number }
        | undefined;
    const capture = (id: string, sessionId: string, createdAt: string) => {
      storage.create({
        id,
        sessionId,
        createdAt,
        request: { messages: [{ role: 'user', content: id }] },
        summary: { firstUser: id, model },
      });
      storage.complete(id, {
        status: 'complete',
        rawResponse: 'raw',
        response: { model, usage, messages: [{ role: 'assistant', content: 'reply' }] },
        summary: { responseModel: model, usage, complete: true },
      });
    };
    const single = 0.15;
    capture('cap-old', 'a', timestamp);
    for (const id of ['one', 'two']) {
      storage.putPiSource({
        id,
        sessionId: 'a',
        path: `/${id}`,
        root: '/',
        identity: id,
        status: 'available',
      });
      storage.commitPiBatch({
        sourceId: id,
        generation: 0,
        expectedOffset: 0,
        offset: 1,
        entries: [{ id: `e-${id}`, parentId: null, type: 'message', timestamp, offset: 0, raw }],
      });
    }
    storage.putPiSource({
      id: 'p',
      sessionId: 'p',
      path: '/p',
      root: '/',
      identity: 'p',
      status: 'available',
    });
    storage.commitPiBatch({
      sourceId: 'p',
      generation: 0,
      expectedOffset: 0,
      offset: 1,
      entries: [{ id: 'e-p', parentId: null, type: 'message', timestamp, offset: 0, raw }],
    });
    drain();
    near(overview(), 4 * single);
    near(lineSum(), overview());

    // Prime the totals cache while the captured snapshot still covers every capture.
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    near(overview(), 4 * single);
    near(lineSum(), overview());
    near(costsByKey()['captured:a'] ?? -1, single);

    capture('cap-new', 'a', later);
    drain();
    near(overview(), 5 * single);
    near(lineSum(), overview());
    near(costsByKey()['session:a'] ?? -1, single);
    near(sourceCosts('one')?.amount ?? -1, single);
    near(sourceCosts('two')?.amount ?? -1, single);

    // Multiple sources collapse to the remaining source: the active row reconciles its history
    // with only the captures created after the snapshot.
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'one', key: 'source:one' }]);
    drain();
    near(overview(), 5 * single);
    near(lineSum(), overview());
    near(costsByKey()['session:a'] ?? -1, 2 * single);
    near(sourceCosts('two')?.amount ?? -1, 2 * single);
    assert.equal(sourceCosts('two')?.covered, 2);
    assert.equal(sourceCosts('two')?.count, 2);

    assert.equal(storage.restoreTrashedSession('captured:a'), true);
    drain();
    near(overview(), 5 * single);
    near(lineSum(), overview());
    near(costsByKey()['session:a'] ?? -1, 3 * single);
    near(sourceCosts('two')?.amount ?? -1, 3 * single);
    assert.equal(sourceCosts('two')?.covered, 3);
    assert.equal(sourceCosts('two')?.count, 3);

    // A second source lets session deletion create a fresh snapshot covering both restored
    // records; requests created after that snapshot stay active through source removals.
    storage.putPiSource({
      id: 'three',
      sessionId: 'a',
      path: '/three',
      root: '/',
      identity: 'three',
      status: 'available',
    });
    storage.commitPiBatch({
      sourceId: 'three',
      generation: 0,
      expectedOffset: 0,
      offset: 1,
      entries: [{ id: 'e-three', parentId: null, type: 'message', timestamp, offset: 0, raw }],
    });
    drain();
    near(overview(), 6 * single);
    near(lineSum(), overview());
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    near(overview(), 6 * single);
    near(lineSum(), overview());
    near(costsByKey()['captured:a'] ?? -1, 2 * single);
    capture('cap-latest', 'a', latest);
    drain();
    near(overview(), 7 * single);
    near(lineSum(), overview());
    near(costsByKey()['session:a'] ?? -1, single);
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'two', key: 'source:two' }]);
    drain();
    near(overview(), 7 * single);
    near(lineSum(), overview());
    near(costsByKey()['session:a'] ?? -1, 2 * single);
    near(sourceCosts('three')?.amount ?? -1, 2 * single);
    assert.equal(sourceCosts('three')?.covered, 2);
    assert.equal(sourceCosts('three')?.count, 2);
    const switched = costsByKey();
    near(switched['session:a'] ?? -1, 2 * single);
    near(switched['captured:a'] ?? -1, 2 * single);
    near(switched['source:one'] ?? -1, single);
    near(switched['source:two'] ?? -1, single);
    near(switched['session:p'] ?? -1, single);
  } finally {
    storage.close();
  }
});

test('Loom trash keeps requests added after its snapshot in row and overview costs', () => {
  const storage = new Storage(':memory:');
  try {
    const timestamp = '2026-11-01T00:00:00Z';
    const later = '2026-11-02T00:00:00Z';
    const model = 'workbuddy/deepseek-v4.1-flash';
    const usage = {
      prompt_tokens: 1_000_000,
      completion_tokens: 0,
      prompt_tokens_details: { cached_tokens: 0 },
    };
    const drain = () => {
      for (let i = 0; i < 100; i++) if (!storage.refreshHomeCache(10).pending) return;
      assert.fail('home cache did not drain');
    };
    const rows = () => [
      ...storage.homeSummaryPage(0, 20).rows,
      ...storage.homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash').rows,
    ];
    const overview = () =>
      storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0);
    const costsByKey = () =>
      Object.fromEntries(rows().map((row) => [row.key, Number(row.cost?.amount ?? 0)]));
    const near = (actual: number, expected: number) =>
      assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
    const capture = (id: string, createdAt: string) => {
      storage.create({
        id,
        sessionId: 'a',
        createdAt,
        request: { messages: [{ role: 'user', content: id }] },
        summary: { firstUser: id, model },
      });
      storage.complete(id, {
        status: 'complete',
        rawResponse: 'raw',
        response: { model, usage, messages: [{ role: 'assistant', content: 'reply' }] },
        summary: { responseModel: model, usage, complete: true },
      });
    };
    const single = 0.15;
    capture('cap-old', timestamp);
    drain();
    near(overview(), single);
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    near(overview(), single);
    capture('cap-new', later);
    drain();
    near(overview(), 2 * single);
    near(costsByKey()['session:a'] ?? -1, single);
    assert.equal(storage.homeSummaryPage(0, 20).rows[0]?.requests, 1);
    assert.equal(
      storage.homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash').rows[0]?.requests,
      1,
    );
    assert.equal(storage.restoreTrashedSession('session:a'), true);
    drain();
    near(overview(), 2 * single);
    const restored = storage.homeSummaryPage(0, 20).rows;
    assert.equal(restored.length, 1);
    assert.equal(restored[0]?.requests, 2);
    near(Number(restored[0]?.cost.amount ?? 0), 2 * single);
  } finally {
    storage.close();
  }
});

test('repeated Loom deletion refreshes snapshot metadata, costs, restore, and purge', () => {
  const storage = new Storage(':memory:');
  try {
    const timestamp = '2026-11-01T00:00:00Z';
    const later = '2026-11-02T00:00:00Z';
    const model = 'workbuddy/deepseek-v4.1-flash';
    const usage = {
      prompt_tokens: 1_000_000,
      completion_tokens: 0,
      prompt_tokens_details: { cached_tokens: 0 },
    };
    const drain = () => {
      for (let i = 0; i < 100; i++) if (!storage.refreshHomeCache(10).pending) return;
      assert.fail('home cache did not drain');
    };
    const overview = () =>
      storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0);
    const trashRow = () =>
      storage
        .homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash')
        .rows.find((row) => row.key === 'session:a');
    const near = (actual: number, expected: number) =>
      assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
    const capture = (id: string, createdAt: string) => {
      storage.create({
        id,
        sessionId: 'a',
        createdAt,
        request: { messages: [{ role: 'user', content: id }] },
        summary: { firstUser: id, model },
      });
      storage.complete(id, {
        status: 'complete',
        rawResponse: 'raw',
        response: { model, usage, messages: [{ role: 'assistant', content: 'reply' }] },
        summary: { responseModel: model, usage, complete: true },
      });
    };
    const single = 0.15;
    capture('cap-old', timestamp);
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    assert.equal(trashRow()?.requests, 1);
    capture('cap-new', later);
    drain();
    near(overview(), 2 * single);
    assert.equal(trashRow()?.requests, 1);
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    near(overview(), 2 * single);
    const snapshot = trashRow();
    assert.equal(snapshot?.requests, 2);
    assert.equal(snapshot?.updated?.slice(0, 10), '2026-11-02');
    near(Number(snapshot?.cost.amount ?? 0), 2 * single);
    assert.equal(storage.homeSummaryPage(0, 20).total, 0);
    assert.equal(storage.restoreTrashedSession('session:a'), true);
    drain();
    near(overview(), 2 * single);
    assert.equal(storage.list(['a']).length, 2);
    assert.equal(storage.homeSummaryPage(0, 20).rows[0]?.requests, 2);
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    const purged = storage.purgeTrashedSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    assert.deepEqual(purged.purged, ['session:a']);
    assert.deepEqual(purged.blocked, []);
    assert.equal(storage.list(['a']).length, 0);
    near(overview(), 2 * single);
  } finally {
    storage.close();
  }
});

test('repeated Loom deletion reuses the existing trash key and ownership', () => {
  const storage = new Storage(':memory:');
  try {
    const timestamp = '2026-11-01T00:00:00Z';
    const later = `${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}T00:00:00Z`;
    const model = 'workbuddy/deepseek-v4.1-flash';
    const usage = {
      prompt_tokens: 1_000_000,
      completion_tokens: 0,
      prompt_tokens_details: { cached_tokens: 0 },
    };
    const drain = () => {
      for (let i = 0; i < 100; i++) if (!storage.refreshHomeCache(10).pending) return;
      assert.fail('home cache did not drain');
    };
    const overview = () =>
      storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0);
    const near = (actual: number, expected: number) =>
      assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
    const capture = (id: string, createdAt: string) => {
      storage.create({
        id,
        sessionId: 'a',
        createdAt,
        request: { messages: [{ role: 'user', content: id }] },
        summary: { firstUser: id, model },
      });
      storage.complete(id, {
        status: 'complete',
        rawResponse: 'raw',
        response: { model, usage, messages: [{ role: 'assistant', content: 'reply' }] },
        summary: { responseModel: model, usage, complete: true },
      });
    };
    const single = 0.15;
    capture('cap-old', timestamp);
    for (const id of ['one', 'two'])
      storage.putPiSource({
        id,
        sessionId: 'a',
        path: `/${id}`,
        root: '/',
        identity: id,
        status: 'available',
      });
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'one', key: 'source:one' }]);
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'two', key: 'session:a' }]);
    drain();
    capture('cap-new', later);
    drain();
    const activeCost = Number(storage.homeSummaryPage(0, 20).rows[0]?.cost.amount ?? 0);
    assert.ok(activeCost > 0);
    const combined = single + activeCost;
    near(overview(), combined);
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    near(overview(), combined);
    const trash = storage.homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash').rows;
    const loom = trash.filter((row) => row.sessionId === 'a' && row.trashKind === 'loom');
    assert.equal(loom.length, 1);
    assert.equal(loom[0]?.key, 'captured:a');
    assert.equal(loom[0]?.requests, 2);
    near(Number(loom[0]?.cost.amount ?? 0), combined);
    assert.equal(storage.homeSummaryPage(0, 20).total, 0);
    const purged = storage.purgeTrashedSessions([{ sessionId: 'a', key: 'captured:a' }]);
    drain();
    assert.deepEqual(purged.purged, ['captured:a']);
    assert.equal(storage.list(['a']).length, 0);
    near(overview(), combined);
  } finally {
    storage.close();
  }
});

function missingPiLoomFixture() {
  const storage = new Storage(':memory:');
  const timestamp = '2026-11-01T00:00:00Z';
  const later = '2026-11-02T00:00:00Z';
  const model = 'workbuddy/deepseek-v4.1-flash';
  const usage = {
    prompt_tokens: 1_000_000,
    completion_tokens: 0,
    prompt_tokens_details: { cached_tokens: 0 },
  };
  const raw = {
    type: 'message',
    message: {
      role: 'assistant',
      model,
      usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
    },
  };
  const drain = () => {
    for (let i = 0; i < 100; i++) if (!storage.refreshHomeCache(10).pending) return;
    assert.fail('home cache did not drain');
  };
  const rows = () => [
    ...storage.homeSummaryPage(0, 20).rows,
    ...storage.homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash').rows,
  ];
  const lineSum = () => rows().reduce((sum, row) => sum + Number(row.cost?.amount ?? 0), 0);
  const overview = () =>
    storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0);
  const near = (actual: number, expected: number) =>
    assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
  const capture = (id: string, createdAt: string) => {
    storage.create({
      id,
      sessionId: 'a',
      createdAt,
      request: { messages: [{ role: 'user', content: id }] },
      summary: { firstUser: id, model },
    });
    storage.complete(id, {
      status: 'complete',
      rawResponse: 'raw',
      response: { model, usage, messages: [{ role: 'assistant', content: 'reply' }] },
      summary: { responseModel: model, usage, complete: true },
    });
  };
  const source = (status: 'missing' | 'available') =>
    storage.putPiSource({
      id: 'p1',
      sessionId: 'a',
      path: '/p1',
      root: '/',
      identity: 'p1',
      status,
    });
  const addPiHistory = () => {
    source('available');
    storage.commitPiBatch({
      sourceId: 'p1',
      generation: 0,
      expectedOffset: 0,
      offset: 1,
      entries: [{ id: 'e-p1', parentId: null, type: 'message', timestamp, offset: 0, raw }],
    });
    source('missing');
  };
  const addPiHistoryEntry = (
    id: string,
    entryTimestamp: string,
    expectedOffset: number,
    offset: number,
    parentId: string | null = null,
  ) => {
    source('available');
    storage.commitPiBatch({
      sourceId: 'p1',
      generation: 0,
      expectedOffset,
      offset,
      entries: [
        {
          id,
          parentId,
          type: 'message',
          timestamp: entryTimestamp,
          offset: expectedOffset,
          raw,
        },
      ],
    });
    source('missing');
  };
  const trashRow = (key: string) =>
    storage
      .homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash')
      .rows.find((row) => row.key === key);
  return {
    storage,
    timestamp,
    later,
    drain,
    lineSum,
    overview,
    near,
    capture,
    source,
    addPiHistory,
    addPiHistoryEntry,
    trashRow,
  };
}

test('missing Pi source with Loom snapshot keeps repeated-delete and post-snapshot costs consistent', () => {
  const {
    storage,
    timestamp,
    later,
    drain,
    lineSum,
    overview,
    near,
    capture,
    addPiHistory,
    trashRow,
  } = missingPiLoomFixture();
  try {
    const single = 0.15;
    capture('cap-r1', timestamp);
    addPiHistory();
    drain();
    near(overview(), 2 * single);
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    near(overview(), 2 * single);
    near(lineSum(), 2 * single);
    assert.equal(trashRow('session:a')?.requests, 1);
    near(Number(trashRow('session:a')?.cost.amount ?? -1), 2 * single);
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    assert.equal(trashRow('session:a')?.requests, 1);
    near(Number(trashRow('session:a')?.cost.amount ?? -1), 2 * single);
    near(overview(), 2 * single);
    near(lineSum(), 2 * single);
    capture('cap-r2', later);
    drain();
    near(overview(), 3 * single);
    near(lineSum(), 3 * single);
    const active = storage.homeSummaryPage(0, 20).rows.find((row) => row.key === 'session:a');
    assert.equal(active?.requests, 1);
    near(Number(active?.cost.amount ?? -1), single);
    near(Number(trashRow('session:a')?.cost.amount ?? -1), 2 * single);
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    assert.equal(trashRow('session:a')?.requests, 2);
    near(Number(trashRow('session:a')?.cost.amount ?? -1), 3 * single);
    near(overview(), 3 * single);
    near(lineSum(), 3 * single);
    assert.equal(storage.homeSummaryPage(0, 20).total, 0);
    const purged = storage.purgeTrashedSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    assert.deepEqual(purged.purged, ['session:a']);
    assert.equal(storage.list(['a']).length, 0);
    near(overview(), 3 * single);
    near(lineSum(), 0);
  } finally {
    storage.close();
  }
});

test('repeated Loom deletion keeps new Pi history after offline pair dedupe', () => {
  const storage = new Storage(':memory:');
  const timestamp = '2026-11-01T00:00:00Z';
  const model = 'workbuddy/deepseek-v4.1-flash';
  const single = 0.15;
  const raw = (responseId: string) => ({
    type: 'message',
    message: {
      role: 'assistant',
      model,
      responseModel: model,
      responseId,
      usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
      content: [{ type: 'text', text: responseId }],
    },
  });
  const drain = () => {
    for (let i = 0; i < 100; i++) if (!storage.refreshHomeCache(10).pending) return;
    assert.fail('home cache did not drain');
  };
  const overview = () =>
    storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0);
  const trashRow = () =>
    storage
      .homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash')
      .rows.find((row) => row.key === 'session:a');
  const near = (actual: number, expected: number) =>
    assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
  const addPiHistory = (
    entries: Array<{ id: string; parentId: string | null; responseId: string }>,
    expectedOffset: number,
  ) =>
    storage.commitPiBatch({
      sourceId: 'p1',
      generation: 0,
      expectedOffset,
      offset: expectedOffset + entries.length,
      entries: entries.map((entry, index) => ({
        id: entry.id,
        parentId: entry.parentId,
        type: 'message' as const,
        timestamp,
        offset: expectedOffset + index,
        raw: raw(entry.responseId),
      })),
    });
  try {
    const source = {
      id: 'p1',
      sessionId: 'a',
      path: '/p1',
      root: '/',
      identity: 'p1',
      status: 'missing' as const,
    };
    storage.putPiSource(source);
    const request = { model, messages: [{ role: 'user', content: 'R1' }] };
    assert.equal(
      storage.replayPiRequestOutcome({
        id: '11111111-1111-4111-8111-111111111111',
        sessionId: 'a',
        branchId: 'u1',
        createdAt: timestamp,
        request,
        assistant: {
          role: 'assistant',
          content: [{ type: 'text', text: 'R1' }],
          model,
          responseModel: model,
          stopReason: 'stop',
          responseId: 'R1',
          usage: {
            input: 1_000_000,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 1_000_000,
          },
        },
      }).kind,
      'saved',
    );
    const parsed = parsePiHistory(
      Buffer.from(
        `${[
          { type: 'session', version: 3, id: 'a' },
          {
            type: 'message',
            id: 'u1',
            parentId: null,
            timestamp,
            message: { role: 'user', content: 'R1' },
          },
          { ...raw('R1'), id: 'h1', parentId: 'u1', timestamp },
        ]
          .map((row) => JSON.stringify(row))
          .join('\n')}\n`,
      ),
    );
    const [imported] = [...reconstructPiRequests(source, parsed.entries)];
    assert(imported);
    assert.equal(storage.importPiRequest(imported), 'imported');
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    near(overview(), single);
    addPiHistory(
      [
        { id: 'h1', parentId: null, responseId: 'R1' },
        { id: 'h2', parentId: 'h1', responseId: 'R2' },
      ],
      0,
    );
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    assert.equal(trashRow()?.cost.count, 2);
    assert.equal(trashRow()?.cost.covered, 2);
    near(Number(trashRow()?.cost.amount ?? -1), 2 * single);
    near(overview(), 2 * single);
    addPiHistory([{ id: 'h3', parentId: 'h2', responseId: 'R3' }], 2);
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    assert.equal(trashRow()?.cost.count, 3);
    assert.equal(trashRow()?.cost.covered, 3);
    near(Number(trashRow()?.cost.amount ?? -1), 3 * single);
    near(overview(), 3 * single);
  } finally {
    storage.close();
  }
});

test('missing responseId Pi offline/history/source copies count once', () => {
  const storage = new Storage(':memory:');
  const timestamp = '2026-11-01T00:00:00Z';
  const model = 'workbuddy/deepseek-v4.1-flash';
  const responseModel = 'deepseek/deepseek-v4.1-flash';
  const single = 0.15;
  const usage = {
    input: 1_000_000,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 1_000_000,
  };
  const raw = {
    type: 'message',
    message: {
      role: 'assistant',
      model,
      responseModel,
      usage,
      content: [{ type: 'text', text: 'R1' }],
    },
  };
  const source = {
    id: 'p1',
    sessionId: 'pi-noid',
    path: '/p1',
    root: '/',
    identity: 'p1',
    status: 'missing' as const,
  };
  try {
    storage.putPiSource(source);
    storage.commitPiBatch({
      sourceId: 'p1',
      generation: 0,
      expectedOffset: 0,
      offset: 2,
      entries: [
        {
          id: 'u1',
          parentId: null,
          type: 'message',
          timestamp,
          offset: 0,
          raw: { type: 'message', message: { role: 'user', content: 'R1' } },
        },
        { id: 'h1', parentId: 'u1', type: 'message', timestamp, offset: 1, raw },
      ],
    });
    assert.equal(
      storage.replayPiRequestOutcome({
        id: '11111111-1111-4111-8111-111111111111',
        sessionId: 'pi-noid',
        branchId: 'u1',
        createdAt: timestamp,
        request: { model, messages: [{ role: 'user', content: 'R1' }] },
        assistant: {
          role: 'assistant',
          content: [{ type: 'text', text: 'R1' }],
          model,
          responseModel,
          stopReason: 'stop',
          usage,
        },
      }).kind,
      'saved',
    );
    const parsed = parsePiHistory(
      Buffer.from(
        `${[
          { type: 'session', version: 3, id: 'a' },
          {
            type: 'message',
            id: 'u1',
            parentId: null,
            timestamp,
            message: { role: 'user', content: 'R1' },
          },
          { ...raw, id: 'h1', parentId: 'u1', timestamp },
        ]
          .map((row) => JSON.stringify(row))
          .join('\n')}\n`,
      ),
    );
    const [imported] = [...reconstructPiRequests(source, parsed.entries)];
    assert(imported);
    assert.equal(storage.importPiRequest(imported), 'imported');
    const totals = storage.listSessionCostTotals();
    assert.equal(totals.length, 1);
    assert.equal(totals[0]?.count, 1);
    assert.equal(totals[0]?.covered, 1);
    assert.equal(totals[0]?.inputTokens, 1_000_000);
    assert.ok(Math.abs((totals[0]?.amount ?? 0) - single) < 1e-9);
  } finally {
    storage.close();
  }
});

test('deleting an active Pi source next to a Loom snapshot preserves the Loom row and its records', () => {
  const {
    storage,
    timestamp,
    later,
    drain,
    lineSum,
    overview,
    near,
    capture,
    source,
    addPiHistory,
    trashRow,
  } = missingPiLoomFixture();
  try {
    const single = 0.15;
    capture('cap-r1', timestamp);
    addPiHistory();
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    capture('cap-r2', later);
    source('available');
    drain();
    near(overview(), 3 * single);
    near(lineSum(), 3 * single);
    assert.equal(
      storage.homeSummaryPage(0, 20).rows.find((row) => row.key === 'session:a')?.requests,
      1,
    );
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    assert.equal(storage.homeSummaryPage(0, 20).total, 0);
    const loom = trashRow('session:a');
    assert.equal(loom?.trashKind, 'loom');
    assert.equal(loom?.requests, 1);
    near(Number(loom?.cost.amount ?? -1), 2 * single);
    const pi = trashRow('source:p1');
    assert.equal(pi?.trashKind, 'pi');
    assert.equal(pi?.requests, 1);
    near(Number(pi?.cost.amount ?? -1), single);
    near(overview(), 3 * single);
    near(lineSum(), 3 * single);
    assert.equal(storage.list(['a']).length, 1);
    assert.equal(storage.restoreTrashedSession('session:a'), true);
    drain();
    assert.equal(
      storage.homeSummaryPage(0, 20).rows.find((row) => row.key === 'session:a')?.requests,
      1,
    );
  } finally {
    storage.close();
  }
});

test('deleting an active Pi source snapshots uncovered history and Loom restore transfers covered history', () => {
  const {
    storage,
    timestamp,
    later,
    drain,
    lineSum,
    overview,
    near,
    capture,
    source,
    addPiHistory,
    addPiHistoryEntry,
    trashRow,
  } = missingPiLoomFixture();
  try {
    const single = 0.15;
    capture('cap-r1', timestamp);
    addPiHistory();
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    near(overview(), 2 * single);
    near(lineSum(), 2 * single);
    addPiHistoryEntry('e-p2', later, 1, 2, 'e-p1');
    source('available');
    drain();
    near(overview(), 3 * single);
    near(lineSum(), 3 * single);
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    near(overview(), 3 * single);
    near(lineSum(), 3 * single);
    assert.equal(trashRow('session:a')?.trashKind, 'loom');
    near(Number(trashRow('session:a')?.cost.amount ?? -1), 2 * single);
    assert.equal(trashRow('source:p1')?.trashKind, 'pi');
    near(Number(trashRow('source:p1')?.cost.amount ?? -1), single);
    assert.equal(storage.list(['a']).length, 1);
    assert.equal(storage.restoreTrashedSession('session:a'), true);
    drain();
    near(overview(), 3 * single);
    near(lineSum(), 3 * single);
    const active = storage.homeSummaryPage(0, 20).rows.find((row) => row.key === 'session:a');
    assert.equal(active?.requests, 1);
    near(Number(active?.cost.amount ?? -1), single);
    near(Number(trashRow('source:p1')?.cost.amount ?? -1), 2 * single);
    assert.equal(storage.restoreTrashedSession('source:p1'), true);
    drain();
    near(overview(), 3 * single);
    near(lineSum(), 3 * single);
    const restored = storage.homeSummaryPage(0, 20).rows.find((row) => row.key === 'session:a');
    assert.equal(restored?.requests, 1);
    near(Number(restored?.cost.amount ?? -1), 3 * single);
  } finally {
    storage.close();
  }
});

test('post-snapshot Pi capture and history stay accounted across Pi delete, Loom restore and Pi purge', () => {
  const {
    storage,
    timestamp,
    later,
    drain,
    lineSum,
    overview,
    near,
    capture,
    source,
    addPiHistory,
    addPiHistoryEntry,
    trashRow,
  } = missingPiLoomFixture();
  try {
    const single = 0.15;
    capture('cap-r1', timestamp);
    addPiHistory();
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    capture('cap-r2', later);
    addPiHistoryEntry('e-p2', later, 1, 2, 'e-p1');
    source('available');
    drain();
    near(overview(), 4 * single);
    near(lineSum(), 4 * single);
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    near(overview(), 4 * single);
    near(lineSum(), 4 * single);
    assert.equal(trashRow('session:a')?.trashKind, 'loom');
    near(Number(trashRow('session:a')?.cost.amount ?? -1), 2 * single);
    assert.equal(trashRow('source:p1')?.trashKind, 'pi');
    assert.equal(trashRow('source:p1')?.requests, 1);
    near(Number(trashRow('source:p1')?.cost.amount ?? -1), 2 * single);
    assert.equal(storage.list(['a']).length, 1);
    assert.equal(storage.restoreTrashedSession('session:a'), true);
    drain();
    near(overview(), 4 * single);
    near(lineSum(), 4 * single);
    const usageRows = storage.listSessionCostTotals().flatMap((item) => item.modelUsage ?? []);
    near(
      usageRows.reduce((sum, row) => sum + row.amount, 0),
      4 * single,
    );
    assert.equal(
      usageRows.reduce((sum, row) => sum + row.tokens, 0),
      4_000_000,
    );
    const active = storage.homeSummaryPage(0, 20).rows.find((row) => row.key === 'session:a');
    assert.equal(active?.requests, 1);
    near(Number(active?.cost.amount ?? -1), single);
    near(Number(trashRow('source:p1')?.cost.amount ?? -1), 3 * single);
    const purged = storage.purgeTrashedSessions([{ sessionId: 'a', key: 'source:p1' }]);
    drain();
    assert.deepEqual(purged.purged, ['source:p1']);
    near(overview(), 4 * single);
    near(lineSum(), single);
    assert.equal(storage.list(['a']).length, 1);
    assert.equal(trashRow('source:p1'), undefined);
  } finally {
    storage.close();
  }
});

test('purging a Pi row beside a Loom snapshot preserves covered history for Loom restore', () => {
  const {
    storage,
    timestamp,
    later,
    drain,
    overview,
    near,
    capture,
    source,
    addPiHistory,
    addPiHistoryEntry,
    trashRow,
  } = missingPiLoomFixture();
  try {
    const single = 0.15;
    capture('cap-r1', timestamp);
    addPiHistory();
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    capture('cap-r2', later);
    addPiHistoryEntry('e-p2', later, 1, 2, 'e-p1');
    source('available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    near(overview(), 4 * single);
    const purged = storage.purgeTrashedSessions([{ sessionId: 'a', key: 'source:p1' }]);
    drain();
    assert.deepEqual(purged.purged, ['source:p1']);
    near(overview(), 4 * single);
    assert.equal(storage.restoreTrashedSession('session:a'), true);
    drain();
    near(overview(), 4 * single);
    assert.equal(storage.list(['a']).length, 1);
    assert.equal(trashRow('session:a'), undefined);
  } finally {
    storage.close();
  }
});

test('repeated deletion of a cleaned Pi source keeps Loom snapshot coverage and cost', () => {
  const {
    storage,
    timestamp,
    later,
    drain,
    overview,
    near,
    capture,
    source,
    addPiHistory,
    addPiHistoryEntry,
    trashRow,
  } = missingPiLoomFixture();
  try {
    capture('cap-r1', timestamp);
    addPiHistory();
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    capture('cap-r2', later);
    addPiHistoryEntry('e-p2', later, 1, 2, 'e-p1');
    source('available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    const before = overview();
    const loomBefore = Number(trashRow('session:a')?.cost.amount ?? -1);
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    near(overview(), before);
    near(Number(trashRow('session:a')?.cost.amount ?? -1), loomBefore);
    assert.equal(trashRow('session:a')?.trashKind, 'loom');
  } finally {
    storage.close();
  }
});

test('purging a Loom snapshot preserves Pi history for a remaining Pi trash row', () => {
  const {
    storage,
    timestamp,
    later,
    drain,
    overview,
    near,
    capture,
    source,
    addPiHistory,
    addPiHistoryEntry,
    trashRow,
  } = missingPiLoomFixture();
  try {
    capture('cap-r1', timestamp);
    addPiHistory();
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    capture('cap-r2', later);
    addPiHistoryEntry('e-p2', later, 1, 2, 'e-p1');
    source('available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    const before = overview();
    const purged = storage.purgeTrashedSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    assert.deepEqual(purged.purged, ['session:a']);
    near(overview(), before);
    assert.equal(storage.restoreTrashedSession('source:p1'), true);
    drain();
    near(overview(), before);
    assert.equal(trashRow('session:a'), undefined);
  } finally {
    storage.close();
  }
});

test('reviving a cleaned Pi source keeps Loom-referenced history and Pi trash rows', () => {
  const {
    storage,
    timestamp,
    later,
    drain,
    overview,
    near,
    capture,
    source,
    addPiHistory,
    addPiHistoryEntry,
    trashRow,
  } = missingPiLoomFixture();
  try {
    const single = 0.15;
    capture('cap-r1', timestamp);
    addPiHistory();
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', key: 'session:a' }]);
    drain();
    capture('cap-r2', later);
    addPiHistoryEntry('e-p2', later, 1, 2, 'e-p1');
    source('available');
    drain();
    storage.deleteHomeSessions([{ sessionId: 'a', sourceId: 'p1', key: 'session:a' }]);
    drain();
    const before = overview();
    near(before, 4 * single);
    capture('cap-r3', new Date(Date.now() + 60_000).toISOString());
    drain();
    const activeCost = Number(
      storage.homeSummaryPage(0, 20).rows.find((row) => row.key === 'session:a')?.cost.amount ?? 0,
    );
    assert.ok(activeCost > 0);
    near(overview(), before + activeCost);
    near(Number(trashRow('session:a')?.cost.amount ?? -1), 2 * single);
    near(Number(trashRow('source:p1')?.cost.amount ?? -1), 2 * single);
  } finally {
    storage.close();
  }
});

test('archiving a clone session excludes inherited history from overview and snapshot cost', () => {
  const storage = new Storage(':memory:');
  const timestamp = '2026-11-01T00:00:00Z';
  const model = 'workbuddy/deepseek-v4.1-flash';
  const raw = {
    type: 'message',
    message: {
      role: 'assistant',
      model,
      usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
    },
  };
  const drain = () => {
    for (let i = 0; i < 100; i++) if (!storage.refreshHomeCache(10).pending) return;
    assert.fail('home cache did not drain');
  };
  const overview = () =>
    storage.listSessionCostTotals().reduce((sum, item) => sum + item.amount, 0);
  const rows = (view?: string) =>
    storage.homeSummaryPage(0, 20, 'updated', 'desc', '', view as never).rows;
  const lineSum = () =>
    [...rows(), ...rows('trash')].reduce((sum, row) => sum + Number(row.cost?.amount ?? 0), 0);
  const put = (id: string, sessionId: string, path: string, status: 'available' | 'missing') =>
    storage.putPiSource({ id, sessionId, path, root: '/', identity: id, status });
  const commit = (id: string, entries: string[], parent?: string) =>
    storage.commitPiBatch({
      sourceId: id,
      generation: 0,
      expectedOffset: 0,
      offset: entries.length,
      checkpoint: {
        hash: id,
        header: { type: 'session', id, version: 3, ...(parent ? { parentSession: parent } : {}) },
      },
      entries: entries.map((entryId, index) => ({
        id: entryId,
        parentId: index > 0 ? (entries[index - 1] ?? null) : null,
        type: 'message',
        timestamp,
        offset: index,
        raw,
      })),
    });
  try {
    put('p3', 'b', '/p3', 'available');
    put('p4', 'd', '/p4', 'available');
    commit('p3', ['e1', 'e2']);
    commit('p4', ['e3'], '/p3');
    put('p3', 'b', '/p3', 'missing');
    put('p4', 'd', '/p4', 'missing');
    drain();
    assert.ok(Math.abs(overview() - 0.45) < 1e-9);
    assert.ok(Math.abs(lineSum() - 0.45) < 1e-9);
    storage.deleteHomeSessions([{ sessionId: 'd', key: 'session:d' }]);
    drain();
    assert.ok(Math.abs(overview() - 0.45) < 1e-9, 'overview must stay 0.45 after archiving clone');
    assert.ok(Math.abs(lineSum() - 0.45) < 1e-9, 'row sum must stay 0.45');
    const trash = rows('trash').find((row) => row.key === 'session:d');
    assert.ok(Math.abs(Number(trash?.cost?.amount ?? 0) - 0.15) < 1e-9);
  } finally {
    storage.close();
  }
});

test('snapshotSessionCostTotal hits session_cost_totals cache and sourceHistoryCoverage scopes by session_id', () => {
  const storage = new Storage(':memory:');
  try {
    storage.create({
      id: 'rec-cache-hit',
      sessionId: 'cached-session',
      createdAt: '2026-11-18T00:00:00Z',
      request: { messages: [{ role: 'user', content: 'hi' }] },
      summary: { firstUser: 'hi', model: 'gpt-4o' },
    });
    storage.complete('rec-cache-hit', {
      status: 'complete',
      rawResponse: 'raw',
      response: {
        model: 'gpt-4o',
        usage: { prompt_tokens: 1000, completion_tokens: 500 },
        messages: [{ role: 'assistant', content: 'ok' }],
      },
      summary: {
        responseModel: 'gpt-4o',
        usage: { prompt_tokens: 1000, completion_tokens: 500 },
        complete: true,
      },
    });
    // Populate session_cost_totals via overview calculation
    const totals = storage.listSessionCostTotals();
    assert.equal(totals.length, 1);

    const internal = storage as unknown as {
      db: DatabaseSync;
      costContext(): Parameters<
        typeof import('../src/storage-costs.ts').snapshotSessionCostTotal
      >[0];
      home(): unknown;
    };
    // Tamper the cached summary with a sentinel amount while keeping the real fingerprint:
    // a cache hit in snapshotSessionCostTotal must return the sentinel rather than recomputing.
    const cachedRow = internal.db
      .prepare('SELECT fingerprint, summary FROM session_cost_totals WHERE scope = ?')
      .get('session:cached-session') as { fingerprint?: string; summary?: string } | undefined;
    assert.ok(cachedRow?.fingerprint && cachedRow.summary);
    const parsed = JSON.parse(cachedRow.summary) as { amount: number };
    parsed.amount = 123.456;
    internal.db
      .prepare('UPDATE session_cost_totals SET summary = ? WHERE scope = ?')
      .run(JSON.stringify(parsed), 'session:cached-session');

    const snapshot = (
      storage as unknown as {
        homeContext(): {
          snapshotSessionCostTotal(
            key: string,
            sessionId: string,
            sourceId: string | null,
            isConflictRow: boolean,
          ): { amount: number };
          sourceHistoryCoverage(sourceId: string): string[];
        };
      }
    )
      .homeContext()
      .snapshotSessionCostTotal('session:cached-session', 'cached-session', null, false);
    assert.equal(snapshot.amount, 123.456);

    // Verify sourceHistoryCoverage still collects pi-history keys when scoped via pi_sources.session_id
    storage.putPiSource({
      id: 'src-indexed',
      sessionId: 'cached-session',
      path: '/src-indexed.jsonl',
      root: '/',
      identity: 'src-indexed',
      status: 'available',
    });
    storage.create({
      id: 'hist-indexed',
      sessionId: 'cached-session',
      createdAt: '2026-11-18T00:00:05Z',
      request: { messages: [{ role: 'user', content: 'hist' }] },
      summary: {
        firstUser: 'hist',
        model: 'gpt-4o',
        source: 'pi-history',
        piHistory: {
          sourceId: 'src-indexed',
          entryId: 'entry-1',
          contentHash: 'hash-1',
          captureFallback: false,
        },
      },
    });
    const keys = (
      storage as unknown as {
        homeContext(): { sourceHistoryCoverage(sourceId: string): string[] };
      }
    )
      .homeContext()
      .sourceHistoryCoverage('src-indexed');
    assert.equal(keys.length, 1);
    assert.match(keys[0] ?? '', /entry-1/);
  } finally {
    storage.close();
  }
});

test('overview totals attach workspace cwd, preserve it across delete/purge, and filter via /api/home/overview?cwd=', async () => {
  const { filterOverviewTotalsByCwd } = await import('../src/storage-costs.ts');
  const { createLoomServer } = await import('../src/server.ts');
  const dir = mkdtempSync(join(tmpdir(), 'loom-overview-cwd-'));
  const dataDir = join(dir, 'data');
  const loom = createLoomServer({
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    codexRoots: [],
    openclawRoots: [],
    antigravityRoots: [],
  });
  await loom.ready();
  await new Promise<void>((resolve) => loom.listen(0, '127.0.0.1', resolve));
  const addr = loom.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const ingest = async (sessionId: string, cwd: string | undefined, inputTokens: number) => {
      const res = await fetch(`${baseUrl}/api/agents/openclaw/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          requestId: `req-${sessionId}`,
          ...(cwd ? { cwd } : {}),
          model: 'gpt-4o',
          createdAt: '2026-11-01T00:00:00Z',
          request: { model: 'gpt-4o', messages: [{ role: 'user', content: `hello ${sessionId}` }] },
          response: {
            assistantTexts: ['ok'],
            usage: { input: inputTokens, output: 100, cacheRead: 0, total: inputTokens + 100 },
            complete: true,
          },
        }),
      });
      assert.equal(res.status, 202);
    };
    await ingest('sess-alpha', '/work/alpha', 1_000);
    await ingest('sess-beta', '/work/beta', 2_000);
    await ingest('sess-none', undefined, 500);

    // Wait for all 3 records to finish committing and overview to converge.
    let allOverview: { totals: Array<{ totalTokens?: number; cwd?: string | null }> | null } = {
      totals: null,
    };
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      await fetch(`${baseUrl}/api/cost-totals`);
      const res = await fetch(`${baseUrl}/api/home/overview`);
      allOverview = (await res.json()) as typeof allOverview;
      if (allOverview.totals && allOverview.totals.length === 3) break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(allOverview.totals?.length, 3);
    assert.equal(filterOverviewTotalsByCwd(allOverview.totals as never, '/work/alpha')?.length, 1);
    assert.equal(filterOverviewTotalsByCwd(allOverview.totals as never, '__none__')?.length, 1);

    const alphaRes = await fetch(
      `${baseUrl}/api/home/overview?cwd=${encodeURIComponent('/work/alpha')}`,
    );
    assert.equal(alphaRes.status, 200);
    const alphaOverview = (await alphaRes.json()) as {
      cwd?: string;
      totals: Array<{ totalTokens?: number; cwd?: string }>;
    };
    assert.equal(alphaOverview.cwd, '/work/alpha');
    assert.equal(alphaOverview.totals.length, 1);
    assert.equal(alphaOverview.totals[0]?.totalTokens, 1_100);
    assert.equal(alphaOverview.totals[0]?.cwd, '/work/alpha');

    const noneRes = await fetch(`${baseUrl}/api/home/overview?cwd=__none__`);
    const noneOverview = (await noneRes.json()) as {
      totals: Array<{ totalTokens?: number; cwd?: string }>;
    };
    assert.equal(noneOverview.totals.length, 1);
    assert.equal(noneOverview.totals[0]?.totalTokens, 600);
    assert.equal(noneOverview.totals[0]?.cwd, undefined);

    // Soft-delete & permanently purge sess-alpha -> its historical cost still stays scoped to /work/alpha.
    const delRes = await fetch(`${baseUrl}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: 'sess-alpha' }] }),
    });
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as { deleted?: string[] };
    assert.deepEqual(delBody.deleted, ['sess-alpha']);
    const purgeRes = await fetch(`${baseUrl}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: 'sess-alpha' }] }),
    });
    assert.equal(purgeRes.status, 200);
    const purgeBody = (await purgeRes.json()) as { purged?: string[] };
    assert.equal(purgeBody.purged?.length, 1);
    await fetch(`${baseUrl}/api/cost-totals`);

    let alphaAfterPurge: { totals: Array<{ totalTokens?: number; cwd?: string }> } = {
      totals: [],
    };
    const purgeDeadline = Date.now() + 5_000;
    while (Date.now() < purgeDeadline) {
      alphaAfterPurge = (await (
        await fetch(`${baseUrl}/api/home/overview?cwd=${encodeURIComponent('/work/alpha')}`)
      ).json()) as typeof alphaAfterPurge;
      if (alphaAfterPurge.totals.length === 1) break;
      await fetch(`${baseUrl}/api/cost-totals`);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(alphaAfterPurge.totals.length, 1);
    assert.equal(alphaAfterPurge.totals[0]?.totalTokens, 1_100);
    assert.equal(alphaAfterPurge.totals[0]?.cwd, '/work/alpha');

    // Warm the home index so the workspace fast path below is indexed rather than pending.
    await fetch(`${baseUrl}/api/home/sessions?format=summary`);
    const betaDeadline = Date.now() + 5_000;
    while (Date.now() < betaDeadline) {
      const probe = (await (
        await fetch(`${baseUrl}/api/home/overview?cwd=${encodeURIComponent('/work/beta')}`)
      ).json()) as { stale?: boolean };
      if (!probe.stale) break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }

    // Verify fast indexed workspace overview works even when overview:snapshot is stale/pre-upgrade (no hasCwd)
    // and without re-running full-database listSessionCostTotals.
    const betaRes = await fetch(
      `${baseUrl}/api/home/overview?cwd=${encodeURIComponent('/work/beta')}`,
    );
    assert.equal(betaRes.status, 200);
    const betaOverview = (await betaRes.json()) as {
      stale: boolean;
      totals: Array<{ totalTokens?: number; cwd?: string }>;
    };
    assert.equal(betaOverview.stale, false);
    assert.equal(betaOverview.totals.length, 1);
    assert.equal(betaOverview.totals[0]?.totalTokens, 2_100);
    assert.equal(betaOverview.totals[0]?.cwd, '/work/beta');
  } finally {
    loom.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      loom.close((error) => (error ? reject(error) : resolve())),
    );
    await loom.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('homeOverviewSnapshot(cwd) serves indexed workspace totals immediately even when overview:snapshot lacks cwd metadata', () => {
  const storage = new Storage(':memory:');
  try {
    const capture = (
      id: string,
      sessionId: string,
      cwd: string | undefined,
      inputTokens: number,
    ) => {
      storage.create({
        id,
        sessionId,
        createdAt: '2026-11-01T00:00:00Z',
        request: { messages: [{ role: 'user', content: id }] },
        summary: { firstUser: id, model: 'gpt-4o', ...(cwd ? { cwd } : {}) },
      });
      storage.complete(id, {
        status: 'complete',
        rawResponse: 'ok',
        response: {
          model: 'gpt-4o',
          usage: {
            prompt_tokens: inputTokens,
            completion_tokens: 100,
            total_tokens: inputTokens + 100,
          },
          messages: [{ role: 'assistant', content: 'ok' }],
        },
        summary: {
          responseModel: 'gpt-4o',
          usage: {
            prompt_tokens: inputTokens,
            completion_tokens: 100,
            total_tokens: inputTokens + 100,
          },
          complete: true,
        },
      });
    };
    capture('r-a', 's-a', '/work/fast-a', 1000);
    capture('r-b', 's-b', '/work/fast-b', 3000);
    for (let i = 0; i < 50; i++) if (!storage.refreshHomeCache(20).pending) break;
    storage.listSessionCostTotals();

    // Simulate a legacy pre-upgrade overview:snapshot whose revision has no hasCwd flag and whose entries lack cwd.
    const db = (storage as unknown as { db: DatabaseSync }).db;
    db.prepare(
      "UPDATE session_cost_totals SET summary = ?, revision = ? WHERE scope = 'overview:snapshot'",
    ).run(
      JSON.stringify([{ amount: 99, covered: 1, count: 1, totalTokens: 999999 }]),
      JSON.stringify({ generatedAt: '2026-11-01T00:00:00Z', revision: 'legacy-rev' }),
    );

    const alpha = storage.homeOverviewSnapshot('/work/fast-a');
    assert.equal(alpha.stale, false);
    assert.equal(alpha.totals?.length, 1);
    assert.equal(alpha.totals?.[0]?.totalTokens, 1100);
    assert.equal(alpha.totals?.[0]?.cwd, '/work/fast-a');

    const beta = storage.homeOverviewSnapshot('/work/fast-b');
    assert.equal(beta.totals?.length, 1);
    assert.equal(beta.totals?.[0]?.totalTokens, 3100);
    assert.equal(beta.totals?.[0]?.cwd, '/work/fast-b');
  } finally {
    storage.close();
  }
});

test('mixed responseId Pi offline/history copies count once in totals and trash snapshots', () => {
  const timestamp = '2026-11-01T00:00:00Z';
  const model = 'workbuddy/deepseek-v4.1-flash';
  const responseModel = 'deepseek/deepseek-v4.1-flash';
  const single = 0.15;
  const sessionId = 'mixed-response-id-session';
  const usage = {
    input: 1_000_000,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 1_000_000,
  };
  const raw = (responseId: string | undefined) => ({
    type: 'message',
    message: {
      role: 'assistant',
      model,
      responseModel,
      ...(responseId === undefined ? {} : { responseId }),
      usage,
      content: [{ type: 'text', text: 'R1' }],
    },
  });
  const near = (actual: number, expected: number) =>
    assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
  for (const offlineId of [undefined, '', 'R1']) {
    for (const historyId of [undefined, '', 'R1']) {
      const storage = new Storage(':memory:');
      const drain = () => {
        for (let i = 0; i < 100; i++) if (!storage.refreshHomeCache(10).pending) return;
        assert.fail('home cache did not drain');
      };
      try {
        storage.putPiSource({
          id: 'p1',
          sessionId,
          path: '/p1',
          root: '/',
          identity: 'p1',
          status: 'missing',
        });
        assert.equal(
          storage.replayPiRequestOutcome({
            id: '11111111-1111-4111-8111-111111111111',
            sessionId,
            branchId: 'u1',
            createdAt: timestamp,
            request: { model, messages: [{ role: 'user', content: 'R1' }] },
            assistant: {
              role: 'assistant',
              content: [{ type: 'text', text: 'R1' }],
              model,
              responseModel,
              stopReason: 'stop',
              ...(offlineId === undefined ? {} : { responseId: offlineId }),
              usage,
            },
          }).kind,
          'saved',
        );
        if (offlineId === '') {
          const db = (storage as unknown as { db: DatabaseSync }).db;
          const stored = db
            .prepare(
              "SELECT json_extract(summary,'$.responseId') AS responseId FROM records WHERE id=?",
            )
            .get('11111111-1111-4111-8111-111111111111') as
            | { responseId: string | null }
            | undefined;
          assert.equal(stored?.responseId, null);
        }
        storage.commitPiBatch({
          sourceId: 'p1',
          generation: 0,
          expectedOffset: 0,
          offset: 2,
          entries: [
            {
              id: 'u1',
              parentId: null,
              type: 'message',
              timestamp,
              offset: 0,
              raw: { type: 'message', message: { role: 'user', content: 'R1' } },
            },
            {
              id: 'h1',
              parentId: 'u1',
              type: 'message',
              timestamp,
              offset: 1,
              raw: raw(historyId),
            },
          ],
        });
        const parsed = parsePiHistory(
          Buffer.from(
            `${[
              { type: 'session', version: 3, id: 'a' },
              {
                type: 'message',
                id: 'u1',
                parentId: null,
                timestamp,
                message: { role: 'user', content: 'R1' },
              },
              { ...raw(historyId), id: 'h1', parentId: 'u1', timestamp },
            ]
              .map((row) => JSON.stringify(row))
              .join('\n')}\n`,
          ),
        );
        const [imported] = [...reconstructPiRequests({ id: 'p1', sessionId }, parsed.entries)];
        assert(imported);
        assert.equal(storage.importPiRequest(imported), 'imported');
        const totals = storage.listSessionCostTotals();
        assert.equal(
          totals.length,
          1,
          `forms offline=${String(offlineId)} history=${String(historyId)}`,
        );
        assert.equal(totals[0]?.count, 1);
        assert.equal(totals[0]?.covered, 1);
        near(totals[0]?.amount ?? 0, single);
        const sessionKey = `session:${sessionId}`;
        storage.deleteHomeSessions([{ sessionId, key: sessionKey }]);
        drain();
        const trash = storage
          .homeSummaryPage(0, 20, 'updated', 'desc', '', 'trash')
          .rows.find((row) => row.key === sessionKey);
        assert.equal(trash?.cost.count, 1);
        near(Number(trash?.cost.amount ?? -1), single);
      } finally {
        storage.close();
      }
    }
  }
});

test('Pi copy dedup aggregation change invalidates cached session cost totals', () => {
  const sessionId = 'pi-copy-dedup-cache-session';
  const storage = new Storage(':memory:');
  try {
    storage.create({
      id: 'r1',
      sessionId,
      createdAt: '2027-11-01T01:00:00Z',
      request: {},
    });
    storage.complete('r1', {
      status: 'complete',
      response: {
        model: 'deepseek-flash',
        usage: {
          prompt_tokens: 1_000_000,
          completion_tokens: 0,
          prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        },
      },
      rawResponse: '',
    });
    const initial = storage.listSessionCostTotals();
    assert.equal(initial.length, 1);
    assert.equal(initial[0]?.count, 1);
    const oldVersion = costCacheVersion.replace(':pi-copy-dedup-v1', '');
    assert.notEqual(
      oldVersion,
      costCacheVersion,
      'costCacheVersion must bump across the Pi copy dedup aggregation change',
    );
    const db = (storage as unknown as { db: DatabaseSync }).db;
    const scope = `session:${sessionId}`;
    const cached = db
      .prepare('SELECT fingerprint FROM session_cost_totals WHERE scope = ?')
      .get(scope) as { fingerprint?: string } | undefined;
    assert(cached?.fingerprint);
    const sessionRevision = db
      .prepare('SELECT revision FROM home_session_versions WHERE session_id = ?')
      .get(sessionId) as { revision?: string | number } | undefined;
    const oldFingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          `${oldVersion}:model-usage-v2:model-v4`,
          undefined,
          undefined,
          undefined,
          '',
          String(sessionRevision?.revision ?? 0),
        ]),
      )
      .digest('hex');
    db.prepare('UPDATE session_cost_totals SET fingerprint = ?, summary = ? WHERE scope = ?').run(
      oldFingerprint,
      JSON.stringify({ amount: 99, covered: 1, count: 1 }),
      scope,
    );
    const recomputed = storage.listSessionCostTotals();
    assert.equal(recomputed.length, 1);
    assert.equal(recomputed[0]?.count, 1);
    assert.ok(Math.abs((recomputed[0]?.amount ?? 0) - 0.3) < 1e-9);
  } finally {
    storage.close();
  }
});
