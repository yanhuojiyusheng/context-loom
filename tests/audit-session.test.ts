import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { auditInfo, auditTurnIndex, groupAuditTurns } from '../src/audit-turns.ts';
import { createLoomServer } from '../src/server.ts';
import type { Server } from 'node:http';

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  if ('closeAllConnections' in server) server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if ('shutdown' in server && typeof server.shutdown === 'function') await server.shutdown();
}

const prompt = (goalId: string, objective: string) => [
  {
    role: 'system',
    content: 'You are a read-only completion auditor running in an isolated pi agent session.',
  },
  {
    role: 'user',
    content: `<goal_details>\nGoal id: ${goalId}\nGoal objective: ${objective}\n</goal_details>\n<objective>${objective}</objective>\nInspect the repository.`,
  },
];

test('审核提示词能抽出 goal id 与目标，普通对话不会被误认', () => {
  const info = auditInfo(prompt('mwaeg4i7-dckun8', '修复四项断言'));
  assert.deepEqual(info, { goalId: 'mwaeg4i7-dckun8', objective: '修复四项断言' });
  // 普通对话里出现 <objective> 但没有 goal id 或审核身份时不认。
  assert.equal(auditInfo([{ role: 'user', content: '<objective>写个脚本</objective>' }]), null);
  assert.equal(auditInfo([{ role: 'user', content: 'Goal id: abc' }]), null);
  assert.equal(auditInfo(undefined), null);
});

test('同一 goal 的审核按空档切成轮次', () => {
  const turns = groupAuditTurns([
    '2026-11-10T08:00:00.000Z',
    '2026-11-10T08:02:00.000Z',
    // 执行侧工作了半小时，这是新的一轮审核。
    '2026-11-10T08:40:00.000Z',
  ]);
  assert.deepEqual(turns, [
    { start: '2026-11-10T08:00:00.000Z', end: '2026-11-10T08:02:00.000Z' },
    { start: '2026-11-10T08:40:00.000Z', end: '2026-11-10T08:40:00.000Z' },
  ]);
  assert.equal(auditTurnIndex(turns, '2026-11-10T08:01:00.000Z'), 0);
  assert.equal(auditTurnIndex(turns, '2026-11-10T08:41:00.000Z'), 1);
});

// 假上游：只要收到请求就回一段最小的 SSE 回复。
const upstream = createServer((req, res) => {
  req.resume();
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
  res.write('data: [DONE]\n\n');
  res.end();
});

async function loomWith(upstreamBase: string) {
  const dataDir = await mkdtemp(join(tmpdir(), 'loom-audit-'));
  const loom = createLoomServer({ dataDir, piRoots: [join(dataDir, 'sessions')] });
  await loom.ready();
  const base = await listen(loom);
  const post = (goalId: string, objective: string) =>
    fetch(
      `${base}/proxy/${encodeURIComponent(upstreamBase)}/chat/completions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'group/sol', stream: true, messages: prompt(goalId, objective) }),
      },
    );
  return { loom, base, post };
}

async function records(base: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const list = (await (await fetch(`${base}/api/requests`)).json()) as Array<{
      id: string;
      sessionId: string;
      branchId?: string | null;
      state: string;
      question?: { goalId: string } | null;
      firstUser?: string | null;
    }>;
    if (list.length && list.every((item) => item.state !== 'in_progress')) return list;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('records never settled');
}

test('没有会话头的审核请求归到同一个 audit 会话，并带上目标', async () => {
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  const upstreamBase = `http://127.0.0.1:${address.port}`;
  const { loom, base, post } = await loomWith(upstreamBase);
  try {
    await (await post('goal-one', '修复断言')).text();
    await (await post('goal-one', '修复断言')).text();
    await (await post('goal-two', '另一个目标')).text();
    const list = await records(base);
    assert.equal(list.length, 3);
    const one = list.filter((item) => item.question?.goalId === 'goal-one');
    assert.equal(one.length, 2);
    assert.deepEqual(new Set(one.map((item) => item.sessionId)), new Set(['audit:goal-one']));
    // 同一个 goal 的请求归到同一轮审核。
    assert.equal(new Set(one.map((item) => item.branchId)).size, 1);
    assert.equal(list.find((item) => item.question?.goalId === 'goal-two')?.sessionId, 'audit:goal-two');
    // 首页把它当成一个会话，标题用目标而不是审核提示词。
    const page = (await (await fetch(`${base}/api/home/sessions?page=0&limit=20`)).json()) as {
      rows?: unknown;
      sources: unknown[];
      records: Array<{ sessionId: string; question?: { objective?: string } | null }>;
    };
    const sessions = new Set(page.records.map((record) => record.sessionId));
    assert.deepEqual(sessions, new Set(['audit:goal-one', 'audit:goal-two']));
    assert.equal(
      page.records.find((record) => record.sessionId === 'audit:goal-one')?.question?.objective,
      '修复断言',
    );
  } finally {
    await close(loom);
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
