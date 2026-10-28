// End-to-end check: real pi -> loom service -> local stub upstream -> persisted record.
// Usage: node scripts/e2e-pi.mjs   (needs `pi` on PATH; uses an isolated pi config dir)
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installPi } from '../src/install.ts';
import { projectRoot } from '../src/service.ts';

const PORT = 19000 + Math.floor(Math.random() * 400);
const STUB = 18901;
const agentDir = mkdtempSync(join(tmpdir(), 'loom-e2e-agent-'));
const dataDir = mkdtempSync(join(tmpdir(), 'loom-e2e-data-'));
const assert = (ok, message) => {
  if (!ok) {
    console.error(`FAIL ${message}`);
    process.exitCode = 1;
  } else console.log(`ok   ${message}`);
};

const upstream = createServer(async (req, res) => {
  for await (const _ of req) {
    /* drain */
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const chunk = (delta, finish = null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  res.write(chunk({ role: 'assistant', content: '' }));
  res.write(chunk({ content: 'loom-e2e-ok' }));
  res.write(chunk({}, 'stop'));
  res.end('data: [DONE]\n\n');
});
await new Promise((resolve) => upstream.listen(STUB, '127.0.0.1', resolve));

const FAKE_KEY = ['e2e', 'placeholder', 'not', 'a', 'credential'].join('-');
writeFileSync(
  join(agentDir, 'models.json'),
  JSON.stringify({
    providers: {
      'loom-e2e': {
        baseUrl: `http://127.0.0.1:${STUB}/v1`,
        api: 'openai-completions',
        apiKey: FAKE_KEY,
        models: [
          {
            id: 'local-test',
            name: 'Local e2e',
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

const extensionFile = join(projectRoot, 'extensions', 'pi.ts');
const installed = await installPi(extensionFile, agentDir);
const env = {
  ...process.env,
  PI_CODING_AGENT_DIR: agentDir,
  LOOM_PORT: String(PORT),
  LOOM_DATA_DIR: dataDir,
};
const reply = await new Promise((resolve, reject) => {
  const child = spawn(
    'pi',
    [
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
      '-e',
      installed,
      'say ok',
    ],
    { env, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (data) => (out += data));
  child.on('error', reject);
  child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`pi exited ${code}`))));
});

assert(reply.includes('loom-e2e-ok'), 'pi received the upstream reply through the proxy');

const info = await (await fetch(`http://127.0.0.1:${PORT}/api/status`)).json();
assert(info.protocolVersion === 1, 'service is reachable and identifies as context-loom');
assert(
  String(info.dataDir).toLowerCase() === dataDir.toLowerCase(),
  'service uses the isolated data directory',
);

const records = await (await fetch(`http://127.0.0.1:${PORT}/api/requests`)).json();
assert(records.length >= 1, 'a request record was persisted');
const detail = await (await fetch(`http://127.0.0.1:${PORT}/api/requests/${records[0].id}`)).json();
assert(detail.response.complete === true, 'recorded response is marked complete');
assert(
  typeof detail.sessionId === 'string' && detail.sessionId.length > 0,
  'record carries a pi session id',
);
assert(!JSON.stringify(detail).includes(FAKE_KEY), 'credentials are not written to the record');

upstream.close();
rmSync(agentDir, { recursive: true, force: true });
rmSync(dataDir, { recursive: true, force: true });
console.log(process.exitCode ? 'e2e failed' : 'e2e passed');
