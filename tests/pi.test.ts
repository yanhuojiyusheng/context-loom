import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createPiProxyExtension,
  getPiProxyBaseUrl,
  type PiExtensionApi,
} from '../extensions/pi.ts';
import { localTransport } from '../src/local-fetch.ts';
import { type PiReplayRecord, PiRequestJournal } from '../src/pi-request-journal.ts';
import { piProviderFixture } from './pi-provider-fixture.ts';

test('builds the local route from the upstream base URL including /v1', () => {
  assert.equal(
    getPiProxyBaseUrl('https://api.example.com/v1', 'http://127.0.0.1:18900'),
    `http://127.0.0.1:18900/proxy/${encodeURIComponent('https://api.example.com/v1')}`,
  );
});

test('honours LOOM_URL when no base is passed', () => {
  const saved = process.env.LOOM_URL;
  process.env.LOOM_URL = 'http://127.0.0.1:18999/';
  try {
    assert.equal(
      getPiProxyBaseUrl('https://api.example.com/v1'),
      `http://127.0.0.1:18999/proxy/${encodeURIComponent('https://api.example.com/v1')}`,
    );
  } finally {
    if (saved === undefined) delete process.env.LOOM_URL;
    else process.env.LOOM_URL = saved;
  }
});

test('preserves input and never routes models after service startup fails', async () => {
  const registrations: unknown[] = [];
  const handlers = new Map<string, Parameters<PiExtensionApi['on']>[1]>();
  createPiProxyExtension(
    {
      registerProvider: (...args) => {
        registrations.push(args);
      },
      on: (event, handler) => {
        handlers.set(event, handler);
      },
    },
    async () => {
      throw new Error('foreign service');
    },
    { journal: false },
  );
  const ctx = {
    model: { provider: 'custom', api: 'openai-completions', baseUrl: 'https://example.com/v1' },
    modelRegistry: {},
    sessionManager: { getSessionId: () => 'session', getLeafId: () => null },
  };
  const sessionStart = handlers.get('session_start');
  const modelSelect = handlers.get('model_select');
  assert(sessionStart && modelSelect);
  await sessionStart({}, ctx);
  await modelSelect({}, ctx);
  assert.deepEqual(registrations, []);
  for (const api of ['openai-completions', 'openai-responses', 'anthropic-messages']) {
    assert.deepEqual(
      await handlers.get('input')?.({}, { ...ctx, model: { ...ctx.model, api } }),
      undefined,
      `${api} input must reach the original provider when Loom fails`,
    );
  }
  assert.equal(
    await handlers.get('input')?.(
      {},
      {
        ...ctx,
        model: { ...ctx.model, api: 'google-generative-ai' },
      },
    ),
    undefined,
    'unsupported APIs must remain usable when Loom fails',
  );
});

test('checks the service again before every provider request', async (t) => {
  t.mock.method(localTransport, 'fetch', async () => new Response('{}'));
  let checks = 0;
  const fixture = piProviderFixture({
    ensure: async () => {
      checks++;
    },
  });
  try {
    await fixture.start();
    await fixture.request();
    await fixture.request();
    assert.equal(checks, 3);
  } finally {
    await fixture.shutdown();
  }
});

test('captures session, branch and title at provider invocation', async (t) => {
  t.mock.method(localTransport, 'fetch', async () => new Response('{}'));
  let sessionId = 'session-a';
  let leaf: string | null = 'leaf-1';
  let title: string | undefined = '重构缓存图';
  const sends: { baseUrl: string; headers: Record<string, string | null> }[] = [];
  const fixture = piProviderFixture({
    context: {
      modelRegistry: {},
      sessionManager: {
        getSessionId: () => sessionId,
        getLeafId: () => leaf,
        getSessionName: () => title,
      },
    },
    send: async (model, _payload, options) => {
      sends.push({ baseUrl: model.baseUrl, headers: options?.headers ?? {} });
    },
  });
  try {
    await fixture.start();
    await fixture.request();
    sessionId = 'session-b';
    leaf = 'leaf-2';
    title = '重命名\n过的';
    await fixture.request();
    leaf = null;
    title = undefined;
    await fixture.request();
    assert.deepEqual(
      sends.map(({ headers }) => headers['x-loom-session']),
      ['session-a', 'session-b', 'session-b'],
    );
    assert.deepEqual(
      sends.map(({ headers }) => headers['x-loom-branch']),
      ['leaf-1', 'leaf-2', null],
    );
    assert.deepEqual(
      sends.map(({ headers }) => decodeURIComponent(headers['x-loom-session-name'] ?? '')),
      ['重构缓存图', '重命名 过的', ''],
    );
    assert(sends.every(({ baseUrl }) => baseUrl === getPiProxyBaseUrl(fixture.ctx.model!.baseUrl)));
    assert.equal(new Set(sends.map(({ headers }) => headers['x-loom-request-id'])).size, 3);
  } finally {
    await fixture.shutdown();
  }
});

test('a rejected provider call still ends its archive instead of waiting for Pi to exit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-plugin-rejected-'));
  const sent: PiReplayRecord[] = [];
  const journal = new PiRequestJournal(dir, async (record) => {
    sent.push(record);
    return record.request !== undefined;
  });
  let id: string | null | undefined;
  const fixture = piProviderFixture({
    journal: { journal },
    send: async (_model, _payload, options) => {
      id = options?.headers?.['x-loom-request-id'];
      throw new Error('provider exploded');
    },
  });
  try {
    await fixture.start();
    await assert.rejects(
      fixture.request({ messages: [{ role: 'user', content: 'Please reject me' }] }),
      /provider exploded/,
    );
    assert.match(String(id), /^[0-9a-f-]{36}$/i);
    assert.deepEqual(
      (await readdir(dir)).sort(),
      [`${id}.request.json`, `${id}.terminal.json`],
      'the request body is kept and the ended call is marked',
    );
    await journal.replay();
    assert.equal(sent.at(-1)?.failure, 'provider exploded');
    assert.deepEqual(await readdir(dir), [], 'the confirmed archive is removed');
  } finally {
    await fixture.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a settled call without an assistant message is marked as ended', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-plugin-empty-'));
  const sent: PiReplayRecord[] = [];
  const journal = new PiRequestJournal(dir, async (record) => {
    sent.push(record);
    return record.request !== undefined;
  });
  const fixture = piProviderFixture({
    journal: { journal },
    send: async () => {},
  });
  try {
    await fixture.start();
    await fixture.request({ messages: [{ role: 'user', content: 'Nothing comes back' }] }, {});
    await journal.replay();
    assert.equal(sent.at(-1)?.failure, 'no assistant message');
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await fixture.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a reply file that cannot be written still ends the call and carries the reply', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-plugin-reply-write-'));
  const calls: PiReplayRecord[] = [];
  const journal = new PiRequestJournal(dir, async (record) => {
    calls.push(record);
    return record.request !== undefined;
  });
  const finish = journal.finish.bind(journal);
  // The reply write is the only failing step; the archive and terminal marker must still land.
  journal.finish = async () => {
    throw new Error('ENOSPC: no space left on device');
  };
  const fixture = piProviderFixture({
    journal: { journal },
    send: async () => {},
  });
  try {
    await fixture.start();
    await fixture.request(
      { messages: [{ role: 'user', content: 'Keep my reply' }] },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Recovered text' }],
      },
    );
    const files = (await readdir(dir)).sort();
    assert.equal(files.length, 2);
    assert.match(files[0] ?? '', /\.request\.json$/);
    assert.match(files[1] ?? '', /\.terminal\.json$/, 'the ended call must not wait for its owner');
    const terminal = JSON.parse(await readFile(join(dir, files[1]!), 'utf8')) as {
      reason?: string;
      reason2?: string;
      failure?: string;
      assistant?: { content?: unknown };
    };
    assert.match(String(terminal.reason), /reply write failed: ENOSPC/);
    assert.match(JSON.stringify(terminal.assistant), /Recovered text/);
  } finally {
    journal.finish = finish;
    await fixture.shutdown();
  }
  // A fresh scan (as after a restart) must still see the reply, not "no assistant message".
  const restarted = new PiRequestJournal(dir, async (record) => {
    calls.push(record);
    return record.request !== undefined;
  });
  try {
    await restarted.replay();
    assert.match(String(calls.at(-1)?.failure), /reply write failed/);
    assert.match(JSON.stringify(calls.at(-1)?.assistant), /Recovered text/);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an archive created before a failed reply write is replayable after restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-plugin-write-'));
  const calls: PiReplayRecord[] = [];
  const journal = new PiRequestJournal(dir, async (record) => {
    calls.push(record);
    return record.request !== undefined;
  });
  const id = randomUUID();
  try {
    await journal.begin({
      id,
      sessionId: 'restart-session',
      branchId: null,
      createdAt: '2026-11-26T00:00:00.000Z',
      request: { model: 'route', messages: [{ role: 'user', content: 'Survive a restart' }] },
    });
    // The reply write fails before any file exists; the call is over, so the marker must land.
    await journal.abandon(id, 'reply write failed', { replay: false });
    const restarted = new PiRequestJournal(dir, async (record) => {
      calls.push(record);
      return record.request !== undefined;
    });
    await restarted.replay();
    assert.equal(calls.at(-1)?.failure, 'reply write failed');
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an offline provider result remains on disk until restart ACK', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-plugin-offline-'));
  const journal = new PiRequestJournal(dir, async () => false);
  let checks = 0;
  let id: string | null | undefined;
  const fixture = piProviderFixture({
    journal: { journal },
    ensure: async () => {
      if (checks++ > 0) throw new Error('test service stopped');
    },
    send: async (_model, _payload, options) => {
      id = options?.headers?.['x-loom-request-id'];
    },
  });
  try {
    await fixture.start();
    const payload = { messages: [{ role: 'user', content: 'Recover the user request' }] };
    const assistant = {
      role: 'assistant',
      model: 'actual',
      stopReason: 'error',
      content: [],
      errorMessage: 'service stopped',
    };
    await fixture.request(payload, assistant, { authorization: 'Bearer must-not-be-archived' });
    assert.match(String(id), /^[0-9a-f-]{36}$/i);
    assert.equal((await readdir(dir)).length, 2);
    const archive = await readFile(join(dir, `${id}.request.json`), 'utf8');
    assert.ok(!archive.includes('must-not-be-archived'));
    assert.deepEqual(JSON.parse(archive).request, payload);
    let imported = 0;
    await new PiRequestJournal(dir, async (record) => {
      imported++;
      return !!record.request;
    }).replay();
    assert.equal(imported, 2, 'probe followed by one archived-request replay');
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await fixture.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
