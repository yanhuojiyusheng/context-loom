import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  missingThinking,
  piHistoryThinking,
  requestThinking,
  thinkingDigest,
} from '../src/pi-thinking.ts';
import { createLoomServer } from '../src/server.ts';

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

type Detail = {
  piThinking?: Record<string, string>;
  piThinkingSource?: string;
  piMessages?: { captured: number; sent: number };
  piRequest?: string | null;
  tokens?: { backfilled?: Record<number, number> };
};

/** 只留 loom 需要的那几个字段，避免测试依赖完整会话结构。 */
function sessionFile(sessionId: string) {
  const lines = [
    JSON.stringify({ type: 'session', id: sessionId, version: 3, cwd: '/tmp/proj' }),
    JSON.stringify({
      type: 'message',
      id: 'm0',
      parentId: null,
      message: { role: 'user', content: '看看改动' },
    }),
    JSON.stringify({
      type: 'message',
      id: 'm1',
      parentId: 'm0',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '先对比分支', thinkingSignature: 'reasoning' },
          { type: 'toolCall', id: 'call_1', name: 'bash', arguments: {} },
        ],
      },
    }),
    JSON.stringify({
      type: 'message',
      id: 'm2',
      parentId: 'm1',
      message: { role: 'toolResult', toolCallId: 'call_1', content: 'done' },
    }),
  ];
  return `${lines.join('\n')}\n`;
}

async function waitForRecords(
  base: string,
  count: number,
): Promise<Array<Detail & { id: string }>> {
  for (let i = 0; i < 200; i++) {
    const list = (await (await fetch(`${base}/api/requests`)).json()) as Array<{
      id: string;
      state: string;
    }>;
    if (list.length >= count && list.every((record) => record.state !== 'in_progress'))
      return Promise.all(
        list.slice(0, count).map(async (record) => ({
          ...((await (await fetch(`${base}/api/requests/${record.id}`)).json()) as Detail),
          id: record.id,
        })),
      );
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`expected ${count} finished records`);
}

test('null reasoning fields allow thinking to be backfilled', () => {
  const messages = [
    {
      role: 'assistant',
      reasoning: null,
      reasoning_content: null,
      reasoning_text: null,
      tool_calls: [{ id: 'call_1' }],
    },
  ];
  assert.deepEqual(missingThinking(new Map([['call_1', '历史思考']]), messages), { 0: '历史思考' });
});

// bili 改写后请求里的历史 assistant 只剩 tool_calls；思考在 pi 那边还留着。
const dropped = {
  role: 'assistant',
  content: '',
  tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{}' } }],
};
function withCall(id: string) {
  return {
    ...dropped,
    tool_calls: [{ id, type: 'function', function: { name: 'bash', arguments: '{}' } }],
  };
}

test('indexes pi thinking by tool call id and only fills messages that lost it', () => {
  const index = piHistoryThinking([
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'A', thinkingSignature: 'reasoning' },
        { type: 'toolCall', id: 'call_a', name: 'bash', arguments: {} },
      ],
    },
    // 没思考的那条不该覆盖已有条目，没工具调用的思考也对不上号。
    { role: 'assistant', content: [{ type: 'toolCall', id: 'call_b', name: 'bash' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'C' }] },
  ]);
  assert.deepEqual([...index], [['call_a', 'A']]);
  assert.deepEqual(missingThinking(index, [{ role: 'user', content: 'x' }, dropped]), {});
  // 对得上号才补：换成 pi 侧同一个工具调用 id，思考回到请求下标 1 上。
  assert.deepEqual(missingThinking(index, [{ role: 'user', content: 'x' }, withCall('call_a')]), {
    1: 'A',
  });
  // 请求自己带了思考就不再补；只带 reasoning_content 也算带了。
  assert.deepEqual(missingThinking(index, [{ ...dropped, reasoning_content: '已有' }]), {});
  assert.deepEqual(missingThinking(index, [{ ...dropped, reasoning: '已有' }]), {});
  assert.deepEqual(
    [...requestThinking([{ ...dropped, reasoning: 'pi 原始思考' }])],
    [['call_1', 'pi 原始思考']],
  );
});

test('请求视图补上 pi 侧有、bili 丢掉的思考，并保存 pi 原始请求做对照', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-thinking-'));
  const sessions = join(dir, 'agent', 'sessions', 'proj');
  await mkdir(sessions, { recursive: true });
  const sessionId = 'sess-thinking';
  await writeFile(join(sessions, 'thinking.jsonl'), sessionFile(sessionId));

  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      'data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: join(dir, 'data'), piRoots: [sessions] });
  await loom.ready();
  const base = await listen(loom);
  const proxy = `${base}/proxy/${encodeURIComponent(`${upstreamUrl}/v1`)}/chat/completions`;
  const send = async (messages: unknown[]) => {
    const response = await fetch(proxy, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loom-session': sessionId },
      body: JSON.stringify({ model: 'test', messages, stream: true }),
    });
    await response.text();
  };
  try {
    await fetch(`${base}/api/pi/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'all' }),
    });
    for (let i = 0; i < 200; i++) {
      const status = (await (await fetch(`${base}/api/pi/sync`)).json()) as {
        phase?: string;
        completed?: number;
      };
      if (status.phase !== 'scanning' && status.phase !== 'importing' && status.completed) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // A：代理收到的请求没有思考，但 pi 历史里有 → 按消息下标补回来。
    const history = [{ role: 'user', content: '看看改动' }, dropped];
    await send(history);
    const [backfilled] = await waitForRecords(base, 1);
    assert.equal(backfilled?.piThinkingSource, 'pi-history');
    assert.deepEqual(backfilled?.piThinking, { 1: '先对比分支' });
    assert.equal(backfilled?.piRequest, null);

    // B：扩展先送来 bili 改写前的原始请求，代理记录认领它并与实际请求对照。
    const payload = {
      model: 'test',
      messages: [
        {
          role: 'assistant',
          content: '',
          reasoning: 'pi 原始思考',
          tool_calls: dropped.tool_calls,
        },
      ],
    };
    const posted = await fetch(`${base}/api/pi/payload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, payload }),
    });
    assert.equal(posted.status, 200);
    const { key } = (await posted.json()) as { key: string };
    assert.match(key, /^[a-f0-9]{16}$/);
    await send([{ role: 'user', content: '继续' }, dropped]);
    const records = await waitForRecords(base, 2);
    const captured = records.find((record) => record.piRequest === key);
    assert(captured);
    assert.equal(captured.piThinkingSource, 'pi-request');
    assert.deepEqual(captured.piThinking, { 1: 'pi 原始思考' });
    // 补显示的思考不在请求里，估算要单独给出它占多少 token，页面才能显示成本和占比。
    assert.ok(captured.tokens?.backfilled?.[1], JSON.stringify(captured.tokens));
    assert.deepEqual(captured.piMessages, { captured: 1, sent: 2 });
    const original = await fetch(`${base}/api/pi/payload/${key}`);
    assert.equal(original.status, 200);
    assert.deepEqual(await original.json(), payload);
    // key 只认哈希，路径上不接受任意文件名。
    assert.equal((await fetch(`${base}/api/pi/payload/..%2Floom.sqlite`)).status, 404);
    assert.equal((await fetch(`${base}/api/pi/payload/deadbeefdeadbeef`)).status, 404);
  } finally {
    await close(loom);
    await close(upstream);
  }
});

test('thinking digest follows content, so equal-length thinking never shares an estimate', () => {
  // 估算缓存按内容哈希建键：两段等长但内容不同的思考必须得到不同的键。
  const first = { 1: '先对比分支再看差异' };
  const second = { 1: '先看看测试再改代码' };
  assert.equal(first[1].length, second[1].length);
  assert.notEqual(thinkingDigest(first), thinkingDigest(second));
  // 内容不变就稳定（同样的键才能命中缓存），下标变化也算不同内容。
  assert.equal(thinkingDigest({ 1: first[1] }), thinkingDigest({ 1: first[1] }));
  assert.notEqual(thinkingDigest(first), thinkingDigest({ 2: first[1] }));
  // 消息下标参与哈希：同样的文字挂在不同消息上是不同的补显示。
  assert.notEqual(thinkingDigest({ 1: 'A', 2: 'B' }), thinkingDigest({ 1: 'B', 2: 'A' }));
  assert.match(thinkingDigest({}), /^[a-f0-9]{32}$/);
});

test('pi history thinking is re-read when the same offset holds different content', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-thinking-revision-'));
  const sessions = join(dir, 'agent', 'sessions', 'proj');
  await mkdir(sessions, { recursive: true });
  const sessionId = 'sess-revision';
  const file = join(sessions, 'thinking.jsonl');
  const firstThinking = 'aaaaaaaa';
  const secondThinking = 'xqjzvwpb';
  assert.equal(firstThinking.length, secondThinking.length);
  await writeFile(file, sessionFile(sessionId).replace('先对比分支', firstThinking));

  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      'data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  });
  const upstreamUrl = await listen(upstream);
  const loom = createLoomServer({ dataDir: join(dir, 'data'), piRoots: [sessions] });
  await loom.ready();
  const base = await listen(loom);
  let importedGeneration = -1;
  const sync = async () => {
    const accepted = await fetch(`${base}/api/pi/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'all' }),
    });
    assert.equal(accepted.status, 202);
    for (let i = 0; i < 200; i++) {
      const status = (await (await fetch(`${base}/api/pi/sync`)).json()) as {
        phase?: string;
        completed?: number;
      };
      if (status.phase !== 'scanning' && status.phase !== 'importing' && status.completed) {
        // POST starts asynchronously; an earlier priority scan can still report completion.
        // Wait for the rewritten file's new generation before checking thinking-cache invalidation.
        const sources = (await (await fetch(`${base}/api/pi/sessions`)).json()) as {
          sessionId: string;
          activeGeneration: number;
        }[];
        const generation = sources.find(
          (source) => source.sessionId === sessionId,
        )?.activeGeneration;
        if (generation !== undefined && generation > importedGeneration) {
          importedGeneration = generation;
          return;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('The requested history generation was not imported');
  };
  const send = async () => {
    const response = await fetch(
      `${base}/proxy/${encodeURIComponent(`${upstreamUrl}/v1`)}/chat/completions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-loom-session': sessionId },
        body: JSON.stringify({
          model: 'test',
          messages: [{ role: 'user', content: '看看改动' }, dropped],
          stream: true,
        }),
      },
    );
    await response.text();
  };
  try {
    await sync();
    await send();
    const [first] = await waitForRecords(base, 1);
    assert.ok(first);
    assert.deepEqual(first.piThinking, { 1: firstThinking });
    const initialTokens = first.tokens?.backfilled?.[1];
    assert.equal(initialTokens, 1);

    // 同一个请求、同一字节长度：历史版本变化后，详情接口必须重新估算补显思考。
    await writeFile(file, sessionFile(sessionId).replace('先对比分支', secondThinking));
    await sync();
    const response = await fetch(`${base}/api/requests/${first.id}`);
    assert.equal(response.status, 200);
    const refreshed = (await response.json()) as Detail;
    assert.deepEqual(refreshed.piThinking, { 1: secondThinking });
    assert.equal(refreshed.tokens?.backfilled?.[1], 7);
    assert.notEqual(refreshed.tokens?.backfilled?.[1], initialTokens);
  } finally {
    await close(loom);
    await close(upstream);
  }
});
