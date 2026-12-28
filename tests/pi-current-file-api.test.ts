import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { piCurrentMaxBytes } from '../src/pi-current-limits.ts';
import { createLoomServer } from '../src/server.ts';

type Fixture = { base: string; roots: string; storage: AsyncStorage };
async function fixture(run: (value: Fixture) => Promise<void>) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-current-file-api-')));
  const roots = join(dir, 'sessions');
  await mkdir(roots);
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const server = createLoomServer({ dataDir: dir, storage, piRoots: [roots] });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    await run({ base: `http://127.0.0.1:${address.port}`, roots, storage });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await server.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
}

test('HTTP current view reads offline Pi records without imported history, captures, or runtime heartbeats', async () => {
  await fixture(async ({ base, roots, storage }) => {
    const path = join(roots, 'offline.jsonl');
    await writeFile(
      path,
      `${[
        { type: 'session', version: 3, id: 'offline' },
        {
          type: 'message',
          id: 's',
          parentId: null,
          message: {
            role: 'system',
            content: 'system',
            sections: { rules: 'obsolete system rule' },
            toolsAdded: [{ name: 'read', parameters: { type: 'object' } }],
          },
        },
        {
          type: 'message',
          id: 's2',
          parentId: 's',
          message: {
            role: 'system',
            content: 'additional instructions',
            sections: { rules: 'effective system rule' },
          },
        },
        {
          type: 'message',
          id: 'u',
          parentId: 's2',
          message: { role: 'user', content: 'from file\0🙂' },
        },
      ]
        .map((value) => JSON.stringify(value))
        .join('\n')}\n`,
    );
    const response = await fetch(`${base}/api/pi/current?session=offline`);
    assert.equal(response.status, 200);
    const view = (await response.json()) as {
      state: string;
      snapshotId: string;
      snapshot: {
        source: string;
        sourcePath: string;
        contextFormat: string;
        messages: Record<string, unknown>[];
      };
      tokens: { estimated: number; units: Record<string, number>; backend: string | null };
    };
    assert.equal(view.state, 'ready');
    assert.equal(view.snapshot.source, 'session-file');
    assert.equal(view.snapshot.sourcePath, path);
    assert.equal(view.snapshot.messages.at(-1)?.content, 'from file\0🙂');
    assert.equal(view.snapshot.contextFormat, 'request');
    assert.equal(view.snapshot.messages.filter((message) => message.role === 'system').length, 1);
    assert.match(String(view.snapshot.messages[0]?.content), /effective system rule/);
    assert.doesNotMatch(String(view.snapshot.messages[0]?.content), /obsolete system rule/);
    assert.equal(view.snapshot.messages[1]?.role, 'user');
    assert(view.tokens.estimated > 0);
    assert(view.tokens.units['messages[1].content']);
    assert.equal(view.tokens.backend, null);
    const next = (await (
      await fetch(`${base}/api/pi/current?session=offline&since=${view.snapshotId}`)
    ).json()) as Record<string, unknown>;
    assert.equal(next.unchanged, true);
    assert.equal(next.snapshot, undefined);
    assert.deepEqual(await storage.list(), []);
    assert.deepEqual(await storage.listPiSourceRefs(), []);
    assert.deepEqual(await storage.listPiPayloads(), []);
    await writeFile(path, '{malformed}\n', { flag: 'a' });
    const broken = (await (
      await fetch(`${base}/api/pi/current?session=offline&refresh=1`)
    ).json()) as { state: string; error: string };
    assert.equal(broken.state, 'error');
    assert.match(broken.error, /corrupted|invalid_json/);
    assert.deepEqual(await storage.list(), []);
  });
});

test('old reconstructed request details expose only context without rewriting saved envelopes or captured requests', async () => {
  await fixture(async ({ base, storage }) => {
    const message = {
      role: 'assistant',
      content: [{ type: 'text', text: '{"usage":"actual JSON answer"}' }],
      api: 'openai-completions',
      provider: 'magpie',
      model: 'group/submit',
      usage: { input: 123456, output: 9 },
      stopReason: 'toolUse',
      timestamp: 9876,
      responseId: 'record-id',
      responseModel: 'actual',
      durationMs: 100,
      thinkingLevel: 'high',
      reasoning_content: 'readable reasoning',
      reasoning_details: [{ type: 'thinking', thinkingSignature: 'signature is metadata' }],
    };
    const request = { messages: [{ role: 'user', content: 'question' }, message] };
    const id = randomUUID();
    await storage.putPiSource({
      id: 'legacy-source',
      sessionId: 'legacy',
      path: '/records/legacy.jsonl',
      root: '/records',
      identity: 'legacy',
      status: 'available',
    });
    await storage.importPiRequest({
      id,
      sourceId: 'legacy-source',
      sessionId: 'legacy',
      entryId: 'entry',
      branchId: null,
      createdAt: '2026-11-14T00:00:00Z',
      contentHash: 'legacy',
      entryHash: 'entry-hash',
      entryOffset: 1,
      serializedBytes: 4096,
      unitHashes: {
        messages: request.messages.map((value) =>
          createHash('sha256').update(JSON.stringify(value)).digest('hex'),
        ),
        tools: [],
      },
      request,
      response: {
        messages: [message],
        model: 'group/submit',
        responseId: null,
        usage: null,
        complete: true,
        parseError: false,
        upstreamError: null,
      },
      status: 'complete',
      summary: {
        source: 'pi-history',
        responseId: null,
        responseModel: null,
        usage: { prompt_tokens: 10 },
        piHistory: { sourceId: 'legacy-source', entryId: 'entry' },
      },
    });
    const saved = await storage.get(id);
    const loaded = await fetch(`${base}/api/requests/${id}`);
    const detail = await loaded.json();
    assert.equal(loaded.status, 200, JSON.stringify(detail));
    const expected = {
      role: 'assistant',
      content: message.content,
      reasoning_content: 'readable reasoning',
      reasoning_details: [{ type: 'reasoning.signature', signature: 'signature is metadata' }],
    };
    assert.deepEqual(detail.request.messages[1], expected);
    assert.deepEqual(detail.forwardedRequest.messages[1], expected);
    assert.deepEqual(detail.response.messages[0], expected);
    assert.equal(detail.usage.prompt_tokens, 10, 'usage stays on the record');
    assert.deepEqual(detail.tokens.unknownReasoning, ['messages[1].reasoning_details[0]']);
    assert.equal(
      Object.keys(detail.tokens.units).some((key) =>
        /\.usage|\.timestamp|\.api|\.provider|reasoning_details/.test(key),
      ),
      false,
    );
    assert.deepEqual(
      await storage.get(id),
      saved,
      'reading context does not rewrite saved evidence',
    );
    const captured = randomUUID();
    await storage.create({
      id: captured,
      sessionId: 'captured',
      createdAt: '2026-11-14T00:00:00Z',
      request,
    });
    await storage.complete(captured, {
      status: 'complete',
      response: { messages: [message] },
      rawResponse: '',
      summary: {},
    });
    const actual = await (await fetch(`${base}/api/requests/${captured}`)).json();
    assert.deepEqual(actual.request, request, 'genuinely captured payloads remain exact');
  });
});

test('current-context HTTP upload accepts more than 32 MiB under the explicit 512 MiB cap', async () => {
  assert.equal(piCurrentMaxBytes, 512 * 1024 * 1024);
  await fixture(async ({ base, storage }) => {
    const post = (route: string, body: unknown) =>
      fetch(`${base}/api/pi/current/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const hello = {
      sessionId: 'large',
      instanceId: 'instance',
      revision: 1,
      branchId: 'leaf',
      supported: true,
    };
    await post('poll', hello);
    const snapshot = {
      capturedAt: new Date().toISOString(),
      branchId: 'leaf',
      systemPrompt: '',
      messages: [{ role: 'user', content: 'x'.repeat(33 * 1024 * 1024) }],
      tools: [],
      model: null,
      thinkingLevel: null,
    };
    // Serialize the large snapshot before refreshing the short-lived demand, so only the HTTP
    // upload and parse have to fit inside its five-second window under parallel test load.
    const placeholder = '__PI_REQUEST_ID__';
    const payload = JSON.stringify({ ...hello, requestId: placeholder, snapshot });
    await fetch(`${base}/api/pi/current?session=large`);
    const demand = (await (await post('poll', hello)).json()) as { requestId: string };
    const response = await fetch(`${base}/api/pi/current/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload.replace(JSON.stringify(placeholder), JSON.stringify(demand.requestId)),
    });
    assert.equal(response.status, 200, await response.text());
    assert.deepEqual(await storage.list(), []);
    assert.deepEqual(await storage.listPiPayloads(), []);
  });
});

test('compact current drops inline images and loads the exact original part on demand', async () => {
  await fixture(async ({ base, roots }) => {
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg';
    const image = `${png.replace(/=+$/, '')}${'A'.repeat(10_000)}`;
    const path = join(roots, 'images.jsonl');
    await writeFile(
      path,
      `${[
        { type: 'session', version: 3, id: 'images' },
        {
          type: 'message',
          id: 's',
          parentId: null,
          message: { role: 'system', content: 'system' },
        },
        {
          type: 'message',
          id: 'u',
          parentId: 's',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: 'look' },
              { type: 'image', data: image, mimeType: 'image/png' },
            ],
          },
        },
      ]
        .map((value) => JSON.stringify(value))
        .join('\n')}\n`,
    );
    const response = await fetch(`${base}/api/pi/current?session=images&compact=1`);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.doesNotMatch(body, new RegExp(image.slice(0, 40)));
    const view = JSON.parse(body) as {
      state: string;
      snapshotId: string;
      snapshot: {
        omitted: { images: number; bytes: number };
        messages: Record<string, unknown>[];
      };
      tokens: { imageUnits: Record<string, number> };
    };
    assert.equal(view.state, 'ready');
    assert.deepEqual(view.snapshot.omitted, {
      images: 1,
      bytes: Buffer.byteLength(image, 'base64'),
    });
    const content = view.snapshot.messages[1]?.content;
    assert.ok(Array.isArray(content));
    const stub = content[1] as Record<string, unknown>;
    assert.deepEqual(stub.image_url, { url: '' });
    assert.deepEqual(stub.loom, {
      ref: 'messages[1].content[1]',
      bytes: Buffer.byteLength(image, 'base64'),
      mimeType: 'image/png',
      width: 1,
      height: 1,
    });
    assert((view.tokens.imageUnits['messages[1].content[1]'] ?? 0) > 0);

    const query = new URLSearchParams({
      session: 'images',
      snapshot: view.snapshotId,
      path: 'messages[1].content[1]',
    });
    const loaded = await fetch(`${base}/api/pi/current/content?${query}`);
    assert.equal(loaded.status, 200);
    const exact = (await loaded.json()) as {
      snapshotId: string;
      value: { image_url: { url: string } };
    };
    assert.equal(exact.snapshotId, view.snapshotId);
    assert.equal(exact.value.image_url.url, `data:image/png;base64,${image}`);

    query.set('snapshot', 'stale');
    const conflict = await fetch(`${base}/api/pi/current/content?${query}`);
    assert.equal(conflict.status, 409);
    assert.equal(((await conflict.json()) as { snapshotId: string }).snapshotId, view.snapshotId);

    query.set('snapshot', view.snapshotId);
    query.set('path', 'messages[9].content[9]');
    const missing = await fetch(`${base}/api/pi/current/content?${query}`);
    assert.equal(missing.status, 404);
    query.delete('path');
    assert.equal((await fetch(`${base}/api/pi/current/content?${query}`)).status, 400);

    // Legacy clients keep receiving the complete inline payload.
    const legacy = (await (await fetch(`${base}/api/pi/current?session=images`)).json()) as {
      snapshot: { omitted?: unknown; messages: Record<string, unknown>[] };
    };
    assert.equal(legacy.snapshot.omitted, undefined);
    const legacyContent = legacy.snapshot.messages[1]?.content;
    assert.ok(Array.isArray(legacyContent));
    assert.equal(Object(object(legacyContent[1]).image_url).url, `data:image/png;base64,${image}`);
  });
});

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}
