import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { Storage } from '../src/storage.ts';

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
    const cost = migrated.listPiEntries('p')[0]?.cost;
    assert.equal(cost?.amount, 2);
    assert.equal(cost?.model, 'gpt-6.1-terra');
    migrated.close();
    const reopened = new Storage(path);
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
    assert.equal(
      storage.saveRequestCost('r1', { ...snapshot, priceVersion: 'v2' }).priceVersion,
      'v2',
    );
    assert.throws(() => storage.saveRequestCost('missing', snapshot));
  } finally {
    storage.close();
  }
});

test('version 6 upgrade and worker preserve snapshots across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-cost-'));
  const path = join(dir, 'db.sqlite');
  let storage: AsyncStorage | undefined;
  try {
    new Storage(path).close();
    const old = new DatabaseSync(path);
    old.exec('DROP TABLE request_costs; DROP TABLE pi_costs; PRAGMA user_version = 6');
    old.close();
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
    assert.ok(readdirSync(dir).some((name) => name.includes('.backup-')));
  } finally {
    await storage?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
