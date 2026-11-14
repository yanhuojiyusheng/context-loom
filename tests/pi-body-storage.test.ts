import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Storage } from '../src/storage.ts';

const source = {
  id: 'source',
  sessionId: 'session',
  path: '/synthetic/file',
  root: '/synthetic',
  identity: 'device:inode',
  status: 'available',
};
const timestamp = '2026-11-01T01:00:00Z';
const entry = (id: string, offset: number, raw: unknown = { id }) => ({
  id,
  parentId: null,
  type: 'message',
  timestamp,
  offset,
  raw,
});
const assistant = (id: string, text: string) => ({
  id,
  type: 'message',
  timestamp,
  message: {
    role: 'assistant',
    model: 'deepseek-flash',
    content: [
      { type: 'text', text },
      { type: 'image', data: 'iVBORw0KGgoAAA'.repeat(2000), mimeType: 'image/png' },
    ],
    usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000 },
  },
  unknownField: { nested: ['kept', { order: 'z-then-a' }] },
});

function withStorage(fn: (storage: Storage, path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'loom-pi-body-'));
  const path = join(dir, 'db.sqlite');
  const storage = new Storage(path);
  try {
    storage.putPiSource(source);
    fn(storage, path);
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const bodyCount = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM pi_entry_bodies').get()?.n);
  } finally {
    db.close();
  }
};

test('committed entries read back losslessly from their compressed bodies', () =>
  withStorage((storage, path) => {
    const raw = assistant('a', '你好，世界 / hello');
    storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 10,
      entries: [entry('a', 0, raw), { ...entry('b', 5), type: 'custom' }],
      checkpoint: { hash: 'prefix-10' },
    });
    const entries = storage.listPiEntries(source.id);
    assert.deepEqual(
      entries.map((item) => [item.id, item.offset]),
      [
        ['a', 0],
        ['b', 5],
      ],
    );
    // 未知字段、字段顺序与图片负载都必须原样返回，费用快照与哈希沿用条目表。
    const [first, second] = entries;
    assert.ok(first && second);
    assert.deepEqual(first.raw, raw);
    assert.equal(first.cost?.amount, 0.15);
    assert.equal(second.raw && typeof second.raw === 'object', true);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const stored = db
        .prepare('SELECT hash FROM pi_entries WHERE source_id = ? AND id = ?')
        .get(source.id, 'a');
      assert.match(String(stored?.hash), /^[0-9a-f]{64}$/);
    } finally {
      db.close();
    }
    assert.equal(storage.listPiEntries(source.id, 0).length, 1);
    assert.equal(storage.listPiEntries(source.id, -1, 1).length, 1);
  }));

test('preview reads the stored projection instead of entry text', () =>
  withStorage((storage) => {
    storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 20,
      entries: [
        entry('user', 0, { type: 'message', message: { role: 'user', content: 'a plain string' } }),
        entry('blocks', 10, {
          type: 'message',
          message: { role: 'user', content: [{ type: 'text', text: 'x'.repeat(1200) }] },
        }),
        entry('none', 15, { type: 'message', message: { role: 'toolResult' } }),
      ],
    });
    const previews = storage.listPiEntryPreview(source.id);
    assert.deepEqual(
      previews.map((row) => [row.id, String(row.text)]),
      [
        ['user', 'a plain string'],
        ['blocks', 'x'.repeat(1000)],
        ['none', 'null'],
      ],
    );
  }));

test('body rows follow their entries through copy, merge, discard and prune', () =>
  withStorage((storage, path) => {
    storage.commitPiBatch({
      sourceId: source.id,
      generation: 0,
      expectedOffset: 0,
      offset: 30,
      entries: [entry('a', 0), entry('b', 10), entry('c', 20)],
      checkpoint: { hash: 'prefix-30' },
    });
    const copy = storage.beginPiGeneration(source.id);
    assert.equal(storage.copyPiGenerationBatch(source.id, 0, copy, 0, 2, { hash: 'copy' }), 20);
    assert.equal(bodyCount(path), 5);
    const copied = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(
        Number(
          copied.prepare('SELECT COUNT(*) AS n FROM pi_entry_bodies WHERE generation = ?').get(copy)
            ?.n,
        ),
        2,
      );
    } finally {
      copied.close();
    }

    // 合并靠 ON UPDATE CASCADE 带走正文：旧 generation 不能留下任何正文。
    const staging = storage.stagePiAppend(source.id, 0, 30, 'prefix-30');
    storage.commitPiBatch({
      sourceId: source.id,
      generation: staging,
      expectedOffset: 30,
      offset: 40,
      entries: [entry('d', 30)],
      checkpoint: { hash: 'prefix-40' },
    });
    storage.mergePiGeneration({
      sourceId: source.id,
      generation: staging,
      baseGeneration: 0,
      baseOffset: 30,
      baseHash: 'prefix-30',
    });
    assert.equal(bodyCount(path), 6);
    assert.deepEqual(
      storage.listPiEntries(source.id).map((item) => item.id),
      ['a', 'b', 'c', 'd'],
    );

    // 裁剪只删条目批次，正文随 FK 一起删；代删掉后正文必须为空，否则外键会拦住删代。
    storage.discardPiGeneration(source.id, copy);
    assert.equal(bodyCount(path), 4);
    storage.activatePiGeneration(source.id, 0);
    while (storage.prunePiGenerations(source.id, 1));
    assert.deepEqual(
      storage.listPiEntries(source.id).map((item) => item.id),
      ['a', 'b', 'c', 'd'],
    );
    assert.equal(bodyCount(path), 4);
  }));

test('a failed commit leaves neither projection rows nor orphan bodies', () =>
  withStorage((storage, path) => {
    assert.throws(
      () =>
        storage.commitPiBatch({
          sourceId: source.id,
          generation: 0,
          expectedOffset: 0,
          offset: 10,
          entries: [entry('a', 0), entry('a', 5)],
        }),
      /UNIQUE constraint failed/,
    );
    assert.equal(bodyCount(path), 0);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM pi_entries').get()?.n), 0);
      const fk = db.prepare('PRAGMA foreign_key_list(pi_entry_bodies)').all();
      assert.deepEqual(
        fk.map((row) => [row.table, row.from, row.to, row.on_delete, row.on_update]),
        [
          ['pi_entries', 'source_id', 'source_id', 'CASCADE', 'CASCADE'],
          ['pi_entries', 'generation', 'generation', 'CASCADE', 'CASCADE'],
          ['pi_entries', 'id', 'id', 'CASCADE', 'CASCADE'],
          ['content_objects', 'body', 'id', 'NO ACTION', 'NO ACTION'],
        ],
      );
    } finally {
      db.close();
    }
  }));

test('costs, clone identity and the home list survive damaged compressed bodies', () =>
  withStorage((storage, path) => {
    const parent = {
      id: 'parent',
      sessionId: 'parent-session',
      path: '/synthetic/parent',
      root: '/synthetic',
      identity: 'device:parent',
      status: 'available',
    };
    const clone = {
      id: 'clone',
      sessionId: 'clone-session',
      path: '/synthetic/clone',
      root: '/synthetic',
      identity: 'device:clone',
      status: 'available',
    };
    const reply = {
      type: 'message',
      message: {
        role: 'assistant',
        model: 'deepseek-flash',
        content: [{ type: 'text', text: 'copied reply' }],
        usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    };
    const shared = {
      id: 'shared',
      parentId: null,
      type: 'message',
      timestamp,
      offset: 0,
      raw: reply,
    };
    for (const [item, checkpoint] of [
      [parent, { hash: 'parent' }],
      [
        clone,
        {
          hash: 'clone',
          header: { type: 'session', id: 'clone', version: 3, parentSession: '/synthetic/parent' },
        },
      ],
    ] as const) {
      storage.putPiSource(item);
      storage.commitPiBatch({
        sourceId: item.id,
        generation: 0,
        expectedOffset: 0,
        offset: 1,
        entries: [shared],
        checkpoint,
      });
    }
    const hash = createHash('sha256').update(JSON.stringify(reply)).digest('hex');
    // Damage every body and drop the derived caches, including the saved snapshots: anything that
    // recomputes now must read the projection columns, not the entries.
    const damaged = new DatabaseSync(path);
    try {
      damaged
        .prepare(
          'UPDATE content_objects SET body = ? WHERE id IN (SELECT body FROM pi_entry_bodies)',
        )
        .run(Buffer.from('not a deflated body'));
      assert.equal(
        Number(damaged.prepare('SELECT COUNT(*) AS n FROM pi_entry_bodies').get()?.n),
        2,
      );
      damaged.exec(
        'DELETE FROM pi_costs; DELETE FROM pi_cost_views; DELETE FROM session_cost_totals;',
      );
    } finally {
      damaged.close();
    }
    // Projection-only readers keep working: cost records, batched cost preparation, clone identity.
    const records = storage.listPiCostRecords(parent.id);
    assert.deepEqual(
      records.map((row) => [row.id, row.contentHash, (row.cost as { amount: number }).amount]),
      [['shared', hash, 0.15]],
    );
    for (const item of storage.sessionCostPreparation()) {
      while (!storage.prepareSessionCostBatch(`token-${item.id}`, item.id, item.identity)) {}
    }
    const sources = storage.listPiSources();
    assert.deepEqual(sources.find((item) => item.id === 'parent')?.sessionCosts, {
      amount: 0.15,
      covered: 1,
      count: 1,
    });
    assert.deepEqual(sources.find((item) => item.id === 'clone')?.cloneCosts, {
      inherited: { amount: 0.15, covered: 1, count: 1 },
      current: { amount: 0, covered: 0, count: 0 },
    });
    // Full detail still needs the body, so damaged bytes must be reported instead of hidden.
    assert.throws(() => storage.listPiEntries(parent.id), /incorrect header check/);
  }));
