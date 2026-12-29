import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLoomServer } from '../src/server.ts';

// 并发验收：合成多个大 pi 文件并在同步进行的同时发真实代理请求。
// 全部使用临时目录、独立端口与本地模拟上游，不接触真实 pi 会话或现有服务。
async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  if ('closeAllConnections' in server) server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function sessionFile(sessionId: string, entries: number): string {
  const lines = [JSON.stringify({ type: 'session', id: sessionId, version: 3, cwd: '/tmp/proj' })];
  for (let index = 0; index < entries; index++) {
    const role = index % 2 === 0 ? 'user' : 'assistant';
    lines.push(
      JSON.stringify({
        type: 'message',
        id: `${sessionId}-${index}`,
        parentId: index === 0 ? null : `${sessionId}-${index - 1}`,
        message: { role, content: `${sessionId} 第 ${index} 条消息 ${'内容'.repeat(40)}` },
      }),
    );
  }
  return `${lines.join('\n')}\n`;
}

test('concurrent proxy requests finish while history sync imports large sources', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-pi-load-'));
  const sessions = join(dir, 'agent', 'sessions', 'proj');
  await mkdir(sessions, { recursive: true });

  const fileCount = 4;
  const entriesPerFile = process.platform === 'win32' ? 300 : 800;
  let totalBytes = 0;
  for (let index = 0; index < fileCount; index++) {
    const path = join(sessions, `load-${index}.jsonl`);
    await writeFile(path, sessionFile(`load-${index}`, entriesPerFile));
    totalBytes += (await stat(path)).size;
  }
  // 一条损坏的完整行让该来源失败，用来验证同步失败告警不影响转发。
  await writeFile(
    join(sessions, 'broken.jsonl'),
    '{"type":"session","id":"broken","version":3}\nnot json\n',
  );

  const upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"model":"deepseek-flash","choices":[{"delta":{"content":"好"}}]}\n\n');
    setTimeout(() => {
      res.end(
        'data: {"choices":[{"delta":{"content":"的"},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":40}}}\n\ndata: [DONE]\n\n',
      );
    }, 20);
  });
  const upstreamUrl = await listen(upstream);

  const loom = createLoomServer({
    dataDir: join(dir, 'data'),
    piRoots: [sessions],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    codexRoots: [],
    openclawRoots: [],
  });
  await loom.ready();
  const base = await listen(loom);
  loom.startSync();
  try {
    const started = performance.now();
    const scheduled = await fetch(`${base}/api/pi/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'all' }),
    });
    assert.equal(scheduled.status, 202);

    const concurrency = 12;
    const latencies: number[] = [];
    const results = await Promise.all(
      Array.from({ length: concurrency }, async (_value, index) => {
        const requestStarted = performance.now();
        const response = await fetch(
          `${base}/proxy/${encodeURIComponent(`${upstreamUrl}/v1`)}/chat/completions`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-loom-session': `live-${index}`,
              authorization: 'Bearer test-only-secret',
            },
            body: JSON.stringify({
              model: 'test',
              stream: true,
              messages: [{ role: 'user', content: `并发请求 ${index}` }],
            }),
          },
        );
        const text = await response.text();
        latencies.push(performance.now() - requestStarted);
        return { status: response.status, done: text.includes('[DONE]') };
      }),
    );
    const proxyElapsed = performance.now() - started;
    for (const result of results) {
      assert.equal(result.status, 200);
      assert.equal(result.done, true);
    }

    let status: { phase?: string; completed?: number; failed?: number } = {};
    const syncDeadline = Date.now() + 240_000;
    while (Date.now() < syncDeadline) {
      status = (await (await fetch(`${base}/api/pi/sync`)).json()) as typeof status;
      if (
        status.completed !== undefined &&
        status.completed >= fileCount &&
        status.phase !== 'scanning' &&
        status.phase !== 'importing'
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const syncElapsed = performance.now() - started;

    // 代理请求必须在同步扫描/导入期间完成且全部落盘。
    let recorded = 0;
    let reconstructed = 0;
    for (let index = 0; index < 100; index++) {
      const list = (await (await fetch(`${base}/api/requests`)).json()) as {
        sessionId: string;
        source?: string;
      }[];
      recorded = list.filter(
        (value) => value.sessionId.startsWith('live-') && value.source !== 'pi-history',
      ).length;
      reconstructed = list.filter((value) => value.source === 'pi-history').length;
      if (recorded >= concurrency) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const sorted = [...latencies].sort((left, right) => left - right);
    const pick = (fraction: number) =>
      sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0;
    const metrics = {
      files: fileCount + 1,
      entries: fileCount * entriesPerFile + 2,
      bytes: totalBytes,
      corruptFiles: 1,
      batchEntries: 64,
      maxFileBytes: 512 * 1024 * 1024,
      concurrency,
      proxyElapsedMs: Math.round(proxyElapsed),
      latencyP50Ms: Math.round(pick(0.5)),
      latencyP95Ms: Math.round(pick(0.95)),
      syncElapsedMs: Math.round(syncElapsed),
      syncCompleted: status.completed,
      syncFailed: status.failed,
      recorded,
      reconstructed,
    };
    console.log(`pi sync load: ${JSON.stringify(metrics)}`);
    // 有来源失败时 phase 直接报 failed；导入本身已完成，失败位置留待「重试失败」。
    assert.equal(status.phase, 'failed', `completed=${status.completed} failed=${status.failed}`);
    assert.equal(status.completed, fileCount);
    assert.equal(status.failed, 1, 'the corrupt source must be reported as failed');
    assert.equal(recorded, concurrency, 'every live request must be recorded');
    assert.equal(
      reconstructed,
      (fileCount * entriesPerFile) / 2,
      'every saved Pi response must become one normal request',
    );
    assert(
      proxyElapsed < syncElapsed,
      'live streaming must finish before background reconstruction',
    );
  } finally {
    loom.closeAllConnections();
    await new Promise<void>((resolve) => loom.close(() => resolve()));
    await loom.shutdown();
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});
