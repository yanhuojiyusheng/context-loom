import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  createOpenCodePlugin,
  OPENCODE_PLUGIN_ID,
  parseOpenCodeLoomConfig,
} from '../extensions/opencode/plugin.ts';
import type {
  OpenCodeCommandDefinition,
  OpenCodeModelRequestEvent,
  OpenCodePluginContext,
  OpenCodeSessionInfo,
} from '../extensions/opencode/types.ts';
import { AsyncStorage } from '../src/async-storage.ts';
import { projectRoot } from '../src/runtime-paths.ts';
import { createLoomServer } from '../src/server.ts';
import { resolveNodeExecutable } from '../src/service.ts';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if ('shutdown' in server && typeof server.shutdown === 'function') await server.shutdown();
}

async function waitFor<T>(fn: () => Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('package.json exports ./server for OpenCode without breaking DSH root export', async () => {
  const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as {
    exports: Record<string, string>;
    files: string[];
    keywords: string[];
  };
  assert.equal(pkg.exports['.'], './extensions/dsh.js');
  assert.equal(pkg.exports['./server'], './extensions/opencode.js');
  assert.ok(pkg.files.includes('extensions/opencode.js'));
  assert.ok(pkg.keywords.includes('opencode'));
  assert.ok(pkg.keywords.includes('opencode-plugin'));

  const mod = (await import(
    pathToFileURL(join(projectRoot, 'extensions', 'opencode.js')).href
  )) as {
    default?: { id?: unknown; setup?: unknown };
  };
  assert.equal(mod.default?.id, OPENCODE_PLUGIN_ID);
  assert.equal(typeof mod.default?.setup, 'function');
});

test('parseOpenCodeLoomConfig normalizes localhost and warns on invalid or remote URLs', () => {
  const defaults = parseOpenCodeLoomConfig(undefined);
  assert.deepEqual(defaults.config, {
    enabled: true,
    autoStart: true,
    includeAuxiliary: true,
  });
  assert.deepEqual(defaults.warnings, []);

  const valid = parseOpenCodeLoomConfig({
    enabled: true,
    autoStart: false,
    includeAuxiliary: false,
    baseUrl: 'http://localhost:19123',
    dataDir: '/tmp/loom-oc',
  });
  assert.equal(valid.config.baseUrl, 'http://127.0.0.1:19123');
  assert.equal(valid.config.autoStart, false);
  assert.equal(valid.config.includeAuxiliary, false);
  assert.equal(valid.config.dataDir, '/tmp/loom-oc');
  assert.deepEqual(valid.warnings, []);

  const invalid = parseOpenCodeLoomConfig({
    enabled: 'yes',
    baseUrl: 'https://example.com',
  });
  assert.equal(invalid.config.enabled, true);
  assert.equal(invalid.config.baseUrl, undefined);
  assert.equal(invalid.warnings.length, 2);
});

test('resolveNodeExecutable uses process.execPath under Node and resolves node on PATH under Bun', async () => {
  assert.equal(
    resolveNodeExecutable({}, 'linux', { node: '24.0.0' }, '/custom/node'),
    '/custom/node',
  );

  const dir = await mkdtemp(join(tmpdir(), 'loom-bun-node-'));
  try {
    const fakeNode = join(dir, process.platform === 'win32' ? 'node.exe' : 'node');
    writeFileSync(fakeNode, '#!/bin/sh\nexit 0\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(fakeNode, 0o755);

    const resolved = resolveNodeExecutable(
      { PATH: dir, PATHEXT: '.EXE;.CMD' },
      process.platform,
      { node: '24.0.0', bun: '1.4.4' },
      '/usr/local/bin/opencode',
    );
    assert.equal(resolved, fakeNode);

    const fallback = resolveNodeExecutable(
      { PATH: '' },
      'linux',
      { node: '24.0.0', bun: '1.4.4' },
      '/usr/local/bin/opencode',
    );
    assert.equal(fallback, 'node');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('OpenCode plugin rewrites model.request through Loom proxy, preserves metadata, and fails open', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-opencode-plugin-'));
  let seenHeaders: Record<string, string | string[] | undefined> | undefined;
  const seenPaths: string[] = [];

  const upstream = createServer((req, res) => {
    seenPaths.push(`${req.method ?? 'GET'} ${req.url ?? ''}`);
    seenHeaders = { ...req.headers };
    req.resume();
    req.on('end', () => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'gpt-4o' }] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-opencode-1',
          object: 'chat.completion',
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'Hello from OpenCode upstream' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
        }),
      );
    });
  });

  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const loom = createLoomServer({
    storage,
    dataDir: dir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
  });

  try {
    await storage.waitUntilReady();
    const upstreamBase = await listen(upstream);
    const loomBase = await listen(loom);

    let modelRequestHook: ((event: OpenCodeModelRequestEvent) => Promise<void> | void) | undefined;
    let registeredCommand: OpenCodeCommandDefinition | undefined;
    const syntheticReports: Array<{
      sessionID: string;
      text: string;
      resume?: boolean | undefined;
    }> = [];
    const openedUrls: string[] = [];

    const sessions = new Map<string, OpenCodeSessionInfo>([
      [
        'ses_child_001',
        {
          id: 'ses_child_001',
          title: 'Fix OpenCode integration',
          parentID: 'ses_parent_001',
          location: { directory: '/workspace/my-repo' },
        },
      ],
    ]);

    const ctx: OpenCodePluginContext = {
      app: { name: 'opencode', version: '2.6.7' },
      location: { directory: '/workspace/default-repo' },
      options: {
        baseUrl: loomBase,
        dataDir: dir,
        autoStart: false,
        includeAuxiliary: true,
      },
      session: {
        async hook(name, callback) {
          assert.equal(name, 'model.request');
          modelRequestHook = callback;
          return { dispose: async () => {} };
        },
        async get({ sessionID }) {
          return sessions.get(sessionID);
        },
        async synthetic(input) {
          syntheticReports.push({
            sessionID: input.sessionID,
            text: input.text,
            resume: input.resume,
          });
        },
      },
      command: {
        async transform(callback) {
          callback({
            add(def) {
              registeredCommand = def;
            },
          });
          return { dispose: async () => {} };
        },
      },
    };

    const plugin = createOpenCodePlugin({
      livenessTtlMs: 50,
      openUrl: async (url) => {
        openedUrls.push(url);
      },
    });
    const cleanup = await plugin.setup(ctx);
    assert.ok(modelRequestHook);
    assert.ok(registeredCommand);
    assert.equal(registeredCommand.name, 'loom');

    // 1. Primary request rewrites baseURL and attaches attribution headers.
    const event: OpenCodeModelRequestEvent = {
      sessionID: 'ses_child_001',
      agent: 'build',
      model: { providerID: 'openai', id: 'gpt-4o' },
      kind: 'primary',
      baseURL: `${upstreamBase}/v1`,
      headers: { authorization: 'Bearer sk-test' },
    };
    await modelRequestHook(event);
    assert.equal(
      event.baseURL,
      `${loomBase}/proxy/@opencode/${encodeURIComponent(`${upstreamBase}/v1`)}`,
    );
    assert.equal(event.headers['x-loom-client'], 'opencode');
    assert.equal(event.headers['x-loom-session'], 'ses_child_001');
    assert.equal(event.headers['x-loom-provider'], 'openai');
    assert.equal(event.headers['x-loom-cwd'], encodeURIComponent('/workspace/my-repo'));
    assert.equal(
      event.headers['x-loom-session-name'],
      encodeURIComponent('Fix OpenCode integration'),
    );
    assert.equal(event.headers['x-loom-origin'], 'subagent');
    assert.equal(event.headers['x-loom-parent-session'], 'ses_parent_001');
    assert.equal(event.headers['x-loom-purpose'], undefined);

    // Send real HTTP request through the rewritten proxy URL.
    const chatRes = await fetch(`${event.baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...event.headers,
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Inspect this OpenCode turn' }],
      }),
    });
    assert.equal(chatRes.status, 200);
    const recordId = chatRes.headers.get('x-loom-record-id');
    assert.ok(recordId);
    await chatRes.text();

    // Upstream must never see x-loom-* headers.
    assert.equal(seenHeaders?.['x-loom-client'], undefined);
    assert.equal(seenHeaders?.['x-loom-session'], undefined);
    assert.equal(seenHeaders?.['x-loom-parent-session'], undefined);

    // Non-inference endpoint passes through cleanly via /proxy/@opencode/...
    const modelsRes = await fetch(`${event.baseURL}/models`);
    assert.equal(modelsRes.status, 200);
    const modelsJson = (await modelsRes.json()) as { data?: Array<{ id?: string }> };
    assert.equal(modelsJson.data?.[0]?.id, 'gpt-4o');
    assert.ok(seenPaths.includes('GET /v1/models'));

    // Verify captured record landed in SQLite with full OpenCode attribution.
    const detail = await waitFor(async () => {
      const res = await fetch(`${loomBase}/api/requests/${recordId}`);
      if (!res.ok) return undefined;
      const body = (await res.json()) as Record<string, unknown>;
      return body.state === 'complete' ? body : undefined;
    }, 'OpenCode proxied request');
    assert.equal(detail.client, 'opencode');
    assert.equal(detail.sessionId, 'ses_child_001');
    assert.equal(detail.provider, 'openai');
    assert.equal(detail.cwd, '/workspace/my-repo');
    assert.equal(detail.sessionName, 'Fix OpenCode integration');
    assert.equal(detail.origin, 'subagent');
    assert.equal(detail.parentSession, 'ses_parent_001');

    // 2. Auxiliary request sets x-loom-purpose, and already-proxied baseURL is not double-wrapped.
    const auxEvent: OpenCodeModelRequestEvent = {
      sessionID: 'ses_child_001',
      agent: 'title',
      model: { providerID: 'openai', id: 'gpt-4o-mini' },
      kind: 'title',
      baseURL: `${upstreamBase}/v1`,
      headers: {},
    };
    await modelRequestHook(auxEvent);
    assert.equal(auxEvent.headers['x-loom-purpose'], 'title');
    const alreadyProxied = auxEvent.baseURL;
    await modelRequestHook(auxEvent);
    assert.equal(auxEvent.baseURL, alreadyProxied);

    // 3. /loom command reports status & opens panel without waking the model (resume: false).
    await registeredCommand.execute({
      sessionID: 'ses_child_001',
      prompt: { text: 'status' },
    });
    assert.equal(syntheticReports.length, 1);
    assert.equal(syntheticReports[0]?.resume, false);
    assert.match(syntheticReports[0]?.text ?? '', /Context Loom running/);
    assert.match(syntheticReports[0]?.text ?? '', /session=ses_child_001/);

    await registeredCommand.execute({
      sessionID: 'ses_child_001',
      prompt: { text: 'open' },
    });
    assert.equal(openedUrls.length, 1);
    assert.equal(openedUrls[0], `${loomBase}/?session=ses_child_001`);

    // 4. Fail-open when Loom goes offline after liveness TTL expires.
    await close(loom);
    await new Promise((resolve) => setTimeout(resolve, 65));
    const offlineEvent: OpenCodeModelRequestEvent = {
      sessionID: 'ses_child_001',
      agent: 'build',
      model: { providerID: 'openai', id: 'gpt-4o' },
      kind: 'primary',
      baseURL: `${upstreamBase}/v1`,
      headers: {},
    };
    await modelRequestHook(offlineEvent);
    assert.equal(offlineEvent.baseURL, `${upstreamBase}/v1`);
    assert.equal(offlineEvent.headers['x-loom-client'], undefined);

    await cleanup?.();
  } finally {
    await close(loom).catch(() => undefined);
    await close(upstream).catch(() => undefined);
    await storage.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('OpenCode plugin skips auxiliary requests when includeAuxiliary is false', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-opencode-aux-'));
  try {
    let hook: ((event: OpenCodeModelRequestEvent) => Promise<void> | void) | undefined;
    const plugin = createOpenCodePlugin({
      find: async () => ({
        service: 'context-loom',
        protocolVersion: 1,
        pid: 12345,
        dataDir: dir,
      }),
    });
    const cleanup = await plugin.setup({
      options: {
        baseUrl: 'http://127.0.0.1:18900',
        dataDir: dir,
        autoStart: false,
        includeAuxiliary: false,
      },
      session: {
        async hook(_name, cb) {
          hook = cb;
          return { dispose: async () => {} };
        },
      },
    });
    assert.ok(hook);

    const titleEvent: OpenCodeModelRequestEvent = {
      sessionID: 'ses_aux',
      agent: 'title',
      model: { providerID: 'openai', id: 'gpt-4o-mini' },
      kind: 'title',
      baseURL: 'https://api.openai.com/v1',
      headers: {},
    };
    await hook(titleEvent);
    assert.equal(titleEvent.baseURL, 'https://api.openai.com/v1');

    const primaryEvent: OpenCodeModelRequestEvent = {
      sessionID: 'ses_aux',
      agent: 'build',
      model: { providerID: 'openai', id: 'gpt-4o' },
      kind: 'primary',
      baseURL: 'https://api.openai.com/v1',
      headers: {},
    };
    await hook(primaryEvent);
    assert.equal(
      primaryEvent.baseURL,
      'http://127.0.0.1:18900/proxy/@opencode/https%3A%2F%2Fapi.openai.com%2Fv1',
    );

    await cleanup?.();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
