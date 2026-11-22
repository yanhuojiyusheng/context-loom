import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createPiProxyExtension, type PiExtensionApi } from '../extensions/pi.ts';
import { AsyncStorage } from '../src/async-storage.ts';
import { PiRequestJournal } from '../src/pi-request-journal.ts';
import { createLoomServer } from '../src/server.ts';
import { Storage } from '../src/storage.ts';

const context = {
  model: { provider: 'test', api: 'openai-completions', baseUrl: 'https://example.com/v1' },
  modelRegistry: { getModelsOfType: () => [] },
  sessionManager: { getSessionId: () => 'session', getLeafId: () => null },
};
function extension(journal?: PiRequestJournal) {
  const handlers = new Map<string, Parameters<PiExtensionApi['on']>[1]>();
  createPiProxyExtension(
    { registerProvider: () => {}, on: (name, handler) => handlers.set(name, handler) },
    async () => {},
    journal ? { journal } : {},
  );
  return handlers;
}
async function completeAttempt(handlers: ReturnType<typeof extension>) {
  await handlers.get('before_provider_headers')?.({ headers: {} }, context);
  await handlers.get('before_provider_request')?.(
    { payload: { messages: [{ role: 'user', content: 'Preserve this request' }] } },
    context,
  );
  await handlers.get('message_end')?.(
    {
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Answer' }],
        stopReason: 'stop',
      },
    },
    context,
  );
}

test('a healthy HTTP service confirms committed archives while its writer is blocked', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-ack-'));
  const path = join(dir, 'loom.sqlite');
  const id = randomUUID();
  const seed = new Storage(path);
  seed.create({ id, sessionId: 'session', createdAt: '2026-01-01', request: { messages: [] } });
  seed.complete(id, {
    status: 'complete',
    rawResponse: 'Original bytes',
    response: { messages: [{ role: 'assistant', content: 'Recorded reply' }], complete: true },
  });
  seed.close();
  const storage = new AsyncStorage(path);
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [] });
  await server.ready();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const probeArchive = (input: { id: string; sessionId: string }) =>
    fetch(`${base}/api/pi/replay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(10_000),
    });
  const lock = new DatabaseSync(path);
  let writing: Promise<void> | undefined;
  try {
    // Open the read worker before testing independence from the blocked writer.
    assert.deepEqual(await (await probeArchive({ id, sessionId: 'session' })).json(), {
      persisted: true,
    });
    lock.exec('BEGIN IMMEDIATE');
    let settled = false;
    writing = storage
      .create(
        { id: randomUUID(), sessionId: 'session', createdAt: '2026-01-02', request: {} },
        5000,
      )
      .finally(() => {
        settled = true;
      });
    void writing.catch(() => {});
    assert.equal((await fetch(`${base}/api/status`)).status, 200);
    for (const [probe, persisted] of [
      [{ id, sessionId: 'session' }, true],
      [{ id, sessionId: 'wrong-session' }, false],
      [{ id: randomUUID(), sessionId: 'session' }, false],
    ] as const) {
      const response = await probeArchive(probe);
      assert.deepEqual(await response.json(), { persisted });
    }
    assert.equal(settled, false, 'ACK probes must not wait for the queued write');
  } finally {
    if (lock.isTransaction) lock.exec('ROLLBACK');
    lock.close();
    try {
      await writing;
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await server.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('Pi merges repeated confirmation timeouts and reports their cumulative count', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-warning-'));
  const fetch = globalThis.fetch;
  const error = console.error;
  const clock = Date.now;
  let now = 100_000;
  const warnings: string[] = [];
  globalThis.fetch = async () => new Response('{}');
  console.error = (...args) => {
    warnings.push(args.join(' '));
  };
  Date.now = () => now;
  const journal = new PiRequestJournal(dir, async () => {
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  });
  const handlers = extension(journal);
  try {
    for (let n = 0; n < 3; n++) {
      await completeAttempt(handlers);
      await journal.replay().catch(() => undefined);
    }
    assert.equal(warnings.length, 1, 'identical retries must not print a line every time');
    now += 30_001;
    await completeAttempt(handlers);
    await journal.replay().catch(() => undefined);
    assert.equal(warnings.length, 2);
    assert.match(warnings[1] ?? '', /累计 4 次/);
    assert.equal((await readdir(dir)).length, 8, 'unconfirmed archives must remain on disk');
  } finally {
    await handlers.get('session_shutdown')?.({}, context);
    globalThis.fetch = fetch;
    console.error = error;
    Date.now = clock;
    await rm(dir, { recursive: true, force: true });
  }
});

test('Pi allows a full archived-context upload more time than a metadata ACK probe', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-journal-upload-'));
  const savedDir = process.env.LOOM_DATA_DIR;
  const fetch = globalThis.fetch;
  const timeout = AbortSignal.timeout;
  const deadlines: number[] = [];
  let uploaded!: () => void;
  const upload = new Promise<void>((resolve) => {
    uploaded = resolve;
  });
  process.env.LOOM_DATA_DIR = dir;
  AbortSignal.timeout = (milliseconds) => {
    deadlines.push(milliseconds);
    return timeout(milliseconds);
  };
  globalThis.fetch = async (input, init) => {
    const replay = String(input).endsWith('/api/pi/replay');
    const record = JSON.parse(String(init?.body ?? '{}'));
    if (replay && record.request) uploaded();
    return new Response(JSON.stringify(replay ? { persisted: !!record.request } : {}));
  };
  const handlers = extension();
  try {
    await completeAttempt(handlers);
    await upload;
    await handlers.get('session_shutdown')?.({}, context);
    assert.deepEqual(deadlines, [1000, 5_000, 30_000]);
    assert.deepEqual(await readdir(join(dir, 'pi-pending')), []);
  } finally {
    await handlers.get('session_shutdown')?.({}, context);
    if (savedDir === undefined) delete process.env.LOOM_DATA_DIR;
    else process.env.LOOM_DATA_DIR = savedDir;
    globalThis.fetch = fetch;
    AbortSignal.timeout = timeout;
    await rm(dir, { recursive: true, force: true });
  }
});
