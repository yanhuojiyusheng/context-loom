import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { lockDataDirectory } from '../src/data-directory-lock.ts';
import { PiSync } from '../src/pi-sync.ts';
import { listen, shutdownServer } from '../src/server-listen.ts';
import { findService, shutdownTokenPath } from '../src/service.ts';
import { Storage } from '../src/storage.ts';

test('requests during storage startup receive a response and later requests are served normally', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-listen-startup-'));
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const originalReady = AsyncStorage.prototype.waitUntilReady;
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  AsyncStorage.prototype.waitUntilReady = async function () {
    entered();
    await gate;
    await originalReady.call(this);
  };
  let started: Awaited<ReturnType<typeof listen>> | undefined;
  const starting = listen({ baseUrl, port: address.port, dataDir: dir });
  const requestChannel = channel('http.server.request.start');
  let requestArrived!: () => void;
  const arrival = new Promise<void>((resolve) => {
    requestArrived = resolve;
  });
  const onRequest = () => requestArrived();
  requestChannel.subscribe(onRequest);
  try {
    await waiting;
    const responsePromise = fetch(`${baseUrl}/api/status`, { signal: AbortSignal.timeout(15_000) });
    await Promise.race([
      arrival,
      responsePromise.then(() => {
        throw new Error('request was not observed during startup');
      }),
    ]);
    release();
    started = await starting;
    const response = await responsePromise;
    assert.equal(response.status, 200);
    await response.text();
    const readyResponse = await fetch(`${baseUrl}/api/status`, {
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(readyResponse.status, 200);
    await readyResponse.text();
  } finally {
    requestChannel.unsubscribe(onRequest);
    release();
    started ??= await starting.catch(() => undefined);
    if (started) await shutdownServer(started);
    AsyncStorage.prototype.waitUntilReady = originalReady;
    await rm(dir, { recursive: true, force: true });
  }
});

test('sync stop failure still closes storage and releases the data directory lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-shutdown-error-'));
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const originalStop = PiSync.prototype.stop;
  const originalClose = AsyncStorage.prototype.close;
  let storage: AsyncStorage | undefined;
  const originalReady = AsyncStorage.prototype.waitUntilReady;
  AsyncStorage.prototype.waitUntilReady = function () {
    storage = this;
    return originalReady.call(this);
  };
  const server = await listen({
    baseUrl: `http://127.0.0.1:${address.port}`,
    port: address.port,
    dataDir: dir,
  });
  PiSync.prototype.stop = async function () {
    await originalStop.call(this);
    throw new Error('simulated sync stop failure');
  };
  try {
    await assert.rejects(shutdownServer(server), /simulated sync stop failure/);
    const release = lockDataDirectory(dir);
    release();
  } finally {
    PiSync.prototype.stop = originalStop;
    AsyncStorage.prototype.waitUntilReady = originalReady;
    if (storage) await originalClose.call(storage);
    await rm(dir, { recursive: true, force: true });
  }
});

test('shutdown drains a pending proxy write, releases the lock, and permits restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-shutdown-pending-'));
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }),
    );
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamAddress = upstream.address();
  assert(upstreamAddress && typeof upstreamAddress !== 'string');
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const baseUrl = `http://127.0.0.1:${address.port}`;
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let releaseSync!: () => void;
  let enteredSync!: () => void;
  const syncGate = new Promise<void>((resolve) => {
    releaseSync = resolve;
  });
  const syncWaiting = new Promise<void>((resolve) => {
    enteredSync = resolve;
  });
  const originalCreate = AsyncStorage.prototype.create;
  const originalRefs = AsyncStorage.prototype.listPiSourceRefs;
  let blockSync = true;
  AsyncStorage.prototype.listPiSourceRefs = async function () {
    if (blockSync) {
      blockSync = false;
      enteredSync();
      await syncGate;
    }
    return originalRefs.call(this);
  };
  AsyncStorage.prototype.create = async function (...args) {
    entered();
    await gate;
    return originalCreate.apply(this, args);
  };
  let server: Awaited<ReturnType<typeof listen>> | undefined;
  try {
    server = await listen({ baseUrl, port: address.port, dataDir: dir });
    await syncWaiting;
    const upstreamUrl = `http://127.0.0.1:${upstreamAddress.port}`;
    const response = fetch(`${baseUrl}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loom-session': 'shutdown-test' },
      body: JSON.stringify({ model: 'test', messages: [{ role: 'user', content: 'hello' }] }),
    });
    await waiting;
    assert.equal((await response).status, 200);
    const stopping = shutdownServer(server);
    releaseSync();
    release();
    await stopping;
    server = undefined;
    const restarted = await listen({ baseUrl, port: address.port, dataDir: dir });
    server = restarted;
    const records = (await (await fetch(`${baseUrl}/api/requests`)).json()) as {
      sessionId: string;
      complete: boolean;
    }[];
    assert.ok(records.some((record) => record.sessionId === 'shutdown-test' && record.complete));
  } finally {
    release();
    releaseSync();
    AsyncStorage.prototype.create = originalCreate;
    AsyncStorage.prototype.listPiSourceRefs = originalRefs;
    if (server) await shutdownServer(server);
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('shutdown saves a stalled proxy response before releasing the port for restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-shutdown-stalled-'));
  const partial = 'data: {"choices":[{"delta":{"content":"partial reply"}}]}\n\n';
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(partial);
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamAddress = upstream.address();
  assert(upstreamAddress && typeof upstreamAddress !== 'string');
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const options = { baseUrl, port: address.port, dataDir: dir };
  let server: Awaited<ReturnType<typeof listen>> | undefined;
  try {
    server = await listen(options);
    const upstreamUrl = `http://127.0.0.1:${upstreamAddress.port}`;
    const response = await fetch(
      `${baseUrl}/proxy/${encodeURIComponent(upstreamUrl)}/chat/completions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-loom-session': 'shutdown-stalled' },
        body: JSON.stringify({
          model: 'test',
          messages: [{ role: 'user', content: 'hello' }],
          stream: true,
        }),
      },
    );
    assert.equal(response.status, 200);
    const id = response.headers.get('x-loom-record-id');
    assert.ok(id);
    const reader = response.body!.getReader();
    const chunk = await reader.read();
    assert.equal(Buffer.from(chunk.value ?? []).toString(), partial);
    const disconnected = assert.rejects(reader.read());
    await Promise.all([shutdownServer(server, 5_000), disconnected]);
    server = undefined;
    server = await listen(options);
    const saved = await fetch(`${baseUrl}/api/requests/${id}`);
    assert.equal(saved.status, 200);
    const detail = (await saved.json()) as {
      state: string;
      error: string;
      response: { raw: string; complete: boolean };
    };
    assert.match(detail.error, /shutdown interrupted/i);
    assert.equal(detail.response.raw, partial);
    assert.equal(detail.response.complete, false);
  } finally {
    if (server) {
      if (server.listening) await shutdownServer(server);
      else await server.shutdown();
    }
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('POST /api/shutdown requires the per-process token and same-origin host', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-shutdown-token-'));
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const baseUrl = `http://127.0.0.1:${address.port}`;
  let stopped = 0;
  const server = await listen({
    baseUrl,
    port: address.port,
    dataDir: dir,
    shutdownToken: 'secret-token',
    onShutdown: () => {
      stopped++;
    },
  });
  try {
    const missing = await fetch(`${baseUrl}/api/shutdown`, { method: 'POST' });
    assert.equal(missing.status, 403);
    await missing.text();
    const wrong = await fetch(`${baseUrl}/api/shutdown`, {
      method: 'POST',
      headers: { 'x-loom-shutdown': 'guess' },
    });
    assert.equal(wrong.status, 403);
    await wrong.text();
    const crossOrigin = await fetch(`${baseUrl}/api/shutdown`, {
      method: 'POST',
      headers: { 'x-loom-shutdown': 'secret-token', origin: 'http://evil.example' },
    });
    assert.equal(crossOrigin.status, 403);
    await crossOrigin.text();
    const stalePid = await fetch(`${baseUrl}/api/shutdown`, {
      method: 'POST',
      headers: { 'x-loom-shutdown': 'secret-token', 'x-loom-pid': String(process.pid + 1) },
    });
    assert.equal(stalePid.status, 403);
    await stalePid.text();
    assert.equal(stopped, 0, 'an unauthorized request must not stop the service');
    const accepted = await fetch(`${baseUrl}/api/shutdown`, {
      method: 'POST',
      headers: { 'x-loom-shutdown': 'secret-token' },
    });
    assert.equal(accepted.status, 200);
    await accepted.text();
    for (let attempt = 0; attempt < 50 && stopped === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(stopped, 1);
  } finally {
    await shutdownServer(server);
    await rm(dir, { recursive: true, force: true });
  }
});

test('a starting service answers with its identity instead of looking foreign', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-listen-probe-'));
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const originalReady = AsyncStorage.prototype.waitUntilReady;
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  AsyncStorage.prototype.waitUntilReady = async function () {
    entered();
    await gate;
    await originalReady.call(this);
  };
  let started: Awaited<ReturnType<typeof listen>> | undefined;
  const starting = listen({
    baseUrl,
    port: address.port,
    dataDir: dir,
    shutdownToken: 'startup-token',
  });
  try {
    await waiting;
    // The token is published under the data-directory lock before storage is ready.
    assert.equal(await readFile(shutdownTokenPath(dir), 'utf8'), 'startup-token');
    // A concurrent `loom start` probes here while the winner is still opening storage.
    // It must see "not ready" rather than an incompatible-listener error.
    assert.equal(await findService(baseUrl), null);
    const response = await fetch(`${baseUrl}/api/status`, {
      signal: AbortSignal.timeout(10_000),
      headers: { 'x-loom-probe': '1' },
    });
    const body = (await response.json()) as { service?: string; starting?: boolean; pid?: number };
    assert.equal(response.status, 503);
    assert.equal(body.service, 'context-loom');
    assert.equal(body.starting, true);
    assert.equal(body.pid, process.pid);
    release();
    started = await starting;
    const ready = await findService(baseUrl);
    assert.equal(ready?.pid, process.pid);
  } finally {
    release();
    started ??= await starting.catch(() => undefined);
    if (started) await shutdownServer(started);
    assert.equal(existsSync(shutdownTokenPath(dir)), false);
    AsyncStorage.prototype.waitUntilReady = originalReady;
    await rm(dir, { recursive: true, force: true });
  }
});

test('listen purges expired recycle-bin sessions on startup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-listen-trash-cleanup-'));
  let server: Awaited<ReturnType<typeof listen>> | undefined;
  let seed: Storage | undefined = new Storage(join(dir, 'loom.sqlite'));
  try {
    seed.create({
      id: 'req-expired-trash',
      sessionId: 'expired-trash-session',
      createdAt: '2026-01-01T00:00:00.000Z',
      request: {
        protocol: 'openai',
        endpoint: '/v1/chat/completions',
        method: 'POST',
        url: 'https://example.test/v1/chat/completions',
        headers: {},
        body: { model: 'gpt-5', messages: [{ role: 'user', content: 'expired trash' }] },
      },
      summary: { model: 'gpt-5', firstUser: 'expired trash' },
    });
    seed.complete('req-expired-trash', { status: 'complete', response: { ok: true } });
    const deleted = seed.deleteHomeSessions([{ sessionId: 'expired-trash-session' }]);
    assert.deepEqual(deleted.deleted, ['expired-trash-session']);
    seed.close();
    seed = undefined;
    const db = new DatabaseSync(join(dir, 'loom.sqlite'));
    try {
      const updated = db
        .prepare('UPDATE session_trash SET expires_at = ? WHERE session_id = ?')
        .run('2020-01-01T00:00:00.000Z', 'expired-trash-session');
      assert.equal(Number(updated.changes), 1);
    } finally {
      db.close();
    }
    server = await listen({ baseUrl: 'http://127.0.0.1:0', port: 0, dataDir: dir });
    let trashTotal = -1;
    for (let attempt = 0; attempt < 100; attempt++) {
      const response: Response = await fetch(
        `${server.origin}/api/home/sessions?page=0&limit=20&format=summary&view=trash`,
        { signal: AbortSignal.timeout(5_000) },
      );
      assert.equal(response.status, 200);
      const body = (await response.json()) as { total: number };
      trashTotal = body.total;
      if (trashTotal === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(trashTotal, 0, 'expired trash must be purged by startup cleanup');
  } finally {
    seed?.close();
    if (server) await shutdownServer(server);
    await rm(dir, { recursive: true, force: true });
  }
});

test('a startup failure keeps the original error when cleanup also rejects', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-listen-cleanup-failure-'));
  const logged: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    logged.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' '));
  });
  const originalReady = AsyncStorage.prototype.waitUntilReady;
  const originalStop = PiSync.prototype.stop;
  t.mock.method(AsyncStorage.prototype, 'waitUntilReady', async function (this: AsyncStorage) {
    await originalReady.call(this);
    throw new Error('ORIGINAL startup failure');
  });
  t.mock.method(PiSync.prototype, 'stop', async function (this: PiSync) {
    await originalStop.call(this);
    throw new Error('CLEANUP failure');
  });
  try {
    await assert.rejects(
      listen({ baseUrl: 'http://127.0.0.1:0', port: 0, dataDir: dir }),
      (error: unknown) => {
        assert(error instanceof Error);
        assert.equal(error.message, 'ORIGINAL startup failure');
        return true;
      },
    );
    assert.ok(
      logged.some((line) => line.includes('CLEANUP failure')),
      `cleanup failure was not logged: ${logged.join('\n')}`,
    );
    const release = lockDataDirectory(dir);
    release();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failed startup keeps its identity and cause visible while storage shuts down', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-listen-failed-'));
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const originalReady = AsyncStorage.prototype.waitUntilReady;
  const originalStop = PiSync.prototype.stop;
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stopping = new Promise<void>((resolve) => {
    entered = resolve;
  });
  t.mock.method(AsyncStorage.prototype, 'waitUntilReady', async function (this: AsyncStorage) {
    await originalReady.call(this);
    throw new Error('Database schema requires offline migration');
  });
  t.mock.method(PiSync.prototype, 'stop', async function (this: PiSync) {
    entered();
    await gate;
    await originalStop.call(this);
  });
  const starting = assert.rejects(
    listen({ baseUrl, port: address.port, dataDir: dir }),
    /offline migration/,
  );
  try {
    await stopping;
    await assert.rejects(findService(baseUrl), /Loom failed to start:.*offline migration/);
  } finally {
    release();
    await starting;
    await rm(dir, { recursive: true, force: true });
  }
});
