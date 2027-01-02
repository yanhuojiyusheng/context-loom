import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AsyncStorage } from '../src/async-storage.ts';
import { PiSync } from '../src/pi-sync.ts';
import type { PiSyncState } from '../src/storage.ts';

const lines = [
  { type: 'session', version: 3, id: 'session' },
  { type: 'message', id: 'u', parentId: null, message: { role: 'user', content: 'question' } },
  {
    type: 'message',
    id: 'a',
    parentId: 'u',
    timestamp: '2026-11-14T00:00:00Z',
    message: {
      role: 'assistant',
      model: 'model',
      responseId: 'r1',
      content: [{ type: 'text', text: 'answer' }],
      stopReason: 'stop',
    },
  },
  { type: 'message', id: 'u2', parentId: 'a', message: { role: 'user', content: 'next' } },
  {
    type: 'message',
    id: 'a2',
    parentId: 'u2',
    timestamp: '2026-11-14T00:01:00Z',
    message: {
      role: 'assistant',
      model: 'model',
      responseId: 'r2',
      content: [{ type: 'text', text: 'answer2' }],
      stopReason: 'stop',
    },
  },
];
const jsonl = () => `${lines.map((value) => JSON.stringify(value)).join('\n')}\n`;

test('default Pi sync stores canonical requests only, including missing calls in a captured session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-sync-requests-'));
  const path = join(dir, 'session.jsonl');
  const text = jsonl();
  await writeFile(path, text);
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const sync = new PiSync(storage, { roots: [dir] });
  try {
    await storage.create({
      id: 'captured',
      sessionId: 'session',
      branchId: 'u',
      createdAt: '2026-11-14T00:00:00Z',
      request: { messages: [{ role: 'user', content: 'captured' }] },
    });
    await storage.complete('captured', {
      status: 'complete',
      response: { messages: [{ role: 'assistant', content: 'real' }] },
      rawResponse: 'real response',
      summary: { responseId: 'r1' },
    });
    await sync.scan();
    const state = await storage.getPiSyncState();
    assert.equal(state?.failed, 0);
    const records = await storage.list();
    assert.equal(records.length, 2);
    assert.equal(records.filter((value) => value.summary.source === 'pi-history').length, 1);
    assert.equal((await storage.get('captured'))?.rawResponse, 'real response');
    const source = (await storage.listPiSourceRefs())[0];
    assert.ok(source);
    assert.deepEqual(await storage.listPiEntries(String(source.id)), []);
    const active = (await storage.listPiGenerations(String(source.id))).find(
      (value) => value.active,
    );
    assert.equal(active?.checkpoint?.requestFormat, 'requests');
    assert.equal(await readFile(path, 'utf8'), text);
    await sync.scan();
    assert.equal((await storage.list()).length, 2);
    assert.equal((await storage.getPiSyncState())?.failed, 0);
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Pi sync retries the same import batch after a temporary SQLite write lock', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-sync-import-lock-'));
  const database = join(dir, 'loom.sqlite');
  const storage = new AsyncStorage(database);
  const sync = new PiSync(storage, { roots: [dir] });
  await storage.waitUntilReady();
  const blocker = new DatabaseSync(database);
  const original = storage.importPiRequests.bind(storage);
  let attempts = 0;
  let firstError: unknown;
  try {
    await writeFile(join(dir, 'session.jsonl'), jsonl());
    storage.importPiRequests = async (inputs) => {
      if (++attempts !== 1) return original(inputs);
      blocker.exec('BEGIN IMMEDIATE');
      try {
        return await original(inputs);
      } catch (error) {
        firstError = error;
        throw error;
      } finally {
        // Release only after the original worker has returned a real SQLite lock error.
        blocker.exec('ROLLBACK');
      }
    };
    await sync.scan();
    assert.match(String(firstError), /database is locked/);
    assert.equal(attempts, 2);
    assert.equal((await storage.getPiSyncState())?.phase, 'idle');
    assert.equal((await storage.list()).length, 2);
  } finally {
    blocker.close();
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Pi sync persists phase changes and final progress without a write per unchanged file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-sync-progress-'));
  const states: PiSyncState[] = [];
  const storage = new (class extends AsyncStorage {
    override setPiSyncState(state: PiSyncState) {
      states.push(structuredClone(state));
      return super.setPiSyncState(state);
    }
  })(join(dir, 'loom.sqlite'));
  const sync = new PiSync(storage, { roots: [dir] });
  try {
    for (let i = 0; i < 8; i++) {
      await writeFile(
        join(dir, `session-${i}.jsonl`),
        jsonl().replace('"id":"session"', `"id":"session-${i}"`),
      );
    }
    await sync.scan();
    assert.equal((await storage.listPiSourceRefs()).length, 8);
    states.length = 0;
    await sync.scan();
    assert.ok(states.length < 8);
    assert.deepEqual(
      [...new Set(states.map((state) => state.phase))],
      ['scanning', 'importing', 'idle'],
    );
    assert.equal(states.at(-1)?.completed, 8);
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('canonical append restores only new activity after a hidden deletion baseline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-canonical-hidden-'));
  const path = join(dir, 'session.jsonl');
  await writeFile(path, jsonl());
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const sync = new PiSync(storage, { roots: [dir] });
  try {
    await sync.scan();
    const source = (await storage.listPiSourceRefs())[0];
    assert.ok(source);
    await storage.hidePiSession('session');
    assert.equal(await sync.establishHideBaseline(String(source.id)), true);
    for (const row of await storage.list()) await storage.delete(row.id);
    await sync.scan();
    assert.equal((await storage.list()).length, 0);
    assert.equal((await storage.listHiddenPiSessions()).length, 1);
    await writeFile(
      path,
      jsonl() +
        [
          {
            type: 'message',
            id: 'u3',
            parentId: 'a2',
            message: { role: 'user', content: 'new activity' },
          },
          {
            type: 'message',
            id: 'a3',
            parentId: 'u3',
            timestamp: '2026-11-14T00:02:00Z',
            message: {
              role: 'assistant',
              model: 'model',
              responseId: 'r3',
              content: [{ type: 'text', text: 'new answer' }],
              stopReason: 'stop',
            },
          },
        ]
          .map((value) => JSON.stringify(value))
          .join('\n') +
        '\n',
    );
    await sync.scan();
    assert.equal((await storage.getPiSyncState())?.failed, 0);
    assert.equal((await storage.list()).length, 1, 'deleted calls must not be resurrected');
    assert.equal(
      (await storage.listHiddenPiSessions()).length,
      0,
      'a verified new response is activity',
    );
    assert.deepEqual(await storage.listPiEntries(String(source.id)), []);
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('ambiguous pre-baseline replies do not clear a hidden session without new activity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-canonical-hidden-ambiguous-'));
  const path = join(dir, 'session.jsonl');
  const base = [
    { type: 'session', version: 3, id: 'session' },
    { type: 'message', id: 'u', parentId: null, message: { role: 'user', content: 'question' } },
    ...['a', 'b'].map((id) => ({
      type: 'message',
      id,
      parentId: 'u',
      timestamp: '2026-11-14T00:00:00Z',
      message: {
        role: 'assistant',
        model: 'model',
        content: [{ type: 'text', text: 'same answer' }],
        stopReason: 'stop',
      },
    })),
  ];
  const serialize = (values: unknown[]) =>
    `${values.map((value) => JSON.stringify(value)).join('\n')}\n`;
  await writeFile(path, serialize(base));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  let sync = new PiSync(storage, { roots: [dir] });
  try {
    await sync.scan();
    const source = (await storage.listPiSourceRefs())[0];
    assert.ok(source);
    assert.equal(
      (await storage.list()).filter((row) => row.summary.source === 'pi-history').length,
      2,
    );
    await storage.hidePiSession('session');
    assert.equal(await sync.establishHideBaseline(String(source.id)), true);
    await sync.scan();
    assert.equal((await storage.listHiddenPiSessions()).length, 1);
    await sync.stop();
    sync = new PiSync(storage, { roots: [dir] });
    await sync.scan();
    assert.equal((await storage.listHiddenPiSessions()).length, 1);
    await writeFile(
      path,
      serialize([
        ...base,
        {
          type: 'message',
          id: 'u2',
          parentId: 'b',
          message: { role: 'user', content: 'next' },
        },
        {
          type: 'message',
          id: 'a2',
          parentId: 'u2',
          timestamp: '2026-11-14T00:02:00Z',
          message: {
            role: 'assistant',
            model: 'model',
            responseId: 'r2',
            content: [{ type: 'text', text: 'new answer' }],
            stopReason: 'stop',
          },
        },
      ]),
    );
    await sync.scan();
    assert.equal((await storage.listHiddenPiSessions()).length, 0);
    assert.equal(
      (await storage.list()).filter((row) => row.summary.source === 'pi-history').length,
      3,
    );
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('captured proxy activity restores a hidden session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-canonical-hidden-captured-'));
  const path = join(dir, 'session.jsonl');
  await writeFile(path, jsonl());
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const sync = new PiSync(storage, { roots: [dir] });
  try {
    await sync.scan();
    const source = (await storage.listPiSourceRefs())[0];
    assert.ok(source);
    await storage.hidePiSession('session');
    assert.equal(await sync.establishHideBaseline(String(source.id)), true);
    await storage.create({
      id: 'captured-r3',
      sessionId: 'session',
      branchId: 'u3',
      createdAt: '2026-11-14T00:02:00Z',
      request: { messages: [{ role: 'user', content: 'new activity' }] },
    });
    await storage.complete('captured-r3', {
      status: 'complete',
      response: { messages: [{ role: 'assistant', content: 'new answer' }] },
      rawResponse: 'new answer',
      summary: { responseId: 'r3' },
    });
    await appendFile(
      path,
      `${[
        {
          type: 'message',
          id: 'u3',
          parentId: 'a2',
          message: { role: 'user', content: 'new activity' },
        },
        {
          type: 'message',
          id: 'a3',
          parentId: 'u3',
          timestamp: '2026-11-14T00:02:00Z',
          message: {
            role: 'assistant',
            model: 'model',
            responseId: 'r3',
            content: [{ type: 'text', text: 'new answer' }],
            stopReason: 'stop',
          },
        },
      ]
        .map((value) => JSON.stringify(value))
        .join('\n')}\n`,
    );
    await sync.scan();
    assert.equal((await storage.getPiSyncState())?.failed, 0);
    assert.equal((await storage.listHiddenPiSessions()).length, 0);
    assert.ok(await storage.get('captured-r3'));
    assert.equal((await storage.list()).filter((row) => row.summary.responseId === 'r3').length, 1);
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('completing a half-written assistant line restores a hidden session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-canonical-hidden-partial-'));
  const path = join(dir, 'session.jsonl');
  const header = `${JSON.stringify({ type: 'session', version: 3, id: 'session' })}\n`;
  const user = `${JSON.stringify({
    type: 'message',
    id: 'u',
    parentId: null,
    message: { role: 'user', content: 'question' },
  })}\n`;
  const assistant = JSON.stringify({
    type: 'message',
    id: 'a',
    parentId: 'u',
    timestamp: '2026-11-14T00:00:00Z',
    message: {
      role: 'assistant',
      model: 'model',
      responseId: 'r1',
      content: [{ type: 'text', text: 'answer' }],
      stopReason: 'stop',
    },
  });
  const split = Math.floor(assistant.length / 2);
  await writeFile(path, `${header}${user}${assistant.slice(0, split)}`);
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const sync = new PiSync(storage, { roots: [dir] });
  try {
    await sync.scan();
    const source = (await storage.listPiSourceRefs())[0];
    assert.ok(source);
    assert.equal((await storage.list()).length, 0);
    await storage.hidePiSession('session');
    assert.equal(await sync.establishHideBaseline(String(source.id)), true);
    await sync.scan();
    assert.equal((await storage.listHiddenPiSessions()).length, 1);
    await appendFile(path, `${assistant.slice(split)}\n`);
    await sync.scan();
    assert.equal((await storage.getPiSyncState())?.failed, 0);
    assert.equal((await storage.listHiddenPiSessions()).length, 0);
    const records = (await storage.list()).filter((row) => row.summary.source === 'pi-history');
    assert.equal(records.length, 1);
    assert.equal(records[0]?.summary.responseId, 'r1');
    await sync.scan();
    assert.equal((await storage.listHiddenPiSessions()).length, 0);
    assert.equal(
      (await storage.list()).filter((row) => row.summary.source === 'pi-history').length,
      1,
    );
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('hide baseline uses the verified active offset when the file grows before the baseline read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-hidden-append-race-'));
  const path = join(dir, 'session.jsonl');
  const initial = `${lines
    .slice(0, 3)
    .map((value) => JSON.stringify(value))
    .join('\n')}\n`;
  await writeFile(path, initial);
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const sync = new PiSync(storage, { roots: [dir] });
  try {
    await sync.scan();
    const source = (await storage.listPiSourceRefs())[0];
    assert.ok(source);
    const active = (await storage.listPiGenerations(String(source.id))).find(
      (value) => value.active,
    );
    assert.equal(active?.checkpoint?.requestFormat, 'requests');
    const appended = `${lines
      .slice(3)
      .map((value) => JSON.stringify(value))
      .join('\n')}\n`;
    await writeFile(path, initial + appended);
    await storage.hidePiSession('session');
    assert.equal(await sync.establishHideBaseline(String(source.id)), true);
    const hidden = (await storage.listHiddenPiSessions())[0];
    assert.equal(hidden?.baselineOffset, Buffer.byteLength(initial));
    await sync.scan();
    assert.equal((await storage.getPiSyncState())?.failed, 0);
    assert.equal((await storage.list()).length, 2);
    assert.equal((await storage.listHiddenPiSessions()).length, 0);
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('previously saved Pi bodies are converted before removal even if the original file is missing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-promote-history-'));
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const sync = new PiSync(storage, { roots: [dir] });
  try {
    await storage.putPiSource({
      id: 'old',
      sessionId: 'session',
      path: join(dir, 'removed.jsonl'),
      root: dir,
      identity: 'old-identity',
      status: 'missing',
    });
    await storage.beginPiGeneration('old');
    await storage.commitPiBatch({
      sourceId: 'old',
      generation: 0,
      expectedOffset: 0,
      offset: 1000,
      entries: [
        ...lines.slice(1),
        {
          type: 'session_info',
          id: 'session-name',
          parentId: 'a2',
          name: '保留的会话名🙂',
        },
      ].map((raw, index) => ({
        id: raw.id as string,
        parentId: raw.parentId as string | null,
        type: raw.type,
        timestamp: null,
        offset: index * 100,
        raw,
      })),
      checkpoint: { hash: 'old-hash', header: { type: 'session', version: 3, id: 'session' } },
    });
    await storage.activatePiGeneration('old', 0);
    assert.equal((await storage.listPiEntries('old')).length, 5);
    await sync.scan();
    assert.equal((await storage.list()).length, 2);
    assert.deepEqual(await storage.listPiEntries('old'), []);
    assert.equal((await storage.listPiSources('old'))[0]?.sessionName, '保留的会话名🙂');
    for (const row of await storage.list()) {
      const detail = await storage.get(row.id);
      assert.ok(detail?.request.messages);
      assert.equal(detail.summary.source, 'pi-history');
    }
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('canonical append and equal-length rewrites are idempotent, while malformed input retains saved calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-canonical-rewrite-'));
  const path = join(dir, 'session.jsonl');
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const sync = new PiSync(storage, { roots: [dir] });
  try {
    await writeFile(path, jsonl());
    await sync.scan();
    const before = await storage.list();
    assert.equal(before.length, 2);
    const changed = jsonl().replace('answer2', 'changed');
    assert.equal(Buffer.byteLength(changed), Buffer.byteLength(jsonl()));
    await writeFile(path, changed);
    await sync.scan();
    assert.deepEqual(
      (await storage.list()).map((value) => value.id).sort(),
      before.map((value) => value.id).sort(),
    );
    const updated = await Promise.all((await storage.list()).map((value) => storage.get(value.id)));
    assert(updated.some((value) => JSON.stringify(value?.response).includes('changed')));
    const saved = JSON.stringify(updated);
    await writeFile(path, `${changed}{broken}\n`);
    await sync.scan();
    assert.equal((await storage.getPiSyncState())?.failed, 1);
    assert.equal(
      JSON.stringify(
        await Promise.all((await storage.list()).map((value) => storage.get(value.id))),
      ),
      saved,
    );
    await writeFile(path, changed);
    await sync.scan();
    assert.equal((await storage.getPiSyncState())?.failed, 0);
    const source = (await storage.listPiSourceRefs())[0];
    assert.ok(source);
    assert.deepEqual(await storage.listPiEntries(String(source.id)), []);
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('an interrupted canonical import retries stable calls before marking conversion complete', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-canonical-retry-'));
  await writeFile(join(dir, 'session.jsonl'), jsonl());
  const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
  const original = storage.importPiRequest.bind(storage);
  let writes = 0;
  storage.importPiRequest = async (input) => {
    if (++writes === 2) throw new Error('injected import failure');
    return original(input);
  };
  // Exercise a backend that acknowledges one call before failing partway through a batch.
  storage.importPiRequests = async (inputs) => {
    const results: Awaited<ReturnType<typeof original>>[] = [];
    for (const input of inputs) results.push(await storage.importPiRequest(input));
    return results;
  };
  const sync = new PiSync(storage, { roots: [dir] });
  try {
    await sync.scan();
    assert.equal((await storage.getPiSyncState())?.failed, 1);
    assert.equal((await storage.list()).length, 1);
    const source = (await storage.listPiSourceRefs())[0];
    assert.ok(source);
    assert.equal(
      (await storage.listPiGenerations(String(source.id))).some(
        (value) => value.active && value.checkpoint?.requestFormat === 'requests',
      ),
      false,
    );
    await sync.scan();
    assert.equal((await storage.getPiSyncState())?.failed, 0);
    assert.equal((await storage.list()).length, 2);
    assert.deepEqual(await storage.listPiEntries(String(source.id)), []);
    assert.equal(
      (await storage.listPiGenerations(String(source.id))).find((value) => value.active)?.checkpoint
        ?.requestFormat,
      'requests',
    );
  } finally {
    await sync.stop();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
