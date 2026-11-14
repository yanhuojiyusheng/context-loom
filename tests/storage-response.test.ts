import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { costCacheVersion } from '../src/cost.ts';
import { Storage } from '../src/storage.ts';
import { ContentStore } from '../src/storage-content.ts';

const usage = {
  prompt_tokens: 1_000_000,
  completion_tokens: 0,
  cached_tokens: 400_000,
  cache_write_tokens: 0,
};

function open(path = ':memory:') {
  const storage = new Storage(path);
  return { storage, db: (storage as unknown as { db: DatabaseSync }).db };
}

function recordColumns(db: DatabaseSync, id: string) {
  return db
    .prepare(
      `SELECT response, raw_response, raw_shared, response_model, response_usage
      FROM records WHERE id = ?`,
    )
    .get(id) as Record<string, unknown> | undefined;
}

test('完成的响应保存为压缩正文，完全相同的原始流只保留一份', () => {
  const { storage, db } = open();
  try {
    const raw = 'data: {"delta":"你好"}\n\ndata: [DONE]\n\n';
    const response = { raw, model: 'deepseek-flash', usage, complete: true };
    storage.create({ id: 'r', createdAt: '2026-11-01T01:00:00Z', request: {} });
    storage.complete('r', { status: 'complete', response, rawResponse: raw, summary: {} });

    const row = recordColumns(db, 'r');
    assert.ok(row && typeof row.response === 'number', '正文必须引用内容对象');
    assert.equal(new ContentStore(db).read(Number(row.response)), JSON.stringify(response));
    assert.equal(row.raw_response, null, '共享时不再保存第二份原始流');
    assert.equal(row.raw_shared, 1);
    assert.equal(row.response_model, JSON.stringify('deepseek-flash'));
    assert.equal(row.response_usage, JSON.stringify(usage));

    // 读取时在原位置还原原始流，字段顺序与自定义字段都不变。
    assert.equal(JSON.stringify(storage.get('r')?.response), JSON.stringify(response));
    assert.equal(storage.get('r')?.rawResponse, raw);
    assert.deepEqual(storage.getDetail('r')?.response, response);
  } finally {
    storage.close();
  }
});

test('不同的原始流与 response.raw 各自独立保存且都能读回', () => {
  const { storage, db } = open();
  try {
    const raw = 'data: {"delta":"完整"}\n\n';
    const response = { raw: '裁剪后的捕获', model: 'deepseek-flash' };
    storage.create({ id: 'r', createdAt: '2026-11-01T01:00:00Z', request: {} });
    storage.complete('r', { status: 'complete', response, rawResponse: raw, summary: {} });

    const row = recordColumns(db, 'r');
    assert.equal(row?.raw_shared, 0);
    assert.equal(typeof row?.raw_response, 'number');
    assert.equal(storage.get('r')?.rawResponse, raw);
    assert.deepEqual(storage.get('r')?.response, response);
  } finally {
    storage.close();
  }
});

test('任意 JSON 响应（null、数组、字符串、自定义字段）往返一致', () => {
  const { storage } = open();
  try {
    const values: unknown[] = [
      null,
      [],
      [1, 'two', { three: 3 }],
      'plain string',
      42,
      true,
      {},
      { zeta: 1, alpha: { second: true, first: false }, raw: '' },
    ];
    for (const [index, value] of values.entries()) {
      const id = `r${index}`;
      storage.create({ id, createdAt: '2026-11-01T01:00:00Z', request: {} });
      storage.complete(id, { status: 'complete', response: value, rawResponse: 'raw\n' });
      assert.deepEqual(storage.get(id)?.response, value);
      assert.deepEqual(storage.getDetail(id)?.response, value);
      assert.equal(storage.get(id)?.rawResponse, 'raw\n');
    }
  } finally {
    storage.close();
  }
});

test('列表与费用路径不解析响应正文，缓存版本失效后仍能重算费用', () => {
  const { storage, db } = open();
  try {
    // 工作日高峰时段：费用确定，便于断言重算结果。
    storage.create({ id: 'r', createdAt: '2026-11-02T01:00:00Z', request: {} });
    storage.complete('r', {
      status: 'complete',
      response: { model: 'deepseek-flash', usage, complete: true },
      rawResponse: '',
    });
    // 缓存快照与「费用未知」标记都过期：费用必须从投影重算。
    db.exec(
      `DELETE FROM request_costs;
      INSERT INTO request_cost_unavailable (record_id, version) VALUES ('r', 'stale-version');`,
    );
    // 正文换成不可解压的字节：只有真正读取正文的路径才会失败。
    db.exec(
      `UPDATE content_objects SET body = X'00000000' WHERE id IN (SELECT response FROM records UNION SELECT raw_response FROM records)`,
    );

    const item = storage.list()[0];
    assert.ok(item);
    assert.equal(item.status, 'complete');
    assert.equal((item.summary.cost as { model: string; amount: number }).model, 'deepseek-flash');
    assert.equal((item.summary.cost as { amount: number }).amount, 0.1824);

    const persisted = storage.list(undefined, true)[0];
    assert.ok(persisted);
    assert.equal((persisted.summary.cost as { amount: number }).amount, 0.1824);
    assert.equal(Number(db.prepare('SELECT count(*) AS n FROM request_costs').get()?.n), 1);
    assert.notEqual(costCacheVersion, 'stale-version');
  } finally {
    storage.close();
  }
});

test('缺少或非法的 model/usage 保持未知费用，不写成 0', () => {
  const { storage, db } = open();
  try {
    const cases: [string, unknown][] = [
      ['missing', { complete: true }],
      ['noModel', { usage }],
      ['noUsage', { model: 'deepseek-flash' }],
      ['stringUsage', { model: 'deepseek-flash', usage: 'not numbers' }],
      ['array', [{ model: 'deepseek-flash', usage }]],
      ['null', null],
    ];
    for (const [id, response] of cases) {
      storage.create({ id, createdAt: '2026-11-01T01:00:00Z', request: {} });
      storage.complete(id, { status: 'complete', response, rawResponse: '' });
      const row = recordColumns(db, id);
      if (response === null || Array.isArray(response)) {
        assert.equal(row?.response_model, null);
        assert.equal(row?.response_usage, null);
      }
    }
    for (const item of storage.list()) {
      assert.equal(item.summary.cost, undefined, `${item.id} 的费用应为未知`);
    }
  } finally {
    storage.close();
  }
});

test('投影与正文在同一事务写入，失败时都不留下', () => {
  const { storage, db } = open();
  try {
    storage.create({ id: 'r', createdAt: '2026-11-01T01:00:00Z', request: {} });
    const circular: Record<string, unknown> = { model: 'deepseek-flash', usage };
    circular.self = circular;
    assert.throws(() =>
      storage.complete('r', { status: 'complete', response: circular, rawResponse: '' }),
    );
    const row = recordColumns(db, 'r');
    assert.equal(row?.response, null);
    assert.equal(row?.raw_response, null);
    assert.equal(row?.raw_shared, 0);
    assert.equal(row?.response_model, null);
    assert.equal(row?.response_usage, null);
    assert.equal(storage.get('r')?.status, 'in_progress');
  } finally {
    storage.close();
  }
});

test('详情读取不解压原始流', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-record-detail-'));
  const path = join(dir, 'db.sqlite');
  const { storage, db } = open(path);
  try {
    const response = { raw: '裁剪', model: 'deepseek-flash' };
    storage.create({ id: 'r', createdAt: '2026-11-01T01:00:00Z', request: {} });
    storage.complete('r', { status: 'complete', response, rawResponse: '完整\n', summary: {} });
    db.exec(
      `UPDATE content_objects SET body = X'00000000' WHERE id = (SELECT raw_response FROM records WHERE id='r')`,
    );
    assert.deepEqual(storage.getDetail('r')?.response, response);
    assert.equal(storage.list().length, 1);
    // 只有需要原始流的路径才会读到这份坏数据。
    assert.throws(() => storage.get('r'));
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
