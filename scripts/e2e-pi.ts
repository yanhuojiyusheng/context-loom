import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { installPi } from '../src/install.ts';
import { projectRoot } from '../src/service.ts';

// Point PI_CLI to pi's actual JavaScript entry, never a .cmd wrapper.
const cli = process.env.PI_CLI;
assert(cli, 'Set PI_CLI to the installed pi JavaScript CLI entry');
const root = await mkdtemp(join(tmpdir(), 'loom-e2e-'));
const agentDir = join(root, 'agent with spaces');
const dataDir = join(root, 'records');
let servicePid: number | undefined;
async function listen(server: Server) {
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  return address.port;
}
const requests: Array<{ url: string; authorization: string | undefined }> = [];
const upstream = createServer(async (req, res) => {
  requests.push({ url: req.url ?? '', authorization: req.headers.authorization });
  for await (const _ of req) {
    /* drain */
  }
  assert.equal(req.headers['x-loom-session'], undefined);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (req.url === '/responses-api/responses') {
    res.end(
      `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp-test', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } } })}\n\n`,
    );
    return;
  }
  res.end(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'loom-e2e-ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
  );
});
const reserve = createServer();
try {
  const stubPort = await listen(upstream);
  const port = await listen(reserve);
  await new Promise<void>((done) => reserve.close(() => done()));
  const baseUrl = `http://127.0.0.1:${port}`;
  await installPi(join(projectRoot, 'extensions', 'pi.ts'), agentDir);
  const fakeKey = ['e2e', 'not-a-real-key'].join('-');
  await writeFile(
    join(agentDir, 'models.json'),
    JSON.stringify({
      providers: {
        'loom-e2e': {
          baseUrl: `http://127.0.0.1:${stubPort}/v1`,
          api: 'openai-completions',
          apiKey: fakeKey,
          models: [
            {
              id: 'local-test',
              name: 'Local test',
              reasoning: false,
              input: ['text'],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 32768,
              maxTokens: 1024,
            },
            {
              id: 'responses-test',
              api: 'openai-responses',
              baseUrl: `http://127.0.0.1:${stubPort}/responses-api`,
            },
            {
              id: 'second-test',
              api: 'openai-completions',
              baseUrl: `http://127.0.0.1:${stubPort}/second-api`,
            },
          ],
        },
      },
    }),
  );
  const runPi = (url = baseUrl, model = 'local-test') =>
    new Promise<{ output: string; errors: string; code: number | null }>((done, reject) => {
      const child = spawn(
        process.execPath,
        [
          cli,
          '--offline',
          '--no-mcp',
          '--no-skills',
          '--no-prompt-templates',
          '--no-themes',
          '--no-context-files',
          '--no-session',
          '--no-tools',
          '--print',
          '--model',
          `loom-e2e/${model}`,
          'say ok',
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: agentDir,
            LOOM_URL: url,
            LOOM_DATA_DIR: dataDir,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let output = '';
      let errors = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('pi timed out'));
      }, 30_000);
      child.stdout.on('data', (data) => {
        output += data;
      });
      child.stderr.on('data', (data) => {
        errors += data;
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        done({ output, errors, code });
      });
    });
  const foreignRequests: Array<{ method: string; authorization: string | undefined }> = [];
  const foreign = createServer((req, res) => {
    foreignRequests.push({ method: req.method ?? '', authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ service: 'not-context-loom' }));
  });
  try {
    const foreignUrl = `http://127.0.0.1:${await listen(foreign)}`;
    const failed = await runPi(foreignUrl);
    assert.match(failed.errors, /\[context-loom\]/);
    assert(!failed.output.includes('loom-e2e-ok'));
    assert.equal(requests.length, 0, 'failed startup must not bypass the proxy');
    assert(foreignRequests.length > 0);
    assert(
      foreignRequests.every((req) => req.method === 'GET' && !req.authorization),
      'foreign service must receive neither model POSTs nor credentials',
    );
    const unsupported = await runPi(foreignUrl, 'responses-test');
    assert.equal(unsupported.code, 0, unsupported.errors);
    assert.equal(requests.length, 1, 'unsupported API must remain usable');
    assert.equal(requests[0]?.url, '/responses-api/responses');
    requests.length = 0;
    console.log(
      'PASS: incompatible service receives no model request or credentials; unsupported API remains usable',
    );
  } finally {
    foreign.closeAllConnections();
    await new Promise<void>((done) => foreign.close(() => done()));
  }
  const ownService = async () => {
    const info = await (
      await fetch(`${baseUrl}/api/status`, { signal: AbortSignal.timeout(1000) })
    ).json();
    assert.equal(info.service, 'context-loom');
    assert.equal(resolve(info.dataDir), resolve(dataDir));
    return info.pid as number;
  };
  try {
    const first = await runPi();
    assert.match(first.output, /loom-e2e-ok/, first.errors);
    servicePid = await ownService();
    const second = await runPi();
    assert.match(second.output, /loom-e2e-ok/, second.errors);
    assert.equal(await ownService(), servicePid, 'second pi must reuse the same service');
    let rows: Array<{ id: string; sessionId: string }> = [];
    for (let i = 0; i < 50; i++) {
      rows = await (await fetch(`${baseUrl}/api/requests`)).json();
      if (rows.length === 2) break;
      await new Promise((done) => setTimeout(done, 20));
    }
    assert.equal(rows.length, 2);
    assert.equal(new Set(rows.map((row) => row.sessionId)).size, 2);
    for (const row of rows) {
      assert(!row.sessionId.startsWith('unassigned-'));
      const response = await fetch(`${baseUrl}/api/requests/${encodeURIComponent(row.id)}`);
      assert.equal(response.status, 200);
      const text = await response.text();
      assert(!text.includes(fakeKey));
      const record = JSON.parse(text);
      assert.equal(record.response.complete, true);
      assert.equal(record.response.messages[0].content, 'loom-e2e-ok');
    }
    const rpc = spawn(
      process.execPath,
      [
        cli,
        '--offline',
        '--no-mcp',
        '--no-skills',
        '--no-context-files',
        '--no-session',
        '--no-tools',
        '--mode',
        'rpc',
        '--model',
        'loom-e2e/local-test',
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: agentDir,
          LOOM_URL: baseUrl,
          LOOM_DATA_DIR: dataDir,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const events: Array<{
      type: string;
      id?: string;
      success?: boolean;
      messages?: Array<{ stopReason?: string }>;
    }> = [];
    let buffer = '';
    let rpcErrors = '';
    rpc.stderr.on('data', (data) => {
      rpcErrors += data;
    });
    rpc.stdout.on('data', (data) => {
      buffer += data;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.startsWith('{')) events.push(JSON.parse(line));
        newline = buffer.indexOf('\n');
      }
    });
    const waitEvent = async (predicate: (event: (typeof events)[number]) => boolean) => {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const index = events.findIndex(predicate);
        if (index >= 0) {
          const event = events.splice(index, 1)[0];
          assert(event);
          return event;
        }
        assert.equal(rpc.exitCode, null, rpcErrors);
        await new Promise((done) => setTimeout(done, 10));
      }
      throw new Error(`RPC event timed out: ${rpcErrors}`);
    };
    try {
      for (const modelId of ['local-test', 'responses-test', 'second-test', 'local-test']) {
        rpc.stdin.write(
          `${JSON.stringify({ id: modelId, type: 'set_model', provider: 'loom-e2e', modelId })}\n`,
        );
        assert.equal((await waitEvent((event) => event.id === modelId)).success, true, rpcErrors);
        rpc.stdin.write(`${JSON.stringify({ type: 'prompt', message: 'say ok' })}\n`);
        const end = await waitEvent((event) => event.type === 'agent_end');
        assert(
          !end.messages?.some((message) => message.stopReason === 'error'),
          JSON.stringify(end),
        );
      }
      assert.deepEqual(
        requests.slice(2).map((req) => req.url),
        [
          '/v1/chat/completions',
          '/responses-api/responses',
          '/second-api/chat/completions',
          '/v1/chat/completions',
        ],
      );
      assert(requests.every((req) => req.authorization === `Bearer ${fakeKey}`));
      const allRows: unknown[] = await (await fetch(`${baseUrl}/api/requests`)).json();
      assert.equal(allRows.length, 5, 'only completion requests should be recorded');
      console.log(
        'PASS: real pi RPC switches mixed APIs and per-model upstreams without double proxying',
      );
    } finally {
      const closed = new Promise<void>((done) => rpc.once('close', () => done()));
      rpc.kill();
      await closed;
    }
    assert.equal((await fetch(`${baseUrl}/app.js`)).status, 200);
    console.log(
      'PASS: installed extension discovery, cold start, PID reuse, distinct sessions, complete records, credential exclusion, web asset',
    );
  } finally {
    // Recover the owned PID even if the first pi run failed after launching it.
    try {
      servicePid ??= await ownService();
    } catch {
      /* no service started */
    }
    if (servicePid) {
      process.kill(servicePid);
      for (let i = 0; i < 50; i++) {
        try {
          process.kill(servicePid, 0);
        } catch {
          servicePid = undefined;
          break;
        }
        await new Promise((done) => setTimeout(done, 20));
      }
      assert.equal(servicePid, undefined, 'test service must exit before deleting its data');
      console.log('PASS: test service stopped');
    }
  }
} finally {
  reserve.close();
  upstream.closeAllConnections();
  await new Promise<void>((done) => upstream.close(() => done()));
  if (!servicePid) await rm(root, { recursive: true, force: true });
}
