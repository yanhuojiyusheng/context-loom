import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPiProxyExtension, type PiExtensionApi } from '../extensions/pi.ts';
import { PiRequestJournal } from '../src/pi-request-journal.ts';

const ctx = {
  model: { provider: 'test', api: 'openai-completions', baseUrl: 'https://example.com/v1' },
  modelRegistry: { getModelsOfType: () => [] },
  sessionManager: { getSessionId: () => 'session', getLeafId: () => null },
};

function extension(journal: PiRequestJournal | false = false) {
  const handlers = new Map<string, Parameters<PiExtensionApi['on']>[1]>();
  createPiProxyExtension(
    { registerProvider: () => {}, on: (event, handler) => handlers.set(event, handler) },
    async () => {},
    { journal },
  );
  return handlers;
}

test('a payload receiver that never replies cannot hold up the provider request', async () => {
  const saved = process.env.LOOM_URL;
  let arrived = false;
  const server = createServer((_req, _res) => {
    arrived = true;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  process.env.LOOM_URL = `http://127.0.0.1:${address.port}`;
  const handlers = extension();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await handlers.get('before_provider_headers')?.({ headers: {} }, ctx);
    const completed = await Promise.race([
      Promise.resolve(
        handlers.get('before_provider_request')?.({ payload: { messages: [] } }, ctx),
      ).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 2000);
      }),
    ]);
    assert.equal(arrived, true);
    assert.equal(completed, true, 'the optional payload upload must have a bounded wait');
  } finally {
    if (timer) clearTimeout(timer);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (saved === undefined) delete process.env.LOOM_URL;
    else process.env.LOOM_URL = saved;
  }
});

test('message completion persists the response without waiting for replay confirmation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-plugin-replay-wait-'));
  let confirm!: (persisted: boolean) => void;
  const confirmation = new Promise<boolean>((resolve) => {
    confirm = resolve;
  });
  const journal = new PiRequestJournal(dir, () => confirmation);
  const handlers = extension(journal);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const headers: Record<string, string | null> = {};
    await handlers.get('before_provider_headers')?.({ headers }, ctx);
    await handlers.get('before_provider_request')?.({ payload: { messages: [] } }, ctx);
    const assistant = { role: 'assistant', content: [{ type: 'text', text: 'Saved reply' }] };
    const completed = await Promise.race([
      Promise.resolve(handlers.get('message_end')?.({ message: assistant }, ctx)).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 1000);
      }),
    ]);
    assert.equal(completed, true, 'network confirmation must run outside message_end');
    assert.equal((await readdir(dir)).length, 2, 'unconfirmed archives must remain on disk');
    assert.deepEqual(
      JSON.parse(
        await readFile(join(dir, `${headers['x-loom-request-id']}.response.json`), 'utf8'),
      ),
      assistant,
    );
    confirm(true);
    await journal.replay();
    assert.equal((await readdir(dir)).length, 0, 'only confirmation may remove the archives');
  } finally {
    if (timer) clearTimeout(timer);
    confirm(false);
    await handlers.get('session_shutdown')?.({}, ctx);
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
  }
});
