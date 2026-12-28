import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLoomServer } from '../src/server.ts';
import {
  buildWrapEnv,
  parseWrapArgs,
  resolveWrapDescriptor,
  runWrapCommand,
  wrapUsage,
} from '../src/wrap.ts';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}

test('parseWrapArgs preserves child flags verbatim and supports loom wrap options before command', () => {
  assert.deepEqual(parseWrapArgs(['--help']), { help: true });
  assert.deepEqual(parseWrapArgs(['claude', '--help', '-p', 'explain']), {
    help: false,
    noStart: false,
    command: 'claude',
    commandArgs: ['--help', '-p', 'explain'],
  });
  assert.deepEqual(
    parseWrapArgs([
      '--agent',
      'claude',
      '--upstream=https://relay.example.com',
      '--no-start',
      '--',
      'claude',
      '--model',
      'sonnet',
    ]),
    {
      help: false,
      agent: 'claude',
      upstream: 'https://relay.example.com',
      noStart: true,
      command: 'claude',
      commandArgs: ['--model', 'sonnet'],
    },
  );
  assert.throws(() => parseWrapArgs([]), /Missing command/);
  assert.throws(() => parseWrapArgs(['--unknown', 'claude']), /Unknown option/);
});

test('resolveWrapDescriptor and buildWrapEnv preserve custom upstreams and prevent double wrapping', () => {
  const claude = resolveWrapDescriptor('/usr/local/bin/claude');
  assert.equal(claude.id, 'claude-code');
  const codex = resolveWrapDescriptor('custom-bin', 'codex');
  assert.equal(codex.id, 'codex');
  assert.throws(() => resolveWrapDescriptor('unknown-tool'), /Could not infer a wrap preset/);
  assert.throws(() => resolveWrapDescriptor('pi', 'pi'), /does not support "loom wrap"/);

  // Default upstream injection.
  const builtDefault = buildWrapEnv({
    loomBaseUrl: 'http://127.0.0.1:18900',
    descriptor: claude,
    baseEnv: { PATH: '/usr/bin' },
  });
  assert.equal(
    builtDefault.env.ANTHROPIC_BASE_URL,
    'http://127.0.0.1:18900/proxy/@claude-code/https%3A%2F%2Fapi.anthropic.com',
  );
  assert.equal(builtDefault.env.LOOM_WRAPPED_AGENT, 'claude-code');
  assert.equal(builtDefault.env.LOOM_URL, 'http://127.0.0.1:18900');

  // Preserves an existing custom relay URL.
  const builtCustom = buildWrapEnv({
    loomBaseUrl: 'http://127.0.0.1:18900',
    descriptor: claude,
    baseEnv: { ANTHROPIC_BASE_URL: 'https://my-relay.example.com/anthropic/' },
  });
  assert.equal(
    builtCustom.env.ANTHROPIC_BASE_URL,
    'http://127.0.0.1:18900/proxy/@claude-code/https%3A%2F%2Fmy-relay.example.com%2Fanthropic',
  );

  // Re-wrapping an already-wrapped env is idempotent (no proxy loop).
  const builtRewrapped = buildWrapEnv({
    loomBaseUrl: 'http://127.0.0.1:18900',
    descriptor: claude,
    baseEnv: builtCustom.env,
  });
  assert.equal(builtRewrapped.env.ANTHROPIC_BASE_URL, builtCustom.env.ANTHROPIC_BASE_URL);

  // Explicit --upstream overrides existing env var.
  const builtOverride = buildWrapEnv({
    loomBaseUrl: 'http://127.0.0.1:18900',
    descriptor: codex,
    baseEnv: {
      CODEX_HOME: process.env.CODEX_HOME,
      OPENAI_BASE_URL: 'https://old.example.com/v1',
    },
    upstreamOverride: 'https://override.example.com/v1',
  });
  assert.equal(
    builtOverride.env.OPENAI_BASE_URL,
    'http://127.0.0.1:18900/proxy/@codex/https%3A%2F%2Foverride.example.com%2Fv1',
  );

  // Hermes preset uses standard OpenAI/Anthropic defaults and appears in wrap usage help.
  const hermes = resolveWrapDescriptor('hermes');
  assert.equal(hermes.id, 'hermes');
  assert.match(wrapUsage, /\bhermes\b/);
  const builtHermes = buildWrapEnv({
    loomBaseUrl: 'http://127.0.0.1:18900',
    descriptor: hermes,
    baseEnv: { PATH: '/usr/bin' },
  });
  assert.equal(
    builtHermes.env.OPENAI_BASE_URL,
    'http://127.0.0.1:18900/proxy/@hermes/https%3A%2F%2Fapi.openai.com%2Fv1',
  );
  assert.equal(
    builtHermes.env.ANTHROPIC_BASE_URL,
    'http://127.0.0.1:18900/proxy/@hermes/https%3A%2F%2Fapi.anthropic.com',
  );
});

test('runWrapCommand injects tagged proxy URL, propagates child exit code, and captures live traffic end-to-end', async () => {
  const dir = tempDir('loom-wrap-e2e-');
  const upstream = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_wrap_e2e_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'Wrapped ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 9, output_tokens: 3 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const loomServer = createLoomServer({ dataDir: dir });
  await loomServer.ready();
  await new Promise<void>((resolve) => loomServer.listen(0, '127.0.0.1', resolve));
  const loomUrl = `http://127.0.0.1:${(loomServer.address() as AddressInfo).port}`;

  try {
    // 1. Run a real child Node process via runWrapCommand with --agent claude-code --no-start.
    const childScript = `
      const base = process.env.ANTHROPIC_BASE_URL;
      if (!base) process.exit(2);
      const res = await fetch(base + '/v1/messages?beta=true', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-4-5',
          max_tokens: 32,
          messages: [{ role: 'user', content: 'Hello from loom wrap' }],
        }),
      });
      if (res.status !== 200) process.exit(3);
      process.exit(7);
    `;
    const exitCode = await runWrapCommand(
      [
        '--agent',
        'claude-code',
        '--upstream',
        upstreamUrl,
        '--no-start',
        '--',
        process.execPath,
        '--input-type=module',
        '-e',
        childScript,
      ],
      { baseUrl: loomUrl, dataDir: dir, cliPath: '' },
    );
    assert.equal(exitCode, 7);

    // Verify Loom recorded the wrapped child's request attributed to claude-code.
    const list = await waitFor(async () => {
      const res = await fetch(`${loomUrl}/api/requests`);
      const items = (await res.json()) as Array<{
        id: string;
        client?: string;
        responseId?: string;
        complete?: boolean;
      }>;
      if (items.length === 1 && items[0]?.complete) return items;
      return undefined;
    });
    assert.equal(list[0]?.client, 'claude-code');
    assert.equal(list[0]?.responseId, 'msg_wrap_e2e_1');

    // 2. With --no-start when service is stopped, runs child directly without rewriting env.
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const directExit = await runWrapCommand(
      ['--agent', 'codex', '--no-start', 'codex', '--version'],
      { baseUrl: 'http://127.0.0.1:1', dataDir: dir, cliPath: '' },
      {
        baseEnv: {
          CODEX_HOME: process.env.CODEX_HOME,
          PATH: process.env.PATH ?? '',
          OPENAI_BASE_URL: 'https://keep.me/v1',
        },
        findRunning: async () => null,
        spawnProcess: async (_cmd, _args, env) => {
          capturedEnv = env;
          return 0;
        },
      },
    );
    assert.equal(directExit, 0);
    assert.equal(capturedEnv?.OPENAI_BASE_URL, 'https://keep.me/v1');
    assert.equal(capturedEnv?.LOOM_WRAPPED_AGENT, undefined);
  } finally {
    loomServer.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      loomServer.close((err) => (err ? reject(err) : resolve())),
    );
    await loomServer.shutdown();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
