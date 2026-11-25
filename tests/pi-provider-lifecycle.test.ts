import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createPiProxyExtension,
  type PiExtensionApi,
  type PiExtensionContext,
} from '../extensions/pi.ts';
import { PiRequestJournal } from '../src/pi-request-journal.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('interleaved provider calls keep the original request, branch and terminal reply together', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-provider-calls-'));
  const originalFetch = globalThis.fetch;
  const previousDir = process.env.LOOM_DATA_DIR;
  process.env.LOOM_DATA_DIR = dir;
  const model = {
    id: 'fixture',
    provider: 'test',
    api: 'openai-completions',
    baseUrl: 'http://example.test/v1',
  };
  let sessionId = 'session-a';
  let signal = new AbortController().signal;
  let available = true;
  const wire: { body: unknown; headers: Headers; url: string }[] = [];
  const payloads: Record<string, unknown>[] = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url.endsWith('/api/pi/payload'))
      payloads.push((await request.json()) as Record<string, unknown>);
    else wire.push({ body: await request.json(), headers: request.headers, url: request.url });
    return new Response('{}');
  };
  const firstPrepared = deferred<void>();
  const releaseFirst = deferred<void>();
  const alreadySent = new Map<string, ReturnType<typeof deferred<void>>>();
  const replies = new Map<string, ReturnType<typeof deferred<Record<string, unknown>>>>();
  const original: Parameters<PiExtensionApi['registerProvider']>[0] = {
    id: model.provider,
    streamSimple(target, context, options) {
      const label = String(context);
      const sent = alreadySent.get(label)!;
      const reply = replies.get(label)!;
      const done = (async () => {
        const payload = {
          model: model.id,
          messages: [{ role: 'user', content: 'same text' }],
          fixture: label,
        };
        await options?.onPayload?.(payload, target);
        if (label === 'first') {
          firstPrepared.resolve();
          await releaseFirst.promise;
        }
        await fetch(`${target.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: options?.headers as HeadersInit,
          body: JSON.stringify(payload),
        });
        sent.resolve();
        return reply.promise;
      })();
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'done', message: await done };
        },
        result: () => done,
      };
    },
  };
  let provider = original;
  const handlers = new Map<string, Parameters<PiExtensionApi['on']>[1]>();
  const context: PiExtensionContext = {
    model,
    get signal() {
      return signal;
    },
    modelRegistry: { getProvider: () => provider },
    sessionManager: { getSessionId: () => sessionId, getLeafId: () => `${sessionId}-leaf` },
  };
  const journal = new PiRequestJournal(join(dir, 'pending'), async () => false);
  const invoke = (label: string, id = sessionId, callSignal = signal) => {
    const sent = deferred<void>();
    const response = deferred<Record<string, unknown>>();
    alreadySent.set(label, sent);
    replies.set(label, response);
    const stream = provider.streamSimple(model, label, { sessionId: id, signal: callSignal });
    return {
      sent: sent.promise,
      finish: async () => {
        response.resolve({ role: 'assistant', responseId: label, content: [], stopReason: 'stop' });
        for await (const event of stream) assert.equal((event as { type: string }).type, 'done');
        await stream.result();
      },
    };
  };
  try {
    createPiProxyExtension(
      {
        registerProvider: (value) => {
          provider = value;
        },
        on: (name, handler) => {
          handlers.set(name, handler);
        },
      },
      async () => {
        if (!available) throw new Error('fixture offline');
      },
      { journal, check: async () => available },
    );
    await handlers.get('session_start')?.({}, context);
    const first = invoke('first');
    await firstPrepared.promise;
    assert.equal(wire.length, 0);
    const warm = invoke('warm', sessionId, new AbortController().signal);
    const compact = invoke('summary', 'compact-id', new AbortController().signal);
    await Promise.all([warm.sent, compact.sent]);
    sessionId = 'session-b';
    signal = new AbortController().signal;
    available = false;
    const second = invoke('second');
    await second.sent;
    releaseFirst.resolve();
    await first.sent;
    await second.finish();
    await first.finish();
    await Promise.all([warm.finish(), compact.finish()]);
    const files = await readdir(join(dir, 'pending'));
    assert.equal(files.length, 4);
    for (const [name, expectedSession] of [
      ['first', 'session-a'],
      ['second', 'session-b'],
    ]) {
      const records = await Promise.all(
        files
          .filter((file) => file.endsWith('.request.json'))
          .map(async (file) => JSON.parse(await readFile(join(dir, 'pending', file), 'utf8'))),
      );
      const request = records.find((record) => record.request.fixture === name);
      assert(request);
      assert.equal(request.sessionId, expectedSession);
      assert.equal(request.branchId, `${expectedSession}-leaf`);
      const reply = JSON.parse(
        await readFile(join(dir, 'pending', `${request.id}.response.json`), 'utf8'),
      );
      assert.equal(reply.responseId, name);
      const actual = wire.find((item) => (item.body as { fixture: string }).fixture === name)!;
      if (name === 'first') {
        assert.equal(actual.headers.get('x-loom-request-id'), request.id);
        assert.equal(actual.headers.get('x-loom-payload-id'), request.id);
        assert.equal(payloads[0]?.piRequestId, request.id);
      } else {
        assert.equal(actual.url, 'http://example.test/v1/chat/completions');
        assert.equal(actual.headers.get('x-loom-request-id'), null);
      }
    }
    assert.equal(payloads.length, 1);
    for (const name of ['warm', 'summary']) {
      const actual = wire.find((item) => (item.body as { fixture: string }).fixture === name)!;
      assert.equal(actual.url, 'http://example.test/v1/chat/completions');
      assert.equal(actual.headers.get('x-loom-request-id'), null);
    }
    await handlers.get('session_shutdown')?.({}, context);
    assert.equal(provider, original);
    assert.equal((await readdir(join(dir, 'pending'))).length, 4);
  } finally {
    await handlers.get('session_shutdown')?.({}, context);
    globalThis.fetch = originalFetch;
    if (previousDir === undefined) delete process.env.LOOM_DATA_DIR;
    else process.env.LOOM_DATA_DIR = previousDir;
    await rm(dir, { recursive: true, force: true });
  }
});
