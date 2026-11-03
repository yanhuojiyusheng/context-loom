import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { listen, shutdownServer } from '../src/server-listen.ts';
import { findService } from '../src/service.ts';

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
    const responsePromise = fetch(`${baseUrl}/api/status`, { signal: AbortSignal.timeout(3000) });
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
      signal: AbortSignal.timeout(1000),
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
  const starting = listen({ baseUrl, port: address.port, dataDir: dir });
  try {
    await waiting;
    // A concurrent `loom start` probes here while the winner is still opening storage.
    // It must see "not ready" rather than an incompatible-listener error.
    assert.equal(await findService(baseUrl), null);
    const response = await fetch(`${baseUrl}/api/status`, {
      signal: AbortSignal.timeout(2000),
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
    AsyncStorage.prototype.waitUntilReady = originalReady;
    await rm(dir, { recursive: true, force: true });
  }
});
