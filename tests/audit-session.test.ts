import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { auditFingerprint, auditInfo, auditSessionId } from '../src/audit-turns.ts';
import { createLoomServer } from '../src/server.ts';
import { Storage } from '../src/storage.ts';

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

test('同一次审核的提示词指纹相同，另一次审核不同', () => {
  const first = prompt('goal-one', '修复断言');
  const same = prompt('goal-one', '修复断言');
  const second = prompt('goal-one', '修复断言');
  second[1]!.content += '\n<warm_context>新的证据</warm_context>';
  assert.equal(auditFingerprint(first), auditFingerprint(same));
  assert.notEqual(auditFingerprint(first), auditFingerprint(second));
  // 指纹只看 user/developer 文本：system 提示词在两次审核之间是不变的。
  assert.notEqual(auditFingerprint(prompt('goal-one', '另一个目标')), auditFingerprint(first));
  assert.equal(auditFingerprint([{ role: 'system', content: 'x' }]), null);
  assert.equal(auditFingerprint(undefined), null);
  // bili 塞进来的上下文管理消息每次都不一样，不能影响指纹；ACP 引用标记同理。
  const injected = (warm: string) => [
    prompt('goal-one', '修复断言')[0]!,
    { role: 'user', content: '<acp tokens="1.3K">m00001</acp>\n<objective>修复断言</objective>' },
    { role: 'user', content: `[Compressed conversation section] 第 ${warm} 次压缩` },
    { role: 'user', content: `⚠️ Context limit reached — ${warm}` },
    { role: 'user', content: `[ACP status: highest allocated ref m00${warm}]` },
  ];
  assert.equal(auditFingerprint(injected('1')), auditFingerprint(injected('9')));
  // 注入消息不影响识别，但目标本身变了仍然要区分开。
  const changed = injected('1');
  changed[1] = {
    role: 'user',
    content: '<acp tokens="1.3K">m00009</acp>\n<objective>另一个目标</objective>',
  };
  assert.notEqual(auditFingerprint(changed), auditFingerprint(injected('1')));
});

test('审核请求落盘前按提示词指纹稳定分配 branch，并复用已有 branch 与缺指纹旧逻辑', () => {
  const storage = new Storage(':memory:');
  const info = auditInfo(prompt('goal-one', '修复断言'));
  assert(info);
  const fingerprint = auditFingerprint(prompt('goal-one', '修复断言'));
  assert(fingerprint);
  info.fingerprint = fingerprint;
  const sessionId = auditSessionId(info);
  // 并发请求都还没落盘时，同一个指纹即使 createdAt 毫秒不同也落到同一 branch。
  const sameA = storage.auditBranchId(sessionId, info, '2026-01-01T00:00:00.001Z');
  const sameB = storage.auditBranchId(sessionId, info, '2026-01-01T00:00:00.999Z');
  assert.equal(sameA, `${sessionId}:${fingerprint}`);
  assert.equal(sameB, sameA);
  // 不同指纹即使同一毫秒也不能合并成同一个 branch。
  const otherFingerprint = auditFingerprint(prompt('goal-one', '另一个目标'));
  assert(otherFingerprint);
  const other = { ...info, fingerprint: otherFingerprint };
  assert.notEqual(storage.auditBranchId(sessionId, other, '2026-01-01T00:00:00.001Z'), sameA);
  // 缺指纹保持旧逻辑：只用 sessionId + createdAt，不受已有指纹行影响。
  const legacyFallback = `${sessionId}:2026-01-01T00:00:01.000Z`;
  assert.equal(
    storage.auditBranchId(
      sessionId,
      { goalId: info.goalId, objective: info.objective },
      '2026-01-01T00:00:01.000Z',
    ),
    legacyFallback,
  );
  // 已有行（包括旧 createdAt 格式的 branch）继续复用，不迁移旧数据。
  const legacyBranch = `${sessionId}:2025-11-11T00:00:00.000Z`;
  storage.create({
    id: 'legacy-audit',
    sessionId,
    branchId: legacyBranch,
    createdAt: '2025-11-11T00:00:00.000Z',
    request: {},
    question: info,
  });
  assert.equal(storage.auditBranchId(sessionId, info, '2026-01-01T00:00:02.000Z'), legacyBranch);
  assert.equal(
    storage.auditBranchId(
      sessionId,
      { goalId: info.goalId, objective: info.objective },
      '2026-01-01T00:00:02.000Z',
    ),
    `${sessionId}:2026-01-01T00:00:02.000Z`,
  );
});

test('audit attribution failure warns but still forwards the original request and response', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'loom-audit-failure-'));
  const storage = new AsyncStorage(join(dataDir, 'loom.sqlite'));
  storage.auditBranchId = async () => {
    throw new Error('injected audit read failure');
  };
  const body = JSON.stringify({ model: 'test', stream: true, messages: prompt('goal', 'fix') });
  let forwarded = '';
  const reply = 'data: {"choices":[{"delta":{"content":"still forwarded"}}]}\n\ndata: [DONE]\n\n';
  const target = createServer(async (req, res) => {
    for await (const chunk of req) forwarded += chunk.toString();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(reply);
  });
  const upstreamBase = await listen(target);
  const loom = createLoomServer({ dataDir, storage, piRoots: [] });
  try {
    await loom.ready();
    const base = await listen(loom);
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(upstreamBase)}/chat/completions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      },
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), reply);
    assert.equal(forwarded, body);
    const [record] = await records(base);
    assert(record);
    const saved = await storage.get(record.id);
    assert.equal(saved?.summary.auditBranchMissing, true);
    assert.equal(saved?.question?.goalId, 'goal');
    const status = await fetch(`${base}/api/status`).then((response) => response.json());
    assert(
      status.warnings.some((warning: string) => warning.includes('injected audit read failure')),
    );
  } finally {
    await close(loom);
    await close(target);
  }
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
  const postMessages = (messages: unknown[]) =>
    fetch(`${base}/proxy/${encodeURIComponent(upstreamBase)}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'group/sol', stream: true, messages }),
    });
  const post = (goalId: string, objective: string) => postMessages(prompt(goalId, objective));
  return { loom, base, post, postMessages };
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
  const loomWithPost = await loomWith(upstreamBase);
  const { loom, base, post } = loomWithPost;
  try {
    await (await post('goal-one', '修复断言')).text();
    await (await post('goal-one', '修复断言')).text();
    await (await post('goal-two', '另一个目标')).text();
    const list = await records(base);
    assert.equal(list.length, 3);
    const one = list.filter((item) => item.question?.goalId === 'goal-one');
    assert.equal(one.length, 2);
    assert.deepEqual(new Set(one.map((item) => item.sessionId)), new Set(['audit:goal-one']));
    // 同一个 goal 的一次审核（提示词相同）是同一轮，写进 branch_id。
    assert.equal(new Set(one.map((item) => item.branchId)).size, 1);
    assert.match(String(one[0]?.branchId), /^audit:goal-one:/);
    assert.equal(
      list.find((item) => item.question?.goalId === 'goal-two')?.sessionId,
      'audit:goal-two',
    );
    // 同一个 goal 换了提示词（例如修完之后重新审核）就是另一次审核：新的 branch。
    const rerun = prompt('goal-one', '修复断言');
    rerun[1]!.content += '\n<warm_context>第二次审核的新证据</warm_context>';
    await (await loomWithPost.postMessages(rerun)).text();
    // 记录是异步落盘的，等它出现再断言。
    let after = await records(base);
    for (let attempt = 0; attempt < 200 && after.length < 4; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      after = await records(base);
    }
    const runs = after.filter((item) => item.question?.goalId === 'goal-one');
    assert.equal(runs.length, 3);
    assert.equal(new Set(runs.map((item) => item.branchId)).size, 2);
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
