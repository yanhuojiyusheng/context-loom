import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
const upstream = createServer(async (req, res) => {
  for await (const _ of req) {
    /* drain */
  }
  assert.equal(req.headers['x-loom-session'], undefined);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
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
          ],
        },
      },
    }),
  );
  const runPi = () =>
    new Promise<string>((done, reject) => {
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
          'loom-e2e/local-test',
          'say ok',
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: agentDir,
            LOOM_URL: baseUrl,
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
        if (code === 0) done(output);
        else reject(new Error(`pi exited ${code}: ${errors}`));
      });
    });
  const ownService = async () => {
    const info = await (
      await fetch(`${baseUrl}/api/status`, { signal: AbortSignal.timeout(1000) })
    ).json();
    assert.equal(info.service, 'context-loom');
    assert.equal(resolve(info.dataDir), resolve(dataDir));
    return info.pid as number;
  };
  try {
    assert.match(await runPi(), /loom-e2e-ok/);
    servicePid = await ownService();
    assert.match(await runPi(), /loom-e2e-ok/);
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
      const text = await readFile(join(dataDir, `${row.id}.json`), 'utf8');
      assert(!text.includes(fakeKey));
      const record = JSON.parse(text);
      assert.equal(record.response.complete, true);
      assert.equal(record.response.messages[0].content, 'loom-e2e-ok');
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
