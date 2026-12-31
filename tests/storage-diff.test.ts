import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { compareRequestText } from '../src/request-diff.ts';
import { createLoomServer } from '../src/server.ts';
import { Storage } from '../src/storage.ts';
import { compareSequences } from '../src/storage-diff.ts';

test('标识差异覆盖重复元素、插入、删除和重排，操作可以精确重建另一侧', () => {
  const cases: [string[], string[]][] = [
    [[], ['a']],
    [
      ['a', 'b'],
      ['a', 'b', 'c'],
    ],
    [
      ['a', 'b', 'c'],
      ['x', 'a', 'b', 'c'],
    ],
    [
      ['a', 'b', 'c'],
      ['c', 'a', 'b'],
    ],
    [
      ['a', 'b', 'a', 'c'],
      ['a', 'c', 'b', 'a'],
    ],
    [
      ['a', 'b', 'c', 'd', 'e'],
      ['a', 'x', 'c', 'y', 'e'],
    ],
    [['a'], []],
  ];
  for (const [before, after] of cases) {
    const changes = compareSequences(before, after);
    const restored = [...before];
    for (const change of [...changes].reverse())
      restored.splice(change.beforeIndex, change.removed.length, ...change.added);
    assert.deepEqual(restored, after);
  }
  assert.deepEqual(compareSequences(['a', 'b'], ['a', 'b', 'c']), [
    { beforeIndex: 2, afterIndex: 2, removed: [], added: ['c'] },
  ]);
});

test('比较只读清单和哈希，损坏正文不影响对比；跨会话拒绝，原始和转发可分别比较', () => {
  const storage = new Storage(':memory:');
  const db = (storage as unknown as { db: DatabaseSync }).db;
  try {
    storage.create({
      id: 'a',
      sessionId: 's',
      createdAt: '1',
      request: { messages: [{ content: 'a' }], temperature: 1 },
      forwardedRequest: { messages: [{ content: 'a' }], temperature: 0 },
    });
    storage.create({
      id: 'b',
      sessionId: 's',
      createdAt: '2',
      request: { messages: [{ content: 'a' }, { content: 'b' }], temperature: 2 },
      forwardedRequest: { messages: [{ content: 'a' }, { content: 'b' }], temperature: 0 },
    });
    storage.create({ id: 'c', sessionId: 'other', createdAt: '3', request: {} });
    db.exec("UPDATE content_objects SET body=X'0000' WHERE id IN (SELECT content FROM units)");
    const diff = storage.compareRequests('a', 'b');
    assert.ok(diff);
    assert.equal(diff.equal, false);
    assert.equal(diff.fields.find((f) => f.key === 'messages')?.kind, 'references');
    assert.equal(diff.fields.find((f) => f.key === 'temperature')?.kind, 'value');
    assert.equal(
      storage.compareRequests('a', 'b', 'forwarded')?.fields.some((f) => f.key === 'temperature'),
      false,
    );
    assert.equal(storage.compareRequests('a', 'a')?.equal, true);
    assert.equal(storage.compareRequests('missing', 'b'), undefined);
    assert.throws(() => storage.compareRequests('a', 'c'), /same session/);
    assert.throws(() => storage.get('a'));
  } finally {
    storage.close();
  }
});

test('原生 Responses 输入保留分开的文本修改，末尾新增行标为追加', () => {
  const storage = new Storage(':memory:');
  try {
    storage.create({
      id: 'a',
      sessionId: 's',
      createdAt: '1',
      request: { input: '模式：快速\n保持这行\n语言：中文\n已有末尾\n' },
    });
    storage.create({
      id: 'b',
      sessionId: 's',
      createdAt: '2',
      request: { input: '模式：安全\n保持这行\n语言：英文\n已有末尾\n追加文本' },
    });
    const diff = storage.comparePreviousRequest('b');
    assert.equal(diff?.status, 'compared');
    assert.deepEqual(
      diff.changes.map(({ path, kind, before, after }) => [path, kind, before, after]),
      [
        ['input', 'edit', '快速', '安全'],
        ['input', 'edit', '中', '英'],
        ['input', 'append', undefined, '追加文本'],
      ],
    );
  } finally {
    storage.close();
  }
});

test('追加内容重复原来的最后一行时，仍按完整旧文本定位追加', () => {
  const before = '开头\n最后一行';
  const suffix = '结束\n最后一行';
  const diff = (old: string, current: string) =>
    compareRequestText([['input', 'value', old]], [['input', 'value', current]], () =>
      assert.fail('text input has no content refs'),
    );
  assert.deepEqual(
    diff(before, before + suffix).map(({ kind, after }) => [kind, after]),
    [['append', suffix]],
  );
  assert.deepEqual(
    diff(before + suffix, before).map(({ kind, before }) => [kind, before]),
    [['edit', suffix]],
  );
});

test('HTTP 对比接口绕过完整详情，校验参数并区分不存在和跨会话', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-diff-api-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const ids = [
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333',
  ];
  for (const [i, id] of ids.entries())
    await storage.create({
      id,
      sessionId: i === 2 ? 'other' : 's',
      createdAt: String(i),
      request: { messages: [{ content: String(i) }] },
    });
  const loom = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  await loom.ready();
  await new Promise<void>((resolve) => loom.listen(0, '127.0.0.1', resolve));
  const address = loom.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const url = `${base}/api/requests/diff?before=${ids[0]}&after=${ids[1]}`;
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { equal: boolean }).equal, false);
    assert.equal((await fetch(`${url}&version=unknown`)).status, 400);
    assert.equal((await fetch(url.replace(ids[1] ?? '', ids[2] ?? ''))).status, 400);
    assert.equal((await fetch(`${base}/api/requests/diff?before=invalid`)).status, 400);
    assert.equal(
      (await fetch(url.replace(ids[1] ?? '', '44444444-4444-4444-8444-444444444444'))).status,
      404,
    );
  } finally {
    loom.closeAllConnections();
    await new Promise<void>((resolve, reject) => loom.close((e) => (e ? reject(e) : resolve())));
    await loom.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('与同会话上一条实际转发请求比较，区分前文改动和末尾追加', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-previous-request-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const beforeId = '11111111-1111-4111-8111-111111111111';
  const afterId = '22222222-2222-4222-8222-222222222222';
  const offlineId = '33333333-3333-4333-8333-333333333333';
  const laterId = '44444444-4444-4444-8444-444444444444';
  const tool = { type: 'function', function: { name: 'read', description: 'Read files only' } };
  const assistant = { role: 'assistant', content: 'historical answer' };
  const last = { role: 'user', content: 'same tail' };
  const before = {
    tools: [tool],
    messages: [
      { role: 'system', content: 'Mode: fast. Keep safe.' },
      { role: 'user', content: 'obsolete question' },
      assistant,
      last,
    ],
  };
  const after = {
    tools: [tool, { type: 'function', function: { name: 'search' } }],
    messages: [
      { role: 'system', content: 'Mode: slow. Keep safe.' },
      assistant,
      { role: 'user', content: 'inserted earlier' },
      last,
      { role: 'user', content: 'new question' },
    ],
  };
  for (const [id, sessionId, createdAt, forwardedRequest, source] of [
    [beforeId, 's', '1', before, undefined],
    ['55555555-5555-4555-8555-555555555555', 'other', '2', after, undefined],
    [afterId, 's', '3', after, undefined],
    [offlineId, 's', '4', before, 'pi-offline'],
    [laterId, 's', '5', after, undefined],
  ] as const)
    await storage.create({
      id,
      sessionId,
      createdAt,
      request: {},
      forwardedRequest,
      summary: { source },
    });
  const loom = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  await loom.ready();
  await new Promise<void>((resolve) => loom.listen(0, '127.0.0.1', resolve));
  const address = loom.address();
  assert.ok(address && typeof address !== 'string');
  const compare = async (id: string) => {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/requests/${id}?compare=previous`,
    );
    assert.equal(response.status, 200);
    return (await response.json()) as {
      status: string;
      previousId?: string;
      changes: { path: string; kind: string; before?: string; after?: string }[];
    };
  };
  try {
    const diff = await compare(afterId);
    assert.equal(diff.status, 'compared');
    assert.equal(diff.previousId, beforeId);
    assert.deepEqual(
      diff.changes.map(({ path, kind }) => [path, kind]),
      [
        ['tools[1]', 'edit'],
        ['messages[0].content', 'edit'],
        ['messages[1]', 'edit'],
        ['messages[2]', 'edit'],
        ['messages[4]', 'append'],
      ],
    );
    assert.equal(diff.changes[1]?.before, 'fast');
    assert.equal(diff.changes[1]?.after, 'slow');
    assert.match(diff.changes[2]?.before ?? '', /obsolete question/);
    assert.equal(diff.changes[2]?.after, undefined);
    assert.match(diff.changes[3]?.after ?? '', /inserted earlier/);
    assert.match(diff.changes[4]?.after ?? '', /new question/);
    assert.equal((await compare(beforeId)).status, 'no-previous');
    assert.equal((await compare(laterId)).status, 'previous-not-captured');
  } finally {
    loom.closeAllConnections();
    await new Promise<void>((resolve, reject) => loom.close((e) => (e ? reject(e) : resolve())));
    await loom.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('comparePreviousRequest 返回规范化 contextChanges 和精确字符范围（含 Responses 协议）', () => {
  const storage = new Storage(':memory:');
  try {
    storage.create({
      id: 'resp-before',
      sessionId: 'sess-resp',
      createdAt: '2026-01-01T00:00:00Z',
      request: {
        model: 'gpt-5',
        instructions: 'You are a careful assistant.',
        input: [{ role: 'user', content: 'first prompt' }],
      },
    });
    storage.create({
      id: 'resp-after',
      sessionId: 'sess-resp',
      createdAt: '2026-01-01T00:00:01Z',
      request: {
        model: 'gpt-5',
        instructions: 'You are a strict assistant.',
        input: [
          { role: 'user', content: 'first prompt' },
          { role: 'user', content: 'second prompt' },
        ],
      },
    });
    const result = storage.comparePreviousRequest('resp-after');
    assert(result && result.status === 'compared');
    const sysEdit = result.contextChanges.find((c) => c.path === 'messages[0].content');
    assert(sysEdit);
    assert.equal(sysEdit.kind, 'edit');
    assert.equal(sysEdit.before, 'careful');
    assert.equal(sysEdit.after, 'strict');
    assert.deepEqual(sysEdit.range, { start: 10, end: 16 });
    assert.equal(
      'You are a strict assistant.'.slice(sysEdit.range.start, sysEdit.range.end),
      'strict',
    );
    const appended = result.contextChanges.find((c) => c.path === 'messages[2]');
    assert(appended);
    assert.equal(appended.kind, 'append');
    assert.match(appended.after ?? '', /second prompt/);
  } finally {
    storage.close();
  }
});

test('同一行或相邻行只改几个字时，按局部词/字精准切分差异而非高亮整段', () => {
  const storage = new Storage(':memory:');
  try {
    storage.create({
      id: 'inline-before',
      sessionId: 'sess-inline',
      createdAt: '2026-01-01T00:00:00Z',
      request: {
        messages: [
          {
            role: 'user',
            content: '[STEWARD ACTIVE team=9 running=7]\n陈宁(manager) · running',
          },
        ],
      },
    });
    storage.create({
      id: 'inline-after',
      sessionId: 'sess-inline',
      createdAt: '2026-01-01T00:00:01Z',
      request: {
        messages: [
          {
            role: 'user',
            content: '[STEWARD ACTIVE team=8 running=6]\n陈宁(manager) · waiting',
          },
        ],
      },
    });
    const result = storage.comparePreviousRequest('inline-after');
    assert(result && result.status === 'compared');
    const afterText = '[STEWARD ACTIVE team=8 running=6]\n陈宁(manager) · waiting';
    assert.deepEqual(
      result.contextChanges.map((c) => ({
        before: c.before,
        after: c.after,
        sliced: c.range ? afterText.slice(c.range.start, c.range.end) : undefined,
      })),
      [
        { before: '9', after: '8', sliced: '8' },
        { before: '7', after: '6', sliced: '6' },
        { before: 'runn', after: 'wait', sliced: 'wait' },
      ],
    );
  } finally {
    storage.close();
  }
});

test('末尾旧消息被删且追加新角色工具调用时，不跨角色强行配对，新增的 wait 标为 append 绿色', () => {
  const storage = new Storage(':memory:');
  try {
    storage.create({
      id: 'tail-before',
      sessionId: 'sess-tail',
      createdAt: '2026-01-01T00:00:00Z',
      request: {
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'transient status message' },
        ],
      },
    });
    storage.create({
      id: 'tail-after',
      sessionId: 'sess-tail',
      createdAt: '2026-01-01T00:00:01Z',
      request: {
        messages: [
          { role: 'system', content: 'sys' },
          {
            role: 'assistant',
            tool_calls: [
              {
                id: 'call_wait_1',
                type: 'function',
                function: { name: 'wait', arguments: '{"seconds":300}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_wait_1', content: 'ok' },
          { role: 'user', content: 'next status message' },
        ],
      },
    });
    const result = storage.comparePreviousRequest('tail-after');
    assert(result && result.status === 'compared');
    assert.deepEqual(
      result.contextChanges.map((c) => ({
        path: c.path,
        kind: c.kind,
        hasBefore: c.before !== undefined,
        hasAfter: c.after !== undefined,
      })),
      [
        { path: 'messages[1]', kind: 'edit', hasBefore: true, hasAfter: false },
        { path: 'messages[1]', kind: 'append', hasBefore: false, hasAfter: true },
        { path: 'messages[2]', kind: 'append', hasBefore: false, hasAfter: true },
        { path: 'messages[3]', kind: 'append', hasBefore: false, hasAfter: true },
      ],
    );
  } finally {
    storage.close();
  }
});

test('重复元素（如空行）增删不导致后续正常元素错位', () => {
  assert.deepEqual(compareSequences(['', 'L1', '', 'L2', '', 'L3'], ['L1', '', 'L2', '', 'L3']), [
    { beforeIndex: 0, afterIndex: 0, removed: [''], added: [] },
  ]);
  assert.deepEqual(
    compareSequences(['X', '', 'L1', '', 'L2', '', 'Y'], ['X2', 'L1', '', 'L2', '', 'Y2']),
    [
      { beforeIndex: 0, afterIndex: 0, removed: ['X', ''], added: ['X2'] },
      { beforeIndex: 6, afterIndex: 5, removed: ['Y'], added: ['Y2'] },
    ],
  );
  // 高频重复退化保护：即使存在大量相同元素，仍能快速给出可精确重建的 diff。
  const repeatedBefore = ['head', ...Array.from({ length: 600 }, () => ''), 'anchor', 'tail-old'];
  const repeatedAfter = ['head', ...Array.from({ length: 599 }, () => ''), 'anchor', 'tail-new'];
  const changes = compareSequences(repeatedBefore, repeatedAfter);
  const restored = [...repeatedBefore];
  for (const change of [...changes].reverse())
    restored.splice(change.beforeIndex, change.removed.length, ...change.added);
  assert.deepEqual(restored, repeatedAfter);
});

test('超大非前缀文本 diff 走公共前后缀护栏并保持精确范围', () => {
  const prefix = 'a'.repeat(300 * 1024);
  const suffix = 'b'.repeat(300 * 1024);
  const before = `${prefix}OLD${suffix}`;
  const after = `${prefix}NEW${suffix}`;
  const changes = compareRequestText(
    [['input', 'value', before]],
    [['input', 'value', after]],
    () => assert.fail('text input has no content refs'),
  );
  assert.equal(changes.length, 1);
  assert.equal(changes[0]?.before, 'OLD');
  assert.equal(changes[0]?.after, 'NEW');
  assert.deepEqual(changes[0]?.range, { start: prefix.length, end: prefix.length + 3 });
});

test('previous-request comparison skips auxiliary purpose calls between main turns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-aux-diff-'));
  const storage = new Storage(join(dir, 'loom.sqlite'));
  try {
    const turn1 = 'aaaaaaaa-1111-4111-8111-111111111111';
    const title1 = 'bbbbbbbb-2222-4222-8222-222222222222';
    const turn2 = 'cccccccc-3333-4333-8333-333333333333';
    const title2 = 'dddddddd-4444-4444-8444-444444444444';
    const msg1 = { messages: [{ role: 'user', content: 'turn 1' }] };
    const msgTitle1 = { messages: [{ role: 'user', content: 'generate title 1' }] };
    const msg2 = {
      messages: [
        { role: 'user', content: 'turn 1' },
        { role: 'assistant', content: 'reply 1' },
        { role: 'user', content: 'turn 2' },
      ],
    };
    const msgTitle2 = { messages: [{ role: 'user', content: 'generate title 2' }] };
    storage.create({
      id: turn1,
      sessionId: 's-aux',
      createdAt: '2026-12-31T01:00:00.000Z',
      request: msg1,
      forwardedRequest: msg1,
      summary: { client: 'dsh' },
    });
    storage.create({
      id: title1,
      sessionId: 's-aux',
      createdAt: '2026-12-31T01:00:01.000Z',
      request: msgTitle1,
      forwardedRequest: msgTitle1,
      summary: { client: 'dsh', purpose: 'session-title' },
    });
    storage.create({
      id: turn2,
      sessionId: 's-aux',
      createdAt: '2026-12-31T01:00:02.000Z',
      request: msg2,
      forwardedRequest: msg2,
      summary: { client: 'dsh' },
    });
    storage.create({
      id: title2,
      sessionId: 's-aux',
      createdAt: '2026-12-31T01:00:03.000Z',
      request: msgTitle2,
      forwardedRequest: msgTitle2,
      summary: { client: 'dsh', purpose: 'session-title' },
    });

    // Main turn 2 compares against main turn 1 (skipping `session-title` in between).
    assert.equal(storage.previousRecordId(turn2), turn1);
    const diffTurn2 = storage.comparePreviousRequest(turn2);
    assert.equal(diffTurn2?.status, 'compared');
    if (diffTurn2?.status === 'compared') {
      assert.equal(diffTurn2.previousId, turn1);
      assert.ok(diffTurn2.changes.every((change) => change.kind === 'append'));
    }
    // First auxiliary call has no prior same-purpose call; second compares against first.
    assert.equal(storage.previousRecordId(title1), undefined);
    assert.equal(storage.comparePreviousRequest(title1)?.status, 'no-previous');
    assert.equal(storage.previousRecordId(title2), title1);
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
