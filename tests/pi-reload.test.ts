import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { piProviderFixture } from './pi-provider-fixture.ts';

test('shutdown preserves a provider installed later by another extension', async () => {
  const fixture = piProviderFixture();
  try {
    await fixture.start();
    assert.notEqual(fixture.provider(), fixture.original);
    const updated = { ...fixture.provider(), streamSimple: fixture.original.streamSimple };
    fixture.replace(updated);
    await fixture.shutdown();
    assert.equal(fixture.provider(), updated);
  } finally {
    await fixture.shutdown();
  }
});

for (const throwFrom of ['streamSimple', 'result'] as const) {
  test(`shutdown removes the transport when the last provider ${throwFrom} throws synchronously`, async () => {
    const fetchBefore = globalThis.fetch;
    const fixture = piProviderFixture();
    const failure = new Error('fixture synchronous failure');
    let stopping: Promise<unknown> | undefined;
    const fail = () => {
      stopping = Promise.resolve(fixture.shutdown());
      throw failure;
    };
    fixture.original.streamSimple = () => {
      if (throwFrom === 'streamSimple') return fail();
      return {
        *[Symbol.iterator]() {
          yield null;
        },
        async *[Symbol.asyncIterator]() {
          yield null;
        },
        result: fail,
      };
    };
    try {
      await fixture.start();
      assert.notEqual(globalThis.fetch, fetchBefore);
      assert.throws(
        () => fixture.request(),
        (error) => error === failure,
      );
      await stopping;
      assert.equal(fixture.provider(), fixture.original);
      assert.equal(globalThis.fetch, fetchBefore);
      await fixture.shutdown();
      assert.equal(globalThis.fetch, fetchBefore);
    } finally {
      await fixture.shutdown();
      globalThis.fetch = fetchBefore;
    }
  });
}

test('reload aborts an unconfirmed replay and leaves its archive for the next instance', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-reload-abort-'));
  const savedUrl = process.env.LOOM_URL;
  const savedDir = process.env.LOOM_DATA_DIR;
  let arrived!: () => void;
  const uploadArrived = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body.request) {
      arrived();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ persisted: false }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  process.env.LOOM_URL = `http://127.0.0.1:${address.port}`;
  process.env.LOOM_DATA_DIR = dir;
  const fixture = piProviderFixture({ journal: {} });
  let shutdown: Promise<unknown> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await fixture.start();
    await fixture.request();
    await uploadArrived;
    shutdown = Promise.resolve(fixture.shutdown());
    const completed = await Promise.race([
      shutdown.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 2000);
      }),
    ]);
    assert.equal(completed, true, 'reload must cancel the network wait');
    assert.equal((await readdir(join(dir, 'pi-pending'))).length, 2);
  } finally {
    if (timer) clearTimeout(timer);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await shutdown;
    if (!shutdown) await fixture.shutdown();
    if (savedUrl === undefined) delete process.env.LOOM_URL;
    else process.env.LOOM_URL = savedUrl;
    if (savedDir === undefined) delete process.env.LOOM_DATA_DIR;
    else process.env.LOOM_DATA_DIR = savedDir;
    await rm(dir, { recursive: true, force: true });
  }
});
